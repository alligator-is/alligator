//! Hole punching (SPEC 12.4, PLANUNG 67 step 4b.5, P1–P9): two nodes connected over a relay
//! try a direct connection. A calls `node.nat.punch` at B (both learn each other's
//! candidates, A measures the RTT), then sends `node.nat.sync`; B dials at once, A after
//! RTT/2. Both dial from the port they listen on (TCP simultaneous open). A is the Noise
//! initiator on every new connection, B the responder.

use crate::admin::AdminState;
use crate::cbor::Value;
use crate::limits::{NodeShared, serve_conn};
use crate::multiaddr::{DialTarget, dial_target};
use crate::nat::{is_nat_method, socket_multiaddr};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_FORBIDDEN, CODE_TOO_MANY, Call, CallError, DEFAULT_DRAIN_GRACE,
    GOAWAY_DIRECT, RpcConfig, RpcConn, ServiceMethod, call_error, goaway_rpc, handler,
    notify_handler, remote_addr,
};
use crate::transport::{BoxStream, TransportError, connect_hello_with, tune_tcp};
use crate::{HandshakeConfig, Hello, NodeSetup, Service};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};
use tokio::net::{TcpListener, TcpSocket, TcpStream};
use tokio::sync::mpsc;

/// Default IDs (SPEC 7.1).
pub const NAT_PUNCH_ID: u64 = 61;
/// Default ID of `node.nat.sync` (12.4): NOTIFY that starts the simultaneous dialing.
pub const NAT_SYNC_ID: u64 = 62;
/// At most this many candidates per side (P3).
pub const PUNCH_MAX_ADDRS: usize = 8;
/// Deadline for dialing and handshake of one attempt (P5).
pub const PUNCH_TIMEOUT: Duration = Duration::from_secs(5);
/// Attempts before staying with the relay (P7).
pub const PUNCH_ATTEMPTS: usize = 3;
/// Per caller and minute, and running in the node (P4).
pub const PUNCH_PER_CALLER: usize = 3;
/// At most this many hole punches running at the same time in the node.
pub const PUNCH_PARALLEL: usize = 4;
/// `node.nat.sync` counts only this long after `node.nat.punch` (P4).
pub const PUNCH_SYNC_WINDOW: Duration = Duration::from_secs(10);
const MINUTE: Duration = Duration::from_secs(60);

/// What the node gives the punching: its listeners and how it serves connections. Filled
/// by `run_node` once the listeners are bound.
#[derive(Default)]
pub struct PunchCtx {
    /// bound TCP addresses the node listens on
    pub listen: Mutex<Vec<SocketAddr>>,
    /// public IPs others saw (12.2), e.g. from the relay
    pub observed: Mutex<Vec<IpAddr>>,
    /// weak: the node's methods hold this, and the parts hold them
    pub node: OnceLock<Weak<NodeParts>>,
    state: Mutex<PunchState>,
}

/// The parts of a running node for dialing out (D4) and punching.
pub struct NodeParts {
    pub setup: Arc<NodeSetup>,
    pub service: Arc<Service>,
    pub rpc: Arc<dyn Fn() -> RpcConfig + Send + Sync>,
    pub admin: Arc<AdminState>,
    /// the connection manager of the node (4f.2)
    pub mgr: Arc<crate::connmgr::Manager>,
    /// serves B's new connections like incoming ones (P6)
    pub shared: NodeShared,
    pub features: u64,
    /// hands new network keys over (2.6)
    pub share: Arc<crate::key_share::KeyShare>,
    /// concurrent own attempts and attempts per target IP (4f.4, VM17)
    pub dial_limits: Arc<crate::dial_limits::DialLimits>,
    /// dialing over QUIC (3.2); not with `"connect": {"quic": false}` and in level 2 of 5.3
    pub(crate) quic: Option<Arc<crate::quic_node::QuicPorts>>,
}

#[derive(Default)]
struct PunchState {
    /// per caller: the times of its punches (P4)
    calls: HashMap<Vec<u8>, Vec<Instant>>,
    /// per caller: the candidates of its last punch, when, over which connection
    pending: HashMap<Vec<u8>, (Vec<SocketAddr>, Instant, usize)>,
    running: usize,
}

