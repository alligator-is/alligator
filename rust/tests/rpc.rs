#[macro_use]
mod over;

use alligator::*;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::{Notify, mpsc};

over_quic![
    echo_manifest_and_describe,
    error_codes,
    responder_waits_for_initiator,
    too_many_inbound_calls,
    cancel_frees_id_only_after_499,
    idle_timeout,
    listener_limit_per_peer,
    own_calls_wait,
];

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];

fn server_id() -> PeerId {
    create_identity(&S2, Profile::Classic).unwrap().peer_id
}

fn server_cfg() -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed: &S2,
        remote: None,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

struct Gates {
    block: Arc<Notify>,
    started: Arc<Notify>,
}

fn test_service(g: &Gates) -> Arc<Service> {
    let (block, started) = (g.block.clone(), g.started.clone());
    create_service(vec![
        ServiceMethod {
            name: "echo".into(),
            id: 8,
            describe: Some(Value::Map(vec![(
                text("desc"),
                text("returns the argument"),
            )])),
            handler: handler(|c: Call| async move {
                match c.args.as_slice() {
                    [v] => Ok(v.clone()),
                    _ => Err(call_error(CODE_BAD_REQUEST, Some("one argument"))),
                }
            }),
        },
        ServiceMethod {
            name: "fail".into(),
            id: 9,
            describe: None,
            handler: handler(|c: Call| async move {
                match c.args.first() {
                    Some(Value::Text(s)) if s == "app" => Err(call_error(1001, Some("no space"))),
                    Some(Value::Text(s)) if s == "600" => Err(call_error(600, Some("not allowed"))),
                    Some(Value::Text(s)) if s == "panic" => panic!("x"),
                    Some(Value::Text(s)) if s == "nan" => Ok(Value::Int(1 << 70)),
                    _ => Err(call_error(CODE_INTERNAL, Some("secret detail"))),
                }
            }),
        },
        ServiceMethod {
            name: "block".into(),
            id: 10,
            describe: None,
            handler: handler(move |_c: Call| {
                let (block, started) = (block.clone(), started.clone());
                async move {
                    started.notify_one();
                    block.notified().await;
                    Ok(text("released"))
                }
            }),
        },
        ServiceMethod {
            name: "whoami".into(),
            id: 11,
            describe: None,
            handler: handler(|c: Call| async move {
                Ok(Value::Bytes(c.peer.map(|p| p.0).unwrap_or_default()))
            }),
        },
    ])
    .unwrap()
}

fn gates() -> Gates {
    Gates {
        block: Arc::new(Notify::new()),
        started: Arc::new(Notify::new()),
    }
}

struct Node {
    addr: String,
    conns: mpsc::UnboundedReceiver<RpcConn>,
}

async fn start_node(
    service: Arc<Service>,
    max_inbound: usize,
    idle: Option<Duration>,
    limits: Limits,
) -> Node {
    let (tx, rx) = mpsc::unbounded_channel();
    let cfg = NodeConfig {
        handshake: server_cfg(),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits,
        rpc: Arc::new(move || RpcConfig {
            max_inbound,
            idle_timeout: idle,
            ..RpcConfig::default()
        }),
        on_conn: Some(Arc::new(move |c| {
            let _ = tx.send(c);
        })),
    };
    let addr = over::serve(service, cfg).await;
    Node { addr, conns: rx }
}

async fn dial_sc(n: &Node, manifest_hash: Vec<u8>) -> Result<SecureConn, TransportError> {
    let sid = server_id();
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
    over::connect(&n.addr, &cfg, &hello).await
}

async fn dial(
    n: &Node,
    svc: &Arc<Service>,
    cache: Option<Arc<Mutex<ManifestCache>>>,
    idle: Option<Duration>,
) -> RpcConn {
    let sc = dial_sc(n, svc.manifest_hash.clone()).await.unwrap();
    let mut cfg = RpcConfig {
        idle_timeout: idle,
        ..RpcConfig::default()
    };
    if let Some(c) = cache {
        cfg.cache = c;
    }
    serve_rpc(sc, Some(svc.clone()), cfg)
}

