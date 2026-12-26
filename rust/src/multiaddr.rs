//! Multiaddr (SPEC 2): binary a sequence of (varint code, value), in text `/name/value/…`.
//! Only the subset from Phase 4, the relay address (SPEC 12.3), WebSocket (SPEC 3.1), the start
//! contacts of the own DHT and `/udp/<port>/quic-v1`, which is read but not dialed; without a
//! third-party crate.

use crate::access::token_refs_of;
use crate::authorizer::TokenBundle;
use crate::hello::Hello;
use crate::identity::{PeerId, parse_peer_id, parse_peer_id_text, peer_id_text};
use crate::local::connect_hello_local;
use crate::noise::HandshakeConfig;
use crate::proxy::ProxySetting;
use crate::relay::relay_connect_owned;
use crate::rpc::{RpcConfig, RpcConn, serve_rpc};
use crate::transport::{SecureConn, TransportError, connect_hello};
use std::future::Future;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::pin::Pin;
use std::task::Poll;
use std::time::Duration;

/// Multiaddr code `ip4`: IPv4 address, 4 bytes.
pub const MA_IP4: u64 = 0x04;
/// Multiaddr code `tcp`: TCP port, 2 bytes big endian.
pub const MA_TCP: u64 = 0x06;
/// Multiaddr code `ip6`: IPv6 address without zone, 16 bytes.
pub const MA_IP6: u64 = 0x29;
/// Multiaddr code `dns`: DNS name, resolved to IPv4 and IPv6.
pub const MA_DNS: u64 = 0x35;
/// Multiaddr code `dns4`: DNS name, resolved to IPv4 only.
pub const MA_DNS4: u64 = 0x36;
/// Multiaddr code `dns6`: DNS name, resolved to IPv6 only.
pub const MA_DNS6: u64 = 0x37;
/// Multiaddr code `unix`: path of the local transport (11.1); only as the last part.
pub const MA_UNIX: u64 = 0x0190;
/// Multiaddr code `alg-relay`: peer ID of the relay whose address comes before it (12.3);
/// from the private-use range of the multicodec table.
pub const MA_ALG_RELAY: u64 = 0x30_0003;
/// Multiaddr code `tls`: no value; only directly before `ws`.
pub const MA_TLS: u64 = 0x01c0;
/// Multiaddr code `ws`: WebSocket (3.1), no value; only directly after `tcp` or `tls`.
pub const MA_WS: u64 = 0x01dd;
/// Multiaddr code `http-path`: path of the WebSocket URL; only directly after `ws`.
pub const MA_HTTP_PATH: u64 = 0x01e1;
/// Multiaddr code `udp`: UDP port, 2 bytes big endian; for start contacts of the DHT and before
/// `quic-v1`.
pub const MA_UDP: u64 = 0x0111;
/// Multiaddr code `alg-dht`: peer ID of the start contact whose address comes before it; only
/// directly after `udp`; from the private-use range.
pub const MA_ALG_DHT: u64 = 0x30_0004;
/// Multiaddr code `quic-v1`: no value; only directly after `udp`. Such an address is valid but not
/// dialed here (SPEC 2).
pub const MA_QUIC_V1: u64 = 0x01cd;

/// Largest allowed binary multiaddr in bytes.
pub const MAX_MULTIADDR_LEN: usize = 512;
const MAX_DNS_LEN: usize = 253;
const MAX_HTTP_PATH_LEN: usize = 256;
/// Offset between two connection attempts (Happy Eyeballs, SPEC 2).
pub const HAPPY_EYEBALLS_DELAY: Duration = Duration::from_millis(250);

/// Invalid or non-dialable multiaddr.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MultiaddrError(pub String);

impl std::fmt::Display for MultiaddrError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "invalid multiaddr: {}", self.0)
    }
}

impl std::error::Error for MultiaddrError {}

