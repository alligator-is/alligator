//! A node renews the key of its network itself (SPEC 2.6, PLANUNG GS2, GS5): on request, for a lost
//! device, for those who wait to be excluded, and after two have renewed at the same time. Same
//! cases in js/src/key-renew.test.ts and go/key_renew_test.go.

mod key_bench;

use std::sync::Arc;
use std::sync::atomic::Ordering::SeqCst;

use alligator::issue::{Grant, issue_token};
use alligator::run::{RunOptions, RunningNode, accept_device, accept_invite, close_node, run_node};
use alligator::*;
use key_bench::*;
use serde_json::json;

#[test]
fn renew_on_request() {
    let x = bench(1, &[]);
    let nothing = |names: &[&str]| {
        for s in names {
            assert_eq!(x.status(s), Value::Null, "{s}");
        }
    };
    assert_eq!(x.status("role"), Value::Text("leads".into()));
    assert_eq!(x.status("since"), n(0));
    nothing(&["next", "old", "renews"]);
    for s in ["out", "waiting"] {
        assert_eq!(x.status(s), list(vec![]), "{s}");
    }
    assert_eq!(x.renew(out(&[9])), Some(T0 + RENEWAL_SPREAD_MS));
    assert_eq!(x.told(), 1);
    assert!(x.out(9), "excluded at once, not only with the switch");
    assert_eq!(x.active(), "one");
    assert_eq!(x.status("since"), n(0));
    assert_eq!(x.status("next"), n(T0 + RENEWAL_SPREAD_MS));
    assert_eq!(x.status("out"), list(vec![since(9, T0)]));
    assert_eq!(x.status("waiting"), list(vec![]));
    nothing(&["old", "renews"]);
    x.wait(RENEWAL_SPREAD_MS);
    assert_ne!(x.active(), "one");
    let old = n(x.now() + RENEWAL_GRACE_MS);
    assert_eq!(x.status("old"), old, "so long the old key still opens");
    let back = KeyRenewRequest {
        fast: true,
        back: vec![peer(9)],
        ..Default::default()
    };
    assert_eq!(x.renew(back), Some(x.now() + RENEWAL_FAST_MS));
    assert!(!x.out(9));
    assert_eq!(x.status("out"), list(vec![]));
    assert_eq!(x.todo(), []);
    x.wait(RENEWAL_FAST_MS + RENEWAL_GRACE_MS);
    assert_eq!(x.status("old"), Value::Null);
    let status = format!("{:?}", key_status(&x.k));
    assert!(!status.contains(&x.active()), "it never names a key");
}

#[test]
fn later_exclusions_are_collected() {
    let x = bench(1, &[]);
    assert!(x.renew(later(out(&[7]))).is_some(), "the first one at once");
    x.wait(DAY);
    assert_eq!(x.renew(later(out(&[8]))), None);
    assert_eq!(x.renew(later(out(&[9]))), None);
    assert!(!x.out(8));
    assert_eq!(x.todo(), [DONE, WAIT, WAIT]);
    assert_eq!(x.status("renews"), n(T0 + KEY_RENEW_EVERY_MS));
    let back = KeyRenewRequest {
        back: vec![peer(9)],
        ..Default::default()
    };
    // whoever only waits is simply taken out
    assert_eq!(x.renew(later(back)), None);
    assert_eq!(x.todo(), [DONE, WAIT]);
    let due = T0 + KEY_RENEW_EVERY_MS + KEY_RENEW_SPREAD_MS / 2;
    x.at.store(due - 1, SeqCst);
    x.duty();
    assert!(!x.out(8));
    x.wait(1);
    x.duty();
    assert_eq!((x.out(8), x.out(9)), (true, false));
    assert_eq!(x.todo(), [DONE, DONE]);
    let told = x.told();
    x.wait(30 * DAY);
    x.duty();
    assert_eq!(x.told(), told, "without a reason there is no new key");
    // a request without `later` does not wait
    x.renew(later(out(&[6])));
    assert!(x.renew(out(&[5])).is_some());
    assert!(x.out(5) && x.out(6));
}

#[test]
fn many_renewals_in_a_row() {
    let x = bench(1, &[2]);
    for _ in 0..MAX_RENEWAL_KEYS - 1 {
        x.renew(Default::default());
        x.wait(60_000);
    }
    let fast = KeyRenewRequest {
        fast: true,
        ..Default::default()
    };
    let back = KeyRenewRequest {
        back: vec![peer(9)],
        ..Default::default()
    };
    for c in [Default::default(), fast, back] {
        let e = request_renewal(&x.k, &c).unwrap_err();
        assert_eq!(e.code, CODE_TOO_MANY);
    }
    assert_eq!(x.renew(later(out(&[9]))), None);
    assert_eq!(x.todo(), [WAIT]);
    assert_eq!(x.active(), "one");
    // whoever is to be excluded now does not wait: the thief itself may have used up the room
    let z = bench(1, &[]);
    let thief = device_root(2);
    for _ in 0..MAX_RENEWAL_KEYS {
        z.knows(&RenewalSigner::Root(&thief), Default::default());
        z.wait(60_000);
    }
    let e = request_renewal(&z.k, &Default::default()).unwrap_err();
    assert_eq!(e.code, CODE_TOO_MANY);
    let now = KeyRenewRequest {
        fast: true,
        ..out(&[2])
    };
    assert_eq!(z.renew(now), Some(z.now() + RENEWAL_FAST_MS));
    assert!(z.out(2));
    let names = |x: &Bench| x.ring().renewals[0].renewal.keys.len();
    assert_eq!(names(&x), MAX_RENEWAL_KEYS, "it still names the key in use");
    let y = bench(1, &[2]);
    *y.setup().keys.ring.lock().unwrap() = x.ring();
    put_devices(&x.dir.0, vec![device(2, true)]);
    assert!(x.lost(2, true), "a loss waits for nothing");
    assert!(x.out(2));
    assert_eq!(x.todo(), [DONE, DONE]);
    assert_eq!(names(&x), MAX_RENEWAL_KEYS);
    // who hears only of this renewal goes on with the key in use, too, and switches after an hour
    let (all, mut only) = (x.ring(), create_key_ring("one"));
    let newest = &all.renewals[0];
    let key = ring_key(&all, &newest.renewal.keys[0].id).unwrap().into();
    let took = take_renewal(&mut only, &newest.entry, &[key], x.now(), |_, _| {
        Some(Default::default())
    });
    assert_eq!(took, TakeResult::Ok);
    assert_eq!(ring_at(&only, x.now()).active, "one");
    let soon = x.now() + RENEWAL_FAST_MS;
    assert_eq!(ring_at(&only, soon).active, ring_at(&all, soon).active);
    // the other own device, too, if the first one could not
    put_devices(&y.dir.0, vec![device(2, true)]);
    y.at.store(x.now(), SeqCst);
    assert!(!y.lost(2, false));
    y.wait(KEY_RENEW_LOST_MS);
    y.duty();
    assert!(y.out(2));
    assert_eq!(y.todo(), [DONE]);
}

