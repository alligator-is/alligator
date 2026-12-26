//! What an own device renews for the token of another one, and what goes when one of them is lost
//! (SPEC 2, PLANUNG IW1). Same cases as in js/src/invite-rules.test.ts and go/invite_rules_test.go.

mod invite_bench;

use alligator::issue::{Restriction, attenuate_token, inspect_token, issue_code};
use alligator::*;
use invite_bench::*;

async fn renews_only_what_the_other_device_gave(profile: Profile) {
    let l = host_with(1, profile, &["chat", "files"]);
    let h = devices(&l, &[2]).remove(0);
    let b = peer_of(9, profile);
    let root_id = l.n.invite_root.as_ref().unwrap().root_id.clone();

    // an hour stays an hour, and it is due in its last third
    let given = Given {
        ago: 600,
        ..Default::default()
    };
    let early = l.show(&b, &grant(&h.root, &b, given));
    assert_eq!(said(&l.renew(9, &early).await), "403 not due");
    let old = l.show(&b, &grant(&h.root, &b, due()));
    let got = l.renew(9, &old).await.unwrap();
    let records = l.records();
    let [r] = records.as_slice() else {
        panic!("{}", records.len())
    };
    let is = (&r.groups, r.valid_s, r.anywhere, r.uses, &r.via);
    let via = vec![h.peer.0.clone()];
    assert_eq!(is, (&names(&["chat"]), 3600, true, 0, &via));
    let until = r.redeemed[0].until;
    assert!(until <= now_s() + 3600, "for longer than the old one was");
    // the token itself says and does the same
    let info = inspect_token(&got.token, &root_id).unwrap();
    let code = &info.blocks[0].code;
    let named = format!("via(hex:{})", hex::encode(&h.peer.0));
    assert!(code.contains("valid_s(3600)") && code.contains(&named));
    assert_eq!(token_expiry_of(&info), until);
    // the same question again: the same token, no new record
    let again = l.renew(9, &old).await.unwrap();
    assert_eq!(token_ref(&again.token), token_ref(&got.token));
    assert_eq!(l.records().len(), 1);

    // one that has run out while it was in the list (a peer stays admitted), or holds only at the
    // other device
    let late = l.renew_at(9, &early, now_s() + 2 * DAY_S).await;
    assert_eq!(said(&late), NONE);
    let renew = async |what: &str, x: TokenBundle| {
        l.forget(&b);
        let r = l.show(&b, &x);
        assert_eq!(said(&l.renew(9, &r).await), NONE, "{what}");
    };
    let there = Given {
        node: Some(&h.peer),
        ..due()
    };
    renew("only there", grant(&h.root, &b, there)).await;
    // a further block narrows the token down, and so does another check: a new one would be wider
    let files = Given {
        groups: &["files"],
        ..due()
    };
    let narrow = grant(&h.root, &b, files);
    // the second one forbids nothing here and now
    for (only, expires) in [
        (names(&["echo"]), None),
        (vec![], Some(now_s() as i64 + 3600)),
    ] {
        let r = Restriction { only, expires };
        let mut x = narrow.clone();
        x.token = attenuate_token(&x.token, &h.root.root_id, &r).unwrap();
        renew("a further block", x).await;
    }
    let code = invite_token_code(&invite_grant(&b, &due()), now_s() - DUE).unwrap();
    let ends = code.strip_suffix(';').unwrap();
    let start = datalog_time(now_s() as i64 - 3600);
    let long = format!("valid_s({})", INVITE_VALID_S.2 + 1);
    for (what, code) in [
        ("another check", format!("{code}\ncheck if peer($p);")),
        // the same check with another condition or a second way is another one, too
        ("another condition", format!("{ends}, $t > {start};")),
        ("a second way", format!("{ends} or peer($p);")),
        // one from before 0.162 does not say how long it was for
        ("without valid_s", code.replace("valid_s(3600);\n", "")),
        ("too long", code.replace("valid_s(3600)", &long)),
    ] {
        renew(what, issue_code(&h.root, &code).unwrap()).await;
    }
    assert_eq!(l.records().len(), 1);
}

fn token_expiry_of(info: &alligator::issue::TokenInfo) -> u64 {
    alligator::issue::token_expiry(info).unwrap() as u64
}

#[tokio::test]
async fn an_own_device_renews_for_another_one_only_what_that_one_gave_classic() {
    renews_only_what_the_other_device_gave(Profile::Classic).await;
}

#[tokio::test]
async fn an_own_device_renews_for_another_one_only_what_that_one_gave_pq() {
    renews_only_what_the_other_device_gave(Profile::Pq).await;
}

