//! Who has a say about the `appKey` of the network, and who may have it (SPEC 2.6, PLANUNG GS1,
//! GS13): whose renewals a node accepts, whom it hands the keys, and whether it renews them itself.
//! Same behaviour as js/src/key-trust.ts and go/key_trust.go.
//!
//! What is asked here reads files under `invite_lock` and looks at the ring: neither may be locked
//! by the caller.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use crate::authorizer::{
    Authorizer, CallOf, TokenBundle, bundle_allows, holds_valid_token, token_ref, unscoped_roots,
};
use crate::identity::PeerId;
use crate::invite_devices::{
    OwnDevice, devices_unreadable, from_group, inviter_of, known_group, read_invite_devices,
};
use crate::invite_records::{is_invitation, load_invite_records};
use crate::issue::{inspect_token, token_expiry};
use crate::key_todo::{KEY_TODO_FILE, save_key_todo};
use crate::node::{HeldFrom, NodeSetup, load_held_from, load_held_root, save_held_from};
use crate::renewals::{
    KeyRing, KnownRenewal, MAX_RENEWAL_PATH, Renewal, RenewalEntry, RenewalSigner, RenewalTrust,
    TakeResult, is_excluded, is_marked_out, renewal_mark, say_all, take_renewal, verify_renewal,
};
use crate::roots::root_id_from_seed;
use crate::rpc::CallError;

/// The right to renew the key of the network, given by a root without a scope. There is no method
/// of this name.
pub const KEY_RENEW_RIGHT: &str = "node.key.renew";

/// What the node says about itself and its peers, beyond its files.
pub struct KeyTrust {
    pub setup: Arc<NodeSetup>,
    /// Root ID of the own key.
    pub own_root: Vec<u8>,
    /// Peers the own node.json names (`peers`, `connect.keep`, `relay.use`).
    pub named: HashSet<Vec<u8>>,
    /// Calls a token may be limited to: the methods of this node, and `node.forward.open` for each
    /// of its targets. Until they are set such a token does not count.
    pub calls: OnceLock<Vec<CallOf>>,
}

/// Root ID of the key of a node.
pub fn own_root_of(n: &NodeSetup) -> Vec<u8> {
    root_id_from_seed(n.handshake.seed, n.handshake.profile)
}

pub(crate) fn dir_of(n: &NodeSetup) -> PathBuf {
    n.path.parent().map(PathBuf::from).unwrap_or_default()
}

/// Roots without a scope besides the own key: only their word counts on such a node.
fn strict_roots(az: &Authorizer, own_root: &[u8]) -> Vec<Vec<u8>> {
    let roots = unscoped_roots(az).filter(|id| *id != own_root);
    roots.cloned().collect()
}

/// The own devices; `None` if their list cannot be read, then nobody knows who is lost.
pub(crate) fn read_devices(n: &NodeSetup) -> Option<Vec<OwnDevice>> {
    let _g = n.invite_lock.lock().unwrap();
    read_invite_devices(&dir_of(n)).map(|d| d.devices)
}

/// [`read_devices`] for what must not happen without the list.
pub(crate) fn devices_to_ask(n: &NodeSetup) -> Result<Vec<OwnDevice>, CallError> {
    read_devices(n).ok_or_else(devices_unreadable)
}

pub(crate) fn devices_of(n: &NodeSetup) -> Vec<OwnDevice> {
    read_devices(n).unwrap_or_default()
}

/// The peers that have redeemed an invitation of this node.
fn redeemed_here(n: &NodeSetup) -> Vec<Vec<u8>> {
    let _g = n.invite_lock.lock().unwrap();
    let records = load_invite_records(&dir_of(n));
    let peers = records.into_iter().flat_map(|r| r.redeemed);
    peers.map(|d| d.peer).collect()
}

/// The own tokens that came with an invitation: their ref and who issued them.
fn invited_by(n: &NodeSetup) -> Vec<(Vec<u8>, HeldFrom)> {
    let held = n.admin.lock().unwrap().held.clone();
    let _g = n.invite_lock.lock().unwrap();
    let from = |b: &TokenBundle| {
        let r = token_ref(&b.token);
        load_held_from(&n.path, &r).map(|f| (r, f))
    };
    held.iter().filter_map(from).collect()
}

/// The inviting nodes through which this one came into the network (`key` in `.from`).
fn followed(n: &NodeSetup) -> Vec<(Vec<u8>, HeldFrom)> {
    let mut all = invited_by(n);
    all.retain(|(_, f)| f.key);
    all
}

