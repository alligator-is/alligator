//! Renewing the network key (SPEC 2.6): signed renewals, the ring of keys a node knows and the
//! file `renewals.key`. Functions without network; same behaviour as js/src/renewals.ts and
//! go/renewals.go (vectors/renewal.json, renewal-pq.json).

use crate::access::{bundle_from_value, bundle_value};
use crate::app_key::new_app_key;
use crate::authorizer::TokenBundle;
use crate::cbor::{CborError, Value, decode_value, encode_value};
use crate::dht_blind::blake2s_keyed;
use crate::identity::{Identity, PeerId, parse_peer_id, peer_id_ed25519};
use crate::issue::{IssueError, Root, sign_cose1, sign_root_cose};
use crate::revocations::{verify_cose1, verify_root_cose};
use crate::roots::{parse_root_id, root_id_profile};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::Path;

const HOUR_MS: u64 = 3_600_000;
const DAY_MS: u64 = 24 * HOUR_MS;
/// Time between a renewal and the switch, in which the new key spreads (ms).
pub const RENEWAL_SPREAD_MS: u64 = 7 * DAY_MS;
/// The same after a theft (ms).
pub const RENEWAL_FAST_MS: u64 = HOUR_MS;
/// So long after the switch the old key still opens the handshake (ms).
pub const RENEWAL_GRACE_MS: u64 = 90 * DAY_MS;
/// Longest time between a renewal and its switch (ms).
pub const MAX_RENEWAL_WAIT_MS: u64 = 30 * DAY_MS;
/// How far the time of a renewal may lie in the future (ms), as for an address record.
pub const MAX_RENEWAL_FUTURE_MS: u64 = 5 * 60_000;
/// Keys in one renewal, the new one included.
pub const MAX_RENEWAL_KEYS: usize = 16;
/// Excluded and readmitted peers in one renewal; beyond that the oldest are left out.
pub const MAX_RENEWAL_MARKS: usize = 1000;
/// So long an excluded peer stays in new renewals (ms).
pub const RENEWAL_MARK_KEEP_MS: u64 = 365 * DAY_MS;
/// Renewals a node keeps; beyond that the oldest are left out.
pub const MAX_RENEWALS: usize = 16;
/// Name of the file next to `node.json`.
pub const RENEWALS_FILE: &str = "renewals.key";

const RENEW_AAD: &[u8] = b"alligator/2 renew";
/// Limit as in JS (`Number.MAX_SAFE_INTEGER`), so that all three decide the same.
const MAX_UINT: i128 = (1 << 53) - 1;

/// A key in a renewal: its ID, when it was made (Unix time in ms) and from when on it applies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RenewalKey {
    pub id: [u8; 16],
    pub seq: u64,
    pub from: u64,
}

/// An excluded (`out`) or readmitted peer or root, as a hash, and since when (Unix time in ms).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RenewalMark {
    pub who: [u8; 16],
    pub at: u64,
    pub out: bool,
}

/// Payload of a renewal: who signed it and when, the keys (newest first) and the marks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Renewal {
    /// Binary peer ID or root ID.
    pub signer: Vec<u8>,
    pub at: u64,
    pub keys: Vec<RenewalKey>,
    pub marks: Vec<RenewalMark>,
}

/// A signed renewal with what others need to check it: the token of its signer, the ML-DSA key of
/// a pq root.
#[derive(Debug, Clone, Default)]
pub struct RenewalEntry {
    pub note: Vec<u8>,
    pub token: Option<TokenBundle>,
    pub root_pq_key: Option<Vec<u8>>,
}

/// A renewal the node has taken over.
#[derive(Debug, Clone)]
pub struct KnownRenewal {
    pub renewal: Renewal,
    pub entry: RenewalEntry,
}

/// What a node knows about the keys of its network: the `appKey` of its settings, the renewals and
/// their keys (by ID). Plain data without a lock; its debug output shows no key.
#[derive(Clone)]
pub struct KeyRing {
    pub start: String,
    pub renewals: Vec<KnownRenewal>,
    pub keys: HashMap<[u8; 16], String>,
}

