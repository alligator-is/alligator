//! Finding and dialing the addresses of a peer for the connection manager (SPEC 2, 12.1,
//! PLANUNG VM3–VM5, VM15, VM22; step 4f.3).
//!
//! Sources start at once and do not wait for each other: hints of the application, the
//! address book, mDNS (only with `"mdns": {"ask": true}`, quiet for 10 min after a search
//! without answer), pkarr (relays in `pkarr`, 5 s), `$lookup` at up to 3 connected peers
//! (relays first, then the oldest connections; 5 s). Each source is a function
//! `peer → future of addresses`; what it returns, or passes on before its end, joins the
//! running race at once.
//!
//! The race ("race with supply"): addresses not yet started wait in classes, (0) hints of the
//! application in their order, (1) LAN (also loopback and local paths), (2) other direct
//! ones, (3) over a relay with an open connection to it, (4) over other relays. Within a class
//! IPv6 first, then IPv4 and IPv6 in turn (RFC 8305); on the same IP address QUIC before TCP, unless
//! it did not get through lately (PLANUNG QU4k). Attempt i starts 250 ms after attempt
//! i−1, or at once when none is running; an attempt over a relay starts at the earliest 500 ms
//! after the first direct one. The first complete handshake wins; dropping the race aborts
//! all attempts and sources. When a path over a relay wins, the direct attempts already
//! started may run on to their handshake deadline: one that succeeds then is handed over
//! (`late`, PLANUNG VM6a), and the pool prefers it to the relayed one.
//!
//! Same in TS (`discover.ts`) and Go (`discover.go`).

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::Poll;
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::time::Instant;

use crate::addrrecord::get_address_record;
use crate::cbor::Value;
use crate::connmgr::{ConnectError, DialHow};
use crate::dht_switch::active_dht;
use crate::dial_limits::{acquire_dial_unless, take_dial_ip};
use crate::guests::tells_more;
use crate::identity::PeerId;
use crate::lookup::{
    Lookup, SCOPE_LOCAL, SCOPE_MULTICAST, SCOPE_PUBLIC, SCOPE_UNSPECIFIED, addr_scope,
    dialable_foreign_addrs, lookup_peer, take_lookup_result,
};
use crate::mdns::{MdnsFindOptions, NetKeys, find_mdns, net_key};
use crate::multiaddr::{
    DialError, DialOptions, HAPPY_EYEBALLS_DELAY, MA_DNS6, MA_IP6, RelayFn, dial_attempt,
    dial_fault, multiaddr_components, relay_base,
};
use crate::node_keys::{active_key, search_keys};
use crate::pkarr_relay::find_pkarr;
use crate::pool::{local_conn, pool_peek};
use crate::proxy::ProxySetting;
use crate::punch::NodeParts;
use crate::quic_dial::{QuicDialing, place_addr, quic_won};
use crate::quic_node::quic_dialing;
use crate::rpc::RpcConn;
use crate::transport::{OLDER_KEYS_TRIED, SecureConn};

/// What a source returns: addresses, empty on errors; dropping it aborts the source.
pub type SourceFuture = Pin<Box<dyn Future<Output = Vec<Vec<u8>>> + Send>>;
/// Passes addresses on at once, before the source is through.
pub type MoreAddrs = Arc<dyn Fn(Vec<Vec<u8>>) + Send + Sync>;
/// A source of addresses (VM4).
pub type AddrSource = Box<dyn Fn(&PeerId, MoreAddrs) -> SourceFuture + Send + Sync>;
/// Tells whether a connection to the relay is open (class 3 instead of 4).
pub type OpenRelay = Arc<dyn Fn(&PeerId) -> bool + Send + Sync>;
/// Reports a started address (tests).
pub type OnStart = Box<dyn Fn(&[u8]) + Send + Sync>;
/// Takes a direct connection that came after a relay path won (VM6a).
pub type Late<T> = Arc<dyn Fn(T) + Send + Sync>;
/// Clock in milliseconds since 1970 (PLANUNG VM20).
pub type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;
/// Filter for addresses from foreign records (SPEC 2).
pub type ForeignFilter = Arc<dyn Fn(&[Vec<u8>]) -> Vec<Vec<u8>> + Send + Sync>;

