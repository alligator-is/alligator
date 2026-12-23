//! Keys and entries of the own DHT (SPEC 2.1, PLANUNG DH4, DH7, DH8): everything derived from the
//! network key, and the entry that carries the encrypted address record of a peer, signed with
//! its blinded key of the day. No network. Same behaviour as go/dht_entry.go and
//! js/src/dht-entry.ts (vectors/dht.json).

use crate::addrrecord::{
    MAX_RECORD_ADDRS, MAX_RECORD_FUTURE_MS, create_address_record, parse_address_record,
};
use crate::cbor::{Value, decode_value, encode_value};
use crate::dht_blind::{
    blake2s_keyed, blind_public_key, create_blinded_key, dht_blind_factor, sign_blinded,
};
use crate::identity::{Identity, IdentityError, PeerId, peer_id_ed25519, verify_ed25519};
use crate::multiaddr::check_peer_addr;
use blake2::{Blake2s256, Digest};
use chacha20poly1305::aead::Aead;
use chacha20poly1305::{ChaCha20Poly1305, KeyInit};

/// An address record in the DHT has at most this many bytes.
pub const DHT_MAX_RECORD_LEN: usize = 768;
/// Length of `ct` in every entry: nonce, length, record padded to `DHT_MAX_RECORD_LEN`, tag. One
/// length for all, so that it says nothing about the owner.
pub const DHT_SEALED_RECORD_LEN: usize = 12 + 2 + DHT_MAX_RECORD_LEN + 16;
/// An entry is valid at most this long after the end of its day.
pub const DHT_DAY_GRACE_MS: u64 = 3_600_000;
const DAY_MS: u64 = 86_400_000;
const TARGET_LABEL: &[u8] = b"alligator/2 dht key";
const ENTRY_LABEL: &[u8] = b"alligator/2 dht entry";

/// What is wrong with bytes or fields of the own DHT.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DhtError {
    /// Bytes that are not a dht-entry, or an entry that cannot be made.
    Entry,
    /// Bytes that are not a message of the DHT.
    Message,
    /// A packet of a wrong size, from another network or with wrong padding.
    Packet,
    /// An address that does not belong into a record.
    Addr,
}

impl std::fmt::Display for DhtError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            DhtError::Entry => "invalid dht entry",
            DhtError::Message => "invalid dht message",
            DhtError::Packet => "invalid dht packet",
            DhtError::Addr => "invalid address for a dht entry",
        })
    }
}

impl std::error::Error for DhtError {}

/// `k_dht = BLAKE2s-256(key = k_net, "dht")`, the key of every packet.
pub fn dht_packet_key(k_net: &[u8]) -> [u8; 32] {
    blake2s_keyed(k_net, &[b"dht"])
}

/// The place of a server in the DHT: `BLAKE2s-256(key = k_net, "dht node" ‖ peer-id)`.
pub fn dht_node_id(k_net: &[u8], peer: &PeerId) -> [u8; 32] {
    blake2s_keyed(k_net, &[b"dht node", &peer.0])
}

/// `k_rec = BLAKE2s-256(key = k_net, "dht rec" ‖ peer-id ‖ uint32be(day))`: only who knows appKey
/// and peer ID can read the record of a peer.
pub fn dht_record_key(k_net: &[u8], peer: &PeerId, day: u32) -> [u8; 32] {
    blake2s_keyed(k_net, &[b"dht rec", &peer.0, &day.to_be_bytes()])
}

/// The blinded key of a peer for a day, `[h]A` with `h = dht_blind_factor`.
pub fn dht_blind_key(k_net: &[u8], peer: &PeerId, day: u32) -> Result<[u8; 32], IdentityError> {
    blind_public_key(peer_id_ed25519(peer), &dht_blind_factor(k_net, peer, day))
}

/// The place of an entry: `BLAKE2s-256("alligator/2 dht key" ‖ blind-key)`.
pub fn dht_target(blind_key: &[u8; 32]) -> [u8; 32] {
    let mut h = Blake2s256::new();
    Digest::update(&mut h, TARGET_LABEL);
    Digest::update(&mut h, blind_key);
    h.finalize().into()
}

