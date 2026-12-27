//! What the Tauri commands do, without Tauri (testable): connections to nodes over the admin
//! client of the library (`admin_client`, the same path as `alligator node …`). Keys and tokens
//! stay in this process; the UI gets JSON text only (PLANUNG 9.3b, 61).

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

use alligator::admin_client::{
    AdminAddr, AdminTarget, ConnectError, connect_admin_with, describe_methods, json_text,
    local_target, parse_arg, parse_network_addr, privacy_export_all, profile_of_name,
    ticket_target,
};
use alligator::api::{duplex, sink_open, source};
use alligator::authorizer::TokenBundle;
use alligator::balance::{Excluded, Hw, Load, Needs, Ranked, parse_needs};
use alligator::cbor::Value;
use alligator::distribute::{
    BalanceOptions, Balancer, BalancerOptions, balanced_call as balanced_call_at,
    balancer_candidates, close_balancer, create_balancer,
};
use alligator::identity::{Profile, create_identity, parse_peer_id_text, peer_id_text};
use alligator::local::socket_path_too_long;
use alligator::roots::{parse_root_id_text, parse_token_text, root_id_text, token_text};
use alligator::rpc::{
    CallError, RpcConn, Stream, close_rpc, close_rpc_gracefully, invoke_name, stream_close_send,
    stream_ended, stream_recv, stream_result, stream_send,
};
use alligator::text::trim_text;
use alligator::ticket::parse_ticket;
use alligator::transport::TransportError;

use crate::call_args::fit_args;
use crate::guard::{is_key_file, is_remote};
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use tokio::sync::Mutex;
use tokio::task::AbortHandle;

/// Error of a command: a code for the text catalog of the UI (`error.<code>`) and parameters.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AppError {
    pub code: String,
    pub params: BTreeMap<String, String>,
}

/// Error with code and parameters.
pub fn app_error(code: &str, params: &[(&str, &str)]) -> AppError {
    AppError {
        code: code.into(),
        params: params
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
    }
}

/// A node as the UI gives it (`TargetInput` in ui/src/core/identities.ts).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum TargetInput {
    /// A connection from `connections.json` (kept.rs).
    Kept {
        peer: String,
        /// `local` or `network`.
        way: String,
    },
    Local {
        node: String,
    },
    Network {
        ticket: Option<String>,
        peer: Option<String>,
        addr: Option<String>,
        #[serde(rename = "appKey")]
        app_key: String,
        profile: Option<String>,
        #[serde(default)]
        tokens: Vec<String>,
    },
}

/// Where a connection goes, ready to connect.
pub struct Resolved {
    pub target: AdminTarget,
    pub tokens: Vec<TokenBundle>,
    pub kind: &'static str,
    pub to: String,
}

/// Why connecting to `to` failed, for the UI.
fn connect_error(e: ConnectError, to: &str) -> AppError {
    match e {
        ConnectError::Address(x) => app_error("address", &[("text", &x)]),
        ConnectError::PeerId => app_error("peerInvalid", &[]),
        ConnectError::PeerMismatch => app_error("peerMismatch", &[("to", to)]),
        ConnectError::Failed(x) => app_error("connectFailed", &[("to", to), ("text", &x)]),
    }
}

