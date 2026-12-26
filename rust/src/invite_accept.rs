//! Accepting an invitation at B (EL16, step 4c.4).

use crate::access::{bundle_from_value, bundle_value, store_put};
use crate::authorizer::{AddResult, TokenBundle, add_token, check_foreign_token};
use crate::cbor::Value;
use crate::identity::PeerId;
use crate::invite::{
    INVITE_CODE_LEN, INVITE_DEVICE, INVITE_GUEST, INVITE_MUTUAL, invite_code_hash, parse_invite,
};
use crate::invite_admin::now_s;
use crate::invite_devices::{add_device, devices_arg, refresh_known_peers};
use crate::invite_records::{
    InviteRecord, InviteRedemption, load_invite_records, save_invite_record,
};
use crate::invite_redeem::{InviteShared, invite_shared, revoke_redemptions, store_invite_record};
use crate::invites::{INVITE_VALID_S, InviteGrant, MAX_INVITE_GROUPS, bad, issue_invite_token};
use crate::key_todo::{note_founder, save_key_todo};
use crate::key_trust::{follows_another, follows_inviter, note_role};
use crate::manifest::METHOD_INVITE;
use crate::node::NodeSetup;
use crate::node::{HeldFrom, keep_foreign_token};
use crate::node_keys::keys_now;
use crate::rpc::{CODE_GOING_AWAY, CODE_UNREACHABLE, RpcConn, admit_if_tokens, invoke};
use crate::rpc::{CODE_INTERNAL, CallError, call_error};
use std::sync::Arc;

// ---------------------------------------------------------------------------
// Accepting at B (EL16, step 4c.4)

/// What `accept_invite` gives back; `conn` is the connection to A, where B is admitted.
/// `back` says whether A got a counter-token (EL15).
pub struct InviteAccepted {
    pub conn: RpcConn,
    pub peer: PeerId,
    pub root_id: Vec<u8>,
    pub token_ref: Vec<u8>,
    pub bundle: TokenBundle,
    pub back: bool,
    /// B became an own device of A (EL23); `devices`: the other own devices of A.
    pub device: bool,
    pub devices: Vec<PeerId>,
}

/// Dials a peer with the node's identity and tokens (D4).
pub type InviteDial = Arc<
    dyn Fn(
            PeerId,
            Vec<Vec<u8>>,
        )
            -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<RpcConn, String>> + Send>>
        + Send
        + Sync,
>;

/// Checks the groups of the counter-token: names from the own `invite.groups` (EL15).
fn back_groups_arg(n: &NodeSetup, groups: &[String]) -> Result<(), CallError> {
    let (Some(cfg), Some(_)) = (&n.invite, &n.invite_root) else {
        return Err(bad("invitations are off (no invite in node.json)"));
    };
    if groups.is_empty() || groups.len() > MAX_INVITE_GROUPS {
        return Err(bad(&format!(
            "back-groups: 1 to {MAX_INVITE_GROUPS} groups"
        )));
    }
    for (i, g) in groups.iter().enumerate() {
        if groups.iter().position(|x| x == g) != Some(i) {
            return Err(bad(&format!("back-groups[{i}]: duplicate")));
        }
        if !cfg.groups.contains(g) {
            return Err(bad(&format!("back-groups[{i}]: scope")));
        }
    }
    Ok(())
}

