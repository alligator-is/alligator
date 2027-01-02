//! Transport over TCP or the local transport (SPEC 3, 5, 9.2, 11.1): 2-byte length prefix
//! before every Noise message, handshake with time limit, silent failure, MAC errors
//! close the connection.

use crate::hello::{
    Hello, applied_level, check_hello_i, decode_hello, encode_hello, metadata_level,
    with_metadata_level,
};
use crate::identity::{PeerId, Profile, create_identity, peer_id_profile};
use crate::node_keys::keys_to_try;
use crate::noise::{
    HandshakeConfig, NetworkKeys, Transport, create_initiator, decrypt, encrypt, finish_handshake,
    read_first_message, read_handshake, remote_static, write_handshake,
};
use crate::pq::{
    PqError, PqResponse, kem_random, pq_finish_initiator, pq_hello_i, pq_hello_r, rekey,
};
use crate::quic::QuicStreams;
use std::future::Future;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpStream, ToSocketAddrs};

/// Largest Noise message in bytes, as limited by the 2-byte length prefix.
pub const MAX_NOISE_MESSAGE: usize = 65535;
/// Largest plaintext of a transport message (SPEC 5).
pub const MAX_PLAINTEXT: usize = MAX_NOISE_MESSAGE - 16;
/// Deadline for the handshake with the HELLOs (SPEC 9.2); as initiator it includes
/// connecting.
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// A failed handshake on the responder side waits a random time up to this long before
/// closing silently.
pub const MAX_FAILURE_DELAY: Duration = Duration::from_secs(1);
/// After the active key at most this many older ones are tried when dialing (2.6).
pub const OLDER_KEYS_TRIED: usize = 2;

/// Error when connecting or on an established connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransportError {
    /// Handshake failed; the reasons are not distinguished (SPEC 4).
    Handshake,
    /// Connection error per SPEC 5.1; the connection is closed.
    Connection,
    /// The other side closed the connection.
    Closed,
    MessageTooLarge,
    /// Profile pq: the responder's static key was fetched and stored;
    /// the connection is closed, a new attempt succeeds (SPEC 4.1).
    StaticKeyFetched,
    /// Profile pq: the responder does not know the initiator's static key; connect
    /// again and send static-ek-i along.
    StaticKeyWanted,
    /// Profile pq: the responder's static key does not fit the hash in the peer ID: the peer
    /// ID is wrong, reconnecting does not help (SPEC 4.1).
    StaticKeyHash,
    /// The HTTP proxy refused `CONNECT` with this status, or gave no valid answer (0)
    /// (SPEC 3.1).
    Proxy(u16),
    /// Nothing listens at the address: TCP connection refused, no named pipe or Unix socket
    /// (for a tool: the node is not running there, PLANUNG BA3).
    Unreachable,
    /// The path does not fit into the address of a Unix socket (11.1, PLANUNG CI24).
    LocalPathLong {
        length: usize,
        max: usize,
    },
    /// The relay did not connect to the peer (12.3, PLANUNG RF6).
    Relay(crate::guests::RelayRefusal),
    /// The peer is excluded from the network (2.6): nobody dials it.
    Excluded,
}

impl std::fmt::Display for TransportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TransportError::Proxy(0) => write!(f, "proxy: no valid answer to CONNECT"),
            TransportError::Proxy(s) => write!(f, "proxy refused CONNECT with {s}"),
            TransportError::Unreachable => write!(f, "nothing listens at the address"),
            TransportError::LocalPathLong { length, max } => write!(
                f,
                "the path is too long ({length} characters, at most {max} here). Set \"local\" in node.json to a shorter path"
            ),
            TransportError::Relay(r) => write!(f, "{r}"),
            TransportError::StaticKeyHash => {
                write!(f, "static ML-KEM key does not match the peer ID")
            }
            TransportError::Excluded => write!(f, "this peer is excluded from the network"),
            _ => write!(f, "{self:?}"),
        }
    }
}

impl std::error::Error for TransportError {}

/// Byte stream of a connection: TCP, named pipe or Unix socket.
pub trait IoStream: AsyncRead + AsyncWrite + Unpin + Send + Sync + 'static {
    /// The stream itself, to tell of what kind it is.
    fn as_any(&self) -> &dyn std::any::Any;
}
impl<T: AsyncRead + AsyncWrite + Unpin + Send + Sync + 'static> IoStream for T {
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

