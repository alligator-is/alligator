//! UDP side of the Mainline DHT (SPEC 2.5, PLANUNG DH23, DH24): sends the requests of the node,
//! matches the answers and keeps a table of its own (`dht_table` with IDs of 20 bytes). The node
//! is only a client: it answers nothing and stores nothing for others.
//!
//! - An answer counts only from the address that was asked, with the ID of the request. Everything
//!   else is dropped. A node comes into the table only with its answer.
//! - IPv4 only. All requests together: at most `MAINLINE_RATE` per second, more wait.
//! - Every search shows another random ID, so that nobody follows the node by its ID.
//!
//! Searches are in `mainline_lookup`, publishing and start contacts in `mainline_run`. Same
//! behaviour as `js/src/mainline-service.ts` and `go/mainline_service.go`.

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::net::UdpSocket;
use tokio::sync::{Semaphore, oneshot};
use tokio::task::JoinHandle;

use crate::bencode::BENCODE_MAX;
use crate::dht_service::{bind, contact_count, dht_listen_ips, random};
use crate::dht_table::{
    DHT_PER_SUBNET, DhtNode, DhtTable, DhtTableOptions, create_dht_table, dht_answered, dht_failed,
};
use crate::discover::Clock;
use crate::identity::PeerId;
use crate::lookup::{SCOPE_LOOPBACK, SCOPE_PUBLIC, ip_scope};
use crate::mainline_lookup::MAINLINE_SEARCHES;
use crate::mainline_message::{
    MainlineId, MainlineQuery, MainlineReply, decode_mainline_answer, encode_mainline_query,
};

/// How long a request waits for its answer.
pub const MAINLINE_TIMEOUT: Duration = Duration::from_millis(1500);
/// Requests per second at most, all searches together.
pub const MAINLINE_RATE: usize = 20;

/// What `start_mainline` needs.
#[derive(Clone, Default)]
pub struct MainlineServiceOptions {
    /// IPs the node listens on over TCP and WebSocket; they decide where the socket is (`mainline_ip`).
    pub ips: Vec<IpAddr>,
    /// UDP port; 0: any.
    pub port: u16,
    /// Tests: Unix time in ms.
    pub now: Option<Clock>,
    /// Tests: clock in ms that is never set back.
    pub clock: Option<Clock>,
    /// Tests: another deadline than `MAINLINE_TIMEOUT`.
    pub timeout: Option<Duration>,
}

/// Where a request goes; with `id` only an answer with this ID counts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MainlineAddress {
    pub ip: Ipv4Addr,
    pub port: u16,
    pub id: Option<MainlineId>,
}

/// An open request: where it went and who waits.
struct Open {
    addr: SocketAddrV4,
    done: oneshot::Sender<Option<MainlineReply>>,
}

pub(crate) struct State {
    /// `None` once the client is closed: then the port is free.
    socket: Option<Arc<UdpSocket>>,
    task: Option<JoinHandle<()>>,
    pub(crate) table: DhtTable,
    open: HashMap<[u8; 4], Open>,
    /// Times of the last requests (clock).
    sent: VecDeque<u64>,
    /// When a search last began (clock).
    pub(crate) searched: Option<u64>,
    /// The last search has reached nobody: the contacts are worth nothing.
    pub(crate) silent: bool,
    pub(crate) closed: bool,
}

/// The running client of a node; `close_mainline` stops it.
pub struct MainlineService {
    pub options: MainlineServiceOptions,
    /// UDP port.
    pub port: u16,
    /// The socket is on 127.0.0.1. No packet leaves the machine, and no name is looked up.
    pub loopback: bool,
    state: Mutex<State>,
    /// Places for own searches.
    pub(crate) searches: Semaphore,
}

pub(crate) fn lock(s: &MainlineService) -> MutexGuard<'_, State> {
    s.state.lock().unwrap()
}

/// A random ID to show to others, or a random target.
pub fn mainline_random_id() -> MainlineId {
    random()
}

