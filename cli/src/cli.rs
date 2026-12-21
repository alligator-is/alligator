//! Dispatch of the commands and `node init|check` (PLANUNG 9.3; SPEC 11).

use alligator::config::{check_node_config, config_summary, load_node_config};
use serde_json::{Value as J, json};

use crate::args::{Args, flag, many, one, parse_args};
use crate::i18n::{Lang, R, error_text, fail, msg, text};
use crate::node::node_command;
use crate::roots::{MAX_DAYS, root_command};
use crate::run::run_cmd;
use crate::ticket::{ticket_create, ticket_show};
use crate::{Io, p, to_hex, write_new};

fn node_init(a: &Args, io: &mut Io) -> R<()> {
    let dir = io.path(&one(a, "dir")?.unwrap_or(".".into()));
    let files: Vec<_> = ["node.seed", "node.json", "access.datalog"]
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
    let listen = match many(a, "listen") {
        l if l.is_empty() => vec!["/ip4/0.0.0.0/tcp/4100".to_string()],
        l => l,
    };
    // in this order in the file
    let mut fields: Vec<(&str, J)> = vec![("v", json!(1)), ("seed", json!("node.seed"))];
    if let Some(k) = one(a, "app-key")? {
        fields.push(("appKey", json!(k)));
    }
    fields.extend([
        ("profile", json!(one(a, "profile")?.unwrap_or("pq".into()))),
        ("listen", json!(listen)),
        ("roots", json!(roots)),
        ("mode", json!("closed")),
        ("access", json!("access.datalog")),
    ]);
    let obj: serde_json::Map<String, J> = fields
        .iter()
        .map(|(k, v)| (k.to_string(), v.clone()))
        .collect();
    if let Err(issues) = check_node_config(&J::Object(obj)) {
        let t: Vec<String> = issues
            .iter()
            .map(|x| format!("{}: {}", x.path, x.message))
            .collect();
        return Err(text(t.join("; ")));
    }
    std::fs::create_dir_all(&dir).map_err(text)?;
    write_new(
        &files[0],
        format!("{}\n", to_hex(&io.random(32))).as_bytes(),
        true,
    )?;
    write_new(
        &files[1],
        format!("{}\n", pretty(&fields)).as_bytes(),
        false,
    )?;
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

/// JSON with two spaces, keys in the given order (like `JSON.stringify(x, null, 2)`).
fn pretty(fields: &[(&str, J)]) -> String {
    let value = |v: &J| match v {
        J::Array(a) if a.is_empty() => "[]".to_string(),
        J::Array(a) => format!(
            "[\n{}\n  ]",
            a.iter()
                .map(|x| format!("    {x}"))
                .collect::<Vec<_>>()
                .join(",\n")
        ),
        _ => v.to_string(),
    };
    let body: Vec<String> = fields
        .iter()
        .map(|(k, v)| format!("  \"{k}\": {}", value(v)))
        .collect();
    format!("{{\n{}\n}}", body.join(",\n"))
}

fn node_check(a: &Args, io: &mut Io) -> R<()> {
    let path = io.path(a.positional.first().map_or("node.json", |s| s));
    let loaded = load_node_config(&path).map_err(text)?;
    io.out(&config_summary(&loaded));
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
