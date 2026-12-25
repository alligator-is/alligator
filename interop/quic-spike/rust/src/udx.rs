//! UDX as a third transport of the trial (PLANUNG QU4, "UDX: Versuch"), the counterpart of
//! ../node/udx.ts. UDX knows no connections: each stream needs a number on both sides, and both must
//! know it before the first packet. So a packet outside UDX asks for the number of the first
//! stream. It carries the handshake; stream n of the connection has this number plus n, and the
//! side that accepts keeps the next streams ready. Noise encrypts every stream with the key for n.
use std::collections::HashMap;
use std::io::Cursor;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use alligator::identity::Profile;
use alligator::transport::{self, SecureConn};
use alligator::transport_stream::{transport_stream_cipher, transport_stream_key};
use chacha20poly1305::aead::Aead;
use chacha20poly1305::{ChaCha20Poly1305, KeyInit};
use libudx::{Datagram, UdxAsyncStream, UdxRuntime, UdxSocket};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio::task::JoinSet;

use crate::link::{Call, EMPTY_PAD, Fail, Keys, Link, directions, handshake, tcp_link};

/// UDX listens this much above the port for TCP and QUIC.
pub const PORT_OFFSET: u16 = 1000;
/// Streams that the accepting side keeps ready.
const READY: usize = 256;
/// First bytes of the packets outside UDX, whose own packets begin with 0xff.
const OPEN: u8 = 1;
const OPENED: u8 = 2;
const FAST: u8 = 3;
/// All calls in the first stream, as over TCP.
const OPEN_ONE: u8 = 4;
/// The stream number of the key for datagrams; no stream gets that far.
const FAST_STREAM: u64 = u64::MAX;

/// One end of a connection over UDX.
pub struct Udx {
    socket: UdxSocket,
    peer: SocketAddr,
    /// Numbers of the first stream on this side and on the other.
    pub local: u32,
    pub remote: u32,
    keys: Keys,
    next: AtomicU32,
    datagrams: AtomicU32,
}

fn number(b: &[u8]) -> u32 {
    u32::from_be_bytes([b[0], b[1], b[2], b[3]])
}

fn random() -> u32 {
    let mut b = [0; 4];
    getrandom::fill(&mut b).expect("random numbers");
    number(&b)
}

async fn socket(addr: SocketAddr) -> Result<UdxSocket, Fail> {
    let s = UdxRuntime::new()?.create_socket().await?;
    s.bind(addr).await?;
    Ok(s)
}

async fn stream(
    socket: &UdxSocket,
    local: u32,
    remote: u32,
    peer: SocketAddr,
) -> Result<UdxAsyncStream, Fail> {
    let s = UdxRuntime::new()?.create_stream(local).await?;
    s.connect(socket, remote, peer).await?;
    Ok(s.into_async_stream())
}

/// Stream `n` of the connection.
async fn numbered(u: &Udx, n: u32) -> Result<UdxAsyncStream, Fail> {
    let (local, remote) = (u.local.wrapping_add(n), u.remote.wrapping_add(n));
    stream(&u.socket, local, remote, u.peer).await
}

/// A call on stream `n`, encrypted with its own keys; `first`: bytes that are read already.
fn call(u: &Udx, n: u32, s: UdxAsyncStream, first: Vec<u8>) -> Call {
    let (rx, tx) = tokio::io::split(s);
    Call::Udx {
        tx,
        rx: BufReader::with_capacity(32 << 10, Cursor::new(first).chain(rx)),
        seal: transport_stream_cipher(&u.keys.0, n.into()),
        open: transport_stream_cipher(&u.keys.1, n.into()),
    }
}

pub async fn open(u: &Udx) -> Result<Call, Fail> {
    let n = u.next.fetch_add(1, Ordering::Relaxed);
    Ok(call(u, n, numbered(u, n).await?, Vec::new()))
}

/// Sends the end of a stream without waiting until the other side has it.
pub async fn close_send<W: tokio::io::AsyncWrite + Unpin>(tx: &mut W) {
    let _ = tokio::time::timeout(Duration::ZERO, tx.shutdown()).await;
}

fn datagram_cipher(key: &[u8; 32]) -> ChaCha20Poly1305 {
    ChaCha20Poly1305::new(&transport_stream_key(key, FAST_STREAM).into())
}

