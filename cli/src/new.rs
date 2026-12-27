//! `alligator new project|network|service` (PLANUNG PN1); `new app` is in `new_app.rs`. A project keeps the code of its
//! services (`services/<name>`) apart from their settings per network
//! (`networks/<network>/<name>`). A node creates its key itself at its first start
//! (SPEC 11.4); the root of each network lies outside the project, in the user's folder.

use std::collections::BTreeSet;
use std::io::{BufRead, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use alligator::app_key::{APP_KEY_FILE, new_app_key};
use alligator::config::{NODE_FILES, NodeInit, node_init_json};
use alligator::identity::Profile;
use alligator::issue::Root;
use alligator::roots::root_id_text;
use serde_json::{Value as J, json};

use crate::allow::allow_noted;
use crate::app_key::{
    app_key_arg, check_app_key, network_app_key, weak_app_key_text, write_app_key,
};
use crate::args::{Args, flag, many, one};
use crate::cli::with_invite_groups;
use crate::i18n::{R, fail, msg, text};
use crate::network_renew::ready_renewals;
use crate::new_app::new_app;
use crate::new_files::{
    Code, ServiceFiles, code_name, parse_code, write_cargo_config, write_gitignore, write_project,
    write_service,
};
use crate::roots::create_root_file;
use crate::service::code_of;
use crate::ticket::profile_name;
use crate::{Io, p, write_new};

/// The network a new project gets, for the own computer only.
pub(crate) const DEV: &str = "dev";
/// Where `dev` listens, and where every other network does (its settings are for servers).
const LISTEN_DEV: &str = "127.0.0.1";
const LISTEN: &str = "0.0.0.0";
/// The group that may call the methods of a service; nobody is in it at first.
pub(crate) const GROUP: &str = "users";
pub(crate) const FIRST_PORT: u16 = 4100;
const MAX_NAME: usize = 40;
/// Internal option: the programming language, from `--lang`.
const CODE: &str = "code";

/// Names that package managers, Go, Windows or this command use themselves.
const RESERVED: &[&str] = &[
    "abstract",
    "alligator",
    "as",
    "async",
    "aux",
    "await",
    "become",
    "box",
    "break",
    "build",
    "con",
    "const",
    "continue",
    "core",
    "crate",
    "deps",
    "do",
    "dyn",
    "else",
    "enum",
    "examples",
    "extern",
    "false",
    "final",
    "fn",
    "for",
    "gen",
    "if",
    "impl",
    "in",
    "incremental",
    "internal",
    "let",
    "loop",
    "ls",
    "macro",
    "main",
    "match",
    "mod",
    "move",
    "mut",
    "nul",
    "override",
    "priv",
    "prn",
    "pub",
    "ref",
    "return",
    "self",
    "static",
    "std",
    "struct",
    "super",
    "test",
    "trait",
    "true",
    "try",
    "type",
    "typeof",
    "unsafe",
    "unsized",
    "use",
    "vendor",
    "virtual",
    "where",
    "while",
    "yield",
];

/// `--lang rust|ts|go` of `new` and `types` is the programming language, `--lang de|en` stays the
/// language of the output, so both can be given.
pub fn take_code_lang(a: &mut Args) {
    if a.positional
        .first()
        .is_none_or(|g| g != "new" && g != "types")
    {
        return;
    }
    for (name, value) in &mut a.options {
        if name == "lang" && value != "de" && value != "en" {
            *name = CODE.into();
        }
    }
}

fn valid_name(s: &str) -> bool {
    s.len() <= MAX_NAME
        && s.starts_with(|c: char| c.is_ascii_lowercase())
        && s.bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        && !s.ends_with('-')
        && !s.contains("--")
        && !RESERVED.contains(&s)
        // com1 … lpt9: devices on Windows
        && !(s.len() == 4 && (s.starts_with("com") || s.starts_with("lpt")) && s.ends_with(|c: char| c.is_ascii_digit()))
}

/// The nearest valid name: `Bilder Größe` → `bilder-groesse`.
fn suggest_name(s: &str) -> Option<String> {
    let mut out = String::new();
    for c in s.to_lowercase().chars() {
        match c {
            'ä' => out.push_str("ae"),
            'ö' => out.push_str("oe"),
            'ü' => out.push_str("ue"),
            'ß' => out.push_str("ss"),
            'à' | 'á' | 'â' => out.push('a'),
            'è' | 'é' | 'ê' | 'ë' => out.push('e'),
            'ì' | 'í' | 'î' | 'ï' => out.push('i'),
            'ò' | 'ó' | 'ô' => out.push('o'),
            'ù' | 'ú' | 'û' => out.push('u'),
            'ç' => out.push('c'),
            'ñ' => out.push('n'),
            c if c.is_ascii_lowercase() || c.is_ascii_digit() => out.push(c),
            _ if !out.is_empty() && !out.ends_with('-') => out.push('-'),
            _ => {}
        }
    }
    out.truncate(MAX_NAME);
    let mut out = out.trim_end_matches('-').to_string();
    if RESERVED.contains(&out.as_str()) {
        out.push_str("-service");
    }
    valid_name(&out).then_some(out)
}

/// The one name after `new <kind>`.
pub(crate) fn name_arg(a: &Args) -> R<String> {
    let [name] = a.positional.as_slice() else {
        return Err(fail("newNameMissing", p!()));
    };
    if valid_name(name) {
        return Ok(name.clone());
    }
    Err(match suggest_name(name) {
        Some(s) => fail("newNameSuggest", p!("name" => name, "suggest" => s)),
        None => fail("newNameInvalid", p!("name" => name)),
    })
}

/// A network of the project (`networks/<name>/net.json`).
pub(crate) struct Network {
    pub(crate) name: String,
    pub(crate) dir: PathBuf,
    /// Only in projects from before `app.key` (PLANUNG AK9): the key is in `net.json` and in every
    /// `node.json`. `None`: it is in `app.key`.
    app_key: Option<String>,
    pub(crate) profile: String,
    pub(crate) roots: Vec<String>,
    /// IP address the services listen on.
    listen: String,
}

impl Network {
    /// The key in `net.json`, only in projects from before `app.key`.
    pub(crate) fn app_key(&self) -> Option<&str> {
        self.app_key.as_deref()
    }
}

/// The project the working directory is in: `project.json` next to `networks/`, or next to
/// `services/` if it has only the network `dev`, which is not in Git (PLANUNG SA4).
pub(crate) fn project_dir(io: &Io) -> Option<PathBuf> {
    io.cwd
        .ancestors()
        .find(|d| {
            d.join("project.json").is_file()
                && ["networks", "services"].iter().any(|f| d.join(f).is_dir())
        })
        .map(Path::to_path_buf)
}

pub(crate) fn need_project(io: &Io) -> R<PathBuf> {
    project_dir(io).ok_or_else(|| fail("newNoProject", p!()))
}

/// The name in `project.json`; without a valid one that of the folder.
pub(crate) fn project_name(dir: &Path) -> R<String> {
    let file = dir.join("project.json");
    let t = std::fs::read_to_string(&file).map_err(text)?;
    serde_json::from_str::<J>(&t)
        .ok()
        .and_then(|j| j.get("name")?.as_str().map(str::to_string))
        .filter(|n| valid_name(n))
        .ok_or_else(|| fail("newFileInvalid", p!("path" => file.display())))
}

/// Names of the folders in `dir`, sorted; none if it is missing.
pub(crate) fn folders(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| !n.starts_with('.'))
        .collect();
    v.sort();
    v
}

