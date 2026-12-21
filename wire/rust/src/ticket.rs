//! Ticket (SPEC 2): `"alg1" ‖ base32(CBOR [peer-id, [* multiaddr], ? static-ek])` zum
//! Teilen über Text, Config oder QR-Code. Gleiches Verhalten wie go/ticket.go und
//! js/src/ticket.ts (vectors/ticket.json).

use crate::addrrecord::{MAX_RECORD_ADDRS, MAX_RECORD_LEN, STATIC_EK_OVERHEAD};
use crate::cbor::{Value, decode_value, encode_value};
use crate::identity::{PeerId, base32_decode, base32_encode, parse_peer_id, verify_static_key};
use crate::multiaddr::multiaddr_components;

/// Steht vor jedem Ticket (beim Lesen Groß- und Kleinschreibung egal).
pub const TICKET_PREFIX: &str = "alg1";

/// Inhalt eines Tickets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ticket {
    pub peer_id: PeerId,
    pub addrs: Vec<Vec<u8>>,
    /// Nur Profil pq, optional.
    pub static_ek: Option<Vec<u8>>,
}

/// Ticket ungültig.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TicketError;

impl std::fmt::Display for TicketError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Ticket ungültig")
    }
}

impl std::error::Error for TicketError {}

/// Textform eines Tickets; die Regeln sind dieselben wie beim Lesen.
pub fn ticket_text(t: &Ticket) -> Result<String, TicketError> {
    let mut v = vec![
        Value::Bytes(t.peer_id.0.clone()),
        Value::Array(t.addrs.iter().map(|a| Value::Bytes(a.clone())).collect()),
    ];
    if let Some(ek) = &t.static_ek {
        v.push(Value::Bytes(ek.clone()));
    }
    let raw = encode_value(&Value::Array(v)).map_err(|_| TicketError)?;
    let s = format!("{TICKET_PREFIX}{}", base32_encode(&raw));
    parse_ticket(&s)?;
    Ok(s)
}

/// Liest ein Ticket streng: Präfix, base32 ohne Padding und mit Füllbits null,
/// deterministisches CBOR, gültige Peer-ID, höchstens 16 gültige Multiaddrs, static-ek nur
/// im Profil pq und passend zur Peer-ID, ohne static-ek höchstens 1024 Byte.
pub fn parse_ticket(s: &str) -> Result<Ticket, TicketError> {
    let e = TicketError;
    let l = s.trim().to_ascii_lowercase();
    let raw = base32_decode(l.strip_prefix(TICKET_PREFIX).ok_or(e)?).ok_or(e)?;
    let v = decode_value(&raw).map_err(|_| e)?;
    if encode_value(&v).ok().as_deref() != Some(raw.as_slice()) {
        return Err(e);
    }
    let Value::Array(a) = v else { return Err(e) };
    let (Some(Value::Bytes(pid)), Some(Value::Array(list))) = (a.first(), a.get(1)) else {
        return Err(e);
    };
    if !(2..=3).contains(&a.len()) || list.len() > MAX_RECORD_ADDRS {
        return Err(e);
    }
    let peer_id = parse_peer_id(pid).map_err(|_| e)?;
    let mut addrs = Vec::with_capacity(list.len());
    for x in list {
        let Value::Bytes(b) = x else { return Err(e) };
        multiaddr_components(b).map_err(|_| e)?;
        addrs.push(b.clone());
    }
    let mut size = raw.len();
    let static_ek = match a.get(2) {
        None => None,
        Some(Value::Bytes(ek)) => {
            verify_static_key(&peer_id, ek).map_err(|_| e)?;
            size -= STATIC_EK_OVERHEAD.min(size);
            Some(ek.clone())
        }
        Some(_) => return Err(e),
    };
    if size > MAX_RECORD_LEN {
        return Err(e);
    }
    Ok(Ticket {
        peer_id,
        addrs,
        static_ek,
    })
}