/// Removes what limits nothing any more (13.3): calls of `node.nat.punch` over a minute old and
/// the candidates of the other side for which `node.nat.sync` comes too late (P4).
pub(crate) fn sweep_punch(ctx: &PunchCtx, now: Instant) {
    drop_punch(&mut ctx.state.lock().unwrap(), now);
}

fn drop_punch(st: &mut PunchState, now: Instant) {
    for ts in st.calls.values_mut() {
        ts.retain(|t| now.duration_since(*t) < MINUTE);
    }
    st.calls.retain(|_, ts| !ts.is_empty());
    st.pending
        .retain(|_, p| now.duration_since(p.1) < PUNCH_SYNC_WINDOW);
}

/// Connections accepted while A punches: (own port, remote) → the attempt waiting for them (P6).
type Waiters = HashMap<(u16, SocketAddr), mpsc::UnboundedSender<TcpStream>>;
fn waiters() -> &'static Mutex<Waiters> {
    static W: OnceLock<Mutex<Waiters>> = OnceLock::new();
    W.get_or_init(Default::default)
}

/// For the accept loop: a connection from a candidate of a running attempt goes to it
/// (`None`); any other comes back.
pub fn punch_take(port: u16, remote: SocketAddr, s: TcpStream) -> Option<TcpStream> {
    let remote = SocketAddr::new(remote.ip().to_canonical(), remote.port());
    let w = waiters().lock().unwrap();
    match w.get(&(port, remote)) {
        Some(tx) => match tx.send(s) {
            Ok(()) => None,
            Err(e) => Some(e.0),
        },
        None => Some(s),
    }
}

/// Listens on `addr`, an IPv6 address only over IPv6 (PLANUNG J1). With `shared` so that a
/// socket can dial from the same port (P5): under Unix with `SO_REUSEPORT`; `SO_REUSEADDR`
/// under Unix always, as the standard library does.
pub fn listen_tcp(addr: SocketAddr, shared: bool) -> std::io::Result<TcpListener> {
    let s = tcp_socket(addr)?;
    // Windows lets the dialing socket share the port only if the listener allows it too
    if shared || cfg!(unix) {
        s.set_reuseaddr(true)?;
    }
    #[cfg(unix)]
    if shared {
        s.set_reuseport(true)?;
    }
    s.bind(addr)?;
    s.listen(1024)
}

/// Listens on `host:port`; with hole punching so that it can dial from the same port (P5).
/// `::` listens only over IPv6, `0.0.0.0` only over IPv4 (PLANUNG J1).
pub(crate) async fn listen_addr(addr: &str, shared: bool) -> std::io::Result<TcpListener> {
    let mut last = std::io::Error::new(std::io::ErrorKind::InvalidInput, "no address");
    for a in tokio::net::lookup_host(addr).await? {
        match listen_tcp(a, shared) {
            Ok(l) => return Ok(l),
            Err(e) => last = e,
        }
    }
    Err(last)
}

/// A TCP socket of the family of `addr`; IPv6 only over IPv6 (`IPV6_V6ONLY`, J1), so that
/// `0.0.0.0` and `::` with the same port do not collide.
fn tcp_socket(addr: SocketAddr) -> std::io::Result<TcpSocket> {
    if addr.is_ipv4() {
        return TcpSocket::new_v4();
    }
    let s = TcpSocket::new_v6()?;
    socket2::SockRef::from(&s).set_only_v6(true)?;
    Ok(s)
}

/// Dials `target` from the own listening address `local` (P5).
async fn dial_from(local: SocketAddr, target: SocketAddr) -> std::io::Result<TcpStream> {
    let s = tcp_socket(target)?;
    s.set_reuseaddr(true)?;
    #[cfg(unix)]
    s.set_reuseport(true)?;
    s.bind(local)?;
    let stream = s.connect(target).await?;
    tune_tcp(&stream);
    Ok(stream)
}

