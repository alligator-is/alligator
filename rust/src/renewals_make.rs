//! New renewals of the network key (SPEC 2.6): what they name, and when one more is needed. Same
//! behaviour as js/src/renewals.ts and go/renewals_ring.go.

use crate::app_key::new_app_key;
use crate::issue::IssueError;
use crate::renewals::{
    KeyRing, MAX_RENEWAL_FUTURE_MS, MAX_RENEWAL_KEYS, MAX_RENEWAL_MARKS, RENEWAL_FAST_MS,
    RENEWAL_SPREAD_MS, Renewal, RenewalEntry, RenewalKey, RenewalMark, RenewalSigner, app_key_id,
    err, renewal_mark, sign_renewal, signer_id,
};
use crate::renewals_ring::{
    Since, counting, exclusions, in_order, is_excluded, key_in_use, live_keys, mark_counts,
    merged_keys, payloads, raise, ring_keys, ring_marks, said_by, still_out, words_of,
};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};

/// What a new renewal changes: `fast` after a theft, peer IDs or root IDs to exclude and to readmit.
/// `firm` as in [`RenewalTrust`](crate::renewals::RenewalTrust).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RenewalChange {
    pub fast: bool,
    pub out: Vec<Vec<u8>>,
    pub back: Vec<Vec<u8>>,
    pub firm: Vec<Vec<u8>>,
}

/// The keys that fit into a renewal, newest first. The one in use is always among them: whoever
/// only gets this renewal would switch at once otherwise.
fn fitting(r: &KeyRing, now: u64, max: usize) -> Vec<RenewalKey> {
    let mut keys = live_keys(r, now, ring_keys(r), r.last);
    let used = key_in_use(&keys, now, r.last);
    if let Some(i) = keys.iter().position(|k| Some(*k) == used)
        && i >= max
    {
        keys.swap(max - 1, i);
    }
    keys.truncate(max);
    keys.into_iter().map(|k| k.0).collect()
}

/// May the key be renewed now on request? Not while so many new keys are still to come that they
/// no longer fit into a renewal together with the one in use. Who is to be excluded does not wait for
/// that.
pub fn room_for_renewal(r: &KeyRing, now: u64) -> bool {
    ring_keys(r).iter().filter(|k| k.from > now).count() <= MAX_RENEWAL_KEYS - 2
}

/// Time of the next renewal: now, but later than everything the ring already names.
pub(crate) fn next_at(r: &KeyRing, now: u64) -> u64 {
    let left = r.left.iter().flat_map(|l| &l.marks).map(|m| m.at);
    let named = payloads(r).map(|x| x.at).chain(left);
    let named = named.chain(r.last.map(|k| k.seq));
    named.map(|at| at.saturating_add(1)).fold(now, u64::max)
}

/// The time of the last renewal, if it is from the future: no other one is possible until then.
pub fn from_future(r: &KeyRing, now: u64) -> Option<u64> {
    let at = next_at(r, now);
    (at > now.saturating_add(MAX_RENEWAL_FUTURE_MS)).then_some(at.saturating_sub(1))
}

/// The time for a new renewal. If the ring names one more than 5 minutes ahead, nobody would take a
/// later one now, this node neither: its clock is slow, or somebody has renewed with one that was
/// fast.
fn new_at(r: &KeyRing, now: u64) -> Result<u64, IssueError> {
    match from_future(r, now) {
        Some(_) => Err(err(
            "renewal",
            "the last renewal is from the future: a clock is wrong",
        )),
        None => Ok(next_at(r, now)),
    }
}

