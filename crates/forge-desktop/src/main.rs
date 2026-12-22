//! FORGE desktop shell: starts the core and local server in-process, then shows the UI
//! in a native WebKitGTK window. The webview is locked to the local origin: links or
//! output that try to navigate elsewhere are refused (opened externally instead), so a
//! remote page can never run with the privileged session.

use std::sync::Arc;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::WindowBuilder;
use wry::WebViewBuilder;

fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::try_from_env("FORGE_LOG").unwrap_or_else(|_| "info".into())).init();
    let rt = Arc::new(tokio::runtime::Builder::new_multi_thread().enable_all().build()?);
    let paths = forge_core::paths::AppPaths::default_location();
    let (core, handle) = rt.block_on(async {
        let core = forge_core::Core::start(paths, forge_core::StartOptions::default()).await?;
        let h = forge_server::serve(core.clone(), 0).await?;
        Ok::<_, forge_core::Error>((core, h))
    })?;
    tracing::info!(url = %handle.url, "FORGE desktop started");

    let event_loop = EventLoopBuilder::new().build();
    let window = WindowBuilder::new().with_title("FORGE").with_inner_size(tao::dpi::LogicalSize::new(1360.0, 860.0))
        .with_min_inner_size(tao::dpi::LogicalSize::new(720.0, 480.0)).build(&event_loop)?;
    let origin = handle.url.trim_end_matches('/').to_string();
    let o2 = origin.clone();
    let builder = WebViewBuilder::new()
        .with_url(&handle.auth_url)
        .with_devtools(cfg!(debug_assertions))
        .with_navigation_handler(move |url| {
            let ok = url.starts_with(&o2) || url == "about:blank";
            if !ok { tracing::warn!(%url, "blocked navigation away from FORGE origin"); }
            ok
        })
        .with_new_window_req_handler(|url, _| {
            if url.starts_with("http://") || url.starts_with("https://") { let _ = std::process::Command::new("xdg-open").arg(&url).spawn(); }
            wry::NewWindowResponse::Deny
        });
    #[cfg(target_os = "linux")]
    let _webview = {
        use tao::platform::unix::WindowExtUnix;
        use wry::WebViewBuilderExtUnix;
        builder.build_gtk(window.default_vbox().expect("gtk vbox"))?
    };
    #[cfg(not(target_os = "linux"))]
    let _webview = builder.build(&window)?;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        if let Event::WindowEvent { event: WindowEvent::CloseRequested, .. } = event {
            let c = core.clone();
            rt.block_on(async move { c.shutdown().await });
            *control_flow = ControlFlow::Exit;
        }
    });
}
