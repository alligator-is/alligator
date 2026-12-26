//! Own devices (EL23–EL25, step 4c.6b): the device list, revocation, loss and sync.

use crate::admin::AdminState;
use crate::audit::{audit, now_ms};
use crate::authorizer::TokenBundle;
use crate::cbor::{Value, decode_value, encode_value};
use crate::identity::PeerId;
use crate::identity::parse_peer_id;
use crate::invite::{INVITE_CODE_LEN, INVITE_RENEWED, invite_code_hash};
use crate::invite_admin::{AdminInviteIds, Ctx, args, invites_revoke};
use crate::invite_create::t;
use crate::invite_records::{
    InviteRecord, InviteRedemption, int, load_invite_records, save_invite_record, uint,
};
use crate::invite_redeem::{
    InviteShared, forget_device_renewals, invite_shared, revoke_redemptions, store_invite_record,
};
use crate::invite_renew::invite_renew_due;
use crate::invites::{INVITE_DIR, INVITE_VALID_S, InviteGrant, bad, issue_invite_token};
use crate::node::{NodeSetup, write_atomic};
use crate::rpc::{CODE_FORBIDDEN, CODE_TOO_MANY, RpcConn, invoke};
use crate::rpc::{
    CODE_INTERNAL, CODE_NOT_FOUND, Call, CallError, ServiceMethod, call_error, handler,
};
use std::path::Path;
use std::sync::Arc;

// ---------------------------------------------------------------------------
// Own devices (EL23–EL25, step 4c.6b)

/// File of the own devices next to the records: `invites/devices` (PLANUNG IG2).
pub const INVITE_DEVICES_FILE: &str = "devices";
/// Waiting messages to an own device (IG10): revoke a contact, report a lost device.
pub const DEVICE_OP_REVOKE: u64 = 0;
/// Waiting message: report a lost device to the other own devices.
pub const DEVICE_OP_LOST: u64 = 1;
/// IDs of the methods between own devices and to contacts (EL21).
pub const METHOD_DEVICES_REVOKE: u64 = 75;
/// `node.devices.lost [peer-id]`: tells the other own devices that a device is lost.
pub const METHOD_DEVICES_LOST: u64 = 76;
/// `node.invite.gone [peer-id]`: tells a contact that a device of its inviting node is
/// lost, so it revokes its redemptions of that device.
pub const METHOD_INVITE_GONE: u64 = 77;

/// An own device: its peer ID, its invitation root, lost, and what it still has to learn.
#[derive(Clone, Debug, PartialEq)]
pub struct OwnDevice {
    pub peer: Vec<u8>,
    pub root_id: Vec<u8>,
    pub lost: bool,
    pub todo: Vec<(u64, Vec<u8>)>,
}

/// `invites/devices`: own devices and the reports to contacts still to deliver
/// (`[contact, lost]`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct InviteDevices {
    pub devices: Vec<OwnDevice>,
    pub gone: Vec<(Vec<u8>, Vec<u8>)>,
}

/// `[[* [peer-id, root-id, lost, [* [op, peer-id]]]], [* [contact, lost]]]` (Appendix C).
pub fn encode_invite_devices(d: &InviteDevices) -> Vec<u8> {
    let devs = d
        .devices
        .iter()
        .map(|x| {
            Value::Array(vec![
                Value::Bytes(x.peer.clone()),
                Value::Bytes(x.root_id.clone()),
                Value::Bool(x.lost),
                Value::Array(
                    x.todo
                        .iter()
                        .map(|(op, p)| Value::Array(vec![int(*op), Value::Bytes(p.clone())]))
                        .collect(),
                ),
            ])
        })
        .collect();
    let gone = d
        .gone
        .iter()
        .map(|(c, l)| Value::Array(vec![Value::Bytes(c.clone()), Value::Bytes(l.clone())]))
        .collect();
    encode_value(&Value::Array(vec![Value::Array(devs), Value::Array(gone)])).unwrap_or_default()
}

