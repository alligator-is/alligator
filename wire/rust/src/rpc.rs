//! Aufrufe (SPEC 6, Anhang E): kind 0 und Streams mit Credits. Der Zustand jedes Aufrufs
//! kommt aus callstate.rs. NOTIFY hat keinen Zustand.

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
use crate::manifest::{KIND_OUTPUT, METHOD_LOOKUP, METHOD_REVOCATIONS};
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

/// Fehlercodes (SPEC 6.4).
pub const CODE_BAD_REQUEST: u64 = 400;
pub const CODE_FORBIDDEN: u64 = 403;
pub const CODE_NOT_FOUND: u64 = 404;
pub const CODE_TOO_MANY: u64 = 429;
pub const CODE_CANCELED: u64 = 499;
pub const CODE_INTERNAL: u64 = 500;
/// Nur lokal, wird nie gesendet.
pub const CODE_CONNECTION_LOST: u64 = 502;
pub const CODE_UNREACHABLE: u64 = 503;
pub const FIRST_APP_ERROR_CODE: u64 = 1000;
pub const DEFAULT_MAX_INBOUND: usize = 64;
pub const DEFAULT_MAX_OUTBOUND: usize = 64;
pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(300);
/// Byte-Budget pro Verbindung für nicht abgeholte ITEMs (SPEC 6.5, 9.2).
pub const DEFAULT_MAX_BUFFERED: usize = 8 << 20;
const MESSAGE_MAX: usize = 1024;

/// Ergebnis eines Aufrufs, der mit ERROR endet. Handler geben ihn für einen bestimmten Code zurück.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CallError {
    pub code: u64,
    pub message: Option<String>,
}

impl std::fmt::Display for CallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.message {
            Some(m) => write!(f, "Aufruf mit {} beendet: {m}", self.code),
            None => write!(f, "Aufruf mit {} beendet", self.code),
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

/// Darf der Code gesendet werden? 400–599 außer 502, oder ab 1000.
pub fn sendable_code(code: u64) -> bool {
    ((400..=599).contains(&code) && code != CODE_CONNECTION_LOST) || code >= FIRST_APP_ERROR_CODE
}

/// Empfangene Codes: nicht erlaubte gelten als 500.
pub fn received_code(code: u64) -> u64 {
    if sendable_code(code) {
        code
    } else {
        CODE_INTERNAL
    }
}

/// Ein eingehender Aufruf für den Handler. Bei Abbruch oder Verbindungsende wird die
/// Ausführung des Handlers abgebrochen (sein Future wird verworfen).
pub struct Call {
    pub peer: Option<PeerId>,
    pub method: String,
    pub args: Vec<Value>,
    pub conn: RpcConn,
}

pub type HandlerFuture = Pin<Box<dyn Future<Output = Result<Value, CallError>> + Send>>;
type CallFn = Arc<dyn Fn(Call) -> HandlerFuture + Send + Sync>;
type StreamFn = Arc<dyn Fn(Call, Input, Output) -> HandlerFuture + Send + Sync>;

/// Hook für Fehler eigener Handler, die nicht zur Gegenseite gehen (SPEC 6).
pub type HandlerErrorHook = Arc<dyn Fn(&str, &CallError) + Send + Sync>;

/// Eingabe eines Handlers mit Stream: liefert Items bis zum DONE der Eingabe, bei kind 2
/// sofort das Ende (`input_next`).
pub struct Input {
    s: Stream,
    active: bool,
}

/// Ausgabe eines Handlers mit Stream: `output_send` sendet ein Item und wartet ohne Credit;
/// bei kind 1 gibt es einen Fehler.
pub struct Output {
    s: Stream,
}

/// Was eine Methode ausführt: kind 0, ein Stream mit kind 1 bis 3 oder NOTIFY (kind 4,
/// das Ergebnis wird verworfen).
#[derive(Clone)]
pub enum Handler {
    Call(CallFn),
    Stream(u8, StreamFn),
    Notify(CallFn),
}

/// Baut einen Handler für kind 0 aus einer async-Funktion.
pub fn handler<F, Fut>(f: F) -> Handler
where
    F: Fn(Call) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<Value, CallError>> + Send + 'static,
{
    Handler::Call(Arc::new(move |c| Box::pin(f(c))))
}

/// Baut einen Handler für kind 1 bis 3 in der Form `(call, input, output)` (SPEC 6):
/// `input_next` liest die Eingabe, `output_send` schreibt die Ausgabe, der Rückgabewert
/// ist das Ergebnis.
pub fn stream_handler<F, Fut>(kind: u8, f: F) -> Handler
where
    F: Fn(Call, Input, Output) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<Value, CallError>> + Send + 'static,
{
    Handler::Stream(kind, Arc::new(move |c, i, o| Box::pin(f(c, i, o))))
}

/// Nächstes Item der Eingabe eines Handlers, `None` am Ende der Eingabe.
pub async fn input_next(i: &Input) -> Result<Option<Value>, CallError> {
    if !i.active {
        return Ok(None);
    }
    stream_recv(&i.s).await
}

/// Sendet ein Item aus einem Handler; ohne Credit wartet es (SPEC 6.3).
pub async fn output_send(o: &Output, value: Value) -> Result<(), CallError> {
    stream_send(&o.s, value).await
}

/// Baut einen Handler für NOTIFY (kind 4); sein Ergebnis wird verworfen.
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
    /// Für `$describe` (SPEC 7.2), optional.
    pub describe: Option<Value>,
}

