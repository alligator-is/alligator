//! Services and handlers (SPEC 6, 7): `CallError`, `Call`, handler kinds, `ServiceMethod`
//! and `create_service`.

use crate::authorizer::TokenBundle;
use crate::cbor::Value;
use crate::fast::is_fast;
use crate::fast_queue::{Rule, fast_args, rule_in};
use crate::identity::PeerId;
use crate::manifest::{
    KIND_CALL, KIND_DUPLEX, KIND_INPUT, KIND_NOTIFY, Method, decode_manifest, encode_manifest,
    manifest_hash,
};
use crate::rpc::{CODE_CONNECTION_LOST, CODE_INTERNAL, CODE_SCHEMA, FIRST_APP_ERROR_CODE, RpcConn};
use crate::schema::get;
use crate::stream::{Stream, stream_recv, stream_send};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll, Waker};
use std::time::Duration;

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

/// A [`CallError`] with this code and optional message; a message longer than 1024
/// bytes is shortened when sent (SPEC 6.4).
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
    /// The node this method runs in, to call others: `node_call(&c.node, …)`. Empty in a service that
    /// runs without `run_node`.
    pub node: crate::call_node::NodeRef,
    /// Set for a caller without a right at a relay with guests (12.3, RF2): the source its
    /// limits count for.
    pub(crate) guest: Option<String>,
}

/// What a handler returns: the result or the error the call ends with.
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
    pub(crate) s: Stream,
    pub(crate) active: bool,
}

