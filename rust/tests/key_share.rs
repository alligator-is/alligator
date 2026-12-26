//! The handover of a new network key between running nodes (SPEC 2.6, PLANUNG GS13): who gets it,
//! whose renewals count, and what an attacker does not get. Same cases in js/src/key-share.test.ts
//! and go/key_share_test.go.

mod key_nodes;

use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use alligator::issue::{Grant, Root, grant_code, issue_code, sign_revocation};
use alligator::run::{node_conns, node_dial};
use alligator::*;
use key_nodes::*;
use serde_json::{Value as J, json};

#[tokio::test]
async fn a_new_key_reaches_everybody_also_from_a_server_to_its_client() {
    let (s, c) = (folder(1, json!({})), folder(2, json!({})));
    let soon = json!({"limits": {"admissionS": 1, "datalogTimeMs": 1000}});
    let d = folder(3, soon);
    hold(&c, &grant(ROOT, 2, "echo", 1));
    hold(&d, &grant(ROOT, 3, "echo", 1));
    let (server, client, second) = (start(&s).await, start(&c).await, start(&d).await);
    dial(&second, &server).await;
    // the server has no token to show: here it may still be admitted, there its time is over
    tokio::time::sleep(Duration::from_millis(1300)).await;
    dial(&client, &server).await;
    put(&s, &by_root(&one(), "two", Default::default()));
    until("both have it", || has(&c) && has(&d)).await;
    for dir in [&c, &d] {
        assert_eq!(keys_of(dir), ["two", "one"]);
    }
    // and the next one, which excludes the second: it is cut off and hears nothing more
    put(&s, &by_root(&ring_of(&s), "three", out(peer(3).0)));
    until("the first has it", || keys_of(&c)[0] == "three").await;
    let gone = || node_conns(&server.0, &peer(3)).is_empty();
    until("the second is gone", gone).await;
    assert_eq!(keys_of(&d), ["two", "one"]);
    assert!(is_excluded(&ring_of(&c), &peer(3).0));
    assert!(try_dial(&second, &server).await.is_none());
}

#[tokio::test]
async fn a_device_that_was_away_for_80_days_after_the_switch_comes_back_with_its_old_key() {
    let (s, c) = (folder(1, json!({})), folder(2, json!({})));
    let at = real_now() - RENEWAL_SPREAD_MS - 80 * DAY;
    let by = root(ROOT);
    let ring = renewed(
        &one(),
        "two",
        &RenewalSigner::Root(&by),
        Default::default(),
        at,
    );
    put(&s, &ring);
    hold(&c, &grant(ROOT, 2, "echo", 1));
    let (server, client) = (start(&s).await, start(&c).await);
    dial(&client, &server).await;
    until("it has the new key", || has(&c)).await;
    assert_eq!(ring_at(&ring_of(&c), real_now()).active, "two");
}

#[tokio::test]
async fn whoever_shows_no_valid_token_gets_no_key() {
    let s = folder(1, json!({"mode": "open"}));
    let ahead = Arc::new(AtomicU64::new(0));
    let of = ahead.clone();
    let clock: Clock = Arc::new(move || real_now() + of.load(SeqCst));
    let server = start_with(&s, Some(clock)).await;
    // none, one that is revoked and one that runs out over an open connection; 5 revokes
    let dirs = [2, 3, 4, 5].map(|b| folder(b, json!({})));
    let revoked = grant(ROOT, 3, "echo", 1);
    hold(&dirs[1], &revoked);
    hold(&dirs[2], &grant(ROOT, 4, "echo", 1));
    hold(&dirs[3], &grant(ROOT, 5, "admin.revocations.put", 1));
    let (mut nodes, mut conns) = (vec![], vec![]);
    for d in &dirs {
        let n = start(d).await;
        conns.push(dial(&n, &server).await);
        nodes.push(n);
    }
    // both tokens count at first
    for i in [1, 2] {
        assert_eq!(ask(&conns[i], vec![], vec![]).await, Ok((None, 0)));
    }
    let first = &token_revocation_ids(&revoked.token).unwrap()[0];
    let entry = sign_revocation(&root(ROOT), 1, first, 0).unwrap();
    let admin = conns.pop().unwrap();
    let args = vec![Value::Bytes(entry)];
    let done = invoke_name(&admin, "admin.revocations.put", args).await;
    done.unwrap();
    close_rpc(&admin);
    ahead.store(2 * HOUR, SeqCst);
    let (by, at) = (root(ROOT), real_now() + 2 * HOUR);
    let signer = RenewalSigner::Root(&by);
    put(&s, &renewed(&one(), "two", &signer, Default::default(), at));
    quiet().await;
    for (i, c) in conns.iter().enumerate() {
        assert_eq!(ask(c, vec![], vec![]).await, Err(CODE_FORBIDDEN), "{i}");
        // an ID the server does not know makes it ask for that renewal: the refusal comes all the
        // same
        let unknown = vec![Value::Bytes(vec![0; 16])];
        assert_eq!(ask(c, unknown, vec![]).await, Err(CODE_FORBIDDEN), "{i}");
        assert!(!has(&dirs[i]), "{i}");
    }
}

