//! Access on a connection (SPEC 8.5, 8.7, 8.10): admission, tokens, `$invite`, `$lookup`,
//! and the revocation poll (8.8).

use crate::access::{Access, access_opened, bundle_from_value, bundle_value, store_get, store_put};
use crate::audit::{audit, now_ms};
use crate::authorizer::{
    AddResult, Authorizer, CallFacts, RevokedBy, TokenBundle, add_token, authorize, checked_bundle,
    forget_revoked, partner_roots, revoke_by, root_pq_key, token_admits, token_ref,
    tokens_per_peer,
};
use crate::cbor::Value;
use crate::goaway::refuse_hopeless;
use crate::manifest::{FIRST_APP_METHOD_ID, KIND_CALL, METHOD_PRESENT, METHOD_TOKEN};
use crate::manifest::{KIND_OUTPUT, METHOD_REVOCATIONS};
use crate::revocations::{
    AskedPeer, Revocation, RevocationResult, RevocationStore, add_revocation, all_revocations,
    learn_root_pq_keys, prune_revocations, refetch_after_clock, revocations_since,
    set_partner_roots,
};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_FORBIDDEN, CODE_NOT_FOUND, CODE_TOO_MANY, INVITE_REST_MAX, InviteQuery,
    RpcConn, close_rpc, rpc_closed,
};
use crate::rpc_inbound::handle_call;
use crate::rpc_outbound::invoke;
use crate::rpc_service::{CallError, Output, call_error, handler_kind, output_send};
use crate::stream::{open_stream, stream_recv, stream_result};
use crate::waiting::{refuse_waiting, take_all_waiting};
use std::sync::Mutex;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

// ---- Access (SPEC 8.5, 8.7, 8.10) ----

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// May the peer call `node.load.*` (12.5, PLANUNG L10)? With its own right, or when it may call at
/// least one application method of the node (not `admin.*`, not `node.*`), checked with empty
/// arguments.
pub(crate) fn right_to_load(c: &RpcConn, name: &str, kind: u8) -> Right {
    let mut right = right_to(c, name, kind, &[]);
    for (id, (n, h)) in &c.service.handlers {
        if right == Right::Allow {
            break;
        }
        if *id < FIRST_APP_METHOD_ID || n.starts_with("admin.") || n.starts_with("node.") {
            continue;
        }
        match right_to(c, n, handler_kind(h), &[]) {
            Right::Deny => {}
            r => right = r,
        }
    }
    right
}

/// The right of a peer to a method.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Right {
    Allow,
    Deny,
    /// The check ended for lack of time (8.5, PLANUNG HL1).
    Busy,
}

/// Text of `429` for `Right::Busy` (8.5). Nothing has run, so the caller may always try again.
pub(crate) const BUSY_TEXT: &str = "busy";

/// Logs a method that was not allowed (9.3) and returns the error for a `CALL` (8.5).
pub(crate) fn refuse_right(c: &RpcConn, right: Right, method: &str) -> CallError {
    if right == Right::Busy {
        audit_conn(c, "busy", method);
        return call_error(CODE_TOO_MANY, Some(BUSY_TEXT));
    }
    audit_conn(c, "forbidden", method);
    call_error(CODE_FORBIDDEN, None)
}

/// May the peer call this application method? Without access: yes.
pub(crate) fn right_to(c: &RpcConn, method: &str, kind: u8, args: &[Value]) -> Right {
    let Some(a) = &c.access else {
        return Right::Allow;
    };
    let Some(peer) = &c.peer else {
        return Right::Deny;
    };
    let facts = CallFacts {
        peer: &peer.0,
        method,
        kind: kind as i64,
        args,
        now: now_secs(),
    };
    let d = authorize(&mut a.authorizer.lock().unwrap(), &facts);
    match (d.allow, d.busy) {
        (true, _) => Right::Allow,
        (_, true) => Right::Busy,
        _ => Right::Deny,
    }
}

/// The peer has a token that has not ended, or is known (8.10, PLANUNG IG9).
fn has_tokens(c: &RpcConn) -> bool {
    match (&c.access, &c.peer) {
        (Some(a), Some(p)) => admissible(a, &a.authorizer.lock().unwrap(), &p.0),
        _ => false,
    }
}

fn admissible(a: &Access, az: &Authorizer, peer: &[u8]) -> bool {
    token_admits(az, peer, now_secs()) || a.known.lock().unwrap().contains(peer)
}

/// Waits until the tokens from the remote HELLO are loaded or failed (8.7); without access at
/// once. E.g. for the groups of a provider (PLANUNG 4e.6).
pub async fn hello_tokens_loaded(c: &RpcConn) {
    let mut rx = c.hello_tokens.subscribe();
    let _ = rx.wait_for(|d| *d).await;
}