fn err<T>(m: impl Into<String>) -> Result<T, MultiaddrError> {
    Err(MultiaddrError(m.into()))
}

/// (code, name, fixed length; `None` = with length prefix)
const PROTOS: &[(u64, &str, Option<usize>)] = &[
    (MA_IP4, "ip4", Some(4)),
    (MA_TCP, "tcp", Some(2)),
    (MA_IP6, "ip6", Some(16)),
    (MA_DNS, "dns", None),
    (MA_DNS4, "dns4", None),
    (MA_DNS6, "dns6", None),
    (MA_UNIX, "unix", None),
    (MA_ALG_RELAY, "alg-relay", None),
    (MA_TLS, "tls", Some(0)),
    (MA_WS, "ws", Some(0)),
    (MA_HTTP_PATH, "http-path", None),
    (MA_UDP, "udp", Some(2)),
    (MA_ALG_DHT, "alg-dht", None),
    (MA_QUIC_V1, "quic-v1", Some(0)),
];

fn by_code(c: u64) -> Option<(u64, &'static str, Option<usize>)> {
    PROTOS.iter().copied().find(|p| p.0 == c)
}

fn by_name(n: &str) -> Option<(u64, &'static str, Option<usize>)> {
    PROTOS.iter().copied().find(|p| p.1 == n)
}

/// One part of a multiaddr: code and raw value.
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
                return err("varint not minimal");
            }
            return Ok((v, i + 1));
        }
    }
    err("varint truncated")
}

fn put_uvarint(out: &mut Vec<u8>, mut n: u64) {
    while n >= 0x80 {
        out.push((n as u8) | 0x80);
        n >>= 7;
    }
    out.push(n as u8);
}

/// Splits and checks a binary multiaddr.
pub fn multiaddr_components(b: &[u8]) -> Result<Vec<MaComponent<'_>>, MultiaddrError> {
    if b.is_empty() {
        return err("empty");
    }
    if b.len() > MAX_MULTIADDR_LEN {
        return err(format!("longer than {MAX_MULTIADDR_LEN} bytes"));
    }
    let mut out: Vec<MaComponent<'_>> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let (code, n) = read_uvarint(&b[i..])?;
        i += n;
        let Some((_, name, size)) = by_code(code) else {
            return err(format!("unknown code 0x{code:x}"));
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
            return err(format!("{name}: value truncated"));
        }
        let value = &b[i..i + size];
        i += size;
        check_value(code, name, value)?;
        if out.last().is_some_and(|c| c.code == MA_UNIX) {
            return err("unix must be last");
        }
        check_order(&out, code, name)?;
        out.push(MaComponent { code, value });
    }
    if out.last().is_some_and(|c| c.code == MA_TLS) {
        return err("tls only directly before ws");
    }
    Ok(out)
}

