//! `mainline.cache` in the node folder (SPEC 2.5, 11.4, PLANUNG DH23): the nodes of the Mainline
//! DHT that answered last, as start contacts after a restart. Rules and form are those of
//! `dht.cache` (`dht_cache`), with the ID of the node in `peer_id` and only IPv4. Same as
//! `js/src/mainline-cache.ts` and `go/mainline_cache.go`, checked with vectors/mainline.json.

use std::net::Ipv4Addr;
use std::path::Path;

use crate::cbor::{Value, decode_value};
use crate::dht_cache::{DhtCached, dht_cache_merge};
use crate::identity::PeerId;

/// Reads `[* [id, ip, port, seen]]` (written by `encode_dht_cache`); `None` for anything else.
pub fn decode_mainline_cache(b: &[u8]) -> Option<Vec<DhtCached>> {
    let Value::Array(list) = decode_value(b).ok()? else {
        return None;
    };
    let row = |v: Value| {
        let Value::Array(v) = v else { return None };
        let [
            Value::Bytes(id),
            Value::Bytes(ip),
            Value::Int(port),
            Value::Int(seen),
        ] = v.as_slice()
        else {
            return None;
        };
        Some(DhtCached {
            peer_id: PeerId((id.len() == 20).then(|| id.clone())?),
            ip: Ipv4Addr::from(<[u8; 4]>::try_from(ip.as_slice()).ok()?).into(),
            port: u16::try_from(*port).ok().filter(|p| *p != 0)?,
            seen: u64::try_from(*seen).ok()?,
        })
    };
    list.into_iter().map(row).collect()
}

/// Reads the file; missing or broken = no contacts.
pub fn load_mainline_cache(file: &Path, now_ms: u64) -> Vec<DhtCached> {
    let list = std::fs::read(file)
        .ok()
        .and_then(|b| decode_mainline_cache(&b));
    dht_cache_merge(&[], &list.unwrap_or_default(), now_ms)
}
