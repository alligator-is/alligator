//! Multiaddr (SPEC 2): binär eine Folge von (varint Code, Wert), im Text `/name/wert/…`.
//! Nur die Teilmenge aus Phase 4 und die Relay-Adresse (SPEC 10); ohne fremdes Paket.

use crate::hello::Hello;
use crate::identity::{PeerId, parse_peer_id, parse_peer_id_text, peer_id_text};
use crate::local::connect_hello_local;
use crate::noise::HandshakeConfig;
use crate::transport::{SecureConn, TransportError, connect_hello};
use std::future::Future;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::pin::Pin;
use std::task::Poll;
use std::time::Duration;

pub const MA_IP4: u64 = 0x04;
pub const MA_TCP: u64 = 0x06;
pub const MA_IP6: u64 = 0x29;
pub const MA_DNS: u64 = 0x35;
pub const MA_DNS4: u64 = 0x36;
pub const MA_DNS6: u64 = 0x37;
pub const MA_UNIX: u64 = 0x0190;
pub const MA_ALG_RELAY: u64 = 0x30_0003;

/// Größte erlaubte binäre Multiaddr in Byte.
pub const MAX_MULTIADDR_LEN: usize = 512;
const MAX_DNS_LEN: usize = 253;
/// Versatz zwischen zwei Verbindungsversuchen (Happy Eyeballs, SPEC 2).
pub const HAPPY_EYEBALLS_DELAY: Duration = Duration::from_millis(250);

/// Ungültige oder nicht wählbare Multiaddr.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MultiaddrError(pub String);

impl std::fmt::Display for MultiaddrError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "ungültige Multiaddr: {}", self.0)
    }
}

impl std::error::Error for MultiaddrError {}

fn err<T>(m: impl Into<String>) -> Result<T, MultiaddrError> {
    Err(MultiaddrError(m.into()))
}

/// (Code, Name, feste Länge; `None` = mit Längenpräfix)
const PROTOS: &[(u64, &str, Option<usize>)] = &[
    (MA_IP4, "ip4", Some(4)),
    (MA_TCP, "tcp", Some(2)),
    (MA_IP6, "ip6", Some(16)),
    (MA_DNS, "dns", None),
    (MA_DNS4, "dns4", None),
    (MA_DNS6, "dns6", None),
    (MA_UNIX, "unix", None),
    (MA_ALG_RELAY, "alg-relay", None),
];

fn by_code(c: u64) -> Option<(u64, &'static str, Option<usize>)> {
    PROTOS.iter().copied().find(|p| p.0 == c)
}

fn by_name(n: &str) -> Option<(u64, &'static str, Option<usize>)> {
    PROTOS.iter().copied().find(|p| p.1 == n)
}

/// Ein Teil einer Multiaddr: Code und roher Wert.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaComponent<'a> {
    pub code: u64,
    pub value: &'a [u8],
}

fn read_uvarint(b: &[u8]) -> Result<(u64, usize), MultiaddrError> {
    let mut v: u64 = 0;
    for (i, &x) in b.iter().enumerate().take(9) {
        v |= u64::from(x & 0x7f) << (7 * i);
        if x & 0x80 == 0 {
            if i > 0 && x == 0 {
                return err("varint nicht minimal");
            }
            return Ok((v, i + 1));
        }
    }
    err("varint abgeschnitten")
}

fn put_uvarint(out: &mut Vec<u8>, mut n: u64) {
    while n >= 0x80 {
        out.push((n as u8) | 0x80);
        n >>= 7;
    }
    out.push(n as u8);
}

