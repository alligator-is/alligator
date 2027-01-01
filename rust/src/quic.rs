//! QUIC as a transport (SPEC 3.2, PLANUNG QU4): one UDP socket to listen and to dial, the handshake of
//! SPEC 4 on the first stream, then keys for every stream (5.5). Same behaviour as go/quic.go. What a
//! node does with it is in `quic_node.rs`.
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, Mutex as StdMutex};
use std::task::{Context, Poll, ready};
use std::time::{Duration, Instant};

use s2n_quic::application;
use s2n_quic::client::Connect;
use s2n_quic::connection::{Handle, StreamAcceptor};
use s2n_quic::provider::congestion_controller::Bbr;
use s2n_quic::provider::endpoint_limits::{ConnectionAttempt, Limiter, Outcome};
use s2n_quic::provider::limits::Limits;
use s2n_quic::provider::stateless_reset_token::Provider as ResetProvider;
use s2n_quic::provider::tls::rustls as quic_rustls;
use s2n_quic::stream::{BidirectionalStream, ReceiveStream, SendStream};
use s2n_quic::{Client, Connection, Server};
use s2n_quic_core::path::remote_port_blocked;
use s2n_quic_core::stateless_reset::token::{Generator as ResetGenerator, Token as ResetToken};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::sync::{Mutex, watch};
use tokio::time::Sleep;

use crate::datagram::{DatagramOpener, datagram_opener, datagram_sealer};
use crate::dht_blind::blake2s_keyed;
use crate::hello::Hello;
use crate::noise::{HandshakeConfig, Transport};
use crate::quic_datagram::{DatagramEndpoint, QuicDatagrams, datagrams_of};
use crate::quic_line::LineEvents;
use crate::quic_path::{Proven, ProvenPaths, proven_address};
use crate::quic_socket::{ConnectionIds, DhtPackets, SharedIo, WakeAtEnd, open_shared_socket};
use crate::quic_tls::{quic_client_tls, quic_server_tls};
use crate::transport::{
    AcceptOptions, BoxStream, HANDSHAKE_TIMEOUT, RefsFor, SecureConn, TransportError,
    accept_hello_stream_for, connect_hello_with,
};
use crate::transport_stream::{
    TransportStreamCipher, read_stream_message, seal_stream_message, transport_stream_cipher,
    transport_stream_key,
};
use crate::wipe::wipe;

/// From this number of connections that are not complete yet, a new one must first show that its
/// address is its own (`Retry`, RFC 9000 8.1).
pub const QUIC_RETRY_FROM: usize = 16;
/// Connections that are not complete yet, at most (SPEC 9.2).
pub const QUIC_HALF_OPEN: usize = 64;
/// What the other side may send before we have read it: per stream, and per connection (SPEC 9.2).
pub const QUIC_STREAM_WINDOW: u64 = 4 << 20;
pub const QUIC_WINDOW: u64 = 8 << 20;
/// Streams the other side may have open at once: the 64 calls of SPEC 9.2 and room for those that get
/// `ERROR 429`.
pub const QUIC_STREAMS: u64 = 256;
/// Sign of life, so that routers do not forget the connection.
pub const QUIC_KEEP_ALIVE: Duration = Duration::from_secs(20);
/// Without a packet for this long the connection has ended.
pub const QUIC_IDLE: Duration = Duration::from_secs(60);
/// How long a connection waits at its end until the other side has the last bytes.
pub(crate) const QUIC_LINGER: Duration = Duration::from_secs(1);

/// How to open an endpoint.
#[derive(Clone)]
pub struct QuicOptions {
    pub addr: SocketAddr,
    /// Also take connections; otherwise only dial.
    pub listen: bool,
    pub retry_from: usize,
    pub half_open: usize,
    /// Seed of the node, if it has one. After a restart an endpoint that listens then tells the other side of
    /// a connection it no longer knows that it is over (stateless reset, RFC 9000 10.3).
    pub seed: Option<[u8; 32]>,
}

/// The usual options for an address.
pub fn quic_options(addr: SocketAddr, listen: bool) -> QuicOptions {
    QuicOptions {
        addr,
        listen,
        retry_from: QUIC_RETRY_FROM,
        half_open: QUIC_HALF_OPEN,
        seed: None,
    }
}

