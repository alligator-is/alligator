//! Runs a node from `node.json` (SPEC 11.4; PLANUNG 10.7, command `alligator run`): own
//! methods plus the admin API (11.1), listening on every `listen` address, local transport
//! (11.1), mDNS (2) and pkarr (2) as configured. The counterpart of `runNode` in TS, for
//! applications that embed the library and for the command line.
//!
//! ```ignore
//! let n = run_node(Path::new("node.json"), RunOptions { methods: vec![echo], ..Default::default() }).await?;
//! // …
//! close_node(&n);
//! ```

use std::path::Path;
use std::sync::{Arc, Mutex};

use tokio::net::TcpListener;
use tokio::task::JoinHandle;

use crate::admin::{ADMIN_IDS, admin_methods, create_admin, track_conn};
use crate::admin_write::{ADMIN_WRITE_IDS, admin_write_methods};
use crate::config::load_node_config;
use crate::connmgr::{
    ConnectError, ConnectOptions, Manager, manager_add, manager_close, manager_close_wait,
    manager_set_dial, new_manager,
};
use crate::hello::Hello;
use crate::identity::{PeerId, peer_id_text};
use crate::limits::{NodeConfig, serve_listener_shared, start_node};
use crate::local::{config_local_path, serve_local};
use crate::lookup::announce;
use crate::mdns::{MdnsResponder, MdnsServeOptions, close_mdns, local_ips, net_key, serve_mdns};
use crate::node::{node_from_config, node_rpc_config};
use crate::pkarr::{PKARR_REPUBLISH, create_pkarr, publish_pkarr};
use crate::privacy::{ADMIN_PRIVACY_IDS, admin_privacy_methods};
use crate::rpc::{HandlerErrorHook, RpcConfig, RpcConn, ServiceMethod, create_service, goaway_rpc};
use crate::transport::AcceptOptions;

/// What `run_node` adds to the configuration.
#[derive(Default)]
pub struct RunOptions {
    /// The node's own functions and streams (IDs from 8, SPEC 7.1).
    pub methods: Vec<ServiceMethod>,
    /// Reports errors of own handlers (SPEC 6.2, 9.3), e.g. to a log.
    pub on_handler_error: Option<HandlerErrorHook>,
    /// Do not check own results and items against `$describe` (SPEC 9.3; default: check).
    pub skip_output_check: bool,
    /// Decides a redemption of an invitation with `confirm` (PLANUNG EL14): show label,
    /// peer and comparison number to a human; `true` confirms. `admin.invites.confirm` may
    /// decide as well, the first decision counts; without one it is declined after 110 s.
    pub on_invite: Option<InviteDecider>,
    /// Shorter ping and dead times of the WebSocket listeners (tests, SPEC 3.1).
    pub ws_timers: crate::websocket::WsTimers,
    /// Reports the state of a peer when it changes (connection manager, PLANUNG VM2).
    pub on_peer: Option<crate::connmgr::OnPeer>,
    /// Clock of the connection manager in ms (PLANUNG VM20), e.g. for the quiet time of mDNS;
    /// default the system clock.
    pub now: Option<crate::discover::Clock>,
    /// Tests only: also dial loopback addresses from foreign records (SPEC 2 forbids it).
    pub dial_loopback: bool,
    /// Tests only: mDNS by unicast instead of multicast.
    pub mdns_test: Option<MdnsTest>,
}

/// mDNS by unicast for tests: `bind` for answering (the port is in `mdns_port`), `to` for
/// asking, `timeout_ms` how long a question waits (default 3 s).
#[derive(Clone, Debug, Default)]
pub struct MdnsTest {
    pub bind: Option<std::net::SocketAddr>,
    pub to: Option<std::net::SocketAddr>,
    pub timeout_ms: Option<u64>,
}

