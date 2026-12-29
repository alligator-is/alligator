//! Partners in the authorizer (SPEC 8.13, PLANUNG DK20 to DK40): mandates that came along with tokens,
//! which rules hold for a token, and whose revocation counts for what (8.8, DK23). Part of `authorizer`.
//! Same behaviour as `js/src/authorizer-partner.ts` and `go/authorizer_partner.go`
//! (vectors/partner.json).

use super::{
    Authorizer, AzRoot, BundleMandate, Outcome, StoredToken, TokenBundle, az_root, clear_caches,
    hex, token_ref,
};
use crate::mandate::{Mandate, mandate_holds, partner_revocation_id, read_mandate, verify_mandate};
use crate::revocations::{Revocation, RevocationRootConfig};
use crate::roots::{root_id_profile, root_pq_key_matches};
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
    /// As it was checked.
    bytes: Vec<u8>,
    /// What the issuer may revoke besides `mandate.id`: everything it has given the partner (PLANUNG DK34).
    partner_id: [u8; 64],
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
fn mandate_counts(az: &Authorizer, h: &HeldMandate, now: i64) -> bool {
    trusted_root(az, &h.mandate.issuer).is_some_and(|issuer| {
        let revoked = |id: &[u8; 64]| is_revoked(az, id, &issuer.id);
        issuer.scope.is_none()
            && mandate_holds(&h.mandate, now)
            && ![&h.mandate.id, &h.partner_id].into_iter().any(revoked)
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
        .filter(|h| h.root.id == root && mandate_counts(az, h, now))
        .map(|h| &h.root)
        .collect()
}

/// Does a token count under this entry? One that is bound to mandates only under those of the issuers it
/// names (PLANUNG DK33).
pub(super) fn counts_under(t: &StoredToken, r: &AzRoot) -> bool {
    let Some(from) = &t.mandate_from else {
        return true;
    };
    r.issuer.as_ref().is_some_and(|id| from.contains(id))
}

/// Datalog that also says under whose mandate a token is asked, `mandate(hex:…)`; as it is for a token of a
/// root in `roots` (8.13).
pub(super) fn with_mandate(code: &str, r: &AzRoot) -> String {
    match &r.issuer {
        Some(id) => format!("{code}\nmandate(hex:{});", hex(id)),
        None => code.to_string(),
    }
}

/// The entries that hold for this token: with `maxDays` it has to end within these days, by what its root
/// has signed (`authority_end`). A block the holder has added does not count: with it a token for a year
/// would be one for a few days that begins anew each day (8.12, PLANUNG MD1). The node looks at this end itself:
/// a token may name a time of its own, and with that its check always holds (PLANUNG DK35). One that is bound to
/// a mandate has only the entries of its issuers (PLANUNG DK33). None: the token counts for nothing.
pub(super) fn rules_for<'a>(az: &'a Authorizer, t: &StoredToken, now: i64) -> Vec<&'a AzRoot> {
    let in_time = |days: u16| {
        let latest = now + i64::from(days) * 86_400 + MAX_DAYS_GRACE_SECS;
        t.root_end.is_some_and(|e| now < e && e <= latest)
    };
    let mut rules = entries_for(az, &t.root, now);
    rules.retain(|r| {
        let days = r.scope.as_ref().and_then(|s| s.max_days);
        days.is_none_or(in_time) && counts_under(t, r)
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
    let counts = |h: &&HeldMandate| mandate_counts(az, h, now);
    let known: Vec<_> = az.mandates.iter().filter(counts).collect();
    let mut found = one_of_each(&known).find_map(|h| {
        Some(FoundPartner {
            biscuit: open(&h.root)?,
            root: h.root.clone(),
            fresh: Vec::new(),
        })
    });
    for b in t.mandates.iter().take(MAX_BUNDLE_MANDATES) {
        let Some(h) = read_held(&b.mandate).filter(|h| mandate_counts(az, h, now)) else {
            continue;
        };
        if found.as_ref().is_some_and(|f| f.root.id != h.root.id) {
            continue;
        }
        let fresh = found.iter().flat_map(|f| f.fresh.iter().map(|(h, _)| h));
        let all: Vec<_> = known.iter().copied().chain(fresh).collect();
        if !has_room(&all, &h) {
            continue;
        }
        let opened = match found {
            Some(_) => None,
            None => match open(&h.root) {
                Some(b) => Some(b),
                None => continue,
            },
        };
        let Some(key) = signed_by_issuer(az, b, &h.mandate) else {
            continue;
        };
        if let Some(biscuit) = opened {
            found = Some(FoundPartner {
                root: h.root.clone(),
                biscuit,
                fresh: Vec::new(),
            });
        }
        if let Some(f) = &mut found {
            f.fresh.push((h, key));
        }
    }
    found
}

/// One mandate of each partner: a token is tried once with the key of a partner, not once for each of its
/// mandates (PLANUNG DK38).
fn one_of_each<'a>(all: &'a [&'a HeldMandate]) -> impl Iterator<Item = &'a HeldMandate> {
    let first = |(i, h): &(usize, &&HeldMandate)| !all[..*i].iter().any(|x| x.root.id == h.root.id);
    all.iter().enumerate().filter(first).map(|(_, h)| *h)
}

fn read_held(bytes: &[u8]) -> Option<HeldMandate> {
    let m = read_mandate(bytes)?;
    let mut root = az_root(&m.partner)?;
    root.scope = Some(m.scope.clone());
    root.issuer = Some(m.issuer.clone());
    Some(HeldMandate {
        bytes: bytes.to_vec(),
        partner_id: partner_revocation_id(&m.partner),
        mandate: m,
        root,
    })
}

/// Is there room for this mandate beside `all`, and is it new? With four of the partner the one that ends first
/// makes room, so that it does not matter which comes first (PLANUNG DK39).
fn has_room(all: &[&HeldMandate], h: &HeldMandate) -> bool {
    let same = || all.iter().filter(|x| x.root.id == h.root.id);
    let not_before = |x: &&&HeldMandate| x.mandate.until >= h.mandate.until;
    if same().any(|x| x.mandate.id == h.mandate.id) {
        return false;
    }
    match same().count() < MAX_PARTNER_MANDATES {
        true => all.len() < MAX_MANDATES,
        false => same().filter(not_before).count() < MAX_PARTNER_MANDATES,
    }
}

/// Checks the signatures. Returns the ML-DSA key of the issuer, if it matches its root ID (8.11, PLANUNG DK19).
/// `None`: not signed by it.
fn signed_by_issuer(az: &Authorizer, b: &BundleMandate, m: &Mandate) -> Option<Option<Vec<u8>>> {
    let known = trusted_root(az, &m.issuer)?.pq_key.as_ref();
    let key = known.or(b.issuer_pq_key.as_ref());
    verify_mandate(&b.mandate, key.map(Vec::as_slice))?;
    Some(key.filter(|k| root_pq_key_matches(&m.issuer, k)).cloned())
}

/// Takes on new mandates of one partner and forgets those that no longer count, and of more than four of the
/// partner those that end first; keeps the keys of their issuers. `true`: one that still counted is gone.
pub(super) fn take_mandates(
    az: &mut Authorizer,
    fresh: Vec<(HeldMandate, Option<Vec<u8>>)>,
    now: i64,
) -> bool {
    let Some(partner) = fresh.first().map(|(h, _)| h.root.id.clone()) else {
        return false;
    };
    let mut all = std::mem::take(&mut az.mandates);
    all.retain(|h| mandate_counts(az, h, now));
    for (h, key) in fresh {
        if let Some(r) = az.roots.iter_mut().find(|r| r.id == h.mandate.issuer) {
            r.pq_key = r.pq_key.take().or(key);
        }
        all.push(h);
    }
    let mut same: Vec<_> = all.iter().filter(|h| h.root.id == partner).collect();
    same.sort_by_key(|h| std::cmp::Reverse(h.mandate.until));
    let over: Vec<_> = (same.iter().skip(MAX_PARTNER_MANDATES))
        .map(|h| h.mandate.id)
        .collect();
    all.retain(|h| !over.contains(&h.mandate.id));
    az.mandates = all;
    !over.is_empty()
}

/// What a node stores of a bundle after `add_token` (8.7, PLANUNG DK37): only what it has checked. Mandates that
/// did not count here are left out, and keys that do not belong to the root or issuer.
pub fn checked_bundle(az: &Authorizer, peer: &[u8], t: &TokenBundle) -> TokenBundle {
    let r = token_ref(&t.token);
    let mut own = az.peers.get(peer).into_iter().flatten();
    let root = own.find(|x| x.token_ref == r).map(|x| x.root.as_slice());
    let fits =
        |id: &[u8], key: &Option<Vec<u8>>| key.clone().filter(|k| root_pq_key_matches(id, k));
    let mut mandates: Vec<BundleMandate> = Vec::new();
    for b in &t.mandates {
        let id = read_mandate(&b.mandate).map(|m| m.id);
        let Some(h) = az.mandates.iter().find(|h| Some(h.mandate.id) == id) else {
            continue;
        };
        let key = fits(&h.mandate.issuer, &b.issuer_pq_key);
        match mandates.iter_mut().find(|x| x.mandate == h.bytes) {
            Some(x) => x.issuer_pq_key = x.issuer_pq_key.take().or(key),
            None => mandates.push(BundleMandate {
                mandate: h.bytes.clone(),
                issuer_pq_key: key,
            }),
        }
    }
    let root = root.filter(|r| root_id_profile(r) == "pq" && t.seal.is_some());
    TokenBundle {
        token: t.token.clone(),
        seal: root.and(t.seal.clone()),
        root_pq_key: root.and_then(|r| fits(r, &t.root_pq_key)),
        mandates,
    }
}

/// The partners with a mandate that counts at `now` (seconds), each once, with its ML-DSA key if known:
/// whose revocations a node has to know.
pub fn partner_roots(az: &Authorizer, now: i64) -> Vec<RevocationRootConfig> {
    let mut out: Vec<RevocationRootConfig> = Vec::new();
    for h in &az.mandates {
        let id = &h.root.id;
        if trusted_root(az, id).is_none()
            && mandate_counts(az, h, now)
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::RootScope;
    use crate::identity::Profile;
    use crate::issue::create_root;
    use crate::mandate::{MandateGrant, sign_mandate};

    // A token is tried with each partner, not with each of its mandates (PLANUNG DK38).
    #[test]
    fn one_mandate_of_each_partner() {
        let root = |b: u8| create_root(&[b; 32], Profile::Classic).unwrap();
        let held = |partner: u8| {
            let g = MandateGrant {
                partner: root(partner).root_id,
                scope: RootScope {
                    prefixes: vec!["shop.".into()],
                    groups: Vec::new(),
                    max_days: Some(30),
                },
                from: 1000,
                until: 2000,
            };
            read_held(&sign_mandate(&root(7), &g).unwrap()).unwrap()
        };
        let all: Vec<_> = [8, 8, 9, 8, 9, 8].into_iter().map(held).collect();
        let all: Vec<_> = all.iter().collect();
        let ids: Vec<_> = one_of_each(&all).map(|h| h.mandate.id).collect();
        assert_eq!(ids, [all[0].mandate.id, all[2].mandate.id]);
    }
}
