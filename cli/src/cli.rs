//! Dispatch of the commands and `node init|check` (PLANUNG 9.3; SPEC 11).

use alligator::config::{NodeInit, config_summary, load_node_config, node_init_json};

use crate::args::{Args, flag, many, one, parse_args};
use crate::i18n::{Lang, R, error_text, fail, msg, text};
use crate::node::node_command;
use crate::roots::{MAX_DAYS, root_command};
use crate::run::run_cmd;
use crate::ticket::{ticket_create, ticket_show};
use crate::{Io, p, to_hex, write_new};

fn node_init(a: &Args, io: &mut Io) -> R<()> {
    let dir = io.path(&one(a, "dir")?.unwrap_or(".".into()));
    let files: Vec<_> = alligator::config::NODE_FILES
        .iter()
        .map(|f| dir.join(f))
        .collect();
    let there: Vec<String> = files
        .iter()
        .filter(|f| f.exists())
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
                std::fs::read_to_string(p)
                    .unwrap_or_default()
                    .trim()
                    .to_string()
            } else {
                r.clone()
            }
        })
        .collect();
    let init = NodeInit {
        app_key: one(a, "app-key")?,
        profile: one(a, "profile")?,
        listen: many(a, "listen"),
        roots,
    };
    let json_text = node_init_json(&init).map_err(|issues| {
        let t: Vec<String> = issues
            .iter()
            .map(|x| format!("{}: {}", x.path, x.message))
            .collect();
        text(t.join("; "))
    })?;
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
    io.err(&msg(io.lang, "nodeCreated", &p!("dir" => dir.display())));
    let loaded = load_node_config(&files[1]).map_err(text)?;
    io.out(&config_summary(&loaded));
    Ok(())
}

fn node_check(a: &Args, io: &mut Io) -> R<()> {
    let path = io.path(a.positional.first().map_or("node.json", |s| s));
    let loaded = load_node_config(&path).map_err(text)?;
    io.out(&config_summary(&loaded));
    // trustGroupsFrom (4e.6, PLANUNG GZ6): entries outside roots count nothing (typo?);
    // several unrestricted roots without it all confirm groups (BR9).
    let c = &loaded.config;
    let roots: Vec<Vec<u8>> = c
        .roots
        .iter()
        .filter_map(|r| alligator::roots::parse_root_id_text(&r.id))
        .collect();
    let unrestricted = c.roots.iter().filter(|r| r.scope.is_none()).count();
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
    Ok(())
}

type Command = fn(&Args, &mut Io) -> R<()>;

fn command(group: &str, cmd: &str) -> Option<Command> {
    match (group, cmd) {
        ("node", "init") => Some(node_init),
        ("node", "check") => Some(node_check),
        ("node", c) => node_command(c),
        ("ticket", "create") => Some(ticket_create),
        ("ticket", "show") => Some(ticket_show),
        ("root" | "token", _) => root_command(group, cmd),
        ("release", c) => crate::release::release_command(c),
        _ => None,
    }
}

fn dispatch(argv: &[String], io: &mut Io) -> R<i32> {
    let mut a = parse_args(argv)?;
    match one(&a, "lang")?.as_deref() {
        None => {}
        Some("de") => io.lang = Lang::De,
        Some("en") => io.lang = Lang::En,
        Some(_) => return Err(fail("langUnknown", p!())),
    }
    let group = a.positional.first().cloned().unwrap_or_default();
    let cmd = a.positional.get(1).cloned().unwrap_or_default();
    if group == "run" && !flag(&a, "help") {
        a.positional.remove(0);
        run_cmd(&a, io)?;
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
            let known = f.is_some() || matches!(group.as_str(), "" | "run" | "ui");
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
