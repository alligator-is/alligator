//! Invitations at the inviting node A (PLANUNG 68, step 4c.3): the invitation root in
//! `invites/root.seed` (EL2), records in `invites/<id>` (EL5), tokens of the invitation
//! root (EL13) and `admin.invites.ls/create/remove/root` (EL21). Same formats as
//! `js/src/invites.ts` and `go/invites.go` (`vectors/invite.json`).

use crate::access::{Access, bundle_from_value, bundle_value, store_put};
use crate::admin::{AdminState, Feed, Unwatch, follow, push as feed_push};
use crate::audit::{AuditLog, audit, now_ms};
use crate::authorizer::{
    AddResult, TokenBundle, add_token, check_foreign_token, datalog_time, revoke,
};
use crate::biscuit::token_revocation_ids;
use crate::cbor::{Value, decode_value, encode_value};
use crate::config::{InviteConfig, is_name, parse_seed_file};
use crate::identity::PeerId;
use crate::identity::{Profile, parse_peer_id};
use crate::invite::{
    INVITE_CODE_LEN, INVITE_CONFIRM, INVITE_DEVICE, INVITE_MUTUAL, Invite, MAX_INVITE_CHARS,
    fit_invite, invite_code_hash, invite_sas, invite_sas_text, parse_invite,
};
use crate::issue::{IssueError, Root, create_root, issue_code, sign_revocation};
use crate::manifest::{KIND_OUTPUT, METHOD_INVITE};
use crate::multiaddr::parse_multiaddr;
use crate::node::{NodeAdmin, keep_foreign_token};
use crate::node::{NodeSetup, write_atomic};
use crate::revocations::{RevocationResult, RevocationStore, add_revocation, revocations_since};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_INTERNAL, CODE_NOT_FOUND, Call, CallError, ServiceMethod, call_error,
    handler,
};
use crate::rpc::{
    CODE_FORBIDDEN, CODE_TOO_MANY, CODE_UNREACHABLE, Input, InviteHook, InviteQuery, Output,
    RpcConn, admit_if_tokens, invoke, output_send, stream_handler,
};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Instant;

/// Folder of the invitation root and the records next to node.json.
pub const INVITE_DIR: &str = "invites";
/// Seed of the invitation root in `INVITE_DIR` (EL2).
pub const INVITE_ROOT_FILE: &str = "root.seed";
/// Groups of one invitation, its redemptions and the bytes of its local note (EL5, EL19).
pub const MAX_INVITE_GROUPS: usize = 4;
pub const MAX_INVITE_USES: u64 = 100;
pub const MAX_INVITE_LABEL: usize = 64;
/// Default, minimum and maximum time until an invitation expires, in seconds (EL5).
pub const INVITE_EXPIRES_S: (u64, u64, u64) = (86_400, 60, 30 * 86_400);
/// Default, minimum and maximum validity of the tokens of a redemption, in seconds (EL5).
pub const INVITE_VALID_S: (u64, u64, u64) = (90 * 86_400, 3_600, 90 * 86_400);

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn bad(msg: &str) -> CallError {
    call_error(CODE_BAD_REQUEST, Some(msg))
}

fn group_name(s: &str) -> bool {
    !s.is_empty() && is_name(s)
}

/// Reads `invites/root.seed` in `dir` (the folder of node.json) or creates it once with a
/// random seed (64 hex characters, 0600, never overwritten; EL2).
pub fn load_invite_root(dir: &Path, profile: Profile) -> Result<Root, String> {
    let path = dir.join(INVITE_DIR).join(INVITE_ROOT_FILE);
    match std::fs::read_to_string(&path) {
        Ok(text) => {
            let seed = parse_seed_file(&text).ok_or_else(|| {
                format!("{} must contain exactly 64 hex characters", path.display())
            })?;
            create_root(&seed, profile).map_err(|e| e.to_string())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut seed = [0u8; 32];
            getrandom::fill(&mut seed).map_err(|e| e.to_string())?;
            std::fs::create_dir_all(path.parent().unwrap_or(dir)).map_err(|e| e.to_string())?;
            let mut o = std::fs::OpenOptions::new();
            o.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                o.mode(0o600);
            }
            let mut f = o.open(&path).map_err(|e| e.to_string())?;
            std::io::Write::write_all(&mut f, format!("{}\n", hex(&seed)).as_bytes())
                .map_err(|e| e.to_string())?;
            create_root(&seed, profile).map_err(|e| e.to_string())
        }
        Err(e) => Err(e.to_string()),
    }
}

/// Content of a token of the invitation root (EL13).
#[derive(Debug, Clone)]
pub struct InviteGrant {
    pub holder: Vec<u8>,
    pub groups: Vec<String>,
    /// Peer ID of A for `check if node(…)`; `None` = anywhere (EL13).
    pub node: Option<Vec<u8>>,
    pub valid_s: u64,
}

fn issue_err(code: &'static str, message: impl Into<String>) -> IssueError {
    IssueError {
        code,
        message: message.into(),
    }
}

/// Authority block of an invitation token (EL13): holder, one group fact per group, the
/// expiry and (without anywhere) the node check, in this order.
pub fn invite_token_code(g: &InviteGrant, now_s: u64) -> Result<String, IssueError> {
    let holder = parse_peer_id(&g.holder).map_err(|e| issue_err("peer-id", e.to_string()))?;
    if g.groups.is_empty() || g.valid_s == 0 || g.valid_s > INVITE_VALID_S.2 {
        return Err(issue_err(
            "invite-token",
            "invite token needs groups and a validity of at most 90 days",
        ));
    }
    let mut lines = vec![format!("holder(hex:{});", hex(&holder.0))];
    for x in &g.groups {
        if !group_name(x) {
            return Err(issue_err("token-name", format!("name not allowed: {x:?}")));
        }
        lines.push(format!("group(\"{x}\");"));
    }
    lines.push(format!(
        "check if time($t), $t < {};",
        datalog_time((now_s + g.valid_s) as i64)
    ));
    if let Some(node) = &g.node {
        let node = parse_peer_id(node).map_err(|e| issue_err("peer-id", e.to_string()))?;
        lines.push(format!("check if node(hex:{});", hex(&node.0)));
    }
    Ok(lines.join("\n"))
}

/// Issues a token of the invitation root (EL13); in profile `pq` with seal.
pub fn issue_invite_token(
    root: &Root,
    g: &InviteGrant,
    now_s: u64,
) -> Result<TokenBundle, IssueError> {
    issue_code(root, &invite_token_code(g, now_s)?)
}

// ---------------------------------------------------------------------------
// Records (EL5, EL18)

/// One redemption (filled from step 4c.4): peer ID of B, time and expiry of its tokens,
/// comparison number (EL14) and the tokens issued for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InviteRedemption {
    pub peer: Vec<u8>,
    pub time: u64,
    pub sas: u64,
    pub until: u64,
    /// `(token, seal)` as in `tokens/`.
    pub tokens: Vec<(Vec<u8>, Option<Vec<u8>>)>,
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
}

impl InviteRecord {
    /// The first 8 bytes of the code hash as 16 hex characters (EL5): the file name.
    pub fn id(&self) -> String {
        hex(&self.code_hash[..8.min(self.code_hash.len())])
    }
}

fn int(n: u64) -> Value {
    Value::Int(n as i128)
}

fn text_or_null(s: &Option<String>) -> Value {
    s.as_ref().map_or(Value::Null, |x| Value::Text(x.clone()))
}