/// Any byte stream.
pub type BoxStream = Box<dyn IoStream>;

/// A connection after the handshake.
pub struct SecureConn {
    pub stream: BoxStream,
    /// Address of the other side; `None` for the local transport (11.1) and over a relay.
    pub remote_addr: Option<SocketAddr>,
    /// Own address over TCP, WebSocket included; `None` for everything else.
    pub local_addr: Option<SocketAddr>,
    /// Runs over a relay (12.3); both sides know it (PLANUNG VM6b).
    pub relayed: bool,
    /// Over QUIC (3.2): `stream` is only the first one, every call has one of its own.
    pub streams: Option<Arc<QuicStreams>>,
    /// The relay it runs over, on the side that set it up through one.
    pub relay: Option<PeerId>,
    pub transport: Transport,
    /// Static X25519 key of the other side.
    pub remote_static: Vec<u8>,
    /// True on the side that set up the connection.
    pub initiator: bool,
    /// The responder has received a valid transport message from the initiator (B7).
    pub live: bool,
    /// That first message, already read by [`await_peer`]: [`recv`] gives it out next.
    pub first: Option<Vec<u8>>,
    /// HELLO of the other side and applied metadata level (only after `connect_hello`/`accept_hello`).
    pub remote_hello: Option<Hello>,
    /// Peer ID of the other side (after `connect_hello`/`accept_hello`).
    pub remote_peer_id: Option<PeerId>,
    /// At the accepting side: the features it has named in its own HELLO.
    pub named: u64,
    /// The own token-refs in its own HELLO.
    pub(crate) told: Vec<Vec<u8>>,
    pub level: u8,
    /// Of a node: did the connection come about with an `appKey` that had been replaced by then
    /// (2.6)?
    pub old_key: bool,
    /// An error of the connection (SPEC 5.1): nothing more is read from it.
    failed: bool,
}

/// Has a newer key taken over from this one?
fn is_old_key(net: Option<&NetworkKeys>, app_key: &str) -> bool {
    let Some(net) = net else { return false };
    let k = (net.now)();
    let at = |key: &str| k.accept.iter().position(|x| x == key);
    at(app_key).is_none_or(|i| Some(i) > at(&k.active))
}

/// What the own HELLO says about the keys (2.6), as it is for this connection.
fn key_features(net: Option<&NetworkKeys>) -> u64 {
    net.map_or(0, |n| (n.features)())
}

/// Is the peer excluded from the network (2.6)?
pub(crate) fn excluded(net: Option<&NetworkKeys>, peer: Option<&PeerId>) -> bool {
    matches!((net, peer), (Some(n), Some(p)) if (n.excluded)(p))
}

/// May this side send its own CALLs and NOTIFYs? The responder only after the first
/// valid transport message from the initiator, because message 1 may be a replay (SPEC 4, B7).
pub fn may_initiate(conn: &SecureConn) -> bool {
    conn.initiator || conn.live
}

/// Responder side.
pub struct AcceptOptions {
    pub timeout: Duration,
    /// Longest wait before closing silently; `Duration::ZERO` = none.
    pub failure_delay: Duration,
}

impl Default for AcceptOptions {
    fn default() -> Self {
        AcceptOptions {
            timeout: HANDSHAKE_TIMEOUT,
            failure_delay: MAX_FAILURE_DELAY,
        }
    }
}

/// Writes a Noise message with a 2-byte length (big endian).
pub async fn write_frame<W: AsyncWrite + Unpin>(
    w: &mut W,
    msg: &[u8],
) -> Result<(), TransportError> {
    if msg.is_empty() || msg.len() > MAX_NOISE_MESSAGE {
        return Err(TransportError::MessageTooLarge);
    }
    let mut b = Vec::with_capacity(2 + msg.len());
    b.extend_from_slice(&(msg.len() as u16).to_be_bytes());
    b.extend_from_slice(msg);
    w.write_all(&b).await.map_err(|_| TransportError::Closed)?;
    crate::load::count_sent(b.len());
    Ok(())
}

