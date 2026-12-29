//! Mandate for a partner (SPEC 8.13, PLANUNG DK2 to DK19): a root lets the tokens of another root
//! count within a scope and until a day. Here its form, issuing and checking; same behaviour as
//! js/src/mandate.ts and go/mandate.go (vectors/mandate.json).

use crate::authorizer::BundleMandate;
use crate::cbor::{Value, decode_value, encode_value};
use crate::config::{MAX_SCOPE_ENTRIES, RootScope, is_name};
use crate::identity::{base32_decode, base32_encode};
use crate::issue::{IssueError, Root, err, sign_root_cose};
use crate::revocations::{cose_parts, verify_root_cose};
use crate::roots::{parse_root_id, root_id_profile};
use crate::text::{lower_text, trim_text};
use sha2::{Digest, Sha512};

const MANDATE_AAD: &[u8] = b"alligator/2 mandate";
const VERSION: i128 = 1;
const DAY_S: u64 = 86_400;
/// Limit as in JS (`Number.MAX_SAFE_INTEGER`), so that all three decide the same.
const MAX_UINT: i128 = (1 << 53) - 1;

/// A mandate is at most this large, with its signatures.
pub const MAX_MANDATE_SIZE: usize = 16 * 1024;
/// Most days between `from` and `until`.
pub const MAX_MANDATE_DAYS: u64 = 365;
/// Most days in `max_days` of the scope: how long a token of the partner may hold.
pub const MAX_PARTNER_TOKEN_DAYS: u16 = 30;
/// `from` may be this much in the future: the clock of the issuer may be ahead.
pub const MANDATE_CLOCK_S: u64 = 5 * 60;

/// Content of a mandate; `from` and `until` are Unix times in seconds. The scope always has
/// `max_days`, unlike that of a root in `roots` (8.12).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mandate {
    pub issuer: Vec<u8>,
    pub partner: Vec<u8>,
    pub scope: RootScope,
    pub from: u64,
    pub until: u64,
    pub nonce: [u8; 16],
    /// SHA-512 of the payload; a revocation names it (8.8).
    pub id: [u8; 64],
}

/// What a root signs with [`sign_mandate`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MandateGrant {
    pub partner: Vec<u8>,
    pub scope: RootScope,
    pub from: u64,
    pub until: u64,
}

fn mandate_payload(issuer: &[u8], g: &MandateGrant, nonce: &[u8; 16]) -> Option<Vec<u8>> {
    let names = |l: &[String]| Value::Array(l.iter().cloned().map(Value::Text).collect());
    encode_value(&Value::Array(vec![
        Value::Int(VERSION),
        Value::Bytes(issuer.to_vec()),
        Value::Bytes(g.partner.clone()),
        Value::Array(vec![
            names(&g.scope.prefixes),
            names(&g.scope.groups),
            Value::Int(g.scope.max_days?.into()),
        ]),
        Value::Int(g.from.into()),
        Value::Int(g.until.into()),
        Value::Bytes(nonce.to_vec()),
    ]))
    .ok()
}

/// Distinct names that are not empty (8.3), at most `MAX_SCOPE_ENTRIES`.
fn name_list(v: &Value) -> Option<Vec<String>> {
    let Value::Array(a) = v else { return None };
    if a.len() > MAX_SCOPE_ENTRIES {
        return None;
    }
    let mut out: Vec<String> = Vec::with_capacity(a.len());
    for x in a {
        match x {
            Value::Text(s) if !s.is_empty() && is_name(s) && !out.contains(s) => {
                out.push(s.clone());
            }
            _ => return None,
        }
    }
    Some(out)
}

/// A partner never gets methods of the administration, whatever the issuer signed (PLANUNG DK5, DK14).
fn is_partner_prefix(p: &str) -> bool {
    p != "admin" && !p.starts_with("admin.")
}

fn scope_of(v: &Value) -> Option<RootScope> {
    let Value::Array(a) = v else { return None };
    let [prefixes, groups, Value::Int(days)] = a.as_slice() else {
        return None;
    };
    let (prefixes, groups) = (name_list(prefixes)?, name_list(groups)?);
    let days = u16::try_from(*days).ok()?;
    let ok = (1..=MAX_PARTNER_TOKEN_DAYS).contains(&days)
        && prefixes.iter().all(|p| is_partner_prefix(p))
        && !(prefixes.is_empty() && groups.is_empty());
    ok.then_some(RootScope {
        prefixes,
        groups,
        max_days: Some(days),
    })
}

