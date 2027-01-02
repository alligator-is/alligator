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
use crate::call_node::{NodeCore, NodeRef};
use crate::config::load_node_config_with;
use crate::connmgr::{
    ConnectError, ConnectOptions, Manager, ManagerOptions, manager_add, manager_close,
    manager_close_wait, manager_drain, manager_say_goaway, manager_set_dial, new_manager,
};
use crate::connmgr_keep::{keep_admin, manager_keep_all};
use crate::dht_switch::{
    NodeDht, active_dht, close_node_dht, dht_runs, dht_services, node_dht_ended,
};
use crate::held_watch::{held_watch_tick, new_held_watch};
use crate::hello::{FEATURE_GUESTS, FEATURE_KEY_SYNC, FEATURE_QUIC, Hello};
use crate::identity::{PeerId, peer_id_text};
use crate::key_share::{key_sweep, meet_keys};
use crate::key_watch::{KeyWatch, key_watch_ended, stop_key_watch};
use crate::limits::{NodeConfig, serve_listener_shared, start_node};
use crate::local::{config_local_path, local_fault, serve_local};
use crate::lookup::announce;
use crate::mdns::{MdnsResponder, MdnsServeOptions, NetKeys, close_mdns, local_ips, serve_mdns};
use crate::node::{node_from_config, node_from_config_with, node_rpc_config};
use crate::node_keys::{SWITCH_AHEAD_MS, SWITCH_CLOCK_MS, active_key, announce_keys};
use crate::pool::pool_all;
use crate::privacy::{ADMIN_PRIVACY_IDS, admin_privacy_methods};
use crate::quic_node::{
    QuicPorts, close_quic_ports, config_dials_quic, listen_quic, new_quic_ports, quic_ports_ended,
    stop_quic_ports,
};
use crate::quic_tls::prepare_quic_tls;
use crate::rpc::{HandlerErrorHook, RpcConfig, RpcConn, ServiceMethod, create_service_with};
use crate::run_keys::{
    close_excluded, key_methods, meet, meet_all, open_conns, run_keys, set_key_calls, watch_keys,
};
use crate::transport::AcceptOptions;

/// What `run_node` adds to the configuration.
#[derive(Default)]
pub struct RunOptions {
    /// The node's own functions and streams (IDs from 8, SPEC 7.1).
    pub methods: Vec<ServiceMethod>,
    /// Reports errors of own handlers (SPEC 6.2, 9.3), e.g. to a log.
    pub on_handler_error: Option<HandlerErrorHook>,
    /// An own token in `held/` ends within 14 days, or has ended; worth a line in the log. Once each.
    pub on_token_ends: Option<crate::held_watch::OnTokenEnds>,
    /// Do not check own results and items against `$describe` (SPEC 9.3; default: check).
    pub skip_output_check: bool,
    /// Decides a redemption of an invitation with `confirm` (PLANUNG EL14): show label,
    /// peer and groups to a human; `true` confirms. `admin.invites.confirm` may decide as
    /// well, the first decision counts; without one it is declined after 110 s.
    pub on_invite: Option<InviteDecider>,
    /// Shorter ping and dead times of the WebSocket listeners (tests, SPEC 3.1).
    pub ws_timers: crate::websocket::WsTimers,
    /// Reports the state of a peer when it changes (connection manager, PLANUNG VM2).
    pub on_peer: Option<crate::connmgr::OnPeer>,
    /// Clock in ms (PLANUNG VM20): waiting times, limits per IP, quiet time of mDNS, records;
    /// default the system clock, for waiting times and limits a monotonic one (CI13).
    pub now: Option<crate::discover::Clock>,
    /// Random numbers in [0, 1) of the connection manager (VM20), e.g. for the ±20 % of the
    /// waiting times; default the system's random source.
    pub random: Option<crate::dial_limits::Random>,
    /// Tests only: also dial loopback addresses from foreign records (SPEC 2 forbids it).
    pub dial_loopback: bool,
    /// Tests only: `$ping` after this long without a message while calls are open (default
    /// 30 s, SPEC 4).
    pub ping_after: Option<std::time::Duration>,
    /// Tests only: mDNS by unicast instead of multicast.
    pub mdns_test: Option<MdnsTest>,
    /// Tests only: the addresses of the own interfaces instead of the real ones (network
    /// change, PLANUNG VM14).
    pub interfaces: Option<Arc<dyn Fn() -> Vec<String> + Send + Sync>>,
    /// Tests only: does the machine still have this address (NW2)?
    pub own_addr: Option<crate::netchange::OwnAddrFn>,
    /// Tests only: read the interfaces this often instead of every 5 s (VM14).
    pub net_tick: Option<std::time::Duration>,
    /// Reports a network change the node acted on (VM14) with the parts reached: record,
    /// reach, pkarr, mdns, relays, keep, punch.
    pub on_net_change: Option<crate::netchange::OnNetChange>,
    /// Tests only: other times of the own DHT; its clock is `now`.
    pub dht_test: crate::dht_node::DhtTest,
    /// Tests only: look at `renewals.key` this often instead of every 10 s; its clock is `now`.
    pub key_tick: Option<std::time::Duration>,
    /// Tests only: which part of its waiting times the node waits before it renews the network key
    /// itself (0 to 1; default random).
    pub key_renew_part: Option<f64>,
    /// Tests only: other times of the Mainline DHT; its clock is `now`.
    pub mainline_test: crate::mainline_node::MainlineTest,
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
    /// The seed file was missing and has just been created: a new peer ID (SPEC 11.4). Worth a
    /// line in the log, e.g. to notice a forgotten volume.
    pub new_key: bool,
    /// Other users of this computer may read the seed file, and whoever has it can pass for this
    /// node (SPEC 11.4). Worth a warning: `chmod 600`. Always `false` under Windows.
    pub seed_readable: bool,
    /// Bound TCP addresses as `host:port` (port 0 in `listen` becomes the real one).
    pub addresses: Vec<String>,
    /// URLs of the WebSocket listeners (`ws://host:port/path`, SPEC 3.1).
    pub web_sockets: Vec<String>,
    /// Bound UDP addresses for QUIC as `host:port` (SPEC 3.2).
    pub quic: Vec<String>,
    /// Path of the local transport, if on (11.1).
    pub local: Option<String>,
    /// What runs besides TCP: `mdns`, `pkarr`, `dht`, `mainline`.
    pub discovery: Vec<String>,
    /// What went wrong when the node handed its entry to the pkarr relays at the start; it tries
    /// again. Worth a line in the log.
    pub pkarr_error: Option<String>,
    /// UDP port of the mDNS answers, if on.
    pub mdns_port: Option<u16>,
    /// UDP port of the own DHT, if on (2.3).
    pub dht_port: Option<u16>,
    /// The UDP port the DHT should have had, if it was not available; worth a line in the log.
    pub dht_port_taken: Option<u16>,
    tasks: Vec<JoinHandle<()>>,
    mdns: Option<MdnsResponder>,
    dht: Option<Arc<NodeDht>>,
    /// looks at `renewals.key` (2.6)
    keys: Option<Arc<KeyWatch>>,
    pub(crate) mainline: Option<Arc<crate::mainline_node::NodeMainline>>,
    mgr: Arc<Manager>,
    /// `limits.closeWaitS`
    close_wait: std::time::Duration,
    /// waits for running calls after `close_node`, then closes the connections
    closing: Mutex<Option<JoinHandle<()>>>,
    /// what a handler gets as `c.node`
    calls: NodeRef,
    punch: Option<Arc<crate::punch::PunchCtx>>,
    parts: Option<Arc<crate::punch::NodeParts>>,
    mapper: Option<Arc<crate::portmap::PortMapper>>,
    /// listening and dialing over QUIC (3.2)
    quic_ports: Arc<QuicPorts>,
    /// the network watch (VM14)
    net: Option<crate::netchange::NetWatcher>,
    /// clock of the connection manager (VM20)
    now: crate::discover::Clock,
    /// last attempt per token at renewing invitation tokens (EL17)
    renew_attempts: Arc<Mutex<std::collections::HashMap<Vec<u8>, u64>>>,
}

