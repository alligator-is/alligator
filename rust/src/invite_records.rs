//! Invitation records in `invites/<id>` (EL5, EL18): CBOR form, loading and saving.

use crate::cbor::{Value, decode_value, encode_value};
use crate::identity::parse_peer_id;
use crate::invites::{INVITE_DIR, MAX_INVITE_GROUPS, group_name, hex};
use crate::node::write_atomic;
use std::path::Path;

// ---------------------------------------------------------------------------
// Records (EL5, EL18)

/// One redemption (filled from step 4c.4): peer ID of B, time and expiry of its tokens
/// and the tokens issued for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InviteRedemption {
    pub peer: Vec<u8>,
    pub time: u64,
    pub until: u64,
    /// `(token, seal)` as in `tokens/`.
    pub tokens: Vec<(Vec<u8>, Option<Vec<u8>>)>,
    /// Its own groups, once they were changed (`admin.invites.regroup`, PLANUNG GR1); `None` = those of
    /// the invitation.
    pub groups: Option<Vec<String>>,
}

/// The groups of a redemption: its own, or those of the invitation.
pub(crate) fn redemption_groups<'a>(r: &'a InviteRecord, d: &'a InviteRedemption) -> &'a [String] {
    d.groups.as_deref().unwrap_or(&r.groups)
}

/// A list of names as a value.
pub(crate) fn names_value(names: &[String]) -> Value {
    Value::Array(names.iter().map(|g| Value::Text(g.clone())).collect())
}

/// Reads 1 to 4 group names.
fn group_names(v: &Value) -> Option<Vec<String>> {
    let Value::Array(l) = v else { return None };
    if !(1..=MAX_INVITE_GROUPS).contains(&l.len()) {
        return None;
    }
    l.iter()
        .map(|g| match g {
            Value::Text(s) if group_name(s) => Some(s.clone()),
            _ => None,
        })
        .collect()
}

/// Record of an invitation in `invites/<id>` (PLANUNG IA2). Never the code, only its hash (EL5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InviteRecord {
    pub code_hash: Vec<u8>,
    pub groups: Vec<String>,
    /// Redemptions left.
    pub uses: u64,
    /// Unix time in seconds.
    pub expires: u64,
    pub valid_s: u64,
    pub flags: u64,
    pub anywhere: bool,
    pub created: u64,
    pub label: Option<String>,
    pub net: Option<String>,
    pub redeemed: Vec<InviteRedemption>,
    /// Renewed for these own devices: if one of them is lost, its tokens are revoked (EL24, PLANUNG
    /// IW1); empty for every other record.
    pub via: Vec<Vec<u8>>,
}

/// At most this many devices in `via`, and own devices in the results of `$invite` and
/// `node.invite.renew`.
pub const MAX_INVITE_DEVICES: usize = 16;

impl InviteRecord {
    /// The first 8 bytes of the code hash as 16 hex characters (EL5): the file name.
    pub fn id(&self) -> String {
        hex(&self.code_hash[..8.min(self.code_hash.len())])
    }
}

pub(crate) fn int(n: u64) -> Value {
    Value::Int(n as i128)
}

pub(crate) fn text_or_null(s: &Option<String>) -> Value {
    s.as_ref().map_or(Value::Null, |x| Value::Text(x.clone()))
}

/// CBOR `[code-hash, groups, uses, expires, valid-s, flags, anywhere, created, label / null,
/// net / null, [* [peer, time, 0, until, [* [token, ? seal]], ? groups]], ? via]`. The 0 keeps the
/// place of a field that is no longer used.
pub fn encode_invite_record(r: &InviteRecord) -> Vec<u8> {
    let red = r
        .redeemed
        .iter()
        .map(|x| {
            let toks = x
                .tokens
                .iter()
                .map(|(t, s)| {
                    let mut e = vec![Value::Bytes(t.clone())];
                    if let Some(s) = s {
                        e.push(Value::Bytes(s.clone()));
                    }
                    Value::Array(e)
                })
                .collect();
            let mut e = vec![
                Value::Bytes(x.peer.clone()),
                int(x.time),
                int(0),
                int(x.until),
                Value::Array(toks),
            ];
            e.extend(x.groups.as_deref().map(names_value));
            Value::Array(e)
        })
        .collect();
    let mut v = vec![
        Value::Bytes(r.code_hash.clone()),
        names_value(&r.groups),
        int(r.uses),
        int(r.expires),
        int(r.valid_s),
        int(r.flags),
        Value::Bool(r.anywhere),
        int(r.created),
        text_or_null(&r.label),
        text_or_null(&r.net),
        Value::Array(red),
    ];
    if !r.via.is_empty() {
        let via = r.via.iter().map(|p| Value::Bytes(p.clone())).collect();
        v.push(Value::Array(via));
    }
    encode_value(&Value::Array(v)).expect("record within the CBOR limits")
}

pub(crate) fn uint(v: &Value) -> Option<u64> {
    match v {
        Value::Int(n) if *n >= 0 && *n <= u64::MAX as i128 => Some(*n as u64),
        _ => None,
    }
}

