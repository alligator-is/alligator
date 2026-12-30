//! Own devices (EL23–EL25, step 4c.6b): the device list, revocation, loss and sync.

use crate::admin::AdminState;
use crate::audit::{audit, now_ms};
use crate::authorizer::{TokenBundle, token_ref};
use crate::cbor::{Value, decode_value, encode_value};
use crate::goaway::going_away;
use crate::identity::PeerId;
use crate::identity::parse_peer_id;
use crate::invite_admin::{AdminInviteIds, Ctx, args, invites_revoke};
use crate::invite_create::t;
use crate::invite_records::{MAX_INVITE_DEVICES, int, load_invite_records, uint};
use crate::invite_redeem::{InviteShared, forget_redemptions, invite_shared};
use crate::invites::{INVITE_DIR, bad};
use crate::node::{HeldFrom, NodeSetup, load_held_from, load_held_root, write_atomic};
use crate::renewals::{KeyRing, excluded_by, is_excluded, renewal_mark};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_FORBIDDEN, CODE_GOING_AWAY, CODE_TOO_MANY, RpcConn, invoke, rpc_closed,
};
use crate::rpc::{
    CODE_INTERNAL, CODE_NOT_FOUND, Call, CallError, ServiceMethod, call_error, handler,
};
use crate::rpc_access::poll_revocations_of;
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
/// Waiting message: revoke only what the device renewed on the word of this one (`node.devices.revoke` with
/// `true`, PLANUNG GR1).
pub const DEVICE_OP_RENEWED: u64 = 2;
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
            let op = uint(op).filter(|o| *o <= DEVICE_OP_RENEWED)?;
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

/// Who invited: the first one, also after another of its devices has renewed the token.
pub fn inviter_of(f: &HeldFrom) -> &PeerId {
    f.inviter.as_ref().unwrap_or(&f.peer)
}

/// The inviting node and its own devices from a `.from`, without the lost ones (IG9); nobody for a
/// counter-token.
pub(crate) fn from_group(f: &HeldFrom) -> Vec<PeerId> {
    if f.back.is_some() {
        return Vec::new();
    }
    let mut out: Vec<PeerId> = Vec::new();
    for p in [inviter_of(f), &f.peer].into_iter().chain(&f.devices) {
        if !f.lost.contains(p) && !out.contains(p) {
            out.push(p.clone());
        }
    }
    out
}

/// [`from_group`], as long as these count here. An exclusion names a peer, but it means a person:
/// once the inviting node is excluded, its other devices are strangers too, and none of them gets the
/// key any more. Unless one of them says so itself: then the inviting node is only a lost device
/// (PLANUNG NS4). `root_id`: the root of its invitations.
pub(crate) fn known_group(ring: &KeyRing, f: &HeldFrom, root_id: Option<&[u8]>) -> Vec<PeerId> {
    let group = from_group(f);
    let by = excluded_by(ring, &inviter_of(f).0);
    let ids = group.iter().map(|p| p.0.as_slice()).chain(root_id);
    let own = by.is_empty() || ids.into_iter().any(|id| by.contains(&renewal_mark(id)));
    if own { group } else { Vec::new() }
}

/// The own tokens for a connection to `peer` (SPEC 8.7, PLANUNG EL26): first those of an
/// invitation whose inviting node or one of its own devices is `peer` (`held/<ref>.from`),
/// then those without such a binding, never one bound only to other nodes; at most 8 (the
/// HELLO has room for 8 refs, 4). A counter-token goes only to the one who gave it, except that of
/// an own device: it holds on all of them (PLANUNG IW3). The HELLO, `$token` and `$present` use the
/// same choice.
pub fn held_for(setup: &NodeSetup, peer: &PeerId) -> Vec<TokenBundle> {
    let held = setup.admin.lock().unwrap().held.clone();
    held_for_in(&setup.path, &held, peer)
}