/// Classes of the race (VM5); a smaller one starts first.
pub const DIAL_CLASS_HINT: usize = 0;
/// Direct addresses that are not public (LAN, loopback and the like).
pub const DIAL_CLASS_LAN: usize = 1;
/// Direct public addresses.
pub const DIAL_CLASS_DIRECT: usize = 2;
/// Addresses over a relay to which a connection is already open.
pub const DIAL_CLASS_OPEN_RELAY: usize = 3;
/// Addresses over a relay without an open connection to it.
pub const DIAL_CLASS_RELAY: usize = 4;
/// An attempt over a relay starts at the earliest this long after the first direct one (VM5).
pub const RELAY_AFTER_DIRECT: Duration = Duration::from_millis(500);
/// While the node asks by mDNS and has no direct address yet, the first attempt over a relay waits
/// this long: the answer from the LAN usually comes sooner (PLANUNG 4f.8, finding 11).
pub const RELAY_AFTER_MDNS: Duration = Duration::from_millis(100);
/// Deadline of pkarr and `$lookup` per question (VM4).
pub const SOURCE_TIMEOUT: Duration = Duration::from_secs(5);
/// Deadline of the search in the own DHT (DH15).
pub const DHT_SOURCE_TIMEOUT: Duration = Duration::from_secs(10);
/// Deadline of the search in the Mainline DHT (DH24).
pub const MAINLINE_SOURCE_TIMEOUT: Duration = Duration::from_secs(15);
/// After an mDNS search without answer, no further one for the same peer this long (VM22).
pub const MDNS_QUIET: Duration = Duration::from_secs(10 * 60);
/// `$lookup` at most at this many connected peers (VM4).
pub const LOOKUP_PEERS: usize = 3;
/// How long an mDNS question waits for an answer by default.
pub const MDNS_ASK_TIMEOUT: Duration = Duration::from_secs(3);

/// Class of an address (VM5); `open_relay` tells whether a connection to the relay is open.
pub fn dial_class(a: &[u8], hint: bool, open_relay: &dyn Fn(&PeerId) -> bool) -> usize {
    if let Some((_, relay)) = relay_base(a) {
        return if open_relay(&relay) {
            DIAL_CLASS_OPEN_RELAY
        } else {
            DIAL_CLASS_RELAY
        };
    }
    if hint {
        DIAL_CLASS_HINT
    } else if addr_scope(a) == SCOPE_PUBLIC {
        DIAL_CLASS_DIRECT
    } else {
        DIAL_CLASS_LAN
    }
}

/// Is the address an IPv6 one (`ip6` or `dns6` first)?
pub fn addr_is_ip6(a: &[u8]) -> bool {
    multiaddr_components(a)
        .ok()
        .and_then(|c| c.first().map(|f| f.code == MA_IP6 || f.code == MA_DNS6))
        .unwrap_or(false)
}

/// Addresses of one class not yet started.
pub struct QueueClass {
    pub v6: VecDeque<Vec<u8>>,
    pub v4: VecDeque<Vec<u8>>,
    pub next6: bool,
}

/// Addresses not yet started, by class (VM5).
pub struct DialQueue {
    pub classes: [QueueClass; 5],
    pub seen: HashSet<Vec<u8>>,
    pub open_relay: Option<OpenRelay>,
    /// On the same IP address TCP begins, not QUIC (QU4k).
    pub tcp_first: bool,
}

/// Creates an empty queue; `open_relay` tells whether a connection to a relay is open,
/// without it every relay address is in [`DIAL_CLASS_RELAY`].
pub fn create_dial_queue(open_relay: Option<OpenRelay>) -> DialQueue {
    DialQueue {
        classes: std::array::from_fn(|_| QueueClass {
            v6: VecDeque::new(),
            v4: VecDeque::new(),
            next6: true,
        }),
        seen: HashSet::new(),
        open_relay,
        tcp_first: false,
    }
}

/// `queue_add` without what cannot be dialed: it is skipped (SPEC 2), so it is no attempt and holds up
/// no relay. Whether there was an address at all; why the first one was skipped goes into `last_err`.
fn add_dialable(
    q: &mut DialQueue,
    (quic, proxy): (Option<&QuicDialing>, &ProxySetting),
    addrs: &[Vec<u8>],
    hint: bool,
    last_err: &mut Option<DialError>,
) -> bool {
    let (mut fit, mut skipped) = (Vec::new(), false);
    for a in addrs {
        match dial_fault(a, quic, proxy) {
            Ok(()) => fit.push(a.clone()),
            Err(e) => {
                skipped = true;
                last_err.get_or_insert(DialError::Multiaddr(e));
            }
        }
    }
    queue_add(q, &fit, hint) > 0 || skipped
}

