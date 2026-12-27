//! Distributed calls (SPEC 12.5, PLANUNG 65 step 4e.3): the caller names a method instead of a
//! peer, and a balancer picks one of the providers with the selection from `balance.rs`.
//!
//! ```ignore
//! let b = create_balancer(BalancerOptions { conns: Some(Arc::new(move || conns.clone())), ..Default::default() });
//! let png = balanced_call(&b, "image.render", vec![scene], &BalanceOptions::default()).await?;
//! ```
//!
//! Direct calls stay the normal case (`api.rs`). Providers: the connected peers whose manifest
//! has the method with the right kind, plus a list of the application (dialed when needed);
//! with `only` just that list (PLANUNG L17). Per connection one `$describe` (its duration is
//! the round trip) and `node.load.watch`, if offered; own open calls, the duration until `DONE`
//! (kind 0), pauses after failures and retries at another provider as 12.5 allows (PLANUNG L18).
//! Load values stay in memory only while they hold (30 s) and are never logged (13.2).
//! Same in TS (`distribute.ts`) and Go (`distribute.go`).

use crate::access::trust_groups_from_of;
use crate::authorizer::peer_groups;
use crate::balance::{
    Candidate, Excluded, Health, Hw, LOAD_STALE_MS, Load, MAX_RETRIES, Measured, Needs, Ranked,
    Requirement, by_key, may_retry, note_duration, parse_load, parse_needs, pick_two,
    rank_baseline, round_robin,
};
use crate::cbor::Value;
use crate::identity::PeerId;
use crate::manifest::{KIND_CALL, KIND_DUPLEX, KIND_INPUT, KIND_NOTIFY, KIND_OUTPUT, find_method};
use crate::pool::DialFn;
use crate::rpc::{
    CODE_CANCELED, CODE_UNREACHABLE, CallError, RpcConn, RpcInner, Stream, call_error, close_rpc,
    conn_access, describe, hello_tokens_loaded, invoke, notify_id, open_stream, outbound_len,
    remote_manifest, rpc_closed, rpc_draining, stream_close_send, stream_end, stream_ended,
    stream_recv, stream_result, stream_send, stream_wait_first,
};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

/// How long the first call waits for the first report of a new provider (PLANUNG L18).
pub const FIRST_REPORT_WAIT: Duration = Duration::from_secs(1);

/// Returns the open connections a balancer considers.
pub type ConnsFn = Arc<dyn Fn() -> Vec<RpcConn> + Send + Sync>;
/// Returns a number: the clock in ms or a random number in [0, 1) (for tests).
pub type ClockFn = Arc<dyn Fn() -> f64 + Send + Sync>;

/// How a balancer finds its providers.
#[derive(Clone, Default)]
pub struct BalancerOptions {
    /// The open connections to consider (e.g. those of the node or a pool).
    pub conns: Option<ConnsFn>,
    /// Providers configured by the application; dialed with `dial` when not connected.
    pub providers: Vec<PeerId>,
    pub dial: Option<DialFn>,
    /// The connections from `dial` belong to somebody else, e.g. a running node, and
    /// [`close_balancer`] leaves them open.
    pub shared: bool,
    /// Only the configured `providers`, no other connected peers (PLANUNG L17).
    pub only: bool,
    /// Do not follow `node.load.watch` of the providers.
    pub no_watch: bool,
    /// Default of the application (PLANUNG GZ10), e.g. `groups` `[["zone:ch", "zone:eu"]]`:
    /// holds in addition to `must` of each call and cannot be replaced by `needs`.
    pub must: Option<Requirement>,
    /// Roots whose tokens may confirm groups of providers (PLANUNG GZ6); can only narrow down
    /// `trustGroupsFrom` of the node (intersection). `None` = all roots the node allows; empty =
    /// no root confirms groups.
    pub trust_groups_from: Option<Vec<Vec<u8>>>,
    /// For tests: clock in ms and random numbers in [0, 1).
    pub now: Option<ClockFn>,
    pub random: Option<ClockFn>,
}

