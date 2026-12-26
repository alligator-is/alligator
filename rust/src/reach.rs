//! Reachability of the own node (SPEC 12.2, PLANUNG 67 step 4b.2, E1–E6): helpers are
//! connected peers that offer `node.nat.dialback`; three of them dial each candidate back,
//! the majority decides; only addresses that work stay in the own record.

use crate::cbor::Value;
use crate::hello::FEATURE_QUIC;
use crate::identity::PeerId;
use crate::lookup::{SCOPE_PUBLIC, addr_scope};
use crate::manifest::find_method;
use crate::multiaddr::{MA_IP4, MA_IP6, MA_TCP, MA_UDP, is_quic_addr, multiaddr_components};
use crate::nat::socket_multiaddr;
use crate::quic_dial::quic_multiaddr;
use crate::rpc::{RpcConn, invoke_name, remote_manifest};
use std::collections::HashSet;
use std::net::{IpAddr, SocketAddr};
use std::sync::Mutex;
use std::time::Duration;

/// Helpers that answer per candidate; two equal answers decide (E3).
pub const REACH_HELPERS: usize = 3;
/// Deadline for one `node.nat.dialback` (E3).
pub const REACH_CALL_TIMEOUT: Duration = Duration::from_secs(10);
/// At most this many candidates (E2).
pub const REACH_MAX_CANDIDATES: usize = 8;
/// A new check after this long, after `unknown` already after `REACH_RETRY` (E1).
pub const REACH_EVERY: Duration = Duration::from_secs(30 * 60);
/// After the result `unknown`, the next check comes after this long (12.2).
pub const REACH_RETRY: Duration = Duration::from_secs(5 * 60);
/// How often the node looks whether a check is due (no traffic, E1).
pub const REACH_TICK: Duration = Duration::from_secs(30);

/// Reachability (12.2): a candidate is reachable over TCP, so everybody gets through.
pub const REACH_PUBLIC: &str = "public";
/// Reachability: checked, and none is reachable over TCP; the node uses a relay.
pub const REACH_PRIVATE: &str = "private";
/// Reachability: not checked yet or no clear result.
pub const REACH_UNKNOWN: &str = "unknown";

/// Result of a check (E3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reach {
    pub state: &'static str,
    pub reachable: Vec<Vec<u8>>,
    pub unreachable: Vec<Vec<u8>>,
}

/// Connected peers that offer `node.nat.dialback`, one per peer ID (E1).
pub async fn nat_helpers(conns: &[RpcConn]) -> Vec<RpcConn> {
    let mut out: Vec<RpcConn> = Vec::new();
    for c in conns {
        let Some(p) = &c.peer else {
            continue;
        };
        if crate::rpc::rpc_closed(c) || out.iter().any(|h| h.peer.as_ref() == Some(p)) {
            continue;
        }
        let offers = tokio::time::timeout(REACH_CALL_TIMEOUT, remote_manifest(c))
            .await
            .ok()
            .and_then(|r| r.ok())
            .is_some_and(|ms| find_method(&ms, "node.nat.dialback").is_some());
        if offers {
            out.push(c.clone());
        }
    }
    out
}

/// IP of an `ip4`/`ip6` multiaddr.
fn ip_of(ma: &[u8]) -> Option<IpAddr> {
    let cs = multiaddr_components(ma).ok()?;
    let h = cs.first()?;
    match h.code {
        MA_IP4 => Some(IpAddr::from(<[u8; 4]>::try_from(h.value).ok()?)),
        MA_IP6 => Some(IpAddr::from(<[u8; 16]>::try_from(h.value).ok()?).to_canonical()),
        _ => None,
    }
}