/// Adds addresses (hints in their order); duplicates fall away. Returns how many were new.
pub fn queue_add(q: &mut DialQueue, addrs: &[Vec<u8>], hint: bool) -> usize {
    let mut n = 0;
    for a in addrs {
        if !q.seen.insert(a.clone()) {
            continue;
        }
        let cls = match &q.open_relay {
            Some(f) => dial_class(a, hint, f.as_ref()),
            None => dial_class(a, hint, &|_| false),
        };
        let c = &mut q.classes[cls];
        // hints keep their order: one list
        let list = if cls != DIAL_CLASS_HINT && addr_is_ip6(a) {
            &mut c.v6
        } else {
            &mut c.v4
        };
        place_addr(list, a.clone(), q.tcp_first);
        n += 1;
    }
    n
}

/// The class and list (IPv6 or not) of the address that starts next.
fn pick(q: &DialQueue) -> Option<(usize, bool)> {
    q.classes.iter().enumerate().find_map(|(i, c)| {
        if c.v6.is_empty() && c.v4.is_empty() {
            return None;
        }
        Some((i, !c.v6.is_empty() && (c.next6 || c.v4.is_empty())))
    })
}

/// The address that starts next, without taking it.
pub fn queue_peek(q: &DialQueue) -> Option<&[u8]> {
    let (i, six) = pick(q)?;
    let c = &q.classes[i];
    (if six { &c.v6 } else { &c.v4 }).front().map(Vec::as_slice)
}

/// Takes the address that starts next.
pub fn queue_take(q: &mut DialQueue) -> Option<Vec<u8>> {
    let (i, six) = pick(q)?;
    let c = &mut q.classes[i];
    c.next6 = !six;
    if six {
        c.v6.pop_front()
    } else {
        c.v4.pop_front()
    }
}

/// Settings of `race_found`; `attempt` dials one address up to the complete handshake.
pub struct FindOptions<A, T> {
    /// Hints of the application, not filtered.
    pub hints: Vec<Vec<u8>>,
    /// Further sources, their addresses already filtered.
    pub sources: Vec<AddrSource>,
    pub attempt: A,
    pub open_relay: Option<OpenRelay>,
    /// `None`: `HAPPY_EYEBALLS_DELAY`.
    pub delay: Option<Duration>,
    /// `None`: `RELAY_AFTER_DIRECT`.
    pub relay_delay: Option<Duration>,
    /// Without a direct attempt, one over a relay starts at the earliest this long after the race.
    pub relay_hold: Duration,
    /// Reports each started address (tests).
    pub on_start: Option<OnStart>,
    /// A direct attempt that succeeds after a relay path has won (PLANUNG VM6a). With it,
    /// the direct attempts already started run on up to their handshake deadline instead of
    /// being aborted; without it a late winner is closed (SPEC 2).
    pub late: Option<Late<T>>,
    /// Further hints while the race runs, e.g. from another caller.
    pub more: Option<mpsc::Receiver<Vec<Vec<u8>>>>,
    /// As in `DialOptions`: they decide which addresses can be dialed, and the order of QUIC and TCP.
    pub quic: Option<QuicDialing>,
    pub proxy: ProxySetting,
}

