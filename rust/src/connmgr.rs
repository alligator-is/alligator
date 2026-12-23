//! Connection manager of a running node (SPEC 13.1, PLANUNG VM1–VM3, VM6, VM16, VM21; step
//! 4f.2): all connections of the node go into one pool (5.2, a direct one before one over a
//! relay); `node_connect` returns the preferred connection to a peer or dials it once, also
//! when several ask at the same time; `node_call` calls over it and tries once more on 421.
//! Over a relay it reuses an open connection to the relay (VM6c). Without an open connection
//! it collects addresses from all sources and dials them in the race with supply (4f.3,
//! `discover.rs`). After a failed setup it waits per peer, 1 s doubled up to 5 min ±20 %,
//! and answers `Backoff` without network traffic until then, unless there are new hints
//! (4f.4, VM8). Kept peers (4f.5, VM9, VM10) are set up at once, held with `node.conn.hold`
//! and set up again after a loss: after 1 s ±20 %, after `$goaway` at once, after a failure
//! when the waiting time is over. Over a relay the initiator starts hole punching by itself
//! (4f.6, VM7; `connmgr_punch.rs`). A network change ends the waiting (4f.7, `connmgr_net.rs`).
//!
//! Same in TS (connmgr.ts) and Go (connmgr.go).

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use tokio::sync::watch;

use crate::cbor::Value;
use crate::connmgr_punch::{auto_punch, punch_close, punch_running};
use crate::dial_limits::{BACKOFF_MIN, Random, backoff_delay, system_random, with_jitter};
use crate::discover::Clock;
use crate::hold::{Hold, hold_end, open_hold};
use crate::identity::PeerId;
use crate::pool::{Pool, PoolError, dial_fn, new_pool, pool_all, pool_conns, pool_peek, preferred};
use crate::rpc::{
    CODE_GOING_AWAY, CODE_UNREACHABLE, CallError, DEFAULT_DRAIN_GRACE, GOAWAY_END, GOAWAY_IDLE,
    GOAWAY_LIMIT, RpcConn, call_error, close_rpc, goaway_reason, goaway_rpc, going_away,
    invoke_name, rpc_closed, rpc_done, rpc_relayed, set_on_going_away,
};
use crate::transport::TransportError;

/// States of a peer as `on_peer` reports them (PLANUNG, states of the connection manager).
pub const PEER_IDLE: &str = "idle";
/// No usable connection, but a dial to the peer is running.
pub const PEER_CONNECTING: &str = "connecting";
/// The preferred connection to the peer is direct.
pub const PEER_DIRECT: &str = "direct";
/// The only usable connections to the peer go over a relay.
pub const PEER_RELAYED: &str = "relayed";
/// The preferred connection goes over a relay and the manager tries hole punching (VM7).
pub const PEER_PUNCHING: &str = "punching";
/// No usable connection: a dial to the peer failed, and the next one waits until its
/// waiting time is over (13.1).
pub const PEER_BACKOFF: &str = "backoff";
/// Connections are still open but all of them are being drained (5.2), and no dial is
/// running.
pub const PEER_CLOSING: &str = "closing";

/// Default deadline for setting up a connection (VM3, VM-F9).
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// How long closing the node waits for open calls.
pub const CLOSE_NODE_WAIT: Duration = Duration::from_secs(2);

