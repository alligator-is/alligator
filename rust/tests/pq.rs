//! Profile pq (SPEC 4.1): flows, sizes and vectors from vectors/noise-ik-pq.json.

mod ports;

use alligator::*;
use ports::free_port;
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

const S1: [u8; 32] = [1; 32];
const S2: [u8; 32] = [2; 32];

fn hx(v: &serde_json::Value) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

fn pq_id(seed: &[u8; 32]) -> Identity {
    create_identity(seed, Profile::Pq).unwrap()
}

fn hello(features: u64) -> Hello {
    Hello {
        features,
        manifest_hash: vec![0; HASH_SIZE],
        ..Hello::default()
    }
}

fn opts() -> AcceptOptions {
    AcceptOptions {
        failure_delay: Duration::ZERO,
        ..AcceptOptions::default()
    }
}

struct Server {
    addr: String,
    conns: Arc<AtomicUsize>,
    bytes: Arc<AtomicUsize>,
    accepted: mpsc::UnboundedReceiver<SecureConn>,
}

/// Forwards every connection through a counting proxy to the responder.
async fn start_server(keys: Arc<KeyCache>, profile: Profile) -> Server {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let inner = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let inner_addr = inner.local_addr().unwrap();
    let (tx, accepted) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = inner.accept().await else {
                return;
            };
            let (keys, tx) = (keys.clone(), tx.clone());
            tokio::spawn(async move {
                let cfg = HandshakeConfig {
                    profile,
                    app_key: "test",
                    seed: &S2,
                    remote: None,
                    ephemeral: None,
                    keys: Some(&keys),
                    kem_random: None,
                    net: None,
                };
                if let Ok(c) = accept_hello(stream, &cfg, &opts(), &hello(0), |_| Ok(())).await {
                    tx.send(c).ok();
                }
            });
        }
    });
    let conns = Arc::new(AtomicUsize::new(0));
    let bytes = Arc::new(AtomicUsize::new(0));
    let (c2, b2) = (conns.clone(), bytes.clone());
    let addr = ln.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        loop {
            let Ok((client, _)) = ln.accept().await else {
                return;
            };
            c2.fetch_add(1, Ordering::SeqCst);
            let server = TcpStream::connect(inner_addr).await.unwrap();
            let (cr, cw) = client.into_split();
            let (sr, sw) = server.into_split();
            tokio::spawn(pipe(cr, sw, b2.clone()));
            tokio::spawn(pipe(sr, cw, b2.clone()));
        }
    });
    Server {
        addr,
        conns,
        bytes,
        accepted,
    }
}

async fn pipe<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    mut r: R,
    mut w: W,
    n: Arc<AtomicUsize>,
) {
    let mut buf = vec![0u8; 16384];
    while let Ok(k) = r.read(&mut buf).await {
        if k == 0 || w.write_all(&buf[..k]).await.is_err() {
            break;
        }
        n.fetch_add(k, Ordering::SeqCst);
    }
    w.shutdown().await.ok();
}

fn client_cfg<'a>(remote: &'a PeerId, keys: &'a KeyCache) -> HandshakeConfig<'a> {
    HandshakeConfig {
        profile: Profile::Pq,
        app_key: "test",
        seed: &S1,
        remote: Some(remote),
        ephemeral: None,
        keys: Some(keys),
        kem_random: None,
        net: None,
    }
}

async fn round_trip(c: &mut SecureConn, s: &mut SecureConn) {
    send(c, b"there").await.unwrap();
    assert_eq!(recv(s).await.unwrap(), b"there");
    send(s, b"back").await.unwrap();
    assert_eq!(recv(c).await.unwrap(), b"back");
}