/// Called with each provider a distributed call chooses, before the attempt; on success the
/// last one answered (e.g. to name it in a tool).
pub type ChooseFn = Arc<dyn Fn(&PeerId) + Send + Sync>;

/// Options for one distributed call.
#[derive(Clone, Default)]
pub struct BalanceOptions {
    /// Overrides the method's `needs` from `$describe` key by key (`must`, `should`, `important`).
    pub needs: Option<Needs>,
    /// `cost` (default, two weighted draws), `roundRobin` or `key` (with `key`).
    pub mode: Option<String>,
    pub key: Option<String>,
    /// Overrides `idempotent` from `$describe`: may a failed call run again elsewhere?
    pub idempotent: Option<bool>,
    pub on_choose: Option<ChooseFn>,
}

/// What a connection tells about its provider: shared by all balancers (one watch per connection).
#[derive(Default)]
struct InfoState {
    load: Option<Load>,
    load_at: f64,
    hw: Option<Hw>,
    rtt_ms: f64,
    description: Option<Value>,
    watching: bool,
}

struct ProviderInfo {
    st: Mutex<InfoState>,
    ready: tokio::sync::watch::Sender<bool>,
}

#[derive(Default)]
struct BalState {
    health: Health,
    /// per provider and method: peer bytes + method
    measured: HashMap<(Vec<u8>, String), Measured>,
    turns: HashMap<String, usize>,
    dialed: HashMap<Vec<u8>, RpcConn>,
    /// Peers whose connection is still being set up, and since when.
    dialing: HashMap<Vec<u8>, Instant>,
    closed: bool,
}

/// Distributes calls over providers.
pub struct BalancerInner {
    o: BalancerOptions,
    now: ClockFn,
    random: ClockFn,
    st: Mutex<BalState>,
    /// Told whenever the setup of a connection has ended.
    dial_ended: tokio::sync::watch::Sender<()>,
}
/// A balancer, shared handle; created with [`create_balancer`].
pub type Balancer = Arc<BalancerInner>;

type InfoMap = HashMap<usize, (Weak<RpcInner>, Arc<ProviderInfo>)>;
fn infos() -> &'static Mutex<InfoMap> {
    static M: OnceLock<Mutex<InfoMap>> = OnceLock::new();
    M.get_or_init(Default::default)
}

fn random_unit() -> f64 {
    let mut b = [0u8; 8];
    getrandom::fill(&mut b).expect("randomness");
    (u64::from_le_bytes(b) >> 11) as f64 / (1u64 << 53) as f64
}

/// Creates a balancer; without `now` and `random` in the options it uses a monotonic
/// clock in ms and system randomness. Dials nothing until the first call.
pub fn create_balancer(o: BalancerOptions) -> Balancer {
    let start = Instant::now();
    let now = o
        .now
        .clone()
        .unwrap_or_else(|| Arc::new(move || start.elapsed().as_secs_f64() * 1000.0));
    let random = o.random.clone().unwrap_or_else(|| Arc::new(random_unit));
    Arc::new(BalancerInner {
        o,
        now,
        random,
        st: Mutex::new(BalState::default()),
        dial_ended: tokio::sync::watch::channel(()).0,
    })
}

/// Closes the connections the balancer dialed itself (unless `shared`); the others stay with the
/// application.
pub async fn close_balancer(b: &Balancer) {
    let dialed: Vec<RpcConn> = {
        let mut st = b.st.lock().unwrap();
        st.closed = true;
        st.dialed.drain().map(|(_, c)| c).collect()
    };
    if b.o.shared {
        return;
    }
    // gently (VM13): $goaway, at most 2 s for the open calls, then the graceful close
    for c in &dialed {
        crate::rpc::goaway_rpc(
            c,
            crate::rpc::GOAWAY_END,
            crate::rpc::DEFAULT_DRAIN_GRACE,
            Some(CLOSE_BALANCER_WAIT),
        );
    }
    for c in &dialed {
        crate::rpc::rpc_done(c).await;
    }
}

