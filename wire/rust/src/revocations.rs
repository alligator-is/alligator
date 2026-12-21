//! Widerrufe verteilen (SPEC 8.8; PLANUNG 3.5): Prüfung signierter Einträge, Speicher pro
//! Root und Antworten auf `$revocations`. Gleiches Verhalten wie js/src/revocations.ts und
//! go/revocations.go (vectors/revocation.json).
//!
//! Offen (T9): Rust hat noch kein ML-DSA-65. Einträge im Profil `pq` gelten darum als
//! ungültig (fail-closed), bis die Prüfung da ist.

use crate::cbor::{Value, decode_value, encode_value};
use crate::roots::root_id_profile;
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

/// Prüft einen Eintrag gegen die Root-ID, streng nach 8.8. Profil `pq`: immer ungültig,
/// solange ML-DSA-65 fehlt (T9).
pub fn verify_revocation(
    entry: &[u8],
    root_id: &[u8],
    _root_pq_key: Option<&[u8]>,
) -> Option<Revocation> {
    let (a, r) = revocation_parts(entry)?;
    if r.root_id != root_id || root_id_profile(root_id) != "classic" || root_id.len() != 34 {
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
    let key = VerifyingKey::from_bytes(root_id[2..].try_into().ok()?).ok()?;
    let sig = Signature::from_slice(sig).ok()?;
    key.verify(&tbs, &sig).ok()?;
    Some(r)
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
    entries: HashMap<u64, (Vec<u8>, Revocation)>,
    pub(crate) last_poll: Option<Instant>,
    pub(crate) polling: bool,
}

/// Widerrufe pro Root. Der Aufrufer legt den Speicher in einen Mutex.
pub struct RevocationStore {
    dir: Option<PathBuf>,
    pub(crate) poll: Duration,
    pub(crate) roots: HashMap<Vec<u8>, RevRoot>,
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
        entries: HashMap::new(),
        last_poll: None,
        polling: false,
    };
    let Some(raw) = dir
        .as_ref()
        .and_then(|d| std::fs::read(d.join(hex(&root.id))).ok())
    else {
        return root;
    };
    if let Ok(Value::Array(a)) = decode_value(&raw)
        && let [Value::Int(max), Value::Array(list)] = a.as_slice()
    {
        root.max_seq = (*max).clamp(0, MAX_UINT) as u64;
        for e in list {
            if let Value::Bytes(b) = e {
                add_to_root(&mut root, b, now_secs);
            }
        }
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
        return (RevocationResult::Expired, Some(r));
    }
    root.entries.insert(r.seq, (entry.to_vec(), r.clone()));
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
    let list = sorted_seqs(root, 0)
        .into_iter()
        .map(|q| Value::Bytes(root.entries[&q].0.clone()))
        .collect();
    let Ok(raw) = encode_value(&Value::Array(vec![
        Value::Int(root.max_seq as i128),
        Value::Array(list),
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
    let Some(root) = s.roots.get_mut(&p.root_id) else {
        return (RevocationResult::Root, None);
    };
    let before = root.max_seq;
    let res = add_to_root(root, entry, now_secs);
    if res.0 == RevocationResult::Ok || root.max_seq != before {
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

/// Löscht abgelaufene Einträge (`bis` vorbei, nicht 0; 8.8, 14.3). Gibt die Zahl zurück.
pub fn prune_revocations(s: &mut RevocationStore, now_secs: i64) -> usize {
    let dir = s.dir.clone();
    let mut n = 0;
    for root in s.roots.values_mut() {
        let before = root.entries.len();
        root.entries.retain(|_, (_, r)| !expired(r, now_secs));
        if root.entries.len() != before {
            n += before - root.entries.len();
            save(&dir, root);
        }
    }
    n
}
