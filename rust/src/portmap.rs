//! Port mapping (SPEC 13.2, PLANUNG 67 step 4b.6, D7): with `"portMapping": true` the node asks
//! the router per UPnP-IGD for a TCP forwarding of its own port (external port = own port,
//! 1 h, renewed after 30 min, deleted at the end). The external address becomes a candidate
//! for the reachability check (E2); it is published only after the dialbacks.

use igd_next::aio::Gateway;
use igd_next::aio::tokio::{Tokio, search_gateway};
use igd_next::{PortMappingProtocol, SearchOptions};
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Lifetime of a forwarding (D7).
pub const PORT_MAP_LEASE: Duration = Duration::from_secs(3600);
/// Renew after this long.
pub const PORT_MAP_RENEW: Duration = Duration::from_secs(1800);
/// After a failure (no gateway, refused) try again after this long.
pub const PORT_MAP_RETRY: Duration = Duration::from_secs(300);
/// Deadline for discovery and one request.
pub const PORT_MAP_TIMEOUT: Duration = Duration::from_secs(5);

/// The external addresses of the forwardings (binary multiaddrs) and the gateway that holds them.
#[derive(Default)]
pub struct PortMapper {
    addrs: Mutex<Vec<Vec<u8>>>,
    held: Mutex<Option<(Gateway<Tokio>, Vec<u16>)>>,
}

impl PortMapper {
    /// The external addresses of the current forwardings as binary multiaddrs; empty
    /// without a forwarding.
    pub fn mapped(&self) -> Vec<Vec<u8>> {
        self.addrs.lock().unwrap().clone()
    }
}

/// Deletes the forwardings (at the end of the node, D7); at most `PORT_MAP_TIMEOUT` per port.
pub async fn port_map_release(m: &PortMapper) {
    let held = m.held.lock().unwrap().take();
    m.addrs.lock().unwrap().clear();
    if let Some((g, ports)) = held {
        for p in ports {
            let _ =
                tokio::time::timeout(PORT_MAP_TIMEOUT, g.remove_port(PortMappingProtocol::TCP, p))
                    .await;
        }
    }
}

/// Own IP towards the gateway: a UDP socket "connected" to it sends nothing.
fn local_ip(gw: SocketAddr) -> Option<IpAddr> {
    let s = std::net::UdpSocket::bind(if gw.is_ipv4() { "0.0.0.0:0" } else { "[::]:0" }).ok()?;
    s.connect(gw).ok()?;
    Some(s.local_addr().ok()?.ip())
}

async fn find_gateway() -> Option<Gateway<Tokio>> {
    let mut opts = SearchOptions::default();
    opts.timeout = Some(PORT_MAP_TIMEOUT);
    opts.single_search_timeout = Some(PORT_MAP_TIMEOUT);
    search_gateway(opts).await.ok()
}

/// Asks for a forwarding of each port; returns the external addresses.
async fn map_once(g: &Gateway<Tokio>, ports: &[u16]) -> Vec<Vec<u8>> {
    let Some(local) = local_ip(g.addr) else {
        return Vec::new();
    };
    let ext = tokio::time::timeout(PORT_MAP_TIMEOUT, g.get_external_ip())
        .await
        .ok()
        .and_then(|r| r.ok());
    let mut out = Vec::new();
    for &p in ports {
        let added = tokio::time::timeout(
            PORT_MAP_TIMEOUT,
            g.add_port(
                PortMappingProtocol::TCP,
                p,
                SocketAddr::new(local, p),
                PORT_MAP_LEASE.as_secs() as u32,
                "alligator",
            ),
        )
        .await;
        if !matches!(added, Ok(Ok(()))) {
            continue;
        }
        if let Some(ip) = ext {
            let ip = match ip {
                IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
                v4 => v4,
            };
            let proto = if ip.is_ipv4() { "ip4" } else { "ip6" };
            if let Ok(a) = crate::multiaddr::parse_multiaddr(&format!("/{proto}/{ip}/tcp/{p}")) {
                out.push(a);
            }
        }
    }
    out
}

/// Keeps the forwardings while the task runs; `port_map_release` deletes them.
pub async fn port_map_loop(m: Arc<PortMapper>, ports: Vec<u16>) {
    let mut gw: Option<Gateway<Tokio>> = None;
    loop {
        let mut wait = PORT_MAP_RETRY;
        if gw.is_none() {
            gw = find_gateway().await;
        }
        if let Some(g) = &gw {
            let addrs = map_once(g, &ports).await;
            let ok = !addrs.is_empty();
            *m.addrs.lock().unwrap() = addrs;
            if ok {
                *m.held.lock().unwrap() = Some((g.clone(), ports.clone()));
                wait = PORT_MAP_RENEW;
            } else {
                gw = None; // look again next time
            }
        }
        tokio::time::sleep(wait).await;
    }
}
