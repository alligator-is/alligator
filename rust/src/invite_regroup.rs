//! Other groups for a single redemption (SPEC 2, PLANUNG GR1): `admin.invites.regroup` at the inviting node A,
//! and `node.invite.changed`, with which A tells the peer B to ask for its new token. Same behaviour as
//! `js/src/invite-regroup.ts` and `go/invite_regroup.go`.

use crate::access::{Access, store_put};
use crate::audit::{audit, now_ms};
use crate::authorizer::{AddResult, TokenBundle, add_token, token_ref};
use crate::cbor::Value;
use crate::identity::{PeerId, parse_peer_id};
use crate::invite::INVITE_DEVICE;
use crate::invite_admin::now_s;
use crate::invite_devices::{inviter_of, load_invite_devices};
use crate::invite_records::{
    InviteRecord, InviteRedemption, load_invite_records, redemption_groups, save_invite_record,
};
use crate::invite_redeem::{InviteShared, invite_shared, revoke_tokens, with_root_key};
use crate::invite_renew::{redemption_of, renew_held};
use crate::invites::{InviteGrant, MAX_INVITE_GROUPS, bad, group_name, issue_invite_token};
use crate::node::{NodeSetup, load_held_from};
use crate::rpc::{
    CODE_FORBIDDEN, CODE_INTERNAL, CODE_NOT_FOUND, Call, CallError, RpcConn, ServiceMethod,
    call_error, handler, invoke_name, rpc_closed,
};
use crate::token_end::token_end_of;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

/// `node.invite.changed` (ID 98): A tells B that its groups were changed.
pub const INVITE_CHANGED: &str = "node.invite.changed";
/// So many tokens a redemption keeps; an older one that still holds is revoked.
pub const MAX_REDEMPTION_TOKENS: usize = 4;

/// What [`regroup_redemption`] did.
#[derive(Default)]
pub(crate) struct Regrouped {
    /// number of revocation entries
    pub count: u64,
    pub changed: bool,
    /// a group was taken away
    pub taken: bool,
}

fn internal(e: impl ToString) -> CallError {
    call_error(CODE_INTERNAL, Some(&e.to_string()))
}

/// The groups for [`regroup_redemption`]: 1 to 4 names, none twice, each in `invite.groups`.
pub(crate) fn regroup_arg(x: &InviteShared, v: &Value) -> Result<Vec<String>, CallError> {
    if x.root.is_none() || x.groups.is_empty() {
        return Err(bad("invitations are off (no invite in node.json)"));
    }
    let list = match v {
        Value::Array(l) if (1..=MAX_INVITE_GROUPS).contains(&l.len()) => l,
        _ => return Err(bad(&format!("args[2]: 1 to {MAX_INVITE_GROUPS} groups"))),
    };
    let mut groups: Vec<String> = Vec::new();
    for (i, g) in list.iter().enumerate() {
        let what = match g {
            Value::Text(g) if group_name(g) => {
                if groups.contains(g) {
                    "duplicate"
                } else if !x.groups.contains(g) {
                    "scope"
                } else {
                    groups.push(g.clone());
                    continue;
                }
            }
            _ => "not a valid group name",
        };
        return Err(bad(&format!("args[2][{i}]: {what}")));
    }
    Ok(groups)
}

/// Gives the running redemption of `peer` in the record these groups, from [`regroup_arg`]: a new token, which
/// counts here at once. If a group is taken away, all tokens before it are revoked first and the invitation is
/// closed, for the peer knows its text. If the new token cannot be kept afterwards, the peer has none, never
/// the old rights. Under the invitation lock, the record as it is stored.
pub(crate) fn regroup_redemption(
    x: &InviteShared,
    mut r: InviteRecord,
    peer: &PeerId,
    groups: Vec<String>,
    conns: &[RpcConn],
) -> Result<Regrouped, CallError> {
    let now = now_s();
    let none = || call_error(CODE_NOT_FOUND, Some("peer has no running redemption"));
    let i = redemption_of(&r, peer, now, None).ok_or_else(none)?;
    let root = x.root.as_ref().ok_or_else(none)?;
    if !r.via.is_empty() {
        return Err(bad("renewed for another device: change it there"));
    }
    let own = load_invite_devices(&x.dir).devices;
    if r.flags & INVITE_DEVICE != 0 || own.iter().any(|d| !d.lost && d.peer == peer.0) {
        return Err(bad("an own device has all groups"));
    }
    let before = redemption_groups(&r, &r.redeemed[i]);
    let taken = before.iter().any(|g| !groups.contains(g));
    if !taken && groups.len() == before.len() {
        return Ok(Regrouped::default());
    }
    let g = InviteGrant {
        holder: peer.0.clone(),
        groups: groups.clone(),
        node: (!r.anywhere).then(|| x.peer_id.0.clone()),
        valid_s: r.valid_s,
        via: Vec::new(),
    };
    let b = issue_invite_token(root, &g, now).map_err(internal)?;
    let mut count = 0;
    if taken {
        count = revoke_tokens(x, &r.redeemed[i].tokens, r.redeemed[i].until)?;
        r.uses = 0;
    }
    count += add_redemption_token(
        x,
        &mut r.redeemed[i],
        (b.token.clone(), b.seal.clone()),
        now,
    )?;
    r.redeemed[i].until = now + r.valid_s;
    r.redeemed[i].groups = Some(groups);
    save_invite_record(&x.dir, &r).map_err(internal)?;
    audit(
        &mut x.audit.lock().unwrap(),
        "invite",
        Some(&peer.0),
        None,
        &format!("regroup {}", r.id()),
        now_ms(),
    );
    refresh_changed(x);
    if conns
        .iter()
        .any(|c| c.peer.as_ref() == Some(peer) && !rpc_closed(c))
    {
        let b = with_root_key(root, b.token, b.seal);
        if add_token(&mut x.access.authorizer.lock().unwrap(), &peer.0, &b) == AddResult::Ok {
            let _ = store_put(&mut x.access.store.lock().unwrap(), &b);
        }
    }
    Ok(Regrouped {
        count,
        changed: true,
        taken,
    })
}

