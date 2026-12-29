//! Limits for connections (SPEC 9.2) and a listening node.

use crate::audit::{audit, now_ms};
use crate::hello::Hello;
use crate::identity::PeerId;
use crate::noise::HandshakeConfig;
use crate::quic::{QuicIncoming, accept_quic_hello};
use crate::rpc::{RpcConfig, RpcConn, Service, rpc_done, serve_rpc};
use crate::transport::{
    AcceptOptions, BoxStream, RefsFor, TransportError, accept_hello_stream_for, await_peer,
    excluded,
};
use std::collections::{BTreeSet, HashMap};
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::Notify;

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
    /// what has been admitted and not been released yet, by its number
    admitted: HashMap<u64, Admitted>,
    /// the running handshakes, the oldest first
    handshakes: BTreeSet<u64>,
    /// number of the next admission
    next: u64,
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
    number: u64,
    /// told when its handshake had to make room for another one
    pub(crate) gone: Arc<Notify>,
}

/// Closes a connection while its handshake runs.
type Close = Box<dyn FnOnce() + Send>;

/// What the gate knows about an [`Admission`].
struct Admitted {
    ip: Vec<u8>,
    /// the relay it came over (12.3)
    relay: Option<PeerId>,
    /// once it counts for the peer
    peer: Option<PeerId>,
    /// `None`: it cannot make room for another one
    close: Option<Close>,
}

