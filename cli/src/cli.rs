//! Dispatch of the commands and `node init|check` (PLANUNG 9.3; SPEC 11).

use alligator::app_key::{APP_KEY_FILE, names_of, new_app_key};
use alligator::config::{LoadedNode, NodeInit, config_summary, load_node_config, node_init_json};
use alligator::revocations::load_root_pq_keys;
use alligator::roots::{root_id_profile, root_id_text};
use alligator::text::trim_text;

use crate::app_key::{app_key_arg, node_files_with_key, weak_app_key_text, write_app_key};
use crate::args::{Args, flag, many, one, parse_args, split_dashes};
use crate::dev::dev_cmd;
use crate::i18n::{Lang, R, error_text, fail, msg, text};
use crate::invite::{accept_new_node, init_from_invite, invite_command};
use crate::new::{new_command, take_code_lang};
use crate::node::node_command;
use crate::roots::{MAX_DAYS, root_command};
use crate::run::run_cmd;
use crate::ticket::{ticket_create, ticket_show};
use crate::types::types_cmd;
use crate::{Io, p, to_hex, write_new};

/// `"invite"` with the groups this node may give out itself (SPEC 11.4), for
/// `node init --invite … --group g`.
pub(crate) fn with_invite_groups(json_text: &str, groups: &[String]) -> String {
    match json_text.strip_suffix("\n}\n") {
        Some(body) if !groups.is_empty() => format!(
            "{body},\n  \"invite\": {{\"groups\": {}, \"confirm\": false}}\n}}\n",
            serde_json::json!(groups)
        ),
        _ => json_text.to_string(),
    }
}

fn node_init(a: &Args, io: &mut Io) -> R<()> {
    // node init --invite (PLANUNG 68.6): appKey and profile from the invitation
    let invite = match one(a, "invite")? {
        Some(s) => Some(init_from_invite(a, io, &s)?),
        None => None,
    };
    let dir = io.path(&one(a, "dir")?.unwrap_or(".".into()));
    // without a given key this is a new network with a random one, in a file of its own (PLANUNG AK1)
    let from_file = one(a, "app-key-file")?.map(|f| io.path(&f));
    let given = app_key_arg(a, io)?;
    let new_key = (invite.is_none() && given.is_none()).then(new_app_key);
    let key_file = match &given {
        Some(k) if from_file.is_some() => Some(k.clone()),
        _ => new_key.clone(),
    };
    let files = node_files_with_key(&dir, key_file.is_some());
    let there: Vec<String> = files
        .iter()
        // --app-key-file may be the app.key that is already here
        .filter(|f| f.exists() && from_file.as_ref() != Some(f))
        .map(|f| f.display().to_string())
        .collect();
    if !there.is_empty() {
        return Err(fail("nodeFilesExist", p!("files" => there.join(", "))));
    }
    let roots: Vec<String> = many(a, "root")
        .iter()
        .map(|r| {
            let p = io.path(r);
            if p.is_file() {
                trim_text(&std::fs::read_to_string(p).unwrap_or_default()).to_string()
            } else {
                r.clone()
            }
        })
        .collect();
    let (app_key, profile) = match &invite {
        Some((_, _, net, profile)) => (Some(net.clone()), Some(profile.clone())),
        None => (given.filter(|_| from_file.is_none()), one(a, "profile")?),
    };
    let listen = many(a, "listen");
    let init = NodeInit {
        app_key,
        app_key_file: key_file.is_some().then(|| APP_KEY_FILE.into()),
        profile,
        // an invited node often only calls: it listens only where it is told to (PLANUNG PN2)
        listen: (invite.is_some() || !listen.is_empty()).then_some(listen),
        roots,
    };
    let issues_text = |issues: Vec<alligator::config::ConfigIssue>| {
        let t: Vec<String> = issues
            .iter()
            .map(|x| format!("{}: {}", x.path, x.message))
            .collect();
        text(t.join("; "))
    };
    let json_text = node_init_json(&init).map_err(issues_text)?;
    let json_text = with_invite_groups(&json_text, &many(a, "group"));
    let raw: serde_json::Value = serde_json::from_str(&json_text).map_err(text)?;
    alligator::config::check_node_config(&raw).map_err(issues_text)?;
    std::fs::create_dir_all(&dir).map_err(text)?;
    write_new(
        &files[0],
        format!("{}\n", to_hex(&io.random(32))).as_bytes(),
        true,
    )?;
    write_new(&files[1], json_text.as_bytes(), false)?;
    write_new(
        &files[2],
        msg(io.lang, "accessTemplate", &p!()).as_bytes(),
        false,
    )?;
    if let Some(k) = key_file.filter(|_| !files[3].exists()) {
        write_app_key(&files[3], &k)?;
    }
    io.err(&msg(io.lang, "nodeCreated", &p!("dir" => dir.display())));
    if new_key.is_some() {
        let path = p!("path" => files[3].display());
        io.err(&msg(io.lang, "nodeNewNetwork", &path));
    }
    let loaded = load_node_config(&files[1]).map_err(text)?;
    io.out(&config_summary(&loaded));
    warn_weak(&loaded, io);
    if let Some((text, inv, _, _)) = &invite {
        accept_new_node(a, io, &files[1], text, inv)?;
    }
    Ok(())
}

