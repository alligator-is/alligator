//! NOTIFY (kind 4) und falsch adressierte Aufrufe (SPEC 6.2, 6.5).

use alligator_wire::*;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{Notify as Signal, mpsc};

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

/// event (kind 4) und seen (kind 0) melden ihr Argument; slow (kind 4) wartet auf
/// `release` oder den Abbruch; crash (kind 4) stürzt ab.
fn notify_service(p: Arc<Probe>) -> Arc<Service> {
    let m = |name: &str, id: u64, handler: Handler| ServiceMethod {
        name: name.into(),
        id,
        handler,
        describe: None,
    };
    let (p1, p2, p3) = (p.clone(), p.clone(), p);
    create_service(vec![
        m(
            "event",
            30,
            notify_handler(move |c: Call| {
                let _ = p1.seen.send(c.args[0].clone());
                async { Ok(text("wird verworfen")) }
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
                    // Wird das Future beim Abbruch verworfen, meldet der Wächter das.
                    struct Ende(mpsc::UnboundedSender<&'static str>, bool);
                    impl Drop for Ende {
                        fn drop(&mut self) {
                            let _ = self.0.send(if self.1 { "frei" } else { "abgebrochen" });
                        }
                    }
                    let mut ende = Ende(p.ended.clone(), false);
                    p.release.notified().await;
                    ende.1 = true;
                    Ok(Value::Null)
                }
            }),
        ),
        m(
            "crash",
            33,
            notify_handler(|_c: Call| async { panic!("x") }),
        ),
    ])
    .unwrap()
}

async fn start(svc: Arc<Service>, max_inbound: usize) -> String {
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
    };
    let hello = Hello {
        manifest_hash,
        ..Hello::default()
    };
    connect_hello(addr, &cfg, &hello).await.unwrap()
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
        .expect("nichts angekommen")
        .unwrap()
}

async fn nothing(rx: &mut mpsc::UnboundedReceiver<Value>) {
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(rx.try_recv().is_err(), "Handler aufgerufen");
}

#[tokio::test]
async fn notify_ohne_antwort() {
    let (p, mut seen, mut ended) = probe();
    let svc = notify_service(p);
    let addr = start(svc.clone(), 64).await;
    let sc = dial_sc(&addr, svc.manifest_hash.clone()).await;
    let c = serve_rpc(sc, Some(svc), RpcConfig::default());

    // NOTIFY [0, 8, ["hi"]] kostet 7 Byte (IDs unter 24 kosten 1 Byte).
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

    // Ein abgestürzter Handler stört die Verbindung nicht.
    notify(&c, 33, vec![]).await.unwrap();
    notify(&c, 30, vec![text("danach")]).await.unwrap();
    assert_eq!(next(&mut seen).await, text("danach"));

    // CALL an kind 4 → 400, der Handler läuft nicht.
    assert_eq!(
        invoke(&c, 30, vec![text("x")]).await.unwrap_err().code,
        CODE_BAD_REQUEST
    );
    nothing(&mut seen).await;
    assert_eq!(outbound_len(&c), 0);

    // Verbindungsende bricht laufende Handler ab.
    notify(&c, 32, vec![]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    close_rpc(&c);
    assert_eq!(next(&mut ended).await, "abgebrochen");
}

#[tokio::test]
async fn notify_frames_direkt() {
    let (p, mut seen, mut ended) = probe();
    let svc = notify_service(p.clone());
    let addr = start(svc, 1).await;
    let mut sc = dial_sc(&addr, vec![0; HASH_SIZE]).await;
    let notify_frame = |method, args| Frame::Notify { method, args };

    // Falsch adressiert: an kind 0, an eine unbekannte und an eine Protokoll-Methode →
    // still verworfen; danach antwortet die Verbindung normal.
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

    // Grenze (max_inbound 1): Ein laufender NOTIFY-Handler belegt den Platz; ein
    // zweiter NOTIFY wird verworfen, ein CALL bekommt 429.
    send(
        &mut sc,
        &encode_frames(&[notify_frame(32, vec![])]).unwrap(),
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let fs = vec![
        notify_frame(30, vec![text("zu viel")]),
        Frame::Call {
            id: 3,
            method: 31,
            args: vec![text("zu viel")],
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
    assert_eq!(next(&mut ended).await, "frei");
    tokio::time::sleep(Duration::from_millis(20)).await;
    send(
        &mut sc,
        &encode_frames(&[notify_frame(30, vec![text("wieder frei")])]).unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(next(&mut seen).await, text("wieder frei"));
}
