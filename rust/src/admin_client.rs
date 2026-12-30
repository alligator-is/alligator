//! Client side of the admin API (SPEC 11.1): connecting to a node with retries and
//! converting values between CBOR and JSON. Used by the command `alligator node …` and by
//! the desktop app (PLANUNG 61, step 5.1), so that both take the same path.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value as J;

use crate::access::token_refs_of;
use crate::audit::now_ms;
use crate::authorizer::TokenBundle;
use crate::balance::is_group_name;
use crate::cbor::Value;
use crate::config::load_node_config;
use crate::hello::Hello;
use crate::identity::{
    Profile, create_identity, parse_peer_id, parse_peer_id_text, peer_id_profile, peer_id_text,
};
use crate::local::{config_local_path, connect_hello_local};
use crate::manifest::Method;
use crate::multiaddr::{
    DialError, DialOptions, DialTarget, connect_addrs_with, dial_direct, parse_multiaddr,
};
use crate::noise::HandshakeConfig;
use crate::quic_node::own_quic_dialing;
use crate::renewals::ring_at;
use crate::rpc::{RpcConfig, RpcConn, Service, create_service, serve_rpc};
use crate::ticket::parse_ticket;
use crate::transport::TransportError;

/// Where the node is reached.
#[derive(Clone, Debug, PartialEq)]
pub enum AdminAddr {
    /// Named pipe or Unix socket of the local transport (11.1), without token.
    Local(String),
    /// One or more multiaddrs, comma separated in text form.
    Multiaddrs(Vec<Vec<u8>>),
    /// `host:port` over TCP.
    HostPort(String, u16),
}

/// A node to manage: address, peer ID in text form, app key and profile.
#[derive(Clone, Debug)]
pub struct AdminTarget {
    pub addr: AdminAddr,
    pub peer: String,
    pub app_key: String,
    pub profile: Profile,
}

/// Why connecting failed.
#[derive(Clone, Debug, PartialEq)]
pub enum ConnectError {
    /// The address or ticket cannot be read.
    Address(String),
    /// The peer ID cannot be read: mistyped or incomplete.
    PeerId,
    /// The node answers, but its static key does not fit the hash in the peer ID (profile pq,
    /// SPEC 4.1): the peer ID is wrong.
    PeerMismatch,
    /// All attempts failed; the text of the last error ([`not_running_text`] if nothing listens at
    /// the address: no node running there).
    Failed(String),
}

/// Text of [`ConnectError::Failed`] when nothing listens at the address: no named pipe or
/// Unix socket, TCP connection refused (PLANUNG BA3).
pub fn not_running_text() -> String {
    TransportError::Unreachable.to_string()
}

/// `host:port` (IPv6 in brackets); `None` if unreadable or port 0.
pub fn host_port(s: &str) -> Option<(String, u16)> {
    let (h, port) = s.rsplit_once(':')?;
    let port: u16 = port.parse().ok()?;
    if port == 0 {
        return None;
    }
    let h = h
        .strip_prefix('[')
        .and_then(|x| x.strip_suffix(']'))
        .unwrap_or(h);
    Some((h.to_string(), port))
}

/// Network address as given by a user: multiaddrs (starting with `/`, comma separated)
/// or `host:port`.
pub fn parse_network_addr(s: &str) -> Result<AdminAddr, ConnectError> {
    if s.starts_with('/') {
        let mas = s
            .split(',')
            .map(|m| parse_multiaddr(m.trim()).map_err(|e| ConnectError::Address(e.to_string())))
            .collect::<Result<_, _>>()?;
        return Ok(AdminAddr::Multiaddrs(mas));
    }
    host_port(s)
        .map(|(h, p)| AdminAddr::HostPort(h, p))
        .ok_or_else(|| ConnectError::Address(s.to_string()))
}

/// Profile from its name in `node.json` (`classic`, otherwise `pq`).
pub fn profile_of_name(s: &str) -> Profile {
    if s == "classic" {
        Profile::Classic
    } else {
        Profile::Pq
    }
}

/// Target over the local transport of the node described by `file` (`node.json`, 11.1):
/// path, peer ID and profile come from the configuration, the app key from there or, once it was
/// renewed, from `renewals.key` (2.6). `Ok(None)` if the node has the local transport switched off.
pub fn local_target(file: &Path) -> Result<Option<AdminTarget>, String> {
    let n = load_node_config(file).map_err(|e| e.to_string())?;
    let profile = profile_of_name(&n.config.profile);
    let peer = create_identity(&n.seed, profile)
        .map_err(|e| e.to_string())?
        .peer_id;
    let dir = file.parent().map(|d| d.to_path_buf()).unwrap_or_default();
    let Some(path) = config_local_path(&n.config.local, &peer, &dir).map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };
    Ok(Some(AdminTarget {
        addr: AdminAddr::Local(path),
        peer: peer_id_text(&peer),
        app_key: ring_at(&n.ring, now_ms().max(0) as u64).active,
        profile,
    }))
}