fn read_network(dir: &Path, name: &str) -> R<Network> {
    let file = dir.join("net.json");
    let parse = || -> Option<Network> {
        let j: J = serde_json::from_str(&std::fs::read_to_string(&file).ok()?).ok()?;
        let s = |k: &str| j.get(k)?.as_str().map(str::to_string);
        Some(Network {
            name: name.into(),
            dir: dir.into(),
            app_key: match j.get("appKey") {
                Some(_) => Some(s("appKey")?),
                None => None,
            },
            profile: s("profile")?,
            roots: (j.get("roots")?.as_array()?.iter())
                .map(|r| r.as_str().map(str::to_string))
                .collect::<Option<_>>()?,
            listen: s("listen")?,
        })
    };
    parse().ok_or_else(|| fail("newFileInvalid", p!("path" => file.display())))
}

pub(crate) fn networks(project: &Path) -> R<Vec<Network>> {
    let dir = project.join("networks");
    let mut v = Vec::new();
    for n in folders(&dir) {
        v.push(read_network(&dir.join(&n), &n)?);
    }
    // the one for the own computer first
    v.sort_by_key(|n| n.name != DEV);
    Ok(v)
}

/// Writes `net.json` and the key of a new network.
fn write_network(n: &Network, key: &str) -> R<()> {
    // by hand for a fixed order of the keys
    let roots: Vec<String> = n
        .roots
        .iter()
        .map(|r| format!("\n    {}", json!(r)))
        .collect();
    let t = format!(
        "{{\n  \"v\": 1,\n  \"profile\": {},\n  \"listen\": {},\n  \"roots\": [{}\n  ]\n}}\n",
        json!(n.profile),
        json!(n.listen),
        roots.join(",")
    );
    write_app_key(&n.dir.join(APP_KEY_FILE), key)?;
    write_new(&n.dir.join("net.json"), t.as_bytes(), false)
}

