//! `dht.cache` in the node folder (SPEC 2.4, 11.4, PLANUNG DH17): the contacts of the DHT that
//! answered last, so that a node finds the network again after a restart. Same as
//! `js/src/dht-cache.ts` and `go/dht_cache.go`, the form checked with vectors/dht-search.json.

use std::cmp::Reverse;
use std::collections::HashMap;
use std::net::IpAddr;
use std::path::Path;

use crate::cbor::{CborError, Value, decode_value, encode_value};
use crate::identity::{PeerId, parse_peer_id};

/// Contacts in the file at most.
pub const DHT_CACHE_MAX: usize = 64;
/// Contacts from the table have answered within this time.
pub const DHT_CACHE_FRESH_MS: u64 = 24 * 3_600_000;
/// A contact stays in the file at most this long after its last answer.
pub const DHT_CACHE_KEEP_MS: u64 = 7 * 24 * 3_600_000;

/// A contact with the time of its last answer (Unix time in ms).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DhtCached {
    pub peer_id: PeerId,
    pub ip: IpAddr,
    pub port: u16,
    pub seen: u64,
}

/// What the file holds next: the contacts of the table that answered in the last 24 h, then those
/// it had before, each peer once, none older than 7 days, the latest first.
pub fn dht_cache_merge(table: &[DhtCached], before: &[DhtCached], now_ms: u64) -> Vec<DhtCached> {
    let mut best: HashMap<&[u8], DhtCached> = HashMap::new();
    let table = table.iter().map(|c| (c, DHT_CACHE_FRESH_MS));
    let before = before.iter().map(|c| (c, DHT_CACHE_KEEP_MS));
    for (c, keep) in table.chain(before) {
        // a time ahead of the clock counts as now, so that nothing stays longer
        let seen = c.seen.min(now_ms);
        let known = best.get(c.peer_id.0.as_slice()).map(|b| b.seen);
        if now_ms - seen <= keep && known.is_none_or(|k| seen > k) {
            best.insert(&c.peer_id.0, DhtCached { seen, ..c.clone() });
        }
    }
    let mut out: Vec<DhtCached> = best.into_values().collect();
    out.sort_by(|a, b| (Reverse(a.seen), &a.peer_id.0).cmp(&(Reverse(b.seen), &b.peer_id.0)));
    out.truncate(DHT_CACHE_MAX);
    out
}

/// `[* [peer-id, ip, port, seen]]` as CBOR.
pub fn encode_dht_cache(list: &[DhtCached]) -> Result<Vec<u8>, CborError> {
    let ip = |ip: IpAddr| match ip {
        IpAddr::V4(a) => a.octets().to_vec(),
        IpAddr::V6(a) => a.octets().to_vec(),
    };
    let row = |c: &DhtCached| {
        Value::Array(vec![
            Value::Bytes(c.peer_id.0.clone()),
            Value::Bytes(ip(c.ip)),
            Value::Int(c.port.into()),
            Value::Int(c.seen.into()),
        ])
    };
    encode_value(&Value::Array(list.iter().map(row).collect()))
}

/// Reads the form of `encode_dht_cache`; `None` for anything else.
pub fn decode_dht_cache(b: &[u8]) -> Option<Vec<DhtCached>> {
    let Value::Array(list) = decode_value(b).ok()? else {
        return None;
    };
    let row = |v: Value| {
        let Value::Array(v) = v else { return None };
        let [
            Value::Bytes(peer),
            Value::Bytes(ip),
            Value::Int(port),
            Value::Int(seen),
        ] = v.as_slice()
        else {
            return None;
        };
        let ip = match ip.len() {
            4 => IpAddr::from(<[u8; 4]>::try_from(ip.as_slice()).ok()?),
            16 => IpAddr::from(<[u8; 16]>::try_from(ip.as_slice()).ok()?),
            _ => return None,
        };
        Some(DhtCached {
            peer_id: parse_peer_id(peer).ok()?,
            ip,
            port: u16::try_from(*port).ok().filter(|p| *p != 0)?,
            seen: u64::try_from(*seen).ok()?,
        })
    };
    list.into_iter().map(row).collect()
}

/// Reads the file; missing or broken = no contacts.
pub fn load_dht_cache(file: &Path, now_ms: u64) -> Vec<DhtCached> {
    let list = std::fs::read(file).ok().and_then(|b| decode_dht_cache(&b));
    dht_cache_merge(&[], &list.unwrap_or_default(), now_ms)
}

/// Writes the file atomically; without contacts there is none.
pub fn save_dht_cache(file: &Path, list: &[DhtCached]) -> std::io::Result<()> {
    if list.is_empty() {
        return match std::fs::remove_file(file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        };
    }
    let data = encode_dht_cache(list).map_err(|e| std::io::Error::other(e.to_string()))?;
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(".tmp");
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    std::io::Write::write_all(&mut o.open(&tmp)?, &data)?;
    std::fs::rename(&tmp, file)
}
