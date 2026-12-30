//! Methods under an old and a new name (SPEC 7.3). Same as js/src/renamed.test.ts.

use alligator::admin_client::{Outdated, map_get, outdated};
use alligator::run::{RunOptions, RunningNode, close_node, node_conns, run_node};
use alligator::ticket::{Ticket, ticket_text};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use serde_json::{Value as J, json};
use std::path::PathBuf;

static ROOT: [u8; 32] = [7; 32];

fn vectors() -> J {
    let t = std::fs::read_to_string("../spec/vectors/schema.json").unwrap();
    serde_json::from_str(&t).unwrap()
}

fn method(name: &str, id: u64, describe: Option<Value>) -> ServiceMethod {
    ServiceMethod {
        name: name.into(),
        id,
        handler: handler(|c: Call| async move { Ok(Value::Text(c.method)) }),
        describe,
    }
}

#[test]
fn replaced_by_names_another_method_of_the_service() {
    for s in vectors()["services"].as_array().unwrap() {
        let methods = s["methods"].as_array().unwrap().iter().enumerate();
        let methods = methods.map(|(i, m)| {
            let d = Some(json_value(&m[1]));
            method(m[0].as_str().unwrap(), 8 + i as u64, d)
        });
        let got = match create_service(methods.collect()) {
            Ok(_) => None,
            Err(ManifestError::Schema(s)) => Some(s),
            Err(e) => panic!("{e}"),
        };
        assert_eq!(got.as_deref(), s["fault"].as_str(), "{}", s["name"]);
    }
}

#[test]
fn the_description_of_the_old_name() {
    for r in vectors()["renamed"].as_array().unwrap() {
        let now = method("shop.order.v2", 9, Some(json_value(&r["describe"])));
        let old = renamed_from(&now, "shop.order", 8);
        assert_eq!((old.name.as_str(), old.id), ("shop.order", 8));
        assert_eq!(
            encode_value(&old.describe.unwrap()).unwrap(),
            encode_value(&json_value(&r["old"])).unwrap(),
            "{}",
            r["name"]
        );
    }
    let old = renamed_from(&method("b", 9, None), "a", 8);
    assert_eq!(old.describe, Some(json_value(&json!({"replacedBy": "b"}))));
}

/// What a foreign node sends is not checked by its library: a tool shows only a name it can show.
#[test]
fn a_tool_shows_only_a_successor_the_node_has() {
    let methods = ["old", "new", "ne w", "n\u{202e}ew"].iter().enumerate();
    let methods: Vec<Method> = methods
        .map(|(i, name)| Method {
            name: name.to_string(),
            id: 8 + i as u64,
            kind: 0,
        })
        .collect();
    let of = |d: J| outdated(&methods, &json_value(&json!({"old": d})), "old");
    let new = Some(Outdated::ReplacedBy("new".into()));
    assert_eq!(of(json!({"replacedBy": "new"})), new);
    assert_eq!(of(json!({"replacedBy": "new", "deprecated": false})), new);
    for next in ["old", "other", "ne w", "n\u{202e}ew", ""] {
        assert_eq!(of(json!({"replacedBy": next})), None, "{next:?}");
        let both = json!({"replacedBy": next, "deprecated": true});
        assert_eq!(of(both), Some(Outdated::Ending), "{next:?}");
    }
    for d in [
        json!({}),
        json!({"replacedBy": ["new"]}),
        json!({"deprecated": "yes"}),
        json!(1),
    ] {
        assert_eq!(of(d.clone()), None, "{d}");
    }
    assert_eq!(outdated(&methods, &json_value(&json!({})), "old"), None);
}

struct Node {
    n: RunningNode,
    dir: PathBuf,
}

impl Drop for Node {
    fn drop(&mut self) {
        close_node(&self.n);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// A node with a token for the method `right` at every node of the root.
async fn start(own: u8, right: &str, methods: Vec<ServiceMethod>, peers: J) -> Node {
    let dir = std::env::temp_dir().join(format!("alg-renamed-{own}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("node.json");
    let peer = create_identity(&[own; 32], Profile::Classic)
        .unwrap()
        .peer_id;
    let code = format!("holder(hex:{}); right({right:?});", hex::encode(&peer.0));
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let token = Biscuit::builder().code(code.as_str()).unwrap();
    let token = TokenBundle {
        token: token.build(&key).unwrap().to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
        mandates: Vec::new(),
    };
    save_held(&held_dir(&path), &token).unwrap();
    let seed = format!("{}\n", format!("{own:02x}").repeat(32));
    std::fs::write(dir.join("node.seed"), seed).unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    let cfg = json!({"v": 1, "seed": "node.seed", "appKey": "renamed", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false,
        "connect": {"pkarr": false, "lookup": false}, "roots": [root_id_text(&root)],
        "limits": {"datalogTimeMs": 1000}, "peers": peers});
    std::fs::write(&path, cfg.to_string()).unwrap();
    let opts = RunOptions {
        methods,
        ..Default::default()
    };
    let n = run_node(&path, opts).await.unwrap();
    Node { n, dir }
}

#[tokio::test(flavor = "multi_thread")]
async fn both_names_each_with_its_own_right() {
    let desc = json_value(&json!({"desc": "orders"}));
    let order = method("shop.order.v2", 9, Some(desc.clone()));
    let old = renamed_from(&order, "shop.order", 8);
    let shop = start(1, "none", vec![order, old], json!({})).await;
    let port = shop.n.addresses[0].rsplit(':').next().unwrap();
    let at = ticket_text(&Ticket {
        peer_id: shop.n.peer_id.clone(),
        addrs: vec![parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap()],
        static_ek: None,
    });
    let peers = json!({"shop": at.unwrap()});
    let early = start(2, "shop.order", vec![], peers.clone()).await;
    let late = start(3, "shop.order.v2", vec![], peers).await;
    let o = BalanceOptions::default();
    for (n, may, not) in [
        (&early, "shop.order", "shop.order.v2"),
        (&late, "shop.order.v2", "shop.order"),
    ] {
        let v = named_call(&n.n, "shop", may, vec![], &o).await.unwrap();
        assert_eq!(v, Value::Text(may.into()));
        // the right for one name is none for the other
        let e = named_call(&n.n, "shop", not, vec![], &o).await.unwrap_err();
        assert_eq!(e.code, 403, "{not}: {e}");
    }
    let c = &node_conns(&early.n, &shop.n.peer_id)[0];
    let all = describe(c).await.unwrap();
    let old = json!({"desc": "orders", "replacedBy": "shop.order.v2"});
    assert_eq!(map_get(&all, "shop.order"), Some(&json_value(&old)));
    assert_eq!(map_get(&all, "shop.order.v2"), Some(&desc));
}