#[tokio::test]
async fn a_token_only_for_one_port_forwarding_is_a_valid_one_too() {
    let s = folder(1, json!({"forward": {"ssh": "127.0.0.1:22"}}));
    let c = folder(2, json!({}));
    put(&s, &by_root(&one(), "two", Default::default()));
    let check = "check if method(\"node.forward.open\"), arg(0, \"ssh\");";
    hold(&c, &grant_with(ROOT, 2, "node.forward.open", 1, check));
    let (server, client) = (start(&s).await, start(&c).await);
    dial(&client, &server).await;
    until("it has the new key", || has(&c)).await;
}

#[tokio::test]
async fn a_renewal_without_the_right_to_it_is_refused_with_a_token_for_it_passed_on() {
    let s = folder(1, json!({}));
    let named = json!({"peers": {"server": peer_id_text(&peer(1))}});
    let (c, d) = (folder(2, named), folder(3, json!({})));
    hold(&c, &grant(ROOT, 2, "echo", 1));
    hold(&d, &grant(ROOT, 3, "echo", 1));
    let (server, client, third) = (start(&s).await, start(&c).await, start(&d).await);
    let conn = dial(&client, &server).await;
    dial(&third, &server).await;
    let (stranger, two) = (root(OTHER), id(2));
    let right = |r: u8, b: u8, hours: i64| grant(r, b, KEY_RENEW_RIGHT, hours);
    let tokens = [
        ("a token without the right", Some(grant(ROOT, 2, "echo", 1))),
        ("a peer without a token", None),
        ("the token of another peer", Some(right(ROOT, 4, 1))),
        ("a token of an unknown root", Some(right(OTHER, 2, 1))),
        ("an expired token", Some(right(ROOT, 2, -1))),
    ];
    let mut signers = vec![("an unknown root", RenewalSigner::Root(&stranger))];
    signers.extend(tokens.iter().map(|(what, token)| {
        let (identity, token) = (&two, token.as_ref());
        (*what, RenewalSigner::Identity { identity, token })
    }));
    for (what, signer) in &signers {
        let e = made(&one(), signer, real_now(), "evil");
        let r = ask(&conn, vec![id_value(&e)], vec![item(&e, &["evil"])]).await;
        assert_eq!(r, Ok((Some(1), 0)), "{what}");
        assert!(!has(&s), "{what}");
    }
    // the right one, but the token next to it is another one or missing: the signature covers it
    let token = right(ROOT, 2, 1);
    let signer = RenewalSigner::Identity {
        identity: &two,
        token: Some(&token),
    };
    let good = made(&one(), &signer, real_now(), "two");
    for token in [Some(right(ROOT, 2, 2)), None] {
        let e = RenewalEntry {
            token,
            ..good.clone()
        };
        let r = ask(&conn, vec![id_value(&e)], vec![item(&e, &["two"])]).await;
        assert_eq!(r, Err(CODE_BAD_REQUEST));
        assert!(!has(&s));
    }
    // the server is named in the settings of the client: it gets the key from there
    let change = RenewalChange::default();
    put(&c, &renewed(&one(), "two", &signer, change, real_now()));
    until("the third has it, from the server", || has(&d)).await;
    assert_eq!(keys_of(&d), ["two", "one"]);
}

#[tokio::test]
async fn a_client_hands_its_key_only_to_a_server_its_settings_name() {
    let (s, c) = (folder(1, json!({})), folder(2, json!({})));
    hold(&c, &grant(ROOT, 2, "echo", 1));
    put(&c, &by_root(&one(), "two", Default::default()));
    let (server, client) = (start(&s).await, start(&c).await);
    dial(&client, &server).await;
    quiet().await;
    assert!(!has(&s));
}

#[tokio::test]
async fn a_changed_renewal_a_wrong_key_another_network_and_a_flood_of_calls() {
    let (s, c) = (folder(1, json!({})), folder(2, json!({})));
    hold(&c, &grant(ROOT, 2, "echo", 1));
    let (server, client) = (start(&s).await, start(&c).await);
    let conn = dial(&client, &server).await;
    let by = root(ROOT);
    let signer = RenewalSigner::Root(&by);
    let e = made(&one(), &signer, real_now(), "two");
    let mut changed = e.clone();
    *changed.note.last_mut().unwrap() ^= 1;
    let ids = || vec![id_value(&e)];
    let bad = Err(CODE_BAD_REQUEST);
    let r = ask(&conn, ids(), vec![item(&changed, &["two"])]).await;
    assert_eq!(r, bad, "changed");
    assert_eq!(ask(&conn, ids(), vec![text("nothing")]).await, bad);
    let more = vec![item(&e, &[]), item(&e, &[])];
    let what = "more than the callee has asked for";
    assert_eq!(ask(&conn, ids(), more).await, bad, "{what}");
    let long = "x".repeat(257);
    let long = vec![item(&e, &[&long])];
    let what = "a key longer than node.json allows";
    assert_eq!(ask(&conn, ids(), long).await, bad, "{what}");
    let foreign = made(&create_key_ring("their key"), &signer, real_now(), "theirs");
    let future = made(&one(), &signer, real_now() + DAY, "two");
    for (what, e, keys) in [
        ("without its key", &e, &[][..]),
        ("a wrong key", &e, &["three"][..]),
        ("another network", &foreign, &["theirs"][..]),
        ("from the future", &future, &["two"][..]),
    ] {
        let r = ask(&conn, vec![id_value(e)], vec![item(e, keys)]).await;
        assert_eq!(r, Ok((Some(1), 0)), "{what}");
    }
    assert!(!has(&s));
    let short = vec![Value::Bytes(vec![0; 15])];
    assert_eq!(ask(&conn, short, vec![]).await, bad, "a wrong ID");
    for _ in 0..KEY_SYNC_PER_MINUTE {
        let _ = ask(&conn, vec![], vec![]).await;
    }
    assert_eq!(ask(&conn, vec![], vec![]).await, Err(CODE_TOO_MANY));
}