/// Why `node_connect` gave no connection.
#[derive(Clone, Debug)]
pub enum ConnectError {
    /// the node is being closed
    Closed,
    /// no open connection to the peer and no address to dial
    NoAddress,
    /// no connection within the deadline
    Timeout,
    /// the last setup failed; the time left until the next attempt (VM8)
    Backoff(Duration),
    /// a limit of the node's own connections or attempts (VM17)
    Limit(&'static str),
    Dial(Arc<dyn std::error::Error + Send + Sync>),
}

impl std::fmt::Display for ConnectError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ConnectError::Closed => write!(f, "node closed"),
            ConnectError::NoAddress => write!(f, "no address known for the peer"),
            ConnectError::Timeout => write!(f, "no connection to the peer in time"),
            ConnectError::Backoff(d) => write!(
                f,
                "the last setup failed; next attempt in {} s",
                d.as_millis().div_ceil(1000)
            ),
            ConnectError::Limit(m) => write!(f, "{m}"),
            ConnectError::Dial(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for ConnectError {}

/// Settings for `node_connect` and `node_call`.
#[derive(Clone, Default)]
pub struct ConnectOptions {
    /// Hints of the application (e.g. from a ticket), dialed first.
    pub addrs: Vec<Vec<u8>>,
    /// Deadline for the whole setup; `None`: `CONNECT_TIMEOUT`.
    pub timeout: Option<Duration>,
}

/// Reports a changed state of a peer (one of the `PEER_*`).
pub type OnPeer = Arc<dyn Fn(&PeerId, &str) + Send + Sync>;

pub(crate) type ManagerDialFuture =
    Pin<Box<dyn Future<Output = Result<RpcConn, ConnectError>> + Send>>;
/// Dials the hints and, with `search`, the addresses of all sources (VM4), and adds the
/// connection to the manager: `(peer, hints, search)`.
pub(crate) type ManagerDial =
    Arc<dyn Fn(PeerId, Vec<Vec<u8>>, bool) -> ManagerDialFuture + Send + Sync>;

/// `seq` of the peer's record in the address book, if any (a newer one lifts the waiting
/// time, VM8).
pub(crate) type SeqOf = Arc<dyn Fn(&PeerId) -> Option<u64> + Send + Sync>;

/// Waiting time of a peer (VM8): failures in a row, until when (ms of the clock), and what
/// was known then.
pub struct Backoff {
    pub failures: u32,
    pub until: u64,
    pub hints: HashSet<Vec<u8>>,
    pub seq: Option<u64>,
    /// reports `idle` once the waiting time is over
    pub timer: Option<tokio::task::AbortHandle>,
}

/// Settings of `new_manager`; clock and random of the waiting times (VM20).
#[derive(Default)]
pub(crate) struct ManagerOptions {
    pub(crate) on_peer: Option<OnPeer>,
    pub(crate) now: Option<Clock>,
    pub(crate) random: Option<Random>,
    pub(crate) seq_of: Option<SeqOf>,
    /// Search addresses (VM4); `Some(false)` with `"connect": false`: only the application's
    /// hints (VM19). Default on.
    pub(crate) search: Option<bool>,
    /// Hole punching over a relayed connection; `None` without `"nat": {"punch": true}` and
    /// `"connect": {"punch": true}` (VM7).
    pub(crate) punch: Option<crate::connmgr_punch::PunchFn>,
}

/// A kept peer (VM9): its hints (from a ticket), the hold on its preferred connection (VM10)
/// and a pending new setup after a loss.
pub struct Kept {
    pub peer: PeerId,
    pub hints: Vec<Vec<u8>>,
    pub(crate) state: Mutex<KeptState>,
}

#[derive(Default)]
pub(crate) struct KeptState {
    hold: Option<Hold>,
    /// the next setup after a loss (1 s ±20 %)
    pub(crate) retry: Option<tokio::task::AbortHandle>,
    /// lost without `$goaway`, or a failure without waiting time: wait 1 s first
    pub(crate) lost: bool,
    /// an own setup for the kept peer runs
    connecting: bool,
}

/// State of a kept peer for `admin.status` (VM18): one of the `PEER_*` and, while waiting
/// after a failure, the seconds until the next try.
#[derive(Clone, Debug)]
pub struct KeptStatus {
    pub peer: PeerId,
    pub state: &'static str,
    pub retry_in_s: Option<u64>,
}

struct Outer {
    conn: RpcConn,
    inner: usize,
    own: bool,
}

#[derive(Default)]
struct ManagerState {
    states: HashMap<PeerId, &'static str>,
    /// connections to relays that dials over them use (VM6c), by address of the connection
    outer: HashMap<usize, Outer>,
}

/// The pool of a node and what it dials.
pub struct Manager {
    /// itself, for the tasks of kept peers
    me: Weak<Manager>,
    pub(crate) pool: Pool,
    pub(crate) dial: OnceLock<ManagerDial>,
    on_peer: Option<OnPeer>,
    state: Mutex<ManagerState>,
    /// waiting time per peer after a failed setup (VM8); locked after `state` and the pool
    pub(crate) backoff: Mutex<HashMap<PeerId, Backoff>>,
    pub(crate) now: Clock,
    random: Random,
    seq_of: SeqOf,
    /// search addresses (VM4); off with `"connect": false` (VM19)
    pub(crate) search: bool,
    /// kept peers in the order of `connect.keep` (VM9)
    pub(crate) keep: Mutex<Vec<Arc<Kept>>>,
    /// hole punching by itself (VM7)
    pub(crate) punch: Option<crate::connmgr_punch::PunchFn>,
    /// waiting times, running hole punchings and timers of kept peers (VM7); locked after
    /// `state` and the pool
    pub(crate) punching: Mutex<crate::connmgr_punch::AutoPunch>,
    /// every connection the node adds also goes here (network watch, VM14), once it runs
    pub(crate) net_conn: OnceLock<crate::netchange::NetConnHook>,
}

pub(crate) fn new_manager(self_id: PeerId, o: ManagerOptions) -> Arc<Manager> {
    let no_dial = dial_fn(|_| async { Err::<RpcConn, _>(ConnectError::NoAddress) });
    Arc::new_cyclic(|me| Manager {
        me: me.clone(),
        pool: new_pool(self_id, no_dial, None),
        dial: OnceLock::new(),
        on_peer: o.on_peer,
        state: Mutex::default(),
        backoff: Mutex::default(),
        now: o.now.unwrap_or_else(|| {
            Arc::new(|| {
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0, |d| d.as_millis() as u64)
            })
        }),
        random: o.random.unwrap_or_else(|| Arc::new(system_random)),
        seq_of: o.seq_of.unwrap_or_else(|| Arc::new(|_| None)),
        search: o.search.unwrap_or(true),
        keep: Mutex::default(),
        punch: o.punch,
        punching: Mutex::default(),
        net_conn: OnceLock::new(),
    })
}

/// The time left of a running waiting time of a peer, if any.
fn waiting(m: &Manager, peer: &PeerId) -> Option<Duration> {
    let now = (m.now)();
    let g = m.backoff.lock().unwrap();
    g.get(peer)
        .filter(|b| now < b.until)
        .map(|b| Duration::from_millis(b.until - now))
}

/// After a failed setup: wait twice as long as last time (VM8).
fn failed(m: &Arc<Manager>, peer: &PeerId, hints: &[Vec<u8>]) {
    let seq = (m.seq_of)(peer);
    let now = (m.now)();
    let mut g = m.backoff.lock().unwrap();
    let old = g.remove(peer);
    if let Some(t) = old.as_ref().and_then(|b| b.timer.as_ref()) {
        t.abort();
    }
    let failures = old.as_ref().map_or(0, |b| b.failures) + 1;
    let delay = backoff_delay(failures, m.random.as_ref());
    let mut known = old.map(|b| b.hints).unwrap_or_default();
    known.extend(hints.iter().cloned());
    // report idle once the waiting time is over (without kept peers nothing else happens)
    let timer = tokio::runtime::Handle::try_current().ok().map(|rt| {
        let (w, peer) = (Arc::downgrade(m), peer.clone());
        rt.spawn(async move {
            tokio::time::sleep(delay + Duration::from_millis(1)).await;
            if let Some(m) = w.upgrade() {
                report(&m, &peer);
            }
        })
        .abort_handle()
    });
    g.insert(
        peer.clone(),
        Backoff {
            failures,
            until: now + delay.as_millis() as u64,
            hints: known,
            seq,
            timer,
        },
    );
}

/// A connection to the peer came about: the next failure waits 1 s again (VM8).
fn succeeded(m: &Manager, peer: &PeerId) {
    if let Some(t) = m.backoff.lock().unwrap().remove(peer).and_then(|b| b.timer) {
        t.abort();
    }
}

/// New hints lift a running waiting time: an address not known before or a newer record
/// (VM8); `seq` is that of the peer's record now.
fn new_hints(b: &Backoff, hints: &[Vec<u8>], seq: Option<u64>) -> bool {
    hints.iter().any(|a| !b.hints.contains(a)) || seq.is_some_and(|s| b.seq.is_none_or(|o| s > o))
}

/// Sets what the manager dials with (once, after the node's parts exist).
pub(crate) fn manager_set_dial(m: &Manager, dial: ManagerDial) {
    let _ = m.dial.set(dial);
}

/// The state of a peer from the pool.
fn peer_state(m: &Manager, peer: &PeerId) -> &'static str {
    let st = m.pool.state.lock().unwrap();
    let list = st.conns.get(peer).map(Vec::as_slice).unwrap_or(&[]);
    if let Some(best) = preferred(&m.pool, list) {
        return if !rpc_relayed(&best) {
            PEER_DIRECT
        } else if punch_running(&m.punching.lock().unwrap(), peer) {
            PEER_PUNCHING
        } else {
            PEER_RELAYED
        };
    }
    if st.dialing.contains_key(peer) {
        return PEER_CONNECTING;
    }
    if list.iter().any(|c| !rpc_closed(c)) {
        return PEER_CLOSING;
    }
    drop(st);
    if waiting(m, peer).is_some() {
        return PEER_BACKOFF;
    }
    PEER_IDLE
}

