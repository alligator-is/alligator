//! Call API (SPEC 6, shape of the libraries): call, notify, source, sink, duplex.

#[macro_use]
mod over;

use alligator::*;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;

over_quic![
    call_and_notify_by_name_and_id,
    source_items_result_error_and_drop,
    input_against_schema,
    sink_and_duplex,
    on_handler_error_reports_only_what_does_not_go_out,
];

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];

fn int(n: u64) -> Value {
    Value::Int(n as i128)
}

fn as_u64(v: &Value) -> u64 {
    match v {
        Value::Int(n) => *n as u64,
        _ => panic!("number expected: {v:?}"),
    }
}

struct Probe {
    /// (method, text) from `on_handler_error`
    errors: Mutex<Vec<(String, String)>>,
    seen: mpsc::UnboundedSender<Value>,
    ended: mpsc::UnboundedSender<&'static str>,
}

/// Reports on drop (handler aborted) that count ended.
struct End(mpsc::UnboundedSender<&'static str>);
impl Drop for End {
    fn drop(&mut self) {
        let _ = self.0.send("count ended");
    }
}

fn api_service(p: Arc<Probe>) -> Arc<Service> {
    let m = |name: &str, id: u64, handler: Handler| ServiceMethod {
        name: name.into(),
        id,
        handler,
        describe: None,
    };
    let (p1, p2) = (p.clone(), p);
    create_service(vec![
        m(
            "add",
            10,
            handler(|c: Call| async move { Ok(int(as_u64(&c.args[0]) + as_u64(&c.args[1]))) }),
        ),
        m(
            "oops",
            11,
            handler(|_c: Call| async { Err(call_error(600, Some("internal"))) }),
        ),
        m(
            "nope",
            12,
            handler(|_c: Call| async { Err(call_error(1001, Some("no"))) }),
        ),
        m("panic", 13, handler(|_c: Call| async { panic!("boom") })),
        m(
            "event",
            14,
            notify_handler(move |c: Call| {
                let _ = p1.seen.send(c.args[0].clone());
                async { Ok(Value::Null) }
            }),
        ),
        m(
            "event_fails",
            15,
            notify_handler(|_c: Call| async { Err(call_error(1000, Some("notify broken"))) }),
        ),
        m(
            "count",
            20,
            stream_handler(KIND_OUTPUT, move |c: Call, _i: Input, out: Output| {
                let end = End(p2.ended.clone());
                async move {
                    let _end = end;
                    let n = as_u64(&c.args[0]);
                    for i in 0..n {
                        output_send(&out, int(i)).await?;
                    }
                    Ok(int(n))
                }
            }),
        ),
        m(
            "sum",
            21,
            stream_handler(
                KIND_INPUT,
                |_c: Call, input: Input, _o: Output| async move {
                    let mut sum = 0;
                    while let Some(v) = input_next(&input).await? {
                        sum += as_u64(&v);
                    }
                    Ok(int(sum))
                },
            ),
        ),
        m(
            "pipe",
            22,
            stream_handler(
                KIND_DUPLEX,
                |_c: Call, input: Input, out: Output| async move {
                    let mut n = 0;
                    while let Some(v) = input_next(&input).await? {
                        output_send(&out, v).await?;
                        n += 1;
                    }
                    Ok(int(n))
                },
            ),
        ),
        m(
            "first",
            23,
            stream_handler(
                KIND_INPUT,
                |_c: Call, input: Input, _o: Output| async move {
                    // ends with input still open (SPEC 6.2)
                    Ok(input_next(&input).await?.unwrap_or(Value::Null))
                },
            ),
        ),
        ServiceMethod {
            name: "total".into(),
            id: 25,
            // items of the input stream against input (7.2)
            describe: Some(json_value(&serde_json::json!({
                "args": {"t": "tuple", "elems": []},
                "input": {"t": "uint", "max": 100}
            }))),
            handler: stream_handler(
                KIND_INPUT,
                |_c: Call, input: Input, _o: Output| async move {
                    let mut sum = 0;
                    while let Some(v) = input_next(&input).await? {
                        assert!(as_u64(&v) <= 100, "wrong item reached the handler");
                        sum += as_u64(&v);
                    }
                    Ok(int(sum))
                },
            ),
        },
        m(
            "broken",
            24,
            stream_handler(KIND_OUTPUT, |_c: Call, _i: Input, out: Output| async move {
                for i in 0..3 {
                    output_send(&out, int(i)).await?;
                }
                Err(call_error(1001, Some("broken")))
            }),
        ),
    ])
    .unwrap()
}

struct Pair {
    c: RpcConn,
    p: Arc<Probe>,
    seen: mpsc::UnboundedReceiver<Value>,
    ended: mpsc::UnboundedReceiver<&'static str>,
}

async fn pair() -> Pair {
    let (seen_tx, seen) = mpsc::unbounded_channel();
    let (ended_tx, ended) = mpsc::unbounded_channel();
    let p = Arc::new(Probe {
        errors: Mutex::new(vec![]),
        seen: seen_tx,
        ended: ended_tx,
    });
    let svc = api_service(p.clone());
    let hook_probe = p.clone();
    let hook: HandlerErrorHook = Arc::new(move |m: &str, e: &CallError| {
        let text = e.message.clone().unwrap_or_default();
        hook_probe
            .errors
            .lock()
            .unwrap()
            .push((m.to_string(), text));
    });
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
        rpc: Arc::new(move || RpcConfig {
            on_handler_error: Some(hook.clone()),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    let addr = over::serve(svc.clone(), cfg).await;
    let sid = create_identity(&S2, Profile::Classic).unwrap().peer_id;
    let hs = HandshakeConfig {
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
    let sc = over::connect(&addr, &hs, &hello).await.unwrap();
    Pair {
        c: serve_rpc(sc, Some(svc), RpcConfig::default()),
        p,
        seen,
        ended,
    }
}

async fn wait_for(what: &str, cond: impl Fn() -> bool) {
    for _ in 0..600 {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("{what}");
}

async fn next<T>(rx: &mut mpsc::UnboundedReceiver<T>) -> T {
    tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .expect("nothing arrived")
        .unwrap()
}

#[tokio::test]
async fn call_and_notify_by_name_and_id() {
    let Pair { c, mut seen, .. } = pair().await;
    assert_eq!(call(&c, "add", vec![int(1), int(2)]).await, Ok(int(3)));
    assert_eq!(call(&c, 10, vec![int(2), int(3)]).await, Ok(int(5)));
    assert_eq!(call(&c, 10u64, vec![int(1), int(1)]).await, Ok(int(2)));
    assert_eq!(
        call(&c, "missing", vec![]).await.unwrap_err().code,
        CODE_NOT_FOUND
    );
    assert_eq!(
        call(&c, -1, vec![]).await.unwrap_err().code,
        CODE_BAD_REQUEST
    );

    // By name: wrong kind → 400 without sending.
    let (before, _) = sent_stats(&c);
    let e = call(&c, "count", vec![int(1)]).await.unwrap_err();
    assert_eq!(e.code, CODE_BAD_REQUEST);
    assert_eq!(e.message.as_deref(), Some("count is source, not call"));
    assert_eq!(
        notify(&c, "add", vec![]).await.unwrap_err().code,
        CODE_BAD_REQUEST
    );
    assert_eq!(
        sink(&c, "count", vec![], [int(1)]).await.unwrap_err().code,
        CODE_BAD_REQUEST
    );
    assert_eq!(sent_stats(&c).0, before);

    notify(&c, "event", vec![Value::Text("hi".into())])
        .await
        .unwrap();
    assert_eq!(next(&mut seen).await, Value::Text("hi".into()));
}

#[tokio::test]
async fn source_items_result_error_and_drop() {
    let Pair { c, mut ended, .. } = pair().await;

    let s = source(&c, "count", vec![int(10000)]).await.unwrap();
    let mut i = 0;
    while let Some(v) = stream_recv(&s).await.unwrap() {
        assert_eq!(v, int(i));
        i += 1;
    }
    assert_eq!(i, 10000);
    assert_eq!(stream_result(&s).await, Ok(int(10000)));
    assert_eq!(next(&mut ended).await, "count ended");

    // Error after 3 items: first the items, then the error (SPEC 6.2)
    let b = source(&c, "broken", vec![]).await.unwrap();
    for i in 0..3 {
        assert_eq!(stream_recv(&b).await, Ok(Some(int(i))));
    }
    assert_eq!(stream_recv(&b).await.unwrap_err().code, 1001);
    assert_eq!(
        stream_result(&b).await,
        Err(call_error(1001, Some("broken")))
    );

    // drop cancels: ERROR 499, the handler is dropped, the ID becomes free.
    let x = source(&c, "count", vec![int(1_000_000)]).await.unwrap();
    while let Some(v) = stream_recv(&x).await.unwrap() {
        if v == int(5) {
            break;
        }
    }
    drop(x);
    assert_eq!(next(&mut ended).await, "count ended");
    wait_for("ID free", || outbound_len(&c) == 0).await;

    // A call dropped before it is open sends nothing wrong.
    let pending = source(&c, "count", vec![int(1_000_000)]);
    drop(pending);
    assert_eq!(call(&c, "add", vec![int(1), int(1)]).await, Ok(int(2)));
}

#[tokio::test]
async fn input_against_schema() {
    let Pair { c, .. } = pair().await;
    assert_eq!(
        sink(&c, "total", vec![], [int(1), int(2)]).await,
        Ok(int(3))
    );
    let e = sink(&c, "total", vec![], [int(1), int(101), int(2)])
        .await
        .unwrap_err();
    assert_eq!((e.code, e.message.as_deref()), (400, Some("input: max")));
}

#[tokio::test]
async fn sink_and_duplex() {
    let Pair { c, .. } = pair().await;
    assert_eq!(
        sink(&c, "sum", vec![], [int(1), int(2), int(3)]).await,
        Ok(int(6))
    );
    assert_eq!(
        sink(&c, "sum", vec![], (1..=10000).map(int)).await,
        Ok(int(50005000))
    );
    assert_eq!(sink(&c, 21, vec![], []).await, Ok(int(0)));

    // The callee ends after the first item; sending stops.
    let pulled = AtomicU64::new(0);
    let endless = std::iter::from_fn(|| Some(int(pulled.fetch_add(1, Ordering::SeqCst) + 1)));
    assert_eq!(sink(&c, "first", vec![], endless).await, Ok(int(1)));
    assert!(pulled.load(Ordering::SeqCst) < 100, "read too much");

    let d = duplex(&c, "pipe", vec![]).await.unwrap();
    let writer = async {
        for i in 0..1000 {
            stream_send(&d, int(i)).await.unwrap();
        }
        stream_close_send(&d).unwrap();
    };
    let reader = async {
        let mut i = 0;
        while let Some(v) = stream_recv(&d).await.unwrap() {
            assert_eq!(v, int(i));
            i += 1;
        }
        i
    };
    let ((), n) = tokio::join!(writer, reader);
    assert_eq!(n, 1000);
    assert_eq!(stream_result(&d).await, Ok(int(1000)));

    let e = duplex(&c, "pipe", vec![]).await.unwrap();
    stream_send(&e, Value::Text("a".into())).await.unwrap();
    stream_cancel(&e);
    assert_eq!(stream_result(&e).await.unwrap_err().code, CODE_CANCELED);
    assert!(stream_send(&e, Value::Text("b".into())).await.is_err());
    wait_for("ID free", || outbound_len(&c) == 0).await;
}

#[tokio::test]
async fn on_handler_error_reports_only_what_does_not_go_out() {
    let Pair { c, p, .. } = pair().await;
    assert_eq!(
        call(&c, "oops", vec![]).await,
        Err(call_error(CODE_INTERNAL, None))
    );
    assert_eq!(call(&c, "nope", vec![]).await.unwrap_err().code, 1001);
    assert_eq!(
        call(&c, "panic", vec![]).await,
        Err(call_error(CODE_INTERNAL, None)),
        "panic without text to the outside"
    );
    notify(&c, "event_fails", vec![]).await.unwrap();
    wait_for("hook for NOTIFY", || p.errors.lock().unwrap().len() == 3).await;
    let got = p.errors.lock().unwrap().clone();
    let want: Vec<(String, String)> = [
        ("oops", "internal"),
        ("panic", "handler crashed: boom"),
        ("event_fails", "notify broken"),
    ]
    .iter()
    .map(|(a, b)| (a.to_string(), b.to_string()))
    .collect();
    assert_eq!(got, want);
}
