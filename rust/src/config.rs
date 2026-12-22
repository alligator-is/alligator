//! Configuration of a node (PLANUNG 3.2): `node.json` and `access.datalog`. Validation
//! is the same in TS, Go and Rust (`vectors/config.json`): unknown keys are errors,
//! missing values get the recommendations from SPEC 9.2, all errors are reported at once.

use crate::roots::{parse_root_id_text, root_id_profile, root_id_text};
use serde_json::{Map, Value as J, json};
use std::path::{Path, PathBuf};

/// Configurable limits (SPEC 9.2), in the order of `LIMITS`.
pub type NodeLimits = [i64; LIMITS.len()];

/// Name, default, minimum, maximum of each limit (default = recommendation from SPEC 9.2).
pub const LIMITS: [(&str, i64, i64, i64); 16] = [
    ("connections", 1024, 1, 1_000_000),
    ("connectionsPerPeer", 4, 1, 1024),
    ("connectionsPerIp", 16, 1, 65_536),
    ("handshakes", 64, 1, 65_536),
    ("handshakeRate", 10, 1, 10_000),
    ("idleTimeoutS", 300, 0, 86_400),
    ("handlerTimeoutS", 300, 0, 86_400),
    ("inboundCalls", 64, 1, 4096),
    ("bufferedBytes", 8 << 20, 65_536, 1 << 30),
    ("tokensPerPeer", 8, 1, 64),
    ("tokenSize", 4096, 256, 65_536),
    ("tokenBlocks", 8, 1, 64),
    ("datalogFacts", 1000, 1, 100_000),
    ("datalogIterations", 100, 1, 10_000),
    ("datalogTimeMs", 5, 1, 1000),
    ("admissionS", 10, 1, 60),
];

/// Value of a limit by name.
pub fn limit(l: &NodeLimits, name: &str) -> i64 {
    let i = LIMITS
        .iter()
        .position(|x| x.0 == name)
        .expect("known limit");
    l[i]
}

pub fn default_node_limits() -> NodeLimits {
    LIMITS.map(|x| x.1)
}

/// `"nat"` (PLANUNG Y1–Y5): `observe` offers `node.nat.observed`, `dialback` offers
/// `node.nat.dialback`, `punch` offers `node.nat.punch`/`node.nat.sync` and allows
/// `node_hole_punch`. In `node.json` `true`, `false` or an object; missing entries are `true`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NatConfig {
    pub observe: bool,
    pub dialback: bool,
    pub punch: bool,
}

/// What tokens of a root may do on this node (PLANUNG BR2): method prefixes and groups.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RootScope {
    pub prefixes: Vec<String>,
    pub groups: Vec<String>,
}

/// A root in `roots`: its ID in text form, with a scope only if restricted (PLANUNG BR1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootEntry {
    pub id: String,
    pub scope: Option<RootScope>,
}

impl RootEntry {
    /// The checked form of BR1: unrestricted as text, restricted as object with both lists.
    pub fn to_json(&self) -> J {
        match &self.scope {
            None => J::String(self.id.clone()),
            Some(s) => {
                json!({"id": self.id, "scope": {"prefixes": s.prefixes, "groups": s.groups}})
            }
        }
    }
}

/// IDs of root entries in text form.
pub fn root_ids(roots: &[RootEntry]) -> Vec<String> {
    roots.iter().map(|r| r.id.clone()).collect()
}

/// At most this many prefixes and groups in a scope (PLANUNG BR3).
pub const MAX_SCOPE_ENTRIES: usize = 32;

/// Checks a scope (PLANUNG BR3); `null`/missing = unrestricted (`Ok(None)`). Findings go to
/// `add` with paths below `path`; `Err(())` on an error (the findings say what).
#[allow(clippy::result_unit_err)]
pub fn check_root_scope(
    v: Option<&J>,
    path: &str,
    add: &mut dyn FnMut(&str, &'static str, String),
) -> Result<Option<RootScope>, ()> {
    let m = match v {
        None | Some(J::Null) => return Ok(None),
        Some(J::Object(m)) => m,
        Some(_) => {
            add(path, "type", "scope must be an object".into());
            return Err(());
        }
    };
    let mut ok = true;
    for k in m.keys() {
        if k != "prefixes" && k != "groups" {
            add(
                &format!("{path}.{k}"),
                "unknown",
                format!("unknown key \"{k}\""),
            );
            ok = false;
        }
    }
    let mut names = |key: &str, valid: &dyn Fn(&str) -> bool, ok: &mut bool| -> Vec<String> {
        let p = format!("{path}.{key}");
        let mut out: Vec<String> = Vec::new();
        match m.get(key) {
            None => {}
            Some(J::Array(arr)) => {
                if arr.len() > MAX_SCOPE_ENTRIES {
                    add(&p, "range", format!("at most {MAX_SCOPE_ENTRIES} entries"));
                    *ok = false;
                }
                for (j, x) in arr.iter().enumerate() {
                    let jp = format!("{p}[{j}]");
                    match x.as_str() {
                        Some(s) if valid(s) => {
                            if out.iter().any(|o| o == s) {
                                add(&jp, "duplicate", "appears twice in the list".into());
                                *ok = false;
                            } else {
                                out.push(s.to_string());
                            }
                        }
                        _ => {
                            let msg = if key == "prefixes" {
                                "not a method prefix (SPEC 8.3)"
                            } else {
                                "not a group name (SPEC 8.3, not empty)"
                            };
                            add(&jp, "format", msg.into());
                            *ok = false;
                        }
                    }
                }
            }
            Some(_) => {
                add(&p, "type", format!("\"{key}\" must be a list"));
                *ok = false;
            }
        }
        out
    };
    let prefixes = names("prefixes", &is_name, &mut ok);
    let groups = names("groups", &crate::balance::is_group_name, &mut ok);
    if ok {
        Ok(Some(RootScope { prefixes, groups }))
    } else {
        Err(())
    }
}

/// Most groups in `invite.groups` (PLANUNG 68, EL3).
pub const MAX_ROOT_GROUPS: usize = 16;

/// Checks the groups of `invite.groups`: 1 to 16 distinct names (8.3).
fn check_root_groups(v: Option<&J>, path: &str, add: &mut AddIssue) -> Option<Vec<String>> {
    let arr = match v {
        None => {
            add(path, "missing", "groups of the scope missing".into());
            return None;
        }
        Some(J::Array(a)) => a,
        Some(_) => {
            add(path, "type", "groups must be a list".into());
            return None;
        }
    };
    let mut ok = true;
    if arr.is_empty() || arr.len() > MAX_ROOT_GROUPS {
        add(path, "range", format!("1 to {MAX_ROOT_GROUPS} groups"));
        ok = false;
    }
    let mut out: Vec<String> = Vec::new();
    for (j, g) in arr.iter().enumerate() {
        let p = format!("{path}[{j}]");
        match g {
            J::String(s) if s.is_empty() || !is_name(s) => {
                add(&p, "format", "not a valid group name (SPEC 8.3)".into());
                ok = false;
            }
            J::String(s) if out.contains(s) => {
                add(&p, "duplicate", "group appears twice in the list".into());
                ok = false;
            }
            J::String(s) => out.push(s.clone()),
            _ => {
                add(&p, "type", "group must be a string".into());
                ok = false;
            }
        }
    }
    ok.then_some(out)
}

/// Validated `node.json` with all default values.
#[derive(Debug, Clone, PartialEq)]
pub struct NodeConfigFile {
    pub seed: String,
    pub app_key: String,
    pub profile: String,
    pub listen: Vec<String>,
    /// Addresses of the own record (SPEC 2, 11.4), at most 16; `None` = the
    /// public addresses from `listen`.
    pub announce: Option<Vec<String>>,
    /// Trusted roots (11.4); with a scope only if restricted (PLANUNG BR1).
    pub roots: Vec<RootEntry>,
    pub mode: String,
    pub access: Option<String>,
    pub limits: NodeLimits,
    /// Metadata level 0–2 (5.3), bits 0–1 of the features in the HELLO; default 1.
    pub metadata: u8,
    /// Local transport (11.4): `None` = default address, `Some(None)` = disabled
    /// (`false`), `Some(Some(path))` = path (relative to node.json; a named pipe on
    /// Windows).
    pub local: Option<Option<String>>,
    /// `admin.roots.*` and `admin.config.set` also over the network (11.1).
    pub admin_remote: bool,
    /// Roots whose tokens may confirm groups of peers (PLANUNG GZ6), in text form; `None` = all
    /// trusted roots (default), empty = none. Entries that are not among the roots count nothing.
    pub trust_groups_from: Option<Vec<String>>,
    /// mDNS in the LAN (SPEC 2): answer queries for the blinded ID, default `true`.
    pub mdns: bool,
    /// pkarr relays (SPEC 2); empty = off (default, 14.2).
    pub pkarr: Vec<String>,
    /// Offer `node.load.get` and `node.load.watch` (13.5, 14.2); default `false`.
    pub load: bool,
    /// Reachability help and hole punching, each on its own (13.2, 13.4, PLANUNG Y1–Y5).
    pub nat: NatConfig,
    /// Ask the router per UPnP-IGD for a forwarding of the own port (13.2, D7); default `false`.
    pub port_mapping: bool,
    /// Relay (13.3): `serve` offers `node.relay.*` to peers with the right; default off.
    pub relay_serve: bool,
    /// Relays this node holds a reservation at (13.3, PLANUNG U1), as written.
    pub relay_use: Vec<String>,
    /// Equipment for `node.load.*` (13.5); `None` = none given.
    pub hw: Option<crate::balance::Hw>,
    /// WebSocket (3.1): allowed browser origins, trusted proxies, TLS when listening.
    pub ws: WsConfig,
    /// HTTP proxy for outgoing connections (3.1): `None` = from the environment,
    /// `Some(None)` = none (`false`), otherwise `http://host:port`.
    pub proxy: Option<Option<String>>,
    /// Invitations (PLANUNG 68, EL4); `None` = off (default, 14.2).
    pub invite: Option<InviteConfig>,
}

/// `"invite"` in node.json (PLANUNG 68, EL4): the groups invitations may grant (scope of the
/// own invitation root, EL3) and whether every redemption needs a confirmation (EL14).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InviteConfig {
    pub groups: Vec<String>,
    pub confirm: bool,
}

