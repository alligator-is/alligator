//! WebSocket transport (SPEC 3.1, PLANUNG WS6–WS15): an own subset of RFC 6455 on `tokio`.
//! One Noise message is one binary message; `message_stream` shapes it like the byte stream
//! of TCP. TLS (`/tls/ws`) with `rustls` (crypto from `ring`), checked against the
//! certificate store of the system (WS16) and reloaded on change when listening (WS17).

use crate::limits::{
    COUNTER_SWEEP, NodeShared, admit_or_close, invite_key, release, serve_admitted, with_sweep,
};
use crate::message::{MessageRead, MessageWrite, message_stream_from};
use crate::multiaddr::WsTarget;
use crate::transport::{BoxStream, MAX_NOISE_MESSAGE, TransportError};
use rustls::crypto::CryptoProvider;
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer, ServerName};
use sha1::{Digest, Sha1};
use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Shutdown, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};
use tokio::io::{
    AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader, ReadHalf, WriteHalf,
};
use tokio::net::{TcpListener, TcpStream};

/// Largest HTTP head of an upgrade (WS9).
pub const WS_MAX_HEAD: usize = 8192;
/// Largest number of lines of that head.
pub const WS_MAX_HEAD_LINES: usize = 64;
/// After this long without receiving anything a side sends a ping (WS12).
pub const WS_PING_IDLE: Duration = Duration::from_secs(30);
/// After another such period without anything the side closes.
pub const WS_PING_DEAD: Duration = Duration::from_secs(30);
/// More pings in one second are a connection error.
pub const WS_MAX_PINGS_PER_S: usize = 10;

const GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OP_CONT: u8 = 0x0;
const OP_BINARY: u8 = 0x2;
const OP_CLOSE: u8 = 0x8;
const OP_PING: u8 = 0x9;
const OP_PONG: u8 = 0xA;
const CLOSE_NORMAL: [u8; 2] = [0x03, 0xe8];