/// Candidates (E2, PLANUNG J6): the public addresses of the record and every public IP the
/// helpers observed, with every own listening port of the same family, first those for TCP, then
/// those for QUIC; at most 8, without duplicates. Entries of `observed` may be `None` (no answer).
pub fn reach_candidates(
    record: &[Vec<u8>],
    observed: &[Option<Vec<u8>>],
    listen: &[SocketAddr],
    quic: &[SocketAddr],
) -> Vec<Vec<u8>> {
    let mut out: Vec<Vec<u8>> = Vec::new();
    let mut add = |a: Vec<u8>| {
        if !out.contains(&a) && out.len() < REACH_MAX_CANDIDATES {
            out.push(a);
        }
    };
    let mut of = |code: u64, listen: &[SocketAddr], multiaddr: fn(&SocketAddr) -> Vec<u8>| {
        let over = |a: &[u8]| {
            multiaddr_components(a).is_ok_and(|cs| cs.get(1).is_some_and(|c| c.code == code))
        };
        for a in record {
            if addr_scope(a) == SCOPE_PUBLIC && over(a) {
                add(a.clone());
            }
        }
        for o in observed.iter().flatten() {
            if addr_scope(o) != SCOPE_PUBLIC {
                continue;
            }
            let Some(ip) = ip_of(o) else { continue };
            for l in listen {
                if l.ip().to_canonical().is_ipv4() == ip.is_ipv4() {
                    add(multiaddr(&SocketAddr::new(ip, l.port())));
                }
            }
        }
    };
    of(MA_TCP, listen, socket_multiaddr);
    of(MA_UDP, quic, quic_multiaddr);
    out
}

/// Addresses of the own record after a check (E4): without the unreachable ones, plus
/// reachable candidates; at most 16 (limit of the record, 9.2).
pub fn reach_record(record: &[Vec<u8>], r: &Reach) -> Vec<Vec<u8>> {
    let mut out: Vec<Vec<u8>> = record
        .iter()
        .filter(|a| !r.unreachable.contains(a))
        .cloned()
        .collect();
    for a in &r.reachable {
        if !out.contains(a) {
            out.push(a.clone());
        }
    }
    out.truncate(16);
    out
}

async fn dialback(h: &RpcConn, ma: &[u8]) -> Option<bool> {
    match tokio::time::timeout(
        REACH_CALL_TIMEOUT,
        invoke_name(h, "node.nat.dialback", vec![Value::Bytes(ma.to_vec())]),
    )
    .await
    {
        Ok(Ok(Value::Bool(b))) => Some(b),
        _ => None, // errors do not count (E3)
    }
}

/// Asks the helpers for the addresses they see (`node.nat.observed`); one entry per helper,
/// `None` without an answer.
pub async fn observed_addrs(helpers: &[RpcConn]) -> Vec<Option<Vec<u8>>> {
    let mut out = Vec::new();
    for h in helpers {
        out.push(
            match tokio::time::timeout(REACH_CALL_TIMEOUT, crate::guests::ask_observed(h)).await {
                Ok(Ok(Value::Bytes(b))) => Some(b),
                _ => None,
            },
        );
    }
    out
}

/// The helpers (by index) that see the node from the IP of the candidate `ma`, at most 3
/// (PLANUNG J5): `node.nat.dialback` only tests that IP (12.2), the others would answer 403.
pub fn helpers_for(observed: &[Option<Vec<u8>>], ma: &[u8]) -> Vec<usize> {
    let Some(ip) = ip_of(ma) else {
        return Vec::new();
    };
    observed
        .iter()
        .enumerate()
        .filter(|(_, o)| o.as_deref().and_then(ip_of) == Some(ip))
        .map(|(i, _)| i)
        .take(REACH_HELPERS)
        .collect()
}

/// The peers whose handshake has arrived at a listener of this node since the question about a
/// candidate: at one for QUIC (true) if it is an address for QUIC, otherwise at another one; `None`: no
/// check runs.
#[derive(Default)]
pub struct ReachHeard {
    peers: Mutex<Option<(bool, HashSet<PeerId>)>>,
}

/// A handshake has arrived at a listener: `RpcConfig::heard`.
pub fn reach_heard(h: &ReachHeard, peer: &PeerId, quic: bool) {
    match h.peers.lock().unwrap().as_mut() {
        Some((of, peers)) if *of == quic => {
            peers.insert(peer.clone());
        }
        _ => {}
    }
}

/// Ends the listening when a check ends or is dropped.
struct Listening<'a>(&'a ReachHeard);