/// Reads a Noise message with a 2-byte length. Length 0 is a connection error.
pub async fn read_frame<R: AsyncRead + Unpin>(r: &mut R) -> Result<Vec<u8>, TransportError> {
    let mut l = [0u8; 2];
    r.read_exact(&mut l)
        .await
        .map_err(|_| TransportError::Closed)?;
    let n = u16::from_be_bytes(l) as usize;
    if n == 0 {
        return Err(TransportError::Connection);
    }
    let mut b = vec![0u8; n];
    r.read_exact(&mut b)
        .await
        .map_err(|_| TransportError::Closed)?;
    Ok(b)
}

/// Connects as initiator and returns HELLO_R of the other side.
pub async fn connect<A: ToSocketAddrs>(
    addr: A,
    cfg: &HandshakeConfig<'_>,
    hello: &[u8],
) -> Result<(SecureConn, Vec<u8>), TransportError> {
    tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        let (stream, remote) = dial_tcp(addr).await?;
        initiate_stream(stream, remote, cfg, hello).await
    })
    .await
    .map_err(|_| TransportError::Handshake)?
}

async fn dial_tcp<A: ToSocketAddrs>(
    addr: A,
) -> Result<(BoxStream, Option<SocketAddr>), TransportError> {
    let stream = TcpStream::connect(addr).await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::ConnectionRefused {
            TransportError::Unreachable
        } else {
            TransportError::Handshake
        }
    })?;
    tune_tcp(&stream);
    let remote = stream.peer_addr().ok();
    Ok((Box::new(stream), remote))
}

/// Keepalive of a TCP connection (SPEC 4, PLANUNG LB1): a dead other side is noticed after
/// about 60 s without a byte in the protocol: probes after 30 s of silence, every 10 s,
/// 3 probes. Windows takes 10 probes (socket2 cannot set the number there), so every 3 s.
pub const KEEPALIVE_IDLE: Duration = Duration::from_secs(30);

/// No delay (frames are bundled already, SPEC 5) and keepalive.
pub fn tune_tcp(s: &TcpStream) {
    s.set_nodelay(true).ok();
    let ka = socket2::TcpKeepalive::new().with_time(KEEPALIVE_IDLE);
    #[cfg(windows)]
    let ka = ka.with_interval(Duration::from_secs(3));
    #[cfg(not(windows))]
    let ka = ka.with_interval(Duration::from_secs(10)).with_retries(3);
    socket2::SockRef::from(s).set_tcp_keepalive(&ka).ok();
}

/// Handshake as initiator on an existing connection.
pub async fn initiate(
    stream: TcpStream,
    cfg: &HandshakeConfig<'_>,
    hello: &[u8],
) -> Result<(SecureConn, Vec<u8>), TransportError> {
    tune_tcp(&stream);
    let remote = stream.peer_addr().ok();
    initiate_stream(Box::new(stream), remote, cfg, hello).await
}

/// Handshake as initiator on any byte stream (e.g. named pipe).
pub async fn initiate_stream(
    mut stream: BoxStream,
    remote_addr: Option<SocketAddr>,
    cfg: &HandshakeConfig<'_>,
    hello: &[u8],
) -> Result<(SecureConn, Vec<u8>), TransportError> {
    let local_addr = crate::message::stream_addr(&stream);
    let hs_err = |_| TransportError::Handshake;
    let mut hs = create_initiator(cfg).map_err(hs_err)?;
    let m1 = write_handshake(&mut hs, hello).map_err(hs_err)?;
    write_frame(&mut stream, &m1)
        .await
        .map_err(|_| TransportError::Handshake)?;
    let m2 = read_frame(&mut stream)
        .await
        .map_err(|_| TransportError::Handshake)?;
    let hello_r = read_handshake(&mut hs, &m2).map_err(hs_err)?;
    let remote_static = remote_static(&hs).map(<[u8]>::to_vec).unwrap_or_default();
    let transport = finish_handshake(hs).map_err(hs_err)?;
    Ok((
        SecureConn {
            stream,
            remote_addr,
            local_addr,
            relayed: false,
            streams: None,
            relay: None,
            transport,
            remote_static,
            initiator: true,
            live: true,
            first: None,
            remote_hello: None,
            remote_peer_id: None,
            named: 0,
            told: Vec::new(),
            level: 0,
            old_key: false,
            failed: false,
        },
        hello_r,
    ))
}

