//! Authorizer (SPEC 8.3–8.5, 8.11, 9.2; PLANUNG 3.3): checks tokens when presented and every
//! call against the policies from 8.5. Same behaviour as js/src/authorizer.ts and
//! go/authorizer.go (vectors/authorizer.json).
//! In profile `pq` every token needs a valid seal (ML-DSA-65, 8.11).

#[path = "token_grant.rs"]
mod token_grant;
pub use token_grant::*;
#[path = "authorizer_partner.rs"]
mod partner;
pub use partner::*;

use crate::biscuit::{
    TokenError, TokenLimits, token_groups, token_holders, token_mandate_from, token_precheck,
    token_symbols, token_weight,
};
use crate::cbor::Value;
use crate::config::{AccessFact, RootScope, access_code, is_right_name};
use crate::identity::Profile;
use crate::roots::{
    parse_root_id, root_id_from_seed, root_id_profile, root_pq_key_matches, verify_seal,
};
use biscuit_auth::error::RunLimit;
use biscuit_auth::{Algorithm, AuthorizerBuilder, AuthorizerLimits as BLimits, Biscuit, PublicKey};
use blake2::{Blake2s256, Digest};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Policies from SPEC 8.5 (normative).
pub const POLICIES: &str = "allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;";

/// Takeover protection (11.1): for `admin.roots.*` and `admin.config.set` over the network,
/// only a token that names the method individually with `right("…")` suffices.
pub const STRICT_POLICIES: &str = "allow if peer($p), holder($p), method($m), right($m);
deny if true;";

/// Policy for groups (PLANUNG GZ4): a token proves its groups when it belongs to the peer and its
/// checks hold with the facts `peer`, `node` and `time` alone; no method, no access.datalog.
pub const GROUP_POLICY: &str = "allow if peer($p), holder($p);";

/// Methods under takeover protection (11.1).
pub fn is_takeover_method(method: &str) -> bool {
    method.starts_with("admin.roots.") || method == "admin.config.set"
}

/// How long a decision is valid (seconds, SPEC 8.5).
pub const DECISION_CACHE_SECS: i64 = 60;
/// Above this the cache is cleared.
pub const MAX_DECISION_CACHE: usize = 10_000;
/// At most this many arguments become `arg` facts.
pub const MAX_ARG_FACTS: usize = 16;
/// Longest string taken over as an `arg` fact (bytes of UTF-8).
pub const MAX_ARG_STRING: usize = 1024;

/// Limits of the evaluation and for tokens (SPEC 9.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AuthorizerLimits {
    pub facts: u64,
    pub iterations: u64,
    pub time_ms: u64,
    pub token_size: usize,
    pub token_blocks: usize,
    pub tokens_per_peer: usize,
}

/// The recommended limits from SPEC 9.2: 1000 facts, 100 iterations, 5 ms, tokens of
/// at most 4096 bytes and 8 blocks, 8 tokens per peer.
pub const DEFAULT_AUTHORIZER_LIMITS: AuthorizerLimits = AuthorizerLimits {
    facts: 1000,
    iterations: 100,
    time_ms: 5,
    token_size: 4096,
    token_blocks: 8,
    tokens_per_peer: 8,
};

/// A mandate as it comes along with a token of the partner (8.13), in profile `pq` with the ML-DSA key of
/// its issuer.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BundleMandate {
    pub mandate: Vec<u8>,
    pub issuer_pq_key: Option<Vec<u8>>,
}

/// A presented token with seal and ML-DSA key of the root (profile `pq`, 8.11); one of a partner with its
/// mandates (8.13).
#[derive(Debug, Clone, Default)]
pub struct TokenBundle {
    pub token: Vec<u8>,
    pub seal: Option<Vec<u8>>,
    pub root_pq_key: Option<Vec<u8>>,
    pub mandates: Vec<BundleMandate>,
}

#[derive(Clone)]
struct AzRoot {
    id: Vec<u8>,
    key: PublicKey,
    /// ML-DSA-65 key (profile `pq`), remembered from the first valid token (8.11).
    pq_key: Option<Vec<u8>>,
    /// Scope of a restricted root (PLANUNG BR1–BR5, ZB1); `None` = unrestricted.
    scope: Option<RootScope>,
    /// For a partner: who has signed its mandate (8.13).
    issuer: Option<Vec<u8>>,
}

/// Policies for tokens of a root with a scope (8.12, PLANUNG BR5, TK1): with `direct` the rules for
/// `right` and `right_prefix`, and one rule for each of `groups`, the groups of the scope that give
/// the method of this call. The policy names neither the method nor the rights of a group: facts of
/// the authority block count like those of the authorizer, so a restricted root could write them
/// into its own token. Which groups those are is decided in code before (`scope_rules`).
pub fn scope_policies(direct: bool, groups: &[&str]) -> String {
    let mut lines = Vec::new();
    if direct {
        lines.push("allow if peer($p), holder($p), method($m), right($m);".to_string());
        lines.push(
            "allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);"
                .to_string(),
        );
    }
    for g in groups {
        lines.push(format!("allow if peer($p), holder($p), group(\"{g}\");"));
    }
    lines.push("deny if true;".to_string());
    lines.join("\n")
}

/// The rights of a group from access.datalog (8.4), looked up in code for roots with a scope (8.12).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GroupRights {
    pub methods: HashSet<String>,
    pub prefixes: Vec<String>,
}