/// Those of [`followed`] that are not gone. Gone is who no longer keeps this node from following
/// another one (2.6, PLANUNG NS5): the token has run out, or the inviting node is excluded and is not
/// only a lost device.
pub(crate) fn still_followed(n: &NodeSetup) -> Vec<(Vec<u8>, HeldFrom)> {
    let now = (n.keys.now)() as i64;
    let held = n.admin.lock().unwrap().held.clone();
    let mut all = followed(n);
    all.retain(|(r, f)| {
        let root = load_held_root(&n.path, r);
        let token = held.iter().find(|b| token_ref(&b.token) == *r);
        let info = root.as_ref().zip(token);
        let info = info.and_then(|(id, b)| inspect_token(&b.token, id).ok());
        let until = info.and_then(|i| token_expiry(&i));
        let ring = n.keys.ring.lock().unwrap();
        until.is_some_and(|s| s * 1000 > now) && !known_group(&ring, f, root.as_deref()).is_empty()
    });
    all
}

/// A guest whose inviting node is gone: nobody renews its key any more, until it follows another
/// one.
pub(crate) fn is_orphan(n: &NodeSetup) -> bool {
    let guest = n.key_todo.lock().unwrap().guest;
    guest && still_followed(n).is_empty()
}

/// From now on this node follows `peer` and its devices only: the others lose `key` and `guest`.
pub(crate) fn follow_only(n: &NodeSetup, peer: &PeerId) -> std::io::Result<()> {
    for (r, mut f) in followed(n) {
        if from_group(&f).contains(peer) {
            continue;
        }
        (f.key, f.guest) = (false, false);
        // a token that was renewed meanwhile is gone with its file
        let _node = n.admin.lock().unwrap();
        if load_held_from(&n.path, &r).is_some() {
            save_held_from(&n.path, &r, &f)?;
        }
    }
    Ok(())
}

/// Does the inviting node `peer` count for the key from now on? Only the one through which this
/// node comes into the network: not if it still follows another one, and not if others came in
/// through it. Otherwise two nodes that invite each other could exclude each other's devices. That
/// others came in through it is written down (`founder`): the records that show it can go.
pub fn follows_inviter(n: &NodeSetup, peer: &PeerId) -> Result<bool, CallError> {
    let devices = devices_to_ask(n)?;
    let now = still_followed(n);
    if !now.is_empty() {
        return Ok(now.iter().any(|(_, f)| from_group(f).contains(peer)));
    }
    let (guest, founder) = {
        let todo = n.key_todo.lock().unwrap();
        (todo.guest, todo.founder)
    };
    Ok(guest || (!founder && devices.is_empty() && redeemed_here(n).is_empty()))
}

/// Does this node still follow another inviting node? Two invitations may be accepted at the same
/// time.
pub fn follows_another(n: &NodeSetup, peer: &PeerId) -> bool {
    let now = still_followed(n);
    !now.is_empty() && !now.iter().any(|(_, f)| from_group(f).contains(peer))
}

/// Settles what this node is for the key of the network and writes it down (2.6): at the start, and
/// before it accepts an invitation. A guest stays a guest, and a node that is none never becomes
/// one.
///
/// - What the own tokens say counts first (`guest` in `.from`, or `key` from a node that is no own
///   device): also if `renewals.todo` is gone.
/// - A folder from before 0.156 says nothing: no `renewals.todo`, and no `.from` with `key` or
///   `settled`. There the node came in through the first one whose invitation it accepted, if
///   nobody had redeemed an invitation of this node before. An own device is never that one, nor is
///   who came in through this node.
/// - Otherwise a node with own devices, with accepted invitations or with redeemed ones of its own
///   is a `founder`.
///
/// After that every `.from` of an invitation says `settled`, so this is never read from the files a
/// second time. A token that is only bound to a node (`.from` without `.root`, as `alligator allow`
/// writes it) is no invitation and says nothing. Not without the list of the own devices: one of
/// them could pass for the inviting node.
pub fn note_role(n: &NodeSetup) -> std::io::Result<()> {
    let dir = dir_of(n);
    let Some(devices) = read_devices(n) else {
        return Ok(());
    };
    let devices: Vec<Vec<u8>> = devices.into_iter().map(|d| d.peer).collect();
    // locked before the invitation lock, as when the node renews the key
    let mut todo = n.key_todo.lock().unwrap();
    let missing = !dir.join(KEY_TODO_FILE).exists();
    let before = (todo.guest, todo.founder);
    let mut files = invited_by(n);
    files.retain(|(r, f)| f.back.is_none() && load_held_root(&n.path, r).is_some());
    if !todo.guest && !todo.founder {
        // who redeemed an invitation of this node; its counter-tokens and what it renewed for a
        // device are none
        let through: Vec<_> = {
            let _g = n.invite_lock.lock().unwrap();
            let records = load_invite_records(&dir).into_iter().filter(is_invitation);
            records.flat_map(|r| r.redeemed).collect()
        };
        let device = |f: &HeldFrom| devices.contains(&f.peer.0);
        if files.iter().any(|(_, f)| f.guest || (f.key && !device(f))) {
            todo.guest = true;
        } else if missing && !files.iter().any(|(_, f)| f.key || f.settled) {
            let came = |f: &HeldFrom| !device(f) && !through.iter().any(|x| x.peer == f.peer.0);
            let all = files.iter_mut().map(|(_, f)| f);
            if let Some(f) = all.filter(|f| came(f)).min_by_key(|f| f.at)
                && through.iter().all(|x| f.at < x.time)
            {
                f.key = true;
                todo.guest = true;
            }
        }
        let known = !devices.is_empty() || !files.is_empty() || !through.is_empty();
        todo.founder = !todo.guest && known;
    }
    for (r, f) in &mut files {
        let guest = f.guest || (todo.guest && f.key);
        if f.settled && guest == f.guest {
            continue;
        }
        (f.guest, f.settled) = (guest, true);
        // a token that was renewed meanwhile is gone with its file, and the new one says it already
        let _node = n.admin.lock().unwrap();
        if load_held_from(&n.path, r).is_some() {
            save_held_from(&n.path, r, f)?;
        }
    }
    if before != (todo.guest, todo.founder) {
        save_key_todo(&dir, &todo)?;
    }
    Ok(())
}

