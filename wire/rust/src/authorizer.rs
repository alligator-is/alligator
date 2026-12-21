//! Authorizer (SPEC 8.3–8.5, 8.11, 9.2; PLANUNG 3.3): prüft Tokens beim Vorlegen und jeden
//! Aufruf gegen die Policies aus 8.5. Gleiches Verhalten wie js/src/authorizer.ts und
//! go/authorizer.go (vectors/authorizer.json).
//! Im Profil `pq` braucht jedes Token ein gültiges Siegel (ML-DSA-65, 8.11).

use crate::biscuit::{TokenError, TokenLimits, token_holders, token_precheck, token_symbols};
use crate::cbor::Value;
use crate::config::{AccessFact, access_code, is_name};
use crate::identity::Profile;
use crate::roots::{parse_root_id, root_id_from_seed, root_id_profile, verify_seal};
use biscuit_auth::{Algorithm, AuthorizerBuilder, AuthorizerLimits as BLimits, Biscuit, PublicKey};
use blake2::{Blake2s256, Digest};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

/// Policies aus SPEC 8.5 (normativ).
pub const POLICIES: &str = "allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;";

/// Übernahme-Schutz (11.1): Für `admin.roots.*` und `admin.config.set` genügt über das Netz
/// nur ein Token, das die Methode mit `right("…")` einzeln nennt.
pub const STRICT_POLICIES: &str = "allow if peer($p), holder($p), method($m), right($m);
deny if true;";

/// Methoden unter dem Übernahme-Schutz (11.1).
pub fn is_takeover_method(method: &str) -> bool {
    method.starts_with("admin.roots.") || method == "admin.config.set"
}

/// So lange gilt eine Entscheidung (Sekunden, SPEC 8.5).
pub const DECISION_CACHE_SECS: i64 = 60;
/// Darüber wird der Cache geleert.
pub const MAX_DECISION_CACHE: usize = 10_000;
/// Höchstens so viele Argumente werden zu `arg`-Facts.
pub const MAX_ARG_FACTS: usize = 16;
/// Längster String, der als `arg`-Fact übernommen wird (Byte UTF-8).
pub const MAX_ARG_STRING: usize = 1024;

/// Grenzen der Auswertung und für Tokens (SPEC 9.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AuthorizerLimits {
    pub facts: u64,
    pub iterations: u64,
    pub time_ms: u64,
    pub token_size: usize,
    pub token_blocks: usize,
    pub tokens_per_peer: usize,
}

pub const DEFAULT_AUTHORIZER_LIMITS: AuthorizerLimits = AuthorizerLimits {
    facts: 1000,
    iterations: 100,
    time_ms: 5,
    token_size: 4096,
    token_blocks: 8,
    tokens_per_peer: 8,
};

/// Ein vorgelegtes Token mit Siegel und ML-DSA-Schlüssel des Roots (Profil `pq`, 8.11).
#[derive(Debug, Clone, Default)]
pub struct TokenBundle {
    pub token: Vec<u8>,
    pub seal: Option<Vec<u8>>,
    pub root_pq_key: Option<Vec<u8>>,
}

struct AzRoot {
    id: Vec<u8>,
    key: PublicKey,
    /// ML-DSA-65-Schlüssel (Profil `pq`), aus dem ersten gültigen Token gemerkt (8.11).
    pq_key: Option<Vec<u8>>,
}

struct StoredToken {
    token_ref: Vec<u8>,
    root: Vec<u8>,
    biscuit: Biscuit,
    revocation_ids: Vec<Vec<u8>>,
    uses_arg: bool,
}

/// Roots, lokale Facts, Tokens pro Peer, Widerrufe und Cache. Nicht threadsicher: der
/// Aufrufer legt ihn bei Bedarf in einen Mutex.
pub struct Authorizer {
    profile: Profile,
    node: Vec<u8>,
    roots: Vec<AzRoot>,
    local: String,
    /// `adminRemote` aus node.json: Methoden unter dem Übernahme-Schutz über das Netz (11.1).
    admin_remote: bool,
    /// Root-IDs, die `add_own_root` schon aufgenommen hat.
    own_roots: Vec<Vec<u8>>,
    /// Zählen nicht gegen `limits.facts` (9.2).
    local_facts: u64,
    limits: AuthorizerLimits,
    revoked: HashSet<Vec<u8>>,
    peers: HashMap<Vec<u8>, Vec<StoredToken>>,
    cache: HashMap<(Vec<u8>, String), (bool, i64)>,
}

/// Fehler beim Anlegen: eine Root-ID ist ungültig.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorizerError(pub String);

impl std::fmt::Display for AuthorizerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for AuthorizerError {}