impl InviteConfig {
    /// As JSON, as in node.json and `admin.config.get`.
    pub fn to_json(&self) -> J {
        json!({"groups": self.groups, "confirm": self.confirm})
    }
}

/// `"ws"` in node.json (SPEC 3.1, 11.4).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct WsConfig {
    /// Origins allowed for browsers; `["*"]` = all; empty = no browser.
    pub origins: Vec<String>,
    /// IP addresses or prefixes whose `Forwarded`/`X-Forwarded-For` is believed.
    pub trusted_proxies: Vec<String>,
    /// Certificate and key (PEM, paths relative to node.json) for `/tls/ws` when listening.
    pub tls: Option<WsTls>,
}

/// Files for TLS when listening (3.1).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct WsTls {
    pub cert: String,
    pub key: String,
}

/// At most this many entries in `ws.origins`.
pub const MAX_WS_ORIGINS: usize = 64;
/// At most this many entries in `ws.trustedProxies`.
pub const MAX_TRUSTED_PROXIES: usize = 16;

impl WsConfig {
    /// As JSON, as in `vectors/config.json`.
    pub fn to_json(&self) -> J {
        json!({"origins": self.origins, "trustedProxies": self.trusted_proxies,
            "tls": self.tls.as_ref().map_or(J::Null, |t| json!({"cert": t.cert, "key": t.key}))})
    }
}

impl NodeConfigFile {
    /// As JSON, as in `vectors/config.json`.
    pub fn to_json(&self) -> J {
        let limits: Map<String, J> = LIMITS
            .iter()
            .zip(self.limits)
            .map(|(l, v)| (l.0.to_string(), json!(v)))
            .collect();
        json!({"v": 1, "seed": self.seed, "appKey": self.app_key, "profile": self.profile,
            "listen": self.listen, "announce": self.announce, "roots": self.roots.iter().map(RootEntry::to_json).collect::<Vec<_>>(), "mode": self.mode,
            "access": self.access, "limits": limits, "metadata": self.metadata,
            "local": match &self.local { None => J::Null, Some(None) => J::Bool(false),
                Some(Some(p)) => J::String(p.clone()) },
            "adminRemote": self.admin_remote, "trustGroupsFrom": self.trust_groups_from, "mdns": self.mdns, "pkarr": self.pkarr,
            "load": self.load, "nat": {"observe": self.nat.observe, "dialback": self.nat.dialback, "punch": self.nat.punch}, "portMapping": self.port_mapping, "relay": {"serve": self.relay_serve, "use": self.relay_use},
            "hw": self.hw.as_ref().map_or(J::Null, |h| crate::balance::value_json(&crate::balance::hw_value(h))),
            "invite": self.invite.as_ref().map_or(J::Null, InviteConfig::to_json),
            "ws": self.ws.to_json(),
            "proxy": match &self.proxy { None => J::Null, Some(None) => J::Bool(false), Some(Some(p)) => J::String(p.clone()) }})
    }
}

/// Validation finding. `code`: missing, type, range, format, unknown, duplicate, profile,
/// conflict.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigIssue {
    pub path: String,
    pub code: &'static str,
    pub message: String,
}

/// Reports a finding (path, code, text).
type AddIssue<'a> = dyn FnMut(&str, &'static str, String) + 'a;

/// At most this many addresses in `announce` (as in the record, SPEC 2).
pub const MAX_ANNOUNCE: usize = 16;

/// At most this many relays in `"relay": {"use"}` (PLANUNG U1).
pub const MAX_RELAY_USE: usize = 4;
/// At most this many pkarr relays.
pub const MAX_PKARR_RELAYS: usize = 8;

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

