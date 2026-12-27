//! What a running node does with several network keys (SPEC 2.6): whom it closes, when it looks at
//! `renewals.key`, how renewals go from node to node, and where it meets the servers of the DHT.
//! Part of `run.rs`.

use std::path::Path;
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use crate::admin::AdminState;
use crate::authorizer::CallOf;
use crate::cbor::Value;
use crate::config::{NodeConfigFile, keep_peer};
use crate::dht_node::dht_meet_conn;
use crate::dht_run::DhtRun;
use crate::dht_switch::dht_runs;
use crate::forward::FORWARD_OPEN;
use crate::identity::PeerId;
use crate::invites::{InviteShared, invite_shared, refresh_known_peers};
use crate::key_renew::{
    ADMIN_KEY_IDS, KeyRenew, admin_key_methods, create_key_renew, device_lost, key_duty,
};
use crate::key_share::{
    KEY_SYNC_ID, KeyShare, create_key_share, key_sync_method, share_keys, start_sync,
};
use crate::key_trust::{KeyTrust, firm_ids, note_role, own_root_of};
use crate::key_watch::{KeyWatch, KeyWatchOptions, keys_changed, start_key_watch};
use crate::manifest::KIND_DUPLEX;
use crate::multiaddr::{parse_multiaddr, relay_base};
use crate::netchange::NetHook;
use crate::node::{KeyHooks, NodeSetup};
use crate::node_keys::NodeKeys;
use crate::renewals::{RENEWALS_FILE, is_excluded};
use crate::rpc::{RpcConn, Service, ServiceMethod, close_rpc};
use crate::rpc_service::handler_kind;

pub(crate) fn open_conns(admin: &AdminState) -> Vec<RpcConn> {
    let conns = admin.conns.lock().unwrap();
    conns.conns.iter().map(|r| r.conn.clone()).collect()
}

/// Closes the connection if its peer is excluded. Asked again for a new one once `admin` knows it:
/// the node may have learned of it during the handshake.
pub(crate) fn close_excluded(keys: &NodeKeys, conn: &RpcConn) {
    let out = |peer: &PeerId| is_excluded(&keys.ring.lock().unwrap(), &peer.0);
    if conn.peer.as_ref().is_some_and(out) {
        close_rpc(conn);
    }
}

/// [`close_excluded`] for all open connections. Who came here with somebody excluded now is a
/// stranger again.
fn close_all(x: &InviteShared, admin: &Weak<AdminState>) {
    refresh_known_peers(x);
    let conns = conns_of(admin);
    conns.iter().for_each(|c| close_excluded(&x.keys, c));
}

fn conns_of(admin: &Weak<AdminState>) -> Vec<RpcConn> {
    admin.upgrade().map(|a| open_conns(&a)).unwrap_or_default()
}

/// Renewals of the network key go from node to node, and this node makes them itself (2.6).
pub(crate) struct KeyRun {
    pub share: Arc<KeyShare>,
    renew: Arc<KeyRenew>,
    /// writes them down, once it runs
    watch: Arc<OnceLock<Weak<KeyWatch>>>,
}

/// `part`: see `RunOptions::key_renew_part`.
pub(crate) fn run_keys(
    setup: &Arc<NodeSetup>,
    admin: &Arc<AdminState>,
    c: &NodeConfigFile,
    part: Option<f64>,
) -> Result<KeyRun, String> {
    note_role(setup).map_err(|e| format!("renewals.todo: {e}"))?;
    let kept = c.connect.iter().flat_map(|k| &k.keep);
    let peers = kept
        .chain(c.peers.values().flatten())
        .filter_map(|s| keep_peer(s));
    let relay = |s: &String| relay_base(&parse_multiaddr(s).ok()?).map(|(_, p)| p);
    let named = peers.chain(c.relay_use.iter().filter_map(relay));
    let trust = Arc::new(KeyTrust {
        setup: setup.clone(),
        own_root: own_root_of(setup),
        named: named.map(|p| p.0).collect(),
        calls: OnceLock::new(),
    });
    let watch: Arc<OnceLock<Weak<KeyWatch>>> = Arc::default();
    // weak: the connections hold the service with its methods, and those this
    let admin = Arc::downgrade(admin);
    let (w, a) = (watch.clone(), admin.clone());
    let shared = Arc::new(invite_shared(setup));
    // until the watch looks for the first time, it only closes: then it compares ring and file
    let written = move || match w.get().and_then(Weak::upgrade) {
        Some(w) => keys_changed(&w),
        None => close_all(&shared, &a),
    };
    let share = create_key_share(
        trust.clone(),
        Box::new(move || conns_of(&admin)),
        Box::new(written.clone()),
    );
    let s = share.clone();
    let changed = move || {
        written();
        share_keys(&s, None);
    };
    let renew = create_key_renew(trust, Box::new(changed), part);
    let (r, s) = (Arc::downgrade(&renew), Arc::downgrade(&share));
    let _ = setup.key_hooks.set(KeyHooks {
        lost: Box::new(move |peer, reported| {
            let renew = r.upgrade();
            renew.map_or(Ok(false), |r| device_lost(&r, peer, reported))
        }),
        accepted: Box::new(move |conn| {
            if let Some(s) = s.upgrade() {
                start_sync(&s, conn);
            }
        }),
    });
    Ok(KeyRun {
        share,
        renew,
        watch,
    })
}

