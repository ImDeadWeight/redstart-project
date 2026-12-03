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

use serde_json::{json, Value};
use tauri::AppHandle;

use crate::{android, log, network};

pub const BRIDGE_JS: &str = include_str!("bridge.js");

/// The page-callable methods.
pub const PAGE_METHODS: &[&str] = &[
    "network:get-info",
    "network:scan",
    "network:permission",
    "network:request-permission",
    "network:open-settings",
];

/// Discovery's error while the permission is not granted. The chat-ui keys on
/// this prefix to explain and offer the button (twig.ts).
pub const LOCAL_NETWORK_DENIED: &str = "local-network-denied";

pub fn page_may_call(method: &str) -> bool {
    PAGE_METHODS.contains(&method)
}

/// The permission, as the bridge sees it (android.rs on a phone; a fake in tests).
pub trait LocalNetworkAccess {
    fn state(&self) -> String;
    fn request(&self) -> String;
    fn open_settings(&self) -> Result<(), String>;
}

impl LocalNetworkAccess for AppHandle {
    fn state(&self) -> String {
        android::local_network_state(self)
    }
    fn request(&self) -> String {
        android::request_local_network(self)
    }
    fn open_settings(&self) -> Result<(), String> {
        android::open_app_settings(self)
    }
}

/// Granted, or (never asked) granted now; otherwise LOCAL_NETWORK_DENIED.
fn ensure_local_network(access: &impl LocalNetworkAccess) -> Result<(), String> {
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

fn dispatch(access: &impl LocalNetworkAccess, method: &str, params: Value) -> Result<Value, String> {
    match method {
        "network:get-info" => ensure_local_network(access).and_then(|_| network::get_info()),
        "network:scan" => ensure_local_network(access).and_then(|_| network::scan(params)),
        "network:permission" => Ok(json!({ "state": access.state() })),
        "network:request-permission" => Ok(json!({ "state": access.request() })),
        "network:open-settings" => access.open_settings().map(|_| Value::Null),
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
    // Off the async runtime: a scan blocks on sockets for a few seconds, and
    // the permission dialog blocks until it is answered.
    tauri::async_runtime::spawn_blocking(move || dispatch(&app, &method, params))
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
    impl LocalNetworkAccess for Fake {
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
        for m in PAGE_METHODS {
            if let Err(e) = dispatch(&fake("granted", "granted"), m, json!({})) {
                assert!(!e.starts_with("Not available to the page"), "{m} has no handler");
            }
        }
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
        for ns in ["fs:", "mcp:", "window:", "shell:", "artifacts:", "updates:"] {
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
    fn the_persons_tap_asks_again() {
        let p = fake("prompt-with-rationale", "granted");
        assert_eq!(dispatch(&p, "network:request-permission", json!({})).unwrap()["state"], "granted");
        assert_eq!(p.asked.get(), 1);
        assert_eq!(dispatch(&p, "network:permission", json!({})).unwrap()["state"], "granted");
    }
}