#[tokio::test]
async fn both_halves_of_a_split_network_have_renewed() {
    let names = |b: u8| json!({"peers": {"other": peer_id_text(&peer(b))}});
    let (a, b) = (folder(1, names(2)), folder(2, names(1)));
    hold(&b, &grant(ROOT, 2, "echo", 1));
    let by = root(ROOT);
    let signer = RenewalSigner::Root(&by);
    let now = real_now();
    put(
        &a,
        &renewed(&one(), "two", &signer, out(peer(8).0), now - 5000),
    );
    put(
        &b,
        &renewed(&one(), "three", &signer, out(peer(9).0), now - 3000),
    );
    let (server, client) = (start(&a).await, start(&b).await);
    dial(&client, &server).await;
    let both = || [&a, &b].iter().all(|d| ring_of(d).renewals.len() == 2);
    until("both have both", both).await;
    for dir in [&a, &b] {
        assert_eq!(keys_of(dir), ["three", "two", "one"]);
        let ring = ring_of(dir);
        assert!(is_excluded(&ring, &peer(8).0) && is_excluded(&ring, &peer(9).0));
    }
}

/// Does the node accept a renewal of `signer` that `from` brings?
fn takes_with(k: &KeyTrust, signer: &RenewalSigner, from: Option<u8>, c: RenewalChange) -> bool {
    let (e, _) = make_renewal(&one(), signer, real_now(), &c, Some("two".into())).unwrap();
    let r = verify_renewal(&e).unwrap();
    trusts_renewal(k, from.map(peer).as_ref(), &r, &e, &[]).is_some()
}

fn takes(k: &KeyTrust, signer: &RenewalSigner, from: u8) -> bool {
    takes_with(k, signer, Some(from), RenewalChange::default())
}

fn may<const N: usize>(k: &KeyTrust, peers: [u8; N]) -> [bool; N] {
    peers.map(|b| may_have_keys(k, &peer(b)))
}

#[test]
fn own_devices_and_a_lost_one() {
    let family = json!({"roots": [], "invite": {"groups": ["family"]}});
    let dir = folder(1, family);
    with_devices(&dir, &[(2, false), (3, true)]);
    let mut k = trust_of(&dir);
    let (me, two, three) = (id(1), id(2), id(3));
    let (two_root, three_root) = (device_root(2), device_root(3));
    let setup = k.setup.clone();
    let invite_root = setup.invite_root.as_ref().unwrap();
    let any = root(ROOT);
    let any = RenewalSigner::Root(&any);
    assert!(takes(&k, &itself(&me), 9), "itself");
    assert!(takes(&k, &RenewalSigner::Root(invite_root), 9));
    assert!(takes(&k, &itself(&two), 9), "a device, whoever brings it");
    assert!(takes(&k, &RenewalSigner::Root(&two_root), 9));
    assert!(takes(&k, &any, 2), "whatever a device has accepted");
    assert!(!takes(&k, &any, 9), "a stranger brings it");
    for from in [2, 3, 9] {
        assert!(!takes(&k, &itself(&three), from), "the lost one, {from}");
        let by = RenewalSigner::Root(&three_root);
        assert!(!takes(&k, &by, from), "its root, {from}");
    }
    assert_eq!(may(&k, [1, 2, 3, 9]), [false, true, false, false]);
    assert_eq!(key_role(&k, real_now()), KeyRole::Leads);
    // a list that cannot be read may name anybody as lost: until it can be, nobody gets the key
    k.named.insert(peer(2).0);
    assert!(may_have_keys(&k, &peer(2)));
    std::fs::write(dir.0.join("invites").join("devices"), "broken").unwrap();
    assert!(!may_have_keys(&k, &peer(2)));
    assert!(!takes(&k, &itself(&three), 3));
    let alone = folder(4, json!({"roots": []}));
    assert_eq!(key_role(&trust_of(&alone), real_now()), KeyRole::Alone);
}

