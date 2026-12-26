//! Redeeming invitations (PLANUNG steps 4c.4 and 4c.5, EL9–EL16, EL18, EL19) like
//! go/invite_redeem_test.go: `$invite` at A, `accept_invite` at B, admission, brakes, HELLO
//! without code, revoke and privacy; confirmation and counter-token (`back`).

use alligator::issue::{Grant, create_root, issue_token};
use alligator::run::{
    RunOptions, RunningNode, accept_device, accept_invite, close_node, node_conns, node_dial,
    run_node,
};
use alligator::*;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;

fn seed(b: u8) -> &'static [u8; 32] {
    Box::leak(Box::new([b; 32]))
}

fn t(s: &str) -> Value {
    Value::Text(s.into())
}

fn methods() -> Vec<ServiceMethod> {
    vec![
        ServiceMethod {
            name: "echo".into(),
            id: 8,
            handler: handler(|c: Call| async move {
                Ok(c.args.into_iter().next().unwrap_or(Value::Null))
            }),
            describe: None,
        },
        ServiceMethod {
            name: "secret".into(),
            id: 9,
            handler: handler(|_c: Call| async move { Ok(t("secret")) }),
            describe: None,
        },
    ]
}

const INVITE: &str = r#", "invite": {"groups": ["visitors"]}"#;

/// A node folder: group visitors may call echo; `extra` is appended to node.json.
fn node_dir(name: &str, b: u8, profile: &str, extra: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "alligator-redeem-{name}-{b}-{}",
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
    let limits = if extra.contains("\"limits\"") {
        String::new()
    } else {
        r#", "limits": {"datalogTimeMs": 1000}"#.into()
    };
    std::fs::write(
        dir.join("node.json"),
        format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "{profile}", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "access": "access.datalog"{limits}{extra}}}"#
        ),
    )
    .unwrap();
    dir
}

fn now_s() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

/// Writes an invitation into A's folder (as admin.invites.create does).
fn new_invite(dir: &Path, peer: &PeerId, addr: &str, c: InviteCreate, at: u64) -> Invite {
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
        ..c
    };
    let (_, text) = create_invite(&host, &[ma], &c, at, None).unwrap();
    parse_invite(&text).unwrap()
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

