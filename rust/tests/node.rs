//! Node from node.json (step 3b.0), like js/src/node.test.ts: node with seed 2,
//! client seed 1, root seed 7.

use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::{Signer, SigningKey};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;

static S1: [u8; 32] = [1; 32];
static S3: [u8; 32] = [3; 32];
static ROOT: [u8; 32] = [7; 32];

fn id(seed: &[u8; 32]) -> PeerId {
    create_identity(seed, Profile::Classic).unwrap().peer_id
}

fn root_id(seed: &[u8; 32]) -> Vec<u8> {
    let mut r = vec![0xed, 0x01];
    r.extend(SigningKey::from_bytes(seed).verifying_key().as_bytes());
    r
}

fn token(root: &[u8; 32], code: &str) -> (TokenBundle, Vec<u8>) {
    let h: String = id(&S1).0.iter().map(|b| format!("{b:02x}")).collect();
    let key = PrivateKey::from_bytes(root, Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder()
        .code(format!("holder(hex:{h}); {code}").as_str())
        .unwrap()
        .build(&key)
        .unwrap();
    let rev = b.revocation_identifiers()[0].clone();
    let t = TokenBundle {
        token: b.to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
        mandates: Vec::new(),
    };
    (t, rev)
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

fn node_dir(name: &str, extra: &str, access: Option<&str>) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("alligator-node-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("node.seed"), "02".repeat(32) + "\n").unwrap();
    let mut a = String::new();
    if let Some(text) = access {
        std::fs::write(dir.join("access.datalog"), text).unwrap();
        a = r#", "access": "access.datalog""#.into();
    }
    let json = format!(
        r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic"{a}{extra}}}"#
    );
    std::fs::write(dir.join("node.json"), json).unwrap();
    dir
}

fn service() -> Arc<Service> {
    create_service(vec![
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
        ServiceMethod {
            name: "secret".into(),
            id: 10,
            handler: handler(|_c: Call| async move { Ok(Value::Text("secret".into())) }),
            describe: None,
        },
    ])
    .unwrap()
}

fn load(dir: &Path) -> NodeSetup {
    let n = load_node_config(&dir.join("node.json")).unwrap();
    node_from_config(&n, now_ms()).unwrap()
}

async fn start(dir: &Path) -> (String, &'static PeerId) {
    let n = Arc::new(load(dir));
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let peer: &'static PeerId = Box::leak(Box::new(n.identity.peer_id.clone()));
    let n2 = n.clone();
    let cfg = NodeConfig {
        handshake: n.handshake,
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: n.limits,
        rpc: Arc::new(move || node_rpc_config(&n2)),
        on_conn: None,
    };
    tokio::spawn(serve_listener(ln, service(), cfg));
    (addr, peer)
}

async fn dial(
    addr: &str,
    server: &'static PeerId,
    seed: &'static [u8; 32],
    tokens: Vec<TokenBundle>,
) -> RpcConn {
    let svc = service();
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
    let sc = connect_hello(addr, &hs, &hello).await.unwrap();
    serve_rpc(
        sc,
        Some(svc),
        RpcConfig {
            tokens,
            ..RpcConfig::default()
        },
    )
}

fn t(s: &str) -> Value {
    Value::Text(s.into())
}

#[tokio::test]
async fn roots_groups_and_storage() {
    let roots = format!(r#", "roots": ["{}"]"#, root_id_text(&root_id(&ROOT)));
    let dir = node_dir(
        "groups",
        &roots,
        Some("group_prefix(\"admins\", \"contacts.\");\n"),
    );
    let (addr, server) = start(&dir).await;
    let (tok, _) = token(&ROOT, r#"group("admins"); right("echo");"#);
    let c = dial(&addr, server, &S1, vec![tok.clone()]).await;
    assert_eq!(invoke_name(&c, "echo", vec![t("hi")]).await, Ok(t("hi")));
    assert_eq!(
        invoke_name(&c, "contacts.put", vec![t("k")]).await,
        Ok(Value::Null)
    );
    let r = invoke_name(&c, "secret", vec![]).await;
    assert_eq!(r.err().map(|e| e.code), Some(CODE_FORBIDDEN));
    let files: Vec<String> = std::fs::read_dir(dir.join("tokens"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(files, [hex::encode(token_ref(&tok.token))]);
    assert!(dir.join("audit").join("keys").exists());
    let days = std::fs::read_dir(dir.join("audit"))
        .unwrap()
        .filter(|e| e.as_ref().unwrap().file_name().len() == 10)
        .count();
    assert_eq!(days, 1, "403 is in the audit log");
    close_rpc(&c);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn own_root_and_deadline() {
    let dir = node_dir("own", r#", "limits": {"admissionS": 1}"#, None);
    let (addr, server) = start(&dir).await;
    let (tok, _) = token(&[2; 32], r#"right("echo");"#);
    let c = dial(&addr, server, &S1, vec![tok]).await;
    assert_eq!(invoke_name(&c, "echo", vec![t("own")]).await, Ok(t("own")));
    // Other peer without token (admission is per peer): no manifest, closed after about 1 s.
    let other = dial(&addr, server, &S3, vec![]).await;
    let t0 = std::time::Instant::now();
    let r = remote_manifest(&other).await;
    assert_eq!(r.err().map(|e| e.code), Some(CODE_CONNECTION_LOST));
    assert!(t0.elapsed() < Duration::from_secs(2), "{:?}", t0.elapsed());
    close_rpc(&c);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn stored_revocations_after_restart() {
    let extra = format!(
        r#", "roots": ["{}"], "limits": {{"admissionS": 1}}"#,
        root_id_text(&root_id(&ROOT))
    );
    let dir = node_dir("revocation", &extra, None);
    let (tok, rev) = token(&ROOT, r#"right("echo");"#);
    let (addr, server) = start(&dir).await;
    let c = dial(&addr, server, &S1, vec![tok.clone()]).await;
    assert_eq!(
        invoke_name(&c, "echo", vec![t("before")]).await,
        Ok(t("before"))
    );
    close_rpc(&c);
    let n = load(&dir);
    let res = add_revocation(
        &mut n.revocations.lock().unwrap(),
        &sign_revocation(1, &rev),
        0,
    );
    assert_eq!(res.0, RevocationResult::Ok);
    let (addr, server) = start(&dir).await;
    let c = dial(&addr, server, &S1, vec![tok]).await;
    let r = remote_manifest(&c).await;
    assert_eq!(r.err().map(|e| e.code), Some(CODE_CONNECTION_LOST));
    let _ = std::fs::remove_dir_all(&dir);
}
