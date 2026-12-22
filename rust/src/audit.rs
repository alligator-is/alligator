//! Audit log (SPEC 9.3, 14.3; PLANUNG 3.6): denied calls (403), invalid tokens,
//! connection errors (5.1) and rejected connections (9.2, 8.10). Peer IDs appear only
//! as pseudonyms (`BLAKE2s-128(key = log-key, peer-id)`), IP addresses are truncated after 7
//! days, entries deleted after 30 days. The log has a rate limit.
//!
//! Entry: CBOR `[time-ms, kind, peer (16 bytes) / null, ip / null, detail]`. Same
//! behaviour as js/src/audit.ts and go/audit.go (vectors/audit.json).

use crate::cbor::{Value, decode_sequence_prefix, decode_value, encode_value};
use blake2::Blake2sMac;
use blake2::digest::consts::U16;
use blake2::digest::{KeyInit, Mac};
use std::io::Write;
use std::net::IpAddr;
use std::path::PathBuf;

/// One day in milliseconds.
pub const DAY_MS: i64 = 86_400_000;
/// Retention period for entries and rotation of the log-key (14.3).
pub const AUDIT_KEEP_MS: i64 = 30 * DAY_MS;
/// After this, IP addresses are truncated (14.3).
pub const AUDIT_IP_MS: i64 = 7 * DAY_MS;
/// Rate limit: entries per second (9.3).
pub const DEFAULT_AUDIT_RATE: usize = 100;
/// Entries in memory (for admin.log).
pub const AUDIT_MEMORY: usize = 10_000;

/// An entry; `peer` is the pseudonym (16 bytes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuditEntry {
    pub time: i64,
    pub kind: String,
    pub peer: Option<Vec<u8>>,
    pub ip: Option<String>,
    pub detail: String,
}

