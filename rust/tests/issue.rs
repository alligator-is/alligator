//! Roots offline (src/issue.rs) against vectors/rootfile.json (written by js/src/roots.ts).

use alligator::issue::*;
use alligator::*;
use serde_json::Value as J;

const PASS: &str = "correct horse battery";
const FAST: KdfParams = KdfParams {
    m_kib: 64,
    t: 1,
    p: 1,
};
/// 2027-01-01T00:00:00Z
const NOW: i64 = 1_798_761_600;

fn vectors() -> J {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec/vectors/rootfile.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn unhex(s: &J) -> Vec<u8> {
    hex::decode(s.as_str().unwrap()).unwrap()
}

fn strings(v: &J, k: &str) -> Vec<String> {
    v.get(k)
        .and_then(J::as_array)
        .map(|a| a.iter().map(|s| s.as_str().unwrap().to_string()).collect())
        .unwrap_or_default()
}

fn profile(s: &J) -> Profile {
    if s == "pq" {
        Profile::Pq
    } else {
        Profile::Classic
    }
}

fn holder(seed: u8, p: Profile) -> Vec<u8> {
    create_identity(&[seed; 32], p).unwrap().peer_id.0
}

fn authorizer(p: Profile, root: &Root) -> Authorizer {
    let limits = AuthorizerLimits {
        time_ms: 1000,
        ..DEFAULT_AUTHORIZER_LIMITS
    };
    new_authorizer(
        p,
        &holder(9, p),
        std::slice::from_ref(&root.root_id),
        &[],
        limits,
        &[],
    )
    .unwrap()
}

fn allowed(az: &mut Authorizer, peer: &[u8], method: &str, now: i64) -> bool {
    // the decision alone, however slow the computer is (CI34)
    let later = std::time::Instant::now() + std::time::Duration::from_secs(3600);
    sweep_busy_checks(az, later);
    authorize(
        az,
        &CallFacts {
            peer,
            method,
            kind: 0,
            args: &[],
            now,
        },
    )
    .allow
}

#[test]
fn decrypts_root_files_from_ts() {
    let v = vectors();
    assert_eq!(v["passphrase"], PASS);
    for r in v["roots"].as_array().unwrap() {
        let file = unhex(&r["file"]);
        let root = decrypt_root_file(&file, PASS).unwrap();
        assert_eq!(root.root_id, unhex(&r["rootId"]), "{}", r["profile"]);
        assert_eq!(root.seed.to_vec(), unhex(&r["seed"]));
        assert_eq!(root.profile, profile(&r["profile"]));
        let again = create_root(&unhex(&r["seed"]), profile(&r["profile"])).unwrap();
        assert_eq!(again, root);
        let e = decrypt_root_file(&file, "wrong horse battery").unwrap_err();
        assert_eq!(e.code, "root-passphrase");
    }
}

#[test]
fn debug_output_shows_no_secret() {
    let seed: Vec<u8> = (100..132).collect();
    for p in [Profile::Classic, Profile::Pq] {
        let root = create_root(&seed, p).unwrap();
        let mut secrets = vec![seed.clone()];
        secrets.extend(root.mldsa.iter().map(|m| m.xi.to_vec()));
        for text in [format!("{root:?}"), format!("{:?}", root.mldsa)] {
            for s in &secrets {
                let list = format!("{:?}", &s[..4]); // "[100, 101, 102, 103]"
                let list = list.trim_matches(['[', ']']);
                assert!(!text.contains(list), "{text}");
                assert!(!text.contains(&hex::encode(&s[..4])), "{text}");
            }
        }
        assert!(format!("{root:?}").contains(&root_id_text(&root.root_id)));
    }
}

#[test]
fn root_file_round_trip_and_limits() {
    for p in [Profile::Classic, Profile::Pq] {
        let root = create_root(&[5; 32], p).unwrap();
        let file = encrypt_root_file(&root, PASS, FAST).unwrap();
        assert_eq!(decrypt_root_file(&file, PASS).unwrap(), root);
        assert_eq!(
            decrypt_root_file(&file, "other").unwrap_err().code,
            "root-passphrase"
        );
        // Two files of the same root differ (salt, nonce).
        assert_ne!(encrypt_root_file(&root, PASS, FAST).unwrap(), file);
        // A modified ciphertext counts like a wrong passphrase.
        let mut broken = file.clone();
        *broken.last_mut().unwrap() ^= 1;
        assert_eq!(
            decrypt_root_file(&broken, PASS).unwrap_err().code,
            "root-passphrase"
        );
    }
    assert_eq!(
        DEFAULT_KDF,
        KdfParams {
            m_kib: 65536,
            t: 3,
            p: 1
        }
    );
    // Too large parameters are rejected before computing.
    let root = create_root(&[5; 32], Profile::Classic).unwrap();
    let file = encrypt_root_file(&root, PASS, FAST).unwrap();
    let Value::Map(mut m) = decode_value(&file).unwrap() else {
        panic!("map")
    };
    for (k, v) in m.iter_mut() {
        if *k == Value::Text("kdf".into()) {
            let Value::Array(a) = v else { panic!("kdf") };
            a[2] = Value::Int(4 * 1024 * 1024 + 1);
        }
    }
    let big = encode_value(&Value::Map(m)).unwrap();
    assert_eq!(decrypt_root_file(&big, PASS).unwrap_err().code, "root-file");
    assert_eq!(
        decrypt_root_file(b"\x01", PASS).unwrap_err().code,
        "root-file"
    );
    assert_eq!(
        create_root(&[1; 31], Profile::Pq).unwrap_err().code,
        "seed-length"
    );
}

#[test]
fn grant_and_restriction_codes_match_ts() {
    let v = vectors();
    for g in v["grants"].as_array().unwrap() {
        let grant = Grant {
            holder: unhex(&g["holder"]),
            rights: strings(g, "rights"),
            prefixes: strings(g, "prefixes"),
            groups: strings(g, "groups"),
            expires: g.get("expires").map(|e| e.as_i64().unwrap()),
            mandate_from: vec![],
        };
        assert_eq!(grant_code(&grant).unwrap(), g["code"], "{}", g["name"]);
    }
    for r in v["restrictions"].as_array().unwrap() {
        let restriction = Restriction {
            only: strings(r, "only"),
            expires: r.get("expires").map(|e| e.as_i64().unwrap()),
        };
        assert_eq!(
            restriction_code(&restriction).unwrap(),
            r["code"],
            "{}",
            r["name"]
        );
    }
    let h = holder(1, Profile::Classic);
    for bad in ["a\"b", "a b", "ä", "x\\y", &"a".repeat(129)] {
        let g = Grant {
            holder: h.clone(),
            rights: vec![bad.to_string()],
            ..Grant::default()
        };
        assert_eq!(grant_code(&g).unwrap_err().code, "token-name", "{bad}");
        let r = Restriction {
            only: vec![bad.to_string()],
            expires: None,
        };
        assert_eq!(restriction_code(&r).unwrap_err().code, "token-name");
    }
    let empty = Grant {
        holder: h,
        expires: Some(NOW),
        ..Grant::default()
    };
    assert_eq!(grant_code(&empty).unwrap_err().code, "token-empty");
    assert_eq!(
        restriction_code(&Restriction::default()).unwrap_err().code,
        "token-empty"
    );
    let no_holder = Grant {
        holder: vec![1, 2, 3],
        rights: vec!["echo".into()],
        ..Grant::default()
    };
    assert!(grant_code(&no_holder).is_err());
}

#[test]
fn issued_token_is_accepted_and_attenuation_applies() {
    let root = create_root(&[7; 32], Profile::Classic).unwrap();
    let h = holder(1, Profile::Classic);
    let expires = NOW + 30 * 86_400;
    let grant = Grant {
        holder: h.clone(),
        rights: vec!["echo".into(), "lb.addrs".into()],
        prefixes: vec!["contacts.".into()],
        expires: Some(expires),
        ..Grant::default()
    };
    let t = issue_token(&root, &grant).unwrap();
    assert!(t.seal.is_none() && t.root_pq_key.is_none());

    let mut az = authorizer(Profile::Classic, &root);
    assert_eq!(add_token(&mut az, &h, &t).code(), "ok");
    assert!(allowed(&mut az, &h, "echo", NOW));
    assert!(allowed(&mut az, &h, "contacts.put", NOW));
    assert!(!allowed(&mut az, &h, "admin.peers", NOW));
    assert!(!allowed(&mut az, &h, "echo", expires + 1));
    // Bound to the holder.
    let other = holder(2, Profile::Classic);
    assert_eq!(add_token(&mut az, &other, &t).code(), "holder");

    // Inspect: one block with the grant code and the expiry.
    let info = inspect_token(&t.token, &root.root_id).unwrap();
    assert_eq!(info.blocks.len(), 1);
    assert_eq!(info.blocks[0].version, 3);
    assert_eq!(info.blocks[0].code, grant_code(&grant).unwrap());
    assert_eq!(info.blocks[0].revocation_id.len(), 64);
    assert_eq!(token_expiry(&info), Some(expires));
    let wrong_root = create_root(&[8; 32], Profile::Classic).unwrap();
    assert!(inspect_token(&t.token, &wrong_root.root_id).is_err());

    // Attenuate: only `echo`, and a shorter expiry.
    let short = NOW + 86_400;
    let r = Restriction {
        only: vec!["echo".into()],
        expires: Some(short),
    };
    let token = attenuate_token(&t.token, &root.root_id, &r).unwrap();
    let info2 = inspect_token(&token, &root.root_id).unwrap();
    assert_eq!(info2.blocks.len(), 2);
    assert_eq!(info2.blocks[0], info.blocks[0]);
    assert_eq!(info2.blocks[1].code, restriction_code(&r).unwrap());
    // The expiry comes from the authority block only.
    assert_eq!(token_expiry(&info2), Some(expires));
    let mut az = authorizer(Profile::Classic, &root);
    let att = TokenBundle {
        token,
        ..TokenBundle::default()
    };
    assert_eq!(add_token(&mut az, &h, &att).code(), "ok");
    assert!(allowed(&mut az, &h, "echo", NOW));
    assert!(!allowed(&mut az, &h, "lb.addrs", NOW));
    assert!(!allowed(&mut az, &h, "contacts.put", NOW));
    assert!(!allowed(&mut az, &h, "echo", short + 1));

    // Prefix restriction.
    let r = Restriction {
        only: vec!["contacts.".into()],
        expires: None,
    };
    let token = attenuate_token(&t.token, &root.root_id, &r).unwrap();
    let mut az = authorizer(Profile::Classic, &root);
    let att = TokenBundle {
        token,
        ..TokenBundle::default()
    };
    assert_eq!(add_token(&mut az, &h, &att).code(), "ok");
    assert!(allowed(&mut az, &h, "contacts.put", NOW));
    assert!(!allowed(&mut az, &h, "echo", NOW));
    assert!(attenuate_token(&t.token, &wrong_root.root_id, &r).is_err());

    // Token without expiry.
    let forever = Grant {
        holder: h,
        groups: vec!["admins".into()],
        ..Grant::default()
    };
    let t = issue_token(&root, &forever).unwrap();
    assert_eq!(
        token_expiry(&inspect_token(&t.token, &root.root_id).unwrap()),
        None
    );
}

#[test]
fn pq_token_has_valid_seal() {
    let root = create_root(&[9; 32], Profile::Pq).unwrap();
    let h = holder(3, Profile::Pq);
    let grant = Grant {
        holder: h.clone(),
        rights: vec!["echo".into()],
        expires: Some(NOW + 86_400),
        ..Grant::default()
    };
    let t = issue_token(&root, &grant).unwrap();
    let (seal, key) = (t.seal.clone().unwrap(), t.root_pq_key.clone().unwrap());
    assert_eq!(seal.len(), MLDSA_SIG_LEN);
    assert_eq!(key, root_pq_public(&root.seed));
    let info = inspect_token(&t.token, &root.root_id).unwrap();
    let id0 = &info.blocks[0].revocation_id;
    assert!(verify_seal(&root.root_id, &key, id0, &seal));
    assert!(!verify_seal(&root.root_id, &key, &[0; 64], &seal));

    let mut az = authorizer(Profile::Pq, &root);
    assert_eq!(add_token(&mut az, &h, &t).code(), "ok");
    assert!(allowed(&mut az, &h, "echo", NOW));
    assert!(!allowed(&mut az, &h, "lb.addrs", NOW));
    // Without seal no rights in profile `pq`.
    let mut az = authorizer(Profile::Pq, &root);
    let bare = TokenBundle {
        token: t.token.clone(),
        ..TokenBundle::default()
    };
    assert_eq!(add_token(&mut az, &h, &bare).code(), "seal");
    // The seal stays valid for an attenuated copy (8.11).
    let r = Restriction {
        only: vec!["echo".into()],
        expires: None,
    };
    let att = TokenBundle {
        token: attenuate_token(&t.token, &root.root_id, &r).unwrap(),
        ..t.clone()
    };
    let mut az = authorizer(Profile::Pq, &root);
    assert_eq!(add_token(&mut az, &h, &att).code(), "ok");
    assert!(allowed(&mut az, &h, "echo", NOW));
    // A classic root cannot seal.
    let classic = create_root(&[9; 32], Profile::Classic).unwrap();
    assert_eq!(seal_token(&classic, id0).unwrap_err().code, "root-profile");
}

#[test]
fn inspects_token_from_ts() {
    let v = vectors();
    let t = &v["token"];
    let root = v["roots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["profile"] == t["root"])
        .unwrap();
    let info = inspect_token(&unhex(&t["token"]), &unhex(&root["rootId"])).unwrap();
    let want = t["blocks"].as_array().unwrap();
    assert_eq!(info.blocks.len(), want.len());
    for (b, w) in info.blocks.iter().zip(want) {
        assert_eq!(b.version, w["version"].as_u64().unwrap());
        assert_eq!(b.code, w["code"].as_str().unwrap());
        assert_eq!(b.revocation_id, unhex(&w["revocationId"]));
    }
    // 2027-03-01T00:00:00Z
    assert_eq!(token_expiry(&info), Some(1_803_859_200));
}

#[test]
fn signed_revocations_verify() {
    for p in [Profile::Classic, Profile::Pq] {
        let root = create_root(&[4; 32], p).unwrap();
        let id = [0xab; 64];
        let entry = sign_revocation(&root, 1, &id, 1_803_859_200).unwrap();
        let key = root.mldsa.as_ref().map(|m| m.public_key.as_slice());
        let r = verify_revocation(&entry, &root.root_id, key).unwrap();
        assert_eq!(
            r,
            Revocation {
                root_id: root.root_id.clone(),
                seq: 1,
                revocation_id: id.to_vec(),
                until: 1_803_859_200,
            }
        );
        let other = create_root(&[6; 32], p).unwrap();
        let okey = other.mldsa.as_ref().map(|m| m.public_key.as_slice());
        assert!(verify_revocation(&entry, &other.root_id, okey).is_none());
        // until 0: token without expiry.
        let e0 = sign_revocation(&root, 2, &id, 0).unwrap();
        assert_eq!(verify_revocation(&e0, &root.root_id, key).unwrap().until, 0);
        assert_eq!(
            sign_revocation(&root, 1, &id[..63], 0).unwrap_err().code,
            "revocation-id"
        );
    }
}
