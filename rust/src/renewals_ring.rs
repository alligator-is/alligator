//! The ring of network keys a node knows (SPEC 2.6): which keys apply, who is excluded, whose word
//! counts, and taking over renewals. Same behaviour as js/src/renewals.ts and go/renewals_ring.go.

use crate::renewals::{
    HeldKey, KeyRing, KnownRenewal, LeftMark, LeftMarks, MAX_LEFT_MARKS, MAX_RENEWAL_FUTURE_MS,
    MAX_RENEWAL_MARKS, MAX_RENEWALS, RENEWAL_GRACE_MS, RENEWAL_MARK_KEEP_MS, Renewal, RenewalEntry,
    RenewalKey, RenewalMark, RenewalTrust, app_key_id, encode_key_ring, newer_first, renewal_mark,
    verify_renewal,
};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};

/// The ring of a node without renewals: only the `appKey` of its settings.
pub fn create_key_ring(start: &str) -> KeyRing {
    KeyRing {
        start: start.into(),
        renewals: Vec::new(),
        keys: HashMap::new(),
        left: Vec::new(),
        last: None,
    }
}

/// The key with this ID, if the node has it.
pub fn ring_key<'a>(r: &'a KeyRing, id: &[u8; 16]) -> Option<&'a str> {
    let start = || (app_key_id(&r.start) == *id).then_some(r.start.as_str());
    r.keys.get(id).map(|k| k.key.as_str()).or_else(start)
}

/// Remembers what counts most for each ID; false if that is known already.
pub(crate) fn raise<T: Ord>(all: &mut HashMap<[u8; 16], T>, id: [u8; 16], x: T) -> bool {
    if all.get(&id).is_some_and(|old| *old >= x) {
        return false;
    }
    all.insert(id, x);
    true
}

/// All keys named in the renewals, newest first; for one ID the highest `(seq, from)` counts.
/// Without renewals the start key.
pub fn ring_keys(r: &KeyRing) -> Vec<RenewalKey> {
    if r.renewals.is_empty() {
        return vec![RenewalKey {
            id: app_key_id(&r.start),
            seq: 0,
            from: 0,
        }];
    }
    merged_keys(r.renewals.iter().map(|x| &x.renewal))
}

pub(crate) fn merged_keys<'a>(rs: impl Iterator<Item = &'a Renewal>) -> Vec<RenewalKey> {
    let mut all = HashMap::new();
    for k in rs.flat_map(|x| &x.keys) {
        raise(&mut all, k.id, (k.seq, k.from));
    }
    let mut keys: Vec<_> = all
        .into_iter()
        .map(|(id, (seq, from))| RenewalKey { id, seq, from })
        .collect();
    keys.sort_by(newer_first);
    keys
}

/// Peers or roots as [`renewal_mark`], and since when.
pub(crate) type Since = HashMap<[u8; 16], u64>;

/// The payloads of all renewals of the ring.
pub(crate) fn payloads(r: &KeyRing) -> impl Iterator<Item = &Renewal> + Clone {
    r.renewals.iter().map(|x| &x.renewal)
}

/// When the newest renewal was signed.
fn newest_at(r: &KeyRing) -> u64 {
    payloads(r).map(|x| x.at).max().unwrap_or(0)
}

/// Marks that are this old at `now` no longer count: a renewal signed then leaves them out.
pub(crate) fn mark_counts(at: u64, now: u64) -> bool {
    at.saturating_add(RENEWAL_MARK_KEEP_MS) > now
}

/// Everybody whom one of these renewals excludes, or readmits, and since when at the latest.
pub(crate) fn said_by<'a>(rs: impl Iterator<Item = &'a Renewal>, out: bool) -> Since {
    let mut all = Since::new();
    for m in rs.flat_map(|x| &x.marks).filter(|m| m.out == out) {
        raise(&mut all, m.who, m.at);
    }
    all
}