async fn settle(s: &Server, want: usize) {
    for _ in 0..200 {
        if s.bytes.load(Ordering::SeqCst) >= want {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test]
async fn first_contact_and_normal_case_with_sizes() {
    let server = pq_id(&S2);
    for level in [0u64, 1] {
        let keys = create_key_cache(0);
        let mut s = start_server(Arc::new(create_key_cache(0)), Profile::Pq).await;
        let pad = 137 * level as usize;
        let cfg = client_cfg(&server.peer_id, &keys);
        let mut c = connect_hello(s.addr.as_str(), &cfg, &hello(level))
            .await
            .unwrap();
        let mut sc = s.accepted.recv().await.unwrap();
        settle(&s, 9632 + 4 * pad).await;
        assert_eq!(s.conns.load(Ordering::SeqCst), 2);
        assert_eq!(s.bytes.load(Ordering::SeqCst), 9632 + 4 * pad);
        assert!(sc.remote_hello.as_ref().unwrap().static_ek.is_some());
        round_trip(&mut c, &mut sc).await;

        s.conns.store(0, Ordering::SeqCst);
        s.bytes.store(0, Ordering::SeqCst);
        let mut c = connect_hello(s.addr.as_str(), &cfg, &hello(level))
            .await
            .unwrap();
        let mut sc = s.accepted.recv().await.unwrap();
        settle(&s, 4720 + 2 * pad).await;
        assert_eq!(s.conns.load(Ordering::SeqCst), 1);
        assert_eq!(s.bytes.load(Ordering::SeqCst), 4720 + 2 * pad);
        assert!(sc.remote_hello.as_ref().unwrap().static_ek.is_none());
        round_trip(&mut c, &mut sc).await;
    }
}

#[tokio::test]
async fn known_key_and_forgotten_key() {
    let server = pq_id(&S2);
    let keys = create_key_cache(0);
    store_static_key(&keys, &server.peer_id, &server.mlkem.as_ref().unwrap().ek).unwrap();
    let cfg = client_cfg(&server.peer_id, &keys);
    let mut s = start_server(Arc::new(create_key_cache(0)), Profile::Pq).await;
    let mut c = connect_hello(s.addr.as_str(), &cfg, &hello(0))
        .await
        .unwrap();
    let mut sc = s.accepted.recv().await.unwrap();
    settle(&s, 5906).await;
    assert_eq!(s.conns.load(Ordering::SeqCst), 1);
    assert_eq!(s.bytes.load(Ordering::SeqCst), 5906);
    round_trip(&mut c, &mut sc).await;
    // New server without cache: kem-ct-i = null, reconnect with static-ek-i.
    let mut s = start_server(Arc::new(create_key_cache(0)), Profile::Pq).await;
    let r = connect_hello_once(s.addr.as_str(), &cfg, &hello(0), false).await;
    assert_eq!(r.err(), Some(TransportError::StaticKeyWanted));
    let mut c = connect_hello(s.addr.as_str(), &cfg, &hello(0))
        .await
        .unwrap();
    let mut sc = s.accepted.recv().await.unwrap();
    assert_eq!(s.conns.load(Ordering::SeqCst), 2);
    round_trip(&mut c, &mut sc).await;
}

#[tokio::test]
async fn fetch_foreign_keys_and_classic() {
    let server = pq_id(&S2);
    let keys = create_key_cache(0);
    let cfg = client_cfg(&server.peer_id, &keys);
    let s = start_server(Arc::new(create_key_cache(0)), Profile::Pq).await;
    let r = connect_hello_once(s.addr.as_str(), &cfg, &hello(0), false).await;
    assert_eq!(r.err(), Some(TransportError::StaticKeyFetched));
    assert_eq!(
        cached_static_key(&keys, &server.peer_id).unwrap(),
        server.mlkem.as_ref().unwrap().ek
    );
    let other = pq_id(&[3; 32]);
    assert!(
        store_static_key(
            &create_key_cache(0),
            &server.peer_id,
            &other.mlkem.as_ref().unwrap().ek
        )
        .is_err()
    );
    let classic = start_server(Arc::new(create_key_cache(0)), Profile::Classic).await;
    assert!(
        connect_hello(classic.addr.as_str(), &cfg, &hello(0))
            .await
            .is_err()
    );
}

/// A stream whose end is never confirmed. Over QUIC that takes a round trip and more.
struct EndOpen(TcpStream);

impl AsyncRead for EndOpen {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_read(cx, buf)
    }
}

impl AsyncWrite for EndOpen {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.0).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }
    fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Pending
    }
}

