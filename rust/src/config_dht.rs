//! `"dht"` in `node.json` (SPEC 11.4, PLANUNG DH1): the settings of the own DHT and its start
//! contacts, read and checked. `dht_node` starts the DHT with them; `bootstrap` and `paths` wait for
//! the search (4d.4, 4d.5). Same rules as `go/config_dht.go` and `js/src/config-dht.ts`.

use crate::config::AddIssue;
use crate::config_values::check_int;
use crate::identity::PeerId;
use crate::multiaddr::{
    MA_ALG_DHT, MA_DNS, MA_DNS4, MA_DNS6, MA_IP4, MA_IP6, MA_UDP, MultiaddrError,
    multiaddr_components, parse_multiaddr,
};
use serde_json::{Map, Value as J, json};
use std::net::{Ipv4Addr, Ipv6Addr};

/// The parts of `"dht"`.
pub const DHT_KEYS: [&str; 7] = [
    "mode",
    "port",
    "bootstrap",
    "scope",
    "verify",
    "paths",
    "perSubnet",
];
/// Values of `dht.mode` (PLANUNG DH2).
pub const DHT_MODES: [&str; 3] = ["auto", "server", "client"];
/// Values of `dht.scope` (PLANUNG DH11).
pub const DHT_SCOPES: [&str; 2] = ["public", "lan"];
/// At most this many start contacts (PLANUNG DH17).
pub const MAX_DHT_BOOTSTRAP: usize = 16;
/// At most this many separate paths of a search (PLANUNG DH14).
pub const MAX_DHT_PATHS: i64 = 4;
/// The size of a bucket; more contacts per subnet would limit nothing.
pub const MAX_DHT_PER_SUBNET: i64 = 20;

/// The checked form of `"dht"` in `node.json`, where it is `false` (default), `true` (all
/// defaults) or an object without `on`; missing entries have their default.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DhtConfig {
    pub on: bool,
    /// `auto` (server while reachable from outside), `server` or `client` (DH2).
    pub mode: String,
    /// UDP port of a server; `None` = the number of the first TCP address in `listen` (DH3).
    pub port: Option<u16>,
    /// Start contacts, multiaddr text (`dht_bootstrap_target`, DH17).
    pub bootstrap: Vec<String>,
    /// `public`, or `lan` for networks that are private as a whole (DH11).
    pub scope: String,
    /// Take only contacts that have shown a token (DH14).
    pub verify: bool,
    /// Separate paths of every search, 1 to 4 (DH14).
    pub paths: u8,
    /// Contacts per /24 or /48 and bucket; 0 = no limit (DH12).
    pub per_subnet: u8,
}

impl Default for DhtConfig {
    fn default() -> Self {
        DhtConfig {
            on: false,
            mode: "auto".into(),
            port: None,
            bootstrap: Vec::new(),
            scope: "public".into(),
            verify: false,
            paths: 1,
            per_subnet: 2,
        }
    }
}

impl DhtConfig {
    /// As JSON, as in `vectors/config.json`.
    pub fn to_json(&self) -> J {
        json!({"on": self.on, "mode": self.mode, "port": self.port, "bootstrap": self.bootstrap,
            "scope": self.scope, "verify": self.verify, "paths": self.paths, "perSubnet": self.per_subnet})
    }
}

/// A start contact of the DHT, where its first packet goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DhtBootstrap {
    /// `udp`, or `udp4` and `udp6` for `dns4` and `dns6`, which resolve one family only.
    pub network: &'static str,
    /// Name or IP, IPv6 without brackets.
    pub host: String,
    pub port: u16,
    /// Without it the first signed answer from there counts.
    pub peer_id: Option<PeerId>,
}

/// Reads `/<ip4|ip6|dns|dns4|dns6>/<host>/udp/<port>[/alg-dht/<peer-id>]` with a port from 1; an
/// error for any other multiaddr.
pub fn dht_bootstrap_target(b: &[u8]) -> Result<DhtBootstrap, MultiaddrError> {
    let bad = || MultiaddrError("not a start contact of the DHT".into());
    let cs = multiaddr_components(b)?;
    let (host, udp, peer) = match cs.as_slice() {
        [h, u] => (h, u, None),
        [h, u, p] if p.code == MA_ALG_DHT => (h, u, Some(PeerId(p.value.to_vec()))),
        _ => return Err(bad()),
    };
    let port = match (udp.code, udp.value) {
        (MA_UDP, [a, b]) => u16::from_be_bytes([*a, *b]),
        _ => 0,
    };
    if port == 0 {
        return Err(bad());
    }
    let name = || String::from_utf8_lossy(host.value).into_owned();
    let (network, host) = match host.code {
        MA_IP4 => {
            let a: [u8; 4] = host.value.try_into().map_err(|_| bad())?;
            ("udp", Ipv4Addr::from(a).to_string())
        }
        MA_IP6 => {
            let a: [u8; 16] = host.value.try_into().map_err(|_| bad())?;
            ("udp", Ipv6Addr::from(a).to_string())
        }
        MA_DNS => ("udp", name()),
        MA_DNS4 => ("udp4", name()),
        MA_DNS6 => ("udp6", name()),
        _ => return Err(bad()),
    };
    Ok(DhtBootstrap {
        network,
        host,
        port,
        peer_id: peer,
    })
}

