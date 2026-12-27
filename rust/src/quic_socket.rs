//! One UDP socket for everything (SPEC 3.2, PLANUNG QU4h, QU4i): an endpoint of s2n-quic that
//! listens, one that dials, and the packets of the own DHT. A peer therefore sees calls come from the
//! port the node listens at. s2n-quic has a socket for each endpoint; its interface for the IO is
//! public, though, and so are the parts of its own IO in `s2n-quic-core` and `s2n-quic-platform`.
//! Both crates call themselves internal, therefore Cargo.toml names their exact versions. One task
//! reads the socket and sorts, each endpoint gets its packets from a queue.

use std::collections::hash_map::RandomState;
use std::hash::BuildHasher;
use std::io;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::ops::Range;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::task::{Context, Poll};
use std::time::Duration;

use s2n_quic::provider::connection_id::{ConnectionInfo, Generator, LocalId, Validator};
use s2n_quic_core::endpoint::Endpoint;
use s2n_quic_core::event::EndpointPublisher;
use s2n_quic_core::inet::{SocketAddress, datagram::Header};
use s2n_quic_core::io::event_loop::EventLoop;
use s2n_quic_core::io::rx::{Queue, Rx};
use s2n_quic_core::path::{Handle as _, MaxMtu, mtu};
use s2n_quic_core::time::{Clock, ClockWithTimer, StdClock, Timestamp, clock};
use s2n_quic_platform::features::{Gso, gso::MaxSegments};
use s2n_quic_platform::io::tokio::{PathHandle, cooldown};
use s2n_quic_platform::message::default::Message;
use s2n_quic_platform::{socket, syscall};
use tokio::net::UdpSocket;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio::time::{Instant, Sleep};

/// Length of our connection IDs: 8 random bytes, then 8 that say which endpoint gave the ID.
const ID: usize = 16;
/// Room for what arrives before a task gets to it, in bytes: in the socket's ring and in the queue of
/// each endpoint. What comes beyond is lost, as at a socket.
const ROOM: u32 = 8 << 20;
/// Packets of the DHT that wait.
const DHT_PACKETS: usize = 1024;

/// Who a packet is for.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum PacketFor {
    Dht,
    Listener,
    Dialer,
    /// A short packet with an ID that none of the two gave.
    Unknown,
}

/// The connection IDs of one endpoint. The peer chooses the ID of its first packet itself, so telling
/// by a single bit would send half of the new connections to the wrong side.
#[derive(Clone)]
pub struct ConnectionIds {
    hash: Arc<RandomState>,
    dialer: bool,
}

fn id_tag(ids: &ConnectionIds, random: &[u8]) -> [u8; 8] {
    ids.hash.hash_one((ids.dialer, random)).to_be_bytes()
}

fn gave(ids: &ConnectionIds, id: &[u8]) -> bool {
    id.len() == ID && id[8..] == id_tag(ids, &id[..8])
}

/// The IDs of the listening and of the dialing endpoint.
pub fn connection_ids() -> (ConnectionIds, ConnectionIds) {
    let hash = Arc::new(RandomState::new());
    let listener = ConnectionIds {
        hash: hash.clone(),
        dialer: false,
    };
    (listener, ConnectionIds { hash, dialer: true })
}

impl Generator for ConnectionIds {
    fn generate(&mut self, _: &ConnectionInfo) -> LocalId {
        let mut id = [0; ID];
        getrandom::fill(&mut id[..8]).expect("random bytes of the system");
        let tag = id_tag(self, &id[..8]);
        id[8..].copy_from_slice(&tag);
        LocalId::try_from_bytes(&id).expect("a valid length")
    }
}

impl Validator for ConnectionIds {
    fn validate(&self, _: &ConnectionInfo, buffer: &[u8]) -> Option<usize> {
        (buffer.len() >= ID).then_some(ID)
    }
}

/// Sorts a packet by its first byte (RFC 9000 17; a packet of the DHT begins with two zero bits,
/// SPEC 2.1) and its connection ID.
pub fn sort_packet(p: &[u8], listener: &ConnectionIds, dialer: &ConnectionIds) -> PacketFor {
    match p.first().map(|b| b >> 6) {
        None | Some(0) => PacketFor::Dht,
        Some(1) => match p.get(1..1 + ID) {
            Some(id) if gave(listener, id) => PacketFor::Listener,
            Some(id) if gave(dialer, id) => PacketFor::Dialer,
            _ => PacketFor::Unknown,
        },
        // a long header: version, length of the ID, ID
        _ => {
            let id = p.get(5).and_then(|n| p.get(6..6 + usize::from(*n)));
            if id.is_some_and(|id| gave(dialer, id)) {
                PacketFor::Dialer
            } else {
                PacketFor::Listener
            }
        }
    }
}

