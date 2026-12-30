//! Access (SPEC 8.7, 8.10; PLANUNG 3.4): token store on disk, admission of peers
//! and the data the call layer (rpc.rs) needs for it. Same behaviour as
//! js/src/access.ts and go/access.go.
//!
//! - The store keeps presented tokens under their `token-ref` (`tokens/<ref>`, CBOR
//!   `[token-bytes, ? seal, ? root-pq-key, ? [mandates]]`), at most `max` entries; the least recently
//!   used ones are dropped. Without a directory, in memory only.
//! - Access belongs to the node and applies to all connections: authorizer, mode,
//!   store and the number of connections per peer (tokens apply per peer, 8.5).

use crate::authorizer::{
    Authorizer, BundleMandate, MAX_BUNDLE_MANDATES, TokenBundle, remove_peer, token_ref,
};
use crate::cbor::{Value, decode_value, encode_value};
use crate::mandate::MAX_MANDATE_SIZE;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Upper bound of the token cache (SPEC 9.2).
pub const DEFAULT_TOKEN_STORE_SIZE: usize = 10_000;
/// Time until admission in closed mode (SPEC 8.10, 9.2).
pub const DEFAULT_ADMISSION: Duration = Duration::from_secs(10);

/// Presented tokens under their `token-ref`, at most `max` entries; the least
/// recently used ones are dropped. On disk under `tokens/<ref>`, without a
/// directory in memory only. Created with [`create_token_store`].
pub struct TokenStore {
    dir: Option<PathBuf>,
    max: usize,
    tick: u64,
    /// Ref (hex) → last use and, without a directory, the bytes.
    entries: HashMap<String, (u64, Option<Vec<u8>>)>,
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// `[token-bytes, ? seal, ? root-pq-key, ? [mandates]]` as for `$token` (7.1, 8.11, 8.13); the list is no
/// `bstr`, so its place is clear.
pub fn bundle_value(b: &TokenBundle) -> Value {
    let mut v = vec![Value::Bytes(b.token.clone())];
    if let Some(s) = &b.seal {
        v.push(Value::Bytes(s.clone()));
        if let Some(k) = &b.root_pq_key {
            v.push(Value::Bytes(k.clone()));
        }
    }
    if !b.mandates.is_empty() {
        let one = |m: &BundleMandate| {
            let parts = [Some(&m.mandate), m.issuer_pq_key.as_ref()];
            Value::Array(
                parts
                    .into_iter()
                    .flatten()
                    .cloned()
                    .map(Value::Bytes)
                    .collect(),
            )
        };
        v.push(Value::Array(b.mandates.iter().map(one).collect()));
    }
    Value::Array(v)
}

/// Size of a seal and of an ML-DSA-65 key (8.11).
const SEAL_SIZE: usize = 3309;
const PQ_KEY_SIZE: usize = 1952;

/// Reads the reply of `$token`; `None` if it does not fit. Seal and keys have a fixed size, so nobody can hide a
/// large file behind a token (PLANUNG DK37).
pub fn bundle_from_value(v: &Value) -> Option<TokenBundle> {
    let Value::Array(a) = v else { return None };
    let (parts, mandates) = match a.as_slice() {
        [parts @ .., Value::Array(list)] if (1..=MAX_BUNDLE_MANDATES).contains(&list.len()) => {
            (parts, list.as_slice())
        }
        parts => (parts, &[][..]),
    };
    let one = |m: &Value| {
        let Value::Array(m) = m else { return None };
        let mut it = byte_strings(m, &[PQ_KEY_SIZE])?.into_iter();
        let fits = |m: &Vec<u8>| m.len() <= MAX_MANDATE_SIZE;
        Some(BundleMandate {
            mandate: it.next().filter(fits)?,
            issuer_pq_key: it.next(),
        })
    };
    let mut it = byte_strings(parts, &[SEAL_SIZE, PQ_KEY_SIZE])?.into_iter();
    Some(TokenBundle {
        token: it.next()?,
        seal: it.next(),
        root_pq_key: it.next(),
        mandates: mandates.iter().map(one).collect::<Option<_>>()?,
    })
}

/// A byte string and after it at most these, each with its size.
fn byte_strings(a: &[Value], sizes: &[usize]) -> Option<Vec<Vec<u8>>> {
    let one = |(i, v): (usize, &Value)| match v {
        Value::Bytes(b) if i == 0 || b.len() == sizes[i - 1] => Some(b.clone()),
        _ => None,
    };
    let fits = (1..=sizes.len() + 1).contains(&a.len());
    fits.then(|| a.iter().enumerate().map(one).collect())?
}

fn is_ref_file(name: &str) -> bool {
    name.len() == 32
        && name
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

/// Creates a store; with `dir`, existing files are read in by age.
pub fn create_token_store(dir: Option<PathBuf>, max: usize) -> std::io::Result<TokenStore> {
    let mut s = TokenStore {
        dir,
        max: max.max(1),
        tick: 0,
        entries: HashMap::new(),
    };
    if let Some(d) = &s.dir {
        std::fs::create_dir_all(d)?;
        let mut files = Vec::new();
        for e in std::fs::read_dir(d)?.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if let (true, Ok(m)) = (is_ref_file(&name), e.metadata()) {
                files.push((m.modified().ok(), name));
            }
        }
        files.sort();
        for (_, name) in files {
            s.tick += 1;
            s.entries.insert(name, (s.tick, None));
        }
        trim(&mut s);
    }
    Ok(s)
}

fn drop_entry(s: &mut TokenStore, key: &str) {
    s.entries.remove(key);
    if let Some(d) = &s.dir {
        let _ = std::fs::remove_file(d.join(key));
    }
}

fn trim(s: &mut TokenStore) {
    while s.entries.len() > s.max {
        let oldest = s
            .entries
            .iter()
            .min_by_key(|(_, (t, _))| *t)
            .map(|(k, _)| k.clone());
        match oldest {
            Some(k) => drop_entry(s, &k),
            None => break,
        }
    }
}

/// All readable tokens in the store with their ref, without changing the order of
/// use (access request, 13.4). Broken entries are skipped.
pub fn store_entries(s: &TokenStore) -> Vec<(Vec<u8>, TokenBundle)> {
    let mut keys: Vec<_> = s.entries.iter().collect();
    keys.sort_by_key(|(_, (t, _))| *t);
    let mut out = Vec::new();
    for (key, (_, mem)) in keys {
        let raw = match &s.dir {
            Some(d) => std::fs::read(d.join(key)).ok(),
            None => mem.clone(),
        };
        let r: Vec<u8> = (0..key.len() / 2)
            .filter_map(|i| u8::from_str_radix(&key[2 * i..2 * i + 2], 16).ok())
            .collect();
        if let Some(b) = raw
            .and_then(|raw| decode_value(&raw).ok())
            .and_then(|v| bundle_from_value(&v))
            .filter(|b| token_ref(&b.token) == r)
        {
            out.push((r, b));
        }
    }
    out
}

/// Removes a token from the store (erasure, 13.4); `false` if it was missing.
pub fn store_remove(s: &mut TokenStore, r: &[u8]) -> bool {
    let key = hex(r);
    if !s.entries.contains_key(&key) {
        return false;
    }
    drop_entry(s, &key);
    true
}

/// Token under `ref`; checks the hash (8.7). A broken entry is removed.
pub fn store_get(s: &mut TokenStore, r: &[u8]) -> Option<TokenBundle> {
    let key = hex(r);
    let raw = match (&s.dir, s.entries.get(&key)?) {
        (Some(d), _) => std::fs::read(d.join(&key)).ok(),
        (None, (_, raw)) => raw.clone(),
    };
    let b = raw
        .and_then(|raw| decode_value(&raw).ok())
        .and_then(|v| bundle_from_value(&v))
        .filter(|b| token_ref(&b.token) == r);
    match b {
        Some(b) => {
            s.tick += 1;
            let tick = s.tick;
            if let Some(e) = s.entries.get_mut(&key) {
                e.0 = tick;
            }
            Some(b)
        }
        None => {
            drop_entry(s, &key);
            None
        }
    }
}

/// Stores a verified token (atomically via a temporary file).
pub fn store_put(s: &mut TokenStore, b: &TokenBundle) -> std::io::Result<()> {
    let key = hex(&token_ref(&b.token));
    let raw = encode_value(&bundle_value(b)).map_err(|_| std::io::Error::other("cbor"))?;
    let mem = match &s.dir {
        Some(d) => {
            let tmp = d.join(format!("{key}.tmp"));
            std::fs::write(&tmp, &raw)?;
            std::fs::rename(&tmp, d.join(&key))?;
            None
        }
        None => Some(raw),
    };
    s.tick += 1;
    s.entries.insert(key, (s.tick, mem));
    trim(s);
    Ok(())
}

/// The access of a node; the same value (`Arc`) for all connections.
pub struct Access {
    pub authorizer: Mutex<Authorizer>,
    /// Open mode (8.10); otherwise closed (default).
    pub open: bool,
    pub store: Mutex<TokenStore>,
    /// Deadline until admission.
    pub admission: Duration,
    /// How often a node looks whether the right of a running stream has changed, and when it asks in
    /// any case (8.8).
    pub look: Duration,
    pub ask: Duration,
    pub(crate) conns: Mutex<HashMap<Vec<u8>, usize>>,
    /// `trustGroupsFrom` of node.json (PLANUNG GZ6): roots whose tokens may confirm groups of
    /// peers; `None` = all trusted roots, empty = none.
    trust_groups_from: Mutex<Option<Vec<Vec<u8>>>>,
    /// Peers admitted without a token: own devices and inviting nodes (PLANUNG IG9). They get
    /// no rights by this.
    pub known: Mutex<std::collections::HashSet<Vec<u8>>>,
    /// By peer the tokens of the invitations here whose groups were changed; they count as shown
    /// (PLANUNG GR1).
    pub(crate) changed: Mutex<HashMap<Vec<u8>, Vec<TokenBundle>>>,
}

/// Sets `trustGroupsFrom` (node.json, admin.config.set; PLANUNG GZ6); `None` = all roots.
/// Clears the groups cached per peer.
pub fn set_trust_groups_from(a: &Access, roots: Option<Vec<Vec<u8>>>) {
    *a.trust_groups_from.lock().unwrap() = roots;
    crate::authorizer::clear_group_cache(&mut a.authorizer.lock().unwrap());
}

/// `trustGroupsFrom` of the access (`None` = all roots).
pub fn trust_groups_from_of(a: &Access) -> Option<Vec<Vec<u8>>> {
    a.trust_groups_from.lock().unwrap().clone()
}

/// Access in closed mode with store and deadline; `open` switches on open mode.
pub fn create_access(
    authorizer: Authorizer,
    open: bool,
    store: TokenStore,
    admission: Duration,
) -> Arc<Access> {
    Arc::new(Access {
        authorizer: Mutex::new(authorizer),
        open,
        store: Mutex::new(store),
        admission,
        look: crate::rpc_rights::RIGHTS_LOOK,
        ask: crate::rpc_rights::RIGHTS_ASK,
        conns: Mutex::new(HashMap::new()),
        trust_groups_from: Mutex::new(None),
        known: Mutex::default(),
        changed: Mutex::default(),
    })
}

/// A connection of the peer is open.
pub(crate) fn access_opened(a: &Access, peer: &[u8]) {
    *a.conns.lock().unwrap().entry(peer.to_vec()).or_default() += 1;
}

/// A connection is closed; with the last one, the peer's tokens are dropped (8.5).
pub(crate) fn access_closed(a: &Access, peer: &[u8]) {
    let last = {
        let mut m = a.conns.lock().unwrap();
        let n = m.get(peer).copied().unwrap_or(1).saturating_sub(1);
        if n > 0 {
            m.insert(peer.to_vec(), n);
        } else {
            m.remove(peer);
        }
        n == 0
    };
    if last {
        remove_peer(&mut a.authorizer.lock().unwrap(), peer);
    }
}

/// `token-ref`s for the HELLO from own tokens.
pub fn token_refs_of(bundles: &[TokenBundle]) -> Vec<Vec<u8>> {
    bundles.iter().map(|b| token_ref(&b.token)).collect()
}