/// Did somebody make the newest key that still applies without knowing an exclusion the ring has? Then the excluded
/// peer may have got it, and only one more renewal helps (PLANUNG GS5): two have renewed at the same
/// time. A full renewal cannot name everybody: there it is only a reason if a new one would name the
/// peer, and if its signer did not know of it: no renewal of the ring says so, or only one whose own
/// key it does not name either.
pub fn misses_exclusion(r: &KeyRing, now: u64) -> bool {
    let Some((RenewalKey { id: newest, .. }, _)) =
        live_keys(r, now, ring_keys(r), r.last).first().copied()
    else {
        return false;
    };
    let mut out = ring_marks(r);
    out.retain(|m| m.out && mark_counts(m.at, now));
    let said: Vec<Since> = payloads(r)
        .map(|x| said_by([x].into_iter(), true))
        .collect();
    let named: HashSet<_> = named_keys(r, now).iter().map(|k| k.id).collect();
    payloads(r).zip(&said).any(|(x, own)| {
        let names = |id: &[u8; 16]| x.keys.iter().any(|k| k.id == *id);
        if !names(&newest) {
            return false;
        }
        let mut lacks = out.iter().filter(|m| !own.contains_key(&m.who));
        if x.marks.len() < MAX_RENEWAL_MARKS {
            return lacks.next().is_some();
        }
        let would = in_turn(r, out.clone());
        let would = would.iter().take(MAX_RENEWAL_MARKS).map(|m| m.who);
        let would: HashSet<_> = would.collect();
        let unknown = |y: &Renewal| named.contains(&y.keys[0].id) && !names(&y.keys[0].id);
        lacks.any(|m| {
            let mut by = payloads(r)
                .zip(&said)
                .filter(|(_, out)| out.contains_key(&m.who))
                .peekable();
            would.contains(&m.who) && (by.peek().is_none() || by.any(|(y, _)| unknown(y)))
        })
    })
}

/// The marks a renewal of `signer` has besides `more`, its changes: every exclusion the ring has
/// heard of, but a readmission only if it was its own. A copy would outlive the word of the one it is
/// from: if a thief has readmitted itself in advance, the copy of an honest node would undo the
/// exclusion that follows. Whoever is excluded in the same renewal no longer counts: whom they had
/// readmitted is out again. What the signer has excluded itself stays its own word, unless it has
/// readmitted them since.
fn passed_on(
    r: &KeyRing,
    now: u64,
    signer: &[u8],
    more: Vec<RenewalMark>,
    firm: &[Vec<u8>],
) -> Vec<RenewalMark> {
    let mut out = exclusions(r);
    let changes: Vec<_> = more.iter().filter(|m| m.out).collect();
    for m in &changes {
        raise(&mut out, m.who, m.at);
    }
    let good = match changes.is_empty() {
        true => vec![true; r.renewals.len()],
        false => counting(&r.renewals, &out, &[&[signer.to_vec()], firm].concat()),
    };
    let good = payloads(r)
        .zip(good)
        .filter(|(_, good)| *good)
        .map(|(x, _)| x);
    let back = said_by(good.clone(), false);
    let own = said_by(good.filter(|x| x.signer == signer), false);
    let named: HashSet<_> = more.iter().map(|m| m.who).collect();
    let goes = |who: &[u8; 16], at: u64| mark_counts(at, now) && !named.contains(who);
    let words = words_of(r).remove(&renewal_mark(signer));
    let words = words.unwrap_or_default();
    let is_own = |who: &[u8; 16]| {
        let since = own.get(who).copied().unwrap_or(0);
        words.get(who).is_some_and(|(at, own)| *own && *at >= since)
    };
    let mut mine = own.clone();
    mine.retain(|who, at| goes(who, *at) && *at > out.get(who).copied().unwrap_or(0));
    let mut still = still_out(out, &back);
    still.retain(|who, at| goes(who, *at));
    let mark = |(who, at): (&[u8; 16], &u64), out, own| RenewalMark {
        who: *who,
        at: *at,
        out,
        own,
    };
    let still = still.iter().map(|m| mark(m, true, is_own(m.0)));
    let mine = mine.iter().map(|m| mark(m, false, true));
    let mut all = more;
    all.extend(in_turn(r, still.collect()));
    all.extend(latest(mine.collect()));
    all.truncate(MAX_RENEWAL_MARKS);
    all.sort_by_key(|m| m.who);
    all
}

/// Newest first.
fn latest(mut ms: Vec<RenewalMark>) -> Vec<RenewalMark> {
    ms.sort_by_key(|m| (Reverse(m.at), m.who));
    ms
}

/// Exclusions in the order in which they go into a renewal if there are too many: the first one that
/// is here because of each peer, then the second one of each, and so on; for each peer first the own
/// words of the signers, then what they have copied, always the latest first. So a thief who excludes
/// 1000 invented ones does not push out those of the others, also if nobody here knows any more who
/// has said them first.
fn in_turn(r: &KeyRing, ms: Vec<RenewalMark>) -> Vec<RenewalMark> {
    let wanted: HashSet<_> = ms.iter().map(|m| m.who).collect();
    let mut turn: HashMap<[u8; 16], usize> = HashMap::new();
    for mut said in words_of(r).into_values() {
        said.retain(|who, _| wanted.contains(who));
        for (i, m) in in_order(&said).iter().enumerate() {
            let first = turn.entry(m.who).or_insert(i);
            *first = i.min(*first);
        }
    }
    let mut all = latest(ms);
    all.sort_by_key(|m| turn.get(&m.who).copied().unwrap_or(usize::MAX));
    all
}