#[tokio::test]
async fn echo_manifest_and_describe() {
    let svc = test_service(&gates());
    let n = start_node(svc.clone(), 64, None, DEFAULT_LIMITS).await;
    let cache = Arc::new(Mutex::new(create_manifest_cache(0)));
    let c = dial(&n, &svc, Some(cache.clone()), None).await;
    for _ in 0..3 {
        assert_eq!(
            invoke_name(&c, "echo", vec![text("hi")]).await,
            Ok(text("hi"))
        );
    }
    assert_eq!(cache_len(&cache.lock().unwrap()), 1);
    let m = Value::Map(vec![(
        text("a"),
        Value::Array(vec![Value::Int(1), Value::Float(1.5), Value::Null]),
    )]);
    assert_eq!(invoke(&c, 8, vec![m.clone()]).await, Ok(m));
    let d = describe(&c).await.unwrap();
    assert_eq!(
        d,
        Value::Map(vec![(
            text("echo"),
            Value::Map(vec![(text("desc"), text("returns the argument"))])
        )])
    );
    assert_eq!(
        invoke_name(&c, "doesnotexist", vec![])
            .await
            .unwrap_err()
            .code,
        CODE_NOT_FOUND
    );
    let who = invoke_name(&c, "whoami", vec![]).await.unwrap();
    assert_eq!(
        who,
        Value::Bytes(create_identity(&S1, Profile::Classic).unwrap().peer_id.0)
    );
    close_rpc(&c);
}

#[tokio::test]
async fn error_codes() {
    let svc = test_service(&gates());
    let n = start_node(svc.clone(), 64, None, DEFAULT_LIMITS).await;
    let c = dial(&n, &svc, None, None).await;
    let cases: Vec<(u64, Vec<Value>, u64, Option<&str>)> = vec![
        (99, vec![], CODE_NOT_FOUND, None),
        (
            METHOD_TOKEN,
            vec![Value::Bytes(vec![0; 16])],
            CODE_NOT_FOUND,
            None,
        ), // unknown token-ref
        (
            METHOD_TOKEN,
            vec![],
            CODE_BAD_REQUEST,
            Some("token-ref expected"),
        ),
        (7, vec![], CODE_NOT_FOUND, None),
        (METHOD_MANIFEST, vec![text("x")], CODE_BAD_REQUEST, None),
        (8, vec![], CODE_BAD_REQUEST, Some("one argument")),
        (9, vec![text("app")], 1001, Some("no space")),
        (9, vec![text("600")], CODE_INTERNAL, None),
        (9, vec![text("other")], CODE_INTERNAL, Some("secret detail")),
        (9, vec![text("panic")], CODE_INTERNAL, None),
        (9, vec![text("nan")], CODE_INTERNAL, None),
    ];
    for (m, args, code, msg) in cases {
        let e = invoke(&c, m, args).await.unwrap_err();
        assert_eq!((e.code, e.message.as_deref()), (code, msg), "method {m}");
    }
    assert_eq!(
        invoke(&c, 8, vec![text("still there")]).await,
        Ok(text("still there"))
    );
}

#[tokio::test]
async fn responder_waits_for_initiator() {
    let svc = test_service(&gates());
    let mut n = start_node(svc.clone(), 64, None, DEFAULT_LIMITS).await;
    let c = dial(&n, &svc, None, None).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        n.conns.try_recv().is_err(),
        "nobody hears of a connection before"
    );
    invoke(&c, 8, vec![text("x")]).await.unwrap();
    let s = n.conns.recv().await.unwrap();
    assert_eq!(invoke(&s, 8, vec![text("now")]).await, Ok(text("now")));
}

