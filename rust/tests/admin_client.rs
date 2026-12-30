//! Client of the admin API (PLANUNG 61, step 5.1): addresses, conversions, connecting to a
//! node started with `run_node` over TCP and over the local transport.

use alligator::admin_client::*;
use alligator::cbor::Value;
use alligator::identity::{Profile, create_identity, parse_peer_id_text, peer_id_text};
use alligator::multiaddr::parse_multiaddr;
use alligator::rpc::{
    Call, ServiceMethod, close_rpc, handler, invoke_name, notify_handler, renamed_from,
};
use alligator::run::{RunOptions, close_node, run_node};
use alligator::ticket::{Ticket, ticket_text};
use std::path::PathBuf;

fn temp_dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "alligator-admin-client-{name}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[test]
fn host_port_and_network_addresses() {
    assert_eq!(
        host_port("127.0.0.1:4100"),
        Some(("127.0.0.1".into(), 4100))
    );
    assert_eq!(host_port("[::1]:7"), Some(("::1".into(), 7)));
    assert_eq!(host_port("host:0"), None);
    assert_eq!(host_port("host"), None);
    assert!(matches!(
        parse_network_addr("/ip4/127.0.0.1/tcp/4100"),
        Ok(AdminAddr::Multiaddrs(m)) if m.len() == 1
    ));
    assert!(matches!(
        parse_network_addr("/ip4/127.0.0.1/tcp/1, /ip4/127.0.0.1/tcp/2"),
        Ok(AdminAddr::Multiaddrs(m)) if m.len() == 2
    ));
    assert_eq!(
        parse_network_addr("example.org:80"),
        Ok(AdminAddr::HostPort("example.org".into(), 80))
    );
    assert!(matches!(
        parse_network_addr("/ip4/x"),
        Err(ConnectError::Address(_))
    ));
    assert!(matches!(
        parse_network_addr("nohost"),
        Err(ConnectError::Address(_))
    ));
}

