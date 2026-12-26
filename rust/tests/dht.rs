//! Entries, messages and packets of the own DHT (SPEC 2.1, PLANUNG 4d.1) against vectors/dht.json.

use alligator::*;
use serde_json::{Value as J, json};
use std::net::IpAddr;

fn vectors() -> J {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec/vectors/dht.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn unhex(v: &J) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

fn fixed<const N: usize>(v: &J) -> [u8; N] {
    unhex(v).try_into().unwrap()
}

/// The list `key`, with at least `min` entries.
fn list<'a>(v: &'a J, key: &str, min: usize) -> &'a [J] {
    let l = v[key].as_array().unwrap();
    assert!(l.len() >= min, "{key}: vectors missing");
    l
}

fn day(x: &J) -> u32 {
    x["day"].as_u64().unwrap() as u32
}

fn k_net(x: &J) -> [u8; 32] {
    let k = net_key(x["app_key"].as_str().unwrap());
    k.try_into().unwrap()
}

#[test]
fn derived_keys_and_ids() {
    for x in list(&vectors(), "derived", 5) {
        let peer = parse_peer_id(&unhex(&x["peer_id"])).unwrap();
        let k = k_net(x);
        let blind = dht_blind_key(&k, &peer, day(x)).unwrap();
        let got = [
            k,
            dht_packet_key(&k),
            dht_node_id(&k, &peer),
            blind,
            dht_target(&blind),
            dht_record_key(&k, &peer, day(x)),
        ];
        let want = [
            "k_net",
            "packet_key",
            "node_id",
            "blind_key",
            "target",
            "record_key",
        ];
        assert_eq!(got, want.map(|f| fixed::<32>(&x[f])), "{}", x["name"]);
    }
}

#[test]
fn entries() {
    let v = vectors();
    for x in list(&v, "entries", 5) {
        let name = &x["name"];
        let profile = match x["profile"].as_str() {
            Some("classic") => Profile::Classic,
            _ => Profile::Pq,
        };
        let id = create_identity(&unhex(&x["seed"]), profile).unwrap();
        let addrs: Vec<Vec<u8>> = x["addrs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| parse_multiaddr(a.as_str().unwrap()).unwrap())
            .collect();
        let (ttl, now) = (x["ttl"].as_u64().unwrap(), x["now"].as_u64().unwrap());
        let nonce = fixed(&x["nonce"]);
        let e = create_dht_entry(&id, &k_net(x), &addrs, ttl, now, day(x), &nonce).unwrap();
        assert_eq!(encode_dht_entry(&e), unhex(&x["hex"]), "{name}");
        assert_eq!((e.seq, Some(e.exp)), (now, x["exp"].as_u64()), "{name}");
        let rec = open_dht_entry(&e, &k_net(x), &id.peer_id, day(x), now).unwrap();
        assert_eq!(rec, unhex(&x["record"]), "{name}");
        assert!(rec.len() <= DHT_MAX_RECORD_LEN, "{name}");
        let kept = parse_address_record(&rec).unwrap().addrs.len() as u64;
        assert_eq!(Some(kept), x["kept"].as_u64(), "{name}");
    }
    for x in list(&v, "opened", 20) {
        let name = &x["name"];
        let b = unhex(&x["hex"]);
        let e = decode_dht_entry(&b).unwrap();
        assert_eq!(encode_dht_entry(&e), b, "{name}");
        assert_eq!(
            Some(verify_dht_entry(&e)),
            x["verifies"].as_bool(),
            "{name}"
        );
        let peer = parse_peer_id(&unhex(&x["peer_id"])).unwrap();
        let now = x["now"].as_u64().unwrap();
        let got = open_dht_entry(&e, &k_net(x), &peer, day(x), now);
        assert_eq!(got.err().unwrap_or(""), x["result"], "{name}");
    }
    for x in list(&v, "bad_entries", 15) {
        let got = decode_dht_entry(&unhex(&x["hex"]));
        assert_eq!(got, Err(DhtError::Entry), "{}", x["name"]);
    }
}

#[test]
fn entries_that_cannot_be_made() {
    let id = create_identity(&[1; 32], Profile::Pq).unwrap();
    let k = net_key("x");
    let now = 20_810 * 86_400_000;
    let udp = parse_multiaddr("/ip4/203.0.113.7/udp/4100").unwrap();
    let make = |addrs: &[Vec<u8>], ttl, now, day| {
        create_dht_entry(&id, &k, addrs, ttl, now, day, &[0; 12]).err()
    };
    assert_eq!(make(&[udp], 7200, now, 20_810), Some(DhtError::Addr));
    assert_eq!(make(&[], 0, now, 20_810), Some(DhtError::Entry));
    // the day has been over for more than an hour
    assert_eq!(
        make(&[], 7200, now + 3_600_001, 20_809),
        Some(DhtError::Entry)
    );
    assert_eq!(make(&[], 7200, now + 3_600_000, 20_809), None);
}

fn ip_hex(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(a) => hex::encode(a.octets()),
        IpAddr::V6(a) => hex::encode(a.octets()),
    }
}