/// The text of a `node.json` of this network; errors name what is wrong.
/// With the address for QUIC (SPEC 3.2) on the same port, except for a service in Node.js, which cannot
/// do that (PLANUNG QU4n).
fn node_json(n: &Network, port: u16, code: Option<Code>) -> R<String> {
    let mut listen = vec![format!("/ip4/{}/tcp/{port}", n.listen)];
    if matches!(code, Some(Code::Rust | Code::Go)) {
        listen.push(format!("/ip4/{}/udp/{port}/quic-v1", n.listen));
    }
    let init = NodeInit {
        app_key: n.app_key.clone(),
        app_key_file: n.app_key.is_none().then(|| APP_KEY_FILE.into()),
        profile: Some(n.profile.clone()),
        listen: Some(listen),
        roots: n.roots.clone(),
    };
    let t = node_init_json(&init).map_err(|issues| {
        let t: Vec<String> = (issues.iter())
            .map(|x| format!("{}: {}", x.path, x.message))
            .collect();
        text(t.join("; "))
    })?;
    Ok(with_invite_groups(&t, &[GROUP.into()]))
}

/// The settings of a service in a network: `node.json`, `access.datalog` and its copy of the key of
/// the network, but not its own key. `key` is `None` if this computer does not have it.
fn write_settings(
    dir: &Path,
    n: &Network,
    service: &str,
    (port, code): (u16, Option<Code>),
    key: Option<&str>,
    io: &Io,
) -> R<()> {
    let json_text = node_json(n, port, code)?;
    std::fs::create_dir_all(dir).map_err(text)?;
    if let Some(k) = key {
        write_app_key(&dir.join(APP_KEY_FILE), k)?;
    }
    write_new(&dir.join(NODE_FILES[1]), json_text.as_bytes(), false)?;
    if let Some(k) = key.or(n.app_key()) {
        ready_renewals(&n.dir, &dir.join(NODE_FILES[1]), k, io.now_ms() as u64)?;
    }
    let access = msg(
        io.lang,
        "newAccess",
        &p!("group" => GROUP, "prefix" => format!("{service}.")),
    );
    write_new(&dir.join(NODE_FILES[2]), access.as_bytes(), false)
}

/// The ports in the `node.json` of a service (none if it is missing or not readable).
fn ports_of(dir: &Path) -> Vec<u16> {
    let read = || -> Option<Vec<u16>> {
        let t = std::fs::read_to_string(dir.join(NODE_FILES[1])).ok()?;
        let j: J = serde_json::from_str(&t).ok()?;
        let ports = j.get("listen")?.as_array()?.iter().filter_map(|a| {
            let mut parts = a.as_str()?.split('/').skip_while(|x| *x != "tcp");
            parts.nth(1)?.parse().ok()
        });
        Some(ports.collect())
    };
    read().unwrap_or_default()
}