impl std::fmt::Debug for KeyRing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeyRing")
            .field("renewals", &self.renewals.len())
            .field("keys", &self.keys.len())
            .finish_non_exhaustive()
    }
}

/// Who signs a renewal: a root, or a node with its own key and, if it needs one, its token for the
/// right.
#[derive(Clone, Copy)]
pub enum RenewalSigner<'a> {
    Root(&'a Root),
    Identity {
        identity: &'a Identity,
        token: Option<&'a TokenBundle>,
    },
}

fn err(code: &'static str, message: impl Into<String>) -> IssueError {
    IssueError {
        code,
        message: message.into(),
    }
}

fn short(label: &str, data: &[u8]) -> [u8; 16] {
    let mut id = [0; 16];
    id.copy_from_slice(&blake2s_keyed(label.as_bytes(), &[data])[..16]);
    id
}

/// ID of an `appKey` in a renewal: the first 16 bytes of
/// `BLAKE2s-256(key = "alligator/2 key id", appKey)`.
pub fn app_key_id(app_key: &str) -> [u8; 16] {
    short("alligator/2 key id", app_key.as_bytes())
}

/// What a renewal says about a peer or root: the first 16 bytes of
/// `BLAKE2s-256(key = "alligator/2 out", id)`.
pub fn renewal_mark(id: &[u8]) -> [u8; 16] {
    short("alligator/2 out", id)
}

// ---- Signed form ----

fn payload_of(r: &Renewal) -> Result<Vec<u8>, CborError> {
    let int = |n: u64| Value::Int(n.into());
    let key =
        |k: &RenewalKey| Value::Array(vec![Value::Bytes(k.id.to_vec()), int(k.seq), int(k.from)]);
    let mark = |m: &RenewalMark| {
        Value::Array(vec![
            Value::Bytes(m.who.to_vec()),
            int(m.at),
            Value::Bool(m.out),
        ])
    };
    encode_value(&Value::Array(vec![
        Value::Bytes(r.signer.clone()),
        int(r.at),
        Value::Array(r.keys.iter().map(key).collect()),
        Value::Array(r.marks.iter().map(mark).collect()),
    ]))
}

/// Newer first: by `seq`, then by ID.
fn newer_first(a: &RenewalKey, b: &RenewalKey) -> Ordering {
    (b.seq, b.id).cmp(&(a.seq, a.id))
}

fn is_signer(b: &[u8]) -> bool {
    if root_id_profile(b) == "pq" {
        parse_root_id(b).is_some()
    } else {
        parse_peer_id(b).is_ok()
    }
}

fn uint(v: &Value) -> Option<u64> {
    match v {
        Value::Int(n) if (0..=MAX_UINT).contains(n) => u64::try_from(*n).ok(),
        _ => None,
    }
}

fn id16(v: &Value) -> Option<[u8; 16]> {
    match v {
        Value::Bytes(b) => b.as_slice().try_into().ok(),
        _ => None,
    }
}

/// Reads the payload of a renewal strictly, without its signature; `None` if it does not match
/// exactly.
pub fn parse_renewal_payload(payload: &[u8]) -> Option<Renewal> {
    // decode_value encodes again and compares: there is only one encoding of the values below
    let Value::Array(v) = decode_value(payload).ok()? else {
        return None;
    };
    let [Value::Bytes(signer), at, Value::Array(ks), Value::Array(ms)] = v.as_slice() else {
        return None;
    };
    let at = uint(at)?;
    let sizes = (1..=MAX_RENEWAL_KEYS).contains(&ks.len()) && ms.len() <= MAX_RENEWAL_MARKS;
    if !sizes || !is_signer(signer) {
        return None;
    }
    let mut keys: Vec<RenewalKey> = Vec::with_capacity(ks.len());
    for k in ks {
        let Value::Array(k) = k else { return None };
        let [id, seq, from] = k.as_slice() else {
            return None;
        };
        let key = RenewalKey {
            id: id16(id)?,
            seq: uint(seq)?,
            from: uint(from)?,
        };
        let wait = key.from.checked_sub(key.seq)?;
        let order = keys
            .last()
            .is_none_or(|prev| newer_first(prev, &key).is_lt());
        let twice = keys.iter().any(|x| x.id == key.id);
        if key.seq > at || wait > MAX_RENEWAL_WAIT_MS || !order || twice {
            return None;
        }
        keys.push(key);
    }
    let mut marks: Vec<RenewalMark> = Vec::with_capacity(ms.len());
    for m in ms {
        let Value::Array(m) = m else { return None };
        let [who, t, Value::Bool(out)] = m.as_slice() else {
            return None;
        };
        let mark = RenewalMark {
            who: id16(who)?,
            at: uint(t)?,
            out: *out,
        };
        if mark.at > at || marks.last().is_some_and(|prev| prev.who >= mark.who) {
            return None;
        }
        marks.push(mark);
    }
    Some(Renewal {
        signer: signer.clone(),
        at,
        keys,
        marks,
    })
}

