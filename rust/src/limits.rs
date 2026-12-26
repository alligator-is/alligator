//! Limits for connections (SPEC 9.2) and a listening node.

use crate::audit::{audit, now_ms};
use crate::hello::Hello;
use crate::identity::PeerId;
use crate::noise::HandshakeConfig;
use crate::quic::{QuicIncoming, accept_quic_hello};
use crate::rpc::{RpcConfig, RpcConn, Service, rpc_done, serve_rpc};
use crate::transport::{AcceptOptions, BoxStream, RefsFor, accept_hello_stream_for};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;

/// Limits for incoming connections and handshakes (SPEC 9.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// connections in total
    pub total: usize,
    /// connections per peer ID
    pub per_peer: usize,
    /// connections per IPv4 address or IPv6 /64
    pub per_ip: usize,
    /// concurrently running handshakes
    pub handshakes: usize,
    /// new handshakes per IP and second
    pub handshake_rate: usize,
    /// fetches of the static key per IP and minute (Q9)
    pub key_fetches_per_ip: usize,
}

/// Recommendations from SPEC 9.2.
pub const DEFAULT_LIMITS: Limits = Limits {
    total: 1024,
    per_peer: 4,
    per_ip: 16,
    handshakes: 64,
    handshake_rate: 10,
    key_fetches_per_ip: KEY_FETCHES_PER_IP,
};

/// Counters of a [`Gate`]: connections in total, per IP and per peer, running
/// handshakes and the handshake rate per IP.
pub struct GateState {
    total: usize,
    handshakes: usize,
    per_ip: HashMap<Vec<u8>, usize>,
    per_peer: HashMap<PeerId, usize>,
    rate: HashMap<Vec<u8>, (Instant, usize)>,
    /// fetches of the static key per IP within the last minute (9.2, Q9)
    key_fetches: HashMap<Vec<u8>, Vec<Instant>>,
}

/// Default of `limits.keyFetchesPerIp`: fetches of the static key (4.1) per IP and minute
/// (9.2, PLANUNG Q9).
pub const KEY_FETCHES_PER_IP: usize = 10;
/// Window of `key_fetches_per_ip`: one minute.
pub const KEY_FETCH_WINDOW: Duration = Duration::from_secs(60);
/// Window of `handshake_rate` (9.2).
const HANDSHAKE_RATE_WINDOW: Duration = Duration::from_secs(1);
/// How often counters per IP that limit nothing any more are removed (13.3, PLANUNG PV19).
pub const COUNTER_SWEEP: Duration = Duration::from_secs(60);

/// Applies [`Limits`] to incoming connections; shared by all connections of a listener.
pub struct Gate {
    pub limits: Limits,
    state: Mutex<GateState>,
}

/// A connection admitted by [`admit_conn`]; give it back with [`release_conn`].
#[derive(Debug)]
pub struct Admission {
    ip: Vec<u8>,
    peer: Option<PeerId>,
    handshake: bool,
    released: bool,
}

/// Creates a gate with these limits and no connections.
pub fn create_gate(limits: Limits) -> Gate {
    Gate {
        limits,
        state: Mutex::new(GateState {
            total: 0,
            handshakes: 0,
            per_ip: HashMap::new(),
            per_peer: HashMap::new(),
            rate: HashMap::new(),
            key_fetches: HashMap::new(),
        }),
    }
}

/// Removes the counters per IP that limit nothing any more, because their window is over (13.3):
/// handshakes per second and fetches of the static key. Whoever is limited now stays limited.
pub fn sweep_gate(g: &Gate, now: Instant) {
    sweep_state(&mut g.state.lock().unwrap(), now);
}

fn sweep_state(st: &mut GateState, now: Instant) {
    st.rate
        .retain(|_, (start, _)| now.duration_since(*start) < HANDSHAKE_RATE_WINDOW);
    st.key_fetches
        .retain(|_, ts| ts.iter().any(|t| now.duration_since(*t) < KEY_FETCH_WINDOW));
}

/// Calls `sweep` again and again after `every`, normally [`COUNTER_SWEEP`], so that no counter
/// keeps an IP address until the restart (13.3). Ends when the future is dropped.
pub(crate) async fn counter_sweep(every: Duration, sweep: impl Fn()) {
    loop {
        tokio::time::sleep(every).await;
        sweep();
    }
}

/// Sweeps the counters of a listener as long as `accept` runs.
pub(crate) async fn with_sweep(gate: &Gate, every: Duration, accept: impl Future<Output = ()>) {
    tokio::select! {
        () = accept => {}
        () = counter_sweep(every, || sweep_gate(gate, Instant::now())) => {}
    }
}

