//! A new node: `node.json` for `alligator node init` and the JSON schema of `node.json`.

use crate::config::{
    ConfigIssue, LIMITS, MAX_ANNOUNCE, MAX_KEEP, MAX_PKARR_RELAYS, MAX_RELAY_USE, MAX_ROOT_GROUPS,
    MAX_SCOPE_DAYS, MAX_SCOPE_ENTRIES, MAX_TRUSTED_PROXIES, MAX_WS_ORIGINS, TOP_KEYS,
};
use crate::config_check::check_node_config;
use crate::config_dht::{
    DHT_MODES, DHT_SCOPES, MAX_DHT_BOOTSTRAP, MAX_DHT_PATHS, MAX_DHT_PER_SUBNET,
};
use crate::config_forward::MAX_FORWARD_TARGETS;
use crate::config_log::{LOG_IP_DAYS, LOG_KEEP_DAYS, MAX_LOG_DAYS};
use crate::config_mainline::{MAINLINE_BOOTSTRAP, MAX_MAINLINE_BOOTSTRAP};
use crate::peers::MAX_NAMED_PEERS;
use serde_json::{Map, Value as J, json};

/// What a new node gets (`alligator node init`, the app): files `node.seed`, `node.json`,
/// `access.datalog` in one folder.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct NodeInit {
    pub app_key: Option<String>,
    /// Path of a file with the app key, relative to `node.json`; instead of `app_key`.
    pub app_key_file: Option<String>,
    /// `pq` (default) or `classic`.
    pub profile: Option<String>,
    /// `None`: `/ip4/0.0.0.0/tcp/4100`; empty: the node only calls others and listens nowhere.
    pub listen: Option<Vec<String>>,
    pub roots: Vec<String>,
}

/// File names of a new node, in the order `node.seed`, `node.json`, `access.datalog`.
pub const NODE_FILES: [&str; 3] = ["node.seed", "node.json", "access.datalog"];

/// Text of a new `node.json` (keys in a fixed order, two spaces, like
/// `JSON.stringify(x, null, 2)`), checked with [`check_node_config`].
pub fn node_init_json(init: &NodeInit) -> Result<String, Vec<ConfigIssue>> {
    let listen = (init.listen.clone()).unwrap_or(vec!["/ip4/0.0.0.0/tcp/4100".to_string()]);
    let mut fields: Vec<(&str, J)> = vec![("v", json!(1)), ("seed", json!(NODE_FILES[0]))];
    if let Some(k) = &init.app_key {
        fields.push(("appKey", json!(k)));
    }
    if let Some(f) = &init.app_key_file {
        fields.push(("appKeyFile", json!(f)));
    }
    fields.extend([
        (
            "profile",
            json!(init.profile.clone().unwrap_or("pq".into())),
        ),
        ("listen", json!(listen)),
        ("roots", json!(init.roots)),
        ("mode", json!("closed")),
        ("access", json!(NODE_FILES[2])),
    ]);
    let obj: Map<String, J> = fields
        .iter()
        .map(|(k, v)| (k.to_string(), v.clone()))
        .collect();
    check_node_config(&J::Object(obj))?;
    let value = |v: &J| match v {
        J::Array(a) if a.is_empty() => "[]".to_string(),
        J::Array(a) => format!(
            "[\n{}\n  ]",
            a.iter()
                .map(|x| format!("    {x}"))
                .collect::<Vec<_>>()
                .join(",\n")
        ),
        _ => v.to_string(),
    };
    let body: Vec<String> = fields
        .iter()
        .map(|(k, v)| format!("  \"{k}\": {}", value(v)))
        .collect();
    Ok(format!("{{\n{}\n}}\n", body.join(",\n")))
}

