//! Ticket (SPEC 2): `"alg1" ‖ base32(CBOR [peer-id, [* multiaddr], ? static-ek])` for
//! sharing via text, config or QR code. Same behaviour as go/ticket.go and
//! js/src/ticket.ts (vectors/ticket.json).

use crate::addrrecord::{MAX_RECORD_ADDRS, MAX_RECORD_LEN, STATIC_EK_OVERHEAD};
use crate::cbor::{Value, decode_value, encode_value};
use crate::identity::{PeerId, base32_decode, base32_encode, parse_peer_id, verify_static_key};
use crate::multiaddr::check_peer_addr;
use crate::text::{lower_text, trim_text};

/// Precedes every ticket (case-insensitive when reading).
pub const TICKET_PREFIX: &str = "alg1";

/// Contents of a ticket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ticket {
    pub peer_id: PeerId,
    pub addrs: Vec<Vec<u8>>,
    /// Profile pq only, optional.
    pub static_ek: Option<Vec<u8>>,
}

/// Invalid ticket.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TicketError;

impl std::fmt::Display for TicketError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "invalid ticket")
    }
}

impl std::error::Error for TicketError {}

/// Text form of a ticket; the rules are the same as for reading.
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

/// Reads a ticket strictly: prefix, base32 without padding and with zero fill bits,
/// deterministic CBOR, valid peer ID, at most 16 valid multiaddrs, static-ek only
/// in profile pq and matching the peer ID, at most 1024 bytes without static-ek.
pub fn parse_ticket(s: &str) -> Result<Ticket, TicketError> {
    let e = TicketError;
    let l = lower_text(trim_text(s));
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
        check_peer_addr(b).map_err(|_| e)?;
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