/// Counts the peer, loads the tokens from the HELLO and starts the admission deadline.
pub(crate) fn start_access(c: &RpcConn) {
    let Some(a) = &c.access else { return };
    let Some(peer) = &c.peer else {
        c.hello_tokens.send_replace(true);
        close_rpc(c);
        return;
    };
    access_opened(a, &peer.0);
    // its groups were changed here: with the revoked token it could not come and fetch the new one (SPEC 2)
    for b in crate::invites::changed_tokens(a, &peer.0) {
        add_token(&mut a.authorizer.lock().unwrap(), &peer.0, &b);
    }
    let refs = c
        .remote_hello
        .as_ref()
        .map(|h| h.token_refs.clone())
        .unwrap_or_default();
    let admitted_now = {
        let mut st = c.state.lock().unwrap();
        st.hello_load = !refs.is_empty();
        st.admitted
    };
    if admitted_now && !refs.is_empty() {
        // open mode: do not wait for the tokens longer than the deadline
        let c2 = c.clone();
        let d = a.admission;
        tokio::spawn(async move {
            let mut done = c2.done.subscribe();
            tokio::select! {
                _ = tokio::time::sleep(d) => {
                    c2.state.lock().unwrap().hello_load = false;
                    flush_pending(&c2);
                }
                _ = done.wait_for(|d| *d) => {}
            }
        });
    }
    if !admitted_now {
        let c2 = c.clone();
        c.state.lock().unwrap().admit_deadline = Some(Instant::now() + a.admission);
        tokio::spawn(async move {
            let mut done = c2.done.subscribe();
            // the deadline may rest during $invite or the connection of a guest and run on
            // later (EL12, RF2)
            loop {
                let (at, resting) = {
                    let st = c2.state.lock().unwrap();
                    match st.resting {
                        Some((_, end)) => (end, true),
                        None => (st.admit_deadline.unwrap_or_else(Instant::now), false),
                    }
                };
                tokio::select! {
                    _ = tokio::time::sleep_until(tokio::time::Instant::from_std(at)) => {
                        if resting {
                            let end = c2.state.lock().unwrap().resting.map(|r| r.1);
                            if end.is_some_and(|e| e <= Instant::now()) {
                                resume_admission(&c2); // rested too long
                            }
                            continue;
                        }
                        let st = c2.state.lock().unwrap();
                        if st.resting.is_some() || st.admit_deadline.is_some_and(|d| d > Instant::now()) {
                            continue;
                        }
                    }
                    _ = c2.admit_wake.notified() => continue,
                    _ = done.wait_for(|d| *d) => return,
                }
                break;
            }
            {
                {
                    let (admitted, refused) = {
                        let mut st = c2.state.lock().unwrap();
                        st.hello_load = false;
                        (st.admitted, st.refused)
                    };
                    // already admitted: only process what was held back
                    if admitted {
                        flush_pending(&c2);
                        return;
                    }
                    if has_tokens(&c2) {
                        admit(&c2)
                    } else if c2.initiator || refused {
                        refuse(&c2) // own connection: stays open, CALLs get 403
                    } else {
                        audit_conn(&c2, "rejected", "admission");
                        close_rpc(&c2)
                    }
                }
            }
        });
    }
    let c2 = c.clone();
    let admitting = admitting(c);
    tokio::spawn(async move {
        load_tokens(&c2, refs).await;
        let refused = {
            let mut st = c2.state.lock().unwrap();
            st.hello_load = false;
            st.refused
        };
        c2.hello_tokens.send_replace(true);
        if has_tokens(&c2) {
            admit(&c2);
        } else if refused {
            refuse(&c2);
        }
        flush_pending(&c2);
        drop(admitting);
    });
}

/// Something runs that may admit the peer. Until this is dropped, the waiting calls of a peer that
/// goes away stay.
struct Admitting(RpcConn);

impl Drop for Admitting {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().admitting -= 1;
        refuse_hopeless(&self.0);
    }
}

fn admitting(c: &RpcConn) -> Admitting {
    c.state.lock().unwrap().admitting += 1;
    Admitting(c.clone())
}

/// The source whose limits a guest of this relay counts for (12.3, RF2), if the method is open to
/// guests; same key as for the brake of `$invite`, `None` over the local transport. Who still comes
/// with a replaced `appKey` is no guest (2.6).
pub(crate) fn guest_from(c: &RpcConn, method: u64) -> Option<String> {
    if c.access.is_none() || c.peer.is_none() || !c.service.guests.contains(&method) {
        return None;
    }
    if c.old_key {
        return None;
    }
    c.invite_from.clone()
}

/// Does this call run without the admission of the peer: from a guest of this relay, or a method
/// for peers this node has dialed itself (2.6)? A server has nothing to show the client that calls
/// it.
pub(crate) fn runs_unadmitted(c: &RpcConn, method: u64) -> bool {
    guest_from(c, method).is_some() || (c.initiator && c.service.dialed.contains(&method))
}

/// The rest of the admission deadline ends when this is dropped, also with an aborted call.
pub(crate) struct Rest(RpcConn);

impl Drop for Rest {
    fn drop(&mut self) {
        let last = {
            let mut st = self.0.state.lock().unwrap();
            st.rest_calls -= 1;
            st.rest_calls == 0
        };
        if last {
            resume_admission(&self.0);
        }
    }
}

