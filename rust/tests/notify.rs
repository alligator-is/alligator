//! NOTIFY (kind 4) and misaddressed calls (SPEC 6.2, 6.5).

#[macro_use]
mod over;

use alligator::*;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Notify as Signal, mpsc};

over_quic![notify_without_reply, graceful_close_delivers_queued_notify,];

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

struct Probe {
    seen: mpsc::UnboundedSender<Value>,
    release: Signal,
    ended: mpsc::UnboundedSender<&'static str>,
}

/// event (kind 4) and seen (kind 0) report their argument; slow (kind 4) waits for
/// `release` or the abort; crash (kind 4) crashes. asks and early (kind 4) do so before their future:
/// asks reports how many calls are open, early crashes.
fn notify_service(p: Arc<Probe>) -> Arc<Service> {
    let m = |name: &str, id: u64, handler: Handler| ServiceMethod {
        name: name.into(),
        id,
        handler,
        describe: None,
    };
    let (p1, p2, p3, p4) = (p.clone(), p.clone(), p.clone(), p);
    create_service(vec![
        m(
            "event",
            30,
            notify_handler(move |c: Call| {
                let _ = p1.seen.send(c.args[0].clone());
                async { Ok(text("is discarded")) }
            }),
        ),
        m(
            "seen",
            31,
            handler(move |c: Call| {
                let _ = p2.seen.send(c.args[0].clone());
                async { Ok(Value::Null) }
            }),
        ),
        m(
            "slow",
            32,
            notify_handler(move |_c: Call| {
                let p = p3.clone();
                async move {
                    // If the future is dropped on abort, the guard reports it.
                    struct End(mpsc::UnboundedSender<&'static str>, bool);
                    impl Drop for End {
                        fn drop(&mut self) {
                            let _ = self.0.send(if self.1 { "released" } else { "aborted" });
                        }
                    }
                    let mut end = End(p.ended.clone(), false);
                    p.release.notified().await;
                    end.1 = true;
                    Ok(Value::Null)
                }
            }),
        ),
        m(
            "crash",
            33,
            notify_handler(|_c: Call| async { panic!("x") }),
        ),
        m(
            "asks",
            34,
            notify_handler(move |c: Call| {
                let _ = p4.seen.send(Value::Int(open_calls(&c.conn) as i128));
                async { Ok(Value::Null) }
            }),
        ),
        m(
            "early",
            35,
            notify_handler(|_c: Call| -> std::future::Ready<_> { panic!("x") }),
        ),
    ])
    .unwrap()
}

async fn start(svc: Arc<Service>, max_inbound: usize) -> String {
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
            max_inbound,
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    over::serve(svc, cfg).await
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
    over::connect(addr, &cfg, &hello).await.unwrap()
}

type Probes = (
    Arc<Probe>,
    mpsc::UnboundedReceiver<Value>,
    mpsc::UnboundedReceiver<&'static str>,
);

fn probe() -> Probes {
    let (seen, seen_rx) = mpsc::unbounded_channel();
    let (ended, ended_rx) = mpsc::unbounded_channel();
    let p = Arc::new(Probe {
        seen,
        release: Signal::new(),
        ended,
    });
    (p, seen_rx, ended_rx)
}

async fn next<T>(rx: &mut mpsc::UnboundedReceiver<T>) -> T {
    tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .expect("nothing arrived")
        .unwrap()
}

async fn nothing(rx: &mut mpsc::UnboundedReceiver<Value>) {
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(rx.try_recv().is_err(), "handler called");
}

#[tokio::test]
async fn notify_without_reply() {
    let (p, mut seen, mut ended) = probe();
    let svc = notify_service(p);
    let addr = start(svc.clone(), 64).await;
    let sc = dial_sc(&addr, svc.manifest_hash.clone()).await;
    let c = serve_rpc(sc, Some(svc), RpcConfig::default());

    // NOTIFY [0, 8, ["hi"]] costs 7 bytes (IDs below 24 cost 1 byte).
    let f = Frame::Notify {
        method: 8,
        args: vec![text("hi")],
    };
    assert_eq!(encode_frames(&[f]).unwrap().len(), 7);
    notify(&c, "event", vec![text("hi")]).await.unwrap();
    assert_eq!(next(&mut seen).await, text("hi"));
    assert_eq!(
        notify(&c, "seen", vec![text("x")]).await.unwrap_err().code,
        CODE_BAD_REQUEST
    );

    // A crashed handler does not disturb the connection.
    notify(&c, 33, vec![]).await.unwrap();
    notify(&c, 30, vec![text("after")]).await.unwrap();
    assert_eq!(next(&mut seen).await, text("after"));

    // CALL to kind 4 → 400, the handler does not run.
    assert_eq!(
        invoke(&c, 30, vec![text("x")]).await.unwrap_err().code,
        CODE_BAD_REQUEST
    );
    nothing(&mut seen).await;
    assert_eq!(outbound_len(&c), 0);

    // Connection end aborts running handlers.
    notify(&c, 32, vec![]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    close_rpc(&c);
    assert_eq!(next(&mut ended).await, "aborted");
}

/// What a handler does before its future runs where the connection is read: it may ask the connection for
/// something, counts as open already, and its crash only frees its place.
#[tokio::test]
async fn before_the_future() {
    let (p, mut seen, _ended) = probe();
    let svc = notify_service(p);
    let addr = start(svc.clone(), 1).await;
    let sc = dial_sc(&addr, svc.manifest_hash.clone()).await;
    let c = serve_rpc(sc, Some(svc), RpcConfig::default());
    for _ in 0..3 {
        notify(&c, "early", vec![]).await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        notify(&c, "asks", vec![]).await.unwrap();
        assert_eq!(next(&mut seen).await, Value::Int(1));
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    close_rpc(&c);
}

/// A handler that finds nothing to wait for is over before the next one begins, so more of them than may be
/// open can come at once. That tokio lets a task pause after so many steps does not count as waiting.
#[tokio::test]
async fn at_once_and_in_order() {
    const COUNT: i128 = 1000;
    let (began, mut came) = mpsc::channel(COUNT as usize);
    let note = ServiceMethod {
        name: "note".into(),
        id: 30,
        describe: None,
        handler: notify_handler(move |c: Call| {
            let began = began.clone();
            async move {
                began.send(c.args[0].clone()).await.unwrap();
                Ok(Value::Null)
            }
        }),
    };
    let svc = create_service(vec![note]).unwrap();
    let addr = start(svc.clone(), 8).await;
    let sc = dial_sc(&addr, svc.manifest_hash.clone()).await;
    let c = serve_rpc(sc, Some(svc), RpcConfig::default());
    for i in 0..COUNT {
        notify(&c, "note", vec![Value::Int(i)]).await.unwrap();
    }
    for i in 0..COUNT {
        let v = tokio::time::timeout(Duration::from_secs(5), came.recv()).await;
        assert_eq!(v.expect("dropped"), Some(Value::Int(i)));
    }
    close_rpc(&c);
}

#[tokio::test]
async fn graceful_close_delivers_queued_notify() {
    let (p, mut seen, _ended) = probe();
    let svc = notify_service(p);
    let addr = start(svc.clone(), 64).await;
    for round in 0..5 {
        let sc = dial_sc(&addr, svc.manifest_hash.clone()).await;
        let c = serve_rpc(sc, Some(svc.clone()), RpcConfig::default());
        // queued, then closed at once: the frame still goes out (SPEC 6.6)
        notify(&c, "event", vec![Value::Int(round)]).await.unwrap();
        close_rpc_gracefully(&c, Duration::from_secs(2)).await;
        assert!(rpc_closed(&c));
        assert_eq!(next(&mut seen).await, Value::Int(round));
    }
}

#[tokio::test]
async fn notify_frames_direct() {
    let (p, mut seen, mut ended) = probe();
    let svc = notify_service(p.clone());
    let addr = start(svc, 1).await;
    let mut sc = dial_sc(&addr, vec![0; HASH_SIZE]).await;
    let notify_frame = |method, args| Frame::Notify { method, args };

    // Misaddressed: to kind 0, to an unknown and to a protocol method →
    // silently discarded; after that the connection answers normally.
    let fs = vec![
        notify_frame(31, vec![text("a")]),
        notify_frame(99, vec![]),
        notify_frame(METHOD_MANIFEST, vec![]),
        Frame::Call {
            id: 1,
            method: 31,
            args: vec![text("b")],
        },
    ];
    send(&mut sc, &encode_frames(&fs).unwrap()).await.unwrap();
    let m = tokio::time::timeout(Duration::from_secs(3), recv(&mut sc))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        decode_frames(&m).unwrap(),
        vec![Frame::Done {
            id: 1,
            result: Some(Value::Null)
        }]
    );
    assert_eq!(next(&mut seen).await, text("b"));
    nothing(&mut seen).await;

    // Limit (max_inbound 1): a running NOTIFY handler takes the slot; a
    // second NOTIFY is discarded, a CALL gets 429.
    send(
        &mut sc,
        &encode_frames(&[notify_frame(32, vec![])]).unwrap(),
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let fs = vec![
        notify_frame(30, vec![text("too many")]),
        Frame::Call {
            id: 3,
            method: 31,
            args: vec![text("too many")],
        },
    ];
    send(&mut sc, &encode_frames(&fs).unwrap()).await.unwrap();
    let m = tokio::time::timeout(Duration::from_secs(3), recv(&mut sc))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        decode_frames(&m).unwrap(),
        vec![Frame::Error {
            id: 3,
            code: CODE_TOO_MANY,
            message: None
        }]
    );
    nothing(&mut seen).await;
    p.release.notify_one();
    assert_eq!(next(&mut ended).await, "released");
    tokio::time::sleep(Duration::from_millis(20)).await;
    send(
        &mut sc,
        &encode_frames(&[notify_frame(30, vec![text("free again")])]).unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(next(&mut seen).await, text("free again"));
}