/// Peer IDs and roots of lost devices, the own ones and those of inviting nodes; `None` if the list
/// of the own devices cannot be read. Whom an inviting node names as its device nobody has checked, so
/// its word counts here only for the node that invited, or if this node follows it with the key
/// anyway; about the own devices nobody else decides (PLANUNG IW2).
fn lost_ids(n: &NodeSetup) -> Option<Vec<Vec<u8>>> {
    let (lost, own): (Vec<_>, Vec<_>) = read_devices(n)?.into_iter().partition(|d| d.lost);
    let mut ids: Vec<_> = lost.into_iter().flat_map(|d| [d.peer, d.root_id]).collect();
    for (_, f) in invited_by(n) {
        let counts =
            |p: &&PeerId| (f.key || *p == inviter_of(&f)) && !own.iter().any(|d| d.peer == p.0);
        ids.extend(f.lost.iter().filter(counts).map(|p| p.0.clone()));
    }
    Some(ids)
}

/// Is it a lost device? Neither does its word count, nor does it get anything. If the list of the
/// own devices cannot be read, everybody might be one.
fn is_lost(n: &NodeSetup, id: &[u8]) -> bool {
    lost_ids(n).is_none_or(|lost| lost.iter().any(|x| x == id))
}

/// This node and its devices that are not lost: their peer IDs and roots.
fn own_ids(t: &KeyTrust) -> Vec<Vec<u8>> {
    let n = &t.setup;
    let mut ids = vec![n.identity.peer_id.0.clone(), t.own_root.clone()];
    ids.extend(n.invite_root.iter().map(|r| r.root_id.clone()));
    for d in devices_of(n).into_iter().filter(|d| !d.lost) {
        ids.extend([d.peer, d.root_id]);
    }
    ids
}

/// Whose renewals stay here whatever another one says: the roots the settings name, otherwise the
/// node itself.
pub fn firm_ids(t: &KeyTrust) -> Vec<Vec<u8>> {
    let strict = strict_of(t);
    if !strict.is_empty() {
        return strict;
    }
    let n = &t.setup;
    let own = [n.identity.peer_id.0.clone(), t.own_root.clone()].into_iter();
    own.chain(n.invite_root.iter().map(|r| r.root_id.clone()))
        .collect()
}

fn excluded_now(n: &NodeSetup, id: &[u8]) -> bool {
    is_excluded(&n.keys.ring.lock().unwrap(), id)
}

/// Does the token that came with a renewal give its signer the right at `at` (Unix time in ms)?
fn token_allows(
    n: &NodeSetup,
    signer: &[u8],
    token: Option<&TokenBundle>,
    at: u64,
    strict: &[Vec<u8>],
) -> bool {
    let az = n.access.authorizer.lock().unwrap();
    let now = (at / 1000) as i64;
    token.is_some_and(|b| bundle_allows(&az, signer, b, KEY_RENEW_RIGHT, now, strict))
}