/// Known keys of `hw` (13.5); others are `unknown` in node.json.
const HW_TOP: [&str; 4] = ["cpu", "ram", "gpu", "net"];
const HW_CPU: [&str; 2] = ["cores", "score"];
const HW_GPU: [&str; 3] = ["vram", "score", "api"];
const HW_NET: [&str; 2] = ["up", "down"];

const TOP_KEYS: [&str; 24] = [
    "v",
    "seed",
    "appKey",
    "profile",
    "listen",
    "announce",
    "mdns",
    "pkarr",
    "roots",
    "mode",
    "metadata",
    "local",
    "access",
    "limits",
    "adminRemote",
    "trustGroupsFrom",
    "load",
    "nat",
    "portMapping",
    "relay",
    "hw",
    "invite",
    "ws",
    "proxy",
];

/// Name per SPEC 8.3: only ASCII letters, digits and `_ . : / -`, at most 128 bytes.
pub fn is_name(s: &str) -> bool {
    s.len() <= 128
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.:/-".contains(&c))
}

/// Multiaddr text to listen on: `/ip4|ip6|dns|dns4|dns6/<host>/tcp/<port>`, optionally
/// followed by `/ws` or `/tls/ws` and `/http-path/<p>` (the same rules as
/// `parse_multiaddr`, SPEC 2, 3.1).
pub fn is_listen_addr(s: &str) -> bool {
    is_ws_listen(s)
        || crate::multiaddr::parse_multiaddr(s)
            .and_then(|b| crate::multiaddr::dial_target(&b))
            .is_ok_and(|t| matches!(t, crate::multiaddr::DialTarget::Tcp { .. }))
}

/// Whether an address from `listen` is a WebSocket address (3.1).
pub fn is_ws_listen(s: &str) -> bool {
    ws_listen(s).is_some()
}

