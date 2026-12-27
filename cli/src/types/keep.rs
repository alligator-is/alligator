//! Files of `alligator types` in a project say in their third line which service they are from and
//! with which options (PLANUNG PN21). `alligator dev` looks for these lines whenever a service has
//! started, and writes the files again that no longer fit it. The project keeps no list of them.

use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use super::{MARK, Wanted, ask, content, file_of};
use crate::Io;
use crate::args::Args;
use crate::i18n::error_text;
use crate::new_files::{Code, parse_code};
use crate::p;
use crate::service::{SKIP_DIRS, Show, Unit, line, say};

const START: &str = "// Service ";
const END: &str = " (alligator dev keeps this file up to date)";
/// Files that may be from `alligator types`.
const ENDINGS: &[&str] = &["rs", "go", "ts", "mts", "cts", "tsx"];
/// How long a service may take from its start until it answers, and how often it is asked.
const WAIT: Duration = Duration::from_secs(20);
const TICK: Duration = Duration::from_millis(200);

/// Which service a file is from, and what of it is wanted.
#[derive(Clone, Debug, PartialEq)]
pub struct Source {
    pub service: String,
    pub wanted: Wanted,
}

/// A name or prefix that fits into the line.
fn plain(s: &str) -> bool {
    s.chars()
        .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

/// The line for the file; `None` if a name does not fit into it.
pub fn source_line(s: &Source) -> Option<String> {
    let w = &s.wanted;
    if s.service.is_empty() || !plain(&s.service) || !plain(&w.prefix) {
        return None;
    }
    let lang = match w.code {
        Code::Rust => "rust",
        Code::Ts => "ts",
        Code::Go => "go",
    };
    let mut l = format!("{START}{}, --lang {lang}", s.service);
    if !w.prefix.is_empty() {
        l += &format!(" --prefix {}", w.prefix);
    }
    if w.all {
        l += " --all";
    }
    Some(l + END)
}

/// Reads the line; `None` for every other one, also with an option of a later version.
pub fn read_line(l: &str) -> Option<Source> {
    let (service, options) = l.strip_prefix(START)?.strip_suffix(END)?.split_once(", ")?;
    let (mut code, mut prefix, mut all) = (None, String::new(), false);
    let mut words = options.split(' ');
    while let Some(w) = words.next() {
        match w {
            "--lang" => code = Some(parse_code(words.next()?)?),
            "--prefix" => prefix = words.next()?.into(),
            "--all" => all = true,
            _ => return None,
        }
    }
    let code = code?;
    Some(Source {
        service: service.into(),
        wanted: Wanted { code, prefix, all },
    })
}

/// The line of a whole file.
pub fn source_in(file: &str) -> Option<Source> {
    let mut lines = file.lines();
    (lines.next()? == MARK).then_some(())?;
    read_line(lines.nth(1)?)
}

/// The service of this project whose settings are in `node_json`: `networks/<network>/<service>/`.
pub fn service_at(node_json: &Path, project: &Path) -> Option<String> {
    let rest = node_json.strip_prefix(project.join("networks")).ok()?;
    let parts: Vec<_> = rest.components().collect();
    let [_, Component::Normal(name), _] = parts.as_slice() else {
        return None;
    };
    let name = name.to_str()?;
    (project.join("services").join(name).is_dir()).then(|| name.into())
}

/// All files in the project that are from this service.
fn files(project: &Path, service: &str) -> Vec<(PathBuf, Source)> {
    fn walk(dir: &Path, service: &str, out: &mut Vec<(PathBuf, Source)>) {
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let (path, name) = (e.path(), e.file_name().to_string_lossy().into_owned());
            // of the entry itself: no link leads out of the project
            let Ok(kind) = e.file_type() else { continue };
            if name.starts_with('.') || SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            if kind.is_dir() {
                walk(&path, service, out);
            } else if kind.is_file()
                && (path.extension()).is_some_and(|x| ENDINGS.iter().any(|e| x == *e))
                && let Some(s) = head(&path).as_deref().and_then(source_in)
                && s.service == service
            {
                out.push((path, s));
            }
        }
    }
    let mut out = Vec::new();
    walk(project, service, &mut out);
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// The beginning of a file: the first three lines are in it.
fn head(path: &Path) -> Option<String> {
    let mut b = Vec::new();
    File::open(path).ok()?.take(1000).read_to_end(&mut b).ok()?;
    Some(String::from_utf8_lossy(&b).into_owned())
}

/// Asks the service `u`, which has just started, and writes its files in the project again where
/// they no longer fit. `current` says whether this start still counts.
pub fn keep_types(u: &Unit, project: &Path, s: &Show, current: impl Fn() -> bool) {
    let files = files(project, &u.name);
    if files.is_empty() {
        return;
    }
    let a = Args {
        options: vec![("node".into(), u.node_json.display().to_string())],
        ..Args::default()
    };
    let mut io = Io {
        cwd: project.into(),
        lang: s.lang,
    };
    let since = Instant::now();
    let offer = loop {
        std::thread::sleep(TICK);
        if !current() {
            return;
        }
        match ask(&a, &mut io) {
            Ok(o) => break o,
            Err(e) if since.elapsed() > WAIT => {
                let e = error_text(s.lang, &e);
                return say(s, "devTypesUnknown", p!("text" => e));
            }
            Err(_) => {}
        }
    };
    for (path, source) in files {
        let old = std::fs::read_to_string(&path).unwrap_or_default();
        let shown = path.strip_prefix(project).unwrap_or(&path).display();
        // it may be another file by now
        if source_in(&old).as_ref() != Some(&source) || !current() {
            continue;
        }
        let new = file_of(&offer, &source.wanted, Some(&path), Some(&source));
        let written = match new {
            Ok(new) if content(&old) == content(&new) => continue,
            Ok(new) => std::fs::write(&path, new).map_err(crate::i18n::text),
            Err(e) => Err(e),
        };
        match written {
            Ok(()) => say(s, "devTypes", p!("path" => shown)),
            Err(e) => line(s, &format!("{shown}: {}", error_text(s.lang, &e))),
        }
    }
}
