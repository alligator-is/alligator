//! Own devices (PLANUNG step 4c.6b, EL23–EL25, IG1–IG12) like go/invite_devices_test.go:
//! H and L are own devices (roots swapped, `invites/devices`), B a contact invited by H. B
//! also calls at L, renews at L when H is gone, a revocation on L reaches H (at once or at
//! the next contact), "H lost" on L tells B, and reports from others get `403`.

use alligator::run::{
    RunOptions, RunningNode, accept_device, accept_invite, close_node, node_dial, renew_invites,
    run_node,
};
use alligator::*;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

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

fn text_of(r: Result<Value, CallError>) -> String {
    match r {
        Ok(_) => "ok".into(),
        Err(e) => match e.message {
            Some(m) => format!("{} {m}", e.code),
            None => e.code.to_string(),
        },
    }
}

fn hs(profile: Profile, s: &'static [u8; 32], remote: &PeerId) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile,
        app_key: "test",
        seed: s,
        remote: Some(Box::leak(Box::new(remote.clone()))),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

struct Node {
    dir: PathBuf,
    local: String,
}

fn node_dir(name: &str, b: u8, profile: &str) -> Node {
    let dir = std::env::temp_dir().join(format!(
        "alligator-devices-{name}-{b}-{}",
        std::process::id()
    ));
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
    let local = if cfg!(windows) {
        format!(
            "{LOCAL_PIPE_PREFIX}devices-{name}-{b}-{}",
            std::process::id()
        )
    } else {
        dir.join("node.sock").to_string_lossy().into_owned()
    };
    std::fs::write(
        dir.join("node.json"),
        format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "{profile}", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "access": "access.datalog", "invite": {{"groups": ["visitors"]}}, "local": {}, "limits": {{"datalogTimeMs": 1000, "admissionS": 1}}}}"#,
            serde_json::Value::String(local.clone())
        ),
    )
    .unwrap();
    Node { dir, local }
}

async fn start(d: &Node) -> RunningNode {
    let echo = || ServiceMethod {
        name: "echo".into(),
        id: 8,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
        describe: None,
    };
    let file = d.dir.join("node.json");
    let until = Instant::now() + Duration::from_secs(5);
    loop {
        let o = RunOptions {
            methods: vec![echo()],
            ..RunOptions::default()
        };
        match run_node(&file, o).await {
            // the one before was closed only just now
            Err(e) if e.contains("already in use") && Instant::now() < until => {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            r => return r.unwrap(),
        }
    }
}

fn ma_of(n: &RunningNode) -> Vec<u8> {
    let port = n.addresses[0].rsplit(':').next().unwrap();
    parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap()
}

fn invite_text(d: &Node, n: &RunningNode, c: InviteCreate) -> String {
    let cfg = InviteConfig {
        groups: vec!["visitors".into()],
        confirm: false,
    };
    let host = InviteHost {
        dir: &d.dir,
        config: Some(&cfg),
        peer_id: &n.peer_id.0,
        app_key: "test",
    };
    let c = InviteCreate {
        groups: vec!["visitors".into()],
        ..c
    };
    create_invite(&host, &[ma_of(n)], &c, now_s(), None)
        .unwrap()
        .1
}

async fn admin(d: &Node, profile: Profile, n: &RunningNode) -> RpcConn {
    let sc = connect_hello_local(
        &d.local,
        &hs(profile, seed(9), &n.peer_id),
        &Hello::default(),
    )
    .await
    .unwrap();
    serve_rpc(sc, None, RpcConfig::default())
}

async fn client(
    n: &RunningNode,
    profile: Profile,
    s: &'static [u8; 32],
    tokens: Vec<TokenBundle>,
) -> RpcConn {
    let hello = Hello {
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let sc = connect_hello(&n.addresses[0], &hs(profile, s, &n.peer_id), &hello)
        .await
        .unwrap();
    serve_rpc(
        sc,
        None,
        RpcConfig {
            tokens,
            ..RpcConfig::default()
        },
    )
}

/// A token of H's invitation root for an hour, given 45 minutes ago.
fn aged_token(h: &Node, profile: Profile, holder: &PeerId) -> TokenBundle {
    let root = load_invite_root(&h.dir, profile).unwrap();
    let g = InviteGrant {
        holder: holder.0.clone(),
        groups: vec!["visitors".into()],
        node: None,
        valid_s: 3600,
        via: vec![],
    };
    issue_invite_token(&root, &g, now_s() - 2700).unwrap()
}

fn redeemed_by(dir: &Path, p: &[u8]) -> Vec<String> {
    load_invite_records(dir)
        .into_iter()
        .filter(|r| r.redeemed.iter().any(|d| d.peer == p))
        .map(|r| r.id())
        .collect()
}

fn roots(dir: &Path) -> String {
    let raw = std::fs::read_to_string(dir.join("node.json")).unwrap();
    let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
    v["roots"].to_string()
}

fn get<'a>(v: &'a Value, k: &str) -> &'a Value {
    let Value::Map(m) = v else { panic!("{v:?}") };
    &m.iter().find(|(x, _)| *x == t(k)).unwrap().1
}

