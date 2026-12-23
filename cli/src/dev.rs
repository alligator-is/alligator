//! `alligator dev [name]… [--network dev]` (PLANUNG PN1): builds the services of a project (or
//! the one in this folder) with the tools of their language, starts them with their settings
//! of a network and shows their output with the name in front. After a change of the code or the
//! settings a service is built and started again; if the build fails, the old one keeps running.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{Duration, Instant};

use alligator::engine::end_with_this_process;
use serde_json::Value as J;

use crate::Io;
use crate::args::{Args, one};
use crate::i18n::{Lang, R, fail, msg, text};
use crate::new::{DEV, folders, project_dir};
use crate::new_files::{Code, code_name};
use crate::p;

/// How often the files are looked at; a change counts once two looks see the same.
const TICK: Duration = Duration::from_millis(300);
/// How long a service may take to stop after Ctrl+C or SIGTERM.
const STOP: Duration = Duration::from_secs(5);
/// Folders that are no source code.
const SKIP_DIRS: &[&str] = &["target", "node_modules", "dist"];
/// Files the build itself writes.
const SKIP_FILES: &[&str] = &["Cargo.lock", "go.sum", "package-lock.json"];
const SETTINGS: &[&str] = &["node.json", "access.datalog"];
/// Notes in `node_modules` that the packages of `package.json` are there.
const INSTALLED: &str = "node_modules/.alligator-dev";

/// States of the stop flag. Ctrl+C reaches the services too, SIGTERM only this process.
const RUN: u8 = 0;
const CTRL_C: u8 = 1;
#[cfg(unix)]
const TERM: u8 = 2;

/// One service: its code and its settings in the chosen network.
#[derive(Clone, Debug)]
struct Unit {
    name: String,
    dir: PathBuf,
    code: Code,
    node_json: PathBuf,
    /// Folder for the built programs, outside the source code.
    out: PathBuf,
}

/// The language of the code in `dir`, from its package file.
fn code_of(dir: &Path) -> Option<Code> {
    [
        ("Cargo.toml", Code::Rust),
        ("package.json", Code::Ts),
        ("go.mod", Code::Go),
    ]
    .into_iter()
    .find(|(f, _)| dir.join(f).is_file())
    .map(|(_, c)| c)
}

fn unit(name: &str, dir: PathBuf, node_json: PathBuf, out: PathBuf) -> R<Unit> {
    let code = code_of(&dir)
        .ok_or_else(|| fail("devNoCode", p!("name" => name, "path" => dir.display())))?;
    if !node_json.is_file() {
        return Err(fail(
            "devNoSettings",
            p!("name" => name, "path" => node_json.display()),
        ));
    }
    Ok(Unit {
        name: name.into(),
        dir,
        code,
        node_json,
        out,
    })
}

/// The services to run: those named, otherwise all of the project; without a project the
/// one in this folder or the named folders below it.
fn units(a: &Args, io: &Io) -> R<Vec<Unit>> {
    let network = one(a, "network")?;
    let Some(p) = project_dir(io) else {
        if network.is_some() {
            return Err(fail("newNoProject", p!()));
        }
        let alone = |name: &str, dir: PathBuf| {
            let (settings, out) = (dir.join("node/node.json"), dir.join("target/dev"));
            unit(name, dir, settings, out)
        };
        if a.positional.is_empty() {
            if code_of(&io.cwd).is_none() {
                return Err(fail("newNoProject", p!()));
            }
            let name = io.cwd.file_name().map(|n| n.to_string_lossy().into_owned());
            return Ok(vec![alone(&name.unwrap_or_default(), io.cwd.clone())?]);
        }
        return (a.positional.iter())
            .map(|n| alone(n, io.path(n)))
            .collect();
    };
    let settings = p.join("networks").join(network.unwrap_or(DEV.into()));
    if !settings.is_dir() {
        return Err(fail("devNoNetwork", p!("path" => settings.display())));
    }
    let names = if a.positional.is_empty() {
        folders(&p.join("services"))
    } else {
        a.positional.clone()
    };
    if names.is_empty() {
        return Err(fail("devNoServices", p!()));
    }
    let app = |n: &&String| p.join("apps").join(n).is_dir() && !p.join("services").join(n).is_dir();
    if let Some(n) = names.iter().find(app) {
        return Err(fail(
            "devIsApp",
            p!("name" => n, "path" => format!("apps/{n}")),
        ));
    }
    (names.iter())
        .map(|n| {
            let node_json = settings.join(n).join("node.json");
            unit(
                n,
                p.join("services").join(n),
                node_json,
                p.join("target/dev"),
            )
        })
        .collect()
}

