//! pkarr (PLANUNG 4.7): vectors from vectors/pkarr.json and a small relay on loopback.

mod pkarr_net;

use alligator::*;
use pkarr_net::relay;

fn ident(seed: &str, profile: &str) -> Identity {
    let p = if profile == "pq" {
        Profile::Pq
    } else {
        Profile::Classic
    };
    create_identity(&hex::decode(seed).unwrap(), p).unwrap()
}

fn s(v: &serde_json::Value) -> &str {
    v.as_str().unwrap()
}

fn u(v: &serde_json::Value) -> u64 {
    v.as_u64().unwrap()
}

#[test]
fn vectors() {
    let t = std::fs::read_to_string("../spec/vectors/pkarr.json").unwrap();
    let v: serde_json::Value = serde_json::from_str(&t).unwrap();
    for c in v["z32"].as_array().unwrap() {
        assert_eq!(
            z32_encode(&hex::decode(s(&c["hex"])).unwrap()),
            s(&c["z32"])
        );
        assert_eq!(hex::encode(z32_decode(s(&c["z32"])).unwrap()), s(&c["hex"]));
    }
    for c in v["z32Invalid"].as_array().unwrap() {
        assert_eq!(z32_decode(s(&c["text"])), None, "{}", s(&c["what"]));
    }
    for c in v["identity"].as_array().unwrap() {
        let p = ident(s(&c["seed"]), s(&c["profile"])).peer_id;
        let k_net = net_key(s(&c["appKey"]));
        let name = pkarr_name(&k_net, &p, u(&c["day"]) as u32).unwrap();
        assert_eq!(name, s(&c["name"]));
        assert_eq!(hex::encode(pkarr_key(&k_net, &p)), s(&c["key"]));
    }
    for c in v["days"].as_array().unwrap() {
        let days = c["days"].as_array().unwrap().iter().map(|d| u(d) as u32);
        assert_eq!(pkarr_days(u(&c["nowMs"])), days.collect::<Vec<_>>());
    }
    for c in v["signable"].as_array().unwrap() {
        let packet = hex::decode(s(&c["packet"])).unwrap();
        assert_eq!(
            hex::encode(pkarr_signable(u(&c["timestampUs"]), &packet)),
            s(&c["hex"])
        );
    }
    for c in v["create"].as_array().unwrap() {
        let addrs: Vec<Vec<u8>> = c["addrs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| parse_multiaddr(s(a)).unwrap())
            .collect();
        let (name, payload) = create_pkarr(
            &ident(s(&c["seed"]), s(&c["profile"])),
            &net_key(s(&c["appKey"])),
            &addrs,
            u(&c["timestampUs"]),
            &hex::decode(s(&c["nonce"])).unwrap(),
        )
        .unwrap();
        assert_eq!(name, s(&c["name"]), "{}", s(&c["what"]));
        assert_eq!(hex::encode(payload), s(&c["payload"]), "{}", s(&c["what"]));
    }
    for c in v["open"].as_array().unwrap() {
        let r = open_pkarr(
            &hex::decode(s(&c["payload"])).unwrap(),
            &ident(s(&c["seed"]), s(&c["profile"])).peer_id,
            &net_key(s(&c["appKey"])),
            u(&c["nowUs"]),
            u(&c["day"]) as u32,
        );
        let what = s(&c["what"]);
        match (r, c.get("error")) {
            (Err(e), Some(want)) => assert_eq!(e, s(want), "{what}"),
            (Ok((addrs, _)), None) => {
                let got: Vec<String> = addrs.iter().map(|a| multiaddr_text(a).unwrap()).collect();
                let want: Vec<String> = c["addrs"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|a| s(a).to_string())
                    .collect();
                assert_eq!(got, want, "{what}");
            }
            (r, want) => panic!("{what}: {r:?} instead of {want:?}"),
        }
    }
}

/// Publish, find under today and yesterday, reject older.
#[tokio::test]
async fn relay_on_loopback() {
    let url = relay().await;
    let id = ident(&"02".repeat(32), "classic");
    let (k_net, other) = (net_key("test"), net_key("other"));
    let day = 20_000u32;
    let midnight = u64::from(day) * 86_400_000;
    let entry = |ms: u64, addr: &str| {
        let addrs = [parse_multiaddr(addr).unwrap()];
        create_pkarr(&id, &k_net, &addrs, ms * 1000, &[0u8; 12]).unwrap()
    };
    let find = async |ms: u64, keys: &[&Vec<u8>]| -> Vec<String> {
        let keys: Vec<Vec<u8>> = keys.iter().map(|k| k.to_vec()).collect();
        let found = find_pkarr(&url, &id.peer_id, &keys, ms, &None)
            .await
            .unwrap();
        found.iter().map(|a| multiaddr_text(a).unwrap()).collect()
    };
    const NINE: &str = "/ip4/203.0.113.9/tcp/4100";
    const TEN: &str = "/ip4/203.0.113.10/tcp/4100";
    assert!(find(midnight, &[&k_net]).await.is_empty());
    let late = entry(midnight - 60_000, NINE);
    publish_pkarr(&url, &late.0, &late.1, &None).await.unwrap();
    // same payload once more: ok
    publish_pkarr(&url, &late.0, &late.1, &None).await.unwrap();
    let older = entry(midnight - 61_000, NINE);
    assert_eq!(older.0, late.0);
    let e = publish_pkarr(&url, &older.0, &older.1, &None)
        .await
        .unwrap_err();
    assert!(e.contains("409"), "{e}");
    let foreign = pkarr_name(&other, &id.peer_id, day - 1).unwrap();
    let e = publish_pkarr(&url, &foreign, &late.1, &None)
        .await
        .unwrap_err();
    assert!(e.contains("400"), "{e}");
    let got = fetch_pkarr(&url, &late.0, &None).await.unwrap();
    assert_eq!(got.as_ref(), Some(&late.1));
    // in the first hour of a day the entry of the day before still counts, the newer one wins
    assert_eq!(find(midnight + 1000, &[&k_net]).await, [NINE]);
    assert!(find(midnight + 3_600_000, &[&k_net]).await.is_empty());
    let today = entry(midnight + 60_000, TEN);
    assert_ne!(today.0, late.0);
    publish_pkarr(&url, &today.0, &today.1, &None)
        .await
        .unwrap();
    assert_eq!(find(midnight + 120_000, &[&k_net]).await, [TEN]);
    // who does not know the network key finds nothing; an older key is asked after the new one (2.6)
    assert!(find(midnight + 120_000, &[&other]).await.is_empty());
    let both = [&other, &k_net];
    assert_eq!(find(midnight + 120_000, &both).await, [TEN]);
    let https = publish_pkarr("https://relay.example.org", &late.0, &late.1, &None).await;
    assert!(https.unwrap_err().contains("http://"));
}

/// A node starts also if a pkarr relay does not answer.
#[tokio::test]
async fn a_node_without_its_relay() {
    let mut name = [0u8; 8];
    getrandom::fill(&mut name).unwrap();
    let dir = std::env::temp_dir().join(format!("alligator-pkarr-{}", hex::encode(name)));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("node.seed"), "01".repeat(32)).unwrap();
    let config = serde_json::json!({ "v": 1, "seed": "node.seed", "appKey": "test",
        "profile": "classic", "mode": "open", "mdns": false, "local": false,
        "listen": ["/ip4/127.0.0.1/tcp/0"], "pkarr": ["http://127.0.0.1:1"] });
    std::fs::write(dir.join("node.json"), config.to_string()).unwrap();
    let options = alligator::run::RunOptions::default();
    let n = alligator::run::run_node(&dir.join("node.json"), options).await;
    let n = n.unwrap();
    assert_eq!(n.addresses.len(), 1);
    assert_eq!(n.discovery, ["pkarr"]);
    let error = n.pkarr_error.clone().unwrap();
    assert!(
        error.starts_with("pkarr relay http://127.0.0.1:1: "),
        "{error}"
    );
    alligator::run::close_node(&n);
    let _ = std::fs::remove_dir_all(dir);
}
