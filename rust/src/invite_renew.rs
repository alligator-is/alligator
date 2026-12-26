//! Renewing the tokens of an invitation (EL17, step 4c.6): `node.invite.renew`.

use crate::access::{bundle_from_value, bundle_value, store_put};
use crate::audit::{audit, now_ms};
use crate::authorizer::{AddResult, TokenBundle, add_token, check_foreign_token};
use crate::cbor::Value;
use crate::identity::PeerId;
use crate::invite_admin::now_s;
use crate::invite_devices::{
    devices_arg, from_group, own_devices, refresh_known_peers, renew_for_device,
};
use crate::invite_records::{InviteRecord, load_invite_records};
use crate::invite_redeem::{InviteShared, invite_shared, store_invite_record};
use crate::invites::{InviteGrant, issue_invite_token};
use crate::issue::Root;
use crate::node::NodeSetup;
use crate::node::{HeldFrom, keep_foreign_token};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_INTERNAL, Call, CallError, ServiceMethod, call_error, handler,
};
use crate::rpc::{CODE_FORBIDDEN, RpcConn, invoke};
use std::collections::HashMap;
use std::sync::Mutex;

// ---------------------------------------------------------------------------
// Renewing (EL17, step 4c.6)

/// `node.invite.renew` (PLANUNG EL17, IR1).
pub const INVITE_RENEW: &str = "node.invite.renew";
/// Its ID (EL21).
pub const METHOD_INVITE_RENEW: u64 = 66;
/// At most one attempt per token and hour at B (EL17).
pub const INVITE_RENEW_RETRY: std::time::Duration = std::time::Duration::from_secs(3600);
/// How often a running node looks for due tokens.
pub const INVITE_RENEW_CHECK: std::time::Duration = std::time::Duration::from_secs(600);

/// Methods every admitted peer may call without a right, the method checks the caller
/// itself: `node.nat.*` (12.2), `node.invite.renew` (EL17), `node.devices.revoke`/`lost` and
/// `node.invite.gone` (EL24, EL25), `node.conn.hold` (PLANUNG VM10), `node.key.sync` (2.6).
pub fn is_free_method(name: &str) -> bool {
    crate::nat::is_nat_method(name)
        || matches!(
            name,
            INVITE_RENEW
                | "node.devices.revoke"
                | "node.devices.lost"
                | "node.invite.gone"
                | crate::hold::HOLD_NAME
                | crate::dht_node::DHT_INFO
                | crate::key_share::KEY_SYNC
        )
}

/// Is `until − now` at most a third of `valid_s` (EL17)?
pub(crate) fn invite_renew_due(until: u64, valid_s: u64, now: u64) -> bool {
    until <= now || (until - now).saturating_mul(3) <= valid_s
}

fn renew_describe() -> Value {
    crate::schema::json_value(&serde_json::json!({
        "desc": "renews the caller's token of an invitation in the last third of its validity",
        "args": {"t": "tuple", "elems": [{"t": "bytes", "opt": true, "desc": "token-ref"}]},
        "result": {"t": "tuple", "elems": [{"t": "bytes", "desc": "root-id"}, {"t": "array", "desc": "token-result"}, {"t": "array", "items": {"t": "bytes"}, "opt": true, "desc": "devices"}]}
    }))
}

/// `node.invite.renew [? token-ref]` (EL17, PLANUNG IR1–IR4): for every admitted peer
/// without a right, only on nodes with `invite`. The caller needs a redemption in a record
/// that is not over, with the given token (or, without `token-ref`, the due one that ends
/// first), and at most a third of `valid-s` left; otherwise `403` (`no redemption`, `not
/// due`). The new token has the same groups and checks and a new expiry; the redemption
/// keeps it and the one before (older ones are over), so a revocation hits both. Like
/// `$invite`, the new token counts as presented.
pub fn invite_renew_method(n: &NodeSetup, id: u64) -> ServiceMethod {
    let x = invite_shared(n);
    ServiceMethod {
        name: INVITE_RENEW.into(),
        id,
        handler: handler(move |c: Call| {
            let x = x.clone();
            async move { renew(&x, &c) }
        }),
        describe: Some(renew_describe()),
    }
}

