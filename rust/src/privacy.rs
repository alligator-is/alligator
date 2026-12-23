//! Access request and erasure (SPEC 14.4, PLANUNG 3b.6): `admin.privacy.export` and
//! `admin.privacy.delete`. A node stores for a peer ID: tokens in the store
//! `tokens/` (and the same ones in the authorizer), entries in the audit log (as pseudonym, 14.3),
//! the static ML-KEM key in the cache, open connections and, with the DHT on, its address as
//! contact there (2.4). Same in JS (`privacy.ts`) and Go (`privacy.go`).

use crate::access::{Access, bundle_value, store_entries, store_remove};
use crate::admin::{AdminState, address_text, peer_value};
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

/// IDs of `admin.privacy.export` and `.delete`.
#[derive(Clone, Copy)]
pub struct AdminPrivacyIds {
    pub export: u64,
    pub delete: u64,
}

/// After 40–54.
pub const ADMIN_PRIVACY_IDS: AdminPrivacyIds = AdminPrivacyIds {
    export: 55,
    delete: 56,
};

/// What the two methods need from the node.
pub struct PrivacyCtx {
    pub access: Arc<Access>,
    pub revocations: Arc<Mutex<RevocationStore>>,
    pub audit: Arc<Mutex<AuditLog>>,
    pub keys: &'static KeyCache,
    pub admin: Arc<AdminState>,
    /// Records of invitations (EL19).
    pub invites: crate::invites::InviteShared,
}

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

fn int(n: i64) -> Value {
    Value::Int(n as i128)
}

/// Tokens in the store whose holder is the peer, ascending by token-ref.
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

/// Audit log entries for this peer: pseudonym with every existing log-key.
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

/// Access request: `{peer-id, tokens: [* token-bundle], log: [* audit-entry],
/// connections: [* peer-info], keys: [* bstr]}` (Appendix C, `privacy-export`).
pub fn privacy_export(x: &PrivacyCtx, peer: &[u8]) -> Value {
    let tokens = tokens_of(x, peer)
        .iter()
        .map(|(_, b)| bundle_value(b))
        .collect();
    let log = log_of(x, peer).iter().map(audit_entry_value).collect();
    let keys = peek_static_key(x.keys, &PeerId(peer.to_vec()))
        .map(|k| vec![Value::Bytes(k)])
        .unwrap_or_default();
    // the contact in the DHT: none or one, only with the DHT on
    let dht = x.admin.dht.get().map(|r| {
        let known = crate::dht_run::dht_known_peer(r, &PeerId(peer.to_vec()));
        let contact = known.map(|c| {
            let at = std::net::SocketAddr::new(c.ip, c.port);
            Value::Map(vec![
                (text("address"), Value::Text(address_text(&at))),
                (text("seen"), int(c.seen as i64)),
            ])
        });
        (text("dht"), Value::Array(contact.into_iter().collect()))
    });
    let mut out = vec![
        (text("peer-id"), Value::Bytes(peer.to_vec())),
        (text("tokens"), Value::Array(tokens)),
        (text("log"), Value::Array(log)),
        (text("connections"), Value::Array(conns_of(x, peer))),
        (text("keys"), Value::Array(keys)),
        (
            text("invites"),
            crate::invites::invite_redemptions_of(&x.invites, peer),
        ),
    ];
    out.extend(dht);
    Value::Map(out)
}

/// Erasure: tokens (store and authorizer), the static key and the contact in the DHT go
/// immediately.
/// Until the end of their retention period (14.3), the audit log entries and the revocations
/// concerning the peer's tokens remain; open connections remain, but without tokens.
pub fn privacy_delete(x: &PrivacyCtx, peer: &[u8]) -> Result<Value, CallError> {
    // first, so the revocations of their tokens count below
    let invites = crate::invites::forget_invite_redemptions(&x.invites, peer)?;
    let tokens = tokens_of(x, peer);
    let revoked: HashSet<Vec<u8>> = revoked_ids(&x.revocations.lock().unwrap())
        .into_iter()
        .collect();
    let revocation_count: usize = tokens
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
    let dht = x.admin.dht.get().map(|r| {
        let known = crate::dht_run::dht_forget_peer(r, &PeerId(peer.to_vec()));
        (text("dht"), int(known.into()))
    });
    let mut gone = vec![
        (text("tokens"), int(deleted as i64)),
        (text("keys"), int(key as i64)),
        (text("invites"), int(invites as i64)),
    ];
    gone.extend(dht);
    let log = log_of(x, peer);
    let until = match log.iter().map(|e| e.time).max() {
        Some(t) => int(t + AUDIT_KEEP_MS),
        None => Value::Null,
    };
    Ok(Value::Map(vec![
        (text("deleted"), Value::Map(gone)),
        (
            text("retained"),
            Value::Map(vec![
                (text("log"), int(log.len() as i64)),
                (text("log-until"), until),
                (text("revocations"), int(revocation_count as i64)),
                (text("connections"), int(conns_of(x, peer).len() as i64)),
            ]),
        ),
    ]))
}

fn peer_arg(c: &Call) -> Result<Vec<u8>, CallError> {
    let [Value::Bytes(p)] = c.args.as_slice() else {
        return Err(call_error(CODE_BAD_REQUEST, Some("[peer-id]")));
    };
    parse_peer_id(p).map_err(|_| call_error(CODE_BAD_REQUEST, Some("not a valid peer ID")))?;
    Ok(p.clone())
}

/// The two methods for a node from `node.json`.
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
        invites: crate::invites::invite_shared(n),
    });
    let method = |name: &str, id: u64, f: fn(&PrivacyCtx, &[u8]) -> Result<Value, CallError>| {
        let x = x.clone();
        ServiceMethod {
            name: name.into(),
            id,
            handler: handler(move |c: Call| {
                let x = x.clone();
                async move { f(&x, &peer_arg(&c)?) }
            }),
            describe: crate::schema::admin_describe(name),
        }
    };
    vec![
        method("admin.privacy.export", ids.export, |x, p| {
            Ok(privacy_export(x, p))
        }),
        method("admin.privacy.delete", ids.delete, privacy_delete),
    ]
}