/// Every exclusion the ring has heard of, whoever has said it and whether that one still counts.
pub(crate) fn exclusions(r: &KeyRing) -> Since {
    let mut all = said_by(payloads(r), true);
    for m in r.left.iter().flat_map(|l| &l.marks) {
        raise(&mut all, m.who, m.at);
    }
    let newest = newest_at(r);
    all.retain(|_, at| mark_counts(*at, newest));
    all
}

/// Who is excluded now: no later readmission, and at the same time the exclusion counts.
pub(crate) fn still_out(mut out: Since, back: &Since) -> Since {
    out.retain(|who, at| back.get(who).is_none_or(|b| *at >= *b));
    out
}

/// Who is excluded and who readmitted: for one peer the latest counts, at the same time the
/// exclusion. `own` is not set here.
pub fn ring_marks(r: &KeyRing) -> Vec<RenewalMark> {
    let mut back = said_by(payloads(r), false);
    let out = still_out(exclusions(r), &back);
    let newest = newest_at(r);
    back.retain(|who, at| mark_counts(*at, newest) && !out.contains_key(who));
    let marks = |all: Since, out| {
        let own = false;
        all.into_iter()
            .map(move |(who, at)| RenewalMark { who, at, out, own })
    };
    let mut all: Vec<_> = marks(back, false).chain(marks(out, true)).collect();
    all.sort_by_key(|m| m.who);
    all
}

/// Is this peer or root excluded?
pub fn is_excluded(r: &KeyRing, id: &[u8]) -> bool {
    !r.renewals.is_empty() && is_marked_out(r, &renewal_mark(id))
}

/// The same for a peer or root of which only the [`renewal_mark`] is known.
pub fn is_marked_out(r: &KeyRing, who: &[u8; 16]) -> bool {
    // as ring_marks, but only for this one: it runs with every new connection
    let marks = payloads(r).flat_map(|x| &x.marks).filter(|m| m.who == *who);
    let back = marks.clone().filter(|m| !m.out).map(|m| m.at).max();
    let left = r.left.iter().flat_map(|l| &l.marks);
    let left = left.filter(|m| m.who == *who).map(|m| m.at);
    let out = marks.filter(|m| m.out).map(|m| m.at).chain(left).max();
    out.is_some_and(|at| back.is_none_or(|b| at >= b) && mark_counts(at, newest_at(r)))
}

/// On whose word is this peer or root excluded? The marks of everybody on whom a renewal rests that
/// says so; empty if it is not excluded.
pub fn excluded_by(r: &KeyRing, id: &[u8]) -> Vec<[u8; 16]> {
    if !is_excluded(r, id) {
        return Vec::new();
    }
    let who = renewal_mark(id);
    let says = |x: &&KnownRenewal| x.renewal.marks.iter().any(|m| m.out && m.who == who);
    let left = r.left.iter();
    let left = left.filter(|l| l.marks.iter().any(|m| m.who == who));
    let by = r.renewals.iter().filter(says).flat_map(rests_on);
    by.chain(left.map(|l| l.by)).collect()
}

/// A key of the ring, and whether it is there only as [`KeyRing::last`].
pub(crate) type Held = (RenewalKey, bool);

/// The keys this node has out of `named` and `last`, newest first. A key that it lacks replaces no
/// other one here.
pub(crate) fn held_keys(
    r: &KeyRing,
    named: Vec<RenewalKey>,
    last: Option<RenewalKey>,
) -> Vec<Held> {
    let last = last.filter(|l| !named.iter().any(|k| k.id == l.id));
    let named = named.into_iter().map(|k| (k, false));
    let mut all: Vec<Held> = named.chain(last.map(|k| (k, true))).collect();
    all.sort_by(|a, b| newer_first(&a.0, &b.0));
    all.retain(|k| ring_key(r, &k.0.id).is_some());
    all
}

/// Those of [`held_keys`] that still open the handshake: until 90 days after a newer one has taken
/// over. That one does so at `from`, but here not before this node has it: whoever renews with a
/// clock that is slow, or names a key as if it were old, does not end the keys before it at once.
pub(crate) fn live_keys(
    r: &KeyRing,
    now: u64,
    named: Vec<RenewalKey>,
    last: Option<RenewalKey>,
) -> Vec<Held> {
    let mut taken: Option<u64> = None;
    let mut all = held_keys(r, named, last);
    all.retain(|(k, _)| {
        let live = taken.is_none_or(|t| now < t.saturating_add(RENEWAL_GRACE_MS));
        let from = since_when(r, k);
        taken = Some(taken.map_or(from, |t| t.min(from)));
        live
    });
    all
}