/// Gives a redemption a new token (EL17): it keeps those that have not ended, so that a revocation hits them
/// all. Returns the number of revocation entries for older ones, of which there were too many. Under the
/// invitation lock.
pub(crate) fn add_redemption_token(
    x: &InviteShared,
    d: &mut InviteRedemption,
    token: (Vec<u8>, Option<Vec<u8>>),
    now: u64,
) -> Result<u64, CallError> {
    let mut left = std::mem::take(&mut d.tokens);
    left.retain(|(t, _)| token_end_of(t).is_none_or(|end| end > now as i64));
    let over = (left.len() + 1).saturating_sub(MAX_REDEMPTION_TOKENS);
    d.tokens = left.split_off(over);
    d.tokens.push(token);
    revoke_tokens(x, &left, d.until)
}

/// Reads from the records whose groups were changed here: the last token of such a redemption counts as shown
/// on every connection of its peer (8.10), for with the revoked one it could not come and fetch it. Under the
/// invitation lock.
pub fn refresh_changed(x: &InviteShared) {
    let Some(root) = &x.root else { return };
    let mut changed: HashMap<Vec<u8>, Vec<TokenBundle>> = HashMap::new();
    let now = now_s();
    for r in load_invite_records(&x.dir) {
        for d in r.redeemed {
            if d.groups.is_none() || d.until <= now {
                continue;
            }
            if let Some((t, s)) = d.tokens.into_iter().next_back() {
                let list = changed.entry(d.peer).or_default();
                list.push(with_root_key(root, t, s));
            }
        }
    }
    *x.access.changed.lock().unwrap() = changed;
}

/// The last tokens of the redemptions of a peer whose groups were changed here (GR1).
pub(crate) fn changed_tokens(a: &Access, peer: &[u8]) -> Vec<TokenBundle> {
    let changed = a.changed.lock().unwrap();
    changed.get(peer).cloned().unwrap_or_default()
}

/// The tokens with changed groups that the peer has not named in the HELLO of this connection.
pub(crate) fn changed_for(x: &InviteShared, c: &RpcConn) -> Vec<TokenBundle> {
    let Some(peer) = &c.peer else {
        return Vec::new();
    };
    let mut out = changed_tokens(&x.access, &peer.0);
    if let Some(h) = &c.remote_hello {
        out.retain(|b| !h.token_refs.contains(&token_ref(&b.token)));
    }
    out
}

/// Tells the peers on these connections that a token with other groups waits for them. The call says no more
/// than "ask"; an older node does not know it, one that does not answer hears it again on the next connection.
/// Outside a tokio runtime nothing happens.
pub(crate) fn tell_changed(x: &InviteShared, conns: &[RpcConn]) {
    let Ok(rt) = tokio::runtime::Handle::try_current() else {
        return;
    };
    for c in conns {
        if rpc_closed(c) || changed_for(x, c).is_empty() {
            continue;
        }
        let c = c.clone();
        rt.spawn(async move {
            let call = invoke_name(&c, INVITE_CHANGED, Vec::new());
            let _ = tokio::time::timeout(Duration::from_secs(10), call).await;
        });
    }
}

/// `node.invite.changed []` (98) at B: every admitted peer may call it, but only a node that invited this one
/// or renewed a token for it is heard. B then asks there for its tokens, also if none is due.
pub(crate) fn invite_changed_method(n: &NodeSetup, id: u64) -> ServiceMethod {
    let x = invite_shared(n);
    ServiceMethod {
        name: INVITE_CHANGED.into(),
        id,
        handler: handler(move |c: Call| {
            let x = x.clone();
            async move {
                if !c.args.is_empty() {
                    return Err(bad("[]"));
                }
                let held = x.node.lock().unwrap().held.clone();
                let mine = c.peer.as_ref().filter(|p| {
                    held.iter()
                        .filter_map(|b| load_held_from(&x.path, &token_ref(&b.token)))
                        .any(|f| f.peer == **p || inviter_of(&f) == *p)
                });
                let Some(peer) = mine else {
                    return Err(call_error(CODE_FORBIDDEN, Some("not your inviting node")));
                };
                let conns = std::slice::from_ref(&c.conn);
                renew_held(&x, conns, &Mutex::default(), now_s(), Some(peer)).await;
                Ok(Value::Null)
            }
        }),
        describe: Some(crate::schema::json_value(&serde_json::json!({
            "desc": "the inviting node says that the groups of this node were changed: ask for the new token",
            "args": {"t": "tuple", "elems": []}, "result": {"t": "null"}
        }))),
    }
}

/// A peer ID as an argument of an admin method.
pub(crate) fn peer_id_arg(v: &Value) -> Result<PeerId, CallError> {
    let Value::Bytes(p) = v else {
        return Err(bad("peer-id must be bstr"));
    };
    parse_peer_id(p).map_err(|_| bad("not a valid peer ID"))
}
