//! Which addresses the other side of a connection over QUIC has proven to have (SPEC 12.1, PLANUNG QU6c). s2n-quic
//! goes on with a new address as soon as a valid packet comes from it, and checks it then. A packet that
//! somebody has sent on with a forged sender would do for that, so nothing may be decided on such an address, e.g.
//! whom `node.nat.dialback` calls back. quic-go only changes after the check, so Go needs none of this.

use s2n_quic::provider::event::events::{PathChallengeStatus, PathChallengeUpdated, SocketAddress};
use s2n_quic::provider::event::{ConnectionInfo, ConnectionMeta, Subscriber};
use std::net::{IpAddr, SocketAddr};

/// More paths than s2n-quic keeps of one connection.
const MAX_PROVEN: usize = 8;

/// The addresses that have answered a check, the newest last; without that of the handshake.
#[derive(Default)]
pub(crate) struct Proven(Vec<SocketAddr>);

/// Notes them for each connection.
pub(crate) struct ProvenPaths;

impl Subscriber for ProvenPaths {
    type ConnectionContext = Proven;

    fn create_connection_context(&mut self, _: &ConnectionMeta, _: &ConnectionInfo) -> Proven {
        Proven::default()
    }

    fn on_path_challenge_updated(
        &mut self,
        proven: &mut Proven,
        _: &ConnectionMeta,
        e: &PathChallengeUpdated,
    ) {
        if matches!(
            e.path_challenge_status,
            PathChallengeStatus::Validated { .. }
        ) {
            note(proven, address(&e.path.remote_addr));
        }
    }
}

fn address(a: &SocketAddress) -> Option<SocketAddr> {
    match a {
        SocketAddress::IpV4 { ip, port, .. } => Some((IpAddr::from(**ip), *port).into()),
        SocketAddress::IpV6 { ip, port, .. } => Some((IpAddr::from(**ip), *port).into()),
        _ => None,
    }
}

fn note(p: &mut Proven, a: Option<SocketAddr>) {
    let Some(a) = a else { return };
    p.0.retain(|x| *x != a);
    p.0.push(a);
    if p.0.len() > MAX_PROVEN {
        p.0.remove(0);
    }
}

/// `now` if it is proven, otherwise the last address that is; `first`: that of the handshake.
pub(crate) fn proven_address(
    p: &Proven,
    first: Option<SocketAddr>,
    now: SocketAddr,
) -> Option<SocketAddr> {
    if first == Some(now) || p.0.contains(&now) {
        return Some(now);
    }
    p.0.last().copied().or(first)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_is_proven() {
        let a = |port: u16| SocketAddr::from(([192, 0, 2, 1], port));
        let mut p = Proven::default();
        assert_eq!(proven_address(&p, Some(a(1)), a(1)), Some(a(1)));
        assert_eq!(
            proven_address(&p, Some(a(1)), a(2)),
            Some(a(1)),
            "not proven"
        );
        note(&mut p, Some(a(2)));
        assert_eq!(proven_address(&p, Some(a(1)), a(2)), Some(a(2)));
        assert_eq!(
            proven_address(&p, Some(a(1)), a(3)),
            Some(a(2)),
            "the last one"
        );
        assert_eq!(
            proven_address(&p, Some(a(1)), a(1)),
            Some(a(1)),
            "back again"
        );
        (10..30).for_each(|port| note(&mut p, Some(a(port))));
        assert_eq!(p.0.len(), MAX_PROVEN);
    }
}