/// Handshake as responder. `respond` checks HELLO_I and the initiator's static key
/// and returns HELLO_R; `Err` makes the handshake fail silently. If it fails, the
/// connection is closed after a random delay without an answer (SPEC 4).
pub async fn accept<F>(
    stream: TcpStream,
    cfg: &HandshakeConfig<'_>,
    opts: &AcceptOptions,
    respond: F,
) -> Result<SecureConn, TransportError>
where
    F: FnOnce(&[u8], &[u8]) -> Result<Vec<u8>, ()>,
{
    stream.set_nodelay(true).ok();
    let remote = stream.peer_addr().ok();
    accept_stream(Box::new(stream), remote, cfg, opts, respond).await
}

/// `accept` on any byte stream (e.g. named pipe).
pub async fn accept_stream<F>(
    mut stream: BoxStream,
    remote_addr: Option<SocketAddr>,
    cfg: &HandshakeConfig<'_>,
    opts: &AcceptOptions,
    respond: F,
) -> Result<SecureConn, TransportError>
where
    F: FnOnce(&[u8], &[u8]) -> Result<Vec<u8>, ()>,
{
    let local_addr = crate::message::stream_addr(&stream);
    let r = tokio::time::timeout(opts.timeout, respond_handshake(&mut stream, cfg, respond)).await;
    match r {
        Ok(Ok((transport, remote_static, app_key))) => Ok(SecureConn {
            stream,
            remote_addr,
            local_addr,
            relayed: false,
            streams: None,
            relay: None,
            transport,
            remote_static,
            initiator: false,
            live: false,
            first: None,
            remote_hello: None,
            remote_peer_id: None,
            named: 0,
            told: Vec::new(),
            level: 0,
            old_key: is_old_key(cfg.net, &app_key),
            failed: false,
        }),
        _ => {
            fail_silently(stream, opts.failure_delay).await;
            Err(TransportError::Handshake)
        }
    }
}

async fn respond_handshake<F>(
    stream: &mut BoxStream,
    cfg: &HandshakeConfig<'_>,
    respond: F,
) -> Result<(Transport, Vec<u8>, String), TransportError>
where
    F: FnOnce(&[u8], &[u8]) -> Result<Vec<u8>, ()>,
{
    let e = |_| TransportError::Handshake;
    let m1 = read_frame(stream).await?;
    let keys = match cfg.net {
        Some(net) => (net.now)().accept,
        None => vec![cfg.app_key.to_string()],
    };
    let (mut hs, hello_i, app_key) = read_first_message(cfg, &keys, &m1).map_err(e)?;
    let rs = remote_static(&hs)
        .ok_or(TransportError::Handshake)?
        .to_vec();
    let hello_r = respond(&hello_i, &rs).map_err(|_| TransportError::Handshake)?;
    let m2 = write_handshake(&mut hs, &hello_r).map_err(e)?;
    write_frame(stream, &m2).await?;
    Ok((finish_handshake(hs).map_err(e)?, rs, app_key))
}

async fn fail_silently(mut stream: BoxStream, max: Duration) {
    if !max.is_zero() {
        let r = getrandom::u64().unwrap_or(0);
        let nanos = r % (max.as_nanos() as u64).max(1);
        tokio::time::sleep(Duration::from_nanos(nanos)).await;
    }
    stream.shutdown().await.ok();
}

/// Encrypts a plaintext (at most 65519 bytes) and sends it.
pub async fn send(conn: &mut SecureConn, plaintext: &[u8]) -> Result<(), TransportError> {
    if plaintext.len() > MAX_PLAINTEXT {
        return Err(TransportError::MessageTooLarge);
    }
    let ct = encrypt(&mut conn.transport, plaintext).map_err(|_| TransportError::Connection)?;
    write_frame(&mut conn.stream, &ct).await
}

/// Next message. MAC errors and invalid lengths close the connection (SPEC 5.1): what comes after
/// them is not read any more.
pub async fn recv(conn: &mut SecureConn) -> Result<Vec<u8>, TransportError> {
    if let Some(first) = conn.first.take() {
        return Ok(first);
    }
    if conn.failed {
        return Err(TransportError::Connection);
    }
    let r = match read_frame(&mut conn.stream).await {
        Ok(ct) => decrypt(&mut conn.transport, &ct).map_err(|_| TransportError::Connection),
        Err(e) => Err(e),
    };
    match r {
        Ok(_) => conn.live = true,
        Err(TransportError::Connection) => give_up(conn).await,
        Err(_) => {}
    }
    r
}

