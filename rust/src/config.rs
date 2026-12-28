//! Configuration of a node (PLANUNG 3.2): `node.json` and `access.datalog`. Validation
//! is the same in TS, Go and Rust (`vectors/config.json`): unknown keys are errors,
//! missing values get the recommendations from SPEC 9.2, all errors are reported at once.

use serde_json::{Map, Value as J, json};
use std::collections::BTreeMap;

pub use crate::config_access::*;
pub use crate::config_check::*;
pub use crate::config_connect::*;
pub use crate::config_init::*;
pub use crate::config_load::*;
pub use crate::config_values::*;

/// Configurable limits (SPEC 9.2), in the order of `LIMITS`.
pub type NodeLimits = [i64; LIMITS.len()];

/// Name, default, minimum, maximum of each limit (default = recommendation from SPEC 9.2).
pub const LIMITS: [(&str, i64, i64, i64); 24] = [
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
    // concurrent own connection attempts (12.1, PLANUNG VM17)
    ("dials", 8, 1, 256),
    // own connection attempts per target IP (IPv6 /64) and minute (VM17)
    ("dialsPerIp", 10, 1, 1000),
    // fetches of the static key (4.1) per IP (IPv6 /64) and minute when accepting (9.2, Q9)
    ("keyFetchesPerIp", 10, 1, 10_000),
    // open `node.conn.hold` in the node (PLANUNG VM10); 0 = none
    ("holds", 256, 0, 65_536),
    // requests to the own DHT per IP (IPv6 /64) and second (2.3, PLANUNG DH16)
    ("dhtRequestsPerIp", 50, 1, 10_000),
    // entries that one IP may bring to the own DHT per minute (DH16)
    ("dhtStoresPerIp", 30, 1, 10_000),
    // entries the node keeps for others in the own DHT (2.2, DH16); 0 = none
    ("dhtEntries", 10_000, 0, 1_000_000),
    // how long the ending node waits for running calls (6.6, PLANUNG KP3)
    ("closeWaitS", 2, 1, 3600),
];

/// Value of a limit by name.
pub fn limit(l: &NodeLimits, name: &str) -> i64 {
    let i = LIMITS
        .iter()
        .position(|x| x.0 == name)
        .expect("known limit");
    l[i]
}

/// All limits at their defaults, the recommendations from SPEC 9.2.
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

/// `"mdns"` (PLANUNG VM22): `answer` answers queries for the own blinded ID, `ask` searches
/// peers with it. In `node.json` `true` (both), `false` or an object; missing entries are
/// `false`, the default is off.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct MdnsConfig {
    pub answer: bool,
    pub ask: bool,
}

/// `"connect"` (PLANUNG 71, VM4, VM7, VM9): where the connection manager looks for a peer's
/// addresses, `pkarr` at the relays in `pkarr`, `lookup` with `$lookup` at connected peers,
/// whether it starts hole punching by itself over a relay (`punch`, only with `"nat":
/// {"punch": true}`), and the peers it keeps connected all the time, each a peer ID in text form
/// (11.2) or a ticket `alg1…` (2) whose addresses are hints of every connection to it. In
/// `node.json` `true`, `false` or an object; missing entries have their default.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectConfig {
    pub pkarr: bool,
    pub lookup: bool,
    pub punch: bool,
    /// Dial QUIC addresses of others (3.2, 12.1); with `"connect": false` those of hints.
    pub quic: bool,
    pub keep: Vec<String>,
}

impl ConnectConfig {
    /// As JSON, as in `vectors/config.json`.
    pub fn to_json(&self) -> J {
        json!({"pkarr": self.pkarr, "lookup": self.lookup, "punch": self.punch, "quic": self.quic, "keep": self.keep})
    }
}

/// What tokens of a root may do on this node (PLANUNG BR2): method prefixes and groups.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RootScope {
    pub prefixes: Vec<String>,
    pub groups: Vec<String>,
    /// A token counts only if it ends within so many days (8.12, PLANUNG MD1); `None` = no such limit.
    pub max_days: Option<u16>,
}

