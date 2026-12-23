//! Tests: cargo test. A service and this app run in this process and talk over 127.0.0.1,
//! both with a folder of their own that is deleted at the end.

use super::*;
use std::time::{SystemTime, UNIX_EPOCH};

/// A new folder, deleted at the end.
struct Folder(PathBuf);

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn folder(name: &str) -> Folder {
    let dir = env::temp_dir().join(format!("my-app-{}-{name}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    Folder(dir)
}

/// Starts a service whose group `users` may call the same methods, and creates an invitation
/// from it.
async fn service(dir: &Path) -> (RunningNode, String) {
    let invite = InviteConfig {
        groups: vec!["users".into()],
        confirm: false,
    };
    let settings = json!({
        "v": 1, "seed": "node.seed", "appKey": "test", "listen": ["/ip4/127.0.0.1/tcp/0"],
        "access": "access.datalog", "invite": {"groups": ["users"]},
        "limits": {"datalogTimeMs": 1000}, // for a slow computer
    });
    write_json(&dir.join("node.json"), &settings).unwrap();
    let rights = r#"group_prefix("users", "my-app.");"#;
    fs::write(dir.join("access.datalog"), rights).unwrap();
    let options = RunOptions {
        methods: methods(),
        ..RunOptions::default()
    };
    let node = run_node(&dir.join("node.json"), options).await.unwrap();
    let port = node.addresses[0].rsplit(':').next().unwrap();
    let address = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap();
    let host = InviteHost {
        dir,
        config: Some(&invite),
        peer_id: &node.peer_id.0,
        app_key: "test",
    };
    let create = InviteCreate {
        groups: invite.groups.clone(),
        net: true,
        mutual: true,
        ..InviteCreate::default()
    };
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    let (_, text) = create_invite(&host, &[address], &create, now.as_secs(), None).unwrap();
    (node, text)
}

fn hello() -> Vec<Value> {
    vec![Value::Text("Hello".into())]
}

#[tokio::test]
async fn joins_calls_and_starts_again_without_the_invitation() {
    let (a, b) = (folder("service"), folder("app"));
    let (service, invitation) = service(&a.0).await;
    join_network(&b.0, &invitation, |_| {}).await.unwrap();
    let first = start_app(&b.0).await.unwrap();
    let answer = call_service(&first, "my-app.show", hello()).await;
    assert_eq!(answer.unwrap(), Value::Bool(true));
    stop_node(&first.node).await;

    let again = start_app(&b.0).await.unwrap();
    assert_eq!(again.node.peer, first.node.peer);
    let answer = call_service(&again, "my-app.show", hello()).await;
    assert_eq!(answer.unwrap(), Value::Bool(true));
    // nobody may call the app at first, not even the service
    let (app, options) = (&again.node.peer_id, ConnectOptions::default());
    let refused = node_call(&service, app, "my-app.show", hello(), &options).await;
    assert_eq!(refused.unwrap_err().code, CODE_FORBIDDEN);
    stop_node(&again.node).await;
    stop_node(&service).await;
}

#[tokio::test]
async fn an_invitation_counts_once() {
    let (a, b, c) = (folder("inviting"), folder("one"), folder("two"));
    let (service, invitation) = service(&a.0).await;
    join_network(&b.0, &invitation, |_| {}).await.unwrap();
    let refused = join_network(&c.0, &invitation, |_| {}).await;
    assert!(refused.unwrap_err().to_string().contains("refused"));
    stop_node(&service).await;
}
