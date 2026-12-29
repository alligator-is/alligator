//! `alligator root …` and `alligator token …` (PLANUNG 9.3, step 3.1; SPEC 8): everything
//! runs in this process; the root key never leaves it.

use std::path::{Path, PathBuf};

use alligator::authorizer::TokenBundle;
use alligator::forward::FORWARD_OPEN;
use alligator::identity::Profile;
use alligator::issue::{
    DEFAULT_KDF, Grant, IssueError, MAX_TOKEN_DAYS, Restriction, Root, attenuate_token,
    create_revocation_log, create_root, decrypt_root_file, encrypt_root_file, grant_code,
    inspect_token, issue_code, restore_revocation_log, revocation_log_path, revoke_logged,
    token_expiry, token_limit,
};
use alligator::peers::is_peer_name;
use alligator::roots::{
    parse_root_id_text, parse_token_text, root_id_profile, root_id_text, token_text, verify_seal,
};
use alligator::text::trim_text;

use crate::allow::check_text;
use crate::allow_log::read_signed;
use crate::args::{Args, flag, many, one, parse_expiry};
use crate::deny::{RootKey, store};
use crate::i18n::{Fail, R, fail, msg, text};
use crate::partner::{bundle_lines, mandates_arg};
use crate::ticket::profile_name;
use crate::time::iso_s;
use crate::{Io, from_hex, p, to_hex, write_new};

/// Maximum lifetime of a token (SPEC 8.3).
pub const MAX_DAYS: i64 = MAX_TOKEN_DAYS;
const DEFAULT_ROOT_FILE: &str = "root.root";

/// Errors of the library keep their (English) text.
pub(crate) fn iss(e: IssueError) -> Fail {
    text(e.message)
}

/// Like [`iss`], for the list of revocations next to a root file.
pub(crate) fn log_fail(e: IssueError, root_file: &Path) -> Fail {
    let path = revocation_log_path(root_file);
    match e.code {
        "log-missing" => fail(
            "revocationLogMissing",
            p!("path" => path.display(), "file" => root_file.display()),
        ),
        "log-exists" => fail("exists", p!("path" => path.display())),
        _ => iss(e),
    }
}

pub(crate) fn root_path(a: &Args, io: &Io) -> R<std::path::PathBuf> {
    Ok(io.path(&one(a, "file")?.unwrap_or(DEFAULT_ROOT_FILE.into())))
}

pub(crate) fn open_root(a: &Args, io: &mut Io) -> R<(Root, std::path::PathBuf)> {
    let path = root_path(a, io)?;
    Ok((open_root_file(&path, io)?, path))
}

/// Asks for the passphrase of a root file and opens it.
pub(crate) fn open_root_file(path: &std::path::Path, io: &mut Io) -> R<Root> {
    if !path.exists() {
        return Err(fail("rootFileMissing", p!("path" => path.display())));
    }
    let file = std::fs::read(path).map_err(text)?;
    let pass = io.passphrase(&msg(io.lang, "rootPassphrase", &p!()), false)?;
    decrypt_root_file(&file, &pass).map_err(iss)
}

/// The end of a new token in milliseconds: `--expires`, otherwise and at most `MAX_DAYS`.
pub(crate) fn expires_arg(a: &Args, now: i64) -> R<i64> {
    let expires = parse_expiry(&one(a, "expires")?.unwrap_or(format!("{MAX_DAYS}d")), now)?;
    if expires <= now {
        return Err(fail("expiryPast", p!()));
    }
    if expires - now > MAX_DAYS * 86_400_000 {
        return Err(fail("expiryMax", p!("days" => MAX_DAYS)));
    }
    Ok(expires)
}

/// Root ID from `--root` (text or file) or from `root.root.id`.
fn root_id_arg(a: &Args, io: &Io) -> R<Vec<u8>> {
    let given = one(a, "root")?;
    let v = given.clone().unwrap_or(format!("{DEFAULT_ROOT_FILE}.id"));
    let p = io.path(&v);
    let s = if p.is_file() {
        trim_text(&std::fs::read_to_string(p).map_err(text)?).to_string()
    } else if given.is_none() {
        return Err(fail("rootIdMissing", p!()));
    } else {
        v
    };
    parse_root_id_text(&s).ok_or_else(|| text("invalid root ID"))
}

