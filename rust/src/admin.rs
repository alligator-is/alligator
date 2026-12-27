//! Admin API, read-only part (SPEC 11.1, PLANUNG 3b.1): `admin.status`, `admin.peers` and
//! `admin.log`. Ordinary application methods; who may call them is decided by the
//! authorizer (e.g. `right_prefix("admin.")`).
//!
//! ```text
//! let admin = create_admin(peer_id, Profile::Classic, 1, Some(audit));
//! let svc = create_service([methods, admin_methods(&admin, ADMIN_IDS)].concat())?;
//! NodeConfig { on_conn: Some(Arc::new(move |c| track_conn(&a, &c, "in"))), … }
//! ```

use crate::audit::{
    AuditEntry, AuditLog, AuditWatch, audit_entry_value, canonical_ip, now_ms, read_audit_day,
    unwatch_audit, watch_audit,
};
use crate::cbor::Value;
use crate::identity::{PeerId, Profile};
use crate::manifest::KIND_OUTPUT;
use crate::quic_node::transport_of;
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_TOO_MANY, Call, CallError, Input, Output, RpcConn, ServiceMethod,
    call_error, handler, open_calls, output_send, remote_addr, rpc_done, stream_handler,
};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use tokio::sync::Notify;

/// Protocol version reported as `version` in admin.status.
pub const ADMIN_VERSION: &str = "alligator/2";
/// At most this many items a live stream may lag behind, otherwise it ends with 429.
pub const ADMIN_LIVE_BACKLOG: usize = 1024;

/// IDs of the three read-only methods.
#[derive(Clone, Copy, Debug)]
pub struct AdminIds {
    pub status: u64,
    pub peers: u64,
    pub log: u64,
}

/// IDs when the caller picks no others (as in TS and Go).
pub const ADMIN_IDS: AdminIds = AdminIds {
    status: 40,
    peers: 41,
    log: 42,
};

/// One connection in admin.peers.
#[derive(Clone)]
pub struct PeerRecord {
    pub id: u64,
    pub conn: RpcConn,
    pub peer: Vec<u8>,
    pub address: String,
    pub since: i64,
    pub direction: &'static str,
    /// the peer is in `connect.keep` (PLANUNG VM18)
    pub keep: bool,
}

type Watcher = Box<dyn Fn(&PeerRecord, Option<i64>) + Send>;

/// What changes: connections and live streams of admin.peers.
pub struct AdminConns {
    pub conns: Vec<PeerRecord>,
    watchers: Vec<(u64, Watcher)>,
    next_id: u64,
}