#[tokio::test]
async fn what_was_renewed_for_a_lost_device_goes_with_it_also_over_several_devices() {
    let l = host(1);
    let d = devices(&l, &[2, 3]);
    let (h, m) = (&d[0], &d[1]);
    let (guest, other) = (peer(9), peer(10));
    let renew = async |b: u8, x: TokenBundle| l.renew(b, &l.show(&peer(b), &x)).await;
    // H gave the guest its token, M renewed it, now L does
    let direct = renew(9, grant(&h.root, &guest, due())).await.unwrap();
    let over_m = Given {
        via: &[&h.peer],
        ..due()
    };
    let chained = renew(10, grant(&m.root, &other, over_m)).await.unwrap();
    let mut via: Vec<_> = l.records().iter().map(|r| r.via.len()).collect();
    via.sort();
    assert_eq!(via, [1, 2]);
    // a device this node does not know, or has already lost: it would not hear of the loss
    let unknown = Given {
        via: &[&peer(77)],
        ..due()
    };
    let r = renew(9, grant(&m.root, &guest, unknown)).await;
    assert_eq!(said(&r), NONE);
    // itself it may be named: the token has come back to where it was given
    let back = Given {
        groups: &["files"],
        via: &[&l.n.identity.peer_id],
        ..due()
    };
    let r = renew(9, grant(&m.root, &guest, back)).await;
    assert_eq!(said(&r), "ok");
    for (who, b) in [(&guest, &direct), (&other, &chained)] {
        assert_eq!(l.add(who, b), "duplicate", "it counts as shown");
    }
    assert_eq!(l.lose(&h.peer).await, 2);
    let via: Vec<_> = l.records().into_iter().map(|r| r.via).collect();
    assert_eq!(via, [[m.peer.0.clone()]]);
    for (who, b) in [(&guest, &direct), (&other, &chained)] {
        assert_eq!(l.add(who, b), "revoked");
    }
    // both hear of the loss, although their tokens are gone
    let gone = load_invite_devices(&l.dir.0).gone;
    for who in [&guest, &other] {
        assert!(gone.contains(&(who.0.clone(), h.peer.0.clone())));
    }
    // and nothing is renewed any more that rests on H
    let over_m = Given {
        via: &[&h.peer],
        ..due()
    };
    let r = renew(10, grant(&m.root, &other, over_m)).await;
    assert_eq!(said(&r), NONE);
    // nobody can say which of them the thief made: he has the root of H
    let thief = peer(66);
    let made = grant(&h.root, &thief, Given::default());
    assert_eq!(l.add(&thief, &made), "root");
}

// A record that names fewer devices than the token would stay when one of the others is lost.
#[tokio::test]
async fn a_renewed_token_names_every_device_it_rests_on() {
    let l = host(1);
    let d = devices(&l, &[2, 3]);
    let (h, m) = (&d[0], &d[1]);
    let guest = peer(9);
    let first = l.show(&guest, &grant(&m.root, &guest, due()));
    let first = l.renew(9, &first).await.unwrap();
    let over_h = Given {
        via: &[&h.peer],
        ..due()
    };
    let second = l.show(&guest, &grant(&m.root, &guest, over_h));
    let second = l.renew(9, &second).await.unwrap();
    l.lose(&h.peer).await;
    assert_eq!(l.add(&guest, &first), "duplicate", "rests on M");
    assert_eq!(l.add(&guest, &second), "revoked", "rests on M and H");
}

#[tokio::test]
async fn a_caller_gets_at_most_8_different_renewals_per_own_device() {
    let groups: Vec<String> = (0..9).map(|i| format!("g{i}")).collect();
    let groups: Vec<&str> = groups.iter().map(String::as_str).collect();
    let l = host_with(1, Profile::Classic, &groups);
    let h = devices(&l, &[2]).remove(0);
    let b = peer(9);
    for (i, g) in groups.iter().enumerate() {
        let one = Given {
            groups: &[g],
            ..due()
        };
        let r = l.show(&b, &grant(&h.root, &b, one));
        let want = if i < 8 { "ok" } else { NONE };
        assert_eq!(said(&l.renew(9, &r).await), want, "{g}");
        l.forget(&b);
    }
}

#[test]
fn records_name_the_devices_they_were_renewed_for_at_most_16() {
    let r = InviteRecord {
        code_hash: invite_code_hash(&[0; INVITE_CODE_LEN]).to_vec(),
        groups: names(&["chat"]),
        uses: 0,
        expires: 1,
        valid_s: INVITE_VALID_S.0,
        flags: INVITE_MUTUAL,
        anywhere: true,
        created: 1,
        label: None,
        net: None,
        redeemed: vec![],
        via: vec![peer(1).0, peer_of(2, Profile::Pq).0],
    };
    let raw = encode_invite_record(&r);
    assert_eq!(decode_invite_record(&raw), Some(r.clone()));
    // the list is there only if it names somebody, so an older record reads as before
    let Value::Array(all) = decode_value(&raw).unwrap() else {
        panic!()
    };
    assert_eq!(all.len(), 12);
    let without = InviteRecord {
        via: vec![],
        ..r.clone()
    };
    let raw = encode_invite_record(&without);
    let Value::Array(short) = decode_value(&raw).unwrap() else {
        panic!()
    };
    assert_eq!(short, all[..11]);
    assert_eq!(decode_invite_record(&raw), Some(without));
    let ids = |n: usize| vec![Value::Bytes(peer(1).0); n];
    let with = |via: Value| {
        let mut v = short.clone();
        v.push(via);
        decode_invite_record(&encode_value(&Value::Array(v)).unwrap())
    };
    assert!(with(Value::Array(ids(MAX_INVITE_DEVICES))).is_some());
    for bad in [
        Value::Array(vec![]),
        Value::Array(ids(MAX_INVITE_DEVICES + 1)),
        Value::Array(vec![Value::Bytes(vec![0; 3])]),
        Value::Null,
    ] {
        assert_eq!(with(bad.clone()), None, "{bad:?}");
    }
}
