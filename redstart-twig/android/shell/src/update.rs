//! Twig for Android's updater: desktop Twig's (redstart-twig/desktop/shell/src/
//! update.rs) without tauri-plugin-updater, which is desktop-only.
//!
//!   GitHub's release list   which release carries twig-android-latest.json
//!                           (the rules of shared/update-feed.mjs, ported)
//!   that manifest           the APK's URL and its minisign signature
//!   this module             download the APK, VERIFY THE SIGNATURE against the
//!                           public key compiled in here (desktop's, one key
//!                           for every app), and require the version the
//!                           signature was made for to be the one offered
//!   UpdatesPlugin.kt        the network (the system's TLS and certificate
//!                           store) and Android's package installer
//!
//! Nothing installs silently. A verified download is "ready", and Install hands
//! it to Android's installer, which asks the person to confirm every time (the
//! session asks for USER_ACTION_REQUIRED). Android adds its own check on top of
//! ours: an update signed with a different certificate is refused.
//!
//! "Check automatically" means check and download, every six hours while Twig
//! is open. The APK is about 12 MB.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use minisign_verify::{PublicKey, Signature};
use serde_json::{json, Value};

use crate::log;

/// The manifest the release workflow publishes beside the APK
/// (tooling/make-shell-manifests.mjs, android mode).
pub const MANIFEST: &str = "twig-android-latest.json";
/// The one platform in it.
pub const PLATFORM: &str = "android-aarch64";
/// Desktop Twig's and Nest's updater key (plugins.updater.pubkey in their
/// tauri.conf.json). test-packaging checks the two agree.
pub const PUBLIC_KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEI1RjZERDRDRTM5MDdEQjkKUldTNWZaRGpUTjMydFR1L2grZkhYd1JORkVTbXF4RExiUEpsbmZmbWRGa1I0UDdGMzB1TEtqZUkK";
const RELEASES_API: &str = "https://api.github.com/repos/ImDeadWeight/redstart-project/releases?per_page=30";
const DOWNLOADS: &str = "https://github.com/ImDeadWeight/redstart-project/releases/download/";
/// The release list is about 100 KB a page; the manifest well under 1 KB.
const MAX_TEXT_BYTES: u64 = 4 * 1024 * 1024;
/// About four times today's APK.
const MAX_APK_BYTES: u64 = 64 * 1024 * 1024;

pub const FIRST_CHECK_DELAY: Duration = Duration::from_secs(60);
pub const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

/// The page-callable methods (bridge.rs routes `updates:*` here).
pub const METHODS: &[&str] = &["updates:status", "updates:check", "updates:set-auto", "updates:install"];

/// Install refuses with this prefix until the person lets Twig install apps
/// (Settings → Apps → Special app access → Install unknown apps).
pub const INSTALL_NOT_ALLOWED: &str = "install-not-allowed";

/// What the updater needs from the phone: UpdatesPlugin.kt on Android, a fake
/// in tests.
pub trait UpdatePhone {
    /// GET, following redirects; the body as text, at most `max` bytes.
    fn get_text(&self, url: &str, max: u64) -> Result<String, String>;
    /// GET into `dest`, at most `max` bytes; returns the size.
    fn download(&self, url: &str, dest: &Path, max: u64) -> Result<u64, String>;
    /// Whether Android lets this app install packages (API 26+: the person's
    /// "Install unknown apps" switch for Twig).
    fn can_install(&self) -> bool;
    /// That switch's page in Settings.
    fn open_install_settings(&self) -> Result<(), String>;
    /// Hands the APK to Android's installer, which asks the person to confirm.
    fn install(&self, apk: &Path) -> Result<(), String>;
}

// ---- versions and releases (shared/update-feed.mjs, ported) ----

#[derive(Debug, Clone, PartialEq)]
enum Pre {
    Num(u64),
    Text(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Version {
    core: [u64; 3],
    pre: Vec<Pre>,
    pub text: String,
}

/// A semver version, a leading "v" allowed, no build metadata (update-feed.mjs
/// parseVersion: a version it does not understand is skipped, not guessed at).
pub fn parse_version(text: &str) -> Option<Version> {
    let t = text.trim();
    let bare = t.strip_prefix('v').unwrap_or(t);
    let (core, pre) = match bare.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (bare, None),
    };
    let nums: Vec<&str> = core.split('.').collect();
    if nums.len() != 3 {
        return None;
    }
    let mut c = [0u64; 3];
    for (i, n) in nums.iter().enumerate() {
        if n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        c[i] = n.parse().ok()?;
    }
    let mut ids = Vec::new();
    if let Some(p) = pre {
        for id in p.split('.') {
            if id.is_empty() || !id.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-') {
                return None;
            }
            ids.push(if id.bytes().all(|b| b.is_ascii_digit()) {
                Pre::Num(id.parse().ok()?)
            } else {
                Pre::Text(id.to_string())
            });
        }
    }
    Some(Version { core: c, pre: ids, text: bare.to_string() })
}

