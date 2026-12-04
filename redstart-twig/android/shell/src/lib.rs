//! Redstart Twig for Android.
//!
//! Twig is a chat client for a Redstart Nest elsewhere on the network. This is
//! desktop Twig's shell (redstart-twig/desktop/shell) with what a phone cannot
//! have taken out: no twigd (no Node on Android), so no local folder tools and
//! no local MCP servers; no title bar or popouts. What stays is the part that
//! matters: the chat UI on the fixed `twig` origin, the same
//! `window.redstartTwigAPI` bridge behind an allowlist, the LAN half of
//! finding Nest, and an updater of its own (update.rs; desktop's Tauri
//! updater plugin does not run on Android). Plan: docs/notes/twig-android-plan.md (local only).
//!
//! A separate crate rather than a mobile target of the desktop one, so the
//! shipped desktop shell is never touched by Android work. protocol.rs,
//! window.rs and log.rs are kept in step with desktop's by hand.

mod android;
mod bridge;
mod log;
mod network;
mod protocol;
mod update;
mod window;

use serde_json::json;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default().plugin(tauri_plugin_opener::init());
    for plugin in android::plugins() {
        builder = builder.plugin(plugin);
    }
    builder
        .register_asynchronous_uri_scheme_protocol(protocol::SCHEME, |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let path = request.uri().path().to_string();
            // Off the WebView's thread: brotli-decoding a bundle file.
            std::thread::spawn(move || responder.respond(protocol::respond(&app, &path)));
        })
        .invoke_handler(tauri::generate_handler![bridge::twig])
        .setup(|app| {
            match app.path().app_data_dir() {
                Ok(dir) => log::init(&dir.join("shell")),
                Err(e) => eprintln!("[logger] no app data folder: {e}"),
            }
            log::event("app", "started", json!({ "version": app.package_info().version.to_string() }));
            if let Err(e) = update::setup(app.handle()) {
                log::event("update", "setup_failed", json!({ "reason": e }));
            }
            window::open(app.handle())?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Redstart Twig failed to start");
}
