//! Transport über TCP oder den lokalen Transport (SPEC 3, 5, 9.2, 11.1): 2-Byte-Längenpräfix
//! vor jeder Noise-Nachricht, Handshake mit Zeitgrenze, stilles Scheitern, MAC-Fehler
//! schließen die Verbindung.

use crate::hello::{
    Hello, SUPPORTED_METADATA_LEVEL, applied_level, check_hello_i, decode_hello, encode_hello,
    metadata_level, with_metadata_level,
};
use crate::identity::{PeerId, Profile, create_identity, peer_id_profile};
use crate::noise::{
    HandshakeConfig, Transport, create_initiator, create_responder, decrypt, encrypt,
    finish_handshake, read_handshake, write_handshake,
};
use crate::pq::{
    PqError, PqResponse, kem_random, pq_finish_initiator, pq_hello_i, pq_hello_r, rekey,
};
use std::future::Future;
use std::net::SocketAddr;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpStream, ToSocketAddrs};

pub const MAX_NOISE_MESSAGE: usize = 65535;
/// Größter Klartext einer Transport-Nachricht (SPEC 5).
pub const MAX_PLAINTEXT: usize = MAX_NOISE_MESSAGE - 16;
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
pub const MAX_FAILURE_DELAY: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransportError {
    /// Handshake gescheitert; die Gründe werden nicht unterschieden (SPEC 4).
    Handshake,
    /// Verbindungsfehler nach SPEC 5.1; die Verbindung ist geschlossen.
    Connection,
    /// Die Gegenseite hat die Verbindung geschlossen.
    Closed,
    MessageTooLarge,
    /// Profil pq: Der statische Schlüssel des Responders wurde abgerufen und gespeichert;
    /// die Verbindung ist geschlossen, ein neuer Aufbau gelingt (SPEC 4.1).
    StaticKeyFetched,
    /// Profil pq: Der Responder kennt den statischen Schlüssel des Initiators nicht; neu
    /// aufbauen und static-ek-i mitsenden.
    StaticKeyWanted,
}

impl std::fmt::Display for TransportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for TransportError {}

/// Byte-Strom einer Verbindung: TCP, Named Pipe oder Unix-Socket.
pub trait IoStream: AsyncRead + AsyncWrite + Unpin + Send + Sync + 'static {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send + Sync + 'static> IoStream for T {}

/// Ein beliebiger Byte-Strom.
pub type BoxStream = Box<dyn IoStream>;

/// Eine Verbindung nach dem Handshake.
pub struct SecureConn {
    pub stream: BoxStream,
    /// Adresse der Gegenseite; `None` beim lokalen Transport (11.1).
    pub remote_addr: Option<SocketAddr>,
    pub transport: Transport,
    /// Statischer X25519-Schlüssel der Gegenseite.
    pub remote_static: Vec<u8>,
    /// Wahr auf der Seite, die die Verbindung aufgebaut hat.
    pub initiator: bool,
    /// Der Responder hat eine gültige Transport-Nachricht des Initiators erhalten (B7).
    pub live: bool,
    /// HELLO der Gegenseite und angewandte Metadaten-Stufe (nur nach `connect_hello`/`accept_hello`).
    pub remote_hello: Option<Hello>,
    /// Peer-ID der Gegenseite (nach `connect_hello`/`accept_hello`).
    pub remote_peer_id: Option<PeerId>,
    pub level: u8,
}

/// Darf diese Seite eigene CALLs und NOTIFYs senden? Der Responder erst nach der ersten
/// gültigen Transport-Nachricht des Initiators, weil Nachricht 1 ein Replay sein kann (SPEC 4, B7).
pub fn may_initiate(conn: &SecureConn) -> bool {
    conn.initiator || conn.live
}

/// Seite des Responders.
pub struct AcceptOptions {
    pub timeout: Duration,
    /// Längste Wartezeit vor dem stillen Schließen; `Duration::ZERO` = keine.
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

/// Schreibt eine Noise-Nachricht mit 2-Byte-Länge (big endian).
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
    w.write_all(&b).await.map_err(|_| TransportError::Closed)
}

/// Liest eine Noise-Nachricht mit 2-Byte-Länge. Länge 0 ist ein Verbindungsfehler.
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

/// Baut eine Verbindung als Initiator auf und liefert HELLO_R der Gegenseite.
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
    let stream = TcpStream::connect(addr)
        .await
        .map_err(|_| TransportError::Handshake)?;
    stream.set_nodelay(true).ok();
    let remote = stream.peer_addr().ok();
    Ok((Box::new(stream), remote))
}

/// Handshake als Initiator auf einer bestehenden Verbindung.
pub async fn initiate(
    stream: TcpStream,
    cfg: &HandshakeConfig<'_>,
    hello: &[u8],
) -> Result<(SecureConn, Vec<u8>), TransportError> {
    stream.set_nodelay(true).ok();
    let remote = stream.peer_addr().ok();
    initiate_stream(Box::new(stream), remote, cfg, hello).await
}

