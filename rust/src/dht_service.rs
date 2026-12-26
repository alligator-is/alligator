//! UDP service of the own DHT (SPEC 2.3, PLANUNG DH2, DH3, DH5, DH6, DH10, DH11, DH16): sends
//! requests of the node, matches their answers, keeps the routing table (`dht_table`) and, as
//! server, answers the requests of others from the table and the store (`dht_store`).
//!
//! - One request, one answer, no handshake; nothing is ever sent again. A packet that is not
//!   exactly right is dropped without an answer.
//! - A server signs its answers, names itself in its requests and stores entries. A client only
//!   asks: it answers nothing, names nothing and stores nothing.
//! - Whoever is named, by itself or by another, gets a `ping` first and comes into the table
//!   only with its signed answer; with `verify` it must also be verified (`dht_verify`).
//! - Around a switch of the network key (2.6) a node has one service per key on the same port:
//!   what a packet opens with says whose it is.
//!
//! Searches are in `dht_lookup`, publishing and start contacts in `dht_run`. Same behaviour as
//! `js/src/dht-service.ts` and `go/dht_service.go`.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::net::UdpSocket;
use tokio::sync::{Semaphore, mpsc, oneshot};
use tokio::task::JoinHandle;

use crate::dht_entry::{
    DhtEntry, DhtError, decode_dht_entry, dht_node_id, dht_packet_key, dht_target,
    encode_dht_entry, verify_dht_entry,
};
use crate::dht_guard::{
    DhtGuard, DhtGuardLimits, DhtVerdict, create_dht_guard, dht_admit, dht_admit_ping,
    dht_admit_store, dht_guard_sweep,
};
use crate::dht_lookup::DHT_SEARCHES;
use crate::dht_message::{
    DHT_MAX_CONTACTS, DHT_RESULTS, DhtAnswer, DhtContact, DhtMessage, DhtQuery, DhtReply,
    DhtRequest, DhtSender, create_dht_answer, decode_dht_message, dht_packet_nonce,
    encode_dht_answer, encode_dht_request, open_dht_packet, seal_dht_packet, verify_dht_answer,
};
use crate::dht_store::{
    DHT_MAX_STORED, DHT_MAX_STORED_PER_IP, DhtPut, DhtStore, DhtStoreResult, create_dht_store,
    dht_net_of, dht_store_get, dht_store_put, dht_store_sweep,
};
use crate::dht_table::{
    DhtNode, DhtTable, DhtTableOptions, create_dht_table, dht_answered, dht_candidate,
    dht_closer_count, dht_contact_of, dht_failed, dht_nearest, dht_remove,
};
use crate::dht_verify::{
    DhtVerify, DhtVerifyOptions, create_dht_verify, dht_check, dht_paused, dht_prune,
    dht_start_check, dht_verified, dht_verified_count, dht_verify_forget,
};
use crate::discover::Clock;
use crate::identity::{Identity, PeerId, create_identity};
use crate::limits::ip_key;
use crate::lookup::{SCOPE_LOOPBACK, ip_scope};
use crate::quic_socket::DhtPackets;

/// How long a request waits for its answer.
pub const DHT_TIMEOUT: Duration = Duration::from_secs(2);
/// How often a server drops expired entries.
pub const DHT_SWEEP: Duration = Duration::from_secs(60);
/// A server that becomes client keeps the entries for others this long. After a network change
/// its reachability is unknown for a short time (12.2); back in time, it still has them.
pub const DHT_KEEP_STORE_MS: u64 = 600_000;
/// A request from an address the node itself has asked within this time says nothing about its
/// firewall.
pub const DHT_SOLICITED_MS: u64 = 300_000;
/// So many nodes wait at most for a `ping` that the limit has put off; beyond, it is left out.
pub const DHT_PINGS_LATER: usize = 64;
/// Attempts to find one free port for all addresses.
const PORT_TRIES: usize = 10;
/// Larger than any packet of the DHT; what is longer is cut or an error, and dropped.
const READ_BUFFER: usize = 2048;
/// So many errors in a row are single packets; beyond, reading pauses a little.
const READ_ERRORS: usize = 100;

/// What `start_dht` needs.
pub struct DhtServiceOptions {
    pub identity: Identity,
    /// Network key, `net_key(app_key)`.
    pub k_net: Vec<u8>,
    /// IPs to listen on (`dht_listen_ips`); empty: every address, IPv6 only if there is any.
    pub ips: Vec<IpAddr>,
    /// UDP port, the same on every IP; 0: any.
    pub port: u16,
    /// Take any port if `port` is not available (`"port": null`); otherwise that is an error.
    pub or_any_port: bool,
    /// Whether the node is a server now (DH2); asked every time it matters.
    pub server: Arc<dyn Fn() -> bool + Send + Sync>,
    /// Own TCP port for `ping`.
    pub tcp_port: Option<u16>,
    /// Take private addresses too (`"scope": "lan"`).
    pub lan: bool,
    /// Public contacts per /24 or /48 and bucket; 0 = no limit.
    pub per_subnet: usize,
    /// Separate paths of every search, 1 to 4 (`dht_search`).
    pub paths: usize,
    /// Take only contacts that have shown a token (`dht_verify`); `None`: everyone.
    pub verify: Option<DhtVerifyOptions>,
    /// Requests per IP and second, `store` per IP and minute.
    pub limits: DhtGuardLimits,
    /// Entries for others in total; 0 = none.
    pub entries: usize,
    /// Tests: Unix time in ms.
    pub now: Option<Clock>,
    /// Tests: clock in ms that is never set back.
    pub clock: Option<Clock>,
    /// Tests: another deadline than `DHT_TIMEOUT`.
    pub timeout: Option<Duration>,
}