#[tokio::test]
async fn too_many_inbound_calls() {
    let g = gates();
    let svc = test_service(&g);
    let n = start_node(svc.clone(), 2, None, DEFAULT_LIMITS).await;
    let c = dial(&n, &svc, None, None).await;
    let (c1, c2) = (c.clone(), c.clone());
    let p1 = tokio::spawn(async move { invoke(&c1, 10, vec![]).await });
    g.started.notified().await;
    let p2 = tokio::spawn(async move { invoke(&c2, 10, vec![]).await });
    g.started.notified().await;
    assert_eq!(
        invoke(&c, 8, vec![text("x")]).await.unwrap_err().code,
        CODE_TOO_MANY
    );
    g.block.notify_one();
    g.block.notify_one();
    assert_eq!(p1.await.unwrap(), Ok(text("released")));
    assert_eq!(p2.await.unwrap(), Ok(text("released")));
    assert_eq!(invoke(&c, 8, vec![text("x")]).await, Ok(text("x")));
}

#[tokio::test]
async fn cancel_frees_id_only_after_499() {
    let g = gates();
    let svc = test_service(&g);
    let n = start_node(svc.clone(), 64, None, DEFAULT_LIMITS).await;
    let c = dial(&n, &svc, None, None).await;
    let c1 = c.clone();
    let t = tokio::spawn(async move { invoke(&c1, 10, vec![]).await });
    g.started.notified().await;
    t.abort();
    let _ = t.await;
    for _ in 0..400 {
        if outbound_len(&c) == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(outbound_len(&c), 0, "ID free after ERROR 499");
    assert_eq!(invoke(&c, 8, vec![text("x")]).await, Ok(text("x")));
}

async fn send_frames(sc: &mut SecureConn, frames: &[Frame]) {
    send(sc, &encode_frames(frames).unwrap()).await.unwrap();
}

async fn recv_frame(sc: &mut SecureConn) -> Frame {
    let m = tokio::time::timeout(Duration::from_secs(3), recv(sc))
        .await
        .unwrap()
        .unwrap();
    let mut fs = decode_frames(&m).unwrap();
    assert_eq!(fs.len(), 1);
    fs.remove(0)
}

async fn expect_closed(sc: &mut SecureConn) {
    let r = tokio::time::timeout(Duration::from_secs(3), recv(sc))
        .await
        .unwrap();
    assert!(r.is_err(), "connection not closed");
}

fn call(id: u64, method: u64, args: Vec<Value>) -> Frame {
    Frame::Call { id, method, args }
}

#[tokio::test]
async fn frames_direct() {
    let svc = test_service(&gates());
    let n = start_node(svc.clone(), 64, None, DEFAULT_LIMITS).await;
    let mut sc = dial_sc(&n, vec![0; HASH_SIZE]).await.unwrap();
    assert_eq!(
        encode_frames(&[call(5, 8, vec![text("hi")])])
            .unwrap()
            .len(),
        8
    );
    send_frames(&mut sc, &[call(5, 8, vec![text("hi")])]).await;
    assert_eq!(
        recv_frame(&mut sc).await,
        Frame::Done {
            id: 5,
            result: Some(text("hi"))
        }
    );
    send_frames(&mut sc, &[call(1, 10, vec![])]).await;
    send_frames(
        &mut sc,
        &[Frame::Error {
            id: 1,
            code: CODE_CANCELED,
            message: None,
        }],
    )
    .await;
    assert_eq!(
        recv_frame(&mut sc).await,
        Frame::Error {
            id: 1,
            code: CODE_CANCELED,
            message: None
        }
    );
    send_frames(&mut sc, &[call(1, 10, vec![])]).await;
    send_frames(
        &mut sc,
        &[Frame::Item {
            id: 1,
            value: text("x"),
        }],
    )
    .await;
    assert_eq!(
        recv_frame(&mut sc).await,
        Frame::Error {
            id: 1,
            code: CODE_BAD_REQUEST,
            message: None
        }
    );
    send_frames(
        &mut sc,
        &[
            Frame::Done {
                id: 77,
                result: None,
            },
            Frame::Credit { id: 3, n: 8 },
            Frame::Pad(vec![0; 10]),
            Frame::Notify {
                method: 8,
                args: vec![],
            },
            call(3, 8, vec![text("next")]),
        ],
    )
    .await;
    assert_eq!(
        recv_frame(&mut sc).await,
        Frame::Done {
            id: 3,
            result: Some(text("next"))
        }
    );

    let mut sc = dial_sc(&n, vec![0; HASH_SIZE]).await.unwrap();
    send_frames(&mut sc, &[call(2, 8, vec![text("x")])]).await; // wrong parity
    expect_closed(&mut sc).await;
    let mut sc = dial_sc(&n, vec![0; HASH_SIZE]).await.unwrap();
    send_frames(&mut sc, &[call(1, 10, vec![]), call(1, 10, vec![])]).await;
    expect_closed(&mut sc).await;
    let mut sc = dial_sc(&n, vec![0; HASH_SIZE]).await.unwrap();
    send(&mut sc, &[0x84, 0x01]).await.unwrap();
    expect_closed(&mut sc).await;
}

#[tokio::test]
async fn received_codes_and_connection_loss() {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        let (stream, _) = ln.accept().await.unwrap();
        let opts = AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        };
        let hello = Hello {
            manifest_hash: vec![0; HASH_SIZE],
            ..Hello::default()
        };
        let mut sc = accept_hello(stream, &server_cfg(), &opts, &hello, |_| Ok(()))
            .await
            .unwrap();
        for code in [200u64, 502, 999, 1000] {
            let m = recv(&mut sc).await.unwrap();
            let Frame::Call { id, .. } = decode_frames(&m).unwrap().remove(0) else {
                panic!()
            };
            send(
                &mut sc,
                &encode_frames(&[Frame::Error {
                    id,
                    code,
                    message: None,
                }])
                .unwrap(),
            )
            .await
            .unwrap();
        }
        let _ = recv(&mut sc).await;
        drop(sc);
    });
    let n = Node {
        addr,
        conns: mpsc::unbounded_channel().1,
    };
    let sc = dial_sc(&n, vec![0; HASH_SIZE]).await.unwrap();
    let c = serve_rpc(sc, None, RpcConfig::default());
    for want in [500, 500, 500, 1000, CODE_CONNECTION_LOST] {
        assert_eq!(invoke(&c, 8, vec![]).await.unwrap_err().code, want);
    }
    rpc_done(&c).await;
    assert_eq!(
        invoke(&c, 8, vec![]).await.unwrap_err().code,
        CODE_CONNECTION_LOST
    );
}