fn ws_listen(s: &str) -> Option<crate::multiaddr::WsTarget> {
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

/// `"ws"`: object with `origins`, `trustedProxies` and `tls`; missing entries get the
/// default (3.1, 11.4).
fn ws_config(v: Option<&J>, add: &mut AddIssue) -> WsConfig {
    let mut ws = WsConfig::default();
    let m = match v {
        None | Some(J::Null) => return ws,
        Some(J::Object(m)) => m,
        Some(_) => {
            add("ws", "type", "\"ws\" must be an object".into());
            return ws;
        }
    };
    for k in m.keys() {
        if !["origins", "trustedProxies", "tls"].contains(&k.as_str()) {
            add(
                &format!("ws.{k}"),
                "unknown",
                format!("unknown key \"{k}\""),
            );
        }
    }
    let strings = |key: &str,
                   max: usize,
                   ok: fn(&str) -> bool,
                   what: &str,
                   add: &mut AddIssue|
     -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let arr = match m.get(key) {
            None => return out,
            Some(J::Array(a)) => a,
            Some(_) => {
                add(
                    &format!("ws.{key}"),
                    "type",
                    format!("\"ws.{key}\" must be a list"),
                );
                return out;
            }
        };
        for (i, e) in arr.iter().enumerate() {
            let path = format!("ws.{key}[{i}]");
            let Some(s) = e.as_str() else {
                add(&path, "type", "entry must be a string".into());
                continue;
            };
            if key == "origins" && s == "*" {
                if arr.len() != 1 {
                    add(&path, "format", "\"*\" only alone".into());
                    continue;
                }
            } else if !ok(s) {
                add(&path, "format", format!("not {what}: {s}"));
                continue;
            }
            if out.iter().any(|x| x == s) {
                add(&path, "duplicate", "entry appears twice in the list".into());
                continue;
            }
            out.push(s.to_string());
        }
        if arr.len() > max {
            add(
                &format!("ws.{key}"),
                "range",
                format!("at most {max} entries"),
            );
        }
        out
    };
    ws.origins = strings(
        "origins",
        MAX_WS_ORIGINS,
        is_origin,
        "an origin (http:// or https://, host, optional port)",
        add,
    );
    ws.trusted_proxies = strings(
        "trustedProxies",
        MAX_TRUSTED_PROXIES,
        is_trusted_proxy,
        "an IP address or prefix",
        add,
    );
    match m.get("tls") {
        None | Some(J::Null) => {}
        Some(J::Object(t)) => {
            // Also with errors in it: then there is no configuration, and listen gets no
            // conflict.
            let mut tls = WsTls::default();
            for k in t.keys() {
                if k != "cert" && k != "key" {
                    add(
                        &format!("ws.tls.{k}"),
                        "unknown",
                        format!("unknown key \"{k}\""),
                    );
                }
            }
            for k in ["cert", "key"] {
                let path = format!("ws.tls.{k}");
                match t.get(k) {
                    None => add(&path, "missing", format!("\"{path}\" is missing")),
                    Some(J::String(s)) if s.is_empty() => {
                        add(&path, "format", "path is empty".into())
                    }
                    Some(J::String(s)) if k == "cert" => tls.cert = s.clone(),
                    Some(J::String(s)) => tls.key = s.clone(),
                    Some(_) => add(&path, "type", format!("\"{path}\" must be a string")),
                }
            }
            ws.tls = Some(tls);
        }
        Some(_) => add(
            "ws.tls",
            "type",
            "\"ws.tls\" must be null or an object".into(),
        ),
    }
    ws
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
fn check_int(v: &J, lo: i64, hi: i64) -> Result<i64, &'static str> {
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

/// Validates a parsed `node.json`.
pub fn check_node_config(raw: &J) -> Result<NodeConfigFile, Vec<ConfigIssue>> {
    let mut issues: Vec<ConfigIssue> = Vec::new();
    let mut add = |path: &str, code: &'static str, message: String| {
        issues.push(ConfigIssue {
            path: path.to_string(),
            code,
            message,
        })
    };
    let Some(obj) = raw.as_object() else {
        return Err(vec![ConfigIssue {
            path: String::new(),
            code: "type",
            message: "configuration must be a JSON object".into(),
        }]);
    };
    for k in obj.keys() {
        if !TOP_KEYS.contains(&k.as_str()) {
            add(k, "unknown", format!("unknown key \"{k}\""));
        }
    }
    let str_field = |key: &str, required: bool, add: &mut AddIssue| -> Option<String> {
        match obj.get(key) {
            None => {
                if required {
                    add(key, "missing", format!("\"{key}\" is missing"));
                }
                None
            }
            Some(J::String(s)) => Some(s.clone()),
            Some(_) => {
                add(key, "type", format!("\"{key}\" must be a string"));
                None
            }
        }
    };

    match obj.get("v") {
        None => add("v", "missing", "\"v\" is missing (file version, 1)".into()),
        Some(v) => {
            if let Err(c) = check_int(v, 1, 1) {
                add("v", c, "\"v\" must be 1".into());
            }
        }
    }
    let seed = str_field("seed", true, &mut add);
    if seed.as_deref() == Some("") {
        add("seed", "format", "path of the seed file is empty".into());
    }
    let app_key = str_field("appKey", true, &mut add);
    if app_key
        .as_ref()
        .is_some_and(|a| a.is_empty() || a.len() > 256)
    {
        add(
            "appKey",
            "format",
            "appKey must be 1 to 256 bytes long".into(),
        );
    }
    let mut profile = "pq".to_string();
    if let Some(p) = str_field("profile", false, &mut add) {
        if p == "pq" || p == "classic" {
            profile = p;
        } else {
            add(
                "profile",
                "format",
                "profile must be \"pq\" or \"classic\"".into(),
            );
        }
    }
    let mut mode = "closed".to_string();
    if let Some(m) = str_field("mode", false, &mut add) {
        if m == "closed" || m == "open" {
            mode = m;
        } else {
            add(
                "mode",
                "format",
                "mode must be \"closed\" or \"open\"".into(),
            );
        }
    }
    let mut access = None;
    let metadata = match obj.get("metadata") {
        None => 1,
        Some(v) => match check_int(v, 0, crate::hello::MAX_METADATA_LEVEL as i64) {
            Ok(n) => n as u8,
            Err(code) => {
                add(
                    "metadata",
                    code,
                    "\"metadata\" must be an integer from 0 to 2 (SPEC 5.3)".into(),
                );
                1
            }
        },
    };
    let local = match obj.get("local") {
        None | Some(J::Null) => None,
        Some(J::Bool(false)) => Some(None),
        Some(J::String(s)) if s.is_empty() => {
            add(
                "local",
                "format",
                "path of the local transport is empty".into(),
            );
            None
        }
        Some(J::String(s)) => Some(Some(s.clone())),
        Some(_) => {
            add(
                "local",
                "type",
                "\"local\" must be a path, false or null".into(),
            );
            None
        }
    };
    let mdns = match obj.get("mdns") {
        None => true,
        Some(J::Bool(b)) => *b,
        Some(_) => {
            add("mdns", "type", "\"mdns\" must be true or false".into());
            true
        }
    };
    let load = match obj.get("load") {
        None => false,
        Some(J::Bool(b)) => *b,
        Some(_) => {
            add("load", "type", "\"load\" must be true or false".into());
            false
        }
    };
    let mut nat = NatConfig {
        observe: true,
        dialback: true,
        punch: true,
    };
    match obj.get("nat") {
        None => {}
        Some(J::Bool(b)) => {
            nat = NatConfig {
                observe: *b,
                dialback: *b,
                punch: *b,
            }
        }
        Some(J::Object(m)) => {
            for (k, v) in m {
                let slot = match k.as_str() {
                    "observe" => &mut nat.observe,
                    "dialback" => &mut nat.dialback,
                    "punch" => &mut nat.punch,
                    _ => {
                        add(
                            &format!("nat.{k}"),
                            "unknown",
                            format!("unknown key \"{k}\""),
                        );
                        continue;
                    }
                };
                match v {
                    J::Bool(b) => *slot = *b,
                    _ => add(
                        &format!("nat.{k}"),
                        "type",
                        format!("\"nat.{k}\" must be true or false"),
                    ),
                }
            }
        }
        Some(_) => add(
            "nat",
            "type",
            "\"nat\" must be true, false or an object".into(),
        ),
    }
    let ws = ws_config(obj.get("ws"), &mut add);
    let proxy = match obj.get("proxy") {
        None | Some(J::Null) => None,
        Some(J::Bool(false)) => Some(None),
        Some(J::String(s)) if is_proxy_url(s) => Some(Some(s.clone())),
        Some(J::String(s)) => {
            add(
                "proxy",
                "format",
                format!("not a proxy URL: {s} (http://host:port)"),
            );
            None
        }
        Some(_) => {
            add(
                "proxy",
                "type",
                "\"proxy\" must be null, false or a URL".into(),
            );
            None
        }
    };
    let port_mapping = match obj.get("portMapping") {
        None => false,
        Some(J::Bool(b)) => *b,
        Some(_) => {
            add(
                "portMapping",
                "type",
                "\"portMapping\" must be true or false".into(),
            );
            false
        }
    };
    let mut relay_use = Vec::new();
    let relay_serve = match obj.get("relay") {
        None | Some(J::Null) => false,
        Some(J::Object(r)) => {
            match r.get("use") {
                None | Some(J::Null) => {}
                Some(J::Array(list)) => {
                    let mut seen: Vec<Vec<u8>> = Vec::new();
                    for (i, v) in list.iter().enumerate() {
                        let path = format!("relay.use[{i}]");
                        let Some(t) = v.as_str() else {
                            add(&path, "type", "entry must be a string".into());
                            continue;
                        };
                        let b = crate::multiaddr::parse_multiaddr(t)
                            .ok()
                            .filter(|b| crate::multiaddr::relay_base(b).is_some());
                        let Some(b) = b else {
                            add(
                                &path,
                                "format",
                                format!(
                                    "not a relay address: {t} (…/tcp/<port>/alg-relay/<peer-id>)"
                                ),
                            );
                            continue;
                        };
                        if seen.contains(&b) {
                            add(&path, "duplicate", "relay appears twice in the list".into());
                            continue;
                        }
                        seen.push(b);
                        relay_use.push(t.to_string());
                    }
                    if list.len() > MAX_RELAY_USE {
                        add(
                            "relay.use",
                            "range",
                            format!("at most {MAX_RELAY_USE} relays"),
                        );
                    }
                }
                Some(_) => add("relay.use", "type", "\"relay.use\" must be a list".into()),
            }
            for k in r
                .keys()
                .filter(|k| k.as_str() != "serve" && k.as_str() != "use")
            {
                add(
                    &format!("relay.{k}"),
                    "unknown",
                    format!("unknown key \"{k}\""),
                );
            }
            match r.get("serve") {
                None => false,
                Some(J::Bool(b)) => *b,
                Some(_) => {
                    add(
                        "relay.serve",
                        "type",
                        "\"relay.serve\" must be true or false".into(),
                    );
                    false
                }
            }
        }
        Some(_) => {
            add("relay", "type", "\"relay\" must be an object".into());
            false
        }
    };
    let hw = match obj.get("hw") {
        None | Some(J::Null) => None,
        Some(J::Object(h)) => {
            let mut unknown_in = |v: Option<&J>, allowed: &[&str], path: &str| {
                if let Some(J::Object(m)) = v {
                    for k in m.keys() {
                        if !allowed.contains(&k.as_str()) {
                            add(
                                &format!("{path}.{k}"),
                                "unknown",
                                format!("unknown key \"{k}\""),
                            );
                        }
                    }
                }
            };
            let whole = J::Object(h.clone());
            unknown_in(Some(&whole), &HW_TOP, "hw");
            unknown_in(h.get("cpu"), &HW_CPU, "hw.cpu");
            unknown_in(h.get("net"), &HW_NET, "hw.net");
            if let Some(J::Array(list)) = h.get("gpu") {
                for (i, g) in list.iter().enumerate() {
                    unknown_in(Some(g), &HW_GPU, &format!("hw.gpu[{i}]"));
                }
            }
            match crate::balance::parse_hw(&crate::schema::json_value(&whole)) {
                Ok(h) => Some(h),
                Err(e) => {
                    add("hw", "format", e.to_string());
                    None
                }
            }
        }
        Some(_) => {
            add("hw", "type", "\"hw\" must be an object or null".into());
            None
        }
    };
    let invite = match obj.get("invite") {
        None | Some(J::Null) => None,
        Some(J::Object(m)) => {
            for k in m.keys() {
                if k != "groups" && k != "confirm" {
                    add(
                        &format!("invite.{k}"),
                        "unknown",
                        format!("unknown key \"{k}\""),
                    );
                }
            }
            let groups = check_root_groups(m.get("groups"), "invite.groups", &mut add);
            let confirm = match m.get("confirm") {
                None => false,
                Some(J::Bool(b)) => *b,
                Some(_) => {
                    add(
                        "invite.confirm",
                        "type",
                        "\"invite.confirm\" must be true or false".into(),
                    );
                    false
                }
            };
            groups.map(|groups| InviteConfig { groups, confirm })
        }
        Some(_) => {
            add(
                "invite",
                "type",
                "\"invite\" must be an object or null".into(),
            );
            None
        }
    };
    let admin_remote = match obj.get("adminRemote") {
        None => false,
        Some(J::Bool(b)) => *b,
        Some(_) => {
            add(
                "adminRemote",
                "type",
                "\"adminRemote\" must be true or false".into(),
            );
            false
        }
    };
    match obj.get("access") {
        None | Some(J::Null) => {}
        Some(J::String(s)) if s.is_empty() => {
            add("access", "format", "path of access.datalog is empty".into())
        }
        Some(J::String(s)) => access = Some(s.clone()),
        Some(_) => add(
            "access",
            "type",
            "\"access\" must be a string or null".into(),
        ),
    }

    let list = |key: &str,
                add: &mut AddIssue,
                each: &mut dyn FnMut(&str, &str, &mut AddIssue) -> Option<String>|
     -> Vec<String> {
        let mut out = Vec::new();
        match obj.get(key) {
            None => {}
            Some(J::Array(arr)) => {
                for (i, x) in arr.iter().enumerate() {
                    let path = format!("{key}[{i}]");
                    match x {
                        J::String(s) => {
                            if let Some(r) = each(s, &path, add) {
                                out.push(r);
                            }
                        }
                        _ => add(&path, "type", "entry must be a string".into()),
                    }
                }
            }
            Some(_) => add(key, "type", format!("\"{key}\" must be a list")),
        }
        out
    };
    let ws_tls = ws.tls.is_some();
    let listen = list("listen", &mut add, &mut |s, path, add| {
        if is_listen_addr(s) {
            if !ws_tls && ws_listen(s).is_some_and(|t| t.tls) {
                add(
                    path,
                    "conflict",
                    format!("{s} needs \"ws.tls\" (certificate and key)"),
                );
            }
            Some(s.to_string())
        } else {
            add(
                path,
                "format",
                format!("not an address to listen on: {s} (e.g. /ip4/0.0.0.0/tcp/4100)"),
            );
            None
        }
    });
    let announce = match obj.get("announce") {
        None | Some(J::Null) => None,
        Some(v) => {
            let mut seen_ma: Vec<Vec<u8>> = Vec::new();
            let out = list("announce", &mut add, &mut |s, path, add| {
                let Ok(b) = crate::multiaddr::parse_multiaddr(s) else {
                    add(path, "format", format!("not a valid multiaddr: {s}"));
                    return None;
                };
                if seen_ma.contains(&b) {
                    add(
                        path,
                        "duplicate",
                        "address appears twice in the list".into(),
                    );
                    return None;
                }
                seen_ma.push(b);
                Some(s.to_string())
            });
            if let J::Array(arr) = v
                && arr.len() > MAX_ANNOUNCE
            {
                add(
                    "announce",
                    "range",
                    format!("at most {MAX_ANNOUNCE} addresses (SPEC 2)"),
                );
            }
            Some(out)
        }
    };
    let profile_now = profile.clone();
    let root_check = |seen: &mut std::collections::HashSet<String>,
                      s: &str,
                      path: &str,
                      add: &mut AddIssue|
     -> Option<String> {
        let Some(id) = parse_root_id_text(s) else {
            add(path, "format", "not a valid root ID".into());
            return None;
        };
        let text = root_id_text(&id);
        if !seen.insert(text.clone()) {
            add(path, "duplicate", "root appears twice in the list".into());
            return None;
        }
        if profile_now == "pq" && root_id_profile(&id) == "classic" {
            add(path, "profile", "root in profile classic has no PQ seal and grants no rights in profile pq (SPEC 8.11)".into());
            return None;
        }
        Some(text)
    };
    // PLANUNG BR1: a root ID or {id, scope}; unrestricted roots always as text.
    let mut roots: Vec<RootEntry> = Vec::new();
    match obj.get("roots") {
        None => {}
        Some(J::Array(arr)) => {
            let mut seen = std::collections::HashSet::new();
            for (i, x) in arr.iter().enumerate() {
                let path = format!("roots[{i}]");
                match x {
                    J::String(s) => {
                        if let Some(id) = root_check(&mut seen, s, &path, &mut add) {
                            roots.push(RootEntry { id, scope: None });
                        }
                    }
                    J::Object(m) => {
                        for k in m.keys() {
                            if k != "id" && k != "scope" {
                                add(
                                    &format!("{path}.{k}"),
                                    "unknown",
                                    format!("unknown key \"{k}\""),
                                );
                            }
                        }
                        let id_path = format!("{path}.id");
                        let id = match m.get("id") {
                            None => {
                                add(&id_path, "missing", "\"id\" is missing".into());
                                None
                            }
                            Some(J::String(s)) => root_check(&mut seen, s, &id_path, &mut add),
                            Some(_) => {
                                add(&id_path, "type", "\"id\" must be a string".into());
                                None
                            }
                        };
                        let scope =
                            check_root_scope(m.get("scope"), &format!("{path}.scope"), &mut add);
                        if let (Some(id), Ok(scope)) = (id, scope) {
                            roots.push(RootEntry { id, scope });
                        }
                    }
                    _ => add(
                        &path,
                        "type",
                        "entry must be a root ID or an object with id and scope".into(),
                    ),
                }
            }
        }
        Some(_) => add("roots", "type", "\"roots\" must be a list".into()),
    }
    // PLANUNG GZ6: None = all roots; same rules as for roots.
    let trust_groups_from = match obj.get("trustGroupsFrom") {
        None | Some(J::Null) => None,
        Some(_) => {
            let mut seen = std::collections::HashSet::new();
            Some(list("trustGroupsFrom", &mut add, &mut |s, path, add| {
                root_check(&mut seen, s, path, add)
            }))
        }
    };
    let mut seen_relay = std::collections::HashSet::new();
    let pkarr = list("pkarr", &mut add, &mut |s, path, add| {
        if !is_relay_url(s) {
            add(
                path,
                "format",
                format!("not a pkarr relay URL: {s} (http:// or https://)"),
            );
            return None;
        }
        if !seen_relay.insert(s.to_string()) {
            add(path, "duplicate", "relay appears twice in the list".into());
            return None;
        }
        Some(s.to_string())
    });
    if let Some(J::Array(arr)) = obj.get("pkarr") {
        if arr.len() > MAX_PKARR_RELAYS {
            add(
                "pkarr",
                "range",
                format!("at most {MAX_PKARR_RELAYS} relays"),
            );
        }
        if metadata == 2 && !arr.is_empty() {
            add(
                "pkarr",
                "conflict",
                "pkarr is off at metadata level 2 (SPEC 5.3)".into(),
            );
        }
    }
    let mut limits = default_node_limits();
    match obj.get("limits") {
        None => {}
        Some(J::Object(m)) => {
            for (k, x) in m {
                let Some(i) = LIMITS.iter().position(|l| l.0 == k) else {
                    add(
                        &format!("limits.{k}"),
                        "unknown",
                        format!("unknown limit \"{k}\""),
                    );
                    continue;
                };
                let (_, _, lo, hi) = LIMITS[i];
                match check_int(x, lo, hi) {
                    Ok(n) => limits[i] = n,
                    Err(c) => add(
                        &format!("limits.{k}"),
                        c,
                        format!("{k} must be an integer from {lo} to {hi}"),
                    ),
                }
            }
        }
        Some(_) => add("limits", "type", "\"limits\" must be an object".into()),
    }
    issues.sort_by(|a, b| a.path.cmp(&b.path));
    if !issues.is_empty() {
        return Err(issues);
    }
    Ok(NodeConfigFile {
        seed: seed.unwrap_or_default(),
        app_key: app_key.unwrap_or_default(),
        profile,
        listen,
        announce,
        roots,
        mode,
        access,
        limits,
        metadata,
        local,
        admin_remote,
        trust_groups_from,
        mdns,
        pkarr,
        load,
        nat,
        port_mapping,
        relay_serve,
        relay_use,
        hw,
        invite,
        ws,
        proxy,
    })
}

