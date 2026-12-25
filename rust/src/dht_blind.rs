//! Ed25519 key blinding for the own DHT (SPEC 2.1, PLANUNG DH7), the Mainline DHT (2.5) and pkarr: a
//! key pair that changes every day, whose public half anybody computes from peer ID and network key, and whose private half
//! only the owner of the seed. The model is the key blinding of Tor onion services v3
//! (rend-spec, appendix A). Same behaviour as go/dht_blind.go and js/src/dht-blind.ts
//! (vectors/dht-blind.json).

use crate::identity::{IdentityError, PeerId, check_ed25519_key};
use blake2::Blake2sMac;
use blake2::digest::consts::U32;
use blake2::digest::{KeyInit, Mac};
use curve25519_dalek::edwards::{CompressedEdwardsY, EdwardsPoint};
use curve25519_dalek::scalar::{Scalar, clamp_integer};
use ed25519_dalek::VerifyingKey;
use ed25519_dalek::hazmat::{ExpandedSecretKey, raw_sign};
use sha2::{Digest, Sha512};

const DHT_BLIND_LABEL: &[u8] = b"dht blind";
const MAINLINE_BLIND_LABEL: &[u8] = b"mainline blind";
const PKARR_BLIND_LABEL: &[u8] = b"pkarr blind";
const BLIND_PREFIX_LABEL: &[u8] = b"alligator/2 blind prefix";

/// A blinded Ed25519 key pair. `scalar` and `prefix` are as secret as the seed: whoever knows
/// `scalar` and the blinding factor computes the private key of the node.
pub struct BlindedKey {
    /// `a' = h·a mod L`, 32 bytes little endian.
    pub scalar: [u8; 32],
    /// Takes the place of `SHA-512(seed)[32..64]` when signing (RFC 8032, 5.1.6).
    pub prefix: [u8; 32],
    /// `[h]A = [a']B`.
    pub public_key: [u8; 32],
}

/// BLAKE2s-256 with a key of at most 32 bytes.
pub(crate) fn blake2s_keyed(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut m = <Blake2sMac<U32> as KeyInit>::new_from_slice(key).expect("at most 32 bytes");
    for p in parts {
        m.update(p);
    }
    m.finalize().into_bytes().into()
}

fn clamped(b: [u8; 32]) -> Scalar {
    Scalar::from_bytes_mod_order(clamp_integer(b))
}

/// `h = clamp(BLAKE2s-256(key = k_net, "dht blind" ‖ peer-id ‖ uint32be(day)))` with
/// `day = floor(Unix time / 86400)` as for mDNS (`mdns_day`).
pub fn dht_blind_factor(k_net: &[u8], peer: &PeerId, day: u32) -> [u8; 32] {
    blind_factor(DHT_BLIND_LABEL, k_net, peer, day)
}

/// The same with `"mainline blind"`: nobody sees that a key in Mainline and one in the own DHT
/// belong together.
pub fn mainline_blind_factor(k_net: &[u8], peer: &PeerId, day: u32) -> [u8; 32] {
    blind_factor(MAINLINE_BLIND_LABEL, k_net, peer, day)
}

/// The same with `"pkarr blind"` for the own pkarr relays: a key from Mainline finds nothing there.
pub fn pkarr_blind_factor(k_net: &[u8], peer: &PeerId, day: u32) -> [u8; 32] {
    blind_factor(PKARR_BLIND_LABEL, k_net, peer, day)
}

fn blind_factor(label: &[u8], k_net: &[u8], peer: &PeerId, day: u32) -> [u8; 32] {
    clamp_integer(blake2s_keyed(k_net, &[label, &peer.0, &day.to_be_bytes()]))
}

/// `[h]A` for an Ed25519 public key A. Fails for a key that SPEC 1 rejects: with a torsion
/// component the result would depend on whether `h` is reduced modulo L first.
pub fn blind_public_key(pk: &[u8], h: &[u8; 32]) -> Result<[u8; 32], IdentityError> {
    check_ed25519_key(pk)?;
    let bytes: [u8; 32] = pk.try_into().map_err(|_| IdentityError::PeerIdLength)?;
    let a = CompressedEdwardsY(bytes)
        .decompress()
        .ok_or(IdentityError::KeyInvalidPoint)?;
    Ok((a * clamped(*h)).compress().to_bytes())
}

/// Derives the blinded key pair for the blinding factor `h` from the seed: `a' = h·a mod L` and
/// `prefix' = BLAKE2s-256(key = prefix, "alligator/2 blind prefix" ‖ [a']B)`, with `a` and
/// `prefix` as in RFC 8032. The prefix depends on the blinded key, so two blinded keys of a
/// node never use the same nonce, not even for the same message.
pub fn create_blinded_key(seed: &[u8; 32], h: &[u8; 32]) -> BlindedKey {
    let d: [u8; 64] = Sha512::digest(seed).into();
    let own = ExpandedSecretKey::from_bytes(&d);
    let a = clamped(*h) * own.scalar;
    let public_key = EdwardsPoint::mul_base(&a).compress().to_bytes();
    let prefix = blake2s_keyed(&own.hash_prefix, &[BLIND_PREFIX_LABEL, &public_key]);
    BlindedKey {
        scalar: a.to_bytes(),
        prefix,
        public_key,
    }
}

/// Signs as in RFC 8032, 5.1.6, with `scalar` and `prefix` of the blinded key. The signature is
/// an ordinary Ed25519 signature under `public_key` (`verify_ed25519`); it only fails for a
/// `public_key` that is no curve point.
pub fn sign_blinded(k: &BlindedKey, msg: &[u8]) -> Result<[u8; 64], IdentityError> {
    let esk = ExpandedSecretKey {
        scalar: Scalar::from_bytes_mod_order(k.scalar),
        hash_prefix: k.prefix,
    };
    let vk = VerifyingKey::from_bytes(&k.public_key).map_err(|_| IdentityError::KeyInvalidPoint)?;
    Ok(raw_sign::<Sha512>(&esk, msg, &vk).to_bytes())
}
