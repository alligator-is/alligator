//! Redeeming at A: `$invite` (EL9–EL12, step 4c.4), with the brake, the shared handles
//! of the node and the hook that waits for the confirmation (EL14).

use crate::access::{Access, bundle_from_value, bundle_value};
use crate::audit::{AuditLog, audit, now_ms};
use crate::authorizer::{AddResult, TokenBundle, check_foreign_token, revoke_by, token_ref};
use crate::biscuit::token_revocation_ids;
use crate::cbor::{Value, encode_value};
use crate::identity::PeerId;
use crate::invite::{
    INVITE_CODE_LEN, INVITE_CONFIRM, INVITE_DEVICE, INVITE_MUTUAL, invite_code_hash,
};
use crate::invite_admin::now_s;
use crate::invite_confirm::{INVITE_CONFIRM_WAIT, InvitePending, InviteWaiting};
use crate::invite_create::t;
use crate::invite_devices::{add_device, devices_value};
use crate::invite_records::{
    InviteRecord, InviteRedemption, decode_invite_record, int, invite_record_done,
    load_invite_records, names_value, renewed_for, save_invite_record, text_or_null,
};
use crate::invites::{INVITE_DIR, InviteGrant, bad, hex, issue_invite_token};
use crate::issue::{Root, sign_revocation};
use crate::key_todo::{KeyTodo, note_founder, waiting_of};
use crate::node::NodeSetup;
use crate::node::{
    HeldFrom, KeyHooks, NodeAdmin, keep_foreign_token, load_held_from, remove_held, save_held_from,
};
use crate::node_keys::NodeKeys;
use crate::renewals::is_excluded;
use crate::revocations::{
    RevocationResult, RevocationStore, add_revocation, revocations_since, revoked_ids,
};
use crate::rpc::{CODE_FORBIDDEN, CODE_TOO_MANY, InviteHook, InviteQuery};
use crate::rpc::{CODE_INTERNAL, CallError, call_error};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

// ---------------------------------------------------------------------------
// Redeeming at A: $invite (EL9–EL12, step 4c.4)

/// Failed attempts per IPv4 address, IPv6 /64 or relay peer (EL11, SPEC 9.2; fixed, not in
/// `limits`; a valid code still goes through, RF5, IW7) …
pub const INVITE_FAILURES: u32 = 5;
/// … within this window, then 429 until it ends.
pub const INVITE_WINDOW: std::time::Duration = std::time::Duration::from_secs(600);
/// Redemptions at the same time in the node, and at each relay on its own.
pub const INVITE_CONCURRENT: usize = 4;
/// Attempts with a valid code per minute in the node, and at each relay on its own.
pub const INVITE_PER_MINUTE: u32 = 60;
/// CBOR size of the arguments without `back`, and with it (token, seal and root-pq-key in
/// profile `pq`).
pub const INVITE_ARGS_MAX: usize = 32;
/// Largest CBOR size of the `$invite` arguments with `back`, in bytes.
pub const INVITE_ARGS_BACK: usize = 12_288;
/// The one text of every refusal (EL10): no oracle, the reason is only in the audit log.
pub const INVITE_REFUSED: &str = "invite";
/// Text of 429 (EL11).
pub const INVITE_TOO_MANY: &str = "too many invite attempts";

/// The counter-token of `back` (EL15, PLANUNG IC1): root ID of B's invitation root and
/// token.
#[derive(Clone, Debug)]
pub struct InviteBack {
    pub root_id: Vec<u8>,
    pub bundle: TokenBundle,
}