/// Tells `on_peer` a changed state; one at a time. A kept peer looks whether it must act.
pub(crate) fn report(m: &Manager, peer: &PeerId) {
    let kept = m
        .keep
        .lock()
        .unwrap()
        .iter()
        .find(|k| &k.peer == peer)
        .cloned();
    if let (Some(k), Some(me), Ok(rt)) =
        (kept, m.me.upgrade(), tokio::runtime::Handle::try_current())
    {
        rt.spawn(async move { keep_tick(&me, &k) });
    }
    let mut g = m.state.lock().unwrap();
    let s = peer_state(m, peer);
    let last = g.states.get(peer).copied().unwrap_or(PEER_IDLE);
    if last == s {
        return;
    }
    if s == PEER_IDLE {
        g.states.remove(peer);
    } else {
        g.states.insert(peer.clone(), s);
    }
    if let Some(f) = &m.on_peer {
        f(peer, s);
    }
}

/// Adds a connection of the node (incoming, own, over a relay; VM1). Needs a Tokio runtime.
pub(crate) fn manager_add(m: &Arc<Manager>, c: &RpcConn) {
    let Some(peer) = c.peer.clone() else {
        return;
    };
    {
        // may come while the pool is locked (5.2 drains): report from a task; without a
        // runtime (the node is closed outside one, finding of 4c.8) the pool is not locked
        let (m, peer) = (Arc::downgrade(m), peer.clone());
        set_on_going_away(
            c,
            Arc::new(move || {
                let (m, peer) = (m.clone(), peer.clone());
                match tokio::runtime::Handle::try_current() {
                    Ok(rt) => {
                        rt.spawn(async move {
                            if let Some(m) = m.upgrade() {
                                report(&m, &peer);
                            }
                        });
                    }
                    Err(_) => {
                        if let Some(m) = m.upgrade() {
                            report(&m, &peer);
                        }
                    }
                }
            }),
        );
    }
    succeeded(m, &peer);
    crate::pool::pool_add(&m.pool, c.clone());
    report(m, &peer);
    if rpc_relayed(c) && m.punch.is_some() {
        // after the caller has done with the connection (VM7)
        let (m, peer) = (m.clone(), peer.clone());
        tokio::spawn(async move { auto_punch(&m, &peer) });
    }
    if let Some(f) = m.net_conn.get() {
        f(c);
    }
    let (m, c) = (Arc::downgrade(m), c.clone());
    tokio::spawn(async move {
        rpc_done(&c).await;
        if let Some(m) = m.upgrade() {
            report(&m, &peer);
        }
    });
}

