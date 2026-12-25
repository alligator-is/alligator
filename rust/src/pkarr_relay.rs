//! pkarr relays (SPEC 2, PLANUNG 4.7, GS16): a node hands its entry to its own relays over HTTP and
//! finds that of others there. The entry is built like that in the Mainline DHT (`mainline_entry`):
//! under a key that changes every day and that only who knows `appKey` and peer ID can compute, so
//! nobody else sees that or when a node publishes.
//!
//! To the relay goes `signature ‖ uint64be(µs) ‖ packet` via `PUT /<z32>`, back via `GET /<z32>`,
//! only over `http://`. Same as js/src/pkarr-relay.ts and go/pkarr_relay.go, checked with
//! vectors/pkarr.json.

use std::time::Duration;

use crate::dht_blind::{blind_public_key, pkarr_blind_factor};
use crate::identity::{Identity, IdentityError, PeerId, peer_id_ed25519, verify_ed25519};
use crate::mainline_entry::create_blinded_entry;
use crate::pkarr::{
    PKARR_MAX_FUTURE_US, PKARR_MAX_PACKET, open_pkarr_packet, pkarr_signable, z32_encode,
};

const DAY_MS: u64 = 86_400_000;
/// In the first hour of a day an entry may still be under the key of the day before (as in 2.5).
const OVERLAP_MS: u64 = 3_600_000;
const MAX_SAFE_INT: u64 = (1 << 53) - 1;
/// Timeout for a request to the relay.
pub const PKARR_HTTP_TIMEOUT: Duration = Duration::from_secs(10);

/// The key of a peer at the relays on this day, for whoever knows the network key.
pub fn pkarr_day_key(k_net: &[u8], peer: &PeerId, day: u32) -> Result<[u8; 32], IdentityError> {
    blind_public_key(peer_id_ed25519(peer), &pkarr_blind_factor(k_net, peer, day))
}

/// Name of a peer at the relays on this day: z-base32 of `pkarr_day_key`.
pub fn pkarr_name(k_net: &[u8], peer: &PeerId, day: u32) -> Result<String, IdentityError> {
    Ok(z32_encode(&pkarr_day_key(k_net, peer, day)?))
}

fn day_of(ms: u64) -> u32 {
    u32::try_from(ms / DAY_MS).unwrap_or(u32::MAX)
}

/// The days under which a peer may be found now: today, in the first hour also yesterday.
pub fn pkarr_days(now_ms: u64) -> Vec<u32> {
    let day = day_of(now_ms);
    match day.checked_sub(1) {
        Some(before) if now_ms % DAY_MS < OVERLAP_MS => vec![day, before],
        _ => vec![day],
    }
}

/// What a node hands to its relays: the name of the day of `timestamp_us` and the payload with the
/// ticket from peer ID and `addrs` (the caller picks only public addresses, SPEC 2). Fails if they
/// do not fit (`mainline_fits`).
pub fn create_pkarr(
    id: &Identity,
    k_net: &[u8],
    addrs: &[Vec<u8>],
    timestamp_us: u64,
    nonce: &[u8],
) -> Result<(String, Vec<u8>), String> {
    let h = pkarr_blind_factor(k_net, &id.peer_id, day_of(timestamp_us / 1000));
    let e = create_blinded_entry(id, k_net, &h, addrs, timestamp_us, nonce)?;
    let payload = [&e.sig[..], &e.seq.to_be_bytes(), &e.v].concat();
    Ok((z32_encode(&e.k), payload))
}