/// Target and tokens from the input: `node.json` for the local transport, else ticket or peer
/// ID with address; token files are read here (never in the UI).
pub fn resolve(input: &TargetInput) -> Result<Resolved, AppError> {
    match input {
        // the command looks it up first
        TargetInput::Kept { .. } => Err(app_error("targetMissing", &[])),
        TargetInput::Local { node } => {
            let target = local_target(Path::new(node))
                .map_err(|e| app_error("nodeConfig", &[("text", &e)]))?
                .ok_or_else(|| app_error("localOff", &[("node", node)]))?;
            if let AdminAddr::Local(path) = &target.addr
                && let Some(TransportError::LocalPathLong { length, max }) =
                    socket_path_too_long(path)
            {
                let (length, max) = (length.to_string(), max.to_string());
                return Err(app_error(
                    "localPathLong",
                    &[("to", path), ("length", &length), ("max", &max)],
                ));
            }
            // the node's `node.json`: the app finds the started node by it (rows, stopping, invitations)
            let to = node.clone();
            Ok(Resolved {
                target,
                tokens: vec![],
                kind: "local",
                to,
            })
        }
        TargetInput::Network {
            ticket,
            peer,
            addr,
            app_key,
            profile,
            tokens,
        } => {
            if app_key.trim().is_empty() {
                return Err(app_error("appKeyMissing", &[]));
            }
            let (target, to) = match (ticket.as_deref().map(str::trim), peer, addr) {
                (Some(t), _, _) if !t.is_empty() => {
                    parse_ticket(t).map_err(|_| app_error("ticketInvalid", &[]))?;
                    (
                        ticket_target(t, app_key).map_err(|e| connect_error(e, ""))?,
                        t.to_string(),
                    )
                }
                (_, Some(p), Some(a)) if !p.trim().is_empty() && !a.trim().is_empty() => (
                    AdminTarget {
                        addr: parse_network_addr(a.trim()).map_err(|e| connect_error(e, ""))?,
                        peer: p.trim().to_string(),
                        app_key: app_key.clone(),
                        profile: profile_of_name(profile.as_deref().unwrap_or("pq")),
                    },
                    a.trim().to_string(),
                ),
                _ => return Err(app_error("targetMissing", &[])),
            };
            let mut bundles = Vec::new();
            for f in tokens {
                // a permission as text (`alt1…`, from an invitation or pasted) or the path of a token file
                let given = f.trim();
                let text = if given.len() > 4 && given[..4].eq_ignore_ascii_case("alt1") {
                    given.to_string()
                } else {
                    std::fs::read_to_string(given).map_err(|e| {
                        let shown = if given.chars().count() > 80 {
                            format!("{}…", given.chars().take(80).collect::<String>())
                        } else {
                            given.to_string()
                        };
                        app_error("tokenFile", &[("path", &shown), ("text", &e.to_string())])
                    })?
                };
                bundles.push(parse_token_text(&text).ok_or_else(|| {
                    // never the whole permission in a message: it is a secret
                    let shown = if given.chars().count() > 24 {
                        format!("{}…", given.chars().take(24).collect::<String>())
                    } else {
                        given.to_string()
                    };
                    app_error("tokenFile", &[("path", &shown), ("text", "invalid token")])
                })?);
            }
            Ok(Resolved {
                target,
                tokens: bundles,
                kind: "network",
                to,
            })
        }
    }
}

/// The app's own identity: seed in `identity.seed` (64 hex characters, like `admin.seed` of the
/// command), created on first use.
pub fn load_identity(dir: &Path) -> Result<[u8; 32], AppError> {
    let err = |e: String| app_error("identity", &[("text", &e)]);
    let path = dir.join("identity.seed");
    if !path.exists() {
        std::fs::create_dir_all(dir).map_err(|e| err(e.to_string()))?;
        let mut seed = [0u8; 32];
        getrandom::fill(&mut seed).map_err(|e| err(e.to_string()))?;
        let hex: String = seed.iter().map(|b| format!("{b:02x}")).collect();
        write_secret(&path, format!("{hex}\n").as_bytes()).map_err(|e| err(e.to_string()))?;
    }
    let text = std::fs::read_to_string(&path).map_err(|e| err(e.to_string()))?;
    let t = text.trim();
    if t.len() != 64 {
        return Err(err(format!(
            "{}: 64 hex characters expected",
            path.display()
        )));
    }
    let mut seed = [0u8; 32];
    for (i, b) in seed.iter_mut().enumerate() {
        *b = u8::from_str_radix(&t[2 * i..2 * i + 2], 16).map_err(|e| err(e.to_string()))?;
    }
    Ok(seed)
}

/// New file only readable by the owner (0600 on Unix).
pub(crate) fn write_secret(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    o.open(path)?.write_all(data)
}

/// Peer ID of the own identity in a profile (the same seed gives one per profile).
pub fn own_peer(seed: &[u8; 32], profile: Profile) -> String {
    create_identity(seed, profile)
        .map(|i| peer_id_text(&i.peer_id))
        .unwrap_or_default()
}

/// Open streams by handle: the connection they run on and the task that reads them.
type Streams = Arc<Mutex<HashMap<u32, (u32, AbortHandle)>>>;

type Open = Arc<std::sync::Mutex<HashMap<u32, RpcConn>>>;

/// Open connections and streams by handle; one balancer over all open connections (SPEC 12.5,
/// PLANUNG 64).
pub struct Connections {
    pub seed: [u8; 32],
    next: AtomicU32,
    open: Open,
    streams: Streams,
    balancer: Balancer,
    /// Access with the roots the app signs with, per profile (classic, pq): checks the tokens a
    /// node presents, e.g. for its zones (PLANUNG 4e.6, GZ12). Not the roots of the node itself.
    access: [Arc<alligator::access::Access>; 2],
    group_roots: std::sync::Mutex<Vec<Vec<u8>>>,
}

fn new_group_access(seed: &[u8; 32], profile: Profile) -> Arc<alligator::access::Access> {
    use alligator::access::{create_access, create_token_store};
    use alligator::authorizer::{DEFAULT_AUTHORIZER_LIMITS, new_authorizer};
    let node = create_identity(seed, profile)
        .map(|i| i.peer_id.0)
        .unwrap_or_default();
    let az = new_authorizer(profile, &node, &[], &[], DEFAULT_AUTHORIZER_LIMITS, &[])
        .expect("authorizer without roots");
    let store = create_token_store(None, 0).expect("token store in memory");
    create_access(az, true, store, std::time::Duration::from_secs(10))
}

