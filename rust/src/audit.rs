//! Audit log (SPEC 9.3, 14.3; PLANUNG 3.6, LF): denied calls (403), invalid tokens, connection
//! errors (5.1) and rejected connections (9.2, 8.10). Peer IDs appear only as pseudonyms
//! (`BLAKE2s-128(key = log-key, peer-id)`). Entries are deleted after 30 days, IP addresses in
//! them truncated after 7; `"log"` in node.json changes both. The log has a rate limit and takes
//! at most 16 MiB a day.
//!
//! Entry: CBOR `[time-ms, kind, peer (16 bytes) / null, ip / null, detail]` (audit_entry.rs),
//! stored in daily files (audit_days.rs). Same behaviour as js/src/audit.ts and go/audit.go
//! (vectors/audit.json).

use crate::audit_days::{
    AuditDays, append_day, list_days, open_days, prune_days, read_day, replace_file,
};
use crate::cbor::{Value, decode_value, encode_value};
use crate::config_log::LogConfig;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub use crate::audit_days::{AUDIT_MEMORY, AuditPeriods, DAY_MS};
pub use crate::audit_entry::*;

/// The log-key rotates after this time (14.3).
pub const AUDIT_KEY_MS: i64 = 30 * DAY_MS;
/// Rate limit: entries per second (9.3).
pub const DEFAULT_AUDIT_RATE: usize = 100;
/// The log takes at most this many bytes a day (UTC); after that entries are only counted (9.2).
pub const AUDIT_DAY_BYTES: usize = 16 * 1024 * 1024;

/// The log of a node: daily files or memory only, retention periods, limits per second and day,
/// log-keys for the pseudonyms and the listeners of `admin.log`. The caller puts it in a mutex.
pub struct AuditLog {
    rate: usize,
    day_bytes: usize,
    /// how long entries and the whole IP addresses in them stay
    pub periods: AuditPeriods,
    /// log-keys with the start of their period; the last one is current
    pub keys: Vec<(i64, Vec<u8>)>,
    days: AuditDays,
    window: i64,
    count: usize,
    dropped: usize,
    last_prune: i64,
    /// receive every new entry (admin.log with live, 11.1); run under the log's mutex
    /// and must not block
    listeners: Vec<(u64, AuditListener)>,
    next_id: u64,
}

/// Receiver of new entries, see [`watch_audit`].
pub type AuditListener = Box<dyn Fn(&AuditEntry) + Send>;

fn random_key() -> Vec<u8> {
    let mut k = vec![0u8; 32];
    getrandom::fill(&mut k).expect("randomness");
    k
}

/// Options: `dir` stores day files `<dir>/YYYY-MM-DD` (CBOR sequence) and the log-keys in
/// `<dir>/keys`; `log` is `"log"` of node.json (11.4), `None` = its defaults. `rate` and
/// `day_bytes` (0 = default) and `key` (fixed log-key) are for tests.
#[derive(Default)]
pub struct AuditOptions {
    pub dir: Option<PathBuf>,
    pub log: Option<LogConfig>,
    pub rate: usize,
    pub day_bytes: usize,
    pub key: Option<Vec<u8>>,
}

/// Creates the log and enforces the retention periods. `now` in milliseconds since 1970.
pub fn create_audit_log(o: AuditOptions, now: i64) -> std::io::Result<AuditLog> {
    let or = |n: usize, default: usize| if n == 0 { default } else { n };
    let log = o.log.unwrap_or_default();
    let mut keys = Vec::new();
    if let Some(d) = &o.dir {
        create_private_dir(d)?;
        keys = load_keys(d);
    }
    let mut l = AuditLog {
        rate: or(o.rate, DEFAULT_AUDIT_RATE),
        day_bytes: or(o.day_bytes, AUDIT_DAY_BYTES),
        periods: AuditPeriods {
            keep_ms: i64::from(log.keep_days) * DAY_MS,
            ip_ms: i64::from(log.ip_days) * DAY_MS,
        },
        keys,
        days: open_days(o.dir),
        window: 0,
        count: 0,
        dropped: 0,
        last_prune: 0,
        listeners: Vec::new(),
        next_id: 0,
    };
    if let Some(k) = o.key {
        l.keys = vec![(now, k)];
        save_keys(&l);
    }
    prune_audit(&mut l, now);
    Ok(l)
}