/// The ports the services of the project use in any network.
pub(crate) fn used_ports(nets: &[Network]) -> BTreeSet<u16> {
    (nets.iter())
        .flat_map(|n| {
            folders(&n.dir)
                .into_iter()
                .flat_map(|s| ports_of(&n.dir.join(s)))
        })
        .collect()
}

/// The first port from 4100 no service of the project uses in any network.
fn free_port(nets: &[Network]) -> R<u16> {
    let used = used_ports(nets);
    (FIRST_PORT..u16::MAX)
        .find(|p| !used.contains(p))
        .ok_or_else(|| text("no free port"))
}

/// `~/.alligator`, or the folder in `ALLIGATOR_HOME`.
pub(crate) fn user_dir() -> R<PathBuf> {
    match std::env::var_os("ALLIGATOR_HOME").filter(|v| !v.is_empty()) {
        Some(d) => Ok(PathBuf::from(d)),
        None => std::env::home_dir()
            .map(|d| d.join(".alligator"))
            .ok_or_else(|| fail("newNoHome", p!())),
    }
}

/// The roots of a new network: those from `--root`, otherwise a new one in the user's folder.
/// Returns the file of a new one and the root itself.
fn new_roots(a: &Args, project: &str, net: &mut Network, io: &mut Io) -> R<Option<NewRoot>> {
    let given = many(a, "root");
    for r in &given {
        let file = io.path(r);
        net.roots.push(if file.is_file() {
            let t = std::fs::read_to_string(file).map_err(text)?;
            t.trim().to_string()
        } else {
            r.clone()
        });
    }
    // profile and roots are checked before anything is written
    node_json(net, FIRST_PORT, None)?;
    if !given.is_empty() {
        return Ok(None);
    }
    let dir = user_dir()?;
    let file = dir.join(format!("{project}-{}.root", net.name));
    if file.exists() {
        return Err(fail(
            "newRootExists",
            p!("path" => file.display(), "id" => format!("{}.id", file.display())),
        ));
    }
    std::fs::create_dir_all(&dir).map_err(text)?;
    io.err(&msg(io.lang, "newRootWhy", &p!("network" => net.name)));
    let profile = match net.profile.as_str() {
        "classic" => Profile::Classic,
        _ => Profile::Pq,
    };
    let root = create_root_file(&file, profile, io)?;
    net.roots.push(root_id_text(&root.root_id));
    Ok(Some((file, root)))
}

/// The key of a new network: a given one, otherwise a random one (PLANUNG AK1).
fn new_key(a: &Args, io: &Io) -> R<String> {
    let key = app_key_arg(a, io)?.unwrap_or_else(new_app_key);
    check_app_key(&key)?;
    Ok(key)
}

/// Warns if the key can be guessed, e.g. from one of these names.
fn warn_weak(key: &str, names: &[String], io: &mut Io) {
    if let Some(t) = weak_app_key_text(key, names, io.lang) {
        io.err(&t);
    }
}

fn profile_arg(a: &Args) -> R<String> {
    if flag(a, "classic") && flag(a, "pq") {
        return Err(fail("pqOrClassic", p!()));
    }
    let classic = flag(a, "classic");
    Ok(match one(a, "profile")? {
        Some(p) => p,
        None if classic => profile_name(Profile::Classic).into(),
        None => profile_name(Profile::Pq).into(),
    })
}

/// The file of a new root and the root itself.
type NewRoot = (PathBuf, Root);

/// A network that is not written yet, its key and its new root.
struct NewNetwork {
    net: Network,
    key: String,
    root: Option<NewRoot>,
}

fn new_network_of(a: &Args, project: &str, dir: &Path, name: &str, io: &mut Io) -> R<NewNetwork> {
    let key = new_key(a, io)?;
    let mut net = Network {
        name: name.into(),
        dir: dir.join("networks").join(name),
        app_key: None,
        profile: profile_arg(a)?,
        roots: Vec::new(),
        listen: if name == DEV { LISTEN_DEV } else { LISTEN }.into(),
    };
    let root = new_roots(a, project, &mut net, io)?;
    Ok(NewNetwork { net, key, root })
}