/// Collects addresses from all sources and dials them in the race with supply (VM3–VM5).
/// Fails with `NoAddress` when nothing was found, otherwise with the last error, once all
/// sources have answered and no attempt runs. Dropping the future aborts everything that
/// has not been handed to `late`. Needs a Tokio runtime.
pub async fn race_found<T, F, A>(peer: &PeerId, mut o: FindOptions<A, T>) -> Result<T, ConnectError>
where
    A: Fn(Vec<u8>) -> F,
    F: Future<Output = Result<T, DialError>> + Send + 'static,
    T: Send + 'static,
{
    let delay = o.delay.unwrap_or(HAPPY_EYEBALLS_DELAY);
    let relay_delay = o.relay_delay.unwrap_or(RELAY_AFTER_DIRECT);
    let mut q = create_dial_queue(o.open_relay.clone());
    q.tcp_first = o.quic.as_ref().is_some_and(|q| q.tcp_first);
    let mut last_err: Option<DialError> = None;
    let mut joined = o.more.take();
    let how = (o.quic.as_ref(), &o.proxy);
    let mut found = add_dialable(&mut q, how, &o.hints, true, &mut last_err);
    let (tx, mut supply) = mpsc::unbounded_channel();
    let more: MoreAddrs = Arc::new(move |addrs| {
        let _ = tx.send(addrs);
    });
    let mut sources: Vec<SourceFuture> = o.sources.iter().map(|s| s(peer, more.clone())).collect();
    // each with whether it goes over a relay and its place in `started`
    let mut running: Vec<(Pin<Box<F>>, bool, usize)> = Vec::new();
    let mut started: Vec<Vec<u8>> = Vec::new();
    let mut last_start: Option<Instant> = None;
    let mut first_direct: Option<Instant> = None;
    let mut last_direct: Option<Instant> = None;
    let held = Instant::now() + o.relay_hold;
    let mut timer = Box::pin(tokio::time::sleep(Duration::ZERO));
    std::future::poll_fn(|cx| {
        loop {
            let mut i = 0;
            while i < sources.len() {
                match sources[i].as_mut().poll(cx) {
                    Poll::Ready(addrs) => {
                        drop(sources.swap_remove(i));
                        found |= add_dialable(&mut q, how, &addrs, false, &mut last_err);
                    }
                    Poll::Pending => i += 1,
                }
            }
            // after the sources: what one passed on before its end is here
            while let Poll::Ready(Some(addrs)) = supply.poll_recv(cx) {
                found |= add_dialable(&mut q, how, &addrs, false, &mut last_err);
            }
            if let Some(joined) = &mut joined {
                while let Poll::Ready(Some(hints)) = joined.poll_recv(cx) {
                    found |= add_dialable(&mut q, how, &hints, true, &mut last_err);
                }
            }
            let mut i = 0;
            while i < running.len() {
                match running[i].0.as_mut().poll(cx) {
                    Poll::Ready(Ok(c)) => {
                        // after a relay winner the direct ones run on (VM6a); the others are
                        // dropped: aborted, a finished one closed (SPEC 2)
                        let (_, relay, at) = running[i];
                        quic_won(o.quic.as_ref(), &started[..at], &started[at]);
                        if let (true, Some(late)) = (relay, &o.late) {
                            let direct = std::mem::take(&mut running).into_iter();
                            let direct = direct.filter(|r| !r.1).map(|r| (r.0, r.2));
                            let (quic, started) = (o.quic.clone(), std::mem::take(&mut started));
                            let late = late.clone();
                            run_late(direct, move |at, c| {
                                quic_won(quic.as_ref(), &started[..at], &started[at]);
                                late(c);
                            });
                        }
                        return Poll::Ready(Ok(c));
                    }
                    Poll::Ready(Err(e)) => {
                        let less = matches!((&last_err, &e),
                            (Some(DialError::Transport(a)), DialError::Transport(b)) if !tells_more(a, b));
                        if !less {
                            last_err = Some(e);
                        }
                        drop(running.swap_remove(i));
                    }
                    Poll::Pending => i += 1,
                }
            }
            let Some(a) = queue_peek(&q) else {
                if running.is_empty() && sources.is_empty() {
                    return Poll::Ready(Err(match last_err.take() {
                        Some(DialError::Limit(m)) if found => ConnectError::Limit(m),
                        Some(e) if found => ConnectError::Dial(Arc::new(e)),
                        _ => ConnectError::NoAddress,
                    }));
                }
                return Poll::Pending;
            };
            let now = Instant::now();
            let relay = relay_base(a).is_some();
            // a direct one never waits for one over a relay
            let (last, waits) = match relay {
                true => (last_start, !running.is_empty()),
                false => (last_direct, running.iter().any(|r| !r.1)),
            };
            let mut at = last.filter(|_| waits).map_or(now, |t| t + delay);
            if relay {
                at = at.max(first_direct.map_or(held, |f| f + relay_delay));
            }
            if at > now {
                timer.as_mut().reset(at);
                if timer.as_mut().poll(cx).is_pending() {
                    return Poll::Pending;
                }
                continue;
            }
            let a = queue_take(&mut q).expect("peeked");
            last_start = Some(now);
            if !relay {
                first_direct.get_or_insert(now);
                last_direct = Some(now);
            }
            if let Some(f) = &o.on_start {
                f(&a);
            }
            started.push(a.clone());
            running.push((Box::pin((o.attempt)(a)), relay, started.len() - 1));
        }
    })
    .await
}