#[test]
fn json_conversions_keep_order() {
    let v = Value::Map(vec![
        (Value::Text("z".into()), Value::Int(1)),
        (Value::Text("a".into()), Value::Bytes(vec![0xab, 0x01])),
        (Value::Text("big".into()), Value::Int(1 << 60)),
    ]);
    assert_eq!(
        json_text(&v),
        r#"{"z":1,"a":"hex:ab01","big":"1152921504606846976"}"#
    );
    // peer IDs in text form, also in the lists of the data export (13.4)
    let id = create_identity(&[5; 32], Profile::Classic).unwrap().peer_id;
    let peer = || Value::Bytes(id.0.clone());
    let e = Value::Map(vec![
        (Value::Text("to".into()), peer()),
        (Value::Text("lost".into()), Value::Array(vec![peer()])),
        (Value::Text("ref".into()), peer()),
    ]);
    let (text, hex) = (peer_id_text(&id), hex::encode(&id.0));
    let want = format!(r#"{{"to":"{text}","lost":["{text}"],"ref":"hex:{hex}"}}"#);
    assert_eq!(json_text(&e), want);
    assert_eq!(key_text(&Value::Int(5)), "5");
    assert_eq!(map_get(&v, "z"), Some(&Value::Int(1)));
    assert_eq!(parse_arg("hex:ab01"), Ok(Value::Bytes(vec![0xab, 0x01])));
    assert!(parse_arg("hex:abc").is_err());
    assert!(parse_arg("hex:zz").is_err());
    assert_eq!(parse_arg("42"), Ok(Value::Int(42)));
    assert_eq!(parse_arg("hello"), Ok(Value::Text("hello".into())));
    assert_eq!(
        parse_arg(r#"{"b":[true,null]}"#),
        Ok(Value::Map(vec![(
            Value::Text("b".into()),
            Value::Array(vec![Value::Bool(true), Value::Null])
        )]))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn connects_over_tcp_and_local_transport() {
    let dir = temp_dir("connect");
    std::fs::write(dir.join("node.seed"), "11".repeat(32)).unwrap();
    std::fs::write(
        dir.join("node.json"),
        r#"{"v": 1, "seed": "node.seed", "appKey": "admin-client-test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false}"#,
    )
    .unwrap();
    let hello = ServiceMethod {
        name: "hello".into(),
        id: 8,
        describe: Some(json_to_value(&serde_json::json!({
            "desc": {"en": "greets", "de": "begrüßt"},
        }))),
        handler: handler(|_: Call| async { Ok(Value::Null) }),
    };
    // the same under an old name, and one with fast data that is going away (SPEC 5.7, 7.3)
    let old = renamed_from(&hello, "greet", 9);
    let place = ServiceMethod {
        name: "place".into(),
        id: 10,
        describe: Some(json_to_value(&serde_json::json!({
            "delivery": "fast", "deprecated": true,
        }))),
        handler: notify_handler(|_: Call| async { Ok(Value::Null) }),
    };
    let options = RunOptions {
        methods: vec![hello, old, place],
        ..RunOptions::default()
    };
    let n = run_node(&dir.join("node.json"), options).await.unwrap();
    let seed = [9u8; 32];

    // local transport: admin rights without a token (SPEC 11.1)
    let local = local_target(&dir.join("node.json"))
        .unwrap()
        .expect("local transport");
    assert_eq!(local.addr, AdminAddr::Local(n.local.clone().unwrap()));
    assert_eq!(local.peer, n.peer);
    assert_eq!(local.app_key, "admin-client-test");
    assert_eq!(local.profile, Profile::Classic);
    let c = connect_admin(&local, &seed, vec![]).await.unwrap();
    let status = invoke_name(&c, "admin.status", vec![]).await.unwrap();
    assert_eq!(
        map_get(&status, "profile").map(json_text),
        Some("\"classic\"".into())
    );
    let methods: serde_json::Value =
        serde_json::from_str(&describe_methods(&c, "de").await.unwrap()).unwrap();
    let list = methods.as_array().unwrap();
    let status_entry = list.iter().find(|m| m["name"] == "admin.status").unwrap();
    assert_eq!(status_entry["kind"], 0);
    assert!(status_entry["desc"].is_string());
    let names: Vec<&str> = list.iter().map(|m| m["name"].as_str().unwrap()).collect();
    let mut sorted = names.clone();
    sorted.sort();
    assert_eq!(names, sorted);
    // own methods in the language asked for, without one in English (SPEC 7.2)
    assert!(list.iter().any(|m| m["desc"] == "begrüßt"));
    let entry = |name: &str| list.iter().find(|m| m["name"] == name).unwrap();
    assert_eq!(
        entry("greet"),
        &serde_json::json!({"name": "greet", "kind": 0, "desc": "begrüßt", "replacedBy": "hello"})
    );
    assert_eq!(
        entry("hello"),
        &serde_json::json!({"name": "hello", "kind": 0, "desc": "begrüßt"})
    );
    assert_eq!(
        entry("place"),
        &serde_json::json!({"name": "place", "kind": 4, "delivery": "fast", "deprecated": true})
    );
    let methods = describe_methods(&c, "").await.unwrap();
    assert!(methods.contains("\"greets\"") && !methods.contains("begrüßt"));
    close_rpc(&c);

    // over TCP: the handshake works, but a closed node (default mode) without roots admits
    // no one without a token and closes the connection: the call ends locally with 502
    // (SPEC 6.4, 8.10)
    let (h, p) = host_port(&n.addresses[0]).unwrap();
    let tcp = AdminTarget {
        addr: AdminAddr::HostPort(h, p),
        ..local.clone()
    };
    let c = connect_admin(&tcp, &seed, vec![]).await.unwrap();
    let e = invoke_name(&c, "admin.status", vec![]).await.unwrap_err();
    assert_eq!(e.code, 502);
    close_rpc(&c);

    // the same over a ticket with the TCP address
    let (h, p) = host_port(&n.addresses[0]).unwrap();
    let ticket = ticket_text(&Ticket {
        peer_id: parse_peer_id_text(&n.peer).unwrap(),
        addrs: vec![parse_multiaddr(&format!("/ip4/{h}/tcp/{p}")).unwrap()],
        static_ek: None,
    })
    .unwrap();
    let via = ticket_target(&ticket, "admin-client-test").unwrap();
    assert_eq!(via.profile, Profile::Classic);
    let c = connect_admin(&via, &seed, vec![]).await.unwrap();
    assert_eq!(
        invoke_name(&c, "admin.status", vec![])
            .await
            .unwrap_err()
            .code,
        502
    );
    close_rpc(&c);
    assert!(matches!(
        ticket_target("alg1nope", "x"),
        Err(ConnectError::Address(_))
    ));

    // wrong app key: handshake fails on every attempt
    let wrong = AdminTarget {
        app_key: "other".into(),
        ..tcp.clone()
    };
    assert!(matches!(
        connect_admin(&wrong, &seed, vec![]).await,
        Err(ConnectError::Failed(_))
    ));
    // unreadable peer ID
    let bad = AdminTarget {
        peer: "nope".into(),
        ..tcp
    };
    assert!(matches!(
        connect_admin(&bad, &seed, vec![]).await,
        Err(ConnectError::PeerId)
    ));

    close_node(&n);
    // nothing listens anymore: a plain "not running" instead of a failed handshake (BA3)
    for t in [&local, &via] {
        assert_eq!(
            connect_admin(t, &seed, vec![]).await.err(),
            Some(ConnectError::Failed(not_running_text()))
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// A peer ID mistyped in its hash part (profile pq): the node answers, its key does not fit.
#[tokio::test]
async fn names_a_mistyped_peer_id() {
    let dir = temp_dir("typo");
    std::fs::write(dir.join("node.seed"), "12".repeat(32)).unwrap();
    std::fs::write(
        dir.join("node.json"),
        r#"{"v": 1, "seed": "node.seed", "appKey": "admin-client-test", "profile": "pq", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false}"#,
    )
    .unwrap();
    let n = run_node(&dir.join("node.json"), RunOptions::default())
        .await
        .unwrap();
    let mut peer = parse_peer_id_text(&n.peer).unwrap();
    peer.0[60] ^= 1;
    let (h, p) = host_port(&n.addresses[0]).unwrap();
    let ma = parse_multiaddr(&format!("/ip4/{h}/tcp/{p}")).unwrap();
    for addr in [AdminAddr::HostPort(h, p), AdminAddr::Multiaddrs(vec![ma])] {
        let t = AdminTarget {
            addr,
            peer: peer_id_text(&peer),
            app_key: "admin-client-test".into(),
            profile: Profile::Pq,
        };
        assert_eq!(
            connect_admin(&t, &[9; 32], vec![]).await.err(),
            Some(ConnectError::PeerMismatch)
        );
    }
    close_node(&n);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Same as js/src/run.test.ts: no description of a built-in method names a PLANUNG id (BA4).
#[tokio::test(flavor = "multi_thread")]
async fn built_in_descriptions_without_planung_ids() {
    let dir = temp_dir("describe");
    std::fs::write(dir.join("node.seed"), "08".repeat(32)).unwrap();
    std::fs::write(
        dir.join("node.json"),
        r#"{"v": 1, "seed": "node.seed", "appKey": "admin-client-test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "invite": {"groups": ["g"]}}"#,
    )
    .unwrap();
    let n = run_node(&dir.join("node.json"), RunOptions::default())
        .await
        .unwrap();
    let local = local_target(&dir.join("node.json")).unwrap().unwrap();
    let c = connect_admin(&local, &[9u8; 32], vec![]).await.unwrap();
    let d = alligator::rpc::describe(&c).await.unwrap();
    for m in ["node.conn.hold", "node.invite.renew", "admin.invites.lost"] {
        assert!(map_get(&d, m).is_some(), "{m} in $describe");
    }
    fn walk(v: &Value, out: &mut Vec<String>) {
        match v {
            Value::Map(m) => {
                for (k, x) in m {
                    match (k, x) {
                        (Value::Text(k), Value::Text(s)) if k == "desc" => out.push(s.clone()),
                        _ => walk(x, out),
                    }
                }
            }
            Value::Array(a) => a.iter().for_each(|x| walk(x, out)),
            _ => {}
        }
    }
    let mut descs = Vec::new();
    walk(&d, &mut descs);
    assert!(descs.len() > 40, "{} descriptions", descs.len());
    let planung = |s: &str| {
        s.contains("PLANUNG")
            || s.match_indices('(').any(|(i, _)| {
                let rest = &s[i + 1..];
                let letters = rest.chars().take_while(|c| c.is_ascii_uppercase()).count();
                (2..=3).contains(&letters)
                    && rest[letters..].starts_with(|c: char| c.is_ascii_digit())
            })
    };
    let found: Vec<&String> = descs.iter().filter(|s| planung(s)).collect();
    assert!(found.is_empty(), "{found:?}");
    close_rpc(&c);
    close_node(&n);
    let _ = std::fs::remove_dir_all(&dir);
}