/// One UDP port to listen and to dial.
pub struct QuicEndpoint {
    pub addr: SocketAddr,
    beside: std::net::UdpSocket,
    client: Client,
    server: Mutex<Option<Server>>,
    /// true once no further connections are wanted
    stop: watch::Sender<bool>,
    /// Its other side is gone once the port is free.
    port: watch::Receiver<()>,
    /// The last field, so that it is dropped last.
    _wake: WakeAtEnd,
}

/// Connections that nobody has finished yet.
struct HalfOpen {
    retry_from: usize,
    max: usize,
}

impl Limiter for HalfOpen {
    fn on_connection_attempt(&mut self, a: &ConnectionAttempt) -> Outcome {
        if remote_port_blocked(a.remote_address.port()) {
            Outcome::drop() // a service that would answer us, e.g. DNS: the address is forged
        } else if !a.address_validated && a.inflight_handshakes >= self.retry_from {
            Outcome::retry()
        } else if a.inflight_handshakes >= self.max {
            Outcome::close()
        } else {
            Outcome::allow()
        }
    }
}

/// The tokens that end connections nobody knows any more, see [`reset_key`]. Both endpoints of a socket get the packets of such a
/// connection; with `SEND` it is one of them that answers, or the answers to the answers would double.
struct Resets<const SEND: bool>([u8; 32]);

impl<const SEND: bool> ResetGenerator for Resets<SEND> {
    const ENABLED: bool = SEND;

    fn generate(&mut self, connection_id: &[u8]) -> ResetToken {
        let hash = blake2s_keyed(&self.0, &[connection_id]);
        ResetToken::try_from(&hash[..16]).expect("16 bytes")
    }
}

impl<const SEND: bool> ResetProvider for Resets<SEND> {
    type Generator = Self;
    type Error = std::convert::Infallible;

    fn start(self) -> Result<Self, Self::Error> {
        Ok(self)
    }
}

/// The key for them. Only the node itself needs it: BLAKE2s-256(key = seed, "alligator/2 quic reset" ‖ IP address ‖
/// port), the address where it listens. Each port has a key of its own, because it tells anybody the token for
/// any connection ID it does not know; with one key for all, the token of a connection of another port would be
/// among them (RFC 9000 21.11, PLANUNG QU6b). Without a seed, or if the port only dials and is another one after a
/// restart, the key is good for this run only.
fn reset_key(seed: Option<[u8; 32]>, at: Option<SocketAddr>) -> [u8; 32] {
    let (Some(seed), Some(at)) = (seed, at) else {
        let mut key = [0; 32];
        getrandom::fill(&mut key).expect("random bytes of the system");
        return key;
    };
    let ip = match at.ip().to_canonical() {
        IpAddr::V4(ip) => ip.octets().to_vec(),
        IpAddr::V6(ip) => ip.octets().to_vec(),
    };
    let port = at.port().to_be_bytes();
    blake2s_keyed(&seed, &[b"alligator/2 quic reset", &ip, &port])
}

fn quic_limits() -> Result<Limits, s2n_quic_core::connection::limits::ValidationError> {
    Limits::new()
        .with_data_window(QUIC_WINDOW)?
        .with_bidirectional_local_data_window(QUIC_STREAM_WINDOW)?
        .with_bidirectional_remote_data_window(QUIC_STREAM_WINDOW)?
        .with_max_open_remote_bidirectional_streams(QUIC_STREAMS)?
        .with_max_open_local_bidirectional_streams(QUIC_STREAMS)?
        .with_max_open_remote_unidirectional_streams(0)?
        .with_max_send_buffer_size(QUIC_STREAM_WINDOW as u32)?
        .with_max_handshake_duration(HANDSHAKE_TIMEOUT)?
        .with_max_keep_alive_period(QUIC_KEEP_ALIVE)?
        .with_max_idle_timeout(QUIC_IDLE)
}

