//! Widerrufe verteilen (SPEC 8.8; PLANUNG 3.5): Prüfung signierter Einträge, Speicher pro
//! Root und Antworten auf `$revocations`. Gleiches Verhalten wie js/src/revocations.ts und
//! go/revocations.go (vectors/revocation.json).
//!
//! Einträge im Profil `pq` tragen zwei Signaturen (Ed25519 und ML-DSA-65); beide müssen
//! gültig sein.

use crate::cbor::{Value, decode_value, encode_value};
use crate::roots::{mldsa_verify, root_id_profile, root_pq_key_matches};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// Abfrageintervall pro Root (SPEC 8.8: mindestens alle 15 min).
pub const REVOCATION_POLL: Duration = Duration::from_secs(15 * 60);
/// Höchstens so viele Einträge nimmt eine Abfrage an.
pub const MAX_REVOCATIONS_PER_POLL: usize = 10_000;
/// Grenze wie in JS (`Number.MAX_SAFE_INTEGER`), damit alle drei gleich entscheiden.
const MAX_UINT: i128 = (1 << 53) - 1;

const REVOKE_AAD: &[u8] = b"alligator-wire/2 revoke";
const HDR_EDDSA: [u8; 3] = [0xa1, 0x01, 0x27];
/// `{1: -49}` (ML-DSA-65).
const HDR_MLDSA65: [u8; 4] = [0xa1, 0x01, 0x38, 0x30];

/// Die Payload eines Widerrufs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Revocation {
    pub root_id: Vec<u8>,
    pub seq: u64,
    pub revocation_id: Vec<u8>,
    pub bis: u64,
}

/// Liest `[root-id, seq: uint, revocation-id (64 Byte), bis: uint]` ohne Signatur.
pub fn parse_revocation_payload(payload: &[u8]) -> Option<Revocation> {
    let Ok(Value::Array(a)) = decode_value(payload) else {
        return None;
    };
    match a.as_slice() {
        [
            Value::Bytes(rid),
            Value::Int(seq),
            Value::Bytes(id),
            Value::Int(bis),
        ] if id.len() == 64 && (0..=MAX_UINT).contains(seq) && (0..=MAX_UINT).contains(bis) => {
            Some(Revocation {
                root_id: rid.clone(),
                seq: *seq as u64,
                revocation_id: id.clone(),
                bis: *bis as u64,
            })
        }
        _ => None,
    }
}

fn empty_map(v: &Value) -> bool {
    matches!(v, Value::Map(m) if m.is_empty())
}

/// Teile eines Eintrags: das COSE-Array und die gelesene Payload.
fn revocation_parts(entry: &[u8]) -> Option<(Vec<Value>, Revocation)> {
    let Ok(Value::Array(a)) = decode_value(entry) else {
        return None;
    };
    if a.len() != 4 || !empty_map(&a[1]) {
        return None;
    }
    let Value::Bytes(payload) = &a[2] else {
        return None;
    };
    let r = parse_revocation_payload(payload)?;
    Some((a, r))
}

fn verify_ed(key: &[u8], msg: &[u8], sig: &[u8]) -> Option<()> {
    let key = VerifyingKey::from_bytes(key.try_into().ok()?).ok()?;
    key.verify(msg, &Signature::from_slice(sig).ok()?).ok()
}

/// Prüft einen Eintrag gegen die Root-ID, streng nach 8.8. Profil `pq`: COSE_Sign mit
/// Ed25519 und ML-DSA-65; `root_pq_key` muss zum Hash in der Root-ID passen.
pub fn verify_revocation(
    entry: &[u8],
    root_id: &[u8],
    root_pq_key: Option<&[u8]>,
) -> Option<Revocation> {
    let (a, r) = revocation_parts(entry)?;
    if r.root_id != root_id {
        return None;
    }
    if root_id_profile(root_id) == "pq" {
        let pq_key = root_pq_key.filter(|k| root_pq_key_matches(root_id, k))?;
        let (Value::Bytes(body), Value::Bytes(payload), Value::Array(sigs)) = (&a[0], &a[2], &a[3])
        else {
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
                        Value::Bytes(REVOKE_AAD.to_vec()),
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
        verify_ed(&root_id[4..36], &tbs_ed, &sig_ed)?;
        return mldsa_verify(pq_key, &tbs_pq, b"", &sig_pq).then_some(r);
    }
    if root_id.len() != 34 {
        return None;
    }
    let (Value::Bytes(prot), Value::Bytes(payload), Value::Bytes(sig)) = (&a[0], &a[2], &a[3])
    else {
        return None;
    };
    if prot.as_slice() != HDR_EDDSA {
        return None;
    }
    let tbs = encode_value(&Value::Array(vec![
        Value::Text("Signature1".into()),
        Value::Bytes(prot.clone()),
        Value::Bytes(REVOKE_AAD.to_vec()),
        Value::Bytes(payload.clone()),
    ]))
    .ok()?;
    verify_ed(&root_id[2..], &tbs, sig)?;
    Some(r)
}

/// Übernimmt ML-DSA-65-Schlüssel, die der Speicher noch nicht kennt (Profil `pq`), etwa aus
/// dem Authorizer, der sie mit dem ersten gültigen Token gelernt hat (8.11), speichert sie
/// in `keys_dir` und prüft die wartenden Einträge aus der Datei. Gibt deren Revocation-IDs
/// zurück; der Aufrufer gibt sie dem Authorizer.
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

/// Ergebnis von `add_revocation`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevocationResult {
    Ok,
    Known,
    Expired,
    Root,
    Invalid,
}