/// The admission deadline rests while `$invite` or the connection of a guest runs (EL12, RF2), at
/// most `limit`; of several the longest counts.
pub(crate) fn rest_admission(c: &RpcConn, limit: Duration) -> Rest {
    let mut st = c.state.lock().unwrap();
    st.rest_calls += 1;
    let now = Instant::now();
    let end = now + limit;
    let left = match (st.resting, st.admit_deadline) {
        (Some((left, e)), _) if end > e => Some(left),
        (None, Some(d)) if !st.admitted && !st.refused => Some(d.saturating_duration_since(now)),
        _ => None,
    };
    if let Some(left) = left {
        st.resting = Some((left, end));
    }
    drop(st);
    if left.is_some() {
        c.admit_wake.notify_one();
    }
    Rest(c.clone())
}

/// The deadline runs on with what was left.
fn resume_admission(c: &RpcConn) {
    let mut st = c.state.lock().unwrap();
    let Some((left, _)) = st.resting.take() else {
        return;
    };
    st.admit_deadline = Some(Instant::now() + left);
    drop(st);
    c.admit_wake.notify_one();
}

/// `$invite` (ID 7, PLANUNG EL9–EL12): redeem; the token counts as presented.
pub(crate) async fn invite_answer(c: &RpcConn, args: Vec<Value>) -> Result<Value, CallError> {
    let _rest = rest_admission(c, INVITE_REST_MAX);
    let _admitting = admitting(c);
    let (Some(hook), Some(from), Some(peer)) = (&c.invite, &c.invite_from, &c.peer) else {
        return Err(call_error(CODE_NOT_FOUND, None));
    };
    let r = hook(InviteQuery {
        peer: peer.clone(),
        from: from.clone(),
        args,
    })
    .await;
    // admit first, then let the deadline run on: otherwise it could end in between
    if let (Ok((_, b)), Some(a)) = (&r, &c.access)
        && !rpc_closed(c)
    {
        if add_token(&mut a.authorizer.lock().unwrap(), &peer.0, b).code() == "ok" {
            let _ = store_put(&mut a.store.lock().unwrap(), b);
        }
        if has_tokens(c) {
            admit(c);
        }
    }
    r.map(|(v, _)| v)
}

/// Own outgoing connection after the deadline without admission (8.10): it stays open,
/// held-back and later CALLs of the peer get 403 until it presents a token.
fn refuse(c: &RpcConn) {
    let pending = {
        let mut st = c.state.lock().unwrap();
        if st.admitted || st.closed {
            return;
        }
        st.refused = true;
        take_all_waiting(c, &mut st)
    };
    refuse_waiting(c, pending, CODE_FORBIDDEN);
}

/// Before each call: a peer whose last token was revoked or has ended is no longer admitted (8.10,
/// PLANUNG RE2). The connection stays open, for calls of this node may run over it, and the peer gets
/// 403 until a token of it holds, a new one or, once the clock is right again, the old one (RE10); only
/// `$revocations` goes on, for everybody has to hear of them.
pub(crate) fn check_admission(c: &RpcConn) {
    let may_lapse =
        |st: &crate::rpc::State| st.admitted && st.admit_deadline.is_some() && !st.closed;
    let (lapses, lapsed) = {
        let st = c.state.lock().unwrap();
        (may_lapse(&st), st.lapsed && !st.admitted && !st.closed)
    };
    if lapsed && has_tokens(c) {
        return admit(c);
    }
    if !lapses || has_tokens(c) {
        return;
    }
    {
        let mut st = c.state.lock().unwrap();
        if !may_lapse(&st) {
            return;
        }
        (st.admitted, st.refused, st.lapsed) = (false, true, true);
    }
    // a token that came in between found the peer still admitted
    if has_tokens(c) {
        return admit(c);
    }
    audit_conn(c, "rejected", "admission");
}

/// Admits the peer of `c` if the authorizer has a token of it, e.g. one the node added
/// itself (counter-token of an invitation, PLANUNG IC4); otherwise nothing changes.
pub fn admit_if_tokens(c: &RpcConn) {
    if has_tokens(c) {
        admit(c);
    }
}

/// Fetches the tokens from the HELLO of the peer that are still missing, e.g. after an invitation:
/// until then the peer has shown none, and a human may take longer to confirm than this node waits
/// (8.7, PLANUNG GZ14).
pub(crate) async fn fetch_tokens(c: &RpcConn) {
    if c.access.is_none() || c.peer.is_none() || rpc_closed(c) {
        return;
    }
    let _admitting = admitting(c);
    let refs = c.remote_hello.as_ref().map(|h| h.token_refs.clone());
    load_tokens(c, refs.unwrap_or_default()).await;
    admit_if_tokens(c);
}

/// Admit: process the held-back CALLs now.
fn admit(c: &RpcConn) {
    {
        let mut st = c.state.lock().unwrap();
        if st.admitted || st.closed {
            return;
        }
        st.admitted = true;
        audit_open(c); // still locked: before the first call of this peer
    }
    flush_pending(c);
    poll_soon(c); // it is asked only from now on
}

