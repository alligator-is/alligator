//! The entry of a node in the Mainline DHT (SPEC 2.5, PLANUNG DH22): the packet of pkarr with the
//! encrypted ticket, signed as BEP 44 wants it, under a key that changes every day and that only
//! who knows `appKey` and peer ID can compute. The target is `SHA-1(m-key)`.
//!
//! The packet is filled up to one of two sizes: otherwise its length would tell strangers which
//! entries of two days belong together. Same as `js/src/mainline-entry.ts` and
//! `go/mainline_entry.go`, checked with vectors/mainline.json.

use sha1::{Digest, Sha1};

use crate::dht_blind::{blind_public_key, create_blinded_key, mainline_blind_factor, sign_blinded};
use crate::identity::{Identity, IdentityError, PeerId, peer_id_ed25519, verify_ed25519};
use crate::mainline_message::{MainlineEntry, MainlineId};
use crate::mdns::DNS_TYPE_TXT;
use crate::pkarr::{
    PKARR_MAX_FUTURE_US, open_pkarr_packet, pkarr_packet, pkarr_signable, z32_encode,
};

/// Sizes of the packet in an own entry; the smallest one that fits. BEP 44 wants less than 1000
/// bytes with the length in front.
pub const MAINLINE_SIZES: [usize; 2] = [512, 995];
/// Name (root), type, class, TTL and length of the record that fills the packet up.
const FILL_HEAD: usize = 11;

/// The key of a peer in Mainline on this day (`m-key`), for whoever knows the network key.
pub fn mainline_key(k_net: &[u8], peer: &PeerId, day: u32) -> Result<[u8; 32], IdentityError> {
    blind_public_key(
        peer_id_ed25519(peer),
        &mainline_blind_factor(k_net, peer, day),
    )
}

/// Where an entry is stored: `SHA-1(m-key)`.
pub fn mainline_target(m_key: &[u8; 32]) -> MainlineId {
    Sha1::digest(m_key).into()
}

/// Fills a DNS packet up to the next of `MAINLINE_SIZES` with a TXT record of zeros without a
/// name, which every reader passes over.
pub(crate) fn fill_mainline_packet(packet: &[u8]) -> Result<Vec<u8>, String> {
    let at = packet.len();
    let size = (MAINLINE_SIZES.iter()).find(|n| at + FILL_HEAD < **n);
    let size = *size.ok_or_else(|| format!("entry for the Mainline DHT too large ({at} bytes)"))?;
    let mut out = packet.to_vec();
    out.resize(size, 0);
    out[10..12].copy_from_slice(&1u16.to_be_bytes()); // one additional record
    out[at + 1..at + 3].copy_from_slice(&DNS_TYPE_TXT.to_be_bytes());
    out[at + 3..at + 5].copy_from_slice(&1u16.to_be_bytes());
    let data = at + FILL_HEAD;
    out[at + 9..data].copy_from_slice(&((size - data) as u16).to_be_bytes());
    for i in (data..size).step_by(256) {
        out[i] = (size - i - 1).min(255) as u8;
    }
    Ok(out)
}

/// Do these addresses fit into an entry? Its size depends on nothing but them, so that nobody has
/// to search first.
pub fn mainline_fits(peer: &PeerId, k_net: &[u8], addrs: &[Vec<u8>]) -> bool {
    let packet = pkarr_packet(&z32_encode(&[0; 32]), peer, k_net, addrs, &[0; 12]);
    packet.and_then(|p| fill_mainline_packet(&p)).is_ok()
}

/// The own entry for a day. `seq` is the time in µs as with pkarr, `nonce` 12 random bytes; the
/// caller picks only public addresses. Fails if they do not fit (`mainline_fits`).
pub fn create_mainline_entry(
    id: &Identity,
    k_net: &[u8],
    addrs: &[Vec<u8>],
    seq: u64,
    day: u32,
    nonce: &[u8],
) -> Result<MainlineEntry, String> {
    let h = mainline_blind_factor(k_net, &id.peer_id, day);
    create_blinded_entry(id, k_net, &h, addrs, seq, nonce)
}

