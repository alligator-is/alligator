//! Identität (SPEC 1): Seed → Ed25519 → Peer-ID → Textform, Ed25519 → X25519 und im
//! Profil `pq` das statische ML-KEM-768-Schlüsselpaar.

use blake2::{Blake2s256, Digest};
use curve25519_dalek::edwards::CompressedEdwardsY;
use ed25519_dalek::SigningKey;
use hmac::{KeyInit, Mac, SimpleHmac};
use ml_kem::{DecapsulationKey768, KeyExport, Seed};
use sha2::Sha512;

/// Profil eines Netzes (SPEC 1.1). `Pq` ist der Standard.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Profile {
    #[default]
    Pq,
    Classic,
}

/// Fehler bei Identität und Peer-ID.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IdentityError {
    SeedLength,
    PeerIdLength,
    PeerIdPrefix,
    PeerIdText,
    KeyInvalidPoint,
    KeyNonCanonical,
    KeySmallOrder,
    KeyTorsion,
    StaticKeyHash,
    StaticKeyProfile,
}

impl std::fmt::Display for IdentityError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for IdentityError {}

/// Binäre Peer-ID: 34 Byte (`classic`) oder 68 Byte (`pq`). Vergleich über alle Bytes.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PeerId(pub Vec<u8>);

/// Statisches ML-KEM-768-Schlüsselpaar (nur Profil `pq`).
pub struct MlKemKeys {
    /// `d ‖ z`, 64 Byte.
    pub seed: [u8; 64],
    /// Encapsulation-Key `ek`, 1184 Byte.
    pub ek: Vec<u8>,
    pub dk: DecapsulationKey768,
}

/// Identität eines Knotens. Alle Logik steckt in den Funktionen dieses Moduls.
pub struct Identity {
    pub profile: Profile,
    pub seed: [u8; 32],
    pub ed25519_public: [u8; 32],
    /// Nur im Profil `pq`.
    pub mlkem: Option<MlKemKeys>,
    pub peer_id: PeerId,
}

pub const PREFIX_CLASSIC: [u8; 2] = [0xED, 0x01];
pub const PREFIX_PQ: [u8; 4] = [0x81, 0x80, 0xC0, 0x01];
pub const PEER_ID_LEN_CLASSIC: usize = 34;
pub const PEER_ID_LEN_PQ: usize = 68;
const MLKEM_LABEL: &[u8] = b"alligator-wire/2 mlkem";
const B32: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";

/// Leitet alle Schlüssel aus dem Seed ab.
pub fn create_identity(seed: &[u8], profile: Profile) -> Result<Identity, IdentityError> {
    let seed: [u8; 32] = seed.try_into().map_err(|_| IdentityError::SeedLength)?;
    let ed25519_public = SigningKey::from_bytes(&seed).verifying_key().to_bytes();
    if profile == Profile::Classic {
        let peer_id = PeerId([&PREFIX_CLASSIC[..], &ed25519_public].concat());
        return Ok(Identity {
            profile,
            seed,
            ed25519_public,
            mlkem: None,
            peer_id,
        });
    }
    let kem_seed = mlkem_seed(&seed);
    let dk = DecapsulationKey768::from_seed(Seed::from(kem_seed));
    let ek = dk.encapsulation_key().to_bytes().to_vec();
    let peer_id = PeerId([&PREFIX_PQ[..], &ed25519_public, &blake2s(&ek)].concat());
    let mlkem = Some(MlKemKeys {
        seed: kem_seed,
        ek,
        dk,
    });
    Ok(Identity {
        profile,
        seed,
        ed25519_public,
        mlkem,
        peer_id,
    })
}

/// Statischer privater Noise-Schlüssel: `clamp(SHA-512(seed)[0..32])`.
pub fn x25519_private(seed: &[u8; 32]) -> [u8; 32] {
    let h = Sha512::digest(seed);
    let mut k = [0u8; 32];
    k.copy_from_slice(&h[..32]);
    k[0] &= 248;
    k[31] &= 127;
    k[31] |= 64;
    k
}

/// `d ‖ z = HKDF(seed, "alligator-wire/2 mlkem", 64 Byte)`.
pub fn mlkem_seed(seed: &[u8; 32]) -> [u8; 64] {
    let out = noise_hkdf(seed, MLKEM_LABEL, 2);
    let mut s = [0u8; 64];
    s[..32].copy_from_slice(&out[0]);
    s[32..].copy_from_slice(&out[1]);
    s
}

fn blake2s(data: &[u8]) -> [u8; 32] {
    let mut h = [0u8; 32];
    h.copy_from_slice(&Blake2s256::digest(data));
    h
}

fn hmac_blake2s(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut m = <SimpleHmac<Blake2s256> as KeyInit>::new_from_slice(key)
        .expect("HMAC nimmt jede Schlüssellänge");
    m.update(data);
    let mut out = [0u8; 32];
    out.copy_from_slice(&m.finalize().into_bytes());
    out
}

/// HKDF der Noise-Spezifikation (4.3) mit HMAC-BLAKE2s; `n` Ausgaben zu je 32 Byte.
pub fn noise_hkdf(ck: &[u8], ikm: &[u8], n: u8) -> Vec<[u8; 32]> {
    let temp = hmac_blake2s(ck, ikm);
    let mut out: Vec<[u8; 32]> = Vec::with_capacity(n as usize);
    for i in 1..=n {
        let mut input = out.last().map(|p| p.to_vec()).unwrap_or_default();
        input.push(i);
        out.push(hmac_blake2s(&temp, &input));
    }
    out
}