// s2n-quic marks the way for an own configuration of rustls as deprecated, because rustls may change;
// its own builder takes no certificate that nobody checks.
#[allow(deprecated)]
fn start_client<const SEND: bool>(
    (io, ids): (SharedIo, ConnectionIds),
    resets: Resets<SEND>,
) -> io::Result<Client> {
    let tls = quic_rustls::Client::new(quic_client_tls().map_err(io::Error::other)?);
    let infallible = "cannot fail";
    Client::builder()
        .with_tls(tls)
        .expect(infallible)
        .with_io(io)
        .expect(infallible)
        .with_connection_id(ids)
        .expect(infallible)
        .with_congestion_controller(Bbr::default())
        .expect(infallible)
        .with_limits(quic_limits().map_err(io::Error::other)?)
        .expect(infallible)
        .with_stateless_reset_token(resets)
        .expect(infallible)
        .with_datagram(DatagramEndpoint)
        .expect(infallible)
        .with_event((ProvenPaths, LineEvents))
        .expect(infallible)
        .start()
        .map_err(io::Error::other)
}

#[allow(deprecated)]
fn start_server(
    (io, ids): (SharedIo, ConnectionIds),
    resets: Resets<true>,
    half_open: HalfOpen,
) -> io::Result<Server> {
    let tls = quic_rustls::Server::new(quic_server_tls().map_err(io::Error::other)?);
    let infallible = "cannot fail";
    Server::builder()
        .with_tls(tls)
        .expect(infallible)
        .with_io(io)
        .expect(infallible)
        .with_connection_id(ids)
        .expect(infallible)
        .with_congestion_controller(Bbr::default())
        .expect(infallible)
        .with_limits(quic_limits().map_err(io::Error::other)?)
        .expect(infallible)
        .with_stateless_reset_token(resets)
        .expect(infallible)
        .with_endpoint_limits(half_open)
        .expect(infallible)
        .with_datagram(DatagramEndpoint)
        .expect(infallible)
        .with_event((ProvenPaths, LineEvents))
        .expect(infallible)
        .start()
        .map_err(io::Error::other)
}

/// Opens the port. Packets that begin with two zero bits are not QUIC and belong to the own DHT; the
/// second value has them, dropping it means that nobody wants them. The port is free again once the
/// endpoint, its connections and that value are dropped.
pub fn open_quic(o: &QuicOptions) -> io::Result<(QuicEndpoint, DhtPackets)> {
    let s = open_shared_socket(o.addr)?;
    let half_open = HalfOpen {
        retry_from: o.retry_from,
        max: o.half_open,
    };
    let key = reset_key(o.seed, o.listen.then_some(s.addr));
    let (client, server) = if o.listen {
        let server = start_server(s.listener, Resets(key), half_open)?;
        (start_client(s.dialer, Resets::<false>(key))?, Some(server))
    } else {
        (start_client(s.dialer, Resets::<true>(key))?, None)
    };
    let endpoint = QuicEndpoint {
        addr: s.addr,
        beside: s.beside,
        client,
        server: Mutex::new(server),
        stop: watch::Sender::new(false),
        port: s.port,
        _wake: s.wake,
    };
    Ok((endpoint, s.dht))
}

/// Takes no further connections; the open ones stay, and the endpoint still dials.
pub fn stop_quic(e: &QuicEndpoint) {
    e.stop.send_replace(true); // whoever waits in `accept_quic` drops the server
    if let Ok(mut server) = e.server.try_lock() {
        *server = None;
    }
}

/// Sends a packet that is not QUIC, so its first two bits are 0, from the port of the endpoint.
pub(crate) fn send_beside_quic(e: &QuicEndpoint, p: &[u8], to: SocketAddr) -> io::Result<()> {
    e.beside.send_to(p, to).map(|_| ())
}

/// Tells when the port is free, also after the endpoint is dropped: `has_changed` then fails.
pub(crate) fn quic_port(e: &QuicEndpoint) -> watch::Receiver<()> {
    e.port.clone()
}

/// The first stream as the byte stream of a [`SecureConn`]. Shutting it down waits until the other
/// side has everything, because the end of the connection would discard what is still on the way.
struct FirstStream {
    stream: BidirectionalStream,
    ending: Option<Pin<Box<Sleep>>>,
}

impl AsyncRead for FirstStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_read(cx, buf)
    }
}