/// Semver precedence (semver.org §11), as update-feed.mjs compareVersions.
pub fn compare_versions(a: &Version, b: &Version) -> std::cmp::Ordering {
    use std::cmp::Ordering::*;
    if a.core != b.core {
        return a.core.cmp(&b.core);
    }
    match (a.pre.is_empty(), b.pre.is_empty()) {
        (true, true) => return Equal,
        (true, false) => return Greater,
        (false, true) => return Less,
        _ => {}
    }
    for (x, y) in a.pre.iter().zip(&b.pre) {
        let o = match (x, y) {
            (Pre::Num(x), Pre::Num(y)) => x.cmp(y),
            (Pre::Num(_), Pre::Text(_)) => Less,
            (Pre::Text(_), Pre::Num(_)) => Greater,
            (Pre::Text(x), Pre::Text(y)) => x.cmp(y),
        };
        if o != Equal {
            return o;
        }
    }
    a.pre.len().cmp(&b.pre.len())
}

/// The newest release that carries MANIFEST and is newer than `current`, from
/// GitHub's "list releases" response (update-feed.mjs pickUpdateRelease): no
/// drafts, versions only, a stable install never moves to a prerelease, and
/// GitHub's own prerelease flag is ignored.
pub fn pick_release(releases: &Value, current: &str) -> Option<(String, Version)> {
    let current = parse_version(current)?;
    let mut best: Option<(String, Version)> = None;
    for r in releases.as_array()? {
        if r["draft"].as_bool() == Some(true) {
            continue;
        }
        let Some(tag) = r["tag_name"].as_str() else { continue };
        let Some(v) = parse_version(tag) else { continue };
        let carries = r["assets"].as_array().is_some_and(|a| a.iter().any(|x| x["name"] == MANIFEST));
        if !carries {
            continue;
        }
        if current.pre.is_empty() && !v.pre.is_empty() {
            continue;
        }
        if compare_versions(&v, &current) != std::cmp::Ordering::Greater {
            continue;
        }
        if best.as_ref().is_some_and(|(_, b)| compare_versions(&v, b) != std::cmp::Ordering::Greater) {
            continue;
        }
        best = Some((tag.to_string(), v));
    }
    best
}

/// A release's download folder (update-feed.mjs feedUrlForTag). Only a tag
/// parse_version accepted gets here (letters, digits, '.', '-', a leading
/// 'v'), which encodeURIComponent leaves as it is, so neither side encodes.
pub fn release_dir(tag: &str) -> String {
    format!("{DOWNLOADS}{tag}/")
}

/// What a manifest offers, once it has been checked.
#[derive(Debug, Clone, PartialEq)]
pub struct Offer {
    pub version: String,
    pub url: String,
    pub signature: String,
}

/// The manifest, checked: the version it announces is the release's own, and
/// the APK lives in that release's folder (so a manifest cannot point the
/// download anywhere else). The signature is checked after the download.
pub fn read_manifest(text: &str, version: &Version, dir: &str) -> Result<Offer, String> {
    let m: Value = serde_json::from_str(text).map_err(|_| format!("{MANIFEST} is not JSON"))?;
    let announced = m["version"].as_str().and_then(parse_version).ok_or(format!("{MANIFEST} has no version"))?;
    if compare_versions(&announced, version) != std::cmp::Ordering::Equal {
        return Err(format!("{MANIFEST} announces {} in the {} release", announced.text, version.text));
    }
    let p = &m["platforms"][PLATFORM];
    let url = p["url"].as_str().ok_or(format!("{MANIFEST} has no {PLATFORM} build"))?;
    let signature = p["signature"].as_str().filter(|s| !s.is_empty()).ok_or(format!("{MANIFEST}: the APK is not signed"))?;
    let file = url.strip_prefix(dir).ok_or(format!("{MANIFEST} points outside its release"))?;
    if file.is_empty() || file.contains('/') || !file.ends_with(".apk") {
        return Err(format!("{MANIFEST} does not point at an APK"));
    }
    Ok(Offer { version: version.text.clone(), url: url.to_string(), signature: signature.to_string() })
}