/// Removes the entry of a dial when it ends, also when the future is dropped.
struct Dialing<'a>(&'a Manager, &'a PeerId);

impl Drop for Dialing<'_> {
    fn drop(&mut self) {
        self.0.pool.state.lock().unwrap().dialing.remove(self.1);
        report(self.0, self.1);
    }
}

/// The preferred connection to `peer`: an open one at once, otherwise it waits for a setup
/// already running or collects addresses and dials once (VM3). Fails with `NoAddress` when
/// no source knows an address.
pub(crate) async fn manager_connect(
    m: &Arc<Manager>,
    peer: &PeerId,
    o: &ConnectOptions,
) -> Result<RpcConn, ConnectError> {
    connect_with(m, peer, o, m.search).await
}

/// Keeps `peer` connected (VM9): sets it up now and holds it; after a loss again, without
/// anyone asking. `hints` are dialed first (addresses of a ticket). Needs a Tokio runtime.
pub(crate) fn manager_keep(m: &Arc<Manager>, peer: PeerId, hints: Vec<Vec<u8>>) {
    let k = {
        let mut g = m.keep.lock().unwrap();
        if g.iter().any(|k| k.peer == peer) {
            return;
        }
        let k = Arc::new(Kept {
            peer,
            hints,
            state: Mutex::default(),
        });
        g.push(k.clone());
        k
    };
    keep_tick(m, &k);
}