#[test]
fn whoever_was_excluded_by_somebody_else_or_invited_again_does_not_wait() {
    let x = bench(1, &[2]);
    x.renew(Default::default());
    x.wait(DAY);
    x.renew(later(out(&[8, 9])));
    let by = device_root(2);
    let change = RenewalChange {
        out: vec![peer(8).0],
        ..Default::default()
    };
    let signer = RenewalSigner::Root(&by);
    let (e, key) = make_renewal(&x.ring(), &signer, x.now(), &change, None).unwrap();
    assert_eq!(x.take(None, &e, &key), TakeResult::Ok);
    let s = x.now() / 1000;
    let record = |b: u8, created: u64| {
        let again = InviteRecord {
            code_hash: invite_code_hash(&[b; 16]).to_vec(),
            groups: vec!["family".into()],
            uses: 0,
            expires: s + 60,
            valid_s: 60,
            flags: 0,
            anywhere: false,
            created,
            label: None,
            net: None,
            redeemed: vec![InviteRedemption {
                peer: peer(9).0,
                time: s + 1,
                until: s + 60,
                tokens: vec![],
                groups: None,
            }],
            via: vec![],
        };
        save_invite_record(&x.dir.0, &again).unwrap();
    };
    let entry = |b: u8, state| KeyTodoPeer {
        peer: peer(b),
        since: x.now(),
        state,
    };
    let left = || load_key_todo(&x.dir.0).unwrap().peers;
    // an invitation that was there before does not count: the peer may have known it all along
    record(1, s);
    x.duty();
    assert_eq!(left(), [entry(8, DONE), entry(9, WAIT)]);
    record(2, s + 1);
    x.duty();
    assert_eq!(left(), [entry(8, DONE)]);
    x.wait(RENEWAL_MARK_KEEP_MS);
    x.duty();
    assert_eq!(x.todo(), [], "its peer ID is not kept longer");
}

#[test]
fn a_lost_device_is_excluded_where_it_was_reported_and_the_other_device_only_helps_out() {
    let (a, b) = (bench(1, &[2, 3]), bench(2, &[1, 3]));
    put_devices(&a.dir.0, vec![device(2, false), device(3, true)]);
    put_devices(&b.dir.0, vec![device(1, false), device(3, true)]);
    assert!(!b.lost(3, false), "the other one waits");
    b.duty();
    assert_eq!((b.out(3), b.told()), (false, 0));
    assert!(a.lost(3, true));
    // peer ID and invitation root
    assert!(a.out(3) && is_excluded(&a.ring(), &device_root(3).root_id));
    assert_eq!(a.newest().from, T0 + RENEWAL_FAST_MS);
    assert_eq!(a.status("out"), list(vec![since(3, T0)]), "shown as one");
    // a key in 7 days was already on its way: the one after the loss overtakes it
    let x = bench(1, &[2, 3]);
    x.renew(Default::default());
    x.wait(DAY);
    x.lost(3, true);
    assert_eq!(x.status("next"), n(x.now() + RENEWAL_FAST_MS));
    // it has heard of it: nothing left to do
    assert_eq!(tell(&a, &b), [TakeResult::Ok]);
    b.wait(KEY_RENEW_LOST_MS);
    b.duty();
    assert_eq!((b.told(), b.renewals()), (0, 1));
    assert_eq!(b.todo(), [DONE]);

    // if the other one could not do it, e.g. because it was switched off right after, this one does
    let c = bench(2, &[1, 3]);
    put_devices(&c.dir.0, vec![device(1, false), device(3, true)]);
    c.lost(3, false);
    c.wait(KEY_RENEW_LOST_MS / 2);
    c.duty();
    assert_eq!((c.told(), c.out(3)), (1, true));
    assert_eq!(c.newest().from, c.now() + RENEWAL_FAST_MS);
    // both together are fine as well
    assert!(!tell(&c, &a).contains(&TakeResult::Signer));
    let later = a.now() + DAY;
    let active = |x: &Bench| ring_at(&x.ring(), later).active;
    assert_eq!(active(&a), active(&c));
}

