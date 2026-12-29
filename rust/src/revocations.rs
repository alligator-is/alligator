//! Distributing revocations (SPEC 8.8; PLANUNG 3.5): checking signed entries, storage per
//! root and answers to `$revocations`. Same behaviour as js/src/revocations.ts and
//! go/revocations.go (vectors/revocation.json).
//!
//! Entries in profile `pq` carry two signatures (Ed25519 and ML-DSA-65); both must
//! be valid.

use crate::cbor::{Value, decode_value, encode_value};
use crate::identity::verify_ed25519;
use crate::roots::{mldsa_verify, root_id_ed25519, root_id_profile, root_pq_key_matches};
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// Poll interval per root (SPEC 8.8: at least every 15 min).
pub const REVOCATION_POLL: Duration = Duration::from_secs(15 * 60);
/// The whole answer to one poll of a root has to be there after this time (SPEC 8.8, PLANUNG TK3).
pub const REVOCATION_ANSWER: Duration = Duration::from_secs(30);
/// The clock may go back by this much (s) before deleted entries are fetched again (SPEC 8.8, 9.5).
const CLOCK_SLACK: u64 = 300;
/// A poll accepts at most this many entries.
pub const MAX_REVOCATIONS_PER_POLL: usize = 10_000;
/// Limit as in JS (`Number.MAX_SAFE_INTEGER`), so that all three decide the same.
const MAX_UINT: i128 = (1 << 53) - 1;

const REVOKE_AAD: &[u8] = b"alligator/2 revoke";
const HDR_EDDSA: [u8; 3] = [0xa1, 0x01, 0x27];
/// `{1: -49}` (ML-DSA-65).
const HDR_MLDSA65: [u8; 4] = [0xa1, 0x01, 0x38, 0x30];

/// The payload of a revocation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Revocation {
    pub root_id: Vec<u8>,
    pub seq: u64,
    pub revocation_id: Vec<u8>,
    pub until: u64,
}

/// Reads `[root-id, seq: uint, revocation-id (64 bytes), until: uint]` without signature.
pub fn parse_revocation_payload(payload: &[u8]) -> Option<Revocation> {
    let Ok(Value::Array(a)) = decode_value(payload) else {
        return None;
    };
    match a.as_slice() {
        [
            Value::Bytes(rid),
            Value::Int(seq),
            Value::Bytes(id),
            Value::Int(until),
        ] if id.len() == 64 && (0..=MAX_UINT).contains(seq) && (0..=MAX_UINT).contains(until) => {
            Some(Revocation {
                root_id: rid.clone(),
                seq: *seq as u64,
                revocation_id: id.clone(),
                until: *until as u64,
            })
        }
        _ => None,
    }
}

fn empty_map(v: &Value) -> bool {
    matches!(v, Value::Map(m) if m.is_empty())
}

/// The COSE array `[protected, {}, payload, signatures]`: its protected header, payload and
/// signatures.
pub(crate) fn cose_parts(entry: &[u8]) -> Option<(Value, Vec<u8>, Value)> {
    let Ok(Value::Array(a)) = decode_value(entry) else {
        return None;
    };
    match <[Value; 4]>::try_from(a).ok()? {
        [prot, m, Value::Bytes(payload), sigs] if empty_map(&m) => Some((prot, payload, sigs)),
        _ => None,
    }
}

/// The payload of an entry, without checking its signature.
fn revocation_of(entry: &[u8]) -> Option<Revocation> {
    parse_revocation_payload(&cose_parts(entry)?.1)
}

/// Checks an entry against the root ID, strictly per 8.8. Profile `pq`: COSE_Sign with
/// Ed25519 and ML-DSA-65; `root_pq_key` must match the hash in the root ID.
pub fn verify_revocation(
    entry: &[u8],
    root_id: &[u8],
    root_pq_key: Option<&[u8]>,
) -> Option<Revocation> {
    let r = revocation_of(entry)?;
    if r.root_id != root_id {
        return None;
    }
    verify_root_cose(entry, root_id, root_pq_key, REVOKE_AAD)?;
    Some(r)
}

/// Checks a `COSE_Sign1` with an Ed25519 key, strictly as in 8.8, with the given `external_aad`;
/// returns the payload.
pub fn verify_cose1(entry: &[u8], ed: &[u8], aad: &[u8]) -> Option<Vec<u8>> {
    let (Value::Bytes(prot), payload, Value::Bytes(sig)) = cose_parts(entry)? else {
        return None;
    };
    if prot != HDR_EDDSA {
        return None;
    }
    let tbs = encode_value(&Value::Array(vec![
        Value::Text("Signature1".into()),
        Value::Bytes(prot),
        Value::Bytes(aad.to_vec()),
        Value::Bytes(payload.clone()),
    ]))
    .ok()?;
    verify_ed25519(&sig, &tbs, ed).then_some(payload)
}

