//! Signing in the app (PLANUNG 61, step 5.3), without Tauri (testable): root file, tokens,
//! revocations and tickets with the library, like `alligator root|token|ticket`. The root key
//! only exists in this process: the passphrase comes in once to unlock and is never kept; an
//! unlocked root locks itself after [`IDLE`] without use. The UI gets JSON text only.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use alligator::authorizer::TokenBundle;
use alligator::config::load_node_config;
use alligator::identity::{
    Profile, create_identity, parse_peer_id_text, peer_id_profile, peer_id_text,
};
use alligator::issue::{
    DEFAULT_KDF, Grant, IssueError, MAX_TOKEN_DAYS, Restriction, Root, attenuate_token,
    create_revocation_log, create_root, decrypt_root_file, encrypt_root_file, inspect_token,
    issue_token, revocation_log_path, revoke_logged, token_expiry,
};
use alligator::multiaddr::{multiaddr_text, multiaddr_unspecified, parse_multiaddr};
use alligator::qr::{Ecc, QrError, qr_encode, qr_svg};
use alligator::renewals::{
    RENEWALS_FILE, RenewalChange, RenewalSigner, RenewalTrust, TakeResult, make_renewal, ring_keys,
    room_for_renewal, save_key_ring, take_renewal,
};
use alligator::roots::{
    parse_root_id_text, parse_token_text, root_id_profile, root_id_text, token_text, verify_seal,
};
use alligator::ticket::{Ticket, parse_ticket, ticket_text};
use serde_json::{Value as J, json};

use crate::admin::{AppError, app_error};
use crate::guard::{is_key_file, is_remote};
use crate::partner::{bundle_json, mandates_for};

/// An unlocked root locks itself after this long without use.
pub const IDLE: Duration = Duration::from_secs(15 * 60);
/// From this QR version on cameras struggle on screens (like the command).
const QR_LARGE: usize = 15;

/// Unlocked roots by the path of their file.
pub struct Keys {
    unlocked: Mutex<HashMap<PathBuf, (Root, Instant)>>,
}

pub fn create_keys() -> Keys {
    Keys {
        unlocked: Mutex::new(HashMap::new()),
    }
}

pub(crate) fn sign_error(e: IssueError) -> AppError {
    app_error("sign", &[("code", e.code), ("text", &e.message)])
}

pub(crate) fn io_error(path: &Path, e: std::io::Error) -> AppError {
    app_error(
        "fileUnreadable",
        &[
            ("path", &path.display().to_string()),
            ("text", &e.to_string()),
        ],
    )
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn profile_name(p: Profile) -> &'static str {
    match p {
        Profile::Pq => "pq",
        Profile::Classic => "classic",
    }
}

/// A value given directly or the content of a file (token, root ID, ticket).
pub(crate) fn text_or_file(s: &str) -> Result<String, AppError> {
    let t = s.trim();
    let p = Path::new(t);
    if !t.is_empty() && !is_key_file(p) && !is_remote(p) && p.is_file() {
        return std::fs::read_to_string(p)
            .map(|x| x.trim().to_string())
            .map_err(|e| io_error(p, e));
    }
    Ok(t.to_string())
}

/// Public data of a root: path, root ID, profile and in profile pq the ML-DSA public key
/// (hex), which a node needs to check the root's revocations (11.4).
fn root_info(path: &Path, root: &Root) -> J {
    json!({
        "path": path.display().to_string(),
        "rootId": root_id_text(&root.root_id),
        "profile": profile_name(root.profile),
        "pqKey": root.mldsa.as_ref().map(|m| m.public_key.iter().map(|b| format!("{b:02x}")).collect::<String>()),
    })
}

/// The `.id` file next to a root file.
pub(crate) fn id_path(path: &Path) -> PathBuf {
    let mut p = path.as_os_str().to_owned();
    p.push(".id");
    p.into()
}

/// Locks roots that were not used for [`IDLE`]. The app calls it regularly, so that no unlocked key
/// stays in memory while the web part sleeps (PLANUNG RA10).
pub fn expire(keys: &Keys) {
    keys.unlocked
        .lock()
        .unwrap()
        .retain(|_, (_, used)| used.elapsed() < IDLE);
}

/// The unlocked root of `path`; marks it as used.
pub(crate) fn unlocked(keys: &Keys, path: &str) -> Result<Root, AppError> {
    expire(keys);
    let mut g = keys.unlocked.lock().unwrap();
    let (root, used) = g
        .get_mut(Path::new(path.trim()))
        .ok_or_else(|| app_error("rootLocked", &[("path", path.trim())]))?;
    *used = Instant::now();
    Ok(root.clone())
}