/// Packets that arrived together.
#[derive(Default)]
struct Batch {
    bytes: Vec<u8>,
    packets: Vec<(Header<PathHandle>, Range<usize>)>,
}

fn push_packet(b: &mut Batch, h: Header<PathHandle>, p: &[u8]) {
    let start = b.bytes.len();
    b.bytes.extend_from_slice(p);
    b.packets.push((h, start..b.bytes.len()));
}

/// The way into the queue of an endpoint, with the bytes that wait there.
struct Outbox {
    to: mpsc::UnboundedSender<Batch>,
    waiting: Arc<AtomicUsize>,
}

fn send_batch(o: &Outbox, b: Batch) {
    let n = b.bytes.len();
    if n > 0 && o.waiting.load(Relaxed) < ROOM as usize {
        o.waiting.fetch_add(n, Relaxed);
        let _ = o.to.send(b);
    }
}

fn mailbox() -> (Outbox, Inbox) {
    let (to, from) = mpsc::unbounded_channel();
    let waiting = Arc::new(AtomicUsize::new(0));
    let inbox = Inbox {
        from,
        waiting: waiting.clone(),
        next: None,
    };
    (Outbox { to, waiting }, inbox)
}

/// The queue of an endpoint, in place of its socket.
pub struct Inbox {
    from: mpsc::UnboundedReceiver<Batch>,
    waiting: Arc<AtomicUsize>,
    next: Option<Batch>,
}

impl Rx for Inbox {
    type PathHandle = PathHandle;
    type Queue = Self;
    type Error = ();

    fn poll_ready(&mut self, cx: &mut Context) -> Poll<Result<(), ()>> {
        if self.next.is_some() {
            return Poll::Ready(Ok(()));
        }
        self.from.poll_recv(cx).map(|b| {
            self.next = b;
            if self.next.is_some() { Ok(()) } else { Err(()) }
        })
    }

    fn queue<F: FnOnce(&mut Self)>(&mut self, f: F) {
        f(self);
    }

    fn handle_error<E: EndpointPublisher>(self, (): (), _: &mut E) {}
}

impl Queue for Inbox {
    type Handle = PathHandle;

    fn for_each<F: FnMut(Header<PathHandle>, &mut [u8])>(&mut self, mut each: F) {
        while let Some(mut b) = self.next.take().or_else(|| self.from.try_recv().ok()) {
            self.waiting.fetch_sub(b.bytes.len(), Relaxed);
            for (h, at) in b.packets {
                each(h, &mut b.bytes[at]);
            }
        }
    }

    fn is_empty(&self) -> bool {
        self.next.is_none()
    }
}

/// The clock of s2n-quic with the timer of tokio.
#[derive(Clone)]
struct TokioClock(StdClock);

struct Timer {
    clock: StdClock,
    at: Option<Timestamp>,
    sleep: Pin<Box<Sleep>>,
}

impl Clock for TokioClock {
    fn get_time(&self) -> Timestamp {
        self.0.get_time()
    }
}

impl ClockWithTimer for TokioClock {
    type Timer = Timer;

    fn timer(&self) -> Timer {
        Timer {
            clock: self.0,
            at: None,
            sleep: Box::pin(tokio::time::sleep(Duration::ZERO)),
        }
    }
}

impl clock::Timer for Timer {
    fn poll_ready(&mut self, cx: &mut Context) -> Poll<()> {
        if self.at.is_none() {
            return Poll::Pending;
        }
        let r = self.sleep.as_mut().poll(cx);
        if r.is_ready() {
            self.at = None;
        }
        r
    }

    fn update(&mut self, at: Timestamp) {
        if self.at != Some(at) {
            let left = at.saturating_duration_since(self.clock.get_time());
            self.sleep.as_mut().reset(Instant::now() + left);
            self.at = Some(at);
        }
    }
}

/// Held by every task that has the socket.
type Port = Arc<watch::Sender<()>>;

fn spawn_at<F: Future + Send + 'static>(port: &Port, task: F) -> JoinHandle<()> {
    let port = port.clone();
    tokio::spawn(async move {
        let _port = port; // goes after the task and its socket
        let mut task = Box::pin(task);
        (&mut task).await;
    })
}

/// The IO of one endpoint at the shared socket.
pub struct SharedIo {
    port: Port,
    socket: socket2::Socket,
    from: Inbox,
}