fn strict_of(t: &KeyTrust) -> Vec<Vec<u8>> {
    strict_roots(&t.setup.access.authorizer.lock().unwrap(), &t.own_root)
}

/// Does a renewal count here that `from` hands over (GS1), and because of whom? It is asked when
/// the renewal arrives, whatever time it names; `None` if it does not count.
///
/// - A node with roots without a scope: only one of them may have signed, whatever others say about
///   it, or a peer whose token from such a root gives it `node.key.renew` now.
/// - Any other node, e.g. that of a person: itself or one of its devices has signed; or the node
///   through which it came into the network, or a device of that one. It does not know everybody who
///   may sign there: it is enough if one of these hands it over, who has checked it. Then it counts
///   on its word and that of those before it (`path`), and only as long as none of them is
///   excluded. But nobody else excludes this node or its devices.
pub fn trusts_renewal(
    t: &KeyTrust,
    from: Option<&PeerId>,
    r: &Renewal,
    e: &RenewalEntry,
    path: &[[u8; 16]],
) -> Option<RenewalTrust> {
    let n = &t.setup;
    let signer = &r.signer;
    let because = |by| {
        let firm = firm_ids(t);
        Some(RenewalTrust { by, firm })
    };
    let strict = strict_of(t);
    if strict.contains(signer) {
        return because(vec![]);
    }
    if excluded_now(n, signer) || is_lost(n, signer) {
        return None;
    }
    if !strict.is_empty() {
        let may = token_allows(n, signer, e.token.as_ref(), (n.keys.now)(), &strict);
        return because(vec![]).filter(|_| may);
    }
    let own = own_ids(t);
    if own.contains(signer) {
        return because(vec![]);
    }
    let marks: HashSet<[u8; 16]> = own.iter().map(|id| renewal_mark(id)).collect();
    if r.marks.iter().any(|m| m.out && marks.contains(&m.who)) {
        return None;
    }
    let groups: Vec<_> = {
        let ring = n.keys.ring.lock().unwrap();
        let group = |(token, f): (Vec<u8>, HeldFrom)| {
            let root = load_held_root(&n.path, &token);
            let group = known_group(&ring, &f, root.as_deref());
            (!group.is_empty()).then_some((group, root))
        };
        followed(n).into_iter().filter_map(group).collect()
    };
    let signed = |(group, root): &(Vec<PeerId>, Option<Vec<u8>>)| {
        group.iter().any(|p| p.0 == *signer) || root.as_ref() == Some(signer)
    };
    if groups.iter().any(signed) {
        return because(vec![]);
    }
    let from = from.filter(|p| own.contains(&p.0) || groups.iter().any(|(g, _)| g.contains(p)))?;
    let by = [&[renewal_mark(&from.0)], path].concat();
    let lost: HashSet<_> = lost_ids(n)?.iter().map(|id| renewal_mark(id)).collect();
    if by.len() > MAX_RENEWAL_PATH || by.iter().any(|p| lost.contains(p)) {
        return None;
    }
    let counts = still_counts(&strict, r, &by, &n.keys.ring.lock().unwrap());
    because(by).filter(|_| counts)
}

/// Is neither the signer nor one of those excluded on whose word the renewal counts? A root the
/// settings name counts in any case.
fn still_counts(strict: &[Vec<u8>], r: &Renewal, by: &[[u8; 16]], ring: &KeyRing) -> bool {
    strict.contains(&r.signer)
        || !(is_excluded(ring, &r.signer) || by.iter().any(|p| is_marked_out(ring, p)))
}

/// Takes over a renewal that `from` hands over on the word of the peers `path`, if it counts here.
/// The files are read before the ring is locked; only whether somebody is excluded is asked once
/// more under the lock.
pub fn take_trusted(
    t: &KeyTrust,
    from: Option<&PeerId>,
    e: &RenewalEntry,
    path: &[[u8; 16]],
    keys: &[String],
    now: u64,
) -> TakeResult {
    let Some(r) = verify_renewal(e) else {
        return TakeResult::Invalid;
    };
    let trust = trusts_renewal(t, from, &r, e, path);
    let strict = strict_of(t);
    let mut ring = t.setup.keys.ring.lock().unwrap();
    let trust = trust.filter(|x| still_counts(&strict, &r, &x.by, &ring));
    take_renewal(&mut ring, e, keys, now, |_, _| trust)
}