fn renew(x: &InviteShared, c: &Call) -> Result<Value, CallError> {
    let wrong = || call_error(CODE_BAD_REQUEST, Some("[? token-ref]"));
    let token_ref = match c.args.as_slice() {
        [] => None,
        [Value::Bytes(r)] if r.len() == 16 => Some(r.clone()),
        _ => return Err(wrong()),
    };
    let none = || call_error(CODE_FORBIDDEN, Some("no redemption"));
    let (Some(peer), Some(root)) = (&c.peer, &x.root) else {
        return Err(none());
    };
    let b = {
        let _g = x.lock.lock().unwrap();
        let now = now_s();
        let mine = |r: &InviteRecord| {
            r.redeemed.iter().position(|d| {
                d.peer == peer.0
                    && d.until > now
                    && !d.tokens.is_empty()
                    && token_ref.as_ref().is_none_or(|w| {
                        d.tokens
                            .iter()
                            .any(|(t, _)| crate::authorizer::token_ref(t) == *w)
                    })
            })
        };
        // without token-ref: the due redemption that ends first, else any (then 403 not due)
        let best = load_invite_records(&x.dir)
            .into_iter()
            .filter_map(|r| mine(&r).map(|i| (r, i)))
            .min_by_key(|(r, i)| {
                let d = &r.redeemed[*i];
                (!invite_renew_due(d.until, r.valid_s, now), d.until)
            });
        let Some((mut r, i)) = best else {
            // a token of another own device (EL24)
            let Some(w) = &token_ref else {
                return Err(none());
            };
            let b = renew_for_device(x, peer, w, now)?;
            return Ok(renew_answer(x, root, peer, b));
        };
        let d = &r.redeemed[i];
        if !invite_renew_due(d.until, r.valid_s, now) {
            return Err(call_error(CODE_FORBIDDEN, Some("not due")));
        }
        let g = InviteGrant {
            holder: peer.0.clone(),
            groups: r.groups.clone(),
            node: (!r.anywhere).then(|| x.peer_id.0.clone()),
            valid_s: r.valid_s,
        };
        let b = issue_invite_token(root, &g, now)
            .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
        let valid_s = r.valid_s;
        let d = &mut r.redeemed[i];
        let last = d.tokens.pop().unwrap();
        d.tokens = vec![last, (b.token.clone(), b.seal.clone())];
        d.until = now + valid_s;
        store_invite_record(&x.dir, &r)?;
        audit(
            &mut x.audit.lock().unwrap(),
            "invite",
            Some(&peer.0),
            None,
            &format!("renew {}", r.id()),
            now_ms(),
        );
        TokenBundle {
            token: b.token,
            root_pq_key: b
                .seal
                .as_ref()
                .and(root.mldsa.as_ref())
                .map(|m| m.public_key.clone()),
            seal: b.seal,
        }
    };
    Ok(renew_answer(x, root, peer, b))
}

/// The new token counts as presented; the answer carries the other own devices (EL23).
fn renew_answer(x: &InviteShared, root: &Root, peer: &PeerId, b: TokenBundle) -> Value {
    if add_token(&mut x.access.authorizer.lock().unwrap(), &peer.0, &b) == AddResult::Ok {
        let _ = store_put(&mut x.access.store.lock().unwrap(), &b);
    }
    let mut v = vec![Value::Bytes(root.root_id.clone()), bundle_value(&b)];
    let devices = own_devices(&x.dir, Some(&peer.0));
    if !devices.is_empty() {
        v.push(Value::Array(
            devices.into_iter().map(Value::Bytes).collect(),
        ));
    }
    Value::Array(v)
}