/// Keeps the peers of `connect.keep` (VM9), each a peer ID or a ticket whose addresses are
/// hints.
pub(crate) fn manager_keep_all(m: &Arc<Manager>, keep: &[String]) {
    for k in keep {
        if let Some(peer) = crate::config::keep_peer(k) {
            manager_keep(m, peer, crate::config::keep_hints(k));
        }
    }
}

/// Shows the kept peers in the admin API (VM18): `keep` in admin.peers, with `status` also
/// their state in admin.status.
pub(crate) fn keep_admin(admin: &crate::admin::AdminState, m: &Arc<Manager>, status: bool) {
    let w = Arc::downgrade(m);
    *admin.kept.lock().unwrap() = Some(Arc::new(move |peer: &PeerId| {
        w.upgrade().is_some_and(|m| manager_kept(&m, peer))
    }));
    if status {
        let w = Arc::downgrade(m);
        *admin.keep.lock().unwrap() = Some(Arc::new(move || {
            w.upgrade()
                .map(|m| manager_keep_status(&m))
                .unwrap_or_default()
        }));
    }
}

/// Is `peer` a kept peer (VM18, `keep` in `admin.peers`)?
pub(crate) fn manager_kept(m: &Manager, peer: &PeerId) -> bool {
    m.keep.lock().unwrap().iter().any(|k| &k.peer == peer)
}

/// State of the kept peers for `admin.status` (VM18): peer, state, seconds until the next try.
pub(crate) fn manager_keep_status(m: &Manager) -> Vec<KeptStatus> {
    let list = m.keep.lock().unwrap().clone();
    list.iter()
        .map(|k| {
            let state = peer_state(m, &k.peer);
            let retry_in_s = (state == PEER_BACKOFF)
                .then(|| waiting(m, &k.peer))
                .flatten()
                .map(|d| d.as_millis().div_ceil(1000) as u64);
            KeptStatus {
                peer: k.peer.clone(),
                state,
                retry_in_s,
            }
        })
        .collect()
}

/// What a kept peer needs now: a hold on its preferred connection, or a new setup. After a
/// loss without `$goaway` or an idle close it waits 1 s ±20 % (state table), after a failure
/// or a `$goaway` for a limit until the waiting time is over (the timer of `failed` reports
/// then).
pub(crate) fn keep_tick(m: &Arc<Manager>, k: &Arc<Kept>) {
    if m.pool.state.lock().unwrap().closed
        || !m.keep.lock().unwrap().iter().any(|x| Arc::ptr_eq(x, k))
    {
        return;
    }
    let best = pool_peek(&m.pool, &k.peer);
    let mut g = k.state.lock().unwrap();
    if let Some(best) = best {
        if g.hold.as_ref().is_none_or(|h| !Arc::ptr_eq(&h.conn, &best)) {
            if let Some(h) = g.hold.take() {
                hold_end(&h);
            }
            g.hold = Some(open_hold(&best));
        }
        return;
    }
    // The held connection ended. Lost without $goaway, or closed as idle (a refused hold):
    // again after 1 s ±20 %. A limit of the other side counts as a failure with a waiting
    // time, else a peer that closes at once would be dialed without pause. Other reasons
    // (end, duplicate, direct): at once.
    let ended = g
        .hold
        .as_ref()
        .filter(|h| rpc_closed(&h.conn) || going_away(&h.conn))
        .map(|h| goaway_reason(&h.conn));
    if let Some(reason) = ended {
        if reason == Some(GOAWAY_LIMIT) {
            failed(m, &k.peer, &k.hints);
        } else {
            g.lost = reason.is_none_or(|r| r == GOAWAY_IDLE);
        }
        if let Some(h) = g.hold.take() {
            hold_end(&h);
        }
    }
    let dialing = m.pool.state.lock().unwrap().dialing.contains_key(&k.peer);
    if dialing || g.retry.is_some() || g.connecting || waiting(m, &k.peer).is_some() {
        return;
    }
    if g.lost {
        g.lost = false;
        let delay = with_jitter(BACKOFF_MIN, m.random.as_ref());
        let (w, k2) = (Arc::downgrade(m), k.clone());
        g.retry = Some(
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                k2.state.lock().unwrap().retry = None;
                if let Some(m) = w.upgrade() {
                    keep_tick(&m, &k2);
                }
            })
            .abort_handle(),
        );
        return;
    }
    g.connecting = true;
    let (m, k) = (m.clone(), k.clone());
    tokio::spawn(async move {
        let o = ConnectOptions {
            addrs: k.hints.clone(),
            timeout: None,
        };
        let r = connect_with(&m, &k.peer, &o, m.search).await;
        {
            let mut g = k.state.lock().unwrap();
            g.connecting = false;
            // no waiting time from this failure (e.g. Limit): again in 1 s ±20 %
            if r.is_err() && waiting(&m, &k.peer).is_none() {
                g.lost = true;
            }
        }
        keep_tick(&m, &k);
    });
}