/// `node_call`, `node_connect`, `node_conns` and `named_peer` take a [`NodeRef`], so that a handler can
/// call them with `c.node`.
impl std::ops::Deref for RunningNode {
    type Target = NodeRef;
    fn deref(&self) -> &NodeRef {
        &self.calls
    }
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

/// The node dials `peer` itself (12.1, PLANUNG D4): with its own identity and its own tokens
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
/// `held/<token-ref>.root`. The returned connection is admitted at once (EL12). An invitation for
/// an own device is refused, see [`accept_device`].
pub async fn accept_invite(
    n: &RunningNode,
    text: &str,
    back_groups: Option<Vec<String>>,
) -> Result<crate::invites::InviteAccepted, crate::rpc::CallError> {
    accept_as(n, text, back_groups, false, false).await
}

/// Accepts an invitation like [`accept_invite`], and from now on this node takes the key of the
/// network from the inviting node, instead of the one through whom it came in (2.6): for a guest whose
/// inviting node is excluded. A node that renews the key itself refuses.
pub async fn accept_following(
    n: &RunningNode,
    text: &str,
    back_groups: Option<Vec<String>>,
) -> Result<crate::invites::InviteAccepted, crate::rpc::CallError> {
    accept_as(n, text, back_groups, false, true).await
}

/// Accepts an invitation for an own device (EL23): each node takes the other as a device of the same
/// person. It may use all groups of `invite.groups` here from then on and report other devices as
/// lost, so ask before calling this. [`accept_invite`] refuses such an invitation.
pub async fn accept_device(
    n: &RunningNode,
    text: &str,
) -> Result<crate::invites::InviteAccepted, crate::rpc::CallError> {
    accept_as(n, text, None, true, false).await
}

async fn accept_as(
    n: &RunningNode,
    text: &str,
    back_groups: Option<Vec<String>>,
    device: bool,
    follow: bool,
) -> Result<crate::invites::InviteAccepted, crate::rpc::CallError> {
    let Some(p) = n.parts.clone() else {
        return Err(crate::rpc::call_error(
            crate::rpc::CODE_UNREACHABLE,
            Some("node cannot dial"),
        ));
    };
    let setup = p.setup.clone();
    let dial = dial_partser(p);
    crate::invites::accept_invite_with(&setup, &dial, text, back_groups, device, follow).await
}

/// The dialing of `accept_invite`, `accept_device` and `admin.invites.accept`: the preferred connection of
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
                .map_err(|e| match e {
                    // during the waiting time the reason of the last attempt (RF17)
                    ConnectError::Backoff(_, Some(why)) => why.to_string(),
                    e => e.to_string(),
                })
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
    let opts = crate::discover::node_dial_options(p, peer);
    let sc = crate::multiaddr::connect_addrs_with(addrs, &cfg, &hello, &opts).await?;
    Ok(adopt(p, sc))
}

