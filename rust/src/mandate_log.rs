//! The list of mandates a root has issued (SPEC 8.13, 11.3): `<root file>.mandates`, a CBOR sequence of the
//! signed mandates. To end what a partner may do, all of them have to be revoked, also one from last year
//! that is still valid (PLANUNG DK17). The list is not secret, but belongs to the backup of the root.

use std::path::{Path, PathBuf};

use crate::cbor::{Value, decode_sequence, encode_value};
use crate::config::RootScope;
use crate::issue::{Grant, IssueError, Root, err};
use crate::mandate::{
    MAX_MANDATE_DAYS, MAX_PARTNER_TOKEN_DAYS, Mandate, MandateGrant, mandate_holds,
    partner_revocation_id, read_mandate, sign_mandate,
};
use crate::node::write_private;
use crate::revocation_log::{revoke_logged, revoked_ids};

const DAY: i64 = 86_400;
/// From so many days before its end on a mandate should be renewed: a token with the old one may hold so long
/// (PLANUNG DK11).
pub const RENEW_MANDATE_DAYS: i64 = MAX_PARTNER_TOKEN_DAYS as i64;

fn log_err(e: impl ToString) -> IssueError {
    err("mandate-log", e.to_string())
}

/// The list of mandates of a root file: `<root file>.mandates`.
pub fn mandate_log_path(root_file: &Path) -> PathBuf {
    let mut p = root_file.as_os_str().to_owned();
    p.push(".mandates");
    p.into()
}

/// The mandates in the list, oldest first, each with its signed bytes; empty without a file. Their signatures
/// are not checked: whoever can write this file could also leave one out. Error `mandate-log`: unreadable or
/// a mandate of another root.
pub fn read_mandate_log(
    root_id: &[u8],
    root_file: &Path,
) -> Result<Vec<(Mandate, Vec<u8>)>, IssueError> {
    let raw = match std::fs::read(mandate_log_path(root_file)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        r => r.map_err(log_err)?,
    };
    let unreadable = || log_err("list of mandates unreadable");
    let entry = |v: Value| {
        let Value::Bytes(b) = v else { return None };
        let m = read_mandate(&b).filter(|m| m.issuer == root_id)?;
        Some((m, b))
    };
    let list = decode_sequence(&raw).map_err(|_| unreadable())?;
    (list.into_iter().map(entry).collect::<Option<_>>()).ok_or_else(unreadable)
}

/// Signs a mandate and adds it to the list. What ended before `now` (Unix seconds) goes out of the list.
/// Error `partner-revoked`: this root has revoked the partner as a whole, no node would take it.
pub fn sign_mandate_logged(
    root: &Root,
    root_file: &Path,
    g: &MandateGrant,
    now: i64,
) -> Result<(Mandate, Vec<u8>), IssueError> {
    let mut list = read_mandate_log(&root.root_id, root_file)?;
    if partner_revoked(root_file, &g.partner)? {
        return Err(err("partner-revoked", "the partner is revoked"));
    }
    list.retain(|(m, _)| !mandate_over(m, now));
    let bytes = sign_mandate(root, g)?;
    let mandate = read_mandate(&bytes).ok_or_else(|| log_err("invalid mandate"))?;
    list.push((mandate.clone(), bytes.clone()));
    let mut raw = Vec::new();
    for (_, b) in &list {
        raw.extend(encode_value(&Value::Bytes(b.clone())).map_err(log_err)?);
    }
    write_private(&mandate_log_path(root_file), &raw).map_err(log_err)?;
    Ok((mandate, bytes))
}

/// Has this mandate ended? Unlike `!mandate_holds` one that begins later has not.
pub fn mandate_over(m: &Mandate, now: i64) -> bool {
    u64::try_from(now).is_ok_and(|now| m.until <= now)
}

/// Where a mandate stands, for people.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MandateState {
    Revoked,
    Over,
    /// It begins later.
    Later,
    /// It holds, but ends within [`RENEW_MANDATE_DAYS`].
    Renew,
    Holds,
}

/// Where a mandate stands as far as it says so itself; whether it is revoked only the list of its root knows
/// ([`issued_mandates`]).
pub fn mandate_state(m: &Mandate, now: i64) -> MandateState {
    if mandate_over(m, now) {
        MandateState::Over
    } else if !mandate_holds(m, now) {
        MandateState::Later
    } else if m.until as i64 - now < RENEW_MANDATE_DAYS * DAY {
        MandateState::Renew
    } else {
        MandateState::Holds
    }
}