/// Was ein Knoten anbietet: Manifest, Handler und Beschreibungen.
pub struct Service {
    pub manifest: Vec<Method>,
    pub manifest_bytes: Vec<u8>,
    pub manifest_hash: Vec<u8>,
    pub handlers: HashMap<u64, (String, Handler)>,
    pub describe: Value,
    /// Schema der Argumente je Methode (`args` aus der Beschreibung, 7.2, 9.3).
    pub args: HashMap<u64, Value>,
    /// Schema der Items des Eingabe-Streams je Methode (`input`, 7.2).
    pub inputs: HashMap<u64, Value>,
}

/// Prüft die Methoden und baut Manifest und Hash (Streams nur mit kind 1 bis 3).
pub fn create_service(
    methods: Vec<ServiceMethod>,
) -> Result<Arc<Service>, crate::manifest::ManifestError> {
    let mut ms = Vec::new();
    for m in &methods {
        // Schemas schon beim Anlegen prüfen (7.2): ein kaputtes Schema ließe jeden Aufruf
        // scheitern
        if let Some(bad) = m.describe.as_ref().and_then(crate::schema::describe_fault) {
            return Err(crate::manifest::ManifestError::Schema(format!(
                "Methode {}: Schema {bad}",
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
    for m in methods {
        if let Some(Value::Map(d)) = &m.describe {
            for (k, s) in d {
                match k {
                    Value::Text(t) if t == "args" => _ = args.insert(m.id, s.clone()),
                    Value::Text(t) if t == "input" => _ = inputs.insert(m.id, s.clone()),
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
    }))
}

pub struct RpcConfig {
    /// Offene eingehende Aufrufe (SPEC 6.5).
    pub max_inbound: usize,
    /// Eigene offene Aufrufe; weitere warten (SPEC 6.5).
    pub max_outbound: usize,
    /// Ohne offene Aufrufe schließen (SPEC 9.2); `None` = nie.
    pub idle_timeout: Option<Duration>,
    /// Byte-Budget für ITEMs, die die Anwendung noch nicht abgeholt hat (SPEC 6.5, 9.2);
    /// darüber wird nicht mehr vom Socket gelesen.
    pub max_buffered_bytes: usize,
    /// Cache für Manifeste der Gegenseite.
    pub cache: Arc<Mutex<ManifestCache>>,
    /// Meldet Fehler eigener Handler, die nicht zur Gegenseite gehen (SPEC 6, 9.3): Fehler
    /// und Absturz von NOTIFY-Handlern und alles, was als ERROR 500 hinausgeht. Zum
    /// Protokollieren; der Hook darf nichts senden.
    pub on_handler_error: Option<HandlerErrorHook>,
    /// Zugang des Knotens (SPEC 8.5, 8.10; access.rs): Tokens laden, zulassen, jeden Aufruf
    /// prüfen. `None`: alles erlaubt (nur für Tests und lokale Werkzeuge).
    pub access: Option<Arc<Access>>,
    /// Eigene Tokens: ihre Refs gehören ins HELLO, `$token` liefert sie aus (8.7).
    pub tokens: Vec<TokenBundle>,
    /// Widerrufe des Knotens (SPEC 8.8; revocations.rs): beantwortet `$revocations` und
    /// fragt die Gegenseite pro Root höchstens einmal pro Intervall ab. Neue Einträge gehen
    /// in den Authorizer von `access`.
    pub revocations: Option<Arc<Mutex<RevocationStore>>>,
    /// Audit-Log des Knotens (SPEC 9.3; audit.rs): 403, ungültige Tokens,
    /// Verbindungsfehler und Verbindungen, die die Frist der Zulassung nicht schaffen.
    /// `serve_listener` schreibt dort auch die abgewiesenen Verbindungen (9.2) hinein.
    pub audit: Option<Arc<Mutex<AuditLog>>>,
    /// Eigener Record und Record-Speicher (SPEC 2, 7.1; lookup.rs): beantwortet `$lookup`;
    /// jede Verbindung meldet sich dort für den einen Hop an.
    pub lookup: Option<Arc<crate::lookup::Lookup>>,
}

impl Default for RpcConfig {
    fn default() -> Self {
        RpcConfig {
            max_inbound: DEFAULT_MAX_INBOUND,
            max_outbound: DEFAULT_MAX_OUTBOUND,
            idle_timeout: Some(DEFAULT_IDLE_TIMEOUT),
            max_buffered_bytes: DEFAULT_MAX_BUFFERED,
            cache: Arc::new(Mutex::new(create_manifest_cache(16))),
            on_handler_error: None,
            access: None,
            tokens: Vec::new(),
            revocations: None,
            audit: None,
            lookup: None,
        }
    }
}

/// Was zu einem Aufruf gehört: der Zustand aus callstate.rs und was die Anwendung noch
/// abholen muss.
struct EntryData {
    st: CallState,
    /// empfangene ITEMs; höchstens so viele, wie Credits vergeben sind
    items: VecDeque<Value>,
    /// geschätzte Größe jedes ITEMs in `items`
    sizes: VecDeque<usize>,
    /// Bytes, die noch im Budget der Verbindung zählen
    held: usize,
    /// Aufrufer: Ergebnis oder Fehler für die Anwendung
    result: Option<Result<Value, CallError>>,
    /// Aufgerufener: Eingabe mit DONE beendet
    in_done: bool,
    /// Aufgerufener: Task des Handlers
    task: Option<AbortHandle>,
    /// Aufrufer: Platz unter `max_outbound`, frei mit der ID
    slot: Option<OwnedSemaphorePermit>,
}

/// Ein Aufruf auf einer Seite. Sperren immer erst `State`, dann `data`.
struct Entry {
    id: u64,
    callee: bool,
    /// Aufgerufener: Schema der Items des Eingabe-Streams (`input`, 7.2)
    input: Option<Value>,
    data: Mutex<EntryData>,
    /// zählt jede Änderung; wer wartet, abonniert vor der Prüfung
    changed: watch::Sender<u64>,
}

type EntryRef = Arc<Entry>;

struct State {
    out: HashMap<u64, EntryRef>,
    inbound: HashMap<u64, EntryRef>,
    /// laufende Handler für NOTIFY; zählen wie offene Aufrufe (SPEC 6.5)
    notes: HashMap<u64, AbortHandle>,
    next_note: u64,
    closed: bool,
    /// wird abgebaut (SPEC 5.2)
    draining: bool,
    last: Instant,
    reader: Option<AbortHandle>,
    /// geschlossener Modus: Peer zugelassen (8.10)
    admitted: bool,
    /// vor der Zulassung oder während `hello_load` zurückgestellte CALLs
    pending: Vec<(u64, u64, Vec<Value>)>,
    /// Tokens aus dem HELLO werden noch geladen (8.7); CALLs warten, höchstens bis zur Frist
    hello_load: bool,
}

pub struct RpcInner {
    pub peer: Option<PeerId>,
    pub initiator: bool,
    pub remote_hello: Option<Hello>,
    pub level: u8,
    service: Arc<Service>,
    max_inbound: usize,
    slots: Arc<Semaphore>,
    cache: Arc<Mutex<ManifestCache>>,
    on_handler_error: Option<HandlerErrorHook>,
    /// Codierte Frames für den Schreib-Task (Bündelung, SPEC 5).
    queue: mpsc::UnboundedSender<Vec<u8>>,
    transport: Mutex<Transport>,
    sent_messages: AtomicU64,
    sent_frames: AtomicU64,
    /// Bytes nicht abgeholter ITEMs und Budget (SPEC 6.5)
    buffered: AtomicUsize,
    max_buffered: usize,
    /// weckt die Leseschleife, wenn das Budget frei wird
    buf_free: tokio::sync::Notify,
    state: Mutex<State>,
    live: watch::Sender<bool>,
    done: watch::Sender<bool>,
    access: Option<Arc<Access>>,
    revocations: Option<Arc<Mutex<RevocationStore>>>,
    audit: Option<Arc<Mutex<AuditLog>>>,
    /// Adresse der Gegenseite (für das Audit-Log und admin.peers)
    remote_addr: Option<std::net::SocketAddr>,
    /// eigene Tokens nach token-ref
    own: Mutex<HashMap<Vec<u8>, TokenBundle>>,
    lookup: Option<Arc<crate::lookup::Lookup>>,
}

/// Eine Verbindung, über die beide Seiten Aufrufe senden (billig zu klonen).
pub type RpcConn = Arc<RpcInner>;

/// Startet die Aufrufschicht auf einer Verbindung nach dem HELLO. `service = None`: keine
/// eigenen Methoden.
pub fn serve_rpc(conn: SecureConn, service: Option<Arc<Service>>, cfg: RpcConfig) -> RpcConn {
    let remote_addr = conn.remote_addr;
    let (read, write) = tokio::io::split(conn.stream);
    let (queue, rx) = mpsc::unbounded_channel();
    let admitted = cfg.access.as_ref().is_none_or(|a| a.open);
    let own = cfg
        .tokens
        .iter()
        .map(|b| (token_ref(&b.token), b.clone()))
        .collect();
    let c = Arc::new(RpcInner {
        peer: conn.remote_peer_id,
        initiator: conn.initiator,
        remote_hello: conn.remote_hello,
        level: conn.level,
        service: service.unwrap_or_else(|| create_service(vec![]).expect("leerer Dienst")),
        max_inbound: cfg.max_inbound.max(1),
        slots: Arc::new(Semaphore::new(cfg.max_outbound.max(1))),
        cache: cfg.cache,
        on_handler_error: cfg.on_handler_error,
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
            last: Instant::now(),
            reader: None,
            admitted,
            pending: Vec::new(),
            hello_load: false,
        }),
        live: watch::Sender::new(conn.live),
        done: watch::Sender::new(false),
        access: cfg.access,
        revocations: cfg.revocations,
        audit: cfg.audit,
        remote_addr,
        own: Mutex::new(own),
        lookup: cfg.lookup,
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
    start_access(&c);
    start_revocation_poll(&c);
    c
}

/// Wartet, bis die Verbindung beendet ist.
pub async fn rpc_done(c: &RpcConn) {
    let mut rx = c.done.subscribe();
    let _ = rx.wait_for(|d| *d).await;
}

/// Adresse der Gegenseite, falls bekannt.
pub fn remote_addr(c: &RpcConn) -> Option<std::net::SocketAddr> {
    c.remote_addr
}

pub fn rpc_closed(c: &RpcConn) -> bool {
    c.state.lock().unwrap().closed
}

/// Beendet die Verbindung; offene Aufrufe enden lokal mit 502.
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
    c.done.send_replace(true); // beendet auch den Schreib-Task
    c.buf_free.notify_one();
}

/// Wendet ein Ereignis auf einen Aufruf an, setzt die Meldung an die Anwendung um und
/// sendet die Frames des Schritts. `message`: Text eines empfangenen ERROR bzw. des
/// gesendeten bei `Fail`.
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
            // Was die Anwendung noch abholen kann, gehört jetzt ihr, nicht der Verbindung.
            let held = d.held;
            release_bytes(c, &mut d, held);
            let map = if e.callee {
                &mut st.inbound // zählt nicht mehr als offen (SPEC 6.5)
            } else {
                &mut st.out // ID frei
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

/// Wie viele Noise-Nachrichten und Frames gesendet wurden.
pub fn sent_stats(c: &RpcConn) -> (u64, u64) {
    (
        c.sent_messages.load(Ordering::Relaxed),
        c.sent_frames.load(Ordering::Relaxed),
    )
}

/// Nimmt einen Frame, lässt andere Tasks kurz laufen und leert dann den Kanal mit
/// `try_recv`. Was zusammen in 65519 Byte passt, wird eine Nachricht (in Stufe 1
/// aufgefüllt nach 5.3).
async fn write_loop(
    c: RpcConn,
    mut rx: mpsc::UnboundedReceiver<Vec<u8>>,
    mut w: WriteHalf<BoxStream>,
) {
    let mut done = c.done.subscribe();
    let mut carry: Option<Vec<u8>> = None;
    loop {
        let mut msg = match carry.take() {
            Some(m) => m,
            None => {
                let m = tokio::select! {
                    m = rx.recv() => m,
                    _ = done.wait_for(|d| *d) => None,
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
        // vor dem Schreiben zählen: sonst kann die Antwort ankommen, bevor sie gezählt ist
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
}

/// Reiht einen Frame für den Schreib-Task ein.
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
    } else {
        close_rpc(c);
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

/// Gehört die ID zu den eigenen Aufrufen? Initiator ungerade, Responder gerade (SPEC 6.1).
fn own_id(c: &RpcConn, id: u64) -> bool {
    (id % 2 == 1) == c.initiator
}

async fn read_loop(c: RpcConn, mut read: ReadHalf<BoxStream>) {
    loop {
        // Ins Audit-Log nur Fehler des Protokolls: Länge 0 oder Entschlüsselung
        // (transport), Frames (protocol); kein Verbindungsende.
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
        c.live.send_replace(true); // Sendesperre aufheben (B7)
        c.state.lock().unwrap().last = Instant::now();
        let Ok(frames) = decode_frames(&pt) else {
            audit_conn(&c, "conn", "protocol");
            break;
        }; // Verbindungsfehler (SPEC 5.1)
        if !frames.into_iter().all(|f| handle_frame(&c, f)) {
            audit_conn(&c, "conn", "protocol");
            break;
        }
        // Byte-Budget (SPEC 6.5): nicht weiterlesen, bis die Anwendung abgeholt hat.
        while c.buffered.load(Ordering::SeqCst) > c.max_buffered && !rpc_closed(&c) {
            c.buf_free.notified().await;
        }
    }
    close_rpc(&c);
}

/// false = Verbindungsfehler.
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
        // Items des Eingabe-Streams gegen `input` aus $describe (7.2): der erste Verstoß
        // beendet den Aufruf mit 400, der Handler wird abgebrochen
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
        step_entry(c, &e, ev, message); // unbekannte ID: ignorieren (SPEC 6.2)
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
            slot,
        }),
        changed: watch::Sender::new(0),
    })
}

fn handle_call(c: &RpcConn, id: u64, method: u64, args: Vec<Value>) -> bool {
    let reject = {
        let mut st = c.state.lock().unwrap();
        if own_id(c, id) || st.inbound.contains_key(&id) || st.pending.iter().any(|p| p.0 == id) {
            return false; // falsche Parität oder ID aktiv (SPEC 5.1)
        }
        let full = st.inbound.len() + st.notes.len() + st.pending.len() >= c.max_inbound;
        // Geschlossener Modus (8.10): bis zur Zulassung nur $token und $present.
        if !full
            && (!st.admitted || st.hello_load)
            && method != METHOD_TOKEN
            && method != METHOD_PRESENT
        {
            st.pending.push((id, method, args));
            return true;
        }
        full
    };
    if reject {
        send_error(c, id, CODE_TOO_MANY);
        return true;
    }
    let token_method = method == METHOD_TOKEN || method == METHOD_PRESENT;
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
        send_error(c, id, CODE_BAD_REQUEST); // CALL an kind 4: 400 (SPEC 6.2)
        return true;
    }
    if method >= FIRST_APP_METHOD_ID && !allowed(c, &name, handler_kind(&h), &args) {
        audit_conn(c, "forbidden", &name);
        send_error(c, id, CODE_FORBIDDEN); // SPEC 8.5
        return true;
    }
    // Argumente gegen das Schema aus $describe (7.2, 9.3), erst nach der Berechtigung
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
    // Der Handler läuft in eigenem Task: Abbruch über dessen AbortHandle, ein Absturz
    // (panic) ergibt 500.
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
        let res = match inner.await {
            Ok(r) => r,
            Err(j) if j.is_panic() => {
                // Text nur an den Hook; hinaus geht 500 ohne Details (SPEC 9.3)
                report_handler_error(&c2, &name2, &panic_error(j));
                Err(call_error(CODE_INTERNAL, None))
            }
            Err(_) => Err(call_error(CODE_CANCELED, None)), // abgebrochen: wird verworfen
        };
        finish_call(&c2, &e, &name2, res);
    });
    true
}

/// Fehler für den Hook, wenn ein Handler abstürzt (panic).
fn panic_error(j: tokio::task::JoinError) -> CallError {
    let p = j.into_panic();
    let text = p
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| p.downcast_ref::<String>().cloned())
        .unwrap_or_default();
    call_error(CODE_INTERNAL, Some(&format!("Handler abgestürzt: {text}")))
}

/// Ruft den Hook `on_handler_error` auf; ein Absturz im Hook selbst wird verschluckt.
fn report_handler_error(c: &RpcConn, method: &str, err: &CallError) {
    if let Some(h) = &c.on_handler_error {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| h(method, err)));
    }
}