#[test]
fn a_thief_with_a_device_has_excluded_the_others_and_the_report_brings_them_back() {
    let x = bench(1, &[2, 3]);
    let thief = device_root(3);
    let signer = RenewalSigner::Root(&thief);
    let change = RenewalChange {
        fast: true,
        out: vec![peer(1).0, peer(2).0, device_root(2).root_id],
        back: vec![],
        ..Default::default()
    };
    let (e, key) = make_renewal(&x.ring(), &signer, x.now(), &change, None).unwrap();
    // until then it is an own device
    assert_eq!(x.take(Some(3), &e, &key), TakeResult::Ok);
    put_devices(&x.dir.0, vec![device(2, false), device(3, true)]);
    assert!(x.lost(3, true));
    assert_eq!([1, 2, 3].map(|b| x.out(b)), [false, false, true]);
    assert!(!is_excluded(&x.ring(), &device_root(2).root_id));
    let keys = ring_keys(&x.ring());
    assert_ne!(keys[0].id, keys[1].id);
    // and it cannot do it again: nothing it signs counts any more
    let back = RenewalChange {
        back: vec![peer(3).0],
        ..Default::default()
    };
    let (e, key) = make_renewal(&x.ring(), &signer, x.now(), &back, None).unwrap();
    assert_eq!(x.take(Some(2), &e, &key), TakeResult::Signer);
}

#[test]
fn two_renewals_at_the_same_time_need_one_more_key_and_only_one() {
    let start = |b: u8, other: u8, part: f64, now: u64| {
        let devices = vec![other];
        bench_with(
            b,
            Extra {
                devices,
                part,
                now,
                ..Default::default()
            },
        )
    };
    let (a, b) = (start(1, 2, 0.2, T0), start(2, 1, 0.8, T0 + 5));
    a.renew(out(&[9]));
    b.renew(Default::default());
    tell(&a, &b);
    tell(&b, &a);
    let both = a.newest();
    // b did not know that 9 is out: 9 may have got its key
    for x in [&a, &b] {
        x.duty();
        assert_eq!(x.newest(), both, "not at once, or both would do it");
        x.wait(KEY_RENEW_SPREAD_MS / 5);
        x.duty();
    }
    assert_ne!(a.newest(), both);
    assert_eq!(b.newest(), both);
    tell(&a, &b);
    let told = a.told();
    for x in [&a, &b] {
        x.wait(DAY);
        x.duty();
    }
    assert_eq!((a.told(), b.told()), (told, 1), "then there is peace");
    assert_eq!(ring_keys(&a.ring()), ring_keys(&b.ring()));
}

#[test]
fn the_token_of_the_signer_runs_out_and_it_is_signed_once_more() {
    let network = root(90);
    let strict = |now: u64| Extra {
        more: json!({"roots": [root_id_text(&network.root_id)], "invite": null}),
        part: 0.0,
        now,
        ..Default::default()
    };
    let hold = |b: u8, days: u64| {
        let g = Grant {
            holder: peer(b).0,
            rights: vec![KEY_RENEW_RIGHT.into()],
            expires: Some(((T0 + days * DAY) / 1000) as i64),
            ..Default::default()
        };
        issue_token(&network, &g).unwrap()
    };
    let x = bench_with(1, strict(T0));
    x.refuses(Default::default(), "no token gives this node the right");
    let (eight, token) = (id(8), hold(8, 10));
    let signer = RenewalSigner::Identity {
        identity: &eight,
        token: Some(&token),
    };
    let change = RenewalChange {
        out: vec![peer(9).0],
        ..Default::default()
    };
    let (e, key) = make_renewal(&x.ring(), &signer, x.now(), &change, None).unwrap();
    assert_eq!(x.take(None, &e, &key), TakeResult::Ok);
    x.setup().admin.lock().unwrap().held.push(hold(1, 60));
    x.wait(2 * DAY);
    x.duty();
    assert_eq!(x.told(), 0, "still valid for long enough");
    x.wait(2 * DAY);
    x.duty();
    x.duty();
    assert_eq!(x.told(), 1, "once, not with every look");
    assert_eq!(x.newest().seq, T0, "no new key");
    // a node that was away for long: the first signature does not count any more, the second does
    let away = bench_with(2, strict(T0 + 40 * DAY));
    assert_eq!(away.take(None, &e, &key), TakeResult::Signer);
    x.at.store(away.now(), SeqCst);
    assert_eq!(tell(&x, &away), [TakeResult::Ok]);
    assert!(away.out(9));
}

/// Calls the handler of `admin.key.renew` over a connection, without the check of its description.
async fn ask(x: &Bench, args: Vec<Value>) -> CallError {
    let mut methods = admin_key_methods(&x.k, &ADMIN_KEY_IDS);
    methods.iter_mut().for_each(|m| m.describe = None);
    let hs = |b: u8, remote: Option<u8>| HandshakeConfig {
        profile: Profile::Classic,
        app_key: "one",
        net: None,
        seed: Box::leak(Box::new([b; 32])),
        remote: remote.map(|b| &*Box::leak(Box::new(peer(b)))),
        ephemeral: None,
        keys: None,
        kem_random: None,
    };
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    let (at, from) = (hs(1, None), hs(9, Some(1)));
    let (o, hello) = (AcceptOptions::default(), Hello::default());
    let accept = async {
        let (s, _) = l.accept().await.unwrap();
        accept_hello(s, &at, &o, &hello, |_| Ok(())).await.unwrap()
    };
    let (s, c) = tokio::join!(accept, connect_hello(addr, &from, &hello));
    let service = create_service(methods).unwrap();
    let s = serve_rpc(s, Some(service), RpcConfig::default());
    let c = serve_rpc(c.unwrap(), None, RpcConfig::default());
    let e = invoke(&c, ADMIN_KEY_IDS.renew, args).await.unwrap_err();
    close_rpc(&c);
    close_rpc(&s);
    e
}

