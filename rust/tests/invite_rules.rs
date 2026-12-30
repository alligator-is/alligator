//! Rules on own devices and invitations (SPEC 2, PLANUNG IW2–IW8): whose word counts when a
//! device is lost, how many counter-tokens a guest leaves, how an invitation is closed, and that
//! nobody becomes an own device without having asked for it. Same cases as in
//! js/src/invite-rules.test.ts and go/invite_rules_test.go; IW1 is in invite_via.rs.

mod invite_bench;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

use alligator::issue::{Root, create_root, inspect_token, token_expiry};
use alligator::run::{RunOptions, accept_invite, close_node, renew_invites, run_node};
use alligator::*;
use invite_bench::key_bench::{folder, trust_of};
use invite_bench::*;
use serde_json::json;

fn root(b: u8) -> Root {
    create_root(&[b; 32], Profile::Classic).unwrap()
}

/// A token of another node, kept as after accepting an invitation.
fn keep(h: &Host, root: &Root, b: &TokenBundle, f: &HeldFrom) -> Vec<u8> {
    let mut node = h.n.admin.lock().unwrap();
    let r = keep_foreign_token(&h.n.path, &mut node, &root.root_id, b).unwrap();
    save_held_from(&h.n.path, &r, f).unwrap();
    r
}

fn from(peer: PeerId) -> HeldFrom {
    HeldFrom {
        peer,
        at: 1,
        devices: vec![],
        lost: vec![],
        key: false,
        guest: false,
        settled: false,
        inviter: None,
        back: None,
    }
}

#[tokio::test]
async fn a_report_about_a_device_counts_only_for_who_invited() {
    let b = host(1);
    let (inviter, tablet, victim) = (peer(2), peer(3), peer(4));
    let of = root(102);
    let me = b.n.identity.peer_id.clone();
    // the inviting node names a stranger as its device, too
    let f = HeldFrom {
        devices: vec![tablet.clone(), victim.clone()],
        ..from(inviter.clone())
    };
    let r = keep(&b, &of, &grant(&of, &me, Given::default()), &f);
    let mine = b.n.invite_root.as_ref().unwrap();
    for who in [&inviter, &victim] {
        let (mut rec, _) = b.invite(InviteCreate::default()).unwrap();
        let t = grant(mine, who, Given::default());
        rec.uses = 0;
        rec.redeemed.push(InviteRedemption {
            peer: who.0.clone(),
            time: now_s(),
            until: now_s() + DAY_S,
            tokens: vec![(t.token.clone(), t.seal.clone())],
            groups: None,
        });
        save_invite_record(&b.dir.0, &rec).unwrap();
        b.show(who, &t);
    }
    let gone = async |by: u8, who: &PeerId| {
        let args = vec![Value::Bytes(who.0.clone())];
        said(&b.call(by, "node.invite.gone", args).await)
    };
    let has = |who: &PeerId| {
        let of = |r: &InviteRecord| r.redeemed.iter().any(|x| x.peer == who.0);
        b.records().iter().any(of)
    };
    let trust = trust_of(b.n.clone());

    assert_eq!(gone(2, &victim).await, "ok");
    let lost = load_held_from(&b.n.path, &r).unwrap().lost;
    assert_eq!(lost, vec![victim.clone()]);
    assert!(has(&victim), "the stranger keeps what it got here");
    assert!(may_have_keys(&trust, &victim));
    let refused = "403 not a device of your inviting node";
    assert_eq!(gone(5, &inviter).await, refused);
    assert_eq!(gone(2, &inviter).await, refused, "about itself");
    // who invited named the tablet itself: its word counts about it
    assert_eq!(gone(3, &inviter).await, "ok");
    assert!(!has(&inviter));
    assert!(!may_have_keys(&trust, &inviter));
    assert_eq!(key_role(&trust, now_ms() as u64), KeyRole::Leads);
}

// About the own devices nobody else decides, not even the node this one follows with the key.
#[tokio::test]
async fn others_do_not_report_the_own_devices_lost() {
    let b = host(1);
    let own = devices(&b, &[6]).remove(0);
    let stranger = peer(7);
    let mine = b.n.invite_root.as_ref().unwrap();
    for who in [&own.peer, &stranger] {
        b.show(who, &grant(mine, who, Given::default()));
    }
    let trust = trust_of(b.n.clone());
    for who in [&own.peer, &stranger] {
        assert!(may_have_keys(&trust, who));
    }
    let of = root(102);
    let f = HeldFrom {
        lost: vec![own.peer.clone(), stranger.clone()],
        key: true,
        ..from(peer(2))
    };
    let t = grant(&of, &b.n.identity.peer_id, Given::default());
    keep(&b, &of, &t, &f);
    assert!(may_have_keys(&trust, &own.peer));
    assert!(!may_have_keys(&trust, &stranger));
}