/// Checks the arguments of `$invite` (EL10, EL11, IC1): `[code: bstr .size 16, ? back:
/// [root-id, token-result]]`. The same messages in TS, Go and Rust (11.1).
pub fn invite_args(args: &[Value]) -> Result<(Vec<u8>, Option<InviteBack>), CallError> {
    if args.is_empty() || args.len() > 2 {
        return Err(bad("[code, ? back]"));
    }
    let limit = if args.len() > 1 {
        INVITE_ARGS_BACK
    } else {
        INVITE_ARGS_MAX
    };
    if encode_value(&Value::Array(args.to_vec())).map_or(true, |b| b.len() > limit) {
        return Err(bad("arguments too large"));
    }
    let code = match &args[0] {
        Value::Bytes(b) if b.len() == INVITE_CODE_LEN => b.clone(),
        _ => return Err(bad(&format!("code must be {INVITE_CODE_LEN} bytes"))),
    };
    let back = match args.get(1) {
        None => None,
        Some(Value::Array(x)) if x.len() == 2 => match (&x[0], bundle_from_value(&x[1])) {
            (Value::Bytes(root_id), Some(bundle)) => Some(InviteBack {
                root_id: root_id.clone(),
                bundle,
            }),
            _ => return Err(bad("back must be [root-id, token-result]")),
        },
        Some(_) => return Err(bad("back must be [root-id, token-result]")),
    };
    Ok((code, back))
}

/// What the invitation functions need of the node (shared handles).
#[derive(Clone)]
pub struct InviteShared {
    pub(crate) dir: PathBuf,
    pub(crate) path: PathBuf,
    pub(crate) root: Option<Root>,
    pub(crate) peer_id: PeerId,
    pub(crate) access: Arc<Access>,
    pub(crate) revocations: Arc<Mutex<RevocationStore>>,
    pub(crate) audit: Arc<Mutex<AuditLog>>,
    pub(crate) node: Arc<Mutex<NodeAdmin>>,
    pub(crate) lock: Arc<Mutex<()>>,
    pub(crate) renewing: Arc<tokio::sync::Mutex<()>>,
    pub(crate) keys: NodeKeys,
    pub(crate) key_todo: Arc<Mutex<KeyTodo>>,
    pub(crate) key_hooks: Arc<OnceLock<KeyHooks>>,
    pub(crate) waiting: Arc<InviteWaiting>,
    pub(crate) brake: Arc<Mutex<InviteBrake>>,
    /// `invite.groups` (empty without `invite`)
    pub(crate) groups: Vec<String>,
}

/// The handles of a node for redeeming, revoking and privacy (EL18, EL19).
pub fn invite_shared(n: &NodeSetup) -> InviteShared {
    InviteShared {
        dir: n.path.parent().map(Path::to_path_buf).unwrap_or_default(),
        path: n.path.clone(),
        root: n.invite_root.clone(),
        peer_id: n.identity.peer_id.clone(),
        access: n.access.clone(),
        revocations: n.revocations.clone(),
        audit: n.audit.clone(),
        node: n.admin.clone(),
        lock: n.invite_lock.clone(),
        renewing: n.renewing.clone(),
        keys: n.keys.clone(),
        key_todo: n.key_todo.clone(),
        key_hooks: n.key_hooks.clone(),
        waiting: n.invite_waiting.clone(),
        brake: n.invite_brake.clone(),
        groups: n
            .invite
            .as_ref()
            .map(|c| c.groups.clone())
            .unwrap_or_default(),
    }
}

/// Failed attempts per source; the share of the node (key "") and one of its own per relay
/// (RF5).
#[derive(Default)]
pub(crate) struct InviteBrake {
    fails: HashMap<String, (Instant, u32)>,
    shares: HashMap<String, Share>,
}

/// Removes what brakes nothing any more (13.3): failed attempts whose window is over and shares
/// without a running redemption whose minute is over. Whoever is braked now stays braked.
pub(crate) fn sweep_invite_brake(b: &Mutex<InviteBrake>, now: Instant) {
    let mut b = b.lock().unwrap();
    b.fails
        .retain(|_, (start, _)| now.duration_since(*start) < INVITE_WINDOW);
    b.shares
        .retain(|_, s| s.running > 0 || !minute_over(s, now));
}

/// Is the minute of `s` over, so that its attempts no longer count?
fn minute_over(s: &Share, now: Instant) -> bool {
    s.minute
        .is_none_or(|m| now.duration_since(m) >= std::time::Duration::from_secs(60))
}

