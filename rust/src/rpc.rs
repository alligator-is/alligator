//! Calls (SPEC 6, Appendix E): kind 0 and streams with credits. The state of each call
//! comes from callstate.rs. NOTIFY has no state.

use crate::access::{
    Access, access_closed, access_opened, bundle_from_value, bundle_value, store_get, store_put,
};
use crate::audit::{AuditLog, audit, now_ms};
use crate::authorizer::{
    CallFacts, TokenBundle, add_token, authorize, peer_token_count, root_pq_key, token_ref,
    tokens_per_peer,
};
use crate::bundle::pad_message;
use crate::callstate::{
    AppEvent, CallEvent, CallPhase, CallState, CallStep, LocalError, call_active, new_call_state,
    step_call,
};
use crate::cbor::Value;
use crate::frames::{Frame, decode_frames, encode_frames};
use crate::hello::Hello;
use crate::identity::PeerId;
use crate::manifest::{
    FIRST_APP_METHOD_ID, KIND_CALL, KIND_DUPLEX, KIND_INPUT, KIND_NOTIFY, METHOD_DESCRIBE,
    METHOD_MANIFEST, METHOD_PRESENT, METHOD_TOKEN, ManifestCache, Method, cache_get, cache_put,
    create_manifest_cache, decode_manifest, encode_manifest, find_method, manifest_hash,
    verify_manifest,
};
use crate::manifest::{
    KIND_OUTPUT, METHOD_GOAWAY, METHOD_INVITE, METHOD_LOOKUP, METHOD_PING, METHOD_REVOCATIONS,
};
use crate::noise::{Transport, decrypt, encrypt};
use crate::revocations::{
    MAX_REVOCATIONS_PER_POLL, RevocationResult, RevocationStore, add_revocation,
    learn_root_pq_keys, prune_revocations, revocations_since, revoked_ids,
};
use crate::transport::BoxStream;
use crate::transport::{MAX_PLAINTEXT, SecureConn, TransportError, read_frame, write_frame};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::io::{ReadHalf, WriteHalf};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, watch};
use tokio::task::AbortHandle;

/// Error codes (SPEC 6.4).
pub const CODE_BAD_REQUEST: u64 = 400;
pub const CODE_FORBIDDEN: u64 = 403;
pub const CODE_NOT_FOUND: u64 = 404;
pub const CODE_TOO_MANY: u64 = 429;
/// Not run, the connection goes away (`$goaway`, PLANUNG VM11).
pub const CODE_GOING_AWAY: u64 = 421;
pub const CODE_CANCELED: u64 = 499;
pub const CODE_INTERNAL: u64 = 500;
/// Local only, never sent.
pub const CODE_CONNECTION_LOST: u64 = 502;
pub const CODE_UNREACHABLE: u64 = 503;
/// The handler ran longer than allowed, or waited that long for credits (SPEC 4, 6.4).
pub const CODE_TIMEOUT: u64 = 504;
/// No bytes for this long while calls are open: `$ping` (SPEC 4, PLANUNG LB2).
pub const DEFAULT_PING_AFTER: Duration = Duration::from_secs(30);
/// No answer to `$ping` for this long: the connection is lost.
pub const DEFAULT_PING_TIMEOUT: Duration = Duration::from_secs(30);
/// Maximum duration of a handler for calls and NOTIFY, and of a blocked send (SPEC 4,
/// `limits.handlerTimeoutS`).
pub const DEFAULT_HANDLER_TIMEOUT: Duration = Duration::from_secs(300);
/// Local only, never sent (600–999, SPEC 6.4): an item or a result violates `item` or
/// `result` from `$describe` (9.3). The message names the place, e.g. `result.total: type`.
pub const CODE_SCHEMA: u64 = 600;
pub const FIRST_APP_ERROR_CODE: u64 = 1000;
pub const DEFAULT_MAX_INBOUND: usize = 64;
pub const DEFAULT_MAX_OUTBOUND: usize = 64;
pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(300);
/// Byte budget per connection for ITEMs not yet picked up (SPEC 6.5, 9.2).
pub const DEFAULT_MAX_BUFFERED: usize = 8 << 20;
const MESSAGE_MAX: usize = 1024;

/// Result of a call that ends with ERROR. Handlers return it for a specific code.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CallError {
    pub code: u64,
    pub message: Option<String>,
}

impl std::fmt::Display for CallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.message {
            Some(m) if self.code == CODE_SCHEMA => write!(f, "schema violated: {m}"),
            Some(m) => write!(f, "call ended with {}: {m}", self.code),
            None => write!(f, "call ended with {}", self.code),
        }
    }
}

impl std::error::Error for CallError {}

pub fn call_error(code: u64, message: Option<&str>) -> CallError {
    CallError {
        code,
        message: message.map(Into::into),
    }
}

/// May the code be sent? 400–599 except 502, or from 1000 on.
pub fn sendable_code(code: u64) -> bool {
    ((400..=599).contains(&code) && code != CODE_CONNECTION_LOST) || code >= FIRST_APP_ERROR_CODE
}

/// Received codes: disallowed ones count as 500.
pub fn received_code(code: u64) -> u64 {
    if sendable_code(code) {
        code
    } else {
        CODE_INTERNAL
    }
}

/// An incoming call for the handler. On cancellation or connection end, the
/// execution of the handler is aborted (its future is dropped).
pub struct Call {
    pub peer: Option<PeerId>,
    pub method: String,
    pub args: Vec<Value>,
    pub conn: RpcConn,
}

pub type HandlerFuture = Pin<Box<dyn Future<Output = Result<Value, CallError>> + Send>>;
type CallFn = Arc<dyn Fn(Call) -> HandlerFuture + Send + Sync>;
type StreamFn = Arc<dyn Fn(Call, Input, Output) -> HandlerFuture + Send + Sync>;

/// Hook for errors of own handlers that do not go to the other side (SPEC 6).
pub type HandlerErrorHook = Arc<dyn Fn(&str, &CallError) + Send + Sync>;

/// The own tokens for a connection to one peer (SPEC 8.7, PLANUNG EL26): the HELLO, `$token`
/// and `$present` use the same choice, at most 8.
pub type TokensFor = Arc<dyn Fn(&PeerId) -> Vec<TokenBundle> + Send + Sync>;

/// Input of a stream handler: yields items until the DONE of the input, with kind 2
/// the end right away (`input_next`).
pub struct Input {
    s: Stream,
    active: bool,
}

/// Output of a stream handler: `output_send` sends an item and waits without credit;
/// with kind 1 it is an error.
pub struct Output {
    s: Stream,
}

/// What a method runs: kind 0, a stream with kind 1 to 3 or NOTIFY (kind 4,
/// the result is dropped).
#[derive(Clone)]
pub enum Handler {
    Call(CallFn),
    Stream(u8, StreamFn),
    Notify(CallFn),
}

/// Builds a handler for kind 0 from an async function.
pub fn handler<F, Fut>(f: F) -> Handler
where
    F: Fn(Call) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<Value, CallError>> + Send + 'static,
{
    Handler::Call(Arc::new(move |c| Box::pin(f(c))))
}

/// Builds a handler for kind 1 to 3 in the form `(call, input, output)` (SPEC 6):
/// `input_next` reads the input, `output_send` writes the output, the return value
/// is the result.
pub fn stream_handler<F, Fut>(kind: u8, f: F) -> Handler
where
    F: Fn(Call, Input, Output) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<Value, CallError>> + Send + 'static,
{
    Handler::Stream(kind, Arc::new(move |c, i, o| Box::pin(f(c, i, o))))
}

/// Next item of a handler's input, `None` at the end of the input.
pub async fn input_next(i: &Input) -> Result<Option<Value>, CallError> {
    if !i.active {
        return Ok(None);
    }
    stream_recv(&i.s).await
}

/// Sends an item from a handler; without credit it waits (SPEC 6.3).
pub async fn output_send(o: &Output, value: Value) -> Result<(), CallError> {
    stream_send(&o.s, value).await
}

/// Builds a handler for NOTIFY (kind 4); its result is dropped.
pub fn notify_handler<F, Fut>(f: F) -> Handler
where
    F: Fn(Call) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<Value, CallError>> + Send + 'static,
{
    Handler::Notify(Arc::new(move |c| Box::pin(f(c))))
}

fn handler_kind(h: &Handler) -> u8 {
    match h {
        Handler::Call(_) => KIND_CALL,
        Handler::Stream(k, _) => *k,
        Handler::Notify(_) => KIND_NOTIFY,
    }
}

pub struct ServiceMethod {
    pub name: String,
    pub id: u64,
    pub handler: Handler,
    /// For `$describe` (SPEC 7.2), optional.
    pub describe: Option<Value>,
}

/// What a node offers: manifest, handlers and descriptions.
pub struct Service {
    pub manifest: Vec<Method>,
    pub manifest_bytes: Vec<u8>,
    pub manifest_hash: Vec<u8>,
    pub handlers: HashMap<u64, (String, Handler)>,
    pub describe: Value,
    /// Schema of the arguments per method (`args` from the description, 7.2, 9.3).
    pub args: HashMap<u64, Value>,
    /// Schema of the items of the input stream per method (`input`, 7.2).
    pub inputs: HashMap<u64, Value>,
    /// Schema of the items of the output stream per method (`item`, 7.2, 9.3).
    pub items: HashMap<u64, Value>,
    /// Schema of the result per method (`result`, 7.2, 9.3).
    pub results: HashMap<u64, Value>,
    /// `timeoutS` per method from the description (SPEC 4, 7.2): `None` = no limit.
    pub timeouts: HashMap<u64, Option<Duration>>,
}

/// Checks the methods and builds manifest and hash (streams only with kind 1 to 3).
pub fn create_service(
    methods: Vec<ServiceMethod>,
) -> Result<Arc<Service>, crate::manifest::ManifestError> {
    let mut ms = Vec::new();
    for m in &methods {
        // Check schemas already when creating (7.2): a broken schema would make every call
        // fail
        if let Some(bad) = m.describe.as_ref().and_then(crate::schema::describe_fault) {
            return Err(crate::manifest::ManifestError::Schema(format!(
                "method {}: schema {bad}",
                m.name
            )));
        }
        let kind = handler_kind(&m.handler);
        if let Handler::Stream(k, _) = m.handler
            && !(KIND_INPUT..=KIND_DUPLEX).contains(&k)
        {
            return Err(crate::manifest::ManifestError::Invalid);
        }
        ms.push(Method {
            name: m.name.clone(),
            id: m.id,
            kind,
        });
    }
    let manifest_bytes = encode_manifest(&ms)?;
    let mut describe = Vec::new();
    let mut handlers = HashMap::new();
    let mut args = HashMap::new();
    let mut inputs = HashMap::new();
    let mut items = HashMap::new();
    let mut results = HashMap::new();
    let mut timeouts = HashMap::new();
    for m in methods {
        if let Some(Value::Map(d)) = &m.describe {
            for (k, s) in d {
                match k {
                    Value::Text(t) if t == "args" => _ = args.insert(m.id, s.clone()),
                    Value::Text(t) if t == "input" => _ = inputs.insert(m.id, s.clone()),
                    Value::Text(t) if t == "item" => _ = items.insert(m.id, s.clone()),
                    Value::Text(t) if t == "result" => _ = results.insert(m.id, s.clone()),
                    Value::Text(t) if t == "timeoutS" => {
                        let n = match s {
                            Value::Int(n) => (*n).clamp(0, 86_400) as u64,
                            _ => 0,
                        };
                        timeouts.insert(m.id, (n > 0).then(|| Duration::from_secs(n)));
                    }
                    _ => {}
                }
            }
        }
        if let Some(d) = m.describe {
            describe.push((Value::Text(m.name.clone()), d));
        }
        handlers.insert(m.id, (m.name, m.handler));
    }
    Ok(Arc::new(Service {
        manifest: decode_manifest(&manifest_bytes)?,
        manifest_hash: manifest_hash(&manifest_bytes).to_vec(),
        manifest_bytes,
        handlers,
        describe: Value::Map(describe),
        args,
        inputs,
        items,
        results,
        timeouts,
    }))
}