fn new_project(a: &Args, io: &mut Io) -> R<()> {
    let name = name_arg(a)?;
    if let Some(p) = project_dir(io) {
        return Err(fail("newInProject", p!("path" => p.display())));
    }
    let dir = io.path(&name);
    must_be_new(&dir)?;
    let NewNetwork { net, key, .. } = new_network_of(a, &name, &dir, DEV, io)?;
    write_project(&dir, &name, io.lang)?;
    write_network(&net, &key)?;
    warn_weak(&key, &[name.clone(), DEV.into()], io);
    io.out(&msg(io.lang, "newProject", &p!("name" => name)));
    Ok(())
}

fn new_network(a: &Args, io: &mut Io) -> R<()> {
    let name = name_arg(a)?;
    let project = need_project(io)?;
    let others = networks(&project)?;
    must_be_new(&project.join("networks").join(&name))?;
    let project_name = project_name(&project)?;
    let NewNetwork { net, key, root } = new_network_of(a, &project_name, &project, &name, io)?;
    write_network(&net, &key)?;
    let services = folders(&project.join("services"));
    for s in &services {
        // the same port as in the other networks
        let known = others.iter().flat_map(|n| ports_of(&n.dir.join(s))).next();
        let port = match known {
            Some(p) => p,
            None => free_port(&networks(&project)?)?,
        };
        let code = code_of(&project.join("services").join(s));
        write_settings(&net.dir.join(s), &net, s, (port, code), Some(&key), io)?;
    }
    let list = if services.is_empty() {
        "-".into()
    } else {
        services.join(", ")
    };
    io.out(&msg(
        io.lang,
        "newNetwork",
        &p!("name" => name, "services" => list),
    ));
    // whoever loses one of them has to set up the network again (PLANUNG AK6)
    let file = format!("networks/{name}/{APP_KEY_FILE}");
    if name == DEV {
        // its own on each computer: whoever loses it creates it again
        let root = root.as_ref().map(|(file, root)| (file.as_path(), root));
        allow_noted(&project, root, io)?;
    } else {
        io.err(&match root {
            Some((r, _)) => msg(
                io.lang,
                "newNetworkBackup",
                &p!("appKey" => file, "root" => r.display()),
            ),
            None => msg(io.lang, "newNetworkBackupKey", &p!("appKey" => file)),
        });
    }
    let names = [project_name, name].into_iter().chain(services);
    warn_weak(&key, &names.collect::<Vec<_>>(), io);
    Ok(())
}

/// `alligator dev`: the settings of a service that came with Git (PLANUNG SA4), as `new service` writes
/// them. Nothing happens if there is a folder for it or no network `dev`.
pub(crate) fn settings_in_dev(project: &Path, service: &str, io: &mut Io) -> R<()> {
    let dir = project.join("networks").join(DEV);
    if !dir.join("net.json").is_file() || dir.join(service).exists() || !valid_name(service) {
        return Ok(());
    }
    let nets = networks(project)?;
    let net = read_network(&dir, DEV)?;
    let known = nets.iter().flat_map(|n| ports_of(&n.dir.join(service)));
    let port = match known.into_iter().next() {
        Some(p) => p,
        None => free_port(&nets)?,
    };
    let key = match &net.app_key {
        Some(_) => None, // it is in node.json
        None => network_app_key(&dir, DEV, io)?,
    };
    let code = code_of(&project.join("services").join(service));
    let at = (port, code);
    write_settings(&dir.join(service), &net, service, at, key.as_deref(), io)?;
    io.err(&msg(io.lang, "devSettings", &p!("name" => service)));
    Ok(())
}

pub(crate) fn must_be_new(dir: &Path) -> R<()> {
    if dir.exists() {
        return Err(fail("exists", p!("path" => dir.display())));
    }
    Ok(())
}

/// The programming language from `--lang`, otherwise a question in the terminal.
pub(crate) fn code_arg(a: &Args, io: &mut Io) -> R<Code> {
    let unknown = |s: &str| fail("newCodeUnknown", p!("lang" => s));
    if let Some(s) = one(a, CODE)? {
        return parse_code(&s).ok_or_else(|| unknown(&s));
    }
    if !std::io::stdin().is_terminal() {
        return Err(fail("newCodeMissing", p!()));
    }
    eprint!("{}", msg(io.lang, "newCodeAsk", &p!()));
    let _ = std::io::stderr().flush();
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line).map_err(text)?;
    parse_code(line.trim()).ok_or_else(|| unknown(line.trim()))
}