/// From when on a key can apply here: not before this node has it.
fn since_when(r: &KeyRing, k: &RenewalKey) -> u64 {
    k.from.max(r.keys.get(&k.id).map_or(0, |k| k.since))
}

/// The key in use: the newest one that a renewal names and that applies. If there is none, `last`;
/// only without that one a key that is still to come.
pub(crate) fn key_in_use(live: &[Held], now: u64, last: Option<RenewalKey>) -> Option<Held> {
    let applies = live.iter().find(|(k, last)| k.from <= now && !last);
    let first = || live.first().copied();
    applies.copied().or(last.map(|k| (k, true))).or_else(first)
}

fn used_key(r: &KeyRing, now: u64) -> Option<RenewalKey> {
    let live = live_keys(r, now, ring_keys(r), r.last);
    key_in_use(&live, now, r.last).map(|k| k.0)
}

/// The keys of a node at a moment: `active` is used to dial, to announce and to search, `accept`
/// open the handshake (newest first, `active` and `next` included), `next` takes over at the time
/// next to it. The debug output shows no key.
#[derive(Clone, PartialEq, Eq)]
pub struct KeysNow {
    pub active: String,
    pub accept: Vec<String>,
    pub next: Option<(String, u64)>,
}

impl std::fmt::Debug for KeysNow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeysNow")
            .field("accept", &self.accept.len())
            .field("next", &self.next.as_ref().map(|n| n.1))
            .finish_non_exhaustive()
    }
}

/// Which keys apply at `now` (Unix time in ms)?
pub fn ring_at(r: &KeyRing, now: u64) -> KeysNow {
    let live = live_keys(r, now, ring_keys(r), r.last);
    let Some(active) = key_in_use(&live, now, r.last) else {
        return KeysNow {
            active: r.start.clone(),
            accept: vec![r.start.clone()],
            next: None,
        };
    };
    let key = |k: &RenewalKey| ring_key(r, &k.id).unwrap_or(&r.start).to_string();
    let later = |k: &&Held| {
        let newer = active.1 || newer_first(&k.0, &active.0).is_lt();
        k.0.from > now && k.0.id != active.0.id && newer
    };
    // of several to come the earliest is next, at the same time the newest
    let next = live.iter().filter(later).min_by_key(|k| k.0.from);
    KeysNow {
        active: key(&active.0),
        accept: live.iter().map(|k| key(&k.0)).collect(),
        next: next.map(|k| (key(&k.0), k.0.from)),
    }
}

/// Since when the key in use applies here, when the next one takes over, and how long an older one
/// still opens the handshake (ms).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct KeyTimes {
    pub since: u64,
    pub next: Option<u64>,
    pub old: Option<u64>,
}

pub fn key_times(r: &KeyRing, now: u64) -> KeyTimes {
    let live = live_keys(r, now, ring_keys(r), r.last);
    let Some((used, _)) = key_in_use(&live, now, r.last) else {
        return KeyTimes::default();
    };
    let since = since_when(r, &used);
    let older = live.iter().any(|k| newer_first(&used, &k.0).is_lt());
    KeyTimes {
        since,
        next: ring_at(r, now).next.map(|n| n.1),
        old: older.then(|| since.saturating_add(RENEWAL_GRACE_MS)),
    }
}

fn marks_of(ids: &[Vec<u8>]) -> HashSet<[u8; 16]> {
    ids.iter().map(|id| renewal_mark(id)).collect()
}

/// On whose word a renewal counts, as marks: those who handed it over, the last one first, and then
/// its signer.
fn rests_on(x: &KnownRenewal) -> impl Iterator<Item = [u8; 16]> + '_ {
    let signer = std::iter::once_with(|| renewal_mark(&x.renewal.signer));
    x.by.iter().copied().chain(signer)
}

