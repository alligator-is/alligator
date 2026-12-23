//! The own DHT of a running node (SPEC 2.3, 11.4, PLANUNG DH2, DH3): what `"dht"` in node.json
//! means for the UDP service in `dht_service`: role, addresses, port and limits. Part of `run`.
//! Same rules as `js/src/dht-node.ts` and `go/dht_node.go`.

use std::net::SocketAddr;
use std::sync::Arc;

use crate::config::{NodeConfigFile, limit};
use crate::dht_guard::DhtGuardLimits;
use crate::dht_service::{
    DhtService, DhtServiceOptions, dht_listen_ips, dht_service_options, start_dht,
};
use crate::identity::{Identity, create_identity};
use crate::mdns::net_key;
use crate::reach::REACH_PUBLIC;

/// Starts the DHT of the node: `bound` are its TCP addresses (not WebSocket), `reach` its
/// reachability (13.2). `None` with `"dht": false`: then there is no UDP socket.
///
/// - `client`: any port. `server` and `auto`: `port`, by default the number of the first TCP
///   address; if that one is not available for UDP, any (`port_taken`).
/// - `auto` is server while the node is reachable from outside, with `"scope": "lan"` always. It
///   keeps its port in both roles. Without a port it stays client.
pub fn start_node_dht(
    c: &NodeConfigFile,
    identity: &Identity,
    bound: &[SocketAddr],
    reach: impl Fn() -> &'static str + Send + Sync + 'static,
) -> Result<Option<Arc<DhtService>>, String> {
    let d = &c.dht;
    if !d.on {
        return Ok(None);
    }
    if d.verify {
        return Err("DHT: \"dht.verify\" is not available yet; without it the node would take contacts that have shown no token".into());
    }
    let tcp_port = bound.first().map(SocketAddr::port);
    let port = match d.mode.as_str() {
        "client" => 0,
        _ => d.port.or(tcp_port).unwrap_or(0),
    };
    if d.mode == "server" && port == 0 {
        return Err(
            "DHT: a server needs a UDP port: set \"dht.port\" or a TCP address in \"listen\""
                .into(),
        );
    }
    let always = d.mode == "server" || d.scope == "lan";
    let of = |name: &str| limit(&c.limits, name) as usize;
    let own = create_identity(&identity.seed, identity.profile).map_err(|e| e.to_string())?;
    start_dht(DhtServiceOptions {
        ips: dht_listen_ips(bound.iter().map(SocketAddr::ip)),
        port,
        or_any_port: d.port.is_none(),
        server: Arc::new(move || port != 0 && (always || reach() == REACH_PUBLIC)),
        tcp_port,
        lan: d.scope == "lan",
        per_subnet: d.per_subnet.into(),
        limits: DhtGuardLimits {
            requests_per_ip: of("dhtRequestsPerIp"),
            stores_per_ip: of("dhtStoresPerIp"),
            ..DhtGuardLimits::default()
        },
        entries: of("dhtEntries"),
        ..dht_service_options(own, net_key(&c.app_key))
    })
    .map(Some)
}
