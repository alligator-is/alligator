//! The handover of a new `appKey` between nodes (SPEC 2.6, PLANUNG GS13): `node.key.sync`, whose
//! renewals a node accepts, and who gets the keys from it. Same behaviour as js/src/key-share.ts and
//! go/key_share.go.
//!
//! - One call compares both sides: the caller names its renewals by their ID, the callee asks for
//!   those it does not know and then sends those the caller did not name. Keys travel only next to
//!   the renewal that names them, and so does on whose word it counts here.
//! - Each side decides for itself whether the other may have the keys, at this very moment.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use crate::audit::{audit, now_ms};
use crate::cbor::Value;
use crate::clock::monotonic_now;
use crate::config_check::MAX_APP_KEY;
use crate::hello::{FEATURE_KEY_SYNC, FEATURE_RENEWED};
use crate::identity::PeerId;
use crate::key_trust::{KeyTrust, may_have_keys, offered_renewals, take_trusted};
use crate::manifest::KIND_DUPLEX;
use crate::node::NodeSetup;
use crate::renewals::{
    KeyRing, KnownRenewal, MAX_RENEWAL_KEYS, MAX_RENEWALS, RenewalEntry, TakeResult,
    renewal_entry_from_value, renewal_entry_value, renewal_id, renewal_path_from_value,
    renewal_path_value, ring_key, take_renewal,
};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_FORBIDDEN, CODE_TIMEOUT, CODE_TOO_MANY, Call, CallError, Input, Output,
    RpcConn, RpcInner, ServiceMethod, call_error, hello_tokens_loaded, input_next, open_stream,
    output_send, rpc_closed, stream_close_send, stream_handler, stream_recv, stream_result,
    stream_send,
};

/// Name of the method that compares the renewals of two nodes.
pub const KEY_SYNC: &str = "node.key.sync";
/// Its fixed ID: a node with `FEATURE_KEY_SYNC` answers under it.
pub const KEY_SYNC_ID: u64 = 94;
/// Longest time for one comparison.
pub const KEY_SYNC_TIME: Duration = Duration::from_secs(30);
/// Calls per connection and minute; beyond that `429`.
pub const KEY_SYNC_PER_MINUTE: u32 = 10;
/// A comparison that failed is made again after this long (ms), after `403` later: the peer may show
/// another token by then.
pub const KEY_AGAIN_MS: u64 = 600_000;
/// The same after `403` (ms).
pub const KEY_REFUSED_MS: u64 = 3_600_000;

const MINUTE_MS: u64 = 60_000;

fn sync_describe() -> Value {
    crate::schema::json_value(&serde_json::json!({
        "desc": "compares the renewals of the network key and hands over what is missing on either side (2.6)",
        "args": {"t": "tuple", "elems": [{
            "t": "array",
            "items": {"t": "bytes", "min": 16, "max": 16},
            "max": MAX_RENEWALS,
            "desc": "IDs of the caller's renewals",
        }]},
        "result": {"t": "null"},
        "timeoutS": KEY_SYNC_TIME.as_secs(),
    }))
}

/// The handover of a running node: its own comparisons per connection, and which to make again
/// when.
pub struct KeyShare {
    pub trust: Arc<KeyTrust>,
    /// The open connections.
    conns: Box<dyn Fn() -> Vec<RpcConn> + Send + Sync>,
    /// The ring has something new: it is to be written, and whoever is excluded now has to go.
    changed: Box<dyn Fn() + Send + Sync>,
    state: Mutex<ShareState>,
}

/// By the address of the connection; the `Weak` next to it keeps the address from being used again.
#[derive(Default)]
struct ShareState {
    /// Running comparisons, and whether another one is to follow.
    running: HashMap<usize, bool>,
    /// When (monotonic, ms) to compare again.
    later: HashMap<usize, (Weak<RpcInner>, u64)>,
    /// Calls of the peer: since when they are counted, and how many.
    asked: HashMap<usize, (Weak<RpcInner>, u64, u32)>,
}

