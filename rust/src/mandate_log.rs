//! The list of mandates a root has issued (SPEC 8.13, 11.3): `<root file>.mandates`, a CBOR sequence of the
//! signed mandates. To end what a partner may do, all of them have to be revoked, also one from last year
//! that is still valid (PLANUNG DK17). The list is not secret, but belongs to the backup of the root.

use std::path::{Path, PathBuf};

use crate::cbor::{Value, decode_sequence, encode_value};
use crate::issue::{Grant, IssueError, Root, err};
use crate::mandate::{
    MAX_PARTNER_TOKEN_DAYS, Mandate, MandateGrant, mandate_holds, read_mandate, sign_mandate,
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
pub fn sign_mandate_logged(
    root: &Root,
    root_file: &Path,
    g: &MandateGrant,
    now: i64,
) -> Result<(Mandate, Vec<u8>), IssueError> {
    let mut list = read_mandate_log(&root.root_id, root_file)?;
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
    let is_revoked = |m: &Mandate| revoked.iter().any(|id| *id == m.id);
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

/// The longest a token may hold with one of these mandates, in seconds from `now`: nodes take no longer one.
pub fn longest_token(mandates: &[Mandate], now: i64) -> Option<i64> {
    let days = |m: &Mandate| i64::from(m.scope.max_days.unwrap_or(MAX_PARTNER_TOKEN_DAYS));
    let one = |m: &Mandate| (days(m) * DAY).min(m.until as i64 - now);
    mandates.iter().map(one).max()
}

/// The first right, prefix or group that none of these mandates allows: it would count on no node. A prefix wider
/// than the scope still counts for what both have in common.
pub fn outside_mandates<'a>(g: &'a Grant, mandates: &[Mandate]) -> Option<&'a str> {
    let any = |f: &dyn Fn(&str) -> bool| {
        (mandates.iter().flat_map(|m| &m.scope.prefixes)).any(|p| f(p.as_str()))
    };
    let right = |r: &String| !r.starts_with("admin.") && any(&|p| r.starts_with(p));
    let prefix = |r: &String| any(&|p| r.starts_with(p) || p.starts_with(r.as_str()));
    let group = |x: &String| mandates.iter().any(|m| m.scope.groups.contains(x));
    (g.rights.iter().find(|r| !right(r)))
        .or(g.prefixes.iter().find(|r| !prefix(r)))
        .or(g.groups.iter().find(|x| !group(x)))
        .map(String::as_str)
}

/// A new entry in the list of revocations: `entry` is the content of a `.rev` file, `until` the end of the
/// mandate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevokedMandate {
    pub seq: u64,
    pub entry: Vec<u8>,
    pub until: u64,
}

/// Revokes every mandate of a partner that is not over, those in the list and `also` (one whose list is
/// lost), in the list of revocations of the root ([`revoke_logged`]). Returns what is new, nothing if all
/// are revoked already, and `None` if there is no mandate of this partner.
pub fn revoke_partner(
    root: &Root,
    root_file: &Path,
    partner: &[u8],
    also: Option<&Mandate>,
    now: i64,
) -> Result<Option<Vec<RevokedMandate>>, IssueError> {
    let mut all: Vec<Mandate> = also.cloned().into_iter().collect();
    all.extend((read_mandate_log(&root.root_id, root_file)?.into_iter()).map(|(m, _)| m));
    all.retain(|m| m.partner == partner && m.issuer == root.root_id && !mandate_over(m, now));
    if all.is_empty() {
        return Ok(None);
    }
    let mut out = Vec::new();
    for m in &all {
        match revoke_logged(root, root_file, &m.id, m.until) {
            Err(e) if e.code == "already-revoked" => {}
            r => {
                let (seq, entry) = r?;
                out.push(RevokedMandate {
                    seq,
                    entry,
                    until: m.until,
                });
            }
        }
    }
    Ok(Some(out))
}