async fn connect_with(
    m: &Arc<Manager>,
    peer: &PeerId,
    o: &ConnectOptions,
    search: bool,
) -> Result<RpcConn, ConnectError> {
    loop {
        let seq = (m.seq_of)(peer);
        let now = (m.now)();
        let (mut rx, dial_here) = {
            let mut st = m.pool.state.lock().unwrap();
            if st.closed {
                return Err(ConnectError::Closed);
            }
            if let Some(c) = preferred(
                &m.pool,
                st.conns.get(peer).map(Vec::as_slice).unwrap_or(&[]),
            ) {
                return Ok(c);
            }
            match st.dialing.get(peer) {
                Some(rx) => (rx.clone(), None),
                None => {
                    let mut g = m.backoff.lock().unwrap();
                    if let Some(b) = g.get(peer).filter(|b| now < b.until) {
                        // during a waiting time: an error at once, without network traffic
                        // (VM3, VM8)
                        if !new_hints(b, &o.addrs, seq) {
                            return Err(ConnectError::Backoff(Duration::from_millis(
                                b.until - now,
                            )));
                        }
                        // new hints: back to 1 s
                        if let Some(t) = g.remove(peer).and_then(|b| b.timer) {
                            t.abort();
                        }
                    }
                    drop(g);
                    let (tx, rx) = watch::channel(None);
                    st.dialing.insert(peer.clone(), rx.clone());
                    (rx, Some(tx))
                }
            }
        };
        if let Some(tx) = dial_here {
            let guard = Dialing(m, peer);
            report(m, peer);
            let dial = m.dial.get().cloned().ok_or(ConnectError::NoAddress)?;
            let r = tokio::time::timeout(
                o.timeout.unwrap_or(CONNECT_TIMEOUT),
                dial(peer.clone(), o.addrs.clone(), search),
            )
            .await
            .unwrap_or(Err(ConnectError::Timeout));
            // not when the node is being closed or for a limit; a caller that cancels drops
            // this future before
            if let Err(e) = &r {
                let closed = m.pool.state.lock().unwrap().closed;
                if !closed && !matches!(e, ConnectError::Limit(_) | ConnectError::Closed) {
                    failed(m, peer, &o.addrs);
                }
            }
            drop(guard);
            let _ = tx.send(Some(r.as_ref().map(|_| ()).map_err(|e| {
                PoolError::Dial(Arc::new(e.clone()) as Arc<dyn std::error::Error + Send + Sync>)
            })));
            let c = r?;
            // meanwhile another one may be preferred
            return Ok(pool_peek(&m.pool, peer).unwrap_or(c));
        }
        match rx.wait_for(Option::is_some).await {
            Ok(r) => {
                if let Some(Err(e)) = r.clone() {
                    return Err(match e {
                        PoolError::Closed => ConnectError::Closed,
                        PoolError::Dial(e) => ConnectError::Dial(e),
                        PoolError::NoConn => ConnectError::NoAddress,
                    });
                }
            }
            // whoever dialed was cancelled: its guard removed the entry, try again
            Err(_) => continue,
        }
    }
}

/// Calls `name` at `peer` over the preferred connection (VM16): once more over another one
/// if the handler surely did not run (421). Setup failures come as `CODE_UNREACHABLE`.
pub(crate) async fn manager_call(
    m: &Arc<Manager>,
    peer: &PeerId,
    name: &str,
    args: Vec<Value>,
    o: &ConnectOptions,
) -> Result<Value, CallError> {
    let mut attempt = 0;
    loop {
        let c = manager_connect(m, peer, o)
            .await
            .map_err(|e| call_error(CODE_UNREACHABLE, Some(&e.to_string())))?;
        match invoke_name(&c, name, args.clone()).await {
            Err(e) if attempt == 0 && e.code == CODE_GOING_AWAY => attempt += 1,
            r => return r,
        }
    }
}