/// The counter-token for A (EL15, PLANUNG IC4): issued with the own invitation root, kept
/// in a record of its own in `invites/` (bit mutual, no uses, the code never shown), so that
/// `admin.invites.ls`, `.revoke` and privacy see it. A still valid one with the same groups
/// is used again. Under the invitation lock; returns the record and whether it is new.
fn back_token(
    x: &InviteShared,
    a: &PeerId,
    groups: &[String],
    device: bool,
) -> Result<(InviteRecord, bool), CallError> {
    let internal = |e: String| call_error(CODE_INTERNAL, Some(&e));
    let now = now_s();
    // for an own device the token holds on all own devices (EL23)
    let flags = if device {
        INVITE_MUTUAL | INVITE_DEVICE
    } else {
        INVITE_MUTUAL
    };
    for r in load_invite_records(&x.dir) {
        if r.flags == flags
            && r.uses == 0
            && r.groups == groups
            && r.redeemed
                .iter()
                .any(|d| d.peer == a.0 && d.until > now && !d.tokens.is_empty())
        {
            return Ok((r, false));
        }
    }
    let root = x
        .root
        .as_ref()
        .ok_or_else(|| internal("no invitation root".into()))?;
    let mut code = [0u8; INVITE_CODE_LEN];
    getrandom::fill(&mut code).map_err(|e| internal(e.to_string()))?;
    let valid_s = INVITE_VALID_S.0;
    let g = InviteGrant {
        holder: a.0.clone(),
        groups: groups.to_vec(),
        node: (!device).then(|| x.peer_id.0.clone()),
        valid_s,
    };
    let b = issue_invite_token(root, &g, now).map_err(|e| internal(e.to_string()))?;
    let r = InviteRecord {
        code_hash: invite_code_hash(&code).to_vec(),
        groups: groups.to_vec(),
        uses: 0,
        expires: now,
        valid_s,
        flags,
        anywhere: device,
        created: now,
        label: None,
        net: None,
        redeemed: vec![InviteRedemption {
            peer: a.0.clone(),
            time: now,
            until: now + valid_s,
            tokens: vec![(b.token, b.seal)],
        }],
    };
    save_invite_record(&x.dir, &r).map_err(|e| internal(e.to_string()))?;
    Ok((r, true))
}

/// The counter-token of the record for A, with the root-pq-key in profile `pq`.
fn back_bundle(x: &InviteShared, r: &InviteRecord, a: &PeerId) -> TokenBundle {
    let (token, seal) = r
        .redeemed
        .iter()
        .find(|d| d.peer == a.0)
        .and_then(|d| d.tokens.last().cloned())
        .unwrap_or_default();
    let root_pq_key = seal
        .as_ref()
        .and(x.root.as_ref().and_then(|r| r.mldsa.as_ref()))
        .map(|m| m.public_key.clone());
    TokenBundle {
        token,
        seal,
        root_pq_key,
    }
}

