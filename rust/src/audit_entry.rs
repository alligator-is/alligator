//! An entry of the audit log (SPEC 9.3, 13.3) and how it is written: the pseudonym of the peer,
//! the forms of IP addresses and the CBOR value. `audit.rs` keeps the log. Same in
//! js/src/audit-entry.ts and go/audit_entry.go (vectors/audit.json).

use crate::cbor::Value;
use blake2::Blake2sMac;
use blake2::digest::consts::U16;
use blake2::digest::{KeyInit, Mac};
use std::net::IpAddr;

/// An entry of the audit log: time (Unix time in ms), kind (forbidden, token, conn, rejected,
/// invite or dropped), pseudonym of the peer (16 bytes), canonical IP address (truncated after
/// its period) and a detail text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuditEntry {
    pub time: i64,
    pub kind: String,
    pub peer: Option<Vec<u8>>,
    pub ip: Option<String>,
    pub detail: String,
}

/// Pseudonym of a peer ID: BLAKE2s-128 with the log-key as key (13.3).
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

/// Truncation per 13.3: IPv4 to /24, IPv6 to /48. Already truncated ones stay the same.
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

const KINDS: [&str; 9] = [
    "forbidden",
    "busy",
    "token",
    "conn",
    "rejected",
    "invite",
    "dropped",
    "open",
    "call",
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