/// Lets direct attempts run on after a relay path won and hands each one that succeeds to
/// `late` with its place among the started ones (VM6a).
fn run_late<T, F>(
    rest: impl Iterator<Item = (Pin<Box<F>>, usize)>,
    late: impl Fn(usize, T) + Send + 'static,
) where
    F: Future<Output = Result<T, DialError>> + Send + 'static,
    T: Send + 'static,
{
    let mut rest: Vec<(Pin<Box<F>>, usize)> = rest.collect();
    if rest.is_empty() {
        return;
    }
    tokio::spawn(std::future::poll_fn(move |cx| {
        rest.retain_mut(|(f, at)| match f.as_mut().poll(cx) {
            Poll::Ready(Ok(c)) => {
                late(*at, c);
                false
            }
            Poll::Ready(Err(_)) => false,
            Poll::Pending => true,
        });
        if rest.is_empty() {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    }));
}

/// mDNS questions (VM22); `quiet`: peer → no question until (ms of the clock).
pub struct MdnsAsk {
    /// the network key that applies at the moment
    pub k_net: Arc<dyn Fn() -> Vec<u8> + Send + Sync>,
    pub quiet: Arc<Mutex<HashMap<PeerId, u64>>>,
    /// unicast instead of the group (tests)
    pub to: Option<SocketAddr>,
    /// `None`: `MDNS_ASK_TIMEOUT`.
    pub timeout: Option<Duration>,
}

/// Does a question by mDNS for `peer` go out now? Not for a while after one without answer (VM22).
fn mdns_asks(quiet: &Mutex<HashMap<PeerId, u64>>, peer: &PeerId, now: u64) -> bool {
    now >= quiet.lock().unwrap().get(peer).copied().unwrap_or(0)
}

/// pkarr relays with the network keys to look under, in their order.
pub struct PkarrAsk {
    pub relays: Vec<String>,
    pub k_nets: NetKeys,
    /// As in node.json (3.1); `None`: from the environment.
    pub proxy: ProxySetting,
}

/// What the sources of a node need (VM4).
pub struct SourceDeps {
    /// The node's address book (`Lookup::book`).
    pub book: Arc<Lookup>,
    pub now: Clock,
    pub foreign: ForeignFilter,
    /// Only with `mdns.ask`.
    pub mdns: Option<MdnsAsk>,
    /// Only with `connect.pkarr` and relays in `pkarr`.
    pub pkarr: Option<PkarrAsk>,
    /// Only with `connect.pkarr` and `"mainline"` on (PLANUNG DH24).
    pub mainline: Option<MainlineAsk>,
    /// Connections for `$lookup`, in their order (relays, then the oldest); only with
    /// `connect.lookup`.
    pub lookup: Vec<RpcConn>,
    /// Only with `"dht"` on (PLANUNG DH15).
    pub dht: Option<DhtAsk>,
}

/// Searches in the own DHT; the callback gets each better record at once.
pub type DhtAsk = Arc<
    dyn Fn(PeerId, crate::dht_lookup::DhtFound) -> Pin<Box<dyn Future<Output = ()> + Send>>
        + Send
        + Sync,
>;

/// Searches in the Mainline DHT; the callback gets the addresses of each better entry at once.
pub type MainlineAsk = Arc<
    dyn Fn(
            PeerId,
            crate::mainline_lookup::MainlineFound,
        ) -> Pin<Box<dyn Future<Output = ()> + Send>>
        + Send
        + Sync,
>;

/// The sources after the hints (VM4): address book, mDNS, pkarr per relay, Mainline DHT, `$lookup`
/// per peer, own DHT.
pub fn addr_sources(d: SourceDeps) -> Vec<AddrSource> {
    let mut sources: Vec<AddrSource> = Vec::new();
    {
        let (book, now, foreign) = (d.book.clone(), d.now.clone(), d.foreign.clone());
        sources.push(Box::new(move |peer, _| {
            let addrs = get_address_record(&mut book.book.lock().unwrap(), peer, now())
                .map(|(_, r)| r.addrs)
                .unwrap_or_default();
            let r = foreign(&addrs);
            Box::pin(async move { r })
        }));
    }
    if let Some(m) = d.mdns {
        let (m, now) = (Arc::new(m), d.now.clone());
        sources.push(Box::new(move |peer, more| {
            let (m, now, peer) = (m.clone(), now.clone(), peer.clone());
            Box::pin(async move {
                let t = now();
                if !mdns_asks(&m.quiet, &peer, t) {
                    return vec![]; // asked without answer not long ago
                }
                let o = MdnsFindOptions {
                    k_net: (m.k_net)(),
                    peer: peer.clone(),
                    to: m.to,
                    timeout: m.timeout.unwrap_or(MDNS_ASK_TIMEOUT),
                    now_ms: Some(t),
                    found: Some(Arc::new(move |addrs: &[Vec<u8>]| more(addrs.to_vec()))),
                };
                let Ok(r) = find_mdns(o).await else {
                    return vec![];
                };
                let mut quiet = m.quiet.lock().unwrap();
                if r.is_empty() {
                    quiet.insert(peer, now() + MDNS_QUIET.as_millis() as u64);
                } else {
                    quiet.remove(&peer);
                }
                vec![] // `more` has them already
            })
        }));
    }
    let pkarr = d.pkarr.map(|p| {
        let (k_nets, proxy) = (p.k_nets, p.proxy);
        let own = move |r| (r, k_nets.clone(), proxy.clone());
        p.relays.into_iter().map(own)
    });
    for (relay, k_nets, proxy) in pkarr.into_iter().flatten() {
        let (now, foreign) = (d.now.clone(), d.foreign.clone());
        sources.push(Box::new(move |peer, _| {
            let (relay, k_nets, at) = (relay.clone(), k_nets(), now());
            let (foreign, peer, proxy) = (foreign.clone(), peer.clone(), proxy.clone());
            Box::pin(async move {
                let found = find_pkarr(&relay, &peer, &k_nets, at, &proxy);
                match tokio::time::timeout(SOURCE_TIMEOUT, found).await {
                    Ok(Ok(addrs)) => foreign(&addrs),
                    _ => vec![],
                }
            })
        }));
    }
    if let Some(ask) = d.mainline {
        let foreign = d.foreign.clone();
        sources.push(Box::new(move |peer, more| {
            let foreign = foreign.clone();
            let found = Arc::new(move |addrs: &[Vec<u8>]| more(foreign(addrs)));
            let search = ask(peer.clone(), found);
            Box::pin(async move {
                let _ = tokio::time::timeout(MAINLINE_SOURCE_TIMEOUT, search).await;
                vec![]
            })
        }));
    }
    for c in d.lookup.into_iter().take(LOOKUP_PEERS) {
        let (book, now, foreign) = (d.book.clone(), d.now.clone(), d.foreign.clone());
        sources.push(Box::new(move |peer, _| {
            let (c, book, now, foreign, peer) = (
                c.clone(),
                book.clone(),
                now.clone(),
                foreign.clone(),
                peer.clone(),
            );
            Box::pin(async move {
                let Ok(Ok(recs)) =
                    tokio::time::timeout(SOURCE_TIMEOUT, lookup_peer(&c, &peer)).await
                else {
                    return vec![];
                };
                let recs = Value::Array(recs.into_iter().map(Value::Bytes).collect());
                // also into the address book
                let r = take_lookup_result(&mut book.book.lock().unwrap(), &peer, &recs, now());
                r.map(|r| foreign(&r.addrs)).unwrap_or_default()
            })
        }));
    }
    if let Some(ask) = d.dht {
        let (book, now, foreign) = (d.book.clone(), d.now.clone(), d.foreign.clone());
        sources.push(Box::new(move |peer, more| {
            let (book, now, foreign) = (book.clone(), now.clone(), foreign.clone());
            let of = peer.clone();
            // each better record joins the race: a server may still have the one before the peer
            // moved (PLANUNG KU10)
            let found = Arc::new(move |record: &[u8]| {
                let recs = Value::Array(vec![Value::Bytes(record.to_vec())]);
                // also into the address book
                let r = take_lookup_result(&mut book.book.lock().unwrap(), &of, &recs, now());
                if let Some(r) = r {
                    more(foreign(&r.addrs));
                }
            });
            let search = ask(peer.clone(), found);
            Box::pin(async move {
                let _ = tokio::time::timeout(DHT_SOURCE_TIMEOUT, search).await;
                vec![]
            })
        }));
    }
    sources
}

/// What a running node needs to find a peer (from node.json and `RunOptions`).
pub(crate) struct NodeFind {
    pub(crate) now: Clock,
    pub(crate) quiet: Arc<Mutex<HashMap<PeerId, u64>>>,
    /// `mdns.ask`
    pub(crate) mdns: bool,
    pub(crate) mdns_to: Option<SocketAddr>,
    pub(crate) mdns_timeout: Option<Duration>,
    /// the relays in `pkarr` with `connect.pkarr`, not in metadata level 2
    pub(crate) pkarr: Vec<String>,
    /// `connect.pkarr`: also look in the Mainline DHT, if it is on
    pub(crate) mainline: bool,
    /// `connect.lookup`
    pub(crate) lookup: bool,
    /// the relays of `"relay": {"use"}`, asked first
    pub(crate) relay_peers: Vec<PeerId>,
    /// tests: also loopback addresses from foreign records
    pub(crate) dial_loopback: bool,
}

/// Where the node looks for a peer's addresses (4f.3, PLANUNG VM4, VM22), from node.json.
pub(crate) fn node_find_settings(
    c: &crate::config::NodeConfigFile,
    opts: &crate::run::RunOptions,
) -> crate::discover::NodeFind {
    let now = opts.now.clone().unwrap_or_else(|| {
        Arc::new(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_millis() as u64)
        })
    });
    let test = opts.mdns_test.clone().unwrap_or_default();
    crate::discover::NodeFind {
        now,
        quiet: Arc::default(),
        mdns: c.mdns.ask,
        mdns_to: test.to,
        mdns_timeout: test.timeout_ms.map(std::time::Duration::from_millis),
        pkarr: if c.connect.as_ref().is_some_and(|k| k.pkarr) && c.metadata != 2 {
            c.pkarr.clone()
        } else {
            Vec::new()
        },
        mainline: c.connect.as_ref().is_some_and(|k| k.pkarr),
        lookup: c.connect.as_ref().is_some_and(|k| k.lookup),
        relay_peers: c
            .relay_use
            .iter()
            .filter_map(|t| crate::multiaddr::parse_multiaddr(t).ok())
            .filter_map(|a| crate::multiaddr::relay_base(&a).map(|(_, r)| r))
            .collect(),
        dial_loopback: opts.dial_loopback,
    }
}