/// Process held-back CALLs as soon as the peer is admitted and the tokens from the
/// HELLO are loaded; those of [`runs_unadmitted`] also without admission. What arrived for them
/// follows.
fn flush_pending(c: &RpcConn) {
    loop {
        let (lane, id, method, args) = {
            let mut st = c.state.lock().unwrap();
            if st.hello_load || st.closed {
                return;
            }
            let admitted = st.admitted;
            let Some(w) = st
                .pending
                .iter_mut()
                .find(|w| !w.started && (admitted || runs_unadmitted(c, w.method)))
            else {
                return;
            };
            w.started = true;
            (w.lane.clone(), w.id, w.method, std::mem::take(&mut w.args))
        };
        if !handle_call(c, &lane, id, method, args, true) {
            close_rpc(c);
            return;
        }
    }
}

/// So many tokens that do not count a node checks on one connection for a peer it may not admit (8.7, PLANUNG
/// DK38): checking costs signatures, and a stranger can write as many as it likes.
pub const MAX_REJECTED_TOKENS: usize = 16;

/// Has this peer, who may not be admitted, shown too many tokens that do not count?
fn showed_too_many(c: &RpcConn) -> bool {
    c.rejected.load(Ordering::Relaxed) >= MAX_REJECTED_TOKENS && !has_tokens(c)
}

/// `add_token` with this limit; `Limit` beyond it. With a token that counts also what of it is to be stored.
fn try_token(
    c: &RpcConn,
    a: &Access,
    peer: &[u8],
    b: &TokenBundle,
) -> (AddResult, Option<TokenBundle>) {
    // one at a time, so that the number is exact
    let mut az = a.authorizer.lock().unwrap();
    if c.rejected.load(Ordering::Relaxed) >= MAX_REJECTED_TOKENS && !admissible(a, &az, peer) {
        return (AddResult::Limit, None);
    }
    let res = add_token(&mut az, peer, b);
    if res != AddResult::Ok && res != AddResult::Duplicate {
        c.rejected.fetch_add(1, Ordering::Relaxed);
    }
    let checked = (res == AddResult::Ok).then(|| checked_bundle(&az, peer, b));
    (res, checked)
}

/// Loads tokens for the refs: from the store or with `$token` from the peer (hash checked,
/// 8.7), then `add_token`. At most `tokens_per_peer` refs; errors of single tokens do not count.
async fn load_tokens(c: &RpcConn, mut refs: Vec<Vec<u8>>) {
    let (Some(a), Some(peer)) = (&c.access, &c.peer) else {
        return;
    };
    refs.truncate(tokens_per_peer(&a.authorizer.lock().unwrap()));
    // a peer that never answers must not keep those waiting who need its tokens (IN15)
    let until = tokio::time::Instant::now() + 3 * a.admission;
    let mut set = tokio::task::JoinSet::new();
    for r in refs.into_iter().filter(|r| r.len() == 16) {
        let (c, a, peer) = (c.clone(), a.clone(), peer.0.clone());
        set.spawn(async move {
            let stored = store_get(&mut a.store.lock().unwrap(), &r);
            let known = stored.map(|b| {
                let code = try_token(&c, &a, &peer, &b).0.code();
                (b, code)
            });
            // Not there, or stored without a mandate that still counts: the peer may have a newer one (8.13).
            let (b, code) = match known {
                Some((b, code)) if code != "mandate" && code != "root" => (b, code),
                known => {
                    if showed_too_many(&c) {
                        return;
                    }
                    let asked = invoke(&c, METHOD_TOKEN, vec![Value::Bytes(r.clone())]);
                    let Ok(Ok(asked)) = tokio::time::timeout_at(until, asked).await else {
                        if let Some((_, code)) = known {
                            audit_conn(&c, "token", code);
                        }
                        return;
                    };
                    let Some(b) = bundle_from_value(&asked).filter(|_| !rpc_closed(&c)) else {
                        return;
                    };
                    if token_ref(&b.token) != r {
                        audit_conn(&c, "token", "hash");
                        return;
                    }
                    let (res, checked) = try_token(&c, &a, &peer, &b);
                    if let Some(checked) = checked {
                        let _ = store_put(&mut a.store.lock().unwrap(), &checked);
                    }
                    (b, res.code())
                }
            };
            if code != "ok" {
                if code != "duplicate" {
                    audit_conn(&c, "token", code);
                }
                return;
            }
            if !b.mandates.is_empty() {
                learn_partners(&c);
            }
            if b.root_pq_key.is_some() || !b.mandates.is_empty() {
                learn_pq_keys(&c);
            }
            poll_soon(&c); // now it is asked, also in the open mode
        });
    }
    while set.join_next().await.is_some() {}
}

/// When the authorizer knows a new ML-DSA key, the revocation store uses it to check
/// its waiting entries (11.4). A token that was already revoked there thus drops out
/// again immediately, before admission.
fn learn_pq_keys(c: &RpcConn) {
    let (Some(s), Some(a)) = (&c.revocations, &c.access) else {
        return;
    };
    // Order as in poll_revocations: first the store, then the authorizer
    let found = {
        let mut st = s.lock().unwrap();
        let az = a.authorizer.lock().unwrap();
        learn_root_pq_keys(&mut st, |id| root_pq_key(&az, id))
    };
    revoke_new(c, &found);
}