/// A dht-entry: `[blind-key, seq, exp, ct, sig]`. Whoever stores it learns neither whose it is
/// nor what it says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DhtEntry {
    pub blind_key: [u8; 32],
    /// `seq` of the record in it, Unix time in ms.
    pub seq: u64,
    /// The last moment at which it is valid, Unix time in ms.
    pub exp: u64,
    /// `DHT_SEALED_RECORD_LEN` bytes: nonce ‖ sealed record.
    pub ct: Vec<u8>,
    /// Under `blind_key`.
    pub sig: [u8; 64],
}

fn signed_part(e: &DhtEntry) -> Vec<Value> {
    vec![
        Value::Bytes(e.blind_key.to_vec()),
        Value::Int(e.seq.into()),
        Value::Int(e.exp.into()),
        Value::Bytes(e.ct.clone()),
    ]
}

/// An entry as CBOR value, as it also stands in messages.
pub(crate) fn entry_value(e: &DhtEntry) -> Value {
    let mut v = signed_part(e);
    v.push(Value::Bytes(e.sig.to_vec()));
    Value::Array(v)
}

/// Returns the bytes of an entry.
pub fn encode_dht_entry(e: &DhtEntry) -> Vec<u8> {
    encode_value(&entry_value(e)).expect("only bytes and integers")
}

pub(crate) fn bytes_of<const N: usize>(v: &Value) -> Option<[u8; N]> {
    match v {
        Value::Bytes(b) => b.as_slice().try_into().ok(),
        _ => None,
    }
}

/// An integer from 0 to 2^53 - 1.
pub(crate) fn uint_of(v: &Value) -> Option<u64> {
    match v {
        Value::Int(n) if (0..1 << 53).contains(n) => Some(*n as u64),
        _ => None,
    }
}

/// Checks the form of a decoded dht-entry, not the signature.
pub(crate) fn entry_of(v: &Value) -> Option<DhtEntry> {
    let Value::Array(a) = v else { return None };
    let [blind_key, seq, exp, Value::Bytes(ct), sig] = a.as_slice() else {
        return None;
    };
    (ct.len() == DHT_SEALED_RECORD_LEN).then_some(())?;
    Some(DhtEntry {
        blind_key: bytes_of(blind_key)?,
        seq: uint_of(seq)?,
        exp: uint_of(exp)?,
        ct: ct.clone(),
        sig: bytes_of(sig)?,
    })
}

/// Reads an entry strictly: deterministic CBOR, exact lengths, nothing after it. It does not
/// check the signature (`verify_dht_entry`).
pub fn decode_dht_entry(b: &[u8]) -> Result<DhtEntry, DhtError> {
    let v = decode_value(b).map_err(|_| DhtError::Entry)?;
    entry_of(&v).ok_or(DhtError::Entry)
}

/// What the blinded key signs.
fn entry_tbs(e: &DhtEntry) -> Vec<u8> {
    let part = encode_value(&Value::Array(signed_part(e))).expect("only bytes and integers");
    [ENTRY_LABEL, &part].concat()
}

/// Checks the signature under the blinded key in the entry (strictly, SPEC 1). A server that
/// stores entries can check no more than that.
pub fn verify_dht_entry(e: &DhtEntry) -> bool {
    verify_ed25519(&e.sig, &entry_tbs(e), &e.blind_key)
}

fn day_end_ms(day: u32) -> u64 {
    (u64::from(day) + 1) * DAY_MS
}

/// Makes the entry of the identity for a day: a new address record (`seq` = `now_ms`) without
/// `static-ek`, sealed and signed with the blinded key. Later addresses that do not fit into
/// `DHT_MAX_RECORD_LEN` are left out. `exp` is the end of the record, at most an hour after the
/// end of the day. `nonce`: 12 random bytes. The entries for two days need two calls with
/// different `now_ms`: the same `seq` would show that they belong together.
pub fn create_dht_entry(
    id: &Identity,
    k_net: &[u8],
    addrs: &[Vec<u8>],
    ttl: u64,
    now_ms: u64,
    day: u32,
    nonce: &[u8; 12],
) -> Result<DhtEntry, DhtError> {
    if addrs.iter().any(|a| check_peer_addr(a).is_err()) {
        return Err(DhtError::Addr);
    }
    let record = (0..=addrs.len().min(MAX_RECORD_ADDRS))
        .rev()
        .filter_map(|n| create_address_record(id, &addrs[..n], ttl, now_ms, false).ok())
        .find(|r| r.len() <= DHT_MAX_RECORD_LEN)
        .ok_or(DhtError::Entry)?;
    let exp = (now_ms + ttl * 1000).min(day_end_ms(day) + DHT_DAY_GRACE_MS);
    if exp < now_ms {
        return Err(DhtError::Entry); // the day is over
    }
    seal_dht_entry(
        &id.seed,
        k_net,
        &id.peer_id,
        day,
        (now_ms, exp),
        &record,
        nonce,
    )
}

