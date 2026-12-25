//! QUIC with quiche instead of quinn (PLANUNG QU5): its BBR is version 2, from the QUIC of Chromium.
//! quiche only computes the protocol; the socket, the timers and the waiting streams are here. Only
//! with Noise inside every stream (QU4d).
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::poll_fn;
use std::io::{self, ErrorKind, IoSliceMut};
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard};
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant};

use alligator::identity::Profile;
use boring::pkey::PKey;
use boring::ssl::{SslContextBuilder, SslMethod};
use boring::x509::X509;
use quiche::{Config, CongestionControlAlgorithm, ConnectionId, RecvInfo, Shutdown};
use quinn::udp::{RecvMeta, Transmit, UdpSocketState};
use tokio::io::{AsyncRead, AsyncWrite, Interest, ReadBuf};
use tokio::net::UdpSocket;
use tokio::sync::Notify;

use crate::link::{ALPN_TWICE, Call, Fail, Keys, Link, confirm, directions, handshake};
use crate::tls;

const CID: usize = 16;
/// The largest packet that fits into 1500 bytes, as quinn finds it.
const SIZE: usize = 1452;
/// Timers are exact to a millisecond: a packet may go out that much too early.
const EARLY: Duration = Duration::from_millis(1);
/// Buffers for packets that arrive together, each with room for a train of them.
const TRAINS: usize = 8;

/// The port over that of TCP and quinn, with CUBIC and with BBR.
pub fn port(bbr: bool) -> u16 {
    if bbr { 10000 } else { 9000 }
}

struct State {
    conn: quiche::Connection,
    readers: HashMap<u64, Waker>,
    writers: HashMap<u64, Waker>,
    /// For a connection, a stream of the other side, or room for one more.
    waiting: Vec<Waker>,
    next: u64,
    /// The first number that the other side has not used, and those before it that are missing.
    expected: u64,
    missing: HashSet<u64>,
    arrived: VecDeque<u64>,
}

pub struct Quiche {
    state: Mutex<State>,
    /// There may be something to send.
    changed: Notify,
}

fn lock(q: &Quiche) -> MutexGuard<'_, State> {
    q.state.lock().expect("lock")
}

fn create(conn: quiche::Connection) -> Arc<Quiche> {
    let own = u64::from(conn.is_server());
    Arc::new(Quiche {
        state: Mutex::new(State {
            conn,
            readers: HashMap::new(),
            writers: HashMap::new(),
            waiting: Vec::new(),
            next: own,
            expected: 1 - own,
            missing: HashSet::new(),
            arrived: VecDeque::new(),
        }),
        changed: Notify::new(),
    })
}

fn over(s: &State) -> bool {
    s.conn.is_closed() || s.conn.is_draining()
}

fn is_new(s: &mut State, id: u64) -> bool {
    if id % 4 != s.expected % 4 {
        return false;
    }
    if id < s.expected {
        return s.missing.remove(&id);
    }
    s.missing.extend((s.expected..id).step_by(4));
    s.expected = id + 4;
    true
}

/// Wakes everything that can go on.
fn wake(s: &mut State) {
    for id in s.conn.readable() {
        if is_new(s, id) {
            s.arrived.push_back(id);
        }
        if let Some(w) = s.readers.remove(&id) {
            w.wake();
        }
    }
    if !s.writers.is_empty() {
        for id in s.conn.writable() {
            if let Some(w) = s.writers.remove(&id) {
                w.wake();
            }
        }
    }
    if over(s) {
        let all = s.readers.drain().chain(s.writers.drain());
        all.for_each(|(_, w)| w.wake());
    }
    s.waiting.drain(..).for_each(Waker::wake);
}

/// Waits until `f` gives something.
async fn until<T>(q: &Quiche, mut f: impl FnMut(&mut State) -> Option<T>) -> Result<T, Fail> {
    poll_fn(|cx| {
        let mut s = lock(q);
        if let Some(x) = f(&mut s) {
            return Poll::Ready(Ok(x));
        }
        if over(&s) {
            return Poll::Ready(Err("closed".into()));
        }
        s.waiting.push(cx.waker().clone());
        Poll::Pending
    })
    .await
}

// ---- streams

pub struct Receive {
    q: Arc<Quiche>,
    id: u64,
    ended: bool,
}

pub struct Send {
    q: Arc<Quiche>,
    id: u64,
    ended: bool,
}

fn halves(q: &Arc<Quiche>, id: u64) -> (Receive, Send) {
    let (r, s) = (q.clone(), q.clone());
    let ended = false;
    (Receive { q: r, id, ended }, Send { q: s, id, ended })
}

