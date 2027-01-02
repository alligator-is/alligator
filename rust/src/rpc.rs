//! Calls (SPEC 6, Appendix E): kind 0 and streams with credits. The state of each call
//! comes from callstate.rs. NOTIFY has no state.

use crate::access::{Access, access_closed};
use crate::audit::AuditLog;
use crate::authorizer::{TokenBundle, token_ref};
use crate::callstate::{AppEvent, CallEvent, CallPhase, CallState, CallStep, step_call};
use crate::cbor::Value;
use crate::fast::{FastState, Own, on_credit, read_datagrams};
use crate::fast_queue::Rule;
use crate::frames::Frame;
use crate::hello::Hello;
use crate::identity::PeerId;
use crate::lanes::{LaneRef, Out, accept_lanes, create_lane, end_quic, own_lanes};
use crate::limits::{invite_key, invite_key_relayed};
use crate::manifest::METHOD_PING;
use crate::manifest::{KIND_CALL, ManifestCache, Method};
use crate::noise::{Transport, end_transport};
use crate::outbox::{
    DEFAULT_WRITE_TIMEOUT, Outbox, drop_outbox, new_outbox, queue_encoded, queue_failed,
    send_frame, write_loop,
};
use crate::quic::{QuicStreams, quic_datagram_opener, quic_remote};
use crate::reset::RunningStream;
use crate::revocations::RevocationStore;
use crate::rpc_inbound::read_loop;
use crate::transport::SecureConn;
use crate::waiting::WaitingCall;
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{Semaphore, watch};
use tokio::task::AbortHandle;

pub use crate::goaway::*;
pub use crate::lanes::QUIC_CALLS;
pub use crate::rpc_access::*;
pub use crate::rpc_outbound::*;
pub use crate::rpc_service::*;
pub use crate::stream::*;

/// Error codes (SPEC 6.4).
pub const CODE_BAD_REQUEST: u64 = 400;
/// No permission for the call.
pub const CODE_FORBIDDEN: u64 = 403;
/// Unknown method.
pub const CODE_NOT_FOUND: u64 = 404;
/// Too many open calls (SPEC 6.5) or another rate limit.
pub const CODE_TOO_MANY: u64 = 429;
/// Not run, the connection goes away (`$goaway`, PLANUNG VM11).
pub const CODE_GOING_AWAY: u64 = 421;
/// Canceled by the caller.
pub const CODE_CANCELED: u64 = 499;
/// Error in the handler; also what a receiver makes of codes that must not be sent.
pub const CODE_INTERNAL: u64 = 500;
/// Local only, never sent.
pub const CODE_CONNECTION_LOST: u64 = 502;
/// Target not reachable (relay, SPEC 12.3).
pub const CODE_UNREACHABLE: u64 = 503;
/// The handler ran longer than allowed, or waited that long for credits (SPEC 4, 6.4).
pub const CODE_TIMEOUT: u64 = 504;
/// No bytes for this long while calls are open: `$ping` (SPEC 4, PLANUNG LB2).
pub const DEFAULT_PING_AFTER: Duration = Duration::from_secs(30);
/// No answer to `$ping` for this long: the connection is lost.
pub const DEFAULT_PING_TIMEOUT: Duration = Duration::from_secs(30);
/// A dialed connection over which nothing has gone out by then sends an empty message.
pub const FIRST_MESSAGE_AFTER: Duration = Duration::from_secs(2);
/// Maximum duration of a handler for calls and NOTIFY, and of a blocked send (SPEC 4,
/// `limits.handlerTimeoutS`).
pub const DEFAULT_HANDLER_TIMEOUT: Duration = Duration::from_secs(300);
/// Local only, never sent (600–999, SPEC 6.4): an item or a result violates `item` or
/// `result` from `$describe` (9.3). The message names the place, e.g. `result.total: type`.
pub const CODE_SCHEMA: u64 = 600;
/// Error codes from 1000 on are free for applications (SPEC 6.4).
pub const FIRST_APP_ERROR_CODE: u64 = 1000;
/// Open incoming calls per connection (SPEC 6.5); above it `CALL` gets 429.
pub const DEFAULT_MAX_INBOUND: usize = 64;
/// Own open calls per connection (SPEC 6.5); further ones wait locally.
pub const DEFAULT_MAX_OUTBOUND: usize = 64;
/// A connection without open calls closes after this long (SPEC 9.2).
pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(300);
/// Byte budget per connection for ITEMs not yet picked up (SPEC 6.5, 9.2).
pub const DEFAULT_MAX_BUFFERED: usize = 8 << 20;