/// IPv4 address or /64 prefix of an IPv6 address.
pub fn ip_key(ip: IpAddr) -> Vec<u8> {
    match ip {
        IpAddr::V4(v4) => v4.octets().to_vec(),
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => v4.octets().to_vec(),
            None => v6.octets()[..8].to_vec(),
        },
    }
}

/// Before the handshake: total, per IP, running handshakes, rate per IP. `None` = close
/// at once. The local transport (11.1) comes with the address `::`: only `total` and
/// `handshakes` apply to it, not the per-IP limits (9.2).
pub fn admit_conn(g: &Gate, ip: IpAddr, now: Instant) -> Option<Admission> {
    let mut st = g.state.lock().unwrap();
    if ip.is_unspecified() {
        if st.total >= g.limits.total || st.handshakes >= g.limits.handshakes {
            return None;
        }
        st.total += 1;
        st.handshakes += 1;
        return Some(Admission {
            ip: Vec::new(),
            peer: None,
            handshake: true,
            released: false,
        });
    }
    let key = ip_key(ip);
    if st.rate.len() > 10_000 {
        sweep_state(&mut st, now);
    }
    let w = st.rate.entry(key.clone()).or_insert((now, 0));
    if now.duration_since(w.0) >= HANDSHAKE_RATE_WINDOW {
        *w = (now, 0);
    }
    let rate_full = w.1 >= g.limits.handshake_rate;
    let l = g.limits;
    if st.total >= l.total
        || st.per_ip.get(&key).copied().unwrap_or(0) >= l.per_ip
        || st.handshakes >= l.handshakes
        || rate_full
    {
        return None;
    }
    st.rate.get_mut(&key).unwrap().1 += 1;
    st.total += 1;
    st.handshakes += 1;
    *st.per_ip.entry(key.clone()).or_insert(0) += 1;
    Some(Admission {
        ip: key,
        peer: None,
        handshake: true,
        released: false,
    })
}

/// Which limit made `admit_conn` reject (for the audit log, 9.3): total, handshakes,
/// ip or rate.
pub fn reject_reason(g: &Gate, ip: IpAddr) -> &'static str {
    let st = g.state.lock().unwrap();
    let l = g.limits;
    if st.total >= l.total {
        "total"
    } else if st.handshakes >= l.handshakes {
        "handshakes"
    } else if st.per_ip.get(&ip_key(ip)).copied().unwrap_or(0) >= l.per_ip {
        "ip"
    } else {
        "rate"
    }
}

/// After the HELLO: limit per peer ID. false = let the handshake fail silently.
pub fn admit_peer(g: &Gate, a: &mut Admission, peer: &PeerId) -> bool {
    let mut st = g.state.lock().unwrap();
    let n = st.per_peer.entry(peer.clone()).or_insert(0);
    if *n >= g.limits.per_peer {
        return false;
    }
    *n += 1;
    a.peer = Some(peer.clone());
    true
}

/// A fetch of the static key (4.1, HELLO_I without `kem-ct-r`) from the IP key `ip`: at
/// most `limits.keyFetchesPerIp` per IP and minute, then the connection closes without an answer
/// (9.2, Q9). The local transport (empty key) does not count.
pub fn admit_key_fetch(g: &Gate, ip: &[u8], now: Instant) -> bool {
    if ip.is_empty() {
        return true;
    }
    let mut st = g.state.lock().unwrap();
    let recent = st.key_fetches.entry(ip.to_vec()).or_default();
    recent.retain(|t| now.duration_since(*t) < KEY_FETCH_WINDOW);
    let ok = recent.len() < g.limits.key_fetches_per_ip;
    if ok {
        recent.push(now);
    }
    if st.key_fetches.len() > 10_000 {
        sweep_state(&mut st, now);
    }
    ok
}

/// May the node open a connection of its own to `peer`? Own connections count for
/// `connections` and `connectionsPerPeer` like accepted ones (9.2, PLANUNG VM17).
pub fn own_conn_allowed(g: &Gate, peer: &PeerId) -> bool {
    let st = g.state.lock().unwrap();
    st.total < g.limits.total && st.per_peer.get(peer).copied().unwrap_or(0) < g.limits.per_peer
}

