//! Connections over TCP and QUIC after the handshake, with the calls in them.
use std::collections::HashMap;
use std::io::{self, Cursor, ErrorKind};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use alligator::hello::Hello;
use alligator::identity::{Identity, Profile, create_identity};
use alligator::noise::HandshakeConfig;
use alligator::pq::{KeyCache, create_key_cache, mark_key_known, store_static_key};
use alligator::transport::{self, AcceptOptions, BoxStream, SecureConn, read_frame};
use alligator::transport_stream::{
    TransportStreamCipher, read_stream_message, seal_stream_message,
};
use blake2::Blake2sMac;
use blake2::digest::Mac;
use blake2::digest::consts::U32;
use chacha20poly1305::aead::Aead;
use chacha20poly1305::{ChaCha20Poly1305, KeyInit};
use quinn::crypto::rustls::{HandshakeData, QuicClientConfig, QuicServerConfig};
use quinn::{Connection, Endpoint, EndpointConfig, Runtime, TokioRuntime, VarInt};
use sha2::Digest;
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader, Chain, ReadHalf, WriteHalf,
};
use tokio::sync::mpsc;

use crate::bench::Options;
#[cfg(feature = "with-quiche")]
use crate::cloudflare::{self, Quiche};
use crate::port::SharedPort;
use crate::s2n::{self, S2n};
use crate::tls;
use crate::udx::{self, Udx};

pub const ALPN_ONCE: &str = "alligator/2"; // Noise only for the handshake (QU4a)
pub const ALPN_TWICE: &str = "alligator/2+noise"; // Noise inside every stream as well (QU4d)
const EKM_LABEL: &[u8] = b"EXPORTER-alligator/2";
const APP_KEY: &str = "quic-spike";
/// The frame `PAD = [6, h'']`, the confirmation of the keys (QU4b).
pub const EMPTY_PAD: &[u8] = &[0x82, 0x06, 0x40];

pub type Fail = Box<dyn std::error::Error + Send + Sync>;
/// Keys of the own and the other direction.
pub type Keys = ([u8; 32], [u8; 32]);
/// A message of a TCP connection: end, data.
type Message = (bool, Vec<u8>);

/// One direction of Noise transport messages: ChaCha20-Poly1305 with a counter.
pub struct Sealer {
    aead: ChaCha20Poly1305,
    n: u64,
}

fn sealer(key: &[u8; 32]) -> Sealer {
    Sealer {
        aead: ChaCha20Poly1305::new(&(*key).into()),
        n: 0,
    }
}

/// The key of one stream, from the key of its direction (QU4d).
fn stream_sealer(key: &[u8; 32], stream: u64) -> Sealer {
    let mut h = <Blake2sMac<U32> as KeyInit>::new_from_slice(key).expect("32 bytes");
    h.update(b"stream");
    h.update(&stream.to_be_bytes());
    sealer(&h.finalize().into_bytes().into())
}

/// For sending and receiving in this stream.
pub fn stream_sealers(keys: &Keys, stream: u64) -> (Sealer, Sealer) {
    (
        stream_sealer(&keys.0, stream),
        stream_sealer(&keys.1, stream),
    )
}

fn nonce(s: &mut Sealer) -> [u8; 12] {
    let mut n = [0; 12];
    n[4..].copy_from_slice(&s.n.to_le_bytes());
    s.n += 1;
    n
}

fn seal_message(s: Option<&mut Sealer>, msg: &[u8]) -> io::Result<Vec<u8>> {
    let sealed = match s {
        Some(s) => {
            let n = nonce(s);
            s.aead
                .encrypt(&n.into(), msg)
                .map_err(|_| ErrorKind::InvalidData)?
        }
        None => msg.to_vec(),
    };
    let len = u16::try_from(sealed.len()).map_err(|_| ErrorKind::InvalidInput)?;
    Ok([&len.to_be_bytes(), &sealed[..]].concat())
}

fn open_message(s: Option<&mut Sealer>, msg: Vec<u8>) -> io::Result<Vec<u8>> {
    match s {
        Some(s) => {
            let n = nonce(s);
            Ok(s.aead
                .decrypt(&n.into(), &msg[..])
                .map_err(|_| ErrorKind::InvalidData)?)
        }
        None => Ok(msg),
    }
}