#[tokio::test]
async fn who_may_not_renew_and_nobody_excludes_itself() {
    let guest = bench(1, &[]);
    guest.setup().key_todo.lock().unwrap().guest = true;
    guest.refuses(Default::default(), "the node that invited this one");
    assert!(!guest.lost(3, true));
    let alone = bench_with(
        1,
        Extra {
            more: json!({"invite": null}),
            ..Default::default()
        },
    );
    alone.refuses(Default::default(), "invitations are off");
    for x in [&guest, &alone] {
        x.duty();
        assert_eq!((x.told(), x.renewals()), (0, 0));
    }
    let x = bench(1, &[2]);
    x.refuses(out(&[1]), "cannot exclude itself");
    x.refuses(out(&[2]), "report it lost");
    let map = |k: &str, v: Value| Value::Map(vec![(Value::Text(k.into()), v)]);
    let wrong = list(vec![Value::Bytes(vec![0; 3])]);
    let empty = || Value::Map(vec![]);
    for (args, why) in [
        (
            vec![map("out", wrong)],
            "args[0].out[0]: not a valid peer ID",
        ),
        (vec![map("all", Value::Bool(true))], "args[0].all: unknown"),
        (vec![map("fast", n(1))], "args[0].fast: bool"),
        (vec![Value::Null], "[? {}]"),
        (vec![empty(), empty()], "[? {}]"),
    ] {
        let e = ask(&x, args).await;
        assert_eq!(
            (e.code, e.message.as_deref()),
            (CODE_BAD_REQUEST, Some(why))
        );
    }
    assert_eq!((x.told(), x.renewals()), (0, 0));
}

/// Running nodes with the seeds 1 to `count` that invite without a question.
async fn family(count: u8) -> Vec<(RunningNode, Dir)> {
    let mut nodes = vec![];
    for b in 1..=count {
        let more = json!({"invite": {"groups": ["family"], "confirm": false}});
        let dir = folder(b, more);
        let path = dir.0.join("node.json");
        let n = run_node(&path, RunOptions::default()).await.unwrap();
        nodes.push((n, dir));
    }
    nodes
}

fn invitation((a, dir): &(RunningNode, Dir), device: bool) -> String {
    let port = a.addresses[0].rsplit(':').next().unwrap();
    let at = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap();
    let groups = || vec!["family".to_string()];
    let cfg = InviteConfig {
        groups: groups(),
        confirm: false,
    };
    let host = InviteHost {
        dir: &dir.0,
        config: Some(&cfg),
        peer_id: &a.peer_id.0,
        app_key: "one",
    };
    let c = InviteCreate {
        groups: groups(),
        device,
        ..Default::default()
    };
    let now = now_ms() as u64 / 1000;
    create_invite(&host, &[at], &c, now, None).unwrap().1
}

#[tokio::test]
async fn two_invitations_accepted_at_the_same_time_the_node_follows_only_one_of_them() {
    let nodes = family(3).await;
    let texts = [0, 1].map(|i| invitation(&nodes[i], false));
    let third = &nodes[2];
    let (a, b) = tokio::join!(
        accept_invite(&third.0, &texts[0], None),
        accept_invite(&third.0, &texts[1], None)
    );
    let path = third.1.0.join("node.json");
    let mut key = [a, b].map(|r| load_held_from(&path, &r.unwrap().token_ref).unwrap().key);
    key.sort();
    assert_eq!(key, [false, true]);
    nodes.iter().for_each(|(n, _)| close_node(n));
}

#[tokio::test]
async fn through_whom_a_node_came_into_the_network_decides_who_renews() {
    let nodes = family(4).await;
    let invite = async |from: usize, to: usize, device: bool| {
        let text = invitation(&nodes[from], device);
        let node = &nodes[to].0;
        match device {
            true => accept_device(node, &text).await,
            false => accept_invite(node, &text, None).await,
        }
        .unwrap();
        parse_invite(&text).unwrap().flags
    };
    let [founder, tablet, guest, phone] = [0, 1, 2, 3];
    let own = INVITE_MUTUAL | INVITE_DEVICE;
    assert_eq!(invite(founder, tablet, true).await, own);
    invite(tablet, guest, false).await;
    assert_eq!(invite(guest, phone, true).await, own | INVITE_GUEST);
    invite(guest, founder, false).await;
    let load = |i: usize| setup_of(&nodes[i].1.0, Arc::new(|| now_ms() as u64));
    let all = [founder, tablet, guest, phone];
    let roles = || all.map(|i| key_role(&trust_of(load(i)), now_ms() as u64));
    let noted = || {
        all.map(|i| {
            let t = load_key_todo(&nodes[i].1.0).unwrap();
            match (t.guest, t.founder) {
                (true, _) => "guest",
                (_, true) => "founder",
                _ => "",
            }
        })
    };
    let (leads, follows) = (KeyRole::Leads, KeyRole::Follows);
    // the founder stays it, although the guest has invited it, too
    assert_eq!(roles(), [leads, leads, follows, follows]);
    assert_eq!(noted(), ["founder", "founder", "guest", "guest"]);
    nodes.iter().for_each(|(n, _)| close_node(n));

    // renewals.todo is gone: every node reads from its tokens what it was, nothing is guessed
    let start = || all.iter().for_each(|i| note_role(&load(*i)).unwrap());
    let drop_todo = || {
        for (_, dir) in &nodes {
            std::fs::remove_file(dir.0.join(KEY_TODO_FILE)).unwrap();
        }
    };
    drop_todo();
    start();
    assert_eq!(noted(), ["founder", "founder", "guest", "guest"]);
    assert_eq!(roles(), [leads, leads, follows, follows]);

    // folders from before 0.156, without any note: the guest came in through the first whose
    // invitation it accepted, the founder had a device before it accepted one, and a device cannot
    // know better
    let froms = |i: usize| {
        let path = nodes[i].1.0.join("node.json");
        let held = load_held(&held_dir(&path)).unwrap();
        let refs = held.iter().map(|b| token_ref(&b.token));
        let with = refs.filter_map(|r| load_held_from(&path, &r).map(|f| (r, f)));
        let with = with.filter(|(_, f)| f.back.is_none());
        with.collect::<Vec<_>>()
    };
    for i in all {
        let path = nodes[i].1.0.join("node.json");
        for (r, f) in froms(i) {
            let old = HeldFrom {
                at: f.at - if i == guest { 10 } else { 0 },
                key: false,
                guest: false,
                settled: false,
                ..f
            };
            save_held_from(&path, &r, &old).unwrap();
        }
    }
    drop_todo();
    start();
    assert_eq!(noted(), ["founder", "founder", "guest", "founder"]);
    assert_eq!(roles(), [leads, leads, follows, leads]);
    let lines = |i: usize| {
        let of = |(_, f): &(_, HeldFrom)| (f.key, f.guest, f.settled);
        froms(i).iter().map(of).collect::<Vec<_>>()
    };
    let (no, yes) = (vec![(false, false, true)], vec![(true, true, true)]);
    assert_eq!(all.map(lines), [no.clone(), no.clone(), yes, no]);
    // once settled it stays so: the same folders without renewals.todo a second time
    drop_todo();
    start();
    assert_eq!(noted(), ["founder", "founder", "guest", "founder"]);
}