/// Closes the connection after an error; nothing more is read from it.
async fn give_up(conn: &mut SecureConn) {
    conn.failed = true;
    conn.stream.shutdown().await.ok();
}

/// At the accepting side: waits until the peer has proven with a first valid message that it is
/// there, and keeps this message for [`recv`]. Before that the handshake may be the replay of an old
/// message 1, and the connection must not count for anything (SPEC 4, 5.2). Not there within `wait`:
/// an error, and the connection is closed.
pub async fn await_peer(conn: &mut SecureConn, wait: Duration) -> Result<(), TransportError> {
    let first = tokio::time::timeout(wait, recv(conn)).await;
    match first.unwrap_or(Err(TransportError::Handshake)) {
        Ok(first) => {
            conn.first = Some(first);
            Ok(())
        }
        Err(e) => {
            give_up(conn).await;
            Err(e)
        }
    }
}

/// Connects as initiator and exchanges HELLOs; the peer ID is set from the
/// seed. An invalid HELLO_R or a level that is too low is a
/// connection error. In profile pq it connects again when a static key must first
/// be exchanged (SPEC 4.1), at most twice.
///
/// With `cfg.net` it uses the key that applies now. If the other side closes without a word, it may
/// not know that key yet: then follow up to [`OLDER_KEYS_TRIED`] older ones that still count (2.6),
/// all together within [`HANDSHAKE_TIMEOUT`].
pub async fn connect_hello<A: ToSocketAddrs + Clone>(
    addr: A,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
) -> Result<SecureConn, TransportError> {
    connect_hello_with(|| dial_tcp(addr.clone()), cfg, local).await
}

/// `connect_hello` with a custom connection: `dial` returns a new byte stream for every
/// attempt (e.g. the local transport, 11.1).
pub async fn connect_hello_with<D, F>(
    dial: D,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
) -> Result<SecureConn, TransportError>
where
    D: Fn() -> F,
    F: Future<Output = Result<(BoxStream, Option<SocketAddr>), TransportError>>,
{
    let Some(net) = cfg.net else {
        return connect_hello_key(&dial, cfg, local, None).await;
    };
    if excluded(cfg.net, cfg.remote) {
        return Err(TransportError::Excluded);
    }
    let end = Instant::now() + HANDSHAKE_TIMEOUT;
    let opened = AtomicBool::new(false);
    let dial = || {
        opened.store(false, Ordering::Relaxed);
        let stream = dial();
        async {
            let r = stream.await?;
            opened.store(true, Ordering::Relaxed);
            Ok(r)
        }
    };
    let mut first = None;
    for app_key in keys_to_try(&(net.now)(), OLDER_KEYS_TRIED) {
        if first.is_some() && Instant::now() >= end {
            break;
        }
        let one = HandshakeConfig { app_key, ..*cfg };
        match connect_hello_key(&dial, &one, local, Some(end)).await {
            Ok(mut conn) => {
                conn.old_key = is_old_key(cfg.net, app_key);
                return Ok(conn);
            }
            Err(e) => {
                let first = *first.get_or_insert(e);
                // only what a wrong key looks like; everything else would fail again
                if e != TransportError::Handshake || !opened.load(Ordering::Relaxed) {
                    return Err(first);
                }
            }
        }
    }
    Err(first.unwrap_or(TransportError::Handshake))
}

/// `connect_hello_with` with `cfg.app_key` alone; `end` limits all attempts together.
async fn connect_hello_key<D, F>(
    dial: &D,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
    end: Option<Instant>,
) -> Result<SecureConn, TransportError>
where
    D: Fn() -> F,
    F: Future<Output = Result<(BoxStream, Option<SocketAddr>), TransportError>>,
{
    let mut send_own = false;
    let mut attempt = 0;
    loop {
        let timeout = end.map_or(HANDSHAKE_TIMEOUT, |e| {
            e.saturating_duration_since(Instant::now())
        });
        match connect_hello_once_with(dial, cfg, local, send_own, timeout).await {
            Err(e @ (TransportError::StaticKeyFetched | TransportError::StaticKeyWanted))
                if attempt < 2 =>
            {
                send_own = e == TransportError::StaticKeyWanted;
                attempt += 1;
            }
            r => return r,
        }
    }
}