/// Checks size and signature (`"size"`, `"signature"`; the relay does this too); returns timestamp
/// and packet.
pub fn verify_pkarr<'a>(payload: &'a [u8], ed_key: &[u8]) -> Result<(u64, &'a [u8]), &'static str> {
    if payload.len() < 72 + 12 || payload.len() > 72 + PKARR_MAX_PACKET {
        return Err("size");
    }
    let ts = u64::from_be_bytes(payload[64..72].try_into().expect("8 bytes"));
    let packet = &payload[72..];
    let signed = pkarr_signable(ts, packet);
    if ts > MAX_SAFE_INT || !verify_ed25519(&payload[..64], &signed, ed_key) {
        return Err("signature");
    }
    Ok((ts, packet))
}

/// Checks and opens what a relay returned for the name of `peer` on this day. Errors in the same
/// order as in js and go: `size`, `signature`, `future`, `dns`, `txt`, `decrypt`, `ticket`. The
/// caller filters the addresses like foreign ones (SPEC 2). Returns addresses and timestamp.
pub fn open_pkarr(
    payload: &[u8],
    peer: &PeerId,
    k_net: &[u8],
    now_us: u64,
    day: u32,
) -> Result<(Vec<Vec<u8>>, u64), &'static str> {
    let k = pkarr_day_key(k_net, peer, day).map_err(|_| "signature")?;
    let (ts, packet) = verify_pkarr(payload, &k)?;
    if ts > now_us.saturating_add(PKARR_MAX_FUTURE_US) {
        return Err("future");
    }
    open_pkarr_packet(packet, &z32_encode(&k), peer, k_net).map(|addrs| (addrs, ts))
}

/// Addresses of a peer from a relay; of several days the latest entry counts. `k_nets` are tried
/// one after the other until one brings an entry.
pub async fn find_pkarr(
    relay: &str,
    peer: &PeerId,
    k_nets: &[Vec<u8>],
    now_ms: u64,
) -> Result<Vec<Vec<u8>>, String> {
    let now_us = now_ms.saturating_mul(1000);
    for k_net in k_nets {
        let one = async |day: u32| {
            let name = pkarr_name(k_net, peer, day).map_err(|e| e.to_string())?;
            let payload = fetch_pkarr(relay, &name).await?;
            let open = |p: Vec<u8>| open_pkarr(&p, peer, k_net, now_us, day).ok();
            Ok::<_, String>(payload.and_then(open))
        };
        let days = pkarr_days(now_ms);
        let before = async {
            match days.get(1) {
                Some(day) => one(*day).await,
                None => Ok(None),
            }
        };
        let (today, before) = tokio::try_join!(one(days[0]), before)?;
        // the first of two with the same time
        let latest = match (today, before) {
            (Some(a), Some(b)) => Some(if b.1 > a.1 { b } else { a }),
            (a, b) => a.or(b),
        };
        if let Some((addrs, _)) = latest {
            return Ok(addrs);
        }
    }
    Ok(vec![])
}

/// One request to a relay: at most 64 KB answer, `PKARR_HTTP_TIMEOUT`.
async fn http(method: &str, url: &str, body: &[u8]) -> Result<(u16, Vec<u8>), String> {
    crate::http::http_request(method, url, body, 65_536, PKARR_HTTP_TIMEOUT).await
}

fn relay_url(relay: &str, name: &str) -> String {
    format!("{}/{name}", relay.trim_end_matches('/'))
}

/// Payload to a relay (`PUT /<z32>`); error on any response other than 2xx (409: older
/// than known).
pub async fn publish_pkarr(relay: &str, name: &str, payload: &[u8]) -> Result<(), String> {
    let (status, _) = http("PUT", &relay_url(relay, name), payload).await?;
    if (200..300).contains(&status) {
        Ok(())
    } else {
        Err(format!("pkarr relay {relay}: {status}"))
    }
}

/// Payload from the relay (`GET /<z32>`); `None` on 404.
pub async fn fetch_pkarr(relay: &str, name: &str) -> Result<Option<Vec<u8>>, String> {
    match http("GET", &relay_url(relay, name), &[]).await? {
        (200, b) => Ok(Some(b)),
        (404, _) => Ok(None),
        (s, _) => Err(format!("pkarr relay {relay}: {s}")),
    }
}