/// What a stream says that cannot go on: wait, or an error.
fn blocked<T>(e: quiche::Error, over: bool, wait: impl FnOnce()) -> Poll<io::Result<T>> {
    if e == quiche::Error::Done && !over {
        wait();
        return Poll::Pending;
    }
    Poll::Ready(Err(ErrorKind::ConnectionReset.into()))
}

impl AsyncRead for Receive {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.ended {
            return Poll::Ready(Ok(()));
        }
        let (q, id) = (self.q.clone(), self.id);
        let mut s = lock(&q);
        match s.conn.stream_recv(id, buf.initialize_unfilled()) {
            Ok((n, end)) => {
                buf.advance(n);
                self.ended = end;
                q.changed.notify_one(); // the window may have grown
                Poll::Ready(Ok(()))
            }
            Err(e) => blocked(e, over(&s), || {
                s.readers.insert(id, cx.waker().clone());
            }),
        }
    }
}

impl AsyncWrite for Send {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let mut s = lock(&self.q);
        match s.conn.stream_send(self.id, buf, false) {
            Ok(n) => {
                self.q.changed.notify_one();
                Poll::Ready(Ok(n))
            }
            Err(e) => blocked(e, over(&s), || {
                s.writers.insert(self.id, cx.waker().clone());
            }),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        finish(&mut self);
        Poll::Ready(Ok(()))
    }
}

/// The end of a stream needs no room in the windows.
pub fn finish(tx: &mut Send) {
    if !std::mem::replace(&mut tx.ended, true) {
        lock(&tx.q).conn.stream_send(tx.id, b"", true).ok();
        tx.q.changed.notify_one();
    }
}

impl Drop for Send {
    fn drop(&mut self) {
        if !self.ended {
            let _ = lock(&self.q)
                .conn
                .stream_shutdown(self.id, Shutdown::Write, 0);
            self.q.changed.notify_one();
        }
    }
}

impl Drop for Receive {
    fn drop(&mut self) {
        if !self.ended {
            let _ = lock(&self.q)
                .conn
                .stream_shutdown(self.id, Shutdown::Read, 0);
            self.q.changed.notify_one();
        }
    }
}

// ---- packets

struct Socket {
    io: UdpSocket,
    state: UdpSocketState,
    local: SocketAddr,
}

fn bind(addr: SocketAddr) -> Result<Arc<Socket>, Fail> {
    let s = std::net::UdpSocket::bind(addr)?;
    s.set_nonblocking(true)?;
    let state = UdpSocketState::new((&s).into())?;
    state.set_recv_buffer_size((&s).into(), 7 << 20).ok();
    state.set_send_buffer_size((&s).into(), 7 << 20).ok();
    let local = s.local_addr()?;
    let io = UdpSocket::from_std(s)?;
    Ok(Arc::new(Socket { io, state, local }))
}

/// Packets of the same size, except for the last one, that go out together.
struct Train {
    len: usize,
    size: usize,
    to: SocketAddr,
    at: Instant,
}

/// The next train; a packet that does not fit into it any more waits in `later`.
fn fill(s: &mut State, out: &mut [u8], later: &mut Option<Train>, most: usize) -> Option<Train> {
    let end = out.len() - SIZE;
    let mut t = match later.take() {
        Some(t) => {
            out.copy_within(end..end + t.len, 0);
            t
        }
        None => {
            let (len, to) = s.conn.send(&mut out[..SIZE]).ok()?;
            let (to, at) = (to.to, to.at);
            Train {
                len,
                size: len,
                to,
                at,
            }
        }
    };
    let room = s.conn.send_quantum().min(end).min(most * t.size);
    while t.len % t.size == 0 && t.len + t.size <= room {
        let Ok((len, i)) = s.conn.send(&mut out[t.len..t.len + SIZE]) else {
            break;
        };
        if len > t.size || i.to != t.to || i.at > t.at + EARLY {
            out.copy_within(t.len..t.len + len, end);
            let (to, at) = (i.to, i.at);
            *later = Some(Train {
                len,
                size: len,
                to,
                at,
            });
            break;
        }
        t.len += len;
    }
    Some(t)
}