/// A connection with its own identity, without tokens.
async fn raw_client(addr: &str, profile: Profile, remote: &PeerId, b: u8) -> RpcConn {
    let sc = connect_hello(addr, &hs(profile, b, remote), &Hello::default())
        .await
        .unwrap();
    serve_rpc(sc, None, RpcConfig::default())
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

async fn redeem(c: &RpcConn, args: Vec<Value>) -> String {
    text_of(invoke(c, METHOD_INVITE, args).await)
}

fn code_of(r: Result<Value, CallError>) -> u64 {
    r.err().map_or(0, |e| e.code)
}

fn refused() -> String {
    format!("{CODE_FORBIDDEN} {INVITE_REFUSED}")
}

async fn run(dir: &Path, methods: Vec<ServiceMethod>) -> RunningNode {
    run_node(
        &dir.join("node.json"),
        RunOptions {
            methods,
            ..RunOptions::default()
        },
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn redeem_classic_and_pq() {
    for (name, profile) in [("classic", Profile::Classic), ("pq", Profile::Pq)] {
        let a_dir = node_dir("a", 1, name, INVITE);
        let b_dir = node_dir("b", 2, name, "");
        let a = run(&a_dir, methods()).await;
        let b = run(&b_dir, vec![]).await;
        let addr = a.addresses[0].clone();
        let inv = new_invite(&a_dir, &a.peer_id, &addr, InviteCreate::default(), now_s());
        let text = invite_text(&inv).unwrap();

        // B accepts: in profile pq the first contact fetches the static key (no static-ek
        // in the invite)
        let acc = accept_invite(&b, &text, None).await.unwrap();
        assert_eq!(acc.peer, a.peer_id, "{name}");
        assert_eq!(
            invoke_name(&acc.conn, "echo", vec![t("hi")]).await,
            Ok(t("hi")),
            "{name}: admitted at once (EL12)"
        );
        assert_eq!(
            code_of(invoke_name(&acc.conn, "secret", vec![]).await),
            CODE_FORBIDDEN
        );
        let r = hex::encode(&acc.token_ref);
        assert!(b_dir.join("held").join(&r).exists());
        let root = std::fs::read_to_string(b_dir.join("held").join(format!("{r}.root"))).unwrap();
        assert!(root.starts_with('b') && root.ends_with('\n'), "{root:?}");
        let recs = load_invite_records(&a_dir);
        assert_eq!(recs.len(), 1);
        assert_eq!(recs[0].uses, 0);
        assert_eq!(recs[0].redeemed.len(), 1);
        assert_eq!(recs[0].redeemed[0].peer, b.peer_id.0);

        // B again: the same token, no new use
        let again = accept_invite(&b, &text, None).await.unwrap();
        assert_eq!(again.token_ref, acc.token_ref);
        assert_eq!(load_invite_records(&a_dir)[0].redeemed.len(), 1);

        // C gets 403, as do a wrong, an expired and a deleted code: all with the same text
        let c = raw_client(&addr, profile, &a.peer_id, 3).await;
        let random = || {
            let mut b = vec![0u8; 16];
            getrandom::fill(&mut b).unwrap();
            Value::Bytes(b)
        };
        assert_eq!(
            redeem(&c, vec![Value::Bytes(inv.code.clone())]).await,
            refused(),
            "used up"
        );
        assert_eq!(redeem(&c, vec![random()]).await, refused(), "wrong");
        let old = new_invite(
            &a_dir,
            &a.peer_id,
            &addr,
            InviteCreate {
                expires_s: Some(60),
                ..InviteCreate::default()
            },
            now_s() - 120,
        );
        assert_eq!(
            redeem(&c, vec![Value::Bytes(old.code)]).await,
            refused(),
            "expired"
        );
        let gone = new_invite(&a_dir, &a.peer_id, &addr, InviteCreate::default(), now_s());
        std::fs::remove_file(a_dir.join(INVITE_DIR).join(invite_id(&gone.code))).unwrap();
        assert_eq!(
            redeem(&c, vec![Value::Bytes(gone.code)]).await,
            refused(),
            "deleted"
        );
        assert_eq!(redeem(&c, vec![random()]).await, refused(), "5th failure");
        // the 6th wrong code from this IP gets 429, a valid one still goes through (IW7)
        assert_eq!(
            redeem(&c, vec![random()]).await,
            format!("{CODE_TOO_MANY} {INVITE_TOO_MANY}")
        );
        let fresh = new_invite(&a_dir, &a.peer_id, &addr, InviteCreate::default(), now_s());
        assert_eq!(redeem(&c, vec![Value::Bytes(fresh.code)]).await, "ok");
        for (want, args) in [
            ("400 code must be 16 bytes", vec![Value::Bytes(vec![0; 15])]),
            ("400 [code, ? back]", vec![]),
            ("400 arguments too large", vec![Value::Bytes(vec![0; 40])]),
        ] {
            assert_eq!(redeem(&c, args).await, want);
        }
        close_node(&a);
        close_node(&b);
    }
}

#[tokio::test]
async fn redeem_concurrent() {
    let dir = node_dir("conc", 1, "classic", INVITE);
    let a = run(&dir, methods()).await;
    let addr = a.addresses[0].clone();
    let inv = new_invite(&dir, &a.peer_id, &addr, InviteCreate::default(), now_s());
    let mut conns = Vec::new();
    for s in 3..=6 {
        conns.push(raw_client(&addr, Profile::Classic, &a.peer_id, s).await);
    }
    let tasks: Vec<_> = conns
        .into_iter()
        .map(|c| {
            let code = inv.code.clone();
            tokio::spawn(async move { redeem(&c, vec![Value::Bytes(code)]).await })
        })
        .collect();
    let mut results = Vec::new();
    for x in tasks {
        results.push(x.await.unwrap());
    }
    let ok = results.iter().filter(|r| *r == "ok").count();
    let no = results.iter().filter(|r| **r == refused()).count();
    assert_eq!((ok, no), (1, 3), "{results:?}");
    close_node(&a);
}

struct ServedA {
    n: Arc<NodeSetup>,
    addr: String,
    path: String,
    conns: Arc<Mutex<Vec<RpcConn>>>,
}

/// A from node.json served by hand (TCP and local transport), to wrap the hook and look
/// at connections and audit log. `wrap` may replace the hook.
async fn serve_a(name: &str, dir: &Path, wrap: impl FnOnce(&mut NodeSetup)) -> ServedA {
    let loaded = load_node_config(&dir.join("node.json")).unwrap();
    let mut n = node_from_config(&loaded, now_ms()).unwrap();
    wrap(&mut n);
    let n = Arc::new(n);
    let admin = create_admin(
        n.identity.peer_id.clone(),
        n.handshake.profile,
        0,
        Some(n.audit.clone()),
    );
    let mut ms = methods();
    ms.extend(admin_invite_methods(&n, &admin, ADMIN_INVITE_IDS, None));
    ms.extend(admin_privacy_methods(&n, &admin, ADMIN_PRIVACY_IDS));
    let svc = create_service(ms).unwrap();
    let conns: Arc<Mutex<Vec<RpcConn>>> = Arc::default();
    let cfg = || {
        let (n, conns) = (n.clone(), conns.clone());
        NodeConfig {
            handshake: n.handshake,
            accept: AcceptOptions {
                timeout: Duration::from_secs(10),
                failure_delay: Duration::ZERO,
            },
            hello: Hello::default(),
            limits: n.limits,
            rpc: Arc::new(move || node_rpc_config(&n)),
            on_conn: Some(Arc::new(move |c| conns.lock().unwrap().push(c))),
        }
    };
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    tokio::spawn(serve_listener(ln, svc.clone(), cfg()));
    let path = if cfg!(windows) {
        format!("{LOCAL_PIPE_PREFIX}redeem-{name}-{}", std::process::id())
    } else {
        dir.join("node.sock").to_string_lossy().into_owned()
    };
    serve_local(&path, svc, cfg()).unwrap();
    ServedA {
        n,
        addr,
        path,
        conns,
    }
}

async fn local_client(s: &ServedA, b: u8) -> RpcConn {
    let cfg = hs(Profile::Classic, b, &s.n.identity.peer_id);
    let sc = connect_hello_local(&s.path, &cfg, &Hello::default())
        .await
        .unwrap();
    serve_rpc(sc, None, RpcConfig::default())
}

fn get<'a>(v: &'a Value, k: &str) -> &'a Value {
    let Value::Map(m) = v else { panic!("{v:?}") };
    &m.iter().find(|(x, _)| *x == t(k)).unwrap().1
}

#[tokio::test]
async fn redeem_admission() {
    let dir = node_dir(
        "adm",
        1,
        "classic",
        r#", "invite": {"groups": ["visitors"]}, "limits": {"datalogTimeMs": 1000, "admissionS": 1}"#,
    );
    let s = serve_a("adm", &dir, |n| {
        let real = n.invite_hook.clone().unwrap();
        n.invite_hook = Some(Arc::new(move |q| {
            let real = real.clone();
            Box::pin(async move {
                tokio::time::sleep(Duration::from_millis(1500)).await;
                real(q).await
            })
        }));
    })
    .await;
    let peer = s.n.identity.peer_id.clone();
    let inv = new_invite(&dir, &peer, &s.addr, InviteCreate::default(), now_s());
    let c = raw_client(&s.addr, Profile::Classic, &peer, 3).await;
    // longer than the admission deadline of 1 s: the connection stays and is admitted afterwards
    assert_eq!(redeem(&c, vec![Value::Bytes(inv.code.clone())]).await, "ok");
    assert_eq!(
        invoke_name(&c, "echo", vec![Value::Int(7)]).await,
        Ok(Value::Int(7))
    );
    assert_eq!(
        code_of(invoke_name(&c, "secret", vec![]).await),
        CODE_FORBIDDEN
    );

    // the code is in none of the two HELLO payloads
    let h1 = encode_hello(c.remote_hello.as_ref().unwrap(), false).unwrap();
    let h2 = {
        let g = s.conns.lock().unwrap();
        encode_hello(g[0].remote_hello.as_ref().unwrap(), true).unwrap()
    };
    let has = |h: &[u8]| h.windows(16).any(|w| w == inv.code.as_slice());
    assert!(!has(&h1) && !has(&h2), "code in a HELLO");

    // audit: kind invite with reason and id, never the code
    let details: Vec<String> = read_audit(&s.n.audit.lock().unwrap(), 0)
        .into_iter()
        .filter(|e| e.kind == "invite")
        .map(|e| e.detail)
        .collect();
    assert_eq!(details, [format!("ok {}", invite_id(&inv.code))]);

    // privacy: the redemption is in the export
    let adm = local_client(&s, 9).await;
    let peer_c = create_identity(seed(3), Profile::Classic).unwrap().peer_id;
    let exp = invoke_name(
        &adm,
        "admin.privacy.export",
        vec![Value::Bytes(peer_c.0.clone())],
    )
    .await
    .unwrap();
    let Value::Array(list) = get(&exp, "invites") else {
        panic!()
    };
    assert_eq!(list.len(), 1);
    assert_eq!(get(&list[0], "id"), &t(&invite_id(&inv.code)));

    // revoke: one entry, the token stops working on the open connection, the redemption
    // is gone
    let id = t(&invite_id(&inv.code));
    assert_eq!(
        invoke_name(&adm, "admin.invites.revoke", vec![id.clone()]).await,
        Ok(Value::Int(1))
    );
    assert_eq!(
        code_of(invoke_name(&c, "echo", vec![Value::Int(1)]).await),
        CODE_FORBIDDEN
    );
    assert!(
        load_invite_records(&dir).is_empty(),
        "used up and all tokens revoked: record deleted (EL19)"
    );
    assert_eq!(
        code_of(invoke_name(&adm, "admin.invites.revoke", vec![id]).await),
        CODE_NOT_FOUND
    );

    // privacy delete: a second redemption goes, its token is revoked first
    let two = new_invite(
        &dir,
        &peer,
        &s.addr,
        InviteCreate {
            uses: Some(2),
            ..InviteCreate::default()
        },
        now_s(),
    );
    let d = raw_client(&s.addr, Profile::Classic, &peer, 4).await;
    assert_eq!(redeem(&d, vec![Value::Bytes(two.code)]).await, "ok");
    let peer_d = create_identity(seed(4), Profile::Classic).unwrap().peer_id;
    let del = invoke_name(&adm, "admin.privacy.delete", vec![Value::Bytes(peer_d.0)])
        .await
        .unwrap();
    assert_eq!(get(get(&del, "deleted"), "invites"), &Value::Int(1));
    assert_eq!(get(get(&del, "retained"), "revocations"), &Value::Int(1));
    let left = load_invite_records(&dir).len();
    assert_eq!(left, 0, "the invitation is closed with it (IW4)");
}

#[tokio::test]
async fn redeem_not_found() {
    let off = serve_a("off", &node_dir("off", 1, "classic", ""), |_| {}).await;
    let c = raw_client(&off.addr, Profile::Classic, &off.n.identity.peer_id, 3).await;
    assert_eq!(
        redeem(&c, vec![Value::Bytes(vec![0; 16])]).await,
        "404",
        "without invite"
    );

    let on = serve_a("on", &node_dir("on", 2, "classic", INVITE), |_| {}).await;
    let l = local_client(&on, 3).await;
    assert_eq!(
        redeem(&l, vec![Value::Bytes(vec![0; 16])]).await,
        "404",
        "local transport"
    );
}

#[tokio::test]
async fn tokens_put_foreign_root() {
    let a_dir = node_dir("fa", 1, "pq", INVITE);
    let a = node_from_config(
        &load_node_config(&a_dir.join("node.json")).unwrap(),
        now_ms(),
    )
    .unwrap();
    let b_dir = node_dir("fb", 2, "pq", "");
    let b = Arc::new(
        node_from_config(
            &load_node_config(&b_dir.join("node.json")).unwrap(),
            now_ms(),
        )
        .unwrap(),
    );
    let root = a.invite_root.clone().unwrap();
    let issue = |holder: &PeerId| {
        let g = InviteGrant {
            holder: holder.0.clone(),
            groups: vec!["visitors".into()],
            node: Some(a.identity.peer_id.0.clone()),
            valid_s: 3600,
            via: vec![],
        };
        token_text(&issue_invite_token(&root, &g, now_s()).unwrap())
    };
    let good = issue(&b.identity.peer_id);
    let svc = create_service(admin_write_methods(&b, ADMIN_WRITE_IDS)).unwrap();
    let path = if cfg!(windows) {
        format!("{LOCAL_PIPE_PREFIX}redeem-put-{}", std::process::id())
    } else {
        b_dir.join("node.sock").to_string_lossy().into_owned()
    };
    let b2 = b.clone();
    serve_local(
        &path,
        svc,
        NodeConfig {
            handshake: b.handshake,
            accept: AcceptOptions {
                timeout: Duration::from_secs(10),
                failure_delay: Duration::ZERO,
            },
            hello: Hello::default(),
            limits: b.limits,
            rpc: Arc::new(move || node_rpc_config(&b2)),
            on_conn: None,
        },
    )
    .unwrap();
    let cfg = hs(Profile::Pq, 9, &b.identity.peer_id);
    let sc = connect_hello_local(&path, &cfg, &Hello::default())
        .await
        .unwrap();
    let adm = serve_rpc(sc, None, RpcConfig::default());
    let rid = Value::Bytes(root.root_id.clone());
    for (want, args) in [
        ("400 token rejected: root", vec![t(&good)]),
        (
            "400 token rejected: holder",
            vec![t(&issue(&a.identity.peer_id)), rid.clone()],
        ),
        (
            "400 not a valid root ID",
            vec![t(&good), Value::Bytes(vec![1, 2, 3])],
        ),
    ] {
        assert_eq!(
            text_of(invoke_name(&adm, "admin.tokens.put", args).await),
            want
        );
    }
    let v = invoke_name(&adm, "admin.tokens.put", vec![t(&good), rid])
        .await
        .unwrap();
    let Value::Bytes(r) = &v else { panic!() };
    let r = hex::encode(r);
    for f in [r.clone(), format!("{r}.root")] {
        assert!(b_dir.join("held").join(f).exists());
    }
    invoke_name(&adm, "admin.tokens.remove", vec![v])
        .await
        .unwrap();
    assert!(
        !b_dir.join("held").join(format!("{r}.root")).exists(),
        ".root kept"
    );
}

// ---------------------------------------------------------------------------
// Confirmation and counter-invitation (PLANUNG step 4c.5, EL14, EL15, IC1–IC8)

fn held_roots(dir: &Path) -> usize {
    std::fs::read_dir(dir.join("held")).map_or(0, |r| {
        r.filter(|e| {
            e.as_ref()
                .is_ok_and(|e| e.file_name().to_string_lossy().ends_with(".root"))
        })
        .count()
    })
}

fn confirm_create(label: &str) -> InviteCreate {
    InviteCreate {
        confirm: Some(true),
        label: label.into(),
        ..InviteCreate::default()
    }
}

#[tokio::test]
async fn confirm_hook() {
    let a_dir = node_dir("ca", 1, "classic", INVITE);
    let b_dir = node_dir("cb", 2, "classic", INVITE);
    let seen: Arc<Mutex<Vec<InvitePending>>> = Arc::default();
    let s2 = seen.clone();
    let a = run_node(
        &a_dir.join("node.json"),
        RunOptions {
            methods: methods(),
            on_invite: Some(Arc::new(move |p: InvitePending| {
                s2.lock().unwrap().push(p.clone());
                Box::pin(async move { p.label.as_deref() == Some("ja") })
            })),
            ..RunOptions::default()
        },
    )
    .await
    .unwrap();
    let b = run(&b_dir, vec![]).await;
    let addr = a.addresses[0].clone();
    let inv = new_invite(&a_dir, &a.peer_id, &addr, confirm_create("ja"), now_s());
    let text = invite_text(&inv).unwrap();
    let acc = accept_invite(&b, &text, None).await.unwrap();
    {
        let s = seen.lock().unwrap();
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].peer, b.peer_id);
    }
    assert_eq!(
        invoke_name(&acc.conn, "echo", vec![t("hi")]).await,
        Ok(t("hi"))
    );
    // B again: no second question
    accept_invite(&b, &text, None).await.unwrap();
    assert_eq!(seen.lock().unwrap().len(), 1);
    let no = new_invite(&a_dir, &a.peer_id, &addr, confirm_create("nein"), now_s());
    let r = accept_invite(&b, &invite_text(&no).unwrap(), None).await;
    assert_eq!(text_of(r.map(|_| Value::Null)), refused());
    let rec = load_invite_records(&a_dir)
        .into_iter()
        .find(|r| r.label.as_deref() == Some("nein"))
        .unwrap();
    assert_eq!(rec.uses, 1, "a refusal uses nothing");
    close_node(&a);
    close_node(&b);
}

