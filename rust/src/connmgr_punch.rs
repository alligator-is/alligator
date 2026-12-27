//! Hole punching by the connection manager itself (SPEC 12.4, PLANUNG VM7, step 4f.6): when
//! the preferred connection to a peer runs over a relay and this node is its Noise initiator
//! (only A starts, 12.4), the manager punches without the application, if `"nat": {"punch":
//! true}` and `"connect": {"punch": true}` and the other side offers `node.nat.punch`. On
//! success the direct connection is preferred and the relayed one goes away (`$goaway` 4, by
//! the pool). After a failure it waits 30 min, doubled up to 24 h (`punch_wait.rs`); a kept
//! peer then tries again by itself, others at their next relayed connection.
//!
//! Same in TS (`connmgr.ts`) and Go (`connmgr.go`).

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Weak};
use std::time::Duration;

use crate::connmgr::{Manager, report};
use crate::connmgr_keep::manager_kept;
use crate::identity::PeerId;
use crate::pool::{pool_all, pool_peek};
use crate::punch::{PunchCtx, PunchError, hole_punch};
use crate::punch_wait::{
    PUNCH_WAIT_CHANGED, PunchWaits, punch_failed, punch_net_changed, punch_retry_in,
    punch_succeeded,
};
use crate::rpc::{RpcConn, going_away, remote_manifest, rpc_closed, rpc_relayed};

/// Hole punching over a relayed connection: returns the direct connection.
pub type PunchFn = Arc<
    dyn Fn(RpcConn) -> Pin<Box<dyn Future<Output = Result<RpcConn, PunchError>> + Send>>
        + Send
        + Sync,
>;

/// What the manager knows about its own hole punchings (VM7).
#[derive(Default)]
pub(crate) struct AutoPunch {
    /// waiting times after failures
    waits: PunchWaits,
    /// running hole punchings
    running: HashMap<PeerId, tokio::task::AbortHandle>,
    /// kept peers: the next hole punching once the waiting time is over
    timers: HashMap<PeerId, tokio::task::AbortHandle>,
    /// when the network changed last (ms of the clock, NW3)
    changed: Option<u64>,
}

/// Is a hole punching to the peer running?
pub(crate) fn punch_running(a: &AutoPunch, peer: &PeerId) -> bool {
    a.running.contains_key(peer)
}

/// Failed hole punchings to the peer in a row; `None` without any.
pub(crate) fn punch_failures(a: &AutoPunch, peer: &PeerId) -> Option<u32> {
    a.waits.get(peer).map(|w| w.failures)
}

/// Forgets the failed hole punchings to the peer (13.4).
pub(crate) fn punch_forget(a: &mut AutoPunch, peer: &PeerId) {
    punch_succeeded(&mut a.waits, peer);
}

/// The punching of the manager with the node's hole punching (`node_hole_punch`); `None`
/// without `"nat": {"punch": true}` (and a listener) or with `"connect": {"punch": false}`.
/// Holds the context weakly: it holds the node's parts and with them the manager.
pub(crate) fn manager_punch(
    ctx: &Option<Arc<PunchCtx>>,
    c: &crate::config::NodeConfigFile,
) -> Option<PunchFn> {
    let on = c.nat.punch && c.connect.as_ref().is_some_and(|k| k.punch);
    let w: Weak<PunchCtx> = Arc::downgrade(ctx.as_ref().filter(|_| on)?);
    Some(Arc::new(move |relayed: RpcConn| {
        let w = w.clone();
        Box::pin(async move {
            let ctx = w.upgrade().ok_or(PunchError::NotReady)?;
            hole_punch(&ctx, &relayed).await
        })
    }))
}

/// Removes the entry of a running hole punching when it ends, also when it is aborted, and
/// reports the state.
struct Running(Arc<Manager>, PeerId);

impl Drop for Running {
    fn drop(&mut self) {
        self.0.punching.lock().unwrap().running.remove(&self.1);
        report(&self.0, &self.1);
    }
}

