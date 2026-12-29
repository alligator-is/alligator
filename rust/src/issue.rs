//! Roots offline (SPEC 8.3, 8.6, 8.8, 8.11, 11.3): creating a root, issuing, restricting
//! and reading tokens, the encrypted key file and signed revocation entries. Same
//! behaviour and formats as js/src/roots.ts (vectors/rootfile.json).
//!
//! The Datalog text is built by hand from names that cannot change it (8.3), never with
//! placeholders of the library.

use crate::authorizer::{TokenBundle, datalog_time};
use crate::biscuit::{DEFAULT_TOKEN_LIMITS, token_precheck};
use crate::cbor::{Value, decode_value, encode_value};
use crate::config::is_right_name;
use crate::identity::{PREFIX_CLASSIC, Profile, parse_peer_id};
use crate::roots::{PREFIX_ROOT_PQ, SEAL_CONTEXT, parse_root_id, root_id_ed25519};
use biscuit_auth::{Algorithm, Biscuit, BlockBuilder, PrivateKey, PublicKey};
use blake2::{Blake2s256, Digest};
use chacha20poly1305::aead::Aead;
use chacha20poly1305::{KeyInit, XChaCha20Poly1305, XNonce};
use ed25519_dalek::{Signer, SigningKey};
use ml_dsa::{ExpandedSigningKey, MlDsa65};

const REVOKE_AAD: &[u8] = b"alligator/2 revoke";
/// COSE algorithms: EdDSA and ML-DSA-65 (draft-ietf-cose-dilithium).
const ALG_EDDSA: i128 = -8;
const ALG_MLDSA65: i128 = -49;
/// Largest `seq` and `until` a verifier accepts (`Number.MAX_SAFE_INTEGER`, 8.8).
const MAX_UINT: u64 = (1 << 53) - 1;

/// Error with a stable code (the same codes as `alligatorError` in TS).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IssueError {
    pub code: &'static str,
    pub message: String,
}

impl std::fmt::Display for IssueError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for IssueError {}

pub(crate) fn err(code: &'static str, message: impl Into<String>) -> IssueError {
    IssueError {
        code,
        message: message.into(),
    }
}

fn token_err(e: impl std::fmt::Display) -> IssueError {
    err("token", format!("token error: {e}"))
}

// ---------------------------------------------------------------------------
// Root (8.1, 8.11)

/// ML-DSA-65 part of a root (profile `pq`). The signing key is expanded from `xi` when needed.
#[derive(Clone, PartialEq, Eq)]
pub struct RootMlDsa {
    pub xi: [u8; 32],
    /// Public key, 1952 bytes.
    pub public_key: Vec<u8>,
}

/// Never shows `xi`.
impl std::fmt::Debug for RootMlDsa {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RootMlDsa").finish_non_exhaustive()
    }
}

/// A root. `mldsa` only in profile `pq`.
#[derive(Clone, PartialEq, Eq)]
pub struct Root {
    pub profile: Profile,
    pub seed: [u8; 32],
    pub ed25519_public: [u8; 32],
    pub mldsa: Option<RootMlDsa>,
    /// 34 bytes (`classic`, like a peer ID) or 68 bytes (`pq`).
    pub root_id: Vec<u8>,
}

/// Never shows the seed.
impl std::fmt::Debug for Root {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Root")
            .field("profile", &self.profile)
            .field("root_id", &crate::roots::root_id_text(&self.root_id))
            .finish_non_exhaustive()
    }
}

/// Derives a root from the seed; in profile `pq` with ML-DSA-65 from `ξ` (8.1).
pub fn create_root(seed: &[u8], profile: Profile) -> Result<Root, IssueError> {
    let s: [u8; 32] = seed
        .try_into()
        .map_err(|_| err("seed-length", "seed must be 32 bytes long"))?;
    let xi = (profile == Profile::Pq).then(|| crate::roots::mldsa_xi(&s));
    Ok(root_from_parts(s, xi))
}

