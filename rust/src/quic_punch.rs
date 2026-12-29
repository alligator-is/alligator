//! Hole punching over QUIC (SPEC 12.4, PLANUNG QU4i) and checks of the own QUIC address (12.2). With QUIC
//! only one side dials: A, the initiator. B sends small packets to the candidates of A from the port it
//! listens at, so that its router lets in what comes from there. Same in Go (`quic_punch.go`);
//! TypeScript has no QUIC.

use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};

use crate::cbor::Value;
use crate::connmgr::{Manager, manager_conns};
use crate::hello::Hello;
use crate::identity::PeerId;
use crate::lookup::{SCOPE_PUBLIC, addr_scope};
use crate::multiaddr::{DialTarget, dial_target};
use crate::nat::{DIALBACK_TIMEOUT, socket_multiaddr};
use crate::noise::HandshakeConfig;
use crate::punch::{loopback_only, punch_candidates_with};
use crate::quic::{dial_quic, open_quic, quic_options, send_beside_quic};
use crate::quic_dial::quic_multiaddr;
use crate::quic_node::{QuicPorts, quic_any_for, quic_listening, transport_of};
use crate::rpc::{RpcConn, remote_addr, rpc_closed, rpc_relayed};

/// When both sides punch over QUIC, TCP follows after this time (12.4).
pub const PUNCH_TCP_AFTER: Duration = Duration::from_millis(250);
/// B repeats its packets to the candidates of A at this interval.
pub const PUNCH_OPEN_EVERY: Duration = Duration::from_millis(200);
/// What others see of this node is asked again after this time (12.4).
pub const PUNCH_SEEN_FOR: Duration = Duration::from_secs(60);
/// Length of the packets of B: shorter than any of the DHT, which throws them away.
const PUNCH_OPEN_BYTES: usize = 16;

/// IP addresses with a port by transport: where a node listens, or its candidates.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PunchAddrs {
    pub tcp: Vec<SocketAddr>,
    pub quic: Vec<SocketAddr>,
}

/// What others see of this node: its public IPs, and over QUIC the port, too. That one is right for hole
/// punching as well, because a node dials from the port it listens at.
#[derive(Clone, Debug, Default)]
pub struct PunchSeen {
    pub ips: Vec<IpAddr>,
    pub quic: Vec<SocketAddr>,
    /// `None`: never asked
    pub at: Option<Instant>,
}

/// The node itself listens only on loopback (P3).
pub(crate) fn punch_loopback(l: &PunchAddrs) -> bool {
    let empty = l.tcp.is_empty() && l.quic.is_empty();
    !empty
        && [&l.tcp, &l.quic]
            .iter()
            .all(|x| x.is_empty() || loopback_only(x))
}

/// The own candidates (P3), at most 8 for each transport; for QUIC those with the port that others see
/// come first.
pub fn punch_own(listen: &PunchAddrs, seen: &PunchSeen, quic: bool) -> PunchAddrs {
    let loopback = punch_loopback(listen);
    let of = |listen, before| punch_candidates_with(listen, before, &seen.ips, loopback);
    PunchAddrs {
        tcp: of(&listen.tcp, &[]),
        quic: if quic {
            of(&listen.quic, &seen.quic)
        } else {
            vec![]
        },
    }
}

/// The argument and the answer of `node.nat.punch`.
pub fn punch_value(a: &PunchAddrs) -> Value {
    let quic = a.quic.iter().map(quic_multiaddr);
    let tcp = a.tcp.iter().map(socket_multiaddr);
    Value::Array(quic.chain(tcp).map(Value::Bytes).collect())
}

/// Does this connection run over QUIC from a port the node listens at?
pub(crate) fn quic_from_listener(listen: &[SocketAddr], c: &RpcConn) -> bool {
    let at = c.streams.as_ref().map(|s| s.local);
    at.is_some_and(|a| {
        listen
            .iter()
            .any(|l| l.port() == a.port() && l.is_ipv4() == a.is_ipv4())
    })
}

/// Is there a direct connection to `peer` already?
pub(crate) fn punch_direct(m: &Manager, peer: &PeerId) -> bool {
    let conns = manager_conns(m, peer);
    conns.iter().any(|c| !rpc_closed(c) && !rpc_relayed(c))
}

/// What B does for QUIC: it sends to a candidate of A until there is a direct connection.
pub(crate) async fn punch_open(p: &QuicPorts, m: &Manager, peer: &PeerId, to: SocketAddr) {
    while !punch_direct(m, peer) {
        // held only for a moment: the port of a closed node is to be free
        let Some(e) = quic_listening(p, to) else {
            return;
        };
        let mut b = [0; PUNCH_OPEN_BYTES];
        getrandom::fill(&mut b).expect("random bytes of the system");
        b[0] &= 0x3f; // not QUIC (3.2)
        let _ = send_beside_quic(&e, &b, to); // may fail: no way to a candidate
        drop(e);
        tokio::time::sleep(PUNCH_OPEN_EVERY).await;
    }
}

