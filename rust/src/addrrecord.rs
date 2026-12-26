//! Address record (SPEC 2): COSE_Sign1 with Ed25519 over `[peer-id, seq, [* multiaddr], ttl,
//! ? static-ek]`, `external_aad = "alligator/2 addr"`; verification, creation and store
//! with "highest seq wins". Same behaviour as go/addrrecord.go and
//! js/src/addrrecord.ts (vectors/address-record.json).

use crate::cbor::{Value, decode_value, encode_value};
use crate::identity::{Identity, PeerId, parse_peer_id, peer_id_ed25519, verify_static_key};
use crate::multiaddr::check_peer_addr;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use std::collections::HashMap;

/// A record has at most this many addresses.
pub const MAX_RECORD_ADDRS: usize = 16;
/// Size of a record without static-ek in bytes.
pub const MAX_RECORD_LEN: usize = 1024;
/// Longest validity in seconds (7 days).
pub const MAX_RECORD_TTL: u64 = 7 * 24 * 3600;
/// How far seq may lie in the future (ms).
pub const MAX_RECORD_FUTURE_MS: u64 = 5 * 60 * 1000;
/// Entries in the store before the earliest-expiring one is evicted.
pub const DEFAULT_ADDRESS_BOOK_SIZE: usize = 10_000;

const ADDR_AAD: &[u8] = b"alligator/2 addr";
const HDR_EDDSA: &[u8] = &[0xa1, 0x01, 0x27]; // {1: -8}
/// static-ek as CBOR bstr: header 0x59 + 2 bytes length + 1184 bytes.
pub(crate) const STATIC_EK_OVERHEAD: usize = 3 + 1184;
const MAX_SAFE_INT: i128 = (1 << 53) - 1;

/// The verified payload of a record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AddressRecord {
    pub peer_id: PeerId,
    pub seq: u64,
    pub addrs: Vec<Vec<u8>>,
    pub ttl: u64,
    /// Profile pq only, optional.
    pub static_ek: Option<Vec<u8>>,
}

/// Invalid record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AddressRecordError;

impl std::fmt::Display for AddressRecordError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "invalid address record")
    }
}

impl std::error::Error for AddressRecordError {}

fn tbs(payload: &[u8]) -> Vec<u8> {
    encode_value(&Value::Array(vec![
        Value::Text("Signature1".into()),
        Value::Bytes(HDR_EDDSA.to_vec()),
        Value::Bytes(ADDR_AAD.to_vec()),
        Value::Bytes(payload.to_vec()),
    ]))
    .expect("encodable")
}

fn cose(payload: Vec<u8>, sig: Vec<u8>) -> Vec<u8> {
    encode_value(&Value::Array(vec![
        Value::Bytes(HDR_EDDSA.to_vec()),
        Value::Map(vec![]),
        Value::Bytes(payload),
        Value::Bytes(sig),
    ]))
    .expect("encodable")
}

/// Signs a record (seq = `now_ms`); in profile pq optionally with the static
/// ML-KEM key.
pub fn create_address_record(
    id: &Identity,
    addrs: &[Vec<u8>],
    ttl: u64,
    now_ms: u64,
    with_static_ek: bool,
) -> Result<Vec<u8>, AddressRecordError> {
    let mut p = vec![
        Value::Bytes(id.peer_id.0.clone()),
        Value::Int(now_ms.into()),
        Value::Array(addrs.iter().map(|a| Value::Bytes(a.clone())).collect()),
        Value::Int(ttl.into()),
    ];
    if with_static_ek {
        let k = id.mlkem.as_ref().ok_or(AddressRecordError)?;
        p.push(Value::Bytes(k.ek.clone()));
    }
    let payload = encode_value(&Value::Array(p)).map_err(|_| AddressRecordError)?;
    let sig = SigningKey::from_bytes(&id.seed).sign(&tbs(&payload));
    let rec = cose(payload, sig.to_bytes().to_vec());
    parse_address_record(&rec)?;
    Ok(rec)
}

fn uint(v: &Value) -> Option<u64> {
    match v {
        Value::Int(n) if (0..=MAX_SAFE_INT).contains(n) => Some(*n as u64),
        _ => None,
    }
}