/// Target from a ticket `alg1…` (2): peer ID and multiaddrs from the ticket, the profile
/// from the peer ID; the app key is not part of a ticket.
pub fn ticket_target(ticket: &str, app_key: &str) -> Result<AdminTarget, ConnectError> {
    let t = parse_ticket(ticket).map_err(|e| ConnectError::Address(e.to_string()))?;
    if t.addrs.is_empty() {
        return Err(ConnectError::Address("ticket without addresses".into()));
    }
    Ok(AdminTarget {
        addr: AdminAddr::Multiaddrs(t.addrs),
        peer: peer_id_text(&t.peer_id),
        app_key: app_key.to_string(),
        profile: peer_id_profile(&t.peer_id),
    })
}

fn failed(e: TransportError) -> ConnectError {
    match e {
        TransportError::StaticKeyHash => ConnectError::PeerMismatch,
        TransportError::LocalPathLong { .. } => ConnectError::Address(e.to_string()),
        e => ConnectError::Failed(e.to_string()),
    }
}

fn client() -> Arc<Service> {
    create_service(vec![]).expect("empty service")
}

/// Wait times between attempts; together longer than one handshakeRate window.
const RETRY_MS: [Option<u64>; 4] = [Some(250), Some(500), Some(1000), None];

/// Opens a connection to the target with the own identity (`seed`) and tokens. A node lets
/// handshakes beyond its limits fail silently (SPEC 9.3, e.g. handshakeRate per second);
/// so it tries up to four times with short waits.
pub async fn connect_admin(
    t: &AdminTarget,
    seed: &[u8; 32],
    tokens: Vec<TokenBundle>,
) -> Result<RpcConn, ConnectError> {
    connect_admin_with(t, seed, tokens, None).await
}