/// Zerlegt und prüft eine binäre Multiaddr.
pub fn multiaddr_components(b: &[u8]) -> Result<Vec<MaComponent<'_>>, MultiaddrError> {
    if b.is_empty() {
        return err("leer");
    }
    if b.len() > MAX_MULTIADDR_LEN {
        return err(format!("länger als {MAX_MULTIADDR_LEN} Byte"));
    }
    let mut out: Vec<MaComponent<'_>> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let (code, n) = read_uvarint(&b[i..])?;
        i += n;
        let Some((_, name, size)) = by_code(code) else {
            return err(format!("unbekannter Code 0x{code:x}"));
        };
        let size = match size {
            Some(s) => s,
            None => {
                let (l, m) = read_uvarint(&b[i..])?;
                i += m;
                usize::try_from(l).unwrap_or(usize::MAX)
            }
        };
        if size > b.len() - i {
            return err(format!("{name}: Wert abgeschnitten"));
        }
        let value = &b[i..i + size];
        i += size;
        check_value(code, name, value)?;
        if out.last().is_some_and(|c| c.code == MA_UNIX) {
            return err("unix muss am Ende stehen");
        }
        out.push(MaComponent { code, value });
    }
    Ok(out)
}

fn check_value(code: u64, name: &str, v: &[u8]) -> Result<(), MultiaddrError> {
    match code {
        MA_DNS | MA_DNS4 | MA_DNS6 => {
            if !is_dns_name(v) {
                return err(format!(
                    "{name}: kein DNS-Name (Labels aus Buchstaben, Ziffern und -, höchstens {MAX_DNS_LEN} Zeichen)"
                ));
            }
        }
        MA_UNIX => match std::str::from_utf8(v) {
            Ok(s) if s.len() >= 2 && s.starts_with('/') && !s.contains('\0') => {}
            _ => return err("unix: Pfad ungültig"),
        },
        MA_ALG_RELAY => {
            if let Err(e) = parse_peer_id(v) {
                return err(format!("alg-relay: {e:?}"));
            }
        }
        _ => {}
    }
    Ok(())
}

/// 1 bis 253 Zeichen, Labels mit 1 bis 63 Zeichen aus Buchstaben, Ziffern und `-`, nicht
/// am Anfang oder Ende eines Labels (LDH, RFC 1123).
fn is_dns_name(v: &[u8]) -> bool {
    !v.is_empty()
        && v.len() <= MAX_DNS_LEN
        && v.split(|&c| c == b'.').all(|l| {
            (1..=63).contains(&l.len())
                && l.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'-')
                && l[0] != b'-'
                && l[l.len() - 1] != b'-'
        })
}

/// Kanonische Textform einer binären Multiaddr.
pub fn multiaddr_text(b: &[u8]) -> Result<String, MultiaddrError> {
    let mut s = String::new();
    for c in multiaddr_components(b)? {
        let (_, name, _) = by_code(c.code).expect("geprüft");
        s.push('/');
        s.push_str(name);
        match c.code {
            MA_IP4 => {
                let a: [u8; 4] = c.value.try_into().expect("geprüft");
                s.push_str(&format!("/{}", Ipv4Addr::from(a)));
            }
            MA_IP6 => {
                let a: [u8; 16] = c.value.try_into().expect("geprüft");
                s.push_str(&format!("/{}", Ipv6Addr::from(a)));
            }
            MA_TCP => s.push_str(&format!(
                "/{}",
                u16::from_be_bytes([c.value[0], c.value[1]])
            )),
            MA_UNIX => s.push_str(std::str::from_utf8(c.value).expect("geprüft")),
            MA_ALG_RELAY => {
                s.push('/');
                s.push_str(&peer_id_text(&PeerId(c.value.to_vec())));
            }
            _ => {
                s.push('/');
                s.push_str(std::str::from_utf8(c.value).expect("geprüft"));
            }
        }
    }
    Ok(s)
}

/// Liest die Textform und gibt die binäre Form.
pub fn parse_multiaddr(s: &str) -> Result<Vec<u8>, MultiaddrError> {
    let Some(rest) = s.strip_prefix('/') else {
        return err("muss mit / beginnen");
    };
    let parts: Vec<&str> = rest.split('/').collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < parts.len() {
        let Some((code, name, size)) = by_name(parts[i]) else {
            return err(format!("unbekanntes Protokoll {:?}", parts[i]));
        };
        let v = if code == MA_UNIX {
            let v = format!("/{}", parts[i + 1..].join("/")).into_bytes();
            i = parts.len();
            v
        } else {
            if i + 1 >= parts.len() {
                return err(format!("{name}: Wert fehlt"));
            }
            i += 2;
            text_value(code, name, parts[i - 1])?
        };
        put_uvarint(&mut out, code);
        if size.is_none() {
            put_uvarint(&mut out, v.len() as u64);
        }
        out.extend_from_slice(&v);
    }
    multiaddr_components(&out)?;
    Ok(out)
}

