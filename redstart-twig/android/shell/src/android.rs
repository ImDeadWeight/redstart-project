//! The Android half of the shell: its own plugins for Android 17's local network
//! permission, through LocalNetworkPlugin.kt; saving downloads, through
//! DownloadsPlugin.kt; and the updater's network and package installer,
//! through UpdatesPlugin.kt (all gen/android, app module).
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
struct Updates(tauri::plugin::PluginHandle<Wry>);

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

/// One Tauri plugin per Kotlin plugin. Android keys a Kotlin plugin by its
/// Tauri plugin's name, so a second `register_android_plugin` under the same
/// name REPLACES the first: with all three under one name, only the last
/// answered ("No command localNetworkState found for plugin UpdatesPlugin",
/// seen on the phone 2026-12-03). The test below keeps the names apart.
pub const PLUGINS: [(&str, &str); 3] = [
    ("twig-local-network", "LocalNetworkPlugin"),
    ("twig-downloads", "DownloadsPlugin"),
    ("twig-updates", "UpdatesPlugin"),
];

pub fn plugins() -> Vec<TauriPlugin<Wry>> {
    PLUGINS
        .iter()
        .map(|&(name, _class)| {
            Builder::new(name)
                .setup(move |_app, _api| {
                    #[cfg(target_os = "android")]
                    {
                        let handle = _api.register_android_plugin("com.redstart.twig", _class)?;
                        match _class {
                            "LocalNetworkPlugin" => _app.manage(LocalNetwork(handle)),
                            "DownloadsPlugin" => _app.manage(Downloads(handle)),
                            _ => _app.manage(Updates(handle)),
                        };
                    }
                    Ok(())
                })
                .build()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn each_kotlin_plugin_has_its_own_tauri_plugin_name() {
        let names: std::collections::HashSet<_> = super::PLUGINS.iter().map(|p| p.0).collect();
        let classes: std::collections::HashSet<_> = super::PLUGINS.iter().map(|p| p.1).collect();
        assert_eq!(names.len(), super::PLUGINS.len(), "two Kotlin plugins share a name: the second replaces the first");
        assert_eq!(classes.len(), super::PLUGINS.len());
    }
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

// ---- the updater's half (update.rs) ----

#[cfg(target_os = "android")]
fn updates<R: serde::de::DeserializeOwned>(app: &AppHandle, command: &str, args: serde_json::Value) -> Result<R, String> {
    app.state::<Updates>().0.run_mobile_plugin::<R>(command, args).map_err(|e| e.to_string())
}

/// GitHub rejects API requests without one.
#[cfg(target_os = "android")]
fn user_agent(app: &AppHandle) -> String {
    format!("Redstart-Twig-Android/{}", app.package_info().version)
}

impl crate::update::UpdatePhone for AppHandle {
    fn get_text(&self, _url: &str, _max: u64) -> Result<String, String> {
        #[cfg(target_os = "android")]
        {
            #[derive(serde::Deserialize)]
            struct Text {
                text: String,
            }
            let args = serde_json::json!({ "url": _url, "maxBytes": _max, "userAgent": user_agent(self) });
            return updates::<Text>(self, "fetchText", args).map(|r| r.text);
        }
        #[cfg(not(target_os = "android"))]
        Err("Not on Android".into())
    }

    fn download(&self, _url: &str, _dest: &std::path::Path, _max: u64) -> Result<u64, String> {
        #[cfg(target_os = "android")]
        {
            #[derive(serde::Deserialize)]
            struct Got {
                bytes: u64,
            }
            let args = serde_json::json!({
                "url": _url, "path": _dest.to_string_lossy(), "maxBytes": _max, "userAgent": user_agent(self),
            });
            return updates::<Got>(self, "download", args).map(|r| r.bytes);
        }
        #[cfg(not(target_os = "android"))]
        Err("Not on Android".into())
    }

    fn can_install(&self) -> bool {
        #[cfg(target_os = "android")]
        {
            #[derive(serde::Deserialize)]
            struct Allowed {
                allowed: bool,
            }
            return updates::<Allowed>(self, "canInstall", serde_json::json!({})).map(|r| r.allowed).unwrap_or(false);
        }
        #[cfg(not(target_os = "android"))]
        false
    }

    fn open_install_settings(&self) -> Result<(), String> {
        #[cfg(target_os = "android")]
        return updates::<serde_json::Value>(self, "openInstallSettings", serde_json::json!({})).map(|_| ());
        #[cfg(not(target_os = "android"))]
        Err("Not on Android".into())
    }

    fn install(&self, _apk: &std::path::Path) -> Result<(), String> {
        #[cfg(target_os = "android")]
        return updates::<serde_json::Value>(self, "install", serde_json::json!({ "path": _apk.to_string_lossy() })).map(|_| ());
        #[cfg(not(target_os = "android"))]
        Err("Not on Android".into())
    }
}
