//! The own tokens of a running node (SPEC 11.4, PLANUNG SA2): it reads `held/` again when another
//! program has put a token there or taken one away, and says in time which token ends. Same
//! behaviour as js/src/held-watch.ts and go/held_watch.go.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::authorizer::{TokenBundle, datalog_time, token_ref};
use crate::cbor::Value;
use crate::discover::Clock;
use crate::identity::{PeerId, peer_id_text};
use crate::invite_devices::{held_for_in, inviter_of};
use crate::invites::{InviteShared, invite_shared, refresh_known_peers};
use crate::issue::{inspect_token, token_expiry};
use crate::node::{
    NodeAdmin, NodeSetup, held_dir, held_names, hex, is_holder, load_held_from, load_held_root,
    read_held,
};
use crate::rpc::RpcConn;

/// An own token that ends within this time is reported.
pub const TOKEN_ENDS_SOON: Duration = Duration::from_secs(14 * 86_400);

/// An own token that ends soon or has ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TokenEnd {
    /// Its token-ref.
    pub token_ref: Vec<u8>,
    /// When it ends (seconds since 1970).
    pub until: u64,
    /// It is only for this peer; `None` = for every one.
    pub peer: Option<PeerId>,
}

/// A line for the log: which token, and until when it holds.
impl std::fmt::Display for TokenEnd {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let to =
            (self.peer.as_ref()).map_or(String::new(), |p| format!(" for {}", peer_id_text(p)));
        let until = datalog_time(i64::try_from(self.until).unwrap_or(i64::MAX));
        write!(f, "a token of this node{to} is valid until {until}")
    }
}

/// Is called once when a token ends soon, and once when it has ended (`RunOptions::on_token_ends`).
pub type OnTokenEnds = Arc<dyn Fn(&TokenEnd) + Send + Sync>;

