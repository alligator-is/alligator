//! Authorizer against vectors/authorizer.json (step 3.3).

use alligator::*;
use serde_json::Value as J;

/// A scope from the vectors (PLANUNG BR1); `null` = unrestricted.
fn scope_of(j: &J) -> Option<alligator::config::RootScope> {
    let list = |k: &str| -> Vec<String> {
        j[k].as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap().to_string())
            .collect()
    };
    (!j.is_null()).then(|| alligator::config::RootScope {
        prefixes: list("prefixes"),
        groups: list("groups"),
        max_days: j["maxDays"].as_u64().map(|d| d as u16),
    })
}

fn vectors() -> J {
    let p = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../spec/vectors/authorizer.json"
    );
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn unhex(s: &str) -> Vec<u8> {
    hex::decode(s).unwrap()
}

/// RFC 3339 (UTC, `Z`, optional fractions) → seconds since 1970.
fn unix(s: &str) -> i64 {
    let n = |a: usize, b: usize| s[a..b].parse::<i64>().unwrap();
    let (y, m, d) = (n(0, 4), n(5, 7), n(8, 10));
    let (y, m) = if m <= 2 { (y - 1, m + 9) } else { (y, m - 3) };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * m + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    days * 86_400 + n(11, 13) * 3600 + n(14, 16) * 60 + n(17, 19)
}

fn args(h: &str) -> Vec<Value> {
    match decode_value(&unhex(h)).unwrap() {
        Value::Array(a) => a,
        _ => panic!("args"),
    }
}

#[test]
fn time_round_trip() {
    for s in [
        "1970-01-01T00:00:00Z",
        "2027-02-28T23:59:59Z",
        "2028-02-29T12:00:00Z",
        "2000-03-01T00:00:00Z",
    ] {
        assert_eq!(datalog_time(unix(s)), s);
    }
}

#[test]
fn scenarios_from_the_vectors() {
    let v = vectors();
    let access = parse_access(v["access"].as_str().unwrap()).unwrap();
    let l = &v["limits"];
    let peer = |name: &J| unhex(v["peers"][name.as_str().unwrap()].as_str().unwrap());
    for sc in v["scenarios"].as_array().unwrap() {
        let name = sc["name"].as_str().unwrap();
        let profile = if sc["profile"] == "pq" {
            Profile::Pq
        } else {
            Profile::Classic
        };
        let root_id = |r: &J| unhex(r.as_str().unwrap());
        let roots: Vec<Vec<u8>> = sc["roots"]
            .as_array()
            .unwrap()
            .iter()
            .map(root_id)
            .collect();
        let l = sc.get("limits").unwrap_or(l);
        let limits = AuthorizerLimits {
            facts: l["facts"].as_u64().unwrap(),
            iterations: l["iterations"].as_u64().unwrap(),
            time_ms: l["timeMs"].as_u64().unwrap(),
            token_size: v["limits"]["tokenSize"].as_u64().unwrap() as usize,
            token_blocks: v["limits"]["tokenBlocks"].as_u64().unwrap() as usize,
            tokens_per_peer: sc["tokensPerPeer"].as_u64().unwrap() as usize,
        };
        let acc = match sc.get("access") {
            Some(a) => parse_access(a.as_str().unwrap()).unwrap(),
            None => access.clone(),
        };
        let mut az = new_authorizer(
            profile,
            &unhex(v["node"].as_str().unwrap()),
            &roots,
            &acc,
            limits,
            &[],
        )
        .unwrap();
        set_admin_remote(&mut az, sc["adminRemote"].as_bool().unwrap_or(false));
        for x in sc["scopes"].as_array().into_iter().flatten() {
            let s = scope_of(&x["scope"]);
            assert!(alligator::authorizer::set_root_scope(
                &mut az,
                &unhex(x["root"].as_str().unwrap()),
                s.as_ref()
            ));
        }
        for (i, s) in sc["steps"].as_array().unwrap().iter().enumerate() {
            let at = format!("{name}, step {}", i + 1);
            if let Some(x) = s.get("scope") {
                let sc = scope_of(&x["scope"]);
                assert!(
                    alligator::authorizer::set_root_scope(
                        &mut az,
                        &unhex(x["root"].as_str().unwrap()),
                        sc.as_ref()
                    ),
                    "{at}"
                );
            } else if let Some(a) = s.get("add") {
                let t = &v["tokens"][a["token"].as_str().unwrap()];
                let b = TokenBundle {
                    token: unhex(t["token"].as_str().unwrap()),
                    seal: t.get("seal").map(|x| unhex(x.as_str().unwrap())),
                    root_pq_key: t.get("root_pq_key").map(|x| unhex(x.as_str().unwrap())),
                    mandates: Vec::new(),
                };
                let got = add_token(&mut az, &peer(&a["peer"]), &b).code();
                let want = s["expect"].as_str().unwrap();
                assert_eq!(got, want, "{at}: {}", a["token"]);
            } else if let Some(r) = s.get("revoke") {
                let ids: Vec<Vec<u8>> = r
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|x| unhex(x.as_str().unwrap()))
                    .collect();
                revoke(&mut az, &ids);
            } else if let Some(c) = s.get("call") {
                let a = args(c["args"].as_str().unwrap());
                // the decision alone, however slow the computer is
                let later = std::time::Instant::now() + std::time::Duration::from_secs(3600);
                sweep_busy_checks(&az, later);
                let d = authorize(
                    &mut az,
                    &CallFacts {
                        peer: &peer(&c["peer"]),
                        method: c["method"].as_str().unwrap(),
                        kind: c["kind"].as_i64().unwrap(),
                        args: &a,
                        now: unix(c["time"].as_str().unwrap()),
                    },
                );
                let want = Decision {
                    allow: s["expect"]["allow"].as_bool().unwrap(),
                    cached: s["expect"]["cached"].as_bool().unwrap(),
                    busy: match s["expect"].get("busy") {
                        Some(J::Null) => d.busy,           // depends on the library
                        b => b.is_some_and(|b| b == true), // missing = false
                    },
                };
                assert_eq!(d, want, "{at}: {} {}", c["method"], c["time"]);
            } else if let Some(g) = s.get("groups") {
                let roots: Option<Vec<Vec<u8>>> = g.get("roots").map(|r| {
                    r.as_array()
                        .unwrap()
                        .iter()
                        .map(|x| unhex(x.as_str().unwrap()))
                        .collect()
                });
                let got = peer_groups(
                    &mut az,
                    &peer(&g["peer"]),
                    unix(g["time"].as_str().unwrap()),
                    roots.as_deref(),
                );
                let want: Vec<String> = s["expect"]["groups"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|x| x.as_str().unwrap().to_string())
                    .collect();
                assert_eq!(got.groups, want, "{at}: groups {} {}", g["peer"], g["time"]);
                assert_eq!(
                    got.cached,
                    s["expect"]["cached"].as_bool().unwrap(),
                    "{at}: cached"
                );
            }
        }
    }
}