#[tokio::test]
async fn one_counter_token_per_redemption_and_only_for_who_gave_it() {
    let a = host(1);
    let me = a.n.identity.peer_id.clone();
    let (b, of) = (peer(9), root(109));
    let valid = |valid_s: u64| {
        let g = Given {
            valid_s,
            ..Default::default()
        };
        grant(&of, &me, g)
    };
    let mutual = |uses: u64| {
        let c = InviteCreate {
            mutual: true,
            uses: Some(uses),
            ..Default::default()
        };
        a.invite(c).unwrap()
    };
    let redeem = async |text: &str, who: &PeerId, t: &TokenBundle| {
        a.redeem(text, who, Some((&of, t))).await.unwrap();
    };
    let own = valid(DAY_S);
    a.n.admin.lock().unwrap().held.push(own.clone());
    let refs = |who: &PeerId| token_refs_of(&held_for(&a.n, who));
    let back: Vec<_> = (0..10).map(|i| valid(3600 + i)).collect();
    let (r, text) = mutual(1);
    for t in &back {
        redeem(&text, &b, t).await;
    }
    let want = token_refs_of(&[back[9].clone(), own.clone()]);
    assert_eq!(refs(&b), want, "the last one takes the place of the others");
    let only = token_refs_of(std::slice::from_ref(&own));
    assert_eq!(refs(&peer(8)), only, "nobody else sees it");
    let f = load_held_from(&a.n.path, &token_ref(&back[9].token)).unwrap();
    assert_eq!((f.back, f.peer), (Some(r.id()), b.clone()));
    assert!(!a.n.key_todo.lock().unwrap().guest);
    refresh_known_peers(&invite_shared(&a.n));
    let known = a.n.access.known.lock().unwrap().len();
    assert_eq!(known, 0, "who gives one is no inviting node");

    // with another invitation another one; and one that was there before stays as it was
    redeem(&mutual(1).1, &b, &back[0]).await;
    assert_eq!(refs(&b).len(), 3);
    let was = HeldFrom {
        key: true,
        ..from(peer(7))
    };
    let mine = keep(&a, &of, &back[1], &was);
    redeem(&mutual(1).1, &b, &back[1]).await;
    assert_eq!(load_held_from(&a.n.path, &mine), Some(was));

    // of two who redeem the same invitation each has one of its own
    let (_, text) = mutual(2);
    for (i, who) in [(2, peer(10)), (3, peer(11))] {
        redeem(&text, &who, &back[i]).await;
    }
    for (i, who) in [(2, peer(10)), (3, peer(11))] {
        assert_eq!(refs(&who), token_refs_of(&[back[i].clone(), own.clone()]));
    }
    // that of an own device holds on all own devices, so everyone sees it
    let device = OwnDevice {
        peer: b.0.clone(),
        root_id: of.root_id.clone(),
        lost: false,
        todo: vec![],
    };
    key_bench::put_devices(&a.dir.0, vec![device]);
    assert_eq!(refs(&peer(8)).len(), 3);
}

// "mutual" does not end after 90 days.
#[tokio::test]
async fn the_counter_token_is_renewed_at_the_one_who_gave_it() {
    let start = async |b: u8| {
        let dir = folder(
            b,
            json!({"appKey": "test", "invite": {"groups": ["chat"], "confirm": false}}),
        );
        let path = dir.0.join("node.json");
        let n = run_node(&path, RunOptions::default()).await.unwrap();
        (n, dir, path)
    };
    let ((a, a_dir, a_path), (b, b_dir, _)) = (start(1).await, start(2).await);
    let cfg = InviteConfig {
        groups: names(&["chat"]),
        confirm: false,
    };
    let host = InviteHost {
        dir: &a_dir.0,
        config: Some(&cfg),
        peer_id: &a.peer_id.0,
        app_key: "test",
    };
    let port = a.addresses[0].rsplit(':').next().unwrap();
    let at = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap();
    let c = InviteCreate {
        groups: names(&["chat"]),
        mutual: true,
        ..Default::default()
    };
    let (r, text) = create_invite(&host, &[at], &c, now_s(), None).unwrap();
    accept_invite(&b, &text, Some(names(&["chat"])))
        .await
        .unwrap();
    let held = || {
        let held = load_held(&held_dir(&a_path)).unwrap();
        assert_eq!(held.len(), 1);
        let r = token_ref(&held[0].token);
        let f = load_held_from(&a_path, &r).unwrap();
        (r, f)
    };
    let (before, f) = held();
    assert_eq!((&f.peer, &f.back), (&b.peer_id, &Some(r.id())));
    // 61 of 90 days later, by the clock of both
    let mut rec = load_invite_records(&b_dir.0).remove(0);
    rec.redeemed[0].until -= 61 * DAY_S;
    save_invite_record(&b_dir.0, &rec).unwrap();
    let later = now_s() + 61 * DAY_S;
    assert_eq!(renew_invites(&a, later).await, 1);
    let (after, now) = held();
    assert_ne!(after, before);
    assert_eq!(now, HeldFrom { at: later, ..f });
    close_node(&a);
    close_node(&b);
}

