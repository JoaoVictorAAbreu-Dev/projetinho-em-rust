//! HTTP boundary tests: authentication, DNS-rebinding and CSRF defenses, error mapping.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use tower::ServiceExt;

async fn setup() -> (tempfile::TempDir, forge_server::AppState) {
    let tmp = tempfile::tempdir().unwrap();
    let paths = forge_core::paths::AppPaths::at(tmp.path().join("d"));
    paths.ensure().unwrap();
    let mut c = forge_core::config::Config::default();
    c.workspace.roots = vec![];
    std::fs::write(&paths.config, toml::to_string_pretty(&c).unwrap()).unwrap();
    let core = forge_core::Core::start(paths, forge_core::StartOptions { monitor: false, background: true, auto_scan: false, plugins: false }).await.unwrap();
    (tmp, forge_server::AppState { core, token: std::sync::Arc::new("t0ken".repeat(8)), port: 4000 })
}

fn req(method: &str, uri: &str, host: &str, token: Option<&str>, origin: Option<&str>, body: Option<String>) -> Request<Body> {
    let mut b = Request::builder().method(method).uri(uri).header("host", host);
    if let Some(t) = token { b = b.header("authorization", format!("Bearer {t}")); }
    if let Some(o) = origin { b = b.header("origin", o); }
    if body.is_some() { b = b.header("content-type", "application/json"); }
    b.body(body.map(Body::from).unwrap_or(Body::empty())).unwrap()
}

const H: &str = "127.0.0.1:4000";

#[tokio::test]
async fn security_boundary() {
    let (_t, st) = setup().await;
    let tok = st.token.to_string();
    let app = forge_server::router(st);
    let status = |r: axum::response::Response| r.status();
    assert_eq!(status(app.clone().oneshot(req("GET", "/api/status", H, None, None, None)).await.unwrap()), StatusCode::UNAUTHORIZED);
    assert_eq!(status(app.clone().oneshot(req("GET", "/api/status", H, Some("wrong"), None, None)).await.unwrap()), StatusCode::UNAUTHORIZED);
    assert_eq!(status(app.clone().oneshot(req("GET", "/api/status", "attacker.example:4000", Some(&tok), None, None)).await.unwrap()), StatusCode::FORBIDDEN, "DNS rebinding");
    assert_eq!(status(app.clone().oneshot(req("GET", "/api/status", "127.0.0.1:9999", Some(&tok), None, None)).await.unwrap()), StatusCode::FORBIDDEN, "wrong port");
    assert_eq!(status(app.clone().oneshot(req("POST", "/api/scan", H, Some(&tok), Some("https://evil.example"), None)).await.unwrap()), StatusCode::FORBIDDEN, "CSRF");
    assert_eq!(status(app.clone().oneshot(req("GET", "/ws", H, Some(&tok), Some("https://evil.example"), None)).await.unwrap()), StatusCode::FORBIDDEN, "cross-site WebSocket hijacking");
    let ok = app.clone().oneshot(req("GET", "/api/status", H, Some(&tok), Some("http://127.0.0.1:4000"), None)).await.unwrap();
    assert_eq!(ok.status(), StatusCode::OK);
    let csp = ok.headers().get("content-security-policy").unwrap().to_str().unwrap().to_string();
    assert!(csp.contains("script-src 'self'") && csp.contains("frame-ancestors 'none'"), "{csp}");
    assert_eq!(ok.headers().get("x-content-type-options").unwrap(), "nosniff");
    // Cookie auth (used by the UI) works; the cookie is HttpOnly + SameSite=Strict.
    let r = app.clone().oneshot(req("GET", &format!("/auth?token={tok}"), H, None, None, None)).await.unwrap();
    assert_eq!(r.status(), StatusCode::SEE_OTHER);
    let cookie = r.headers().get("set-cookie").unwrap().to_str().unwrap().to_string();
    assert!(cookie.contains("HttpOnly") && cookie.contains("SameSite=Strict"));
    let mut rq = req("GET", "/api/projects", H, None, None, None);
    rq.headers_mut().insert("cookie", cookie.split(';').next().unwrap().parse().unwrap());
    assert_eq!(status(app.clone().oneshot(rq).await.unwrap()), StatusCode::OK);
    assert_eq!(status(app.clone().oneshot(req("GET", "/auth?token=nope", H, None, None, None)).await.unwrap()), StatusCode::UNAUTHORIZED);
    // Static UI is public (contains no data); the API is not.
    assert_eq!(status(app.clone().oneshot(req("GET", "/", H, None, None, None)).await.unwrap()), StatusCode::OK);
}