/// Options with the defaults of node.json: any port on every address, always a server.
pub fn dht_service_options(identity: Identity, k_net: Vec<u8>) -> DhtServiceOptions {
    DhtServiceOptions {
        identity,
        k_net,
        ips: Vec::new(),
        port: 0,
        or_any_port: false,
        server: Arc::new(|| true),
        tcp_port: None,
        lan: false,
        per_subnet: crate::dht_table::DHT_PER_SUBNET,
        paths: 1,
        verify: None,
        limits: DhtGuardLimits::default(),
        entries: DHT_MAX_STORED,
        now: None,
        clock: None,
        timeout: None,
    }
}

/// Where a request goes. Without `peer_id` the first valid answer counts, whoever signed it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DhtAddress {
    pub ip: IpAddr,
    pub port: u16,
    pub peer_id: Option<PeerId>,
}

/// Why a request got no answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DhtAskError {
    /// No answer in time.
    Timeout,
    /// The answer is not valid.
    Answer,
    /// The node is closed.
    Closed,
    /// No socket for this address.
    Address,
    /// The request cannot be encoded.
    Request(DhtError),
}

impl fmt::Display for DhtAskError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DhtAskError::Timeout => f.write_str("DHT: no answer in time"),
            DhtAskError::Answer => f.write_str("DHT: the answer is not valid"),
            DhtAskError::Closed => f.write_str("DHT: the node is closed"),
            DhtAskError::Address => f.write_str("DHT: no socket for this address"),
            DhtAskError::Request(e) => write!(f, "DHT: {e}"),
        }
    }
}

impl std::error::Error for DhtAskError {}

type Outcome = Result<DhtAnswer, DhtAskError>;

/// An open request: where it went and what must come back.
struct Open {
    addr: SocketAddr,
    kind: &'static str,
    /// The message as sent: the signature of the answer covers it.
    request: Vec<u8>,
    peer_id: Option<PeerId>,
    done: oneshot::Sender<Outcome>,
}

/// A socket on one address.
#[derive(Clone)]
struct Bound {
    socket: Arc<UdpSocket>,
    ip: IpAddr,
}

/// The sockets of a node and the services on them, one per network key (2.6); the last one closes
/// them. Locked before the state of a service, never while that is locked.
#[derive(Default)]
struct Sharing {
    sockets: Vec<Bound>,
    services: Vec<Arc<DhtService>>,
    /// One per socket.
    readers: Vec<JoinHandle<()>>,
}

pub(crate) struct State {
    sockets: Vec<Bound>,
    sweep: Option<JoinHandle<()>>,
    pub(crate) table: DhtTable,
    /// Entries for others; a client loses them after `DHT_KEEP_STORE_MS`.
    store: DhtStore,
    /// Since when the node is client (clock), while it still has entries.
    client_since: Option<u64>,
    /// Addresses the node has asked, with the time (clock).
    asked: HashMap<SocketAddr, u64>,
    /// Unsolicited requests per minute of the clock, of the last hour.
    inbound: HashMap<u64, usize>,
    /// Time of the last search per bucket (clock).
    pub(crate) searched: HashMap<usize, u64>,
    /// Contacts (ID) that did not answer since somebody who counts last did.
    pub(crate) silent: HashSet<Vec<u8>>,
    guard: DhtGuard,
    open: HashMap<[u8; 8], Open>,
    /// Nodes with an open `ping`.
    pings: HashSet<(Vec<u8>, SocketAddr)>,
    /// Nodes whose `ping` the limit has put off, for `dht_ping_later`.
    pub(crate) later: HashMap<(Vec<u8>, SocketAddr), DhtNode>,
    /// Who has shown a token, only with `verify`.
    pub(crate) verify: Option<DhtVerify>,
    pub(crate) closed: bool,
}

/// The running service of a node; `close_dht` stops it.
pub struct DhtService {
    pub options: DhtServiceOptions,
    /// UDP port.
    pub port: u16,
    /// The wanted port that was not available, if `port` is another one.
    pub port_taken: Option<u16>,
    k_dht: [u8; 32],
    sharing: Arc<Mutex<Sharing>>,
    state: Mutex<State>,
    /// Places for own searches.
    pub(crate) searches: Semaphore,
}

/// The IPs for the DHT out of those the node listens on over TCP: each once (`::ffff:a.b.c.d` as
/// IPv4), and without those that `0.0.0.0` or `::` covers already.
pub fn dht_listen_ips(ips: impl IntoIterator<Item = IpAddr>) -> Vec<IpAddr> {
    let mut list: Vec<IpAddr> = Vec::new();
    for ip in ips {
        let ip = ip.to_canonical();
        if !list.contains(&ip) {
            list.push(ip);
        }
    }
    let covered = |ip: &IpAddr| {
        !ip.is_unspecified()
            && list
                .iter()
                .any(|a| a.is_unspecified() && a.is_ipv4() == ip.is_ipv4())
    };
    list.iter().filter(|ip| !covered(ip)).copied().collect()
}

