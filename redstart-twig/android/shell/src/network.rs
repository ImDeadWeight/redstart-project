//! Finding a Redstart Nest on the local network: desktop Twig's
//! `daemon/network.mjs`, ported to Rust because there is no Node on Android.
//! Same protocol, same rules, same result shape, so the chat-ui's one
//! discovery path (`redstartTwigAPI.network`) works unchanged:
//!
//!   - probe Nest's beacon (http, port 8765) on every address of the phone's
//!     Wi-Fi /24, 32 at a time
//!   - it is Nest only if `app` is "redstart-nest", `running` is true and
//!     `port` is a number: Nest open with no model has nothing to connect to
//!   - the URL is built from the RESPONDING IP and that port, unless the
//!     beacon's `origin` (TLS plan C7) is a bare https origin whose name
//!     resolves to that same IP (`verified_origin`). A spoofed beacon can then
//!     only name a host that already points at itself.
//!
//! Differences from desktop: no 127.0.0.1 probe (Nest never runs on the
//! phone), and the subnet comes from the Wi-Fi interface itself (getifaddrs:
//! `wlan*` first), never cellular (`rmnet*`), a VPN (`tun*`) or loopback.
//! Asking for Android 17's local network permission is the bridge's job
//! (bridge.rs), before either method here runs.

use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};

/// Must match the beacon port in Redstart Nest. Not configurable on purpose:
/// the point is zero-configuration discovery.
pub const BEACON_PORT: u16 = 8765;

/// Probes in flight at once (desktop's SCAN_CONCURRENCY). A /24 takes ~3 s
/// on a phone (spike, 2026-12-03).
pub const SCAN_CONCURRENCY: usize = 32;

/// A beacon answer is a few dozen bytes; anything past this is not Nest.
const MAX_BODY: u64 = 16 * 1024;

/// DNS for `verified_origin`, injectable for tests: IPv4 addresses for a name.
pub type Lookup<'a> = &'a (dyn Fn(&str) -> Result<Vec<Ipv4Addr>, String> + Sync);

pub fn system_lookup(name: &str) -> Result<Vec<Ipv4Addr>, String> {
    let addrs = (name, 443).to_socket_addrs().map_err(|e| e.to_string())?;
    Ok(addrs
        .filter_map(|a| match a.ip() {
            IpAddr::V4(v4) => Some(v4),
            IpAddr::V6(_) => None,
        })
        .collect())
}

/// The host of a bare https origin, the same test as network.mjs's ORIGIN_RE
/// (`^https://[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$`): lowercase letters,
/// digits, dots and hyphens, starting and ending alphanumeric, no port, path,
/// user or trailing slash.
pub fn origin_host(origin: &str) -> Option<&str> {
    let host = origin.strip_prefix("https://")?;
    let bytes = host.as_bytes();
    let alnum = |c: &u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    let ok = !bytes.is_empty()
        && bytes.len() <= 253
        && alnum(&bytes[0])
        && alnum(&bytes[bytes.len() - 1])
        && bytes.iter().all(|c| alnum(c) || *c == b'.' || *c == b'-');
    ok.then_some(host)
}

/// The beacon's origin, but only if its name resolves to the IP that
/// answered. Anything malformed never reaches DNS.
pub fn verified_origin(origin: &Value, ip: Ipv4Addr, lookup: Lookup) -> Option<String> {
    let origin = origin.as_str()?;
    let host = origin_host(origin)?;
    let addrs = lookup(host).ok()?;
    addrs.contains(&ip).then(|| origin.to_string())
}

/// A beacon body → the server entry, or None if it is not a running Nest.
pub fn server_from_beacon(body: &str, ip: Ipv4Addr, lookup: Lookup) -> Option<Value> {
    let data: Value = serde_json::from_str(body).ok()?;
    if data["app"] != "redstart-nest" || data["running"] != true {
        return None;
    }
    let port = data["port"].as_u64().filter(|p| (1..=65535).contains(p))?;
    if let Some(origin) = verified_origin(&data["origin"], ip, lookup) {
        return Some(json!({ "url": origin, "ip": ip.to_string(), "port": port, "secure": true }));
    }
    let direct = if port == 80 { format!("http://{ip}") } else { format!("http://{ip}:{port}") };
    Some(json!({ "url": direct, "ip": ip.to_string(), "port": port }))
}

