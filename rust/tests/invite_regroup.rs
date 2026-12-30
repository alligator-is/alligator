//! Other groups for a single redemption (SPEC 2, PLANUNG GR1) like js/src/invite-regroup.test.ts and
//! go/invite_regroup_test.go: what is taken away ends at once, the new token counts at A before the peer has
//! it, B fetches it by itself, the limits of `admin.invites.regroup`, own devices and older nodes.

use alligator::run::{
    RunOptions, RunningNode, accept_device, accept_invite, close_node, node_call, node_dial,
    run_node,
};
use alligator::*;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const GROUPS: [&str; 5] = ["readers", "writers", "others", "fourth", "fifth"];
const METHODS: [&str; 3] = ["read", "write", "more"];

fn seed(b: u8) -> &'static [u8; 32] {
    Box::leak(Box::new([b; 32]))
}

fn t(s: &str) -> Value {
    Value::Text(s.into())
}

fn names(groups: &[&str]) -> Value {
    Value::Array(groups.iter().map(|g| t(g)).collect())
}

fn strings(groups: &[&str]) -> Vec<String> {
    groups.iter().map(|g| (*g).to_owned()).collect()
}

fn now_s() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

/// The number a call gives, or its error as text.
fn outcome(r: Result<Value, CallError>) -> String {
    match r {
        Ok(Value::Int(n)) => n.to_string(),
        Ok(_) => "ok".into(),
        Err(e) => match e.message {
            Some(m) => format!("{} {m}", e.code),
            None => e.code.to_string(),
        },
    }
}

fn hs(profile: Profile, s: u8, remote: &PeerId) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile,
        app_key: "test",
        seed: seed(s),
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
    let id = format!("alligator-regroup-{name}-{b}-{}", std::process::id());
    let dir = std::env::temp_dir().join(&id);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("node.seed"), format!("{b:02x}").repeat(32)).unwrap();
    let rules = [
        ("readers", "read"),
        ("writers", "write"),
        ("others", "more"),
    ]
    .map(|(g, m)| format!("group_right(\"{g}\", \"{m}\");\n"));
    std::fs::write(dir.join("access.datalog"), rules.concat()).unwrap();
    let local = match cfg!(windows) {
        true => format!("{LOCAL_PIPE_PREFIX}{id}"),
        false => dir.join("node.sock").to_string_lossy().into_owned(),
    };
    let config = serde_json::json!({"v": 1, "seed": "node.seed", "appKey": "test", "profile": profile,
        "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "access": "access.datalog", "invite": {"groups": GROUPS},
        "local": local, "limits": {"datalogTimeMs": 1000, "admissionS": 1}});
    std::fs::write(dir.join("node.json"), config.to_string()).unwrap();
    Node { dir, local }
}