/// The own entry under the key with the blinding factor `h`; also for the pkarr relays
/// (`pkarr_relay`).
pub(crate) fn create_blinded_entry(
    id: &Identity,
    k_net: &[u8],
    h: &[u8; 32],
    addrs: &[Vec<u8>],
    seq: u64,
    nonce: &[u8],
) -> Result<MainlineEntry, String> {
    let key = create_blinded_key(&id.seed, h);
    let name = z32_encode(&key.public_key);
    let v = fill_mainline_packet(&pkarr_packet(&name, &id.peer_id, k_net, addrs, nonce)?)?;
    let sig = sign_blinded(&key, &pkarr_signable(seq, &v)).map_err(|e| e.to_string())?;
    Ok(MainlineEntry {
        k: key.public_key,
        seq,
        sig,
        v,
    })
}

/// Checks and opens an entry that somebody returned for the key `m_key` of `peer`
/// (`mainline_key`). Errors (same order in all languages): `key`, `signature`, `future` (more
/// than 5 min ahead), then as with pkarr `dns`, `txt`, `decrypt`, `ticket`; the ticket in it must
/// name `peer`. The caller filters the addresses like foreign ones (SPEC 2).
pub fn open_mainline_entry(
    e: &MainlineEntry,
    m_key: &[u8; 32],
    peer: &PeerId,
    k_net: &[u8],
    now_ms: u64,
) -> Result<Vec<Vec<u8>>, &'static str> {
    if e.k != *m_key {
        return Err("key");
    }
    if !verify_ed25519(&e.sig, &pkarr_signable(e.seq, &e.v), &e.k) {
        return Err("signature");
    }
    if e.seq > (now_ms.saturating_mul(1000)).saturating_add(PKARR_MAX_FUTURE_US) {
        return Err("future");
    }
    open_pkarr_packet(&e.v, &z32_encode(&e.k), peer, k_net)
}

// The rest is in rust/tests/mainline.rs.
#[cfg(test)]
mod tests {
    use super::*;
    use crate::mdns::{DnsMessage, DnsRecord, encode_dns};

    #[test]
    fn the_packet_has_one_of_two_sizes() {
        let [small, large] = MAINLINE_SIZES;
        let header = |n: usize| {
            let mut p = vec![0u8; n];
            p[2] = 0x84;
            p
        };
        for (length, size) in [
            (12, small),
            (small - 12, small),
            (small - 11, large),
            (large - 12, large),
        ] {
            let filled = fill_mainline_packet(&header(length)).unwrap();
            assert_eq!(filled.len(), size, "{length}");
        }
        assert!(fill_mainline_packet(&header(large - 11)).is_err());
        let v = std::fs::read("../spec/vectors/mainline.json").unwrap();
        let v: serde_json::Value = serde_json::from_slice(&v).unwrap();
        for x in v["paddings"].as_array().unwrap() {
            let text = vec![b'a'; x[0].as_u64().unwrap() as usize];
            let mut data = Vec::new();
            for chunk in text.chunks(255) {
                data.push(chunk.len() as u8);
                data.extend_from_slice(chunk);
            }
            if text.is_empty() {
                data.push(0);
            }
            let packet = encode_dns(&DnsMessage {
                flags: 0x8400,
                answers: vec![DnsRecord {
                    name: format!("_alligator.{}", z32_encode(&[0; 32])),
                    typ: DNS_TYPE_TXT,
                    cls: 1,
                    ttl: 300,
                    data,
                    srv: None,
                }],
                ..Default::default()
            });
            let filled = fill_mainline_packet(&packet.unwrap()).ok();
            assert_eq!(filled.map(|p| p.len() as u64), x[1].as_u64(), "{}", x[0]);
        }
    }
}
