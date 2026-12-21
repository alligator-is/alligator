//! mDNS im LAN mit verdeckter ID (SPEC 2, PLANUNG 4.6), ohne mDNS-Bibliothek. Gleich wie
//! js/src/mdns.ts und go/mdns.go, geprüft mit vectors/mdns.json.
//!
//! - Netzschlüssel `k_net` und verdeckte ID `bid` (täglich neu) aus Peer-ID und `appKey`.
//! - Wer sucht, fragt per Multicast (224.0.0.251:5353) von einem beliebigen Port nach dem
//!   SRV-Eintrag `<bid>._alligator._tcp.local` für heute und die beiden Nachbartage.
//! - Wer gesucht wird, antwortet per Unicast an den Absender (wie „legacy unicast“,
//!   RFC 6762 6.7): SRV mit dem TCP-Port und A/AAAA für `<bid>.local`, TTL 10 s.

use crate::identity::{PeerId, base32_encode};
use blake2::Blake2sMac;
use blake2::digest::consts::{U16, U32};
use blake2::digest::{KeyInit, Mac};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::UdpSocket;

pub const MDNS_GROUP: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 251);
pub const MDNS_PORT: u16 = 5353;
pub const MDNS_SERVICE: &str = "_alligator._tcp.local";
pub const MDNS_TTL: u32 = 10;
pub const MDNS_MAX_MESSAGE: usize = 9000;
pub const MDNS_MAX_ADDRS: usize = 16;
pub const MDNS_REPLIES_PER_S: u32 = 20;

pub const DNS_TYPE_A: u16 = 1;
pub const DNS_TYPE_TXT: u16 = 16;
pub const DNS_TYPE_AAAA: u16 = 28;
pub const DNS_TYPE_SRV: u16 = 33;
pub const DNS_TYPE_ANY: u16 = 255;
const CLASS_IN: u16 = 1;
const QU: u16 = 0x8000;

/// `k_net = BLAKE2s-256(key = "alligator-wire/2 net", appKey)` (SPEC 2).
pub fn net_key(app_key: &str) -> Vec<u8> {
    let mut m =
        <Blake2sMac<U32> as KeyInit>::new_from_slice(b"alligator-wire/2 net").expect("Schlüssel");
    m.update(app_key.as_bytes());
    m.finalize().into_bytes().to_vec()
}

/// Tag für die verdeckte ID: ganze Tage seit 1970 (UTC).
pub fn mdns_day(now_ms: u64) -> u32 {
    (now_ms / 86_400_000) as u32
}

/// `bid = base32(BLAKE2s-128(key = k_net, "mdns" ‖ peer-id ‖ uint32be(Tag)))`.
pub fn blinded_id(k_net: &[u8], peer: &PeerId, day: u32) -> String {
    let mut m = <Blake2sMac<U16> as KeyInit>::new_from_slice(k_net).expect("k_net 32 Byte");
    m.update(b"mdns");
    m.update(&peer.0);
    m.update(&day.to_be_bytes());
    base32_encode(&m.finalize().into_bytes())
}

pub fn mdns_instance(bid: &str) -> String {
    format!("{bid}.{MDNS_SERVICE}")
}

pub fn mdns_host(bid: &str) -> String {
    format!("{bid}.local")
}

