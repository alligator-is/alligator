//! The connection manager after a network change (PLANUNG VM14, step 4f.7): every waiting time
//! ends (VM8, VM7), also the one during which TCP begins (QU4k), kept peers are set up anew at once, also
//! next to an open connection (5.2 keeps the newer one), and relayed connections try hole punching again.
//! A connection this node has dialed over QUIC goes on from the new address (QU4j): a `$ping` shows the
//! other side the new way at once, and if it answers, a kept peer needs no new setup.
//!
//! Same in TS (`connmgr.ts`) and Go (`connmgr_net.go`).

use std::sync::Arc;

use tokio::sync::watch;

use crate::connmgr::{CONNECT_TIMEOUT, ConnectError, DialHow, Manager, report};
use crate::connmgr_keep::{Kept, keep_ended, keep_tick, manager_kept};
use crate::connmgr_punch::punch_net_renew;
use crate::hold::hold_end;
use crate::identity::PeerId;
use crate::pool::{PoolError, dial_state, pool_all, preferred};
use crate::quic_punch::goes_on;
use crate::rpc::rpc_closed;

/// The node's network changed (VM14): every waiting time ends (VM8, VM7), kept peers are set
/// up anew at once, also next to an open connection (5.2 keeps the newer one, the open one
/// stays as long as it lives), and relayed connections try hole punching again. Returns the
/// parts reached: `keep`, `punch`; nothing once the node is closed. Needs a Tokio runtime.
pub fn manager_net_changed(m: &Arc<Manager>) -> Vec<String> {
    if m.pool.state.lock().unwrap().closed {
        return Vec::new();
    }
    let mut waited = Vec::new();
    for (peer, b) in m.backoff.lock().unwrap().drain() {
        if let Some(t) = b.timer {
            t.abort();
        }
        waited.push(peer);
    }
    m.tcp_first.lock().unwrap().clear(); // UDP may get through here
    // a peer reported in `backoff` is idle now (kept ones go on below)
    for peer in waited.iter().filter(|p| !manager_kept(m, p)) {
        report(m, peer);
    }
    let kept = m.keep.lock().unwrap().clone();
    for k in &kept {
        keep_renew(m, k);
    }
    for c in pool_all(&m.pool) {
        let peer = c.peer.clone();
        if peer.is_some_and(|p| !manager_kept(m, &p)) {
            tokio::spawn(async move { goes_on(&c).await });
        }
    }
    punch_net_renew(m);
    let mut out = Vec::new();
    if !kept.is_empty() {
        out.push("keep".to_string());
    }
    if m.punch.is_some() {
        out.push("punch".to_string());
    }
    out
}

/// A kept peer after a network change: a new setup at once, without the 1 s after a loss; with
/// an open connection next to it, unless that one goes on. A failure there is no waiting time: the
/// open one stays. When the setup ends, `keep_tick` looks again (the open one may have ended meanwhile).
fn keep_renew(m: &Arc<Manager>, k: &Arc<Kept>) {
    {
        let mut g = k.state.lock().unwrap();
        if let Some(t) = g.retry.take() {
            t.abort();
        }
        // from an address that is gone (NW2): not after 1 s
        if let Some(h) = g.hold.take_if(|h| rpc_closed(&h.conn)) {
            keep_ended(m, k, &mut g, &h.conn);
            hold_end(&h);
        }
        (g.lost, g.refused) = (false, false);
    }
    let Some(dial) = m.dial.get().cloned() else {
        return;
    };
    let (tx, rx) = watch::channel(None);
    let (best, waive) = {
        let mut st = m.pool.state.lock().unwrap();
        if st.dialing.contains_key(&k.peer) {
            return;
        }
        let list = st.conns.get(&k.peer).map(Vec::as_slice).unwrap_or(&[]);
        let Some(best) = preferred(&m.pool, list) else {
            drop(st);
            return keep_tick(m, k);
        };
        // like a dial of `node_connect`: others wait for it
        let d = dial_state(rx);
        let waive = d.waive.subscribe();
        st.dialing.insert(k.peer.clone(), d);
        (best, waive)
    };
    let guard = Renewing(m.clone(), k.peer.clone());
    let (m, k) = (m.clone(), k.clone());
    tokio::spawn(async move {
        let r = if goes_on(&best).await {
            Ok(())
        } else {
            let how = DialHow {
                waive: Some(waive),
                ..crate::connmgr::dial_how(&m)
            };
            let dial = dial(k.peer.clone(), k.hints.clone(), how);
            let r = tokio::time::timeout(CONNECT_TIMEOUT, dial).await;
            r.unwrap_or(Err(ConnectError::Timeout)).map(|_| ())
        };
        drop(guard);
        let _ = tx.send(Some(r.map_err(|e| {
            PoolError::Dial(Arc::new(e) as Arc<dyn std::error::Error + Send + Sync>)
        })));
    });
}

/// Removes the entry of a renewing dial when it ends, also when its task never runs, and
/// reports the state (for a kept peer `keep_tick` with it).
struct Renewing(Arc<Manager>, PeerId);

impl Drop for Renewing {
    fn drop(&mut self) {
        self.0.pool.state.lock().unwrap().dialing.remove(&self.1);
        report(&self.0, &self.1);
    }
}