/// Redemptions running and attempts in this minute.
#[derive(Default)]
struct Share {
    running: usize,
    minute: Option<Instant>,
    count: u32,
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

/// The handler of `$invite` for a node with `invite` (EL9–EL11, EL13–EL15, EL19): order
/// arguments, brake, code hash, expiry, uses, excluded, `back`, confirmation, issue. The same
/// peer gets its token again without a new use while the record exists. Records change under
/// the node's invitation lock, so of two redemptions with `uses: 1` exactly one wins; the wait
/// for a human runs outside, and after it the record is checked again. An invitation that
/// somebody redeemed who is excluded from the network, or is to be, is closed: that one knows
/// its text and could come back with a new key pair (2.6).
pub fn create_invite_hook(n: &NodeSetup) -> InviteHook {
    create_invite_hook_with(n, INVITE_CONFIRM_WAIT)
}

/// Like `create_invite_hook` with another wait for the confirmation (tests).
pub fn create_invite_hook_with(n: &NodeSetup, wait: std::time::Duration) -> InviteHook {
    let x = invite_shared(n);
    Arc::new(move |q: InviteQuery| {
        let x = x.clone();
        Box::pin(async move { redeem(&x, &q, wait).await })
    })
}

/// The record of an invitation by its code hash.
fn record_of(x: &InviteShared, id: &str, hash: &[u8]) -> Option<InviteRecord> {
    std::fs::read(x.dir.join(INVITE_DIR).join(id))
        .ok()
        .and_then(|b| decode_invite_record(&b))
        .filter(|r| ct_eq(&r.code_hash, hash))
}

/// What `peer` got for this invitation, as long as it is valid.
fn redeemed_by<'a>(r: &'a InviteRecord, peer: &PeerId, now: u64) -> Option<&'a InviteRedemption> {
    r.redeemed
        .iter()
        .find(|d| d.peer == peer.0 && d.until > now && !d.tokens.is_empty())
}

/// Would `peer` get a token for this code now, confirmation aside (RF5)? A used or expired one
/// counts as wrong.
fn redeemable(x: &InviteShared, code: &[u8], peer: &PeerId) -> bool {
    let hash = invite_code_hash(code);
    let _g = x.lock.lock().unwrap();
    let now = now_s();
    record_of(x, &hex(&hash[..8]), &hash)
        .is_some_and(|r| r.expires > now && r.uses > 0 || redeemed_by(&r, peer, now).is_some())
}

/// Ends a running redemption in the brake, also when the call is aborted.
struct Running<'a>(&'a Mutex<InviteBrake>, String);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        if let Some(s) = self.0.lock().unwrap().shares.get_mut(&self.1) {
            s.running -= 1;
        }
    }
}

/// What the brake says to one more `$invite`.
enum Entered {
    /// A valid code: it runs in this share.
    Share(String),
    /// A wrong code, counted as a failed attempt of its source.
    Counted,
    TooMany,
}

/// One more failed attempt of a source.
fn count_failure(b: &mut InviteBrake, from: &str, now: Instant) {
    b.fails.entry(from.into()).or_insert((now, 0)).1 += 1;
}

/// A new `$invite` from `from`. Only one with a valid code uses up the share of the node or the relay;
/// a wrong one counts for its source at once, so that many at the same time are not more than one
/// after the other (PLANUNG IW7).
fn enter(brake: &Mutex<InviteBrake>, from: &str, valid: bool, now: Instant) -> Entered {
    let mut b = brake.lock().unwrap();
    let start = b.fails.get(from).map(|f| f.0);
    if start.is_some_and(|s| now.duration_since(s) >= INVITE_WINDOW) {
        b.fails.remove(from);
    }
    if !valid {
        if b.fails.get(from).is_some_and(|f| f.1 >= INVITE_FAILURES) {
            return Entered::TooMany;
        }
        count_failure(&mut b, from, now);
        return Entered::Counted;
    }
    let key = if from.starts_with("relay:") { from } else { "" };
    let s = b.shares.entry(key.into()).or_default();
    if minute_over(s, now) {
        s.minute = Some(now);
        s.count = 0;
    }
    if s.running >= INVITE_CONCURRENT || s.count >= INVITE_PER_MINUTE {
        return Entered::TooMany;
    }
    s.count += 1;
    s.running += 1;
    Entered::Share(key.into())
}

enum Step {
    Done((Value, TokenBundle)),
    Wait(InvitePending),
}