/// Shorter times for WS12 (tests); `Duration::ZERO` = the defaults.
#[derive(Clone, Copy, Debug, Default)]
pub struct WsTimers {
    pub idle: Duration,
    pub dead: Duration,
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Base64 with padding (RFC 4648), for the keys of the upgrade.
pub fn base64_encode(b: &[u8]) -> String {
    let mut out = String::with_capacity(b.len().div_ceil(3) * 4);
    for c in b.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= c.len() {
                out.push(B64[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Strict Base64 with padding; `None` for anything else.
pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let s = s.as_bytes();
    if !s.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    for (k, c) in s.chunks(4).enumerate() {
        let last = k == s.len() / 4 - 1;
        let pad = c.iter().rev().take_while(|x| **x == b'=').count();
        if pad > 2 || (pad > 0 && !last) {
            return None;
        }
        let mut n = 0u32;
        for (i, x) in c.iter().enumerate() {
            let v = if i >= 4 - pad {
                0
            } else {
                B64.iter().position(|y| y == x)? as u32
            };
            n = n << 6 | v;
        }
        let bytes = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
        out.extend_from_slice(&bytes[..3 - pad]);
    }
    Some(out)
}

/// `Sec-WebSocket-Accept` for a `Sec-WebSocket-Key` (RFC 6455).
pub fn ws_accept_key(key: &str) -> String {
    let mut h = Sha1::new();
    h.update(key.as_bytes());
    h.update(GUID.as_bytes());
    base64_encode(&h.finalize())
}

/// One frame with FIN set; masked with a random key if `mask` (client).
pub fn encode_ws_frame(op: u8, payload: &[u8], mask: bool) -> Vec<u8> {
    let n = payload.len();
    let mut out = Vec::with_capacity(14 + n);
    out.push(0x80 | op);
    let m = if mask { 0x80 } else { 0 };
    if n < 126 {
        out.push(m | n as u8);
    } else if n < 65536 {
        out.push(m | 126);
        out.extend_from_slice(&(n as u16).to_be_bytes());
    } else {
        out.push(m | 127);
        out.extend_from_slice(&(n as u64).to_be_bytes());
    }
    if !mask {
        out.extend_from_slice(payload);
        return out;
    }
    let mut k = [0u8; 4];
    getrandom::fill(&mut k).expect("randomness");
    out.extend_from_slice(&k);
    out.extend(payload.iter().enumerate().map(|(i, b)| b ^ k[i & 3]));
    out
}

struct WsState {
    last: Instant,
    pinged: bool,
    got_close: bool,
    sent_close: bool,
    failed: bool,
    closed: bool,
}

/// A byte stream under WebSocket: TCP or TLS over TCP.
pub trait WsIo: AsyncRead + AsyncWrite + Unpin + Send + 'static {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send + 'static> WsIo for T {}

type Io = Box<dyn WsIo>;

/// What reader, writer and the ping watch share.
struct WsShared {
    st: Mutex<WsState>,
    wr: tokio::sync::Mutex<WriteHalf<Io>>,
    /// A second handle of the socket, to end it from any side at once.
    sock: socket2::Socket,
    /// Set when the connection is ended; wakes a waiting read or write (a shutdown of the
    /// socket does not do that everywhere, e.g. on Windows).
    killed: tokio::sync::watch::Sender<bool>,
    server: bool,
}

impl WsShared {
    /// Ends the TCP connection; `failed` = connection error (no Close frame).
    fn kill(&self, failed: bool) {
        let mut st = self.st.lock().unwrap();
        st.failed |= failed;
        st.closed = true;
        drop(st);
        self.killed.send_replace(true);
        let _ = self.sock.shutdown(Shutdown::Both);
    }

    /// Ends when the connection is ended.
    async fn dead(&self) {
        let mut rx = self.killed.subscribe();
        let _ = rx.wait_for(|k| *k).await;
    }

    async fn write_frame(&self, op: u8, payload: &[u8]) -> Result<(), TransportError> {
        let mut w = self.wr.lock().await;
        {
            let mut st = self.st.lock().unwrap();
            if st.sent_close || st.closed {
                return Err(TransportError::Closed);
            }
            if op == OP_CLOSE {
                st.sent_close = true;
            }
        }
        let frame = encode_ws_frame(op, payload, !self.server);
        // flush: TLS keeps the record until then
        tokio::select! {
            r = async {
                w.write_all(&frame).await?;
                w.flush().await
            } => r.map_err(|_| TransportError::Connection),
            _ = self.dead() => Err(TransportError::Closed),
        }
    }

    fn received(&self) {
        let mut st = self.st.lock().unwrap();
        st.last = Instant::now();
        st.pinged = false;
    }
}

type Source = BufReader<tokio::io::Chain<std::io::Cursor<Vec<u8>>, ReadHalf<Io>>>;

/// Receiving side of a WebSocket connection (WS6, WS7, WS12, WS13).
struct WsReader {
    rd: Source,
    sh: Arc<WsShared>,
    pings: VecDeque<Instant>,
}

impl WsReader {
    fn fail(&self) -> TransportError {
        self.sh.kill(true);
        TransportError::Connection
    }

    async fn read_exact(&mut self, b: &mut [u8]) -> Result<(), TransportError> {
        let sh = self.sh.clone();
        let read = tokio::select! {
            r = self.rd.read_exact(b) => r.is_ok(),
            _ = sh.dead() => false,
        };
        if read {
            return Ok(());
        }
        // TCP ended without Close frame, or ended by us after a failure
        Err(self.fail())
    }

    async fn next(&mut self) -> Result<Option<Vec<u8>>, TransportError> {
        let mut msg: Vec<u8> = Vec::new();
        let mut in_msg = false;
        loop {
            if self.sh.st.lock().unwrap().got_close {
                return Ok(None);
            }
            let mut h = [0u8; 2];
            self.read_exact(&mut h).await?;
            self.sh.received();
            let (fin, op) = (h[0] & 0x80 != 0, h[0] & 0x0f);
            let masked = h[1] & 0x80 != 0;
            let mut n = (h[1] & 0x7f) as usize;
            if h[0] & 0x70 != 0 || masked != self.sh.server {
                return Err(self.fail());
            }
            if n == 126 {
                let mut b = [0u8; 2];
                self.read_exact(&mut b).await?;
                n = u16::from_be_bytes(b) as usize;
                if n < 126 {
                    return Err(self.fail());
                }
            } else if n == 127 {
                return Err(self.fail()); // more than 65535 bytes never fit (WS6)
            }
            let control = op >= 0x8;
            let bad = if control {
                op > OP_PONG || !fin || n > 125
            } else {
                (op != OP_CONT && op != OP_BINARY) // text and opcodes 3–7
                    || (op == OP_BINARY && in_msg)
                    || (op == OP_CONT && !in_msg)
                    || msg.len() + n > MAX_NOISE_MESSAGE
            };
            if bad {
                return Err(self.fail());
            }
            let mut key = [0u8; 4];
            if masked {
                self.read_exact(&mut key).await?;
            }
            let mut payload = vec![0u8; n];
            self.read_exact(&mut payload).await?;
            if masked {
                for (i, b) in payload.iter_mut().enumerate() {
                    *b ^= key[i & 3];
                }
            }
            self.sh.received();
            match op {
                OP_PING => {
                    let now = Instant::now();
                    while self
                        .pings
                        .front()
                        .is_some_and(|t| now.duration_since(*t) >= Duration::from_secs(1))
                    {
                        self.pings.pop_front();
                    }
                    self.pings.push_back(now);
                    if self.pings.len() > WS_MAX_PINGS_PER_S {
                        return Err(self.fail());
                    }
                    let _ = self.sh.write_frame(OP_PONG, &payload).await;
                }
                OP_PONG => {}
                OP_CLOSE => {
                    if n == 1 {
                        return Err(self.fail());
                    }
                    let both = {
                        let mut st = self.sh.st.lock().unwrap();
                        st.got_close = true;
                        st.sent_close
                    };
                    if both {
                        self.sh.kill(false); // our Close was first: both directions are ended
                    }
                    return Ok(None);
                }
                _ => {
                    msg.extend_from_slice(&payload);
                    in_msg = true;
                    if fin {
                        if msg.is_empty() {
                            return Err(self.fail());
                        }
                        return Ok(Some(msg));
                    }
                }
            }
        }
    }
}

impl MessageRead for WsReader {
    fn read_message(
        &mut self,
    ) -> impl Future<Output = Result<Option<Vec<u8>>, TransportError>> + Send {
        self.next()
    }
}

/// Sending side of a WebSocket connection.
struct WsWriter {
    sh: Arc<WsShared>,
}

impl MessageWrite for WsWriter {
    async fn write_message(&mut self, msg: &[u8]) -> Result<(), TransportError> {
        if msg.is_empty() || msg.len() > MAX_NOISE_MESSAGE {
            return Err(TransportError::MessageTooLarge);
        }
        self.sh.write_frame(OP_BINARY, msg).await
    }

    /// Close 1000 (WS13); if the Close of the other side came already, TCP is closed.
    async fn close_write(&mut self) -> Result<(), TransportError> {
        if self.sh.st.lock().unwrap().sent_close {
            return Ok(());
        }
        self.sh.write_frame(OP_CLOSE, &CLOSE_NORMAL).await?;
        if self.sh.st.lock().unwrap().got_close {
            self.sh.kill(false);
        }
        Ok(())
    }

    /// Hard close without Close frame; after the Close of the other side with the answering
    /// Close (RFC 6455), because the call layer closes everything once the other side has
    /// ended its direction (PLANUNG WSB10).
    async fn abort(&mut self) {
        let answer = {
            let st = self.sh.st.lock().unwrap();
            st.got_close && !st.failed && !st.sent_close
        };
        if answer {
            let _ = tokio::time::timeout(
                Duration::from_secs(1),
                self.sh.write_frame(OP_CLOSE, &CLOSE_NORMAL),
            )
            .await;
        }
        self.sh.kill(false);
    }
}

/// Ping after the idle time, close after the dead time (WS12).
async fn watch(sh: Weak<WsShared>, idle: Duration, dead: Duration) {
    loop {
        let Some(s) = sh.upgrade() else { return };
        let (next, ping) = {
            let mut st = s.st.lock().unwrap();
            if st.closed {
                return;
            }
            let quiet = st.last.elapsed();
            if quiet >= idle + dead {
                drop(st);
                s.kill(true);
                return;
            }
            if quiet >= idle {
                let ping = !st.pinged;
                st.pinged = true;
                (idle + dead - quiet, ping)
            } else {
                (idle - quiet, false)
            }
        };
        if ping {
            let s = s.clone();
            tokio::spawn(async move {
                let _ = s.write_frame(OP_PING, &[]).await;
            });
        }
        drop(s);
        tokio::time::sleep(next).await;
    }
}

/// A WebSocket connection after the upgrade as a byte stream with 2-byte lengths; `rest`
/// are bytes already read after the head.
pub fn ws_stream(stream: TcpStream, server: bool, rest: Vec<u8>, timers: WsTimers) -> BoxStream {
    let sock = socket_handle(&stream);
    ws_stream_io(Box::new(stream), sock, server, rest, timers)
}

fn socket_handle(s: &TcpStream) -> socket2::Socket {
    socket2::SockRef::from(s)
        .try_clone()
        .expect("socket handle")
}

/// Like `ws_stream` over any byte stream (TLS); `sock` ends the TCP connection below it.
fn ws_stream_io(
    io: Io,
    sock: socket2::Socket,
    server: bool,
    rest: Vec<u8>,
    timers: WsTimers,
) -> BoxStream {
    let local = sock.local_addr().ok().and_then(|a| a.as_socket());
    let (rd, wr) = tokio::io::split(io);
    let sh = Arc::new(WsShared {
        st: Mutex::new(WsState {
            last: Instant::now(),
            pinged: false,
            got_close: false,
            sent_close: false,
            failed: false,
            closed: false,
        }),
        wr: tokio::sync::Mutex::new(wr),
        sock,
        killed: tokio::sync::watch::Sender::new(false),
        server,
    });
    let idle = if timers.idle.is_zero() {
        WS_PING_IDLE
    } else {
        timers.idle
    };
    let dead = if timers.dead.is_zero() {
        WS_PING_DEAD
    } else {
        timers.dead
    };
    tokio::spawn(watch(Arc::downgrade(&sh), idle, dead));
    let reader = WsReader {
        rd: BufReader::new(std::io::Cursor::new(rest).chain(rd)),
        sh: sh.clone(),
        pings: VecDeque::new(),
    };
    message_stream_from(reader, WsWriter { sh }, local)
}

/// A parsed HTTP head.
#[derive(Debug)]
pub struct WsHead {
    pub line: String,
    pub headers: HashMap<String, Vec<String>>,
    pub rest: Vec<u8>,
}

/// Why a head could not be read.
#[derive(Debug, PartialEq, Eq)]
pub enum HeadError {
    /// The limits or the form are broken: `400`.
    Bad,
    /// The connection ended.
    Closed,
}

/// Reads up to the empty line (WS9).
pub async fn read_ws_head<R: AsyncRead + Unpin>(r: &mut R) -> Result<WsHead, HeadError> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 4096];
    let end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        if buf.len() > WS_MAX_HEAD {
            return Err(HeadError::Bad);
        }
        match r.read(&mut chunk).await {
            Ok(0) | Err(_) => return Err(HeadError::Closed),
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    };
    if end + 4 > WS_MAX_HEAD {
        return Err(HeadError::Bad);
    }
    let text = String::from_utf8_lossy(&buf[..end]).into_owned();
    let lines: Vec<&str> = text.split("\r\n").collect();
    if lines.len() > WS_MAX_HEAD_LINES {
        return Err(HeadError::Bad);
    }
    let mut headers: HashMap<String, Vec<String>> = HashMap::new();
    for l in &lines[1..] {
        let Some(i) = l.find(':') else {
            return Err(HeadError::Bad);
        };
        if i == 0 || l[..i].contains([' ', '\t']) {
            return Err(HeadError::Bad); // also folded lines
        }
        headers
            .entry(l[..i].to_ascii_lowercase())
            .or_default()
            .push(l[i + 1..].trim().to_string());
    }
    Ok(WsHead {
        line: lines[0].to_string(),
        headers,
        rest: buf[end + 4..].to_vec(),
    })
}

impl WsHead {
    /// The only value of a header: `Ok(None)` if missing, `Err` if it appears more than once.
    fn one(&self, name: &str) -> Result<Option<&str>, ()> {
        match self.headers.get(name).map(Vec::as_slice) {
            None | Some([]) => Ok(None),
            Some([v]) => Ok(Some(v)),
            _ => Err(()),
        }
    }

    /// Comma-separated values of a header, lower case.
    fn tokens(&self, name: &str) -> Vec<String> {
        self.headers
            .get(name)
            .into_iter()
            .flatten()
            .flat_map(|v| v.split(','))
            .map(|t| t.trim().to_ascii_lowercase())
            .collect()
    }
}

/// Checks the upgrade request (WS9, WS11): the key, or the status of the refusal. `path`
/// `None` takes every path.
pub fn check_ws_upgrade(h: &WsHead, path: Option<&str>, origins: &[String]) -> Result<String, u16> {
    let parts: Vec<&str> = h.line.split(' ').collect();
    let [method, target, version] = parts.as_slice() else {
        return Err(400);
    };
    if *method != "GET" || *version != "HTTP/1.1" || !target.starts_with('/') {
        return Err(400);
    }
    let p = target.split('?').next().unwrap_or("");
    if path.is_some_and(|x| x != p) {
        return Err(404);
    }
    if !h
        .one("upgrade")
        .is_ok_and(|u| u.is_some_and(|u| u.eq_ignore_ascii_case("websocket")))
    {
        return Err(404);
    }
    let host = h.one("host").map_err(|_| 400u16)?;
    let version = h.one("sec-websocket-version").map_err(|_| 400u16)?;
    if host.is_none_or(str::is_empty)
        || !h.tokens("connection").iter().any(|t| t == "upgrade")
        || version != Some("13")
    {
        return Err(400);
    }
    let key = h
        .one("sec-websocket-key")
        .map_err(|_| 400u16)?
        .unwrap_or("");
    let form = key.len() == 24
        && key.ends_with("==")
        && key[..22]
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/');
    if !form || base64_decode(key).is_none_or(|k| k.len() != 16) {
        return Err(400);
    }
    let length = h.one("content-length").map_err(|_| 400u16)?;
    if h.headers.contains_key("transfer-encoding")
        || length.is_some_and(|l| l != "0")
        || !h.rest.is_empty()
    {
        return Err(400);
    }
    let origin = h.one("origin").map_err(|_| 400u16)?;
    if let Some(o) = origin
        && !origins.iter().any(|x| x == "*" || x == o)
    {
        return Err(403);
    }
    Ok(key.to_string())
}

/// The client behind a trusted proxy (WS15): the last entry of `Forwarded: for=` or
/// `X-Forwarded-For`. A proxy sets one of them and may pass on the other as the client sent it: if
/// both are there, they have to name the same address. Otherwise, or if one holds no IP, `None`: the
/// address of the proxy counts.
pub fn ws_forwarded_for(h: &WsHead) -> Option<IpAddr> {
    let strip = |v: &str| -> Option<IpAddr> {
        let mut x = v.trim().trim_matches('"');
        if let Some(r) = x.strip_prefix('[') {
            x = &r[..r.find(']')?];
        } else if let Ok(a) = x.parse::<SocketAddr>()
            && a.is_ipv4()
        {
            return Some(a.ip());
        }
        x.parse::<IpAddr>().ok().map(|a| a.to_canonical())
    };
    let last = |name: &str| h.headers.get(name)?.last()?.split(',').next_back();
    let xff = last("x-forwarded-for");
    let Some(fwd) = last("forwarded") else {
        return strip(xff?);
    };
    let ip = fwd.split(';').map(str::trim).find_map(|p| {
        let (name, v) = p.split_at_checked(4)?;
        name.eq_ignore_ascii_case("for=").then_some(v)
    });
    let ip = strip(ip?)?;
    xff.is_none_or(|x| strip(x) == Some(ip)).then_some(ip)
}

/// `ws.trustedProxies` as prefixes (address, length).
pub fn parse_trusted_proxies(list: &[String]) -> Result<Vec<(IpAddr, u8)>, String> {
    list.iter()
        .map(|e| {
            let (a, bits) = match e.split_once('/') {
                Some((a, b)) => (a, Some(b.parse::<u8>().map_err(|_| e.clone())?)),
                None => (e.as_str(), None),
            };
            let ip = a.parse::<IpAddr>().map_err(|_| e.clone())?.to_canonical();
            let max = if ip.is_ipv4() { 32 } else { 128 };
            let bits = match (bits, e.contains(':') && ip.is_ipv4()) {
                (Some(b), true) => b.checked_sub(96).ok_or_else(|| e.clone())?, // ::ffff:a.b.c.d/n
                (Some(b), false) => b,
                (None, _) => max,
            };
            if bits > max {
                return Err(e.clone());
            }
            Ok((ip, bits))
        })
        .collect()
}

fn in_prefix(ip: IpAddr, (net, bits): (IpAddr, u8)) -> bool {
    let to_bits = |a: IpAddr| -> u128 {
        match a {
            IpAddr::V4(v) => u32::from(v) as u128,
            IpAddr::V6(v) => u128::from(v),
        }
    };
    let ip = ip.to_canonical();
    if ip.is_ipv4() != net.is_ipv4() {
        return false;
    }
    let width = if ip.is_ipv4() { 32 } else { 128 };
    if bits == 0 {
        return true;
    }
    let shift = width - bits as u32;
    to_bits(ip) >> shift == to_bits(net) >> shift
}

/// Settings of a WebSocket listener.
#[derive(Clone, Debug, Default)]
pub struct WsServeOptions {
    /// Path from `http-path` (`"/x"`); `None` takes every path.
    pub path: Option<String>,
    /// From `ws.origins`.
    pub origins: Vec<String>,
    /// From `ws.trustedProxies`.
    pub trusted_proxies: Vec<(IpAddr, u8)>,
    /// Shorter ping and dead times (tests).
    pub timers: WsTimers,
    /// TLS (`/tls/ws`); `None` = plain `/ws`.
    pub tls: Option<WsTlsServer>,
}

/// The crypto of `rustls`: `ring` (PLANUNG F1). `rustls` marks it deprecated since 0.23.48
/// because `ring` has no post-quantum key exchange for TLS; the Noise handshake inside has
/// one in profile `pq`, so TLS only hides the protocol (PLANUNG WSB16).
#[allow(deprecated)]
fn provider() -> Arc<CryptoProvider> {
    static P: OnceLock<Arc<CryptoProvider>> = OnceLock::new();
    P.get_or_init(|| Arc::new(rustls::crypto::ring::default_provider()))
        .clone()
}

/// Certificate and key file (PEM) as read.
type PemPair = (Vec<u8>, Vec<u8>);

/// Certificate and key file as they are now; an error names the file.
fn read_pair(cert: &Path, key: &Path) -> Result<PemPair, String> {
    let read = |p: &Path| std::fs::read(p).map_err(|e| format!("{}: {e}", p.display()));
    Ok((read(cert)?, read(key)?))
}

/// Certificate and key from the PEM read from `cert` and `key`; the key must fit the
/// certificate.
fn load_certified(pem: &PemPair, cert: &Path, key: &Path) -> Result<Arc<CertifiedKey>, String> {
    let certs = CertificateDer::pem_slice_iter(&pem.0)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("{}: {e}", cert.display()))?;
    if certs.is_empty() {
        return Err(format!("{}: no certificate", cert.display()));
    }
    let k = PrivateKeyDer::from_pem_slice(&pem.1).map_err(|e| format!("{}: {e}", key.display()))?;
    let signer = provider()
        .key_provider
        .load_private_key(k)
        .map_err(|e| format!("{}: {e}", key.display()))?;
    let ck = CertifiedKey::new(certs, signer);
    ck.keys_match()
        .map_err(|e| format!("{}: {e}", key.display()))?;
    Ok(Arc::new(ck))
}

/// Serves the certificate and loads it again when one of the files changed (checked at every
/// TLS handshake, WS17); a pair that does not load (yet) keeps the old one (PLANUNG WSB11).
/// A change is a change of the content, not of the modification time: a copy keeps the time
/// of its source (Windows, `cp -p`) and the time has coarse steps, so a new pair could look
/// unchanged (PLANUNG ZBB6).
#[derive(Debug)]
struct CertReloader {
    cert: PathBuf,
    key: PathBuf,
    /// The files as last read, and the pair in use.
    now: Mutex<(PemPair, Arc<CertifiedKey>)>,
}

impl ResolvesServerCert for CertReloader {
    fn resolve(&self, _: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let mut now = self.now.lock().unwrap();
        // a file missing for a moment (replaced by renaming) keeps the old pair too
        if let Ok(pem) = read_pair(&self.cert, &self.key)
            && pem != now.0
        {
            if let Ok(ck) = load_certified(&pem, &self.cert, &self.key) {
                now.1 = ck;
            }
            // a half written pair is tried again only when the files change again
            now.0 = pem;
        }
        Some(now.1.clone())
    }
}

/// TLS of a WebSocket listener (`/tls/ws`): ALPN `http/1.1`, TLS 1.2 and 1.3.
#[derive(Clone)]
pub struct WsTlsServer(tokio_rustls::TlsAcceptor);

impl std::fmt::Debug for WsTlsServer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("WsTlsServer")
    }
}