async fn eventually(what: &str, f: impl Fn() -> bool) {
    for _ in 0..200 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("{what}");
}

#[tokio::test]
async fn own_devices_h_l_contact_b() {
    for (name, profile) in [("classic", Profile::Classic), ("pq", Profile::Pq)] {
        let (hd, ld, bd) = (
            node_dir(&format!("h{name}"), 1, name),
            node_dir(&format!("l{name}"), 2, name),
            node_dir(&format!("b{name}"), 3, name),
        );
        let mut h = start(&hd).await;
        let l = start(&ld).await;
        let mut b = start(&bd).await;
        let adm_l = admin(&ld, profile, &l).await;

        // H invites L as an own device: the roots are swapped, both know the other
        let text = invite_text(
            &hd,
            &h,
            InviteCreate {
                device: true,
                ..InviteCreate::default()
            },
        );
        let acc_l = accept_device(&l, &text).await.unwrap();
        assert!(acc_l.device && acc_l.back, "{name}");
        let h_root = load_invite_root(&hd.dir, profile).unwrap().root_id;
        let l_root = load_invite_root(&ld.dir, profile).unwrap().root_id;
        let dh = load_invite_devices(&hd.dir).devices;
        assert_eq!(dh.len(), 1);
        assert_eq!(
            (dh[0].peer.clone(), dh[0].root_id.clone(), dh[0].lost),
            (l.peer_id.0.clone(), l_root.clone(), false)
        );
        let dl = load_invite_devices(&ld.dir).devices;
        assert_eq!(
            (dl[0].peer.clone(), dl[0].root_id.clone()),
            (h.peer_id.0.clone(), h_root.clone())
        );
        assert_eq!(
            roots(&hd.dir),
            format!(
                r#"[{{"id":"{}","scope":{{"groups":["visitors"],"prefixes":[]}}}}]"#,
                root_id_text(&l_root)
            )
        );
        assert_eq!(
            roots(&ld.dir),
            format!(
                r#"[{{"id":"{}","scope":{{"groups":["visitors"],"prefixes":[]}}}}]"#,
                root_id_text(&h_root)
            )
        );
        let devs = invoke_name(&adm_l, "admin.invites.devices", vec![])
            .await
            .unwrap();
        let Value::Array(devs) = devs else { panic!() };
        assert_eq!(devs.len(), 1);
        assert_eq!(get(&devs[0], "lost"), &Value::Bool(false));

        // H invites B (mutual, 1 h): anywhere by default now; B learns L as H's device
        let text_b = invite_text(
            &hd,
            &h,
            InviteCreate {
                mutual: true,
                valid_s: Some(3600),
                ..InviteCreate::default()
            },
        );
        assert!(
            load_invite_records(&hd.dir)
                .iter()
                .find(|r| r.valid_s == 3600)
                .unwrap()
                .anywhere
        );
        let acc_b = accept_invite(&b, &text_b, Some(vec!["visitors".into()]))
            .await
            .unwrap();
        assert_eq!(acc_b.devices, vec![l.peer_id.clone()]);
        let b_json = bd.dir.join("node.json");
        assert_eq!(
            load_held_from(&b_json, &acc_b.token_ref).unwrap().devices,
            vec![l.peer_id.clone()]
        );

        // B calls at L with H's token
        let b_to_l = node_dial(&b, &l.peer_id, &[ma_of(&l)]).await.unwrap();
        assert_eq!(invoke_name(&b_to_l, "echo", vec![t("l")]).await, Ok(t("l")));

        // C redeems at H and L; revoking C on L reaches H at once
        let code_of = |text: String| Value::Bytes(parse_invite(&text).unwrap().code);
        let c = client(&h, profile, seed(4), vec![]).await;
        let code = code_of(invite_text(&hd, &h, InviteCreate::default()));
        assert_eq!(text_of(invoke(&c, METHOD_INVITE, vec![code]).await), "ok");
        let cl = client(&l, profile, seed(4), vec![]).await;
        let code = code_of(invite_text(&ld, &l, InviteCreate::default()));
        assert_eq!(text_of(invoke(&cl, METHOD_INVITE, vec![code]).await), "ok");
        let c_id = create_identity(seed(4), profile).unwrap().peer_id;
        let rec = redeemed_by(&ld.dir, &c_id.0).remove(0);
        assert_eq!(
            invoke_name(&adm_l, "admin.invites.revoke", vec![t(&rec)]).await,
            Ok(Value::Int(1))
        );
        eventually("H revokes C too", || {
            redeemed_by(&hd.dir, &c_id.0).is_empty()
        })
        .await;

        // a report from a peer that is no own device: 403
        assert_eq!(
            text_of(
                invoke(
                    &cl,
                    METHOD_DEVICES_REVOKE,
                    vec![Value::Bytes(c_id.0.clone())]
                )
                .await
            ),
            "403",
            "C is no longer admitted"
        );
        assert_eq!(
            text_of(
                invoke(
                    &b_to_l,
                    METHOD_DEVICES_LOST,
                    vec![Value::Bytes(h.peer_id.0.clone())]
                )
                .await
            ),
            "403 not an own device"
        );

        // H is gone, and B's token is 45 minutes old: B renews at L (first H, then L), the new one
        // comes from L's root
        close_node(&h);
        assert_eq!(
            renew_invites(&b, now_s() + 2700).await,
            0,
            "{name}: due by B's clock, but not by that of L (IW1)"
        );
        close_node(&b);
        let aged = aged_token(&hd, profile, &b.peer_id);
        {
            let from = HeldFrom {
                at: now_s() - 2700,
                ..load_held_from(&b_json, &acc_b.token_ref).unwrap()
            };
            let loaded = load_node_config(&b_json).unwrap();
            let setup = node_from_config(&loaded, now_ms()).unwrap();
            let mut node = setup.admin.lock().unwrap();
            let r = keep_foreign_token(&b_json, &mut node, &h_root, &aged).unwrap();
            save_held_from(&b_json, &r, &from).unwrap();
            for ext in ["", ".root", ".from"] {
                let f = format!("{}{ext}", hex::encode(&acc_b.token_ref));
                std::fs::remove_file(bd.dir.join("held").join(f)).unwrap();
            }
        }
        b = start(&bd).await;
        node_dial(&b, &l.peer_id, &[ma_of(&l)]).await.unwrap();
        assert_eq!(renew_invites(&b, now_s()).await, 1, "{name}");
        let held = load_held(&bd.dir.join("held")).unwrap();
        let renewed = held
            .iter()
            .map(|x| token_ref(&x.token))
            .find(|r| load_held_from(&b_json, r).is_some_and(|f| f.peer == l.peer_id))
            .expect("the renewed token comes from L");
        let from_l = load_held_from(&b_json, &renewed).unwrap();
        assert_eq!(from_l.devices, vec![h.peer_id.clone()]);
        let inviter = Some(h.peer_id.clone());
        assert_eq!(from_l.inviter, inviter, "B still knows who invited");
        assert_eq!(
            redeemed_by(&ld.dir, &b.peer_id.0).len(),
            1,
            "L has a record for B"
        );
        let mut records = load_invite_records(&ld.dir).into_iter();
        let for_b = |r: &InviteRecord| r.redeemed.iter().any(|x| x.peer == b.peer_id.0);
        let rec_b = records.find(for_b).unwrap();
        let want = (3600, vec![h.peer_id.0.clone()]);
        assert_eq!((rec_b.valid_s, rec_b.via), want, "the validity H gave");
        let b_to_l2 = node_dial(&b, &l.peer_id, &[ma_of(&l)]).await.unwrap();
        assert_eq!(
            invoke_name(&b_to_l2, "echo", vec![t("l2")]).await,
            Ok(t("l2"))
        );

        // D redeems at L; revoking D while H is away waits, then goes out at the next contact
        let dc = client(&l, profile, seed(5), vec![]).await;
        let code = code_of(invite_text(&ld, &l, InviteCreate::default()));
        assert_eq!(text_of(invoke(&dc, METHOD_INVITE, vec![code]).await), "ok");
        let d_id = create_identity(seed(5), profile).unwrap().peer_id;
        let rec = redeemed_by(&ld.dir, &d_id.0).remove(0);
        assert_eq!(
            invoke_name(&adm_l, "admin.invites.revoke", vec![t(&rec)]).await,
            Ok(Value::Int(1))
        );
        let devs = invoke_name(&adm_l, "admin.invites.devices", vec![])
            .await
            .unwrap();
        let Value::Array(devs) = devs else { panic!() };
        assert_eq!(get(&devs[0], "waiting"), &Value::Int(1));
        h = start(&hd).await;
        node_dial(&l, &h.peer_id, &[ma_of(&h)]).await.unwrap();
        eventually("delivered at the next contact", || {
            load_invite_devices(&ld.dir).devices[0].todo.is_empty()
        })
        .await;
        close_node(&h);

        // H lost on L: H's root goes, L revokes its token for H and the one it gave B for a token of
        // H's root (a thief with H could have asked for one like it), B is told and revokes its
        // counter-token
        let lost = invoke_name(
            &adm_l,
            "admin.invites.lost",
            vec![Value::Bytes(h.peer_id.0.clone())],
        )
        .await
        .unwrap();
        assert_eq!(
            get(&lost, "revoked"),
            &Value::Int(2),
            "the token for H, and the one L renewed for it"
        );
        assert!(
            redeemed_by(&ld.dir, &b.peer_id.0).is_empty(),
            "L has no record for B any more"
        );
        assert_eq!(
            get(&lost, "waiting"),
            &Value::Int(0),
            "B got node.invite.gone at once"
        );
        let new_key = get(&lost, "renewed");
        assert_eq!(new_key, &Value::Bool(true), "the network gets a new key");
        assert_eq!(roots(&ld.dir), "[]");
        assert!(load_invite_devices(&ld.dir).devices[0].lost);
        assert!(
            redeemed_by(&bd.dir, &h.peer_id.0).is_empty(),
            "B revoked its counter-token for H"
        );
        assert_eq!(
            load_held_from(&b_json, &renewed).unwrap().lost,
            vec![h.peer_id.clone()],
            "B marks H lost"
        );
        assert_eq!(
            text_of(
                invoke_name(
                    &adm_l,
                    "admin.invites.lost",
                    vec![Value::Bytes(h.peer_id.0.clone())]
                )
                .await
            ),
            "400 device already lost"
        );
        assert_eq!(
            text_of(
                invoke_name(
                    &adm_l,
                    "admin.invites.lost",
                    vec![Value::Bytes(b.peer_id.0.clone())]
                )
                .await
            ),
            "404 unknown device"
        );

        // H can no longer report L lost: it is excluded, L and B do not even finish the handshake
        // (2.6)
        let refused = async |n: &RunningNode| {
            let (hs, hello) = (hs(profile, seed(1), &n.peer_id), Hello::default());
            let r = connect_hello(&n.addresses[0], &hs, &hello).await;
            assert!(matches!(r.err(), Some(TransportError::Handshake)));
        };
        refused(&l).await;
        let ring = |d: &Node| load_key_ring(&d.dir.join(RENEWALS_FILE), "test").unwrap();
        assert!(is_excluded(&ring(&ld), &h.peer_id.0));
        // all B had rested on the word of H: it does not get the new key (IW1); a new invitation
        // brings it back
        assert_eq!(
            text_of(invoke_name(&b_to_l2, "echo", vec![t("l3")]).await),
            CODE_FORBIDDEN.to_string()
        );
        assert!(ring(&bd).renewals.is_empty());
        let again = invite_text(&ld, &l, InviteCreate::default());
        accept_invite(&b, &again, None).await.unwrap();
        for _ in 0..500 {
            if is_excluded(&ring(&bd), &h.peer_id.0) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(
            is_excluded(&ring(&bd), &h.peer_id.0),
            "B did not hear of it"
        );
        refused(&b).await;
        for c in [&adm_l, &c, &cl, &dc] {
            close_rpc(c);
        }
        close_node(&l);
        close_node(&b);
    }
}

// A revocation reaches the other device before its old token can be renewed there (PLANUNG IW1).
#[tokio::test]
async fn a_revocation_reaches_the_other_device_before_renewing() {
    let p = Profile::Classic;
    let (hd, ld) = (node_dir("rh", 1, "classic"), node_dir("rl", 2, "classic"));
    let (h, l) = (start(&hd).await, start(&ld).await);
    let device = InviteCreate {
        device: true,
        ..InviteCreate::default()
    };
    let text = invite_text(&hd, &h, device);
    accept_device(&l, &text).await.unwrap();
    // a guest of H whose token is due, H has it in a record
    let guest = create_identity(seed(4), p).unwrap().peer_id;
    let aged = aged_token(&hd, p, &guest);
    let hour = InviteCreate {
        valid_s: Some(3600),
        ..InviteCreate::default()
    };
    invite_text(&hd, &h, hour);
    let mut records = load_invite_records(&hd.dir).into_iter();
    let mut r = records.find(|r| r.valid_s == 3600).unwrap();
    r.redeemed.push(InviteRedemption {
        peer: guest.0.clone(),
        time: now_s() - 2700,
        until: now_s() + 900,
        tokens: vec![(aged.token.clone(), aged.seal.clone())],
        groups: None,
    });
    save_invite_record(&hd.dir, &r).unwrap();
    let c = client(&l, p, seed(4), vec![aged.clone()]).await;
    assert_eq!(invoke_name(&c, "echo", vec![t("1")]).await, Ok(t("1")));
    let adm_h = admin(&hd, p, &h).await;
    let args = vec![t(&r.id()), Value::Bytes(guest.0)];
    let revoked = invoke_name(&adm_h, "admin.invites.revoke", args).await;
    assert_eq!(revoked, Ok(Value::Int(1)));
    eventually("L was told", || {
        load_invite_devices(&hd.dir).devices[0].todo.is_empty()
    })
    .await;
    let old = vec![Value::Bytes(token_ref(&aged.token))];
    let renewed = invoke(&c, METHOD_INVITE_RENEW, old).await;
    assert_eq!(text_of(renewed), "403", "no longer admitted");
    let r = invoke_name(&c, "echo", vec![t("2")]).await;
    assert_eq!(text_of(r), CODE_FORBIDDEN.to_string());
    for c in [&c, &adm_h] {
        close_rpc(c);
    }
    close_node(&h);
    close_node(&l);
}