/// Hears of each peer whose handshake arrives at a listener, and whether over QUIC.
pub type HeardFn = Arc<dyn Fn(&PeerId, bool) + Send + Sync>;

/// Settings of the call layer for one connection; [`Default`] gives the recommendations.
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
    /// Cache for manifests of the other side, for several connections; a node has one for all (SPEC 7).
    /// `None`: each connection asks for the manifest itself.
    pub cache: Option<Arc<Mutex<ManifestCache>>>,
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
    /// Something waits to go out and the peer takes nothing for this long: the connection is lost
    /// (SPEC 6.5); default 30 s.
    pub write_timeout: Duration,
    /// Maximum duration of handlers for calls and NOTIFY, and of a blocked send in a
    /// stream (SPEC 4, PLANUNG LB3/LB4); `timeoutS` in `$describe` replaces it per method.
    /// `None` = no limit.
    pub handler_timeout: Option<Duration>,
    /// Answers `$invite` (ID 7, PLANUNG EL9–EL12); without it `$invite` is `ERROR 404`. Set
    /// by the node from node.json with `invite`.
    pub invite: Option<InviteHook>,
    /// Key of the brake for `$invite` (EL11): IPv4 address, IPv6 /64 or `relay:<peer-id
    /// hex>`; set by `serve_conn`. `None`: from the address of the other side or, for a connection
    /// set up through a relay, from that relay (PLANUNG IW10); the local transport has neither, so
    /// no `$invite` there.
    pub invite_from: Option<String>,
    /// Hears of each peer whose handshake arrives at a listener, before it counts as a connection
    /// (12.2: a helper that dials back).
    pub heard: Option<HeardFn>,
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
            cache: None,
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
            write_timeout: DEFAULT_WRITE_TIMEOUT,
            handler_timeout: Some(DEFAULT_HANDLER_TIMEOUT),
            invite: None,
            invite_from: None,
            heard: None,
        }
    }
}

/// What belongs to a call: the state from callstate.rs and what the application still
/// has to pick up.
pub(crate) struct EntryData {
    pub(crate) st: CallState,
    /// received ITEMs; at most as many as credits have been granted
    pub(crate) items: VecDeque<Value>,
    /// about each ITEM in `items`
    pub(crate) about: VecDeque<ItemInfo>,
    /// bytes that still count in the connection's budget
    pub(crate) held: usize,
    /// caller: result or error for the application
    pub(crate) result: Option<Result<Value, CallError>>,
    /// callee: input ended with DONE
    pub(crate) in_done: bool,
    /// callee: task of the handler
    pub(crate) task: Option<AbortHandle>,
    /// Schemas of the output (`item`, `result`; 7.2, 9.3): the callee checks what it
    /// sends, the caller with `validate` what it receives.
    pub(crate) item_schema: Option<Value>,
    pub(crate) result_schema: Option<Value>,
    /// first violation of `item_schema`/`result_schema`; the call ends with it
    pub(crate) out_fault: Option<CallError>,
    /// caller: takes a slot under `max_outbound`, see `free_slot`
    pub(crate) slot: bool,
    /// caller: canceled, and counted in `aborting`
    pub(crate) canceled: bool,
    /// callee: longest wait for credits when sending (PLANUNG LB4); `None` = no limit
    pub(crate) send_timeout: Option<Duration>,
    /// Holds the connection open without being a sign of life: no `$ping` for it
    /// (`node.conn.hold`, PLANUNG VM10).
    pub(crate) quiet: bool,
    /// callee: a call of the application, counted as `open` in `node.load.*` (12.5, PLANUNG BA7)
    pub(crate) load: bool,
    /// the own fast items that wait, without datagrams (5.7)
    pub(crate) own: Own,
    /// counter of the last datagram with an item for this call
    pub(crate) last_datagram: Option<u64>,
    /// the other side may send as many items ahead as `queue` says (`widen`)
    pub(crate) widened: bool,
}