/// Has [`close_balancer`] been called?
pub(crate) fn balancer_closed(b: &Balancer) -> bool {
    b.st.lock().unwrap().closed
}

/// How long [`close_balancer`] waits for open calls on its own connections.
pub const CLOSE_BALANCER_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// The state of a provider in this balancer: `ok`, `paused`, `probe` or `avoid` (e.g. for tools).
pub fn provider_state(b: &Balancer, peer: &PeerId) -> &'static str {
    let now = (b.now)();
    b.st.lock().unwrap().health.state(&peer.0, now)
}

/// How a failed call ended, as far as the choice is concerned (12.5).
pub fn outcome_of(e: &CallError) -> &'static str {
    match e.code {
        421 => "421",
        429 => "429",
        404 => "404",
        500 => "500",
        502 => "conn",
        503 => "503",
        504 => "timeout",
        _ => "other",
    }
}

fn usable(c: &RpcConn) -> bool {
    c.peer.is_some() && !rpc_closed(c) && !rpc_draining(c)
}

/// Starts what is learned once per connection: round trip, description, load reports.
fn info_of(b: &Balancer, c: &RpcConn, has_watch: bool) -> Arc<ProviderInfo> {
    let key = Arc::as_ptr(c) as usize;
    let mut m = infos().lock().unwrap();
    m.retain(|_, (w, _)| w.strong_count() > 0);
    if let Some((_, i)) = m.get(&key) {
        return i.clone();
    }
    let (ready, _) = tokio::sync::watch::channel(false);
    let i = Arc::new(ProviderInfo {
        st: Mutex::new(InfoState::default()),
        ready,
    });
    m.insert(key, (Arc::downgrade(c), i.clone()));
    drop(m);
    let now = b.now.clone();
    let first = Arc::new(tokio::sync::Notify::new());
    let watching = !b.o.no_watch && has_watch;
    if watching {
        let (c2, i2, now2, first2) = (c.clone(), i.clone(), now.clone(), first.clone());
        tokio::spawn(async move { follow_load(c2, i2, now2, first2).await });
    }
    let (c2, i2) = (c.clone(), i.clone());
    tokio::spawn(async move {
        let started = now();
        let wait_first = first.notified();
        if let Ok(d) = describe(&c2).await {
            let mut st = i2.st.lock().unwrap();
            st.rtt_ms = now() - started;
            st.description = Some(d);
        }
        if watching {
            wait_first.await;
        }
        // The groups of the provider come from the tokens of its HELLO (PLANUNG GZ3).
        hello_tokens_loaded(&c2).await;
        let _ = i2.ready.send(true);
    });
    i
}

/// Follows `node.load.watch` until the connection or the stream ends.
async fn follow_load(
    c: RpcConn,
    i: Arc<ProviderInfo>,
    now: ClockFn,
    first: Arc<tokio::sync::Notify>,
) {
    let opened = async {
        let ms = remote_manifest(&c).await.ok()?;
        let m = find_method(&ms, "node.load.watch").filter(|m| m.kind == KIND_OUTPUT)?;
        open_stream(&c, m.id, KIND_OUTPUT, vec![]).await.ok()
    }
    .await;
    if let Some(s) = opened {
        i.st.lock().unwrap().watching = true;
        // end, no rights (403), a second watch (429) or the connection ended
        while let Ok(Some(v)) = stream_recv(&s).await {
            if let Ok((load, hw)) = parse_load(&v) {
                let mut st = i.st.lock().unwrap();
                st.load = Some(load);
                st.load_at = now();
                if hw.is_some() {
                    st.hw = hw;
                }
            }
            first.notify_one();
        }
        let mut st = i.st.lock().unwrap();
        st.watching = false;
        st.load = None;
    }
    first.notify_one();
}

#[derive(Clone)]
struct Provider {
    conn: RpcConn,
    id: u64,
    info: Arc<ProviderInfo>,
}

fn peer_of(c: &RpcConn) -> Vec<u8> {
    c.peer.as_ref().map(|p| p.0.clone()).unwrap_or_default()
}

