//! mDNS in the LAN with a blinded ID (SPEC 2, PLANUNG 4.6), without an mDNS library. Same as
//! js/src/mdns.ts and go/mdns.go, checked with vectors/mdns.json.
//!
//! - Network key `k_net` and blinded ID `bid` (new every day) from peer ID and `appKey`.
//! - The searcher asks via multicast (224.0.0.251:5353) from an arbitrary port for the
//!   SRV record `<bid>._alligator._tcp.local` for today and the two neighbouring days.
//! - The node searched for answers via unicast to the sender (like "legacy unicast",
//!   RFC 6762 6.7): SRV with the TCP port and A/AAAA for `<bid>.local`, TTL 10 s.

use crate::identity::{PeerId, base32_encode};
use crate::lookup::{SCOPE_LAN, SCOPE_LOOPBACK, addr_scope};
use crate::multiaddr::multiaddr_components;
use blake2::Blake2sMac;
use blake2::digest::consts::{U16, U32};
use blake2::digest::{KeyInit, Mac};
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::UdpSocket;

/// IPv4 multicast group of mDNS.
pub const MDNS_GROUP: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 251);
/// UDP port of mDNS.
pub const MDNS_PORT: u16 = 5353;
/// Service name; a node is searched for as `<bid>._alligator._tcp.local`.
pub const MDNS_SERVICE: &str = "_alligator._tcp.local";
/// TTL of the records in an answer, in seconds.
pub const MDNS_TTL: u32 = 10;
/// Longest DNS message that is read, in bytes; longer ones are discarded.
pub const MDNS_MAX_MESSAGE: usize = 9000;
/// At most this many addresses in an answer and when reading one.
pub const MDNS_MAX_ADDRS: usize = 16;
/// The responder sends at most this many answers per second.
pub const MDNS_REPLIES_PER_S: u32 = 20;
/// Of these at most so many to one IP, so that one that repeats a question does not use up all.
pub const MDNS_REPLIES_PER_IP: u32 = 5;
/// A search takes the answers of so many senders.
pub const MDNS_ANSWERS: usize = 4;

/// DNS record type A (IPv4 address).
pub const DNS_TYPE_A: u16 = 1;
/// DNS record type TXT (used by pkarr).
pub const DNS_TYPE_TXT: u16 = 16;
/// DNS record type AAAA (IPv6 address).
pub const DNS_TYPE_AAAA: u16 = 28;
/// DNS record type SRV (port and target host).
pub const DNS_TYPE_SRV: u16 = 33;
/// DNS query type ANY (all records).
pub const DNS_TYPE_ANY: u16 = 255;
const CLASS_IN: u16 = 1;
const QU: u16 = 0x8000;

/// `k_net = BLAKE2s-256(key = "alligator/2 net", appKey)` (SPEC 2).
pub fn net_key(app_key: &str) -> Vec<u8> {
    let mut m = <Blake2sMac<U32> as KeyInit>::new_from_slice(b"alligator/2 net").expect("key");
    m.update(app_key.as_bytes());
    m.finalize().into_bytes().to_vec()
}

/// Day for the blinded ID: whole days since 1970 (UTC).
pub fn mdns_day(now_ms: u64) -> u32 {
    (now_ms / 86_400_000) as u32
}

/// `bid = base32(BLAKE2s-128(key = k_net, "mdns" ‖ peer-id ‖ uint32be(day)))`.
pub fn blinded_id(k_net: &[u8], peer: &PeerId, day: u32) -> String {
    let mut m = <Blake2sMac<U16> as KeyInit>::new_from_slice(k_net).expect("k_net 32 bytes");
    m.update(b"mdns");
    m.update(&peer.0);
    m.update(&day.to_be_bytes());
    base32_encode(&m.finalize().into_bytes())
}

/// Name searched for: `<bid>._alligator._tcp.local`.
pub fn mdns_instance(bid: &str) -> String {
    format!("{bid}.{MDNS_SERVICE}")
}

/// Target of the SRV record in an answer: `<bid>.local`.
pub fn mdns_host(bid: &str) -> String {
    format!("{bid}.local")
}

/// A question of a DNS message: name, type and class (with the QU bit 0x8000 in mDNS).
#[derive(Clone, Debug, PartialEq)]
pub struct DnsQuestion {
    pub name: String,
    pub typ: u16,
    pub cls: u16,
}