/// Root from seed and (profile `pq`) a given `ξ`, as read from a key file.
fn root_from_parts(seed: [u8; 32], xi: Option<[u8; 32]>) -> Root {
    let ed25519_public = SigningKey::from_bytes(&seed).verifying_key().to_bytes();
    let Some(xi) = xi else {
        return Root {
            profile: Profile::Classic,
            seed,
            ed25519_public,
            mldsa: None,
            root_id: [&PREFIX_CLASSIC[..], &ed25519_public].concat(),
        };
    };
    let public_key = mldsa_key(&xi).verifying_key().encode().to_vec();
    let root_id = [
        &PREFIX_ROOT_PQ[..],
        &ed25519_public,
        &Blake2s256::digest(&public_key)[..],
    ]
    .concat();
    Root {
        profile: Profile::Pq,
        seed,
        ed25519_public,
        mldsa: Some(RootMlDsa { xi, public_key }),
        root_id,
    }
}

fn mldsa_key(xi: &[u8; 32]) -> ExpandedSigningKey<MlDsa65> {
    ExpandedSigningKey::<MlDsa65>::from_seed(&(*xi).into())
}

/// ML-DSA-65 with context, hedged (FIPS 204 Algorithm 2 with fresh randomness), as noble
/// signs by default.
fn mldsa_sign_hedged(xi: &[u8; 32], msg: &[u8], ctx: &[u8]) -> Result<Vec<u8>, IssueError> {
    let len = u8::try_from(ctx.len()).map_err(|_| err("mldsa", "context too long"))?;
    let mut rnd = [0u8; 32];
    getrandom::fill(&mut rnd).map_err(|e| err("random", e.to_string()))?;
    let sig = mldsa_key(xi).sign_internal(&[&[0, len], ctx, msg], &rnd.into());
    Ok(sig.encode().to_vec())
}

/// Ed25519 key from a root ID, for the Biscuit library.
fn root_public_key(root_id: &[u8]) -> Result<PublicKey, IssueError> {
    let id = parse_root_id(root_id).ok_or_else(|| err("root-id", "invalid root ID"))?;
    PublicKey::from_bytes(root_id_ed25519(&id), Algorithm::Ed25519).map_err(token_err)
}

// ---------------------------------------------------------------------------
// Tokens (8.3, 8.6)

/// What a token grants (only facts in the authority block grant rights, 8.3).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Grant {
    /// Binary peer ID of the holder (34 or 68 bytes).
    pub holder: Vec<u8>,
    pub rights: Vec<String>,
    pub prefixes: Vec<String>,
    pub groups: Vec<String>,
    /// Expiry in seconds since 1970 (UTC); without expiry only deliberately (8.3: at most 90 days).
    pub expires: Option<i64>,
    /// Root IDs of the issuers of mandates: the token counts only under a mandate of one of them (8.13), so
    /// not at the nodes of the one that signs it. Its names are those of the issuers.
    pub mandate_from: Vec<Vec<u8>>,
}

/// Restriction (8.6): only these methods or prefixes (with `.` at the end, or `""`) and/or
/// a shorter expiry.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Restriction {
    pub only: Vec<String>,
    /// Expiry in seconds since 1970 (UTC).
    pub expires: Option<i64>,
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Names only from ASCII letters, digits and `_ . : / -`, at most 128 bytes (8.3), and the
/// right `$lookup` (7.1).
fn datalog_string(s: &str) -> Result<String, IssueError> {
    if !is_right_name(s) {
        return Err(err("token-name", format!("name not allowed: {s:?}")));
    }
    Ok(format!("\"{s}\""))
}

fn expiry_check(secs: i64) -> String {
    format!("check if time($t), $t < {};", datalog_time(secs))
}

/// Datalog text of the authority block (8.3), exactly as `grantCode` in TS.
pub fn grant_code(g: &Grant) -> Result<String, IssueError> {
    let holder = parse_peer_id(&g.holder).map_err(|e| err("peer-id", e.to_string()))?;
    let mut lines = vec![format!("holder(hex:{});", hex(&holder.0))];
    for r in &g.rights {
        lines.push(format!("right({});", datalog_string(r)?));
    }
    for p in &g.prefixes {
        lines.push(format!("right_prefix({});", datalog_string(p)?));
    }
    for gr in &g.groups {
        lines.push(format!("group({});", datalog_string(gr)?));
    }
    if lines.len() == 1 {
        return Err(err("token-empty", "token without right, prefix or group"));
    }
    if let Some(e) = g.expires {
        lines.push(expiry_check(e));
    }
    if !g.mandate_from.is_empty() {
        lines.push(mandate_check(&g.mandate_from)?);
    }
    Ok(lines.join("\n"))
}