/// Keeps the revocations of the partners that have a mandate now (8.13, PLANUNG DK24). A token its partner
/// has revoked before drops out at once, if this node has its list; otherwise it asks for it.
fn learn_partners(c: &RpcConn) {
    let (Some(s), Some(a)) = (&c.revocations, &c.access) else {
        return;
    };
    let is_new = {
        let mut st = s.lock().unwrap();
        sync_partners(&mut st, &mut a.authorizer.lock().unwrap())
    };
    if is_new {
        poll_soon(c);
    }
}

/// `true` if there is a new one.
fn sync_partners(s: &mut RevocationStore, az: &mut Authorizer) -> bool {
    let now = now_secs();
    let change = set_partner_roots(s, partner_roots(az, now), now);
    forget_revoked(az, &revoked_by(&change.gone));
    if !change.added.is_empty() {
        revoke_by(az, &revoked_by(&change.added));
    }
    change.is_new
}

fn revoked_by(list: &[Revocation]) -> Vec<RevokedBy> {
    list.iter().map(RevokedBy::from).collect()
}

/// The authorizer learns new revocations of the store.
fn revoke_new(c: &RpcConn, list: &[Revocation]) {
    if let (false, Some(a)) = (list.is_empty(), &c.access) {
        revoke_by(&mut a.authorizer.lock().unwrap(), &revoked_by(list));
    }
}

fn one_ref(args: &[Value]) -> Option<Vec<u8>> {
    match args {
        [Value::Bytes(r)] if r.len() == 16 => Some(r.clone()),
        _ => None,
    }
}

/// May this side already send on the connection (open, send block over, SPEC 4)?
pub fn rpc_may_send(c: &RpcConn) -> bool {
    !rpc_closed(c) && (c.initiator || *c.live.borrow())
}

/// `$lookup([peer-id])` (SPEC 7.1): every admitted peer gets the own record;
/// other records only with the right `$lookup`, otherwise 403 or 429 `busy` (like application methods, 8.5).
pub(crate) async fn lookup_handler(c: &RpcConn, args: &[Value]) -> Result<Value, CallError> {
    let l = c.lookup.clone().expect("lookup");
    let peer = crate::lookup::lookup_args(args)
        .ok_or_else(|| call_error(CODE_BAD_REQUEST, Some("args[0]: peer ID expected")))?;
    if peer != l.identity.peer_id {
        let right = right_to(c, "$lookup", KIND_CALL, args);
        if right != Right::Allow {
            return Err(refuse_right(c, right, "$lookup"));
        }
    }
    Ok(Value::Array(
        crate::lookup::lookup_answer(&l, &peer, true).await,
    ))
}

/// Does the peer get to see the tokens of this node (8.7, PLANUNG GZ14)? Only whom this node has
/// dialed, and who may be admitted itself, also in the open mode: they say what the node may do, and
/// in which groups it is. A single one it also shows to whom it has presented it with
/// [`present_tokens`].
pub(crate) fn shows_tokens(c: &RpcConn) -> bool {
    c.initiator || c.access.is_none() || c.peer.is_none() || has_tokens(c)
}

/// May the peer fetch what these arguments of `$token` name?
pub(crate) fn may_fetch(c: &RpcConn, args: &[Value]) -> bool {
    shows_tokens(c) || one_ref(args).is_some_and(|r| c.shown.lock().unwrap().contains(&r))
}

/// `$token(token-ref)`: deliver an own token (7.1).
pub(crate) fn token_answer(c: &RpcConn, args: &[Value]) -> Result<Value, CallError> {
    let r =
        one_ref(args).ok_or_else(|| call_error(CODE_BAD_REQUEST, Some("token-ref expected")))?;
    if !may_fetch(c, args) {
        return Err(call_error(CODE_FORBIDDEN, None));
    }
    let own = c.own.lock().unwrap();
    let b = own
        .get(&r)
        .ok_or_else(|| call_error(CODE_NOT_FOUND, None))?;
    Ok(bundle_value(b))
}

/// `$present([* token-ref])`: hand in tokens later; answers once they are loaded (7.1).
pub(crate) async fn present_answer(c: &RpcConn, args: &[Value]) -> Result<Value, CallError> {
    let bad = || call_error(CODE_BAD_REQUEST, Some("list of token-refs expected"));
    let [Value::Array(list)] = args else {
        return Err(bad());
    };
    let refs = list
        .iter()
        .map(|x| one_ref(std::slice::from_ref(x)))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(bad)?;
    if c.access.is_none() {
        return Ok(Value::Null);
    }
    if showed_too_many(c) {
        return Err(call_error(CODE_TOO_MANY, None));
    }
    let _admitting = admitting(c);
    load_tokens(c, refs).await;
    if has_tokens(c) {
        admit(c);
    }
    Ok(Value::Null)
}