#[cfg(unix)]
type Async = tokio::io::unix::AsyncFd<std::net::UdpSocket>;
#[cfg(not(unix))]
type Async = UdpSocket;

fn async_socket(s: socket2::Socket) -> io::Result<UdpSocket> {
    s.set_nonblocking(true)?;
    UdpSocket::from_std(s.into())
}

// from tokio 1.55 on `AsyncFd::new` is called `register`, and the old name is deprecated
#[allow(deprecated)]
fn into_async(s: socket2::Socket) -> io::Result<Async> {
    s.set_nonblocking(true)?;
    #[cfg(unix)]
    return Async::new(s.into());
    #[cfg(not(unix))]
    Async::from_std(s.into())
}

fn addr(s: &socket2::Socket) -> io::Result<SocketAddr> {
    s.local_addr()?
        .as_socket()
        .ok_or(io::ErrorKind::InvalidInput.into())
}

/// As s2n-quic itself does it: a power of two of messages, each with room for `len` bytes.
fn messages(bytes: u32, len: u32) -> u32 {
    (bytes / len).next_power_of_two()
}

impl s2n_quic::provider::io::Provider for SharedIo {
    type PathHandle = PathHandle;
    type Error = io::Error;

    fn start<E: Endpoint<PathHandle = PathHandle>>(self, mut e: E) -> io::Result<SocketAddress> {
        let local: SocketAddress = addr(&self.socket)?.into();
        let config = if syscall::configure_mtu_disc(&self.socket) {
            mtu::Config::builder().build().map_err(io::Error::other)?
        } else {
            mtu::Config::MIN
        };
        let gso = Gso::from(MaxSegments::DEFAULT);
        let mtu = u32::from(u16::from(config.max_mtu()));
        let len = (mtu * gso.max_segments() as u32).min(u16::MAX.into());
        let (producer, consumer) = socket::ring::pair::<Message>(messages(128 << 10, len), len);
        let (sent, stats) = socket::stats::channel();
        let to = into_async(self.socket)?;
        let task = socket::task::Sender::new(consumer, to, gso.clone(), cooldown("TX"), sent);
        spawn_at(&self.port, task);
        let tx = socket::io::tx::Tx::new(vec![producer], gso, config.max_mtu());
        e.set_mtu_config(config);
        let events = EventLoop {
            endpoint: e,
            clock: TokioClock(StdClock::default()),
            rx: self.from,
            tx,
            cooldown: cooldown("ENDPOINT"),
            stats,
        };
        spawn_at(&self.port, events.start(local));
        Ok(local)
    }
}

/// Wakes both endpoints when it is dropped. An endpoint of s2n-quic whose `Client` or `Server` is gone
/// looks for that only when something else happens, a packet for example; without one it would
/// keep the port forever.
pub struct WakeAtEnd(Vec<mpsc::UnboundedSender<Batch>>);

impl Drop for WakeAtEnd {
    fn drop(&mut self) {
        for to in &self.0 {
            let _ = to.send(Batch::default());
        }
    }
}

/// The part of the shared socket for packets that are not QUIC.
pub struct DhtPackets {
    pub socket: UdpSocket,
    pub from: mpsc::Receiver<(SocketAddr, Vec<u8>)>,
}

/// A UDP socket with its three users. Each one that is not needed can be dropped; the port is free
/// again once all three are.
pub struct SharedSocket {
    pub addr: SocketAddr,
    pub listener: (SharedIo, ConnectionIds),
    pub dialer: (SharedIo, ConnectionIds),
    pub dht: DhtPackets,
    /// To send what is not QUIC from this port.
    pub beside: std::net::UdpSocket,
    /// Its other side is gone once no endpoint has the socket any more.
    pub port: watch::Receiver<()>,
    /// To be dropped after the `Client` and the `Server`.
    pub wake: WakeAtEnd,
}

/// How much room the system gives a QUIC port for what arrives, in bytes, if that is little: less than half
/// of what we ask for. Under Linux `net.core.rmem_max` is the limit, usually 208 KiB; `None` elsewhere.
/// Tried with a socket of its own: the node may run in another program, and in a container the setting
/// cannot be read.
pub fn small_quic_buffer() -> Option<usize> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let s = syscall::bind_udp((Ipv4Addr::LOCALHOST, 0), false, false, false).ok()?;
    s.set_recv_buffer_size(ROOM as usize).ok();
    // Linux names twice of what it gives, the other half is for its own accounts (socket(7))
    let got = s.recv_buffer_size().ok()? / 2;
    (got < ROOM as usize / 2).then_some(got)
}

