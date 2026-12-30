//! mDNS (PLANUNG 4.6): vectors from vectors/mdns.json and search over loopback.

use alligator::*;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn peer(seed: &str, profile: &str) -> PeerId {
    let p = if profile == "pq" {
        Profile::Pq
    } else {
        Profile::Classic
    };
    create_identity(&hex::decode(seed).unwrap(), p)
        .unwrap()
        .peer_id
}

/// Searches until the first answer; waits long only for one that must come (PLANUNG CI43).
async fn find_one(mut o: MdnsFindOptions, comes: bool) -> Vec<Vec<u8>> {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    o.timeout = Duration::from_millis(if comes { 20_000 } else { 300 });
    o.found = Some(Arc::new(move |l: &[Vec<u8>]| {
        let _ = tx.send(l.to_vec());
    }));
    tokio::select! {
        Some(l) = rx.recv() => l,
        l = find_mdns(o) => l.unwrap(),
    }
}

fn s(v: &serde_json::Value) -> &str {
    v.as_str().unwrap()
}

fn names(v: &serde_json::Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| s(x).to_string())
        .collect()
}

#[test]
fn vectors() {
    let t = std::fs::read_to_string("../spec/vectors/mdns.json").unwrap();
    let v: serde_json::Value = serde_json::from_str(&t).unwrap();
    for c in v["netKey"].as_array().unwrap() {
        assert_eq!(hex::encode(net_key(s(&c["appKey"]))), s(&c["kNet"]));
    }
    for c in v["bid"].as_array().unwrap() {
        let p = peer(s(&c["seed"]), s(&c["profile"]));
        let day = c["day"].as_u64().unwrap() as u32;
        assert_eq!(blinded_id(&net_key(s(&c["appKey"])), &p, day), s(&c["bid"]));
    }
    for c in v["days"].as_array().unwrap() {
        let days = serde_json::json!(mdns_days(c["nowMs"].as_u64().unwrap()));
        assert_eq!(days, c["days"], "{}", c["nowMs"]);
    }
    for c in v["near"].as_array().unwrap() {
        let own = names(&c["own"]);
        let own: Vec<Vec<u8>> = own.iter().map(|x| ip_bytes(x).unwrap()).collect();
        let near = mdns_near(&ip_bytes(s(&c["ip"])).unwrap(), &own);
        assert_eq!(near, c["near"].as_bool().unwrap(), "{c}");
    }
    for c in v["query"].as_array().unwrap() {
        let p = peer(s(&c["seed"]), s(&c["profile"]));
        let (b, n) = mdns_query(
            &net_key(s(&c["appKey"])),
            &p,
            &mdns_days(c["nowMs"].as_u64().unwrap()),
            c["id"].as_u64().unwrap() as u16,
        );
        assert_eq!(hex::encode(b), s(&c["hex"]));
        assert_eq!(n, names(&c["names"]));
    }
    for c in v["reply"].as_array().unwrap() {
        let ips: Vec<Vec<u8>> = c["ips"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| ip_bytes(s(x)).unwrap())
            .collect();
        let r = mdns_reply(
            &hex::decode(s(&c["query"])).unwrap(),
            s(&c["bid"]),
            c["port"].as_u64().unwrap() as u16,
            &|| ips.clone(),
            c["viaLoopback"].as_bool().unwrap(),
        );
        assert_eq!(
            r.as_ref().map(hex::encode),
            c["reply"].as_str().map(String::from),
            "{}",
            c["what"]
        );
        if let Some(r) = r {
            assert_eq!(encode_dns(&decode_dns(&r).unwrap()).unwrap(), r);
        }
    }
    for c in v["result"].as_array().unwrap() {
        let r = mdns_result(
            &hex::decode(s(&c["response"])).unwrap(),
            c["id"].as_u64().unwrap() as u16,
            &names(&c["names"]),
            c["viaLoopback"].as_bool().unwrap(),
        );
        let got = r.map(|l| {
            l.iter()
                .map(|a| multiaddr_text(a).unwrap())
                .collect::<Vec<_>>()
        });
        let want = c["addrs"]
            .as_array()
            .map(|l| l.iter().map(|x| s(x).to_string()).collect::<Vec<_>>());
        assert_eq!(got, want, "{}", c["what"]);
    }
    for c in v["invalid"].as_array().unwrap() {
        assert!(
            decode_dns(&hex::decode(s(&c["hex"])).unwrap()).is_none(),
            "{}",
            c["what"]
        );
    }
}