/// The facts of access.datalog by group.
pub fn group_rights(facts: &[AccessFact]) -> HashMap<String, GroupRights> {
    let mut out = HashMap::<String, GroupRights>::new();
    for f in facts {
        let r = out.entry(f.group.clone()).or_default();
        if f.kind == "group_right" {
            r.methods.insert(f.value.clone());
        } else {
            r.prefixes.push(f.value.clone());
        }
    }
    out
}

/// Which rules of a restricted root apply to a method (PLANUNG ZB1, SPEC 8.12): `(direct,
/// groups)`. Direct rights only under a prefix of the scope (for `admin.*` only a prefix that
/// itself begins with `admin.`), group rights for every method except `admin.*` and only for the
/// groups of the scope to which access.datalog gives the method, never the takeover methods.
pub fn scope_rules<'a>(
    scope: &'a RootScope,
    method: &str,
    rights: &HashMap<String, GroupRights>,
) -> (bool, Vec<&'a str>) {
    if is_takeover_method(method) {
        return (false, Vec::new());
    }
    let admin = method.starts_with("admin.");
    let direct = scope
        .prefixes
        .iter()
        .any(|p| method.starts_with(p.as_str()) && (!admin || p.starts_with("admin.")));
    let gives = |g: &&String| {
        !admin
            && rights.get(*g).is_some_and(|r| {
                r.methods.contains(method) || r.prefixes.iter().any(|p| method.starts_with(p))
            })
    };
    let groups = scope.groups.iter().filter(gives).map(String::as_str);
    (direct, groups.collect())
}

#[derive(Clone)]
struct StoredToken {
    token_ref: Vec<u8>,
    root: Vec<u8>,
    biscuit: Biscuit,
    revocation_ids: Vec<Vec<u8>>,
    uses_arg: bool,
    /// It gets this part of the steps (`token_weight`).
    weight: u64,
    /// Group facts of the authority block (PLANUNG GZ3); valid only after evaluation.
    groups: Vec<String>,
    /// Unix second from which on it holds no more ([`token_end_of`]).
    end: Option<i64>,
    /// What its root has signed about that (`authority_end`): no other block counts for `maxDays` (8.12).
    root_end: Option<i64>,
    /// It counts only under a mandate of one of these (`token_mandate_from`).
    mandate_from: Option<Vec<Vec<u8>>>,
}

/// Groups of a token that passed evaluation, with its root (PLANUNG GZ5).
type GroupEntry = (Vec<u8>, Vec<String>);

/// Roots, local facts, tokens per peer, revocations and cache. Not thread-safe: the
/// caller puts it in a mutex if needed.
pub struct Authorizer {
    profile: Profile,
    node: Vec<u8>,
    roots: Vec<AzRoot>,
    local: String,
    /// The same facts by group, for roots with a scope (8.12).
    rights: HashMap<String, GroupRights>,
    /// `adminRemote` from node.json: methods under takeover protection over the network (11.1).
    admin_remote: bool,
    /// Root IDs that `add_own_root` has already added.
    own_roots: Vec<Vec<u8>>,
    /// Do not count against `limits.facts` (9.2).
    local_facts: u64,
    limits: AuthorizerLimits,
    /// Revoked IDs, each with the roots that have revoked it (PLANUNG DK23).
    revoked: HashMap<Vec<u8>, HashSet<Vec<u8>>>,
    /// Mandates that came along with tokens (8.13).
    mandates: Vec<HeldMandate>,
    peers: HashMap<Vec<u8>, Vec<StoredToken>>,
    cache: HashMap<(Vec<u8>, String), (bool, i64)>,
    /// Groups per peer, 60 s like decisions (PLANUNG GZ5).
    group_cache: HashMap<Vec<u8>, (Vec<GroupEntry>, i64)>,
    /// Checks per peer that ended because of time or cost much, in a window of `BUSY_WINDOW` (9.2,
    /// PLANUNG HL2, TK4).
    busy: Mutex<HashMap<Vec<u8>, BusyChecks>>,
    /// See `authorizer_version`.
    version: u64,
}

/// Error on creation: a root ID is invalid.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorizerError(pub String);

impl std::fmt::Display for AuthorizerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for AuthorizerError {}

/// Creates an authorizer. `roots` are the trusted roots (binary); the own
/// root is one of them (8.1).
pub fn new_authorizer(
    profile: Profile,
    node: &[u8],
    roots: &[Vec<u8>],
    access: &[AccessFact],
    limits: AuthorizerLimits,
    revoked: &[Vec<u8>],
) -> Result<Authorizer, AuthorizerError> {
    let mut az_roots = Vec::new();
    for id in roots {
        az_roots.push(az_root(id).ok_or_else(|| AuthorizerError("invalid root ID".into()))?);
    }
    let mut az = Authorizer {
        profile,
        node: node.to_vec(),
        roots: az_roots,
        local: access_code(access),
        rights: group_rights(access),
        admin_remote: false,
        own_roots: Vec::new(),
        local_facts: access.len() as u64,
        limits,
        revoked: HashMap::new(),
        mandates: Vec::new(),
        peers: HashMap::new(),
        cache: HashMap::new(),
        group_cache: HashMap::new(),
        busy: Mutex::new(HashMap::new()),
        version: 0,
    };
    revoke(&mut az, revoked);
    Ok(az)
}