/// Accepts an invitation (EL9, EL14–EL16): dials A, calls `$invite` with the code (with the
/// bit mutual and `back_groups` also with a counter-token), checks the token (precheck,
/// signature with the key from the root ID, seal in profile `pq`, holder = own peer ID) and
/// keeps it in `held/` with `held/<token-ref>.root`. Errors of A come back unchanged (`403
/// invite`, `429`, `404`); then a new counter-token is revoked again.
pub async fn accept_invite_with(
    n: &NodeSetup,
    dial: &InviteDial,
    text: &str,
    back_groups: Option<Vec<String>>,
) -> Result<InviteAccepted, CallError> {
    let x = invite_shared(n);
    let inv = parse_invite(text).map_err(|e| bad(&e.to_string()))?;
    if let Some(k) = &inv.net
        && !keys_now(&x.keys).accept.contains(k)
    {
        return Err(bad("invitation for another network"));
    }
    // an own device sends its root with all own invite.groups (EL23, PLANUNG IG1)
    let device = inv.flags & INVITE_DEVICE != 0;
    let back_groups = if device {
        let (Some(cfg), Some(_)) = (&n.invite, &n.invite_root) else {
            return Err(bad("invitations are off (no invite in node.json)"));
        };
        Some(cfg.groups.clone())
    } else {
        if let Some(g) = &back_groups {
            back_groups_arg(n, g)?;
        }
        back_groups
    };
    let mut conn = dial(inv.peer_id.clone(), inv.addrs.clone())
        .await
        .map_err(|e| {
            // if only the relay was in the way, B learns the reason (RF6)
            let text = match crate::guests::relay_reason(&e) {
                Some(_) => &e,
                None => "inviting node unreachable",
            };
            call_error(CODE_UNREACHABLE, Some(text))
        })?;
    // before the own record of `back`: does this node come into the network through this
    // invitation (2.6)?
    note_role(n).map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
    let first = follows_inviter(n, &inv.peer_id)?;
    let mut args = vec![Value::Bytes(inv.code.clone())];
    let mut back = None;
    if let Some(g) = back_groups.filter(|_| inv.flags & INVITE_MUTUAL != 0) {
        let (r, fresh) = {
            let _g = x.lock.lock().unwrap();
            back_token(&x, &inv.peer_id, &g, device)?
        };
        let root_id = x
            .root
            .as_ref()
            .map(|r| r.root_id.clone())
            .unwrap_or_default();
        args.push(Value::Array(vec![
            Value::Bytes(root_id),
            bundle_value(&back_bundle(&x, &r, &inv.peer_id)),
        ]));
        back = Some((r, fresh));
    }
    let mut answer = invoke(&conn, METHOD_INVITE, args.clone()).await;
    // the connection was being closed ($goaway, e.g. a duplicate after SPEC 5.2): the handler
    // did not run; once more over the preferred one (PLANUNG ZBB5)
    if matches!(&answer, Err(e) if e.code == CODE_GOING_AWAY)
        && let Ok(c) = dial(inv.peer_id.clone(), inv.addrs.clone()).await
    {
        conn = c;
        answer = invoke(&conn, METHOD_INVITE, args).await;
    }
    let v = match answer {
        Ok(v) => v,
        Err(e) => {
            if let Some((mut r, true)) = back {
                let _g = x.lock.lock().unwrap();
                if revoke_redemptions(&x, &mut r, &|_| true).is_ok() {
                    let _ = store_invite_record(&x.dir, &r);
                }
            }
            return Err(e);
        }
    };
    let bad_answer = || call_error(CODE_INTERNAL, Some("invalid answer to $invite"));
    let Value::Array(a) = v else {
        return Err(bad_answer());
    };
    if a.len() < 2 || a.len() > 3 {
        return Err(bad_answer());
    }
    let Value::Bytes(root_id) = &a[0] else {
        return Err(bad_answer());
    };
    if crate::roots::parse_root_id(root_id).is_none() {
        return Err(bad_answer());
    }
    let b = bundle_from_value(&a[1]).ok_or_else(bad_answer)?;
    let r = check_foreign_token(
        &x.access.authorizer.lock().unwrap(),
        root_id,
        &x.peer_id.0,
        &b,
    );
    if r != AddResult::Ok {
        return Err(call_error(
            CODE_INTERNAL,
            Some(&format!("token of the invitation rejected: {}", r.code())),
        ));
    }
    let devices = devices_arg(a.get(2));
    let internal = |e: std::io::Error| call_error(CODE_INTERNAL, Some(&e.to_string()));
    let token_ref = {
        // locked until `.from` is written: of two invitations accepted at the same time only one
        // counts
        let mut todo = x.key_todo.lock().unwrap();
        let key = first && !follows_another(n, &inv.peer_id);
        // a node that others came in through never becomes a guest, also not of one it follows
        // already
        let guest = key && !todo.founder && (!device || inv.flags & INVITE_GUEST != 0);
        let from = HeldFrom {
            peer: inv.peer_id.clone(),
            at: now_s(),
            devices: devices.clone(),
            lost: Vec::new(),
            key,
            guest,
            settled: true,
        };
        let token_ref = keep_foreign_token(&x.path, &mut x.node.lock().unwrap(), root_id, &b)
            .and_then(|r| crate::node::save_held_from(&x.path, &r, &from).map(|_| r))
            .map_err(internal)?;
        todo.guest |= guest;
        save_key_todo(&x.dir, &todo).map_err(internal)?;
        token_ref
    };
    if device {
        {
            let _g = x.lock.lock().unwrap();
            add_device(&x, &inv.peer_id.0, root_id, b.root_pq_key.clone())?;
        }
        // with an own device this node is none that comes into a network through somebody else
        // (2.6); not under the invitation lock, which comes after that of the list
        note_founder(&x.dir, &mut x.key_todo.lock().unwrap()).map_err(internal)?;
    }
    refresh_known_peers(&x);
    if let Some((r, _)) = &back {
        // A may call at once: the counter-token counts as presented by A (EL15, IC4)
        let bb = back_bundle(&x, r, &inv.peer_id);
        let added = add_token(
            &mut x.access.authorizer.lock().unwrap(),
            &inv.peer_id.0,
            &bb,
        );
        if added == AddResult::Ok {
            let _ = store_put(&mut x.access.store.lock().unwrap(), &bb);
        }
        admit_if_tokens(&conn);
    }
    // only now does this node follow the one that invited it (2.6)
    if let Some(h) = x.key_hooks.get() {
        (h.accepted)(&conn);
    }
    Ok(InviteAccepted {
        conn,
        peer: inv.peer_id,
        root_id: root_id.clone(),
        token_ref,
        bundle: b,
        back: back.is_some(),
        device,
        devices,
    })
}