/// The node's settings for its own dials: tokens for relays, proxy, relays over an open
/// connection (8.7, 3.1, VM6c), QUIC to `peer`.
pub(crate) fn node_dial_options(p: &NodeParts, peer: &PeerId) -> DialOptions {
    let mgr = p.mgr.clone();
    let relay: RelayFn = Arc::new(move |base, relay| {
        let mgr = mgr.clone();
        Box::pin(async move { crate::connmgr::manager_relay(&mgr, relay, vec![base]).await })
    });
    DialOptions {
        tokens_for: Some(crate::invites::held_for_fn(&p.setup)),
        proxy: p.setup.proxy.clone(),
        relay: Some(relay),
        quic: (p.quic.as_ref()).map(|q| quic_dialing(q, &p.mgr, peer)),
        ..Default::default()
    }
}

/// Connections for `$lookup`: per connected peer the preferred one, not over the local
/// transport; relays first, then by age of the connection (VM4).
fn lookup_conns(p: &NodeParts, peer: &PeerId, relays: &[PeerId]) -> Vec<RpcConn> {
    let records: Vec<RpcConn> = p
        .admin
        .conns
        .lock()
        .unwrap()
        .conns
        .iter()
        .map(|r| r.conn.clone())
        .collect();
    let mut seen = HashSet::from([peer.clone()]);
    let mut peers = Vec::new();
    for c in records {
        let Some(k) = c.peer.clone() else { continue };
        if seen.contains(&k) {
            continue;
        }
        let Some(best) = pool_peek(&p.mgr.pool, &k) else {
            continue;
        };
        if local_conn(&best) {
            continue;
        }
        seen.insert(k);
        peers.push(best);
    }
    let is_relay = |c: &RpcConn| c.peer.as_ref().is_some_and(|k| relays.contains(k));
    let (mut out, others): (Vec<RpcConn>, Vec<RpcConn>) = peers.into_iter().partition(is_relay);
    out.extend(others);
    out
}

