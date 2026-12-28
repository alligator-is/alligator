//! `alligator run`: starts a service or a node once, until it ends (PLANUNG 10.7, PN14).
//!
//! - `run <service> [--network dev] [-- args…]`: builds the service as for a server (Rust with
//!   `--release`) and starts its program with its settings of the network, the same way in every
//!   language. Its output comes unchanged, its exit code becomes that of the command.
//! - `run [node.json] [--engine rust|node|go] [--program file] [-- args…]`: a node without own
//!   methods, with the admin API. `rust` (default) runs it in this process
//!   (`alligator::run::run_node`), `node` with `alligator/bin/node`, `go` with `alligator-node`;
//!   `--program` takes another program instead, which gets the arguments after `--`.
//!
//! Code comes first when both would fit, see [`what`].
//!
//! Every engine prints one JSON line `{"peer","addresses","webSockets","quic","local","discovery","methods"}`
//! on stdout; `alligator` shows it in the user's language and runs until the engine ends. All
//! other lines of the engine go through unchanged, before and after the start line (PLANUNG BA5).

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::task::Poll;
use std::time::{Duration, Instant};

use alligator::engine::{Started, end_with_this_process, parse_started, resolve_node_engine};
use alligator::run::{RunOptions, run_node};
use alligator::small_quic_buffer;

use crate::Io;
use crate::app_key::{ready_app_key, warn_weak_with_dht};
use crate::args::{Args, one};
use crate::i18n::{R, fail, msg, text};
use crate::new::project_dir;
use crate::new_files::code_name;
use crate::node_target::DEFAULT_NODE;
use crate::p;
use crate::service::{
    Show, Unit, app_name, build, code_of, prepare, say, service_name, service_names, unit,
};

/// How long `alligator` waits for the start line before it says what it waits for (PLANUNG BA9).
const START_HINT: Duration = Duration::from_secs(15);
/// How often `run_child` looks at the engine.
const TICK: Duration = Duration::from_millis(100);

/// Where the own functions and streams of the node come from, for the start text (PLANUNG BA9).
#[derive(Clone, Copy)]
enum Source<'a> {
    /// `--engine rust`: only the node's own methods
    Node,
    /// an engine program (`alligator-node`, `alligator/bin/node`, `--program`)
    Program(&'a str),
}

fn report(io: &mut Io, s: &Started, from: Source) {
    io.out(&msg(io.lang, "running", &p!("peer" => s.peer)));
    if s.new_key {
        io.err(&msg(io.lang, "runNewKey", &p!()));
    }
    if s.seed_readable {
        io.err(&format!("  {}", msg(io.lang, "seedReadable", &p!())));
    }
    for a in s.addresses.iter().chain(&s.web_sockets) {
        io.out(&msg(io.lang, "runListen", &p!("addr" => a)));
    }
    for a in &s.quic {
        let addr = format!("{a} (QUIC)");
        io.out(&msg(io.lang, "runListen", &p!("addr" => addr)));
    }
    if quic_only(s) {
        io.err(&msg(io.lang, "runQuicOnly", &p!()));
    }
    if let Some(bytes) = small_quic_buffer().filter(|_| !s.quic.is_empty()) {
        let kb = bytes / 1024;
        io.err(&msg(io.lang, "runQuicBuffer", &p!("kb" => kb)));
    }
    if let Some(l) = &s.local {
        io.out(&msg(io.lang, "runLocal", &p!("path" => l)));
    }
    for d in &s.discovery {
        io.out(&msg(io.lang, "runDiscovery", &p!("what" => d)));
    }
    if let (Some(port), Some(taken)) = (s.dht_port, s.dht_port_taken) {
        io.err(&msg(
            io.lang,
            "runDhtPort",
            &p!("port" => port, "taken" => taken),
        ));
    }
    if let Some(text) = &s.pkarr_error {
        io.err(&msg(io.lang, "runPkarr", &p!("text" => text)));
    }
    if s.discovery.iter().any(|d| d == "mainline") {
        io.err(&msg(io.lang, "runMainline", &p!()));
    }
    let line = match from {
        Source::Program(prog) if s.methods > 0 => msg(
            io.lang,
            "runProgram",
            &p!("n" => s.methods, "program" => program_name(prog)),
        ),
        _ => msg(io.lang, "runStop", &p!()),
    };
    io.err(&line);
}

