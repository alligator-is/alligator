//! HELLO_I and HELLO_R (SPEC 4, 4.1, Appendix C). Profile pq adds three ML-KEM fields.

use crate::cbor::{Value, decode_value, encode_value};
use crate::identity::{PeerId, Profile, parse_peer_id, peer_id_profile, peer_id_x25519};

/// Length of manifest-hash and token-ref.
pub const HASH_SIZE: usize = 16;
/// Number of token-refs to whose size a HELLO is padded from metadata level 1.
pub const HELLO_TOKEN_SLOTS: usize = 8;
/// Highest metadata level (SPEC 5.3).
pub const MAX_METADATA_LEVEL: u8 = 2;
/// Highest level this implementation supports; level 2 is still missing (SPEC 4).
pub const SUPPORTED_METADATA_LEVEL: u8 = 1;
/// Lengths of ek and ct for ML-KEM-768.
pub const KEM_KEY_SIZE: usize = 1184;
/// Length of an ML-KEM-768 ciphertext `ct` in bytes.
pub const KEM_CIPHERTEXT_SIZE: usize = 1088;

/// Error when reading or writing a HELLO.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HelloError {
    /// HELLO does not conform to Appendix C or the peer ID does not match the key.
    Invalid,
    /// HELLO cannot be encoded (wrong lengths, too many token-refs, level 3).
    Value,
    /// `manifest_hash` is not 16 bytes (SPEC 7). Whoever offers nothing leaves it empty.
    ManifestHashLength(usize),
}

impl std::fmt::Display for HelloError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HelloError::ManifestHashLength(n) => write!(
                f,
                "HELLO: manifest_hash must be {HASH_SIZE} bytes, not {n} (whoever offers nothing leaves it empty: hash of the empty manifest)"
            ),
            _ => write!(f, "{self:?}"),
        }
    }
}

/// Hash of the empty manifest `80` (SPEC 7). Whoever offers nothing sends it; there is no
/// zero hash for "no manifest". `encode_hello` sets it when
/// `manifest_hash` is empty.
pub const EMPTY_MANIFEST_HASH: [u8; HASH_SIZE] = [
    0xfc, 0x84, 0x47, 0xd5, 0x56, 0x41, 0xbe, 0xee, 0x0c, 0x65, 0xd3, 0x85, 0xe8, 0xd8, 0x53, 0x9a,
];

impl std::error::Error for HelloError {}

/// Contents of a HELLO. `peer_id` exists only in HELLO_I.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Hello {
    pub features: u64,
    pub peer_id: Option<PeerId>,
    /// Empty: hash of the empty manifest (SPEC 7), the node offers nothing.
    pub manifest_hash: Vec<u8>,
    pub token_refs: Vec<Vec<u8>>,
    /// Profile pq only (SPEC 4.1); with `kem`, encoding uses the pq format. HELLO_I: kem-ek,
    /// HELLO_R: kem-ct.
    pub kem: Option<Vec<u8>>,
    /// HELLO_I: kem-ct-r, HELLO_R: kem-ct-i; `None` = null.
    pub kem_static: Option<Vec<u8>>,
    /// HELLO_I: static-ek-i, HELLO_R: static-ek-r; `None` = null.
    pub static_ek: Option<Vec<u8>>,
}

fn kem_sizes_ok(h: &Hello, initiator: bool) -> bool {
    let kem = if initiator {
        KEM_KEY_SIZE
    } else {
        KEM_CIPHERTEXT_SIZE
    };
    h.kem.as_ref().is_some_and(|k| k.len() == kem)
        && h.kem_static
            .as_ref()
            .is_none_or(|c| c.len() == KEM_CIPHERTEXT_SIZE)
        && h.static_ek.as_ref().is_none_or(|e| e.len() == KEM_KEY_SIZE)
}

fn bytes_or_null(b: &Option<Vec<u8>>) -> Value {
    b.clone().map_or(Value::Null, Value::Bytes)
}