/// What a renewal excludes, by the one on whose word it is here.
fn out_of(x: &KnownRenewal) -> LeftMarks {
    let out = x.renewal.marks.iter().filter(|m| m.out);
    let by = x.by.first().copied();
    LeftMarks {
        by: by.unwrap_or_else(|| renewal_mark(&x.renewal.signer)),
        marks: out
            .map(|m| LeftMark {
                who: m.who,
                at: m.at,
                own: m.own,
            })
            .collect(),
    }
}

/// Whose word counts, one answer for each renewal: whoever is excluded has no say any more, also not
/// for what came before, whatever time it names. Otherwise a thief could readmit itself in advance,
/// or keep a key that only it knows in use. Somebody excluded counts again if one who counts has
/// readmitted them later. It begins with those who were never excluded: two thieves who readmit each
/// other do not count.
pub(crate) fn counting(rs: &[KnownRenewal], out: &Since, firm: &[Vec<u8>]) -> Vec<bool> {
    let stay = marks_of(firm);
    let need = |x| {
        let ever = rests_on(x).filter(|who| !stay.contains(who));
        ever.filter_map(|who| Some((who, *out.get(&who)?)))
            .collect()
    };
    let need: Vec<Vec<([u8; 16], u64)>> = rs.iter().map(need).collect();
    let mut good = vec![false; rs.len()];
    let mut back = Since::new();
    loop {
        let again = |(who, at): &([u8; 16], u64)| back.get(who).is_some_and(|b| b > at);
        let next = (0..rs.len()).find(|i| !good[*i] && need[*i].iter().all(again));
        let Some(i) = next else { return good };
        good[i] = true;
        for m in rs[i].renewal.marks.iter().filter(|m| !m.out) {
            raise(&mut back, m.who, m.at);
        }
    }
}

/// What a row of renewals has said so far, newest first.
#[derive(Default)]
struct Said {
    keys: HashMap<[u8; 16], (u64, u64)>,
    out: Since,
    back: Since,
}

/// Adds `x` to what was said; true if that was something new. Keys that no longer open anything and
/// marks that no longer count at `newest` do not count.
fn says_more(said: &mut Said, x: &Renewal, live: &HashSet<[u8; 16]>, newest: u64) -> bool {
    let mut more = false;
    for k in x.keys.iter().filter(|k| live.contains(&k.id)) {
        more |= raise(&mut said.keys, k.id, (k.seq, k.from));
    }
    for m in x.marks.iter().filter(|m| mark_counts(m.at, newest)) {
        let at = |all: &Since| all.get(&m.who).copied().unwrap_or(0);
        let (out, back) = (at(&said.out), at(&said.back));
        let known = match m.out {
            true => m.at <= out || m.at < back,
            false => m.at <= out.max(back),
        };
        if known {
            continue;
        }
        let side = if m.out { &mut said.out } else { &mut said.back };
        side.insert(m.who, m.at);
        more = true;
    }
    more
}