async fn start(d: &Node) -> RunningNode {
    let until = Instant::now() + Duration::from_secs(5);
    loop {
        let methods = METHODS.iter().zip(8..).map(|(name, id)| ServiceMethod {
            name: (*name).into(),
            id,
            handler: handler(move |_: Call| async move { Ok(t(name)) }),
            describe: None,
        });
        let o = RunOptions {
            methods: methods.collect(),
            ..RunOptions::default()
        };
        match run_node(&d.dir.join("node.json"), o).await {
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

fn invite_text(d: &Node, n: &RunningNode, groups: &[&str], c: InviteCreate) -> String {
    let cfg = InviteConfig {
        groups: strings(&GROUPS),
        confirm: false,
    };
    let host = InviteHost {
        dir: &d.dir,
        config: Some(&cfg),
        peer_id: &n.peer_id.0,
        app_key: "test",
    };
    let groups = strings(groups);
    let c = InviteCreate { groups, ..c };
    create_invite(&host, &[ma_of(n)], &c, now_s(), None)
        .unwrap()
        .1
}

async fn admin(d: &Node, profile: Profile, n: &RunningNode) -> RpcConn {
    let hs = hs(profile, 9, &n.peer_id);
    let sc = connect_hello_local(&d.local, &hs, &Hello::default()).await;
    serve_rpc(sc.unwrap(), None, RpcConfig::default())
}

async fn client(
    n: &RunningNode,
    profile: Profile,
    s: u8,
    tokens: Vec<TokenBundle>,
    service: Option<Arc<Service>>,
) -> RpcConn {
    let hello = Hello {
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let sc = connect_hello(&n.addresses[0], &hs(profile, s, &n.peer_id), &hello).await;
    let cfg = RpcConfig {
        tokens,
        ..RpcConfig::default()
    };
    serve_rpc(sc.unwrap(), service, cfg)
}

/// What the peer behind this connection may do.
async fn may(c: &RpcConn) -> String {
    let mut out = Vec::new();
    for m in METHODS {
        if invoke_name(c, m, vec![]).await.is_ok() {
            out.push(m);
        }
    }
    out.join(",")
}

async fn eventually(what: &str, f: impl Fn() -> bool) {
    for _ in 0..400 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("{what}");
}

/// Waits until the node has no connection of the peer any more.
async fn gone_at(adm: &RpcConn, p: &PeerId) {
    for _ in 0..400 {
        let args = vec![Value::Bytes(p.0.clone())];
        let v = invoke_name(adm, "admin.privacy.export", args)
            .await
            .unwrap();
        if get(&v, "connections") == Some(&Value::Array(vec![])) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("the connection stays");
}

fn get<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    let Value::Map(m) = v else { return None };
    m.iter().find(|(k, _)| *k == t(key)).map(|(_, v)| v)
}

fn first<'a>(v: &'a Value, key: &str) -> &'a Value {
    match get(v, key) {
        Some(Value::Array(a)) => &a[0],
        x => panic!("{key}: {x:?}"),
    }
}

fn refs_of(d: &Node) -> Vec<Vec<u8>> {
    let held = load_held(&d.dir.join("held")).unwrap();
    held.iter().map(|b| token_ref(&b.token)).collect()
}

async fn regroup(adm: &RpcConn, id: &str, p: &PeerId, groups: &[&str]) -> String {
    let args = vec![t(id), Value::Bytes(p.0.clone()), names(groups)];
    outcome(invoke_name(adm, "admin.invites.regroup", args).await)
}

#[tokio::test]
async fn groups_of_one_peer_change_at_once_and_it_fetches_the_new_token() {
    for (name, profile) in [("classic", Profile::Classic), ("pq", Profile::Pq)] {
        let (ad, bd) = (node_dir("a", 1, name), node_dir("b", 2, name));
        let (mut a, mut b) = (start(&ad).await, start(&bd).await);
        let five = InviteCreate {
            uses: Some(5),
            ..InviteCreate::default()
        };
        let text = invite_text(&ad, &a, &["readers", "writers"], five);
        let acc = accept_invite(&b, &text, None).await.unwrap();
        let record = || load_invite_records(&ad.dir).remove(0);
        let (id, p) = (record().id(), b.peer_id.clone());
        let mut adm = admin(&ad, profile, &a).await;
        assert_eq!(may(&acc.conn).await, "read,write", "{name}");
        let fetched = async |old: &[u8]| {
            let other = || matches!(refs_of(&bd).as_slice(), [r] if r != old);
            eventually("B fetches the new token", other).await;
        };
        let held_groups = || {
            let held = load_held(&bd.dir.join("held")).unwrap().remove(0);
            let info = alligator::issue::inspect_token(&held.token, &acc.root_id).unwrap();
            let code = &info.blocks[0].code;
            let has = |g: &&str| code.contains(&format!("group(\"{g}\")"));
            GROUPS.into_iter().filter(has).collect::<Vec<_>>().join(",")
        };

        // the same groups: nothing happens
        assert_eq!(regroup(&adm, &id, &p, &["writers", "readers"]).await, "0");
        let d = record().redeemed.remove(0);
        assert_eq!((d.groups, d.tokens.len()), (None, 1));

        // one more: nothing is revoked, the invitation stays open
        let all = ["readers", "writers", "others"];
        assert_eq!(regroup(&adm, &id, &p, &all).await, "0");
        assert_eq!(may(&acc.conn).await, "read,write,more", "at once");
        fetched(&acc.token_ref).await;
        assert_eq!(held_groups(), "readers,writers,others");
        let r = record();
        assert_eq!((r.uses, r.redeemed[0].tokens.len()), (4, 2));
        let ls = invoke_name(&adm, "admin.invites.ls", vec![]).await.unwrap();
        let Value::Array(ls) = ls else { panic!() };
        assert_eq!(get(first(&ls[0], "redeemed"), "groups"), Some(&names(&all)));

        // two are taken away: both tokens so far are revoked, the invitation is closed
        let old = load_held(&bd.dir.join("held")).unwrap();
        assert_eq!(regroup(&adm, &id, &p, &["readers"]).await, "2", "{name}");
        assert_eq!(may(&acc.conn).await, "read", "at once");
        assert_eq!(record().uses, 0);
        fetched(&token_ref(&old[0].token)).await;
        assert_eq!(held_groups(), "readers");

        // B is away and its groups change; A starts again; the old token opens nothing any more, the peer
        // ID does
        close_node(&b);
        gone_at(&adm, &p).await;
        assert_eq!(regroup(&adm, &id, &p, &["writers"]).await, "1");
        close_rpc(&adm);
        close_node(&a);
        a = start(&ad).await;
        adm = admin(&ad, profile, &a).await;
        let raw = client(&a, profile, 2, old.clone(), None).await;
        assert_eq!(may(&raw).await, "write", "a node that knows nothing of it");
        close_rpc(&raw);
        let stranger = client(&a, profile, 3, old, None).await;
        assert_eq!(may(&stranger).await, "", "somebody else with that token");
        b = start(&bd).await;
        let conn = node_dial(&b, &a.peer_id, &[ma_of(&a)]).await.unwrap();
        assert_eq!(may(&conn).await, "write");
        let last = token_ref(&record().redeemed[0].tokens.last().unwrap().0);
        let has_last = || refs_of(&bd) == [last.clone()];
        eventually("fetched on the next connection", has_last).await;
        assert_eq!(held_groups(), "writers");

        // what the node stores about the peer names the groups; after revoking, nothing counts any more
        let peer = Value::Bytes(p.0.clone());
        let data = invoke_name(&adm, "admin.privacy.export", vec![peer.clone()]);
        let data = data.await.unwrap();
        let its = get(first(&data, "invites"), "groups");
        assert_eq!(its, Some(&names(&["writers"])));
        let revoked = invoke_name(&adm, "admin.invites.revoke", vec![t(&id), peer]);
        assert_eq!(outcome(revoked.await), "1", "only the one that still held");
        assert_eq!(may(&conn).await, "");
        let held = load_held(&bd.dir.join("held")).unwrap();
        let again = client(&a, profile, 2, held, None).await;
        assert_eq!(may(&again).await, "");
        for c in [&adm, &stranger, &again] {
            close_rpc(c);
        }
        close_node(&a);
        close_node(&b);
    }
}

#[tokio::test]
async fn the_limits_of_regrouping() {
    let p = Profile::Classic;
    let dirs = [1, 2, 3].map(|b| node_dir("limits", b, "classic"));
    let [ad, bd, ld] = &dirs;
    let (a, b, l) = (start(ad).await, start(bd).await, start(ld).await);
    let text = invite_text(ad, &a, &["readers"], InviteCreate::default());
    accept_invite(&b, &text, None).await.unwrap();
    let r = load_invite_records(&ad.dir).remove(0);
    let (id, peer) = (r.id(), Value::Bytes(b.peer_id.0.clone()));
    let adm = admin(ad, p, &a).await;
    let call =
        async |args: Vec<Value>| outcome(invoke_name(&adm, "admin.invites.regroup", args).await);
    let readers = names(&["readers"]);
    let other = Value::Bytes(l.peer_id.0.clone());
    for (args, want) in [
        (vec![t(&id), peer.clone()], "400 args[2]: missing"),
        (
            vec![t("x"), peer.clone(), readers.clone()],
            "400 id must be 16 lowercase hex characters",
        ),
        (
            vec![t("0000000000000000"), peer.clone(), readers.clone()],
            "404 unknown invitation",
        ),
        (
            vec![t(&id), Value::Bytes(vec![1; 32]), readers.clone()],
            "400 not a valid peer ID",
        ),
        (
            vec![t(&id), peer.clone(), names(&["readers", "admins"])],
            "400 args[2][1]: scope",
        ),
        (
            vec![t(&id), peer.clone(), names(&["readers", "readers"])],
            "400 args[2][1]: duplicate",
        ),
        (
            vec![t(&id), peer.clone(), names(&["a b"])],
            "400 args[2][0]: not a valid group name",
        ),
        (
            vec![t(&id), other.clone(), readers.clone()],
            "404 peer has no running redemption",
        ),
    ] {
        assert_eq!(call(args).await, want);
    }
    for g in [t("readers"), names(&[]), names(&GROUPS)] {
        let got = call(vec![t(&id), peer.clone(), g]).await;
        assert!(got.starts_with("400 args[2]"), "{got}");
    }
    assert_eq!(
        load_invite_records(&ad.dir),
        std::slice::from_ref(&r),
        "nothing changed"
    );

    // one that is over, one renewed for another device, an own device
    let writers = || call(vec![t(&id), peer.clone(), names(&["writers"])]);
    let mut over = r.clone();
    over.redeemed[0].until = now_s() - 1;
    save_invite_record(&ad.dir, &over).unwrap();
    assert_eq!(writers().await, "404 peer has no running redemption");
    let mut via = r.clone();
    via.via = vec![l.peer_id.0.clone()];
    save_invite_record(&ad.dir, &via).unwrap();
    let want = "400 renewed for another device: change it there";
    assert_eq!(writers().await, want);
    save_invite_record(&ad.dir, &r).unwrap();
    let device = InviteCreate {
        device: true,
        ..InviteCreate::default()
    };
    accept_device(&l, &invite_text(ad, &a, &["readers"], device))
        .await
        .unwrap();
    let records = load_invite_records(&ad.dir);
    let own = records.iter().find(|x| x.id() != id).unwrap().id();
    let got = call(vec![t(&own), other, readers]).await;
    assert_eq!(got, "400 an own device has all groups");

    // only the inviting node may say that something was changed, and the call carries nothing
    let o = ConnectOptions::default();
    let changed = "node.invite.changed";
    let got = node_call(&a, &b.peer_id, changed, vec![], &o).await;
    assert_eq!(outcome(got), "ok");
    let got = outcome(node_call(&a, &b.peer_id, changed, vec![Value::Int(1)], &o).await);
    assert!(got.starts_with("400"), "{got}");
    let got = node_call(&b, &a.peer_id, changed, vec![], &o).await;
    assert_eq!(outcome(got), "403 not your inviting node");
    // and without the right for it nobody changes groups
    let args = vec![t(&id), peer.clone(), names(&["readers", "writers"])];
    let got = node_call(&b, &a.peer_id, "admin.invites.regroup", args, &o).await;
    assert_eq!(outcome(got), "403");
    close_rpc(&adm);
    for n in [&a, &b, &l] {
        close_node(n);
    }
}

// A lost answer: with an earlier token the peer gets the last one again; at most four are kept.
#[tokio::test]
async fn a_lost_answer_costs_nothing() {
    let p = Profile::Classic;
    let (ad, bd) = (
        node_dir("lost", 1, "classic"),
        node_dir("lost", 2, "classic"),
    );
    let (a, b) = (start(&ad).await, start(&bd).await);
    let hour = InviteCreate {
        valid_s: Some(3600),
        ..InviteCreate::default()
    };
    let text = invite_text(&ad, &a, &["readers"], hour);
    let acc = accept_invite(&b, &text, None).await.unwrap();
    close_node(&b);
    let record = || load_invite_records(&ad.dir).remove(0);
    let refs = || -> Vec<Vec<u8>> {
        let tokens = record().redeemed.remove(0).tokens;
        tokens.iter().map(|(t, _)| token_ref(t)).collect()
    };
    let conn = client(&a, p, 2, vec![acc.bundle.clone()], None).await;
    let renew = async |r: &[u8]| {
        let mut rec = record();
        rec.redeemed[0].until = now_s() + 900;
        save_invite_record(&ad.dir, &rec).unwrap();
        let args = vec![Value::Bytes(r.to_vec())];
        let v = invoke(&conn, METHOD_INVITE_RENEW, args).await.unwrap();
        let Value::Array(v) = v else { panic!() };
        token_ref(&bundle_from_value(&v[1]).unwrap().token)
    };
    let one = renew(&acc.token_ref).await;
    assert_eq!(refs(), [acc.token_ref.clone(), one.clone()]);
    assert_eq!(renew(&acc.token_ref).await, one, "the same again");
    assert_eq!(refs().len(), 2);
    // a token each second, so that they differ
    for _ in 0..3 {
        tokio::time::sleep(Duration::from_millis(1_050)).await;
        renew(refs().last().unwrap()).await;
    }
    assert_eq!(refs().len(), 4);
    assert!(!refs().contains(&acc.token_ref));
    close_rpc(&conn);
    let adm = admin(&ad, p, &a).await;
    gone_at(&adm, &b.peer_id).await;
    let alone = client(&a, p, 2, vec![acc.bundle.clone()], None).await;
    assert_eq!(may(&alone).await, "", "the oldest was revoked");
    close_rpc(&alone);
    close_rpc(&adm);
    close_node(&a);
}

// Own devices: what another one renewed goes as well, what it gave itself stays.
#[tokio::test]
async fn own_devices_take_back_only_what_they_renewed() {
    let p = Profile::Classic;
    let dirs = [1, 2, 3].map(|b| node_dir("devices", b, "classic"));
    let [hd, ld, bd] = &dirs;
    let (h, l, b) = (start(hd).await, start(ld).await, start(bd).await);
    let device = InviteCreate {
        device: true,
        ..InviteCreate::default()
    };
    accept_device(&l, &invite_text(hd, &h, &["readers"], device))
        .await
        .unwrap();
    let text = invite_text(hd, &h, &["readers", "writers"], InviteCreate::default());
    accept_invite(&b, &text, None).await.unwrap();
    let mut records = load_invite_records(&hd.dir).into_iter();
    let r = records.find(|r| r.groups.len() == 2).unwrap();
    // L keeps one record that it renewed for H, and one of its own for the same peer
    for (code, via) in [(7, vec![h.peer_id.0.clone()]), (8, vec![])] {
        let mut m = r.clone();
        m.code_hash = vec![code; 32];
        (m.via, m.uses, m.expires) = (via, 0, now_s() + 3600);
        (m.redeemed[0].time, m.redeemed[0].until) = (now_s(), now_s() + 3600);
        save_invite_record(&ld.dir, &m).unwrap();
    }
    let todo = || load_invite_devices(&hd.dir).devices.remove(0).todo;
    let adm = admin(hd, p, &h).await;
    let one_less = regroup(&adm, &r.id(), &b.peer_id, &["readers"]).await;
    assert_eq!(one_less, "1");
    eventually("L has heard of it", || todo().is_empty()).await;
    let mut left = load_invite_records(&ld.dir);
    left.retain(|r| r.redeemed.iter().any(|d| d.peer == b.peer_id.0));
    let left: Vec<u8> = left.iter().map(|r| r.code_hash[0]).collect();
    assert_eq!(left, [8], "only what it renewed for H");

    // the message waits as its own kind while L is away
    let l_held = load_held(&ld.dir.join("held")).unwrap();
    close_node(&l);
    gone_at(&adm, &l.peer_id).await;
    let other = regroup(&adm, &r.id(), &b.peer_id, &["writers"]).await;
    assert_eq!(other, "1");
    assert_eq!(todo(), [(DEVICE_OP_RENEWED, b.peer_id.0.clone())]);
    // a device before 0.211 takes only one argument: it gets the message without the second
    let got: Arc<Mutex<Vec<usize>>> = Arc::default();
    let seen = got.clone();
    let service = create_service(vec![ServiceMethod {
        name: "node.devices.revoke".into(),
        id: METHOD_DEVICES_REVOKE,
        handler: handler(move |c: Call| {
            seen.lock().unwrap().push(c.args.len());
            async move {
                match c.args.len() {
                    1 => Ok(Value::Int(1)),
                    _ => Err(call_error(CODE_BAD_REQUEST, Some("[peer-id]"))),
                }
            }
        }),
        describe: None,
    }]);
    let old = client(&h, p, 2, l_held, Some(service.unwrap())).await;
    let renewed = invoke(&old, METHOD_INVITE_RENEW, vec![]).await;
    assert_eq!(outcome(renewed), "403 not due");
    eventually("delivered to the older one", || todo().is_empty()).await;
    assert_eq!(*got.lock().unwrap(), [2, 1]);
    close_rpc(&old);
    close_rpc(&adm);
    close_node(&h);
    close_node(&b);
}