/// Sets up the connection to a configured provider, once for all calls that wait for it; `st` is
/// the state of `b`. Returns since when.
fn dial_provider(b: &Balancer, st: &mut BalState, dial: &DialFn, peer: &PeerId) -> Instant {
    if let Some(since) = st.dialing.get(&peer.0) {
        return *since;
    }
    let since = Instant::now();
    st.dialing.insert(peer.0.clone(), since);
    let (b, peer, conn) = (b.clone(), peer.0.clone(), dial(peer.clone()));
    // on its own: the call that started it may end before, others wait for it too
    tokio::spawn(async move {
        let conn = conn.await;
        {
            let mut st = b.st.lock().unwrap();
            st.dialing.remove(&peer);
            match conn {
                Ok(c) if !st.closed => {
                    st.dialed.insert(peer, c);
                }
                Ok(c) if !b.o.shared => close_rpc(&c),
                Err(_) if !st.closed => st.health.note_outcome(&peer, "conn", (b.now)()),
                _ => {}
            }
        }
        b.dial_ended.send_replace(());
    });
    since
}

/// The connections to consider: connected peers (unless `only`) and the configured list. It waits
/// until at least one is there; for the others at most [`FIRST_REPORT_WAIT`] since they were dialed, so
/// that an instance that is down does not hold up the calls (PLANUNG SA5). They join as soon as they
/// are there.
async fn connections(b: &Balancer) -> Vec<RpcConn> {
    let wanted: HashSet<Vec<u8>> = b.o.providers.iter().map(|p| p.0.clone()).collect();
    let mut by_peer: Vec<(Vec<u8>, RpcConn)> = Vec::new();
    let have = |list: &Vec<(Vec<u8>, RpcConn)>, k: &[u8]| list.iter().any(|(p, _)| p == k);
    if let Some(conns) = &b.o.conns {
        for c in conns() {
            if !usable(&c) {
                continue;
            }
            let k = peer_of(&c);
            if (b.o.only && !wanted.contains(&k)) || have(&by_peer, &k) {
                continue;
            }
            by_peer.push((k, c));
        }
    }
    let mut ended = b.dial_ended.subscribe();
    let (mut open, mut since) = (Vec::new(), None);
    {
        let mut st = b.st.lock().unwrap();
        for peer in &b.o.providers {
            if have(&by_peer, &peer.0) {
                continue;
            }
            if let Some(c) = st.dialed.get(&peer.0).filter(|c| usable(c)) {
                by_peer.push((peer.0.clone(), c.clone()));
                continue;
            }
            let state = st.health.state(&peer.0, (b.now)());
            let Some(dial) = b.o.dial.as_ref().filter(|_| !st.closed) else {
                continue;
            };
            if state == "paused" || state == "avoid" {
                continue;
            }
            let at = dial_provider(b, &mut st, dial, peer);
            since = Some(since.map_or(at, |s: Instant| s.min(at)));
            open.push(peer.0.clone());
        }
    }
    while let Some(since) = since.filter(|_| !open.is_empty()) {
        // without any connection it waits for the first, however long that takes
        let left = match by_peer.is_empty() {
            true => Duration::MAX,
            false => (since + FIRST_REPORT_WAIT).saturating_duration_since(Instant::now()),
        };
        let changed = tokio::time::timeout(left, ended.changed()).await;
        let st = b.st.lock().unwrap();
        open.retain(|k| {
            if st.dialing.contains_key(k) {
                return true;
            }
            if let Some(c) = st.dialed.get(k).filter(|c| usable(c)) {
                by_peer.push((k.clone(), c.clone()));
            }
            false
        });
        if changed.is_err() {
            break;
        }
    }
    by_peer.into_iter().map(|(_, c)| c).collect()
}

/// Waits for all futures (in order), without an extra crate.
async fn futures_join<F: std::future::Future + Send + 'static>(fs: Vec<F>) -> Vec<F::Output>
where
    F::Output: Send + 'static,
{
    let hs: Vec<_> = fs.into_iter().map(tokio::spawn).collect();
    let mut out = Vec::with_capacity(hs.len());
    for h in hs {
        if let Ok(v) = h.await {
            out.push(v);
        }
    }
    out
}