fn az_root(id: &[u8]) -> Option<AzRoot> {
    let id = parse_root_id(id)?;
    let off = if root_id_profile(&id) == "pq" { 4 } else { 2 };
    let key = PublicKey::from_bytes(&id[off..off + 32], Algorithm::Ed25519).ok()?;
    Some(AzRoot {
        id,
        key,
        pq_key: None,
        scope: None,
        issuer: None,
    })
}

/// Sets the scope of a known root (PLANUNG BR1–BR8); `None` = unrestricted. Clears the decision
/// and group caches; loaded tokens stay. `false` if the root is unknown.
pub fn set_root_scope(az: &mut Authorizer, id: &[u8], scope: Option<&RootScope>) -> bool {
    let Some(r) = az.roots.iter_mut().find(|r| r.id == id) else {
        return false;
    };
    r.scope = scope.cloned();
    drop_revoked(az); // its revocations may count for more now
    true
}

/// Scope of a root; `None` = unrestricted or unknown.
pub fn root_scope(az: &Authorizer, id: &[u8]) -> Option<RootScope> {
    az.roots.iter().find(|r| r.id == id)?.scope.clone()
}

/// Root IDs without a scope, the own ones included.
pub(crate) fn unscoped_roots(az: &Authorizer) -> impl Iterator<Item = &Vec<u8>> {
    az.roots.iter().filter(|r| r.scope.is_none()).map(|r| &r.id)
}

/// Groups of a token that count (PLANUNG BR9): with a restricted root or a partner only those in its scope.
fn scoped_groups(t: &StoredToken, root: &AzRoot) -> Vec<String> {
    match &root.scope {
        None => t.groups.clone(),
        Some(s) => t
            .groups
            .iter()
            .filter(|g| s.groups.contains(g))
            .cloned()
            .collect(),
    }
}

/// Sets `adminRemote` from node.json (11.1).
pub fn set_admin_remote(az: &mut Authorizer, on: bool) {
    az.admin_remote = on;
    clear_caches(az);
}

/// Adds a root (`admin.roots.add`); `false` if the ID is invalid or does not
/// match the profile.
pub fn add_root(az: &mut Authorizer, id: &[u8]) -> bool {
    let Some(r) = az_root(id) else {
        return false;
    };
    if az.profile == Profile::Pq && root_id_profile(id) != "pq" {
        return false;
    }
    if !az.roots.iter().any(|x| x.id == id) {
        az.roots.push(r);
        drop_revoked(az); // those of a partner may count for more now
    }
    true
}

/// Removes a root together with the tokens it signed (`admin.roots.remove`).
pub fn remove_root(az: &mut Authorizer, id: &[u8]) {
    az.roots.retain(|r| r.id != id);
    for list in az.peers.values_mut() {
        list.retain(|t| t.root != id);
    }
    az.peers.retain(|_, list| !list.is_empty());
    clear_caches(az);
}

/// Replaces the local group rights (`admin.groups.*`).
pub fn set_access(az: &mut Authorizer, facts: &[AccessFact]) {
    az.local = access_code(facts);
    az.rights = group_rights(facts);
    az.local_facts = facts.len() as u64;
    clear_caches(az);
}

/// Adds the own key as a root (8.1, PLANUNG K8) and returns the root ID;
/// in profile `pq` hybrid, with ML-DSA-65 from the seed.
pub fn add_own_root(az: &mut Authorizer, seed: &[u8; 32]) -> Option<Vec<u8>> {
    let id = root_id_from_seed(seed, az.profile);
    let pq_key = (az.profile == Profile::Pq).then(|| crate::roots::root_pq_public(seed));
    if !az.own_roots.contains(&id) {
        let mut r = az_root(&id)?;
        r.pq_key = pq_key;
        az.own_roots.push(id.clone());
        if let Some(x) = az.roots.iter_mut().find(|x| x.id == id) {
            x.pq_key = x.pq_key.take().or(r.pq_key);
        } else {
            az.roots.push(r);
        }
    }
    Some(id)
}

/// Sets the ML-DSA-65 key of a root (read from `roots/<root-id>.pq`); `false`
/// if the root is missing or the key does not match the hash in the root ID.
pub fn set_root_pq_key(az: &mut Authorizer, id: &[u8], key: &[u8]) -> bool {
    if !root_pq_key_matches(id, key) {
        return false;
    }
    match az.roots.iter_mut().find(|r| r.id == id) {
        Some(r) => {
            r.pq_key = Some(key.to_vec());
            true
        }
        None => false,
    }
}

/// `token-ref = BLAKE2s-256(token-bytes)[0..16]` (8.7).
pub fn token_ref(token: &[u8]) -> Vec<u8> {
    Blake2s256::digest(token)[..16].to_vec()
}

/// Result of `add_token`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddResult {
    Ok,
    Duplicate,
    Precheck(TokenError),
    Root,
    /// It brings mandates (8.13), but none counts for the root that signed it; or it is bound to the
    /// mandates of other issuers.
    Mandate,
    Seal,
    Revoked,
    Holder,
    Limit,
}

impl AddResult {
    /// Short form as in vectors/authorizer.json.
    pub fn code(&self) -> &'static str {
        match self {
            AddResult::Ok => "ok",
            AddResult::Duplicate => "duplicate",
            AddResult::Precheck(TokenError::Size) => "precheck:size",
            AddResult::Precheck(TokenError::Blocks) => "precheck:blocks",
            AddResult::Precheck(TokenError::Version) => "precheck:version",
            AddResult::Precheck(TokenError::Format) => "precheck:format",
            AddResult::Root => "root",
            AddResult::Mandate => "mandate",
            AddResult::Seal => "seal",
            AddResult::Revoked => "revoked",
            AddResult::Holder => "holder",
            AddResult::Limit => "limit",
        }
    }
}

