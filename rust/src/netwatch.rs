//! Noticing a network change (PLANUNG VM14, step 4f.7): every 5 s the node reads the addresses
//! of its interfaces, without network traffic. A change is a different set of addresses (their
//! order does not count) that is still there at the next read, so a short flap causes nothing;
//! or that all direct connections over the network were lost within 5 s (at least two, without
//! `$goaway`), which counts at once. The node acts at most once per hold-off: 60 s after a
//! change, doubled with each further change up to 30 min; once the hold-off has passed without
//! a change for another 30 min, back to 60 s. What the node does on a change is in
//! `netchange.rs`.
//!
//! Same in TS (`netwatch.ts`) and Go (`netwatch.go`).

use std::net::{IpAddr, SocketAddr, SocketAddrV6};
use std::time::Duration;

/// How often the node reads its interfaces (VM14); a change counts at the second read, so after
/// 5 to 10 s (NW1).
pub const NET_TICK: Duration = Duration::from_secs(5);
/// All direct connections lost within this time count as a network change (VM14).
pub const NET_LOST_WINDOW: Duration = Duration::from_secs(5);
/// At least this many lost connections for that (one alone says nothing about the own network).
pub const NET_LOST_MIN: usize = 2;
/// Shortest time between two network changes the node acts on.
pub const NET_HOLD_MIN: Duration = Duration::from_secs(60);
/// Longest time between two network changes the node acts on; this long quiet resets it.
pub const NET_HOLD_MAX: Duration = Duration::from_secs(30 * 60);

/// State of the watch: the addresses at the last change acted on (or at the start), a new set
/// read once and waiting for the next read (`seen`), when the node last acted (ms of the
/// clock, `None`: never), the current hold-off, whether lost connections are waiting to count,
/// and the times of lost connections within the window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NetWatch {
    pub last: Vec<String>,
    pub seen: Option<Vec<String>>,
    pub at: Option<u64>,
    pub hold: Duration,
    pub lost_pending: bool,
    pub lost: Vec<u64>,
}

/// The source address the system picks for `target`: a UDP "connect" only looks at the
/// routes, it sends nothing. `Err` when no socket can be made, `None` without a route.
fn source_addr(bind: &str, target: SocketAddr) -> std::io::Result<Option<IpAddr>> {
    let s = std::net::UdpSocket::bind(bind)?;
    if s.connect(target).is_err() {
        return Ok(None);
    }
    Ok(Some(s.local_addr()?.ip()))
}

/// The addresses of the own interfaces, without loopback, sorted and without duplicates.
/// Without an interface library: the addresses through which the machine reaches the LAN
/// (the mDNS group) and the internet over IPv4 and IPv6, as the routes of the system say
/// (like the mDNS answers, `local_ips`). `Err` when nothing can be read.
pub fn interface_addrs() -> std::io::Result<Vec<String>> {
    let v4 = SocketAddr::from((crate::mdns::MDNS_GROUP, crate::mdns::MDNS_PORT));
    let global4 = SocketAddr::from(([8, 8, 8, 8], 9));
    let global6 = SocketAddr::from(([0x2001, 0x4860, 0x4860, 0, 0, 0, 0, 0x8888], 9));
    let mut out: Vec<IpAddr> = Vec::new();
    out.extend(source_addr("0.0.0.0:0", v4)?);
    out.extend(source_addr("0.0.0.0:0", global4)?);
    // IPv6 only where the system has it
    out.extend(source_addr("[::]:0", global6).ok().flatten());
    let list: Vec<String> = out
        .into_iter()
        .filter(|a| !a.is_loopback() && !a.is_unspecified())
        .map(|a| a.to_string())
        .collect();
    Ok(norm_addrs(&list))
}

/// Does the machine still have this address? A socket can only be bound to one it has; nothing is
/// sent. True when that cannot be told, as for a link-local one without its zone.
pub fn own_addr(a: SocketAddr) -> bool {
    let ip = a.ip().to_canonical();
    if ip.is_loopback() || ip.is_unspecified() {
        return true;
    }
    let at = match a {
        SocketAddr::V6(v) if ip.is_ipv6() => {
            if v.ip().is_unicast_link_local() && v.scope_id() == 0 {
                return true;
            }
            SocketAddrV6::new(*v.ip(), 0, 0, v.scope_id()).into()
        }
        _ => SocketAddr::new(ip, 0),
    };
    !std::net::UdpSocket::bind(at).is_err_and(|e| e.kind() == std::io::ErrorKind::AddrNotAvailable)
}

/// Sorted and without duplicates: the order of the interfaces does not count.
pub fn norm_addrs(list: &[String]) -> Vec<String> {
    let mut out = list.to_vec();
    out.sort();
    out.dedup();
    out
}

/// The same set of addresses?
pub fn same_addrs(a: &[String], b: &[String]) -> bool {
    norm_addrs(a) == norm_addrs(b)
}

/// A watch that starts with the given addresses (no change at the start).
pub fn create_net_watch(list: &[String]) -> NetWatch {
    NetWatch {
        last: norm_addrs(list),
        seen: None,
        at: None,
        hold: NET_HOLD_MIN,
        lost_pending: false,
        lost: Vec::new(),
    }
}

/// Is this set of addresses, different from the one last acted on, read a second time? Then
/// addresses that are gone are gone, also while the hold-off runs (NW2). Asked before `net_check`.
pub fn net_settled(w: &NetWatch, list: &[String]) -> bool {
    w.seen.as_ref().is_some_and(|s| same_addrs(list, s))
}

/// After reading the interfaces: true when the node acts on a network change now (`now` in ms
/// of the clock). A new set counts once it is read a second time; within the hold-off it
/// waits for a later read; if the addresses are back by then, nothing.
pub fn net_check(w: &mut NetWatch, list: &[String], now: u64) -> bool {
    let l = norm_addrs(list);
    if !w.lost_pending {
        if same_addrs(&l, &w.last) {
            w.seen = None;
            return false;
        }
        if w.seen.as_ref().is_none_or(|s| !same_addrs(&l, s)) {
            w.seen = Some(l); // first read of a new set: still there at the next one?
            return false;
        }
    }
    let hold = w.hold.as_millis() as u64;
    let since = w.at.map(|at| now.saturating_sub(at));
    if since.is_some_and(|s| s < hold) {
        return false;
    }
    // changes in a row: doubled hold-off; 30 min quiet after it: back to the shortest
    w.hold = if since.is_some_and(|s| s < hold + NET_HOLD_MAX.as_millis() as u64) {
        (w.hold * 2).min(NET_HOLD_MAX)
    } else {
        NET_HOLD_MIN
    };
    w.at = Some(now);
    w.last = l;
    w.seen = None;
    w.lost_pending = false;
    true
}

/// A direct connection over the network was lost (no `$goaway`); `open` is the number still
/// open. True when that makes all of them lost within 5 s, at least two: then `net_check`
/// counts it as a change.
pub fn net_lost(w: &mut NetWatch, now: u64, open: usize) -> bool {
    let window = NET_LOST_WINDOW.as_millis() as u64;
    w.lost.retain(|t| now.saturating_sub(*t) < window);
    w.lost.push(now);
    if open > 0 || w.lost.len() < NET_LOST_MIN {
        return false;
    }
    w.lost.clear();
    w.lost_pending = true;
    true
}
