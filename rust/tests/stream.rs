//! Streams with credits (SPEC 6.2, 6.3, Appendix E).

use alligator::*;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::mpsc;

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
    flooded: AtomicU64,
    flood_end: mpsc::UnboundedSender<()>,
}

/// count (source), sum (sink), pipe (duplex), flood (source without end), hold (sink without
/// reading), broken (source with error).
fn stream_service(p: Arc<Probe>) -> Arc<Service> {
    let m = |name: &str, id: u64, handler: Handler| ServiceMethod {
        name: name.into(),
        id,
        handler,
        describe: None,
    };
    create_service(vec![
        m(
            "count",
            20,
            stream_handler(
                KIND_OUTPUT,
                |c: Call, _input: Input, output: Output| async move {
                    let n = as_u64(&c.args[0]);
                    for i in 0..n {
                        output_send(&output, int(i)).await?;
                    }
                    Ok(int(n))
                },
            ),
        ),
        m(
            "sum",
            21,
            stream_handler(
                KIND_INPUT,
                |_c: Call, input: Input, _output: Output| async move {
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
                |_c: Call, input: Input, output: Output| async move {
                    let mut n = 0;
                    while let Some(v) = input_next(&input).await? {
                        output_send(&output, v).await?;
                        n += 1;
                    }
                    Ok(int(n))
                },
            ),
        ),
        m(
            "flood",
            23,
            stream_handler(
                KIND_OUTPUT,
                move |_c: Call, _input: Input, output: Output| {
                    let p = p.clone();
                    async move {
                        // On abort the future is dropped; the guard reports it.
                        struct End(mpsc::UnboundedSender<()>);
                        impl Drop for End {
                            fn drop(&mut self) {
                                let _ = self.0.send(());
                            }
                        }
                        let _end = End(p.flood_end.clone());
                        loop {
                            output_send(&output, Value::Text("x".into())).await?;
                            p.flooded.fetch_add(1, Ordering::SeqCst);
                        }
                    }
                },
            ),
        ),
        m(
            "hold",
            24,
            stream_handler(KIND_INPUT, |_c: Call, _i: Input, _o: Output| async move {
                std::future::pending::<()>().await;
                Ok(Value::Null)
            }),
        ),
        m(
            "broken",
            25,
            stream_handler(
                KIND_OUTPUT,
                |_c: Call, _input: Input, output: Output| async move {
                    for i in 0..3 {
                        output_send(&output, int(i)).await?;
                    }
                    Err(call_error(1001, Some("broken")))
                },
            ),
        ),
    ])
    .unwrap()
}

async fn start(svc: Arc<Service>) -> String {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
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
        rpc: Arc::new(RpcConfig::default),
        on_conn: None,
    };
    tokio::spawn(serve_listener(ln, svc, cfg));
    addr
}

async fn dial_sc(addr: &str, manifest_hash: Vec<u8>) -> SecureConn {
    let sid = create_identity(&S2, Profile::Classic).unwrap().peer_id;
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
        manifest_hash,
        ..Hello::default()
    };
    connect_hello(addr, &cfg, &hello).await.unwrap()
}