/// Checks a presented token and stores it for the peer (8.2, 8.7, 8.8, 8.11), with the mandates it brings
/// (8.13).
pub fn add_token(az: &mut Authorizer, peer: &[u8], t: &TokenBundle) -> AddResult {
    add_token_at(az, peer, t, now_secs())
}

/// [`add_token`] at a time (seconds since 1970).
pub fn add_token_at(az: &mut Authorizer, peer: &[u8], t: &TokenBundle, now: i64) -> AddResult {
    // One whose mandates are over takes no slot, and it may come again with a new one (8.13).
    let own = az.peers.get(peer).into_iter().flatten();
    let list: Vec<_> = own
        .filter(|x| {
            let mut rules = entries_for(az, &x.root, now).into_iter();
            rules.any(|r| counts_under(x, r))
        })
        .collect();
    let (stored, fresh) = match verify_token(az, peer, t, Some(&list), now) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let keep: Vec<_> = list.iter().map(|x| x.token_ref.clone()).collect();
    // Bound to a mandate, and there is none for it here: no slot (8.13, PLANUNG DK33).
    let known = entries_for(az, &stored.root, now).into_iter();
    let mut rules = known.chain(fresh.iter().map(|(h, _)| &h.root));
    if !rules.any(|r| counts_under(&stored, r)) {
        return AddResult::Mandate;
    }
    if take_mandates(az, fresh, now) {
        clear_caches(az);
    }
    // In profile `classic` not needed for the token, but for what a hybrid root revokes (8.8, PLANUNG DK40).
    let own_key = |k: &&Vec<u8>| root_pq_key_matches(&stored.root, k);
    if let Some(k) = t.root_pq_key.as_ref().filter(own_key) {
        let partners = az.mandates.iter_mut().map(|h| &mut h.root);
        for r in az.roots.iter_mut().chain(partners) {
            if r.id == stored.root && r.pq_key.is_none() {
                r.pq_key = Some(k.clone());
            }
        }
    }
    let list = az.peers.entry(peer.to_vec()).or_default();
    list.retain(|x| keep.contains(&x.token_ref));
    list.push(stored);
    clear_peer_cache(az, peer);
    AddResult::Ok
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// Checks a token like `add_token` without storing it (`admin.tokens.put` with the own
/// peer ID).
pub fn check_token(az: &Authorizer, peer: &[u8], t: &TokenBundle) -> AddResult {
    match verify_token(az, peer, t, None, now_secs()) {
        Ok(_) => AddResult::Ok,
        Err(r) => r,
    }
}

/// Checks an own token of a root this node does not trust (PLANUNG EL16): precheck, Ed25519
/// signature with the key from `root_id`, in profile `pq` the root's ML-DSA key from the
/// bundle against the hash in the root ID and the seal, holder = `peer`. The authorizer
/// learns no root.
pub fn check_foreign_token(
    az: &Authorizer,
    root_id: &[u8],
    peer: &[u8],
    t: &TokenBundle,
) -> AddResult {
    let limits = TokenLimits {
        max_size: az.limits.token_size,
        max_blocks: az.limits.token_blocks,
    };
    if let Err(e) = token_precheck(&t.token, limits) {
        return AddResult::Precheck(e);
    }
    let Some(root) = az_root(root_id) else {
        return AddResult::Root;
    };
    if az.profile == Profile::Pq && root_id_profile(&root.id) != "pq" {
        return AddResult::Root;
    }
    let Ok(biscuit) = Biscuit::from(&t.token, root.key) else {
        return AddResult::Root;
    };
    if az.profile == Profile::Pq {
        let ids = biscuit.revocation_identifiers();
        let (Some(seal), Some(key), Some(id0)) = (&t.seal, &t.root_pq_key, ids.first()) else {
            return AddResult::Seal;
        };
        if !verify_seal(&root.id, key, id0, seal) {
            return AddResult::Seal;
        }
    }
    match token_holders(&t.token) {
        Ok(h) if h.iter().any(|h| h == peer) => AddResult::Ok,
        Ok(_) => AddResult::Holder,
        Err(_) => AddResult::Precheck(TokenError::Format),
    }
}

/// A token that passed every check, and the mandates that came along and are new.
type Verified = (StoredToken, Vec<(HeldMandate, Option<Vec<u8>>)>);

/// `list`: the tokens of the peer, if this one is to take a slot beside them.
fn verify_token(
    az: &Authorizer,
    peer: &[u8],
    t: &TokenBundle,
    list: Option<&[&StoredToken]>,
    now: i64,
) -> Result<Verified, AddResult> {
    let limits = TokenLimits {
        max_size: az.limits.token_size,
        max_blocks: az.limits.token_blocks,
    };
    if let Err(e) = token_precheck(&t.token, limits) {
        return Err(AddResult::Precheck(e));
    }
    let r = token_ref(&t.token);
    let slot = list.is_some();
    let list = list.unwrap_or_default();
    if list.iter().any(|x| x.token_ref == r) {
        return Err(AddResult::Duplicate);
    }
    if slot && list.len() >= az.limits.tokens_per_peer {
        return Err(AddResult::Limit);
    }
    let opened = az.roots.iter().find_map(|root| {
        Some(FoundPartner {
            biscuit: Biscuit::from(&t.token, root.key).ok()?,
            root: root.clone(),
            fresh: Vec::new(),
        })
    });
    let Some(found) = opened.or_else(|| find_partner(az, t, now)) else {
        return Err(match t.mandates.is_empty() {
            true => AddResult::Root,
            false => AddResult::Mandate,
        });
    };
    let (root, biscuit) = (found.root.id, found.biscuit);
    let ids = biscuit.revocation_identifiers();
    // The same blocks can be written with other bytes, and so with another ref (8.7, PLANUNG TK6).
    if list.iter().any(|x| x.revocation_ids == ids) {
        return Err(AddResult::Duplicate);
    }
    if ids.iter().any(|id| is_revoked(az, id, &root)) {
        return Err(AddResult::Revoked);
    }
    if az.profile == Profile::Pq {
        let (Some(seal), Some(id0)) = (&t.seal, ids.first()) else {
            return Err(AddResult::Seal);
        };
        let Some(key) = t.root_pq_key.clone().or_else(|| root_pq_key(az, &root)) else {
            return Err(AddResult::Seal);
        };
        if root_id_profile(&root) != "pq" || !verify_seal(&root, &key, id0, seal) {
            return Err(AddResult::Seal);
        }
    }
    // Only tokens of this peer take a slot and admit it (8.10).
    match token_holders(&t.token) {
        Ok(h) if h.iter().any(|h| h == peer) => {}
        Ok(_) => return Err(AddResult::Holder),
        Err(_) => return Err(AddResult::Precheck(TokenError::Format)),
    }
    let Ok(symbols) = token_symbols(&t.token) else {
        return Err(AddResult::Precheck(TokenError::Format));
    };
    let Ok(groups) = token_groups(&t.token) else {
        return Err(AddResult::Precheck(TokenError::Format));
    };
    let Ok(weight) = token_weight(&t.token) else {
        return Err(AddResult::Precheck(TokenError::Format));
    };
    let Ok(mandate_from) = token_mandate_from(&t.token) else {
        return Err(AddResult::Precheck(TokenError::Format));
    };
    let token = StoredToken {
        token_ref: r,
        root,
        biscuit,
        revocation_ids: ids,
        uses_arg: symbols.iter().any(|s| s == "arg"),
        weight,
        groups,
        end: crate::token_end::token_end_of(&t.token),
        root_end: crate::token_end::authority_end(&t.token),
        mandate_from,
    };
    Ok((token, found.fresh))
}

fn clear_peer_cache(az: &mut Authorizer, peer: &[u8]) {
    az.cache.retain(|(p, _), _| p != peer);
    az.group_cache.remove(peer);
}

fn clear_caches(az: &mut Authorizer) {
    az.version += 1;
    az.cache.clear();
    az.group_cache.clear();
}

/// Removes all tokens of a peer (connection closed).
pub fn remove_peer(az: &mut Authorizer, peer: &[u8]) {
    az.peers.remove(peer);
    clear_peer_cache(az, peer);
}

/// At most this many tokens per peer (9.2).
pub fn tokens_per_peer(az: &Authorizer) -> usize {
    az.limits.tokens_per_peer
}

/// A token the peer has presented, by its ref, if it holds on this node at `now` (seconds, EL24): its
/// root and the groups it gives here. Without the caches: a decision may be a minute old.
pub fn token_here(
    az: &Authorizer,
    peer: &[u8],
    r: &[u8],
    now: i64,
) -> Option<(Vec<u8>, Vec<String>)> {
    let t = az.peers.get(peer)?.iter().find(|t| t.token_ref == r)?;
    let code = holder_code(az, peer, now);
    let good = counted(az, peer, |q| {
        let mut good = rules_for(az, t, now);
        good.retain(|r| run(az, t, &with_mandate(&code, r), 0, q) == Outcome::Allow);
        good
    });
    if good.is_empty() {
        return None;
    }
    let mut groups: Vec<String> = Vec::new();
    for g in good.iter().flat_map(|root| scoped_groups(t, root)) {
        if !groups.contains(&g) {
            groups.push(g);
        }
    }
    Some((t.root.clone(), groups))
}

/// Number of tokens a peer has presented.
pub fn peer_token_count(az: &Authorizer, peer: &[u8]) -> usize {
    az.peers.get(peer).map_or(0, Vec::len)
}

/// Does a token of the peer admit it (8.10, PLANUNG RE2)? One that has ended does not, nor one of a partner
/// without a mandate that counts (8.13), nor one that holds for longer than its root may give (8.12).
/// `now` in seconds since 1970.
pub fn token_admits(az: &Authorizer, peer: &[u8], now: i64) -> bool {
    let mut tokens = az.peers.get(peer).into_iter().flatten();
    tokens.any(|t| t.end.is_none_or(|e| e > now) && !rules_for(az, t, now).is_empty())
}

/// Until when an answer from these tokens may be kept: not beyond the next one that ends, or the next
/// mandate (8.5, PLANUNG RE3, DK22).
fn cache_until(az: &Authorizer, list: &[StoredToken], now: i64) -> i64 {
    let mandates = az.mandates.iter().filter(|_| !list.is_empty());
    let ends = list.iter().filter_map(|t| t.end);
    ends.chain(mandates.map(|h| h.mandate.until as i64))
        .filter(|e| *e > now)
        .fold(now + DECISION_CACHE_SECS, i64::min)
}

/// A call as the authorizer sees it (8.3); `now` in seconds since 1970 (UTC).
pub struct CallFacts<'a> {
    pub peer: &'a [u8],
    pub method: &'a str,
    pub kind: i64,
    pub args: &'a [Value],
    pub now: i64,
}

