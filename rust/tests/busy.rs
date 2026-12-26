//! A check of the rights that takes too long is no missing right: `429` `busy`, and it holds nobody
//! else up (SPEC 8.5, 9.2, PLANUNG HL1 to HL3, HL10). The same cases as in js/src/busy.test.ts.

use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;

fn id(seed: u8) -> PeerId {
    create_identity(&[seed; 32], Profile::Classic)
        .unwrap()
        .peer_id
}

fn bundle(token: Vec<u8>) -> TokenBundle {
    TokenBundle {
        token,
        ..TokenBundle::default()
    }
}

/// A token from the vectors.
fn vector_token(name: &str) -> TokenBundle {
    let raw = std::fs::read_to_string("../spec/vectors/authorizer.json").unwrap();
    let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
    bundle(hex::decode(v["tokens"][name]["token"].as_str().unwrap()).unwrap())
}

/// Token of the client (seed 1) with a check over 200^3 combinations.
fn slow_token() -> TokenBundle {
    vector_token("slow")
}

fn good_token() -> TokenBundle {
    own_token("right(\"echo\");")
}

fn own_token(more: &str) -> TokenBundle {
    let code = format!("holder(hex:{}); {more}", hex::encode(id(1).0));
    let key = PrivateKey::from_bytes(&[7; 32], Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder().code(code.as_str()).unwrap();
    bundle(b.build(&key).unwrap().to_vec().unwrap())
}

fn authorizer(limits: AuthorizerLimits) -> Authorizer {
    let mut az = new_authorizer(Profile::Classic, &id(5).0, &[], &[], limits, &[]).unwrap();
    add_own_root(&mut az, &[7; 32]).unwrap();
    az
}

#[test]
fn busy_checks_are_limited() {
    let mut az = authorizer(DEFAULT_AUTHORIZER_LIMITS);
    assert_eq!(add_token(&mut az, &id(1).0, &slow_token()), AddResult::Ok);
    let peer = id(1).0;
    let facts = CallFacts {
        peer: &peer,
        method: "echo",
        kind: 0,
        args: &[],
        now: 1_798_804_800,
    };
    let busy = Decision {
        allow: false,
        cached: false,
        busy: true,
    };
    // 200^3 combinations: without a limit of steps one check takes seconds, here even 40 s
    let from = Instant::now();
    for i in 0..501 {
        assert_eq!(authorize(&mut az, &facts), busy, "{i}");
    }
    assert!(
        from.elapsed() < Duration::from_secs(6),
        "{:?}",
        from.elapsed()
    );
    // the counter goes: after the window a check is evaluated again
    // (on a slow computer the window is longer)
    sweep_busy_checks(&az, Instant::now() + 60 * BUSY_WINDOW);
    let again = Instant::now();
    assert_eq!(authorize(&mut az, &facts), busy);
    assert!(again.elapsed() > Duration::from_millis(1), "evaluated");
}

/// A decision that costs much counts, even if it ends in time (TK4).
#[test]
fn costly_checks_count() {
    // three joined facts of a token of seed 2; it does not give the methods asked for
    let peer = id(2).0;
    let at = |time_ms: u64| {
        let mut az = authorizer(AuthorizerLimits {
            time_ms,
            facts: 10_000,
            ..DEFAULT_AUTHORIZER_LIMITS
        });
        let join = vector_token("join");
        assert_eq!(add_token(&mut az, &peer, &join), AddResult::Ok);
        az
    };
    let ask = |az: &mut Authorizer, i: usize| {
        let facts = CallFacts {
            peer: &peer,
            method: &format!("m{i}"),
            kind: 0,
            args: &[],
            now: 1_798_761_600,
        };
        let from = Instant::now();
        let d = authorize(az, &facts);
        assert!(!d.allow && !d.cached);
        (d.busy, from.elapsed())
    };
    // far below a fifth of 10 s: never limited
    let mut free = at(10_000);
    let times: Vec<_> = (0..6).map(|i| ask(&mut free, i)).collect();
    assert!(times.iter().all(|(busy, _)| !busy));
    let mut one = times.iter().map(|(_, t)| *t).min().unwrap();
    // a limit in whole ms at which this token takes more than a fifth of the time, but not all of it
    let limit = |one: Duration| (one.as_micros() as u64 * 9 / 2000).max(1);
    let mut az = at(limit(one));
    let mut from = Instant::now();
    let mut asked = 0;
    loop {
        let (busy, took) = ask(&mut az, asked);
        if busy {
            break;
        }
        asked += 1;
        // the computer was busy while measuring and is faster now: once more, with a limit for that
        if took * COSTLY_SHARE < Duration::from_millis(limit(one)) && limit(took) < limit(one) {
            one = took;
            az = at(limit(one));
            (from, asked) = (Instant::now(), 0);
        }
        assert!(
            from.elapsed() < 5 * BUSY_WINDOW,
            "{asked} calls, one {one:?}"
        );
    }
    assert!(asked > 1, "not after the first");
    let quarter = BUSY_WINDOW / BUSY_SHARE;
    assert!(from.elapsed() >= quarter, "{:?}", from.elapsed());
}

/// A slow token does not hide a good one of the same call, only the next call is limited (HL20).
#[test]
fn slow_token_hides_no_good_one() {
    // as on a slow computer: this check alone takes longer than all of a window may
    let mut az = authorizer(AuthorizerLimits {
        time_ms: 50,
        ..DEFAULT_AUTHORIZER_LIMITS
    });
    let peer = id(1).0;
    assert_eq!(add_token(&mut az, &peer, &slow_token()), AddResult::Ok);
    assert_eq!(add_token(&mut az, &peer, &good_token()), AddResult::Ok);
    let mut ask = |method| {
        let facts = CallFacts {
            peer: &peer,
            method,
            kind: 0,
            args: &[],
            now: 1_798_804_800,
        };
        authorize(&mut az, &facts)
    };
    let d = |allow, busy| Decision {
        allow,
        cached: false,
        busy,
    };
    assert_eq!(ask("echo"), d(true, false));
    assert_eq!(ask("other"), d(false, true));
}

/// Whether a peer holds a valid token is asked for many methods at once: slow tokens end at the same
/// limit there (NS13).
#[test]
fn many_methods_in_one_question_are_limited_too() {
    let mut az = authorizer(DEFAULT_AUTHORIZER_LIMITS);
    let peer = id(1).0;
    assert_eq!(add_token(&mut az, &peer, &slow_token()), AddResult::Ok);
    let call = |i: usize| CallOf {
        method: format!("m{i}"),
        kind: 0,
        args: vec![],
    };
    let calls: Vec<_> = (0..800).map(call).collect();
    let from = Instant::now();
    assert!(!holds_valid_token(&az, &peer, 1_798_804_800, &calls));
    // each of them alone may take 5 ms, and once more
    let took = from.elapsed();
    assert!(took < Duration::from_secs(3), "{took:?}");

    // a good one behind it is found all the same, also one that is only for one of the last methods
    let mut az = authorizer(AuthorizerLimits {
        time_ms: 50,
        ..DEFAULT_AUTHORIZER_LIMITS
    });
    let only = "right(\"m30\"); check if method(\"m30\");";
    for b in [slow_token(), own_token(only)] {
        assert_eq!(add_token(&mut az, &peer, &b), AddResult::Ok);
    }
    let holds = |n: usize| holds_valid_token(&az, &peer, 1_798_804_800, &calls[..n]);
    assert_eq!((holds(40), holds(30)), (true, false));
}

fn service() -> Arc<Service> {
    let echo = |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) };
    let never = |_c: Call| async move { panic!("must not run") };
    let method = |name: &str, id: u64, handler: Handler| ServiceMethod {
        name: name.into(),
        id,
        handler,
        describe: None,
    };
    create_service(vec![
        method("echo", 8, handler(echo)),
        method("notice", 10, notify_handler(never)),
    ])
    .unwrap()
}