/// Creates a root file (refuses an existing one), next to it `<file>.id`; the root is then
/// unlocked. The passphrase needs at least 12 characters (like the command).
pub fn root_init(
    keys: &Keys,
    path: &str,
    profile: &str,
    passphrase: &str,
) -> Result<String, AppError> {
    let path = PathBuf::from(path.trim());
    if path.as_os_str().is_empty() {
        return Err(app_error("pathMissing", &[]));
    }
    if path.exists() {
        return Err(app_error(
            "exists",
            &[("path", &path.display().to_string())],
        ));
    }
    if passphrase.chars().count() < 12 {
        return Err(app_error("passphraseShort", &[]));
    }
    let profile = if profile == "classic" {
        Profile::Classic
    } else {
        Profile::Pq
    };
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed)
        .map_err(|e| app_error("sign", &[("code", "random"), ("text", &e.to_string())]))?;
    let root = create_root(&seed, profile).map_err(sign_error)?;
    let file = encrypt_root_file(&root, passphrase, DEFAULT_KDF).map_err(sign_error)?;
    if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir).map_err(|e| io_error(dir, e))?;
    }
    crate::admin::write_secret(&path, &file).map_err(|e| io_error(&path, e))?;
    create_revocation_log(&path).map_err(sign_error)?;
    let id = id_path(&path);
    std::fs::write(&id, format!("{}\n", root_id_text(&root.root_id)))
        .map_err(|e| io_error(&id, e))?;
    let info = root_info(&path, &root);
    keys.unlocked
        .lock()
        .unwrap()
        .insert(path, (root, Instant::now()));
    Ok(info.to_string())
}

/// Unlocks a root file with its passphrase.
pub fn root_unlock(keys: &Keys, path: &str, passphrase: &str) -> Result<String, AppError> {
    let path = PathBuf::from(path.trim());
    if !path.is_file() {
        return Err(app_error(
            "rootFileMissing",
            &[("path", &path.display().to_string())],
        ));
    }
    let file = std::fs::read(&path).map_err(|e| io_error(&path, e))?;
    let root = decrypt_root_file(&file, passphrase).map_err(|e| match e.code {
        "root-passphrase" => app_error("passphraseWrong", &[]),
        _ => sign_error(e),
    })?;
    let info = root_info(&path, &root);
    keys.unlocked
        .lock()
        .unwrap()
        .insert(path, (root, Instant::now()));
    Ok(info.to_string())
}

/// Files next to a root file that belong to it: `<file>.id`, `<file>.revocations`, `<file>.allowed` (what
/// `alligator allow` issued) and `<file>.mandates` (mandates for partners, SPEC 11.3).
const ROOT_EXTRA: [&str; 4] = [".id", ".revocations", ".allowed", ".mandates"];

/// Copies a root file with the files that belong to it into `dir` (created if missing) without a
/// passphrase: the file stays encrypted. Refuses to overwrite; reads every copy back and compares
/// it. Returns the folder and the names of the copied files.
pub fn root_backup(path: &str, dir: &str) -> Result<String, AppError> {
    let src = PathBuf::from(path.trim());
    let dir = PathBuf::from(dir.trim());
    if src.as_os_str().is_empty() || dir.as_os_str().is_empty() {
        return Err(app_error("pathMissing", &[]));
    }
    if !src.is_file() {
        return Err(app_error(
            "rootFileMissing",
            &[("path", &src.display().to_string())],
        ));
    }
    let name = src
        .file_name()
        .ok_or_else(|| app_error("pathMissing", &[]))?
        .to_owned();
    let mut pairs = vec![(src.clone(), dir.join(&name))];
    for extra in ROOT_EXTRA {
        let mut from = src.as_os_str().to_owned();
        from.push(extra);
        let from = PathBuf::from(from);
        if from.is_file() {
            let mut to = name.clone();
            to.push(extra);
            pairs.push((from, dir.join(to)));
        }
    }
    if let Some((_, to)) = pairs.iter().find(|(_, to)| to.exists()) {
        return Err(app_error("exists", &[("path", &to.display().to_string())]));
    }
    std::fs::create_dir_all(&dir).map_err(|e| io_error(&dir, e))?;
    let mut files = Vec::new();
    for (from, to) in &pairs {
        let data = std::fs::read(from).map_err(|e| io_error(from, e))?;
        crate::admin::write_secret(to, &data).map_err(|e| io_error(to, e))?;
        let back = std::fs::read(to).map_err(|e| io_error(to, e))?;
        if back != data {
            return Err(app_error(
                "backupDiffers",
                &[("path", &to.display().to_string())],
            ));
        }
        files.push(
            to.file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
        );
    }
    Ok(json!({ "dir": dir.display().to_string(), "files": files }).to_string())
}