/// Checks a COSE structure signed by a root like a revocation (8.8) with the given
/// `external_aad`; returns the payload. Profile `pq`: `COSE_Sign` with Ed25519 and ML-DSA-65,
/// `root_pq_key` must match the hash in the root ID.
pub fn verify_root_cose(
    entry: &[u8],
    root_id: &[u8],
    root_pq_key: Option<&[u8]>,
    aad: &[u8],
) -> Option<Vec<u8>> {
    if root_id_profile(root_id) != "pq" {
        return (root_id.len() == 34)
            .then(|| verify_cose1(entry, root_id_ed25519(root_id), aad))
            .flatten();
    }
    let pq_key = root_pq_key.filter(|k| root_pq_key_matches(root_id, k))?;
    let (Value::Bytes(body), payload, Value::Array(sigs)) = cose_parts(entry)? else {
        return None;
    };
    if !body.is_empty() || sigs.len() != 2 {
        return None;
    }
    let part = |s: &Value, hdr: &[u8]| -> Option<(Vec<u8>, Vec<u8>)> {
        let Value::Array(x) = s else { return None };
        match x.as_slice() {
            [Value::Bytes(p), m, Value::Bytes(sig)] if p.as_slice() == hdr && empty_map(m) => {
                let tbs = encode_value(&Value::Array(vec![
                    Value::Text("Signature".into()),
                    Value::Bytes(body.clone()),
                    Value::Bytes(p.clone()),
                    Value::Bytes(aad.to_vec()),
                    Value::Bytes(payload.clone()),
                ]))
                .ok()?;
                Some((tbs, sig.clone()))
            }
            _ => None,
        }
    };
    let (tbs_ed, sig_ed) = part(&sigs[0], &HDR_EDDSA)?;
    let (tbs_pq, sig_pq) = part(&sigs[1], &HDR_MLDSA65)?;
    let ok = verify_ed25519(&sig_ed, &tbs_ed, root_id_ed25519(root_id))
        && mldsa_verify(pq_key, &tbs_pq, b"", &sig_pq);
    ok.then_some(payload)
}

/// Takes over ML-DSA-65 keys the store does not know yet (profile `pq`), e.g. from
/// the authorizer, which learned them with the first valid token (8.11), stores them
/// in `keys_dir` and checks the waiting entries from the file. Returns their revocation IDs;
/// the caller passes them to the authorizer.
pub fn learn_root_pq_keys(
    s: &mut RevocationStore,
    key_of: impl Fn(&[u8]) -> Option<Vec<u8>>,
) -> Vec<Vec<u8>> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    let mut ids = Vec::new();
    for r in s.roots.values_mut() {
        if !r.waits_for_key() {
            continue;
        }
        let Some(k) = key_of(&r.id).filter(|k| root_pq_key_matches(&r.id, k)) else {
            continue;
        };
        if let Some(d) = &s.keys_dir {
            let _ = crate::node::write_atomic(&d.join(format!("{}.pq", hex(&r.id))), &k);
        }
        r.pq_key = Some(k);
        r.last_poll = None; // until now no entry of it could be checked: ask at once (8.8)
        r.max_seq = r.max_seq.max(r.pending_max);
        r.gapless = r.gapless.max(r.pending_gapless);
        for e in std::mem::take(&mut r.pending) {
            if let (RevocationResult::Ok, Some(x)) = add_to_root(r, &e, now) {
                ids.push(x.revocation_id);
            }
        }
        r.pending_max = 0;
        r.pending_gapless = 0;
    }
    ids
}

/// Result of `add_revocation`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevocationResult {
    Ok,
    Known,
    /// This `seq` is there for another revocation: the root has lost its list (PLANUNG RE5).
    Conflict,
    Expired,
    Root,
    Invalid,
}

impl RevocationResult {
    /// The result as its text code from SPEC 8.8: `ok`, `known`, `conflict`, `expired`,
    /// `root` or `invalid`.
    pub fn code(&self) -> &'static str {
        match self {
            RevocationResult::Ok => "ok",
            RevocationResult::Known => "known",
            RevocationResult::Conflict => "conflict",
            RevocationResult::Expired => "expired",
            RevocationResult::Root => "root",
            RevocationResult::Invalid => "invalid",
        }
    }
}

