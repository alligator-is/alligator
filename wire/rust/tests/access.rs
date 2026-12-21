//! Zugang (PLANUNG 3.4): Token im HELLO, $token, $present, geschlossener Modus, Speicher.
//! Gleiche Fälle wie js/src/access.test.ts und go/access_test.go.

use alligator_wire::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::mpsc;

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];
static ROOT: [u8; 32] = [7; 32];

fn id(seed: &[u8; 32]) -> PeerId {
    create_identity(seed, Profile::Classic).unwrap().peer_id
}

fn token(holder: &PeerId, rights: &[&str]) -> TokenBundle {
    let hex: String = holder.0.iter().map(|b| format!("{b:02x}")).collect();
    let mut code = format!("holder(hex:{hex});");
    for r in rights {
        code += &format!(" right({r:?});");
    }
    code += " check if time($t), $t < 2099-01-01T00:00:00Z;";
    let kp = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let t = Biscuit::builder()
        .code(code.as_str())
        .unwrap()
        .build(&kp)
        .unwrap();
    TokenBundle {
        token: t.to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
    }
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
            name: "geheim".into(),
            id: 9,
            handler: handler(|_| async { Ok(Value::Text("geheim".into())) }),
            describe: None,
        },
    ])
    .unwrap()
}

fn access(open: bool, dir: Option<std::path::PathBuf>, admission: Duration) -> Arc<Access> {
    let mut az = new_authorizer(
        Profile::Classic,
        &id(&S2).0,
        &[],
        &[],
        DEFAULT_AUTHORIZER_LIMITS,
        &[],
    )
    .unwrap();
    add_own_root(&mut az, &ROOT).unwrap();
    create_access(
        az,
        open,
        create_token_store(dir, DEFAULT_TOKEN_STORE_SIZE).unwrap(),
        admission,
    )
}

async fn start(a: Arc<Access>, svc: Arc<Service>) -> String {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let (tx, _rx) = mpsc::unbounded_channel::<RpcConn>();
    let cfg = NodeConfig {
        handshake: HandshakeConfig {
            profile: Profile::Classic,
            app_key: "test",
            seed: &S2,
            remote: None,
            ephemeral: None,
            keys: None,
            kem_random: None,
        },
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || RpcConfig {
            access: Some(a.clone()),
            ..RpcConfig::default()
        }),
        on_conn: Some(Arc::new(move |c| {
            let _ = tx.send(c);
        })),
    };
    tokio::spawn(serve_listener(ln, svc, cfg));
    addr
}

async fn dial(
    addr: &str,
    svc: &Arc<Service>,
    tokens: Vec<TokenBundle>,
    refs: Vec<Vec<u8>>,
) -> RpcConn {
    let sid = id(&S2);
    let cfg = HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed: &S1,
        remote: Some(&sid),
        ephemeral: None,
        keys: None,
        kem_random: None,
    };
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        token_refs: refs,
        ..Hello::default()
    };
    let sc = connect_hello(addr, &cfg, &hello).await.unwrap();
    serve_rpc(
        sc,
        Some(svc.clone()),
        RpcConfig {
            tokens,
            ..RpcConfig::default()
        },
    )
}

fn code(r: Result<Value, CallError>) -> u64 {
    r.err().map_or(0, |e| e.code)
}