/// Dezimalzahl ohne Vorzeichen und ohne führende Nullen.
fn decimal(s: &str, max: u32) -> Option<u32> {
    let ok = !s.is_empty()
        && s.len() <= 5
        && s.bytes().all(|c| c.is_ascii_digit())
        && (s.len() == 1 || !s.starts_with('0'));
    let n: u32 = if ok { s.parse().ok()? } else { return None };
    (n <= max).then_some(n)
}

fn text_value(code: u64, name: &str, s: &str) -> Result<Vec<u8>, MultiaddrError> {
    match code {
        MA_IP4 => {
            let f: Vec<&str> = s.split('.').collect();
            let v: Option<Vec<u8>> = (f.len() == 4)
                .then(|| f.iter().map(|x| decimal(x, 255).map(|n| n as u8)).collect())
                .flatten();
            v.map_or_else(|| err(format!("ip4: {s:?}")), Ok)
        }
        MA_IP6 => {
            // IPv4 in den letzten 32 Bit nur ohne führende Nullen (wie ip4)
            if let Some(i) = s.rfind(':')
                && s[i + 1..].contains('.')
                && decimal_ip4(&s[i + 1..]).is_none()
            {
                return err(format!("ip6: {s:?}"));
            }
            match s.parse::<Ipv6Addr>() {
                Ok(a) => Ok(a.octets().to_vec()),
                Err(_) => err(format!("ip6: {s:?}")),
            }
        }
        MA_TCP => match decimal(s, 65535) {
            Some(p) => Ok((p as u16).to_be_bytes().to_vec()),
            None => err(format!("tcp: Port {s:?}")),
        },
        MA_ALG_RELAY => match parse_peer_id_text(s) {
            Ok(p) => Ok(p.0),
            Err(e) => err(format!("alg-relay: {e:?}")),
        },
        _ => {
            let _ = name;
            Ok(s.as_bytes().to_vec())
        }
    }
}

fn decimal_ip4(s: &str) -> Option<()> {
    let f: Vec<&str> = s.split('.').collect();
    (f.len() == 4 && f.iter().all(|x| decimal(x, 255).is_some())).then_some(())
}

/// Wie eine Multiaddr gewählt wird.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DialTarget {
    /// TCP; `family` 4 oder 6 schränkt die Namensauflösung ein (dns4, dns6).
    Tcp {
        host: String,
        port: u16,
        family: Option<u8>,
    },
    /// Lokaler Transport (Unix-Socket bzw. Named Pipe).
    Local { path: String },
}

/// Wählbar sind in Phase 4 nur `<ip4|ip6|dns|dns4|dns6>/tcp` und `unix`
/// (`/unix/\\.\pipe\…` ist eine Named Pipe unter Windows).
pub fn dial_target(b: &[u8]) -> Result<DialTarget, MultiaddrError> {
    let cs = multiaddr_components(b)?;
    if cs.len() == 1 && cs[0].code == MA_UNIX {
        let p = std::str::from_utf8(cs[0].value).expect("geprüft");
        let p = if p.starts_with("/\\\\") { &p[1..] } else { p };
        return Ok(DialTarget::Local { path: p.into() });
    }
    if cs.len() != 2 || cs[1].code != MA_TCP {
        return err("nicht wählbar");
    }
    let port = u16::from_be_bytes([cs[1].value[0], cs[1].value[1]]);
    let text = |v: &[u8]| std::str::from_utf8(v).expect("geprüft").to_string();
    let (host, family) = match cs[0].code {
        MA_IP4 => (
            Ipv4Addr::from(<[u8; 4]>::try_from(cs[0].value).expect("geprüft")).to_string(),
            None,
        ),
        MA_IP6 => (
            Ipv6Addr::from(<[u8; 16]>::try_from(cs[0].value).expect("geprüft")).to_string(),
            None,
        ),
        MA_DNS => (text(cs[0].value), None),
        MA_DNS4 => (text(cs[0].value), Some(4)),
        MA_DNS6 => (text(cs[0].value), Some(6)),
        _ => return err("nicht wählbar"),
    };
    Ok(DialTarget::Tcp { host, port, family })
}