/// Reads `invites/devices`; `None` if it is broken.
pub fn decode_invite_devices(b: &[u8]) -> Option<InviteDevices> {
    let Value::Array(top) = decode_value(b).ok()? else {
        return None;
    };
    let [Value::Array(devs), Value::Array(gone)] = top.as_slice() else {
        return None;
    };
    let mut d = InviteDevices::default();
    for e in devs {
        let Value::Array(a) = e else { return None };
        let [
            Value::Bytes(peer),
            Value::Bytes(root),
            Value::Bool(lost),
            Value::Array(todo),
        ] = a.as_slice()
        else {
            return None;
        };
        let mut x = OwnDevice {
            peer: peer.clone(),
            root_id: root.clone(),
            lost: *lost,
            todo: Vec::new(),
        };
        for t in todo {
            let Value::Array(ta) = t else { return None };
            let [op, Value::Bytes(p)] = ta.as_slice() else {
                return None;
            };
            let op = uint(op).filter(|o| *o <= DEVICE_OP_LOST)?;
            x.todo.push((op, p.clone()));
        }
        d.devices.push(x);
    }
    for g in gone {
        let Value::Array(a) = g else { return None };
        let [Value::Bytes(c), Value::Bytes(l)] = a.as_slice() else {
            return None;
        };
        d.gone.push((c.clone(), l.clone()));
    }
    Some(d)
}

/// Reads `invites/devices`; missing = none, `None` if it is there but cannot be read.
pub fn read_invite_devices(dir: &Path) -> Option<InviteDevices> {
    match std::fs::read(dir.join(INVITE_DIR).join(INVITE_DEVICES_FILE)) {
        Ok(b) => decode_invite_devices(&b),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(InviteDevices::default()),
        Err(_) => None,
    }
}

/// Reads `invites/devices`; missing or broken = none.
pub fn load_invite_devices(dir: &Path) -> InviteDevices {
    read_invite_devices(dir).unwrap_or_default()
}

/// [`read_invite_devices`] before a change: a list that cannot be read must not be replaced by an
/// empty one, it names the lost devices.
fn devices_to_change(x: &InviteShared) -> Result<InviteDevices, CallError> {
    read_invite_devices(&x.dir).ok_or_else(devices_unreadable)
}

pub(crate) fn devices_unreadable() -> CallError {
    call_error(CODE_INTERNAL, Some("invites/devices cannot be read"))
}

/// Writes `invites/devices`.
pub fn save_invite_devices(dir: &Path, d: &InviteDevices) -> Result<(), CallError> {
    write_atomic(
        &dir.join(INVITE_DIR).join(INVITE_DEVICES_FILE),
        &encode_invite_devices(d),
    )
    .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))
}

/// Own devices that are not lost, without `except` (EL23: `devices` in results).
pub fn own_devices(dir: &Path, except: Option<&[u8]>) -> Vec<Vec<u8>> {
    load_invite_devices(dir)
        .devices
        .into_iter()
        .filter(|x| !x.lost && except != Some(x.peer.as_slice()))
        .map(|x| x.peer)
        .collect()
}

/// The inviting node and its own devices from a `.from`, without the lost ones (IG9).
pub(crate) fn from_group(f: &crate::node::HeldFrom) -> Vec<PeerId> {
    std::iter::once(&f.peer)
        .chain(&f.devices)
        .filter(|p| !f.lost.contains(p))
        .cloned()
        .collect()
}

/// The own tokens for a connection to `peer` (SPEC 8.7, PLANUNG EL26): first those of an
/// invitation whose inviting node or one of its own devices is `peer` (`held/<ref>.from`),
/// then those without such a binding, never one bound only to other nodes; at most 8 (the
/// HELLO has room for 8 refs, 4). The HELLO, `$token` and `$present` use the same choice.
pub fn held_for(setup: &NodeSetup, peer: &PeerId) -> Vec<TokenBundle> {
    let held = setup.admin.lock().unwrap().held.clone();
    held_for_in(&setup.path, &held, peer)
}

/// `held_for` over a list of own tokens; `path` is that of `node.json` (for `held/`).
pub fn held_for_in(path: &Path, held: &[TokenBundle], peer: &PeerId) -> Vec<TokenBundle> {
    let mut mine = Vec::new();
    let mut open = Vec::new();
    for b in held {
        match crate::node::load_held_from(path, &crate::authorizer::token_ref(&b.token)) {
            None => open.push(b.clone()),
            Some(f) if from_group(&f).contains(peer) => mine.push(b.clone()),
            Some(_) => {} // bound only to other nodes
        }
    }
    mine.extend(open);
    mine.truncate(crate::hello::HELLO_TOKEN_SLOTS);
    mine
}