pub struct RpcConfig {
    /// Open incoming calls (SPEC 6.5).
    pub max_inbound: usize,
    /// Own open calls; further ones wait (SPEC 6.5).
    pub max_outbound: usize,
    /// Close when there are no open calls (SPEC 9.2); `None` = never.
    pub idle_timeout: Option<Duration>,
    /// Byte budget for ITEMs the application has not picked up yet (SPEC 6.5, 9.2);
    /// above it, nothing more is read from the socket.
    pub max_buffered_bytes: usize,
    /// Cache for manifests of the other side.
    pub cache: Arc<Mutex<ManifestCache>>,
    /// Reports errors of own handlers that do not go to the other side (SPEC 6, 9.3): errors
    /// and crashes of NOTIFY handlers and everything that goes out as ERROR 500. For
    /// logging; the hook must not send anything.
    pub on_handler_error: Option<HandlerErrorHook>,
    /// Check own results and items against `result` and `item` from `$describe` before
    /// sending (SPEC 9.3): a violation goes out as ERROR 500 without text, the place only
    /// to `on_handler_error` (code `CODE_SCHEMA`). Default on; off only when the check is
    /// too expensive.
    pub check_output: bool,
    /// Access of the node (SPEC 8.5, 8.10; access.rs): load tokens, admit, check every
    /// call. `None`: everything allowed (only for tests and local tools).
    pub access: Option<Arc<Access>>,
    /// Own tokens: their refs go into the HELLO, `$token` delivers them (8.7).
    pub tokens: Vec<TokenBundle>,
    /// The own tokens for a connection to one peer (8.7, PLANUNG EL26): replaces `tokens`
    /// once the peer is known (HELLO_R, `$token`, `$present`).
    pub tokens_for: Option<TokensFor>,
    /// Revocations of the node (SPEC 8.8; revocations.rs): answers `$revocations` and
    /// polls the other side at most once per interval per root. New entries go
    /// into the authorizer of `access`.
    pub revocations: Option<Arc<Mutex<RevocationStore>>>,
    /// Audit log of the node (SPEC 9.3; audit.rs): 403, invalid tokens,
    /// connection errors and connections that miss the admission deadline.
    /// `serve_listener` also writes the rejected connections (9.2) into it.
    pub audit: Option<Arc<Mutex<AuditLog>>>,
    /// Own record and record store (SPEC 2, 7.1; lookup.rs): answers `$lookup`;
    /// every connection registers there for the one hop.
    pub lookup: Option<Arc<crate::lookup::Lookup>>,
    /// Calls open and nothing received for this long: `$ping` (SPEC 4, PLANUNG LB2);
    /// `None` = never.
    pub ping_after: Option<Duration>,
    /// No answer to `$ping` for this long: the connection is lost (`502` locally).
    pub ping_timeout: Duration,
    /// Maximum duration of handlers for calls and NOTIFY, and of a blocked send in a
    /// stream (SPEC 4, PLANUNG LB3/LB4); `timeoutS` in `$describe` replaces it per method.
    /// `None` = no limit.
    pub handler_timeout: Option<Duration>,
    /// Answers `$invite` (ID 7, PLANUNG EL9–EL12); without it `$invite` is `ERROR 404`. Set
    /// by the node from node.json with `invite`.
    pub invite: Option<InviteHook>,
    /// Key of the brake for `$invite` (EL11): IPv4 address, IPv6 /64 or `relay:<peer-id
    /// hex>`; set by `serve_conn`. `None` (local transport, own connections): no `$invite`.
    pub invite_from: Option<String>,
}

/// One `$invite` (PLANUNG EL9): the caller, the key of the brake (EL11) and the arguments.
pub struct InviteQuery {
    pub peer: PeerId,
    pub from: String,
    pub args: Vec<Value>,
}

/// Redeems: the result for the caller and the token it now holds, which counts as
/// presented (EL12).
pub type InviteHook = Arc<
    dyn Fn(
            InviteQuery,
        ) -> Pin<Box<dyn Future<Output = Result<(Value, TokenBundle), CallError>> + Send>>
        + Send
        + Sync,
>;

/// Longest rest of the admission deadline during `$invite` (EL12, confirmation by a human).
pub const INVITE_REST_MAX: Duration = Duration::from_secs(120);

impl Default for RpcConfig {
    fn default() -> Self {
        RpcConfig {
            max_inbound: DEFAULT_MAX_INBOUND,
            max_outbound: DEFAULT_MAX_OUTBOUND,
            idle_timeout: Some(DEFAULT_IDLE_TIMEOUT),
            max_buffered_bytes: DEFAULT_MAX_BUFFERED,
            cache: Arc::new(Mutex::new(create_manifest_cache(16))),
            on_handler_error: None,
            check_output: true,
            access: None,
            tokens: Vec::new(),
            tokens_for: None,
            revocations: None,
            audit: None,
            lookup: None,
            ping_after: Some(DEFAULT_PING_AFTER),
            ping_timeout: DEFAULT_PING_TIMEOUT,
            handler_timeout: Some(DEFAULT_HANDLER_TIMEOUT),
            invite: None,
            invite_from: None,
        }
    }
}

/// What belongs to a call: the state from callstate.rs and what the application still
/// has to pick up.
struct EntryData {
    st: CallState,
    /// received ITEMs; at most as many as credits have been granted
    items: VecDeque<Value>,
    /// estimated size of each ITEM in `items`
    sizes: VecDeque<usize>,
    /// bytes that still count in the connection's budget
    held: usize,
    /// caller: result or error for the application
    result: Option<Result<Value, CallError>>,
    /// callee: input ended with DONE
    in_done: bool,
    /// callee: task of the handler
    task: Option<AbortHandle>,
    /// Schemas of the output (`item`, `result`; 7.2, 9.3): the callee checks what it
    /// sends, the caller with `validate` what it receives.
    item_schema: Option<Value>,
    result_schema: Option<Value>,
    /// first violation of `item_schema`/`result_schema`; the call ends with it
    out_fault: Option<CallError>,
    /// caller: slot under `max_outbound`, freed together with the ID
    slot: Option<OwnedSemaphorePermit>,
    /// callee: longest wait for credits when sending (PLANUNG LB4); `None` = no limit
    send_timeout: Option<Duration>,
}

/// A call on one side. Always lock `State` first, then `data`.
struct Entry {
    id: u64,
    callee: bool,
    /// callee: schema of the items of the input stream (`input`, 7.2)
    input: Option<Value>,
    data: Mutex<EntryData>,
    /// counts every change; a waiter subscribes before checking
    changed: watch::Sender<u64>,
}

type EntryRef = Arc<Entry>;

struct State {
    out: HashMap<u64, EntryRef>,
    inbound: HashMap<u64, EntryRef>,
    /// running handlers for NOTIFY; they count like open calls (SPEC 6.5)
    notes: HashMap<u64, AbortHandle>,
    next_note: u64,
    closed: bool,
    /// being drained (SPEC 5.2) or going away: no new own calls
    draining: bool,
    /// own `$goaway` sent: later CALLs get 421 (VM11)
    goaway_sent: bool,
    /// reason of the other side's `$goaway`, once received: no new own calls here
    goaway_recv: Option<u64>,
    /// a watch closes the connection once nothing is open
    watching: bool,
    last: Instant,
    /// last received message (for `$ping`, PLANUNG LB2)
    last_recv: Instant,
    /// a `$ping` is under way
    pinging: bool,
    reader: Option<AbortHandle>,
    /// closed mode: peer admitted (8.10)
    admitted: bool,
    /// own outgoing connection after the deadline without admission: CALLs get 403 (8.10)
    refused: bool,
    /// CALLs held back before admission or during `hello_load`
    pending: Vec<(u64, u64, Vec<Value>)>,
    /// tokens from the HELLO are still being loaded (8.7); CALLs wait, at most until the deadline
    hello_load: bool,
    /// end of the admission deadline (8.10)
    admit_deadline: Option<Instant>,
    /// running `$invite` calls; meanwhile the deadline rests with what was left, at most
    /// until the second instant (EL12)
    invites: u32,
    resting: Option<(Duration, Instant)>,
}

pub struct RpcInner {
    pub peer: Option<PeerId>,
    /// runs over a relay (13.3, PLANUNG VM6b)
    relayed: std::sync::atomic::AtomicBool,
    /// called once when one side says `$goaway` (connection manager)
    on_going_away: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    pub initiator: bool,
    pub remote_hello: Option<Hello>,
    pub level: u8,
    service: Arc<Service>,
    max_inbound: usize,
    slots: Arc<Semaphore>,
    cache: Arc<Mutex<ManifestCache>>,
    on_handler_error: Option<HandlerErrorHook>,
    check_output: bool,
    /// `$describe` of the other side, fetched once (the service does not change while
    /// connected)
    described: Mutex<Option<Value>>,
    /// Encoded frames for the write task (bundling, SPEC 5).
    queue: mpsc::UnboundedSender<Vec<u8>>,
    transport: Mutex<Transport>,
    sent_messages: AtomicU64,
    sent_frames: AtomicU64,
    /// bytes of ITEMs not picked up, and the budget (SPEC 6.5)
    buffered: AtomicUsize,
    max_buffered: usize,
    /// wakes the read loop when the budget frees up
    buf_free: tokio::sync::Notify,
    state: Mutex<State>,
    live: watch::Sender<bool>,
    done: watch::Sender<bool>,
    /// Graceful close asked: the write task sends what is queued, then ends the write side.
    closing: watch::Sender<bool>,
    /// true once the tokens from the remote HELLO are loaded or failed (8.7)
    hello_tokens: watch::Sender<bool>,
    access: Option<Arc<Access>>,
    revocations: Option<Arc<Mutex<RevocationStore>>>,
    audit: Option<Arc<Mutex<AuditLog>>>,
    /// address of the other side (for the audit log and admin.peers)
    remote_addr: Option<std::net::SocketAddr>,
    /// own tokens by token-ref
    own: Mutex<HashMap<Vec<u8>, TokenBundle>>,
    lookup: Option<Arc<crate::lookup::Lookup>>,
    invite: Option<InviteHook>,
    invite_from: Option<String>,
    /// wakes the admission deadline when it rests or runs on (EL12)
    admit_wake: tokio::sync::Notify,
    ping_timeout: Duration,
    handler_timeout: Option<Duration>,
}

/// A connection over which both sides send calls (cheap to clone).
pub type RpcConn = Arc<RpcInner>;

/// The own tokens for a connection to `peer`: `tokens_for` if set and the peer is known,
/// otherwise `tokens` (SPEC 8.7, PLANUNG EL26).
pub fn own_tokens(cfg: &RpcConfig, peer: Option<&PeerId>) -> Vec<TokenBundle> {
    match (&cfg.tokens_for, peer) {
        (Some(f), Some(p)) => f(p),
        _ => cfg.tokens.clone(),
    }
}