impl RevocationResult {
    pub fn code(&self) -> &'static str {
        match self {
            RevocationResult::Ok => "ok",
            RevocationResult::Known => "known",
            RevocationResult::Expired => "expired",
            RevocationResult::Root => "root",
            RevocationResult::Invalid => "invalid",
        }
    }
}

/// Ein konfigurierter Root.
pub struct RevocationRootConfig {
    pub root_id: Vec<u8>,
    pub root_pq_key: Option<Vec<u8>>,
}

pub(crate) struct RevRoot {
    pub(crate) id: Vec<u8>,
    pq_key: Option<Vec<u8>>,
    pub(crate) max_seq: u64,
    /// Höchste `seq`, bis zu der jede bekannt ist (gespeichert, abgelaufen oder gelöscht);
    /// das `since` der nächsten Abfrage (8.8).
    pub(crate) gapless: u64,
    /// Bekannte seqs über `gapless` ohne gespeicherten Eintrag.
    seen: std::collections::HashSet<u64>,
    entries: HashMap<u64, (Vec<u8>, Revocation)>,
    pub(crate) last_poll: Option<Instant>,
    pub(crate) polling: bool,
    /// Einträge aus der Datei eines pq-Roots, solange sein ML-DSA-Schlüssel fehlt (11.4);
    /// sie werden geprüft, sobald er bekannt ist. Bis dahin bleibt die Datei, wie sie ist.
    pending: Vec<Vec<u8>>,
    pending_max: u64,
    pending_gapless: u64,
}

impl RevRoot {
    /// `gapless` heben, so weit die seqs darüber lückenlos bekannt sind.
    fn advance(&mut self) {
        loop {
            let q = self.gapless + 1;
            if !self.seen.remove(&q) && !self.entries.contains_key(&q) {
                return;
            }
            self.gapless = q;
        }
    }

    /// Merkt sich eine bekannte seq ohne gespeicherten Eintrag.
    fn saw(&mut self, q: u64) {
        if q > self.gapless {
            self.seen.insert(q);
        }
    }

    /// pq-Root ohne ML-DSA-Schlüssel: seine Widerrufe lassen sich nicht prüfen.
    fn waits_for_key(&self) -> bool {
        self.pq_key.is_none() && root_id_profile(&self.id) == "pq"
    }
}

/// Widerrufe pro Root. Der Aufrufer legt den Speicher in einen Mutex.
pub struct RevocationStore {
    dir: Option<PathBuf>,
    pub(crate) poll: Duration,
    pub(crate) roots: HashMap<Vec<u8>, RevRoot>,
    /// Gelernte ML-DSA-Schlüssel als `<root-id hex>.pq` dorthin schreiben (11.4).
    pub keys_dir: Option<PathBuf>,
}

/// Liest `roots/<root-id hex>.pq` für die pq-Roots (11.4). Dateien, die nicht zum Hash in
/// der Root-ID passen, werden übergangen.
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
    r.bis != 0 && (r.bis as i64) < now_secs
}

