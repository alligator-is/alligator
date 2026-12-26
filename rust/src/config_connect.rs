//! `"connect"` in `node.json` (PLANUNG 71, VM4, VM7, VM9, VM19): the sources of the connection
//! manager, hole punching by itself and the kept peers. Same in TS (`config-check.ts`) and Go.

use std::collections::HashSet;

use crate::config::{AddIssue, ConnectConfig};
use crate::identity::{PeerId, parse_peer_id_text};
use crate::ticket::{TICKET_PREFIX, parse_ticket};
use serde_json::Value as J;

/// The parts of `"connect"` (PLANUNG 71).
pub const CONNECT_KEYS: [&str; 5] = ["pkarr", "lookup", "punch", "quic", "keep"];
/// At most this many kept peers (PLANUNG VM9).
pub const MAX_KEEP: usize = 16;

/// The peer ID of an entry of `connect.keep` or `peers`: peer ID in text form or ticket (VM9).
pub fn keep_peer(s: &str) -> Option<PeerId> {
    if s.starts_with(TICKET_PREFIX) {
        parse_ticket(s).ok().map(|t| t.peer_id)
    } else {
        parse_peer_id_text(s).ok()
    }
}

/// The hints of an entry of `connect.keep` or `peers`: the addresses of a ticket, none for a
/// peer ID.
pub fn keep_hints(s: &str) -> Vec<Vec<u8>> {
    if s.starts_with(TICKET_PREFIX) {
        parse_ticket(s).map(|t| t.addrs).unwrap_or_default()
    } else {
        Vec::new()
    }
}

/// `"connect"`: `true`, `false` or an object; missing entries have their default (like
/// `nat`). `false` stays `false` (`None`): the manager searches nothing (VM19).
pub(crate) fn connect_config(v: Option<&J>, add: &mut AddIssue) -> Option<ConnectConfig> {
    let mut on = ConnectConfig {
        pkarr: true,
        lookup: true,
        punch: true,
        quic: true,
        keep: Vec::new(),
    };
    let m = match v {
        None | Some(J::Bool(true)) => return Some(on),
        Some(J::Bool(false)) => return None,
        Some(J::Object(m)) => m,
        Some(_) => {
            add(
                "connect",
                "type",
                "\"connect\" must be true, false or an object".into(),
            );
            return Some(on);
        }
    };
    for (k, x) in m {
        if !CONNECT_KEYS.contains(&k.as_str()) {
            add(
                &format!("connect.{k}"),
                "unknown",
                format!("unknown key \"{k}\""),
            );
        } else if k == "keep" {
            on.keep = keep_list(x, add);
        } else if let J::Bool(b) = x {
            match k.as_str() {
                "pkarr" => on.pkarr = *b,
                "lookup" => on.lookup = *b,
                "quic" => on.quic = *b,
                _ => on.punch = *b,
            }
        } else {
            add(
                &format!("connect.{k}"),
                "type",
                format!("\"connect.{k}\" must be true or false"),
            );
        }
    }
    Some(on)
}

/// `connect.keep`: at most 16, each a peer ID or a ticket, no peer ID twice (VM9).
fn keep_list(x: &J, add: &mut AddIssue) -> Vec<String> {
    let J::Array(list) = x else {
        add(
            "connect.keep",
            "type",
            "\"connect.keep\" must be a list".into(),
        );
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (i, v) in list.iter().enumerate() {
        let path = format!("connect.keep[{i}]");
        let J::String(s) = v else {
            add(&path, "type", "must be a peer ID or a ticket".into());
            continue;
        };
        let Some(peer) = keep_peer(s) else {
            let head: String = s.chars().take(16).collect();
            add(
                &path,
                "format",
                format!("not a peer ID or ticket (mistyped or incomplete?): {head}…"),
            );
            continue;
        };
        if !seen.insert(peer) {
            add(&path, "duplicate", "peer appears twice in the list".into());
            continue;
        }
        out.push(s.clone());
    }
    if list.len() > MAX_KEEP {
        add(
            "connect.keep",
            "range",
            format!("at most {MAX_KEEP} kept peers"),
        );
    }
    out
}
