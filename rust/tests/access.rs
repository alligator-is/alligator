//! Access (PLANUNG 3.4): token in HELLO, $token, $present, closed mode, store.
//! Same cases as js/src/access.test.ts and go/access_test.go.

#[macro_use]
mod over;

use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;
use tokio::sync::mpsc;

over_quic![
    token_in_hello_403_and_store,
    closed_mode_defers_present_admits,
    goaway_loses_no_deferred_call,
    a_stranger_that_goes_away_does_not_stay,
    stream_of_a_deferred_call_is_kept,
    without_valid_token_node_closes,
    own_connection_stays_open_and_answers_403,
    open_mode,
    only_who_may_be_admitted_sees_the_tokens,
    a_node_shows_its_tokens_to_whom_it_has_dialed,
    own_tokens_are_chosen_once_for_each_accepted_connection,
    revocation_takes_effect_immediately,
];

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
        mandates: Vec::new(),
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
    start_inviting(a, svc, None, vec![]).await
}

async fn start_inviting(
    a: Arc<Access>,
    svc: Arc<Service>,
    invite: Option<InviteHook>,
    tokens: Vec<TokenBundle>,
) -> (String, mpsc::UnboundedReceiver<RpcConn>) {
    let rpc = move || RpcConfig {
        access: Some(a.clone()),
        invite: invite.clone(),
        tokens: tokens.clone(),
        ..RpcConfig::default()
    };
    start_rpc(svc, rpc).await
}

