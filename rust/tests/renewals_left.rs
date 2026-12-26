//! What stays of renewals the ring no longer has (SPEC 2.6): the exclusions in `KeyRing.left`, how many,
//! and what a full renewal says about them. Same cases in js/src/renewals.test.ts.

use alligator::issue::{Root, create_root};
use alligator::*;

const NOW: u64 = 1_800_000_000_000;
const DAY: u64 = 86_400_000;

fn classic(seed: &[u8]) -> Root {
    create_root(seed, Profile::Classic).unwrap()
}

fn no_change() -> RenewalChange {
    RenewalChange::default()
}

/// Made-up peers by number.
fn made(i: usize) -> Vec<u8> {
    [[(i >> 8) as u8; 17], [i as u8; 17]].concat()
}

fn some(from: usize, count: usize) -> Vec<Vec<u8>> {
    (from..from + count).map(made).collect()
}

fn out(ids: Vec<Vec<u8>>) -> RenewalChange {
    RenewalChange {
        out: ids,
        ..Default::default()
    }
}

/// Makes a renewal with what `of` knows and hands it to `to`.
fn say(of: &KeyRing, to: &mut KeyRing, seed: u8, now: u64, c: &RenewalChange) -> RenewalEntry {
    let root = classic(&[seed; 32]);
    let (e, key) = make_renewal(of, &RenewalSigner::Root(&root), now, c, None).unwrap();
    let got = take_renewal(to, &e, &[key], now, |_, _| Some(Default::default()));
    assert_eq!(got, TakeResult::Ok);
    e
}

/// The same by somebody who knows no other renewal.
fn alone(to: &mut KeyRing, seed: u8, now: u64, ids: Vec<Vec<u8>>) {
    say(&create_key_ring("start"), to, seed, now, &out(ids));
}

fn root_of(seed: u8) -> Vec<u8> {
    classic(&[seed; 32]).root_id
}

#[test]
fn of_one_signer_at_most_1000_exclusions_are_left_first_those_said_last() {
    let mut r = create_key_ring("start");
    alone(&mut r, 0x21, NOW, some(0, 600));
    alone(&mut r, 0x21, NOW + 1, some(600, 600));
    let of = r.clone();
    let e = say(&of, &mut r, 7, NOW + 10, &out(vec![root_of(0x21)]));
    let left: Vec<_> = r.left.iter().map(|l| l.marks.len()).collect();
    assert_eq!((r.renewals.len(), left), (1, vec![1000]));
    let gone = |ids: Vec<Vec<u8>>| ids.iter().filter(|p| is_excluded(&r, p)).count();
    assert_eq!(gone(some(600, 600)), 600, "the last renewal in full");
    assert_eq!(gone(some(0, 600)), 400);
    assert_eq!(verify_renewal(&e).unwrap().marks.len(), MAX_RENEWAL_MARKS);
    let again = decode_key_ring(&encode_key_ring(&r).unwrap(), "start").unwrap();
    assert_eq!(again.left, r.left);
    // the own words of the signers stay, although the copies are newer
    let mark = |i: usize| LeftMark {
        who: renewal_mark(&made(5000 + i)),
        at: if i >= 600 { NOW - 1000 } else { NOW },
        own: i >= 600,
    };
    let by = renewal_mark(&root_of(0x22));
    let marks = (0..1200).map(mark).collect();
    r.left = vec![LeftMarks { by, marks }];
    let of = r.clone();
    say(&of, &mut r, 7, NOW + 20, &no_change());
    let row = &r.left.iter().find(|l| l.by == by).unwrap().marks;
    let own = row.iter().filter(|m| m.own).count();
    assert_eq!((row.len(), own), (1000, 600));
}

#[test]
fn own_words_that_are_left_stay_although_1000_newer_copies_leave_later() {
    let mut r = create_key_ring("start");
    let by = renewal_mark(&root_of(0x22));
    let own = |i: usize| LeftMark {
        who: renewal_mark(&made(5000 + i)),
        at: NOW - 1000,
        own: true,
    };
    let marks = (0..600).map(own).collect();
    r.left = vec![LeftMarks { by, marks }];
    let mut src = create_key_ring("start");
    alone(&mut src, 0x21, NOW, some(0, 1000));
    let e = say(&src, &mut r, 0x22, NOW + 1, &no_change());
    let copies = verify_renewal(&e).unwrap().marks;
    assert_eq!(copies.iter().filter(|m| !m.own).count(), 1000);
    let of = r.clone();
    say(&of, &mut r, 7, NOW + 10, &out(vec![root_of(0x22)]));
    let counts = (r.renewals.len(), r.left.len());
    assert_eq!(counts, (1, 1), "the renewal with the copies has left");
    let row = &r.left[0].marks;
    let own = row.iter().filter(|m| m.own).count();
    assert_eq!((row.len(), own), (1000, 600));
}

