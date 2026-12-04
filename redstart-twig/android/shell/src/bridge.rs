//! What the page may ask of the shell.
//!
//! `bridge.js` (an initialization script, so it runs before the page's own
//! scripts on every load) defines `window.redstartTwigAPI` with desktop Twig's
//! shape, minus what a phone has no use for. Each call lands on `twig`, which
//! answers only the methods in PAGE_METHODS. On desktop those are forwarded to
//! twigd; there is no twigd here (no Node on Android), so the shell answers
//! them itself.
//!
//! Discovery needs Android 17's local network permission. The shell shows
//! Android's dialog by itself only when it has never been answered, at the
//! first discovery call; after a denial both discovery methods fail with
//! LOCAL_NETWORK_DENIED and only the person's own tap asks again
//! (`network:request-permission`, or Settings for "don't ask again"). Without
//! that rule the connect loop's 10-second retries would re-ask forever.
//!
//! `files:save` is how the page downloads: Android's WebView ignores an
//! `<a download>` click, so the chat-ui hands the bytes (base64) here and they
//! go to the phone's Downloads (DownloadsPlugin.kt). Only a file name and its
//! bytes cross over: the page chooses no folder and no path.
//!
//! `updates:*` are Settings → Updates (update.rs). The page can ask for a
//! check and for the install of an update the shell already downloaded and
//! verified; it names no URL, file or version.

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::{android, log, network, update};

pub const BRIDGE_JS: &str = include_str!("bridge.js");

/// The page-callable methods.
pub const PAGE_METHODS: &[&str] = &[
    "network:get-info",
    "network:scan",
    "network:permission",
    "network:request-permission",
    "network:open-settings",
    "files:save",
    "updates:status",
    "updates:check",
    "updates:set-auto",
    "updates:install",
];

/// The largest download `files:save` takes, in base64 characters (~96 MB of
/// file). The bytes are held several times over on the way to Downloads (the
/// page's blob, its base64, this string, the plugin's copy), which a phone's
/// app heap does not forgive.
pub const MAX_SAVE_BASE64: usize = 128 * 1024 * 1024;

/// Discovery's error while the permission is not granted. The chat-ui keys on
/// this prefix to explain and offer the button (twig.ts).
pub const LOCAL_NETWORK_DENIED: &str = "local-network-denied";

pub fn page_may_call(method: &str) -> bool {
    PAGE_METHODS.contains(&method)
}

/// What the bridge asks of the phone (android.rs on a phone; a fake in tests):
/// the local network permission, and saving to Downloads.
pub trait Phone {
    fn state(&self) -> String;
    fn request(&self) -> String;
    fn open_settings(&self) -> Result<(), String>;
    /// Writes the file; returns the name it was saved under.
    fn save_download(&self, name: &str, mime: &str, base64: &str) -> Result<String, String>;
}

impl Phone for AppHandle {
    fn state(&self) -> String {
        android::local_network_state(self)
    }
    fn request(&self) -> String {
        android::request_local_network(self)
    }
    fn open_settings(&self) -> Result<(), String> {
        android::open_app_settings(self)
    }
    fn save_download(&self, name: &str, mime: &str, base64: &str) -> Result<String, String> {
        android::save_download(self, name, mime, base64)
    }
}

/// Granted, or (never asked) granted now; otherwise LOCAL_NETWORK_DENIED.
fn ensure_local_network(access: &impl Phone) -> Result<(), String> {
    let state = access.state();
    let state = if state == android::NEVER_ASKED { access.request() } else { state };
    if state == android::GRANTED {
        return Ok(());
    }
    log::event("app", "local_network_not_granted", json!({ "state": state }));
    Err(format!(
        "{LOCAL_NETWORK_DENIED}: Redstart Twig needs permission to reach devices on your local network to find and talk to Redstart Nest."
    ))
}

/// A file name the page offered, made safe to save under: the last path
/// segment only, no control characters or characters Android's storage
/// refuses, not hidden, at most 120 characters (keeping the extension).
pub fn download_name(offered: &str) -> String {
    let last = offered.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = last
        .chars()
        .map(|c| if c.is_control() || "<>:\"|?*".contains(c) { '_' } else { c })
        .collect();
    let cleaned = cleaned.trim().trim_start_matches('.').trim().to_string();
    if cleaned.is_empty() {
        return "download".into();
    }
    if cleaned.chars().count() <= 120 {
        return cleaned;
    }
    let (stem, ext) = match cleaned.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && e.chars().count() <= 10 => (s.to_string(), format!(".{e}")),
        _ => (cleaned.clone(), String::new()),
    };
    let keep = 120 - ext.chars().count();
    stem.chars().take(keep).collect::<String>() + &ext
}

