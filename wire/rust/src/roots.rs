//! Root-IDs (SPEC 8.11): Profil `classic` wie eine Peer-ID, Profil `pq` 68 Byte mit Präfix
//! `0x82 0x80 0xC0 0x01`, Ed25519-Schlüssel und BLAKE2s-256 des ML-DSA-65-Schlüssels.

use crate::identity::{
    PEER_ID_LEN_PQ, PREFIX_CLASSIC, Profile, base32_decode, base32_encode, check_ed25519_key,
    noise_hkdf, parse_peer_id,
};
use blake2::{Blake2s256, Digest};
use ml_dsa::{
    EncodedSignature, EncodedVerifyingKey, ExpandedSigningKey, MlDsa65, Signature, VerifyingKey,
};

/// Präfix der hybriden Root-ID (Multicodec `0x300002`).
pub const PREFIX_ROOT_PQ: [u8; 4] = [0x82, 0x80, 0xC0, 0x01];

/// Länge des öffentlichen ML-DSA-65-Schlüssels (FIPS 204).
pub const MLDSA_PUBLIC_LEN: usize = 1952;
/// Länge einer ML-DSA-65-Signatur (FIPS 204).
pub const MLDSA_SIG_LEN: usize = 3309;
/// Kontext des Siegels (8.11).
pub const SEAL_CONTEXT: &[u8] = b"alligator-wire/2 seal";
const MLDSA_LABEL: &[u8] = b"alligator-wire/2 mldsa";

/// `ξ = HKDF(seed, "alligator-wire/2 mldsa", 32 Byte)` (8.1).
pub fn mldsa_xi(seed: &[u8; 32]) -> [u8; 32] {
    noise_hkdf(seed, MLDSA_LABEL, 1)[0]
}

fn mldsa_key(seed: &[u8; 32]) -> ExpandedSigningKey<MlDsa65> {
    ExpandedSigningKey::<MlDsa65>::from_seed(&mldsa_xi(seed).into())
}

/// Öffentlicher ML-DSA-65-Schlüssel eines Roots aus dem Seed (1952 Byte).
pub fn root_pq_public(seed: &[u8; 32]) -> Vec<u8> {
    mldsa_key(seed).verifying_key().encode().to_vec()
}

/// Root-ID aus dem Seed: im Profil `classic` wie die Peer-ID, im Profil `pq` hybrid (8.11).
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

/// ML-DSA-65 (rein, deterministisch) mit Kontext; für Vektoren und eigene Roots.
pub fn mldsa_sign(seed: &[u8; 32], msg: &[u8], ctx: &[u8]) -> Vec<u8> {
    mldsa_key(seed)
        .sign_deterministic(msg, ctx)
        .map(|s| s.encode().to_vec())
        .unwrap_or_default()
}

/// Prüft eine ML-DSA-65-Signatur (rein, FIPS 204 Algorithmus 3) mit Kontext.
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

/// Prüft `root-pq-key` gegen den Hash in der hybriden Root-ID (8.11).
pub fn root_pq_key_matches(root_id: &[u8], key: &[u8]) -> bool {
    root_id.len() == PEER_ID_LEN_PQ
        && root_id.starts_with(&PREFIX_ROOT_PQ)
        && key.len() == MLDSA_PUBLIC_LEN
        && Blake2s256::digest(key)[..] == root_id[36..]
}

/// `siegel = ML-DSA-65.Sign(sk-pq, root-id ‖ revocation-id-0, ctx = "alligator-wire/2 seal")`.
pub fn sign_seal(seed: &[u8; 32], root_id: &[u8], revocation_id0: &[u8]) -> Vec<u8> {
    mldsa_sign(seed, &[root_id, revocation_id0].concat(), SEAL_CONTEXT)
}

/// Prüft ein Siegel (8.11) samt `root-pq-key` gegen die Root-ID.
pub fn verify_seal(root_id: &[u8], root_pq_key: &[u8], revocation_id0: &[u8], seal: &[u8]) -> bool {
    root_pq_key_matches(root_id, root_pq_key)
        && mldsa_verify(
            root_pq_key,
            &[root_id, revocation_id0].concat(),
            SEAL_CONTEXT,
            seal,
        )
}

/// Prüft eine binäre Root-ID.
pub fn parse_root_id(b: &[u8]) -> Option<Vec<u8>> {
    if b.starts_with(&PREFIX_ROOT_PQ) {
        (b.len() == PEER_ID_LEN_PQ && check_ed25519_key(&b[4..36]).is_ok()).then(|| b.to_vec())
    } else if b.starts_with(&PREFIX_CLASSIC) {
        parse_peer_id(b).ok().map(|p| p.0)
    } else {
        None
    }
}

/// Liest die Textform wie bei der Peer-ID (`b` + base32).
pub fn parse_root_id_text(s: &str) -> Option<Vec<u8>> {
    let l = s.to_ascii_lowercase();
    let rest = l.strip_prefix('b').filter(|r| !r.is_empty())?;
    parse_root_id(&base32_decode(rest)?)
}

/// Textform einer Root-ID.
pub fn root_id_text(id: &[u8]) -> String {
    format!("b{}", base32_encode(id))
}

/// `"pq"` für hybride Roots, sonst `"classic"`.
pub fn root_id_profile(id: &[u8]) -> &'static str {
    if id.starts_with(&PREFIX_ROOT_PQ) {
        "pq"
    } else {
        "classic"
    }
}

/// Textform eines Tokens (11.2): `alt1` + base32(CBOR `[token, ? siegel, ? root-pq-key]`).
pub fn token_text(b: &crate::authorizer::TokenBundle) -> String {
    let raw = crate::cbor::encode_value(&crate::access::bundle_value(b)).unwrap_or_default();
    format!("alt1{}", base32_encode(&raw))
}

/// Liest die Textform (11.2); Groß- und Kleinschreibung egal.
pub fn parse_token_text(s: &str) -> Option<crate::authorizer::TokenBundle> {
    let l = s.trim().to_ascii_lowercase();
    let raw = base32_decode(l.strip_prefix("alt1")?)?;
    crate::access::bundle_from_value(&crate::cbor::decode_value(&raw).ok()?)
}