/// Prüft einen Ed25519-Public-Key nach SPEC 1 / B4: Kurvenpunkt, kanonische Codierung,
/// keine kleine Ordnung, kein Torsionsanteil.
pub fn check_ed25519_key(pk: &[u8]) -> Result<(), IdentityError> {
    let bytes: [u8; 32] = pk.try_into().map_err(|_| IdentityError::PeerIdLength)?;
    let point = CompressedEdwardsY(bytes)
        .decompress()
        .ok_or(IdentityError::KeyInvalidPoint)?;
    if point.compress().to_bytes() != bytes {
        return Err(IdentityError::KeyNonCanonical);
    }
    if point.is_small_order() {
        return Err(IdentityError::KeySmallOrder);
    }
    if !point.is_torsion_free() {
        return Err(IdentityError::KeyTorsion);
    }
    Ok(())
}

/// Prüft eine binäre Peer-ID: Präfix, Länge und Schlüssel.
pub fn parse_peer_id(b: &[u8]) -> Result<PeerId, IdentityError> {
    let pk = if b.starts_with(&PREFIX_CLASSIC) {
        if b.len() != PEER_ID_LEN_CLASSIC {
            return Err(IdentityError::PeerIdLength);
        }
        &b[2..]
    } else if b.starts_with(&PREFIX_PQ) {
        if b.len() != PEER_ID_LEN_PQ {
            return Err(IdentityError::PeerIdLength);
        }
        &b[4..36]
    } else {
        return Err(IdentityError::PeerIdPrefix);
    };
    check_ed25519_key(pk)?;
    Ok(PeerId(b.to_vec()))
}

/// Liest die Textform: Multibase `b` + base32; Groß-/Kleinschreibung egal, nur kanonisch.
pub fn parse_peer_id_text(s: &str) -> Result<PeerId, IdentityError> {
    let l = s.to_ascii_lowercase();
    let rest = l
        .strip_prefix('b')
        .filter(|r| !r.is_empty())
        .ok_or(IdentityError::PeerIdText)?;
    let b = base32_decode(rest).ok_or(IdentityError::PeerIdText)?;
    parse_peer_id(&b)
}

/// Textform: `b` + base32 klein ohne Padding (56 bzw. 110 Zeichen).
pub fn peer_id_text(p: &PeerId) -> String {
    format!("b{}", base32_encode(&p.0))
}

pub fn peer_id_profile(p: &PeerId) -> Profile {
    if p.0.len() == PEER_ID_LEN_CLASSIC {
        Profile::Classic
    } else {
        Profile::Pq
    }
}

pub fn peer_id_ed25519(p: &PeerId) -> &[u8] {
    match peer_id_profile(p) {
        Profile::Classic => &p.0[2..],
        Profile::Pq => &p.0[4..36],
    }
}

/// Statischer öffentlicher Noise-Schlüssel des Peers: Edwards → Montgomery.
/// `None` nur bei einer Peer-ID, die nicht durch [`parse_peer_id`] ging.
pub fn peer_id_x25519(p: &PeerId) -> Option<[u8; 32]> {
    let bytes: [u8; 32] = peer_id_ed25519(p).try_into().ok()?;
    Some(
        CompressedEdwardsY(bytes)
            .decompress()?
            .to_montgomery()
            .to_bytes(),
    )
}

/// Prüft einen statischen ML-KEM-Schlüssel gegen den Hash in der Peer-ID.
pub fn verify_static_key(p: &PeerId, ek: &[u8]) -> Result<(), IdentityError> {
    if peer_id_profile(p) != Profile::Pq {
        return Err(IdentityError::StaticKeyProfile);
    }
    let h = blake2s(ek);
    let diff = h.iter().zip(&p.0[36..]).fold(0u8, |d, (a, b)| d | (a ^ b));
    if diff != 0 {
        return Err(IdentityError::StaticKeyHash);
    }
    Ok(())
}

pub(crate) fn base32_encode(b: &[u8]) -> String {
    let mut out = String::with_capacity(b.len() * 8 / 5 + 1);
    let (mut bits, mut value) = (0u32, 0u32);
    for &x in b {
        value = (value << 8) | x as u32;
        bits += 8;
        while bits >= 5 {
            out.push(B32[((value >> (bits - 5)) & 31) as usize] as char);
            bits -= 5;
        }
    }
    if bits > 0 {
        out.push(B32[((value << (5 - bits)) & 31) as usize] as char);
    }
    out
}

/// base32 ohne Padding; `None` bei fremden Zeichen, unmöglicher Länge oder Füllbits ≠ 0.
pub(crate) fn base32_decode(s: &str) -> Option<Vec<u8>> {
    if matches!(s.len() % 8, 1 | 3 | 6) {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() * 5 / 8);
    let (mut bits, mut value) = (0u32, 0u32);
    for c in s.bytes() {
        let v = B32.iter().position(|&x| x == c)? as u32;
        value = ((value << 5) | v) & 0xffff;
        bits += 5;
        if bits >= 8 {
            out.push(((value >> (bits - 8)) & 0xff) as u8);
            bits -= 8;
        }
    }
    if value & ((1 << bits) - 1) != 0 {
        return None;
    }
    Some(out)
}