/// Contents of an SRV record: priority, weight, port and target host.
#[derive(Clone, Debug, PartialEq)]
pub struct DnsSrv {
    pub priority: u16,
    pub weight: u16,
    pub port: u16,
    pub target: String,
}

/// A resource record: name, type, class, TTL in seconds and the raw record data;
/// `srv` holds the decoded data of an SRV record.
#[derive(Clone, Debug, PartialEq)]
pub struct DnsRecord {
    pub name: String,
    pub typ: u16,
    pub cls: u16,
    pub ttl: u32,
    pub data: Vec<u8>,
    pub srv: Option<DnsSrv>,
}

/// A DNS message as written by [`encode_dns`] and read by [`decode_dns`].
#[derive(Clone, Debug, Default, PartialEq)]
pub struct DnsMessage {
    pub id: u16,
    pub flags: u16,
    pub questions: Vec<DnsQuestion>,
    pub answers: Vec<DnsRecord>,
    pub authorities: Vec<DnsRecord>,
    pub additionals: Vec<DnsRecord>,
}

/// Compare names: ASCII, case-insensitive (RFC 1035 2.3.3).
pub fn same_name(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.eq_ignore_ascii_case(b)
}

fn encode_name(out: &mut Vec<u8>, name: &str) -> Result<(), String> {
    let start = out.len();
    for l in name.split('.') {
        if l.is_empty() || l.len() > 63 {
            return Err(format!("invalid DNS label: {name}"));
        }
        out.push(l.len() as u8);
        out.extend_from_slice(l.as_bytes());
    }
    out.push(0);
    if out.len() - start > 255 {
        return Err(format!("DNS name too long: {name}"));
    }
    Ok(())
}

/// Encodes without name compression (always the same bytes).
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

/// Reads a name at `off`, compressed ones too (pointers only backwards).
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
        // each byte one character (like String.fromCharCode in TS)
        labels.push(b[pos + 1..pos + 1 + n].iter().map(|&x| x as char).collect());
        pos += 1 + n;
    }
    Some((labels.join("."), next?))
}

fn u16_at(b: &[u8], i: usize) -> u16 {
    u16::from_be_bytes([b[i], b[i + 1]])
}

/// Reads a DNS message; `None` on any error (too long, truncated, pointer
/// forwards, label types 0x40/0x80, trailing bytes, SRV/A/AAAA with wrong length).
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

/// The days a query names: today, in the first hour (UTC) also yesterday, in the last one tomorrow,
/// for clocks that differ a little. Not always all three: a listener could follow the same peer from
/// day to day.
pub fn mdns_days(now_ms: u64) -> Vec<u32> {
    let day = mdns_day(now_ms);
    match now_ms / 3_600_000 % 24 {
        0 => vec![day, day.wrapping_sub(1)],
        23 => vec![day, day.wrapping_add(1)],
        _ => vec![day],
    }
}

/// Query for `peer`: SRV for each of these days (`mdns_days`), with the QU bit.
pub fn mdns_query(k_net: &[u8], peer: &PeerId, days: &[u32], id: u16) -> (Vec<u8>, Vec<String>) {
    let names: Vec<String> = days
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
    (encode_dns(&m).expect("valid names"), names)
}

/// Addresses for an answer or from an answer: without unspecified, multicast and
/// IPv6 link-local; loopback only via loopback. Without duplicates, at most 16.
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

/// The same /24 (IPv4) or /64 (IPv6)?
fn same_net(a: &[u8], b: &[u8]) -> bool {
    let n = if a.len() == 4 { 3 } else { 8 };
    a.len() == b.len() && a.get(..n) == b.get(..n)
}

/// Does an IP belong to the LAN: a private address, or one next to an address of this node (`own`)?
/// mDNS is only for the LAN, so nobody outside gets an answer, and an answer names nobody outside.
pub fn mdns_near(ip: &[u8], own: &[Vec<u8>]) -> bool {
    let scope = addr_scope(&ip_tcp_multiaddr(ip, 1));
    scope == SCOPE_LAN || scope == SCOPE_LOOPBACK || own.iter().any(|o| same_net(o, ip))
}

