//! A right that ends while a stream runs (SPEC 8.8, PLANUNG RE1): revoked, expired or taken away. As
//! long as it runs, the node looks every few seconds and ends it with `403` once its caller may no
//! longer call the method, also when no check comes to a decision any more (RE8). Same in TS
//! (`rpc-rights.ts`) and Go (`rpc_rights.go`).

use std::time::{Duration, Instant};

use crate::authorizer::authorizer_version;
use crate::cbor::Value;
use crate::manifest::FIRST_APP_METHOD_ID;
use crate::rpc::RpcConn;
use crate::rpc_access::{
    Right, audit_conn, check_admission, right_to, right_to_load, runs_unadmitted,
};

/// How often a node looks whether something has changed (as in 12.6).
pub const RIGHTS_LOOK: Duration = Duration::from_secs(2);
/// After this time it asks in any case, for a token may have ended.
pub const RIGHTS_ASK: Duration = Duration::from_secs(10);
/// After so many checks in a row without a decision the caller has not shown its right any more (RE8).
pub const RIGHTS_UNDECIDED: u32 = 3;

/// Counts the checks in a row that have not come to a decision (8.5).
#[derive(Default)]
pub(crate) struct Undecided(u32);

/// May a running stream go on although the check has not come to a decision? On a busy computer that
/// passes, so ask again with the next look. But how long a check takes is also up to the tokens of the
/// caller, so only twice in a row.
pub(crate) fn goes_on_undecided(u: &mut Undecided, right: Right) -> bool {
    u.0 = if right == Right::Busy { u.0 + 1 } else { 0 };
    right == Right::Busy && u.0 < RIGHTS_UNDECIDED
}

/// Writes down why a running stream ends: no right any more, or none shown (8.8).
pub(crate) fn audit_ended(c: &RpcConn, right: Right, method: &str) {
    let busy = right == Right::Busy;
    audit_conn(c, if busy { "busy" } else { "forbidden" }, method);
}

/// May the peer call this method now? Methods of the protocol and the free ones need no right (12.2,
/// EL17), load methods have their own rule (12.5).
pub(crate) fn right_now(c: &RpcConn, method: u64, name: &str, kind: u8, args: &[Value]) -> Right {
    if method < FIRST_APP_METHOD_ID || crate::invites::is_free_method(name) {
        Right::Allow
    } else if crate::load::is_load_method(name) {
        right_to_load(c, name, kind)
    } else {
        right_to(c, name, kind, args)
    }
}

/// Changes of the roots, rights and revocations so far; `None` without access.
pub(crate) fn rights_version(c: &RpcConn) -> Option<u64> {
    let a = c.access.as_ref()?;
    Some(authorizer_version(&a.authorizer.lock().unwrap()))
}

/// A running stream that began because its caller has the right, or because the peer is admitted.
pub(crate) struct RightWatch {
    pub method: u64,
    pub name: String,
    pub kind: u8,
    pub args: Vec<Value>,
    /// [`rights_version`] from before the right was asked for
    pub version: Option<u64>,
}

/// Does the node ask again for this stream? Port forwarding asks by itself, with limits of its own
/// (12.6).
pub(crate) fn is_watched(c: &RpcConn, method: u64, name: &str) -> bool {
    c.access.is_some() && method >= FIRST_APP_METHOD_ID && name != crate::forward::FORWARD_OPEN
}

/// Ends when the caller of a running stream may no longer call its method; never without a watch.
pub(crate) async fn right_ends(c: &RpcConn, watch: Option<RightWatch>) {
    let (Some(w), Some(a)) = (watch, &c.access) else {
        return std::future::pending().await;
    };
    let (mut known, mut asked) = (w.version, Instant::now());
    let mut undecided = Undecided::default();
    loop {
        tokio::time::sleep(a.look).await;
        let seen = rights_version(c);
        if seen == known && asked.elapsed() < a.ask {
            continue;
        }
        check_admission(c);
        let open = c.state.lock().unwrap().admitted || runs_unadmitted(c, w.method);
        let right = if open {
            right_now(c, w.method, &w.name, w.kind, &w.args)
        } else {
            Right::Deny
        };
        match right {
            r if goes_on_undecided(&mut undecided, r) => {}
            Right::Allow => (known, asked) = (seen, Instant::now()),
            r => {
                audit_ended(c, r, &w.name);
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A busy computer: twice in a row is no reason to end a stream (RE8).
    #[test]
    fn undecided_only_twice_in_a_row() {
        use Right::*;
        let mut u = Undecided::default();
        let looks =
            [Busy, Busy, Allow, Busy, Busy, Busy, Deny].map(|r| goes_on_undecided(&mut u, r));
        assert_eq!(looks, [true, true, false, true, true, false, false]);
    }
}
