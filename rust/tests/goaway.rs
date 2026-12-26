//! Clean close with `$goaway` and ERROR 421 (PLANUNG VM11–VM13, step 4f.1).

#[macro_use]
mod over;

use alligator::*;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Notify as Signal, mpsc};

over_quic![
    received_goaway_running_calls_finish,
    idle_and_graceful_close_send_goaway,
    close_balancer_waits_for_running_call,
];

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

struct Probe {
    seen: mpsc::UnboundedSender<Value>,
    arrived: Signal,
    release: Signal,
}

/// seen (31) reports its argument, wait (32) runs until `release`.
fn goaway_service(p: Arc<Probe>) -> Arc<Service> {
    let m = |name: &str, id: u64, handler: Handler| ServiceMethod {
        name: name.into(),
        id,
        handler,
        describe: None,
    };
    let (p1, p2) = (p.clone(), p);
    create_service(vec![
        m(
            "seen",
            31,
            handler(move |c: Call| {
                let _ = p1.seen.send(c.args[0].clone());
                async { Ok(Value::Null) }
            }),
        ),
        m(
            "wait",
            32,
            handler(move |_c: Call| {
                let p = p2.clone();
                async move {
                    p.arrived.notify_one();
                    p.release.notified().await;
                    Ok(text("done"))
                }
            }),
        ),
    ])
    .unwrap()
}

struct Server {
    addr: String,
    conns: mpsc::UnboundedReceiver<RpcConn>,
}

async fn start(svc: Arc<Service>, idle_timeout: Option<Duration>) -> Server {
    let (tx, conns) = mpsc::unbounded_channel();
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
            idle_timeout,
            ..RpcConfig::default()
        }),
        on_conn: Some(Arc::new(move |c| {
            let _ = tx.send(c);
        })),
    };
    let addr = over::serve(svc, cfg).await;
    Server { addr, conns }
}

fn server_id() -> PeerId {
    create_identity(&S2, Profile::Classic).unwrap().peer_id
}

async fn dial_sc(addr: &str, manifest_hash: Vec<u8>) -> SecureConn {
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
    over::connect(addr, &cfg, &hello).await.unwrap()
}