/// Whoever signs would say it, though.
#[test]
fn what_is_only_left_of_others_is_not_missing_in_the_renewals() {
    let mut r = create_key_ring("start");
    alone(&mut r, 7, NOW, some(1, 1));
    let marks = vec![LeftMark {
        who: renewal_mark(&made(2)),
        at: NOW,
        own: true,
    }];
    let by = renewal_mark(&made(9));
    r.left = vec![LeftMarks { by, marks }];
    let all: Vec<_> = r.renewals.iter().map(|x| &x.renewal).collect();
    assert!(say_all(&r, &all, NOW, None));
    let root = classic(&[7; 32]);
    assert!(!say_all(&r, &all, NOW, Some(&RenewalSigner::Root(&root))));
}

#[test]
fn the_key_of_a_thief_goes_with_its_renewal() {
    let mut r = create_key_ring("start");
    alone(&mut r, 0x21, NOW, vec![]);
    let of = create_key_ring("start");
    say(&of, &mut r, 7, NOW + 1, &out(vec![root_of(0x21)]));
    let newest = ring_keys(&r)[0].id;
    let keys: Vec<_> = r.keys.keys().copied().collect();
    assert_eq!(keys, [newest]);
    let thief = classic(&[0x21; 32]);
    let e = make_renewal(
        &r,
        &RenewalSigner::Root(&thief),
        NOW,
        &out(some(0, 1000)),
        None,
    );
    let e = e.unwrap_err();
    assert!(e.message.contains("at most 1000"), "{}", e.message);
    // without its own readmission they fit
    let of = create_key_ring("start");
    make_renewal(
        &of,
        &RenewalSigner::Root(&thief),
        NOW,
        &out(some(0, 1000)),
        None,
    )
    .unwrap();
}

#[test]
fn what_is_left_is_at_most_16000_exclusions_everybody_may_keep_equally_many() {
    let mut r = create_key_ring("start");
    alone(&mut r, 0x21, NOW, vec![]);
    let mark = |i: usize, at: u64| LeftMark {
        who: renewal_mark(&made(i)),
        at,
        own: true,
    };
    // 17 have excluded 1000 each, the later ones with the smaller number, and one only two
    let row = |i: usize| match i {
        5 => vec![mark(5, NOW - 5000), mark(6, NOW - 6000)],
        _ => (0..1000)
            .map(|k| mark(1000 * (i + 1) + k, NOW - k as u64))
            .collect(),
    };
    let by = |i: usize| renewal_mark(&made(100 + i));
    let left = (0..18).map(|i| LeftMarks {
        by: by(i),
        marks: row(i),
    });
    r.left = left.collect();
    let of = r.clone();
    let e = say(&of, &mut r, 7, NOW, &no_change());
    let count = |i: usize| r.left.iter().find(|l| l.by == by(i)).unwrap().marks.len();
    let counts = (r.left.len(), count(5), count(0), count(17));
    assert_eq!(counts, (18, 2, 941, 941), "17 * 941 + 2 = 15999");
    assert!(is_excluded(&r, &made(5)) && is_excluded(&r, &made(6)));
    let own: Vec<_> = verify_renewal(&e).unwrap().marks;
    let gone = |k: usize| {
        let who = renewal_mark(&made(1000 + k));
        is_marked_out(&r, &who) && own.iter().all(|m| m.who != who)
    };
    assert!(gone(940) && !gone(941), "the latest stay");
    let again = decode_key_ring(&encode_key_ring(&r).unwrap(), "start").unwrap();
    assert_eq!(again.left, r.left);
}

