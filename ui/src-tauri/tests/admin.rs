//! Rust part of the app without Tauri (PLANUNG 61, step 5.1): targets from the UI's input, own
//! identity, connecting, calling and `$describe` against a node started with `run_node`.

use alligator::cbor::Value;
use alligator::run::{RunOptions, close_node, run_node};
use alligator_ui::admin::*;
use std::path::PathBuf;

fn temp_dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("alligator-ui-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// `, "local": …` for node.json: on Windows a pipe of this test process. The default
/// `\\.\pipe\alligator-<peer-id>` follows from the fixed seed and is the same in every process,
/// so a second run of these tests at the same time (another checkout, another session) holds
/// the name and `run_node` fails at once (PLANUNG OF1). Elsewhere `node.sock` next to node.json,
/// as by default.
fn local(name: &str) -> String {
    if cfg!(windows) {
        let pipe = format!(r"\\.\pipe\alligator-ui-test-{name}-{}", std::process::id());
        format!(r#", "local": {}"#, serde_json::Value::from(pipe))
    } else {
        String::new()
    }
}

fn network(
    ticket: Option<&str>,
    peer: Option<&str>,
    addr: Option<&str>,
    app_key: &str,
) -> TargetInput {
    serde_json::from_value(serde_json::json!({
        "kind": "network", "ticket": ticket, "peer": peer, "addr": addr, "appKey": app_key, "tokens": []
    }))
    .unwrap()
}

#[test]
fn target_input_errors() {
    let code = |i: &TargetInput| resolve(i).err().map(|e| e.code);
    assert_eq!(
        code(&network(None, None, None, " ")).as_deref(),
        Some("appKeyMissing")
    );
    assert_eq!(
        code(&network(None, None, None, "k")).as_deref(),
        Some("targetMissing")
    );
    assert_eq!(
        code(&network(Some("alg1xx"), None, None, "k")).as_deref(),
        Some("ticketInvalid")
    );
    assert_eq!(
        code(&network(None, Some("p"), Some("nohost"), "k")).as_deref(),
        Some("address")
    );
    let local: TargetInput =
        serde_json::from_str(r#"{"kind":"local","node":"does/not/exist.json"}"#).unwrap();
    assert_eq!(code(&local).as_deref(), Some("nodeConfig"));
    // a path that no Unix socket can have (PLANUNG CI24)
    if cfg!(unix) {
        let base = std::env::temp_dir().join(format!("alg-ui-long-{}", std::process::id()));
        let dir = base.join("n".repeat(110));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("node.seed"), "07".repeat(32)).unwrap();
        let cfg = r#"{"v": 1, "seed": "node.seed", "appKey": "k", "profile": "classic"}"#;
        std::fs::write(dir.join("node.json"), cfg).unwrap();
        let long = serde_json::json!({"kind": "local", "node": dir.join("node.json")});
        let e = resolve(&serde_json::from_value(long).unwrap()).err();
        std::fs::remove_dir_all(&base).unwrap();
        assert_eq!(e.unwrap().code, "localPathLong");
    }
    let tokens: TargetInput = serde_json::from_value(serde_json::json!({
        "kind": "network", "peer": "p", "addr": "127.0.0.1:1", "appKey": "k", "tokens": ["missing.token"]
    }))
    .unwrap();
    let e = resolve(&tokens).err().unwrap();
    assert_eq!(e.code, "tokenFile");
    assert_eq!(e.params["path"], "missing.token");
}

/// JSON has no bytes: inside a list or a struct the description says where they are.
#[test]
fn bytes_inside_the_arguments_of_a_call() {
    use alligator::admin_client::parse_arg;
    use alligator_ui::call_args::fit_args;
    let fit = |method: &str, args: &[&str]| {
        let args = args.iter().map(|a| parse_arg(a).unwrap()).collect();
        fit_args(method, args)
    };
    let text = |s: &str| Value::Text(s.into());
    let bytes = |b: &[u8]| Value::Bytes(b.to_vec());
    assert_eq!(
        fit(
            "admin.key.renew",
            &[r#"{"later":true,"out":["hex:0102","b"]}"#]
        ),
        [Value::Map(vec![
            (text("later"), Value::Bool(true)),
            (text("out"), Value::Array(vec![bytes(&[1, 2]), text("b")])),
        ])]
    );
    // a text stays one: where a text belongs, and in a method whose description the app does not know
    let groups = r#"["hex:0102"]"#;
    assert_eq!(
        fit("admin.groups.set", &["\"hex:01\"", groups, "[]"])[..2],
        [text("hex:01"), Value::Array(vec![text("hex:0102")])]
    );
    assert_eq!(
        fit("chat.send", &[groups]),
        [Value::Array(vec![text("hex:0102")])]
    );
    // no such place, too many arguments, no hex: the node says what is wrong
    let odd = [r#"{"out":"hex:01","x":["hex:01"]}"#, "\"hex:01\""];
    assert_eq!(
        fit("admin.key.renew", &odd),
        odd.map(|a| parse_arg(a).unwrap())
    );
    let zz = r#"{"out":["hex:zz"]}"#;
    assert_eq!(fit("admin.key.renew", &[zz]), [parse_arg(zz).unwrap()]);
}

#[test]
fn identity_is_created_once() {
    let dir = temp_dir("identity");
    let a = load_identity(&dir.join("app")).unwrap();
    let b = load_identity(&dir.join("app")).unwrap();
    assert_eq!(a, b);
    // one identity, one peer ID per profile
    let pq = own_peer(&a, alligator::identity::Profile::Pq);
    let classic = own_peer(&a, alligator::identity::Profile::Classic);
    assert!(pq.len() > 20 && classic.len() > 20);
    assert_ne!(pq, classic);
    std::fs::write(dir.join("bad").join("identity.seed"), "xyz").unwrap_or_else(|_| {
        std::fs::create_dir_all(dir.join("bad")).unwrap();
        std::fs::write(dir.join("bad").join("identity.seed"), "xyz").unwrap();
    });
    assert_eq!(
        load_identity(&dir.join("bad")).unwrap_err().code,
        "identity"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn connect_call_describe() {
    let dir = temp_dir("connect");
    std::fs::write(dir.join("node.seed"), "22".repeat(32)).unwrap();
    std::fs::write(
        dir.join("node.json"),
        format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "ui-test", "profile": "pq", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false{}}}"#,
            local("connect")
        ),
    )
    .unwrap();
    let n = run_node(&dir.join("node.json"), RunOptions::default())
        .await
        .unwrap();
    let c = create_connections([3u8; 32]);

    let input: TargetInput = serde_json::from_value(serde_json::json!({
        "kind": "local", "node": dir.join("node.json").to_string_lossy()
    }))
    .unwrap();
    let info: serde_json::Value =
        serde_json::from_str(&connect(&c, &input).await.unwrap()).unwrap();
    assert_eq!(info["peer"], n.peer.as_str());
    assert_eq!(info["kind"], "local");
    assert_eq!(info["status"]["profile"], "pq");
    let id = info["id"].as_u64().unwrap() as u32;

    // a mistyped peer ID: unreadable, or (profile pq) readable but of no such node
    let other = |peer: String| network(None, Some(&peer), Some(&n.addresses[0]), "ui-test");
    let short = other(n.peer[..n.peer.len() - 1].to_string());
    assert_eq!(connect(&c, &short).await.unwrap_err().code, "peerInvalid");
    let mut typo = alligator::identity::parse_peer_id_text(&n.peer).unwrap();
    typo.0[50] ^= 1;
    let e = connect(&c, &other(alligator::identity::peer_id_text(&typo)))
        .await
        .unwrap_err();
    assert_eq!(
        (e.code.as_str(), e.params["to"].as_str()),
        ("peerMismatch", n.addresses[0].as_str())
    );

    // calls with arguments as typed in the UI
    let roots: serde_json::Value =
        serde_json::from_str(&call(&c, id, "admin.roots.ls", &[]).await.unwrap()).unwrap();
    assert!(roots.is_array());
    let e = call(&c, id, "admin.status", &["hex:zz".into()])
        .await
        .unwrap_err();
    assert_eq!(e.code, "invalidArg");
    let e = call(&c, id, "no.such.method", &[]).await.unwrap_err();
    assert_eq!(e.code, "callFailed");
    assert_eq!(e.params["method"], "no.such.method");

    let methods: serde_json::Value =
        serde_json::from_str(&describe(&c, id, "").await.unwrap()).unwrap();
    assert!(
        methods
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["name"] == "admin.peers" && m["kind"] == 2)
    );

    disconnect(&c, id).await;
    assert_eq!(
        call(&c, id, "admin.status", &[]).await.unwrap_err().code,
        "unknownConnection"
    );

    // over the network without a token: the closed node closes the connection while admitting
    let network_input: TargetInput = serde_json::from_value(serde_json::json!({
        "kind": "network", "peer": n.peer, "addr": n.addresses[0], "appKey": "ui-test", "profile": "pq", "tokens": []
    }))
    .unwrap();
    // reported as "not admitted" with the target, not as a bare 502 (SPEC 11)
    let e = connect(&c, &network_input).await.unwrap_err();
    assert_eq!(e.code, "notAdmitted");
    assert!(!e.params["to"].is_empty(), "{:?}", e.params);

    close_all(&c).await;
    close_node(&n);
    let _ = std::fs::remove_dir_all(&dir);
}

/// The app ends right after `close_all`: over QUIC the node must have learned it by then, as the system
/// does not tell it (SPEC 3.2). The app has a runtime of its own here, which ends like its process.
#[test]
fn a_node_reached_over_quic_learns_that_the_app_ends() {
    let dir = temp_dir("quic");
    std::fs::write(dir.join("node.seed"), "23".repeat(32)).unwrap();
    let json = format!(
        r#"{{"v": 1, "seed": "node.seed", "appKey": "ui-test", "profile": "classic", "mode": "open", "listen": ["/ip4/127.0.0.1/udp/0/quic-v1"], "mdns": false{}}}"#,
        local("quic")
    );
    std::fs::write(dir.join("node.json"), json).unwrap();
    let runtime = || tokio::runtime::Runtime::new().unwrap();
    let (node, app) = (runtime(), runtime());
    let n = node
        .block_on(run_node(&dir.join("node.json"), RunOptions::default()))
        .unwrap();
    let port = n.quic[0].rsplit(':').next().unwrap();
    let addr = format!("/ip4/127.0.0.1/udp/{port}/quic-v1");

    let watch = create_connections([5u8; 32]);
    let own: TargetInput = serde_json::from_value(serde_json::json!({
        "kind": "local", "node": dir.join("node.json").to_string_lossy()
    }))
    .unwrap();
    let info = |text: String| serde_json::from_str::<serde_json::Value>(&text).unwrap();
    let id = info(node.block_on(connect(&watch, &own)).unwrap())["id"]
        .as_u64()
        .unwrap() as u32;
    let connections = || {
        let status = node.block_on(call(&watch, id, "admin.status", &[]));
        info(status.unwrap())["connections"].as_u64().unwrap()
    };
    assert_eq!(connections(), 1);

    let c = create_connections([3u8; 32]);
    let target: TargetInput = serde_json::from_value(serde_json::json!({
        "kind": "network", "peer": n.peer, "addr": addr, "appKey": "ui-test", "profile": "classic"
    }))
    .unwrap();
    app.block_on(connect(&c, &target)).unwrap();
    assert_eq!(connections(), 2);
    app.block_on(close_all(&c));
    app.shutdown_background();
    let end = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while connections() > 1 {
        assert!(
            std::time::Instant::now() < end,
            "the node still has the app"
        );
        std::thread::sleep(std::time::Duration::from_millis(50));
    }

    node.block_on(close_all(&watch));
    close_node(&n);
    drop(node);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A local node with `"load": true` and a method `who` that answers `name`.
async fn load_node(seed: u8, name: &'static str) -> (alligator::run::RunningNode, PathBuf) {
    use alligator::ServiceMethod;
    use alligator::cbor::Value;
    use alligator::rpc::{Call, handler};
    let dir = temp_dir(&format!("balance-{name}"));
    std::fs::write(dir.join("node.seed"), format!("{seed:02x}").repeat(32)).unwrap();
    std::fs::write(
        dir.join("node.json"),
        format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "ui-test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "load": true{}}}"#,
            local(&format!("balance-{name}"))
        ),
    )
    .unwrap();
    let methods = vec![ServiceMethod {
        name: "who".into(),
        id: 8,
        describe: None,
        handler: handler(move |_c: Call| async move { Ok(Value::Text(name.into())) }),
    }];
    let n = run_node(
        &dir.join("node.json"),
        RunOptions {
            methods,
            ..RunOptions::default()
        },
    )
    .await
    .unwrap();
    (n, dir)
}

#[tokio::test(flavor = "multi_thread")]
async fn candidates_and_balanced_call() {
    let (a, da) = load_node(0x31, "a").await;
    let (b, db) = load_node(0x32, "b").await;
    let c = create_connections([4u8; 32]);
    let mut ids = Vec::new();
    for d in [&da, &db] {
        let input: TargetInput = serde_json::from_value(serde_json::json!({
            "kind": "local", "node": d.join("node.json").to_string_lossy()
        }))
        .unwrap();
        let info: serde_json::Value =
            serde_json::from_str(&connect(&c, &input).await.unwrap()).unwrap();
        ids.push(info["id"].as_u64().unwrap());
    }
    // both rank, with load from node.load.watch and their handle
    let r: serde_json::Value =
        serde_json::from_str(&candidates(&c, "who", 0, None).await.unwrap()).unwrap();
    let ranked = r["ranked"].as_array().unwrap();
    assert_eq!(ranked.len(), 2, "{r}");
    let mut got: Vec<u64> = ranked.iter().map(|x| x["id"].as_u64().unwrap()).collect();
    got.sort();
    assert_eq!(got, ids);
    for x in ranked {
        assert_eq!(x["tier"], 0, "{x}");
        assert_eq!(x["state"], "ok");
        assert_eq!(x["load"]["max"], 64, "{x}");
    }
    assert!(r["excluded"].as_array().unwrap().is_empty());
    // a need nobody meets: both left out with the reason
    let must = r#"{"must": {"gpu": {"vram": 999999}}}"#;
    let r: serde_json::Value =
        serde_json::from_str(&candidates(&c, "who", 0, Some(must)).await.unwrap()).unwrap();
    assert!(r["ranked"].as_array().unwrap().is_empty(), "{r}");
    assert!(
        r["excluded"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["reason"] == "must"),
        "{r}"
    );
    assert_eq!(
        candidates(&c, "who", 0, Some("{nope"))
            .await
            .unwrap_err()
            .code,
        "invalidArg"
    );
    // round robin: each answer names its node
    let mut seen = Vec::new();
    for _ in 0..4 {
        let v: serde_json::Value = serde_json::from_str(
            &balanced_call(&c, "who", &[], None, Some("roundRobin".into()), None)
                .await
                .unwrap(),
        )
        .unwrap();
        let id = v["id"].as_u64().unwrap();
        let want = if id == ids[0] { "a" } else { "b" };
        assert_eq!(v["value"], want, "{v}");
        let peer = if id == ids[0] { &a.peer } else { &b.peer };
        assert_eq!(v["peer"], peer.as_str());
        seen.push(want);
    }
    seen.sort();
    assert_eq!(seen, ["a", "a", "b", "b"]);
    let e = balanced_call(&c, "who", &[], Some(must), None, None)
        .await
        .unwrap_err();
    assert_eq!(e.code, "callFailed");
    assert_eq!(e.params["code"], "503");
    close_all(&c).await;
    close_node(&a);
    close_node(&b);
    let _ = std::fs::remove_dir_all(&da);
    let _ = std::fs::remove_dir_all(&db);
}

/// A local node with an own token for `zone` from the root with seed 7 in `held/` (4e.6).
async fn zone_node(
    seed: u8,
    name: &'static str,
    zone: &str,
) -> (alligator::run::RunningNode, PathBuf) {
    use alligator::ServiceMethod;
    use alligator::cbor::Value;
    use alligator::identity::{Profile, create_identity};
    use alligator::issue::{Grant, create_root, issue_token};
    use alligator::rpc::{Call, handler};
    let dir = temp_dir(&format!("zone-{name}"));
    std::fs::write(dir.join("node.seed"), format!("{seed:02x}").repeat(32)).unwrap();
    let root = create_root(&[7u8; 32], Profile::Classic).unwrap();
    std::fs::write(
        dir.join("node.json"),
        format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "ui-test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "roots": ["{}"]{}}}"#,
            alligator::roots::root_id_text(&root.root_id),
            local(&format!("zone-{name}"))
        ),
    )
    .unwrap();
    let holder = create_identity(&[seed; 32], Profile::Classic)
        .unwrap()
        .peer_id;
    let t = issue_token(
        &root,
        &Grant {
            holder: holder.0,
            groups: vec![zone.to_string()],
            expires: Some(4_000_000_000),
            ..Default::default()
        },
    )
    .unwrap();
    alligator::node::save_held(&alligator::node::held_dir(&dir.join("node.json")), &t).unwrap();
    let methods = vec![ServiceMethod {
        name: "who".into(),
        id: 8,
        describe: None,
        handler: handler(move |_c: Call| async move { Ok(Value::Text(name.into())) }),
    }];
    let n = run_node(
        &dir.join("node.json"),
        RunOptions {
            methods,
            ..RunOptions::default()
        },
    )
    .await
    .unwrap();
    (n, dir)
}

#[tokio::test(flavor = "multi_thread")]
async fn zones_in_candidates_and_balanced_call() {
    use alligator::identity::Profile;
    use alligator::issue::create_root;
    use alligator::roots::root_id_text;
    let (a, da) = zone_node(0x41, "ch", "zone:ch").await;
    let (b, db) = zone_node(0x42, "us", "zone:us").await;
    let c = create_connections([4u8; 32]);
    // the roots the app signs with: set before connecting (UI: signing.knownRoots)
    let root = create_root(&[7u8; 32], Profile::Classic).unwrap();
    assert_eq!(
        set_group_roots(&c, &[root_id_text(&root.root_id), "broken".into()]),
        1
    );
    for d in [&da, &db] {
        let input: TargetInput = serde_json::from_value(serde_json::json!({
            "kind": "local", "node": d.join("node.json").to_string_lossy()
        }))
        .unwrap();
        let info: serde_json::Value =
            serde_json::from_str(&connect(&c, &input).await.unwrap()).unwrap();
        // the overview shows the zones of the node's own tokens
        assert_eq!(
            info["status"]["groups"].as_array().unwrap().len(),
            1,
            "{info}"
        );
    }
    let r: serde_json::Value =
        serde_json::from_str(&candidates(&c, "who", 0, None).await.unwrap()).unwrap();
    let mut zones: Vec<String> = r["ranked"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["groups"][0].as_str().unwrap_or("?").to_string())
        .collect();
    zones.sort();
    assert_eq!(zones, ["zone:ch", "zone:us"], "{r}");
    let must = r#"{"must": {"groups": [["zone:ch"]]}}"#;
    let r: serde_json::Value =
        serde_json::from_str(&candidates(&c, "who", 0, Some(must)).await.unwrap()).unwrap();
    assert_eq!(r["ranked"].as_array().unwrap().len(), 1, "{r}");
    assert_eq!(r["excluded"][0]["reason"], "groups", "{r}");
    for _ in 0..3 {
        let v: serde_json::Value = serde_json::from_str(
            &balanced_call(&c, "who", &[], Some(must), None, None)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(v["value"], "ch", "{v}");
        assert_eq!(v["peer"], a.peer.as_str());
    }
    // without the root: unknown roots confirm nothing, new connections show no zones
    set_group_roots(&c, &[]);
    let e = balanced_call(&c, "who", &[], Some(must), None, None)
        .await
        .unwrap_err();
    assert_eq!(e.params["code"], "503", "{e:?}");
    close_all(&c).await;
    close_node(&a);
    close_node(&b);
    let _ = std::fs::remove_dir_all(&da);
    let _ = std::fs::remove_dir_all(&db);
}

/// Events of a stream collected for the test.
fn collector() -> (
    std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>,
    impl Fn(String) + Send + Sync + 'static,
) {
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let s = seen.clone();
    (seen, move |e: String| {
        s.lock().unwrap().push(serde_json::from_str(&e).unwrap())
    })
}

async fn wait_for(
    seen: &std::sync::Mutex<Vec<serde_json::Value>>,
    ok: impl Fn(&[serde_json::Value]) -> bool,
) {
    for _ in 0..100 {
        if ok(&seen.lock().unwrap()) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("events: {:?}", seen.lock().unwrap());
}

#[tokio::test(flavor = "multi_thread")]
async fn streams_and_admin_ops() {
    use alligator::identity::{Profile, parse_peer_id_text};
    use alligator::issue::{Grant, create_root, issue_token};
    use alligator::roots::{root_id_text, token_text};

    let dir = temp_dir("streams");
    std::fs::write(dir.join("node.seed"), "44".repeat(32)).unwrap();
    std::fs::write(
        dir.join("node.json"),
        format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "ui-test", "profile": "pq", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false{}}}"#,
            local("streams")
        ),
    )
    .unwrap();
    let n = run_node(&dir.join("node.json"), RunOptions::default())
        .await
        .unwrap();
    let c = create_connections([5u8; 32]);
    let input: TargetInput = serde_json::from_value(serde_json::json!({
        "kind": "local", "node": dir.join("node.json").to_string_lossy()
    }))
    .unwrap();
    let info: serde_json::Value =
        serde_json::from_str(&connect(&c, &input).await.unwrap()).unwrap();
    let id = info["id"].as_u64().unwrap() as u32;

    // live peers: the own connection first, keys in the node's order; closing cancels
    let (seen, sink) = collector();
    let sid = open_stream(&c, id, "admin.peers", &["true".into()], sink)
        .await
        .unwrap();
    wait_for(&seen, |e| !e.is_empty()).await;
    let first = seen.lock().unwrap()[0]["item"].clone();
    assert_eq!(first["direction"], "in");
    let keys: Vec<&String> = first.as_object().unwrap().keys().collect();
    assert_eq!(keys.len(), 8); // with via and keep (connection manager, 4f.2) and transport (QU4.5)
    assert_eq!(first["transport"], "local");
    assert_eq!(open_streams(&c).await, 1);
    close_stream(&c, sid).await;
    assert_eq!(open_streams(&c).await, 0);

    // log without live: items, then the end with the count
    let (seen, sink) = collector();
    open_stream(&c, id, "admin.log", &["0".into(), "false".into()], sink)
        .await
        .unwrap();
    wait_for(&seen, |e| e.last().is_some_and(|x| x.get("end").is_some())).await;
    wait_for(&seen, |_| true).await;
    for _ in 0..20 {
        if open_streams(&c).await == 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(open_streams(&c).await, 0);

    // errors arrive as the last event
    let (seen, sink) = collector();
    open_stream(&c, id, "admin.log", &["\"x\"".into()], sink)
        .await
        .unwrap();
    wait_for(&seen, |e| {
        e.last().is_some_and(|x| x.get("error").is_some())
    })
    .await;
    assert_eq!(
        seen.lock().unwrap().last().unwrap()["error"]["code"],
        "callFailed"
    );

    // roots in text form, also from a file
    let root = create_root(&[9u8; 32], Profile::Pq).unwrap();
    let root_text = root_id_text(&root.root_id);
    std::fs::write(dir.join("root.root.id"), format!("{root_text}\n")).unwrap();
    admin_op(
        &c,
        id,
        "roots.add",
        &[
            dir.join("root.root.id").to_string_lossy().into(),
            root.mldsa
                .as_ref()
                .unwrap()
                .public_key
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect(),
        ],
    )
    .await
    .unwrap();
    let roots: Vec<String> =
        serde_json::from_str(&admin_op(&c, id, "roots.ls", &[]).await.unwrap()).unwrap();
    assert_eq!(roots, vec![root_text.clone()]);
    // scopes (PLANUNG BR10, BR11): set, show, unrestricted again; a wrong scope is the node's 400
    admin_op(
        &c,
        id,
        "roots.scope",
        &[root_text.clone(), r#"{"prefixes": ["compute."]}"#.into()],
    )
    .await
    .unwrap();
    let info: serde_json::Value =
        serde_json::from_str(&admin_op(&c, id, "roots.info", &[]).await.unwrap()).unwrap();
    assert_eq!(
        info,
        serde_json::json!([{"id": root_text, "scope": {"prefixes": ["compute."], "groups": []}}])
    );
    admin_op(&c, id, "roots.scope", &[root_text.clone(), "null".into()])
        .await
        .unwrap();
    let info: serde_json::Value =
        serde_json::from_str(&admin_op(&c, id, "roots.info", &[]).await.unwrap()).unwrap();
    assert_eq!(info, serde_json::json!([{"id": root_text}]));
    assert_eq!(
        admin_op(
            &c,
            id,
            "roots.scope",
            &[root_text.clone(), r#"{"prefixes": ["a b"]}"#.into()]
        )
        .await
        .unwrap_err()
        .code,
        "callFailed"
    );
    assert_eq!(
        admin_op(&c, id, "roots.scope", &[root_text.clone(), "{".into()])
            .await
            .unwrap_err()
            .code,
        "invalidArg"
    );
    assert_eq!(
        admin_op(&c, id, "roots.add", &["nonsense".into()])
            .await
            .unwrap_err()
            .code,
        "invalidArg"
    );

    // token from a file, then listed by token-ref
    // tokens.put keeps tokens the node itself presents: the holder is the node
    let node_peer = parse_peer_id_text(&n.peer).unwrap();
    let token = issue_token(
        &root,
        &Grant {
            holder: node_peer.0.clone(),
            rights: vec!["echo".into()],
            prefixes: vec![],
            groups: vec![],
            expires: Some(4_000_000_000),
        },
    )
    .unwrap();
    std::fs::write(dir.join("me.token"), token_text(&token)).unwrap();
    let r: String = serde_json::from_str(
        &admin_op(
            &c,
            id,
            "tokens.put",
            &[dir.join("me.token").to_string_lossy().into()],
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert!(r.starts_with("hex:"));
    let refs: Vec<String> =
        serde_json::from_str(&call(&c, id, "admin.tokens.ls", &[]).await.unwrap()).unwrap();
    assert_eq!(refs, vec![r]);

    // a zone from a master key the node does not trust (ZBB3): only with the ID of that key
    let other = create_root(&[11u8; 32], Profile::Pq).unwrap();
    let zone = Grant {
        holder: node_peer.0.clone(),
        rights: vec![],
        prefixes: vec![],
        groups: vec!["zone:ch".into()],
        expires: Some(4_000_000_000),
    };
    let mut args = vec![token_text(&issue_token(&other, &zone).unwrap())];
    assert_eq!(
        admin_op(&c, id, "tokens.put", &args)
            .await
            .unwrap_err()
            .code,
        "callFailed"
    );
    args.push(root_id_text(&other.root_id));
    let held = admin_op(&c, id, "tokens.put", &args).await.unwrap();
    let refs: Vec<String> =
        serde_json::from_str(&call(&c, id, "admin.tokens.ls", &[]).await.unwrap()).unwrap();
    assert!(refs.len() == 2 && refs.contains(&serde_json::from_str(&held).unwrap()));
    // the status names only groups the node can check with its own roots (SPEC 11.1)
    let status: serde_json::Value =
        serde_json::from_str(&call(&c, id, "admin.status", &[]).await.unwrap()).unwrap();
    assert_eq!(status["groups"], serde_json::json!([]));

    // export for a peer ID; unknown operations and files
    let export: serde_json::Value = serde_json::from_str(
        &admin_op(&c, id, "privacy.export", std::slice::from_ref(&n.peer))
            .await
            .unwrap(),
    )
    .unwrap();
    // the peer ID as it was typed, not as hex
    assert_eq!(export["peer-id"], serde_json::Value::String(n.peer.clone()));
    assert_eq!(
        admin_op(&c, id, "privacy.export", &["x".into()])
            .await
            .unwrap_err()
            .code,
        "peerInvalid"
    );
    assert_eq!(
        admin_op(&c, id, "revocations.put", &["missing.rev".into()])
            .await
            .unwrap_err()
            .code,
        "fileUnreadable"
    );
    assert_eq!(
        admin_op(&c, id, "status", &[]).await.unwrap_err().code,
        "unknownOp"
    );

    // disconnecting ends the open streams of that connection
    let (_seen, sink) = collector();
    open_stream(&c, id, "admin.peers", &["true".into()], sink)
        .await
        .unwrap();
    disconnect(&c, id).await;
    assert_eq!(open_streams(&c).await, 0);

    close_all(&c).await;
    close_node(&n);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Files over streams (SPEC 5: a value is at most ~64 KB, so files go in pieces): a file as input
/// of kind 1 and 3, byte items of kind 2 and 3 into a file; small files as one bytes value.
#[tokio::test]
async fn files_over_streams() {
    use alligator::cbor::Value;
    use alligator::manifest::{KIND_DUPLEX, KIND_INPUT, KIND_OUTPUT};
    use alligator::rpc::{
        Call, Input, Output, ServiceMethod, input_next, output_send, stream_handler,
    };

    let dir = temp_dir("files");
    std::fs::write(dir.join("node.seed"), "45".repeat(32)).unwrap();
    std::fs::write(
        dir.join("node.json"),
        format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "ui-test", "profile": "pq", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false{}}}"#,
            local("files")
        ),
    )
    .unwrap();
    let as_u64 = |v: &Value| match v {
        Value::Int(i) => *i as u64,
        _ => 0,
    };
    let methods = vec![
        // counts the bytes it gets
        ServiceMethod {
            name: "upload".into(),
            id: 8,
            describe: None,
            handler: stream_handler(
                KIND_INPUT,
                |_c: Call, input: Input, _o: Output| async move {
                    let mut n = 0i128;
                    while let Some(v) = input_next(&input).await? {
                        if let Value::Bytes(b) = v {
                            n += b.len() as i128;
                        }
                    }
                    Ok(Value::Int(n))
                },
            ),
        },
        // sends every piece back
        ServiceMethod {
            name: "mirror".into(),
            id: 9,
            describe: None,
            handler: stream_handler(
                KIND_DUPLEX,
                |_c: Call, input: Input, out: Output| async move {
                    let mut items = 0i128;
                    while let Some(v) = input_next(&input).await? {
                        output_send(&out, v).await?;
                        items += 1;
                    }
                    Ok(Value::Int(items))
                },
            ),
        },
        // n bytes in pieces of 1000
        ServiceMethod {
            name: "download".into(),
            id: 10,
            describe: None,
            handler: stream_handler(
                KIND_OUTPUT,
                move |c: Call, _i: Input, out: Output| async move {
                    let n = c.args.first().map(as_u64).unwrap_or(0) as usize;
                    let all: Vec<u8> = (0..n).map(|i| (i % 251) as u8).collect();
                    for piece in all.chunks(1000) {
                        output_send(&out, Value::Bytes(piece.to_vec())).await?;
                    }
                    Ok(Value::Int(n as i128))
                },
            ),
        },
    ];
    let n = run_node(
        &dir.join("node.json"),
        RunOptions {
            methods,
            ..RunOptions::default()
        },
    )
    .await
    .unwrap();
    let c = create_connections([6u8; 32]);
    let input: TargetInput = serde_json::from_value(serde_json::json!({
        "kind": "local", "node": dir.join("node.json").to_string_lossy()
    }))
    .unwrap();
    let info: serde_json::Value =
        serde_json::from_str(&connect(&c, &input).await.unwrap()).unwrap();
    let id = info["id"].as_u64().unwrap() as u32;
    let data: Vec<u8> = (0..100_000u32).map(|i| (i * 7 % 256) as u8).collect();
    let file = dir.join("in.bin");
    std::fs::write(&file, &data).unwrap();
    let opts = |v: serde_json::Value| serde_json::from_value::<StreamOptions>(v).unwrap();
    let ended = |e: &[serde_json::Value]| {
        e.last()
            .is_some_and(|x| x.get("end").is_some() || x.get("error").is_some())
    };

    // kind 1: the file in pieces of 32 KB, progress in bytes, the node's result at the end
    let (seen, sink) = collector();
    open_stream_with(
        &c,
        id,
        "upload",
        &[],
        opts(serde_json::json!({"kind": 1, "inFile": file.to_string_lossy()})),
        sink,
    )
    .await
    .unwrap();
    wait_for(&seen, ended).await;
    let events = seen.lock().unwrap().clone();
    assert_eq!(events.last().unwrap()["end"], 100_000, "{events:?}");
    assert_eq!(events.iter().filter(|e| e.get("sent").is_some()).count(), 4);

    // kind 3: file in, pieces back into a file
    let back = dir.join("back.bin");
    let (seen, sink) = collector();
    open_stream_with(
        &c, id, "mirror", &[],
        opts(serde_json::json!({"kind": 3, "inFile": file.to_string_lossy(), "chunk": 10000, "outFile": back.to_string_lossy()})),
        sink,
    )
    .await
    .unwrap();
    wait_for(&seen, ended).await;
    assert_eq!(seen.lock().unwrap().last().unwrap()["end"], 10);
    assert_eq!(std::fs::read(&back).unwrap(), data);

    // kind 3 with items instead of a file; output as events
    let (seen, sink) = collector();
    open_stream_with(
        &c,
        id,
        "mirror",
        &[],
        opts(serde_json::json!({"kind": 3, "inItems": ["1", "\"a\"", "hex:00ff"]})),
        sink,
    )
    .await
    .unwrap();
    wait_for(&seen, ended).await;
    let items: Vec<serde_json::Value> = seen
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| e.get("item").cloned())
        .collect();
    assert_eq!(
        items,
        vec![
            serde_json::json!(1),
            serde_json::json!("a"),
            serde_json::json!("hex:00ff")
        ]
    );

    // kind 2 into a file
    let got = dir.join("got.bin");
    let (seen, sink) = collector();
    open_stream_with(
        &c,
        id,
        "download",
        &["5500".into()],
        opts(serde_json::json!({"outFile": got.to_string_lossy()})),
        sink,
    )
    .await
    .unwrap();
    wait_for(&seen, ended).await;
    let last_written = seen
        .lock()
        .unwrap()
        .iter()
        .rev()
        .find_map(|e| e.get("written").cloned());
    assert_eq!(last_written, Some(serde_json::json!(5500)));
    // the first bytes of a file, for the format check of the app
    let head: serde_json::Value =
        serde_json::from_str(&file_head(got.to_str().unwrap()).unwrap()).unwrap();
    assert_eq!(head["size"], 5500);
    assert_eq!(head["head"].as_str().unwrap().len(), 4 + 32);
    assert!(file_head("does-not-exist.bin").is_err());
    assert_eq!(
        std::fs::read(&got).unwrap(),
        (0..5500).map(|i| (i % 251) as u8).collect::<Vec<u8>>()
    );

    // a missing input file is an error event naming it
    let (seen, sink) = collector();
    open_stream_with(
        &c,
        id,
        "upload",
        &[],
        opts(serde_json::json!({"kind": 1, "inFile": dir.join("nope.bin").to_string_lossy()})),
        sink,
    )
    .await
    .unwrap();
    wait_for(&seen, ended).await;
    assert_eq!(
        seen.lock().unwrap().last().unwrap()["error"]["code"],
        "fileFailed"
    );

    // one bytes value: save and load; too big for a single value
    let small = dir.join("small.bin");
    assert_eq!(
        save_bytes(&small.to_string_lossy(), "hex:00ff10").unwrap(),
        3
    );
    assert_eq!(load_bytes(&small.to_string_lossy()).unwrap(), "hex:00ff10");
    assert_eq!(
        load_bytes(&file.to_string_lossy()).unwrap_err().code,
        "fileTooBig"
    );
    assert_eq!(
        save_bytes(&small.to_string_lossy(), "hex:0")
            .unwrap_err()
            .code,
        "invalidArg"
    );

    close_all(&c).await;
    close_node(&n);
    let _ = std::fs::remove_dir_all(&dir);
}