/// Starts the call layer on a connection after the HELLO. `service = None`: no
/// own methods.
pub fn serve_rpc(conn: SecureConn, service: Option<Arc<Service>>, cfg: RpcConfig) -> RpcConn {
    let remote_addr = conn.remote_addr;
    let relayed = conn.relayed;
    let own = own_tokens(&cfg, conn.remote_peer_id.as_ref())
        .into_iter()
        .map(|b| (token_ref(&b.token), b))
        .collect();
    let (read, write) = tokio::io::split(conn.stream);
    let (queue, rx) = mpsc::unbounded_channel();
    let admitted = cfg.access.as_ref().is_none_or(|a| a.open);
    let c = Arc::new(RpcInner {
        peer: conn.remote_peer_id,
        relayed: std::sync::atomic::AtomicBool::new(relayed),
        on_going_away: Mutex::new(None),
        initiator: conn.initiator,
        remote_hello: conn.remote_hello,
        level: conn.level,
        service: service.unwrap_or_else(|| create_service(vec![]).expect("empty service")),
        max_inbound: cfg.max_inbound.max(1),
        slots: Arc::new(Semaphore::new(cfg.max_outbound.max(1))),
        cache: cfg.cache,
        on_handler_error: cfg.on_handler_error,
        check_output: cfg.check_output,
        described: Mutex::new(None),
        queue,
        transport: Mutex::new(conn.transport),
        sent_messages: AtomicU64::new(0),
        sent_frames: AtomicU64::new(0),
        buffered: AtomicUsize::new(0),
        max_buffered: cfg.max_buffered_bytes,
        buf_free: tokio::sync::Notify::new(),
        state: Mutex::new(State {
            out: HashMap::new(),
            inbound: HashMap::new(),
            notes: HashMap::new(),
            next_note: 0,
            closed: false,
            draining: false,
            goaway_sent: false,
            goaway_recv: None,
            watching: false,
            last: Instant::now(),
            last_recv: Instant::now(),
            pinging: false,
            reader: None,
            admitted,
            refused: false,
            pending: Vec::new(),
            hello_load: false,
            admit_deadline: None,
            invites: 0,
            resting: None,
        }),
        live: watch::Sender::new(conn.live),
        done: watch::Sender::new(false),
        closing: watch::Sender::new(false),
        hello_tokens: watch::Sender::new(cfg.access.is_none()),
        access: cfg.access,
        revocations: cfg.revocations,
        audit: cfg.audit,
        remote_addr,
        own: Mutex::new(own),
        lookup: cfg.lookup,
        invite: cfg.invite,
        invite_from: cfg.invite_from,
        admit_wake: tokio::sync::Notify::new(),
        ping_timeout: cfg.ping_timeout,
        handler_timeout: cfg.handler_timeout,
    });
    if let (Some(l), Some(p)) = (&c.lookup, &c.peer) {
        crate::lookup::lookup_conn_opened(l, p, Arc::downgrade(&c));
    }
    let reader = tokio::spawn(read_loop(c.clone(), read));
    tokio::spawn(write_loop(c.clone(), rx, write));
    c.state.lock().unwrap().reader = Some(reader.abort_handle());
    if let Some(t) = cfg.idle_timeout {
        tokio::spawn(idle_loop(c.clone(), t));
    }
    if let Some(t) = cfg.ping_after {
        tokio::spawn(ping_loop(c.clone(), t));
    }
    start_access(&c);
    start_revocation_poll(&c);
    c
}

/// Waits until the connection has ended.
pub async fn rpc_done(c: &RpcConn) {
    let mut rx = c.done.subscribe();
    let _ = rx.wait_for(|d| *d).await;
}

/// Address of the other side, if known.
pub fn remote_addr(c: &RpcConn) -> Option<std::net::SocketAddr> {
    c.remote_addr
}

pub fn rpc_closed(c: &RpcConn) -> bool {
    c.state.lock().unwrap().closed
}

/// Ends the connection gracefully (SPEC 6.6): frames already queued still go out, then the
/// write side closes (the other side sees the end and closes too); waits at most `timeout`
/// for that, then ends it like [`close_rpc`]. Open calls end with 502.
pub async fn close_rpc_gracefully(c: &RpcConn, timeout: Duration) {
    if rpc_closed(c) {
        return;
    }
    send_goaway(c, GOAWAY_END); // the other side learns that later CALLs were not run (VM12)
    c.closing.send_replace(true);
    let _ = tokio::time::timeout(timeout, rpc_done(c)).await;
    close_rpc(c);
}

/// Ends the connection; open calls end locally with 502.
pub fn close_rpc(c: &RpcConn) {
    let entries: Vec<EntryRef> = {
        let mut st = c.state.lock().unwrap();
        if st.closed {
            return;
        }
        st.closed = true;
        st.pending.clear();
        if let (Some(a), Some(p)) = (&c.access, &c.peer) {
            access_closed(a, &p.0);
        }
        if let (Some(l), Some(p)) = (&c.lookup, &c.peer) {
            crate::lookup::lookup_conn_closed(l, p, Arc::as_ptr(c));
        }
        if let Some(r) = st.reader.take() {
            r.abort();
        }
        for (_, h) in st.notes.drain() {
            h.abort();
        }
        st.out
            .values()
            .chain(st.inbound.values())
            .cloned()
            .collect()
    };
    for e in entries {
        step_entry(c, &e, CallEvent::ConnLost, None);
    }
    c.done.send_replace(true); // also ends the write task
    c.buf_free.notify_one();
}

/// Applies an event to a call, passes the notification on to the application and
/// sends the frames of the step. `message`: text of a received ERROR, or of the one
/// sent on `Fail`.
fn step_entry(c: &RpcConn, e: &EntryRef, ev: CallEvent, message: Option<String>) -> CallStep {
    let fail = matches!(ev, CallEvent::Fail(_));
    let r = {
        let mut st = c.state.lock().unwrap();
        let mut d = e.data.lock().unwrap();
        let (next, r) = step_call(d.st.clone(), ev);
        d.st = next;
        match &r.app {
            Some(AppEvent::Item(v)) => {
                let n = value_size(v);
                d.items.push_back(v.clone());
                d.sizes.push_back(n);
                d.held += n;
                c.buffered.fetch_add(n, Ordering::SeqCst);
            }
            Some(AppEvent::Result(v)) => d.result = Some(Ok(v.clone().unwrap_or(Value::Null))),
            Some(AppEvent::Error(code)) => {
                d.result = Some(Err(CallError {
                    code: *code,
                    message: if fail { None } else { message.clone() },
                }))
            }
            Some(AppEvent::Cancel) => {
                if let Some(t) = &d.task {
                    t.abort();
                }
            }
            Some(AppEvent::InputDone) => d.in_done = true,
            None => {}
        }
        if d.st.phase == CallPhase::Closed {
            // What the application can still pick up now belongs to it, not to the connection.
            let held = d.held;
            release_bytes(c, &mut d, held);
            let map = if e.callee {
                &mut st.inbound // no longer counts as open (SPEC 6.5)
            } else {
                &mut st.out // ID free
            };
            if map.get(&e.id).is_some_and(|x| Arc::ptr_eq(x, e)) {
                map.remove(&e.id);
            }
            d.slot = None;
        }
        r
    };
    for f in &r.send {
        match (f, fail, &message) {
            (Frame::Error { id, code, .. }, true, Some(m)) => send_frame(
                c,
                &Frame::Error {
                    id: *id,
                    code: *code,
                    message: Some(m.clone()),
                },
            ),
            _ => send_frame(c, f),
        }
    }
    if r.local.is_none() {
        e.changed.send_modify(|v| *v += 1);
    }
    r
}

/// How many Noise messages and frames were sent.
pub fn sent_stats(c: &RpcConn) -> (u64, u64) {
    (
        c.sent_messages.load(Ordering::Relaxed),
        c.sent_frames.load(Ordering::Relaxed),
    )
}

/// Takes a frame, lets other tasks run briefly and then drains the channel with
/// `try_recv`. Whatever fits together into 65519 bytes becomes one message (padded at
/// level 1 per 5.3).
async fn write_loop(
    c: RpcConn,
    mut rx: mpsc::UnboundedReceiver<Vec<u8>>,
    mut w: WriteHalf<BoxStream>,
) {
    let mut done = c.done.subscribe();
    let mut closing = c.closing.subscribe();
    let mut carry: Option<Vec<u8>> = None;
    loop {
        let mut msg = match carry.take() {
            Some(m) => m,
            None => {
                let m = tokio::select! {
                    m = rx.recv() => m,
                    _ = done.wait_for(|d| *d) => None,
                    // graceful close: what is still queued, then the end of the write side
                    _ = closing.wait_for(|d| *d) => rx.try_recv().ok(),
                };
                let Some(m) = m else { break };
                tokio::task::yield_now().await;
                m
            }
        };
        let mut n = 1u64;
        while let Ok(b) = rx.try_recv() {
            if msg.len() + b.len() > MAX_PLAINTEXT {
                carry = Some(b);
                break;
            }
            msg.extend(b);
            n += 1;
        }
        let pt = pad_message(msg, c.level);
        let ct = encrypt(&mut c.transport.lock().unwrap(), &pt);
        // count before writing: otherwise the answer can arrive before it is counted
        c.sent_messages.fetch_add(1, Ordering::Relaxed);
        c.sent_frames.fetch_add(n, Ordering::Relaxed);
        let ok = match ct {
            Ok(ct) => write_frame(&mut w, &ct).await.is_ok(),
            Err(_) => false,
        };
        if !ok {
            close_rpc(&c);
            break;
        }
    }
    w.shutdown().await.ok();
    // A named pipe cannot close only its write side; what is written still arrives, so on a
    // graceful close it ends whole once the queue is out (SPEC 6.6).
    if *c.closing.borrow() && !half_close(&c) {
        close_rpc(&c);
    }
}

/// Can the connection close only its write side? Not the local transport on Windows (named
/// pipe; `remote_addr` is `None` there, 11.1).
fn half_close(c: &RpcConn) -> bool {
    !(cfg!(windows) && c.remote_addr.is_none())
}

/// Queues a frame for the write task.
fn send_frame(c: &RpcConn, f: &Frame) {
    if rpc_closed(c) {
        return;
    }
    let sent = match encode_frames(std::slice::from_ref(f)) {
        Ok(b) if b.len() <= MAX_PLAINTEXT => c.queue.send(b).is_ok(),
        _ => false,
    };
    if sent {
        c.state.lock().unwrap().last = Instant::now();
    } else if !*c.closing.borrow() {
        close_rpc(c); // after a graceful close nothing more goes out
    }
}

fn send_error(c: &RpcConn, id: u64, code: u64) {
    send_frame(
        c,
        &Frame::Error {
            id,
            code,
            message: None,
        },
    );
}

/// Does the ID belong to the own calls? Initiator odd, responder even (SPEC 6.1).
fn own_id(c: &RpcConn, id: u64) -> bool {
    (id % 2 == 1) == c.initiator
}

async fn read_loop(c: RpcConn, mut read: ReadHalf<BoxStream>) {
    loop {
        // Only protocol errors go into the audit log: length 0 or decryption
        // (transport), frames (protocol); not the end of the connection.
        let ct = match read_frame(&mut read).await {
            Ok(ct) => ct,
            Err(TransportError::Connection) => {
                audit_conn(&c, "conn", "transport");
                break;
            }
            Err(_) => break,
        };
        let Ok(pt) = decrypt(&mut c.transport.lock().unwrap(), &ct) else {
            audit_conn(&c, "conn", "transport");
            break;
        };
        c.live.send_replace(true); // lift the send block (B7)
        {
            let mut st = c.state.lock().unwrap();
            st.last = Instant::now();
            st.last_recv = st.last;
        }
        let Ok(frames) = decode_frames(&pt) else {
            audit_conn(&c, "conn", "protocol");
            break;
        }; // connection error (SPEC 5.1)
        if !frames.into_iter().all(|f| handle_frame(&c, f)) {
            audit_conn(&c, "conn", "protocol");
            break;
        }
        // Byte budget (SPEC 6.5): do not read on until the application has picked up.
        while c.buffered.load(Ordering::SeqCst) > c.max_buffered && !rpc_closed(&c) {
            c.buf_free.notified().await;
        }
    }
    close_rpc(&c);
}

/// false = connection error.
fn handle_frame(c: &RpcConn, f: Frame) -> bool {
    let (id, ev, message) = match f {
        Frame::Call { id, method, args } => return handle_call(c, id, method, args),
        Frame::Item { id, value } => (id, CallEvent::RecvItem(value), None),
        Frame::Done { id, result } => (id, CallEvent::RecvDone(result), None),
        Frame::Error { id, code, message } => (id, CallEvent::RecvError(code), message),
        Frame::Credit { id, n } => (id, CallEvent::RecvCredit(n), None),
        Frame::Notify { method, args } => {
            handle_notify(c, method, args);
            return true;
        }
        Frame::Pad(_) => return true,
    };
    let e = {
        let st = c.state.lock().unwrap();
        if own_id(c, id) {
            st.out.get(&id).cloned()
        } else {
            st.inbound.get(&id).cloned()
        }
    };
    if let Some(e) = e {
        // Items of the input stream against `input` from $describe (7.2): the first violation
        // ends the call with 400, the handler is aborted
        if let (CallEvent::RecvItem(v), Some(schema)) = (&ev, &e.input)
            && call_active(&e.data.lock().unwrap().st)
            && let Some(bad) = crate::schema::check_schema(schema, v)
        {
            let msg = format!(
                "{}: {}",
                crate::schema::schema_path_text("input", &bad.path),
                bad.reason
            );
            step_entry(c, &e, CallEvent::Fail(CODE_BAD_REQUEST), Some(msg));
            if let Some(t) = &e.data.lock().unwrap().task {
                t.abort();
            }
            return true;
        }
        step_entry(c, &e, ev, message); // unknown ID: ignore (SPEC 6.2)
    }
    true
}