fn finish_call(c: &RpcConn, e: &EntryRef, method: &str, res: Result<Value, CallError>) {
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
    // nach Abbruch: Ergebnis verworfen (Anhang E)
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
                report_handler_error(c, method, &err); // geht nur als 500 hinaus
            }
            step_entry(c, e, CallEvent::Fail(CODE_INTERNAL), None) // keine Details (9.3)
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

/// Startet den Handler einer Methode mit kind 4. Alles andere wird still verworfen:
/// unbekannte Methode, kind ≠ 4, über der Grenze offener Aufrufe (SPEC 6.2, 6.5).
/// Prüft die Argumente gegen das Schema der Methode (ohne sie zu kopieren).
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
    let Some((name, Handler::Notify(f))) = c.service.handlers.get(&method).cloned() else {
        return;
    };
    if !c.state.lock().unwrap().admitted {
        return; // vor der Zulassung: still verwerfen (8.10)
    }
    if !allowed(c, &name, KIND_NOTIFY, &args) {
        audit_conn(c, "forbidden", &name); // still verwerfen, aber protokollieren (8.5, 9.3)
        return;
    }
    let (args, bad) = check_args(c, method, args);
    if bad.is_some() {
        return; // falsche Argumente: still verwerfen (6.2, 9.3)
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
    // Ende des Handlers (auch Absturz oder Abbruch) gibt den Platz frei; Fehler und
    // Absturz gehen nur an den Hook, nie zur Gegenseite (SPEC 6.2).
    let c2 = c.clone();
    tokio::spawn(async move {
        match task.await {
            Ok(Err(err)) => report_handler_error(&c2, &name, &err),
            Err(j) if j.is_panic() => report_handler_error(&c2, &name, &panic_error(j)),
            _ => {}
        }
        c2.state.lock().unwrap().notes.remove(&n);
    });
}

