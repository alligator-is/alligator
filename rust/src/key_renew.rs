//! A node renews the `appKey` of its network itself (SPEC 2.6, PLANUNG GS2, GS5): on request, when an
//! own device is lost, for those who are to be excluded, and when two nodes have renewed at the same
//! time and one of them did not know an exclusion. Same behaviour as js/src/key-renew.ts and
//! go/key_renew.go.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use crate::audit::{audit, now_ms};
use crate::authorizer::{TokenBundle, token_ref};
use crate::cbor::Value;
use crate::identity::{PeerId, parse_peer_id};
use crate::invite_devices::{OwnDevice, from_group};
use crate::invite_records::{InviteRecord, load_invite_records};
use crate::key_todo::{
    KeyTodo, KeyTodoPeer, KeyTodoState, drop_key_todo, put_key_todo, save_key_todo, waiting_of,
};
use crate::key_trust::{
    KeyRole, KeySigner, KeyTrust, counts_at, devices_of, devices_to_ask, dir_of, firm_ids,
    is_shut_out, read_devices, role_of, signer_of,
};
use crate::node::load_held_from;
use crate::renewals::{
    KeyRing, MAX_RENEWAL_MARKS, RENEWAL_FAST_MS, RENEWAL_MARK_KEEP_MS, Renewal, RenewalChange,
    RenewalTrust, TakeResult, from_future, is_excluded, key_times, make_renewal, misses_exclusion,
    renewal_mark, resign_renewal, ring_keys, ring_marks, room_for_renewal, say_all, take_renewal,
};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_INTERNAL, CODE_TOO_MANY, Call, CallError, ServiceMethod, call_error,
    handler,
};

/// IDs of the two admin methods.
#[derive(Debug, Clone, Copy)]
pub struct AdminKeyIds {
    pub status: u64,
    pub renew: u64,
}

/// IDs of the two admin methods if the caller picks no others.
pub const ADMIN_KEY_IDS: AdminKeyIds = AdminKeyIds {
    status: 95,
    renew: 96,
};
const DAY_MS: u64 = 86_400_000;
/// By itself a node renews at most this often (ms); who is to be excluded waits until then, except
/// lost devices.
pub const KEY_RENEW_EVERY_MS: u64 = 7 * DAY_MS;
/// Several nodes may have the same reason to renew: each waits a random part of this time (ms).
pub const KEY_RENEW_SPREAD_MS: u64 = 3_600_000;
/// The same for a lost device: the node where it was reported does it at once, the others only if
/// that one did not.
pub const KEY_RENEW_LOST_MS: u64 = 600_000;
/// A renewal whose token runs out within this time (ms) is signed once more.
pub const KEY_RESIGN_MS: u64 = 7 * DAY_MS;

/// The renewals a running node makes itself.
pub struct KeyRenew {
    pub trust: Arc<KeyTrust>,
    /// The ring has something new from this node: write it, cut off who is excluded, tell the
    /// peers. Called without a lock.
    changed: Box<dyn Fn() + Send + Sync>,
    /// Part of the waiting times, 0 to 1: drawn once per start.
    part: f64,
    /// Since when an exclusion is missing in the newest key.
    missing: Mutex<Option<u64>>,
}

/// `changed`: the ring has something new from this node; `part`: which part of its waiting times it
/// waits (0 to 1), `None` = a random one.
pub fn create_key_renew(
    trust: Arc<KeyTrust>,
    changed: Box<dyn Fn() + Send + Sync>,
    part: Option<f64>,
) -> Arc<KeyRenew> {
    Arc::new(KeyRenew {
        trust,
        changed,
        part: part.unwrap_or_else(random_part),
        missing: Mutex::new(None),
    })
}

fn random_part() -> f64 {
    let mut b = [0; 4];
    // without randomness all wait the longest
    match getrandom::fill(&mut b) {
        Ok(()) => f64::from(u32::from_le_bytes(b)) / f64::from(u32::MAX),
        Err(_) => 1.0,
    }
}

