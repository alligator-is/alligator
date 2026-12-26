//! Search order, times of publishing and `dht.cache` against the independent model
//! (vectors/dht-search.json, SPEC 2.4).

use alligator::*;
use serde_json::{Value as J, json};
use std::net::IpAddr;

fn vectors() -> J {
    serde_json::from_str(include_str!("../../spec/vectors/dht-search.json")).unwrap()
}

fn list(v: &J) -> &Vec<J> {
    let l = v.as_array().unwrap();
    assert!(!l.is_empty());
    l
}

fn unhex(v: &J) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

/// `<id>` has port 4100, or `<id>@<port>`.
fn node(v: &J) -> DhtNode {
    let text = v.as_str().unwrap();
    let (id, port) = text.split_once('@').unwrap_or((text, "4100"));
    let id = hex::decode(id).unwrap();
    DhtNode {
        id: id.clone(),
        peer_id: PeerId(id),
        ip: IpAddr::from([203, 0, 113, 1]),
        port: port.parse().unwrap(),
        tcp_port: None,
    }
}

fn nodes(ids: &J) -> Vec<DhtNode> {
    ids.as_array()
        .map_or(vec![], |l| l.iter().map(node).collect())
}

fn ids(nodes: &[DhtNode]) -> J {
    let text = |n: &DhtNode| match n.port {
        4100 => hex::encode(&n.id),
        port => format!("{}@{port}", hex::encode(&n.id)),
    };
    nodes.iter().map(|n| json!(text(n))).collect()
}

#[test]
fn order_and_end_of_a_search() {
    let v = vectors();
    for c in list(&v["searches"]).iter().chain(list(&v["pathSearches"])) {
        let paths = c["paths"].as_u64().unwrap_or(1) as usize;
        let start = nodes(&c["start"]);
        let mut s = create_dht_search(&unhex(&c["target"]), &unhex(&c["self"]), start, paths, 0);
        for (i, st) in list(&c["steps"]).iter().enumerate() {
            match st["event"].as_str().unwrap() {
                "answered" => dht_search_answered(&mut s, &node(&st["id"]), nodes(&st["named"])),
                "slow" => dht_search_slow(&mut s, &node(&st["id"])),
                "failed" => dht_search_failed(&mut s, &node(&st["id"])),
                _ => {}
            }
            let ask = ids(&dht_search_next(&mut s));
            let got = json!([ask, dht_search_done(&s)]);
            assert_eq!(
                got,
                json!([st["ask"], st["done"]]),
                "{}, step {i}",
                c["name"]
            );
        }
        assert_eq!(ids(&dht_search_found(&s)), c["found"], "{}", c["name"]);
    }
    for b in list(&v["buckets"]) {
        let (own, bucket) = (unhex(&b[0]), b[1].as_u64().unwrap() as usize);
        let got = dht_bucket_target(&own, bucket, &unhex(&b[2]));
        assert_eq!(json!(hex::encode(&got)), b[3], "bucket {bucket}");
        assert_eq!(dht_common_bits(&own, &got), bucket);
    }
}

/// `<id> <ip>`, port 4100.
fn node_at(v: &J) -> DhtNode {
    let (id, ip) = v.as_str().unwrap().split_once(' ').unwrap();
    DhtNode {
        ip: ip.parse().unwrap(),
        ..node(&json!(id))
    }
}

fn nodes_at(v: &J) -> Vec<DhtNode> {
    v.as_array()
        .map_or(vec![], |l| l.iter().map(node_at).collect())
}

fn texts(nodes: &[DhtNode]) -> J {
    let text = |n: &DhtNode| format!("{} {}", hex::encode(&n.id), n.ip);
    nodes.iter().map(text).collect()
}