/// Locks a root (unknown paths are fine).
pub fn root_lock(keys: &Keys, path: &str) {
    keys.unlocked.lock().unwrap().remove(Path::new(path.trim()));
}

/// The unlocked roots with the seconds until they lock themselves.
pub fn root_list(keys: &Keys) -> String {
    expire(keys);
    let g = keys.unlocked.lock().unwrap();
    let mut list: Vec<J> = g
        .iter()
        .map(|(path, (root, used))| {
            let mut info = root_info(path, root);
            info["locksInS"] = json!(IDLE.saturating_sub(used.elapsed()).as_secs());
            info
        })
        .collect();
    list.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    J::Array(list).to_string()
}

/// What the UI gives for a new token.
#[derive(Clone, Debug, serde::Deserialize)]
pub struct IssueInput {
    pub root: String,
    pub holder: String,
    #[serde(default)]
    pub rights: Vec<String>,
    #[serde(default)]
    pub prefixes: Vec<String>,
    #[serde(default)]
    pub groups: Vec<String>,
    /// Expiry in ms since 1970; at most [`MAX_TOKEN_DAYS`] from now.
    #[serde(rename = "expiresMs")]
    pub expires_ms: i64,
    /// File to write the token to (optional).
    pub out: Option<String>,
    /// As a partner of another root: its mandates, as text or files (SPEC 8.13).
    #[serde(default)]
    pub mandates: Vec<String>,
}

fn write_out(out: &Option<String>, text: &str) -> Result<Option<String>, AppError> {
    let Some(out) = out.as_deref().map(str::trim).filter(|o| !o.is_empty()) else {
        return Ok(None);
    };
    let p = Path::new(out);
    // a token lets its holder in: only for this user (PLANUNG RA11)
    alligator::node::write_private(p, format!("{text}\n").as_bytes())
        .map_err(|e| io_error(p, e))?;
    Ok(Some(out.to_string()))
}

/// Issues a token with an unlocked root (`alligator token issue`).
pub fn token_issue(keys: &Keys, input: &IssueInput) -> Result<String, AppError> {
    let holder =
        parse_peer_id_text(input.holder.trim()).map_err(|_| app_error("peerInvalid", &[]))?;
    let now = now_ms();
    if input.expires_ms <= now {
        return Err(app_error("expiryPast", &[]));
    }
    if input.expires_ms - now > MAX_TOKEN_DAYS * 86_400_000 + 60_000 {
        return Err(app_error(
            "expiryMax",
            &[("days", &MAX_TOKEN_DAYS.to_string())],
        ));
    }
    let root = unlocked(keys, &input.root)?;
    let mut grant = Grant {
        holder: holder.0,
        rights: input.rights.clone(),
        prefixes: input.prefixes.clone(),
        groups: input.groups.clone(),
        expires: Some(input.expires_ms / 1000),
        ..Grant::default()
    };
    let mandates = mandates_for(&root, &mut grant, &input.mandates)?;
    let mut t = issue_token(&root, &grant).map_err(sign_error)?;
    t.mandates = mandates;
    let text = token_text(&t);
    let out = write_out(&input.out, &text)?;
    Ok(json!({
        "token": text,
        "bytes": t.token.len(),
        "seal": t.seal.is_some(),
        "expiresMs": input.expires_ms / 1000 * 1000,
        "out": out,
    })
    .to_string())
}

fn read_token(token: &str) -> Result<TokenBundle, AppError> {
    parse_token_text(&text_or_file(token)?)
        .ok_or_else(|| app_error("invalidArg", &[("text", "token")]))
}

/// A root ID, or a file with one. What is a root ID already is none of a file: one with this name could hold another.
pub(crate) fn read_root_id(root: &str) -> Result<Vec<u8>, AppError> {
    if let Some(id) = parse_root_id_text(root.trim()) {
        return Ok(id);
    }
    parse_root_id_text(&text_or_file(root)?)
        .ok_or_else(|| app_error("invalidArg", &[("text", "root ID")]))
}