/// A MIME type as the page gave it, if it looks like one (type/subtype);
/// otherwise the generic one, and Android guesses from the name.
pub fn download_mime(offered: &str) -> &str {
    let ok = offered.len() <= 100
        && offered.split_once('/').is_some_and(|(t, s)| {
            !t.is_empty() && !s.is_empty() && offered.chars().all(|c| c.is_ascii_alphanumeric() || "/.+-_".contains(c))
        });
    if ok { offered } else { "application/octet-stream" }
}

fn save(phone: &impl Phone, params: &Value) -> Result<Value, String> {
    let data = params.get("data").and_then(Value::as_str).ok_or("No file data")?;
    if data.len() > MAX_SAVE_BASE64 {
        return Err("This file is too large to save on the phone (the limit is about 96 MB).".into());
    }
    let name = download_name(params.get("name").and_then(Value::as_str).unwrap_or(""));
    let mime = download_mime(params.get("mime").and_then(Value::as_str).unwrap_or(""));
    let saved = phone.save_download(&name, mime, data)?;
    log::event("app", "download_saved", json!({ "bytes": data.len() / 4 * 3 }));
    Ok(json!({ "name": saved }))
}

fn dispatch(access: &impl Phone, method: &str, params: Value) -> Result<Value, String> {
    match method {
        "network:get-info" => ensure_local_network(access).and_then(|_| network::get_info()),
        "network:scan" => ensure_local_network(access).and_then(|_| network::scan(params)),
        "network:permission" => Ok(json!({ "state": access.state() })),
        "network:request-permission" => Ok(json!({ "state": access.request() })),
        "network:open-settings" => access.open_settings().map(|_| Value::Null),
        "files:save" => save(access, &params),
        other => Err(format!("Not available to the page: {other}")),
    }
}