/// Counts an own connection; the returned function releases it when it ends.
pub fn count_own_conn(g: &Arc<Gate>, peer: &PeerId) -> impl FnOnce() + Send + 'static {
    {
        let mut st = g.state.lock().unwrap();
        st.total += 1;
        *st.per_peer.entry(peer.clone()).or_insert(0) += 1;
    }
    let (g, peer) = (g.clone(), peer.clone());
    move || {
        let mut st = g.state.lock().unwrap();
        st.total -= 1;
        if let Some(n) = st.per_peer.get_mut(&peer) {
            *n -= 1;
            if *n == 0 {
                st.per_peer.remove(&peer);
            }
        }
    }
}

/// The handshake of the connection has ended: it no longer counts as running.
/// Calling it again does nothing.
pub fn handshake_done(g: &Gate, a: &mut Admission) {
    if a.handshake {
        a.handshake = false;
        g.state.lock().unwrap().handshakes -= 1;
    }
}

/// Releases a connection (also after a failed handshake).
pub fn release_conn(g: &Gate, a: &mut Admission) {
    if a.released {
        return;
    }
    handshake_done(g, a);
    a.released = true;
    let mut st = g.state.lock().unwrap();
    st.total -= 1;
    if let Some(n) = st.per_ip.get_mut(&a.ip) {
        *n -= 1;
        if *n == 0 {
            st.per_ip.remove(&a.ip);
        }
    }
    if let Some(p) = &a.peer
        && let Some(n) = st.per_peer.get_mut(p)
    {
        *n -= 1;
        if *n == 0 {
            st.per_peer.remove(p);
        }
    }
}

/// Settings of a listening node: handshake, accepting, own HELLO, limits and the
/// settings of the call layer.
pub struct NodeConfig {
    pub handshake: HandshakeConfig<'static>,
    pub accept: AcceptOptions,
    /// features and token-refs; manifest-hash comes from the service.
    pub hello: Hello,
    pub limits: Limits,
    /// Creates the settings of each connection.
    pub rpc: Arc<dyn Fn() -> RpcConfig + Send + Sync>,
    /// Called for each established connection (optional).
    pub on_conn: Option<Arc<dyn Fn(RpcConn) + Send + Sync>>,
}

/// Accepts connections, applies the limits from 9.2, exchanges HELLOs and starts
/// the call layer. Runs until the task is aborted.
pub async fn serve_listener(ln: TcpListener, service: Arc<Service>, cfg: NodeConfig) {
    serve_listener_shared(ln, start_node(service, cfg)).await
}

/// Like `serve_listener` with a prepared node; a connection that a running hole punch
/// waits for goes to it (12.4, P6).
pub async fn serve_listener_shared(ln: TcpListener, node: NodeShared) {
    let port = ln.local_addr().map(|a| a.port()).unwrap_or(0);
    with_sweep(&node.gate, COUNTER_SWEEP, async {
        loop {
            let Ok((stream, addr)) = ln.accept().await else {
                tokio::time::sleep(Duration::from_millis(10)).await;
                continue;
            };
            crate::transport::tune_tcp(&stream);
            if let Some(stream) = crate::punch::punch_take(port, addr, stream) {
                serve_conn(&node, Box::new(stream), Some(addr));
            }
        }
    })
    .await
}

/// What all connections of a listener share: limits, settings, own HELLO.
#[derive(Clone)]
pub struct NodeShared {
    pub(crate) gate: Arc<Gate>,
    cfg: Arc<NodeConfig>,
    local: Arc<Hello>,
    service: Arc<Service>,
}

/// Prepares a listener (for `serve_conn`).
pub fn start_node(service: Arc<Service>, cfg: NodeConfig) -> NodeShared {
    let mut local = cfg.hello.clone();
    local.manifest_hash = service.manifest_hash.clone();
    NodeShared {
        gate: Arc::new(create_gate(cfg.limits)),
        cfg: Arc::new(cfg),
        local: Arc::new(local),
        service,
    }
}

/// Key of the per-IP limits for the local transport: `::` never occurs over TCP.
const LOCAL_IP: IpAddr = IpAddr::V6(Ipv6Addr::UNSPECIFIED);

/// One accepted connection: limits from 9.2, HELLOs, call layer. `addr` is `None`
/// for the local transport (no IP in the audit log).
pub fn serve_conn(node: &NodeShared, stream: BoxStream, addr: Option<SocketAddr>) {
    serve_conn_from(node, stream, addr, invite_key(addr))
}

/// Key of the brake of `$invite` (EL11): over the network the IP; local: none.
pub fn invite_key(addr: Option<SocketAddr>) -> Option<String> {
    addr.map(|a| {
        ip_key(a.ip())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    })
}

