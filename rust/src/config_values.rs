//! Checks of single values of `node.json` (names, addresses, URLs, origins, proxies) and
//! the summary line at startup.

use crate::config_load::LoadedNode;
use serde_json::Value as J;

/// URL of a pkarr relay: `http://` or `https://`, followed by a host, at most 256
/// characters, only visible ASCII, without `?` and `#` (same in js and go).
pub fn is_relay_url(s: &str) -> bool {
    let Some(rest) = s
        .strip_prefix("https://")
        .or_else(|| s.strip_prefix("http://"))
    else {
        return false;
    };
    s.len() <= 256
        && !rest.is_empty()
        && !rest.starts_with('/')
        && s.bytes()
            .all(|c| (0x21..=0x7e).contains(&c) && c != b'?' && c != b'#')
}

/// Name per SPEC 8.3: only ASCII letters, digits and `_ . : / -`, at most 128 bytes.
pub fn is_name(s: &str) -> bool {
    s.len() <= 128
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.:/-".contains(&c))
}

/// Names a right can grant: those of `is_name` and the built-in method `$lookup`, whose
/// foreign records need the right `$lookup` (SPEC 7.1; finding of 4f.3).
pub fn is_right_name(s: &str) -> bool {
    s == "$lookup" || is_name(s)
}

/// Multiaddr text to listen on: `/ip4|ip6|dns|dns4|dns6/<host>/tcp/<port>`, optionally
/// followed by `/ws` or `/tls/ws` and `/http-path/<p>`, or `…/udp/<port>/quic-v1` (the same
/// rules as `parse_multiaddr`, SPEC 2, 3.1, 3.2).
pub fn is_listen_addr(s: &str) -> bool {
    crate::multiaddr::parse_multiaddr(s).is_ok_and(|b| crate::multiaddr::is_net_addr(&b))
}

/// Whether an address from `listen` is a QUIC address (3.2).
pub(crate) fn is_quic_listen(s: &str) -> bool {
    crate::multiaddr::parse_multiaddr(s).is_ok_and(|b| crate::multiaddr::is_quic_addr(&b))
}

/// Whether an address from `listen` is a WebSocket address (3.1).
pub fn is_ws_listen(s: &str) -> bool {
    ws_listen(s).is_some()
}

pub(crate) fn ws_listen(s: &str) -> Option<crate::multiaddr::WsTarget> {
    let b = crate::multiaddr::parse_multiaddr(s).ok()?;
    crate::multiaddr::web_socket_target(&b).ok()
}

/// Whether multiaddr text parses (host checks with the rules of SPEC 2).
fn parses_ma(s: &str) -> bool {
    crate::multiaddr::parse_multiaddr(s).is_ok()
}

/// Host in a URL: DNS name, IPv4 or `[IPv6]` (rules of SPEC 2).
fn is_url_host(h: &str) -> bool {
    if let Some(inner) = h.strip_prefix('[').and_then(|x| x.strip_suffix(']')) {
        return parses_ma(&format!("/ip6/{inner}"));
    }
    if h.contains(['/', ':']) {
        return false;
    }
    if h.bytes().all(|c| c.is_ascii_digit() || c == b'.') {
        parses_ma(&format!("/ip4/{h}"))
    } else {
        parses_ma(&format!("/dns/{h}"))
    }
}

/// Decimal number without sign and leading zeros, at most `max`.
fn decimal_max(s: &str, max: u32) -> Option<u32> {
    let ok = !s.is_empty()
        && s.len() <= 5
        && s.bytes().all(|c| c.is_ascii_digit())
        && (s.len() == 1 || !s.starts_with('0'));
    let n: u32 = if ok { s.parse().ok()? } else { return None };
    (n <= max).then_some(n)
}

/// Port 1 to 65535, decimal without leading zeros.
fn is_url_port(p: &str) -> bool {
    decimal_max(p, 65535).is_some_and(|n| n > 0)
}

