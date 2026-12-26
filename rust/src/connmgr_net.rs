//! The connection manager after a network change (PLANUNG VM14, step 4f.7): every waiting time
//! ends (VM8, VM7), also the one during which TCP begins (QU4k), kept peers are set up anew at once, also next to an open connection (5.2
//! keeps the newer one), and relayed connections try hole punching again.
//!
//! Same in TS (`connmgr.ts`) and Go (`connmgr_net.go`).

use std::sync::Arc;

use tokio::sync::watch;

use crate::connmgr::{CONNECT_TIMEOUT, ConnectError, Manager, report};
use crate::connmgr_keep::{Kept, keep_tick, manager_kept};
use crate::connmgr_punch::punch_net_renew;
use crate::identity::PeerId;
use crate::pool::{PoolError, dial_state, preferred};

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
/// an open connection next to it. A failure there is no waiting time: the open one stays. When
/// the setup ends, `keep_tick` looks again (the open one may have ended meanwhile).
fn keep_renew(m: &Arc<Manager>, k: &Arc<Kept>) {
    {
        let mut g = k.state.lock().unwrap();
        if let Some(t) = g.retry.take() {
            t.abort();
        }
        g.lost = false;
    }
    let Some(dial) = m.dial.get().cloned() else {
        return;
    };
    let (tx, rx) = watch::channel(None);
    {
        let mut st = m.pool.state.lock().unwrap();
        if st.dialing.contains_key(&k.peer) {
            return;
        }
        let list = st.conns.get(&k.peer).map(Vec::as_slice).unwrap_or(&[]);
        if preferred(&m.pool, list).is_none() {
            drop(st);
            return keep_tick(m, k);
        }
        // like a dial of `node_connect`: others wait for it
        st.dialing.insert(k.peer.clone(), dial_state(rx));
    }
    let guard = Renewing(m.clone(), k.peer.clone());
    let (m, k) = (m.clone(), k.clone());
    tokio::spawn(async move {
        let r = tokio::time::timeout(
            CONNECT_TIMEOUT,
            dial(
                k.peer.clone(),
                k.hints.clone(),
                crate::connmgr::dial_how(&m),
            ),
        )
        .await
        .unwrap_or(Err(ConnectError::Timeout));
        drop(guard);
        let _ = tx.send(Some(r.map(|_| ()).map_err(|e| {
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