#[test]
fn a_token_only_bound_to_a_node_is_no_invitation_and_an_invitation_not_followed_makes_a_founder() {
    let network = root(90);
    let kept = |b: u8, invited: bool| {
        let dir = folder(b, json!({}));
        let path = dir.0.join("node.json");
        let g = Grant {
            holder: peer(b).0,
            rights: vec!["echo".into()],
            expires: Some(((T0 + 60 * DAY) / 1000) as i64),
            ..Default::default()
        };
        let token = issue_token(&network, &g).unwrap();
        let r = token_ref(&token.token);
        if invited {
            // as 0.157 left it when the node accepted an invitation
            let before = setup_of(&dir.0, Arc::new(|| T0));
            let mut n = before.admin.lock().unwrap();
            keep_foreign_token(&path, &mut n, &network.root_id, &token).unwrap();
            save_key_todo(&dir.0, &KeyTodo::default()).unwrap();
        } else {
            save_held(&held_dir(&path), &token).unwrap();
        }
        let from = HeldFrom {
            peer: peer(9),
            at: 1,
            devices: vec![],
            lost: vec![],
            key: false,
            guest: false,
            settled: false,
            inviter: None,
            back: None,
        };
        save_held_from(&path, &r, &from).unwrap();
        let setup = setup_of(&dir.0, Arc::new(|| T0));
        note_role(&setup).unwrap();
        let todo = load_key_todo(&dir.0).unwrap();
        let settled = load_held_from(&path, &r).unwrap().settled;
        let follows = follows_inviter(&setup, &peer(5)).unwrap();
        (todo.guest, todo.founder, settled, follows)
    };
    // as `alligator allow` leaves it: the node still comes into a network through the first
    // invitation
    assert_eq!(kept(1, false), (false, false, false, true));
    // others had come in through it, although no record says so any more
    assert_eq!(kept(2, true), (false, true, true, false));
}

#[test]
fn renewals_todo_is_strict_and_never_grows_without_end() {
    let dir = folder(1, json!({}));
    let entry = |peer: PeerId, since: u64, state| KeyTodoPeer { peer, since, state };
    let todo = KeyTodo {
        guest: true,
        founder: false,
        peers: vec![entry(peer(7), T0, WAIT), entry(peer(8), T0, DONE)],
    };
    save_key_todo(&dir.0, &todo).unwrap();
    assert_eq!(load_key_todo(&dir.0).unwrap(), todo);
    let raw = std::fs::read(dir.0.join(KEY_TODO_FILE)).unwrap();
    assert_eq!(raw, encode_key_todo(&todo).unwrap());
    let int = |x: i128| Value::Int(x);
    let (no, yes) = (|| Value::Bool(false), || Value::Bool(true));
    let of = |p: Vec<Value>| list(vec![int(2), no(), no(), list(vec![list(p)])]);
    let seven = || Value::Bytes(peer(7).0);
    let at = || n(T0);
    // the form before 0.163
    let before = list(vec![
        int(1),
        yes(),
        list(vec![list(vec![seven(), at(), int(0)])]),
    ]);
    let read = decode_key_todo(&encode_value(&before).unwrap()).unwrap();
    let first = KeyTodo {
        peers: todo.peers[..1].to_vec(),
        ..todo.clone()
    };
    assert_eq!(read, first);
    for bad in [
        list(vec![int(3), no(), no(), list(vec![])]),
        list(vec![int(2), no(), list(vec![])]),
        list(vec![int(1), no(), no(), list(vec![])]),
        list(vec![int(2), yes(), yes(), list(vec![])]),
        list(vec![int(2), int(0), no(), list(vec![])]),
        list(vec![int(2), no(), int(0), list(vec![])]),
        list(vec![int(1), no()]),
        of(vec![seven(), at(), int(3)]),
        of(vec![seven(), int(-1), int(0)]),
        of(vec![Value::Bytes(vec![0; 4]), at(), int(0)]),
        of(vec![seven(), at()]),
    ] {
        let e = decode_key_todo(&encode_value(&bad).unwrap()).unwrap_err();
        assert!(e.to_string().contains("renewals.todo is broken"), "{e}");
    }
    let mut long = KeyTodo {
        peers: vec![entry(peer(1), 0, WAIT)],
        ..Default::default()
    };
    for i in 0..=MAX_RENEWAL_MARKS {
        let mut seed = [77; 32];
        seed[..2].copy_from_slice(&(i as u16).to_le_bytes());
        let id = create_identity(&seed, Profile::Classic).unwrap();
        put_key_todo(&mut long, entry(id.peer_id, i as u64, DONE));
    }
    assert_eq!(long.peers.len(), MAX_RENEWAL_MARKS);
    assert_eq!(long.peers[0].state, WAIT, "who still waits stays");
}