/// Checks a renewal strictly (SPEC 2.6): deterministic encoding and the signature of its signer, a
/// pq root with both signatures and its ML-DSA key. What the signer does not need must be missing:
/// a pq root has no token, everybody else no ML-DSA key. Says nothing about whether the signer may
/// renew.
pub fn verify_renewal(e: &RenewalEntry) -> Option<Renewal> {
    // decode_value refuses every other encoding of the COSE array
    let Value::Array(v) = decode_value(&e.note).ok()? else {
        return None;
    };
    let Some(Value::Bytes(payload)) = v.get(2) else {
        return None;
    };
    let r = parse_renewal_payload(payload)?;
    let pq = root_id_profile(&r.signer) == "pq";
    let too_much = if pq {
        e.token.is_some()
    } else {
        e.root_pq_key.is_some()
    };
    if too_much {
        return None;
    }
    if pq {
        verify_root_cose(&e.note, &r.signer, e.root_pq_key.as_deref(), RENEW_AAD)?;
    } else {
        let peer = PeerId(r.signer.clone());
        verify_cose1(&e.note, peer_id_ed25519(&peer), RENEW_AAD)?;
    }
    Some(r)
}

/// Signs a renewal; fails with the code `renewal` if others would refuse it. The ML-DSA signature
/// of a pq root is hedged, so it is another one each time.
pub fn sign_renewal(
    s: &RenewalSigner,
    at: u64,
    keys: Vec<RenewalKey>,
    marks: Vec<RenewalMark>,
) -> Result<RenewalEntry, IssueError> {
    let signer = match s {
        RenewalSigner::Root(root) => root.root_id.clone(),
        RenewalSigner::Identity { identity, .. } => identity.peer_id.0.clone(),
    };
    let payload = payload_of(&Renewal {
        signer,
        at,
        keys,
        marks,
    })
    .ok()
    .filter(|p| parse_renewal_payload(p).is_some())
    .ok_or_else(|| err("renewal", "invalid renewal"))?;
    Ok(match s {
        RenewalSigner::Root(root) => RenewalEntry {
            note: sign_root_cose(root, payload, RENEW_AAD)?,
            token: None,
            root_pq_key: root.mldsa.as_ref().map(|m| m.public_key.clone()),
        },
        RenewalSigner::Identity { identity, token } => RenewalEntry {
            note: sign_cose1(&identity.seed, payload, RENEW_AAD)?,
            token: token.cloned(),
            root_pq_key: None,
        },
    })
}

/// `[note, token-result / null, root-pq-key / null]` (appendix C).
pub fn renewal_entry_value(e: &RenewalEntry) -> Value {
    let key = e.root_pq_key.clone();
    Value::Array(vec![
        Value::Bytes(e.note.clone()),
        e.token.as_ref().map_or(Value::Null, bundle_value),
        key.map_or(Value::Null, Value::Bytes),
    ])
}