/// Requested metadata level from features (bits 0–1); 3 is undefined and an error.
pub fn metadata_level(features: u64) -> Result<u8, HelloError> {
    let l = (features & 3) as u8;
    if l > MAX_METADATA_LEVEL {
        return Err(HelloError::Invalid);
    }
    Ok(l)
}

/// Bit 2 of features in HELLO_I: this connection only asks a question (e.g. the probe for the
/// public address of a port, 12.4) and closes again; it never competes with others (5.2).
pub const FEATURE_PROBE: u64 = 4;

/// Bit 3 of features: this node is a relay with guests (12.3, PLANUNG RF2). It answers
/// `node.relay.connect` (ID 64) and, if it offers it, `node.nat.observed` (ID 59) also for peers
/// that are not admitted, under exactly these IDs.
pub const FEATURE_GUESTS: u64 = 8;

/// Bit 4 of features: this node compares renewals of the network key with `node.key.sync` (2.6),
/// under exactly the ID 94.
pub const FEATURE_KEY_SYNC: u64 = 16;
/// Bit 5 of features, only with bit 4: it has renewals already.
pub const FEATURE_RENEWED: u64 = 32;

/// Bit 6 of features: this node dials over QUIC, too, and takes addresses for QUIC in
/// `node.nat.punch` (12.4) and `node.nat.dialback` (12.2).
pub const FEATURE_QUIC: u64 = 64;

/// Sets bits 0–1 of features to `level`.
pub fn with_metadata_level(features: u64, level: u8) -> u64 {
    features & !3 | level as u64
}

/// Applied metadata level: maximum of own level and the level requested by the remote side.
pub fn applied_level(own: u64, remote: u64) -> u8 {
    metadata_level(own)
        .unwrap_or(0)
        .max(metadata_level(remote).unwrap_or(0))
}

/// Encodes HELLO_I (`initiator`) or HELLO_R. From metadata level 1, the list of
/// token-refs is mandatory, and `pad` pads to the size of 8 token-refs. With `kem`,
/// encoding uses the format of profile pq (SPEC 4.1).
pub fn encode_hello(h: &Hello, initiator: bool) -> Result<Vec<u8>, HelloError> {
    let level = metadata_level(h.features).map_err(|_| HelloError::Value)?;
    let mh: &[u8] = if h.manifest_hash.is_empty() {
        &EMPTY_MANIFEST_HASH
    } else {
        &h.manifest_hash
    };
    if mh.len() != HASH_SIZE {
        return Err(HelloError::ManifestHashLength(mh.len()));
    }
    if h.token_refs.iter().any(|r| r.len() != HASH_SIZE) {
        return Err(HelloError::Value);
    }
    let pq = h.kem.is_some();
    let tail = if pq {
        if !kem_sizes_ok(h, initiator) {
            return Err(HelloError::Value);
        }
        vec![
            bytes_or_null(&h.kem),
            bytes_or_null(&h.kem_static),
            bytes_or_null(&h.static_ek),
        ]
    } else if h.kem_static.is_some() || h.static_ek.is_some() {
        return Err(HelloError::Value);
    } else {
        vec![]
    };
    let enc = |v: Vec<Value>| encode_value(&Value::Array(v)).map_err(|_| HelloError::Value);
    let mut v = vec![Value::Int(h.features as i128)];
    if initiator {
        match &h.peer_id {
            Some(p) if (peer_id_profile(p) == Profile::Pq) == pq => {
                v.push(Value::Bytes(p.0.clone()))
            }
            _ => return Err(HelloError::Value),
        }
    }
    v.push(Value::Bytes(mh.to_vec()));
    let refs = Value::Array(h.token_refs.iter().cloned().map(Value::Bytes).collect());
    if level == 0 {
        if !h.token_refs.is_empty() || pq {
            v.push(refs); // in profile pq the list is always present
        }
        return enc([v, tail].concat());
    }
    if h.token_refs.len() > HELLO_TOKEN_SLOTS {
        return Err(HelloError::Value);
    }
    let full = Value::Array(vec![Value::Bytes(vec![0; HASH_SIZE]); HELLO_TOKEN_SLOTS]);
    let target = enc([
        v.clone(),
        vec![full],
        tail.clone(),
        vec![Value::Bytes(vec![])],
    ]
    .concat())?
    .len();
    let need = target - enc([v.clone(), vec![refs.clone()], tail.clone()].concat())?.len(); // pad including header
    let pad_len = if need > 24 { need - 2 } else { need - 1 };
    v.push(refs);
    v.extend(tail);
    v.push(Value::Bytes(vec![0; pad_len]));
    let b = enc(v)?;
    if b.len() != target {
        return Err(HelloError::Value);
    }
    Ok(b)
}