/// Splits `host[:port]` (IPv6 in brackets) into host and optional port; `None` if malformed.
fn split_host_port(s: &str) -> Option<(&str, Option<&str>)> {
    if s.starts_with('[') {
        let i = s.find(']')?;
        let (host, rest) = s.split_at(i + 1);
        return match rest.strip_prefix(':') {
            _ if rest.is_empty() => Some((host, None)),
            Some(p) if !p.contains(':') => Some((host, Some(p))),
            _ => None,
        };
    }
    if s.contains(['[', ']']) {
        return None;
    }
    match s.split_once(':') {
        None => Some((s, None)),
        Some((h, p)) if !p.contains(':') => Some((h, Some(p))),
        _ => None,
    }
}

/// Start contact of the Mainline DHT: `host:port` with a DNS name or an IPv4 address.
pub(crate) fn is_host_port(s: &str) -> bool {
    matches!(split_host_port(s), Some((host, Some(port)))
        if !host.starts_with('[') && is_url_host(host) && is_url_port(port))
}

/// Target of a port forwarding (12.6): `host:port` with a DNS name, an IPv4 address or `[IPv6]`.
pub(crate) fn is_forward_target(s: &str) -> bool {
    matches!(split_host_port(s), Some((host, Some(port))) if is_url_host(host) && is_url_port(port))
}

/// Origin for `ws.origins`: `http://` or `https://`, a host, optional port, no path (3.1).
pub fn is_origin(s: &str) -> bool {
    let Some(rest) = s
        .strip_prefix("https://")
        .or_else(|| s.strip_prefix("http://"))
    else {
        return false;
    };
    split_host_port(rest).is_some_and(|(h, p)| is_url_host(h) && p.is_none_or(is_url_port))
}

/// Entry of `ws.trustedProxies`: IP address or prefix `a.b.c.d/n`, `ip6/n`.
pub fn is_trusted_proxy(s: &str) -> bool {
    let parts: Vec<&str> = s.split('/').collect();
    if parts.len() > 2 {
        return false;
    }
    let v6 = parts[0].contains(':');
    let proto = if v6 { "ip6" } else { "ip4" };
    if !parses_ma(&format!("/{proto}/{}", parts[0])) {
        return false;
    }
    parts.len() == 1 || decimal_max(parts[1], if v6 { 128 } else { 32 }).is_some()
}

/// `proxy`: `http://host:port`, visible ASCII, at most 256 characters (3.1).
pub fn is_proxy_url(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("http://") else {
        return false;
    };
    s.len() <= 256
        && s.bytes().all(|c| (0x21..=0x7e).contains(&c))
        && split_host_port(rest).is_some_and(|(h, p)| is_url_host(h) && p.is_some_and(is_url_port))
}

/// Turns an address from `listen` into `host:port` (IPv6 in brackets).
pub fn listen_host_port(ma: &str) -> Option<String> {
    let p: Vec<&str> = ma.split('/').collect();
    if p.len() != 5 {
        return None;
    }
    Some(if p[1] == "ip6" {
        format!("[{}]:{}", p[2], p[4])
    } else {
        format!("{}:{}", p[2], p[4])
    })
}

/// One line to confirm at startup (same in TS, Go and Rust).
pub fn config_summary(n: &LoadedNode) -> String {
    let c = &n.config;
    let listen = if c.listen.is_empty() {
        "-".to_string()
    } else {
        c.listen.join(",")
    };
    format!(
        "config ok: profile={} mode={} roots={} facts={} listen={listen}",
        c.profile,
        c.mode,
        c.roots.len(),
        n.access.len()
    )
}

/// Integer in range; `1.0` and `1e3` count as integers.
pub(crate) fn check_int(v: &J, lo: i64, hi: i64) -> Result<i64, &'static str> {
    let f = match v {
        J::Number(n) => n.as_f64().ok_or("type")?,
        _ => return Err("type"),
    };
    if !f.is_finite() || f.trunc() != f {
        return Err("type");
    }
    if f < lo as f64 || f > hi as f64 {
        return Err("range");
    }
    Ok(f as i64)
}
