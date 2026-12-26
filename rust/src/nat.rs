//! Reachability help for other nodes (SPEC 12.2, PLANUNG 67 step 4b.1, N1–N5):
//! `node.nat.observed` returns the address a caller comes from, `node.nat.dialback` dials
//! the caller back and reports whether the handshake succeeds.

use crate::Hello;
use crate::Value;
use crate::multiaddr::parse_multiaddr;
use crate::noise::HandshakeConfig;
use crate::quic_dial::quic_multiaddr;
use crate::quic_node::transport_of;
use crate::quic_punch::{dialback_quic, quic_target, tcp_target};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_FORBIDDEN, CODE_TOO_MANY, Call, CallError, ServiceMethod, call_error,
    handler, remote_addr,
};
use crate::schema::json_value;
use crate::transport::connect_hello;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Default IDs (SPEC 7.1: the caller takes them from the manifest).
pub const NAT_OBSERVED_ID: u64 = 59;
/// Default ID of `node.nat.dialback [multiaddr]` (12.2): dial the caller back at an
/// address and report whether the handshake succeeded.
pub const NAT_DIALBACK_ID: u64 = 60;
/// Window for the dialbacks of a caller (SPEC 9.2, PLANUNG E6).
pub const DIALBACK_GAP: Duration = Duration::from_secs(60);
/// At most this many dialbacks per caller and minute, each address at most once (E6).
pub const DIALBACK_PER_CALLER: usize = 8;
/// At most this many dialbacks at the same time in a node (PLANUNG N5).
pub const DIALBACK_PARALLEL: usize = 4;
/// Deadline for the handshake of a dialback (PLANUNG N4).
pub const DIALBACK_TIMEOUT: Duration = Duration::from_secs(5);

/// Is this one of the methods any admitted peer may call without a right (12.2)?
pub fn is_nat_method(name: &str) -> bool {
    matches!(
        name,
        "node.nat.observed" | "node.nat.dialback" | "node.nat.punch" | "node.nat.sync"
    )
}

/// Multiaddr of a socket address (IPv4 in IPv6 as `ip4`).
pub fn socket_multiaddr(a: &SocketAddr) -> Vec<u8> {
    let text = match a.ip().to_canonical() {
        IpAddr::V4(ip) => format!("/ip4/{ip}/tcp/{}", a.port()),
        IpAddr::V6(ip) => format!("/ip6/{ip}/tcp/{}", a.port()),
    };
    parse_multiaddr(&text).expect("valid")
}

/// The dialbacks of a node.
#[derive(Default)]
pub(crate) struct Dialbacks {
    /// per caller: address and time of the dialbacks in the last minute
    last: HashMap<Vec<u8>, Vec<(Vec<u8>, Instant)>>,
    running: usize,
}

/// Removes the dialbacks that limit nothing any more, because they are over a minute old (13.3).
pub(crate) fn sweep_dialbacks(d: &Mutex<Dialbacks>, now: Instant) {
    drop_dialbacks(&mut d.lock().unwrap(), now);
}

fn drop_dialbacks(d: &mut Dialbacks, now: Instant) {
    for v in d.last.values_mut() {
        v.retain(|(_, t)| now.duration_since(*t) < DIALBACK_GAP);
    }
    d.last.retain(|_, v| !v.is_empty());
}

/// Frees the place of a running dialback.
struct Running(Arc<Mutex<Dialbacks>>);
impl Drop for Running {
    fn drop(&mut self) {
        self.0.lock().unwrap().running -= 1;
    }
}

fn observed(call: &Call) -> Result<Value, CallError> {
    if !call.args.is_empty() {
        return Err(call_error(CODE_BAD_REQUEST, Some("no arguments")));
    }
    // port 0: a client behind a trusted WebSocket proxy, port unknown (3.1)
    Ok(match remote_addr(&call.conn) {
        Some(a) if transport_of(&call.conn) == "quic" => Value::Bytes(quic_multiaddr(&a)),
        Some(a) if a.port() != 0 => Value::Bytes(socket_multiaddr(&a)),
        _ => Value::Null,
    })
}

/// The target of a dialback, over QUIC or not, and its place among the running ones.
type Admitted = (SocketAddr, bool, Running);

