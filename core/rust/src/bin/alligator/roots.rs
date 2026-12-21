//! `alligator root …` and `alligator token …` (PLANUNG 9.3, step 3.1; SPEC 8): everything
//! runs in this process; the root key never leaves it.

use alligator::authorizer::TokenBundle;
use alligator::cbor::{Value, decode_sequence, encode_value};
use alligator::identity::{Profile, parse_peer_id_text};
use alligator::issue::{
    DEFAULT_KDF, Grant, IssueError, Restriction, Root, attenuate_token, create_root,
    decrypt_root_file, encrypt_root_file, inspect_token, issue_token, sign_revocation,
    token_expiry,
};
use alligator::revocations::verify_revocation;
use alligator::roots::{
    parse_root_id_text, parse_token_text, root_id_profile, root_id_text, token_text, verify_seal,
};

use crate::args::{Args, flag, many, one, parse_expiry};
use crate::i18n::{Fail, R, fail, msg, text};
use crate::ticket::profile_name;
use crate::time::iso_s;
use crate::{Io, from_hex, p, to_hex, write_new};

/// Maximum lifetime of a token (SPEC 8.3).
pub const MAX_DAYS: i64 = 90;
const DEFAULT_ROOT_FILE: &str = "root.root";

/// Errors of the library keep their (English) text.
fn iss(e: IssueError) -> Fail {
    text(e.message)
}

fn root_path(a: &Args, io: &Io) -> R<std::path::PathBuf> {
    Ok(io.path(&one(a, "file")?.unwrap_or(DEFAULT_ROOT_FILE.into())))
}

fn open_root(a: &Args, io: &mut Io) -> R<(Root, std::path::PathBuf)> {
    let path = root_path(a, io)?;
    if !path.exists() {
        return Err(fail("rootFileMissing", p!("path" => path.display())));
    }
    let file = std::fs::read(&path).map_err(text)?;
    let pass = io.passphrase(&msg(io.lang, "rootPassphrase", &p!()), false)?;
    Ok((decrypt_root_file(&file, &pass).map_err(iss)?, path))
}

/// Root ID from `--root` (text or file) or from `root.root.id`.
fn root_id_arg(a: &Args, io: &Io) -> R<Vec<u8>> {
    let given = one(a, "root")?;
    let v = given.clone().unwrap_or(format!("{DEFAULT_ROOT_FILE}.id"));
    let p = io.path(&v);
    let s = if p.is_file() {
        std::fs::read_to_string(p).map_err(text)?.trim().to_string()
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
fn fmt_date(io: &Io, secs: Option<i64>) -> String {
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
    let pass = io.passphrase(&msg(io.lang, "newPassphrase", &p!()), true)?;
    if pass.chars().count() < 12 {
        return Err(fail("passphraseShort", p!()));
    }
    let root = create_root(&io.random(32), profile).map_err(iss)?;
    let file = encrypt_root_file(&root, &pass, DEFAULT_KDF).map_err(iss)?;
    write_new(&path, &file, true)?;
    let id = root_id_text(&root.root_id);
    let mut id_path = path.clone().into_os_string();
    id_path.push(".id");
    std::fs::write(&id_path, format!("{id}\n")).map_err(text)?;
    io.err(&msg(
        io.lang,
        "rootCreated",
        &p!("profile" => profile_name(profile), "path" => path.display()),
    ));
    io.out(&id);
    Ok(())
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

fn token_issue(a: &Args, io: &mut Io) -> R<()> {
    let Some(peer) = a.positional.first() else {
        return Err(fail("holderMissing", p!()));
    };
    let holder = parse_peer_id_text(peer).map_err(text)?;
    let now = io.now_ms();
    let expires = parse_expiry(&one(a, "expires")?.unwrap_or(format!("{MAX_DAYS}d")), now)?;
    if expires <= now {
        return Err(fail("expiryPast", p!()));
    }
    if expires - now > MAX_DAYS * 86_400_000 {
        return Err(fail("expiryMax", p!("days" => MAX_DAYS)));
    }
    let (root, _) = open_root(a, io)?;
    let t = issue_token(
        &root,
        &Grant {
            holder: holder.0,
            rights: many(a, "right"),
            prefixes: many(a, "prefix"),
            groups: many(a, "group"),
            expires: Some(expires / 1000),
        },
    )
    .map_err(iss)?;
    let seal = if t.seal.is_some() {
        msg(io.lang, "plusSeal", &p!())
    } else {
        String::new()
    };
    io.err(&msg(
        io.lang,
        "tokenIssued",
        &p!(
            "peer" => peer,
            "until" => fmt_date(io, Some(expires / 1000)),
            "bytes" => t.token.len(),
            "seal" => seal
        ),
    ));
    write_out(a, io, &token_text(&t))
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
    let mut log_path = path.clone().into_os_string();
    log_path.push(".revocations");
    let log = match std::fs::read(&log_path) {
        Ok(b) => decode_sequence(&b).map_err(|_| text("revocation log unreadable"))?,
        Err(_) => vec![],
    };
    let pq_key = root.mldsa.as_ref().map(|m| m.public_key.as_slice());
    let mut seen = Vec::new();
    for e in &log {
        let Value::Bytes(b) = e else {
            return Err(text("revocation log unreadable"));
        };
        let r = verify_revocation(b, &root.root_id, pq_key)
            .ok_or_else(|| text("revocation log: invalid entry"))?;
        seen.push(r.revocation_id);
    }
    if seen.contains(&revocation_id) {
        return Err(fail("alreadyRevoked", p!()));
    }
    let seq = seen.len() as u64 + 1;
    let entry = sign_revocation(&root, seq, &revocation_id, until).map_err(iss)?;
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(text)?;
    std::io::Write::write_all(
        &mut f,
        &encode_value(&Value::Bytes(entry.clone())).map_err(text)?,
    )
    .map_err(text)?;
    let out = one(a, "out")?.unwrap_or(format!("revocation-{seq}.rev"));
    std::fs::write(io.path(&out), &entry).map_err(text)?;
    let until_text = if until == 0 {
        msg(io.lang, "forever", &p!())
    } else {
        fmt_date(io, Some(until as i64))
    };
    io.err(&msg(
        io.lang,
        "revoked",
        &p!("seq" => seq, "bytes" => entry.len(), "until" => until_text, "path" => out),
    ));
    io.out(&to_hex(&revocation_id));
    Ok(())
}

/// Commands under `root` and `token`.
pub fn root_command(group: &str, cmd: &str) -> Option<fn(&Args, &mut Io) -> R<()>> {
    Some(match (group, cmd) {
        ("root", "init") => root_init,
        ("root", "show") => root_show,
        ("token", "issue") => token_issue,
        ("token", "show") => token_show,
        ("token", "attenuate") => token_attenuate,
        ("token", "revoke") => token_revoke,
        _ => return None,
    })
}
