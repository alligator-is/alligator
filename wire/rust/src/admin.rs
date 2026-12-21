//! Admin-API, lesender Teil (SPEC 11.1, PLANUNG 3b.1): `admin.status`, `admin.peers` und
//! `admin.log`. Gewöhnliche Anwendungsmethoden; wer sie aufrufen darf, entscheidet der
//! Authorizer (z. B. `right_prefix("admin.")`).
//!
//! ```text
//! let admin = create_admin(peer_id, Profile::Classic, 1, Some(audit));
//! let svc = create_service([methoden, admin_methods(&admin, ADMIN_IDS)].concat())?;
//! NodeConfig { on_conn: Some(Arc::new(move |c| track_conn(&a, &c, "ein"))), … }
//! ```

use crate::audit::{AuditLog, audit_entry_value, canonical_ip, now_ms, unwatch_audit, watch_audit};
use crate::cbor::Value;
use crate::identity::{PeerId, Profile};
use crate::manifest::KIND_OUTPUT;
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_TOO_MANY, Call, CallError, Input, Output, RpcConn, ServiceMethod,
    call_error, handler, open_calls, output_send, remote_addr, rpc_done, stream_handler,
};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

pub const ADMIN_VERSION: &str = "alligator-wire/2";
/// So viele Items darf ein Live-Stream höchstens zurückliegen, sonst endet er mit 429.
pub const ADMIN_LIVE_BACKLOG: usize = 1024;

/// IDs der drei lesenden Methoden.
#[derive(Clone, Copy, Debug)]
pub struct AdminIds {
    pub status: u64,
    pub peers: u64,
    pub log: u64,
}

/// IDs, wenn der Aufrufer keine anderen wählt (wie in TS und Go).
pub const ADMIN_IDS: AdminIds = AdminIds {
    status: 40,
    peers: 41,
    log: 42,
};

/// Eine Verbindung in admin.peers.
#[derive(Clone)]
pub struct PeerRecord {
    pub id: u64,
    pub conn: RpcConn,
    pub peer: Vec<u8>,
    pub address: String,
    pub since: i64,
    pub direction: &'static str,
}

type Watcher = Box<dyn Fn(&PeerRecord, Option<i64>) + Send>;

/// Was sich ändert: Verbindungen und Live-Streams von admin.peers.
pub struct AdminConns {
    pub conns: Vec<PeerRecord>,
    watchers: Vec<(u64, Watcher)>,
    next_id: u64,
}

/// Was die Admin-API über den Knoten weiß.
pub struct AdminState {
    pub peer_id: PeerId,
    pub profile: Profile,
    pub level: u8,
    pub started: i64,
    pub audit: Option<Arc<Mutex<AuditLog>>>,
    pub conns: Mutex<AdminConns>,
}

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
    })
}

/// `ip:port` (IPv6 in Klammern), IP in der Form aus 9.3.
pub fn address_text(a: &SocketAddr) -> String {
    let ip = canonical_ip(&a.ip().to_string()).unwrap_or_else(|| a.ip().to_string());
    if ip.contains(':') {
        format!("[{ip}]:{}", a.port())
    } else {
        format!("{ip}:{}", a.port())
    }
}

/// Nimmt eine fertige Verbindung in admin.peers auf; sie fällt beim Schließen heraus.
pub fn track_conn(s: &Arc<AdminState>, c: &RpcConn, direction: &'static str) {
    let Some(peer) = c.peer.clone() else {
        return;
    };
    let id = {
        let mut g = s.conns.lock().unwrap();
        let id = g.next_id;
        g.next_id += 1;
        let r = PeerRecord {
            id,
            conn: c.clone(),
            peer: peer.0,
            // Lokaler Transport (Named Pipe, Unix-Socket) hat keine IP-Adresse
            address: remote_addr(c).map_or_else(|| "lokal".into(), |a| address_text(&a)),
            since: now_ms(),
            direction,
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

/// Zahl der Live-Streams von admin.peers (für Tests).
pub fn admin_watchers(s: &AdminState) -> usize {
    s.conns.lock().unwrap().watchers.len()
}

fn text(k: &str) -> Value {
    Value::Text(k.into())
}

/// Ergebnis von admin.status.
pub fn admin_status(s: &AdminState) -> Value {
    let n = s.conns.lock().unwrap().conns.len();
    let profile = match s.profile {
        Profile::Classic => "classic",
        Profile::Pq => "pq",
    };
    Value::Map(vec![
        (text("version"), text(ADMIN_VERSION)),
        (text("profil"), text(profile)),
        (text("metadaten-stufe"), Value::Int(s.level as i128)),
        (text("peer-id"), Value::Bytes(s.peer_id.0.clone())),
        (
            text("laufzeit-s"),
            Value::Int(((now_ms() - s.started) / 1000) as i128),
        ),
        (text("verbindungen"), Value::Int(n as i128)),
    ])
}

/// Item von admin.peers; `end` nur im Live-Stream, wenn die Verbindung geschlossen ist.
pub fn peer_value(r: &PeerRecord, end: Option<i64>) -> Value {
    let open = if end.is_none() {
        open_calls(&r.conn)
    } else {
        0
    };
    let mut m = vec![
        (text("peer-id"), Value::Bytes(r.peer.clone())),
        (text("adresse"), text(&r.address)),
        (text("seit"), Value::Int(r.since as i128)),
        (text("richtung"), text(r.direction)),
        (text("offene-aufrufe"), Value::Int(open as i128)),
    ];
    if let Some(e) = end {
        m.push((text("ende"), Value::Int(e as i128)));
    }
    Value::Map(m)
}

/// Warteschlange eines Live-Streams: der Erzeuger hängt an, ohne zu blockieren, der Handler
/// sendet mit Credit.
#[derive(Default)]
struct Feed {
    items: Mutex<(Vec<Value>, bool)>,
    wake: Notify,
}

fn push(f: &Feed, v: Value) {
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

/// Sendet, was kommt, bis der Aufruf abgebrochen wird (dann bricht die Laufzeit den Task
/// ab) oder der Empfänger zu langsam ist.
async fn follow(f: &Feed, o: &Output) -> Result<Value, CallError> {
    loop {
        let (items, over) = {
            let mut g = f.items.lock().unwrap();
            (std::mem::take(&mut g.0), g.1)
        };
        if items.is_empty() {
            if over {
                return Err(call_error(
                    CODE_TOO_MANY,
                    Some("Live-Stream zu langsam abgeholt"),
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

/// Meldet beim Ende des Handlers ab, auch wenn er abgebrochen wird.
struct Unwatch<F: FnMut()>(F);

impl<F: FnMut()> Drop for Unwatch<F> {
    fn drop(&mut self) {
        (self.0)()
    }
}

fn live_arg(v: Option<&Value>) -> Result<bool, CallError> {
    match v {
        Some(Value::Bool(b)) => Ok(*b),
        _ => Err(call_error(CODE_BAD_REQUEST, Some("live muss bool sein"))),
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
    let (entries, id) = {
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
    for e in &entries {
        output_send(&o, audit_entry_value(e)).await?;
    }
    if !live {
        return Ok(Value::Int(entries.len() as i128));
    }
    follow(&f, &o).await
}

/// Die drei lesenden Methoden der Admin-API.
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
                        return Err(call_error(CODE_BAD_REQUEST, Some("keine Argumente")));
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
