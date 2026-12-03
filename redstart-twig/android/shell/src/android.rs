//! The Android half of the shell's own plugin: Android 17's local network
//! permission, through LocalNetworkPlugin.kt, and saving downloads, through
//! DownloadsPlugin.kt (both gen/android, app module).
//!
//! A host build (`cargo test`, a desktop `cargo run`) has no such permission:
//! every state reads "granted" there, as it does below API 37.

use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Wry};

#[cfg(target_os = "android")]
use tauri::Manager;

/// Every state Tauri reports. "prompt" means never asked (Tauri remembers the
/// last answer), the only state in which the shell shows Android's dialog by
/// itself; after a denial only the person's own tap asks again.
pub const GRANTED: &str = "granted";
pub const NEVER_ASKED: &str = "prompt";

#[cfg(target_os = "android")]
struct LocalNetwork(tauri::plugin::PluginHandle<Wry>);

#[cfg(target_os = "android")]
struct Downloads(tauri::plugin::PluginHandle<Wry>);

#[cfg(target_os = "android")]
#[derive(serde::Deserialize)]
struct SavedReply {
    name: String,
}

#[cfg(target_os = "android")]
#[derive(serde::Deserialize)]
struct StateReply {
    state: String,
}

pub fn init() -> TauriPlugin<Wry> {
    Builder::new("twig-android")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin("com.redstart.twig", "LocalNetworkPlugin")?;
                _app.manage(LocalNetwork(handle));
                let handle = _api.register_android_plugin("com.redstart.twig", "DownloadsPlugin")?;
                _app.manage(Downloads(handle));
            }
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
fn run(app: &AppHandle, command: &str) -> String {
    match app.state::<LocalNetwork>().0.run_mobile_plugin::<StateReply>(command, ()) {
        Ok(r) => r.state,
        Err(e) => {
            crate::log::event("app", "local_network_plugin_failed", serde_json::json!({ "command": command, "reason": e.to_string() }));
            "denied".into()
        }
    }
}

/// The permission's state, without asking.
pub fn local_network_state(_app: &AppHandle) -> String {
    #[cfg(target_os = "android")]
    return run(_app, "localNetworkState");
    #[cfg(not(target_os = "android"))]
    GRANTED.into()
}

/// Shows Android's dialog (unless granted) and returns the state after the answer.
pub fn request_local_network(_app: &AppHandle) -> String {
    #[cfg(target_os = "android")]
    return run(_app, "requestLocalNetwork");
    #[cfg(not(target_os = "android"))]
    GRANTED.into()
}

/// This app's page in Android Settings: the only way back from "don't ask again".
pub fn open_app_settings(_app: &AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    return _app
        .state::<LocalNetwork>()
        .0
        .run_mobile_plugin::<serde_json::Value>("openAppSettings", ())
        .map(|_| ())
        .map_err(|e| e.to_string());
    #[cfg(not(target_os = "android"))]
    Err("Not on Android".into())
}

/// Writes a download to the phone's Downloads (the name and type already
/// checked by bridge.rs); returns the name Android saved it under.
pub fn save_download(_app: &AppHandle, _name: &str, _mime: &str, _base64: &str) -> Result<String, String> {
    #[cfg(target_os = "android")]
    return _app
        .state::<Downloads>()
        .0
        .run_mobile_plugin::<SavedReply>("save", serde_json::json!({ "name": _name, "mime": _mime, "data": _base64 }))
        .map(|r| r.name)
        .map_err(|e| e.to_string());
    #[cfg(not(target_os = "android"))]
    Err("Not on Android".into())
}