async fn send_train(s: &Socket, t: &Train, out: &[u8]) {
    let transmit = Transmit {
        destination: t.to,
        ecn: None,
        contents: &out[..t.len],
        segment_size: (t.len > t.size).then_some(t.size),
        src_ip: None,
    };
    let send = || s.state.send((&s.io).into(), &transmit);
    while let Err(e) = s.io.try_io(Interest::WRITABLE, send) {
        if e.kind() != ErrorKind::WouldBlock || s.io.writable().await.is_err() {
            return; // as if it was lost
        }
    }
}

/// Sends what the connection has, at the times that it names, until the connection is over.
async fn drive(q: Arc<Quiche>, socket: Arc<Socket>) {
    let mut out = vec![0; 64 << 10];
    let (mut later, mut ready) = (None, None);
    let most = socket.state.max_gso_segments();
    loop {
        let timeout = {
            let mut s = lock(&q);
            if s.conn
                .timeout_instant()
                .is_some_and(|t| t <= Instant::now())
            {
                s.conn.on_timeout();
                wake(&mut s);
            }
            if ready.is_none() {
                ready = fill(&mut s, &mut out, &mut later, most);
                wake(&mut s);
            }
            if s.conn.is_closed() {
                return wake(&mut s);
            }
            s.conn.timeout_instant()
        };
        if let Some(t) = ready.take_if(|t| t.at <= Instant::now() + EARLY) {
            send_train(&socket, &t, &out).await;
            continue;
        }
        let paced = ready.as_ref().map(|t| t.at);
        let at = timeout.into_iter().chain(paced).min();
        let at = at.unwrap_or_else(|| Instant::now() + Duration::from_secs(60));
        tokio::select! {
            () = q.changed.notified(), if ready.is_none() => {}
            () = tokio::time::sleep_until(at.into()) => {}
        }
    }
}

/// Hands every packet to the connection that `find` names.
async fn receive(
    socket: Arc<Socket>,
    mut find: impl FnMut(&mut [u8], SocketAddr) -> Option<Arc<Quiche>>,
) {
    let mut buffers = vec![vec![0u8; 64 << 10]; TRAINS];
    let mut metas = [RecvMeta::default(); TRAINS];
    while socket.io.readable().await.is_ok() {
        let got = socket.io.try_io(Interest::READABLE, || {
            let mut slices: Vec<_> = buffers.iter_mut().map(|b| IoSliceMut::new(b)).collect();
            socket
                .state
                .recv((&socket.io).into(), &mut slices, &mut metas)
        });
        let Ok(n) = got else { continue };
        for (b, m) in buffers.iter_mut().zip(&metas).take(n) {
            for p in b[..m.len].chunks_mut(m.stride.max(1)) {
                let Some(q) = find(p, m.addr) else { continue };
                let (from, to) = (m.addr, socket.local);
                let mut s = lock(&q);
                s.conn.recv(p, RecvInfo { from, to }).ok();
                wake(&mut s);
                q.changed.notify_one();
            }
        }
    }
}

// ---- connections

fn config(server: bool, bbr: bool, window: u32) -> Result<Config, Fail> {
    let mut b = SslContextBuilder::new(SslMethod::tls())?;
    if server {
        let (cert, key) = tls::certificate();
        b.set_certificate(X509::from_der(&cert)?.as_ref())?;
        b.set_private_key(PKey::private_key_from_pkcs8(key.secret_pkcs8_der())?.as_ref())?;
    }
    let mut c = Config::with_boring_ssl_ctx_builder(quiche::PROTOCOL_VERSION, b)?;
    c.verify_peer(false); // the identity comes from Noise
    c.set_application_protos(&[ALPN_TWICE.as_bytes()])?;
    c.set_max_idle_timeout(60_000);
    c.set_max_send_udp_payload_size(SIZE);
    let stream = u64::from(window) << 20;
    c.set_initial_max_data(8 << 20);
    c.set_max_connection_window(8 << 20);
    c.set_initial_max_stream_data_bidi_local(stream);
    c.set_initial_max_stream_data_bidi_remote(stream);
    c.set_max_stream_window(stream);
    c.set_initial_max_streams_bidi(256);
    c.set_cc_algorithm(if bbr {
        CongestionControlAlgorithm::Bbr2Gcongestion
    } else {
        CongestionControlAlgorithm::CUBIC
    });
    Ok(c)
}

async fn link(q: Arc<Quiche>, profile: Profile, initiator: bool) -> Result<Link, Fail> {
    until(&q, |s| s.conn.is_established().then_some(())).await?;
    let id = if initiator {
        next(&q).await
    } else {
        arrived(&q).await
    }?;
    let (rx, tx) = halves(&q, id);
    let stream = Box::new(tokio::io::join(rx, tx));
    let mut control = handshake(stream, profile, &[], initiator).await?;
    confirm(&mut control, initiator).await?;
    Ok(Link::Quiche {
        q,
        keys: directions(&control),
        _control: Box::new(control),
    })
}

