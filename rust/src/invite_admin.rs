//! Admin API of the invitations (EL21): `admin.invites.*` and `admin.invites.accept`.

use crate::admin::AdminState;
use crate::cbor::Value;
use crate::config::InviteConfig;
use crate::invite::omitted_addrs;
use crate::invite_accept::{InviteDial, accept_invite_with};
use crate::invite_confirm::{confirm_method, pending_method};
use crate::invite_create::{
    InviteCreate, InviteHost, create_invite, invite_candidates, invite_info, t,
};
use crate::invite_devices::{
    DEVICE_OP_RENEWED, DEVICE_OP_REVOKE, admin_conns, admin_device_methods, invite_device_methods,
    sync_shared, tell_revoked,
};
use crate::invite_records::{
    InviteRecord, InviteRedemption, decode_invite_record, int, invite_record_done, is_invite_id,
    load_invite_records, uint,
};
use crate::invite_redeem::{InviteShared, invite_shared, revoke_redemptions, store_invite_record};
use crate::invite_regroup::{
    Regrouped, invite_changed_method, peer_id_arg, refresh_changed, regroup_arg,
    regroup_redemption, tell_changed,
};
use crate::invite_renew::invite_renew_method;
use crate::invites::{INVITE_DIR, bad, group_name};
use crate::issue::Root;
use crate::multiaddr::multiaddr_text;
use crate::node::NodeSetup;
use crate::node_keys::active_key;
use crate::rpc::CODE_UNREACHABLE;
use crate::rpc::{
    CODE_INTERNAL, CODE_NOT_FOUND, Call, CallError, RpcConn, ServiceMethod, call_error, handler,
};
use std::path::{Path, PathBuf};
use std::sync::Arc;

// ---------------------------------------------------------------------------
// Admin API (EL21)

/// IDs of `admin.invites.*` (PLANUNG EL21).
#[derive(Clone, Copy, Debug)]
pub struct AdminInviteIds {
    pub renew: u64,
    pub ls: u64,
    pub create: u64,
    pub remove: u64,
    pub revoke: u64,
    pub pending: u64,
    pub confirm: u64,
    pub accept: u64,
    pub root: u64,
    pub devices_revoke: u64,
    pub devices_lost: u64,
    pub invite_gone: u64,
    pub lost: u64,
    pub devices: u64,
    pub close: u64,
    pub regroup: u64,
    pub changed: u64,
}

/// The IDs from PLANUNG EL21.
pub const ADMIN_INVITE_IDS: AdminInviteIds = AdminInviteIds {
    renew: 66,
    ls: 67,
    create: 68,
    remove: 69,
    revoke: 70,
    pending: 71,
    confirm: 72,
    accept: 73,
    root: 74,
    devices_revoke: 75,
    devices_lost: 76,
    invite_gone: 77,
    lost: 78,
    devices: 79,
    close: 80,
    regroup: 97,
    changed: 98,
};

fn invite_create_arg(v: &Value) -> Result<InviteCreate, CallError> {
    let Value::Map(m) = v else {
        return Err(bad("argument must be a map"));
    };
    let mut c = InviteCreate::default();
    for (k, x) in m {
        let Value::Text(k) = k else {
            return Err(bad("args[0]: keys must be strings"));
        };
        let positive = || match uint(x) {
            Some(n) if n > 0 => Ok(n),
            _ => Err(bad(&format!("args[0].{k}: positive uint"))),
        };
        let boolean = || match x {
            Value::Bool(b) => Ok(*b),
            _ => Err(bad(&format!("args[0].{k}: bool"))),
        };
        match k.as_str() {
            "groups" => {
                let Value::Array(list) = x else {
                    return Err(bad("args[0].groups: list"));
                };
                for (i, g) in list.iter().enumerate() {
                    match g {
                        Value::Text(s) if group_name(s) => c.groups.push(s.clone()),
                        _ => {
                            return Err(bad(&format!(
                                "args[0].groups[{i}]: not a valid group name"
                            )));
                        }
                    }
                }
            }
            "uses" => c.uses = Some(positive()?),
            "expiresS" => c.expires_s = Some(positive()?),
            "validS" => c.valid_s = Some(positive()?),
            "confirm" => c.confirm = Some(boolean()?),
            "mutual" => c.mutual = boolean()?,
            "device" => c.device = boolean()?,
            "net" => c.net = boolean()?,
            "anywhere" => c.anywhere = Some(boolean()?),
            "label" => match x {
                Value::Text(s) => c.label = s.clone(),
                _ => return Err(bad("args[0].label: string")),
            },
            _ => return Err(bad(&format!("args[0].{k}: unknown"))),
        }
    }
    Ok(c)
}