/// The handover of a node. `conns`: its open connections; `changed`: the ring has something new.
pub fn create_key_share(
    trust: Arc<KeyTrust>,
    conns: Box<dyn Fn() -> Vec<RpcConn> + Send + Sync>,
    changed: Box<dyn Fn() + Send + Sync>,
) -> Arc<KeyShare> {
    Arc::new(KeyShare {
        trust,
        conns,
        changed,
        state: Mutex::default(),
    })
}

fn has_renewals(n: &NodeSetup) -> bool {
    !n.keys.ring.lock().unwrap().renewals.is_empty()
}

fn says(c: &RpcConn, feature: u64) -> bool {
    let hello = c.remote_hello.as_ref();
    hello.is_some_and(|h| h.features & feature != 0)
}

fn key_of(c: &RpcConn) -> usize {
    Arc::as_ptr(c) as usize
}

// ---- Handover ----

type RenewalId = [u8; 16];

fn id_of(x: &KnownRenewal) -> RenewalId {
    renewal_id(&x.entry.note)
}

fn ids_value<'a>(ids: impl IntoIterator<Item = &'a RenewalId>) -> Value {
    let ids = ids.into_iter().map(|id| Value::Bytes(id.to_vec()));
    Value::Array(ids.collect())
}

/// `[renewal-entry, [* appKey], renewal-path]`: a renewal, the keys it names, as far as this node
/// has them, and on whose word it counts here.
fn item_of(s: &KeyShare, x: &KnownRenewal) -> Value {
    let ring = s.trust.setup.keys.ring.lock().unwrap();
    let keys = x.renewal.keys.iter().filter_map(|k| ring_key(&ring, &k.id));
    let keys = keys.map(|k| Value::Text(k.into())).collect();
    Value::Array(vec![
        renewal_entry_value(&x.entry),
        Value::Array(keys),
        renewal_path_value(&x.by),
    ])
}

/// IDs from the other side, each one once; `None` if it is no such list.
fn ids_of(v: Option<&Value>) -> Option<Vec<RenewalId>> {
    let Some(Value::Array(a)) = v else {
        return None;
    };
    if a.len() > MAX_RENEWALS {
        return None;
    }
    let mut ids = Vec::new();
    for x in a {
        let Value::Bytes(id) = x else { return None };
        let id = RenewalId::try_from(id.as_slice()).ok()?;
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    Some(ids)
}

/// The parts of an item; `None` if it has not the right form.
fn read_item(v: &Value) -> Option<(RenewalEntry, Vec<String>, Vec<[u8; 16]>)> {
    let Value::Array(v) = v else { return None };
    let [entry, Value::Array(keys), path] = v.as_slice() else {
        return None;
    };
    if keys.len() > MAX_RENEWAL_KEYS {
        return None;
    }
    let text = |k: &Value| match k {
        Value::Text(k) if (1..=MAX_APP_KEY).contains(&k.len()) => Some(k.clone()),
        _ => None,
    };
    let keys = keys.iter().map(text).collect::<Option<_>>()?;
    let path = renewal_path_from_value(path)?;
    Some((renewal_entry_from_value(entry)?, keys, path))
}

fn not_a_renewal() -> CallError {
    call_error(CODE_BAD_REQUEST, Some("not a renewal"))
}

/// The next comparison over this connection by itself, in so many ms; the earlier one counts.
fn ask_later(st: &mut ShareState, c: &RpcConn, wait: u64) {
    let at = monotonic_now() + wait;
    let next = st.later.entry(key_of(c));
    let next = next.or_insert_with(|| (Arc::downgrade(c), at));
    next.1 = next.1.min(at);
}

/// Takes over one item, true if it was new; an error if it has not the right form or not a valid
/// signature. What is refused only for now is asked for again: one of the clocks is wrong, or this
/// node does not know the signer yet.
fn take_item(s: &KeyShare, c: &RpcConn, from: &PeerId, v: &Value) -> Result<bool, CallError> {
    let n = &s.trust.setup;
    let r = read_item(v).map_or(TakeResult::Invalid, |(e, keys, path)| {
        take_trusted(&s.trust, Some(from), &e, &path, &keys, (n.keys.now)())
    });
    if !matches!(r, TakeResult::Ok | TakeResult::Known) {
        let detail = format!("renewal {}", r.code());
        let mut log = n.audit.lock().unwrap();
        audit(&mut log, "token", Some(&from.0), None, &detail, now_ms());
    }
    let wait = match r {
        TakeResult::Invalid => return Err(not_a_renewal()),
        TakeResult::Time => Some(KEY_AGAIN_MS),
        TakeResult::Signer => Some(KEY_REFUSED_MS),
        _ => None,
    };
    if let Some(wait) = wait {
        ask_later(&mut s.state.lock().unwrap(), c, wait);
    }
    Ok(r == TakeResult::Ok)
}

/// Something new from the peer of `from`. What follows from it happens when this is dropped: also
/// if the call ends early, because of an error, its time or the connection.
struct News<'a> {
    s: &'a Arc<KeyShare>,
    from: &'a RpcConn,
    any: bool,
}