/// Wartet, bis der Responder senden darf (B7).
async fn wait_live(c: &RpcConn) -> Result<(), CallError> {
    let mut live = c.live.subscribe();
    let mut done = c.done.subscribe();
    tokio::select! {
        _ = live.wait_for(|l| *l) => Ok(()),
        _ = done.wait_for(|d| *d) => Err(call_error(CODE_CONNECTION_LOST, None)),
    }
}

/// Sendet ein NOTIFY an eine Methode mit kind 4 über ihre ID: keine Antwort (SPEC 6).
/// Für Anwendungen: `notify` (Name oder ID).
pub async fn notify_id(c: &RpcConn, method: u64, args: Vec<Value>) -> Result<(), CallError> {
    let f = Frame::Notify { method, args };
    let fits = encode_frames(std::slice::from_ref(&f)).is_ok_and(|b| b.len() <= MAX_PLAINTEXT);
    if !fits {
        return Err(call_error(CODE_BAD_REQUEST, Some("NOTIFY nicht codierbar")));
    }
    wait_live(c).await?;
    if rpc_closed(c) {
        return Err(call_error(CODE_CONNECTION_LOST, None));
    }
    send_frame(c, &f);
    Ok(())
}

/// Vergibt eine ID und sendet CALL. Der Responder wartet vorher, bis die Sendesperre
/// aufgehoben ist (B7); höchstens `max_outbound` eigene Aufrufe sind offen (SPEC 6.5).
async fn open_call(
    c: &RpcConn,
    method: u64,
    kind: u8,
    args: Vec<Value>,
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
        return Err(call_error(CODE_BAD_REQUEST, Some("Aufruf nicht codierbar")));
    }
    let Frame::Call { args, .. } = probe else {
        unreachable!()
    };
    let slot = {
        let mut done = c.done.subscribe();
        tokio::select! {
            p = c.slots.clone().acquire_owned() => p.map_err(|_| lost())?,
            _ = done.wait_for(|d| *d) => return Err(lost()),
        }
    };
    let e = {
        let mut st = c.state.lock().unwrap();
        if st.closed {
            return Err(lost());
        }
        let mut id = if c.initiator { 1 } else { 0 };
        while st.out.contains_key(&id) {
            id += 2; // kleinste freie ID (SPEC 6.1)
        }
        let e = new_entry(id, false, kind, Some(slot), None);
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

/// Bricht einen eigenen Aufruf ab, wenn er noch läuft (ERROR 499); die ID bleibt belegt,
/// bis die Gegenseite DONE oder ERROR schickt (SPEC 6.1).
fn cancel_entry(c: &RpcConn, e: &EntryRef) {
    if !e.callee && call_active(&e.data.lock().unwrap().st) {
        step_entry(c, e, CallEvent::Cancel, None);
    }
}

/// Sendet ERROR 499, wenn ein Aufruf verworfen wird, bevor seine Antwort da ist.
struct AbortGuard {
    c: RpcConn,
    e: EntryRef,
}

impl Drop for AbortGuard {
    fn drop(&mut self) {
        cancel_entry(&self.c, &self.e);
    }
}

/// Wartet auf das Ergebnis eines eigenen Aufrufs.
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

/// Ruft eine Methode mit kind 0 über ihre ID auf. Der Responder wartet vorher, bis die
/// Sendesperre aufgehoben ist (B7). Wird das Future verworfen (Abbruch, Timeout), geht
/// ERROR 499 raus.
pub async fn invoke(c: &RpcConn, method: u64, args: Vec<Value>) -> Result<Value, CallError> {
    let e = open_call(c, method, KIND_CALL, args).await?;
    let guard = AbortGuard { c: c.clone(), e };
    result_of(&guard.e).await
}

/// Ein laufender Aufruf mit Stream, auf beiden Seiten dieselbe Struktur. Beim Aufrufer
/// schreibt `stream_send` die Eingabe und `stream_recv` liest die Ausgabe, beim
/// Aufgerufenen umgekehrt. Wird der Stream des Aufrufers verworfen, solange der Aufruf
/// läuft, geht ERROR 499 hinaus.
pub struct Stream {
    c: RpcConn,
    e: EntryRef,
}

impl Drop for Stream {
    fn drop(&mut self) {
        cancel_entry(&self.c, &self.e);
    }
}

/// Ruft eine Methode mit kind 1 bis 3 über ihre ID auf.
pub async fn open_stream(
    c: &RpcConn,
    method: u64,
    kind: u8,
    args: Vec<Value>,
) -> Result<Stream, CallError> {
    if !(KIND_INPUT..=KIND_DUPLEX).contains(&kind) {
        return Err(call_error(CODE_BAD_REQUEST, Some("kein Stream")));
    }
    let e = open_call(c, method, kind, args).await?;
    Ok(Stream { c: c.clone(), e })
}

/// Ruft eine Methode mit Stream über ihren Namen auf.
pub async fn open_stream_name(
    c: &RpcConn,
    name: &str,
    args: Vec<Value>,
) -> Result<Stream, CallError> {
    let ms = remote_manifest(c).await?;
    let m = find_method(&ms, name).ok_or_else(|| call_error(CODE_NOT_FOUND, Some(name)))?;
    open_stream(c, m.id, m.kind, args).await
}

/// Fehler, wenn eine Aktion nicht mehr geht: der Fehler des Aufrufs, nach Abbruch 499,
/// sonst 400 „Stream geschlossen“.
fn end_error(e: &Entry, d: &EntryData) -> CallError {
    match &d.result {
        Some(Err(err)) => err.clone(),
        _ if !call_active(&d.st) && (e.callee || d.st.phase == CallPhase::Aborting) => {
            call_error(CODE_CANCELED, None)
        }
        _ => call_error(CODE_BAD_REQUEST, Some("Stream geschlossen")),
    }
}

/// Sendet ein ITEM. Ohne Credit wartet es, bis die Gegenseite CREDIT schickt (SPEC 6.3).
pub async fn stream_send(s: &Stream, value: Value) -> Result<(), CallError> {
    let item = Frame::Item { id: s.e.id, value };
    if encode_frames(std::slice::from_ref(&item))
        .map(|b| b.len() > MAX_PLAINTEXT)
        .unwrap_or(true)
    {
        return Err(call_error(CODE_BAD_REQUEST, Some("Item nicht codierbar")));
    }
    let Frame::Item { value, .. } = item else {
        unreachable!()
    };
    loop {
        let mut rx = s.e.changed.subscribe();
        let r = step_entry(&s.c, &s.e, CallEvent::SendItem(value.clone()), None);
        match r.local {
            None => return Ok(()),
            Some(LocalError::Invalid) => {
                return Err(end_error(&s.e, &s.e.data.lock().unwrap()));
            }
            Some(LocalError::Blocked) => {
                let _ = rx.changed().await;
            }
        }
    }
}

/// Schließt die Eingabe mit DONE (nur Aufrufer mit Input-Bit).
pub fn stream_close_send(s: &Stream) -> Result<(), CallError> {
    match step_entry(&s.c, &s.e, CallEvent::SendDone, None).local {
        None => Ok(()),
        Some(_) => Err(end_error(&s.e, &s.e.data.lock().unwrap())),
    }
}

/// Liefert das nächste ITEM oder `None` am Ende (das Ergebnis liefert `stream_result`);
/// nach einem Fehler den Fehler des Aufrufs. Jedes abgeholte ITEM gilt als verarbeitet;
/// nach 8 geht CREDIT hinaus.
pub async fn stream_recv(s: &Stream) -> Result<Option<Value>, CallError> {
    loop {
        let mut rx = s.e.changed.subscribe();
        let item = {
            let mut d = s.e.data.lock().unwrap();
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
            return Ok(Some(v));
        }
        let _ = rx.changed().await;
    }
}

/// Wartet auf das Ergebnis eines eigenen Aufrufs; nicht abgeholte ITEMs werden verworfen.
pub async fn stream_result(s: &Stream) -> Result<Value, CallError> {
    if s.e.callee {
        return Err(call_error(CODE_BAD_REQUEST, Some("nur für eigene Aufrufe")));
    }
    result_of(&s.e).await
}

/// Bricht einen eigenen Aufruf ab (ERROR 499, SPEC 6.2). Dasselbe passiert, wenn der
/// Stream verworfen wird.
pub fn stream_cancel(s: &Stream) {
    cancel_entry(&s.c, &s.e);
}

/// Ist der Aufruf zu Ende (Ergebnis oder Fehler da bzw. nicht mehr aktiv)?
pub fn stream_ended(s: &Stream) -> bool {
    let d = s.e.data.lock().unwrap();
    d.result.is_some() || !call_active(&d.st)
}

/// Ungelesene ITEMs (für Tests: der Puffer bleibt im Credit-Fenster).
pub fn stream_buffered(s: &Stream) -> usize {
    s.e.data.lock().unwrap().items.len()
}

/// Manifest der Gegenseite: aus dem Cache oder über `$manifest`, geprüft gegen den Hash aus dem HELLO.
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
            close_rpc(c); // falsches Manifest: Gegenseite verhält sich falsch
            Err(call_error(
                CODE_BAD_REQUEST,
                Some("Manifest passt nicht zum Hash"),
            ))
        }
    }
}

