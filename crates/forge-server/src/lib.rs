//! Local HTTP/WebSocket adapter over `forge_core::Core`, plus the embedded UI.
//!
//! Threat model: the API can run commands, so it must be unreachable from other
//! machines, other web origins, and other local users.
//! * Binds to 127.0.0.1 only (never 0.0.0.0).
//! * Every `/api` and `/ws` request needs a 256-bit per-launch token (Bearer header or
//!   HttpOnly SameSite=Strict cookie). The token file is 0600 inside a 0700 directory.
//! * `Host` must be `127.0.0.1:<port>` or `localhost:<port>` → defeats DNS rebinding.
//! * Non-GET requests and WebSocket upgrades must have no `Origin` or our own origin →
//!   defeats CSRF and cross-site WebSocket hijacking from pages open in a browser.
//! * Strict CSP (no inline script, no remote resources), nosniff, no-referrer, frame-ancestors none.

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use forge_core::{automation::WorkflowDef, config::Config, plugins::Permission, search::SearchQuery, workspace, Core, Error};

#[derive(Clone)]
pub struct AppState { pub core: Arc<Core>, pub token: Arc<String>, pub port: u16 }

pub struct ApiError(Error);
impl From<Error> for ApiError { fn from(e: Error) -> Self { ApiError(e) } }
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = match self.0.code() {
            "not_found" => StatusCode::NOT_FOUND, "invalid" | "json" => StatusCode::BAD_REQUEST, "conflict" => StatusCode::CONFLICT,
            "permission_denied" | "security" => StatusCode::FORBIDDEN, "timeout" => StatusCode::GATEWAY_TIMEOUT,
            "incompatible" => StatusCode::UNPROCESSABLE_ENTITY, "cancelled" => StatusCode::CONFLICT, _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        if status == StatusCode::INTERNAL_SERVER_ERROR { tracing::error!(error = %self.0, "internal error"); }
        (status, Json(json!({"error": {"code": self.0.code(), "message": self.0.to_string()}}))).into_response()
    }
}
type R<T> = std::result::Result<Json<T>, ApiError>;

mod assets { include!(concat!(env!("OUT_DIR"), "/assets.rs")); }
pub use assets::ASSETS;

fn asset(path: &str) -> Option<&'static (&'static str, &'static str, &'static str)> { ASSETS.iter().find(|(p, _, _)| *p == path) }