impl RootScope {
    /// The checked form for `node.json`.
    pub fn to_json(&self) -> J {
        let mut o = json!({"prefixes": self.prefixes, "groups": self.groups});
        if let Some(d) = self.max_days {
            o["maxDays"] = d.into();
        }
        o
    }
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
            Some(s) => json!({"id": self.id, "scope": s.to_json()}),
        }
    }
}

/// IDs of root entries in text form.
pub fn root_ids(roots: &[RootEntry]) -> Vec<String> {
    roots.iter().map(|r| r.id.clone()).collect()
}

/// At most this many prefixes and groups in a scope (PLANUNG BR3).
pub const MAX_SCOPE_ENTRIES: usize = 32;

/// Most days in `maxDays` of a scope.
pub const MAX_SCOPE_DAYS: u16 = 365;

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
        if k != "prefixes" && k != "groups" && k != "maxDays" {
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
    let mut max_days = None;
    if let Some(d) = m.get("maxDays") {
        match check_int(d, 1, MAX_SCOPE_DAYS.into()) {
            Ok(n) => max_days = Some(n as u16),
            Err(code) => {
                let msg = format!("must be a whole number of days, 1 to {MAX_SCOPE_DAYS}");
                add(&format!("{path}.maxDays"), code, msg);
                ok = false;
            }
        }
    }
    if ok {
        Ok(Some(RootScope {
            prefixes,
            groups,
            max_days,
        }))
    } else {
        Err(())
    }
}

/// Most groups in `invite.groups` (PLANUNG 68, EL3).
pub const MAX_ROOT_GROUPS: usize = 16;

