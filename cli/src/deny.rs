//! `alligator deny <caller> <service>` takes back what `alligator allow` gave (PLANUNG SA6): the
//! tokens of the pair are revoked with the root of the network, also those that were renewed long
//! ago and of which somebody may have a copy; the caller loses its token and the entry under
//! `peers`. The called service must know the revocation: a running one in `dev` is told at once,
//! otherwise it stands in its `revocations/`, which it reads when it starts (SPEC 8.8, 11.4).
//!
//! It is no lasting ban: rights from other tokens, groups and invitations stay.

use std::path::Path;
use std::slice::from_ref;
use std::time::Duration;

use alligator::cbor::Value;
use alligator::issue::revoke_logged;
use alligator::node::{held_dir, write_atomic};
use alligator::revocations::{
    RevocationResult, RevocationRootConfig, add_revocation, create_revocation_store,
    load_root_pq_keys,
};
use alligator::roots::{parse_root_id_text, root_id_profile, root_id_text};

use crate::allow::{
    Settings, check_text, find_network, need_root_file, network_option, root_file_of, settings,
    shown,
};
use crate::allow_log::{
    Held, Issued, SignedEntry, find_pair, held_tokens, is_revoked, note_token, pair_mut,
    read_allowed, read_signed, remove_held_file, write_allowed,
};
use crate::args::{Args, one};
use crate::i18n::{R, fail, msg, text};
use crate::json_edit::remove_in;
use crate::new::{DEV, need_project, networks};
use crate::node::{invoke, with_target};
use crate::node_target::local_target;
use crate::pairs::note_pair;
use crate::roots::{log_fail, open_root_file};
use crate::{Io, p, to_hex};

/// The root whose revocations the called service gets.
pub(crate) struct RootKey {
    pub(crate) id: Vec<u8>,
    /// Its ML-DSA key (profile pq): without it no node can check a revocation (SPEC 11.4).
    pub(crate) pq: Option<Vec<u8>>,
}

fn folder(s: &Settings) -> &Path {
    s.path.parent().unwrap_or(Path::new("."))
}

/// Hands the entries to the running service over its local admin API; `false` if it does not
/// run or does not take them.
fn tell_running(
    s: &Settings,
    root: &RootKey,
    entries: &[&SignedEntry],
    a: &Args,
    io: &mut Io,
) -> bool {
    let Ok(target) = local_target(s.path.display().to_string(), a, io) else {
        return false;
    };
    let knows_key = !load_root_pq_keys(&folder(s).join("roots"), from_ref(&root.id)).is_empty();
    with_target(target, a, io, async |c, _, _| {
        if let Some(k) = root.pq.as_ref().filter(|_| !knows_key) {
            let args = vec![Value::Bytes(root.id.clone()), Value::Bytes(k.clone())];
            invoke(c, "admin.roots.add", args).await?;
        }
        for e in entries {
            let args = vec![Value::Bytes(e.bytes.clone())];
            invoke(c, "admin.revocations.put", args).await?;
        }
        Ok(())
    })
    .is_ok()
}

/// Writes the revocations of the root into `revocations/` in the folder of a `node.json`, as
/// the node itself does; it checks them again when it starts. All of them, not only those of the
/// pair: so the file may replace the one on a server.
pub(crate) fn store(dir: &Path, root: &RootKey, all: &[SignedEntry], now: i64) -> R<()> {
    let keys = dir.join("roots");
    if let Some(k) = &root.pq {
        write_atomic(&keys.join(format!("{}.pq", to_hex(&root.id))), k).map_err(text)?;
    }
    let known = load_root_pq_keys(&keys, from_ref(&root.id)).pop();
    let config = RevocationRootConfig {
        root_id: root.id.clone(),
        root_pq_key: known.map(|(_, k)| k),
    };
    let dir = dir.join("revocations");
    let mut store =
        create_revocation_store(vec![config], Some(dir), Duration::ZERO, now).map_err(text)?;
    for e in all {
        let (r, _) = add_revocation(&mut store, &e.bytes, now);
        if r == RevocationResult::Conflict {
            return Err(fail("revocationConflict", p!("seq" => e.what.seq)));
        }
        if matches!(r, RevocationResult::Invalid | RevocationResult::Root) {
            return Err(text(format!("revocation {}: {}", e.what.seq, r.code())));
        }
    }
    Ok(())
}