/// Providers of `name` with the kind `kind`, prepared (first report waited for at most 1 s).
async fn providers_of(b: &Balancer, name: &str, kind: u8) -> Result<Vec<Provider>, CallError> {
    if b.st.lock().unwrap().closed {
        return Err(call_error(CODE_UNREACHABLE, Some("balancer closed")));
    }
    let conns = connections(b).await;
    let mut found = Vec::new();
    for c in conns {
        let (b, name) = (b.clone(), name.to_string());
        found.push(async move {
            let ms = remote_manifest(&c).await.ok()?;
            let m = find_method(&ms, &name).filter(|m| m.kind == kind)?;
            let has_watch =
                find_method(&ms, "node.load.watch").is_some_and(|w| w.kind == KIND_OUTPUT);
            let info = info_of(&b, &c, has_watch);
            let mut rx = info.ready.subscribe();
            let _ = tokio::time::timeout(FIRST_REPORT_WAIT, rx.wait_for(|r| *r)).await;
            Some(Provider {
                conn: c,
                id: m.id,
                info,
            })
        });
    }
    let mut ps: Vec<Provider> = futures_join(found).await.into_iter().flatten().collect();
    ps.sort_by_key(|x| peer_of(&x.conn));
    Ok(ps)
}

fn map_get<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    match v {
        Value::Map(m) => m
            .iter()
            .find(|(k, _)| matches!(k, Value::Text(t) if t == key))
            .map(|(_, v)| v),
        _ => None,
    }
}

/// `needs` from `$describe`, overridden key by key.
pub fn needs_for(described: Option<&Value>, over: Option<&Needs>) -> Needs {
    let mut n = described
        .and_then(|d| parse_needs(d).ok())
        .unwrap_or_default();
    if let Some(o) = over {
        if o.must.is_some() {
            n.must = o.must.clone();
        }
        if o.should.is_some() {
            n.should = o.should.clone();
        }
        if o.important.as_ref().is_some_and(|i| !i.is_empty()) {
            n.important = o.important.clone();
        }
    }
    n
}

/// `needs` and `idempotent` from the first provider in peer-ID order that gives them.
fn described(ps: &[Provider], name: &str, over: Option<&Needs>) -> (Needs, bool) {
    let mut needs: Option<Value> = None;
    let mut idem: Option<bool> = None;
    for p in ps {
        let st = p.info.st.lock().unwrap();
        let Some(d) = st.description.as_ref().and_then(|d| map_get(d, name)) else {
            continue;
        };
        if needs.is_none() {
            needs = map_get(d, "needs").cloned();
        }
        if idem.is_none()
            && let Some(Value::Bool(v)) = map_get(d, "idempotent")
        {
            idem = Some(*v);
        }
    }
    (needs_for(needs.as_ref(), over), idem.unwrap_or(false))
}

fn candidate_of(
    o: &BalancerOptions,
    st: &BalState,
    p: &Provider,
    name: &str,
    now: f64,
) -> Candidate {
    let peer = peer_of(&p.conn);
    let mut i = p.info.st.lock().unwrap();
    let open = outbound_len(&p.conn).saturating_sub(usize::from(i.watching)) as u64;
    let mut c = Candidate {
        id: peer.clone(),
        rtt_ms: i.rtt_ms,
        own_open: open,
        hw: i.hw.clone(),
        state: st.health.state(&peer, now).to_string(),
        measured: st.measured.get(&(peer, name.to_string())).copied(),
        ..Default::default()
    };
    if let Some(load) = &i.load {
        let age = now - i.load_at;
        if age <= LOAD_STALE_MS {
            c.load = Some(load.clone());
            c.load_age_ms = age;
        } else {
            i.load = None; // older than 30 s: not kept (13.2)
        }
    }
    drop(i);
    // Groups only from tokens of trusted roots (PLANUNG GZ3, GZ6); without access unknown (GZ12).
    if let Some(a) = conn_access(&p.conn) {
        let roots = group_roots(trust_groups_from_of(&a), o.trust_groups_from.clone());
        let now_s = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs() as i64);
        let g = peer_groups(
            &mut a.authorizer.lock().unwrap(),
            &c.id,
            now_s,
            roots.as_deref(),
        );
        c.groups = Some(g.groups);
    }
    c
}