fn datagram_nonce(n: u32) -> [u8; 12] {
    let mut nonce = [0; 12];
    nonce[4..8].copy_from_slice(&n.to_le_bytes());
    nonce
}

/// A packet that may get lost: it carries its counter, because nothing else tells it.
pub fn send_datagram(u: &Udx, data: &[u8]) -> Result<(), Fail> {
    let n = u.datagrams.fetch_add(1, Ordering::Relaxed);
    let sealed = datagram_cipher(&u.keys.0)
        .encrypt(&datagram_nonce(n).into(), data)
        .map_err(|_| "encrypt")?;
    let head = [&[FAST][..], &u.remote.to_be_bytes(), &n.to_be_bytes()].concat();
    Ok((u.socket).send_to(&[head, sealed].concat(), u.peer)?)
}

fn read_datagram(u: &Udx, d: &[u8]) -> Option<Vec<u8>> {
    if d.len() < 9 || d[0] != FAST || number(&d[1..]) != u.local {
        return None;
    }
    datagram_cipher(&u.keys.1)
        .decrypt(&datagram_nonce(number(&d[5..])).into(), &d[9..])
        .ok()
}

/// The next datagram of the connection.
pub async fn recv_datagram(
    u: &Udx,
    raw: &tokio::sync::Mutex<mpsc::UnboundedReceiver<Datagram>>,
) -> Result<Vec<u8>, Fail> {
    let mut raw = raw.lock().await;
    loop {
        let d = raw.recv().await.ok_or("closed")?;
        if let Some(m) = read_datagram(u, &d.data) {
            return Ok(m);
        }
    }
}

fn connection(c: &SecureConn, socket: UdxSocket, peer: SocketAddr, local: u32, remote: u32) -> Udx {
    Udx {
        socket,
        peer,
        local,
        remote,
        keys: directions(c),
        next: AtomicU32::new(1),
        datagrams: AtomicU32::new(0),
    }
}

pub async fn dial(addr: SocketAddr, profile: Profile, one: bool) -> Result<Link, Fail> {
    let peer = SocketAddr::new(addr.ip(), addr.port() + PORT_OFFSET);
    let socket = socket(([0, 0, 0, 0], 0).into()).await?;
    let mut raw = socket.recv_start()?;
    let local = random();
    let kind = if one { OPEN_ONE } else { OPEN };
    let ask = [&[kind][..], &local.to_be_bytes()].concat();
    let remote = loop {
        socket.send_to(&ask, peer)?;
        let answer = tokio::time::timeout(Duration::from_millis(150), raw.recv()).await;
        if let Ok(Some(d)) = answer
            && d.addr == peer
            && d.data.len() == 9
            && d.data[0] == OPENED
            && number(&d.data[1..]) == local
        {
            break number(&d.data[5..]);
        }
    };
    let first = stream(&socket, local, remote, peer).await?;
    let mut control = handshake(Box::new(first), profile, &[], true).await?;
    if one {
        return Ok(tcp_link(control));
    }
    // the other side has its streams ready
    if transport::recv(&mut control).await? != EMPTY_PAD {
        return Err("streams are not ready".into());
    }
    let udx = Arc::new(connection(&control, socket, peer, local, remote));
    Ok(Link::Udx {
        udx,
        control: tokio::sync::Mutex::new(Box::new(control)),
        raw: tokio::sync::Mutex::new(raw),
    })
}

/// Ends the connection: the end of the first stream says so.
pub async fn close(control: &mut SecureConn) {
    let end = control.stream.shutdown();
    let _ = tokio::time::timeout(Duration::from_millis(500), end).await;
}

