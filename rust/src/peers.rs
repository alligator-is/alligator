//! Other nodes by name: `peers` in `node.json` (SPEC 11.4, PLANUNG PF5), where `alligator
//! allow` enters the services a node may call. Same in TS (`config-check.ts`, `run.ts`) and
//! Go (`peers.go`).

use std::collections::{BTreeMap, HashMap};

use serde_json::Value as J;

use crate::config::{AddIssue, keep_hints, keep_peer};
use crate::connmgr::{ConnectOptions, Manager};
use crate::identity::PeerId;
use crate::rpc::{CODE_UNREACHABLE, CallError, call_error};
use crate::run::RunningNode;

/// At most this many entries in `peers` (11.4).
pub const MAX_NAMED_PEERS: usize = 64;

/// Names in `peers`: 1 to 64 characters `A–Z a–z 0–9 - _ .`.
pub fn is_peer_name(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// `peers` (11.4): name → peer ID or ticket. Two names may mean the same peer.
pub(crate) fn peers_config(v: Option<&J>, add: &mut AddIssue) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let m = match v {
        None => return out,
        Some(J::Object(m)) => m,
        Some(_) => {
            add("peers", "type", "\"peers\" must be an object".into());
            return out;
        }
    };
    for (name, x) in m {
        let path = format!("peers.{name}");
        if !is_peer_name(name) {
            add(
                &path,
                "format",
                "a name has 1 to 64 characters A–Z a–z 0–9 - _ .".into(),
            );
        } else if let J::String(s) = x {
            if keep_peer(s).is_some() {
                out.insert(name.clone(), s.clone());
            } else {
                let head: String = s.chars().take(16).collect();
                add(
                    &path,
                    "format",
                    format!("not a peer ID or ticket (mistyped or incomplete?): {head}…"),
                );
            }
        } else {
            add(&path, "type", "must be a peer ID or a ticket".into());
        }
    }
    if m.len() > MAX_NAMED_PEERS {
        add("peers", "range", format!("at most {MAX_NAMED_PEERS} peers"));
    }
    out
}

/// The own peer ID is no entry (as in `connect.keep`): the checker alone does not know it.
pub(crate) fn check_own(peers: &BTreeMap<String, String>, own: &PeerId) -> Result<(), String> {
    match peers
        .iter()
        .find(|(_, s)| keep_peer(s).as_ref() == Some(own))
    {
        Some((name, _)) => Err(format!("peers.{name}: the own peer ID (format)")),
        None => Ok(()),
    }
}

/// The peer IDs of `peers` by name; the addresses of their tickets become hints of every
/// connection to them. Once, before the manager is used.
pub(crate) fn name_peers(
    m: &Manager,
    peers: &BTreeMap<String, String>,
) -> BTreeMap<String, PeerId> {
    let mut names = BTreeMap::new();
    let mut hints: HashMap<PeerId, Vec<Vec<u8>>> = HashMap::new();
    for (name, s) in peers {
        let Some(peer) = keep_peer(s) else { continue };
        let known = hints.entry(peer.clone()).or_default();
        for a in keep_hints(s) {
            if !known.contains(&a) {
                known.push(a);
            }
        }
        names.insert(name.clone(), peer);
    }
    let _ = m.named.set(hints);
    names
}

/// The given hints and after them those from `peers` in node.json, each once.
pub(crate) fn with_named(m: &Manager, peer: &PeerId, hints: &[Vec<u8>]) -> Vec<Vec<u8>> {
    let mut out = hints.to_vec();
    for a in m
        .named
        .get()
        .and_then(|n| n.get(peer))
        .into_iter()
        .flatten()
    {
        if !hints.contains(a) {
            out.push(a.clone());
        }
    }
    out
}

/// `o` with the hints from `peers` in node.json.
pub(crate) fn options_with_named(m: &Manager, peer: &PeerId, o: &ConnectOptions) -> ConnectOptions {
    ConnectOptions {
        addrs: with_named(m, peer, &o.addrs),
        timeout: o.timeout,
    }
}

/// The peer ID of a name under `peers` in node.json (11.4), where `alligator allow` enters the
/// services this node may call; the addresses of a ticket there are hints of every connection
/// to it. Fails like `node_call` with `CODE_UNREACHABLE` if the name is missing.
///
/// ```no_run
/// # use alligator::{cbor::Value, connmgr::ConnectOptions, peers::named_peer, rpc::CallError};
/// # use alligator::run::{RunningNode, node_call};
/// # async fn small(n: &RunningNode) -> Result<Value, CallError> {
/// let images = named_peer(n, "images")?;
/// node_call(n, &images, "images.resize", vec![Value::Int(800)], &ConnectOptions::default()).await
/// # }
/// ```
pub fn named_peer(n: &RunningNode, name: &str) -> Result<PeerId, CallError> {
    n.names.get(name).cloned().ok_or_else(|| {
        let text =
            format!("no peer {name:?} under \"peers\" in node.json (alligator allow enters it)");
        call_error(CODE_UNREACHABLE, Some(&text))
    })
}