fn mandate_check(issuers: &[Vec<u8>]) -> Result<String, IssueError> {
    let one = |id: &Vec<u8>| {
        let id = parse_root_id(id).ok_or_else(|| err("root-id", "invalid root ID"))?;
        Ok(format!("mandate(hex:{})", hex(&id)))
    };
    let all = issuers.iter().map(one).collect::<Result<Vec<_>, _>>()?;
    Ok(format!("check if {};", all.join(" or ")))
}

/// Datalog text of an attenuation block (8.6, only `check if`), exactly as `restrictionCode`
/// in TS.
pub fn restriction_code(r: &Restriction) -> Result<String, IssueError> {
    let mut lines = Vec::new();
    if !r.only.is_empty() {
        let mut alt = Vec::new();
        for m in &r.only {
            let s = datalog_string(m)?;
            alt.push(if m.is_empty() || m.ends_with('.') {
                format!("method($m), $m.starts_with({s})")
            } else {
                format!("method({s})")
            });
        }
        lines.push(format!("check if {};", alt.join(" or ")));
    }
    if let Some(e) = r.expires {
        lines.push(expiry_check(e));
    }
    if lines.is_empty() {
        return Err(err("token-empty", "restriction without content"));
    }
    Ok(lines.join("\n"))
}

/// Issues a token (8.3) with the root's Ed25519 key; in profile `pq` with seal over
/// revocation ID 0 and the root's ML-DSA key (8.11). Checks the result with the precheck (8.2).
pub fn issue_token(root: &Root, g: &Grant) -> Result<TokenBundle, IssueError> {
    issue_code(root, &grant_code(g)?)
}

/// Issues a token with the given authority block code, like [`issue_token`] (8.2, 8.3, 8.11).
pub fn issue_code(root: &Root, code: &str) -> Result<TokenBundle, IssueError> {
    let key = PrivateKey::from_bytes(&root.seed, Algorithm::Ed25519).map_err(token_err)?;
    let t = Biscuit::builder()
        .code(code)
        .and_then(|b| b.build(&key))
        .map_err(token_err)?;
    let token = t.to_vec().map_err(token_err)?;
    token_precheck(&token, DEFAULT_TOKEN_LIMITS).map_err(token_err)?;
    let Some(m) = &root.mldsa else {
        return Ok(TokenBundle {
            token,
            seal: None,
            root_pq_key: None,
            mandates: Vec::new(),
        });
    };
    let ids = t.revocation_identifiers();
    let id0 = ids
        .first()
        .ok_or_else(|| err("token", "token without block"))?;
    let seal = seal_token(root, id0)?;
    Ok(TokenBundle {
        token,
        seal: Some(seal),
        root_pq_key: Some(m.public_key.clone()),
        mandates: Vec::new(),
    })
}

/// `seal = ML-DSA-65.Sign(sk-pq, root-id ‖ revocation-id-0, ctx = "alligator/2 seal")`
/// (8.11), hedged.
pub fn seal_token(root: &Root, revocation_id0: &[u8]) -> Result<Vec<u8>, IssueError> {
    let m = root
        .mldsa
        .as_ref()
        .ok_or_else(|| err("root-profile", "seals exist only in profile pq"))?;
    mldsa_sign_hedged(
        &m.xi,
        &[&root.root_id[..], revocation_id0].concat(),
        SEAL_CONTEXT,
    )
}

/// Appends a restriction (8.6); this needs only the root ID (its Ed25519 key).
pub fn attenuate_token(
    token: &[u8],
    root_id: &[u8],
    r: &Restriction,
) -> Result<Vec<u8>, IssueError> {
    token_precheck(token, DEFAULT_TOKEN_LIMITS).map_err(token_err)?;
    let code = restriction_code(r)?;
    let t = Biscuit::from(token, root_public_key(root_id)?).map_err(token_err)?;
    let block = BlockBuilder::new().code(code.as_str()).map_err(token_err)?;
    let out = t
        .append(block)
        .and_then(|t| t.to_vec())
        .map_err(token_err)?;
    token_precheck(&out, DEFAULT_TOKEN_LIMITS).map_err(token_err)?;
    Ok(out)
}