/// Encrypts a record and signs the entry with `(seq, exp)` as given, without checking either: the
/// lower half of `create_dht_entry`, for tests.
pub fn seal_dht_entry(
    seed: &[u8; 32],
    k_net: &[u8],
    peer: &PeerId,
    day: u32,
    (seq, exp): (u64, u64),
    record: &[u8],
    nonce: &[u8; 12],
) -> Result<DhtEntry, DhtError> {
    if record.len() > DHT_MAX_RECORD_LEN {
        return Err(DhtError::Entry);
    }
    let k = create_blinded_key(seed, &dht_blind_factor(k_net, peer, day));
    let sealed = ChaCha20Poly1305::new(&dht_record_key(k_net, peer, day).into())
        .encrypt(
            &(*nonce).into(),
            pad(record, 2 + DHT_MAX_RECORD_LEN).as_slice(),
        )
        .map_err(|_| DhtError::Entry)?;
    let mut e = DhtEntry {
        blind_key: k.public_key,
        seq,
        exp,
        ct: [nonce.as_slice(), &sealed].concat(),
        sig: [0; 64],
    };
    e.sig = sign_blinded(&k, &entry_tbs(&e)).map_err(|_| DhtError::Entry)?;
    Ok(e)
}

/// `uint16be(length of b) ‖ b ‖ zero bytes`, `size` bytes in all.
pub(crate) fn pad(b: &[u8], size: usize) -> Vec<u8> {
    let mut out = vec![0; size];
    out[..2].copy_from_slice(&(b.len() as u16).to_be_bytes());
    out[2..2 + b.len()].copy_from_slice(b);
    out
}

/// Takes `b` out of `pad(b)`; `None` if the length does not fit or the rest is not zero.
pub(crate) fn unpad(p: &[u8]) -> Option<&[u8]> {
    let (head, rest) = p.split_at_checked(2)?;
    let n = usize::from(u16::from_be_bytes([head[0], head[1]]));
    let (b, zeros) = rest.split_at_checked(n)?;
    zeros.iter().all(|x| *x == 0).then_some(b)
}

/// Checks an entry found for a peer and a day and opens its record. The error is the first check
/// that fails (same order in all languages): `key` (blind-key of another peer or day),
/// `signature`, `future` (`seq` more than 5 min ahead), `expired`, `exp` (later than an hour after
/// the day), `decrypt`, `record` (SPEC 2, of this peer, without `static-ek`), `seq` (not that of
/// the record), `exp` (later than the end of the record). The caller filters the addresses like
/// foreign addresses (SPEC 2).
pub fn open_dht_entry(
    e: &DhtEntry,
    k_net: &[u8],
    peer: &PeerId,
    day: u32,
    now_ms: u64,
) -> Result<Vec<u8>, &'static str> {
    if dht_blind_key(k_net, peer, day) != Ok(e.blind_key) {
        return Err("key");
    }
    if !verify_dht_entry(e) {
        return Err("signature");
    }
    if e.seq > now_ms.saturating_add(MAX_RECORD_FUTURE_MS) {
        return Err("future");
    }
    if now_ms > e.exp {
        return Err("expired");
    }
    if e.exp > day_end_ms(day) + DHT_DAY_GRACE_MS {
        return Err("exp");
    }
    let (nonce, sealed) = e.ct.split_first_chunk::<12>().ok_or("decrypt")?;
    let plain = ChaCha20Poly1305::new(&dht_record_key(k_net, peer, day).into())
        .decrypt(&(*nonce).into(), sealed)
        .map_err(|_| "decrypt")?;
    let record = unpad(&plain).ok_or("decrypt")?;
    let r = parse_address_record(record).map_err(|_| "record")?;
    if r.peer_id != *peer || r.static_ek.is_some() {
        return Err("record");
    }
    if r.seq != e.seq {
        return Err("seq");
    }
    if e.exp > r.seq + r.ttl * 1000 {
        return Err("exp");
    }
    Ok(record.to_vec())
}