fn write_out(a: &Args, io: &mut Io, s: &str) -> R<()> {
    match one(a, "out")? {
        Some(out) => {
            std::fs::write(io.path(&out), format!("{s}\n")).map_err(text)?;
            io.err(&msg(io.lang, "written", &p!("path" => out)));
        }
        None => io.out(s),
    }
    Ok(())
}

fn read_token_file(path: &str, io: &Io) -> R<TokenBundle> {
    let s = std::fs::read_to_string(io.path(path)).map_err(text)?;
    parse_token_text(&s).ok_or_else(|| text("invalid token file"))
}

/// Date in seconds as text, or "no expiry".
pub(crate) fn fmt_date(io: &Io, secs: Option<i64>) -> String {
    match secs {
        Some(s) => iso_s(s * 1000),
        None => msg(io.lang, "noExpiry", &p!()),
    }
}

fn root_init(a: &Args, io: &mut Io) -> R<()> {
    let path = root_path(a, io)?;
    if path.exists() {
        return Err(fail("exists", p!("path" => path.display())));
    }
    if flag(a, "classic") && flag(a, "pq") {
        return Err(fail("pqOrClassic", p!()));
    }
    let profile = if flag(a, "classic") {
        Profile::Classic
    } else {
        Profile::Pq
    };
    let root = create_root_file(&path, profile, io)?;
    io.out(&root_id_text(&root.root_id));
    Ok(())
}

/// Asks for a new passphrase and writes a new encrypted root and next to it `<file>.id`;
/// returns the opened root.
pub(crate) fn create_root_file(path: &std::path::Path, profile: Profile, io: &mut Io) -> R<Root> {
    let pass = io.passphrase(&msg(io.lang, "newPassphrase", &p!()), true)?;
    if pass.chars().count() < 12 {
        return Err(fail("passphraseShort", p!()));
    }
    let root = create_root(&io.random(32), profile).map_err(iss)?;
    let file = encrypt_root_file(&root, &pass, DEFAULT_KDF).map_err(iss)?;
    write_new(path, &file, true)?;
    create_revocation_log(path).map_err(iss)?;
    let id = root_id_text(&root.root_id);
    let mut id_path = path.as_os_str().to_os_string();
    id_path.push(".id");
    std::fs::write(&id_path, format!("{id}\n")).map_err(text)?;
    io.err(&msg(
        io.lang,
        "rootCreated",
        &p!("profile" => profile_name(profile), "path" => path.display()),
    ));
    Ok(root)
}

fn root_show(a: &Args, io: &mut Io) -> R<()> {
    let (root, _) = open_root(a, io)?;
    io.out(&msg(
        io.lang,
        "rootShowProfile",
        &p!("profile" => profile_name(root.profile)),
    ));
    io.out(&msg(
        io.lang,
        "rootShowId",
        &p!("id" => root_id_text(&root.root_id)),
    ));
    Ok(())
}

