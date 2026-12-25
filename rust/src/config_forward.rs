//! `"forward"` in `node.json` (SPEC 11.4, 12.6, PLANUNG PW1): names of the TCP targets that peers
//! with the right reach through this node. Same rules as js/src/config-check.ts and
//! go/config_forward.go.

use crate::config::AddIssue;
use crate::config_values::is_forward_target;
use crate::peers::is_peer_name;
use serde_json::Value as J;
use std::collections::BTreeMap;

/// At most this many targets in `forward` (12.6).
pub const MAX_FORWARD_TARGETS: usize = 32;

/// Reads `"forward"`: name → `host:port`. Two names may mean the same target.
pub(crate) fn forward_config(v: Option<&J>, add: &mut AddIssue) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let m = match v {
        None => return out,
        Some(J::Object(m)) => m,
        Some(_) => {
            add("forward", "type", "\"forward\" must be an object".into());
            return out;
        }
    };
    for (name, x) in m {
        let path = format!("forward.{name}");
        if !is_peer_name(name) {
            let m = "a name has 1 to 64 characters A–Z a–z 0–9 - _ .";
            add(&path, "format", m.into());
            continue;
        }
        match x {
            J::String(s) if is_forward_target(s) => {
                out.insert(name.clone(), s.clone());
            }
            J::String(_) => {
                let m = "not a target: host:port with a DNS name, an IPv4 address or [IPv6]";
                add(&path, "format", m.into());
            }
            _ => add(&path, "type", "must be a target host:port".into()),
        }
    }
    if m.len() > MAX_FORWARD_TARGETS {
        let m = format!("at most {MAX_FORWARD_TARGETS} targets");
        add("forward", "range", m);
    }
    out
}
