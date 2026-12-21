//! pkarr (SPEC 2, PLANUNG 4.7), ohne pkarr-Bibliothek: das verschlüsselte Ticket in einem
//! signierten DNS-Paket, per HTTP-Relay (`PUT`/`GET /<z32>`). Gleich wie js/src/pkarr.ts und
//! go/pkarr.go, geprüft mit vectors/pkarr.json.
//!
//! Der HTTP-Client ist klein und eigen (HTTP/1.1, `Connection: close`); bis TLS in Phase 5
//! dazukommt, nur `http://`.

use crate::identity::{Identity, PeerId, base32_decode, base32_encode, peer_id_ed25519};
use crate::mdns::{DNS_TYPE_TXT, DnsMessage, DnsRecord, decode_dns, encode_dns, same_name};
use crate::ticket::{TICKET_PREFIX, Ticket, parse_ticket, ticket_text};
use blake2::Blake2sMac;
use blake2::digest::consts::U32;
use blake2::digest::{KeyInit, Mac};
use chacha20poly1305::ChaCha20Poly1305;
use chacha20poly1305::aead::Aead;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

/// TTL des TXT-Eintrags in Sekunden.
pub const PKARR_TTL: u32 = 3600;
/// Größtes DNS-Paket (pkarr: unter 1000 Byte).
pub const PKARR_MAX_PACKET: usize = 1000;
/// Weiter in der Zukunft gilt ein Paket nicht (5 min, wie beim Record).
pub const PKARR_MAX_FUTURE_US: u64 = 300_000_000;
const MAX_SAFE_INT: u64 = (1 << 53) - 1;
const Z32: &[u8; 32] = b"ybndrfg8ejkmcpqxot1uwisza345h769";

/// z-base32 (Zimmermann) wie bei pkarr.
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

/// Schlüssel aus z-base32: genau 52 Zeichen → 32 Byte; `None` bei fremden Zeichen oder
/// Füllbits ≠ 0.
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

/// Name unter pkarr: z-base32 des Ed25519-Schlüssels aus der Peer-ID.
pub fn pkarr_name(p: &PeerId) -> String {
    z32_encode(peer_id_ed25519(p))
}

/// `k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id)`.
pub fn pkarr_key(k_net: &[u8], p: &PeerId) -> Vec<u8> {
    let mut m = <Blake2sMac<U32> as KeyInit>::new_from_slice(k_net).expect("k_net 32 Byte");
    m.update(b"pkarr");
    m.update(&p.0);
    m.finalize().into_bytes().to_vec()
}

/// BEP44-Form `3:seqi<µs>e1:v<länge>:<paket>`.
pub fn pkarr_signable(timestamp_us: u64, packet: &[u8]) -> Vec<u8> {
    let mut b = format!("3:seqi{timestamp_us}e1:v{}:", packet.len()).into_bytes();
    b.extend_from_slice(packet);
    b
}

fn aead(k_net: &[u8], p: &PeerId) -> ChaCha20Poly1305 {
    <ChaCha20Poly1305 as chacha20poly1305::KeyInit>::new_from_slice(&pkarr_key(k_net, p))
        .expect("32 Byte")
}