/// Hands in own tokens later (`$present`); the other side fetches them with `$token`, also if it is
/// not admitted here.
pub async fn present_tokens(c: &RpcConn, bundles: &[TokenBundle]) -> Result<(), CallError> {
    let mut refs = Vec::new();
    {
        let mut own = c.own.lock().unwrap();
        for b in bundles {
            let r = token_ref(&b.token);
            own.insert(r.clone(), b.clone());
            c.shown.lock().unwrap().insert(r.clone());
            refs.push(Value::Bytes(r));
        }
    }
    invoke(c, METHOD_PRESENT, vec![Value::Array(refs)]).await?;
    Ok(())
}

// ---- Revocation (SPEC 8.8) ----

/// `$revocations(root-id, since)`: entries with `seq > since` as items, the result is the
/// highest `seq` (`null`: root unknown).
pub(crate) async fn revocations_answer(
    c: &RpcConn,
    args: &[Value],
    o: &Output,
) -> Result<Value, CallError> {
    let [Value::Bytes(root), Value::Int(since)] = args else {
        return Err(call_error(
            CODE_BAD_REQUEST,
            Some("[root-id, since] expected"),
        ));
    };
    if *since < 0 || *since > i64::MAX as i128 {
        return Err(call_error(
            CODE_BAD_REQUEST,
            Some("[root-id, since] expected"),
        ));
    }
    let store = c.revocations.as_ref().expect("only offered with a store");
    let Some((entries, max_seq)) = revocations_since(&store.lock().unwrap(), root, *since as u64)
    else {
        return Ok(Value::Null);
    };
    for e in entries {
        output_send(o, Value::Bytes(e)).await?;
    }
    Ok(Value::Int(max_seq as i128))
}

/// Polls at startup and then regularly (each root waits at most about one
/// interval, across all connections).
pub(crate) fn start_revocation_poll(c: &RpcConn) {
    let Some(s) = &c.revocations else { return };
    let tick = s.lock().unwrap().look();
    let c = c.clone();
    tokio::spawn(async move {
        let mut t = tokio::time::interval(tick);
        loop {
            t.tick().await; // the first tick comes immediately
            if rpc_closed(&c) {
                return;
            }
            poll_revocations(&c, false).await;
        }
    });
}

/// Asks at once for what is due.
fn poll_soon(c: &RpcConn) {
    if c.revocations.is_some() {
        let c = c.clone();
        tokio::spawn(async move { poll_revocations(&c, false).await });
    }
}

/// Does this node ask the peer for revocations (8.8, PLANUNG DK41)? Only whom it has dialed, and who may be
/// admitted, the same peers that get to see its tokens: a stranger need not know whose lists it keeps, and has
/// none to offer that would count.
fn asks_for(c: &RpcConn) -> bool {
    shows_tokens(c)
}

/// Asks the other side for new revocations, for each root for which that is due, or immediately
/// with `force`. Due: this peer was not asked within the interval, and fewer than three others have
/// answered in that time (PLANUNG RE9). New entries go into the store and, after each root, into
/// the authorizer. Returns their number.
pub async fn poll_revocations(c: &RpcConn, force: bool) -> usize {
    poll_revocations_of(c, force, None).await
}

/// [`poll_revocations`]; with `only` for this root alone. Such a poll asks this side also while
/// another one is being asked about the root: what that one says may be older than what this side
/// knows (11.5, PLANUNG IW1).
pub(crate) async fn poll_revocations_of(c: &RpcConn, force: bool, only: Option<&[u8]>) -> usize {
    let Some(s) = c.revocations.clone() else {
        return 0;
    };
    if rpc_closed(c) {
        return 0;
    }
    let mut learned = Vec::new();
    let ids: Vec<Vec<u8>> = {
        let mut st = s.lock().unwrap();
        refetch_after_clock(&mut st, now_secs());
        // Forget deleted entries (past `until`) in the authorizer as well (8.8)
        let known = |s: &RevocationStore| -> std::collections::HashSet<RevokedBy> {
            all_revocations(s).map(RevokedBy::from).collect()
        };
        let before = known(&st);
        prune_revocations(&mut st, now_secs());
        let gone: Vec<RevokedBy> = before.difference(&known(&st)).cloned().collect();
        if let Some(a) = &c.access {
            let mut az = a.authorizer.lock().unwrap();
            forget_revoked(&mut az, &gone);
            sync_partners(&mut st, &mut az);
            learned = learn_root_pq_keys(&mut st, |id| root_pq_key(&az, id));
        }
        st.roots.keys().cloned().collect()
    };
    revoke_new(c, &learned);
    let mut count = learned.len();
    if !asks_for(c) {
        return count;
    }
    for id in ids {
        if only.is_some_and(|o| o != id) {
            continue;
        }
        if let Some((mut poll, since, limit)) = start_poll(c, &s, &id, force, only.is_some()) {
            let answer = poll_root(c, &s, &id, since, &mut poll.added);
            // not there in time: dropping the call cancels it
            let answer = tokio::time::timeout(limit, answer).await;
            poll.answer = answer.unwrap_or(PollAnswer::Useless);
            count += poll.added.len();
        }
    }
    count
}