/// What an admin asks for.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KeyRenewRequest {
    pub fast: bool,
    /// No new key within 7 days after the last one: who is to be excluded waits.
    pub later: bool,
    pub out: Vec<PeerId>,
    pub back: Vec<PeerId>,
}

fn bad(message: &str) -> CallError {
    call_error(CODE_BAD_REQUEST, Some(message))
}

fn internal(e: impl std::fmt::Display) -> CallError {
    call_error(CODE_INTERNAL, Some(&e.to_string()))
}

fn refused(role: KeyRole) -> CallError {
    bad(match role {
        KeyRole::Follows => "the node that invited this one renews the key",
        KeyRole::Right => "no token gives this node the right to renew the key",
        _ => "invitations are off, no other node would follow",
    })
}

/// A look at `renewals.todo` and what follows from it: locked the whole time, so that two never
/// renew side by side. The ring is only locked in between.
struct Work<'a> {
    k: &'a KeyRenew,
    todo: &'a mut KeyTodo,
    now: u64,
    /// The ring has changed.
    news: bool,
    /// The list has to be written, but only after the ring.
    unsaved: bool,
}

fn work<T>(
    k: &KeyRenew,
    f: impl FnOnce(&mut Work) -> Result<T, CallError>,
) -> Result<T, CallError> {
    let n = &k.trust.setup;
    let (r, news, unsaved) = {
        let mut todo = n.key_todo.lock().unwrap();
        let mut w = Work {
            k,
            todo: &mut todo,
            now: (n.keys.now)(),
            news: false,
            unsaved: false,
        };
        (f(&mut w), w.news, w.unsaved)
    };
    // also after an error: the ring has the new key, whatever else went wrong
    if news {
        (k.changed)();
    }
    // first the ring: if the node ends between the two, nobody is written down as excluded who is not
    let saved = match unsaved {
        true => save_key_todo(&dir_of(n), &n.key_todo.lock().unwrap()).map_err(internal),
        false => Ok(()),
    };
    r.and_then(|r| saved.map(|()| r))
}

fn save(w: &Work) -> Result<(), CallError> {
    save_key_todo(&dir_of(&w.k.trust.setup), w.todo).map_err(internal)
}

fn role(w: &Work, at: u64) -> Result<KeySigner, KeyRole> {
    role_of(&w.k.trust, w.todo.guest, at)
}

fn put(w: &mut Work, peer: &PeerId, state: KeyTodoState) {
    let entry = KeyTodoPeer {
        peer: peer.clone(),
        since: w.now,
        state,
    };
    put_key_todo(w.todo, entry);
}

/// Peer ID and invitation root of an own device, otherwise only the peer ID: both are excluded.
fn ids_of(devices: &[OwnDevice], peer: &PeerId) -> Vec<Vec<u8>> {
    let device = devices.iter().find(|d| d.peer == peer.0);
    let root = device.map(|d| d.root_id.clone());
    [peer.0.clone()].into_iter().chain(root).collect()
}

/// This node and its devices that are not lost.
fn own_peers(w: &Work, devices: &[OwnDevice]) -> Vec<PeerId> {
    let own = [w.k.trust.setup.identity.peer_id.clone()].into_iter();
    let devices = devices.iter().filter(|d| !d.lost);
    own.chain(devices.map(|d| PeerId(d.peer.clone()))).collect()
}