async fn static_asset(uri: axum::http::Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    match asset(path) {
        Some((_, body, mime)) => ([(header::CONTENT_TYPE, *mime)], *body).into_response(),
        None => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

pub fn router(state: AppState) -> Router {
    let api = Router::new()
        .route("/status", get(status))
        .route("/projects", get(projects))
        .route("/projects/{id}", get(project))
        .route("/projects/{id}/git", get(project_git))
        .route("/projects/{id}/refresh", post(project_refresh))
        .route("/projects/{id}/category", put(project_category))
        .route("/projects/{id}/pin", put(project_pin))
        .route("/projects/{id}/run", post(project_run))
        .route("/scan", post(scan))
        .route("/categories", get(categories).post(create_category))
        .route("/categories/{id}", delete(delete_category))
        .route("/search", post(search))
        .route("/tasks", get(tasks))
        .route("/tasks/{id}/cancel", post(cancel_task))
        .route("/workflows", get(workflows).post(create_workflow))
        .route("/workflows/{id}", get(workflow).put(update_workflow).delete(delete_workflow))
        .route("/workflows/{id}/enabled", post(workflow_enabled))
        .route("/workflows/{id}/run", post(run_workflow))
        .route("/runs", get(runs))
        .route("/runs/{id}", get(run))
        .route("/runs/{id}/cancel", post(cancel_run))
        .route("/runs/{id}/resume", post(resume_run))
        .route("/system/current", get(system_current))
        .route("/system/history", get(system_history))
        .route("/system/anomalies", get(system_anomalies))
        .route("/system/diagnostics", get(system_diagnostics))
        .route("/plugins", get(plugins))
        .route("/plugins/permissions", get(plugin_permissions))
        .route("/plugins/install", post(plugin_install))
        .route("/plugins/{name}", delete(plugin_uninstall))
        .route("/plugins/{name}/enable", post(plugin_enable))
        .route("/plugins/{name}/disable", post(plugin_disable))
        .route("/plugins/{name}/restart", post(plugin_restart))
        .route("/plugins/{name}/invoke", post(plugin_invoke))
        .route("/plugins/{name}/logs", get(plugin_logs))
        .route("/config", get(get_config).put(put_config))
        .route("/config/backups", get(config_backups))
        .route("/config/restore", post(config_restore))
        .route("/analytics/automation", get(analytics_automation))
        .route("/analytics/projects", get(analytics_projects))
        .route("/plugins/catalog", get(plugin_catalog))
        .route("/diagnostics", get(diagnostics))
        .route("/workspaces", post(add_workspace).delete(remove_workspace))
        .route("/maintenance", post(maintenance))
        .route("/events", get(events))
        .route("/audit", get(audit))
        .route("/ui-state", get(ui_state))
        .route("/ui-state/{key}", put(set_ui_state));
    Router::new()
        .nest("/api", api)
        .route("/ws", get(ws))
        .route("/auth", get(auth))
        .fallback(get(static_asset))
        .layer(middleware::from_fn_with_state(state.clone(), guard))
        .layer(DefaultBodyLimit::max(1024 * 1024))
        .with_state(state)
}


fn token_from(headers: &HeaderMap) -> Option<String> {
    if let Some(v) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        if let Some(t) = v.strip_prefix("Bearer ") { return Some(t.trim().to_string()); }
    }
    headers.get(header::COOKIE).and_then(|v| v.to_str().ok()).and_then(|c| c.split(';').find_map(|kv| kv.trim().strip_prefix("forge_token=").map(String::from)))
}

/// Security middleware applied to every request.
async fn guard(State(st): State<AppState>, req: Request, next: Next) -> Response {
    let deny = |code: StatusCode, msg: &str| (code, Json(json!({"error": {"code": "security", "message": msg}}))).into_response();
    let headers = req.headers();
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
    let allowed_hosts = [format!("127.0.0.1:{}", st.port), format!("localhost:{}", st.port)];
    if !allowed_hosts.iter().any(|h| h == host) { return deny(StatusCode::FORBIDDEN, "invalid Host header"); }
    let path = req.uri().path().to_string();
    let is_ws = path == "/ws";
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|o| o.to_str().ok()) {
        let ok = [format!("http://127.0.0.1:{}", st.port), format!("http://localhost:{}", st.port)].iter().any(|o| o == origin);
        if !ok && (req.method() != Method::GET || is_ws || path.starts_with("/api")) { return deny(StatusCode::FORBIDDEN, "cross-origin request rejected"); }
    }
    if path.starts_with("/api") || is_ws {
        let ok = token_from(headers).is_some_and(|t| forge_core::util::ct_eq(t.as_bytes(), st.token.as_bytes()));
        if !ok { return deny(StatusCode::UNAUTHORIZED, "missing or invalid token"); }
    }
    let mut resp = next.run(req).await;
    let h = resp.headers_mut();
    let csp = format!("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:{p} ws://localhost:{p}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", p = st.port);
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_str(&csp).unwrap());
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

#[derive(Deserialize)] struct AuthQ { token: String }
async fn auth(State(st): State<AppState>, Query(q): Query<AuthQ>) -> Response {
    if !forge_core::util::ct_eq(q.token.as_bytes(), st.token.as_bytes()) { return (StatusCode::UNAUTHORIZED, "invalid token").into_response(); }
    let cookie = format!("forge_token={}; HttpOnly; SameSite=Strict; Path=/", st.token);
    (StatusCode::SEE_OTHER, [(header::SET_COOKIE, cookie), (header::LOCATION, "/".to_string())]).into_response()
}

// ------------------------------------------------------------------ handlers

async fn status(State(st): State<AppState>) -> R<Value> {
    let c = &st.core;
    let core = c.clone();
    let summary = blocking(move || core.summary()).await?;
    let report = c.config.report.read().unwrap().clone();
    Ok(Json(json!({
        "version": env!("CARGO_PKG_VERSION"), "started_at": c.started_at, "uptime_ms": forge_core::util::now_ms() - c.started_at,
        "schema_version": summary["schema_version"], "data_dir": c.paths.root, "config_path": c.config.path(), "config_report": report,
        "recovery": *c.recovery_log.lock().unwrap(), "sandbox": { "bubblewrap": forge_core::plugins::bubblewrap_available(), "required": c.config.get().plugins.require_sandbox },
        "plugin_api": forge_core::plugins::HOST_API_VERSION,
        "counts": { "projects": summary["projects"], "workflows": summary["workflows"], "active_runs": c.engine.active_runs().len(), "plugins": summary["plugins"] },
        "guards": *c.engine.stats.lock().unwrap(), "languages": summary["languages"],
        "exec_slots_available": c.exec.available(), "events_dropped": c.bus.dropped_count(),
    })))
}