/// Puts the ring in order: it leaves out renewals that say nothing the newer ones of the same signer
/// do not say as well, and keys that no longer open anything. What only another one repeats stays:
/// that one may be excluded later. More than 16 are too many, see [`gives_up`]. The exclusions of all
/// that go, also of those in `gone`, stay in `left`, except those of `firm`. `used` is the key that
/// was in use before: it stays as `last` if no renewal gives the node another one, so it never goes
/// back to a key that was replaced long ago and that nobody else accepts any more.
fn settle(
    r: &mut KeyRing,
    now: u64,
    firm: &[Vec<u8>],
    mut gone: Vec<KnownRenewal>,
    used: Option<RenewalKey>,
) {
    let sorted = &mut r.renewals;
    sorted.sort_by(|a, b| (b.renewal.at, &b.entry.note).cmp(&(a.renewal.at, &a.entry.note)));
    let live = live_keys(r, now, ring_keys(r), used);
    let live: HashSet<[u8; 16]> = live.iter().map(|k| k.0.id).collect();
    let newest = newest_at(r);
    let mut all = Said::default();
    let mut each: HashMap<Vec<u8>, Said> = HashMap::new();
    let mut kept: Vec<(KnownRenewal, bool)> = Vec::new();
    for x in std::mem::take(&mut r.renewals) {
        let own = each.entry(x.renewal.signer.clone()).or_default();
        let more = says_more(own, &x.renewal, &live, newest);
        let repeats = !says_more(&mut all, &x.renewal, &live, newest);
        match more {
            true => kept.push((x, repeats)),
            false => gone.push(x),
        }
    }
    while kept.len() > MAX_RENEWALS {
        gone.push(kept.remove(gives_up(&kept)).0);
    }
    r.renewals = kept.into_iter().map(|(x, _)| x).collect();
    let names: HashSet<_> = ring_keys(r).iter().map(|k| k.id).collect();
    let mut still = live_keys(r, now, ring_keys(r), used).into_iter();
    let applies = still.any(|(k, _)| k.from <= now && names.contains(&k.id));
    r.last = used.filter(|_| !applies);
    let last = r.last.map(|k| k.id);
    r.keys
        .retain(|id, _| Some(*id) == last || (live.contains(id) && names.contains(id)));
    gone.sort_by(|a, b| (a.renewal.at, &a.entry.note).cmp(&(b.renewal.at, &b.entry.note)));
    leave(r, gone.iter().map(out_of).collect(), &marks_of(firm));
}

/// Which one of too many renewals goes, each with whether it only repeats others: the peer on whose
/// word the most are here gives one up, of these again the next one on the path, down to the signer;
/// first those that only repeat others, then the oldest. Otherwise a thief could push out what others
/// have said, also with invented signers.
fn gives_up(kept: &[(KnownRenewal, bool)]) -> usize {
    let paths: Vec<Vec<_>> = kept.iter().map(|(x, _)| rests_on(x).collect()).collect();
    let mut from: Vec<usize> = (0..kept.len()).collect();
    for n in 1..=paths.iter().map(Vec::len).max().unwrap_or(0) {
        let start = |i: usize| &paths[i][..n.min(paths[i].len())];
        let size = |i: usize| from.iter().filter(|k| start(**k) == start(i)).count();
        let sizes: Vec<usize> = from.iter().map(|i| size(*i)).collect();
        let most = sizes.iter().max().copied();
        let rows = from.into_iter().zip(sizes);
        from = rows
            .filter(|(_, n)| Some(*n) == most)
            .map(|(i, _)| i)
            .collect();
    }
    // they are sorted, the oldest last
    let repeats = from.iter().rev().find(|i| kept[**i].1);
    *repeats.or(from.last()).unwrap_or(&0)
}

/// Whom somebody excludes, or others on whose word it is here: since when, and whether its signer has
/// said so itself. The latest counts, at the same time the own word: that is how the pairs compare.
type Words = HashMap<[u8; 16], (u64, bool)>;

/// Exclusions by the one on whose word they are here.
fn words_in(ls: impl Iterator<Item = LeftMarks>) -> HashMap<[u8; 16], Words> {
    let mut all: HashMap<[u8; 16], Words> = HashMap::new();
    for l in ls {
        let said = all.entry(l.by).or_default();
        for m in &l.marks {
            raise(said, m.who, (m.at, m.own));
        }
    }
    all
}

/// All exclusions the ring has heard of, by the one on whose word they are here.
pub(crate) fn words_of(r: &KeyRing) -> HashMap<[u8; 16], Words> {
    words_in(r.renewals.iter().map(out_of).chain(r.left.iter().cloned()))
}

/// The order in which somebody keeps or passes on exclusions: the own words of the signers first,
/// then what they have copied, always the latest first.
pub(crate) fn in_order(said: &Words) -> Vec<LeftMark> {
    let marks = said.iter();
    let marks = marks.map(|(who, (at, own))| LeftMark {
        who: *who,
        at: *at,
        own: *own,
    });
    own_first(latest(marks.collect()))
}