/// Decision: allowed, and whether it came from the cache.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Decision {
    pub allow: bool,
    pub cached: bool,
    /// Not allowed only because a check ended for lack of time: `429` `busy` instead of `403`
    /// (8.5, PLANUNG HL1).
    pub busy: bool,
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Datalog literal for an argument, or `None` if it does not become an `arg` fact (8.3).
pub fn arg_literal(v: &Value) -> Option<String> {
    match v {
        Value::Bool(b) => Some(b.to_string()),
        Value::Int(i) if *i > i128::from(i64::MIN) && *i <= i128::from(i64::MAX) => {
            Some(i.to_string())
        }
        // Empty bytes are left out: not every Datalog parser reads `hex:` without digits (PLANUNG TK2).
        Value::Bytes(b) if !b.is_empty() => Some(format!("hex:{}", hex(b))),
        Value::Text(s)
            if s.len() <= MAX_ARG_STRING
                && !s
                    .chars()
                    .any(|c| c == '"' || c == '\\' || c < '\u{20}' || c == '\u{7f}') =>
        {
            Some(format!("\"{s}\""))
        }
        _ => None,
    }
}

/// Time as RFC 3339 in seconds (`2027-01-01T00:00:00Z`).
pub fn datalog_time(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Days since 1970 → date (H. Hinnant, civil_from_days).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// Facts of the call as Datalog text (8.3), or `None` if the method name is not allowed.
pub fn call_facts(az: &Authorizer, c: &CallFacts) -> Option<String> {
    if c.method.is_empty() || !is_right_name(c.method) {
        return None;
    }
    let mut lines = vec![
        format!("peer(hex:{});", hex(c.peer)),
        format!("node(hex:{});", hex(&az.node)),
        format!("method(\"{}\");", c.method),
        format!("kind({});", c.kind),
        format!("time({});", datalog_time(c.now)),
    ];
    for (i, v) in c.args.iter().take(MAX_ARG_FACTS).enumerate() {
        if let Some(lit) = arg_literal(v) {
            lines.push(format!("arg({i}, {lit});"));
        }
    }
    Some(lines.join("\n"))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Allow,
    Deny,
    /// Too many facts or iterations. Like `Busy` never cached, because which limit hits first
    /// depends on library and load.
    Limit,
    /// It took too long, which says nothing about the right (8.5, PLANUNG HL1).
    Busy,
}

/// Steps (facts looked at) per ms of the time limit. The library reads the clock only between
/// rules and checks, so a single join over many facts would run for minutes: the steps end it
/// (9.2, PLANUNG HL10). They are meant to be a little more than a computer manages in the time.
pub const STEPS_PER_MS: u64 = 10_000;
/// This many checks of a peer per window may end because of time; then none starts until the
/// window ends (9.2, PLANUNG HL2).
pub const BUSY_CHECKS: u32 = 8;
pub const BUSY_WINDOW: Duration = Duration::from_secs(1);
/// These checks may take this part of the time (one quarter), however slow the computer is
/// (PLANUNG HL20).
pub const BUSY_SHARE: u32 = 4;
/// A decision that takes at least this part of the time limit (a fifth) counts for that quarter
/// too, even if no check of it reached the limit: 8 tokens just below it cost almost 40 ms
/// (PLANUNG TK4).
pub const COSTLY_SHARE: u32 = 5;

/// Checks of a peer that ended because of time or cost much: the start of the first, how many ended,
/// how long all took.
#[derive(Clone, Copy)]
struct BusyChecks {
    from: Instant,
    n: u32,
    took: Duration,
}

/// Until when the counter counts: a window long enough that its checks took at most the share.
fn busy_until(w: &BusyChecks) -> Instant {
    w.from + BUSY_WINDOW.max(w.took * BUSY_SHARE)
}

/// Too many checks, or they took too long together.
fn is_spent(w: &BusyChecks) -> bool {
    w.n >= BUSY_CHECKS || w.took * BUSY_SHARE >= BUSY_WINDOW
}

/// No further check starts, as long as the window lasts.
fn busy_limited(w: &BusyChecks, now: Instant) -> bool {
    now < busy_until(w) && is_spent(w)
}

/// One question about the tokens of a peer, see `counted`.
struct Question {
    /// The peer had too many such checks: none starts. Asked once before the first token, so a slow
    /// one never hides a good one.
    full: bool,
    /// How many checks ended because of time.
    slow: u32,
}

/// Evaluates a token inside `counted`. Ended because of time: once more, for the computer may have
/// been busy (9.2: wall-clock time); ended because of its steps: not, the token is to blame.
/// `extra`: local facts besides access.datalog.
fn run(az: &Authorizer, t: &StoredToken, code: &str, extra: u64, q: &mut Question) -> Outcome {
    if q.full {
        return Outcome::Busy;
    }
    let o = run_once(az, t, code, extra).or_else(|| run_once(az, t, code, extra));
    if let Some(o) = o.filter(|o| *o != Outcome::Busy) {
        return o;
    }
    q.slow += 1;
    Outcome::Busy
}

/// Runs `f`, one question about the tokens of `peer`, and counts what it cost: always if a check in
/// it ended because of time, otherwise from `COSTLY_SHARE` of the time limit on (9.2).
fn counted<T>(az: &Authorizer, peer: &[u8], f: impl FnOnce(&mut Question) -> T) -> T {
    counted_too(az, peer, is_full(az, peer), None, f)
}

/// Like `counted`, with `full` as asked before; adds what it cost to `own` as well, if there is one.
fn counted_too<T>(
    az: &Authorizer,
    peer: &[u8],
    full: bool,
    own: Option<&mut BusyChecks>,
    f: impl FnOnce(&mut Question) -> T,
) -> T {
    let mut q = Question { full, slow: 0 };
    let now = Instant::now();
    let r = f(&mut q);
    let took = now.elapsed();
    if q.slow == 0 && took * COSTLY_SHARE < Duration::from_millis(az.limits.time_ms) {
        return r;
    }
    if let Some(own) = own {
        own.n += q.slow;
        own.took += took;
    }
    let mut busy = az.busy.lock().unwrap();
    let before = busy.get(peer).filter(|w| now < busy_until(w)).copied();
    let w = before.unwrap_or(BusyChecks {
        from: now,
        n: 0,
        took: Duration::ZERO,
    });
    busy.insert(
        peer.to_vec(),
        BusyChecks {
            n: w.n + q.slow,
            took: w.took + took,
            ..w
        },
    );
    r
}

fn is_full(az: &Authorizer, peer: &[u8]) -> bool {
    let busy = az.busy.lock().unwrap();
    busy.get(peer)
        .is_some_and(|w| busy_limited(w, Instant::now()))
}

/// Removes the counters of `BUSY_CHECKS` that limit nothing any more (13.3).
pub fn sweep_busy_checks(az: &Authorizer, now: Instant) {
    let mut busy = az.busy.lock().unwrap();
    busy.retain(|_, w| now < busy_until(w));
}

/// Maximum facts of a call: peer, node, method, kind, time, mandate and the `arg` facts.
const CALL_FACTS: u64 = 6 + MAX_ARG_FACTS as u64;

/// `None`: time limit reached; `Busy`: too many steps.
fn run_once(az: &Authorizer, t: &StoredToken, code: &str, extra: u64) -> Option<Outcome> {
    let limits = BLimits {
        // max_facts counts all facts of the world; but the limit applies to those from the token (9.2).
        max_facts: az.limits.facts + az.local_facts + extra + CALL_FACTS,
        max_iterations: az.limits.iterations,
        max_time: Duration::from_millis(az.limits.time_ms),
        max_steps: (az.limits.time_ms.saturating_mul(STEPS_PER_MS) / t.weight).max(1),
    };
    match AuthorizerBuilder::new()
        .set_limits(limits)
        .code(code)
        .and_then(|b| b.build(&t.biscuit))
        .and_then(|mut a| a.authorize())
    {
        Ok(_) => Some(Outcome::Allow),
        Err(biscuit_auth::error::Token::RunLimit(RunLimit::Timeout)) => None,
        Err(biscuit_auth::error::Token::RunLimit(RunLimit::TooManySteps)) => Some(Outcome::Busy),
        Err(biscuit_auth::error::Token::RunLimit(_)) => Some(Outcome::Limit),
        Err(_) => Some(Outcome::Deny),
    }
}

/// What one token says about a call, inside `counted`.
fn evaluate(az: &Authorizer, t: &StoredToken, c: &CallFacts, q: &mut Question) -> Outcome {
    any_rule(az, t, c.now, |root| evaluate_as(az, root, t, c, q))
}

/// What a token says about a call, by the scope of `root`: that of its root, or that of a mandate.
fn evaluate_as(
    az: &Authorizer,
    root: &AzRoot,
    t: &StoredToken,
    c: &CallFacts,
    q: &mut Question,
) -> Outcome {
    let takeover = is_takeover_method(c.method);
    if takeover && !az.admin_remote {
        return Outcome::Deny;
    }
    let Some(facts) = call_facts(az, c) else {
        return Outcome::Deny;
    };
    // PLANUNG ZB1, TK1: a restricted root grants direct rights only within its prefixes and group
    // rights only outside admin.* and as access.datalog says; never the takeover methods.
    let scoped;
    let policies = match &root.scope {
        Some(s) => {
            let (direct, groups) = scope_rules(s, c.method, &az.rights);
            if !direct && groups.is_empty() {
                return Outcome::Deny;
            }
            scoped = scope_policies(direct, &groups);
            &scoped
        }
        None if takeover => STRICT_POLICIES,
        None => POLICIES,
    };
    let facts = with_mandate(&facts, root);
    run(az, t, &format!("{facts}\n{}\n{policies}", az.local), 0, q)
}

/// Decides a call (8.5). Without a token nothing is allowed.
pub fn authorize(az: &mut Authorizer, c: &CallFacts) -> Decision {
    let key = (c.peer.to_vec(), c.method.to_string());
    if let Some(&(allow, until)) = az.cache.get(&key)
        && c.now < until
    {
        return Decision {
            allow,
            cached: true,
            busy: false,
        };
    }
    let list = az.peers.get(c.peer).map(Vec::as_slice).unwrap_or(&[]);
    let (mut allow, mut limited, mut busy) = (false, false, false);
    counted(az, c.peer, |q| {
        for t in list {
            match evaluate(az, t, c, q) {
                Outcome::Allow => {
                    allow = true;
                    break;
                }
                Outcome::Limit => limited = true,
                Outcome::Busy => (limited, busy) = (true, true),
                Outcome::Deny => {}
            }
        }
    });
    // Do not cache: tokens with `arg` (8.5) and denials due to a run limit.
    let until = cache_until(az, list, c.now);
    if !list.iter().any(|t| t.uses_arg) && (allow || !limited) {
        if az.cache.len() >= MAX_DECISION_CACHE {
            az.cache.clear();
        }
        az.cache.insert(key, (allow, until));
    }
    Decision {
        allow,
        cached: false,
        busy: busy && !allow,
    }
}

/// Datalog that asks whether a token belongs to `peer` and its checks hold, whatever the method.
fn holder_code(az: &Authorizer, peer: &[u8], now: i64) -> String {
    format!(
        "peer(hex:{});\nnode(hex:{});\ntime({});\n{GROUP_POLICY}",
        hex(peer),
        hex(&az.node),
        datalog_time(now)
    )
}

/// Groups a peer proves, and whether they came from the cache (PLANUNG GZ3–GZ5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerGroups {
    pub groups: Vec<String>,
    pub cached: bool,
}

