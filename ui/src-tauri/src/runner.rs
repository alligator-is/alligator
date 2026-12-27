//! Starting nodes from the app (PLANUNG 61, step 5.4), without Tauri (testable): like
//! `alligator run node.json --engine rust|node|go`. `rust` runs in this process with `run_node`;
//! `node` and `go` run as child processes without a console window. They say with the JSON line
//! of every engine (`alligator::engine`) that their node runs; an own program with own methods
//! need not, then its node is asked (`own_program`). Output lines are kept (the last [`MAX_LINES`]); all
//! nodes stop when the app ends. Also reading, checking and writing `node.json` and creating a
//! new node like `alligator node init`.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alligator::app_key::{APP_KEY_FILE, Weak, names_of, settings_with_key, weak_app_key};
use alligator::config::{
    NODE_FILES, NodeInit, check_node_config, load_node_config, node_config_schema, node_init_json,
    parse_app_key_file,
};
use alligator::engine::{
    Started, end_with_this_process, no_console_window, parse_started, resolve_node_engine,
};
use alligator::run::{RunOptions, RunningNode, close_node, run_node, stop_node};
use serde_json::{Value as J, json};

use crate::admin::{AppError, app_error, write_secret};
use crate::own_program::answering_node;

/// Output lines kept per node.
pub const MAX_LINES: usize = 1000;
/// How long an engine may take until its node runs.
pub const START_TIMEOUT: Duration = Duration::from_secs(30);
/// How often the node of an own program is asked whether it runs, and how long it may take to
/// answer: before the start (does it run already?) and after it.
const ASK_EVERY: Duration = Duration::from_millis(300);
const ANSWER_BEFORE: Duration = Duration::from_millis(300);
const ANSWER: Duration = Duration::from_secs(5);
/// Largest `node.json` the editor reads.
const MAX_CONFIG_BYTES: u64 = 1 << 20;

enum Handle {
    Rust(Box<RunningNode>),
    Child(Arc<Mutex<Child>>),
    None,
}

struct NodeRun {
    path: PathBuf,
    engine: String,
    /// As given at the start (for "start with the app").
    program: Option<String>,
    /// starting, running, stopped (by the app), ended (by itself), failed
    state: &'static str,
    started: Option<Started>,
    /// With a DHT on: a name in the `appKey` by which it can be guessed (PLANUNG AK8).
    key_name: Option<String>,
    exit: Option<i32>,
    error: Option<AppError>,
    since_ms: i64,
    lines: VecDeque<String>,
    /// Number of the first line in `lines` (lines are numbered from 0 for `output`).
    first_line: usize,
    handle: Handle,
}

type OnChange = Arc<dyn Fn() + Send + Sync>;

/// The nodes this app started.
#[derive(Clone)]
pub struct Runner {
    nodes: Arc<Mutex<HashMap<u32, NodeRun>>>,
    next: Arc<Mutex<u32>>,
    on_change: Arc<Mutex<Option<OnChange>>>,
}

pub fn create_runner() -> Runner {
    Runner {
        nodes: Arc::new(Mutex::new(HashMap::new())),
        next: Arc::new(Mutex::new(1)),
        on_change: Arc::new(Mutex::new(None)),
    }
}

/// Called after every change of a node's state (for the tray icon).
pub fn set_on_change(r: &Runner, f: impl Fn() + Send + Sync + 'static) {
    *r.on_change.lock().unwrap() = Some(Arc::new(f));
}