/// The marks of the change. Whoever signs counts again itself: otherwise the new renewal would say
/// that its own signer is excluded.
fn own_marks(r: &KeyRing, signer: &[u8], at: u64, c: &RenewalChange) -> Vec<RenewalMark> {
    let own = Some(signer).filter(|id| is_excluded(r, id));
    let back = own.into_iter().chain(c.back.iter().map(Vec::as_slice));
    let back = back.map(|id| (renewal_mark(id), false));
    let all = back.chain(c.out.iter().map(|id| (renewal_mark(id), true)));
    let mut marks: Vec<RenewalMark> = Vec::new();
    let mut place = HashMap::new();
    for (who, out) in all {
        let i = *place.entry(who).or_insert(marks.len());
        match marks.get_mut(i) {
            Some(m) => m.out = out,
            None => marks.push(RenewalMark {
                who,
                at,
                out,
                own: true,
            }),
        }
    }
    marks
}

/// Makes a renewal with a new key, which takes over after 7 days, `fast` after 1 hour, and names
/// all keys and exclusions the ring still knows, and the own readmissions; returns it with that key.
/// Changes nothing itself: the caller takes it over with [`take_renewal`]. `key` only for test
/// vectors, `None` is a new random one.
pub fn make_renewal(
    r: &KeyRing,
    signer: &RenewalSigner,
    now: u64,
    c: &RenewalChange,
    key: Option<String>,
) -> Result<(RenewalEntry, String), IssueError> {
    let (at, id) = (new_at(r, now)?, signer_id(signer));
    let marks = own_marks(r, id, at, c);
    if marks.len() > MAX_RENEWAL_MARKS {
        let text = format!("at most {MAX_RENEWAL_MARKS} exclusions and readmissions at once");
        return Err(err("renewal", text));
    }
    let key = key.unwrap_or_else(new_app_key);
    let wait = if c.fast {
        RENEWAL_FAST_MS
    } else {
        RENEWAL_SPREAD_MS
    };
    let mut keys = vec![RenewalKey {
        id: app_key_id(&key),
        seq: at,
        from: at.saturating_add(wait),
    }];
    keys.extend(fitting(r, now, MAX_RENEWAL_KEYS - 1));
    let marks = passed_on(r, now, id, marks, &c.firm);
    let entry = sign_renewal(signer, at, keys, marks)?;
    Ok((entry, key))
}

/// Signs what the ring already says once more, without a new key: when the token of the last
/// signer runs out.
pub fn resign_renewal(
    r: &KeyRing,
    signer: &RenewalSigner,
    now: u64,
) -> Result<RenewalEntry, IssueError> {
    let (at, id) = (new_at(r, now)?, signer_id(signer));
    let marks = passed_on(r, now, id, own_marks(r, id, at, &Default::default()), &[]);
    sign_renewal(signer, at, named_keys(r, now), marks)
}

fn named_keys(r: &KeyRing, now: u64) -> Vec<RenewalKey> {
    fitting(r, now, MAX_RENEWAL_KEYS)
}

/// Do these renewals of the ring say everything [`resign_renewal`] of this signer would say now?
/// Without a signer: do they say all keys and exclusions that the renewals of the ring say?
pub fn say_all(r: &KeyRing, by: &[&Renewal], now: u64, signer: Option<&RenewalSigner>) -> bool {
    let by = || by.iter().copied();
    let keys = merged_keys(by());
    let (out, back) = (said_by(by(), true), said_by(by(), false));
    let marks = match signer {
        Some(s) => passed_on(r, now, signer_id(s), vec![], &[]),
        None => {
            let said = said_by(payloads(r), true);
            let mut marks = ring_marks(r);
            // what is only left of others does not matter here
            marks.retain_mut(|m| match said.get(&m.who) {
                Some(at) if m.out => {
                    m.at = *at;
                    true
                }
                _ => false,
            });
            marks
        }
    };
    let says = |m: &RenewalMark| {
        let side = if m.out { &out } else { &back };
        side.get(&m.who).is_some_and(|at| *at >= m.at)
    };
    named_keys(r, now).iter().all(|k| keys.contains(k)) && marks.iter().all(says)
}