impl AsyncWrite for FirstStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.stream).poll_write(cx, buf)
    }

    /// The bytes are on their way as soon as they are written; the flush of s2n-quic would wait for
    /// the other side to confirm them.
    fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = &mut *self;
        let ending = (this.ending).get_or_insert_with(|| Box::pin(tokio::time::sleep(QUIC_LINGER)));
        if let Poll::Ready(r) = Pin::new(&mut this.stream).poll_shutdown(cx) {
            return Poll::Ready(r);
        }
        ready!(ending.as_mut().poll(cx));
        Poll::Ready(Ok(()))
    }
}

fn first_stream(stream: BidirectionalStream) -> BoxStream {
    Box::new(FirstStream {
        stream,
        ending: None,
    })
}

/// A connection over QUIC after the handshake.
pub struct QuicConn {
    /// The first stream. It stays open and has its own keys like every stream (5.5). `serve_rpc` takes
    /// it and finds the others in it.
    pub control: SecureConn,
    pub streams: Arc<QuicStreams>,
}

/// Keys of the two directions after the handshake; they themselves encrypt nothing (5.5). Overwritten
/// when they are dropped.
struct QuicKeys {
    send: Box<[u8; 32]>,
    recv: Box<[u8; 32]>,
}

impl Drop for QuicKeys {
    fn drop(&mut self) {
        wipe(&mut self.send[..]);
        wipe(&mut self.recv[..]);
    }
}

/// The further streams of a connection.
pub struct QuicStreams {
    /// where the endpoint is bound
    pub(crate) local: SocketAddr,
    pub(crate) handle: Handle,
    acceptor: Mutex<StreamAcceptor>,
    /// `None` once the connection has ended
    keys: StdMutex<Option<QuicKeys>>,
    /// for fast data (5.7)
    pub(crate) datagrams: Arc<QuicDatagrams>,
}

/// The number of the first stream: the first one the dialing side opens (RFC 9000 2.1).
const FIRST_STREAM: u64 = 0;

/// Gives the first stream its own keys and returns those of the connection.
fn split_keys(t: &mut Transport, initiator: bool) -> QuicKeys {
    let first = |k: &[u8; 32]| Box::new(transport_stream_key(k, FIRST_STREAM));
    let (f1, f2) = (first(&t.k1), first(&t.k2));
    let k1 = std::mem::replace(&mut t.k1, f1);
    let k2 = std::mem::replace(&mut t.k2, f2);
    t.state.rekey_manually(Some(&t.k1), Some(&t.k2));
    let (send, recv) = if initiator { (k1, k2) } else { (k2, k1) };
    QuicKeys { send, recv }
}

fn quic_conn(
    mut control: SecureConn,
    local: SocketAddr,
    handle: Handle,
    acceptor: StreamAcceptor,
) -> QuicConn {
    let keys = split_keys(&mut control.transport, control.initiator);
    let datagrams = datagrams_of(&handle);
    datagrams.out.lock().unwrap().sealer = Some(datagram_sealer(&keys.send));
    let streams = Arc::new(QuicStreams {
        local,
        handle,
        acceptor: Mutex::new(acceptor),
        keys: StdMutex::new(Some(keys)),
        datagrams,
    });
    control.streams = Some(streams.clone());
    QuicConn { control, streams }
}

/// Dials and exchanges HELLOs, as `connect_hello` does over TCP: with the same attempts for a
/// static key (4.1) and for older keys of the network (2.6), each on a connection of its own.
pub async fn dial_quic(
    e: &QuicEndpoint,
    addr: SocketAddr,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
) -> Result<QuicConn, TransportError> {
    let parts = StdMutex::new(None);
    let dial = || async {
        // the name goes nowhere, s2n-quic only wants one
        let to = Connect::new(addr).with_server_name("alligator");
        let failed = |_| TransportError::Handshake;
        let mut c = e.client.connect(to).await.map_err(failed)?;
        c.keep_alive(true).map_err(failed)?;
        let (mut handle, acceptor) = c.split();
        let stream = handle.open_bidirectional_stream().await.map_err(failed)?;
        *parts.lock().unwrap() = Some((handle, acceptor));
        Ok((first_stream(stream), Some(addr)))
    };
    let control = connect_hello_with(dial, cfg, local).await?;
    let parts = parts.into_inner().unwrap();
    let (handle, acceptor) = parts.ok_or(TransportError::Handshake)?;
    Ok(quic_conn(control, e.addr, handle, acceptor))
}