/// A call on one side. Always lock `State` first, then `data`.
pub(crate) struct Entry {
    pub(crate) id: u64,
    pub(crate) callee: bool,
    /// the way of its frames
    pub(crate) lane: LaneRef,
    pub(crate) method: u64,
    /// callee: an own method for fast data (5.7)
    pub(crate) fast: bool,
    /// callee: how its fast items may wait and arrive
    pub(crate) rule: Rule,
    /// callee: schema of the items of the input stream (`input`, 7.2)
    pub(crate) input: Option<Value>,
    pub(crate) data: Mutex<EntryData>,
    /// counts every change; a waiter subscribes before checking
    pub(crate) changed: watch::Sender<u64>,
}

pub(crate) type EntryRef = Arc<Entry>;

pub(crate) struct State {
    pub(crate) out: HashMap<u64, EntryRef>,
    pub(crate) inbound: HashMap<u64, EntryRef>,
    /// IDs of incoming calls that are being checked. They count as open: over QUIC other calls are
    /// read at the same time.
    pub(crate) starting: Vec<u64>,
    /// running handlers for NOTIFY; they count like open calls (SPEC 6.5). `None`: it is just starting
    pub(crate) notes: HashMap<u64, Option<AbortHandle>>,
    pub(crate) next_note: u64,
    pub(crate) closed: bool,
    /// being drained (SPEC 5.2) or going away: no new own calls
    pub(crate) draining: bool,
    /// own `$goaway` sent: later CALLs get 421 (VM11)
    pub(crate) goaway_sent: bool,
    /// reason of the own `$goaway`, once sent
    pub(crate) goaway_sent_reason: Option<u64>,
    /// reason of the other side's `$goaway`, once received: no new own calls here
    pub(crate) goaway_recv: Option<u64>,
    /// a watch closes the connection once nothing is open
    pub(crate) watching: bool,
    /// frames of finished steps that are not queued yet; the connection stays open for them
    pub(crate) unsent: usize,
    /// the CALLs sent and received over QUIC, without `$ping`
    pub(crate) called: u64,
    pub(crate) arrived: u64,
    /// how many the other side says it has sent (`$goaway`)
    pub(crate) announced: u64,
    /// the connection ends as soon as the last answer is here
    pub(crate) ending_soon: bool,
    /// something has gone out on the first lane
    pub(crate) greeted: bool,
    pub(crate) last: Instant,
    /// last received message (for `$ping`, PLANUNG LB2)
    pub(crate) last_recv: Instant,
    /// the other side has answered a call of this side: it lets this side in (8.10)
    pub(crate) answered: bool,
    /// own calls canceled and not answered yet; see `free_slot`
    aborting: usize,
    /// a `$ping` is under way
    pinging: bool,
    /// the read loop waits (6.5), and until when it last did: what the peer sent meanwhile was not
    /// read, so no `$ping` counts against it
    pub(crate) paused: bool,
    pub(crate) last_pause: Option<Instant>,
    reader: Option<AbortHandle>,
    /// closed mode: peer admitted (8.10)
    pub(crate) admitted: bool,
    /// CALLs get 403 (8.10): own outgoing connection after the deadline without admission, or the
    /// peer lost its last token
    pub(crate) refused: bool,
    /// was admitted and has lost its last token since (8.10)
    pub(crate) lapsed: bool,
    /// CALLs held back before admission or during `hello_load`, with what arrived for them
    pub(crate) pending: Vec<WaitingCall>,
    /// tokens from the HELLO are still being loaded (8.7); CALLs wait, at most until the deadline
    pub(crate) hello_load: bool,
    /// end of the admission deadline (8.10)
    pub(crate) admit_deadline: Option<Instant>,
    /// What runs and may still admit the peer: loading the tokens of its HELLO, `$present`, `$invite`.
    pub(crate) admitting: u32,
    /// running `$invite` calls; meanwhile the deadline rests with what was left, at most
    /// until the second instant (EL12)
    /// calls during which the admission deadline rests ($invite, guests of a relay; EL12, RF2)
    pub(crate) rest_calls: u32,
    pub(crate) resting: Option<(Duration, Instant)>,
}

