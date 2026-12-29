//! Export and deletion (step 3b.6), like js/src/privacy.test.ts: node with seed 2,
//! root seed 7, admin seed 4, peer seed 5 with two tokens, seed 6 unknown.

use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::{Signer, SigningKey};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;

static S4: [u8; 32] = [4; 32];
static S5: [u8; 32] = [5; 32];
static S6: [u8; 32] = [6; 32];
static ROOT: [u8; 32] = [7; 32];

fn id(seed: &[u8; 32]) -> PeerId {
    create_identity(seed, Profile::Classic).unwrap().peer_id
}

fn root_id(seed: &[u8; 32]) -> Vec<u8> {
    let mut r = vec![0xed, 0x01];
    r.extend(SigningKey::from_bytes(seed).verifying_key().as_bytes());
    r
}

fn token(holder: &[u8; 32], code: &str) -> TokenBundle {
    let h: String = id(holder).0.iter().map(|b| format!("{b:02x}")).collect();
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder()
        .code(format!("holder(hex:{h}); {code}").as_str())
        .unwrap()
        .build(&key)
        .unwrap();
    TokenBundle {
        token: b.to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
        mandates: Vec::new(),
    }
}

fn revocation_ids(t: &TokenBundle) -> Vec<Vec<u8>> {
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    Biscuit::from(&t.token, key.public())
        .unwrap()
        .revocation_identifiers()
}