/// Warns if the `appKey` of this node can be guessed (PLANUNG AK8).
fn warn_weak(n: &LoadedNode, io: &mut Io) {
    if let Some(t) = weak_app_key_text(&n.config.app_key, &names_of(&n.path), io.lang) {
        io.err(&t);
    }
}

fn node_check(a: &Args, io: &mut Io) -> R<()> {
    let path = io.path(a.positional.first().map_or("node.json", |s| s));
    let loaded = load_node_config(&path).map_err(text)?;
    io.out(&config_summary(&loaded));
    if loaded.seed_readable {
        io.err(&msg(io.lang, "seedReadable", &p!()));
    }
    warn_weak(&loaded, io);
    // trustGroupsFrom (4e.6, PLANUNG GZ6): entries outside roots count nothing (typo?);
    // several unrestricted roots without it all confirm groups (BR9).
    let c = &loaded.config;
    let roots: Vec<Vec<u8>> = c
        .roots
        .iter()
        .filter_map(|r| alligator::roots::parse_root_id_text(&r.id))
        .collect();
    let unrestricted = c.roots.iter().filter(|r| r.scope.is_none()).count();
    // Without its ML-DSA key nothing a hybrid root revokes can be checked (11.4). In profile pq the first token
    // brings it; here nobody has to notice that it is missing (PLANUNG DK40).
    if c.profile == "classic" {
        let dir = path.with_file_name("roots");
        for id in roots.iter().filter(|id| root_id_profile(id) == "pq") {
            if load_root_pq_keys(&dir, std::slice::from_ref(id)).is_empty() {
                let file = dir.join(format!("{}.pq", to_hex(id)));
                let p = p!("root" => root_id_text(id), "path" => file.display());
                io.err(&msg(io.lang, "rootKeyMissing", &p));
            }
        }
    }
    // A scope with the prefix "" leaves methods unrestricted (PLANUNG BR3).
    for r in &c.roots {
        if r.scope
            .as_ref()
            .is_some_and(|s| s.prefixes.iter().any(String::is_empty))
        {
            io.err(&msg(io.lang, "scopeAllMethods", &p!("root" => r.id)));
        }
    }
    match &c.trust_groups_from {
        Some(t) => {
            for r in t {
                if alligator::roots::parse_root_id_text(r).is_some_and(|id| !roots.contains(&id)) {
                    io.err(&msg(io.lang, "trustUnknownRoot", &p!("root" => r)));
                }
            }
        }
        None if unrestricted > 1 => {
            io.err(&msg(io.lang, "trustAllRoots", &p!("n" => unrestricted)));
        }
        None => {}
    }
    if !c.forward.is_empty() {
        let names: Vec<&str> = c.forward.keys().map(String::as_str).collect();
        io.err(&msg(
            io.lang,
            "forwardTargets",
            &p!("names" => names.join(", ")),
        ));
    }
    Ok(())
}