fn b64_text(s: &str, what: &str) -> Result<String, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(s.trim())
        .map_err(|_| format!("The {what} is not base64"))?;
    String::from_utf8(bytes).map_err(|_| format!("The {what} is not text"))
}

/// The file's minisign signature (Tauri's .sig: base64 of the signature
/// file) checked against `public_key` (base64 of the .pub file), and the
/// version in its trusted comment (`tauri signer sign --app-version`) checked
/// against `version`. Unlike desktop's updater, which accepts signatures made
/// before the CLI recorded a version, a signature without one is refused:
/// every Android release is signed with it, so there is no older kind to
/// accept, and without it a manifest could pair an old, genuinely signed APK
/// with a new version number.
pub fn verify_file(path: &Path, signature: &str, public_key: &str, version: &Version) -> Result<(), String> {
    let pk = PublicKey::decode(&b64_text(public_key, "public key")?).map_err(|e| format!("Bad public key: {e}"))?;
    let sig = Signature::decode(&b64_text(signature, "signature")?).map_err(|e| format!("Bad signature: {e}"))?;
    let mut v = pk.verify_stream(&sig).map_err(|e| format!("The update's signature is not from Redstart's key: {e}"))?;
    let mut f = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = std::io::Read::read(&mut f, &mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        v.update(&buf[..n]);
    }
    v.finalize().map_err(|_| "The downloaded update failed its signature check".to_string())?;
    // Only now is the trusted comment trustworthy: finalize checked the
    // global signature, which covers it.
    let signed = sig
        .trusted_comment()
        .split('\t')
        .find_map(|f| f.strip_prefix("version:"))
        .ok_or("The update's signature does not name a version")?;
    match parse_version(signed) {
        Some(s) if compare_versions(&s, version) == std::cmp::Ordering::Equal => Ok(()),
        _ => Err(format!("The update was signed as {signed}, not {}", version.text)),
    }
}

// ---- where it looks: GitHub, or (debug builds only) a test feed ----

/// Where the updater looks. A release build always asks GitHub with the key
/// above. A debug build may instead read `<data>/shell/update-test.json`,
/// `{ "manifestUrl": "http://<pc>:<port>/twig-android-latest.json",
/// "publicKey": "<base64 .pub>" }`, so the whole path can be tried on a phone
/// against a throwaway key; release builds compile that out.
#[derive(Debug, Clone)]
pub struct Feed {
    /// None: GitHub's release list picks the release.
    pub manifest_url: Option<String>,
    pub public_key: String,
}

impl Feed {
    pub fn github() -> Feed {
        Feed { manifest_url: None, public_key: PUBLIC_KEY.into() }
    }

    #[cfg(debug_assertions)]
    pub fn test_feed(text: &str) -> Option<Feed> {
        let v: Value = serde_json::from_str(text).ok()?;
        Some(Feed {
            manifest_url: Some(v["manifestUrl"].as_str()?.to_string()),
            public_key: v["publicKey"].as_str()?.to_string(),
        })
    }
}

// ---- the updater ----

struct Pending {
    version: Version,
    offer: Offer,
    path: PathBuf,
}

pub struct Updater {
    /// False on a debug build with no test feed: the page says so.
    pub active: bool,
    current: String,
    feed: Feed,
    /// Downloads go here (the app's cache; cleared at start-up).
    dir: PathBuf,
    /// The "check automatically" setting.
    state_path: PathBuf,
    status: Mutex<Value>,
    pending: Mutex<Option<Pending>>,
    checking: AtomicBool,
    emit: Box<dyn Fn(Value) + Send + Sync>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// On unless the file says `"autoUpdate": false` (desktop's rule and file).
pub fn auto_enabled_in(text: Option<&str>) -> bool {
    text.and_then(|t| serde_json::from_str::<Value>(t).ok())
        .map(|v| v["autoUpdate"] != json!(false))
        .unwrap_or(true)
}

impl Updater {
    pub fn new(
        active: bool,
        current: &str,
        feed: Feed,
        dir: PathBuf,
        state_path: PathBuf,
        emit: Box<dyn Fn(Value) + Send + Sync>,
    ) -> Updater {
        // Whatever an earlier run left: installed (we are it now) or not, a
        // stale APK is not worth 12 MB of the phone's storage.
        let _ = fs::remove_dir_all(&dir);
        Updater {
            active,
            current: current.to_string(),
            feed,
            dir,
            state_path,
            status: Mutex::new(json!({ "state": "idle", "version": null, "error": null, "checkedAt": null })),
            pending: Mutex::new(None),
            checking: AtomicBool::new(false),
            emit,
        }
    }

    fn state(&self) -> String {
        self.status.lock().unwrap()["state"].as_str().unwrap_or("idle").to_string()
    }

