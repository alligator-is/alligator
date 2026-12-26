//! Renewing the network key (SPEC 2.6): signed renewals. The ring of keys a node knows is in
//! `renewals_ring.rs`, new renewals in `renewals_make.rs`, the file `renewals.key` in
//! `renewals_file.rs`; all of it is reached through this module. Functions without network; same
//! behaviour as js/src/renewals.ts and go/renewals.go (vectors/renewal.json, renewal-pq.json).

use crate::access::{bundle_from_value, bundle_value};
use crate::authorizer::TokenBundle;
use crate::cbor::{CborError, Value, decode_value, encode_value};
use crate::dht_blind::blake2s_keyed;
use crate::identity::{Identity, PeerId, parse_peer_id, peer_id_ed25519};
use crate::issue::{IssueError, Root, sign_cose1, sign_root_cose};
use crate::revocations::{verify_cose1, verify_root_cose};
use crate::roots::{parse_root_id, root_id_profile};
use std::cmp::Ordering;
use std::collections::HashMap;

pub use crate::renewals_file::*;
pub use crate::renewals_make::*;
pub use crate::renewals_ring::*;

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
/// Renewals a node keeps; beyond that the one on whose word most of them are here gives up one.
pub const MAX_RENEWALS: usize = 16;
/// Exclusions a node keeps from renewals that are gone, all together; beyond that everybody may keep
/// equally many.
pub const MAX_LEFT_MARKS: usize = 16_000;
/// Through so many peers one after the other a renewal is taken on their word.
pub const MAX_RENEWAL_PATH: usize = 16;
/// Name of the file next to `node.json`.
pub const RENEWALS_FILE: &str = "renewals.key";

const RENEW_AAD: &[u8] = b"alligator/2 renew";
/// What the signature covers besides the note: the token next to it as well, otherwise somebody
/// could pass the note on with a limited one.
fn renew_aad(token: Option<&TokenBundle>) -> Result<Vec<u8>, CborError> {
    let mut aad = RENEW_AAD.to_vec();
    if let Some(t) = token {
        aad.extend(encode_value(&bundle_value(t))?);
    }
    Ok(aad)
}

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
/// `own`: the signer has said so itself, perhaps before somebody else did; otherwise it has copied
/// it. Readmissions are always its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RenewalMark {
    pub who: [u8; 16],
    pub at: u64,
    pub out: bool,
    pub own: bool,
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
    /// The node does not know its signer itself, it relies on these peers that handed it over one
    /// after the other (as in [`renewal_mark`], the last one first).
    pub by: Vec<[u8; 16]>,
}

/// Why a renewal counts: because of its signer, or on the word of the peers `by`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RenewalTrust {
    pub by: Vec<[u8; 16]>,
    /// What these peers or roots have signed stays, whoever excludes them: the node itself, or the
    /// roots its settings name.
    pub firm: Vec<Vec<u8>>,
}

/// An exclusion that is left: a peer or root, as a hash, since when, and `own` as in [`RenewalMark`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LeftMark {
    pub who: [u8; 16],
    pub at: u64,
    pub own: bool,
}

/// Exclusions from renewals the ring no longer has: they stay, whatever becomes of the one who said
/// them. `by`: on whose word they were here, the last peer that handed the renewal over or else its
/// signer, as in [`renewal_mark`]. Not always the signer: a thief can invent as many as it wants.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeftMarks {
    pub by: [u8; 16],
    pub marks: Vec<LeftMark>,
}

/// A key the node has got from others, and since when by its own clock (Unix time in ms).
#[derive(Clone, PartialEq, Eq)]
pub struct HeldKey {
    pub key: String,
    pub since: u64,
}

impl std::fmt::Debug for HeldKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HeldKey")
            .field("since", &self.since)
            .finish_non_exhaustive()
    }
}