#[tokio::test]
async fn confirm_slowly() {
    // a human takes long to confirm: the tokens of the inviting node count here all the same (8.7,
    // PLANUNG GZ14)
    let root = create_root(seed(90), Profile::Classic).unwrap();
    // the node waits three times this long for tokens: it has given up before the confirmation
    let extra = format!(
        r#"{INVITE}, "roots": ["{}"], "limits": {{"datalogTimeMs": 1000, "admissionS": 1}}"#,
        root_id_text(&root.root_id)
    );
    let a_dir = node_dir("sa", 1, "classic", INVITE);
    let b_dir = node_dir("sb", 2, "classic", &extra);
    let held = issue_token(
        &root,
        &Grant {
            holder: create_identity(seed(1), Profile::Classic)
                .unwrap()
                .peer_id
                .0,
            rights: vec!["echo".into()],
            expires: Some(now_s() as i64 + 3600),
            ..Grant::default()
        },
    )
    .unwrap();
    std::fs::create_dir_all(a_dir.join("held")).unwrap();
    save_held(&a_dir.join("held"), &held).unwrap();
    let a = run_node(
        &a_dir.join("node.json"),
        RunOptions {
            methods: methods(),
            on_invite: Some(Arc::new(|_| {
                Box::pin(async {
                    tokio::time::sleep(Duration::from_millis(3300)).await;
                    true
                })
            })),
            ..RunOptions::default()
        },
    )
    .await
    .unwrap();
    let b = run(&b_dir, methods()).await;
    let addr = a.addresses[0].clone();
    let inv = new_invite(&a_dir, &a.peer_id, &addr, confirm_create("slow"), now_s());
    accept_invite(&b, &invite_text(&inv).unwrap(), None)
        .await
        .unwrap();
    let back = node_conns(&a, &b.peer_id)[0].clone();
    let end = std::time::Instant::now() + Duration::from_secs(3);
    while invoke_name(&back, "echo", vec![t("back")]).await != Ok(t("back")) {
        assert!(std::time::Instant::now() < end, "still no right");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    close_node(&a);
    close_node(&b);
}

#[tokio::test]
async fn confirm_admin_pending_timeout() {
    let dir = node_dir("cp", 1, "classic", INVITE);
    let s = serve_a("cp", &dir, |n| {
        n.invite_hook = Some(create_invite_hook_with(n, Duration::from_millis(1500)))
    })
    .await;
    let me = s.n.identity.peer_id.clone();
    let adm = local_client(&s, 9).await;
    let pending = || async {
        let st = open_stream_name(&adm, "admin.invites.pending", vec![Value::Bool(false)])
            .await
            .unwrap();
        let mut out = Vec::new();
        while let Some(v) = stream_recv(&st).await.unwrap() {
            out.push(v);
        }
        out
    };

    // no answer: 403 after the wait, audit declined
    let slow = new_invite(&dir, &me, &s.addr, confirm_create(""), now_s());
    let c = raw_client(&s.addr, Profile::Classic, &me, 3).await;
    assert_eq!(
        redeem(&c, vec![Value::Bytes(slow.code.clone())]).await,
        refused()
    );
    let details: Vec<String> = read_audit(&s.n.audit.lock().unwrap(), 0)
        .into_iter()
        .filter(|e| e.kind == "invite")
        .map(|e| e.detail)
        .collect();
    assert_eq!(details, [format!("declined {}", invite_id(&slow.code))]);

    // pending shows it while it waits; confirm lets it through
    let ok = new_invite(&dir, &me, &s.addr, confirm_create(""), now_s());
    let d = raw_client(&s.addr, Profile::Classic, &me, 4).await;
    let (d2, code) = (d.clone(), ok.code.clone());
    let running = tokio::spawn(async move { redeem(&d2, vec![Value::Bytes(code)]).await });
    let mut items = Vec::new();
    for _ in 0..100 {
        items = pending().await;
        if !items.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(items.len(), 1);
    let peer_d = create_identity(seed(4), Profile::Classic).unwrap().peer_id;
    let id = invite_id(&ok.code);
    assert_eq!(get(&items[0], "id"), &t(&id));
    assert_eq!(get(&items[0], "peer"), &Value::Bytes(peer_d.0.clone()));
    assert!(matches!(&items[0], Value::Map(m) if m.len() == 5));
    let confirm = |id: &str, peer: &PeerId| {
        let args = vec![t(id), Value::Bytes(peer.0.clone()), Value::Bool(true)];
        let adm = adm.clone();
        async move { text_of(invoke_name(&adm, "admin.invites.confirm", args).await) }
    };
    let other = create_identity(seed(5), Profile::Classic).unwrap().peer_id;
    assert_eq!(
        confirm(&id, &other).await,
        format!("{CODE_NOT_FOUND} no waiting redemption")
    );
    assert_eq!(
        confirm("zz", &peer_d).await,
        format!("{CODE_BAD_REQUEST} id must be 16 lowercase hex characters")
    );
    assert_eq!(confirm(&id, &peer_d).await, "ok");
    assert_eq!(running.await.unwrap(), "ok");
    assert_eq!(invoke_name(&d, "echo", vec![t("x")]).await, Ok(t("x")));
    assert!(pending().await.is_empty());
}

#[tokio::test]
async fn mutual_back_token() {
    for name in ["classic", "pq"] {
        let a_dir = node_dir("ma", 1, name, INVITE);
        let b_dir = node_dir("mb", 2, name, INVITE);
        let a = run(&a_dir, methods()).await;
        let b = run(&b_dir, methods()).await;
        let addr = a.addresses[0].clone();
        let mutual = InviteCreate {
            mutual: true,
            ..InviteCreate::default()
        };
        let text = invite_text(&new_invite(
            &a_dir,
            &a.peer_id,
            &addr,
            mutual.clone(),
            now_s(),
        ))
        .unwrap();
        let visitors = || Some(vec!["visitors".to_string()]);
        let acc = accept_invite(&b, &text, visitors()).await.unwrap();
        assert!(acc.back, "{name}");
        let recs = load_invite_records(&b_dir);
        assert_eq!(recs.len(), 1);
        assert_eq!(recs[0].flags, INVITE_MUTUAL);
        assert_eq!(recs[0].redeemed[0].peer, a.peer_id.0);
        assert_eq!(held_roots(&a_dir), 1, "{name}: A keeps the counter-token");
        // A calls B: the group, not more
        let port = b.addresses[0].rsplit(':').next().unwrap();
        let ma = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap();
        // the preferred connection: B is connected to A since the redemption, a second one
        // would go away as a duplicate (5.2)
        let o = alligator::connmgr::ConnectOptions {
            addrs: vec![ma],
            ..Default::default()
        };
        let conn = alligator::run::node_connect(&a, &b.peer_id, &o)
            .await
            .unwrap();
        assert_eq!(
            invoke_name(&conn, "echo", vec![t("back")]).await,
            Ok(t("back")),
            "{name}"
        );
        assert_eq!(
            code_of(invoke_name(&conn, "secret", vec![]).await),
            CODE_FORBIDDEN
        );
        // accepting again uses the same counter-token
        accept_invite(&b, &text, visitors()).await.unwrap();
        assert_eq!(load_invite_records(&b_dir).len(), 1);
        // without the bit mutual: nothing goes back
        let plain = invite_text(&new_invite(
            &a_dir,
            &a.peer_id,
            &addr,
            InviteCreate::default(),
            now_s(),
        ))
        .unwrap();
        let q = accept_invite(&b, &plain, visitors()).await.unwrap();
        assert!(!q.back);
        assert_eq!(load_invite_records(&b_dir).len(), 1);
        let r = accept_invite(&b, &plain, Some(vec!["admins".into()])).await;
        assert_eq!(
            text_of(r.map(|_| Value::Null)),
            format!("{CODE_BAD_REQUEST} back-groups[0]: scope")
        );
        // a refused redemption revokes a new counter-token
        let used = invite_text(&new_invite(&a_dir, &a.peer_id, &addr, mutual, now_s())).unwrap();
        let c = run(&node_dir("mc", 3, name, INVITE), vec![]).await;
        accept_invite(&c, &used, None).await.unwrap();
        let _ = std::fs::remove_dir_all(b_dir.join(INVITE_DIR));
        let r = accept_invite(&b, &used, visitors()).await;
        assert_eq!(text_of(r.map(|_| Value::Null)), refused());
        assert!(
            load_invite_records(&b_dir).is_empty(),
            "{name}: record stays"
        );
        close_node(&a);
        close_node(&b);
        close_node(&c);
    }
}

#[tokio::test]
async fn back_with_wrong_holder() {
    let a_dir = node_dir("ha", 1, "classic", INVITE);
    let b_dir = node_dir("hb", 2, "classic", INVITE);
    let a = run(&a_dir, methods()).await;
    let nb = node_from_config(
        &load_node_config(&b_dir.join("node.json")).unwrap(),
        now_ms(),
    )
    .unwrap();
    let root = nb.invite_root.clone().unwrap();
    let addr = a.addresses[0].clone();
    let mutual = InviteCreate {
        mutual: true,
        ..InviteCreate::default()
    };
    let inv = new_invite(&a_dir, &a.peer_id, &addr, mutual, now_s());
    let c = raw_client(&addr, Profile::Classic, &a.peer_id, 2).await;
    let issue = |holder: &PeerId| {
        let g = InviteGrant {
            holder: holder.0.clone(),
            groups: vec!["visitors".into()],
            node: Some(nb.identity.peer_id.0.clone()),
            valid_s: 3600,
            via: vec![],
        };
        bundle_value(&issue_invite_token(&root, &g, now_s()).unwrap())
    };
    let code = || Value::Bytes(inv.code.clone());
    let rid = || Value::Bytes(root.root_id.clone());
    for (back, want) in [
        (
            Value::Array(vec![rid(), issue(&nb.identity.peer_id)]),
            format!("{CODE_BAD_REQUEST} back rejected: holder"),
        ),
        (
            Value::Array(vec![Value::Bytes(vec![1, 2, 3]), issue(&a.peer_id)]),
            format!("{CODE_BAD_REQUEST} back rejected: root"),
        ),
        (
            Value::Array(vec![t("x")]),
            format!("{CODE_BAD_REQUEST} back must be [root-id, token-result]"),
        ),
    ] {
        assert_eq!(redeem(&c, vec![code(), back]).await, want);
    }
    assert_eq!(load_invite_records(&a_dir)[0].uses, 1);
    let good = Value::Array(vec![rid(), issue(&a.peer_id)]);
    assert_eq!(redeem(&c, vec![code(), good]).await, "ok");
    assert_eq!(held_roots(&a_dir), 1);
    close_node(&a);
}

/// The counter-token among the arguments of `$invite`.
fn back_of(args: &[Value]) -> TokenBundle {
    invite_args(args).unwrap().1.unwrap().bundle
}

/// A replaced hook of A, which gets the real one.
type Answers = Box<dyn Fn(InviteHook) -> InviteHook + Send>;

// Whenever accepting ends with an error, the counter-token is revoked (PLANUNG IW9).
#[tokio::test]
async fn a_failure_leaves_the_inviting_node_no_counter_token() {
    let refused_token = |real: InviteHook, holder: PeerId, a_dir: PathBuf| -> InviteHook {
        Arc::new(move |q| {
            let (real, holder, a_dir) = (real.clone(), holder.clone(), a_dir.clone());
            Box::pin(async move {
                let (_, b) = real(q).await?;
                let root = load_invite_root(&a_dir, Profile::Classic).unwrap();
                let g = InviteGrant {
                    holder: holder.0.clone(),
                    groups: vec!["visitors".into()],
                    node: None,
                    valid_s: 3600,
                    via: vec![],
                };
                let of_other = issue_invite_token(&root, &g, now_s()).unwrap();
                let v = vec![Value::Bytes(root.root_id), bundle_value(&of_other)];
                Ok((Value::Array(v), b))
            })
        })
    };
    // what the answer is, or what is in the way of a file in the folder of B when it comes
    let cases: [(&str, bool, Option<&str>, &str); 5] = [
        ("answer", false, None, "500 invalid answer to $invite"),
        (
            "holder",
            false,
            None,
            "500 token of the invitation rejected: holder",
        ),
        ("held", false, Some("held"), "500"),
        ("todo", false, Some(KEY_TODO_FILE), "500"),
        ("device", true, Some("invites/devices"), "500"),
    ];
    for (i, (what, device, in_the_way, want)) in cases.into_iter().enumerate() {
        let name = format!("iw9{what}");
        let a_dir = node_dir(&name, 1, "classic", INVITE);
        let seen: Arc<Mutex<Option<TokenBundle>>> = Arc::default();
        let (keep, of) = (seen.clone(), a_dir.clone());
        let wrong: Answers = match i {
            0 => Box::new(|real| {
                Arc::new(move |q| {
                    let real = real.clone();
                    Box::pin(async move {
                        let (_, b) = real(q).await?;
                        Ok((Value::Array(vec![t("no token")]), b))
                    })
                })
            }),
            1 => Box::new(move |real| {
                let other = create_identity(seed(7), Profile::Classic).unwrap().peer_id;
                refused_token(real, other, of.clone())
            }),
            _ => Box::new(|real| real),
        };
        let b_dir = node_dir(&name, 2, "classic", INVITE);
        let blocked = in_the_way.map(|f| b_dir.join(f));
        let at_answer = blocked.clone();
        let s = serve_a(&name, &a_dir, move |n| {
            let real = wrong(n.invite_hook.clone().unwrap());
            n.invite_hook = Some(Arc::new(move |q: InviteQuery| {
                *keep.lock().unwrap() = Some(back_of(&q.args));
                if let Some(f) = &at_answer {
                    let _ = std::fs::remove_file(f);
                    let _ = std::fs::remove_dir_all(f);
                    std::fs::create_dir_all(f.parent().unwrap()).unwrap();
                    // `held` is a folder, so there a file is in the way
                    match what {
                        "held" => std::fs::write(f, "x").unwrap(),
                        _ => std::fs::create_dir(f).unwrap(),
                    }
                }
                real(q)
            }));
        })
        .await;
        let b = run(&b_dir, methods()).await;
        let me = s.n.identity.peer_id.clone();
        let c = InviteCreate {
            mutual: true,
            device,
            ..InviteCreate::default()
        };
        let text = invite_text(&new_invite(&a_dir, &me, &s.addr, c, now_s())).unwrap();
        let r = match device {
            true => accept_device(&b, &text).await,
            false => accept_invite(&b, &text, Some(vec!["visitors".into()])).await,
        };
        let got = text_of(r.map(|_| Value::Null));
        assert!(got.starts_with(want), "{what}: {got}");
        if let Some(f) = &blocked {
            let _ = std::fs::remove_file(f);
            let _ = std::fs::remove_dir(f);
        }
        assert!(
            load_invite_records(&b_dir).is_empty(),
            "{what}: record stays"
        );
        let back = seen.lock().unwrap().clone().unwrap();
        close_node(&b);
        // also after a restart
        let loaded = load_node_config(&b_dir.join("node.json")).unwrap();
        let n = node_from_config(&loaded, now_ms()).unwrap();
        let r = add_token(&mut n.access.authorizer.lock().unwrap(), &me.0, &back);
        assert_eq!(r.code(), "revoked", "{what}");
    }
}

// Nor when nobody waits for the end any more, e.g. because the call to the admin API was given up.
#[tokio::test]
async fn an_accept_given_up_leaves_no_counter_token() {
    let a_dir = node_dir("gone", 1, "classic", INVITE);
    let b_dir = node_dir("gone", 2, "classic", INVITE);
    // how many records B has when A is asked
    let (tell, mut asked) = tokio::sync::mpsc::unbounded_channel();
    let of = b_dir.clone();
    let s = serve_a("gone", &a_dir, move |n| {
        n.invite_hook = Some(Arc::new(move |_| {
            tell.send(load_invite_records(&of).len()).unwrap();
            Box::pin(std::future::pending())
        }));
    })
    .await;
    let b = run(&b_dir, methods()).await;
    let c = InviteCreate {
        mutual: true,
        ..InviteCreate::default()
    };
    let inv = new_invite(&a_dir, &s.n.identity.peer_id, &s.addr, c, now_s());
    let text = invite_text(&inv).unwrap();
    tokio::select! {
        _ = accept_invite(&b, &text, Some(vec!["visitors".into()])) => panic!("no answer"),
        there = asked.recv() => assert_eq!(there, Some(1)),
    }
    assert!(load_invite_records(&b_dir).is_empty());
    close_node(&b);
}

// `$invite` answers over a connection this node has dialed itself, too, as over an accepted one, and
// its brake counts for the address there (PLANUNG IW10).
#[tokio::test]
async fn redeem_over_a_connection_the_inviting_node_has_dialed() {
    let (g_dir, f_dir) = (
        node_dir("dg", 1, "classic", INVITE),
        node_dir("df", 2, "classic", ""),
    );
    let (g, f) = (run(&g_dir, methods()).await, run(&f_dir, vec![]).await);
    let port = f.addresses[0].rsplit(':').next().unwrap();
    let at = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap();
    let conn = node_dial(&g, &f.peer_id, &[at]).await.unwrap();
    // F knows of it with the first message
    while node_conns(&f, &g.peer_id).is_empty() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // nobody answers at the address of the invitation: only the open connection is left
    let nowhere = "127.0.0.1:1";
    let inv = new_invite(
        &g_dir,
        &g.peer_id,
        nowhere,
        InviteCreate::default(),
        now_s(),
    );
    let acc = accept_invite(&f, &invite_text(&inv).unwrap(), None).await;
    let acc = acc.map_err(|e| format!("{e:?}")).unwrap();
    assert_eq!(acc.peer, g.peer_id);
    let r = invoke_name(&acc.conn, "echo", vec![t("hi")]).await;
    assert_eq!(r, Ok(t("hi")), "admitted at once");
    assert_eq!(node_conns(&g, &f.peer_id).len(), 1);
    let wrong = |b: u8| vec![Value::Bytes(vec![b; INVITE_CODE_LEN])];
    for b in 0..INVITE_FAILURES {
        assert_eq!(redeem(&acc.conn, wrong(b as u8)).await, refused());
    }
    let braked = format!("{CODE_TOO_MANY} {INVITE_TOO_MANY}");
    assert_eq!(redeem(&acc.conn, wrong(99)).await, braked);
    // the same key as for a connection from there
    let c = raw_client(&g.addresses[0], Profile::Classic, &g.peer_id, 5).await;
    assert_eq!(redeem(&c, wrong(98)).await, braked);
    close_rpc(&conn);
    close_node(&g);
    close_node(&f);
}