/// Fehler beim Verbinden über eine Adressliste.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DialError {
    Multiaddr(MultiaddrError),
    Transport(TransportError),
}

async fn dial_one(
    t: &DialTarget,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
) -> Result<SecureConn, TransportError> {
    match t {
        DialTarget::Local { path } => connect_hello_local(path, cfg, local).await,
        DialTarget::Tcp {
            host,
            port,
            family: None,
        } => connect_hello((host.as_str(), *port), cfg, local).await,
        DialTarget::Tcp {
            host,
            port,
            family: Some(f),
        } => {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), *port))
                .await
                .map_err(|_| TransportError::Handshake)?
                .filter(|a| a.is_ipv4() == (*f == 4))
                .collect();
            if addrs.is_empty() {
                return Err(TransportError::Handshake);
            }
            connect_hello(addrs.as_slice(), cfg, local).await
        }
    }
}

type Attempt<'a> = Pin<Box<dyn Future<Output = Result<SecureConn, TransportError>> + 'a>>;

/// Verbindet sich mit `cfg.remote` über eine Liste von Multiaddrs (Happy Eyeballs): Versuch
/// i beginnt 250 ms nach Versuch i−1 oder sofort, wenn alle laufenden gescheitert sind. Der
/// erste vollständige Handshake gewinnt; die übrigen Versuche werden verworfen. Nicht
/// wählbare Adressen werden übersprungen.
pub async fn connect_addrs(
    addrs: &[Vec<u8>],
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
) -> Result<SecureConn, DialError> {
    connect_addrs_with_delay(addrs, cfg, local, HAPPY_EYEBALLS_DELAY).await
}

/// `connect_addrs` mit eigenem Versatz (für Tests).
pub async fn connect_addrs_with_delay(
    addrs: &[Vec<u8>],
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
    delay: Duration,
) -> Result<SecureConn, DialError> {
    let mut first_err = None;
    let mut targets = Vec::new();
    for a in addrs {
        match dial_target(a) {
            Ok(t) => targets.push(t),
            Err(e) => {
                first_err.get_or_insert(e);
            }
        }
    }
    if targets.is_empty() {
        return Err(DialError::Multiaddr(
            first_err.unwrap_or_else(|| MultiaddrError("keine Adresse".into())),
        ));
    }
    let targets = &targets;
    let mut running: Vec<Attempt<'_>> = Vec::new();
    let mut next = 0;
    let mut last_err = TransportError::Handshake;
    let mut sleep = Box::pin(tokio::time::sleep(Duration::ZERO));
    std::future::poll_fn(|cx| {
        loop {
            // neuen Versuch beginnen: am Anfang, nach dem Versatz oder wenn keiner mehr läuft
            while next < targets.len() && (running.is_empty() || sleep.as_mut().poll(cx).is_ready())
            {
                running.push(Box::pin(dial_one(&targets[next], cfg, local)));
                next += 1;
                sleep.as_mut().reset(tokio::time::Instant::now() + delay);
            }
            let mut i = 0;
            while i < running.len() {
                match running[i].as_mut().poll(cx) {
                    Poll::Ready(Ok(sc)) => return Poll::Ready(Ok(sc)),
                    Poll::Ready(Err(e)) => {
                        last_err = e;
                        drop(running.swap_remove(i));
                    }
                    Poll::Pending => i += 1,
                }
            }
            if !running.is_empty() {
                return Poll::Pending;
            }
            if next >= targets.len() {
                return Poll::Ready(Err(DialError::Transport(last_err)));
            }
        }
    })
    .await
}