#[test]
fn a_guest_follows_the_node_through_which_it_came() {
    let family = json!({"roots": [], "invite": {"groups": ["family"]}});
    let dir = folder(5, family);
    with_devices(&dir, &[(6, false)]);
    let path = dir.0.join("node.json");
    // like an accepted invitation of `from`, which has two devices and has lost the second
    let invited = |r: u8, from: u8, key: bool| {
        let token = grant(r, 5, "echo", 1);
        let setup = trust_of(&dir).setup;
        let mut n = setup.admin.lock().unwrap();
        let of = keep_foreign_token(&path, &mut n, &root(r).root_id, &token).unwrap();
        let f = HeldFrom {
            peer: peer(from),
            at: 1,
            devices: vec![peer(from + 1), peer(from + 2)],
            lost: vec![peer(from + 2)],
            key,
            guest: false,
            settled: false,
            inviter: None,
            back: None,
        };
        save_held_from(&path, &of, &f).unwrap();
    };
    invited(OTHER, 11, true);
    invited(ROOT, 21, false);
    let guest = KeyTodo {
        guest: true,
        ..Default::default()
    };
    save_key_todo(&dir.0, &guest).unwrap();
    let k = trust_of(&dir);
    let (eleven, thirteen, other) = (id(11), id(13), root(OTHER));
    let (eleven, thirteen) = (itself(&eleven), itself(&thirteen));
    let stranger = device_root(9);
    let stranger = RenewalSigner::Root(&stranger);
    assert!(takes(&k, &eleven, 11));
    assert!(takes(&k, &eleven, 9), "a stranger brings what it signed");
    assert!(takes(&k, &RenewalSigner::Root(&other), 9), "its root");
    assert!(takes(&k, &stranger, 12), "whatever its device accepted");
    assert!(!takes(&k, &thirteen, 11), "its lost device has signed");
    assert!(!takes(&k, &stranger, 13), "its lost device brings it");
    // the other one let it in too, but it does not decide about the network
    let (second, second_root) = (id(21), root(ROOT));
    for from in [21, 22, 9] {
        assert!(!takes(&k, &itself(&second), from), "{from}");
    }
    assert!(!takes(&k, &RenewalSigner::Root(&second_root), 21));
    // nobody else excludes this node or its devices
    let excludes = |b: u8| takes_with(&k, &eleven, Some(11), out(peer(b).0));
    assert_eq!([5, 6, 7].map(excludes), [false, false, true]);
    let may = may(&k, [11, 12, 13, 21, 6, 9]);
    assert_eq!(may, [true, true, false, true, true, false]);
    assert_eq!(key_role(&k, real_now()), KeyRole::Follows);
    let follows = [12, 21].map(|b| follows_inviter(&k.setup, &peer(b)).unwrap());
    assert_eq!(follows, [true, false]);
}

#[test]
fn the_inviting_node_is_excluded_its_other_devices_are_strangers_too_unless_it_is_only_lost() {
    let family = json!({"roots": [], "invite": {"groups": ["family"]}});
    let dir = folder(5, family);
    let path = dir.0.join("node.json");
    let invited = |r: u8, from: u8, key: bool| {
        let token = grant(r, 5, "echo", 1);
        let setup = trust_of(&dir).setup;
        let mut n = setup.admin.lock().unwrap();
        let of = keep_foreign_token(&path, &mut n, &root(r).root_id, &token).unwrap();
        let f = HeldFrom {
            peer: peer(from),
            at: 1,
            devices: vec![peer(from + 1)],
            lost: vec![],
            key,
            guest: false,
            settled: false,
            inviter: None,
            back: None,
        };
        save_held_from(&path, &of, &f).unwrap();
    };
    invited(OTHER, 11, true);
    invited(ROOT, 21, false);
    let guest = KeyTodo {
        guest: true,
        founder: false,
        peers: vec![],
    };
    save_key_todo(&dir.0, &guest).unwrap();
    let known = |k: &KeyTrust| {
        refresh_known_peers(&invite_shared(&k.setup));
        [11, 12, 21, 22].map(|b| {
            let known = k.setup.access.known.lock().unwrap().contains(&peer(b).0);
            (may_have_keys(k, &peer(b)), known)
        })
    };
    let hear = |k: &KeyTrust, signer: &RenewalSigner, b: u8| {
        let ring = k.setup.keys.ring.lock().unwrap().clone();
        let now = real_now();
        let (e, key) =
            make_renewal(&ring, signer, now, &out(peer(b).0), Some("two".into())).unwrap();
        let r = take_trusted(k, Some(&peer(11)), &e, &[], &[key], now);
        assert_eq!(r, TakeResult::Ok);
    };
    let (yes, no) = ((true, true), (false, false));
    let (eleven, twelve) = (id(11), id(12));
    let k = trust_of(&dir);
    assert_eq!(known(&k), [yes; 4]);
    hear(&k, &itself(&eleven), 21);
    let what = "nobody has named the second device, but who invited here is gone";
    assert_eq!(known(&k), [yes, yes, no, no], "{what}");
    // its own other device says so: then only this one is lost
    let k = trust_of(&dir);
    hear(&k, &itself(&twelve), 11);
    assert_eq!(known(&k), [no, yes, yes, yes]);
    assert!(takes(&k, &itself(&twelve), 12));
}

