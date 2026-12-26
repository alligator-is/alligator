//! Dialing over QUIC (SPEC 2, 3.2, 12.1, PLANUNG QU4k, QU4l): the order against TCP on the same IP
//! address, and an attempt. Same behaviour as `go/quic_dial.go`; TypeScript skips these addresses.

use std::collections::VecDeque;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;

use crate::dial::{Attempt, race_attempts};
use crate::hello::Hello;
use crate::multiaddr::{
    DialTarget, HAPPY_EYEBALLS_DELAY, MultiaddrError, dial_target, is_quic_addr,
    multiaddr_components, parse_multiaddr, relay_base,
};
use crate::noise::HandshakeConfig;
use crate::proxy::{ProxySetting, proxy_for};
use crate::quic::{QuicEndpoint, dial_quic};
use crate::transport::{SecureConn, TransportError};

/// Gives the endpoint to dial an IP address from.
pub type QuicFrom = Arc<dyn Fn(SocketAddr) -> io::Result<Arc<QuicEndpoint>> + Send + Sync>;

/// What it takes to dial over QUIC.
#[derive(Clone)]
pub struct QuicDialing {
    pub from: QuicFrom,
    /// On the same IP address TCP and WebSocket begin and QUIC follows, because it did not get through
    /// to this peer lately.
    pub tcp_first: bool,
    /// Is told when TCP or WebSocket has won although QUIC had begun before on the same IP address.
    pub blocked: Option<Arc<dyn Fn() + Send + Sync>>,
}

/// The multiaddr of a UDP address (IPv4 in IPv6 as `ip4`).
pub fn quic_multiaddr(a: &SocketAddr) -> Vec<u8> {
    let text = match a.ip().to_canonical() {
        IpAddr::V4(ip) => format!("/ip4/{ip}/udp/{}/quic-v1", a.port()),
        IpAddr::V6(ip) => format!("/ip6/{ip}/udp/{}/quic-v1", a.port()),
    };
    parse_multiaddr(&text).expect("valid")
}

/// Why this address cannot be dialed over QUIC. A proxy (3.1) only takes TCP, and going past it would
/// show the target what it is there to hide.
pub(crate) fn quic_fault(
    (host, port): (&str, u16),
    quic: Option<&QuicDialing>,
    proxy: &ProxySetting,
) -> Result<(), MultiaddrError> {
    let fault = |s: &str| Err(MultiaddrError(s.into()));
    if quic.is_none() {
        return fault("not dialable without QUIC");
    }
    if proxy_for(proxy, host, port, false).is_some() {
        return fault("QUIC does not go through a proxy");
    }
    Ok(())
}

/// Do two multiaddrs begin with the same IP address or name?
fn same_host(a: &[u8], b: &[u8]) -> bool {
    let (Ok(a), Ok(b)) = (multiaddr_components(a), multiaddr_components(b)) else {
        return false;
    };
    match (a.first(), b.first()) {
        (Some(a), Some(b)) => a.code == b.code && a.value == b.value,
        _ => false,
    }
}

/// Puts `a` behind the others; only on the same IP address or name QUIC comes before TCP and WebSocket,
/// or after them with `tcp_first` (12.1).
pub(crate) fn place_addr(list: &mut VecDeque<Vec<u8>>, a: Vec<u8>, tcp_first: bool) {
    let follows = |x: &Vec<u8>| is_quic_addr(x) == tcp_first && same_host(&a, x);
    // `a` is of the kind that begins
    let begins = is_quic_addr(&a) != tcp_first;
    match list.iter().position(follows).filter(|_| begins) {
        Some(i) => list.insert(i, a),
        None => list.push_back(a),
    }
}

/// Looks at the end of a race: did TCP or WebSocket win at `winner` although QUIC had begun before on the
/// same IP address? Over a relay the connection to the relay finds that out itself.
pub(crate) fn quic_won(quic: Option<&QuicDialing>, before: &[Vec<u8>], winner: &[u8]) {
    let Some(blocked) = quic.and_then(|q| q.blocked.as_ref()) else {
        return;
    };
    let direct = |x: &[u8]| matches!(dial_target(x), Ok(DialTarget::Quic { .. }));
    if !is_quic_addr(winner)
        && relay_base(winner).is_none()
        && before.iter().any(|x| direct(x) && same_host(x, winner))
    {
        blocked();
    }
}

