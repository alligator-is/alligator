//! Finding addresses (step 4f.3, PLANUNG VM3–VM5, VM22): classes of the race, sources in the
//! node (mDNS, $lookup, pkarr), the filter of foreign addresses, and local connections outside
//! the rule of 5.2 (finding of 4c.8).

use alligator::run::{
    MdnsTest, RunOptions, RunningNode, close_node, node_call, node_connect, node_conns, node_dial,
    run_node,
};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use serde_json::{Value as J, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

static ROOT: [u8; 32] = [7; 32];
static SEED3: [u8; 32] = [3; 32];

fn peer_of(seed: u8) -> PeerId {
    create_identity(&[seed; 32], Profile::Classic)
        .unwrap()
        .peer_id
}

fn ma(s: &str) -> Vec<u8> {
    parse_multiaddr(s).unwrap()
}

fn texts(addrs: &[Vec<u8>]) -> Vec<String> {
    addrs.iter().map(|a| multiaddr_text(a).unwrap()).collect()
}

fn token(holder: u8, rights: &[&str]) -> TokenBundle {
    let h: String = peer_of(holder)
        .0
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let code: String = rights.iter().map(|r| format!("right(\"{r}\"); ")).collect();
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder()
        .code(format!("holder(hex:{h}); {code}").as_str())
        .unwrap()
        .build(&key)
        .unwrap();
    TokenBundle {
        token: b.to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
    }
}

struct Node {
    n: RunningNode,
    dir: PathBuf,
}

impl Drop for Node {
    fn drop(&mut self) {
        close_node(&self.n);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// A node with seed byte `own`; `json` overrides keys of the default node.json (`null`
/// removes one), `rights` (may be empty) go into an own token in held/.
async fn node(name: &str, own: u8, json: J, rights: &[&str], opts: RunOptions) -> Node {
    let dir =
        std::env::temp_dir().join(format!("alligator-discover-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    if !rights.is_empty() {
        save_held(&held_dir(&dir.join("node.json")), &token(own, rights)).unwrap();
    }
    std::fs::write(
        dir.join("node.seed"),
        format!("{}\n", format!("{own:02x}").repeat(32)),
    )
    .unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    let mut cfg = json!({"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false,
        "roots": [root_id_text(&root)], "limits": {"datalogTimeMs": 1000}});
    for (k, v) in json.as_object().unwrap() {
        if v.is_null() {
            cfg.as_object_mut().unwrap().remove(k);
        } else {
            cfg[k] = v.clone();
        }
    }
    std::fs::write(dir.join("node.json"), cfg.to_string()).unwrap();
    let echo = ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
    };
    let n = run_node(
        &dir.join("node.json"),
        RunOptions {
            methods: vec![echo],
            ..opts
        },
    )
    .await
    .unwrap();
    Node { n, dir }
}

fn port(n: &RunningNode) -> u16 {
    n.addresses[0].rsplit(':').next().unwrap().parse().unwrap()
}

fn addr_of(n: &RunningNode) -> Vec<u8> {
    ma(&format!("/ip4/127.0.0.1/tcp/{}", port(n)))
}

/// A free TCP port on 127.0.0.1 (for `listen` and `announce` with the same port).
async fn free_port() -> u16 {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    l.local_addr().unwrap().port()
}

/// A node whose own record has its loopback address (`announce`).
async fn announced(name: &str, own: u8, mut json: J, rights: &[&str], opts: RunOptions) -> Node {
    let at = format!("/ip4/127.0.0.1/tcp/{}", free_port().await);
    json["listen"] = json!([at]);
    json["announce"] = json!([at]);
    node(name, own, json, rights, opts).await
}

/// UDP socket that counts the mDNS questions it gets and never answers.
async fn quiet_mdns() -> (std::net::SocketAddr, Arc<AtomicUsize>) {
    let s = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let at = s.local_addr().unwrap();
    let count = Arc::new(AtomicUsize::new(0));
    let c = count.clone();
    tokio::spawn(async move {
        let mut buf = [0u8; 9000];
        while s.recv_from(&mut buf).await.is_ok() {
            c.fetch_add(1, Ordering::SeqCst);
        }
    });
    (at, count)
}

fn mdns_test(to: Option<std::net::SocketAddr>, timeout_ms: Option<u64>) -> Option<MdnsTest> {
    Some(MdnsTest {
        bind: None,
        to,
        timeout_ms,
    })
}

fn drain(q: &mut DialQueue) -> Vec<Vec<u8>> {
    std::iter::from_fn(|| queue_take(q)).collect()
}

fn relay_of(base: &str, s: u8) -> Vec<u8> {
    ma(&format!("{base}/alg-relay/{}", peer_id_text(&peer_of(s))))
}

fn no_address(r: Result<RpcConn, ConnectError>) {
    match r {
        Err(ConnectError::NoAddress) => {}
        Err(e) => panic!("expected NoAddress, got {e:?}"),
        Ok(_) => panic!("expected NoAddress, got a connection"),
    }
}

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

#[test]
fn classes_hints_in_order_lan_before_public_relays_last() {
    let mut q = create_dial_queue(None);
    let relay = relay_of("/ip4/198.51.100.9/tcp/4100", 20);
    queue_add(
        &mut q,
        &[
            ma("/ip4/203.0.113.5/tcp/1"),
            relay.clone(),
            ma("/ip4/192.168.1.5/tcp/2"),
        ],
        false,
    );
    queue_add(
        &mut q,
        &[ma("/ip4/203.0.113.9/tcp/9"), ma("/ip4/10.0.0.9/tcp/9")],
        true,
    );
    queue_add(&mut q, &[ma("/ip4/192.168.1.5/tcp/2")], false); // duplicate
    assert_eq!(
        texts(&drain(&mut q)),
        vec![
            "/ip4/203.0.113.9/tcp/9".to_string(),
            "/ip4/10.0.0.9/tcp/9".into(),
            "/ip4/192.168.1.5/tcp/2".into(),
            "/ip4/203.0.113.5/tcp/1".into(),
            multiaddr_text(&relay).unwrap(),
        ]
    );
}

#[test]
fn ipv6_first_then_in_turn() {
    let mut q = create_dial_queue(None);
    let list: Vec<Vec<u8>> = [
        "/ip4/203.0.113.1/tcp/1",
        "/ip4/203.0.113.2/tcp/1",
        "/ip6/2001:db8::1/tcp/1",
        "/ip6/2001:db8::2/tcp/1",
        "/ip4/203.0.113.3/tcp/1",
    ]
    .iter()
    .map(|s| ma(s))
    .collect();
    queue_add(&mut q, &list, false);
    assert_eq!(
        texts(&drain(&mut q)),
        [
            "/ip6/2001:db8::1/tcp/1",
            "/ip4/203.0.113.1/tcp/1",
            "/ip6/2001:db8::2/tcp/1",
            "/ip4/203.0.113.2/tcp/1",
            "/ip4/203.0.113.3/tcp/1",
        ]
    );
}

#[test]
fn open_relay_before_other_relays() {
    let open = peer_of(21);
    let mut q = create_dial_queue(Some(Arc::new(move |r: &PeerId| *r == open)));
    let other = relay_of("/ip4/198.51.100.1/tcp/1", 22);
    let mine = relay_of("/ip4/198.51.100.2/tcp/1", 21);
    queue_add(&mut q, &[other.clone(), mine.clone()], false);
    assert_eq!(texts(&drain(&mut q)), texts(&[mine, other]));
}

#[tokio::test]
async fn race_with_supply_late_source_joins_relay_waits() {
    let started: Arc<Mutex<Vec<String>>> = Arc::default();
    let late = ma("/ip4/203.0.113.7/tcp/7");
    let relay = relay_of("/ip4/198.51.100.1/tcp/1", 22);
    let late2 = late.clone();
    let source: AddrSource = Box::new(move |_, _| {
        let late = late2.clone();
        Box::pin(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            vec![late]
        })
    });
    let s2 = started.clone();
    let attempt = |a: Vec<u8>| {
        s2.lock().unwrap().push(multiaddr_text(&a).unwrap());
        let won = a == late;
        async move {
            let ms = if won { 50 } else { 2000 };
            tokio::time::sleep(Duration::from_millis(ms)).await;
            if won {
                Ok("fake")
            } else {
                Err(DialError::Transport(TransportError::Handshake))
            }
        }
    };
    let o = FindOptions {
        hints: vec![ma("/ip4/203.0.113.1/tcp/1"), relay],
        sources: vec![source],
        attempt,
        open_relay: None,
        delay: Some(Duration::from_millis(50)),
        relay_delay: None,
        relay_hold: Duration::ZERO,
        on_start: None,
        late: None,
        more: None,
        quic: None,
        proxy: None,
    };
    assert_eq!(race_found(&peer_of(9), o).await.unwrap(), "fake");
    assert_eq!(
        *started.lock().unwrap(),
        ["/ip4/203.0.113.1/tcp/1", "/ip4/203.0.113.7/tcp/7"],
        "the relay did not start before the late direct one won"
    );
    // nothing found: NoAddress at once
    let o = FindOptions {
        hints: vec![],
        sources: vec![Box::new(|_: &PeerId, _: MoreAddrs| {
            Box::pin(async { vec![] }) as SourceFuture
        })],
        attempt: |_: Vec<u8>| async { Ok("fake") },
        open_relay: None,
        delay: None,
        relay_delay: None,
        relay_hold: Duration::ZERO,
        on_start: None,
        late: None,
        more: None,
        quic: None,
        proxy: None,
    };
    assert!(matches!(
        race_found(&peer_of(9), o).await,
        Err(ConnectError::NoAddress)
    ));
}

/// The LAN before the relay: an answer of mDNS that comes a little later still wins. It comes after
/// 40 ms; in the LAN an attempt takes 20 ms.
#[tokio::test]
async fn an_answer_from_the_lan_comes_before_the_relay() {
    let lan = ma("/ip4/192.168.1.7/tcp/7");
    let relay = relay_of("/ip4/198.51.100.1/tcp/1", 22);
    let race = async |relay_takes: u64, hold: u64, answer: bool| {
        let started: Arc<Mutex<Vec<Vec<u8>>>> = Arc::default();
        let (s2, l1, l2) = (started.clone(), lan.clone(), lan.clone());
        let source: AddrSource = Box::new(move |_: &PeerId, _: MoreAddrs| {
            let lan = l1.clone();
            Box::pin(async move {
                if !answer {
                    std::future::pending::<()>().await;
                }
                tokio::time::sleep(Duration::from_millis(40)).await;
                vec![lan]
            }) as SourceFuture
        });
        let o = FindOptions {
            hints: vec![relay.clone()],
            sources: vec![source],
            attempt: move |a: Vec<u8>| {
                let direct = a == l2;
                s2.lock().unwrap().push(a);
                async move {
                    let ms = if direct { 20 } else { relay_takes };
                    tokio::time::sleep(Duration::from_millis(ms)).await;
                    Ok::<_, DialError>(if direct { "direct" } else { "via relay" })
                }
            },
            open_relay: None,
            delay: Some(Duration::from_secs(10)),
            relay_delay: None,
            relay_hold: Duration::from_millis(hold),
            on_start: None,
            late: None,
            more: None,
            quic: None,
            proxy: None,
        };
        let won = race_found(&peer_of(9), o).await.unwrap();
        (won, texts(&started.lock().unwrap()))
    };
    // the relay waits for the answer, then for the direct attempt
    assert_eq!(
        race(1, 5_000, true).await,
        ("direct", texts(std::slice::from_ref(&lan)))
    );
    // it does not wait: then the direct one starts beside it at once, not after `delay`
    let both = texts(&[relay.clone(), lan.clone()]);
    assert_eq!(race(5_000, 0, true).await, ("direct", both));
    // no answer: the relay starts once the time is over
    assert_eq!(race(1, 50, false).await.0, "via relay");
}

/// A record with quic-v1 counts, but such an address is no attempt and holds up no relay.
#[tokio::test]
async fn quic_addresses_are_skipped() {
    let id = create_identity(&[9; 32], Profile::Classic).unwrap();
    let quic = [
        ma("/ip4/203.0.113.1/udp/1/quic-v1"),
        relay_of("/ip4/198.51.100.1/udp/1/quic-v1", 21),
    ];
    let race = async |addrs: &[Vec<u8>]| {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        let rec = create_address_record(&id, addrs, 3600, now.as_millis() as u64, false).unwrap();
        let found = parse_address_record(&rec).unwrap().addrs;
        assert_eq!(found, addrs);
        let started: Arc<Mutex<Vec<String>>> = Arc::default();
        let list = started.clone();
        let o = FindOptions {
            hints: vec![],
            sources: vec![Box::new(move |_: &PeerId, _: MoreAddrs| {
                let found = found.clone();
                Box::pin(async move { found }) as SourceFuture
            })],
            attempt: move |a: Vec<u8>| {
                list.lock().unwrap().push(multiaddr_text(&a).unwrap());
                async { Ok("fake") }
            },
            open_relay: None,
            delay: Some(Duration::from_secs(10)),
            relay_delay: Some(Duration::from_secs(10)),
            relay_hold: Duration::ZERO,
            on_start: None,
            late: None,
            more: None,
            quic: None,
            proxy: None,
        };
        let r = race_found(&id.peer_id, o).await;
        let started = started.lock().unwrap().clone();
        (r, started)
    };
    let tcp = ma("/ip4/203.0.113.1/tcp/1");
    for want in [tcp, relay_of("/ip4/198.51.100.1/tcp/1", 22)] {
        let t0 = std::time::Instant::now();
        let (r, started) = race(&[quic[0].clone(), quic[1].clone(), want.clone()]).await;
        assert_eq!(r.unwrap(), "fake");
        assert_eq!(started, texts(&[want]));
        let d = t0.elapsed();
        assert!(d < Duration::from_secs(5), "waited {d:?} for nothing");
    }
    let (r, started) = race(&quic).await;
    match r {
        Err(ConnectError::Dial(e)) => {
            assert_eq!(
                e.to_string(),
                "invalid multiaddr: not dialable without QUIC"
            );
        }
        _ => panic!("not skipped"),
    }
    assert!(started.is_empty(), "{started:?}");
}

/// The DHT gives the record before the peer moved first; the later one joins the race (KU10).
#[tokio::test]
async fn a_later_dht_record_joins_the_race() {
    let id = || create_identity(&[9; 32], Profile::Classic).unwrap();
    let now = 1_800_000_000_000;
    let (old, moved) = (ma("/ip4/203.0.113.1/tcp/1"), ma("/ip4/203.0.113.2/tcp/1"));
    let record = |a: &[u8], at| create_address_record(&id(), &[a.to_vec()], 3600, at, false);
    let records = Arc::new([
        record(&old, now - 1000).unwrap(),
        record(&moved, now).unwrap(),
    ]);
    for refused in [false, true] {
        let records = records.clone();
        let dht: DhtAsk = Arc::new(move |_, found| {
            let records = records.clone();
            Box::pin(async move {
                found(&records[0]);
                tokio::time::sleep(Duration::from_millis(100)).await;
                found(&records[1]);
                std::future::pending::<()>().await; // goes on until the race is over
            })
        });
        let sources = addr_sources(SourceDeps {
            book: create_lookup(id(), create_address_book(0), vec![], 0),
            now: Arc::new(move || now),
            foreign: Arc::new(|a| a.to_vec()),
            mdns: None,
            pkarr: None,
            mainline: None,
            lookup: vec![],
            dht: Some(dht),
        });
        let started: Arc<Mutex<Vec<String>>> = Arc::default();
        let (s2, m2) = (started.clone(), moved.clone());
        let o = FindOptions {
            hints: vec![],
            sources,
            attempt: move |a: Vec<u8>| {
                s2.lock().unwrap().push(multiaddr_text(&a).unwrap());
                let won = a == m2;
                async move {
                    if won {
                        return Ok("fake");
                    }
                    // nobody is there any more; or somebody who refuses, then nothing runs until
                    // the later record
                    if !refused {
                        std::future::pending::<()>().await;
                    }
                    Err(DialError::Transport(TransportError::Unreachable))
                }
            },
            open_relay: None,
            delay: Some(Duration::from_millis(20)),
            relay_delay: None,
            relay_hold: Duration::ZERO,
            on_start: None,
            late: None,
            more: None,
            quic: None,
            proxy: None,
        };
        assert_eq!(race_found(&id().peer_id, o).await.unwrap(), "fake");
        assert_eq!(
            *started.lock().unwrap(),
            texts(&[old.clone(), moved.clone()])
        );
    }
}

#[tokio::test]
async fn direct_attempt_after_relay_winner_is_taken_late() {
    // VM6a: the direct one needs 400 ms, the relay starts 100 ms after it and wins at once
    let direct = ma("/ip4/203.0.113.1/tcp/1");
    let relay = relay_of("/ip4/198.51.100.1/tcp/1", 22);
    let got: Arc<Mutex<Vec<&'static str>>> = Arc::default();
    let d2 = direct.clone();
    let attempt = move |a: Vec<u8>| {
        let is_direct = a == d2;
        async move {
            if is_direct {
                tokio::time::sleep(Duration::from_millis(400)).await;
                Ok("late")
            } else {
                Ok("via relay")
            }
        }
    };
    let g2 = got.clone();
    let o = FindOptions {
        hints: vec![direct, relay],
        sources: vec![],
        attempt,
        open_relay: None,
        delay: Some(Duration::from_millis(50)),
        relay_delay: Some(Duration::from_millis(100)),
        relay_hold: Duration::ZERO,
        on_start: None,
        late: Some(Arc::new(move |x| g2.lock().unwrap().push(x))),
        more: None,
        quic: None,
        proxy: None,
    };
    assert_eq!(race_found(&peer_of(9), o).await.unwrap(), "via relay");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        *got.lock().unwrap(),
        ["late"],
        "the direct one still came and was handed over"
    );
}

#[tokio::test]
async fn without_mdns_neither_answer_nor_ask() {
    let (to, count) = quiet_mdns().await;
    let opts = RunOptions {
        mdns_test: mdns_test(Some(to), Some(200)),
        ..Default::default()
    };
    let a = node("nomdns", 3, json!({"mdns": null}), &["echo"], opts).await;
    assert!(!a.n.discovery.contains(&"mdns".to_string()));
    assert_eq!(a.n.mdns_port, None);
    let r = node_connect(&a.n, &peer_of(9), &ConnectOptions::default()).await;
    no_address(r);
    assert_eq!(count.load(Ordering::SeqCst), 0, "no question");
}

#[tokio::test]
async fn ask_is_quiet_for_ten_minutes_after_no_answer() {
    let (to, count) = quiet_mdns().await;
    let clock = Arc::new(AtomicU64::new(1_800_000_000_000));
    let c2 = clock.clone();
    let opts = RunOptions {
        mdns_test: mdns_test(Some(to), Some(200)),
        now: Some(Arc::new(move || c2.load(Ordering::SeqCst))),
        ..Default::default()
    };
    let a = node("ask", 3, json!({"mdns": {"ask": true}}), &["echo"], opts).await;
    let connect = async |p: u8| {
        let r = node_connect(&a.n, &peer_of(p), &ConnectOptions::default()).await;
        no_address(r);
        count.load(Ordering::SeqCst)
    };
    assert_eq!(connect(9).await, 1);
    // past the waiting time after the failed setup (VM8)
    clock.fetch_add(2_000, Ordering::SeqCst);
    assert_eq!(connect(9).await, 1, "quiet");
    assert_eq!(connect(10).await, 2, "another peer is asked");
    clock.fetch_add(10 * 60_000 + 1, Ordering::SeqCst);
    assert_eq!(connect(9).await, 3, "asked again after 10 min");
}

#[tokio::test]
async fn peer_found_only_via_mdns() {
    let opts = RunOptions {
        mdns_test: Some(MdnsTest {
            bind: Some("127.0.0.1:0".parse().unwrap()),
            ..Default::default()
        }),
        ..Default::default()
    };
    let b = node("mdns-b", 2, json!({"mdns": true}), &["echo"], opts).await;
    let at = std::net::SocketAddr::from(([127, 0, 0, 1], b.n.mdns_port.unwrap()));
    let opts = RunOptions {
        mdns_test: mdns_test(Some(at), None),
        ..Default::default()
    };
    let a = node("mdns-a", 3, json!({"mdns": true}), &["echo"], opts).await;
    let r = node_call(
        &a.n,
        &b.n.peer_id,
        "echo",
        vec![text("lan")],
        &ConnectOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(r, text("lan"));
}

#[tokio::test]
async fn mdns_names_the_first_tcp_port() {
    let opts = RunOptions {
        mdns_test: Some(MdnsTest {
            bind: Some("127.0.0.1:0".parse().unwrap()),
            ..Default::default()
        }),
        ..Default::default()
    };
    let listen = ["/ip4/127.0.0.1/tcp/0", "/ip4/127.0.0.1/tcp/0"];
    let extra = json!({"mdns": {"answer": true}, "listen": listen});
    let b = node("mdns-two", 2, extra, &[], opts).await;
    assert_eq!(b.n.addresses.len(), 2);
    assert_ne!(b.n.addresses[0], b.n.addresses[1]);
    let found = find_mdns(MdnsFindOptions {
        k_net: net_key("test"),
        peer: b.n.peer_id.clone(),
        to: Some(([127, 0, 0, 1], b.n.mdns_port.unwrap()).into()),
        timeout: Duration::from_secs(3),
        now_ms: None,
        found: None,
    })
    .await
    .unwrap();
    let port = b.n.addresses[0].rsplit(':').next().unwrap();
    assert_eq!(texts(&found), [format!("/ip4/127.0.0.1/tcp/{port}")]);
}

#[tokio::test]
async fn peer_found_only_via_lookup_loopback_only_with_dial_loopback() {
    let b = announced("lk-b", 2, json!({}), &["echo"], RunOptions::default()).await;
    let c = node("lk-c", 4, json!({}), &["echo"], RunOptions::default()).await;
    let loopback = RunOptions {
        dial_loopback: true,
        ..Default::default()
    };
    let a = node("lk-a", 3, json!({}), &["echo", "$lookup"], loopback).await;
    let plain = node(
        "lk-p",
        5,
        json!({}),
        &["echo", "$lookup"],
        RunOptions::default(),
    )
    .await;
    node_dial(&c.n, &b.n.peer_id, &[addr_of(&b.n)])
        .await
        .unwrap(); // C knows B
    node_dial(&a.n, &c.n.peer_id, &[addr_of(&c.n)])
        .await
        .unwrap();
    node_dial(&plain.n, &c.n.peer_id, &[addr_of(&c.n)])
        .await
        .unwrap();
    // without dial_loopback the record comes, but its loopback address is not dialed (SPEC 2)
    let r = node_connect(&plain.n, &b.n.peer_id, &ConnectOptions::default()).await;
    no_address(r);
    assert!(node_conns(&plain.n, &b.n.peer_id).is_empty());
    let r = node_call(
        &a.n,
        &b.n.peer_id,
        "echo",
        vec![text("via lookup")],
        &ConnectOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(r, text("via lookup"));
}

#[tokio::test]
async fn connect_false_searches_nothing_only_the_hints() {
    // "connect": false: the manager searches nothing, only the application's hints (VM19)
    let b = announced("off-b", 2, json!({}), &["echo"], RunOptions::default()).await;
    let c = node("off-c", 4, json!({}), &["echo"], RunOptions::default()).await;
    let loopback = RunOptions {
        dial_loopback: true,
        ..Default::default()
    };
    let off = node(
        "off-o",
        6,
        json!({"connect": false}),
        &["echo", "$lookup"],
        loopback,
    )
    .await;
    node_dial(&c.n, &b.n.peer_id, &[addr_of(&b.n)])
        .await
        .unwrap(); // C knows B
    node_dial(&off.n, &c.n.peer_id, &[addr_of(&c.n)])
        .await
        .unwrap();
    let r = node_connect(&off.n, &b.n.peer_id, &ConnectOptions::default()).await;
    no_address(r);
    let hint = ConnectOptions {
        addrs: vec![addr_of(&b.n)],
        timeout: None,
    };
    let r = node_call(&off.n, &b.n.peer_id, "echo", vec![text("hint")], &hint)
        .await
        .unwrap();
    assert_eq!(r, text("hint"));
}

/// Small pkarr relay on loopback: stores what comes with PUT, gives it with GET.
async fn pkarr_relay() -> String {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let store: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::default();
    tokio::spawn(async move {
        while let Ok((mut c, _)) = l.accept().await {
            let store = store.clone();
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let (method, key, body) = loop {
                    let Ok(n) = c.read(&mut buf).await else {
                        return;
                    };
                    raw.extend_from_slice(&buf[..n]);
                    let Some(e) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
                        if n == 0 {
                            return;
                        }
                        continue;
                    };
                    let head = String::from_utf8_lossy(&raw[..e]).to_string();
                    let len: usize = head
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse().unwrap())
                        })
                        .unwrap_or(0);
                    if raw.len() >= e + 4 + len {
                        let mut parts = head.split(' ');
                        let m = parts.next().unwrap().to_string();
                        let k = parts
                            .next()
                            .unwrap()
                            .rsplit('/')
                            .next()
                            .unwrap()
                            .to_string();
                        break (m, k, raw[e + 4..e + 4 + len].to_vec());
                    }
                    if n == 0 {
                        return;
                    }
                };
                let (status, out) = if method == "GET" {
                    match store.lock().unwrap().get(&key) {
                        Some(p) => (200, p.clone()),
                        None => (404, vec![]),
                    }
                } else {
                    store.lock().unwrap().insert(key, body);
                    (204, vec![])
                };
                let head = format!(
                    "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    out.len()
                );
                let _ = c.write_all(head.as_bytes()).await;
                let _ = c.write_all(&out).await;
            });
        }
    });
    format!("http://127.0.0.1:{port}")
}