/// A configured root.
pub struct RevocationRootConfig {
    pub root_id: Vec<u8>,
    pub root_pq_key: Option<Vec<u8>>,
}

pub(crate) struct RevRoot {
    pub(crate) id: Vec<u8>,
    pq_key: Option<Vec<u8>>,
    pub(crate) max_seq: u64,
    /// Highest `seq` up to which every one is known (stored, expired or deleted);
    /// the `since` of the next poll (8.8).
    pub(crate) gapless: u64,
    /// Known seqs above `gapless` without a stored entry.
    seen: std::collections::HashSet<u64>,
    entries: HashMap<u64, (Vec<u8>, Revocation)>,
    /// The latest time by the own clock (s) at which an entry was deleted or left out as expired;
    /// 0 = never (8.8).
    dropped: u64,
    pub(crate) last_poll: Option<Instant>,
    pub(crate) polling: bool,
    /// Entries from the file of a pq root while its ML-DSA key is missing (11.4);
    /// they are checked as soon as it is known. Until then the file stays as it is.
    pending: Vec<Vec<u8>>,
    pending_max: u64,
    pending_gapless: u64,
}

impl RevRoot {
    /// Raise `gapless` as far as the seqs above it are known without gaps.
    fn advance(&mut self) {
        loop {
            let q = self.gapless + 1;
            if !self.seen.remove(&q) && !self.entries.contains_key(&q) {
                return;
            }
            self.gapless = q;
        }
    }

    /// Remembers a known seq without a stored entry, and when the own clock said that it has
    /// expired.
    fn drop_seq(&mut self, q: u64, now_secs: i64) {
        if q > self.gapless {
            self.seen.insert(q);
        }
        self.dropped = self.dropped.max(now_secs.max(0) as u64);
    }

    /// pq root without ML-DSA key: its revocations cannot be checked.
    fn waits_for_key(&self) -> bool {
        self.pq_key.is_none() && root_id_profile(&self.id) == "pq"
    }
}

/// Revocations per root. The caller puts the store in a mutex.
pub struct RevocationStore {
    dir: Option<PathBuf>,
    pub(crate) poll: Duration,
    /// Time for the whole answer to one poll of a root, `REVOCATION_ANSWER`.
    pub answer: Duration,
    pub(crate) roots: HashMap<Vec<u8>, RevRoot>,
    /// Write learned ML-DSA keys there as `<root-id hex>.pq` (11.4).
    pub keys_dir: Option<PathBuf>,
}

