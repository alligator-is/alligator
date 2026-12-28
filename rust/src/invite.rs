//! Invite (PLANUNG 68, EL5–EL8): `"ali1" ‖ base32(CBOR [[peer-id, [* multiaddr]],
//! code, expires, flags, ? net])` for QR codes and links. A ticket without static-ek plus a
//! one-time code, an expiry and flags. Same behaviour as go/invite.go and js/src/invite.ts
//! (vectors/invite.json).

use crate::addrrecord::{MAX_RECORD_ADDRS, MAX_RECORD_LEN};
use crate::cbor::{Value, decode_value, encode_value};
use crate::identity::{PeerId, base32_decode, base32_encode, parse_peer_id};
use crate::multiaddr::check_peer_addr;
use crate::text::{lower_text, trim_text};
use blake2::Blake2sMac;
use blake2::digest::consts::U32;
use blake2::digest::{KeyInit, Mac};

/// Precedes every invite (case-insensitive when reading); it tells every reader that a
/// secret is inside.
pub const INVITE_PREFIX: &str = "ali1";
/// Link form of the command and the app (EL8).
pub const INVITE_LINK_PREFIX: &str = "alligator://invite/";
/// Longest invite tools and libraries may create: a QR code of version 12 (EL7, PLANUNG RF19).
pub const MAX_INVITE_CHARS: usize = 400;
/// Without the appKey (`net`) only the first address may make an invite longer than this: a QR
/// code of version 10 (EL7).
pub const INVITE_CHARS: usize = 300;
/// Length of the one-time code in bytes (EL5).
pub const INVITE_CODE_LEN: usize = 16;
/// Flag bits (EL6); unknown bits are kept but ignored.
pub const INVITE_CONFIRM: u64 = 1;
/// Bit `mutual`: the redeeming node may send a counter-token for the inviting node
/// (`back`).
pub const INVITE_MUTUAL: u64 = 2;
/// Bit `device`: the redeeming node becomes one of the inviting node's own devices;
/// implies `mutual`.
pub const INVITE_DEVICE: u64 = 4;
/// Bit `guest`, only with `device`: the inviting node is a guest in the network itself and does
/// not renew its key (2.6).
pub const INVITE_GUEST: u64 = 8;
/// Bound of expires and flags (exact as a number in JS).
const MAX_INVITE_INT: u64 = (1 << 53) - 1;
const MAX_INVITE_NET: usize = 256;

/// Contents of an invite.
#[derive(Clone, PartialEq, Eq)]
pub struct Invite {
    pub peer_id: PeerId,
    pub addrs: Vec<Vec<u8>>,
    /// `INVITE_CODE_LEN` bytes.
    pub code: Vec<u8>,
    /// Unix time in seconds.
    pub expires: u64,
    pub flags: u64,
    /// The appKey, if it is part of the invite.
    pub net: Option<String>,
}

/// Without the code and the appKey: whoever reads them can redeem the invite or enter the network.
impl std::fmt::Debug for Invite {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Invite")
            .field("peer_id", &self.peer_id)
            .field("addrs", &self.addrs)
            .field("expires", &self.expires)
            .field("flags", &self.flags)
            .field("net", &self.net.is_some())
            .finish_non_exhaustive()
    }
}

/// Invalid invite, or one above `MAX_INVITE_CHARS` when creating.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InviteError {
    Invalid,
    TooLong,
}

impl std::fmt::Display for InviteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            InviteError::Invalid => write!(f, "invalid invite"),
            InviteError::TooLong => write!(f, "invite longer than {MAX_INVITE_CHARS} characters"),
        }
    }
}

impl std::error::Error for InviteError {}

fn invite_raw(inv: &Invite) -> Result<Vec<u8>, InviteError> {
    let mut v = vec![
        Value::Array(vec![
            Value::Bytes(inv.peer_id.0.clone()),
            Value::Array(inv.addrs.iter().map(|a| Value::Bytes(a.clone())).collect()),
        ]),
        Value::Bytes(inv.code.clone()),
        Value::Int(i128::from(inv.expires)),
        Value::Int(i128::from(inv.flags)),
    ];
    if let Some(n) = &inv.net {
        v.push(Value::Text(n.clone()));
    }
    encode_value(&Value::Array(v)).map_err(|_| InviteError::Invalid)
}

/// Text form of an invite; the rules are the same as for reading, and the text has at most
/// `MAX_INVITE_CHARS` characters (EL7).
pub fn invite_text(inv: &Invite) -> Result<String, InviteError> {
    let s = format!("{INVITE_PREFIX}{}", base32_encode(&invite_raw(inv)?));
    parse_invite(&s)?;
    if s.len() > MAX_INVITE_CHARS {
        return Err(InviteError::TooLong);
    }
    Ok(s)
}