/// `node.key.sync` and the two methods of the admin API.
pub(crate) fn key_methods(r: &KeyRun) -> Vec<ServiceMethod> {
    let mut methods = admin_key_methods(&r.renew, &ADMIN_KEY_IDS);
    methods.push(key_sync_method(&r.share, KEY_SYNC_ID));
    methods
}

/// Tells the handover which calls a token may be for: the methods of `service` and the targets of
/// the port forwarding.
pub(crate) fn set_key_calls(r: &KeyRun, service: &Service, c: &NodeConfigFile) {
    let call = |method: &str, kind: u8, args| CallOf {
        method: method.into(),
        kind: kind.into(),
        args,
    };
    let methods = service.handlers.values();
    let methods = methods.map(|(name, h)| call(name, handler_kind(h), vec![]));
    let targets = c.forward.keys().map(|t| Value::Text(t.clone()));
    let targets = targets.map(|t| call(FORWARD_OPEN, KIND_DUPLEX, vec![t]));
    let _ = r.share.trust.calls.set(methods.chain(targets).collect());
}

/// A newer `renewals.key` next to node.json (`path`), the time of a switch, excluded peers, and
/// whether this node has to renew the key itself. `pkarr` publishes the own entry again.
pub(crate) fn watch_keys(
    r: &KeyRun,
    admin: &Arc<AdminState>,
    path: &Path,
    pkarr: Option<NetHook>,
    tick: Option<Duration>,
) -> Arc<KeyWatch> {
    let setup = &r.share.trust.setup;
    let held = admin.held.get().cloned();
    let (shared, admin) = (invite_shared(setup), Arc::downgrade(admin));
    let (share, renew) = (r.share.clone(), r.renew.clone());
    let trust = r.share.trust.clone();
    let watch = start_key_watch(KeyWatchOptions {
        keys: setup.keys.clone(),
        file: path.with_file_name(RENEWALS_FILE),
        changed: Box::new(move || close_all(&shared, &admin)),
        read: Some(Box::new(move || share_keys(&share, None))),
        firm: Some(Box::new(move || firm_ids(&trust))),
        // after an error, e.g. a file that is locked at this moment, the next look tries again
        duty: Some(Box::new(move || {
            if let Some(held) = &held {
                crate::held_watch::held_watch_tick(held);
            }
            drop(key_duty(&renew));
        })),
        names: Box::new(move || {
            if let Some(publish) = &pkarr {
                publish();
            }
        }),
        tick,
    });
    let _ = r.watch.set(Arc::downgrade(&watch));
    watch
}

/// A server of the DHT among the connected peers is a start contact (2.4), under every key, once the
/// own one runs.
pub(crate) fn meet(admin: &AdminState, conn: &RpcConn) {
    for r in admin.dht.get().iter().flat_map(|d| dht_runs(d)) {
        tokio::spawn(dht_meet_conn(r, conn.clone()));
    }
}

/// The DHT under one key meets all connected peers.
pub(crate) fn meet_all(admin: &AdminState, r: &Arc<DhtRun>) {
    for conn in open_conns(admin) {
        tokio::spawn(dht_meet_conn(r.clone(), conn));
    }
}