/// Output of all services, one line at a time with the name in front.
#[derive(Clone)]
struct Show {
    name: String,
    width: usize,
    lang: Lang,
}

fn line(s: &Show, t: &str) {
    let mut o = std::io::stdout().lock();
    let _ = writeln!(o, "{:<w$} | {t}", s.name, w = s.width);
    let _ = o.flush();
}

fn say(s: &Show, key: &'static str, params: crate::i18n::Params) {
    line(s, &msg(s.lang, key, &params));
}

/// Shows everything from `r` until it ends.
fn pass_on(r: impl Read + Send + 'static, s: &Show) -> std::thread::JoinHandle<()> {
    let s = s.clone();
    std::thread::spawn(move || {
        let mut r = BufReader::new(r);
        let mut buf = Vec::new();
        while matches!(r.read_until(b'\n', &mut buf), Ok(n) if n > 0) {
            line(&s, String::from_utf8_lossy(&buf).trim_end());
            buf.clear();
        }
    })
}

/// A value that changes with the names, sizes and times of the files.
fn stamp(u: &Unit) -> u64 {
    fn walk(dir: &Path, settings: &Path, h: &mut DefaultHasher) {
        let Ok(list) = std::fs::read_dir(dir) else {
            return;
        };
        let mut entries: Vec<_> = list.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name().to_string_lossy().into_owned();
            let Ok(meta) = e.metadata() else { continue };
            if name.starts_with('.') || SKIP_FILES.contains(&name.as_str()) {
                continue;
            }
            if !meta.is_dir() {
                (&name, meta.len(), meta.modified().ok()).hash(h);
            } else if !SKIP_DIRS.contains(&name.as_str()) && e.path() != settings {
                name.hash(h);
                walk(&e.path(), settings, h);
            }
        }
    }
    let mut h = DefaultHasher::new();
    let settings = u.node_json.parent().unwrap_or(Path::new(""));
    walk(&u.dir, settings, &mut h);
    for f in SETTINGS {
        // the node may write these itself: the content counts, not the time
        std::fs::read(settings.join(f)).ok().hash(&mut h);
    }
    h.finish()
}

/// `true` if `file` is missing or older than `than`.
fn older(file: &Path, than: &Path) -> bool {
    let time = |p: &Path| p.metadata().and_then(|m| m.modified()).ok();
    match (time(file), time(than)) {
        (Some(a), Some(b)) => a < b,
        (a, _) => a.is_none(),
    }
}

fn tool(program: &str, args: &[&str], u: &Unit) -> Command {
    // npm is a .cmd on Windows, which only cmd starts
    let mut c = if cfg!(windows) && program == "npm" {
        let mut c = Command::new("cmd");
        c.args(["/c", "npm"]);
        c
    } else {
        Command::new(program)
    };
    c.args(args).current_dir(&u.dir).stdin(Stdio::null());
    c
}

/// Runs a build tool, shows what it says on stderr and returns its stdout; `Err`: it failed.
fn run_tool(program: &str, args: &[&str], u: &Unit, s: &Show) -> Result<String, String> {
    let mut c = tool(program, args, u)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            msg(
                s.lang,
                "devToolMissing",
                &p!("program" => program, "text" => e),
            )
        })?;
    let _ = end_with_this_process(&c);
    let shown = c.stderr.take().map(|e| pass_on(e, s));
    let mut out = String::new();
    if let Some(mut o) = c.stdout.take() {
        let _ = o.read_to_string(&mut out);
    }
    let status = c.wait().map_err(|e| e.to_string())?;
    let _ = shown.map(|t| t.join());
    if status.success() {
        return Ok(out);
    }
    // npm and go say some errors on stdout
    if program != "cargo" {
        out.lines().for_each(|l| line(s, l));
    }
    Err(msg(s.lang, "devBuildFailed", &p!()))
}