/// State of one connection of the call layer; used through [`RpcConn`].
pub struct RpcInner {
    pub peer: Option<PeerId>,
    /// runs over a relay (12.3, PLANUNG VM6b)
    pub(crate) relayed: std::sync::atomic::AtomicBool,
    pub(crate) old_key: bool,
    /// runs over WebSocket (3.1)
    pub(crate) web_socket: bool,
    /// called once when one side says `$goaway` (connection manager)
    pub(crate) on_going_away: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    /// true once one side has said `$goaway` (e.g. a hold ends then, PLANUNG VM10)
    pub(crate) away: watch::Sender<bool>,
    pub initiator: bool,
    /// At the accepting side: the features it has named in its own HELLO.
    pub(crate) named: u64,
    /// The own token-refs in its own HELLO.
    pub(crate) told: Vec<Vec<u8>>,
    /// when it was set up (for 5.2)
    pub(crate) opened: Instant,
    /// the running calls of `node.relay.accept`, at a node that holds a reservation there (RL4)
    pub(crate) accepting: AtomicUsize,
    /// tokens of the peer that did not count, for `MAX_REJECTED_TOKENS`
    pub(crate) rejected: std::sync::atomic::AtomicUsize,
    pub remote_hello: Option<Hello>,
    pub level: u8,
    pub(crate) service: Arc<Service>,
    pub(crate) max_inbound: usize,
    pub(crate) slots: Arc<Semaphore>,
    pub(crate) cache: Option<Arc<Mutex<ManifestCache>>>,
    /// Manifest of the other side, once it is known, and whether it came from `cache`: then the other
    /// side has let this side in before, over another connection.
    pub(crate) manifest: OnceLock<(Arc<Vec<Method>>, bool)>,
    pub(crate) on_handler_error: Option<HandlerErrorHook>,
    pub(crate) check_output: bool,
    /// `$describe` of the other side, fetched once (the service does not change while
    /// connected)
    pub(crate) described: Mutex<Option<Value>>,
    /// Frames of the connection, over QUIC only NOTIFYs.
    pub(crate) lane: LaneRef,
    /// Over QUIC every call has a stream of its own (SPEC 5.6).
    pub(crate) streams: Option<Arc<QuicStreams>>,
    /// what waits to go out (SPEC 5, 6.5)
    pub(crate) outbox: Outbox,
    pub(crate) transport: Mutex<Transport>,
    pub(crate) sent_messages: AtomicU64,
    pub(crate) sent_frames: AtomicU64,
    /// bytes of ITEMs not picked up, and the budget (SPEC 6.5)
    pub(crate) buffered: AtomicUsize,
    pub(crate) max_buffered: usize,
    /// how many canceled own calls take no slot
    max_aborting: usize,
    /// wakes whoever reads when one of the budgets frees up
    pub(crate) buf_free: tokio::sync::Notify,
    pub(crate) state: Mutex<State>,
    pub(crate) fast: Mutex<FastState>,
    pub(crate) live: watch::Sender<bool>,
    pub(crate) done: watch::Sender<bool>,
    /// Graceful close asked: the write task sends what is queued, then ends the write side.
    pub(crate) closing: watch::Sender<bool>,
    /// true once the tokens from the remote HELLO are loaded or failed (8.7)
    pub(crate) hello_tokens: watch::Sender<bool>,
    pub(crate) access: Option<Arc<Access>>,
    pub(crate) revocations: Option<Arc<Mutex<RevocationStore>>>,
    pub(crate) audit: Option<Arc<Mutex<AuditLog>>>,
    /// address of the other side (for the audit log and admin.peers)
    pub(crate) remote_addr: Option<std::net::SocketAddr>,
    /// own address over TCP, WebSocket included
    pub(crate) local_addr: Option<std::net::SocketAddr>,
    /// own tokens by token-ref
    pub(crate) own: Mutex<HashMap<Vec<u8>, TokenBundle>>,
    /// refs of the own tokens presented here with `$present`: the peer may fetch them (8.7)
    pub(crate) shown: Mutex<HashSet<Vec<u8>>>,
    pub(crate) lookup: Option<Arc<crate::lookup::Lookup>>,
    pub(crate) invite: Option<InviteHook>,
    pub(crate) invite_from: Option<String>,
    /// wakes the admission deadline when it rests or runs on (EL12)
    pub(crate) admit_wake: tokio::sync::Notify,
    pub(crate) ping_timeout: Duration,
    pub(crate) handler_timeout: Option<Duration>,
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
    let local_addr = conn.local_addr;
    let relayed = conn.relayed;
    let web_socket = crate::message::is_message_stream(&conn.stream);
    let invite_from = cfg.invite_from.clone().or_else(|| match relayed {
        true => Some(invite_key_relayed(conn.relay.as_ref())),
        false => invite_key(remote_addr),
    });
    let own = own_tokens(&cfg, conn.remote_peer_id.as_ref())
        .into_iter()
        .map(|b| (token_ref(&b.token), b))
        .collect();
    let (read, write) = tokio::io::split(RunningStream(conn.stream));
    let streams = conn.streams;
    let (max_outbound, max_aborting) = match streams {
        Some(_) => {
            let own = cfg.max_outbound.min(QUIC_CALLS);
            (own, QUIC_CALLS - own) // streams are left for others (5.6)
        }
        None => (cfg.max_outbound, MAX_ABORTING),
    };
    // whoever comes with a replaced network key needs a token also in open mode (2.6)
    let open = |a: &Arc<Access>| a.open && !conn.old_key;
    let admitted = cfg.access.as_ref().is_none_or(open);
    let c = Arc::new(RpcInner {
        peer: conn.remote_peer_id,
        relayed: std::sync::atomic::AtomicBool::new(relayed),
        old_key: conn.old_key,
        web_socket,
        on_going_away: Mutex::new(None),
        away: watch::Sender::new(false),
        initiator: conn.initiator,
        named: conn.named,
        told: conn.told,
        opened: Instant::now(),
        rejected: Default::default(),
        remote_hello: conn.remote_hello,
        level: conn.level,
        service: service.unwrap_or_else(|| create_service(vec![]).expect("empty service")),
        max_inbound: cfg.max_inbound.max(1),
        slots: Arc::new(Semaphore::new(max_outbound.max(1))),
        cache: cfg.cache,
        manifest: OnceLock::new(),
        on_handler_error: cfg.on_handler_error,
        check_output: cfg.check_output,
        described: Mutex::new(None),
        lane: create_lane(None),
        streams,
        outbox: new_outbox(cfg.write_timeout),
        transport: Mutex::new(conn.transport),
        accepting: AtomicUsize::new(0),
        sent_messages: AtomicU64::new(0),
        sent_frames: AtomicU64::new(0),
        buffered: AtomicUsize::new(0),
        max_buffered: cfg.max_buffered_bytes,
        max_aborting,
        buf_free: tokio::sync::Notify::new(),
        state: Mutex::new(State {
            out: HashMap::new(),
            inbound: HashMap::new(),
            notes: HashMap::new(),
            next_note: 0,
            closed: false,
            draining: false,
            goaway_sent: false,
            goaway_sent_reason: None,
            goaway_recv: None,
            watching: false,
            unsent: 0,
            called: 0,
            arrived: 0,
            starting: Vec::new(),
            announced: 0,
            ending_soon: false,
            greeted: false,
            last: Instant::now(),
            last_recv: Instant::now(),
            answered: false,
            aborting: 0,
            pinging: false,
            paused: false,
            last_pause: None,
            reader: None,
            admitted,
            refused: false,
            lapsed: false,
            pending: Vec::new(),
            hello_load: false,
            admit_deadline: None,
            admitting: 0,
            rest_calls: 0,
            resting: None,
        }),
        fast: Mutex::default(),
        live: watch::Sender::new(conn.live),
        done: watch::Sender::new(false),
        closing: watch::Sender::new(false),
        hello_tokens: watch::Sender::new(cfg.access.is_none()),
        access: cfg.access,
        revocations: cfg.revocations,
        audit: cfg.audit,
        remote_addr,
        local_addr,
        own: Mutex::new(own),
        shown: Mutex::default(),
        lookup: cfg.lookup,
        invite: cfg.invite,
        invite_from,
        admit_wake: tokio::sync::Notify::new(),
        ping_timeout: cfg.ping_timeout,
        handler_timeout: cfg.handler_timeout,
    });
    if let (Some(l), Some(p)) = (&c.lookup, &c.peer) {
        crate::lookup::lookup_conn_opened(l, p, Arc::downgrade(&c));
    }
    if admitted {
        audit_open(&c); // open mode and the local transport admit at once
    }
    // before anything is read: otherwise the first call can overtake the note that the tokens of the
    // peer still have to come, and counts as one of a guest (PLANUNG CI35)
    start_access(&c);
    start_revocation_poll(&c);
    let reader = tokio::spawn(read_loop(c.clone(), read, conn.first));
    let writer = tokio::spawn(write_loop(c.clone(), c.lane.clone(), Out::Conn(write)));
    if let Some(s) = &c.streams {
        tokio::spawn(end_quic(c.clone(), s.clone(), writer));
        tokio::spawn(accept_lanes(c.clone(), s.clone()));
        if let Some(opener) = quic_datagram_opener(s) {
            tokio::spawn(read_datagrams(c.clone(), s.datagrams.clone(), opener));
        }
    }
    {
        let mut st = c.state.lock().unwrap();
        match st.closed {
            true => reader.abort(), // closed meanwhile, e.g. with nobody to admit
            false => st.reader = Some(reader.abort_handle()),
        }
    }
    if let Some(t) = cfg.idle_timeout {
        tokio::spawn(idle_loop(c.clone(), t));
    }
    if let Some(t) = cfg.ping_after {
        tokio::spawn(ping_loop(c.clone(), t));
    }
    if c.initiator {
        tokio::spawn(first_message(c.clone()));
    }
    c
}

