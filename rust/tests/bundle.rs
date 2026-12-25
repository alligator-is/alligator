use alligator::*;
use serde_json::Value as J;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::mpsc;

fn load() -> J {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec/vectors/padding.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn done_msg(k: usize) -> Vec<u8> {
    encode_frames(&[Frame::Done {
        id: 1,
        result: Some(Value::Bytes(vec![0; k])),
    }])
    .unwrap()
}

#[test]
fn padding_vectors() {
    let v = load();
    for p in v["padme"].as_array().unwrap() {
        let n = p["n"].as_u64().unwrap() as usize;
        assert_eq!(
            padme(n),
            p["padme"].as_u64().unwrap() as usize,
            "Padmé({n})"
        );
        assert_eq!(
            pad_target(n),
            p["target"].as_u64().unwrap() as usize,
            "target({n})"
        );
    }
    for p in v["padded"].as_array().unwrap() {
        let name = p["name"].as_str().unwrap();
        let msg = done_msg(p["done_bytes"].as_u64().unwrap() as usize);
        assert_eq!(msg.len() as u64, p["length"].as_u64().unwrap(), "{name}");
        let out = pad_message(msg.clone(), p["level"].as_u64().unwrap() as u8);
        assert_eq!(out.len() as u64, p["size"].as_u64().unwrap(), "{name}");
        assert_eq!(
            hex::encode(&out[msg.len()..]),
            p["padding"].as_str().unwrap(),
            "{name}"
        );
        let fs = decode_frames(&out).unwrap();
        assert!(matches!(fs[0], Frame::Done { .. }));
        for f in &fs[1..] {
            assert!(
                matches!(f, Frame::Pad(b) if b.iter().all(|x| *x == 0)),
                "{name}"
            );
        }
    }
}

#[test]
fn pad_frames_for_every_length() {
    for d in 3..=MAX_PLAINTEXT {
        assert_eq!(pad_frames(d).len(), d, "{d}");
    }
    let call = encode_frames(&[Frame::Call {
        id: 1,
        method: 8,
        args: vec![Value::Text("hi".into())],
    }])
    .unwrap();
    assert_eq!(pad_message(call, 1).len(), 64, "echo");
}

#[test]
fn bundling() {
    let got = bundle(&[vec![1; 40000], vec![2; 25519], vec![3], vec![3]]);
    assert_eq!(
        got.iter().map(Vec::len).collect::<Vec<_>>(),
        vec![MAX_PLAINTEXT, 2]
    );
    assert!(bundle(&[]).is_empty());
}

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];

fn service() -> Arc<Service> {
    create_service(vec![ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
    }])
    .unwrap()
}

async fn pair(level: u64) -> (SecureConn, mpsc::UnboundedReceiver<RpcConn>) {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let (tx, rx) = mpsc::unbounded_channel();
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
        // The caller keeps at most 64 calls open (SPEC 6.5); the usual limit suffices.
        rpc: Arc::new(RpcConfig::default),
        on_conn: Some(Arc::new(move |c| {
            let _ = tx.send(c);
        })),
    };
    let svc = service();
    tokio::spawn(serve_listener(ln, svc.clone(), cfg));
    let sid = create_identity(&S2, Profile::Classic).unwrap().peer_id;
    let hc = HandshakeConfig {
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
        features: with_metadata_level(0, level as u8),
        manifest_hash: svc.manifest_hash.clone(),
        ..Hello::default()
    };
    (connect_hello(&addr, &hc, &hello).await.unwrap(), rx)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn hundred_calls_few_messages() {
    let (sc, mut conns) = pair(0).await;
    let c = serve_rpc(sc, Some(service()), RpcConfig::default());
    invoke(&c, 8, vec![Value::Text("before".into())])
        .await
        .unwrap();
    let s = conns.recv().await.unwrap();
    let (cm0, cf0) = sent_stats(&c);
    let (sm0, sf0) = sent_stats(&s);
    let tasks: Vec<_> = (0..100u64)
        .map(|i| {
            let c = c.clone();
            tokio::spawn(async move { (i, invoke(&c, 8, vec![Value::Int(i as i128)]).await) })
        })
        .collect();
    for t in tasks {
        let (i, r) = t.await.unwrap();
        assert_eq!(r, Ok(Value::Int(i as i128)));
    }
    let (cm1, cf1) = sent_stats(&c);
    let (sm1, sf1) = sent_stats(&s);
    assert_eq!((cf1 - cf0, sf1 - sf0), (100, 100));
    println!(
        "Client: 100 CALL in {} messages; server: 100 DONE in {} messages",
        cm1 - cm0,
        sm1 - sm0
    );
    assert!(
        cm1 - cm0 <= 50 && sm1 - sm0 <= 50,
        "too little bundling: {} and {}",
        cm1 - cm0,
        sm1 - sm0
    );
    close_rpc(&c);
}

#[tokio::test]
async fn padding_on_the_wire() {
    let (mut sc, _conns) = pair(1).await;
    for k in [0usize, 100, 5000, 63480] {
        let call = Frame::Call {
            id: 1,
            method: 8,
            args: vec![Value::Bytes(vec![0; k])],
        };
        send(&mut sc, &encode_frames(&[call]).unwrap())
            .await
            .unwrap();
        let m = recv(&mut sc).await.unwrap();
        let done = encode_frames(&decode_frames(&m).unwrap()[..1]).unwrap();
        let z = pad_target(done.len());
        assert_eq!(
            m.len(),
            if z - done.len() >= 3 { z } else { done.len() },
            "{k} bytes"
        );
    }
}