/// Takes connections and gives each call to `serve`, or with one stream the connection to `one`.
pub async fn listen<F, S, O, T>(
    addr: SocketAddr,
    profile: Profile,
    serve: F,
    one: O,
) -> Result<(), Fail>
where
    O: Fn(Link) -> T + Clone + Send + Sync + 'static,
    T: Future<Output = ()> + Send + 'static,
    F: Fn(Arc<Udx>, Call) -> S + Clone + Send + Sync + 'static,
    S: Future<Output = ()> + Send + 'static,
{
    let socket = socket(SocketAddr::new(addr.ip(), addr.port() + PORT_OFFSET)).await?;
    let mut raw = socket.recv_start()?;
    let mut known: HashMap<(SocketAddr, u32), u32> = HashMap::new();
    while let Some(d) = raw.recv().await {
        if d.data.len() != 5 || ![OPEN, OPEN_ONE].contains(&d.data[0]) {
            continue; // also late packets of streams that are gone
        }
        let remote = number(&d.data[1..]);
        let local = match known.get(&(d.addr, remote)) {
            Some(local) => *local,
            None => {
                let local = random() & 0xfff0_0000; // room for a million streams
                let first = stream(&socket, local, remote, d.addr).await?;
                known.insert((d.addr, remote), local);
                let (socket, serve, one) = (socket.clone(), serve.clone(), one.clone());
                let single = d.data[0] == OPEN_ONE;
                tokio::spawn(async move {
                    let hs = handshake(Box::new(first), profile, &[], false).await;
                    if let Ok(c) = hs {
                        if single {
                            return one(tcp_link(c)).await;
                        }
                        let udx = connection(&c, socket, d.addr, local, remote);
                        serve_streams(Arc::new(udx), c, serve).await;
                    }
                });
                local
            }
        };
        let answer = [&[OPENED][..], &remote.to_be_bytes(), &local.to_be_bytes()].concat();
        socket.send_to(&answer, d.addr)?;
    }
    Ok(())
}

/// Keeps the next streams ready until the first stream ends.
async fn serve_streams<F, S>(udx: Arc<Udx>, mut control: SecureConn, serve: F)
where
    F: Fn(Arc<Udx>, Call) -> S + Clone + Send + Sync + 'static,
    S: Future<Output = ()> + Send + 'static,
{
    let mut ready = JoinSet::new();
    let mut add = async |ready: &mut JoinSet<()>| {
        let n = udx.next.fetch_add(1, Ordering::Relaxed);
        let Ok(mut s) = numbered(&udx, n).await else {
            return;
        };
        let (udx, serve) = (udx.clone(), serve.clone());
        ready.spawn(async move {
            // the first bytes: only now the stream is used and gets its buffers
            let mut first = Vec::new();
            if (&mut s)
                .take(2048)
                .read_buf(&mut first)
                .await
                .is_ok_and(|n| n > 0)
            {
                let c = call(&udx, n, s, first);
                tokio::spawn(serve(udx, c));
            }
        });
    };
    for _ in 0..READY {
        add(&mut ready).await;
    }
    if transport::send(&mut control, EMPTY_PAD).await.is_err() {
        return;
    }
    let mut end = [0; 1];
    loop {
        tokio::select! {
            _ = control.stream.read(&mut end) => return,
            Some(_) = ready.join_next() => add(&mut ready).await,
        }
    }
}

/// Bytes as they are, without Noise, between two fixed ports and numbers: do the libraries
/// understand each other? `serve` sends everything back.
pub async fn raw(addr: SocketAddr, peer: SocketAddr, serve: bool, size: usize) -> Result<(), Fail> {
    let socket = socket(addr).await?;
    let (local, remote) = if serve { (2, 1) } else { (1, 2) };
    let s = stream(&socket, local, remote, peer).await?;
    let (mut rx, mut tx) = tokio::io::split(s);
    if serve {
        println!("listening {addr}");
        tokio::io::copy(&mut rx, &mut tx).await?;
        return Ok(tx.shutdown().await?);
    }
    let mut data = vec![0; size];
    for block in data.chunks_mut(4096) {
        getrandom::fill(block)?;
    }
    let sent = data.clone();
    let send = tokio::spawn(async move {
        tx.write_all(&sent).await?;
        tx.shutdown().await
    });
    let mut back = Vec::new();
    tokio::time::timeout(Duration::from_secs(20), rx.read_to_end(&mut back))
        .await
        .map_err(|_| "no answer within 20 s")??;
    send.await??;
    if back != data {
        return Err(format!("{} of {size} bytes came back, or wrong ones", back.len()).into());
    }
    println!("{}", serde_json::json!({ "bytes": back.len() }));
    Ok(())
}