/// One block of a token: Datalog version, source and revocation ID.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TokenBlock {
    pub version: u64,
    pub code: String,
    pub revocation_id: Vec<u8>,
}

/// Content of a token after precheck and signature check (authority block first).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TokenInfo {
    pub blocks: Vec<TokenBlock>,
    /// See [`token_expiry`].
    pub expires: Option<i64>,
}

/// Reads a token after precheck and signature check against the root ID.
pub fn inspect_token(token: &[u8], root_id: &[u8]) -> Result<TokenInfo, IssueError> {
    let versions = token_precheck(token, DEFAULT_TOKEN_LIMITS).map_err(token_err)?;
    let t = Biscuit::from(token, root_public_key(root_id)?).map_err(token_err)?;
    let ids = t.revocation_identifiers();
    let mut blocks = Vec::new();
    for (i, version) in versions.into_iter().enumerate() {
        let code = t.print_block_source(i).map_err(token_err)?;
        blocks.push(TokenBlock {
            version,
            code: code.trim().to_string(),
            revocation_id: ids.get(i).cloned().unwrap_or_default(),
        });
    }
    let expires = crate::token_end::authority_end(token);
    Ok(TokenInfo { blocks, expires })
}

/// Expiry (seconds since 1970) from the authority block (`check if time($t), $t < …`). Not from a check
/// with several alternatives (`or`): the token may hold on, and a revocation has to last as long (8.8).
pub fn token_expiry(info: &TokenInfo) -> Option<i64> {
    info.expires
}

// ---------------------------------------------------------------------------
// Key file (11.3)

/// Argon2id parameters: memory in KiB, passes, parallelism.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct KdfParams {
    pub m_kib: u32,
    pub t: u32,
    pub p: u32,
}

/// Default: 64 MiB, 3 passes, parallelism 1 (11.3).
pub const DEFAULT_KDF: KdfParams = KdfParams {
    m_kib: 65536,
    t: 3,
    p: 1,
};

/// Maximum values when reading, so that a foreign file cannot demand unlimited memory.
pub const MAX_KDF: KdfParams = KdfParams {
    m_kib: 4 * 1024 * 1024,
    t: 16,
    p: 8,
};

fn bad_file(why: &str) -> IssueError {
    err("root-file", format!("invalid key file: {why}"))
}

fn kdf_key(passphrase: &str, salt: &[u8], kdf: KdfParams) -> Result<[u8; 32], IssueError> {
    let params = argon2::Params::new(kdf.m_kib, kdf.t, kdf.p, Some(32))
        .map_err(|_| bad_file("KDF parameters"))?;
    let mut key = [0u8; 32];
    argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params)
        .hash_password_into(passphrase.as_bytes(), salt, &mut key)
        .map_err(|_| bad_file("KDF parameters"))?;
    Ok(key)
}

fn cbor(v: &Value) -> Result<Vec<u8>, IssueError> {
    encode_value(v).map_err(|e| err("cbor", e.to_string()))
}