#[test]
fn with_a_root_of_the_network_only_it_and_its_tokens_count() {
    let strict = trust_of(&folder(6, json!({})));
    let network = root(ROOT);
    let by_network = RenewalSigner::Root(&network);
    let (six, eight) = (id(6), id(8));
    assert!(takes(&strict, &by_network, 9));
    assert!(!takes(&strict, &itself(&six), 9));
    assert_eq!(key_role(&strict, real_now()), KeyRole::Right);
    let token = grant(ROOT, 8, KEY_RENEW_RIGHT, 1);
    let signer = RenewalSigner::Identity {
        identity: &eight,
        token: Some(&token),
    };
    assert!(takes(&strict, &signer, 9));
    let scope = json!({"id": root_id_text(&network.root_id), "scope": {"prefixes": ["node."]}});
    let scoped = trust_of(&folder(7, json!({"roots": [scope]})));
    assert!(!takes(&scoped, &by_network, 9), "a root with a scope");
    assert!(!takes(&scoped, &signer, 9));
    let dir = folder(8, json!({}));
    hold(&dir, &token);
    let k = trust_of(&dir);
    assert_eq!(key_role(&k, real_now()), KeyRole::Leads);
    // not any more when the token has run out
    assert_eq!(key_role(&k, real_now() + 2 * HOUR), KeyRole::Right);
    // whoever is excluded signs nothing any more, whatever time the renewal names
    let ring = by_root(&one(), "two", out(peer(8).0));
    *strict.setup.keys.ring.lock().unwrap() = ring;
    let back = RenewalChange {
        back: vec![peer(8).0],
        ..Default::default()
    };
    let at = real_now() - 5000;
    let (e, key) = make_renewal(&one(), &signer, at, &back, Some("evil".into())).unwrap();
    let r = take_trusted(&strict, None, &e, &[], &[key], real_now());
    assert_eq!(r, TakeResult::Signer);
    assert!(!takes(&strict, &signer, 9));
}

fn handshake<'a>(
    seed: &'a [u8; 32],
    app_key: &'a str,
    remote: Option<&'a PeerId>,
) -> HandshakeConfig<'a> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key,
        net: None,
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
    }
}

/// A connection of the caller `b` without a node, with one key.
async fn call(b: u8, app_key: &str, tokens: Vec<TokenBundle>, to: &Node) -> RpcConn {
    let seed = [b; 32];
    let hs = handshake(&seed, app_key, Some(&to.0.peer_id));
    let hello = Hello {
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let sc = connect_hello(to.0.addresses[0].as_str(), &hs, &hello);
    let cfg = RpcConfig {
        tokens,
        ..RpcConfig::default()
    };
    serve_rpc(sc.await.unwrap(), None, cfg)
}

#[tokio::test]
async fn a_caller_without_a_node_learns_the_new_key_and_only_with_a_valid_token() {
    let s = folder(
        1,
        json!({"limits": {"admissionS": 1, "datalogTimeMs": 1000}}),
    );
    let at = real_now() - RENEWAL_SPREAD_MS - DAY;
    let by = root(ROOT);
    let signer = RenewalSigner::Root(&by);
    put(&s, &renewed(&one(), "two", &signer, out(peer(5).0), at));
    let server = start(&s).await;
    let token = grant(ROOT, 2, "echo", 1);
    let mut ring = one();
    let c = call(2, "one", vec![token.clone()], &server).await;
    assert_eq!(learn_keys(&c, &mut ring, real_now()).await, Ok(true));
    assert_eq!(ring_at(&ring, real_now()).active, "two");
    let c = call(2, "two", vec![token], &server).await;
    let again = learn_keys(&c, &mut ring, real_now()).await;
    assert_eq!(again, Ok(false), "nothing new");
    // what only the caller knows stays with it
    let mut more = by_root(&ring, "three", Default::default());
    assert_eq!(learn_keys(&c, &mut more, real_now()).await, Ok(false));
    assert_eq!(keys_of(&s), ["two", "one"]);
    // no valid token: nothing, and the ring stays as it is
    // (admitted is whoever shows a token the network has signed, even an old one; the others hear
    // nothing at all)
    for (b, tokens, code) in [
        (3, vec![], CODE_CONNECTION_LOST),
        (6, vec![grant(ROOT, 6, "echo", -1)], CODE_FORBIDDEN),
        (7, vec![grant(OTHER, 7, "echo", 1)], CODE_CONNECTION_LOST),
    ] {
        let mut without = one();
        let c = call(b, "one", tokens, &server).await;
        let e = learn_keys(&c, &mut without, real_now()).await.unwrap_err();
        assert_eq!(e.code, code, "caller {b}");
        assert!(without.renewals.is_empty());
    }
    // a node that has never renewed is not even asked
    let p = folder(4, json!({}));
    let plain = start(&p).await;
    let c = call(3, "one", vec![], &plain).await;
    assert_eq!(learn_keys(&c, &mut one(), real_now()).await, Ok(false));
}

#[tokio::test]
async fn a_renewal_refused_because_of_a_wrong_clock_is_asked_for_again_over_the_same_connection() {
    let (s, c) = (folder(1, json!({})), folder(2, json!({})));
    hold(&c, &grant(ROOT, 2, "echo", 1));
    let ahead = 6 * 60_000;
    let by = root(ROOT);
    let signer = RenewalSigner::Root(&by);
    let at = real_now() + ahead;
    put(&s, &renewed(&one(), "two", &signer, Default::default(), at));
    let (server, client) = (start(&s).await, start(&c).await);
    let conn = dial(&client, &server).await;
    let shift = Arc::new(AtomicU64::new(0));
    let of = shift.clone();
    let clock: Clock = Arc::new(move || real_now() + of.load(SeqCst));
    let trust = Arc::new(trust_at(&c, clock));
    let news = Arc::new(AtomicUsize::new(0));
    let of = news.clone();
    let changed = Box::new(move || {
        of.fetch_add(1, SeqCst);
    });
    let share = create_key_share(trust.clone(), Box::new(Vec::new), changed);
    let ring = || trust.setup.keys.ring.lock().unwrap().clone();
    let begun = monotonic_now();
    sync_keys(&share, &conn).await;
    assert!(ring().renewals.is_empty());
    // from now on it would be accepted, but it is not asked for at once
    shift.store(ahead, SeqCst);
    key_sweep(&share, begun + KEY_AGAIN_MS - 1);
    quiet().await;
    assert_eq!(news.load(SeqCst), 0);
    key_sweep(&share, monotonic_now() + KEY_AGAIN_MS);
    until("asked again", || news.load(SeqCst) == 1).await;
    assert_eq!(ring_at(&ring(), real_now()).accept, ["two", "one"]);
}

/// Somebody who says these features in its HELLO; counts how often it is asked to compare, and
/// keeps what the last caller said.
async fn listener(features: u64) -> (Vec<u8>, Arc<AtomicUsize>, Arc<AtomicU64>) {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let asked = Arc::new(AtomicUsize::new(0));
    let count = asked.clone();
    let sync = stream_handler(KIND_DUPLEX, move |_, _, _| {
        count.fetch_add(1, SeqCst);
        async { Ok(Value::Null) }
    });
    let service = create_service(vec![ServiceMethod {
        name: KEY_SYNC.into(),
        id: KEY_SYNC_ID,
        handler: sync,
        describe: None,
    }]);
    let service = service.unwrap();
    static OPEN: Mutex<Vec<RpcConn>> = Mutex::new(vec![]);
    let said = Arc::new(AtomicU64::new(0));
    let says = said.clone();
    tokio::spawn(async move {
        while let Ok((s, _)) = l.accept().await {
            let hs = handshake(&[2; 32], "one", None);
            let hello = Hello {
                features,
                manifest_hash: service.manifest_hash.clone(),
                ..Hello::default()
            };
            let o = AcceptOptions::default();
            let sc = accept_hello(s, &hs, &o, &hello, |_| Ok(())).await.unwrap();
            let c = serve_rpc(sc, Some(service.clone()), RpcConfig::default());
            says.store(c.remote_hello.as_ref().unwrap().features, SeqCst);
            OPEN.lock().unwrap().push(c);
        }
    });
    let at = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}"));
    (at.unwrap(), asked, said)
}