/// The second connection does not wait for the end of the one that fetched the key (VA2).
#[tokio::test]
async fn fetch_does_not_wait_for_its_end() {
    let server = pq_id(&S2);
    let keys = create_key_cache(0);
    let cfg = client_cfg(&server.peer_id, &keys);
    let mut s = start_server(Arc::new(create_key_cache(0)), Profile::Pq).await;
    let addr = s.addr.clone();
    let dial = || async {
        let c = TcpStream::connect(&addr).await;
        let c = c.map_err(|_| TransportError::Handshake)?;
        Ok((Box::new(EndOpen(c)) as BoxStream, None))
    };
    let (cfg, hello) = (cfg, hello(0));
    let c = connect_hello_with(dial, &cfg, &hello);
    let c = tokio::time::timeout(Duration::from_secs(5), c).await;
    let mut c = c.expect("waits for the end").unwrap();
    let mut sc = s.accepted.recv().await.unwrap();
    assert_eq!(s.conns.load(Ordering::SeqCst), 2);
    round_trip(&mut c, &mut sc).await;
}

/// A peer ID mistyped in its hash part is named as such, also when a second address is dead.
#[tokio::test]
async fn mistyped_peer_id() {
    let mut typo = pq_id(&S2).peer_id;
    typo.0[40] ^= 1;
    let keys = create_key_cache(0);
    let cfg = client_cfg(&typo, &keys);
    let s = start_server(Arc::new(create_key_cache(0)), Profile::Pq).await;
    let r = connect_hello(s.addr.as_str(), &cfg, &hello(0)).await;
    assert_eq!(r.err(), Some(TransportError::StaticKeyHash));
    assert_eq!(s.conns.load(Ordering::SeqCst), 1); // no second attempt
    assert!(cached_static_key(&keys, &typo).is_none());
    let dead = format!("127.0.0.1:{}", free_port());
    let addrs: Vec<_> = [&s.addr, &dead]
        .iter()
        .map(|a| {
            let port = a.rsplit(':').next().unwrap();
            parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap()
        })
        .collect();
    let r = connect_addrs(&addrs, &cfg, &hello(0)).await;
    assert!(matches!(
        r.err(),
        Some(DialError::Transport(TransportError::StaticKeyHash))
    ));
}

#[test]
fn cache_evicts_oldest() {
    let c = create_key_cache(2);
    let ids: Vec<_> = [3u8, 4, 5].iter().map(|b| pq_id(&[*b; 32])).collect();
    for id in &ids[..2] {
        store_static_key(&c, &id.peer_id, &id.mlkem.as_ref().unwrap().ek).unwrap();
    }
    cached_static_key(&c, &ids[0].peer_id);
    store_static_key(&c, &ids[2].peer_id, &ids[2].mlkem.as_ref().unwrap().ek).unwrap();
    assert!(cached_static_key(&c, &ids[0].peer_id).is_some());
    assert!(cached_static_key(&c, &ids[1].peer_id).is_none());
}