/// Checks and shows a token against a root ID (`alligator token show`): blocks with Datalog,
/// expiry and, in profile pq, the seal.
pub fn token_inspect(token: &str, root: &str) -> Result<String, AppError> {
    let t = read_token(token)?;
    let root_id = read_root_id(root)?;
    let info = inspect_token(&t.token, &root_id).map_err(sign_error)?;
    let seal = if root_id_profile(&root_id) == "pq" {
        match (&t.seal, &t.root_pq_key, info.blocks.first()) {
            (Some(s), Some(k), Some(b)) if verify_seal(&root_id, k, &b.revocation_id, s) => "valid",
            (Some(_), _, _) => "invalid",
            _ => "missing",
        }
    } else {
        "none"
    };
    let blocks: Vec<J> = info
        .blocks
        .iter()
        .enumerate()
        .map(|(i, b)| {
            json!({
                "kind": if i == 0 { "authority" } else { "attenuation" },
                "version": b.version,
                "revocationId": b.revocation_id.iter().map(|x| format!("{x:02x}")).collect::<String>(),
                "code": b.code,
            })
        })
        .collect();
    Ok(json!({
        "rootId": root_id_text(&root_id),
        "bytes": t.token.len(),
        "expiresMs": token_expiry(&info).map(|s| s * 1000),
        "seal": seal,
        "blocks": blocks,
        "mandates": bundle_json(&t.mandates),
    })
    .to_string())
}

/// A restricted copy of a token (`alligator token attenuate`): needs no root key.
pub fn token_attenuate(
    token: &str,
    root: &str,
    only: &[String],
    expires_ms: Option<i64>,
    out: &Option<String>,
) -> Result<String, AppError> {
    let t = read_token(token)?;
    let r = Restriction {
        only: only.to_vec(),
        expires: expires_ms.map(|e| e / 1000),
    };
    let restricted = attenuate_token(&t.token, &read_root_id(root)?, &r).map_err(sign_error)?;
    let text = token_text(&TokenBundle {
        token: restricted,
        ..t
    });
    let out = write_out(out, &text)?;
    Ok(json!({ "token": text, "out": out }).to_string())
}

/// What can go wrong with the lists next to a root file.
pub(crate) fn log_error(e: IssueError, root_file: &Path) -> AppError {
    match e.code {
        "already-revoked" => app_error("alreadyRevoked", &[]),
        "log-missing" => app_error(
            "revocationLogMissing",
            &[(
                "path",
                &revocation_log_path(root_file).display().to_string(),
            )],
        ),
        _ => sign_error(e),
    }
}

/// Writes a signed revocation to `out`, by default `revocation-<seq>.rev` next to the root file.
pub(crate) fn write_rev(
    root_file: &Path,
    seq: u64,
    entry: &[u8],
    out: &Option<String>,
) -> Result<PathBuf, AppError> {
    let file = match out.as_deref().map(str::trim).filter(|o| !o.is_empty()) {
        Some(o) => PathBuf::from(o),
        None => root_file
            .parent()
            .unwrap_or(Path::new("."))
            .join(format!("revocation-{seq}.rev")),
    };
    std::fs::write(&file, entry).map_err(|e| io_error(&file, e))?;
    Ok(file)
}

/// Revokes a token (text or file; `block` of it) or a revocation ID (128 hex characters) with an
/// unlocked root (`alligator token revoke`): appended to `<root file>.revocations` and written
/// as `.rev` file (`out`, by default `revocation-<seq>.rev` next to the root file).
pub fn token_revoke(
    keys: &Keys,
    root_path: &str,
    what: &str,
    block: usize,
    until_ms: Option<i64>,
    out: &Option<String>,
) -> Result<String, AppError> {
    let root = unlocked(keys, root_path)?;
    let w = what.trim();
    let mut until: u64 = 0;
    let revocation_id = if w.len() == 128 && w.bytes().all(|c| c.is_ascii_hexdigit()) {
        (0..128)
            .step_by(2)
            .map(|i| u8::from_str_radix(&w[i..i + 2], 16).unwrap_or(0))
            .collect::<Vec<u8>>()
    } else {
        let t = read_token(w)?;
        let info = inspect_token(&t.token, &root.root_id).map_err(sign_error)?;
        let b = info
            .blocks
            .get(block)
            .ok_or_else(|| app_error("blockMissing", &[("n", &block.to_string())]))?;
        if let Some(e) = token_expiry(&info) {
            until = e as u64;
        }
        b.revocation_id.clone()
    };
    if let Some(u) = until_ms {
        until = (u.max(0) as u64).div_ceil(1000);
    }
    let path = PathBuf::from(root_path.trim());
    let (seq, entry) =
        revoke_logged(&root, &path, &revocation_id, until).map_err(|e| log_error(e, &path))?;
    let out_path = write_rev(&path, seq, &entry, out)?;
    Ok(json!({
        "seq": seq,
        "revocationId": revocation_id.iter().map(|x| format!("{x:02x}")).collect::<String>(),
        "bytes": entry.len(),
        "untilMs": if until == 0 { J::Null } else { json!(until * 1000) },
        "out": out_path.display().to_string(),
    })
    .to_string())
}

