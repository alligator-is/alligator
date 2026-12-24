//! Pure parts of the Mainline DHT against vectors/mainline.json (SPEC 2.5): bencoding, messages,
//! entry, cache.

use alligator::*;
use serde_json::Value as J;

fn vectors() -> J {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec/vectors/mainline.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn list(v: &J) -> &Vec<J> {
    let l = v.as_array().unwrap();
    assert!(!l.is_empty());
    l
}

fn s(v: &J) -> &str {
    v.as_str().unwrap()
}

fn u(v: &J) -> u64 {
    v.as_u64().unwrap()
}

fn hx(v: &J) -> Vec<u8> {
    hex::decode(s(v)).unwrap()
}

fn sized<const N: usize>(v: &J) -> [u8; N] {
    hx(v).try_into().unwrap()
}

fn entry(v: &J) -> MainlineEntry {
    MainlineEntry {
        k: sized(&v["k"]),
        seq: u(&v["seq"]),
        sig: sized(&v["sig"]),
        v: hx(&v["v"]),
    }
}

/// A value of the vectors: `{s: hex}`, `{i}`, `{l: []}` or `{d: [[hex, value]]}`.
fn value(v: &J) -> Bencode {
    let (kind, x) = v.as_object().unwrap().iter().next().unwrap();
    match kind.as_str() {
        "s" => Bencode::Bytes(hx(x)),
        "i" => Bencode::Int(x.as_i64().unwrap()),
        "l" => Bencode::List(x.as_array().unwrap().iter().map(value).collect()),
        _ => {
            let all = x.as_array().unwrap().iter();
            Bencode::Dict(all.map(|p| (hx(&p[0]), value(&p[1]))).collect())
        }
    }
}

#[test]
fn bencoding_per_the_vectors() {
    let v = vectors();
    for x in list(&v["bencode"]["valid"]) {
        let want = value(&x["value"]);
        assert_eq!(decode_bencode(&hx(&x["hex"])), Some(want.clone()), "{x}");
        assert_eq!(decode_bencode(&encode_bencode(&want)), Some(want), "{x}");
    }
    for x in list(&v["bencode"]["invalid"]) {
        assert_eq!(decode_bencode(&hx(&x["hex"])), None, "{}", x["what"]);
    }
}

#[test]
fn strangers_cannot_make_reading_fail_in_another_way() {
    assert_eq!(decode_bencode("l".repeat(1500).as_bytes()), None);
    assert_eq!(decode_bencode("d1:a".repeat(300).as_bytes()), None);
    let deep = "l".repeat(BENCODE_DEPTH) + &"e".repeat(BENCODE_DEPTH);
    assert!(decode_bencode(deep.as_bytes()).is_some());
    let v = vectors();
    let starts: Vec<Vec<u8>> = list(&v["answers"]).iter().map(|x| hx(&x["hex"])).collect();
    let mut noise = [0u8; 64];
    for i in 0..20_000 {
        let mut b = starts[i % starts.len()].clone();
        getrandom::fill(&mut noise).unwrap();
        if !b.is_empty() {
            let n = b.len();
            b[noise[0] as usize % n] = noise[1];
            b[noise[2] as usize * 7 % n] = b"dlie0123456789:"[noise[3] as usize % 15];
        }
        decode_mainline_answer(&b); // never panics
        decode_mainline_answer(&noise[4..4 + i % 60]);
    }
}

#[test]
fn messages_per_the_vectors() {
    let v = vectors();
    for x in list(&v["requests"]) {
        let q = match s(&x["kind"]) {
            "ping" => MainlineQuery::Ping,
            "find_node" => MainlineQuery::FindNode(sized(&x["target"])),
            "get" => MainlineQuery::Get(sized(&x["target"])),
            _ => MainlineQuery::Put {
                token: hx(&x["token"]),
                entry: entry(&x["item"]),
            },
        };
        let got = encode_mainline_query(&hx(&x["t"]), &sized(&x["id"]), &q);
        assert_eq!(hex::encode(&got), s(&x["hex"]), "{}", x["kind"]);
        assert_eq!(
            decode_mainline_answer(&got),
            None,
            "no question is answered"
        );
    }
    for x in list(&v["answers"]) {
        let (what, want) = (&x["what"], &x["result"]);
        let Some(a) = decode_mainline_answer(&hx(&x["hex"])) else {
            assert!(want.is_null(), "{what}");
            continue;
        };
        assert_eq!(hex::encode(&a.txid), s(&want["t"]), "{what}");
        assert_eq!(a.reply.is_none(), want["refused"] == true, "{what}");
        let Some(r) = a.reply else { continue };
        let nodes: Vec<J> = (r.nodes.iter())
            .map(|n| serde_json::json!([hex::encode(n.id), n.ip.to_string(), n.port]))
            .collect();
        assert_eq!(hex::encode(r.id), s(&want["id"]), "{what}");
        assert_eq!(&J::Array(nodes), &want["nodes"], "{what}");
        let token = r.token.map(hex::encode);
        assert_eq!(token.as_deref(), want["token"].as_str(), "{what}");
        let item = Some(&want["item"]).filter(|i| !i.is_null()).map(entry);
        assert_eq!(r.entry, item, "{what}");
    }
}

#[test]
fn the_example_of_bep_44() {
    let v = &vectors()["bep44"];
    let signable = pkarr_signable(u(&v["seq"]), &hx(&v["v"]));
    let k = sized(&v["k"]);
    assert_eq!(hex::encode(&signable), s(&v["signable"]));
    assert_eq!(hex::encode(mainline_target(&k)), s(&v["target"]));
    assert!(verify_ed25519(&hx(&v["sig"]), &signable, &k));
    let key = BlindedKey {
        scalar: sized(&v["scalar"]),
        prefix: sized(&v["prefix"]),
        public_key: k,
    };
    let sig = sign_blinded(&key, &signable).unwrap();
    assert_eq!(hex::encode(sig), s(&v["sig"]));
}

#[test]
fn entries_per_the_vectors() {
    let v = vectors();
    for x in list(&v["keys"]) {
        let peer = parse_peer_id(&hx(&x["peerId"])).unwrap();
        let (k_net, day) = (net_key(s(&x["appKey"])), u(&x["day"]) as u32);
        let h = mainline_blind_factor(&k_net, &peer, day);
        let m_key = mainline_key(&k_net, &peer, day).unwrap();
        let own = create_blinded_key(&sized(&x["seed"]), &h);
        assert_eq!(hex::encode(&k_net), s(&x["kNet"]));
        assert_eq!(hex::encode(h), s(&x["factor"]));
        assert_eq!(hex::encode(m_key), s(&x["mKey"]));
        assert_eq!(own.public_key, m_key);
        assert_eq!(hex::encode(own.scalar), s(&x["scalar"]));
        assert_eq!(hex::encode(mainline_target(&m_key)), s(&x["target"]));
    }
    for x in list(&v["created"]) {
        let what = s(&x["what"]);
        let profile = match s(&x["profile"]) {
            "pq" => Profile::Pq,
            _ => Profile::Classic,
        };
        let id = create_identity(&hx(&x["seed"]), profile).unwrap();
        assert_eq!(hex::encode(&id.peer_id.0), s(&x["peerId"]), "{what}");
        let addrs = x["addrs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| parse_multiaddr(s(a)));
        let addrs: Vec<Vec<u8>> = addrs.map(Result::unwrap).collect();
        let (k_net, day) = (net_key(s(&x["appKey"])), u(&x["day"]) as u32);
        let got = create_mainline_entry(&id, &k_net, &addrs, u(&x["seq"]), day, &hx(&x["nonce"]));
        let got = got.unwrap();
        assert_eq!(got, entry(x), "{what}");
        assert!(MAINLINE_SIZES.contains(&got.v.len()), "{what}");
        assert_eq!(decode_dns(&got.v).unwrap().additionals.len(), 1, "{what}");
    }
    for x in list(&v["read"]) {
        let peer = parse_peer_id(&hx(&x["peerId"])).unwrap();
        let k_net = net_key(s(&x["appKey"]));
        let m_key = mainline_key(&k_net, &peer, u(&x["day"]) as u32).unwrap();
        let r = open_mainline_entry(&entry(&x["item"]), &m_key, &peer, &k_net, u(&x["nowMs"]));
        let got = match r {
            Err(e) => serde_json::json!({ "error": e }),
            Ok(addrs) => {
                let texts = addrs.iter().map(|a| multiaddr_text(a).unwrap());
                serde_json::json!({ "addrs": texts.collect::<Vec<_>>() })
            }
        };
        assert_eq!(got, x["result"], "{}", x["what"]);
    }
}

#[test]
fn cache_per_the_vectors() {
    let v = &vectors()["cache"];
    let contacts: Vec<DhtCached> = (list(&v["contacts"]).iter())
        .map(|c| DhtCached {
            peer_id: PeerId(hx(&c[0])),
            ip: s(&c[1]).parse().unwrap(),
            port: u(&c[2]) as u16,
            seen: u(&c[3]),
        })
        .collect();
    let bytes = encode_dht_cache(&contacts).unwrap();
    assert_eq!(hex::encode(&bytes), s(&v["hex"]));
    assert_eq!(decode_mainline_cache(&bytes), Some(contacts));
    for x in list(&v["invalid"]) {
        assert_eq!(decode_mainline_cache(&hx(&x["hex"])), None, "{}", x["what"]);
    }
}
