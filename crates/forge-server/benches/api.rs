//! HTTP API latency under concurrency, with a heavy workspace scan running at the same time.
//! Run: `cargo bench -p forge-server`.
use std::path::Path;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn write(p: &Path, s: &str) { std::fs::create_dir_all(p.parent().unwrap()).unwrap(); std::fs::write(p, s).unwrap(); }

async fn get(port: u16, token: &str, path: &str) -> u16 {
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).await.unwrap();
    std::str::from_utf8(&buf[9..12]).unwrap().parse().unwrap()
}

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("ws");
    for i in 0..300 { let d = ws.join(format!("p{i}")); write(&d.join("Cargo.toml"), "[package]\nname='x'\n"); for f in 0..80 { write(&d.join(format!("src/f{f}.rs")), &"fn f() {}\n".repeat(40)); } }
    let paths = forge_core::paths::AppPaths::at(tmp.path().join("d"));
    paths.ensure().unwrap();
    let mut c = forge_core::config::Config::default();
    c.workspace.roots = vec![ws.canonicalize().unwrap()];
    std::fs::write(&paths.config, toml::to_string(&c).unwrap()).unwrap();
    let core = forge_core::Core::start(paths, forge_core::StartOptions { monitor: true, background: true, auto_scan: false, plugins: false }).await.unwrap();
    core.scan().await.unwrap();
    let h = forge_server::serve(core.clone(), 0).await.unwrap();

    for (label, with_scan) in [("idle", false), ("during full rescan of 300 projects", true)] {
        let scan = if with_scan { let c = core.clone(); Some(tokio::spawn(async move { loop { let _ = c.scan().await; } })) } else { None };
        tokio::time::sleep(Duration::from_millis(100)).await;
        let t = Instant::now();
        let mut tasks = vec![];
        for _ in 0..16 {
            let tok = h.token.clone(); let port = h.port;
            tasks.push(tokio::spawn(async move {
                let mut v = vec![];
                for i in 0..100 { let path = if i % 2 == 0 { "/api/projects" } else { "/api/status" }; let t = Instant::now(); assert_eq!(get(port, &tok, path).await, 200); v.push(t.elapsed()); }
                v
            }));
        }
        let mut all = vec![];
        for t in tasks { all.extend(t.await.unwrap()); }
        let total = t.elapsed();
        if let Some(s) = scan { s.abort(); }
        all.sort();
        let p = |q: f64| all[((all.len() as f64 - 1.0) * q).round() as usize];
        println!("API ({label}): {} requests, 16 concurrent clients, {:.0} req/s | p50={:.2?} p95={:.2?} p99={:.2?} max={:.2?}",
            all.len(), all.len() as f64 / total.as_secs_f64(), p(0.5), p(0.95), p(0.99), all[all.len() - 1]);
    }
    core.shutdown().await;
}