#[test]
fn a_full_renewal_is_only_a_reason_if_its_signer_did_not_know_who_says_more() {
    let (mut r, mut other) = (create_key_ring("start"), create_key_ring("start"));
    alone(&mut r, 0x21, NOW, some(0, 700));
    alone(&mut r, 0x22, NOW + 1, some(700, 700));
    assert!(misses_exclusion(&r, NOW), "two that do not know each other");
    // one that knows both cannot name all 1400: that is enough
    let of = r.clone();
    say(&of, &mut r, 7, NOW + 10, &no_change());
    assert!(!misses_exclusion(&r, NOW + 10));
    let what = "nor once the keys of the others no longer apply";
    assert!(!misses_exclusion(&r, NOW + 100 * DAY), "{what}");
    let of = other.clone();
    let late = say(&of, &mut other, 7, NOW + 5, &out(some(5000, 1)));
    let keys: Vec<String> = other.keys.values().map(|k| k.key.clone()).collect();
    let got = take_renewal(&mut r, &late, &keys, NOW + 20, |_, _| {
        Some(Default::default())
    });
    assert_eq!(got, TakeResult::Ok);
    assert!(misses_exclusion(&r, NOW + 20));
    let what = "a new one would not name its key any more either";
    assert!(!misses_exclusion(&r, NOW + 100 * DAY), "{what}");
    let of = r.clone();
    say(&of, &mut r, 7, NOW + 30, &no_change());
    assert!(!misses_exclusion(&r, NOW + 30));
    assert!(is_excluded(&r, &made(5000)));
}

/// Also if it would be its turn now, because somebody has signed again without a new key and copied it.
#[test]
fn a_full_renewal_what_its_signer_knew_and_left_out_is_no_reason() {
    let (mut r, mut other) = (create_key_ring("start"), create_key_ring("start"));
    let of = create_key_ring("start");
    for (seed, now, ids) in [(0x23, NOW - 5, vec![]), (0x22, NOW, some(0, 400))] {
        let root = classic(&[seed; 32]);
        let signer = RenewalSigner::Root(&root);
        let (e, key) = make_renewal(&of, &signer, now, &out(ids), None).unwrap();
        for ring in [&mut r, &mut other] {
            let trust = Some(Default::default());
            let got = take_renewal(ring, &e, std::slice::from_ref(&key), NOW, |_, _| trust);
            assert_eq!(got, TakeResult::Ok);
        }
    }
    alone(&mut r, 0x22, NOW + 1, some(1000, 700));
    alone(&mut r, 0x21, NOW + 2, some(2000, 700));
    let early = renewal_mark(&made(0));
    let has = |marks: &[RenewalMark]| marks.iter().any(|m| m.who == early);
    let of = r.clone();
    let full = verify_renewal(&say(&of, &mut r, 7, NOW + 10, &no_change())).unwrap();
    let state = (
        full.marks.len(),
        has(&full.marks),
        is_excluded(&r, &made(0)),
    );
    assert_eq!(state, (1000, false, true), "full, without the early ones");
    // somebody else says it as well, with a key the full one names: its signer knew
    let root = classic(&[0x23; 32]);
    let again = resign_renewal(&other, &RenewalSigner::Root(&root), NOW + 3).unwrap();
    let got = take_renewal(&mut r, &again, &[], NOW + 20, |_, _| {
        Some(Default::default())
    });
    assert_eq!(got, TakeResult::Ok);
    assert!(!misses_exclusion(&r, NOW + 20));
    let of = r.clone();
    let next = verify_renewal(&say(&of, &mut r, 7, NOW + 30, &no_change())).unwrap();
    assert!(has(&next.marks), "the next renewal names it");
}

#[test]
fn excluded_and_readmitted_at_the_same_time_is_excluded_later_it_counts_again() {
    let (of, mut r) = (create_key_ring("start"), create_key_ring("start"));
    let nine = root_of(0x29);
    let back = |ids: Vec<Vec<u8>>, out| RenewalChange {
        out,
        back: ids,
        ..no_change()
    };
    let first = back(vec![made(2)], vec![made(1)]);
    say(&of, &mut r, 0x29, NOW - 10, &first);
    say(&of, &mut r, 0x21, NOW, &back(vec![nine.clone()], vec![]));
    say(&of, &mut r, 0x22, NOW, &out(vec![nine.clone()]));
    let left: Vec<_> = r.left.iter().map(|l| l.marks.len()).collect();
    let state = (is_excluded(&r, &nine), r.renewals.len(), left);
    assert_eq!(state, (true, 2, vec![1]));
    // what is taken last stays in any case
    say(&of, &mut r, 0x29, NOW + 1, &no_change());
    say(
        &of,
        &mut r,
        0x21,
        NOW + 2,
        &back(vec![nine.clone()], vec![]),
    );
    say(&of, &mut r, 0x29, NOW + 3, &no_change());
    assert_eq!((is_excluded(&r, &nine), r.renewals.len()), (false, 5));
}

