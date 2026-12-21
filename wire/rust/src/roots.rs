//! Root-IDs (SPEC 8.11): Profil `classic` wie eine Peer-ID, Profil `pq` 68 Byte mit Präfix
//! `0x82 0x80 0xC0 0x01`, Ed25519-Schlüssel und BLAKE2s-256 des ML-DSA-65-Schlüssels.

use crate::identity::{
    PEER_ID_LEN_PQ, PREFIX_CLASSIC, base32_decode, base32_encode, check_ed25519_key, parse_peer_id,
};

/// Präfix der hybriden Root-ID (Multicodec `0x300002`).
pub const PREFIX_ROOT_PQ: [u8; 4] = [0x82, 0x80, 0xC0, 0x01];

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