/// Where the socket is, from the IPs the node listens on: its first IPv4 address, first those that
/// are not loopback. Without one `0.0.0.0`, but a node that listens on nothing but loopback stays
/// there.
pub fn mainline_ip(ips: &[IpAddr]) -> Ipv4Addr {
    let list = dht_listen_ips(ips.iter().copied());
    let v4 = |ip: &IpAddr| match ip {
        IpAddr::V4(a) => Some(*a),
        IpAddr::V6(_) => None,
    };
    let outside = |ip: &&IpAddr| ip_scope(**ip) != SCOPE_LOOPBACK;
    if !list.is_empty() && !list.iter().any(|ip| outside(&ip)) {
        return list.iter().find_map(v4).unwrap_or(Ipv4Addr::LOCALHOST);
    }
    let mut all = list.iter().filter(outside);
    all.find_map(v4).unwrap_or(Ipv4Addr::UNSPECIFIED)
}

/// Contacts per /24 as in the own DHT; loopback only for a socket on loopback.
pub(crate) fn mainline_table(loopback: bool) -> DhtTable {
    create_dht_table(
        &mainline_random_id(),
        DhtTableOptions {
            per_subnet: DHT_PER_SUBNET,
            lan: false,
            loopback,
        },
    )
}

/// Opens the socket; inside a tokio runtime. Fails if `port` is not available.
pub fn start_mainline(o: MainlineServiceOptions) -> Result<Arc<MainlineService>, String> {
    let ip = IpAddr::V4(mainline_ip(&o.ips));
    let bad = |e| format!("Mainline DHT: UDP port {} is not available: {e}", o.port);
    let socket = bind(ip, o.port).map_err(bad)?;
    let port = socket.local_addr().map_err(bad)?.port();
    let loopback = ip_scope(ip) == SCOPE_LOOPBACK;
    let socket = Arc::new(socket);
    let s = Arc::new(MainlineService {
        port,
        loopback,
        state: Mutex::new(State {
            socket: Some(socket.clone()),
            task: None,
            table: mainline_table(loopback),
            open: HashMap::new(),
            sent: VecDeque::new(),
            searched: None,
            silent: false,
            closed: false,
        }),
        searches: Semaphore::new(MAINLINE_SEARCHES),
        options: o,
    });
    lock(&s).task = Some(tokio::spawn(read_loop(s.clone(), socket)));
    Ok(s)
}

/// Closes the socket, whoever still has the service; open requests end without an answer. Calling
/// it more than once does nothing.
pub fn close_mainline(s: &MainlineService) {
    s.searches.close();
    let mut st = lock(s);
    st.closed = true;
    st.socket = None;
    st.open.clear();
    if let Some(t) = &st.task {
        t.abort();
    }
}

/// Is the port free after `close_mainline`? The ended task lets go of the socket a moment later.
pub(crate) fn mainline_ended(s: &MainlineService) -> bool {
    lock(s).task.as_ref().is_none_or(JoinHandle::is_finished)
}

/// Unix time in ms.
pub(crate) fn now(s: &MainlineService) -> u64 {
    match &s.options.now {
        Some(f) => f(),
        None => SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as u64),
    }
}

pub(crate) fn clock(s: &MainlineService) -> u64 {
    (s.options.clock.as_ref()).map_or_else(crate::clock::monotonic_now, |f| f())
}

/// Reads until `close_mainline`. Errors belong to single packets, as in `dht_service`.
async fn read_loop(s: Arc<MainlineService>, socket: Arc<UdpSocket>) {
    let mut buf = vec![0u8; BENCODE_MAX + 1]; // a longer packet does not count
    loop {
        match socket.recv_from(&mut buf).await {
            Ok((n, SocketAddr::V4(from))) => receive(&s, &buf[..n], from),
            Ok(_) => {}
            Err(_) => tokio::time::sleep(Duration::from_millis(1)).await,
        }
    }
}

fn receive(s: &MainlineService, packet: &[u8], from: SocketAddrV4) {
    let Some(a) = decode_mainline_answer(packet) else {
        return;
    };
    let Ok(txid) = <[u8; 4]>::try_from(a.txid) else {
        return;
    };
    let mut st = lock(s);
    if st.open.get(&txid).is_none_or(|o| o.addr != from) {
        return;
    }
    if let Some(o) = st.open.remove(&txid) {
        let _ = o.done.send(a.reply);
    }
}