/// `root revocations`: brings back the list of what this root has revoked, from the nodes that know it,
/// or begins one for a root that has never revoked anything (SPEC 11.3, PLANUNG RE5).
fn root_revocations(a: &Args, io: &mut Io) -> R<()> {
    let from = many(a, "from");
    if flag(a, "new") != from.is_empty() || !a.positional.is_empty() {
        return Err(fail("usageRootRevocations", p!()));
    }
    let path = root_path(a, io)?;
    if from.is_empty() {
        if !path.exists() {
            return Err(fail("rootFileMissing", p!("path" => path.display())));
        }
        return create_revocation_log(&path).map_err(|e| log_fail(e, &path));
    }
    let root = open_root_file(&path, io)?;
    let mut stored = Vec::new();
    let mut nodes = Vec::new();
    for f in &from {
        let mut file = io.path(f);
        if file.extension().is_some_and(|x| x == "json") {
            let dir = file.parent().unwrap_or(Path::new(".")).to_path_buf();
            file = dir.join("revocations").join(to_hex(&root.root_id));
            nodes.push(dir);
        }
        stored.push(std::fs::read(&file).map_err(|e| text(format!("{}: {e}", file.display())))?);
    }
    let done = restore_revocation_log(&root, &path, &stored).map_err(|e| log_fail(e, &path))?;
    let log = revocation_log_path(&path);
    io.err(&msg(
        io.lang,
        "revocationLogRestored",
        &p!("n" => done.entries, "path" => log.display()),
    ));
    for (seq, entry) in &done.renewed {
        let out = path.with_file_name(format!("revocation-{seq}.rev"));
        std::fs::write(&out, entry).map_err(text)?;
        io.err(&msg(
            io.lang,
            "revocationRenumbered",
            &p!("seq" => seq, "path" => out.display()),
        ));
    }
    store_in_nodes(io, &root, &path, &nodes)
}

fn token_issue(a: &Args, io: &mut Io) -> R<()> {
    let Some(peer) = a.positional.first() else {
        return Err(fail("holderMissing", p!()));
    };
    let holder = crate::node_target::peer_arg(peer, io)?.id;
    let now = io.now_ms();
    let mut expires = expires_arg(a, now)?;
    let mut grant = Grant {
        holder: holder.0.clone(),
        rights: many(a, "right"),
        prefixes: many(a, "prefix"),
        groups: many(a, "group"),
        expires: Some(expires / 1000),
        ..Grant::default()
    };
    let only = forward_only(&mut grant, &many(a, "forward"))?;
    let (root, _) = open_root(a, io)?;
    let (known, mandates): (Vec<_>, Vec<_>) = mandates_arg(a, io, &root)?.into_iter().unzip();
    let limit = token_limit(&grant, &known, now / 1000)
        .map_err(|name| fail("mandateOutside", p!("name" => name)))?;
    if let Some(secs) = limit {
        let end = (now / 1000 + secs) * 1000;
        if one(a, "expires")?.is_none() {
            expires = expires.min(end);
        } else if expires > end {
            let until = fmt_date(io, Some(end / 1000));
            return Err(fail("mandateMaxDays", p!("until" => until)));
        }
        grant.expires = Some(expires / 1000);
        // its names are those of the issuer: at the own nodes they would mean something else (PLANUNG DK33)
        grant.mandate_from = known.iter().map(|m| m.issuer.clone()).collect();
        grant.mandate_from.dedup();
    }
    let code = grant_code(&grant).map_err(iss)? + &only;
    let mut t = issue_code(&root, &code).map_err(iss)?;
    t.mandates = mandates;
    let seal = if t.seal.is_some() {
        msg(io.lang, "plusSeal", &p!())
    } else {
        String::new()
    };
    io.err(&msg(
        io.lang,
        "tokenIssued",
        &p!(
            "peer" => alligator::identity::peer_id_text(&holder),
            "until" => fmt_date(io, Some(expires / 1000)),
            "bytes" => t.token.len(),
            "seal" => seal
        ),
    ));
    if !t.mandates.is_empty() {
        io.err(&msg(io.lang, "mandateBound", &p!()));
    }
    write_out(a, io, &token_text(&t))
}

/// `--forward <name>…`: a token for port forwarding to these targets and nothing else (SPEC
/// 12.6). Returns the check that says so.
fn forward_only(g: &mut Grant, names: &[String]) -> R<String> {
    if names.is_empty() {
        return Ok(String::new());
    }
    if !(g.rights.is_empty() && g.prefixes.is_empty() && g.groups.is_empty()) {
        return Err(fail("forwardAlone", p!()));
    }
    if let Some(n) = names.iter().find(|n| !is_peer_name(n)) {
        return Err(fail("forwardBadName", p!("name" => n)));
    }
    g.rights.push(FORWARD_OPEN.into());
    let one = |n: &String| format!("method(\"{FORWARD_OPEN}\"), arg(0, \"{n}\")");
    let all: Vec<String> = names.iter().map(one).collect();
    Ok(format!("\ncheck if {};", all.join(" or ")))
}