pub(crate) struct Ctx {
    pub(crate) dir: PathBuf,
    config: Option<InviteConfig>,
    root: Option<Root>,
    peer_id: Vec<u8>,
    pub(crate) admin: Arc<AdminState>,
    pub(crate) shared: InviteShared,
}

pub(crate) fn now_s() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

pub(crate) fn args(c: &Call, n: usize, usage: &str) -> Result<(), CallError> {
    if c.args.len() == n {
        Ok(())
    } else {
        Err(bad(usage))
    }
}

fn invites_ls(x: &Ctx, c: &Call) -> Result<Value, CallError> {
    args(c, 0, "[]")?;
    let now = now_s();
    let mut out = Vec::new();
    for r in load_invite_records(&x.dir) {
        if invite_record_done(&r, now) {
            let _ = std::fs::remove_file(x.dir.join(INVITE_DIR).join(r.id()));
        } else {
            out.push(invite_info(&r));
        }
    }
    Ok(Value::Array(out))
}

fn invites_create(x: &Ctx, c: &Call) -> Result<Value, CallError> {
    args(c, 1, "[{groups, ? uses, ? expiresS, ? validS, …}]")?;
    let ic = invite_create_arg(&c.args[0])?;
    let host = InviteHost {
        dir: &x.dir,
        config: x.config.as_ref(),
        peer_id: &x.peer_id,
        app_key: &active_key(&x.shared.keys),
    };
    let candidates = invite_candidates(&x.admin);
    let (r, text) = create_invite(&host, &candidates, &ic, now_s(), None)?;
    let mut res = vec![
        (t("id"), t(&r.id())),
        (t("text"), t(&text)),
        (t("expires"), int(r.expires)),
    ];
    let omitted: Vec<Value> = omitted_addrs(&text, &candidates)
        .unwrap_or_default()
        .iter()
        .filter_map(|a| multiaddr_text(a).ok())
        .map(|a| t(&a))
        .collect();
    if !omitted.is_empty() {
        res.push((t("omitted"), Value::Array(omitted)));
    }
    Ok(Value::Map(res))
}

/// Reads `invites/<id>` for an admin method: 400 for a bad ID, 404 if missing; `None` for
/// a record that cannot be read.
fn record_arg(dir: &Path, v: &Value) -> Result<(PathBuf, Option<InviteRecord>), CallError> {
    let id = match v {
        Value::Text(s) if is_invite_id(s) => s.clone(),
        _ => return Err(bad("id must be 16 lowercase hex characters")),
    };
    let path = dir.join(INVITE_DIR).join(&id);
    let Ok(b) = std::fs::read(&path) else {
        return Err(call_error(CODE_NOT_FOUND, Some("unknown invitation")));
    };
    Ok((path, decode_invite_record(&b)))
}

fn invites_remove(x: &Ctx, c: &Call) -> Result<Value, CallError> {
    args(c, 1, "[id]")?;
    let (path, r) = record_arg(&x.dir, &c.args[0])?;
    if let Some(r) = r {
        let now = now_s();
        if r.redeemed.iter().any(|x| x.until > now) {
            return Err(bad("redeemed: close or revoke it instead"));
        }
    }
    std::fs::remove_file(&path).map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
    Ok(Value::Null)
}

fn invites_close(x: &Ctx, c: &Call) -> Result<Value, CallError> {
    args(c, 1, "[id]")?;
    let (_, r) = record_arg(&x.dir, &c.args[0])?;
    let mut r = r.ok_or_else(|| bad("invalid invite record"))?;
    r.uses = 0;
    store_invite_record(&x.dir, &r)?;
    Ok(Value::Null)
}