/// What the admin API knows about the node.
pub struct AdminState {
    pub peer_id: PeerId,
    pub profile: Profile,
    pub level: u8,
    pub started: i64,
    pub audit: Option<Arc<Mutex<AuditLog>>>,
    pub conns: Mutex<AdminConns>,
    /// Reachability (12.2, PLANUNG E5): state and the addresses of the own record.
    pub reach: Mutex<(&'static str, Vec<Vec<u8>>)>,
    /// The bound TCP addresses without 0.0.0.0 and ::, for invitations (PLANUNG BA8).
    pub listen: Mutex<Vec<Vec<u8>>>,
    /// Relays from `"relay": {"use"}` (PLANUNG U8): address in text form and whether the
    /// reservation holds.
    pub relays: Mutex<Vec<(String, bool)>>,
    /// Groups of the own tokens, valid against the own roots (PLANUNG 4e.6); in admin.status.
    pub groups: Mutex<Option<GroupsFn>>,
    /// Own tokens that end soon or have ended (PLANUNG SA2); in admin.status.
    pub(crate) held: OnceLock<Arc<crate::held_watch::HeldWatch>>,
    /// Is the peer in `connect.keep` (PLANUNG VM18, `keep` in admin.peers)?
    pub kept: Mutex<Option<KeptFn>>,
    /// The kept peers and their state, only with `connect.keep` (VM18, in admin.status).
    pub keep: Mutex<Option<KeepFn>>,
    /// The own DHT, only with `"dht"` on, set once it runs (PLANUNG DH19).
    pub dht: OnceLock<Arc<crate::dht_switch::NodeDht>>,
    /// The `appKey` that applies is short enough to guess (`is_weak_app_key`), in admin.status next
    /// to the DHT (PLANUNG AK8).
    pub weak_key: OnceLock<crate::mainline_node::WeakKey>,
    /// The Mainline DHT, only with `"mainline"` on, set once it runs (DH24).
    pub mainline: OnceLock<Arc<crate::mainline_node::NodeMainline>>,
    /// The connection manager of a running node, for `admin.privacy.*`.
    pub(crate) manager: OnceLock<Weak<crate::connmgr::Manager>>,
}

/// Returns the groups of the own tokens (for admin.status).
pub type GroupsFn = Arc<dyn Fn() -> Vec<String> + Send + Sync>;
/// Tells whether a peer is kept (for admin.peers).
pub type KeptFn = Arc<dyn Fn(&PeerId) -> bool + Send + Sync>;
/// Returns the kept peers and their state (for admin.status).
pub type KeepFn = Arc<dyn Fn() -> Vec<crate::connmgr_keep::KeptStatus> + Send + Sync>;

/// Creates the admin state for the node with its peer ID, profile, metadata level
/// (5.3) and optional audit log; uptime counts from now. Reachability starts as
/// `unknown`, without connections, relays or groups.
pub fn create_admin(
    peer_id: PeerId,
    profile: Profile,
    level: u8,
    audit: Option<Arc<Mutex<AuditLog>>>,
) -> Arc<AdminState> {
    Arc::new(AdminState {
        peer_id,
        profile,
        level,
        started: now_ms(),
        audit,
        conns: Mutex::new(AdminConns {
            conns: Vec::new(),
            watchers: Vec::new(),
            next_id: 0,
        }),
        reach: Mutex::new(("unknown", Vec::new())),
        listen: Mutex::new(Vec::new()),
        relays: Mutex::new(Vec::new()),
        groups: Mutex::new(None),
        held: OnceLock::new(),
        kept: Mutex::new(None),
        keep: Mutex::new(None),
        dht: OnceLock::new(),
        weak_key: OnceLock::new(),
        mainline: OnceLock::new(),
        manager: OnceLock::new(),
    })
}

/// Addresses in text form for an answer of the admin API.
pub(crate) fn addr_texts(addrs: &[Vec<u8>]) -> Value {
    let texts = addrs
        .iter()
        .filter_map(|a| crate::multiaddr::multiaddr_text(a).ok());
    Value::Array(texts.map(Value::Text).collect())
}

/// `ip:port` (IPv6 in brackets), IP in the form from 9.3; port 0 (unknown behind a WebSocket
/// proxy, SPEC 3.1) gives only the IP, as in Go and TS.
pub fn address_text(a: &SocketAddr) -> String {
    let ip = canonical_ip(&a.ip().to_string()).unwrap_or_else(|| a.ip().to_string());
    if a.port() == 0 {
        ip
    } else if ip.contains(':') {
        format!("[{ip}]:{}", a.port())
    } else {
        format!("{ip}:{}", a.port())
    }
}

/// Adds an established connection to admin.peers; it drops out when closed.
pub fn track_conn(s: &Arc<AdminState>, c: &RpcConn, direction: &'static str) {
    track_conn_as(s, c, direction, None);
}

/// `track_conn` with a fixed address text, e.g. `relay` for a relayed connection (U5).
pub fn track_conn_as(
    s: &Arc<AdminState>,
    c: &RpcConn,
    direction: &'static str,
    address: Option<&str>,
) {
    let Some(peer) = c.peer.clone() else {
        return;
    };
    let kept = s.kept.lock().unwrap().clone();
    let keep = kept.is_some_and(|f| f(&peer));
    let id = {
        let mut g = s.conns.lock().unwrap();
        let id = g.next_id;
        g.next_id += 1;
        let r = PeerRecord {
            id,
            conn: c.clone(),
            peer: peer.0,
            // Local transport (named pipe, Unix socket) has no IP address
            address: match address {
                Some(a) => a.into(),
                None if crate::rpc::rpc_relayed(c) => "relay".into(),
                None => remote_addr(c).map_or_else(|| "local".into(), |a| address_text(&a)),
            },
            since: now_ms(),
            direction,
            keep,
        };
        for (_, f) in &g.watchers {
            f(&r, None);
        }
        g.conns.push(r);
        id
    };
    let s = s.clone();
    let c = c.clone();
    tokio::spawn(async move {
        rpc_done(&c).await;
        let mut g = s.conns.lock().unwrap();
        if let Some(i) = g.conns.iter().position(|r| r.id == id) {
            let r = g.conns.remove(i);
            let end = now_ms();
            for (_, f) in &g.watchers {
                f(&r, Some(end));
            }
        }
    });
}

/// Number of live streams of admin.peers (for tests).
pub fn admin_watchers(s: &AdminState) -> usize {
    s.conns.lock().unwrap().watchers.len()
}

fn text(k: &str) -> Value {
    Value::Text(k.into())
}

/// Result of admin.status.
pub fn admin_status(s: &AdminState) -> Value {
    let n = s.conns.lock().unwrap().conns.len();
    let reach = s.reach.lock().unwrap().clone();
    let relays = s.relays.lock().unwrap().clone();
    let groups = s.groups.lock().unwrap().clone().map(|f| f());
    let keep = s.keep.lock().unwrap().clone().map(|f| f());
    let profile = match s.profile {
        Profile::Classic => "classic",
        Profile::Pq => "pq",
    };
    Value::Map(
        vec![
            (text("version"), text(ADMIN_VERSION)),
            (text("profile"), text(profile)),
            (text("metadata-level"), Value::Int(s.level as i128)),
            (text("peer-id"), Value::Bytes(s.peer_id.0.clone())),
            (
                text("uptime-s"),
                Value::Int(((now_ms() - s.started) / 1000) as i128),
            ),
            (text("connections"), Value::Int(n as i128)),
            (text("reach"), text(reach.0)),
            (text("addresses"), addr_texts(&reach.1)),
        ]
        .into_iter()
        .chain((!relays.is_empty()).then(|| {
            (
                text("relays"),
                Value::Array(
                    relays
                        .into_iter()
                        .map(|(a, r)| {
                            Value::Map(vec![
                                (text("address"), Value::Text(a)),
                                (text("reserved"), Value::Bool(r)),
                            ])
                        })
                        .collect(),
                ),
            )
        }))
        .chain(groups.map(|g| {
            (
                text("groups"),
                Value::Array(g.into_iter().map(Value::Text).collect()),
            )
        }))
        .chain(s.held.get().map(|w| {
            let ends = crate::held_watch::ending_tokens(w);
            (
                text("tokens-end"),
                crate::held_watch::token_end_values(ends),
            )
        }))
        .chain(keep.map(|k| {
            (
                text("keep"),
                Value::Array(k.iter().map(kept_value).collect()),
            )
        }))
        .chain((s.dht.get()).map(|d| {
            let weak = s.weak_key.get().is_some_and(|weak| weak());
            let r = crate::dht_switch::active_dht(d);
            (text("dht"), dht_value(&r, weak))
        }))
        .chain((s.mainline.get()).map(|m| (text("mainline"), mainline_value(m))))
        .collect(),
    )
}

/// The own DHT in admin.status (DH19).
fn dht_value(r: &crate::dht_run::DhtRun, weak_key: bool) -> Value {
    let d = crate::dht_run::dht_run_status(r);
    let int = |n: usize| Value::Int(n as i128);
    let verified = d.service.verified.map_or(Value::Null, int);
    let mode = if d.service.server { "server" } else { "client" };
    Value::Map(vec![
        (text("mode"), text(mode)),
        (text("state"), text(d.state)),
        (text("contacts"), int(d.service.contacts)),
        (text("stored"), int(d.service.stored)),
        (text("published"), int(d.published)),
        (text("inbound"), int(d.service.inbound)),
        (text("verified"), verified),
        (text("weak-key"), Value::Bool(weak_key)),
    ])
}

/// The Mainline DHT in admin.status (DH24).
fn mainline_value(m: &crate::mainline_node::NodeMainline) -> Value {
    let x = crate::mainline_node::mainline_status(m);
    let int = |n: usize| Value::Int(n as i128);
    Value::Map(vec![
        (text("state"), text(x.run.state)),
        (text("contacts"), int(x.run.contacts)),
        (text("published"), int(x.run.published)),
        (text("weak-key"), Value::Bool(x.weak_key)),
        (text("too-large"), Value::Bool(x.run.too_large)),
    ])
}

/// A kept peer in admin.status (VM18): peer ID in text form, state, `retryInS` while waiting.
fn kept_value(k: &crate::connmgr_keep::KeptStatus) -> Value {
    let mut m = vec![
        (
            text("peer"),
            Value::Text(crate::identity::peer_id_text(&k.peer)),
        ),
        (text("state"), text(k.state)),
    ];
    if let Some(s) = k.retry_in_s {
        m.push((text("retryInS"), Value::Int(s as i128)));
    }
    Value::Map(m)
}

/// Item of admin.peers; `end` only in the live stream, when the connection is closed.
pub fn peer_value(r: &PeerRecord, end: Option<i64>) -> Value {
    let open = if end.is_none() {
        open_calls(&r.conn)
    } else {
        0
    };
    let mut m = vec![
        (text("peer-id"), Value::Bytes(r.peer.clone())),
        (text("address"), text(&r.address)),
        (text("since"), Value::Int(r.since as i128)),
        (text("direction"), text(r.direction)),
        (text("open-calls"), Value::Int(open as i128)),
        // over a relay or direct (VM6b); kept peer (VM18)
        (
            text("via"),
            text(if r.address == "relay" {
                "relay"
            } else {
                "direct"
            }),
        ),
        (text("transport"), text(transport_of(&r.conn))),
        (text("keep"), Value::Bool(r.keep)),
    ];
    if let Some(e) = end {
        m.push((text("end"), Value::Int(e as i128)));
    }
    Value::Map(m)
}

/// Queue of a live stream: the producer appends without blocking, the handler
/// sends with credit.
#[derive(Default)]
pub(crate) struct Feed {
    items: Mutex<(Vec<Value>, bool)>,
    wake: Notify,
}

pub(crate) fn push(f: &Feed, v: Value) {
    {
        let mut g = f.items.lock().unwrap();
        if g.0.len() >= ADMIN_LIVE_BACKLOG {
            g.1 = true;
        } else {
            g.0.push(v);
        }
    }
    f.wake.notify_one();
}

/// Sends whatever comes until the call is cancelled (then the runtime aborts the task)
/// or the receiver is too slow.
pub(crate) async fn follow(f: &Feed, o: &Output) -> Result<Value, CallError> {
    loop {
        let (items, over) = {
            let mut g = f.items.lock().unwrap();
            (std::mem::take(&mut g.0), g.1)
        };
        if items.is_empty() {
            if over {
                return Err(call_error(
                    CODE_TOO_MANY,
                    Some("live stream consumed too slowly"),
                ));
            }
            f.wake.notified().await;
            continue;
        }
        for v in items {
            output_send(o, v).await?;
        }
    }
}

/// Unregisters when the handler ends, even if it is aborted.
pub(crate) struct Unwatch<F: FnMut()>(pub(crate) F);

impl<F: FnMut()> Drop for Unwatch<F> {
    fn drop(&mut self) {
        (self.0)()
    }
}

fn live_arg(v: Option<&Value>) -> Result<bool, CallError> {
    match v {
        Some(Value::Bool(b)) => Ok(*b),
        _ => Err(call_error(CODE_BAD_REQUEST, Some("live must be bool"))),
    }
}

fn method(name: &str, id: u64, handler: crate::rpc::Handler) -> ServiceMethod {
    ServiceMethod {
        name: name.into(),
        id,
        handler,
        describe: crate::schema::admin_describe(name),
    }
}

async fn peers(s: Arc<AdminState>, c: Call, o: Output) -> Result<Value, CallError> {
    if c.args.len() != 1 {
        return Err(call_error(CODE_BAD_REQUEST, Some("[live]")));
    }
    let live = live_arg(c.args.first())?;
    let f = Arc::new(Feed::default());
    let (now, id) = {
        let mut g = s.conns.lock().unwrap();
        let id = g.next_id;
        if live {
            g.next_id += 1;
            let f = f.clone();
            g.watchers
                .push((id, Box::new(move |r, end| push(&f, peer_value(r, end)))));
        }
        (g.conns.clone(), id)
    };
    let s2 = s.clone();
    let _guard = Unwatch(move || s2.conns.lock().unwrap().watchers.retain(|w| w.0 != id));
    for r in &now {
        output_send(&o, peer_value(r, None)).await?;
    }
    if !live {
        return Ok(Value::Int(now.len() as i128));
    }
    follow(&f, &o).await
}

async fn log(s: Arc<AdminState>, c: Call, o: Output) -> Result<Value, CallError> {
    let since = match c.args.first() {
        Some(Value::Int(n)) if c.args.len() == 2 && *n >= 0 && *n < (1 << 53) => *n as i64,
        _ => return Err(call_error(CODE_BAD_REQUEST, Some("[since, live]"))),
    };
    let live = live_arg(c.args.get(1))?;
    let f = Arc::new(Feed::default());
    let Some(audit) = s.audit.clone() else {
        if !live {
            return Ok(Value::Int(0));
        }
        return follow(&f, &o).await;
    };
    let AuditWatch { days, last, id } = {
        let f = f.clone();
        watch_audit(
            &mut audit.lock().unwrap(),
            since,
            Box::new(move |e| {
                if live {
                    push(&f, audit_entry_value(e))
                }
            }),
        )
    };
    let a2 = audit.clone();
    let _guard = Unwatch(move || unwatch_audit(&mut a2.lock().unwrap(), id));
    let mut n = 0;
    // day by day, a long retention period does not fit into memory (PLANUNG LF6)
    for day in &days {
        let entries = read_audit_day(&audit.lock().unwrap(), day, since);
        n += send_entries(&o, &entries).await?;
    }
    n += send_entries(&o, &last).await?;
    if !live {
        return Ok(Value::Int(n as i128));
    }
    drop(last);
    follow(&f, &o).await
}

/// Sends entries of the audit log and returns their number.
pub(crate) async fn send_entries(o: &Output, entries: &[AuditEntry]) -> Result<usize, CallError> {
    for e in entries {
        output_send(o, audit_entry_value(e)).await?;
    }
    Ok(entries.len())
}

/// The three read-only methods of the admin API.
pub fn admin_methods(s: &Arc<AdminState>, ids: AdminIds) -> Vec<ServiceMethod> {
    let (a, b, c) = (s.clone(), s.clone(), s.clone());
    vec![
        method(
            "admin.status",
            ids.status,
            handler(move |call: Call| {
                let a = a.clone();
                async move {
                    if !call.args.is_empty() {
                        return Err(call_error(CODE_BAD_REQUEST, Some("no arguments")));
                    }
                    Ok(admin_status(&a))
                }
            }),
        ),
        method(
            "admin.peers",
            ids.peers,
            stream_handler(KIND_OUTPUT, move |call: Call, _i: Input, o: Output| {
                peers(b.clone(), call, o)
            }),
        ),
        method(
            "admin.log",
            ids.log,
            stream_handler(KIND_OUTPUT, move |call: Call, _i: Input, o: Output| {
                log(c.clone(), call, o)
            }),
        ),
    ]
}