#[derive(Clone, Debug, PartialEq)]
pub struct DnsQuestion {
    pub name: String,
    pub typ: u16,
    pub cls: u16,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DnsSrv {
    pub priority: u16,
    pub weight: u16,
    pub port: u16,
    pub target: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DnsRecord {
    pub name: String,
    pub typ: u16,
    pub cls: u16,
    pub ttl: u32,
    pub data: Vec<u8>,
    pub srv: Option<DnsSrv>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct DnsMessage {
    pub id: u16,
    pub flags: u16,
    pub questions: Vec<DnsQuestion>,
    pub answers: Vec<DnsRecord>,
    pub authorities: Vec<DnsRecord>,
    pub additionals: Vec<DnsRecord>,
}

/// Namen vergleichen: ASCII ohne Groß-/Kleinschreibung (RFC 1035 2.3.3).
pub fn same_name(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.eq_ignore_ascii_case(b)
}

fn encode_name(out: &mut Vec<u8>, name: &str) -> Result<(), String> {
    let start = out.len();
    for l in name.split('.') {
        if l.is_empty() || l.len() > 63 {
            return Err(format!("DNS-Label ungültig: {name}"));
        }
        out.push(l.len() as u8);
        out.extend_from_slice(l.as_bytes());
    }
    out.push(0);
    if out.len() - start > 255 {
        return Err(format!("DNS-Name zu lang: {name}"));
    }
    Ok(())
}

/// Codiert ohne Namenskompression (immer dieselben Bytes).
pub fn encode_dns(m: &DnsMessage) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    for n in [
        m.id as usize,
        m.flags as usize,
        m.questions.len(),
        m.answers.len(),
        m.authorities.len(),
        m.additionals.len(),
    ] {
        out.extend_from_slice(&(n as u16).to_be_bytes());
    }
    for q in &m.questions {
        encode_name(&mut out, &q.name)?;
        out.extend_from_slice(&q.typ.to_be_bytes());
        out.extend_from_slice(&q.cls.to_be_bytes());
    }
    for r in m.answers.iter().chain(&m.authorities).chain(&m.additionals) {
        let data = match &r.srv {
            Some(s) => {
                let mut d = Vec::new();
                for x in [s.priority, s.weight, s.port] {
                    d.extend_from_slice(&x.to_be_bytes());
                }
                encode_name(&mut d, &s.target)?;
                d
            }
            None => r.data.clone(),
        };
        encode_name(&mut out, &r.name)?;
        out.extend_from_slice(&r.typ.to_be_bytes());
        out.extend_from_slice(&r.cls.to_be_bytes());
        out.extend_from_slice(&r.ttl.to_be_bytes());
        out.extend_from_slice(&(data.len() as u16).to_be_bytes());
        out.extend_from_slice(&data);
    }
    Ok(out)
}

/// Liest einen Namen ab `off`, auch komprimiert (Zeiger nur rückwärts).
fn decode_name(b: &[u8], off: usize) -> Option<(String, usize)> {
    let mut labels: Vec<String> = Vec::new();
    let (mut pos, mut next, mut total, mut limit) = (off, None, 0usize, off);
    loop {
        let n = *b.get(pos)? as usize;
        if n == 0 {
            next.get_or_insert(pos + 1);
            break;
        }
        if n & 0xc0 == 0xc0 {
            let target = ((n & 0x3f) << 8) | *b.get(pos + 1)? as usize;
            if target >= limit {
                return None;
            }
            next.get_or_insert(pos + 2);
            limit = target;
            pos = target;
            continue;
        }
        if n & 0xc0 != 0 || pos + 1 + n > b.len() {
            return None;
        }
        total += n + 1;
        if total > 254 {
            return None;
        }
        // jedes Byte ein Zeichen (wie String.fromCharCode in TS)
        labels.push(b[pos + 1..pos + 1 + n].iter().map(|&x| x as char).collect());
        pos += 1 + n;
    }
    Some((labels.join("."), next?))
}

fn u16_at(b: &[u8], i: usize) -> u16 {
    u16::from_be_bytes([b[i], b[i + 1]])
}

/// Liest eine DNS-Nachricht; `None` bei jedem Fehler (zu lang, abgeschnitten, Zeiger
/// vorwärts, Label-Typen 0x40/0x80, Rest am Ende, SRV/A/AAAA mit falscher Länge).
pub fn decode_dns(b: &[u8]) -> Option<DnsMessage> {
    if b.len() < 12 || b.len() > MDNS_MAX_MESSAGE {
        return None;
    }
    let mut m = DnsMessage {
        id: u16_at(b, 0),
        flags: u16_at(b, 2),
        ..DnsMessage::default()
    };
    let mut off = 12;
    for _ in 0..u16_at(b, 4) {
        let (name, next) = decode_name(b, off)?;
        if next + 4 > b.len() {
            return None;
        }
        m.questions.push(DnsQuestion {
            name,
            typ: u16_at(b, next),
            cls: u16_at(b, next + 2),
        });
        off = next + 4;
    }
    for k in 0..3 {
        for _ in 0..u16_at(b, 6 + 2 * k) {
            let (name, next) = decode_name(b, off)?;
            if next + 10 > b.len() {
                return None;
            }
            let typ = u16_at(b, next);
            let n = u16_at(b, next + 8) as usize;
            let start = next + 10;
            if start + n > b.len() {
                return None;
            }
            if (typ == DNS_TYPE_A && n != 4) || (typ == DNS_TYPE_AAAA && n != 16) {
                return None;
            }
            let srv = if typ == DNS_TYPE_SRV {
                if n < 7 {
                    return None;
                }
                let (target, tn) = decode_name(b, start + 6)?;
                if tn > start + n {
                    return None;
                }
                Some(DnsSrv {
                    priority: u16_at(b, start),
                    weight: u16_at(b, start + 2),
                    port: u16_at(b, start + 4),
                    target,
                })
            } else {
                None
            };
            let r = DnsRecord {
                name,
                typ,
                cls: u16_at(b, next + 2),
                ttl: u32::from_be_bytes([b[next + 4], b[next + 5], b[next + 6], b[next + 7]]),
                data: b[start..start + n].to_vec(),
                srv,
            };
            match k {
                0 => m.answers.push(r),
                1 => m.authorities.push(r),
                _ => m.additionals.push(r),
            }
            off = start + n;
        }
    }
    (off == b.len()).then_some(m)
}

/// Frage nach `peer`: SRV für heute, gestern und morgen, mit QU-Bit.
pub fn mdns_query(k_net: &[u8], peer: &PeerId, day: u32, id: u16) -> (Vec<u8>, Vec<String>) {
    let names: Vec<String> = [day, day.wrapping_sub(1), day.wrapping_add(1)]
        .iter()
        .map(|&d| mdns_instance(&blinded_id(k_net, peer, d)))
        .collect();
    let m = DnsMessage {
        id,
        questions: names
            .iter()
            .map(|n| DnsQuestion {
                name: n.clone(),
                typ: DNS_TYPE_SRV,
                cls: CLASS_IN | QU,
            })
            .collect(),
        ..DnsMessage::default()
    };
    (encode_dns(&m).expect("gültige Namen"), names)
}

/// Adressen für eine Antwort bzw. aus einer Antwort: ohne unspezifizierte, Multicast und
/// IPv6 Link-local; Loopback nur über Loopback. Ohne doppelte, höchstens 16.
pub fn mdns_addrs(ips: &[Vec<u8>], via_loopback: bool) -> Vec<Vec<u8>> {
    let mut out: Vec<Vec<u8>> = Vec::new();
    for ip in ips {
        if ip.len() != 4 && ip.len() != 16 {
            continue;
        }
        let mapped =
            ip.len() == 16 && ip[..10].iter().all(|&x| x == 0) && ip[10] == 0xff && ip[11] == 0xff;
        let v4 = if ip.len() == 4 {
            Some(&ip[..])
        } else if mapped {
            Some(&ip[12..])
        } else {
            None
        };
        match v4 {
            Some(v) if v[0] == 0 || v[0] >= 224 => continue,
            None if ip.iter().all(|&x| x == 0)
                || ip[0] == 0xff
                || (ip[0] == 0xfe && ip[1] & 0xc0 == 0x80) =>
            {
                continue;
            }
            _ => {}
        }
        let lo = match v4 {
            Some(v) => v[0] == 127,
            None => ip[..15].iter().all(|&x| x == 0) && ip[15] == 1,
        };
        if (lo && !via_loopback) || out.contains(ip) {
            continue;
        }
        out.push(ip.clone());
        if out.len() == MDNS_MAX_ADDRS {
            break;
        }
    }
    out
}

/// Antwort auf eine Frage nach dem eigenen Namen (`bid` von heute) mit Typ SRV oder ANY
/// und Klasse IN; `None` sonst (auch ohne nutzbare Adresse).
pub fn mdns_reply(
    query: &[u8],
    bid: &str,
    port: u16,
    ips: &[Vec<u8>],
    via_loopback: bool,
) -> Option<Vec<u8>> {
    let q = decode_dns(query)?;
    if q.flags & 0xfa00 != 0 {
        return None;
    }
    let name = mdns_instance(bid);
    let hit = q.questions.iter().find(|x| {
        same_name(&x.name, &name)
            && (x.typ == DNS_TYPE_SRV || x.typ == DNS_TYPE_ANY)
            && x.cls & 0x7fff == CLASS_IN
    })?;
    let addrs = mdns_addrs(ips, via_loopback);
    if addrs.is_empty() {
        return None;
    }
    let host = mdns_host(bid);
    let m = DnsMessage {
        id: q.id,
        flags: 0x8400,
        questions: vec![DnsQuestion {
            name: name.clone(),
            typ: hit.typ,
            cls: hit.cls,
        }],
        answers: vec![DnsRecord {
            name,
            typ: DNS_TYPE_SRV,
            cls: CLASS_IN,
            ttl: MDNS_TTL,
            data: vec![],
            srv: Some(DnsSrv {
                priority: 0,
                weight: 0,
                port,
                target: host.clone(),
            }),
        }],
        authorities: vec![],
        additionals: addrs
            .into_iter()
            .map(|ip| DnsRecord {
                name: host.clone(),
                typ: if ip.len() == 4 {
                    DNS_TYPE_A
                } else {
                    DNS_TYPE_AAAA
                },
                cls: CLASS_IN,
                ttl: MDNS_TTL,
                data: ip,
                srv: None,
            })
            .collect(),
    };
    encode_dns(&m).ok()
}

/// Multiaddr `/ip4|ip6/…/tcp/<port>` aus IP-Bytes.
pub fn ip_tcp_multiaddr(ip: &[u8], port: u16) -> Vec<u8> {
    let mut out = vec![if ip.len() == 4 { 0x04 } else { 0x29 }];
    out.extend_from_slice(ip);
    out.push(0x06);
    out.extend_from_slice(&port.to_be_bytes());
    out
}

/// Adressen aus einer Antwort auf die eigene Frage (gleiche ID, SRV zu einem der Namen,
/// A/AAAA zum Ziel). `None`, wenn sie nicht passt.
pub fn mdns_result(
    response: &[u8],
    id: u16,
    names: &[String],
    via_loopback: bool,
) -> Option<Vec<Vec<u8>>> {
    let m = decode_dns(response)?;
    if m.flags & 0xf80f != 0x8000 || m.id != id {
        return None;
    }
    let srv = m
        .answers
        .iter()
        .find(|r| {
            r.srv.is_some()
                && r.cls & 0x7fff == CLASS_IN
                && names.iter().any(|n| same_name(n, &r.name))
        })?
        .srv
        .clone()?;
    let ips: Vec<Vec<u8>> = m
        .answers
        .iter()
        .chain(&m.additionals)
        .filter(|r| {
            (r.typ == DNS_TYPE_A || r.typ == DNS_TYPE_AAAA)
                && r.cls & 0x7fff == CLASS_IN
                && same_name(&r.name, &srv.target)
        })
        .map(|r| r.data.clone())
        .collect();
    Some(
        mdns_addrs(&ips, via_loopback)
            .iter()
            .map(|ip| ip_tcp_multiaddr(ip, srv.port))
            .collect(),
    )
}

/// IP-Bytes aus Text (IPv4 4 Byte, IPv6 ohne Zone 16 Byte).
pub fn ip_bytes(s: &str) -> Option<Vec<u8>> {
    match s.parse::<IpAddr>().ok()? {
        IpAddr::V4(a) => Some(a.octets().to_vec()),
        IpAddr::V6(a) => Some(a.octets().to_vec()),
    }
}

/// Eigene IPs zum Ankündigen: die Adresse aus `listen`. Bei `0.0.0.0` bzw. `::` die
/// Adresse, über die der Rechner ins Netz geht (ohne Bibliothek für Schnittstellen: per
/// UDP-„connect“ an die Gruppe, nichts wird gesendet).
pub fn local_ips(listen_host: &str) -> Vec<Vec<u8>> {
    let h = listen_host.trim_start_matches('[').trim_end_matches(']');
    if !h.is_empty() && h != "0.0.0.0" && h != "::" {
        return ip_bytes(h).into_iter().collect();
    }
    let s = match std::net::UdpSocket::bind("0.0.0.0:0") {
        Ok(s) => s,
        Err(_) => return vec![],
    };
    if s.connect((MDNS_GROUP, MDNS_PORT)).is_err() {
        return vec![];
    }
    match s.local_addr() {
        Ok(SocketAddr::V4(a)) => vec![a.ip().octets().to_vec()],
        _ => vec![],
    }
}

/// Einstellungen des Responders; `bind` nur zum Testen (Unicast statt Multicast).
pub struct MdnsServeOptions {
    pub k_net: Vec<u8>,
    pub peer: PeerId,
    pub tcp_port: u16,
    pub ips: Arc<dyn Fn() -> Vec<Vec<u8>> + Send + Sync>,
    pub bind: Option<SocketAddr>,
}

/// Laufender Responder: `addr` ist die Adresse, an der er Fragen liest.
pub struct MdnsResponder {
    pub addr: SocketAddr,
    task: tokio::task::JoinHandle<()>,
}

pub fn close_mdns(r: &MdnsResponder) {
    r.task.abort();
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Multicast-Socket auf 5353 mit SO_REUSEADDR (mehrere Knoten auf einem Rechner).
fn multicast_socket() -> std::io::Result<std::net::UdpSocket> {
    use socket2::{Domain, Protocol, Socket, Type};
    let s = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    s.set_reuse_address(true)?;
    s.bind(&SocketAddr::from((Ipv4Addr::UNSPECIFIED, MDNS_PORT)).into())?;
    s.join_multicast_v4(&MDNS_GROUP, &Ipv4Addr::UNSPECIFIED)?;
    s.set_multicast_loop_v4(true)?;
    s.set_nonblocking(true)?;
    Ok(s.into())
}

/// Beantwortet Fragen nach der eigenen verdeckten ID (Multicast 224.0.0.251:5353).
pub async fn serve_mdns(o: MdnsServeOptions) -> std::io::Result<MdnsResponder> {
    let sock = match o.bind {
        Some(a) => UdpSocket::bind(a).await?,
        None => UdpSocket::from_std(multicast_socket()?)?,
    };
    let addr = sock.local_addr()?;
    let task = tokio::spawn(async move {
        let mut buf = vec![0u8; MDNS_MAX_MESSAGE + 1];
        let (mut window, mut count) = (0u64, 0u32);
        loop {
            let Ok((n, from)) = sock.recv_from(&mut buf).await else {
                return;
            };
            let now = now_ms();
            if now / 1000 != window {
                (window, count) = (now / 1000, 0);
            }
            if count >= MDNS_REPLIES_PER_S {
                continue;
            }
            let bid = blinded_id(&o.k_net, &o.peer, mdns_day(now));
            if let Some(r) = mdns_reply(
                &buf[..n],
                &bid,
                o.tcp_port,
                &(o.ips)(),
                from.ip().is_loopback(),
            ) {
                count += 1;
                let _ = sock.send_to(&r, from).await;
            }
        }
    });
    Ok(MdnsResponder { addr, task })
}

/// Einstellungen der Suche; `to` nur zum Testen (Unicast statt an die Gruppe), `now_ms`
/// für eine andere Uhr.
pub struct MdnsFindOptions {
    pub k_net: Vec<u8>,
    pub peer: PeerId,
    pub to: Option<SocketAddr>,
    pub timeout: Duration,
    pub now_ms: Option<u64>,
}

/// Sucht `peer` im LAN: Frage sofort und nach 1 s noch einmal; die erste Antwort mit
/// Adressen gewinnt. Ohne Antwort bis `timeout`: leere Liste.
pub async fn find_mdns(o: MdnsFindOptions) -> std::io::Result<Vec<Vec<u8>>> {
    let mut idb = [0u8; 2];
    getrandom::fill(&mut idb).map_err(|e| std::io::Error::other(e.to_string()))?;
    let id = u16::from_be_bytes(idb);
    let (query, names) = mdns_query(
        &o.k_net,
        &o.peer,
        mdns_day(o.now_ms.unwrap_or_else(now_ms)),
        id,
    );
    let to = o.to.unwrap_or(SocketAddr::from((MDNS_GROUP, MDNS_PORT)));
    let bind = if to.ip().is_loopback() {
        "127.0.0.1:0"
    } else {
        "0.0.0.0:0"
    };
    let sock = UdpSocket::bind(bind).await?;
    sock.send_to(&query, to).await?;
    let deadline = tokio::time::Instant::now() + o.timeout;
    let mut again = Some(tokio::time::Instant::now() + Duration::from_secs(1));
    let mut buf = vec![0u8; MDNS_MAX_MESSAGE + 1];
    loop {
        let wake = again.map_or(deadline, |a| a.min(deadline));
        match tokio::time::timeout_at(wake, sock.recv_from(&mut buf)).await {
            Ok(Ok((n, from))) => {
                if let Some(r) = mdns_result(&buf[..n], id, &names, from.ip().is_loopback())
                    && !r.is_empty()
                {
                    return Ok(r);
                }
            }
            Ok(Err(e)) => return Err(e),
            Err(_) if tokio::time::Instant::now() >= deadline => return Ok(vec![]),
            Err(_) => {
                again = None;
                sock.send_to(&query, to).await?;
            }
        }
    }
}