/// CBOR `[code-hash, groups, uses, expires, valid-s, flags, anywhere, created, label / null,
/// net / null, [* [peer, time, sas, until, [* [token, ? seal]]]]]`.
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
            Value::Array(vec![
                Value::Bytes(x.peer.clone()),
                int(x.time),
                int(x.sas),
                int(x.until),
                Value::Array(toks),
            ])
        })
        .collect();
    encode_value(&Value::Array(vec![
        Value::Bytes(r.code_hash.clone()),
        Value::Array(r.groups.iter().map(|g| Value::Text(g.clone())).collect()),
        int(r.uses),
        int(r.expires),
        int(r.valid_s),
        int(r.flags),
        Value::Bool(r.anywhere),
        int(r.created),
        text_or_null(&r.label),
        text_or_null(&r.net),
        Value::Array(red),
    ]))
    .expect("record within the CBOR limits")
}

fn uint(v: &Value) -> Option<u64> {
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
    if a.len() != 11 {
        return None;
    }
    let Value::Bytes(code_hash) = &a[0] else {
        return None;
    };
    let Value::Array(groups) = &a[1] else {
        return None;
    };
    if code_hash.len() != 32 || groups.is_empty() || groups.len() > MAX_INVITE_GROUPS {
        return None;
    }
    let groups = groups
        .iter()
        .map(|g| match g {
            Value::Text(s) if group_name(s) => Some(s.clone()),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()?;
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
            if e.len() != 5 {
                return None;
            }
            let Value::Bytes(peer) = &e[0] else {
                return None;
            };
            parse_peer_id(peer).ok()?;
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
                sas: uint(&e[2])?,
                until: uint(&e[3])?,
                tokens,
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
    })
}