/// The other side counts a connection only from the first message on and closes it if none comes
/// (SPEC 4, PLANUNG HS1). A pool sends one at once over the connection it keeps; this is for
/// everybody else.
async fn first_message(c: RpcConn) {
    tokio::select! {
        () = tokio::time::sleep(FIRST_MESSAGE_AFTER) => {}
        () = rpc_done(&c) => return,
    }
    if sent_stats(&c).0 == 0 {
        send_frame(&c, &c.lane, &Frame::Pad(Vec::new()));
    }
}

/// May this side send its own calls yet: it is the initiator, or the first message of the
/// initiator has arrived (B7)?
pub(crate) fn rpc_live(c: &RpcConn) -> bool {
    *c.live.borrow()
}

/// Waits until the connection has ended.
pub async fn rpc_done(c: &RpcConn) {
    let mut rx = c.done.subscribe();
    let _ = rx.wait_for(|d| *d).await;
}

/// Address of the other side, if known; over QUIC it can change (12.1), and the new one counts once it is proven.
pub fn remote_addr(c: &RpcConn) -> Option<std::net::SocketAddr> {
    let now = c
        .streams
        .as_ref()
        .and_then(|s| quic_remote(s, c.remote_addr));
    now.or(c.remote_addr)
}

/// Has the connection ended? True after [`close_rpc`], which also runs when the
/// connection is lost or the other side closes it.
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
            h.inspect(AbortHandle::abort);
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
    c.done.send_replace(true); // also ends the write tasks
    end_transport(&mut c.transport.lock().unwrap());
    drop_outbox(c);
    c.buf_free.notify_waiters();
}

