//! Creating invitations at A (EL5–EL7): `create_invite` and the info of a record.

use crate::admin::AdminState;
use crate::cbor::Value;
use crate::config::InviteConfig;
use crate::identity::parse_peer_id;
use crate::invite::{
    INVITE_CODE_LEN, INVITE_CONFIRM, INVITE_DEVICE, INVITE_GUEST, INVITE_MUTUAL, Invite,
    MAX_INVITE_CHARS, fit_invite, invite_code_hash,
};
use crate::invite_devices::own_devices;
use crate::invite_records::{InviteRecord, int, names_value, save_invite_record, text_or_null};
use crate::invites::{
    INVITE_EXPIRES_S, INVITE_VALID_S, MAX_INVITE_GROUPS, MAX_INVITE_LABEL, MAX_INVITE_USES, bad,
};
use crate::key_todo::load_key_todo;
use crate::multiaddr::parse_multiaddr;
use crate::nat::socket_multiaddr;
use crate::quic_dial::quic_multiaddr;
use crate::rpc::{CODE_INTERNAL, CallError, call_error};
use std::net::SocketAddr;
use std::path::Path;

// ---------------------------------------------------------------------------
// Creating (EL5–EL7)

/// Inputs of `admin.invites.create` (EL5); `None` means default.
#[derive(Debug, Clone, Default)]
pub struct InviteCreate {
    pub groups: Vec<String>,
    pub uses: Option<u64>,
    pub expires_s: Option<u64>,
    pub valid_s: Option<u64>,
    /// `None`: `invite.confirm` applies.
    pub confirm: Option<bool>,
    pub mutual: bool,
    pub device: bool,
    pub net: bool,
    /// `None`: true as soon as there are own devices (EL23).
    pub anywhere: Option<bool>,
    pub label: String,
}

/// Where an invitation is created: folder of node.json, `invite`, own peer ID and appKey.
pub struct InviteHost<'a> {
    pub dir: &'a Path,
    pub config: Option<&'a InviteConfig>,
    pub peer_id: &'a [u8],
    pub app_key: &'a str,
}

/// Checks the inputs, draws the code (or takes `code`), writes the record and returns it with
/// the invite text (at most 400 characters, addresses from the candidates, EL7). The code exists only in
/// the text.
pub fn create_invite(
    h: &InviteHost,
    candidates: &[Vec<u8>],
    c: &InviteCreate,
    now_s: u64,
    code: Option<[u8; INVITE_CODE_LEN]>,
) -> Result<(InviteRecord, String), CallError> {
    let Some(cfg) = h.config else {
        return Err(bad("invitations are off (no invite in node.json)"));
    };
    if c.groups.is_empty() || c.groups.len() > MAX_INVITE_GROUPS {
        return Err(bad(&format!(
            "args[0].groups: 1 to {MAX_INVITE_GROUPS} groups"
        )));
    }
    for (i, g) in c.groups.iter().enumerate() {
        if c.groups[..i].contains(g) {
            return Err(bad(&format!("args[0].groups[{i}]: duplicate")));
        }
        if !cfg.groups.contains(g) {
            return Err(bad(&format!("args[0].groups[{i}]: scope")));
        }
    }
    let def = |v: Option<u64>, (d, lo, hi): (u64, u64, u64), name: &str| {
        let x = v.unwrap_or(d);
        if x < lo || x > hi {
            return Err(bad(&format!("args[0].{name}: {lo} to {hi}")));
        }
        Ok(x)
    };
    let uses = def(c.uses, (1, 1, MAX_INVITE_USES), "uses")?;
    // two devices with one code could not be told apart, and a lost one could come back with it
    if c.device && uses != 1 {
        return Err(bad("args[0].uses: 1 for an own device"));
    }
    let expires_s = def(c.expires_s, INVITE_EXPIRES_S, "expiresS")?;
    let valid_s = def(c.valid_s, INVITE_VALID_S, "validS")?;
    if c.label.len() > MAX_INVITE_LABEL {
        return Err(bad(&format!(
            "args[0].label: at most {MAX_INVITE_LABEL} bytes"
        )));
    }
    let mut flags = 0;
    if c.confirm.unwrap_or(cfg.confirm) {
        flags |= INVITE_CONFIRM;
    }
    if c.mutual || c.device {
        flags |= INVITE_MUTUAL;
    }
    if c.device {
        flags |= INVITE_DEVICE;
        let todo = load_key_todo(h.dir);
        if todo
            .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?
            .guest
        {
            flags |= INVITE_GUEST;
        }
    }
    let code = match code {
        Some(c) => c,
        None => {
            let mut b = [0u8; INVITE_CODE_LEN];
            getrandom::fill(&mut b).map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
            b
        }
    };
    let with_net = c.net || c.device;
    let r = InviteRecord {
        code_hash: invite_code_hash(&code).to_vec(),
        groups: c.groups.clone(),
        uses,
        expires: now_s + expires_s,
        valid_s,
        flags,
        // a device always, otherwise by default as soon as there are own devices (EL23)
        anywhere: c.device
            || c.anywhere
                .unwrap_or_else(|| !own_devices(h.dir, None).is_empty()),
        created: now_s,
        label: (!c.label.is_empty()).then(|| c.label.clone()),
        net: with_net.then(|| h.app_key.to_string()),
        redeemed: Vec::new(),
        via: Vec::new(),
    };
    let peer_id = parse_peer_id(h.peer_id).map_err(|e| bad(&e.to_string()))?;
    let inv = Invite {
        peer_id,
        addrs: Vec::new(),
        code: code.to_vec(),
        expires: r.expires,
        flags,
        net: r.net.clone(),
    };
    let (text, _) = fit_invite(&inv, candidates)
        .map_err(|_| bad(&format!("invite longer than {MAX_INVITE_CHARS} characters")))?;
    save_invite_record(h.dir, &r).map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
    Ok((r, text))
}