/// What a new node gets (`alligator node init`, the app): files `node.seed`, `node.json`,
/// `access.datalog` in one folder.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct NodeInit {
    pub app_key: Option<String>,
    /// `pq` (default) or `classic`.
    pub profile: Option<String>,
    /// Empty: `/ip4/0.0.0.0/tcp/4100`.
    pub listen: Vec<String>,
    pub roots: Vec<String>,
}

/// File names of a new node, in the order `node.seed`, `node.json`, `access.datalog`.
pub const NODE_FILES: [&str; 3] = ["node.seed", "node.json", "access.datalog"];

/// Text of a new `node.json` (keys in a fixed order, two spaces, like
/// `JSON.stringify(x, null, 2)`), checked with [`check_node_config`].
pub fn node_init_json(init: &NodeInit) -> Result<String, Vec<ConfigIssue>> {
    let listen = if init.listen.is_empty() {
        vec!["/ip4/0.0.0.0/tcp/4100".to_string()]
    } else {
        init.listen.clone()
    };
    let mut fields: Vec<(&str, J)> = vec![("v", json!(1)), ("seed", json!(NODE_FILES[0]))];
    if let Some(k) = &init.app_key {
        fields.push(("appKey", json!(k)));
    }
    fields.extend([
        (
            "profile",
            json!(init.profile.clone().unwrap_or("pq".into())),
        ),
        ("listen", json!(listen)),
        ("roots", json!(init.roots)),
        ("mode", json!("closed")),
        ("access", json!(NODE_FILES[2])),
    ]);
    let obj: Map<String, J> = fields
        .iter()
        .map(|(k, v)| (k.to_string(), v.clone()))
        .collect();
    check_node_config(&J::Object(obj))?;
    let value = |v: &J| match v {
        J::Array(a) if a.is_empty() => "[]".to_string(),
        J::Array(a) => format!(
            "[\n{}\n  ]",
            a.iter()
                .map(|x| format!("    {x}"))
                .collect::<Vec<_>>()
                .join(",\n")
        ),
        _ => v.to_string(),
    };
    let body: Vec<String> = fields
        .iter()
        .map(|(k, v)| format!("  \"{k}\": {}", value(v)))
        .collect();
    Ok(format!("{{\n{}\n}}\n", body.join(",\n")))
}

