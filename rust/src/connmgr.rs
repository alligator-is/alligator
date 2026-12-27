//! Connection manager of a running node (SPEC 12.1, PLANUNG VM1–VM3, VM6, VM16, VM21; step
//! 4f.2): all connections of the node go into one pool (5.2, a direct one before one over a
//! relay); `node_connect` returns the preferred connection to a peer or dials it once, also
//! when several ask at the same time; `node_call` calls over it and repeats after 421.
//! Over a relay it reuses an open connection to the relay (VM6c). Without an open connection
//! it collects addresses from all sources and dials them in the race with supply (4f.3,
//! `discover.rs`). After a failed setup it waits per peer, 1 s doubled up to 5 min ±20 %,
//! and answers `Backoff` without network traffic until then, unless there are new hints
//! (4f.4, VM8). Kept peers (4f.5, VM9, VM10; `connmgr_keep.rs`) are set up at once, held
//! with `node.conn.hold` and set up again after a loss: after 1 s ±20 %, after `$goaway` at
//! once, after a failure when the waiting time is over. Over a relay the initiator starts hole
//! punching by itself (4f.6, VM7; `connmgr_punch.rs`). A network change ends the waiting
//! (4f.7, `connmgr_net.rs`). Waiting times use a monotonic clock (CI13, `clock.rs`).
//!
//! Same in TS (connmgr.ts) and Go (connmgr.go).

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use tokio::sync::{mpsc, watch};

use crate::admin_client::map_get;
use crate::cbor::Value;
use crate::connmgr_keep::keep_tick;
use crate::connmgr_punch::{auto_punch, punch_close, punch_failures, punch_forget, punch_running};
use crate::dial_limits::{Random, backoff_delay, repeat_pause, system_random};
use crate::discover::Clock;
use crate::goaway::app_calls;
use crate::guests::{RelayRefusal, relay_reason};
use crate::hold::hold_end;
use crate::identity::PeerId;
use crate::pool::{
    Pool, PoolError, dial_fn, dial_state_with, join_dial, new_pool, pool_all, pool_conns,
    pool_peek, preferred,
};
use crate::rpc::{
    CODE_CONNECTION_LOST, CODE_FORBIDDEN, CODE_GOING_AWAY, CODE_UNREACHABLE, CallError,
    DEFAULT_DRAIN_GRACE, GOAWAY_END, RpcConn, call_error, close_rpc, goaway_rpc, invoke_name,
    rpc_closed, rpc_done, rpc_relayed, set_on_going_away,
};
use crate::rpc_outbound::remote_description;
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
/// waiting time is over (12.1).
pub const PEER_BACKOFF: &str = "backoff";
/// Connections are still open but all of them are being drained (5.2), and no dial is
/// running.
pub const PEER_CLOSING: &str = "closing";

/// Default deadline for setting up a connection (VM3, VM-F9).
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// After TCP has won although QUIC had begun before, TCP begins with this peer for so long, or until the
/// network changes (12.1).
pub const TCP_FIRST_FOR: Duration = Duration::from_secs(30 * 60);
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
    /// the last setup failed; the time left until the next attempt (VM8), and why a relay did
    /// not connect at the last one (12.3), if it was in the way
    Backoff(Duration, Option<RelayRefusal>),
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
            ConnectError::Backoff(d, why) => {
                write!(f, "the last setup failed")?;
                if let Some(why) = why {
                    write!(f, " ({why})")?;
                }
                write!(f, "; next attempt in {} s", d.as_millis().div_ceil(1000))
            }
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
/// How the manager dials: `search` asks all sources (VM4), off with `"connect": false`
/// (VM19); `slot`: each attempt takes a place among `limits.dials` (VM17). Dialing a relay has
/// neither: an attempt over it already holds a place, and so do others that wait for the relay.
pub(crate) struct DialHow {
    pub(crate) search: bool,
    pub(crate) slot: bool,
    /// Hints of callers that join the running dial.
    pub(crate) more: Option<mpsc::Receiver<Vec<Vec<u8>>>>,
    /// True once an attempt over this peer, a relay, waits for the running dial: it needs no places any
    /// more.
    pub(crate) waive: Option<watch::Receiver<bool>>,
}

/// Dials the hints and, with `search`, the addresses of all sources (VM4), and adds the
/// connection to the manager: `(peer, hints, how)`.
pub(crate) type ManagerDial =
    Arc<dyn Fn(PeerId, Vec<Vec<u8>>, DialHow) -> ManagerDialFuture + Send + Sync>;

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
    /// what a relay said at the last attempt (RF17)
    pub reason: Option<RelayRefusal>,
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
    pub(crate) no_token: Option<NoTokenFn>,
}