/// A connection over a relay (12.3): no IP; the brake of `$invite` counts per relay peer
/// (EL11).
pub fn serve_conn_relayed(node: &NodeShared, stream: BoxStream, relay: Option<&PeerId>) {
    let key = relay.map_or(String::new(), |p| {
        p.0.iter().map(|b| format!("{b:02x}")).collect::<String>()
    });
    serve_conn_from(node, stream, None, Some(format!("relay:{key}")))
}

fn serve_conn_from(
    node: &NodeShared,
    stream: BoxStream,
    addr: Option<SocketAddr>,
    invite_from: Option<String>,
) {
    let Some(a) = admit_or_close(node, addr) else {
        drop(stream);
        return;
    };
    serve_admitted(node, a, stream, addr, None, invite_from);
}

impl NodeShared {
    /// Longest duration of the handshake of a connection (9.2).
    pub fn accept_timeout(&self) -> Duration {
        self.cfg.accept.timeout
    }
}

/// Counts a new connection from `addr` (9.2); if a limit is reached it logs the
/// rejection and returns `None` (the caller closes the connection).
pub fn admit_or_close(node: &NodeShared, addr: Option<SocketAddr>) -> Option<Admission> {
    let ip = addr.map_or(LOCAL_IP, |a| a.ip());
    let a = admit_conn(&node.gate, ip, Instant::now());
    if a.is_none()
        && let Some(l) = &(node.cfg.rpc)().audit
    {
        audit(
            &mut l.lock().unwrap(),
            "rejected",
            None,
            addr.map(|a| a.ip().to_string()).as_deref(),
            reject_reason(&node.gate, ip),
            now_ms(),
        );
    }
    a
}

/// Frees an admitted connection that is not served.
pub fn release(node: &NodeShared, a: &mut Admission) {
    release_conn(&node.gate, a);
}

/// Exchanges the HELLOs on an admitted connection, serves it and releases it at the end;
/// `timeout` replaces the time of the handshake (WebSocket: what is left after the upgrade);
/// `invite_from` is the key of the brake of `$invite` (EL11).
pub fn serve_admitted(
    node: &NodeShared,
    a: Admission,
    stream: BoxStream,
    addr: Option<SocketAddr>,
    timeout: Option<Duration>,
    invite_from: Option<String>,
) {
    serve_incoming(
        node,
        a,
        Incoming::Stream(stream),
        addr,
        timeout,
        invite_from,
    );
}

/// A connection before its handshake.
pub(crate) enum Incoming {
    Stream(BoxStream),
    Quic(Box<QuicIncoming>),
}

