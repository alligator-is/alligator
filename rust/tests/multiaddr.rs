//! Multiaddr against vectors/multiaddr.json (SPEC 2) and Happy Eyeballs in `connect_addrs`.
use alligator::*;
use serde_json::Value as J;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;

fn vectors() -> J {
    let s = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../spec/vectors/multiaddr.json"
    ))
    .unwrap();
    serde_json::from_str(&s).unwrap()
}

/// Notation of the vectors: network and address like Go net.JoinHostPort.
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
        // over a relay (12.3), WebSocket (3.1, own field) or QUIC (3.2) is not a TCP target; empty as in Go and TS
        Ok(DialTarget::Relay { .. } | DialTarget::Ws(_) | DialTarget::Quic { .. }) | Err(_) => {
            String::new()
        }
    }
}

#[test]
fn vector_cases() {
    let v = vectors();
    for x in v["valid"].as_array().unwrap() {
        let t = x["text"].as_str().unwrap();
        let b = parse_multiaddr(t).unwrap_or_else(|e| panic!("{t}: {e}"));
        assert_eq!(hex::encode(&b), x["hex"].as_str().unwrap(), "{t}");
        assert_eq!(multiaddr_text(&b).unwrap(), t);
        assert_eq!(dial_text(&b), x["dial"].as_str().unwrap(), "{t}");
        let ws = web_socket_target(&b).ok().map(|w| {
            let net = match w.family {
                Some(4) => "tcp4",
                Some(6) => "tcp6",
                _ => "tcp",
            };
            format!("{net} {}", w.url)
        });
        assert_eq!(ws.as_deref(), x["ws"].as_str(), "{t}");
        assert_eq!(
            Some(check_peer_addr(&b).is_ok()),
            x["peer"].as_bool(),
            "{t}"
        );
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
        net: None,
    }
}

fn ma(addr: &str) -> Vec<u8> {
    let (h, p) = addr.rsplit_once(':').unwrap();
    parse_multiaddr(&format!("/ip4/{h}/tcp/{p}")).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn happy_eyeballs() {
    // Node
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
    // accepts and never answers
    let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let silent_addr = silent.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((s, _)) = silent.accept().await {
            held.push(s);
        }
    });
    // accepts and closes immediately (on Windows a refused connect only fails
    // after about 2 s, which is useless for measuring)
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

    // The first attempt hangs: the second starts after 250 ms and wins.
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

    // Not dialable and closed immediately: the next attempt starts at once.
    let t0 = Instant::now();
    let tcp1 = parse_multiaddr("/tcp/1").unwrap();
    let port = node.rsplit_once(':').unwrap().1;
    let quic = format!("/ip4/127.0.0.1/udp/{port}/quic-v1");
    let relay = format!("{quic}/alg-relay/{}", peer_id_text(server));
    let quic = [quic, relay].map(|s| parse_multiaddr(&s).unwrap());
    connect_addrs_with_delay(
        &[
            tcp1,
            quic[0].clone(),
            quic[1].clone(),
            ma(&refused),
            ma(&node),
        ],
        &client,
        &hello,
        Duration::from_secs(2),
    )
    .await
    .unwrap();
    let d = t0.elapsed();
    assert!(
        d < Duration::from_millis(1500),
        "{d:?}: after an error go on at once (delay here 2 s)"
    );

    // Wrong node, not dialable, empty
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
    for a in quic {
        match connect_addrs(&[a], &client, &hello).await {
            Err(DialError::Multiaddr(e)) => assert_eq!(e.0, "not dialable without QUIC"),
            _ => panic!("not skipped"),
        }
    }
    assert!(matches!(
        connect_addrs(&[], &client, &hello).await,
        Err(DialError::Multiaddr(_))
    ));
}
