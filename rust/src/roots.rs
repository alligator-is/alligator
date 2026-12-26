//! Root IDs (SPEC 8.11): profile `classic` like a peer ID, profile `pq` 68 bytes with prefix
//! `0x82 0x80 0xC0 0x01`, Ed25519 key and BLAKE2s-256 of the ML-DSA-65 key.

use crate::identity::{
    PEER_ID_LEN_PQ, PREFIX_CLASSIC, Profile, base32_decode, base32_encode, check_ed25519_key,
    noise_hkdf, parse_peer_id,
};
use crate::text::{lower_text, trim_text};
use blake2::{Blake2s256, Digest};
use ml_dsa::{
    EncodedSignature, EncodedVerifyingKey, ExpandedSigningKey, MlDsa65, Signature, VerifyingKey,
};

/// Prefix of the hybrid root ID (multicodec `0x300002`).
pub const PREFIX_ROOT_PQ: [u8; 4] = [0x82, 0x80, 0xC0, 0x01];

/// Length of the public ML-DSA-65 key (FIPS 204).
pub const MLDSA_PUBLIC_LEN: usize = 1952;
/// Length of an ML-DSA-65 signature (FIPS 204).
pub const MLDSA_SIG_LEN: usize = 3309;
/// Context of the seal (8.11).
pub const SEAL_CONTEXT: &[u8] = b"alligator/2 seal";
const MLDSA_LABEL: &[u8] = b"alligator/2 mldsa";

/// `ξ = HKDF(seed, "alligator/2 mldsa", 32 bytes)` (8.1).
pub fn mldsa_xi(seed: &[u8; 32]) -> [u8; 32] {
    noise_hkdf(seed, MLDSA_LABEL, 1)[0]
}

fn mldsa_key(seed: &[u8; 32]) -> ExpandedSigningKey<MlDsa65> {
    ExpandedSigningKey::<MlDsa65>::from_seed(&mldsa_xi(seed).into())
}

/// Public ML-DSA-65 key of a root from the seed (1952 bytes).
pub fn root_pq_public(seed: &[u8; 32]) -> Vec<u8> {
    mldsa_key(seed).verifying_key().encode().to_vec()
}

/// Root ID from the seed: in profile `classic` like the peer ID, in profile `pq` hybrid (8.11).
pub fn root_id_from_seed(seed: &[u8; 32], profile: Profile) -> Vec<u8> {
    let ed = ed25519_dalek::SigningKey::from_bytes(seed)
        .verifying_key()
        .to_bytes();
    match profile {
        Profile::Classic => [&PREFIX_CLASSIC[..], &ed].concat(),
        Profile::Pq => [
            &PREFIX_ROOT_PQ[..],
            &ed,
            &Blake2s256::digest(root_pq_public(seed))[..],
        ]
        .concat(),
    }
}

/// ML-DSA-65 (pure, deterministic) with context; for vectors and own roots.
pub fn mldsa_sign(seed: &[u8; 32], msg: &[u8], ctx: &[u8]) -> Vec<u8> {
    mldsa_key(seed)
        .sign_deterministic(msg, ctx)
        .map(|s| s.encode().to_vec())
        .unwrap_or_default()
}

/// Verifies an ML-DSA-65 signature (pure, FIPS 204 Algorithm 3) with context.
pub fn mldsa_verify(public: &[u8], msg: &[u8], ctx: &[u8], sig: &[u8]) -> bool {
    let (Ok(pk), Ok(sig)) = (
        <&EncodedVerifyingKey<MlDsa65>>::try_from(public),
        <&EncodedSignature<MlDsa65>>::try_from(sig),
    ) else {
        return false;
    };
    let Some(sig) = Signature::<MlDsa65>::decode(sig) else {
        return false;
    };
    VerifyingKey::<MlDsa65>::decode(pk).verify_with_context(msg, ctx, &sig)
}

/// Checks `root-pq-key` against the hash in the hybrid root ID (8.11).
pub fn root_pq_key_matches(root_id: &[u8], key: &[u8]) -> bool {
    root_id.len() == PEER_ID_LEN_PQ
        && root_id.starts_with(&PREFIX_ROOT_PQ)
        && key.len() == MLDSA_PUBLIC_LEN
        && Blake2s256::digest(key)[..] == root_id[36..]
}

/// `seal = ML-DSA-65.Sign(sk-pq, root-id ‖ revocation-id-0, ctx = "alligator/2 seal")`.
pub fn sign_seal(seed: &[u8; 32], root_id: &[u8], revocation_id0: &[u8]) -> Vec<u8> {
    mldsa_sign(seed, &[root_id, revocation_id0].concat(), SEAL_CONTEXT)
}

/// Verifies a seal (8.11) together with `root-pq-key` against the root ID.
pub fn verify_seal(root_id: &[u8], root_pq_key: &[u8], revocation_id0: &[u8], seal: &[u8]) -> bool {
    root_pq_key_matches(root_id, root_pq_key)
        && mldsa_verify(
            root_pq_key,
            &[root_id, revocation_id0].concat(),
            SEAL_CONTEXT,
            seal,
        )
}

/// Checks a binary root ID.
pub fn parse_root_id(b: &[u8]) -> Option<Vec<u8>> {
    if b.starts_with(&PREFIX_ROOT_PQ) {
        (b.len() == PEER_ID_LEN_PQ && check_ed25519_key(&b[4..36]).is_ok()).then(|| b.to_vec())
    } else if b.starts_with(&PREFIX_CLASSIC) {
        parse_peer_id(b).ok().map(|p| p.0)
    } else {
        None
    }
}

/// Reads the text form as for the peer ID (`b` + base32).
pub fn parse_root_id_text(s: &str) -> Option<Vec<u8>> {
    let l = lower_text(s);
    let rest = l.strip_prefix('b').filter(|r| !r.is_empty())?;
    parse_root_id(&base32_decode(rest)?)
}

/// Text form of a root ID.
pub fn root_id_text(id: &[u8]) -> String {
    format!("b{}", base32_encode(id))
}

/// `"pq"` for hybrid roots, otherwise `"classic"`.
pub fn root_id_profile(id: &[u8]) -> &'static str {
    if id.starts_with(&PREFIX_ROOT_PQ) {
        "pq"
    } else {
        "classic"
    }
}

/// The Ed25519 key in a (checked) root ID.
pub(crate) fn root_id_ed25519(id: &[u8]) -> &[u8] {
    let off = if root_id_profile(id) == "pq" { 4 } else { 2 };
    &id[off..off + 32]
}

/// Text form of a token (11.2): `alt1` + base32(CBOR `[token, ? seal, ? root-pq-key]`).
pub fn token_text(b: &crate::authorizer::TokenBundle) -> String {
    let raw = crate::cbor::encode_value(&crate::access::bundle_value(b)).unwrap_or_default();
    format!("alt1{}", base32_encode(&raw))
}

/// Reads the text form (11.2); case-insensitive.
pub fn parse_token_text(s: &str) -> Option<crate::authorizer::TokenBundle> {
    let l = lower_text(trim_text(s));
    let raw = base32_decode(l.strip_prefix("alt1")?)?;
    crate::access::bundle_from_value(&crate::cbor::decode_value(&raw).ok()?)
}