    pub fn auto_enabled(&self) -> bool {
        auto_enabled_in(fs::read_to_string(&self.state_path).ok().as_deref())
    }

    /// What Settings → Updates shows (desktop's shape).
    pub fn page_status(&self) -> Value {
        let mut s = self.status.lock().unwrap().clone();
        s["supported"] = json!(self.active);
        s["auto"] = json!(self.auto_enabled());
        s["current"] = json!(self.current);
        s
    }

    fn set_status(&self, patch: Value) {
        {
            let mut s = self.status.lock().unwrap();
            if let (Value::Object(cur), Value::Object(p)) = (&mut *s, patch) {
                for (k, v) in p {
                    cur.insert(k, v);
                }
            }
        }
        (self.emit)(self.page_status());
    }

    pub fn set_auto(&self, on: bool) -> Result<Value, String> {
        let mut state = fs::read_to_string(&self.state_path)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        state["autoUpdate"] = json!(on);
        if let Some(d) = self.state_path.parent() {
            fs::create_dir_all(d).map_err(|e| e.to_string())?;
        }
        fs::write(&self.state_path, serde_json::to_string_pretty(&state).unwrap()).map_err(|e| e.to_string())?;
        log::event("update", "auto_set", json!({ "enabled": on }));
        let s = self.page_status();
        (self.emit)(s.clone());
        Ok(s)
    }

    /// One check, and the download if it finds something. `manual` (Check
    /// now) runs even with automatic checks off. Blocks: call it off the main
    /// thread.
    pub fn check_now(&self, phone: &impl UpdatePhone, manual: bool) -> Value {
        if !self.active {
            return self.page_status();
        }
        let state = self.state();
        if state == "downloading" || state == "ready" || (!manual && !self.auto_enabled()) {
            return self.page_status();
        }
        if self.checking.swap(true, Ordering::SeqCst) {
            return self.page_status();
        }
        self.set_status(json!({ "state": "checking", "error": null }));
        let mut patch = match self.check_and_download(phone) {
            Ok(Some(version)) => json!({ "state": "ready", "version": version, "error": null }),
            Ok(None) => json!({ "state": "idle", "version": null, "error": null }),
            Err(e) => {
                log::event("update", "check_failed", json!({ "message": e }));
                json!({ "state": "error", "error": e })
            }
        };
        patch["checkedAt"] = json!(now_ms());
        self.set_status(patch);
        self.checking.store(false, Ordering::SeqCst);
        self.page_status()
    }

    /// The release and its manifest: from GitHub, or the test feed's URL.
    fn find(&self, phone: &impl UpdatePhone) -> Result<Option<(Version, Offer)>, String> {
        let (version, manifest_url, dir) = match &self.feed.manifest_url {
            None => {
                let text = phone.get_text(RELEASES_API, MAX_TEXT_BYTES)?;
                let releases: Value = serde_json::from_str(&text).map_err(|_| "GitHub's answer was not JSON".to_string())?;
                let Some((tag, version)) = pick_release(&releases, &self.current) else { return Ok(None) };
                let dir = release_dir(&tag);
                (version, format!("{dir}{MANIFEST}"), dir)
            }
            Some(url) => {
                let dir = url.rsplit_once('/').map(|(d, _)| format!("{d}/")).ok_or("Bad test feed URL")?;
                let text = phone.get_text(url, MAX_TEXT_BYTES)?;
                let m: Value = serde_json::from_str(&text).map_err(|_| format!("{MANIFEST} is not JSON"))?;
                let version = m["version"].as_str().and_then(parse_version).ok_or(format!("{MANIFEST} has no version"))?;
                let current = parse_version(&self.current).ok_or("This build's version is not a version")?;
                if compare_versions(&version, &current) != std::cmp::Ordering::Greater {
                    return Ok(None);
                }
                (version, url.clone(), dir)
            }
        };
        log::event("update", "found", json!({ "version": version.text, "from": self.current }));
        let text = phone.get_text(&manifest_url, MAX_TEXT_BYTES)?;
        let offer = read_manifest(&text, &version, &dir)?;
        Ok(Some((version, offer)))
    }