/// Hole punching by itself (VM7): the preferred connection runs over a relay, this node is
/// its initiator, punching is on, no hole punching runs to the peer and no waiting time.
/// Needs a Tokio runtime.
pub fn auto_punch(m: &Arc<Manager>, peer: &PeerId) {
    let Some(punch) = m.punch.clone() else {
        return;
    };
    if m.pool.state.lock().unwrap().closed {
        return;
    }
    let Some(best) = pool_peek(&m.pool, peer) else {
        return;
    };
    if !rpc_relayed(&best) || !best.initiator {
        return;
    }
    let now = (m.now)();
    {
        let mut g = m.punching.lock().unwrap();
        if g.running.contains_key(peer) {
            return;
        }
        let left = punch_retry_in(&g.waits, peer, now);
        if !left.is_zero() {
            drop(g);
            // a kept peer tries once the waiting time is over, also after a timer that came
            // early by the clock (CI13)
            if manager_kept(m, peer) {
                punch_later(m, peer, left);
            }
            return;
        }
        let (m2, peer2) = (m.clone(), peer.clone());
        let task = tokio::spawn(async move {
            let _running = Running(m2.clone(), peer2.clone());
            let offered = remote_manifest(&best)
                .await
                .map(|ms| ms.iter().any(|x| x.name == "node.nat.punch"));
            let r = match offered {
                Ok(false) => return, // not offered: no failure
                Ok(true) => punch(best.clone()).await.map(|_| ()),
                Err(_) => Err(PunchError::NotReady),
            };
            if r.is_ok() {
                punch_succeeded(&mut m2.punching.lock().unwrap().waits, &peer2);
                return;
            }
            // the relayed connection went away meanwhile: no failure of the hole punching
            if m2.pool.state.lock().unwrap().closed || rpc_closed(&best) || going_away(&best) {
                return;
            }
            let delay = {
                let mut g = m2.punching.lock().unwrap();
                let changed = g.changed;
                punch_failed(&mut g.waits, &peer2, (m2.now)(), changed)
            };
            // a kept peer that stays relayed tries again by itself once the waiting time is over,
            // any peer after the short one that follows a network change (NW3)
            if delay == PUNCH_WAIT_CHANGED || manager_kept(&m2, &peer2) {
                punch_later(&m2, &peer2, delay);
            }
        });
        g.running.insert(peer.clone(), task.abort_handle());
    }
    report(m, peer);
}

/// The next hole punching of a kept peer after `d` (and 1 ms); replaces an earlier timer.
/// Needs a Tokio runtime.
fn punch_later(m: &Arc<Manager>, peer: &PeerId, d: Duration) {
    if m.pool.state.lock().unwrap().closed {
        return;
    }
    let (w, p) = (Arc::downgrade(m), peer.clone());
    let t = tokio::spawn(async move {
        tokio::time::sleep(d + Duration::from_millis(1)).await;
        if let Some(m) = w.upgrade() {
            {
                let mut g = m.punching.lock().unwrap();
                if g.timers
                    .get(&p)
                    .is_some_and(|t| t.id() == tokio::task::id())
                {
                    g.timers.remove(&p);
                }
            }
            auto_punch(&m, &p);
        }
    });
    let old = m
        .punching
        .lock()
        .unwrap()
        .timers
        .insert(peer.clone(), t.abort_handle());
    if let Some(old) = old {
        old.abort();
    }
}

/// A network change (VM14, `manager_net_changed`): waiting times of hole punching end,
/// relayed connections try again at once. Needs a Tokio runtime.
pub(crate) fn punch_net_renew(m: &Arc<Manager>) {
    {
        let mut g = m.punching.lock().unwrap();
        punch_net_changed(&mut g.waits);
        g.changed = Some((m.now)());
        for (_, t) in g.timers.drain() {
            t.abort();
        }
    }
    let mut peers: Vec<PeerId> = Vec::new();
    for c in pool_all(&m.pool) {
        if let Some(p) = c.peer.as_ref().filter(|_| rpc_relayed(&c))
            && !peers.contains(p)
        {
            peers.push(p.clone());
        }
    }
    for p in &peers {
        auto_punch(m, p);
    }
}

/// Stops the timers and the running hole punchings (closing the node).
pub(crate) fn punch_close(m: &Manager) {
    let (timers, running) = {
        let mut g = m.punching.lock().unwrap();
        (
            g.timers.drain().collect::<Vec<_>>(),
            g.running.values().cloned().collect::<Vec<_>>(),
        )
    };
    for (_, t) in timers {
        t.abort();
    }
    for t in running {
        t.abort();
    }
}