/// What has to happen once before the build: packages of npm, `go.sum`.
fn prepare(u: &Unit, s: &Show) -> Result<(), String> {
    match u.code {
        Code::Ts => {
            let done = u.dir.join(INSTALLED);
            if older(&done, &u.dir.join("package.json")) {
                say(s, "devInstall", p!("command" => "npm install"));
                run_tool("npm", &["install", "--no-audit", "--no-fund"], u, s)?;
                // without packages npm makes no folder
                let _ = std::fs::create_dir_all(u.dir.join("node_modules"));
                std::fs::write(&done, "").map_err(|e| e.to_string())?;
            }
        }
        Code::Go if !u.dir.join("go.sum").exists() => {
            say(s, "devInstall", p!("command" => "go mod tidy"));
            run_tool("go", &["mod", "tidy"], u, s)?;
        }
        Code::Go | Code::Rust => {}
    }
    Ok(())
}

/// The program in the output of `cargo build --message-format=json…`.
fn cargo_program(out: &str) -> Option<PathBuf> {
    out.lines()
        .filter_map(|l| serde_json::from_str::<J>(l).ok())
        .filter(|j| j["reason"] == "compiler-artifact")
        .filter(|j| j["target"]["kind"][0] == "bin")
        .filter_map(|j| j["executable"].as_str().map(PathBuf::from))
        .next_back()
}

/// Builds the service; the command that starts it. The program goes to one of two names
/// (`slot`), because a running one cannot be overwritten on Windows.
fn build(u: &Unit, slot: u8, s: &Show) -> Result<Command, String> {
    let suffix = std::env::consts::EXE_SUFFIX;
    let program = u.out.join(format!("{}-{slot}{suffix}", u.name));
    let mut c = match u.code {
        Code::Ts => {
            let main = ["main.ts", "main.js", "src/main.ts", "index.ts", "index.js"]
                .into_iter()
                .find(|f| u.dir.join(f).is_file())
                .ok_or_else(|| msg(s.lang, "devNoMain", &p!()))?;
            tool("node", &[main], u)
        }
        Code::Go => {
            std::fs::create_dir_all(&u.out).map_err(|e| e.to_string())?;
            let path = program.display().to_string();
            run_tool("go", &["build", "-o", &path, "."], u, s)?;
            tool(&path, &[], u)
        }
        Code::Rust => {
            let args = ["build", "--message-format=json-render-diagnostics"];
            let out = run_tool("cargo", &args, u, s)?;
            let built = cargo_program(&out).ok_or_else(|| msg(s.lang, "devNoMain", &p!()))?;
            std::fs::create_dir_all(&u.out).map_err(|e| e.to_string())?;
            std::fs::copy(&built, &program).map_err(|e| e.to_string())?;
            tool(&program.display().to_string(), &[], u)
        }
    };
    c.arg(&u.node_json);
    Ok(c)
}

fn start(mut c: Command, s: &Show) -> Result<Child, String> {
    let mut child = c
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let _ = end_with_this_process(&child);
    if let Some(o) = child.stdout.take() {
        pass_on(o, s);
    }
    if let Some(e) = child.stderr.take() {
        pass_on(e, s);
    }
    Ok(child)
}

