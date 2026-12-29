//! Partners in the authorizer (SPEC 8.13, PLANUNG DK20 to DK26): mandates that came along with tokens,
//! which rules hold for a token, and whose revocation counts for what (8.8, DK23). Part of `authorizer`.
//! Same behaviour as `js/src/authorizer-partner.ts` and `go/authorizer_partner.go`
//! (vectors/partner.json).

use super::{
    Authorizer, AzRoot, BundleMandate, Outcome, StoredToken, TokenBundle, az_root, clear_caches,
};
use crate::mandate::{Mandate, mandate_holds, read_mandate, verify_mandate};
use crate::revocations::{Revocation, RevocationRootConfig};
use biscuit_auth::Biscuit;

/// A node keeps at most this many mandates.
pub const MAX_MANDATES: usize = 64;
/// And this many of one partner.
pub const MAX_PARTNER_MANDATES: usize = 4;
/// At most this many mandates come along with a token.
pub const MAX_BUNDLE_MANDATES: usize = 4;
/// This much longer (seconds) than `maxDays` a token may hold: the clocks of the issuer and the node
/// differ (8.12).
pub const MAX_DAYS_GRACE_SECS: i64 = 5 * 60;

/// In `Authorizer.revoked` instead of a root: the application itself has revoked it.
const EVERYBODY: &[u8] = &[];

/// A mandate the node has taken on; `root` is the partner, as a root with this scope (8.12).
#[derive(Clone)]
pub(super) struct HeldMandate {
    pub(super) mandate: Mandate,
    pub(super) root: AzRoot,
}

/// Who has revoked what: a root and the ID of a block or a mandate (8.8, 8.13).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RevokedBy {
    pub root_id: Vec<u8>,
    pub revocation_id: Vec<u8>,
}

impl From<&Revocation> for RevokedBy {
    fn from(r: &Revocation) -> Self {
        RevokedBy {
            root_id: r.root_id.clone(),
            revocation_id: r.revocation_id.clone(),
        }
    }
}

/// A root from `roots`, or the own one.
fn trusted_root<'a>(az: &'a Authorizer, id: &[u8]) -> Option<&'a AzRoot> {
    az.roots.iter().find(|r| r.id == id)
}

/// Is this ID revoked for what `owner` has signed? The revocations of a root count for what it has signed
/// itself, those of a root without a scope for everything (8.8, PLANUNG DK23).
pub(super) fn is_revoked(az: &Authorizer, id: &[u8], owner: &[u8]) -> bool {
    let Some(by) = az.revoked.get(id) else {
        return false;
    };
    let unscoped = |r: &AzRoot| r.scope.is_none() && by.contains(&r.id);
    by.contains(EVERYBODY) || by.contains(owner) || az.roots.iter().any(unscoped)
}

/// Does a mandate count at `now` (seconds)? Asked anew for every decision (PLANUNG DK22).
fn mandate_counts(az: &Authorizer, m: &Mandate, now: i64) -> bool {
    trusted_root(az, &m.issuer).is_some_and(|issuer| {
        issuer.scope.is_none() && mandate_holds(m, now) && !is_revoked(az, &m.id, &issuer.id)
    })
}

/// What holds for the tokens of a root at `now`: its entry in `roots`, otherwise one entry for each mandate
/// that counts. A token may do what one of them allows; they are never mixed (8.13).
pub(super) fn entries_for<'a>(az: &'a Authorizer, root: &[u8], now: i64) -> Vec<&'a AzRoot> {
    if let Some(own) = trusted_root(az, root) {
        return vec![own];
    }
    az.mandates
        .iter()
        .filter(|h| h.root.id == root && mandate_counts(az, &h.mandate, now))
        .map(|h| &h.root)
        .collect()
}

