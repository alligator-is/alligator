//! One UDP socket for everything (PLANUNG QU4h, QU4i): an endpoint of s2n-quic that listens, one that
//! dials, and the packets of the DHT. s2n-quic has a socket for each endpoint; its interface for the
//! IO is public, though, and so are the parts of its own (`s2n-quic-platform`). One task reads the
//! socket and sorts, each endpoint gets its packets from a queue.
use std::collections::hash_map::RandomState;
use std::hash::BuildHasher;
use std::io;
use std::net::SocketAddr;
use std::ops::Range;
use std::pin::Pin;
use std::sync::Arc;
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
use tokio::sync::mpsc;
use tokio::time::{Instant, Sleep};

/// Length of our connection IDs; the first half is random, the second says that the dialing endpoint
/// gave it.
const ID: usize = 16;
const PACKETS: usize = 4096;

/// Who a packet is for.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum To {
    Dht,
    Listener,
    Dialer,
    /// No ID of the dialer, but it could be a stateless reset for it.
    Both,
}

/// The connection IDs of the dialing endpoint. A peer chooses the ID of its first packet itself, so
/// telling by a single bit would send half of the new connections to the wrong side.
#[derive(Clone, Default)]
pub struct DialerIds(Arc<RandomState>);

impl DialerIds {
    fn tag(&self, random: &[u8]) -> [u8; 8] {
        self.0.hash_one(random).to_be_bytes()
    }

    fn has(&self, id: &[u8]) -> bool {
        id.len() == ID && id[8..] == self.tag(&id[..8])
    }
}

impl Generator for DialerIds {
    fn generate(&mut self, _: &ConnectionInfo) -> LocalId {
        let mut id = [0; ID];
        getrandom::fill(&mut id[..8]).expect("random bytes");
        let tag = self.tag(&id[..8]);
        id[8..].copy_from_slice(&tag);
        LocalId::try_from_bytes(&id).expect("a valid length")
    }
}

impl Validator for DialerIds {
    fn validate(&self, _: &ConnectionInfo, buffer: &[u8]) -> Option<usize> {
        (buffer.len() >= ID).then_some(ID)
    }
}

/// Sorts a packet by its first byte (RFC 9000 17) and its connection ID.
pub fn sort(p: &[u8], ids: &DialerIds) -> To {
    match p.first().map(|b| b >> 6) {
        None | Some(0) => To::Dht,
        Some(1) => match p.get(1..1 + ID) {
            Some(id) if ids.has(id) => To::Dialer,
            _ => To::Both,
        },
        // a long header: version, length of the ID, ID
        _ => {
            let id = p.get(5).and_then(|n| p.get(6..6 + usize::from(*n)));
            if id.is_some_and(|id| ids.has(id)) {
                To::Dialer
            } else {
                To::Listener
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

impl Batch {
    fn push(&mut self, h: Header<PathHandle>, p: &[u8]) {
        let start = self.bytes.len();
        self.bytes.extend_from_slice(p);
        self.packets.push((h, start..self.bytes.len()));
    }
}

fn send_batch(to: &mpsc::Sender<Batch>, b: &mut Batch) {
    if !b.packets.is_empty() {
        let _ = to.try_send(std::mem::take(b)); // full: lost, as at the socket
    }
}

/// The queue of an endpoint, in place of its socket.
pub struct Inbox {
    from: mpsc::Receiver<Batch>,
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

/// The IO of one endpoint at the shared socket.
pub struct SharedIo {
    socket: socket2::Socket,
    from: mpsc::Receiver<Batch>,
}

#[cfg(unix)]
type Async = tokio::io::unix::AsyncFd<std::net::UdpSocket>;
#[cfg(not(unix))]
type Async = tokio::net::UdpSocket;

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
        tokio::spawn(task);
        let tx = socket::io::tx::Tx::new(vec![producer], gso, config.max_mtu());
        e.set_mtu_config(config);
        let events = EventLoop {
            endpoint: e,
            clock: TokioClock(StdClock::default()),
            rx: Inbox {
                from: self.from,
                next: None,
            },
            tx,
            cooldown: cooldown("ENDPOINT"),
            stats,
        };
        tokio::spawn(events.start(local));
        Ok(local)
    }
}

pub struct Shared {
    pub addr: SocketAddr,
    pub listener: SharedIo,
    pub dialer: SharedIo,
    pub ids: DialerIds,
    /// Packets that are not QUIC, and the socket to send such.
    pub dht: (tokio::net::UdpSocket, mpsc::Receiver<(SocketAddr, Vec<u8>)>),
}

/// Opens the socket and begins to sort. It ends once nobody takes packets any more.
pub fn open(at: SocketAddr) -> io::Result<Shared> {
    let s = syscall::bind_udp(at, false, false, false)?;
    s.set_send_buffer_size(7 << 20)?;
    s.set_recv_buffer_size(7 << 20)?;
    let gro = syscall::configure_gro(&s);
    syscall::configure_pktinfo(&s);
    syscall::configure_tos(&s);
    let local = addr(&s)?;
    let len = if gro { u16::MAX } else { 1500 };
    let entries = messages(8 << 20, len.into());
    let (producer, consumer) = socket::ring::pair::<Message>(entries, len.into());
    let (sent, _) = socket::stats::channel();
    let from = into_async(s.try_clone()?)?;
    tokio::spawn(socket::task::Receiver::new(
        producer,
        from,
        None,
        cooldown("RX"),
        sent,
    ));
    let max = MaxMtu::try_from(len).map_err(io::Error::other)?;
    let mut rx = socket::io::rx::Rx::new(vec![consumer], max, SocketAddress::from(local).into());

    let (to_listener, listener) = mpsc::channel(PACKETS / 32);
    let (to_dialer, dialer) = mpsc::channel(PACKETS / 32);
    let (to_dht, dht) = mpsc::channel(PACKETS);
    let ids = DialerIds::default();
    let own = ids.clone();
    tokio::spawn(async move {
        while rx.ready().await.is_ok() {
            let (mut l, mut d) = (Batch::default(), Batch::default());
            rx.queue(|q| {
                q.for_each(|h, p| match sort(p, &own) {
                    To::Listener => l.push(h, p),
                    To::Dialer => d.push(h, p),
                    To::Both => {
                        l.push(h, p);
                        d.push(h, p);
                    }
                    To::Dht => {
                        let from = SocketAddr::from(*h.path.remote_address());
                        let _ = to_dht.try_send((from, p.to_vec()));
                    }
                });
            });
            send_batch(&to_listener, &mut l);
            send_batch(&to_dialer, &mut d);
        }
    });
    let for_dht = s.try_clone()?;
    for_dht.set_nonblocking(true)?;
    Ok(Shared {
        addr: local,
        dialer: SharedIo {
            socket: s.try_clone()?,
            from: dialer,
        },
        listener: SharedIo {
            socket: s,
            from: listener,
        },
        ids,
        dht: (tokio::net::UdpSocket::from_std(for_dht.into())?, dht),
    })
}