async fn redeem(
    x: &InviteShared,
    q: &InviteQuery,
    wait: std::time::Duration,
) -> Result<(Value, TokenBundle), CallError> {
    let brake: &Mutex<InviteBrake> = &x.brake;
    let (code, back) = invite_args(&q.args)?;
    let log = |d: &str| {
        audit(
            &mut x.audit.lock().unwrap(),
            "invite",
            Some(&q.peer.0),
            None,
            d,
            now_ms(),
        );
    };
    let t = Instant::now();
    // everyone behind an address or a relay is one source: the wrong codes of one must not lock out
    // the valid code of another, nor use up the share of the node (RF5, PLANUNG IW7)
    let valid = redeemable(x, &code, &q.peer);
    let _running = match enter(brake, &q.from, valid, t) {
        Entered::Share(key) => Some(Running(brake, key)),
        Entered::Counted => None,
        Entered::TooMany => {
            log("rate");
            return Err(call_error(CODE_TOO_MANY, Some(INVITE_TOO_MANY)));
        }
    };
    let refuse = |reason: String| {
        // a wrong code has counted when it came in
        if valid {
            count_failure(&mut brake.lock().unwrap(), &q.from, t);
        }
        log(&reason);
        call_error(CODE_FORBIDDEN, Some(INVITE_REFUSED))
    };
    let declined = || refuse(format!("declined {}", hex(&invite_code_hash(&code)[..8])));
    let first = redeem_record(x, q, &code, back.as_ref(), false, &log, &refuse)?;
    let p = match first {
        Step::Done(v) => return Ok(v),
        Step::Wait(p) => p,
    };
    if !x.waiting.wait(p, wait).await {
        return Err(declined());
    }
    match redeem_record(x, q, &code, back.as_ref(), true, &log, &refuse)? {
        Step::Done(v) => Ok(v),
        Step::Wait(_) => Err(declined()),
    }
}

/// Checks `back` like `admin.tokens.put` with a root ID (EL15, EL16): holder = A.
fn check_back(x: &InviteShared, b: &InviteBack) -> Result<(), CallError> {
    let r = check_foreign_token(
        &x.access.authorizer.lock().unwrap(),
        &b.root_id,
        &x.peer_id.0,
        &b.bundle,
    );
    if r != AddResult::Ok {
        return Err(bad(&format!("back rejected: {}", r.code())));
    }
    Ok(())
}

/// Keeps the checked counter-token of `peer` in `held/` with `.root` (EL15), one per redemption: a new
/// one takes the place of the one before. `.from` binds it to the peer that gave it, so that it takes
/// nobody else's place among the 8 of a connection (PLANUNG IW3). One that is there already for
/// another reason stays as it is.
fn keep_back(
    x: &InviteShared,
    b: &InviteBack,
    id: &str,
    peer: &PeerId,
    now: u64,
) -> Result<(), CallError> {
    check_back(x, b)?;
    let r = token_ref(&b.bundle.token);
    let mut node = x.node.lock().unwrap();
    let back_of = |r: &[u8]| load_held_from(&x.path, r).filter(|f| f.back.is_some());
    let refs: Vec<Vec<u8>> = node.held.iter().map(|h| token_ref(&h.token)).collect();
    if refs.contains(&r) && back_of(&r).is_none() {
        return Ok(());
    }
    for old in refs.iter().filter(|o| **o != r) {
        if back_of(old).is_some_and(|f| f.back.as_deref() == Some(id) && f.peer == *peer) {
            remove_held(&x.path, &mut node, old);
        }
    }
    let from = HeldFrom {
        peer: peer.clone(),
        at: now,
        devices: Vec::new(),
        lost: Vec::new(),
        key: false,
        guest: false,
        settled: false,
        inviter: None,
        back: Some(id.into()),
    };
    save_held_from(&x.path, &token_ref(&b.bundle.token), &from)
        .and_then(|()| keep_foreign_token(&x.path, &mut node, &b.root_id, &b.bundle))
        .map(drop)
        .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))
}

/// Those of `groups` that the node still gives: some may have been taken out of `invite.groups`
/// since (PLANUNG IW6).
pub(crate) fn groups_now(x: &InviteShared, groups: &[String]) -> Vec<String> {
    let still = groups.iter().filter(|g| x.groups.contains(g));
    still.cloned().collect()
}