/// Answer to a query for the own name (today's `bid`) with type SRV or ANY and class IN; `None`
/// otherwise (also without a usable address). `ips` is asked only for such a query.
pub fn mdns_reply(
    query: &[u8],
    bid: &str,
    port: u16,
    ips: &dyn Fn() -> Vec<Vec<u8>>,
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
    let addrs = mdns_addrs(&ips(), via_loopback);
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

/// Multiaddr `/ip4|ip6/…/tcp/<port>` from IP bytes.
pub fn ip_tcp_multiaddr(ip: &[u8], port: u16) -> Vec<u8> {
    let mut out = vec![if ip.len() == 4 { 0x04 } else { 0x29 }];
    out.extend_from_slice(ip);
    out.push(0x06);
    out.extend_from_slice(&port.to_be_bytes());
    out
}

/// Addresses from an answer to the own query (same ID, SRV for one of the names,
/// A/AAAA for the target). `None` if it does not match.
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

/// IP bytes from text (IPv4 4 bytes, IPv6 without zone 16 bytes).
pub fn ip_bytes(s: &str) -> Option<Vec<u8>> {
    Some(octets(s.parse().ok()?))
}

fn octets(ip: IpAddr) -> Vec<u8> {
    match ip {
        IpAddr::V4(a) => a.octets().to_vec(),
        IpAddr::V6(a) => a.octets().to_vec(),
    }
}

/// Own IPs to announce: the address from `listen`. For `0.0.0.0` the IPv4 addresses of all
/// interfaces, for `::` also the IPv6 ones (PLANUNG J2, OF8). The addresses through which the
/// machine reaches the network come first (with privacy addresses the temporary one, from which
/// the node also dials, J3): the lists they go into are short. A UDP "connect" tells them, it
/// sends nothing.
pub fn local_ips(listen_host: &str) -> Vec<Vec<u8>> {
    let h = listen_host.trim_start_matches('[').trim_end_matches(']');
    if !h.is_empty() && h != "0.0.0.0" && h != "::" {
        return ip_bytes(h).into_iter().collect();
    }
    let source = |bind: &str, target: SocketAddr| -> Option<IpAddr> {
        let s = std::net::UdpSocket::bind(bind).ok()?;
        s.connect(target).ok()?;
        Some(s.local_addr().ok()?.ip())
    };
    let mut ips: Vec<IpAddr> = Vec::new();
    ips.extend(source("0.0.0.0:0", (MDNS_GROUP, MDNS_PORT).into()));
    if h == "::" {
        // any global address
        let global = SocketAddr::from(([0x2001, 0x4860, 0x4860, 0, 0, 0, 0, 0x8888], 9));
        ips.extend(source("[::]:0", global));
    }
    ips.extend(crate::netwatch::interface_ips().unwrap_or_default());
    let mut out: Vec<Vec<u8>> = Vec::new();
    for ip in ips {
        let b = octets(ip);
        if (ip.is_ipv4() || h == "::") && !out.contains(&b) {
            out.push(b);
        }
    }
    out
}

/// Network keys (`k_net`) at the moment, first the one that applies; around a renewal of the
/// `appKey` (2.6) more than one.
pub type NetKeys = Arc<dyn Fn() -> Vec<Vec<u8>> + Send + Sync>;

/// Settings of the responder; `bind` only for testing (unicast instead of multicast).
pub struct MdnsServeOptions {
    /// Keys the node is found under at the moment.
    pub k_nets: NetKeys,
    pub peer: PeerId,
    pub tcp_port: u16,
    pub ips: Arc<dyn Fn() -> Vec<Vec<u8>> + Send + Sync>,
    pub bind: Option<SocketAddr>,
    /// Clock (Unix time in ms); default the system clock.
    pub now: Option<crate::discover::Clock>,
}

/// Running responder: `addr` is the address at which it reads queries.
pub struct MdnsResponder {
    pub addr: SocketAddr,
    task: tokio::task::JoinHandle<()>,
}

/// Stops the responder; it answers no more queries.
pub fn close_mdns(r: &MdnsResponder) {
    r.task.abort();
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Multicast socket on 5353 with SO_REUSEADDR (several nodes on one machine). On macOS and the
/// BSDs the system's own responder holds 5353 with SO_REUSEPORT, so the port is shared only
/// with SO_REUSEPORT as well (Go and Node set it there by themselves).
fn multicast_socket() -> std::io::Result<std::net::UdpSocket> {
    use socket2::{Domain, Protocol, Socket, Type};
    let s = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    s.set_reuse_address(true)?;
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    ))]
    s.set_reuse_port(true)?;
    s.bind(&SocketAddr::from((Ipv4Addr::UNSPECIFIED, MDNS_PORT)).into())?;
    s.join_multicast_v4(&MDNS_GROUP, &Ipv4Addr::UNSPECIFIED)?;
    s.set_multicast_loop_v4(true)?;
    s.set_nonblocking(true)?;
    Ok(s.into())
}

