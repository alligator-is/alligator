//! Routing table and store of the DHT against vectors/dht-table.json (SPEC 2.2).

use std::cell::Cell;
use std::net::IpAddr;

use alligator::*;
use serde_json::{Value as J, json};

fn unhex(v: &J) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

fn ip_of(v: &J) -> IpAddr {
    let b = unhex(v);
    match <[u8; 4]>::try_from(b.as_slice()) {
        Ok(v4) => IpAddr::from(v4),
        Err(_) => IpAddr::from(<[u8; 16]>::try_from(b.as_slice()).unwrap()),
    }
}

fn node_of(v: &J) -> DhtNode {
    DhtNode {
        id: unhex(&v[0]),
        peer_id: PeerId(unhex(&v[0])),
        ip: ip_of(&v[1]),
        port: v[2].as_u64().unwrap() as u16,
        tcp_port: v[3].as_u64().map(|p| p as u16),
    }
}

fn address_json(n: &DhtNode) -> Vec<J> {
    let ip = match n.ip {
        IpAddr::V4(a) => hex::encode(a.octets()),
        IpAddr::V6(a) => hex::encode(a.octets()),
    };
    vec![json!(ip), json!(n.port), json!(n.tcp_port)]
}

fn node_json(n: &DhtNode) -> Vec<J> {
    let mut out = vec![json!(hex::encode(&n.id))];
    out.extend(address_json(n));
    out
}

fn ping_json(n: Option<DhtNode>) -> J {
    json!({ "ping": n.as_ref().map(node_json) })
}

fn list_json(list: &[DhtTableContact]) -> J {
    let contact = |c: &DhtTableContact| {
        let mut out = node_json(&c.node);
        out.extend([json!(c.last_seen), json!(c.fails)]);
        out.push(json!(c.moved.as_ref().map(address_json)));
        J::Array(out)
    };
    list.iter().map(contact).collect()
}

fn table_json(t: &DhtTable) -> J {
    let used = t.buckets.iter().enumerate();
    used.filter(|(_, b)| !b.contacts.is_empty() || !b.replacements.is_empty())
        .map(|(i, b)| json!([i, list_json(&b.contacts), list_json(&b.replacements)]))
        .collect()
}

fn store_json(s: &DhtStore) -> J {
    let mut entries: Vec<_> = s.entries.iter().collect();
    entries.sort_by_key(|(k, _)| *k);
    let entry = |(k, e): (&Vec<u8>, &DhtStored)| {
        json!([hex::encode(k), e.seq, e.exp, hex::encode(&e.entry)])
    };
    let mut sources: Vec<_> = s.sources.iter().collect();
    sources.sort();
    let source = |(k, n): (&Vec<u8>, &usize)| json!([hex::encode(k), n]);
    json!({
        "entries": entries.into_iter().map(entry).collect::<Vec<_>>(),
        "sources": sources.into_iter().map(source).collect::<Vec<_>>(),
    })
}

fn run_step(t: &mut DhtTable, s: &mut DhtStore, st: &J) -> J {
    let now = st["now"].as_u64().unwrap_or(0);
    match st["event"].as_str().unwrap() {
        "candidate" => ping_json(dht_candidate(t, &node_of(&st["node"]))),
        "pong" => ping_json(dht_answered(t, &node_of(&st["node"]), now)),
        "fail" => ping_json(dht_failed(t, &node_of(&st["node"]))),
        "remove" => ping_json(dht_remove(t, &unhex(&st["id"]))),
        "nearest" => {
            let target = unhex(&st["target"]);
            let nodes = dht_nearest(t, &target, st["n"].as_u64().unwrap() as usize);
            let ids: Vec<String> = nodes.iter().map(|n| hex::encode(&n.id)).collect();
            json!({ "nearest": ids, "closer": dht_closer_count(t, &target) })
        }
        "store" => {
            let (target, entry) = (unhex(&st["target"]), unhex(&st["entry"]));
            let put = DhtPut {
                target: &target,
                seq: st["seq"].as_u64().unwrap(),
                exp: st["exp"].as_u64().unwrap(),
                entry: &entry,
                ip: ip_of(&st["ip"]),
                closer: dht_closer_count(t, &target),
            };
            let checked = Cell::new(false);
            let valid = || {
                checked.set(true);
                st["valid"] == true
            };
            let result = dht_store_put(s, &put, valid, now);
            json!({ "result": result.to_string(), "checked": checked.get() })
        }
        "read" => json!({ "entry": dht_store_get(s, &unhex(&st["target"]), now).map(hex::encode) }),
        "sweep" => json!({ "dropped": dht_store_sweep(s, now) }),
        other => panic!("unknown event {other}"),
    }
}

#[test]
fn table_and_store_vectors() {
    let v: J = serde_json::from_str(include_str!("../../spec/vectors/dht-table.json")).unwrap();
    let limits = json!({
        "bucketSize": DHT_BUCKET_SIZE, "replacements": DHT_REPLACEMENTS, "maxFails": DHT_MAX_FAILS,
        "perSubnet": DHT_PER_SUBNET, "maxStored": DHT_MAX_STORED,
        "maxStoredPerIp": DHT_MAX_STORED_PER_IP, "maxCloser": DHT_MAX_CLOSER,
        "maxSeqAheadMs": DHT_MAX_SEQ_AHEAD_MS, "maxExpAheadMs": DHT_MAX_EXP_AHEAD_MS,
    });
    assert_eq!(v["limits"], limits);
    let cases = v["cases"].as_array().unwrap();
    assert!(!cases.is_empty());
    for c in cases {
        let (h, size) = (&c["case"], |v: &J| v.as_u64().unwrap() as usize);
        let options = DhtTableOptions {
            per_subnet: size(&h["perSubnet"]),
            lan: h["lan"] == true,
            loopback: h["loopback"] == true,
        };
        let mut t = create_dht_table(&unhex(&h["self"]), options);
        let mut s = create_dht_store(size(&h["maxStored"]), size(&h["maxStoredPerIp"]));
        for (i, st) in c["steps"].as_array().unwrap().iter().enumerate() {
            let mut got = run_step(&mut t, &mut s, st);
            if st.get("table").is_some() {
                got["table"] = table_json(&t);
            }
            if st.get("store").is_some() {
                got["store"] = store_json(&s);
            }
            for (k, g) in got.as_object().unwrap() {
                let step = format!("{}, step {} ({}), {k}", h["name"], i + 1, st["event"]);
                assert_eq!(Some(g), st.get(k), "{step}");
            }
        }
    }
}