/// Newest first.
fn latest(mut ms: Vec<LeftMark>) -> Vec<LeftMark> {
    ms.sort_by_key(|m| (Reverse(m.at), m.who));
    ms
}

/// The own words of the signers first, otherwise in the same order.
fn own_first(mut ms: Vec<LeftMark>) -> Vec<LeftMark> {
    ms.sort_by_key(|m| !m.own);
    ms
}

/// Adds exclusions to what is left, one after the other, without those that a renewal of the ring
/// says as well on the word of the same one, and without `except`. For each one at most 1000 stay: the
/// own words of the signers, then those added last, then the latest. If all together are too many,
/// everybody may keep equally many: so whoever has said little loses nothing.
fn leave(r: &mut KeyRing, more: Vec<LeftMarks>, except: &HashSet<[u8; 16]>) {
    let newest = newest_at(r);
    let says = words_in(r.renewals.iter().map(out_of));
    let mut all: HashMap<[u8; 16], Vec<LeftMark>> = HashMap::new();
    for l in std::mem::take(&mut r.left).into_iter().chain(more) {
        let said = says.get(&l.by);
        let known = |m: &LeftMark| {
            let x = said.and_then(|said| said.get(&m.who));
            x.is_some_and(|x| *x >= (m.at, m.own))
        };
        let mut fresh = Words::new();
        for m in l
            .marks
            .iter()
            .filter(|m| !except.contains(&m.who) && !known(m))
        {
            if mark_counts(m.at, newest) {
                raise(&mut fresh, m.who, (m.at, m.own));
            }
        }
        let mut old = all.remove(&l.by).unwrap_or_default();
        old.retain(|m| {
            let again = fresh.contains_key(&m.who);
            if again {
                raise(&mut fresh, m.who, (m.at, m.own));
            }
            !again
        });
        let row = [in_order(&fresh), latest(old)].concat();
        let mut row = own_first(row);
        row.truncate(MAX_RENEWAL_MARKS);
        all.insert(l.by, row);
    }
    let fits = |n: &usize| all.values().map(|l| l.len().min(*n)).sum::<usize>() <= MAX_LEFT_MARKS;
    let most = (0..=MAX_RENEWAL_MARKS).rev().find(fits).unwrap_or(0);
    let left = all.into_iter().map(|(by, mut marks)| {
        marks.truncate(most);
        marks.sort_by_key(|m| m.who);
        LeftMarks { by, marks }
    });
    r.left = left.filter(|l| !l.marks.is_empty()).collect();
    r.left.sort_by_key(|l| l.by);
}

/// Result of [`take_renewal`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TakeResult {
    /// The ring says something else than before.
    Ok,
    Known,
    /// Form or signature.
    Invalid,
    /// From the future.
    Time,
    /// The signer may not renew here.
    Signer,
    /// Names no key this node has.
    Network,
    /// The new key itself is missing.
    Key,
}

impl TakeResult {
    /// The result as its text code from SPEC 2.6: `ok`, `known`, `invalid`, `time`, `signer`,
    /// `network` or `key`.
    pub fn code(&self) -> &'static str {
        match self {
            TakeResult::Ok => "ok",
            TakeResult::Known => "known",
            TakeResult::Invalid => "invalid",
            TakeResult::Time => "time",
            TakeResult::Signer => "signer",
            TakeResult::Network => "network",
            TakeResult::Key => "key",
        }
    }
}