/// Answers queries for the own blinded ID (multicast 224.0.0.251:5353).
pub async fn serve_mdns(o: MdnsServeOptions) -> std::io::Result<MdnsResponder> {
    let sock = match o.bind {
        Some(a) => UdpSocket::bind(a).await?,
        None => UdpSocket::from_std(multicast_socket()?)?,
    };
    let addr = sock.local_addr()?;
    let clock = o.now.clone().unwrap_or_else(|| Arc::new(now_ms));
    let task = tokio::spawn(async move {
        let mut buf = vec![0u8; MDNS_MAX_MESSAGE + 1];
        let (mut window, mut count) = (0u64, 0u32);
        let mut per_ip: HashMap<IpAddr, u32> = HashMap::new();
        loop {
            let Ok((n, from)) = sock.recv_from(&mut buf).await else {
                return;
            };
            let now = clock();
            if now / 1000 != window {
                (window, count) = (now / 1000, 0);
                per_ip.clear();
            }
            let mine = per_ip.get(&from.ip()).copied().unwrap_or(0);
            if count >= MDNS_REPLIES_PER_S || mine >= MDNS_REPLIES_PER_IP {
                continue;
            }
            let reply = |k_net: &Vec<u8>| {
                let bid = blinded_id(k_net, &o.peer, mdns_day(now));
                let local = from.ip().is_loopback();
                mdns_reply(&buf[..n], &bid, o.tcp_port, o.ips.as_ref(), local)
            };
            if let Some(r) = (o.k_nets)().iter().find_map(reply)
                && mdns_near(&octets(from.ip()), &local_ips("::"))
            {
                count += 1;
                per_ip.insert(from.ip(), mine + 1);
                let _ = sock.send_to(&r, from).await;
            }
        }
    });
    Ok(MdnsResponder { addr, task })
}

/// Gets the addresses of each answer at once.
pub type MdnsFound = Arc<dyn Fn(&[Vec<u8>]) + Send + Sync>;

/// Settings of the search; `to` only for testing (unicast instead of to the group), `now_ms`
/// for a different clock.
pub struct MdnsFindOptions {
    pub k_net: Vec<u8>,
    pub peer: PeerId,
    pub to: Option<SocketAddr>,
    pub timeout: Duration,
    pub now_ms: Option<u64>,
    pub found: Option<MdnsFound>,
}

/// Searches for `peer` in the LAN: query immediately and, without an answer, once more after 1 s.
/// Whoever sees the query can answer it, so the first answer does not decide: until `timeout` it
/// takes one from each of the first 4 senders, and only addresses of the LAN. Returns all of them.
pub async fn find_mdns(o: MdnsFindOptions) -> std::io::Result<Vec<Vec<u8>>> {
    let mut idb = [0u8; 2];
    getrandom::fill(&mut idb).map_err(|e| std::io::Error::other(e.to_string()))?;
    let id = u16::from_be_bytes(idb);
    let (query, names) = mdns_query(
        &o.k_net,
        &o.peer,
        &mdns_days(o.now_ms.unwrap_or_else(now_ms)),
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
    let (mut all, mut senders) = (Vec::new(), HashSet::new());
    while senders.len() < MDNS_ANSWERS {
        let wake = again.map_or(deadline, |a| a.min(deadline));
        match tokio::time::timeout_at(wake, sock.recv_from(&mut buf)).await {
            Ok(Ok((n, from))) => {
                let r = mdns_result(&buf[..n], id, &names, from.ip().is_loopback());
                let Some(mut news) = r.filter(|_| !senders.contains(&from)) else {
                    continue;
                };
                let own = local_ips("::");
                news.retain(|a| {
                    let near = |ip: &[u8]| mdns_near(ip, &own);
                    let cs = multiaddr_components(a).unwrap_or_default();
                    cs.first().is_some_and(|c| near(c.value)) && !all.contains(a)
                });
                if news.is_empty() {
                    continue;
                }
                again = None;
                senders.insert(from);
                if let Some(found) = &o.found {
                    found(&news);
                }
                all.append(&mut news);
            }
            Ok(Err(e)) => return Err(e),
            Err(_) if tokio::time::Instant::now() >= deadline => break,
            Err(_) => {
                again = None;
                sock.send_to(&query, to).await?;
            }
        }
    }
    Ok(all)
}
