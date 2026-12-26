//! Hole punching (SPEC 12.4, PLANUNG 67 step 4b.5, P1–P9): two nodes connected over a relay
//! try a direct connection. A calls `node.nat.punch` at B (both learn each other's
//! candidates, A measures the RTT), then sends `node.nat.sync`; B dials at once, A after
//! RTT/2. Both dial from the port they listen on (TCP simultaneous open). A is the Noise
//! initiator on every new connection, B the responder. With QUIC only A dials (`quic_punch.rs`).

use crate::admin::AdminState;
use crate::cbor::Value;
use crate::limits::{NodeShared, serve_conn};
use crate::nat::is_nat_method;
use crate::quic::dial_quic;
use crate::quic_node::{QuicPorts, quic_listening};
use crate::quic_punch::{
    PUNCH_SEEN_FOR, PUNCH_TCP_AFTER, PunchAddrs, PunchSeen, ask_seen, punch_direct, punch_loopback,
    punch_open, punch_own, punch_value, quic_target, tcp_target,
};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_FORBIDDEN, CODE_TOO_MANY, Call, CallError, DEFAULT_DRAIN_GRACE,
    GOAWAY_DIRECT, RpcConfig, RpcConn, ServiceMethod, call_error, goaway_rpc, handler,
    notify_handler, remote_addr,
};
use crate::transport::{BoxStream, SecureConn, TransportError, connect_hello_with, tune_tcp};
use crate::{FEATURE_QUIC, HandshakeConfig, Hello, NodeSetup, Service};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};
use tokio::net::{TcpListener, TcpSocket, TcpStream};
use tokio::sync::mpsc;
use tokio::task::JoinSet;

/// Default IDs (SPEC 7.1).
pub const NAT_PUNCH_ID: u64 = 61;
/// Default ID of `node.nat.sync` (12.4): NOTIFY that starts the simultaneous dialing.
pub const NAT_SYNC_ID: u64 = 62;
/// At most this many candidates per side and transport (P3).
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
    /// bound addresses the node listens on
    pub listen: Mutex<PunchAddrs>,
    /// how others see the node (12.2), e.g. the relay
    pub observed: Mutex<PunchSeen>,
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
    pending: HashMap<Vec<u8>, (PunchAddrs, Instant, usize)>,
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
pub(crate) fn loopback_only(listen: &[SocketAddr]) -> bool {
    !listen.is_empty() && listen.iter().all(|a| a.ip().is_loopback())
}

/// Whether an address may be dialed or offered (P3); `loopback`: the node listens only there.
fn allowed(a: &SocketAddr, loopback: bool) -> bool {
    let ip = a.ip().to_canonical();
    a.port() != 0
        && !ip.is_unspecified()
        && !ip.is_multicast()
        && !link_local(&ip)
        && (!ip.is_loopback() || loopback)
}

/// The own candidates (P3): listening addresses (interfaces for 0.0.0.0/::) and observed
/// public IPs with each own port; at most 8.
pub fn punch_candidates(listen: &[SocketAddr], observed: &[IpAddr]) -> Vec<SocketAddr> {
    punch_candidates_with(listen, &[], observed, loopback_only(listen))
}

