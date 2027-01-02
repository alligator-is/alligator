//! Accepting an invitation at B (EL16, step 4c.4).

use crate::access::{bundle_from_value, bundle_value, store_put};
use crate::authorizer::{AddResult, TokenBundle, add_token, check_foreign_token};
use crate::cbor::Value;
use crate::identity::PeerId;
use crate::invite::{
    INVITE_CODE_LEN, INVITE_DEVICE, INVITE_GUEST, INVITE_MUTUAL, Invite, invite_code_hash,
    parse_invite,
};
use crate::invite_admin::now_s;
use crate::invite_devices::{add_device, devices_arg, refresh_known_peers};
use crate::invite_records::{
    InviteRecord, InviteRedemption, load_invite_records, redemption_groups, save_invite_record,
};
use crate::invite_redeem::{
    InviteShared, invite_shared, revoke_redemptions, store_invite_record, with_root_key,
};
use crate::invites::{INVITE_VALID_S, InviteGrant, MAX_INVITE_GROUPS, bad, issue_invite_token};
use crate::key_todo::{note_founder, save_key_todo};
use crate::key_trust::{follow_only, follows_another, follows_inviter, is_orphan, note_role};
use crate::manifest::METHOD_INVITE;
use crate::node::NodeSetup;
use crate::node::{HeldFrom, keep_foreign_token};
use crate::node_keys::keys_now;
use crate::rpc::{
    CODE_GOING_AWAY, CODE_UNREACHABLE, RpcConn, admit_if_tokens, fetch_tokens, invoke,
};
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
            && r.redeemed.iter().any(|d| {
                d.peer == a.0
                    && d.until > now
                    && !d.tokens.is_empty()
                    && redemption_groups(&r, d) == groups
            })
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
        via: Vec::new(),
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
            groups: None,
        }],
        via: Vec::new(),
    };
    save_invite_record(&x.dir, &r).map_err(|e| internal(e.to_string()))?;
    Ok((r, true))
}

/// `back` of `$invite` with the counter-token of the record for A, and that token, in profile `pq`
/// with the root-pq-key.
fn back_bundle(x: &InviteShared, r: &InviteRecord, a: &PeerId) -> (Value, TokenBundle) {
    let of = r.redeemed.iter().find(|d| d.peer == a.0);
    let (token, seal) = of
        .and_then(|d| d.tokens.last().cloned())
        .unwrap_or_default();
    let Some(root) = &x.root else {
        return (Value::Null, TokenBundle::default());
    };
    let b = with_root_key(root, token, seal);
    let v = vec![Value::Bytes(root.root_id.clone()), bundle_value(&b)];
    (Value::Array(v), b)
}

/// A new counter-token, until accepting has worked: dropped with it still there, also when nobody
/// waits for the end any more, it is revoked again (PLANUNG IW9).
struct Unkept<'a> {
    x: &'a InviteShared,
    record: Option<InviteRecord>,
}

impl Drop for Unkept<'_> {
    fn drop(&mut self) {
        let Some(mut r) = self.record.take() else {
            return;
        };
        let Ok(_g) = self.x.lock.lock() else {
            return;
        };
        if revoke_redemptions(self.x, &mut r, &|_| true).is_ok() {
            let _ = store_invite_record(&self.x.dir, &r);
        }
    }
}

/// What A answered to `$invite`.
struct Answer {
    root_id: Vec<u8>,
    bundle: TokenBundle,
    /// The other own devices of A.
    devices: Vec<PeerId>,
}

/// Checks the answer to `$invite`: root ID, a token of it for this node, the other devices of A
/// (EL16).
fn answer_of(x: &InviteShared, v: &Value) -> Result<Answer, CallError> {
    let bad_answer = || call_error(CODE_INTERNAL, Some("invalid answer to $invite"));
    let Value::Array(a) = v else {
        return Err(bad_answer());
    };
    let (Some(Value::Bytes(root_id)), Some(b), 2..=3) = (a.first(), a.get(1), a.len()) else {
        return Err(bad_answer());
    };
    if crate::roots::parse_root_id(root_id).is_none() {
        return Err(bad_answer());
    }
    let bundle = bundle_from_value(b).ok_or_else(bad_answer)?;
    let r = check_foreign_token(
        &x.access.authorizer.lock().unwrap(),
        root_id,
        &x.peer_id.0,
        &bundle,
    );
    if r != AddResult::Ok {
        return Err(call_error(
            CODE_INTERNAL,
            Some(&format!("token of the invitation rejected: {}", r.code())),
        ));
    }
    Ok(Answer {
        root_id: root_id.clone(),
        bundle,
        devices: devices_arg(a.get(2)),
    })
}