/// Checks an address under which a peer names itself, in records, tickets and invitations: a
/// multiaddr without `alg-dht` and with `udp` only directly before `quic-v1`; the others only name
/// start contacts of the DHT.
pub fn check_peer_addr(b: &[u8]) -> Result<(), MultiaddrError> {
    let cs = multiaddr_components(b)?;
    let quic = |i: usize| cs.get(i + 1).is_some_and(|c| c.code == MA_QUIC_V1);
    let wrong =
        |(i, c): (usize, &MaComponent<'_>)| c.code == MA_ALG_DHT || (c.code == MA_UDP && !quic(i));
    if cs.iter().enumerate().any(wrong) {
        return err("udp and alg-dht are not addresses of a peer");
    }
    Ok(())
}

/// Whether a multiaddr names `quic-v1`: valid for others (SPEC 2), but this library cannot listen
/// there.
pub(crate) fn is_quic_addr(b: &[u8]) -> bool {
    multiaddr_components(b).is_ok_and(|cs| cs.iter().any(|c| c.code == MA_QUIC_V1))
}

/// `tls` only directly after `tcp` and before `ws`, `ws` only directly after `tcp` or `tls`,
/// `http-path` only directly after `ws`, each at most once; `alg-dht` only directly after `udp`
/// and at the end; `quic-v1` only directly after `udp`, and after it at most one `alg-relay`
/// (SPEC 2).
fn check_order(before: &[MaComponent<'_>], code: u64, name: &str) -> Result<(), MultiaddrError> {
    let prev = before.last().map(|c| c.code);
    if prev == Some(MA_TLS) && code != MA_WS {
        return err("tls only directly before ws");
    }
    if prev == Some(MA_ALG_DHT) {
        return err("alg-dht must be last");
    }
    if matches!(code, MA_TLS | MA_WS | MA_HTTP_PATH) && before.iter().any(|c| c.code == code) {
        return err(format!("{name} twice"));
    }
    let quic = before.iter().any(|c| c.code == MA_QUIC_V1);
    if quic && !(prev == Some(MA_QUIC_V1) && code == MA_ALG_RELAY) {
        return err("after quic-v1 only alg-relay");
    }
    match code {
        MA_TLS if prev != Some(MA_TCP) => err("tls only directly after tcp"),
        MA_WS if prev != Some(MA_TCP) && prev != Some(MA_TLS) => {
            err("ws only directly after tcp or tls")
        }
        MA_HTTP_PATH if prev != Some(MA_WS) => err("http-path only directly after ws"),
        MA_ALG_DHT | MA_QUIC_V1 if prev != Some(MA_UDP) => {
            err(format!("{name} only directly after udp"))
        }
        _ => Ok(()),
    }
}

/// 1 to 256 bytes of `A–Z a–z 0–9 - . _ ~ /`, no `/` at the start or end, no `//`, no
/// segments `.` and `..` (SPEC 2).
fn is_http_path(v: &[u8]) -> bool {
    (1..=MAX_HTTP_PATH_LEN).contains(&v.len())
        && v.iter()
            .all(|c| c.is_ascii_alphanumeric() || b"-._~/".contains(c))
        && v.split(|&c| c == b'/')
            .all(|seg| !seg.is_empty() && seg != b"." && seg != b"..")
}

fn check_value(code: u64, name: &str, v: &[u8]) -> Result<(), MultiaddrError> {
    match code {
        MA_DNS | MA_DNS4 | MA_DNS6 => {
            if !is_dns_name(v) {
                return err(format!(
                    "{name}: not a DNS name (labels of letters, digits and -, at most {MAX_DNS_LEN} characters)"
                ));
            }
        }
        MA_UNIX => match std::str::from_utf8(v) {
            Ok(s) if s.len() >= 2 && s.starts_with('/') && !s.contains('\0') => {}
            _ => return err("unix: invalid path"),
        },
        MA_ALG_RELAY | MA_ALG_DHT => {
            if let Err(e) = parse_peer_id(v) {
                return err(format!("{name}: {e:?}"));
            }
        }
        MA_HTTP_PATH if !is_http_path(v) => return err("http-path: invalid path"),
        _ => {}
    }
    Ok(())
}

/// 1 to 253 characters, labels of 1 to 63 characters from letters, digits and `-`, not
/// at the start or end of a label (LDH, RFC 1123).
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

/// Canonical text form of a binary multiaddr.
pub fn multiaddr_text(b: &[u8]) -> Result<String, MultiaddrError> {
    let mut s = String::new();
    for c in multiaddr_components(b)? {
        let (_, name, _) = by_code(c.code).expect("checked");
        s.push('/');
        s.push_str(name);
        match c.code {
            MA_IP4 => {
                let a: [u8; 4] = c.value.try_into().expect("checked");
                s.push_str(&format!("/{}", Ipv4Addr::from(a)));
            }
            MA_IP6 => {
                let a: [u8; 16] = c.value.try_into().expect("checked");
                s.push_str(&format!("/{}", Ipv6Addr::from(a)));
            }
            MA_TCP | MA_UDP => s.push_str(&format!(
                "/{}",
                u16::from_be_bytes([c.value[0], c.value[1]])
            )),
            MA_UNIX => s.push_str(std::str::from_utf8(c.value).expect("checked")),
            MA_ALG_RELAY | MA_ALG_DHT => {
                s.push('/');
                s.push_str(&peer_id_text(&PeerId(c.value.to_vec())));
            }
            MA_TLS | MA_WS | MA_QUIC_V1 => {} // no value
            MA_HTTP_PATH => {
                s.push('/');
                s.push_str(
                    &std::str::from_utf8(c.value)
                        .expect("checked")
                        .replace('/', "%2F"),
                );
            }
            _ => {
                s.push('/');
                s.push_str(std::str::from_utf8(c.value).expect("checked"));
            }
        }
    }
    Ok(s)
}

/// Reads the text form and returns the binary form.
pub fn parse_multiaddr(s: &str) -> Result<Vec<u8>, MultiaddrError> {
    let Some(rest) = s.strip_prefix('/') else {
        return err("must start with /");
    };
    let parts: Vec<&str> = rest.split('/').collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < parts.len() {
        if parts[i] == "wss" {
            // short form of /tls/ws (SPEC 2)
            put_uvarint(&mut out, MA_TLS);
            put_uvarint(&mut out, MA_WS);
            i += 1;
            continue;
        }
        let Some((code, name, size)) = by_name(parts[i]) else {
            return err(format!("unknown protocol {:?}", parts[i]));
        };
        let v = if size == Some(0) {
            i += 1;
            Vec::new()
        } else if code == MA_UNIX {
            let v = format!("/{}", parts[i + 1..].join("/")).into_bytes();
            i = parts.len();
            v
        } else {
            if i + 1 >= parts.len() {
                return err(format!("{name}: value missing"));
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

/// Decimal number without sign and without leading zeros.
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
            // IPv4 in the last 32 bits only without leading zeros (like ip4)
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
        MA_TCP | MA_UDP => match decimal(s, 65535) {
            Some(p) => Ok((p as u16).to_be_bytes().to_vec()),
            None => err(format!("{name}: port {s:?}")),
        },
        MA_ALG_RELAY | MA_ALG_DHT => match parse_peer_id_text(s) {
            Ok(p) => Ok(p.0),
            Err(e) => err(format!("{name}: {e:?}")),
        },
        MA_HTTP_PATH => {
            // "/" is written as %2F (also %2f); no other escape
            let v = s.replace("%2F", "/").replace("%2f", "/");
            if v.contains('%') {
                return err("http-path: only %2F is allowed as escape");
            }
            Ok(v.into_bytes())
        }
        _ => Ok(s.as_bytes().to_vec()),
    }
}

fn decimal_ip4(s: &str) -> Option<()> {
    let f: Vec<&str> = s.split('.').collect();
    (f.len() == 4 && f.iter().all(|x| decimal(x, 255).is_some())).then_some(())
}

/// A relay address split into the address of the relay and its peer ID (12.3); `None` for
/// any other multiaddr or a relay that is not reached over tcp or WebSocket.
pub fn relay_base(b: &[u8]) -> Option<(Vec<u8>, PeerId)> {
    let cs = multiaddr_components(b).ok()?;
    let (last, rest) = cs.split_last()?;
    if rest.len() < 2 || last.code != MA_ALG_RELAY {
        return None;
    }
    let base: Vec<u8> = rest.iter().flat_map(component_bytes).collect();
    if !matches!(
        dial_target(&base),
        Ok(DialTarget::Tcp { .. } | DialTarget::Ws(_))
    ) {
        return None;
    }
    Some((base, parse_peer_id(last.value).ok()?))
}

/// A WebSocket address (SPEC 3.1): where the TCP connection goes and the URL for the upgrade.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WsTarget {
    /// Name or IP for the TCP connection, `Host` and SNI (IPv6 without brackets).
    pub host: String,
    pub port: u16,
    /// 4 or 6 restricts name resolution (dns4, dns6).
    pub family: Option<u8>,
    /// `/tls/ws` (wss), otherwise `/ws`.
    pub tls: bool,
    /// Starts with "/".
    pub path: String,
    /// `ws://…` or `wss://…`, port always written out.
    pub url: String,
}

/// How a WebSocket address `<ip4|ip6|dns|dns4|dns6>/tcp/<port>/[tls/]ws[/http-path/<p>]` is
/// dialed (SPEC 2, 3.1); an error for any other multiaddr.
pub fn web_socket_target(b: &[u8]) -> Result<WsTarget, MultiaddrError> {
    let cs = multiaddr_components(b)?;
    let code = |i: usize| cs.get(i).map(|c| c.code);
    let mut i = 2;
    let tls = code(i) == Some(MA_TLS);
    if tls {
        i += 1;
    }
    if code(1) != Some(MA_TCP) || code(i) != Some(MA_WS) {
        return err("not a WebSocket address");
    }
    i += 1;
    let mut path = "/".to_string();
    if code(i) == Some(MA_HTTP_PATH) {
        path.push_str(std::str::from_utf8(cs[i].value).expect("checked"));
        i += 1;
    }
    if i != cs.len() {
        return err("not a WebSocket address");
    }
    let base: Vec<u8> = cs[..2].iter().flat_map(component_bytes).collect();
    let Ok(DialTarget::Tcp { host, port, family }) = dial_target(&base) else {
        return err("not a WebSocket address");
    };
    let url_host = if host.contains(':') {
        format!("[{host}]")
    } else {
        host.clone()
    };
    let scheme = if tls { "wss" } else { "ws" };
    let url = format!("{scheme}://{url_host}:{port}{path}");
    Ok(WsTarget {
        host,
        port,
        family,
        tls,
        path,
        url,
    })
}

/// The binary form of one component.
fn component_bytes(c: &MaComponent<'_>) -> Vec<u8> {
    let mut out = Vec::new();
    put_uvarint(&mut out, c.code);
    if by_code(c.code).is_some_and(|p| p.2.is_none()) {
        put_uvarint(&mut out, c.value.len() as u64);
    }
    out.extend_from_slice(c.value);
    out
}

/// Is this a named pipe of this machine: `\\.\pipe\<name>`? Any other path that begins with two
/// slashes leads to another machine, and Windows signs in there with the account of the user.
pub(crate) fn is_pipe_path(p: &str) -> bool {
    const PRE: &str = r"\\.\pipe\";
    p.get(..PRE.len())
        .is_some_and(|x| x.eq_ignore_ascii_case(PRE))
        && p.len() > PRE.len()
        && !p[PRE.len()..].contains(['\\', '/'])
}

/// How a multiaddr is dialed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DialTarget {
    /// TCP; `family` 4 or 6 restricts name resolution (dns4, dns6).
    Tcp {
        host: String,
        port: u16,
        family: Option<u8>,
    },
    /// Local transport (Unix socket or named pipe).
    Local { path: String },
    /// WebSocket (3.1).
    Ws(WsTarget),
    /// Over a relay (12.3): `via` reaches the relay with the peer ID `relay`.
    Relay { via: Box<DialTarget>, relay: PeerId },
}

/// Dialable are `<ip4|ip6|dns|dns4|dns6>/tcp`, WebSocket (`…/tcp/…/[tls/]ws`, 3.1),
/// `unix` (`/unix/\\.\pipe\…` is a named pipe on Windows) and the first two with
/// `/alg-relay/<peer-id>` (12.3).
pub fn dial_target(b: &[u8]) -> Result<DialTarget, MultiaddrError> {
    if let Ok(t) = web_socket_target(b) {
        return Ok(DialTarget::Ws(t));
    }
    let cs = multiaddr_components(b)?;
    if cs.len() >= 3 && cs[cs.len() - 1].code == MA_ALG_RELAY {
        let relay =
            parse_peer_id(cs[cs.len() - 1].value).map_err(|e| MultiaddrError(format!("{e:?}")))?;
        let mut base = Vec::new();
        for c in &cs[..cs.len() - 1] {
            base.extend(component_bytes(c));
        }
        return match dial_target(&base)? {
            t @ (DialTarget::Tcp { .. } | DialTarget::Ws(_)) => Ok(DialTarget::Relay {
                via: Box::new(t),
                relay,
            }),
            _ => err("not dialable"),
        };
    }
    if cs.len() == 1 && cs[0].code == MA_UNIX {
        let p = std::str::from_utf8(cs[0].value).expect("checked");
        let p = if p.starts_with("/\\\\") { &p[1..] } else { p };
        if p.starts_with(['\\', '/']) && p[1..].starts_with(['\\', '/']) && !is_pipe_path(p) {
            return err("not dialable");
        }
        return Ok(DialTarget::Local { path: p.into() });
    }
    if cs.len() != 2 || cs[1].code != MA_TCP {
        return err("not dialable");
    }
    let port = u16::from_be_bytes([cs[1].value[0], cs[1].value[1]]);
    let text = |v: &[u8]| std::str::from_utf8(v).expect("checked").to_string();
    let (host, family) = match cs[0].code {
        MA_IP4 => (
            Ipv4Addr::from(<[u8; 4]>::try_from(cs[0].value).expect("checked")).to_string(),
            None,
        ),
        MA_IP6 => (
            Ipv6Addr::from(<[u8; 16]>::try_from(cs[0].value).expect("checked")).to_string(),
            None,
        ),
        MA_DNS => (text(cs[0].value), None),
        MA_DNS4 => (text(cs[0].value), Some(4)),
        MA_DNS6 => (text(cs[0].value), Some(6)),
        _ => return err("not dialable"),
    };
    Ok(DialTarget::Tcp { host, port, family })
}

/// Error when connecting via an address list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DialError {
    Multiaddr(MultiaddrError),
    Transport(TransportError),
    /// skipped for a limit of the node's own dialing (PLANUNG VM17)
    Limit(&'static str),
}

impl std::fmt::Display for DialError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DialError::Multiaddr(e) => e.fmt(f),
            DialError::Transport(e) => e.fmt(f),
            DialError::Limit(m) => write!(f, "{m}"),
        }
    }
}