fn token_show(a: &Args, io: &mut Io) -> R<()> {
    let Some(file) = a.positional.first() else {
        return Err(fail("tokenFileMissing", p!()));
    };
    let t = read_token_file(file, io)?;
    let root_id = root_id_arg(a, io)?;
    let info = inspect_token(&t.token, &root_id).map_err(iss)?;
    io.out(&msg(
        io.lang,
        "tokenRoot",
        &p!("id" => root_id_text(&root_id)),
    ));
    io.out(&msg(
        io.lang,
        "tokenSize",
        &p!("bytes" => t.token.len(), "blocks" => info.blocks.len()),
    ));
    io.out(&msg(
        io.lang,
        "tokenExpiry",
        &p!("date" => fmt_date(io, token_expiry(&info))),
    ));
    if root_id_profile(&root_id) == "pq" {
        let ok = match (&t.seal, &t.root_pq_key, info.blocks.first()) {
            (Some(s), Some(k), Some(b)) => verify_seal(&root_id, k, &b.revocation_id, s),
            _ => false,
        };
        let key = match (ok, t.seal.is_some()) {
            (true, _) => "tokenSealValid",
            (false, true) => "tokenSealInvalid",
            (false, false) => "tokenSealMissing",
        };
        io.out(&msg(io.lang, key, &p!()));
    }
    for (i, b) in info.blocks.iter().enumerate() {
        let kind = msg(
            io.lang,
            if i == 0 {
                "blockAuthority"
            } else {
                "blockAttenuation"
            },
            &p!(),
        );
        io.out(&msg(
            io.lang,
            "tokenBlock",
            &p!("i" => i, "kind" => kind, "version" => b.version, "id" => to_hex(&b.revocation_id)),
        ));
        for line in b.code.split('\n') {
            io.out(&format!("  {}", line.trim()));
        }
    }
    for lines in bundle_lines(&t.mandates, io) {
        io.out(&msg(io.lang, "tokenMandate", &p!()));
        for line in lines {
            io.out(&format!("  {line}"));
        }
    }
    Ok(())
}

fn token_attenuate(a: &Args, io: &mut Io) -> R<()> {
    let Some(file) = a.positional.first() else {
        return Err(fail("tokenFileMissing", p!()));
    };
    let t = read_token_file(file, io)?;
    let expires = match one(a, "expires")? {
        Some(e) => Some(parse_expiry(&e, io.now_ms())? / 1000),
        None => None,
    };
    let r = Restriction {
        only: many(a, "only"),
        expires,
    };
    let token = attenuate_token(&t.token, &root_id_arg(a, io)?, &r).map_err(iss)?;
    write_out(a, io, &token_text(&TokenBundle { token, ..t }))
}