/// Nutzlast für den Relay: `signatur ‖ uint64be(µs) ‖ paket` mit dem Ticket aus Peer-ID und
/// `addrs` (ohne `static-ek`; nur öffentliche Adressen wählt der Aufrufer).
pub fn create_pkarr(
    id: &Identity,
    k_net: &[u8],
    addrs: &[Vec<u8>],
    timestamp_us: u64,
    nonce: &[u8],
) -> Result<Vec<u8>, String> {
    let nonce: [u8; 12] = nonce.try_into().map_err(|_| "Nonce: 12 Byte")?;
    let t = ticket_text(&Ticket {
        peer_id: id.peer_id.clone(),
        addrs: addrs.to_vec(),
        static_ek: None,
    })
    .map_err(|e| e.to_string())?;
    let plain = base32_decode(&t[TICKET_PREFIX.len()..]).expect("eigenes Ticket");
    let mut sealed = nonce.to_vec();
    sealed.extend(
        aead(k_net, &id.peer_id)
            .encrypt(&nonce.into(), plain.as_slice())
            .map_err(|_| "verschlüsseln")?,
    );
    let text = base32_encode(&sealed).into_bytes();
    let mut data = Vec::new();
    for chunk in text.chunks(255) {
        data.push(chunk.len() as u8);
        data.extend_from_slice(chunk);
    }
    let packet = encode_dns(&DnsMessage {
        id: 0,
        flags: 0x8400,
        questions: vec![],
        answers: vec![DnsRecord {
            name: format!("_alligator.{}", pkarr_name(&id.peer_id)),
            typ: DNS_TYPE_TXT,
            cls: 1,
            ttl: PKARR_TTL,
            data,
            srv: None,
        }],
        authorities: vec![],
        additionals: vec![],
    })?;
    if packet.len() > PKARR_MAX_PACKET {
        return Err(format!("pkarr-Paket zu groß ({} Byte)", packet.len()));
    }
    let sig = SigningKey::from_bytes(&id.seed).sign(&pkarr_signable(timestamp_us, &packet));
    let mut out = sig.to_bytes().to_vec();
    out.extend_from_slice(&timestamp_us.to_be_bytes());
    out.extend_from_slice(&packet);
    Ok(out)
}

/// Größe und Signatur prüfen (`"size"`, `"signature"`); gibt Zeitstempel und Paket.
pub fn verify_pkarr<'a>(payload: &'a [u8], ed_key: &[u8]) -> Result<(u64, &'a [u8]), &'static str> {
    if payload.len() < 72 + 12 || payload.len() > 72 + PKARR_MAX_PACKET {
        return Err("size");
    }
    let ts = u64::from_be_bytes(payload[64..72].try_into().expect("8 Byte"));
    let packet = &payload[72..];
    let ok = ts <= MAX_SAFE_INT
        && <[u8; 32]>::try_from(ed_key)
            .ok()
            .and_then(|k| VerifyingKey::from_bytes(&k).ok())
            .zip(Signature::from_slice(&payload[..64]).ok())
            .is_some_and(|(k, s)| k.verify(&pkarr_signable(ts, packet), &s).is_ok());
    if ok {
        Ok((ts, packet))
    } else {
        Err("signature")
    }
}

/// Prüft und öffnet eine Nutzlast. Fehler in derselben Reihenfolge wie in js und go:
/// `size`, `signature`, `future`, `dns`, `txt`, `decrypt`, `ticket`. Die Adressen filtert
/// der Aufrufer wie fremde Adressen (SPEC 2). Gibt Adressen und Zeitstempel.
pub fn open_pkarr(
    payload: &[u8],
    peer: &PeerId,
    k_net: &[u8],
    now_us: u64,
) -> Result<(Vec<Vec<u8>>, u64), &'static str> {
    let (ts, packet) = verify_pkarr(payload, peer_id_ed25519(peer))?;
    if ts > now_us.saturating_add(PKARR_MAX_FUTURE_US) {
        return Err("future");
    }
    let m = decode_dns(packet).ok_or("dns")?;
    let name = format!("_alligator.{}", pkarr_name(peer));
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
        .and_then(|s| base32_decode(&s.to_ascii_lowercase()))
        .filter(|s| s.len() >= 12 + 16)
        .ok_or("decrypt")?;
    let nonce: [u8; 12] = sealed[..12].try_into().expect("12 Byte");
    let plain = aead(k_net, peer)
        .decrypt(&nonce.into(), &sealed[12..])
        .map_err(|_| "decrypt")?;
    let t =
        parse_ticket(&format!("{TICKET_PREFIX}{}", base32_encode(&plain))).map_err(|_| "ticket")?;
    if t.peer_id != *peer || t.static_ek.is_some() {
        return Err("ticket");
    }
    Ok((t.addrs, ts))
}

/// Neu veröffentlichen nach ¾ der TTL (45 min), wie beim eigenen Record.
pub const PKARR_REPUBLISH: Duration = Duration::from_secs(PKARR_TTL as u64 * 3 / 4);