/// Legt den Speicher an; mit `dir` werden vorhandene Dateien geladen und wieder geprüft.
pub fn create_revocation_store(
    roots: Vec<RevocationRootConfig>,
    dir: Option<PathBuf>,
    poll: Duration,
    now_secs: i64,
) -> std::io::Result<RevocationStore> {
    let mut s = RevocationStore {
        dir,
        poll,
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

fn load_root(dir: &Option<PathBuf>, r: RevocationRootConfig, now_secs: i64) -> RevRoot {
    let mut root = RevRoot {
        id: r.root_id,
        pq_key: r.root_pq_key,
        max_seq: 0,
        gapless: 0,
        seen: Default::default(),
        entries: HashMap::new(),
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
    // [maxSeq, [* eintrag], gapless]; ohne gapless (ältere Dateien) wird ab 0 nachgeholt
    if let Ok(Value::Array(a)) = decode_value(&raw)
        && let [Value::Int(max), Value::Array(list), rest @ ..] = a.as_slice()
        && rest.len() <= 1
    {
        let max = (*max).clamp(0, MAX_UINT) as u64;
        let gapless = match rest {
            [Value::Int(g)] if *g >= 0 && (*g as u64) <= max => *g as u64,
            _ => 0,
        };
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

/// Nimmt einen Root auf (`admin.roots.add`) und lädt seine Datei, falls vorhanden (11.4:
/// Dateien entfernter Roots bleiben liegen). Gibt die gespeicherten Revocation-IDs zurück.
pub fn add_revocation_root(
    s: &mut RevocationStore,
    r: RevocationRootConfig,
    now_secs: i64,
) -> Vec<Vec<u8>> {
    if s.roots.contains_key(&r.root_id) {
        return Vec::new();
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

/// Vergisst einen Root (`admin.roots.remove`); seine Datei bleibt liegen.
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
    if root.entries.contains_key(&r.seq) {
        return (RevocationResult::Known, Some(r));
    }
    root.max_seq = root.max_seq.max(r.seq);
    if expired(&r, now_secs) {
        root.saw(r.seq);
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
        return; // Datei bleibt, wie sie ist (11.4)
    }
    let list = sorted_seqs(root, 0)
        .into_iter()
        .map(|q| Value::Bytes(root.entries[&q].0.clone()))
        .collect();
    let Ok(raw) = encode_value(&Value::Array(vec![
        Value::Int(root.max_seq as i128),
        Value::Array(list),
        Value::Int(root.gapless as i128),
    ])) else {
        return;
    };
    let file = d.join(hex(&root.id));
    let tmp = d.join(format!("{}.tmp", hex(&root.id)));
    if std::fs::write(&tmp, raw).is_ok() {
        let _ = std::fs::rename(&tmp, &file);
    }
}

/// Prüft und speichert einen Eintrag. Bei `Ok` gehört die Revocation-ID in den Authorizer.
pub fn add_revocation(
    s: &mut RevocationStore,
    entry: &[u8],
    now_secs: i64,
) -> (RevocationResult, Option<Revocation>) {
    let Some((_, p)) = revocation_parts(entry) else {
        return (RevocationResult::Invalid, None);
    };
    let dir = s.dir.clone();
    let Some(root) = s.roots.get_mut(&p.root_id).filter(|r| !r.waits_for_key()) else {
        // unbekannt, oder pq-Root ohne ML-DSA-Schlüssel: nicht prüfbar (11.4)
        return (RevocationResult::Root, None);
    };
    let before = (root.max_seq, root.gapless);
    let res = add_to_root(root, entry, now_secs);
    if res.0 == RevocationResult::Ok || (root.max_seq, root.gapless) != before {
        save(&dir, root);
    }
    res
}

/// Alle gespeicherten Revocation-IDs (für den Authorizer beim Start).
pub fn revoked_ids(s: &RevocationStore) -> Vec<Vec<u8>> {
    s.roots
        .values()
        .flat_map(|r| r.entries.values().map(|(_, x)| x.revocation_id.clone()))
        .collect()
}

/// Antwort auf `$revocations(root-id, since)`: Einträge mit `seq > since`, aufsteigend, und
/// die höchste `seq`; `None`, wenn der Root unbekannt ist (Ergebnis `null`).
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

/// Höchste lückenlos bekannte `seq` eines Roots, das `since` der nächsten Abfrage (8.8);
/// `None`, wenn der Root unbekannt ist.
pub fn revocations_gapless(s: &RevocationStore, root_id: &[u8]) -> Option<u64> {
    s.roots.get(root_id).map(|r| r.gapless)
}

/// Löscht abgelaufene Einträge (`bis` vorbei, nicht 0; 8.8, 14.3). Gibt die Zahl zurück.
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
            root.saw(q);
        }
        if root.entries.len() != before {
            n += before - root.entries.len();
            save(&dir, root);
        }
    }
    n
}