/// `profile` of a node.json; without one `pq`.
fn profile_of(name: &str) -> Profile {
    if name == "classic" {
        Profile::Classic
    } else {
        Profile::Pq
    }
}

/// Renews the network key with an unlocked root, for a network that a root manages (SPEC 2.6): makes a
/// renewal with what the node on this computer knows and puts it next to its `node.json`, like
/// `alligator network renew`. The running node notices it within 10 s and passes it on to the others.
/// Returns from when the new key applies; the key itself never goes to the UI.
pub fn network_key_renew(
    keys: &Keys,
    root_path: &str,
    node: &str,
    fast: bool,
    out: &[String],
    back: &[String],
) -> Result<String, AppError> {
    let root = unlocked(keys, root_path)?;
    let path = Path::new(node.trim());
    let n =
        load_node_config(path).map_err(|e| app_error("nodeConfig", &[("text", &e.to_string())]))?;
    let id = root_id_text(&root.root_id);
    if !(n.config.roots.iter()).any(|r| r.scope.is_none() && r.id == id) {
        return Err(app_error("keyOtherRoot", &[]));
    }
    let peers = |l: &[String]| -> Result<Vec<Vec<u8>>, AppError> {
        l.iter()
            .map(|p| {
                let id = parse_peer_id_text(p.trim()).map_err(|_| app_error("peerInvalid", &[]))?;
                Ok(id.0)
            })
            .collect()
    };
    // what the roots of the settings have signed stays, whoever has excluded them
    let firm: Vec<Vec<u8>> = (n.config.roots.iter())
        .filter(|r| r.scope.is_none())
        .filter_map(|r| parse_root_id_text(&r.id))
        .collect();
    let change = RenewalChange {
        fast,
        out: peers(out)?,
        back: peers(back)?,
        firm: firm.clone(),
    };
    let own = create_identity(&n.seed, profile_of(&n.config.profile))
        .map_err(|e| app_error("identity", &[("text", &e.to_string())]))?;
    if change.out.contains(&own.peer_id.0) {
        return Err(app_error("keyOwnNode", &[]));
    }
    let file = path.parent().unwrap_or(Path::new(".")).join(RENEWALS_FILE);
    let now = now_ms() as u64;
    let mut ring = n.ring;
    // whoever is to be excluded does not wait: a thief could use up the room itself
    if change.out.is_empty() && !room_for_renewal(&ring, now) {
        return Err(app_error("keyTooOften", &[]));
    }
    let (entry, key) =
        make_renewal(&ring, &RenewalSigner::Root(&root), now, &change, None).map_err(sign_error)?;
    let trust = RenewalTrust { by: vec![], firm };
    if take_renewal(&mut ring, &entry, &[key], now, |_, _| Some(trust)) != TakeResult::Ok {
        // the last renewal is from the future: one of the clocks is wrong
        return Err(app_error("keyClock", &[]));
    }
    save_key_ring(&file, &ring).map_err(|e| io_error(&file, e))?;
    Ok(json!({ "from": ring_keys(&ring)[0].from }).to_string())
}

/// QR code of a ticket as SVG (upper case fits the alphanumeric mode), or null when too long.
fn qr_of(ticket: &str) -> J {
    match qr_encode(&ticket.to_uppercase(), Ecc::M) {
        Ok(q) => json!({
            "svg": qr_svg(&q),
            "version": q.version,
            "size": q.size,
            "large": q.version > QR_LARGE,
        }),
        Err(QrError::TooLong(_)) => J::Null,
    }
}

