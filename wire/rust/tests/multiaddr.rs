//! Multiaddr gegen vectors/multiaddr.json (SPEC 2) und Happy Eyeballs in `connect_addrs`.
use alligator_wire::*;
use serde_json::Value as J;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;

fn vectors() -> J {
    let s = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../vectors/multiaddr.json"
    ))
    .unwrap();
    serde_json::from_str(&s).unwrap()
}

/// Schreibweise der Vektoren: Netz und Adresse wie Go net.JoinHostPort.
fn dial_text(b: &[u8]) -> String {
    match dial_target(b) {
        Ok(DialTarget::Local { path }) => format!("unix {path}"),
        Ok(DialTarget::Tcp { host, port, family }) => {
            let net = match family {
                Some(4) => "tcp4",
                Some(6) => "tcp6",
                _ => "tcp",
            };
            if host.contains(':') {
                format!("{net} [{host}]:{port}")
            } else {
                format!("{net} {host}:{port}")
            }
        }
        Err(_) => String::new(),
    }
}

#[test]
fn vektoren() {
    let v = vectors();
    for x in v["valid"].as_array().unwrap() {
        let t = x["text"].as_str().unwrap();
        let b = parse_multiaddr(t).unwrap_or_else(|e| panic!("{t}: {e}"));
        assert_eq!(hex::encode(&b), x["hex"].as_str().unwrap(), "{t}");
        assert_eq!(multiaddr_text(&b).unwrap(), t);
        assert_eq!(dial_text(&b), x["dial"].as_str().unwrap(), "{t}");
    }
    for x in v["aliases"].as_array().unwrap() {
        let t = x["text"].as_str().unwrap();
        let b = parse_multiaddr(t).unwrap_or_else(|e| panic!("{t}: {e}"));
        assert_eq!(
            multiaddr_text(&b).unwrap(),
            x["canonical"].as_str().unwrap(),
            "{t}"
        );
    }
    for x in v["invalid_texts"].as_array().unwrap() {
        let t = x["text"].as_str().unwrap();
        assert!(parse_multiaddr(t).is_err(), "{t:?}: {}", x["reason"]);
    }
    for x in v["invalid_bytes"].as_array().unwrap() {
        let b = hex::decode(x["hex"].as_str().unwrap()).unwrap();
        assert!(multiaddr_text(&b).is_err(), "{}: {}", x["hex"], x["reason"]);
    }
}

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];
static S9: [u8; 32] = [9; 32];

fn hs(seed: &'static [u8; 32], remote: Option<&'static PeerId>) -> HandshakeConfig<'static> {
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

fn ma(addr: &str) -> Vec<u8> {
    let (h, p) = addr.rsplit_once(':').unwrap();
    parse_multiaddr(&format!("/ip4/{h}/tcp/{p}")).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn happy_eyeballs() {
    // Knoten
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let node = ln.local_addr().unwrap().to_string();
    let service = create_service(vec![]).unwrap();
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
    tokio::spawn(serve_listener(ln, service.clone(), cfg));
    // nimmt an und antwortet nie
    let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let silent_addr = silent.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((s, _)) = silent.accept().await {
            held.push(s);
        }
    });
    // nimmt an und schließt sofort (unter Windows scheitert ein abgelehnter Aufbau erst
    // nach etwa 2 s, das taugt nicht zum Messen)
    let closer = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let refused = closer.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        while let Ok((s, _)) = closer.accept().await {
            drop(s);
        }
    });

    let server: &'static PeerId = Box::leak(Box::new(
        create_identity(&S2, Profile::Classic).unwrap().peer_id,
    ));
    let client = hs(&S1, Some(server));
    let hello = Hello {
        manifest_hash: service.manifest_hash.clone(),
        ..Hello::default()
    };

    // Der erste Versuch hängt: der zweite beginnt nach 250 ms und gewinnt.
    let t0 = Instant::now();
    let sc = connect_addrs(&[ma(&silent_addr), ma(&node)], &client, &hello)
        .await
        .unwrap();
    let d = t0.elapsed();
    assert!(
        d >= HAPPY_EYEBALLS_DELAY && d < Duration::from_secs(5),
        "{d:?}"
    );
    assert_eq!(sc.remote_peer_id.as_ref(), Some(server));

    // Nicht wählbar und sofort geschlossen: der nächste Versuch beginnt sofort.
    let t0 = Instant::now();
    let tcp1 = parse_multiaddr("/tcp/1").unwrap();
    connect_addrs_with_delay(
        &[tcp1, ma(&refused), ma(&node)],
        &client,
        &hello,
        Duration::from_secs(2),
    )
    .await
    .unwrap();
    let d = t0.elapsed();
    assert!(
        d < Duration::from_millis(1500),
        "{d:?}: nach einem Fehler sofort weiter (Versatz hier 2 s)"
    );

    // Falscher Knoten, nicht wählbar, leer
    let other: &'static PeerId = Box::leak(Box::new(
        create_identity(&S9, Profile::Classic).unwrap().peer_id,
    ));
    assert!(
        connect_addrs(&[ma(&node)], &hs(&S1, Some(other)), &hello)
            .await
            .is_err()
    );
    let only_ip = parse_multiaddr("/ip4/1.2.3.4").unwrap();
    assert!(matches!(
        connect_addrs(&[only_ip], &client, &hello).await,
        Err(DialError::Multiaddr(_))
    ));
    assert!(matches!(
        connect_addrs(&[], &client, &hello).await,
        Err(DialError::Multiaddr(_))
    ));
}