/// Verifies a record strictly per SPEC 2, without time: COSE structure, canonical encoding,
/// signature with the key from the peer ID, addresses, ttl, size and in profile pq the
/// static-ek against the peer ID.
pub fn parse_address_record(rec: &[u8]) -> Result<AddressRecord, AddressRecordError> {
    let e = AddressRecordError;
    let Ok(Value::Array(a)) = decode_value(rec) else {
        return Err(e);
    };
    let [
        Value::Bytes(prot),
        Value::Map(unprot),
        Value::Bytes(payload),
        Value::Bytes(sig),
    ] = a.as_slice()
    else {
        return Err(e);
    };
    if prot.as_slice() != HDR_EDDSA || !unprot.is_empty() || sig.len() != 64 {
        return Err(e);
    }
    if cose(payload.clone(), sig.clone()) != rec {
        return Err(e);
    }
    let Ok(pv @ Value::Array(_)) = decode_value(payload) else {
        return Err(e);
    };
    if encode_value(&pv).ok().as_deref() != Some(payload.as_slice()) {
        return Err(e);
    }
    let Value::Array(p) = pv else { unreachable!() };
    if p.len() != 4 && p.len() != 5 {
        return Err(e);
    }
    let (Value::Bytes(pid), Some(seq), Value::Array(list), Some(ttl)) =
        (&p[0], uint(&p[1]), &p[2], uint(&p[3]))
    else {
        return Err(e);
    };
    if !(1..=MAX_RECORD_TTL).contains(&ttl) || list.len() > MAX_RECORD_ADDRS {
        return Err(e);
    }
    let peer_id = parse_peer_id(pid).map_err(|_| e)?;
    let mut addrs = Vec::with_capacity(list.len());
    for x in list {
        let Value::Bytes(b) = x else { return Err(e) };
        check_peer_addr(b).map_err(|_| e)?;
        addrs.push(b.clone());
    }
    let mut size = rec.len();
    let static_ek = match p.get(4) {
        None => None,
        Some(Value::Bytes(ek)) => {
            verify_static_key(&peer_id, ek).map_err(|_| e)?;
            size -= STATIC_EK_OVERHEAD.min(size);
            Some(ek.clone())
        }
        Some(_) => return Err(e),
    };
    if size > MAX_RECORD_LEN {
        return Err(e);
    }
    let key = VerifyingKey::from_bytes(peer_id_ed25519(&peer_id).try_into().map_err(|_| e)?)
        .map_err(|_| e)?;
    let sig = Signature::from_slice(sig).map_err(|_| e)?;
    key.verify(&tbs(payload), &sig).map_err(|_| e)?;
    Ok(AddressRecord {
        peer_id,
        seq,
        addrs,
        ttl,
        static_ek,
    })
}

/// The record is valid up to and including `seq + ttl·1000` (Unix time in ms).
pub fn record_expired(r: &AddressRecord, now_ms: u64) -> bool {
    now_ms > r.seq + r.ttl * 1000
}

/// Result of [`put_address_record`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PutResult {
    Ok,
    Known,
    Old,
    Expired,
    Future,
    Invalid,
}

impl PutResult {
    /// The result as its text code from SPEC 2: `ok`, `known`, `old`, `expired`,
    /// `future` or `invalid`.
    pub fn code(&self) -> &'static str {
        match self {
            PutResult::Ok => "ok",
            PutResult::Known => "known",
            PutResult::Old => "old",
            PutResult::Expired => "expired",
            PutResult::Future => "future",
            PutResult::Invalid => "invalid",
        }
    }
}

/// Store: per peer ID the record with the highest seq.
pub struct AddressBook {
    max: usize,
    entries: HashMap<Vec<u8>, (Vec<u8>, AddressRecord)>,
}

/// Creates a store; 0 means [`DEFAULT_ADDRESS_BOOK_SIZE`].
pub fn create_address_book(max: usize) -> AddressBook {
    AddressBook {
        max: if max == 0 {
            DEFAULT_ADDRESS_BOOK_SIZE
        } else {
            max
        },
        entries: HashMap::new(),
    }
}

/// Verifies a record and accepts it if seq is greater than that of the stored one. If
/// the store is full, the entry that expires earliest is evicted.
pub fn put_address_record(
    b: &mut AddressBook,
    rec: &[u8],
    now_ms: u64,
) -> (PutResult, Option<AddressRecord>) {
    put_address_record_of(b, rec, now_ms, None)
}

/// `put_address_record`; with `peer` only a record of this peer is right, any other is `Invalid`.
pub(crate) fn put_address_record_of(
    b: &mut AddressBook,
    rec: &[u8],
    now_ms: u64,
    peer: Option<&PeerId>,
) -> (PutResult, Option<AddressRecord>) {
    let Ok(r) = parse_address_record(rec) else {
        return (PutResult::Invalid, None);
    };
    if peer.is_some_and(|p| *p != r.peer_id) {
        return (PutResult::Invalid, None);
    }
    if r.seq > now_ms + MAX_RECORD_FUTURE_MS {
        return (PutResult::Future, Some(r));
    }
    if record_expired(&r, now_ms) {
        return (PutResult::Expired, Some(r));
    }
    let k = r.peer_id.0.clone();
    match b.entries.get(&k) {
        Some((old, _)) if old.as_slice() == rec => return (PutResult::Known, Some(r)),
        Some((_, o)) if r.seq <= o.seq => return (PutResult::Old, Some(r)),
        Some(_) => {}
        None if b.entries.len() >= b.max => {
            let victim = b
                .entries
                .iter()
                .min_by(|(ka, (_, a)), (kb, (_, c))| {
                    (a.seq + a.ttl * 1000, *ka).cmp(&(c.seq + c.ttl * 1000, *kb))
                })
                .map(|(kk, _)| kk.clone());
            if let Some(v) = victim {
                b.entries.remove(&v);
            }
        }
        None => {}
    }
    b.entries.insert(k, (rec.to_vec(), r.clone()));
    (PutResult::Ok, Some(r))
}

/// The stored record of a peer ID, as long as it is valid.
pub fn get_address_record(
    b: &mut AddressBook,
    peer: &PeerId,
    now_ms: u64,
) -> Option<(Vec<u8>, AddressRecord)> {
    let (rec, r) = b.entries.get(&peer.0)?;
    if record_expired(r, now_ms) {
        b.entries.remove(&peer.0);
        return None;
    }
    Some((rec.clone(), r.clone()))
}

/// Removes the record of a peer (deletion, 13.4); `false` if there was none.
pub fn forget_address_record(b: &mut AddressBook, peer: &PeerId) -> bool {
    b.entries.remove(&peer.0).is_some()
}
