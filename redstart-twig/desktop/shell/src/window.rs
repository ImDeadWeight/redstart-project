//! The one window: the chat UI, from the `twig` protocol.
//!
//! Windows: no OS frame. The page draws the title bar and its minimise /
//! maximise / close buttons (the `twig-desktop` styles in the chat-ui's
//! app.css), which call `twig_window`. Electron had Windows draw those buttons
//! as an overlay. Tauri has no overlay, so the page draws them, and the old
//! height and colour agreement between two codebases is gone with it.
//! macOS: native traffic lights over the page's top bar.
//!
//! Containment: navigation off the `twig` origin is denied, except into an
//! artifact preview (`is_artifact_view`). A link the page
//! opens in a new window (a chat answer's citation, say) goes to the system
//! browser if it is http(s) or mailto, and is dropped otherwise. Electron let
//! those open as new app windows with the preload in them.
//!
//! Artifact popouts (`artifact_window`): the viewer's "open in a window" opens
//! the artifact in a second Twig window instead of the system browser, so
//! working on one with the agent needs no browser beside Twig. One window per
//! artifact, labelled `artifact-<id>`. It is the chat UI again, on its own
//! artifact page in window mode (`#/artifacts/<id>?window=1`: Twig's title
//! bar, the viewer's toolbar, no sidebar), built exactly as the main window is
//! (`app_window`), so the artifact sits in the same sandboxed frame it does
//! beside a chat. An earlier version loaded Nest's content URL straight into
//! the window: no toolbar, and an OS title bar that could not match Twig.
//!
//! It is NOT owned by the main window: Windows keeps an owned window in front
//! of its owner whatever you click, so Twig could never be brought in front of
//! its own popout (found 2026-11-30).

use serde_json::json;
use tauri::webview::NewWindowResponse;
use tauri::window::Color;
use tauri::{AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

use crate::bridge::BRIDGE_JS;
use crate::{log, protocol};

pub const LABEL: &str = "main";

/// Artifact popouts are `artifact-<artifact id>`.
pub const ARTIFACT_PREFIX: &str = "artifact-";

/// The chat-ui renders a little large for a desktop window at 100%, so the
/// whole page is zoomed, as Electron Twig did (UI_ZOOM 0.8). Uniformly, so
/// spacing and hit targets scale with the text.
const UI_ZOOM: f64 = 0.8;

/// oklch(0.12 0 0), the chat-ui's background, so the first frame is not white.
const BACKGROUND: Color = Color(6, 6, 6, 255);

pub fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme() && a.host_str() == b.host_str() && a.port_or_known_default() == b.port_or_known_default()
}

/// An artifact preview: Nest's content listener, `/a/<view token>/<file>`,
/// over http(s) on whichever host and port Nest named. The viewer's iframe
/// loads one.
///
/// It has to pass `on_navigation`: on macOS wry asks the navigation handler
/// about EVERY frame, iframes included, and gives it only the URL. So the
/// guard cancelled each preview ("navigation_denied", scheme https), and Twig
/// showed none, while the same artifact rendered in a browser (found
/// 2026-11-30). WebView2 on Windows asks about the top frame only.
///
/// What letting it through gives such a page: nothing of Twig's. The
/// capability (capabilities/main.json) has no `remote` entry, so Tauri's IPC
/// answers only the local `twig` origin; the viewer frames it with `sandbox`
/// and no allow-top-navigation; Nest serves it under its own sandbox CSP. The
/// token's shape is the content listener's own route (artifact-content.mjs:
/// two base64url parts joined by a dot), so no other page on any host passes.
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

pub fn open_or_focus(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(LABEL) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let origin = Url::parse(protocol::origin_url()).expect("origin URL");
    if let Err(e) = app_window(app, LABEL, origin, "Redstart Twig", (1280.0, 860.0)) {
        log::event("app", "window_failed", json!({ "reason": e.to_string() }));
    }
}

/// A Twig window showing the chat UI at `url` (on the `twig` origin): the main
/// window, or an artifact popout. Same frame, bridge, theme, zoom and
/// containment for both.
fn app_window(app: &AppHandle, label: &str, url: Url, title: &str, size: (f64, f64)) -> tauri::Result<WebviewWindow> {
    let nav_origin = url.clone();
    let opener = app.clone();
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::CustomProtocol(url))
        .title(title)
        .inner_size(size.0, size.1)
        .min_inner_size(480.0, 360.0);
    #[cfg(target_os = "macos")]
    let builder = builder.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true);
    #[cfg(not(target_os = "macos"))]
    let builder = builder.decorations(false).shadow(true);
    let built = builder
        // Redstart is dark-only (app.html). Without this the window follows
        // the system theme, and Tauri hands that theme to WebView2's
        // PreferredColorScheme, which is what draws WebView2's own UI: the
        // right-click menu, native tooltips and pickers came out light on a
        // light-mode system. The setting is per profile, so popouts share it.
        .theme(Some(tauri::Theme::Dark))
        .background_color(BACKGROUND)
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
    if let Err(e) = built.set_zoom(UI_ZOOM) {
        log::event("app", "zoom_failed", json!({ "reason": e.to_string() }));
    }
    Ok(built)
}