/// Encrypts the seed (and in profile `pq` `ξ`) with a passphrase (11.3):
/// `{"v": 1, "kdf": ["argon2id", salt, m, t, p], "nonce": …, "ct": XChaCha20-Poly1305(CBOR [seed, ? ξ])}`.
pub fn encrypt_root_file(
    root: &Root,
    passphrase: &str,
    kdf: KdfParams,
) -> Result<Vec<u8>, IssueError> {
    let mut salt = [0u8; 16];
    let mut nonce = [0u8; 24];
    getrandom::fill(&mut salt).map_err(|e| err("random", e.to_string()))?;
    getrandom::fill(&mut nonce).map_err(|e| err("random", e.to_string()))?;
    let key = kdf_key(passphrase, &salt, kdf)?;
    let mut secret = vec![Value::Bytes(root.seed.to_vec())];
    if let Some(m) = &root.mldsa {
        secret.push(Value::Bytes(m.xi.to_vec()));
    }
    let ct = XChaCha20Poly1305::new(&key.into())
        .encrypt(
            &XNonce::from(nonce),
            cbor(&Value::Array(secret))?.as_slice(),
        )
        .map_err(|_| err("root-file", "encryption failed"))?;
    let text = |s: &str| Value::Text(s.into());
    cbor(&Value::Map(vec![
        (text("v"), Value::Int(1)),
        (
            text("kdf"),
            Value::Array(vec![
                text("argon2id"),
                Value::Bytes(salt.to_vec()),
                Value::Int(kdf.m_kib.into()),
                Value::Int(kdf.t.into()),
                Value::Int(kdf.p.into()),
            ]),
        ),
        (text("nonce"), Value::Bytes(nonce.to_vec())),
        (text("ct"), Value::Bytes(ct)),
    ]))
}

/// Decrypts a key file (11.3). Rejects too large KDF parameters before computing; a wrong
/// passphrase (or a modified file) gives the code `root-passphrase`.
pub fn decrypt_root_file(file: &[u8], passphrase: &str) -> Result<Root, IssueError> {
    let Ok(Value::Map(m)) = decode_value(file) else {
        return Err(bad_file("structure"));
    };
    let get = |k: &str| {
        m.iter()
            .find(|(key, _)| matches!(key, Value::Text(t) if t == k))
            .map(|(_, v)| v)
    };
    let (
        Some(Value::Int(1)),
        Some(Value::Array(kdf)),
        Some(Value::Bytes(nonce)),
        Some(Value::Bytes(ct)),
    ) = (get("v"), get("kdf"), get("nonce"), get("ct"))
    else {
        return Err(bad_file("structure"));
    };
    let [
        Value::Text(alg),
        Value::Bytes(salt),
        Value::Int(mk),
        Value::Int(t),
        Value::Int(p),
    ] = kdf.as_slice()
    else {
        return Err(bad_file("KDF"));
    };
    if alg != "argon2id" || salt.len() != 16 || nonce.len() != 24 {
        return Err(bad_file("KDF"));
    }
    let limit = |v: i128, max: u32| u32::try_from(v).ok().filter(|v| *v <= max);
    let (Some(m_kib), Some(t), Some(p)) = (
        limit(*mk, MAX_KDF.m_kib),
        limit(*t, MAX_KDF.t),
        limit(*p, MAX_KDF.p),
    ) else {
        return Err(bad_file("KDF parameters"));
    };
    let key = kdf_key(passphrase, salt, KdfParams { m_kib, t, p })?;
    let nonce = XNonce::try_from(nonce.as_slice()).map_err(|_| bad_file("KDF"))?;
    let plain = XChaCha20Poly1305::new(&key.into())
        .decrypt(&nonce, ct.as_slice())
        .map_err(|_| err("root-passphrase", "wrong passphrase or file modified"))?;
    let Ok(Value::Array(secret)) = decode_value(&plain) else {
        return Err(bad_file("content"));
    };
    let Some(Value::Bytes(seed)) = secret.first() else {
        return Err(bad_file("content"));
    };
    let seed: [u8; 32] = seed
        .as_slice()
        .try_into()
        .map_err(|_| err("seed-length", "seed must be 32 bytes long"))?;
    let xi = match secret.get(1) {
        None => None,
        Some(Value::Bytes(x)) => {
            Some(<[u8; 32]>::try_from(x.as_slice()).map_err(|_| bad_file("ξ"))?)
        }
        Some(_) => return Err(bad_file("ξ")),
    };
    Ok(root_from_parts(seed, xi))
}

// ---------------------------------------------------------------------------
// Revocation (8.8)

fn cose_header(alg: i128) -> Result<Vec<u8>, IssueError> {
    cbor(&Value::Map(vec![(Value::Int(1), Value::Int(alg))]))
}