/// Ruft eine Methode über ihren Namen auf (Manifest bei Bedarf laden).
pub async fn invoke_name(c: &RpcConn, name: &str, args: Vec<Value>) -> Result<Value, CallError> {
    let ms = remote_manifest(c).await?;
    let m = find_method(&ms, name).ok_or_else(|| call_error(CODE_NOT_FOUND, Some(name)))?;
    if m.kind != KIND_CALL {
        return Err(call_error(
            CODE_BAD_REQUEST,
            Some("Methode ist kein einfacher Aufruf"),
        ));
    }
    invoke(c, m.id, args).await
}

/// Ruft `$describe` der Gegenseite auf.
pub async fn describe(c: &RpcConn) -> Result<Value, CallError> {
    invoke(c, METHOD_DESCRIBE, vec![]).await
}

/// Zahl der eigenen offenen Aufrufe (inklusive abgebrochener, deren ID noch belegt ist).
pub fn outbound_len(c: &RpcConn) -> usize {
    c.state.lock().unwrap().out.len()
}

/// Geschätzte codierte Größe eines Werts in Byte; für das Byte-Budget (SPEC 6.5) reicht
/// die Größenordnung.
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

/// Gibt Bytes eines Aufrufs im Budget frei und weckt die Leseschleife.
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

