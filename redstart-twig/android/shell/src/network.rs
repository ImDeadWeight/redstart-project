//! Finding a Redstart Nest on the local network: desktop Twig's
//! `daemon/network.mjs`, ported to Rust because there is no Node on Android.
//!
//! Not built yet (plan Phase 2). Until then both methods fail, which the
//! chat-ui's connect loop treats as "nothing found": the loading screen offers
//! Settings → Server, where an address can be typed.

use serde_json::Value;

const NOT_YET: &str = "Automatic discovery is not built yet. Enter your Nest's address in Settings → Server.";

pub fn get_info() -> Result<Value, String> {
    Err(NOT_YET.into())
}

pub fn scan(_params: Value) -> Result<Value, String> {
    Err(NOT_YET.into())
}
