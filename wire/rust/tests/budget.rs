//! Byte-Budget (SPEC 6.5): Über dem Budget liest die Verbindung nicht weiter; Abholen
//! gibt frei.

use alligator_wire::*;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::net::TcpListener;

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];

fn hs<'a>(seed: &'a [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
    }
}

#[tokio::test]
async fn ueber_dem_budget_wird_nicht_weitergelesen() {
    let svc = create_service(vec![
        ServiceMethod {
            name: "who".into(),
            id: 8,
            describe: None,
            handler: handler(|_c: Call| async { Ok(Value::Text("b".into())) }),
        },
        ServiceMethod {
            name: "big".into(),
            id: 9,
            describe: None,
            handler: stream_handler(
                KIND_OUTPUT,
                |_c: Call, _input: Input, output: Output| async move {
                    for i in 0..12u8 {
                        output_send(&output, Value::Bytes(vec![i; 20_000])).await?;
                    }
                    Ok(Value::Int(12))
                },
            ),
        },
    ])
    .unwrap();
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let cfg = NodeConfig {
        handshake: hs(&S2, None),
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
    let id = create_identity(&S2, Profile::Classic).unwrap().peer_id;
    let sc = connect_hello(addr.as_str(), &hs(&S1, Some(&id)), &Hello::default())
        .await
        .unwrap();
    const BUDGET: usize = 50_000;
    let c = serve_rpc(
        sc,
        None,
        RpcConfig {
            max_buffered_bytes: BUDGET,
            ..RpcConfig::default()
        },
    );

    let s = source(&c, "big", vec![]).await.unwrap();
    for i in 0.. {
        if buffered_bytes(&c) > BUDGET {
            break;
        }
        assert!(i < 600, "Budget nicht erreicht");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    // Die Leseschleife steht: Ein weiterer Aufruf bekommt seine Antwort nicht.
    let answered = Arc::new(AtomicBool::new(false));
    let (c2, a2) = (c.clone(), answered.clone());
    let who = tokio::spawn(async move {
        let r = call(&c2, "who", vec![]).await;
        a2.store(true, Ordering::SeqCst);
        r
    });
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(
        !answered.load(Ordering::SeqCst),
        "Antwort trotz vollem Budget gelesen"
    );
    assert!(
        buffered_bytes(&c) <= BUDGET + MAX_PLAINTEXT,
        "mehr als eine Nachricht über dem Budget"
    );
    let mut n = 0u8;
    while let Some(v) = stream_recv(&s).await.unwrap() {
        match v {
            Value::Bytes(b) => assert_eq!(b[0], n),
            _ => panic!("Bytes erwartet"),
        }
        n += 1;
    }
    assert_eq!(n, 12);
    assert_eq!(stream_result(&s).await.unwrap(), Value::Int(12));
    assert_eq!(who.await.unwrap().unwrap(), Value::Text("b".into()));
    assert_eq!(buffered_bytes(&c), 0);
    close_rpc(&c);
}
