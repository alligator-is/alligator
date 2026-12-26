//! `node.dht.join` (SPEC 2.3, PLANUNG DH14): two nodes with `"verify"` show each other over a direct
//! connection that they hold a token with the right to it. Same behaviour as `js/src/dht-join.ts`
//! and `go/dht_join.go`.
//!
//! - The callee looks at the tokens of the caller, then calls `node.dht.join` on the same
//!   connection itself, and answers `null` after that. So one call verifies both sides.
//! - Whoever has a call of its own open on this connection answers without calling back: there is
//!   no loop, and two that check each other at the same time do not wait for each other.

use std::collections::HashMap;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use crate::access::Access;
use crate::authorizer::{authorizer_version, peer_token_count, token_grant, token_grant_holds};
use crate::cbor::Value;
use crate::dht_service::{DhtService, now};
use crate::dht_table::DhtNode;
use crate::dht_verify::{DhtGrant, DhtVerifyOptions, dht_grant};
use crate::dial_limits::{DialLimits, take_dial_ip};
use crate::goaway::rpc_draining;
use crate::identity::PeerId;
use crate::limits::own_conn_allowed;
use crate::nat::socket_multiaddr;
use crate::pool::pool_peek;
use crate::punch::NodeParts;
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_FORBIDDEN, CODE_UNREACHABLE, Call, CallError, RpcConn, ServiceMethod,
    call_error, handler, invoke_name, remote_addr, rpc_closed,
};

pub const DHT_JOIN: &str = "node.dht.join";
/// Deadline of the call back; the caller waits longer (`DHT_CHECK_TIME`).
pub const DHT_JOIN_TIMEOUT: Duration = Duration::from_secs(5);
/// A connection opened only for a check closes after this long without use.
pub const DHT_CHECK_IDLE: Duration = Duration::from_secs(10);
/// So far ahead the end of a token is looked for (s): longer than a contact stays verified
/// (`DHT_VERIFIED_MS`), so that the end of the day is told from the end of the token.
pub const DHT_JOIN_AHEAD_S: i64 = 90_000;

pub type DhtPeek = Arc<dyn Fn(&PeerId) -> Option<RpcConn> + Send + Sync>;
pub type DhtDialFuture = Pin<Box<dyn Future<Output = Result<RpcConn, String>> + Send>>;

/// Gives the running services of the DHT of a node.
pub type DhtServices = Arc<dyn Fn() -> Vec<Arc<DhtService>> + Send + Sync>;

/// What `node.dht.join` needs from the node.
pub struct DhtJoinOptions {
    pub access: Arc<Access>,
    /// The DHT, around a switch of the network key one service per key (2.6); empty until it has
    /// started.
    pub services: DhtServices,
    /// The preferred open connection to a peer.
    pub peek: DhtPeek,
    /// Opens a connection to the TCP port of a contact, only for the check.
    pub dial: Arc<dyn Fn(DhtNode) -> DhtDialFuture + Send + Sync>,
}

/// `node.dht.join` of a node in both directions; `calls`: own open calls per connection.
pub struct DhtJoin {
    options: DhtJoinOptions,
    calls: Mutex<HashMap<usize, usize>>,
}

pub fn create_dht_join(options: DhtJoinOptions) -> Arc<DhtJoin> {
    Arc::new(DhtJoin {
        options,
        calls: Mutex::default(),
    })
}

/// An own open call; it ends also when its future is dropped.
struct OpenCall<'a>(&'a DhtJoin, usize);

impl Drop for OpenCall<'_> {
    fn drop(&mut self) {
        let mut calls = self.0.calls.lock().unwrap();
        if let Some(n) = calls.get_mut(&self.1) {
            *n -= 1;
            if *n == 0 {
                calls.remove(&self.1);
            }
        }
    }
}

fn conn_key(c: &RpcConn) -> usize {
    Arc::as_ptr(c) as usize
}

async fn call_join(j: &DhtJoin, c: &RpcConn) -> Result<Value, CallError> {
    let key = conn_key(c);
    *j.calls.lock().unwrap().entry(key).or_default() += 1;
    let _open = OpenCall(j, key);
    invoke_name(c, DHT_JOIN, vec![]).await
}

/// `join` of `DhtVerifyOptions`: calls at a contact, over the open direct connection or a new one.
pub async fn dht_join(j: &DhtJoin, node: DhtNode) -> Result<bool, String> {
    let o = &j.options;
    let open = (o.peek)(&node.peer_id).filter(|c| remote_addr(c).is_some());
    let peer = node.peer_id.clone();
    let c = match open {
        Some(c) => c,
        None => (o.dial)(node).await?,
    };
    // who presents no token has no right to show
    let shown = c
        .remote_hello
        .as_ref()
        .is_some_and(|h| !h.token_refs.is_empty());
    if !shown && peer_token_count(&o.access.authorizer.lock().unwrap(), &peer.0) == 0 {
        return Ok(false);
    }
    let leaving = || rpc_draining(&c) || rpc_closed(&c);
    match call_join(j, &c).await {
        Err(e) if !leaving() => Err(e.to_string()),
        _ => Ok(leaving()),
    }
}