/// The number of contacts in the table.
pub fn mainline_contact_count(s: &MainlineService) -> usize {
    contact_count(&lock(s).table)
}

/// How many ms the next request has to wait at `at` (clock) so that no second has more than
/// `MAINLINE_RATE`; 0: it goes out now and is in `sent` from here on.
fn mainline_wait(sent: &mut VecDeque<u64>, at: u64) -> u64 {
    while sent.front().is_some_and(|t| at.saturating_sub(*t) >= 1000) {
        sent.pop_front();
    }
    if sent.len() >= MAINLINE_RATE {
        return (sent[0] + 1000).saturating_sub(at).max(1);
    }
    sent.push_back(at);
    0
}

/// Waits until a request may go out. False: whoever asks is gone, or the client is closed.
async fn turn(s: &MainlineService, wanted: &Weak<()>) -> bool {
    loop {
        let at = clock(s);
        let wait = {
            let mut st = lock(s);
            if st.closed || wanted.strong_count() == 0 {
                return false;
            }
            mainline_wait(&mut st.sent, at)
        };
        if wait == 0 {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(wait)).await;
    }
}

/// Forgets an open request when its waiting ends, also when the caller gives up.
struct Waiting<'a>(&'a MainlineService, [u8; 4]);

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        lock(self.0).open.remove(&self.1);
    }
}

/// May a request go to this address? The last check before the socket, wherever the address comes
/// from: a node on loopback asks only loopback, every other one only public addresses.
fn may_ask(loopback: bool, ip: Ipv4Addr) -> bool {
    let only = if loopback {
        SCOPE_LOOPBACK
    } else {
        SCOPE_PUBLIC
    };
    ip_scope(ip.into()) == only
}

/// Sends a request showing the ID `id` and waits for the answer. `None`: no answer in time, an
/// error, or not from the node that was meant. The table learns how a request ended.
pub async fn mainline_ask(
    s: &Arc<MainlineService>,
    to: &MainlineAddress,
    id: &MainlineId,
    q: &MainlineQuery,
) -> Option<MainlineReply> {
    let here = Arc::new(());
    mainline_ask_for(s, to, id, q, &Arc::downgrade(&here)).await
}

/// `mainline_ask` for somebody else: the request does not go out any more once `wanted` is gone.
pub(crate) async fn mainline_ask_for(
    s: &Arc<MainlineService>,
    to: &MainlineAddress,
    id: &MainlineId,
    q: &MainlineQuery,
    wanted: &Weak<()>,
) -> Option<MainlineReply> {
    if !may_ask(s.loopback, to.ip) || !turn(s, wanted).await {
        return None;
    }
    let addr = SocketAddrV4::new(to.ip, to.port);
    let txid = random();
    let (done, answer) = oneshot::channel();
    let socket = {
        let mut st = lock(s);
        let socket = st.socket.clone()?; // closed
        st.open.insert(txid, Open { addr, done });
        socket
    };
    let _waiting = Waiting(s, txid);
    let packet = encode_mainline_query(&txid, id, q);
    let _ = socket.send_to(&packet, addr).await; // not sent counts like no answer
    drop(socket);
    let deadline = s.options.timeout.unwrap_or(MAINLINE_TIMEOUT);
    let reply = tokio::time::timeout(deadline, answer).await;
    let reply = reply.ok().and_then(Result::ok).flatten();
    let reply = reply.filter(|a| to.id.is_none_or(|id| id == a.id));
    let next = {
        let at = now(s);
        let mut st = lock(s);
        if st.closed {
            return None;
        }
        match (&reply, &to.id) {
            (Some(a), _) => dht_answered(&mut st.table, &mainline_node(&a.id, to.ip, to.port), at),
            (None, Some(id)) => dht_failed(&mut st.table, &mainline_node(id, to.ip, to.port)),
            (None, None) => None,
        }
    };
    ping(s, next);
    reply
}