fn is_invite_id(s: &str) -> bool {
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

/// The invitation can no longer be redeemed and none of its tokens is valid any more; then
/// the record is deleted (EL19).
pub fn invite_record_done(r: &InviteRecord, now_s: u64) -> bool {
    if r.expires > now_s && r.uses > 0 {
        return false;
    }
    !r.redeemed.iter().any(|x| x.until > now_s)
}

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
    pub anywhere: bool,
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
/// the invite text (at most 300 characters from the candidates, EL7). The code exists only in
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
        anywhere: c.anywhere,
        created: now_s,
        label: (!c.label.is_empty()).then(|| c.label.clone()),
        net: with_net.then(|| h.app_key.to_string()),
        redeemed: Vec::new(),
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

fn t(s: &str) -> Value {
    Value::Text(s.into())
}

/// An invitation in `admin.invites.ls` (EL18), never with the code.
pub fn invite_info(r: &InviteRecord) -> Value {
    let red = r
        .redeemed
        .iter()
        .map(|x| {
            Value::Map(vec![
                (t("peer"), Value::Bytes(x.peer.clone())),
                (t("time"), int(x.time)),
                (t("until"), int(x.until)),
                (t("sas"), t(&invite_sas_text(x.sas as u32))),
            ])
        })
        .collect();
    Value::Map(vec![
        (t("id"), t(&r.id())),
        (
            t("groups"),
            Value::Array(r.groups.iter().map(|g| t(g)).collect()),
        ),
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
/// first the relays with a held reservation, then the addresses of the own record.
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
    out.extend(addrs);
    out
}

// ---------------------------------------------------------------------------
// Admin API (EL21)

/// IDs of `admin.invites.*` (PLANUNG EL21).
#[derive(Clone, Copy, Debug)]
pub struct AdminInviteIds {
    pub renew: u64,
    pub ls: u64,
    pub create: u64,
    pub remove: u64,
    pub revoke: u64,
    pub pending: u64,
    pub confirm: u64,
    pub accept: u64,
    pub root: u64,
}

/// The IDs from PLANUNG EL21.
pub const ADMIN_INVITE_IDS: AdminInviteIds = AdminInviteIds {
    renew: 66,
    ls: 67,
    create: 68,
    remove: 69,
    revoke: 70,
    pending: 71,
    confirm: 72,
    accept: 73,
    root: 74,
};

fn invite_create_arg(v: &Value) -> Result<InviteCreate, CallError> {
    let Value::Map(m) = v else {
        return Err(bad("argument must be a map"));
    };
    let mut c = InviteCreate::default();
    for (k, x) in m {
        let Value::Text(k) = k else {
            return Err(bad("args[0]: keys must be strings"));
        };
        let positive = || match uint(x) {
            Some(n) if n > 0 => Ok(n),
            _ => Err(bad(&format!("args[0].{k}: positive uint"))),
        };
        let boolean = || match x {
            Value::Bool(b) => Ok(*b),
            _ => Err(bad(&format!("args[0].{k}: bool"))),
        };
        match k.as_str() {
            "groups" => {
                let Value::Array(list) = x else {
                    return Err(bad("args[0].groups: list"));
                };
                for (i, g) in list.iter().enumerate() {
                    match g {
                        Value::Text(s) if group_name(s) => c.groups.push(s.clone()),
                        _ => {
                            return Err(bad(&format!(
                                "args[0].groups[{i}]: not a valid group name"
                            )));
                        }
                    }
                }
            }
            "uses" => c.uses = Some(positive()?),
            "expiresS" => c.expires_s = Some(positive()?),
            "validS" => c.valid_s = Some(positive()?),
            "confirm" => c.confirm = Some(boolean()?),
            "mutual" => c.mutual = boolean()?,
            "device" => c.device = boolean()?,
            "net" => c.net = boolean()?,
            "anywhere" => c.anywhere = boolean()?,
            "label" => match x {
                Value::Text(s) => c.label = s.clone(),
                _ => return Err(bad("args[0].label: string")),
            },
            _ => return Err(bad(&format!("args[0].{k}: unknown"))),
        }
    }
    Ok(c)
}

struct Ctx {
    dir: PathBuf,
    config: Option<InviteConfig>,
    root: Option<Root>,
    peer_id: Vec<u8>,
    app_key: String,
    admin: Arc<AdminState>,
    shared: InviteShared,
}

fn now_s() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn args(c: &Call, n: usize, usage: &str) -> Result<(), CallError> {
    if c.args.len() == n {
        Ok(())
    } else {
        Err(bad(usage))
    }
}

fn invites_ls(x: &Ctx, c: &Call) -> Result<Value, CallError> {
    args(c, 0, "[]")?;
    let now = now_s();
    let mut out = Vec::new();
    for r in load_invite_records(&x.dir) {
        if invite_record_done(&r, now) {
            let _ = std::fs::remove_file(x.dir.join(INVITE_DIR).join(r.id()));
        } else {
            out.push(invite_info(&r));
        }
    }
    Ok(Value::Array(out))
}

fn invites_create(x: &Ctx, c: &Call) -> Result<Value, CallError> {
    args(c, 1, "[{groups, ? uses, ? expiresS, ? validS, …}]")?;
    let ic = invite_create_arg(&c.args[0])?;
    let host = InviteHost {
        dir: &x.dir,
        config: x.config.as_ref(),
        peer_id: &x.peer_id,
        app_key: &x.app_key,
    };
    let (r, text) = create_invite(&host, &invite_candidates(&x.admin), &ic, now_s(), None)?;
    Ok(Value::Map(vec![
        (t("id"), t(&r.id())),
        (t("text"), t(&text)),
        (t("expires"), int(r.expires)),
    ]))
}

/// Reads `invites/<id>` for an admin method: 400 for a bad ID, 404 if missing; `None` for
/// a record that cannot be read.
fn record_arg(dir: &Path, v: &Value) -> Result<(PathBuf, Option<InviteRecord>), CallError> {
    let id = match v {
        Value::Text(s) if is_invite_id(s) => s.clone(),
        _ => return Err(bad("id must be 16 lowercase hex characters")),
    };
    let path = dir.join(INVITE_DIR).join(&id);
    let Ok(b) = std::fs::read(&path) else {
        return Err(call_error(CODE_NOT_FOUND, Some("unknown invitation")));
    };
    Ok((path, decode_invite_record(&b)))
}

fn invites_remove(x: &Ctx, c: &Call) -> Result<Value, CallError> {
    args(c, 1, "[id]")?;
    let (path, r) = record_arg(&x.dir, &c.args[0])?;
    if let Some(r) = r {
        let now = now_s();
        if r.redeemed.iter().any(|x| x.until > now) {
            return Err(bad("redeemed: revoke it instead"));
        }
    }
    std::fs::remove_file(&path).map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
    Ok(Value::Null)
}

fn invites_revoke(x: &Ctx, c: &Call) -> Result<Value, CallError> {
    if c.args.is_empty() || c.args.len() > 2 {
        return Err(bad("[id, ? peer-id]"));
    }
    let (_, r) = record_arg(&x.dir, &c.args[0])?;
    let peer = match c.args.get(1) {
        None => None,
        Some(Value::Bytes(p)) => {
            parse_peer_id(p).map_err(|_| bad("not a valid peer ID"))?;
            Some(p.clone())
        }
        Some(_) => return Err(bad("peer-id must be bstr")),
    };
    let Some(mut r) = r else {
        return Err(bad("invalid invite record"));
    };
    let of = |d: &InviteRedemption| peer.as_ref().is_none_or(|p| d.peer == *p);
    if peer.is_some() && !r.redeemed.iter().any(of) {
        return Err(call_error(
            CODE_NOT_FOUND,
            Some("peer did not redeem this invitation"),
        ));
    }
    let count = revoke_redemptions(&x.shared, &mut r, &of)?;
    store_invite_record(&x.dir, &r)?;
    Ok(int(count))
}

fn invites_root(x: &Ctx, c: &Call) -> Result<Value, CallError> {
    args(c, 0, "[]")?;
    let Some(r) = &x.root else {
        return Err(bad("invitations are off (no invite in node.json)"));
    };
    let mut out = vec![Value::Bytes(r.root_id.clone())];
    if let Some(m) = &r.mldsa {
        out.push(Value::Bytes(m.public_key.clone()));
    }
    Ok(Value::Array(out))
}

/// `admin.invites.ls`, `.create`, `.remove`, `.revoke`, `.accept` and `.root` of a node from
/// node.json. `dial` is the node's own dialing (D4) for `.accept`; without it `.accept`
/// gives 503.
pub fn admin_invite_methods(
    n: &Arc<NodeSetup>,
    s: &Arc<AdminState>,
    ids: AdminInviteIds,
    dial: Option<InviteDial>,
) -> Vec<ServiceMethod> {
    let x = Arc::new(Ctx {
        dir: n.path.parent().map(Path::to_path_buf).unwrap_or_default(),
        config: n.invite.clone(),
        root: n.invite_root.clone(),
        peer_id: n.identity.peer_id.0.clone(),
        app_key: n.handshake.app_key.to_string(),
        admin: s.clone(),
        shared: invite_shared(n),
    });
    let method = |name: &str, id: u64, f: fn(&Ctx, &Call) -> Result<Value, CallError>| {
        let x = x.clone();
        ServiceMethod {
            name: name.into(),
            id,
            handler: handler(move |c: Call| {
                let x = x.clone();
                async move {
                    let _g = x.shared.lock.lock().unwrap();
                    f(&x, &c)
                }
            }),
            describe: crate::schema::admin_describe(name),
        }
    };
    let mut out = vec![
        method("admin.invites.ls", ids.ls, invites_ls),
        method("admin.invites.create", ids.create, invites_create),
        method("admin.invites.remove", ids.remove, invites_remove),
        method("admin.invites.revoke", ids.revoke, invites_revoke),
        pending_method(x.shared.waiting.clone(), ids.pending),
        confirm_method(x.shared.waiting.clone(), ids.confirm),
        accept_method(n.clone(), ids.accept, dial),
        method("admin.invites.root", ids.root, invites_root),
    ];
    // node.invite.renew only on nodes with invite (EL17)
    if n.invite.is_some() && n.invite_root.is_some() {
        out.push(invite_renew_method(n, ids.renew));
    }
    out
}

/// `admin.invites.accept [invite-text, ? back-groups]` (EL21); without the lock: dialing
/// reads the own tokens.
fn accept_method(n: Arc<NodeSetup>, id: u64, dial: Option<InviteDial>) -> ServiceMethod {
    ServiceMethod {
        name: "admin.invites.accept".into(),
        id,
        handler: handler(move |c: Call| {
            let (n, dial) = (n.clone(), dial.clone());
            async move {
                if c.args.is_empty() || c.args.len() > 2 {
                    return Err(bad("[invite-text, ? back-groups]"));
                }
                let Value::Text(text) = &c.args[0] else {
                    return Err(bad("invite-text must be tstr"));
                };
                let back = match c.args.get(1) {
                    None => None,
                    Some(Value::Array(a)) => {
                        let names: Vec<String> = a
                            .iter()
                            .filter_map(|g| match g {
                                Value::Text(s) if group_name(s) => Some(s.clone()),
                                _ => None,
                            })
                            .collect();
                        if names.len() != a.len() {
                            return Err(bad("back-groups must be a list of group names"));
                        }
                        Some(names)
                    }
                    Some(_) => return Err(bad("back-groups must be a list of group names")),
                };
                let Some(dial) = dial else {
                    return Err(call_error(CODE_UNREACHABLE, Some("node cannot dial")));
                };
                let r = accept_invite_with(&n, &dial, text, back).await?;
                Ok(Value::Map(vec![
                    (t("peer"), Value::Bytes(r.peer.0)),
                    (t("root"), Value::Bytes(r.root_id)),
                    (t("ref"), Value::Bytes(r.token_ref)),
                    (t("sas"), t(&invite_sas_text(r.sas))),
                    (t("back"), Value::Bool(r.back)),
                ]))
            }
        }),
        describe: crate::schema::admin_describe("admin.invites.accept"),
    }
}

// ---------------------------------------------------------------------------
// Redeeming at A: $invite (EL9–EL12, step 4c.4)

/// Failed attempts per IPv4 address, IPv6 /64 or relay peer … (EL11, SPEC 9.2; fixed, not in
/// `limits`)
pub const INVITE_FAILURES: u32 = 5;
/// … within this window, then 429 until it ends.
pub const INVITE_WINDOW: std::time::Duration = std::time::Duration::from_secs(600);
/// Redemptions at the same time in the node.
pub const INVITE_CONCURRENT: usize = 4;
/// Attempts per minute in the node.
pub const INVITE_PER_MINUTE: u32 = 60;
/// CBOR size of the arguments without `back`, and with it (token, seal and root-pq-key in
/// profile `pq`).
pub const INVITE_ARGS_MAX: usize = 32;
pub const INVITE_ARGS_BACK: usize = 12_288;
/// The one text of every refusal (EL10): no oracle, the reason is only in the audit log.
pub const INVITE_REFUSED: &str = "invite";
/// Text of 429 (EL11).
pub const INVITE_TOO_MANY: &str = "too many invite attempts";

/// The counter-token of `back` (EL15, PLANUNG IC1): root ID of B's invitation root and
/// token.
#[derive(Clone, Debug)]
pub struct InviteBack {
    pub root_id: Vec<u8>,
    pub bundle: TokenBundle,
}

/// Checks the arguments of `$invite` (EL10, EL11, IC1): `[code: bstr .size 16, ? back:
/// [root-id, token-result]]`. The same messages in TS, Go and Rust (11.1).
pub fn invite_args(args: &[Value]) -> Result<(Vec<u8>, Option<InviteBack>), CallError> {
    if args.is_empty() || args.len() > 2 {
        return Err(bad("[code, ? back]"));
    }
    let limit = if args.len() > 1 {
        INVITE_ARGS_BACK
    } else {
        INVITE_ARGS_MAX
    };
    if encode_value(&Value::Array(args.to_vec())).map_or(true, |b| b.len() > limit) {
        return Err(bad("arguments too large"));
    }
    let code = match &args[0] {
        Value::Bytes(b) if b.len() == INVITE_CODE_LEN => b.clone(),
        _ => return Err(bad(&format!("code must be {INVITE_CODE_LEN} bytes"))),
    };
    let back = match args.get(1) {
        None => None,
        Some(Value::Array(x)) if x.len() == 2 => match (&x[0], bundle_from_value(&x[1])) {
            (Value::Bytes(root_id), Some(bundle)) => Some(InviteBack {
                root_id: root_id.clone(),
                bundle,
            }),
            _ => return Err(bad("back must be [root-id, token-result]")),
        },
        Some(_) => return Err(bad("back must be [root-id, token-result]")),
    };
    Ok((code, back))
}

// ---------------------------------------------------------------------------
// Confirmation (EL14, step 4c.5)

/// How long `$invite` waits for a human (PLANUNG IC2): it ends before the rest of 120 s.
pub const INVITE_CONFIRM_WAIT: std::time::Duration = std::time::Duration::from_secs(110);

/// A redemption waiting for confirmation (`admin.invites.pending`, `on_invite`).
#[derive(Clone, Debug)]
pub struct InvitePending {
    pub id: String,
    pub peer: PeerId,
    pub label: Option<String>,
    pub groups: Vec<String>,
    pub sas: u32,
    /// Time in ms.
    pub since: i64,
}

/// Item of `admin.invites.pending`; `end` (ms) only in the live stream, when it is decided
/// or over.
pub fn invite_pending_value(p: &InvitePending, end: Option<i64>) -> Value {
    let mut m = vec![
        (t("id"), t(&p.id)),
        (t("peer"), Value::Bytes(p.peer.0.clone())),
        (t("label"), text_or_null(&p.label)),
        (
            t("groups"),
            Value::Array(p.groups.iter().map(|g| t(g)).collect()),
        ),
        (t("sas"), t(&invite_sas_text(p.sas))),
        (t("since"), Value::Int(i128::from(p.since))),
    ];
    if let Some(e) = end {
        m.push((t("end"), Value::Int(i128::from(e))));
    }
    Value::Map(m)
}

type PendingWatcher = Arc<dyn Fn(&InvitePending, Option<i64>) + Send + Sync>;

#[derive(Default)]
struct WaitingInner {
    waiting: HashMap<String, (u64, InvitePending, tokio::sync::oneshot::Sender<bool>)>,
    watchers: Vec<(u64, PendingWatcher)>,
    next: u64,
}

/// The waiting redemptions of a node and who watches them (hook, live streams, `on_invite`).
#[derive(Default)]
pub struct InviteWaiting {
    inner: Mutex<WaitingInner>,
}

fn pending_key(id: &str, peer: &[u8]) -> String {
    format!("{id}/{}", hex(peer))
}

impl InviteWaiting {
    fn notify(&self, p: &InvitePending, end: Option<i64>) {
        let fs: Vec<PendingWatcher> = self
            .inner
            .lock()
            .unwrap()
            .watchers
            .iter()
            .map(|w| w.1.clone())
            .collect();
        for f in fs {
            f(p, end);
        }
    }

    /// Ends a wait; with `token` only that one. False if none waits.
    fn decide(&self, key: &str, token: Option<u64>, ok: bool) -> bool {
        let e = {
            let mut g = self.inner.lock().unwrap();
            match g.waiting.get(key) {
                Some(e) if token.is_none_or(|k| k == e.0) => g.waiting.remove(key),
                _ => None,
            }
        };
        let Some((_, p, tx)) = e else { return false };
        let _ = tx.send(ok);
        self.notify(&p, Some(now_ms()));
        true
    }

    /// Waits for a decision on `p`, at most `d`; without one it is a refusal.
    async fn wait(&self, p: InvitePending, d: std::time::Duration) -> bool {
        struct Gone<'a>(&'a InviteWaiting, String, u64);
        impl Drop for Gone<'_> {
            fn drop(&mut self) {
                self.0.decide(&self.1, Some(self.2), false);
            }
        }
        let key = pending_key(&p.id, &p.peer.0);
        // a second redemption of the same peer replaces the first
        self.decide(&key, None, false);
        let (tx, mut rx) = tokio::sync::oneshot::channel();
        let token = {
            let mut g = self.inner.lock().unwrap();
            let k = g.next;
            g.next += 1;
            g.waiting.insert(key.clone(), (k, p.clone(), tx));
            k
        };
        let _gone = Gone(self, key.clone(), token);
        self.notify(&p, None);
        match tokio::time::timeout(d, &mut rx).await {
            Ok(r) => r.unwrap_or(false),
            Err(_) => {
                self.decide(&key, Some(token), false);
                rx.await.unwrap_or(false)
            }
        }
    }

    /// The waiting redemptions, oldest first.
    pub fn list(&self) -> Vec<InvitePending> {
        let mut out: Vec<InvitePending> = self
            .inner
            .lock()
            .unwrap()
            .waiting
            .values()
            .map(|e| e.1.clone())
            .collect();
        out.sort_by_key(|p| p.since);
        out
    }

    /// Calls `f` for every redemption that starts waiting (`None`) and when it is decided or
    /// over (time in ms); returns the waiting ones and the ID for `unwatch`.
    pub fn watch(&self, f: PendingWatcher) -> (Vec<InvitePending>, u64) {
        let list = self.list();
        let mut g = self.inner.lock().unwrap();
        let id = g.next;
        g.next += 1;
        g.watchers.push((id, f));
        (list, id)
    }

    pub fn unwatch(&self, id: u64) {
        self.inner.lock().unwrap().watchers.retain(|w| w.0 != id);
    }
}

/// Decides a waiting redemption (`admin.invites.confirm`, `on_invite`); false if none waits.
pub fn confirm_invite(w: &InviteWaiting, id: &str, peer: &[u8], ok: bool) -> bool {
    w.decide(&pending_key(id, peer), None, ok)
}

/// `admin.invites.pending [live]` (EL21): waiting redemptions; with live, new and ended ones
/// follow.
fn pending_method(w: Arc<InviteWaiting>, id: u64) -> ServiceMethod {
    ServiceMethod {
        name: "admin.invites.pending".into(),
        id,
        handler: stream_handler(KIND_OUTPUT, move |c: Call, _i: Input, o: Output| {
            let w = w.clone();
            async move {
                if c.args.len() != 1 {
                    return Err(bad("[live]"));
                }
                let Value::Bool(live) = c.args[0] else {
                    return Err(bad("live must be bool"));
                };
                let f = Arc::new(Feed::default());
                let (now, wid) = if live {
                    let f = f.clone();
                    let (now, wid) = w.watch(Arc::new(move |p, end| {
                        feed_push(&f, invite_pending_value(p, end))
                    }));
                    (now, Some(wid))
                } else {
                    (w.list(), None)
                };
                let w2 = w.clone();
                let _guard = Unwatch(move || {
                    if let Some(id) = wid {
                        w2.unwatch(id);
                    }
                });
                for p in &now {
                    output_send(&o, invite_pending_value(p, None)).await?;
                }
                if !live {
                    return Ok(Value::Int(now.len() as i128));
                }
                follow(&f, &o).await
            }
        }),
        describe: crate::schema::admin_describe("admin.invites.pending"),
    }
}

/// `admin.invites.confirm [id, peer-id, ok]` (EL21).
fn confirm_method(w: Arc<InviteWaiting>, id: u64) -> ServiceMethod {
    ServiceMethod {
        name: "admin.invites.confirm".into(),
        id,
        handler: handler(move |c: Call| {
            let w = w.clone();
            async move {
                if c.args.len() != 3 {
                    return Err(bad("[id, peer-id, ok]"));
                }
                let id = match &c.args[0] {
                    Value::Text(s) if is_invite_id(s) => s.clone(),
                    _ => return Err(bad("id must be 16 lowercase hex characters")),
                };
                let Value::Bytes(peer) = &c.args[1] else {
                    return Err(bad("peer-id must be bstr"));
                };
                let Value::Bool(ok) = c.args[2] else {
                    return Err(bad("ok must be bool"));
                };
                if !confirm_invite(&w, &id, peer, ok) {
                    return Err(call_error(CODE_NOT_FOUND, Some("no waiting redemption")));
                }
                Ok(Value::Null)
            }
        }),
        describe: crate::schema::admin_describe("admin.invites.confirm"),
    }
}

/// What the invitation functions need of the node (shared handles).
#[derive(Clone)]
pub struct InviteShared {
    dir: PathBuf,
    path: PathBuf,
    root: Option<Root>,
    peer_id: PeerId,
    access: Arc<Access>,
    revocations: Arc<Mutex<RevocationStore>>,
    audit: Arc<Mutex<AuditLog>>,
    node: Arc<Mutex<NodeAdmin>>,
    lock: Arc<Mutex<()>>,
    app_key: String,
    waiting: Arc<InviteWaiting>,
}

/// The handles of a node for redeeming, revoking and privacy (EL18, EL19).
pub fn invite_shared(n: &NodeSetup) -> InviteShared {
    InviteShared {
        dir: n.path.parent().map(Path::to_path_buf).unwrap_or_default(),
        path: n.path.clone(),
        root: n.invite_root.clone(),
        peer_id: n.identity.peer_id.clone(),
        access: n.access.clone(),
        revocations: n.revocations.clone(),
        audit: n.audit.clone(),
        node: n.admin.clone(),
        lock: n.invite_lock.clone(),
        app_key: n.handshake.app_key.to_string(),
        waiting: n.invite_waiting.clone(),
    }
}

#[derive(Default)]
struct Brake {
    fails: HashMap<String, (Instant, u32)>,
    running: usize,
    minute: Option<Instant>,
    count: u32,
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

/// The handler of `$invite` for a node with `invite` (EL9–EL11, EL13–EL15, EL19): order
/// arguments, brake, code hash, expiry, uses, `back`, confirmation, issue. The same peer
/// gets its token again without a new use while the record exists. Records change under the
/// node's invitation lock, so of two redemptions with `uses: 1` exactly one wins; the wait
/// for a human runs outside, and after it the record is checked again.
pub fn create_invite_hook(n: &NodeSetup) -> InviteHook {
    create_invite_hook_with(n, INVITE_CONFIRM_WAIT)
}

/// Like `create_invite_hook` with another wait for the confirmation (tests).
pub fn create_invite_hook_with(n: &NodeSetup, wait: std::time::Duration) -> InviteHook {
    let x = invite_shared(n);
    let brake = Arc::new(Mutex::new(Brake::default()));
    Arc::new(move |q: InviteQuery| {
        let (x, brake) = (x.clone(), brake.clone());
        Box::pin(async move { redeem(&x, &brake, &q, wait).await })
    })
}

/// Ends a running redemption in the brake, also when the call is aborted.
struct Running<'a>(&'a Mutex<Brake>);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap().running -= 1;
    }
}