/// A new connection before the handshake of SPEC 4.
pub struct QuicIncoming {
    conn: Connection,
    local: SocketAddr,
    pub remote_addr: SocketAddr,
}

/// The next connection; `None` once the endpoint no longer listens. The handshake is left to
/// [`accept_quic_hello`], so that a slow one does not hold up the others.
pub async fn accept_quic(e: &QuicEndpoint) -> Option<QuicIncoming> {
    let mut stop = e.stop.subscribe();
    let mut server = e.server.lock().await;
    loop {
        let next = tokio::select! {
            biased;
            () = async { drop(stop.wait_for(|s| *s).await) } => None,
            c = server.as_mut()?.accept() => c,
        };
        let Some(mut conn) = next else {
            *server = None;
            return None;
        };
        if let (Ok(remote_addr), Ok(())) = (conn.remote_addr(), conn.keep_alive(true)) {
            return Some(QuicIncoming {
                conn,
                local: e.addr,
                remote_addr,
            });
        }
    }
}

/// Handshake as responder, as `accept_hello_stream_for` does it over TCP. The time counts from here
/// until the end, with the wait for the first stream. Who opens a second one before the handshake
/// is over does not follow the protocol and is thrown out: nothing but HELLO_I is wanted from
/// somebody unknown.
pub async fn accept_quic_hello<F>(
    i: QuicIncoming,
    cfg: &HandshakeConfig<'_>,
    opts: &AcceptOptions,
    local: &Hello,
    check: F,
    refs_for: Option<RefsFor<'_>>,
) -> Result<QuicConn, TransportError>
where
    F: FnOnce(&Hello) -> Result<(), ()>,
{
    let end = Instant::now() + opts.timeout;
    let (handle, mut acceptor) = i.conn.split();
    let first = tokio::time::timeout(opts.timeout, acceptor.accept_bidirectional_stream()).await;
    let Ok(Ok(Some(stream))) = first else {
        return Err(TransportError::Handshake);
    };
    let opts = AcceptOptions {
        timeout: end.saturating_duration_since(Instant::now()),
        ..*opts
    };
    let remote = Some(i.remote_addr);
    let stream = first_stream(stream);
    let control = tokio::select! {
        biased;
        r = accept_hello_stream_for(stream, remote, cfg, &opts, local, check, refs_for) => r?,
        Ok(Some(_)) = acceptor.accept() => return Err(TransportError::Handshake),
    };
    Ok(quic_conn(control, i.local, handle, acceptor))
}

/// One stream after the handshake, with keys and counters of its own (5.5). The two directions do not
/// depend on each other and can go to different tasks.
pub struct QuicStream {
    /// The number both sides give it; it goes into the keys.
    pub id: u64,
    pub send: QuicSend,
    pub recv: QuicRecv,
}

/// The own direction of a stream; dropping it ends that direction.
pub struct QuicSend {
    stream: SendStream,
    cipher: TransportStreamCipher,
}

/// The direction of the other side.
pub struct QuicRecv {
    stream: ReceiveStream,
    cipher: TransportStreamCipher,
    conn: Handle,
}

fn quic_stream(s: &QuicStreams, stream: BidirectionalStream) -> Result<QuicStream, TransportError> {
    let keys = s.keys.lock().unwrap();
    let keys = keys.as_ref().ok_or(TransportError::Closed)?;
    let id = stream.id();
    let (recv, send) = stream.split();
    Ok(QuicStream {
        id,
        send: QuicSend {
            stream: send,
            cipher: transport_stream_cipher(&keys.send, id),
        },
        recv: QuicRecv {
            stream: recv,
            cipher: transport_stream_cipher(&keys.recv, id),
            conn: s.handle.clone(),
        },
    })
}

/// For the datagrams of the other side; `None` once the connection has ended.
pub(crate) fn quic_datagram_opener(s: &QuicStreams) -> Option<DatagramOpener> {
    let keys = s.keys.lock().unwrap();
    keys.as_ref().map(|k| datagram_opener(&k.recv))
}

