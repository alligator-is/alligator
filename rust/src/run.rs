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
    /// Reports the state of a peer when it changes (connection manager, PLANUNG VM2).
    pub on_peer: Option<crate::connmgr::OnPeer>,
}

/// A running node; `close_node` stops it.
pub struct RunningNode {
    pub peer_id: PeerId,
    /// Peer-ID in text form (11.2).
    pub peer: String,
    /// Bound TCP addresses as `host:port` (port 0 in `listen` becomes the real one).
    pub addresses: Vec<String>,
    /// Path of the local transport, if on (11.1).
    pub local: Option<String>,
    /// What runs besides TCP: `mdns`, `pkarr`.
    pub discovery: Vec<String>,
    tasks: Vec<JoinHandle<()>>,
    mdns: Option<MdnsResponder>,
    mgr: Arc<Manager>,
    punch: Option<Arc<crate::punch::PunchCtx>>,
    parts: Option<Arc<crate::punch::NodeParts>>,
    mapper: Option<Arc<crate::portmap::PortMapper>>,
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

async fn dial_parts(
    p: &crate::punch::NodeParts,
    peer: &PeerId,
    addrs: &[Vec<u8>],
) -> Result<RpcConn, crate::multiaddr::DialError> {
    let hello = crate::punch::own_hello(p);
    let cfg = crate::HandshakeConfig {
        remote: Some(peer),
        ..p.setup.handshake
    };
    let mgr = p.mgr.clone();
    let relay: crate::multiaddr::RelayFn = Arc::new(move |base, relay| {
        let mgr = mgr.clone();
        Box::pin(async move { crate::connmgr::manager_relay(&mgr, base, relay).await })
    });
    let opts = crate::multiaddr::DialOptions {
        tokens: p.setup.admin.lock().unwrap().held.clone(),
        relay: Some(relay),
        ..Default::default()
    };
    let sc = crate::multiaddr::connect_addrs_with(addrs, &cfg, &hello, &opts).await?;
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
    Ok(conn)
}

/// The preferred connection of the node to `peer` (13.1, PLANUNG VM2): an open one, also one
/// the peer dialed or one over a relay, otherwise it dials the hints in `o.addrs` once, also
/// when several ask at the same time.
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
    let admin = create_admin(
        id.peer_id.clone(),
        setup.handshake.profile,
        c.metadata,
        Some(setup.audit.clone()),
    );
    let mut methods = opts.methods;
    methods.extend(admin_methods(&admin, ADMIN_IDS));
    methods.extend(admin_write_methods(&setup, ADMIN_WRITE_IDS));
    methods.extend(admin_privacy_methods(&setup, &admin, ADMIN_PRIVACY_IDS));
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
        let (admin, mgr) = (admin.clone(), mgr.clone());
        Arc::new(move |conn: RpcConn| {
            track_conn(&admin, &conn, "in");
            manager_add(&mgr, &conn);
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
        local: None,
        discovery: Vec::new(),
        tasks: Vec::new(),
        mdns: None,
        mgr: mgr.clone(),
        punch: punch.clone(),
        parts: None,
        mapper: None,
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
            // what the manager dials with; weak, the parts hold the manager
            let weak = Arc::downgrade(&parts);
            manager_set_dial(
                &mgr,
                Arc::new(move |peer, addrs| {
                    let weak = weak.clone();
                    Box::pin(async move {
                        let p = weak.upgrade().ok_or(ConnectError::Closed)?;
                        dial_parts(&p, &peer, &addrs)
                            .await
                            .map_err(|e| ConnectError::Dial(Arc::new(e)))
                    })
                }),
            );
        }
        if let Some(p) = &punch {
            let _ = p.node.set(parts.clone());
        }
        n.parts = Some(parts);
        // reachability (13.2, PLANUNG E1–E5): only with connections, otherwise 0 bytes
        let ports: Vec<u16> = n
            .addresses
            .iter()
            .filter_map(|a| a.parse::<std::net::SocketAddr>().ok())
            .map(|a| a.port())
            .collect();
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
            .push(tokio::spawn(reach_loop(record.clone(), base, ports)));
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
        if let (true, Some(bound)) = (c.mdns, first) {
            let ip = bound.ip().to_string();
            let r = serve_mdns(MdnsServeOptions {
                k_net: net_key(&c.app_key),
                peer: id.peer_id.clone(),
                tcp_port: bound.port(),
                ips: Arc::new(move || local_ips(&ip)),
                bind: None,
            })
            .await
            .map_err(|e| format!("mDNS: {e}"))?;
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
        let held = r.setup.admin.lock().unwrap().held.clone();
        let hello = Hello {
            token_refs: crate::access::token_refs_of(&held),
            ..hello.clone()
        };
        let mut renew = false;
        if let Ok(sc) =
            crate::multiaddr::connect_addrs(std::slice::from_ref(&base), &cfg, &hello).await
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
async fn reach_loop(r: Arc<Record>, base: Vec<Vec<u8>>, ports: Vec<u16>) {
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
        let observed = observed_addrs(&helpers[..REACH_HELPERS]).await;
        // forwarded addresses are candidates too (D7)
        let mut cands = base.clone();
        if let Some(m) = &r.mapper {
            cands.extend(m.mapped());
        }
        let x = check_reach(&helpers, &reach_candidates(&cands, &observed, &ports)).await;
        *r.direct.lock().unwrap() = reach_record(&base, &x);
        admin.reach.lock().unwrap().0 = x.state;
        publish_record(&r);
        last = Some((std::time::Instant::now(), x.state));
    }
}

/// Listens on `host:port`; with hole punching so that it can dial from the same port (P5).
async fn listen_addr(addr: &str, shared: bool) -> std::io::Result<TcpListener> {
    if !shared {
        return TcpListener::bind(addr).await;
    }
    let mut last = std::io::Error::new(std::io::ErrorKind::InvalidInput, "no address");
    for a in tokio::net::lookup_host(addr).await? {
        match crate::punch::listen_tcp(a) {
            Ok(l) => return Ok(l),
            Err(e) => last = e,
        }
    }
    Err(last)
}