/// Asks one node for a new token (EL17, EL24); another own device of the inviting node
/// issues with its own root. Refused or gone: `false`.
async fn renew_held_at(
    x: &InviteShared,
    conn: &RpcConn,
    r: &[u8],
    root_id: &[u8],
    from: &HeldFrom,
    now: u64,
) -> bool {
    let call = invoke(conn, METHOD_INVITE_RENEW, vec![Value::Bytes(r.to_vec())]);
    let Ok(Ok(Value::Array(a))) =
        tokio::time::timeout(std::time::Duration::from_secs(10), call).await
    else {
        return false;
    };
    let (Some(Value::Bytes(got)), Some(nb)) = (a.first(), a.get(1).and_then(bundle_from_value))
    else {
        return false;
    };
    let Some(peer) = conn.peer.clone() else {
        return false;
    };
    if a.len() > 3
        || (peer == from.peer && *got != root_id)
        || check_foreign_token(&x.access.authorizer.lock().unwrap(), got, &x.peer_id.0, &nb)
            != AddResult::Ok
    {
        return false;
    }
    let f = HeldFrom {
        peer,
        at: now,
        devices: devices_arg(a.get(2)),
        lost: from.lost.clone(),
        key: from.key,
        guest: from.guest,
        settled: true,
    };
    let kept = {
        let mut node = x.node.lock().unwrap();
        let kept = keep_foreign_token(&x.path, &mut node, got, &nb)
            .and_then(|nr| crate::node::save_held_from(&x.path, &nr, &f));
        if kept.is_ok() {
            crate::node::remove_held(&x.path, &mut node, r);
        }
        kept
    };
    if kept.is_ok() {
        refresh_known_peers(x);
    }
    kept.is_ok()
}

/// Renews own tokens of invitations at B (EL17, PLANUNG IR5, IR6): every token in `held/`
/// with `held/<ref>.from` (the inviting node and when the token came) whose remaining time
/// is at most a third of the time it had, if a connection to that node is in `conns`; at
/// most once per hour per token (`attempts`). The new token replaces the old one in
/// `held/`. `now` in seconds. Returns how many were renewed.
pub async fn renew_held_invites(
    n: &NodeSetup,
    conns: &[RpcConn],
    attempts: &Mutex<HashMap<Vec<u8>, u64>>,
    now: u64,
) -> usize {
    let x = invite_shared(n);
    let held = x.node.lock().unwrap().held.clone();
    let mut renewed = 0;
    for b in held {
        let r = crate::authorizer::token_ref(&b.token);
        let (Some(from), Some(root_id)) = (
            crate::node::load_held_from(&x.path, &r),
            crate::node::load_held_root(&x.path, &r),
        ) else {
            continue;
        };
        let Some(e) = crate::issue::inspect_token(&b.token, &root_id)
            .ok()
            .as_ref()
            .and_then(crate::issue::token_expiry)
            .and_then(|e| u64::try_from(e).ok())
        else {
            continue;
        };
        if e <= now || e < from.at || !invite_renew_due(e, e - from.at, now) {
            continue;
        }
        if attempts
            .lock()
            .unwrap()
            .get(&r)
            .is_some_and(|t| now.saturating_sub(*t) < INVITE_RENEW_RETRY.as_secs())
        {
            continue;
        }
        // first the inviting node, then its other own devices (EL24)
        let candidates: Vec<&RpcConn> = from_group(&from)
            .iter()
            .flat_map(|p| {
                conns
                    .iter()
                    .filter(move |c| c.peer.as_ref() == Some(p) && !crate::rpc::rpc_closed(c))
            })
            .collect();
        if candidates.is_empty() {
            continue;
        }
        attempts.lock().unwrap().insert(r.clone(), now);
        for conn in candidates {
            if renew_held_at(&x, conn, &r, &root_id, &from, now).await {
                attempts.lock().unwrap().remove(&r);
                renewed += 1;
                break;
            }
        }
    }
    renewed
}