fn link_local(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => a.is_link_local(),
        IpAddr::V6(a) => a.segments()[0] & 0xffc0 == 0xfe80,
    }
}

/// Whether the node itself listens only on loopback (P3).
fn loopback_only(listen: &[SocketAddr]) -> bool {
    !listen.is_empty() && listen.iter().all(|a| a.ip().is_loopback())
}

/// Whether an address may be dialed or offered (P3).
fn allowed(a: &SocketAddr, listen: &[SocketAddr]) -> bool {
    let ip = a.ip().to_canonical();
    a.port() != 0
        && !ip.is_unspecified()
        && !ip.is_multicast()
        && !link_local(&ip)
        && (!ip.is_loopback() || loopback_only(listen))
}

/// The own candidates (P3): listening addresses (interfaces for 0.0.0.0/::) and observed
/// public IPs with each own port; at most 8.
pub fn punch_candidates(listen: &[SocketAddr], observed: &[IpAddr]) -> Vec<SocketAddr> {
    let mut out: Vec<SocketAddr> = Vec::new();
    let mut add = |a: SocketAddr| {
        let a = SocketAddr::new(a.ip().to_canonical(), a.port());
        if allowed(&a, listen) && !out.contains(&a) && out.len() < PUNCH_MAX_ADDRS {
            out.push(a);
        }
    };
    for l in listen {
        if l.ip().is_unspecified() {
            for ip in crate::mdns::local_ips(&l.ip().to_string()) {
                let ip = match ip.len() {
                    4 => IpAddr::from(<[u8; 4]>::try_from(ip.as_slice()).expect("4")),
                    16 => IpAddr::from(<[u8; 16]>::try_from(ip.as_slice()).expect("16")),
                    _ => continue,
                };
                if ip.is_ipv4() == l.is_ipv4() {
                    add(SocketAddr::new(ip, l.port()));
                }
            }
        } else {
            add(*l);
        }
    }
    for ip in observed {
        for l in listen {
            if ip.is_ipv4() == l.is_ipv4() {
                add(SocketAddr::new(*ip, l.port()));
            }
        }
    }
    out
}

/// Reads the candidates of the other side (P3); `None` for a wrong argument.
pub fn punch_targets(v: &Value, listen: &[SocketAddr]) -> Option<Vec<SocketAddr>> {
    let Value::Array(list) = v else { return None };
    if list.is_empty() || list.len() > PUNCH_MAX_ADDRS {
        return None;
    }
    let mut out = Vec::new();
    for x in list {
        let Value::Bytes(b) = x else { return None };
        let Ok(DialTarget::Tcp {
            host,
            port,
            family: None,
        }) = dial_target(b)
        else {
            return None;
        };
        let ip: IpAddr = host.parse().ok()?;
        let a = SocketAddr::new(ip.to_canonical(), port);
        if allowed(&a, listen) && !out.contains(&a) {
            out.push(a);
        }
    }
    Some(out)
}

fn addrs_value(a: &[SocketAddr]) -> Value {
    Value::Array(
        a.iter()
            .map(|x| Value::Bytes(socket_multiaddr(x)))
            .collect(),
    )
}

/// The own listening address to dial `target` from (same family).
fn local_for(listen: &[SocketAddr], target: &SocketAddr) -> Option<SocketAddr> {
    listen
        .iter()
        .find(|l| l.is_ipv4() == target.is_ipv4())
        .copied()
}

fn conn_key(c: &RpcConn) -> usize {
    Arc::as_ptr(c) as usize
}