/// Whether the node listens over QUIC alone: not every node has QUIC, and not every network lets UDP
/// through (SPEC 3.2).
fn quic_only(s: &Started) -> bool {
    !s.quic.is_empty() && s.addresses.is_empty() && s.web_sockets.is_empty()
}

/// The file name of an engine program, without its folder.
fn program_name(program: &str) -> String {
    Path::new(program)
        .file_name()
        .map_or(program.into(), |n| n.to_string_lossy().into_owned())
}

/// What `run` starts.
enum What {
    Service(Unit),
    /// a node without own methods, from this node.json
    Node(PathBuf),
}

/// What `run <arg>` means; without an argument this folder. Code comes first, so that nobody
/// gets a node without the methods next to it: a service of the project (its name or folder) or
/// a folder with a package file is a service, also with a `node.json` in it. Otherwise it is a
/// node without own methods: the file `node.json` itself, or a folder with one.
fn what(a: &Args, io: &Io) -> R<What> {
    let arg = match a.positional.as_slice() {
        [] => ".",
        [x] => x.as_str(),
        _ => return Err(fail("runOne", p!())),
    };
    let network = one(a, "network")?;
    let path = io.path(arg);
    let own = project_dir(io).is_some_and(|p| {
        service_name(arg, &p, io).is_some() || app_name(arg, &p, io).is_some() // `unit` names the app
    });
    if own || code_of(&path).is_some() {
        return unit(arg, network.as_deref(), io).map(What::Service);
    }
    if network.is_some() && (path.is_file() || path.join(DEFAULT_NODE).is_file()) {
        return Err(fail("networkNoProject", p!()));
    }
    let here = service_names(io);
    if path.join(DEFAULT_NODE).is_file() || (a.positional.is_empty() && here.is_empty()) {
        return Ok(What::Node(path.join(DEFAULT_NODE)));
    }
    // a missing node.json: whoever reads it says so
    if path.is_file() || arg.ends_with(".json") {
        return Ok(What::Node(path));
    }
    Err(match (a.positional.is_empty(), here.is_empty()) {
        (true, _) => fail("runWhich", p!("services" => here.join(", "))),
        (_, true) => fail("runNothing", p!("name" => arg)),
        (_, false) => fail(
            "runNoService",
            p!("name" => arg, "services" => here.join(", ")),
        ),
    })
}

/// Runs what is meant until it ends; the exit code.
pub fn run_cmd(a: &Args, io: &mut Io) -> R<i32> {
    let engine = one(a, "engine")?;
    let program = one(a, "program")?;
    let path = match what(a, io)? {
        What::Service(_) if engine.is_some() || program.is_some() => {
            return Err(fail("engineNoService", p!()));
        }
        What::Service(mut u) => {
            u.args = a.after.clone();
            ready_app_key(&u.node_json, io)?;
            warn_weak_with_dht(&u.node_json, io);
            return run_service(&u, io);
        }
        What::Node(path) => path,
    };
    if program.is_none() && !a.after.is_empty() {
        return Err(fail("argsNoProgram", p!()));
    }
    ready_app_key(&path, io)?;
    warn_weak_with_dht(&path, io);
    let args = |first: Vec<String>| {
        let mut all = first;
        all.push(path.display().to_string());
        all.extend(a.after.iter().cloned());
        all
    };
    match engine.as_deref().unwrap_or("rust") {
        "rust" if program.is_none() => run_rust(&path, io),
        "rust" => Err(fail("programNotRust", p!())),
        "node" => {
            let script = match program {
                Some(p) => io.path(&p),
                None => node_engine(io)?,
            };
            let args = args(vec![script.display().to_string()]);
            run_child("node", &args, Source::Program(&args[0]), io)
        }
        "go" => {
            let prog = program.map_or("alligator-node".into(), |p| {
                io.path(&p).display().to_string()
            });
            run_child(&prog, &args(vec![]), Source::Program(&prog), io)
        }
        x => Err(fail("engineUnknown", p!("engine" => x))),
    }?;
    Ok(0)
}