pub(crate) fn invites_revoke(x: &Ctx, c: &Call) -> Result<Value, CallError> {
    if c.args.is_empty() || c.args.len() > 2 {
        return Err(bad("[id, ? peer-id]"));
    }
    let (_, r) = record_arg(&x.dir, &c.args[0])?;
    let peer = match c.args.get(1) {
        None => None,
        Some(p) => Some(peer_id_arg(p)?.0),
    };
    let Some(mut r) = r else {
        return Err(bad("invalid invite record"));
    };
    let of = |d: &InviteRedemption| peer.as_ref().is_none_or(|p| d.peer == *p);
    if peer.is_some() && !r.redeemed.iter().any(of) {
        return Err(call_error(
            CODE_NOT_FOUND,
            Some("peer did not redeem this invitation"),
        ));
    }
    let peers: Vec<Vec<u8>> = r
        .redeemed
        .iter()
        .filter(|d| of(d))
        .map(|d| d.peer.clone())
        .collect();
    let count = revoke_redemptions(&x.shared, &mut r, &of)?;
    // also if nobody has redeemed it yet
    r.uses = 0;
    store_invite_record(&x.dir, &r)?;
    refresh_changed(&x.shared);
    tell_revoked(&x.shared, &peers, DEVICE_OP_REVOKE)?;
    Ok(int(count))
}

/// `admin.invites.regroup [id, peer-id, [1*4 group]]` (SPEC 2, PLANUNG GR1). If a group is taken away, what the
/// other own devices renewed for the peer still has it: a message is queued for them.
fn invites_regroup(x: &Ctx, c: &Call, conns: &[RpcConn]) -> Result<Regrouped, CallError> {
    args(c, 3, "[id, peer-id, [1*4 group]]")?;
    let (_, r) = record_arg(&x.dir, &c.args[0])?;
    let peer = peer_id_arg(&c.args[1])?;
    let groups = regroup_arg(&x.shared, &c.args[2])?;
    let r = r.ok_or_else(|| bad("invalid invite record"))?;
    let done = regroup_redemption(&x.shared, r, &peer, groups, conns)?;
    if done.taken {
        tell_revoked(&x.shared, &[peer.0], DEVICE_OP_RENEWED)?;
    }
    Ok(done)
}

/// [`invites_regroup`], then the peer hears that a new token waits, and the other own devices of their message.
fn regroup_method(x: &Arc<Ctx>, id: u64) -> ServiceMethod {
    let x = x.clone();
    ServiceMethod {
        name: "admin.invites.regroup".into(),
        id,
        handler: handler(move |c: Call| {
            let x = x.clone();
            async move {
                let conns = admin_conns(&x.admin);
                let done = {
                    let _g = x.shared.lock.lock().unwrap();
                    invites_regroup(&x, &c, &conns)?
                };
                if done.changed {
                    let its = |p: &RpcConn| {
                        let p = p.peer.as_ref();
                        p.is_some_and(|p| c.args[1] == Value::Bytes(p.0.clone()))
                    };
                    let to: Vec<RpcConn> = conns.iter().filter(|p| its(p)).cloned().collect();
                    tell_changed(&x.shared, &to);
                }
                if done.taken {
                    sync_shared(&x.shared, &conns).await;
                }
                Ok(int(done.count))
            }
        }),
        describe: crate::schema::admin_describe("admin.invites.regroup"),
    }
}

fn invites_root(x: &Ctx, c: &Call) -> Result<Value, CallError> {
    args(c, 0, "[]")?;
    let Some(r) = &x.root else {
        return Err(bad("invitations are off (no invite in node.json)"));
    };
    let mut out = vec![Value::Bytes(r.root_id.clone())];
    if let Some(m) = &r.mldsa {
        out.push(Value::Bytes(m.public_key.clone()));
    }
    Ok(Value::Array(out))
}

