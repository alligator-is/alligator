//! Who is out stays out (SPEC 2.6, PLANUNG GS83 to GS85): a thief with a lost device keeps nothing,
//! a founder never becomes the guest of its guest, and nobody who is excluded comes back through an
//! invitation it knows. Same cases as js/src/key-out.test.ts and go/key_out_test.go.

mod key_bench;

use std::sync::Arc;
use std::time::Duration;

use alligator::run::{RunOptions, RunningNode, accept_invite, close_node, node_conns, run_node};
use alligator::*;
use key_bench::{Dir, folder, list, peer, setup_of, trust_of};
use serde_json::json;

/// A running node that invites into the group visitors, without asking a human.
struct Out {
    n: RunningNode,
    dir: Dir,
    local: String,
}

fn t(s: &str) -> Value {
    Value::Text(s.into())
}

fn now() -> u64 {
    now_ms() as u64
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

fn get<'a>(v: &'a Value, k: &str) -> &'a Value {
    let Value::Map(m) = v else { panic!("{v:?}") };
    &m.iter().find(|(x, _)| *x == t(k)).unwrap().1
}

fn hs(b: u8, remote: &PeerId) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "one",
        seed: Box::leak(Box::new([b; 32])),
        remote: Some(Box::leak(Box::new(remote.clone()))),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

async fn start(name: &str, b: u8) -> Out {
    let limits = json!({"datalogTimeMs": 1000, "admissionS": 1});
    let invite = json!({"groups": ["visitors"], "confirm": false});
    let more = json!({"access": "access.datalog", "invite": invite, "limits": limits});
    let dir = folder(b, more);
    let rights = "group_right(\"visitors\", \"echo\");\n";
    std::fs::write(dir.0.join("access.datalog"), rights).unwrap();
    let local = if cfg!(windows) {
        format!("{LOCAL_PIPE_PREFIX}out-{name}-{}", std::process::id())
    } else {
        dir.0.join("node.sock").to_string_lossy().into_owned()
    };
    let path = dir.0.join("node.json");
    let mut c: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    c["local"] = json!(local);
    std::fs::write(&path, c.to_string()).unwrap();
    let echo = ServiceMethod {
        name: "echo".into(),
        id: 8,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
        describe: None,
    };
    let options = RunOptions {
        methods: vec![echo],
        key_tick: Some(Duration::from_millis(20)),
        ..RunOptions::default()
    };
    let n = run_node(&path, options).await.unwrap();
    Out { n, dir, local }
}

fn text(x: &Out, c: InviteCreate) -> String {
    let port = x.n.addresses[0].rsplit(':').next().unwrap();
    let at = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap();
    let groups = || vec!["visitors".to_string()];
    let cfg = InviteConfig {
        groups: groups(),
        confirm: false,
    };
    let host = InviteHost {
        dir: &x.dir.0,
        config: Some(&cfg),
        peer_id: &x.n.peer_id.0,
        app_key: "one",
    };
    let c = InviteCreate {
        groups: groups(),
        ..c
    };
    create_invite(&host, &[at], &c, now() / 1000, None)
        .unwrap()
        .1
}

fn code(x: &Out, uses: u64) -> Vec<u8> {
    let c = InviteCreate {
        uses: Some(uses),
        ..Default::default()
    };
    parse_invite(&text(x, c)).unwrap().code
}