#[tokio::test]
async fn over_loopback() {
    let p = peer(&"02".repeat(32), "classic");
    let k = net_key("test");
    let own = k.clone();
    let r = serve_mdns(MdnsServeOptions {
        k_nets: Arc::new(move || vec![own.clone()]),
        peer: p.clone(),
        tcp_port: 4100,
        ips: Arc::new(|| {
            vec![
                ip_bytes("127.0.0.1").unwrap(),
                ip_bytes("192.168.1.9").unwrap(),
            ]
        }),
        bind: Some("127.0.0.1:0".parse().unwrap()),
        now: None,
    })
    .await
    .unwrap();
    let find = |k: Vec<u8>, p: PeerId, comes: bool| {
        let o = MdnsFindOptions {
            k_net: k,
            peer: p,
            to: Some(r.addr),
            timeout: Duration::ZERO,
            now_ms: None,
            found: None,
        };
        find_one(o, comes)
    };
    let found = find(k.clone(), p.clone(), true).await;
    let texts: Vec<String> = found.iter().map(|a| multiaddr_text(a).unwrap()).collect();
    assert_eq!(
        texts,
        ["/ip4/127.0.0.1/tcp/4100", "/ip4/192.168.1.9/tcp/4100"]
    );
    assert!(find(net_key("other"), p.clone(), false).await.is_empty());
    let other = peer(&"01".repeat(32), "classic");
    assert!(find(k.clone(), other, false).await.is_empty());
    close_mdns(&r);
}

const MIDNIGHT: u64 = 20_808 * 86_400_000;

/// Around midnight a clock that is off by a few minutes finds the peer nevertheless.
#[tokio::test]
async fn midnight() {
    let (p, k) = (peer(&"02".repeat(32), "classic"), net_key("test"));
    let node = Arc::new(AtomicU64::new(MIDNIGHT + 120_000));
    let r = serve(&p, &k, node.clone()).await;
    let at = async |now: u64, comes: bool| {
        let o = MdnsFindOptions {
            k_net: k.clone(),
            peer: p.clone(),
            to: Some(r.addr),
            timeout: Duration::ZERO,
            now_ms: Some(now),
            found: None,
        };
        find_one(o, comes).await.len()
    };
    assert_eq!(
        at(MIDNIGHT - 60_000, true).await,
        1,
        "the searcher is behind"
    );
    node.store(MIDNIGHT - 60_000, SeqCst);
    assert_eq!(
        at(MIDNIGHT + 120_000, true).await,
        1,
        "the searcher is ahead"
    );
    assert_eq!(
        at(MIDNIGHT + 43_200_000, false).await,
        0,
        "by day only today"
    );
    close_mdns(&r);
}

async fn serve(p: &PeerId, k: &[u8], now: Arc<AtomicU64>) -> MdnsResponder {
    let own = k.to_vec();
    serve_mdns(MdnsServeOptions {
        k_nets: Arc::new(move || vec![own.clone()]),
        peer: p.clone(),
        tcp_port: 4100,
        ips: Arc::new(|| vec![ip_bytes("127.0.0.1").unwrap()]),
        bind: Some("127.0.0.1:0".parse().unwrap()),
        now: Some(Arc::new(move || now.load(SeqCst))),
    })
    .await
    .unwrap()
}

/// One that repeats a question gets at most five answers in a second.
#[tokio::test]
async fn who_repeats_a_question() {
    let (p, k) = (peer(&"02".repeat(32), "classic"), net_key("test"));
    let r = serve(&p, &k, Arc::new(AtomicU64::new(MIDNIGHT + 43_200_000))).await;
    let c = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let (q, _) = mdns_query(&k, &p, &[20_808], 7);
    for _ in 0..12 {
        c.send_to(&q, r.addr).await.unwrap();
    }
    let (mut n, mut buf) = (0, [0; 9001]);
    let mut more = Duration::from_secs(20);
    while tokio::time::timeout(more, c.recv_from(&mut buf))
        .await
        .is_ok()
    {
        n += 1;
        if n == MDNS_REPLIES_PER_IP {
            more = Duration::from_millis(300); // no more than these
        }
    }
    assert_eq!(n, MDNS_REPLIES_PER_IP);
    close_mdns(&r);
}