/// Reads HELLO_I (`initiator`) or HELLO_R of the profile and checks it per Appendix C. Whether the
/// peer ID matches the static key is checked by [`check_hello_i`]; the ML-KEM keys
/// themselves are only checked by the handshake (SPEC 4.1).
pub fn decode_hello(b: &[u8], initiator: bool, profile: Profile) -> Result<Hello, HelloError> {
    let bad = HelloError::Invalid;
    let Ok(Value::Array(a)) = decode_value(b) else {
        return Err(bad);
    };
    let pq = profile == Profile::Pq;
    // pq: list and three ML-KEM fields are mandatory
    let fixed = if initiator { 3 } else { 2 } + if pq { 4 } else { 0 };
    if a.len() < fixed || a.len() > fixed + 2 {
        return Err(bad);
    }
    let features = match a[0] {
        Value::Int(i) if (0..=u64::MAX as i128).contains(&i) => i as u64,
        _ => return Err(bad),
    };
    let level = metadata_level(features)?;
    let mut h = Hello {
        features,
        ..Hello::default()
    };
    let mut i = 1;
    if initiator {
        let Value::Bytes(raw) = &a[1] else {
            return Err(bad);
        };
        let p = parse_peer_id(raw).map_err(|_| bad)?;
        if peer_id_profile(&p) != profile {
            return Err(bad);
        }
        h.peer_id = Some(p);
        i = 2;
    }
    match &a[i] {
        Value::Bytes(m) if m.len() == HASH_SIZE => h.manifest_hash = m.clone(),
        _ => return Err(bad),
    }
    let mut rest = &a[i + 1..];
    if let Some(Value::Array(refs)) = rest.first() {
        for r in refs {
            match r {
                Value::Bytes(r) if r.len() == HASH_SIZE => h.token_refs.push(r.clone()),
                _ => return Err(bad),
            }
        }
        rest = &rest[1..];
    } else if pq {
        return Err(bad);
    }
    if pq {
        let opt = |v: &Value| match v {
            Value::Null => Ok(None),
            Value::Bytes(b) if !b.is_empty() => Ok(Some(b.clone())),
            _ => Err(bad),
        };
        let [Value::Bytes(k), s, e, ..] = rest else {
            return Err(bad);
        };
        h.kem = Some(k.clone());
        h.kem_static = opt(s)?;
        h.static_ek = opt(e)?;
        if !kem_sizes_ok(&h, initiator) {
            return Err(bad);
        }
        rest = &rest[3..];
    }
    let has_pad = match rest {
        [] => false,
        [Value::Bytes(_)] => true,
        _ => return Err(bad),
    };
    if level > 0 && (!has_pad || a.len() != fixed + if pq { 1 } else { 2 }) {
        return Err(bad);
    }
    Ok(h)
}

/// Checks at the responder that the peer ID in HELLO_I matches the static key `rs` (SPEC 4).
pub fn check_hello_i(h: &Hello, rs: &[u8]) -> Result<(), HelloError> {
    match h.peer_id.as_ref().and_then(peer_id_x25519) {
        Some(x) if x.as_slice() == rs => Ok(()),
        _ => Err(HelloError::Invalid),
    }
}