/// Renews the key now and excludes everybody who was waiting for it. The own devices come back if
/// somebody has excluded them, e.g. a thief with one of them. Returns from when the new key applies.
fn renew(w: &mut Work, c: &KeyRenewRequest) -> Result<u64, CallError> {
    let n = w.k.trust.setup.clone();
    let signer = role(w, w.now).map_err(refused)?;
    let signer = signer_of(&n, &signer).ok_or_else(|| refused(KeyRole::Alone))?;
    if from_future(&n.keys.ring.lock().unwrap(), w.now).is_some() {
        let text = "the last renewal is from the future: a clock is wrong";
        return Err(bad(text));
    }
    // without the list a lost device would keep its root, and an own one could stay excluded
    let devices = devices_to_ask(&n)?;
    let firm = firm_ids(&w.k.trust);
    let own = own_peers(w, &devices);
    let mut peers = c.out.clone();
    peers.extend(waiting_of(w.todo).map(|x| x.peer.clone()));
    let mut seen = HashSet::new();
    peers.retain(|p| !c.back.contains(p) && !own.contains(p) && seen.insert(p.clone()));
    let out: Vec<_> = peers.iter().flat_map(|p| ids_of(&devices, p)).collect();
    let from = {
        let mut ring = n.keys.ring.lock().unwrap();
        // who is named is readmitted in any case: others may have heard of an exclusion that this
        // node has not
        let mut back: Vec<_> = c.back.iter().flat_map(|p| ids_of(&devices, p)).collect();
        let own = own.iter().flat_map(|p| ids_of(&devices, p));
        back.extend(own.filter(|id| is_excluded(&ring, id)));
        // one place is for the node itself, if somebody has excluded it
        let most = MAX_RENEWAL_MARKS - 1;
        if out.len() + back.len() > most {
            let text = format!("at most {most} exclusions and readmissions at once");
            return Err(bad(&text));
        }
        let change = RenewalChange {
            fast: c.fast,
            out,
            back,
            firm: firm.clone(),
        };
        let (entry, key) = make_renewal(&ring, &signer, w.now, &change, None).map_err(internal)?;
        let trust = RenewalTrust { by: vec![], firm };
        let took = take_renewal(&mut ring, &entry, &[key], w.now, |_, _| Some(trust));
        if took != TakeResult::Ok {
            return Err(internal(format!("own renewal: {}", took.code())));
        }
        ring_keys(&ring)[0].from
    };
    (w.news, w.unsaved) = (true, true);
    *w.k.missing.lock().unwrap() = None;
    for p in &peers {
        put(w, p, KeyTodoState::Done);
    }
    for p in &c.back {
        drop_key_todo(w.todo, p);
    }
    let detail = format!("key renewed, {} out", peers.len());
    audit(
        &mut n.audit.lock().unwrap(),
        "invite",
        None,
        None,
        &detail,
        now_ms(),
    );
    Ok(from)
}

/// The answer to [`request_renewal`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KeyRenewed {
    /// From when the new key applies; `None` if it was only noted who is to be excluded.
    pub from: Option<u64>,
    /// Other known devices of the excluded peers.
    pub also: Vec<PeerId>,
}

/// Whom this node knows as other devices of somebody who is to be excluded, and who stays: an
/// exclusion names a peer, not a person. The caller hears of them and may exclude them too.
fn also_known(w: &Work, out: &[PeerId]) -> Vec<PeerId> {
    let n = &w.k.trust.setup;
    let held = n.admin.lock().unwrap().held.clone();
    let from = |b: &TokenBundle| load_held_from(&n.path, &token_ref(&b.token));
    let groups = held.iter().filter_map(from).map(|f| from_group(&f));
    let groups = groups.filter(|g| g.iter().any(|p| out.contains(p)));
    let mut also: Vec<PeerId> = groups.flatten().collect();
    let own = own_peers(w, &devices_of(n));
    let ring = n.keys.ring.lock().unwrap();
    let mut seen = HashSet::new();
    also.retain(|p| {
        let stays = !out.contains(p) && !own.contains(p) && !is_excluded(&ring, &p.0);
        stays && seen.insert(p.clone())
    });
    also
}

/// `admin.key.renew`: checks the request; with `later` it may only note who is to be excluded. Not
/// too many in a row. After an error everything is as before.
pub fn request_renewal(k: &KeyRenew, c: &KeyRenewRequest) -> Result<KeyRenewed, CallError> {
    work(k, |w| {
        let before = w.todo.clone();
        let r = request(w, c);
        if r.is_err() && !w.news {
            *w.todo = before;
        }
        r
    })
}