/// GET / on the beacon. `timeout` bounds the connect and each read.
fn beacon_body(ip: Ipv4Addr, port: u16, timeout: Duration) -> Option<String> {
    let mut s = TcpStream::connect_timeout(&SocketAddr::new(IpAddr::V4(ip), port), timeout).ok()?;
    s.set_read_timeout(Some(timeout)).ok()?;
    s.set_write_timeout(Some(timeout)).ok()?;
    s.write_all(format!("GET / HTTP/1.0\r\nHost: {ip}:{port}\r\nAccept: application/json\r\n\r\n").as_bytes()).ok()?;
    let mut raw = Vec::new();
    s.take(MAX_BODY).read_to_end(&mut raw).ok()?;
    let text = String::from_utf8(raw).ok()?;
    let (head, body) = text.split_once("\r\n\r\n")?;
    head.starts_with("HTTP/1.").then(|| body.to_string())
}

pub fn probe(ip: Ipv4Addr, port: u16, timeout: Duration, lookup: Lookup) -> Option<Value> {
    server_from_beacon(&beacon_body(ip, port, timeout)?, ip, lookup)
}

/// Interface names that are never the LAN Nest is on.
fn excluded(name: &str) -> bool {
    ["lo", "rmnet", "ccmni", "tun", "ppp", "dummy", "p2p", "ipsec", "clat", "v4-"]
        .iter()
        .any(|p| name.starts_with(p))
}

fn private_v4(ip: Ipv4Addr) -> bool {
    ip.is_private() && !ip.is_loopback()
}

/// The phone's LAN address: a private IPv4 on `wlan*` first, then on any
/// other interface that is not cellular, VPN or loopback.
pub fn pick_lan(ifaces: &[(String, Ipv4Addr)]) -> Option<Ipv4Addr> {
    let usable = |(name, ip): &&(String, Ipv4Addr)| !excluded(name) && private_v4(*ip);
    ifaces
        .iter()
        .filter(usable)
        .find(|(name, _)| name.starts_with("wlan"))
        .or_else(|| ifaces.iter().find(usable))
        .map(|(_, ip)| *ip)
}

#[cfg(unix)]
fn interfaces() -> Result<Vec<(String, Ipv4Addr)>, String> {
    let mut out = Vec::new();
    // SAFETY: getifaddrs hands back a list we only read and then free once.
    // Every pointer in it goes through as_ref(), which is None for null, so
    // nothing is dereferenced unchecked. head starts as MaybeUninit, not
    // null_mut(): CodeQL can't see getifaddrs write it, so a null seed
    // reads to it as a null pointer flowing into the sockaddr_in cast.
    unsafe {
        let mut slot = std::mem::MaybeUninit::<*mut libc::ifaddrs>::uninit();
        if libc::getifaddrs(slot.as_mut_ptr()) != 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        // getifaddrs returned 0, so it wrote the list head (null if empty).
        let head = slot.assume_init();
        let mut cur = head.cast_const();
        while let Some(ifa) = cur.as_ref() {
            if let Some(addr) = ifa.ifa_addr.cast_const().as_ref() {
                if i32::from(addr.sa_family) == libc::AF_INET && !ifa.ifa_name.is_null() {
                    // AF_INET: the sockaddr is a sockaddr_in.
                    let sin = &*(addr as *const libc::sockaddr).cast::<libc::sockaddr_in>();
                    let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                    let name = std::ffi::CStr::from_ptr(ifa.ifa_name).to_string_lossy().into_owned();
                    out.push((name, ip));
                }
            }
            cur = ifa.ifa_next.cast_const();
        }
        if !head.is_null() {
            libc::freeifaddrs(head);
        }
    }
    Ok(out)
}

#[cfg(not(unix))]
fn interfaces() -> Result<Vec<(String, Ipv4Addr)>, String> {
    Err("Network interfaces are read on Android only".into())
}

/// `network:get-info`: `{ ip, subnet, gateway }`, desktop's shape
/// (lanScanInfo). gateway is the .1 guess desktop makes; nothing uses it.
pub fn get_info() -> Result<Value, String> {
    let ip = pick_lan(&interfaces()?).ok_or("Not connected to Wi-Fi. Redstart Twig finds Nest on your local network.")?;
    let [a, b, c, _] = ip.octets();
    Ok(json!({ "ip": ip.to_string(), "subnet": format!("{a}.{b}.{c}"), "gateway": format!("{a}.{b}.{c}.1") }))
}

/// "192.168.1" → its three octets.
pub fn parse_subnet(subnet: &str) -> Option<[u8; 3]> {
    let parts: Vec<u8> = subnet.split('.').map(|p| p.parse().ok()).collect::<Option<_>>()?;
    let ok = parts.len() == 3 && subnet.split('.').all(|p| !p.is_empty() && p.len() <= 3);
    ok.then(|| [parts[0], parts[1], parts[2]])
}