/// Applies an event to a call, passes the notification on to the application and
/// sends the frames of the step. `message`: text of a received ERROR, or of the one
/// sent on `Fail`.
pub(crate) fn step_entry(
    c: &RpcConn,
    e: &EntryRef,
    ev: CallEvent,
    message: Option<String>,
) -> CallStep {
    let fail = matches!(ev, CallEvent::Fail(_));
    let r = step_locked(c, &mut c.state.lock().unwrap(), e, ev, &message);
    step_done(c, e, &r, if fail { message } else { None });
    r
}

/// `step_entry` for an event that sends one frame, with the bytes of this frame.
pub(crate) fn step_encoded(c: &RpcConn, e: &EntryRef, ev: CallEvent, b: Vec<u8>) -> CallStep {
    let (mut r, sent) = {
        let mut st = c.state.lock().unwrap();
        let r = step_locked(c, &mut st, e, ev, &None);
        let sent = match r.send.as_slice() {
            [f] if !st.closed => {
                st.unsent -= 1;
                Some(queue_encoded(c, &mut st, &e.lane, f, b))
            }
            _ => None,
        };
        (r, sent)
    };
    if sent.is_some() {
        r.send.clear();
    }
    if sent == Some(false) {
        queue_failed(c);
    }
    step_done(c, e, &r, None);
    r
}