impl Drop for Listening<'_> {
    fn drop(&mut self) {
        *self.0.peers.lock().unwrap() = None;
    }
}

/// Checks the candidates (E3, PLANUNG J5): each with up to three helpers that see the node
/// from its IP (`observed[i]` belongs to `helpers[i]`); with fewer than two such helpers the
/// candidate is not checked; for QUIC only with those that can dial it. With fewer than three
/// helpers nothing is checked and the state is `unknown`. Only TCP makes a node public: browsers
/// and nodes without QUIC, or in a network without UDP, need the relay otherwise. A `true` counts only
/// if the handshake of this helper has arrived here (`heard`): so two that lie cannot tell a node behind
/// NAT that it is public.
pub async fn check_reach(
    helpers: &[RpcConn],
    observed: &[Option<Vec<u8>>],
    candidates: &[Vec<u8>],
    heard: &ReachHeard,
) -> Reach {
    let mut r = Reach {
        state: REACH_UNKNOWN,
        reachable: Vec::new(),
        unreachable: Vec::new(),
    };
    if helpers.len() < REACH_HELPERS {
        return r;
    }
    let says = |c: &RpcConn| {
        let hello = c.remote_hello.as_ref();
        hello.is_some_and(|h| h.features & FEATURE_QUIC != 0)
    };
    let with_quic: Vec<_> = helpers
        .iter()
        .zip(observed)
        .map(|(h, o)| o.clone().filter(|_| says(h)))
        .collect();
    // checked, and not decided: by TCP and QUIC
    let (mut checked, mut open, mut public) = ([0; 2], [0; 2], false);
    for ma in candidates {
        let quic = is_quic_addr(ma);
        let ask: Vec<&RpcConn> = helpers_for(if quic { &with_quic } else { observed }, ma)
            .into_iter()
            .filter_map(|i| helpers.get(i))
            .collect();
        if ask.len() < 2 {
            continue;
        }
        checked[usize::from(quic)] += 1;
        *heard.peers.lock().unwrap() = Some((quic, HashSet::new()));
        let _listening = Listening(heard);
        // the three at the same time, so that a check takes at most 10 s per candidate
        let tasks: Vec<_> = ask
            .iter()
            .map(|h| {
                let (h, ma) = ((*h).clone(), ma.clone());
                tokio::spawn(async move { dialback(&h, &ma).await })
            })
            .collect();
        let mut answers = Vec::new();
        for t in tasks {
            answers.push(t.await.ok().flatten());
        }
        let (_, came) = heard.peers.lock().unwrap().take().unwrap_or_default();
        let arrived = |h: &RpcConn| h.peer.as_ref().is_some_and(|p| came.contains(p));
        let yes = answers.iter().zip(&ask);
        let yes = yes.filter(|(a, h)| **a == Some(true) && arrived(h)).count();
        let no = answers.iter().filter(|a| **a == Some(false)).count();
        if yes >= 2 {
            r.reachable.push(ma.clone());
            public |= !quic;
        } else if no >= 2 {
            r.unreachable.push(ma.clone());
        } else {
            open[usize::from(quic)] += 1;
        }
    }
    let of = usize::from(checked[0] == 0); // without a candidate for TCP those for QUIC count
    r.state = if public {
        REACH_PUBLIC
    } else if checked[of] > 0 && open[of] == 0 {
        REACH_PRIVATE
    } else {
        REACH_UNKNOWN
    };
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_handshake_over_the_other_transport_proves_nothing() {
        let h = ReachHeard::default();
        let peer = |n| PeerId(vec![n; 34]);
        reach_heard(&h, &peer(1), false);
        assert!(h.peers.lock().unwrap().is_none(), "no check runs");
        for quic in [false, true] {
            *h.peers.lock().unwrap() = Some((quic, HashSet::new()));
            reach_heard(&h, &peer(1), !quic);
            reach_heard(&h, &peer(2), quic);
            let (_, came) = h.peers.lock().unwrap().take().unwrap();
            assert_eq!(came, HashSet::from([peer(2)]));
        }
    }
}