async fn start_rpc(
    svc: Arc<Service>,
    rpc: impl Fn() -> RpcConfig + Send + Sync + 'static,
) -> (String, mpsc::UnboundedReceiver<RpcConn>) {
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
            net: None,
        },
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(rpc),
        on_conn: Some(Arc::new(move |c| {
            let _ = tx.send(c);
        })),
    };
    let addr = over::serve(svc, cfg).await;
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
        net: None,
    };
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        token_refs: refs,
        ..Hello::default()
    };
    let sc = over::connect(addr, &cfg, &hello).await.unwrap();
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
    let dir = std::env::temp_dir().join(format!(
        "alligator-tokens-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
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

async fn until(what: &str, cond: impl Fn() -> bool) {
    for _ in 0..600 {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("{what}: not in time");
}

fn spawn_invoke(
    c: &RpcConn,
    method: u64,
    args: Vec<Value>,
) -> tokio::task::JoinHandle<Result<Value, CallError>> {
    let c = c.clone();
    tokio::spawn(async move { invoke(&c, method, args).await })
}

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

/// `$goaway` loses no deferred call (6.6, 8.10).
#[tokio::test]
async fn goaway_loses_no_deferred_call() {
    let svc = service();
    let redeemed = Arc::new(tokio::sync::Notify::new());
    let wait = redeemed.clone();
    let invite: InviteHook = Arc::new(move |_| {
        let wait = wait.clone();
        Box::pin(async move {
            wait.notified().await;
            Ok((text("welcome"), token(&id(&S1), &["echo"])))
        })
    });
    let a = access(false, None, Duration::from_secs(2));
    let (addr, mut conns) = start_inviting(a, svc.clone(), Some(invite), vec![]).await;
    let duplicate = |c: &RpcConn| goaway_rpc(c, GOAWAY_DUPLICATE, DEFAULT_DRAIN_GRACE, None);
    // the own $goaway: the call did not run and may be repeated elsewhere
    let c = dial(&addr, &svc, vec![], vec![]).await;
    let refused = spawn_invoke(&c, 8, vec![text("a")]);
    let server = conns.recv().await.unwrap();
    until("call waits", || open_calls(&server) == 1).await;
    duplicate(&server);
    assert_eq!(code(refused.await.unwrap()), CODE_GOING_AWAY);
    rpc_done(&server).await;
    // the $goaway of the caller while its $invite runs: its call still runs
    let c = dial(&addr, &svc, vec![], vec![]).await;
    let invited = spawn_invoke(&c, METHOD_INVITE, vec![]);
    let answer = spawn_invoke(&c, 8, vec![text("b")]);
    let server = conns.recv().await.unwrap();
    until("call waits", || open_calls(&server) == 2).await;
    duplicate(&c);
    until("$goaway", || goaway_received(&server).is_some()).await;
    redeemed.notify_one();
    assert_eq!(invited.await.unwrap(), Ok(text("welcome")));
    assert_eq!(answer.await.unwrap(), Ok(text("b")));
    rpc_done(&c).await;
}

/// A stranger that goes away does not stay until the deadline (6.6, 8.10, DX20).
#[tokio::test]
async fn a_stranger_that_goes_away_does_not_stay() {
    let svc = service();
    let a = access(false, None, Duration::from_secs(5));
    let (addr, mut conns) = start_with(a, svc.clone()).await;
    let all = async {
        for _ in 0..6 {
            let c = dial(&addr, &svc, vec![], vec![]).await;
            let refused = spawn_invoke(&c, 8, vec![text("a")]);
            let server = conns.recv().await.unwrap();
            until("call waits", || open_calls(&server) == 1).await;
            goaway_rpc(&c, GOAWAY_END, DEFAULT_DRAIN_GRACE, None);
            assert_eq!(code(refused.await.unwrap()), CODE_GOING_AWAY);
            rpc_done(&c).await;
            rpc_done(&server).await;
        }
    };
    let in_time = tokio::time::timeout(Duration::from_secs(4), all).await;
    in_time.expect("all six before the first deadline");
}

/// `$goaway` while the tokens are fetched (6.6, 8.10, DX18): without them the caller will not be
/// admitted, so its call gets 421 at once instead of the end of the deadline. If the token is on
/// its way, the call runs.
#[tokio::test]
async fn goaway_while_the_tokens_are_fetched() {
    let svc = service();
    let a = access(false, None, Duration::from_secs(5));
    let (addr, mut conns) = start_with(a, svc.clone()).await;
    let tok = token(&id(&S1), &["echo"]);
    let refs = || vec![token_ref(&tok.token)];
    let goaway = || Frame::Notify {
        method: METHOD_GOAWAY,
        args: vec![Value::Int(GOAWAY_DUPLICATE as i128)],
    };
    let away = |id| Frame::Error {
        id,
        code: CODE_GOING_AWAY,
        message: None,
    };
    let done = |id, result| Frame::Done {
        id,
        result: Some(result),
    };
    let call = Frame::Call {
        id: 1,
        method: 8,
        args: vec![text("a")],
    };
    // before the node has asked for the token, or just after
    let first = vec![call.clone(), goaway()];
    let refused = answer(&addr, &svc, refs(), first, |id| vec![away(id)]);
    assert_eq!(refused.await, away(1));
    let refused = answer(&addr, &svc, refs(), vec![call.clone()], |id| {
        vec![goaway(), away(id)]
    });
    assert_eq!(refused.await, away(1));
    // the call comes after the $goaway, and a call of the node keeps the connection open
    for _ in 0..2 {
        conns.recv().await.unwrap();
    }
    tokio::spawn(async move { invoke(&conns.recv().await.unwrap(), 8, vec![]).await });
    let ping = Frame::Call {
        id: 3,
        method: METHOD_PING,
        args: vec![],
    };
    let late = answer(&addr, &svc, vec![], vec![ping], |_| {
        vec![goaway(), call.clone()]
    });
    assert_eq!(late.await, away(1));
    // the token is on its way: the call runs
    let runs = answer(&addr, &svc, refs(), vec![call.clone()], |id| {
        vec![goaway(), done(id, bundle_value(&tok))]
    });
    assert_eq!(runs.await, done(1, text("a")));
}

/// The answer to call 1; a call of the node (`$token`) is answered with the frames of `on_call`.
async fn answer(
    addr: &str,
    svc: &Arc<Service>,
    refs: Vec<Vec<u8>>,
    first: Vec<Frame>,
    on_call: impl Fn(u64) -> Vec<Frame>,
) -> Frame {
    let sid = id(&S2);
    let cfg = HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed: &S1,
        remote: Some(&sid),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    };
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        token_refs: refs,
        ..Hello::default()
    };
    let mut sc = over::connect(addr, &cfg, &hello).await.unwrap();
    send(&mut sc, &encode_frames(&first).unwrap())
        .await
        .unwrap();
    let end = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let msg = tokio::time::timeout_at(end, recv(&mut sc)).await;
        let msg = msg.expect("no answer to the waiting call").unwrap();
        for f in decode_frames(&msg).unwrap() {
            match f {
                Frame::Call { id, .. } => {
                    let b = encode_frames(&on_call(id)).unwrap();
                    send(&mut sc, &b).await.unwrap();
                }
                Frame::Error { id: 1, .. } | Frame::Done { id: 1, .. } => return f,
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
    let gone = send(&d, "xyz").await;
    let node = conns.recv().await.unwrap();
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
        net: None,
    };
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        ..Hello::default()
    };
    let sc = over::connect(&addr, &cfg, &hello).await.unwrap();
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
    // the other side has the connection from the first message on
    assert!(describe(&own).await.is_ok());
    let back = rx.recv().await.unwrap();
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

/// Asks for a token of the other side; 0 if it is this one, otherwise the code.
async fn ask(c: &RpcConn, own: &TokenBundle) -> u64 {
    let r = invoke(c, METHOD_TOKEN, vec![Value::Bytes(token_ref(&own.token))]).await;
    if let Ok(v) = &r {
        assert_eq!(*v, bundle_value(own));
    }
    code(r)
}

#[tokio::test]
async fn only_who_may_be_admitted_sees_the_tokens() {
    // 8.7, 8.10, PLANUNG GZ14
    let svc = service();
    let own = token(&id(&S2), &["payroll"]);
    for open in [false, true] {
        let a = access(open, None, Duration::from_millis(300));
        let (addr, mut rx) = start_inviting(a.clone(), svc.clone(), None, vec![own.clone()]).await;
        // a stranger: like any other call without admission, and also in the open mode nothing
        let stranger = dial(&addr, &svc, vec![], vec![]).await;
        let want = if open {
            CODE_FORBIDDEN
        } else {
            CODE_CONNECTION_LOST
        };
        assert_eq!(ask(&stranger, &own).await, want, "open: {open}");
        if open {
            // but the application may show one to it, e.g. before it calls back
            let back = rx.recv().await.unwrap();
            present_tokens(&back, std::slice::from_ref(&own))
                .await
                .unwrap();
            assert_eq!(ask(&stranger, &own).await, 0);
        }
        let tok = token(&id(&S1), &["echo"]);
        let refs = token_refs_of(std::slice::from_ref(&tok));
        let c = dial(&addr, &svc, vec![tok.clone()], refs).await;
        assert_eq!(ask(&c, &own).await, 0, "open: {open}");
        // once its token is revoked it stays connected, but sees nothing any more
        let root = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
        let b = Biscuit::from(&tok.token, root.public()).unwrap();
        revoke(
            &mut a.authorizer.lock().unwrap(),
            &b.revocation_identifiers()[..1],
        );
        assert_eq!(ask(&c, &own).await, CODE_FORBIDDEN, "open: {open}");
    }
    // what waits is answered as soon as the peer is admitted: with `$present`, or by an invitation
    let tok = token(&id(&S1), &["echo"]);
    let given = tok.clone();
    let hook: InviteHook = Arc::new(move |_| {
        let t = given.clone();
        Box::pin(async move { Ok((Value::Text("in".into()), t)) })
    });
    for invited in [false, true] {
        let a = access(false, None, Duration::from_secs(2));
        let (addr, _rx) =
            start_inviting(a, svc.clone(), Some(hook.clone()), vec![own.clone()]).await;
        let c = dial(&addr, &svc, vec![], vec![]).await;
        let waiting = tokio::spawn({
            let (c, own) = (c.clone(), own.clone());
            async move { ask(&c, &own).await }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!waiting.is_finished(), "answered before admission");
        if invited {
            let v = invoke(&c, METHOD_INVITE, vec![]).await;
            assert_eq!(v, Ok(Value::Text("in".into())));
        } else {
            present_tokens(&c, std::slice::from_ref(&tok))
                .await
                .unwrap();
        }
        assert_eq!(waiting.await.unwrap(), 0, "invited: {invited}");
    }
}

#[tokio::test]
async fn a_node_shows_its_tokens_to_whom_it_has_dialed() {
    // admitted or not (8.7, PLANUNG GZ14)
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
        net: None,
    };
    let tok = token(&id(&S1), &["echo"]);
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        token_refs: token_refs_of(std::slice::from_ref(&tok)),
        ..Hello::default()
    };
    let sc = over::connect(&addr, &cfg, &hello).await.unwrap();
    let c = serve_rpc(
        sc,
        Some(svc.clone()),
        RpcConfig {
            access: Some(access_for(&id(&S1), false, None, DEFAULT_ADMISSION)),
            tokens: vec![tok.clone()],
            ..RpcConfig::default()
        },
    );
    let hi = || vec![Value::Text("hi".into())];
    assert_eq!(
        invoke_name(&c, "echo", hi()).await,
        Ok(Value::Text("hi".into()))
    );
    assert_eq!(ask(&rx.recv().await.unwrap(), &tok).await, 0);
}

#[tokio::test]
async fn own_tokens_are_chosen_once_for_each_accepted_connection() {
    // (PLANUNG TE2)
    let svc = service();
    let tok = token(&id(&S2), &["echo"]);
    let asked = Arc::new(AtomicU32::new(0));
    let choose: TokensFor = {
        let (asked, tok) = (asked.clone(), tok.clone());
        Arc::new(move |_: &PeerId| {
            asked.fetch_add(1, Ordering::SeqCst);
            vec![tok.clone()]
        })
    };
    let rpc = move || RpcConfig {
        access: Some(access(true, None, DEFAULT_ADMISSION)),
        tokens_for: Some(choose.clone()),
        ..RpcConfig::default()
    };
    let (addr, mut rx) = start_rpc(svc.clone(), rpc).await;
    let c = dial(&addr, &svc, vec![], vec![]).await;
    assert_ne!(ask(&c, &tok).await, 0, "only to whom may be admitted");
    rx.recv().await.unwrap();
    assert_eq!(asked.load(Ordering::SeqCst), 1);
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