/// Legt einen Authorizer an. `roots` sind die vertrauenswürdigen Roots (binär); der eigene
/// Root gehört dazu (8.1).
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
        az_roots.push(az_root(id).ok_or_else(|| AuthorizerError("ungültige Root-ID".into()))?);
    }
    Ok(Authorizer {
        profile,
        node: node.to_vec(),
        roots: az_roots,
        local: access_code(access),
        admin_remote: false,
        own_roots: Vec::new(),
        local_facts: access.len() as u64,
        limits,
        revoked: revoked.iter().cloned().collect(),
        peers: HashMap::new(),
        cache: HashMap::new(),
    })
}

fn az_root(id: &[u8]) -> Option<AzRoot> {
    let id = parse_root_id(id)?;
    let off = if root_id_profile(&id) == "pq" { 4 } else { 2 };
    let key = PublicKey::from_bytes(&id[off..off + 32], Algorithm::Ed25519).ok()?;
    Some(AzRoot {
        id,
        key,
        pq_key: None,
    })
}

/// Setzt `adminRemote` aus node.json (11.1).
pub fn set_admin_remote(az: &mut Authorizer, on: bool) {
    az.admin_remote = on;
    az.cache.clear();
}

/// Nimmt einen Root auf (`admin.roots.add`); `false`, wenn die ID ungültig ist oder nicht
/// zum Profil passt.
pub fn add_root(az: &mut Authorizer, id: &[u8]) -> bool {
    let Some(r) = az_root(id) else {
        return false;
    };
    if az.profile == Profile::Pq && root_id_profile(id) != "pq" {
        return false;
    }
    if !az.roots.iter().any(|x| x.id == id) {
        az.roots.push(r);
        az.cache.clear();
    }
    true
}

/// Entfernt einen Root samt den Tokens, die er signiert hat (`admin.roots.remove`).
pub fn remove_root(az: &mut Authorizer, id: &[u8]) {
    az.roots.retain(|r| r.id != id);
    for list in az.peers.values_mut() {
        list.retain(|t| t.root != id);
    }
    az.peers.retain(|_, list| !list.is_empty());
    az.cache.clear();
}

/// Ersetzt die lokalen Gruppenrechte (`admin.groups.*`).
pub fn set_access(az: &mut Authorizer, facts: &[AccessFact]) {
    az.local = access_code(facts);
    az.local_facts = facts.len() as u64;
    az.cache.clear();
}

/// Nimmt den eigenen Schlüssel als Root auf (8.1, PLANUNG K8) und gibt die Root-ID zurück;
/// im Profil `pq` hybrid, mit ML-DSA-65 aus dem Seed.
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

/// ML-DSA-65-Schlüssel eines Roots, falls bekannt (eigener Root, gesetzt oder aus dem ersten
/// gültigen Token, 8.11).
pub fn root_pq_key(az: &Authorizer, id: &[u8]) -> Option<Vec<u8>> {
    az.roots.iter().find(|r| r.id == id)?.pq_key.clone()
}

/// Setzt den ML-DSA-65-Schlüssel eines Roots (gelesen aus `roots/<root-id>.pq`); `false`,
/// wenn der Root fehlt oder der Schlüssel nicht zum Hash in der Root-ID passt.
pub fn set_root_pq_key(az: &mut Authorizer, id: &[u8], key: &[u8]) -> bool {
    if !crate::roots::root_pq_key_matches(id, key) {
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

/// Ergebnis von `add_token`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddResult {
    Ok,
    Duplicate,
    Precheck(TokenError),
    Root,
    Seal,
    Revoked,
    Holder,
    Limit,
}

impl AddResult {
    /// Kurzform wie in vectors/authorizer.json.
    pub fn code(&self) -> &'static str {
        match self {
            AddResult::Ok => "ok",
            AddResult::Duplicate => "duplicate",
            AddResult::Precheck(TokenError::Size) => "precheck:size",
            AddResult::Precheck(TokenError::Blocks) => "precheck:blocks",
            AddResult::Precheck(TokenError::Version) => "precheck:version",
            AddResult::Precheck(TokenError::Format) => "precheck:format",
            AddResult::Root => "root",
            AddResult::Seal => "seal",
            AddResult::Revoked => "revoked",
            AddResult::Holder => "holder",
            AddResult::Limit => "limit",
        }
    }
}

/// Prüft ein vorgelegtes Token und legt es für den Peer ab (8.2, 8.7, 8.8, 8.11).
pub fn add_token(az: &mut Authorizer, peer: &[u8], t: &TokenBundle) -> AddResult {
    match verify_token(az, peer, t, true) {
        Ok(stored) => {
            if let Some(k) = &t.root_pq_key
                && let Some(r) = az.roots.iter_mut().find(|r| r.id == stored.root)
                && r.pq_key.is_none()
            {
                r.pq_key = Some(k.clone()); // geprüft in verify_token (8.11)
            }
            az.peers.entry(peer.to_vec()).or_default().push(stored);
            clear_peer_cache(az, peer);
            AddResult::Ok
        }
        Err(r) => r,
    }
}