/// The entries that hold for this token: with `maxDays` it has to end within these days, by what its root
/// has signed (`authority_end`). A block the holder has added does not count: with it a token for a year
/// would be one for a few days that begins anew each day (8.12, PLANUNG MD1). None: the token counts for
/// nothing.
pub(super) fn rules_for<'a>(az: &'a Authorizer, t: &StoredToken, now: i64) -> Vec<&'a AzRoot> {
    let in_time = |days: u16| {
        let latest = now + i64::from(days) * 86_400 + MAX_DAYS_GRACE_SECS;
        t.root_end.is_some_and(|e| e <= latest)
    };
    let mut rules = entries_for(az, &t.root, now);
    rules.retain(|r| {
        let days = r.scope.as_ref().and_then(|s| s.max_days);
        days.is_none_or(in_time)
    });
    rules
}

/// Asks for each rule that holds for a token until one allows it; otherwise what says least about the
/// right.
pub(super) fn any_rule(
    az: &Authorizer,
    t: &StoredToken,
    now: i64,
    mut f: impl FnMut(&AzRoot) -> Outcome,
) -> Outcome {
    let mut out = Outcome::Deny;
    for root in rules_for(az, t, now) {
        match f(root) {
            Outcome::Allow => return Outcome::Allow,
            o if o == Outcome::Busy || out == Outcome::Deny => out = o,
            _ => {}
        }
    }
    out
}

/// The partner that signed a token, the opened token, and the mandates that came along and are new here,
/// each with the ML-DSA key its issuer was checked with.
pub(super) struct FoundPartner {
    pub(super) root: AzRoot,
    pub(super) biscuit: Biscuit,
    pub(super) fresh: Vec<(HeldMandate, Option<Vec<u8>>)>,
}

/// Looks for the partner that signed a token, if no root in `roots` did: among the mandates the node knows
/// and those in the bundle. The signature of a new mandate is checked last. Takes nothing on;
/// `take_mandates` does.
pub(super) fn find_partner(az: &Authorizer, t: &TokenBundle, now: i64) -> Option<FoundPartner> {
    let open = |r: &AzRoot| Biscuit::from(&t.token, r.key).ok();
    let counts = |h: &&HeldMandate| mandate_counts(az, &h.mandate, now);
    let known: Vec<_> = az.mandates.iter().filter(counts).collect();
    let mut found = known.iter().find_map(|h| {
        Some(FoundPartner {
            biscuit: open(&h.root)?,
            root: h.root.clone(),
            fresh: Vec::new(),
        })
    });
    for b in t.mandates.iter().take(MAX_BUNDLE_MANDATES) {
        let Some(m) = read_mandate(&b.mandate).filter(|m| mandate_counts(az, m, now)) else {
            continue;
        };
        let fresh = found.iter().flat_map(|f| f.fresh.iter().map(|(h, _)| h));
        let all: Vec<_> = known.iter().copied().chain(fresh).collect();
        let of_partner = all.iter().filter(|h| h.root.id == m.partner).count();
        if all.len() >= MAX_MANDATES
            || of_partner >= MAX_PARTNER_MANDATES
            || all.iter().any(|h| h.mandate.id == m.id)
            || found.as_ref().is_some_and(|f| f.root.id != m.partner)
        {
            continue;
        }
        let Some(mut root) = az_root(&m.partner) else {
            continue;
        };
        root.scope = Some(m.scope.clone());
        let opened = match found {
            Some(_) => None,
            None => match open(&root) {
                Some(b) => Some(b),
                None => continue,
            },
        };
        let Some(key) = signed_by_issuer(az, b, &m) else {
            continue;
        };
        if let Some(biscuit) = opened {
            found = Some(FoundPartner {
                root: root.clone(),
                biscuit,
                fresh: Vec::new(),
            });
        }
        if let Some(f) = &mut found {
            f.fresh.push((HeldMandate { mandate: m, root }, key));
        }
    }
    found
}