/// A new own connection: serves the node's functions, goes into the pool and shows in
/// `admin.peers` as `out`.
pub(crate) fn adopt(p: &crate::punch::NodeParts, sc: crate::transport::SecureConn) -> RpcConn {
    adopt_idle(p, sc, None)
}

/// `adopt` with another time without use after which the connection closes.
pub(crate) fn adopt_idle(
    p: &crate::punch::NodeParts,
    sc: crate::transport::SecureConn,
    idle: Option<std::time::Duration>,
) -> RpcConn {
    let mut cfg = (p.rpc)();
    cfg.idle_timeout = idle.or(cfg.idle_timeout);
    let conn = crate::rpc::serve_rpc(sc, Some(p.service.clone()), cfg);
    if let Some(peer) = &conn.peer {
        // own connections count for connections and connectionsPerPeer until they end (VM17)
        let release = crate::limits::count_own_conn(&p.shared.gate, peer);
        let c = conn.clone();
        tokio::spawn(async move {
            crate::rpc::rpc_done(&c).await;
            release();
        });
    }
    track_conn(&p.admin, &conn, "out");
    let invites = crate::invites::invite_shared(&p.setup);
    crate::held_watch::present_late(&invites, &conn);
    close_excluded(&p.setup.keys, &conn);
    crate::connmgr::manager_add(&p.mgr, &conn);
    meet(&p.admin, &conn);
    // the manifest is needed anyway; the first message has gone out with `manager_add` (VM21, 5.2)
    let c = conn.clone();
    tokio::spawn(async move {
        let _ = tokio::time::timeout(
            crate::connmgr::CONNECT_TIMEOUT,
            crate::rpc::remote_manifest(&c),
        )
        .await;
    });
    meet_keys(&p.share, &conn);
    sync_soon(p.setup.clone(), p.mgr.clone());
    crate::invites::tell_changed(&invites, std::slice::from_ref(&conn));
    conn
}

/// The preferred connection of the node to `peer` (12.1, PLANUNG VM2): an open one, also one
/// the peer dialed or one over a relay, otherwise it collects addresses (the hints in
/// `o.addrs` and the sources of node.json, 4f.3) and dials once, also when several ask at
/// the same time. `ConnectError::NoAddress` when no source knows an address,
/// `ConnectError::Backoff` during the waiting time after a failed setup (VM8),
/// `ConnectError::Limit` when the node's own limits allow no attempt (VM17).
pub async fn node_connect(
    n: &NodeRef,
    peer: &PeerId,
    o: &ConnectOptions,
) -> Result<RpcConn, ConnectError> {
    match &n.0 {
        Some(core) => crate::connmgr::manager_connect(&core.mgr, peer, o).await,
        None => Err(ConnectError::Closed),
    }
}

/// `node_connect` and a call by name. After 421 (the handler did not run) it repeats the call over
/// another connection, for at most `o.timeout` since the first 421 (VM16). After 502 (the connection was
/// lost, the handler may have run) it repeats once, only if the method is described as
/// `"idempotent": true`.
pub async fn node_call(
    n: &NodeRef,
    peer: &PeerId,
    name: &str,
    args: Vec<crate::cbor::Value>,
    o: &ConnectOptions,
) -> Result<crate::cbor::Value, crate::rpc::CallError> {
    match &n.0 {
        Some(core) => crate::connmgr::manager_call(&core.mgr, peer, name, args, o).await,
        None => Err(crate::rpc::call_error(
            crate::rpc::CODE_UNREACHABLE,
            Some(crate::call_node::NO_NODE),
        )),
    }
}

/// Looks for the signed address record of `peer` in the own DHT (2.4) and nowhere else, at most
/// 10 s; `None`: not found. Fails if `"dht"` is off in node.json. To connect you do not need it:
/// `node_connect` asks the DHT by itself.
pub async fn node_dht_lookup(n: &RunningNode, peer: &PeerId) -> Result<Option<Vec<u8>>, String> {
    let d = n.dht.as_ref().ok_or("\"dht\" is off in node.json")?;
    Ok(crate::dht_lookup::dht_lookup(&active_dht(d).service, peer, None).await)
}

/// State of the own DHT as in `admin.status` (2.4); `None`: `"dht"` is off in node.json.
pub fn node_dht_status(n: &RunningNode) -> Option<crate::dht_run::DhtRunStatus> {
    let active = n.dht.as_deref().map(active_dht)?;
    Some(crate::dht_run::dht_run_status(&active))
}

/// Takes a signed address record (2), e.g. one the application got from another node, into
/// the address book of the node. A newer one (`seq`) lifts a running waiting time of its peer
/// (PLANUNG VM8). Returns the result of storing: `ok`, `known`, `old` or the reason.
pub fn node_add_record(n: &RunningNode, rec: &[u8]) -> String {
    let Some(p) = &n.parts else {
        return "closed".into();
    };
    let now = (n.now)();
    let mut book = p.setup.lookup.book.lock().unwrap();
    crate::addrrecord::put_address_record(&mut book, rec, now)
        .0
        .code()
        .into()
}

/// All open connections of the node to `peer`, also those being closed (for tools and
/// tests; 5.2 leaves one).
pub fn node_conns(n: &NodeRef, peer: &PeerId) -> Vec<RpcConn> {
    match &n.0 {
        Some(core) => crate::connmgr::manager_conns(&core.mgr, peer),
        None => Vec::new(),
    }
}