fn hs(seed: u8, remote: Option<&'static PeerId>) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed: Box::leak(Box::new([seed; 32])),
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

async fn dial(addr: &str, tokens: Vec<TokenBundle>) -> RpcConn {
    let svc = service();
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let server: &'static PeerId = Box::leak(Box::new(id(5)));
    let sc = connect_hello(addr, &hs(1, Some(server)), &hello)
        .await
        .unwrap();
    let rpc = RpcConfig {
        tokens,
        ..RpcConfig::default()
    };
    serve_rpc(sc, Some(svc), rpc)
}

#[tokio::test]
async fn busy_over_a_connection() {
    let log = create_audit_log(AuditOptions::default(), now_ms()).unwrap();
    let log = Arc::new(Mutex::new(log));
    let access = create_access(
        authorizer(DEFAULT_AUTHORIZER_LIMITS),
        false,
        create_token_store(None, 10).unwrap(),
        Duration::from_secs(5),
    );
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let l = log.clone();
    let cfg = NodeConfig {
        handshake: hs(5, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || RpcConfig {
            access: Some(access.clone()),
            audit: Some(l.clone()),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    tokio::spawn(serve_listener(ln, service(), cfg));
    let hi = || Value::Text("hi".into());
    let c = dial(&addr, vec![slow_token()]).await;
    let busy = call_error(CODE_TOO_MANY, Some("busy"));
    for _ in 0..20 {
        assert_eq!(invoke_name(&c, "echo", vec![hi()]).await, Err(busy.clone()));
    }
    notify_id(&c, 10, vec![]).await.unwrap();
    let kinds = || {
        let entries = audit_entries(&log.lock().unwrap(), 0).into_iter();
        let mut v: Vec<String> = entries
            .map(|e| format!("{} {}", e.kind, e.detail))
            .collect();
        v.sort();
        v.dedup();
        v
    };
    for _ in 0..100 {
        if kinds().len() > 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(kinds(), ["busy echo", "busy notice"]);
    // with a token whose check ends the same peer is served, whatever the other one costs
    tokio::time::sleep(BUSY_WINDOW).await;
    let d = dial(&addr, vec![good_token()]).await;
    let mut got = Err(busy);
    for _ in 0..20 {
        got = invoke_name(&d, "echo", vec![hi()]).await;
        if got.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await; // the test computer may be busy
    }
    assert_eq!(got, Ok(hi()));
}