/// `network:scan`: `{ subnet: "192.168.1", timeout?: ms }` → `{ servers: [...] }`.
pub fn scan(params: Value) -> Result<Value, String> {
    let subnet = params["subnet"].as_str().and_then(parse_subnet).ok_or("network:scan needs a subnet like 192.168.1")?;
    let timeout = Duration::from_millis(params["timeout"].as_u64().unwrap_or(400).clamp(100, 5000));
    let own = get_info().ok().and_then(|i| i["ip"].as_str().and_then(|s| s.parse::<Ipv4Addr>().ok()));
    let targets: Vec<Ipv4Addr> =
        (1..=254).map(|h| Ipv4Addr::new(subnet[0], subnet[1], subnet[2], h)).filter(|ip| Some(*ip) != own).collect();
    let servers = scan_targets(&targets, BEACON_PORT, timeout, &system_lookup);
    Ok(json!({ "servers": servers }))
}

/// Probe `targets` at most SCAN_CONCURRENCY at a time; results in address order.
pub fn scan_targets(targets: &[Ipv4Addr], port: u16, timeout: Duration, lookup: Lookup) -> Vec<Value> {
    let next = AtomicUsize::new(0);
    let found = Mutex::new(Vec::new());
    std::thread::scope(|s| {
        for _ in 0..SCAN_CONCURRENCY.min(targets.len()) {
            s.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::SeqCst);
                let Some(ip) = targets.get(i) else { break };
                if let Some(server) = probe(*ip, port, timeout, lookup) {
                    found.lock().unwrap().push((i, server));
                }
            });
        }
    });
    let mut found = found.into_inner().unwrap();
    found.sort_by_key(|(i, _)| *i);
    found.into_iter().map(|(_, s)| s).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    // The cases of desktop's scripts/test-beacon-origin.mjs, kept in step.

    fn lookup_to(map: &'static [(&'static str, &'static [&'static str])]) -> impl Fn(&str) -> Result<Vec<Ipv4Addr>, String> + Sync {
        move |name: &str| {
            map.iter()
                .find(|(n, _)| *n == name)
                .map(|(_, ips)| ips.iter().map(|s| s.parse().unwrap()).collect())
                .ok_or_else(|| "ENOTFOUND".to_string())
        }
    }

    fn ip(s: &str) -> Ipv4Addr {
        s.parse().unwrap()
    }

    /// A real HTTP beacon on loopback answering `body` to every request.
    fn beacon(body: &'static str) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for mut conn in listener.incoming().flatten() {
                let mut buf = [0u8; 1024];
                let _ = conn.read(&mut buf);
                let _ = write!(conn, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{body}");
            }
        });
        port
    }

    const T: Duration = Duration::from_millis(1000);

    #[test]
    fn origin_accepted_only_when_the_name_resolves_to_the_responding_ip() {
        let lookup = lookup_to(&[("myhouse.duckdns.org", &["192.168.0.213"])]);
        let o = json!("https://myhouse.duckdns.org");
        assert_eq!(verified_origin(&o, ip("192.168.0.213"), &lookup).as_deref(), Some("https://myhouse.duckdns.org"));
        assert_eq!(verified_origin(&o, ip("192.168.0.99"), &lookup), None, "a name pointing elsewhere was trusted");
        assert_eq!(verified_origin(&json!("https://unknown.example"), ip("192.168.0.213"), &lookup), None);
    }

    #[test]
    fn a_spoofed_beacon_naming_someone_elses_host_gains_nothing() {
        let lookup = lookup_to(&[("bank.example", &["203.0.113.10"])]);
        assert_eq!(verified_origin(&json!("https://bank.example"), ip("192.168.0.66"), &lookup), None);
    }

    #[test]
    fn only_a_bare_https_origin_is_even_looked_up() {
        let asked = AtomicUsize::new(0);
        let lookup = |_: &str| -> Result<Vec<Ipv4Addr>, String> {
            asked.fetch_add(1, Ordering::SeqCst);
            Ok(vec![ip("192.168.0.213")])
        };
        for bad in [
            json!("http://myhouse.duckdns.org"),
            json!("https://myhouse.duckdns.org/x"),
            json!("https://myhouse.duckdns.org:444"),
            json!("https://u@h.example"),
            json!("https://UPPER.example"),
            json!("https://myhouse.duckdns.org/"),
            json!("https://-lead.example"),
            json!("javascript:x"),
            json!(null),
            json!(7),
        ] {
            assert_eq!(verified_origin(&bad, ip("192.168.0.213"), &lookup), None, "{bad} accepted");
        }
        assert_eq!(asked.load(Ordering::SeqCst), 0, "malformed origins reached DNS");
    }

    #[test]
    fn no_origin_builds_the_url_from_the_responding_ip_and_port() {
        let port = beacon(r#"{"app":"redstart-nest","running":true,"port":19080}"#);
        let s = probe(ip("127.0.0.1"), port, T, &lookup_to(&[])).unwrap();
        assert_eq!(s["url"], "http://127.0.0.1:19080");
        assert!(s.get("secure").is_none());
    }

    #[test]
    fn a_verified_origin_becomes_the_url_and_an_unverified_one_is_ignored() {
        let port = beacon(r#"{"app":"redstart-nest","running":true,"port":80,"origin":"https://myhouse.duckdns.org"}"#);
        let ok = probe(ip("127.0.0.1"), port, T, &lookup_to(&[("myhouse.duckdns.org", &["127.0.0.1"])])).unwrap();
        assert_eq!(ok["url"], "https://myhouse.duckdns.org");
        assert_eq!(ok["secure"], true);
        let no = probe(ip("127.0.0.1"), port, T, &lookup_to(&[("myhouse.duckdns.org", &["10.9.9.9"])])).unwrap();
        assert_eq!(no["url"], "http://127.0.0.1");
        assert!(no.get("secure").is_none());
    }

    #[test]
    fn not_nest_or_not_running_is_nothing_found() {
        for body in [
            r#"{"app":"other","running":true,"port":1}"#,
            r#"{"app":"redstart-nest","running":false,"port":1,"origin":"https://x.example"}"#,
            r#"{"app":"redstart-nest","running":true}"#,
            r#"{"app":"redstart-nest","running":true,"port":0}"#,
            r#"<html>not json</html>"#,
        ] {
            let port = beacon(body);
            assert!(probe(ip("127.0.0.1"), port, T, &lookup_to(&[])).is_none(), "{body}");
        }
    }

    #[test]
    fn nothing_listening_is_nothing_found() {
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        assert!(probe(ip("127.0.0.1"), port, Duration::from_millis(200), &lookup_to(&[])).is_none());
    }

    #[test]
    fn scan_finds_the_beacon_among_silent_addresses() {
        let port = beacon(r#"{"app":"redstart-nest","running":true,"port":80}"#);
        let targets: Vec<Ipv4Addr> = (1..=40).map(|h| Ipv4Addr::new(127, 0, 0, h)).collect();
        // Only 127.0.0.1 has the beacon (the listener is bound there).
        let found = scan_targets(&targets, port, Duration::from_millis(300), &lookup_to(&[]));
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0]["url"], "http://127.0.0.1");
    }

    #[test]
    fn the_wifi_address_is_chosen_and_cellular_vpn_loopback_are_not() {
        let ifs = |v: &[(&str, &str)]| v.iter().map(|(n, i)| (n.to_string(), ip(i))).collect::<Vec<_>>();
        // The spike's Pixel: wlan0 + a cellular interface with a CGNAT address.
        assert_eq!(pick_lan(&ifs(&[("lo", "127.0.0.1"), ("rmnet16", "100.73.182.213"), ("wlan0", "192.168.0.231")])), Some(ip("192.168.0.231")));
        // wlan wins over another private interface listed first.
        assert_eq!(pick_lan(&ifs(&[("eth0", "10.0.0.5"), ("wlan0", "192.168.1.20")])), Some(ip("192.168.1.20")));
        // Cellular with a private address, a VPN: never.
        assert_eq!(pick_lan(&ifs(&[("rmnet_data0", "10.40.1.2"), ("tun0", "10.8.0.2"), ("lo", "127.0.0.1")])), None);
        // A wired adapter when there is no Wi-Fi.
        assert_eq!(pick_lan(&ifs(&[("eth0", "192.168.50.3")])), Some(ip("192.168.50.3")));
    }

    #[test]
    fn subnets_are_three_octets_and_nothing_else() {
        assert_eq!(parse_subnet("192.168.0"), Some([192, 168, 0]));
        for bad in ["192.168", "192.168.0.1", "192.168.256", "a.b.c", "192..0", "", "0192.168.0000"] {
            assert_eq!(parse_subnet(bad), None, "{bad}");
        }
        assert!(scan(json!({ "subnet": "192.168" })).is_err());
    }
}