/// A node that an answer names, or the table has, in the form of `dht_table`.
pub(crate) fn mainline_node(id: &MainlineId, ip: Ipv4Addr, port: u16) -> DhtNode {
    DhtNode {
        id: id.to_vec(),
        peer_id: PeerId(Vec::new()),
        ip: ip.into(),
        port,
        tcp_port: None,
    }
}

/// Where a request to a node of the table goes; it has nothing but IPv4.
pub(crate) fn address_of(n: &DhtNode) -> Option<MainlineAddress> {
    let IpAddr::V4(ip) = n.ip else { return None };
    Some(MainlineAddress {
        ip,
        port: n.port,
        id: Some(n.id.as_slice().try_into().ok()?),
    })
}

/// Asks a contact that the table wants to know about. Does not wait for the answer.
fn ping(s: &Arc<MainlineService>, node: Option<DhtNode>) {
    let Some(to) = node.as_ref().and_then(address_of) else {
        return;
    };
    let s = s.clone();
    // boxed: an answer may lead to the next ping
    let ask = async move {
        mainline_ask(&s, &to, &mainline_random_id(), &MainlineQuery::Ping).await;
    };
    let ask: std::pin::Pin<Box<dyn Future<Output = ()> + Send>> = Box::pin(ask);
    tokio::spawn(ask);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn at_most_20_requests_in_every_second() {
        let (mut sent, mut at) = (VecDeque::new(), Vec::new());
        let mut now = 0;
        while at.len() < 65 {
            let mut w = mainline_wait(&mut sent, now);
            assert!(w <= 1000);
            if w == 0 {
                at.push(now);
                w = (at.len() as u64 % 3) * 7;
            }
            now += w;
        }
        for i in MAINLINE_RATE..at.len() {
            assert!(at[i] - at[i - MAINLINE_RATE] >= 1000);
        }
    }

    #[tokio::test]
    async fn only_addresses_of_the_own_side_are_asked() {
        for (loopback, ip, ok) in [
            (true, [127, 0, 0, 1], true),
            (true, [203, 0, 113, 9], false),
            (true, [192, 168, 1, 5], false),
            (false, [203, 0, 113, 9], true),
            (false, [127, 0, 0, 1], false),
            (false, [192, 168, 1, 5], false),
        ] {
            assert_eq!(may_ask(loopback, ip.into()), ok, "{loopback} {ip:?}");
        }
        let o = MainlineServiceOptions {
            ips: vec![Ipv4Addr::LOCALHOST.into()],
            timeout: Some(Duration::from_millis(50)),
            ..Default::default()
        };
        let s = start_mainline(o).unwrap();
        for (ip, sent) in [([203, 0, 113, 9], 0), ([127, 0, 0, 1], 1)] {
            let to = MainlineAddress {
                ip: ip.into(),
                port: 9,
                id: None,
            };
            let r = mainline_ask(&s, &to, &mainline_random_id(), &MainlineQuery::Ping).await;
            assert!(r.is_none());
            assert_eq!(lock(&s).sent.len(), sent, "{ip:?}");
        }
        close_mainline(&s);
    }

    /// Also while somebody still has the service.
    #[tokio::test]
    async fn the_port_is_free_after_closing() {
        let mut o = MainlineServiceOptions {
            ips: vec![Ipv4Addr::LOCALHOST.into()],
            ..Default::default()
        };
        let s = start_mainline(o.clone()).unwrap();
        o.port = s.port;
        assert!(start_mainline(o.clone()).is_err(), "taken");
        close_mainline(&s);
        while !mainline_ended(&s) {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        close_mainline(&start_mainline(o).unwrap());
    }

    #[test]
    fn where_the_socket_is() {
        for (ips, want) in [
            ("", "0.0.0.0"),
            ("0.0.0.0 ::", "0.0.0.0"),
            ("::", "0.0.0.0"),
            ("127.0.0.1 192.0.2.7", "192.0.2.7"),
            ("::1 127.0.0.2", "127.0.0.2"),
            ("::1", "127.0.0.1"),
        ] {
            let list = ips.split_whitespace().map(|ip| ip.parse().unwrap());
            let list: Vec<IpAddr> = list.collect();
            assert_eq!(mainline_ip(&list).to_string(), want, "{ips}");
        }
    }
}