#[tokio::test]
async fn peer_found_only_via_pkarr() {
    let url = pkarr_relay().await;
    let b = announced(
        "pk-b",
        2,
        json!({"pkarr": [url]}),
        &["echo"],
        RunOptions::default(),
    )
    .await;
    let loopback = || RunOptions {
        dial_loopback: true,
        ..Default::default()
    };
    let a = node("pk-a", 3, json!({"pkarr": [url]}), &["echo"], loopback()).await;
    let r = node_call(
        &a.n,
        &b.n.peer_id,
        "echo",
        vec![text("pkarr")],
        &ConnectOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(r, text("pkarr"));
    // with connect.pkarr false it is not asked
    let off_json = json!({"pkarr": [url], "connect": {"pkarr": false}});
    let off = node("pk-off", 5, off_json, &["echo"], loopback()).await;
    let r = node_connect(&off.n, &b.n.peer_id, &ConnectOptions::default()).await;
    no_address(r);
    // a relay behind the proxy of the node (3.1): the entry goes there and comes from there
    let far = json!({"pkarr": ["http://pkarr.example"], "proxy": url});
    let options = RunOptions::default();
    let c = announced("pk-c", 7, far.clone(), &["echo"], options).await;
    let d = node("pk-d", 8, far, &["echo"], loopback()).await;
    let args = vec![text("proxy")];
    let r = node_call(&d.n, &c.n.peer_id, "echo", args, &Default::default()).await;
    assert_eq!(r.unwrap(), text("proxy"));
}

/// TCP proxy in front of a node that connects only after `delay`.
async fn slow_proxy(n: &RunningNode, delay: Duration) -> Vec<u8> {
    let ln = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let p = ln.local_addr().unwrap().port();
    let to = n.addresses[0].clone();
    tokio::spawn(async move {
        while let Ok((mut c, _)) = ln.accept().await {
            let to = to.clone();
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                if let Ok(mut up) = tokio::net::TcpStream::connect(to).await {
                    let _ = tokio::io::copy_bidirectional(&mut c, &mut up).await;
                }
            });
        }
    });
    ma(&format!("/ip4/127.0.0.1/tcp/{p}"))
}