fn new_entry(
    id: u64,
    callee: bool,
    kind: u8,
    slot: Option<OwnedSemaphorePermit>,
    input: Option<Value>,
) -> EntryRef {
    Arc::new(Entry {
        id,
        callee,
        input,
        data: Mutex::new(EntryData {
            st: new_call_state(callee, kind, id),
            items: VecDeque::new(),
            sizes: VecDeque::new(),
            held: 0,
            result: None,
            in_done: false,
            task: None,
            item_schema: None,
            result_schema: None,
            out_fault: None,
            slot,
            send_timeout: None,
        }),
        changed: watch::Sender::new(0),
    })
}

fn handle_call(c: &RpcConn, id: u64, method: u64, args: Vec<Value>) -> bool {
    let reject = {
        let mut st = c.state.lock().unwrap();
        if own_id(c, id) || st.inbound.contains_key(&id) || st.pending.iter().any(|p| p.0 == id) {
            return false; // wrong parity or ID active (SPEC 5.1)
        }
        if st.goaway_sent {
            drop(st);
            send_error(c, id, CODE_GOING_AWAY); // not run: may go elsewhere (VM11)
            return true;
        }
        let full = st.inbound.len() + st.notes.len() + st.pending.len() >= c.max_inbound;
        let open_method = method == METHOD_TOKEN
            || method == METHOD_PRESENT
            || method == METHOD_PING
            || method == METHOD_INVITE;
        if !full && st.refused && !st.admitted && !open_method {
            drop(st);
            send_error(c, id, CODE_FORBIDDEN);
            return true;
        }
        // Closed mode (8.10): until admission only $token and $present.
        if !full && (!st.admitted || st.hello_load) && !open_method {
            st.pending.push((id, method, args));
            return true;
        }
        full
    };
    if reject {
        send_error(c, id, CODE_TOO_MANY);
        return true;
    }
    let token_method =
        method == METHOD_TOKEN || method == METHOD_PRESENT || method == METHOD_INVITE;
    let found: Option<(String, Handler)> = match method {
        METHOD_MANIFEST => {
            let b = c.service.manifest_bytes.clone();
            Some((
                "$manifest".into(),
                handler(move |_| std::future::ready(Ok(Value::Bytes(b.clone())))),
            ))
        }
        METHOD_DESCRIBE => {
            let d = c.service.describe.clone();
            Some((
                "$describe".into(),
                handler(move |_| std::future::ready(Ok(d.clone()))),
            ))
        }
        METHOD_TOKEN => Some((
            "$token".into(),
            handler(|call: Call| async move { token_answer(&call.conn, &call.args) }),
        )),
        METHOD_REVOCATIONS if c.revocations.is_some() => Some((
            "$revocations".into(),
            stream_handler(KIND_OUTPUT, |call: Call, _i, o: Output| async move {
                revocations_answer(&call.conn, &call.args, &o).await
            }),
        )),
        METHOD_LOOKUP if c.lookup.is_some() => Some((
            "$lookup".into(),
            handler(|call: Call| async move { lookup_handler(&call.conn, &call.args).await }),
        )),
        METHOD_PRESENT => Some((
            "$present".into(),
            handler(|call: Call| async move { present_answer(&call.conn, &call.args).await }),
        )),
        // the token comes with it (EL9); only over the network and with invite
        METHOD_INVITE if c.invite.is_some() && c.invite_from.is_some() && c.peer.is_some() => {
            Some((
                "$invite".into(),
                handler(|call: Call| async move { invite_answer(&call.conn, call.args).await }),
            ))
        }
        // always answered, also before admission, without rights (SPEC 4, PLANUNG LB2)
        METHOD_PING => Some((
            "$ping".into(),
            handler(|_| std::future::ready(Ok(Value::Null))),
        )),
        _ => c.service.handlers.get(&method).cloned(),
    };
    let Some((name, h)) = found else {
        send_error(c, id, CODE_NOT_FOUND);
        return true;
    };
    if (method < FIRST_APP_METHOD_ID
        && !token_method
        && method != METHOD_REVOCATIONS
        && method != METHOD_LOOKUP
        && !args.is_empty())
        || matches!(h, Handler::Notify(_))
    {
        send_error(c, id, CODE_BAD_REQUEST); // CALL to kind 4: 400 (SPEC 6.2)
        return true;
    }
    let permitted = || {
        if crate::load::is_load_method(&name) {
            load_allowed(c, &name, handler_kind(&h))
        } else if crate::invites::is_free_method(&name) {
            true // every admitted peer (13.2, EL17)
        } else {
            allowed(c, &name, handler_kind(&h), &args)
        }
    };
    if method >= FIRST_APP_METHOD_ID && !permitted() {
        audit_conn(c, "forbidden", &name);
        send_error(c, id, CODE_FORBIDDEN); // SPEC 8.5
        return true;
    }
    // Arguments against the schema from $describe (7.2, 9.3), only after the authorization
    let (args, bad) = check_args(c, method, args);
    if let Some(e) = bad {
        send_frame(
            c,
            &Frame::Error {
                id,
                code: CODE_BAD_REQUEST,
                message: Some(crate::schema::schema_message(&e)),
            },
        );
        return true;
    }
    let name2 = name.clone();
    let call = Call {
        peer: c.peer.clone(),
        method: name,
        args,
        conn: c.clone(),
    };
    let e = new_entry(
        id,
        true,
        handler_kind(&h),
        None,
        c.service.inputs.get(&method).cloned(),
    );
    if c.check_output {
        let mut d = e.data.lock().unwrap();
        d.item_schema = c.service.items.get(&method).cloned();
        d.result_schema = c.service.results.get(&method).cloned();
    }
    // Maximum duration (PLANUNG LB3): `timeoutS` of the method, otherwise the default of
    // the node for calls; streams may run long (watch, terminal). Blocked sending (LB4):
    // only with `timeoutS` of the method, since a reader may pause (video, download).
    let limit = c.service.timeouts.get(&method).copied();
    let deadline = limit.unwrap_or(match h {
        Handler::Stream(..) => None,
        _ => c.handler_timeout,
    });
    e.data.lock().unwrap().send_timeout = limit.flatten();
    // The handler runs in its own task: cancellation via its AbortHandle, a crash
    // (panic) results in 500.
    let fut = match h {
        Handler::Call(f) | Handler::Notify(f) => f(call),
        Handler::Stream(kind, f) => {
            let s = || Stream {
                c: c.clone(),
                e: e.clone(),
            };
            let input = Input {
                s: s(),
                active: kind & KIND_INPUT != 0,
            };
            f(call, input, Output { s: s() })
        }
    };
    let mut st = c.state.lock().unwrap();
    let inner = tokio::spawn(fut);
    e.data.lock().unwrap().task = Some(inner.abort_handle());
    st.inbound.insert(id, e.clone());
    drop(st);
    let c2 = c.clone();
    tokio::spawn(async move {
        let mut inner = inner;
        let joined = match deadline {
            None => (&mut inner).await,
            Some(d) => match tokio::time::timeout(d, &mut inner).await {
                Ok(j) => j,
                Err(_) => {
                    inner.abort(); // too long: cancelled, ERROR 504 (SPEC 4)
                    Ok(Err(call_error(CODE_TIMEOUT, None)))
                }
            },
        };
        let res = match joined {
            Ok(r) => r,
            Err(j) if j.is_panic() => {
                // text only to the hook; 500 goes out without details (SPEC 9.3)
                report_handler_error(&c2, &name2, &panic_error(j));
                Err(call_error(CODE_INTERNAL, None))
            }
            Err(_) => Err(call_error(CODE_CANCELED, None)), // cancelled: gets dropped
        };
        finish_call(&c2, &e, &name2, res);
    });
    true
}

/// Error for the hook when a handler crashes (panic).
fn panic_error(j: tokio::task::JoinError) -> CallError {
    let p = j.into_panic();
    let text = p
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| p.downcast_ref::<String>().cloned())
        .unwrap_or_default();
    call_error(CODE_INTERNAL, Some(&format!("handler crashed: {text}")))
}

/// Calls the hook `on_handler_error`; a crash in the hook itself is swallowed.
fn report_handler_error(c: &RpcConn, method: &str, err: &CallError) {
    if let Some(h) = &c.on_handler_error {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| h(method, err)));
    }
}

fn finish_call(c: &RpcConn, e: &EntryRef, method: &str, res: Result<Value, CallError>) {
    let res = {
        let d = e.data.lock().unwrap();
        match (&d.out_fault, &d.result_schema, res) {
            (Some(f), _, _) => Err(f.clone()), // an item was wrong: the call ends with 500
            (None, Some(s), Ok(v)) => check_result(Some(s), v),
            (None, _, res) => res,
        }
    };
    let res = res.and_then(|v| {
        let f = Frame::Done {
            id: e.id,
            result: Some(v.clone()),
        };
        match encode_frames(std::slice::from_ref(&f)) {
            Ok(b) if b.len() <= MAX_PLAINTEXT => Ok(v),
            _ => Err(call_error(CODE_INTERNAL, None)),
        }
    });
    // after cancellation: result dropped (Appendix E)
    match res {
        Ok(v) => step_entry(c, e, CallEvent::Finish(v), None),
        Err(err) if sendable_code(err.code) => step_entry(
            c,
            e,
            CallEvent::Fail(err.code),
            err.message.map(|m| truncate(&m, MESSAGE_MAX)),
        ),
        Err(err) => {
            if call_active(&e.data.lock().unwrap().st) {
                report_handler_error(c, method, &err); // only goes out as 500
            }
            step_entry(c, e, CallEvent::Fail(CODE_INTERNAL), None) // no details (9.3)
        }
    };
}

