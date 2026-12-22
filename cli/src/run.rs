//! `alligator run [node.json] [--engine rust|node|go] [--program file] [--module file.ts]…`
//! (PLANUNG 10.7): starts a node from its configuration with the admin API.
//!
//! - `rust` (default): the node runs in this process (`alligator::run::run_node`).
//! - `node`: Node.js runs `alligator/bin/node` (or `--program`), with the functions and
//!   streams of the modules (`--module` implies `node`).
//! - `go`: the program `alligator-node` (or `--program`), e.g. an own Go program with
//!   `RunNode`.
//!
//! Every engine prints one JSON line `{"peer","addresses","webSockets","local","discovery","methods"}`
//! on stdout; `alligator` shows it in the user's language and runs until the engine ends.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};

use alligator::engine::{Started, end_with_this_process, parse_started, resolve_node_engine};
use alligator::run::{RunOptions, run_node};

use crate::Io;
use crate::args::{Args, many, one};
use crate::i18n::{R, fail, msg, text};
use crate::p;

fn report(io: &mut Io, s: &Started) {
    io.out(&msg(io.lang, "running", &p!("peer" => s.peer)));
    for a in s.addresses.iter().chain(&s.web_sockets) {
        io.out(&msg(io.lang, "runListen", &p!("addr" => a)));
    }
    if let Some(l) = &s.local {
        io.out(&msg(io.lang, "runLocal", &p!("path" => l)));
    }
    for d in &s.discovery {
        io.out(&msg(io.lang, "runDiscovery", &p!("what" => d)));
    }
    io.err(&msg(io.lang, "runMethods", &p!("n" => s.methods)));
}

pub fn run_cmd(a: &Args, io: &mut Io) -> R<()> {
    let path = io.path(a.positional.first().map_or("node.json", |s| s));
    let modules: Vec<PathBuf> = many(a, "module").iter().map(|m| io.path(m)).collect();
    let engine = match one(a, "engine")? {
        Some(e) => e,
        None if !modules.is_empty() => "node".into(),
        None => "rust".into(),
    };
    if !modules.is_empty() && engine != "node" {
        return Err(fail("modulesNodeOnly", p!()));
    }
    let program = one(a, "program")?;
    match engine.as_str() {
        "rust" if program.is_none() => run_rust(&path, io),
        "rust" => Err(fail("programNotRust", p!())),
        "node" => {
            let script = match program {
                Some(p) => io.path(&p),
                None => node_engine(io)?,
            };
            let mut args = vec![script.display().to_string(), path.display().to_string()];
            for m in &modules {
                args.push("--module".into());
                args.push(m.display().to_string());
            }
            run_child("node", &args, io)
        }
        "go" => {
            let prog = program.map_or("alligator-node".into(), |p| {
                io.path(&p).display().to_string()
            });
            run_child(&prog, &[path.display().to_string()], io)
        }
        _ => Err(fail("engineUnknown", p!("engine" => engine))),
    }
}

fn run_rust(path: &std::path::Path, io: &mut Io) -> R<()> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(text)?;
    let lang = io.lang;
    rt.block_on(async {
        let n = run_node(
            path,
            RunOptions {
                on_handler_error: Some(std::sync::Arc::new(move |m: &str, e| {
                    let t = e.message.clone().unwrap_or_else(|| e.code.to_string());
                    eprintln!(
                        "{}",
                        msg(lang, "handlerError", &p!("method" => m, "text" => t))
                    );
                })),
                ..RunOptions::default()
            },
        )
        .await
        .map_err(text)?;
        report(
            io,
            &Started {
                peer: n.peer.clone(),
                addresses: n.addresses.clone(),
                web_sockets: n.web_sockets.clone(),
                local: n.local.clone(),
                discovery: n.discovery.clone(),
                methods: 0,
            },
        );
        io.flush();
        // until Ctrl+C; then stop cleanly (forwardings at the router are deleted, D7)
        let _ = tokio::signal::ctrl_c().await;
        alligator::run::stop_node(&n).await;
        Ok(())
    })
}

/// Path of the Node.js engine of the npm package `alligator`, resolved from the working directory.
fn node_engine(io: &Io) -> R<PathBuf> {
    resolve_node_engine(&io.cwd).ok_or_else(|| fail("nodeEngineMissing", p!()))
}

fn run_child(program: &str, args: &[String], io: &mut Io) -> R<()> {
    let mut child = Command::new(program)
        .args(args)
        .current_dir(&io.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| fail("engineStart", p!("program" => program, "text" => e)))?;
    // ends with alligator, also when it is killed; failing that, it just runs as before
    let _ = end_with_this_process(&child);
    let mut out = BufReader::new(child.stdout.take().expect("stdout"));
    let mut first = String::new();
    out.read_line(&mut first).map_err(text)?;
    let Some(started) = parse_started(&first) else {
        let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(1);
        return Err(fail(
            "engineFailed",
            p!("program" => program, "code" => code),
        ));
    };
    report(io, &started);
    io.flush();
    // further output of the engine goes through unchanged
    let mut rest = Vec::new();
    let _ = out.read_to_end(&mut rest);
    let _ = std::io::stdout().write_all(&rest);
    let status = child.wait().map_err(text)?;
    if status.success() {
        Ok(())
    } else {
        Err(fail(
            "engineFailed",
            p!("program" => program, "code" => status.code().unwrap_or(1)),
        ))
    }
}