async fn projects(State(st): State<AppState>) -> R<Vec<workspace::Project>> { Ok(Json(blocking(move || workspace::list(&st.core.db)).await?)) }
async fn project(State(st): State<AppState>, Path(id): Path<i64>) -> R<workspace::Project> { Ok(Json(blocking(move || workspace::get(&st.core.db, id)).await?)) }
async fn project_git(State(st): State<AppState>, Path(id): Path<i64>) -> R<workspace::GitDetail> {
    let p = workspace::get(&st.core.db, id)?;
    if !p.is_git { return Err(Error::invalid("not a git repository").into()); }
    Ok(Json(blocking(move || workspace::git_detail(std::path::Path::new(&p.path))).await?))
}
async fn project_refresh(State(st): State<AppState>, Path(id): Path<i64>) -> R<workspace::Project> { Ok(Json(st.core.refresh_project(id).await?)) }
#[derive(Deserialize)] struct CatBody { category_id: Option<i64> }
async fn project_category(State(st): State<AppState>, Path(id): Path<i64>, Json(b): Json<CatBody>) -> R<Value> { workspace::set_category(&st.core.db, id, b.category_id)?; Ok(Json(json!({"ok": true}))) }
#[derive(Deserialize)] struct PinBody { pinned: bool }
async fn project_pin(State(st): State<AppState>, Path(id): Path<i64>, Json(b): Json<PinBody>) -> R<Value> { workspace::set_pinned(&st.core.db, id, b.pinned)?; Ok(Json(json!({"ok": true}))) }
#[derive(Deserialize)] struct RunBody { task_id: Option<String>, program: Option<String>, #[serde(default)] args: Vec<String> }
async fn project_run(State(st): State<AppState>, Path(id): Path<i64>, Json(b): Json<RunBody>) -> R<Value> {
    let run_id = match (b.task_id, b.program) {
        (Some(t), None) => st.core.start_task(id, &t).await?,
        (None, Some(p)) => st.core.start_command(id, p, b.args).await?,
        _ => return Err(Error::invalid("provide either task_id or program").into()),
    };
    Ok(Json(json!({"run_id": run_id})))
}
async fn scan(State(st): State<AppState>) -> R<workspace::ScanReport> { Ok(Json(st.core.scan().await?)) }
async fn categories(State(st): State<AppState>) -> R<Vec<workspace::Category>> { Ok(Json(workspace::categories(&st.core.db)?)) }
#[derive(Deserialize)] struct NewCat { name: String, #[serde(default = "default_color")] color: String }
fn default_color() -> String { "#7c8aff".into() }
async fn create_category(State(st): State<AppState>, Json(b): Json<NewCat>) -> R<Value> { Ok(Json(json!({"id": workspace::create_category(&st.core.db, &b.name, &b.color)?}))) }
async fn delete_category(State(st): State<AppState>, Path(id): Path<i64>) -> R<Value> { workspace::delete_category(&st.core.db, id)?; Ok(Json(json!({"ok": true}))) }

async fn search(State(st): State<AppState>, Json(q): Json<SearchQuery>) -> R<forge_core::search::SearchResult> {
    let projects = workspace::list(&st.core.db)?;
    let cancel = st.core.shutdown.child_token();
    Ok(Json(blocking(move || forge_core::search::search(&projects, &q, &cancel, std::time::Duration::from_secs(5))).await?))
}

#[derive(Deserialize)] struct Limit { #[serde(default = "d50")] limit: i64, prefix: Option<String>, workflow_id: Option<String> }
fn d50() -> i64 { 50 }
async fn tasks(State(st): State<AppState>, Query(q): Query<Limit>) -> R<Vec<forge_core::TaskRun>> { Ok(Json(st.core.task_runs(q.limit.clamp(1, 500))?)) }
async fn cancel_task(State(st): State<AppState>, Path(id): Path<String>) -> R<Value> { st.core.cancel_task(&id)?; Ok(Json(json!({"ok": true}))) }