/// The log of a node. The caller puts it in a mutex.
pub struct AuditLog {
    dir: Option<PathBuf>,
    rate: usize,
    /// log-keys with the start of their period; the last one is current
    pub keys: Vec<(i64, Vec<u8>)>,
    entries: Vec<AuditEntry>,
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

/// Pseudonym of a peer ID: BLAKE2s-128 with the log-key as key (14.3).
pub fn audit_pseudonym(key: &[u8], peer_id: &[u8]) -> Vec<u8> {
    let mut m = <Blake2sMac<U16> as KeyInit>::new_from_slice(key).expect("log-key 1–32 bytes");
    m.update(peer_id);
    m.finalize().into_bytes().to_vec()
}

/// 8 groups per RFC 5952.
fn format_ipv6(g: [u16; 8]) -> String {
    let (mut best, mut n) = (usize::MAX, 0);
    let mut i = 0;
    while i < 8 {
        if g[i] != 0 {
            i += 1;
            continue;
        }
        let mut j = i;
        while j < 8 && g[j] == 0 {
            j += 1;
        }
        if j - i > n && j - i >= 2 {
            (best, n) = (i, j - i);
        }
        i = j;
    }
    let hex = |a: &[u16]| {
        a.iter()
            .map(|x| format!("{x:x}"))
            .collect::<Vec<_>>()
            .join(":")
    };
    if best == usize::MAX {
        hex(&g)
    } else {
        format!("{}::{}", hex(&g[..best]), hex(&g[best + n..]))
    }
}

fn parse_ip(s: &str) -> Option<IpAddr> {
    let s = s.split('%').next().unwrap_or("");
    let a: IpAddr = s.parse().ok()?;
    Some(match a {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(a, IpAddr::V4),
        v4 => v4,
    })
}

/// Uniform form for the log: IPv4 with dots, IPv6 per RFC 5952, IPv4 in IPv6 as
/// IPv4, without zone. `None` for an invalid address.
pub fn canonical_ip(address: &str) -> Option<String> {
    Some(match parse_ip(address)? {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => format_ipv6(v6.segments()),
    })
}

/// Truncation per 14.3: IPv4 to /24, IPv6 to /48. Already truncated ones stay the same.
pub fn truncate_ip(ip: &str) -> String {
    if ip.contains('/') {
        return ip.to_string();
    }
    match parse_ip(ip) {
        Some(IpAddr::V4(v4)) => {
            let o = v4.octets();
            format!("{}.{}.{}.0/24", o[0], o[1], o[2])
        }
        Some(IpAddr::V6(v6)) => {
            let g = v6.segments();
            format!("{}/48", format_ipv6([g[0], g[1], g[2], 0, 0, 0, 0, 0]))
        }
        None => ip.to_string(),
    }
}

/// An entry as CBOR `[time-ms, kind, peer / null, ip / null, detail]`, as stored in
/// the log files and returned by admin.log.
pub fn audit_entry_value(e: &AuditEntry) -> Value {
    Value::Array(vec![
        Value::Int(e.time as i128),
        Value::Text(e.kind.clone()),
        e.peer.clone().map_or(Value::Null, Value::Bytes),
        e.ip.clone().map_or(Value::Null, Value::Text),
        Value::Text(e.detail.clone()),
    ])
}

const KINDS: [&str; 6] = [
    "forbidden",
    "token",
    "conn",
    "rejected",
    "invite",
    "dropped",
];

/// Reads an entry in the form of [`audit_entry_value`]; `None` for a wrong shape, a
/// time outside 0 to 2^53−1, an unknown kind or a pseudonym that is not 16 bytes.
pub fn audit_entry_from_value(v: &Value) -> Option<AuditEntry> {
    let Value::Array(a) = v else { return None };
    let [
        Value::Int(t),
        Value::Text(kind),
        peer,
        ip,
        Value::Text(detail),
    ] = a.as_slice()
    else {
        return None;
    };
    if !(0..=(1i128 << 53) - 1).contains(t) || !KINDS.contains(&kind.as_str()) {
        return None;
    }
    let peer = match peer {
        Value::Null => None,
        Value::Bytes(p) if p.len() == 16 => Some(p.clone()),
        _ => return None,
    };
    let ip = match ip {
        Value::Null => None,
        Value::Text(s) => Some(s.clone()),
        _ => return None,
    };
    Some(AuditEntry {
        time: *t as i64,
        kind: kind.clone(),
        peer,
        ip,
        detail: detail.clone(),
    })
}

fn encode_entry(e: &AuditEntry) -> Vec<u8> {
    encode_value(&audit_entry_value(e)).unwrap_or_default()
}

/// Day (UTC) of a point in time as YYYY-MM-DD.
fn day_name(t: i64) -> String {
    let days = t.div_euclid(DAY_MS);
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

/// Start of a day YYYY-MM-DD in milliseconds; `None` if the name does not match.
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
    Some((era * 146_097 + doe - 719_468) * DAY_MS)
}

fn random_key() -> Vec<u8> {
    let mut k = vec![0u8; 32];
    getrandom::fill(&mut k).expect("randomness");
    k
}

/// Options: `dir` stores day files `<dir>/YYYY-MM-DD` (CBOR sequence) and the log-keys in
/// `<dir>/keys`; `rate` 0 = default; `key` only for tests (fixed log-key).
#[derive(Default)]
pub struct AuditOptions {
    pub dir: Option<PathBuf>,
    pub rate: usize,
    pub key: Option<Vec<u8>>,
}

/// Creates the log and enforces the retention periods. `now` in milliseconds since 1970.
pub fn create_audit_log(o: AuditOptions, now: i64) -> std::io::Result<AuditLog> {
    let mut l = AuditLog {
        dir: o.dir,
        rate: if o.rate == 0 {
            DEFAULT_AUDIT_RATE
        } else {
            o.rate
        },
        keys: Vec::new(),
        entries: Vec::new(),
        window: 0,
        count: 0,
        dropped: 0,
        last_prune: 0,
        listeners: Vec::new(),
        next_id: 0,
    };
    if let Some(d) = &l.dir {
        std::fs::create_dir_all(d)?;
        l.keys = load_keys(d);
    }
    if let Some(k) = o.key {
        l.keys = vec![(now, k)];
        save_keys(&l);
    }
    prune_audit(&mut l, now);
    Ok(l)
}

fn save_keys(l: &AuditLog) {
    let Some(d) = &l.dir else { return };
    let list = l
        .keys
        .iter()
        .map(|(s, k)| Value::Array(vec![Value::Int(*s as i128), Value::Bytes(k.clone())]))
        .collect();
    let Ok(b) = encode_value(&Value::Array(list)) else {
        return;
    };
    let (file, tmp) = (d.join("keys"), d.join("keys.tmp"));
    if std::fs::write(&tmp, b).is_ok() {
        let _ = std::fs::rename(&tmp, &file);
    }
}

fn load_keys(d: &std::path::Path) -> Vec<(i64, Vec<u8>)> {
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

fn current_key(l: &mut AuditLog, now: i64) -> Vec<u8> {
    if let Some((start, k)) = l.keys.last()
        && now - start < AUDIT_KEEP_MS
    {
        return k.clone();
    }
    let k = random_key();
    l.keys.push((now, k.clone()));
    save_keys(l);
    k
}

fn store(l: &mut AuditLog, e: AuditEntry) {
    if let Some(d) = &l.dir
        && let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(d.join(day_name(e.time)))
    {
        let _ = f.write_all(&encode_entry(&e));
    }
    for (_, f) in &l.listeners {
        f(&e);
    }
    l.entries.push(e);
    if l.entries.len() > AUDIT_MEMORY {
        let cut = l.entries.len() - AUDIT_MEMORY;
        l.entries.drain(..cut);
    }
}

/// Writes an entry: `peer` is the real peer ID (gets pseudonymised), `ip` an
/// address in any form. Above the rate limit entries are discarded and counted; the first
/// entry of the next second gives the count (`dropped`). Result "ok" or "dropped".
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
            let n = l.dropped.to_string();
            store(
                l,
                AuditEntry {
                    time: now,
                    kind: "dropped".into(),
                    peer: None,
                    ip: None,
                    detail: n,
                },
            );
            l.dropped = 0;
        }
    }
    if l.count >= l.rate {
        l.dropped += 1;
        return "dropped";
    }
    l.count += 1;
    let peer = peer.map(|p| audit_pseudonym(&current_key(l, now), p));
    let ip = ip.and_then(canonical_ip);
    store(
        l,
        AuditEntry {
            time: now,
            kind: kind.into(),
            peer,
            ip,
            detail: detail.into(),
        },
    );
    "ok"
}

