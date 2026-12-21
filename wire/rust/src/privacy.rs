//! Auskunft und Löschung (SPEC 14.4, PLANUNG 3b.6): `admin.privacy.export` und
//! `admin.privacy.delete`. Ein Knoten speichert zu einer Peer-ID: Tokens im Speicher
//! `tokens/` (und dieselben im Authorizer), Einträge im Audit-Log (als Pseudonym, 14.3),
//! den statischen ML-KEM-Schlüssel im Cache und offene Verbindungen. Gleich in JS
//! (`privacy.ts`) und Go (`privacy.go`).

use crate::access::{Access, bundle_value, store_entries, store_remove};
use crate::admin::{AdminState, peer_value};
use crate::audit::{
    AUDIT_KEEP_MS, AuditEntry, AuditLog, audit_entry_value, audit_pseudonym, read_audit,
};
use crate::authorizer::{TokenBundle, remove_peer};
use crate::biscuit::{token_holders, token_revocation_ids};
use crate::cbor::Value;
use crate::identity::{PeerId, parse_peer_id};
use crate::node::NodeSetup;
use crate::pq::{KeyCache, forget_static_key, key_cache_of, peek_static_key};
use crate::revocations::{RevocationStore, revoked_ids};
use crate::rpc::{CODE_BAD_REQUEST, Call, CallError, ServiceMethod, call_error, handler};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

/// IDs von `admin.privacy.export` und `.delete`.
#[derive(Clone, Copy)]
pub struct AdminPrivacyIds {
    pub export: u64,
    pub delete: u64,
}

/// Nach 40–54.
pub const ADMIN_PRIVACY_IDS: AdminPrivacyIds = AdminPrivacyIds {
    export: 55,
    delete: 56,
};

/// Was die beiden Methoden vom Knoten brauchen.
pub struct PrivacyCtx {
    pub access: Arc<Access>,
    pub revocations: Arc<Mutex<RevocationStore>>,
    pub audit: Arc<Mutex<AuditLog>>,
    pub keys: &'static KeyCache,
    pub admin: Arc<AdminState>,
}

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

fn int(n: i64) -> Value {
    Value::Int(n as i128)
}

