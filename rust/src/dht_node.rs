//! The own DHT of a running node (SPEC 2.3, 2.4, 11.4, PLANUNG DH2, DH3, DH17, DH19): what
//! `"dht"` in node.json means for the UDP service in `dht_service` (role, addresses, port,
//! limits) and for the loop in `dht_run`, and the methods `node.dht.info` and
//! `admin.dht.lookup`; `node.dht.join` is in `dht_join`, the switch of the network key in
//! `dht_switch`. Part of `run`. Same rules as `js/src/dht-node.ts` and `go/dht_node.go`.

use std::net::{IpAddr, SocketAddr};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use crate::cbor::Value;
use crate::config::{NodeConfigFile, limit};
use crate::dht_guard::DhtGuardLimits;
use crate::dht_lookup::dht_lookup;
use crate::dht_run::{DHT_TICK, DhtRun, DhtRunOptions, dht_meet, dht_run_options};
use crate::dht_service::{
    DhtAddress, DhtServiceOptions, QuicShares, contact_count, dht_listen_ips, dht_service_options,
    is_server, lock, start_dht_with,
};
use crate::dht_switch::{NodeDht, active_dht, start_node_dht_runs};
use crate::dht_table::DHT_BUCKET_SIZE;
use crate::dht_verify::DhtVerifyOptions;
use crate::dial_limits::Random;
use crate::discover::Clock;
use crate::identity::{Identity, create_identity, parse_peer_id};
use crate::invites::listen_multiaddrs;
use crate::lookup::{SCOPE_LAN, addr_scope};
use crate::manifest::find_method;
use crate::mdns::{NetKeys, local_ips};
use crate::reach::REACH_PUBLIC;
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_UNREACHABLE, Call, CallError, RpcConn, ServiceMethod, call_error,
    handler, invoke_name, remote_addr, remote_manifest,
};

/// IDs of `node.dht.info`, `node.dht.join` and `admin.dht.lookup`; `join` only with `"verify"`.
#[derive(Clone, Copy)]
pub struct DhtIds {
    pub info: u64,
    pub join: u64,
    pub lookup: u64,
}

pub const DHT_IDS: DhtIds = DhtIds {
    info: 90,
    join: 91,
    lookup: 92,
};
pub const DHT_INFO: &str = "node.dht.info";
/// Name of the file with the last contacts, next to node.json.
pub const DHT_CACHE_FILE: &str = "dht.cache";
/// Deadline for `node.dht.info` of a connected peer.
const INFO_TIMEOUT: Duration = Duration::from_secs(10);

/// Tests of the DHT in a node: other times than `DHT_TICK` and `DHT_TIMEOUT`, another clock for
/// its waiting times (ms, never set back).
#[derive(Clone, Default)]
pub struct DhtTest {
    pub tick: Option<Duration>,
    pub timeout: Option<Duration>,
    pub clock: Option<Clock>,
}

/// What `start_node_dht` needs from the node besides its configuration.
pub(crate) struct NodeDhtOptions<'a> {
    /// Path of node.json.
    pub path: &'a Path,
    /// The addresses of the own record.
    pub announce: Arc<dyn Fn() -> Vec<Vec<u8>> + Send + Sync>,
    /// Its network keys, first the one that applies.
    pub k_nets: NetKeys,
    /// Reachability of the node (12.2).
    pub reach: Arc<dyn Fn() -> &'static str + Send + Sync>,
    /// How contacts are checked; counts only with `"verify": true`.
    pub verify: DhtVerifyOptions,
    pub now: Option<Clock>,
    pub random: Random,
    pub test: DhtTest,
    /// The parts of the endpoints that listen for QUIC, to share their port (3.2).
    pub quic: QuicShares,
}

