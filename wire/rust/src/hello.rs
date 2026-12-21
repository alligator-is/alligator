//! HELLO_I und HELLO_R (SPEC 4, 4.1, Anhang C). Im Profil pq kommen drei ML-KEM-Felder dazu.

use crate::cbor::{Value, decode_value, encode_value};
use crate::identity::{PeerId, Profile, parse_peer_id, peer_id_profile, peer_id_x25519};

/// Länge von manifest-hash und token-ref.
pub const HASH_SIZE: usize = 16;
/// Zahl der token-refs, auf deren Größe ein HELLO ab Metadaten-Stufe 1 aufgefüllt wird.
pub const HELLO_TOKEN_SLOTS: usize = 8;
/// Höchste Metadaten-Stufe (SPEC 5.3).
pub const MAX_METADATA_LEVEL: u8 = 2;
/// Höchste Stufe, die diese Implementierung umsetzt; Stufe 2 fehlt noch (SPEC 4).
pub const SUPPORTED_METADATA_LEVEL: u8 = 1;
/// Längen von ek und ct bei ML-KEM-768.
pub const KEM_KEY_SIZE: usize = 1184;
pub const KEM_CIPHERTEXT_SIZE: usize = 1088;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HelloError {
    /// HELLO entspricht nicht Anhang C oder die Peer-ID passt nicht zum Schlüssel.
    Invalid,
    /// HELLO lässt sich nicht codieren (falsche Längen, zu viele token-refs, Stufe 3).
    Value,
    /// `manifest_hash` hat nicht 16 Byte (SPEC 7). Wer nichts anbietet, lässt es leer.
    ManifestHashLength(usize),
}

impl std::fmt::Display for HelloError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HelloError::ManifestHashLength(n) => write!(
                f,
                "HELLO: manifest_hash muss {HASH_SIZE} Byte haben, nicht {n} (wer nichts anbietet, lässt es leer: Hash des leeren Manifests)"
            ),
            _ => write!(f, "{self:?}"),
        }
    }
}

/// Hash des leeren Manifests `80` (SPEC 7). Wer nichts anbietet, sendet ihn; einen
/// Null-Hash für „kein Manifest“ gibt es nicht. `encode_hello` setzt ihn, wenn
/// `manifest_hash` leer ist.
pub const EMPTY_MANIFEST_HASH: [u8; HASH_SIZE] = [
    0xfc, 0x84, 0x47, 0xd5, 0x56, 0x41, 0xbe, 0xee, 0x0c, 0x65, 0xd3, 0x85, 0xe8, 0xd8, 0x53, 0x9a,
];

impl std::error::Error for HelloError {}

/// Inhalt eines HELLO. `peer_id` gibt es nur in HELLO_I.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Hello {
    pub features: u64,
    pub peer_id: Option<PeerId>,
    /// Leer: Hash des leeren Manifests (SPEC 7), der Knoten bietet nichts an.
    pub manifest_hash: Vec<u8>,
    pub token_refs: Vec<Vec<u8>>,
    /// Nur Profil pq (SPEC 4.1); mit `kem` wird im Format pq codiert. HELLO_I: kem-ek,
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

/// Gewünschte Metadaten-Stufe aus features (Bits 0–1); 3 ist nicht definiert und ein Fehler.
pub fn metadata_level(features: u64) -> Result<u8, HelloError> {
    let l = (features & 3) as u8;
    if l > MAX_METADATA_LEVEL {
        return Err(HelloError::Invalid);
    }
    Ok(l)
}

/// Setzt die Bits 0–1 von features auf `level`.
pub fn with_metadata_level(features: u64, level: u8) -> u64 {
    features & !3 | level as u64
}

/// Angewandte Metadaten-Stufe: Maximum aus eigener und gewünschter Stufe der Gegenseite.
pub fn applied_level(own: u64, remote: u64) -> u8 {
    metadata_level(own)
        .unwrap_or(0)
        .max(metadata_level(remote).unwrap_or(0))
}

/// Codiert HELLO_I (`initiator`) oder HELLO_R. Ab Metadaten-Stufe 1 ist die Liste der
/// token-refs Pflicht, und `pad` füllt auf die Größe von 8 token-refs auf. Mit `kem` wird
/// im Format des Profils pq codiert (SPEC 4.1).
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
            v.push(refs); // im Profil pq ist die Liste immer da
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
    let need = target - enc([v.clone(), vec![refs.clone()], tail.clone()].concat())?.len(); // pad samt Kopf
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

/// Liest HELLO_I (`initiator`) oder HELLO_R des Profils und prüft es nach Anhang C. Ob die
/// Peer-ID zum statischen Schlüssel passt, prüft [`check_hello_i`]; die ML-KEM-Schlüssel
/// selbst prüft erst der Handshake (SPEC 4.1).
pub fn decode_hello(b: &[u8], initiator: bool, profile: Profile) -> Result<Hello, HelloError> {
    let bad = HelloError::Invalid;
    let Ok(Value::Array(a)) = decode_value(b) else {
        return Err(bad);
    };
    let pq = profile == Profile::Pq;
    // pq: Liste und drei ML-KEM-Felder sind Pflicht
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

/// Prüft beim Responder, dass die Peer-ID in HELLO_I zum statischen Schlüssel `rs` passt (SPEC 4).
pub fn check_hello_i(h: &Hello, rs: &[u8]) -> Result<(), HelloError> {
    match h.peer_id.as_ref().and_then(peer_id_x25519) {
        Some(x) if x.as_slice() == rs => Ok(()),
        _ => Err(HelloError::Invalid),
    }
}
