//! The files `alligator new` writes (PLANUNG PN1): the templates in `cli/templates/` are part
//! of the program. They are real code with the service name `my-service`; only the line for
//! the library in the package file is added here.

use std::path::{Path, PathBuf};

use crate::i18n::{Lang, R, text};
use crate::write_new;

/// The library on npm and crates.io has the version of this command.
const VERSION: &str = env!("CARGO_PKG_VERSION");
/// The name the templates use for the service.
const SERVICE: &str = "my-service";
const PROJECT: &str = "my-stack";

/// The programming language of a service.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Code {
    Rust,
    Ts,
    Go,
}

/// `rust`, `ts` or `go`, also by their other usual names.
pub fn parse_code(s: &str) -> Option<Code> {
    match s.to_ascii_lowercase().as_str() {
        "rust" | "rs" => Some(Code::Rust),
        "ts" | "typescript" | "js" | "javascript" | "node" => Some(Code::Ts),
        "go" | "golang" => Some(Code::Go),
        _ => None,
    }
}

pub fn code_name(c: Code) -> &'static str {
    match c {
        Code::Rust => "Rust",
        Code::Ts => "TypeScript",
        Code::Go => "Go",
    }
}

macro_rules! template {
    ($name:literal) => {
        include_str!(concat!("../templates/", $name))
    };
}
pub(crate) use template;

/// The files of a service, relative to its folder.
fn code_files(c: Code) -> &'static [(&'static str, &'static str)] {
    match c {
        Code::Rust => &[
            ("Cargo.toml", template!("rust/Cargo.toml.txt")),
            ("src/main.rs", template!("rust/src/main.rs")),
            ("src/methods.rs", template!("rust/src/methods.rs")),
            ("src/tests.rs", template!("rust/src/tests.rs")),
            ("Dockerfile", template!("rust/Dockerfile")),
        ],
        Code::Ts => &[
            ("package.json", template!("ts/package.json.txt")),
            ("tsconfig.json", template!("ts/tsconfig.json")),
            ("main.ts", template!("ts/main.ts")),
            ("methods.ts", template!("ts/methods.ts")),
            ("methods.test.ts", template!("ts/methods.test.ts")),
            ("Dockerfile", template!("ts/Dockerfile")),
        ],
        Code::Go => &[
            ("go.mod", template!("go/go.mod.txt")),
            ("main.go", template!("go/main.go")),
            ("methods.go", template!("go/methods.go")),
            ("methods_test.go", template!("go/methods_test.go")),
            ("Dockerfile", template!("go/Dockerfile")),
        ],
    }
}

/// What a new service gets.
pub struct ServiceFiles<'a> {
    pub name: &'a str,
    pub code: Code,
    pub port: u16,
    /// Path of `node.json` from the folder of the service.
    pub node_json: &'a str,
    /// A checkout of the repository instead of the published library (`--lib`).
    pub lib: Option<&'a Path>,
}

fn slashes(p: PathBuf) -> String {
    p.display().to_string().replace('\\', "/")
}

/// The version of the library a package file asks for. A pre-release exactly: the next one may
/// not understand it, and all services of a network should have the same.
fn wanted(exactly: &str) -> String {
    let sign = if VERSION.contains('-') { exactly } else { "^" };
    format!("{sign}{VERSION}")
}

/// The package file with the library in it.
pub(crate) fn with_library(text: &str, code: Code, lib: Option<&Path>) -> String {
    match code {
        Code::Rust => {
            let from = match lib {
                Some(l) => format!("path = \"{}\"", slashes(l.join("rust"))),
                None => format!("version = \"{}\"", wanted("=")),
            };
            text.replace(
                "# ALLIGATOR: the library, set by `alligator new`\n[dependencies]\n",
                &format!("[dependencies]\nalligator = {{ package = \"alligator-is\", {from} }}\n"),
            )
        }
        Code::Ts => {
            let from = match lib {
                Some(l) => format!("file:{}", slashes(l.join("js"))),
                None => wanted(""),
            };
            text.replace(
                "\"alligator\": \"*\"",
                &format!("\"alligator\": \"{from}\""),
            )
        }
        // without --lib `go mod tidy` adds the newest version
        Code::Go => match lib {
            Some(l) => format!(
                "{text}\nrequire alligator.is/go v0.0.0\n\nreplace alligator.is/go => {}\n",
                slashes(l.join("go"))
            ),
            None => text.to_string(),
        },
    }
}

/// The text of one file of a service.
fn service_file(path: &str, template: &str, s: &ServiceFiles) -> String {
    let t = match path {
        "Cargo.toml" | "go.mod" => with_library(template, s.code, s.lib),
        "package.json" => {
            with_library(template, s.code, s.lib).replace("node/node.json", s.node_json)
        }
        "Dockerfile" => template.replace("EXPOSE 4100", &format!("EXPOSE {}", s.port)),
        _ => template.to_string(),
    };
    t.replace(SERVICE, s.name)
}

pub(crate) fn write(path: &Path, text: &str) -> R<()> {
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d).map_err(crate::i18n::text)?;
    }
    write_new(path, text.as_bytes(), false)
}

/// Writes the code of a service into the new folder `dir`.
pub fn write_service(dir: &Path, s: &ServiceFiles) -> R<()> {
    for (path, template) in code_files(s.code) {
        write(&dir.join(path), &service_file(path, template, s))?;
    }
    write(&dir.join(".dockerignore"), template!("dockerignore"))
}

/// `.gitignore` of a project or of a service or an app without one. The folders are given with their
/// path, so that an own folder `tokens/` or `src/bin/` in the code does not disappear.
pub fn write_gitignore(dir: &Path, project: bool) -> R<()> {
    let (settings, nodes, code): (_, _, &[&str]) = if project {
        ("/networks", "/networks/*/*", &["/services/*", "/apps/*"])
    } else {
        ("/node", "/node", &[""])
    };
    let mut t = String::new();
    for line in template!("gitignore").lines() {
        if line == "DEV" {
            if project {
                t.push_str(
                    "# each developer has a network dev of their own: alligator new network dev\n",
                );
                t.push_str("/networks/dev/\n");
            }
        } else if let Some(rest) = line.strip_prefix("CODE") {
            t.extend(code.iter().map(|c| format!("{c}{rest}\n")));
        } else {
            let line = line.replace("SETTINGS", settings).replace("NODE", nodes);
            t.push_str(&line);
            t.push('\n');
        }
    }
    write(&dir.join(".gitignore"), &t)
}

/// One `target/` for all Rust services and apps of a project: only the first build takes minutes, also
/// with cargo by hand. An own file stays.
pub fn write_cargo_config(project: &Path) -> R<()> {
    let file = project.join(".cargo/config.toml");
    if file.exists() {
        return Ok(());
    }
    write(
        &file,
        "# all Rust services and apps build into the same folder\n[build]\ntarget-dir = \"target\"\n",
    )
}

/// Writes `project.json`, `.gitignore`, `README.md` and the empty folders of a project.
pub fn write_project(dir: &Path, name: &str, lang: Lang) -> R<()> {
    let readme = match lang {
        Lang::De => template!("project/README.de.md"),
        Lang::En => template!("project/README.en.md"),
    };
    write(
        &dir.join("project.json"),
        &format!("{{\n  \"v\": 1,\n  \"name\": \"{name}\"\n}}\n"),
    )?;
    write(&dir.join("README.md"), &readme.replace(PROJECT, name))?;
    write_gitignore(dir, true)?;
    for d in ["services", "apps", "networks"] {
        std::fs::create_dir_all(dir.join(d)).map_err(text)?;
    }
    Ok(())
}
