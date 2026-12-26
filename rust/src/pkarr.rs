//! The packet of pkarr (SPEC 2, PLANUNG 4.7), without a pkarr library: a node puts its ticket
//! encrypted into a DNS packet. Signed under a key of the day it is an entry (`mainline_entry`),
//! which goes to the own relays (`pkarr_relay`) and, with `"mainline"`, into the Mainline DHT. Same
//! as js/src/pkarr.ts and go/pkarr.go, checked with vectors/pkarr.json.

use crate::identity::{PeerId, base32_decode, base32_encode};
use crate::mdns::{DNS_TYPE_TXT, DnsMessage, DnsRecord, decode_dns, encode_dns, same_name};
use crate::text::lower_text;
use crate::ticket::{TICKET_PREFIX, Ticket, parse_ticket, ticket_text};
use blake2::Blake2sMac;
use blake2::digest::consts::U32;
use blake2::digest::{KeyInit, Mac};
use chacha20poly1305::ChaCha20Poly1305;
use chacha20poly1305::aead::Aead;
use std::time::Duration;

/// TTL of the TXT record in seconds.
pub const PKARR_TTL: u32 = 3600;
/// Largest DNS packet (pkarr: below 1000 bytes).
pub const PKARR_MAX_PACKET: usize = 1000;
/// A packet further in the future is not valid (5 min, as for the record).
pub const PKARR_MAX_FUTURE_US: u64 = 300_000_000;
const Z32: &[u8; 32] = b"ybndrfg8ejkmcpqxot1uwisza345h769";

/// z-base32 (Zimmermann) as in pkarr.
pub fn z32_encode(b: &[u8]) -> String {
    let mut out = String::new();
    let (mut bits, mut value) = (0u32, 0u32);
    for &x in b {
        value = ((value << 8) | x as u32) & 0xffff;
        bits += 8;
        while bits >= 5 {
            out.push(Z32[((value >> (bits - 5)) & 31) as usize] as char);
            bits -= 5;
        }
    }
    if bits > 0 {
        out.push(Z32[((value << (5 - bits)) & 31) as usize] as char);
    }
    out
}

/// Key from z-base32: exactly 52 characters → 32 bytes; `None` on foreign characters or
/// padding bits ≠ 0.
pub fn z32_decode(s: &str) -> Option<Vec<u8>> {
    if s.len() != 52 {
        return None;
    }
    let mut out = Vec::with_capacity(32);
    let (mut bits, mut value) = (0u32, 0u32);
    for c in s.bytes() {
        let v = Z32.iter().position(|&x| x == c)? as u32;
        value = ((value << 5) | v) & 0xffff;
        bits += 5;
        if bits >= 8 {
            out.push((value >> (bits - 8)) as u8);
            bits -= 8;
        }
    }
    (value & ((1 << bits) - 1) == 0).then_some(out)
}

/// `k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id)`.
pub fn pkarr_key(k_net: &[u8], p: &PeerId) -> Vec<u8> {
    let mut m = <Blake2sMac<U32> as KeyInit>::new_from_slice(k_net).expect("k_net 32 bytes");
    m.update(b"pkarr");
    m.update(&p.0);
    m.finalize().into_bytes().to_vec()
}

/// BEP44 form `3:seqi<µs>e1:v<length>:<packet>`.
pub fn pkarr_signable(timestamp_us: u64, packet: &[u8]) -> Vec<u8> {
    let mut b = format!("3:seqi{timestamp_us}e1:v{}:", packet.len()).into_bytes();
    b.extend_from_slice(packet);
    b
}

fn aead(k_net: &[u8], p: &PeerId) -> ChaCha20Poly1305 {
    <ChaCha20Poly1305 as chacha20poly1305::KeyInit>::new_from_slice(&pkarr_key(k_net, p))
        .expect("32 bytes")
}

/// DNS packet with the ticket from peer ID and `addrs` in a TXT record `_alligator.<name>`; `name`
/// is the z-base32 of the key that signs the packet.
pub(crate) fn pkarr_packet(
    name: &str,
    peer: &PeerId,
    k_net: &[u8],
    addrs: &[Vec<u8>],
    nonce: &[u8],
) -> Result<Vec<u8>, String> {
    let nonce: [u8; 12] = nonce.try_into().map_err(|_| "nonce: 12 bytes")?;
    let t = ticket_text(&Ticket {
        peer_id: peer.clone(),
        addrs: addrs.to_vec(),
        static_ek: None,
    })
    .map_err(|e| e.to_string())?;
    let plain = base32_decode(&t[TICKET_PREFIX.len()..]).expect("own ticket");
    let mut sealed = nonce.to_vec();
    sealed.extend(
        aead(k_net, peer)
            .encrypt(&nonce.into(), plain.as_slice())
            .map_err(|_| "encrypt")?,
    );
    let text = base32_encode(&sealed).into_bytes();
    let mut data = Vec::new();
    for chunk in text.chunks(255) {
        data.push(chunk.len() as u8);
        data.extend_from_slice(chunk);
    }
    encode_dns(&DnsMessage {
        id: 0,
        flags: 0x8400,
        questions: vec![],
        answers: vec![DnsRecord {
            name: format!("_alligator.{name}"),
            typ: DNS_TYPE_TXT,
            cls: 1,
            ttl: PKARR_TTL,
            data,
            srv: None,
        }],
        authorities: vec![],
        additionals: vec![],
    })
}

/// Opens the DNS packet of `pkarr_packet`: the checks of `open_pkarr` from `dns` on.
pub(crate) fn open_pkarr_packet(
    packet: &[u8],
    name: &str,
    peer: &PeerId,
    k_net: &[u8],
) -> Result<Vec<Vec<u8>>, &'static str> {
    let m = decode_dns(packet).ok_or("dns")?;
    let name = format!("_alligator.{name}");
    let r = m
        .answers
        .iter()
        .find(|x| x.typ == DNS_TYPE_TXT && x.cls == 1 && same_name(&x.name, &name))
        .ok_or("txt")?;
    let mut text = Vec::new();
    let mut i = 0;
    while i < r.data.len() {
        let n = r.data[i] as usize;
        if i + 1 + n > r.data.len() {
            return Err("txt");
        }
        text.extend_from_slice(&r.data[i + 1..i + 1 + n]);
        i += 1 + n;
    }
    let sealed = std::str::from_utf8(&text)
        .ok()
        .filter(|s| s.is_ascii())
        .and_then(|s| base32_decode(&lower_text(s)))
        .filter(|s| s.len() >= 12 + 16)
        .ok_or("decrypt")?;
    let nonce: [u8; 12] = sealed[..12].try_into().expect("12 bytes");
    let plain = aead(k_net, peer)
        .decrypt(&nonce.into(), &sealed[12..])
        .map_err(|_| "decrypt")?;
    let t =
        parse_ticket(&format!("{TICKET_PREFIX}{}", base32_encode(&plain))).map_err(|_| "ticket")?;
    if t.peer_id != *peer || t.static_ek.is_some() {
        return Err("ticket");
    }
    Ok(t.addrs)
}

/// Republish after ¾ of the TTL (45 min), as for the own record.
pub const PKARR_REPUBLISH: Duration = Duration::from_secs(PKARR_TTL as u64 * 3 / 4);