#[tokio::test]
async fn relay_path_loses_against_slow_direct() {
    let r = node(
        "rl-r",
        20,
        json!({"relay": {"serve": true}}),
        &[],
        RunOptions::default(),
    )
    .await;
    let relay_addr = format!("/ip4/127.0.0.1/tcp/{}/alg-relay/{}", port(&r.n), r.n.peer);
    let b_rights = ["node.relay.reserve", "node.relay.accept", "echo"];
    let b_json = json!({"relay": {"use": [relay_addr]}});
    let b = node("rl-b", 0x31, b_json, &b_rights, RunOptions::default()).await;
    let a_rights = ["node.relay.connect", "echo"];
    let a = node("rl-a", 0x32, json!({}), &a_rights, RunOptions::default()).await;
    // the reservation holds once B is reachable over the relay
    let probe = node(
        "rl-probe",
        0x33,
        json!({}),
        &["node.relay.connect"],
        RunOptions::default(),
    )
    .await;
    let mut ok = false;
    for _ in 0..100 {
        if let Ok(c) = node_dial(&probe.n, &b.n.peer_id, &[ma(&relay_addr)]).await {
            close_rpc(&c);
            ok = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(ok, "reservation");
    let slow = slow_proxy(&b.n, Duration::from_millis(300)).await;
    let o = ConnectOptions {
        addrs: vec![ma(&relay_addr), slow],
        timeout: None,
    };
    let c = node_connect(&a.n, &b.n.peer_id, &o).await.unwrap();
    assert!(!rpc_relayed(&c), "the direct one wins");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        node_conns(&b.n, &a.n.peer_id)
            .iter()
            .all(|x| !rpc_relayed(x)),
        "no attempt over the relay reached B"
    );
    // a node that asks by mDNS waits a little for the answer before it takes the relay
    let (to, _) = quiet_mdns().await;
    let opts = RunOptions {
        mdns_test: mdns_test(Some(to), None),
        ..Default::default()
    };
    let d = node(
        "rl-d",
        0x34,
        json!({"mdns": {"ask": true}}),
        &a_rights,
        opts,
    )
    .await;
    let o = ConnectOptions {
        addrs: vec![ma(&relay_addr)],
        timeout: None,
    };
    let t0 = std::time::Instant::now();
    let c = node_connect(&d.n, &b.n.peer_id, &o).await.unwrap();
    assert!(rpc_relayed(&c));
    assert!(t0.elapsed() >= RELAY_AFTER_MDNS, "waited for mDNS");
}

#[tokio::test]
async fn local_connection_stays_next_to_network_one() {
    let dir = std::env::temp_dir().join(format!("alligator-discover-sock-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = if cfg!(windows) {
        format!(r"\\.\pipe\alligator-test-{}-discover", std::process::id())
    } else {
        dir.join("n.sock").to_string_lossy().into_owned()
    };
    let n = node(
        "local",
        2,
        json!({"local": path, "mode": "open"}),
        &[],
        RunOptions::default(),
    )
    .await;
    let app = peer_of(3);
    let remote = n.n.peer_id.clone();
    let hs = HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed: &SEED3,
        remote: Some(&remote),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    };
    let hello = Hello {
        features: 1,
        ..Hello::default()
    };
    // over the local transport every call is allowed (11.1); over the network the own record
    let sc = connect_hello_local(&path, &hs, &hello).await.unwrap();
    let local = serve_rpc(sc, None, RpcConfig::default());
    let echo = |c: RpcConn, s: &'static str| async move {
        invoke_name(&c, "echo", vec![text(s)]).await.unwrap()
    };
    assert_eq!(echo(local.clone(), "local").await, text("local"));
    let sc = connect_hello(("127.0.0.1", port(&n.n)), &hs, &hello)
        .await
        .unwrap();
    let net = serve_rpc(sc, None, RpcConfig::default());
    assert_eq!(lookup_peer(&net, &remote).await.unwrap().len(), 1);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        echo(local.clone(), "local again").await,
        text("local again"),
        "the local one is not drained"
    );
    assert_eq!(lookup_peer(&net, &remote).await.unwrap().len(), 1);
    let conns = node_conns(&n.n, &app);
    assert_eq!(conns.len(), 2);
    assert_eq!(conns.iter().filter(|c| local_conn(c)).count(), 1);
    close_rpc(&local);
    close_rpc(&net);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Finding of 4c.8 (1): a node with an open connection is closed and dropped on a thread
/// without a Tokio runtime (like the app's tray menu) without a panic.
#[test]
fn close_outside_a_runtime() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let (a, b) = rt.block_on(async {
        let b = node("rt-b", 2, json!({}), &["echo"], RunOptions::default()).await;
        let a = node("rt-a", 3, json!({}), &["echo"], RunOptions::default()).await;
        node_dial(&a.n, &b.n.peer_id, &[addr_of(&b.n)])
            .await
            .unwrap();
        (a, b)
    });
    assert!(tokio::runtime::Handle::try_current().is_err());
    assert_eq!(node_conns(&a.n, &b.n.peer_id).len(), 1);
    close_node(&a.n);
    close_node(&b.n);
    drop(a);
    drop(b);
    drop(rt);
}