#[test]
fn the_own_word_of_a_signer_stays_although_its_later_renewal_has_it_as_a_copy() {
    let [mut r, mut second, mut third] = [(); 3].map(|_| create_key_ring("start"));
    let one = classic(&[0x21; 32]);
    let signer = RenewalSigner::Root(&one);
    let change = out(vec![made(72)]);
    let (first, key) = make_renewal(&r, &signer, NOW, &change, None).unwrap();
    for ring in [&mut r, &mut second] {
        let trust = Some(Default::default());
        let got = take_renewal(ring, &first, std::slice::from_ref(&key), NOW, |_, _| trust);
        assert_eq!(got, TakeResult::Ok);
    }
    let root = classic(&[0x22; 32]);
    let signer = RenewalSigner::Root(&root);
    let (e, key) = make_renewal(&second, &signer, NOW + 1, &no_change(), None).unwrap();
    // with the keys of both
    let keys: Vec<String> = second.keys.values().map(|k| k.key.clone()).collect();
    let keys = [vec![key], keys].concat();
    let got = take_renewal(&mut third, &e, &keys, NOW + 1, |_, _| {
        Some(Default::default())
    });
    assert_eq!(got, TakeResult::Ok);
    // it no longer knows that the word is its own, e.g. after its folder was lost
    say(&third, &mut r, 0x21, NOW + 2, &no_change());
    let who = renewal_mark(&made(72));
    let copy = RenewalMark {
        who,
        at: NOW,
        out: true,
        own: false,
    };
    let marks: Vec<_> = r.renewals.iter().map(|x| &x.renewal.marks[..]).collect();
    assert_eq!(marks, [[copy]]);
    let own = LeftMark {
        who,
        at: NOW,
        own: true,
    };
    let by = renewal_mark(&one.root_id);
    let marks = vec![own];
    assert_eq!(r.left, [LeftMarks { by, marks }]);
}

/// A stolen device that nobody has reported yet can neither push out what others have said with many
/// renewals nor with many invented exclusions, also not with signers it has made up itself.
#[test]
fn a_thief_cannot_make_the_others_forget_an_exclusion() {
    let (owner, device, thief) = (1, 2, 3);
    let honest = some(7, 3);
    // renewals, exclusions in each, and whether each one has a signer of its own
    let floods = [
        (16, 1, false),
        (40, 1, false),
        (1, 1000, false),
        (32, 1, true),
        (100, 1, true),
        (40, 1000, true),
    ];
    for flood in floods {
        let (renewals, marks, invented) = flood;
        let mut r = create_key_ring("start");
        let of = r.clone();
        say(&of, &mut r, device, NOW, &out(honest.clone()));
        for i in 0..renewals {
            let (at, ids) = (NOW + 1 + i as u64, some(1000 * (i + 1), marks));
            if !invented {
                alone(&mut r, thief, at, ids);
                continue;
            }
            let root = classic(&[[(i + 1) as u8; 16], [77; 16]].concat());
            let of = create_key_ring("start");
            let signer = RenewalSigner::Root(&root);
            let (e, key) = make_renewal(&of, &signer, at, &out(ids), None).unwrap();
            let trust = RenewalTrust {
                by: vec![renewal_mark(&root_of(thief))],
                firm: vec![],
            };
            take_renewal(&mut r, &e, &[key], at, |_, _| Some(trust));
        }
        let out_still = |r: &KeyRing| honest.iter().all(|p| is_excluded(r, p));
        assert!(out_still(&r), "{flood:?}");
        assert!(r.renewals.len() <= MAX_RENEWALS);
        for (now, lost) in [(NOW + 1000, thief), (NOW + 2000, device)] {
            let of = r.clone();
            say(&of, &mut r, owner, now, &out(vec![root_of(lost)]));
            assert!(out_still(&r), "{flood:?}, {lost} is lost");
        }
        // also for somebody who hears only of the last renewal
        let last: Vec<_> = r.renewals[0]
            .renewal
            .marks
            .iter()
            .filter(|m| m.out)
            .collect();
        let names = |p: &Vec<u8>| last.iter().any(|m| m.who == renewal_mark(p));
        assert!(honest.iter().all(names), "{flood:?}");
        assert!(encode_key_ring(&r).is_ok_and(|b| decode_key_ring(&b, "start").is_ok()));
    }
}