fn access_for(c: &Connections, profile: Profile) -> Arc<alligator::access::Access> {
    c.access[usize::from(profile == Profile::Pq)].clone()
}

/// Sets the roots whose tokens confirm groups and zones of nodes (PLANUNG 4e.6): the root IDs
/// (text form) the app created or signs with. Unreadable IDs are left out; the number taken.
/// Applies to connections opened afterwards; tokens of a removed root no longer count.
pub fn set_group_roots(c: &Connections, roots: &[String]) -> usize {
    use alligator::authorizer::{add_root, remove_root};
    use alligator::roots::root_id_profile;
    let mut next: Vec<Vec<u8>> = roots
        .iter()
        .filter_map(|r| parse_root_id_text(r.trim()))
        .collect();
    next.sort();
    next.dedup();
    let mut cur = c.group_roots.lock().unwrap();
    for (i, a) in c.access.iter().enumerate() {
        let mut az = a.authorizer.lock().unwrap();
        for r in cur.iter().filter(|r| !next.contains(r)) {
            remove_root(&mut az, r);
        }
        for r in next.iter().filter(|r| !cur.contains(r)) {
            if (root_id_profile(r) == "pq") == (i == 1) {
                add_root(&mut az, r);
            }
        }
        alligator::authorizer::clear_group_cache(&mut az);
    }
    *cur = next;
    cur.len()
}

/// Connections with the own identity `seed`.
pub fn create_connections(seed: [u8; 32]) -> Connections {
    let open: Open = Arc::default();
    let all = open.clone();
    let balancer = create_balancer(BalancerOptions {
        conns: Some(Arc::new(move || {
            all.lock().unwrap().values().cloned().collect()
        })),
        ..Default::default()
    });
    Connections {
        seed,
        next: AtomicU32::new(1),
        open,
        streams: Arc::new(Mutex::new(HashMap::new())),
        balancer,
        access: [
            new_group_access(&seed, Profile::Classic),
            new_group_access(&seed, Profile::Pq),
        ],
        group_roots: std::sync::Mutex::new(Vec::new()),
    }
}

fn call_error(method: &str, e: CallError) -> AppError {
    app_error(
        "callFailed",
        &[
            ("method", method),
            ("code", &e.code.to_string()),
            ("text", e.message.as_deref().unwrap_or("")),
        ],
    )
}

async fn get(c: &Connections, id: u32) -> Result<RpcConn, AppError> {
    c.open
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(|| app_error("unknownConnection", &[("id", &id.to_string())]))
}

/// Connects and returns `{id, peer, kind, to, status}` as JSON text (status keys in their order).
pub async fn connect(c: &Connections, input: &TargetInput) -> Result<String, AppError> {
    let r = resolve(input)?;
    let access = access_for(c, r.target.profile);
    let conn = connect_admin_with(&r.target, &c.seed, r.tokens, Some(access))
        .await
        .map_err(|e| connect_error(e, &r.to))?;
    // a device invited only to the node's own methods may not read `admin.status`: still connected
    let mut forbidden = false;
    let status = match invoke_name(&conn, "admin.status", vec![]).await {
        Ok(v) => v,
        Err(e) if e.code == alligator::rpc::CODE_FORBIDDEN => {
            forbidden = true;
            Value::Map(Default::default())
        }
        // closed right after the handshake: the node did not admit this app (SPEC 8.10, 9.3)
        Err(e) if e.code == alligator::rpc::CODE_CONNECTION_LOST && r.kind == "network" => {
            close_rpc(&conn);
            return Err(app_error("notAdmitted", &[("to", &r.to)]));
        }
        Err(e) => {
            close_rpc(&conn);
            return Err(call_error("admin.status", e));
        }
    };
    let id = c.next.fetch_add(1, Ordering::Relaxed);
    c.open.lock().unwrap().insert(id, conn);
    Ok(format!(
        "{{\"id\":{id},\"peer\":{},\"kind\":\"{}\",\"to\":{},\"status\":{},\"forbidden\":{forbidden}}}",
        serde_json::Value::String(r.target.peer.clone()),
        r.kind,
        serde_json::Value::String(r.to),
        json_text(&status)
    ))
}

/// Closes a connection and its streams (unknown handles are fine).
pub async fn disconnect(c: &Connections, id: u32) {
    c.streams.lock().await.retain(|_, (conn, task)| {
        if *conn == id {
            task.abort();
        }
        *conn != id
    });
    let conn = c.open.lock().unwrap().remove(&id);
    if let Some(conn) = conn {
        close_rpc(&conn);
    }
}

