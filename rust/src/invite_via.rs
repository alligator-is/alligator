//! Renewing at another own device (EL24, PLANUNG IG5, IW1): this node renews for a token of the
//! invitation root of another own device and names in the new one the devices on whose word it rests.

use crate::audit::{audit, now_ms};
use crate::authorizer::{TokenBundle, datalog_time, token_here};
use crate::identity::{PeerId, parse_peer_id};
use crate::invite::{INVITE_CODE_LEN, invite_code_hash};
use crate::invite_devices::load_invite_devices;
use crate::invite_records::{
    InviteRecord, InviteRedemption, MAX_INVITE_DEVICES, load_invite_records, save_invite_record,
};
use crate::invite_redeem::{InviteShared, groups_now, with_root_key};
use crate::invite_renew::{invite_renew_due, redemption_of, renew_redemption};
use crate::invites::{INVITE_VALID_S, InviteGrant, from_hex, issue_invite_token};
use crate::issue::{TokenInfo, inspect_token, token_expiry};
use crate::rpc::{CODE_FORBIDDEN, CODE_INTERNAL, CallError, call_error};

/// Different renewals for one caller and one own device: with other groups or another validity.
pub(crate) const MAX_VIA_RECORDS: usize = 8;

/// What a token of an own device says for its renewal at another one: its expiry, how long it was
/// issued for, and the devices on whose word it rests.
struct DeviceGrant {
    expires: u64,
    valid_s: u64,
    via: Vec<Vec<u8>>,
}

/// The texts between `head` and `)` in the code of a block.
fn facts<'a>(code: &'a str, head: &'a str) -> impl Iterator<Item = &'a str> {
    code.split(head)
        .skip(1)
        .filter_map(|x| x.split_once(')').map(|(v, _)| v))
}

/// Reads it from a token. `None`: it does not say how long it was issued for, or has a further block
/// or another check than exactly the expiry: what that forbids, the new token would allow.
fn device_grant(info: &TokenInfo) -> Option<DeviceGrant> {
    let [block] = info.blocks.as_slice() else {
        return None;
    };
    let code = block.code.as_str();
    let expires = token_expiry(info)?;
    let mut checks = code
        .lines()
        .map(str::trim)
        .filter(|l| ["check ", "reject "].iter().any(|k| l.starts_with(k)));
    let only = format!("check if time($t), $t < {};", datalog_time(expires));
    if checks.next() != Some(only.as_str()) || checks.next().is_some() {
        return None;
    }
    let expires = u64::try_from(expires).ok()?;
    let valid_s = facts(code, "valid_s(").next()?.parse().ok()?;
    if !(INVITE_VALID_S.1..=INVITE_VALID_S.2).contains(&valid_s) {
        return None;
    }
    let via = facts(code, "via(hex:")
        .map(|h| {
            let b = from_hex(h)?;
            parse_peer_id(&b).ok().map(|p| p.0)
        })
        .collect::<Option<Vec<_>>>()?;
    Some(DeviceGrant {
        expires,
        valid_s,
        via,
    })
}

/// Renewing for a token of another own device: the caller presented the token `r` of the invitation
/// root of an own device that is not lost, and it holds here now. It says how long it was issued for
/// (`valid_s`), and the new one from the own root gets no more than that: the groups it gives here, the
/// same validity, no other check. The record names the devices on whose word the token rests (`via`), so
/// that it goes when one of them is lost; the same caller gets it again. Under the invitation lock.
pub(crate) fn renew_for_device(
    x: &InviteShared,
    peer: &PeerId,
    r: &[u8],
    now: u64,
) -> Result<TokenBundle, CallError> {
    let none = || call_error(CODE_FORBIDDEN, Some("no redemption"));
    let internal = |e: String| call_error(CODE_INTERNAL, Some(&e));
    let root = x.root.as_ref().ok_or_else(none)?;
    let here = token_here(&x.access.authorizer.lock().unwrap(), &peer.0, r, now as i64);
    let (root_id, given) = here.ok_or_else(none)?;
    let mut own = load_invite_devices(&x.dir).devices;
    own.retain(|d| !d.lost);
    let dev = own.iter().find(|d| d.root_id == root_id).ok_or_else(none)?;
    let old = crate::access::store_get(&mut x.access.store.lock().unwrap(), r).ok_or_else(none)?;
    let info = inspect_token(&old.token, &root_id).map_err(|_| none())?;
    let g = device_grant(&info).ok_or_else(none)?;
    let mut via = vec![dev.peer.clone()];
    for p in g.via {
        if p == x.peer_id.0 || p == dev.peer {
            continue;
        }
        // of a device this node does not know it would not hear that it is lost
        if !own.iter().any(|d| d.peer == p) {
            return Err(none());
        }
        via.push(p);
    }
    let groups = groups_now(x, &given);
    if via.len() > MAX_INVITE_DEVICES || groups.is_empty() {
        return Err(none());
    }
    if !invite_renew_due(g.expires, g.valid_s, now) {
        return Err(call_error(CODE_FORBIDDEN, Some("not due")));
    }
    let mut known = load_invite_records(&x.dir);
    known.retain(|r| r.via.contains(&dev.peer) && redemption_of(r, peer, now, None).is_some());
    // one that names fewer devices would stay when one of the others is lost
    let same = known.iter().position(|r| {
        r.valid_s == g.valid_s && r.groups == groups && via.iter().all(|p| r.via.contains(p))
    });
    if let Some(i) = same {
        return renew_redemption(x, known.swap_remove(i), peer, None, true, now);
    }
    if known.len() >= MAX_VIA_RECORDS {
        return Err(none());
    }
    let grant = InviteGrant {
        holder: peer.0.clone(),
        groups: groups.clone(),
        node: None,
        valid_s: g.valid_s,
        via: via.clone(),
    };
    let b = issue_invite_token(root, &grant, now).map_err(|e| internal(e.to_string()))?;
    // revoked in the meantime: nobody would revoke what is kept only now. The devices change only
    // under this lock
    if token_here(&x.access.authorizer.lock().unwrap(), &peer.0, r, now as i64).is_none() {
        return Err(none());
    }
    let mut code = [0u8; INVITE_CODE_LEN];
    getrandom::fill(&mut code).map_err(|e| internal(e.to_string()))?;
    let rec = InviteRecord {
        code_hash: invite_code_hash(&code).to_vec(),
        groups,
        uses: 0,
        expires: now,
        valid_s: g.valid_s,
        flags: 0,
        anywhere: true,
        created: now,
        label: None,
        net: None,
        redeemed: vec![InviteRedemption {
            peer: peer.0.clone(),
            time: now,
            until: now + g.valid_s,
            tokens: vec![(b.token.clone(), b.seal.clone())],
            groups: None,
        }],
        via,
    };
    save_invite_record(&x.dir, &rec).map_err(|e| internal(e.to_string()))?;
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
