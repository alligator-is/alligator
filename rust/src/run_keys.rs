//! What a running node does with several network keys (SPEC 2.6): whom it closes, when it looks at
//! `renewals.key` and where it meets the servers of the DHT. Part of `run.rs`.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use crate::admin::AdminState;
use crate::dht_node::dht_meet_conn;
use crate::dht_run::DhtRun;
use crate::dht_switch::dht_runs;
use crate::identity::PeerId;
use crate::key_watch::{KeyWatch, KeyWatchOptions, start_key_watch};
use crate::netchange::NetHook;
use crate::node_keys::NodeKeys;
use crate::renewals::{RENEWALS_FILE, is_excluded};
use crate::rpc::{RpcConn, close_rpc};

fn open_conns(admin: &AdminState) -> Vec<RpcConn> {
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

/// A newer `renewals.key` next to node.json (`path`), the time of a switch, excluded peers. `pkarr`
/// publishes the own entry again.
pub(crate) fn watch_keys(
    keys: &NodeKeys,
    admin: &Arc<AdminState>,
    path: &Path,
    pkarr: Option<NetHook>,
    tick: Option<Duration>,
) -> Arc<KeyWatch> {
    let (of, admin) = (keys.clone(), Arc::downgrade(admin));
    start_key_watch(KeyWatchOptions {
        keys: keys.clone(),
        file: path.with_file_name(RENEWALS_FILE),
        changed: Box::new(move || {
            let conns = admin.upgrade().map(|a| open_conns(&a)).unwrap_or_default();
            conns.iter().for_each(|c| close_excluded(&of, c));
        }),
        names: Box::new(move || {
            if let Some(publish) = &pkarr {
                publish();
            }
        }),
        tick,
    })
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