/// Why a peer may not let this node in: no token for it, or one that has ended (PLANUNG SA3).
pub(crate) type NoTokenFn = Arc<dyn Fn(&PeerId) -> Option<&'static str> + Send + Sync>;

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
    /// until when (ms of the clock) TCP begins with a peer, because QUIC did not get through (QU4k)
    pub(crate) tcp_first: Mutex<HashMap<PeerId, u64>>,
    pub(crate) now: Clock,
    pub(crate) random: Random,
    seq_of: SeqOf,
    /// search addresses (VM4); off with `"connect": false` (VM19)
    pub(crate) search: bool,
    /// kept peers in the order of `connect.keep` (VM9)
    pub(crate) keep: Mutex<Vec<Arc<crate::connmgr_keep::Kept>>>,
    /// addresses from the tickets in node.json, `connect.keep` (VM9) and `peers` (11.4); set
    /// once, before use
    pub(crate) tickets: OnceLock<HashMap<PeerId, Vec<Vec<u8>>>>,
    /// hole punching by itself (VM7)
    pub(crate) punch: Option<crate::connmgr_punch::PunchFn>,
    pub(crate) no_token: Option<NoTokenFn>,
    /// waiting times, running hole punchings and timers of kept peers (VM7); locked after
    /// `state` and the pool
    pub(crate) punching: Mutex<crate::connmgr_punch::AutoPunch>,
    /// every connection the node adds also goes here (network watch, VM14), once it runs
    pub(crate) net_conn: OnceLock<crate::netchange::NetConnHook>,
    /// the node ends (`manager_say_goaway`): kept peers are not set up again
    pub(crate) ending: AtomicBool,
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
        tcp_first: Mutex::default(),
        // waiting times with a monotonic clock: setting the system clock back stretches
        // nothing (CI13)
        now: o
            .now
            .unwrap_or_else(|| Arc::new(crate::clock::monotonic_now)),
        random: o.random.unwrap_or_else(|| Arc::new(system_random)),
        seq_of: o.seq_of.unwrap_or_else(|| Arc::new(|_| None)),
        search: o.search.unwrap_or(true),
        keep: Mutex::default(),
        tickets: OnceLock::new(),
        punch: o.punch,
        no_token: o.no_token,
        punching: Mutex::default(),
        net_conn: OnceLock::new(),
        ending: AtomicBool::new(false),
    })
}

/// The time left of a running waiting time of a peer, if any.
pub(crate) fn waiting(m: &Manager, peer: &PeerId) -> Option<Duration> {
    let now = (m.now)();
    let g = m.backoff.lock().unwrap();
    g.get(peer)
        .filter(|b| now < b.until)
        .map(|b| Duration::from_millis(b.until - now))
}

