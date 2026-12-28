//! Renewing tokens of invitations (PLANUNG step 4c.6, EL17, IR1–IR7) like
//! go/invite_renew_test.go: `node.invite.renew` at A only in the last third, the same
//! groups, both tokens in the record, revocation of both; a foreign token gets `403`; B
//! renews by itself with `held/<ref>.from`.

use alligator::issue::{create_root, inspect_token, token_expiry};
use alligator::run::{RunOptions, accept_invite, close_node, node_dial, renew_invites, run_node};
use alligator::*;
use std::path::{Path, PathBuf};

fn seed(b: u8) -> &'static [u8; 32] {
    Box::leak(Box::new([b; 32]))
}

fn t(s: &str) -> Value {
    Value::Text(s.into())
}

fn now_s() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

fn node_dir(name: &str, b: u8, profile: &str, extra: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("alligator-renew-{name}-{b}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("node.seed"),
        format!("{:02x}", b).repeat(32) + "\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("access.datalog"),
        "group_right(\"visitors\", \"echo\");\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("node.json"),
        format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "{profile}", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "access": "access.datalog", "limits": {{"datalogTimeMs": 1000}}{extra}}}"#
        ),
    )
    .unwrap();
    dir
}

fn text_of(r: Result<Value, CallError>) -> String {
    match r {
        Ok(_) => "ok".into(),
        Err(e) => match e.message {
            Some(m) => format!("{} {m}", e.code),
            None => e.code.to_string(),
        },
    }
}

fn hs(profile: Profile, b: u8, remote: &PeerId) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile,
        app_key: "test",
        seed: seed(b),
        remote: Some(Box::leak(Box::new(remote.clone()))),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

fn new_invite(dir: &Path, peer: &PeerId, addr: &str) -> String {
    let port = addr.rsplit(':').next().unwrap();
    let cfg = InviteConfig {
        groups: vec!["visitors".into()],
        confirm: false,
    };
    let host = InviteHost {
        dir,
        config: Some(&cfg),
        peer_id: &peer.0,
        app_key: "test",
    };
    let ma = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap();
    let c = InviteCreate {
        groups: vec!["visitors".into()],
        valid_s: Some(3600),
        ..InviteCreate::default()
    };
    create_invite(&host, &[ma], &c, now_s(), None).unwrap().1
}