/// What a script sends as answers: which socket, which address, after how many ms.
type Script = Vec<(usize, String, u64)>;

/// Answers one search with the script; socket 0 is the one the query goes to. Ends with the real answer, which
/// always comes last; the deadline is only for a test that fails.
async fn answered(script: Script) -> (Vec<String>, Duration) {
    let (p, k) = (peer(&"02".repeat(32), "classic"), net_key("test"));
    let mut socks = Vec::new();
    for _ in 0..7 {
        socks.push(tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap());
    }
    let to = socks[0].local_addr().unwrap();
    let (p2, k2) = (p.clone(), k.clone());
    let task = tokio::spawn(async move {
        let mut buf = vec![0; 9001];
        loop {
            let (n, from) = socks[0].recv_from(&mut buf).await.unwrap();
            let now = std::time::SystemTime::now();
            let now = now.duration_since(std::time::UNIX_EPOCH).unwrap();
            let bid = blinded_id(&k2, &p2, mdns_day(now.as_millis() as u64));
            for (i, ip, wait) in &script {
                tokio::time::sleep(Duration::from_millis(*wait)).await;
                let ips = || vec![ip_bytes(ip).unwrap()];
                let a = mdns_reply(&buf[..n], &bid, 4100, &ips, false).unwrap();
                socks[*i].send_to(&a, from).await.unwrap();
            }
        }
    });
    let parts: Arc<Mutex<Vec<String>>> = Arc::default();
    let own = parts.clone();
    let (real, mut came) = tokio::sync::mpsc::unbounded_channel();
    let began = std::time::Instant::now();
    let all = find_mdns(MdnsFindOptions {
        k_net: k,
        peer: p,
        to: Some(to),
        timeout: Duration::from_secs(20),
        now_ms: None,
        found: Some(Arc::new(move |l: &[Vec<u8>]| {
            let text = l.iter().map(|a| multiaddr_text(a).unwrap());
            let mut own = own.lock().unwrap();
            own.extend(text);
            if own.last().is_some_and(|a| a.contains("/192.168.1.9/")) {
                let _ = real.send(own.clone());
            }
        })),
    });
    let all = tokio::select! {
        Some(l) = came.recv() => l,
        l = all => l.unwrap().iter().map(|a| multiaddr_text(a).unwrap()).collect(),
    };
    task.abort();
    let parts = parts.lock().unwrap().clone();
    assert_eq!(all, parts, "each answer at once");
    let ip = |a: &String| a.split('/').nth(2).unwrap().to_string();
    (parts.iter().map(ip).collect(), began.elapsed())
}

/// A false answer that comes first does not hide the real one, and nobody outside the LAN is dialled.
#[tokio::test]
async fn false_answers() {
    let real = (0, "192.168.1.9".to_string(), 50);
    let from = |i: usize, ip: &str| (i, ip.to_string(), 0);
    let (got, _) = answered(vec![from(1, "10.9.9.9"), real.clone()]).await;
    assert_eq!(got, ["10.9.9.9", "192.168.1.9"], "both");
    let mut many: Script = (1..9).map(|n| from(1, &format!("10.9.9.{n}"))).collect();
    many.push(real.clone());
    let (got, _) = answered(many).await;
    assert_eq!(got, ["10.9.9.1", "192.168.1.9"], "one sender counts once");
    let mut outside: Script = (1..7).map(|i| from(i, "203.0.113.9")).collect();
    outside.push(real);
    let (got, _) = answered(outside).await;
    assert_eq!(got, ["192.168.1.9"], "outside the LAN");
    let six = (1..7).map(|i| from(i, &format!("10.9.9.{i}"))).collect();
    let (got, took) = answered(six).await;
    assert_eq!(got.len(), MDNS_ANSWERS);
    assert!(took < Duration::from_secs(15), "four senders are enough");
}