/// How the service of a node checks its contacts.
pub fn dht_verify_options(j: &Arc<DhtJoin>) -> DhtVerifyOptions {
    let (of, access) = (j.clone(), j.options.access.clone());
    DhtVerifyOptions {
        join: Arc::new(move |node| {
            let j = of.clone();
            Box::pin(async move { dht_join(&j, node).await })
        }),
        version: Arc::new(move || authorizer_version(&access.authorizer.lock().unwrap())),
    }
}

async fn joined(j: &DhtJoin, c: Call) -> Result<Value, CallError> {
    if !c.args.is_empty() {
        return Err(call_error(CODE_BAD_REQUEST, Some("no arguments")));
    }
    let (Some(peer), Some(_)) = (&c.peer, remote_addr(&c.conn)) else {
        let text = "only over a direct connection";
        return Err(call_error(CODE_FORBIDDEN, Some(text)));
    };
    let services = (j.options.services)();
    let Some(first) = services.first() else {
        let text = "the DHT is not running yet";
        return Err(call_error(CODE_UNREACHABLE, Some(text)));
    };
    let access = &j.options.access;
    // the decision for the call may be up to a minute old
    let at = (now(first) / 1000) as i64;
    let grant = {
        let az = access.authorizer.lock().unwrap();
        token_grant(&az, &peer.0, DHT_JOIN, at, DHT_JOIN_AHEAD_S)
    };
    let Some(grant) = grant else {
        return Err(call_error(CODE_FORBIDDEN, None));
    };
    let grant = Arc::new(grant);
    for s in &services {
        let (of, access, grant) = (Arc::downgrade(s), access.clone(), grant.clone());
        dht_grant(
            s,
            peer,
            DhtGrant {
                until: grant.until as u64 * 1000,
                holds: Arc::new(move || {
                    of.upgrade().is_some_and(|s| {
                        let at = (now(&s) / 1000) as i64;
                        token_grant_holds(&access.authorizer.lock().unwrap(), &grant, at)
                    })
                }),
            },
        );
    }
    let own = j.calls.lock().unwrap().contains_key(&conn_key(&c.conn));
    if !own {
        // what comes back does not change the answer: the other side hears of it by our call
        let _ = tokio::time::timeout(DHT_JOIN_TIMEOUT, call_join(j, &c.conn)).await;
    }
    Ok(Value::Null)
}

/// The method for peers with the right to it (8.5); not over the local transport or a relay.
pub fn dht_join_method(j: Arc<DhtJoin>, id: u64) -> ServiceMethod {
    ServiceMethod {
        name: DHT_JOIN.into(),
        id,
        describe: Some(crate::schema::json_value(&serde_json::json!({
            "desc": "shows the right to take part in the DHT; the callee calls back on the same connection",
            "args": {"t": "tuple", "elems": []},
            "result": {"t": "null"},
        }))),
        handler: handler(move |c: Call| {
            let j = j.clone();
            async move { joined(&j, c).await }
        }),
    }
}

/// `node.dht.join` of a running node; `parts` once they are there, `limits` those of the checks. A check goes only to the address
/// of the contact, with attempts per IP of its own, so that contacts nobody knows cannot use up
/// those of the application; the connection closes again soon if nobody else uses it.
pub(crate) fn node_dht_join(
    access: Arc<Access>,
    services: DhtServices,
    parts: Arc<OnceLock<Weak<NodeParts>>>,
    limits: Arc<DialLimits>,
) -> Arc<DhtJoin> {
    let of = parts.clone();
    create_dht_join(DhtJoinOptions {
        access,
        services,
        peek: Arc::new(move |peer| pool_peek(&of.get()?.upgrade()?.mgr.pool, peer)),
        dial: Arc::new(move |node| {
            let (p, limits) = (parts.get().and_then(Weak::upgrade), limits.clone());
            Box::pin(async move {
                let p = p.ok_or("the node is closed")?;
                let peer = &node.peer_id;
                let tcp = SocketAddr::new(node.ip, node.tcp_port.unwrap_or(0));
                let at = socket_multiaddr(&tcp);
                if !own_conn_allowed(&p.shared.gate, peer) || !take_dial_ip(&limits, &at) {
                    return Err("connection limit reached".into());
                }
                let hello = crate::punch::own_hello(&p, peer);
                let cfg = crate::HandshakeConfig {
                    remote: Some(peer),
                    ..p.setup.handshake
                };
                let opts = crate::discover::node_dial_options(&p, peer);
                let attempt = crate::multiaddr::dial_attempt(&at, &cfg, &hello, &opts);
                let sc = attempt.map_err(|e| e.to_string())?.await;
                let sc = sc.map_err(|e| e.to_string())?;
                Ok(crate::run::adopt_idle(&p, sc, Some(DHT_CHECK_IDLE)))
            })
        }),
    })
}