/// Zeitlimit für eine Anfrage an den Relay.
pub const PKARR_HTTP_TIMEOUT: Duration = Duration::from_secs(10);

/// Eine HTTP/1.1-Anfrage (nur `http://`); gibt Status und Inhalt.
async fn http(method: &str, url: &str, body: &[u8]) -> Result<(u16, Vec<u8>), String> {
    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| format!("{url}: nur http:// (https erst mit TLS, Phase 5)"))?;
    let (host, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let addr = if host.ends_with(']') || !host.contains(':') {
        format!("{host}:80")
    } else {
        host.to_string()
    };
    let io = async {
        let mut s = TcpStream::connect(&addr).await.map_err(|e| e.to_string())?;
        let head = format!(
            "{method} {path} HTTP/1.1\r\nHost: {host}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        s.write_all(head.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        s.write_all(body).await.map_err(|e| e.to_string())?;
        let mut raw = Vec::new();
        s.take(65_536)
            .read_to_end(&mut raw)
            .await
            .map_err(|e| e.to_string())?;
        parse_response(&raw).ok_or_else(|| "ungültige HTTP-Antwort".to_string())
    };
    tokio::time::timeout(PKARR_HTTP_TIMEOUT, io)
        .await
        .map_err(|_| "Zeitlimit".to_string())?
}

/// HTTP-Antwort lesen: Status, Inhalt nach `Content-Length`, `chunked` oder bis zum Ende.
fn parse_response(raw: &[u8]) -> Option<(u16, Vec<u8>)> {
    let end = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..end]).ok()?;
    let mut lines = head.split("\r\n");
    let status: u16 = lines.next()?.split(' ').nth(1)?.parse().ok()?;
    let (mut len, mut chunked) = (None, false);
    for l in lines {
        let (k, v) = l.split_once(':')?;
        let (k, v) = (k.trim().to_ascii_lowercase(), v.trim());
        if k == "content-length" {
            len = Some(v.parse::<usize>().ok()?);
        } else if k == "transfer-encoding" && v.eq_ignore_ascii_case("chunked") {
            chunked = true;
        }
    }
    let body = &raw[end + 4..];
    if chunked {
        let (mut out, mut i) = (Vec::new(), 0);
        loop {
            let e = i + body[i..].windows(2).position(|w| w == b"\r\n")?;
            let size_text = std::str::from_utf8(&body[i..e]).ok()?;
            let n = usize::from_str_radix(size_text.split(';').next()?.trim(), 16).ok()?;
            if n == 0 {
                return Some((status, out));
            }
            out.extend_from_slice(body.get(e + 2..e + 2 + n)?);
            i = e + 2 + n + 2;
        }
    }
    match len {
        Some(n) => Some((status, body.get(..n)?.to_vec())),
        None => Some((status, body.to_vec())),
    }
}

fn relay_url(relay: &str, peer: &PeerId) -> String {
    format!("{}/{}", relay.trim_end_matches('/'), pkarr_name(peer))
}

/// Nutzlast an einen Relay (`PUT /<z32>`); Fehler bei einer Antwort außer 2xx (409: älter
/// als bekannt).
pub async fn publish_pkarr(relay: &str, peer: &PeerId, payload: &[u8]) -> Result<(), String> {
    let (status, _) = http("PUT", &relay_url(relay, peer), payload).await?;
    if (200..300).contains(&status) {
        Ok(())
    } else {
        Err(format!("pkarr-Relay {relay}: {status}"))
    }
}

/// Nutzlast vom Relay (`GET /<z32>`); `None` bei 404.
pub async fn fetch_pkarr(relay: &str, peer: &PeerId) -> Result<Option<Vec<u8>>, String> {
    match http("GET", &relay_url(relay, peer), &[]).await? {
        (200, b) => Ok(Some(b)),
        (404, _) => Ok(None),
        (s, _) => Err(format!("pkarr-Relay {relay}: {s}")),
    }
}