impl Drop for News<'_> {
    fn drop(&mut self) {
        if self.any {
            (self.s.changed)();
            share_keys(self.s, Some(self.from));
        }
    }
}

/// Takes over at most `max` items. After a wrong one nothing more: an honest node never sends it.
/// What came before it is still good.
async fn take_items<F>(
    s: &Arc<KeyShare>,
    c: &RpcConn,
    max: usize,
    mut next: impl FnMut() -> F,
) -> Result<(), CallError>
where
    F: Future<Output = Result<Option<Value>, CallError>>,
{
    let from = c.peer.as_ref().ok_or(call_error(CODE_FORBIDDEN, None))?;
    let mut news = News {
        s,
        from: c,
        any: false,
    };
    let mut n = 0;
    while let Some(v) = next().await? {
        if n >= max {
            return Err(not_a_renewal());
        }
        news.any |= take_item(s, c, from, &v)?;
        n += 1;
    }
    Ok(())
}

fn limited(s: &KeyShare, c: &RpcConn) -> bool {
    let now = monotonic_now();
    let mut st = s.state.lock().unwrap();
    let fresh = || (Arc::downgrade(c), now, 0);
    let a = st.asked.entry(key_of(c)).or_insert_with(fresh);
    if now.saturating_sub(a.1) >= MINUTE_MS {
        *a = fresh();
    }
    a.2 += 1;
    a.2 > KEY_SYNC_PER_MINUTE
}

/// `node.key.sync [[* renewal-id]]` (ID 94, kind 3): without anything to hand over `null` at once.
/// Otherwise the first item names the renewals the callee wants; the caller sends them as input, if
/// the callee may have the keys, and ends it. Then the callee sends what the caller did not name, or
/// `403` if it may not have it.
pub fn key_sync_method(s: &Arc<KeyShare>, id: u64) -> ServiceMethod {
    let s = s.clone();
    ServiceMethod {
        name: KEY_SYNC.into(),
        id,
        handler: stream_handler(KIND_DUPLEX, move |call: Call, input, output| {
            let s = s.clone();
            async move { answer(&s, &call, &input, &output).await }
        }),
        describe: Some(sync_describe()),
    }
}