fn truncate(s: &str, max: usize) -> String {
    let mut end = s.len().min(max);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

/// Starts the handler of a method with kind 4. Everything else is silently dropped:
/// unknown method, kind ≠ 4, above the limit of open calls (SPEC 6.2, 6.5).
/// Checks the arguments against the schema of the method (without copying them).
fn check_args(
    c: &RpcConn,
    method: u64,
    args: Vec<Value>,
) -> (Vec<Value>, Option<crate::schema::SchemaError>) {
    let Some(s) = c.service.args.get(&method) else {
        return (args, None);
    };
    let v = Value::Array(args);
    let e = crate::schema::check_schema(s, &v);
    let Value::Array(args) = v else {
        unreachable!()
    };
    (args, e)
}

fn handle_notify(c: &RpcConn, method: u64, args: Vec<Value>) {
    if method == METHOD_GOAWAY {
        return on_goaway(c, &args); // protocol: always, also before admission
    }
    let Some((name, Handler::Notify(f))) = c.service.handlers.get(&method).cloned() else {
        return;
    };
    {
        let st = c.state.lock().unwrap();
        if !st.admitted || st.goaway_sent {
            return; // before admission or after the own $goaway: drop silently (8.10, VM11)
        }
    }
    // node.nat.* without a right also as NOTIFY (13.2, 13.4; finding in 4b.6)
    if !crate::invites::is_free_method(&name) && !allowed(c, &name, KIND_NOTIFY, &args) {
        audit_conn(c, "forbidden", &name); // drop silently, but log (8.5, 9.3)
        return;
    }
    let (args, bad) = check_args(c, method, args);
    if bad.is_some() {
        return; // wrong arguments: drop silently (6.2, 9.3)
    }
    let mut st = c.state.lock().unwrap();
    if st.closed || st.inbound.len() + st.notes.len() >= c.max_inbound {
        return;
    }
    let n = st.next_note;
    st.next_note += 1;
    let fut = f(Call {
        peer: c.peer.clone(),
        method: name.clone(),
        args,
        conn: c.clone(),
    });
    let task = tokio::spawn(fut);
    st.notes.insert(n, task.abort_handle());
    drop(st);
    let deadline = c
        .service
        .timeouts
        .get(&method)
        .copied()
        .unwrap_or(c.handler_timeout);
    // The end of the handler (also crash or cancellation) frees the slot; errors and
    // crashes only go to the hook, never to the other side (SPEC 6.2).
    let c2 = c.clone();
    tokio::spawn(async move {
        let mut task = task;
        let joined = match deadline {
            None => (&mut task).await,
            Some(d) => match tokio::time::timeout(d, &mut task).await {
                Ok(j) => j,
                Err(_) => {
                    task.abort(); // too long (SPEC 4): cancelled, only the hook hears of it
                    Ok(Err(call_error(CODE_TIMEOUT, None)))
                }
            },
        };
        match joined {
            Ok(Err(err)) => report_handler_error(&c2, &name, &err),
            Err(j) if j.is_panic() => report_handler_error(&c2, &name, &panic_error(j)),
            _ => {}
        }
        c2.state.lock().unwrap().notes.remove(&n);
    });
}

/// Waits until the responder may send (B7).
async fn wait_live(c: &RpcConn) -> Result<(), CallError> {
    let mut live = c.live.subscribe();
    let mut done = c.done.subscribe();
    tokio::select! {
        _ = live.wait_for(|l| *l) => Ok(()),
        _ = done.wait_for(|d| *d) => Err(call_error(CODE_CONNECTION_LOST, None)),
    }
}

/// Sends a NOTIFY to a method with kind 4 by its ID: no answer (SPEC 6).
/// For applications: `notify` (name or ID).
pub async fn notify_id(c: &RpcConn, method: u64, args: Vec<Value>) -> Result<(), CallError> {
    let f = Frame::Notify { method, args };
    let fits = encode_frames(std::slice::from_ref(&f)).is_ok_and(|b| b.len() <= MAX_PLAINTEXT);
    if !fits {
        return Err(call_error(CODE_BAD_REQUEST, Some("NOTIFY not encodable")));
    }
    wait_live(c).await?;
    if rpc_closed(c) {
        return Err(call_error(CODE_CONNECTION_LOST, None));
    }
    if going_away(c) {
        return Err(call_error(CODE_GOING_AWAY, Some("connection going away")));
    }
    send_frame(c, &f);
    Ok(())
}

/// Assigns an ID and sends CALL. The responder first waits until the send block
/// is lifted (B7); at most `max_outbound` own calls are open (SPEC 6.5).
async fn open_call(
    c: &RpcConn,
    method: u64,
    kind: u8,
    args: Vec<Value>,
) -> Result<EntryRef, CallError> {
    open_call_with(c, method, kind, args, true).await
}

/// `slot = false` only for `$ping`.
async fn open_call_with(
    c: &RpcConn,
    method: u64,
    kind: u8,
    args: Vec<Value>,
    slot: bool,
) -> Result<EntryRef, CallError> {
    let lost = || call_error(CODE_CONNECTION_LOST, None);
    wait_live(c).await?;
    let probe = Frame::Call {
        id: crate::frames::MAX_FRAME_UINT,
        method,
        args,
    };
    if encode_frames(std::slice::from_ref(&probe))
        .map(|b| b.len() > MAX_PLAINTEXT)
        .unwrap_or(true)
    {
        return Err(call_error(CODE_BAD_REQUEST, Some("call not encodable")));
    }
    let Frame::Call { args, .. } = probe else {
        unreachable!()
    };
    let slot = if slot {
        let mut done = c.done.subscribe();
        Some(tokio::select! {
            p = c.slots.clone().acquire_owned() => p.map_err(|_| lost())?,
            _ = done.wait_for(|d| *d) => return Err(lost()),
        })
    } else {
        None
    };
    let e = {
        let mut st = c.state.lock().unwrap();
        if st.closed {
            return Err(lost());
        }
        if slot.is_some() && (st.goaway_sent || st.goaway_recv.is_some()) {
            // not sent (VM11); the $ping still goes
            return Err(call_error(CODE_GOING_AWAY, Some("connection going away")));
        }
        let mut id = if c.initiator { 1 } else { 0 };
        while st.out.contains_key(&id) {
            id += 2; // smallest free ID (SPEC 6.1)
        }
        let e = new_entry(id, false, kind, slot, None);
        st.out.insert(id, e.clone());
        e
    };
    send_frame(
        c,
        &Frame::Call {
            id: e.id,
            method,
            args,
        },
    );
    Ok(e)
}

/// Cancels an own call if it is still running (ERROR 499); the ID stays taken
/// until the other side sends DONE or ERROR (SPEC 6.1).
fn cancel_entry(c: &RpcConn, e: &EntryRef) {
    if !e.callee && call_active(&e.data.lock().unwrap().st) {
        step_entry(c, e, CallEvent::Cancel, None);
    }
}

/// Sends ERROR 499 when a call is dropped before its answer has arrived.
struct AbortGuard {
    c: RpcConn,
    e: EntryRef,
}

impl Drop for AbortGuard {
    fn drop(&mut self) {
        cancel_entry(&self.c, &self.e);
    }
}

/// Waits for the result of an own call.
async fn result_of(e: &EntryRef) -> Result<Value, CallError> {
    loop {
        let mut rx = e.changed.subscribe();
        {
            let d = e.data.lock().unwrap();
            if let Some(r) = &d.result {
                return r.clone();
            }
            if !call_active(&d.st) {
                return Err(call_error(CODE_CANCELED, None));
            }
        }
        let _ = rx.changed().await;
    }
}

/// Calls a method with kind 0 by its ID. The responder first waits until the
/// send block is lifted (B7). If the future is dropped (cancellation, timeout),
/// ERROR 499 goes out.
pub async fn invoke(c: &RpcConn, method: u64, args: Vec<Value>) -> Result<Value, CallError> {
    let e = open_call(c, method, KIND_CALL, args).await?;
    let guard = AbortGuard { c: c.clone(), e };
    result_of(&guard.e).await
}

/// A running call with a stream, the same structure on both sides. On the caller,
/// `stream_send` writes the input and `stream_recv` reads the output; on the
/// callee it is the other way round. If the caller's stream is dropped while the call
/// is running, ERROR 499 goes out.
pub struct Stream {
    c: RpcConn,
    e: EntryRef,
}

impl Drop for Stream {
    fn drop(&mut self) {
        cancel_entry(&self.c, &self.e);
    }
}

/// Calls a method with kind 1 to 3 by its ID.
pub async fn open_stream(
    c: &RpcConn,
    method: u64,
    kind: u8,
    args: Vec<Value>,
) -> Result<Stream, CallError> {
    if !(KIND_INPUT..=KIND_DUPLEX).contains(&kind) {
        return Err(call_error(CODE_BAD_REQUEST, Some("not a stream")));
    }
    let e = open_call(c, method, kind, args).await?;
    Ok(Stream { c: c.clone(), e })
}

/// Calls a method with a stream by its name.
pub async fn open_stream_name(
    c: &RpcConn,
    name: &str,
    args: Vec<Value>,
) -> Result<Stream, CallError> {
    let ms = remote_manifest(c).await?;
    let m = find_method(&ms, name).ok_or_else(|| call_error(CODE_NOT_FOUND, Some(name)))?;
    open_stream(c, m.id, m.kind, args).await
}

/// Error when an action is no longer possible: the error of the call, after cancellation 499,
/// otherwise 400 "stream closed".
fn end_error(e: &Entry, d: &EntryData) -> CallError {
    match &d.result {
        Some(Err(err)) => err.clone(),
        _ if !call_active(&d.st) && (e.callee || d.st.phase == CallPhase::Aborting) => {
            call_error(CODE_CANCELED, None)
        }
        _ => call_error(CODE_BAD_REQUEST, Some("stream closed")),
    }
}

/// Sends an ITEM. Without credit it waits until the other side sends CREDIT (SPEC 6.3).
/// The callee checks the item against `item` first (9.3); after a violation every send
/// returns the same error.
pub async fn stream_send(s: &Stream, value: Value) -> Result<(), CallError> {
    {
        let mut d = s.e.data.lock().unwrap();
        if let Some(f) = &d.out_fault {
            return Err(f.clone());
        }
        if s.e.callee
            && let Some(schema) = &d.item_schema
            && let Some(bad) = crate::schema::check_schema(schema, &value)
        {
            let f = schema_error("item", &bad);
            d.out_fault = Some(f.clone());
            return Err(f);
        }
    }
    let item = Frame::Item { id: s.e.id, value };
    if encode_frames(std::slice::from_ref(&item))
        .map(|b| b.len() > MAX_PLAINTEXT)
        .unwrap_or(true)
    {
        return Err(call_error(CODE_BAD_REQUEST, Some("item not encodable")));
    }
    let Frame::Item { value, .. } = item else {
        unreachable!()
    };
    // callee: waiting for credits longer than the maximum duration ends the call (LB4)
    let until = if s.e.callee {
        s.e.data
            .lock()
            .unwrap()
            .send_timeout
            .map(|d| tokio::time::Instant::now() + d)
    } else {
        None
    };
    loop {
        let mut rx = s.e.changed.subscribe();
        let r = step_entry(&s.c, &s.e, CallEvent::SendItem(value.clone()), None);
        match r.local {
            None => return Ok(()),
            Some(LocalError::Invalid) => {
                return Err(end_error(&s.e, &s.e.data.lock().unwrap()));
            }
            Some(LocalError::Blocked) => match until {
                None => _ = rx.changed().await,
                Some(t) => {
                    if tokio::time::timeout_at(t, rx.changed()).await.is_err() {
                        step_entry(&s.c, &s.e, CallEvent::Fail(CODE_TIMEOUT), None);
                        return Err(call_error(CODE_TIMEOUT, None));
                    }
                }
            },
        }
    }
}

/// Closes the input with DONE (only callers with the input bit).
pub fn stream_close_send(s: &Stream) -> Result<(), CallError> {
    match step_entry(&s.c, &s.e, CallEvent::SendDone, None).local {
        None => Ok(()),
        Some(_) => Err(end_error(&s.e, &s.e.data.lock().unwrap())),
    }
}

/// Returns the next ITEM or `None` at the end (`stream_result` returns the result);
/// after an error, the error of the call. Every ITEM picked up counts as processed;
/// after 8, CREDIT goes out. A caller with `validate` checks each item against `item`
/// (9.3): the first violation cancels the call and is returned from then on.
pub async fn stream_recv(s: &Stream) -> Result<Option<Value>, CallError> {
    loop {
        let mut rx = s.e.changed.subscribe();
        let item = {
            let mut d = s.e.data.lock().unwrap();
            if let Some(f) = &d.out_fault {
                return Err(f.clone());
            }
            match d.items.pop_front() {
                Some(v) => {
                    let n = d.sizes.pop_front().unwrap_or(0);
                    release_bytes(&s.c, &mut d, n);
                    Some(v)
                }
                None => {
                    let ended = if s.e.callee {
                        d.in_done
                    } else {
                        matches!(d.result, Some(Ok(_)))
                    };
                    if ended {
                        return Ok(None);
                    }
                    if !call_active(&d.st) {
                        return Err(end_error(&s.e, &d));
                    }
                    None
                }
            }
        };
        if let Some(v) = item {
            step_entry(&s.c, &s.e, CallEvent::Consumed, None);
            if !s.e.callee {
                let fault = {
                    let mut d = s.e.data.lock().unwrap();
                    let bad = d
                        .item_schema
                        .as_ref()
                        .and_then(|schema| crate::schema::check_schema(schema, &v));
                    if let Some(bad) = bad {
                        d.out_fault = Some(schema_error("item", &bad));
                    }
                    d.out_fault.clone()
                };
                if let Some(f) = fault {
                    cancel_entry(&s.c, &s.e); // do not trust the rest (9.3)
                    return Err(f);
                }
            }
            return Ok(Some(v));
        }
        let _ = rx.changed().await;
    }
}

/// Waits until an item is there or the call has ended; the call's error if it ended with one
/// before any item (so that a refusal can still go to another provider, 13.5).
pub async fn stream_wait_first(s: &Stream) -> Result<(), CallError> {
    loop {
        let mut rx = s.e.changed.subscribe();
        {
            let d = s.e.data.lock().unwrap();
            if !d.items.is_empty() {
                return Ok(());
            }
            if let Some(r) = &d.result {
                return r.clone().map(|_| ());
            }
            if !call_active(&d.st) {
                return Err(end_error(&s.e, &d));
            }
        }
        let _ = rx.changed().await;
    }
}

/// The end of a stream without holding it: its result or error (499 when it was dropped).
pub fn stream_end(
    s: &Stream,
) -> impl std::future::Future<Output = Result<Value, CallError>> + Send + 'static {
    let e = s.e.clone();
    async move { result_of(&e).await }
}