/// A connection of the peer with this seed byte, with the tokens it shows.
async fn as_peer(x: &Out, b: u8, tokens: Vec<TokenBundle>) -> RpcConn {
    let hello = Hello {
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let sc = connect_hello(&x.n.addresses[0], &hs(b, &x.n.peer_id), &hello)
        .await
        .unwrap();
    let config = RpcConfig {
        tokens,
        ..RpcConfig::default()
    };
    serve_rpc(sc, None, config)
}

async fn admin(x: &Out) -> RpcConn {
    let sc = connect_hello_local(&x.local, &hs(9, &x.n.peer_id), &Hello::default())
        .await
        .unwrap();
    serve_rpc(sc, None, RpcConfig::default())
}

async fn redeem_as(c: &RpcConn, code: &[u8]) -> String {
    text_of(invoke(c, METHOD_INVITE, vec![Value::Bytes(code.to_vec())]).await)
}

/// The peer with this seed byte redeems the code over a connection of its own.
async fn redeem(x: &Out, b: u8, code: &[u8]) -> String {
    let c = as_peer(x, b, vec![]).await;
    let r = redeem_as(&c, code).await;
    close_rpc(&c);
    r
}

fn ring_of(x: &Out) -> KeyRing {
    load_key_ring(&x.dir.0.join(RENEWALS_FILE), "one").unwrap()
}

fn record_of(x: &Out, code: &[u8]) -> Option<InviteRecord> {
    let hash = invite_code_hash(code);
    let mut all = load_invite_records(&x.dir.0).into_iter();
    all.find(|r| r.code_hash == hash)
}

fn uses(x: &Out, code: &[u8]) -> u64 {
    record_of(x, code).map_or(99, |r| r.uses)
}

fn noted(x: &Out) -> (bool, bool) {
    let todo = load_key_todo(&x.dir.0).unwrap();
    (todo.guest, todo.founder)
}

/// How many keys a caller knows after it asked for the keys of the network.
async fn learns(c: &RpcConn) -> usize {
    let mut mine = create_key_ring("one");
    let _ = learn_keys(c, &mut mine, now()).await;
    ring_at(&mine, now()).accept.len()
}

/// Refused, or the connection without a valid token is closed already.
fn refused(text: &str) -> bool {
    text.starts_with("403") || text.starts_with("502")
}

const NO: &str = "403 invite";

#[tokio::test]
async fn a_thief_with_a_lost_device_keeps_nothing() {
    // H and L are own devices of one person; L is the one that gets stolen
    let (h, l) = (start("thief-h", 1).await, start("thief-l", 2).await);
    let device = InviteCreate {
        device: true,
        ..Default::default()
    };
    let acc = accept_invite(&l.n, &text(&h, device), None).await.unwrap();
    assert!(acc.device);
    // the thief has L's folder: with L's invitation root it issues a short token for a key pair of
    // its own
    let grant = |b: u8| InviteGrant {
        holder: peer(b).0,
        groups: vec!["visitors".into()],
        node: None,
        valid_s: 3600,
    };
    let s = now() / 1000;
    let l_root = load_invite_root(&l.dir.0, Profile::Classic).unwrap();
    let stolen = issue_invite_token(&l_root, &grant(7), s).unwrap();
    // for it H, the honest device, gives a token of its own root (EL24)
    let c1 = as_peer(&h, 7, vec![stolen.clone()]).await;
    assert_eq!(invoke_name(&c1, "echo", vec![t("hi")]).await, Ok(t("hi")));
    let old = Value::Bytes(token_ref(&stolen.token));
    let got = invoke(&c1, METHOD_INVITE_RENEW, vec![old]).await.unwrap();
    let Value::Array(got) = got else { panic!() };
    let fresh = bundle_from_value(&got[1]).unwrap();
    close_rpc(&c1);
    let given: Vec<(u64, u64)> = load_invite_records(&h.dir.0)
        .iter()
        .filter(|r| is_device_renewal(r) && r.redeemed.iter().any(|d| d.peer == peer(7).0))
        .map(|r| (r.flags, r.uses))
        .collect();
    assert_eq!(given, [(INVITE_RENEWED, 0)], "the record says what it is");
    // a record as a node before 0.163 wrote it, without the flag: it counts the same
    let h_root = load_invite_root(&h.dir.0, Profile::Classic).unwrap();
    let older = issue_invite_token(&h_root, &grant(8), s).unwrap();
    let record = InviteRecord {
        code_hash: invite_code_hash(&[8; 16]).to_vec(),
        groups: vec!["visitors".into()],
        uses: 0,
        expires: s,
        valid_s: 3600,
        flags: 0,
        anywhere: true,
        created: s,
        label: None,
        net: None,
        redeemed: vec![InviteRedemption {
            peer: peer(8).0,
            time: s,
            until: s + 3600,
            tokens: vec![(older.token.clone(), older.seal.clone())],
        }],
    };
    save_invite_record(&h.dir.0, &record).unwrap();
    let c8 = as_peer(&h, 8, vec![older.clone()]).await;
    assert_eq!(invoke_name(&c8, "echo", vec![t("hi")]).await, Ok(t("hi")));
    close_rpc(&c8);

    // the owner reports L lost on H: new key, L and its root are excluded, and both tokens are
    // revoked
    let adm = admin(&h).await;
    let gone = vec![Value::Bytes(l.n.peer_id.0.clone())];
    let lost = invoke_name(&adm, "admin.invites.lost", gone).await.unwrap();
    assert_eq!(get(&lost, "renewed"), &Value::Bool(true));
    // the token of L, and the two given for a token of another device
    assert_eq!(get(&lost, "revoked"), &Value::Int(3));
    let ring = ring_of(&h);
    assert!(is_excluded(&ring, &l.n.peer_id.0) && is_excluded(&ring, &l_root.root_id));
    assert_eq!(ring_at(&ring, now()).accept.len(), 2);
    let left = load_invite_records(&h.dir.0);
    assert!(
        left.iter().all(|r| r.redeemed.is_empty()),
        "a record is left"
    );
    for (i, (b, token)) in [(7, stolen), (7, fresh), (8, older)]
        .into_iter()
        .enumerate()
    {
        let c = as_peer(&h, b, vec![token]).await;
        let no = text_of(invoke_name(&c, "echo", vec![t("x")]).await);
        assert!(refused(&no), "{i} still calls: {no}");
        assert_eq!(learns(&c).await, 1, "{i} gets the new key");
        close_rpc(&c);
    }
    close_rpc(&adm);
    [&h, &l].iter().for_each(|x| close_node(&x.n));
}

#[tokio::test]
async fn a_founder_whose_records_are_gone_does_not_become_the_guest_of_its_guest() {
    let (founder, guest) = (start("founder-f", 1).await, start("founder-g", 2).await);
    let plain = InviteCreate::default;
    accept_invite(&guest.n, &text(&founder, plain()), None)
        .await
        .unwrap();
    let load = |x: &Out| setup_of(&x.dir.0, Arc::new(now));
    let check = |what: &str| {
        let roles = [&founder, &guest].map(|x| key_role(&trust_of(load(x)), now()));
        assert_eq!(roles, [KeyRole::Leads, KeyRole::Follows], "{what}");
        let notes = [noted(&founder), noted(&guest)];
        assert_eq!(notes, [(false, true), (true, false)], "{what}");
    };
    check("at first");

    // the founder revokes that invitation (the same when its tokens run out): no record is left of it
    let adm = admin(&founder).await;
    let id = load_invite_records(&founder.dir.0)[0].id();
    let revoked = invoke_name(&adm, "admin.invites.revoke", vec![t(&id)]).await;
    assert_eq!(revoked, Ok(Value::Int(1)));
    assert!(load_invite_records(&founder.dir.0).is_empty());
    // the guest, still in the network, invites the founder; a node answers `$invite` on a connection
    // it accepted, so the founder dials
    for c in node_conns(&guest.n, &founder.n.peer_id) {
        close_rpc(&c);
    }
    for _ in 0..200 {
        if node_conns(&founder.n, &guest.n.peer_id).is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    accept_invite(&founder.n, &text(&guest, plain()), None)
        .await
        .unwrap();
    check("after the founder accepted an invitation of its guest");

    // and what the guest signs counts for nothing at the founder
    let f = trust_of(load(&founder));
    let g_root = load_invite_root(&guest.dir.0, Profile::Classic).unwrap();
    let change = RenewalChange {
        fast: true,
        out: vec![peer(5).0],
        ..Default::default()
    };
    let signer = RenewalSigner::Root(&g_root);
    let (e, key) = make_renewal(&ring_of(&guest), &signer, now(), &change, None).unwrap();
    let res = take_trusted(&f, Some(&guest.n.peer_id), &e, &[], &[key], now());
    assert_ne!(res, TakeResult::Ok, "the word of the guest");
    assert!(!is_excluded(&f.setup.keys.ring.lock().unwrap(), &peer(5).0));
    close_rpc(&adm);
    [&founder, &guest].iter().for_each(|x| close_node(&x.n));
}

#[tokio::test]
async fn whoever_is_excluded_does_not_come_back_through_an_invitation_it_knows() {
    let founder = start("excluded", 1).await;
    let adm = admin(&founder).await;
    let group = code(&founder, 5);
    // Mallory (3) and an honest peer (5) redeem the invitation of the group
    for b in [3, 5] {
        assert_eq!(redeem(&founder, b, &group).await, "ok");
    }
    // the founder excludes Mallory: her own key pair no longer gets through
    let out = Value::Map(vec![(t("out"), list(vec![Value::Bytes(peer(3).0)]))]);
    invoke_name(&adm, "admin.key.renew", vec![out])
        .await
        .unwrap();
    assert!(is_excluded(&ring_of(&founder), &peer(3).0));
    let (at, to) = (&founder.n.addresses[0], hs(3, &founder.n.peer_id));
    let r = connect_hello(at, &to, &Hello::default()).await;
    assert!(matches!(r.err(), Some(TransportError::Handshake)));
    // with a new key pair she tries the same invitation once more: it is closed, for everybody
    assert_eq!(uses(&founder, &group), 3);
    let again = as_peer(&founder, 4, vec![]).await;
    assert_eq!(redeem_as(&again, &group).await, NO);
    assert_eq!((uses(&founder, &group), learns(&again).await), (0, 1));
    close_rpc(&again);
    assert_eq!(redeem(&founder, 6, &group).await, NO, "somebody new");
    // who had redeemed it before keeps its token and gets it once more
    assert_eq!(redeem(&founder, 5, &group).await, "ok");

    // a revoked token: the invitation it came from is closed, the other tokens of it stay
    let two = code(&founder, 5);
    for b in [10, 11] {
        assert_eq!(redeem(&founder, b, &two).await, "ok");
    }
    let id = record_of(&founder, &two).unwrap().id();
    let one = vec![t(&id), Value::Bytes(peer(10).0)];
    let revoked = invoke_name(&adm, "admin.invites.revoke", one).await;
    assert_eq!((revoked, uses(&founder, &two)), (Ok(Value::Int(1)), 0));
    for (b, want) in [(10, NO), (12, NO), (11, "ok")] {
        assert_eq!(redeem(&founder, b, &two).await, want, "{b}");
    }
    close_rpc(&adm);
    close_node(&founder.n);
}

#[tokio::test]
async fn whoever_waits_to_be_excluded_stays_on_the_list_unless_it_is_invited_after_that() {
    let founder = start("waiting", 1).await;
    let adm = admin(&founder).await;
    // one for Mallory alone, one for the whole group
    let (own, open) = (code(&founder, 1), code(&founder, 20));
    let mallory = as_peer(&founder, 3, vec![]).await;
    assert_eq!(redeem_as(&mallory, &own).await, "ok");
    // the key was renewed a moment ago, so the exclusion of Mallory waits for the next key
    let renew = async |args: Vec<(Value, Value)>| {
        let r = invoke_name(&adm, "admin.key.renew", vec![Value::Map(args)]).await;
        get(&r.unwrap(), "from").clone()
    };
    renew(vec![]).await;
    let her = list(vec![Value::Bytes(peer(3).0)]);
    let later = vec![(t("later"), Value::Bool(true)), (t("out"), her)];
    assert_eq!(renew(later).await, Value::Null);
    let waiting = async || {
        let s = invoke_name(&adm, "admin.key.status", vec![]).await.unwrap();
        let Value::Array(w) = get(&s, "waiting") else {
            panic!()
        };
        w.len()
    };
    assert_eq!(waiting().await, 1);
    // she still knows the invitation of the group: it is not for her, and it is closed
    tokio::time::sleep(Duration::from_millis(1100)).await;
    assert_eq!(redeem_as(&mallory, &open).await, NO);
    assert_eq!(uses(&founder, &open), 0);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(waiting().await, 1, "still waiting");
    // the founder changes its mind and gives her a new invitation: she does not wait any more
    assert_eq!(redeem_as(&mallory, &code(&founder, 1)).await, "ok");
    for _ in 0..200 {
        if waiting().await == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(waiting().await, 0, "nobody waits");
    assert!(!is_excluded(&ring_of(&founder), &peer(3).0));
    close_rpc(&mallory);
    close_rpc(&adm);
    close_node(&founder.n);
}

#[tokio::test]
async fn revoking_by_hand_closes_an_invitation_that_is_still_open() {
    let founder = start("revoke", 1).await;
    let adm = admin(&founder).await;
    let two = code(&founder, 2);
    assert_eq!(redeem(&founder, 3, &two).await, "ok");
    let r = record_of(&founder, &two).unwrap();
    assert_eq!(r.uses, 1);
    let revoked = invoke_name(&adm, "admin.invites.revoke", vec![t(&r.id())]).await;
    assert_eq!(revoked, Ok(Value::Int(1)));
    // nothing is left of it: no use, no token
    assert!(record_of(&founder, &two).is_none());
    assert_eq!(redeem(&founder, 4, &two).await, NO);
    close_rpc(&adm);
    close_node(&founder.n);
}
