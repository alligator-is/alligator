//! Verbindungen pro Peer-ID (Phase 2, Schritt 2.6; SPEC 5.2 und 9.2).
//!
//! Ein Pool hält alle Verbindungen eines Knotens, eigene und angenommene. Pro Peer gilt
//! genau eine als bevorzugt: die, deren Initiator die bytewise kleinere Peer-ID hat
//! (SPEC 5.2). Beide Seiten rechnen das gleich aus, ohne sich abzusprechen. Neue Aufrufe
//! gehen über die bevorzugte; jede andere wird abgebaut (`drain_rpc`) und schließt, sobald
//! sie keine offenen Aufrufe mehr hat. Gleichzeitige `pool_get` zum selben Peer wählen
//! nur einmal.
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

/// Fehler des Pools; `Dial` ist der Fehler der Wählfunktion, bei allen Wartenden gleich.
#[derive(Clone, Debug)]
pub enum PoolError {
    Closed,
    Dial(Arc<dyn std::error::Error + Send + Sync>),
    /// gewählt, aber die Verbindung war schon wieder zu
    NoConn,
}

impl std::fmt::Display for PoolError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PoolError::Closed => write!(f, "Pool geschlossen"),
            PoolError::Dial(e) => write!(f, "{e}"),
            PoolError::NoConn => write!(f, "keine Verbindung zum Peer"),
        }
    }
}

impl std::error::Error for PoolError {}

pub type DialFuture = Pin<Box<dyn Future<Output = Result<RpcConn, PoolError>> + Send>>;
/// Baut eine Verbindung zum Peer auf (Handshake und `serve_rpc`).
pub type DialFn = Arc<dyn Fn(PeerId) -> DialFuture + Send + Sync>;

/// Macht aus einer async-Funktion eine `DialFn`.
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
    /// in der Reihenfolge der Aufnahme
    conns: HashMap<PeerId, Vec<RpcConn>>,
    /// laufende Verbindungsaufbauten, damit gleichzeitige Anfragen nur einmal wählen
    dialing: HashMap<PeerId, DialState>,
    closed: bool,
}

pub struct PoolInner {
    pub self_id: PeerId,
    dial: Mutex<DialFn>,
    drain_grace: Duration,
    state: Mutex<PoolState>,
}

/// Ein Pool, billig zu klonen.
pub type Pool = Arc<PoolInner>;

/// Legt einen leeren Pool an. `drain_grace = None`: `DEFAULT_DRAIN_GRACE`.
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

/// Ersetzt die Wählfunktion.
pub fn pool_set_dial(p: &Pool, dial: DialFn) {
    *p.dial.lock().unwrap() = dial;
}

/// Hat bei dieser Verbindung die kleinere Peer-ID gewählt? (bytewise, SPEC 5.2)
fn smaller_initiated(p: &Pool, c: &RpcConn) -> bool {
    let peer = c.peer.as_ref().expect("Verbindung ohne Peer-ID");
    if c.initiator {
        p.self_id.0 < peer.0
    } else {
        peer.0 < p.self_id.0
    }
}

/// Die bevorzugte unter den offenen, nicht abgebauten Verbindungen nach SPEC 5.2; gibt es
/// mehrere mit demselben Initiator (Neuaufbau), die jüngste.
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

/// Wendet SPEC 5.2 an: alles außer der bevorzugten wird abgebaut.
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

/// Nimmt eine Verbindung auf (eigene oder angenommene). Braucht eine Tokio-Laufzeit.
pub fn pool_add(p: &Pool, c: RpcConn) {
    let key = c.peer.clone().expect("Verbindung ohne Peer-ID");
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

/// Die bevorzugte offene Verbindung zum Peer, ohne zu wählen.
pub fn pool_peek(p: &Pool, peer: &PeerId) -> Option<RpcConn> {
    let st = p.state.lock().unwrap();
    preferred(p, st.conns.get(peer).map(Vec::as_slice).unwrap_or(&[]))
}

/// Die bevorzugte offene Verbindung zum Peer oder eine neue. Gleichzeitige Aufrufe zum
/// selben Peer wählen nur einmal.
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
                // Wer wählte, wurde abgebrochen (Future fallen gelassen): Eintrag
                // entfernen und neu versuchen.
                let mut st = p.state.lock().unwrap();
                if st.dialing.get(peer).is_some_and(|d| d.same_channel(&rx)) {
                    st.dialing.remove(peer);
                }
                continue;
            }
        };
        res?;
        // nächste Runde liefert die bevorzugte (evtl. eine inzwischen angenommene)
        if pool_peek(p, peer).is_none() {
            return Err(PoolError::NoConn);
        }
    }
}

/// Alle offenen Verbindungen zum Peer (für Tests und Werkzeuge).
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

/// Schließt alle Verbindungen; spätere `pool_add` schließen sofort.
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