/// Waits for the result of an own call; ITEMs not picked up are dropped. With `validate`
/// the result is checked against `result`; after a wrong item it is that item's error.
pub async fn stream_result(s: &Stream) -> Result<Value, CallError> {
    if s.e.callee {
        return Err(call_error(CODE_BAD_REQUEST, Some("only for own calls")));
    }
    let res = result_of(&s.e).await;
    let d = s.e.data.lock().unwrap();
    if let Some(f) = &d.out_fault {
        return Err(f.clone()); // also when the call ended with the cancellation
    }
    check_result(d.result_schema.as_ref(), res?)
}

/// Error `CODE_SCHEMA` for a violation of an output schema; `root` is `item` or `result`.
fn schema_error(root: &str, bad: &crate::schema::SchemaError) -> CallError {
    let text = format!(
        "{}: {}",
        crate::schema::schema_path_text(root, &bad.path),
        bad.reason
    );
    call_error(CODE_SCHEMA, Some(&text))
}

/// Checks a result against `result` (9.3): `CODE_SCHEMA` with the place, e.g.
/// `result.total: type`. Without a schema the value passes.
pub fn check_result(schema: Option<&Value>, v: Value) -> Result<Value, CallError> {
    match schema.and_then(|s| crate::schema::check_schema(s, &v)) {
        Some(bad) => Err(schema_error("result", &bad)),
        None => Ok(v),
    }
}

/// One schema from a method description (`args`, `item`, `input`, `result`; 7.2).
pub fn described_schema(d: Option<&Value>, key: &str) -> Option<Value> {
    let Some(Value::Map(d)) = d else { return None };
    d.iter()
        .find(|(k, _)| matches!(k, Value::Text(t) if t == key))
        .map(|(_, s)| s.clone())
}

/// Caller with `validate`: check the items and the result of this stream against the
/// method description `d` from `$describe` (9.3).
pub fn validate_stream(s: &Stream, d: Option<&Value>) {
    let mut e = s.e.data.lock().unwrap();
    e.item_schema = described_schema(d, "item");
    e.result_schema = described_schema(d, "result");
}

/// Description of one method of the other side, from `$describe` once per connection
/// (on error it is fetched again next time). `None` without one.
pub async fn remote_description(c: &RpcConn, name: &str) -> Result<Option<Value>, CallError> {
    if let Some(all) = c.described.lock().unwrap().as_ref() {
        return Ok(described_schema(Some(all), name));
    }
    let all = describe(c).await?;
    let d = described_schema(Some(&all), name);
    *c.described.lock().unwrap() = Some(all);
    Ok(d)
}

/// Cancels an own call (ERROR 499, SPEC 6.2). The same happens when the
/// stream is dropped.
pub fn stream_cancel(s: &Stream) {
    cancel_entry(&s.c, &s.e);
}

/// Has the call ended (result or error present, or no longer active)?
pub fn stream_ended(s: &Stream) -> bool {
    let d = s.e.data.lock().unwrap();
    d.result.is_some() || !call_active(&d.st)
}

/// Unread ITEMs (for tests: the buffer stays within the credit window).
pub fn stream_buffered(s: &Stream) -> usize {
    s.e.data.lock().unwrap().items.len()
}

/// Manifest of the other side: from the cache or via `$manifest`, checked against the hash from the HELLO.
pub async fn remote_manifest(c: &RpcConn) -> Result<Vec<Method>, CallError> {
    let hash = c
        .remote_hello
        .as_ref()
        .map(|h| h.manifest_hash.clone())
        .unwrap_or_default();
    let peer = c.peer.clone().unwrap_or(PeerId(vec![]));
    if let Some(ms) = cache_get(&mut c.cache.lock().unwrap(), &peer, &hash) {
        return Ok(ms);
    }
    let res = invoke(c, METHOD_MANIFEST, vec![]).await?;
    match verify_manifest(&res, &hash) {
        Ok(ms) => {
            cache_put(&mut c.cache.lock().unwrap(), &peer, &hash, ms.clone());
            Ok(ms)
        }
        Err(_) => {
            close_rpc(c); // wrong manifest: the other side misbehaves
            Err(call_error(
                CODE_BAD_REQUEST,
                Some("manifest does not match the hash"),
            ))
        }
    }
}

/// Calls a method by its name (loads the manifest if needed).
pub async fn invoke_name(c: &RpcConn, name: &str, args: Vec<Value>) -> Result<Value, CallError> {
    let ms = remote_manifest(c).await?;
    let m = find_method(&ms, name).ok_or_else(|| call_error(CODE_NOT_FOUND, Some(name)))?;
    if m.kind != KIND_CALL {
        return Err(call_error(
            CODE_BAD_REQUEST,
            Some("method is not a simple call"),
        ));
    }
    invoke(c, m.id, args).await
}

/// Calls `$describe` of the other side.
pub async fn describe(c: &RpcConn) -> Result<Value, CallError> {
    invoke(c, METHOD_DESCRIBE, vec![]).await
}

/// Access of the connection (node or tool with roots), if any (e.g. for groups, PLANUNG GZ12).
pub fn conn_access(c: &RpcConn) -> Option<Arc<Access>> {
    c.access.clone()
}

/// Number of own open calls (including cancelled ones whose ID is still taken).
pub fn outbound_len(c: &RpcConn) -> usize {
    c.state.lock().unwrap().out.len()
}

/// Estimated encoded size of a value in bytes; for the byte budget (SPEC 6.5) the
/// order of magnitude is enough.
pub fn value_size(v: &Value) -> usize {
    match v {
        Value::Bytes(b) => b.len() + 3,
        Value::Text(s) => s.len() + 3,
        Value::Array(a) => a.iter().map(value_size).sum::<usize>() + 3,
        Value::Map(m) => {
            m.iter()
                .map(|(k, x)| value_size(k) + value_size(x))
                .sum::<usize>()
                + 3
        }
        _ => 9,
    }
}

/// Releases bytes of a call in the budget and wakes the read loop.
fn release_bytes(c: &RpcConn, d: &mut EntryData, n: usize) {
    let n = n.min(d.held);
    if n == 0 {
        return;
    }
    d.held -= n;
    let now = c.buffered.fetch_sub(n, Ordering::SeqCst) - n;
    if now <= c.max_buffered {
        c.buf_free.notify_one();
    }
}

/// Bytes of ITEMs not picked up on the connection (SPEC 6.5).
pub fn buffered_bytes(c: &RpcConn) -> usize {
    c.buffered.load(Ordering::SeqCst)
}

/// Grace period before a draining connection without open calls closes (SPEC 5.2).
pub const DEFAULT_DRAIN_GRACE: Duration = Duration::from_secs(2);

/// Open calls in both directions, NOTIFY handlers included.
pub fn open_calls(c: &RpcConn) -> usize {
    let st = c.state.lock().unwrap();
    st.inbound.len() + st.out.len() + st.notes.len()
}

/// Is the connection being drained?
pub fn rpc_draining(c: &RpcConn) -> bool {
    c.state.lock().unwrap().draining
}

/// Drains a connection (SPEC 5.2): it stays open until no calls are open any more
/// and nothing came or went for `grace`; then it closes. The grace period catches
/// calls that the peer still sends before it has switched over itself.
pub fn drain_rpc(c: &RpcConn, grace: Duration) {
    {
        let st = c.state.lock().unwrap();
        if st.closed || st.draining {
            return;
        }
    }
    goaway_rpc(c, GOAWAY_DUPLICATE, grace, None);
}

/// Reasons of `$goaway` (PLANUNG VM11); unknown ones count like [`GOAWAY_END`].
pub const GOAWAY_END: u64 = 0;
/// Idle timeout (9.2).
pub const GOAWAY_IDLE: u64 = 1;
/// The other connection is preferred (5.2).
pub const GOAWAY_DUPLICATE: u64 = 2;
/// A limit forces the close.
pub const GOAWAY_LIMIT: u64 = 3;
/// Switch from a relay to a direct connection.
pub const GOAWAY_DIRECT: u64 = 4;

/// Sends `$goaway` once (NOTIFY to ID 2^20): from now on CALLs of the other side get 421 and no
/// new own calls start. The responder sends it only once the initiator is live (B7).
pub fn send_goaway(c: &RpcConn, reason: u64) {
    {
        let mut st = c.state.lock().unwrap();
        if st.closed || st.goaway_sent {
            return;
        }
        st.goaway_sent = true;
        if st.goaway_recv.is_none() {
            drop(st);
            going_away_hook(c);
        }
    }
    let f = Frame::Notify {
        method: METHOD_GOAWAY,
        args: vec![Value::Int(reason as i128)],
    };
    if *c.live.borrow() {
        send_frame(c, &f);
        return;
    }
    let c = c.clone();
    tokio::spawn(async move {
        if wait_live(&c).await.is_ok() {
            send_frame(&c, &f);
        }
    });
}

/// Ends a connection cleanly (VM11, VM12): `$goaway`, running calls finish; once nothing is
/// open and the other side has sent its `$goaway` too, or nothing came or went for `grace`
/// (a peer without `$goaway`), the graceful close. With `max_wait` it closes after that time
/// at the latest. Returns at once; [`rpc_done`] tells the end.
pub fn goaway_rpc(c: &RpcConn, reason: u64, grace: Duration, max_wait: Option<Duration>) {
    send_goaway(c, reason);
    start_closing(c, grace, max_wait);
}

/// Has one side sent `$goaway`? Then no new own calls.
pub fn going_away(c: &RpcConn) -> bool {
    let st = c.state.lock().unwrap();
    st.goaway_sent || st.goaway_recv.is_some()
}

/// Reason of the other side's `$goaway`, if it came.
pub fn goaway_received(c: &RpcConn) -> Option<u64> {
    c.state.lock().unwrap().goaway_recv
}

/// The other side goes away: close once nothing is open.
fn on_goaway(c: &RpcConn, args: &[Value]) {
    let reason = match args.first() {
        Some(Value::Int(r)) if *r >= 0 && *r <= u64::MAX as i128 => *r as u64,
        _ => GOAWAY_END,
    };
    {
        let mut st = c.state.lock().unwrap();
        if st.goaway_recv.is_some() {
            return;
        }
        st.goaway_recv = Some(reason);
        if !st.goaway_sent {
            drop(st);
            going_away_hook(c);
        }
    }
    start_closing(c, DEFAULT_DRAIN_GRACE, None);
}

/// Calls the hook of the connection manager once one side has said `$goaway`.
fn going_away_hook(c: &RpcConn) {
    let f = c.on_going_away.lock().unwrap().clone();
    if let Some(f) = f {
        f();
    }
}

/// Sets the hook called once when one side says `$goaway` (for the connection manager); it
/// may run while other locks are held, so it should not block.
pub fn set_on_going_away(c: &RpcConn, f: Arc<dyn Fn() + Send + Sync>) {
    *c.on_going_away.lock().unwrap() = Some(f);
}