type Command = fn(&Args, &mut Io) -> R<()>;

fn command(group: &str, cmd: &str) -> Option<Command> {
    match (group, cmd) {
        ("new", c) => new_command(c),
        ("network", "add") => Some(crate::allow::network_add),
        ("network", "renew") => Some(crate::network_renew::network_renew),
        ("node", "init") => Some(node_init),
        ("node", "check") => Some(node_check),
        ("node", c) => node_command(c),
        ("ticket", "create") => Some(ticket_create),
        ("ticket", "show") => Some(ticket_show),
        ("root" | "token", _) => root_command(group, cmd),
        ("partner", c) => crate::partner::partner_command(c),
        ("invite", c) => invite_command(c),
        ("release", c) => crate::release::release_command(c),
        ("privacy", "report") => Some(crate::privacy_report::report_cmd),
        _ => None,
    }
}

/// `alligator --version` (without a command; `release sign --version 1.2.3` takes a value).
fn version_only(argv: &[String]) -> R<bool> {
    let argv = split_dashes(argv).0;
    let Some(i) = argv.iter().position(|x| x == "--version") else {
        return Ok(false);
    };
    if argv.get(i + 1).is_some_and(|x| !x.starts_with("--")) {
        return Ok(false);
    }
    let mut rest = argv.to_vec();
    rest.remove(i);
    Ok(parse_args(&rest)?.positional.is_empty())
}

fn dispatch(argv: &[String], io: &mut Io) -> R<i32> {
    if version_only(argv)? {
        io.out(&format!("alligator {}", env!("CARGO_PKG_VERSION")));
        return Ok(0);
    }
    let mut a = parse_args(argv)?;
    take_code_lang(&mut a);
    match one(&a, "lang")?.as_deref() {
        None => {}
        Some("de") => io.lang = Lang::De,
        Some("en") => io.lang = Lang::En,
        Some(_) => return Err(fail("langUnknown", p!())),
    }
    let group = a.positional.first().cloned().unwrap_or_default();
    if !a.after.is_empty() && !matches!(group.as_str(), "run" | "dev") {
        return Err(fail("argsNoProgram", p!()));
    }
    let cmd = a.positional.get(1).cloned().unwrap_or_default();
    if group == "run" && !flag(&a, "help") {
        a.positional.remove(0);
        return run_cmd(&a, io);
    }
    if group == "dev" && !flag(&a, "help") {
        a.positional.remove(0);
        dev_cmd(&a, io)?;
        return Ok(0);
    }
    if group == "allow" && !flag(&a, "help") {
        a.positional.remove(0);
        crate::allow::allow_cmd(&a, io)?;
        return Ok(0);
    }
    if group == "types" && !flag(&a, "help") {
        a.positional.remove(0);
        types_cmd(&a, io)?;
        return Ok(0);
    }
    if group == "deny" && !flag(&a, "help") {
        a.positional.remove(0);
        crate::deny::deny_cmd(&a, io)?;
        return Ok(0);
    }
    if group == "ui" && !flag(&a, "help") {
        a.positional.remove(0);
        crate::ui::ui_cmd(&a, io)?;
        return Ok(0);
    }
    let f = command(&group, &cmd);
    match f {
        Some(f) if !flag(&a, "help") => {
            a.positional.drain(..2);
            f(&a, io)?;
            Ok(0)
        }
        _ => {
            io.out(&msg(io.lang, "help", &p!("days" => MAX_DAYS)));
            let known = f.is_some()
                || matches!(
                    group.as_str(),
                    "" | "allow" | "deny" | "dev" | "run" | "types" | "ui"
                );
            Ok(if known { 0 } else { 2 })
        }
    }
}

/// Runs a command; returns the exit code.
pub fn run(argv: &[String], io: &mut Io) -> i32 {
    match dispatch(argv, io) {
        Ok(c) => c,
        Err(e) => {
            let t = error_text(io.lang, &e);
            io.err(&msg(io.lang, "error", &p!("text" => t)));
            1
        }
    }
}