fn request(w: &mut Work, c: &KeyRenewRequest) -> Result<KeyRenewed, CallError> {
    let n = w.k.trust.setup.clone();
    role(w, w.now).map_err(refused)?;
    if is_shut_out(&w.k.trust) {
        let text = "this node is excluded itself: somebody else has to readmit it";
        return Err(bad(text));
    }
    let own = own_peers(w, &devices_of(&n));
    if let Some(p) = c.out.iter().find(|p| own.contains(p)) {
        return Err(bad(match *p == n.identity.peer_id {
            true => "this node cannot exclude itself",
            false => "an own device: report it lost instead",
        }));
    }
    let (room, back, next) = {
        let ring = n.keys.ring.lock().unwrap();
        let mut back = c.back.clone();
        back.retain(|p| is_excluded(&ring, &p.0));
        (room_for_renewal(&ring, w.now), back, next_renewal(&ring))
    };
    // Before anything is noted. Who is to be excluded now does not wait: a thief could use up the
    // room.
    let urgent = !c.later && !c.out.is_empty();
    if !room && !urgent && (!c.later || !back.is_empty()) {
        let text = "renewed too often: wait until the next key applies";
        return Err(call_error(CODE_TOO_MANY, Some(text)));
    }
    let also = also_known(w, &c.out);
    let renewed = |from: u64| {
        let from = Some(from);
        KeyRenewed { from, also }
    };
    if !c.later {
        return renew(w, c).map(renewed);
    }
    for p in &c.out {
        put(w, p, KeyTodoState::Wait);
    }
    for p in &c.back {
        if waiting_of(w.todo).any(|x| x.peer == *p) {
            drop_key_todo(w.todo, p);
        }
    }
    if !back.is_empty() || (room && w.now >= next) {
        return renew(w, &KeyRenewRequest { back, ..c.clone() }).map(renewed);
    }
    save(w)?;
    Ok(KeyRenewed {
        from: None,
        ..renewed(0)
    })
}

/// From when on a node renews by itself again.
fn next_renewal(ring: &KeyRing) -> u64 {
    let last = ring.last.map_or(0, |k| k.seq);
    ring_keys(ring)[0]
        .seq
        .max(last)
        .saturating_add(KEY_RENEW_EVERY_MS)
}

/// An own device is lost: where it was `reported`, the key is renewed at once and takes over after
/// an hour. The other own devices wait whether that one could do it. True if there is a new key.
/// After an error the device stays on the list, and [`key_duty`] tries again.
pub fn device_lost(k: &KeyRenew, peer: &PeerId, reported: bool) -> Result<bool, CallError> {
    work(k, |w| {
        if role(w, w.now).is_err() || is_shut_out(&w.k.trust) {
            return Ok(false);
        }
        put(w, peer, KeyTodoState::Soon);
        let saved = save(w);
        if reported {
            return renew(w, &fast()).map(|_| true);
        }
        saved.map(|_| false)
    })
}

fn fast() -> KeyRenewRequest {
    KeyRenewRequest {
        fast: true,
        ..Default::default()
    }
}