/// The own tokens of a running node and when they end.
pub(crate) struct HeldWatch {
    shared: InviteShared,
    roots: Vec<Vec<u8>>,
    /// clock in ms
    now: Clock,
    on_token_ends: Option<OnTokenEnds>,
    /// by token-ref (hex)
    ends: Mutex<HashMap<String, Ends>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Told {
    Nothing,
    Soon,
    Over,
}

struct Ends {
    /// seconds; `None` without an end
    until: Option<u64>,
    told: Told,
}

pub(crate) fn new_held_watch(n: &NodeSetup, now: Clock, on: Option<OnTokenEnds>) -> HeldWatch {
    HeldWatch {
        shared: invite_shared(n),
        roots: n.roots.clone(),
        now,
        on_token_ends: on,
        ends: Mutex::default(),
    }
}

fn held_of(w: &HeldWatch) -> Vec<TokenBundle> {
    w.shared.node.lock().unwrap().held.clone()
}

/// Looks now: takes over what has changed in `held/`, then reports the tokens that end.
pub(crate) fn held_watch_tick(w: &HeldWatch) {
    reread_held(&w.shared);
    let held = held_of(w);
    let now = (w.now)();
    let mut tell = Vec::new();
    {
        let mut ends = w.ends.lock().unwrap();
        ends.retain(|key, _| held.iter().any(|b| hex(&token_ref(&b.token)) == *key));
        for b in &held {
            let key = hex(&token_ref(&b.token));
            ends.entry(key).or_insert_with(|| Ends {
                until: held_until(&w.shared.path, &w.roots, b),
                told: Told::Nothing,
            });
        }
        for t in ending(w, &ends, &held, now) {
            let state = match t.until * 1000 <= now {
                true => Told::Over,
                false => Told::Soon,
            };
            if let Some(e) = ends.get_mut(&hex(&t.token_ref))
                && e.told != state
            {
                e.told = state;
                tell.push(t);
            }
        }
    }
    if let Some(on) = &w.on_token_ends {
        tell.iter().for_each(|t| on(t));
    }
}

/// The own tokens that end soon or have ended, the earliest first (`admin.status`).
pub(crate) fn ending_tokens(w: &HeldWatch) -> Vec<TokenEnd> {
    let held = held_of(w);
    ending(w, &w.ends.lock().unwrap(), &held, (w.now)())
}

fn ending(
    w: &HeldWatch,
    ends: &HashMap<String, Ends>,
    held: &[TokenBundle],
    now: u64,
) -> Vec<TokenEnd> {
    let mut out: Vec<TokenEnd> = Vec::new();
    for b in held {
        let r = token_ref(&b.token);
        let Some(until) = ends.get(&hex(&r)).and_then(|e| e.until) else {
            continue;
        };
        if until <= now / 1000 + TOKEN_ENDS_SOON.as_secs() {
            let from = load_held_from(&w.shared.path, &r);
            out.push(TokenEnd {
                token_ref: r,
                until,
                peer: from.map(|f| inviter_of(&f).clone()),
            });
        }
    }
    out.sort_by_key(|t| t.until);
    out
}

/// `tokens-end` in `admin.status`.
pub(crate) fn token_end_values(ends: Vec<TokenEnd>) -> Value {
    let one = |t: TokenEnd| {
        let mut m = vec![
            (Value::Text("ref".into()), Value::Bytes(t.token_ref)),
            (Value::Text("until".into()), Value::Int(t.until.into())),
        ];
        m.extend(
            t.peer
                .map(|p| (Value::Text("peer-id".into()), Value::Bytes(p.0))),
        );
        Value::Map(m)
    };
    Value::Array(ends.into_iter().map(one).collect())
}

/// Takes over what another program has changed in `held/`: a new token is presented on the open
/// connections, one whose file is gone is not shown any more. True if something was different.
pub(crate) fn reread_held(x: &InviteShared) -> bool {
    let dir = held_dir(&x.path);
    let mut n = x.node.lock().unwrap();
    let Ok(names) = held_names(&dir) else {
        return false; // not to be read at this moment: next time
    };
    let before = n.held.len();
    n.held
        .retain(|b| names.contains(&hex(&token_ref(&b.token))));
    let known: Vec<String> = (n.held.iter()).map(|b| hex(&token_ref(&b.token))).collect();
    let added: Vec<TokenBundle> = (names.iter())
        .filter(|f| !known.contains(f))
        .filter_map(|f| read_held(&dir, f))
        .filter(|b| is_holder(b, &x.peer_id.0))
        .collect();
    if n.held.len() == before && added.is_empty() {
        return false;
    }
    n.held.extend(added.iter().cloned());
    drop(n);
    refresh_known_peers(x);
    let n = x.node.lock().unwrap();
    for b in added {
        present_held(&x.path, &n, &b, None);
    }
    true
}

/// Presents a new own token at once on the open connections, not only on the next one (PLANUNG
/// 4e.6): only where it is among the tokens for that peer (8.7, PLANUNG EL26), and not to strangers
/// (GZ14). Outside a tokio runtime nothing happens.
/// Not on `but`, where the peer has just handed it out.
pub(crate) fn present_held(path: &Path, n: &NodeAdmin, b: &TokenBundle, but: Option<&RpcConn>) {
    let Some(conns) = &n.conns else {
        return;
    };
    let r = token_ref(&b.token);
    let chosen =
        |peer: &PeerId| (held_for_in(path, &n.held, peer).iter()).any(|h| token_ref(&h.token) == r);
    for conn in conns() {
        let same = but.is_some_and(|c| Arc::ptr_eq(c, &conn));
        if !same && conn.peer.as_ref().is_some_and(chosen) {
            present_on(conn, vec![b.clone()]);
        }
    }
}

/// Presents on a connection that has just joined the open ones the own tokens for its peer that came
/// while it was being made (PLANUNG CI45): its HELLO does not name them, and `present_held` did not see
/// it yet. Mostly there are none, and nothing goes out.
pub(crate) fn present_late(x: &InviteShared, conn: &RpcConn) {
    let Some(peer) = &conn.peer else {
        return;
    };
    // what the HELLO named, not `conn.own`: that is chosen only after the handshake
    let shown = conn.shown.lock().unwrap().clone();
    let unnamed = |b: &TokenBundle| {
        let r = token_ref(&b.token);
        !conn.told.contains(&r) && !shown.contains(&r)
    };
    let mut late = {
        let n = x.node.lock().unwrap();
        if !n.held.iter().any(unnamed) {
            return;
        }
        held_for_in(&x.path, &n.held, peer)
    };
    late.retain(unnamed);
    if !late.is_empty() {
        present_on(conn.clone(), late);
    }
}

/// Presents these own tokens, unless the peer is a stranger. Outside a tokio runtime nothing happens.
fn present_on(conn: RpcConn, bundles: Vec<TokenBundle>) {
    let Ok(rt) = tokio::runtime::Handle::try_current() else {
        return;
    };
    rt.spawn(async move {
        if crate::rpc::shows_tokens(&conn) {
            let present = crate::rpc::present_tokens(&conn, &bundles);
            let _ = tokio::time::timeout(Duration::from_secs(10), present).await;
        }
    });
}

/// When an own token ends (s); `None` without an end or if no known root has signed it.
fn held_until(path: &Path, roots: &[Vec<u8>], b: &TokenBundle) -> Option<u64> {
    let own = load_held_root(path, &token_ref(&b.token));
    let info = match &own {
        Some(root) => inspect_token(&b.token, root).ok(),
        None => roots.iter().find_map(|r| inspect_token(&b.token, r).ok()),
    }?;
    token_expiry(&info).map(|e| u64::try_from(e).unwrap_or(0))
}

/// Why a peer may have refused a call or ended the connection without an answer, as far as this node
/// can tell (PLANUNG SA3): it has no token for the peer, or none that still holds. `None` if that is
/// not the reason.
pub(crate) fn missing_token(w: &HeldWatch, peer: &PeerId) -> Option<&'static str> {
    let mine = held_for_in(&w.shared.path, &held_of(w), peer);
    if mine.is_empty() {
        return Some("this node has no token for this peer");
    }
    let now = (w.now)();
    let over = |b: &TokenBundle| {
        held_until(&w.shared.path, &w.roots, b).is_some_and(|until| until * 1000 <= now)
    };
    (mine.iter().all(over)).then_some("the token of this node for this peer has ended")
}