enum Step {
    Done((Value, TokenBundle)),
    Wait(InvitePending),
}

async fn redeem(
    x: &InviteShared,
    brake: &Mutex<Brake>,
    q: &InviteQuery,
    wait: std::time::Duration,
) -> Result<(Value, TokenBundle), CallError> {
    let (code, back) = invite_args(&q.args)?;
    let log = |d: &str| {
        audit(
            &mut x.audit.lock().unwrap(),
            "invite",
            Some(&q.peer.0),
            None,
            d,
            now_ms(),
        );
    };
    let t = Instant::now();
    {
        let mut b = brake.lock().unwrap();
        if b.fails
            .get(&q.from)
            .is_some_and(|f| t.duration_since(f.0) >= INVITE_WINDOW)
        {
            b.fails.remove(&q.from);
        }
        if b.minute
            .is_none_or(|m| t.duration_since(m) >= std::time::Duration::from_secs(60))
        {
            b.minute = Some(t);
            b.count = 0;
        }
        let failed = b.fails.get(&q.from).map_or(0, |f| f.1);
        if failed >= INVITE_FAILURES
            || b.running >= INVITE_CONCURRENT
            || b.count >= INVITE_PER_MINUTE
        {
            drop(b);
            log("rate");
            return Err(call_error(CODE_TOO_MANY, Some(INVITE_TOO_MANY)));
        }
        b.count += 1;
        b.running += 1;
    }
    let _running = Running(brake);
    let refuse = |reason: String| {
        let mut b = brake.lock().unwrap();
        b.fails.entry(q.from.clone()).or_insert((t, 0)).1 += 1;
        drop(b);
        log(&reason);
        call_error(CODE_FORBIDDEN, Some(INVITE_REFUSED))
    };
    let declined = || refuse(format!("declined {}", hex(&invite_code_hash(&code)[..8])));
    let first = redeem_record(x, q, &code, back.as_ref(), false, &log, &refuse)?;
    let p = match first {
        Step::Done(v) => return Ok(v),
        Step::Wait(p) => p,
    };
    if !x.waiting.wait(p, wait).await {
        return Err(declined());
    }
    match redeem_record(x, q, &code, back.as_ref(), true, &log, &refuse)? {
        Step::Done(v) => Ok(v),
        Step::Wait(_) => Err(declined()),
    }
}

