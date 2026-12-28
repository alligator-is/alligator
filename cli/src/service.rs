//! A service with code of its own (PLANUNG PN1), for `alligator dev` and `alligator run`: which
//! one is meant, where its settings are, and how it is built with the tools of its language.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

use alligator::engine::end_with_this_process;
use serde_json::Value as J;

use crate::Io;
use crate::dev_app::AppOf;
use crate::i18n::{Lang, R, fail, msg, text};
use crate::new::{DEV, folders, project_dir};
use crate::new_files::Code;
use crate::p;

/// Notes in `node_modules` that the packages of `package.json` are there.
const INSTALLED: &str = "node_modules/.alligator-dev";
/// Folders that are no source code.
pub const SKIP_DIRS: &[&str] = &["target", "node_modules", "dist"];
/// Settings of a service that is in no project.
const ALONE: &str = "node/node.json";

/// One service: its code and its settings in the chosen network.
#[derive(Clone, Debug)]
pub struct Unit {
    pub name: String,
    pub dir: PathBuf,
    pub code: Code,
    pub node_json: PathBuf,
    /// Folder for the built programs, outside the source code.
    pub out: PathBuf,
    /// The network of the project; `None` for a service without a project.
    pub network: Option<String>,
    /// What the program gets behind the path of `node.json` (given after `--`).
    pub args: Vec<String>,
    /// An app, which only `dev` starts; `node_json` is then in its data folder.
    pub app: Option<AppOf>,
}

/// The language of the code in `dir`, from its package file.
pub fn code_of(dir: &Path) -> Option<Code> {
    [
        ("Cargo.toml", Code::Rust),
        ("package.json", Code::Ts),
        ("go.mod", Code::Go),
    ]
    .into_iter()
    .find(|(f, _)| dir.join(f).is_file())
    .map(|(_, c)| c)
}

/// Checks that code and settings are there.
fn checked(mut u: Unit) -> R<Unit> {
    u.code = code_of(&u.dir)
        .ok_or_else(|| fail("devNoCode", p!("name" => u.name, "path" => u.dir.display())))?;
    if !u.node_json.is_file() {
        return Err(fail(
            "devNoSettings",
            p!("name" => u.name, "path" => u.node_json.display()),
        ));
    }
    Ok(u)
}

/// A service outside `services/` of a project: its settings are in `node/` in its folder.
fn unit_alone(dir: PathBuf, network: Option<&str>) -> R<Unit> {
    if network.is_some() {
        return Err(fail("networkNoProject", p!()));
    }
    checked(Unit {
        name: (dir.file_name()).map_or(String::new(), |n| n.to_string_lossy().into_owned()),
        node_json: dir.join(ALONE),
        out: dir.join("target"),
        dir,
        code: Code::Ts,
        network: None,
        args: Vec::new(),
        app: None,
    })
}

/// The service `name` of the project in `project`, with its settings in `network`.
fn unit_of_project(name: &str, project: &Path, network: Option<&str>) -> R<Unit> {
    let network = network.unwrap_or(DEV);
    let settings = project.join("networks").join(network);
    if !settings.is_dir() {
        return Err(fail("devNoNetwork", p!("path" => settings.display())));
    }
    checked(Unit {
        name: name.into(),
        dir: project.join("services").join(name),
        code: Code::Ts,
        node_json: settings.join(name).join("node.json"),
        out: project.join("target"),
        network: Some(network.into()),
        args: Vec::new(),
        app: None,
    })
}

/// `true` for a single name, not a path.
fn is_name(s: &str) -> bool {
    let mut parts = Path::new(s).components();
    matches!(
        (parts.next(), parts.next()),
        (Some(Component::Normal(_)), None)
    )
}

/// The name of the service of this project that `what` means: its name, or the path of its
/// folder.
pub fn service_name(what: &str, project: &Path, io: &Io) -> Option<String> {
    let services = project.join("services");
    if is_name(what) && services.join(what).is_dir() {
        return Some(what.into());
    }
    let dir = io.path(what);
    (dir.parent() == Some(&services) && dir.is_dir())
        .then(|| dir.file_name().map(|n| n.to_string_lossy().into_owned()))?
}

/// The name of the app of this project that `what` means, like `service_name`. `run` starts none: it
/// needs an invitation and a data folder of its own, which only `dev` makes (`dev_app.rs`).
pub fn app_name(what: &str, project: &Path, io: &Io) -> Option<String> {
    let apps = project.join("apps");
    if is_name(what) && apps.join(what).is_dir() {
        return Some(what.into());
    }
    let dir = io.path(what);
    (dir.parent() == Some(&apps) && dir.is_dir())
        .then(|| dir.file_name().map(|n| n.to_string_lossy().into_owned()))?
}