/// Keeps the token of the answer in `held/` with `.root` and `.from`, and A as an own device if the
/// invitation is for one; `first`: this node comes into the network through it (2.6); `follow`: whoever
/// it followed before. Returns its ref.
fn keep_answer(
    n: &NodeSetup,
    x: &InviteShared,
    inv: &Invite,
    got: &Answer,
    first: bool,
    follow: bool,
) -> Result<Vec<u8>, CallError> {
    let internal = |e: std::io::Error| call_error(CODE_INTERNAL, Some(&e.to_string()));
    let device = inv.flags & INVITE_DEVICE != 0;
    let r = {
        // locked until `.from` is written: of two invitations accepted at the same time only one
        // counts
        let mut todo = x.key_todo.lock().unwrap();
        let key = follow || (first && !follows_another(n, &inv.peer_id));
        // a node that others came in through never becomes a guest, also not of one it follows
        // already
        let guest = key && !todo.founder && (!device || inv.flags & INVITE_GUEST != 0);
        let from = HeldFrom {
            peer: inv.peer_id.clone(),
            at: now_s(),
            devices: got.devices.clone(),
            lost: Vec::new(),
            key,
            guest,
            settled: true,
            inviter: None,
            back: None,
        };
        let r = {
            let mut node = x.node.lock().unwrap();
            crate::node::save_held_from(&x.path, &crate::token_ref(&got.bundle.token), &from)
                .and_then(|()| keep_foreign_token(&x.path, &mut node, &got.root_id, &got.bundle))
                .map_err(internal)?
        };
        if key {
            follow_only(n, &inv.peer_id).map_err(internal)?;
        }
        todo.guest |= guest;
        save_key_todo(&x.dir, &todo).map_err(internal)?;
        r
    };
    if device {
        {
            let _g = x.lock.lock().unwrap();
            let pq_key = got.bundle.root_pq_key.clone();
            add_device(x, &inv.peer_id.0, &got.root_id, pq_key)?;
        }
        // with an own device this node is none that comes into a network through somebody else
        // (2.6); not under the invitation lock, which comes after that of the list
        note_founder(&x.dir, &mut x.key_todo.lock().unwrap()).map_err(internal)?;
    }
    refresh_known_peers(x);
    Ok(r)
}

/// Accepts an invitation (EL9, EL14–EL16): dials A, calls `$invite` with the code (with the
/// bit mutual and `back_groups` also with a counter-token), checks the token (precheck,
/// signature with the key from the root ID, seal in profile `pq`, holder = own peer ID) and
/// keeps it in `held/` with `held/<token-ref>.root`. Errors of A come back unchanged (`403
/// invite`, `429`, `404`); whenever accepting fails, also after an answer that is not valid, a new
/// counter-token is revoked again (PLANUNG IW9). `as_device`: take the inviting node as an own device
/// (EL23). That is for the caller to decide, not for the invitation: it may use all groups here from
/// then on and report other devices as lost (PLANUNG IW5). `follow`: from now on this node takes the
/// key of the network from A, whoever it followed before (2.6, PLANUNG NS5).
pub async fn accept_invite_with(
    n: &NodeSetup,
    dial: &InviteDial,
    text: &str,
    back_groups: Option<Vec<String>>,
    as_device: bool,
    follow: bool,
) -> Result<InviteAccepted, CallError> {
    let x = invite_shared(n);
    let inv = parse_invite(text).map_err(|e| bad(&e.to_string()))?;
    let other = || bad("invitation for another network");
    let renews = || match follow && n.key_todo.lock().unwrap().founder {
        true => Err(bad(
            "this node renews the network key itself, it follows nobody",
        )),
        false => Ok(()),
    };
    renews()?;
    // whoever followed somebody who is gone may have missed the newer keys: then the handshake
    // decides
    let accepted = keys_now(&x.keys).accept;
    let missed = inv.net.as_ref().is_some_and(|k| !accepted.contains(k));
    if missed && !follow && !is_orphan(n) {
        return Err(other());
    }
    // an own device sends its root with all own invite.groups (EL23, PLANUNG IG1)
    let device = inv.flags & INVITE_DEVICE != 0;
    if device && !as_device {
        return Err(bad(
            "an invitation for an own device: accept it only with device",
        ));
    }
    if !device && as_device {
        return Err(bad("not an invitation for an own device"));
    }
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
            if missed {
                return other();
            }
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
    renews()?;
    let first = follows_inviter(n, &inv.peer_id)?;
    let mut args = vec![Value::Bytes(inv.code.clone())];
    let mut back = None;
    let mut unkept = Unkept {
        x: &x,
        record: None,
    };
    if let Some(g) = back_groups.filter(|_| inv.flags & INVITE_MUTUAL != 0) {
        let (r, fresh) = {
            let _g = x.lock.lock().unwrap();
            back_token(&x, &inv.peer_id, &g, device)?
        };
        let (v, bundle) = back_bundle(&x, &r, &inv.peer_id);
        args.push(v);
        back = Some(bundle);
        unkept.record = fresh.then_some(r);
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
    let got = answer_of(&x, &answer?)?;
    let token_ref = keep_answer(n, &x, &inv, &got, first, follow)?;
    unkept.record = None;
    // other connections to A may be there already, e.g. a direct one (PLANUNG CI45)
    let others: Vec<RpcConn> = {
        let node = x.node.lock().unwrap();
        crate::held_watch::present_held(&x.path, &node, &got.bundle, Some(&conn));
        let open = node.conns.as_ref().map(|conns| conns()).unwrap_or_default();
        open.into_iter()
            .filter(|c| c.peer.as_ref() == Some(&inv.peer_id))
            .collect()
    };
    if let Some(b) = &back {
        // A may call at once: the counter-token counts as presented by A (EL15, IC4)
        let added = add_token(&mut x.access.authorizer.lock().unwrap(), &inv.peer_id.0, b);
        if added == AddResult::Ok {
            let _ = store_put(&mut x.access.store.lock().unwrap(), b);
        }
        admit_if_tokens(&conn);
        others.iter().for_each(admit_if_tokens);
    }
    let c = conn.clone();
    tokio::spawn(async move { fetch_tokens(&c).await }); // it shows its own only now
    // only now does this node follow the one that invited it (2.6)
    if let Some(h) = x.key_hooks.get() {
        (h.accepted)(&conn);
    }
    Ok(InviteAccepted {
        conn,
        peer: inv.peer_id,
        root_id: got.root_id,
        token_ref,
        bundle: got.bundle,
        back: back.is_some(),
        device,
        devices: got.devices,
    })
}