impl std::error::Error for DialError {}

async fn dial_one(
    t: &DialTarget,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
    opts: &DialOptions,
    get: Option<(&RelayFn, Vec<u8>)>,
) -> Result<SecureConn, TransportError> {
    let proxy = &opts.proxy;
    let DialTarget::Relay { via, relay } = t else {
        return dial_direct(t, cfg, local, proxy).await;
    };
    if let Some((get, base)) = get {
        // over a connection the node gives (VM6c); it stays when the inner one ends
        let (conn, release) = get(base, relay.clone()).await?;
        return crate::relay::relay_connect_then(&conn, cfg, local, Some(release)).await;
    }
    // to the relay with the own identity and the tokens for it (PLANUNG U7)
    let to_relay = HandshakeConfig {
        remote: Some(relay),
        ..*cfg
    };
    // with `tokens_for` the tokens picked for the relay, their refs even when there are none
    // (8.7, PLANUNG EL26)
    let tokens = match &opts.tokens_for {
        Some(f) => f(relay),
        None => opts.tokens.clone(),
    };
    let hello = Hello {
        features: local.features,
        token_refs: if tokens.is_empty() && opts.tokens_for.is_none() {
            local.token_refs.clone()
        } else {
            token_refs_of(&tokens)
        },
        ..Hello::default()
    };
    let sc = dial_direct(via, &to_relay, &hello, proxy).await?;
    let conn = serve_rpc(
        sc,
        None,
        RpcConfig {
            tokens,
            ..RpcConfig::default()
        },
    );
    relay_connect_owned(conn, cfg, local).await
}