/// Handshake als Initiator auf einem beliebigen Byte-Strom (z. B. Named Pipe).
pub async fn initiate_stream(
    mut stream: BoxStream,
    remote_addr: Option<SocketAddr>,
    cfg: &HandshakeConfig<'_>,
    hello: &[u8],
) -> Result<(SecureConn, Vec<u8>), TransportError> {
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
    let remote_static = hs
        .get_remote_static()
        .map(<[u8]>::to_vec)
        .unwrap_or_default();
    let transport = finish_handshake(hs).map_err(hs_err)?;
    Ok((
        SecureConn {
            stream,
            remote_addr,
            transport,
            remote_static,
            initiator: true,
            live: true,
            remote_hello: None,
            remote_peer_id: None,
            level: 0,
        },
        hello_r,
    ))
}

/// Handshake als Responder. `respond` prüft HELLO_I und den statischen Schlüssel des
/// Initiators und liefert HELLO_R; `Err` lässt den Handshake still scheitern. Scheitert er,
/// wird die Verbindung nach zufälliger Wartezeit ohne Antwort geschlossen (SPEC 4).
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

/// `accept` auf einem beliebigen Byte-Strom (z. B. Named Pipe).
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
    let r = tokio::time::timeout(opts.timeout, respond_handshake(&mut stream, cfg, respond)).await;
    match r {
        Ok(Ok((transport, remote_static))) => Ok(SecureConn {
            stream,
            remote_addr,
            transport,
            remote_static,
            initiator: false,
            live: false,
            remote_hello: None,
            remote_peer_id: None,
            level: 0,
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
) -> Result<(Transport, Vec<u8>), TransportError>
where
    F: FnOnce(&[u8], &[u8]) -> Result<Vec<u8>, ()>,
{
    let e = |_| TransportError::Handshake;
    let mut hs = create_responder(cfg).map_err(e)?;
    let m1 = read_frame(stream).await?;
    let hello_i = read_handshake(&mut hs, &m1).map_err(e)?;
    let rs = hs
        .get_remote_static()
        .ok_or(TransportError::Handshake)?
        .to_vec();
    let hello_r = respond(&hello_i, &rs).map_err(|_| TransportError::Handshake)?;
    let m2 = write_handshake(&mut hs, &hello_r).map_err(e)?;
    write_frame(stream, &m2).await?;
    Ok((finish_handshake(hs).map_err(e)?, rs))
}

async fn fail_silently(mut stream: BoxStream, max: Duration) {
    if !max.is_zero() {
        let r = getrandom::u64().unwrap_or(0);
        let nanos = r % (max.as_nanos() as u64).max(1);
        tokio::time::sleep(Duration::from_nanos(nanos)).await;
    }
    stream.shutdown().await.ok();
}

/// Verschlüsselt einen Klartext (höchstens 65519 Byte) und sendet ihn.
pub async fn send(conn: &mut SecureConn, plaintext: &[u8]) -> Result<(), TransportError> {
    if plaintext.len() > MAX_PLAINTEXT {
        return Err(TransportError::MessageTooLarge);
    }
    let ct = encrypt(&mut conn.transport, plaintext).map_err(|_| TransportError::Connection)?;
    write_frame(&mut conn.stream, &ct).await
}

/// Nächste Nachricht. MAC-Fehler und ungültige Längen schließen die Verbindung (SPEC 5.1).
pub async fn recv(conn: &mut SecureConn) -> Result<Vec<u8>, TransportError> {
    let r = match read_frame(&mut conn.stream).await {
        Ok(ct) => decrypt(&mut conn.transport, &ct).map_err(|_| TransportError::Connection),
        Err(e) => Err(e),
    };
    match r {
        Ok(_) => conn.live = true,
        Err(TransportError::Connection) => {
            conn.stream.shutdown().await.ok();
        }
        Err(_) => {}
    }
    r
}

/// Baut eine Verbindung als Initiator auf und tauscht HELLOs aus; die Peer-ID wird aus dem
/// Seed gesetzt. Ein ungültiges HELLO_R oder eine zu niedrige Stufe ist ein
/// Verbindungsfehler. Im Profil pq wird neu aufgebaut, wenn erst ein statischer Schlüssel
/// ausgetauscht werden muss (SPEC 4.1), höchstens zweimal.
pub async fn connect_hello<A: ToSocketAddrs + Clone>(
    addr: A,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
) -> Result<SecureConn, TransportError> {
    connect_hello_with(|| dial_tcp(addr.clone()), cfg, local).await
}

/// `connect_hello` mit eigener Verbindung: `dial` liefert für jeden Versuch einen neuen
/// Byte-Strom (z. B. den lokalen Transport, 11.1).
pub async fn connect_hello_with<D, F>(
    dial: D,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
) -> Result<SecureConn, TransportError>
where
    D: Fn() -> F,
    F: Future<Output = Result<(BoxStream, Option<SocketAddr>), TransportError>>,
{
    let mut send_own = false;
    let mut attempt = 0;
    loop {
        match connect_hello_once_with(&dial, cfg, local, send_own).await {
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

/// Ein einzelner Aufbau ohne Neuaufbau. Im Profil pq kann er mit
/// [`TransportError::StaticKeyFetched`] oder [`TransportError::StaticKeyWanted`] enden;
/// dann gelingt ein neuer Aufbau (mit `send_own` = static-ek-i mitsenden).
pub async fn connect_hello_once<A: ToSocketAddrs + Clone>(
    addr: A,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
    send_own: bool,
) -> Result<SecureConn, TransportError> {
    connect_hello_once_with(&|| dial_tcp(addr.clone()), cfg, local, send_own).await
}

async fn connect_hello_once_with<D, F>(
    dial: &D,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
    send_own: bool,
) -> Result<SecureConn, TransportError>
where
    D: Fn() -> F,
    F: Future<Output = Result<(BoxStream, Option<SocketAddr>), TransportError>>,
{
    let id = create_identity(cfg.seed, cfg.profile).map_err(|_| TransportError::Handshake)?;
    if metadata_level(local.features).unwrap_or(0) > SUPPORTED_METADATA_LEVEL {
        return Err(TransportError::Handshake); // nicht unterstützte Stufe nicht anbieten
    }
    let mut h = local.clone();
    h.peer_id = Some(id.peer_id.clone());
    let pq = if cfg.profile == Profile::Pq {
        let mut rnd = kem_random(cfg);
        let st = pq_hello_i(cfg, &id, &mut h, &mut rnd, send_own)
            .map_err(|_| TransportError::Handshake)?;
        // Abruf (kem-ct-r = null, 4.1): Die Verbindung trägt keine Frames, token-refs
        // wären umsonst.
        if h.kem_static.is_none() {
            h.token_refs.clear();
        }
        Some(st)
    } else {
        None
    };
    let hello_i = encode_hello(&h, true).map_err(|_| TransportError::Handshake)?;
    let (mut conn, hello_r) = tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        let (stream, remote) = dial().await?;
        initiate_stream(stream, remote, cfg, &hello_i).await
    })
    .await
    .map_err(|_| TransportError::Handshake)??;
    let own = metadata_level(local.features).unwrap_or(0);
    let result = match decode_hello(&hello_r, false, cfg.profile) {
        // Der Responder meldet die angewandte Stufe; sie darf nicht unter der eigenen liegen.
        Ok(remote)
            if (own..=SUPPORTED_METADATA_LEVEL)
                .contains(&metadata_level(remote.features).unwrap_or(0)) =>
        {
            let r = match pq {
                Some(st) => pq_finish_initiator(cfg, &id, st, &remote, &mut conn.transport)
                    .map_err(|e| match e {
                        PqError::StaticKeyFetched => TransportError::StaticKeyFetched,
                        PqError::StaticKeyWanted => TransportError::StaticKeyWanted,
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
            Ok(conn)
        }
        Err(e) => {
            conn.stream.shutdown().await.ok();
            Err(e)
        }
    }
}

/// Handshake als Responder mit HELLO: HELLO_I prüfen (Format, Profil, Peer-ID passt zu `rs`)
/// und HELLO_R mit der angewandten Stufe senden. Jeder Fehler lässt den Handshake still
/// scheitern. `check` kann HELLO_I zusätzlich ablehnen. Im Profil pq wird eine Verbindung,
/// die nur einen statischen Schlüssel austauscht, nach HELLO_R geschlossen.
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

/// `accept_hello` auf einem beliebigen Byte-Strom (z. B. Named Pipe).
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
    let mut got: Option<(Hello, u8)> = None;
    let mut pq: PqResponse = None;
    let profile = cfg.profile;
    let mut conn = accept_stream(stream, remote_addr, cfg, opts, |hello_i, rs| {
        let h = decode_hello(hello_i, true, profile).map_err(|_| ())?;
        if h.peer_id.as_ref().map(peer_id_profile) != Some(profile) {
            return Err(());
        }
        check_hello_i(&h, rs).map_err(|_| ())?;
        check(&h)?;
        let level = applied_level(local.features, h.features);
        if level > SUPPORTED_METADATA_LEVEL {
            return Err(()); // Stufe nicht umgesetzt: Handshake scheitert (SPEC 4)
        }
        let mut r = Hello {
            features: with_metadata_level(local.features, level),
            peer_id: None,
            ..local.clone()
        };
        if profile == Profile::Pq {
            let id = create_identity(cfg.seed, profile).map_err(|_| ())?;
            let mut rnd = kem_random(cfg);
            pq = pq_hello_r(cfg, &id, &h, &mut r, &mut rnd).map_err(|_| ())?;
        }
        got = Some((h, level));
        encode_hello(&r, false).map_err(|_| ())
    })
    .await?;
    if profile == Profile::Pq {
        let Some((ss_e, ss_r, ss_i)) = pq else {
            // Nur Austausch eines statischen Schlüssels: keine Frames, sofort schließen (4.1).
            conn.stream.shutdown().await.ok();
            return Err(TransportError::Handshake);
        };
        rekey(&mut conn.transport, &ss_e, &ss_r, &ss_i);
    }
    if let Some((h, level)) = got {
        conn.remote_peer_id = h.peer_id.clone();
        conn.remote_hello = Some(h);
        conn.level = level;
    }
    Ok(conn)
}