pub(crate) fn bind(ip: IpAddr, port: u16) -> std::io::Result<UdpSocket> {
    use socket2::{Domain, Protocol, Socket, Type};
    let addr = SocketAddr::new(ip, port);
    let s = Socket::new(Domain::for_address(addr), Type::DGRAM, Some(Protocol::UDP))?;
    if ip.is_ipv6() {
        s.set_only_v6(true)?;
    }
    s.set_nonblocking(true)?;
    s.bind(&addr.into())?;
    UdpSocket::from_std(s.into())
}

/// Every address, IPv6 only if this machine has it.
fn every_ip() -> Vec<IpAddr> {
    let mut out = vec![IpAddr::V4(Ipv4Addr::UNSPECIFIED)];
    if bind(Ipv6Addr::UNSPECIFIED.into(), 0).is_ok() {
        out.push(Ipv6Addr::UNSPECIFIED.into());
    }
    out
}

/// Where the packets of a socket come from.
enum Packets {
    Own(Arc<UdpSocket>),
    /// The port is that of a QUIC endpoint (3.2).
    Shared(mpsc::Receiver<(SocketAddr, Vec<u8>)>),
}

/// The parts of the endpoints that listen for QUIC, with their address.
pub(crate) type QuicShares = Vec<(SocketAddr, DhtPackets)>;

/// The own socket at an IP, or none where a QUIC endpoint has the port.
type MaybeOwn = (IpAddr, Option<UdpSocket>);

/// One socket per IP, all with the same port; with 0 the first one gets any. `None` where one of `quic`
/// is bound already: the DHT shares its port.
fn bind_all(
    ips: &[IpAddr],
    mut port: u16,
    quic: &QuicShares,
) -> std::io::Result<(Vec<MaybeOwn>, u16)> {
    let mut out = Vec::new();
    for ip in ips {
        if port != 0 && shared(quic, *ip, port).is_some() {
            out.push((*ip, None));
            continue;
        }
        let socket = bind(*ip, port)?;
        port = socket.local_addr()?.port();
        out.push((*ip, Some(socket)));
    }
    Ok((out, port))
}

/// The endpoint at this address and port.
fn shared(quic: &QuicShares, ip: IpAddr, port: u16) -> Option<usize> {
    let at = |(a, _): &(SocketAddr, _)| (a.ip().to_canonical(), a.port()) == (ip, port);
    quic.iter().position(at)
}

/// Opens the sockets and starts the service; inside a tokio runtime.
pub fn start_dht(o: DhtServiceOptions) -> Result<Arc<DhtService>, String> {
    start_dht_with(o, Vec::new())
}

/// `start_dht` in a node that listens for QUIC: on the same address and port the DHT shares the socket.
pub(crate) fn start_dht_with(
    o: DhtServiceOptions,
    mut quic: QuicShares,
) -> Result<Arc<DhtService>, String> {
    let any = o.port == 0 || o.or_any_port;
    let ips = if o.ips.is_empty() {
        every_ip()
    } else {
        o.ips.clone()
    };
    let mut bound = bind_all(&ips, o.port, &quic);
    for _ in 0..if any { PORT_TRIES } else { 0 } {
        if bound.is_ok() {
            break;
        }
        bound = bind_all(&ips, 0, &quic);
    }
    let (bound, port) =
        bound.map_err(|e| format!("DHT: UDP port {} is not available: {e}", o.port))?;
    let (mut sockets, mut packets) = (Vec::new(), Vec::new());
    for (ip, own) in bound {
        let (socket, from) = match (own, shared(&quic, ip, port)) {
            (None, Some(i)) => {
                let share = quic.swap_remove(i).1;
                (Arc::new(share.socket), Packets::Shared(share.from))
            }
            (own, _) => {
                let socket = Arc::new(own.expect("bound"));
                (socket.clone(), Packets::Own(socket))
            }
        };
        sockets.push(Bound { socket, ip });
        packets.push(from);
    }
    let taken = (o.port != 0 && port != o.port).then_some(o.port);
    let sharing = Arc::new(Mutex::new(Sharing::default()));
    let mut all = sharing.lock().unwrap();
    let s = create_service(o, sockets.clone(), (port, taken), sharing.clone());
    all.services.push(s.clone());
    let read = |(b, from): (&Bound, Packets)| {
        tokio::spawn(read_loop(sharing.clone(), b.socket.clone(), from))
    };
    all.readers = sockets.iter().zip(packets).map(read).collect();
    all.sockets = sockets;
    drop(all);
    Ok(s)
}

/// A second service on the sockets of a running one, for another network key; everything else is
/// as there. Inside a tokio runtime.
pub fn start_dht_beside(
    s: &Arc<DhtService>,
    k_net: Vec<u8>,
) -> Result<Arc<DhtService>, DhtAskError> {
    let o = &s.options;
    let own = &o.identity;
    let options = DhtServiceOptions {
        identity: create_identity(&own.seed, own.profile).expect("the own seed"),
        k_net,
        ips: o.ips.clone(),
        server: o.server.clone(),
        verify: o.verify.clone(),
        now: o.now.clone(),
        clock: o.clock.clone(),
        ..*o
    };
    let mut all = s.sharing.lock().unwrap();
    if !all.services.iter().any(|x| Arc::ptr_eq(x, s)) {
        return Err(DhtAskError::Closed);
    }
    let at = (s.port, s.port_taken);
    let beside = create_service(options, all.sockets.clone(), at, s.sharing.clone());
    all.services.push(beside.clone());
    Ok(beside)
}

