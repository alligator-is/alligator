//! Distributed calls (step 4e.3) like js/src/distribute.test.ts: round robin over all
//! providers, load from `node.load.watch`, `must` and unknown methods give 503, fixed by key,
//! retry after 429, pause after 3 failures, only configured providers, streams and notify.

use alligator::run::{RunOptions, RunningNode, close_node, run_node};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

static ROOT: [u8; 32] = [7; 32];
const RIGHTS: &str =
    r#"right("work"); right("count"); right("sum"); right("pipe"); right("ping");"#;

fn id(seed: &[u8; 32]) -> PeerId {
    create_identity(seed, Profile::Classic).unwrap().peer_id
}

fn token(holder: &[u8; 32]) -> TokenBundle {
    let h: String = id(holder).0.iter().map(|b| format!("{b:02x}")).collect();
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder()
        .code(format!("holder(hex:{h}); {RIGHTS}").as_str())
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

struct Prov {
    n: RunningNode,
    dir: PathBuf,
    seen: Arc<AtomicUsize>,
}

impl Drop for Prov {
    fn drop(&mut self) {
        close_node(&self.n);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// A provider: `work` answers its name or the code in `fail` (0 = none).
async fn provider(seed: u8, name: &'static str, extra: &str, fail: Arc<AtomicU64>) -> Prov {
    let dir = std::env::temp_dir().join(format!("alligator-dist-{seed}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("node.seed"),
        format!("{}\n", format!("{seed:02x}").repeat(32)),
    )
    .unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    std::fs::write(
        dir.join("node.json"),
        format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "roots": ["{}"], "limits": {{"datalogTimeMs": 1000}}{extra}}}"#,
            root_id_text(&root)
        ),
    )
    .unwrap();
    let failing = move || match fail.load(Ordering::SeqCst) {
        0 => Ok(()),
        c => Err(call_error(c, None)),
    };
    let seen = Arc::new(AtomicUsize::new(0));
    let (f1, f2, seen2) = (failing.clone(), failing, seen.clone());
    let methods = vec![
        ServiceMethod {
            name: "work".into(),
            id: 8,
            describe: Some(Value::Map(vec![(
                Value::Text("idempotent".into()),
                Value::Bool(false),
            )])),
            handler: handler(move |_c: Call| {
                let r = f1();
                async move { r.map(|_| Value::Text(name.into())) }
            }),
        },
        ServiceMethod {
            name: "count".into(),
            id: 9,
            describe: None,
            handler: stream_handler(KIND_OUTPUT, move |_c: Call, _i: Input, o: Output| {
                let r = f2();
                async move {
                    r?;
                    for i in 0..3 {
                        output_send(&o, Value::Text(format!("{name}{i}"))).await?;
                    }
                    Ok(Value::Text(name.into()))
                }
            }),
        },
        ServiceMethod {
            name: "sum".into(),
            id: 10,
            describe: None,
            handler: stream_handler(
                KIND_INPUT,
                move |_c: Call, i: Input, _o: Output| async move {
                    let mut n = 0i128;
                    while let Some(v) = input_next(&i).await? {
                        if let Value::Int(x) = v {
                            n += x;
                        }
                    }
                    Ok(Value::Text(format!("{name}:{n}")))
                },
            ),
        },
        ServiceMethod {
            name: "pipe".into(),
            id: 11,
            describe: None,
            handler: stream_handler(
                KIND_DUPLEX,
                move |_c: Call, i: Input, o: Output| async move {
                    while let Some(v) = input_next(&i).await? {
                        let t = match v {
                            Value::Text(t) => t,
                            _ => String::new(),
                        };
                        output_send(&o, Value::Text(format!("{name}:{t}"))).await?;
                    }
                    Ok(Value::Text(name.into()))
                },
            ),
        },
        ServiceMethod {
            name: "ping".into(),
            id: 12,
            describe: None,
            handler: notify_handler(move |_c: Call| {
                seen2.fetch_add(1, Ordering::SeqCst);
                async { Ok(Value::Null) }
            }),
        },
    ];
    let n = run_node(
        &dir.join("node.json"),
        RunOptions {
            methods,
            ..RunOptions::default()
        },
    )
    .await
    .unwrap();
    Prov { n, dir, seen }
}

async fn connect(p: &Prov, seed: &'static [u8; 32]) -> RpcConn {
    let tokens = vec![token(seed)];
    let hello = Hello {
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let remote: &'static PeerId = Box::leak(Box::new(p.n.peer_id.clone()));
    let hs = HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote: Some(remote),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    };
    let sc = connect_hello(p.n.addresses[0].as_str(), &hs, &hello)
        .await
        .unwrap();
    serve_rpc(
        sc,
        None,
        RpcConfig {
            tokens,
            ..RpcConfig::default()
        },
    )
}

static S5: [u8; 32] = [5; 32];
static S6: [u8; 32] = [6; 32];

fn none() -> Arc<AtomicU64> {
    Arc::new(AtomicU64::new(0))
}

fn over(conns: Vec<RpcConn>) -> BalancerOptions {
    BalancerOptions {
        conns: Some(Arc::new(move || conns.clone())),
        ..Default::default()
    }
}

fn rr() -> BalanceOptions {
    BalanceOptions {
        mode: Some("roundRobin".into()),
        ..Default::default()
    }
}

fn text(v: &Value) -> String {
    match v {
        Value::Text(t) => t.clone(),
        other => format!("{other:?}"),
    }
}

#[tokio::test]
async fn round_robin_load_must_and_key() {
    let a = provider(
        21,
        "a",
        r#", "load": true, "hw": {"cpu": {"cores": 8, "score": 200}}"#,
        none(),
    )
    .await;
    let b2 = provider(22, "b", r#", "load": true"#, none()).await;
    let c3 = provider(23, "c", "", none()).await;
    let conns = vec![
        connect(&a, &S5).await,
        connect(&b2, &S5).await,
        connect(&c3, &S5).await,
    ];
    let b = create_balancer(over(conns));
    let mut got = Vec::new();
    for _ in 0..3 {
        got.push(text(
            &balanced_call(&b, "work", vec![], &rr()).await.unwrap(),
        ));
    }
    got.sort();
    assert_eq!(got, ["a", "b", "c"]);
    let (ranked, _, _) = balancer_candidates(&b, "work", KIND_CALL, None)
        .await
        .unwrap();
    assert_eq!(ranked.len(), 3);
    let of = |p: &Prov| {
        ranked
            .iter()
            .find(|r| r.candidate.id == p.n.peer_id.0)
            .unwrap()
            .candidate
            .clone()
    };
    let ca = of(&a);
    assert!(ca.load.is_some(), "a reports its load");
    assert_eq!(ca.hw.and_then(|h| h.cpu).and_then(|c| c.score), Some(200));
    assert!(of(&c3).load.is_none(), "c has load false");
    let must = BalanceOptions {
        needs: Some(Needs {
            must: Some(Requirement {
                cpu: Some(ReqCpu {
                    cores: Some(64),
                    ..Default::default()
                }),
                ..Default::default()
            }),
            ..Default::default()
        }),
        ..Default::default()
    };
    assert_eq!(
        balanced_call(&b, "work", vec![], &must)
            .await
            .unwrap_err()
            .code,
        503
    );
    assert_eq!(
        balanced_call(&b, "nothing", vec![], &BalanceOptions::default())
            .await
            .unwrap_err()
            .code,
        503
    );
    let key = BalanceOptions {
        mode: Some("key".into()),
        key: Some("customer-17".into()),
        ..Default::default()
    };
    let k1 = balanced_call(&b, "work", vec![], &key).await.unwrap();
    for _ in 0..4 {
        assert_eq!(balanced_call(&b, "work", vec![], &key).await.unwrap(), k1);
    }
    close_balancer(&b).await;
}

#[tokio::test]
async fn retry_after_429_and_pause_after_3_failures() {
    let fail = Arc::new(AtomicU64::new(429));
    let x = provider(24, "x", "", fail.clone()).await;
    let y = provider(25, "y", "", none()).await;
    let conns = vec![connect(&x, &S5).await, connect(&y, &S5).await];
    let now = Arc::new(Mutex::new(0.0f64));
    let n2 = now.clone();
    let b = create_balancer(BalancerOptions {
        now: Some(Arc::new(move || *n2.lock().unwrap())),
        random: Some(Arc::new(|| 0.0)),
        ..over(conns)
    });
    // on_choose names every chosen provider; the last one answered
    let chosen = Arc::new(Mutex::new(Vec::new()));
    let c2 = chosen.clone();
    let named = BalanceOptions {
        on_choose: Some(Arc::new(move |p: &PeerId| {
            c2.lock().unwrap().push(p.clone())
        })),
        ..rr()
    };
    for _ in 0..3 {
        assert_eq!(
            text(&balanced_call(&b, "work", vec![], &named).await.unwrap()),
            "y"
        );
        assert_eq!(chosen.lock().unwrap().pop().as_ref(), Some(&y.n.peer_id));
        chosen.lock().unwrap().clear();
    }
    let excluded_as = |reason: &'static str| {
        let b = b.clone();
        let xid = x.n.peer_id.0.clone();
        async move {
            let (_, ex, _) = balancer_candidates(&b, "work", KIND_CALL, None)
                .await
                .unwrap();
            ex.iter().any(|e| e.id == xid && e.reason == reason)
        }
    };
    assert!(excluded_as("avoid").await, "x avoided after 429");
    *now.lock().unwrap() += 6000.0;
    fail.store(500, Ordering::SeqCst);
    let mut fails = 0;
    for _ in 0..12 {
        if fails >= 3 {
            break;
        }
        match balanced_call(&b, "work", vec![], &rr()).await {
            Err(e) if e.code == 500 => fails += 1,
            Ok(v) => assert_eq!(text(&v), "y"),
            Err(e) => panic!("{e:?}"),
        }
    }
    assert_eq!(fails, 3);
    assert!(excluded_as("paused").await, "x paused after 3 failures");
    *now.lock().unwrap() += 31_000.0;
    let idem = BalanceOptions {
        idempotent: Some(true),
        ..rr()
    };
    for _ in 0..2 {
        assert_eq!(
            text(&balanced_call(&b, "work", vec![], &idem).await.unwrap()),
            "y"
        );
    }
    close_balancer(&b).await;
}

/// A test call that tells nothing (NOTIFY, canceled) leaves the next call to be the test call.
#[tokio::test]
async fn test_call_without_verdict() {
    let fail = Arc::new(AtomicU64::new(500));
    let x = provider(30, "x", "", fail.clone()).await;
    let now = Arc::new(Mutex::new(0.0f64));
    let n2 = now.clone();
    let b = create_balancer(BalancerOptions {
        now: Some(Arc::new(move || *n2.lock().unwrap())),
        ..over(vec![connect(&x, &S5).await])
    });
    let o = BalanceOptions::default();
    for want in [500, 500, 500, 503] {
        let e = balanced_call(&b, "work", vec![], &o).await.unwrap_err();
        assert_eq!(e.code, want);
    }
    *now.lock().unwrap() += 31_000.0;
    fail.store(0, Ordering::SeqCst);
    balanced_notify(&b, "ping", vec![Value::Text("probe".into())], &o)
        .await
        .unwrap();
    // canceled: the future is dropped as soon as the provider is chosen
    let chosen = Arc::new(tokio::sync::Notify::new());
    let c2 = chosen.clone();
    let named = BalanceOptions {
        on_choose: Some(Arc::new(move |_: &PeerId| c2.notify_one())),
        ..Default::default()
    };
    tokio::select! {
        biased;
        _ = chosen.notified() => {}
        r = balanced_call(&b, "work", vec![], &named) => panic!("not canceled: {r:?}"),
    }
    let v = balanced_call(&b, "work", vec![], &o).await.unwrap();
    assert_eq!(text(&v), "x");
    close_balancer(&b).await;
}

#[tokio::test]
async fn only_configured_providers_dialed_once() {
    let a = provider(26, "a", "", none()).await;
    let b2 = Arc::new(provider(27, "b", "", none()).await);
    let ca = connect(&a, &S5).await;
    let dialed = Arc::new(AtomicUsize::new(0));
    let (d2, p2) = (dialed.clone(), b2.clone());
    let dial: DialFn = Arc::new(move |_peer| {
        let (d2, p2) = (d2.clone(), p2.clone());
        Box::pin(async move {
            d2.fetch_add(1, Ordering::SeqCst);
            Ok(connect(&p2, &S6).await)
        })
    });
    let b = create_balancer(BalancerOptions {
        providers: vec![b2.n.peer_id.clone()],
        only: true,
        dial: Some(dial),
        ..over(vec![ca])
    });
    for _ in 0..4 {
        assert_eq!(
            text(
                &balanced_call(&b, "work", vec![], &BalanceOptions::default())
                    .await
                    .unwrap()
            ),
            "b"
        );
    }
    assert_eq!(dialed.load(Ordering::SeqCst), 1);
    close_balancer(&b).await;
}

#[tokio::test]
async fn streams_and_notify() {
    let x = provider(28, "x", "", Arc::new(AtomicU64::new(429))).await;
    let y = provider(29, "y", "", none()).await;
    let conns = vec![connect(&x, &S5).await, connect(&y, &S5).await];
    let b = create_balancer(over(conns));
    for _ in 0..2 {
        let s = balanced_source(&b, "count", vec![], &rr()).await.unwrap();
        let mut items = Vec::new();
        while let Some(v) = stream_recv(&s).await.unwrap() {
            items.push(text(&v));
        }
        assert_eq!(items, ["y0", "y1", "y2"]);
        assert_eq!(text(&stream_result(&s).await.unwrap()), "y");
    }
    let sum = text(
        &balanced_sink(
            &b,
            "sum",
            vec![],
            vec![Value::Int(1), Value::Int(2), Value::Int(3)],
            &BalanceOptions::default(),
        )
        .await
        .unwrap(),
    );
    assert!(sum == "x:6" || sum == "y:6", "{sum}");
    let d = balanced_duplex(&b, "pipe", vec![], &BalanceOptions::default())
        .await
        .unwrap();
    stream_send(&d, Value::Text("hi".into())).await.unwrap();
    stream_close_send(&d).unwrap();
    let mut out = Vec::new();
    while let Some(v) = stream_recv(&d).await.unwrap() {
        out.push(text(&v));
    }
    assert_eq!(out.len(), 1);
    assert!(out[0] == "x:hi" || out[0] == "y:hi", "{out:?}");
    balanced_notify(
        &b,
        "ping",
        vec![Value::Text("n1".into())],
        &BalanceOptions::default(),
    )
    .await
    .unwrap();
    for _ in 0..50 {
        if x.seen.load(Ordering::SeqCst) + y.seen.load(Ordering::SeqCst) > 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(
        x.seen.load(Ordering::SeqCst) + y.seen.load(Ordering::SeqCst),
        1
    );
    close_balancer(&b).await;
}

#[test]
fn outcome_of_and_needs_for() {
    assert_eq!(outcome_of(&call_error(429, None)), "429");
    assert_eq!(outcome_of(&call_error(502, None)), "conn");
    assert_eq!(outcome_of(&call_error(504, None)), "timeout");
    assert_eq!(outcome_of(&call_error(1001, None)), "other");
    let d = Value::Map(vec![
        (
            Value::Text("must".into()),
            Value::Map(vec![(Value::Text("ram".into()), Value::Int(1024))]),
        ),
        (
            Value::Text("important".into()),
            Value::Array(vec![Value::Text("ram".into())]),
        ),
    ]);
    let n = needs_for(
        Some(&d),
        Some(&Needs {
            important: Some(vec!["cpu".into()]),
            ..Default::default()
        }),
    );
    assert_eq!(n.must.and_then(|m| m.ram), Some(1024));
    assert_eq!(n.important, Some(vec!["cpu".to_string()]));
}
