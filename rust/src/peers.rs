//! Other nodes by name: `peers` in `node.json` (SPEC 11.4, PLANUNG PF5), where `alligator
//! allow` enters the services a node may call. Same in TS (`config-check.ts`, `run.ts`) and
//! Go (`peers.go`).

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::Value as J;

use crate::call_node::{NO_NODE, NodeRef};
use crate::config::{AddIssue, keep_hints, keep_peer};
use crate::connmgr::{ConnectOptions, Manager};
use crate::identity::PeerId;
use crate::rpc::{CODE_UNREACHABLE, CallError, call_error};

/// At most this many entries in `peers` (11.4).
pub const MAX_NAMED_PEERS: usize = 64;

/// Names in `peers`: 1 to 64 characters `A–Z a–z 0–9 - _ .`.
pub fn is_peer_name(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// At most this many instances under one name (PLANUNG SA5).
pub const MAX_PEER_INSTANCES: usize = 16;

/// `peers` in node.json by name: the peer IDs or tickets of one node or of several instances.
pub type PeerLists = BTreeMap<String, Vec<String>>;

/// The entries of a name as in node.json: one is a text, several are a list.
pub fn peer_entry(list: &[String]) -> J {
    match list {
        [one] => J::from(one.as_str()),
        _ => J::from(list),
    }
}

/// `peers` as in node.json.
pub(crate) fn peers_json(peers: &PeerLists) -> J {
    let entries = peers.iter().map(|(k, l)| (k.clone(), peer_entry(l)));
    J::Object(entries.collect())
}

/// `peers` (11.4): name → peer ID or ticket, or a list of them for a service with several
/// instances (PLANUNG SA5). Two names may mean the same peer.
pub(crate) fn peers_config(v: Option<&J>, add: &mut AddIssue) -> PeerLists {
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
        } else if let J::Array(list) = x {
            if list.is_empty() || list.len() > MAX_PEER_INSTANCES {
                let text = format!("1 to {MAX_PEER_INSTANCES} instances");
                add(&path, "range", text);
            }
            let (mut seen, mut good) = (HashSet::new(), vec![]);
            for (i, x) in list.iter().enumerate() {
                let at = format!("{path}[{i}]");
                let Some((s, peer)) = peer_config(&at, x, add) else {
                    continue;
                };
                if seen.insert(peer) {
                    good.push(s);
                } else {
                    add(&at, "duplicate", "peer appears twice in the list".into());
                }
            }
            if !good.is_empty() {
                out.insert(name.clone(), good);
            }
        } else if let Some((s, _)) = peer_config(&path, x, add) {
            out.insert(name.clone(), vec![s]);
        }
    }
    if m.len() > MAX_NAMED_PEERS {
        add("peers", "range", format!("at most {MAX_NAMED_PEERS} peers"));
    }
    out
}

/// An entry and its peer ID; `None` after an error.
fn peer_config(path: &str, x: &J, add: &mut AddIssue) -> Option<(String, PeerId)> {
    let J::String(s) = x else {
        add(path, "type", "must be a peer ID or a ticket".into());
        return None;
    };
    let peer = keep_peer(s);
    if peer.is_none() {
        let head: String = s.chars().take(16).collect();
        let text = format!("not a peer ID or ticket (mistyped or incomplete?): {head}…");
        add(path, "format", text);
    }
    Some((s.clone(), peer?))
}

/// The own peer ID is no entry (as in `connect.keep`): the checker alone does not know it.
pub(crate) fn check_own(peers: &PeerLists, own: &PeerId) -> Result<(), String> {
    let is_own = |s: &String| keep_peer(s).as_ref() == Some(own);
    match peers.iter().find(|(_, list)| list.iter().any(is_own)) {
        Some((name, _)) => Err(format!("peers.{name}: the own peer ID (format)")),
        None => Ok(()),
    }
}

/// The peer IDs of `peers` by name.
pub(crate) fn peer_names(peers: &PeerLists) -> BTreeMap<String, Vec<PeerId>> {
    let ids = |l: &Vec<String>| l.iter().filter_map(|s| keep_peer(s)).collect();
    peers
        .iter()
        .map(|(name, l)| (name.clone(), ids(l)))
        .collect()
}

/// Makes the addresses of the tickets in node.json hints of every connection to their peers:
/// first those of kept peers (12.1), then those of other nodes by name (11.4). Once, before the
/// manager is used.
pub(crate) fn manager_tickets(m: &Manager, keep: &[String], peers: &PeerLists) {
    let mut tickets: HashMap<PeerId, Vec<Vec<u8>>> = HashMap::new();
    for s in keep.iter().chain(peers.values().flatten()) {
        if let Some(peer) = keep_peer(s) {
            add_new(tickets.entry(peer).or_default(), &keep_hints(s));
        }
    }
    let _ = m.tickets.set(tickets);
}

/// The given hints and after them those from the tickets in node.json, each once.
pub(crate) fn with_tickets(m: &Manager, peer: &PeerId, hints: &[Vec<u8>]) -> Vec<Vec<u8>> {
    let mut out = hints.to_vec();
    if let Some(more) = m.tickets.get().and_then(|t| t.get(peer)) {
        add_new(&mut out, more);
    }
    out
}

/// Adds the addresses of `more` that `list` does not have.
fn add_new(list: &mut Vec<Vec<u8>>, more: &[Vec<u8>]) {
    for a in more {
        if !list.contains(a) {
            list.push(a.clone());
        }
    }
}

/// `o` with the hints from the tickets in node.json.
pub(crate) fn options_with_tickets(
    m: &Manager,
    peer: &PeerId,
    o: &ConnectOptions,
) -> ConnectOptions {
    ConnectOptions {
        addrs: with_tickets(m, peer, &o.addrs),
        timeout: o.timeout,
    }
}

/// The peer ID of a name under `peers` in node.json (11.4), where `alligator allow` enters the
/// services this node may call; the addresses of a ticket there are hints of every connection
/// to it. If the name stands for several instances, it is the first one; `named_call` spreads the
/// calls over all of them. Fails like `node_call` with `CODE_UNREACHABLE` if the name is missing.
///
/// ```no_run
/// # use alligator::{cbor::Value, connmgr::ConnectOptions, peers::named_peer, rpc::CallError};
/// # use alligator::{NodeRef, run::node_call};
/// # async fn small(n: &NodeRef) -> Result<Value, CallError> {
/// let images = named_peer(n, "images")?;
/// node_call(n, &images, "images.resize", vec![Value::Int(800)], &ConnectOptions::default()).await
/// # }
/// ```
pub fn named_peer(n: &NodeRef, name: &str) -> Result<PeerId, CallError> {
    Ok(named_peers(n, name)?.swap_remove(0))
}

/// The peer IDs of all instances of a name under `peers` in node.json (11.4), in the order there.
/// Fails like [`named_peer`].
pub fn named_peers(n: &NodeRef, name: &str) -> Result<Vec<PeerId>, CallError> {
    let Some(core) = &n.0 else {
        return Err(call_error(CODE_UNREACHABLE, Some(NO_NODE)));
    };
    let peers = core.names.peers.get(name).filter(|l| !l.is_empty());
    peers.cloned().ok_or_else(|| {
        let text =
            format!("no peer {name:?} under \"peers\" in node.json (alligator allow enters it)");
        call_error(CODE_UNREACHABLE, Some(&text))
    })
}