/// Bytes nicht abgeholter ITEMs auf der Verbindung (SPEC 6.5).
pub fn buffered_bytes(c: &RpcConn) -> usize {
    c.buffered.load(Ordering::SeqCst)
}

/// Wartezeit, bevor eine abgebaute Verbindung ohne offene Aufrufe schließt (SPEC 5.2).
pub const DEFAULT_DRAIN_GRACE: Duration = Duration::from_secs(2);

/// Offene Aufrufe in beide Richtungen, NOTIFY-Handler eingeschlossen.
pub fn open_calls(c: &RpcConn) -> usize {
    let st = c.state.lock().unwrap();
    st.inbound.len() + st.out.len() + st.notes.len()
}

/// Wird die Verbindung abgebaut?
pub fn rpc_draining(c: &RpcConn) -> bool {
    c.state.lock().unwrap().draining
}

/// Baut eine Verbindung ab (SPEC 5.2): Sie bleibt offen, bis keine Aufrufe mehr offen
/// sind und `grace` lang nichts kam oder ging; dann schließt sie. Die Wartezeit fängt
/// Aufrufe ab, die das Gegenüber noch schickt, bevor es selbst umgestellt hat.
pub fn drain_rpc(c: &RpcConn, grace: Duration) {
    {
        let mut st = c.state.lock().unwrap();
        if st.closed || st.draining {
            return;
        }
        st.draining = true;
        st.last = Instant::now();
    }
    tokio::spawn(idle_loop(c.clone(), grace));
}