#[tokio::test]
async fn idle_timeout() {
    let svc = test_service(&gates());
    let n = start_node(
        svc.clone(),
        64,
        Some(Duration::from_millis(80)),
        DEFAULT_LIMITS,
    )
    .await;
    let c = dial(&n, &svc, None, None).await;
    invoke(&c, 8, vec![text("x")]).await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), rpc_done(&c))
        .await
        .expect("idle timeout does not trigger");
}

#[test]
fn limits() {
    let ip = |s: &str| s.parse::<IpAddr>().unwrap();
    let now = Instant::now();
    let g = create_gate(Limits {
        total: 3,
        per_peer: 1,
        per_ip: 2,
        handshakes: 3,
        handshake_rate: 100,
        key_fetches_per_ip: 10,
    });
    let a1 = admit_conn(&g, ip("192.0.2.1"), now).unwrap();
    assert!(admit_conn(&g, ip("::ffff:192.0.2.1"), now).is_some());
    assert!(admit_conn(&g, ip("192.0.2.1"), now).is_none(), "per IPv4");
    let a3 = admit_conn(&g, ip("2001:db8::1"), now).unwrap();
    assert!(admit_conn(&g, ip("2001:db8::ffff"), now).is_none(), "total");
    release_conn(&g, &a1);
    release_conn(&g, &a1);
    let a4 = admit_conn(&g, ip("2001:db8::ffff"), now).expect("after release");
    assert_eq!(ip_key(ip("2001:db8::1")), ip_key(ip("2001:db8::ffff:1")));
    assert_ne!(ip_key(ip("2001:db8::1")), ip_key(ip("2001:db8:0:1::1")));
    let p = create_identity(&S1, Profile::Classic).unwrap().peer_id;
    assert!(admit_peer(&g, &a3, &p));
    assert!(!admit_peer(&g, &a4, &p), "per peer");
    release_conn(&g, &a3);
    assert!(admit_peer(&g, &a4, &p));
    assert!(!admit_peer(&g, &a3, &p), "already released");

    let g = create_gate(Limits {
        handshake_rate: 2,
        ..DEFAULT_LIMITS
    });
    for _ in 0..2 {
        let a = admit_conn(&g, ip("192.0.2.1"), now).unwrap();
        assert!(handshake_done(&g, &a));
    }
    assert!(admit_conn(&g, ip("192.0.2.1"), now).is_none(), "Rate");
    assert!(admit_conn(&g, ip("192.0.2.1"), now + Duration::from_secs(1)).is_some());

    let g = create_gate(Limits {
        handshakes: 1,
        ..DEFAULT_LIMITS
    });
    let a = admit_conn(&g, ip("192.0.2.1"), now).unwrap();
    assert!(
        admit_conn(&g, ip("192.0.2.2"), now).is_none(),
        "running handshakes, and none of them can be closed"
    );
    assert_eq!(reject_reason(&g, ip("192.0.2.2")), "handshakes");
    assert!(handshake_done(&g, &a));
    assert!(admit_conn(&g, ip("192.0.2.2"), now).is_some());

    // what the audit log says, also while the table of handshakes is full
    for (per_ip, handshake_rate, why) in [(2, 100, "ip"), (100, 2, "rate")] {
        let g = create_gate(Limits {
            per_ip,
            handshake_rate,
            handshakes: 2,
            ..DEFAULT_LIMITS
        });
        for _ in 0..2 {
            assert!(admit_conn(&g, ip("192.0.2.1"), now).is_some());
        }
        assert!(admit_conn(&g, ip("192.0.2.1"), now).is_none());
        assert_eq!(reject_reason(&g, ip("192.0.2.1")), why);
    }
}