async fn workflows(State(st): State<AppState>) -> R<Vec<forge_core::automation::Workflow>> { Ok(Json(st.core.engine.list()?)) }
async fn workflow(State(st): State<AppState>, Path(id): Path<String>) -> R<forge_core::automation::Workflow> { Ok(Json(st.core.engine.get(&id)?)) }
async fn create_workflow(State(st): State<AppState>, Json(d): Json<WorkflowDef>) -> R<forge_core::automation::Workflow> { Ok(Json(st.core.engine.create(d)?)) }
async fn update_workflow(State(st): State<AppState>, Path(id): Path<String>, Json(d): Json<WorkflowDef>) -> R<forge_core::automation::Workflow> { Ok(Json(st.core.engine.update(&id, d)?)) }
async fn delete_workflow(State(st): State<AppState>, Path(id): Path<String>) -> R<Value> { st.core.engine.delete(&id)?; Ok(Json(json!({"ok": true}))) }
#[derive(Deserialize)] struct EnBody { enabled: bool }
async fn workflow_enabled(State(st): State<AppState>, Path(id): Path<String>, Json(b): Json<EnBody>) -> R<Value> { st.core.engine.set_enabled(&id, b.enabled)?; Ok(Json(json!({"ok": true}))) }
#[derive(Deserialize, Default)] struct ParamsBody { #[serde(default)] params: Value }
async fn run_workflow(State(st): State<AppState>, Path(id): Path<String>, body: Option<Json<ParamsBody>>) -> R<Value> {
    let p = body.map(|b| b.0.params).unwrap_or(Value::Null);
    Ok(Json(json!({"run_id": st.core.engine.trigger_manual(&id, p).await?})))
}
async fn runs(State(st): State<AppState>, Query(q): Query<Limit>) -> R<Vec<forge_core::automation::Run>> { Ok(Json(st.core.engine.list_runs(q.workflow_id.as_deref(), q.limit.clamp(1, 500))?)) }
async fn run(State(st): State<AppState>, Path(id): Path<String>) -> R<forge_core::automation::Run> { Ok(Json(st.core.engine.get_run(&id)?)) }
async fn cancel_run(State(st): State<AppState>, Path(id): Path<String>) -> R<Value> { st.core.engine.cancel(&id)?; Ok(Json(json!({"ok": true}))) }
async fn resume_run(State(st): State<AppState>, Path(id): Path<String>) -> R<Value> { Ok(Json(json!({"run_id": st.core.engine.resume(&id)?}))) }

async fn system_current(State(st): State<AppState>) -> R<Value> {
    Ok(Json(json!({"sample": st.core.monitor.latest(), "processes": st.core.monitor.top_processes(), "live": st.core.monitor.live_history()})))
}
#[derive(Deserialize)] struct RangeQ { #[serde(default = "d1h")] range: String }
fn d1h() -> String { "1h".into() }
async fn system_history(State(st): State<AppState>, Query(q): Query<RangeQ>) -> R<Vec<forge_core::monitor::HistoryPoint>> {
    let ms = match q.range.as_str() { "15m" => 900_000, "1h" => 3_600_000, "6h" => 21_600_000, "24h" => 86_400_000, "7d" => 604_800_000, _ => return Err(Error::invalid("range must be 15m|1h|6h|24h|7d").into()) };
    Ok(Json(forge_core::monitor::history(&st.core.db, forge_core::util::now_ms() - ms)?))
}
async fn system_anomalies(State(st): State<AppState>) -> R<Vec<forge_core::monitor::Anomaly>> { Ok(Json(forge_core::monitor::anomalies(&st.core.db, 100)?)) }
async fn system_diagnostics(State(st): State<AppState>) -> R<Vec<forge_core::monitor::Diagnostic>> {
    let projects = workspace::list(&st.core.db)?;
    Ok(Json(forge_core::monitor::diagnostics(st.core.monitor.latest().as_ref(), &st.core.monitor.top_processes(), &projects)))
}