/// Schließt die Verbindung, sobald keine Aufrufe offen sind und `timeout` lang nichts kam
/// oder ging (Idle-Timeout, Abbau nach SPEC 5.2).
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
            close_rpc(&c);
            return;
        }
    }
}

// ---- Zugang (SPEC 8.5, 8.7, 8.10) ----

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// Darf der Peer diese Anwendungsmethode aufrufen? Ohne Zugang: ja.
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

fn has_tokens(c: &RpcConn) -> bool {
    match (&c.access, &c.peer) {
        (Some(a), Some(p)) => peer_token_count(&a.authorizer.lock().unwrap(), &p.0) > 0,
        _ => false,
    }
}

/// Zählt den Peer, lädt die Tokens aus dem HELLO und startet die Frist der Zulassung.
fn start_access(c: &RpcConn) {
    let Some(a) = &c.access else { return };
    let Some(peer) = &c.peer else {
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
        // offener Modus: nicht länger als die Frist auf die Tokens warten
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
        let d = a.admission;
        tokio::spawn(async move {
            let mut done = c2.done.subscribe();
            tokio::select! {
                _ = tokio::time::sleep(d) => {
                    let admitted = {
                        let mut st = c2.state.lock().unwrap();
                        st.hello_load = false;
                        st.admitted
                    };
                    // schon zugelassen: nur Zurückgestelltes bearbeiten (ein später
                    // widerrufenes Token gibt 403, 8.10)
                    if admitted {
                        flush_pending(&c2);
                        return;
                    }
                    if has_tokens(&c2) {
                        admit(&c2)
                    } else {
                        audit_conn(&c2, "rejected", "admission");
                        close_rpc(&c2)
                    }
                }
                _ = done.wait_for(|d| *d) => {}
            }
        });
    }
    let c2 = c.clone();
    tokio::spawn(async move {
        load_tokens(&c2, refs).await;
        c2.state.lock().unwrap().hello_load = false;
        if has_tokens(&c2) {
            admit(&c2);
        }
        flush_pending(&c2);
    });
}

/// Zulassen: zurückgestellte CALLs jetzt bearbeiten.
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

/// Zurückgestellte CALLs bearbeiten, sobald der Peer zugelassen ist und die Tokens aus dem
/// HELLO geladen sind.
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

/// Lädt Tokens zu den Refs: aus dem Speicher oder mit `$token` vom Peer (Hash geprüft,
/// 8.7), dann `add_token`. Höchstens `tokens_per_peer` Refs; Fehler einzelner Tokens zählen nicht.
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