/// Checks the signatures. Returns the ML-DSA key it did that with: one that came along has to match the
/// root ID (8.11, PLANUNG DK19). `None`: not signed by it.
fn signed_by_issuer(az: &Authorizer, b: &BundleMandate, m: &Mandate) -> Option<Option<Vec<u8>>> {
    let known = trusted_root(az, &m.issuer)?.pq_key.as_ref();
    let key = known.or(b.issuer_pq_key.as_ref());
    verify_mandate(&b.mandate, key.map(Vec::as_slice))?;
    Some(key.cloned())
}

/// Takes on new mandates and forgets those that no longer count; keeps the keys of their issuers.
pub(super) fn take_mandates(
    az: &mut Authorizer,
    fresh: Vec<(HeldMandate, Option<Vec<u8>>)>,
    now: i64,
) {
    if fresh.is_empty() {
        return;
    }
    let mut all = std::mem::take(&mut az.mandates);
    all.retain(|h| mandate_counts(az, &h.mandate, now));
    for (h, key) in fresh {
        if let Some(r) = az.roots.iter_mut().find(|r| r.id == h.mandate.issuer) {
            r.pq_key = r.pq_key.take().or(key);
        }
        all.push(h);
    }
    az.mandates = all;
}

/// The partners with a mandate that counts at `now` (seconds), each once, with its ML-DSA key if known:
/// whose revocations a node has to know.
pub fn partner_roots(az: &Authorizer, now: i64) -> Vec<RevocationRootConfig> {
    let mut out: Vec<RevocationRootConfig> = Vec::new();
    for h in &az.mandates {
        let id = &h.root.id;
        if trusted_root(az, id).is_none()
            && mandate_counts(az, &h.mandate, now)
            && !out.iter().any(|r| r.root_id == *id)
        {
            out.push(RevocationRootConfig {
                root_id: id.clone(),
                root_pq_key: root_pq_key(az, id),
            });
        }
    }
    out
}

/// ML-DSA-65 key of a root or partner, if known (own root, set, or from the first
/// valid token, 8.11).
pub fn root_pq_key(az: &Authorizer, id: &[u8]) -> Option<Vec<u8>> {
    let partners = az.mandates.iter().map(|h| &h.root);
    let mut all = az.roots.iter().chain(partners).filter(|r| r.id == id);
    all.find_map(|r| r.pq_key.clone())
}

/// Forgets revocations whose entry was deleted after `until` (8.8): the token has
/// expired by then anyway, and the list does not grow forever.
pub fn forget_revoked(az: &mut Authorizer, list: &[RevokedBy]) {
    for x in list {
        if let Some(by) = az.revoked.get_mut(&x.revocation_id) {
            by.remove(&x.root_id);
            if by.is_empty() {
                az.revoked.remove(&x.revocation_id);
            }
        }
    }
    if !list.is_empty() {
        clear_caches(az);
    }
}

/// Adds revocations of roots (8.8): they count for what this root has signed, those of a root without a
/// scope for everything. Affected tokens are dropped, the cache is cleared (8.5).
pub fn revoke_by(az: &mut Authorizer, list: &[RevokedBy]) {
    for x in list {
        let by = az.revoked.entry(x.revocation_id.clone()).or_default();
        by.insert(x.root_id.clone());
    }
    drop_revoked(az);
}

/// Revokes IDs as the application itself, without a signed entry: they count whoever signed the token.
pub fn revoke(az: &mut Authorizer, ids: &[Vec<u8>]) {
    for id in ids {
        let by = az.revoked.entry(id.clone()).or_default();
        by.insert(EVERYBODY.to_vec());
    }
    drop_revoked(az);
}

/// Drops the tokens that are revoked now and clears the caches (8.5, 8.8).
pub(super) fn drop_revoked(az: &mut Authorizer) {
    let mut peers = std::mem::take(&mut az.peers);
    peers.retain(|_, list| {
        list.retain(|t| {
            !t.revocation_ids
                .iter()
                .any(|id| is_revoked(az, id, &t.root))
        });
        !list.is_empty()
    });
    az.peers = peers;
    clear_caches(az);
}