/// A direct address: local transport, WebSocket or TCP; TCP and WebSocket through the
/// HTTP proxy for `proxy` (3.1).
pub async fn dial_direct(
    t: &DialTarget,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
    proxy: &ProxySetting,
) -> Result<SecureConn, TransportError> {
    match t {
        DialTarget::Relay { .. } => Err(TransportError::Handshake),
        DialTarget::Local { path } => connect_hello_local(path, cfg, local).await,
        DialTarget::Ws(t) => {
            let o = crate::websocket::WsDialOptions {
                proxy: proxy.clone(),
                ..Default::default()
            };
            crate::transport::connect_hello_with(|| crate::websocket::dial_ws(t, &o), cfg, local)
                .await
        }
        DialTarget::Tcp { host, port, .. }
            if crate::proxy::proxy_for(proxy, host, *port, false).is_some() =>
        {
            let dial = || async {
                let (s, remote) =
                    crate::proxy::dial_tcp_via(proxy, host, *port, None, false).await?;
                Ok((Box::new(s) as crate::transport::BoxStream, remote))
            };
            crate::transport::connect_hello_with(dial, cfg, local).await
        }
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

/// One attempt for an address, up to the complete handshake.
pub type Attempt<'a> =
    Pin<Box<dyn Future<Output = Result<SecureConn, TransportError>> + Send + 'a>>;

/// One attempt for an address: direct up to the handshake with HELLO, or over a relay (with
/// `opts.relay` over a connection the node gives). Fails for an address that cannot be
/// dialed. Nothing happens until the attempt is polled.
pub fn dial_attempt<'a>(
    a: &[u8],
    cfg: &'a HandshakeConfig<'a>,
    local: &'a Hello,
    opts: &'a DialOptions,
) -> Result<Attempt<'a>, MultiaddrError> {
    let t = dial_target(a)?;
    // with the address of the relay itself, for `opts.relay` (VM6c)
    let get = opts.relay.as_ref().zip(relay_base(a).map(|(b, _)| b));
    Ok(Box::pin(async move {
        dial_one(&t, cfg, local, opts, get).await
    }))
}