/// Tries a direct connection to the peer of a connection over a relay (12.4, PLANUNG P8);
/// needs `"nat"` and a listener for TCP or QUIC. On success the relayed connection is closed gently.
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

/// Name prefixes that belong to the node itself (SPEC 7.1): own methods must not use them.
pub const NODE_PREFIXES: [&str; 2] = ["admin.", "node."];

/// Starts the node described by `path` and returns when it listens everywhere.
pub async fn run_node(path: &Path, opts: RunOptions) -> Result<RunningNode, String> {
    for m in &opts.methods {
        if let Some(p) = NODE_PREFIXES.iter().find(|p| m.name.starts_with(*p)) {
            return Err(format!(
                "method {}: the prefix {p} belongs to the node (SPEC 7.1)",
                m.name
            ));
        }
    }
    let loaded = load_node_config_with(path, true).map_err(|e| e.to_string())?;
    let c = loaded.config.clone();
    // who calls a relay with guests uses the fixed ID (RF2)
    let observed = crate::nat::NAT_OBSERVED_ID;
    if let Some(m) = opts.methods.iter().find(|m| m.id == observed)
        && c.relay_guests
    {
        return Err(format!(
            "method {}: ID {observed} belongs to node.nat.observed at a relay with guests (SPEC 12.3)",
            m.name
        ));
    }
    let setup = Arc::new(match &opts.now {
        Some(now) => node_from_config_with(&loaded, now_ms(), now.clone())?,
        None => node_from_config(&loaded, now_ms())?,
    });
    let guests = if c.relay_guests { FEATURE_GUESTS } else { 0 };
    let dials_quic = config_dials_quic(&c); // with "connect": false it is for hints
    if dials_quic {
        prepare_quic_tls();
    }
    let quic = if dials_quic { FEATURE_QUIC } else { 0 };
    let features = c.metadata as u64 | guests | FEATURE_KEY_SYNC | quic;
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
        setup.admin.lock().unwrap().conns = Some(Arc::new(move || open_conns(&a)));
    }
    let keys = run_keys(&setup, &admin, &c, opts.key_renew_part)?;
    let opts_ws_timers = opts.ws_timers;
    let find = Arc::new(crate::discover::node_find_settings(&c, &opts));
    // waiting times and limits monotonic (CI13); records keep the system clock (`find.now`)
    let clock: crate::discover::Clock =
        (opts.now.clone()).unwrap_or_else(|| Arc::new(crate::clock::monotonic_now));
    let mdns_bind = opts.mdns_test.as_ref().and_then(|m| m.bind);
    // the own methods get the node with each call, as soon as it runs (SA1)
    let (ready, slot) = tokio::sync::watch::channel(None);
    let turns = Default::default();
    let with_node = |m| crate::call_node::method_with_node(m, &slot, &turns);
    let mut methods: Vec<_> = opts.methods.into_iter().map(with_node).collect();
    let net_opts = crate::netchange::NetWatchOptions {
        interfaces: opts.interfaces,
        own_addr: opts.own_addr,
        tick: opts.net_tick,
        clock: Some(clock.clone()),
        on_change: opts.on_net_change,
    };
    // asked again at once after a network change (VM22), only with mdns.ask
    let mdns_quiet = find.mdns.then(|| find.quiet.clone());
    methods.extend(admin_methods(&admin, ADMIN_IDS));
    methods.extend(admin_write_methods(&setup, ADMIN_WRITE_IDS));
    methods.extend(admin_privacy_methods(&setup, &admin, ADMIN_PRIVACY_IDS));
    // .accept dials with the node's parts, which exist only after the service (D4)
    // weak: the parts hold the service with its methods (ML14)
    let parts_cell: Arc<std::sync::OnceLock<std::sync::Weak<crate::punch::NodeParts>>> =
        Arc::default();
    let cell = parts_cell.clone();
    let dial: crate::invites::InviteDial = Arc::new(move |peer, addrs| {
        let p = cell.get().and_then(std::sync::Weak::upgrade);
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
        // load reports only on request of the node (12.5, 13.2)
        let a = admin.clone();
        let open = move || {
            let calls = |c: &RpcConn| crate::rpc::load_calls(c) as u64;
            open_conns(&a).iter().map(calls).sum()
        };
        let meter = crate::load::LoadMeter::new(
            c.hw.clone(),
            crate::config::limit(&c.limits, "inboundCalls") as u64,
            open,
        );
        methods.extend(crate::load::load_methods(Arc::new(meter)));
    }
    // what the relay and the dialbacks count, so that the node can remove what is over (13.3)
    let relay = crate::relay::relay_state(crate::guests::GUEST_LIMITS);
    let dialbacks = Arc::new(Mutex::new(crate::nat::Dialbacks::default()));
    if c.relay_serve {
        // relay for others, only on request (12.3, 13.2)
        methods.extend(crate::relay::relay_methods_of(relay.clone()));
    }
    if !c.forward.is_empty() {
        // port forwarding to the named targets (12.6)
        methods.extend(crate::forward::forward_methods(&c.forward));
    }
    let listens = !setup.listen.is_empty() || dials_quic && !setup.quic_listen.is_empty();
    let punch = (c.nat.punch && listens).then(|| Arc::new(crate::punch::PunchCtx::default()));
    // reachability help for other nodes, each part only if switched on (12.2, PLANUNG Y2)
    methods.extend(
        crate::nat::nat_methods_of(setup.handshake, dialbacks.clone(), dials_quic)
            .into_iter()
            .filter(|m| match m.name.as_str() {
                "node.nat.observed" => c.nat.observe,
                _ => c.nat.dialback,
            }),
    );
    if let Some(p) = &punch {
        // hole punching over a relay (12.4, PLANUNG P1)
        methods.extend(crate::punch::punch_methods(p.clone()));
    }
    // holding connections without bytes (PLANUNG VM10): at most limits.holds in the node
    let holds = crate::hold::create_holds(crate::config::limit(&c.limits, "holds") as usize);
    methods.extend(crate::hold::hold_methods(&holds, crate::hold::HOLD_ID));
    methods.extend(key_methods(&keys));
    let a = Arc::downgrade(&admin);
    let run: crate::dht_node::DhtOf = Arc::new(move || a.upgrade()?.dht.get().cloned());
    // "verify": the contacts of the DHT show each other a token (2.3)
    let dials_per_ip = crate::config::limit(&c.limits, "dialsPerIp") as usize;
    let check_limits = crate::dial_limits::create_dial_limits(
        crate::dht_check::DHT_CHECKS,
        dials_per_ip,
        Arc::new(crate::clock::monotonic_now),
    );
    let of = run.clone();
    let join = crate::dht_join::node_dht_join(
        setup.access.clone(),
        Arc::new(move || of().map(|d| dht_services(&d)).unwrap_or_default()),
        parts_cell.clone(),
        check_limits.clone(),
    );
    if c.dht.on {
        let ids = crate::dht_node::DHT_IDS;
        methods.extend(crate::dht_node::dht_methods(run, ids));
        if c.dht.verify {
            methods.push(crate::dht_join::dht_join_method(join.clone(), ids.join));
        }
    }
    // a guest of the relay asks for its own address before it punches (RF2)
    let guests: &[u64] = match (c.relay_guests, c.nat.observe) {
        (true, true) => &[crate::relay::RELAY_CONNECT_ID, observed],
        (true, false) => &[crate::relay::RELAY_CONNECT_ID],
        _ => &[],
    };
    let svc = create_service_with(methods, guests).map_err(|e| e.to_string())?;
    set_key_calls(&keys, &svc, &c);

    let random = opts
        .random
        .clone()
        .unwrap_or_else(|| Arc::new(crate::dial_limits::system_random));
    // own tokens: read again from held/, reported before they end (PLANUNG SA2)
    let held = Arc::new(new_held_watch(
        &setup,
        find.now.clone(),
        opts.on_token_ends.clone(),
    ));
    let _ = admin.held.set(held.clone());
    let mgr = new_manager(
        id.peer_id.clone(),
        ManagerOptions {
            on_peer: opts.on_peer,
            now: Some(clock.clone()),
            random: Some(random.clone()),
            seq_of: Some({
                let (setup, now) = (setup.clone(), find.now.clone());
                Arc::new(move |peer: &PeerId| {
                    let mut book = setup.lookup.book.lock().unwrap();
                    crate::addrrecord::get_address_record(&mut book, peer, now()).map(|r| r.1.seq)
                })
            }),
            // "connect": false: no search, only the application's hints (VM19)
            search: Some(c.connect.is_some()),
            // hole punching by itself over a relay (VM7): "nat" and "connect" both allow it
            punch: crate::connmgr_punch::manager_punch(&punch, &c),
            no_token: Some(Arc::new({
                let held = held.clone();
                move |peer: &PeerId| crate::held_watch::missing_token(&held, peer)
            })),
        },
    );
    // kept peers (VM18): `keep` in admin.peers, their state in admin.status
    let keep = c.connect.as_ref().map(|k| k.keep.clone());
    keep_admin(&admin, &mgr, keep.as_ref().is_some_and(|k| !k.is_empty()));
    let _ = admin.manager.set(Arc::downgrade(&mgr)); // for admin.privacy.*
    crate::peers::manager_tickets(&mgr, keep.as_deref().unwrap_or_default(), &c.peers);
    // own dialing: concurrent attempts and attempts per target IP (VM17)
    let dial_limits = crate::dial_limits::create_dial_limits(
        crate::config::limit(&c.limits, "dials") as usize,
        dials_per_ip,
        clock,
    );
    let heard = Arc::new(crate::reach::ReachHeard::default());
    let rpc = {
        let (setup, hook, skip) = (setup.clone(), opts.on_handler_error, opts.skip_output_check);
        let h = heard.clone();
        let hear = Arc::new(move |p: &PeerId, quic: bool| crate::reach::reach_heard(&h, p, quic))
            as crate::rpc::HeardFn;
        let ping_after = opts.ping_after;
        Arc::new(move || {
            let base = node_rpc_config(&setup);
            RpcConfig {
                on_handler_error: hook.clone(),
                check_output: !skip,
                heard: Some(hear.clone()),
                ping_after: ping_after.or(base.ping_after),
                ..base
            }
        }) as Arc<dyn Fn() -> RpcConfig + Send + Sync>
    };
    let on_conn = {
        let (admin, mgr, setup) = (admin.clone(), mgr.clone(), setup.clone());
        let share = keys.share.clone();
        Arc::new(move |conn: RpcConn| {
            track_conn(&admin, &conn, "in");
            let invites = crate::invites::invite_shared(&setup);
            crate::held_watch::present_late(&invites, &conn);
            close_excluded(&setup.keys, &conn);
            manager_add(&mgr, &conn);
            meet_keys(&share, &conn);
            sync_soon(setup.clone(), mgr.clone());
            crate::invites::tell_changed(&invites, std::slice::from_ref(&conn));
            meet(&admin, &conn);
        }) as Arc<dyn Fn(RpcConn) + Send + Sync>
    };
    let node_cfg = || NodeConfig {
        handshake: setup.handshake,
        accept: AcceptOptions::default(),
        hello: Hello {
            features,
            ..Hello::default()
        },
        limits: setup.limits,
        rpc: rpc.clone(),
        on_conn: Some(on_conn.clone()),
    };

    let names = Arc::new(crate::call_node::Names {
        peers: crate::peers::peer_names(&c.peers),
        ..Default::default()
    });
    let mut n = RunningNode {
        peer_id: id.peer_id.clone(),
        peer: peer_id_text(&id.peer_id),
        new_key: loaded.new_key,
        seed_readable: loaded.seed_readable,
        addresses: Vec::new(),
        web_sockets: Vec::new(),
        quic: Vec::new(),
        local: None,
        discovery: Vec::new(),
        pkarr_error: None,
        tasks: Vec::new(),
        mdns_port: None,
        dht_port: None,
        dht_port_taken: None,
        mdns: None,
        dht: None,
        keys: None,
        mainline: None,
        mgr: mgr.clone(),
        close_wait: std::time::Duration::from_secs(
            crate::config::limit(&c.limits, "closeWaitS") as u64
        ),
        closing: Mutex::default(),
        calls: NodeRef(Some(NodeCore {
            mgr: mgr.clone(),
            names: names.clone(),
        })),
        punch: punch.clone(),
        parts: None,
        mapper: None,
        quic_ports: new_quic_ports(*setup.handshake.seed),
        net: None,
        now: find.now.clone(),
        renew_attempts: Arc::default(),
    };
    let dir = path.parent().unwrap_or(Path::new("."));
    let started: Result<(), String> = async {
        if let Some(p) = config_local_path(&c.local, &id.peer_id, dir)? {
            n.tasks.push(
                serve_local(&p, svc.clone(), node_cfg())
                    .map_err(|e| format!("local transport {p}: {}", local_fault(&p, &e)))?,
            );
            n.local = Some(p);
        }
        let mut first = None;
        // where the UDP sockets are: with WebSocket, so that a node only on loopback stays there
        // (ML13)
        let mut ips = Vec::new();
        // one gate for all TCP listeners and the connections of the hole punching (P6)
        let tcp = start_node(svc.clone(), node_cfg());
        for addr in &setup.listen {
            let ln = crate::punch::listen_addr(addr, punch.is_some())
                .await
                .map_err(|e| format!("listen {addr}: {e}"))?;
            let bound = ln.local_addr().map_err(|e| e.to_string())?;
            first.get_or_insert(bound);
            ips.push(bound.ip());
            n.addresses.push(bound.to_string());
            if let Some(p) = &punch {
                p.listen.lock().unwrap().tcp.push(bound);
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
                ips.push(bound.ip());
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
        // QUIC (3.2) with the same gate too
        let (mut quic, mut quic_shares) = (Vec::new(), Vec::new());
        for addr in &setup.quic_listen {
            let (at, dht) = listen_quic(&n.quic_ports, addr, tcp.clone())
                .await
                .map_err(|e| format!("listen {addr} (UDP): {e}"))?;
            ips.push(at.ip());
            n.quic.push(at.to_string());
            quic.push(at);
            quic_shares.push((at, dht));
        }
        if let (Some(p), true) = (&punch, dials_quic) {
            p.listen.lock().unwrap().quic = quic.clone();
        }
        let parts = Arc::new(crate::punch::NodeParts {
            setup: setup.clone(),
            service: svc.clone(),
            rpc: rpc.clone(),
            admin: admin.clone(),
            mgr: mgr.clone(),
            shared: tcp.clone(),
            features,
            share: keys.share.clone(),
            dial_limits: dial_limits.clone(),
            quic: dials_quic.then(|| n.quic_ports.clone()),
        });
        {
            // what the manager dials with (finding addresses, 4f.3); weak, the parts hold
            // the manager
            let weak = Arc::downgrade(&parts);
            manager_set_dial(
                &mgr,
                Arc::new(move |peer, hints, how| {
                    let (weak, find) = (weak.clone(), find.clone());
                    Box::pin(async move {
                        let p = weak.upgrade().ok_or(ConnectError::Closed)?;
                        let sc = crate::discover::node_find(&p, &find, peer, hints, how).await?;
                        Ok(adopt(&p, sc))
                    })
                }),
            );
        }
        if let Some(p) = &punch {
            let _ = p.node.set(Arc::downgrade(&parts));
        }
        let _ = parts_cell.set(Arc::downgrade(&parts));
        n.parts = Some(parts.clone());
        // counters per IP go once they limit nothing any more (13.3); those of the gate go with
        // its listeners, those of the DHT with its service
        let (brake, punch) = (setup.invite_brake.clone(), punch.clone());
        let (access, tried) = (setup.access.clone(), Arc::downgrade(&mgr));
        n.tasks.push(tokio::spawn(crate::limits::counter_sweep(
            crate::limits::COUNTER_SWEEP,
            move || {
                let now = std::time::Instant::now();
                for d in [&dial_limits, &check_limits] {
                    crate::dial_limits::sweep_dial_limits(d);
                }
                if let Some(m) = tried.upgrade() {
                    crate::connmgr::sweep_tcp_first(&m);
                }
                crate::invite_redeem::sweep_invite_brake(&brake, now);
                crate::relay::sweep_relay(&relay, now);
                crate::nat::sweep_dialbacks(&dialbacks, now);
                if let Some(p) = &punch {
                    crate::punch::sweep_punch(p, now);
                }
                crate::authorizer::sweep_busy_checks(&access.authorizer.lock().unwrap(), now);
            },
        )));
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
                key_sweep(&parts.share, crate::clock::monotonic_now());
            }
        }));
        // reachability (12.2, PLANUNG E1–E5): only with connections, otherwise 0 bytes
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
        *admin.listen.lock().unwrap() = crate::invites::listen_multiaddrs(&bound, &quic);
        let base = announce(&setup.lookup);
        *admin.reach.lock().unwrap() = (crate::reach::REACH_UNKNOWN, base.clone());
        let record = Arc::new(crate::run_reach::Record {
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
            random: random.clone(),
        });
        // own DHT (2.3, 2.4): with "dht": false no UDP socket; weak, the admin state holds it
        let (a, lookup) = (Arc::downgrade(&admin), setup.lookup.clone());
        // under which keys the node shows itself, around a switch under both (2.6)
        let k_nets = |keep: u64, ahead: u64| -> NetKeys {
            let keys = setup.keys.clone();
            Arc::new(move || announce_keys(&keys, keep, ahead))
        };
        let of = setup.keys.clone();
        let weak_key: crate::mainline_node::WeakKey =
            Arc::new(move || crate::config_mainline::is_weak_app_key(&active_key(&of)));
        let dht = crate::dht_node::NodeDhtOptions {
            path,
            announce: Arc::new(move || announce(&lookup)),
            k_nets: k_nets(SWITCH_CLOCK_MS, SWITCH_AHEAD_MS),
            reach: Arc::new(move || {
                let unknown = crate::reach::REACH_UNKNOWN;
                a.upgrade().map_or(unknown, |a| a.reach.lock().unwrap().0)
            }),
            verify: crate::dht_join::dht_verify_options(&join),
            now: opts.now.clone(),
            random: random.clone(),
            test: opts.dht_test,
            quic: quic_shares,
        };
        n.dht = crate::dht_node::start_node_dht(&c, id, &bound, &ips, dht)?;
        let mut udp = Vec::new();
        if let Some(d) = &n.dht {
            // the port is the same under every key
            let s = active_dht(d).service.clone();
            (n.dht_port, n.dht_port_taken) = (Some(s.port), s.port_taken);
            n.discovery.push("dht".into());
            // forwarded like the TCP port (PLANUNG DU11)
            if c.dht.mode != "client" && (!ports.is_empty() || bound.is_empty()) {
                udp.push(s.port);
            }
            let _ = admin.dht.set(d.clone());
            let _ = admin.weak_key.set(weak_key.clone());
            let a = Arc::downgrade(&admin);
            let _ = d.started.set(Box::new(move |r| {
                if let Some(a) = a.upgrade() {
                    meet_all(&a, r);
                }
            }));
            dht_runs(d).iter().for_each(|r| meet_all(&admin, r));
        }
        // Mainline DHT (2.5): with "mainline": false no UDP socket and no DNS question
        let lookup = setup.lookup.clone();
        let mainline = crate::mainline_node::NodeMainlineOptions {
            path,
            announce: Arc::new(move || announce(&lookup)),
            k_nets: k_nets(0, SWITCH_AHEAD_MS),
            weak_key,
            now: opts.now.clone(),
            random: random.clone(),
            test: opts.mainline_test,
        };
        n.mainline = crate::mainline_node::start_node_mainline(&c, id, &ips, mainline)?;
        if let Some(m) = &n.mainline {
            n.discovery.push("mainline".into());
            let _ = admin.mainline.set(m.clone());
        }
        if let Some(m) = &record.mapper {
            n.mapper = Some(m.clone());
            let ports = ports.clone();
            // like the TCP ports only for IPv4 (PLANUNG J4)
            let mut quic_ports: Vec<u16> = Vec::new();
            for a in quic.iter().filter(|a| a.is_ipv4()) {
                if !quic_ports.contains(&a.port()) {
                    quic_ports.push(a.port());
                }
            }
            let task = crate::portmap::port_map_loop(m.clone(), ports, quic_ports, udp);
            n.tasks.push(tokio::spawn(task));
        }
        let recheck = Arc::new(tokio::sync::Notify::new());
        n.tasks.push(tokio::spawn(crate::run_reach::reach_loop(
            record.clone(),
            base,
            bound,
            quic,
            heard.clone(),
            recheck.clone(),
        )));
        // relays (12.3, PLANUNG U1–U6): a reservation at each, not while public
        *admin.relays.lock().unwrap() = c.relay_use.iter().map(|t| (t.clone(), false)).collect();
        // the connection to the relay from the manager (4f.5), like dialing over it (VM6c);
        // started once the manager can dial
        let mut relays = None;
        if !record.relays.is_empty() {
            let (tasks, wake) =
                crate::run_reach::start_relays(&record, svc.clone(), node_cfg(), &mgr, &keys.share);
            n.tasks.extend(tasks);
            relays = Some(wake);
        }
        if let (true, Some(bound)) = (c.mdns.answer, first) {
            let ip = bound.ip().to_string();
            let r = serve_mdns(MdnsServeOptions {
                k_nets: k_nets(SWITCH_CLOCK_MS, SWITCH_CLOCK_MS),
                peer: id.peer_id.clone(),
                tcp_port: bound.port(),
                ips: Arc::new(move || local_ips(&ip)),
                bind: mdns_bind,
                now: Some(setup.keys.now.clone()),
            })
            .await
            .map_err(|e| format!("mDNS: {e}"))?;
            n.mdns_port = Some(r.addr.port());
            n.mdns = Some(r);
            n.discovery.push("mdns".into());
        }
        let mut pkarr = None;
        if !c.pkarr.is_empty() {
            let (task, again, error) =
                crate::run_reach::start_pkarr(setup.clone(), c.pkarr.clone()).await;
            n.pkarr_error = error;
            n.tasks.push(task);
            pkarr = Some(again);
            n.discovery.push("pkarr".into());
        }
        held_watch_tick(&held);
        n.keys = Some(watch_keys(
            &keys,
            &admin,
            path,
            pkarr.clone(),
            opts.key_tick,
        ));
        // network change (VM14): interfaces every 5 s, without traffic; what is off stays
        // quiet. Every connection the manager gets goes to the watch.
        let net_parts = crate::netchange::NetParts {
            mgr: mgr.clone(),
            lookup: setup.lookup.clone(),
            admin: admin.clone(),
            now: n.now.clone(),
            reach: Arc::new(move || recheck.notify_one()),
            pkarr,
            mdns: n.mdns.is_some(),
            mdns_quiet,
            relays,
        };
        let net = crate::netchange::start_net_watch(net_parts, net_opts);
        let _ = mgr.net_conn.set(crate::netchange::net_watch_hook(&net));
        // e.g. to a relay, open before the watch (NW6)
        for c in crate::pool::pool_all(&mgr.pool) {
            crate::netchange::net_watch_conn(&net, &c);
        }
        n.net = Some(net);
        // kept peers (VM9): set up now and held
        manager_keep_all(&mgr, keep.as_deref().unwrap_or_default());
        Ok(())
    }
    .await;
    match started {
        Ok(()) => {
            ready.send_replace(Some((Arc::downgrade(&mgr), names)));
            Ok(n)
        }
        Err(e) => {
            close_node(&n);
            drop(ready); // calls that waited for the node go on without it
            Err(e)
        }
    }
}