/// Attackers with many IDs near the target, but few networks, do not take every place (DX1).
#[test]
fn few_of_one_subnet() {
    for c in list(&vectors()["subnetSearches"]) {
        let size = |key| c[key].as_u64().unwrap() as usize;
        let (target, own) = (unhex(&c["target"]), unhex(&c["self"]));
        let start = nodes_at(&c["start"]);
        let mut s = create_dht_search(&target, &own, start, size("paths"), size("perSubnet"));
        for (i, st) in list(&c["steps"]).iter().enumerate() {
            match st["event"].as_str().unwrap() {
                "answered" => {
                    dht_search_answered(&mut s, &node_at(&st["id"]), nodes_at(&st["named"]))
                }
                "slow" => dht_search_slow(&mut s, &node_at(&st["id"])),
                "failed" => dht_search_failed(&mut s, &node_at(&st["id"])),
                _ => {}
            }
            let ask = texts(&dht_search_next(&mut s));
            let got = json!([ask, dht_search_done(&s)]);
            let want = json!([st["ask"], st["done"]]);
            assert_eq!(got, want, "{}, step {i}", c["name"]);
        }
        assert_eq!(texts(&dht_search_found(&s)), c["found"], "{}", c["name"]);
    }
}

#[test]
fn times_of_publishing() {
    let v = vectors();
    for c in list(&v["schedules"]) {
        let mut s = DhtSchedule::new();
        for (i, st) in list(&c["steps"]).iter().enumerate() {
            let at = format!("{}, step {i}", c["name"]);
            let (now, random) = (st["now"].as_u64().unwrap(), st["random"].as_f64());
            let day = st["day"].as_u64().map(|d| d as u32);
            match st["event"].as_str().unwrap() {
                "due" => assert_eq!(dht_schedule_due(&mut s, now, random.unwrap()), day, "{at}"),
                "done" => dht_schedule_done(&mut s, day.unwrap(), now, st["ok"].as_bool().unwrap()),
                _ => dht_schedule_changed(&mut s, now, random.unwrap()),
            }
            let days: J = s
                .iter()
                .map(|(d, e)| json!([d, e.due, e.fails, e.out]))
                .collect();
            assert_eq!(days, st["days"], "{at}");
        }
    }
    for x in list(&v["searchDays"]) {
        let days = dht_search_days(x[0].as_u64().unwrap());
        assert_eq!(json!(days), x[1], "days at {}", x[0]);
    }
    let waits = [1, 2, 3, 4, 5, 6, 100].map(|n| dht_retry_ms(n) / 60_000);
    assert_eq!(waits, [1, 2, 4, 8, 10, 10, 10]);
    for x in list(&v["startRetries"]) {
        let fails = x[0].as_u64().unwrap() as u32;
        assert_eq!(json!(dht_start_retry_ms(fails)), x[1], "attempt {fails}");
    }
}

fn cached(rows: &J) -> Vec<DhtCached> {
    let row = |r: &J| {
        let ip = unhex(&r[1]);
        DhtCached {
            peer_id: PeerId(unhex(&r[0])),
            ip: <[u8; 4]>::try_from(ip.as_slice()).map_or_else(
                |_| IpAddr::from(<[u8; 16]>::try_from(ip.as_slice()).unwrap()),
                IpAddr::from,
            ),
            port: r[2].as_u64().unwrap() as u16,
            seen: r[3].as_u64().unwrap(),
        }
    };
    rows.as_array().unwrap().iter().map(row).collect()
}

#[test]
fn contacts_and_form_of_dht_cache() {
    let v = vectors();
    let dir = std::env::temp_dir().join(format!("alg-dht-cache-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("dht.cache");
    for c in list(&v["caches"]) {
        let (now, want) = (c["now"].as_u64().unwrap(), cached(&c["merged"]));
        let merged = dht_cache_merge(&cached(&c["table"]), &cached(&c["before"]), now);
        assert_eq!(merged, want, "{}", c["name"]);
        assert_eq!(encode_dht_cache(&merged).unwrap(), unhex(&c["file"]));
        assert_eq!(decode_dht_cache(&unhex(&c["file"])), Some(want.clone()));
        save_dht_cache(&file, &merged).unwrap();
        assert_eq!(load_dht_cache(&file, now), want, "{}", c["name"]);
    }
    for c in list(&v["badCaches"]) {
        assert_eq!(decode_dht_cache(&unhex(&c[1])), None, "{}", c[0]);
        std::fs::write(&file, unhex(&c[1])).unwrap();
        assert_eq!(load_dht_cache(&file, 0), [], "{}", c[0]);
    }
    save_dht_cache(&file, &[]).unwrap();
    assert!(!file.exists(), "no contacts, no file");
    save_dht_cache(&file, &[]).unwrap();
    assert_eq!(load_dht_cache(&file, 0), []);
    std::fs::remove_dir_all(&dir).unwrap();
}