/// TLS for a listener from certificate and key (PEM); fails if they do not load now.
pub fn ws_tls_server(cert: PathBuf, key: PathBuf) -> Result<WsTlsServer, String> {
    let pem = read_pair(&cert, &key)?;
    let ck = load_certified(&pem, &cert, &key)?;
    let r = CertReloader {
        now: Mutex::new((pem, ck)),
        cert,
        key,
    };
    let mut cfg = rustls::ServerConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_no_client_auth()
        .with_cert_resolver(Arc::new(r));
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(WsTlsServer(tokio_rustls::TlsAcceptor::from(Arc::new(cfg))))
}

fn status_text(s: u16) -> &'static str {
    match s {
        403 => "Forbidden",
        404 => "Not Found",
        _ => "Bad Request",
    }
}

/// Short answer without a hint at Alligator, then close (WS9). It keeps reading for up to
/// 1 s: unread bytes would turn the close into a reset and lose the answer (WSB8).
async fn refuse(mut s: Io, status: u16) {
    let answer = format!(
        "HTTP/1.1 {status} {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        status_text(status)
    );
    let _ = tokio::time::timeout(Duration::from_secs(1), async {
        let _ = s.write_all(answer.as_bytes()).await;
        let _ = s.shutdown().await;
        let mut sink = [0u8; 4096];
        let mut total = 0;
        while let Ok(n) = s.read(&mut sink).await {
            total += n;
            if n == 0 || total > 1 << 20 {
                break;
            }
        }
    })
    .await;
}