/// Takes out who has been excluded meanwhile by somebody else, or invited again, and whose exclusion
/// is long over. A lost device that is no longer excluded is to be excluded again: only a node that
/// did not know of the loss can have readmitted it.
fn settle_todo(w: &mut Work, mut lost: Vec<OwnDevice>) -> Result<(), CallError> {
    let n = w.k.trust.setup.clone();
    let had = w.todo.clone();
    let now = w.now;
    let over = |x: &KeyTodoPeer| x.since.saturating_add(RENEWAL_MARK_KEEP_MS) <= now;
    {
        let ring = n.keys.ring.lock().unwrap();
        let out = |d: &OwnDevice| is_excluded(&ring, &d.peer) && is_excluded(&ring, &d.root_id);
        lost.retain(|d| d.lost && !out(d));
    }
    let is_lost = |x: &KeyTodoPeer| lost.iter().any(|d| d.peer == x.peer.0);
    let peers = &mut w.todo.peers;
    peers.retain(|x| x.state != KeyTodoState::Done || !over(x));
    for x in peers.iter_mut() {
        if x.state == KeyTodoState::Done && is_lost(x) {
            (x.state, x.since) = (KeyTodoState::Soon, now);
        }
    }
    // Done, but the ring says nothing about it: renewals.key was not written any more, or it is gone.
    // Not at the very end, when the ring has already dropped it.
    if peers.iter().any(|x| x.state == KeyTodoState::Done) {
        let told = ring_marks(&n.keys.ring.lock().unwrap());
        let told: HashSet<_> = told.iter().map(|m| m.who).collect();
        let young = |x: &KeyTodoPeer| x.since.saturating_add(RENEWAL_MARK_KEEP_MS - DAY_MS) > now;
        let done = peers.iter_mut().filter(|x| x.state == KeyTodoState::Done);
        for x in done.filter(|x| young(x) && !told.contains(&renewal_mark(&x.peer.0))) {
            x.state = KeyTodoState::Wait;
        }
    }
    if peers.iter().any(|x| x.state != KeyTodoState::Done) {
        // who redeemed what when, and when that invitation was made
        let redeemed: Vec<(Vec<u8>, u64, u64)> = {
            let _g = n.invite_lock.lock().unwrap();
            let records = load_invite_records(&dir_of(&n));
            let ms = |s: u64| s.saturating_mul(1000);
            let of = |r: InviteRecord| {
                let made = ms(r.created);
                r.redeemed
                    .into_iter()
                    .map(move |d| (d.peer, ms(d.time), made))
            };
            records.into_iter().flat_map(of).collect()
        };
        let ring = n.keys.ring.lock().unwrap();
        for x in peers.iter_mut().filter(|x| x.state != KeyTodoState::Done) {
            if is_excluded(&ring, &x.peer.0) && !is_lost(x) {
                x.state = KeyTodoState::Done;
            }
        }
        // invited again: only an invitation made after that counts, an older one the peer may have
        // known all along
        let again = |x: &KeyTodoPeer| {
            let newer = |(p, at, made): &(Vec<u8>, u64, u64)| {
                *p == x.peer.0 && *at > x.since && *made > x.since
            };
            redeemed.iter().any(newer)
        };
        peers.retain(|x| x.state == KeyTodoState::Done || !again(x));
    }
    if *w.todo != had {
        save(w)?;
    }
    Ok(())
}

/// Looks whether there is a reason to renew, or to sign once more; called again and again while the
/// node runs.
pub fn key_duty(k: &KeyRenew) -> Result<(), CallError> {
    work(k, duty)
}

fn part_of(k: &KeyRenew, ms: u64) -> u64 {
    (k.part * ms as f64) as u64
}