/// Waits until the program ends, at most `STOP`, then ends it.
fn wait_or_kill(c: &mut Child) {
    let since = Instant::now();
    while since.elapsed() < STOP {
        if !matches!(c.try_wait(), Ok(None)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let _ = c.kill();
    let _ = c.wait();
}

/// Stops a service: SIGTERM, on Windows (which has none) at once.
fn stop_child(c: &mut Child) {
    if cfg!(unix) {
        let _ = Command::new("kill")
            .args(["-TERM", &c.id().to_string()])
            .status();
        wait_or_kill(c);
    } else {
        let _ = c.kill();
        let _ = c.wait();
    }
}

/// Builds, starts and watches one service until `stop`.
fn supervise(u: &Unit, s: &Show, stop: &AtomicU8) {
    let mut child: Option<Child> = None;
    let (mut built, mut last) = (None, None);
    let mut slot = 0;
    while stop.load(Ordering::SeqCst) == RUN {
        let now = Some(stamp(u));
        if built.is_none() || (now != built && now == last) {
            if built.is_some() {
                say(s, "devChanged", p!());
            } else {
                say(s, "devBuild", p!("code" => code_name(u.code)));
            }
            let ready = prepare(u, s);
            // before the build: what changes during it counts as the next change
            built = Some(stamp(u));
            let ready = ready.and_then(|()| build(u, slot, s));
            if stop.load(Ordering::SeqCst) != RUN {
                break;
            }
            let started = ready.and_then(|c| {
                if let Some(mut old) = child.take() {
                    stop_child(&mut old);
                }
                start(c, s)
            });
            match started {
                Ok(c) => {
                    child = Some(c);
                    slot = 1 - slot;
                }
                Err(e) => {
                    line(s, &e);
                    if child.is_some() {
                        say(s, "devOldRuns", p!());
                    }
                }
            }
        }
        if let Some(c) = &mut child
            && let Ok(Some(st)) = c.try_wait()
            && stop.load(Ordering::SeqCst) == RUN
        {
            child = None;
            let code = st.code().map_or("-".into(), |c| c.to_string());
            say(s, "devEnded", p!("code" => code));
        }
        last = now;
        std::thread::sleep(TICK);
    }
    if let Some(mut c) = child {
        if stop.load(Ordering::SeqCst) == CTRL_C {
            wait_or_kill(&mut c);
        } else {
            stop_child(&mut c);
        }
    }
}

/// Ctrl+C, on Linux and macOS also SIGTERM; which one it was.
async fn stop_signal() -> u8 {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            return tokio::select! {
                _ = tokio::signal::ctrl_c() => CTRL_C,
                _ = term.recv() => TERM,
            };
        }
    }
    let _ = tokio::signal::ctrl_c().await;
    CTRL_C
}

/// A flag that says when to stop; a second Ctrl+C ends this process at once.
fn stop_flag() -> R<Arc<AtomicU8>> {
    let flag = Arc::new(AtomicU8::new(RUN));
    let set = flag.clone();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(text)?;
    std::thread::spawn(move || {
        set.store(rt.block_on(stop_signal()), Ordering::SeqCst);
        rt.block_on(stop_signal());
        std::process::exit(130);
    });
    Ok(flag)
}

pub fn dev_cmd(a: &Args, io: &mut Io) -> R<()> {
    let units = units(a, io)?;
    let stop = stop_flag()?;
    let width = units.iter().map(|u| u.name.len()).max().unwrap_or(0);
    io.err(&msg(io.lang, "devStart", &p!("n" => units.len())));
    let lang = io.lang;
    std::thread::scope(|scope| {
        for u in &units {
            let s = Show {
                name: u.name.clone(),
                width,
                lang,
            };
            let stop = &stop;
            scope.spawn(move || supervise(u, &s, stop));
        }
    });
    io.err(&msg(io.lang, "devStopped", &p!()));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn program_of_cargo() {
        let out = r#"{"reason":"compiler-artifact","target":{"kind":["lib"]},"executable":null}
not json
{"reason":"compiler-artifact","target":{"kind":["bin"]},"executable":"/t/debug/images"}
{"reason":"build-finished","success":true}"#;
        assert_eq!(cargo_program(out), Some(PathBuf::from("/t/debug/images")));
        assert_eq!(cargo_program(""), None);
    }

    #[test]
    fn a_stamp_changes_with_code_and_settings_only() {
        let mut b = [0u8; 4];
        getrandom::fill(&mut b).unwrap();
        let dir = std::env::temp_dir().join(format!("al-dev-{}", crate::to_hex(&b)));
        let write = |f: &str, t: &str| {
            let p = dir.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, t).unwrap();
        };
        write("go.mod", "module x\n");
        write("node/node.json", "{}");
        let u = unit(
            "x",
            dir.clone(),
            dir.join("node/node.json"),
            dir.join("target/dev"),
        )
        .unwrap();
        assert_eq!(u.code, Code::Go);
        let mut last = stamp(&u);
        let mut changed = |what: &str, want: bool| {
            let now = stamp(&u);
            assert_eq!(now != last, want, "{what}");
            last = now;
        };
        changed("nothing", false);
        write("sub/a.go", "package sub");
        changed("a new file", true);
        write("sub/a.go", "package sub2");
        changed("a longer file", true);
        for f in [
            "go.sum",
            "target/dev/x",
            "node_modules/a/b.js",
            "node/node.seed",
            ".git/x",
        ] {
            write(f, "x");
        }
        changed("files of the build or of the node", false);
        write("node/node.json", "{}");
        changed("the same settings written again", false);
        write("node/access.datalog", "// x");
        changed("the settings", true);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