/// Checks `back` like `admin.tokens.put` with a root ID (EL15, EL16): holder = A.
fn check_back(x: &InviteShared, b: &InviteBack) -> Result<(), CallError> {
    let r = check_foreign_token(
        &x.access.authorizer.lock().unwrap(),
        &b.root_id,
        &x.peer_id.0,
        &b.bundle,
    );
    if r != AddResult::Ok {
        return Err(bad(&format!("back rejected: {}", r.code())));
    }
    Ok(())
}

/// Keeps the checked counter-token in `held/` with `.root` (EL15).
fn keep_back(x: &InviteShared, b: &InviteBack) -> Result<(), CallError> {
    check_back(x, b)?;
    keep_foreign_token(&x.path, &mut x.node.lock().unwrap(), &b.root_id, &b.bundle)
        .map(|_| ())
        .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))
}

fn redeem_record(
    x: &InviteShared,
    q: &InviteQuery,
    code: &[u8],
    back: Option<&InviteBack>,
    confirmed: bool,
    log: &dyn Fn(&str),
    refuse: &dyn Fn(String) -> CallError,
) -> Result<Step, CallError> {
    let hash = invite_code_hash(code);
    let id = hex(&hash[..8]);
    let _g = x.lock.lock().unwrap();
    let rec = std::fs::read(x.dir.join(INVITE_DIR).join(&id))
        .ok()
        .and_then(|b| decode_invite_record(&b))
        .filter(|r| ct_eq(&r.code_hash, &hash));
    let Some(mut r) = rec else {
        return Err(refuse("unknown".into()));
    };
    let Some(root) = &x.root else {
        return Err(refuse("unknown".into()));
    };
    let now = now_s();
    let result = |token: &[u8], seal: &Option<Vec<u8>>| {
        let b = TokenBundle {
            token: token.to_vec(),
            seal: seal.clone(),
            root_pq_key: seal
                .as_ref()
                .and(root.mldsa.as_ref())
                .map(|m| m.public_key.clone()),
        };
        Step::Done((
            Value::Array(vec![Value::Bytes(root.root_id.clone()), bundle_value(&b)]),
            b,
        ))
    };
    // without the bit mutual, back is ignored (EL15)
    let back = back.filter(|_| r.flags & INVITE_MUTUAL != 0);
    if let Some(d) = r
        .redeemed
        .iter()
        .find(|d| d.peer == q.peer.0 && d.until > now && !d.tokens.is_empty())
    {
        if let Some(b) = back {
            keep_back(x, b)?;
        }
        log(&format!("ok {id}"));
        let (tk, sl) = d.tokens.last().unwrap();
        return Ok(result(tk, sl));
    }
    if r.expires <= now {
        return Err(refuse(format!("expired {id}")));
    }
    if r.uses == 0 {
        return Err(refuse(format!("used {id}")));
    }
    if let Some(b) = back {
        check_back(x, b)?;
    }
    if r.flags & INVITE_CONFIRM != 0 && !confirmed {
        return Ok(Step::Wait(InvitePending {
            id,
            peer: q.peer.clone(),
            label: r.label.clone(),
            groups: r.groups.clone(),
            sas: invite_sas(code, &x.peer_id, &q.peer),
            since: now_ms(),
        }));
    }
    let g = InviteGrant {
        holder: q.peer.0.clone(),
        groups: r.groups.clone(),
        node: (!r.anywhere).then(|| x.peer_id.0.clone()),
        valid_s: r.valid_s,
    };
    let b = issue_invite_token(root, &g, now)
        .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
    r.uses -= 1;
    r.redeemed.push(InviteRedemption {
        peer: q.peer.0.clone(),
        time: now,
        sas: u64::from(invite_sas(code, &x.peer_id, &q.peer)),
        until: now + r.valid_s,
        tokens: vec![(b.token.clone(), b.seal.clone())],
    });
    save_invite_record(&x.dir, &r).map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
    if let Some(bk) = back {
        keep_back(x, bk)?;
    }
    log(&format!("ok {id}"));
    Ok(result(&b.token, &b.seal))
}