async fn pair() -> (RpcConn, Arc<Probe>, mpsc::UnboundedReceiver<()>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let p = Arc::new(Probe {
        flooded: AtomicU64::new(0),
        flood_end: tx,
    });
    let svc = stream_service(p.clone());
    let addr = start(svc.clone()).await;
    let sc = dial_sc(&addr, svc.manifest_hash.clone()).await;
    (serve_rpc(sc, Some(svc), RpcConfig::default()), p, rx)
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

#[tokio::test]
async fn source_sink_duplex_with_result() {
    let (c, _, _) = pair().await;

    let s = open_stream_name(&c, "count", vec![int(10000)])
        .await
        .unwrap();
    for i in 0..10000 {
        assert_eq!(stream_recv(&s).await, Ok(Some(int(i))));
    }
    assert_eq!(stream_recv(&s).await, Ok(None));
    assert_eq!(stream_result(&s).await, Ok(int(10000)));

    let s = open_stream_name(&c, "sum", vec![]).await.unwrap();
    for i in 1..=10000 {
        stream_send(&s, int(i)).await.unwrap();
    }
    stream_close_send(&s).unwrap();
    assert!(stream_send(&s, int(1)).await.is_err(), "send after DONE");
    assert_eq!(stream_result(&s).await, Ok(int(50005000)));

    let s = Arc::new(open_stream_name(&c, "pipe", vec![]).await.unwrap());
    let w = s.clone();
    let writer = tokio::spawn(async move {
        for i in 0..1000 {
            stream_send(&w, int(i)).await.unwrap();
        }
        stream_close_send(&w).unwrap();
    });
    for i in 0..1000 {
        assert_eq!(stream_recv(&s).await, Ok(Some(int(i))));
    }
    writer.await.unwrap();
    assert_eq!(stream_result(&s).await, Ok(int(1000)));

    let s = open_stream_name(&c, "broken", vec![]).await.unwrap();
    for i in 0..3 {
        assert_eq!(stream_recv(&s).await, Ok(Some(int(i))));
    }
    assert_eq!(stream_recv(&s).await.unwrap_err().code, 1001);
    assert_eq!(
        stream_result(&s).await,
        Err(call_error(1001, Some("broken")))
    );
}

#[tokio::test]
async fn backpressure_without_credit_sender_waits() {
    let (c, p, mut flood_end) = pair().await;
    let window = STREAM_WINDOW;

    let s = open_stream_name(&c, "flood", vec![]).await.unwrap();
    wait_for("16 items sent", || {
        p.flooded.load(Ordering::SeqCst) == window
    })
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(p.flooded.load(Ordering::SeqCst), window);
    assert_eq!(stream_buffered(&s), window as usize);
    for _ in 0..7 {
        stream_recv(&s).await.unwrap();
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(p.flooded.load(Ordering::SeqCst), window, "CREDIT too early");
    stream_recv(&s).await.unwrap();
    wait_for("8 more items after CREDIT", || {
        p.flooded.load(Ordering::SeqCst) == window + STREAM_REFILL
    })
    .await;
    // Cancel by drop: ERROR 499, the handler ends, the ID becomes free.
    drop(s);
    tokio::time::timeout(Duration::from_secs(3), flood_end.recv())
        .await
        .unwrap();
    wait_for("ID free", || outbound_len(&c) == 0).await;

    let s = open_stream_name(&c, "hold", vec![]).await.unwrap();
    for _ in 0..window {
        stream_send(&s, Value::Null).await.unwrap();
    }
    let blocked =
        tokio::time::timeout(Duration::from_millis(100), stream_send(&s, Value::Null)).await;
    assert!(blocked.is_err(), "17th item sent without credit");
    stream_cancel(&s);
    wait_for("ID free after cancel", || outbound_len(&c) == 0).await;
    assert_eq!(stream_result(&s).await.unwrap_err().code, CODE_CANCELED);
    assert_eq!(
        invoke(&c, 8, vec![]).await.unwrap_err().code,
        CODE_NOT_FOUND
    );
}

async fn recv_one(sc: &mut SecureConn) -> Frame {
    let m = tokio::time::timeout(Duration::from_secs(3), recv(sc))
        .await
        .unwrap()
        .unwrap();
    let mut fs = decode_frames(&m).unwrap();
    assert_eq!(fs.len(), 1);
    fs.remove(0)
}

#[tokio::test]
async fn frames_direct() {
    let (tx, _rx) = mpsc::unbounded_channel();
    let svc = stream_service(Arc::new(Probe {
        flooded: AtomicU64::new(0),
        flood_end: tx,
    }));
    let addr = start(svc).await;
    let mut sc = dial_sc(&addr, vec![0; HASH_SIZE]).await;
    let send_frames = |frames: Vec<Frame>| encode_frames(&frames).unwrap();
    let err = |id, code| Frame::Error {
        id,
        code,
        message: None,
    };
    let item = |id, value| Frame::Item { id, value };
    let call = |id, method, args| Frame::Call { id, method, args };

    // 17 items without credit to a sink → ERROR 400
    let mut fs = vec![call(1, 24, vec![])];
    fs.extend((0..17).map(|_| item(1, Value::Null)));
    send(&mut sc, &send_frames(fs)).await.unwrap();
    assert_eq!(recv_one(&mut sc).await, err(1, CODE_BAD_REQUEST));

    // Sink reads 8 items → CREDIT 8; after DONE the sum
    let mut fs = vec![call(3, 21, vec![])];
    fs.extend((0..8).map(|i| item(3, int(i))));
    send(&mut sc, &send_frames(fs)).await.unwrap();
    assert_eq!(
        recv_one(&mut sc).await,
        Frame::Credit {
            id: 3,
            n: STREAM_REFILL
        }
    );
    send(
        &mut sc,
        &send_frames(vec![Frame::Done {
            id: 3,
            result: None,
        }]),
    )
    .await
    .unwrap();
    assert_eq!(
        recv_one(&mut sc).await,
        Frame::Done {
            id: 3,
            result: Some(int(28))
        }
    );

    // ITEM after DONE of the input → ERROR 400
    let fs = vec![
        call(5, 24, vec![]),
        Frame::Done {
            id: 5,
            result: None,
        },
        item(5, Value::Text("late".into())),
    ];
    send(&mut sc, &send_frames(fs)).await.unwrap();
    assert_eq!(recv_one(&mut sc).await, err(5, CODE_BAD_REQUEST));

    // Source: 16 items, then standstill until CREDIT
    send(&mut sc, &send_frames(vec![call(7, 20, vec![int(20)])]))
        .await
        .unwrap();
    let mut got = 0;
    while got < STREAM_WINDOW {
        let m = tokio::time::timeout(Duration::from_secs(3), recv(&mut sc))
            .await
            .unwrap()
            .unwrap();
        for f in decode_frames(&m).unwrap() {
            assert!(
                matches!(f, Frame::Item { id: 7, .. }),
                "ITEM expected: {f:?}"
            );
            got += 1;
        }
    }
    let more = tokio::time::timeout(Duration::from_millis(150), recv(&mut sc)).await;
    assert!(more.is_err(), "ITEM without credit");
}