/// Dials up to the HELLO. A name may stand for several addresses: they race like those of a peer, IPv6
/// and IPv4 in turn.
pub(crate) async fn dial_quic_addr(
    q: &QuicDialing,
    (host, port): (&str, u16),
    family: Option<u8>,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
) -> Result<SecureConn, TransportError> {
    let addrs = tokio::net::lookup_host((host, port)).await;
    let addrs = addrs
        .map_err(|_| TransportError::Handshake)?
        .filter(|a| family.is_none_or(|f| a.is_ipv4() == (f == 4)));
    let attempts = families_in_turn(addrs).into_iter().map(|to| {
        let attempt: Attempt<'_> = Box::pin(async move {
            let e = (q.from)(to).map_err(|_| TransportError::Handshake)?;
            Ok(dial_quic(&e, to, cfg, local).await?.control)
        });
        attempt
    });
    let won = race_attempts(attempts.collect(), HAPPY_EYEBALLS_DELAY).await?;
    Ok(won.0)
}

/// Orders the addresses of a name: IPv6 and IPv4 in turn, IPv6 first (RFC 8305).
fn families_in_turn(addrs: impl Iterator<Item = SocketAddr>) -> Vec<SocketAddr> {
    let canonical = addrs.map(|a| SocketAddr::new(a.ip().to_canonical(), a.port()));
    let (v4, v6): (Vec<_>, Vec<_>) = canonical.partition(SocketAddr::is_ipv4);
    let mut out = Vec::new();
    for i in 0..v4.len().max(v6.len()) {
        out.extend(v6.get(i));
        out.extend(v4.get(i));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connmgr::{
        Manager, ManagerOptions, TCP_FIRST_FOR, manager_attempts, manager_forget,
        manager_quic_blocked, manager_tcp_first, new_manager, sweep_tcp_first,
    };
    use crate::connmgr_net::manager_net_changed;
    use crate::dial::dial_fault;
    use crate::identity::{PeerId, Profile, create_identity};
    use std::sync::atomic::{AtomicU64, Ordering::SeqCst};

    /// A proxy takes only TCP: the node does not go past it.
    #[test]
    fn not_past_a_proxy() {
        let quic = QuicDialing {
            from: Arc::new(|_| Err(io::ErrorKind::Other.into())),
            tcp_first: false,
            blocked: None,
        };
        let proxy: ProxySetting = Some(Some("http://proxy.example:3128".into()));
        let relay = create_identity(&[21; 32], Profile::Classic).unwrap();
        let relay = crate::identity::peer_id_text(&relay.peer_id);
        for (text, want) in [
            ("/ip4/203.0.113.1/udp/1/quic-v1", false),
            ("/ip4/127.0.0.1/udp/1/quic-v1", true),
            ("/ip4/203.0.113.1/tcp/1", true),
            (
                &format!("/ip4/203.0.113.1/udp/1/quic-v1/alg-relay/{relay}"),
                false,
            ),
        ] {
            let a = parse_multiaddr(text).unwrap();
            assert_eq!(dial_fault(&a, Some(&quic), &proxy).is_ok(), want, "{text}");
        }
    }

    /// How long TCP begins after QUIC did not get through, and what forgets it (12.1, 13.3, 13.4).
    #[tokio::test]
    async fn tcp_begins_for_a_while() {
        let now = Arc::new(AtomicU64::new(1000));
        let clock = now.clone();
        let id = |n: u8| create_identity(&[n; 32], Profile::Classic).unwrap().peer_id;
        let o = ManagerOptions {
            now: Some(Arc::new(move || clock.load(SeqCst))),
            ..ManagerOptions::default()
        };
        let (m, peer) = (new_manager(id(1), o), id(2));
        let blocked = |m: &Manager, p: &PeerId| {
            manager_quic_blocked(m, p);
            assert!(manager_tcp_first(m, p));
        };
        blocked(&m, &peer);
        assert!(!manager_tcp_first(&m, &id(3)), "another peer");
        let until = 1000 + TCP_FIRST_FOR.as_millis() as u64;
        let kept = manager_attempts(&m, &peer).expect("access names it");
        assert_eq!((kept.dial, kept.tcp_until), (0, Some(until)));
        // another network, where UDP may get through
        manager_net_changed(&m);
        assert!(!manager_tcp_first(&m, &peer));
        // deletion (13.4)
        blocked(&m, &peer);
        assert!(manager_forget(&m, &peer) && !manager_forget(&m, &peer));
        assert!(!manager_tcp_first(&m, &peer));
        // 30 minutes
        blocked(&m, &peer);
        sweep_tcp_first(&m);
        now.store(until - 1, SeqCst);
        assert!(manager_tcp_first(&m, &peer));
        now.store(until, SeqCst);
        assert!(!manager_tcp_first(&m, &peer) && manager_attempts(&m, &peer).is_none());
        sweep_tcp_first(&m);
        assert!(m.tcp_first.lock().unwrap().is_empty());
    }
}
