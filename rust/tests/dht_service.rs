//! UDP service of the own DHT (SPEC 2.3): limits against vectors/dht-guard.json, then real nodes
//! on 127.0.0.1. Same cases as js/src/dht-service.test.ts and go/dht_service_test.go.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use alligator::run::{RunOptions, RunningNode, run_node, stop_node};
use alligator::*;
use serde_json::{Value as J, json};
use tokio::net::UdpSocket;

const LOOP: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);

#[test]
fn guard_vectors() {
    let v: J = serde_json::from_str(include_str!("../../spec/vectors/dht-guard.json")).unwrap();
    let d = DhtGuardLimits::default();
    let limits = json!({ "timeWindowS": DHT_TIME_WINDOW_S, "requestsPerIp": d.requests_per_ip,
        "storesPerIp": d.stores_per_ip, "nonces": d.nonces,
        "noncesPerNet": d.nonces_per_net, "pings": d.pings });
    assert_eq!(v["limits"], limits);
    for c in v["cases"].as_array().unwrap() {
        let of = |k: &str| c["case"][k].as_u64().unwrap() as usize;
        let mut g = create_dht_guard(DhtGuardLimits {
            requests_per_ip: of("requestsPerIp"),
            stores_per_ip: of("storesPerIp"),
            nonces: of("nonces"),
            nonces_per_net: of("noncesPerNet"),
            pings: of("pings"),
        });
        for (i, s) in c["steps"].as_array().unwrap().iter().enumerate() {
            let at = format!("{}, step {i}", c["case"]["what"]);
            let n = |k: &str| s[k].as_u64().unwrap();
            let source = || ip_key(s["ip"].as_str().unwrap().parse().unwrap());
            let got = match s["event"].as_str().unwrap() {
                "store" => json!(dht_admit_store(&mut g, &source(), n("clock"))),
                "ping" => json!(dht_admit_ping(&mut g, n("clock"))),
                _ => {
                    let mut nonce = [0u8; 12];
                    let text = s["nonce"].as_str().unwrap().as_bytes();
                    nonce[..text.len()].copy_from_slice(text);
                    let (source, now) = (source(), n("now"));
                    let net = &source[..source.len().min(6)];
                    let r = dht_admit(&mut g, &source, net, &nonce, n("t"), now, n("clock"));
                    assert_eq!(g.remembered as u64, n("remembered"), "{at}");
                    json!(r.to_string())
                }
            };
            assert_eq!(got, s["want"], "{at}");
        }
    }
}

fn id_of(n: u8) -> Identity {
    create_identity(&[n; 32], Profile::Classic).unwrap()
}

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).unwrap();
    b
}

fn now_ms() -> u64 {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    d.as_millis() as u64
}