#[tokio::test]
async fn in_a_network_that_has_never_renewed_its_key_nothing_is_sent() {
    let ring = by_root(&one(), "two", Default::default());
    let both = FEATURE_KEY_SYNC | FEATURE_RENEWED;
    let sync = |features: u64| features & both;
    // was the peer asked that says these features, by a node with or without a renewal?
    let met = async |own: Option<&KeyRing>, says: u64| {
        let dir = folder(1, json!({}));
        own.iter().for_each(|r| put(&dir, r));
        let n = start(&dir).await;
        let (at, asked, said) = listener(says).await;
        node_dial(&n.0, &peer(2), &[at]).await.unwrap();
        quiet().await;
        let own = if own.is_some() {
            both
        } else {
            FEATURE_KEY_SYNC
        };
        assert_eq!(sync(said.load(SeqCst)), own, "what it says when dialing");
        let c = call(3, "one", vec![], &n).await;
        let answer = c.remote_hello.as_ref().unwrap().features;
        assert_eq!(sync(answer), own, "and when it is dialed");
        asked.load(SeqCst) > 0
    };
    assert!(!met(None, 0).await);
    assert!(!met(None, FEATURE_KEY_SYNC).await);
    assert!(met(None, both).await);
    assert!(!met(Some(&ring), 0).await, "an older node is not asked");
    assert!(met(Some(&ring), FEATURE_KEY_SYNC).await);
}