/// Does the connection run over a relay? Both sides know it, without an IP address (VM6b).
pub fn rpc_relayed(c: &RpcConn) -> bool {
    c.relayed.load(Ordering::SeqCst)
}

/// Marks an accepted connection as one over a relay (the listener of a reservation, U5).
pub fn mark_relayed(c: &RpcConn) {
    c.relayed.store(true, Ordering::SeqCst);
}

/// Watches a connection that goes away and closes it gracefully as soon as nothing is open
/// (see [`goaway_rpc`]). A watch with `max_wait` is added to one without.
fn start_closing(c: &RpcConn, grace: Duration, max_wait: Option<Duration>) {
    let start = Instant::now();
    {
        let mut st = c.state.lock().unwrap();
        if st.closed {
            return;
        }
        if st.watching && max_wait.is_none() {
            // already watched: after $goaway on both sides with nothing open, at once
            let now = st.goaway_sent
                && st.goaway_recv.is_some()
                && st.inbound.is_empty()
                && st.out.is_empty()
                && st.notes.is_empty();
            drop(st);
            if now {
                let c = c.clone();
                tokio::spawn(async move { close_rpc_gracefully(&c, DEFAULT_DRAIN_GRACE).await });
            }
            return;
        }
        st.draining = true;
        st.watching = true;
        st.last = start;
    }
    let step = max_wait.map_or(grace, |m| grace.min(m)) / 4;
    let c = c.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(step.max(Duration::from_millis(5)));
        loop {
            tick.tick().await;
            let close = {
                let st = c.state.lock().unwrap();
                if st.closed {
                    return;
                }
                let quiet = st.inbound.is_empty()
                    && st.out.is_empty()
                    && st.notes.is_empty()
                    && (st.goaway_recv.is_some() || st.last.elapsed() >= grace);
                quiet || max_wait.is_some_and(|m| start.elapsed() >= m)
            };
            if close {
                close_rpc_gracefully(&c, DEFAULT_DRAIN_GRACE).await;
                return;
            }
        }
    });
}

/// Closes the connection as soon as no calls are open and nothing came or went
/// for `timeout` (idle timeout, draining per SPEC 5.2).
/// Sign of life while calls are open (SPEC 4, PLANUNG LB2): open calls (own or incoming)
/// and nothing received for `after` → `$ping`; no answer within `ping_timeout` → lost.
/// Idle connections never ping (0 bytes).
async fn ping_loop(c: RpcConn, after: Duration) {
    let mut tick = tokio::time::interval((after / 4).max(Duration::from_millis(5)));
    loop {
        tick.tick().await;
        let due = {
            let mut st = c.state.lock().unwrap();
            if st.closed {
                return;
            }
            let due = !st.pinging
                && (!st.inbound.is_empty() || !st.out.is_empty())
                && st.last_recv.elapsed() >= after;
            if due {
                st.pinging = true;
            }
            due
        };
        if due {
            let c2 = c.clone();
            tokio::spawn(async move {
                if ping(&c2).await {
                    c2.state.lock().unwrap().pinging = false;
                } else {
                    close_rpc(&c2); // lost: open calls end with 502
                }
            });
        }
    }
}

/// `$ping` without a slot under `max_outbound` (64 quiet streams must not hold it up);
/// any answer counts, also an ERROR. false: no answer in time.
async fn ping(c: &RpcConn) -> bool {
    let t = tokio::time::Instant::now() + c.ping_timeout;
    let e =
        match tokio::time::timeout_at(t, open_call_with(c, METHOD_PING, KIND_CALL, vec![], false))
            .await
        {
            Ok(Ok(e)) => e,
            _ => return false,
        };
    let guard = AbortGuard { c: c.clone(), e };
    match tokio::time::timeout_at(t, result_of(&guard.e)).await {
        Ok(Err(e)) if e.code == CODE_CONNECTION_LOST => false,
        Ok(_) => true,
        Err(_) => false,
    }
}

async fn idle_loop(c: RpcConn, timeout: Duration) {
    let mut tick = tokio::time::interval((timeout / 4).max(Duration::from_millis(5)));
    loop {
        tick.tick().await;
        let idle = {
            let st = c.state.lock().unwrap();
            if st.closed {
                return;
            }
            st.inbound.is_empty()
                && st.out.is_empty()
                && st.notes.is_empty()
                && st.last.elapsed() >= timeout
        };
        if idle {
            goaway_rpc(&c, GOAWAY_IDLE, DEFAULT_DRAIN_GRACE, None);
            return;
        }
    }
}

// ---- Access (SPEC 8.5, 8.7, 8.10) ----

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// May the peer call `node.load.*` (13.5, PLANUNG L10)? With its own right, or when it may call at
/// least one application method of the node (not `admin.*`, not `node.*`), checked with empty
/// arguments.
fn load_allowed(c: &RpcConn, name: &str, kind: u8) -> bool {
    allowed(c, name, kind, &[])
        || c.service.handlers.iter().any(|(id, (n, h))| {
            *id >= FIRST_APP_METHOD_ID
                && !n.starts_with("admin.")
                && !n.starts_with("node.")
                && allowed(c, n, handler_kind(h), &[])
        })
}

/// May the peer call this application method? Without access: yes.
fn allowed(c: &RpcConn, method: &str, kind: u8, args: &[Value]) -> bool {
    let Some(a) = &c.access else { return true };
    let Some(peer) = &c.peer else { return false };
    let facts = CallFacts {
        peer: &peer.0,
        method,
        kind: kind as i64,
        args,
        now: now_secs(),
    };
    authorize(&mut a.authorizer.lock().unwrap(), &facts).allow
}

/// The peer has a token, or is known (8.10, PLANUNG IG9).
fn has_tokens(c: &RpcConn) -> bool {
    match (&c.access, &c.peer) {
        (Some(a), Some(p)) => {
            peer_token_count(&a.authorizer.lock().unwrap(), &p.0) > 0
                || a.known.lock().unwrap().contains(&p.0)
        }
        _ => false,
    }
}

/// Counts the peer, loads the tokens from the HELLO and starts the admission deadline.
/// Waits until the tokens from the remote HELLO are loaded or failed (8.7); without access at
/// once. E.g. for the groups of a provider (PLANUNG 4e.6).
pub async fn hello_tokens_loaded(c: &RpcConn) {
    let mut rx = c.hello_tokens.subscribe();
    let _ = rx.wait_for(|d| *d).await;
}

fn start_access(c: &RpcConn) {
    let Some(a) = &c.access else { return };
    let Some(peer) = &c.peer else {
        c.hello_tokens.send_replace(true);
        close_rpc(c);
        return;
    };
    access_opened(a, &peer.0);
    let refs = c
        .remote_hello
        .as_ref()
        .map(|h| h.token_refs.clone())
        .unwrap_or_default();
    let admitted_now = {
        let mut st = c.state.lock().unwrap();
        st.hello_load = !refs.is_empty();
        st.admitted
    };
    if admitted_now && !refs.is_empty() {
        // open mode: do not wait for the tokens longer than the deadline
        let c2 = c.clone();
        let d = a.admission;
        tokio::spawn(async move {
            let mut done = c2.done.subscribe();
            tokio::select! {
                _ = tokio::time::sleep(d) => {
                    c2.state.lock().unwrap().hello_load = false;
                    flush_pending(&c2);
                }
                _ = done.wait_for(|d| *d) => {}
            }
        });
    }
    if !admitted_now {
        let c2 = c.clone();
        c.state.lock().unwrap().admit_deadline = Some(Instant::now() + a.admission);
        tokio::spawn(async move {
            let mut done = c2.done.subscribe();
            // the deadline may rest during $invite and run on later (EL12)
            loop {
                let (at, resting) = {
                    let st = c2.state.lock().unwrap();
                    match st.resting {
                        Some((_, end)) => (end, true),
                        None => (st.admit_deadline.unwrap_or_else(Instant::now), false),
                    }
                };
                tokio::select! {
                    _ = tokio::time::sleep_until(tokio::time::Instant::from_std(at)) => {
                        if resting {
                            resume_admission(&c2); // rested too long
                            continue;
                        }
                        let st = c2.state.lock().unwrap();
                        if st.resting.is_some() || st.admit_deadline.is_some_and(|d| d > Instant::now()) {
                            continue;
                        }
                    }
                    _ = c2.admit_wake.notified() => continue,
                    _ = done.wait_for(|d| *d) => return,
                }
                break;
            }
            {
                {
                    let admitted = {
                        let mut st = c2.state.lock().unwrap();
                        st.hello_load = false;
                        st.admitted
                    };
                    // already admitted: only process what was held back (a token
                    // revoked later gives 403, 8.10)
                    if admitted {
                        flush_pending(&c2);
                        return;
                    }
                    if has_tokens(&c2) {
                        admit(&c2)
                    } else if c2.initiator {
                        refuse(&c2) // own connection: stays open, CALLs get 403
                    } else {
                        audit_conn(&c2, "rejected", "admission");
                        close_rpc(&c2)
                    }
                }
            }
        });
    }
    let c2 = c.clone();
    tokio::spawn(async move {
        load_tokens(&c2, refs).await;
        c2.state.lock().unwrap().hello_load = false;
        c2.hello_tokens.send_replace(true);
        if has_tokens(&c2) {
            admit(&c2);
        }
        flush_pending(&c2);
    });
}

/// The admission deadline rests while `$invite` runs (EL12), at most `INVITE_REST_MAX`.
fn rest_admission(c: &RpcConn) {
    let mut st = c.state.lock().unwrap();
    st.invites += 1;
    if st.invites > 1 || st.admitted || st.resting.is_some() {
        return;
    }
    let Some(d) = st.admit_deadline else { return };
    let now = Instant::now();
    st.resting = Some((d.saturating_duration_since(now), now + INVITE_REST_MAX));
    drop(st);
    c.admit_wake.notify_one();
}

/// The deadline runs on with what was left.
fn resume_admission(c: &RpcConn) {
    let mut st = c.state.lock().unwrap();
    let Some((left, _)) = st.resting.take() else {
        return;
    };
    st.admit_deadline = Some(Instant::now() + left);
    drop(st);
    c.admit_wake.notify_one();
}

/// `$invite` (ID 7, PLANUNG EL9–EL12): redeem; the token counts as presented.
async fn invite_answer(c: &RpcConn, args: Vec<Value>) -> Result<Value, CallError> {
    rest_admission(c);
    let (Some(hook), Some(from), Some(peer)) = (&c.invite, &c.invite_from, &c.peer) else {
        return Err(call_error(CODE_NOT_FOUND, None));
    };
    let r = hook(InviteQuery {
        peer: peer.clone(),
        from: from.clone(),
        args,
    })
    .await;
    // admit first, then let the deadline run on: otherwise it could end in between
    if let (Ok((_, b)), Some(a)) = (&r, &c.access)
        && !rpc_closed(c)
    {
        if add_token(&mut a.authorizer.lock().unwrap(), &peer.0, b).code() == "ok" {
            let _ = store_put(&mut a.store.lock().unwrap(), b);
        }
        if has_tokens(c) {
            admit(c);
        }
    }
    let last = {
        let mut st = c.state.lock().unwrap();
        st.invites -= 1;
        st.invites == 0
    };
    if last {
        resume_admission(c);
    }
    r.map(|(v, _)| v)
}

/// Own outgoing connection after the deadline without admission (8.10): it stays open,
/// held-back and later CALLs of the peer get 403 until it presents a token.
fn refuse(c: &RpcConn) {
    let pending = {
        let mut st = c.state.lock().unwrap();
        if st.admitted || st.closed {
            return;
        }
        st.refused = true;
        std::mem::take(&mut st.pending)
    };
    for (id, _, _) in pending {
        send_error(c, id, CODE_FORBIDDEN);
    }
}

/// Admit: process the held-back CALLs now.
/// Admits the peer of `c` if the authorizer has a token of it, e.g. one the node added
/// itself (counter-token of an invitation, PLANUNG IC4); otherwise nothing changes.
pub fn admit_if_tokens(c: &RpcConn) {
    if has_tokens(c) {
        admit(c);
    }
}