fn random() -> Result<[u8; CID], Fail> {
    let mut id = [0; CID];
    getrandom::fill(&mut id).map_err(|_| "no random bytes")?;
    Ok(id)
}

pub async fn dial(
    addr: SocketAddr,
    profile: Profile,
    bbr: bool,
    window: u32,
) -> Result<Link, Fail> {
    let socket = bind(([0, 0, 0, 0], 0).into())?;
    let to = SocketAddr::new(addr.ip(), addr.port() + port(bbr));
    let id = random()?;
    let mut c = config(false, bbr, window)?;
    let q = create(quiche::connect(
        None,
        &ConnectionId::from_ref(&id),
        socket.local,
        to,
        &mut c,
    )?);
    let own = q.clone();
    let reading = tokio::spawn(receive(socket.clone(), move |_, _| Some(own.clone())));
    let driven = q.clone();
    tokio::spawn(async move {
        drive(driven, socket).await;
        reading.abort();
    });
    link(q, profile, true).await
}

type Known = Arc<Mutex<HashMap<Vec<u8>, Arc<Quiche>>>>;

pub async fn serve<F: Future<Output = ()> + std::marker::Send + 'static>(
    addr: SocketAddr,
    profile: Profile,
    bbr: bool,
    each: fn(Link) -> F,
) -> Result<(), Fail> {
    let socket = bind(SocketAddr::new(addr.ip(), addr.port() + port(bbr)))?;
    let mut config = config(true, bbr, 4)?;
    let known = Known::default();
    println!("listening {addr}");
    let answering = socket.clone();
    let find = move |p: &mut [u8], from| {
        let h = quiche::Header::from_slice(p, CID).ok()?;
        let mut all = known.lock().expect("lock");
        if let Some(q) = all.get(&h.dcid[..]) {
            return Some(q.clone());
        }
        if h.ty != quiche::Type::Initial || h.version != quiche::PROTOCOL_VERSION {
            return None;
        }
        let id = random().ok()?;
        let own = ConnectionId::from_ref(&id);
        let q = create(quiche::accept(&own, None, answering.local, from, &mut config).ok()?);
        // the first packets still carry the number that the caller has made up
        let names = [id.to_vec(), h.dcid.to_vec()];
        names
            .iter()
            .for_each(|n| drop(all.insert(n.clone(), q.clone())));
        let (driven, socket, known) = (q.clone(), answering.clone(), known.clone());
        tokio::spawn(async move {
            drive(driven, socket).await;
            let mut all = known.lock().expect("lock");
            names.iter().for_each(|n| drop(all.remove(n)));
        });
        let called = q.clone();
        tokio::spawn(async move {
            let hs = tokio::time::timeout(Duration::from_secs(10), link(called, profile, false));
            if let Ok(Ok(l)) = hs.await {
                each(l).await;
            }
        });
        Some(q)
    };
    receive(socket, find).await;
    Ok(())
}

async fn next(q: &Quiche) -> Result<u64, Fail> {
    until(q, |s| {
        (s.conn.peer_streams_left_bidi() > 0).then(|| {
            s.next += 4;
            s.next - 4
        })
    })
    .await
}

async fn arrived(q: &Quiche) -> Result<u64, Fail> {
    until(q, |s| s.arrived.pop_front()).await
}

pub async fn open(q: &Arc<Quiche>, keys: &Keys) -> Result<Call, Fail> {
    Ok(call(q, keys, next(q).await?))
}

pub async fn accept(q: &Arc<Quiche>, keys: &Keys) -> Result<Call, Fail> {
    Ok(call(q, keys, arrived(q).await?))
}

fn call(q: &Arc<Quiche>, keys: &Keys, id: u64) -> Call {
    let (rx, tx) = halves(q, id);
    Call::Quiche {
        tx,
        rx: tokio::io::BufReader::with_capacity(32 << 10, rx),
        seal: crate::link::stream_sealers(keys, id),
    }
}

pub async fn close(q: &Quiche) {
    lock(q).conn.close(true, 0, b"").ok();
    q.changed.notify_one();
    let closed = poll_fn(|cx| {
        let mut s = lock(q);
        s.waiting.push(cx.waker().clone());
        if s.conn.is_closed() {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    });
    let _ = tokio::time::timeout(Duration::from_secs(3), closed).await;
}
