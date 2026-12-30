//! Messages to contacts and own devices over a connection that is ending (PLANUNG CI39).

#[macro_use]
mod over;

use alligator::invites::sync_invites;
use alligator::*;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

over_quic![a_message_waits_for_a_connection_that_is_not_ending];

static CALLER: [u8; 32] = [1; 32];
static CONTACT: [u8; 32] = [2; 32];
static LOST: [u8; 32] = [7; 32];

fn handshake<'a>(seed: &'static [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

fn method(name: &str, id: u64, handler: Handler) -> ServiceMethod {
    ServiceMethod {
        name: name.into(),
        id,
        handler,
        describe: None,
    }
}

/// 421 is no refusal. Before, the contact never heard that a device was lost.
#[tokio::test]
async fn a_message_waits_for_a_connection_that_is_not_ending() {
    let contact = create_identity(&CONTACT, Profile::Classic).unwrap().peer_id;
    let lost = create_identity(&LOST, Profile::Classic).unwrap().peer_id;
    let refuse = Arc::new(AtomicBool::new(true));
    let got = Arc::new(Mutex::new(Vec::<Value>::new()));
    let (no, heard) = (refuse.clone(), got.clone());
    let service = create_service(vec![
        method(
            "node.invite.gone",
            77,
            handler(move |c: Call| {
                let r = if no.load(Ordering::Relaxed) {
                    Err(call_error(CODE_GOING_AWAY, None))
                } else {
                    heard.lock().unwrap().push(c.args[0].clone());
                    Ok(Value::Null)
                };
                async move { r }
            }),
        ),
        method(
            "wait",
            32,
            handler(|_: Call| async move {
                tokio::time::sleep(Duration::from_secs(60)).await;
                Ok(Value::Null)
            }),
        ),
    ])
    .unwrap();
    let addr = over::serve(
        service,
        NodeConfig {
            handshake: handshake(&CONTACT, None),
            accept: AcceptOptions {
                timeout: Duration::from_secs(10),
                failure_delay: Duration::ZERO,
            },
            hello: Hello::default(),
            limits: DEFAULT_LIMITS,
            rpc: Arc::new(RpcConfig::default),
            on_conn: None,
        },
    )
    .await;
    let dial = async || {
        let cfg = handshake(&CALLER, Some(&contact));
        let sc = over::connect(&addr, &cfg, &Hello::default()).await.unwrap();
        serve_rpc(sc, None, RpcConfig::default())
    };

    let dir = std::env::temp_dir().join(format!(
        "alligator-invite-sync-{}-{}",
        std::process::id(),
        addr.replace([':', '/'], "-")
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("invites")).unwrap();
    std::fs::write(dir.join("node.seed"), "01".repeat(32) + "\n").unwrap();
    std::fs::write(
        dir.join("node.json"),
        r#"{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "invite": {"groups": ["visitors"]}}"#,
    )
    .unwrap();
    let loaded = load_node_config(&dir.join("node.json")).unwrap();
    let setup = node_from_config(&loaded, 1_798_600_000_000).unwrap();
    let todo = InviteDevices {
        devices: vec![],
        gone: vec![(contact.0.clone(), lost.0.clone())],
    };
    save_invite_devices(&dir, &todo).unwrap();
    let waiting = || load_invite_devices(&dir).gone.len();

    let (old, fresh) = (dial().await, dial().await);
    // the $goaway of the contact crosses the message
    assert_eq!(sync_invites(&setup, std::slice::from_ref(&old)).await, 0);
    assert_eq!(waiting(), 1, "answered with 421");
    refuse.store(false, Ordering::Relaxed);

    let busy = old.clone(); // keeps it open
    tokio::spawn(async move {
        let _ = invoke(&busy, 32, vec![]).await;
    });
    while open_calls(&old) == 0 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    send_goaway(&old, GOAWAY_DUPLICATE);
    assert_eq!(sync_invites(&setup, std::slice::from_ref(&old)).await, 0);
    assert_eq!(waiting(), 1, "only one that ends");
    assert!(!rpc_closed(&old), "the old one is still open");
    assert_eq!(sync_invites(&setup, &[old.clone(), fresh.clone()]).await, 1);
    assert_eq!(waiting(), 0, "over the other one");
    assert_eq!(*got.lock().unwrap(), [Value::Bytes(lost.0.clone())]);
    close_rpc(&old);
    close_rpc(&fresh);
    let _ = std::fs::remove_dir_all(&dir);
}