/// Builds a service and runs its program until it ends, with this terminal: its output and its
/// exit code are those of the command.
///
/// Rust is built with `--release`: what `run` starts is meant for use, as the image from the
/// Dockerfile, and without optimization a caller waits more than twice as long for its connection
/// (PLANUNG PN1, step 7). For quick builds while writing code there is `dev`.
fn run_service(u: &Unit, io: &mut Io) -> R<i32> {
    let s = Show {
        label: None,
        lang: io.lang,
    };
    say(
        &s,
        "runBuild",
        p!("name" => u.name, "code" => code_name(u.code)),
    );
    prepare(u, &s)?;
    // one program per network, so that the service can run in two at the same time
    let to = match &u.network {
        Some(n) => format!("run/{}-{n}", u.name),
        None => format!("run/{}", u.name),
    };
    let mut c = build(u, &to, true, &s)?;
    c.arg(&u.node_json).args(&u.args).stdin(Stdio::inherit());
    io.flush();
    hand_over(c)
}

/// The program takes the place of this process: signals and the exit code are its own.
#[cfg(unix)]
fn hand_over(mut c: Command) -> R<i32> {
    use std::os::unix::process::CommandExt;
    let program = c.get_program().to_string_lossy().into_owned();
    let e = c.exec();
    Err(fail(
        "devToolMissing",
        p!("program" => program, "text" => e),
    ))
}

/// Windows cannot replace a process: this one waits. The program gets Ctrl+C itself and stops
/// cleanly; a second Ctrl+C ends it at once. It ends with this process, also when that is killed.
#[cfg(not(unix))]
fn hand_over(mut c: Command) -> R<i32> {
    let program = c.get_program().to_string_lossy().into_owned();
    let ctrl_c = count_ctrl_c();
    let mut child = c
        .spawn()
        .map_err(|e| fail("devToolMissing", p!("program" => program, "text" => e)))?;
    let _ = end_with_this_process(&child);
    loop {
        if let Some(st) = child.try_wait().map_err(text)? {
            return Ok(st.code().unwrap_or(1));
        }
        if ctrl_c.load(Ordering::SeqCst) >= 2 {
            let _ = child.kill();
        }
        std::thread::sleep(TICK);
    }
}

fn run_rust(path: &Path, io: &mut Io) -> R<()> {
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
                    let line = msg(lang, "handlerError", &p!("method" => m, "text" => t));
                    eprintln!("{}", crate::shown::shown(&line));
                })),
                on_token_ends: Some(std::sync::Arc::new(move |t: &alligator::TokenEnd| {
                    let peer = (t.peer.as_ref()).map_or("-".into(), alligator::peer_id_text);
                    let until = alligator::authorizer::datalog_time(t.until as i64);
                    let params = p!("peer" => peer, "until" => until);
                    eprintln!("{}", msg(lang, "tokenEnds", &params));
                })),
                ..RunOptions::default()
            },
        )
        .await
        .map_err(text)?;
        // Ctrl+C or SIGTERM, which containers and systemd send. The handler stands once the future
        // has been polled, so before the report says that the node runs.
        let mut stop = std::pin::pin!(crate::dev::stop_signal());
        let early = std::future::poll_fn(|cx| Poll::Ready(stop.as_mut().poll(cx).is_ready())).await;
        report(
            io,
            &Started {
                peer: n.peer.clone(),
                addresses: n.addresses.clone(),
                web_sockets: n.web_sockets.clone(),
                quic: n.quic.clone(),
                local: n.local.clone(),
                discovery: n.discovery.clone(),
                methods: 0,
                new_key: n.new_key,
                seed_readable: n.seed_readable,
                dht_port: n.dht_port,
                dht_port_taken: n.dht_port_taken,
                pkarr_error: n.pkarr_error.clone(),
            },
            Source::Node,
        );
        io.flush();
        if !early {
            stop.await;
        }
        // stop cleanly (forwardings at the router are deleted, D7)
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
        Source::Node => program_name(program),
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