/// JSON Schema (draft-07) of `node.json` for editors (SPEC 11.4): keys, types, values and
/// limits from the same constants as [`check_node_config`], which stays the authority (it
/// also checks addresses, root IDs and conflicts).
pub fn node_config_schema() -> J {
    let strings =
        |desc: &str| json!({"type": "array", "items": {"type": "string"}, "description": desc});
    let limits: Map<String, J> = LIMITS
        .iter()
        .map(|(name, default, lo, hi)| {
            (
                name.to_string(),
                json!({"type": "integer", "minimum": lo, "maximum": hi, "default": default}),
            )
        })
        .collect();
    let ws_schema = json!({"type": ["object", "null"], "additionalProperties": false, "description": "WebSocket (3.1): browsers, proxies in front, TLS when listening on /tls/ws",
            "properties": {"origins": {"type": "array", "items": {"type": "string"}, "maxItems": MAX_WS_ORIGINS, "default": [], "description": "origins allowed for browsers (http(s)://host[:port]); [\"*\"] = all; empty = no browser"},
                "trustedProxies": {"type": "array", "items": {"type": "string"}, "maxItems": MAX_TRUSTED_PROXIES, "default": [], "description": "IP addresses or prefixes whose Forwarded/X-Forwarded-For is believed"},
                "tls": {"type": ["object", "null"], "additionalProperties": false, "required": ["cert", "key"], "description": "certificate and key (PEM, relative to node.json) for /tls/ws",
                    "properties": {"cert": {"type": "string", "minLength": 1}, "key": {"type": "string", "minLength": 1}}}}});
    let proxy_schema = json!({"type": ["string", "boolean", "null"], "description": "HTTP proxy for outgoing connections: http://host:port, false (none) or null (from HTTPS_PROXY/HTTP_PROXY with NO_PROXY)"});
    let mut properties = json!({
        "v": {"const": 1, "description": "file version"},
        "seed": {"type": "string", "minLength": 1, "description": "path of the seed file (32 bytes hex), relative to node.json; never check it in"},
        "appKey": {"type": "string", "minLength": 1, "maxLength": 256, "description": "key of the application; only nodes with the same appKey talk to each other"},
        "appKeyFile": {"type": "string", "minLength": 1, "description": "path of a file with the appKey in one line, relative to node.json, instead of appKey; never check it in"},
        "profile": {"enum": ["pq", "classic"], "default": "pq", "description": "pq: X25519 + ML-KEM-768 and ML-DSA seals; classic: X25519 and Ed25519 only"},
        "listen": strings("addresses to listen on, e.g. /ip4/127.0.0.1/tcp/4100; QUIC: /ip4/127.0.0.1/udp/4100/quic-v1"),
        "announce": {"type": ["array", "null"], "items": {"type": "string"}, "maxItems": MAX_ANNOUNCE, "description": "addresses of the own record; null = the public ones from listen"},
        "pkarr": {"type": "array", "items": {"type": "string", "pattern": "^https?://"}, "maxItems": MAX_PKARR_RELAYS, "description": "own pkarr relays; empty = off"},
        "roots": {"type": "array", "description": "root IDs whose tokens the node accepts; with a scope only these method prefixes and groups count",
            "items": {"anyOf": [{"type": "string"}, {"type": "object", "required": ["id"], "additionalProperties": false, "properties": {
                "id": {"type": "string"},
                "scope": {"type": ["object", "null"], "additionalProperties": false, "properties": {
                    "prefixes": {"type": "array", "items": {"type": "string"}, "maxItems": MAX_SCOPE_ENTRIES, "description": "method prefixes; \"\" = all methods"},
                    "groups": {"type": "array", "items": {"type": "string", "minLength": 1}, "maxItems": MAX_SCOPE_ENTRIES, "description": "groups that count"},
                    "maxDays": {"type": "integer", "minimum": 1, "maximum": MAX_SCOPE_DAYS, "description": "a token counts only if it ends within so many days"}}}}}]}},
        "mode": {"enum": ["closed", "open"], "default": "closed", "description": "closed: only peers with a valid token are admitted"},
        "metadata": {"type": "integer", "minimum": 0, "maximum": crate::hello::MAX_METADATA_LEVEL, "default": 1, "description": "metadata protection level: 0 off, 1 padding"},
        "local": {"type": ["string", "boolean", "null"], "description": "local transport for the admin API: path, false (off) or null (default)"},
        "access": {"type": ["string", "null"], "description": "path of access.datalog (groups)"},
        "limits": {"type": "object", "properties": limits, "additionalProperties": false},
        "adminRemote": {"type": "boolean", "default": false, "description": "admin.roots.* and admin.config.set also over the network"},
        "load": {"type": "boolean", "default": false, "description": "offer node.load.get and node.load.watch (free CPU, RAM and bandwidth) to peers that may call an application method"},
        "nat": {"type": ["boolean", "object"], "default": true, "additionalProperties": false, "description": "reachability help and hole punching: true (all), false (none) or each part on its own (12.2, 12.4)",
            "properties": {"observe": {"type": "boolean", "default": true, "description": "offer node.nat.observed: tell peers the address they come from"},
                "dialback": {"type": "boolean", "default": true, "description": "offer node.nat.dialback: dial a peer back so that it can check whether it is reachable"},
                "punch": {"type": "boolean", "default": true, "description": "hole punching over a relayed connection: offer node.nat.punch and node.nat.sync, allow node_hole_punch"}}},
        "portMapping": {"type": "boolean", "default": false, "description": "ask the router per UPnP-IGD for a forwarding of the own port; the external address is checked like any candidate (12.2)"},
        "relay": {"type": ["object", "null"], "additionalProperties": false, "description": "relay for peers that cannot reach each other directly (12.3)",
            "properties": {"serve": {"type": "boolean", "default": false, "description": "offer node.relay.reserve, node.relay.connect and node.relay.accept to peers with the right"},
                "guests": {"type": "boolean", "default": false, "description": "with serve: peers without a right may use node.relay.connect for a short time, to redeem an invitation"},
                "use": {"type": "array", "items": {"type": "string", "pattern": "/alg-relay/"}, "maxItems": MAX_RELAY_USE, "default": [], "description": "relays to hold a reservation at while not directly reachable: …/tcp/<port>/alg-relay/<peer-id>"}}},
        "hw": {"type": ["object", "null"], "additionalProperties": false, "description": "equipment for node.load.*; scores are 25 times a power of two, 100 = reference",
            "properties": {
                "cpu": {"type": "object", "additionalProperties": false, "properties": {"cores": {"type": "integer", "minimum": 0}, "score": {"type": "integer", "minimum": 25}}},
                "ram": {"type": "integer", "minimum": 0, "description": "total RAM in MB"},
                "gpu": {"type": "array", "items": {"type": "object", "additionalProperties": false, "required": ["vram", "score", "api"],
                    "properties": {"vram": {"type": "integer", "minimum": 0}, "score": {"type": "integer", "minimum": 25}, "api": {"type": "array", "items": {"type": "string"}}}}},
                "net": {"type": "object", "additionalProperties": false, "required": ["up", "down"], "description": "connection in KB/s",
                    "properties": {"up": {"type": "integer", "minimum": 0}, "down": {"type": "integer", "minimum": 0}}}}},
        "invite": {"type": ["object", "null"], "additionalProperties": false, "required": ["groups"], "description": "invitations: the groups they may grant; null = off",
            "properties": {"groups": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": MAX_ROOT_GROUPS},
                "confirm": {"type": "boolean", "default": false, "description": "every redemption needs a confirmation at this node"}}},
    });
    // Outside the macro above: it would reach the recursion limit of json!.
    properties["trustGroupsFrom"] = json!({"type": ["array", "null"], "items": {"type": "string"}, "default": null,
        "description": "root IDs whose tokens may confirm groups of peers for load balancing; null = all roots, [] = none"});
    let mdns_schema = json!({"type": ["boolean", "object"], "default": false, "additionalProperties": false, "description": "mDNS in the LAN: true (both), false (none) or each part on its own",
        "properties": {"answer": {"type": "boolean", "default": false, "description": "answer mDNS queries for the own blinded ID"},
            "ask": {"type": "boolean", "default": false, "description": "search peers via mDNS; no new search for the same peer for 10 min after one without answer"}}});
    let connect_schema = json!({"type": ["boolean", "object"], "default": true, "additionalProperties": false, "description": "the connection manager: true (all sources), false (no search, only the addresses the application gives) or each part on its own",
        "properties": {"pkarr": {"type": "boolean", "default": true, "description": "ask the relays in pkarr and, with mainline, the Mainline DHT"},
            "lookup": {"type": "boolean", "default": true, "description": "ask up to 3 connected peers with $lookup"},
            "punch": {"type": "boolean", "default": true, "description": "try a direct connection by hole punching when one runs over a relay (only with nat.punch); after a failure again in 30 min, doubled up to 24 h"},
            "quic": {"type": "boolean", "default": true, "description": "dial QUIC addresses of others, on the same IP address before TCP; not in a node in TypeScript"},
            "keep": {"type": "array", "items": {"type": "string", "minLength": 1}, "maxItems": MAX_KEEP, "uniqueItems": true, "default": [], "description": "peers kept connected all the time, each a peer ID or a ticket alg1… (its addresses are used for every connection to it); not the own peer ID"}}});
    let peers_schema = json!({"type": "object", "maxProperties": MAX_NAMED_PEERS, "propertyNames": {"pattern": "^[A-Za-z0-9._-]{1,64}$"}, "additionalProperties": {"type": "string", "minLength": 1}, "default": {},
        "description": "other nodes by name, each a peer ID or a ticket alg1… (its addresses are used for every connection to it); entered by alligator allow, read with named_peer; not the own peer ID"});
    let dht_schema = json!({"type": ["boolean", "object"], "default": false, "additionalProperties": false, "description": "the own DHT of the network: true (all defaults), false or an object, which means on",
        "properties": {"mode": {"enum": DHT_MODES, "default": "auto", "description": "auto: server while reachable from outside, otherwise client"},
            "port": {"type": ["integer", "null"], "minimum": 1, "maximum": 65535, "default": null, "description": "UDP port of a server; null = the number of the first QUIC address in listen, otherwise of the first TCP address"},
            "bootstrap": {"type": "array", "items": {"type": "string", "pattern": "/udp/"}, "maxItems": MAX_DHT_BOOTSTRAP, "uniqueItems": true, "default": [], "description": "start contacts: /ip4/<ip>/udp/<port>, optionally /alg-dht/<peer-id>"},
            "scope": {"enum": DHT_SCOPES, "default": "public", "description": "lan: also private addresses, for networks that are private as a whole"},
            "verify": {"type": "boolean", "default": false, "description": "only contacts that have shown a valid token"},
            "paths": {"type": "integer", "minimum": 1, "maximum": MAX_DHT_PATHS, "default": 1, "description": "separate paths of every search"},
            "perSubnet": {"type": "integer", "minimum": 0, "maximum": MAX_DHT_PER_SUBNET, "default": 2, "description": "contacts per /24 (IPv4) or /48 (IPv6) and bucket; 0 = no limit"}}});
    let mainline_schema = json!({"type": ["boolean", "object"], "default": false, "additionalProperties": false, "description": "the public Mainline DHT, only as a client: true (all defaults), false or an object, which means on. The node publishes its addresses there, encrypted and under a key that only those can calculate who know appKey and peer ID; strangers all over the world see its IP",
        "properties": {"port": {"type": ["integer", "null"], "minimum": 1, "maximum": 65535, "default": null, "description": "own UDP port; null = any"},
            "bootstrap": {"type": "array", "items": {"type": "string", "pattern": ":[0-9]{1,5}$"}, "maxItems": MAX_MAINLINE_BOOTSTRAP, "uniqueItems": true, "default": MAINLINE_BOOTSTRAP, "description": "start contacts <host>:<port>, with a DNS name or an IPv4 address"}}});
    let log_schema = json!({"type": "object", "additionalProperties": false, "description": "the audit log: how long it keeps its entries and the whole IP addresses in them, and whether it has every access; over admin.config.set only at the node itself",
        "properties": {"keepDays": {"type": "integer", "minimum": 1, "maximum": MAX_LOG_DAYS, "default": LOG_KEEP_DAYS, "description": "days an entry stays"},
            "ipDays": {"type": "integer", "minimum": 0, "maximum": MAX_LOG_DAYS, "default": LOG_IP_DAYS, "description": "days until the IP address of an entry is truncated, at most keepDays; 0 = truncated when written"},
            "access": {"type": "boolean", "default": false, "description": "also write down who connected and which method they called, never arguments or results"}}});
    let forward_schema = json!({"type": "object", "maxProperties": MAX_FORWARD_TARGETS, "default": {}, "additionalProperties": false, "description": "port forwarding: names of TCP targets <host>:<port> that peers with the right to node.forward.open reach through this node (12.6). A target sees only this node, often as 127.0.0.1: without a login of its own only the token protects it",
        "patternProperties": {"^[A-Za-z0-9._-]{1,64}$": {"type": "string", "pattern": ":[0-9]{1,5}$"}}});
    // added on their own: one json! with all keys exceeds the macro recursion limit
    if let Some(o) = properties.as_object_mut() {
        o.insert("mdns".into(), mdns_schema);
        o.insert("connect".into(), connect_schema);
        o.insert("peers".into(), peers_schema);
        o.insert("dht".into(), dht_schema);
        o.insert("mainline".into(), mainline_schema);
        o.insert("log".into(), log_schema);
        o.insert("forward".into(), forward_schema);
        o.insert("ws".into(), ws_schema);
        o.insert("proxy".into(), proxy_schema);
    }
    debug_assert_eq!(
        properties.as_object().map(|o| o.len()),
        Some(TOP_KEYS.len())
    );
    json!({
        "$schema": "http://json-schema.org/draft-07/schema#",
        "title": "node.json",
        "type": "object",
        "required": ["v", "seed"],
        "oneOf": [{"required": ["appKey"]}, {"required": ["appKeyFile"]}],
        "properties": properties,
        "additionalProperties": false,
    })
}