fn admit(c: &RpcConn) {
    {
        let mut st = c.state.lock().unwrap();
        if st.admitted || st.closed {
            return;
        }
        st.admitted = true;
    }
    flush_pending(c);
}

/// Process held-back CALLs as soon as the peer is admitted and the tokens from the
/// HELLO are loaded.
fn flush_pending(c: &RpcConn) {
    let pending = {
        let mut st = c.state.lock().unwrap();
        if !st.admitted || st.hello_load || st.closed {
            return;
        }
        std::mem::take(&mut st.pending)
    };
    for (id, method, args) in pending {
        if !handle_call(c, id, method, args) {
            close_rpc(c);
            return;
        }
    }
}

/// Loads tokens for the refs: from the store or with `$token` from the peer (hash checked,
/// 8.7), then `add_token`. At most `tokens_per_peer` refs; errors of single tokens do not count.
async fn load_tokens(c: &RpcConn, mut refs: Vec<Vec<u8>>) {
    let (Some(a), Some(peer)) = (&c.access, &c.peer) else {
        return;
    };
    refs.truncate(tokens_per_peer(&a.authorizer.lock().unwrap()));
    let mut set = tokio::task::JoinSet::new();
    for r in refs.into_iter().filter(|r| r.len() == 16) {
        let (c, a, peer) = (c.clone(), a.clone(), peer.0.clone());
        set.spawn(async move {
            let stored = store_get(&mut a.store.lock().unwrap(), &r);
            let fetched = stored.is_none();
            let b = match stored {
                Some(b) => b,
                None => {
                    let Ok(v) = invoke(&c, METHOD_TOKEN, vec![Value::Bytes(r.clone())]).await
                    else {
                        return;
                    };
                    let Some(b) = bundle_from_value(&v) else {
                        return;
                    };
                    b
                }
            };
            if rpc_closed(&c) {
                return;
            }
            if token_ref(&b.token) != r {
                audit_conn(&c, "token", "hash");
                return;
            }
            let res = add_token(&mut a.authorizer.lock().unwrap(), &peer, &b);
            let code = res.code();
            if code == "ok" && fetched {
                let _ = store_put(&mut a.store.lock().unwrap(), &b);
            } else if code != "ok" && code != "duplicate" {
                audit_conn(&c, "token", code);
            }
            if code == "ok" && b.root_pq_key.is_some() {
                learn_pq_keys(&c);
            }
        });
    }
    while set.join_next().await.is_some() {}
}

/// When the authorizer knows a new ML-DSA key, the revocation store uses it to check
/// its waiting entries (11.4). A token that was already revoked there thus drops out
/// again immediately, before admission.
fn learn_pq_keys(c: &RpcConn) {
    let (Some(s), Some(a)) = (&c.revocations, &c.access) else {
        return;
    };
    // Order as in poll_revocations: first the store, then the authorizer
    let ids = {
        let mut st = s.lock().unwrap();
        let az = a.authorizer.lock().unwrap();
        learn_root_pq_keys(&mut st, |id| root_pq_key(&az, id))
    };
    if !ids.is_empty() {
        crate::authorizer::revoke(&mut a.authorizer.lock().unwrap(), &ids);
    }
}

fn one_ref(args: &[Value]) -> Option<Vec<u8>> {
    match args {
        [Value::Bytes(r)] if r.len() == 16 => Some(r.clone()),
        _ => None,
    }
}

/// `$token(token-ref)`: deliver an own token (7.1).
/// May this side already send on the connection (open, send block over, SPEC 4)?
pub fn rpc_may_send(c: &RpcConn) -> bool {
    !rpc_closed(c) && (c.initiator || *c.live.borrow())
}

/// `$lookup([peer-id])` (SPEC 7.1): every admitted peer gets the own record;
/// other records only with the right `$lookup`, otherwise 403 (like application methods, 8.5).
async fn lookup_handler(c: &RpcConn, args: &[Value]) -> Result<Value, CallError> {
    let l = c.lookup.clone().expect("lookup");
    let peer = crate::lookup::lookup_args(args)
        .ok_or_else(|| call_error(CODE_BAD_REQUEST, Some("args[0]: peer ID expected")))?;
    if peer != l.identity.peer_id && !allowed(c, "$lookup", KIND_CALL, args) {
        audit_conn(c, "forbidden", "$lookup");
        return Err(call_error(CODE_FORBIDDEN, None));
    }
    Ok(Value::Array(
        crate::lookup::lookup_answer(&l, &peer, true).await,
    ))
}

fn token_answer(c: &RpcConn, args: &[Value]) -> Result<Value, CallError> {
    let r =
        one_ref(args).ok_or_else(|| call_error(CODE_BAD_REQUEST, Some("token-ref expected")))?;
    let own = c.own.lock().unwrap();
    let b = own
        .get(&r)
        .ok_or_else(|| call_error(CODE_NOT_FOUND, None))?;
    Ok(bundle_value(b))
}

/// `$present([* token-ref])`: hand in tokens later; answers once they are loaded (7.1).
async fn present_answer(c: &RpcConn, args: &[Value]) -> Result<Value, CallError> {
    let bad = || call_error(CODE_BAD_REQUEST, Some("list of token-refs expected"));
    let [Value::Array(list)] = args else {
        return Err(bad());
    };
    let refs = list
        .iter()
        .map(|x| one_ref(std::slice::from_ref(x)))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(bad)?;
    if c.access.is_none() {
        return Ok(Value::Null);
    }
    load_tokens(c, refs).await;
    if has_tokens(c) {
        admit(c);
    }
    Ok(Value::Null)
}

/// Hands in own tokens later (`$present`); the other side fetches them with `$token`.
pub async fn present_tokens(c: &RpcConn, bundles: &[TokenBundle]) -> Result<(), CallError> {
    let mut refs = Vec::new();
    {
        let mut own = c.own.lock().unwrap();
        for b in bundles {
            let r = token_ref(&b.token);
            own.insert(r.clone(), b.clone());
            refs.push(Value::Bytes(r));
        }
    }
    invoke(c, METHOD_PRESENT, vec![Value::Array(refs)]).await?;
    Ok(())
}

// ---- Revocation (SPEC 8.8) ----

/// `$revocations(root-id, since)`: entries with `seq > since` as items, the result is the
/// highest `seq` (`null`: root unknown).
async fn revocations_answer(c: &RpcConn, args: &[Value], o: &Output) -> Result<Value, CallError> {
    let [Value::Bytes(root), Value::Int(since)] = args else {
        return Err(call_error(
            CODE_BAD_REQUEST,
            Some("[root-id, since] expected"),
        ));
    };
    if *since < 0 || *since > i64::MAX as i128 {
        return Err(call_error(
            CODE_BAD_REQUEST,
            Some("[root-id, since] expected"),
        ));
    }
    let store = c.revocations.as_ref().expect("only offered with a store");
    let Some((entries, max_seq)) = revocations_since(&store.lock().unwrap(), root, *since as u64)
    else {
        return Ok(Value::Null);
    };
    for e in entries {
        output_send(o, Value::Bytes(e)).await?;
    }
    Ok(Value::Int(max_seq as i128))
}

/// Polls at startup and then regularly (each root waits at most about one
/// interval, across all connections).
fn start_revocation_poll(c: &RpcConn) {
    let Some(s) = &c.revocations else { return };
    let tick =
        (s.lock().unwrap().poll / 4).clamp(Duration::from_millis(50), Duration::from_secs(60));
    let c = c.clone();
    tokio::spawn(async move {
        let mut t = tokio::time::interval(tick);
        loop {
            t.tick().await; // the first tick comes immediately
            if rpc_closed(&c) {
                return;
            }
            poll_revocations(&c, false).await;
        }
    });
}

/// Asks the other side for new revocations, for each root whose last poll (across
/// all connections) is at least one interval ago, or immediately with `force`. New
/// entries go into the store and into the authorizer. Returns their number.
pub async fn poll_revocations(c: &RpcConn, force: bool) -> usize {
    let Some(s) = c.revocations.clone() else {
        return 0;
    };
    if rpc_closed(c) {
        return 0;
    }
    let mut added = Vec::new();
    let ids: Vec<Vec<u8>> = {
        let mut st = s.lock().unwrap();
        // Forget deleted entries (past `until`) in the authorizer as well (8.8)
        let before: std::collections::HashSet<Vec<u8>> = revoked_ids(&st).into_iter().collect();
        prune_revocations(&mut st, now_secs());
        let after: std::collections::HashSet<Vec<u8>> = revoked_ids(&st).into_iter().collect();
        let gone: Vec<Vec<u8>> = before.difference(&after).cloned().collect();
        if let (Some(a), false) = (&c.access, gone.is_empty()) {
            crate::authorizer::forget_revoked(&mut a.authorizer.lock().unwrap(), &gone);
        }
        if let Some(a) = &c.access {
            let az = a.authorizer.lock().unwrap();
            added = learn_root_pq_keys(&mut st, |id| root_pq_key(&az, id));
        }
        st.roots.keys().cloned().collect()
    };
    for id in ids {
        let (since, prev) = {
            let mut st = s.lock().unwrap();
            let poll = st.poll;
            let Some(root) = st.roots.get_mut(&id) else {
                continue;
            };
            let due = root.last_poll.is_none_or(|t| t.elapsed() >= poll);
            if root.polling || (!force && !due) {
                continue;
            }
            root.polling = true;
            let prev = root.last_poll.replace(Instant::now());
            // from the highest gapless seq: this way a gap gets filled (8.8)
            (root.gapless, prev)
        };
        let again = poll_root(c, &s, &id, since, &mut added).await;
        let mut st = s.lock().unwrap();
        if let Some(root) = st.roots.get_mut(&id) {
            if again {
                root.last_poll = prev; // another connection may try right away
            }
            root.polling = false;
        }
    }
    if let (false, Some(a)) = (added.is_empty(), &c.access) {
        crate::authorizer::revoke(&mut a.authorizer.lock().unwrap(), &added);
    }
    added.len()
}

/// Reads a stream; `true` if the poll does not count (error, root unknown).
/// 404 means "does not offer `$revocations`" and counts.
async fn poll_root(
    c: &RpcConn,
    s: &Arc<Mutex<RevocationStore>>,
    id: &[u8],
    since: u64,
    added: &mut Vec<Vec<u8>>,
) -> bool {
    let again = |e: CallError| e.code != CODE_NOT_FOUND;
    let st = match open_stream(
        c,
        METHOD_REVOCATIONS,
        KIND_OUTPUT,
        vec![Value::Bytes(id.to_vec()), Value::Int(since as i128)],
    )
    .await
    {
        Ok(st) => st,
        Err(e) => return again(e),
    };
    let mut n = 0;
    loop {
        match stream_recv(&st).await {
            Ok(Some(v)) => {
                n += 1;
                if n > MAX_REVOCATIONS_PER_POLL {
                    stream_cancel(&st);
                    return false;
                }
                if let Value::Bytes(b) = v {
                    let (res, r) = add_revocation(&mut s.lock().unwrap(), &b, now_secs());
                    if let (RevocationResult::Ok, Some(r)) = (res, r) {
                        added.push(r.revocation_id);
                    }
                }
            }
            Ok(None) => break,
            Err(e) => return again(e),
        }
    }
    match stream_result(&st).await {
        Ok(Value::Null) => true,
        Ok(_) => false,
        Err(e) => again(e),
    }
}

/// Entry in the audit log (9.3) with the peer ID of this connection. The IP address only for
/// connection events (`conn`, `rejected`), not for calls and tokens.
fn audit_conn(c: &RpcConn, kind: &str, detail: &str) {
    let Some(l) = &c.audit else { return };
    let ip = match kind {
        "conn" | "rejected" => c.remote_addr.map(|a| a.ip().to_string()),
        _ => None,
    };
    let peer = c.peer.as_ref().map(|p| p.0.as_slice());
    audit(
        &mut l.lock().unwrap(),
        kind,
        peer,
        ip.as_deref(),
        detail,
        now_ms(),
    );
}