/// Finds `peer` for the connection manager (VM3–VM5): the hints and, with `search`, the
/// sources of node.json, dialed in the race with supply. Own connections count for
/// `connections` and `connectionsPerPeer`; with `slot` each attempt takes a place among
/// `limits.dials`, and each direct one counts for `limits.dialsPerIp` (VM17). A direct
/// connection that comes after a relay path won goes into the node as well (VM6a).
pub(crate) async fn node_find(
    p: &Arc<NodeParts>,
    f: &NodeFind,
    peer: PeerId,
    hints: Vec<Vec<u8>>,
    how: DialHow,
) -> Result<SecureConn, ConnectError> {
    // own connections count for connections and connectionsPerPeer: none dialed beyond (VM17)
    if !crate::limits::own_conn_allowed(&p.shared.gate, &peer) {
        return Err(ConnectError::Limit("connection limit reached"));
    }
    let foreign: ForeignFilter = if f.dial_loopback {
        Arc::new(|a: &[Vec<u8>]| {
            a.iter()
                .filter(|x| {
                    ![SCOPE_UNSPECIFIED, SCOPE_MULTICAST, SCOPE_LOCAL].contains(&addr_scope(x))
                })
                .cloned()
                .collect()
        })
    } else {
        Arc::new(|a: &[Vec<u8>]| dialable_foreign_addrs(a))
    };
    let (keys, all) = (p.setup.keys.clone(), p.setup.keys.clone());
    let asks = how.search && f.mdns && mdns_asks(&f.quiet, &peer, (f.now)());
    let relay_hold = if asks {
        RELAY_AFTER_MDNS
    } else {
        Duration::ZERO
    };
    let sources = if how.search {
        addr_sources(SourceDeps {
            book: p.setup.lookup.clone(),
            now: f.now.clone(),
            foreign,
            mdns: f.mdns.then(|| MdnsAsk {
                k_net: Arc::new(move || net_key(&active_key(&keys))),
                quiet: f.quiet.clone(),
                to: f.mdns_to,
                timeout: f.mdns_timeout,
            }),
            pkarr: (!f.pkarr.is_empty()).then(|| PkarrAsk {
                relays: f.pkarr.clone(),
                k_nets: Arc::new(move || search_keys(&all, OLDER_KEYS_TRIED)),
                proxy: p.setup.proxy.clone(),
            }),
            mainline: p.admin.mainline.get().filter(|_| f.mainline).map(|m| {
                let (s, keys) = (m.run.service.clone(), p.setup.keys.clone());
                let ask: MainlineAsk = Arc::new(move |peer, found| {
                    let (s, k_net) = (s.clone(), net_key(&active_key(&keys)));
                    Box::pin(async move {
                        let found = Some(found);
                        crate::mainline_lookup::mainline_lookup(&s, &k_net, &peer, found).await;
                    })
                });
                ask
            }),
            lookup: if f.lookup {
                lookup_conns(p, &peer, &f.relay_peers)
            } else {
                Vec::new()
            },
            dht: p.admin.dht.get().map(|d| {
                let d = d.clone();
                let ask: DhtAsk = Arc::new(move |peer, found| {
                    let s = active_dht(&d).service.clone();
                    Box::pin(async move {
                        crate::dht_lookup::dht_lookup(&s, &peer, Some(found)).await;
                    })
                });
                ask
            }),
        })
    } else {
        Vec::new()
    };
    let hello = Arc::new(crate::punch::own_hello(p, &peer));
    let opts = Arc::new(node_dial_options(p, &peer));
    let (quic, proxy) = (opts.quic.clone(), opts.proxy.clone());
    let pool = p.mgr.pool.clone();
    let limits = p.dial_limits.clone();
    // attempts own what they need: direct ones may outlive the race (VM6a)
    let (setup, target) = (p.setup.clone(), peer.clone());
    let (slot, waive) = (how.slot, how.waive);
    let attempt = move |a: Vec<u8>| {
        let (setup, target, hello, opts) =
            (setup.clone(), target.clone(), hello.clone(), opts.clone());
        let (limits, waive) = (limits.clone(), waive.clone());
        async move {
            // a relay attempt counts once: its dial to the relay takes no place of its own
            let _slot = match slot {
                true => acquire_dial_unless(&limits, waive).await,
                false => None,
            };
            // over a relay the dial to the relay itself counts its IP
            if relay_base(&a).is_none() && !take_dial_ip(&limits, &a) {
                return Err(DialError::Limit(
                    "too many attempts to this IP in the last minute",
                ));
            }
            let cfg = crate::HandshakeConfig {
                remote: Some(&target),
                ..setup.handshake
            };
            match dial_attempt(&a, &cfg, &hello, &opts) {
                Ok(t) => t.await.map_err(DialError::Transport),
                Err(e) => Err(DialError::Multiaddr(e)),
            }
        }
    };
    let weak = Arc::downgrade(p);
    let late: Late<SecureConn> = Arc::new(move |sc| {
        // a closed node closes it (its pool is closed); without the node it is dropped
        if let Some(p) = weak.upgrade() {
            crate::run::adopt(&p, sc);
        }
    });
    let o = FindOptions {
        hints,
        sources,
        attempt,
        open_relay: Some(Arc::new(move |r: &PeerId| pool_peek(&pool, r).is_some())),
        delay: None,
        relay_delay: None,
        relay_hold,
        on_start: None,
        late: Some(late),
        more: how.more,
        quic,
        proxy,
    };
    race_found(&peer, o).await
}