fn token_revoke(a: &Args, io: &mut Io) -> R<()> {
    let Some(what) = a.positional.first() else {
        return Err(fail("revokeWhatMissing", p!()));
    };
    let (root, path) = open_root(a, io)?;
    let mut until: u64 = 0;
    let revocation_id = if io.path(what).is_file() {
        let info = inspect_token(&read_token_file(what, io)?.token, &root.root_id).map_err(iss)?;
        let block: usize = match one(a, "block")? {
            Some(b) => b.parse().map_err(|_| fail("blockMissing", p!("n" => b)))?,
            None => 0,
        };
        let b = info
            .blocks
            .get(block)
            .ok_or_else(|| fail("blockMissing", p!("n" => block)))?;
        if let Some(e) = token_expiry(&info) {
            until = e as u64;
        }
        b.revocation_id.clone()
    } else if what.len() == 128 && what.bytes().all(|c| c.is_ascii_hexdigit()) {
        from_hex(&what.to_ascii_lowercase()).expect("hex")
    } else {
        return Err(fail("neitherFileNorId", p!("what" => what)));
    };
    if let Some(u) = one(a, "until")? {
        // rounded up to whole seconds
        until = (parse_expiry(&u, io.now_ms())? + 999).div_euclid(1000) as u64;
    }
    let nodes = node_folders(a, io, &root.root_id)?;
    let out = one(a, "out")?;
    let (seq, entry) = match revoke_logged(&root, &path, &revocation_id, until) {
        Ok(x) => x,
        // the nodes still get it: another one, or one whose folder is new
        Err(e) if e.code == "already-revoked" && !nodes.is_empty() && out.is_none() => {
            store_in_nodes(io, &root, &path, &nodes)?;
            io.out(&to_hex(&revocation_id));
            return Ok(());
        }
        Err(e) if e.code == "already-revoked" => return Err(fail("alreadyRevoked", p!())),
        Err(e) => return Err(log_fail(e, &path)),
    };
    if out.is_some() || nodes.is_empty() {
        write_revocation(io, out, seq, &entry, until)?;
    }
    store_in_nodes(io, &root, &path, &nodes)?;
    io.out(&to_hex(&revocation_id));
    Ok(())
}

/// Writes a signed revocation into a file, for `node revocations put`.
pub(crate) fn write_revocation(
    io: &mut Io,
    out: Option<String>,
    seq: u64,
    entry: &[u8],
    until: u64,
) -> R<()> {
    let until = if until == 0 {
        msg(io.lang, "forever", &p!())
    } else {
        fmt_date(io, Some(until as i64))
    };
    let out = out.unwrap_or(format!("revocation-{seq}.rev"));
    std::fs::write(io.path(&out), entry).map_err(text)?;
    io.err(&msg(
        io.lang,
        "revoked",
        &p!("seq" => seq, "bytes" => entry.len(), "until" => until, "path" => out),
    ));
    Ok(())
}

/// The folders of `--node node.json|folder`, each a node that trusts this root: otherwise the
/// revocation would count nowhere. Checked before anything is signed.
pub(crate) fn node_folders(a: &Args, io: &Io, root_id: &[u8]) -> R<Vec<PathBuf>> {
    let id = root_id_text(root_id);
    let mut dirs = Vec::new();
    for node in many(a, "node") {
        let mut file = io.path(&node);
        if file.is_dir() {
            file = file.join("node.json");
        }
        let t =
            std::fs::read_to_string(&file).map_err(|e| text(format!("{}: {e}", file.display())))?;
        let config = check_text(&file, &t)?;
        if !config.roots.iter().any(|r| r.id == id) {
            return Err(fail(
                "revokeForeignRoot",
                p!("node" => file.display(), "root" => id),
            ));
        }
        dirs.push(file.parent().unwrap_or(Path::new(".")).to_path_buf());
    }
    Ok(dirs)
}

/// Writes all revocations of this root into `revocations/` of the nodes, as `deny` does.
pub(crate) fn store_in_nodes(io: &mut Io, root: &Root, path: &Path, dirs: &[PathBuf]) -> R<()> {
    let key = RootKey {
        id: root.root_id.clone(),
        pq: root.mldsa.as_ref().map(|m| m.public_key.clone()),
    };
    let now = io.now_ms() / 1000;
    for dir in dirs {
        store(dir, &key, &read_signed(path)?, now)?;
        let shown = dir.join("revocations");
        io.err(&msg(
            io.lang,
            "revokedInNode",
            &p!("dir" => shown.display()),
        ));
    }
    Ok(())
}

/// Commands under `root` and `token`.
pub fn root_command(group: &str, cmd: &str) -> Option<fn(&Args, &mut Io) -> R<()>> {
    Some(match (group, cmd) {
        ("root", "init") => root_init,
        ("root", "show") => root_show,
        ("root", "revocations") => root_revocations,
        ("token", "issue") => token_issue,
        ("token", "show") => token_show,
        ("token", "attenuate") => token_attenuate,
        ("token", "revoke") => token_revoke,
        _ => return None,
    })
}
