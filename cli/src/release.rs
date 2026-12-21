//! `alligator release …` (SPEC 11.5, PLANUNG 61 step 5.5): signed updates of the desktop app.
//! `sign` signs a manifest with the release root (a root file like any other), `show` checks one,
//! `trust` writes what an app needs to trust that root (root ID and, in profile pq, its ML-DSA key).

use std::collections::BTreeMap;

use alligator::roots::{parse_root_id_text, root_id_profile, root_id_text};
use alligator::update::{
    MAX_MANIFEST, Update, UpdateFile, parse_version, sha256, sign_update, update_target,
    verify_update,
};
use serde_json::{Value as J, json};

use crate::args::{Args, many, one};
use crate::i18n::{R, fail, msg, text};
use crate::node::read_arg;
use crate::roots::{iss, open_root};
use crate::time::iso_s;
use crate::{Io, from_hex, p, to_hex};

/// `release sign --version V --installer [target=]file… [--base-url http://…/] [--notes t]`
fn release_sign(a: &Args, io: &mut Io) -> R<()> {
    let version = one(a, "version")?.ok_or_else(|| fail("releaseVersionMissing", p!()))?;
    if parse_version(&version).is_none() {
        return Err(fail("releaseVersionInvalid", p!("version" => version)));
    }
    let installers = many(a, "installer");
    if installers.is_empty() {
        return Err(fail("releaseInstallerMissing", p!()));
    }
    let base = one(a, "base-url")?;
    let mut files = BTreeMap::new();
    for i in &installers {
        let (target, path) = match i.split_once('=') {
            Some((t, p)) if !t.contains(['/', '\\']) => (t.to_string(), p.to_string()),
            _ => (update_target(), i.clone()),
        };
        let full = io.path(&path);
        let bytes = std::fs::read(&full).map_err(|e| text(format!("{path}: {e}")))?;
        let name = full
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        let url = match &base {
            Some(b) => format!("{}/{name}", b.trim_end_matches('/')),
            None => std::path::absolute(&full)
                .map_err(text)?
                .display()
                .to_string(),
        };
        files.insert(
            target,
            UpdateFile {
                url,
                sha256: sha256(&bytes),
                size: bytes.len() as u64,
            },
        );
    }
    let (root, _) = open_root(a, io)?;
    let u = Update {
        root_id: root.root_id.clone(),
        version,
        date: (io.now_ms() / 1000) as u64,
        notes: one(a, "notes")?.unwrap_or_default(),
        files,
    };
    let signed = sign_update(&root, &u).map_err(iss)?;
    let out = one(a, "out")?.unwrap_or("update.cbor".into());
    std::fs::write(io.path(&out), &signed).map_err(text)?;
    io.err(&msg(
        io.lang,
        "releaseSigned",
        &p!("version" => u.version, "n" => u.files.len(), "bytes" => signed.len(), "path" => out),
    ));
    Ok(())
}

/// Root ID and pq key from `--trust file` or `--root` (+ `--pq-key`).
fn trusted_root(a: &Args, io: &Io) -> R<(Vec<u8>, Option<Vec<u8>>)> {
    if let Some(t) = one(a, "trust")? {
        let j: J = serde_json::from_str(&std::fs::read_to_string(io.path(&t)).map_err(text)?)
            .map_err(text)?;
        let id = j["root"]
            .as_str()
            .and_then(parse_root_id_text)
            .ok_or_else(|| text("invalid root ID"))?;
        let pq = match j["rootPqKey"].as_str() {
            Some(h) => Some(from_hex(h).ok_or_else(|| text("invalid hex"))?),
            None => None,
        };
        return Ok((id, pq));
    }
    let r = one(a, "root")?.ok_or_else(|| fail("rootIdMissing", p!()))?;
    let id = parse_root_id_text(&read_arg(&r, io)).ok_or_else(|| text("invalid root ID"))?;
    let pq = match one(a, "pq-key")? {
        Some(k) => Some(from_hex(&read_arg(&k, io)).ok_or_else(|| text("invalid hex"))?),
        None => None,
    };
    Ok((id, pq))
}

/// `release show <update.cbor> (--trust file | --root id [--pq-key hex|file])`
fn release_show(a: &Args, io: &mut Io) -> R<()> {
    let file = a
        .positional
        .first()
        .ok_or_else(|| fail("releaseFileMissing", p!()))?;
    let signed = std::fs::read(io.path(file)).map_err(text)?;
    if signed.len() > MAX_MANIFEST {
        return Err(fail("releaseInvalid", p!()));
    }
    let (id, pq) = trusted_root(a, io)?;
    let u =
        verify_update(&signed, &id, pq.as_deref()).ok_or_else(|| fail("releaseInvalid", p!()))?;
    io.out(&format!("version  {}", u.version));
    io.out(&format!("date     {}", iso_s(u.date as i64 * 1000)));
    io.out(&format!("root     {}", root_id_text(&u.root_id)));
    if !u.notes.is_empty() {
        io.out(&format!("notes    {}", u.notes));
    }
    for (t, f) in &u.files {
        io.out(&format!(
            "{t}  {} bytes  sha256 {}",
            f.size,
            to_hex(&f.sha256)
        ));
        io.out(&format!("  {}", f.url));
    }
    Ok(())
}

/// `release trust [--file root.root] [--out update-trust.json]`
fn release_trust(a: &Args, io: &mut Io) -> R<()> {
    let (root, _) = open_root(a, io)?;
    let mut j = json!({ "root": root_id_text(&root.root_id) });
    if let Some(m) = &root.mldsa {
        j["rootPqKey"] = J::String(to_hex(&m.public_key));
    }
    let out = one(a, "out")?.unwrap_or("update-trust.json".into());
    let text_out = serde_json::to_string_pretty(&j).map_err(text)? + "\n";
    std::fs::write(io.path(&out), text_out).map_err(text)?;
    io.err(&msg(
        io.lang,
        "releaseTrust",
        &p!("path" => out, "profile" => root_id_profile(&root.root_id)),
    ));
    Ok(())
}

/// Commands under `release`.
pub fn release_command(cmd: &str) -> Option<fn(&Args, &mut Io) -> R<()>> {
    Some(match cmd {
        "sign" => release_sign,
        "show" => release_show,
        "trust" => release_trust,
        _ => return None,
    })
}