/// Calls `method` with arguments in the form of `alligator node call` (`hex:…` = bytes, else
/// JSON, else text), for `admin.*` also with bytes inside ([`fit_args`]); the result as JSON text.
pub async fn call(
    c: &Connections,
    id: u32,
    method: &str,
    args: &[String],
) -> Result<String, AppError> {
    let conn = get(c, id).await?;
    let v = invoke_name(&conn, method, fit_args(method, parse_args(args)?))
        .await
        .map_err(|e| call_error(method, e))?;
    Ok(json_text(&v))
}

/// The node's methods from `$manifest` and `$describe` as JSON text, with the texts in `lang` where the
/// node has them; "" sends no language.
pub async fn describe(c: &Connections, id: u32, lang: &str) -> Result<String, AppError> {
    let conn = get(c, id).await?;
    describe_methods(&conn, lang)
        .await
        .map_err(|e| call_error("$describe", e))
}

fn parse_args(args: &[String]) -> Result<Vec<Value>, AppError> {
    args.iter()
        .map(|a| parse_arg(a).map_err(|e| app_error("invalidArg", &[("text", &e)])))
        .collect()
}

/// Event of a stream as JSON text: `{"item":…}`, `{"end":…}` or `{"error":{"code","params"}}`.
fn error_event(e: &AppError) -> String {
    format!(
        "{{\"error\":{}}}",
        serde_json::to_string(e).unwrap_or_else(|_| "{}".into())
    )
}

/// A single value is at most a little under 64 KB (SPEC 5); files go as a stream in pieces of this size.
pub const CHUNK_DEFAULT: usize = 32 * 1024;
/// The largest piece: room for the frame around the bytes.
pub const CHUNK_MAX: usize = 60 * 1024;

/// What a stream sends and where its output goes (SPEC 7.1): kind 1 (input), 2 (output, the
/// default) or 3 (both). The input is a file in pieces of `chunk` bytes, or items in the form of
/// `parse_arg`. With `out_file`, byte items of the output are written to that file instead of
/// being sent as events (`{"written": n}` instead).
#[derive(Debug, Default, Deserialize)]
pub struct StreamOptions {
    #[serde(default)]
    pub kind: Option<u8>,
    #[serde(default, rename = "inFile")]
    pub in_file: Option<String>,
    #[serde(default)]
    pub chunk: Option<usize>,
    #[serde(default, rename = "inItems")]
    pub in_items: Option<Vec<String>>,
    #[serde(default, rename = "outFile")]
    pub out_file: Option<String>,
}

fn file_error(path: &str, e: std::io::Error) -> AppError {
    app_error("fileFailed", &[("path", path), ("text", &e.to_string())])
}

/// Sends the input: a file in pieces, or items; then closes the input. Progress as `{"sent": n}`
/// (bytes of a file, else items).
async fn send_input(
    s: &Stream,
    method: &str,
    opts: &StreamOptions,
    file: Option<std::fs::File>,
    sink: &(dyn Fn(String) + Sync),
) -> Result<(), AppError> {
    if let (Some(path), Some(mut f)) = (&opts.in_file, file) {
        let chunk = opts.chunk.unwrap_or(CHUNK_DEFAULT).clamp(1, CHUNK_MAX);
        let mut buf = vec![0u8; chunk];
        let mut sent = 0u64;
        loop {
            let n = f.read(&mut buf).map_err(|e| file_error(path, e))?;
            if n == 0 || stream_ended(s) {
                break;
            }
            stream_send(s, Value::Bytes(buf[..n].to_vec()))
                .await
                .map_err(|e| call_error(method, e))?;
            sent += n as u64;
            sink(format!("{{\"sent\":{sent}}}"));
        }
    } else if let Some(items) = &opts.in_items {
        for (i, item) in items.iter().enumerate() {
            if stream_ended(s) {
                break;
            }
            let v = parse_arg(item).map_err(|e| app_error("invalidArg", &[("text", &e)]))?;
            stream_send(s, v).await.map_err(|e| call_error(method, e))?;
            sink(format!("{{\"sent\":{}}}", i + 1));
        }
    }
    if !stream_ended(s) {
        stream_close_send(s).map_err(|e| call_error(method, e))?;
    }
    Ok(())
}

/// Reads the output: items as events, byte items into `out` if given.
async fn read_output(
    s: &Stream,
    method: &str,
    out: &mut Option<(String, std::fs::File)>,
    sink: &(dyn Fn(String) + Sync),
) -> Result<(), AppError> {
    let mut written = 0u64;
    loop {
        match stream_recv(s).await {
            Ok(Some(Value::Bytes(b))) if out.is_some() => {
                let (path, f) = out.as_mut().expect("checked");
                f.write_all(&b).map_err(|e| file_error(path, e))?;
                written += b.len() as u64;
                sink(format!("{{\"written\":{written}}}"));
            }
            Ok(Some(v)) => sink(format!("{{\"item\":{}}}", json_text(&v))),
            Ok(None) => return Ok(()),
            Err(e) => return Err(call_error(method, e)),
        }
    }
}

