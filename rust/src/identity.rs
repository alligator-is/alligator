//! Identity (SPEC 1): seed → Ed25519 → peer ID → text form, Ed25519 → X25519 and in
//! profile `pq` the static ML-KEM-768 key pair.

use crate::text::lower_text;
use crate::wipe::wipe;
use blake2::{Blake2s256, Digest};
use curve25519_dalek::edwards::CompressedEdwardsY;
use ed25519_dalek::{Signature, SigningKey, Verifier, VerifyingKey};
use hmac::{KeyInit, Mac, SimpleHmac};
use ml_kem::{DecapsulationKey768, KeyExport, Seed};
use sha2::Sha512;

/// Profile of a network (SPEC 1.1). `Pq` is the default.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Profile {
    #[default]
    Pq,
    Classic,
}

/// Errors for identity and peer ID.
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

/// Binary peer ID: 34 bytes (`classic`) or 68 bytes (`pq`). Comparison over all bytes.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PeerId(pub Vec<u8>);

/// Static ML-KEM-768 key pair (profile `pq` only).
pub struct MlKemKeys {
    /// `d ‖ z`, 64 bytes.
    pub seed: [u8; 64],
    /// Encapsulation key `ek`, 1184 bytes.
    pub ek: Vec<u8>,
    pub dk: DecapsulationKey768,
}

/// Identity of a node. All logic lives in the functions of this module.
pub struct Identity {
    pub profile: Profile,
    pub seed: [u8; 32],
    pub ed25519_public: [u8; 32],
    /// Only in profile `pq`.
    pub mlkem: Option<MlKemKeys>,
    pub peer_id: PeerId,
}

/// Prefix of a peer ID in profile `classic`: multicodec ed25519-pub (SPEC 1).
pub const PREFIX_CLASSIC: [u8; 2] = [0xED, 0x01];
/// Prefix of a peer ID in profile `pq`: multicodec `0x300001` as varint (SPEC 1).
pub const PREFIX_PQ: [u8; 4] = [0x81, 0x80, 0xC0, 0x01];
/// Length of a peer ID in profile `classic`: prefix and Ed25519 public key.
pub const PEER_ID_LEN_CLASSIC: usize = 34;
/// Length of a peer ID in profile `pq`: prefix, Ed25519 public key and BLAKE2s-256 of
/// the ML-KEM `ek`.
pub const PEER_ID_LEN_PQ: usize = 68;
const MLKEM_LABEL: &[u8] = b"alligator/2 mlkem";
const B32: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";

/// Derives all keys from the seed.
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

/// Static private Noise key: `clamp(SHA-512(seed)[0..32])`.
pub fn x25519_private(seed: &[u8; 32]) -> [u8; 32] {
    let h = Sha512::digest(seed);
    let mut k = [0u8; 32];
    k.copy_from_slice(&h[..32]);
    k[0] &= 248;
    k[31] &= 127;
    k[31] |= 64;
    k
}

/// `d ‖ z = HKDF(seed, "alligator/2 mlkem", 64 bytes)`.
pub fn mlkem_seed(seed: &[u8; 32]) -> [u8; 64] {
    let out = noise_hkdf(seed, MLKEM_LABEL, 2);
    let mut s = [0u8; 64];
    s[..32].copy_from_slice(&out[0]);
    s[32..].copy_from_slice(&out[1]);
    s
}

pub(crate) fn blake2s(data: &[u8]) -> [u8; 32] {
    let mut h = [0u8; 32];
    h.copy_from_slice(&Blake2s256::digest(data));
    h
}

fn hmac_blake2s(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut m = <SimpleHmac<Blake2s256> as KeyInit>::new_from_slice(key)
        .expect("HMAC accepts any key length");
    m.update(data);
    let mut out = [0u8; 32];
    out.copy_from_slice(&m.finalize().into_bytes());
    out
}

/// HKDF of the Noise specification (4.3) with HMAC-BLAKE2s; `n` outputs of 32 bytes each.
pub fn noise_hkdf(ck: &[u8], ikm: &[u8], n: u8) -> Vec<[u8; 32]> {
    let mut temp = hmac_blake2s(ck, ikm);
    let mut out: Vec<[u8; 32]> = Vec::with_capacity(n as usize);
    for i in 1..=n {
        let mut input = [out.last().map_or(&[][..], |p| p), &[i]].concat();
        out.push(hmac_blake2s(&temp, &input));
        wipe(&mut input);
    }
    wipe(&mut temp);
    out
}

/// Checks an Ed25519 public key per SPEC 1 / B4: curve point, canonical encoding,
/// no small order, no torsion component.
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

/// Checks an Ed25519 signature outside of Noise and Biscuit (SPEC 1): the key passes
/// [`check_ed25519_key`], no cofactor, `s < L`, and R compares byte by byte.
pub fn verify_ed25519(sig: &[u8], msg: &[u8], pk: &[u8]) -> bool {
    let (Ok(()), Ok(sig)) = (check_ed25519_key(pk), Signature::from_slice(sig)) else {
        return false;
    };
    let key = pk.try_into().ok().map(VerifyingKey::from_bytes);
    matches!(key, Some(Ok(key)) if key.verify(msg, &sig).is_ok())
}

/// Checks a binary peer ID: prefix, length and key.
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

/// Reads the text form: multibase `b` + base32; case-insensitive, canonical only.
pub fn parse_peer_id_text(s: &str) -> Result<PeerId, IdentityError> {
    let l = lower_text(s);
    let rest = l
        .strip_prefix('b')
        .filter(|r| !r.is_empty())
        .ok_or(IdentityError::PeerIdText)?;
    let b = base32_decode(rest).ok_or(IdentityError::PeerIdText)?;
    parse_peer_id(&b)
}

/// Text form: `b` + lowercase base32 without padding (56 or 110 characters).
pub fn peer_id_text(p: &PeerId) -> String {
    format!("b{}", base32_encode(&p.0))
}

/// Profile of a peer ID by its length: 34 bytes is `classic`, anything else `pq`. Meant
/// for peer IDs that passed [`parse_peer_id`].
pub fn peer_id_profile(p: &PeerId) -> Profile {
    if p.0.len() == PEER_ID_LEN_CLASSIC {
        Profile::Classic
    } else {
        Profile::Pq
    }
}

/// The Ed25519 public key in a peer ID: the 32 bytes after the prefix.
pub fn peer_id_ed25519(p: &PeerId) -> &[u8] {
    match peer_id_profile(p) {
        Profile::Classic => &p.0[2..],
        Profile::Pq => &p.0[4..36],
    }
}

/// Static public Noise key of the peer: Edwards → Montgomery.
/// `None` only for a peer ID that did not pass [`parse_peer_id`].
pub fn peer_id_x25519(p: &PeerId) -> Option<[u8; 32]> {
    let bytes: [u8; 32] = peer_id_ed25519(p).try_into().ok()?;
    Some(
        CompressedEdwardsY(bytes)
            .decompress()?
            .to_montgomery()
            .to_bytes(),
    )
}

/// Checks a static ML-KEM key against the hash in the peer ID.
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

/// base32 without padding; `None` for foreign characters, impossible length or fill bits ≠ 0.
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