#[test]
fn no_room_for_one_more_key_who_is_to_be_excluded_waits_and_nothing_is_noted_by_halves() {
    let x = bench(1, &[]);
    x.renew(out(&[9]));
    for _ in 0..MAX_RENEWAL_KEYS - 2 {
        x.renew(Default::default());
        x.wait(60_000);
    }
    let both = KeyRenewRequest {
        back: vec![peer(9)],
        ..later(out(&[7]))
    };
    let e = request_renewal(&x.k, &both).unwrap_err();
    assert_eq!(e.code, CODE_TOO_MANY);
    assert_eq!((x.todo(), x.out(9)), (vec![DONE], true));
    assert_eq!(x.renew(later(out(&[8]))), None);
    assert_eq!((x.todo(), x.out(8)), (vec![DONE, WAIT], false));
    // what cannot be saved is not done later either: the caller has heard that it failed
    let file = x.dir.0.join(KEY_TODO_FILE);
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    let both = KeyRenewRequest {
        back: vec![peer(8)],
        ..later(out(&[7]))
    };
    assert!(request_renewal(&x.k, &both).is_err());
    std::fs::remove_dir(&file).unwrap();
    let left = x.setup().key_todo.lock().unwrap().peers.clone();
    let left: Vec<_> = left.into_iter().map(|p| (p.peer, p.state)).collect();
    assert_eq!(left, [(peer(9), DONE), (peer(8), WAIT)]);
    x.wait(KEY_RENEW_EVERY_MS + KEY_RENEW_SPREAD_MS);
    x.duty();
    assert_eq!((x.todo(), x.out(8)), (vec![DONE, DONE], true));
}

#[test]
fn later_and_the_renewal_that_follows_fails_nobody_waits() {
    let x = bench(1, &[]);
    x.renew(out(&[8]));
    x.wait(RENEWAL_SPREAD_MS);
    let invites = x.dir.0.join("invites");
    std::fs::create_dir_all(&invites).unwrap();
    std::fs::write(invites.join("devices"), "broken").unwrap();
    let both = KeyRenewRequest {
        back: vec![peer(8)],
        ..later(out(&[9]))
    };
    let e = request_renewal(&x.k, &both).unwrap_err();
    assert!(e.message.unwrap().contains("cannot be read"));
    assert_eq!((x.told(), x.todo()), (1, vec![DONE]));
    assert_eq!(x.status("waiting"), list(vec![]));
    std::fs::remove_file(invites.join("devices")).unwrap();
    x.renew(KeyRenewRequest {
        fast: true,
        ..Default::default()
    });
    assert_eq!((x.out(8), x.out(9)), (true, false));
    // whoever was waiting before still does, although the request that failed would have taken them
    // out
    x.renew(later(out(&[7])));
    std::fs::write(invites.join("devices"), "broken").unwrap();
    let back = KeyRenewRequest {
        back: vec![peer(7), peer(8)],
        ..Default::default()
    };
    let e = request_renewal(&x.k, &later(back)).unwrap_err();
    assert!(e.message.unwrap().contains("cannot be read"));
    assert_eq!(x.todo(), [DONE, WAIT]);
    let Value::Array(waiting) = x.status("waiting") else {
        panic!("no list")
    };
    let waiting: Vec<_> = waiting.iter().map(|w| get(w, "peer")).collect();
    assert_eq!(waiting, [Value::Bytes(peer(7).0)]);
}

#[test]
fn the_node_ended_before_renewals_key_was_written_who_was_excluded_is_excluded_once_more() {
    let x = bench(1, &[]);
    x.renew(out(&[7, 7]));
    x.renew(out(&[8]));
    x.renew(KeyRenewRequest {
        back: vec![peer(8)],
        ..Default::default()
    });
    let named = |v: Value| matches!(v, Value::Array(v) if v.len() == 1);
    assert!(named(x.status("out")));
    assert_eq!(x.todo(), [DONE]);
    // the same folder without the ring
    let y = again(x);
    assert!(!y.out(7));
    y.duty();
    assert_eq!((y.told(), y.out(7), y.out(8)), (1, true, false));
    assert_eq!(y.todo(), [DONE]);
    y.duty();
    assert_eq!(y.told(), 1, "once");
    // what the ring has dropped after its time does not come back
    y.wait(RENEWAL_MARK_KEEP_MS - 3_600_000);
    y.duty();
    assert_eq!(y.todo(), [DONE]);
    y.wait(DAY);
    y.duty();
    assert_eq!(y.todo(), []);
}

#[test]
fn a_renewal_from_the_future_the_status_says_until_when_nothing_else_is_possible() {
    let x = bench(1, &[]);
    let future = || {
        let Value::Map(m) = key_status(&x.k) else {
            panic!()
        };
        let name = Value::Text("future".into());
        m.into_iter().find(|(k, _)| *k == name).map(|(_, v)| v)
    };
    x.wait(3 * DAY);
    x.renew(Default::default());
    assert_eq!(future(), None);
    // the clock is set right again
    x.at.store(T0, SeqCst);
    assert_eq!(future(), Some(n(T0 + 3 * DAY)));
    x.refuses(out(&[9]), "from the future");
    assert_eq!((x.told(), x.todo()), (1, vec![]));
    let waits = KeyTodoPeer {
        peer: peer(9),
        since: T0 - 60 * DAY,
        state: WAIT,
    };
    put_key_todo(&mut x.setup().key_todo.lock().unwrap(), waits);
    x.duty();
    assert_eq!((x.told(), x.out(9)), (1, false));
    x.wait(3 * DAY);
    x.renew(out(&[9]));
    assert_eq!((x.told(), x.out(9), future()), (2, true, None));
}