/// The service `what`: one of the project by its name or folder, otherwise a folder with a
/// package file.
pub fn unit(what: &str, network: Option<&str>, io: &Io) -> R<Unit> {
    let dir = io.path(what);
    if let Some(p) = project_dir(io)
        && service_name(what, &p, io).is_none()
        && let Some(n) = app_name(what, &p, io)
    {
        let path = format!("apps/{n}");
        return Err(fail("devIsApp", p!("name" => n, "path" => path)));
    }
    match project_dir(io) {
        Some(p) => match service_name(what, &p, io) {
            Some(name) => unit_of_project(&name, &p, network),
            None if code_of(&dir).is_none() && is_name(what) => {
                unit_of_project(what, &p, network) // says what is missing
            }
            None => unit_alone(dir, network),
        },
        None => unit_alone(dir, network),
    }
}

/// The services of the project around the working directory.
pub fn service_names(io: &Io) -> Vec<String> {
    project_dir(io).map_or(Vec::new(), |p| folders(&p.join("services")))
}

/// Where a build tool and `alligator dev` show their lines.
#[derive(Clone)]
pub struct Show {
    /// In front of every line on stdout; `None`: everything unchanged on stderr, because stdout
    /// belongs to the program.
    pub label: Option<String>,
    pub lang: Lang,
}

pub fn line(s: &Show, t: &str) {
    match &s.label {
        Some(l) => {
            let mut o = std::io::stdout().lock();
            let _ = writeln!(o, "{l} | {t}");
            let _ = o.flush();
        }
        None => {
            let _ = writeln!(std::io::stderr().lock(), "{t}");
        }
    }
}

pub fn say(s: &Show, key: &'static str, params: crate::i18n::Params) {
    line(s, &msg(s.lang, key, &params));
}

/// Shows everything from `r` until it ends.
pub fn pass_on(r: impl Read + Send + 'static, s: &Show) -> std::thread::JoinHandle<()> {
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

/// Runs a build tool, shows what it says on stderr and returns its stdout.
fn run_tool(program: &str, args: &[&str], u: &Unit, s: &Show) -> R<String> {
    let mut c = tool(program, args, u)
        .stdout(Stdio::piped())
        .stderr(match s.label {
            Some(_) => Stdio::piped(),
            None => Stdio::inherit(),
        })
        .spawn()
        .map_err(|e| fail("devToolMissing", p!("program" => program, "text" => e)))?;
    let _ = end_with_this_process(&c);
    let shown = c.stderr.take().map(|e| pass_on(e, s));
    let mut out = String::new();
    if let Some(mut o) = c.stdout.take() {
        let _ = o.read_to_string(&mut out);
    }
    let status = c.wait().map_err(text)?;
    let _ = shown.map(|t| t.join());
    if status.success() {
        return Ok(out);
    }
    // npm and go say some errors on stdout
    if program != "cargo" {
        out.lines().for_each(|l| line(s, l));
    }
    Err(fail("devBuildFailed", p!("name" => u.name)))
}

/// What has to happen once before the build: packages of npm, `go.sum`.
pub fn prepare(u: &Unit, s: &Show) -> R<()> {
    match u.code {
        Code::Ts => {
            let done = u.dir.join(INSTALLED);
            if older(&done, &u.dir.join("package.json")) {
                say(s, "devInstall", p!("command" => "npm install"));
                run_tool("npm", &["install", "--no-audit", "--no-fund"], u, s)?;
                // without packages npm makes no folder
                let _ = std::fs::create_dir_all(u.dir.join("node_modules"));
                std::fs::write(&done, "").map_err(text)?;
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

/// Builds the service; the command that starts it, without the arguments of the program. The program
/// goes to `to` in the folder for built programs, away from where Cargo writes: Windows lets nobody
/// overwrite a running one.
/// `release`: Rust with optimization (the other two languages know no difference).
pub fn build(u: &Unit, to: &str, release: bool, s: &Show) -> R<Command> {
    let program = (u.out).join(format!("{to}{}", std::env::consts::EXE_SUFFIX));
    let folder = || std::fs::create_dir_all(program.parent().unwrap_or(&u.out)).map_err(text);
    Ok(match u.code {
        Code::Ts => {
            let main = ["main.ts", "main.js", "src/main.ts", "index.ts", "index.js"]
                .into_iter()
                .find(|f| u.dir.join(f).is_file())
                .ok_or_else(|| fail("devNoMain", p!()))?;
            tool("node", &[main], u)
        }
        Code::Go => {
            folder()?;
            let path = program.display().to_string();
            run_tool("go", &["build", "-o", &path, "."], u, s)?;
            tool(&path, &[], u)
        }
        Code::Rust => {
            let mut args = vec!["build", "--message-format=json-render-diagnostics"];
            if release {
                args.push("--release");
            }
            let out = run_tool("cargo", &args, u, s)?;
            let built = cargo_program(&out).ok_or_else(|| fail("devNoMain", p!()))?;
            folder()?;
            std::fs::copy(&built, &program)
                .map_err(|e| text(format!("{}: {e}", program.display())))?;
            tool(&program.display().to_string(), &[], u)
        }
    })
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
    fn names_and_paths() {
        for s in ["greeter", "my-service"] {
            assert!(is_name(s), "{s}");
        }
        for s in [".", "..", "services/greeter", "./greeter", "", "/greeter"] {
            assert!(!is_name(s), "{s}");
        }
    }
}