#[tauri::command]
pub async fn twig(app: AppHandle, method: String, params: Option<Value>) -> Result<Value, String> {
    if !page_may_call(&method) {
        log::event("security", "bridge_method_denied", json!({ "method": method }));
        return Err(format!("Not available to the page: {method}"));
    }
    let params = params.unwrap_or_else(|| json!({}));
    // Off the async runtime: a scan blocks on sockets for a few seconds, the
    // permission dialog blocks until it is answered, and a check downloads.
    tauri::async_runtime::spawn_blocking(move || {
        if update::METHODS.contains(&method.as_str()) {
            let u = app.try_state::<update::Updater>().ok_or("The updater did not start (see the log)")?;
            return update::page_call(&u, &app, &method, &params);
        }
        dispatch(&app, &method, params)
    })
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    /// A permission that starts in `state` and becomes `after` when asked.
    struct Fake {
        state: RefCell<String>,
        after: &'static str,
        asked: Cell<u32>,
    }
    fn fake(state: &str, after: &'static str) -> Fake {
        Fake { state: RefCell::new(state.into()), after, asked: Cell::new(0) }
    }
    impl Phone for Fake {
        fn state(&self) -> String {
            self.state.borrow().clone()
        }
        fn request(&self) -> String {
            self.asked.set(self.asked.get() + 1);
            *self.state.borrow_mut() = self.after.into();
            self.after.into()
        }
        fn open_settings(&self) -> Result<(), String> {
            Ok(())
        }
        fn save_download(&self, name: &str, _mime: &str, _base64: &str) -> Result<String, String> {
            Ok(name.into())
        }
    }

    /// Every `call('…')` in bridge.js, in order.
    fn bridge_calls() -> Vec<String> {
        BRIDGE_JS
            .split("call('")
            .skip(1)
            .filter_map(|rest| rest.split_once('\'').map(|(m, _)| m.to_string()))
            .collect()
    }

    #[test]
    fn bridge_js_calls_only_allowlisted_methods_and_uses_them_all() {
        let calls = bridge_calls();
        assert!(!calls.is_empty());
        for m in &calls {
            assert!(page_may_call(m), "bridge.js calls {m}, which the allowlist refuses");
        }
        for m in PAGE_METHODS {
            assert!(calls.iter().any(|c| c == m), "{m} is allowlisted but bridge.js never calls it");
        }
    }

    #[test]
    fn every_allowlisted_method_has_a_handler() {
        // update.rs answers its own (its every_method_is_answered test).
        for m in PAGE_METHODS.iter().filter(|m| !update::METHODS.contains(m)) {
            if let Err(e) = dispatch(&fake("granted", "granted"), m, json!({})) {
                assert!(!e.starts_with("Not available to the page"), "{m} has no handler");
            }
        }
    }

    #[test]
    fn the_updater_methods_are_allowlisted_and_routed() {
        for m in update::METHODS {
            assert!(page_may_call(m), "{m}");
        }
        assert_eq!(PAGE_METHODS.iter().filter(|m| m.starts_with("updates:")).count(), update::METHODS.len());
    }

    #[test]
    fn nothing_else_is_answered() {
        for m in ["fs:set-root", "fs:execute", "mcp-local:start", "update-find", ""] {
            assert!(!page_may_call(m), "{m}");
        }
    }

    #[test]
    fn bridge_js_has_no_desktop_namespaces() {
        // Their absence is how the chat-ui knows the feature is off here.
        for ns in ["fs:", "mcp:", "window:", "shell:", "artifacts:"] {
            assert!(!BRIDGE_JS.contains(&format!("    {ns} {{")), "{ns}");
        }
        assert!(BRIDGE_JS.contains("platform: 'android'"));
    }

    #[test]
    fn the_first_discovery_call_asks_once_and_proceeds_if_allowed() {
        let p = fake("prompt", "granted");
        let r = dispatch(&p, "network:scan", json!({ "subnet": "bad" }));
        assert_eq!(p.asked.get(), 1);
        // Past the permission: the scan itself refused the subnet.
        assert!(r.unwrap_err().contains("subnet"));
        dispatch(&p, "network:scan", json!({ "subnet": "bad" })).unwrap_err();
        assert_eq!(p.asked.get(), 1, "asked again once granted");
    }

    #[test]
    fn after_a_denial_discovery_fails_without_asking_again() {
        let p = fake("prompt", "prompt-with-rationale");
        for _ in 0..3 {
            for m in ["network:get-info", "network:scan"] {
                let e = dispatch(&p, m, json!({ "subnet": "192.168.0" })).unwrap_err();
                assert!(e.starts_with(LOCAL_NETWORK_DENIED), "{e}");
            }
        }
        assert_eq!(p.asked.get(), 1, "the retry loop re-asked");
        for state in ["denied", "prompt-with-rationale"] {
            let p = fake(state, "granted");
            assert!(dispatch(&p, "network:get-info", json!({})).unwrap_err().starts_with(LOCAL_NETWORK_DENIED));
            assert_eq!(p.asked.get(), 0);
        }
    }

    #[test]
    fn download_names_lose_paths_and_reserved_characters() {
        assert_eq!(download_name("report.pdf"), "report.pdf");
        assert_eq!(download_name("../../etc/passwd"), "passwd");
        assert_eq!(download_name("C:\\Users\\x\\a.txt"), "a.txt");
        assert_eq!(download_name("a<b>:c|d?.txt"), "a_b__c_d_.txt");
        assert_eq!(download_name(".bashrc"), "bashrc");
        assert_eq!(download_name("line\nbreak.md"), "line_break.md");
        for empty in ["", "   ", "/", "...", "dir/"] {
            assert_eq!(download_name(empty), "download", "{empty:?}");
        }
        let long = format!("{}.zip", "x".repeat(300));
        let cut = download_name(&long);
        assert_eq!(cut.chars().count(), 120);
        assert!(cut.ends_with(".zip"));
    }

    #[test]
    fn download_mime_types_are_checked() {
        assert_eq!(download_mime("application/json"), "application/json");
        assert_eq!(download_mime("image/svg+xml"), "image/svg+xml");
        for bad in ["", "json", "text/html; charset=utf-8", "a/b\nc", "/x", "x/"] {
            assert_eq!(download_mime(bad), "application/octet-stream", "{bad:?}");
        }
    }

    #[test]
    fn saving_cleans_the_name_and_refuses_what_it_cannot_carry() {
        let p = fake("granted", "granted");
        let r = dispatch(&p, "files:save", json!({ "name": "../x.json", "mime": "application/json", "data": "e30=" })).unwrap();
        assert_eq!(r["name"], "x.json");
        assert!(dispatch(&p, "files:save", json!({ "name": "x" })).is_err());
        let huge = "A".repeat(MAX_SAVE_BASE64 + 4);
        assert!(dispatch(&p, "files:save", json!({ "name": "x", "data": huge })).unwrap_err().contains("too large"));
    }

    #[test]
    fn the_persons_tap_asks_again() {
        let p = fake("prompt-with-rationale", "granted");
        assert_eq!(dispatch(&p, "network:request-permission", json!({})).unwrap()["state"], "granted");
        assert_eq!(p.asked.get(), 1);
        assert_eq!(dispatch(&p, "network:permission", json!({})).unwrap()["state"], "granted");
    }
}