#[tokio::test]
async fn listener_limit_per_peer() {
    let svc = test_service(&gates());
    let n = start_node(
        svc.clone(),
        64,
        None,
        Limits {
            per_peer: 1,
            ..DEFAULT_LIMITS
        },
    )
    .await;
    let c = dial(&n, &svc, None, None).await;
    invoke(&c, 8, vec![text("x")]).await.unwrap(); // it counts from its first message on
    assert!(matches!(
        dial_sc(&n, svc.manifest_hash.clone()).await,
        Err(TransportError::Handshake)
    ));
}

/// More own calls than max_outbound wait instead of triggering 429 at the peer (SPEC 6.5).
#[tokio::test]
async fn own_calls_wait() {
    let g = gates();
    let svc = test_service(&g);
    let n = start_node(svc.clone(), 2, None, DEFAULT_LIMITS).await;
    let sc = dial_sc(&n, svc.manifest_hash.clone()).await.unwrap();
    let c = serve_rpc(
        sc,
        Some(svc.clone()),
        RpcConfig {
            max_outbound: 2,
            idle_timeout: None,
            ..RpcConfig::default()
        },
    );
    let tasks: Vec<_> = (0..3)
        .map(|_| {
            let c = c.clone();
            tokio::spawn(async move { invoke(&c, 10, vec![]).await })
        })
        .collect();
    g.started.notified().await;
    g.started.notified().await;
    let third = tokio::time::timeout(Duration::from_millis(100), g.started.notified()).await;
    assert!(
        third.is_err(),
        "third call runs although only 2 may be open"
    );
    assert_eq!(outbound_len(&c), 2);
    for _ in 0..3 {
        g.block.notify_one();
    }
    // Two handlers are already waiting; the third release stays pending for the third call.
    for t in tasks {
        assert_eq!(t.await.unwrap(), Ok(text("released")));
    }
    close_rpc(&c);
}