/// Roots that confirm groups: those of the node, narrowed by the balancer (PLANUNG GZ6);
/// `None` = all.
pub fn group_roots(
    node: Option<Vec<Vec<u8>>>,
    balancer: Option<Vec<Vec<u8>>>,
) -> Option<Vec<Vec<u8>>> {
    match (node, balancer) {
        (None, b) => b,
        (n, None) => n,
        (Some(n), Some(b)) => Some(n.into_iter().filter(|r| b.contains(r)).collect()),
    }
}

/// The groups as text for a message: inner lists with "or", between them "and".
fn groups_text(groups: &[Vec<String>]) -> String {
    groups
        .iter()
        .map(|one| one.join(" or "))
        .collect::<Vec<_>>()
        .join(" and ")
}

/// Ranked providers of a method, e.g. for a tool that shows the candidates (4e.4, 4e.5).
pub async fn balancer_candidates(
    b: &Balancer,
    name: &str,
    kind: u8,
    needs: Option<&Needs>,
) -> Result<(Vec<Ranked>, Vec<Excluded>, Needs), CallError> {
    let ps = providers_of(b, name, kind).await?;
    let (needs, _) = described(&ps, name, needs);
    let now = (b.now)();
    let cs: Vec<Candidate> = {
        let st = b.st.lock().unwrap();
        ps.iter()
            .map(|p| candidate_of(&b.o, &st, p, name, now))
            .collect()
    };
    let (ranked, excluded) = rank_baseline(&cs, &needs, b.o.must.as_ref());
    Ok((ranked, excluded, needs))
}

/// Picks a provider for one attempt; `tried` are left out (retry elsewhere).
async fn choose(
    b: &Balancer,
    name: &str,
    kind: u8,
    o: &BalanceOptions,
    tried: &HashSet<Vec<u8>>,
) -> Result<(Provider, bool), CallError> {
    let ps: Vec<Provider> = providers_of(b, name, kind)
        .await?
        .into_iter()
        .filter(|p| !tried.contains(&peer_of(&p.conn)))
        .collect();
    if ps.is_empty() {
        return Err(call_error(
            CODE_UNREACHABLE,
            Some(&format!("no provider for {name}")),
        ));
    }
    let (needs, idem) = described(&ps, name, o.needs.as_ref());
    let idem = o.idempotent.unwrap_or(idem);
    let mut st = b.st.lock().unwrap();
    let now = (b.now)();
    let cs: Vec<Candidate> = ps
        .iter()
        .map(|p| candidate_of(&b.o, &st, p, name, now))
        .collect();
    let (ranked, excluded) = rank_baseline(&cs, &needs, b.o.must.as_ref());
    let r = match o.mode.as_deref() {
        Some("key") => {
            let key = o
                .key
                .as_deref()
                .ok_or_else(|| call_error(400, Some("mode key needs a key")))?;
            by_key(&ranked, key)
        }
        Some("roundRobin") => {
            let turn = st.turns.entry(name.to_string()).or_insert(0);
            let t = *turn;
            *turn += 1;
            round_robin(&ranked, t)
        }
        None | Some("cost") => pick_two(&ranked, (b.random)(), (b.random)()),
        Some(m) => return Err(call_error(400, Some(&format!("unknown mode {m}")))),
    };
    let Some(r) = r else {
        // 503 names the groups when they left the providers out (PLANUNG GZ9).
        let groups: Vec<Vec<String>> = [needs.must.as_ref(), b.o.must.as_ref()]
            .into_iter()
            .flatten()
            .flat_map(|m| m.groups.clone().unwrap_or_default())
            .collect();
        if ranked.is_empty() && !groups.is_empty() && excluded.iter().any(|x| x.reason == "groups")
        {
            return Err(call_error(
                CODE_UNREACHABLE,
                Some(&format!(
                    "no provider for {name} proves the groups {}",
                    groups_text(&groups)
                )),
            ));
        }
        return Err(call_error(
            CODE_UNREACHABLE,
            Some(&format!("no provider for {name} fits")),
        ));
    };
    let p = ps
        .iter()
        .find(|p| peer_of(&p.conn) == r.candidate.id)
        .cloned()
        .expect("ranked provider");
    if r.candidate.state == "probe" {
        st.health.start_probe(&r.candidate.id);
    }
    drop(st);
    if let Some(f) = &o.on_choose {
        f(&PeerId(r.candidate.id.clone()));
    }
    Ok((p, idem))
}