/// The popout's label, from the artifact's id (a UUID). Anything else is
/// refused rather than escaped: the label is only ever built from an id.
pub fn artifact_label(id: &str) -> Option<String> {
    let ok = !id.is_empty() && id.len() <= 64 && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_');
    ok.then(|| format!("{ARTIFACT_PREFIX}{id}"))
}

fn artifact_title(title: Option<&str>) -> String {
    match title.map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => format!("{} \u{2014} Redstart Twig", t.chars().take(120).collect::<String>()),
        None => "Artifact \u{2014} Redstart Twig".into(),
    }
}

/// The popout's page: the chat UI's artifact page in window mode. The id is
/// already label-safe (`artifact_label`), so it needs no escaping.
pub fn artifact_page_url(id: &str) -> Url {
    let mut u = Url::parse(protocol::origin_url()).expect("origin URL");
    u.set_fragment(Some(&format!("/artifacts/{id}?window=1")));
    u
}

/// The page tells a popout its artifact changed (`twig://artifact-changed`).
pub const ARTIFACT_CHANGED: &str = "twig://artifact-changed";

/// What the main window asked of an artifact popout (`twig_artifact_window`).
pub enum ArtifactAction<'a> {
    /// Open it, or bring the open one forward.
    Open { title: Option<&'a str> },
    /// The agent changed the artifact: the popout's viewer reloads, as the
    /// panel's does. Never opens one. Ok(true) if it was open.
    Changed,
    Close,
}

pub fn artifact_window(app: &AppHandle, id: &str, action: ArtifactAction) -> Result<bool, String> {
    let label = artifact_label(id).ok_or("Not an artifact id")?;
    let existing = app.get_webview_window(&label);
    match action {
        ArtifactAction::Close => match existing {
            Some(w) => w.close().map(|_| true).map_err(|e| e.to_string()),
            None => Ok(false),
        },
        ArtifactAction::Changed => {
            if existing.is_none() {
                return Ok(false);
            }
            app.emit_to(label.as_str(), ARTIFACT_CHANGED, json!({ "id": id })).map_err(|e| e.to_string())?;
            Ok(true)
        }
        ArtifactAction::Open { title } => {
            if let Some(w) = existing {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
                return Ok(true);
            }
            app_window(app, &label, artifact_page_url(id), &artifact_title(title), (1100.0, 820.0)).map_err(|e| {
                log::event("app", "artifact_window_failed", json!({ "reason": e.to_string() }));
                e.to_string()
            })?;
            log::event("app", "artifact_window_opened", serde_json::Value::Null);
            Ok(true)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_twig_origin_is_navigable() {
        let o = Url::parse(protocol::origin_url()).unwrap();
        assert!(same_origin(&o.join("/settings?x=1").unwrap(), &o));
        assert!(!same_origin(&Url::parse("http://192.168.1.20:19080/").unwrap(), &o));
        assert!(!same_origin(&Url::parse("https://example.com/").unwrap(), &o));
    }

    #[test]
    fn artifact_previews_are_navigable_and_nothing_else_off_origin_is() {
        let yes = [
            "https://admin.63vf62.nest.redstartdevelopment.com:8444/a/eyJhIjoiYiJ9.c2ln/index.html",
            "http://192.168.1.20:19084/a/eyJh_-0.sig-_9/",
            "http://192.168.1.20:19084/a/abc.def",
            "https://art.box.nest.example.com/a/abc.def/js/app.js?x=1",
        ];
        for u in yes {
            assert!(is_artifact_view(&Url::parse(u).unwrap()), "{u}");
        }
        let no = [
            "https://example.com/",
            "https://example.com/a/",
            "https://example.com/a/notatoken/index.html",
            "https://example.com/a/.sig/index.html",
            "https://example.com/a/abc./index.html",
            "https://example.com/a/ab%2Fc.def/x",
            "https://example.com/b/abc.def/index.html",
            "https://example.com/x/a/abc.def/index.html",
            "file:///a/abc.def/index.html",
            "twig://localhost/a/abc.def",
            "javascript:alert(1)",
        ];
        for u in no {
            assert!(!is_artifact_view(&Url::parse(u).unwrap()), "{u}");
        }
    }

    #[test]
    fn popout_labels_come_only_from_plain_ids() {
        assert_eq!(
            artifact_label("3f2c9a1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f").as_deref(),
            Some("artifact-3f2c9a1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f")
        );
        // A plain word still cannot name the main window: it gets the prefix.
        assert_eq!(artifact_label("main").as_deref(), Some("artifact-main"));
        let long = "x".repeat(65);
        for bad in ["", "../x", "a b", "a/b", "a:b", long.as_str()] {
            assert!(artifact_label(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn popouts_show_the_chat_ui_artifact_page_on_the_twig_origin() {
        let u = artifact_page_url("3f2c9a1e-7b4d");
        let o = Url::parse(protocol::origin_url()).unwrap();
        assert!(same_origin(&u, &o));
        assert_eq!(u.fragment(), Some("/artifacts/3f2c9a1e-7b4d?window=1"));
    }

    #[test]
    fn only_web_and_mail_links_leave_for_the_browser() {
        assert!(opens_externally(&Url::parse("https://example.com/a").unwrap()));
        assert!(opens_externally(&Url::parse("mailto:a@b.c").unwrap()));
        assert!(!opens_externally(&Url::parse("file:///C:/Windows/win.ini").unwrap()));
        assert!(!opens_externally(&Url::parse("javascript:alert(1)").unwrap()));
    }
}