/// A token of the own invitation root as it goes out: in profile `pq` with the key of its seal.
pub(crate) fn with_root_key(root: &Root, token: Vec<u8>, seal: Option<Vec<u8>>) -> TokenBundle {
    let key = seal.as_ref().and(root.mldsa.as_ref());
    TokenBundle {
        token,
        root_pq_key: key.map(|m| m.public_key.clone()),
        seal,
        mandates: Vec::new(),
    }
}

fn redeem_record(
    x: &InviteShared,
    q: &InviteQuery,
    code: &[u8],
    back: Option<&InviteBack>,
    confirmed: bool,
    log: &dyn Fn(&str),
    refuse: &dyn Fn(String) -> CallError,
) -> Result<Step, CallError> {
    let hash = invite_code_hash(code);
    let id = hex(&hash[..8]);
    // the ring as it is now, never locked together with the others; the list of those to exclude
    // is locked before the invitation lock, as when the node renews the key
    let ring = x.keys.ring.lock().unwrap().clone();
    let mut todo = x.key_todo.lock().unwrap();
    let _g = x.lock.lock().unwrap();
    let Some(mut r) = record_of(x, &id, &hash) else {
        return Err(refuse("unknown".into()));
    };
    let Some(root) = &x.root else {
        return Err(refuse("unknown".into()));
    };
    let now = now_s();
    let result = |token: &[u8], seal: &Option<Vec<u8>>| {
        let b = with_root_key(root, token.to_vec(), seal.clone());
        let mut v = vec![Value::Bytes(root.root_id.clone()), bundle_value(&b)];
        // the other own devices, so that B reaches them and takes their reports (EL23)
        v.extend(devices_value(&x.dir, &q.peer.0));
        Step::Done((Value::Array(v), b))
    };
    // without the bit mutual, back is ignored (EL15)
    let back = back.filter(|_| r.flags & INVITE_MUTUAL != 0);
    // an own device: the roots are swapped (EL23)
    let device = r.flags & INVITE_DEVICE != 0;
    let keep = |b: &InviteBack| {
        keep_back(x, b, &id, &q.peer, now)?;
        if device {
            add_device(x, &q.peer.0, &b.root_id, b.bundle.root_pq_key.clone())?;
        }
        Ok::<(), CallError>(())
    };
    if let Some(d) = redeemed_by(&r, &q.peer, now) {
        if let Some(b) = back {
            keep(b)?;
        }
        log(&format!("ok {id}"));
        let (tk, sl) = d.tokens.last().unwrap();
        return Ok(result(tk, sl));
    }
    if r.expires <= now {
        return Err(refuse(format!("expired {id}")));
    }
    if r.uses == 0 {
        return Err(refuse(format!("used {id}")));
    }
    // excluded from the network, or waiting for the next key to be: then only an invitation made
    // after that is for it (2.6)
    let made = r.created.saturating_mul(1000);
    let out = |p: &[u8]| {
        is_excluded(&ring, p) || waiting_of(&todo).any(|w| w.peer.0 == p && made <= w.since)
    };
    if out(&q.peer.0) || r.redeemed.iter().any(|d| out(&d.peer)) {
        r.uses = 0;
        save_invite_record(&x.dir, &r)
            .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
        return Err(refuse(format!("closed {id}")));
    }
    let groups = groups_now(x, &r.groups);
    if groups.is_empty() {
        return Err(refuse(format!("scope {id}")));
    }
    if let Some(b) = back {
        check_back(x, b)?;
    }
    if device && back.is_none() {
        return Err(bad("device needs back"));
    }
    if r.flags & INVITE_CONFIRM != 0 && !confirmed {
        return Ok(Step::Wait(InvitePending {
            id,
            peer: q.peer.clone(),
            label: r.label.clone(),
            groups: r.groups.clone(),
            since: now_ms(),
        }));
    }
    let g = InviteGrant {
        holder: q.peer.0.clone(),
        groups,
        node: (!r.anywhere).then(|| x.peer_id.0.clone()),
        valid_s: r.valid_s,
        via: Vec::new(),
    };
    let b = issue_invite_token(root, &g, now)
        .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
    r.uses -= 1;
    r.redeemed.push(InviteRedemption {
        peer: q.peer.0.clone(),
        time: now,
        until: now + r.valid_s,
        tokens: vec![(b.token.clone(), b.seal.clone())],
        groups: None,
    });
    save_invite_record(&x.dir, &r).map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
    // somebody came into the network through this node: it never becomes a guest (2.6)
    note_founder(&x.dir, &mut todo).map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
    if let Some(bk) = back {
        keep(bk)?;
    }
    log(&format!("ok {id}"));
    Ok(result(&b.token, &b.seal))
}

