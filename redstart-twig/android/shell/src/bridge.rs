//! What the page may ask of the shell.
//!
//! `bridge.js` (an initialization script, so it runs before the page's own
//! scripts on every load) defines `window.redstartTwigAPI` with desktop Twig's
//! shape, minus what a phone has no use for. Each call lands on `twig`, which
//! answers only the methods in PAGE_METHODS. On desktop those are forwarded to
//! twigd; there is no twigd here (no Node on Android), so the shell answers
//! them itself.

use serde_json::{json, Value};
use tauri::AppHandle;

use crate::{log, network};

pub const BRIDGE_JS: &str = include_str!("bridge.js");

/// The page-callable methods.
pub const PAGE_METHODS: &[&str] = &["network:get-info", "network:scan"];

pub fn page_may_call(method: &str) -> bool {
    PAGE_METHODS.contains(&method)
}

fn dispatch(method: &str, params: Value) -> Result<Value, String> {
    match method {
        "network:get-info" => network::get_info(),
        "network:scan" => network::scan(params),
        other => Err(format!("Not available to the page: {other}")),
    }
}

#[tauri::command]
pub async fn twig(_app: AppHandle, method: String, params: Option<Value>) -> Result<Value, String> {
    if !page_may_call(&method) {
        log::event("security", "bridge_method_denied", json!({ "method": method }));
        return Err(format!("Not available to the page: {method}"));
    }
    let params = params.unwrap_or_else(|| json!({}));
    // Off the async runtime: a scan blocks on sockets for a few seconds.
    tauri::async_runtime::spawn_blocking(move || dispatch(&method, params))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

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
            if let Err(e) = dispatch(m, json!({})) {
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
}
