//! The daily files of the audit log (SPEC 9.3, 11.4, 14.3, PLANUNG LF5, LF6): `<dir>/YYYY-MM-DD`
//! (UTC) with the entries as a CBOR sequence. A day takes a limited number of bytes. Reading and
//! cleaning up go file by file, and a day whose IP addresses are all truncated is not read again:
//! `<dir>/truncated` names the last one. `audit.rs` keeps the log. Same in js/src/audit-days.ts
//! and go/audit_days.go.

use crate::audit_entry::{AuditEntry, audit_entry_from_value, audit_entry_value, truncate_ip};
use crate::cbor::{decode_sequence_prefix, encode_value};
use std::fs::OpenOptions;
use std::io::{Result as IoResult, Write};
use std::path::{Path, PathBuf};

/// One day in milliseconds.
pub const DAY_MS: i64 = 86_400_000;
/// Entries kept in memory (for admin.log without a folder).
pub const AUDIT_MEMORY: usize = 10_000;

/// File with the last day whose IP addresses are all truncated.
const TRUNCATED: &str = "truncated";

/// Where entries go: daily files in `dir`, or only the memory.
pub(crate) struct AuditDays {
    pub(crate) dir: Option<PathBuf>,
    /// the latest entries, at most `AUDIT_MEMORY`
    pub(crate) entries: Vec<AuditEntry>,
    /// the day written last and its bytes
    day: String,
    bytes: usize,
    /// every day up to this one is truncated; "" = none
    truncated: String,
}

/// The retention periods in ms (14.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AuditPeriods {
    /// how long an entry stays
    pub keep_ms: i64,
    /// how long the IP address in it stays whole
    pub ip_ms: i64,
}