/// This many canceled own calls without an answer take no slot; every further one keeps its own
/// (SPEC 6.5). Over QUIC only as many as leave streams for others (5.6).
pub const MAX_ABORTING: usize = 1024;
/// Over QUIC a canceled own call gives its slot back after this time at the latest.
pub const CANCELED_SLOT_AFTER: Duration = Duration::from_secs(10);

/// Frees the slot of an own call under `max_outbound` once it is over, or already when this side
/// cancels it: the callee answers in the order it reads, so before the next CALL (6.2), and one that
/// never does must not take all slots. Over QUIC the next CALL may overtake the ERROR on another
/// stream, so there the answer frees it, or [`CANCELED_SLOT_AFTER`].
fn free_slot(c: &RpcConn, st: &mut State, e: &EntryRef, d: &mut EntryData, was: CallPhase) {
    let free = match d.st.phase {
        now if now == was => false,
        CallPhase::Aborting if own_lanes(c) => {
            free_later(c, e);
            false
        }
        CallPhase::Aborting => canceled(c, st, d),
        CallPhase::Closed if d.canceled => {
            st.aborting -= 1;
            st.aborting >= c.max_aborting
        }
        now => now == CallPhase::Closed,
    };
    if free {
        c.slots.add_permits(1);
    }
}

/// A canceled call needs no slot anymore, unless there are too many of them.
fn canceled(c: &RpcConn, st: &mut State, d: &mut EntryData) -> bool {
    d.canceled = true;
    st.aborting += 1;
    st.aborting <= c.max_aborting
}

fn free_later(c: &RpcConn, e: &EntryRef) {
    let (c, e) = (c.clone(), e.clone());
    let wait = async move {
        tokio::select! {
            () = tokio::time::sleep(CANCELED_SLOT_AFTER) => {}
            () = rpc_done(&c) => return,
        }
        let mut st = c.state.lock().unwrap();
        let mut d = e.data.lock().unwrap();
        if d.st.phase == CallPhase::Aborting && canceled(&c, &mut st, &mut d) {
            c.slots.add_permits(1);
        }
    };
    if let Ok(rt) = tokio::runtime::Handle::try_current() {
        rt.spawn(wait);
    }
}

/// First half of `step_entry`, with the state of the connection locked; `step_done` follows
/// after unlocking.
pub(crate) fn step_locked(
    c: &RpcConn,
    st: &mut State,
    e: &EntryRef,
    ev: CallEvent,
    message: &Option<String>,
) -> CallStep {
    let fail = matches!(ev, CallEvent::Fail(_));
    let mut d = e.data.lock().unwrap();
    if let CallEvent::RecvCredit(n) = ev {
        on_credit(c, e, &mut d, n);
    }
    let (next, r) = step_call(d.st.clone(), ev);
    let was = d.st.phase;
    d.st = next;
    if !e.callee && d.slot {
        free_slot(c, st, e, &mut d, was);
    }
    match &r.app {
        Some(AppEvent::Item(v)) => add_item(c, &mut d, v.clone(), 0),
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
        let mut fast = c.fast.lock().unwrap();
        let n = e.lane.number;
        if fast.calls.get(&n).is_some_and(|x| Arc::ptr_eq(x, e)) {
            fast.calls.remove(&n);
        }
    }
    st.unsent += r.send.len();
    r
}

