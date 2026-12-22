//! Connections per peer ID (phase 2, step 2.6; SPEC 5.2 and 9.2).
//!
//! A pool holds all connections of a node, own and accepted ones. Per peer exactly
//! one counts as preferred: a direct one before one over a relay (PLANUNG VM6b), then the
//! one whose initiator has the bytewise smaller peer ID (SPEC 5.2). Both sides compute this the same way without coordinating.
//! Connections over the local transport (11.1) stand outside this rule: they are never drained
//! and preferred only when there is no other (PLANUNG 4f.3, finding of 4c.8). New calls
//! go over the preferred one; every other one is drained (`drain_rpc`) and closes as soon
//! as it has no open calls left. Concurrent `pool_get` to the same peer dial
//! only once.
//!
//! ```ignore
//! let pool = new_pool(self_id, dial_fn(move |peer| dial(peer)), None);
//! serve_node(…, NodeConfig { on_conn: Some(Arc::new(move |c| pool_add(&p, c))), … });
//! let conn = pool_get(&pool, &peer).await?;
//! ```

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::watch;

use crate::identity::PeerId;
use crate::rpc::{
    DEFAULT_DRAIN_GRACE, GOAWAY_DIRECT, GOAWAY_DUPLICATE, RpcConn, close_rpc, goaway_rpc,
    remote_addr, rpc_closed, rpc_done, rpc_draining, rpc_relayed,
};

/// Errors of the pool; `Dial` is the error of the dial function, the same for all waiters.
#[derive(Clone, Debug)]
pub enum PoolError {
    Closed,
    Dial(Arc<dyn std::error::Error + Send + Sync>),
    /// dialed, but the connection was already closed again
    NoConn,
}

impl std::fmt::Display for PoolError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PoolError::Closed => write!(f, "pool closed"),
            PoolError::Dial(e) => write!(f, "{e}"),
            PoolError::NoConn => write!(f, "no connection to the peer"),
        }
    }
}

impl std::error::Error for PoolError {}

/// Result of a [`DialFn`]: the new connection or why it failed.
pub type DialFuture = Pin<Box<dyn Future<Output = Result<RpcConn, PoolError>> + Send>>;
/// Establishes a connection to the peer (handshake and `serve_rpc`).
pub type DialFn = Arc<dyn Fn(PeerId) -> DialFuture + Send + Sync>;

/// Turns an async function into a `DialFn`.
pub fn dial_fn<F, Fut, E>(f: F) -> DialFn
where
    F: Fn(PeerId) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<RpcConn, E>> + Send + 'static,
    E: std::error::Error + Send + Sync + 'static,
{
    Arc::new(move |peer| {
        let fut = f(peer);
        Box::pin(async move { fut.await.map_err(|e| PoolError::Dial(Arc::new(e))) })
    })
}

pub(crate) type DialState = watch::Receiver<Option<Result<(), PoolError>>>;

pub(crate) struct PoolState {
    /// in the order they were added
    pub(crate) conns: HashMap<PeerId, Vec<RpcConn>>,
    /// dials in progress, so that concurrent requests dial only once
    pub(crate) dialing: HashMap<PeerId, DialState>,
    pub(crate) closed: bool,
}

/// Contents of a [`Pool`]: own peer ID, how to dial, grace period for draining and the
/// connections per peer.
pub struct PoolInner {
    pub self_id: PeerId,
    dial: Mutex<DialFn>,
    drain_grace: Duration,
    pub(crate) state: Mutex<PoolState>,
}

/// A pool, cheap to clone.
pub type Pool = Arc<PoolInner>;

/// Creates an empty pool. `drain_grace = None`: `DEFAULT_DRAIN_GRACE`.
pub fn new_pool(self_id: PeerId, dial: DialFn, drain_grace: Option<Duration>) -> Pool {
    Arc::new(PoolInner {
        self_id,
        dial: Mutex::new(dial),
        drain_grace: drain_grace.unwrap_or(DEFAULT_DRAIN_GRACE),
        state: Mutex::new(PoolState {
            conns: HashMap::new(),
            dialing: HashMap::new(),
            closed: false,
        }),
    })
}

/// Replaces the dial function.
pub fn pool_set_dial(p: &Pool, dial: DialFn) {
    *p.dial.lock().unwrap() = dial;
}

/// Did the smaller peer ID dial this connection? (bytewise, SPEC 5.2)
fn smaller_initiated(p: &Pool, c: &RpcConn) -> bool {
    let peer = c.peer.as_ref().expect("connection without peer ID");
    if c.initiator {
        p.self_id.0 < peer.0
    } else {
        peer.0 < p.self_id.0
    }
}

/// Does the connection run over the local transport (named pipe, Unix socket; 11.1)? Such a
/// one is an admin channel of the same machine, e.g. of the app next to a network
/// connection of the same identity.
pub fn local_conn(c: &RpcConn) -> bool {
    !rpc_relayed(c) && remote_addr(c).is_none()
}

/// The preferred one among the open, non-draining connections: a network one before one
/// over the local transport, a direct one before one over a relay (VM6b), then per SPEC 5.2;
/// if there are several with the same initiator (reconnect), the newest.
pub(crate) fn preferred(p: &Pool, list: &[RpcConn]) -> Option<RpcConn> {
    let open: Vec<&RpcConn> = list
        .iter()
        .filter(|c| !rpc_closed(c) && !rpc_draining(c))
        .collect();
    let net: Vec<&RpcConn> = open.iter().copied().filter(|c| !local_conn(c)).collect();
    preferred_of(p, if net.is_empty() { &open } else { &net })
}