fn duty(w: &mut Work) -> Result<(), CallError> {
    let (k, now) = (w.k, w.now);
    // as long as nobody knows who is lost, no renewal seems to count: it would sign with every look
    let Some(devices) = read_devices(&k.trust.setup) else {
        return Ok(());
    };
    settle_todo(w, devices)?;
    let ring = &k.trust.setup.keys.ring;
    // as long as the last renewal is from the future, none can follow it: the status says so
    if from_future(&ring.lock().unwrap(), now).is_some() {
        return Ok(());
    }
    let waiting: Vec<_> = waiting_of(w.todo).cloned().collect();
    let (missing, never, newest, next) = {
        let ring = ring.lock().unwrap();
        (
            misses_exclusion(&ring, now),
            ring.renewals.is_empty(),
            ring_keys(&ring)[0],
            next_renewal(&ring),
        )
    };
    if !missing {
        *k.missing.lock().unwrap() = None;
    }
    if waiting.is_empty() && never {
        return Ok(());
    }
    let Ok(signer) = role(w, now) else {
        return Ok(());
    };
    if is_shut_out(&k.trust) {
        return Ok(());
    }
    let due = |since: u64, ms: u64| now >= since.saturating_add(part_of(k, ms));
    let mut soon = waiting.iter().filter(|x| x.state == KeyTodoState::Soon);
    if soon.any(|x| due(x.since, KEY_RENEW_LOST_MS)) {
        return renew(w, &fast()).map(drop);
    }
    if missing {
        let since = *k.missing.lock().unwrap().get_or_insert(now);
        let fast = newest.from.saturating_sub(newest.seq) <= RENEWAL_FAST_MS;
        let spread = if fast {
            KEY_RENEW_LOST_MS
        } else {
            KEY_RENEW_SPREAD_MS
        };
        if due(since, spread) {
            let request = KeyRenewRequest {
                fast,
                ..Default::default()
            };
            renew(w, &request)?;
        }
        return Ok(());
    }
    if waiting.iter().any(|x| x.state == KeyTodoState::Wait) && due(next, KEY_RENEW_SPREAD_MS) {
        return renew(w, &KeyRenewRequest::default()).map(drop);
    }
    if never {
        return Ok(());
    }
    sign_again(w, &signer)
}

/// Who hears of a renewal only later has to be able to check the token of its signer. Not all at
/// the same time.
fn sign_again(w: &mut Work, signer: &KeySigner) -> Result<(), CallError> {
    let (k, now) = (w.k, w.now);
    let n = &k.trust.setup;
    let ahead = (now + KEY_RESIGN_MS).saturating_sub(part_of(k, KEY_RESIGN_MS / 7));
    let ring = n.keys.ring.lock().unwrap().clone();
    let lasting = ring.renewals.iter();
    let lasting = lasting.filter(|x| counts_at(&k.trust, &x.renewal, &x.entry, ahead));
    let lasting: Vec<&Renewal> = lasting.map(|x| &x.renewal).collect();
    let Some(signer) = signer_of(n, signer) else {
        return Ok(());
    };
    if say_all(&ring, &lasting, now, Some(&signer)) || role(w, ahead).is_err() {
        return Ok(());
    }
    let firm = firm_ids(&k.trust);
    let mut ring = n.keys.ring.lock().unwrap();
    let entry = resign_renewal(&ring, &signer, now).map_err(internal)?;
    let trust = RenewalTrust { by: vec![], firm };
    let took = take_renewal(&mut ring, &entry, &[], now, |_, _| Some(trust));
    w.news = took == TakeResult::Ok;
    Ok(())
}

// ---- Admin API (11.1) ----

fn t(s: &str) -> Value {
    Value::Text(s.into())
}

fn int(n: u64) -> Value {
    Value::Int(n.into())
}

/// `admin-key-status` (appendix C): never a key, only times and who is excluded, as far as this node
/// knows the peer.
pub fn key_status(k: &KeyRenew) -> Value {
    let n = &k.trust.setup;
    let devices = devices_of(n);
    let todo = n.key_todo.lock().unwrap().clone();
    let now = (n.keys.now)();
    let role = role_of(&k.trust, todo.guest, now).err();
    let (times, renews, future, mut marks) = {
        let ring = n.keys.ring.lock().unwrap();
        let (renews, future) = (next_renewal(&ring).max(now), from_future(&ring, now));
        (key_times(&ring, now), renews, future, ring_marks(&ring))
    };
    let mut known = HashMap::new();
    let peers = todo.peers.iter().map(|x| &x.peer.0);
    for p in peers.chain(devices.iter().map(|d| &d.peer)) {
        known.entry(renewal_mark(p)).or_insert(p);
    }
    let roots: HashSet<_> = devices.iter().map(|d| renewal_mark(&d.root_id)).collect();
    marks.retain(|m| m.out && !roots.contains(&m.who));
    marks.sort_by_key(|m| std::cmp::Reverse(m.at));
    let out = marks.iter().map(|m| {
        let peer = known.get(&m.who).map(|p| Value::Bytes(p.to_vec()));
        Value::Map(vec![
            (t("peer"), peer.unwrap_or(Value::Null)),
            (t("time"), int(m.at)),
        ])
    });
    let waiting = waiting_of(&todo).map(|x| {
        Value::Map(vec![
            (t("peer"), Value::Bytes(x.peer.0.clone())),
            (t("time"), int(x.since)),
        ])
    });
    let wait = waiting_of(&todo).any(|x| x.state == KeyTodoState::Wait);
    let or_null = |x: Option<u64>| x.map_or(Value::Null, int);
    let mut fields = vec![
        (t("role"), t(role.unwrap_or(KeyRole::Leads).code())),
        (t("since"), int(times.since)),
        (t("next"), or_null(times.next)),
        (t("old"), or_null(times.old)),
        (t("out"), Value::Array(out.collect())),
        (t("waiting"), Value::Array(waiting.collect())),
        (t("renews"), or_null(wait.then_some(renews))),
    ];
    fields.extend(future.map(|at| (t("future"), int(at))));
    Value::Map(fields)
}