/// The estimated size of a received item, and its rank (`make_room`): which are the newest.
pub(crate) struct ItemInfo {
    pub(crate) size: usize,
    pub(crate) rank: u64,
}

/// Keeps a received item for the application.
pub(crate) fn add_item(c: &RpcConn, d: &mut EntryData, v: Value, rank: u64) {
    let n = value_size(&v);
    d.items.push_back(v);
    d.about.push_back(ItemInfo { size: n, rank });
    d.held += n;
    c.buffered.fetch_add(n, Ordering::SeqCst);
}

/// Something has come from the other side.
pub(crate) fn mark_received(c: &RpcConn) {
    let mut st = c.state.lock().unwrap();
    st.last = Instant::now();
    st.last_recv = st.last;
}

/// Sends the frames of a step and wakes who waits for the call; `message`: text of a sent ERROR.
pub(crate) fn step_done(c: &RpcConn, e: &EntryRef, r: &CallStep, message: Option<String>) {
    for f in &r.send {
        match (f, &message) {
            (Frame::Error { id, code, .. }, Some(m)) => send_frame(
                c,
                &e.lane,
                &Frame::Error {
                    id: *id,
                    code: *code,
                    message: Some(m.clone()),
                },
            ),
            _ => send_frame(c, &e.lane, f),
        }
    }
    if !r.send.is_empty() {
        c.state.lock().unwrap().unsent -= r.send.len();
    }
    if r.local.is_none() {
        e.changed.send_modify(|v| *v += 1);
    }
}

/// How many Noise messages and frames were sent.
pub fn sent_stats(c: &RpcConn) -> (u64, u64) {
    (
        c.sent_messages.load(Ordering::Relaxed),
        c.sent_frames.load(Ordering::Relaxed),
    )
}

/// Does the ID belong to the own calls? Initiator odd, responder even (SPEC 6.1).
pub(crate) fn own_id(c: &RpcConn, id: u64) -> bool {
    (id % 2 == 1) == c.initiator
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
            let due =
                !st.pinging && !st.paused && ping_wanted(&st) && st.last_recv.elapsed() >= after;
            if due {
                st.pinging = true;
            }
            due
        };
        if due {
            let c2 = c.clone();
            tokio::spawn(async move {
                let start = Instant::now();
                if ping(&c2, c2.ping_timeout).await || paused_since(&c2, start) {
                    c2.state.lock().unwrap().pinging = false;
                } else {
                    close_rpc(&c2); // lost: open calls end with 502
                }
            });
        }
    }
}

/// This side has not read all the time since `start` (6.5): an answer may be waiting.
pub(crate) fn paused_since(c: &RpcConn, start: Instant) -> bool {
    let st = c.state.lock().unwrap();
    !st.closed && (st.paused || st.last_pause.is_some_and(|t| t >= start))
}

/// Calls are open that want a sign of life; a hold does not (PLANUNG VM10: 0 bytes while
/// idle).
fn ping_wanted(st: &State) -> bool {
    st.inbound
        .values()
        .chain(st.out.values())
        .any(|e| !e.data.lock().unwrap().quiet)
}

/// `$ping` without a slot under `max_outbound` (64 quiet streams must not hold it up);
/// any answer counts, also an ERROR. false: no answer in time.
pub(crate) async fn ping(c: &RpcConn, timeout: Duration) -> bool {
    let t = tokio::time::Instant::now() + timeout;
    let e = match tokio::time::timeout_at(
        t,
        open_call_with(c, METHOD_PING, KIND_CALL, vec![], false, false),
    )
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