/// `admin.invites.ls`, `.create`, `.remove`, `.close`, `.revoke`, `.accept` and `.root` of a node
/// from node.json. `dial` is the node's own dialing (D4) for `.accept`; without it `.accept`
/// gives 503.
pub fn admin_invite_methods(
    n: &Arc<NodeSetup>,
    s: &Arc<AdminState>,
    ids: AdminInviteIds,
    dial: Option<InviteDial>,
) -> Vec<ServiceMethod> {
    let x = Arc::new(Ctx {
        dir: n.path.parent().map(Path::to_path_buf).unwrap_or_default(),
        config: n.invite.clone(),
        root: n.invite_root.clone(),
        peer_id: n.identity.peer_id.0.clone(),
        admin: s.clone(),
        shared: invite_shared(n),
    });
    let method = |name: &str, id: u64, f: fn(&Ctx, &Call) -> Result<Value, CallError>| {
        let x = x.clone();
        ServiceMethod {
            name: name.into(),
            id,
            handler: handler(move |c: Call| {
                let x = x.clone();
                async move {
                    let _g = x.shared.lock.lock().unwrap();
                    f(&x, &c)
                }
            }),
            describe: crate::schema::admin_describe(name),
        }
    };
    let mut out = vec![
        method("admin.invites.ls", ids.ls, invites_ls),
        method("admin.invites.create", ids.create, invites_create),
        method("admin.invites.remove", ids.remove, invites_remove),
        method("admin.invites.close", ids.close, invites_close),
        regroup_method(&x, ids.regroup),
        invite_changed_method(n, ids.changed),
        pending_method(x.shared.waiting.clone(), ids.pending),
        confirm_method(x.shared.waiting.clone(), ids.confirm),
        accept_method(n.clone(), ids.accept, dial),
        method("admin.invites.root", ids.root, invites_root),
    ];
    // node.invite.renew only on nodes with invite (EL17)
    if n.invite.is_some() && n.invite_root.is_some() {
        out.push(invite_renew_method(n, ids.renew));
    }
    out.extend(invite_device_methods(n, &ids));
    out.extend(admin_device_methods(&x, &ids));
    out
}

/// `admin.invites.accept [invite-text, ? back-groups / null, ? device, ? follow]` (EL21, PLANUNG IW5); without
/// the lock: dialing reads the own tokens.
fn accept_method(n: Arc<NodeSetup>, id: u64, dial: Option<InviteDial>) -> ServiceMethod {
    ServiceMethod {
        name: "admin.invites.accept".into(),
        id,
        handler: handler(move |c: Call| {
            let (n, dial) = (n.clone(), dial.clone());
            async move {
                if c.args.is_empty() || c.args.len() > 4 {
                    return Err(bad(
                        "[invite-text, ? back-groups / null, ? device, ? follow]",
                    ));
                }
                let Value::Text(text) = &c.args[0] else {
                    return Err(bad("invite-text must be tstr"));
                };
                let back = match c.args.get(1) {
                    None | Some(Value::Null) => None,
                    Some(Value::Array(a)) => {
                        let names: Vec<String> = a
                            .iter()
                            .filter_map(|g| match g {
                                Value::Text(s) if group_name(s) => Some(s.clone()),
                                _ => None,
                            })
                            .collect();
                        if names.len() != a.len() {
                            return Err(bad("back-groups must be a list of group names"));
                        }
                        Some(names)
                    }
                    Some(_) => return Err(bad("back-groups must be a list of group names")),
                };
                let device = match c.args.get(2) {
                    None => false,
                    Some(Value::Bool(b)) => *b,
                    Some(_) => return Err(bad("device must be bool")),
                };
                let follow = match c.args.get(3) {
                    None => false,
                    Some(Value::Bool(b)) => *b,
                    Some(_) => return Err(bad("follow must be bool")),
                };
                let Some(dial) = dial else {
                    return Err(call_error(CODE_UNREACHABLE, Some("node cannot dial")));
                };
                let r = accept_invite_with(&n, &dial, text, back, device, follow).await?;
                Ok(Value::Map(vec![
                    (t("peer"), Value::Bytes(r.peer.0)),
                    (t("root"), Value::Bytes(r.root_id)),
                    (t("ref"), Value::Bytes(r.token_ref)),
                    (t("back"), Value::Bool(r.back)),
                    (t("device"), Value::Bool(r.device)),
                ]))
            }
        }),
        describe: crate::schema::admin_describe("admin.invites.accept"),
    }
}