/// Tokens im Speicher, deren Holder der Peer ist, aufsteigend nach token-ref.
fn tokens_of(x: &PrivacyCtx, peer: &[u8]) -> Vec<(Vec<u8>, TokenBundle)> {
    let mut out: Vec<(Vec<u8>, TokenBundle)> = store_entries(&x.access.store.lock().unwrap())
        .into_iter()
        .filter(|(_, b)| {
            token_holders(&b.token)
                .map(|hs| hs.iter().any(|h| h == peer))
                .unwrap_or(false)
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// Einträge des Audit-Logs zu diesem Peer: Pseudonym mit jedem vorhandenen log-key.
fn log_of(x: &PrivacyCtx, peer: &[u8]) -> Vec<AuditEntry> {
    let l = x.audit.lock().unwrap();
    let names: HashSet<Vec<u8>> = l
        .keys
        .iter()
        .map(|(_, k)| audit_pseudonym(k, peer))
        .collect();
    read_audit(&l, 0)
        .into_iter()
        .filter(|e| e.peer.as_ref().is_some_and(|p| names.contains(p)))
        .collect()
}

fn conns_of(x: &PrivacyCtx, peer: &[u8]) -> Vec<Value> {
    let g = x.admin.conns.lock().unwrap();
    g.conns
        .iter()
        .filter(|r| r.peer == peer)
        .map(|r| peer_value(r, None))
        .collect()
}

/// Auskunft: `{peer-id, tokens: [* token-bundle], log: [* audit-entry],
/// verbindungen: [* peer-info], schluessel: [* bstr]}` (Anhang C, `privacy-export`).
pub fn privacy_export(x: &PrivacyCtx, peer: &[u8]) -> Value {
    let tokens = tokens_of(x, peer)
        .iter()
        .map(|(_, b)| bundle_value(b))
        .collect();
    let log = log_of(x, peer).iter().map(audit_entry_value).collect();
    let keys = peek_static_key(x.keys, &PeerId(peer.to_vec()))
        .map(|k| vec![Value::Bytes(k)])
        .unwrap_or_default();
    Value::Map(vec![
        (text("peer-id"), Value::Bytes(peer.to_vec())),
        (text("tokens"), Value::Array(tokens)),
        (text("log"), Value::Array(log)),
        (text("verbindungen"), Value::Array(conns_of(x, peer))),
        (text("schluessel"), Value::Array(keys)),
    ])
}

/// Löschung: Tokens (Speicher und Authorizer) und der statische Schlüssel gehen sofort.
/// Bis zum Ende ihrer Frist (14.3) bleiben die Einträge im Audit-Log und die Widerrufe,
/// die Tokens des Peers betreffen; offene Verbindungen bleiben, aber ohne Tokens.
pub fn privacy_delete(x: &PrivacyCtx, peer: &[u8]) -> Value {
    let tokens = tokens_of(x, peer);
    let revoked: HashSet<Vec<u8>> = revoked_ids(&x.revocations.lock().unwrap())
        .into_iter()
        .collect();
    let widerrufe: usize = tokens
        .iter()
        .map(|(_, b)| {
            token_revocation_ids(&b.token)
                .map(|ids| ids.iter().filter(|id| revoked.contains(*id)).count())
                .unwrap_or(0)
        })
        .sum();
    let deleted = {
        let mut s = x.access.store.lock().unwrap();
        tokens
            .iter()
            .filter(|(r, _)| store_remove(&mut s, r))
            .count()
    };
    remove_peer(&mut x.access.authorizer.lock().unwrap(), peer);
    let key = forget_static_key(x.keys, &PeerId(peer.to_vec()));
    let log = log_of(x, peer);
    let bis = match log.iter().map(|e| e.time).max() {
        Some(t) => int(t + AUDIT_KEEP_MS),
        None => Value::Null,
    };
    Value::Map(vec![
        (
            text("geloescht"),
            Value::Map(vec![
                (text("tokens"), int(deleted as i64)),
                (text("schluessel"), int(key as i64)),
            ]),
        ),
        (
            text("bleibt"),
            Value::Map(vec![
                (text("log"), int(log.len() as i64)),
                (text("log-bis"), bis),
                (text("widerrufe"), int(widerrufe as i64)),
                (text("verbindungen"), int(conns_of(x, peer).len() as i64)),
            ]),
        ),
    ])
}

fn peer_arg(c: &Call) -> Result<Vec<u8>, CallError> {
    let [Value::Bytes(p)] = c.args.as_slice() else {
        return Err(call_error(CODE_BAD_REQUEST, Some("[peer-id]")));
    };
    parse_peer_id(p).map_err(|_| call_error(CODE_BAD_REQUEST, Some("keine gültige Peer-ID")))?;
    Ok(p.clone())
}

/// Die beiden Methoden für einen Knoten aus `node.json`.
pub fn admin_privacy_methods(
    n: &NodeSetup,
    s: &Arc<AdminState>,
    ids: AdminPrivacyIds,
) -> Vec<ServiceMethod> {
    let x = Arc::new(PrivacyCtx {
        access: n.access.clone(),
        revocations: n.revocations.clone(),
        audit: n.audit.clone(),
        keys: key_cache_of(&n.handshake),
        admin: s.clone(),
    });
    let method = |name: &str, id: u64, f: fn(&PrivacyCtx, &[u8]) -> Value| {
        let x = x.clone();
        ServiceMethod {
            name: name.into(),
            id,
            handler: handler(move |c: Call| {
                let x = x.clone();
                async move { Ok(f(&x, &peer_arg(&c)?)) }
            }),
            describe: crate::schema::admin_describe(name),
        }
    };
    vec![
        method("admin.privacy.export", ids.export, privacy_export),
        method("admin.privacy.delete", ids.delete, privacy_delete),
    ]
}
