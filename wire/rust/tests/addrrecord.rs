//! Adress-Record gegen vectors/address-record.json (SPEC 2).
use alligator_wire::*;
use serde_json::Value as J;

fn vectors() -> J {
    let s = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../vectors/address-record.json"
    ))
    .unwrap();
    serde_json::from_str(&s).unwrap()
}

fn s<'a>(x: &'a J, k: &str) -> &'a str {
    x[k].as_str().unwrap()
}

#[test]
fn erzeugen_und_pruefen() {
    let v = vectors();
    for x in v["valid"].as_array().unwrap() {
        let profile = if s(x, "profile") == "pq" {
            Profile::Pq
        } else {
            Profile::Classic
        };
        let id = create_identity(&hex::decode(s(x, "seed")).unwrap(), profile).unwrap();
        let addrs: Vec<Vec<u8>> = x["addrs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| parse_multiaddr(a.as_str().unwrap()).unwrap())
            .collect();
        let now = x["now_ms"].as_u64().unwrap();
        let ttl = x["ttl"].as_u64().unwrap();
        let ek = x["static_ek"].as_bool().unwrap();
        let rec = create_address_record(&id, &addrs, ttl, now, ek).unwrap();
        assert_eq!(hex::encode(&rec), s(x, "record"), "{}", s(x, "name"));
        let r = parse_address_record(&rec).unwrap();
        assert_eq!(hex::encode(&r.peer_id.0), s(x, "peer_id"));
        assert_eq!((r.seq, r.ttl, r.static_ek.is_some()), (now, ttl, ek));
        assert_eq!(r.addrs, addrs);
    }
    for x in v["parse_valid"].as_array().unwrap() {
        let b = hex::decode(s(x, "record")).unwrap();
        assert!(
            parse_address_record(&b).is_ok(),
            "abgelehnt: {}",
            s(x, "name")
        );
    }
    for x in v["invalid"].as_array().unwrap() {
        let b = hex::decode(s(x, "record")).unwrap();
        assert!(
            parse_address_record(&b).is_err(),
            "angenommen: {}",
            s(x, "name")
        );
    }
}

#[test]
fn speicher() {
    let v = vectors();
    for c in v["store"].as_array().unwrap() {
        let mut b = create_address_book(c["capacity"].as_u64().unwrap() as usize);
        for (i, st) in c["steps"].as_array().unwrap().iter().enumerate() {
            let now = st["now_ms"].as_u64().unwrap();
            if s(st, "op") == "put" {
                let rec = hex::decode(s(st, "record")).unwrap();
                let (res, _) = put_address_record(&mut b, &rec, now);
                assert_eq!(res.code(), s(st, "result"), "{}, Schritt {i}", s(c, "name"));
            } else {
                let peer = PeerId(hex::decode(s(st, "peer_id")).unwrap());
                let got = get_address_record(&mut b, &peer, now)
                    .map(|(r, _)| hex::encode(r))
                    .unwrap_or_default();
                assert_eq!(got, s(st, "record"), "{}, Schritt {i}", s(c, "name"));
            }
        }
    }
}
