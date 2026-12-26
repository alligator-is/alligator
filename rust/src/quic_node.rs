//! QUIC in a running node (SPEC 3.2, 11.4, 12.1, PLANUNG QU4h, QU4n): the ports from `"listen"`, the
//! ones to dial from, and the way of a connection. Same behaviour as `go/quic_node.go`.

use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};

use tokio::sync::watch;

use crate::config::NodeConfigFile;
use crate::connmgr::{Manager, manager_quic_blocked, manager_tcp_first};
use crate::identity::PeerId;
use crate::limits::NodeShared;
use crate::pool::local_conn;
use crate::quic::{QuicEndpoint, QuicOptions, open_quic, quic_options, quic_port, stop_quic};
use crate::quic_dial::QuicDialing;
use crate::quic_serve::serve_quic_shared;
use crate::quic_socket::DhtPackets;
use crate::rpc::{RpcConn, rpc_relayed};

/// What a connection runs over: `tcp`, `ws`, `quic`, `local` (11.1) or `relay` (12.3).
pub fn transport_of(c: &RpcConn) -> &'static str {
    if rpc_relayed(c) {
        "relay"
    } else if local_conn(c) {
        "local"
    } else if c.streams.is_some() {
        "quic"
    } else if c.web_socket {
        "ws"
    } else {
        "tcp"
    }
}

/// The UDP ports of a node for QUIC: those it listens on, and more to dial what these do not reach, each
/// opened for the first connection that needs it.
pub(crate) struct QuicPorts {
    seed: [u8; 32],
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    listen: Vec<Arc<QuicEndpoint>>,
    /// by the address they are bound to
    dial: HashMap<IpAddr, Arc<QuicEndpoint>>,
    /// of a closed node: the ports that were open
    closed: Option<Vec<watch::Receiver<()>>>,
}

pub(crate) fn new_quic_ports(seed: [u8; 32]) -> Arc<QuicPorts> {
    let state = Mutex::default();
    Arc::new(QuicPorts { seed, state })
}

fn options(p: &QuicPorts, addr: SocketAddr, listen: bool) -> QuicOptions {
    QuicOptions {
        seed: Some(p.seed),
        ..quic_options(addr, listen)
    }
}

/// The endpoint to dial `to` from.
fn quic_from(p: &QuicPorts, to: SocketAddr) -> io::Result<Arc<QuicEndpoint>> {
    let mut st = p.state.lock().unwrap();
    if st.closed.is_some() {
        return Err(io::ErrorKind::NotConnected.into());
    }
    if let Some(e) = st.listen.iter().find(|e| quic_reaches(e.addr, to)) {
        return Ok(e.clone());
    }
    let at = quic_any_for(to.ip());
    if let Some(e) = st.dial.get(&at) {
        return Ok(e.clone());
    }
    let (e, _) = open_quic(&options(p, SocketAddr::new(at, 0), false))?;
    let e = Arc::new(e);
    st.dial.insert(at, e.clone());
    Ok(e)
}

/// The endpoint the node listens at from which it dials `to`, if there is one.
pub(crate) fn quic_listening(p: &QuicPorts, to: SocketAddr) -> Option<Arc<QuicEndpoint>> {
    let st = p.state.lock().unwrap();
    let e = st.listen.iter().find(|e| quic_reaches(e.addr, to));
    e.filter(|_| st.closed.is_none()).cloned()
}

/// The address to bind to for dialing `ip`: everywhere, but for loopback only there.
pub(crate) fn quic_any_for(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        ip if ip.is_loopback() => ip,
        IpAddr::V4(_) => Ipv4Addr::UNSPECIFIED.into(),
        IpAddr::V6(_) => Ipv6Addr::UNSPECIFIED.into(),
    }
}

/// Can an endpoint bound to `bound` dial `to`? One that is bound to a single address only if the system
/// would take that address too.
fn quic_reaches(bound: SocketAddr, to: SocketAddr) -> bool {
    let (bound, ip) = (bound.ip().to_canonical(), to.ip().to_canonical());
    if bound.is_ipv4() != ip.is_ipv4() {
        return false;
    }
    if bound.is_unspecified() || bound == ip {
        return true;
    }
    let any: IpAddr = match ip {
        IpAddr::V4(_) => Ipv4Addr::UNSPECIFIED.into(),
        IpAddr::V6(_) => Ipv6Addr::UNSPECIFIED.into(),
    };
    let source = || {
        let s = std::net::UdpSocket::bind((any, 0))?;
        s.connect(to)?; // sends nothing
        s.local_addr()
    };
    source().is_ok_and(|a| a.ip().to_canonical() == bound)
}

/// Opens a QUIC address from `"listen"` (`host:port`) and serves it with the limits of 9.2; with the
/// packets for the DHT at this port.
pub(crate) async fn listen_quic(
    p: &QuicPorts,
    addr: &str,
    node: NodeShared,
) -> io::Result<(SocketAddr, DhtPackets)> {
    let mut at = tokio::net::lookup_host(addr).await?;
    let at = at.next().ok_or(io::ErrorKind::AddrNotAvailable)?;
    let (e, dht) = open_quic(&options(p, at, true))?;
    let (bound, e) = (e.addr, Arc::new(e));
    p.state.lock().unwrap().listen.push(e.clone());
    // ends with `stop_quic_ports`
    tokio::spawn(async move { serve_quic_shared(&e, node).await });
    Ok((bound, dht))
}

/// Takes no further connections.
pub(crate) fn stop_quic_ports(p: &QuicPorts) {
    for e in &p.state.lock().unwrap().listen {
        stop_quic(e);
    }
}

/// Lets go of the ports; each is free as soon as the last bytes of its connections have arrived.
pub(crate) fn close_quic_ports(p: &QuicPorts) {
    let mut st = p.state.lock().unwrap();
    if st.closed.is_some() {
        return;
    }
    let mut all = std::mem::take(&mut st.listen);
    all.extend(st.dial.drain().map(|(_, e)| e));
    st.closed = Some(all.iter().map(|e| quic_port(e)).collect());
}

/// Is the node closed, and are its ports free again?
pub(crate) fn quic_ports_ended(p: &QuicPorts) -> bool {
    let st = p.state.lock().unwrap();
    let free = |port: &watch::Receiver<()>| port.has_changed().is_err();
    st.closed.as_ref().is_some_and(|c| c.iter().all(free))
}

/// Does a node with this configuration dial over QUIC? Level 2 of 5.3 has no QUIC.
pub fn config_dials_quic(c: &NodeConfigFile) -> bool {
    c.metadata != 2 && c.connect.as_ref().is_none_or(|k| k.quic)
}

/// Dialing over QUIC without a running node, e.g. for a single command: from ports of its own, opened for
/// the first attempt that needs them. They stay open as long as a connection over them does.
pub fn own_quic_dialing(seed: &[u8; 32]) -> QuicDialing {
    let ports = new_quic_ports(*seed);
    QuicDialing {
        from: Arc::new(move |to| quic_from(&ports, to)),
        tcp_first: false,
        blocked: None,
    }
}

/// How the node dials `peer` over QUIC.
pub(crate) fn quic_dialing(p: &Arc<QuicPorts>, m: &Arc<Manager>, peer: &PeerId) -> QuicDialing {
    let (ports, mgr, blocked) = (p.clone(), m.clone(), peer.clone());
    QuicDialing {
        from: Arc::new(move |to| quic_from(&ports, to)),
        tcp_first: manager_tcp_first(m, peer),
        blocked: Some(Arc::new(move || manager_quic_blocked(&mgr, &blocked))),
    }
}
