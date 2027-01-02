//! Groups and zones (step 4e.6) like js/src/distribute.test.ts: only groups proven with tokens
//! of a root the caller trusts count; default `must` of the balancer, `trustGroupsFrom` of node
//! and balancer, connection without access, token put with `admin.tokens.put`.

use alligator::run::{RunOptions, RunningNode, close_node, run_node};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

const RIGHTS: &str = r#"right("work");"#;

fn id(seed: u8) -> PeerId {
    create_identity(&[seed; 32], Profile::Classic)
        .unwrap()
        .peer_id
}

fn root_of(seed: u8) -> Vec<u8> {
    let mut root = vec![0xed, 0x01];
    root.extend(
        SigningKey::from_bytes(&[seed; 32])
            .verifying_key()
            .as_bytes(),
    );
    root
}

/// Token of root `root` for the peer with seed `holder`.
fn token(root: u8, holder: u8, code: &str) -> TokenBundle {
    let h: String = id(holder).0.iter().map(|b| format!("{b:02x}")).collect();
    let key = PrivateKey::from_bytes(&[root; 32], Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder()
        .code(format!("holder(hex:{h}); {code}").as_str())
        .unwrap()
        .build(&key)
        .unwrap();
    TokenBundle {
        token: b.to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
        mandates: Vec::new(),
    }
}

struct Prov {
    n: RunningNode,
    dir: PathBuf,
}

impl Drop for Prov {
    fn drop(&mut self) {
        close_node(&self.n);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// A provider with own tokens in `held/`: `work` answers its name.
async fn provider(seed: u8, name: &'static str, held: &[TokenBundle]) -> Prov {
    let dir = std::env::temp_dir().join(format!("alligator-groups-{seed}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("node.seed"),
        format!("{}\n", format!("{seed:02x}").repeat(32)),
    )
    .unwrap();
    std::fs::write(
        dir.join("node.json"),
        format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "roots": ["{}"], "limits": {{"datalogTimeMs": 1000}}}}"#,
            root_id_text(&root_of(7))
        ),
    )
    .unwrap();
    for b in held {
        save_held(&held_dir(&dir.join("node.json")), b).unwrap();
    }
    let methods = vec![ServiceMethod {
        name: "work".into(),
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
    Prov { n, dir }
}

fn access(client: u8, roots: &[Vec<u8>]) -> Arc<Access> {
    let limits = AuthorizerLimits {
        time_ms: 1000,
        ..DEFAULT_AUTHORIZER_LIMITS
    };
    let az = new_authorizer(Profile::Classic, &id(client).0, roots, &[], limits, &[]).unwrap();
    create_access(
        az,
        true,
        create_token_store(None, 0).unwrap(),
        Duration::from_secs(10),
    )
}

async fn connect(p: &Prov, client: u8, a: Option<Arc<Access>>, code: &str) -> RpcConn {
    let tokens = vec![token(7, client, code)];
    let hello = Hello {
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let remote: &'static PeerId = Box::leak(Box::new(p.n.peer_id.clone()));
    let seed: &'static [u8; 32] = Box::leak(Box::new([client; 32]));
    let hs = HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote: Some(remote),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    };
    let sc = connect_hello(p.n.addresses[0].as_str(), &hs, &hello)
        .await
        .unwrap();
    serve_rpc(
        sc,
        None,
        RpcConfig {
            tokens,
            access: a,
            ..RpcConfig::default()
        },
    )
}

fn over(conns: Vec<RpcConn>) -> BalancerOptions {
    BalancerOptions {
        conns: Some(Arc::new(move || conns.clone())),
        no_watch: true,
        ..Default::default()
    }
}

fn groups(g: &[&[&str]]) -> Option<Vec<Vec<String>>> {
    Some(
        g.iter()
            .map(|one| one.iter().map(|s| s.to_string()).collect())
            .collect(),
    )
}

fn must(g: &[&[&str]]) -> BalanceOptions {
    BalanceOptions {
        needs: Some(Needs {
            must: Some(Requirement {
                groups: groups(g),
                ..Default::default()
            }),
            ..Default::default()
        }),
        ..Default::default()
    }
}

async fn work(b: &Balancer, o: &BalanceOptions) -> Result<String, CallError> {
    balanced_call(b, "work", vec![], o).await.map(|v| match v {
        Value::Text(t) => t,
        other => format!("{other:?}"),
    })
}

#[tokio::test]
async fn groups_only_from_trusted_tokens() {
    let ps = vec![
        provider(31, "ch", &[token(7, 31, r#"group("zone:ch");"#)]).await,
        provider(
            32,
            "eu",
            &[token(
                7,
                32,
                r#"group("zone:eu"); group("org:klinik-nord");"#,
            )],
        )
        .await,
        provider(33, "none", &[]).await,
        provider(34, "foreign", &[token(8, 34, r#"group("zone:ch");"#)]).await,
    ];
    let a = access(5, &[root_of(7), root_of(8)]);
    set_trust_groups_from(&a, Some(vec![root_of(7)]));
    let mut conns = Vec::new();
    for p in &ps {
        conns.push(connect(p, 5, Some(a.clone()), RIGHTS).await);
    }
    let b = create_balancer(over(conns.clone()));
    for _ in 0..4 {
        assert_eq!(work(&b, &must(&[&["zone:ch"]])).await.unwrap(), "ch");
    }
    let needs = Needs {
        must: Some(Requirement {
            groups: groups(&[&["zone:ch", "zone:eu"]]),
            ..Default::default()
        }),
        ..Default::default()
    };
    let (ranked, excluded, _) = balancer_candidates(&b, "work", KIND_CALL, Some(&needs))
        .await
        .unwrap();
    let mut got: Vec<String> = ranked
        .iter()
        .map(|r| r.candidate.groups.clone().unwrap_or_default().join(","))
        .collect();
    got.sort();
    assert_eq!(got, ["org:klinik-nord,zone:eu", "zone:ch"]);
    assert_eq!(
        excluded
            .iter()
            .map(|x| x.reason.as_str())
            .collect::<Vec<_>>(),
        ["groups", "groups"],
        "no proof and a root not in trustGroupsFrom"
    );
    let should = BalanceOptions {
        needs: Some(Needs {
            should: Some(Requirement {
                groups: groups(&[&["zone:eu"]]),
                ..Default::default()
            }),
            ..Default::default()
        }),
        ..Default::default()
    };
    assert_eq!(work(&b, &should).await.unwrap(), "eu");
    assert_eq!(
        work(&b, &must(&[&["org:klinik-nord"], &["zone:eu", "zone:de"]]))
            .await
            .unwrap(),
        "eu"
    );
    // default of the application holds in addition to must (GZ10); nobody: 503 names the groups
    let strict = create_balancer(BalancerOptions {
        must: Some(Requirement {
            groups: groups(&[&["zone:eu"]]),
            ..Default::default()
        }),
        ..over(conns.clone())
    });
    assert_eq!(
        work(&strict, &BalanceOptions::default()).await.unwrap(),
        "eu"
    );
    let e = work(&strict, &must(&[&["zone:ch"]])).await.unwrap_err();
    assert_eq!(e.code, 503);
    assert!(
        e.to_string()
            .contains("proves the groups zone:ch and zone:eu"),
        "{e}"
    );
    let none = create_balancer(BalancerOptions {
        trust_groups_from: Some(vec![]),
        ..over(conns.clone())
    });
    assert_eq!(
        work(&none, &must(&[&["zone:ch"]])).await.unwrap_err().code,
        503
    );
    // the node's trustGroupsFrom changes at once
    set_trust_groups_from(&a, Some(vec![root_of(8)]));
    assert_eq!(work(&b, &must(&[&["zone:ch"]])).await.unwrap(), "foreign");
    set_trust_groups_from(&a, None);
    let any = work(&b, &must(&[&["zone:ch"]])).await.unwrap();
    assert!(any == "ch" || any == "foreign", "{any}");
    // without access on the connection groups cannot be checked (GZ12)
    let plain = vec![
        connect(&ps[0], 6, None, RIGHTS).await,
        connect(&ps[1], 6, None, RIGHTS).await,
    ];
    let blind = create_balancer(over(plain));
    assert_eq!(
        work(&blind, &must(&[&["zone:ch"]])).await.unwrap_err().code,
        503
    );
    assert!(work(&blind, &BalanceOptions::default()).await.is_ok());
}

#[tokio::test]
async fn token_put_counts_on_open_connections() {
    let p = provider(35, "late", &[]).await;
    let conn = connect(&p, 5, Some(access(5, &[root_of(7)])), RIGHTS).await;
    let b = create_balancer(over(vec![conn]));
    let o = must(&[&["zone:late"]]);
    assert_eq!(work(&b, &o).await.unwrap_err().code, 503);
    let admin = connect(
        &p,
        6,
        None,
        r#"right_prefix("admin."); right("admin.tokens.put"); right("admin.status");"#,
    )
    .await;
    invoke_name(
        &admin,
        "admin.tokens.put",
        vec![Value::Text(token_text(&token(
            7,
            35,
            r#"group("zone:late");"#,
        )))],
    )
    .await
    .unwrap();
    let st = invoke_name(&admin, "admin.status", vec![]).await.unwrap();
    let Value::Map(m) = st else { panic!() };
    let g = m
        .iter()
        .find(|(k, _)| *k == Value::Text("groups".into()))
        .map(|(_, v)| v.clone());
    assert_eq!(g, Some(Value::Array(vec![Value::Text("zone:late".into())])));
    counts(&b, &o).await;
    // with a root ID as well (PLANUNG CI45)
    let later = token_text(&token(7, 35, r#"group("zone:later");"#));
    let args = vec![Value::Text(later), Value::Bytes(root_of(7))];
    invoke_name(&admin, "admin.tokens.put", args).await.unwrap();
    counts(&b, &must(&[&["zone:later"]])).await;
}

/// The provider "late" soon has what `o` asks for.
async fn counts(b: &Balancer, o: &BalanceOptions) {
    let mut got = String::new();
    for _ in 0..50 {
        got = work(b, o).await.unwrap_or_default();
        if got == "late" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(got, "late");
}

#[test]
fn held_groups_of_own_tokens() {
    let az = new_authorizer(
        Profile::Classic,
        &id(41).0,
        &[root_of(7)],
        &[],
        DEFAULT_AUTHORIZER_LIMITS,
        &[],
    )
    .unwrap();
    let held = [
        token(7, 41, r#"group("zone:ch"); group("org:x");"#),
        token(9, 41, r#"group("zone:de");"#),
        token(7, 42, r#"group("zone:it");"#),
    ];
    assert_eq!(
        held_groups(&az, &id(41).0, &held, 2_000_000_000),
        ["org:x", "zone:ch"]
    );
}
