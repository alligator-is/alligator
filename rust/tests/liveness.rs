//! Liveness in three levels (SPEC 4, PLANUNG LB1–LB6): keepalive, `$ping` while calls are
//! open, maximum duration of handlers and blocked sends (`ERROR 504`).

#[macro_use]
mod over;

use alligator::*;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

over_quic![
    ping_answers_null,
    living_peer_with_quiet_call_stays_connected,
    idle_connection_sends_nothing,
    handler_too_long_ends_with_504,
    timeout_s_from_describe_wins,
    reader_without_credits_ends_with_504_only_with_timeout_s,
];

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];

fn int(n: i128) -> Value {
    Value::Int(n)
}

fn timeout_s(n: i128) -> Option<Value> {
    Some(Value::Map(vec![(Value::Text("timeoutS".into()), int(n))]))
}

/// Reports when a handler ends: "done" normally, "aborted" if its future is dropped.
struct Guard(mpsc::UnboundedSender<&'static str>, bool);
impl Drop for Guard {
    fn drop(&mut self) {
        let _ = self.0.send(if self.1 { "done" } else { "aborted" });
    }
}

/// hang (kind 0) never ends; short (kind 0, timeoutS 1) never ends; flood (kind 2,
/// timeoutS 1) and pausable (kind 2) send 40 items; slow (kind 0) answers after 600 ms.
fn service(ended: mpsc::UnboundedSender<&'static str>) -> Arc<Service> {
    let m = |name: &str, id: u64, describe: Option<Value>, handler: Handler| ServiceMethod {
        name: name.into(),
        id,
        handler,
        describe,
    };
    let (e1, e2) = (ended.clone(), ended);
    let items = |_c: Call, _i: Input, o: Output| async move {
        for n in 0..40 {
            output_send(&o, int(n)).await?;
        }
        Ok(Value::Null)
    };
    create_service(vec![
        m(
            "hang",
            30,
            None,
            handler(move |_c: Call| {
                let g = Guard(e1.clone(), false);
                async move {
                    let _g = g;
                    std::future::pending::<()>().await;
                    Ok(Value::Null)
                }
            }),
        ),
        m(
            "short",
            31,
            timeout_s(1),
            handler(move |_c: Call| {
                let g = Guard(e2.clone(), false);
                async move {
                    let _g = g;
                    std::future::pending::<()>().await;
                    Ok(Value::Null)
                }
            }),
        ),
        m(
            "flood",
            32,
            timeout_s(1),
            stream_handler(KIND_OUTPUT, items),
        ),
        m("pausable", 33, None, stream_handler(KIND_OUTPUT, items)),
        m(
            "slow",
            34,
            None,
            handler(|_c: Call| async {
                tokio::time::sleep(Duration::from_millis(600)).await;
                Ok(Value::Text("ok".into()))
            }),
        ),
    ])
    .unwrap()
}

/// Node with a short default maximum duration for handlers.
async fn start(svc: Arc<Service>, handler_timeout: Duration) -> String {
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
            handler_timeout: Some(handler_timeout),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    over::serve(svc, cfg).await
}

/// TCP proxy that can freeze: then it swallows everything in both directions without
/// closing, like a computer that has crashed.
async fn proxy(to: String) -> (String, Arc<AtomicBool>) {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let frozen = Arc::new(AtomicBool::new(false));
    let f = frozen.clone();
    tokio::spawn(async move {
        while let Ok((a, _)) = ln.accept().await {
            let b = TcpStream::connect(&to).await.unwrap();
            let (ar, aw) = a.into_split();
            let (br, bw) = b.into_split();
            for (mut r, mut w) in [(ar, bw), (br, aw)] {
                let f = f.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 65_536];
                    while let Ok(n) = r.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        if !f.load(Ordering::SeqCst) && w.write_all(&buf[..n]).await.is_err() {
                            break;
                        }
                    }
                    // keep the write half open while frozen: no FIN, no reset
                    std::future::pending::<()>().await;
                });
            }
        }
    });
    (addr, frozen)
}

async fn dial(addr: &str, svc: &Service, cfg: RpcConfig) -> RpcConn {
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
    let sc = over::connect(addr, &hs, &hello).await.unwrap();
    serve_rpc(sc, None, cfg)
}

fn fast_ping() -> RpcConfig {
    RpcConfig {
        ping_after: Some(Duration::from_millis(100)),
        ping_timeout: Duration::from_millis(200),
        ..RpcConfig::default()
    }
}