async fn punch(ctx: Arc<PunchCtx>, call: Call) -> Result<Value, CallError> {
    // only over a connection without IP, i.e. over a relay (P1)
    if remote_addr(&call.conn).is_some() {
        return Err(call_error(CODE_FORBIDDEN, Some("only over a relay")));
    }
    let listen = ctx.listen.lock().unwrap().clone();
    let targets = match call.args.as_slice() {
        [v] => punch_targets(v, &listen),
        _ => None,
    }
    .ok_or_else(|| {
        call_error(
            CODE_BAD_REQUEST,
            Some("a list of 1 to 8 ip4/ip6 tcp multiaddrs"),
        )
    })?;
    let peer = call.peer.clone().map(|p| p.0).unwrap_or_default();
    {
        let mut st = ctx.state.lock().unwrap();
        let now = Instant::now();
        drop_punch(&mut st, now);
        let mine = st.calls.get(&peer).map_or(0, Vec::len);
        if mine >= PUNCH_PER_CALLER || st.running >= PUNCH_PARALLEL {
            return Err(call_error(CODE_TOO_MANY, Some("node.nat.punch")));
        }
        st.calls.entry(peer.clone()).or_default().push(now);
        st.pending
            .insert(peer, (targets, now, conn_key(&call.conn)));
    }
    // B also needs its public IP (D5): ask briefly if none is known yet
    if ctx.observed.lock().unwrap().is_empty()
        && let Some(node) = ctx.node.get().and_then(Weak::upgrade)
    {
        let conns = admin_conns(&node.admin);
        let _ = tokio::time::timeout(Duration::from_secs(2), refresh_observed(&ctx, &conns)).await;
    }
    let observed = ctx.observed.lock().unwrap().clone();
    Ok(addrs_value(&punch_candidates(&listen, &observed)))
}

/// B: dial every candidate of A at once and serve what comes like an incoming connection.
async fn sync(ctx: Arc<PunchCtx>, call: Call) -> Result<Value, CallError> {
    let peer = call.peer.clone().map(|p| p.0).unwrap_or_default();
    let pending = {
        let mut st = ctx.state.lock().unwrap();
        match st.pending.remove(&peer) {
            Some((t, at, key))
                if at.elapsed() < PUNCH_SYNC_WINDOW && key == conn_key(&call.conn) =>
            {
                st.running += 1;
                Some(t)
            }
            _ => None,
        }
    };
    let (Some(targets), Some(node)) = (pending, ctx.node.get().and_then(Weak::upgrade)) else {
        return Ok(Value::Null);
    };
    let listen = ctx.listen.lock().unwrap().clone();
    let tasks: Vec<_> = targets
        .into_iter()
        .filter_map(|t| local_for(&listen, &t).map(|l| (l, t)))
        .map(|(l, t)| {
            let shared = node.shared.clone();
            tokio::spawn(async move {
                if let Ok(Ok(s)) = tokio::time::timeout(PUNCH_TIMEOUT, dial_from(l, t)).await {
                    serve_conn(&shared, Box::new(s), Some(t));
                }
            })
        })
        .collect();
    for t in tasks {
        let _ = t.await;
    }
    ctx.state.lock().unwrap().running -= 1;
    Ok(Value::Null)
}

fn describe(name: &str) -> Value {
    crate::schema::json_value(&match name {
        "node.nat.punch" => serde_json::json!({
            "desc": "exchanges candidates for a direct connection; only over a relay (12.4)",
            "args": {"t": "tuple", "elems": [{"t": "array", "items": {"t": "bytes", "max": 64}, "max": PUNCH_MAX_ADDRS}]},
            "result": {"t": "array", "items": {"t": "bytes"}}, "timeoutS": 10}),
        _ => serde_json::json!({
            "desc": "both sides dial now (12.4)",
            "args": {"t": "tuple", "elems": []}}),
    })
}

/// `node.nat.punch` and `node.nat.sync` (P1) of a node with `"nat"` and a TCP listener.
pub fn punch_methods(ctx: Arc<PunchCtx>) -> Vec<ServiceMethod> {
    let c2 = ctx.clone();
    vec![
        ServiceMethod {
            name: "node.nat.punch".into(),
            id: NAT_PUNCH_ID,
            describe: Some(describe("node.nat.punch")),
            handler: handler(move |call: Call| punch(ctx.clone(), call)),
        },
        ServiceMethod {
            name: "node.nat.sync".into(),
            id: NAT_SYNC_ID,
            describe: Some(describe("node.nat.sync")),
            handler: notify_handler(move |call: Call| sync(c2.clone(), call)),
        },
    ]
}

