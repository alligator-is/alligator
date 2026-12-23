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
//! on stdout; `alligator` shows it in the user's language and runs until the engine ends. All
//! other lines of the engine go through unchanged, before and after the start line (PLANUNG BA5).

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use alligator::engine::{Started, end_with_this_process, parse_started, resolve_node_engine};
use alligator::run::{RunOptions, run_node};

use crate::Io;
use crate::args::{Args, many, one};
use crate::i18n::{R, fail, msg, text};
use crate::p;

/// How long `alligator` waits for the start line before it says what it waits for (PLANUNG BA9).
const START_HINT: Duration = Duration::from_secs(15);
/// How often `run_child` looks at the engine.
const TICK: Duration = Duration::from_millis(100);

/// Where the own functions and streams of the node come from, for the start text (PLANUNG BA9).
#[derive(Clone, Copy)]
enum Source<'a> {
    /// `--engine rust`: only the node's own methods
    Node,
    /// `--engine node` with `--module`
    Modules,
    /// an engine program (`alligator-node`, `alligator/bin/node`, `--program`)
    Program(&'a str),
}

fn report(io: &mut Io, s: &Started, from: Source) {
    io.out(&msg(io.lang, "running", &p!("peer" => s.peer)));
    if s.new_key {
        io.err(&msg(io.lang, "runNewKey", &p!()));
    }
    for a in s.addresses.iter().chain(&s.web_sockets) {
        io.out(&msg(io.lang, "runListen", &p!("addr" => a)));
    }
    if let Some(l) = &s.local {
        io.out(&msg(io.lang, "runLocal", &p!("path" => l)));
    }
    for d in &s.discovery {
        io.out(&msg(io.lang, "runDiscovery", &p!("what" => d)));
    }
    let line = match from {
        Source::Modules => msg(io.lang, "runModules", &p!("n" => s.methods)),
        Source::Program(prog) if s.methods > 0 => msg(
            io.lang,
            "runProgram",
            &p!("n" => s.methods, "program" => program_name(prog)),
        ),
        _ => msg(io.lang, "runStop", &p!()),
    };
    io.err(&line);
}

/// The file name of an engine program, without its folder.
fn program_name(program: &str) -> String {
    std::path::Path::new(program)
        .file_name()
        .map_or(program.into(), |n| n.to_string_lossy().into_owned())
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
            let from = if modules.is_empty() {
                Source::Program(&args[0])
            } else {
                Source::Modules
            };
            run_child("node", &args, from, io)
        }
        "go" => {
            let prog = program.map_or("alligator-node".into(), |p| {
                io.path(&p).display().to_string()
            });
            run_child(
                &prog,
                &[path.display().to_string()],
                Source::Program(&prog),
                io,
            )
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
                new_key: n.new_key,
            },
            Source::Node,
        );
        io.flush();
        // until Ctrl+C; then stop cleanly (forwardings at the router are deleted, D7)
        let _ = tokio::signal::ctrl_c().await;
        alligator::run::stop_node(&n).await;
        io.err(&msg(io.lang, "stopped", &p!()));
        Ok(())
    })
}

/// Path of the Node.js engine of the npm package `alligator`, resolved from the working directory.
fn node_engine(io: &Io) -> R<PathBuf> {
    resolve_node_engine(&io.cwd).ok_or_else(|| fail("nodeEngineMissing", p!()))
}

/// Counts Ctrl+C from now on instead of ending the process: the engine gets it too and
/// stops by itself; `run_child` then says so (PLANUNG BA5).
fn count_ctrl_c() -> Arc<AtomicUsize> {
    let n = Arc::new(AtomicUsize::new(0));
    let seen = n.clone();
    let (ready, wait) = mpsc::channel();
    std::thread::spawn(move || {
        let Ok(rt) = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        else {
            let _ = ready.send(());
            return;
        };
        rt.block_on(async {
            let mut first = Box::pin(tokio::signal::ctrl_c());
            // the handler stands once the future has been polled
            std::future::poll_fn(|cx| {
                let r = first.as_mut().poll(cx);
                let _ = ready.send(());
                r
            })
            .await
            .ok();
            seen.fetch_add(1, Ordering::SeqCst);
            while tokio::signal::ctrl_c().await.is_ok() {
                seen.fetch_add(1, Ordering::SeqCst);
            }
        });
    });
    let _ = wait.recv_timeout(Duration::from_secs(1));
    n
}

/// What the reader of the engine's stdout reports: the start line, or the end of the output.
enum Engine {
    Started(Started),
    Ended,
}

/// Reads the engine's stdout: the first line that is a start line goes to `tx`, every other
/// line through to stdout unchanged (PLANUNG BA5). After the start line it waits for `shown`,
/// so that the engine's next lines come after the start text.
fn forward(out: impl Read, tx: mpsc::Sender<Engine>, shown: mpsc::Receiver<()>) {
    let mut out = BufReader::new(out);
    let mut started = false;
    let mut line = Vec::new();
    loop {
        line.clear();
        match out.read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        if !started && let Some(s) = parse_started(&String::from_utf8_lossy(&line)) {
            started = true;
            let _ = tx.send(Engine::Started(s));
            let _ = shown.recv();
            continue;
        }
        let mut o = std::io::stdout().lock();
        let _ = o.write_all(&line);
        let _ = o.flush();
    }
    let _ = tx.send(Engine::Ended);
}

fn run_child(program: &str, args: &[String], from: Source, io: &mut Io) -> R<()> {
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
    let ctrl_c = count_ctrl_c();
    let (tx, rx) = mpsc::channel();
    let (shown, wait_shown) = mpsc::channel();
    let out = child.stdout.take().expect("stdout");
    std::thread::spawn(move || forward(out, tx, wait_shown));
    // the script rather than `node`
    let name = match from {
        Source::Program(p) => program_name(p),
        _ => program_name(program),
    };
    let since = Instant::now();
    let (mut started, mut hinted, mut ended) = (false, false, false);
    let seen = |e: Engine, started: &mut bool, ended: &mut bool, io: &mut Io| match e {
        Engine::Started(s) => {
            *started = true;
            report(io, &s, from);
            io.flush();
            let _ = shown.send(());
        }
        Engine::Ended => *ended = true,
    };
    let status = loop {
        if ended {
            std::thread::sleep(TICK);
        } else {
            match rx.recv_timeout(TICK) {
                Ok(e) => seen(e, &mut started, &mut ended, io),
                Err(RecvTimeoutError::Disconnected) => ended = true,
                Err(RecvTimeoutError::Timeout) => {}
            }
        }
        if !started && !hinted && since.elapsed() >= START_HINT {
            hinted = true;
            io.err(&msg(
                io.lang,
                "engineNoStart",
                &p!("program" => name, "s" => START_HINT.as_secs()),
            ));
        }
        if ctrl_c.load(Ordering::SeqCst) >= 2 {
            let _ = child.kill(); // the second Ctrl+C ends the engine at once
        }
        if let Ok(Some(st)) = child.try_wait() {
            break st;
        }
    };
    // what the engine wrote just before its end, at most a moment longer
    while !ended {
        match rx.recv_timeout(Duration::from_secs(1)) {
            Ok(e) => seen(e, &mut started, &mut ended, io),
            Err(_) => break,
        }
    }
    if ctrl_c.load(Ordering::SeqCst) > 0 {
        io.err(&msg(io.lang, "stopped", &p!()));
        return Ok(());
    }
    if status.success() && started {
        Ok(())
    } else {
        Err(fail(
            "engineFailed",
            p!("program" => program, "code" => status.code().unwrap_or(1)),
        ))
    }
}