/// Prüft ein Token wie `add_token`, ohne es abzulegen (`admin.tokens.put` mit der eigenen
/// Peer-ID).
pub fn check_token(az: &Authorizer, peer: &[u8], t: &TokenBundle) -> AddResult {
    match verify_token(az, peer, t, false) {
        Ok(_) => AddResult::Ok,
        Err(r) => r,
    }
}

fn verify_token(
    az: &Authorizer,
    peer: &[u8],
    t: &TokenBundle,
    slot: bool,
) -> Result<StoredToken, AddResult> {
    let limits = TokenLimits {
        max_size: az.limits.token_size,
        max_blocks: az.limits.token_blocks,
    };
    if let Err(e) = token_precheck(&t.token, limits) {
        return Err(AddResult::Precheck(e));
    }
    let r = token_ref(&t.token);
    let list = az.peers.get(peer).map(Vec::as_slice).unwrap_or(&[]);
    if slot && list.iter().any(|x| x.token_ref == r) {
        return Err(AddResult::Duplicate);
    }
    if slot && list.len() >= az.limits.tokens_per_peer {
        return Err(AddResult::Limit);
    }
    let Some((az_root, biscuit)) = az
        .roots
        .iter()
        .find_map(|root| Biscuit::from(&t.token, root.key).ok().map(|b| (root, b)))
    else {
        return Err(AddResult::Root);
    };
    let root = az_root.id.clone();
    let ids = biscuit.revocation_identifiers();
    if ids.iter().any(|id| az.revoked.contains(id)) {
        return Err(AddResult::Revoked);
    }
    if az.profile == Profile::Pq {
        let (Some(seal), Some(id0)) = (&t.seal, ids.first()) else {
            return Err(AddResult::Seal);
        };
        let Some(key) = t.root_pq_key.as_ref().or(az_root.pq_key.as_ref()) else {
            return Err(AddResult::Seal);
        };
        if root_id_profile(&root) != "pq" || !verify_seal(&root, key, id0, seal) {
            return Err(AddResult::Seal);
        }
    }
    // Nur Tokens dieses Peers belegen einen Platz und lassen ihn zu (8.10).
    match token_holders(&t.token) {
        Ok(h) if h.iter().any(|h| h == peer) => {}
        Ok(_) => return Err(AddResult::Holder),
        Err(_) => return Err(AddResult::Precheck(TokenError::Format)),
    }
    let Ok(symbols) = token_symbols(&t.token) else {
        return Err(AddResult::Precheck(TokenError::Format));
    };
    Ok(StoredToken {
        token_ref: r,
        root,
        biscuit,
        revocation_ids: ids,
        uses_arg: symbols.iter().any(|s| s == "arg"),
    })
}

fn clear_peer_cache(az: &mut Authorizer, peer: &[u8]) {
    az.cache.retain(|(p, _), _| p != peer);
}

/// Entfernt alle Tokens eines Peers (Verbindung zu).
pub fn remove_peer(az: &mut Authorizer, peer: &[u8]) {
    az.peers.remove(peer);
    clear_peer_cache(az, peer);
}

/// Nimmt Widerrufe auf: betroffene Tokens fallen weg, der Cache wird geleert (8.5, 8.8).
/// Vergisst widerrufene IDs, deren Eintrag nach `bis` gelöscht wurde (8.8): das Token ist
/// dann ohnehin abgelaufen, und die Liste wächst nicht für immer.
pub fn forget_revoked(az: &mut Authorizer, ids: &[Vec<u8>]) {
    for id in ids {
        az.revoked.remove(id);
    }
    if !ids.is_empty() {
        az.cache.clear();
    }
}

pub fn revoke(az: &mut Authorizer, ids: &[Vec<u8>]) {
    az.revoked.extend(ids.iter().cloned());
    let revoked = &az.revoked;
    for list in az.peers.values_mut() {
        list.retain(|t| !t.revocation_ids.iter().any(|id| revoked.contains(id)));
    }
    az.peers.retain(|_, list| !list.is_empty());
    az.cache.clear();
}

/// Höchstens so viele Tokens pro Peer (9.2).
pub fn tokens_per_peer(az: &Authorizer) -> usize {
    az.limits.tokens_per_peer
}

/// Zahl der Tokens, die ein Peer vorgelegt hat.
pub fn peer_token_count(az: &Authorizer, peer: &[u8]) -> usize {
    az.peers.get(peer).map_or(0, Vec::len)
}