/// Whoever was dialed leaves the asking to the other side, unless its first renewal has come since
/// its HELLO: the other side does not know that there is one.
#[tokio::test]
async fn a_dialed_node_asks_only_if_its_hello_did_not_name_its_renewal() {
    let ring = by_root(&one(), "two", Default::default());
    // was the peer asked that dials a node, with a renewal before the HELLO, after it or never?
    let met = async |before: bool, after: bool, says: u64| {
        let dir = folder(1, json!({}));
        if before {
            put(&dir, &ring);
        }
        let n = start(&dir).await;
        let asked = Arc::new(AtomicUsize::new(0));
        let count = asked.clone();
        let sync = stream_handler(KIND_DUPLEX, move |_, _, _| {
            count.fetch_add(1, SeqCst);
            async { Ok(Value::Null) }
        });
        let service = create_service(vec![ServiceMethod {
            name: KEY_SYNC.into(),
            id: KEY_SYNC_ID,
            handler: sync,
            describe: None,
        }]);
        let service = service.unwrap();
        let server = peer(1);
        let port = n.0.addresses[0].rsplit(':').next().unwrap();
        let hello = Hello {
            features: says,
            manifest_hash: service.manifest_hash.clone(),
            ..Hello::default()
        };
        let to = format!("127.0.0.1:{port}");
        let hs = handshake(&[2; 32], "one", Some(&server));
        let mut sc = connect_hello(to, &hs, &hello).await.unwrap();
        if after {
            put(&dir, &ring);
            // it is known once a new connection hears of it
            let dials = async || {
                let c = call(3, "one", vec![], &n).await;
                let known = c.remote_hello.as_ref().unwrap().features & FEATURE_RENEWED != 0;
                close_rpc(&c);
                known
            };
            while !dials().await {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
        let pad = encode_frames(&[Frame::Pad(vec![])]).unwrap();
        send(&mut sc, &pad).await.unwrap();
        let _c = serve_rpc(sc, Some(service), RpcConfig::default());
        until("the connection counts", || {
            node_conns(&n.0, &peer(2)).len() == 1
        })
        .await;
        quiet().await;
        asked.load(SeqCst) > 0
    };
    let both = FEATURE_KEY_SYNC | FEATURE_RENEWED;
    assert!(!met(false, false, FEATURE_KEY_SYNC).await);
    assert!(!met(false, false, both).await, "the other side asks");
    assert!(!met(true, false, FEATURE_KEY_SYNC).await);
    assert!(met(false, true, FEATURE_KEY_SYNC).await);
}

fn family() -> J {
    json!({"roots": [], "invite": {"groups": ["family"]}})
}

fn mark(b: u8) -> [u8; 16] {
    renewal_mark(&peer(b).0)
}

/// A guest of the node `from` with the invitation root `r`; `devices`: those of `from`.
fn guest_of(b: u8, from: u8, r: &Root, devices: &[u8]) -> (KeyTrust, Dir) {
    let dir = folder(b, family());
    let g = Grant {
        holder: peer(b).0,
        rights: vec!["echo".into()],
        ..Default::default()
    };
    let token = issue_code(r, &grant_code(&g).unwrap()).unwrap();
    let path = dir.0.join("node.json");
    let setup = trust_of(&dir).setup;
    let mut n = setup.admin.lock().unwrap();
    let of = keep_foreign_token(&path, &mut n, &r.root_id, &token).unwrap();
    let f = HeldFrom {
        peer: peer(from),
        at: 1,
        devices: devices.iter().map(|d| peer(*d)).collect(),
        lost: vec![],
        key: true,
        guest: false,
        settled: false,
        inviter: None,
        back: None,
    };
    save_held_from(&path, &of, &f).unwrap();
    let guest = KeyTodo {
        guest: true,
        ..Default::default()
    };
    save_key_todo(&dir.0, &guest).unwrap();
    (trust_of(&dir), dir)
}

#[test]
fn a_thief_readmits_itself_in_advance_all_of_it_goes_with_the_exclusion() {
    // 1 owns the devices 2 and 3, 3 is stolen; 5 is a guest of 1, and 7 one of 5; nobody knows 9
    let dir = folder(1, family());
    with_devices(&dir, &[(2, false), (3, false)]);
    let owner = trust_of(&dir);
    let mine = owner.setup.invite_root.as_ref().unwrap();
    let (three, nine, stolen) = (id(3), id(9), device_root(3));
    let of_thief = || vec![peer(3).0, stolen.root_id.clone()];
    let ring_of = |k: &KeyTrust| k.setup.keys.ring.lock().unwrap().clone();
    let now = real_now();
    // hands a renewal over as `node.key.sync` does
    let give = |to: &KeyTrust, from: u8, e: &RenewalEntry, by: &[[u8; 16]], key: &str| {
        take_trusted(to, Some(&peer(from)), e, by, &[key.into()], now)
    };
    let loss = RenewalChange {
        fast: true,
        out: of_thief(),
        ..Default::default()
    };
    let by_owner = RenewalSigner::Root(mine);
    let (loss, _) = make_renewal(&one(), &by_owner, now, &loss, Some("after".into())).unwrap();
    for (signer, name, path) in [
        (itself(&three), "its own key", vec![mark(5)]),
        (
            RenewalSigner::Root(&stolen),
            "its invitation root",
            vec![mark(5), mark(3)],
        ),
        (itself(&nine), "somebody unknown", vec![mark(5), mark(3)]),
    ] {
        let back = RenewalChange {
            fast: true,
            back: of_thief(),
            ..Default::default()
        };
        let at = now + 4 * 60_000;
        let (early, _) = make_renewal(&one(), &signer, at, &back, Some("evil".into())).unwrap();
        let tablet_dir = folder(2, family());
        let first = OwnDevice {
            root_id: mine.root_id.clone(),
            ..device(1, false)
        };
        put_devices(&tablet_dir, [first, device(3, false)].into_iter());
        let tablet = trust_of(&tablet_dir);
        let (guest, _guest_dir) = guest_of(5, 1, mine, &[2, 3]);
        let (far, _far_dir) = guest_of(7, 5, &root(OTHER), &[]);
        for x in [&tablet, &guest] {
            let r = give(x, 3, &early, &[], "evil");
            assert_eq!(r, TakeResult::Ok, "{name}: until then it is an own device");
        }
        let passed = offered_renewals(&guest).remove(0);
        let r = give(&far, 5, &passed.entry, &passed.by, "evil");
        assert_eq!(r, TakeResult::Ok, "{name}");
        assert_eq!(ring_of(&far).renewals[0].by, path, "{name}: on whose word");
        for (x, from) in [(&tablet, 1), (&guest, 1), (&far, 5)] {
            let r = give(x, from, &loss, &[], "after");
            assert_eq!(r, TakeResult::Ok, "{name}");
            let ring = ring_of(x);
            assert_eq!(ring.renewals.len(), 1, "{name}");
            assert!(of_thief().iter().all(|id| is_excluded(&ring, id)), "{name}");
            let accept = ring_at(&ring, now + DAY).accept;
            assert_eq!(accept, ["after", "one"], "{name}: its key opens nothing");
            // the other way round: it comes too late, from it and from one that has not heard of
            // it yet
            let r = give(x, 3, &early, &[], "evil");
            assert_eq!(r, TakeResult::Signer, "{name}");
            let r = give(x, from, &passed.entry, &passed.by, "evil");
            assert_eq!(r, TakeResult::Signer, "{name}");
        }
    }
}

#[tokio::test]
async fn on_whose_word_a_renewal_counts_travels_with_it_but_not_without_end() {
    let (a, b) = (folder(1, family()), folder(2, family()));
    with_devices(&a, &[(2, false), (3, false)]);
    with_devices(&b, &[(1, false)]);
    let other = root(OTHER);
    let signer = RenewalSigner::Root(&other);
    let (mut r, now) = (one(), real_now());
    let e = made(&r, &signer, now, "two");
    let on = RenewalTrust {
        by: vec![mark(3)],
        firm: vec![],
    };
    let got = take_renewal(&mut r, &e, &["two".into()], now, |_, _| Some(on));
    assert_eq!(got, TakeResult::Ok);
    put(&a, &r);
    let (na, nb) = (start(&a).await, start(&b).await);
    let conn = dial(&nb, &na).await;
    until("handed over", || has(&b)).await;
    let got: Vec<_> = ring_of(&b).renewals.into_iter().map(|x| x.by).collect();
    assert_eq!(got, [[mark(1), mark(3)]]);
    let k = trust_of(&b);
    let x = &r.renewals[0];
    let path = |n: usize| {
        let path = vec![mark(8); n];
        trusts_renewal(&k, Some(&peer(1)), &x.renewal, &x.entry, &path).is_some()
    };
    assert!(path(MAX_RENEWAL_PATH - 1) && !path(MAX_RENEWAL_PATH));
    let more = renewal_entry_value(&made(&r, &signer, now, "three"));
    let eight = || Value::Bytes(mark(8).to_vec());
    let paths = [
        vec![],
        vec![Value::Null],
        vec![list(vec![Value::Bytes(mark(8)[1..].to_vec())])],
        vec![list(vec![eight(); MAX_RENEWAL_PATH + 1])],
    ];
    for path in paths {
        let item = [vec![more.clone(), list(vec![text("three")])], path].concat();
        let unknown = vec![Value::Bytes(vec![0; 16])];
        let r = ask(&conn, unknown, vec![list(item)]).await;
        assert_eq!(r, Err(CODE_BAD_REQUEST));
    }
}

#[test]
fn what_others_would_refuse_is_not_offered_if_the_rest_says_the_same() {
    let dir = folder(1, json!({}));
    let ahead = Arc::new(AtomicU64::new(0));
    let (of, now) = (ahead.clone(), real_now());
    let k = trust_at(&dir, Arc::new(move || now + of.load(SeqCst)));
    let (eight, by) = (id(8), root(ROOT));
    let token = grant(ROOT, 8, KEY_RENEW_RIGHT, 1);
    let signer = RenewalSigner::Identity {
        identity: &eight,
        token: Some(&token),
    };
    let first = renewed(&one(), "two", &signer, Default::default(), now);
    let by_root = RenewalSigner::Root(&by);
    let both = renewed(&first, "three", &by_root, Default::default(), now);
    let set = |r: &KeyRing| *k.setup.keys.ring.lock().unwrap() = r.clone();
    set(&both);
    assert_eq!(offered_renewals(&k).len(), 2, "both signers count");
    ahead.store(2 * HOUR, SeqCst);
    let left = offered_renewals(&k);
    assert_eq!(left.len(), 1, "the token has run out");
    assert_eq!(left[0].renewal.signer, by.root_id);
    set(&first);
    let what = "nobody else says it: perhaps it is only this clock";
    assert_eq!(offered_renewals(&k).len(), 1, "{what}");
}

#[test]
fn nothing_counts_on_the_word_of_a_lost_device_also_not_through_another_one() {
    let dir = folder(1, family());
    with_devices(&dir, &[(2, false), (3, true)]);
    let k = trust_of(&dir);
    let other = root(OTHER);
    let e = made(&one(), &RenewalSigner::Root(&other), real_now(), "two");
    let r = verify_renewal(&e).unwrap();
    let counts = |from: u8, path: &[[u8; 16]]| trusts_renewal(&k, Some(&peer(from)), &r, &e, path);
    assert_eq!(counts(2, &[mark(8)]).unwrap().by, [mark(2), mark(8)]);
    // not excluded yet, only reported lost
    assert!(!is_excluded(&one(), &peer(3).0));
    assert!(counts(2, &[mark(8), mark(3)]).is_none());
    assert!(counts(3, &[]).is_none());
}