/// Like [`connect_admin`], with `access` for the connection: then the tokens the node
/// presents are checked against its roots, e.g. for the groups of a provider (PLANUNG GZ12).
pub async fn connect_admin_with(
    t: &AdminTarget,
    seed: &[u8; 32],
    tokens: Vec<TokenBundle>,
    access: Option<Arc<crate::access::Access>>,
) -> Result<RpcConn, ConnectError> {
    let remote = parse_peer_id_text(&t.peer).map_err(|_| ConnectError::PeerId)?;
    let cfg = HandshakeConfig {
        profile: t.profile,
        app_key: &t.app_key,
        net: None,
        seed,
        remote: Some(&remote),
        ephemeral: None,
        keys: None,
        kem_random: None,
    };
    let svc = client();
    let hello = Hello {
        features: 0,
        manifest_hash: svc.manifest_hash.clone(),
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let mut last = ConnectError::Failed(String::new());
    for wait in RETRY_MS {
        let r = match &t.addr {
            AdminAddr::Local(path) => connect_hello_local(path, &cfg, &hello)
                .await
                .map_err(failed),
            // the own tokens also go to a relay on the way (12.3, PLANUNG U7)
            AdminAddr::Multiaddrs(mas) => connect_addrs_with(
                mas,
                &cfg,
                &hello,
                &DialOptions {
                    tokens: tokens.clone(),
                    quic: Some(own_quic_dialing(seed)),
                    ..DialOptions::default()
                },
            )
            .await
            .map_err(|e| match e {
                DialError::Transport(e) => failed(e),
                e => ConnectError::Failed(e.to_string()),
            }),
            // host:port also through an HTTP proxy from the environment (3.1)
            AdminAddr::HostPort(h, p) => dial_direct(
                &DialTarget::Tcp {
                    host: h.clone(),
                    port: *p,
                    family: None,
                },
                &cfg,
                &hello,
                &None,
            )
            .await
            .map_err(failed),
        };
        match r {
            Ok(sc) => {
                return Ok(serve_rpc(
                    sc,
                    Some(svc),
                    RpcConfig {
                        tokens,
                        access,
                        ..RpcConfig::default()
                    },
                ));
            }
            // the same answer every time
            Err(e @ (ConnectError::PeerMismatch | ConnectError::Address(_))) => return Err(e),
            Err(e) => {
                last = e;
                if let Some(ms) = wait {
                    tokio::time::sleep(Duration::from_millis(ms)).await;
                }
            }
        }
    }
    Err(last)
}

/// Keys under which bytes are a peer ID, also in a list (SPEC 11.1, 13.4).
const PEER_KEYS: [&str; 6] = ["peer-id", "peer", "to", "about", "devices", "lost"];

/// Value as plain JSON: bytes as `hex:…`, peer IDs (under `PEER_KEYS`) in text form.
/// Object keys end up sorted (serde_json); [`json_text`] keeps their order.
pub fn plain_json(v: &Value, key: Option<&str>) -> J {
    match v {
        Value::Null => J::Null,
        Value::Bool(b) => J::Bool(*b),
        Value::Int(i) => {
            if i.unsigned_abs() < (1u128 << 53) {
                J::from(*i as i64)
            } else {
                J::String(i.to_string())
            }
        }
        Value::Float(f) => serde_json::Number::from_f64(*f).map_or(J::Null, J::Number),
        Value::Text(s) => J::String(s.clone()),
        Value::Bytes(b) => {
            if key.is_some_and(|k| PEER_KEYS.contains(&k))
                && let Ok(p) = parse_peer_id(b)
            {
                return J::String(peer_id_text(&p));
            }
            J::String(format!("hex:{}", hex(b)))
        }
        Value::Array(a) => J::Array(a.iter().map(|x| plain_json(x, key)).collect()),
        Value::Map(m) => {
            let mut o = serde_json::Map::new();
            for (k, x) in m {
                let k = key_text(k);
                let x = plain_json(x, Some(&k));
                o.insert(k, x);
            }
            J::Object(o)
        }
    }
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Key of a map entry as text.
pub fn key_text(k: &Value) -> String {
    match plain_json(k, None) {
        J::String(s) => s,
        j => j.to_string(),
    }
}

/// Entry of a CBOR map by text key.
pub fn map_get<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    match v {
        Value::Map(m) => m.iter().find(|(k, _)| key_text(k) == key).map(|(_, x)| x),
        _ => None,
    }
}

/// Value as one line of JSON, object keys in their order (like TS).
pub fn json_text(v: &Value) -> String {
    json_text_at(v, None)
}

/// Like [`json_text`]; `key` is the map key the value stands under (for peer IDs).
pub fn json_text_at(v: &Value, key: Option<&str>) -> String {
    match v {
        Value::Array(a) => format!(
            "[{}]",
            a.iter()
                .map(|x| json_text_at(x, key))
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Map(m) => format!(
            "{{{}}}",
            m.iter()
                .map(|(k, x)| {
                    let k = key_text(k);
                    format!("{}:{}", J::String(k.clone()), json_text_at(x, Some(&k)))
                })
                .collect::<Vec<_>>()
                .join(",")
        ),
        _ => plain_json(v, key).to_string(),
    }
}

/// JSON as a value (numbers without fraction that fit i64/u64 become integers).
pub fn json_to_value(j: &J) -> Value {
    match j {
        J::Null => Value::Null,
        J::Bool(b) => Value::Bool(*b),
        J::Number(n) => match n.as_i64() {
            Some(i) => Value::Int(i.into()),
            None => match n.as_u64() {
                Some(u) => Value::Int(u.into()),
                None => Value::Float(n.as_f64().unwrap_or(0.0)),
            },
        },
        J::String(s) => Value::Text(s.clone()),
        J::Array(a) => Value::Array(a.iter().map(json_to_value).collect()),
        J::Object(o) => Value::Map(
            o.iter()
                .map(|(k, v)| (Value::Text(k.clone()), json_to_value(v)))
                .collect(),
        ),
    }
}

/// One argument as typed by a user: `hex:…` = bytes, else JSON, else text.
pub fn parse_arg(s: &str) -> Result<Value, String> {
    if let Some(h) = s.strip_prefix("hex:") {
        if h.len() % 2 != 0 {
            return Err("invalid hex".into());
        }
        return (0..h.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(h.get(i..i + 2).unwrap_or("x"), 16))
            .collect::<Result<Vec<u8>, _>>()
            .map(Value::Bytes)
            .map_err(|_| "invalid hex".into());
    }
    Ok(match serde_json::from_str::<J>(s) {
        Ok(j) => json_to_value(&j),
        Err(_) => Value::Text(s.to_string()),
    })
}

/// Kinds of methods by number (SPEC 7.1).
pub const KIND_NAMES: [&str; 5] = ["call", "sink", "source", "duplex", "notify"];

/// Keys of the schemas in `$describe` (SPEC 7.2).
pub const SCHEMA_KEYS: [&str; 4] = ["args", "input", "item", "result"];

/// What a node says about an old method of it (SPEC 7.3). For the person who looks at it: no program
/// calls the other method by itself.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outdated {
    /// The method to use instead, one in the manifest of the same node.
    ReplacedBy(String),
    /// It is going away, and the node names no other one.
    Ending,
}

/// Is `name` an old method? `methods` and `described` are the whole `$manifest` and `$describe` of the
/// node. A successor that is not in the manifest or not a plain name counts as none.
pub fn outdated(methods: &[Method], described: &Value, name: &str) -> Option<Outdated> {
    let d = map_get(described, name)?;
    match map_get(d, "replacedBy") {
        Some(Value::Text(next))
            if next != name && is_group_name(next) && methods.iter().any(|m| m.name == *next) =>
        {
            Some(Outdated::ReplacedBy(next.clone()))
        }
        _ if map_get(d, "deprecated") == Some(&Value::Bool(true)) => Some(Outdated::Ending),
        _ => None,
    }
}

/// Methods of a node from `$manifest` and `$describe` as one line of JSON, sorted by name:
/// `[{"name","kind","desc"?,"usage"?,"delivery"?,"args"?,"input"?,"item"?,"result"?,"replacedBy"?,
/// "deprecated"?}]` (schemas keep the key order of the node; the last two as [`outdated`] has them). The texts in `lang` where the node has them, "" sends no language (see
/// `rpc::describe_in`).
pub async fn describe_methods(
    c: &crate::rpc::RpcConn,
    lang: &str,
) -> Result<String, crate::rpc::CallError> {
    let mut list = crate::rpc::remote_manifest(c).await?;
    let described = crate::rpc::describe_in(c, lang).await?;
    list.sort_by(|x, y| x.name.cmp(&y.name));
    let items: Vec<String> = list
        .iter()
        .map(|m| {
            let d = map_get(&described, &m.name);
            let mut fields = vec![
                format!("\"name\":{}", J::String(m.name.clone())),
                format!("\"kind\":{}", m.kind),
            ];
            for k in ["desc", "usage", "delivery"].iter().chain(&SCHEMA_KEYS) {
                if let Some(v) = d.and_then(|d| map_get(d, k)) {
                    fields.push(format!("\"{k}\":{}", json_text(v)));
                }
            }
            match outdated(&list, &described, &m.name) {
                Some(Outdated::ReplacedBy(next)) => {
                    fields.push(format!("\"replacedBy\":{}", J::String(next)));
                }
                Some(Outdated::Ending) => fields.push("\"deprecated\":true".into()),
                None => {}
            }
            format!("{{{}}}", fields.join(","))
        })
        .collect();
    Ok(format!("[{}]", items.join(",")))
}

/// Access request for a peer ID (SPEC 13.4): `admin.privacy.export`, whose `log` has only the
/// latest entries when there are many; then `admin.privacy.log` gives all of them. The second
/// value says why that did not work (no right for it, an older node): `log` stays as it came then.
pub async fn privacy_export_all(
    c: &crate::rpc::RpcConn,
    peer: &[u8],
) -> Result<(Value, Option<crate::rpc::CallError>), crate::rpc::CallError> {
    let args = vec![Value::Bytes(peer.to_vec())];
    let mut v = crate::rpc::invoke_name(c, "admin.privacy.export", args.clone()).await?;
    let has = match map_get(&v, "log") {
        Some(Value::Array(log)) => log.len() as i128,
        _ => 0,
    };
    if !matches!(map_get(&v, "log-total"), Some(Value::Int(total)) if *total > has) {
        return Ok((v, None));
    }
    let log = match whole_log(c, args).await {
        Ok(log) => log,
        Err(e) => return Ok((v, Some(e))),
    };
    // in place, so that the order of the keys stays
    let mut log = Some(log);
    if let Value::Map(m) = &mut v {
        let total = log.as_ref().map_or(0, |l| l.len() as i128);
        for (k, x) in m {
            match k {
                Value::Text(k) if k == "log-total" => *x = Value::Int(total),
                Value::Text(k) if k == "log" => *x = Value::Array(log.take().unwrap_or_default()),
                _ => {}
            }
        }
    }
    Ok((v, None))
}

async fn whole_log(
    c: &crate::rpc::RpcConn,
    args: Vec<Value>,
) -> Result<Vec<Value>, crate::rpc::CallError> {
    let s = crate::stream::open_stream_name(c, "admin.privacy.log", args).await?;
    let mut log = Vec::new();
    while let Some(v) = crate::stream::stream_recv(&s).await? {
        log.push(v);
    }
    crate::stream::stream_result(&s).await?;
    Ok(log)
}