/// Reads `[note, token-result / null, root-pq-key / null]`; `None` if it does not fit.
pub fn renewal_entry_from_value(v: &Value) -> Option<RenewalEntry> {
    let Value::Array(v) = v else { return None };
    let [Value::Bytes(note), token, key] = v.as_slice() else {
        return None;
    };
    Some(RenewalEntry {
        note: note.clone(),
        token: match token {
            Value::Null => None,
            t => Some(bundle_from_value(t)?),
        },
        root_pq_key: match key {
            Value::Null => None,
            Value::Bytes(k) => Some(k.clone()),
            _ => return None,
        },
    })
}

// ---- Ring ----

/// The ring of a node without renewals: only the `appKey` of its settings.
pub fn create_key_ring(start: &str) -> KeyRing {
    KeyRing {
        start: start.into(),
        renewals: Vec::new(),
        keys: HashMap::new(),
    }
}

/// The key with this ID, if the node has it.
pub fn ring_key<'a>(r: &'a KeyRing, id: &[u8; 16]) -> Option<&'a str> {
    let start = || (app_key_id(&r.start) == *id).then_some(&r.start);
    r.keys.get(id).or_else(start).map(String::as_str)
}

/// Remembers what counts most for each ID; false if that is known already.
fn raise<T: Ord>(all: &mut HashMap<[u8; 16], T>, id: [u8; 16], x: T) -> bool {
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
    merged_keys(&r.renewals)
}

fn merged_keys(rs: &[KnownRenewal]) -> Vec<RenewalKey> {
    let mut all = HashMap::new();
    for k in rs.iter().flat_map(|x| &x.renewal.keys) {
        raise(&mut all, k.id, (k.seq, k.from));
    }
    let mut keys: Vec<_> = all
        .into_iter()
        .map(|(id, (seq, from))| RenewalKey { id, seq, from })
        .collect();
    keys.sort_by(newer_first);
    keys
}

/// The marks of all renewals: for one peer the latest counts, at the same time the exclusion.
pub fn ring_marks(r: &KeyRing) -> Vec<RenewalMark> {
    let mut all = HashMap::new();
    for m in r.renewals.iter().flat_map(|x| &x.renewal.marks) {
        raise(&mut all, m.who, (m.at, m.out));
    }
    let mut marks: Vec<_> = all
        .into_iter()
        .map(|(who, (at, out))| RenewalMark { who, at, out })
        .collect();
    marks.sort_by_key(|m| m.who);
    marks
}

/// Is this peer or root excluded?
pub fn is_excluded(r: &KeyRing, id: &[u8]) -> bool {
    if r.renewals.is_empty() {
        return false;
    }
    let who = renewal_mark(id);
    let marks = r.renewals.iter().flat_map(|x| &x.renewal.marks);
    let last = marks.filter(|m| m.who == who).map(|m| (m.at, m.out)).max();
    last.is_some_and(|(_, out)| out)
}

/// The keys that still open the handshake: until 90 days after a newer one has taken over.
fn live_keys(keys: Vec<RenewalKey>, now: u64) -> Vec<RenewalKey> {
    let mut taken: Option<u64> = None;
    let live = |k: &RenewalKey| {
        let live = taken.is_none_or(|t| now < t.saturating_add(RENEWAL_GRACE_MS));
        taken = Some(taken.map_or(k.from, |t| t.min(k.from)));
        live
    };
    keys.into_iter().filter(live).collect()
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
    let live: Vec<(&str, u64)> = live_keys(ring_keys(r), now)
        .iter()
        .filter_map(|k| Some((ring_key(r, &k.id)?, k.from)))
        .collect();
    let i = live.iter().position(|k| k.1 <= now).unwrap_or(0);
    KeysNow {
        active: live.get(i).map_or(r.start.as_str(), |k| k.0).into(),
        accept: match live.is_empty() {
            true => vec![r.start.clone()],
            false => live.iter().map(|k| k.0.into()).collect(),
        },
        // of several to come the earliest is next, at the same time the newest
        next: live[..i]
            .iter()
            .min_by_key(|k| k.1)
            .map(|k| (k.0.into(), k.1)),
    }
}

