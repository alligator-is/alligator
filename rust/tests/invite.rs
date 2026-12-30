//! Invites against vectors/invite.json (PLANUNG 68, EL5–EL8).
use alligator::qr::{Ecc, qr_data};
use alligator::*;
use serde_json::Value as J;

fn s<'a>(x: &'a J, k: &str) -> &'a str {
    x[k].as_str().unwrap()
}

fn addrs(x: &J, k: &str) -> Vec<Vec<u8>> {
    x[k].as_array()
        .unwrap()
        .iter()
        .map(|a| parse_multiaddr(a.as_str().unwrap()).unwrap())
        .collect()
}

fn invite(x: &J) -> Invite {
    let profile = if s(x, "profile") == "pq" {
        Profile::Pq
    } else {
        Profile::Classic
    };
    let id = create_identity(&hex::decode(s(x, "seed")).unwrap(), profile).unwrap();
    Invite {
        peer_id: id.peer_id,
        addrs: if x.get("addrs").is_some() {
            addrs(x, "addrs")
        } else {
            vec![]
        },
        code: hex::decode(s(x, "code")).unwrap(),
        expires: x["expires"].as_u64().unwrap(),
        flags: x["flags"].as_u64().unwrap(),
        net: x.get("net").map(|n| n.as_str().unwrap().to_string()),
    }
}

fn vectors() -> J {
    let raw = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../spec/vectors/invite.json"
    ))
    .unwrap();
    serde_json::from_str(&raw).unwrap()
}

#[test]
fn invite_vectors() {
    let v = vectors();
    for x in v["valid"].as_array().unwrap() {
        let inv = invite(x);
        let text = invite_text(&inv).unwrap();
        assert_eq!(text, s(x, "text"), "{}", s(x, "name"));
        assert_eq!(parse_invite(&text).unwrap(), inv, "{}", s(x, "name"));
        assert_eq!(hex::encode(invite_code_hash(&inv.code)), s(x, "code_hash"));
        assert_eq!(invite_id(&inv.code), s(x, "id"));
    }
    for x in v["too_long"].as_array().unwrap() {
        let inv = invite(x);
        assert_eq!(
            invite_text(&inv),
            Err(InviteError::TooLong),
            "{}",
            s(x, "name")
        );
        assert_eq!(parse_invite(s(x, "text")).unwrap(), inv, "{}", s(x, "name"));
    }
    for x in v["fit"].as_array().unwrap() {
        let inv = invite(x);
        let (text, taken) = fit_invite(&inv, &addrs(x, "candidates")).unwrap();
        assert_eq!(text, s(x, "text"), "{}", s(x, "name"));
        assert_eq!(taken, addrs(x, "addrs"), "{}", s(x, "name"));
    }
    for x in v["aliases"].as_array().unwrap() {
        let inv = parse_invite(s(x, "text")).unwrap();
        assert_eq!(invite_text(&inv).unwrap(), s(x, "is"), "{}", s(x, "name"));
    }
    for x in v["invalid"].as_array().unwrap() {
        assert_eq!(
            parse_invite(s(x, "text")),
            Err(InviteError::Invalid),
            "accepted: {}",
            s(x, "name")
        );
    }
}

/// Every created invite fits a QR code of version 12 with error correction M in
/// alphanumeric mode, up to `INVITE_CHARS` one of version 10 (EL7); the link of the app too if
/// the prefix goes as a byte segment.
#[test]
fn invite_qr_version() {
    let v = vectors();
    for x in v["valid"].as_array().unwrap() {
        let up = s(x, "text").to_ascii_uppercase();
        let ver = qr_data(&up, Ecc::M).unwrap().version;
        let most = if up.len() <= INVITE_CHARS { 10 } else { 12 };
        assert!(ver <= most, "{}: version {ver}", s(x, "name"));
    }
    let pq_relay = v["valid"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| s(x, "name") == "pq, relay address")
        .unwrap();
    assert_eq!(s(pq_relay, "profile"), "pq");
    assert!(s(pq_relay, "text").len() <= INVITE_CHARS);
    for (n, version) in [(INVITE_CHARS, 10), (MAX_INVITE_CHARS, 12)] {
        assert_eq!(qr_data(&"A".repeat(n), Ecc::M).unwrap().version, version);
    }
}