    fn check_and_download(&self, phone: &impl UpdatePhone) -> Result<Option<String>, String> {
        let Some((version, offer)) = self.find(phone)? else { return Ok(None) };
        self.set_status(json!({ "state": "downloading", "version": version.text, "error": null }));
        log::event("update", "download_started", json!({ "version": version.text }));
        fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let part = self.dir.join("download.part");
        let path = self.dir.join(format!("redstart-twig-{}.apk", version.text));
        let _ = fs::remove_file(&part);
        let got = phone.download(&offer.url, &part, MAX_APK_BYTES).and_then(|_| {
            verify_file(&part, &offer.signature, &self.feed.public_key, &version)
        });
        if let Err(e) = got {
            let _ = fs::remove_file(&part);
            return Err(e);
        }
        fs::rename(&part, &path).map_err(|e| e.to_string())?;
        log::event("update", "downloaded", json!({ "version": version.text }));
        let v = version.text.clone();
        *self.pending.lock().unwrap() = Some(Pending { version, offer, path });
        Ok(Some(v))
    }

    /// Hands the verified APK to Android's installer. The person confirms (or
    /// not) in Android's own dialog; on success Android replaces this app and
    /// its process ends. Until then the update stays ready, so a cancelled
    /// dialog can be reopened from Settings.
    pub fn install(&self, phone: &impl UpdatePhone) -> Result<Value, String> {
        let pending = self.pending.lock().unwrap();
        let Some(p) = pending.as_ref() else { return Err("No update is ready to install".into()) };
        if !phone.can_install() {
            log::event("update", "install_not_allowed", Value::Null);
            let _ = phone.open_install_settings();
            return Err(format!(
                "{INSTALL_NOT_ALLOWED}: Allow Redstart Twig to install apps (the switch Android just opened), then choose Install update again."
            ));
        }
        // Again, right before it leaves our hands: the cache is ours alone,
        // but this costs a second.
        verify_file(&p.path, &p.offer.signature, &self.feed.public_key, &p.version)?;
        log::event("update", "install_requested", json!({ "version": p.version.text }));
        phone.install(&p.path)?;
        Ok(self.page_status())
    }
}

/// The updater for this app, managed as state, and its timer: the first
/// automatic check a minute after start, then every six hours.
pub fn setup(app: &tauri::AppHandle) -> Result<(), String> {
    use tauri::{Emitter, Manager};
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let cache = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    let shell_dir = data.join("shell");
    let (active, feed) = feed_for_this_build(&shell_dir);
    let emitter = app.clone();
    let u = Updater::new(
        active,
        &app.package_info().version.to_string(),
        feed,
        cache.join("update"),
        shell_dir.join("shell-state.json"),
        Box::new(move |status| {
            let _ = emitter.emit("twig://update-status", status);
        }),
    );
    log::event("update", "ready", json!({ "active": active }));
    app.manage(u);
    if active {
        let h = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(FIRST_CHECK_DELAY);
            loop {
                h.state::<Updater>().check_now(&h, false);
                std::thread::sleep(CHECK_INTERVAL);
            }
        });
    }
    Ok(())
}

/// A release build: GitHub. A debug build: the test feed if there is one,
/// otherwise off (a debug APK is signed with the debug key, which no release
/// APK can replace).
fn feed_for_this_build(_shell_dir: &Path) -> (bool, Feed) {
    #[cfg(debug_assertions)]
    {
        let test = fs::read_to_string(_shell_dir.join("update-test.json")).ok().and_then(|t| Feed::test_feed(&t));
        return match test {
            Some(f) => (true, f),
            None => (false, Feed::github()),
        };
    }
    #[cfg(not(debug_assertions))]
    (true, Feed::github())
}