/// `punch_candidates` with others before them.
pub(crate) fn punch_candidates_with(
    listen: &[SocketAddr],
    before: &[SocketAddr],
    observed: &[IpAddr],
    loopback: bool,
) -> Vec<SocketAddr> {
    let mut out: Vec<SocketAddr> = Vec::new();
    let mut add = |a: SocketAddr| {
        let a = SocketAddr::new(a.ip().to_canonical(), a.port());
        if allowed(&a, loopback) && !out.contains(&a) && out.len() < PUNCH_MAX_ADDRS {
            out.push(a);
        }
    };
    for a in before {
        add(*a);
    }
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

/// Reads the candidates of the other side (P3); `None` for a wrong argument. Addresses for QUIC
/// are one unless this node has said that it can do that (`FEATURE_QUIC`).
pub fn punch_targets(v: &Value, listen: &PunchAddrs, quic: bool) -> Option<PunchAddrs> {
    let Value::Array(list) = v else { return None };
    if list.is_empty() {
        return None;
    }
    let loopback = punch_loopback(listen);
    let mut out = PunchAddrs::default();
    let mut count = [0; 2];
    for x in list {
        let Value::Bytes(b) = x else { return None };
        let over_quic = quic_target(b).filter(|_| quic);
        let a = over_quic.or_else(|| tcp_target(b))?;
        let (to, n) = match over_quic {
            Some(_) => (&mut out.quic, &mut count[1]),
            None => (&mut out.tcp, &mut count[0]),
        };
        *n += 1;
        if *n > PUNCH_MAX_ADDRS {
            return None;
        }
        if allowed(&a, loopback) && !to.contains(&a) {
            to.push(a);
        }
    }
    Some(out)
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
    let node = ctx.node.get().and_then(Weak::upgrade);
    let quic = node.as_ref().is_some_and(|n| n.quic.is_some());
    let targets = match call.args.as_slice() {
        [v] => punch_targets(v, &listen, quic),
        _ => None,
    }
    .ok_or_else(|| {
        call_error(
            CODE_BAD_REQUEST,
            Some("a list of 1 to 8 ip4/ip6 tcp multiaddrs"),
        )
    })?;
    let quic = !targets.quic.is_empty();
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
    // B also needs its public address (D5)
    let seen = seen_now(&ctx, node.as_deref(), Duration::from_secs(2)).await;
    Ok(punch_value(&punch_own(&listen, &seen, quic)))
}

/// B: dial every candidate of A at once and serve what comes like an incoming connection. Over QUIC only
/// A dials, B lets it in.
async fn sync(ctx: Arc<PunchCtx>, call: Call) -> Result<Value, CallError> {
    let Some(peer) = call.peer.clone() else {
        return Ok(Value::Null);
    };
    let pending = {
        let mut st = ctx.state.lock().unwrap();
        match st.pending.remove(&peer.0) {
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
    let listen = ctx.listen.lock().unwrap().tcp.clone();
    let mut tasks = Vec::new();
    for t in targets.quic {
        let from = |p: &Arc<QuicPorts>| quic_listening(p, t).map(|_| p.clone());
        if let Some(ports) = node.quic.as_ref().and_then(from) {
            let (mgr, peer) = (node.mgr.clone(), peer.clone());
            tasks.push(tokio::spawn(async move {
                let open = punch_open(&ports, &mgr, &peer, t);
                let _ = tokio::time::timeout(PUNCH_TIMEOUT, open).await;
            }));
        }
    }
    let quic = !tasks.is_empty();
    for t in targets.tcp {
        let Some(l) = local_for(&listen, &t) else {
            continue;
        };
        let (shared, mgr, peer) = (node.shared.clone(), node.mgr.clone(), peer.clone());
        tasks.push(tokio::spawn(async move {
            if quic {
                tokio::time::sleep(PUNCH_TCP_AFTER).await;
                if punch_direct(&mgr, &peer) {
                    return;
                }
            }
            if let Ok(Ok(s)) = tokio::time::timeout(PUNCH_TIMEOUT, dial_from(l, t)).await {
                serve_conn(&shared, Box::new(s), Some(t));
            }
        }));
    }
    drop(node);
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
            "args": {"t": "tuple", "elems": [{"t": "array", "items": {"t": "bytes", "max": 64}, "max": 2 * PUNCH_MAX_ADDRS}]},
            "result": {"t": "array", "items": {"t": "bytes"}}, "timeoutS": 10}),
        _ => serde_json::json!({
            "desc": "both sides dial now (12.4)",
            "args": {"t": "tuple", "elems": []}}),
    })
}

/// `node.nat.punch` and `node.nat.sync` (P1) of a node with `"nat"` that listens for TCP or QUIC.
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

/// How others see this node: asked again when it is over a minute old, for at most `limit`.
async fn seen_now(ctx: &PunchCtx, node: Option<&NodeParts>, limit: Duration) -> PunchSeen {
    let seen = ctx.observed.lock().unwrap().clone();
    let Some(node) = node else { return seen };
    if seen.at.is_some_and(|t| t.elapsed() < PUNCH_SEEN_FOR) {
        return seen;
    }
    let listen = ctx.listen.lock().unwrap().quic.clone();
    let now = ask_seen(&admin_conns(&node.admin), &listen, limit).await;
    if now.ips.is_empty() {
        return seen;
    }
    *ctx.observed.lock().unwrap() = now.clone();
    now
}