/// Starts the DHT of the node: `bound` are its TCP addresses (not WebSocket), they give the port, or
/// those for QUIC if there are any (3.2); `ips` those of all its listeners, there it listens too. `None` with `"dht": false`: then there
/// is no UDP socket and nothing is published.
///
/// - `client`: any port. `server` and `auto`: `port`, by default the number of the first QUIC or
///   else TCP address; if that one is not available for UDP, any (`port_taken`).
/// - `auto` is server while the node is reachable from outside, with `"scope": "lan"` always. It
///   keeps its port in both roles. Without a port it stays client.
pub(crate) fn start_node_dht(
    c: &NodeConfigFile,
    identity: &Identity,
    bound: &[SocketAddr],
    ips: &[IpAddr],
    o: NodeDhtOptions,
) -> Result<Option<Arc<NodeDht>>, String> {
    let d = &c.dht;
    if !d.on {
        return Ok(None);
    }
    let tcp_port = bound.first().map(SocketAddr::port);
    let quic: Vec<SocketAddr> = o.quic.iter().map(|q| q.0).collect();
    let port = match d.mode.as_str() {
        "client" => 0,
        _ => {
            let quic = quic.first().map(SocketAddr::port);
            d.port.or(quic).or(tcp_port).unwrap_or(0)
        }
    };
    if d.mode == "server" && port == 0 {
        return Err(
            "DHT: a server needs a UDP port: set \"dht.port\" or a TCP or QUIC address in \"listen\""
                .into(),
        );
    }
    let lan = d.scope == "lan";
    let always = d.mode == "server" || lan;
    let of = |name: &str| limit(&c.limits, name) as usize;
    let own = create_identity(&identity.seed, identity.profile).map_err(|e| e.to_string())?;
    let reach = o.reach;
    let k_net = (o.k_nets)().swap_remove(0);
    let service = DhtServiceOptions {
        ips: dht_listen_ips(ips.iter().copied()),
        port,
        or_any_port: d.port.is_none(),
        server: Arc::new(move || port != 0 && (always || reach() == REACH_PUBLIC)),
        tcp_port,
        lan,
        per_subnet: d.per_subnet.into(),
        paths: d.paths.into(),
        verify: d.verify.then_some(o.verify),
        limits: DhtGuardLimits {
            requests_per_ip: of("dhtRequestsPerIp"),
            stores_per_ip: of("dhtStoresPerIp"),
            ..DhtGuardLimits::default()
        },
        entries: of("dhtEntries"),
        now: o.now,
        timeout: o.test.timeout,
        clock: o.test.clock,
        ..dht_service_options(own, k_net)
    };
    let service = start_dht_with(service, o.quic)?;
    let announce = o.announce;
    let (bound, quic) = match lan {
        true => (bound.to_vec(), quic),
        false => Default::default(),
    };
    let options = DhtRunOptions {
        bootstrap: d.bootstrap.clone(),
        cache: Some(o.path.with_file_name(DHT_CACHE_FILE)),
        tick: o.test.tick,
        random: o.random,
        ..dht_run_options(Arc::new(move || dht_own_addrs(announce(), &bound, &quic)))
    };
    let tick = o.test.tick.unwrap_or(DHT_TICK);
    Ok(Some(start_node_dht_runs(service, options, o.k_nets, tick)))
}

/// The addresses of the own record, in a private network (`lan` over TCP, `lan_quic`) also those of its
/// interfaces.
fn dht_own_addrs(
    announce: Vec<Vec<u8>>,
    lan: &[SocketAddr],
    lan_quic: &[SocketAddr],
) -> Vec<Vec<u8>> {
    let ip = |b: Vec<u8>| match b.len() {
        4 => <[u8; 4]>::try_from(b).ok().map(IpAddr::from),
        _ => <[u8; 16]>::try_from(b).ok().map(IpAddr::from),
    };
    // fe80::/10 is of no use to others: the address does not say on which interface
    let usable = |ip: &IpAddr| !matches!(ip, IpAddr::V6(a) if a.is_unicast_link_local());
    let of = |b: &SocketAddr| {
        let ips = local_ips(&b.ip().to_string()).into_iter().filter_map(ip);
        let ips = ips.map(|ip| ip.to_canonical()).filter(usable);
        ips.map(|ip| SocketAddr::new(ip, b.port()))
            .collect::<Vec<_>>()
    };
    let on = |bound: &[SocketAddr]| -> Vec<SocketAddr> { bound.iter().flat_map(of).collect() };
    let mut out = announce;
    for a in listen_multiaddrs(&on(lan), &on(lan_quic)) {
        if addr_scope(&a) == SCOPE_LAN && !out.contains(&a) {
            out.push(a);
        }
    }
    out
}

fn info_describe() -> Value {
    crate::schema::json_value(&serde_json::json!({
        "desc": "UDP port of the DHT and whether this node is a server in it",
        "args": {"t": "tuple", "elems": []},
        "result": {"t": "tuple", "elems": [{"t": "uint"}, {"t": "bool"}]},
    }))
}