fn create_service(
    o: DhtServiceOptions,
    sockets: Vec<Bound>,
    (port, port_taken): (u16, Option<u16>),
    sharing: Arc<Mutex<Sharing>>,
) -> Arc<DhtService> {
    let table = create_dht_table(
        &dht_node_id(&o.k_net, &o.identity.peer_id),
        DhtTableOptions {
            per_subnet: o.per_subnet,
            lan: o.lan,
            loopback: sockets.iter().all(|b| ip_scope(b.ip) == SCOPE_LOOPBACK),
        },
    );
    let s = Arc::new(DhtService {
        port,
        port_taken,
        k_dht: dht_packet_key(&o.k_net),
        sharing,
        state: Mutex::new(State {
            sockets,
            sweep: None,
            table,
            store: empty_store(&o),
            guard: create_dht_guard(o.limits),
            open: HashMap::new(),
            pings: HashSet::new(),
            later: HashMap::new(),
            verify: o.verify.as_ref().map(create_dht_verify),
            closed: false,
            client_since: None,
            asked: HashMap::new(),
            inbound: HashMap::new(),
            searched: HashMap::new(),
            silent: HashSet::new(),
        }),
        searches: Semaphore::new(DHT_SEARCHES),
        options: o,
    });
    lock(&s).sweep = Some(tokio::spawn(sweep_loop(s.clone())));
    s
}

/// Ends the service, and closes the sockets if no other one uses them; open requests end with
/// `Closed`. Calling it more than once does nothing.
pub fn close_dht(s: &DhtService) {
    s.searches.close();
    {
        let mut st = lock(s);
        st.closed = true;
        st.verify = None; // ends its checks
        st.sockets.clear();
        st.sweep.iter().for_each(JoinHandle::abort);
        for (_, o) in st.open.drain() {
            let _ = o.done.send(Err(DhtAskError::Closed));
        }
    }
    let mut all = s.sharing.lock().unwrap();
    all.services.retain(|x| !std::ptr::eq(&**x, s));
    if all.services.is_empty() {
        all.sockets.clear();
        all.readers.iter().for_each(JoinHandle::abort);
    }
}

/// Is a service closed, and are its ports free unless another one still uses them? The ended tasks
/// let go of the sockets a moment later.
pub(crate) fn dht_ended(s: &DhtService) -> bool {
    let swept = lock(s).sweep.as_ref().is_none_or(JoinHandle::is_finished);
    let all = s.sharing.lock().unwrap();
    swept && (!all.services.is_empty() || all.readers.iter().all(JoinHandle::is_finished))
}

pub(crate) fn lock(s: &DhtService) -> MutexGuard<'_, State> {
    s.state.lock().unwrap()
}

fn empty_store(o: &DhtServiceOptions) -> DhtStore {
    create_dht_store(o.entries, DHT_MAX_STORED_PER_IP)
}

/// Unix time in ms.
pub(crate) fn now(s: &DhtService) -> u64 {
    match &s.options.now {
        Some(f) => f(),
        None => SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as u64),
    }
}

pub(crate) fn clock(s: &DhtService) -> u64 {
    (s.options.clock.as_ref()).map_or_else(crate::clock::monotonic_now, |f| f())
}

pub(crate) fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).expect("random numbers");
    b
}

/// The role now. A client gives nothing out; what it had stored as server is gone after a while.
/// Call it without holding the lock.
pub(crate) fn is_server(s: &DhtService) -> bool {
    let (on, at) = ((s.options.server)(), clock(s));
    let mut st = lock(s);
    if on || st.store.entries.is_empty() {
        st.client_since = None;
    } else if at.saturating_sub(*st.client_since.get_or_insert(at)) >= DHT_KEEP_STORE_MS {
        st.store = empty_store(&s.options);
    }
    on
}

/// Forgets the counters older than an hour.
fn drop_old_inbound(st: &mut State, clock_ms: u64) {
    let minute = clock_ms / 60_000;
    st.inbound.retain(|m, _| minute.saturating_sub(*m) < 60);
}

pub(crate) fn contact_count(t: &DhtTable) -> usize {
    t.buckets.iter().map(|b| b.contacts.len()).sum()
}

/// What the service is doing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DhtStatus {
    pub server: bool,
    /// UDP port.
    pub port: u16,
    /// Contacts in the table.
    pub contacts: usize,
    /// Of these, how many are verified; `None` without `verify`.
    pub verified: Option<usize>,
    /// Entries for others.
    pub stored: usize,
    /// Unsolicited requests of the last hour. With a server that number stays 0 if a firewall
    /// keeps UDP out.
    pub inbound: usize,
}

/// Role, UDP port, contacts in the table, how many of them are verified, entries for others and
/// unsolicited requests. With `verify` inside a tokio runtime.
pub fn dht_status(s: &Arc<DhtService>) -> DhtStatus {
    dht_prune(s);
    let (server, at) = (is_server(s), clock(s));
    let mut st = lock(s);
    drop_old_inbound(&mut st, at);
    DhtStatus {
        server,
        port: s.port,
        contacts: contact_count(&st.table),
        verified: dht_verified_count(&st),
        stored: st.store.entries.len(),
        inbound: st.inbound.values().sum(),
    }
}