fn probe() -> (Arc<Probe>, mpsc::UnboundedReceiver<Value>) {
    let (seen, rx) = mpsc::unbounded_channel();
    (
        Arc::new(Probe {
            seen,
            arrived: Signal::new(),
            release: Signal::new(),
        }),
        rx,
    )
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

async fn wait_until(what: &str, cond: impl Fn() -> bool) {
    for _ in 0..1000 {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("{what}");
}

async fn done(what: &str, c: &RpcConn) {
    tokio::time::timeout(Duration::from_secs(5), rpc_done(c))
        .await
        .unwrap_or_else(|_| panic!("{what}"));
}

async fn recv_one(sc: &mut SecureConn) -> Frame {
    let m = tokio::time::timeout(Duration::from_secs(3), recv(sc))
        .await
        .unwrap()
        .unwrap();
    let mut fs = decode_frames(&m).unwrap();
    assert_eq!(fs.len(), 1, "frames {fs:?}");
    fs.remove(0)
}

#[tokio::test]
async fn crossing_call_gets_421() {
    let (p, mut seen) = probe();
    let svc = goaway_service(p);
    let mut srv = start(svc.clone(), None).await;
    let mut sc = dial_sc(&srv.addr, svc.manifest_hash.clone()).await;
    let call = |id, a: &str| Frame::Call {
        id,
        method: 31,
        args: vec![text(a)],
    };
    send(&mut sc, &encode_frames(&[call(1, "a")]).unwrap())
        .await
        .unwrap();
    assert_eq!(
        recv_one(&mut sc).await,
        Frame::Done {
            id: 1,
            result: Some(Value::Null)
        }
    );
    next(&mut seen).await;
    let s = next(&mut srv.conns).await;
    send_goaway(&s, GOAWAY_END);
    assert_eq!(
        recv_one(&mut sc).await,
        Frame::Notify {
            method: METHOD_GOAWAY,
            args: vec![Value::Int(GOAWAY_END as i128)]
        }
    );
    // the other side has not seen the $goaway yet: its CALL crosses it
    send(&mut sc, &encode_frames(&[call(3, "b")]).unwrap())
        .await
        .unwrap();
    assert_eq!(
        recv_one(&mut sc).await,
        Frame::Error {
            id: 3,
            code: CODE_GOING_AWAY,
            message: None
        }
    );
    nothing(&mut seen).await;
}

#[tokio::test]
async fn received_goaway_running_calls_finish() {
    let (p, mut seen) = probe();
    let svc = goaway_service(p.clone());
    let mut srv = start(svc.clone(), None).await;
    let sc = dial_sc(&srv.addr, svc.manifest_hash.clone()).await;
    let c = serve_rpc(sc, Some(svc.clone()), RpcConfig::default());
    let c2 = c.clone();
    let running = tokio::spawn(async move { invoke(&c2, 32, vec![]).await });
    let s = next(&mut srv.conns).await;
    wait_until("call arrived", || open_calls(&s) == 1).await;
    goaway_rpc(&s, GOAWAY_IDLE, DEFAULT_DRAIN_GRACE, None);
    wait_until("$goaway arrived", || {
        goaway_received(&c) == Some(GOAWAY_IDLE)
    })
    .await;
    let late = invoke(&c, 31, vec![text("late")]).await;
    assert_eq!(late.unwrap_err().code, CODE_GOING_AWAY);
    assert!(!rpc_closed(&c), "closed with a running call");
    p.release.notify_one();
    assert_eq!(running.await.unwrap().unwrap(), text("done"));
    done("client not closed", &c).await;
    done("server not closed", &s).await;
    nothing(&mut seen).await;
}

#[tokio::test]
async fn idle_and_graceful_close_send_goaway() {
    let (p, mut seen) = probe();
    let svc = goaway_service(p);
    let mut srv = start(svc.clone(), Some(Duration::from_millis(150))).await;
    let sc = dial_sc(&srv.addr, svc.manifest_hash.clone()).await;
    let c = serve_rpc(
        sc,
        Some(svc.clone()),
        RpcConfig {
            idle_timeout: None,
            ..RpcConfig::default()
        },
    );
    invoke(&c, 31, vec![Value::Int(1)]).await.unwrap();
    next(&mut seen).await;
    done("not closed after idle", &c).await;
    assert_eq!(goaway_received(&c), Some(GOAWAY_IDLE));
    next(&mut srv.conns).await;

    let sc = dial_sc(&srv.addr, svc.manifest_hash.clone()).await;
    let d = serve_rpc(sc, Some(svc.clone()), RpcConfig::default());
    invoke(&d, 31, vec![Value::Int(2)]).await.unwrap();
    next(&mut seen).await;
    let s = next(&mut srv.conns).await;
    close_rpc_gracefully(&d, Duration::from_secs(2)).await;
    done("server side not closed", &s).await;
    assert_eq!(goaway_received(&s), Some(GOAWAY_END));

    // a call that comes too late did not run: 421, it may go elsewhere (DX18); 502 only without
    // $goaway
    let sc = dial_sc(&srv.addr, svc.manifest_hash.clone()).await;
    let lost = serve_rpc(sc, Some(svc.clone()), RpcConfig::default());
    close_rpc(&lost);
    for (x, want) in [
        (&c, CODE_GOING_AWAY),
        (&d, CODE_GOING_AWAY),
        (&lost, CODE_CONNECTION_LOST),
    ] {
        let late = vec![Value::Text("late".into())];
        assert_eq!(invoke(x, 31, late).await.unwrap_err().code, want);
    }
    nothing(&mut seen).await;
}

#[tokio::test]
async fn close_balancer_waits_for_running_call() {
    let (p, _seen) = probe();
    let svc = goaway_service(p.clone());
    let mut srv = start(svc.clone(), None).await;
    let addr = srv.addr.clone();
    let own: Arc<std::sync::Mutex<Option<RpcConn>>> = Arc::default();
    let own2 = own.clone();
    let dial: DialFn = Arc::new(move |_peer| {
        let (addr, own) = (addr.clone(), own2.clone());
        Box::pin(async move {
            let sc = dial_sc(&addr, Hello::default().manifest_hash).await;
            let c = serve_rpc(sc, None, RpcConfig::default());
            *own.lock().unwrap() = Some(c.clone());
            Ok(c)
        })
    });
    let b = Arc::new(create_balancer(BalancerOptions {
        providers: vec![server_id()],
        only: true,
        no_watch: true,
        dial: Some(dial),
        ..Default::default()
    }));
    let b2 = b.clone();
    let running = tokio::spawn(async move {
        balanced_call(&b2, "wait", vec![], &BalanceOptions::default()).await
    });
    let s = next(&mut srv.conns).await;
    // the handler itself: an open call may still be $manifest
    p.arrived.notified().await;
    let own = own.lock().unwrap().clone().unwrap();
    let b3 = b.clone();
    let closing = tokio::spawn(async move { close_balancer(&b3).await });
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!rpc_closed(&own), "closed with a running call");
    p.release.notify_one();
    assert_eq!(running.await.unwrap().unwrap(), text("done"));
    tokio::time::timeout(Duration::from_secs(5), closing)
        .await
        .expect("close_balancer does not return")
        .unwrap();
    assert!(rpc_closed(&own), "own connection still open");
    done("server side not closed", &s).await;
    assert_eq!(goaway_received(&s), Some(GOAWAY_END));
}