fn contacts_json(kind: &str, cs: &[DhtContact]) -> J {
    let one = |c: &DhtContact| json!({"peer_id": hex::encode(&c.peer_id.0), "ip": ip_hex(c.ip), "port": c.port});
    json!({"kind": kind, "contacts": cs.iter().map(one).collect::<Vec<_>>()})
}

/// A message in the form of dht.json.
fn message_json(m: &DhtMessage) -> J {
    let entry = |e: &DhtEntry| hex::encode(encode_dht_entry(e));
    match m {
        DhtMessage::Request(r) => {
            let query = match &r.query {
                DhtQuery::Ping => json!({"kind": "ping"}),
                DhtQuery::FindNode(t) => json!({"kind": "find_node", "target": hex::encode(t)}),
                DhtQuery::FindValue(t) => json!({"kind": "find_value", "target": hex::encode(t)}),
                DhtQuery::Store(e) => json!({"kind": "store", "entry": entry(e)}),
            };
            let sender = r
                .sender
                .as_ref()
                .map(|s| json!({"peer_id": hex::encode(&s.peer_id.0), "tcp_port": s.tcp_port}));
            json!({"txid": hex::encode(r.txid), "t": r.t, "query": query, "sender": sender})
        }
        DhtMessage::Answer(a) => {
            let reply = match &a.reply {
                DhtReply::Pong { observed, tcp_port } => {
                    json!({"kind": "ping", "observed": {"ip": ip_hex(observed.0), "port": observed.1}, "tcp_port": tcp_port})
                }
                DhtReply::Nodes(cs) => contacts_json("find_node", cs),
                DhtReply::NotFound(cs) => contacts_json("find_value", cs),
                DhtReply::Found(e) => json!({"kind": "find_value", "entry": entry(e)}),
                DhtReply::Stored(r) => json!({"kind": "store", "result": r}),
            };
            json!({"txid": hex::encode(a.txid), "peer_id": hex::encode(&a.peer_id.0), "sig": hex::encode(a.sig), "reply": reply})
        }
    }
}

#[test]
fn messages_and_packets() {
    let v = vectors();
    let key = fixed(&v["packet_key"]);
    for x in list(&v, "messages", 15) {
        let name = &x["name"];
        let b = unhex(&x["hex"]);
        let m = decode_dht_message(&b).unwrap();
        let (want, again) = match &m {
            DhtMessage::Request(r) => (&x["request"], encode_dht_request(r)),
            DhtMessage::Answer(a) => {
                let to = unhex(&x["to"]);
                assert!(verify_dht_answer(&to, a), "{name}");
                let id = create_identity(&unhex(&x["seed"]), peer_id_profile(&a.peer_id)).unwrap();
                let a = create_dht_answer(&id, &to, a.txid, a.reply.clone()).unwrap();
                (&x["answer"], encode_dht_answer(&a))
            }
        };
        assert_eq!(again.as_ref(), Ok(&b), "{name}");
        assert_eq!(&message_json(&m), want, "{name}");
        let p = seal_dht_packet(&key, &b, &fixed(&x["nonce"])).unwrap();
        assert_eq!(p, unhex(&x["packet"]), "{name}");
        assert_eq!(open_dht_packet(&key, &p), Ok(b), "{name}");
    }
    for x in list(&v, "bad_signatures", 5) {
        match decode_dht_message(&unhex(&x["hex"])) {
            Ok(DhtMessage::Answer(a)) => {
                assert!(!verify_dht_answer(&unhex(&x["to"]), &a), "{}", x["name"])
            }
            other => panic!("{}: {other:?}", x["name"]),
        }
    }
    for x in list(&v, "bad_messages", 40) {
        let got = decode_dht_message(&unhex(&x["hex"]));
        assert_eq!(got, Err(DhtError::Message), "{}", x["name"]);
    }
    for x in list(&v, "bad_packets", 15) {
        let got = open_dht_packet(&key, &unhex(&x["hex"]));
        assert_eq!(got, Err(DhtError::Packet), "{}", x["name"]);
    }
}