/// Notes how an attempt ended; a cancellation (499) counts for nobody. `started`: kind 0 only.
fn note(
    b: &Balancer,
    p: &Provider,
    name: &str,
    started: Option<f64>,
    r: Result<(), &CallError>,
) -> Option<&'static str> {
    if matches!(r, Err(e) if e.code == CODE_CANCELED) {
        return None;
    }
    let outcome = match r {
        Ok(()) => "ok",
        Err(e) => outcome_of(e),
    };
    let peer = peer_of(&p.conn);
    let now = (b.now)();
    let mut st = b.st.lock().unwrap();
    st.health.note_outcome(&peer, outcome, now);
    if let (Some(started), "ok") = (started, outcome) {
        let k = (peer, name.to_string());
        let m = note_duration(st.measured.get(&k).copied(), now - started);
        st.measured.insert(k, m);
    }
    Some(outcome)
}

/// Ends a test call that told nothing about the provider when the attempt is over, also when
/// its future is dropped (canceled); after `note` this changes nothing.
struct Attempt<'a> {
    b: &'a Balancer,
    peer: Vec<u8>,
}

impl Drop for Attempt<'_> {
    fn drop(&mut self) {
        // no panic in drop, also while another one unwinds
        if let Ok(mut st) = self.b.st.lock() {
            st.health.end_probe(&self.peer);
        }
    }
}

/// Runs `attempt` at a chosen provider and retries elsewhere as 12.5 allows: at most twice,
/// only before the first item flowed (`attempt` returns whether one did with its error).
async fn with_retries<T, F, Fut>(
    b: &Balancer,
    name: &str,
    kind: u8,
    o: &BalanceOptions,
    mut attempt: F,
) -> Result<T, CallError>
where
    F: FnMut(Provider) -> Fut,
    Fut: std::future::Future<Output = Result<T, (CallError, bool)>>,
{
    let mut tried = HashSet::new();
    let mut round = 0;
    loop {
        let (p, idem) = choose(b, name, kind, o, &tried).await?;
        tried.insert(peer_of(&p.conn));
        let _attempt = Attempt {
            b,
            peer: peer_of(&p.conn),
        };
        let started = (kind == KIND_CALL).then(|| (b.now)());
        match attempt(p.clone()).await {
            Ok(v) => {
                note(b, &p, name, started, Ok(()));
                return Ok(v);
            }
            Err((e, item_seen)) => {
                let outcome = note(b, &p, name, started, Err(&e));
                match outcome {
                    Some(out) if round < MAX_RETRIES && may_retry(out, idem, item_seen) => {
                        round += 1
                    }
                    _ => return Err(e),
                }
            }
        }
    }
}

/// Simple call (kind 0) at a chosen provider.
pub async fn balanced_call(
    b: &Balancer,
    name: &str,
    args: Vec<Value>,
    o: &BalanceOptions,
) -> Result<Value, CallError> {
    with_retries(b, name, KIND_CALL, o, |p| {
        let args = args.clone();
        async move { invoke(&p.conn, p.id, args).await.map_err(|e| (e, false)) }
    })
    .await
}