/// The socket that reaches `ip`: same family, and loopback only from loopback.
fn socket_for(st: &State, ip: IpAddr) -> Option<&Arc<UdpSocket>> {
    let loopback = ip_scope(ip) == SCOPE_LOOPBACK;
    let reaches = |b: &&Bound| {
        b.ip.is_ipv4() == ip.is_ipv4()
            && (b.ip.is_unspecified() || (ip_scope(b.ip) == SCOPE_LOOPBACK) == loopback)
    };
    st.sockets.iter().find(reaches).map(|b| &b.socket)
}

/// Where a request to this contact goes.
pub(crate) fn address_of(n: &DhtNode) -> DhtAddress {
    DhtAddress {
        ip: n.ip,
        port: n.port,
        peer_id: Some(n.peer_id.clone()),
    }
}

pub(crate) fn node_of(
    s: &DhtService,
    peer_id: &PeerId,
    addr: SocketAddr,
    tcp_port: Option<u16>,
) -> DhtNode {
    DhtNode {
        id: dht_node_id(&s.options.k_net, peer_id).to_vec(),
        peer_id: peer_id.clone(),
        ip: addr.ip(),
        port: addr.port(),
        tcp_port,
    }
}

fn query_kind(q: &DhtQuery) -> &'static str {
    match q {
        DhtQuery::Ping => "ping",
        DhtQuery::FindNode(_) => "find_node",
        DhtQuery::FindValue(_) => "find_value",
        DhtQuery::Store(_) => "store",
    }
}

fn reply_kind(r: &DhtReply) -> &'static str {
    match r {
        DhtReply::Pong { .. } => "ping",
        DhtReply::Nodes(_) => "find_node",
        DhtReply::Found(_) | DhtReply::NotFound(_) => "find_value",
        DhtReply::Stored(_) => "store",
    }
}

/// Forgets an open request when its waiting ends, also when the caller gives up.
struct Waiting<'a>(&'a DhtService, [u8; 8]);

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        lock(self.0).open.remove(&self.1);
    }
}

/// Sends a request and waits for its answer or the deadline; the table does not learn of it.
async fn send(s: &DhtService, to: &DhtAddress, query: DhtQuery) -> Outcome {
    let o = &s.options;
    let addr = SocketAddr::new(to.ip.to_canonical(), to.port);
    let sender = is_server(s).then(|| DhtSender {
        peer_id: o.identity.peer_id.clone(),
        tcp_port: o.tcp_port,
    });
    let (txid, kind) = (random(), query_kind(&query));
    let request = DhtRequest {
        txid,
        t: now(s) / 1000,
        query,
        sender,
    };
    let request = encode_dht_request(&request).map_err(DhtAskError::Request)?;
    let packet = seal_dht_packet(&s.k_dht, &request, &dht_packet_nonce(random()))
        .map_err(DhtAskError::Request)?;
    let (done, answer) = oneshot::channel();
    let at = clock(s);
    let socket = {
        let mut st = lock(s);
        if st.closed {
            return Err(DhtAskError::Closed);
        }
        let socket = socket_for(&st, addr.ip()).ok_or(DhtAskError::Address)?;
        let socket = socket.clone();
        let open = Open {
            addr,
            kind,
            request,
            peer_id: to.peer_id.clone(),
            done,
        };
        st.open.insert(txid, open);
        st.asked.insert(addr, at);
        socket
    };
    let _waiting = Waiting(s, txid);
    let _ = socket.send_to(&packet, addr).await; // not sent counts like no answer
    drop(socket);
    match tokio::time::timeout(o.timeout.unwrap_or(DHT_TIMEOUT), answer).await {
        Ok(r) => r.unwrap_or(Err(DhtAskError::Closed)),
        Err(_) => Err(DhtAskError::Timeout),
    }
}

/// Tells the table how a request ended and asks whom it names next.
fn settle(s: &Arc<DhtService>, to: &DhtAddress, r: &Outcome) {
    let addr = SocketAddr::new(to.ip, to.port);
    match (r, &to.peer_id) {
        (Ok(a), _) => {
            let tcp_port = match a.reply {
                DhtReply::Pong { tcp_port, .. } => tcp_port,
                _ => None, // keeps the known one
            };
            let node = node_of(s, &a.peer_id, addr, tcp_port);
            dht_prune(s);
            let next = {
                let mut st = lock(s);
                if !dht_verified(&st, &a.peer_id) {
                    // it does not count, nor does whom it names; if the table has use for it, it is
                    // checked
                    let room = dht_candidate(&st.table, &node).is_some();
                    drop(st);
                    if room && matches!(a.reply, DhtReply::Pong { .. }) {
                        dht_start_check(s, &node);
                    }
                    return;
                }
                st.silent.clear();
                dht_answered(&mut st.table, &node, now(s))
            };
            dht_ping(s, next);
            if let DhtReply::Nodes(list) | DhtReply::NotFound(list) = &a.reply {
                for c in list {
                    dht_hint(s, c);
                }
            }
        }
        (Err(why @ (DhtAskError::Timeout | DhtAskError::Answer)), Some(peer)) => {
            let node = node_of(s, peer, addr, None);
            let next = {
                let mut st = lock(s);
                let timeout = matches!(why, DhtAskError::Timeout);
                if timeout && dht_contact_of(&st.table, &node).is_some() {
                    st.silent.insert(node.id.clone());
                }
                dht_failed(&mut st.table, &node)
            };
            dht_ping(s, next);
        }
        _ => {}
    }
}

