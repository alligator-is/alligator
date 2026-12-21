//! pkarr (PLANUNG 4.7): Vektoren aus vectors/pkarr.json und ein kleiner Relay auf Loopback.

use alligator_wire::*;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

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
fn vektoren() {
    let t = std::fs::read_to_string("../vectors/pkarr.json").unwrap();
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
        assert_eq!(pkarr_name(&p), s(&c["name"]));
        assert_eq!(
            hex::encode(pkarr_key(&net_key(s(&c["appKey"])), &p)),
            s(&c["key"])
        );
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
        let p = create_pkarr(
            &ident(s(&c["seed"]), s(&c["profile"])),
            &net_key(s(&c["appKey"])),
            &addrs,
            u(&c["timestampUs"]),
            &hex::decode(s(&c["nonce"])).unwrap(),
        )
        .unwrap();
        assert_eq!(hex::encode(p), s(&c["payload"]), "{}", s(&c["what"]));
    }
    for c in v["open"].as_array().unwrap() {
        let r = open_pkarr(
            &hex::decode(s(&c["payload"])).unwrap(),
            &ident(s(&c["seed"]), s(&c["profile"])).peer_id,
            &net_key(s(&c["appKey"])),
            u(&c["nowUs"]),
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
            (r, want) => panic!("{what}: {r:?} statt {want:?}"),
        }
    }
}

/// Gespeicherte Nutzlasten nach z32: Zeitstempel und Nutzlast.
type Store = HashMap<String, (u64, Vec<u8>)>;

/// Kleiner Relay im Test (wie servePkarrRelay in js): prüft die Signatur, lehnt Älteres ab.
async fn relay() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let store: Arc<Mutex<Store>> = Arc::default();
    tokio::spawn(async move {
        loop {
            let (mut c, _) = l.accept().await.unwrap();
            let store = store.clone();
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                // bis Kopf und Inhalt (Content-Length) da sind
                let (method, key, body) = loop {
                    let n = c.read(&mut buf).await.unwrap();
                    raw.extend_from_slice(&buf[..n]);
                    let Some(e) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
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
                    if raw.len() >= e + 4 + len || n == 0 {
                        let mut parts = head.split(' ');
                        let m = parts.next().unwrap().to_string();
                        let k = parts.next().unwrap().trim_start_matches('/').to_string();
                        break (m, k, raw[e + 4..e + 4 + len].to_vec());
                    }
                };
                let (status, out) = match z32_decode(&key) {
                    None => (400, vec![]),
                    Some(_) if method == "GET" => match store.lock().unwrap().get(&key) {
                        Some((_, p)) => (200, p.clone()),
                        None => (404, vec![]),
                    },
                    Some(ed) => match verify_pkarr(&body, &ed) {
                        Err(_) => (400, vec![]),
                        Ok((ts, _)) => {
                            let mut st = store.lock().unwrap();
                            match st.get(&key) {
                                Some((old, p)) if *old > ts || (*old == ts && *p != body) => {
                                    (409, vec![])
                                }
                                _ => {
                                    st.insert(key, (ts, body.clone()));
                                    (204, vec![])
                                }
                            }
                        }
                    },
                };
                let head = format!(
                    "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    out.len()
                );
                c.write_all(head.as_bytes()).await.unwrap();
                c.write_all(&out).await.unwrap();
            });
        }
    });
    port
}

#[tokio::test]
async fn relay_auf_loopback() {
    let url = format!("http://127.0.0.1:{}/", relay().await);
    let id = ident(&"02".repeat(32), "classic");
    let k_net = net_key("test");
    let nonce = [0u8; 12];
    assert_eq!(fetch_pkarr(&url, &id.peer_id).await.unwrap(), None);
    let ma = parse_multiaddr("/ip4/203.0.113.9/tcp/4100").unwrap();
    let p2 = create_pkarr(&id, &k_net, std::slice::from_ref(&ma), 2_000_000, &nonce).unwrap();
    publish_pkarr(&url, &id.peer_id, &p2).await.unwrap();
    let p1 = create_pkarr(&id, &k_net, &[], 1_000_000, &nonce).unwrap();
    let e = publish_pkarr(&url, &id.peer_id, &p1).await.unwrap_err();
    assert!(e.contains("409"), "{e}");
    let got = fetch_pkarr(&url, &id.peer_id).await.unwrap().unwrap();
    assert_eq!(got, p2);
    assert_eq!(
        open_pkarr(&got, &id.peer_id, &k_net, 3_000_000).unwrap().0,
        vec![ma]
    );
    assert_eq!(
        open_pkarr(&got, &id.peer_id, &net_key("anderes"), 3_000_000),
        Err("decrypt")
    );
    assert!(
        publish_pkarr("https://relay.example.org", &id.peer_id, &p2)
            .await
            .unwrap_err()
            .contains("http://")
    );
}