/// The largest messages there can be fit their packets, and an answer is at most three times as
/// large as the request (DH5).
#[test]
fn sizes() {
    let id = create_identity(&[1; 32], Profile::Pq).unwrap();
    let max = (1 << 53) - 1;
    let entry = DhtEntry {
        blind_key: [2; 32],
        seq: max,
        exp: max,
        ct: vec![3; DHT_SEALED_RECORD_LEN],
        sig: [4; 64],
    };
    assert_eq!(DHT_SEALED_RECORD_LEN, 798);
    let ip: IpAddr = "2001:db8::7".parse().unwrap();
    let contact = DhtContact {
        peer_id: id.peer_id.clone(),
        ip,
        port: 65_535,
    };
    let contacts = vec![contact.clone(); DHT_MAX_CONTACTS];
    let pong = DhtReply::Pong {
        observed: (ip, 65_535),
        tcp_port: Some(65_535),
    };
    let (small, medium, large) = (DHT_PACKET_SMALL, DHT_PACKET_MEDIUM, DHT_PACKET_LARGE);
    let cases = [
        (DhtQuery::Ping, small, vec![pong], small),
        (
            DhtQuery::FindNode([5; 32]),
            medium,
            vec![DhtReply::Nodes(contacts.clone())],
            large,
        ),
        (
            DhtQuery::FindValue([5; 32]),
            medium,
            vec![DhtReply::Found(entry.clone()), DhtReply::NotFound(contacts)],
            large,
        ),
        (
            DhtQuery::Store(entry),
            large,
            vec![DhtReply::Stored("full")],
            small,
        ),
    ];
    for (query, request, replies, answer) in cases {
        let r = DhtRequest {
            txid: [6; 8],
            t: max,
            query,
            sender: Some(DhtSender {
                peer_id: id.peer_id.clone(),
                tcp_port: Some(65_535),
            }),
        };
        let p = seal_dht_packet(&[7; 32], &encode_dht_request(&r).unwrap(), &[0; 12]).unwrap();
        assert_eq!(p.len(), request, "{r:?}");
        for reply in replies {
            let a = create_dht_answer(&id, &[], [6; 8], reply).unwrap();
            let p = seal_dht_packet(&[7; 32], &encode_dht_answer(&a).unwrap(), &[0; 12]).unwrap();
            assert_eq!(p.len(), answer, "{a:?}");
        }
        assert!(answer <= 3 * request);
    }
    let nine = DhtReply::Nodes(vec![contact; DHT_MAX_CONTACTS + 1]);
    let a = create_dht_answer(&id, &[], [6; 8], nine).unwrap();
    assert_eq!(encode_dht_answer(&a), Err(DhtError::Message));
}

#[test]
fn start_contacts() {
    let id = create_identity(&[1; 32], Profile::Pq).unwrap();
    let peer = peer_id_text(&id.peer_id);
    let target = |s: &str| dht_bootstrap_target(&parse_multiaddr(s).unwrap()).ok();
    let want = |network, host: &str, port, peer_id| {
        Some(DhtBootstrap {
            network,
            host: host.into(),
            port,
            peer_id,
        })
    };
    let host = "dht.example.org";
    assert_eq!(
        target("/ip4/203.0.113.7/udp/4100"),
        want("udp", "203.0.113.7", 4100, None)
    );
    assert_eq!(
        target(&format!("/ip6/2001:db8::7/udp/1/alg-dht/{peer}")),
        want("udp", "2001:db8::7", 1, Some(id.peer_id.clone()))
    );
    assert_eq!(
        target(&format!("/dns/{host}/udp/65535")),
        want("udp", host, 65_535, None)
    );
    assert_eq!(
        target(&format!("/dns4/{host}/udp/4100")),
        want("udp4", host, 4100, None)
    );
    assert_eq!(
        target(&format!("/dns6/{host}/udp/4100")),
        want("udp6", host, 4100, None)
    );
    for s in [
        "/ip4/203.0.113.7/udp/0",
        "/ip4/203.0.113.7/tcp/4100",
        "/ip4/203.0.113.7/tcp/4100/udp/4100",
        "/ip4/203.0.113.7/udp/4100/tcp/4100",
        "/udp/4100",
        "/unix/udp/4100",
    ] {
        assert_eq!(target(s), None, "{s}");
    }
    assert_eq!(target(&format!("/udp/4100/alg-dht/{peer}")), None);
}