/// Asks up to 3 peers connected over TCP or QUIC how they see this node (12.2) and keeps the
/// public IPs.
pub async fn refresh_observed(ctx: &PunchCtx, conns: &[RpcConn]) {
    let mut ips = Vec::new();
    for c in conns
        .iter()
        .filter(|c| remote_addr(c).is_some() && !crate::pool::probe_conn(c))
        .take(3)
    {
        if let Ok(Ok(Value::Bytes(b))) =
            tokio::time::timeout(Duration::from_secs(5), crate::guests::ask_observed(c)).await
            && let Ok(DialTarget::Tcp { host, .. } | DialTarget::Quic { host, .. }) =
                dial_target(&b)
            && let Ok(ip) = host.parse::<IpAddr>()
            && crate::lookup::addr_scope(&b) == crate::lookup::SCOPE_PUBLIC
            && !ips.contains(&ip)
        {
            ips.push(ip);
        }
    }
    if !ips.is_empty() {
        *ctx.observed.lock().unwrap() = ips;
    }
}

/// Error of `hole_punch`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PunchError {
    /// the node cannot punch (no TCP listener, not set up)
    NotReady,
    /// the other side does not offer it or refused (code)
    Refused(u64),
    /// no direct connection after 3 attempts
    Failed,
}

/// Removes the waiters of an attempt when it ends.
struct WaitGuard(Vec<(u16, SocketAddr)>);
impl Drop for WaitGuard {
    fn drop(&mut self) {
        let mut w = waiters().lock().unwrap();
        for k in &self.0 {
            w.remove(k);
        }
    }
}

/// A (P5–P7): tries a direct connection to the peer of `relayed` (a connection over a
/// relay), at most 3 times. On success it returns the direct connection and closes the
/// relayed one gracefully.
pub async fn hole_punch(ctx: &PunchCtx, relayed: &RpcConn) -> Result<RpcConn, PunchError> {
    let node = ctx.node.get().and_then(Weak::upgrade);
    let node = node.ok_or(PunchError::NotReady)?;
    let listen = ctx.listen.lock().unwrap().clone();
    if listen.is_empty() {
        return Err(PunchError::NotReady);
    }
    let peer = relayed.peer.clone().ok_or(PunchError::NotReady)?;
    if ctx.observed.lock().unwrap().is_empty() {
        refresh_observed(ctx, &admin_conns(&node.admin)).await;
    }
    for _ in 0..PUNCH_ATTEMPTS {
        let own = punch_candidates(&listen, &ctx.observed.lock().unwrap().clone());
        let t0 = Instant::now();
        let answer = crate::rpc::invoke_name(relayed, "node.nat.punch", vec![addrs_value(&own)])
            .await
            .map_err(|e| PunchError::Refused(e.code))?;
        let rtt = t0.elapsed();
        let Some(targets) = punch_targets(&answer, &listen) else {
            return Err(PunchError::Failed);
        };
        let pairs: Vec<(SocketAddr, SocketAddr)> = targets
            .iter()
            .filter_map(|t| local_for(&listen, t).map(|l| (l, *t)))
            .collect();
        let (tx, mut rx) = mpsc::unbounded_channel::<TcpStream>();
        let _guard = {
            let mut w = waiters().lock().unwrap();
            let keys: Vec<(u16, SocketAddr)> = pairs.iter().map(|(l, t)| (l.port(), *t)).collect();
            for k in &keys {
                w.insert(*k, tx.clone());
            }
            WaitGuard(keys)
        };
        if crate::api::notify(relayed, "node.nat.sync", vec![])
            .await
            .is_err()
        {
            continue;
        }
        tokio::time::sleep(rtt / 2).await;
        for (l, t) in pairs.clone() {
            let tx = tx.clone();
            tokio::spawn(async move {
                if let Ok(Ok(s)) = tokio::time::timeout(PUNCH_TIMEOUT, dial_from(l, t)).await {
                    let _ = tx.send(s);
                }
            });
        }
        drop(tx);
        let deadline = tokio::time::sleep(PUNCH_TIMEOUT);
        tokio::pin!(deadline);
        let (won_tx, mut won_rx) = mpsc::unbounded_channel();
        let mut handshakes = 0usize;
        let mut streams_open = true;
        let won = loop {
            tokio::select! {
                s = rx.recv(), if streams_open => match s {
                    Some(s) => {
                        handshakes += 1;
                        let (won_tx, peer, node_hs, hello) =
                            (won_tx.clone(), peer.clone(), node.setup.handshake, own_hello(&node, &peer));
                        tokio::spawn(async move {
                            let r = initiate(s, &node_hs, &peer, &hello).await;
                            let _ = won_tx.send(r);
                        });
                    }
                    None => streams_open = false,
                },
                r = won_rx.recv(), if handshakes > 0 => {
                    handshakes -= 1;
                    if let Some(Ok(sc)) = r {
                        break Some(sc);
                    }
                }
                _ = &mut deadline => break None,
            }
        };
        if let Some(sc) = won {
            // later winners are closed when their task's sender is gone
            let conn = crate::run::adopt(&node, sc);
            // calls still running over the relay finish first (5.2, 12.4)
            goaway_rpc(relayed, GOAWAY_DIRECT, DEFAULT_DRAIN_GRACE, None);
            return Ok(conn);
        }
    }
    Err(PunchError::Failed)
}