/// Output of a stream handler: `output_send` sends an item and waits without credit;
/// with kind 1 it is an error.
pub struct Output {
    pub(crate) s: Stream,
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

/// Builds a handler for NOTIFY (kind 4); its result is dropped. Those of a connection begin in the order of
/// arrival: until it waits for the first time a handler is alone, after that they run at the same time and
/// overtake each other. What the order counts for belongs before that, a value into a queue for example. The
/// connection reads nothing else meanwhile, so what takes long comes after it.
pub fn notify_handler<F, Fut>(f: F) -> Handler
where
    F: Fn(Call) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<Value, CallError>> + Send + 'static,
{
    Handler::Notify(Arc::new(move |c| Box::pin(f(c))))
}

/// Runs a handler as far as it comes without waiting; if it waits, a task goes on with it. Without the
/// budget of tokio: the task that calls this may have used it up, and the handler would wait for nothing.
pub(crate) fn first_step(f: &mut HandlerFuture) -> Poll<Result<Value, CallError>> {
    let mut cx = Context::from_waker(Waker::noop());
    Pin::new(&mut tokio::task::unconstrained(f)).poll(&mut cx)
}

pub(crate) fn handler_kind(h: &Handler) -> u8 {
    match h {
        Handler::Call(_) => KIND_CALL,
        Handler::Stream(k, _) => *k,
        Handler::Notify(_) => KIND_NOTIFY,
    }
}

/// A method of a service: name, ID in the manifest and handler, whose kind is the
/// method's kind.
pub struct ServiceMethod {
    pub name: String,
    pub id: u64,
    pub handler: Handler,
    /// For `$describe` (SPEC 7.2), optional. `desc` and `usage`, also `desc` in the schemas, are a
    /// text or a text per language: `"desc": {"en": "greets", "de": "begrüßt"}`.
    pub describe: Option<Value>,
}

/// The method once more under its old name and ID, for callers that do not know the new name yet (SPEC
/// 7.3): `vec![renamed_from(&order, "shop.order", 8), order]`. For the old name `$describe` names the new
/// one (`replacedBy`). Each name needs its own right, and the handler gets the name that was called.
pub fn renamed_from(method: &ServiceMethod, name: &str, id: u64) -> ServiceMethod {
    let mut d = match &method.describe {
        Some(Value::Map(d)) => d.clone(),
        _ => Vec::new(),
    };
    let key = Value::Text("replacedBy".into());
    d.retain(|(k, _)| *k != key);
    d.push((key, Value::Text(method.name.clone())));
    ServiceMethod {
        name: name.into(),
        id,
        handler: method.handler.clone(),
        describe: Some(Value::Map(d)),
    }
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
    /// Methods whose open calls trigger no `$ping` (`node.conn.hold`, PLANUNG VM10).
    pub quiet: HashSet<u64>,
    /// Methods also for peers without a right and before the admission, at a relay with guests
    /// (12.3, PLANUNG RF2).
    pub guests: HashSet<u64>,
    /// Methods also for a peer this node has dialed itself, before the admission (2.6).
    pub dialed: HashSet<u64>,
    /// Methods with `"delivery": "fast"` (5.7).
    pub fast: HashSet<u64>,
    /// Those of them that take fast data, for `$fast`.
    pub(crate) fast_args: Vec<Value>,
    /// How their items may wait and arrive.
    pub(crate) rules: HashMap<u64, Rule>,
}

/// Methods whose open calls hold the connection without being a sign of life: no `$ping`
/// for them (PLANUNG VM10).
pub const QUIET_METHODS: [&str; 2] = [crate::hold::HOLD_NAME, crate::relay::RELAY_RESERVE];

/// Methods a peer this node has dialed itself may call without being admitted (2.6): a server has
/// nothing to show the client that calls it.
pub const DIALED_METHODS: [&str; 1] = [crate::key_share::KEY_SYNC];

/// Checks the methods and builds manifest and hash (streams only with kind 1 to 3).
pub fn create_service(
    methods: Vec<ServiceMethod>,
) -> Result<Arc<Service>, crate::manifest::ManifestError> {
    create_service_with(methods, &[])
}

/// `create_service` for a relay with guests: `guests` are the IDs of the methods also for peers
/// without a right (12.3, PLANUNG RF2).
pub fn create_service_with(
    methods: Vec<ServiceMethod>,
    guests: &[u64],
) -> Result<Arc<Service>, crate::manifest::ManifestError> {
    let mut ms = Vec::new();
    let (mut fast, mut rules) = (HashSet::new(), HashMap::new());
    let names: HashSet<&str> = methods.iter().map(|m| m.name.as_str()).collect();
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
            return Err(crate::manifest::ManifestError::Methods(format!(
                "method {:?}: handler does not match kind {k}",
                m.name
            )));
        }
        if is_fast(m.describe.as_ref()) {
            if kind == KIND_CALL {
                // its answer has to arrive (SPEC 5.7)
                return Err(crate::manifest::ManifestError::Schema(format!(
                    "method {}: schema delivery: kind",
                    m.name
                )));
            }
            fast.insert(m.id);
            let of = |key: &&str| m.describe.as_ref().and_then(|d| get(d, key)).is_some();
            if let Some(key) = ["queue", "ordered"].iter().find(|k| of(k))
                && kind == KIND_NOTIFY
            {
                // they are for the items of a stream
                return Err(crate::manifest::ManifestError::Schema(format!(
                    "method {}: schema {key}: kind",
                    m.name
                )));
            }
            rules.insert(m.id, rule_in(m.describe.as_ref()));
        }
        if let Some(Value::Text(next)) = (m.describe.as_ref()).and_then(|d| get(d, "replacedBy"))
            && (*next == m.name || !names.contains(next.as_str()))
        {
            // another method of this service (SPEC 7.3)
            return Err(crate::manifest::ManifestError::Schema(format!(
                "method {}: schema replacedBy: method",
                m.name
            )));
        }
        ms.push(Method {
            name: m.name.clone(),
            id: m.id,
            kind,
        });
    }
    let manifest_bytes = encode_manifest(&ms)?;
    let fast_args = fast_args(&methods);
    let mut describe = Vec::new();
    let mut handlers = HashMap::new();
    let mut args = HashMap::new();
    let mut inputs = HashMap::new();
    let mut items = HashMap::new();
    let mut results = HashMap::new();
    let mut timeouts = HashMap::new();
    let mut quiet = HashSet::new();
    let mut dialed = HashSet::new();
    for m in methods {
        if DIALED_METHODS.contains(&m.name.as_str()) {
            dialed.insert(m.id);
        }
        if QUIET_METHODS.contains(&m.name.as_str()) {
            quiet.insert(m.id);
        }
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
        quiet,
        guests: guests.iter().copied().collect(),
        dialed,
        fast,
        fast_args,
        rules,
    }))
}
