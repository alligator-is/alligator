//! Rust part of the app without Tauri (PLANUNG 61, step 5.1): targets from the UI's input, own
//! identity, connecting, calling and `$describe` against a node started with `run_node`.

use alligator::run::{RunOptions, close_node, run_node};
use alligator_ui::admin::*;
use std::path::PathBuf;

fn temp_dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("alligator-ui-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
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
        Some("address")
    );
    assert_eq!(
        code(&network(None, Some("p"), Some("nohost"), "k")).as_deref(),
        Some("address")
    );
    let local: TargetInput =
        serde_json::from_str(r#"{"kind":"local","node":"does/not/exist.json"}"#).unwrap();
    assert_eq!(code(&local).as_deref(), Some("nodeConfig"));
    let tokens: TargetInput = serde_json::from_value(serde_json::json!({
        "kind": "network", "peer": "p", "addr": "127.0.0.1:1", "appKey": "k", "tokens": ["missing.token"]
    }))
    .unwrap();
    let e = resolve(&tokens).err().unwrap();
    assert_eq!(e.code, "tokenFile");
    assert_eq!(e.params["path"], "missing.token");
}

#[test]
fn identity_is_created_once() {
    let dir = temp_dir("identity");
    let a = load_identity(&dir.join("app")).unwrap();
    let b = load_identity(&dir.join("app")).unwrap();
    assert_eq!(a, b);
    assert!(own_peer(&a).len() > 20);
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
        r#"{"v": 1, "seed": "node.seed", "appKey": "ui-test", "profile": "pq", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false}"#,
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
        serde_json::from_str(&describe(&c, id).await.unwrap()).unwrap();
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
    let e = connect(&c, &network_input).await.unwrap_err();
    assert_eq!(e.code, "callFailed");
    assert_eq!(e.params["code"], "502");

    close_all(&c).await;
    close_node(&n);
    let _ = std::fs::remove_dir_all(&dir);
}