/// The checkout from `--lib`: it has the library of this language.
pub(crate) fn lib_arg(a: &Args, code: Code, io: &Io) -> R<Option<PathBuf>> {
    let Some(l) = one(a, "lib")? else {
        return Ok(None);
    };
    let dir = io.path(&l);
    let file = match code {
        Code::Rust => "rust/Cargo.toml",
        Code::Ts => "js/package.json",
        Code::Go => "go/go.mod",
    };
    if !dir.join(file).is_file() {
        return Err(fail(
            "newLibInvalid",
            p!("path" => dir.join(file).display()),
        ));
    }
    Ok(Some(dir))
}

/// The tool of a language: program, argument for its version, oldest version.
fn tool(c: Code) -> (&'static str, &'static str, (u32, u32)) {
    match c {
        Code::Rust => ("cargo", "--version", (1, 101)),
        Code::Ts => ("node", "--version", (26, 0)),
        Code::Go => ("go", "version", (1, 27)),
    }
}

/// `cargo 1.101.0 (…)`, `v26.15.1`, `go version go1.27.1 …` → the first `a.b`.
fn version_in(s: &str) -> Option<(u32, u32)> {
    s.split(|c: char| !c.is_ascii_digit() && c != '.')
        .find_map(|w| {
            let mut n = w.split('.');
            Some((n.next()?.parse().ok()?, n.next()?.parse().ok()?))
        })
}

/// Says what is missing to build a service in this language; `None` if nothing is.
fn tool_hint(c: Code, io: &Io) -> Option<String> {
    let (program, arg, min) = tool(c);
    let out = Command::new(program)
        .arg(arg)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output();
    let found = (out.ok())
        .filter(|o| o.status.success())
        .and_then(|o| version_in(&String::from_utf8_lossy(&o.stdout)));
    if found.is_some_and(|v| v >= min) {
        return None;
    }
    let key = match c {
        Code::Rust => "newToolRust",
        Code::Ts => "newToolTs",
        Code::Go => "newToolGo",
    };
    let v = |(a, b): (u32, u32)| format!("{a}.{b}");
    let found = found.map_or("-".into(), v);
    Some(msg(io.lang, key, &p!("min" => v(min), "found" => found)))
}

fn new_service(a: &Args, io: &mut Io) -> R<()> {
    let name = name_arg(a)?;
    let project = project_dir(io);
    let (dir, nets) = match &project {
        Some(p) => {
            must_be_new(&p.join("apps").join(&name))?;
            (p.join("services").join(&name), networks(p)?)
        }
        None => (io.path(&name), Vec::new()),
    };
    must_be_new(&dir)?;
    for n in &nets {
        must_be_new(&n.dir.join(&name))?;
    }
    if project.is_some() && app_key_arg(a, io)?.is_some() {
        return Err(fail("newAppKeyInNet", p!()));
    }
    let code = code_arg(a, io)?;
    let lib = lib_arg(a, code, io)?;
    let port = free_port(&nets)?;
    // from the folder of the service
    let node_json = match nets.first() {
        Some(n) => format!("../../networks/{}/{name}/node.json", n.name),
        None => "node/node.json".into(),
    };
    let files = ServiceFiles {
        name: &name,
        code,
        port,
        node_json: &node_json,
        lib: lib.as_deref(),
    };
    if let Some(p) = &project {
        write_service(&dir, &files)?;
        if code == Code::Rust {
            write_cargo_config(p)?;
        }
        for n in &nets {
            let key = match &n.app_key {
                Some(_) => None, // it is in node.json
                None => network_app_key(&n.dir, &n.name, io)?,
            };
            let at = (port, Some(code));
            write_settings(&n.dir.join(&name), n, &name, at, key.as_deref(), io)?;
            if n.app_key.is_none() && key.is_none() {
                let (net, dir) = (&n.dir, n.dir.join(&name));
                let paths = p!("network" => n.name, "path" => net.join(APP_KEY_FILE).display(), "dir" => dir.display());
                io.err(&msg(io.lang, "newNoAppKey", &paths));
            }
        }
    } else {
        // a service on its own: its settings in node/, a network of its own
        let key = new_key(a, io)?;
        let net = Network {
            name: String::new(),
            dir: dir.clone(),
            app_key: None,
            profile: profile_arg(a)?,
            roots: many(a, "root"),
            listen: LISTEN.into(),
        };
        self::node_json(&net, port, Some(code))?;
        write_service(&dir, &files)?;
        write_gitignore(&dir, false)?;
        let at = (port, Some(code));
        write_settings(&dir.join("node"), &net, &name, at, Some(&key), io)?;
        warn_weak(&key, std::slice::from_ref(&name), io);
    }
    report_service(&name, code, &node_json, project.is_some(), io);
    Ok(())
}

