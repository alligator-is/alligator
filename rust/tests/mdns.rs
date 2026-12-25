//! mDNS (PLANUNG 4.6): vectors from vectors/mdns.json and search over loopback.

use alligator::*;
use std::sync::Arc;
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
    for c in v["query"].as_array().unwrap() {
        let p = peer(s(&c["seed"]), s(&c["profile"]));
        let (b, n) = mdns_query(
            &net_key(s(&c["appKey"])),
            &p,
            c["day"].as_u64().unwrap() as u32,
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
            &ips,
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
    let find = |k: Vec<u8>, p: PeerId, ms: u64, now: Option<u64>| {
        find_mdns(MdnsFindOptions {
            k_net: k,
            peer: p,
            to: Some(r.addr),
            timeout: Duration::from_millis(ms),
            now_ms: now,
        })
    };
    let found = find(k.clone(), p.clone(), 2000, None).await.unwrap();
    let texts: Vec<String> = found.iter().map(|a| multiaddr_text(a).unwrap()).collect();
    assert_eq!(
        texts,
        ["/ip4/127.0.0.1/tcp/4100", "/ip4/192.168.1.9/tcp/4100"]
    );
    assert!(
        find(net_key("other"), p.clone(), 300, None)
            .await
            .unwrap()
            .is_empty()
    );
    let other = peer(&"01".repeat(32), "classic");
    assert!(find(k.clone(), other, 300, None).await.unwrap().is_empty());
    let yesterday = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
        - 86_400_000;
    assert_eq!(find(k, p, 2000, Some(yesterday)).await.unwrap().len(), 2);
    close_mdns(&r);
}