#[tokio::test]
async fn errors_map_to_meaningful_status_codes() {
    let (_t, st) = setup().await;
    let tok = st.token.to_string();
    let app = forge_server::router(st);
    let call = |m: &str, u: &str, b: Option<String>| app.clone().oneshot(req(m, u, H, Some(&tok), None, b));
    let s = |b: &str| Some(b.to_string());
    assert_eq!(call("GET", "/api/projects/999", None).await.unwrap().status(), StatusCode::NOT_FOUND);
    assert_eq!(call("POST", "/api/workflows", s(r#"{"name":"x","trigger":{"type":"manual"},"steps":[]}"#)).await.unwrap().status(), StatusCode::BAD_REQUEST);
    assert_eq!(call("POST", "/api/workflows", s(r#"{"name":"x","trigger":{"type":"manual"},"steps":[{"name":"a","action":{"type":"exec","program":"{{x}}","cwd":"/"}}]}"#)).await.unwrap().status(), StatusCode::FORBIDDEN);
    assert_eq!(call("POST", "/api/categories", s(r##"{"name":"a","color":"#aabbcc"}"##)).await.unwrap().status(), StatusCode::OK);
    assert_eq!(call("POST", "/api/categories", s(r##"{"name":"a","color":"#aabbcc"}"##)).await.unwrap().status(), StatusCode::CONFLICT);
    assert_eq!(call("GET", "/api/system/history?range=99y", None).await.unwrap().status(), StatusCode::BAD_REQUEST);
    assert_eq!(call("POST", "/api/config/restore", s(r#"{"name":"../../etc/passwd"}"#)).await.unwrap().status(), StatusCode::FORBIDDEN);
    assert_eq!(call("POST", "/api/search", Some(format!(r#"{{"q":"{}"}}"#, "a".repeat(2 * 1024 * 1024)))).await.unwrap().status(), StatusCode::PAYLOAD_TOO_LARGE);
    let r = call("GET", "/api/runs/nope", None).await.unwrap();
    assert_eq!(r.status(), StatusCode::NOT_FOUND);
    let body = axum::body::to_bytes(r.into_body(), 1 << 16).await.unwrap();
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["error"]["code"], "not_found");
}

#[tokio::test]
async fn invalid_config_update_is_rejected_and_previous_kept() {
    let (_t, st) = setup().await;
    let tok = st.token.to_string();
    let core = st.core.clone();
    let app = forge_server::router(st);
    let mut c = core.config.get();
    c.monitor.sample_interval_ms = 5;
    let r = app.oneshot(req("PUT", "/api/config", H, Some(&tok), None, Some(serde_json::to_string(&c).unwrap()))).await.unwrap();
    assert_eq!(r.status(), StatusCode::BAD_REQUEST);
    assert_eq!(core.config.get().monitor.sample_interval_ms, 2000);
}

async fn get_json(app: &axum::Router, tok: &str, uri: &str) -> (StatusCode, serde_json::Value) {
    let r = app.clone().oneshot(req("GET", uri, H, Some(tok), None, None)).await.unwrap();
    let s = r.status();
    let b = axum::body::to_bytes(r.into_body(), 1 << 22).await.unwrap();
    (s, serde_json::from_slice(&b).unwrap_or(serde_json::Value::Null))
}

#[tokio::test]
async fn analytics_reflect_recorded_runs() {
    let (_t, st) = setup().await;
    let tok = st.token.to_string();
    let core = st.core.clone();
    let app = forge_server::router(st);
    let ok = core.engine.create(serde_json::from_value(serde_json::json!({"name": "ok", "trigger": {"type": "manual"}, "steps": [{"name": "a", "action": {"type": "notify", "title": "x"}}]})).unwrap()).unwrap();
    let bad = core.engine.create(serde_json::from_value(serde_json::json!({"name": "bad", "trigger": {"type": "manual"}, "steps": [{"name": "a", "action": {"type": "fail", "message": "boom"}}]})).unwrap()).unwrap();
    let mut ids = vec![];
    for _ in 0..3 { ids.push(core.engine.trigger_manual(&ok.id, serde_json::Value::Null).await.unwrap()); tokio::time::sleep(std::time::Duration::from_millis(30)).await; }
    ids.push(core.engine.trigger_manual(&bad.id, serde_json::Value::Null).await.unwrap());
    for _ in 0..200 {
        if ids.iter().all(|i| !["queued", "running"].contains(&core.engine.get_run(i).unwrap().status.as_str())) { break; }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let (s, a) = get_json(&app, &tok, "/api/analytics/automation?days=7").await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!((a["total"].as_i64(), a["succeeded"].as_i64(), a["failed"].as_i64()), (Some(4), Some(3), Some(1)), "{a}");
    assert_eq!(a["per_day"].as_array().unwrap().len(), 7);
    let today = a["per_day"].as_array().unwrap().last().unwrap();
    assert_eq!((today["succeeded"].as_i64(), today["failed"].as_i64()), (Some(3), Some(1)));
    assert_eq!(a["per_workflow"][0]["name"], "ok", "sorted by run count");
    assert!(a["top_errors"][0][0].as_str().unwrap().contains("boom"));
    let (s, p) = get_json(&app, &tok, "/api/analytics/projects?days=30").await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(p["commits_per_day"].as_array().unwrap().len(), 30);
}

#[tokio::test]
async fn diagnostics_maintenance_and_assets() {
    let (_t, st) = setup().await;
    let tok = st.token.to_string();
    let app = forge_server::router(st);
    let (s, d) = get_json(&app, &tok, "/api/diagnostics").await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(d["db"]["quick_check"], "ok");
    assert_eq!(d["db"]["schema_version"], 4);
    let r = app.clone().oneshot(req("POST", "/api/maintenance", H, Some(&tok), None, Some(r#"{"action":"drop_everything"}"#.into()))).await.unwrap();
    assert_eq!(r.status(), StatusCode::BAD_REQUEST);
    let r = app.clone().oneshot(req("POST", "/api/maintenance", H, Some(&tok), None, Some(r#"{"action":"vacuum"}"#.into()))).await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    // Every embedded asset is served with a proper type; unknown paths are 404, not index.html.
    for (path, _, mime) in forge_server::ASSETS {
        let r = app.clone().oneshot(req("GET", &format!("/{path}"), H, None, None, None)).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK, "{path}");
        assert_eq!(r.headers().get("content-type").unwrap(), mime);
    }
    let r = app.clone().oneshot(req("GET", "/../Cargo.toml", H, None, None, None)).await.unwrap();
    assert_eq!(r.status(), StatusCode::NOT_FOUND);
    assert!(forge_server::ASSETS.iter().any(|(p, _, _)| *p == "index.html"));
}

#[tokio::test]
async fn workspaces_are_validated_canonicalized_and_deduplicated() {
    let (t, st) = setup().await;
    let tok = st.token.to_string();
    let core = st.core.clone();
    let app = forge_server::router(st);
    let dir = t.path().join("ws-a");
    std::fs::create_dir_all(&dir).unwrap();
    let post = |p: String| app.clone().oneshot(req("POST", "/api/workspaces", H, Some(&tok), None, Some(serde_json::json!({"path": p}).to_string())));
    assert_eq!(post(dir.join("../ws-a").display().to_string()).await.unwrap().status(), StatusCode::OK);
    assert_eq!(post(dir.display().to_string()).await.unwrap().status(), StatusCode::OK);
    assert_eq!(core.config.get().workspace.roots, vec![dir.canonicalize().unwrap()], "canonical + deduplicated");
    assert_eq!(post(t.path().join("missing").display().to_string()).await.unwrap().status(), StatusCode::BAD_REQUEST);
    assert_eq!(post("relative/path".into()).await.unwrap().status(), StatusCode::BAD_REQUEST);
    let r = app.clone().oneshot(req("DELETE", "/api/workspaces", H, Some(&tok), None, Some(serde_json::json!({"path": dir.canonicalize().unwrap()}).to_string()))).await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    assert!(core.config.get().workspace.roots.is_empty());
}

#[tokio::test]
async fn plugin_catalog_reports_install_state_and_updates() {
    let (t, st) = setup().await;
    let tok = st.token.to_string();
    let core = st.core.clone();
    let cat = t.path().join("catalog");
    let mk = |dir: &std::path::Path, ver: &str| {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("forge-plugin.toml"), format!("name = \"demo\"\nversion = \"{ver}\"\ncategory = \"analysis\"\nforge_api = \"^1.0\"\nentry = [\"python3\", \"main.py\"]\n")).unwrap();
        std::fs::write(dir.join("main.py"), "").unwrap();
    };
    mk(&cat.join("demo"), "1.0.0");
    core.config.update(|c| c.plugins.catalog_dirs = vec![cat.clone()]).unwrap();
    let app = forge_server::router(st);
    let (_, c) = get_json(&app, &tok, "/api/plugins/catalog").await;
    assert_eq!(c[0]["manifest"]["category"], "analysis");
    assert!(c[0]["installed_version"].is_null());
    core.plugins.install_from_dir(&cat.join("demo")).await.unwrap();
    mk(&cat.join("demo"), "1.2.0");
    let (_, c) = get_json(&app, &tok, "/api/plugins/catalog").await;
    assert_eq!((c[0]["installed_version"].as_str(), c[0]["update_available"].as_bool()), (Some("1.0.0"), Some(true)));
}

#[tokio::test]
async fn ui_state_persists_and_rejects_bad_input() {
    let (_t, st) = setup().await;
    let tok = st.token.to_string();
    let db = st.core.db.clone();
    let app = forge_server::router(st);
    let put = |key: &str, body: &str| req("PUT", &format!("/api/ui-state/{key}"), H, Some(&tok), None, Some(body.to_string()));
    assert_eq!(app.clone().oneshot(put("route", r##""#/system?range=1h""##)).await.unwrap().status(), StatusCode::OK);
    assert_eq!(app.clone().oneshot(put("sidebar", "true")).await.unwrap().status(), StatusCode::OK);
    assert_eq!(app.clone().oneshot(put("route", r##""#/projects""##)).await.unwrap().status(), StatusCode::OK, "upsert");
    let (s, v) = get_json(&app, &tok, "/api/ui-state").await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v, serde_json::json!({ "route": "#/projects", "sidebar": true }));
    assert_eq!(app.clone().oneshot(put("bad%20key!", "1")).await.unwrap().status(), StatusCode::BAD_REQUEST);
    let big = format!("\"{}\"", "x".repeat(forge_core::db::UI_STATE_MAX_BYTES));
    assert_eq!(app.clone().oneshot(put("big", &big)).await.unwrap().status(), StatusCode::BAD_REQUEST);
    assert_eq!(db.ui_state().unwrap().len(), 2, "rejected writes stored nothing");
}