/// Revokes the tokens of the redemptions `which` of a record with the invitation root
/// (EL18): one entry per token (`seq` after the highest of the root, `until` = expiry of
/// the redemption), taken over at once, then the redemptions leave the record. Returns the
/// number of entries. Under the invitation lock.
fn revoke_redemptions(
    x: &InviteShared,
    r: &mut InviteRecord,
    which: &dyn Fn(&InviteRedemption) -> bool,
) -> Result<u64, CallError> {
    let Some(root) = &x.root else { return Ok(0) };
    // the store and the authorizer are never locked together
    let mut seq =
        revocations_since(&x.revocations.lock().unwrap(), &root.root_id, 0).map_or(0, |(_, m)| m);
    let mut count = 0;
    for d in r.redeemed.iter().filter(|d| which(d)) {
        for (token, _) in &d.tokens {
            let Some(id0) = token_revocation_ids(token)
                .ok()
                .and_then(|ids| ids.into_iter().next())
            else {
                continue;
            };
            seq += 1;
            let entry = sign_revocation(root, seq, &id0, d.until)
                .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
            let added = add_revocation(&mut x.revocations.lock().unwrap(), &entry, now_s() as i64);
            if let (RevocationResult::Ok, Some(rev)) = added {
                revoke(
                    &mut x.access.authorizer.lock().unwrap(),
                    &[rev.revocation_id],
                );
            }
            count += 1;
        }
    }
    r.redeemed.retain(|d| !which(d));
    Ok(count)
}

/// Writes the record back, or deletes it when it is done (EL19).
fn store_invite_record(dir: &Path, r: &InviteRecord) -> Result<(), CallError> {
    let res = if invite_record_done(r, now_s()) {
        match std::fs::remove_file(dir.join(INVITE_DIR).join(r.id())) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            x => x,
        }
    } else {
        save_invite_record(dir, r)
    };
    res.map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))
}

/// The peer's redemptions for `admin.privacy.export` (EL19): `{id, label, time, until, sas}`.
pub fn invite_redemptions_of(x: &InviteShared, peer: &[u8]) -> Value {
    let _g = x.lock.lock().unwrap();
    let mut out = Vec::new();
    for r in load_invite_records(&x.dir) {
        for d in r.redeemed.iter().filter(|d| d.peer == peer) {
            out.push(Value::Map(vec![
                (t("id"), t(&r.id())),
                (t("label"), text_or_null(&r.label)),
                (t("time"), int(d.time)),
                (t("until"), int(d.until)),
                (t("sas"), t(&invite_sas_text(d.sas as u32))),
            ]));
        }
    }
    Value::Array(out)
}

/// Deletion for `admin.privacy.delete` (EL19): the peer's redemptions leave the records,
/// their tokens are revoked first. Returns the number of redemptions.
pub fn forget_invite_redemptions(x: &InviteShared, peer: &[u8]) -> Result<u64, CallError> {
    let _g = x.lock.lock().unwrap();
    let mut found = 0;
    let of = |d: &InviteRedemption| d.peer == peer;
    for mut r in load_invite_records(&x.dir) {
        let k = r.redeemed.iter().filter(|d| of(d)).count() as u64;
        if k == 0 {
            continue;
        }
        found += k;
        revoke_redemptions(x, &mut r, &of)?;
        store_invite_record(&x.dir, &r)?;
    }
    Ok(found)
}

// ---------------------------------------------------------------------------
// Accepting at B (EL16, step 4c.4)

/// What `accept_invite` gives back; `conn` is the connection to A, where B is admitted.
/// `sas` is the comparison number (EL14), `back` whether A got a counter-token (EL15).
pub struct InviteAccepted {
    pub conn: RpcConn,
    pub peer: PeerId,
    pub root_id: Vec<u8>,
    pub token_ref: Vec<u8>,
    pub bundle: TokenBundle,
    pub sas: u32,
    pub back: bool,
}

/// Dials a peer with the node's identity and tokens (D4).
pub type InviteDial = Arc<
    dyn Fn(
            PeerId,
            Vec<Vec<u8>>,
        )
            -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<RpcConn, String>> + Send>>
        + Send
        + Sync,
>;

/// Checks the groups of the counter-token: names from the own `invite.groups` (EL15).
fn back_groups_arg(n: &NodeSetup, groups: &[String]) -> Result<(), CallError> {
    let (Some(cfg), Some(_)) = (&n.invite, &n.invite_root) else {
        return Err(bad("invitations are off (no invite in node.json)"));
    };
    if groups.is_empty() || groups.len() > MAX_INVITE_GROUPS {
        return Err(bad(&format!(
            "back-groups: 1 to {MAX_INVITE_GROUPS} groups"
        )));
    }
    for (i, g) in groups.iter().enumerate() {
        if groups.iter().position(|x| x == g) != Some(i) {
            return Err(bad(&format!("back-groups[{i}]: duplicate")));
        }
        if !cfg.groups.contains(g) {
            return Err(bad(&format!("back-groups[{i}]: scope")));
        }
    }
    Ok(())
}