/// JSON Schema (draft-07) of `node.json` for editors (SPEC 11.4): keys, types, values and
/// limits from the same constants as [`check_node_config`], which stays the authority (it
/// also checks addresses, root IDs and conflicts).
pub fn node_config_schema() -> J {
    let strings =
        |desc: &str| json!({"type": "array", "items": {"type": "string"}, "description": desc});
    let limits: Map<String, J> = LIMITS
        .iter()
        .map(|(name, default, lo, hi)| {
            (
                name.to_string(),
                json!({"type": "integer", "minimum": lo, "maximum": hi, "default": default}),
            )
        })
        .collect();
    let ws_schema = json!({"type": ["object", "null"], "additionalProperties": false, "description": "WebSocket (3.1): browsers, proxies in front, TLS when listening on /tls/ws",
            "properties": {"origins": {"type": "array", "items": {"type": "string"}, "maxItems": MAX_WS_ORIGINS, "default": [], "description": "origins allowed for browsers (http(s)://host[:port]); [\"*\"] = all; empty = no browser"},
                "trustedProxies": {"type": "array", "items": {"type": "string"}, "maxItems": MAX_TRUSTED_PROXIES, "default": [], "description": "IP addresses or prefixes whose Forwarded/X-Forwarded-For is believed"},
                "tls": {"type": ["object", "null"], "additionalProperties": false, "required": ["cert", "key"], "description": "certificate and key (PEM, relative to node.json) for /tls/ws",
                    "properties": {"cert": {"type": "string", "minLength": 1}, "key": {"type": "string", "minLength": 1}}}}});
    let proxy_schema = json!({"type": ["string", "boolean", "null"], "description": "HTTP proxy for outgoing connections: http://host:port, false (none) or null (from HTTPS_PROXY/HTTP_PROXY with NO_PROXY)"});
    let mut properties = json!({
        "v": {"const": 1, "description": "file version"},
        "seed": {"type": "string", "minLength": 1, "description": "path of the seed file (32 bytes hex), relative to node.json; never check it in"},
        "appKey": {"type": "string", "minLength": 1, "maxLength": 256, "description": "key of the application; only nodes with the same appKey talk to each other"},
        "profile": {"enum": ["pq", "classic"], "default": "pq", "description": "pq: X25519 + ML-KEM-768 and ML-DSA seals; classic: X25519 and Ed25519 only"},
        "listen": strings("addresses to listen on, e.g. /ip4/127.0.0.1/tcp/4100"),
        "announce": {"type": ["array", "null"], "items": {"type": "string"}, "maxItems": MAX_ANNOUNCE, "description": "addresses of the own record; null = the public ones from listen"},
        "mdns": {"type": "boolean", "default": true, "description": "answer mDNS queries in the LAN"},
        "pkarr": {"type": "array", "items": {"type": "string", "pattern": "^https?://"}, "maxItems": MAX_PKARR_RELAYS, "description": "own pkarr relays (never the Mainline DHT); empty = off"},
        "roots": {"type": "array", "description": "root IDs whose tokens the node accepts; with a scope only these method prefixes and groups count",
            "items": {"anyOf": [{"type": "string"}, {"type": "object", "required": ["id"], "additionalProperties": false, "properties": {
                "id": {"type": "string"},
                "scope": {"type": ["object", "null"], "additionalProperties": false, "properties": {
                    "prefixes": {"type": "array", "items": {"type": "string"}, "maxItems": MAX_SCOPE_ENTRIES, "description": "method prefixes; \"\" = all methods"},
                    "groups": {"type": "array", "items": {"type": "string", "minLength": 1}, "maxItems": MAX_SCOPE_ENTRIES, "description": "groups that count"}}}}}]}},
        "mode": {"enum": ["closed", "open"], "default": "closed", "description": "closed: only peers with a valid token are admitted"},
        "metadata": {"type": "integer", "minimum": 0, "maximum": crate::hello::MAX_METADATA_LEVEL, "default": 1, "description": "metadata protection level 0 to 2"},
        "local": {"type": ["string", "boolean", "null"], "description": "local transport for the admin API: path, false (off) or null (default)"},
        "access": {"type": ["string", "null"], "description": "path of access.datalog (groups)"},
        "limits": {"type": "object", "properties": limits, "additionalProperties": false},
        "adminRemote": {"type": "boolean", "default": false, "description": "admin.roots.* and admin.config.set also over the network"},
        "load": {"type": "boolean", "default": false, "description": "offer node.load.get and node.load.watch (free CPU, RAM and bandwidth) to peers that may call an application method"},
        "nat": {"type": ["boolean", "object"], "default": true, "additionalProperties": false, "description": "reachability help and hole punching: true (all), false (none) or each part on its own (13.2, 13.4)",
            "properties": {"observe": {"type": "boolean", "default": true, "description": "offer node.nat.observed: tell peers the address they come from"},
                "dialback": {"type": "boolean", "default": true, "description": "offer node.nat.dialback: dial a peer back so that it can check whether it is reachable"},
                "punch": {"type": "boolean", "default": true, "description": "hole punching over a relayed connection: offer node.nat.punch and node.nat.sync, allow node_hole_punch"}}},
        "portMapping": {"type": "boolean", "default": false, "description": "ask the router per UPnP-IGD for a forwarding of the own port; the external address is checked like any candidate (13.2)"},
        "relay": {"type": ["object", "null"], "additionalProperties": false, "description": "relay for peers that cannot reach each other directly (13.3)",
            "properties": {"serve": {"type": "boolean", "default": false, "description": "offer node.relay.reserve, node.relay.connect and node.relay.accept to peers with the right"},
                "use": {"type": "array", "items": {"type": "string", "pattern": "/alg-relay/"}, "maxItems": MAX_RELAY_USE, "default": [], "description": "relays to hold a reservation at while not directly reachable: …/tcp/<port>/alg-relay/<peer-id>"}}},
        "hw": {"type": ["object", "null"], "additionalProperties": false, "description": "equipment for node.load.*; scores are 25 times a power of two, 100 = reference",
            "properties": {
                "cpu": {"type": "object", "additionalProperties": false, "properties": {"cores": {"type": "integer", "minimum": 0}, "score": {"type": "integer", "minimum": 25}}},
                "ram": {"type": "integer", "minimum": 0, "description": "total RAM in MB"},
                "gpu": {"type": "array", "items": {"type": "object", "additionalProperties": false, "required": ["vram", "score", "api"],
                    "properties": {"vram": {"type": "integer", "minimum": 0}, "score": {"type": "integer", "minimum": 25}, "api": {"type": "array", "items": {"type": "string"}}}}},
                "net": {"type": "object", "additionalProperties": false, "required": ["up", "down"], "description": "connection in KB/s",
                    "properties": {"up": {"type": "integer", "minimum": 0}, "down": {"type": "integer", "minimum": 0}}}}},
        "invite": {"type": ["object", "null"], "additionalProperties": false, "required": ["groups"], "description": "invitations: the groups they may grant; null = off",
            "properties": {"groups": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": MAX_ROOT_GROUPS},
                "confirm": {"type": "boolean", "default": false, "description": "every redemption needs a confirmation at this node"}}},
    });
    // Outside the macro above: it would reach the recursion limit of json!.
    properties["trustGroupsFrom"] = json!({"type": ["array", "null"], "items": {"type": "string"}, "default": null,
        "description": "root IDs whose tokens may confirm groups of peers for load balancing; null = all roots, [] = none"});
    // added on their own: one json! with all keys exceeds the macro recursion limit
    if let Some(o) = properties.as_object_mut() {
        o.insert("ws".into(), ws_schema);
        o.insert("proxy".into(), proxy_schema);
    }
    debug_assert_eq!(
        properties.as_object().map(|o| o.len()),
        Some(TOP_KEYS.len())
    );
    json!({
        "$schema": "http://json-schema.org/draft-07/schema#",
        "title": "node.json",
        "type": "object",
        "required": ["v", "seed", "appKey"],
        "properties": properties,
        "additionalProperties": false,
    })
}