/// What a server needs: the folders to copy, and for the admin API one command per entry.
fn server_text(
    io: &Io,
    project: &Path,
    s: &Settings,
    caller: &Settings,
    e: &[&SignedEntry],
) -> R<String> {
    let dir = folder(s);
    let mut commands = Vec::new();
    for x in e {
        // the node ignores other files in this folder
        let file = dir.join("revocations").join(format!("{}.rev", x.what.seq));
        write_atomic(&file, &x.bytes).map_err(text)?;
        commands.push(format!(
            "  alligator node revocations put {}",
            shown(project, &file)
        ));
    }
    let folders = if dir.join("roots").is_dir() {
        "revocations/, roots/"
    } else {
        "revocations/"
    };
    Ok(msg(
        io.lang,
        "denyServer",
        &p!("service" => s.name, "caller" => caller.name, "dir" => shown(project, dir),
            "folders" => folders, "commands" => commands.join("\n"),
            "from" => shown(project, folder(caller))),
    ))
}

/// The tokens `allow` issued for the pair that are still valid: from the list next to the root,
/// and from `held/` if they are not in it (issued on another computer).
fn valid_tokens(list: &[Issued], held: &[Held], now: i64) -> Vec<Issued> {
    let mut v: Vec<Issued> = list.to_vec();
    for t in held {
        if !v.iter().any(|o| o.id == t.token.id) {
            v.push(t.token.clone());
        }
    }
    v.retain(|t| t.expires > now);
    v
}