/// Leaves out renewals that say nothing the newer ones do not say as well, and keys that no longer
/// open anything.
fn settle(r: &mut KeyRing, now: u64) {
    let mut sorted = std::mem::take(&mut r.renewals);
    sorted.sort_by(|a, b| (b.renewal.at, &b.entry.note).cmp(&(a.renewal.at, &a.entry.note)));
    let live = live_keys(merged_keys(&sorted), now);
    let live: HashSet<[u8; 16]> = live.iter().map(|k| k.id).collect();
    let mut keys = HashMap::new();
    let mut marks = HashMap::new();
    for x in sorted {
        let mut adds = false;
        for k in x.renewal.keys.iter().filter(|k| live.contains(&k.id)) {
            adds |= raise(&mut keys, k.id, (k.seq, k.from));
        }
        for m in &x.renewal.marks {
            adds |= raise(&mut marks, m.who, (m.at, m.out));
        }
        if adds && r.renewals.len() < MAX_RENEWALS {
            r.renewals.push(x);
        }
    }
    r.keys.retain(|id, _| live.contains(id));
}

/// Result of [`take_renewal`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TakeResult {
    /// Something new.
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

/// Takes over a renewal with the keys that came with it. `trusted` decides whether its signer may
/// renew. The result does not depend on the order in which renewals arrive.
pub fn take_renewal(
    r: &mut KeyRing,
    e: &RenewalEntry,
    keys: &[String],
    now: u64,
    trusted: impl FnOnce(&Renewal, &RenewalEntry) -> bool,
) -> TakeResult {
    let Some(x) = verify_renewal(e) else {
        return TakeResult::Invalid;
    };
    if x.at > now.saturating_add(MAX_RENEWAL_FUTURE_MS) {
        return TakeResult::Time;
    }
    if !trusted(&x, e) {
        return TakeResult::Signer;
    }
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
    let kept = |r: &KeyRing| r.renewals.iter().any(|k| k.entry.note == e.note);
    let had = kept(r);
    if !had {
        r.renewals.push(KnownRenewal {
            renewal: x,
            entry: e.clone(),
        });
    }
    for (id, key) in &fresh {
        r.keys.insert(*id, key.to_string());
    }
    settle(r, now);
    let learned = fresh.keys().any(|id| r.keys.contains_key(id));
    if learned || (!had && kept(r)) {
        TakeResult::Ok
    } else {
        TakeResult::Known
    }
}

/// What a new renewal changes: `fast` after a theft, peer IDs or root IDs to exclude and to
/// readmit.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RenewalChange {
    pub fast: bool,
    pub out: Vec<Vec<u8>>,
    pub back: Vec<Vec<u8>>,
}

/// Time of the next renewal: now, but later than everything the ring already names.
fn next_at(r: &KeyRing, now: u64) -> u64 {
    let after = |x: &KnownRenewal| x.renewal.at.saturating_add(1);
    r.renewals.iter().map(after).fold(now, u64::max)
}

fn kept_marks(r: &KeyRing, now: u64, more: Vec<RenewalMark>) -> Vec<RenewalMark> {
    let mut old = ring_marks(r);
    old.retain(|m| {
        m.at.saturating_add(RENEWAL_MARK_KEEP_MS) > now && !more.iter().any(|x| x.who == m.who)
    });
    let mut all = [more, old].concat();
    all.sort_by(|a, b| b.at.cmp(&a.at).then(a.who.cmp(&b.who)));
    all.truncate(MAX_RENEWAL_MARKS);
    all.sort_by_key(|m| m.who);
    all
}

/// Makes a renewal with a new key, which takes over after 7 days, `fast` after 1 hour, and names
/// all keys and exclusions the ring still knows; returns it with that key. Changes nothing itself:
/// the caller takes it over with [`take_renewal`]. `key` only for test vectors, `None` is a new
/// random one.
pub fn make_renewal(
    r: &KeyRing,
    signer: &RenewalSigner,
    now: u64,
    c: &RenewalChange,
    key: Option<String>,
) -> Result<(RenewalEntry, String), IssueError> {
    let at = next_at(r, now);
    let key = key.unwrap_or_else(new_app_key);
    let mut out = HashMap::new();
    out.extend(c.back.iter().map(|id| (renewal_mark(id), false)));
    out.extend(c.out.iter().map(|id| (renewal_mark(id), true)));
    let marks = out
        .into_iter()
        .map(|(who, out)| RenewalMark { who, at, out })
        .collect();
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
    keys.extend(live_keys(ring_keys(r), now));
    keys.truncate(MAX_RENEWAL_KEYS);
    let entry = sign_renewal(signer, at, keys, kept_marks(r, now, marks))?;
    Ok((entry, key))
}