/// What an answer to `$revocations` is worth.
#[derive(Clone, Copy, PartialEq, Eq)]
enum PollAnswer {
    /// It is complete.
    Counts,
    /// The other side does not know the root or does not offer `$revocations`.
    Unknown,
    /// Not there in time, or with an entry that is invalid or not in order.
    Useless,
    /// Cut off after this `seq`, for one poll takes only so many entries.
    Cut(u64),
    /// Any other error, or nobody waited for the end.
    Failed,
}

/// A running poll of one root. Its end is in `drop`, so that the root is free again and the new
/// entries reach the authorizer even if nobody waits for the poll any more.
struct RootPoll<'a> {
    c: &'a RpcConn,
    s: &'a Mutex<RevocationStore>,
    id: &'a [u8],
    peer: Vec<u8>,
    started: Instant,
    /// The round of the root at the start.
    round: u64,
    /// Runs beside another poll of the root, whose state is not this one's to change.
    beside: bool,
    /// New entries.
    added: Vec<Revocation>,
    answer: PollAnswer,
}

/// Starts the poll of a root if it is due (always with `force`) and none runs (with `beside` also
/// then), with the `since` to ask from and the time for the answer.
fn start_poll<'a>(
    c: &'a RpcConn,
    s: &'a Mutex<RevocationStore>,
    id: &'a [u8],
    force: bool,
    beside: bool,
) -> Option<(RootPoll<'a>, u64, Duration)> {
    let mut st = s.lock().unwrap();
    let (interval, limit) = (st.poll, st.answer);
    let root = st.roots.get_mut(id)?;
    let started = Instant::now();
    let peer = c.peer.as_ref().map(|p| p.0.clone()).unwrap_or_default();
    let beside = beside && root.polling;
    if (root.polling && !beside) || (!force && !root.due(&peer, started, interval)) {
        return None;
    }
    root.polling = true;
    // from the highest gapless seq: this way a gap gets filled (8.8)
    let from = root.asked.get(&peer).filter(|_| !beside);
    let since = root.gapless.max(from.map_or(0, |a| a.from));
    let poll = RootPoll {
        c,
        s,
        id,
        peer,
        started,
        round: root.round,
        beside,
        added: Vec::new(),
        answer: PollAnswer::Failed,
    };
    Some((poll, since, limit))
}

impl Drop for RootPoll<'_> {
    fn drop(&mut self) {
        let mut st = self.s.lock().unwrap();
        let (interval, soon) = (st.poll, st.look() / 2);
        if !self.beside
            && let Some(root) = st.roots.get_mut(self.id)
        {
            root.polling = false;
            // Whoever has nothing to say is left alone for the interval, others may be asked right away.
            let now = Instant::now();
            let (again, from) = match self.answer {
                PollAnswer::Counts => (self.started + interval, 0),
                PollAnswer::Cut(last) => (now + soon, last),
                PollAnswer::Failed => (now + soon, 0),
                PollAnswer::Useless if !self.added.is_empty() => (now + soon, 0),
                PollAnswer::Useless | PollAnswer::Unknown => (now + interval, 0),
            };
            let asked = AskedPeer {
                again,
                counts: self.answer == PollAnswer::Counts,
                from,
            };
            // otherwise everybody is to be asked again since then
            if root.round == self.round {
                root.asked.insert(std::mem::take(&mut self.peer), asked);
            }
        }
        drop(st);
        // The authorizer learns them now: the poll of the next root may take long (PLANUNG TK3).
        revoke_new(self.c, &self.added);
    }
}

/// Reads one answer to `$revocations` from `since` on and adds new ones to `added`. Leaving early
/// cancels the call.
async fn poll_root(
    c: &RpcConn,
    s: &Mutex<RevocationStore>,
    id: &[u8],
    since: u64,
    added: &mut Vec<Revocation>,
) -> PollAnswer {
    let failed = |e: CallError| match e.code {
        CODE_NOT_FOUND => PollAnswer::Unknown,
        _ => PollAnswer::Failed,
    };
    let args = vec![Value::Bytes(id.to_vec()), Value::Int(since as i128)];
    let st = match open_stream(c, METHOD_REVOCATIONS, KIND_OUTPUT, args).await {
        Ok(st) => st,
        Err(e) => return failed(e),
    };
    let (mut n, mut last) = (0, since);
    let per_poll = s.lock().unwrap().per_poll;
    loop {
        let entry = match stream_recv(&st).await {
            Ok(Some(Value::Bytes(b))) => Some(b),
            Ok(Some(_)) => None,
            Ok(None) => break,
            Err(e) => return failed(e),
        };
        n += 1;
        if n > per_poll {
            return PollAnswer::Cut(last);
        }
        let Some(b) = entry else {
            return PollAnswer::Useless;
        };
        let (result, r) = add_revocation(&mut s.lock().unwrap(), &b, now_secs());
        // a node stores only what it has checked, and gives it in order: whoever repeats an entry would never end
        let Some(r) = r else {
            return PollAnswer::Useless;
        };
        let seq = r.seq;
        if result == RevocationResult::Ok {
            added.push(r);
        }
        if seq <= last {
            return PollAnswer::Useless;
        }
        last = seq;
        if result == RevocationResult::Full {
            return PollAnswer::Counts;
        }
    }
    match stream_result(&st).await {
        Ok(Value::Null) => PollAnswer::Unknown,
        Ok(_) => PollAnswer::Counts,
        Err(e) => failed(e),
    }
}

