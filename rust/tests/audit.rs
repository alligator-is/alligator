//! Audit log against vectors/audit.json and from real connections (step 3.6).

use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use serde_json::Value as J;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;

fn vectors() -> J {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec/vectors/audit.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn unhex(s: &str) -> Vec<u8> {
    hex::decode(s).unwrap()
}

fn entry_hex(e: &AuditEntry) -> String {
    hex::encode(encode_value(&audit_entry_value(e)).unwrap())
}

#[test]
fn vectors_match() {
    let v = vectors();
    let key = unhex(v["logKey"].as_str().unwrap());
    for p in v["pseudonyms"].as_array().unwrap() {
        let got = audit_pseudonym(&key, &unhex(p["peerId"].as_str().unwrap()));
        assert_eq!(hex::encode(got), p["pseudonym"]);
    }
    for x in v["ips"].as_array().unwrap() {
        let input = x["input"].as_str().unwrap();
        let c = canonical_ip(input);
        assert_eq!(c.as_deref(), x["canonical"].as_str(), "{input}");
        if let Some(c) = c {
            assert_eq!(truncate_ip(&c), x["truncated"].as_str().unwrap(), "{input}");
        }
    }
    for e in v["entries"].as_array().unwrap() {
        let entry = AuditEntry {
            time: e["time"].as_i64().unwrap(),
            kind: e["kind"].as_str().unwrap().into(),
            peer: e["peer"].as_str().map(unhex),
            ip: e["ip"].as_str().map(String::from),
            detail: e["detail"].as_str().unwrap().into(),
        };
        assert_eq!(entry_hex(&entry), e["cbor"]);
        let back =
            audit_entry_from_value(&decode_value(&unhex(e["cbor"].as_str().unwrap())).unwrap());
        assert_eq!(back, Some(entry));
    }
    let bad = Value::Array(vec![
        Value::Int(1),
        Value::Text("unknown".into()),
        Value::Null,
        Value::Null,
        Value::Text(String::new()),
    ]);
    assert_eq!(audit_entry_from_value(&bad), None);
}

fn run_steps(v: &J, l: &mut AuditLog, up_to: usize) {
    for (i, s) in v["log"]["steps"].as_array().unwrap()[..up_to]
        .iter()
        .enumerate()
    {
        if let Some(a) = s.get("add") {
            let peer = a["peer"].as_str().map(unhex);
            let got = audit(
                l,
                a["kind"].as_str().unwrap(),
                peer.as_deref(),
                a["ip"].as_str(),
                a["detail"].as_str().unwrap(),
                s["at"].as_i64().unwrap(),
            );
            assert_eq!(got, s["expect"], "step {i}");
        } else if let Some(p) = s.get("prune") {
            prune_audit(l, p.as_i64().unwrap());
        } else {
            let got: Vec<String> = audit_entries(l, 0).iter().map(entry_hex).collect();
            let want: Vec<String> = s["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|x| x.as_str().unwrap().to_string())
                .collect();
            assert_eq!(got, want, "step {i}");
        }
    }
}

fn opts(v: &J, dir: Option<std::path::PathBuf>) -> AuditOptions {
    AuditOptions {
        dir,
        rate: v["log"]["rate"].as_u64().unwrap() as usize,
        key: Some(unhex(v["logKey"].as_str().unwrap())),
    }
}

#[test]
fn sequence() {
    let v = vectors();
    let t0 = v["log"]["steps"][0]["at"].as_i64().unwrap();
    let mut l = create_audit_log(opts(&v, None), t0).unwrap();
    let n = v["log"]["steps"].as_array().unwrap().len();
    run_steps(&v, &mut l, n);
}

#[test]
fn on_disk() {
    let v = vectors();
    let t0 = v["log"]["steps"][0]["at"].as_i64().unwrap();
    let dir = std::env::temp_dir().join(format!("alligator-audit-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let mut l = create_audit_log(opts(&v, Some(dir.clone())), t0).unwrap();
    run_steps(&v, &mut l, 7);
    let names = || {
        let mut n: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        n.sort();
        n
    };
    assert_eq!(names(), ["2027-01-01", "keys"]);
    let on_disk = || -> Vec<String> {
        decode_sequence(&std::fs::read(dir.join("2027-01-01")).unwrap())
            .unwrap()
            .iter()
            .map(|x| hex::encode(encode_value(x).unwrap()))
            .collect()
    };
    let want = |i: usize| -> Vec<String> {
        v["log"]["steps"][i]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(on_disk(), want(7));
    prune_audit(&mut l, t0 + 7 * DAY_MS + 25);
    assert_eq!(on_disk(), want(11));
    let mut again = create_audit_log(
        AuditOptions {
            dir: Some(dir.clone()),
            ..Default::default()
        },
        t0 + 8 * DAY_MS,
    )
    .unwrap();
    assert_eq!(again.keys.len(), 1);
    assert_eq!(hex::encode(&again.keys[0].1), v["logKey"]);
    prune_audit(&mut again, t0 + 31 * DAY_MS + 1);
    assert_eq!(names(), ["keys"]);
    audit(
        &mut again,
        "forbidden",
        Some(&[0u8; 34]),
        None,
        "echo",
        t0 + 31 * DAY_MS + 2,
    );
    assert_eq!(again.keys.len(), 2);
    assert_ne!(hex::encode(&again.keys[1].1), v["logKey"]);
    prune_audit(&mut again, t0 + 31 * DAY_MS + 2 + 30 * DAY_MS + 1);
    assert_eq!(again.keys.len(), 1);
    // Broken end: truncated on cleanup, even on the same day; a file without a
    // readable entry is deleted.
    let t1 = 1_806_537_600_000; // 2027-04-01T00:00:00Z
    let ok = encode_value(&audit_entry_value(&AuditEntry {
        time: t1 + 1,
        kind: "forbidden".into(),
        peer: None,
        ip: None,
        detail: "echo".into(),
    }))
    .unwrap();
    let mut broken = ok.clone();
    broken.extend([0x85, 0xff]);
    std::fs::write(dir.join("2027-04-01"), &broken).unwrap();
    std::fs::write(dir.join("2027-04-02"), [0x85, 0xff]).unwrap();
    prune_audit(&mut again, t1 + DAY_MS + 3_600_000);
    assert_eq!(std::fs::read(dir.join("2027-04-01")).unwrap(), ok);
    assert!(!names().contains(&"2027-04-02".to_string()));
    let _ = std::fs::remove_dir_all(&dir);
}

// ---- Entries from real connections ----

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];
static S3: [u8; 32] = [3; 32];
static ROOT: [u8; 32] = [7; 32];

fn id(seed: &[u8; 32]) -> PeerId {
    create_identity(seed, Profile::Classic).unwrap().peer_id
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
    }
}

fn token(root: &[u8; 32], holder: &PeerId) -> TokenBundle {
    let h: String = holder.0.iter().map(|b| format!("{b:02x}")).collect();
    let key = PrivateKey::from_bytes(root, Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder()
        .code(format!("holder(hex:{h}); right(\"echo\");").as_str())
        .unwrap()
        .build(&key)
        .unwrap();
    TokenBundle {
        token: b.to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
    }
}

fn service() -> Arc<Service> {
    let echo = |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) };
    create_service(vec![
        ServiceMethod {
            name: "echo".into(),
            id: 8,
            handler: handler(echo),
            describe: None,
        },
        ServiceMethod {
            name: "secret".into(),
            id: 9,
            handler: handler(|_c: Call| async move { Ok(Value::Text("secret".into())) }),
            describe: None,
        },
        ServiceMethod {
            name: "hint".into(),
            id: 10,
            handler: notify_handler(|_c: Call| async move { Ok(Value::Null) }),
            describe: None,
        },
    ])
    .unwrap()
}

async fn start(log: Arc<Mutex<AuditLog>>, admission: Duration, limits: Limits) -> String {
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
    let access = create_access(az, false, create_token_store(None, 10).unwrap(), admission);
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let cfg = NodeConfig {
        handshake: hs(&S2, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits,
        rpc: Arc::new(move || RpcConfig {
            access: Some(access.clone()),
            audit: Some(log.clone()),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    tokio::spawn(serve_listener(ln, service(), cfg));
    addr
}

fn server() -> &'static PeerId {
    Box::leak(Box::new(id(&S2)))
}

async fn dial(addr: &str, seed: &'static [u8; 32], tokens: Vec<TokenBundle>) -> RpcConn {
    let svc = service();
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let sc = connect_hello(addr, &hs(seed, Some(server())), &hello)
        .await
        .unwrap();
    serve_rpc(
        sc,
        Some(svc),
        RpcConfig {
            tokens,
            ..RpcConfig::default()
        },
    )
}

#[tokio::test]
async fn entries_from_connections() {
    let log = Arc::new(Mutex::new(
        create_audit_log(AuditOptions::default(), now_ms()).unwrap(),
    ));
    let limits = Limits {
        handshake_rate: 2,
        ..DEFAULT_LIMITS
    };
    let addr = start(log.clone(), Duration::from_millis(300), limits).await;
    let me = id(&S1);
    let c = dial(&addr, &S1, vec![token(&ROOT, &me), token(&[9; 32], &me)]).await;
    let t = |s: &str| Value::Text(s.into());
    assert_eq!(invoke_name(&c, "echo", vec![t("a")]).await, Ok(t("a")));
    let r = invoke_name(&c, "secret", vec![]).await;
    assert_eq!(r.err().map(|e| e.code), Some(CODE_FORBIDDEN));
    notify_id(&c, 10, vec![]).await.unwrap();
    // other peer without token: deadline 300 ms, then closed
    let other = dial(&addr, &S3, vec![]).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    // third handshake in the same second: rate per IP
    if let Ok(s) = tokio::net::TcpStream::connect(&addr).await {
        tokio::time::sleep(Duration::from_millis(100)).await;
        drop(s);
    }
    let l = log.lock().unwrap();
    let key = l.keys.last().unwrap().1.clone();
    let p = |x: &PeerId| Some(hex::encode(audit_pseudonym(&key, &x.0)));
    let mut got: Vec<(String, Option<String>, Option<String>, String)> = audit_entries(&l, 0)
        .into_iter()
        .map(|e| (e.kind, e.peer.map(hex::encode), e.ip, e.detail))
        .collect();
    got.sort();
    let local = Some("127.0.0.1".to_string());
    let mut want = vec![
        ("forbidden".into(), p(&me), None, "secret".into()),
        ("forbidden".into(), p(&me), None, "hint".into()),
        (
            "rejected".into(),
            p(&id(&S3)),
            local.clone(),
            "admission".into(),
        ),
        ("rejected".into(), None, local, "rate".into()),
        ("token".into(), p(&me), None, "root".into()),
    ];
    want.sort();
    assert_eq!(got, want);
    drop(l);
    close_rpc(&c);
    close_rpc(&other);
}

#[tokio::test]
async fn connection_errors() {
    let log = Arc::new(Mutex::new(
        create_audit_log(AuditOptions::default(), now_ms()).unwrap(),
    ));
    let addr = start(log.clone(), Duration::from_secs(2), DEFAULT_LIMITS).await;
    let hello = Hello {
        manifest_hash: service().manifest_hash.clone(),
        ..Hello::default()
    };
    let mut sc = connect_hello(&addr, &hs(&S1, Some(server())), &hello)
        .await
        .unwrap();
    sc.stream.write_all(&[0, 0]).await.unwrap(); // length 0 (5.1)
    tokio::time::sleep(Duration::from_millis(200)).await;
    let mut sc2 = connect_hello(&addr, &hs(&S1, Some(server())), &hello)
        .await
        .unwrap();
    send(&mut sc2, &[0xff]).await.unwrap(); // not a valid frame
    tokio::time::sleep(Duration::from_millis(200)).await;
    let got: Vec<(String, Option<String>, String)> = audit_entries(&log.lock().unwrap(), 0)
        .into_iter()
        .map(|e| (e.kind, e.ip, e.detail))
        .collect();
    let ip = Some("127.0.0.1".to_string());
    assert_eq!(
        got,
        vec![
            ("conn".into(), ip.clone(), "transport".into()),
            ("conn".into(), ip, "protocol".into()),
        ]
    );
}
