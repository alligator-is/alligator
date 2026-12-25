//! A right that outlives the connection its token came over (SPEC 2.3, PLANUNG DH14): until when
//! the tokens of a peer give it, and whether they still do. Part of `authorizer`. Same behaviour as
//! `tokenGrant` in `js/src/authorizer.ts` and `go/token_grant.go`.

use super::{Authorizer, CallFacts, Outcome, StoredToken, evaluate, is_full};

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

fn at(az: &Authorizer, peer: &[u8], method: &str, t: &StoredToken, now: i64) -> Outcome {
    let call = CallFacts {
        peer,
        method,
        kind: 0,
        args: &[],
        now,
    };
    evaluate(az, t, &call, is_full(az, peer))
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
        !t.revocation_ids.iter().any(|id| az.revoked.contains(id))
            && at(az, &g.peer, &g.method, t, now) != Outcome::Deny
    })
}