/// Reads `roots/<root-id hex>.pq` for the pq roots (11.4). Files that do not match the hash in
/// the root ID are skipped.
pub fn load_root_pq_keys(dir: &std::path::Path, roots: &[Vec<u8>]) -> Vec<(Vec<u8>, Vec<u8>)> {
    roots
        .iter()
        .filter(|id| root_id_profile(id) == "pq")
        .filter_map(|id| {
            let k = std::fs::read(dir.join(format!("{}.pq", hex(id)))).ok()?;
            root_pq_key_matches(id, &k).then(|| (id.clone(), k))
        })
        .collect()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn expired(r: &Revocation, now_secs: i64) -> bool {
    r.until != 0 && (r.until as i64) < now_secs
}

/// Was the clock ahead when an entry was deleted or left out: is that time still to come?
fn clock_was_ahead(dropped: u64, now_secs: i64) -> bool {
    dropped > now_secs.max(0) as u64 + CLOCK_SLACK
}

/// If the own clock was ahead when entries of a root were deleted, they may still be needed:
/// forgets which are known, so that the next poll asks for all again, at once (8.8, PLANUNG TK5).
pub fn refetch_after_clock(s: &mut RevocationStore, now_secs: i64) {
    for root in s.roots.values_mut() {
        if !clock_was_ahead(root.dropped, now_secs) {
            continue;
        }
        root.dropped = 0;
        root.gapless = 0;
        root.pending_gapless = 0;
        root.seen.clear();
        root.last_poll = None;
        root.advance();
        save(&s.dir, root);
    }
}

/// Creates the store; with `dir`, existing files are loaded and checked again.
pub fn create_revocation_store(
    roots: Vec<RevocationRootConfig>,
    dir: Option<PathBuf>,
    poll: Duration,
    now_secs: i64,
) -> std::io::Result<RevocationStore> {
    let mut s = RevocationStore {
        dir,
        poll,
        answer: REVOCATION_ANSWER,
        roots: HashMap::new(),
        keys_dir: None,
    };
    if let Some(d) = &s.dir {
        std::fs::create_dir_all(d)?;
    }
    for r in roots {
        let root = load_root(&s.dir, r, now_secs);
        s.roots.insert(root.id.clone(), root);
    }
    Ok(s)
}

/// The file of a root in `revocations/` of a node (11.4): the highest `seq` it knows and the entries,
/// without a check.
pub(crate) fn stored_revocations(raw: &[u8]) -> Option<(u64, Vec<Vec<u8>>)> {
    let Ok(Value::Array(a)) = decode_value(raw) else {
        return None;
    };
    let [Value::Int(max), Value::Array(list), ..] = a.as_slice() else {
        return None;
    };
    let entry = |v: &Value| match v {
        Value::Bytes(b) => Some(b.clone()),
        _ => None,
    };
    let list = list.iter().map(entry).collect::<Option<_>>()?;
    Some(((*max).clamp(0, MAX_UINT) as u64, list))
}

fn load_root(dir: &Option<PathBuf>, r: RevocationRootConfig, now_secs: i64) -> RevRoot {
    let mut root = RevRoot {
        id: r.root_id,
        pq_key: r.root_pq_key,
        max_seq: 0,
        gapless: 0,
        seen: Default::default(),
        entries: HashMap::new(),
        dropped: 0,
        last_poll: None,
        polling: false,
        pending: Vec::new(),
        pending_max: 0,
        pending_gapless: 0,
    };
    let Some(raw) = dir
        .as_ref()
        .and_then(|d| std::fs::read(d.join(hex(&root.id))).ok())
    else {
        return root;
    };
    // [maxSeq, [* entry], gapless, ? dropped]; without gapless (older files) it catches up from 0
    if let Ok(Value::Array(a)) = decode_value(&raw)
        && let [Value::Int(max), Value::Array(list), rest @ ..] = a.as_slice()
        && rest.len() <= 2
    {
        let max = (*max).clamp(0, MAX_UINT) as u64;
        let uint = |i: usize| match rest.get(i) {
            Some(Value::Int(n)) if (0..=MAX_UINT).contains(n) => *n as u64,
            _ => 0,
        };
        let dropped = uint(1);
        let ahead = clock_was_ahead(dropped, now_secs);
        let gapless = if ahead || uint(0) > max { 0 } else { uint(0) };
        root.dropped = if ahead { 0 } else { dropped };
        let list = list.iter().filter_map(|e| match e {
            Value::Bytes(b) => Some(b.clone()),
            _ => None,
        });
        if root.waits_for_key() {
            root.pending = list.collect();
            root.pending_max = max;
            root.pending_gapless = gapless;
            return root;
        }
        root.max_seq = max;
        root.gapless = gapless;
        for b in list {
            add_to_root(&mut root, &b, now_secs);
        }
        root.advance();
    }
    root
}

/// Adds a root (`admin.roots.add`) and loads its file, if present (11.4:
/// files of removed roots are kept). Returns the stored revocation IDs. A known pq root
/// still waiting for its ML-DSA key takes over the given key at once (like
/// [`learn_root_pq_keys`]).
pub fn add_revocation_root(
    s: &mut RevocationStore,
    r: RevocationRootConfig,
    now_secs: i64,
) -> Vec<Vec<u8>> {
    if s.roots.contains_key(&r.root_id) {
        let Some(k) = r.root_pq_key else {
            return Vec::new();
        };
        return learn_root_pq_keys(s, |id| (id == r.root_id.as_slice()).then(|| k.clone()));
    }
    let root = load_root(&s.dir, r, now_secs);
    let ids = root
        .entries
        .values()
        .map(|(_, x)| x.revocation_id.clone())
        .collect();
    s.roots.insert(root.id.clone(), root);
    ids
}

/// Forgets a root (`admin.roots.remove`); its file is kept.
pub fn remove_revocation_root(s: &mut RevocationStore, root_id: &[u8]) {
    s.roots.remove(root_id);
}

fn add_to_root(
    root: &mut RevRoot,
    entry: &[u8],
    now_secs: i64,
) -> (RevocationResult, Option<Revocation>) {
    let Some(r) = verify_revocation(entry, &root.id, root.pq_key.as_deref()) else {
        return (RevocationResult::Invalid, None);
    };
    if let Some((_, old)) = root.entries.get(&r.seq) {
        let res = if old.revocation_id == r.revocation_id {
            RevocationResult::Known
        } else {
            RevocationResult::Conflict
        };
        return (res, Some(r));
    }
    root.max_seq = root.max_seq.max(r.seq);
    if expired(&r, now_secs) {
        root.drop_seq(r.seq, now_secs);
        root.advance();
        return (RevocationResult::Expired, Some(r));
    }
    root.entries.insert(r.seq, (entry.to_vec(), r.clone()));
    root.advance();
    (RevocationResult::Ok, Some(r))
}

fn sorted_seqs(root: &RevRoot, since: u64) -> Vec<u64> {
    let mut q: Vec<u64> = root
        .entries
        .keys()
        .copied()
        .filter(|q| *q > since)
        .collect();
    q.sort_unstable();
    q
}

fn save(dir: &Option<PathBuf>, root: &RevRoot) {
    let Some(d) = dir else { return };
    if root.waits_for_key() {
        return; // file stays as it is (11.4)
    }
    let list = sorted_seqs(root, 0)
        .into_iter()
        .map(|q| Value::Bytes(root.entries[&q].0.clone()))
        .collect();
    let mut file = vec![
        Value::Int(root.max_seq as i128),
        Value::Array(list),
        Value::Int(root.gapless as i128),
    ];
    if root.dropped > 0 {
        file.push(Value::Int(root.dropped as i128));
    }
    let Ok(raw) = encode_value(&Value::Array(file)) else {
        return;
    };
    let file = d.join(hex(&root.id));
    let tmp = d.join(format!("{}.tmp", hex(&root.id)));
    if std::fs::write(&tmp, raw).is_ok() {
        let _ = std::fs::rename(&tmp, &file);
    }
}

/// Checks and stores an entry. On `Ok` the revocation ID belongs in the authorizer.
pub fn add_revocation(
    s: &mut RevocationStore,
    entry: &[u8],
    now_secs: i64,
) -> (RevocationResult, Option<Revocation>) {
    let Some(p) = revocation_of(entry) else {
        return (RevocationResult::Invalid, None);
    };
    let dir = s.dir.clone();
    let Some(root) = s.roots.get_mut(&p.root_id).filter(|r| !r.waits_for_key()) else {
        // unknown, or pq root without ML-DSA key: cannot be checked (11.4)
        return (RevocationResult::Root, None);
    };
    let before = (root.max_seq, root.gapless);
    let res = add_to_root(root, entry, now_secs);
    if res.0 == RevocationResult::Ok || (root.max_seq, root.gapless) != before {
        save(&dir, root);
    }
    res
}

/// All stored revocation IDs (for the authorizer at startup).
pub fn revoked_ids(s: &RevocationStore) -> Vec<Vec<u8>> {
    s.roots
        .values()
        .flat_map(|r| r.entries.values().map(|(_, x)| x.revocation_id.clone()))
        .collect()
}

/// Answer to `$revocations(root-id, since)`: entries with `seq > since`, ascending, and
/// the highest `seq`; `None` if the root is unknown (result `null`).
pub fn revocations_since(
    s: &RevocationStore,
    root_id: &[u8],
    since: u64,
) -> Option<(Vec<Vec<u8>>, u64)> {
    let root = s.roots.get(root_id)?;
    let entries = sorted_seqs(root, since)
        .into_iter()
        .map(|q| root.entries[&q].0.clone())
        .collect();
    Some((entries, root.max_seq))
}

/// Highest `seq` of a root known without gaps, the `since` of the next poll (8.8);
/// `None` if the root is unknown.
pub fn revocations_gapless(s: &RevocationStore, root_id: &[u8]) -> Option<u64> {
    s.roots.get(root_id).map(|r| r.gapless)
}

/// Deletes expired entries (`until` passed, not 0; 8.8, 13.3). Returns the count.
pub fn prune_revocations(s: &mut RevocationStore, now_secs: i64) -> usize {
    let dir = s.dir.clone();
    let mut n = 0;
    for root in s.roots.values_mut() {
        let before = root.entries.len();
        let gone: Vec<u64> = root
            .entries
            .iter()
            .filter(|(_, (_, r))| expired(r, now_secs))
            .map(|(q, _)| *q)
            .collect();
        for q in gone {
            root.entries.remove(&q);
            root.drop_seq(q, now_secs);
        }
        if root.entries.len() != before {
            n += before - root.entries.len();
            save(&dir, root);
        }
    }
    n
}