/// Opens the socket and begins to sort.
pub fn open_shared_socket(at: SocketAddr) -> io::Result<SharedSocket> {
    let s = syscall::bind_udp(at, false, false, at.is_ipv6())?;
    // more than the usual 64 to 200 KB, or fast peers lose packets here; the system may give less
    s.set_send_buffer_size(ROOM as usize).ok();
    s.set_recv_buffer_size(ROOM as usize).ok();
    let gro = syscall::configure_gro(&s);
    syscall::configure_pktinfo(&s);
    syscall::configure_tos(&s);
    let local = addr(&s)?;
    let len = if gro { u16::MAX } else { 1500 };
    let (producer, consumer) =
        socket::ring::pair::<Message>(messages(ROOM, len.into()), len.into());
    let (sent, _) = socket::stats::channel();
    let from = into_async(s.try_clone()?)?;
    let reader = socket::task::Receiver::new(producer, from, None, cooldown("RX"), sent);
    let (port, free) = watch::channel(());
    let port = Arc::new(port);
    let reader = spawn_at(&port, reader);
    let max = MaxMtu::try_from(len).map_err(io::Error::other)?;
    let rx = socket::io::rx::Rx::new(vec![consumer], max, SocketAddress::from(local).into());

    let (to_listener, listener) = mailbox();
    let (to_dialer, dialer) = mailbox();
    let (to_dht, dht) = mpsc::channel(DHT_PACKETS);
    let (listener_ids, dialer_ids) = connection_ids();
    let io = |from| -> io::Result<SharedIo> {
        let socket = s.try_clone()?;
        let port = port.clone();
        Ok(SharedIo { port, socket, from })
    };
    let shared = SharedSocket {
        addr: local,
        port: free,
        wake: WakeAtEnd(vec![to_listener.to.clone(), to_dialer.to.clone()]),
        listener: (io(listener)?, listener_ids.clone()),
        dialer: (io(dialer)?, dialer_ids.clone()),
        dht: DhtPackets {
            socket: async_socket(s.try_clone()?)?,
            from: dht,
        },
        beside: s.try_clone()?.into(), // does not wait, like all of them
    };
    tokio::spawn(async move {
        let unused = async {
            tokio::join!(
                to_listener.to.closed(),
                to_dialer.to.closed(),
                to_dht.closed()
            );
        };
        let ids = (&listener_ids, &dialer_ids);
        tokio::select! {
            () = sort_packets(rx, ids, &to_listener, &to_dialer, &to_dht) => {}
            () = unused => {}
        }
        reader.abort(); // it holds the socket and would wait for one more packet
    });
    Ok(shared)
}

/// The dialing endpoint does not learn at which own address a packet has arrived. It would send from
/// that one only, also after a network change, when it is gone; so the system chooses (PLANUNG QU4j).
fn anywhere(mut h: Header<PathHandle>) -> Header<PathHandle> {
    let any: SocketAddr = match SocketAddr::from(*h.path.remote_address()) {
        SocketAddr::V4(_) => (Ipv4Addr::UNSPECIFIED, 0).into(),
        SocketAddr::V6(_) => (Ipv6Addr::UNSPECIFIED, 0).into(),
    };
    h.path.set_local_address(SocketAddress::from(any).into());
    h
}

async fn sort_packets(
    mut rx: impl Rx<PathHandle = PathHandle, Queue: Queue<Handle = PathHandle>>,
    (listener_ids, dialer_ids): (&ConnectionIds, &ConnectionIds),
    to_listener: &Outbox,
    to_dialer: &Outbox,
    to_dht: &mpsc::Sender<(SocketAddr, Vec<u8>)>,
) {
    while rx.ready().await.is_ok() {
        let (mut l, mut d) = (Batch::default(), Batch::default());
        rx.queue(|q| {
            q.for_each(|h, p| match sort_packet(p, listener_ids, dialer_ids) {
                PacketFor::Listener => push_packet(&mut l, h, p),
                PacketFor::Dialer => push_packet(&mut d, anywhere(h), p),
                // may be a stateless reset, for either of them
                PacketFor::Unknown => {
                    push_packet(&mut l, h, p);
                    push_packet(&mut d, anywhere(h), p);
                }
                PacketFor::Dht => {
                    let from = SocketAddr::from(*h.path.remote_address());
                    let _ = to_dht.try_send((from, p.to_vec()));
                }
            });
        });
        send_batch(to_listener, l);
        send_batch(to_dialer, d);
    }
}