async fn plugins(State(st): State<AppState>) -> R<Vec<forge_core::plugins::PluginInfo>> { let _ = st.core.plugins.discover(); Ok(Json(st.core.plugins.list()?)) }
async fn plugin_permissions() -> Json<Value> {
    Json(Value::Array(Permission::all().iter().map(|p| json!({"id": p, "description": p.describe()})).collect()))
}
#[derive(Deserialize)] struct InstallBody { path: String }
async fn plugin_install(State(st): State<AppState>, Json(b): Json<InstallBody>) -> R<forge_core::plugins::PluginInfo> { Ok(Json(st.core.plugins.install_from_dir(std::path::Path::new(&b.path)).await?)) }
#[derive(Deserialize)] struct EnablePlugin { #[serde(default)] permissions: Vec<Permission> }
async fn plugin_enable(State(st): State<AppState>, Path(n): Path<String>, Json(b): Json<EnablePlugin>) -> R<forge_core::plugins::PluginInfo> { Ok(Json(st.core.plugins.enable(&n, b.permissions).await?)) }
async fn plugin_disable(State(st): State<AppState>, Path(n): Path<String>) -> R<Value> { st.core.plugins.disable(&n).await?; Ok(Json(json!({"ok": true}))) }
async fn plugin_restart(State(st): State<AppState>, Path(n): Path<String>) -> R<Value> { st.core.plugins.restart(&n).await?; Ok(Json(json!({"ok": true}))) }
async fn plugin_uninstall(State(st): State<AppState>, Path(n): Path<String>) -> R<Value> { st.core.plugins.uninstall(&n).await?; Ok(Json(json!({"ok": true}))) }
#[derive(Deserialize)] struct InvokeBody { command: String, #[serde(default)] params: Value }
async fn plugin_invoke(State(st): State<AppState>, Path(n): Path<String>, Json(b): Json<InvokeBody>) -> R<Value> { Ok(Json(st.core.plugins.invoke(&n, &b.command, b.params).await?)) }
async fn plugin_logs(State(st): State<AppState>, Path(n): Path<String>) -> R<Vec<String>> { Ok(Json(st.core.plugins.logs(&n))) }

async fn ui_state(State(st): State<AppState>) -> R<Value> { Ok(Json(Value::Object(st.core.db.ui_state()?))) }
async fn set_ui_state(State(st): State<AppState>, Path(key): Path<String>, Json(v): Json<Value>) -> R<Value> {
    st.core.db.set_ui_state(&key, &v)?;
    Ok(Json(json!({"ok": true})))
}

async fn get_config(State(st): State<AppState>) -> R<Value> {
    Ok(Json(json!({"config": st.core.config.get(), "report": *st.core.config.report.read().unwrap(), "path": st.core.config.path()})))
}
async fn put_config(State(st): State<AppState>, Json(c): Json<Config>) -> R<Config> {
    let before = st.core.config.get();
    let after = st.core.config.replace(c)?;
    if before.exec.allowed_programs != after.exec.allowed_programs {
        st.core.db.audit("user", "config.exec.allowed_programs", json!({"before": before.exec.allowed_programs, "after": after.exec.allowed_programs}), "allowed");
    }
    st.core.bus.emit("config.changed", json!({}));
    Ok(Json(after))
}
async fn config_backups(State(st): State<AppState>) -> R<Vec<String>> { Ok(Json(st.core.config.list_backups())) }
#[derive(Deserialize)] struct RestoreBody { name: String }
async fn config_restore(State(st): State<AppState>, Json(b): Json<RestoreBody>) -> R<Config> { Ok(Json(st.core.config.restore_backup(&b.name)?)) }
#[derive(Deserialize)] struct DaysQ { #[serde(default = "d14")] days: i64 }
fn d14() -> i64 { 14 }
async fn analytics_automation(State(st): State<AppState>, Query(q): Query<DaysQ>) -> R<forge_core::analytics::AutomationAnalytics> {
    let days = q.days.clamp(1, 365);
    Ok(Json(blocking(move || forge_core::analytics::automation(&st.core.db, days)).await?))
}
async fn analytics_projects(State(st): State<AppState>, Query(q): Query<DaysQ>) -> R<forge_core::analytics::ProjectAnalytics> {
    let days = q.days.clamp(7, 366);
    Ok(Json(blocking(move || forge_core::analytics::projects(&st.core.db, days)).await?))
}
async fn plugin_catalog(State(st): State<AppState>) -> R<Vec<forge_core::plugins::CatalogEntry>> { Ok(Json(blocking(move || st.core.plugins.catalog()).await?)) }
async fn diagnostics(State(st): State<AppState>) -> R<Value> { Ok(Json(blocking(move || st.core.diagnostics()).await?)) }
#[derive(Deserialize)] struct WsBody { path: String }
/// Add a workspace root: must be an existing directory; stored canonicalized and de-duplicated.
async fn add_workspace(State(st): State<AppState>, Json(b): Json<WsBody>) -> R<Value> {
    let raw = b.path.trim();
    let expanded = if let Some(rest) = raw.strip_prefix("~/") { forge_core::paths::home_dir().join(rest) } else { std::path::PathBuf::from(raw) };
    if !expanded.is_absolute() { return Err(Error::invalid("use an absolute path (or ~/…)").into()); }
    let canon = expanded.canonicalize().map_err(|_| Error::invalid(format!("{} does not exist", expanded.display())))?;
    if !canon.is_dir() { return Err(Error::invalid(format!("{} is not a directory", canon.display())).into()); }
    let c2 = canon.clone();
    st.core.config.update(move |c| if !c.workspace.roots.contains(&c2) { c.workspace.roots.push(c2.clone()) })?;
    st.core.db.audit("user", "workspace.add", json!({"path": canon}), "allowed");
    st.core.bus.emit("config.changed", json!({}));
    Ok(Json(json!({"path": canon})))
}
async fn remove_workspace(State(st): State<AppState>, Json(b): Json<WsBody>) -> R<Value> {
    let p = std::path::PathBuf::from(b.path.trim());
    let before = st.core.config.get().workspace.roots.len();
    let p2 = p.clone();
    let after = st.core.config.update(move |c| c.workspace.roots.retain(|r| r != &p2))?.workspace.roots.len();
    if before == after { return Err(Error::not_found("workspace root").into()); }
    st.core.bus.emit("config.changed", json!({}));
    Ok(Json(json!({"removed": p})))
}