/// One call of the trial: messages in both directions.
pub enum Call {
    Tcp {
        id: u32,
        mux: Arc<Mux>,
        rx: mpsc::Receiver<Message>,
        ended: bool,
    },
    Quic {
        tx: quinn::SendStream,
        rx: BufReader<quinn::RecvStream>,
        seal: Option<(Sealer, Sealer)>,
    },
    S2n {
        tx: s2n_quic::stream::SendStream,
        rx: BufReader<s2n_quic::stream::ReceiveStream>,
        seal: (Sealer, Sealer),
    },
    #[cfg(feature = "with-quiche")]
    Quiche {
        tx: cloudflare::Send,
        rx: BufReader<cloudflare::Receive>,
        seal: (Sealer, Sealer),
    },
    Udx {
        tx: WriteHalf<libudx::UdxAsyncStream>,
        rx: BufReader<Chain<Cursor<Vec<u8>>, ReadHalf<libudx::UdxAsyncStream>>>,
        seal: TransportStreamCipher,
        open: TransportStreamCipher,
    },
}

pub async fn send(c: &mut Call, msg: &[u8]) -> io::Result<()> {
    match c {
        Call::Tcp { id, mux, .. } => mux_write(mux, *id, false, msg).await,
        Call::Quic { tx, seal, .. } => {
            let m = seal_message(seal.as_mut().map(|s| &mut s.0), msg)?;
            tx.write_all(&m).await.map_err(io::Error::from)
        }
        Call::S2n { tx, seal, .. } => tx.write_all(&seal_message(Some(&mut seal.0), msg)?).await,
        #[cfg(feature = "with-quiche")]
        Call::Quiche { tx, seal, .. } => tx.write_all(&seal_message(Some(&mut seal.0), msg)?).await,
        Call::Udx { tx, seal, .. } => {
            let m = seal_stream_message(seal, msg).map_err(|_| ErrorKind::InvalidInput)?;
            tx.write_all(&m).await
        }
    }
}

/// Sends a message and the end with it.
pub async fn send_last(c: &mut Call, msg: &[u8]) -> io::Result<()> {
    match c {
        Call::Tcp { id, mux, .. } => mux_write(mux, *id, true, msg).await,
        _ => {
            send(c, msg).await?;
            close_send(c).await;
            Ok(())
        }
    }
}

pub async fn close_send(c: &mut Call) {
    match c {
        Call::Tcp { id, mux, .. } => mux_write(mux, *id, true, &[]).await.unwrap_or(()),
        Call::Quic { tx, .. } => tx.finish().unwrap_or(()),
        Call::S2n { tx, .. } => tx.finish().unwrap_or(()),
        #[cfg(feature = "with-quiche")]
        Call::Quiche { tx, .. } => cloudflare::finish(tx),
        Call::Udx { tx, .. } => udx::close_send(tx).await,
    }
}

/// The next message, `None` at the end.
pub async fn recv(c: &mut Call) -> io::Result<Option<Vec<u8>>> {
    match c {
        Call::Tcp { ended: true, .. } => Ok(None),
        Call::Tcp { id, mux, rx, ended } => match rx.recv().await {
            Some((false, m)) => Ok(Some(m)),
            Some((true, m)) => {
                *ended = true;
                mux.calls.lock().expect("lock").remove(id);
                Ok((!m.is_empty()).then_some(m))
            }
            None => Err(ErrorKind::ConnectionReset.into()),
        },
        Call::Quic { rx, seal, .. } => read_sealed(rx, seal.as_mut().map(|s| &mut s.1)).await,
        Call::S2n { rx, seal, .. } => read_sealed(rx, Some(&mut seal.1)).await,
        #[cfg(feature = "with-quiche")]
        Call::Quiche { rx, seal, .. } => read_sealed(rx, Some(&mut seal.1)).await,
        Call::Udx { rx, open, .. } => read_stream_message(rx, open)
            .await
            .map_err(|_| ErrorKind::ConnectionReset.into()),
    }
}

async fn read_sealed<R: AsyncBufRead + Unpin>(
    rx: &mut R,
    seal: Option<&mut Sealer>,
) -> io::Result<Option<Vec<u8>>> {
    if rx.fill_buf().await?.is_empty() {
        return Ok(None);
    }
    let m = read_frame(rx)
        .await
        .map_err(|_| ErrorKind::ConnectionReset)?;
    open_message(seal, m).map(Some)
}