/// The counter-token for A (EL15, PLANUNG IC4): issued with the own invitation root, kept
/// in a record of its own in `invites/` (bit mutual, no uses, the code never shown), so that
/// `admin.invites.ls`, `.revoke` and privacy see it. A still valid one with the same groups
/// is used again. Under the invitation lock; returns the record and whether it is new.
fn back_token(
    x: &InviteShared,
    a: &PeerId,
    groups: &[String],
    sas: u32,
) -> Result<(InviteRecord, bool), CallError> {
    let internal = |e: String| call_error(CODE_INTERNAL, Some(&e));
    let now = now_s();
    for r in load_invite_records(&x.dir) {
        if r.flags == INVITE_MUTUAL
            && r.uses == 0
            && r.groups == groups
            && r.redeemed
                .iter()
                .any(|d| d.peer == a.0 && d.until > now && !d.tokens.is_empty())
        {
            return Ok((r, false));
        }
    }
    let root = x
        .root
        .as_ref()
        .ok_or_else(|| internal("no invitation root".into()))?;
    let mut code = [0u8; INVITE_CODE_LEN];
    getrandom::fill(&mut code).map_err(|e| internal(e.to_string()))?;
    let valid_s = INVITE_VALID_S.0;
    let g = InviteGrant {
        holder: a.0.clone(),
        groups: groups.to_vec(),
        node: Some(x.peer_id.0.clone()),
        valid_s,
    };
    let b = issue_invite_token(root, &g, now).map_err(|e| internal(e.to_string()))?;
    let r = InviteRecord {
        code_hash: invite_code_hash(&code).to_vec(),
        groups: groups.to_vec(),
        uses: 0,
        expires: now,
        valid_s,
        flags: INVITE_MUTUAL,
        anywhere: false,
        created: now,
        label: None,
        net: None,
        redeemed: vec![InviteRedemption {
            peer: a.0.clone(),
            time: now,
            sas: u64::from(sas),
            until: now + valid_s,
            tokens: vec![(b.token, b.seal)],
        }],
    };
    save_invite_record(&x.dir, &r).map_err(|e| internal(e.to_string()))?;
    Ok((r, true))
}

/// The counter-token of the record for A, with the root-pq-key in profile `pq`.
fn back_bundle(x: &InviteShared, r: &InviteRecord, a: &PeerId) -> TokenBundle {
    let (token, seal) = r
        .redeemed
        .iter()
        .find(|d| d.peer == a.0)
        .and_then(|d| d.tokens.last().cloned())
        .unwrap_or_default();
    let root_pq_key = seal
        .as_ref()
        .and(x.root.as_ref().and_then(|r| r.mldsa.as_ref()))
        .map(|m| m.public_key.clone());
    TokenBundle {
        token,
        seal,
        root_pq_key,
    }
}

/// Accepts an invitation (EL9, EL14–EL16): dials A, calls `$invite` with the code (with the
/// bit mutual and `back_groups` also with a counter-token), checks the token (precheck,
/// signature with the key from the root ID, seal in profile `pq`, holder = own peer ID) and
/// keeps it in `held/` with `held/<token-ref>.root`. Errors of A come back unchanged (`403
/// invite`, `429`, `404`); then a new counter-token is revoked again.
pub async fn accept_invite_with(
    n: &NodeSetup,
    dial: &InviteDial,
    text: &str,
    back_groups: Option<Vec<String>>,
) -> Result<InviteAccepted, CallError> {
    let x = invite_shared(n);
    let inv = parse_invite(text).map_err(|e| bad(&e.to_string()))?;
    if inv.net.as_ref().is_some_and(|k| *k != x.app_key) {
        return Err(bad("invitation for another network"));
    }
    if let Some(g) = &back_groups {
        back_groups_arg(n, g)?;
    }
    let sas = invite_sas(&inv.code, &inv.peer_id, &x.peer_id);
    let conn = dial(inv.peer_id.clone(), inv.addrs.clone())
        .await
        .map_err(|_| call_error(CODE_UNREACHABLE, Some("inviting node unreachable")))?;
    let mut args = vec![Value::Bytes(inv.code.clone())];
    let mut back = None;
    if let Some(g) = back_groups.filter(|_| inv.flags & INVITE_MUTUAL != 0) {
        let (r, fresh) = {
            let _g = x.lock.lock().unwrap();
            back_token(&x, &inv.peer_id, &g, sas)?
        };
        let root_id = x
            .root
            .as_ref()
            .map(|r| r.root_id.clone())
            .unwrap_or_default();
        args.push(Value::Array(vec![
            Value::Bytes(root_id),
            bundle_value(&back_bundle(&x, &r, &inv.peer_id)),
        ]));
        back = Some((r, fresh));
    }
    let v = match invoke(&conn, METHOD_INVITE, args).await {
        Ok(v) => v,
        Err(e) => {
            if let Some((mut r, true)) = back {
                let _g = x.lock.lock().unwrap();
                if revoke_redemptions(&x, &mut r, &|_| true).is_ok() {
                    let _ = store_invite_record(&x.dir, &r);
                }
            }
            return Err(e);
        }
    };
    let bad_answer = || call_error(CODE_INTERNAL, Some("invalid answer to $invite"));
    let Value::Array(a) = v else {
        return Err(bad_answer());
    };
    if a.len() < 2 || a.len() > 3 {
        return Err(bad_answer());
    }
    let Value::Bytes(root_id) = &a[0] else {
        return Err(bad_answer());
    };
    if crate::roots::parse_root_id(root_id).is_none() {
        return Err(bad_answer());
    }
    let b = bundle_from_value(&a[1]).ok_or_else(bad_answer)?;
    let r = check_foreign_token(
        &x.access.authorizer.lock().unwrap(),
        root_id,
        &x.peer_id.0,
        &b,
    );
    if r != AddResult::Ok {
        return Err(call_error(
            CODE_INTERNAL,
            Some(&format!("token of the invitation rejected: {}", r.code())),
        ));
    }
    let token_ref = keep_foreign_token(&x.path, &mut x.node.lock().unwrap(), root_id, &b)
        .and_then(|r| crate::node::save_held_from(&x.path, &r, &inv.peer_id, now_s()).map(|_| r))
        .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
    if let Some((r, _)) = &back {
        // A may call at once: the counter-token counts as presented by A (EL15, IC4)
        let bb = back_bundle(&x, r, &inv.peer_id);
        let added = add_token(
            &mut x.access.authorizer.lock().unwrap(),
            &inv.peer_id.0,
            &bb,
        );
        if added == AddResult::Ok {
            let _ = store_put(&mut x.access.store.lock().unwrap(), &bb);
        }
        admit_if_tokens(&conn);
    }
    Ok(InviteAccepted {
        conn,
        peer: inv.peer_id,
        root_id: root_id.clone(),
        token_ref,
        bundle: b,
        sas,
        back: back.is_some(),
    })
}

// ---------------------------------------------------------------------------
// Renewing (EL17, step 4c.6)

/// `node.invite.renew` (PLANUNG EL17, IR1).
pub const INVITE_RENEW: &str = "node.invite.renew";
/// Its ID (EL21).
pub const METHOD_INVITE_RENEW: u64 = 66;
/// At most one attempt per token and hour at B (EL17).
pub const INVITE_RENEW_RETRY: std::time::Duration = std::time::Duration::from_secs(3600);
/// How often a running node looks for due tokens.
pub const INVITE_RENEW_CHECK: std::time::Duration = std::time::Duration::from_secs(600);