/// `updates:*` from the page (bridge.rs).
pub fn page_call(u: &Updater, phone: &impl UpdatePhone, method: &str, params: &Value) -> Result<Value, String> {
    match method {
        "updates:status" => Ok(u.page_status()),
        "updates:check" => Ok(u.check_now(phone, true)),
        "updates:set-auto" => u.set_auto(params["value"].as_bool().ok_or("set-auto needs a value")?),
        "updates:install" => u.install(phone),
        other => Err(format!("Not available to the page: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::sync::Arc;

    // A throwaway key from `tauri signer generate`, and PAYLOAD signed with
    // `tauri signer sign --app-version 1.0.0-alpha.35` (SIG_35) and without
    // a version (SIG_UNVERSIONED).
    const TEST_KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEFBMkZEQjZFMDQwMzdENkUKUldSdWZRTUVidHN2cW52MkdZRzZVSk9yaG1lcmtTN2RUanlxUHVubFpGdWc4eWFDVXFzWkx1MkYK";
    const PAYLOAD: &[u8] = b"fake apk bytes for the updater test";
    const SIG_35: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSdWZRTUVidHN2cWduSDRPZU9ITzdycG9SSkY3VkVRdk1DVDY1ekJMOXBIaUZmOTZISlpKUTE3S1VxbHMxdzhlRUNkL1VWTmxoalNtR0NiM1kwdUtnVXJZSUdsMFpOcUFJPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2MzYwMDg2CWZpbGU6cGF5bG9hZC5hcGsJdmVyc2lvbjoxLjAuMC1hbHBoYS4zNQpQd202NWRkUkwxdEs5djF6SG1lU3FmTnl5dDc3dFM5OFllTG8wSmJBVlMwQ1NZYXFzVndjVXczN2tJTzlrNFNKM1p1UG5DdWVEeVhzb1duUG9ucmdDQT09Cg==";
    const SIG_UNVERSIONED: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSdWZRTUVidHN2cXFrMEtpOE9kTnlDa1hFaU1vUjhlcUdkWWhZVHFNMnFVc1gwWVRjVk9HRTAzdUtqemF5UUkwTXJvQXl2MGJMSHl0dm9oVkljV3Y1WnlCYmJueXlzc2d3PQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2MzYwMDg3CWZpbGU6cGF5bG9hZC5hcGsKRzFkWEtOSkZHWnZaVmgrTlFaMHYzU24wZWFQbFE4QnJIQ3V2c0NDdmhTbEpoWi9raGZiRTZuczJYVWNMOE1DWElsSzUvM3Uxd0tpOGZKS2FtSFBzQnc9PQo=";

    fn v(s: &str) -> Version {
        parse_version(s).unwrap()
    }

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("twig-update-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn versions_order_like_update_feed() {
        use std::cmp::Ordering::*;
        assert_eq!(compare_versions(&v("1.0.0-alpha.10"), &v("1.0.0-alpha.9")), Greater, "numeric, not string");
        assert_eq!(compare_versions(&v("1.0.0"), &v("1.0.0-alpha.99")), Greater);
        assert_eq!(compare_versions(&v("v1.2.3"), &v("1.2.3")), Equal);
        assert_eq!(compare_versions(&v("1.0.0-alpha"), &v("1.0.0-alpha.1")), Less);
        assert_eq!(compare_versions(&v("1.0.0-1"), &v("1.0.0-alpha")), Less);
        for bad in ["", "1.0", "1.0.0+build", "1.0.0-", "1.0.0-a..b", "x.y.z", "1.0.0-al pha"] {
            assert!(parse_version(bad).is_none(), "{bad:?}");
        }
    }

    fn rel(tag: &str, assets: &[&str]) -> Value {
        json!({ "tag_name": tag, "draft": false, "assets": assets.iter().map(|n| json!({ "name": n })).collect::<Vec<_>>() })
    }

    #[test]
    fn picks_the_newest_release_that_carries_the_android_manifest() {
        let mut draft = rel("1.0.0-alpha.40", &[MANIFEST]);
        draft["draft"] = json!(true);
        let releases = Value::Array(vec![
            rel("1.0.0-alpha.37", &["twig-latest.json"]),
            rel("1.0.0-alpha.36", &[MANIFEST]),
            rel("1.0.0-alpha.35", &[MANIFEST]),
            draft,
            rel("not-a-version", &[MANIFEST]),
        ]);
        assert_eq!(pick_release(&releases, "1.0.0-alpha.34").unwrap().0, "1.0.0-alpha.36");
        assert!(pick_release(&releases, "1.0.0-alpha.36").is_none(), "not newer");
        assert!(pick_release(&releases, "1.0.0").is_none(), "stable never moves to a prerelease");
        assert!(pick_release(&json!({}), "1.0.0-alpha.1").is_none());
    }

    #[test]
    fn a_manifest_must_announce_its_own_release_and_point_inside_it() {
        let ver = v("1.0.0-alpha.35");
        let dir = release_dir("1.0.0-alpha.35");
        // What make-shell-manifests writes (feedUrlForTag), character for character.
        assert_eq!(dir, "https://github.com/ImDeadWeight/redstart-project/releases/download/1.0.0-alpha.35/");
        let m = |version: &str, url: &str, sig: &str| {
            json!({ "version": version, "platforms": { PLATFORM: { "url": url, "signature": sig } } }).to_string()
        };
        let good = format!("{dir}Redstart-Twig-Android-1.0.0-alpha.35-arm64.apk");
        assert_eq!(read_manifest(&m("1.0.0-alpha.35", &good, "c2ln"), &ver, &dir).unwrap().url, good);
        let cases = [
            (m("1.0.0-alpha.36", &good, "c2ln"), "announces"),
            (m("1.0.0-alpha.35", "https://evil.example/x.apk", "c2ln"), "outside"),
            (m("1.0.0-alpha.35", &format!("{dir}sub/x.apk"), "c2ln"), "APK"),
            (m("1.0.0-alpha.35", &format!("{dir}x.exe"), "c2ln"), "APK"),
            (m("1.0.0-alpha.35", &good, ""), "not signed"),
            (json!({ "version": "1.0.0-alpha.35", "platforms": {} }).to_string(), "no android"),
            ("nope".into(), "not JSON"),
        ];
        for (text, why) in cases {
            let e = read_manifest(&text, &ver, &dir).unwrap_err();
            assert!(e.contains(why), "{why}: {e}");
        }
    }

    #[test]
    fn the_signature_must_be_ours_over_these_bytes_and_name_this_version() {
        let d = tmp("verify");
        let f = d.join("x.apk");
        fs::write(&f, PAYLOAD).unwrap();
        verify_file(&f, SIG_35, TEST_KEY, &v("1.0.0-alpha.35")).unwrap();
        assert!(verify_file(&f, SIG_35, TEST_KEY, &v("1.0.0-alpha.36")).unwrap_err().contains("signed as 1.0.0-alpha.35"));
        assert!(verify_file(&f, SIG_UNVERSIONED, TEST_KEY, &v("1.0.0-alpha.35")).unwrap_err().contains("does not name a version"));
        assert!(verify_file(&f, SIG_35, PUBLIC_KEY, &v("1.0.0-alpha.35")).unwrap_err().contains("not from Redstart's key"));
        fs::write(&f, b"fake apk bytes for the updater tesT").unwrap();
        assert!(verify_file(&f, SIG_35, TEST_KEY, &v("1.0.0-alpha.35")).unwrap_err().contains("failed its signature check"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn the_shipped_key_is_a_minisign_public_key() {
        PublicKey::decode(&b64_text(PUBLIC_KEY, "public key").unwrap()).unwrap();
    }

    /// GitHub, a release, and an installer, in memory.
    struct FakePhone {
        texts: HashMap<String, String>,
        files: HashMap<String, Vec<u8>>,
        allowed: bool,
        installed: RefCell<Vec<PathBuf>>,
        opened_settings: RefCell<u32>,
    }
    impl UpdatePhone for FakePhone {
        fn get_text(&self, url: &str, _max: u64) -> Result<String, String> {
            self.texts.get(url).cloned().ok_or(format!("404 {url}"))
        }
        fn download(&self, url: &str, dest: &Path, max: u64) -> Result<u64, String> {
            let b = self.files.get(url).ok_or(format!("404 {url}"))?;
            if b.len() as u64 > max {
                return Err("too big".into());
            }
            fs::write(dest, b).map_err(|e| e.to_string())?;
            Ok(b.len() as u64)
        }
        fn can_install(&self) -> bool {
            self.allowed
        }
        fn open_install_settings(&self) -> Result<(), String> {
            *self.opened_settings.borrow_mut() += 1;
            Ok(())
        }
        fn install(&self, apk: &Path) -> Result<(), String> {
            self.installed.borrow_mut().push(apk.to_path_buf());
            Ok(())
        }
    }

    fn github_with(apk: &[u8], sig: &str) -> FakePhone {
        let dir = release_dir("1.0.0-alpha.35");
        let url = format!("{dir}Redstart-Twig-Android-1.0.0-alpha.35-arm64.apk");
        let manifest = json!({ "version": "1.0.0-alpha.35", "platforms": { PLATFORM: { "url": url, "signature": sig } } });
        FakePhone {
            texts: HashMap::from([
                (RELEASES_API.to_string(), json!([rel("1.0.0-alpha.35", &["x.apk", MANIFEST])]).to_string()),
                (format!("{dir}{MANIFEST}"), manifest.to_string()),
            ]),
            files: HashMap::from([(url, apk.to_vec())]),
            allowed: true,
            installed: RefCell::new(vec![]),
            opened_settings: RefCell::new(0),
        }
    }

    fn updater(name: &str, active: bool) -> (Updater, PathBuf, Arc<Mutex<Vec<Value>>>) {
        let d = tmp(name);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        let feed = Feed { manifest_url: None, public_key: TEST_KEY.into() };
        let u = Updater::new(active, "1.0.0-alpha.34", feed, d.join("cache"), d.join("shell-state.json"), Box::new(move |v| s.lock().unwrap().push(v)));
        (u, d, seen)
    }

    #[test]
    fn a_check_finds_downloads_verifies_and_waits_for_install() {
        let (u, d, seen) = updater("flow", true);
        let phone = github_with(PAYLOAD, SIG_35);
        let s = page_call(&u, &phone, "updates:check", &json!({})).unwrap();
        assert_eq!(s["state"], "ready", "{s}");
        assert_eq!(s["version"], "1.0.0-alpha.35");
        let states: Vec<String> = seen.lock().unwrap().iter().map(|v| v["state"].as_str().unwrap().to_string()).collect();
        assert_eq!(states, ["checking", "downloading", "ready"]);
        assert!(phone.installed.borrow().is_empty(), "installed without being asked");
        page_call(&u, &phone, "updates:install", &json!({})).unwrap();
        let installed = phone.installed.borrow();
        assert_eq!(installed.len(), 1);
        assert_eq!(fs::read(&installed[0]).unwrap(), PAYLOAD);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_tampered_download_is_thrown_away_not_offered() {
        let (u, d, _) = updater("tampered", true);
        let phone = github_with(b"something else entirely", SIG_35);
        let s = u.check_now(&phone, true);
        assert_eq!(s["state"], "error");
        assert!(s["error"].as_str().unwrap().contains("signature"), "{s}");
        assert!(fs::read_dir(d.join("cache")).unwrap().next().is_none(), "the bad file was kept");
        assert!(page_call(&u, &phone, "updates:install", &json!({})).unwrap_err().contains("No update"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn install_waits_for_the_install_apps_switch() {
        let (u, d, _) = updater("switch", true);
        let mut phone = github_with(PAYLOAD, SIG_35);
        phone.allowed = false;
        u.check_now(&phone, true);
        let e = u.install(&phone).unwrap_err();
        assert!(e.starts_with(INSTALL_NOT_ALLOWED), "{e}");
        assert_eq!(*phone.opened_settings.borrow(), 1);
        assert!(phone.installed.borrow().is_empty());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn nothing_newer_is_up_to_date_and_inactive_does_nothing() {
        let (u, d, _) = updater("none", true);
        let mut phone = github_with(PAYLOAD, SIG_35);
        phone.texts.insert(RELEASES_API.into(), json!([rel("1.0.0-alpha.34", &[MANIFEST])]).to_string());
        assert_eq!(u.check_now(&phone, true)["state"], "idle");
        let (off, d2, seen) = updater("off", false);
        let s = off.check_now(&phone, true);
        assert_eq!(s["supported"], false);
        assert!(seen.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(&d);
        let _ = fs::remove_dir_all(&d2);
    }

    #[test]
    fn automatic_checks_obey_the_switch_and_check_now_does_not() {
        let (u, d, _) = updater("auto", true);
        let phone = github_with(PAYLOAD, SIG_35);
        assert_eq!(page_call(&u, &phone, "updates:set-auto", &json!({ "value": false })).unwrap()["auto"], false);
        assert_eq!(u.check_now(&phone, false)["state"], "idle", "an automatic check ran with the switch off");
        assert_eq!(u.check_now(&phone, true)["state"], "ready");
        assert!(auto_enabled_in(None) && auto_enabled_in(Some("{bad")) && !auto_enabled_in(Some(r#"{"autoUpdate":false}"#)));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn every_method_is_answered() {
        let (u, d, _) = updater("methods", false);
        let phone = github_with(PAYLOAD, SIG_35);
        for m in METHODS {
            if let Err(e) = page_call(&u, &phone, m, &json!({ "value": true })) {
                assert!(!e.starts_with("Not available"), "{m}");
            }
        }
        let _ = fs::remove_dir_all(&d);
    }

    #[cfg(debug_assertions)]
    #[test]
    fn a_test_feed_skips_github_but_not_the_signature() {
        let d = tmp("testfeed");
        let feed = Feed::test_feed(&json!({ "manifestUrl": "http://10.0.0.2:8000/twig-android-latest.json", "publicKey": TEST_KEY }).to_string()).unwrap();
        let u = Updater::new(true, "1.0.0-alpha.34", feed, d.join("cache"), d.join("s.json"), Box::new(|_| {}));
        let url = "http://10.0.0.2:8000/t.apk";
        let manifest = json!({ "version": "1.0.0-alpha.35", "platforms": { PLATFORM: { "url": url, "signature": SIG_35 } } }).to_string();
        let phone = FakePhone {
            texts: HashMap::from([("http://10.0.0.2:8000/twig-android-latest.json".to_string(), manifest)]),
            files: HashMap::from([(url.to_string(), PAYLOAD.to_vec())]),
            allowed: true,
            installed: RefCell::new(vec![]),
            opened_settings: RefCell::new(0),
        };
        assert_eq!(u.check_now(&phone, true)["state"], "ready");
        let _ = fs::remove_dir_all(&d);
    }
}