/// Opens a stream; it waits while the other side allows no further one. The other side learns of it
/// with its first message.
pub async fn open_quic_stream(s: &QuicStreams) -> Result<QuicStream, TransportError> {
    let stream = s.handle.clone().open_bidirectional_stream().await;
    quic_stream(s, stream.map_err(|_| TransportError::Closed)?)
}

/// The next stream of the other side; [`TransportError::Closed`] once the connection has ended.
pub async fn accept_quic_stream(s: &QuicStreams) -> Result<QuicStream, TransportError> {
    match s.acceptor.lock().await.accept_bidirectional_stream().await {
        Ok(Some(stream)) => quic_stream(s, stream),
        _ => Err(TransportError::Closed),
    }
}

/// Sends a message of at most 65519 bytes.
pub async fn send_quic(s: &mut QuicSend, plaintext: &[u8]) -> Result<(), TransportError> {
    let msg = seal_stream_message(&mut s.cipher, plaintext)?;
    let sent = s.stream.write_all(&msg).await;
    sent.map_err(|_| TransportError::Closed)?;
    crate::load::count_sent(msg.len());
    Ok(())
}

/// For tests: bytes that are no whole message.
#[doc(hidden)]
pub async fn send_quic_raw(s: &mut QuicSend, bytes: &'static [u8]) -> bool {
    s.stream.write_all(bytes).await.is_ok()
}

/// The next message; `None` at the end of the stream, which anybody in the middle can bring about
/// (5.5). An error of the encryption ends the whole connection.
pub async fn recv_quic(s: &mut QuicRecv) -> Result<Option<Vec<u8>>, TransportError> {
    let r = read_stream_message(&mut s.stream, &mut s.cipher).await;
    if r == Err(TransportError::Connection) {
        s.conn.close(application::Error::UNKNOWN);
    }
    r
}

/// Waits until the other side has confirmed all that was sent on this stream, also its end.
pub(crate) async fn flush_quic(s: &mut QuicSend) -> bool {
    s.stream.flush().await.is_ok()
}

/// Says that no more messages follow; the other direction stays open.
pub fn finish_quic(s: &mut QuicSend) -> Result<(), TransportError> {
    s.stream.finish().map_err(|_| TransportError::Closed)
}

/// Drops the own direction of a stream; the other side sees that it was not finished.
pub fn break_quic(s: &mut QuicSend) {
    s.stream.reset(application::Error::UNKNOWN).ok();
}

/// Where the other side is now; it may have changed its network (12.1). `first`: its address in the handshake.
pub(crate) fn quic_remote(s: &QuicStreams, first: Option<SocketAddr>) -> Option<SocketAddr> {
    let now = s.handle.remote_addr().ok()?;
    let proven = |p: &Proven| proven_address(p, first, now);
    s.handle.query_event_context(proven).unwrap_or(first)
}

/// Has the connection ended, on either side?
pub fn quic_closed(s: &QuicStreams) -> bool {
    s.handle.clone().keep_alive(true).is_err() // it is on anyway
}

/// Ends the connection at once; what is still on the way is lost. No stream can begin any more, and the
/// keys are overwritten (SPEC 5.1), those of the streams when they are dropped.
pub fn close_quic(s: &QuicStreams) {
    s.handle.close(application::Error::UNKNOWN);
    *s.keys.lock().unwrap() = None;
    s.datagrams.out.lock().unwrap().sealer = None;
}

#[cfg(test)]
mod tests {
    use super::*;

    // Each port has a key of its own for resets (QU6b); the values are the same in go/quic_limits_test.go.
    #[test]
    fn keys_for_resets() {
        let key = |at: Option<&str>| {
            let key = reset_key(Some([1; 32]), at.map(|a| a.parse().unwrap()));
            key.map(|b| format!("{b:02x}")).concat()
        };
        let v4 = "137f059df9f301d14abcf88ee04b61b1939894513b2a44d557d5b7caf9b165e0";
        let v6 = "3e373dab40613a6775090b607a5c61ded92c9bbfa49ced438e99861f8b7f9787";
        assert_eq!(key(Some("192.0.2.1:4100")), v4);
        assert_eq!(key(Some("[::]:4100")), v6);
        assert_ne!(
            key(None),
            key(None),
            "a port that only dials has a key for this run"
        );
    }
}