/// Revokes the tokens of the redemptions `which` of a record with the invitation root
/// (EL18): one entry per token (`seq` after the highest of the root, `until` = expiry of
/// the redemption), taken over at once, then the redemptions leave the record and the invitation
/// is closed: who was revoked still knows the code, and a new peer ID costs nothing (PLANUNG IW4).
/// Returns the number of entries. Under the invitation lock.
pub(crate) fn revoke_redemptions(
    x: &InviteShared,
    r: &mut InviteRecord,
    which: &dyn Fn(&InviteRedemption) -> bool,
) -> Result<u64, CallError> {
    if x.root.is_none() {
        return Ok(0);
    }
    let mut count = 0;
    if r.redeemed.iter().any(which) {
        r.uses = 0;
    }
    for d in r.redeemed.iter().filter(|d| which(d)) {
        count += revoke_tokens(x, &d.tokens, d.until)?;
    }
    let before = r.redeemed.len();
    r.redeemed.retain(|d| !which(d));
    if r.redeemed.len() < before {
        r.uses = 0;
    }
    Ok(count)
}

/// Revokes these tokens of the invitation root at once, those that are not revoked yet: one entry each
/// (`seq` after the highest of the root, `until` as given). Returns the number of entries. Under the
/// invitation lock.
pub(crate) fn revoke_tokens(
    x: &InviteShared,
    tokens: &[(Vec<u8>, Option<Vec<u8>>)],
    until: u64,
) -> Result<u64, CallError> {
    let Some(root) = x.root.as_ref().filter(|_| !tokens.is_empty()) else {
        return Ok(0);
    };
    // the store and the authorizer are never locked together
    let (known, mut seq) = {
        let store = x.revocations.lock().unwrap();
        let seq = revocations_since(&store, &root.root_id, 0).map_or(0, |(_, m)| m);
        (revoked_ids(&store), seq)
    };
    let mut count = 0;
    for (token, _) in tokens {
        let ids = token_revocation_ids(token).unwrap_or_default();
        let Some(id0) = ids.into_iter().next().filter(|id| !known.contains(id)) else {
            continue;
        };
        seq += 1;
        let entry = sign_revocation(root, seq, &id0, until)
            .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
        let added = add_revocation(&mut x.revocations.lock().unwrap(), &entry, now_s() as i64);
        if let (RevocationResult::Ok, Some(rev)) = added {
            revoke_by(&mut x.access.authorizer.lock().unwrap(), &[(&rev).into()]);
        }
        count += 1;
    }
    Ok(count)
}

/// Writes the record back, or deletes it when it is done (EL19).
pub(crate) fn store_invite_record(dir: &Path, r: &InviteRecord) -> Result<(), CallError> {
    let res = if invite_record_done(r, now_s()) {
        match std::fs::remove_file(dir.join(INVITE_DIR).join(r.id())) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            x => x,
        }
    } else {
        save_invite_record(dir, r)
    };
    res.map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))
}

/// The peer's redemptions for `admin.privacy.export` (EL19): `{id, label, time, until, ? groups}`.
pub fn invite_redemptions_of(x: &InviteShared, peer: &[u8]) -> Value {
    let _g = x.lock.lock().unwrap();
    let mut out = Vec::new();
    for r in load_invite_records(&x.dir) {
        for d in r.redeemed.iter().filter(|d| d.peer == peer) {
            let mut e = vec![
                (t("id"), t(&r.id())),
                (t("label"), text_or_null(&r.label)),
                (t("time"), int(d.time)),
                (t("until"), int(d.until)),
            ];
            e.extend(d.groups.as_deref().map(|g| (t("groups"), names_value(g))));
            out.push(Value::Map(e));
        }
    }
    Value::Array(out)
}