/// Groups a peer proves with its tokens (PLANUNG GZ3–GZ6): only `group` facts of the authority
/// block, only from tokens that belong to the peer and whose checks hold with `peer`, `node` and
/// `time` (seconds). `roots` narrows down to tokens of these roots (`trustGroupsFrom`); `None` =
/// all trusted roots. Cached for 60 s per peer; a token that reaches a run limit gives no
/// groups, and then nothing is cached.
pub fn peer_groups(
    az: &mut Authorizer,
    peer: &[u8],
    now: i64,
    roots: Option<&[Vec<u8>]>,
) -> PeerGroups {
    let (entries, cached) = match az.group_cache.get(peer) {
        Some((entries, until)) if now < *until => (entries.clone(), true),
        _ => {
            let code = holder_code(az, peer, now);
            let mut entries = Vec::new();
            let mut limited = false;
            counted(az, peer, |q| {
                let list = az.peers.get(peer).into_iter().flatten();
                for (t, root) in
                    list.flat_map(|t| rules_for(az, t, now).into_iter().map(move |r| (t, r)))
                {
                    let groups = scoped_groups(t, root);
                    if groups.is_empty() {
                        continue;
                    }
                    match run(az, t, &with_mandate(&code, root), 0, q) {
                        Outcome::Allow => entries.push((t.root.clone(), groups)),
                        Outcome::Limit | Outcome::Busy => limited = true,
                        Outcome::Deny => {}
                    }
                }
            });
            let until = cache_until(az, az.peers.get(peer).map_or(&[], Vec::as_slice), now);
            if !limited {
                if az.group_cache.len() >= MAX_DECISION_CACHE {
                    az.group_cache.clear();
                }
                az.group_cache
                    .insert(peer.to_vec(), (entries.clone(), until));
            }
            (entries, false)
        }
    };
    let mut out = std::collections::BTreeSet::new();
    for (root, groups) in &entries {
        if roots.is_none_or(|r| r.contains(root)) {
            out.extend(groups.iter().cloned());
        }
    }
    PeerGroups {
        groups: out.into_iter().collect(),
        cached,
    }
}