/// Methods every admitted peer may call without a right: `node.nat.*` (13.2) and
/// `node.invite.renew` (EL17).
pub fn is_free_method(name: &str) -> bool {
    crate::nat::is_nat_method(name) || name == INVITE_RENEW
}

/// Is `until − now` at most a third of `valid_s` (EL17)?
fn invite_renew_due(until: u64, valid_s: u64, now: u64) -> bool {
    until <= now || (until - now).saturating_mul(3) <= valid_s
}

fn renew_describe() -> Value {
    crate::schema::json_value(&serde_json::json!({
        "desc": "renews the caller's token of an invitation in the last third of its validity (EL17)",
        "args": {"t": "tuple", "elems": [{"t": "bytes", "opt": true, "desc": "token-ref"}]},
        "result": {"t": "tuple", "elems": [{"t": "bytes", "desc": "root-id"}, {"t": "array", "desc": "token-result"}]}
    }))
}

/// `node.invite.renew [? token-ref]` (EL17, PLANUNG IR1–IR4): for every admitted peer
/// without a right, only on nodes with `invite`. The caller needs a redemption in a record
/// that is not over, with the given token (or, without `token-ref`, the due one that ends
/// first), and at most a third of `valid-s` left; otherwise `403` (`no redemption`, `not
/// due`). The new token has the same groups and checks and a new expiry; the redemption
/// keeps it and the one before (older ones are over), so a revocation hits both. Like
/// `$invite`, the new token counts as presented.
pub fn invite_renew_method(n: &NodeSetup, id: u64) -> ServiceMethod {
    let x = invite_shared(n);
    ServiceMethod {
        name: INVITE_RENEW.into(),
        id,
        handler: handler(move |c: Call| {
            let x = x.clone();
            async move { renew(&x, &c) }
        }),
        describe: Some(renew_describe()),
    }
}

fn renew(x: &InviteShared, c: &Call) -> Result<Value, CallError> {
    let wrong = || call_error(CODE_BAD_REQUEST, Some("[? token-ref]"));
    let token_ref = match c.args.as_slice() {
        [] => None,
        [Value::Bytes(r)] if r.len() == 16 => Some(r.clone()),
        _ => return Err(wrong()),
    };
    let none = || call_error(CODE_FORBIDDEN, Some("no redemption"));
    let (Some(peer), Some(root)) = (&c.peer, &x.root) else {
        return Err(none());
    };
    let b = {
        let _g = x.lock.lock().unwrap();
        let now = now_s();
        let mine = |r: &InviteRecord| {
            r.redeemed.iter().position(|d| {
                d.peer == peer.0
                    && d.until > now
                    && !d.tokens.is_empty()
                    && token_ref.as_ref().is_none_or(|w| {
                        d.tokens
                            .iter()
                            .any(|(t, _)| crate::authorizer::token_ref(t) == *w)
                    })
            })
        };
        // without token-ref: the due redemption that ends first, else any (then 403 not due)
        let best = load_invite_records(&x.dir)
            .into_iter()
            .filter_map(|r| mine(&r).map(|i| (r, i)))
            .min_by_key(|(r, i)| {
                let d = &r.redeemed[*i];
                (!invite_renew_due(d.until, r.valid_s, now), d.until)
            });
        let Some((mut r, i)) = best else {
            return Err(none());
        };
        let d = &r.redeemed[i];
        if !invite_renew_due(d.until, r.valid_s, now) {
            return Err(call_error(CODE_FORBIDDEN, Some("not due")));
        }
        let g = InviteGrant {
            holder: peer.0.clone(),
            groups: r.groups.clone(),
            node: (!r.anywhere).then(|| x.peer_id.0.clone()),
            valid_s: r.valid_s,
        };
        let b = issue_invite_token(root, &g, now)
            .map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
        let valid_s = r.valid_s;
        let d = &mut r.redeemed[i];
        let last = d.tokens.pop().unwrap();
        d.tokens = vec![last, (b.token.clone(), b.seal.clone())];
        d.until = now + valid_s;
        store_invite_record(&x.dir, &r)?;
        audit(
            &mut x.audit.lock().unwrap(),
            "invite",
            Some(&peer.0),
            None,
            &format!("renew {}", r.id()),
            now_ms(),
        );
        TokenBundle {
            token: b.token,
            root_pq_key: b
                .seal
                .as_ref()
                .and(root.mldsa.as_ref())
                .map(|m| m.public_key.clone()),
            seal: b.seal,
        }
    };
    if add_token(&mut x.access.authorizer.lock().unwrap(), &peer.0, &b) == AddResult::Ok {
        let _ = store_put(&mut x.access.store.lock().unwrap(), &b);
    }
    Ok(Value::Array(vec![
        Value::Bytes(root.root_id.clone()),
        bundle_value(&b),
    ]))
}

/// Renews own tokens of invitations at B (EL17, PLANUNG IR5, IR6): every token in `held/`
/// with `held/<ref>.from` (the inviting node and when the token came) whose remaining time
/// is at most a third of the time it had, if a connection to that node is in `conns`; at
/// most once per hour per token (`attempts`). The new token replaces the old one in
/// `held/`. `now` in seconds. Returns how many were renewed.
pub async fn renew_held_invites(
    n: &NodeSetup,
    conns: &[RpcConn],
    attempts: &Mutex<HashMap<Vec<u8>, u64>>,
    now: u64,
) -> usize {
    let x = invite_shared(n);
    let held = x.node.lock().unwrap().held.clone();
    let mut renewed = 0;
    for b in held {
        let r = crate::authorizer::token_ref(&b.token);
        let (Some((from, at)), Some(root_id)) = (
            crate::node::load_held_from(&x.path, &r),
            crate::node::load_held_root(&x.path, &r),
        ) else {
            continue;
        };
        let Some(e) = crate::issue::inspect_token(&b.token, &root_id)
            .ok()
            .as_ref()
            .and_then(crate::issue::token_expiry)
            .and_then(|e| u64::try_from(e).ok())
        else {
            continue;
        };
        if e <= now || e < at || !invite_renew_due(e, e - at, now) {
            continue;
        }
        if attempts
            .lock()
            .unwrap()
            .get(&r)
            .is_some_and(|t| now.saturating_sub(*t) < INVITE_RENEW_RETRY.as_secs())
        {
            continue;
        }
        let Some(conn) = conns
            .iter()
            .find(|c| c.peer.as_ref() == Some(&from) && !crate::rpc::rpc_closed(c))
        else {
            continue;
        };
        attempts.lock().unwrap().insert(r.clone(), now);
        let call = invoke(conn, METHOD_INVITE_RENEW, vec![Value::Bytes(r.clone())]);
        let Ok(Ok(Value::Array(a))) =
            tokio::time::timeout(std::time::Duration::from_secs(10), call).await
        else {
            continue; // refused or gone: again in an hour at the earliest
        };
        let (Some(Value::Bytes(got)), Some(nb)) = (a.first(), a.get(1).and_then(bundle_from_value))
        else {
            continue;
        };
        if a.len() != 2
            || *got != root_id
            || check_foreign_token(
                &x.access.authorizer.lock().unwrap(),
                &root_id,
                &x.peer_id.0,
                &nb,
            ) != AddResult::Ok
        {
            continue;
        }
        let kept = {
            let mut node = x.node.lock().unwrap();
            let kept = keep_foreign_token(&x.path, &mut node, &root_id, &nb)
                .and_then(|nr| crate::node::save_held_from(&x.path, &nr, &from, now));
            if kept.is_ok() {
                crate::node::remove_held(&x.path, &mut node, &r);
            }
            kept
        };
        if kept.is_ok() {
            attempts.lock().unwrap().remove(&r);
            renewed += 1;
        }
    }
    renewed
}