/// Gives the DHT of the node, `None` until it has started.
pub type DhtOf = Arc<dyn Fn() -> Option<Arc<NodeDht>> + Send + Sync>;

/// The methods of a node with the DHT: `node.dht.info` for every admitted peer, without a right
/// like `node.nat.*`, and `admin.dht.lookup`.
pub fn dht_methods(dht: DhtOf, ids: DhtIds) -> Vec<ServiceMethod> {
    let started = move || -> Result<Arc<DhtRun>, CallError> {
        let run = dht().map(|d| active_dht(&d));
        let r = run.filter(|r| !lock(&r.service).closed);
        r.ok_or_else(|| call_error(CODE_UNREACHABLE, Some("the DHT is not running yet")))
    };
    let of = started.clone();
    vec![
        ServiceMethod {
            name: DHT_INFO.into(),
            id: ids.info,
            handler: handler(move |c: Call| {
                let run = started();
                async move {
                    if !c.args.is_empty() {
                        return Err(call_error(CODE_BAD_REQUEST, Some("no arguments")));
                    }
                    let s = &run?.service;
                    Ok(Value::Array(vec![
                        Value::Int(s.port.into()),
                        Value::Bool(is_server(s)),
                    ]))
                }
            }),
            describe: Some(info_describe()),
        },
        ServiceMethod {
            name: "admin.dht.lookup".into(),
            id: ids.lookup,
            handler: handler(move |c: Call| {
                let run = of();
                async move {
                    let bad = |text| call_error(CODE_BAD_REQUEST, Some(text));
                    let [Value::Bytes(p)] = c.args.as_slice() else {
                        return Err(bad("[peer-id]"));
                    };
                    let peer = parse_peer_id(p).map_err(|_| bad("not a valid peer ID"))?;
                    let record = dht_lookup(&run?.service, &peer, None).await;
                    Ok(record.map_or(Value::Null, Value::Bytes))
                }
            }),
            describe: crate::schema::admin_describe("admin.dht.lookup"),
        },
    ]
}

/// A new connection: if the other side is a server of the DHT, it becomes a start contact, with
/// the IP of the connection and the port it names (PLANUNG DH17). Only while the table has fewer
/// contacts than one bucket holds, and not over a relay.
pub(crate) async fn dht_meet_conn(r: Arc<DhtRun>, c: RpcConn) {
    let (Some(at), Some(peer)) = (remote_addr(&c), c.peer.clone()) else {
        return;
    };
    if contact_count(&lock(&r.service).table) >= DHT_BUCKET_SIZE {
        return;
    }
    let info = async {
        let ms = remote_manifest(&c).await.ok()?;
        find_method(&ms, DHT_INFO)?;
        invoke_name(&c, DHT_INFO, vec![]).await.ok()
    };
    let Ok(Some(Value::Array(v))) = tokio::time::timeout(INFO_TIMEOUT, info).await else {
        return;
    };
    let [Value::Int(port), Value::Bool(true)] = v.as_slice() else {
        return;
    };
    let Some(port) = u16::try_from(*port).ok().filter(|p| *p != 0) else {
        return;
    };
    let to = DhtAddress {
        ip: at.ip().to_canonical(),
        port,
        peer_id: Some(peer),
    };
    dht_meet(&r, &to).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::multiaddr::{multiaddr_text, parse_multiaddr};

    /// In a private network the addresses of the interfaces are published too.
    #[test]
    fn own_addresses() {
        let own = ["/ip4/203.0.113.5/tcp/4100", "/ip4/192.168.1.5/tcp/4100"];
        let bound = "192.168.1.5:4100 10.0.0.7:4101 127.0.0.1:4102 203.0.113.9:4103 [fe80::1]:4104";
        let bound: Vec<SocketAddr> = bound.split(' ').map(|b| b.parse().unwrap()).collect();
        let addrs = |lan: &[SocketAddr], quic: &[SocketAddr]| -> Vec<String> {
            let own = own.map(|a| parse_multiaddr(a).unwrap()).to_vec();
            let all = dht_own_addrs(own, lan, quic);
            all.iter().map(|a| multiaddr_text(a).unwrap()).collect()
        };
        assert_eq!(addrs(&[], &[]), own);
        let quic = "/ip4/192.168.1.5/udp/4100/quic-v1";
        let all = [own[0], own[1], "/ip4/10.0.0.7/tcp/4101", quic];
        assert_eq!(addrs(&bound, &bound[..1]), all);
    }
}