/// Accepts WebSocket connections on `ln` (SPEC 3.1): upgrade, Origin, trusted proxies, then
/// like `serve_listener` (limits 9.2 with the same gate, HELLO, call layer). Runs until the
/// task is aborted.
pub async fn serve_ws(ln: TcpListener, node: NodeShared, o: WsServeOptions) {
    let o = Arc::new(o);
    with_sweep(&node.gate, COUNTER_SWEEP, async {
        loop {
            let Ok((stream, addr)) = ln.accept().await else {
                tokio::time::sleep(Duration::from_millis(10)).await;
                continue;
            };
            crate::transport::tune_tcp(&stream);
            serve_ws_conn(&node, stream, addr, o.clone());
        }
    })
    .await
}

fn serve_ws_conn(node: &NodeShared, stream: TcpStream, addr: SocketAddr, o: Arc<WsServeOptions>) {
    let timeout = node.accept_timeout();
    // the upgrade counts into the time of the handshake (WS10)
    let deadline = tokio::time::Instant::now() + timeout;
    let proxied = o.trusted_proxies.iter().any(|p| in_prefix(addr.ip(), *p));
    // behind a proxy the client is known only from the head (WSB7)
    let mut a = None;
    if !proxied {
        match admit_or_close(node, Some(addr)) {
            Some(x) => a = Some(x),
            None => return,
        }
    }
    let node = node.clone();
    let gone = a.as_ref().map(|a| a.gone.clone());
    let serve = async move {
        let free = |node: &NodeShared, a: Option<crate::limits::Admission>| {
            if let Some(a) = a {
                release(node, &a);
            }
        };
        let sock = socket_handle(&stream);
        let mut stream: Io = match &o.tls {
            None => Box::new(stream),
            Some(t) => match tokio::time::timeout_at(deadline, t.0.accept(stream)).await {
                Ok(Ok(s)) => Box::new(s),
                _ => return free(&node, a),
            },
        };
        let head = match tokio::time::timeout_at(deadline, read_ws_head(&mut stream)).await {
            Ok(Ok(h)) => h,
            Ok(Err(HeadError::Bad)) => {
                free(&node, a);
                return refuse(stream, 400).await;
            }
            _ => return free(&node, a),
        };
        let key = match check_ws_upgrade(&head, o.path.as_deref(), &o.origins) {
            Ok(k) => k,
            Err(status) => {
                free(&node, a);
                return refuse(stream, status).await;
            }
        };
        let mut remote = addr;
        if proxied {
            if let Some(ip) = ws_forwarded_for(&head) {
                remote = SocketAddr::new(ip, 0); // port unknown (node.nat.observed: null)
            }
            match admit_or_close(&node, Some(remote)) {
                Some(x) => a = Some(x),
                None => return,
            }
        }
        let answer = format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
            ws_accept_key(&key)
        );
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        let wrote = tokio::time::timeout(left, async {
            stream.write_all(answer.as_bytes()).await?;
            stream.flush().await
        })
        .await;
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        if !matches!(wrote, Ok(Ok(()))) || left.is_zero() {
            return free(&node, a);
        }
        let bs = ws_stream_io(stream, sock, true, Vec::new(), o.timers);
        serve_admitted(
            &node,
            a.expect("admitted"),
            bs,
            Some(remote),
            Some(left),
            invite_key(Some(remote)),
        );
    };
    tokio::spawn(async move {
        match gone {
            Some(gone) => tokio::select! {
                // it had to make room for another handshake: its stream is dropped
                () = gone.notified() => {}
                () = serve => {}
            },
            None => serve.await,
        }
    });
}