/// Signs what the ring already says once more, without a new key: when the token of the last
/// signer runs out.
pub fn resign_renewal(
    r: &KeyRing,
    signer: &RenewalSigner,
    now: u64,
) -> Result<RenewalEntry, IssueError> {
    let mut keys = live_keys(ring_keys(r), now);
    keys.truncate(MAX_RENEWAL_KEYS);
    sign_renewal(signer, next_at(r, now), keys, kept_marks(r, now, vec![]))
}

// ---- File ----

/// `[1, start: key-id, [* renewal-entry], [* appKey]]` (appendix C).
pub fn encode_key_ring(r: &KeyRing) -> Result<Vec<u8>, CborError> {
    let entries = r.renewals.iter().map(|x| renewal_entry_value(&x.entry));
    let keys = ring_keys(r);
    let keys = keys.iter().filter_map(|k| ring_key(r, &k.id));
    encode_value(&Value::Array(vec![
        Value::Int(1),
        Value::Bytes(app_key_id(&r.start).to_vec()),
        Value::Array(entries.collect()),
        Value::Array(keys.map(|k| Value::Text(k.into())).collect()),
    ]))
}

/// Reads the content of `renewals.key` for the `appKey` of the settings; a broken file is an error
/// with the code `renewals`. If that `appKey` was replaced by hand by one the file does not know,
/// it belongs to another network: then the renewals no longer count. Without renewals its keys do
/// not count either.
pub fn decode_key_ring(b: &[u8], start: &str) -> Result<KeyRing, IssueError> {
    read_key_ring(b, start).ok_or_else(|| err("renewals", "invalid renewals.key"))
}

fn read_key_ring(b: &[u8], start: &str) -> Option<KeyRing> {
    let Value::Array(v) = decode_value(b).ok()? else {
        return None;
    };
    let [
        Value::Int(1),
        Value::Bytes(of),
        Value::Array(entries),
        Value::Array(keys),
    ] = v.as_slice()
    else {
        return None;
    };
    if entries.len() > MAX_RENEWALS {
        return None;
    }
    let mut r = create_key_ring(start);
    for x in entries {
        let entry = renewal_entry_from_value(x)?;
        let renewal = verify_renewal(&entry)?;
        r.renewals.push(KnownRenewal { renewal, entry });
    }
    for k in keys {
        let Value::Text(k) = k else { return None };
        r.keys.insert(app_key_id(k), k.clone());
    }
    if r.renewals.is_empty() {
        return Some(create_key_ring(start));
    }
    let id = app_key_id(start);
    let names = ring_keys(&r);
    if *of != id && !names.iter().any(|k| k.id == id) {
        return Some(create_key_ring(start));
    }
    ring_key(&r, &names.first()?.id)?;
    Some(r)
}

/// Reads `renewals.key`; a missing file is a ring without renewals. Errors: `renewals` (broken),
/// `io` (cannot be read).
pub fn load_key_ring(file: &Path, start: &str) -> Result<KeyRing, IssueError> {
    match std::fs::read(file) {
        Ok(b) => decode_key_ring(&b, start),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(create_key_ring(start)),
        Err(e) => Err(err("io", format!("{RENEWALS_FILE}: {e}"))),
    }
}

/// Writes `renewals.key` via a temporary file and renaming, readable only for the user.
pub fn save_key_ring(file: &Path, r: &KeyRing) -> std::io::Result<()> {
    let data = encode_key_ring(r).map_err(std::io::Error::other)?;
    crate::node::write_private(file, &data)
}