async fn sleep(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

async fn until(what: &str, ok: impl Fn() -> bool) {
    for _ in 0..200 {
        if ok() {
            return;
        }
        sleep(20).await;
    }
    panic!("not reached: {what}");
}

/// Options of a service on 127.0.0.1.
fn options(n: u8) -> DhtServiceOptions {
    DhtServiceOptions {
        ips: vec![LOOP],
        tcp_port: Some(4100 + u16::from(n)),
        ..dht_service_options(id_of(n), net_key("dht-test"))
    }
}

fn start(n: u8) -> Arc<DhtService> {
    start_dht(options(n)).unwrap()
}

fn at(s: &DhtService) -> DhtAddress {
    DhtAddress {
        ip: LOOP,
        port: s.port,
        peer_id: Some(s.options.identity.peer_id.clone()),
    }
}

fn contact(s: &DhtService) -> DhtContact {
    DhtContact {
        peer_id: s.options.identity.peer_id.clone(),
        ip: LOOP,
        port: s.port,
    }
}

async fn ask(s: &Arc<DhtService>, to: &DhtAddress, q: DhtQuery) -> DhtReply {
    dht_ask(s, to, q).await.unwrap().reply
}

fn entry_of(n: u8) -> (DhtEntry, [u8; 32]) {
    let addr = parse_multiaddr("/ip4/192.0.2.1/tcp/4100").unwrap();
    let (now, k) = (now_ms(), net_key("dht-test"));
    let day = (now / 86_400_000) as u32;
    let e = create_dht_entry(&id_of(n), &k, &[addr], 3600, now, day, &random()).unwrap();
    let target = dht_target(&e.blind_key);
    (e, target)
}

/// A bare socket that sees every packet.
struct Wire {
    socket: Arc<UdpSocket>,
    port: u16,
    seen: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl Wire {
    fn got(&self) -> Vec<Vec<u8>> {
        self.seen.lock().unwrap().clone()
    }

    async fn send(&self, packet: &[u8], port: u16) {
        self.socket.send_to(packet, (LOOP, port)).await.unwrap();
    }
}

async fn wire(port: u16) -> Wire {
    let socket = Arc::new(UdpSocket::bind((LOOP, port)).await.unwrap());
    let port = socket.local_addr().unwrap().port();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let (s, list) = (socket.clone(), seen.clone());
    tokio::spawn(async move {
        let mut b = [0u8; 4096];
        loop {
            if let Ok((n, _)) = s.recv_from(&mut b).await {
                list.lock().unwrap().push(b[..n].to_vec());
            }
        }
    });
    Wire { socket, port, seen }
}

fn request(query: DhtQuery, t: u64, app_key: &str) -> Vec<u8> {
    let r = DhtRequest {
        txid: random(),
        t,
        query,
        sender: None,
    };
    seal(&encode_dht_request(&r).unwrap(), app_key)
}

fn seal(message: &[u8], app_key: &str) -> Vec<u8> {
    seal_dht_packet(&dht_packet_key(&net_key(app_key)), message, &random()).unwrap()
}

#[tokio::test]
async fn three_nodes_find_each_other_and_answer_every_request() {
    let (a, b, c) = (start(1), start(2), start(3));
    // a and c know only b; b learns both from their requests, a and c each other from its answers
    dht_hint(&a, &contact(&b));
    dht_hint(&c, &contact(&b));
    until("b knows a and c", || dht_status(&b).contacts == 2).await;
    let pong = DhtReply::Pong {
        observed: (LOOP, a.port),
        tcp_port: Some(4102),
    };
    assert_eq!(ask(&a, &at(&b), DhtQuery::Ping).await, pong);
    let near_c = dht_node_id(&net_key("dht-test"), &c.options.identity.peer_id);
    assert_eq!(
        ask(&a, &at(&b), DhtQuery::FindNode(near_c)).await,
        DhtReply::Nodes(vec![contact(&c), contact(&a)])
    );
    until("a knows c, c knows a", || {
        dht_status(&a).contacts == 2 && dht_status(&c).contacts == 2
    })
    .await;

    let (entry, target) = entry_of(9);
    match ask(&c, &at(&b), DhtQuery::FindValue(target)).await {
        DhtReply::NotFound(list) => assert_eq!(list.len(), 2),
        r => panic!("{r:?}"),
    }
    let mut forged = entry.clone();
    forged.seq += 1;
    for (e, want) in [(&entry, "ok"), (&entry, "known"), (&forged, "invalid")] {
        let r = ask(&a, &at(&b), DhtQuery::Store(e.clone())).await;
        assert_eq!(r, DhtReply::Stored(want));
    }
    assert_eq!(
        ask(&c, &at(&b), DhtQuery::FindValue(target)).await,
        DhtReply::Found(entry)
    );
    assert_eq!(dht_status(&b).stored, 1);
    [a, b, c].iter().for_each(|s| close_dht(s));
}

#[tokio::test]
async fn a_client_asks_without_a_name_answers_nothing_and_stores_nothing() {
    let server = Arc::new(AtomicBool::new(false));
    let ms = Arc::new(AtomicU64::new(0));
    let (on, clock) = (server.clone(), ms.clone());
    let a = start_dht(DhtServiceOptions {
        server: Arc::new(move || on.load(Ordering::SeqCst)),
        clock: Some(Arc::new(move || clock.load(Ordering::SeqCst))),
        ..options(1)
    })
    .unwrap();
    let b = start_dht(DhtServiceOptions {
        timeout: Some(Duration::from_millis(300)),
        ..options(2)
    })
    .unwrap();
    let (entry, target) = entry_of(9);
    ask(&a, &at(&b), DhtQuery::Ping).await;
    sleep(100).await;
    assert_eq!((dht_status(&a).contacts, dht_status(&b).contacts), (1, 0));
    let r = dht_ask(&b, &at(&a), DhtQuery::Ping).await;
    assert_eq!(r, Err(DhtAskError::Timeout));
    server.store(true, Ordering::SeqCst);
    let r = ask(&b, &at(&a), DhtQuery::Store(entry.clone())).await;
    assert_eq!((r, dht_status(&a).stored), (DhtReply::Stored("ok"), 1));
    // a short time as client, e.g. after a network change (DU10): nothing goes out, nothing is lost
    server.store(false, Ordering::SeqCst);
    let want = DhtStatus {
        server: false,
        port: a.port,
        contacts: 1,
        verified: None,
        stored: 1,
        inbound: 0,
    };
    assert_eq!(dht_status(&a), want);
    let r = dht_ask(&b, &at(&a), DhtQuery::FindValue(target)).await;
    assert_eq!(r, Err(DhtAskError::Timeout));
    ms.fetch_add(DHT_KEEP_STORE_MS - 1, Ordering::SeqCst);
    assert_eq!(dht_status(&a).stored, 1);
    server.store(true, Ordering::SeqCst);
    let r = ask(&b, &at(&a), DhtQuery::FindValue(target)).await;
    assert_eq!(r, DhtReply::Found(entry), "back in time");
    server.store(false, Ordering::SeqCst);
    assert_eq!(dht_status(&a).stored, 1);
    ms.fetch_add(DHT_KEEP_STORE_MS, Ordering::SeqCst);
    assert_eq!(dht_status(&a).stored, 0, "forgotten as client");
    [a, b].iter().for_each(|s| close_dht(s));
}

#[tokio::test]
async fn no_answer_to_foreign_old_repeated_and_broken_packets() {
    let s = start(1);
    let w = wire(0).await;
    let now = now_ms() / 1000;
    let ping = |t: u64| request(DhtQuery::Ping, t, "dht-test");
    let first = ping(now);
    w.send(&first, s.port).await;
    until("an answer", || w.got().len() == 1).await;
    let answer = create_dht_answer(&id_of(3), b"", random(), DhtReply::Stored("ok")).unwrap();
    let mut changed = ping(now);
    changed[100] ^= 1;
    for p in [
        first, // repeated
        request(DhtQuery::Ping, now, "other"),
        ping(now - 62),
        ping(now + 62),
        changed,
        ping(now)[..255].to_vec(),
        vec![0; 4000], // longer than the buffer: an error on Windows
        vec![],
        seal(&encode_dht_answer(&answer).unwrap(), "dht-test"), // nobody asked for it
    ] {
        w.send(&p, s.port).await;
    }
    sleep(400).await;
    assert_eq!(w.got().len(), 1);
    w.send(&ping(now - 50), s.port).await;
    until("still answers", || w.got().len() == 2).await;
    close_dht(&s);
}

/// Whoever receives accepts any nonce.
#[tokio::test]
async fn what_is_sent_begins_with_two_bits_0() {
    let s = start_dht(DhtServiceOptions {
        limits: DhtGuardLimits {
            requests_per_ip: 1000,
            ..Default::default()
        },
        ..options(1)
    })
    .unwrap();
    let w = wire(0).await;
    let to = DhtAddress {
        ip: LOOP,
        port: w.port,
        peer_id: None,
    };
    for _ in 0..64 {
        let (s, to) = (s.clone(), to.clone());
        tokio::spawn(async move { dht_ask(&s, &to, DhtQuery::Ping).await.is_ok() });
    }
    until("64 requests", || w.got().len() == 64).await;
    for i in 0..64 {
        let r = DhtRequest {
            txid: random(),
            t: now_ms() / 1000,
            query: DhtQuery::Ping,
            sender: None,
        };
        let mut nonce: [u8; 12] = random();
        nonce[0] |= [0x40, 0x80, 0xc0][i % 3];
        let key = dht_packet_key(&net_key("dht-test"));
        let p = seal_dht_packet(&key, &encode_dht_request(&r).unwrap(), &nonce).unwrap();
        w.send(&p, s.port).await;
    }
    until("64 answers", || w.got().len() == 128).await;
    let got = w.got();
    assert!(got.iter().all(|p| p[0] <= 0x3f));
    let nonces: std::collections::HashSet<_> = got.iter().map(|p| p[..12].to_vec()).collect();
    assert_eq!(nonces.len(), 128, "the rest stays random");
    close_dht(&s);
}

#[tokio::test]
async fn an_answer_has_at_most_three_times_the_size_of_its_request() {
    let s = start(1);
    let w = wire(0).await;
    let (entry, target) = entry_of(9);
    let queries = [
        (DhtQuery::Ping, 256),
        (DhtQuery::FindNode(target), 1232),
        (DhtQuery::Store(entry), 256),
        (DhtQuery::FindValue(target), 1232),
    ];
    for (i, (q, size)) in queries.into_iter().enumerate() {
        let p = request(q, now_ms() / 1000, "dht-test");
        w.send(&p, s.port).await;
        until("an answer", || w.got().len() == i + 1).await;
        let n = w.got()[i].len();
        assert_eq!(n, size);
        assert!(n <= 3 * p.len(), "{} → {n}", p.len());
    }
    close_dht(&s);
}

#[tokio::test]
async fn limits_per_ip() {
    let time = Arc::new(AtomicU64::new(10_000));
    let t = time.clone();
    let s = start_dht(DhtServiceOptions {
        clock: Some(Arc::new(move || t.load(Ordering::SeqCst))),
        limits: DhtGuardLimits {
            requests_per_ip: 3,
            stores_per_ip: 1,
            ..Default::default()
        },
        ..options(1)
    })
    .unwrap();
    let w = wire(0).await;
    for _ in 0..6 {
        let p = request(DhtQuery::Ping, now_ms() / 1000, "dht-test");
        w.send(&p, s.port).await;
    }
    sleep(400).await;
    assert_eq!(w.got().len(), 3);
    let b = start_dht(DhtServiceOptions {
        server: Arc::new(|| false),
        ..options(2)
    })
    .unwrap();
    for (after, n, want) in [(1000, 8, "ok"), (1000, 9, "full"), (60_000, 9, "ok")] {
        time.fetch_add(after, Ordering::SeqCst);
        let r = ask(&b, &at(&s), DhtQuery::Store(entry_of(n).0)).await;
        assert_eq!(r, DhtReply::Stored(want));
    }
    [s, b].iter().for_each(|s| close_dht(s));
}

#[tokio::test]
async fn one_open_ping_per_contact_and_twenty_per_second() {
    let s = start_dht(DhtServiceOptions {
        clock: Some(Arc::new(|| 10_000)),
        timeout: Some(Duration::from_secs(60)),
        ..options(1)
    })
    .unwrap();
    let w = wire(0).await;
    let named = |n: u8| DhtContact {
        peer_id: id_of(n).peer_id,
        ip: LOOP,
        port: w.port,
    };
    (0..5).for_each(|_| dht_hint(&s, &named(50)));
    until("a ping", || !w.got().is_empty()).await;
    sleep(200).await;
    assert_eq!(w.got().len(), 1);
    (60..90).for_each(|n| dht_hint(&s, &named(n)));
    sleep(400).await;
    assert_eq!(w.got().len(), 20);
    close_dht(&s);
}

#[tokio::test]
async fn only_the_node_that_was_asked_can_answer() {
    let s = start_dht(DhtServiceOptions {
        timeout: Some(Duration::from_millis(500)),
        ..options(1)
    })
    .unwrap();
    let (w, other) = (wire(0).await, wire(0).await);
    let k = dht_packet_key(&net_key("dht-test"));
    let pong = || DhtReply::Pong {
        observed: (LOOP, 1),
        tcp_port: None,
    };
    // asks, answers with what `make` says for the request from `from`, returns how the request ended
    type Make<'a> = &'a dyn Fn(&DhtRequest) -> Option<DhtAnswer>;
    let run = async |peer: Option<u8>, from: &Wire, make: Make<'_>| {
        let n = w.got().len();
        let to = DhtAddress {
            ip: LOOP,
            port: w.port,
            peer_id: peer.map(|p| id_of(p).peer_id),
        };
        let reply = async {
            until("the request", || w.got().len() > n).await;
            let message = open_dht_packet(&k, &w.got()[n]).unwrap();
            let DhtMessage::Request(r) = decode_dht_message(&message).unwrap() else {
                panic!("no request");
            };
            if let Some(a) = make(&r) {
                let p = seal(&encode_dht_answer(&a).unwrap(), "dht-test");
                from.send(&p, s.port).await;
            }
        };
        let (r, ()) = tokio::join!(dht_ask(&s, &to, DhtQuery::Ping), reply);
        r.map(|a| a.peer_id)
    };
    let by = |n: u8, reply: DhtReply| {
        move |r: &DhtRequest| {
            let request = encode_dht_request(r).ok()?;
            create_dht_answer(&id_of(n), &request, r.txid, reply.clone()).ok()
        }
    };
    let forged = |r: &DhtRequest| {
        by(6, pong())(r).map(|a| DhtAnswer {
            peer_id: id_of(5).peer_id,
            ..a
        })
    };
    let wrong = Err(DhtAskError::Answer);
    assert_eq!(run(Some(5), &w, &by(6, pong())).await, wrong, "other peer");
    assert_eq!(run(Some(5), &w, &forged).await, wrong, "wrong signature");
    let stored = by(5, DhtReply::Stored("ok"));
    assert_eq!(run(Some(5), &w, &stored).await, wrong, "other question");
    let another = |r: &DhtRequest| {
        by(5, pong())(&DhtRequest {
            query: DhtQuery::FindNode(random()),
            ..r.clone()
        })
    };
    let r = run(Some(5), &w, &another).await;
    assert_eq!(r, wrong, "signed for another request with the same txid");
    let timeout = Err(DhtAskError::Timeout);
    let right = by(5, pong());
    assert_eq!(run(Some(5), &other, &right).await, timeout, "other address");
    assert_eq!(dht_status(&s).contacts, 0);
    assert_eq!(run(Some(5), &w, &right).await, Ok(id_of(5).peer_id));
    let anybody = run(None, &w, &by(6, pong())).await;
    assert_eq!(anybody, Ok(id_of(6).peer_id));
    assert_eq!(dht_status(&s).contacts, 2);
    for _ in 0..3 {
        assert_eq!(run(Some(5), &w, &|_| None).await, timeout);
    }
    assert_eq!(dht_status(&s).contacts, 1, "out after three failures");
    close_dht(&s);
}

#[tokio::test]
async fn a_closed_port_does_not_end_the_service() {
    let s = start_dht(DhtServiceOptions {
        timeout: Some(Duration::from_millis(200)),
        ..options(1)
    })
    .unwrap();
    let (b, gone) = (start(2), start(3));
    close_dht(&gone);
    until("the port is free", || free(gone.port)).await;
    let timeout = Err(DhtAskError::Timeout);
    assert_eq!(dht_ask(&s, &at(&gone), DhtQuery::Ping).await, timeout);
    ask(&s, &at(&b), DhtQuery::Ping).await;
    let v6 = DhtAddress {
        ip: "2001:db8::1".parse().unwrap(),
        port: 4100,
        peer_id: None,
    };
    let r = dht_ask(&s, &v6, DhtQuery::Ping).await;
    assert_eq!(r, Err(DhtAskError::Address));
    let (s2, to) = (s.clone(), at(&gone));
    let open = tokio::spawn(async move { dht_ask(&s2, &to, DhtQuery::Ping).await });
    sleep(50).await;
    close_dht(&s);
    let closed = Err(DhtAskError::Closed);
    assert_eq!(open.await.unwrap(), closed);
    assert_eq!(dht_ask(&s, &at(&b), DhtQuery::Ping).await, closed);
    close_dht(&b);
}

#[test]
fn addresses_of_the_sockets() {
    for (ips, want) in [
        ("", ""),
        ("192.0.2.1 192.0.2.1 2001:db8::1", "192.0.2.1 2001:db8::1"),
        ("192.0.2.1 0.0.0.0 2001:db8::1", "0.0.0.0 2001:db8::1"),
        (":: 127.0.0.1 ::1", ":: 127.0.0.1"),
        ("::ffff:192.0.2.1 192.0.2.1", "192.0.2.1"),
    ] {
        let got = dht_listen_ips(ips.split_whitespace().map(|x| x.parse().unwrap()));
        let got: Vec<String> = got.iter().map(IpAddr::to_string).collect();
        assert_eq!(got.join(" "), want, "{ips}");
    }
}

/// Can the UDP port be bound? Then nobody has it.
fn free(port: u16) -> bool {
    std::net::UdpSocket::bind((LOOP, port)).is_ok()
}

/// A port that is free for TCP and for UDP: the two have different ones, and Windows keeps whole
/// ranges for itself (`netsh int ipv4 show excludedportrange udp`).
fn free_port() -> u16 {
    loop {
        let u = std::net::UdpSocket::bind((LOOP, 0)).unwrap();
        let port = u.local_addr().unwrap().port();
        if std::net::TcpListener::bind((LOOP, port)).is_ok() {
            return port;
        }
    }
}

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Runs a node from a node.json with these settings.
async fn run(extra: J) -> Result<(RunningNode, Dir), String> {
    let name = hex::encode(random::<8>());
    let dir = Dir(std::env::temp_dir().join(format!("alg-dht-{name}")));
    std::fs::create_dir_all(&dir.0).unwrap();
    let mut c = json!({ "v": 1, "seed": "node.seed", "appKey": "dht-test", "profile": "classic",
        "listen": [format!("/ip4/127.0.0.1/tcp/{}", free_port())], "mdns": false, "local": false });
    for (k, v) in extra.as_object().unwrap() {
        c[k] = v.clone();
    }
    let path = dir.0.join("node.json");
    std::fs::write(&path, c.to_string()).unwrap();
    Ok((run_node(&path, RunOptions::default()).await?, dir))
}

fn tcp_port(n: &RunningNode) -> u16 {
    n.addresses[0].parse::<SocketAddr>().unwrap().port()
}

fn node_at(n: &RunningNode) -> DhtAddress {
    DhtAddress {
        ip: LOOP,
        port: n.dht_port.unwrap(),
        peer_id: Some(n.peer_id.clone()),
    }
}

#[tokio::test]
async fn role_and_port_from_node_json() {
    let a = start_dht(DhtServiceOptions {
        timeout: Some(Duration::from_millis(300)),
        ..options(1)
    })
    .unwrap();
    let server = async || run(json!({ "dht": { "mode": "server" } })).await.unwrap();
    let (mut n, mut _dir) = server().await;
    for _ in 0..5 {
        if n.dht_port_taken.is_none() {
            break;
        }
        stop_node(&n).await; // another test took the port meanwhile
        (n, _dir) = server().await;
    }
    let tcp = tcp_port(&n);
    assert_eq!((n.dht_port, n.dht_port_taken), (Some(tcp), None));
    assert_eq!(n.discovery, ["dht"]);
    let pong = DhtReply::Pong {
        observed: (LOOP, a.port),
        tcp_port: Some(tcp),
    };
    assert_eq!(ask(&a, &node_at(&n), DhtQuery::Ping).await, pong);
    assert!(!free(tcp));
    stop_node(&n).await;
    until("the port is free", || free(tcp)).await;

    let (auto, _dir) = run(json!({ "dht": true })).await.unwrap();
    assert_eq!(auto.dht_port, Some(tcp_port(&auto)));
    let timeout = Err(DhtAskError::Timeout);
    let r = dht_ask(&a, &node_at(&auto), DhtQuery::Ping).await;
    assert_eq!(r, timeout, "client while the reachability is not known");
    let (lan, _dir) = run(json!({ "dht": { "scope": "lan" } })).await.unwrap();
    ask(&a, &node_at(&lan), DhtQuery::Ping).await;
    let client = json!({ "dht": { "mode": "client", "port": 65535 } });
    let (client, _dir) = run(client).await.unwrap();
    assert_ne!(client.dht_port, Some(65535));
    let r = dht_ask(&a, &node_at(&client), DhtQuery::Ping).await;
    assert_eq!(r, timeout);

    let e = run(json!({ "listen": [], "dht": { "mode": "server" } })).await;
    let e = e.err().unwrap();
    assert!(
        e.contains("\"dht.port\"") && e.contains("\"listen\""),
        "{e}"
    );
    for n in [auto, lan, client] {
        stop_node(&n).await;
    }
    close_dht(&a);
}

#[tokio::test]
async fn without_dht_no_udp_socket() {
    for extra in [json!({}), json!({ "dht": false })] {
        let (n, _dir) = run(extra).await.unwrap();
        assert_eq!((n.dht_port, n.discovery.len()), (None, 0));
        assert!(free(tcp_port(&n)));
        stop_node(&n).await;
    }
}

#[tokio::test]
async fn a_port_that_is_not_available() {
    // TCP and UDP have ports of their own: hold the UDP one, then give the node this TCP port
    let w = wire(free_port()).await;
    let listen = json!([format!("/ip4/127.0.0.1/tcp/{}", w.port)]);
    let server = json!({ "listen": listen, "dht": { "mode": "server" } });
    let (n, _dir) = run(server).await.unwrap();
    assert_eq!(n.dht_port_taken, Some(w.port));
    assert_ne!(n.dht_port, Some(w.port));
    let a = start(1);
    ask(&a, &node_at(&n), DhtQuery::Ping).await;
    stop_node(&n).await;
    close_dht(&a);
    until("the TCP port is free", || {
        std::net::TcpListener::bind((LOOP, w.port)).is_ok()
    })
    .await;
    let fixed = json!({ "listen": listen, "dht": { "mode": "server", "port": w.port } });
    let e = run(fixed).await.err().unwrap();
    let want = format!("UDP port {} is not available", w.port);
    assert!(e.contains(&want), "{e}");
}