/// Reads `"dht"`: `false`, `true` or an object (DH1).
pub(crate) fn dht_config(v: Option<&J>, add: &mut AddIssue) -> DhtConfig {
    let mut c = DhtConfig::default();
    let m = match v {
        None => return c,
        Some(J::Bool(b)) => {
            c.on = *b;
            return c;
        }
        Some(J::Object(m)) => m,
        Some(_) => {
            let text = "\"dht\" must be true, false or an object";
            add("dht", "type", text.into());
            return c;
        }
    };
    c.on = true;
    for k in m.keys().filter(|k| !DHT_KEYS.contains(&k.as_str())) {
        add(
            &format!("dht.{k}"),
            "unknown",
            format!("unknown key \"{k}\""),
        );
    }
    choice(m, "mode", &DHT_MODES, &mut c.mode, add);
    choice(m, "scope", &DHT_SCOPES, &mut c.scope, add);
    if let Some(n) = integer(m, "paths", 1, MAX_DHT_PATHS, add) {
        c.paths = n as u8;
    }
    if let Some(n) = integer(m, "perSubnet", 0, MAX_DHT_PER_SUBNET, add) {
        c.per_subnet = n as u8;
    }
    if m.get("port") != Some(&J::Null) {
        // null: the port of the first TCP address
        c.port = integer(m, "port", 1, 65_535, add).map(|n| n as u16);
    }
    match m.get("verify") {
        None => {}
        Some(J::Bool(b)) => c.verify = *b,
        Some(_) => add(
            "dht.verify",
            "type",
            "\"dht.verify\" must be true or false".into(),
        ),
    }
    if let Some(x) = m.get("bootstrap") {
        c.bootstrap = bootstrap_list(x, add);
    }
    c
}

fn choice(m: &Map<String, J>, key: &str, allowed: &[&str], into: &mut String, add: &mut AddIssue) {
    let path = format!("dht.{key}");
    match m.get(key) {
        None => {}
        Some(J::String(s)) if allowed.contains(&s.as_str()) => *into = s.clone(),
        Some(J::String(_)) => add(
            &path,
            "format",
            format!("\"{path}\" must be one of {}", allowed.join(", ")),
        ),
        Some(_) => add(&path, "type", format!("\"{path}\" must be a string")),
    }
}

fn integer(m: &Map<String, J>, key: &str, min: i64, max: i64, add: &mut AddIssue) -> Option<i64> {
    match check_int(m.get(key)?, min, max) {
        Ok(n) => Some(n),
        Err(code) => {
            let path = format!("dht.{key}");
            let text = format!("\"{path}\" must be an integer from {min} to {max}");
            add(&path, code, text);
            None
        }
    }
}

fn bootstrap_list(x: &J, add: &mut AddIssue) -> Vec<String> {
    let mut out = Vec::new();
    let J::Array(list) = x else {
        let text = "\"dht.bootstrap\" must be a list";
        add("dht.bootstrap", "type", text.into());
        return out;
    };
    let mut seen: Vec<Vec<u8>> = Vec::new();
    for (i, v) in list.iter().enumerate() {
        let path = format!("dht.bootstrap[{i}]");
        let J::String(s) = v else {
            add(&path, "type", "entry must be a string".into());
            continue;
        };
        let addr = parse_multiaddr(s).and_then(|b| dht_bootstrap_target(&b).map(|_| b));
        let Ok(b) = addr else {
            add(
                &path,
                "format",
                format!(
                    "not a start contact: {s} (/ip4/<ip>/udp/<port>, optionally /alg-dht/<peer-id>)"
                ),
            );
            continue;
        };
        if seen.contains(&b) {
            add(
                &path,
                "duplicate",
                "address appears twice in the list".into(),
            );
            continue;
        }
        seen.push(b);
        out.push(s.clone());
    }
    if list.len() > MAX_DHT_BOOTSTRAP {
        let text = format!("at most {MAX_DHT_BOOTSTRAP} start contacts");
        add("dht.bootstrap", "range", text);
    }
    out
}
