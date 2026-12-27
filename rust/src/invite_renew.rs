//! Renewing the tokens of an invitation (EL17, step 4c.6): `node.invite.renew`.

use crate::access::{bundle_from_value, bundle_value, store_put};
use crate::audit::{audit, now_ms};
use crate::authorizer::{AddResult, TokenBundle, add_token, check_foreign_token, token_ref};
use crate::cbor::Value;
use crate::identity::PeerId;
use crate::invite_admin::now_s;
use crate::invite_devices::{
    devices_arg, devices_value, from_group, inviter_of, refresh_known_peers,
};
use crate::invite_records::{InviteRecord, load_invite_records, save_invite_record};
use crate::invite_redeem::{InviteShared, groups_now, invite_shared, with_root_key};
use crate::invite_via::renew_for_device;
use crate::invites::{InviteGrant, issue_invite_token};
use crate::node::NodeSetup;
use crate::node::{HeldFrom, keep_foreign_token};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_INTERNAL, Call, CallError, ServiceMethod, call_error, handler,
};
use crate::rpc::{CODE_FORBIDDEN, RpcConn, invoke};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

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
    invite_renew_method_with(n, id, Arc::new(now_s))
}

/// The clock of [`invite_renew_method_with`]: seconds since 1970.
pub type InviteClock = Arc<dyn Fn() -> u64 + Send + Sync>;

/// Like `invite_renew_method` with another clock (tests).
pub fn invite_renew_method_with(n: &NodeSetup, id: u64, clock: InviteClock) -> ServiceMethod {
    let x = invite_shared(n);
    ServiceMethod {
        name: INVITE_RENEW.into(),
        id,
        handler: handler(move |c: Call| {
            let (x, now) = (x.clone(), clock());
            async move { renew(&x, &c, now) }
        }),
        describe: Some(renew_describe()),
    }
}

/// The redemption of `peer` in a record that is not over, with the token `r` if one is given.
pub(crate) fn redemption_of(
    rec: &InviteRecord,
    peer: &PeerId,
    now: u64,
    r: Option<&[u8]>,
) -> Option<usize> {
    rec.redeemed.iter().position(|d| {
        d.peer == peer.0
            && d.until > now
            && !d.tokens.is_empty()
            && r.is_none_or(|r| d.tokens.iter().any(|(t, _)| token_ref(t) == r))
    })
}

/// A new token for the redemption of `peer` in the record (with the token `r` if one is given), with
/// the same groups, as far as the node still gives them, and checks; the redemption keeps it and the one
/// before. If it is not due yet: `403 not due`, or with `again` its last token. Under the invitation
/// lock.
pub(crate) fn renew_redemption(
    x: &InviteShared,
    mut rec: InviteRecord,
    peer: &PeerId,
    r: Option<&[u8]>,
    again: bool,
    now: u64,
) -> Result<TokenBundle, CallError> {
    let none = || call_error(CODE_FORBIDDEN, Some("no redemption"));
    let root = x.root.as_ref().ok_or_else(none)?;
    let i = redemption_of(&rec, peer, now, r).ok_or_else(none)?;
    let last = rec.redeemed[i].tokens.last().cloned().ok_or_else(none)?;
    if !invite_renew_due(rec.redeemed[i].until, rec.valid_s, now) {
        return match again {
            true => Ok(with_root_key(root, last.0, last.1)),
            false => Err(call_error(CODE_FORBIDDEN, Some("not due"))),
        };
    }
    let groups = groups_now(x, &rec.groups);
    if groups.is_empty() {
        return Err(none());
    }
    let g = InviteGrant {
        holder: peer.0.clone(),
        groups,
        node: (!rec.anywhere).then(|| x.peer_id.0.clone()),
        valid_s: rec.valid_s,
        via: rec.via.clone(),
    };
    let b = issue_invite_token(root, &g, now)
        .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
    rec.redeemed[i].tokens = vec![last, (b.token.clone(), b.seal.clone())];
    rec.redeemed[i].until = now + rec.valid_s;
    save_invite_record(&x.dir, &rec)
        .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
    audit(
        &mut x.audit.lock().unwrap(),
        "invite",
        Some(&peer.0),
        None,
        &format!("renew {}", rec.id()),
        now_ms(),
    );
    Ok(with_root_key(root, b.token, b.seal))
}

fn renew(x: &InviteShared, c: &Call, now: u64) -> Result<Value, CallError> {
    let wrong = || call_error(CODE_BAD_REQUEST, Some("[? token-ref]"));
    let token_ref_arg = match c.args.as_slice() {
        [] => None,
        [Value::Bytes(r)] if r.len() == 16 => Some(r.clone()),
        _ => return Err(wrong()),
    };
    let none = || call_error(CODE_FORBIDDEN, Some("no redemption"));
    let (Some(peer), Some(root)) = (&c.peer, &x.root) else {
        return Err(none());
    };
    let r = token_ref_arg.as_deref();
    let b = {
        let _g = x.lock.lock().unwrap();
        // without token-ref: the due redemption that ends first, else any (then 403 not due)
        let best = load_invite_records(&x.dir)
            .into_iter()
            .filter_map(|rec| redemption_of(&rec, peer, now, r).map(|i| (rec, i)))
            .min_by_key(|(rec, i)| {
                let until = rec.redeemed[*i].until;
                (!invite_renew_due(until, rec.valid_s, now), until)
            });
        match (best, r) {
            (Some((rec, _)), _) => renew_redemption(x, rec, peer, r, false, now)?,
            // a token of another own device (EL24)
            (None, Some(r)) => renew_for_device(x, peer, r, now)?,
            (None, None) => return Err(none()),
        }
    };
    // the new token counts as presented
    if add_token(&mut x.access.authorizer.lock().unwrap(), &peer.0, &b) == AddResult::Ok {
        let _ = store_put(&mut x.access.store.lock().unwrap(), &b);
    }
    let mut v = vec![Value::Bytes(root.root_id.clone()), bundle_value(&b)];
    // the other own devices (EL23)
    v.extend(devices_value(&x.dir, &peer.0));
    Ok(Value::Array(v))
}

/// Asks one node for a new token (EL17, EL24); another own device of the inviting node
/// issues with its own root, and `inviter` keeps who invited. Refused or gone: `false`.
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
    let f = match &from.back {
        Some(id) => HeldFrom {
            peer: from.peer.clone(),
            at: now,
            devices: Vec::new(),
            lost: Vec::new(),
            key: false,
            guest: false,
            settled: false,
            inviter: None,
            back: Some(id.clone()),
        },
        None => HeldFrom {
            inviter: (peer != *inviter_of(from)).then(|| inviter_of(from).clone()),
            peer,
            at: now,
            devices: devices_arg(a.get(2)),
            lost: from.lost.clone(),
            key: from.key,
            guest: from.guest,
            settled: true,
            back: None,
        },
    };
    let kept = {
        let mut node = x.node.lock().unwrap();
        let kept = crate::node::save_held_from(&x.path, &token_ref(&nb.token), &f)
            .and_then(|()| keep_foreign_token(&x.path, &mut node, got, &nb));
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
        let r = token_ref(&b.token);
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
        // first the inviting node, then its other own devices (EL24); a counter-token only who gave it
        let who = match &from.back {
            Some(_) => vec![from.peer.clone()],
            None => from_group(&from),
        };
        let candidates: Vec<&RpcConn> = who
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