async fn answer(
    s: &Arc<KeyShare>,
    call: &Call,
    input: &Input,
    output: &Output,
) -> Result<Value, CallError> {
    let forbidden = || call_error(CODE_FORBIDDEN, None);
    let peer = call.peer.as_ref().ok_or_else(forbidden)?;
    if limited(s, &call.conn) {
        return Err(call_error(CODE_TOO_MANY, None));
    }
    let named = ids_of(call.args.first()).unwrap_or_default();
    let theirs: HashSet<RenewalId> = named.iter().copied().collect();
    let ring = &s.trust.setup.keys.ring;
    let mine: HashSet<RenewalId> = ring.lock().unwrap().renewals.iter().map(id_of).collect();
    let want: Vec<&RenewalId> = named.iter().filter(|id| !mine.contains(*id)).collect();
    let missing = || {
        let mut rest = offered_renewals(&s.trust);
        rest.retain(|x| !theirs.contains(&id_of(x)));
        rest
    };
    if want.is_empty() {
        if missing().is_empty() {
            return Ok(Value::Null);
        }
        // for a peer without a claim nothing is written, not even which renewals are missing here
        if !may_have_keys(&s.trust, peer) {
            return Err(forbidden());
        }
    }
    let n = want.len();
    output_send(output, ids_value(want)).await?;
    take_items(s, &call.conn, n, || input_next(input)).await?;
    // first what there is to say, then whether the caller may have it: what has just come, from
    // here or elsewhere, may exclude it
    let rest = missing();
    if !rest.is_empty() && !may_have_keys(&s.trust, peer) {
        return Err(forbidden());
    }
    for x in &rest {
        output_send(output, item_of(s, x)).await?;
    }
    Ok(Value::Null)
}

async fn in_time<T>(call: impl Future<Output = Result<T, CallError>>) -> Result<T, CallError> {
    let late = |_| Err(call_error(CODE_TIMEOUT, None));
    let r = tokio::time::timeout(KEY_SYNC_TIME, call).await;
    r.unwrap_or_else(late)
}

/// One comparison as the caller; false if the peer wanted something it may not have now.
async fn sync_once(s: &Arc<KeyShare>, c: &RpcConn) -> Result<bool, CallError> {
    let peer = c.peer.as_ref().ok_or(call_error(CODE_FORBIDDEN, None))?;
    let offered = offered_renewals(&s.trust);
    let mine: Vec<RenewalId> = offered.iter().map(id_of).collect();
    // ends when it is dropped
    let st = open_stream(c, KEY_SYNC_ID, KIND_DUPLEX, vec![ids_value(&mine)]).await?;
    let mut given = true;
    if let Some(first) = stream_recv(&st).await? {
        let not_ids = || call_error(CODE_BAD_REQUEST, Some("not a list of renewal IDs"));
        let want = ids_of(Some(&first)).ok_or_else(not_ids)?;
        given = want.is_empty() || may_have_keys(&s.trust, peer);
        if given {
            for x in offered.iter().filter(|x| want.contains(&id_of(x))) {
                stream_send(&st, item_of(s, x)).await?;
            }
        }
        stream_close_send(&st)?;
        take_items(s, c, MAX_RENEWALS, || stream_recv(&st)).await?;
    }
    stream_result(&st).await?;
    Ok(given)
}

/// A comparison that has begun; when it is dropped before its end, another one may begin.
struct Running<'a>(&'a KeyShare, Option<usize>);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        if let Some(key) = self.1 {
            self.0.state.lock().unwrap().running.remove(&key);
        }
    }
}

/// Compares the renewals with the peer of a connection. If a comparison is running there already,
/// another one follows it. An older node, which does not say that it knows the method, is not asked:
/// the ID may belong to something else there. After an error it is tried again later, see
/// [`key_sweep`].
pub async fn sync_keys(s: &Arc<KeyShare>, c: &RpcConn) {
    if c.peer.is_none() || rpc_closed(c) || !says(c, FEATURE_KEY_SYNC) {
        return;
    }
    let key = key_of(c);
    {
        let mut st = s.state.lock().unwrap();
        if let Some(again) = st.running.get_mut(&key) {
            *again = true;
            return;
        }
        st.running.insert(key, false);
        st.later.remove(&key);
    }
    let mut running = Running(s, Some(key));
    // what the peer may have depends on the tokens it is just showing
    hello_tokens_loaded(c).await;
    loop {
        let r = in_time(sync_once(s, c)).await;
        let open = !rpc_closed(c);
        let mut st = s.state.lock().unwrap();
        let again = st.running.insert(key, false) == Some(true);
        // also after an error: there is something new since then
        if again && open {
            continue;
        }
        // together with the last look at `again`: whoever has news from here on begins anew
        st.running.remove(&key);
        running.1 = None;
        let wait = match r {
            Ok(true) => None,
            Err(e) if e.code != CODE_FORBIDDEN => Some(KEY_AGAIN_MS),
            _ => Some(KEY_REFUSED_MS),
        };
        if let Some(wait) = wait.filter(|_| open) {
            ask_later(&mut st, c, wait);
        }
        return;
    }
}