fn peers_arg(v: &Value, name: &str) -> Result<Vec<PeerId>, CallError> {
    let list = match v {
        Value::Array(list) if list.len() <= MAX_RENEWAL_MARKS => list,
        _ => return Err(bad(&format!("args[0].{name}: list of peer IDs"))),
    };
    let peer = |(i, x): (usize, &Value)| {
        match x {
            Value::Bytes(b) => parse_peer_id(b).ok(),
            _ => None,
        }
        .ok_or_else(|| bad(&format!("args[0].{name}[{i}]: not a valid peer ID")))
    };
    list.iter().enumerate().map(peer).collect()
}

fn request_arg(v: Option<&Value>) -> Result<KeyRenewRequest, CallError> {
    let mut c = KeyRenewRequest::default();
    let fields = match v {
        None => return Ok(c),
        Some(Value::Map(fields)) => fields,
        Some(_) => return Err(bad("[? {}]")),
    };
    for (name, x) in fields {
        let Value::Text(name) = name else {
            return Err(bad("[? {}]"));
        };
        let flag = || match x {
            Value::Bool(on) => Ok(*on),
            _ => Err(bad(&format!("args[0].{name}: bool"))),
        };
        match name.as_str() {
            "out" => c.out = peers_arg(x, name)?,
            "back" => c.back = peers_arg(x, name)?,
            "fast" => c.fast = flag()?,
            "later" => c.later = flag()?,
            _ => return Err(bad(&format!("args[0].{name}: unknown"))),
        }
    }
    Ok(c)
}

/// `admin.key.status []` and `admin.key.renew [? {? fast, ? later, ? out, ? back}]` (11.1).
pub fn admin_key_methods(k: &Arc<KeyRenew>, ids: &AdminKeyIds) -> Vec<ServiceMethod> {
    let method = |name: &str, id: u64, f: fn(&KeyRenew, &Call) -> Result<Value, CallError>| {
        let k = k.clone();
        ServiceMethod {
            name: name.into(),
            id,
            handler: handler(move |c: Call| {
                let k = k.clone();
                async move { f(&k, &c) }
            }),
            describe: crate::schema::admin_describe(name),
        }
    };
    vec![
        method("admin.key.status", ids.status, |k, c| {
            if !c.args.is_empty() {
                return Err(bad("[]"));
            }
            Ok(key_status(k))
        }),
        method("admin.key.renew", ids.renew, |k, c| {
            if c.args.len() > 1 {
                return Err(bad("[? {}]"));
            }
            let r = request_renewal(k, &request_arg(c.args.first())?)?;
            let also = r.also.into_iter().map(|p| Value::Bytes(p.0)).collect();
            Ok(Value::Map(vec![
                (t("from"), r.from.map_or(Value::Null, int)),
                (t("also"), Value::Array(also)),
            ]))
        }),
    ]
}