/// All calls of a TCP connection in one Noise session; message = id (4) ‖ end (1) ‖ data.
pub struct Mux {
    out: tokio::sync::Mutex<(WriteHalf<BoxStream>, Sealer)>,
    calls: Mutex<HashMap<u32, mpsc::Sender<Message>>>,
    incoming: tokio::sync::Mutex<mpsc::Receiver<Call>>,
    next: AtomicU32,
}

async fn mux_write(m: &Mux, id: u32, end: bool, data: &[u8]) -> io::Result<()> {
    let msg = [&id.to_be_bytes(), &[u8::from(end)][..], data].concat();
    let mut out = m.out.lock().await;
    let sealed = seal_message(Some(&mut out.1), &msg)?;
    out.0.write_all(&sealed).await
}

fn new_call(mux: &Arc<Mux>, id: u32) -> (Call, mpsc::Sender<Message>) {
    let (tx, rx) = mpsc::channel(64);
    mux.calls.lock().expect("lock").insert(id, tx.clone());
    (
        Call::Tcp {
            id,
            mux: mux.clone(),
            rx,
            ended: false,
        },
        tx,
    )
}

async fn mux_read(
    mux: Arc<Mux>,
    r: ReadHalf<BoxStream>,
    mut s: Sealer,
    incoming: mpsc::Sender<Call>,
    initiator: bool,
) {
    let mut r = BufReader::with_capacity(64 << 10, r);
    while let Ok(m) = read_frame(&mut r).await {
        let Ok(mut m) = open_message(Some(&mut s), m) else {
            break;
        };
        if m.len() < 5 {
            break;
        }
        let id = u32::from_be_bytes([m[0], m[1], m[2], m[3]]);
        let end = m[4] == 1;
        let known = mux.calls.lock().expect("lock").get(&id).cloned();
        let tx = match known {
            Some(tx) => tx,
            None if initiator || m.len() == 5 => continue,
            None => {
                let (call, tx) = new_call(&mux, id);
                incoming.send(call).await.ok();
                tx
            }
        };
        m.drain(..5);
        tx.send((end, m)).await.ok(); // the call may be gone already
    }
    mux.calls.lock().expect("lock").clear();
}

/// A connection after the handshake.
pub enum Link {
    Tcp(Arc<Mux>),
    /// `keys`: sending and receiving, for Noise in every stream; the control stream stays open.
    Quic {
        conn: Connection,
        keys: Option<Keys>,
        _control: Box<SecureConn>,
    },
    /// The control stream stays open here as well.
    S2n {
        s2n: Arc<S2n>,
        _control: Box<SecureConn>,
    },
    #[cfg(feature = "with-quiche")]
    Quiche {
        q: Arc<Quiche>,
        keys: Keys,
        _control: Box<SecureConn>,
    },
    /// `raw`: packets outside UDX.
    Udx {
        udx: Arc<Udx>,
        control: tokio::sync::Mutex<Box<SecureConn>>,
        raw: tokio::sync::Mutex<mpsc::UnboundedReceiver<libudx::Datagram>>,
    },
}

fn quic_call(keys: &Option<Keys>, (tx, rx): (quinn::SendStream, quinn::RecvStream)) -> Call {
    let id = VarInt::from(tx.id()).into_inner();
    let seal = keys.as_ref().map(|k| stream_sealers(k, id));
    Call::Quic {
        tx,
        rx: BufReader::with_capacity(32 << 10, rx),
        seal,
    }
}

pub async fn open(l: &Link) -> Result<Call, Fail> {
    Ok(match l {
        Link::Tcp(mux) => new_call(mux, mux.next.fetch_add(2, Ordering::Relaxed)).0,
        Link::Quic { conn, keys, .. } => quic_call(keys, conn.open_bi().await?),
        Link::S2n { s2n, .. } => s2n::open(s2n).await?,
        #[cfg(feature = "with-quiche")]
        Link::Quiche { q, keys, .. } => cloudflare::open(q, keys).await?,
        Link::Udx { udx, .. } => udx::open(udx).await?,
    })
}

pub async fn accept(l: &Link) -> Result<Call, Fail> {
    match l {
        Link::Tcp(mux) => mux
            .incoming
            .lock()
            .await
            .recv()
            .await
            .ok_or_else(|| "closed".into()),
        Link::Quic { conn, keys, .. } => Ok(quic_call(keys, conn.accept_bi().await?)),
        Link::S2n { s2n, .. } => s2n::accept(s2n).await,
        #[cfg(feature = "with-quiche")]
        Link::Quiche { q, keys, .. } => cloudflare::accept(q, keys).await,
        Link::Udx { .. } => Err("a server gets its calls from udx::listen".into()),
    }
}