/// May this peer have the keys of the network from this node, now (GS13)? Not whoever is excluded
/// or lost. Otherwise whoever shows a token that is valid at this moment, the own devices, the
/// inviting nodes, and whom the own node.json names. That a peer is admitted is not enough: it
/// stays so after its token was revoked.
pub fn may_have_keys(t: &KeyTrust, peer: &PeerId) -> bool {
    let n = &t.setup;
    if excluded_now(n, &peer.0) || is_lost(n, &peer.0) {
        return false;
    }
    if t.named.contains(&peer.0) || n.access.known.lock().unwrap().contains(&peer.0) {
        return true;
    }
    let now = ((n.keys.now)() / 1000) as i64;
    let calls = t.calls.get().map(Vec::as_slice).unwrap_or(&[]);
    holds_valid_token(&n.access.authorizer.lock().unwrap(), &peer.0, now, calls)
}

/// Does this node renew the key of the network itself?
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyRole {
    /// Yes.
    Leads,
    /// The node that invited this one does.
    Follows,
    /// A root manages the network, and no own token gives this node `node.key.renew`.
    Right,
    /// It invites nobody, so nobody would follow it.
    Alone,
}

impl KeyRole {
    /// The role as `admin.key.status` names it.
    pub fn code(&self) -> &'static str {
        match self {
            KeyRole::Leads => "leads",
            KeyRole::Follows => "follows",
            KeyRole::Right => "right",
            KeyRole::Alone => "alone",
        }
    }
}

/// Has somebody excluded this node in a network with a root? Then its renewals count nowhere,
/// whatever it says itself.
pub fn is_shut_out(t: &KeyTrust) -> bool {
    let n = &t.setup;
    !strict_of(t).is_empty() && excluded_now(n, &n.identity.peer_id.0)
}

/// What a leading node signs with: its invitation root, or its own key with this token.
pub(crate) enum KeySigner {
    InviteRoot,
    Token(TokenBundle),
}

/// The signer for a renewal; `None` without an invitation root.
pub(crate) fn signer_of<'a>(n: &'a NodeSetup, s: &'a KeySigner) -> Option<RenewalSigner<'a>> {
    match s {
        KeySigner::InviteRoot => n.invite_root.as_ref().map(RenewalSigner::Root),
        KeySigner::Token(token) => Some(RenewalSigner::Identity {
            identity: &n.identity,
            token: Some(token),
        }),
    }
}

/// The role of this node at `at` (Unix time in ms).
pub fn key_role(t: &KeyTrust, at: u64) -> KeyRole {
    let guest = t.setup.key_todo.lock().unwrap().guest;
    role_of(t, guest, at).err().unwrap_or(KeyRole::Leads)
}

/// What a leading node signs with, otherwise its role; `guest` as `renewals.todo` says.
pub(crate) fn role_of(t: &KeyTrust, guest: bool, at: u64) -> Result<KeySigner, KeyRole> {
    let n = &t.setup;
    let strict = strict_of(t);
    if !strict.is_empty() {
        let own = &n.identity.peer_id.0;
        let held = n.admin.lock().unwrap().held.clone();
        let token = held
            .into_iter()
            .find(|b| token_allows(n, own, Some(b), at, &strict));
        return token.map(KeySigner::Token).ok_or(KeyRole::Right);
    }
    if guest {
        return Err(KeyRole::Follows);
    }
    match n.invite_root {
        Some(_) => Ok(KeySigner::InviteRoot),
        None => Err(KeyRole::Alone),
    }
}

/// Does the word of this renewal count at `at` on nodes that hear of it only then? With a token
/// only while it is valid.
pub fn counts_at(t: &KeyTrust, r: &Renewal, e: &RenewalEntry, at: u64) -> bool {
    let n = &t.setup;
    let strict = strict_of(t);
    if strict.contains(&r.signer) {
        return true;
    }
    if excluded_now(n, &r.signer) || is_lost(n, &r.signer) {
        return false;
    }
    strict.is_empty() || token_allows(n, &r.signer, e.token.as_ref(), at, &strict)
}

/// What this node hands over. A renewal whose signer no longer counts, e.g. because its token has
/// run out, others would refuse and ask for again and again: it is left out if the rest says the
/// same.
pub fn offered_renewals(t: &KeyTrust) -> Vec<KnownRenewal> {
    let keys = &t.setup.keys;
    let now = (keys.now)();
    let ring = keys.ring.lock().unwrap().clone();
    let mut good = ring.renewals.clone();
    good.retain(|x| counts_at(t, &x.renewal, &x.entry, now));
    let said: Vec<&Renewal> = good.iter().map(|x| &x.renewal).collect();
    let less = said.len() < ring.renewals.len();
    if less && say_all(&ring, &said, now, None) {
        return good;
    }
    ring.renewals
}