/// Kennt der Authorizer einen neuen ML-DSA-Schlüssel, prüft der Widerrufs-Speicher damit
/// seine wartenden Einträge (11.4). Ein Token, das dort schon widerrufen war, fällt so
/// sofort wieder heraus, vor der Zulassung.
fn learn_pq_keys(c: &RpcConn) {
    let (Some(s), Some(a)) = (&c.revocations, &c.access) else {
        return;
    };
    // Reihenfolge wie in poll_revocations: erst der Speicher, dann der Authorizer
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

/// `$token(token-ref)`: eigenes Token ausliefern (7.1).
/// Darf diese Seite auf der Verbindung schon senden (offen, Sendesperre vorbei, SPEC 4)?
pub fn rpc_may_send(c: &RpcConn) -> bool {
    !rpc_closed(c) && (c.initiator || *c.live.borrow())
}

/// `$lookup([peer-id])` (SPEC 7.1): den eigenen Record bekommt jeder zugelassene Peer;
/// fremde Records nur mit Recht `$lookup`, sonst 403 (wie Anwendungsmethoden, 8.5).
async fn lookup_handler(c: &RpcConn, args: &[Value]) -> Result<Value, CallError> {
    let l = c.lookup.clone().expect("lookup");
    let peer = crate::lookup::lookup_args(args)
        .ok_or_else(|| call_error(CODE_BAD_REQUEST, Some("args[0]: Peer-ID erwartet")))?;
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
        one_ref(args).ok_or_else(|| call_error(CODE_BAD_REQUEST, Some("token-ref erwartet")))?;
    let own = c.own.lock().unwrap();
    let b = own
        .get(&r)
        .ok_or_else(|| call_error(CODE_NOT_FOUND, None))?;
    Ok(bundle_value(b))
}

/// `$present([* token-ref])`: Tokens nachreichen; antwortet, wenn sie geladen sind (7.1).
async fn present_answer(c: &RpcConn, args: &[Value]) -> Result<Value, CallError> {
    let bad = || call_error(CODE_BAD_REQUEST, Some("Liste von token-refs erwartet"));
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

/// Reicht eigene Tokens nach (`$present`); die Gegenseite holt sie mit `$token`.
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

// ---- Widerruf (SPEC 8.8) ----

/// `$revocations(root-id, since)`: Einträge mit `seq > since` als Items, Ergebnis die
/// höchste `seq` (`null`: Root unbekannt).
async fn revocations_answer(c: &RpcConn, args: &[Value], o: &Output) -> Result<Value, CallError> {
    let [Value::Bytes(root), Value::Int(since)] = args else {
        return Err(call_error(
            CODE_BAD_REQUEST,
            Some("[root-id, since] erwartet"),
        ));
    };
    if *since < 0 || *since > i64::MAX as i128 {
        return Err(call_error(
            CODE_BAD_REQUEST,
            Some("[root-id, since] erwartet"),
        ));
    }
    let store = c.revocations.as_ref().expect("nur mit Speicher angeboten");
    let Some((entries, max_seq)) = revocations_since(&store.lock().unwrap(), root, *since as u64)
    else {
        return Ok(Value::Null);
    };
    for e in entries {
        output_send(o, Value::Bytes(e)).await?;
    }
    Ok(Value::Int(max_seq as i128))
}

/// Fragt beim Start und dann regelmäßig ab (jeder Root wartet höchstens etwa ein
/// Intervall, über alle Verbindungen).
fn start_revocation_poll(c: &RpcConn) {
    let Some(s) = &c.revocations else { return };
    let tick =
        (s.lock().unwrap().poll / 4).clamp(Duration::from_millis(50), Duration::from_secs(60));
    let c = c.clone();
    tokio::spawn(async move {
        let mut t = tokio::time::interval(tick);
        loop {
            t.tick().await; // der erste Tick kommt sofort
            if rpc_closed(&c) {
                return;
            }
            poll_revocations(&c, false).await;
        }
    });
}

/// Fragt bei der Gegenseite neue Widerrufe ab, für jeden Root, dessen letzte Abfrage (über
/// alle Verbindungen) mindestens ein Intervall her ist, oder mit `force` sofort. Neue
/// Einträge kommen in den Speicher und in den Authorizer. Gibt ihre Zahl zurück.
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
        // Gelöschte Einträge (bis vorbei) auch im Authorizer vergessen (8.8)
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
            // ab der höchsten lückenlosen seq: eine Lücke wird so gefüllt (8.8)
            (root.gapless, prev)
        };
        let again = poll_root(c, &s, &id, since, &mut added).await;
        let mut st = s.lock().unwrap();
        if let Some(root) = st.roots.get_mut(&id) {
            if again {
                root.last_poll = prev; // eine andere Verbindung darf es gleich versuchen
            }
            root.polling = false;
        }
    }
    if let (false, Some(a)) = (added.is_empty(), &c.access) {
        crate::authorizer::revoke(&mut a.authorizer.lock().unwrap(), &added);
    }
    added.len()
}

/// Liest einen Stream; `true`, wenn die Abfrage nicht zählt (Fehler, Root unbekannt).
/// 404 heißt „bietet `$revocations` nicht an“ und zählt.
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

/// Eintrag ins Audit-Log (9.3) mit der Peer-ID dieser Verbindung. Die IP-Adresse nur bei
/// Ereignissen der Verbindung (`conn`, `rejected`), nicht bei Aufrufen und Tokens.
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