/// What a node knows about the keys of its network: the `appKey` of its settings, the renewals,
/// their keys (by ID) and what is left of others. Plain data without a lock; its debug output shows
/// no key.
#[derive(Clone)]
pub struct KeyRing {
    pub start: String,
    pub renewals: Vec<KnownRenewal>,
    pub keys: HashMap<[u8; 16], HeldKey>,
    pub left: Vec<LeftMarks>,
    /// The key in use, if no renewal names it any more and none of the named ones applies yet or
    /// still.
    pub last: Option<RenewalKey>,
}

impl std::fmt::Debug for KeyRing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeyRing")
            .field("renewals", &self.renewals.len())
            .field("keys", &self.keys.len())
            .field("left", &self.left.len())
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

pub(crate) fn err(code: &'static str, message: impl Into<String>) -> IssueError {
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

/// ID of a renewal in `node.key.sync`: the first 16 bytes of
/// `BLAKE2s-256(key = "alligator/2 renewal id", note)`.
pub fn renewal_id(note: &[u8]) -> [u8; 16] {
    short("alligator/2 renewal id", note)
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
            Value::Int(if !m.out { 0 } else { 1 + i128::from(m.own) }),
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
pub(crate) fn newer_first(a: &RenewalKey, b: &RenewalKey) -> Ordering {
    (b.seq, b.id).cmp(&(a.seq, a.id))
}

fn is_signer(b: &[u8]) -> bool {
    if root_id_profile(b) == "pq" {
        parse_root_id(b).is_some()
    } else {
        parse_peer_id(b).is_ok()
    }
}

pub(crate) fn uint(v: &Value) -> Option<u64> {
    match v {
        Value::Int(n) if (0..=MAX_UINT).contains(n) => u64::try_from(*n).ok(),
        _ => None,
    }
}

pub(crate) fn id16(v: &Value) -> Option<[u8; 16]> {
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
        let [who, t, how] = m.as_slice() else {
            return None;
        };
        let how = uint(how).filter(|how| *how <= 2)?;
        let mark = RenewalMark {
            who: id16(who)?,
            at: uint(t)?,
            out: how > 0,
            own: how != 1,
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
        let aad = renew_aad(e.token.as_ref()).ok()?;
        verify_cose1(&e.note, peer_id_ed25519(&peer), &aad)?;
    }
    Some(r)
}

/// The root ID or peer ID that a renewal of this signer names.
pub(crate) fn signer_id<'a>(s: &'a RenewalSigner) -> &'a [u8] {
    match s {
        RenewalSigner::Root(root) => &root.root_id,
        RenewalSigner::Identity { identity, .. } => &identity.peer_id.0,
    }
}

/// Signs a renewal; fails with the code `renewal` if others would refuse it. The ML-DSA signature
/// of a pq root is hedged, so it is another one each time.
pub fn sign_renewal(
    s: &RenewalSigner,
    at: u64,
    keys: Vec<RenewalKey>,
    marks: Vec<RenewalMark>,
) -> Result<RenewalEntry, IssueError> {
    let payload = payload_of(&Renewal {
        signer: signer_id(s).to_vec(),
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
        RenewalSigner::Identity { identity, token } => {
            let aad = renew_aad(*token).map_err(|_| err("renewal", "invalid token"))?;
            RenewalEntry {
                note: sign_cose1(&identity.seed, payload, &aad)?,
                token: token.cloned(),
                root_pq_key: None,
            }
        }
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

/// Reads a `renewal-path`: at most 16 marks; `None` if it is none.
pub fn renewal_path_from_value(v: &Value) -> Option<Vec<[u8; 16]>> {
    match v {
        Value::Array(a) if a.len() <= MAX_RENEWAL_PATH => a.iter().map(id16).collect(),
        _ => None,
    }
}

/// The way back of [`renewal_path_from_value`].
pub fn renewal_path_value(by: &[[u8; 16]]) -> Value {
    Value::Array(by.iter().map(|p| Value::Bytes(p.to_vec())).collect())
}