#[tokio::test]
async fn closing_keeps_the_tokens_and_revoking_closes_too() {
    let a = host(1);
    let five = || {
        let c = InviteCreate {
            uses: Some(5),
            ..Default::default()
        };
        a.invite(c).unwrap()
    };
    let admin = async |name: &str, args: Vec<Value>| said(&a.call(1, name, args).await);
    let redeem = async |t: &str, who: u8| said(&a.redeem(t, &peer(who), None).await);
    let (x, t) = five();
    let id = |r: &InviteRecord| vec![text(&r.id())];
    assert_eq!(redeem(&t, 8).await, "ok");
    assert_eq!(admin("admin.invites.close", id(&x)).await, "ok");
    assert_eq!(redeem(&t, 9).await, "403 invite");
    let again = redeem(&t, 8).await;
    assert_eq!(again, "ok", "who has redeemed it gets its token again");
    assert_eq!(
        admin("admin.invites.remove", id(&x)).await,
        "400 redeemed: close or revoke it instead"
    );
    for (id, error) in [
        ("0000000000000000", "404 unknown invitation"),
        ("x", "400 id must be 16 lowercase hex characters"),
    ] {
        let r = admin("admin.invites.close", vec![text(id)]).await;
        assert_eq!(r, error);
    }
    let (unused, _) = a.invite(InviteCreate::default()).unwrap();
    assert_eq!(admin("admin.invites.close", id(&unused)).await, "ok");
    let left = a.records().len();
    assert_eq!(left, 1, "nothing is left of one that nobody has redeemed");
    // what cannot be read cannot be closed either
    let (broken, _) = a.invite(InviteCreate::default()).unwrap();
    let file = a.dir.0.join(INVITE_DIR).join(broken.id());
    std::fs::write(&file, "broken").unwrap();
    let r = admin("admin.invites.close", id(&broken)).await;
    assert_eq!(r, "400 invalid invite record");
    std::fs::remove_file(&file).unwrap();

    // a guest that was revoked comes back with a new key pair: not with the same code
    let (y, t) = five();
    for who in [10, 11] {
        assert_eq!(redeem(&t, who).await, "ok");
    }
    let one = vec![text(&y.id()), Value::Bytes(peer(10).0)];
    assert_eq!(admin("admin.invites.revoke", one).await, "ok");
    assert_eq!(redeem(&t, 12).await, "403 invite");
    let left = a.records().into_iter().find(|r| r.id() == y.id()).unwrap();
    let left: Vec<_> = left.redeemed.into_iter().map(|r| r.peer).collect();
    assert_eq!(left, [peer(11).0]);
    let (_, t) = five();
    assert_eq!(redeem(&t, 13).await, "ok");
    let n = forget_invite_redemptions(&invite_shared(&a.n), &peer(13).0);
    assert_eq!(n, Ok(1));
    assert_eq!(redeem(&t, 14).await, "403 invite");
    // also one that nobody has redeemed yet
    let (z, t) = five();
    assert_eq!(admin("admin.invites.revoke", id(&z)).await, "ok");
    assert_eq!(redeem(&t, 15).await, "403 invite");

    // an own device has one use
    let two = InviteCreate {
        device: true,
        uses: Some(2),
        ..Default::default()
    };
    let r = said(&a.invite(two));
    assert_eq!(r, "400 args[0].uses: 1 for an own device");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn many_wrong_codes_at_the_same_time_are_not_more_than_5_either() {
    let a = host(1);
    let hook = create_invite_hook(&a.n);
    let ask = |i: u8| {
        let q = InviteQuery {
            peer: peer(3),
            from: "192.0.2.1".into(),
            args: vec![Value::Bytes(vec![i; INVITE_CODE_LEN])],
        };
        tokio::spawn(hook(q))
    };
    let running: Vec<_> = (1..=12).map(ask).collect();
    let mut got = Vec::new();
    for r in running {
        got.push(said(&r.await.unwrap()));
    }
    let count = |s: &str| got.iter().filter(|g| *g == s).count();
    let braked = format!("429 {INVITE_TOO_MANY}");
    assert_eq!((count("403 invite"), count(&braked)), (5, 7), "{got:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_redemption_that_runs_does_not_open_a_closed_invitation_again() {
    let a = Arc::new(host(1));
    for _ in 0..5 {
        let c = InviteCreate {
            uses: Some(9),
            ..Default::default()
        };
        let (r, t) = a.invite(c).unwrap();
        let redeem = |who: u8| {
            let (a, t) = (a.clone(), t.clone());
            tokio::spawn(async move { a.redeem(&t, &peer(who), None).await.is_ok() })
        };
        let runs = [redeem(8), redeem(9)];
        let closed = a.call(1, "admin.invites.close", vec![text(&r.id())]);
        assert_eq!(said(&closed.await), "ok");
        let mut redeemed = 0;
        for run in runs {
            redeemed += usize::from(run.await.unwrap());
        }
        let left = a.records().into_iter().find(|x| x.id() == r.id());
        let left = left.map_or((0, 0), |x| (x.uses, x.redeemed.len()));
        assert_eq!(left, (0, redeemed));
    }
}

#[tokio::test]
async fn nobody_becomes_an_own_device_without_having_asked_for_it() {
    let (b, a) = (host(1), host(2));
    let dialed = Arc::new(AtomicUsize::new(0));
    let count = dialed.clone();
    let dial: InviteDial = Arc::new(move |_, _| {
        count.fetch_add(1, SeqCst);
        Box::pin(std::future::ready(Err("gone".into())))
    });
    let device = InviteCreate {
        device: true,
        ..Default::default()
    };
    let (_, device) = a.invite(device).unwrap();
    let (_, plain) = a.invite(InviteCreate::default()).unwrap();
    let accept = async |t: &str, as_device: bool| {
        said(&accept_invite_with(&b.n, &dial, t, None, as_device, false).await)
    };
    let only = "400 an invitation for an own device: accept it only with device";
    let gone = "503 inviting node unreachable";
    assert_eq!(accept(&device, false).await, only);
    let none = "400 not an invitation for an own device";
    assert_eq!(accept(&plain, true).await, none);
    assert_eq!(dialed.load(SeqCst), 0);
    assert_eq!(accept(&device, true).await, gone);
    let admin = async |args: Vec<Value>| {
        let (name, dial) = ("admin.invites.accept", Some(dial.clone()));
        said(&b.call_at(now_s(), 1, name, args, dial).await)
    };
    let yes = || Value::Bool(true);
    let null = || Value::Null;
    assert_eq!(admin(vec![text(&device)]).await, only);
    assert_eq!(admin(vec![text(&device), null(), yes()]).await, gone);
    let number = admin(vec![text(&plain), null(), Value::Int(1)]).await;
    assert_eq!(number, "400 args[2]: type");
    let no = Value::Bool(false);
    let number = admin(vec![text(&plain), null(), no, Value::Int(1)]).await;
    assert_eq!(number, "400 args[3]: type");
    let many = admin(vec![text(&plain), null(), yes(), yes(), yes()]).await;
    assert_eq!(many, "400 args[4]: unknown");
    let left = b.records().len();
    assert_eq!(
        left, 0,
        "no counter-token for a node that cannot be reached"
    );
}

#[tokio::test]
async fn groups_that_node_json_no_longer_names_are_given_to_nobody() {
    let mut a = host(1);
    let c = InviteCreate {
        groups: names(&["chat", "files"]),
        uses: Some(3),
        valid_s: Some(3600),
        ..Default::default()
    };
    let (_, t) = a.invite(c).unwrap();
    let groups_of = |b: &TokenBundle| token_groups(&b.token).unwrap();
    let first = a.redeem(&t, &peer(8), None).await.unwrap();
    assert_eq!(groups_of(&first), ["chat", "files"]);
    a.set_groups(&["files"]);
    let got = a.redeem(&t, &peer(9), None).await.unwrap();
    assert_eq!(groups_of(&got), ["files"]);
    let r = token_ref(&first.token);
    let renewed = a.renew_at(8, &r, now_s() + 3000).await.unwrap();
    assert_eq!(groups_of(&renewed), ["files"]);
    a.set_groups(&["other"]);
    let r = a.redeem(&t, &peer(10), None).await;
    assert_eq!(said(&r), "403 invite");
    let scope = |e: &AuditEntry| e.detail.starts_with("scope ");
    assert!(read_audit(&a.n.audit.lock().unwrap(), 0).iter().any(scope));
    let r = token_ref(&renewed.token);
    let r = a.renew_at(8, &r, now_s() + 6000).await;
    assert_eq!(said(&r), NONE);
    assert_eq!(a.records()[0].uses, 1, "a refusal uses up nothing");

    // for the token of another own device, too, whatever its root could give here before
    let mut l = host(1);
    let h = devices(&l, &[2]).remove(0);
    l.set_groups(&["files"]);
    let guest = peer(9);
    let at_l = async |groups: &[&str]| {
        let g = Given { groups, ..due() };
        l.renew(9, &l.show(&guest, &grant(&h.root, &guest, g)))
            .await
    };
    let got = at_l(&["chat", "files"]).await.unwrap();
    assert_eq!(groups_of(&got), ["files"]);
    assert_eq!(said(&at_l(&["chat"]).await), NONE);
    let info = inspect_token(&got.token, &l.n.invite_root.as_ref().unwrap().root_id).unwrap();
    assert!(token_expiry(&info).unwrap() as u64 <= now_s() + 3600);
}

/// With the Kelvin sign, a capital letter that is a k in small ones.
fn kelvin(s: &str) -> String {
    assert!(s.contains('k'));
    s.replacen('k', "\u{212a}", 1)
}

#[test]
fn only_spaces_tabs_and_line_ends_around_a_text_and_only_a_to_z_in_capitals() {
    let t = Ticket {
        peer_id: peer(1),
        addrs: vec![],
        static_ek: None,
    };
    let ticket = ticket_text(&t).unwrap();
    let around = format!(" \t\r\n{}\n ", ticket.to_ascii_uppercase());
    assert_eq!(parse_ticket(&around).unwrap().peer_id, peer(1));
    for c in ["\u{a0}", "\u{2028}", "\u{feff}", "\u{b}", "\u{c}", "\u{85}"] {
        assert!(parse_ticket(&format!("{ticket}{c}")).is_err(), "{c:?}");
    }
    assert_eq!(lower_text("\u{212a}A"), "\u{212a}a");
    assert_eq!(trim_text("\u{a0}a "), "\u{a0}a");

    // every text of this kind reads the same
    let with_k = |f: &dyn Fn(u8) -> String| (1..).map(f).find(|s| s.contains('k')).unwrap();
    let id = with_k(&|b| peer_id_text(&peer(b)));
    let root = with_k(&|b| root_id_text(&root(b).root_id));
    let token = token_text(&TokenBundle {
        token: [0x52, 0x94, 0xa5].repeat(20),
        ..Default::default()
    });
    type Reads = fn(&str) -> bool;
    let all: [(&str, String, Reads); 3] = [
        ("peer ID", id, |s| parse_peer_id_text(s).is_ok()),
        ("root ID", root, |s| parse_root_id_text(s).is_some()),
        ("token", token.clone(), |s| parse_token_text(s).is_some()),
    ];
    for (what, s, reads) in all {
        assert!(reads(&s.to_ascii_uppercase()), "{what} in capitals");
        assert!(!reads(&kelvin(&s)), "{what} with a Kelvin sign");
    }
    assert!(parse_token_text(&format!("\t{token}\r\n")).is_some());
    assert!(parse_token_text(&format!("{token}\u{a0}")).is_none());
}

#[test]
fn an_invitation_shows_neither_its_code_nor_the_app_key() {
    let inv = Invite {
        net: Some("the app key".into()),
        code: vec![0xab; INVITE_CODE_LEN],
        ..parse_invite(&host(1).invite(InviteCreate::default()).unwrap().1).unwrap()
    };
    let shown = format!("{inv:?}");
    assert!(shown.contains("peer_id") && shown.contains("flags"));
    for hidden in ["the app key", "171, 171", "abab"] {
        assert!(!shown.contains(hidden), "{shown}");
    }
}