/// Creates a folder that only the user of the node may open.
fn create_private_dir(d: &Path) -> std::io::Result<()> {
    let mut b = std::fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o700);
    }
    b.create(d)
}

fn save_keys(l: &AuditLog) {
    let Some(d) = &l.days.dir else { return };
    let list = l
        .keys
        .iter()
        .map(|(s, k)| Value::Array(vec![Value::Int(*s as i128), Value::Bytes(k.clone())]))
        .collect();
    if let Ok(b) = encode_value(&Value::Array(list)) {
        replace_file(&d.join("keys"), &b);
    }
}

fn load_keys(d: &Path) -> Vec<(i64, Vec<u8>)> {
    let Ok(raw) = std::fs::read(d.join("keys")) else {
        return Vec::new();
    };
    let Ok(Value::Array(list)) = decode_value(&raw) else {
        return Vec::new();
    };
    list.iter()
        .filter_map(|k| match k {
            Value::Array(x) => match x.as_slice() {
                [Value::Int(s), Value::Bytes(k)] if k.len() == 32 => Some((*s as i64, k.clone())),
                _ => None,
            },
            _ => None,
        })
        .collect()
}

/// The current log-key; rotates after 30 days (14.3).
fn current_key(l: &mut AuditLog, now: i64) -> Vec<u8> {
    if let Some((start, k)) = l.keys.last()
        && now - start < AUDIT_KEY_MS
    {
        return k.clone();
    }
    let k = random_key();
    l.keys.push((now, k.clone()));
    save_keys(l);
    k
}

/// Stores an entry and tells the listeners; false if the day is full or the file cannot be
/// written.
fn store(l: &mut AuditLog, e: &AuditEntry) -> bool {
    if !append_day(&mut l.days, e, l.day_bytes) {
        return false;
    }
    for (_, f) in &l.listeners {
        f(e);
    }
    true
}

/// Writes an entry: `peer` is the real peer ID (gets pseudonymised), `ip` an address in any form.
/// Above the limits (per second and per day) entries are dropped and counted; the first entry of
/// a later second that has room states the count (`dropped`). Result "ok" or "dropped".
pub fn audit(
    l: &mut AuditLog,
    kind: &str,
    peer: Option<&[u8]>,
    ip: Option<&str>,
    detail: &str,
    now: i64,
) -> &'static str {
    if now - l.last_prune >= DAY_MS {
        prune_audit(l, now);
    }
    if now - l.window >= 1000 {
        (l.window, l.count) = (now, 0);
        if l.dropped > 0 {
            let e = AuditEntry {
                time: now,
                kind: "dropped".into(),
                peer: None,
                ip: None,
                detail: l.dropped.to_string(),
            };
            if store(l, &e) {
                l.dropped = 0;
            }
        }
    }
    if l.count >= l.rate {
        l.dropped += 1;
        return "dropped";
    }
    l.count += 1;
    let mut ip = ip.and_then(canonical_ip);
    if l.periods.ip_ms == 0 {
        ip = ip.map(|ip| truncate_ip(&ip));
    }
    let e = AuditEntry {
        time: now,
        kind: kind.into(),
        peer: peer.map(|p| audit_pseudonym(&current_key(l, now), p)),
        ip,
        detail: detail.into(),
    };
    if store(l, &e) {
        return "ok";
    }
    l.dropped += 1;
    "dropped"
}

/// Entries in memory with `time >= since` (for admin.log, 11.1).
pub fn audit_entries(l: &AuditLog, since: i64) -> Vec<AuditEntry> {
    let entries = l.days.entries.iter();
    entries.filter(|e| e.time >= since).cloned().collect()
}