/// Asks a node that the table wants to know about, if it has no open `ping`; above the limit it
/// waits for `dht_ping_later`. Does not wait for the answer.
pub(crate) fn dht_ping(s: &Arc<DhtService>, node: Option<DhtNode>) {
    let Some(node) = node else { return };
    let key = (node.id.clone(), SocketAddr::new(node.ip, node.port));
    {
        let at = clock(s);
        let mut st = lock(s);
        if st.closed
            || dht_paused(&st, &node, at)
            || socket_for(&st, node.ip).is_none()
            || st.pings.contains(&key)
        {
            return;
        }
        if !dht_admit_ping(&mut st.guard, at) {
            if st.later.len() < DHT_PINGS_LATER {
                st.later.insert(key, node);
            }
            return;
        }
        st.later.remove(&key);
        st.pings.insert(key.clone());
    }
    let to = DhtAddress {
        ip: node.ip,
        port: node.port,
        peer_id: Some(node.peer_id),
    };
    let s = s.clone();
    tokio::spawn(async move {
        let r = send(&s, &to, DhtQuery::Ping).await;
        lock(&s).pings.remove(&key); // before the table, which may ask the same node again
        settle(&s, &to, &r);
    });
}

/// From the loop: asks the nodes whose `ping` the limit has put off. In a quiet network nobody may
/// name them again before the next search of their bucket, an hour later.
pub(crate) fn dht_ping_later(s: &Arc<DhtService>) {
    let nodes = std::mem::take(&mut lock(s).later);
    for node in nodes.into_values() {
        dht_ping(s, Some(node));
    }
}

/// Someone has named a server. That is only a hint: it gets a `ping` if the table has use for it,
/// and only its signed answer brings it into the table. Inside a tokio runtime.
pub fn dht_hint(s: &Arc<DhtService>, c: &DhtContact) {
    let node = node_of(s, &c.peer_id, SocketAddr::new(c.ip, c.port), None);
    let next = dht_candidate(&lock(s).table, &node);
    dht_ping(s, next);
}

/// Asks a node that someone waits for (a start contact, a server that a search has heard of) with
/// `ping` and, with `verify`, checks it. The peer ID if it may be a contact.
pub(crate) async fn dht_reach(s: &Arc<DhtService>, to: &DhtAddress) -> Option<PeerId> {
    let addr = SocketAddr::new(to.ip.to_canonical(), to.port);
    if let Some(peer) = &to.peer_id {
        let node = node_of(s, peer, addr, None);
        if dht_paused(&lock(s), &node, clock(s)) {
            return None;
        }
    }
    let a = dht_ask(s, to, DhtQuery::Ping).await.ok()?;
    let DhtReply::Pong { tcp_port, .. } = a.reply else {
        return None;
    };
    let node = node_of(s, &a.peer_id, addr, tcp_port);
    dht_check(s, &node).await.then_some(a.peer_id)
}

/// Asks the node at an address and returns its signed answer. The table learns from it: who
/// answers comes in, who does not counts as failed, whom the answer names gets a `ping`.
pub async fn dht_ask(
    s: &Arc<DhtService>,
    to: &DhtAddress,
    query: DhtQuery,
) -> Result<DhtAnswer, DhtAskError> {
    dht_ask_valid(s, to, query, |_| true).await
}

/// `dht_ask` with a check of its own: an answer that `valid` refuses (an entry that is not what it
/// should be) counts as failed too.
pub(crate) async fn dht_ask_valid(
    s: &Arc<DhtService>,
    to: &DhtAddress,
    query: DhtQuery,
    valid: impl FnOnce(&DhtReply) -> bool,
) -> Result<DhtAnswer, DhtAskError> {
    let r = match send(s, to, query).await {
        Ok(a) if !valid(&a.reply) => Err(DhtAskError::Answer),
        r => r,
    };
    settle(s, to, &r);
    r
}

/// Removes the contact with this peer ID from the table, and what `"verify"` keeps about it
/// (13.4); true if there was any of it. Inside a tokio runtime.
pub fn dht_forget(s: &Arc<DhtService>, peer_id: &PeerId) -> bool {
    let id = dht_node_id(&s.options.k_net, peer_id);
    let (known, next) = {
        let mut st = lock(s);
        let checked = dht_verify_forget(&mut st, peer_id);
        st.silent.remove(id.as_slice());
        st.later.retain(|_, n| n.id != id);
        let table = &mut st.table;
        let mut all = table.buckets.iter();
        let known = all.any(|b| {
            let mut both = b.contacts.iter().chain(&b.replacements);
            both.any(|c| c.node.id == id)
        });
        (known || checked, dht_remove(table, &id))
    };
    dht_ping(s, next);
    known
}

async fn sweep_loop(s: Arc<DhtService>) {
    loop {
        tokio::time::sleep(DHT_SWEEP).await;
        sweep(&s);
    }
}