/// `held_for` over a list of own tokens; `path` is that of `node.json` (for `held/`).
pub fn held_for_in(path: &Path, held: &[TokenBundle], peer: &PeerId) -> Vec<TokenBundle> {
    let mut mine = Vec::new();
    let mut open = Vec::new();
    // only for a counter-token, as every connection comes here
    let is_own = |p: &PeerId| {
        let own = path.parent().map(|d| own_devices(d, None));
        own.unwrap_or_default().contains(&p.0)
    };
    for b in held {
        let Some(f) = load_held_from(path, &token_ref(&b.token)) else {
            open.push(b.clone());
            continue;
        };
        let to_peer = match f.back {
            Some(_) if is_own(&f.peer) => {
                open.push(b.clone());
                continue;
            }
            Some(_) => f.peer == *peer,
            None => from_group(&f).contains(peer),
        };
        // otherwise bound only to other nodes
        if to_peer {
            mine.push(b.clone());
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
        let r = token_ref(&b.token);
        if let Some(f) = load_held_from(&x.path, &r) {
            let root = load_held_root(&x.path, &r);
            let ring = x.keys.ring.lock().unwrap();
            let group = known_group(&ring, &f, root.as_deref());
            let group = group.into_iter().map(|p| p.0);
            known.extend(group.filter(|p| !is_excluded(&ring, p)));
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
            max_days: None,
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

/// `devices` of a result: a list of peer IDs, otherwise none; at most 16, more nobody has.
pub(crate) fn devices_arg(v: Option<&Value>) -> Vec<PeerId> {
    let Some(Value::Array(a)) = v else {
        return Vec::new();
    };
    a.iter()
        .take(MAX_INVITE_DEVICES)
        .filter_map(|p| match p {
            Value::Bytes(b) => parse_peer_id(b).ok(),
            _ => None,
        })
        .collect()
}

/// The other own devices for the results of `$invite` and `node.invite.renew` (EL23): at most 16.
pub(crate) fn devices_value(dir: &Path, except: &[u8]) -> Option<Value> {
    let mut devices = own_devices(dir, Some(except));
    devices.truncate(MAX_INVITE_DEVICES);
    let list = devices.into_iter().map(Value::Bytes).collect::<Vec<_>>();
    (!list.is_empty()).then_some(Value::Array(list))
}

fn peer_arg(args: &[Value]) -> Result<Vec<u8>, CallError> {
    let [Value::Bytes(p)] = args else {
        return Err(bad("[peer-id]"));
    };
    parse_peer_id(p).map_err(|_| bad("not a valid peer ID"))?;
    Ok(p.clone())
}

/// The caller must be an own device that is not lost (EL24, EL25).
fn own_device_caller(x: &InviteShared, peer: Option<&PeerId>) -> Result<OwnDevice, CallError> {
    load_invite_devices(&x.dir)
        .devices
        .into_iter()
        .find(|d| !d.lost && peer.is_some_and(|p| d.peer == p.0))
        .ok_or_else(|| call_error(CODE_FORBIDDEN, Some("not an own device")))
}

/// A device is lost (EL25, PLANUNG IG7): (1) its root leaves `roots` and own tokens of it
/// leave `held/`, it is marked lost; (2) with `tell_devices` the other own devices get
/// `node.devices.lost` (waiting until reachable); (3) the own tokens for it are revoked, and those
/// renewed for it: with its root a thief can make up everything they rest on (PLANUNG IW1);
/// (4) every contact gets `node.invite.gone`. Returns the number of revocation entries.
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
            let r = token_ref(&b.token);
            if crate::node::load_held_root(&x.path, &r).is_some_and(|o| o == root_id) {
                crate::node::remove_held(&x.path, &mut node, &r);
            }
        }
    }
    // whose token goes with the device is to hear of it, too
    let mut contacts: Vec<Vec<u8>> = Vec::new();
    let records = load_invite_records(&x.dir);
    let redeemed = records.into_iter().flat_map(|r| r.redeemed);
    for p in redeemed.map(|e| e.peer) {
        if p != x.peer_id.0 && !d.devices.iter().any(|o| o.peer == p) && !contacts.contains(&p) {
            contacts.push(p);
        }
    }
    let (_, revoked) = forget_redemptions(x, peer, true, None)?;
    let mut d = devices_to_change(x)?;
    for c in contacts {
        if !d.gone.iter().any(|(gc, gl)| *gc == c && gl == peer) {
            d.gone.push((c, peer.to_vec()));
        }
    }
    save_invite_devices(&x.dir, &d)?;
    refresh_known_peers(x);
    audit(
        &mut x.audit.lock().unwrap(),
        "invite",
        Some(peer),
        None,
        "lost",
        now_ms(),
    );
    Ok(revoked)
}

/// A contact's own tokens are revoked on one device: the others get it too (EL24, IG6), with `op`
/// [`DEVICE_OP_RENEWED`] only for what they renewed for it. Under the invitation lock.
pub(crate) fn tell_revoked(x: &InviteShared, peers: &[Vec<u8>], op: u64) -> Result<(), CallError> {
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
            e.todo.push((op, p.clone()));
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
/// message; `421` is none: that connection was ending, and the message waits for the next one
/// (PLANUNG CI39), as after a lost connection. Returns how many were delivered.
pub async fn sync_invites(n: &NodeSetup, conns: &[RpcConn]) -> usize {
    sync_shared(&invite_shared(n), conns).await
}

pub(crate) async fn sync_shared(x: &InviteShared, conns: &[RpcConn]) -> usize {
    let d = {
        let _g = x.lock.lock().unwrap();
        load_invite_devices(&x.dir)
    };
    if waiting_count(&d) == 0 {
        return 0;
    }
    // (to, op or none for gone, peer)
    let mut done: Vec<(Vec<u8>, Option<u64>, Vec<u8>)> = Vec::new();
    let send = |to: Vec<u8>, method: u64, args: Vec<Value>| {
        let conn = conns
            .iter()
            .find(|c| {
                c.peer.as_ref().is_some_and(|p| p.0 == to) && !rpc_closed(c) && !going_away(c)
            })
            .cloned();
        async move {
            let c = conn?;
            let call = invoke(&c, method, args);
            let r = tokio::time::timeout(std::time::Duration::from_secs(10), call).await;
            Some(r.ok()?.err().map_or(0, |e| e.code))
        }
    };
    let over = |code: Option<u64>| {
        let later = [CODE_TOO_MANY, CODE_GOING_AWAY];
        code.is_some_and(|c| c == 0 || (400..500).contains(&c) && !later.contains(&c))
    };
    let peer_of = |p: &Vec<u8>| Value::Bytes(p.clone());
    for e in d.devices.iter().filter(|e| !e.lost) {
        for (op, p) in &e.todo {
            let method = if *op == DEVICE_OP_LOST {
                METHOD_DEVICES_LOST
            } else {
                METHOD_DEVICES_REVOKE
            };
            let mut args = vec![peer_of(p)];
            if *op == DEVICE_OP_RENEWED {
                args.push(Value::Bool(true));
            }
            let mut got = send(e.peer.clone(), method, args).await;
            if *op == DEVICE_OP_RENEWED && got == Some(CODE_BAD_REQUEST) {
                // a device before 0.211 refuses the second argument and revokes all it gave the peer
                got = send(e.peer.clone(), method, vec![peer_of(p)]).await;
            }
            if !over(got) {
                break;
            }
            done.push((e.peer.clone(), Some(*op), p.clone()));
        }
    }
    for (c, l) in &d.gone {
        if over(send(c.clone(), METHOD_INVITE_GONE, vec![peer_of(l)]).await) {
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

/// `node.devices.revoke [peer-id, ? renewed-only]`: first what the calling device has revoked, for with its
/// old token the peer could have a new one renewed here (PLANUNG IW1). With `renewed-only` only what this
/// node renewed on the word of the calling device goes (GR1).
async fn devices_revoke(x: &InviteShared, c: &Call) -> Result<Value, CallError> {
    let device = {
        let _g = x.lock.lock().unwrap();
        own_device_caller(x, c.peer.as_ref())?
    };
    let (args, renewed) = match c.args.as_slice() {
        [p, Value::Bool(b)] => (std::slice::from_ref(p), *b),
        [_, _] => return Err(bad("[peer-id, ? renewed-only]")),
        a => (a, false),
    };
    let peer = peer_arg(args)?;
    poll_revocations_of(&c.conn, true, Some(&device.root_id)).await;
    let _g = x.lock.lock().unwrap();
    audit(
        &mut x.audit.lock().unwrap(),
        "invite",
        Some(&peer),
        None,
        "device revoke",
        now_ms(),
    );
    let of = renewed.then_some(device.peer.as_slice());
    Ok(int(forget_redemptions(x, &peer, false, of)?.1))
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
    let caller = c.peer.as_ref().filter(|p| **p != target);
    // the tokens of groups with both, the caller and the target
    let both: Vec<(Vec<u8>, HeldFrom)> = held
        .iter()
        .filter_map(|b| {
            let r = token_ref(&b.token);
            let f = load_held_from(&x.path, &r)?;
            let g = from_group(&f);
            (g.contains(caller?) && g.contains(&target)).then_some((r, f))
        })
        .collect();
    if both.is_empty() {
        return Err(call_error(
            CODE_FORBIDDEN,
            Some("not a device of your inviting node"),
        ));
    }
    // only who invited has named the caller as its device; whom others name, nobody has checked
    // (PLANUNG IW2)
    let invited = both.iter().any(|(_, f)| *inviter_of(f) == target);
    for (r, mut f) in both {
        f.lost.push(target.clone());
        crate::node::save_held_from(&x.path, &r, &f)
            .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
    }
    if invited {
        forget_redemptions(x, &target.0, false, None)?;
    }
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

/// `node.devices.revoke [peer-id, ? renewed-only]` (75), `node.devices.lost [peer-id]` (76) for own devices
/// and `node.invite.gone [peer-id]` (77) for contacts (EL24, EL25, PLANUNG IG6–IG8). Every
/// admitted peer may call them; each checks the caller itself (`403`).
pub fn invite_device_methods(n: &NodeSetup, ids: &AdminInviteIds) -> Vec<ServiceMethod> {
    let x = invite_shared(n);
    let mut out = Vec::new();
    if n.invite.is_some() && n.invite_root.is_some() {
        let x2 = x.clone();
        out.push(ServiceMethod {
            name: "node.devices.revoke".into(),
            id: ids.devices_revoke,
            handler: handler(move |c: Call| {
                let x = x2.clone();
                async move { devices_revoke(&x, &c).await }
            }),
            describe: Some(crate::schema::json_value(&serde_json::json!({
                "desc": "an own device revokes a contact here too",
                "args": {"t": "tuple", "elems": [{"t": "bytes", "desc": "peer-id"}, {"t": "bool", "opt": true, "desc": "renewed-only"}]},
                "result": {"t": "uint", "desc": "revocation entries"}
            }))),
        });
        out.push(devices_lost_method(&x, ids.devices_lost));
    }
    out.push(ServiceMethod {
        name: "node.invite.gone".into(),
        id: ids.invite_gone,
        handler: handler(move |c: Call| {
            let x = x.clone();
            async move {
                let _g = x.lock.lock().unwrap();
                invite_gone(&x, &c)
            }
        }),
        describe: device_describe(
            "a device of the inviting node reports another of them lost",
            serde_json::json!({"t": "null"}),
        ),
    });
    out
}

pub(crate) fn admin_conns(s: &AdminState) -> Vec<RpcConn> {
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
            ("a contact is revoked", tell_revoked(&x, &[vec![9; 34]], 0)),
            ("one more device", add_device(&x, &[4; 34], &root, None)),
        ] {
            assert_eq!(r.unwrap_err().code, CODE_INTERNAL, "{what}");
        }
        assert_eq!(std::fs::read(&file).unwrap(), b"broken");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