/// Deletion for `admin.privacy.delete` (EL19): the peer's redemptions leave the records,
/// their tokens are revoked first. Returns the number of redemptions.
pub fn forget_invite_redemptions(x: &InviteShared, peer: &[u8]) -> Result<u64, CallError> {
    let _g = x.lock.lock().unwrap();
    forget_redemptions(x, peer, false, None).map(|(found, _)| found)
}

/// The redemptions of a peer leave the records, their tokens are revoked first; with `via` also all
/// that were renewed for this own device (EL24), and with `of` only those renewed for that one (PLANUNG
/// GR1). Returns the numbers of redemptions and of revocation entries. Under the invitation lock.
pub(crate) fn forget_redemptions(
    x: &InviteShared,
    peer: &[u8],
    via: bool,
    of: Option<&[u8]>,
) -> Result<(u64, u64), CallError> {
    let (mut found, mut revoked) = (0, 0);
    for mut r in load_invite_records(&x.dir) {
        if of.is_some_and(|of| !renewed_for(&r, of)) {
            continue;
        }
        let all = via && renewed_for(&r, peer);
        let its = |d: &InviteRedemption| all || d.peer == peer;
        let k = r.redeemed.iter().filter(|d| its(d)).count() as u64;
        if k == 0 {
            continue;
        }
        found += k;
        revoked += revoke_redemptions(x, &mut r, &its)?;
        store_invite_record(&x.dir, &r)?;
    }
    if found > 0 {
        crate::invite_regroup::refresh_changed(x);
    }
    Ok((found, revoked))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    // PV19: what brakes nothing any more goes, whoever is braked stays braked.
    #[test]
    fn sweep_of_the_brake() {
        let start = Instant::now();
        let at = |s: u64| start + Duration::from_secs(s);
        let share = |minute: u64, running: usize| Share {
            running,
            minute: Some(at(minute)),
            count: 1,
        };
        let mut b = InviteBrake::default();
        for (from, s, n) in [("old", 0, 1), ("new", 300, INVITE_FAILURES)] {
            b.fails.insert(from.into(), (at(s), n));
        }
        for (key, s) in [("", share(0, 0)), ("r1", share(0, 1)), ("r2", share(30, 0))] {
            b.shares.insert(key.into(), s);
        }
        let b = Mutex::new(b);
        let left = || {
            let b = b.lock().unwrap();
            let mut fails: Vec<_> = b.fails.iter().map(|(k, f)| (k.clone(), f.1)).collect();
            let mut shares: Vec<_> = b.shares.keys().cloned().collect();
            fails.sort();
            shares.sort();
            (fails, shares)
        };
        sweep_invite_brake(&b, at(60));
        let (fails, shares) = left();
        assert_eq!(fails.len(), 2, "the window still runs");
        assert_eq!(shares, ["r1", "r2"], "a running redemption keeps its share");
        sweep_invite_brake(&b, at(600));
        let (fails, shares) = left();
        assert_eq!(fails, [("new".to_string(), INVITE_FAILURES)]);
        assert_eq!(shares, ["r1"]);
        sweep_invite_brake(&b, at(900));
        assert!(left().0.is_empty());
    }

    // IW7: only valid codes use up a share; of wrong ones no more than five get in, also at once.
    #[test]
    fn a_wrong_code_uses_up_no_share() {
        let start = Instant::now();
        for from in ["192.0.2.1", "relay:r1"] {
            let b = Mutex::new(InviteBrake::default());
            for _ in 0..INVITE_FAILURES {
                assert!(matches!(enter(&b, from, false, start), Entered::Counted));
            }
            assert!(matches!(enter(&b, from, false, start), Entered::TooMany));
            assert!(b.lock().unwrap().shares.is_empty(), "{from}");
            assert!(matches!(enter(&b, from, true, start), Entered::Share(_)));
            assert_eq!(b.lock().unwrap().shares.len(), 1);
            let later = start + INVITE_WINDOW;
            assert!(matches!(enter(&b, from, false, later), Entered::Counted));
        }
    }
}