/// Reachability of the running node (12.2, E5): `public`, `private` or `unknown`.
pub fn node_reach(n: &RunningNode) -> &'static str {
    n.parts.as_ref().map_or(crate::reach::REACH_UNKNOWN, |p| {
        p.admin.reach.lock().unwrap().0
    })
}

/// Stops listening and closes all open connections: running calls of the application may
/// finish, at most `limits.closeWaitS`, and meanwhile their handlers may still call other nodes
/// (SPEC 6.6, PLANUNG KP3). Returns at once; `stop_node` waits. A program that ends right after this
/// call may be too fast: over QUIC the others then only notice later that it is gone.
pub fn close_node(n: &RunningNode) {
    if let Some(w) = &n.net {
        crate::netchange::stop_net_watch(w);
    }
    for t in &n.tasks {
        t.abort();
    }
    stop_quic_ports(&n.quic_ports);
    if let Some(m) = &n.mdns {
        close_mdns(m);
    }
    if let Some(w) = &n.keys {
        stop_key_watch(w);
    }
    let mut closing = n.closing.lock().unwrap();
    if closing.as_ref().is_some_and(|t| !t.is_finished()) {
        return;
    }
    let (mgr, dht, mainline) = (n.mgr.clone(), n.dht.clone(), n.mainline.clone());
    let quic = n.quic_ports.clone();
    // only then: until here the handlers may still look for other nodes
    let end = move |wait| {
        if let Some(d) = &dht {
            close_node_dht(d);
        }
        if let Some(m) = &mainline {
            crate::mainline_run::close_mainline_run(&m.run);
        }
        manager_close(&mgr, wait);
        close_quic_ports(&quic);
    };
    match tokio::runtime::Handle::try_current() {
        Ok(rt) if manager_say_goaway(&n.mgr) => {
            let until = tokio::time::Instant::now() + n.close_wait;
            let mgr = n.mgr.clone();
            *closing = Some(rt.spawn(async move {
                manager_drain(&mgr, until).await;
                end(until.saturating_duration_since(tokio::time::Instant::now()));
            }));
        }
        _ => end(n.close_wait),
    }
}

/// Like `close_node`, waits until the connections are closed and the ports free, then deletes the
/// forwardings of `"portMapping"` at the router (D7).
pub async fn stop_node(n: &RunningNode) {
    close_node(n);
    let closing = n.closing.lock().unwrap().take();
    if let Some(t) = closing {
        let _ = t.await;
    }
    manager_close_wait(pool_all(&n.mgr.pool)).await;
    // ended tasks let go of their sockets a moment later (ML14)
    let ended = || {
        n.tasks.iter().all(|t| t.is_finished())
            && n.keys.as_deref().is_none_or(key_watch_ended)
            && n.dht.as_deref().is_none_or(node_dht_ended)
            && quic_ports_ended(&n.quic_ports)
            && (n.mainline.as_ref())
                .is_none_or(|m| crate::mainline_service::mainline_ended(&m.run.service))
    };
    let _ = tokio::time::timeout(crate::connmgr::CLOSE_NODE_WAIT, async {
        while !ended() {
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        }
    })
    .await;
    if let Some(m) = &n.mapper {
        crate::portmap::port_map_release(m).await;
    }
}
