//! `"mainline"` in `node.json` (SPEC 2.5, 11.4, PLANUNG DH21): whether the node uses the public
//! Mainline DHT, and the first nodes it asks there. `mainline_node` starts it with them. Same
//! rules as `go/config_mainline.go` and `js/src/config-mainline.ts`.

use crate::config::AddIssue;
use crate::config_values::{check_int, is_host_port};
use serde_json::{Value as J, json};

/// Start contacts without `bootstrap`: public ones, run by others.
pub const MAINLINE_BOOTSTRAP: [&str; 3] = [
    "router.bittorrent.com:6881",
    "dht.transmissionbt.com:6881",
    "dht.libtorrent.org:25401",
];
/// At most this many start contacts.
pub const MAX_MAINLINE_BOOTSTRAP: usize = 8;
/// Fewer characters of `appKey` can be guessed (PLANUNG AK8).
pub const APP_KEY_MIN: usize = 20;

/// Is `appKey` short enough to guess? Then the key in Mainline hides the node only from those who
/// do not know its peer ID (DQ11). A long one that is public, e.g. in an app, is no better.
pub fn is_weak_app_key(app_key: &str) -> bool {
    app_key.chars().count() < APP_KEY_MIN
}

/// The checked form of `"mainline"` in `node.json`, where it is `false` (default), `true` (all
/// defaults) or an object without `on`; missing entries have their default.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MainlineConfig {
    pub on: bool,
    /// Start contacts, `host:port` with a DNS name or an IPv4 address.
    pub bootstrap: Vec<String>,
    /// UDP port of the node; `None` = any.
    pub port: Option<u16>,
}

impl Default for MainlineConfig {
    fn default() -> Self {
        MainlineConfig {
            on: false,
            bootstrap: MAINLINE_BOOTSTRAP.map(String::from).to_vec(),
            port: None,
        }
    }
}

impl MainlineConfig {
    /// As JSON, as in `vectors/config.json`.
    pub fn to_json(&self) -> J {
        json!({"on": self.on, "bootstrap": self.bootstrap, "port": self.port})
    }
}

/// Reads `"mainline"`: `false`, `true` or an object (DH21).
pub(crate) fn mainline_config(v: Option<&J>, add: &mut AddIssue) -> MainlineConfig {
    let mut c = MainlineConfig::default();
    let m = match v {
        None => return c,
        Some(J::Bool(b)) => {
            c.on = *b;
            return c;
        }
        Some(J::Object(m)) => m,
        Some(_) => {
            let text = "\"mainline\" must be true, false or an object";
            add("mainline", "type", text.into());
            return c;
        }
    };
    c.on = true;
    for k in m.keys().filter(|k| *k != "bootstrap" && *k != "port") {
        let text = format!("unknown key \"{k}\"");
        add(&format!("mainline.{k}"), "unknown", text);
    }
    match m.get("port") {
        None | Some(J::Null) => {}
        Some(x) => match check_int(x, 1, 65_535) {
            Ok(n) => c.port = Some(n as u16),
            Err(code) => {
                let text = "\"mainline.port\" must be null or an integer from 1 to 65535";
                add("mainline.port", code, text.into());
            }
        },
    }
    if let Some(x) = m.get("bootstrap") {
        c.bootstrap = bootstrap_list(x, add);
    }
    c
}

fn bootstrap_list(x: &J, add: &mut AddIssue) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let J::Array(list) = x else {
        let text = "\"mainline.bootstrap\" must be a list";
        add("mainline.bootstrap", "type", text.into());
        return out;
    };
    for (i, v) in list.iter().enumerate() {
        let path = format!("mainline.bootstrap[{i}]");
        match v {
            J::String(s) if !is_host_port(s) => {
                let text = "entry must be <host>:<port> with a DNS name or an IPv4 address";
                add(&path, "format", text.into());
            }
            J::String(s) if out.contains(s) => {
                add(&path, "duplicate", "start contact twice".into());
            }
            J::String(s) => out.push(s.clone()),
            _ => add(&path, "type", "entry must be a string".into()),
        }
    }
    if list.len() > MAX_MAINLINE_BOOTSTRAP {
        let text = format!("at most {MAX_MAINLINE_BOOTSTRAP} start contacts");
        add("mainline.bootstrap", "range", text);
    }
    out
}