#[tokio::test]
async fn token_im_hello_403_und_speicher() {
    let dir = std::env::temp_dir().join(format!("alligator-tokens-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let a = access(false, Some(dir.clone()), Duration::from_secs(2));
    let svc = service();
    let addr = start(a.clone(), svc.clone()).await;
    let tok = token(&id(&S1), &["echo"]);
    let refs = token_refs_of(std::slice::from_ref(&tok));
    let c = dial(&addr, &svc, vec![tok.clone()], refs.clone()).await;
    assert_eq!(
        invoke_name(&c, "echo", vec![Value::Text("hi".into())]).await,
        Ok(Value::Text("hi".into()))
    );
    assert_eq!(
        code(invoke_name(&c, "geheim", vec![]).await),
        CODE_FORBIDDEN
    );
    assert!(describe(&c).await.is_ok());
    let files: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    let want: String = refs[0].iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(files, vec![want]);
    // Zweite Verbindung: Token aus dem Speicher, der Client liefert es nicht mehr aus.
    let c2 = dial(&addr, &svc, vec![], refs.clone()).await;
    assert_eq!(
        invoke_name(&c2, "echo", vec![Value::Text("wieder".into())]).await,
        Ok(Value::Text("wieder".into()))
    );
    // Mit der letzten Verbindung fallen die Tokens des Peers weg (8.5).
    close_rpc(&c);
    close_rpc(&c2);
    let mut n = 0;
    while peer_token_count(&a.authorizer.lock().unwrap(), &id(&S1).0) != 0 {
        n += 1;
        assert!(n < 200, "Tokens nicht entfernt");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let mut s2 = create_token_store(Some(dir.clone()), DEFAULT_TOKEN_STORE_SIZE).unwrap();
    assert!(store_get(&mut s2, &refs[0]).is_some());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn geschlossener_modus_stellt_zurueck_present_laesst_zu() {
    let svc = service();
    let addr = start(access(false, None, Duration::from_secs(2)), svc.clone()).await;
    let c = dial(&addr, &svc, vec![], vec![]).await;
    let c2 = c.clone();
    let call =
        tokio::spawn(
            async move { invoke_name(&c2, "echo", vec![Value::Text("später".into())]).await },
        );
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(!call.is_finished(), "vor der Zulassung keine Antwort");
    present_tokens(&c, &[token(&id(&S1), &["echo"])])
        .await
        .unwrap();
    assert_eq!(call.await.unwrap(), Ok(Value::Text("später".into())));
}

#[tokio::test]
async fn ohne_gueltiges_token_schliesst_der_knoten() {
    let svc = service();
    let addr = start(access(false, None, Duration::from_millis(200)), svc.clone()).await;
    // Token eines anderen Peers: Holder passt nicht.
    let tok = token(&id(&S2), &["echo"]);
    let refs = token_refs_of(std::slice::from_ref(&tok));
    let c = dial(&addr, &svc, vec![tok], refs).await;
    assert_eq!(
        code(invoke_name(&c, "echo", vec![Value::Text("x".into())]).await),
        CODE_CONNECTION_LOST
    );
}

#[tokio::test]
async fn offener_modus() {
    let svc = service();
    let addr = start(access(true, None, DEFAULT_ADMISSION), svc.clone()).await;
    let c = dial(&addr, &svc, vec![], vec![]).await;
    assert!(describe(&c).await.is_ok());
    assert_eq!(
        code(invoke_name(&c, "echo", vec![Value::Text("x".into())]).await),
        CODE_FORBIDDEN
    );
}

#[tokio::test]
async fn widerruf_wirkt_sofort() {
    let a = access(false, None, DEFAULT_ADMISSION);
    let svc = service();
    let addr = start(a.clone(), svc.clone()).await;
    let tok = token(&id(&S1), &["echo"]);
    let refs = token_refs_of(std::slice::from_ref(&tok));
    let c = dial(&addr, &svc, vec![tok.clone()], refs).await;
    assert_eq!(
        invoke_name(&c, "echo", vec![Value::Text("a".into())]).await,
        Ok(Value::Text("a".into()))
    );
    let b = Biscuit::from(
        &tok.token,
        PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519)
            .unwrap()
            .public(),
    )
    .unwrap();
    revoke(
        &mut a.authorizer.lock().unwrap(),
        &b.revocation_identifiers()[..1],
    );
    assert_eq!(
        code(invoke_name(&c, "echo", vec![Value::Text("b".into())]).await),
        CODE_FORBIDDEN
    );
}

#[test]
fn speicher_verdraengt_die_aeltesten() {
    let mut s = create_token_store(None, 2).unwrap();
    let toks: Vec<TokenBundle> = ["a", "b", "c"]
        .iter()
        .map(|r| token(&id(&S1), &[r]))
        .collect();
    for b in &toks {
        store_put(&mut s, b).unwrap();
    }
    assert!(store_get(&mut s, &token_ref(&toks[0].token)).is_none());
    assert_eq!(
        store_get(&mut s, &token_ref(&toks[2].token)).unwrap().token,
        toks[2].token
    );
}