#[tokio::test]
async fn renew_last_third_same_groups_revoke_both() {
    for (name, profile) in [("classic", Profile::Classic), ("pq", Profile::Pq)] {
        let other = create_root(seed(7), profile).unwrap();
        let local = if cfg!(windows) {
            format!("{LOCAL_PIPE_PREFIX}renew-{name}-{}", std::process::id())
        } else {
            "node.sock".into()
        };
        let extra = format!(
            r#", "invite": {{"groups": ["visitors"]}}, "roots": ["{}"], "local": {}"#,
            root_id_text(&other.root_id),
            serde_json::Value::String(local.clone())
        );
        let a_dir = node_dir("a", 1, name, &extra);
        let b_dir = node_dir("b", 2, name, r#", "local": false"#);
        let echo = ServiceMethod {
            name: "echo".into(),
            id: 8,
            handler: handler(|c: Call| async move {
                Ok(c.args.into_iter().next().unwrap_or(Value::Null))
            }),
            describe: None,
        };
        let a = run_node(
            &a_dir.join("node.json"),
            RunOptions {
                methods: vec![echo],
                ..RunOptions::default()
            },
        )
        .await
        .unwrap();
        let b = run_node(&b_dir.join("node.json"), RunOptions::default())
            .await
            .unwrap();
        let addr = a.addresses[0].clone();
        let text = new_invite(&a_dir, &a.peer_id, &addr);
        let acc = accept_invite(&b, &text, None).await.unwrap();
        let old = hex::encode(&acc.token_ref);
        let from = std::fs::read_to_string(b_dir.join("held").join(format!("{old}.from"))).unwrap();
        // `key`, `guest`: it came into the network through a, as a guest (2.6)
        let (p, at) = from.split_once(' ').unwrap();
        let at = at.strip_suffix("\nkey\nguest\nsettled\n").unwrap();
        assert!(p.starts_with('b') && at.parse::<u64>().is_ok(), "{from}");
        let renew = async |c: &RpcConn, args: Vec<Value>| {
            text_of(invoke(c, METHOD_INVITE_RENEW, args).await)
        };

        // fresh: not due, also with the ref; a wrong argument
        assert_eq!(renew(&acc.conn, vec![]).await, "403 not due", "{name}");
        assert_eq!(
            renew(&acc.conn, vec![Value::Bytes(acc.token_ref.clone())]).await,
            "403 not due"
        );
        assert_eq!(
            renew(&acc.conn, vec![Value::Bytes(vec![1, 2, 3])]).await,
            "400 [? token-ref]"
        );
        assert_eq!(renew_invites(&b, now_s()).await, 0, "B: not due yet");

        // A's clock 45 minutes on: 15 minutes left of 60, B's clock as well
        let later = now_s() + 2700;
        let mut r = load_invite_records(&a_dir).remove(0);
        r.redeemed[0].until = now_s() + 900;
        save_invite_record(&a_dir, &r).unwrap();
        assert_eq!(renew_invites(&b, later).await, 1, "{name}");
        let held = load_held(&b_dir.join("held")).unwrap();
        assert_eq!(held.len(), 1);
        let new = hex::encode(token_ref(&held[0].token));
        assert_ne!(new, old);
        for ext in ["", ".root", ".from"] {
            assert!(!b_dir.join("held").join(format!("{old}{ext}")).exists());
            assert!(b_dir.join("held").join(format!("{new}{ext}")).exists());
        }
        let from = std::fs::read_to_string(b_dir.join("held").join(format!("{new}.from"))).unwrap();
        let lines = "\nkey\nguest\nsettled\n";
        assert!(from.ends_with(lines), "still says through whom it came");
        let info = inspect_token(&held[0].token, &acc.root_id).unwrap();
        assert!(info.blocks[0].code.contains("group(\"visitors\")"));
        assert!(token_expiry(&info).unwrap() > (now_s() + 3500) as i64);
        assert_eq!(load_invite_records(&a_dir)[0].redeemed[0].tokens.len(), 2);
        // B again at once: no second attempt within the hour
        assert_eq!(renew_invites(&b, later).await, 0);

        // with the new token over a new connection: echo works
        let port = addr.rsplit(':').next().unwrap();
        let ma = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap();
        let conn = node_dial(&b, &a.peer_id, &[ma]).await.unwrap();
        assert_eq!(invoke_name(&conn, "echo", vec![t("hi")]).await, Ok(t("hi")));

        // a foreign token (another root, admitted): 403
        let c = create_identity(seed(3), profile).unwrap();
        let g = InviteGrant {
            holder: c.peer_id.0.clone(),
            groups: vec!["visitors".into()],
            node: None,
            valid_s: 3600,
            via: vec![],
        };
        let ft = issue_invite_token(&other, &g, now_s()).unwrap();
        let hello = Hello {
            token_refs: token_refs_of(std::slice::from_ref(&ft)),
            ..Hello::default()
        };
        let sc = connect_hello(&addr, &hs(profile, 3, &a.peer_id), &hello)
            .await
            .unwrap();
        let cc = serve_rpc(
            sc,
            None,
            RpcConfig {
                tokens: vec![ft],
                ..RpcConfig::default()
            },
        );
        assert_eq!(
            invoke_name(&cc, "echo", vec![t("c")]).await,
            Ok(t("c")),
            "C is admitted"
        );
        assert_eq!(renew(&cc, vec![]).await, "403 no redemption");

        // revocation over the admin API hits old and new
        let path = if cfg!(windows) {
            local
        } else {
            a_dir.join("node.sock").to_string_lossy().into_owned()
        };
        let sc = connect_hello_local(&path, &hs(profile, 9, &a.peer_id), &Hello::default())
            .await
            .unwrap();
        let adm = serve_rpc(sc, None, RpcConfig::default());
        let id = load_invite_records(&a_dir)[0].id();
        assert_eq!(
            invoke_name(&adm, "admin.invites.revoke", vec![t(&id)]).await,
            Ok(Value::Int(2))
        );
        assert_eq!(renew(&conn, vec![]).await, "403", "no longer admitted");
        close_rpc(&cc);
        close_rpc(&adm);
        close_node(&a);
        close_node(&b);
    }
}