// ---------------------------------------------------------------------------
// At the inviting node (step 4c.3): records, tokens of the invitation root, revocations

fn unhex(s: &str) -> Vec<u8> {
    hex::decode(s).unwrap()
}

#[test]
fn record_vectors() {
    let v = vectors();
    let records = v["records"].as_array().unwrap();
    let old = v["old_records"].as_array().unwrap();
    let invalid = v["invalid_records"].as_array().unwrap();
    assert!(!records.is_empty() && !old.is_empty() && !invalid.is_empty());
    for x in records {
        let name = s(x, "name");
        let opt = |k: &str| x[k].as_str().map(String::from);
        let r = InviteRecord {
            code_hash: unhex(s(x, "code_hash")),
            groups: x["groups"]
                .as_array()
                .unwrap()
                .iter()
                .map(|g| g.as_str().unwrap().to_string())
                .collect(),
            uses: x["uses"].as_u64().unwrap(),
            expires: x["expires"].as_u64().unwrap(),
            valid_s: x["valid_s"].as_u64().unwrap(),
            flags: x["flags"].as_u64().unwrap(),
            anywhere: x["anywhere"].as_bool().unwrap(),
            created: x["created"].as_u64().unwrap(),
            label: opt("label"),
            net: opt("net"),
            redeemed: x["redeemed"]
                .as_array()
                .unwrap()
                .iter()
                .map(|d| InviteRedemption {
                    peer: unhex(s(d, "peer")),
                    time: d["time"].as_u64().unwrap(),
                    until: d["until"].as_u64().unwrap(),
                    tokens: d["tokens"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|t| (unhex(s(t, "token")), t["seal"].as_str().map(unhex)))
                        .collect(),
                    groups: d["groups"]
                        .as_array()
                        .map(|a| a.iter().map(|g| g.as_str().unwrap().to_owned()).collect()),
                })
                .collect(),
            via: match &x["via"] {
                J::Array(a) => a.iter().map(|p| unhex(p.as_str().unwrap())).collect(),
                _ => vec![],
            },
        };
        let b = encode_invite_record(&r);
        assert_eq!(hex::encode(&b), s(x, "record"), "{name}");
        assert_eq!(r.id(), s(x, "id"), "{name}");
        assert_eq!(decode_invite_record(&b).as_ref(), Some(&r), "{name}");
    }
    for x in old {
        let name = s(x, "name");
        assert_ne!(s(x, "old"), s(x, "record"), "{name}");
        let r = decode_invite_record(&unhex(s(x, "old"))).expect(name);
        assert_eq!(
            hex::encode(encode_invite_record(&r)),
            s(x, "record"),
            "{name}"
        );
    }
    for x in invalid {
        assert!(
            decode_invite_record(&unhex(s(x, "record"))).is_none(),
            "{}",
            s(x, "name")
        );
    }
}