/// All connections the node tracks (in `admin.peers`).
fn admin_conns(a: &AdminState) -> Vec<RpcConn> {
    a.conns
        .lock()
        .unwrap()
        .conns
        .iter()
        .map(|r| r.conn.clone())
        .collect()
}

/// The own HELLO for a connection to `peer` with the tokens from `held/` that may apply
/// there, at most 8 (U4, D4; SPEC 8.7, PLANUNG EL26).
pub(crate) fn own_hello(node: &NodeParts, peer: &crate::PeerId) -> Hello {
    Hello {
        features: node.features,
        token_refs: crate::access::token_refs_of(&crate::invites::held_for(&node.setup, peer)),
        manifest_hash: node.service.manifest_hash.clone(),
        ..Hello::default()
    }
}

/// A is the Noise initiator on a new connection (P6).
async fn initiate(
    s: TcpStream,
    hs: &HandshakeConfig<'static>,
    peer: &crate::PeerId,
    hello: &Hello,
) -> Result<crate::transport::SecureConn, TransportError> {
    let addr = s.peer_addr().ok();
    let cell = Mutex::new(Some(Box::new(s) as BoxStream));
    let cfg = HandshakeConfig {
        remote: Some(peer),
        ..*hs
    };
    let r = tokio::time::timeout(
        PUNCH_TIMEOUT,
        connect_hello_with(
            || {
                let s = cell.lock().unwrap().take();
                async move { s.map(|s| (s, addr)).ok_or(TransportError::Connection) }
            },
            &cfg,
            hello,
        ),
    )
    .await;
    r.unwrap_or(Err(TransportError::Handshake))
}

/// Whether a method name belongs to the hole punching (12.4); the same names as
/// `is_nat_method`.
pub fn is_punch_method(name: &str) -> bool {
    is_nat_method(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    // PV24: a call goes a minute after it, candidates with the time for node.nat.sync.
    #[test]
    fn sweep_of_the_punches() {
        let start = Instant::now();
        let at = |s: u64| start + Duration::from_secs(s);
        let ctx = PunchCtx::default();
        {
            let mut st = ctx.state.lock().unwrap();
            st.calls.insert(b"old".to_vec(), vec![at(0)]);
            st.calls.insert(b"both".to_vec(), vec![at(0), at(30)]);
            st.pending.insert(b"old".to_vec(), (vec![], at(50), 0));
            st.pending.insert(b"new".to_vec(), (vec![], at(51), 0));
        }
        sweep_punch(&ctx, at(60));
        let st = ctx.state.lock().unwrap();
        assert_eq!(st.calls, HashMap::from([(b"both".to_vec(), vec![at(30)])]));
        assert_eq!(st.pending.keys().collect::<Vec<_>>(), [b"new"]);
    }
}