pub(crate) fn t(s: &str) -> Value {
    Value::Text(s.into())
}

/// An invitation in `admin.invites.ls` (EL18), never with the code.
pub fn invite_info(r: &InviteRecord) -> Value {
    let red = r
        .redeemed
        .iter()
        .map(|x| {
            let mut e = vec![
                (t("peer"), Value::Bytes(x.peer.clone())),
                (t("time"), int(x.time)),
                (t("until"), int(x.until)),
            ];
            e.extend(x.groups.as_deref().map(|g| (t("groups"), names_value(g))));
            Value::Map(e)
        })
        .collect();
    Value::Map(vec![
        (t("id"), t(&r.id())),
        (t("groups"), names_value(&r.groups)),
        (t("uses"), int(r.uses)),
        (t("expires"), int(r.expires)),
        (t("valid-s"), int(r.valid_s)),
        (t("flags"), int(r.flags)),
        (t("anywhere"), Value::Bool(r.anywhere)),
        (t("label"), text_or_null(&r.label)),
        (t("created"), int(r.created)),
        (t("redeemed"), Value::Array(red)),
    ])
}

/// Addresses for a new invitation in this order (EL7): with reachability private or unknown
/// first the relays with a held reservation, then the addresses of the own record, then the
/// bound listen addresses without 0.0.0.0 and :: (PLANUNG BA8; a node on a LAN or on
/// 127.0.0.1 without `announce` has no other).
pub fn invite_candidates(s: &AdminState) -> Vec<Vec<u8>> {
    let (state, addrs) = s.reach.lock().unwrap().clone();
    let mut out = Vec::new();
    if state != "public" {
        for (address, reserved) in s.relays.lock().unwrap().iter() {
            if *reserved && let Ok(b) = parse_multiaddr(address) {
                out.push(b);
            }
        }
    }
    // behind a NAT the record names the relays too: every address only once
    for a in addrs.iter().chain(s.listen.lock().unwrap().iter()) {
        if !out.contains(a) {
            out.push(a.clone());
        }
    }
    out
}

/// Bound TCP and QUIC addresses as multiaddrs, without 0.0.0.0 and :: (for invitations, PLANUNG BA8).
pub fn listen_multiaddrs(tcp: &[SocketAddr], quic: &[SocketAddr]) -> Vec<Vec<u8>> {
    let usable = |a: &&SocketAddr| !a.ip().is_unspecified();
    let tcp = tcp.iter().filter(usable).map(socket_multiaddr);
    tcp.chain(quic.iter().filter(usable).map(quic_multiaddr))
        .collect()
}