/// `held_for` as `RpcConfig::tokens_for` and for the dialing of the node: it reads the own
/// tokens as they are at the time of the call (8.7, PLANUNG EL26).
pub fn held_for_fn(setup: &NodeSetup) -> crate::rpc::TokensFor {
    let (path, node) = (setup.path.clone(), setup.admin.clone());
    Arc::new(move |peer| {
        let held = node.lock().unwrap().held.clone();
        held_for_in(&path, &held, peer)
    })
}

/// Peers admitted without a token (PLANUNG IG9): own devices that are not lost and, for
/// every own token of an invitation, the inviting node with its own devices. They get no
/// rights by this.
pub fn refresh_known_peers(x: &InviteShared) {
    let mut known: std::collections::HashSet<Vec<u8>> = load_invite_devices(&x.dir)
        .devices
        .into_iter()
        .filter(|d| !d.lost)
        .map(|d| d.peer)
        .collect();
    let held = x.node.lock().unwrap().held.clone();
    for b in held {
        let r = crate::authorizer::token_ref(&b.token);
        if let Some(f) = crate::node::load_held_from(&x.path, &r) {
            known.extend(from_group(&f).into_iter().map(|p| p.0));
        }
    }
    *x.access.known.lock().unwrap() = known;
}

/// Takes another node as an own device (EL23, PLANUNG IG2): its invitation root goes into
/// `roots` with the own `invite.groups` as scope, the device into `invites/devices`. Under
/// the invitation lock.
pub(crate) fn add_device(
    x: &InviteShared,
    peer: &[u8],
    root_id: &[u8],
    pq_key: Option<Vec<u8>>,
) -> Result<(), CallError> {
    let ok = crate::admin_write::add_node_root(
        &x.path,
        &x.access,
        &x.revocations,
        &mut x.node.lock().unwrap(),
        root_id,
        pq_key,
        Some(crate::config::RootScope {
            prefixes: vec![],
            groups: x.groups.clone(),
        }),
    )?;
    if !ok {
        return Err(call_error(
            CODE_INTERNAL,
            Some("device root does not match the profile"),
        ));
    }
    let mut d = devices_to_change(x)?;
    match d.devices.iter_mut().find(|e| e.peer == peer) {
        Some(e) => {
            e.root_id = root_id.to_vec();
            e.lost = false;
        }
        None => d.devices.push(OwnDevice {
            peer: peer.to_vec(),
            root_id: root_id.to_vec(),
            lost: false,
            todo: Vec::new(),
        }),
    }
    save_invite_devices(&x.dir, &d)?;
    refresh_known_peers(x);
    audit(
        &mut x.audit.lock().unwrap(),
        "invite",
        Some(peer),
        None,
        "device",
        now_ms(),
    );
    Ok(())
}

/// `devices` of a result: a list of peer IDs; otherwise none.
pub(crate) fn devices_arg(v: Option<&Value>) -> Vec<PeerId> {
    let Some(Value::Array(a)) = v else {
        return Vec::new();
    };
    a.iter()
        .filter_map(|p| match p {
            Value::Bytes(b) => parse_peer_id(b).ok(),
            _ => None,
        })
        .collect()
}

fn peer_arg(args: &[Value]) -> Result<Vec<u8>, CallError> {
    let [Value::Bytes(p)] = args else {
        return Err(bad("[peer-id]"));
    };
    parse_peer_id(p).map_err(|_| bad("not a valid peer ID"))?;
    Ok(p.clone())
}

/// The caller must be an own device that is not lost (EL24, EL25).
fn own_device_caller(x: &InviteShared, peer: Option<&PeerId>) -> Result<(), CallError> {
    let ok = peer.is_some_and(|p| {
        load_invite_devices(&x.dir)
            .devices
            .iter()
            .any(|d| !d.lost && d.peer == p.0)
    });
    if ok {
        Ok(())
    } else {
        Err(call_error(CODE_FORBIDDEN, Some("not an own device")))
    }
}