pub async fn close(l: &Link) {
    match l {
        Link::Tcp(mux) => mux.out.lock().await.0.shutdown().await.unwrap_or(()),
        Link::Quic { conn, .. } => conn.close(0u32.into(), b""),
        Link::S2n { s2n, .. } => s2n::close(s2n).await,
        #[cfg(feature = "with-quiche")]
        Link::Quiche { q, .. } => cloudflare::close(q).await,
        Link::Udx { control, .. } => udx::close(&mut *control.lock().await).await,
    }
}

// ---- Handshake

/// The identity of a role in this trial, the same in both languages.
fn test_identity(role: &str, profile: Profile) -> Identity {
    let seed = sha2::Sha256::digest(format!("quic-spike {role}"));
    create_identity(&seed, profile).expect("32 bytes")
}

/// Both sides know the static ML-KEM key of the other (the usual case of SPEC 4.1).
fn key_cache(peer: &Identity) -> KeyCache {
    let keys = create_key_cache(4);
    if let Some(k) = &peer.mlkem {
        store_static_key(&keys, &peer.peer_id, &k.ek).expect("static key");
        mark_key_known(&keys, &peer.peer_id, true);
    }
    keys
}

/// The handshake of SPEC 4 on a byte stream. `binding` goes into the prologue behind the appKey
/// (QU4a).
pub async fn handshake(
    stream: BoxStream,
    profile: Profile,
    binding: &[u8],
    initiator: bool,
) -> Result<SecureConn, Fail> {
    let (own, other) = if initiator {
        ("client", "server")
    } else {
        ("server", "client")
    };
    let (me, peer) = (test_identity(own, profile), test_identity(other, profile));
    let keys = key_cache(&peer);
    let hex: String = binding.iter().map(|b| format!("{b:02x}")).collect();
    let app_key = format!("{APP_KEY}{hex}");
    let cfg = HandshakeConfig {
        profile,
        app_key: &app_key,
        net: None,
        seed: &me.seed,
        remote: initiator.then_some(&peer.peer_id),
        ephemeral: None,
        keys: Some(&keys),
        kem_random: None,
    };
    let hello = Hello::default();
    if !initiator {
        let opts = AcceptOptions {
            failure_delay: Duration::ZERO,
            ..Default::default()
        };
        return Ok(
            transport::accept_hello_stream(stream, None, &cfg, &opts, &hello, |_| Ok(())).await?,
        );
    }
    let once = Mutex::new(Some(stream));
    let dial = || async {
        let s = once.lock().expect("lock").take();
        s.map(|s| (s, None))
            .ok_or(transport::TransportError::Handshake)
    };
    Ok(transport::connect_hello_with(dial, &cfg, &hello).await?)
}

/// Keys of the own and the other direction.
pub fn directions(c: &SecureConn) -> Keys {
    let t = &c.transport;
    if c.initiator {
        (t.k1, t.k2)
    } else {
        (t.k2, t.k1)
    }
}

pub fn tcp_link(c: SecureConn) -> Link {
    let (own, other) = directions(&c);
    let initiator = c.initiator;
    let (r, w) = tokio::io::split(c.stream);
    let (tx, rx) = mpsc::channel(128);
    let mux = Arc::new(Mux {
        out: tokio::sync::Mutex::new((w, sealer(&own))),
        calls: Mutex::default(),
        incoming: tokio::sync::Mutex::new(rx),
        next: AtomicU32::new(1),
    });
    tokio::spawn(mux_read(mux.clone(), r, sealer(&other), tx, initiator));
    Link::Tcp(mux)
}

/// The confirmation of the keys: the responder first, right behind HELLO_R, then the initiator (QU4b).
pub async fn confirm(control: &mut SecureConn, initiator: bool) -> Result<(), Fail> {
    if !initiator {
        transport::send(control, EMPTY_PAD).await?;
    }
    if transport::recv(control).await? != EMPTY_PAD {
        return Err("no confirmation of the keys".into());
    }
    if initiator {
        transport::send(control, EMPTY_PAD).await?;
    }
    Ok(())
}

