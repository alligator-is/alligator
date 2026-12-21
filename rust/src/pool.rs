//! Connections per peer ID (phase 2, step 2.6; SPEC 5.2 and 9.2).
//!
//! A pool holds all connections of a node, own and accepted ones. Per peer exactly
//! one counts as preferred: the one whose initiator has the bytewise smaller peer ID
//! (SPEC 5.2). Both sides compute this the same way without coordinating. New calls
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
    DEFAULT_DRAIN_GRACE, RpcConn, close_rpc, drain_rpc, rpc_closed, rpc_done, rpc_draining,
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

type DialState = watch::Receiver<Option<Result<(), PoolError>>>;

struct PoolState {
    /// in the order they were added
    conns: HashMap<PeerId, Vec<RpcConn>>,
    /// dials in progress, so that concurrent requests dial only once
    dialing: HashMap<PeerId, DialState>,
    closed: bool,
}

pub struct PoolInner {
    pub self_id: PeerId,
    dial: Mutex<DialFn>,
    drain_grace: Duration,
    state: Mutex<PoolState>,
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

/// The preferred one among the open, non-draining connections per SPEC 5.2; if there are
/// several with the same initiator (reconnect), the newest.
fn preferred(p: &Pool, list: &[RpcConn]) -> Option<RpcConn> {
    let mut best: Option<&RpcConn> = None;
    for c in list {
        if rpc_closed(c) || rpc_draining(c) {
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
    if let Some(best) = preferred(p, &list) {
        for c in &list {
            if !Arc::ptr_eq(c, &best) {
                drain_rpc(c, p.drain_grace);
            }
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