/// Runs a stream to its end; the last event (`end` or `error`).
async fn run_stream(
    conn: &RpcConn,
    method: &str,
    args: Vec<Value>,
    opts: &StreamOptions,
    sink: &(dyn Fn(String) + Sync),
) -> String {
    let kind = opts.kind.unwrap_or(2);
    let mut out = match &opts.out_file {
        Some(p) if kind != 1 => match std::fs::File::create(p) {
            Ok(f) => Some((p.clone(), f)),
            Err(e) => return error_event(&file_error(p, e)),
        },
        _ => None,
    };
    // the input file before the call: a missing file is no call at all
    let file = match (&opts.in_file, kind) {
        (Some(p), 1 | 3) => match std::fs::File::open(p) {
            Ok(f) => Some(f),
            Err(e) => return error_event(&file_error(p, e)),
        },
        _ => None,
    };
    let opened = match kind {
        1 => sink_open(conn, method, args).await,
        3 => duplex(conn, method, args).await,
        _ => source(conn, method, args).await,
    };
    let s = match opened {
        Ok(s) => s,
        Err(e) => return error_event(&call_error(method, e)),
    };
    let done = match kind {
        1 => send_input(&s, method, opts, file, sink).await,
        3 => {
            let (a, b) = tokio::join!(
                send_input(&s, method, opts, file, sink),
                read_output(&s, method, &mut out, sink)
            );
            a.and(b)
        }
        _ => read_output(&s, method, &mut out, sink).await,
    };
    if let Some((path, f)) = &mut out
        && let Err(e) = f.flush()
    {
        return error_event(&file_error(path, e));
    }
    // failed on this side (file, item) while the call still runs: dropping the stream cancels it (499)
    if let Err(e) = &done
        && !stream_ended(&s)
    {
        return error_event(e);
    }
    // a failed send may still have a result from the callee (it ended early, SPEC 6.2)
    match (stream_result(&s).await, done) {
        (Ok(v), _) => format!("{{\"end\":{}}}", json_text(&v)),
        (Err(_), Err(e)) => error_event(&e),
        (Err(e), Ok(())) => error_event(&call_error(method, e)),
    }
}

/// Writes bytes given as hex (with or without `hex:`) to a file, e.g. a result of a call.
pub fn save_bytes(path: &str, hex: &str) -> Result<usize, AppError> {
    let bytes = from_hex(hex.trim().trim_start_matches("hex:")).ok_or_else(|| invalid("hex"))?;
    std::fs::write(path, &bytes).map_err(|e| file_error(path, e))?;
    Ok(bytes.len())
}

/// Reads a file as hex (`hex:…`), for a bytes argument; at most `CHUNK_MAX` bytes, since a single
/// value can't be larger (SPEC 5): bigger files go as a stream.
pub fn load_bytes(path: &str) -> Result<String, AppError> {
    let meta = std::fs::metadata(path).map_err(|e| file_error(path, e))?;
    if meta.len() > CHUNK_MAX as u64 {
        return Err(app_error(
            "fileTooBig",
            &[
                ("path", path),
                ("size", &meta.len().to_string()),
                ("max", &CHUNK_MAX.to_string()),
            ],
        ));
    }
    let bytes = std::fs::read(path).map_err(|e| file_error(path, e))?;
    Ok(format!(
        "hex:{}",
        bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()
    ))
}

/// Size and first 16 bytes of a file (JSON `{"size", "head"}`, head as `hex:…`): the app checks
/// the format (`media`, SPEC 0.62) before sending a file as a stream.
pub fn file_head(path: &str) -> Result<String, AppError> {
    let mut f = std::fs::File::open(path).map_err(|e| file_error(path, e))?;
    let size = f.metadata().map_err(|e| file_error(path, e))?.len();
    let mut head = [0u8; 16];
    let mut n = 0;
    while n < head.len() {
        match f.read(&mut head[n..]) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(e) => return Err(file_error(path, e)),
        }
    }
    let hex: String = head[..n].iter().map(|b| format!("{b:02x}")).collect();
    Ok(serde_json::json!({ "size": size, "head": format!("hex:{hex}") }).to_string())
}

pub async fn open_stream(
    c: &Connections,
    id: u32,
    method: &str,
    args: &[String],
    sink: impl Fn(String) + Send + Sync + 'static,
) -> Result<u32, AppError> {
    open_stream_with(c, id, method, args, StreamOptions::default(), sink).await
}