fn preferred_of(p: &Pool, list: &[&RpcConn]) -> Option<RpcConn> {
    let mut best: Option<&RpcConn> = None;
    for &c in list {
        if let Some(b) = best
            && rpc_relayed(c) != rpc_relayed(b)
        {
            if !rpc_relayed(c) {
                best = Some(c);
            }
            continue;
        }
        if best.is_none_or(|b| smaller_initiated(p, c) || !smaller_initiated(p, b)) {
            best = Some(c);
        }
    }
    best.cloned()
}

/// Applies SPEC 5.2: everything except the preferred one is drained.
fn settle(p: &Pool, st: &mut PoolState, key: &PeerId) {
    let list: Vec<RpcConn> = st
        .conns
        .get(key)
        .into_iter()
        .flatten()
        .filter(|c| !rpc_closed(c))
        .cloned()
        .collect();
    if list.is_empty() {
        st.conns.remove(key);
        return;
    }
    // only network connections compete; local ones stay (finding of 4c.8)
    let net: Vec<&RpcConn> = list
        .iter()
        .filter(|c| !local_conn(c) && !rpc_draining(c))
        .collect();
    if let Some(best) = preferred_of(p, &net) {
        for c in net {
            if Arc::ptr_eq(c, &best) {
                continue;
            }
            // over a relay against a direct one: reason 4 (VM11), otherwise 2
            let reason = if rpc_relayed(c) && !rpc_relayed(&best) {
                GOAWAY_DIRECT
            } else {
                GOAWAY_DUPLICATE
            };
            goaway_rpc(c, reason, p.drain_grace, None);
        }
    }
    st.conns.insert(key.clone(), list);
}

/// Adds a connection (own or accepted). Needs a Tokio runtime.
pub fn pool_add(p: &Pool, c: RpcConn) {
    let key = c.peer.clone().expect("connection without peer ID");
    {
        let mut st = p.state.lock().unwrap();
        if st.closed {
            drop(st);
            close_rpc(&c);
            return;
        }
        st.conns.entry(key.clone()).or_default().push(c.clone());
        settle(p, &mut st, &key);
    }
    let p = p.clone();
    tokio::spawn(async move {
        rpc_done(&c).await;
        let mut st = p.state.lock().unwrap();
        settle(&p, &mut st, &key);
    });
}

/// The preferred open connection to the peer, without dialing.
pub fn pool_peek(p: &Pool, peer: &PeerId) -> Option<RpcConn> {
    let st = p.state.lock().unwrap();
    preferred(p, st.conns.get(peer).map(Vec::as_slice).unwrap_or(&[]))
}

/// The preferred open connection to the peer or a new one. Concurrent calls to the
/// same peer dial only once.
pub async fn pool_get(p: &Pool, peer: &PeerId) -> Result<RpcConn, PoolError> {
    loop {
        let (mut rx, dial_here) = {
            let mut st = p.state.lock().unwrap();
            if st.closed {
                return Err(PoolError::Closed);
            }
            if let Some(c) = preferred(p, st.conns.get(peer).map(Vec::as_slice).unwrap_or(&[])) {
                return Ok(c);
            }
            match st.dialing.get(peer) {
                Some(rx) => (rx.clone(), None),
                None => {
                    let (tx, rx) = watch::channel(None);
                    st.dialing.insert(peer.clone(), rx.clone());
                    (rx, Some(tx))
                }
            }
        };
        if let Some(tx) = dial_here {
            let dial = p.dial.lock().unwrap().clone();
            let res = dial(peer.clone()).await.map(|c| pool_add(p, c));
            p.state.lock().unwrap().dialing.remove(peer);
            let _ = tx.send(Some(res));
        }
        let waited = rx
            .wait_for(Option::is_some)
            .await
            .map(|r| r.clone().unwrap());
        let res = match waited {
            Ok(r) => r,
            Err(_) => {
                // Whoever dialed was cancelled (future dropped): remove the entry
                // and try again.
                let mut st = p.state.lock().unwrap();
                if st.dialing.get(peer).is_some_and(|d| d.same_channel(&rx)) {
                    st.dialing.remove(peer);
                }
                continue;
            }
        };
        res?;
        // next round returns the preferred one (possibly one accepted in the meantime)
        if pool_peek(p, peer).is_none() {
            return Err(PoolError::NoConn);
        }
    }
}

/// All open connections to the peer (for tests and tools).
pub fn pool_conns(p: &Pool, peer: &PeerId) -> Vec<RpcConn> {
    let st = p.state.lock().unwrap();
    st.conns
        .get(peer)
        .into_iter()
        .flatten()
        .filter(|c| !rpc_closed(c))
        .cloned()
        .collect()
}

/// All open connections of the pool.
pub fn pool_all(p: &Pool) -> Vec<RpcConn> {
    let st = p.state.lock().unwrap();
    st.conns
        .values()
        .flatten()
        .filter(|c| !rpc_closed(c))
        .cloned()
        .collect()
}

/// Closes all connections; later `pool_add` close immediately.
pub fn pool_close(p: &Pool) {
    let all: Vec<RpcConn> = {
        let mut st = p.state.lock().unwrap();
        st.closed = true;
        st.conns.drain().flat_map(|(_, l)| l).collect()
    };
    for c in &all {
        close_rpc(c);
    }
}