/// Settings for dialing WebSocket.
#[derive(Clone, Debug, Default)]
pub struct WsDialOptions {
    /// Trusted roots for `/tls/ws` instead of the certificate store of the system (tests);
    /// the check stays on.
    pub roots: Option<Vec<CertificateDer<'static>>>,
    /// Shorter ping and dead times (tests).
    pub timers: WsTimers,
    /// `proxy` as in node.json (3.1); `None` = from the environment.
    pub proxy: crate::proxy::ProxySetting,
}

/// TLS settings of the client: ALPN `http/1.1`, the store of the system (WS16) or `roots`.
fn client_tls(
    roots: &Option<Vec<CertificateDer<'static>>>,
) -> Result<Arc<rustls::ClientConfig>, TransportError> {
    let build = |roots: &Option<Vec<CertificateDer<'static>>>| -> Result<rustls::ClientConfig, rustls::Error> {
        let b = rustls::ClientConfig::builder_with_provider(provider())
            .with_safe_default_protocol_versions()?;
        let mut cfg = match roots {
            Some(list) => {
                let mut store = rustls::RootCertStore::empty();
                for c in list {
                    store.add(c.clone())?;
                }
                b.with_root_certificates(store).with_no_client_auth()
            }
            None => b
                .dangerous()
                .with_custom_certificate_verifier(Arc::new(
                    rustls_platform_verifier::Verifier::new(provider())?,
                ))
                .with_no_client_auth(),
        };
        cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(cfg)
    };
    if roots.is_some() {
        return build(roots)
            .map(Arc::new)
            .map_err(|_| TransportError::Handshake);
    }
    static SYSTEM: OnceLock<Option<Arc<rustls::ClientConfig>>> = OnceLock::new();
    SYSTEM
        .get_or_init(|| build(&None).ok().map(Arc::new))
        .clone()
        .ok_or(TransportError::Handshake)
}