/// Takes the candidate addresses in their order as long as the invite stays within
/// `MAX_INVITE_CHARS`, without `net` from the second address on within `INVITE_CHARS`; returns
/// the text and the addresses taken (EL7). An invite that is too long
/// even without addresses (for example because of net) is an error, never cut silently.
pub fn fit_invite(
    inv: &Invite,
    candidates: &[Vec<u8>],
) -> Result<(String, Vec<Vec<u8>>), InviteError> {
    let mut cur = Invite {
        addrs: Vec::new(),
        ..inv.clone()
    };
    let mut s = invite_text(&cur)?;
    for a in candidates {
        if cur.addrs.len() == MAX_RECORD_ADDRS {
            break;
        }
        let mut next = cur.clone();
        next.addrs.push(a.clone());
        match invite_text(&next) {
            Ok(t) if !cur.addrs.is_empty() && inv.net.is_none() && t.len() > INVITE_CHARS => {}
            Ok(t) => (cur, s) = (next, t),
            Err(InviteError::TooLong) => {}
            Err(e) => return Err(e),
        }
    }
    Ok((s, cur.addrs))
}

/// The candidate addresses that are not in the invite `text`, in their order (PLANUNG RF19).
pub fn omitted_addrs(text: &str, candidates: &[Vec<u8>]) -> Result<Vec<Vec<u8>>, InviteError> {
    let inv = parse_invite(text)?;
    Ok(candidates
        .iter()
        .filter(|c| !inv.addrs.contains(c))
        .cloned()
        .collect())
}

/// Link form of an invite for the command and the app (EL8).
pub fn invite_link(text: &str) -> String {
    format!("{INVITE_LINK_PREFIX}{text}")
}

/// Takes the invite out of a link (EL8): after the '#' if there is one, which http and
/// https links MUST have (the secret never goes to a web server), otherwise after the last
/// '/'. A bare text stays as it is.
fn invite_from_link(s: &str) -> Option<&str> {
    let Some(i) = s.find("://") else {
        return Some(s);
    };
    if let Some(h) = s.find('#') {
        return Some(&s[h + 1..]);
    }
    let scheme = lower_text(&s[..i]);
    if scheme == "http" || scheme == "https" {
        return None;
    }
    Some(&s[s.rfind('/').map_or(0, |p| p + 1)..])
}

fn uint(v: &Value) -> Option<u64> {
    match v {
        Value::Int(i) if (0..=i128::from(MAX_INVITE_INT)).contains(i) => Some(*i as u64),
        _ => None,
    }
}

/// Reads an invite strictly, also from a link (EL6, EL8): prefix, base32 without padding
/// and with zero fill bits, deterministic CBOR, a ticket of exactly peer ID and at most 16
/// valid multiaddrs (no static-ek), a code of 16 bytes, expires and flags up to 2^53 − 1,
/// net 1 to 256 bytes, at most 1024 bytes of CBOR. The expiry is not checked here.
pub fn parse_invite(s: &str) -> Result<Invite, InviteError> {
    let e = InviteError::Invalid;
    let l = lower_text(invite_from_link(trim_text(s)).ok_or(e)?);
    let raw = base32_decode(l.strip_prefix(INVITE_PREFIX).ok_or(e)?).ok_or(e)?;
    if raw.is_empty() || raw.len() > MAX_RECORD_LEN {
        return Err(e);
    }
    let v = decode_value(&raw).map_err(|_| e)?;
    if encode_value(&v).ok().as_deref() != Some(raw.as_slice()) {
        return Err(e);
    }
    let Value::Array(a) = v else { return Err(e) };
    if !(4..=5).contains(&a.len()) {
        return Err(e);
    }
    let Value::Array(tk) = &a[0] else {
        return Err(e);
    };
    let ([Value::Bytes(pid), Value::Array(list)], Value::Bytes(code)) = (tk.as_slice(), &a[1])
    else {
        return Err(e);
    };
    let (Some(expires), Some(flags)) = (uint(&a[2]), uint(&a[3])) else {
        return Err(e);
    };
    if list.len() > MAX_RECORD_ADDRS || code.len() != INVITE_CODE_LEN {
        return Err(e);
    }
    let peer_id = parse_peer_id(pid).map_err(|_| e)?;
    let mut addrs = Vec::with_capacity(list.len());
    for x in list {
        let Value::Bytes(b) = x else { return Err(e) };
        check_peer_addr(b).map_err(|_| e)?;
        addrs.push(b.clone());
    }
    let net = match a.get(4) {
        None => None,
        Some(Value::Text(n)) if (1..=MAX_INVITE_NET).contains(&n.len()) => Some(n.clone()),
        Some(_) => return Err(e),
    };
    Ok(Invite {
        peer_id,
        addrs,
        code: code.clone(),
        expires,
        flags,
        net,
    })
}

/// The only form of the code the inviting node keeps (EL5):
/// BLAKE2s-256(key = code, "alligator/2 invite").
pub fn invite_code_hash(code: &[u8]) -> [u8; 32] {
    let mut m = <Blake2sMac<U32> as KeyInit>::new_from_slice(code).expect("code 1–32 bytes");
    m.update(b"alligator/2 invite");
    m.finalize().into_bytes().into()
}

/// Names an invite in lists and the audit log: the first 8 bytes of the code hash as 16 hex
/// characters (EL5).
pub fn invite_id(code: &[u8]) -> String {
    invite_code_hash(code)[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