fn changed(r: &Runner) {
    let f = r.on_change.lock().unwrap().clone();
    if let Some(f) = f {
        f();
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn push_line(r: &Runner, id: u32, line: String) {
    if let Some(n) = r.nodes.lock().unwrap().get_mut(&id) {
        n.lines.push_back(line);
        while n.lines.len() > MAX_LINES {
            n.lines.pop_front();
            n.first_line += 1;
        }
    }
}

fn set_state(r: &Runner, id: u32, f: impl FnOnce(&mut NodeRun)) {
    if let Some(n) = r.nodes.lock().unwrap().get_mut(&id) {
        f(n);
    }
    changed(r);
}

/// What the UI gives to start a node.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
pub struct StartInput {
    /// Path of `node.json`.
    pub path: String,
    /// `rust` (default), `node` or `go`.
    #[serde(default)]
    pub engine: Option<String>,
    /// Own program instead of the engine's, e.g. of a service with own methods: a script for
    /// `node`, any built program for `go`.
    #[serde(default)]
    pub program: Option<String>,
}

fn addresses(s: &Started) -> Vec<String> {
    let quic = s.quic.iter().filter_map(|a| {
        let ma = alligator::quic_dial::quic_multiaddr(&a.parse().ok()?);
        alligator::multiaddr::multiaddr_text(&ma).ok()
    });
    (s.addresses.iter().chain(&s.web_sockets).cloned())
        .chain(quic)
        .collect()
}

fn info(id: u32, n: &NodeRun) -> J {
    let s = n.started.clone().unwrap_or_default();
    json!({
        "id": id,
        "path": n.path.display().to_string(),
        "engine": n.engine,
        "program": n.program,
        "state": n.state,
        "peer": n.started.as_ref().map(|_| s.peer.clone()),
        // TCP and WebSocket listeners in one list (WS.6), and those for QUIC as multiaddrs
        "addresses": addresses(&s),
        "local": s.local,
        "discovery": s.discovery,
        "methods": s.methods,
        "dhtPort": s.dht_port,
        "dhtPortTaken": s.dht_port_taken,
        "pkarrError": s.pkarr_error,
        "appKeyName": n.key_name,
        "exit": n.exit,
        "error": n.error.as_ref().map(|e| json!({"code": e.code, "params": e.params})),
        "sinceMs": n.since_ms,
        "lines": n.first_line + n.lines.len(),
    })
}

/// The started nodes, newest first.
pub fn node_list(r: &Runner) -> String {
    let g = r.nodes.lock().unwrap();
    let mut ids: Vec<&u32> = g.keys().collect();
    ids.sort_by(|a, b| b.cmp(a));
    J::Array(ids.into_iter().map(|id| info(*id, &g[id])).collect()).to_string()
}

/// Output lines of a node from line `from` on (numbered from 0), and the next number.
pub fn node_output(r: &Runner, id: u32, from: usize) -> Result<String, AppError> {
    let g = r.nodes.lock().unwrap();
    let n = g
        .get(&id)
        .ok_or_else(|| app_error("unknownNode", &[("id", &id.to_string())]))?;
    let skip = from.saturating_sub(n.first_line);
    let lines: Vec<&String> = n.lines.iter().skip(skip).collect();
    Ok(json!({
        "from": from.max(n.first_line),
        "lines": lines,
        "next": n.first_line + n.lines.len(),
    })
    .to_string())
}

/// Removes ended, stopped and failed nodes from the list.
pub fn node_forget(r: &Runner) {
    r.nodes
        .lock()
        .unwrap()
        .retain(|_, n| n.state == "running" || n.state == "starting");
    changed(r);
}

/// Number of nodes that are starting or running.
pub fn running_count(r: &Runner) -> usize {
    r.nodes
        .lock()
        .unwrap()
        .values()
        .filter(|n| n.state == "running" || n.state == "starting")
        .count()
}

/// Names (folder of `node.json`) and IDs of the running nodes, for the tray menu.
pub fn running_names(r: &Runner) -> Vec<(u32, String)> {
    let g = r.nodes.lock().unwrap();
    let mut v: Vec<(u32, String)> = g
        .iter()
        .filter(|(_, n)| n.state == "running" || n.state == "starting")
        .map(|(id, n)| (*id, node_name(&n.path, &n.engine)))
        .collect();
    v.sort();
    v
}

/// The folder of a node; for `camera/node/node.json` (`alligator new service`) the service.
fn node_name(path: &Path, engine: &str) -> String {
    let name = |d: Option<&Path>| Some(d?.file_name()?.to_string_lossy().to_string());
    let dir = name(path.parent())
        .filter(|n| n != "node")
        .or_else(|| name(path.ancestors().nth(2)))
        .or_else(|| name(path.parent()))
        .unwrap_or_else(|| path.display().to_string());
    format!("{dir} ({engine})")
}

/// Starts a node; returns when it runs (its info) or with the reason it did not start.
pub async fn node_start(r: &Runner, input: StartInput) -> Result<String, AppError> {
    let path = PathBuf::from(input.path.trim());
    let engine = input.engine.clone().unwrap_or_else(|| "rust".into());
    if !path.is_file() {
        return Err(app_error(
            "nodeConfig",
            &[("text", &format!("{} not found", path.display()))],
        ));
    }
    // the same checks as the node will do, with the path of the problem; only a missing seed
    // file is no problem, the node creates it (SPEC 11.4)
    if let Err(e) = load_node_config(&path)
        && !matches!(e.issues.as_slice(), [x] if x.path == "seed" && x.code == "missing")
    {
        // not in Git: after `git clone` it is missing (PLANUNG AK5)
        if (e.issues.iter()).any(|x| x.path == "appKeyFile" && x.code == "missing") {
            let file = app_key_file(&path).unwrap_or_default();
            let file = file.display().to_string();
            return Err(app_error("appKeyFileMissing", &[("path", &file)]));
        }
        return Err(app_error("nodeConfig", &[("text", &e.to_string())]));
    }
    let program = input
        .program
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty());
    match engine.as_str() {
        "rust" if program.is_some() => return Err(app_error("programNotRust", &[])),
        "rust" | "node" | "go" => {}
        _ => return Err(app_error("engineUnknown", &[("engine", &engine)])),
    }
    let twice = || app_error("alreadyRunning", &[("path", &path.display().to_string())]);
    // started elsewhere, e.g. in a terminal: its answer would count as that of the new program
    if program.is_some() && answering_node(&path, ANSWER_BEFORE).await.is_some() {
        return Err(twice());
    }
    let id = {
        let mut g = r.nodes.lock().unwrap();
        if g.values()
            .any(|n| n.path == path && (n.state == "running" || n.state == "starting"))
        {
            return Err(twice());
        }
        let mut next = r.next.lock().unwrap();
        let id = *next;
        *next += 1;
        g.insert(
            id,
            NodeRun {
                path: path.clone(),
                engine: engine.clone(),
                program: program.map(str::to_string),
                state: "starting",
                started: None,
                key_name: key_name(&path),
                exit: None,
                error: None,
                since_ms: now_ms(),
                lines: VecDeque::new(),
                first_line: 0,
                handle: Handle::None,
            },
        );
        id
    };
    changed(r);
    let res = if engine == "rust" {
        start_rust(r, id, &path).await
    } else {
        let r2 = r.clone();
        let p2 = path.clone();
        let program = program.map(str::to_string);
        tokio::task::spawn_blocking(move || start_child(&r2, id, &p2, &engine, program))
            .await
            .map_err(|e| app_error("engineStart", &[("program", "?"), ("text", &e.to_string())]))
            .and_then(|x| x)
    };
    match res {
        Ok(()) => {
            let g = r.nodes.lock().unwrap();
            Ok(info(id, &g[&id]).to_string())
        }
        Err(e) => {
            set_state(r, id, |n| {
                n.state = "failed";
                n.error = Some(e.clone());
            });
            Err(e)
        }
    }
}

async fn start_rust(r: &Runner, id: u32, path: &Path) -> Result<(), AppError> {
    let (r2, r3) = (r.clone(), r.clone());
    let n = run_node(
        path,
        RunOptions {
            on_handler_error: Some(Arc::new(move |m: &str, e| {
                let t = e.message.clone().unwrap_or_else(|| e.code.to_string());
                push_line(&r2, id, format!("{m}: {t}"));
            })),
            on_token_ends: Some(Arc::new(move |t| push_line(&r3, id, t.to_string()))),
            ..RunOptions::default()
        },
    )
    .await
    .map_err(|e| app_error("engineFailedText", &[("text", &e)]))?;
    let started = Started {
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
    };
    set_state(r, id, |x| {
        x.state = "running";
        x.started = Some(started);
        x.handle = Handle::Rust(Box::new(n));
    });
    Ok(())
}

fn start_child(
    r: &Runner,
    id: u32,
    path: &Path,
    engine: &str,
    program: Option<String>,
) -> Result<(), AppError> {
    let own = program.is_some();
    let dir = path
        .parent()
        .filter(|d| !d.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
        .to_path_buf();
    let (prog, mut args) = if engine == "node" {
        let script = match program {
            Some(p) => PathBuf::from(p),
            None => resolve_node_engine(&dir).ok_or_else(|| app_error("nodeEngineMissing", &[]))?,
        };
        ("node".to_string(), vec![script.display().to_string()])
    } else {
        (program.unwrap_or_else(|| "alligator-node".into()), vec![])
    };
    args.push(path.display().to_string());
    let mut cmd = Command::new(&prog);
    cmd.args(&args)
        .current_dir(&dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    no_console_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| {
        app_error(
            "engineStart",
            &[("program", &prog), ("text", &e.to_string())],
        )
    })?;
    // if the app crashes, the engine must not keep running unseen
    if let Err(e) = end_with_this_process(&child) {
        push_line(r, id, format!("note: job object: {e}"));
    }
    let stdout = child.stdout.take().expect("stdout");
    let stderr = child.stderr.take().expect("stderr");
    let child = Arc::new(Mutex::new(child));
    set_state(r, id, |n| n.handle = Handle::Child(child.clone()));
    // stderr: every line into the output
    let r_err = r.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            push_line(&r_err, id, line);
        }
    });
    // stdout: the start line says the node runs, all other lines go into the output
    let (tx, rx) = std::sync::mpsc::channel::<Option<Started>>();
    let r_out = r.clone();
    std::thread::spawn(move || {
        let mut started = false;
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            match parse_started(&line) {
                Some(s) if !started => {
                    started = true;
                    let _ = tx.send(Some(s));
                }
                _ => push_line(&r_out, id, line),
            }
        }
        let _ = tx.send(None);
    });
    // watch for the end of the process
    let r_wait = r.clone();
    let c_wait = child.clone();
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_millis(300));
            let status = c_wait.lock().unwrap().try_wait();
            match status {
                Ok(None) => continue,
                Ok(Some(s)) => {
                    set_state(&r_wait, id, |n| {
                        n.exit = s.code();
                        if n.state == "running" {
                            n.state = "ended";
                        }
                    });
                    break;
                }
                Err(_) => break,
            }
        }
    });
    let runs = |started: Started| {
        set_state(r, id, |n| {
            n.state = "running";
            n.started = Some(started);
        });
        Ok(())
    };
    use std::sync::mpsc::RecvTimeoutError;
    let until = Instant::now() + START_TIMEOUT;
    loop {
        match rx.recv_timeout(ASK_EVERY) {
            Ok(Some(started)) => return runs(started),
            Ok(None) | Err(RecvTimeoutError::Disconnected) => {
                // ended without the line: wait a moment for the exit code and the last lines
                let code = wait_exit(&child, Duration::from_secs(2));
                return Err(app_error(
                    "engineFailed",
                    &[
                        ("program", &prog),
                        ("code", &code.map_or("?".into(), |c| c.to_string())),
                    ],
                ));
            }
            Err(RecvTimeoutError::Timeout) if Instant::now() >= until => {
                let _ = child.lock().unwrap().kill();
                return Err(app_error(
                    "engineTimeout",
                    &[
                        ("program", &prog),
                        ("s", &START_TIMEOUT.as_secs().to_string()),
                    ],
                ));
            }
            Err(RecvTimeoutError::Timeout) if own => {
                let ask = answering_node(path, ANSWER);
                if let Some(started) = tokio::runtime::Handle::current().block_on(ask) {
                    return runs(started);
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
        }
    }
}

fn wait_exit(child: &Arc<Mutex<Child>>, max: Duration) -> Option<i32> {
    let until = Instant::now() + max;
    while Instant::now() < until {
        if let Ok(Some(s)) = child.lock().unwrap().try_wait() {
            return s.code();
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    None
}

/// Stops a node: `rust` closes it in the process, `node` and `go` end their process.
pub fn node_stop(r: &Runner, id: u32) -> Result<(), AppError> {
    let handle = {
        let mut g = r.nodes.lock().unwrap();
        let n = g
            .get_mut(&id)
            .ok_or_else(|| app_error("unknownNode", &[("id", &id.to_string())]))?;
        if n.state != "running" && n.state != "starting" {
            return Ok(());
        }
        n.state = "stopped";
        std::mem::replace(&mut n.handle, Handle::None)
    };
    match handle {
        // forwardings at the router are deleted in the background (D7)
        Handle::Rust(n) => {
            // closing the node's connections starts tasks (connection manager, going away): it
            // needs a Tokio runtime, also from the tray menu and at the end of the app, which run
            // on the main thread without one (that was an abort of the whole app)
            let rt = tokio::runtime::Handle::try_current()
                .unwrap_or_else(|_| tauri::async_runtime::handle().inner().clone());
            let _in = rt.enter();
            close_node(&n);
            rt.spawn(async move { stop_node(&n).await });
        }
        Handle::Child(c) => {
            let mut c = c.lock().unwrap();
            let _ = c.kill();
            let _ = c.wait();
        }
        Handle::None => {}
    }
    changed(r);
    Ok(())
}

/// Stops every node (when the app ends).
pub fn stop_all(r: &Runner) {
    let ids: Vec<u32> = r.nodes.lock().unwrap().keys().copied().collect();
    for id in ids {
        let _ = node_stop(r, id);
    }
}

// ---------------------------------------------------------------------------------------------
// node.json

/// Text of a `node.json` for the editor (it holds paths, never a key).
pub fn config_read(path: &str) -> Result<String, AppError> {
    let p = Path::new(path.trim());
    let meta = std::fs::metadata(p).map_err(|e| file_error(p, e))?;
    if meta.len() > MAX_CONFIG_BYTES {
        return Err(app_error(
            "fileTooLarge",
            &[("path", &p.display().to_string())],
        ));
    }
    std::fs::read_to_string(p).map_err(|e| file_error(p, e))
}

fn file_error(p: &Path, e: std::io::Error) -> AppError {
    app_error(
        "fileUnreadable",
        &[("path", &p.display().to_string()), ("text", &e.to_string())],
    )
}

/// The file that `appKeyFile` in a `node.json` names.
fn app_key_file(node_json: &Path) -> Option<PathBuf> {
    let j: J = serde_json::from_str(&std::fs::read_to_string(node_json).ok()?).ok()?;
    Some(node_json.with_file_name(j.get("appKeyFile")?.as_str()?))
}

/// The `appKey` of a node, also from its `appKeyFile`: for an invitation text, which contains it,
/// and for a second node of the same network.
pub fn app_key_read(path: &str) -> Result<String, AppError> {
    let p = Path::new(path.trim());
    if let Some(c) = settings_with_key(p) {
        return Ok(c.app_key);
    }
    let file = app_key_file(p).unwrap_or_else(|| p.into());
    let text = "no valid appKey";
    Err(app_error(
        "fileUnreadable",
        &[("path", &file.display().to_string()), ("text", text)],
    ))
}

/// The name that makes the `appKey` of a node with a DHT easy to guess: that of its project, its
/// network or its service. A short key the node reports itself (`weak-key` in admin.status).
fn key_name(path: &Path) -> Option<String> {
    let c = settings_with_key(path).filter(|c| c.dht.on || c.mainline.on)?;
    match weak_app_key(&c.app_key, &names_of(path))? {
        Weak::Name(n) => Some(n),
        Weak::Short => None,
    }
}

/// Findings of a `node.json` text: `[{path, code, message}]`, empty if it is valid. A JSON
/// syntax error is one finding with code `json` and its line and column.
pub fn config_check(text: &str) -> String {
    let issues: Vec<J> = match serde_json::from_str::<J>(text) {
        Err(e) => vec![
            json!({"path": "", "code": "json", "message": e.to_string(), "line": e.line(), "column": e.column()}),
        ],
        Ok(raw) => match check_node_config(&raw) {
            Ok(_) => vec![],
            Err(list) => list
                .iter()
                .map(|i| json!({"path": i.path, "code": i.code, "message": i.message}))
                .collect(),
        },
    };
    J::Array(issues).to_string()
}

/// Writes a `node.json` text after checking it (unchanged formatting).
pub fn config_write(path: &str, text: &str) -> Result<(), AppError> {
    let issues: Vec<J> = serde_json::from_str(&config_check(text)).unwrap_or_default();
    if let Some(first) = issues.first() {
        return Err(app_error(
            "configInvalid",
            &[
                ("count", &issues.len().to_string()),
                ("path", first["path"].as_str().unwrap_or("")),
                ("text", first["message"].as_str().unwrap_or("")),
            ],
        ));
    }
    let p = Path::new(path.trim());
    alligator::node::write_atomic(p, text.as_bytes()).map_err(|e| file_error(p, e))
}

/// JSON Schema of `node.json` for the editor.
pub fn config_schema() -> String {
    node_config_schema().to_string()
}

/// What the UI gives for a new node.
#[derive(Clone, Debug, Default, serde::Deserialize)]
pub struct InitInput {
    pub dir: String,
    #[serde(rename = "appKey")]
    pub app_key: String,
    /// With an empty `appKey`: a `node.json` of the same network whose key the new node gets, so
    /// that the UI does not see it.
    #[serde(rename = "appKeyFrom", default)]
    pub app_key_from: Option<String>,
    #[serde(default)]
    pub profile: Option<String>,
    #[serde(default)]
    pub listen: Vec<String>,
    #[serde(default)]
    pub roots: Vec<String>,
    /// Content of `access.datalog` (a commented template in the UI's language).
    #[serde(rename = "accessTemplate", default)]
    pub access_template: String,
    /// An invitation with `net` (PLANUNG 68.6 "Einem Netz beitreten"): app key and profile
    /// come from it, so the UI never sees the key; `appKey` and `profile` are then ignored.
    #[serde(default)]
    pub invite: Option<String>,
}

/// Creates a node like `alligator node init`: `node.seed` (new random seed, only readable
/// by the user), `node.json`, `access.datalog`; refuses if one exists. Returns the path of
/// `node.json`.
pub fn node_init(input: &InitInput) -> Result<String, AppError> {
    let dir = PathBuf::from(input.dir.trim());
    if dir.as_os_str().is_empty() {
        return Err(app_error("pathMissing", &[]));
    }
    let files: Vec<PathBuf> = NODE_FILES
        .iter()
        .chain([&APP_KEY_FILE])
        .map(|f| dir.join(f))
        .collect();
    let there: Vec<String> = files
        .iter()
        .filter(|f| f.exists())
        .map(|f| f.display().to_string())
        .collect();
    if !there.is_empty() {
        return Err(app_error("nodeFilesExist", &[("files", &there.join(", "))]));
    }
    let from_invite = match input.invite.as_deref().map(str::trim) {
        Some(t) if !t.is_empty() => Some(crate::invites::invite_net(t)?),
        _ => None,
    };
    let app_key = match (&from_invite, input.app_key.trim(), &input.app_key_from) {
        (Some((net, _)), _, _) => net.clone(),
        (None, "", Some(node)) => app_key_read(node)?,
        (None, k, _) => k.to_string(),
    };
    if parse_app_key_file(app_key.as_bytes()).as_deref() != Some(app_key.as_str()) {
        return Err(app_error("appKeyMissing", &[]));
    }
    let profile = match &from_invite {
        Some((_, p)) => Some(p.to_string()),
        None => input.profile.clone(),
    };
    let listen: Vec<String> = input
        .listen
        .iter()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    let text = node_init_json(&NodeInit {
        // the key in a file of its own, only for this user, like the command (PLANUNG RA11)
        app_key: None,
        app_key_file: Some(APP_KEY_FILE.into()),
        profile,
        // like the command: an invited node listens only where it is told to (PLANUNG PN2)
        listen: (from_invite.is_some() || !listen.is_empty()).then_some(listen),
        roots: input
            .roots
            .iter()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect(),
    })
    .map_err(|issues| {
        let first = &issues[0];
        app_error(
            "configInvalid",
            &[
                ("count", &issues.len().to_string()),
                ("path", &first.path),
                ("text", &first.message),
            ],
        )
    })?;
    std::fs::create_dir_all(&dir).map_err(|e| file_error(&dir, e))?;
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed)
        .map_err(|e| app_error("sign", &[("code", "random"), ("text", &e.to_string())]))?;
    let hex: String = seed.iter().map(|b| format!("{b:02x}")).collect();
    write_secret(&files[0], format!("{hex}\n").as_bytes()).map_err(|e| file_error(&files[0], e))?;
    write_secret(&files[3], format!("{app_key}\n").as_bytes())
        .map_err(|e| file_error(&files[3], e))?;
    std::fs::write(&files[1], text).map_err(|e| file_error(&files[1], e))?;
    std::fs::write(&files[2], &input.access_template).map_err(|e| file_error(&files[2], e))?;
    Ok(files[1].display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As the ticket of a node takes them.
    #[test]
    fn addresses_with_quic() {
        let of = |v: &[&str]| v.iter().map(|a| a.to_string()).collect::<Vec<_>>();
        let s = Started {
            addresses: of(&["127.0.0.1:4100"]),
            quic: of(&["127.0.0.1:4100", "[::1]:4101"]),
            ..Started::default()
        };
        let quic = [
            "/ip4/127.0.0.1/udp/4100/quic-v1",
            "/ip6/::1/udp/4101/quic-v1",
        ];
        assert_eq!(addresses(&s), of(&["127.0.0.1:4100", quic[0], quic[1]]));
    }

    #[test]
    fn names_of_nodes_in_the_tray() {
        let name = |parts: &[&str]| node_name(&parts.iter().collect::<PathBuf>(), "rust");
        assert_eq!(name(&["nodes", "chat", "node.json"]), "chat (rust)");
        assert_eq!(
            name(&["code", "camera", "node", "node.json"]),
            "camera (rust)"
        );
        assert_eq!(name(&["node", "node.json"]), "node (rust)");
        assert_eq!(name(&["node.json"]), "node.json (rust)");
    }
}