/// Signs a revocation (8.8): profile `classic` as `COSE_Sign1` with Ed25519, profile `pq`
/// as `COSE_Sign` with two signatures (Ed25519, then ML-DSA-65 without context, hedged);
/// `external_aad = "alligator/2 revoke"`. `until` 0 means: the token has no expiry.
pub fn sign_revocation(
    root: &Root,
    seq: u64,
    revocation_id: &[u8],
    until: u64,
) -> Result<Vec<u8>, IssueError> {
    if revocation_id.len() != 64 {
        return Err(err("revocation-id", "revocation ID must be 64 bytes long"));
    }
    if seq > MAX_UINT || until > MAX_UINT {
        return Err(err("revocation", "seq and until must be at most 2^53 - 1"));
    }
    let payload = cbor(&Value::Array(vec![
        Value::Bytes(root.root_id.clone()),
        Value::Int(seq.into()),
        Value::Bytes(revocation_id.to_vec()),
        Value::Int(until.into()),
    ]))?;
    sign_root_cose(root, payload, REVOKE_AAD)
}

/// Signs `payload` as `COSE_Sign1` with an Ed25519 seed and the given `external_aad`.
pub fn sign_cose1(seed: &[u8; 32], payload: Vec<u8>, aad: &[u8]) -> Result<Vec<u8>, IssueError> {
    let prot = cose_header(ALG_EDDSA)?;
    let tbs = cbor(&Value::Array(vec![
        Value::Text("Signature1".into()),
        Value::Bytes(prot.clone()),
        Value::Bytes(aad.to_vec()),
        Value::Bytes(payload.clone()),
    ]))?;
    let sig = SigningKey::from_bytes(seed).sign(&tbs).to_bytes().to_vec();
    cbor(&Value::Array(vec![
        Value::Bytes(prot),
        Value::Map(Vec::new()),
        Value::Bytes(payload),
        Value::Bytes(sig),
    ]))
}

/// Signs `payload` with the root as a revocation is signed (8.8), with another
/// `external_aad` (e.g. updates of the app, 11.5): `classic` `COSE_Sign1` with Ed25519, `pq`
/// `COSE_Sign` with Ed25519, then ML-DSA-65 without context, hedged.
pub fn sign_root_cose(root: &Root, payload: Vec<u8>, aad: &[u8]) -> Result<Vec<u8>, IssueError> {
    let Some(m) = &root.mldsa else {
        return sign_cose1(&root.seed, payload, aad);
    };
    let ed = SigningKey::from_bytes(&root.seed);
    let aad = Value::Bytes(aad.to_vec());
    let empty = || Value::Map(Vec::new());
    let tbs = |prot: &[u8]| {
        cbor(&Value::Array(vec![
            Value::Text("Signature".into()),
            Value::Bytes(Vec::new()),
            Value::Bytes(prot.to_vec()),
            aad.clone(),
            Value::Bytes(payload.clone()),
        ]))
    };
    let (p_ed, p_pq) = (cose_header(ALG_EDDSA)?, cose_header(ALG_MLDSA65)?);
    let sig_ed = ed.sign(&tbs(&p_ed)?).to_bytes().to_vec();
    let sig_pq = mldsa_sign_hedged(&m.xi, &tbs(&p_pq)?, b"")?;
    cbor(&Value::Array(vec![
        Value::Bytes(Vec::new()),
        empty(),
        Value::Bytes(payload.clone()),
        Value::Array(vec![
            Value::Array(vec![Value::Bytes(p_ed), empty(), Value::Bytes(sig_ed)]),
            Value::Array(vec![Value::Bytes(p_pq), empty(), Value::Bytes(sig_pq)]),
        ]),
    ]))
}

// ---------------------------------------------------------------------------
// The list of revocations next to the root file (11.3), shared by the command and the app

pub use crate::mandate_log::{
    MandateState, RENEW_MANDATE_DAYS, RevokedPartner, issued_mandates, mandate_log_path,
    mandate_over, mandate_state, partner_revoked, read_mandate_log, revoke_partner,
    sign_mandate_logged, token_limit,
};
pub use crate::revocation_log::{
    Restored, create_revocation_log, restore_revocation_log, revocation_log_path, revoke_logged,
};

/// Longest lifetime of a token in days (8.3).
pub const MAX_TOKEN_DAYS: i64 = 90;
