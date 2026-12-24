//! Access (PLANUNG 3.4): token in HELLO, $token, $present, closed mode, store.
//! Same cases as js/src/access.test.ts and go/access_test.go.

use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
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
            name: "secret".into(),
            id: 9,
            handler: handler(|_| async { Ok(Value::Text("secret".into())) }),
            describe: None,
        },
    ])
    .unwrap()
}

fn access(open: bool, dir: Option<std::path::PathBuf>, admission: Duration) -> Arc<Access> {
    access_for(&id(&S2), open, dir, admission)
}

fn access_for(
    own: &PeerId,
    open: bool,
    dir: Option<std::path::PathBuf>,
    admission: Duration,
) -> Arc<Access> {
    let mut az = new_authorizer(
        Profile::Classic,
        &own.0,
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
    create_access(
        az,
        open,
        create_token_store(dir, DEFAULT_TOKEN_STORE_SIZE).unwrap(),
        admission,
    )
}

async fn start(a: Arc<Access>, svc: Arc<Service>) -> String {
    start_with(a, svc).await.0
}

async fn start_with(
    a: Arc<Access>,
    svc: Arc<Service>,
) -> (String, mpsc::UnboundedReceiver<RpcConn>) {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let (tx, rx) = mpsc::unbounded_channel::<RpcConn>();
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
    (addr, rx)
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
async fn token_in_hello_403_and_store() {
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
        code(invoke_name(&c, "secret", vec![]).await),
        CODE_FORBIDDEN
    );
    assert!(describe(&c).await.is_ok());
    let files: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    let want: String = refs[0].iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(files, vec![want]);
    // Second connection: token from the store, the client no longer supplies it.
    let c2 = dial(&addr, &svc, vec![], refs.clone()).await;
    assert_eq!(
        invoke_name(&c2, "echo", vec![Value::Text("again".into())]).await,
        Ok(Value::Text("again".into()))
    );
    // With the last connection the peer's tokens are dropped (8.5).
    close_rpc(&c);
    close_rpc(&c2);
    let mut n = 0;
    while peer_token_count(&a.authorizer.lock().unwrap(), &id(&S1).0) != 0 {
        n += 1;
        assert!(n < 200, "tokens not removed");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let mut s2 = create_token_store(Some(dir.clone()), DEFAULT_TOKEN_STORE_SIZE).unwrap();
    assert!(store_get(&mut s2, &refs[0]).is_some());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn closed_mode_defers_present_admits() {
    let svc = service();
    let addr = start(access(false, None, Duration::from_secs(2)), svc.clone()).await;
    let c = dial(&addr, &svc, vec![], vec![]).await;
    let c2 = c.clone();
    let call =
        tokio::spawn(
            async move { invoke_name(&c2, "echo", vec![Value::Text("later".into())]).await },
        );
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(!call.is_finished(), "no answer before admission");
    present_tokens(&c, &[token(&id(&S1), &["echo"])])
        .await
        .unwrap();
    assert_eq!(call.await.unwrap(), Ok(Value::Text("later".into())));
}

/// `$goaway` loses no deferred call (6.6, 8.10).
#[tokio::test]
async fn goaway_loses_no_deferred_call() {
    let svc = service();
    let a = access(false, None, Duration::from_secs(2));
    let (addr, mut conns) = start_with(a.clone(), svc.clone()).await;
    let call = |c: &RpcConn, arg: &str| {
        let (c, args) = (c.clone(), vec![Value::Text(arg.into())]);
        tokio::spawn(async move { invoke(&c, 8, args).await })
    };
    async fn until(what: &str, cond: impl Fn() -> bool) {
        for _ in 0..600 {
            if cond() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("{what}: not in time");
    }
    let duplicate = |c: &RpcConn| goaway_rpc(c, GOAWAY_DUPLICATE, DEFAULT_DRAIN_GRACE, None);
    // the own $goaway: the call did not run and may be repeated elsewhere
    let c = dial(&addr, &svc, vec![], vec![]).await;
    let refused = call(&c, "a");
    let server = conns.recv().await.unwrap();
    until("call waits", || open_calls(&server) == 1).await;
    duplicate(&server);
    assert_eq!(code(refused.await.unwrap()), CODE_GOING_AWAY);
    rpc_done(&server).await;
    // the $goaway of the caller: its call still runs
    let c = dial(&addr, &svc, vec![], vec![]).await;
    let answer = call(&c, "b");
    let server = conns.recv().await.unwrap();
    until("call waits", || open_calls(&server) == 1).await;
    duplicate(&c);
    until("$goaway", || goaway_received(&server).is_some()).await;
    let peer = id(&S1);
    let added = add_token(
        &mut a.authorizer.lock().unwrap(),
        &peer.0,
        &token(&peer, &["echo"]),
    );
    assert_eq!(added, AddResult::Ok);
    admit_if_tokens(&server);
    assert_eq!(answer.await.unwrap(), Ok(Value::Text("b".into())));
    rpc_done(&c).await;
}

/// Whoever says `$goaway` before its tokens were fetched answers `$token` with 421: it will not be
/// admitted here, so its waiting call gets 421 at once instead of the end of the deadline (DX18).
#[tokio::test]
async fn goaway_before_the_tokens_were_fetched() {
    let svc = service();
    let addr = start(access(false, None, Duration::from_secs(5)), svc.clone()).await;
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
        token_refs: vec![token_ref(&token(&id(&S1), &["echo"]).token)],
        ..Hello::default()
    };
    let mut sc = connect_hello(&addr, &cfg, &hello).await.unwrap();
    let first = [
        Frame::Call {
            id: 1,
            method: 8,
            args: vec![Value::Text("a".into())],
        },
        Frame::Notify {
            method: METHOD_GOAWAY,
            args: vec![Value::Int(GOAWAY_DUPLICATE as i128)],
        },
    ];
    send(&mut sc, &encode_frames(&first).unwrap())
        .await
        .unwrap();
    let away = |id| Frame::Error {
        id,
        code: CODE_GOING_AWAY,
        message: None,
    };
    let end = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let msg = tokio::time::timeout_at(end, recv(&mut sc)).await;
        let msg = msg.expect("no answer to the waiting call").unwrap();
        for f in decode_frames(&msg).unwrap() {
            match f {
                // $token
                Frame::Call { id, .. } => {
                    let b = encode_frames(&[away(id)]).unwrap();
                    send(&mut sc, &b).await.unwrap();
                }
                Frame::Error { id: 1, .. } | Frame::Done { id: 1, .. } => {
                    return assert_eq!(f, away(1));
                }
                _ => {}
            }
        }
    }
}

/// What arrives for a deferred call is kept, a cancelled one never runs (6.2, 8.10).
#[tokio::test]
async fn stream_of_a_deferred_call_is_kept() {
    let runs = Arc::new(AtomicU32::new(0));
    let r = runs.clone();
    let svc = create_service(vec![ServiceMethod {
        name: "join".into(),
        id: 10,
        handler: stream_handler(KIND_INPUT, move |_c: Call, i: Input, _o: Output| {
            let r = r.clone();
            async move {
                r.fetch_add(1, Ordering::SeqCst);
                let mut s = String::new();
                while let Some(v) = input_next(&i).await? {
                    if let Value::Text(t) = v {
                        s += &t;
                    }
                }
                Ok(Value::Text(s))
            }
        }),
        describe: None,
    }])
    .unwrap();
    let (addr, mut conns) =
        start_with(access(false, None, Duration::from_secs(2)), svc.clone()).await;
    let tok = token(&id(&S1), &["join"]);
    async fn send(c: &RpcConn, text: &str) -> Stream {
        let s = open_stream(c, 10, KIND_INPUT, vec![]).await.unwrap();
        for x in text.chars() {
            stream_send(&s, Value::Text(x.to_string())).await.unwrap();
        }
        s
    }
    // the node still has to fetch the token from the HELLO when the items arrive
    let refs = vec![token_ref(&tok.token).to_vec()];
    let c = dial(&addr, &svc, vec![tok.clone()], refs).await;
    let s = send(&c, "abc").await;
    stream_close_send(&s).unwrap();
    assert_eq!(stream_result(&s).await, Ok(Value::Text("abc".into())));
    let _ = conns.recv().await.unwrap();
    close_rpc(&c);
    tokio::time::sleep(Duration::from_millis(100)).await;

    // not admitted yet: a cancelled call is answered at once and never runs
    let d = dial(&addr, &svc, vec![], vec![]).await;
    let node = conns.recv().await.unwrap();
    let gone = send(&d, "xyz").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(buffered_bytes(&node) > 0, "counts in the byte budget");
    stream_cancel(&gone);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(buffered_bytes(&node), 0);
    let again = send(&d, "de").await;
    present_tokens(&d, &[tok]).await.unwrap();
    stream_send(&again, Value::Text("f".into())).await.unwrap();
    stream_close_send(&again).unwrap();
    assert_eq!(stream_result(&again).await, Ok(Value::Text("def".into())));
    assert_eq!(runs.load(Ordering::SeqCst), 2);
    assert_eq!(buffered_bytes(&node), 0);
}

#[tokio::test]
async fn without_valid_token_node_closes() {
    let svc = service();
    let addr = start(access(false, None, Duration::from_millis(200)), svc.clone()).await;
    // Token of another peer: holder does not match.
    let tok = token(&id(&S2), &["echo"]);
    let refs = token_refs_of(std::slice::from_ref(&tok));
    let c = dial(&addr, &svc, vec![tok], refs).await;
    assert_eq!(
        code(invoke_name(&c, "echo", vec![Value::Text("x".into())]).await),
        CODE_CONNECTION_LOST
    );
}

#[tokio::test]
async fn own_connection_stays_open_and_answers_403() {
    // The node dialed itself (e.g. to its relay): after the deadline it does not close,
    // CALLs of the peer without a token get 403 (8.10, finding in 4b.6).
    let svc = service();
    let (addr, mut rx) = start_with(access(true, None, DEFAULT_ADMISSION), svc.clone()).await;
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
        ..Hello::default()
    };
    let sc = connect_hello(&addr, &cfg, &hello).await.unwrap();
    let own = serve_rpc(
        sc,
        Some(svc.clone()),
        RpcConfig {
            access: Some(access_for(
                &id(&S1),
                false,
                None,
                Duration::from_millis(200),
            )),
            ..RpcConfig::default()
        },
    );
    let back = rx.recv().await.unwrap();
    assert!(describe(&own).await.is_ok()); // lifts the responder's send block (B7)
    let early = tokio::spawn({
        let back = back.clone();
        async move { code(invoke_name(&back, "echo", vec![Value::Text("x".into())]).await) }
    });
    assert_eq!(early.await.unwrap(), CODE_FORBIDDEN, "held back, then 403");
    assert_eq!(
        code(invoke_name(&back, "echo", vec![Value::Text("y".into())]).await),
        CODE_FORBIDDEN
    );
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        describe(&own).await.is_ok(),
        "the own connection stays open"
    );
}

#[tokio::test]
async fn open_mode() {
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
async fn revocation_takes_effect_immediately() {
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
fn store_evicts_the_oldest() {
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