/// Groups of the own tokens (`held/`) for `admin.status` (PLANUNG 4e.6): each token must be valid
/// for `peer` against the roots of this authorizer and pass the group policy with `node` = own
/// node. Only a hint for the operator: whether a caller accepts them depends on its roots.
pub fn held_groups(az: &Authorizer, peer: &[u8], bundles: &[TokenBundle], now: i64) -> Vec<String> {
    let code = holder_code(az, peer, now);
    let mut out = std::collections::BTreeSet::new();
    for b in bundles {
        let Ok((t, _)) = verify_token(az, peer, b, None, now) else {
            continue;
        };
        for root in rules_for(az, &t, now) {
            let groups = scoped_groups(&t, root);
            let holds = |q: &mut Question| run(az, &t, &with_mandate(&code, root), 0, q);
            if !groups.is_empty() && counted(az, peer, holds) == Outcome::Allow {
                out.extend(groups);
            }
        }
    }
    out.into_iter().collect()
}

/// Clears the groups cached per peer (`trustGroupsFrom` changed, PLANUNG GZ6).
pub fn clear_group_cache(az: &mut Authorizer) {
    az.group_cache.clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Slow checks are limited by their time, however few they are (HL20).
    #[test]
    fn busy_checks_are_limited_by_time() {
        let from = Instant::now();
        let ms = Duration::from_millis;
        let at = |n, took, after| {
            busy_limited(
                &BusyChecks {
                    from,
                    n,
                    took: ms(took),
                },
                from + ms(after),
            )
        };
        assert!(!at(BUSY_CHECKS - 1, 249, 500));
        assert!(at(BUSY_CHECKS, 40, 999));
        assert!(!at(BUSY_CHECKS, 40, 1000));
        // one check of 400 ms: the next one after 1600 ms, so a quarter of the time
        assert!(at(1, 400, 1599));
        assert!(!at(1, 400, 1600));
    }
}