/// `open_stream` with input and output (kinds 1, 2, 3).
pub async fn open_stream_with(
    c: &Connections,
    id: u32,
    method: &str,
    args: &[String],
    opts: StreamOptions,
    sink: impl Fn(String) + Send + Sync + 'static,
) -> Result<u32, AppError> {
    let conn = get(c, id).await?;
    let values = parse_args(args)?;
    let sid = c.next.fetch_add(1, Ordering::Relaxed);
    let streams = c.streams.clone();
    let method = method.to_string();
    // Held until the handle is in the map, so a stream that ends at once still removes itself.
    let mut open = c.streams.lock().await;
    let task = tokio::spawn(async move {
        let last = run_stream(&conn, &method, values, &opts, &sink).await;
        sink(last);
        streams.lock().await.remove(&sid);
    });
    open.insert(sid, (id, task.abort_handle()));
    Ok(sid)
}

/// Ends a stream: the node gets a cancellation (ERROR 499); no more events. Unknown handles
/// are fine (the stream may have ended by itself).
pub async fn close_stream(c: &Connections, sid: u32) {
    if let Some((_, task)) = c.streams.lock().await.remove(&sid) {
        task.abort();
    }
}

/// Number of open streams (for tests).
pub async fn open_streams(c: &Connections) -> usize {
    c.streams.lock().await.len()
}

/// A value given directly or the content of a file (root ID `….id`, token file, key).
fn value_or_file(s: &str) -> String {
    let s = trim_text(s);
    let p = Path::new(s);
    if !s.is_empty() && !is_key_file(p) && !is_remote(p) && p.is_file() {
        std::fs::read_to_string(p)
            .map(|t| trim_text(&t).to_string())
            .unwrap_or_default()
    } else {
        s.to_string()
    }
}