#[test]
fn the_answer_names_the_other_devices_of_somebody_excluded() {
    let x = bench(1, &[2]);
    let contact = |inviter: u8, devices: &[u8], lost: &[u8]| {
        let grant = Grant {
            holder: peer(1).0,
            rights: vec!["echo".into()],
            expires: Some((T0 + 90 * DAY) as i64 / 1000),
            ..Default::default()
        };
        let r = device_root(inviter);
        let token = issue_token(&r, &grant).unwrap();
        let path = x.dir.0.join("node.json");
        let mut admin = x.setup().admin.lock().unwrap();
        let of = keep_foreign_token(&path, &mut admin, &r.root_id, &token).unwrap();
        let from = HeldFrom {
            peer: peer(inviter),
            at: 1,
            devices: devices.iter().map(|b| peer(*b)).collect(),
            lost: lost.iter().map(|b| peer(*b)).collect(),
            key: false,
            guest: false,
            settled: false,
            inviter: None,
            back: None,
        };
        save_held_from(&path, &of, &from).unwrap();
    };
    contact(3, &[4, 5, 6], &[6]);
    contact(7, &[8], &[]);
    let also = |c: KeyRenewRequest| {
        let number = |p: PeerId| (1..9).find(|b| peer(*b) == p).unwrap();
        x.also(c).into_iter().map(number).collect::<Vec<u8>>()
    };
    assert!(also(out(&[9])).is_empty());
    assert_eq!(also(later(out(&[3]))), [4, 5]);
    assert_eq!(also(out(&[3, 4])), [5]);
    let what = "who is excluded already is not named";
    assert_eq!(also(out(&[5, 8])), [7], "{what}");
    let back = KeyRenewRequest {
        back: vec![peer(5)],
        ..Default::default()
    };
    assert!(also(back).is_empty());
}

/// Is the device out, with its invitation root?
fn both_out(x: &Bench, b: u8) -> bool {
    x.out(b) && is_excluded(&x.ring(), &device_root(b).root_id)
}

#[test]
fn a_list_of_devices_that_cannot_be_read_stops_renewing_and_it_is_made_up_for_later() {
    let x = bench(1, &[2, 3]);
    x.renew(Default::default());
    std::fs::write(x.dir.0.join("invites").join("devices"), "broken").unwrap();
    let lost = device_lost(&x.k, &peer(3), true).map(drop);
    let asked = request_renewal(&x.k, &out(&[9])).map(drop);
    // with own devices it follows nobody
    let follows = follows_inviter(x.setup(), &peer(9)).map(drop);
    for e in [lost, asked, follows].map(Result::unwrap_err) {
        assert_eq!(e.code, CODE_INTERNAL);
        assert!(e.message.unwrap().contains("cannot be read"));
    }
    for _ in 0..3 {
        x.duty();
    }
    assert_eq!((x.told(), x.renewals()), (1, 1), "nor signed again");
    assert_eq!(x.todo(), [KeyTodoState::Soon]);
    put_devices(&x.dir.0, vec![device(2, false), device(3, true)]);
    x.wait(KEY_RENEW_LOST_MS);
    x.duty();
    assert_eq!((x.told(), both_out(&x, 3)), (2, true));
    assert_eq!(x.todo(), [DONE]);
}

#[test]
fn a_lost_device_readmitted_by_one_that_did_not_know_of_the_loss_is_excluded_again() {
    let x = bench(1, &[2, 3]);
    put_devices(&x.dir.0, vec![device(2, false), device(3, true)]);
    assert!(x.lost(3, true));
    let by = device_root(2);
    let change = RenewalChange {
        back: vec![peer(3).0, device_root(3).root_id],
        ..Default::default()
    };
    let signer = RenewalSigner::Root(&by);
    let (e, key) = make_renewal(&x.ring(), &signer, x.now(), &change, None).unwrap();
    assert_eq!(x.take(Some(2), &e, &key), TakeResult::Ok);
    assert!(!x.out(3));
    x.duty();
    x.wait(KEY_RENEW_LOST_MS);
    x.duty();
    assert_eq!((x.told(), both_out(&x, 3)), (2, true));
    x.duty();
    assert_eq!(x.told(), 2, "once");
}

#[test]
fn a_new_key_counts_although_the_list_of_the_excluded_cannot_be_saved() {
    let x = bench(1, &[2]);
    // a folder in its place cannot be replaced
    std::fs::create_dir(x.dir.0.join(KEY_TODO_FILE)).unwrap();
    assert!(request_renewal(&x.k, &out(&[9])).is_err());
    assert_eq!((x.told(), x.out(9)), (1, true));
    put_devices(&x.dir.0, vec![device(2, true)]);
    assert!(device_lost(&x.k, &peer(2), true).is_err());
    assert_eq!((x.told(), x.out(2)), (2, true));
}

