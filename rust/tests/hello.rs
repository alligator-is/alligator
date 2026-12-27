use alligator::*;
use serde_json::Value as J;
use std::time::Duration;
use tokio::net::TcpListener;

const S1: [u8; 32] = [1; 32];
const S2: [u8; 32] = [2; 32];

fn load() -> J {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec/vectors/hello.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn hx(v: &J) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

#[test]
fn hello_vectors() {
    let f = load();
    for x in f["valid"].as_array().unwrap() {
        let name = x["name"].as_str().unwrap();
        let initiator = x["initiator"].as_bool().unwrap();
        let hj = &x["hello"];
        let h = Hello {
            features: hj["features"].as_str().unwrap().parse().unwrap(),
            peer_id: initiator.then(|| parse_peer_id(&hx(&hj["peer_id"])).unwrap()),
            manifest_hash: hx(&hj["manifest_hash"]),
            token_refs: hj["token_refs"]
                .as_array()
                .unwrap()
                .iter()
                .map(hx)
                .collect(),
            ..Hello::default()
        };
        let b = encode_hello(&h, initiator).unwrap();
        assert_eq!(hex::encode(&b), x["hex"].as_str().unwrap(), "{name}");
        assert_eq!(b.len() as u64, x["size"].as_u64().unwrap(), "{name}");
        assert_eq!(
            decode_hello(&b, initiator, Profile::Classic).unwrap(),
            h,
            "{name}"
        );
    }
    for x in f["invalid"].as_array().unwrap() {
        let initiator = x["initiator"].as_bool().unwrap();
        assert!(
            decode_hello(&hx(&x["hex"]), initiator, Profile::Classic).is_err(),
            "accepted: {}",
            x["reason"]
        );
    }
}

fn server_id() -> PeerId {
    create_identity(&S2, Profile::Classic).unwrap().peer_id
}

fn cfg<'a>(seed: &'a [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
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

fn opts() -> AcceptOptions {
    AcceptOptions {
        timeout: Duration::from_secs(10),
        failure_delay: Duration::ZERO,
    }
}

fn hello(features: u64, refs: usize) -> Hello {
    Hello {
        features,
        peer_id: None,
        manifest_hash: vec![0; HASH_SIZE],
        token_refs: vec![vec![0; HASH_SIZE]; refs],
        ..Hello::default()
    }
}

/// Server with `accept_hello`; `reject` makes `check` reject.
async fn serve(
    local: Hello,
    reject: bool,
) -> (
    String,
    tokio::task::JoinHandle<Result<SecureConn, TransportError>>,
) {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let h = tokio::spawn(async move {
        let (stream, _) = ln.accept().await.unwrap();
        accept_hello(stream, &cfg(&S2, None), &opts(), &local, |_| {
            if reject { Err(()) } else { Ok(()) }
        })
        .await
    });
    (addr, h)
}

#[tokio::test]
async fn exchange_levels_and_send_lock() {
    let sid = server_id();
    for (cl, sl, want) in [(0, 0, 0), (1, 0, 1), (0, 1, 1), (1, 1, 1)] {
        let (addr, h) = serve(hello(sl, 0), false).await;
        let mut c = connect_hello(&addr, &cfg(&S1, Some(&sid)), &hello(cl, 1))
            .await
            .unwrap();
        let mut s = h.await.unwrap().unwrap();
        assert_eq!((c.level, s.level), (want, want));
        let rh = s.remote_hello.as_ref().unwrap();
        assert_eq!(
            rh.peer_id.as_ref().unwrap(),
            &create_identity(&S1, Profile::Classic).unwrap().peer_id
        );
        assert_eq!(rh.token_refs.len(), 1);
        assert!(may_initiate(&c));
        assert!(
            !may_initiate(&s),
            "responder locked before the first message"
        );
        send(&mut c, &[0x80]).await.unwrap();
        recv(&mut s).await.unwrap();
        assert!(may_initiate(&s));
    }
}

/// The levels 2 and 3 are not defined: whoever requests one makes the handshake fail (SPEC 4).
#[tokio::test]
async fn unknown_levels_fail() {
    let sid = server_id();
    for (cl, sl) in [(2, 0), (0, 2), (2, 2), (3, 0), (0, 3)] {
        let (addr, _h) = serve(hello(sl, 0), false).await;
        let r = connect_hello(&addr, &cfg(&S1, Some(&sid)), &hello(cl, 0)).await;
        assert!(r.is_err(), "level {cl}/{sl}");
    }
}

#[tokio::test]
async fn peer_id_does_not_match_rs() {
    let sid = server_id();
    let (addr, h) = serve(hello(0, 0), false).await;
    let mut other = hello(0, 0);
    other.peer_id = Some(create_identity(&[9; 32], Profile::Classic).unwrap().peer_id);
    let hello_i = encode_hello(&other, true).unwrap();
    let r = connect(&addr, &cfg(&S1, Some(&sid)), &hello_i).await;
    assert!(matches!(r, Err(TransportError::Handshake)));
    assert!(matches!(h.await.unwrap(), Err(TransportError::Handshake)));
}

#[tokio::test]
async fn check_rejects() {
    let sid = server_id();
    let (addr, h) = serve(hello(0, 0), true).await;
    let r = connect_hello(&addr, &cfg(&S1, Some(&sid)), &hello(0, 0)).await;
    assert!(matches!(r, Err(TransportError::Handshake)));
    assert!(h.await.unwrap().is_err());
}

#[tokio::test]
async fn responder_reports_too_low_level() {
    let sid = server_id();
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        let (stream, _) = ln.accept().await.unwrap();
        let _c = accept(stream, &cfg(&S2, None), &opts(), |_, _| {
            encode_hello(&hello(0, 0), false).map_err(|_| ())
        })
        .await;
        tokio::time::sleep(Duration::from_millis(100)).await;
    });
    let r = connect_hello(&addr, &cfg(&S1, Some(&sid)), &hello(1, 0)).await;
    assert!(matches!(r, Err(TransportError::Connection)));
}