/// A connection to a relay for dialing over it (VM6c), an open one of the node or a new one,
/// and what to run when the inner connection ends. A new one closes gently when its last
/// inner connection ends; an existing one stays.
pub(crate) async fn manager_relay(
    m: &Arc<Manager>,
    base: Vec<u8>,
    relay: PeerId,
) -> Result<(RpcConn, Box<dyn FnOnce() + Send>), TransportError> {
    let had = pool_peek(&m.pool, &relay);
    let o = ConnectOptions {
        addrs: vec![base],
        timeout: None,
    };
    // the relay at its address, without searching (VM6c)
    let conn = connect_with(m, &relay, &o, false)
        .await
        .map_err(|_| TransportError::Connection)?;
    let key = Arc::as_ptr(&conn) as usize;
    {
        let mut g = m.state.lock().unwrap();
        let fresh = !g.outer.contains_key(&key);
        let e = g.outer.entry(key).or_insert_with(|| Outer {
            conn: conn.clone(),
            inner: 0,
            own: had.as_ref().is_none_or(|h| !Arc::ptr_eq(h, &conn)),
        });
        e.inner += 1;
        if fresh {
            let (m, conn) = (Arc::downgrade(m), conn.clone());
            tokio::spawn(async move {
                rpc_done(&conn).await;
                if let Some(m) = m.upgrade() {
                    let mut g = m.state.lock().unwrap();
                    if g.outer
                        .get(&key)
                        .is_some_and(|e| Arc::ptr_eq(&e.conn, &conn))
                    {
                        g.outer.remove(&key);
                    }
                }
            });
        }
    }
    let (m, c) = (m.clone(), conn.clone());
    let release = Box::new(move || {
        let last = {
            let mut g = m.state.lock().unwrap();
            match g.outer.get_mut(&key) {
                Some(e) if Arc::ptr_eq(&e.conn, &c) => {
                    e.inner -= 1;
                    let last = e.inner == 0 && e.own;
                    if e.inner == 0 {
                        g.outer.remove(&key);
                    }
                    last
                }
                _ => false,
            }
        };
        if last {
            goaway_rpc(&c, GOAWAY_END, DEFAULT_DRAIN_GRACE, None);
        }
    });
    Ok((conn, release))
}

/// Closes all connections gently: `$goaway` (0), at most `CLOSE_NODE_WAIT` for open calls
/// (VM12). Without waiting; `manager_close_wait` waits until they are closed. Without a Tokio
/// runtime (e.g. a node closed from a thread without one) it closes them at once.
pub(crate) fn manager_close(m: &Manager) -> Vec<RpcConn> {
    m.pool.state.lock().unwrap().closed = true;
    for b in m.backoff.lock().unwrap().values() {
        if let Some(t) = &b.timer {
            t.abort();
        }
    }
    for k in m.keep.lock().unwrap().iter() {
        let mut g = k.state.lock().unwrap();
        if let Some(t) = g.retry.take() {
            t.abort();
        }
        if let Some(h) = g.hold.take() {
            hold_end(&h);
        }
    }
    punch_close(m);
    let all = pool_all(&m.pool);
    let in_runtime = tokio::runtime::Handle::try_current().is_ok();
    for c in &all {
        if in_runtime {
            goaway_rpc(c, GOAWAY_END, DEFAULT_DRAIN_GRACE, Some(CLOSE_NODE_WAIT));
        } else {
            close_rpc(c);
        }
    }
    all
}

/// Waits until the connections of `manager_close` are closed, at most twice
/// `CLOSE_NODE_WAIT`, then closes the rest.
pub(crate) async fn manager_close_wait(all: Vec<RpcConn>) {
    let _ = tokio::time::timeout(2 * CLOSE_NODE_WAIT, async {
        for c in &all {
            rpc_done(c).await;
        }
    })
    .await;
    for c in &all {
        close_rpc(c);
    }
}

/// All open connections of the manager to `peer`.
pub(crate) fn manager_conns(m: &Manager, peer: &PeerId) -> Vec<RpcConn> {
    pool_conns(&m.pool, peer)
}