fn from_hex(s: &str) -> Option<Vec<u8>> {
    let s = s.trim();
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

fn invalid(text: &str) -> AppError {
    app_error("invalidArg", &[("text", text)])
}

/// A scope from the UI as JSON text (`null` = unrestricted) as CBOR value (PLANUNG BR10); the
/// node checks it.
fn scope_value(s: &str) -> Result<Value, AppError> {
    let j: serde_json::Value = serde_json::from_str(s).map_err(|_| invalid("scope"))?;
    Ok(alligator::schema::json_value(&j))
}

/// `admin.roots.info` with the IDs in text form; an older node without it: from `roots.ls`.
async fn roots_info(conn: &RpcConn) -> Result<String, AppError> {
    let text_id = |v: &Value| match v {
        Value::Bytes(b) => Some(root_id_text(b)),
        _ => None,
    };
    let out: Vec<serde_json::Value> = match invoke_name(conn, "admin.roots.info", vec![]).await {
        Ok(Value::Array(rs)) => rs
            .iter()
            .filter_map(|r| {
                let Value::Map(m) = r else { return None };
                let get = |k: &str| {
                    m.iter()
                        .find(|(x, _)| *x == Value::Text(k.into()))
                        .map(|(_, v)| v)
                };
                let mut o = serde_json::json!({"id": text_id(get("id")?)?});
                if let Some(s) = get("scope") {
                    o["scope"] = alligator::balance::value_json(s);
                }
                Some(o)
            })
            .collect(),
        Err(e) if e.code == 404 => match invoke_name(conn, "admin.roots.ls", vec![])
            .await
            .map_err(|e| call_error("admin.roots.ls", e))?
        {
            Value::Array(rs) => rs
                .iter()
                .filter_map(|r| text_id(r).map(|id| serde_json::json!({"id": id})))
                .collect(),
            _ => vec![],
        },
        Err(e) => return Err(call_error("admin.roots.info", e)),
        Ok(_) => vec![],
    };
    Ok(serde_json::Value::Array(out).to_string())
}

fn root_arg(args: &[String]) -> Result<Vec<u8>, AppError> {
    let s = args.first().map(|s| value_or_file(s)).unwrap_or_default();
    parse_root_id_text(&s).ok_or_else(|| invalid("root ID"))
}

/// Admin operations that need more than JSON arguments; files and texts are read here, never in
/// the UI (like `alligator node …`, SPEC 11.1):
///
/// - `roots.ls` → root IDs in text form; `roots.add` [root ID or `….id` file, PQ key hex or file
///   (optional), scope as JSON (optional, PLANUNG BR10)]; `roots.remove` [root ID]
/// - `roots.info` → `[{id, scope?}]` with IDs in text form (older nodes: from `roots.ls`);
///   `roots.scope` [root ID, scope as JSON or `null`]
/// - `tokens.put` [token text or file, root ID if the node does not trust it] → token-ref as `hex:…`
/// - `revocations.put` [file `….rev`]
/// - `privacy.export` / `privacy.delete` [peer ID]; the export has the whole audit log of the peer
///   if the node lets it be read (otherwise `log-total` is larger than `log`)
///
/// The result as JSON text.
pub async fn admin_op(
    c: &Connections,
    id: u32,
    op: &str,
    args: &[String],
) -> Result<String, AppError> {
    let conn = get(c, id).await?;
    let method = format!("admin.{op}");
    let values = match op {
        "roots.ls" => vec![],
        "roots.info" => return roots_info(&conn).await,
        "roots.add" => {
            let mut v = vec![Value::Bytes(root_arg(args)?)];
            let key = match args.get(1).filter(|k| !k.trim().is_empty()) {
                Some(k) => Some(Value::Bytes(
                    from_hex(&value_or_file(k)).ok_or_else(|| invalid("PQ key (hex)"))?,
                )),
                None => None,
            };
            match (key, args.get(2).filter(|s| !s.trim().is_empty())) {
                (None, None) => {}
                (Some(k), None) => v.push(k),
                (k, Some(s)) => {
                    v.push(k.unwrap_or(Value::Null));
                    v.push(scope_value(s)?);
                }
            }
            v
        }
        "roots.scope" => vec![
            Value::Bytes(root_arg(args)?),
            scope_value(args.get(1).map_or("null", String::as_str))?,
        ],
        "roots.remove" => vec![Value::Bytes(root_arg(args)?)],
        "tokens.put" => {
            let s = args.first().map(|s| value_or_file(s)).unwrap_or_default();
            let t = parse_token_text(&s).ok_or_else(|| invalid("token"))?;
            let mut v = vec![Value::Text(token_text(&t))];
            // of a master key the node does not trust (SPEC 11.1): then it has to be told which one
            if let Some(root) = args.get(1) {
                v.push(Value::Bytes(
                    parse_root_id_text(root.trim()).ok_or_else(|| invalid("root ID"))?,
                ));
            }
            v
        }
        "revocations.put" => {
            let f = args
                .first()
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let entry = std::fs::read(&f).map_err(|e| {
                app_error("fileUnreadable", &[("path", &f), ("text", &e.to_string())])
            })?;
            vec![Value::Bytes(entry)]
        }
        "privacy.export" | "privacy.delete" => {
            let p = args
                .first()
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let peer = parse_peer_id_text(&p).map_err(|_| app_error("peerInvalid", &[]))?;
            vec![Value::Bytes(peer.0)]
        }
        _ => return Err(app_error("unknownOp", &[("op", op)])),
    };
    let v = match (op, values.as_slice()) {
        ("privacy.export", [Value::Bytes(peer)]) => {
            privacy_export_all(&conn, peer).await.map(|(v, _)| v)
        }
        _ => invoke_name(&conn, &method, values).await,
    };
    let v = v.map_err(|e| call_error(&method, e))?;
    Ok(match (op, &v) {
        ("roots.ls", Value::Array(rs)) => {
            let ids: Vec<serde_json::Value> = rs
                .iter()
                .filter_map(|r| match r {
                    Value::Bytes(b) => Some(serde_json::Value::String(root_id_text(b))),
                    _ => None,
                })
                .collect();
            serde_json::Value::Array(ids).to_string()
        }
        _ => json_text(&v),
    })
}

/// How long the app waits for its nodes when it ends.
const LEAVE_WAIT: std::time::Duration = std::time::Duration::from_secs(1);

/// Closes all connections (when the app ends) and waits until their nodes know. For TCP the system
/// would tell them, but over QUIC they would take the connections for open for up to a minute.
pub async fn close_all(c: &Connections) {
    for (_, (_, task)) in c.streams.lock().await.drain() {
        task.abort();
    }
    close_balancer(&c.balancer).await;
    let all: Vec<RpcConn> = c
        .open
        .lock()
        .unwrap()
        .drain()
        .map(|(_, conn)| conn)
        .collect();
    let mut leaving = tokio::task::JoinSet::new();
    for conn in all {
        leaving.spawn(async move { close_rpc_gracefully(&conn, LEAVE_WAIT).await });
    }
    leaving.join_all().await;
}

// ---------- load balancing over the open connections (SPEC 12.5, PLANUNG 64) ----------

/// The handle of the open connection to `peer` (the first, if there are several).
fn handle_of(c: &Connections, peer: &[u8]) -> Option<u32> {
    let open = c.open.lock().unwrap();
    let mut ids: Vec<u32> = open
        .iter()
        .filter(|(_, conn)| conn.peer.as_ref().is_some_and(|p| p.0 == peer))
        .map(|(id, _)| *id)
        .collect();
    ids.sort();
    ids.first().copied()
}

fn needs_arg(needs: Option<&str>) -> Result<Option<Needs>, AppError> {
    let Some(text) = needs.filter(|t| !t.trim().is_empty()) else {
        return Ok(None);
    };
    let j: serde_json::Value = serde_json::from_str(text).map_err(|e| invalid(&e.to_string()))?;
    parse_needs(&alligator::admin_client::json_to_value(&j))
        .map(Some)
        .map_err(|e| invalid(&e.0))
}

fn opt(v: Option<u64>) -> serde_json::Value {
    v.map_or(serde_json::Value::Null, serde_json::Value::from)
}

fn load_json(l: &Load) -> serde_json::Value {
    serde_json::json!({
        "cpu": opt(l.cpu), "ram": opt(l.ram), "net": opt(l.net), "gpu": opt(l.gpu),
        "vram": opt(l.vram), "open": l.open, "max": l.max,
    })
}

fn hw_json(h: &Hw) -> serde_json::Value {
    serde_json::json!({
        "cores": opt(h.cpu.as_ref().and_then(|c| c.cores)),
        "score": opt(h.cpu.as_ref().and_then(|c| c.score)),
        "ram": opt(h.ram),
        "gpus": h.gpu.as_ref().map_or(0, |g| g.len()),
        "vram": opt(h.gpu.as_ref().map(|g| g.iter().map(|x| x.vram).sum())),
        "up": opt(h.net.as_ref().map(|n| n.up)),
    })
}

fn ranked_json(c: &Connections, r: &Ranked) -> serde_json::Value {
    let k = &r.candidate;
    serde_json::json!({
        "id": handle_of(c, &k.id),
        "peer": peer_id_text(&alligator::identity::PeerId(k.id.clone())),
        "tier": r.tier,
        "cost": r.cost,
        "f": r.f,
        "rtt": k.rtt_ms,
        "ownOpen": k.own_open,
        "load": k.load.as_ref().map(load_json),
        "loadAgeMs": k.load_age_ms,
        "hw": k.hw.as_ref().map(hw_json),
        "measuredMs": k.measured.map(|m| m.ms),
        "state": if k.state.is_empty() { "ok" } else { &k.state },
        // groups and zones proven with a token of a root of the app (4e.6); null = unknown
        "groups": k.groups,
    })
}

fn excluded_json(c: &Connections, e: &Excluded) -> serde_json::Value {
    serde_json::json!({
        "id": handle_of(c, &e.id),
        "peer": peer_id_text(&alligator::identity::PeerId(e.id.clone())),
        "reason": e.reason,
    })
}

/// The candidates for `method` among all open connections, ranked like a distributed call:
/// `{ranked: […], excluded: […]}` as JSON text. `needs` (JSON, optional) overrides the needs
/// from `$describe` key by key, as in a call.
pub async fn candidates(
    c: &Connections,
    method: &str,
    kind: u8,
    needs: Option<&str>,
) -> Result<String, AppError> {
    let needs = needs_arg(needs)?;
    let (ranked, excluded, _) = balancer_candidates(&c.balancer, method, kind, needs.as_ref())
        .await
        .map_err(|e| call_error(method, e))?;
    Ok(serde_json::json!({
        "ranked": ranked.iter().map(|r| ranked_json(c, r)).collect::<Vec<_>>(),
        "excluded": excluded.iter().map(|e| excluded_json(c, e)).collect::<Vec<_>>(),
    })
    .to_string())
}

/// A distributed call (kind 0) over all open connections: `{value, id, peer}` as JSON text,
/// `id` and `peer` of the node that answered. `mode`: `cost` (default), `roundRobin` or `key`.
pub async fn balanced_call(
    c: &Connections,
    method: &str,
    args: &[String],
    needs: Option<&str>,
    mode: Option<String>,
    key: Option<String>,
) -> Result<String, AppError> {
    let chosen = Arc::new(std::sync::Mutex::new(None));
    let set = chosen.clone();
    let o = BalanceOptions {
        needs: needs_arg(needs)?,
        mode,
        key,
        on_choose: Some(Arc::new(move |p: &alligator::identity::PeerId| {
            *set.lock().unwrap() = Some(p.clone())
        })),
        ..Default::default()
    };
    let v = balanced_call_at(&c.balancer, method, parse_args(args)?, &o)
        .await
        .map_err(|e| call_error(method, e))?;
    let peer = chosen
        .lock()
        .unwrap()
        .clone()
        .unwrap_or(alligator::identity::PeerId(Vec::new()));
    Ok(format!(
        "{{\"value\":{},\"id\":{},\"peer\":{}}}",
        json_text(&v),
        opt(handle_of(c, &peer.0).map(u64::from)),
        serde_json::Value::String(peer_id_text(&peer))
    ))
}