/// [`sync_keys`] in the background.
pub fn start_sync(s: &Arc<KeyShare>, c: &RpcConn) {
    let (s, c) = (s.clone(), c.clone());
    // without a runtime the node is just ending
    if let Ok(rt) = tokio::runtime::Handle::try_current() {
        rt.spawn(async move { sync_keys(&s, &c).await });
    }
}

/// A new connection: whoever dialed it asks if one of the two sides has renewals. The other one asks
/// only if the first renewal has come since its HELLO: the one who dialed does not know of it. In a
/// network that has never renewed its key, nothing is sent.
pub fn meet_keys(s: &Arc<KeyShare>, c: &RpcConn) {
    let own = has_renewals(&s.trust.setup);
    let asks = match c.initiator {
        true => own || says(c, FEATURE_RENEWED),
        false => own && c.named & FEATURE_RENEWED == 0,
    };
    if asks {
        start_sync(s, c);
    }
}

/// Something new: every connected peer hears of it, except the one it came from.
pub fn share_keys(s: &Arc<KeyShare>, except: Option<&RpcConn>) {
    for c in (s.conns)() {
        if except.is_none_or(|e| !Arc::ptr_eq(e, &c)) {
            start_sync(s, &c);
        }
    }
}

/// Makes comparisons again that have failed or brought something refused for now, once their time
/// has come (`now`: monotonic, ms); forgets closed connections.
pub fn key_sweep(s: &Arc<KeyShare>, now: u64) {
    let due: Vec<RpcConn> = {
        let mut st = s.state.lock().unwrap();
        let open = |c: &Weak<RpcInner>| c.upgrade().is_some_and(|c| !rpc_closed(&c));
        st.later.retain(|_, (c, _)| open(c));
        st.asked.retain(|_, (c, _, _)| open(c));
        let due = st.later.values().filter(|(_, at)| now >= *at);
        due.filter_map(|(c, _)| c.upgrade()).collect()
    };
    due.iter().for_each(|c| start_sync(s, c));
}

// ---- Without an own node ----

/// A caller without a node, e.g. a command that calls another computer: takes over what the called
/// node knows about the network key and gives nothing. It believes that node, so `ring` may only be
/// used for calls to this one. True if there was something new; an error `403` if the caller shows
/// no valid token. What came before an error stays in `ring`. `now`: Unix time in ms.
pub async fn learn_keys(c: &RpcConn, ring: &mut KeyRing, now: u64) -> Result<bool, CallError> {
    if !says(c, FEATURE_KEY_SYNC) || !says(c, FEATURE_RENEWED) {
        return Ok(false);
    }
    in_time(learn(c, ring, now)).await
}

async fn learn(c: &RpcConn, ring: &mut KeyRing, now: u64) -> Result<bool, CallError> {
    let mine: Vec<RenewalId> = ring.renewals.iter().map(id_of).collect();
    // ends when it is dropped
    let st = open_stream(c, KEY_SYNC_ID, KIND_DUPLEX, vec![ids_value(&mine)]).await?;
    stream_close_send(&st)?;
    let mut news = false;
    // first what the node wants to have, then what it hands over
    if let Some(first) = stream_recv(&st).await? {
        ids_of(Some(&first)).ok_or_else(not_a_renewal)?;
    }
    let mut n = 0;
    while let Some(v) = stream_recv(&st).await? {
        let (e, keys, _) = read_item(&v)
            .filter(|_| n < MAX_RENEWALS)
            .ok_or_else(not_a_renewal)?;
        match take_renewal(ring, &e, &keys, now, |_, _| Some(Default::default())) {
            TakeResult::Invalid => return Err(not_a_renewal()),
            r => news |= r == TakeResult::Ok,
        }
        n += 1;
    }
    stream_result(&st).await?;
    Ok(news)
}
