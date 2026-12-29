//! Revocations against vectors/revocation.json and over a connection (step 3.5).

use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::Value as J;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;

fn vectors() -> J {
    let p = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../spec/vectors/revocation.json"
    );
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn unhex(s: &str) -> Vec<u8> {
    hex::decode(s).unwrap()
}

/// 2027-01-01 and 2027-06-01 (UTC) in seconds, like `store.now` and `prune` in the vectors.
const NOW: i64 = 1_798_761_600;
const LATER: i64 = 1_811_808_000;

#[test]
fn verify_entries() {
    let v = vectors();
    for c in v["cases"].as_array().unwrap() {
        let root = c["root"].as_str().unwrap();
        let root_id = unhex(v["roots"][root]["rootId"].as_str().unwrap());
        let key = c["rootPqKey"].as_str().map(unhex);
        let got = verify_revocation(
            &unhex(c["entry"].as_str().unwrap()),
            &root_id,
            key.as_deref(),
        );
        let want = c["valid"].as_bool().unwrap();
        assert_eq!(got.is_some(), want, "{}", c["name"]);
        if let Some(r) = got {
            assert_eq!(r.seq, c["seq"].as_u64().unwrap());
            assert_eq!(
                hex::encode(&r.revocation_id),
                c["revocationId"].as_str().unwrap()
            );
            assert_eq!(r.until, c["until"].as_u64().unwrap());
        }
    }
}

fn run_steps(v: &J, s: &mut RevocationStore) {
    assert_eq!(v["store"]["now"], "2027-01-01T00:00:00.000Z");
    let root = unhex(v["store"]["root"].as_str().unwrap());
    let seqs = |entries: &[Vec<u8>]| -> Vec<u64> {
        entries
            .iter()
            .map(|e| verify_revocation(e, &root, None).unwrap().seq)
            .collect()
    };
    for st in v["store"]["steps"].as_array().unwrap() {
        if let Some(g) = st["gapless"].as_u64() {
            assert_eq!(revocations_gapless(s, &root), Some(g), "gapless");
        } else if let Some(name) = st["add"].as_str() {
            let e = unhex(v["store"]["entries"][name].as_str().unwrap());
            assert_eq!(
                add_revocation(s, &e, NOW).0.code(),
                st["expect"],
                "add {name}"
            );
        } else if let Some(at) = st["prune"].as_str() {
            assert_eq!(at, "2027-06-01T00:00:00.000Z");
            assert_eq!(
                prune_revocations(s, LATER) as u64,
                st["expect"].as_u64().unwrap()
            );
        } else {
            let r = st["sinceRoot"].as_str().map(unhex).unwrap_or(root.clone());
            let got = revocations_since(s, &r, st["since"].as_u64().unwrap());
            let want_seqs: Vec<u64> = st["expect"]["seqs"]
                .as_array()
                .unwrap()
                .iter()
                .map(|x| x.as_u64().unwrap())
                .collect();
            match (got, st["expect"]["maxSeq"].as_u64()) {
                (None, None) => assert!(want_seqs.is_empty()),
                (Some((entries, max)), Some(want)) => {
                    assert_eq!(
                        (seqs(&entries), max),
                        (want_seqs, want),
                        "since {}",
                        st["since"]
                    );
                }
                (got, want) => panic!(
                    "since {}: {:?} instead of {want:?}",
                    st["since"],
                    got.map(|g| g.1)
                ),
            }
        }
    }
}