/// Renewing for a token of another own device (EL24, PLANUNG IG5): the caller presented the
/// token `r` of the invitation root of an own device that is not lost; it is due when at
/// most a third of the longest validity (90 days) is left. The new token comes from the own
/// root with the token's groups inside the own `invite.groups`, anywhere and 90 days, in a
/// record of its own (uses 0, the code never shown, flag `INVITE_RENEWED`). It is given on the
/// word of that device: if one of the own devices is lost, it goes (`lose_device`). Under the
/// invitation lock.
pub(crate) fn renew_for_device(
    x: &InviteShared,
    peer: &PeerId,
    r: &[u8],
    now: u64,
) -> Result<TokenBundle, CallError> {
    let none = || call_error(CODE_FORBIDDEN, Some("no redemption"));
    let root = x.root.as_ref().ok_or_else(none)?;
    let root_id =
        crate::authorizer::peer_token_root(&x.access.authorizer.lock().unwrap(), &peer.0, r)
            .ok_or_else(none)?;
    if !load_invite_devices(&x.dir)
        .devices
        .iter()
        .any(|d| !d.lost && d.root_id == root_id)
    {
        return Err(none());
    }
    let old = crate::access::store_get(&mut x.access.store.lock().unwrap(), r).ok_or_else(none)?;
    let info = crate::issue::inspect_token(&old.token, &root_id).map_err(|_| none())?;
    let e = crate::issue::token_expiry(&info)
        .and_then(|e| u64::try_from(e).ok())
        .ok_or_else(none)?;
    if !invite_renew_due(e, INVITE_VALID_S.2, now) {
        return Err(call_error(CODE_FORBIDDEN, Some("not due")));
    }
    let code = &info.blocks.first().ok_or_else(none)?.code;
    let mut groups: Vec<String> = Vec::new();
    for part in code.split("group(\"").skip(1) {
        if let Some(g) = part.split('"').next()
            && x.groups.iter().any(|o| o == g)
            && !groups.iter().any(|o| o == g)
        {
            groups.push(g.to_string());
        }
    }
    if groups.is_empty() {
        return Err(none());
    }
    let valid_s = INVITE_VALID_S.0;
    let internal = |e: String| call_error(CODE_INTERNAL, Some(&e));
    let g = InviteGrant {
        holder: peer.0.clone(),
        groups: groups.clone(),
        node: None,
        valid_s,
    };
    let b = issue_invite_token(root, &g, now).map_err(|e| internal(e.to_string()))?;
    let mut c = [0u8; INVITE_CODE_LEN];
    getrandom::fill(&mut c).map_err(|e| internal(e.to_string()))?;
    let rec = InviteRecord {
        code_hash: invite_code_hash(&c).to_vec(),
        groups,
        uses: 0,
        expires: now,
        valid_s,
        flags: INVITE_RENEWED,
        anywhere: true,
        created: now,
        label: None,
        net: None,
        redeemed: vec![InviteRedemption {
            peer: peer.0.clone(),
            time: now,
            until: now + valid_s,
            tokens: vec![(b.token.clone(), b.seal.clone())],
        }],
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
    Ok(TokenBundle {
        token: b.token,
        root_pq_key: b
            .seal
            .as_ref()
            .and(root.mldsa.as_ref())
            .map(|m| m.public_key.clone()),
        seal: b.seal,
    })
}

/// Revokes all redemptions of a peer; returns the number of revocation entries. Under the
/// invitation lock.
fn revoke_peer(x: &InviteShared, peer: &[u8]) -> Result<u64, CallError> {
    let mut revoked = 0;
    for mut r in load_invite_records(&x.dir) {
        if !r.redeemed.iter().any(|d| d.peer == peer) {
            continue;
        }
        revoked += revoke_redemptions(x, &mut r, &|d| d.peer == peer)?;
        store_invite_record(&x.dir, &r)?;
    }
    Ok(revoked)
}

/// A device is lost (EL25, PLANUNG IG7): (1) its root leaves `roots` and own tokens of it
/// leave `held/`, it is marked lost; (2) with `tell_devices` the other own devices get
/// `node.devices.lost` (waiting until reachable); (3) the own tokens for it are revoked, and
/// so is every token this node gave for a token of another own device (EL24): a thief with the
/// device could have asked for them, for a key pair of its own, and nobody knows for which.
/// Every own device does that when it hears of the loss, so a token got from one of them with
/// such a token goes as well; (4) every contact gets `node.invite.gone`, also those whose
/// tokens went in (3): they need a new invitation. Returns the number of revocation entries.
/// Under the invitation lock.
fn lose_device(x: &InviteShared, peer: &[u8], tell_devices: bool) -> Result<u64, CallError> {
    let mut d = devices_to_change(x)?;
    let Some(i) = d.devices.iter().position(|e| e.peer == peer && !e.lost) else {
        return Ok(0);
    };
    let root_id = d.devices[i].root_id.clone();
    d.devices[i].lost = true;
    d.devices[i].todo.clear();
    if tell_devices {
        for e in d.devices.iter_mut().filter(|e| !e.lost) {
            e.todo.push((DEVICE_OP_LOST, peer.to_vec()));
        }
    }
    save_invite_devices(&x.dir, &d)?;
    {
        let mut node = x.node.lock().unwrap();
        crate::admin_write::remove_node_root(
            &x.path,
            &x.access,
            &x.revocations,
            &mut node,
            &root_id,
        )?;
        for b in node.held.clone() {
            let r = crate::authorizer::token_ref(&b.token);
            if crate::node::load_held_root(&x.path, &r).is_some_and(|o| o == root_id) {
                crate::node::remove_held(&x.path, &mut node, &r);
            }
        }
    }
    let revoked = revoke_peer(x, peer)?;
    let (renewed, renewals) = forget_device_renewals(x)?;
    let mut d = devices_to_change(x)?;
    let mut contacts: Vec<Vec<u8>> = Vec::new();
    // who had renewed here is in no record any more, and hears of the loss like the other contacts
    let records = load_invite_records(&x.dir);
    let redeemed = records.into_iter().flat_map(|r| r.redeemed);
    for p in redeemed.map(|e| e.peer).chain(renewed.iter().cloned()) {
        if p != x.peer_id.0 && !d.devices.iter().any(|o| o.peer == p) && !contacts.contains(&p) {
            contacts.push(p);
        }
    }
    for c in contacts {
        if !d.gone.iter().any(|(gc, gl)| *gc == c && gl == peer) {
            d.gone.push((c, peer.to_vec()));
        }
    }
    save_invite_devices(&x.dir, &d)?;
    refresh_known_peers(x);
    let detail = match renewed.len() {
        0 => "lost".to_string(),
        k => format!("lost, {k} renewed for a device revoked"),
    };
    audit(
        &mut x.audit.lock().unwrap(),
        "invite",
        Some(peer),
        None,
        &detail,
        now_ms(),
    );
    Ok(revoked + renewals)
}

/// A contact's own tokens are revoked on one device: the others get it too (EL24, IG6).
/// Under the invitation lock.
pub(crate) fn tell_revoked(x: &InviteShared, peers: &[Vec<u8>]) -> Result<(), CallError> {
    if peers.is_empty() {
        return Ok(());
    }
    let mut d = devices_to_change(x)?;
    if d.devices.is_empty() {
        return Ok(());
    }
    for p in peers {
        if d.devices.iter().any(|e| e.peer == *p) {
            continue;
        }
        for e in d.devices.iter_mut().filter(|e| !e.lost) {
            e.todo.push((DEVICE_OP_REVOKE, p.clone()));
        }
    }
    save_invite_devices(&x.dir, &d)
}

/// Number of messages still to deliver (devices and contacts).
fn waiting_count(d: &InviteDevices) -> u64 {
    let devices: usize = d
        .devices
        .iter()
        .filter(|e| !e.lost)
        .map(|e| e.todo.len())
        .sum();
    (devices + d.gone.len()) as u64
}

/// Delivers waiting messages over open connections (PLANUNG IG10): `node.devices.revoke`
/// and `.lost` to own devices, `node.invite.gone` to contacts. A refusal (4xx) also ends the
/// message, a lost connection keeps it for the next contact. Returns how many were
/// delivered.
pub async fn sync_invites(n: &NodeSetup, conns: &[RpcConn]) -> usize {
    sync_shared(&invite_shared(n), conns).await
}

async fn sync_shared(x: &InviteShared, conns: &[RpcConn]) -> usize {
    let d = {
        let _g = x.lock.lock().unwrap();
        load_invite_devices(&x.dir)
    };
    if waiting_count(&d) == 0 {
        return 0;
    }
    // (to, op or none for gone, peer)
    let mut done: Vec<(Vec<u8>, Option<u64>, Vec<u8>)> = Vec::new();
    let send = |to: Vec<u8>, method: u64, peer: Vec<u8>| {
        let conn = conns
            .iter()
            .find(|c| c.peer.as_ref().is_some_and(|p| p.0 == to) && !crate::rpc::rpc_closed(c))
            .cloned();
        async move {
            let Some(c) = conn else { return false };
            let call = invoke(&c, method, vec![Value::Bytes(peer)]);
            match tokio::time::timeout(std::time::Duration::from_secs(10), call).await {
                Ok(Ok(_)) => true,
                Ok(Err(e)) => (400..500).contains(&e.code) && e.code != CODE_TOO_MANY,
                Err(_) => false,
            }
        }
    };
    for e in d.devices.iter().filter(|e| !e.lost) {
        for (op, p) in &e.todo {
            let method = if *op == DEVICE_OP_LOST {
                METHOD_DEVICES_LOST
            } else {
                METHOD_DEVICES_REVOKE
            };
            if !send(e.peer.clone(), method, p.clone()).await {
                break;
            }
            done.push((e.peer.clone(), Some(*op), p.clone()));
        }
    }
    for (c, l) in &d.gone {
        if send(c.clone(), METHOD_INVITE_GONE, l.clone()).await {
            done.push((c.clone(), None, l.clone()));
        }
    }
    if done.is_empty() {
        return 0;
    }
    let _g = x.lock.lock().unwrap();
    let Ok(mut cur) = devices_to_change(x) else {
        return 0;
    };
    for (to, op, peer) in &done {
        match op {
            None => cur.gone.retain(|(c, l)| !(c == to && l == peer)),
            Some(op) => {
                if let Some(e) = cur.devices.iter_mut().find(|e| e.peer == *to) {
                    e.todo.retain(|(o, p)| !(o == op && p == peer));
                }
            }
        }
    }
    let _ = save_invite_devices(&x.dir, &cur);
    done.len()
}

fn device_describe(desc: &str, result: serde_json::Value) -> Option<Value> {
    Some(crate::schema::json_value(&serde_json::json!({
        "desc": desc,
        "args": {"t": "tuple", "elems": [{"t": "bytes", "desc": "peer-id"}]},
        "result": result
    })))
}

fn locked_method(
    x: &InviteShared,
    name: &str,
    id: u64,
    describe: Option<Value>,
    f: fn(&InviteShared, &Call) -> Result<Value, CallError>,
) -> ServiceMethod {
    let x = x.clone();
    ServiceMethod {
        name: name.into(),
        id,
        handler: handler(move |c: Call| {
            let x = x.clone();
            async move {
                let _g = x.lock.lock().unwrap();
                f(&x, &c)
            }
        }),
        describe,
    }
}

fn devices_revoke(x: &InviteShared, c: &Call) -> Result<Value, CallError> {
    own_device_caller(x, c.peer.as_ref())?;
    let peer = peer_arg(&c.args)?;
    audit(
        &mut x.audit.lock().unwrap(),
        "invite",
        Some(&peer),
        None,
        "device revoke",
        now_ms(),
    );
    Ok(int(revoke_peer(x, &peer)?))
}

fn devices_lost(x: &InviteShared, c: &Call) -> Result<Value, CallError> {
    own_device_caller(x, c.peer.as_ref())?;
    let peer = peer_arg(&c.args)?;
    if peer == x.peer_id.0 {
        return Err(bad("cannot report this node lost"));
    }
    if !load_invite_devices(&x.dir)
        .devices
        .iter()
        .any(|e| e.peer == peer)
    {
        return Err(call_error(CODE_NOT_FOUND, Some("unknown device")));
    }
    if c.peer.as_ref().is_some_and(|p| p.0 == peer) {
        return Err(bad("cannot report the caller lost"));
    }
    lose_device(x, &peer, false)?;
    Ok(Value::Null)
}

/// `devices_lost`, then the network key (2.6): the node where the device was reported renews it,
/// this one only if that one does not.
fn devices_lost_method(x: &InviteShared, id: u64) -> ServiceMethod {
    let x = x.clone();
    ServiceMethod {
        name: "node.devices.lost".into(),
        id,
        handler: handler(move |c: Call| {
            let x = x.clone();
            async move {
                let done = {
                    let _g = x.lock.lock().unwrap();
                    devices_lost(&x, &c)?
                };
                tell_lost(&x, &PeerId(peer_arg(&c.args)?), false)?;
                Ok(done)
            }
        }),
        describe: device_describe(
            "an own device reports another own device lost",
            serde_json::json!({"t": "null"}),
        ),
    }
}

/// An own device is lost; true if the network has a new key now (2.6). Only a running node renews.
fn tell_lost(x: &InviteShared, peer: &PeerId, reported: bool) -> Result<bool, CallError> {
    let hooks = x.key_hooks.get();
    hooks.map_or(Ok(false), |h| (h.lost)(peer, reported))
}

fn invite_gone(x: &InviteShared, c: &Call) -> Result<Value, CallError> {
    let target = PeerId(peer_arg(&c.args)?);
    let held = x.node.lock().unwrap().held.clone();
    let files: Vec<(Vec<u8>, crate::node::HeldFrom)> = held
        .iter()
        .filter_map(|b| {
            let r = crate::authorizer::token_ref(&b.token);
            crate::node::load_held_from(&x.path, &r).map(|f| (r, f))
        })
        .collect();
    let ok = c.peer.as_ref().is_some_and(|caller| {
        *caller != target
            && files.iter().any(|(_, f)| {
                let g = from_group(f);
                g.contains(caller) && g.contains(&target)
            })
    });
    if !ok {
        return Err(call_error(
            CODE_FORBIDDEN,
            Some("not a device of your inviting node"),
        ));
    }
    for (r, mut f) in files {
        if (f.peer != target && !f.devices.contains(&target)) || f.lost.contains(&target) {
            continue;
        }
        f.lost.push(target.clone());
        crate::node::save_held_from(&x.path, &r, &f)
            .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
    }
    revoke_peer(x, &target.0)?;
    refresh_known_peers(x);
    audit(
        &mut x.audit.lock().unwrap(),
        "invite",
        Some(&target.0),
        None,
        "gone",
        now_ms(),
    );
    Ok(Value::Null)
}

/// `node.devices.revoke [peer-id]` (75), `node.devices.lost [peer-id]` (76) for own devices
/// and `node.invite.gone [peer-id]` (77) for contacts (EL24, EL25, PLANUNG IG6–IG8). Every
/// admitted peer may call them; each checks the caller itself (`403`).
pub fn invite_device_methods(n: &NodeSetup, ids: &AdminInviteIds) -> Vec<ServiceMethod> {
    let x = invite_shared(n);
    let mut out = Vec::new();
    if n.invite.is_some() && n.invite_root.is_some() {
        out.push(locked_method(
            &x,
            "node.devices.revoke",
            ids.devices_revoke,
            device_describe(
                "an own device revokes a contact here too",
                serde_json::json!({"t": "uint", "desc": "revocation entries"}),
            ),
            devices_revoke,
        ));
        out.push(devices_lost_method(&x, ids.devices_lost));
    }
    out.push(locked_method(
        &x,
        "node.invite.gone",
        ids.invite_gone,
        device_describe(
            "a device of the inviting node reports another of them lost",
            serde_json::json!({"t": "null"}),
        ),
        invite_gone,
    ));
    out
}

fn admin_conns(s: &AdminState) -> Vec<RpcConn> {
    s.conns
        .lock()
        .unwrap()
        .conns
        .iter()
        .map(|r| r.conn.clone())
        .collect()
}

/// `admin.invites.lost [peer-id]` (78), `admin.invites.devices []` (79) and
/// `admin.invites.revoke` with delivery to the own devices (EL18, EL24, EL25, IG7, IG12).
pub(crate) fn admin_device_methods(x: &Arc<Ctx>, ids: &AdminInviteIds) -> Vec<ServiceMethod> {
    let lost = {
        let x = x.clone();
        ServiceMethod {
            name: "admin.invites.lost".into(),
            id: ids.lost,
            handler: handler(move |c: Call| {
                let x = x.clone();
                async move {
                    let peer = peer_arg(&c.args)?;
                    let revoked = {
                        let _g = x.shared.lock.lock().unwrap();
                        let d = load_invite_devices(&x.dir);
                        match d.devices.iter().find(|e| e.peer == peer) {
                            None => return Err(call_error(CODE_NOT_FOUND, Some("unknown device"))),
                            Some(e) if e.lost => return Err(bad("device already lost")),
                            Some(_) => lose_device(&x.shared, &peer, true)?,
                        }
                    };
                    let renewed = tell_lost(&x.shared, &PeerId(peer), true);
                    // the others hear of the loss also if there is no new key
                    sync_shared(&x.shared, &admin_conns(&x.admin)).await;
                    let renewed = renewed?;
                    let waiting = {
                        let _g = x.shared.lock.lock().unwrap();
                        waiting_count(&load_invite_devices(&x.dir))
                    };
                    Ok(Value::Map(vec![
                        (t("revoked"), int(revoked)),
                        (t("waiting"), int(waiting)),
                        (t("renewed"), Value::Bool(renewed)),
                    ]))
                }
            }),
            describe: crate::schema::admin_describe("admin.invites.lost"),
        }
    };
    let devices = {
        let x = x.clone();
        ServiceMethod {
            name: "admin.invites.devices".into(),
            id: ids.devices,
            handler: handler(move |c: Call| {
                let x = x.clone();
                async move {
                    args(&c, 0, "[]")?;
                    let _g = x.shared.lock.lock().unwrap();
                    let out = load_invite_devices(&x.dir)
                        .devices
                        .into_iter()
                        .map(|e| {
                            let waiting = if e.lost { 0 } else { e.todo.len() as u64 };
                            Value::Map(vec![
                                (t("peer"), Value::Bytes(e.peer)),
                                (t("root"), Value::Bytes(e.root_id)),
                                (t("lost"), Value::Bool(e.lost)),
                                (t("waiting"), int(waiting)),
                            ])
                        })
                        .collect();
                    Ok(Value::Array(out))
                }
            }),
            describe: crate::schema::admin_describe("admin.invites.devices"),
        }
    };
    let revoke = {
        let x = x.clone();
        ServiceMethod {
            name: "admin.invites.revoke".into(),
            id: ids.revoke,
            handler: handler(move |c: Call| {
                let x = x.clone();
                async move {
                    let v = {
                        let _g = x.shared.lock.lock().unwrap();
                        invites_revoke(&x, &c)?
                    };
                    // the other own devices revoke them too (EL24)
                    sync_shared(&x.shared, &admin_conns(&x.admin)).await;
                    Ok(v)
                }
            }),
            describe: crate::schema::admin_describe("admin.invites.revoke"),
        }
    };
    vec![lost, devices, revoke]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Profile;
    use crate::issue::create_root;

    /// A list that cannot be read names perhaps a lost device: no change replaces it by an empty one.
    #[test]
    fn an_unreadable_list_is_never_replaced() {
        let name = format!("alligator-devices-broken-{}", std::process::id());
        let dir = std::env::temp_dir().join(name);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("invites")).unwrap();
        std::fs::write(dir.join("node.seed"), "01".repeat(32)).unwrap();
        let config = r#"{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
            "roots": [], "invite": {"groups": ["family"]}, "mdns": false}"#;
        std::fs::write(dir.join("node.json"), config).unwrap();
        let file = dir.join("invites").join("devices");
        std::fs::write(&file, "broken").unwrap();
        let loaded = crate::config_load::load_node_config(&dir.join("node.json")).unwrap();
        let x = invite_shared(&crate::node::node_from_config(&loaded, now_ms()).unwrap());
        let root = create_root(&[104; 32], Profile::Classic).unwrap().root_id;
        for (what, r) in [
            (
                "a device is lost",
                lose_device(&x, &[2; 34], true).map(drop),
            ),
            ("a contact is revoked", tell_revoked(&x, &[vec![9; 34]])),
            ("one more device", add_device(&x, &[4; 34], &root, None)),
        ] {
            assert_eq!(r.unwrap_err().code, CODE_INTERNAL, "{what}");
        }
        assert_eq!(std::fs::read(&file).unwrap(), b"broken");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