/// Entry like js/src/roots.ts, `until` = 0 (forever).
fn sign_revocation(seq: u64, rev_id: &[u8]) -> Vec<u8> {
    let prot = vec![0xa1, 0x01, 0x27];
    let payload = encode_value(&Value::Array(vec![
        Value::Bytes(root_id(&ROOT)),
        Value::Int(seq as i128),
        Value::Bytes(rev_id.to_vec()),
        Value::Int(0),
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

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn t(s: &str) -> Value {
    Value::Text(s.into())
}

fn get<'a>(v: &'a Value, k: &str) -> &'a Value {
    match v {
        Value::Map(m) => m.iter().find(|(x, _)| *x == t(k)).map(|(_, v)| v).unwrap(),
        _ => panic!("not a map"),
    }
}

fn arr(v: &Value) -> &Vec<Value> {
    match v {
        Value::Array(a) => a,
        _ => panic!("not an array"),
    }
}

fn num(v: &Value) -> i128 {
    match v {
        Value::Int(n) => *n,
        _ => panic!("not a number: {v:?}"),
    }
}

async fn code(c: &RpcConn, m: &str, args: Vec<Value>) -> u64 {
    match tokio::time::timeout(Duration::from_secs(15), invoke_name(c, m, args))
        .await
        .expect("timeout")
    {
        Ok(_) => 0,
        Err(e) => e.code,
    }
}

async fn must(c: &RpcConn, m: &str, args: Vec<Value>) -> Value {
    invoke_name(c, m, args)
        .await
        .unwrap_or_else(|e| panic!("{m}: {e:?}"))
}

#[test]
fn revocation_ids_from_the_protobuf() {
    let tok = token(&S5, r#"right("echo");"#);
    assert_eq!(
        token_revocation_ids(&tok.token).unwrap(),
        revocation_ids(&tok)
    );
}

#[tokio::test]
async fn export_and_deletion() {
    let dir = std::env::temp_dir().join(format!("alligator-privacy-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let _d = Dir(dir.clone());
    std::fs::write(dir.join("node.seed"), "02".repeat(32) + "\n").unwrap();
    std::fs::write(
        dir.join("node.json"),
        format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "roots": ["{}"], "limits": {{"datalogTimeMs": 1000}}}}"#,
            root_id_text(&root_id(&ROOT))
        ),
    )
    .unwrap();
    let cfg = load_node_config(&dir.join("node.json")).unwrap();
    let n = Arc::new(node_from_config(&cfg, now_ms()).unwrap());
    let admin = create_admin(
        n.identity.peer_id.clone(),
        Profile::Classic,
        0,
        Some(n.audit.clone()),
    );
    let mut methods = vec![
        ServiceMethod {
            name: "echo".into(),
            id: 8,
            handler: handler(|c: Call| async move {
                Ok(c.args.into_iter().next().unwrap_or(Value::Null))
            }),
            describe: None,
        },
        ServiceMethod {
            name: "contacts.put".into(),
            id: 9,
            handler: handler(|_c: Call| async move { Ok(Value::Null) }),
            describe: None,
        },
    ];
    methods.extend(admin_methods(&admin, ADMIN_IDS));
    methods.extend(admin_write_methods(&n, ADMIN_WRITE_IDS));
    methods.extend(admin_privacy_methods(&n, &admin, ADMIN_PRIVACY_IDS));
    let svc = create_service(methods).unwrap();
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let server: &'static PeerId = Box::leak(Box::new(n.identity.peer_id.clone()));
    let (n2, a2) = (n.clone(), admin.clone());
    let task = tokio::spawn(serve_listener(
        ln,
        svc.clone(),
        NodeConfig {
            handshake: n.handshake,
            accept: AcceptOptions {
                timeout: Duration::from_secs(10),
                failure_delay: Duration::ZERO,
            },
            hello: Hello::default(),
            limits: n.limits,
            rpc: Arc::new(move || node_rpc_config(&n2)),
            on_conn: Some(Arc::new(move |c| track_conn(&a2, &c, "in"))),
        },
    ));
    let dial = async |seed: &'static [u8; 32], tokens: Vec<TokenBundle>| {
        let hello = Hello {
            manifest_hash: svc.manifest_hash.clone(),
            token_refs: token_refs_of(&tokens),
            ..Hello::default()
        };
        let hs = HandshakeConfig {
            profile: Profile::Classic,
            app_key: "test",
            seed,
            remote: Some(server),
            ephemeral: None,
            keys: None,
            kem_random: None,
            net: None,
        };
        let sc = connect_hello(&addr, &hs, &hello).await.unwrap();
        serve_rpc(
            sc,
            Some(svc.clone()),
            RpcConfig {
                tokens,
                ..RpcConfig::default()
            },
        )
    };

    let tx = token(&S5, r#"right("echo");"#);
    let ty = token(&S5, r#"right("lb.addrs");"#);
    let x = dial(&S5, vec![tx.clone(), ty.clone()]).await;
    assert_eq!(code(&x, "echo", vec![t("hi")]).await, 0);
    assert_eq!(code(&x, "contacts.put", vec![]).await, CODE_FORBIDDEN);
    let adm = dial(&S4, vec![token(&S4, r#"right_prefix("admin.");"#)]).await;
    let p5 = Value::Bytes(id(&S5).0);

    let e = must(&adm, "admin.privacy.export", vec![p5.clone()]).await;
    let Value::Map(m) = &e else { panic!() };
    let mut keys: Vec<String> = m
        .iter()
        .map(|(k, _)| match k {
            Value::Text(s) => s.clone(),
            _ => panic!(),
        })
        .collect();
    keys.sort();
    assert_eq!(
        keys,
        [
            "attempts",
            "config",
            "connections",
            "devices",
            "from",
            "invites",
            "keys",
            "log",
            "log-total",
            "peer-id",
            "records",
            "renewals",
            "reports",
            "revocations",
            "tokens"
        ]
    );
    let mut refs = vec![token_ref(&tx.token), token_ref(&ty.token)];
    refs.sort();
    let got: Vec<Vec<u8>> = arr(get(&e, "tokens"))
        .iter()
        .map(|b| match &arr(b)[0] {
            Value::Bytes(x) => token_ref(x),
            _ => panic!(),
        })
        .collect();
    assert_eq!(got, refs);
    let log = arr(get(&e, "log")).clone();
    assert!(log.iter().any(|v| {
        let a = arr(v);
        a[1] == t("forbidden") && a[4] == t("contacts.put")
    }));
    let last = log.iter().map(|v| num(&arr(v)[0])).max().unwrap();
    assert_eq!(arr(get(&e, "connections")).len(), 1);
    assert!(arr(get(&e, "keys")).is_empty());
    let other = must(&adm, "admin.privacy.export", vec![Value::Bytes(id(&S6).0)]).await;
    assert!(arr(get(&other, "tokens")).is_empty() && arr(get(&other, "log")).is_empty());
    assert_eq!(
        code(
            &adm,
            "admin.privacy.export",
            vec![Value::Bytes(vec![0; 34])]
        )
        .await,
        CODE_BAD_REQUEST
    );
    // more entries than fit into one answer, also under an older log-key (PLANUNG LF4, LF16)
    assert_eq!(num(get(&e, "log-total")), log.len() as i128);
    let old = now_ms() - 40 * DAY_MS;
    let old_day = {
        let mut a = n.audit.lock().unwrap();
        a.periods.keep_ms = 100 * DAY_MS;
        a.keys.insert(0, (old, vec![77; 32]));
        // a log of its own gives the file its name
        let sub = AuditOptions {
            dir: Some(dir.join("old")),
            ..Default::default()
        };
        let mut sub = create_audit_log(sub, old).unwrap();
        audit(&mut sub, "forbidden", None, None, "echo", old);
        audit_days(&sub, 0).remove(0)
    };
    let many: Vec<u8> = (0..3000)
        .flat_map(|i| {
            let e = AuditEntry {
                time: old + i,
                kind: "forbidden".into(),
                peer: Some(audit_pseudonym(&[77; 32], &id(&S5).0)),
                ip: None,
                detail: "contacts.put".into(),
            };
            encode_value(&audit_entry_value(&e)).unwrap()
        })
        .collect();
    std::fs::write(dir.join("audit").join(old_day), many).unwrap();
    let big = must(&adm, "admin.privacy.export", vec![p5.clone()]).await;
    let all = 3000 + log.len();
    assert_eq!(num(get(&big, "log-total")), all as i128);
    let shown = arr(get(&big, "log"));
    assert!(shown.len() > 900 && shown.len() < all, "{}", shown.len());
    assert_eq!(shown.last(), log.last(), "the latest ones");
    assert!(encode_value(&big).unwrap().len() <= PRIVACY_EXPORT_BYTES);
    let s = open_stream_name(&adm, "admin.privacy.log", vec![p5.clone()])
        .await
        .unwrap();
    let mut items = Vec::new();
    while let Some(v) = stream_recv(&s).await.unwrap() {
        items.push(v);
    }
    assert_eq!(stream_result(&s).await, Ok(Value::Int(all as i128)));
    assert_eq!((items.len(), items.last()), (all, log.last()));
    assert_eq!(num(&arr(&items[0])[0]), old as i128);
    assert_eq!(shown[..], items[all - shown.len()..]);
    // the client puts both together
    let (whole, missing) = admin_client::privacy_export_all(&adm, &id(&S5).0)
        .await
        .unwrap();
    assert_eq!((arr(get(&whole, "log")), missing), (&items, None));

    let files = || std::fs::read_dir(dir.join("tokens")).unwrap().count();
    let before = files();

    must(
        &adm,
        "admin.revocations.put",
        vec![Value::Bytes(sign_revocation(1, &revocation_ids(&ty)[0]))],
    )
    .await;
    let d = must(&adm, "admin.privacy.delete", vec![p5.clone()]).await;
    assert_eq!(num(get(get(&d, "deleted"), "tokens")), 2);
    assert_eq!(num(get(get(&d, "deleted"), "keys")), 0);
    assert_eq!(num(get(get(&d, "deleted"), "invites")), 0);
    let b = get(&d, "retained");
    assert_eq!(num(get(b, "revocations")), 1);
    assert_eq!(num(get(b, "connections")), 1);
    assert!(num(get(b, "log")) >= log.len() as i128);
    assert!(num(get(b, "log-until")) >= last + 100 * DAY_MS as i128);
    assert_eq!(files(), before - 2);
    assert_eq!(code(&x, "echo", vec![t("hi")]).await, CODE_FORBIDDEN);
    let after = must(&adm, "admin.privacy.export", vec![p5.clone()]).await;
    assert!(arr(get(&after, "tokens")).is_empty());
    assert!(arr(get(&after, "log")).len() >= log.len());
    let again = must(&adm, "admin.privacy.delete", vec![p5]).await;
    assert_eq!(num(get(get(&again, "deleted"), "tokens")), 0);
    task.abort();
}