/// [`serve_admitted`] for every transport.
pub(crate) fn serve_incoming(
    node: &NodeShared,
    mut a: Admission,
    conn: Incoming,
    addr: Option<SocketAddr>,
    timeout: Option<Duration>,
    invite_from: Option<String>,
) {
    let NodeShared {
        gate: g,
        cfg,
        local,
        service,
    } = node.clone();
    let ip_text = addr.map(|a| a.ip().to_string());
    let mut rpc = (cfg.rpc)();
    let log = rpc.audit.clone();
    // HELLO_R carries the refs of the own tokens (8.7), as they are now (admin.tokens.put),
    // with `tokens_for` those for this peer (PLANUNG EL26)
    let tokens_for = rpc
        .tokens_for
        .clone()
        .filter(|_| local.token_refs.is_empty());
    let local = if local.token_refs.is_empty() && !rpc.tokens.is_empty() {
        Arc::new(Hello {
            token_refs: crate::access::token_refs_of(&rpc.tokens),
            ..(*local).clone()
        })
    } else {
        local
    };
    tokio::spawn(async move {
        let opts = AcceptOptions {
            timeout: timeout.unwrap_or(cfg.accept.timeout),
            failure_delay: cfg.accept.failure_delay,
        };
        let adm = Arc::new(Mutex::new(Admission {
            ip: a.ip.clone(),
            peer: None,
            handshake: true,
            released: true, // only a carrier for the peer ID; counting is done via `a`
        }));
        let adm2 = adm.clone();
        let g2 = g.clone();
        let refs_for = tokens_for
            .map(|f| move |p: &PeerId| -> Vec<Vec<u8>> { crate::access::token_refs_of(&f(p)) });
        let check = move |h: &Hello| {
            let peer = h.peer_id.as_ref().ok_or(())?;
            let mut x = adm2.lock().unwrap();
            // a fetch of the static key: at most 10 per IP and minute (Q9)
            if h.kem.is_some()
                && h.kem_static.is_none()
                && !admit_key_fetch(&g2, &x.ip, Instant::now())
            {
                if let Some(l) = &log {
                    audit(
                        &mut l.lock().unwrap(),
                        "rejected",
                        Some(&peer.0),
                        ip_text.as_deref(),
                        "keyFetch",
                        now_ms(),
                    );
                }
                return Err(());
            }
            if admit_peer(&g2, &mut x, peer) {
                Ok(())
            } else {
                if let Some(l) = &log {
                    audit(
                        &mut l.lock().unwrap(),
                        "rejected",
                        Some(&peer.0),
                        ip_text.as_deref(),
                        "peer",
                        now_ms(),
                    );
                }
                Err(())
            }
        };
        let refs = refs_for.as_ref().map(|f| f as RefsFor<'_>);
        let own = &cfg.handshake;
        let r = match conn {
            Incoming::Stream(s) => {
                accept_hello_stream_for(s, addr, own, &opts, &local, check, refs).await
            }
            Incoming::Quic(i) => accept_quic_hello(*i, own, &opts, &local, check, refs)
                .await
                .map(|c| c.control),
        };
        a.peer = adm.lock().unwrap().peer.clone();
        handshake_done(&g, &mut a);
        let Ok(sc) = r else {
            release_conn(&g, &mut a);
            return;
        };
        rpc.invite_from = invite_from;
        let c = serve_rpc(sc, Some(service), rpc);
        if let Some(f) = &cfg.on_conn {
            f(c.clone());
        }
        rpc_done(&c).await;
        release_conn(&g, &mut a);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const OLD: IpAddr = IpAddr::V4(std::net::Ipv4Addr::new(192, 0, 2, 1));
    const NEW: IpAddr = IpAddr::V4(std::net::Ipv4Addr::new(192, 0, 2, 2));

    fn rates(g: &Gate) -> Vec<Vec<u8>> {
        g.state.lock().unwrap().rate.keys().cloned().collect()
    }

    fn fetches(g: &Gate) -> Vec<Vec<u8>> {
        g.state
            .lock()
            .unwrap()
            .key_fetches
            .keys()
            .cloned()
            .collect()
    }

    // PV19: what limits nothing any more goes, whoever is limited stays limited.
    #[test]
    fn sweep_of_the_gate() {
        let g = create_gate(Limits {
            handshake_rate: 1,
            key_fetches_per_ip: 1,
            ..DEFAULT_LIMITS
        });
        let (old, new) = (ip_key(OLD), ip_key(NEW));
        let start = Instant::now();
        let at = |ms: u64| start + Duration::from_millis(ms);
        assert!(admit_conn(&g, OLD, at(0)).is_some());
        assert!(admit_conn(&g, NEW, at(500)).is_some());
        sweep_gate(&g, at(1_000));
        assert_eq!(rates(&g), std::slice::from_ref(&new));
        assert!(admit_conn(&g, NEW, at(1_000)).is_none(), "still limited");
        assert!(admit_conn(&g, OLD, at(1_000)).is_some());

        assert!(admit_key_fetch(&g, &old, at(1_000)));
        assert!(admit_key_fetch(&g, &new, at(31_000)));
        sweep_gate(&g, at(61_000));
        assert_eq!(fetches(&g), std::slice::from_ref(&new));
        assert!(!admit_key_fetch(&g, &new, at(61_000)), "still limited");
        sweep_gate(&g, at(91_000));
        assert!(rates(&g).is_empty() && fetches(&g).is_empty());
        let open = g.state.lock().unwrap().per_ip.get(&old).copied();
        assert_eq!(open, Some(2), "open connections still count");
    }

    // The sweep runs with the listener and ends with it.
    #[tokio::test]
    async fn a_listener_sweeps() {
        let g = Arc::new(create_gate(DEFAULT_LIMITS));
        let past = Instant::now()
            .checked_sub(Duration::from_secs(5))
            .expect("the clock runs for 5 s");
        let shared = g.clone();
        let listener = tokio::spawn(async move {
            with_sweep(&shared, Duration::from_millis(5), std::future::pending()).await
        });
        assert!(admit_conn(&g, OLD, past).is_some());
        for _ in 0..1_000 {
            if rates(&g).is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(rates(&g).is_empty(), "not swept");
        listener.abort();
        assert!(listener.await.unwrap_err().is_cancelled());
        assert!(admit_conn(&g, OLD, past).is_some());
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(rates(&g).len(), 1, "the sweep goes on after the listener");
    }
}