/// Local group right (SPEC 8.4): `group_right` or `group_prefix`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessFact {
    pub kind: &'static str,
    pub group: String,
    pub value: String,
}

/// Maximum number of facts in `access.datalog`.
pub const MAX_ACCESS_FACTS: usize = 10_000;

/// Error in `access.datalog` with the line (from 1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessError {
    pub line: usize,
    pub message: String,
}

impl std::fmt::Display for AccessError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "access.datalog, line {}: {}", self.line, self.message)
    }
}

impl std::error::Error for AccessError {}

/// Reads `access.datalog`: only `group_right("g", "m");` and `group_prefix("g", "p");` with
/// names per SPEC 8.3, plus comments `// …`.
pub fn parse_access(text: &str) -> Result<Vec<AccessFact>, AccessError> {
    let b = text.as_bytes();
    let mut facts = Vec::new();
    let (mut i, mut line) = (0usize, 1usize);
    let fail = |line: usize, m: String| AccessError { line, message: m };
    let skip = |i: &mut usize, line: &mut usize| {
        while *i < b.len() {
            match b[*i] {
                b'\n' => {
                    *line += 1;
                    *i += 1;
                }
                b' ' | b'\t' | b'\r' => *i += 1,
                b'/' if b.get(*i + 1) == Some(&b'/') => {
                    while *i < b.len() && b[*i] != b'\n' {
                        *i += 1;
                    }
                }
                _ => return,
            }
        }
    };
    let expect = |i: &mut usize, line: &mut usize, ch: u8| -> Result<(), AccessError> {
        skip(i, line);
        if b.get(*i) != Some(&ch) {
            return Err(fail(*line, format!("\"{}\" expected", ch as char)));
        }
        *i += 1;
        Ok(())
    };
    let string = |i: &mut usize, line: &mut usize| -> Result<String, AccessError> {
        skip(i, line);
        if b.get(*i) != Some(&b'"') {
            return Err(fail(*line, "string expected".into()));
        }
        let rest = &text[*i + 1..];
        let end = rest.find('"');
        let nl = rest.find('\n');
        let Some(end) = end.filter(|e| nl.is_none_or(|n| n > *e)) else {
            return Err(fail(*line, "string not terminated".into()));
        };
        let s = &rest[..end];
        if !is_name(s) {
            return Err(fail(
                *line,
                format!(
                    "name not allowed: {s:?} (only A–Z, a–z, 0–9 and _ . : / -, at most 128 bytes)"
                ),
            ));
        }
        *i += end + 2;
        Ok(s.to_string())
    };
    loop {
        skip(&mut i, &mut line);
        if i >= b.len() {
            return Ok(facts);
        }
        let start = i;
        while i < b.len() && i - start < 32 && (b[i] == b'_' || b[i].is_ascii_lowercase()) {
            i += 1;
        }
        if i == start {
            return Err(fail(
                line,
                "fact expected (group_right or group_prefix)".into(),
            ));
        }
        let kind: &'static str = match &text[start..i] {
            "group_right" => "group_right",
            "group_prefix" => "group_prefix",
            other => {
                return Err(fail(
                    line,
                    format!("unknown fact \"{other}\"; allowed are group_right and group_prefix"),
                ));
            }
        };
        expect(&mut i, &mut line, b'(')?;
        let group = string(&mut i, &mut line)?;
        if group.is_empty() {
            return Err(fail(line, "group name is empty".into()));
        }
        expect(&mut i, &mut line, b',')?;
        let value = string(&mut i, &mut line)?;
        if value.is_empty() && kind == "group_right" {
            return Err(fail(line, "method name is empty".into()));
        }
        expect(&mut i, &mut line, b')')?;
        expect(&mut i, &mut line, b';')?;
        if facts.len() >= MAX_ACCESS_FACTS {
            return Err(fail(line, format!("more than {MAX_ACCESS_FACTS} facts")));
        }
        facts.push(AccessFact { kind, group, value });
    }
}

