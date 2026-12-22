//! Invitations at the inviting node A (PLANUNG 68, step 4c.3): the invitation root in
//! `invites/root.seed` (EL2), records in `invites/<id>` (EL5), tokens of the invitation
//! root (EL13) and `admin.invites.ls/create/remove/root` (EL21). Same formats as
//! `js/src/invites.ts` and `go/invites.go` (`vectors/invite.json`).

use crate::admin::AdminState;
use crate::authorizer::{TokenBundle, datalog_time};
use crate::cbor::{Value, decode_value, encode_value};
use crate::config::{InviteConfig, is_name, parse_seed_file};
use crate::identity::{Profile, parse_peer_id};
use crate::invite::{
    INVITE_CODE_LEN, INVITE_CONFIRM, INVITE_DEVICE, INVITE_MUTUAL, Invite, MAX_INVITE_CHARS,
    fit_invite, invite_code_hash, invite_sas_text,
};
use crate::issue::{IssueError, Root, create_root, issue_code};
use crate::multiaddr::parse_multiaddr;
use crate::node::{NodeSetup, write_atomic};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_INTERNAL, CODE_NOT_FOUND, Call, CallError, ServiceMethod, call_error,
    handler,
};
use std::path::{Path, PathBuf};
use std::sync::Arc;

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
    pub ls: u64,
    pub create: u64,
    pub remove: u64,
    pub root: u64,
}

/// The IDs from PLANUNG EL21.
pub const ADMIN_INVITE_IDS: AdminInviteIds = AdminInviteIds {
    ls: 67,
    create: 68,
    remove: 69,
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
    lock: std::sync::Mutex<()>,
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

fn invites_remove(x: &Ctx, c: &Call) -> Result<Value, CallError> {
    args(c, 1, "[id]")?;
    let id = match &c.args[0] {
        Value::Text(s) if is_invite_id(s) => s.clone(),
        _ => return Err(bad("id must be 16 lowercase hex characters")),
    };
    let path = x.dir.join(INVITE_DIR).join(&id);
    let Ok(b) = std::fs::read(&path) else {
        return Err(call_error(CODE_NOT_FOUND, Some("unknown invitation")));
    };
    if let Some(r) = decode_invite_record(&b) {
        let now = now_s();
        if r.redeemed.iter().any(|x| x.until > now) {
            return Err(bad("redeemed: revoke it instead"));
        }
    }
    std::fs::remove_file(&path).map_err(|e| call_error(CODE_INTERNAL, Some(&e.to_string())))?;
    Ok(Value::Null)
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

/// `admin.invites.ls`, `.create`, `.remove` and `.root` of a node from node.json.
pub fn admin_invite_methods(
    n: &NodeSetup,
    s: &Arc<AdminState>,
    ids: AdminInviteIds,
) -> Vec<ServiceMethod> {
    let x = Arc::new(Ctx {
        dir: n.path.parent().map(Path::to_path_buf).unwrap_or_default(),
        config: n.invite.clone(),
        root: n.invite_root.clone(),
        peer_id: n.identity.peer_id.0.clone(),
        app_key: n.handshake.app_key.to_string(),
        admin: s.clone(),
        lock: std::sync::Mutex::new(()),
    });
    let method = |name: &str, id: u64, f: fn(&Ctx, &Call) -> Result<Value, CallError>| {
        let x = x.clone();
        ServiceMethod {
            name: name.into(),
            id,
            handler: handler(move |c: Call| {
                let x = x.clone();
                async move {
                    let _g = x.lock.lock().unwrap();
                    f(&x, &c)
                }
            }),
            describe: crate::schema::admin_describe(name),
        }
    };
    vec![
        method("admin.invites.ls", ids.ls, invites_ls),
        method("admin.invites.create", ids.create, invites_create),
        method("admin.invites.remove", ids.remove, invites_remove),
        method("admin.invites.root", ids.root, invites_root),
    ]
}