#[test]
fn group_facts_of_the_authority_block() {
    let v = vectors();
    let cases = v["tokenGroups"].as_array().unwrap();
    assert!(cases.len() >= 10);
    for c in cases {
        let name = c["token"].as_str().unwrap();
        let got = token_groups(&unhex(v["tokens"][name]["token"].as_str().unwrap())).unwrap();
        let want: Vec<String> = c["groups"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap().to_string())
            .collect();
        assert_eq!(got, want, "{name}");
    }
}

#[test]
fn facts_of_a_call() {
    let v = vectors();
    let az = new_authorizer(
        Profile::Classic,
        &unhex(v["node"].as_str().unwrap()),
        &[],
        &[],
        DEFAULT_AUTHORIZER_LIMITS,
        &[],
    )
    .unwrap();
    for f in v["facts"].as_array().unwrap() {
        let a = args(f["args"].as_str().unwrap());
        let got = call_facts(
            &az,
            &CallFacts {
                peer: &unhex(f["peer"].as_str().unwrap()),
                method: f["method"].as_str().unwrap(),
                kind: f["kind"].as_i64().unwrap(),
                args: &a,
                now: unix(f["time"].as_str().unwrap()),
            },
        );
        assert_eq!(got.as_deref(), f["facts"].as_str(), "{}", f["name"]);
    }
}

#[test]
fn own_key_as_root() {
    let v = vectors();
    let p1 = unhex(v["peers"]["P1"].as_str().unwrap());
    let base = TokenBundle {
        token: unhex(v["tokens"]["basis"]["token"].as_str().unwrap()),
        ..Default::default()
    };
    let node = unhex(v["node"].as_str().unwrap());
    let mut az = new_authorizer(
        Profile::Classic,
        &node,
        &[],
        &[],
        DEFAULT_AUTHORIZER_LIMITS,
        &[],
    )
    .unwrap();
    assert_eq!(add_token(&mut az, &p1, &base), AddResult::Root);
    let id = add_own_root(&mut az, &[7; 32]).unwrap();
    assert_eq!(
        hex::encode(id),
        v["scenarios"][0]["roots"][0].as_str().unwrap()
    );
    assert_eq!(add_token(&mut az, &p1, &base), AddResult::Ok);
    // In profile pq hybrid, with ML-DSA-65 from the seed (like js createRoot(seed, "pq")).
    let mut pq =
        new_authorizer(Profile::Pq, &node, &[], &[], DEFAULT_AUTHORIZER_LIMITS, &[]).unwrap();
    let id = add_own_root(&mut pq, &[7; 32]).unwrap();
    assert_eq!(
        hex::encode(&id),
        "8280c001ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c23a2021229917b838ee58e73596d9e0e9b319988632515698328fba8830f8713"
    );
    assert!(root_pq_key(&pq, &id).is_some());
}