/// After a failed setup: wait twice as long as last time (VM8); `reason`: what a relay said
/// (RF17).
pub(crate) fn failed(
    m: &Arc<Manager>,
    peer: &PeerId,
    hints: &[Vec<u8>],
    reason: Option<RelayRefusal>,
) {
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
    // report idle once the waiting time is over (without kept peers nothing else happens); a
    // timer that comes before it by the clock (set back, an injected clock; CI13) waits for
    // the rest
    let timer = tokio::runtime::Handle::try_current().ok().map(|rt| {
        let (w, peer) = (Arc::downgrade(m), peer.clone());
        rt.spawn(async move {
            let mut wait = delay;
            loop {
                tokio::time::sleep(wait + Duration::from_millis(1)).await;
                let Some(m) = w.upgrade() else {
                    return;
                };
                let now = (m.now)();
                let left = m.backoff.lock().unwrap().get(&peer).and_then(|b| {
                    let mine = b
                        .timer
                        .as_ref()
                        .is_some_and(|t| t.id() == tokio::task::id());
                    (mine && now < b.until).then(|| b.until - now)
                });
                match left {
                    Some(ms) => wait = Duration::from_millis(ms),
                    None => return report(&m, &peer),
                }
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
            reason,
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

/// Should TCP begin with this peer, because QUIC did not get through lately (QU4k)?
pub(crate) fn manager_tcp_first(m: &Manager, peer: &PeerId) -> bool {
    let now = (m.now)();
    (m.tcp_first.lock().unwrap().get(peer)).is_some_and(|until| now < *until)
}

/// TCP has won although QUIC had begun before; for [`TCP_FIRST_FOR`] it is the other way round.
pub(crate) fn manager_quic_blocked(m: &Manager, peer: &PeerId) {
    let until = (m.now)() + TCP_FIRST_FOR.as_millis() as u64;
    m.tcp_first.lock().unwrap().insert(peer.clone(), until);
}

/// Forgets what no longer counts (13.3).
pub(crate) fn sweep_tcp_first(m: &Manager) {
    let now = (m.now)();
    m.tcp_first.lock().unwrap().retain(|_, until| now < *until);
}

/// What the node keeps about failed setups with a peer (VM8) and failed hole punchings (VM7),
/// each in a row, and until when TCP begins because QUIC did not get through (QU4k).
pub(crate) struct Attempts {
    pub(crate) dial: u32,
    pub(crate) punch: u32,
    pub(crate) addrs: Vec<Vec<u8>>,
    pub(crate) tcp_until: Option<u64>,
}

/// Failed attempts with a peer and the addresses tried, for access (13.4); `None` without any.
pub(crate) fn manager_attempts(m: &Manager, peer: &PeerId) -> Option<Attempts> {
    let punch = punch_failures(&m.punching.lock().unwrap(), peer);
    let now = (m.now)();
    let tcp_until = m.tcp_first.lock().unwrap().get(peer).copied();
    let tcp_until = tcp_until.filter(|until| now < *until);
    let g = m.backoff.lock().unwrap();
    let b = g.get(peer);
    if b.is_none() && punch.is_none() && tcp_until.is_none() {
        return None;
    }
    let mut addrs: Vec<_> = b.iter().flat_map(|b| b.hints.iter().cloned()).collect();
    addrs.sort();
    Some(Attempts {
        dial: b.map_or(0, |b| b.failures),
        punch: punch.unwrap_or(0),
        addrs,
        tcp_until,
    })
}

/// Forgets the failed attempts with a peer (deletion, 13.4); `false` without any. The next one
/// waits as after a first failure; a kept peer is set up again at once.
pub(crate) fn manager_forget(m: &Manager, peer: &PeerId) -> bool {
    if manager_attempts(m, peer).is_none() {
        return false;
    }
    succeeded(m, peer);
    m.tcp_first.lock().unwrap().remove(peer);
    punch_forget(&mut m.punching.lock().unwrap(), peer);
    report(m, peer);
    true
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
pub(crate) fn peer_state(m: &Manager, peer: &PeerId) -> &'static str {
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
    if crate::pool::probe_conn(c) {
        return crate::pool::pool_add(&m.pool, c.clone()); // only so that it closes with the node
    }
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
        if !c.initiator
            && crate::rpc_outbound::wait_live(&c).await.is_ok()
            && let Some(m) = m.upgrade()
        {
            report(&m, &peer); // it may be preferred from now on (5.2)
        }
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
    let o = crate::peers::options_with_tickets(m, peer, o);
    connect_with(m, peer, &o, dial_how(m)).await
}

/// How the manager dials a peer itself (not a relay for an attempt over it).
pub(crate) fn dial_how(m: &Manager) -> DialHow {
    DialHow {
        search: m.search,
        slot: true,
        more: None,
        waive: None,
    }
}

pub(crate) async fn connect_with(
    m: &Arc<Manager>,
    peer: &PeerId,
    o: &ConnectOptions,
    how: DialHow,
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
            match st.dialing.get_mut(peer) {
                Some(d) => {
                    join_dial(d, &o.addrs);
                    // whoever waits here holds a place: the dial must not wait for one itself
                    // (4f.9, finding 5)
                    if !how.slot {
                        d.waive.send_replace(true);
                    }
                    (d.ended.clone(), None)
                }
                None => {
                    let mut g = m.backoff.lock().unwrap();
                    if let Some(b) = g.get(peer).filter(|b| now < b.until) {
                        // during a waiting time: an error at once, without network traffic
                        // (VM3, VM8)
                        if !new_hints(b, &o.addrs, seq) {
                            let left = Duration::from_millis(b.until - now);
                            return Err(ConnectError::Backoff(left, b.reason));
                        }
                        // new hints: back to 1 s
                        if let Some(t) = g.remove(peer).and_then(|b| b.timer) {
                            t.abort();
                        }
                    }
                    drop(g);
                    let (tx, rx) = watch::channel(None);
                    let (d, more) = dial_state_with(rx.clone(), &o.addrs);
                    let waive = d.waive.subscribe();
                    st.dialing.insert(peer.clone(), d);
                    (rx, Some((tx, more, waive)))
                }
            }
        };
        if let Some((tx, more, waive)) = dial_here {
            let how = DialHow {
                more: Some(more),
                waive: Some(waive),
                ..how
            };
            let guard = Dialing(m, peer);
            report(m, peer);
            let dial = m.dial.get().cloned().ok_or(ConnectError::NoAddress)?;
            let r = tokio::time::timeout(
                o.timeout.unwrap_or(CONNECT_TIMEOUT),
                dial(peer.clone(), o.addrs.clone(), how),
            )
            .await
            .unwrap_or(Err(ConnectError::Timeout));
            // not when the node is being closed or for a limit; a caller that cancels drops
            // this future before
            if let Err(e) = &r {
                let (closed, hints) = {
                    let st = m.pool.state.lock().unwrap();
                    let hints = st.dialing.get(peer).map(|d| d.hints.clone());
                    (st.closed, hints.unwrap_or_default())
                };
                if !closed && !matches!(e, ConnectError::Limit(_) | ConnectError::Closed) {
                    failed(m, peer, &hints, relay_reason(&e.to_string()));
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

/// Calls `name` at `peer` (VM16): after 421 again and again, see [`call_repeating`]. If the
/// connection was lost (502), the handler may have run; then once more if `$describe` says that
/// this does no harm (`"idempotent": true`). Not if the peer probably never let this side in: it
/// would only wait for the same end again. Setup failures come as `CODE_UNREACHABLE`.
pub(crate) async fn manager_call(
    m: &Arc<Manager>,
    peer: &PeerId,
    name: &str,
    args: Vec<Value>,
    o: &ConnectOptions,
) -> Result<Value, CallError> {
    let (r, c) = call_repeating(m, peer, name, &args, o).await;
    match (&r, c) {
        (Err(e), _) if e.code == CODE_FORBIDDEN => Err(with_reason(m, peer, e)),
        (Err(e), Some(lost)) if e.code == CODE_CONNECTION_LOST => {
            let answered = lost.state.lock().unwrap().answered;
            let known = lost.manifest.get().is_some_and(|m| m.1);
            if !was_let_in(answered, known, lost.opened.elapsed()) {
                return Err(with_reason(m, peer, e));
            }
            if !may_run_twice(m, peer, name, o, &lost).await {
                return r;
            }
            call_repeating(m, peer, name, &args, o).await.0
        }
        _ => r,
    }
}

/// The same error, and why, if this node has no token for the peer or none that still holds
/// (PLANUNG SA3).
fn with_reason(m: &Manager, peer: &PeerId, e: &CallError) -> CallError {
    let why = match (&e.message, &m.no_token) {
        (None, Some(no_token)) => no_token(peer),
        _ => None,
    };
    why.map_or_else(|| e.clone(), |why| call_error(e.code, Some(why)))
}

/// A connection that ended sooner did not end because the peer does not let this side in:
/// `admissionS` is 10 s by default.
const LOST_SOON: Duration = Duration::from_secs(5);
/// One that was open for longer neither: `admissionS` is at most 60 s (11.4).
const LOST_LATE: Duration = Duration::from_secs(60);

/// Had the peer let this side in over a lost connection (8.10)? Surely if it answered a call. If its
/// manifest came from the cache of the node, that answer is missing, but it has let this side in
/// before; then the time tells whether this was the end of its deadline.
fn was_let_in(answered: bool, known: bool, open: Duration) -> bool {
    answered || known && (open < LOST_SOON || open > LOST_LATE)
}

/// Does no harm come from running `name` twice? `$describe` says so: that of the lost connection if
/// it is known, otherwise asked over the next one, within the deadline for a setup.
async fn may_run_twice(
    m: &Arc<Manager>,
    peer: &PeerId,
    name: &str,
    o: &ConnectOptions,
    lost: &RpcConn,
) -> bool {
    let ask = async {
        if let Ok(d) = remote_description(lost, name).await {
            return d;
        }
        let c = manager_connect(m, peer, o).await.ok()?;
        remote_description(&c, name).await.ok()?
    };
    let d = tokio::time::timeout(o.timeout.unwrap_or(CONNECT_TIMEOUT), ask).await;
    let d = d.ok().flatten();
    d.is_some_and(|d| map_get(&d, "idempotent") == Some(&Value::Bool(true)))
}

/// Calls `name` at `peer` over the preferred connection (VM16), after 421 again over another one:
/// the handler surely did not run. At once the first time, then with growing pauses, until the
/// deadline for a setup has passed since the first 421 (QU4zzj): with several connections at the
/// same time the next one may be closing too. Those that are closing still count for
/// `connectionsPerPeer` (9.2), so the own `Limit` ends the repeating only at the deadline. Returns
/// the last connection too, `None` without one.
async fn call_repeating(
    m: &Arc<Manager>,
    peer: &PeerId,
    name: &str,
    args: &[Value],
    o: &ConnectOptions,
) -> (Result<Value, CallError>, Option<RpcConn>) {
    let mut end = None;
    for n in 1.. {
        let (r, c, again) = match manager_connect(m, peer, o).await {
            Ok(c) => {
                let r = invoke_name(&c, name, args.to_vec()).await;
                let away = matches!(&r, Err(e) if e.code == CODE_GOING_AWAY);
                (r, Some(c), away)
            }
            Err(e) => {
                let full = n > 1 && matches!(e, ConnectError::Limit(_));
                let e = call_error(CODE_UNREACHABLE, Some(&e.to_string()));
                (Err(e), None, full)
            }
        };
        if !again {
            return (r, c);
        }
        let now = tokio::time::Instant::now();
        let end = *end.get_or_insert(now + o.timeout.unwrap_or(CONNECT_TIMEOUT));
        if n > 1 && now >= end {
            return (r, c);
        }
        let pause = repeat_pause(n, m.random.as_ref()).min(end.saturating_duration_since(now));
        tokio::time::sleep(pause).await;
    }
    unreachable!("the loop ends with a return")
}

/// A connection to a relay for dialing over it (VM6c), an open one of the node or a new one at one of
/// its addresses, and what to run when the inner connection ends. A new one closes gently when its last
/// inner connection ends; an existing one stays.
pub(crate) async fn manager_relay(
    m: &Arc<Manager>,
    relay: PeerId,
    addrs: Vec<Vec<u8>>,
) -> Result<(RpcConn, Box<dyn FnOnce() + Send>), TransportError> {
    let had = pool_peek(&m.pool, &relay);
    let o = ConnectOptions {
        addrs,
        timeout: None,
    };
    // the relay at its addresses, without searching and without a place of its own (VM6c, VM17)
    let how = DialHow {
        search: false,
        slot: false,
        more: None,
        waive: None,
    };
    let conn = connect_with(m, &relay, &o, how)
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

/// How often `manager_drain` looks for running calls.
const DRAIN_TICK: Duration = Duration::from_millis(20);

/// The first part of ending a node (SPEC 6.6, PLANUNG KP3): `$goaway` (0) on the accepted
/// connections. `true` while an incoming call of the application runs. Needs a Tokio runtime.
pub(crate) fn manager_say_goaway(m: &Manager) -> bool {
    m.ending.store(true, Ordering::SeqCst);
    let mut busy = false;
    for c in &pool_all(&m.pool) {
        if !c.initiator {
            goaway_rpc(c, GOAWAY_END, DEFAULT_DRAIN_GRACE, None);
        }
        busy |= app_calls(c) > 0;
    }
    busy
}

/// Waits until no incoming call of the application runs anymore, at most until `until`.
/// Meanwhile the handlers may still call other nodes, over connections this node has dialed or
/// dials now; `manager_close` ends those.
pub(crate) async fn manager_drain(m: &Manager, until: tokio::time::Instant) {
    while tokio::time::Instant::now() < until && manager_say_goaway(m) {
        tokio::time::sleep(DRAIN_TICK).await;
    }
}

/// Closes all connections gently: `$goaway` (0), at most `wait` and `CLOSE_NODE_WAIT` for open
/// calls (VM12). Without waiting; `manager_close_wait` waits until they are closed. Without a Tokio
/// runtime (e.g. a node closed from a thread without one) it closes them at once.
pub(crate) fn manager_close(m: &Manager, wait: Duration) -> Vec<RpcConn> {
    let wait = wait.clamp(Duration::from_millis(1), CLOSE_NODE_WAIT);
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
            goaway_rpc(c, GOAWAY_END, DEFAULT_DRAIN_GRACE, Some(wait));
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

#[cfg(test)]
mod tests {
    use super::*;

    /// A lost connection without an answer: whether the peer had let this side in (8.10).
    #[test]
    fn lost_without_an_answer() {
        for (answered, known, ms, want) in [
            (true, false, 10_000, true),
            (false, false, 100, false),
            (false, false, 90_000, false),
            (false, true, 100, true),
            (false, true, 10_000, false),
            (false, true, 60_000, false),
            (false, true, 90_000, true),
        ] {
            let open = Duration::from_millis(ms);
            assert_eq!(
                was_let_in(answered, known, open),
                want,
                "{answered} {known} {ms}"
            );
        }
    }
}
