//! The one window: the chat UI, from the `twig` protocol, full screen.
//!
//! Containment is desktop Twig's (redstart-twig/desktop/shell/src/window.rs),
//! kept in step by hand: navigation off the `twig` origin is denied, except
//! into an artifact preview (`is_artifact_view`); a link the page opens in a
//! new window goes to the system browser if it is http(s) or mailto, and is
//! dropped otherwise. What desktop has and a phone does not: the frameless
//! title bar, the UI zoom, artifact popout windows.

use serde_json::json;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

use crate::bridge::BRIDGE_JS;
use crate::{log, protocol};

pub const LABEL: &str = "main";

pub fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme() && a.host_str() == b.host_str() && a.port_or_known_default() == b.port_or_known_default()
}

/// An artifact preview: Nest's content listener, `/a/<view token>/<file>`,
/// which the viewer's sandboxed iframe loads. Desktop's rule, unchanged: the
/// token's shape is the content listener's own route, so no other page passes.
pub fn is_artifact_view(url: &Url) -> bool {
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return false;
    }
    let mut parts = url.path().splitn(4, '/');
    let (Some(""), Some("a"), Some(token)) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let b64url = |s: &str| !s.is_empty() && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_');
    matches!(token.split_once('.'), Some((body, sig)) if b64url(body) && b64url(sig))
}

/// Which links leave for the system browser.
pub fn opens_externally(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "mailto")
}

pub fn open(app: &AppHandle) -> tauri::Result<()> {
    let origin = Url::parse(protocol::ORIGIN).expect("origin URL");
    let nav_origin = origin.clone();
    let opener = app.clone();
    WebviewWindowBuilder::new(app, LABEL, WebviewUrl::CustomProtocol(origin))
        .initialization_script(BRIDGE_JS)
        .on_new_window(move |url, _| {
            if opens_externally(&url) {
                if let Err(e) = opener.opener().open_url(url.as_str(), None::<&str>) {
                    log::event("app", "open_external_failed", json!({ "reason": e.to_string() }));
                }
            } else {
                log::event("security", "window_open_denied", json!({ "scheme": url.scheme() }));
            }
            NewWindowResponse::Deny
        })
        .on_navigation(move |to| {
            let ok = same_origin(to, &nav_origin) || is_artifact_view(to);
            if !ok {
                log::event("security", "navigation_denied", json!({ "scheme": to.scheme() }));
            }
            ok
        })
        .build()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_origin_is_the_only_place_the_window_goes() {
        let o = Url::parse(protocol::ORIGIN).unwrap();
        assert!(same_origin(&Url::parse("http://twig.localhost/#/chat/1").unwrap(), &o));
        assert!(!same_origin(&Url::parse("https://twig.localhost/").unwrap(), &o));
        assert!(!same_origin(&Url::parse("http://192.168.1.20:19080/").unwrap(), &o));
        assert!(!same_origin(&Url::parse("https://example.com/").unwrap(), &o));
    }

    #[test]
    fn artifact_previews_pass_and_lookalikes_do_not() {
        for u in ["http://192.168.0.5:19081/a/abc.def/index.html", "https://x.nest.redstartdevelopment.com:8444/a/A-b_1.Z9/"] {
            assert!(is_artifact_view(&Url::parse(u).unwrap()), "{u}");
        }
        for u in ["https://evil.example/a/notatoken/", "https://evil.example/b/abc.def/", "twig://localhost/a/abc.def", "https://e.x/a/abc.de%2Ff/"] {
            assert!(!is_artifact_view(&Url::parse(u).unwrap()), "{u}");
        }
    }

    #[test]
    fn only_web_and_mail_links_leave() {
        assert!(opens_externally(&Url::parse("https://example.com").unwrap()));
        assert!(opens_externally(&Url::parse("mailto:a@b.c").unwrap()));
        for u in ["file:///sdcard/x", "intent://scan/#Intent;end", "javascript:alert(1)", "twig://localhost/"] {
            assert!(!opens_externally(&Url::parse(u).unwrap()), "{u}");
        }
    }
}