/// The days with entries from the day of `since` on, ascending, to read them one after the other
/// with [`read_audit_day`]; empty without a folder ([`audit_entries`] has them all then).
pub fn audit_days(l: &AuditLog, since: i64) -> Vec<String> {
    list_days(&l.days, since)
}

/// The entries of one day with `time >= since`; a file with a broken end up to the first broken
/// entry.
pub fn read_audit_day(l: &AuditLog, day: &str, since: i64) -> Vec<AuditEntry> {
    read_day(&l.days, day, since)
}

/// Whether the log keeps its entries only in memory.
pub(crate) fn audit_in_memory(l: &AuditLog) -> bool {
    l.days.dir.is_none()
}

/// All entries with `time >= since` at once: with a folder from the daily files, otherwise from
/// memory. With a long retention period this is a lot; [`audit_days`] goes day by day.
pub fn read_audit(l: &AuditLog, since: i64) -> Vec<AuditEntry> {
    if audit_in_memory(l) {
        return audit_entries(l, since);
    }
    let days = audit_days(l, since).into_iter();
    days.flat_map(|d| read_audit_day(l, &d, since)).collect()
}

/// What [`watch_audit`] found: `last` holds the entries of the latest day; those of the `days`
/// before it are still to be read with [`read_audit_day`].
pub struct AuditWatch {
    pub days: Vec<String>,
    pub last: Vec<AuditEntry>,
    /// for [`unwatch_audit`]
    pub id: u64,
}

/// The entries with `time >= since` for admin.log (11.1), and afterwards `f` receives every new
/// entry until [`unwatch_audit`]. Reading the latest day and registering happen under the same
/// mutex, without a gap in between.
pub fn watch_audit(l: &mut AuditLog, since: i64, f: AuditListener) -> AuditWatch {
    let mut days = audit_days(l, since);
    let last = match days.pop() {
        Some(day) => read_audit_day(l, &day, since),
        None if audit_in_memory(l) => audit_entries(l, since),
        None => Vec::new(),
    };
    let id = l.next_id;
    l.next_id += 1;
    l.listeners.push((id, f));
    AuditWatch { days, last, id }
}

/// Removes the listener registered by [`watch_audit`] under `id`; unknown IDs are
/// ignored.
pub fn unwatch_audit(l: &mut AuditLog, id: u64) {
    l.listeners.retain(|(i, _)| *i != id);
}

/// Number of registered listeners (for tests).
pub fn audit_listeners(l: &AuditLog) -> usize {
    l.listeners.len()
}

/// Enforces the retention periods daily even when the node writes nothing (14.3): checks
/// hourly whether the last cleanup was 24 h ago. The thread does not keep the log alive;
/// once it is gone, the thread ends.
pub fn start_audit_timer(log: &Arc<Mutex<AuditLog>>) {
    let w = Arc::downgrade(log);
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(std::time::Duration::from_secs(3600));
            let Some(l) = w.upgrade() else { return };
            let Ok(mut l) = l.lock() else { return };
            let now = now_ms();
            if now - l.last_prune >= DAY_MS {
                prune_audit(&mut l, now);
            }
        }
    });
}

/// Enforces the retention periods (14.3): at start and at least daily. Reads only the daily files
/// in which something is due, one after the other, and cuts off a broken end.
pub fn prune_audit(l: &mut AuditLog, now: i64) {
    l.last_prune = now;
    // log-keys: a key is needed until the entries of its period are gone
    let n = l.keys.len();
    let keep: Vec<(i64, Vec<u8>)> = (0..n)
        .filter(|&i| i + 1 == n || now - l.keys[i + 1].0 <= l.periods.keep_ms)
        .map(|i| l.keys[i].clone())
        .collect();
    if keep.len() != n {
        l.keys = keep;
        save_keys(l);
    }
    prune_days(&mut l.days, now, l.periods);
}

/// Now in milliseconds since 1970.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}