/// Ein Aufruf aus Sicht des Authorizers (8.3); `now` in Sekunden seit 1970 (UTC).
pub struct CallFacts<'a> {
    pub peer: &'a [u8],
    pub method: &'a str,
    pub kind: i64,
    pub args: &'a [Value],
    pub now: i64,
}

/// Entscheidung: erlaubt, und ob sie aus dem Cache kam.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Decision {
    pub allow: bool,
    pub cached: bool,
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Datalog-Literal für ein Argument oder `None`, wenn es kein `arg`-Fact wird (8.3).
pub fn arg_literal(v: &Value) -> Option<String> {
    match v {
        Value::Bool(b) => Some(b.to_string()),
        Value::Int(i) if *i > i128::from(i64::MIN) && *i <= i128::from(i64::MAX) => {
            Some(i.to_string())
        }
        Value::Bytes(b) => Some(format!("hex:{}", hex(b))),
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

/// Zeit als RFC 3339 in Sekunden (`2027-01-01T00:00:00Z`).
pub fn datalog_time(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Tage seit 1970 → Datum (H. Hinnant, civil_from_days).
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

/// Facts des Aufrufs als Datalog-Text (8.3) oder `None`, wenn der Methodenname nicht erlaubt ist.
pub fn call_facts(az: &Authorizer, c: &CallFacts) -> Option<String> {
    if c.method.is_empty() || !is_name(c.method) {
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
    /// Eine Laufgrenze erreicht; wird nie gespeichert, denn ob Facts, Iterationen oder Zeit
    /// zuerst greifen, hängt von Bibliothek und Last ab.
    Limit,
}

/// Endet die Auswertung wegen der Zeit, wird sie einmal wiederholt (9.2: Wanduhr-Zeit unter
/// Last).
fn run(az: &Authorizer, t: &StoredToken, code: &str) -> Outcome {
    match run_once(az, t, code) {
        Some(o) => o,
        None => run_once(az, t, code).unwrap_or(Outcome::Limit),
    }
}

/// `None`: Zeitgrenze erreicht.
fn run_once(az: &Authorizer, t: &StoredToken, code: &str) -> Option<Outcome> {
    let limits = BLimits {
        // max_facts zählt alle Facts der Welt; die Grenze gilt aber für die aus dem Token (9.2).
        max_facts: az.limits.facts + az.local_facts + 5 + MAX_ARG_FACTS as u64,
        max_iterations: az.limits.iterations,
        max_time: Duration::from_millis(az.limits.time_ms),
        // Unbegrenzt: biscuit-go kennt die Grenze nicht, und schon 300 Facts im Token oder 2000
        // in access.datalog überschreiten den Standardwert 1000 (9.2).
        max_steps: u64::MAX,
    };
    match AuthorizerBuilder::new()
        .set_limits(limits)
        .code(code)
        .and_then(|b| b.build(&t.biscuit))
        .and_then(|mut a| a.authorize())
    {
        Ok(_) => Some(Outcome::Allow),
        Err(biscuit_auth::error::Token::RunLimit(biscuit_auth::error::RunLimit::Timeout)) => None,
        Err(biscuit_auth::error::Token::RunLimit(_)) => Some(Outcome::Limit),
        Err(_) => Some(Outcome::Deny),
    }
}

/// Entscheidet einen Aufruf (8.5). Ohne Token ist nichts erlaubt.
pub fn authorize(az: &mut Authorizer, c: &CallFacts) -> Decision {
    let key = (c.peer.to_vec(), c.method.to_string());
    if let Some(&(allow, until)) = az.cache.get(&key)
        && c.now < until
    {
        return Decision {
            allow,
            cached: true,
        };
    }
    let list = az.peers.get(c.peer).map(Vec::as_slice).unwrap_or(&[]);
    let (mut allow, mut limited) = (false, false);
    let takeover = is_takeover_method(c.method);
    let policies = if takeover { STRICT_POLICIES } else { POLICIES };
    if let Some(facts) = call_facts(az, c).filter(|_| !takeover || az.admin_remote) {
        let code = format!("{facts}\n{}\n{policies}", az.local);
        for t in list {
            match run(az, t, &code) {
                Outcome::Allow => {
                    allow = true;
                    break;
                }
                Outcome::Limit => limited = true,
                Outcome::Deny => {}
            }
        }
    }
    // Nicht speichern: Tokens mit `arg` (8.5) und Ablehnungen wegen einer Laufgrenze.
    if !list.iter().any(|t| t.uses_arg) && (allow || !limited) {
        if az.cache.len() >= MAX_DECISION_CACHE {
            az.cache.clear();
        }
        az.cache.insert(key, (allow, c.now + DECISION_CACHE_SECS));
    }
    Decision {
        allow,
        cached: false,
    }
}
