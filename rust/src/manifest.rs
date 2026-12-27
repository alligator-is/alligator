//! Manifest (SPEC 7): `[* [name, id, kind]]`, sorted bytewise by the UTF-8 of the name.

use crate::cbor::{Value, decode_value, encode_value};
use crate::frames::MAX_FRAME_UINT;
use crate::hello::HASH_SIZE;
use crate::identity::PeerId;
use blake2::{Blake2s256, Digest};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// Kinds of a call (SPEC 6).
pub const KIND_CALL: u8 = 0;
/// Arguments and an input stream → result.
pub const KIND_INPUT: u8 = 1;
/// Arguments → output stream and result.
pub const KIND_OUTPUT: u8 = 2;
/// Input and output stream (`KIND_INPUT | KIND_OUTPUT`).
pub const KIND_DUPLEX: u8 = 3;
/// Arguments only, no response and no call ID.
pub const KIND_NOTIFY: u8 = 4;

/// IDs of the protocol methods (SPEC 7.1); 0–7 are reserved.
pub const METHOD_MANIFEST: u64 = 0;
/// `$token [token-ref]`: fetch a token of the peer (8.7, 8.11).
pub const METHOD_TOKEN: u64 = 1;
/// `$lookup [peer-id]`: the address record of a peer (2).
pub const METHOD_LOOKUP: u64 = 2;
/// `$revocations [root-id, since]`: revocation entries of a root after `since` (8.8).
pub const METHOD_REVOCATIONS: u64 = 3;
/// `$describe []`: descriptions of the methods (7.2).
pub const METHOD_DESCRIBE: u64 = 4;
/// `$present [[* token-ref]]`: present own tokens (8.7).
pub const METHOD_PRESENT: u64 = 5;
/// Sign of life while calls are open (SPEC 4, 7.1): `[]` → `null`.
pub const METHOD_PING: u64 = 6;
/// Redeem an invitation (PLANUNG EL9).
pub const METHOD_INVITE: u64 = 7;
/// NOTIFY `[reason]`: the sender closes, later CALLs get 421 (PLANUNG VM11); the first
/// ID of the protocol range 2^20 to 2^21 - 1 (SPEC 7.1).
pub const METHOD_GOAWAY: u64 = 1 << 20;
/// NOTIFY `[* method]`: methods of the sender that take fast data (SPEC 5.7).
pub const METHOD_FAST: u64 = (1 << 20) + 1;
/// First ID of application methods; 0–7 belong to the protocol (SPEC 7.1).
pub const FIRST_APP_METHOD_ID: u64 = 8;
/// IDs 2^20 to 2^21 − 1 also belong to the protocol (PLANUNG EL22): never in a manifest.
pub const PROTOCOL_IDS_HIGH: std::ops::RangeInclusive<u64> = (1 << 20)..=((1 << 21) - 1);

/// 0–7 or 2^20 to 2^21 − 1 (SPEC 7, PLANUNG EL22).
pub fn is_protocol_id(id: u64) -> bool {
    id < FIRST_APP_METHOD_ID || PROTOCOL_IDS_HIGH.contains(&id)
}

/// Upper bound of the manifest cache (PLANUNG S5).
pub const DEFAULT_MANIFEST_CACHE_SIZE: usize = 1000;

/// Upper bound of the manifest cache in bytes, about what the manifests take in memory (SPEC 9.2).
pub const MANIFEST_CACHE_BYTES: usize = 8 << 20;

/// Error when reading or checking a manifest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ManifestError {
    /// Manifest does not conform to SPEC 7.
    Invalid,
    /// The bytes do not match the manifest-hash.
    Hash,
    /// A schema in the description of a method is broken (7.2): method and error.
    Schema(String),
    /// Own methods break SPEC 7, e.g. two with the same name or ID: which and why.
    Methods(String),
}

impl std::fmt::Display for ManifestError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ManifestError::Invalid => write!(f, "invalid manifest"),
            ManifestError::Hash => write!(f, "manifest-hash does not match"),
            ManifestError::Schema(s) | ManifestError::Methods(s) => {
                write!(f, "invalid manifest: {s}")
            }
        }
    }
}

impl std::error::Error for ManifestError {}

/// An entry in the manifest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Method {
    pub name: String,
    pub id: u64,
    pub kind: u8,
}

/// What breaks SPEC 7 in these methods, with their names; `None`: nothing.
fn methods_fault(methods: &[Method]) -> Option<String> {
    let mut names = HashSet::new();
    let mut ids = HashMap::new();
    for Method { name, id, kind } in methods {
        if name.is_empty() || name.starts_with('$') {
            return Some(format!(
                "method name {name:?}: not empty and without $ in front"
            ));
        }
        if !names.insert(name.as_str()) {
            return Some(format!(
                "two methods are called {name:?}; every name may be used once"
            ));
        }
        if is_protocol_id(*id) || *id > MAX_FRAME_UINT {
            return Some(format!(
                "method {name:?}: ID {id} is not allowed; use {FIRST_APP_METHOD_ID} or higher"
            ));
        }
        if let Some(other) = ids.insert(*id, name.as_str()) {
            return Some(format!(
                "methods {other:?} and {name:?} have the same ID {id}; every ID may be used once"
            ));
        }
        if *kind > KIND_NOTIFY {
            return Some(format!("method {name:?}: unknown kind {kind}"));
        }
    }
    None
}