#[derive(Deserialize)] struct MaintBody { action: String }
async fn maintenance(State(st): State<AppState>, Json(b): Json<MaintBody>) -> R<Value> { Ok(Json(json!({"message": st.core.maintenance(&b.action).await?}))) }

async fn events(State(st): State<AppState>, Query(q): Query<Limit>) -> R<Vec<Value>> { Ok(Json(st.core.recent_events(q.limit.clamp(1, 1000), q.prefix.as_deref())?)) }
async fn audit(State(st): State<AppState>, Query(q): Query<Limit>) -> R<Vec<Value>> { Ok(Json(st.core.audit_log(q.limit.clamp(1, 1000))?)) }

async fn ws(State(st): State<AppState>, up: WebSocketUpgrade) -> Response { up.on_upgrade(move |s| ws_loop(st, s)) }

async fn ws_loop(st: AppState, mut socket: WebSocket) {
    let mut rx = st.core.bus.subscribe();
    st.core.monitor.watchers.fetch_add(1, Ordering::Relaxed);
    loop {
        tokio::select! {
            ev = rx.recv() => match ev {
                Ok(e) => { let msg = json!({"id": e.id, "kind": e.kind, "payload": e.payload, "source": e.source, "ts": e.ts, "depth": e.depth}).to_string();
                    if socket.send(Message::Text(msg.into())).await.is_err() { break; } }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => { let _ = socket.send(Message::Text(json!({"kind": "ws.lagged", "payload": {"missed": n}}).to_string().into())).await; }
                Err(_) => break,
            },
            m = socket.recv() => match m { Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break, _ => {} },
            _ = st.core.shutdown.cancelled() => break,
        }
    }
    st.core.monitor.watchers.fetch_sub(1, Ordering::Relaxed);
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> forge_core::Result<T> + Send + 'static) -> forge_core::Result<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| Error::Other(e.to_string()))?
}

pub struct ServerHandle { pub port: u16, pub token: String, pub url: String, pub auth_url: String }

/// Bind to 127.0.0.1 (port 0 = ephemeral), write the token file, serve until shutdown.
pub async fn serve(core: Arc<Core>, port: u16) -> forge_core::Result<ServerHandle> {
    let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).await?;
    let port = listener.local_addr()?.port();
    let token = forge_core::util::secret_token();
    let info = json!({"port": port, "token": token, "pid": std::process::id()});
    forge_core::paths::atomic_write(&core.paths.run.join("server.json"), info.to_string().as_bytes(), 0o600)?;
    let state = AppState { core: core.clone(), token: Arc::new(token.clone()), port };
    let app = router(state);
    let shutdown = core.shutdown.clone();
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).with_graceful_shutdown(async move { shutdown.cancelled().await }).await { tracing::error!(error = %e, "server error"); }
    });
    let url = format!("http://127.0.0.1:{port}/");
    Ok(ServerHandle { port, auth_url: format!("{url}auth?token={token}"), url, token })
}