/// Reads `/ip4|ip6/…/udp/<port>/quic-v1`; IPv4 in IPv6 as IPv4.
pub(crate) fn quic_target(ma: &[u8]) -> Option<SocketAddr> {
    match dial_target(ma) {
        Ok(DialTarget::Quic { host, port, family }) if family.is_none() => ip_port(&host, port),
        _ => None,
    }
}

/// Reads `/ip4|ip6/…/tcp/<port>`; IPv4 in IPv6 as IPv4.
pub(crate) fn tcp_target(ma: &[u8]) -> Option<SocketAddr> {
    match dial_target(ma) {
        Ok(DialTarget::Tcp { host, port, family }) if family.is_none() => ip_port(&host, port),
        _ => None,
    }
}

fn ip_port(host: &str, port: u16) -> Option<SocketAddr> {
    let ip: IpAddr = host.parse().ok()?;
    Some(SocketAddr::new(ip.to_canonical(), port))
}

/// Tries a handshake from a port of its own: the router of the caller knows the usual one from the open
/// connection and would let it in, although others do not get through.
pub(crate) async fn dialback_quic(to: SocketAddr, cfg: &HandshakeConfig<'_>) -> bool {
    let from = SocketAddr::new(quic_any_for(to.ip()), 0);
    let Ok((e, _)) = open_quic(&quic_options(from, false)) else {
        return false;
    };
    let hello = Hello::default();
    let dial = dial_quic(&e, to, cfg, &hello);
    let r = tokio::time::timeout(DIALBACK_TIMEOUT, dial).await;
    r.is_ok_and(|r| r.is_ok())
}

/// Asks up to 3 peers connected over TCP or QUIC how they see this node (12.2), all at once; those first
/// that see a port at which it listens (`quic`). What has not come after `limit` does not count.
pub(crate) async fn ask_seen(conns: &[RpcConn], quic: &[SocketAddr], limit: Duration) -> PunchSeen {
    let ask = conns
        .iter()
        .filter(|c| remote_addr(c).is_some() && !crate::pool::probe_conn(c));
    let mut ask: Vec<(bool, RpcConn)> = ask
        .map(|c| (quic_from_listener(quic, c), c.clone()))
        .collect();
    ask.sort_by_key(|(listener, _)| !listener);
    ask.truncate(3);
    let tasks = ask.into_iter().map(|(listener, c)| {
        tokio::spawn(async move {
            let answer = tokio::time::timeout(limit, crate::guests::ask_observed(&c)).await;
            match answer {
                Ok(Ok(Value::Bytes(b))) => Some((listener, c.initiator, b)),
                _ => None,
            }
        })
    });
    let tasks: Vec<_> = tasks.collect();
    let mut seen = PunchSeen {
        at: Some(Instant::now()),
        ..PunchSeen::default()
    };
    let mut said = Vec::new();
    for t in tasks {
        let Some((listener, dialed, b)) = t.await.ok().flatten() else {
            continue;
        };
        let over_quic = quic_target(&b);
        let Some(a) = over_quic.or_else(|| tcp_target(&b)) else {
            continue;
        };
        if addr_scope(&b) != SCOPE_PUBLIC {
            continue;
        }
        said.push((a.ip(), dialed));
        if over_quic.is_some() && listener {
            seen.quic.push(a);
        }
    }
    seen.ips = seen_ips(&said);
    seen.quic.retain(|a| seen.ips.contains(&a.ip()));
    seen
}

/// The public IPs of this node, out of what each of the peers asked says. The word of a peer that came by
/// itself (`false`) counts only if a second one says the same: else it could name the address of
/// somebody else, whom the other side of a punch would then dial (PLANUNG RL7).
fn seen_ips(said: &[(IpAddr, bool)]) -> Vec<IpAddr> {
    let mut votes: Vec<(IpAddr, u32)> = Vec::new();
    for &(ip, dialed) in said {
        let n = 1 + u32::from(dialed);
        match votes.iter_mut().find(|(x, _)| *x == ip) {
            Some((_, v)) => *v += n,
            None => votes.push((ip, n)),
        }
    }
    let enough = votes.into_iter().filter(|(_, n)| *n >= 2);
    enough.map(|(ip, _)| ip).collect()
}

/// Did this node dial the connection over QUIC, and does the other side still answer after a network
/// change (12.1)? Only the dialing side can change its address (RFC 9000 9).
pub(crate) async fn goes_on(c: &RpcConn) -> bool {
    transport_of(c) == "quic" && c.initiator && crate::rpc::ping(c, GOES_ON_TIMEOUT).await
}

/// A connection over QUIC that answers within this time after a network change goes on (12.1).
pub const GOES_ON_TIMEOUT: Duration = Duration::from_secs(5);

#[cfg(test)]
mod tests {
    use super::*;

    // RL7: the word of one peer that came by itself is not enough for an own address.
    #[test]
    fn own_addresses() {
        let a: IpAddr = "198.51.100.7".parse().unwrap();
        let b: IpAddr = "203.0.113.9".parse().unwrap();
        assert!(seen_ips(&[(a, false)]).is_empty());
        assert_eq!(seen_ips(&[(a, false), (b, true)]), [b]);
        assert_eq!(seen_ips(&[(a, false), (b, false), (a, false)]), [a]);
    }
}