/// Checks the methods, sorts them by name (bytewise UTF-8) and encodes them canonically; the
/// error names the methods.
pub fn encode_manifest(methods: &[Method]) -> Result<Vec<u8>, ManifestError> {
    if let Some(fault) = methods_fault(methods) {
        return Err(ManifestError::Methods(fault));
    }
    let mut sorted = methods.to_vec();
    sorted.sort_by(|a, b| a.name.as_bytes().cmp(b.name.as_bytes()));
    let v = Value::Array(
        sorted
            .into_iter()
            .map(|m| {
                Value::Array(vec![
                    Value::Text(m.name),
                    Value::Int(m.id as i128),
                    Value::Int(m.kind as i128),
                ])
            })
            .collect(),
    );
    encode_value(&v).map_err(|_| ManifestError::Invalid)
}

/// Reads manifest bytes: canonical, strictly sorted, names and IDs unique, IDs from 8, kind 0–4.
pub fn decode_manifest(b: &[u8]) -> Result<Vec<Method>, ManifestError> {
    let bad = ManifestError::Invalid;
    let Ok(Value::Array(a)) = decode_value(b) else {
        return Err(bad);
    };
    let mut out: Vec<Method> = Vec::with_capacity(a.len());
    for e in a {
        let Value::Array(t) = e else { return Err(bad) };
        let [Value::Text(name), Value::Int(id), Value::Int(kind)] = t.as_slice() else {
            return Err(bad);
        };
        if !(0..=MAX_FRAME_UINT as i128).contains(id) || !(0..=KIND_NOTIFY as i128).contains(kind) {
            return Err(bad);
        }
        if out
            .last()
            .is_some_and(|p| p.name.as_bytes() >= name.as_bytes())
        {
            return Err(bad); // not sorted or duplicate
        }
        out.push(Method {
            name: name.clone(),
            id: *id as u64,
            kind: *kind as u8,
        });
    }
    if methods_fault(&out).is_some() {
        return Err(ManifestError::Invalid);
    }
    Ok(out)
}

/// manifest-hash = BLAKE2s-256(manifest bytes)[0..16].
pub fn manifest_hash(b: &[u8]) -> [u8; HASH_SIZE] {
    let mut h = [0u8; HASH_SIZE];
    h.copy_from_slice(&Blake2s256::digest(b)[..HASH_SIZE]);
    h
}

/// Checks the result of `$manifest` against the manifest-hash from the HELLO and reads it.
pub fn verify_manifest(result: &Value, hash: &[u8]) -> Result<Vec<Method>, ManifestError> {
    let Value::Bytes(b) = result else {
        return Err(ManifestError::Invalid);
    };
    if manifest_hash(b).as_slice() != hash {
        return Err(ManifestError::Hash);
    }
    decode_manifest(b)
}

/// Looks up a method by name in the (sorted) manifest.
pub fn find_method<'a>(methods: &'a [Method], name: &str) -> Option<&'a Method> {
    methods
        .binary_search_by(|m| m.name.as_bytes().cmp(name.as_bytes()))
        .ok()
        .map(|i| &methods[i])
}

/// Cache of verified manifests by (peer ID, manifest-hash) with LRU, bounded by number and by bytes
/// (PLANUNG S5, VM23). A node has one for all its connections (SPEC 7), in a `Mutex`.
pub struct ManifestCache {
    pub max: usize,
    pub max_bytes: usize,
    bytes: usize,
    tick: u64,
    entries: HashMap<(PeerId, Vec<u8>), CacheEntry>,
}

struct CacheEntry {
    used: u64,
    bytes: usize,
    methods: Arc<Vec<Method>>,
}

/// `max == 0` = [`DEFAULT_MANIFEST_CACHE_SIZE`].
pub fn create_manifest_cache(max: usize) -> ManifestCache {
    ManifestCache {
        max: if max == 0 {
            DEFAULT_MANIFEST_CACHE_SIZE
        } else {
            max
        },
        max_bytes: MANIFEST_CACHE_BYTES,
        bytes: 0,
        tick: 0,
        entries: HashMap::new(),
    }
}

/// The cached manifest of the peer with this manifest-hash, if any; counts as a use.
pub fn cache_get(c: &mut ManifestCache, peer: &PeerId, hash: &[u8]) -> Option<Arc<Vec<Method>>> {
    c.tick += 1;
    let tick = c.tick;
    let e = c.entries.get_mut(&(peer.clone(), hash.to_vec()))?;
    e.used = tick;
    Some(e.methods.clone())
}

/// Stores a verified manifest; above an upper bound the least recently used entries go, one that is
/// too large alone at once (its connection still has it).
pub fn cache_put(c: &mut ManifestCache, peer: &PeerId, hash: &[u8], methods: Arc<Vec<Method>>) {
    c.tick += 1;
    // about what it takes in memory
    let bytes = methods.iter().map(|m| 64 + m.name.len()).sum();
    c.bytes += bytes;
    let e = CacheEntry {
        used: c.tick,
        bytes,
        methods,
    };
    if let Some(old) = c.entries.insert((peer.clone(), hash.to_vec()), e) {
        c.bytes -= old.bytes;
    }
    while c.entries.len() > c.max || c.bytes > c.max_bytes {
        let oldest = c.entries.iter().min_by_key(|(_, e)| e.used);
        let Some(k) = oldest.map(|(k, _)| k.clone()) else {
            break;
        };
        c.bytes -= c.entries.remove(&k).map_or(0, |e| e.bytes);
    }
}

/// Number of cached manifests.
pub fn cache_len(c: &ManifestCache) -> usize {
    c.entries.len()
}