/// Checks a dialback (N4, N5); `quic`: this node dials over QUIC, too.
fn admit(call: &Call, state: &Arc<Mutex<Dialbacks>>, quic: bool) -> Result<Admitted, CallError> {
    let [Value::Bytes(ma)] = call.args.as_slice() else {
        return Err(call_error(CODE_BAD_REQUEST, Some("one multiaddr")));
    };
    let over_quic = quic_target(ma).filter(|_| quic);
    let Some(target) = over_quic.or_else(|| tcp_target(ma)) else {
        return Err(call_error(
            CODE_BAD_REQUEST,
            Some("only ip4 or ip6 with tcp"),
        ));
    };
    let from = remote_addr(&call.conn).map(|a| a.ip().to_canonical());
    if from != Some(target.ip()) {
        return Err(call_error(
            CODE_FORBIDDEN,
            Some("not the address of the caller"),
        ));
    }
    let peer = call.peer.as_ref().map(|p| p.0.clone()).unwrap_or_default();
    let mut s = state.lock().unwrap();
    let now = Instant::now();
    drop_dialbacks(&mut s, now);
    let mine = s.last.get(&peer).map_or(&[][..], |v| v.as_slice());
    if mine.len() >= DIALBACK_PER_CALLER
        || mine.iter().any(|(a, _)| a == ma)
        || s.running >= DIALBACK_PARALLEL
    {
        return Err(call_error(CODE_TOO_MANY, Some("dialback")));
    }
    s.last.entry(peer).or_default().push((ma.clone(), now));
    s.running += 1;
    drop(s);
    Ok((target, over_quic.is_some(), Running(state.clone())))
}

async fn dialback(
    call: Call,
    hs: HandshakeConfig<'static>,
    state: Arc<Mutex<Dialbacks>>,
    quic: bool,
) -> Result<Value, CallError> {
    let (target, over_quic, _running) = admit(&call, &state, quic)?;
    let Some(peer) = call.peer.clone() else {
        return Ok(Value::Bool(false));
    };
    let cfg = HandshakeConfig {
        remote: Some(&peer),
        ..hs
    };
    // the probe calls nothing; dropping it closes the connection at once
    if over_quic {
        return Ok(Value::Bool(dialback_quic(target, &cfg).await));
    }
    let ok = tokio::time::timeout(
        DIALBACK_TIMEOUT,
        connect_hello(target, &cfg, &Hello::default()),
    )
    .await
    .is_ok_and(|r| r.is_ok());
    Ok(Value::Bool(ok))
}

fn describe(name: &str) -> Value {
    json_value(&match name {
        "node.nat.observed" => serde_json::json!({
            "desc": "the address the caller comes from, as this node sees it (12.2)",
            "args": {"t": "tuple", "elems": []},
            "result": {"t": "any", "desc": "multiaddr, null over the local transport"}}),
        _ => serde_json::json!({
            "desc": "dials the caller back at this address of its own and reports whether the handshake succeeds (12.2)",
            "args": {"t": "tuple", "elems": [{"t": "bytes", "max": 64}]},
            "result": {"t": "bool"},
            "timeoutS": 10}),
    })
}

/// `node.nat.observed` and `node.nat.dialback` with the own identity of the node
/// (`hs.remote` is set per call).
pub fn nat_methods(hs: HandshakeConfig<'static>) -> Vec<ServiceMethod> {
    nat_methods_of(hs, Arc::default(), true)
}

/// `nat_methods` for a node that removes from `state` what is over (13.3); `quic`: it dials over QUIC,
/// too.
pub(crate) fn nat_methods_of(
    hs: HandshakeConfig<'static>,
    state: Arc<Mutex<Dialbacks>>,
    quic: bool,
) -> Vec<ServiceMethod> {
    vec![
        ServiceMethod {
            name: "node.nat.observed".into(),
            id: NAT_OBSERVED_ID,
            describe: Some(describe("node.nat.observed")),
            handler: handler(|call: Call| std::future::ready(observed(&call))),
        },
        ServiceMethod {
            name: "node.nat.dialback".into(),
            id: NAT_DIALBACK_ID,
            describe: Some(describe("node.nat.dialback")),
            handler: handler(move |call: Call| dialback(call, hs, state.clone(), quic)),
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    // PV24: a dialback goes a minute after it, a newer one of the same caller stays.
    #[test]
    fn sweep_of_the_dialbacks() {
        let start = Instant::now();
        let at = |s: u64| start + Duration::from_secs(s);
        let to = |port: u16| socket_multiaddr(&SocketAddr::from(([192, 0, 2, 1], port)));
        let d = Mutex::new(Dialbacks {
            last: HashMap::from([
                (b"old".to_vec(), vec![(to(1), at(0))]),
                (b"both".to_vec(), vec![(to(1), at(0)), (to(2), at(30))]),
            ]),
            running: 1,
        });
        sweep_dialbacks(&d, at(59));
        assert_eq!(d.lock().unwrap().last.len(), 2, "the minute still runs");
        sweep_dialbacks(&d, at(60));
        let d = d.lock().unwrap();
        let both = HashMap::from([(b"both".to_vec(), vec![(to(2), at(30))])]);
        assert_eq!((&d.last, d.running), (&both, 1));
    }
}
