//! The list of what a root has revoked (SPEC 11.3): `<root file>.revocations`, a CBOR sequence of signed
//! entries. The next `seq` comes from it, so a lost list must not count as an empty one: nodes know the
//! first numbers already and would not take a new revocation (PLANUNG RE5).

use std::path::{Path, PathBuf};

use crate::cbor::{Value, decode_sequence, encode_value};
use crate::issue::{IssueError, Root, err, sign_revocation};
use crate::node::write_private;
use crate::revocations::{
    Revocation, cose_parts, parse_revocation_payload, stored_revocations, verify_revocation,
};

fn log_err(e: impl ToString) -> IssueError {
    err("log", e.to_string())
}

/// The revocation log of a root file: `<root file>.revocations` (CBOR sequence of entries).
pub fn revocation_log_path(root_file: &Path) -> PathBuf {
    let mut p = root_file.as_os_str().to_owned();
    p.push(".revocations");
    p.into()
}

/// Writes the empty list of a root that has never revoked anything. An existing one stays as it is:
/// error `log-exists`.
pub fn create_revocation_log(root_file: &Path) -> Result<(), IssueError> {
    let file = revocation_log_path(root_file);
    if file.exists() {
        return Err(err("log-exists", "revocation log exists"));
    }
    write_private(&file, &[]).map_err(log_err)
}

/// An entry of the list: its content and the signed bytes.
type Entry = (Revocation, Vec<u8>);

/// The entries of the list, each checked against the root; `None` without a file.
fn read_log(root: &Root, file: &Path) -> Result<Option<Vec<Entry>>, IssueError> {
    let raw = match std::fs::read(file) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        r => r.map_err(log_err)?,
    };
    let unreadable = || err("log", "revocation log unreadable");
    let list = decode_sequence(&raw).map_err(|_| unreadable())?;
    let mut out = Vec::new();
    for v in list {
        let Value::Bytes(b) = v else {
            return Err(unreadable());
        };
        out.push((checked(root, &b)?, b));
    }
    Ok(Some(out))
}

/// The revocation IDs in the list of a root file, to show what is revoked; empty without a file. The signatures
/// are not checked here: [`revoke_logged`] does that before it signs, a node before it takes them.
pub(crate) fn revoked_ids(root_file: &Path) -> Result<Vec<Vec<u8>>, IssueError> {
    let raw = match std::fs::read(revocation_log_path(root_file)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        r => r.map_err(log_err)?,
    };
    let id = |v: Value| {
        let Value::Bytes(b) = v else { return None };
        Some(parse_revocation_payload(&cose_parts(&b)?.1)?.revocation_id)
    };
    (decode_sequence(&raw).ok())
        .and_then(|l| l.into_iter().map(id).collect())
        .ok_or_else(|| err("log", "revocation log unreadable"))
}

fn checked(root: &Root, entry: &[u8]) -> Result<Revocation, IssueError> {
    let pq_key = root.mldsa.as_ref().map(|m| m.public_key.as_slice());
    verify_revocation(entry, &root.root_id, pq_key)
        .ok_or_else(|| err("log", "revocation log: invalid entry"))
}

/// Written as a whole next to it and renamed: half an entry would make the list unreadable.
fn write_log(file: &Path, list: &[Entry]) -> Result<(), IssueError> {
    let mut raw = Vec::new();
    for (_, b) in list {
        raw.extend(encode_value(&Value::Bytes(b.clone())).map_err(log_err)?);
    }
    write_private(file, &raw).map_err(log_err)
}

fn next_seq(list: &[Entry]) -> u64 {
    list.iter().map(|(r, _)| r.seq).max().unwrap_or(0) + 1
}

/// Signs a revocation of `revocation_id` with the next `seq` of the list and adds it there. Errors:
/// `log-missing` (no list: [`restore_revocation_log`] or [`create_revocation_log`] first), `log`
/// (unreadable or an invalid entry), `already-revoked`. Returns `seq` and the signed entry (the
/// content of a `.rev` file).
pub fn revoke_logged(
    root: &Root,
    root_file: &Path,
    revocation_id: &[u8],
    until: u64,
) -> Result<(u64, Vec<u8>), IssueError> {
    let file = revocation_log_path(root_file);
    let mut list =
        read_log(root, &file)?.ok_or_else(|| err("log-missing", "revocation log missing"))?;
    if list.iter().any(|(r, _)| r.revocation_id == revocation_id) {
        return Err(err("already-revoked", "already revoked"));
    }
    let seq = next_seq(&list);
    let entry = sign_revocation(root, seq, revocation_id, until)?;
    list.push((checked(root, &entry)?, entry.clone()));
    write_log(&file, &list)?;
    Ok((seq, entry))
}

/// What [`restore_revocation_log`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Restored {
    /// So many entries are in the list now.
    pub entries: usize,
    /// Those with a new number (`seq` and the signed entry): they have to go to the nodes once more.
    pub renewed: Vec<(u64, Vec<u8>)>,
}

/// Completes the list, or writes it anew, from what nodes have stored (`revocations/<root-id hex>` in the
/// folder of a node, 11.4). What was signed here under a number that a node knows for another revocation
/// gets a new number. Error `log-node`: a file is no such file or has an entry of another root.
pub fn restore_revocation_log(
    root: &Root,
    root_file: &Path,
    stored: &[Vec<u8>],
) -> Result<Restored, IssueError> {
    let file = revocation_log_path(root_file);
    let own = read_log(root, &file)?.unwrap_or_default();
    let bad = || err("log-node", "not the stored revocations of this root");
    let mut list: Vec<Entry> = Vec::new();
    let mut again: Vec<Revocation> = Vec::new();
    let mut highest = 0;
    let mut take = |r: Revocation, b: Vec<u8>| {
        if list.iter().any(|(x, _)| x.revocation_id == r.revocation_id) {
        } else if list.iter().any(|(x, _)| x.seq == r.seq) {
            again.push(r);
        } else {
            list.push((r, b));
        }
    };
    for raw in stored {
        let (max, entries) = stored_revocations(raw).ok_or_else(bad)?;
        highest = highest.max(max);
        for b in entries {
            take(checked(root, &b).map_err(|_| bad())?, b);
        }
    }
    for (r, b) in own {
        take(r, b);
    }
    again.retain(|r| !list.iter().any(|(x, _)| x.revocation_id == r.revocation_id));
    list.sort_by_key(|(r, _)| r.seq);
    if next_seq(&list) <= highest {
        // the node has deleted the last ones after their end: an entry that has ended keeps the number
        let mut id = [0u8; 64];
        getrandom::fill(&mut id).map_err(log_err)?;
        let entry = sign_revocation(root, highest, &id, 1)?;
        list.push((checked(root, &entry)?, entry));
    }
    let mut renewed = Vec::new();
    for r in again {
        let seq = next_seq(&list);
        let entry = sign_revocation(root, seq, &r.revocation_id, r.until)?;
        list.push((checked(root, &entry)?, entry.clone()));
        renewed.push((seq, entry));
    }
    write_log(&file, &list)?;
    Ok(Restored {
        entries: list.len(),
        renewed,
    })
}
