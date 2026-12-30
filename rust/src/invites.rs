//! Invitations at the inviting node A (PLANUNG 68, step 4c.3): the invitation root in
//! `invites/root.seed` (EL2), records in `invites/<id>` (EL5), tokens of the invitation
//! root (EL13) and `admin.invites.ls/create/remove/root` (EL21). Same formats as
//! `js/src/invites.ts` and `go/invites.go` (`vectors/invite.json`).

use crate::authorizer::{TokenBundle, datalog_time};
use crate::config::{is_name, parse_seed_file};
use crate::identity::{Profile, parse_peer_id};
use crate::issue::{IssueError, Root, create_root, issue_code};
use crate::rpc::{CODE_BAD_REQUEST, CallError, call_error};
use std::path::Path;

pub use crate::invite_accept::*;
pub use crate::invite_admin::*;
pub use crate::invite_confirm::*;
pub use crate::invite_create::*;
pub use crate::invite_devices::*;
pub use crate::invite_records::*;
pub use crate::invite_redeem::*;
pub use crate::invite_regroup::*;
pub use crate::invite_renew::*;

/// Folder of the invitation root and the records next to node.json.
pub const INVITE_DIR: &str = "invites";
/// Seed of the invitation root in `INVITE_DIR` (EL2).
pub const INVITE_ROOT_FILE: &str = "root.seed";
/// Groups of one invitation, its redemptions and the bytes of its local note (EL5, EL19).
pub const MAX_INVITE_GROUPS: usize = 4;
/// Most redemptions one invitation may allow (default 1).
pub const MAX_INVITE_USES: u64 = 100;
/// Longest local note of an invitation, in bytes.
pub const MAX_INVITE_LABEL: usize = 64;
/// Default, minimum and maximum time until an invitation expires, in seconds (EL5).
pub const INVITE_EXPIRES_S: (u64, u64, u64) = (86_400, 60, 30 * 86_400);
/// Default, minimum and maximum validity of the tokens of a redemption, in seconds (EL5).
pub const INVITE_VALID_S: (u64, u64, u64) = (90 * 86_400, 3_600, 90 * 86_400);

pub(crate) fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Reads what [`hex`] writes.
pub(crate) fn from_hex(s: &str) -> Option<Vec<u8>> {
    let digits = s.len().is_multiple_of(2) && s.bytes().all(|b| b.is_ascii_hexdigit());
    let byte = |i: usize| u8::from_str_radix(&s[i..i + 2], 16).ok();
    digits.then(|| (0..s.len()).step_by(2).filter_map(byte).collect())
}

pub(crate) fn bad(msg: &str) -> CallError {
    call_error(CODE_BAD_REQUEST, Some(msg))
}

pub(crate) fn group_name(s: &str) -> bool {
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
    /// Renewed for these own devices: on the word of each of them the token rests (EL24, PLANUNG IW1).
    pub via: Vec<Vec<u8>>,
}

fn issue_err(code: &'static str, message: impl Into<String>) -> IssueError {
    IssueError {
        code,
        message: message.into(),
    }
}

/// Authority block of an invitation token (EL13): holder, one group fact per group, the validity
/// and `via` for the renewal at another own device (EL24), the expiry and (without anywhere) the
/// node check, in this order.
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
    lines.push(format!("valid_s({});", g.valid_s));
    for v in &g.via {
        let v = parse_peer_id(v).map_err(|e| issue_err("peer-id", e.to_string()))?;
        lines.push(format!("via(hex:{});", hex(&v.0)));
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
