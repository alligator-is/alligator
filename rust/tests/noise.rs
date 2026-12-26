use alligator::*;
use serde_json::Value;

fn load(name: &str) -> Value {
    let p = format!("{}/../spec/vectors/{name}", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn hx(v: &Value) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

fn seed(v: &Value) -> [u8; 32] {
    hx(v).try_into().unwrap()
}

#[test]
fn handshake_vectors() {
    let f = load("noise-ik.json");
    for c in f["cases"].as_array().unwrap() {
        let app_key = c["app_key"].as_str().unwrap();
        assert_eq!(prologue(Profile::Classic, app_key), hx(&c["prologue"]));
        let m = c["messages"].as_array().unwrap();
        let (si, sr) = (seed(&c["init_seed"]), seed(&c["resp_seed"]));
        let remote = parse_peer_id(&hx(&c["init_remote_peer_id"])).unwrap();
        let (ei, er) = (hx(&c["init_ephemeral"]), hx(&c["resp_ephemeral"]));
        let mut hi = create_initiator(&HandshakeConfig {
            profile: Profile::Classic,
            app_key,
            seed: &si,
            remote: Some(&remote),
            ephemeral: Some(&ei),
            keys: None,
            kem_random: None,
            net: None,
        })
        .unwrap();
        let mut hr = create_responder(&HandshakeConfig {
            profile: Profile::Classic,
            app_key,
            seed: &sr,
            remote: None,
            ephemeral: Some(&er),
            keys: None,
            kem_random: None,
            net: None,
        })
        .unwrap();
        let m1 = write_handshake(&mut hi, &hx(&m[0]["payload"])).unwrap();
        assert_eq!(m1, hx(&m[0]["ciphertext"]));
        assert_eq!(read_handshake(&mut hr, &m1).unwrap(), hx(&m[0]["payload"]));
        let m2 = write_handshake(&mut hr, &hx(&m[1]["payload"])).unwrap();
        assert_eq!(m2, hx(&m[1]["ciphertext"]));
        assert_eq!(read_handshake(&mut hi, &m2).unwrap(), hx(&m[1]["payload"]));
        let mut ti = finish_handshake(hi).unwrap();
        let mut tr = finish_handshake(hr).unwrap();
        assert_eq!(ti.handshake_hash, hx(&c["handshake_hash"]));
        assert_eq!(tr.handshake_hash, hx(&c["handshake_hash"]));
        assert_eq!(ti.k1.to_vec(), hx(&c["k1"]));
        assert_eq!(ti.k2.to_vec(), hx(&c["k2"]));
        for (i, x) in m[2..].iter().enumerate() {
            let (from, to) = if i % 2 == 0 {
                (&mut ti, &mut tr)
            } else {
                (&mut tr, &mut ti)
            };
            let ct = encrypt(from, &hx(&x["payload"])).unwrap();
            assert_eq!(ct, hx(&x["ciphertext"]));
            assert_eq!(decrypt(to, &ct).unwrap(), hx(&x["payload"]));
        }
        let wrong_key = c["wrong_app_key"].as_str().unwrap();
        for (profile, key) in [(Profile::Classic, wrong_key), (Profile::Pq, app_key)] {
            let mut hw = create_responder(&HandshakeConfig {
                profile,
                app_key: key,
                seed: &sr,
                remote: None,
                ephemeral: None,
                keys: None,
                kem_random: None,
                net: None,
            })
            .unwrap();
            assert_eq!(
                read_handshake(&mut hw, &hx(&m[0]["ciphertext"])),
                Err(HandshakeError)
            );
        }
        let mut bad = hx(&m[0]["ciphertext"]);
        *bad.last_mut().unwrap() ^= 1;
        let mut hb = create_responder(&HandshakeConfig {
            profile: Profile::Classic,
            app_key,
            seed: &sr,
            remote: None,
            ephemeral: None,
            keys: None,
            kem_random: None,
            net: None,
        })
        .unwrap();
        assert!(read_handshake(&mut hb, &bad).is_err());
    }
    for s in f["remote_static_small_order"].as_array().unwrap() {
        let u = hx(&s["u"]);
        let mut hs = create_handshake_raw(&RawHandshakeConfig {
            initiator: true,
            prologue: b"",
            static_secret: &[1u8; 32],
            remote_static: Some(&u),
            ephemeral: None,
        })
        .unwrap();
        assert!(
            write_handshake(&mut hs, b"").is_err(),
            "small order accepted: {}",
            s["reason"]
        );
    }
}

#[test]
fn cacophony() {
    for v in load("cacophony-ik.json")["vectors"].as_array().unwrap() {
        let m = v["messages"].as_array().unwrap();
        let (ip, is, ie, irs) = (
            hx(&v["init_prologue"]),
            hx(&v["init_static"]),
            hx(&v["init_ephemeral"]),
            hx(&v["init_remote_static"]),
        );
        let (rp, rs, re) = (
            hx(&v["resp_prologue"]),
            hx(&v["resp_static"]),
            hx(&v["resp_ephemeral"]),
        );
        let mut hi = create_handshake_raw(&RawHandshakeConfig {
            initiator: true,
            prologue: &ip,
            static_secret: &is,
            remote_static: Some(&irs),
            ephemeral: Some(&ie),
        })
        .unwrap();
        let mut hr = create_handshake_raw(&RawHandshakeConfig {
            initiator: false,
            prologue: &rp,
            static_secret: &rs,
            remote_static: None,
            ephemeral: Some(&re),
        })
        .unwrap();
        let m1 = write_handshake(&mut hi, &hx(&m[0]["payload"])).unwrap();
        assert_eq!(m1, hx(&m[0]["ciphertext"]));
        read_handshake(&mut hr, &m1).unwrap();
        let m2 = write_handshake(&mut hr, &hx(&m[1]["payload"])).unwrap();
        assert_eq!(m2, hx(&m[1]["ciphertext"]));
        read_handshake(&mut hi, &m2).unwrap();
        let mut ti = finish_handshake(hi).unwrap();
        let mut tr = finish_handshake(hr).unwrap();
        assert_eq!(ti.handshake_hash, hx(&v["handshake_hash"]));
        for (i, x) in m[2..].iter().enumerate() {
            let from = if i % 2 == 0 { &mut ti } else { &mut tr };
            assert_eq!(
                encrypt(from, &hx(&x["payload"])).unwrap(),
                hx(&x["ciphertext"])
            );
        }
    }
}

/// Settings of the two ends for the tests of a handshake that fails.
fn ends(remote: &PeerId) -> (HandshakeConfig<'_>, HandshakeConfig<'_>) {
    let end = |seed, remote| HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    };
    (end(&[1; 32], Some(remote)), end(&[2; 32], None))
}

/// After a message that could not be written or read, a handshake is good for nothing any more
/// (SPEC 4, PLANUNG HS4).
#[test]
fn a_failed_handshake_cannot_go_on() {
    let remote = create_identity(&[2; 32], Profile::Classic).unwrap().peer_id;
    let (i, r) = ends(&remote);
    // writing: more than fits into one message
    let mut hi = create_initiator(&i).unwrap();
    assert!(write_handshake(&mut hi, &vec![0; 65_536]).is_err());
    assert!(write_handshake(&mut hi, b"x").is_err());
    assert!(finish_handshake(hi).is_err());
    // the same at the answering side, after a good message 1
    let mut hi = create_initiator(&i).unwrap();
    let mut hr = create_responder(&r).unwrap();
    let m1 = write_handshake(&mut hi, b"x").unwrap();
    assert_eq!(read_handshake(&mut hr, &m1).unwrap(), b"x");
    assert!(write_handshake(&mut hr, &vec![0; 65_536]).is_err());
    assert!(write_handshake(&mut hr, b"y").is_err());
    assert!(remote_static(&hr).is_none());
    assert!(finish_handshake(hr).is_err());
    // reading: the good message 1 after a changed one
    let mut hr = create_responder(&r).unwrap();
    let mut bad = m1.clone();
    *bad.last_mut().unwrap() ^= 1;
    assert!(read_handshake(&mut hr, &bad).is_err());
    assert!(read_handshake(&mut hr, &m1).is_err());
    // and the good message 2 after a changed one
    let mut hr = create_responder(&r).unwrap();
    read_handshake(&mut hr, &m1).unwrap();
    let m2 = write_handshake(&mut hr, b"y").unwrap();
    let mut bad = m2.clone();
    *bad.last_mut().unwrap() ^= 1;
    assert!(read_handshake(&mut hi, &bad).is_err());
    assert!(read_handshake(&mut hi, &m2).is_err());
    assert!(finish_handshake(hi).is_err());
}
