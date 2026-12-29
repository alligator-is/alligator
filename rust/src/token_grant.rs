//! A right that outlives the connection its token came over (SPEC 2.3, PLANUNG DH14): until when
//! the tokens of a peer give it, and whether they still do; and what a token says beyond a call
//! (2.6). Part of `authorizer`. Same behaviour as `tokenGrant`, `bundleAllows` and
//! `holdsValidToken` in `js/src/authorizer.ts` and as `go/token_grant.go`.

use super::{
    Authorizer, BUSY_CHECKS, BUSY_SHARE, BUSY_WINDOW, BusyChecks, CallFacts, Outcome, Question,
    StoredToken, TokenBundle, any_rule, counted, counted_too, evaluate, holder_code, is_full,
    is_revoked, is_spent, run, verify_token, with_mandate,
};
use crate::cbor::Value;
use std::time::Instant;

/// A right of a peer to call one method, from the tokens it has presented on its connection.
pub struct TokenGrant {
    /// When its tokens end (Unix time in s), at most the time asked for.
    pub until: i64,
    peer: Vec<u8>,
    method: String,
    tokens: Vec<StoredToken>,
}

/// Counts the changes of roots, scopes, group rights and revocations: a `TokenGrant` from before is
/// to be looked at again.
pub fn authorizer_version(az: &Authorizer) -> u64 {
    az.version
}

/// What a token says about a method at a time, as a question of its own.
fn at(az: &Authorizer, peer: &[u8], method: &str, t: &StoredToken, now: i64) -> Outcome {
    let call = CallFacts {
        peer,
        method,
        kind: 0,
        args: &[],
        now,
    };
    counted(az, peer, |q| evaluate(az, t, &call, q))
}

/// The right of a peer to call `method`, without the cache for decisions. `None`: it has none now.
/// The right holds as long as one of the tokens gives it, at most for `ahead` seconds. When a token
/// ends is found by asking it about later times, so any form of an expiry counts, also in an added
/// block.
pub fn token_grant(
    az: &Authorizer,
    peer: &[u8],
    method: &str,
    now: i64,
    ahead: i64,
) -> Option<TokenGrant> {
    let allows = |t: &StoredToken, now| at(az, peer, method, t, now) == Outcome::Allow;
    let all = az.peers.get(peer).map(Vec::as_slice).unwrap_or(&[]);
    let tokens: Vec<_> = all.iter().filter(|t| allows(t, now)).cloned().collect();
    let end = |t: &StoredToken| {
        let (mut good, mut bad) = (now, now + ahead);
        if allows(t, bad) {
            return bad;
        }
        while bad - good > 1 {
            let mid = good + (bad - good) / 2;
            if allows(t, mid) {
                good = mid;
            } else {
                bad = mid;
            }
        }
        bad
    };
    Some(TokenGrant {
        until: tokens.iter().map(end).max()?,
        peer: peer.to_vec(),
        method: method.into(),
        tokens,
    })
}

/// Do the tokens still give the right?
pub fn token_grant_holds(az: &Authorizer, g: &TokenGrant, now: i64) -> bool {
    g.tokens.iter().any(|t| {
        // a run limit reached under load takes nothing away that has been given
        !t.revocation_ids
            .iter()
            .any(|id| is_revoked(az, id, &t.root))
            && at(az, &g.peer, &g.method, t, now) != Outcome::Deny
    })
}

/// Does a token that came along with something its holder has signed give `peer` the right to
/// `method` now (2.6)? Only tokens of `roots` count. Nothing is stored.
pub fn bundle_allows(
    az: &Authorizer,
    peer: &[u8],
    t: &TokenBundle,
    method: &str,
    now: i64,
    roots: &[Vec<u8>],
) -> bool {
    verify_token(az, peer, t, None, now).is_ok_and(|(t, _)| {
        roots.contains(&t.root) && at(az, peer, method, &t, now) == Outcome::Allow
    })
}

/// A call without its caller and time, for [`holds_valid_token`].
#[derive(Debug, Clone)]
pub struct CallOf {
    pub method: String,
    pub kind: i64,
    pub args: Vec<Value>,
}

/// Has the peer presented a token that is valid at this moment, whatever it is for (2.6)? Without
/// the caches: a decision may be a minute old. A token only for certain methods counts if one of
/// `calls` is among them. These may be many: together the tokens may take as long as calls that follow
/// each other, each its part of it, so that a slow one does not hide a good one behind it (9.2, PLANUNG
/// NS13).
pub fn holds_valid_token(az: &Authorizer, peer: &[u8], now: i64, calls: &[CallOf]) -> bool {
    let code = holder_code(az, peer, now);
    let tokens = az.peers.get(peer).map(Vec::as_slice).unwrap_or(&[]);
    let allows = |t: &StoredToken, c: &CallOf, q: &mut Question| {
        let call = CallFacts {
            peer,
            method: &c.method,
            kind: c.kind,
            args: &c.args,
            now,
        };
        evaluate(az, t, &call, q) == Outcome::Allow
    };
    let (full, len) = (is_full(az, peer), tokens.len().max(1) as u32);
    // at least two: a single one may have ended because the computer was busy
    let (n, took) = ((BUSY_CHECKS / len).max(2), BUSY_WINDOW / BUSY_SHARE);
    tokens.iter().any(|t| {
        let mut own = BusyChecks {
            from: Instant::now(),
            n: BUSY_CHECKS - n,
            took: took - took / len,
        };
        let mut holds = |f: &dyn Fn(&mut Question) -> bool| {
            !is_spent(&own) && counted_too(az, peer, full, Some(&mut own), |q| f(q))
        };
        let mine = |r: &_, q: &mut _| run(az, t, &with_mandate(&code, r), 0, q);
        holds(&|q| any_rule(az, t, now, |r| mine(r, q)) == Outcome::Allow)
            || calls.iter().any(|c| holds(&|q| allows(t, c, q)))
    })
}