/// Canonical datalog text for the authorizer: one fact per line.
pub fn access_code(facts: &[AccessFact]) -> String {
    facts
        .iter()
        .map(|f| format!("{}(\"{}\", \"{}\");", f.kind, f.group, f.value))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Loaded and validated configuration.
#[derive(Debug, Clone)]
pub struct LoadedNode {
    pub path: PathBuf,
    pub config: NodeConfigFile,
    pub seed: [u8; 32],
    pub roots: Vec<Vec<u8>>,
    /// Scopes of restricted roots (PLANUNG BR1), with the binary root ID.
    pub scopes: Vec<(Vec<u8>, RootScope)>,
    pub access: Vec<AccessFact>,
}

/// All findings while loading.
#[derive(Debug, Clone)]
pub struct ConfigError {
    pub path: String,
    pub issues: Vec<ConfigIssue>,
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} is invalid:", self.path)?;
        for x in &self.issues {
            let p = if x.path.is_empty() { "(file)" } else { &x.path };
            write!(f, "\n  {p}: {}", x.message)?;
        }
        Ok(())
    }
}

impl std::error::Error for ConfigError {}

/// Seed file: 64 hex characters, trailing whitespace allowed.
pub fn parse_seed_file(text: &str) -> Option<[u8; 32]> {
    let t = text.trim();
    if t.len() != 64 {
        return None;
    }
    hex_decode(t)?.try_into().ok()
}

fn hex_decode(s: &str) -> Option<Vec<u8>> {
    let b = s.as_bytes();
    if !b.len().is_multiple_of(2) {
        return None;
    }
    let v = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    b.chunks(2)
        .map(|p| Some(v(p[0])? << 4 | v(p[1])?))
        .collect()
}

/// Loads `node.json` together with the seed and `access.datalog`; paths relative to the file.
pub fn load_node_config(path: &Path) -> Result<LoadedNode, ConfigError> {
    let shown = path.display().to_string();
    let err = |issues: Vec<ConfigIssue>| ConfigError {
        path: shown.clone(),
        issues,
    };
    let issue = |path: &str, code: &'static str, message: String| ConfigIssue {
        path: path.into(),
        code,
        message,
    };
    let abs =
        std::path::absolute(path).map_err(|e| err(vec![issue("", "missing", e.to_string())]))?;
    let dir = abs.parent().map(Path::to_path_buf).unwrap_or_default();
    let rel = |p: &str| dir.join(p);
    let text = std::fs::read_to_string(&abs)
        .map_err(|_| err(vec![issue("", "missing", "file not readable".into())]))?;
    let raw: J = serde_json::from_str(&text)
        .map_err(|e| err(vec![issue("", "format", format!("not valid JSON ({e})"))]))?;
    let config = check_node_config(&raw).map_err(err)?;
    let mut more = Vec::new();
    let mut seed = None;
    match std::fs::read_to_string(rel(&config.seed)) {
        Err(_) => more.push(issue(
            "seed",
            "missing",
            format!("seed file not readable: {}", rel(&config.seed).display()),
        )),
        Ok(t) => match parse_seed_file(&t) {
            Some(s) => seed = Some(s),
            None => more.push(issue(
                "seed",
                "format",
                "seed file must contain exactly 64 hex characters".into(),
            )),
        },
    }
    let mut access = Vec::new();
    if let Some(a) = &config.access {
        match std::fs::read_to_string(rel(a)) {
            Err(_) => more.push(issue(
                "access",
                "missing",
                format!("access.datalog not readable: {}", rel(a).display()),
            )),
            Ok(t) => match parse_access(&t) {
                Ok(f) => access = f,
                Err(e) => more.push(issue("access", "format", e.to_string())),
            },
        }
    }
    if !more.is_empty() {
        return Err(err(more));
    }
    let roots: Vec<Vec<u8>> = config
        .roots
        .iter()
        .filter_map(|r| parse_root_id_text(&r.id))
        .collect();
    let scopes = config
        .roots
        .iter()
        .zip(&roots)
        .filter_map(|(r, id)| r.scope.clone().map(|s| (id.clone(), s)))
        .collect();
    Ok(LoadedNode {
        path: abs,
        config,
        seed: seed.unwrap_or_default(),
        roots,
        scopes,
        access,
    })
}