/// QR code of an invitation (or any text of base32 words) as SVG, `null` when too long.
pub fn qr_text(text: &str) -> String {
    qr_of(text.trim()).to_string()
}

fn ticket_json(t: &Ticket, warning: Option<&str>) -> Result<String, AppError> {
    let text = ticket_text(t).map_err(|_| app_error("ticketInvalid", &[]))?;
    let addrs: Vec<String> = t
        .addrs
        .iter()
        .map(|m| multiaddr_text(m).unwrap_or_default())
        .collect();
    Ok(json!({
        "ticket": text,
        "peer": peer_id_text(&t.peer_id),
        "profile": profile_name(peer_id_profile(&t.peer_id)),
        "addrs": addrs,
        "staticEk": t.static_ek.is_some(),
        "qr": qr_of(&text),
        "warning": warning,
    })
    .to_string())
}

/// A node's ticket from its `node.json` (`alligator ticket create`): the given addresses, or
/// the listen addresses except 0.0.0.0/::; with `static_ek` the static ML-KEM key (pq only).
pub fn ticket_create(node: &str, addrs: &[String], static_ek: bool) -> Result<String, AppError> {
    let path = Path::new(node.trim());
    let cfg =
        load_node_config(path).map_err(|e| app_error("nodeConfig", &[("text", &e.to_string())]))?;
    let profile = profile_of(&cfg.config.profile);
    let id = create_identity(&cfg.seed, profile)
        .map_err(|e| app_error("identity", &[("text", &e.to_string())]))?;
    let given: Vec<&String> = addrs.iter().filter(|a| !a.trim().is_empty()).collect();
    let mut warning = None;
    let addrs: Vec<Vec<u8>> = if !given.is_empty() {
        given
            .iter()
            .map(|s| {
                parse_multiaddr(s.trim()).map_err(|_| app_error("notMultiaddr", &[("s", s.trim())]))
            })
            .collect::<Result<_, _>>()?
    } else {
        let listen: Vec<Vec<u8>> = cfg
            .config
            .listen
            .iter()
            .filter_map(|s| parse_multiaddr(s).ok())
            .collect();
        let usable: Vec<Vec<u8>> = listen
            .iter()
            .filter(|m| !multiaddr_unspecified(m))
            .cloned()
            .collect();
        if !listen.is_empty() && usable.is_empty() {
            return Err(app_error("listenUnspecified", &[]));
        }
        if listen.is_empty() {
            warning = Some("noAddress");
        }
        usable
    };
    let mut t = Ticket {
        peer_id: id.peer_id.clone(),
        addrs,
        static_ek: None,
    };
    if static_ek {
        let k = id
            .mlkem
            .as_ref()
            .ok_or_else(|| app_error("staticEkPqOnly", &[]))?;
        t.static_ek = Some(k.ek.clone());
    }
    ticket_json(&t, warning)
}

/// Checks a ticket (text or file) and shows it with QR code (`alligator ticket show`).
pub fn ticket_inspect(ticket: &str) -> Result<String, AppError> {
    let t = parse_ticket(&text_or_file(ticket)?).map_err(|_| app_error("ticketInvalid", &[]))?;
    ticket_json(&t, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("alligator-backup-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn backup_copies_root_with_its_files_and_refuses_to_overwrite() {
        let src = temp("src");
        let root = src.join("r.root");
        std::fs::write(&root, b"encrypted").unwrap();
        std::fs::write(src.join("r.root.id"), b"id\n").unwrap();
        std::fs::write(src.join("r.root.allowed"), b"{}\n").unwrap();
        let to = src
            .parent()
            .unwrap()
            .join(format!("alligator-backup-to-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&to);
        let out: J = serde_json::from_str(
            &root_backup(root.to_str().unwrap(), to.to_str().unwrap()).unwrap(),
        )
        .unwrap();
        assert_eq!(
            out["files"],
            json!(["r.root", "r.root.id", "r.root.allowed"])
        );
        assert_eq!(std::fs::read(to.join("r.root")).unwrap(), b"encrypted");
        let again = root_backup(root.to_str().unwrap(), to.to_str().unwrap()).unwrap_err();
        assert_eq!(again.code, "exists");
        let missing =
            root_backup(src.join("x.root").to_str().unwrap(), to.to_str().unwrap()).unwrap_err();
        assert_eq!(missing.code, "rootFileMissing");
        std::fs::remove_dir_all(&src).unwrap();
        std::fs::remove_dir_all(&to).unwrap();
    }
}