/// Name of the daily file for a time, `YYYY-MM-DD` in UTC.
fn day_name(t: i64) -> String {
    let days = t.max(0).div_euclid(DAY_MS);
    // Civil from days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Start of a day YYYY-MM-DD in milliseconds; `None` if the name is no date.
fn day_start(name: &str) -> Option<i64> {
    let b = name.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let num = |s: &str| {
        s.parse::<i64>()
            .ok()
            .filter(|_| s.bytes().all(|c| c.is_ascii_digit()))
    };
    let (y, m, d) = (num(&name[0..4])?, num(&name[5..7])?, num(&name[8..10])?);
    let (y, m) = if m <= 2 { (y - 1, m + 9) } else { (y, m - 3) };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * m + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let start = (era * 146_097 + doe - 719_468) * DAY_MS;
    (day_name(start) == name).then_some(start)
}

/// Opens the daily files in `dir` (the folder exists), or an empty memory.
pub(crate) fn open_days(dir: Option<PathBuf>) -> AuditDays {
    let truncated = dir.as_deref().map(read_truncated).unwrap_or_default();
    AuditDays {
        dir,
        entries: Vec::new(),
        day: String::new(),
        bytes: 0,
        truncated,
    }
}

/// The mark in `<dir>/truncated`; without a readable one every day is read once.
fn read_truncated(dir: &Path) -> String {
    let name = std::fs::read_to_string(dir.join(TRUNCATED)).unwrap_or_default();
    let name = name.trim();
    day_start(name)
        .map(|_| name.to_string())
        .unwrap_or_default()
}

/// Options for a file that only the user of the node may read.
fn private_file() -> OpenOptions {
    let mut o = OpenOptions::new();
    o.create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    o
}

/// Writes a file next to it and renames it; false if that failed: errors of the log never stop
/// the node (9.3).
pub(crate) fn replace_file(file: &Path, data: &[u8]) -> bool {
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(".tmp");
    let write = || -> IoResult<()> {
        let mut f = private_file().write(true).truncate(true).open(&tmp)?;
        f.write_all(data)?;
        drop(f);
        std::fs::rename(&tmp, file)
    };
    write().is_ok()
}

fn set_truncated(d: &mut AuditDays, name: String) {
    if d.truncated == name {
        return;
    }
    if let Some(dir) = &d.dir {
        replace_file(&dir.join(TRUNCATED), format!("{name}\n").as_bytes());
    }
    d.truncated = name;
}

/// Appends an entry to the file of its day; false if the day has no room for it below `max` bytes
/// or it cannot be written. After the first entry without room the day is full.
pub(crate) fn append_day(d: &mut AuditDays, e: &AuditEntry, max: usize) -> bool {
    let day = day_name(e.time);
    let file = d.dir.as_ref().map(|dir| dir.join(&day));
    if d.day != day {
        let size = file.as_ref().and_then(|f| std::fs::metadata(f).ok());
        d.bytes = size.map_or(0, |m| m.len() as usize);
        d.day.clone_from(&day);
    }
    let b = encode_entry(e);
    if d.bytes + b.len() > max {
        d.bytes = max;
        return false;
    }
    if let Some(file) = file {
        // a clock that was set back: this day has whole addresses again
        if day <= d.truncated {
            let before = day_name(day_start(&day).unwrap_or(0) - DAY_MS);
            set_truncated(d, before);
        }
        let opened = private_file().append(true).open(&file);
        if opened.and_then(|mut f| f.write_all(&b)).is_err() {
            cut_back(&file, d.bytes as u64);
            return false;
        }
    }
    d.bytes += b.len();
    d.entries.push(e.clone());
    if d.entries.len() > AUDIT_MEMORY {
        let cut = d.entries.len() - AUDIT_MEMORY;
        d.entries.drain(..cut);
    }
    true
}

/// Takes away what a failed write left behind (no space on the disk): behind half an entry all later
/// ones of the day would be unreadable. Errors are ignored, the next cleanup cuts it off then.
fn cut_back(file: &Path, bytes: u64) {
    let Ok(f) = OpenOptions::new().write(true).open(file) else {
        return;
    };
    if f.metadata().is_ok_and(|m| m.len() > bytes) {
        let _ = f.set_len(bytes);
    }
}

/// Names of the daily files from the day of `since` on, ascending; empty without a folder.
pub(crate) fn list_days(d: &AuditDays, since: i64) -> Vec<String> {
    let Some(Ok(files)) = d.dir.as_ref().map(std::fs::read_dir) else {
        return Vec::new();
    };
    let first = day_name(since);
    let mut days: Vec<String> = files
        .filter_map(|f| f.ok()?.file_name().into_string().ok())
        .filter(|n| day_start(n).is_some() && *n >= first)
        .collect();
    days.sort();
    days
}

/// Entries of one day with `time >= since`; a file with a broken end up to the first broken entry.
pub(crate) fn read_day(d: &AuditDays, day: &str, since: i64) -> Vec<AuditEntry> {
    let raw = d.dir.as_ref().and_then(|x| std::fs::read(x.join(day)).ok());
    let mut entries = entries_of(&raw.unwrap_or_default());
    entries.retain(|e| e.time >= since);
    entries
}

fn encode_entry(e: &AuditEntry) -> Vec<u8> {
    encode_value(&audit_entry_value(e)).unwrap_or_default()
}

fn entries_of(raw: &[u8]) -> Vec<AuditEntry> {
    let values = decode_sequence_prefix(raw);
    values.iter().filter_map(audit_entry_from_value).collect()
}

/// The entry as it may stay at `now`: `None` once it is too old, with a truncated IP address when
/// due.
fn kept(mut e: AuditEntry, now: i64, p: AuditPeriods) -> Option<AuditEntry> {
    if now - e.time > p.keep_ms {
        return None;
    }
    if now - e.time > p.ip_ms {
        e.ip = e.ip.map(|ip| truncate_ip(&ip));
    }
    Some(e)
}

/// Enforces the retention periods (14.3), file by file. A day that is too old as a whole is
/// deleted without reading it. Only these days are read: today and yesterday (a broken end is cut
/// off), those with IP addresses to truncate, and the one whose first entries are too old.
pub(crate) fn prune_days(d: &mut AuditDays, now: i64, p: AuditPeriods) {
    let entries = std::mem::take(&mut d.entries);
    d.entries = (entries.into_iter())
        .filter_map(|e| kept(e, now, p))
        .collect();
    let Some(dir) = d.dir.clone() else { return };
    let yesterday = day_name(now - DAY_MS);
    let mut done = d.truncated.clone();
    let mut ok = true;
    for name in list_days(d, 0) {
        let file = dir.join(&name);
        let start = day_start(&name).unwrap_or(0);
        if now - (start + DAY_MS) > p.keep_ms {
            let _ = std::fs::remove_file(&file); // in use: the next cleanup tries again
            continue;
        }
        let due = (name > d.truncated && now - start > p.ip_ms) || now - start > p.keep_ms;
        if !due && name < yesterday {
            continue;
        }
        ok = rewrite_day(&file, now, p).is_ok() && ok;
        if name == d.day {
            d.day.clear(); // its size may have changed
        }
        // all of its entries are older than the period of the IP addresses: never read it again
        if ok && name > done && now - (start + DAY_MS) > p.ip_ms {
            done = name;
        }
    }
    set_truncated(d, done);
}

/// Writes a daily file anew without what is too old and without a broken end (a write that was
/// aborted), behind which all later entries of the day would be unreadable. Without a readable
/// entry the file goes.
fn rewrite_day(file: &Path, now: i64, p: AuditPeriods) -> IoResult<()> {
    let raw = std::fs::read(file)?;
    let entries = entries_of(&raw).into_iter();
    let out: Vec<u8> = entries
        .filter_map(|e| kept(e, now, p))
        .flat_map(|e| encode_entry(&e))
        .collect();
    if out.is_empty() {
        return std::fs::remove_file(file);
    }
    if out != raw && !replace_file(file, &out) {
        return Err(std::io::Error::other("daily file"));
    }
    Ok(())
}