fn sweep(s: &DhtService) {
    is_server(s);
    let (now, at) = (now(s), clock(s));
    let mut st = lock(s);
    dht_store_sweep(&mut st.store, now);
    dht_guard_sweep(&mut st.guard, at);
    let recent = |t: &u64| at.saturating_sub(*t) < DHT_SOLICITED_MS;
    st.asked.retain(|_, t| recent(t));
    drop_old_inbound(&mut st, at);
}

/// Reads until the last service on the socket is closed. Errors belong to single packets: Windows
/// reports that an earlier packet found a closed port or that one was longer than the buffer.
async fn read_loop(sharing: Arc<Mutex<Sharing>>, socket: Arc<UdpSocket>, mut packets: Packets) {
    let mut buf = vec![0u8; READ_BUFFER];
    let mut errors = 0;
    loop {
        let read = match &mut packets {
            Packets::Own(s) => s.recv_from(&mut buf).await,
            Packets::Shared(from) => {
                let Some((at, b)) = from.recv().await else {
                    return; // the endpoint has ended
                };
                let n = b.len().min(READ_BUFFER);
                buf[..n].copy_from_slice(&b[..n]);
                Ok((n, at))
            }
        };
        match read {
            Ok((n, from)) => {
                errors = 0;
                let services = sharing.lock().unwrap().services.clone();
                let packet = &buf[..n];
                let mut open = services
                    .iter()
                    .filter_map(|s| Some((s, open_message(s, packet, from)?)));
                let Some((s, message)) = open.next() else {
                    continue;
                };
                let Some((answer, named)) = receive(s, packet, message, from) else {
                    continue;
                };
                let _ = socket.send_to(&answer, from).await;
                let next = named.and_then(|n| dht_candidate(&lock(s).table, &n));
                dht_ping(s, next);
            }
            Err(_) => {
                errors += 1;
                if errors > READ_ERRORS {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }
        }
    }
}

/// The message in a packet, as bytes and read; `None` if it is not for this service, so that another one on the socket
/// may look at it.
fn open_message(s: &DhtService, packet: &[u8], from: SocketAddr) -> Option<(Vec<u8>, DhtMessage)> {
    let server = is_server(s);
    let reads = {
        let st = lock(s);
        !st.closed && (server || !st.open.is_empty())
    };
    if !reads || from.port() == 0 {
        return None; // a client without a question: nothing to read
    }
    let raw = open_dht_packet(&s.k_dht, packet).ok()?;
    let message = decode_dht_message(&raw).ok()?;
    Some((raw, message))
}

/// Handles one message; the packet to send back and the server that has named itself, if any.
fn receive(
    s: &Arc<DhtService>,
    packet: &[u8],
    (raw, message): (Vec<u8>, DhtMessage),
    from: SocketAddr,
) -> Option<(Vec<u8>, Option<DhtNode>)> {
    let addr = SocketAddr::new(from.ip().to_canonical(), from.port());
    let r = match message {
        DhtMessage::Answer(a) => {
            receive_answer(s, a, addr);
            return None;
        }
        DhtMessage::Request(r) if is_server(s) => r,
        DhtMessage::Request(_) => return None,
    };
    let source = ip_key(addr.ip());
    let nonce = packet.first_chunk::<12>()?;
    let (now_ms, clock_ms) = (now(s), clock(s));
    let verdict = {
        let net = dht_net_of(&source);
        let guard = &mut lock(s).guard;
        dht_admit(guard, &source, net, nonce, r.t, now_ms / 1000, clock_ms)
    };
    if verdict != DhtVerdict::Ok {
        return None;
    }
    dht_prune(s);
    let reply = {
        let mut st = lock(s);
        let asked = st.asked.get(&addr);
        if asked.is_none_or(|t| clock_ms.saturating_sub(*t) >= DHT_SOLICITED_MS) {
            *st.inbound.entry(clock_ms / 60_000).or_default() += 1;
        }
        reply_to(s, &mut st, &r.query, addr, &source, now_ms, clock_ms)?
    };
    let answer = create_dht_answer(&s.options.identity, &raw, r.txid, reply)
        .and_then(|a| encode_dht_answer(&a))
        .and_then(|m| seal_dht_packet(&s.k_dht, &m, &dht_packet_nonce(random())))
        .ok()?;
    let named = r.sender.map(|n| node_of(s, &n.peer_id, addr, n.tcp_port));
    Some((answer, named))
}

/// An answer counts only for an own open request, from the address that was asked. The first one
/// decides, so that each request costs at most one check of a signature.
fn receive_answer(s: &DhtService, a: DhtAnswer, from: SocketAddr) {
    let open = {
        let mut st = lock(s);
        match st.open.get(&a.txid) {
            Some(o) if o.addr == from => st.open.remove(&a.txid),
            _ => None,
        }
    };
    let Some(o) = open else { return };
    let valid = reply_kind(&a.reply) == o.kind
        && o.peer_id.is_none_or(|p| p == a.peer_id)
        && verify_dht_answer(&o.request, &a);
    let _ = o.done.send(if valid {
        Ok(a)
    } else {
        Err(DhtAskError::Answer)
    });
}

fn stored(r: DhtStoreResult) -> DhtReply {
    let text = r.to_string();
    let known = DHT_RESULTS.into_iter().find(|x| *x == text);
    DhtReply::Stored(known.expect("a result of store"))
}

/// What a server says to an accepted request.
fn reply_to(
    s: &DhtService,
    st: &mut State,
    query: &DhtQuery,
    from: SocketAddr,
    source: &[u8],
    now_ms: u64,
    clock_ms: u64,
) -> Option<DhtReply> {
    let nearest = |st: &State, target: &[u8]| -> Vec<DhtContact> {
        let contact = |n: DhtNode| DhtContact {
            peer_id: n.peer_id,
            ip: n.ip,
            port: n.port,
        };
        let list = dht_nearest(&st.table, target, DHT_MAX_CONTACTS);
        list.into_iter().map(contact).collect()
    };
    Some(match query {
        DhtQuery::Ping => DhtReply::Pong {
            observed: (from.ip(), from.port()),
            tcp_port: s.options.tcp_port,
        },
        DhtQuery::FindNode(target) => DhtReply::Nodes(nearest(st, target)),
        DhtQuery::FindValue(target) => match kept_at(st, target, now_ms) {
            Some(e) => DhtReply::Found(e),
            None => DhtReply::NotFound(nearest(st, target)),
        },
        DhtQuery::Store(e) => {
            if !dht_admit_store(&mut st.guard, source, clock_ms) {
                return Some(stored(DhtStoreResult::Full));
            }
            stored(keep(st, e, from.ip(), now_ms))
        }
    })
}

/// Puts an entry into the own store; `ip` is where it came from.
pub(crate) fn keep(st: &mut State, e: &DhtEntry, ip: IpAddr, now_ms: u64) -> DhtStoreResult {
    let target = dht_target(&e.blind_key);
    let put = DhtPut {
        target: &target,
        seq: e.seq,
        exp: e.exp,
        entry: &encode_dht_entry(e),
        ip,
        closer: dht_closer_count(&st.table, &target),
    };
    dht_store_put(&mut st.store, &put, || verify_dht_entry(e), now_ms)
}

fn kept_at(st: &mut State, target: &[u8], now_ms: u64) -> Option<DhtEntry> {
    decode_dht_entry(dht_store_get(&mut st.store, target, now_ms)?).ok()
}

/// The entry of a target in the own store. Only a server gives it out.
pub(crate) fn kept(s: &DhtService, target: &[u8]) -> Option<DhtEntry> {
    let at = now(s);
    kept_at(&mut lock(s), target, at)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dht_guard::counted_ips;
    use std::sync::atomic::{AtomicU64, Ordering};

    // PV24: the service removes counters per IP whose window is over (13.3).
    #[tokio::test]
    async fn the_service_sweeps_its_guard() {
        let time = Arc::new(AtomicU64::new(100_000));
        let at = time.clone();
        let id = crate::create_identity(&[1; 32], crate::Profile::Classic).unwrap();
        let s = start_dht(DhtServiceOptions {
            ips: vec![IpAddr::from([127, 0, 0, 1])],
            clock: Some(Arc::new(move || at.load(Ordering::SeqCst))),
            limits: DhtGuardLimits {
                stores_per_ip: 1,
                ..Default::default()
            },
            ..dht_service_options(id, b"test".to_vec())
        })
        .unwrap();
        let store = || dht_admit_store(&mut lock(&s).guard, b"old", time.load(Ordering::SeqCst));
        assert!(store());
        sweep(&s);
        assert_eq!(counted_ips(&lock(&s).guard), 1);
        assert!(!store(), "still limited");
        time.fetch_add(60_000, Ordering::SeqCst);
        sweep(&s);
        assert_eq!(counted_ips(&lock(&s).guard), 0);
        close_dht(&s);
    }

    /// A ping that the limit puts off waits and goes out later; at most 64 wait. `pings` holds
    /// those that are open, and here nobody answers.
    #[tokio::test]
    async fn a_ping_above_the_limit_goes_out_later() {
        let time = Arc::new(AtomicU64::new(10_000));
        let at = time.clone();
        let id = |n: u8| crate::create_identity(&[n; 32], crate::Profile::Classic).unwrap();
        let ip = IpAddr::from([127, 0, 0, 1]);
        let silent = std::net::UdpSocket::bind((ip, 0)).unwrap();
        let port = silent.local_addr().unwrap().port();
        let s = start_dht(DhtServiceOptions {
            ips: vec![ip],
            clock: Some(Arc::new(move || at.load(Ordering::SeqCst))),
            timeout: Some(Duration::from_secs(60)),
            ..dht_service_options(id(1), b"test".to_vec())
        })
        .unwrap();
        let hint = |n: u8| {
            let peer_id = id(n).peer_id;
            dht_hint(&s, &DhtContact { peer_id, ip, port });
        };
        let open_and_later = || {
            let st = lock(&s);
            (st.pings.len(), st.later.len())
        };
        (60..90).for_each(hint);
        hint(89); // named again: it still waits once
        assert_eq!(open_and_later(), (20, 10));
        dht_ping_later(&s);
        assert_eq!(open_and_later(), (20, 10), "the second is not over");
        dht_forget(&s, &id(89).peer_id);
        assert_eq!(open_and_later(), (20, 9), "deleted: waits no longer");
        time.fetch_add(1000, Ordering::SeqCst);
        dht_ping_later(&s);
        assert_eq!(open_and_later(), (29, 0));
        (100..200).for_each(hint);
        assert_eq!(open_and_later(), (40, DHT_PINGS_LATER));
        close_dht(&s);
    }
}