/// What a root has issued and where each mandate stands, oldest first. One that ends soon counts as renewed
/// ([`MandateState::Holds`]) when the partner has another one that ends later. Needs no passphrase.
pub fn issued_mandates(
    root_id: &[u8],
    root_file: &Path,
    now: i64,
) -> Result<Vec<(Mandate, MandateState)>, IssueError> {
    let revoked = revoked_ids(root_file)?;
    let list = read_mandate_log(root_id, root_file)?;
    let is_revoked = |m: &Mandate| {
        let whole = partner_revocation_id(&m.partner);
        revoked.iter().any(|id| *id == m.id || *id == whole)
    };
    let state = |m: &Mandate| {
        if is_revoked(m) {
            return MandateState::Revoked;
        }
        let renews = |x: &Mandate| x.partner == m.partner && x.until > m.until && !is_revoked(x);
        match mandate_state(m, now) {
            MandateState::Renew if list.iter().any(|(x, _)| renews(x)) => MandateState::Holds,
            s => s,
        }
    };
    Ok(list.iter().map(|(m, _)| (m.clone(), state(m))).collect())
}

/// The longest a token with these names may hold under the mandates, in seconds from `now`: nodes take no longer
/// one. Each right, prefix and group may hold as long as the longest mandate that allows it, the token as long as
/// the one that ends first; `None` without mandates. Error: the first name that none of them allows, it would
/// count on no node. A prefix wider than the scope still counts for what both have in common.
pub fn token_limit(g: &Grant, mandates: &[Mandate], now: i64) -> Result<Option<i64>, String> {
    let time = |m: &Mandate| {
        let days = m.scope.max_days.unwrap_or(MAX_PARTNER_TOKEN_DAYS);
        (i64::from(days) * DAY).min(m.until as i64 - now)
    };
    let longest = |name: &String, allows: &dyn Fn(&RootScope) -> bool| {
        let fits = mandates.iter().filter(|m| allows(&m.scope));
        fits.map(time).max().ok_or_else(|| name.clone())
    };
    let Some(mut limit) = mandates.iter().map(time).max() else {
        return Ok(None);
    };
    for r in &g.rights {
        let under = |p: &String| !r.starts_with("admin.") && r.starts_with(p.as_str());
        limit = limit.min(longest(r, &|s| s.prefixes.iter().any(under))?);
    }
    for r in &g.prefixes {
        let meets = |p: &String| r.starts_with(p.as_str()) || p.starts_with(r.as_str());
        limit = limit.min(longest(r, &|s| s.prefixes.iter().any(meets))?);
    }
    for x in &g.groups {
        limit = limit.min(longest(x, &|s| s.groups.contains(x))?);
    }
    Ok(Some(limit))
}

/// The revocation of a partner as a whole: `entry` is the content of a `.rev` file, and `mandates` so many
/// mandates in the list end with it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevokedPartner {
    pub seq: u64,
    pub entry: Vec<u8>,
    pub until: u64,
    pub mandates: usize,
}

/// Ends everything a root has given a partner: revokes the partner as a whole ([`partner_revocation_id`], PLANUNG
/// DK34) in the list of revocations of the root ([`revoke_logged`]), for as long as a mandate may hold. So it does
/// not matter whether the list of mandates is complete. `None`: revoked already.
pub fn revoke_partner(
    root: &Root,
    root_file: &Path,
    partner: &[u8],
    now: i64,
) -> Result<Option<RevokedPartner>, IssueError> {
    let revoked = revoked_ids(root_file)?;
    let mut list = read_mandate_log(&root.root_id, root_file)?;
    list.retain(|(m, _)| m.partner == partner);
    let longest = now.max(0) as u64 + MAX_MANDATE_DAYS * DAY as u64;
    let until = list.iter().map(|(m, _)| m.until).fold(longest, u64::max) + DAY as u64;
    list.retain(|(m, _)| !mandate_over(m, now) && !revoked.iter().any(|id| *id == m.id));
    match revoke_logged(root, root_file, &partner_revocation_id(partner), until) {
        Err(e) if e.code == "already-revoked" => Ok(None),
        r => {
            let (seq, entry) = r?;
            Ok(Some(RevokedPartner {
                seq,
                entry,
                until,
                mandates: list.len(),
            }))
        }
    }
}

/// Has this root revoked the partner as a whole ([`revoke_partner`])? Then no mandate for it counts any more, and
/// a new one needs another root of the partner.
pub fn partner_revoked(root_file: &Path, partner: &[u8]) -> Result<bool, IssueError> {
    let id = partner_revocation_id(partner);
    Ok(revoked_ids(root_file)?.iter().any(|x| *x == id))
}