/// Runs the handshake on the control stream, bound to this TLS session, and the confirmation.
pub async fn quic_link(conn: Connection, profile: Profile, initiator: bool) -> Result<Link, Fail> {
    let mut binding = [0; 32];
    conn.export_keying_material(&mut binding, EKM_LABEL, b"")
        .map_err(|_| "exporter")?;
    let data = conn
        .handshake_data()
        .and_then(|d| d.downcast::<HandshakeData>().ok());
    let twice = data.and_then(|d| d.protocol).as_deref() == Some(ALPN_TWICE.as_bytes());
    let (tx, rx) = if initiator {
        conn.open_bi().await?
    } else {
        conn.accept_bi().await?
    };
    let mut control = handshake(
        Box::new(tokio::io::join(rx, tx)),
        profile,
        &binding,
        initiator,
    )
    .await?;
    confirm(&mut control, initiator).await?;
    let keys = twice.then(|| directions(&control));
    Ok(Link::Quic {
        conn,
        keys,
        _control: Box::new(control),
    })
}

/// A window of some MiB for each stream, 8 MiB for all together (QU4g). `bbr`: how fast to send is
/// decided as in the libraries for UDX, not with CUBIC.
fn quic_transport(window: u32, bbr: bool) -> Arc<quinn::TransportConfig> {
    let mut t = quinn::TransportConfig::default();
    t.max_concurrent_bidi_streams(256u32.into())
        .stream_receive_window((window << 20).into())
        .receive_window((8u32 << 20).into())
        .keep_alive_interval(Some(Duration::from_secs(20)))
        .max_idle_timeout(Some(Duration::from_secs(60).try_into().expect("a minute")));
    if bbr {
        t.congestion_controller_factory(Arc::new(quinn::congestion::BbrConfig::default()));
    }
    Arc::new(t)
}

/// An endpoint at `addr`; with `server` it takes connections and answers packets of the DHT.
pub fn endpoint(addr: SocketAddr, server: Option<Profile>, bbr: bool) -> Result<Endpoint, Fail> {
    let socket = std::net::UdpSocket::bind(addr)?;
    socket.set_nonblocking(true)?;
    // as quic-go does: a larger buffer, as far as the system allows
    let state = quinn::udp::UdpSocketState::new((&socket).into())?;
    state.set_recv_buffer_size((&socket).into(), 7 << 20).ok();
    state.set_send_buffer_size((&socket).into(), 7 << 20).ok();
    let mut cfg = EndpointConfig::default();
    cfg.grease_quic_bit(false); // the second bit tells QUIC from the DHT
    let sc = match server {
        Some(p) => {
            let tls = QuicServerConfig::try_from(tls::server_config(p, &[ALPN_ONCE, ALPN_TWICE]))?;
            let mut c = quinn::ServerConfig::with_crypto(Arc::new(tls));
            c.transport_config(quic_transport(4, bbr));
            Some(c)
        }
        None => None,
    };
    let socket = TokioRuntime.wrap_udp_socket(socket)?;
    Ok(Endpoint::new_with_abstract_socket(
        cfg,
        sc,
        Arc::new(SharedPort(socket)),
        Arc::new(TokioRuntime),
    )?)
}

pub async fn dial(e: &Endpoint, o: &Options) -> Result<Link, Fail> {
    if o.transport == "tcp" {
        let s = tokio::net::TcpStream::connect(o.addr).await?;
        transport::tune_tcp(&s);
        return Ok(tcp_link(
            handshake(Box::new(s), o.profile, &[], true).await?,
        ));
    }
    if let "s2n" | "s2nb" = o.transport.as_str() {
        return s2n::dial(o.addr, o.profile, o.transport == "s2nb", o.window).await;
    }
    #[cfg(feature = "with-quiche")]
    if let "quiche" | "quicheb" = o.transport.as_str() {
        return cloudflare::dial(o.addr, o.profile, o.transport == "quicheb", o.window).await;
    }
    if o.transport.starts_with("udx") {
        return udx::dial(o.addr, o.profile, o.transport == "udx1").await;
    }
    let bbr = o.transport == "quicb";
    let alpn = if bbr || o.transport == "quic2" {
        ALPN_TWICE
    } else {
        ALPN_ONCE
    };
    let tls = QuicClientConfig::try_from(tls::client_config(o.profile, alpn, &o.groups))?;
    let mut cfg = quinn::ClientConfig::new(Arc::new(tls));
    cfg.transport_config(quic_transport(o.window, bbr));
    quic_link(
        e.connect_with(cfg, o.addr, "localhost")?.await?,
        o.profile,
        true,
    )
    .await
}