#[test]
fn an_honest_node_renews_what_a_thief_has_readmitted_in_advance_the_exclusion_that_follows_stays() {
    let network = root(90);
    let right = |b: u8| {
        let g = Grant {
            holder: peer(b).0,
            rights: vec![KEY_RENEW_RIGHT.into()],
            expires: Some(((T0 + 60 * DAY) / 1000) as i64),
            ..Default::default()
        };
        issue_token(&network, &g).unwrap()
    };
    let real = |x: &Bench, b: u8| OwnDevice {
        root_id: x.setup().invite_root.as_ref().unwrap().root_id.clone(),
        ..device(b, false)
    };
    let people = [bench(1, &[2, 3]), bench(2, &[1, 3])];
    let [a, b] = &people;
    put_devices(&a.dir.0, vec![real(b, 2), device(3, false)]);
    put_devices(&b.dir.0, vec![real(a, 1), device(3, false)]);
    let servers = [1, 2].map(|b| {
        let strict = json!({"roots": [root_id_text(&network.root_id)], "invite": null});
        let x = bench_with(
            b,
            Extra {
                more: strict,
                ..Default::default()
            },
        );
        x.setup().admin.lock().unwrap().held.push(right(b));
        x
    });
    let (stolen, three, token) = (device_root(3), id(3), right(3));
    let own = RenewalSigner::Root(&stolen);
    let with_token = RenewalSigner::Identity {
        identity: &three,
        token: Some(&token),
    };
    for (is_people, signer, [a, b]) in [(true, own, &people), (false, with_token, &servers)] {
        // 3 is stolen: with a time a little ahead it readmits itself, and b renews before it hears
        // of the loss
        let back = RenewalChange {
            back: vec![peer(3).0, stolen.root_id.clone()],
            ..Default::default()
        };
        let at = T0 + 4 * 60_000;
        let (early, key) = make_renewal(&b.ring(), &signer, at, &back, None).unwrap();
        assert_eq!(b.take(Some(3), &early, &key), TakeResult::Ok);
        b.wait(10_000);
        b.renew(out(&[9]));
        a.wait(60_000);
        b.at.store(a.now(), SeqCst);
        if is_people {
            put_devices(&a.dir.0, vec![real(b, 2), device(3, true)]);
            assert!(a.lost(3, true));
        } else {
            let fast = true;
            a.renew(KeyRenewRequest { fast, ..out(&[3]) });
        }
        for (x, y) in [(a, b), (b, a)] {
            assert!(tell(x, y).contains(&TakeResult::Ok));
        }
        for x in [a, b] {
            assert_eq!((x.out(3), x.out(9)), (true, true), "{is_people}");
        }
    }
}

#[test]
fn a_node_that_is_excluded_in_a_network_with_a_root_does_not_renew() {
    let network = root(90);
    let x = bench_with(
        1,
        Extra {
            more: json!({"roots": [root_id_text(&network.root_id)], "invite": null}),
            ..Default::default()
        },
    );
    let right = Grant {
        holder: peer(1).0,
        rights: vec![KEY_RENEW_RIGHT.into()],
        expires: Some(((T0 + 120 * DAY) / 1000) as i64),
        ..Default::default()
    };
    let token = issue_token(&network, &right).unwrap();
    x.setup().admin.lock().unwrap().held.push(token);
    x.renew(out(&[9]));
    let say = |c: RenewalChange| {
        let signer = RenewalSigner::Root(&network);
        let (e, key) = make_renewal(&x.ring(), &signer, x.now(), &c, None).unwrap();
        assert_eq!(x.take(None, &e, &key), TakeResult::Ok);
    };
    let state = || [1, 8, 9].map(|b| x.out(b));
    x.wait(DAY);
    say(RenewalChange {
        out: vec![peer(1).0],
        ..Default::default()
    });
    let told = x.told();
    x.refuses(out(&[8]), "excluded itself");
    let waits = KeyTodoPeer {
        peer: peer(8),
        since: x.now(),
        state: WAIT,
    };
    x.setup().key_todo.lock().unwrap().peers.push(waits);
    for days in [0, 30, 30] {
        x.wait(days * DAY);
        x.duty();
    }
    assert!(!x.lost(8, true));
    assert_eq!((x.told(), state()), (told, [true, false, true]));
    say(RenewalChange {
        back: vec![peer(1).0],
        ..Default::default()
    });
    x.wait(KEY_RENEW_EVERY_MS + KEY_RENEW_SPREAD_MS);
    x.duty();
    assert_eq!(state(), [false, true, true]);
}

#[test]
fn whoever_is_named_is_readmitted_also_if_only_others_have_heard_of_the_exclusion() {
    let (x, y) = (bench(1, &[]), bench(2, &[]));
    let change = RenewalChange {
        out: vec![peer(9).0],
        ..Default::default()
    };
    y.knows(&RenewalSigner::Root(&device_root(3)), change);
    x.wait(DAY);
    x.renew(KeyRenewRequest {
        back: vec![peer(9)],
        ..Default::default()
    });
    let (from, mut ring) = (x.ring(), y.ring());
    let keys = keys_of(&from);
    for e in &from.renewals {
        let trust = Some(Default::default());
        let got = take_renewal(&mut ring, &e.entry, &keys, x.now(), |_, _| trust);
        assert_eq!(got, TakeResult::Ok);
    }
    assert!(!is_excluded(&ring, &peer(9).0));
}

#[test]
fn too_many_at_once_are_refused_and_nothing_is_noted() {
    let peers = |count: u32| -> Vec<PeerId> {
        let peer = |i: u32| {
            let seed = [&i.to_be_bytes()[..], &[77; 28]].concat();
            create_identity(&seed, Profile::Classic).unwrap().peer_id
        };
        (0..count).map(peer).collect()
    };
    let ask = |count, back| KeyRenewRequest {
        out: peers(count),
        back,
        ..Default::default()
    };
    let x = bench(1, &[]);
    x.refuses(ask(999, vec![peer(8)]), "at most 999");
    assert_eq!((x.ring().renewals.len(), x.todo().len()), (0, 0));
    x.renew(ask(999, vec![]));
    let marks = |x: &Bench| x.ring().renewals[0].renewal.marks.len();
    assert_eq!(marks(&x), 999);
    // one place is for the node itself, if somebody has excluded it
    let y = bench(1, &[]);
    let change = RenewalChange {
        out: vec![peer(1).0],
        ..Default::default()
    };
    y.knows(&RenewalSigner::Root(&device_root(3)), change);
    y.wait(DAY);
    y.refuses(ask(999, vec![]), "at most 999");
    y.renew(ask(998, vec![]));
    assert_eq!((y.out(1), marks(&y)), (false, 999));
}