/// Checks the groups of `invite.groups`: 1 to 16 distinct names (8.3).
pub(crate) fn check_root_groups(
    v: Option<&J>,
    path: &str,
    add: &mut AddIssue,
) -> Option<Vec<String>> {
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
    /// Key of the network (4). With `app_key_file` it is empty after `check_node_config`, which reads
    /// no file; `load_node_config` puts it in.
    pub app_key: String,
    /// Path of a file with the `appKey`; `None` = it is in `app_key`.
    pub app_key_file: Option<String>,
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
    /// Metadata level 0 or 1 (5.3), bits 0–1 of the features in the HELLO; default 1.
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
    /// mDNS in the LAN (SPEC 2, PLANUNG VM22): answer and ask; default off.
    pub mdns: MdnsConfig,
    /// The connection manager (PLANUNG VM4, VM9, VM19): sources and kept peers; default all
    /// sources on, no kept peers. `None` (`"connect": false`): it searches nothing and dials
    /// only the application's hints.
    pub connect: Option<ConnectConfig>,
    /// Other nodes by name (11.4), each a peer ID in text form (11.2) or a ticket `alg1…` (2)
    /// whose addresses are hints of every connection to it; `named_peer` returns the peer ID.
    /// Several for a service with several instances (PLANUNG SA5), see `named_call`.
    pub peers: crate::peers::PeerLists,
    /// pkarr relays (SPEC 2); empty = off (default, 13.2).
    pub pkarr: Vec<String>,
    /// The own DHT (SPEC 2.1–2.4, PLANUNG DH1), off by default: finds peers only by their peer ID
    /// and publishes the own addresses, encrypted.
    pub dht: crate::config_dht::DhtConfig,
    /// The public Mainline DHT (SPEC 2.5, PLANUNG DH21), off by default: publishes the own addresses
    /// there, encrypted, and looks for peers there.
    pub mainline: crate::config_mainline::MainlineConfig,
    /// How long the audit log keeps its entries and the whole IP addresses in them (13.3).
    pub log: crate::config_log::LogConfig,
    /// Offer `node.load.get` and `node.load.watch` (12.5, 13.2); default `false`.
    pub load: bool,
    /// Reachability help and hole punching, each on its own (12.2, 12.4, PLANUNG Y1–Y5).
    pub nat: NatConfig,
    /// Ask the router per UPnP-IGD for a forwarding of the own port (12.2, D7); default `false`.
    pub port_mapping: bool,
    /// Relay (12.3): `serve` offers `node.relay.*` to peers with the right; default off.
    pub relay_serve: bool,
    /// With `serve`: also peers without a right may connect for a short time, so that they can
    /// redeem an invitation (PLANUNG RF1–RF8); default off.
    pub relay_guests: bool,
    /// Relays this node holds a reservation at (12.3, PLANUNG U1), as written.
    pub relay_use: Vec<String>,
    /// Port forwarding (12.6), default none: names of TCP targets `host:port` that peers with the
    /// right to `node.forward.open` reach through this node.
    pub forward: BTreeMap<String, String>,
    /// Equipment for `node.load.*` (12.5); `None` = none given.
    pub hw: Option<crate::balance::Hw>,
    /// WebSocket (3.1): allowed browser origins, trusted proxies, TLS when listening.
    pub ws: WsConfig,
    /// HTTP proxy for outgoing connections (3.1): `None` = from the environment,
    /// `Some(None)` = none (`false`), otherwise `http://host:port`.
    pub proxy: Option<Option<String>>,
    /// Invitations (PLANUNG 68, EL4); `None` = off (default, 13.2).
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
        json!({"v": 1, "seed": self.seed, "appKey": self.app_key, "appKeyFile": self.app_key_file, "profile": self.profile,
            "listen": self.listen, "announce": self.announce, "roots": self.roots.iter().map(RootEntry::to_json).collect::<Vec<_>>(), "mode": self.mode,
            "access": self.access, "limits": limits, "metadata": self.metadata,
            "local": match &self.local { None => J::Null, Some(None) => J::Bool(false),
                Some(Some(p)) => J::String(p.clone()) },
            "adminRemote": self.admin_remote, "trustGroupsFrom": self.trust_groups_from, "mdns": {"answer": self.mdns.answer, "ask": self.mdns.ask},
            "connect": self.connect.as_ref().map_or(J::Bool(false), ConnectConfig::to_json), "peers": crate::peers::peers_json(&self.peers), "pkarr": self.pkarr, "dht": self.dht.to_json(), "mainline": self.mainline.to_json(), "log": self.log.to_json(),
            "load": self.load, "nat": {"observe": self.nat.observe, "dialback": self.nat.dialback, "punch": self.nat.punch}, "portMapping": self.port_mapping, "relay": {"serve": self.relay_serve, "guests": self.relay_guests, "use": self.relay_use}, "forward": self.forward,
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
pub(crate) type AddIssue<'a> = dyn FnMut(&str, &'static str, String) + 'a;

/// At most this many addresses in `announce` (as in the record, SPEC 2).
pub const MAX_ANNOUNCE: usize = 16;

/// At most this many relays in `"relay": {"use"}` (PLANUNG U1).
pub const MAX_RELAY_USE: usize = 4;
/// At most this many pkarr relays.
pub const MAX_PKARR_RELAYS: usize = 8;

/// Known keys of `hw` (12.5); others are `unknown` in node.json.
pub(crate) const HW_TOP: [&str; 4] = ["cpu", "ram", "gpu", "net"];
pub(crate) const HW_CPU: [&str; 2] = ["cores", "score"];
pub(crate) const HW_GPU: [&str; 3] = ["vram", "score", "api"];
pub(crate) const HW_NET: [&str; 2] = ["up", "down"];

pub(crate) const TOP_KEYS: [&str; 31] = [
    "v",
    "seed",
    "appKey",
    "appKeyFile",
    "profile",
    "listen",
    "announce",
    "mdns",
    "connect",
    "peers",
    "pkarr",
    "dht",
    "mainline",
    "roots",
    "mode",
    "metadata",
    "local",
    "access",
    "limits",
    "adminRemote",
    "trustGroupsFrom",
    "log",
    "load",
    "nat",
    "portMapping",
    "relay",
    "forward",
    "hw",
    "invite",
    "ws",
    "proxy",
];