async fn ended(rx: &mut mpsc::UnboundedReceiver<&'static str>) -> &'static str {
    tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .expect("handler did not end")
        .unwrap()
}

#[tokio::test]
async fn ping_answers_null() {
    let (tx, _rx) = mpsc::unbounded_channel();
    let svc = service(tx);
    let addr = start(svc.clone(), Duration::from_secs(60)).await;
    let c = dial(&addr, &svc, RpcConfig::default()).await;
    assert_eq!(invoke(&c, METHOD_PING, vec![]).await.unwrap(), Value::Null);
    // with arguments: 400 like every protocol method without arguments
    assert_eq!(
        invoke(&c, METHOD_PING, vec![int(1)])
            .await
            .unwrap_err()
            .code,
        CODE_BAD_REQUEST
    );
}

#[tokio::test]
async fn lost_peer_ends_open_calls_with_502() {
    let (tx, _rx) = mpsc::unbounded_channel();
    let svc = service(tx);
    let node = start(svc.clone(), Duration::from_secs(60)).await;
    let (addr, frozen) = proxy(node).await;
    let c = dial(&addr, &svc, fast_ping()).await;
    let c2 = c.clone();
    let call = tokio::spawn(async move { invoke_name(&c2, "hang", vec![]).await });
    tokio::time::sleep(Duration::from_millis(50)).await;
    frozen.store(true, Ordering::SeqCst);
    let t0 = Instant::now();
    let err = tokio::time::timeout(Duration::from_secs(3), call)
        .await
        .expect("call still open")
        .unwrap()
        .unwrap_err();
    assert_eq!(err.code, CODE_CONNECTION_LOST);
    assert!(rpc_closed(&c));
    assert!(t0.elapsed() < Duration::from_secs(2), "{:?}", t0.elapsed());
}

#[tokio::test]
async fn living_peer_with_quiet_call_stays_connected() {
    let (tx, _rx) = mpsc::unbounded_channel();
    let svc = service(tx);
    let addr = start(svc.clone(), Duration::from_secs(60)).await;
    let c = dial(&addr, &svc, fast_ping()).await;
    let before = sent_stats(&c).0;
    // 600 ms without a byte from the other side: pings go out and are answered
    assert_eq!(
        invoke_name(&c, "slow", vec![]).await.unwrap(),
        Value::Text("ok".into())
    );
    assert!(!rpc_closed(&c));
    assert!(sent_stats(&c).0 >= before + 3, "no ping sent"); // manifest, call, ping
}

#[tokio::test]
async fn idle_connection_sends_nothing() {
    let (tx, _rx) = mpsc::unbounded_channel();
    let svc = service(tx);
    let addr = start(svc.clone(), Duration::from_secs(60)).await;
    let c = dial(&addr, &svc, fast_ping()).await;
    let before = sent_stats(&c);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(sent_stats(&c), before);
    assert!(!rpc_closed(&c));
}

#[tokio::test]
async fn handler_too_long_ends_with_504() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let svc = service(tx);
    let addr = start(svc.clone(), Duration::from_millis(200)).await;
    let c = dial(&addr, &svc, RpcConfig::default()).await;
    let t0 = Instant::now();
    let err = invoke_name(&c, "hang", vec![]).await.unwrap_err();
    assert_eq!(err.code, CODE_TIMEOUT);
    assert!(t0.elapsed() < Duration::from_secs(2));
    assert_eq!(ended(&mut rx).await, "aborted");
    // the connection stays and the slot is free again
    assert_eq!(invoke(&c, METHOD_PING, vec![]).await.unwrap(), Value::Null);
}

#[tokio::test]
async fn timeout_s_from_describe_wins() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let svc = service(tx);
    // default 60 s; `short` has timeoutS 1
    let addr = start(svc.clone(), Duration::from_secs(60)).await;
    let c = dial(&addr, &svc, RpcConfig::default()).await;
    let t0 = Instant::now();
    let err = invoke_name(&c, "short", vec![]).await.unwrap_err();
    assert_eq!(err.code, CODE_TIMEOUT);
    let d = t0.elapsed();
    assert!(
        d >= Duration::from_millis(900) && d < Duration::from_secs(3),
        "{d:?}"
    );
    assert_eq!(ended(&mut rx).await, "aborted");
}

#[tokio::test]
async fn reader_without_credits_ends_with_504_only_with_timeout_s() {
    let (tx, _rx) = mpsc::unbounded_channel();
    let svc = service(tx);
    // short default: it must not end streams (a reader may pause, PLANUNG LB4)
    let addr = start(svc.clone(), Duration::from_millis(100)).await;
    let c = dial(&addr, &svc, RpcConfig::default()).await;

    // pausable: 1.5 s without reading, then everything arrives
    let s = open_stream_name(&c, "pausable", vec![]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let mut n = 0;
    while stream_recv(&s).await.unwrap().is_some() {
        n += 1;
    }
    assert_eq!(n, 40);
    assert_eq!(stream_result(&s).await.unwrap(), Value::Null);

    // flood (timeoutS 1): the reader takes nothing, the callee waits for credits → 504
    let s = open_stream_name(&c, "flood", vec![]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(1600)).await;
    let mut got = 0;
    let err = loop {
        match stream_recv(&s).await {
            Ok(Some(_)) => got += 1,
            Ok(None) => break stream_result(&s).await.unwrap_err(),
            Err(e) => break e,
        }
    };
    assert_eq!(err.code, CODE_TIMEOUT);
    assert!(got <= STREAM_WINDOW as usize, "{got}");
}

#[tokio::test]
async fn tcp_keepalive_is_on() {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap();
    let s = TcpStream::connect(addr).await.unwrap();
    tune_tcp(&s);
    assert!(socket2::SockRef::from(&s).keepalive().unwrap());
    #[cfg(not(windows))]
    assert_eq!(
        socket2::SockRef::from(&s).tcp_keepalive_time().unwrap(),
        KEEPALIVE_IDLE
    );
}