/// Settings for `connect_addrs_with`.
#[derive(Clone)]
pub struct DialOptions {
    /// Offset between two attempts (Happy Eyeballs).
    pub delay: Duration,
    /// Tokens presented to a relay (`node.relay.connect`, 12.3); without them the token
    /// refs of the HELLO.
    pub tokens: Vec<TokenBundle>,
    /// The own tokens for the own connection to a relay, by its peer ID; replaces `tokens`
    /// (8.7, PLANUNG EL26).
    pub tokens_for: Option<crate::rpc::TokensFor>,
    /// `proxy` as in node.json (3.1); `None` = from the environment.
    pub proxy: ProxySetting,
    /// Gives a connection to a relay for an address over it (PLANUNG VM6c), e.g. an open one
    /// of the node, and what to run when the inner connection ends or the attempt fails.
    /// Without it every attempt opens its own connection to the relay.
    pub relay: Option<RelayFn>,
}

/// Connection to a relay for dialing over it: `(base address, relay) → (connection, release)`.
pub type RelayFn = std::sync::Arc<
    dyn Fn(
            Vec<u8>,
            PeerId,
        ) -> Pin<
            Box<
                dyn Future<Output = Result<(RpcConn, Box<dyn FnOnce() + Send>), TransportError>>
                    + Send,
            >,
        > + Send
        + Sync,