/// NOTIFY (kind 4) to a chosen provider; there is no answer, so nothing is retried (12.5).
pub async fn balanced_notify(
    b: &Balancer,
    name: &str,
    args: Vec<Value>,
    o: &BalanceOptions,
) -> Result<(), CallError> {
    let (p, _) = choose(b, name, KIND_NOTIFY, o, &HashSet::new()).await?;
    let _attempt = Attempt {
        b,
        peer: peer_of(&p.conn),
    };
    notify_id(&p.conn, p.id, args).await.inspect_err(|e| {
        note(b, &p, name, None, Err(e));
    })
}

/// Notes an error of a stream that ends after its start (it still counts for the provider).
fn watch_end(b: &Balancer, p: &Provider, name: &str, s: &Stream) {
    let (b, p, name, end) = (b.clone(), p.clone(), name.to_string(), stream_end(s));
    tokio::spawn(async move {
        if let Err(e) = end.await {
            note(&b, &p, &name, None, Err(&e));
        }
    });
}

/// Call with output (kind 2) at a chosen provider. The stream stays with it (12.5); it is
/// retried elsewhere only if it ends with an error before the first item.
pub async fn balanced_source(
    b: &Balancer,
    name: &str,
    args: Vec<Value>,
    o: &BalanceOptions,
) -> Result<Stream, CallError> {
    with_retries(b, name, KIND_OUTPUT, o, |p| {
        let (args, b, name) = (args.clone(), b.clone(), name.to_string());
        async move {
            let s = open_stream(&p.conn, p.id, KIND_OUTPUT, args)
                .await
                .map_err(|e| (e, false))?;
            stream_wait_first(&s).await.map_err(|e| (e, false))?;
            watch_end(&b, &p, &name, &s);
            Ok(s)
        }
    })
    .await
}

/// Call in both directions (kind 3) at a chosen provider; retried elsewhere only if opening
/// fails (PLANUNG L18).
pub async fn balanced_duplex(
    b: &Balancer,
    name: &str,
    args: Vec<Value>,
    o: &BalanceOptions,
) -> Result<Stream, CallError> {
    with_retries(b, name, KIND_DUPLEX, o, |p| {
        let (args, b, name) = (args.clone(), b.clone(), name.to_string());
        async move {
            let s = open_stream(&p.conn, p.id, KIND_DUPLEX, args)
                .await
                .map_err(|e| (e, false))?;
            watch_end(&b, &p, &name, &s);
            Ok(s)
        }
    })
    .await
}

/// Call with input (kind 1) at a chosen provider. Retried elsewhere only while no item has
/// been sent; the first item is held back until then.
pub async fn balanced_sink(
    b: &Balancer,
    name: &str,
    args: Vec<Value>,
    input: impl IntoIterator<Item = Value, IntoIter: Send + 'static>,
    o: &BalanceOptions,
) -> Result<Value, CallError> {
    // the next item, held until it is sent, and the rest
    type Input = (Option<Value>, Box<dyn Iterator<Item = Value> + Send>);
    let it: Arc<Mutex<Input>> = Arc::new(Mutex::new((None, Box::new(input.into_iter()))));
    with_retries(b, name, KIND_INPUT, o, |p| {
        let (args, it) = (args.clone(), it.clone());
        async move {
            let s = open_stream(&p.conn, p.id, KIND_INPUT, args)
                .await
                .map_err(|e| (e, false))?;
            let mut flowed = false;
            loop {
                if stream_ended(&s) {
                    break;
                }
                let next = {
                    let mut g = it.lock().unwrap();
                    if g.0.is_none() {
                        g.0 = g.1.next();
                    }
                    g.0.clone()
                };
                let Some(v) = next else { break };
                if let Err(e) = stream_send(&s, v).await {
                    if stream_ended(&s) {
                        break; // the callee has already answered
                    }
                    return Err((e, flowed));
                }
                it.lock().unwrap().0 = None;
                flowed = true;
            }
            if !stream_ended(&s) {
                stream_close_send(&s).map_err(|e| (e, flowed))?;
            }
            stream_result(&s).await.map_err(|e| (e, flowed))
        }
    })
    .await
}