#[test]
fn store_per_root() {
    let v = vectors();
    let root = unhex(v["store"]["root"].as_str().unwrap());
    let cfg = || {
        vec![RevocationRootConfig {
            root_id: root.clone(),
            root_pq_key: None,
        }]
    };
    let mut s = create_revocation_store(cfg(), None, REVOCATION_POLL, NOW).unwrap();
    run_steps(&v, &mut s);
    // on disk: loaded and checked again
    let dir = std::env::temp_dir().join(format!("alligator-rev-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let mut d = create_revocation_store(cfg(), Some(dir.clone()), REVOCATION_POLL, NOW).unwrap();
    run_steps(&v, &mut d);
    let files: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        files,
        vec![v["store"]["root"].as_str().unwrap().to_string()]
    );
    let d2 = create_revocation_store(cfg(), Some(dir.clone()), REVOCATION_POLL, NOW).unwrap();
    assert_eq!(revocations_since(&d2, &root, 0).unwrap().1, 5);
    assert_eq!(revoked_ids(&d2).len(), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A stored pq revocation survives a restart only with the ML-DSA key of the
/// root; it comes from `roots/<root-id>.pq` (11.4) or is learned and stored there.
#[test]
fn pq_key_file() {
    let v = vectors();
    let c = v["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["root"] == "pq" && c["valid"] == true)
        .unwrap();
    let entry = unhex(c["entry"].as_str().unwrap());
    let key = unhex(c["rootPqKey"].as_str().unwrap());
    let id = unhex(v["roots"]["pq"]["rootId"].as_str().unwrap());
    let base = std::env::temp_dir().join(format!("alligator-revpq-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let (dir, keys) = (base.join("revocations"), base.join("roots"));
    let cfg = |k: Option<Vec<u8>>| {
        vec![RevocationRootConfig {
            root_id: id.clone(),
            root_pq_key: k,
        }]
    };
    let now = 1_800_000_000;
    let mut s =
        create_revocation_store(cfg(None), Some(dir.clone()), REVOCATION_POLL, now).unwrap();
    s.keys_dir = Some(keys.clone());
    assert_eq!(
        add_revocation(&mut s, &entry, now).0,
        RevocationResult::Root
    );
    assert!(learn_root_pq_keys(&mut s, |_| Some(key.clone())).is_empty());
    assert_eq!(add_revocation(&mut s, &entry, now).0, RevocationResult::Ok);
    let got = load_root_pq_keys(&keys, std::slice::from_ref(&id));
    assert_eq!(got, vec![(id.clone(), key.clone())], "key stored");
    let with = create_revocation_store(
        cfg(Some(key.clone())),
        Some(dir.clone()),
        REVOCATION_POLL,
        now,
    )
    .unwrap();
    assert_eq!(revoked_ids(&with).len(), 1);
    // without key: entries wait, the file stays as it is; with the key
    // they come out (for the authorizer)
    let file = dir.join(hex::encode(&id));
    let before = std::fs::read(&file).unwrap();
    let mut without =
        create_revocation_store(cfg(None), Some(dir.clone()), REVOCATION_POLL, now).unwrap();
    prune_revocations(&mut without, now);
    assert_eq!(
        add_revocation(&mut without, &entry, now).0,
        RevocationResult::Root
    );
    assert_eq!(revoked_ids(&without).len(), 0);
    assert_eq!(std::fs::read(&file).unwrap(), before, "file changed");
    assert_eq!(
        learn_root_pq_keys(&mut without, |_| Some(key.clone())).len(),
        1
    );
    assert_eq!(revoked_ids(&without).len(), 1);
    // admin.roots.add of the known root with its key: taken over at once (no restart)
    let mut again =
        create_revocation_store(cfg(None), Some(dir.clone()), REVOCATION_POLL, now).unwrap();
    assert!(add_revocation_root(&mut again, cfg(None).pop().unwrap(), now).is_empty());
    assert_eq!(revoked_ids(&again).len(), 0);
    assert_eq!(
        add_revocation_root(&mut again, cfg(Some(key.clone())).pop().unwrap(), now).len(),
        1
    );
    assert_eq!(revoked_ids(&again).len(), 1);
    assert_eq!(
        add_revocation(&mut again, &entry, now).0,
        RevocationResult::Known
    );
    // wrong key in the file: skipped
    std::fs::write(keys.join(format!("{}.pq", hex::encode(&id))), &key[..100]).unwrap();
    assert!(load_root_pq_keys(&keys, std::slice::from_ref(&id)).is_empty());
    let _ = std::fs::remove_dir_all(&base);
}

// ---- over a connection ----

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];
static ROOT: [u8; 32] = [7; 32];

fn id(seed: &[u8; 32]) -> PeerId {
    create_identity(seed, Profile::Classic).unwrap().peer_id
}

fn root_id() -> Vec<u8> {
    let mut r = vec![0xed, 0x01];
    r.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    r
}

/// Builds an entry like js/src/roots.ts (tests only).
fn sign_revocation(seq: u64, rev_id: &[u8], until: u64) -> Vec<u8> {
    let prot = vec![0xa1, 0x01, 0x27];
    let payload = encode_value(&Value::Array(vec![
        Value::Bytes(root_id()),
        Value::Int(seq as i128),
        Value::Bytes(rev_id.to_vec()),
        Value::Int(until as i128),
    ]))
    .unwrap();
    let tbs = encode_value(&Value::Array(vec![
        Value::Text("Signature1".into()),
        Value::Bytes(prot.clone()),
        Value::Bytes(b"alligator/2 revoke".to_vec()),
        Value::Bytes(payload.clone()),
    ]))
    .unwrap();
    let sig = SigningKey::from_bytes(&ROOT).sign(&tbs);
    encode_value(&Value::Array(vec![
        Value::Bytes(prot),
        Value::Map(vec![]),
        Value::Bytes(payload),
        Value::Bytes(sig.to_bytes().to_vec()),
    ]))
    .unwrap()
}

fn store(poll: Duration) -> Arc<Mutex<RevocationStore>> {
    let cfg = vec![RevocationRootConfig {
        root_id: root_id(),
        root_pq_key: None,
    }];
    Arc::new(Mutex::new(
        create_revocation_store(cfg, None, poll, 0).unwrap(),
    ))
}

fn hs(seed: &'static [u8; 32], remote: Option<&'static PeerId>) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

#[tokio::test]
async fn revocation_within_one_interval() {
    let svc = create_service(vec![ServiceMethod {
        name: "echo".into(),
        id: 8,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
        describe: None,
    }])
    .unwrap();
    let mut az = new_authorizer(
        Profile::Classic,
        &id(&S2).0,
        &[],
        &[],
        // 5 ms of Datalog time gave a false 403 under load and on slow CI machines (SPEC A.5)
        AuthorizerLimits {
            time_ms: 1000,
            ..DEFAULT_AUTHORIZER_LIMITS
        },
        &[],
    )
    .unwrap();
    add_own_root(&mut az, &ROOT).unwrap();
    let access = create_access(
        az,
        false,
        create_token_store(None, 10).unwrap(),
        Duration::from_millis(600),
    );
    let server_store = store(Duration::from_millis(300));
    let client_store = store(Duration::from_secs(3600));
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let ss = server_store.clone();
    let cfg = NodeConfig {
        handshake: hs(&S2, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || RpcConfig {
            access: Some(access.clone()),
            revocations: Some(ss.clone()),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    tokio::spawn(serve_listener(ln, svc.clone(), cfg));
    // Token for the client
    let hexid: String = id(&S1).0.iter().map(|b| format!("{b:02x}")).collect();
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder()
        .code(format!("holder(hex:{hexid}); right(\"echo\");").as_str())
        .unwrap()
        .build(&key)
        .unwrap();
    let tok = TokenBundle {
        token: b.to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
        mandates: Vec::new(),
    };
    let server: &'static PeerId = Box::leak(Box::new(id(&S2)));
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        token_refs: token_refs_of(std::slice::from_ref(&tok)),
        ..Hello::default()
    };
    let sc = connect_hello(&addr, &hs(&S1, Some(server)), &hello)
        .await
        .unwrap();
    let c = serve_rpc(
        sc,
        Some(svc),
        RpcConfig {
            tokens: vec![tok],
            revocations: Some(client_store.clone()),
            ..RpcConfig::default()
        },
    );
    let t = |s: &str| Value::Text(s.into());
    assert_eq!(invoke_name(&c, "echo", vec![t("a")]).await, Ok(t("a")));
    let rev = b.revocation_identifiers()[0].clone();
    let entry = sign_revocation(1, &rev, 4_102_444_800);
    assert_eq!(
        add_revocation(&mut client_store.lock().unwrap(), &entry, 0).0,
        RevocationResult::Ok
    );
    let t0 = std::time::Instant::now();
    loop {
        let r = invoke_name(&c, "echo", vec![t("b")]).await;
        if r.as_ref().err().map(|e| e.code) == Some(CODE_FORBIDDEN) {
            break;
        }
        assert!(
            t0.elapsed() < Duration::from_millis(1500),
            "not rejected: {r:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // After the deadline (600 ms) the connection stays open: still 403, not closed (8.10).
    tokio::time::sleep(Duration::from_millis(700)).await;
    let r = invoke_name(&c, "echo", vec![t("c")]).await;
    assert_eq!(r.err().map(|e| e.code), Some(CODE_FORBIDDEN));
    // $revocations directly: answer, unknown root, wrong arguments
    let read = |args: Vec<Value>| {
        let c = c.clone();
        async move {
            let s = open_stream(&c, METHOD_REVOCATIONS, KIND_OUTPUT, args).await?;
            let mut got = Vec::new();
            while let Some(v) = stream_recv(&s).await? {
                got.push(v);
            }
            Ok::<_, CallError>((got.len(), stream_result(&s).await?))
        }
    };
    assert_eq!(
        read(vec![Value::Bytes(root_id()), Value::Int(0)]).await,
        Ok((1, Value::Int(1)))
    );
    let mut other = vec![0xed, 0x01];
    other.extend(SigningKey::from_bytes(&[9; 32]).verifying_key().as_bytes());
    assert_eq!(
        read(vec![Value::Bytes(other), Value::Int(0)]).await,
        Ok((0, Value::Null))
    );
    assert_eq!(
        read(vec![Value::Bytes(root_id())])
            .await
            .err()
            .map(|e| e.code),
        Some(CODE_BAD_REQUEST)
    );
}

/// A side that does not know a root is asked again only after the interval, also over a new
/// connection (8.8, RE9).
#[tokio::test]
async fn unknown_root_waits_per_peer() {
    let svc = create_service(vec![]).unwrap();
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let known = store(Duration::from_secs(3600));
    let cfg = NodeConfig {
        handshake: hs(&S2, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || RpcConfig {
            revocations: Some(known.clone()),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    tokio::spawn(serve_listener(ln, svc.clone(), cfg));
    // looks every 400 ms whether a poll is due
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&[9; 32]).verifying_key().as_bytes());
    let roots = vec![RevocationRootConfig {
        root_id: root,
        root_pq_key: None,
    }];
    let asks = Arc::new(Mutex::new(
        create_revocation_store(roots, None, Duration::from_millis(1600), 0).unwrap(),
    ));
    let server: &'static PeerId = Box::leak(Box::new(id(&S2)));
    let dial = || async {
        let (hs, hello) = (hs(&S1, Some(server)), Hello::default());
        let sc = connect_hello(&addr, &hs, &hello).await.unwrap();
        let cfg = RpcConfig {
            revocations: Some(asks.clone()),
            ..RpcConfig::default()
        };
        serve_rpc(sc, Some(svc.clone()), cfg)
    };
    let c = dial().await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    let sent = sent_stats(&c).0;
    assert!(sent > 0, "asked at the start");
    let other = dial().await;
    tokio::time::sleep(Duration::from_millis(950)).await;
    assert_eq!(
        sent_stats(&c).0,
        sent,
        "not asked again within the interval"
    );
    assert_eq!(sent_stats(&other).0, 0, "it is the same peer");
    let t0 = std::time::Instant::now();
    // whichever of the two looks first
    while sent_stats(&c).0 + sent_stats(&other).0 == sent {
        assert!(
            t0.elapsed() < Duration::from_secs(3),
            "asked again after the interval"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}
