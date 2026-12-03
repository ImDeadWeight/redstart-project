//! The chat UI's origin: the `twig` custom protocol, `http://twig.localhost/`.
//!
//! The same origin Twig has on Windows, and for the same reason: Tauri counts
//! a registered custom protocol as a LOCAL origin (the page reaches the shell's
//! commands with no `remote` capability), and it is the same on every launch,
//! so localStorage and IndexedDB survive (spike 2026-12-03: kept across a
//! process kill on Android 17).
//!
//! The rules are desktop Twig's (redstart-twig/desktop/shell/src/protocol.rs),
//! kept in step by hand. The difference is where files come from: the chat-ui
//! bundle is embedded in the app (`frontendDist`) and read through Tauri's
//! asset resolver, not from a folder on disk, so there is no on-disk path to
//! contain. The lexical checks stay anyway: a request either names a file in
//! the bundle or gets a refusal, never a guess.
//!   - `..`, backslashes, colons, NULs: 403
//!   - an extensionless path other than `/` is an API call that should have
//!     gone to the configured Nest: a JSON 503 saying so, not index.html
//!     (which the UI would try to parse as JSON)
//!   - a missing file falls back to index.html (the SPA's routes; the
//!     resolver's own fallback)
//!   - every response carries the CSP below and `Cache-Control: no-store`

use std::path::{Component, Path};

use percent_encoding::percent_decode_str;
use tauri::http::{header, Response, StatusCode};
use tauri::{AppHandle, Runtime};

pub const SCHEME: &str = "twig";

/// Android serves a custom protocol as `http://<scheme>.localhost`, as Windows does.
pub const ORIGIN: &str = "http://twig.localhost/";

/// Desktop Twig's CSP, unchanged. connect-src and frame-src stay open to any
/// http(s) address because Nest's address (and its artifact content origin)
/// is only known at run time.
pub const CSP: &str = "default-src 'self'; \
script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; \
style-src 'self' 'unsafe-inline'; \
img-src 'self' data: blob:; \
connect-src 'self' http: https: ws: wss: ipc: http://ipc.localhost; \
frame-src http: https:; \
font-src 'self' data:; \
worker-src 'self' blob:";

/// What to answer, decided without touching the bundle (unit-tested).
#[derive(Debug, PartialEq)]
pub enum Answer {
    /// This bundle path (no leading slash). Missing → the resolver's index.html.
    Asset(String),
    Forbidden,
    BadRequest,
    NoServer,
}

/// `uri_path` is the request's path, still percent-encoded, without the query.
pub fn decide(uri_path: &str) -> Answer {
    let Ok(decoded) = percent_decode_str(uri_path).decode_utf8() else { return Answer::BadRequest };
    let rel = decoded.trim_start_matches('/');
    if rel.contains('\\') || rel.contains('\0') || rel.contains(':') {
        return Answer::Forbidden;
    }
    let mut parts = Vec::new();
    for c in Path::new(rel).components() {
        match c {
            Component::Normal(part) => parts.push(part.to_string_lossy().into_owned()),
            Component::CurDir => {}
            _ => return Answer::Forbidden,
        }
    }
    let ext = Path::new(rel).extension().and_then(|e| e.to_str()).unwrap_or("");
    if ext.is_empty() && !rel.is_empty() {
        return Answer::NoServer;
    }
    if parts.is_empty() {
        return Answer::Asset("index.html".into());
    }
    Answer::Asset(parts.join("/"))
}

fn base(status: StatusCode, ctype: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, ctype)
        .header(header::CONTENT_SECURITY_POLICY, CSP)
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .unwrap()
}

pub fn respond<R: Runtime>(app: &AppHandle<R>, uri_path: &str) -> Response<Vec<u8>> {
    match decide(uri_path) {
        Answer::BadRequest => base(StatusCode::BAD_REQUEST, "text/plain", b"Bad request".to_vec()),
        Answer::Forbidden => base(StatusCode::FORBIDDEN, "text/plain", b"Forbidden".to_vec()),
        Answer::NoServer => base(
            StatusCode::SERVICE_UNAVAILABLE,
            "application/json",
            r#"{"error":"No server configured. Go to Settings → Server to enter your Redstart Nest address."}"#.as_bytes().to_vec(),
        ),
        Answer::Asset(path) => match app.asset_resolver().get(path) {
            Some(asset) => {
                let ctype = asset.mime_type().to_string();
                base(StatusCode::OK, &ctype, asset.bytes().to_vec())
            }
            None => base(StatusCode::NOT_FOUND, "text/plain", b"Not found".to_vec()),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_csp_is_desktop_twigs() {
        assert!(CSP.contains("frame-src http: https:;"));
        assert!(CSP.contains("script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval';"));
        assert!(!CSP.contains("frame-src *") && !CSP.contains("frame-ancestors"));
    }

    #[test]
    fn the_rules_desktop_twig_has() {
        assert_eq!(decide("/"), Answer::Asset("index.html".into()));
        assert_eq!(decide("/_app/start.js"), Answer::Asset("_app/start.js".into()));
        assert_eq!(decide("/./_app/start.js"), Answer::Asset("_app/start.js".into()));
        assert_eq!(decide("/redstart%20twig.svg"), Answer::Asset("redstart twig.svg".into()));
        // an API call with no server configured
        assert_eq!(decide("/props"), Answer::NoServer);
        assert_eq!(decide("/v1/chat/completions"), Answer::NoServer);
    }

    #[test]
    fn nothing_but_a_plain_bundle_path_is_asked_for() {
        for p in ["/../secret.txt", "/%2e%2e/secret.txt", "/_app/..%2f..%2fsecret.txt", "/..%5csecret.txt", "/C:/Windows/win.ini", "/%00.js"] {
            assert_eq!(decide(p), Answer::Forbidden, "{p}");
        }
        assert_eq!(decide("/%ff.js"), Answer::BadRequest);
    }

    #[test]
    fn refusals_carry_the_csp_and_no_store() {
        let r = base(StatusCode::SERVICE_UNAVAILABLE, "application/json", vec![]);
        assert_eq!(r.headers()[header::CONTENT_SECURITY_POLICY], CSP);
        assert_eq!(r.headers()[header::CACHE_CONTROL], "no-store");
    }
}
