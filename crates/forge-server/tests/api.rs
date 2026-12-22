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