pub fn deny_cmd(a: &Args, io: &mut Io) -> R<()> {
    let [caller, service] = a.positional.as_slice() else {
        return Err(fail("denyWho", p!()));
    };
    if caller == service {
        return Err(fail("allowSelf", p!("name" => service)));
    }
    let project = need_project(io)?;
    let nets = networks(&project)?;
    let net = find_network(&nets, &one(a, "network")?.unwrap_or(DEV.into()))?;
    let (from, to) = (settings(net, caller)?, settings(net, service)?);
    let file = root_file_of(a, io, &project, net)?;
    let (mut allowed, mut signed) = (read_allowed(&file)?, read_signed(&file)?);
    let now = io.now_ms() / 1000;
    let before = find_pair(&allowed, caller, service).cloned();
    let pair = pair_mut(&mut allowed, caller, service);
    let roots: Vec<Vec<u8>> = (net.roots.iter())
        .filter_map(|r| parse_root_id_text(r))
        .collect();
    let held: Vec<Held> = held_tokens(&from.path, &roots)
        .into_iter()
        .filter(|t| t.service.as_ref() == Some(service))
        .collect();
    let tokens = valid_tokens(&pair.tokens, &held, now);
    let open: Vec<&Issued> = (tokens.iter())
        .filter(|t| !is_revoked(&signed, &t.id))
        .collect();

    // the entry under `peers` goes only if `allow` wrote it and nobody changed it since
    let entry = from.config.peers.get(service);
    let ours = entry.is_some() && entry == pair.peers.as_ref();
    let changed = match ours {
        true => {
            let t = remove_in(&from.text, "peers", service)
                .ok_or_else(|| fail("newFileInvalid", p!("path" => from.path.display())))?;
            check_text(&from.path, &t)?;
            Some(t)
        }
        false => None,
    };

    // the root signs what is not revoked yet; a pq service without the root's key needs it too
    let pq_missing = |id: &[u8]| {
        root_id_profile(id) == "pq"
            && load_root_pq_keys(&folder(&to).join("roots"), &[id.to_vec()]).is_empty()
    };
    let known = (signed.iter()).find(|e| tokens.iter().any(|t| t.id == e.what.revocation_id));
    let mut root = known.map(|e| RootKey {
        id: e.what.root_id.clone(),
        pq: None,
    });
    let sign = !open.is_empty();
    if sign || root.as_ref().is_some_and(|r| pq_missing(&r.id)) {
        need_root_file(&file, net)?;
        let r = open_root_file(&file, io)?;
        let id = root_id_text(&r.root_id);
        if !to.config.roots.iter().any(|x| x.id == id) {
            return Err(fail(
                "allowForeignRoot",
                p!("name" => service, "path" => file.display()),
            ));
        }
        // signed by this root, the revocation of another root's token would count nowhere
        let other = (held.iter()).find(|t| {
            t.root.as_ref() != Some(&r.root_id) && open.iter().any(|o| o.id == t.token.id)
        });
        if let Some(t) = other {
            return Err(fail(
                "denyOtherRoot",
                p!("held" => shown(&project, &held_dir(&from.path).join(&t.file)),
                    "root" => root_id_text(t.root.as_deref().unwrap_or_default()),
                    "path" => file.display()),
            ));
        }
        for t in &open {
            note_token(pair, (*t).clone());
        }
        for t in &open {
            revoke_logged(&r, &file, &t.id, t.expires as u64).map_err(|e| log_fail(e, &file))?;
        }
        root = Some(RootKey {
            id: r.root_id.clone(),
            pq: r.mldsa.as_ref().map(|m| m.public_key.clone()),
        });
        signed = read_signed(&file)?;
    }

    // first the service that must refuse from now on, then the caller: `alligator dev` starts it
    // again when its node.json changes
    let entries: Vec<&SignedEntry> = (signed.iter())
        .filter(|e| tokens.iter().any(|t| t.id == e.what.revocation_id))
        .collect();
    let mut told = false;
    if let Some(root) = &root {
        told = net.name == DEV && tell_running(&to, root, &entries, a, io);
        if !told {
            store(folder(&to), root, &signed, now)?;
        }
    }
    for t in &held {
        remove_held_file(&from.path, &t.file)?;
    }
    pair.peers = None;
    pair.tokens.retain(|t| t.expires > now);
    if before.is_some_and(|b| b != *pair) || sign {
        write_allowed(&file, &allowed, &signed, now)?;
    }
    if let Some(t) = &changed {
        write_atomic(&from.path, t.as_bytes()).map_err(text)?;
    }

    if net.name == DEV {
        note_pair(&project, caller, service, false)?;
    }
    let names = p!("caller" => caller, "service" => service, "network" => net.name,
        "n" => entries.len(), "held" => shown(&project, &held_dir(&from.path)),
        "node" => shown(&project, &from.path), "option" => network_option(net));
    let key = match (sign || !held.is_empty() || ours, entries.is_empty()) {
        (true, false) => "denyDone",
        (true, true) => "denyExpired",
        (false, false) => "denyAgain",
        (false, true) => "denyNothing",
    };
    io.out(&msg(io.lang, key, &names));
    if entry.is_some() && !ours {
        io.out(&msg(io.lang, "denyPeerStays", &names));
    }
    if !entries.is_empty() {
        let t = match (net.name == DEV, told) {
            (true, true) => msg(io.lang, "denyTold", &names),
            (true, false) => msg(io.lang, "denyStored", &names),
            _ => server_text(io, &project, &to, &from, &entries)?,
        };
        io.out(&t);
    }
    io.out(&msg(io.lang, "denyRest", &names));
    if key != "denyNothing" {
        io.out(&msg(io.lang, "denyFinds", &names));
        io.out(&msg(io.lang, "denyBack", &names));
    }
    Ok(())
}