/// Opens a WebSocket connection to `t` (SPEC 3.1): TCP, TLS for `/tls/ws` (name from the
/// address, ALPN `http/1.1`), the upgrade, then a byte stream like TCP for the handshake. For
/// `connect_hello_with`, whose 10 s include TLS and the upgrade.
pub async fn dial_ws(
    t: &WsTarget,
    o: &WsDialOptions,
) -> Result<(BoxStream, Option<SocketAddr>), TransportError> {
    // directly or through an HTTP proxy (3.1): TLS and the upgrade then run in the tunnel
    let (tcp, remote) =
        crate::proxy::dial_tcp_via(&o.proxy, &t.host, t.port, t.family, !t.tls).await?;
    let sock = socket_handle(&tcp);
    let mut s: Io = if t.tls {
        let name = ServerName::try_from(t.host.clone()).map_err(|_| TransportError::Handshake)?;
        let c = tokio_rustls::TlsConnector::from(client_tls(&o.roots)?);
        Box::new(
            c.connect(name, tcp)
                .await
                .map_err(|_| TransportError::Handshake)?,
        )
    } else {
        Box::new(tcp)
    };
    let mut k = [0u8; 16];
    getrandom::fill(&mut k).expect("randomness");
    let key = base64_encode(&k);
    let host = if t.host.contains(':') {
        format!("[{}]:{}", t.host, t.port)
    } else {
        format!("{}:{}", t.host, t.port)
    };
    let req = format!(
        "GET {} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n",
        t.path
    );
    async {
        s.write_all(req.as_bytes()).await?;
        s.flush().await
    }
    .await
    .map_err(|_| TransportError::Handshake)?;
    let h = read_ws_head(&mut s)
        .await
        .map_err(|_| TransportError::Handshake)?;
    let ok = h.line.starts_with("HTTP/1.1 101 ")
        && h.one("upgrade")
            .is_ok_and(|u| u.is_some_and(|u| u.eq_ignore_ascii_case("websocket")))
        && h.tokens("connection").iter().any(|t| t == "upgrade")
        && h.one("sec-websocket-accept") == Ok(Some(ws_accept_key(&key).as_str()))
        && !h.headers.contains_key("sec-websocket-extensions")
        && !h.headers.contains_key("sec-websocket-protocol");
    if !ok {
        return Err(TransportError::Handshake);
    }
    Ok((ws_stream_io(s, sock, false, h.rest, o.timers), remote))
}
