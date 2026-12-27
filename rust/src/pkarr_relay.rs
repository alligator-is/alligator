//! pkarr relays (SPEC 2, PLANUNG 4.7, GS16): a node hands its entry to its own relays over HTTP and
//! finds that of others there. The entry is built like that in the Mainline DHT (`mainline_entry`):
//! under a key that changes every day and that only who knows `appKey` and peer ID can compute, so
//! nobody else sees that or when a node publishes.
//!
//! To the relay goes `signature ‖ uint64be(µs) ‖ packet` via `PUT /<z32>`, back via `GET /<z32>`,
//! only over `http://`. Same as js/src/pkarr-relay.ts and go/pkarr_relay.go, checked with
//! vectors/pkarr.json.

use std::sync::Arc;
use std::time::Duration;

use tokio::task::JoinHandle;

use crate::dht_blind::{blind_public_key, pkarr_blind_factor};
use crate::identity::{Identity, IdentityError, PeerId, peer_id_ed25519, verify_ed25519};
use crate::mainline_entry::create_blinded_entry;
use crate::pkarr::{
    PKARR_MAX_FUTURE_US, PKARR_MAX_PACKET, PKARR_REPUBLISH, open_pkarr_packet, pkarr_signable,
    z32_encode,
};
use crate::proxy::ProxySetting;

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
/// one after the other until one brings an entry. `proxy` as in node.json (3.1), `None`: from the
/// environment.
pub async fn find_pkarr(
    relay: &str,
    peer: &PeerId,
    k_nets: &[Vec<u8>],
    now_ms: u64,
    proxy: &ProxySetting,
) -> Result<Vec<Vec<u8>>, String> {
    let now_us = now_ms.saturating_mul(1000);
    for k_net in k_nets {
        let one = async |day: u32| {
            let name = pkarr_name(k_net, peer, day).map_err(|e| e.to_string())?;
            let payload = fetch_pkarr(relay, &name, proxy).await?;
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

/// First waiting time after a failure of publishing; it doubles each time.
pub(crate) const PKARR_RETRY: Duration = Duration::from_secs(60);

/// One request to a relay, `PKARR_HTTP_TIMEOUT`: it reads no more than an entry can have, and follows
/// to no other URL. An error names the relay.
async fn http(
    method: &str,
    relay: &str,
    name: &str,
    body: &[u8],
    proxy: &ProxySetting,
) -> Result<(u16, Vec<u8>), String> {
    let (url, max) = (relay_url(relay, name), 72 + PKARR_MAX_PACKET);
    let r = crate::http::http_request(method, &url, body, max, PKARR_HTTP_TIMEOUT, proxy).await;
    r.map_err(|e| format!("pkarr relay {relay}: {e}"))
}

fn relay_url(relay: &str, name: &str) -> String {
    format!("{}/{name}", relay.trim_end_matches('/'))
}

/// Payload to a relay (`PUT /<z32>`); error on any response other than 2xx (409: older
/// than known). `proxy` as in node.json (3.1), `None`: from the environment.
pub async fn publish_pkarr(
    relay: &str,
    name: &str,
    payload: &[u8],
    proxy: &ProxySetting,
) -> Result<(), String> {
    let (status, _) = http("PUT", relay, name, payload, proxy).await?;
    if (200..300).contains(&status) {
        Ok(())
    } else {
        Err(format!("pkarr relay {relay}: {status}"))
    }
}

/// Hands the entries (name and payload) to every relay, all at the same time: one that does not answer
/// keeps nobody waiting. The error names each relay that did not take them.
pub(crate) async fn hand_to_relays(
    relays: &[String],
    entries: &[(String, Vec<u8>)],
    proxy: &ProxySetting,
) -> Result<(), String> {
    let entries = Arc::new(entries.to_vec());
    let tasks: Vec<_> = relays
        .iter()
        .map(|r| {
            let (r, entries, proxy) = (r.clone(), entries.clone(), proxy.clone());
            tokio::spawn(async move {
                for (name, payload) in entries.iter() {
                    publish_pkarr(&r, name, payload, &proxy).await?;
                }
                Ok::<_, String>(())
            })
        })
        .collect();
    let mut failed = Vec::new();
    for t in tasks {
        failed.extend(t.await.map_err(|e| e.to_string()).flatten().err());
    }
    match failed.is_empty() {
        true => Ok(()),
        false => Err(failed.join("; ")),
    }
}

/// Runs `publish` now and then every `PKARR_REPUBLISH`, after a failure sooner: after `retry`, then
/// twice as long each time. Returns the task and what went wrong the first time.
pub(crate) async fn start_pkarr_loop<F>(
    publish: impl Fn() -> F + Send + Sync + 'static,
    retry: Duration,
) -> (JoinHandle<()>, Option<String>)
where
    F: Future<Output = Result<(), String>> + Send,
{
    let first = publish().await.err();
    let mut fails = u32::from(first.is_some());
    let task = tokio::spawn(async move {
        loop {
            let wait = match fails {
                0 => PKARR_REPUBLISH,
                n => (retry * 2u32.pow((n - 1).min(10))).min(PKARR_REPUBLISH),
            };
            tokio::time::sleep(wait).await;
            fails = if publish().await.is_ok() {
                0
            } else {
                fails + 1
            };
        }
    });
    (task, first)
}

/// Payload from the relay (`GET /<z32>`); `None` on 404. `proxy` as in node.json (3.1), `None`: from
/// the environment.
pub async fn fetch_pkarr(
    relay: &str,
    name: &str,
    proxy: &ProxySetting,
) -> Result<Option<Vec<u8>>, String> {
    match http("GET", relay, name, &[], proxy).await? {
        (200, b) if b.len() > 72 + PKARR_MAX_PACKET => {
            Err(format!("pkarr relay {relay}: too long"))
        }
        (200, b) => Ok(Some(b)),
        (404, _) => Ok(None),
        (s, _) => Err(format!("pkarr relay {relay}: {s}")),
    }
}

// The rest is in rust/tests/pkarr.rs.
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// Reads one request to its end: closed with something unread, a connection counts as broken off.
    async fn read_request(s: &mut tokio::net::TcpStream) {
        let (mut got, mut part) = (Vec::new(), [0; 4096]);
        while let Ok(n @ 1..) = s.read(&mut part).await {
            got.extend_from_slice(&part[..n]);
            let text = String::from_utf8_lossy(&got).to_ascii_lowercase();
            let Some((head, _)) = text.split_once("\r\n\r\n") else {
                continue;
            };
            let len = (head.lines())
                .find_map(|l| l.strip_prefix("content-length:"))
                .map_or(0, |v| v.trim().parse().unwrap());
            if got.len() >= head.len() + 4 + len {
                return;
            }
        }
    }

    /// A server that answers each request with these bytes and counts them.
    async fn server(answer: impl Fn() -> Vec<u8> + Send + 'static) -> (String, Arc<AtomicUsize>) {
        let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", ln.local_addr().unwrap());
        let n = Arc::new(AtomicUsize::new(0));
        let count = n.clone();
        tokio::spawn(async move {
            loop {
                let (mut s, _) = ln.accept().await.unwrap();
                count.fetch_add(1, SeqCst);
                read_request(&mut s).await;
                let _ = s.write_all(&answer()).await;
            }
        });
        (url, n)
    }

    fn status(code: u16) -> Vec<u8> {
        format!("HTTP/1.1 {code} x\r\nContent-Length: 0\r\n\r\n").into_bytes()
    }

    /// A relay gets no more memory than an entry needs, and sends nobody elsewhere.
    #[tokio::test]
    async fn limits_of_a_relay() {
        let head = b"HTTP/1.1 200 x\r\n\r\n".to_vec();
        let (url, _) = server(move || [head.clone(), vec![0; 1 << 20]].concat()).await;
        let r = fetch_pkarr(&url, "x", &None).await;
        assert_eq!(r, Err(format!("pkarr relay {url}: too long")));
        let (other, elsewhere) = server(|| status(200)).await;
        let moved = format!("HTTP/1.1 302 x\r\nLocation: {other}/\r\nContent-Length: 0\r\n\r\n");
        let (url, _) = server(move || moved.clone().into_bytes()).await;
        let moved = format!("pkarr relay {url}: 302");
        assert_eq!(fetch_pkarr(&url, "x", &None).await, Err(moved.clone()));
        assert_eq!(publish_pkarr(&url, "x", b"x", &None).await, Err(moved));
        assert_eq!(elsewhere.load(SeqCst), 0);
    }

    /// One relay that fails keeps the entry from no other, and the node tries again soon.
    #[tokio::test]
    async fn the_other_relays() {
        let up = Arc::new(AtomicBool::new(false));
        let ok = up.clone();
        let (good, got) = server(|| status(204)).await;
        let (bad, _) = server(move || status(if ok.load(SeqCst) { 204 } else { 500 })).await;
        let gone = "http://127.0.0.1:1".to_string();
        let entries = [("a".into(), vec![0; 100]), ("b".into(), vec![0; 100])];
        let e = hand_to_relays(&[bad.clone(), gone.clone(), good.clone()], &entries, &None).await;
        let e = e.unwrap_err();
        let (first, second) = e.split_once("; ").unwrap();
        assert_eq!(first, format!("pkarr relay {bad}: 500"));
        assert!(second.starts_with(&format!("pkarr relay {gone}: ")), "{e}");
        assert_eq!(got.load(SeqCst), 2);
        let publish = move || {
            let (relays, entries) = ([bad.clone(), good.clone()], entries.clone());
            async move { hand_to_relays(&relays, &entries, &None).await }
        };
        let (task, first) = start_pkarr_loop(publish, Duration::from_millis(20)).await;
        assert!(first.is_some());
        up.store(true, SeqCst);
        let n = got.load(SeqCst);
        // as long as a slow computer needs; only then the time in which nothing more may come
        for _ in 0..1000 {
            if got.load(SeqCst) >= n + 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(got.load(SeqCst), n + 2, "once more, then the usual time");
        task.abort();
    }
}