/// Creates a gate with these limits and no connections.
pub fn create_gate(limits: Limits) -> Gate {
    Gate {
        limits,
        state: Mutex::new(GateState {
            total: 0,
            admitted: HashMap::new(),
            handshakes: BTreeSet::new(),
            next: 0,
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
    admit(g, (ip, None), now, Arc::default(), None)
}

/// `admit_conn` for a connection that `close` ends if its handshake has to make room for another
/// one; `gone` is told by it. `from`: the address, and the relay it came over. How many come over a relay, and how
/// fast, `relay_listen` decides (PLANUNG RL2).
fn admit(
    g: &Gate,
    from: (IpAddr, Option<&PeerId>),
    now: Instant,
    gone: Arc<Notify>,
    close: Option<Close>,
) -> Option<Admission> {
    let (number, oldest) = enter(&mut g.state.lock().unwrap(), &g.limits, from, now, close)?;
    if let Some(close) = oldest {
        close();
    }
    Some(Admission { number, gone })
}

/// Counts a connection if the limits allow it: its number, and what closes the handshake that has
/// made room for it.
fn enter(
    st: &mut GateState,
    l: &Limits,
    (ip, relay): (IpAddr, Option<&PeerId>),
    now: Instant,
    close: Option<Close>,
) -> Option<(u64, Option<Close>)> {
    let local = ip.is_unspecified();
    let key = if local { Vec::new() } else { ip_key(ip) };
    if !local {
        if st.rate.len() > 10_000 {
            sweep_state(st, now);
        }
        let w = st.rate.entry(key.clone()).or_insert((now, 0));
        if now.duration_since(w.0) >= HANDSHAKE_RATE_WINDOW {
            *w = (now, 0);
        }
        let rate_full = w.1 >= l.handshake_rate;
        if rate_full || st.per_ip.get(&key).copied().unwrap_or(0) >= l.per_ip {
            return None;
        }
    }
    if st.total >= l.total {
        return None;
    }
    let oldest = handshake_slot(st, l, relay)?;
    if !local {
        st.rate.get_mut(&key).unwrap().1 += 1;
        *st.per_ip.entry(key.clone()).or_insert(0) += 1;
    }
    let number = st.next;
    st.next += 1;
    st.total += 1;
    st.handshakes.insert(number);
    let new = Admitted {
        ip: key,
        relay: relay.cloned(),
        peer: None,
        close,
    };
    st.admitted.insert(number, new);
    Some((number, oldest))
}

/// Room for one more running handshake; `None`: there is none. If the table is full, the oldest one
/// goes, and the caller closes it: a handshake takes a few round trips, so what has been there
/// longest is most likely a connection that sends nothing, and those must not keep others out (9.2,
/// PLANUNG HS2). Those over one relay get a quarter of the places, because nobody sees from whom they are; above
/// it the oldest of the same relay goes (RL2).
fn handshake_slot(st: &mut GateState, l: &Limits, relay: Option<&PeerId>) -> Option<Option<Close>> {
    let of_relay = |n: &&u64| relay.is_some() && st.admitted[*n].relay.as_ref() == relay;
    let mut same = st.handshakes.iter().filter(of_relay);
    let first = same.next().copied();
    let full = first.is_some() && 1 + same.count() >= (l.handshakes / 4).max(1);
    if !full && st.handshakes.len() < l.handshakes {
        return Some(None);
    }
    let oldest = if full {
        first?
    } else {
        *st.handshakes.first()?
    };
    let close = st.admitted.get_mut(&oldest)?.close.take()?;
    release_state(st, oldest);
    Some(Some(close))
}

/// Which limit made `admit_conn` reject (for the audit log, 9.3): total, ip, rate or
/// handshakes.
pub fn reject_reason(g: &Gate, ip: IpAddr) -> &'static str {
    let st = g.state.lock().unwrap();
    let (l, key) = (g.limits, ip_key(ip));
    if st.total >= l.total {
        "total"
    } else if st.per_ip.get(&key).copied().unwrap_or(0) >= l.per_ip {
        "ip"
    } else if st.rate.get(&key).is_some_and(|w| w.1 >= l.handshake_rate) {
        "rate"
    } else {
        // a full table alone refuses nobody as long as the oldest handshake can make room (HS2)
        "handshakes"
    }
}

fn is_peer_full(st: &GateState, l: &Limits, peer: &PeerId) -> bool {
    st.per_peer.get(peer).copied().unwrap_or(0) >= l.per_peer
}

/// Has this peer as many connections as it may have? Then its HELLO is not answered.
pub fn peer_full(g: &Gate, peer: &PeerId) -> bool {
    is_peer_full(&g.state.lock().unwrap(), &g.limits, peer)
}

/// Once the peer has sent a valid message: limit per peer ID. false = close the connection; also
/// after it has been released.
pub fn admit_peer(g: &Gate, a: &Admission, peer: &PeerId) -> bool {
    let mut st = g.state.lock().unwrap();
    if is_peer_full(&st, &g.limits, peer) {
        return false;
    }
    let Some(x) = st.admitted.get_mut(&a.number) else {
        return false;
    };
    x.peer = Some(peer.clone());
    *st.per_peer.entry(peer.clone()).or_insert(0) += 1;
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
    st.total < g.limits.total && !is_peer_full(&st, &g.limits, peer)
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
        count_down(&mut st.per_peer, &peer);
    }
}

fn count_down<K: Eq + std::hash::Hash>(counts: &mut HashMap<K, usize>, key: &K) {
    if let Some(n) = counts.get_mut(key) {
        *n -= 1;
        if *n == 0 {
            counts.remove(key);
        }
    }
}

/// Ends counting the connection as a running handshake; calling it again does nothing. false: it had
/// to make room for another one, or it was released.
pub fn handshake_done(g: &Gate, a: &Admission) -> bool {
    let mut st = g.state.lock().unwrap();
    st.handshakes.remove(&a.number);
    st.admitted.contains_key(&a.number)
}

/// Releases a connection (also after a failed handshake); calling it again does nothing.
pub fn release_conn(g: &Gate, a: &Admission) {
    release_state(&mut g.state.lock().unwrap(), a.number);
}

fn release_state(st: &mut GateState, number: u64) {
    let Some(a) = st.admitted.remove(&number) else {
        return;
    };
    st.handshakes.remove(&number);
    st.total -= 1;
    count_down(&mut st.per_ip, &a.ip);
    if let Some(p) = &a.peer {
        count_down(&mut st.per_peer, p);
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
    /// Called for each connection whose peer has sent a first valid message (optional).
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
    serve_conn_from(node, stream, (addr, None), invite_key(addr))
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

/// Key of the brake of `$invite` over a relay (EL11): the relay, if known.
pub(crate) fn invite_key_relayed(relay: Option<&PeerId>) -> String {
    let id = relay.map_or(&[][..], |p| &p.0);
    let key: String = id.iter().map(|b| format!("{b:02x}")).collect();
    format!("relay:{key}")
}

/// A connection over a relay (12.3): no IP; the brake of `$invite` counts per relay peer
/// (EL11).
pub fn serve_conn_relayed(node: &NodeShared, stream: BoxStream, relay: Option<&PeerId>) {
    let key = invite_key_relayed(relay);
    serve_conn_from(node, stream, (None, relay), Some(key))
}

fn serve_conn_from(
    node: &NodeShared,
    stream: BoxStream,
    (addr, relay): (Option<SocketAddr>, Option<&PeerId>),
    invite_from: Option<String>,
) {
    let Some(a) = admit_from(node, addr, relay) else {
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

/// Writes a rejected connection into the audit log (9.3).
fn log_rejected(rpc: &RpcConfig, peer: Option<&PeerId>, addr: Option<SocketAddr>, detail: &str) {
    if let Some(l) = &rpc.audit {
        audit(
            &mut l.lock().unwrap(),
            "rejected",
            peer.map(|p| p.0.as_slice()),
            addr.map(|a| a.ip().to_string()).as_deref(),
            detail,
            now_ms(),
        );
    }
}

/// Counts a new connection from `addr` (9.2); if a limit is reached it logs the
/// rejection and returns `None` (the caller closes the connection). The caller also closes it once
/// `gone` tells that it had to make room, up to [`serve_admitted`].
pub fn admit_or_close(node: &NodeShared, addr: Option<SocketAddr>) -> Option<Admission> {
    admit_from(node, addr, None)
}

fn admit_from(
    node: &NodeShared,
    addr: Option<SocketAddr>,
    relay: Option<&PeerId>,
) -> Option<Admission> {
    let ip = addr.map_or(LOCAL_IP, |a| a.ip());
    let gone = Arc::new(Notify::new());
    let (cfg, told) = (node.cfg.clone(), gone.clone());
    let close = Box::new(move || {
        log_rejected(&(cfg.rpc)(), None, addr, "handshakes");
        told.notify_one();
    });
    let a = admit(&node.gate, (ip, relay), Instant::now(), gone, Some(close));
    if a.is_none() {
        log_rejected(&(node.cfg.rpc)(), None, addr, reject_reason(&node.gate, ip));
    }
    a
}

/// Frees an admitted connection that is not served.
pub fn release(node: &NodeShared, a: &Admission) {
    release_conn(&node.gate, a);
}

/// Exchanges the HELLOs on an admitted connection, waits for the first message of the peer, serves
/// the connection and releases it at the end. Until that first message the handshake may be the
/// replay of an old one: it stays a running handshake with its limit and its deadline, and nobody
/// hears of a connection to this peer (SPEC 4, PLANUNG HS1). `timeout` replaces the time of the
/// handshake (WebSocket: what is left after the upgrade); `invite_from` is the key of the brake of
/// `$invite` (EL11).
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
    a: Admission,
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
    let mut rpc = (cfg.rpc)();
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
    let quic = matches!(conn, Incoming::Quic(_));
    tokio::spawn(async move {
        let opts = AcceptOptions {
            timeout: timeout.unwrap_or(cfg.accept.timeout),
            failure_delay: cfg.accept.failure_delay,
        };
        let end = Instant::now() + opts.timeout;
        // chosen once: $token and $present use the same choice
        let chosen = Arc::new(OnceLock::new());
        let refs_for = tokens_for.map(|f| {
            let chosen = chosen.clone();
            move |p: &PeerId| -> Vec<Vec<u8>> {
                crate::access::token_refs_of(chosen.get_or_init(|| f(p)))
            }
        });
        let check = |h: &Hello| {
            let peer = h.peer_id.as_ref().ok_or(())?;
            if let Some(f) = &rpc.heard {
                f(peer, quic);
            }
            let ip = addr.map_or(Vec::new(), |a| ip_key(a.ip()));
            // a fetch of the static key: at most 10 per IP and minute (Q9)
            if h.kem.is_some()
                && h.kem_static.is_none()
                && !admit_key_fetch(&g, &ip, Instant::now())
            {
                log_rejected(&rpc, Some(peer), addr, "keyFetch");
                return Err(());
            }
            if peer_full(&g, peer) {
                log_rejected(&rpc, Some(peer), addr, "peer");
                return Err(());
            }
            Ok(())
        };
        let handshake = async {
            let refs = refs_for.as_ref().map(|f| f as RefsFor<'_>);
            let own = &cfg.handshake;
            let mut sc = match conn {
                Incoming::Stream(s) => {
                    accept_hello_stream_for(s, addr, own, &opts, &local, check, refs).await?
                }
                Incoming::Quic(i) => {
                    let c = accept_quic_hello(*i, own, &opts, &local, check, refs).await?;
                    c.control
                }
            };
            await_peer(&mut sc, end.saturating_duration_since(Instant::now())).await?;
            Ok::<_, TransportError>(sc)
        };
        let sc = tokio::select! {
            // it had to make room: with the handshake its stream is dropped, and so closed
            () = a.gone.notified() => None,
            sc = handshake => sc.ok(),
        };
        let mut ready = None;
        if let Some(sc) = sc
            && let Some(peer) = &sc.remote_peer_id
            // in the meantime this one may have had to make room, the peer may have been excluded
            // (2.6), or others of it may have come
            && handshake_done(&g, &a)
            && !excluded(cfg.handshake.net, Some(peer))
        {
            if admit_peer(&g, &a, peer) {
                ready = Some(sc);
            } else {
                log_rejected(&rpc, Some(peer), addr, "peer");
            }
        }
        if let Some(sc) = ready {
            rpc.invite_from = invite_from;
            if let Some(tokens) = chosen.get() {
                rpc.tokens.clone_from(tokens);
                rpc.tokens_for = None;
            }
            let c = serve_rpc(sc, Some(service), rpc);
            if let Some(f) = &cfg.on_conn {
                f(c.clone());
            }
            rpc_done(&c).await;
        }
        release_conn(&g, &a);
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

    // HS2: the oldest running handshake makes room and gives back all it has counted for.
    #[test]
    fn a_handshake_makes_room() {
        let g = create_gate(Limits {
            handshakes: 2,
            per_ip: 3,
            total: 4,
            ..DEFAULT_LIMITS
        });
        let now = Instant::now();
        let closed = Arc::new(Mutex::new(vec![]));
        let enter = |name: &'static str, ip: IpAddr| {
            let of = closed.clone();
            let close: Close = Box::new(move || of.lock().unwrap().push(name));
            admit(&g, (ip, None), now, Arc::default(), Some(close))
        };
        let peer = PeerId(vec![7; 34]);
        let counts = || {
            let st = g.state.lock().unwrap();
            let peers = st.per_peer.values().sum::<usize>();
            let of = |ip| st.per_ip.get(&ip_key(ip)).copied().unwrap_or(0);
            (st.total, st.handshakes.len(), of(OLD), of(NEW), peers)
        };
        let done = enter("done", OLD).unwrap();
        assert!(handshake_done(&g, &done) && admit_peer(&g, &done, &peer));
        let first = enter("first", OLD).unwrap();
        let second = enter("second", OLD).unwrap();
        assert_eq!(counts(), (3, 2, 3, 0, 1));
        // whoever is refused for another reason takes nobody's place
        assert!(enter("too many of one IP", OLD).is_none());
        assert!(closed.lock().unwrap().is_empty());
        let third = enter("third", NEW).unwrap();
        assert_eq!(*closed.lock().unwrap(), ["first"]);
        assert_eq!(counts(), (3, 2, 2, 1, 1));
        // what has made room is gone, whatever comes from it still
        assert!(!admit_peer(&g, &first, &peer) && !handshake_done(&g, &first));
        release_conn(&g, &first);
        assert_eq!(counts(), (3, 2, 2, 1, 1));
        for a in [&second, &third, &done] {
            release_conn(&g, a);
        }
        assert_eq!(counts(), (0, 0, 0, 0, 0));
        assert!(g.state.lock().unwrap().admitted.is_empty());
        assert_eq!(*closed.lock().unwrap(), ["first"]);
    }

    // RL2: handshakes over a relay push out only those over the same relay.
    #[test]
    fn a_share_for_each_relay() {
        let g = create_gate(Limits {
            handshakes: 16,
            ..DEFAULT_LIMITS
        });
        let closed = Arc::new(Mutex::new(vec![]));
        let enter = |name: String, ip: IpAddr, relay: Option<&PeerId>| {
            let of = closed.clone();
            let close: Close = Box::new(move || of.lock().unwrap().push(name));
            admit(&g, (ip, relay), Instant::now(), Arc::default(), Some(close)).unwrap()
        };
        let (one, two) = (PeerId(vec![1; 34]), PeerId(vec![2; 34]));
        let mut all = vec![
            enter("direct".into(), OLD, None),
            enter("local".into(), LOCAL_IP, None),
        ];
        all.extend((0..100).map(|i| enter(format!("a{i}"), LOCAL_IP, Some(&one))));
        all.extend((0..5).map(|i| enter(format!("b{i}"), LOCAL_IP, Some(&two))));
        let running = g.state.lock().unwrap().handshakes.len();
        assert_eq!(running, 2 + 4 + 4, "a quarter for each relay");
        let gone = closed.lock().unwrap().clone();
        assert!(gone.len() == 97 && gone[0] == "a0" && gone[95] == "a95" && gone[96] == "b0");
        for a in &all {
            release_conn(&g, a);
        }
        let st = g.state.lock().unwrap();
        assert_eq!((st.total, st.handshakes.len()), (0, 0));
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
