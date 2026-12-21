//! What the Tauri commands do, without Tauri (testable): connections to nodes over the admin
//! client of the library (`admin_client`, the same path as `alligator node …`). Keys and tokens
//! stay in this process; the UI gets JSON text only (PLANUNG 9.3b, 61).

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};

use alligator::admin_client::{
    AdminAddr, AdminTarget, ConnectError, connect_admin, describe_methods, json_text, local_target,
    parse_arg, parse_network_addr, profile_of_name, ticket_target,
};
use alligator::authorizer::TokenBundle;
use alligator::identity::{Profile, create_identity, peer_id_text};
use alligator::roots::parse_token_text;
use alligator::rpc::{CallError, RpcConn, close_rpc, invoke_name};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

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
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum TargetInput {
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

fn address_error(e: ConnectError) -> AppError {
    match e {
        ConnectError::Address(x) => app_error("address", &[("text", &x)]),
        ConnectError::Failed(x) => app_error("connectFailed", &[("to", ""), ("text", &x)]),
    }
}

/// Target and tokens from the input: `node.json` for the local transport, else ticket or peer
/// ID with address; token files are read here (never in the UI).
pub fn resolve(input: &TargetInput) -> Result<Resolved, AppError> {
    match input {
        TargetInput::Local { node } => {
            let target = local_target(Path::new(node))
                .map_err(|e| app_error("nodeConfig", &[("text", &e)]))?
                .ok_or_else(|| app_error("localOff", &[("node", node)]))?;
            let to = match &target.addr {
                AdminAddr::Local(p) => p.clone(),
                _ => node.clone(),
            };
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
                (Some(t), _, _) if !t.is_empty() => (
                    ticket_target(t, app_key).map_err(address_error)?,
                    t.to_string(),
                ),
                (_, Some(p), Some(a)) if !p.trim().is_empty() && !a.trim().is_empty() => (
                    AdminTarget {
                        addr: parse_network_addr(a.trim()).map_err(address_error)?,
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
                let text = std::fs::read_to_string(f).map_err(|e| {
                    app_error("tokenFile", &[("path", f), ("text", &e.to_string())])
                })?;
                bundles.push(parse_token_text(&text).ok_or_else(|| {
                    app_error("tokenFile", &[("path", f), ("text", "invalid token file")])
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
fn write_secret(path: &Path, data: &[u8]) -> std::io::Result<()> {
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

/// Peer ID of the own identity (profile pq, like the command).
pub fn own_peer(seed: &[u8; 32]) -> String {
    create_identity(seed, Profile::Pq)
        .map(|i| peer_id_text(&i.peer_id))
        .unwrap_or_default()
}

/// Open connections by handle.
pub struct Connections {
    pub seed: [u8; 32],
    next: AtomicU32,
    open: Mutex<HashMap<u32, RpcConn>>,
}

/// Connections with the own identity `seed`.
pub fn create_connections(seed: [u8; 32]) -> Connections {
    Connections {
        seed,
        next: AtomicU32::new(1),
        open: Mutex::new(HashMap::new()),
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
        .await
        .get(&id)
        .cloned()
        .ok_or_else(|| app_error("unknownConnection", &[("id", &id.to_string())]))
}

/// Connects and returns `{id, peer, kind, to, status}` as JSON text (status keys in their order).
pub async fn connect(c: &Connections, input: &TargetInput) -> Result<String, AppError> {
    let r = resolve(input)?;
    let conn = connect_admin(&r.target, &c.seed, r.tokens)
        .await
        .map_err(|e| match e {
            ConnectError::Address(x) => app_error("address", &[("text", &x)]),
            ConnectError::Failed(x) => app_error("connectFailed", &[("to", &r.to), ("text", &x)]),
        })?;
    let status = match invoke_name(&conn, "admin.status", vec![]).await {
        Ok(v) => v,
        Err(e) => {
            close_rpc(&conn);
            return Err(call_error("admin.status", e));
        }
    };
    let id = c.next.fetch_add(1, Ordering::Relaxed);
    c.open.lock().await.insert(id, conn);
    Ok(format!(
        "{{\"id\":{id},\"peer\":{},\"kind\":\"{}\",\"to\":{},\"status\":{}}}",
        serde_json::Value::String(r.target.peer.clone()),
        r.kind,
        serde_json::Value::String(r.to),
        json_text(&status)
    ))
}

/// Closes a connection (unknown handles are fine).
pub async fn disconnect(c: &Connections, id: u32) {
    if let Some(conn) = c.open.lock().await.remove(&id) {
        close_rpc(&conn);
    }
}

/// Calls `method` with arguments in the form of `alligator node call` (`hex:…` = bytes, else
/// JSON, else text); the result as JSON text.
pub async fn call(
    c: &Connections,
    id: u32,
    method: &str,
    args: &[String],
) -> Result<String, AppError> {
    let conn = get(c, id).await?;
    let values = args
        .iter()
        .map(|a| parse_arg(a).map_err(|e| app_error("invalidArg", &[("text", &e)])))
        .collect::<Result<Vec<_>, _>>()?;
    let v = invoke_name(&conn, method, values)
        .await
        .map_err(|e| call_error(method, e))?;
    Ok(json_text(&v))
}

/// The node's methods from `$manifest` and `$describe` as JSON text.
pub async fn describe(c: &Connections, id: u32) -> Result<String, AppError> {
    let conn = get(c, id).await?;
    describe_methods(&conn)
        .await
        .map_err(|e| call_error("$describe", e))
}

/// Closes all connections (when the app ends).
pub async fn close_all(c: &Connections) {
    for (_, conn) in c.open.lock().await.drain() {
        close_rpc(&conn);
    }
}