/// Decides a waiting redemption (`RunOptions::on_invite`).
pub type InviteDecider = Arc<
    dyn Fn(
            crate::invites::InvitePending,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send>>
        + Send
        + Sync,
>;

/// A running node; `close_node` stops it.
pub struct RunningNode {
    pub peer_id: PeerId,
    /// Peer-ID in text form (11.2).
    pub peer: String,
    /// Bound TCP addresses as `host:port` (port 0 in `listen` becomes the real one).
    pub addresses: Vec<String>,
    /// URLs of the WebSocket listeners (`ws://host:port/path`, SPEC 3.1).
    pub web_sockets: Vec<String>,
    /// Path of the local transport, if on (11.1).
    pub local: Option<String>,
    /// What runs besides TCP: `mdns`, `pkarr`.
    pub discovery: Vec<String>,
    /// UDP port of the mDNS answers, if on.
    pub mdns_port: Option<u16>,
    tasks: Vec<JoinHandle<()>>,
    mdns: Option<MdnsResponder>,
    mgr: Arc<Manager>,
    punch: Option<Arc<crate::punch::PunchCtx>>,
    parts: Option<Arc<crate::punch::NodeParts>>,
    mapper: Option<Arc<crate::portmap::PortMapper>>,
    /// last attempt per token at renewing invitation tokens (EL17)
    renew_attempts: Arc<Mutex<std::collections::HashMap<Vec<u8>, u64>>>,
}

/// Renews own tokens of invitations now (PLANUNG EL17, IR5, IR6): a running node does it by
/// itself every 10 minutes for every token in its last third whose inviting node is
/// connected, at most once per hour per token. `now_s` moves the clock (tests). Returns how
/// many were renewed.
pub async fn renew_invites(n: &RunningNode, now_s: u64) -> usize {
    let Some(p) = n.parts.clone() else { return 0 };
    renew_parts(&p, &n.renew_attempts, now_s).await
}

async fn renew_parts(
    p: &crate::punch::NodeParts,
    attempts: &Mutex<std::collections::HashMap<Vec<u8>, u64>>,
    now_s: u64,
) -> usize {
    let conns = crate::pool::pool_all(&p.mgr.pool);
    crate::invites::renew_held_invites(&p.setup, &conns, attempts, now_s).await
}

/// Waiting messages of own devices go out at the next contact (PLANUNG IG10).
fn sync_soon(setup: Arc<crate::node::NodeSetup>, mgr: Arc<Manager>) {
    if let Ok(rt) = tokio::runtime::Handle::try_current() {
        rt.spawn(async move {
            let list = crate::pool::pool_all(&mgr.pool);
            crate::invites::sync_invites(&setup, &list).await;
        });
    }
}

/// Delivers waiting messages of the own devices now (PLANUNG IG10); the node does it by
/// itself at every new connection and every 10 minutes. Returns how many went out.
pub async fn sync_invites(n: &RunningNode) -> usize {
    let Some(p) = n.parts.clone() else { return 0 };
    let conns = crate::pool::pool_all(&p.mgr.pool);
    crate::invites::sync_invites(&p.setup, &conns).await
}

/// The node dials `peer` itself (13.1, PLANUNG D4): with its own identity and its own tokens
/// from `held/`, also over relay addresses (an open connection to the relay is used, VM6c).
/// The connection serves the node's functions, goes into the pool and shows in
/// `admin.peers` as `out`. `node_connect` uses an open connection instead.
pub async fn node_dial(
    n: &RunningNode,
    peer: &PeerId,
    addrs: &[Vec<u8>],
) -> Result<RpcConn, crate::multiaddr::DialError> {
    let p = n
        .parts
        .as_ref()
        .ok_or(crate::multiaddr::DialError::Transport(
            crate::transport::TransportError::Connection,
        ))?;
    dial_parts(p, peer, addrs).await
}

/// Accepts an invitation (PLANUNG EL9, EL14–EL16): the node dials the inviting node like
/// `node_dial`, redeems the code with `$invite` (with the bit mutual and `back_groups` with a
/// counter-token for A), checks the token and keeps it in `held/` with
/// `held/<token-ref>.root`. The returned connection is admitted at once (EL12); `sas` is the
/// comparison number to show (compute it before with `invite_sas`).
pub async fn accept_invite(
    n: &RunningNode,
    text: &str,
    back_groups: Option<Vec<String>>,
) -> Result<crate::invites::InviteAccepted, crate::rpc::CallError> {
    let Some(p) = n.parts.clone() else {
        return Err(crate::rpc::call_error(
            crate::rpc::CODE_UNREACHABLE,
            Some("node cannot dial"),
        ));
    };
    crate::invites::accept_invite_with(&p.setup.clone(), &dial_partser(p), text, back_groups).await
}

/// The dialing of `accept_invite` and `admin.invites.accept`: the preferred connection of
/// the node, dialing the addresses of the invitation only without one; a new one of its own
/// could be closed at once as a duplicate (SPEC 5.2, PLANUNG ZBB5).
fn dial_partser(p: Arc<crate::punch::NodeParts>) -> crate::invites::InviteDial {
    Arc::new(move |peer, addrs| {
        let p = p.clone();
        Box::pin(async move {
            let o = ConnectOptions {
                addrs,
                timeout: None,
            };
            crate::connmgr::manager_connect(&p.mgr, &peer, &o)
                .await
                .map_err(|e| format!("{e:?}"))
        })
    })
}

async fn dial_parts(
    p: &crate::punch::NodeParts,
    peer: &PeerId,
    addrs: &[Vec<u8>],
) -> Result<RpcConn, crate::multiaddr::DialError> {
    let hello = crate::punch::own_hello(p, peer);
    let cfg = crate::HandshakeConfig {
        remote: Some(peer),
        ..p.setup.handshake
    };
    // for the own connection to a relay the tokens for the relay (8.7, PLANUNG EL26)
    let opts = crate::discover::node_dial_options(p);
    let sc = crate::multiaddr::connect_addrs_with(addrs, &cfg, &hello, &opts).await?;
    Ok(adopt(p, sc))
}

/// A new own connection: serves the node's functions, goes into the pool and shows in
/// `admin.peers` as `out`.
fn adopt(p: &crate::punch::NodeParts, sc: crate::transport::SecureConn) -> RpcConn {
    let conn = crate::rpc::serve_rpc(sc, Some(p.service.clone()), (p.rpc)());
    track_conn(&p.admin, &conn, "out");
    crate::connmgr::manager_add(&p.mgr, &conn);
    // send first (VM21): the other side sees the connection live and does not close it
    // at its admission deadline in closed mode
    let c = conn.clone();
    tokio::spawn(async move {
        let _ = tokio::time::timeout(
            crate::connmgr::CONNECT_TIMEOUT,
            crate::rpc::remote_manifest(&c),
        )
        .await;
    });
    sync_soon(p.setup.clone(), p.mgr.clone());
    conn
}

/// The preferred connection of the node to `peer` (13.1, PLANUNG VM2): an open one, also one
/// the peer dialed or one over a relay, otherwise it collects addresses (the hints in
/// `o.addrs` and the sources of node.json, 4f.3) and dials once, also when several ask at
/// the same time. `ConnectError::NoAddress` when no source knows an address.
pub async fn node_connect(
    n: &RunningNode,
    peer: &PeerId,
    o: &ConnectOptions,
) -> Result<RpcConn, ConnectError> {
    crate::connmgr::manager_connect(&n.mgr, peer, o).await
}

/// `node_connect` and a call by name; once more on 421 (the handler did not run, VM16).
pub async fn node_call(
    n: &RunningNode,
    peer: &PeerId,
    name: &str,
    args: Vec<crate::cbor::Value>,
    o: &ConnectOptions,
) -> Result<crate::cbor::Value, crate::rpc::CallError> {
    crate::connmgr::manager_call(&n.mgr, peer, name, args, o).await
}

/// All open connections of the node to `peer`, also those being closed (for tools and
/// tests; 5.2 leaves one).
pub fn node_conns(n: &RunningNode, peer: &PeerId) -> Vec<RpcConn> {
    crate::connmgr::manager_conns(&n.mgr, peer)
}

/// Tries a direct connection to the peer of a connection over a relay (13.4, PLANUNG P8);
/// needs `"nat"` and a TCP listener. On success the relayed connection is closed gently.
pub async fn node_hole_punch(
    n: &RunningNode,
    relayed: &RpcConn,
) -> Result<RpcConn, crate::punch::PunchError> {
    match &n.punch {
        Some(p) => crate::punch::hole_punch(p, relayed).await,
        None => Err(crate::punch::PunchError::NotReady),
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Starts the node described by `path` and returns when it listens everywhere.
/// Name prefixes that belong to the node itself (SPEC 7.1): own methods must not use them.
pub const NODE_PREFIXES: [&str; 2] = ["admin.", "node."];

pub async fn run_node(path: &Path, opts: RunOptions) -> Result<RunningNode, String> {
    for m in &opts.methods {
        if let Some(p) = NODE_PREFIXES.iter().find(|p| m.name.starts_with(*p)) {
            return Err(format!(
                "method {}: the prefix {p} belongs to the node (SPEC 7.1)",
                m.name
            ));
        }
    }
    let loaded = load_node_config(path).map_err(|e| e.to_string())?;
    let c = loaded.config.clone();
    let setup = Arc::new(node_from_config(&loaded, now_ms())?);
    let id = &setup.identity;
    if let Some(on) = opts.on_invite.clone() {
        // the hook decides each new waiting redemption; without an answer it is declined
        let w = setup.invite_waiting.clone();
        let w2 = w.clone();
        w.watch(Arc::new(move |p, end| {
            if end.is_some() {
                return;
            }
            let (on, w, p) = (on.clone(), w2.clone(), p.clone());
            tokio::spawn(async move {
                let (id, peer) = (p.id.clone(), p.peer.0.clone());
                let ok = on(p).await;
                crate::invites::confirm_invite(&w, &id, &peer, ok);
            });
        }));
    }
    let admin = create_admin(
        id.peer_id.clone(),
        setup.handshake.profile,
        c.metadata,
        Some(setup.audit.clone()),
    );
    {
        // Groups of the own tokens for admin.status (PLANUNG 4e.6).
        let (s, peer) = (setup.clone(), id.peer_id.0.clone());
        *admin.groups.lock().unwrap() = Some(Arc::new(move || {
            let held = s.admin.lock().unwrap().held.clone();
            crate::authorizer::held_groups(
                &s.access.authorizer.lock().unwrap(),
                &peer,
                &held,
                now_ms() / 1000,
            )
        }));
        // A new own token is presented on the open connections at once (PLANUNG 4e.6).
        let a = admin.clone();
        setup.admin.lock().unwrap().conns = Some(Arc::new(move || {
            a.conns
                .lock()
                .unwrap()
                .conns
                .iter()
                .map(|r| r.conn.clone())
                .collect()
        }));
    }
    let opts_ws_timers = opts.ws_timers;
    let find = Arc::new(crate::discover::node_find_settings(&c, &opts));
    let mdns_bind = opts.mdns_test.as_ref().and_then(|m| m.bind);
    let mut methods = opts.methods;
    methods.extend(admin_methods(&admin, ADMIN_IDS));
    methods.extend(admin_write_methods(&setup, ADMIN_WRITE_IDS));
    methods.extend(admin_privacy_methods(&setup, &admin, ADMIN_PRIVACY_IDS));
    // .accept dials with the node's parts, which exist only after the service (D4)
    let parts_cell: Arc<std::sync::OnceLock<Arc<crate::punch::NodeParts>>> = Arc::default();
    let cell = parts_cell.clone();
    let dial: crate::invites::InviteDial = Arc::new(move |peer, addrs| {
        let p = cell.get().cloned();
        Box::pin(async move {
            let p = p.ok_or("node not started")?;
            dial_partser(p)(peer, addrs).await
        })
    });
    methods.extend(crate::invites::admin_invite_methods(
        &setup,
        &admin,
        crate::invites::ADMIN_INVITE_IDS,
        Some(dial),
    ));
    if c.load {
        // load reports only on request of the node (13.5, 14.2)
        let a = admin.clone();
        let open = move || {
            let conns: Vec<RpcConn> = a
                .conns
                .lock()
                .unwrap()
                .conns
                .iter()
                .map(|r| r.conn.clone())
                .collect();
            conns.iter().map(|x| crate::rpc::open_calls(x) as u64).sum()
        };
        let meter = crate::load::LoadMeter::new(
            c.hw.clone(),
            crate::config::limit(&c.limits, "inboundCalls") as u64,
            open,
        );
        methods.extend(crate::load::load_methods(Arc::new(meter)));
    }
    if c.relay_serve {
        // relay for others, only on request (13.3, 14.2)
        methods.extend(crate::relay::relay_methods());
    }
    let punch = (c.nat.punch && !setup.listen.is_empty())
        .then(|| Arc::new(crate::punch::PunchCtx::default()));
    // reachability help for other nodes, each part only if switched on (13.2, PLANUNG Y2)
    methods.extend(
        crate::nat::nat_methods(setup.handshake)
            .into_iter()
            .filter(|m| match m.name.as_str() {
                "node.nat.observed" => c.nat.observe,
                _ => c.nat.dialback,
            }),
    );
    if let Some(p) = &punch {
        // hole punching over a relay (13.4, PLANUNG P1)
        methods.extend(crate::punch::punch_methods(p.clone()));
    }
    let svc = create_service(methods).map_err(|e| e.to_string())?;

    let mgr = new_manager(id.peer_id.clone(), opts.on_peer);
    let rpc = {
        let (setup, hook, skip) = (setup.clone(), opts.on_handler_error, opts.skip_output_check);
        Arc::new(move || RpcConfig {
            on_handler_error: hook.clone(),
            check_output: !skip,
            ..node_rpc_config(&setup)
        }) as Arc<dyn Fn() -> RpcConfig + Send + Sync>
    };
    let on_conn = {
        let (admin, mgr, setup) = (admin.clone(), mgr.clone(), setup.clone());
        Arc::new(move |conn: RpcConn| {
            track_conn(&admin, &conn, "in");
            manager_add(&mgr, &conn);
            sync_soon(setup.clone(), mgr.clone());
        }) as Arc<dyn Fn(RpcConn) + Send + Sync>
    };
    let node_cfg = || NodeConfig {
        handshake: setup.handshake,
        accept: AcceptOptions::default(),
        hello: Hello {
            features: c.metadata as u64,
            ..Hello::default()
        },
        limits: setup.limits,
        rpc: rpc.clone(),
        on_conn: Some(on_conn.clone()),
    };

    let mut n = RunningNode {
        peer_id: id.peer_id.clone(),
        peer: peer_id_text(&id.peer_id),
        addresses: Vec::new(),
        web_sockets: Vec::new(),
        local: None,
        discovery: Vec::new(),
        tasks: Vec::new(),
        mdns_port: None,
        mdns: None,
        mgr: mgr.clone(),
        punch: punch.clone(),
        parts: None,
        mapper: None,
        renew_attempts: Arc::default(),
    };
    let dir = path.parent().unwrap_or(Path::new("."));
    let started: Result<(), String> = async {
        if let Some(p) = config_local_path(&c.local, &id.peer_id, dir)? {
            n.tasks.push(
                serve_local(&p, svc.clone(), node_cfg())
                    .map_err(|e| format!("local transport {p}: {e}"))?,
            );
            n.local = Some(p);
        }
        let mut first = None;
        // one gate for all TCP listeners and the connections of the hole punching (P6)
        let tcp = start_node(svc.clone(), node_cfg());
        for addr in &setup.listen {
            let ln = listen_addr(addr, punch.is_some())
                .await
                .map_err(|e| format!("listen {addr}: {e}"))?;
            let bound = ln.local_addr().map_err(|e| e.to_string())?;
            first.get_or_insert(bound);
            n.addresses.push(bound.to_string());
            if let Some(p) = &punch {
                p.listen.lock().unwrap().push(bound);
            }
            n.tasks
                .push(tokio::spawn(serve_listener_shared(ln, tcp.clone())));
        }
        // WebSocket (3.1) with the same gate: TCP and WebSocket count together (WSB6)
        if !setup.ws_listen.is_empty() {
            let proxies = crate::websocket::parse_trusted_proxies(&c.ws.trusted_proxies)
                .map_err(|e| format!("ws.trustedProxies: {e}"))?;
            // TLS files relative to node.json; loaded once now, then again on change (WS17)
            let tls = match (&c.ws.tls, setup.ws_listen.iter().any(|t| t.tls)) {
                (Some(f), true) => Some(
                    crate::websocket::ws_tls_server(dir.join(&f.cert), dir.join(&f.key))
                        .map_err(|e| format!("ws.tls: {e}"))?,
                ),
                _ => None,
            };
            for t in &setup.ws_listen {
                let ln = TcpListener::bind((t.host.as_str(), t.port))
                    .await
                    .map_err(|e| format!("listen {}: {e}", t.url))?;
                let bound = ln.local_addr().map_err(|e| e.to_string())?;
                let o = crate::websocket::WsServeOptions {
                    path: (t.path != "/").then(|| t.path.clone()),
                    origins: c.ws.origins.clone(),
                    trusted_proxies: proxies.clone(),
                    timers: opts_ws_timers,
                    tls: if t.tls { tls.clone() } else { None },
                };
                let host = if t.host.contains(':') {
                    format!("[{}]", t.host)
                } else {
                    t.host.clone()
                };
                let scheme = if t.tls { "wss" } else { "ws" };
                n.web_sockets
                    .push(format!("{scheme}://{host}:{}{}", bound.port(), t.path));
                n.tasks
                    .push(tokio::spawn(crate::websocket::serve_ws(ln, tcp.clone(), o)));
            }
        }
        let parts = Arc::new(crate::punch::NodeParts {
            setup: setup.clone(),
            service: svc.clone(),
            rpc: rpc.clone(),
            admin: admin.clone(),
            mgr: mgr.clone(),
            shared: tcp.clone(),
            features: c.metadata as u64,
        });
        {
            // what the manager dials with (finding addresses, 4f.3); weak, the parts hold
            // the manager
            let weak = Arc::downgrade(&parts);
            manager_set_dial(
                &mgr,
                Arc::new(move |peer, hints, search| {
                    let (weak, find) = (weak.clone(), find.clone());
                    Box::pin(async move {
                        let p = weak.upgrade().ok_or(ConnectError::Closed)?;
                        let sc = crate::discover::node_find(&p, &find, peer, hints, search).await?;
                        Ok(adopt(&p, sc))
                    })
                }),
            );
        }
        if let Some(p) = &punch {
            let _ = p.node.set(parts.clone());
        }
        let _ = parts_cell.set(parts.clone());
        n.parts = Some(parts.clone());
        // renew tokens of invitations (EL17)
        let attempts = n.renew_attempts.clone();
        n.tasks.push(tokio::spawn(async move {
            loop {
                tokio::time::sleep(crate::invites::INVITE_RENEW_CHECK).await;
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0, |d| d.as_secs());
                renew_parts(&parts, &attempts, now).await;
                let conns = crate::pool::pool_all(&parts.mgr.pool);
                crate::invites::sync_invites(&parts.setup, &conns).await;
            }
        }));
        // reachability (13.2, PLANUNG E1–E5): only with connections, otherwise 0 bytes
        let bound: Vec<std::net::SocketAddr> = n
            .addresses
            .iter()
            .filter_map(|a| a.parse::<std::net::SocketAddr>().ok())
            .collect();
        // port mapping only for IPv4 (PLANUNG J4)
        let mut ports: Vec<u16> = Vec::new();
        for a in bound.iter().filter(|a| a.is_ipv4()) {
            if !ports.contains(&a.port()) {
                ports.push(a.port());
            }
        }
        let base = announce(&setup.lookup);
        *admin.reach.lock().unwrap() = (crate::reach::REACH_UNKNOWN, base.clone());
        let record = Arc::new(Record {
            admin: admin.clone(),
            setup: setup.clone(),
            base: base.clone(),
            direct: Mutex::new(base.clone()),
            fixed: c.announce.is_some(),
            relays: c
                .relay_use
                .iter()
                .filter_map(|t| crate::multiaddr::parse_multiaddr(t).ok())
                .collect(),
            mapper: c.port_mapping.then(Default::default),
        });
        if let Some(m) = &record.mapper {
            n.mapper = Some(m.clone());
            n.tasks.push(tokio::spawn(crate::portmap::port_map_loop(
                m.clone(),
                ports.clone(),
            )));
        }
        n.tasks
            .push(tokio::spawn(reach_loop(record.clone(), base, bound)));
        // relays (13.3, PLANUNG U1–U6): a reservation at each, not while public
        *admin.relays.lock().unwrap() = c.relay_use.iter().map(|t| (t.clone(), false)).collect();
        if !record.relays.is_empty() {
            let mut cfg = node_cfg();
            let (admin2, mgr2) = (admin.clone(), mgr.clone());
            cfg.on_conn = Some(Arc::new(move |conn: RpcConn| {
                crate::rpc::mark_relayed(&conn);
                crate::admin::track_conn_as(&admin2, &conn, "in", Some("relay"));
                manager_add(&mgr2, &conn);
            }));
            let relayed = crate::limits::start_node(svc.clone(), cfg);
            let hello = Hello {
                features: c.metadata as u64,
                manifest_hash: svc.manifest_hash.clone(),
                ..Hello::default()
            };
            for i in 0..record.relays.len() {
                n.tasks.push(tokio::spawn(relay_loop(
                    record.clone(),
                    i,
                    svc.clone(),
                    rpc.clone(),
                    relayed.clone(),
                    hello.clone(),
                    mgr.clone(),
                )));
            }
        }
        if let (true, Some(bound)) = (c.mdns.answer, first) {
            let ip = bound.ip().to_string();
            let r = serve_mdns(MdnsServeOptions {
                k_net: net_key(&c.app_key),
                peer: id.peer_id.clone(),
                tcp_port: bound.port(),
                ips: Arc::new(move || local_ips(&ip)),
                bind: mdns_bind,
            })
            .await
            .map_err(|e| format!("mDNS: {e}"))?;
            n.mdns_port = Some(r.addr.port());
            n.mdns = Some(r);
            n.discovery.push("mdns".into());
        }
        if !c.pkarr.is_empty() {
            let (setup, relays, k_net) = (setup.clone(), c.pkarr.clone(), net_key(&c.app_key));
            let publish = move || {
                let (setup, relays, k_net) = (setup.clone(), relays.clone(), k_net.clone());
                async move {
                    let mut nonce = [0u8; 12];
                    getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
                    let payload = create_pkarr(
                        &setup.identity,
                        &k_net,
                        &announce(&setup.lookup),
                        now_ms() as u64 * 1000,
                        &nonce,
                    )?;
                    for r in &relays {
                        publish_pkarr(r, &setup.identity.peer_id, &payload).await?;
                    }
                    Ok::<(), String>(())
                }
            };
            publish().await.map_err(|e| format!("pkarr: {e}"))?;
            n.tasks.push(tokio::spawn(async move {
                loop {
                    tokio::time::sleep(PKARR_REPUBLISH).await;
                    let _ = publish().await;
                }
            }));
            n.discovery.push("pkarr".into());
        }
        Ok(())
    }
    .await;
    match started {
        Ok(()) => Ok(n),
        Err(e) => {
            close_node(&n);
            Err(e)
        }
    }
}

/// Reachability of the running node (13.2, E5): `public`, `private` or `unknown`.
pub fn node_reach(n: &RunningNode) -> &'static str {
    n.parts.as_ref().map_or(crate::reach::REACH_UNKNOWN, |p| {
        p.admin.reach.lock().unwrap().0
    })
}

/// Stops listening and discovery and closes all open connections gently: `$goaway`, open
/// calls have up to `CLOSE_NODE_WAIT` (PLANUNG VM12). Returns at once; `stop_node` waits.
pub fn close_node(n: &RunningNode) {
    close_node_conns(n);
}

fn close_node_conns(n: &RunningNode) -> Vec<RpcConn> {
    for t in &n.tasks {
        t.abort();
    }
    if let Some(m) = &n.mdns {
        close_mdns(m);
    }
    manager_close(&n.mgr)
}

/// Like `close_node`, waits until the connections are closed, then deletes the forwardings
/// of `"portMapping"` at the router (D7).
pub async fn stop_node(n: &RunningNode) {
    manager_close_wait(close_node_conns(n)).await;
    if let Some(m) = &n.mapper {
        crate::portmap::port_map_release(m).await;
    }
}

/// What goes into the own record (E4, U6): the direct addresses after the last check, then
/// the relays with a reservation. With `announce` in node.json the record stays.
struct Record {
    admin: Arc<crate::admin::AdminState>,
    setup: Arc<crate::NodeSetup>,
    base: Vec<Vec<u8>>,
    direct: Mutex<Vec<Vec<u8>>>,
    fixed: bool,
    /// the relay addresses from `"relay": {"use"}`, binary
    relays: Vec<Vec<u8>>,
    /// with `"portMapping"` (D7)
    mapper: Option<Arc<crate::portmap::PortMapper>>,
}

/// Sets the own record and `admin.status` anew.
fn publish_record(r: &Record) {
    let rec = if r.fixed {
        r.base.clone()
    } else {
        let mut rec = r.direct.lock().unwrap().clone();
        let reserved: Vec<bool> = r.admin.relays.lock().unwrap().iter().map(|x| x.1).collect();
        for (a, on) in r.relays.iter().zip(reserved) {
            if on && !rec.contains(a) && rec.len() < crate::relay::RECORD_MAX_ADDRS {
                rec.push(a.clone());
            }
        }
        crate::lookup::set_announce(&r.setup.lookup, rec.clone());
        rec
    };
    r.admin.reach.lock().unwrap().1 = rec;
}

fn set_reserved(r: &Record, i: usize, on: bool) {
    let changed = {
        let mut g = r.admin.relays.lock().unwrap();
        let changed = g[i].1 != on;
        g[i].1 = on;
        changed
    };
    if changed {
        publish_record(r);
    }
}

fn is_public(r: &Record) -> bool {
    r.admin.reach.lock().unwrap().0 == crate::reach::REACH_PUBLIC
}

/// Holds a reservation at relay `i` while the node is not directly reachable (U3, U4) and
/// serves the accepted wishes through `relayed` (U5).
async fn relay_loop(
    r: Arc<Record>,
    i: usize,
    svc: Arc<crate::rpc::Service>,
    rpc: Arc<dyn Fn() -> RpcConfig + Send + Sync>,
    relayed: crate::limits::NodeShared,
    hello: Hello,
    mgr: Arc<Manager>,
) {
    use crate::relay::{RELAY_RETRY_MAX, RELAY_RETRY_MIN, relay_listen};
    let Some((base, relay)) = crate::multiaddr::relay_base(&r.relays[i]) else {
        return;
    };
    let relay: &'static crate::PeerId = Box::leak(Box::new(relay));
    let mut wait = RELAY_RETRY_MIN;
    loop {
        while is_public(&r) {
            tokio::time::sleep(crate::reach::REACH_TICK).await;
        }
        let cfg = crate::HandshakeConfig {
            remote: Some(relay),
            ..r.setup.handshake
        };
        // the own tokens for the relay, at most 8 (8.7, PLANUNG EL26)
        let hello = Hello {
            token_refs: crate::access::token_refs_of(&crate::invites::held_for(&r.setup, relay)),
            ..hello.clone()
        };
        let mut renew = false;
        let opts = crate::multiaddr::DialOptions {
            proxy: r.setup.proxy.clone(),
            ..Default::default()
        };
        if let Ok(sc) =
            crate::multiaddr::connect_addrs_with(std::slice::from_ref(&base), &cfg, &hello, &opts)
                .await
        {
            let conn = crate::rpc::serve_rpc(sc, Some(svc.clone()), rpc());
            crate::admin::track_conn(&r.admin, &conn, "out");
            manager_add(&mgr, &conn);
            let r2 = r.clone();
            let mut listen = relay_listen(
                conn.clone(),
                relayed.clone(),
                Some(Box::new(move || set_reserved(&r2, i, true))),
            );
            let ended = loop {
                tokio::select! {
                    x = &mut listen => break Some(x),
                    _ = tokio::time::sleep(crate::reach::REACH_TICK) => {
                        if is_public(&r) {
                            listen.abort();
                            break None;
                        }
                    }
                }
            };
            renew = r.admin.relays.lock().unwrap()[i].1 && matches!(ended, Some(Ok(Ok(()))));
            set_reserved(&r, i, false);
            goaway_rpc(
                &conn,
                crate::rpc::GOAWAY_END,
                crate::rpc::DEFAULT_DRAIN_GRACE,
                None,
            );
        }
        if renew {
            wait = RELAY_RETRY_MIN;
            continue;
        }
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(RELAY_RETRY_MAX);
    }
}

/// Checks the reachability when it is due (E1) and keeps the own record and
/// `admin.status` up to date (E4, E5).
async fn reach_loop(r: Arc<Record>, base: Vec<Vec<u8>>, listen: Vec<std::net::SocketAddr>) {
    use crate::reach::*;
    let admin = r.admin.clone();
    let mut last: Option<(std::time::Instant, &'static str)> = None;
    loop {
        tokio::time::sleep(REACH_TICK).await;
        let due = last.is_none_or(|(t, s)| {
            t.elapsed()
                >= if s == REACH_UNKNOWN {
                    REACH_RETRY
                } else {
                    REACH_EVERY
                }
        });
        let conns: Vec<RpcConn> = admin
            .conns
            .lock()
            .unwrap()
            .conns
            .iter()
            .map(|r| r.conn.clone())
            .collect();
        if !due || conns.len() < REACH_HELPERS {
            continue;
        }
        let helpers = nat_helpers(&conns).await;
        if helpers.len() < REACH_HELPERS {
            continue;
        }
        // every helper, so that each candidate finds those that see its IP (J5)
        let helpers = &helpers[..helpers.len().min(REACH_MAX_CANDIDATES)];
        let observed = observed_addrs(helpers).await;
        // forwarded addresses are candidates too (D7)
        let mut cands = base.clone();
        if let Some(m) = &r.mapper {
            cands.extend(m.mapped());
        }
        let x = check_reach(
            helpers,
            &observed,
            &reach_candidates(&cands, &observed, &listen),
        )
        .await;
        *r.direct.lock().unwrap() = reach_record(&base, &x);
        admin.reach.lock().unwrap().0 = x.state;
        publish_record(&r);
        last = Some((std::time::Instant::now(), x.state));
    }
}

/// Listens on `host:port`; with hole punching so that it can dial from the same port (P5).
/// `::` listens only over IPv6, `0.0.0.0` only over IPv4 (PLANUNG J1).
async fn listen_addr(addr: &str, shared: bool) -> std::io::Result<TcpListener> {
    let mut last = std::io::Error::new(std::io::ErrorKind::InvalidInput, "no address");
    for a in tokio::net::lookup_host(addr).await? {
        match crate::punch::listen_tcp(a, shared) {
            Ok(l) => return Ok(l),
            Err(e) => last = e,
        }
    }
    Err(last)
}