/// Both sides against the vectors: our own side runs over TCP against a peer
/// that only replays the messages from the vector.
#[tokio::test]
async fn vectors() {
    let f: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string("../spec/vectors/noise-ik-pq.json").unwrap())
            .unwrap();
    for v in f["cases"].as_array().unwrap() {
        let name = v["name"].as_str().unwrap();
        let app_key = v["app_key"].as_str().unwrap();
        let outcome = v["outcome"].as_str().unwrap();
        let init_seed: [u8; 32] = hx(&v["init_seed"]).try_into().unwrap();
        let resp_seed: [u8; 32] = hx(&v["resp_seed"]).try_into().unwrap();
        let (ini, res) = (pq_id(&init_seed), pq_id(&resp_seed));
        let m1 = hx(&v["messages"][0]);
        let m2 = hx(&v["messages"][1]);
        let local = Hello {
            features: v["features"].as_str().unwrap().parse().unwrap(),
            manifest_hash: hx(&v["manifest_hash"]),
            ..Hello::default()
        };

        // Initiator against replayed responder
        let keys = create_key_cache(0);
        if v["init_has_resp_key"].as_bool().unwrap() {
            store_static_key(&keys, &res.peer_id, &res.mlkem.as_ref().unwrap().ek).unwrap();
            if v["init_resp_knows_key"].as_bool().unwrap() {
                mark_key_known(&keys, &res.peer_id, true);
            }
        }
        let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = ln.local_addr().unwrap().to_string();
        let m2c = m2.clone();
        let fake = tokio::spawn(async move {
            let (mut s, _) = ln.accept().await.unwrap();
            let m = read_frame(&mut s).await.unwrap();
            write_frame(&mut s, &m2c).await.unwrap();
            m
        });
        let (ie, ik) = (hx(&v["init_ephemeral"]), hx(&v["init_kem_random"]));
        let cfg = HandshakeConfig {
            profile: Profile::Pq,
            app_key,
            seed: &init_seed,
            remote: Some(&res.peer_id),
            ephemeral: Some(&ie),
            keys: Some(&keys),
            kem_random: Some(&ik),
            net: None,
        };
        let r = connect_hello_once(addr.as_str(), &cfg, &local, false).await;
        assert_eq!(fake.await.unwrap(), m1, "{name}: message 1");
        match outcome {
            "ok" => {
                let c = r.unwrap();
                assert_eq!(
                    hex::encode(c.transport.k1.as_slice()),
                    v["k1_pq"].as_str().unwrap(),
                    "{name}"
                );
                assert_eq!(
                    hex::encode(c.transport.k2.as_slice()),
                    v["k2_pq"].as_str().unwrap(),
                    "{name}"
                );
            }
            "static_key_fetched" => {
                assert_eq!(r.err(), Some(TransportError::StaticKeyFetched), "{name}");
                assert!(cached_static_key(&keys, &res.peer_id).is_some());
            }
            _ => assert_eq!(r.err(), Some(TransportError::StaticKeyWanted), "{name}"),
        }

        // Responder against replayed initiator
        let rkeys = create_key_cache(0);
        if v["resp_has_init_key"].as_bool().unwrap() {
            store_static_key(&rkeys, &ini.peer_id, &ini.mlkem.as_ref().unwrap().ek).unwrap();
        }
        let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = ln.local_addr().unwrap();
        let m1c = m1.clone();
        let fake = tokio::spawn(async move {
            let mut s = TcpStream::connect(addr).await.unwrap();
            write_frame(&mut s, &m1c).await.unwrap();
            read_frame(&mut s).await.unwrap()
        });
        let (stream, _) = ln.accept().await.unwrap();
        let (re, rk) = (hx(&v["resp_ephemeral"]), hx(&v["resp_kem_random"]));
        let cfg = HandshakeConfig {
            profile: Profile::Pq,
            app_key,
            seed: &resp_seed,
            remote: None,
            ephemeral: Some(&re),
            keys: Some(&rkeys),
            kem_random: Some(&rk),
            net: None,
        };
        let own = Hello {
            features: 0,
            ..local.clone()
        };
        let r = accept_hello(stream, &cfg, &opts(), &own, |_| Ok(())).await;
        assert_eq!(fake.await.unwrap(), m2, "{name}: message 2");
        if outcome == "ok" {
            let c = r.unwrap();
            assert_eq!(
                hex::encode(c.transport.k1.as_slice()),
                v["k1_pq"].as_str().unwrap(),
                "{name}"
            );
            assert_eq!(
                hex::encode(c.transport.k2.as_slice()),
                v["k2_pq"].as_str().unwrap(),
                "{name}"
            );
        } else {
            assert!(r.is_err(), "{name}");
        }
    }
}
