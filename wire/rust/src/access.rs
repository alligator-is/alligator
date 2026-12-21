//! Zugang (SPEC 8.7, 8.10; PLANUNG 3.4): Token-Speicher auf der Platte, Zulassung von Peers
//! und die Daten, die die Aufrufschicht (rpc.rs) dafür braucht. Gleiches Verhalten wie
//! js/src/access.ts und go/access.go.
//!
//! - Der Speicher hält vorgelegte Tokens unter ihrer `token-ref` (`tokens/<ref>`, CBOR
//!   `[token-bytes, ? siegel, ? root-pq-key]`), höchstens `max` Einträge; die am längsten
//!   nicht benutzten fallen weg. Ohne Ordner nur im Speicher.
//! - Der Zugang gehört zum Knoten und gilt für alle Verbindungen: Authorizer, Modus,
//!   Speicher und die Zahl der Verbindungen pro Peer (Tokens gelten pro Peer, 8.5).

use crate::authorizer::{Authorizer, TokenBundle, remove_peer, token_ref};
use crate::cbor::{Value, decode_value, encode_value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Obergrenze des Token-Caches (SPEC 9.2).
pub const DEFAULT_TOKEN_STORE_SIZE: usize = 10_000;
/// Zeit bis zur Zulassung im geschlossenen Modus (SPEC 8.10, 9.2).
pub const DEFAULT_ADMISSION: Duration = Duration::from_secs(10);

pub struct TokenStore {
    dir: Option<PathBuf>,
    max: usize,
    tick: u64,
    /// Ref (hex) → letzte Benutzung und, ohne Ordner, die Bytes.
    entries: HashMap<String, (u64, Option<Vec<u8>>)>,
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// `[token-bytes, ? siegel, ? root-pq-key]` wie bei `$token` (7.1, 8.11).
pub fn bundle_value(b: &TokenBundle) -> Value {
    let mut v = vec![Value::Bytes(b.token.clone())];
    if let Some(s) = &b.seal {
        v.push(Value::Bytes(s.clone()));
        if let Some(k) = &b.root_pq_key {
            v.push(Value::Bytes(k.clone()));
        }
    }
    Value::Array(v)
}

/// Liest die Antwort von `$token`; `None`, wenn sie nicht passt.
pub fn bundle_from_value(v: &Value) -> Option<TokenBundle> {
    let Value::Array(a) = v else { return None };
    if a.is_empty() || a.len() > 3 {
        return None;
    }
    let mut bs = Vec::new();
    for x in a {
        let Value::Bytes(b) = x else { return None };
        bs.push(b.clone());
    }
    let mut it = bs.into_iter();
    Some(TokenBundle {
        token: it.next()?,
        seal: it.next(),
        root_pq_key: it.next(),
    })
}

fn is_ref_file(name: &str) -> bool {
    name.len() == 32
        && name
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

/// Legt einen Speicher an; mit `dir` werden vorhandene Dateien nach Alter eingelesen.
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

/// Alle lesbaren Tokens im Speicher mit ihrer Ref, ohne die Reihenfolge der Benutzung zu
/// ändern (Auskunft, 14.4). Kaputte Einträge werden übersprungen.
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

/// Entfernt ein Token aus dem Speicher (Löschung, 14.4); `false`, wenn es fehlte.
pub fn store_remove(s: &mut TokenStore, r: &[u8]) -> bool {
    let key = hex(r);
    if !s.entries.contains_key(&key) {
        return false;
    }
    drop_entry(s, &key);
    true
}

/// Token unter `ref`; prüft den Hash (8.7). Ein kaputter Eintrag wird entfernt.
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

/// Speichert ein geprüftes Token (atomar über eine temporäre Datei).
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

/// Der Zugang eines Knotens; derselbe Wert (`Arc`) für alle Verbindungen.
pub struct Access {
    pub authorizer: Mutex<Authorizer>,
    /// Offener Modus (8.10); sonst geschlossen (Standard).
    pub open: bool,
    pub store: Mutex<TokenStore>,
    /// Frist bis zur Zulassung.
    pub admission: Duration,
    conns: Mutex<HashMap<Vec<u8>, usize>>,
}

/// Zugang im geschlossenen Modus mit Speicher und Frist; `open` schaltet den offenen ein.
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
        conns: Mutex::new(HashMap::new()),
    })
}

/// Eine Verbindung des Peers ist offen.
pub(crate) fn access_opened(a: &Access, peer: &[u8]) {
    *a.conns.lock().unwrap().entry(peer.to_vec()).or_default() += 1;
}

/// Eine Verbindung ist zu; mit der letzten fallen die Tokens des Peers weg (8.5).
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

/// `token-ref`s für das HELLO aus eigenen Tokens.
pub fn token_refs_of(bundles: &[TokenBundle]) -> Vec<Vec<u8>> {
    bundles.iter().map(|b| token_ref(&b.token)).collect()
}