/// All entries with `time >= since` for admin.log (11.1): with a directory from the day files
/// (a file with a broken end up to the first broken entry), otherwise from memory.
pub fn read_audit(l: &AuditLog, since: i64) -> Vec<AuditEntry> {
    let Some(dir) = &l.dir else {
        return audit_entries(l, since);
    };
    let first = day_name(since.max(0));
    let mut days: Vec<String> = std::fs::read_dir(dir)
        .map(|r| {
            r.filter_map(|e| e.ok()?.file_name().into_string().ok())
                .filter(|n| day_start(n).is_some() && *n >= first)
                .collect()
        })
        .unwrap_or_default();
    days.sort();
    let mut out = Vec::new();
    for d in days {
        let Ok(raw) = std::fs::read(dir.join(&d)) else {
            continue;
        };
        for v in decode_sequence_prefix(&raw) {
            if let Some(e) = audit_entry_from_value(&v)
                && e.time >= since
            {
                out.push(e);
            }
        }
    }
    out
}

/// Like [`read_audit`], and afterwards `f` receives every new entry until [`unwatch_audit`]
/// with the returned ID. Reading and registering happen under the same mutex, without a gap.
pub fn watch_audit(l: &mut AuditLog, since: i64, f: AuditListener) -> (Vec<AuditEntry>, u64) {
    let entries = read_audit(l, since);
    let id = l.next_id;
    l.next_id += 1;
    l.listeners.push((id, f));
    (entries, id)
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

/// Entries in memory with `time >= since` (for admin.log, 11.1).
pub fn audit_entries(l: &AuditLog, since: i64) -> Vec<AuditEntry> {
    l.entries
        .iter()
        .filter(|e| e.time >= since)
        .cloned()
        .collect()
}

fn fix(e: &AuditEntry, now: i64) -> Option<AuditEntry> {
    if now - e.time > AUDIT_KEEP_MS {
        return None;
    }
    let mut f = e.clone();
    if now - e.time > AUDIT_IP_MS {
        f.ip = f.ip.map(|ip| truncate_ip(&ip));
    }
    Some(f)
}

/// Enforce retention periods (14.3): at startup and at least daily.
/// Enforces the retention periods daily even when the node writes nothing (14.3): checks
/// hourly whether the last cleanup was 24 h ago. The thread does not keep the log alive;
/// once it is gone, the thread ends.
pub fn start_audit_timer(log: &std::sync::Arc<std::sync::Mutex<AuditLog>>) {
    let w = std::sync::Arc::downgrade(log);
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

/// Enforce retention periods (14.3): at startup and at least daily. Reads every day file and
/// cuts off a broken end.
pub fn prune_audit(l: &mut AuditLog, now: i64) {
    l.last_prune = now;
    l.entries = l.entries.iter().filter_map(|e| fix(e, now)).collect();
    // log-keys: a key is needed until the entries of its period are gone
    let n = l.keys.len();
    let keep: Vec<(i64, Vec<u8>)> = (0..n)
        .filter(|&i| i == n - 1 || now - l.keys[i + 1].0 <= AUDIT_KEEP_MS)
        .map(|i| l.keys[i].clone())
        .collect();
    if keep.len() != n {
        l.keys = keep;
        save_keys(l);
    }
    let Some(d) = l.dir.clone() else { return };
    let Ok(rd) = std::fs::read_dir(&d) else {
        return;
    };
    for f in rd.flatten() {
        let name = f.file_name().to_string_lossy().into_owned();
        let Some(day) = day_start(&name) else {
            continue;
        };
        let file = d.join(&name);
        if now - (day + DAY_MS) > AUDIT_KEEP_MS {
            let _ = std::fs::remove_file(&file); // all entries older than the retention period
            continue;
        }
        let Ok(raw) = std::fs::read(&file) else {
            continue;
        };
        // A broken end (write aborted) is cut off, otherwise all later
        // entries of the day behind it would be unreadable. Without a readable entry the file goes.
        let mut out = Vec::new();
        for v in decode_sequence_prefix(&raw) {
            if let Some(g) = audit_entry_from_value(&v).and_then(|e| fix(&e, now)) {
                out.extend(encode_entry(&g));
            }
        }
        if out.is_empty() {
            let _ = std::fs::remove_file(&file);
        } else if out != raw {
            let tmp = d.join(format!("{name}.tmp"));
            if std::fs::write(&tmp, out).is_ok() {
                let _ = std::fs::rename(&tmp, &file);
            }
        }
    }
}

/// Now in milliseconds since 1970.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}