fn opt_text(v: &Value) -> Option<Option<String>> {
    match v {
        Value::Null => Some(None),
        Value::Text(s) => Some(Some(s.clone())),
        _ => None,
    }
}

/// Reads a record strictly: deterministic CBOR, types and lengths as in
/// [`encode_invite_record`].
pub fn decode_invite_record(b: &[u8]) -> Option<InviteRecord> {
    let v = decode_value(b).ok()?;
    if encode_value(&v).ok()? != b {
        return None;
    }
    let Value::Array(a) = v else { return None };
    let via = match a.get(11) {
        None => Vec::new(),
        Some(Value::Array(l)) if (1..=MAX_INVITE_DEVICES).contains(&l.len()) => l
            .iter()
            .map(|p| match p {
                Value::Bytes(p) => parse_peer_id(p).ok().map(|p| p.0),
                _ => None,
            })
            .collect::<Option<Vec<_>>>()?,
        Some(_) => return None,
    };
    if a.len() != 11 && a.len() != 12 {
        return None;
    }
    let Value::Bytes(code_hash) = &a[0] else {
        return None;
    };
    if code_hash.len() != 32 {
        return None;
    }
    let groups = group_names(&a[1])?;
    let Value::Bool(anywhere) = a[6] else {
        return None;
    };
    let Value::Array(red) = &a[10] else {
        return None;
    };
    let redeemed = red
        .iter()
        .map(|e| {
            let Value::Array(e) = e else { return None };
            if e.len() != 5 && e.len() != 6 {
                return None;
            }
            let Value::Bytes(peer) = &e[0] else {
                return None;
            };
            parse_peer_id(peer).ok()?;
            // unused; older records hold any number there
            uint(&e[2])?;
            let Value::Array(toks) = &e[4] else {
                return None;
            };
            let tokens = toks
                .iter()
                .map(|t| match t {
                    Value::Array(t) => match t.as_slice() {
                        [Value::Bytes(tok)] => Some((tok.clone(), None)),
                        [Value::Bytes(tok), Value::Bytes(seal)] => {
                            Some((tok.clone(), Some(seal.clone())))
                        }
                        _ => None,
                    },
                    _ => None,
                })
                .collect::<Option<Vec<_>>>()?;
            Some(InviteRedemption {
                peer: peer.clone(),
                time: uint(&e[1])?,
                until: uint(&e[3])?,
                tokens,
                groups: match e.get(5) {
                    Some(g) => Some(group_names(g)?),
                    None => None,
                },
            })
        })
        .collect::<Option<Vec<_>>>()?;
    Some(InviteRecord {
        code_hash: code_hash.clone(),
        groups,
        uses: uint(&a[2])?,
        expires: uint(&a[3])?,
        valid_s: uint(&a[4])?,
        flags: uint(&a[5])?,
        anywhere,
        created: uint(&a[7])?,
        label: opt_text(&a[8])?,
        net: opt_text(&a[9])?,
        redeemed,
        via,
    })
}

pub(crate) fn is_invite_id(s: &str) -> bool {
    s.len() == 16
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

/// Writes `invites/<id>` via a temporary file and renaming (11.4).
pub fn save_invite_record(dir: &Path, r: &InviteRecord) -> std::io::Result<()> {
    write_atomic(&dir.join(INVITE_DIR).join(r.id()), &encode_invite_record(r))
}

/// Reads all records in `invites/` (sorted by ID). Files with another name are no records;
/// an unreadable or invalid record, or one whose name does not match its code hash, is
/// skipped.
pub fn load_invite_records(dir: &Path) -> Vec<InviteRecord> {
    let Ok(entries) = std::fs::read_dir(dir.join(INVITE_DIR)) else {
        return Vec::new();
    };
    let mut out: Vec<InviteRecord> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            if !is_invite_id(&name) {
                return None;
            }
            let r = decode_invite_record(&std::fs::read(e.path()).ok()?)?;
            (r.id() == name).then_some(r)
        })
        .collect();
    out.sort_by_key(InviteRecord::id);
    out
}

/// Is it the record of an invitation somebody could redeem? Not a counter-token (EL15) and not what
/// was renewed for a token of another own device (EL24): those are made without uses and already
/// expired.
pub(crate) fn is_invitation(r: &InviteRecord) -> bool {
    r.expires > r.created
}

/// Does the record hold what was renewed on the word of the own device `peer` (EL24)? One from
/// before 0.162 does not say which device that was (no flags, no uses, expired when it was made): it
/// counts for each of them.
pub(crate) fn renewed_for(r: &InviteRecord, peer: &[u8]) -> bool {
    if r.via.is_empty() {
        return r.flags == 0 && r.uses == 0 && r.expires == r.created;
    }
    r.via.iter().any(|p| p == peer)
}

/// The invitation can no longer be redeemed and none of its tokens is valid any more; then
/// the record is deleted (EL19).
pub fn invite_record_done(r: &InviteRecord, now_s: u64) -> bool {
    if r.expires > now_s && r.uses > 0 {
        return false;
    }
    !r.redeemed.iter().any(|x| x.until > now_s)
}