/// Reads the payload of a mandate strictly as in 8.13; `None` if it does not match exactly.
pub fn parse_mandate_payload(payload: &[u8]) -> Option<Mandate> {
    let Ok(Value::Array(a)) = decode_value(payload) else {
        return None;
    };
    let [
        Value::Int(VERSION),
        Value::Bytes(issuer),
        Value::Bytes(partner),
        scope,
        Value::Int(from),
        Value::Int(until),
        Value::Bytes(nonce),
    ] = a.as_slice()
    else {
        return None;
    };
    let (issuer, partner) = (parse_root_id(issuer)?, parse_root_id(partner)?);
    if issuer == partner || root_id_profile(&issuer) != root_id_profile(&partner) {
        return None;
    }
    if !(0..=MAX_UINT).contains(from) || !(0..=MAX_UINT).contains(until) {
        return None;
    }
    let (from, until) = (*from as u64, *until as u64);
    if from >= until || until - from > MAX_MANDATE_DAYS * DAY_S {
        return None;
    }
    Some(Mandate {
        issuer,
        partner,
        scope: scope_of(scope)?,
        from,
        until,
        nonce: nonce.as_slice().try_into().ok()?,
        id: Sha512::digest(payload).into(),
    })
}

/// Reads a mandate without checking its signatures: a node looks at the issuer, the time and the
/// revocations first (8.13). `None` if size or form do not match.
pub fn read_mandate(mandate: &[u8]) -> Option<Mandate> {
    if mandate.len() > MAX_MANDATE_SIZE {
        return None;
    }
    parse_mandate_payload(&cose_parts(mandate)?.1)
}

/// Checks a mandate with its signatures, in profile `pq` with the ML-DSA-65 key of the issuer.
pub fn verify_mandate(mandate: &[u8], issuer_pq_key: Option<&[u8]>) -> Option<Mandate> {
    let m = read_mandate(mandate)?;
    verify_root_cose(mandate, &m.issuer, issuer_pq_key, MANDATE_AAD)?;
    Some(m)
}

/// Issues a mandate, signed as a revocation is (8.8). What no node would accept is an error
/// (`mandate`).
pub fn sign_mandate(root: &Root, g: &MandateGrant) -> Result<Vec<u8>, IssueError> {
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(|e| err("random", e.to_string()))?;
    let payload = mandate_payload(&root.root_id, g, &nonce)
        .filter(|p| parse_mandate_payload(p).is_some())
        .ok_or_else(|| err("mandate", "no node would accept this mandate"))?;
    sign_root_cose(root, payload, MANDATE_AAD)
}

/// Whether a mandate holds at this time (Unix seconds), revocations apart.
pub fn mandate_holds(m: &Mandate, now: i64) -> bool {
    u64::try_from(now).is_ok_and(|now| m.from <= now + MANDATE_CLOCK_S && now < m.until)
}

const PARTNER_PREFIX: &[u8] = b"alligator/2 partner";

/// The ID an issuer revokes to end everything it has given a partner (8.13, PLANUNG DK34): SHA-512 of
/// `"alligator/2 partner" ‖ root ID of the partner`. All mandates of this issuer for the partner stop counting,
/// also those it no longer knows of, and those it signs later.
pub fn partner_revocation_id(partner: &[u8]) -> [u8; 64] {
    Sha512::digest([PARTNER_PREFIX, partner].concat()).into()
}

const TEXT_PREFIX: &str = "alm1";

/// Text form of a mandate, as the partner gets it (11.2): `alm1` + base32(CBOR `[mandate, ? issuer-pq-key]`).
pub fn mandate_text(b: &BundleMandate) -> String {
    let parts = [Some(&b.mandate), b.issuer_pq_key.as_ref()];
    let v = parts.into_iter().flatten().cloned().map(Value::Bytes);
    let raw = encode_value(&Value::Array(v.collect())).unwrap_or_default();
    format!("{TEXT_PREFIX}{}", base32_encode(&raw))
}

/// Reads the text form; case-insensitive. Only the structure is checked, not the mandate.
pub fn parse_mandate_text(s: &str) -> Option<BundleMandate> {
    let l = lower_text(trim_text(s));
    let raw = base32_decode(l.strip_prefix(TEXT_PREFIX)?)?;
    let Value::Array(v) = decode_value(&raw).ok()? else {
        return None;
    };
    let mut parts = v.into_iter().map(|x| match x {
        Value::Bytes(b) => Some(b),
        _ => None,
    });
    let mandate = parts.next()??;
    let issuer_pq_key = match parts.next() {
        None => None,
        Some(k) => Some(k?),
    };
    (parts.next().is_none()).then_some(BundleMandate {
        mandate,
        issuer_pq_key,
    })
}