/// Error of `hole_punch`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PunchError {
    /// the node cannot punch (no listener for TCP or QUIC, not set up)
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
    // addresses for QUIC only to a node that knows them, others answer 400
    let hello = relayed.remote_hello.as_ref();
    let knows = hello.is_some_and(|h| h.features & FEATURE_QUIC != 0);
    let quic = node.quic.is_some() && knows;
    if listen.tcp.is_empty() && (listen.quic.is_empty() || !quic) {
        return Err(PunchError::NotReady);
    }
    let peer = relayed.peer.clone().ok_or(PunchError::NotReady)?;
    for _ in 0..PUNCH_ATTEMPTS {
        let seen = seen_now(ctx, Some(&node), Duration::from_secs(5)).await;
        let own = punch_value(&punch_own(&listen, &seen, quic));
        let t0 = Instant::now();
        let answer = crate::rpc::invoke_name(relayed, "node.nat.punch", vec![own])
            .await
            .map_err(|e| PunchError::Refused(e.code))?;
        let rtt = t0.elapsed();
        let Some(targets) = punch_targets(&answer, &listen, quic) else {
            return Err(PunchError::Failed);
        };
        if let Some(sc) = punch_once(&node, relayed, &peer, &listen.tcp, targets, rtt).await {
            let conn = crate::run::adopt(&node, sc);
            // calls still running over the relay finish first (5.2, 12.4)
            goaway_rpc(relayed, GOAWAY_DIRECT, DEFAULT_DRAIN_GRACE, None);
            return Ok(conn);
        }
    }
    Err(PunchError::Failed)
}

/// One attempt: the first connection that works. What the others have begun ends with it.
async fn punch_once(
    node: &Arc<NodeParts>,
    relayed: &RpcConn,
    peer: &crate::PeerId,
    listen: &[SocketAddr],
    targets: PunchAddrs,
    rtt: Duration,
) -> Option<SecureConn> {
    let reaches = |p: &Arc<QuicPorts>, t: &SocketAddr| quic_listening(p, *t).is_some();
    let quic: Vec<(Arc<QuicPorts>, SocketAddr)> = targets
        .quic
        .iter()
        .filter_map(|t| node.quic.clone().filter(|p| reaches(p, t)).map(|p| (p, *t)))
        .collect();
    let pairs: Vec<(SocketAddr, SocketAddr)> = targets
        .tcp
        .iter()
        .filter_map(|t| local_for(listen, t).map(|l| (l, *t)))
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
    if quic.is_empty() && pairs.is_empty() {
        return None;
    }
    let started = crate::api::notify(relayed, "node.nat.sync", vec![]).await;
    started.ok()?;
    tokio::time::sleep(rtt / 2).await;
    let hello = Arc::new(own_hello(node, peer));
    let hs = node.setup.handshake;
    let after = match quic.is_empty() {
        true => Duration::ZERO,
        false => PUNCH_TCP_AFTER,
    };
    let mut attempts: JoinSet<Option<SecureConn>> = JoinSet::new();
    for (ports, t) in quic {
        let (peer, hello) = (peer.clone(), hello.clone());
        attempts.spawn(async move {
            let e = quic_listening(&ports, t)?;
            let cfg = HandshakeConfig {
                remote: Some(&peer),
                ..hs
            };
            Some(dial_quic(&e, t, &cfg, &hello).await.ok()?.control)
        });
    }
    for (l, t) in pairs {
        let tx = tx.clone();
        attempts.spawn(async move {
            tokio::time::sleep(after).await;
            if let Ok(s) = dial_from(l, t).await {
                let _ = tx.send(s);
            }
            None
        });
    }
    let won = async {
        loop {
            tokio::select! {
                Some(s) = rx.recv() => {
                    let (peer, hello) = (peer.clone(), hello.clone());
                    attempts.spawn(async move { initiate(s, &hs, &peer, &hello).await.ok() });
                }
                Some(r) = attempts.join_next(), if !attempts.is_empty() => {
                    if let Ok(Some(sc)) = r {
                        return sc;
                    }
                }
            }
        }
    };
    // `tx` lives until here, so there is always something to wait for
    tokio::time::timeout(PUNCH_TIMEOUT, won).await.ok()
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
) -> Result<SecureConn, TransportError> {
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
            st.pending
                .insert(b"old".to_vec(), (PunchAddrs::default(), at(50), 0));
            st.pending
                .insert(b"new".to_vec(), (PunchAddrs::default(), at(51), 0));
        }
        sweep_punch(&ctx, at(60));
        let st = ctx.state.lock().unwrap();
        assert_eq!(st.calls, HashMap::from([(b"both".to_vec(), vec![at(30)])]));
        assert_eq!(st.pending.keys().collect::<Vec<_>>(), [b"new"]);
    }
}