/// A single attempt without reconnecting. In profile pq it can end with
/// [`TransportError::StaticKeyFetched`] or [`TransportError::StaticKeyWanted`];
/// then a new attempt succeeds (with `send_own` = send static-ek-i along). With `cfg.net` only the
/// key that applies now.
pub async fn connect_hello_once<A: ToSocketAddrs + Clone>(
    addr: A,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
    send_own: bool,
) -> Result<SecureConn, TransportError> {
    if excluded(cfg.net, cfg.remote) {
        return Err(TransportError::Excluded);
    }
    let active = cfg.net.map(|n| (n.now)().active);
    let app_key = active.as_deref().unwrap_or(cfg.app_key);
    let one = HandshakeConfig { app_key, ..*cfg };
    let dial = || dial_tcp(addr.clone());
    let mut conn = connect_hello_once_with(&dial, &one, local, send_own, HANDSHAKE_TIMEOUT).await?;
    conn.old_key = is_old_key(cfg.net, app_key);
    Ok(conn)
}

async fn connect_hello_once_with<D, F>(
    dial: &D,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
    send_own: bool,
    timeout: Duration,
) -> Result<SecureConn, TransportError>
where
    D: Fn() -> F,
    F: Future<Output = Result<(BoxStream, Option<SocketAddr>), TransportError>>,
{
    let id = create_identity(cfg.seed, cfg.profile).map_err(|_| TransportError::Handshake)?;
    let own = metadata_level(local.features).map_err(|_| TransportError::Handshake)?;
    let mut h = local.clone();
    h.features |= key_features(cfg.net);
    h.peer_id = Some(id.peer_id.clone());
    let pq = if cfg.profile == Profile::Pq {
        let mut rnd = kem_random(cfg);
        let st = pq_hello_i(cfg, &id, &mut h, &mut rnd, send_own)
            .map_err(|_| TransportError::Handshake)?;
        // Fetch (kem-ct-r = null, 4.1): the connection carries no frames, token-refs
        // would be wasted.
        if h.kem_static.is_none() {
            h.token_refs.clear();
        }
        Some(st)
    } else {
        None
    };
    let hello_i = encode_hello(&h, true).map_err(|_| TransportError::Handshake)?;
    let (mut conn, hello_r) = tokio::time::timeout(timeout, async {
        let (stream, remote) = dial().await?;
        initiate_stream(stream, remote, cfg, &hello_i).await
    })
    .await
    .map_err(|_| TransportError::Handshake)??;
    let result = match decode_hello(&hello_r, false, cfg.profile) {
        // The responder reports the applied level; it must not be below our own.
        Ok(remote) if metadata_level(remote.features).is_ok_and(|l| l >= own) => {
            let r = match pq {
                Some(st) => pq_finish_initiator(cfg, &id, st, &remote, &mut conn.transport)
                    .map_err(|e| match e {
                        PqError::StaticKeyFetched => TransportError::StaticKeyFetched,
                        PqError::StaticKeyWanted => TransportError::StaticKeyWanted,
                        PqError::StaticKeyHash => TransportError::StaticKeyHash,
                        PqError::Invalid => TransportError::Connection,
                    }),
                None => Ok(()),
            };
            r.map(|_| remote)
        }
        _ => Err(TransportError::Connection),
    };
    match result {
        Ok(remote) => {
            conn.level = applied_level(local.features, remote.features);
            conn.remote_hello = Some(remote);
            conn.remote_peer_id = cfg.remote.cloned();
            conn.told = h.token_refs;
            Ok(conn)
        }
        Err(e) => {
            // The peer has sent its HELLO, so nothing is on its way to it any more. The next attempt
            // does not wait for this end: over QUIC the peer confirms it, a round trip and more (VA2).
            let mut stream = conn.stream;
            tokio::spawn(async move {
                let end = stream.shutdown();
                tokio::time::timeout(HANDSHAKE_TIMEOUT, end).await.ok();
            });
            Err(e)
        }
    }
}