/// Entry in the audit log (9.3) with the peer ID of this connection. The IP address only for
/// connection events (`conn`, `rejected`, `open`), not for calls and tokens.
pub(crate) fn audit_conn(c: &RpcConn, kind: &str, detail: &str) {
    let Some(l) = &c.audit else { return };
    let ip = match kind {
        "conn" | "rejected" | "open" => c.remote_addr.map(|a| a.ip().to_string()),
        _ => None,
    };
    let peer = c.peer.as_ref().map(|p| p.0.as_slice());
    audit(
        &mut l.lock().unwrap(),
        kind,
        peer,
        ip.as_deref(),
        detail,
        now_ms(),
    );
}

/// The peer is admitted (LF11): `in` it connected, `out` this node did, `local` over the local
/// transport.
pub(crate) fn audit_open(c: &RpcConn) {
    let how = match (&c.access, c.initiator) {
        (None, _) => "local",
        (_, true) => "out",
        _ => "in",
    };
    audit_conn(c, "open", how);
}

/// A CALL or NOTIFY is accepted (LF11): only its name; not the protocol methods and not `node.*`,
/// except a port forwarding: it leads to a program behind the node (PW8).
pub(crate) fn audit_call(c: &RpcConn, name: &str) {
    if name == crate::forward::FORWARD_OPEN || !name.starts_with('$') && !name.starts_with("node.")
    {
        audit_conn(c, "call", name);
    }
}

#[cfg(test)]
#[path = "start_access_tests.rs"]
mod start_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hello::Hello;
    use crate::identity::Profile;
    use crate::issue::{create_root, sign_revocation};
    use crate::noise::HandshakeConfig;
    use crate::revocations::{RevocationRootConfig, create_revocation_store};
    use crate::rpc::{RpcConfig, serve_rpc};
    use crate::transport::{
        AcceptOptions, BoxStream, SecureConn, accept_hello_stream, connect_hello_with,
    };
    use std::sync::Arc;

    fn store_with(root: &[u8]) -> Arc<Mutex<RevocationStore>> {
        let root = RevocationRootConfig {
            root_id: root.to_vec(),
            root_pq_key: None,
        };
        let minute = Duration::from_secs(60);
        let s = create_revocation_store(vec![root], None, minute, now_secs());
        Arc::new(Mutex::new(s.unwrap()))
    }

    fn serve(sc: SecureConn, s: &Arc<Mutex<RevocationStore>>) -> RpcConn {
        let cfg = RpcConfig {
            revocations: Some(s.clone()),
            ..RpcConfig::default()
        };
        serve_rpc(sc, None, cfg)
    }

    // What another connection is being told about the root may be older than what this side knows
    // (11.5, PLANUNG IW1).
    #[tokio::test]
    async fn one_root_is_asked_for_beside_another_poll() {
        let root = create_root(&[7; 32], Profile::Classic).unwrap();
        let (mine, theirs) = (store_with(&root.root_id), store_with(&root.root_id));
        let entry = sign_revocation(&root, 1, &[5; 64], 0).unwrap();
        let (r, _) = add_revocation(&mut theirs.lock().unwrap(), &entry, now_secs());
        assert_eq!(r, RevocationResult::Ok);

        let (a, b) = tokio::io::duplex(64 * 1024);
        let a = Mutex::new(Some(a));
        let to = crate::identity::create_identity(&[2; 32], Profile::Classic).unwrap();
        let cfg = |seed, remote| HandshakeConfig {
            profile: Profile::Classic,
            app_key: "test",
            seed,
            remote,
            ephemeral: None,
            keys: None,
            kem_random: None,
            net: None,
        };
        let (from, at) = (cfg(&[1; 32], Some(&to.peer_id)), cfg(&[2; 32], None));
        let (hello, opts) = (Hello::default(), AcceptOptions::default());
        let dial = || {
            let a: BoxStream = Box::new(a.lock().unwrap().take().unwrap());
            std::future::ready(Ok((a, None)))
        };
        let (c, s) = tokio::join!(
            connect_hello_with(dial, &from, &hello),
            accept_hello_stream(Box::new(b), None, &at, &opts, &hello, |_| Ok(())),
        );
        let (c, _s) = (serve(c.unwrap(), &mine), serve(s.unwrap(), &theirs));

        let polling = || mine.lock().unwrap().roots[&root.root_id].polling;
        let busy = |on| {
            let mut st = mine.lock().unwrap();
            st.roots.get_mut(&root.root_id).unwrap().polling = on;
        };
        busy(true);
        assert_eq!(poll_revocations(&c, true).await, 0, "one at a time");
        let other = Some(&[1u8; 33][..]);
        assert_eq!(poll_revocations_of(&c, true, other).await, 0);
        let only = Some(root.root_id.as_slice());
        assert_eq!(poll_revocations_of(&c, true, only).await, 1);
        assert!(polling(), "the other one still runs");
    }
}