#[test]
fn seal_like_js() {
    use alligator::roots::{root_id_from_seed, root_pq_public, sign_seal, verify_seal};
    use blake2::{Blake2s256, Digest};
    let seed = [7u8; 32];
    let id = root_id_from_seed(&seed, Profile::Pq);
    let rev0 = [0x11u8; 64];
    // deterministic: same bytes as js sealToken(root, rev0, { deterministic: true })
    let seal = sign_seal(&seed, &id, &rev0);
    assert_eq!(seal.len(), 3309);
    assert_eq!(
        hex::encode(Blake2s256::digest(&seal)),
        "58d3732ec24983d468684abee3cafd4db0bfe5be3623b06c90da9871e33f3739"
    );
    let key = root_pq_public(&seed);
    assert!(verify_seal(&id, &key, &rev0, &seal));
    let mut bad = seal.clone();
    bad[100] ^= 1;
    assert!(!verify_seal(&id, &key, &rev0, &bad));
    assert!(!verify_seal(&id, &key, &[0x12; 64], &seal));
    let other = root_pq_public(&[8; 32]);
    assert!(
        !verify_seal(&id, &other, &rev0, &seal),
        "key does not match the hash"
    );
}

/// A right that outlives the connection: until its last token ends, or it is taken away (2.3).
#[test]
fn token_grants() {
    use biscuit_auth::{Algorithm, Biscuit, PrivateKey, builder::BlockBuilder};
    let key = PrivateKey::from_bytes(&[7; 32], Algorithm::Ed25519).unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(key.public().to_bytes());
    let id = |n: u8| {
        create_identity(&[n; 32], Profile::Classic)
            .unwrap()
            .peer_id
            .0
    };
    let (p1, start) = (id(1), 1_798_761_600);
    let bundle = |t: &Biscuit| TokenBundle {
        token: t.to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
        mandates: Vec::new(),
    };
    let ends = |s: i64| format!("check if time($t), $t < {};", datalog_time(start + s));
    let token = |prefix: &str, s: i64| {
        let holder = hex::encode(&p1);
        let code = format!(
            "holder(hex:{holder}); right_prefix(\"{prefix}\"); {}",
            ends(s)
        );
        Biscuit::builder()
            .code(code.as_str())
            .unwrap()
            .build(&key)
            .unwrap()
    };
    let fresh = |tokens: &[&Biscuit]| {
        let limits = AuthorizerLimits {
            time_ms: 1000,
            ..DEFAULT_AUTHORIZER_LIMITS
        };
        let roots = [root.clone()];
        let mut az = new_authorizer(Profile::Classic, &id(2), &roots, &[], limits, &[]).unwrap();
        for t in tokens {
            assert_eq!(add_token(&mut az, &p1, &bundle(t)), AddResult::Ok);
        }
        az
    };
    let grant = |az: &Authorizer, s: i64| token_grant(az, &p1, "node.dht.join", start, s);
    let until = |az: &Authorizer, s: i64| grant(az, s).map(|g| g.until - start);
    let (short, long, other) = (
        token("node.", 100),
        token("node.dht.", 5000),
        token("admin.", 9000),
    );
    assert_eq!(until(&fresh(&[]), 90_000), None);
    assert_eq!(until(&fresh(&[&other]), 90_000), None);
    assert_eq!(until(&fresh(&[&short]), 90_000), Some(100));
    let mut az = fresh(&[&short, &long, &other]);
    assert_eq!(until(&az, 60), Some(60), "not further than asked for");
    let g = grant(&az, 90_000).unwrap();
    assert_eq!(g.until, start + 5000);
    // an added block may end it earlier
    let block = BlockBuilder::new().code(ends(700).as_str()).unwrap();
    let cut = long.append(block).unwrap();
    assert_eq!(until(&fresh(&[&cut]), 90_000), Some(700));
    // it does not need the connection, but follows the rules
    let before = authorizer_version(&az);
    remove_peer(&mut az, &p1);
    assert_eq!(
        (until(&az, 90_000), authorizer_version(&az)),
        (None, before)
    );
    assert!(token_grant_holds(&az, &g, start + 4999));
    assert!(!token_grant_holds(&az, &g, start + 5000));
    let scope = RootScope {
        prefixes: vec!["admin.".into()],
        groups: vec![],
        max_days: None,
    };
    assert!(set_root_scope(&mut az, &root, Some(&scope)));
    assert!(authorizer_version(&az) > before && !token_grant_holds(&az, &g, start));
    set_root_scope(&mut az, &root, None);
    assert!(token_grant_holds(&az, &g, start));
    revoke(&mut az, &[long.revocation_identifiers()[0].clone()]);
    assert!(
        token_grant_holds(&az, &g, start + 99),
        "the other token still gives it"
    );
    assert!(!token_grant_holds(&az, &g, start + 100));
    remove_root(&mut az, &root);
    assert!(!token_grant_holds(&az, &g, start));
}