/// What there is now and the commands to start, call and test it.
fn report_service(name: &str, code: Code, node_json: &str, project: bool, io: &mut Io) {
    let test = match code {
        Code::Rust => "cargo test",
        Code::Ts => "npm test",
        Code::Go => "go test",
    };
    let (dir, node, start) = if project {
        let node = node_json.trim_start_matches("../../");
        (
            format!("services/{name}"),
            node.trim_end_matches("/node.json").to_string(),
            "alligator dev".to_string(),
        )
    } else {
        let start = format!("alligator dev {name}");
        (name.to_string(), format!("{name}/node"), start)
    };
    io.out(&msg(
        io.lang,
        "newService",
        &p!("name" => name, "code" => code_name(code), "dir" => dir, "node" => node,
            "start" => start, "test" => test),
    ));
    tool_hints(code, io);
}

/// What is still missing on this computer, for a service and for an app.
pub(crate) fn tool_hints(code: Code, io: &mut Io) {
    if let Some(hint) = tool_hint(code, io) {
        io.err(&hint);
    }
}

pub fn new_command(cmd: &str) -> Option<fn(&Args, &mut Io) -> R<()>> {
    match cmd {
        "project" => Some(new_project),
        "network" => Some(new_network),
        "service" => Some(new_service),
        "app" => Some(new_app),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        for s in ["a", "images", "my-stack", "splat2", "x-1-y"] {
            assert!(valid_name(s), "{s}");
        }
        for s in [
            "",
            "Images",
            "bild größe",
            "-a",
            "a-",
            "a--b",
            "1a",
            "a_b",
            "a.b",
            "../a",
            "a/b",
            "test",
            "type",
            "con",
            "com1",
            "alligator",
            &"a".repeat(41),
        ] {
            assert!(!valid_name(s), "{s}");
        }
    }

    #[test]
    fn suggestions() {
        for (s, want) in [
            ("meinstäck", Some("meinstaeck")),
            ("Bilder Größe", Some("bilder-groesse")),
            ("a__b", Some("a-b")),
            ("test", Some("test-service")),
            ("../x", Some("x")),
            ("1a", None),
            ("???", None),
            ("图片", None),
        ] {
            assert_eq!(suggest_name(s).as_deref(), want, "{s}");
        }
    }

    #[test]
    fn versions() {
        for (s, want) in [
            ("cargo 1.96.0 (abc 2026-05-01)", Some((1, 96))),
            ("v24.12.1\n", Some((24, 12))),
            ("go version go1.27.1 windows/amd64", Some((1, 27))),
            ("nothing", None),
        ] {
            assert_eq!(version_in(s), want, "{s}");
        }
    }

    #[test]
    fn the_language_of_the_code_and_of_the_output() {
        let argv = |s: &str| s.split(' ').map(String::from).collect::<Vec<_>>();
        let mut a = crate::args::parse_args(&argv("new service x --lang go --lang en")).unwrap();
        take_code_lang(&mut a);
        assert_eq!(one(&a, CODE).unwrap().as_deref(), Some("go"));
        assert_eq!(one(&a, "lang").unwrap().as_deref(), Some("en"));
        // elsewhere --lang stays what it is
        let mut a = crate::args::parse_args(&argv("node check --lang go")).unwrap();
        take_code_lang(&mut a);
        assert_eq!(one(&a, "lang").unwrap().as_deref(), Some("go"));
    }
}