/// Takes over a renewal with the keys that came with it. `trusted` decides whether it counts here,
/// and because of whom; `None` if not. As long as nobody who has signed one is excluded, the result
/// does not depend on the order in which renewals arrive.
pub fn take_renewal(
    r: &mut KeyRing,
    e: &RenewalEntry,
    keys: &[String],
    now: u64,
    trusted: impl FnOnce(&Renewal, &RenewalEntry) -> Option<RenewalTrust>,
) -> TakeResult {
    let Some(x) = verify_renewal(e) else {
        return TakeResult::Invalid;
    };
    if x.at > now.saturating_add(MAX_RENEWAL_FUTURE_MS) {
        return TakeResult::Time;
    }
    let Some(trust) = trusted(&x, e) else {
        return TakeResult::Signer;
    };
    if !x.keys.iter().any(|k| ring_key(r, &k.id).is_some()) {
        return TakeResult::Network;
    }
    let fresh: HashMap<[u8; 16], &String> = keys
        .iter()
        .map(|key| (app_key_id(key), key))
        .filter(|(id, _)| ring_key(r, id).is_none() && x.keys.iter().any(|k| k.id == *id))
        .collect();
    let has = |k: &RenewalKey| ring_key(r, &k.id).is_some() || fresh.contains_key(&k.id);
    if !x.keys.first().is_some_and(has) {
        return TakeResult::Key;
    }
    let notes = |r: &KeyRing| -> HashSet<Vec<u8>> {
        let notes = r.renewals.iter().map(|k| k.entry.note.clone());
        notes.collect()
    };
    let (had, before, used) = (notes(r), exclusions(r), used_key(r, now));
    let mut gone = Vec::new();
    if !had.contains(&e.note) {
        r.renewals.push(KnownRenewal {
            renewal: x,
            entry: e.clone(),
            by: trust.by,
        });
        let good = counting(&r.renewals, &exclusions(r), &trust.firm);
        // the new one stays in any case: its signer counted when it came, and a ring never loses
        // all its keys
        for (y, good) in std::mem::take(&mut r.renewals).into_iter().zip(good) {
            match good || y.entry.note == e.note {
                true => r.renewals.push(y),
                false => gone.push(y),
            }
        }
    }
    for (id, key) in &fresh {
        let key = key.to_string();
        r.keys.insert(*id, HeldKey { key, since: now });
    }
    settle(r, now, &trust.firm, gone, used);
    let learned = fresh.keys().any(|id| r.keys.contains_key(id));
    let earlier = |who| before.get(who).copied().unwrap_or(0);
    let excludes = exclusions(r).iter().any(|(who, at)| *at > earlier(who));
    if learned || excludes || notes(r) != had {
        TakeResult::Ok
    } else {
        TakeResult::Known
    }
}

/// Adds what `ring` knows to another ring of the same network, e.g. from its file, and goes on with
/// that; true if there was something new. Whoever may write the file is trusted, as at the start: if
/// two exclude each other, the file has the last word, but not over those of `firm`. What else those
/// have excluded who no longer count, stays.
pub fn merge_key_ring(ring: &mut KeyRing, from: &KeyRing, now: u64, firm: &[Vec<u8>]) -> bool {
    if from.renewals.is_empty() {
        return false;
    }
    let copy = |r: &KeyRing| {
        let mut r = r.clone();
        let used = used_key(&r, now);
        settle(&mut r, now, firm, vec![], used);
        r
    };
    let (old, mut next) = (copy(ring), copy(from));
    let mut stay = marks_of(firm);
    let keys: Vec<String> = [&old.start]
        .into_iter()
        .chain(old.keys.values().map(|k| &k.key))
        .cloned()
        .collect();
    let mut rest = old.left.clone();
    for x in old.renewals.iter().rev() {
        let counts = rests_on(x).all(|who| stay.contains(&who) || !is_marked_out(&next, &who));
        let trust = counts.then(|| RenewalTrust {
            by: x.by.clone(),
            firm: firm.to_vec(),
        });
        let took = take_renewal(&mut next, &x.entry, &keys, now, |_, _| trust);
        if !matches!(took, TakeResult::Ok | TakeResult::Known) {
            rest.push(out_of(x));
        }
    }
    stay.extend(from.renewals.iter().flat_map(rests_on));
    leave(&mut next, rest, &stay);
    // what this node has had and used it knows better than the file
    let used = used_key(&old, now);
    for (id, k) in &old.keys {
        if next.keys.contains_key(id) || used.is_some_and(|u| u.id == *id) {
            next.keys.insert(*id, k.clone());
        }
    }
    settle(&mut next, now, firm, vec![], used);
    let news = encode_key_ring(&old).ok() != encode_key_ring(&next).ok();
    *ring = next;
    news
}