>;

impl Default for DialOptions {
    fn default() -> Self {
        DialOptions {
            delay: HAPPY_EYEBALLS_DELAY,
            tokens: Vec::new(),
            tokens_for: None,
            proxy: None,
            relay: None,
        }
    }
}

/// Connects to `cfg.remote` via a list of multiaddrs (Happy Eyeballs): attempt
/// i starts 250 ms after attempt i−1, or at once when all running ones have failed. The
/// first complete handshake wins; the remaining attempts are dropped. Non-dialable
/// addresses are skipped; addresses over a relay come after the direct ones (PLANUNG U7).
pub async fn connect_addrs(
    addrs: &[Vec<u8>],
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
) -> Result<SecureConn, DialError> {
    connect_addrs_with(addrs, cfg, local, &DialOptions::default()).await
}

/// `connect_addrs` with its own offset (for tests).
pub async fn connect_addrs_with_delay(
    addrs: &[Vec<u8>],
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
    delay: Duration,
) -> Result<SecureConn, DialError> {
    let opts = DialOptions {
        delay,
        ..DialOptions::default()
    };
    connect_addrs_with(addrs, cfg, local, &opts).await
}

/// `connect_addrs` with settings, e.g. the tokens for relays.
pub async fn connect_addrs_with(
    addrs: &[Vec<u8>],
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
    opts: &DialOptions,
) -> Result<SecureConn, DialError> {
    let delay = opts.delay;
    let mut first_err = None;
    let mut targets: Vec<(bool, Attempt<'_>)> = Vec::new();
    for a in addrs {
        match dial_attempt(a, cfg, local, opts) {
            Ok(t) => targets.push((relay_base(a).is_some(), t)),
            Err(e) => {
                first_err.get_or_insert(e);
            }
        }
    }
    // direct addresses first, then those over relays (stable)
    targets.sort_by_key(|t| t.0);
    if targets.is_empty() {
        return Err(DialError::Multiaddr(
            first_err.unwrap_or_else(|| MultiaddrError("no address".into())),
        ));
    }
    let mut targets = targets.into_iter().map(|t| t.1);
    let mut running: Vec<Attempt<'_>> = Vec::new();
    let mut next = targets.next();
    let mut last_err = TransportError::Handshake;
    let mut sleep = Box::pin(tokio::time::sleep(Duration::ZERO));
    std::future::poll_fn(|cx| {
        loop {
            // start a new attempt: at the beginning, after the offset, or when none is running anymore
            while next.is_some() && (running.is_empty() || sleep.as_mut().poll(cx).is_ready()) {
                running.extend(next.take());
                next = targets.next();
                sleep.as_mut().reset(tokio::time::Instant::now() + delay);
            }
            let mut i = 0;
            while i < running.len() {
                match running[i].as_mut().poll(cx) {
                    Poll::Ready(Ok(sc)) => return Poll::Ready(Ok(sc)),
                    Poll::Ready(Err(e)) => {
                        if crate::guests::tells_more(&last_err, &e) {
                            last_err = e;
                        }
                        drop(running.swap_remove(i));
                    }
                    Poll::Pending => i += 1,
                }
            }
            if !running.is_empty() {
                return Poll::Pending;
            }
            if next.is_none() {
                return Poll::Ready(Err(DialError::Transport(last_err)));
            }
        }
    })
    .await
}

/// Whether a listen address is of no use to others, e.g. in a ticket: it starts with
/// 0.0.0.0 or ::, or has port 0 (tcp or udp; the system picks the port when listening).
pub fn multiaddr_unspecified(ma: &[u8]) -> bool {
    match multiaddr_components(ma) {
        Ok(c) => {
            c.first().is_some_and(|f| {
                (f.code == MA_IP4 || f.code == MA_IP6) && f.value.iter().all(|b| *b == 0)
            }) || c
                .iter()
                .any(|f| (f.code == MA_TCP || f.code == MA_UDP) && f.value.iter().all(|b| *b == 0))
        }
        Err(_) => false,
    }
}