/// Precheck, holder, groups, expiry, node check, seal in pq; revocation by the root (EL13, EL18).
#[test]
fn token_of_the_invitation_root() {
    let now = 1_800_000_000;
    let node_a = create_identity(&[2; 32], Profile::Classic)
        .unwrap()
        .peer_id
        .0;
    let holder = create_identity(&[4; 32], Profile::Classic)
        .unwrap()
        .peer_id
        .0;
    for p in [Profile::Classic, Profile::Pq] {
        let r = alligator::issue::create_root(&[11; 32], p).unwrap();
        let g = InviteGrant {
            holder: holder.clone(),
            groups: vec!["chat".into(), "files.read".into()],
            node: Some(node_a.clone()),
            valid_s: 3600,
            via: vec![],
        };
        let tb = issue_invite_token(&r, &g, now).unwrap();
        token_precheck(&tb.token, DEFAULT_TOKEN_LIMITS).unwrap();
        let pk = biscuit_auth::PublicKey::from_bytes(
            &r.ed25519_public,
            biscuit_auth::Algorithm::Ed25519,
        )
        .unwrap();
        let tok = biscuit_auth::Biscuit::from(&tb.token, pk).unwrap();
        let code = tok.print_block_source(0).unwrap();
        for want in [
            format!("holder(hex:{})", hex::encode(&holder)),
            "group(\"chat\")".into(),
            "group(\"files.read\")".into(),
            "check if time($t), $t < 2027-01-15T09:00:00Z".into(),
            format!("check if node(hex:{})", hex::encode(&node_a)),
            "valid_s(3600)".into(),
        ] {
            assert!(code.contains(&want), "{p:?}: {want} missing in {code}");
        }
        let rev0 = tok.revocation_identifiers()[0].clone();
        match &r.mldsa {
            Some(m) => {
                assert_eq!(tb.root_pq_key.as_deref(), Some(m.public_key.as_slice()));
                assert!(verify_seal(
                    &r.root_id,
                    &m.public_key,
                    &rev0,
                    tb.seal.as_deref().unwrap()
                ));
            }
            None => assert!(tb.seal.is_none()),
        }
        let anywhere = issue_invite_token(
            &r,
            &InviteGrant {
                node: None,
                ..g.clone()
            },
            now,
        )
        .unwrap();
        let tok2 = biscuit_auth::Biscuit::from(&anywhere.token, pk).unwrap();
        assert!(!tok2.print_block_source(0).unwrap().contains("node("));
        for bad in [
            InviteGrant {
                holder: vec![1, 2, 3],
                ..g.clone()
            },
            InviteGrant {
                groups: vec![],
                ..g.clone()
            },
            InviteGrant {
                groups: vec!["a b".into()],
                ..g.clone()
            },
            InviteGrant {
                valid_s: INVITE_VALID_S.2 + 1,
                ..g.clone()
            },
            InviteGrant {
                via: vec![vec![1, 2, 3]],
                ..g.clone()
            },
        ] {
            assert!(issue_invite_token(&r, &bad, now).is_err(), "{bad:?}");
        }
        let entry = alligator::issue::sign_revocation(&r, 3, &rev0, now + 3600).unwrap();
        let pq = r.mldsa.as_ref().map(|m| m.public_key.as_slice());
        let got = verify_revocation(&entry, &r.root_id, pq).unwrap();
        assert_eq!((got.seq, got.until), (3, now + 3600));
        assert_eq!(got.revocation_id, rev0);
        if p == Profile::Pq {
            let Value::Array(a) = decode_value(&entry).unwrap() else {
                panic!()
            };
            assert!(matches!(&a[3], Value::Array(s) if s.len() == 2));
        }
    }
}

/// Invitation addresses: record first, then the bound listen addresses without 0.0.0.0 and ::
/// (PLANUNG BA8).
#[test]
fn invite_candidates_with_listen() {
    use alligator::invites::{invite_candidates, listen_multiaddrs};
    let peer = create_identity(&[1; 32], Profile::Classic).unwrap().peer_id;
    let admin = create_admin(peer, Profile::Classic, 0, None);
    assert!(
        invite_candidates(&admin).is_empty(),
        "no record, no listen: no address"
    );
    let bound: Vec<std::net::SocketAddr> = [
        "127.0.0.1:4100",
        "0.0.0.0:4101",
        "[::]:4102",
        "203.0.113.5:4001",
        "[fe80::1]:4103",
    ]
    .iter()
    .map(|a| a.parse().unwrap())
    .collect();
    *admin.listen.lock().unwrap() = listen_multiaddrs(&bound, &bound[3..4]);
    *admin.reach.lock().unwrap() = (
        "public",
        vec![parse_multiaddr("/ip4/203.0.113.5/tcp/4001").unwrap()],
    );
    let texts = || -> Vec<String> {
        invite_candidates(&admin)
            .iter()
            .map(|b| multiaddr_text(b).unwrap())
            .collect()
    };
    let direct = [
        "/ip4/203.0.113.5/tcp/4001",
        "/ip4/127.0.0.1/tcp/4100",
        "/ip6/fe80::1/tcp/4103",
        "/ip4/203.0.113.5/udp/4001/quic-v1",
    ];
    assert_eq!(texts(), direct);
    // behind a NAT the own record names the relay too (12.3): it comes only once (4c.9)
    let relay = format!(
        "/ip4/203.0.113.10/tcp/4100/alg-relay/{}",
        peer_id_text(&admin.peer_id)
    );
    *admin.relays.lock().unwrap() = vec![(relay.clone(), true)];
    *admin.reach.lock().unwrap() = (
        "private",
        vec![
            parse_multiaddr(direct[0]).unwrap(),
            parse_multiaddr(&relay).unwrap(),
        ],
    );
    let mut want = vec![relay.as_str()];
    want.extend(direct);
    assert_eq!(texts(), want);
}