/// Handshake as responder with HELLO: check HELLO_I (format, profile, peer ID matches `rs`)
/// and send HELLO_R with the applied level. Every error makes the handshake fail
/// silently. `check` can additionally reject HELLO_I. In profile pq a connection
/// that only exchanges a static key is closed after HELLO_R.
pub async fn accept_hello<F>(
    stream: TcpStream,
    cfg: &HandshakeConfig<'_>,
    opts: &AcceptOptions,
    local: &Hello,
    check: F,
) -> Result<SecureConn, TransportError>
where
    F: FnOnce(&Hello) -> Result<(), ()>,
{
    stream.set_nodelay(true).ok();
    let remote = stream.peer_addr().ok();
    accept_hello_stream(Box::new(stream), remote, cfg, opts, local, check).await
}

/// `accept_hello` on any byte stream (e.g. named pipe).
pub async fn accept_hello_stream<F>(
    stream: BoxStream,
    remote_addr: Option<SocketAddr>,
    cfg: &HandshakeConfig<'_>,
    opts: &AcceptOptions,
    local: &Hello,
    check: F,
) -> Result<SecureConn, TransportError>
where
    F: FnOnce(&Hello) -> Result<(), ()>,
{
    accept_hello_stream_for(stream, remote_addr, cfg, opts, local, check, None).await
}

/// The own token-refs of HELLO_R for one peer (SPEC 8.7, PLANUNG EL26).
pub type RefsFor<'a> = &'a (dyn Fn(&PeerId) -> Vec<Vec<u8>> + Send + Sync);

/// `accept_hello_stream` whose HELLO_R carries the token-refs of `refs_for(peer)` instead of
/// those of `local` once HELLO_I is decoded and the peer is known (SPEC 8.7, PLANUNG EL26).
pub async fn accept_hello_stream_for<F>(
    stream: BoxStream,
    remote_addr: Option<SocketAddr>,
    cfg: &HandshakeConfig<'_>,
    opts: &AcceptOptions,
    local: &Hello,
    check: F,
    refs_for: Option<RefsFor<'_>>,
) -> Result<SecureConn, TransportError>
where
    F: FnOnce(&Hello) -> Result<(), ()>,
{
    let mut got: Option<(Hello, u8, u64, Vec<Vec<u8>>)> = None;
    let mut pq: PqResponse = None;
    let profile = cfg.profile;
    let mut conn = accept_stream(stream, remote_addr, cfg, opts, |hello_i, rs| {
        let h = decode_hello(hello_i, true, profile).map_err(|_| ())?;
        if h.peer_id.as_ref().map(peer_id_profile) != Some(profile) {
            return Err(());
        }
        check_hello_i(&h, rs).map_err(|_| ())?;
        // like every failed handshake, without a word (2.6)
        if excluded(cfg.net, h.peer_id.as_ref()) {
            return Err(());
        }
        check(&h)?;
        metadata_level(local.features).map_err(|_| ())?;
        let level = applied_level(local.features, h.features);
        let mut r = Hello {
            features: with_metadata_level(local.features, level) | key_features(cfg.net),
            peer_id: None,
            ..local.clone()
        };
        // the own token-refs for this peer (8.7, PLANUNG EL26): known only after HELLO_I
        if let (Some(f), Some(p)) = (refs_for, &h.peer_id) {
            r.token_refs = f(p);
        }
        if profile == Profile::Pq {
            let id = create_identity(cfg.seed, profile).map_err(|_| ())?;
            let mut rnd = kem_random(cfg);
            pq = pq_hello_r(cfg, &id, &h, &mut r, &mut rnd).map_err(|_| ())?;
        }
        let hello_r = encode_hello(&r, false).map_err(|_| ());
        got = Some((h, level, r.features, r.token_refs));
        hello_r
    })
    .await?;
    if profile == Profile::Pq {
        let Some((mut ss_e, mut ss_r, mut ss_i)) = pq else {
            // Only an exchange of a static key: no frames, close immediately (4.1).
            conn.stream.shutdown().await.ok();
            return Err(TransportError::Handshake);
        };
        rekey(&mut conn.transport, &mut ss_e, &mut ss_r, &mut ss_i);
    }
    if let Some((h, level, named, told)) = got {
        conn.remote_peer_id = h.peer_id.clone();
        conn.remote_hello = Some(h);
        conn.level = level;
        conn.named = named;
        conn.told = told;
    }
    Ok(conn)
}
