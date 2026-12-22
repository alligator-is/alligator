//! Commands `alligator node …` against a running node (PLANUNG 3b.5; SPEC 11.1).
//!
//! The target is either **local** (`--node node.json`: named pipe or Unix socket, without
//! token, 11.1) or **over the network** (`--peer <peer-id> --addr host:port --token file`:
//! with the own identity from `admin.seed` and a token issued by the root).
//! `node connect` checks the target and remembers it in `admin.target.json`; the other
//! commands take it from there if no target options are given. Keys never leave the process.

use alligator::admin_client::{
    AdminAddr, AdminTarget, ConnectError, connect_admin_with, json_text, json_text_at, key_text,
    map_get, parse_arg, parse_network_addr, plain_json,
};
use alligator::api::source;
use alligator::authorizer::TokenBundle;
use alligator::cbor::Value;
use alligator::config::load_node_config;
use alligator::identity::{Profile, create_identity, parse_peer_id_text, peer_id_text};
use alligator::local::config_local_path;
use alligator::multiaddr::parse_multiaddr;
use alligator::roots::{parse_root_id_text, parse_token_text, root_id_text, token_text};
use alligator::rpc::{
    CallError, RpcConn, close_rpc_gracefully, describe, invoke_name, remote_manifest, stream_recv,
    stream_result,
};
use serde_json::Value as J;

use crate::args::{Args, duration_ms, flag, many, one};
use crate::i18n::{Fail, R, fail, msg, text};
use crate::p;
use crate::ticket::{profile_name, profile_of};
use crate::time::{iso_ms, parse_date_ms};
use crate::{Io, from_hex, to_hex};

const DEFAULT_IDENTITY: &str = "admin.seed";
const DEFAULT_TARGET: &str = "admin.target.json";

/// Remembered target (admin.target.json). Paths relative to the working directory as given.
#[derive(Clone, Debug)]
pub enum Target {
    Local {
        node: String,
        path: String,
        peer: String,
        app_key: String,
        profile: Profile,
    },
    Network {
        peer: String,
        addr: String,
        tokens: Vec<String>,
        app_key: String,
        profile: Profile,
    },
}

fn target_json(t: &Target) -> String {
    let s = |x: &str| J::String(x.to_string());
    let fields: Vec<(&str, J)> = match t {
        Target::Local {
            node,
            path,
            peer,
            app_key,
            profile,
        } => vec![
            ("kind", s("local")),
            ("node", s(node)),
            ("path", s(path)),
            ("peer", s(peer)),
            ("appKey", s(app_key)),
            ("profile", s(profile_name(*profile))),
        ],
        Target::Network {
            peer,
            addr,
            tokens,
            app_key,
            profile,
        } => vec![
            ("kind", s("network")),
            ("peer", s(peer)),
            ("addr", s(addr)),
            ("tokens", J::Array(tokens.iter().map(|x| s(x)).collect())),
            ("appKey", s(app_key)),
            ("profile", s(profile_name(*profile))),
        ],
    };
    let body: Vec<String> = fields
        .iter()
        .map(|(k, v)| {
            let v = match v {
                J::Array(a) if !a.is_empty() => format!(
                    "[\n{}\n\t]",
                    a.iter()
                        .map(|x| format!("\t\t{x}"))
                        .collect::<Vec<_>>()
                        .join(",\n")
                ),
                _ => v.to_string(),
            };
            format!("\t\"{k}\": {v}")
        })
        .collect();
    format!("{{\n{}\n}}\n", body.join(",\n"))
}

fn target_from_json(s: &str) -> Option<Target> {
    let j: J = serde_json::from_str(s).ok()?;
    let g = |k: &str| j.get(k).and_then(|v| v.as_str()).map(str::to_string);
    let profile = profile_of(&g("profile")?);
    match g("kind")?.as_str() {
        "local" => Some(Target::Local {
            node: g("node")?,
            path: g("path")?,
            peer: g("peer")?,
            app_key: g("appKey")?,
            profile,
        }),
        "network" => Some(Target::Network {
            peer: g("peer")?,
            addr: g("addr")?,
            tokens: j
                .get("tokens")?
                .as_array()?
                .iter()
                .map(|v| v.as_str().map(str::to_string))
                .collect::<Option<_>>()?,
            app_key: g("appKey")?,
            profile,
        }),
        _ => None,
    }
}

/// The admin's own identity (seed in `admin.seed`, 0600); `create` creates it.
fn identity_seed(a: &Args, io: &mut Io, create: bool) -> R<[u8; 32]> {
    let path = io.path(&one(a, "identity")?.unwrap_or(DEFAULT_IDENTITY.into()));
    if !path.exists() {
        if !create {
            return Err(fail("identityMissing", p!("path" => path.display())));
        }
        crate::write_new(
            &path,
            format!("{}\n", to_hex(&io.random(32))).as_bytes(),
            true,
        )?;
        io.err(&msg(
            io.lang,
            "identityCreated",
            &p!("path" => path.display()),
        ));
    }
    let s = std::fs::read_to_string(&path).map_err(text)?;
    from_hex(s.trim())
        .and_then(|b| <[u8; 32]>::try_from(b).ok())
        .ok_or_else(|| fail("noSeed", p!("path" => path.display())))
}

/// Target from the options; `None` if none are given.
fn target_from_args(a: &Args, io: &Io) -> R<Option<Target>> {
    if let Some(node) = one(a, "node")? {
        return local_target(node, a, io).map(Some);
    }
    network_target(a)
}

/// Local target from a node.json (named pipe or Unix socket, without token).
fn local_target(node: String, a: &Args, io: &Io) -> R<Target> {
    {
        let file = io.path(&node);
        let n = load_node_config(&file).map_err(text)?;
        let profile = profile_of(&n.config.profile);
        let peer = create_identity(&n.seed, profile).map_err(text)?.peer_id;
        let dir = file.parent().map(|d| d.to_path_buf()).unwrap_or_default();
        let path = match one(a, "local")? {
            Some(p) => p,
            None => config_local_path(&n.config.local, &peer, &dir)
                .map_err(text)?
                .ok_or_else(|| fail("localOff", p!("node" => node)))?,
        };
        Ok(Target::Local {
            node,
            path,
            peer: peer_id_text(&peer),
            app_key: n.config.app_key.clone(),
            profile,
        })
    }
}

/// Network target from `--peer`, `--addr`, `--token` and `--app-key`; `None` without `--peer`.
fn network_target(a: &Args) -> R<Option<Target>> {
    let Some(peer) = one(a, "peer")? else {
        return Ok(None);
    };
    let addr = one(a, "addr")?;
    let tokens = many(a, "token");
    let Some(addr) = addr.filter(|_| !tokens.is_empty()) else {
        return Err(fail("networkArgs", p!()));
    };
    if addr.starts_with('/') {
        // report early
        for m in addr.split(',') {
            parse_multiaddr(m).map_err(text)?;
        }
    }
    let app_key = one(a, "app-key")?.ok_or_else(|| fail("appKeyMissing", p!()))?;
    let profile = match one(a, "profile")?.as_deref() {
        None | Some("pq") => Profile::Pq,
        Some("classic") => Profile::Classic,
        Some(_) => return Err(fail("profileArg", p!())),
    };
    parse_peer_id_text(&peer).map_err(text)?;
    Ok(Some(Target::Network {
        peer,
        addr,
        tokens,
        app_key,
        profile,
    }))
}

fn target(a: &Args, io: &Io) -> R<Target> {
    if let Some(t) = target_from_args(a, io)? {
        return Ok(t);
    }
    let path = io.path(&one(a, "target")?.unwrap_or(DEFAULT_TARGET.into()));
    let s = std::fs::read_to_string(&path).map_err(|_| fail("noTarget", p!()))?;
    target_from_json(&s).ok_or_else(|| fail("noTarget", p!()))
}

fn host_port(s: &str) -> R<(String, u16)> {
    alligator::admin_client::host_port(s).ok_or_else(|| fail("addressUnreadable", p!("s" => s)))
}

/// Connection to the target with the own identity (`admin.seed`), so that the audit log
/// recognizes the admin (SPEC 11). Locally it also works without: then with a throwaway
/// identity.
async fn open(t: &Target, a: &Args, io: &mut Io) -> R<RpcConn> {
    open_with(t, a, io, None).await
}

/// Like `open`, with `access` (roots of the caller) for the connection (PLANUNG GZ12).
async fn open_with(
    t: &Target,
    a: &Args,
    io: &mut Io,
    access: Option<std::sync::Arc<alligator::access::Access>>,
) -> R<RpcConn> {
    let (seed, tokens): ([u8; 32], Vec<TokenBundle>) = match t {
        Target::Local { .. } => {
            let own = io.path(&one(a, "identity")?.unwrap_or(DEFAULT_IDENTITY.into()));
            let seed = if own.exists() {
                identity_seed(a, io, false)?
            } else {
                io.random(32).try_into().expect("32 bytes")
            };
            (seed, vec![])
        }
        Target::Network { tokens, .. } => {
            let seed = identity_seed(a, io, false)?;
            let mut out = Vec::new();
            for f in tokens {
                let s = std::fs::read_to_string(io.path(f)).map_err(text)?;
                out.push(parse_token_text(&s).ok_or_else(|| text("invalid token file"))?);
            }
            (seed, out)
        }
    };
    let (target, to) = match t {
        Target::Local {
            path,
            peer,
            app_key,
            profile,
            ..
        } => (
            AdminTarget {
                addr: AdminAddr::Local(path.clone()),
                peer: peer.clone(),
                app_key: app_key.clone(),
                profile: *profile,
            },
            path.clone(),
        ),
        Target::Network {
            peer,
            addr,
            app_key,
            profile,
            ..
        } => {
            let a = if addr.starts_with('/') {
                parse_network_addr(addr).map_err(|e| match e {
                    ConnectError::Address(x) | ConnectError::Failed(x) => text(x),
                })?
            } else {
                let (h, p) = host_port(addr)?;
                AdminAddr::HostPort(h, p)
            };
            (
                AdminTarget {
                    addr: a,
                    peer: peer.clone(),
                    app_key: app_key.clone(),
                    profile: *profile,
                },
                addr.clone(),
            )
        }
    };
    connect_admin_with(&target, &seed, tokens, access)
        .await
        .map_err(|e| match e {
            ConnectError::Address(x) => text(x),
            ConnectError::Failed(x) => fail("connectFailed", p!("to" => to, "text" => x)),
        })
}

/// Value as plain JSON: bytes as `hex:…`, peer IDs in text form.
pub fn plain(v: &Value, key: Option<&str>) -> J {
    plain_json(v, key)
}

/// Value as one line of JSON; object keys in their order.
pub fn show(v: &Value) -> String {
    json_text(v)
}

fn json_line(v: &Value, key: Option<&str>) -> String {
    json_text_at(v, key)
}

/// Command line argument: `hex:…` = bytes, else JSON, else text.
pub fn parse_value(s: &str) -> R<Value> {
    parse_arg(s).map_err(text)
}

fn call_failed(m: &str, e: CallError) -> Fail {
    let tail = e.message.map(|x| format!(" {x}")).unwrap_or_default();
    text(format!("{m}: {}{tail}", e.code))
}

/// Calls a method and translates errors into a message with code.
async fn invoke(c: &RpcConn, m: &str, args: Vec<Value>) -> R<Value> {
    invoke_name(c, m, args).await.map_err(|e| call_failed(m, e))
}

fn block_on<T>(f: impl std::future::Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime")
        .block_on(f)
}

/// How long closing waits for frames still queued to go out (SPEC 6.6).
const CLOSE_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// Opens the target, runs `f` and closes the connection gracefully.
fn with_node<F>(a: &Args, io: &mut Io, f: F) -> R<()>
where
    F: AsyncFnOnce(&RpcConn, &Target, &mut Io) -> R<()>,
{
    block_on(async {
        let t = target(a, io)?;
        let c = open(&t, a, io).await?;
        let r = f(&c, &t, io).await;
        close_rpc_gracefully(&c, CLOSE_WAIT).await;
        r
    })
}

fn get<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    map_get(v, key)
}

/// Map as lines `key  value`, keys sorted; nested values as JSON in their own order.
fn print_map(io: &mut Io, v: &Value) {
    let Value::Map(m) = v else {
        io.out(&show(v));
        return;
    };
    let mut rows: Vec<(String, String)> = m
        .iter()
        .map(|(k, x)| {
            let k = key_text(k);
            let x = match plain(x, Some(&k)) {
                J::String(s) => s,
                _ => json_line(x, Some(&k)),
            };
            (k, x)
        })
        .collect();
    rows.sort();
    let w = rows
        .iter()
        .map(|(k, _)| k.chars().count())
        .max()
        .unwrap_or(0);
    for (k, x) in rows {
        io.out(&format!("{k:<w$}  {x}"));
    }
}

fn whoami(a: &Args, io: &mut Io) -> R<()> {
    let seed = identity_seed(a, io, true)?;
    let profile = profile_of(&one(a, "profile")?.unwrap_or("pq".into()));
    let id = create_identity(&seed, profile).map_err(text)?;
    io.out(&peer_id_text(&id.peer_id));
    Ok(())
}

fn connect(a: &Args, io: &mut Io) -> R<()> {
    let Some(t) = target_from_args(a, io)? else {
        return Err(fail("targetMissing", p!()));
    };
    block_on(async {
        let c = open(&t, a, io).await?;
        let r = async {
            let status = invoke(&c, "admin.status", vec![]).await?;
            let path = io.path(&one(a, "target")?.unwrap_or(DEFAULT_TARGET.into()));
            std::fs::write(&path, target_json(&t)).map_err(text)?;
            let kind = msg(
                io.lang,
                if matches!(t, Target::Local { .. }) {
                    "kindLocal"
                } else {
                    "kindNetwork"
                },
                &p!(),
            );
            io.err(&msg(
                io.lang,
                "connected",
                &p!("kind" => kind, "path" => path.display()),
            ));
            print_map(io, &status);
            Ok(())
        }
        .await;
        close_rpc_gracefully(&c, CLOSE_WAIT).await;
        r
    })
}

fn status(a: &Args, io: &mut Io) -> R<()> {
    with_node(a, io, async |c, _, io| {
        let v = invoke(c, "admin.status", vec![]).await?;
        print_map(io, &v);
        Ok(())
    })
}

/// Items of a stream as lines; `--live` follows until the process is terminated.
fn stream(
    a: &Args,
    io: &mut Io,
    m: &'static str,
    args: Vec<Value>,
    line: impl Fn(&Value, &Io) -> String,
) -> R<()> {
    with_node(a, io, async |c, _, io| {
        let s = source(c, m, args).await.map_err(|e| call_failed(m, e))?;
        while let Some(v) = stream_recv(&s).await.map_err(|e| call_failed(m, e))? {
            let l = line(&v, io);
            io.out(&l);
        }
        let n = stream_result(&s).await.map_err(|e| call_failed(m, e))?;
        let n = match plain(&n, None) {
            J::String(s) => s,
            j => j.to_string(),
        };
        io.err(&msg(io.lang, "entries", &p!("n" => n)));
        Ok(())
    })
}

fn field(o: &J, k: &str) -> String {
    match o.get(k) {
        Some(J::String(s)) => s.clone(),
        Some(x) => x.to_string(),
        None => "undefined".into(),
    }
}

fn peers(a: &Args, io: &mut Io) -> R<()> {
    stream(
        a,
        io,
        "admin.peers",
        vec![Value::Bool(flag(a, "live"))],
        |v, io| {
            let o = plain(v, None);
            let end = match o.get("end") {
                None => String::new(),
                Some(_) => msg(io.lang, "peerEnd", &p!("end" => field(&o, "end"))),
            };
            msg(
                io.lang,
                "peerLine",
                &p!(
                    "peer" => field(&o, "peer-id"),
                    "direction" => field(&o, "direction"),
                    "address" => field(&o, "address"),
                    "since" => field(&o, "since"),
                    "open" => field(&o, "open-calls"),
                    "end" => end
                ),
            )
        },
    )
}

/// `--since`: time in ms, date or duration back (`1h`, `2d`).
fn since(a: &Args, io: &Io) -> R<i64> {
    let Some(s) = one(a, "since")? else {
        return Ok(0);
    };
    if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) {
        return s.parse().map_err(text);
    }
    if let Some(d) = duration_ms(&s) {
        return Ok(io.now_ms() - d);
    }
    parse_date_ms(&s).ok_or_else(|| fail("sinceUnreadable", p!("s" => s)))
}

fn log(a: &Args, io: &mut Io) -> R<()> {
    let args = vec![
        Value::Int(since(a, io)?.into()),
        Value::Bool(flag(a, "live")),
    ];
    stream(a, io, "admin.log", args, |v, _| {
        let Value::Array(x) = v else { return show(v) };
        let t = match x.first() {
            Some(Value::Int(t)) => *t as i64,
            _ => 0,
        };
        let s = |i: usize| match x.get(i) {
            Some(Value::Text(s)) => s.clone(),
            _ => String::new(),
        };
        let peer = match x.get(2) {
            Some(Value::Bytes(b)) => format!("peer={}", to_hex(b)),
            _ => String::new(),
        };
        let ip = match x.get(3) {
            Some(Value::Text(s)) => format!("ip={s}"),
            _ => String::new(),
        };
        [iso_ms(t), s(1), peer, ip, s(4)]
            .into_iter()
            .filter(|p| !p.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
    })
}

/// Value directly or content of a file.
pub(crate) fn read_arg(s: &str, io: &Io) -> String {
    let p = io.path(s);
    if p.is_file() {
        std::fs::read_to_string(p)
            .unwrap_or_default()
            .trim()
            .to_string()
    } else {
        s.trim().to_string()
    }
}

/// Root ID as text or from a file `….id`.
fn root_id_arg(s: Option<&String>, io: &Io) -> R<Vec<u8>> {
    let s = s.ok_or_else(|| fail("rootIdMissingShort", p!()))?;
    parse_root_id_text(&read_arg(s, io)).ok_or_else(|| text("invalid root ID"))
}

/// Scope from `--prefix` and `--group` (PLANUNG BR11); `None` without either.
fn scope_args(a: &Args) -> Option<Value> {
    let (prefixes, groups) = (many(a, "prefix"), many(a, "group"));
    (!prefixes.is_empty() || !groups.is_empty()).then(|| {
        Value::Map(vec![
            (Value::Text("prefixes".into()), texts(&prefixes)),
            (Value::Text("groups".into()), texts(&groups)),
        ])
    })
}

/// A line of `node roots ls`: the ID, with a scope its prefixes and groups (`-` = none).
fn root_line(info: &Value) -> Option<String> {
    let Value::Map(m) = info else { return None };
    let get = |k: &str| {
        m.iter()
            .find(|(x, _)| *x == Value::Text(k.into()))
            .map(|(_, v)| v)
    };
    let Some(Value::Bytes(id)) = get("id") else {
        return None;
    };
    let list = |v: Option<&Value>| match v {
        Some(Value::Array(a)) if !a.is_empty() => a
            .iter()
            .map(|x| match x {
                Value::Text(s) if s.is_empty() => "\"\"".to_string(),
                Value::Text(s) => s.clone(),
                _ => String::new(),
            })
            .collect::<Vec<_>>()
            .join(","),
        _ => "-".into(),
    };
    Some(match get("scope") {
        Some(Value::Map(s)) => {
            let sv = |k: &str| {
                s.iter()
                    .find(|(x, _)| *x == Value::Text(k.into()))
                    .map(|(_, v)| v)
            };
            format!(
                "{}  prefixes={} groups={}",
                root_id_text(id),
                list(sv("prefixes")),
                list(sv("groups"))
            )
        }
        _ => root_id_text(id),
    })
}

fn roots(a: &Args, io: &mut Io) -> R<()> {
    let cmd = a.positional.first().cloned().unwrap_or_default();
    let arg = a.positional.get(1).cloned();
    with_node(a, io, async |c, _, io| {
        match cmd.as_str() {
            "ls" => match invoke_name(c, "admin.roots.info", vec![]).await {
                Ok(Value::Array(rs)) => {
                    for r in &rs {
                        if let Some(line) = root_line(r) {
                            io.out(&line);
                        }
                    }
                }
                // older nodes know only admin.roots.ls (PLANUNG BR12)
                _ => {
                    if let Value::Array(rs) = invoke(c, "admin.roots.ls", vec![]).await? {
                        for r in rs {
                            if let Value::Bytes(b) = r {
                                io.out(&root_id_text(&b));
                            }
                        }
                    }
                }
            },
            "add" => {
                let mut args = vec![Value::Bytes(root_id_arg(arg.as_ref(), io)?)];
                let pq = match one(a, "pq-key")? {
                    Some(pq) => Some(Value::Bytes(
                        from_hex(&read_arg(&pq, io)).ok_or_else(|| text("invalid hex"))?,
                    )),
                    None => None,
                };
                match (pq, scope_args(a)) {
                    (None, None) => {}
                    (Some(k), None) => args.push(k),
                    (k, Some(s)) => {
                        args.push(k.unwrap_or(Value::Null));
                        args.push(s);
                    }
                }
                // --group g…: root with a scope (EL3), its tokens grant only these groups
                let groups = many(a, "group");
                if !groups.is_empty() {
                    if args.len() == 1 {
                        args.push(Value::Null);
                    }
                    args.push(Value::Array(groups.into_iter().map(Value::Text).collect()));
                }
                invoke(c, "admin.roots.add", args).await?;
                io.err(&msg(io.lang, "rootAdded", &p!()));
            }
            "scope" => {
                let id = root_id_arg(arg.as_ref(), io)?;
                let scope = match (flag(a, "all"), scope_args(a)) {
                    (true, None) => Value::Null,
                    (false, Some(s)) => s,
                    _ => return Err(fail("usageRoots", p!())),
                };
                invoke(c, "admin.roots.scope", vec![Value::Bytes(id), scope]).await?;
                io.err(&msg(io.lang, "rootScopeSet", &p!()));
            }
            "remove" => {
                let id = root_id_arg(arg.as_ref(), io)?;
                invoke(c, "admin.roots.remove", vec![Value::Bytes(id)]).await?;
                io.err(&msg(io.lang, "rootRemoved", &p!()));
            }
            _ => return Err(fail("usageRoots", p!())),
        }
        Ok(())
    })
}

fn texts(v: &[String]) -> Value {
    Value::Array(v.iter().map(|s| Value::Text(s.clone())).collect())
}

fn groups(a: &Args, io: &mut Io) -> R<()> {
    let cmd = a.positional.first().cloned().unwrap_or_default();
    let name = a.positional.get(1).cloned();
    with_node(a, io, async |c, _, io| {
        match cmd.as_str() {
            "ls" => {
                if let Value::Array(gs) = invoke(c, "admin.groups.ls", vec![]).await? {
                    for g in gs {
                        let Value::Array(g) = g else { continue };
                        let list = |i: usize| -> Vec<String> {
                            match g.get(i) {
                                Some(Value::Array(x)) => x
                                    .iter()
                                    .filter_map(|v| match v {
                                        Value::Text(s) => Some(s.clone()),
                                        _ => None,
                                    })
                                    .collect(),
                                _ => vec![],
                            }
                        };
                        let name = match g.first() {
                            Some(Value::Text(s)) => s.clone(),
                            _ => String::new(),
                        };
                        let mut all = list(1);
                        all.extend(list(2).into_iter().map(|p| format!("{p}*")));
                        io.out(&format!("{name}: {}", all.join(" ")));
                    }
                }
            }
            "set" => {
                let name = name.ok_or_else(|| fail("groupNameMissing", p!()))?;
                let args = vec![
                    Value::Text(name.clone()),
                    texts(&many(a, "right")),
                    texts(&many(a, "prefix")),
                ];
                invoke(c, "admin.groups.set", args).await?;
                io.err(&msg(io.lang, "groupSet", &p!("name" => name)));
            }
            "remove" => {
                let name = name.ok_or_else(|| fail("groupNameMissing", p!()))?;
                invoke(c, "admin.groups.remove", vec![Value::Text(name.clone())]).await?;
                io.err(&msg(io.lang, "groupRemoved", &p!("name" => name)));
            }
            _ => return Err(fail("usageGroups", p!())),
        }
        Ok(())
    })
}

fn tokens(a: &Args, io: &mut Io) -> R<()> {
    let cmd = a.positional.first().cloned().unwrap_or_default();
    let arg = a.positional.get(1).cloned();
    with_node(a, io, async |c, _, io| {
        match cmd.as_str() {
            "ls" => {
                if let Value::Array(rs) = invoke(c, "admin.tokens.ls", vec![]).await? {
                    for r in rs {
                        if let Value::Bytes(b) = r {
                            io.out(&to_hex(&b));
                        }
                    }
                }
            }
            "put" => {
                let f = arg.ok_or_else(|| fail("tokenFileMissing", p!()))?;
                let s = std::fs::read_to_string(io.path(&f)).map_err(text)?;
                let t = parse_token_text(&s).ok_or_else(|| text("invalid token file"))?;
                let r = invoke(c, "admin.tokens.put", vec![Value::Text(token_text(&t))]).await?;
                if let Value::Bytes(b) = r {
                    io.out(&to_hex(&b));
                }
            }
            "remove" => {
                let r = arg.ok_or_else(|| fail("tokenRefMissing", p!()))?;
                let r = from_hex(&r).ok_or_else(|| text("invalid hex"))?;
                invoke(c, "admin.tokens.remove", vec![Value::Bytes(r)]).await?;
                io.err(&msg(io.lang, "tokenRemoved", &p!()));
            }
            _ => return Err(fail("usageTokens", p!())),
        }
        Ok(())
    })
}

fn revocations(a: &Args, io: &mut Io) -> R<()> {
    let (Some("put"), Some(file)) = (
        a.positional.first().map(|s| s.as_str()),
        a.positional.get(1),
    ) else {
        return Err(fail("usageRevocations", p!()));
    };
    let entry = std::fs::read(io.path(file)).map_err(text)?;
    with_node(a, io, async |c, _, io| {
        invoke(c, "admin.revocations.put", vec![Value::Bytes(entry)]).await?;
        io.err(&msg(io.lang, "revocationAdded", &p!()));
        Ok(())
    })
}

/// `key=value` and `limits.key=value` into a map; values as JSON, else text.
pub fn config_args(pairs: &[String]) -> R<Value> {
    fn put(m: &mut Vec<(Value, Value)>, keys: &[&str], v: Value) {
        let k = Value::Text(keys[0].to_string());
        if keys.len() == 1 {
            m.retain(|(x, _)| *x != k);
            m.push((k, v));
            return;
        }
        let i = match m
            .iter()
            .position(|(x, y)| *x == k && matches!(y, Value::Map(_)))
        {
            Some(i) => i,
            None => {
                m.retain(|(x, _)| *x != k);
                m.push((k, Value::Map(vec![])));
                m.len() - 1
            }
        };
        if let Value::Map(inner) = &mut m[i].1 {
            put(inner, &keys[1..], v);
        }
    }
    let mut out = Vec::new();
    for p in pairs {
        let i = p.find('=').filter(|i| *i >= 1);
        let Some(i) = i else {
            return Err(fail("keyValueExpected", p!("p" => p)));
        };
        let keys: Vec<&str> = p[..i].split('.').collect();
        put(&mut out, &keys, parse_value(&p[i + 1..])?);
    }
    Ok(Value::Map(out))
}

fn config(a: &Args, io: &mut Io) -> R<()> {
    let cmd = a.positional.first().cloned().unwrap_or_default();
    let pairs: Vec<String> = a.positional.iter().skip(1).cloned().collect();
    with_node(a, io, async |c, _, io| {
        match cmd.as_str() {
            "get" => {
                let v = invoke(c, "admin.config.get", vec![]).await?;
                print_map(io, &v);
            }
            "set" if !pairs.is_empty() => {
                invoke(c, "admin.config.set", vec![config_args(&pairs)?]).await?;
                io.err(&msg(io.lang, "configSaved", &p!()));
            }
            _ => return Err(fail("usageConfig", p!())),
        }
        Ok(())
    })
}

/// Export or deletion for a peer ID on this node (SPEC 14.4).
fn privacy(a: &Args, io: &mut Io) -> R<()> {
    let cmd = a.positional.first().cloned().unwrap_or_default();
    let (true, Some(peer)) = (cmd == "export" || cmd == "delete", a.positional.get(1)) else {
        return Err(fail("usagePrivacy", p!()));
    };
    let id = parse_peer_id_text(peer).map_err(text)?;
    with_node(a, io, async |c, _, io| {
        let m = format!("admin.privacy.{cmd}");
        let v = invoke(c, &m, vec![Value::Bytes(id.0)]).await?;
        io.out(&show(&v));
        Ok(())
    })
}

const KIND_NAMES: [&str; 5] = ["call", "sink", "source", "duplex", "notify"];
const SCHEMA_KEYS: [&str; 4] = ["args", "input", "item", "result"];

/// Functions and streams of the node: name, kind and description from `$manifest` and
/// `$describe` (SPEC 7).
fn methods(a: &Args, io: &mut Io) -> R<()> {
    let schema = flag(a, "schema");
    with_node(a, io, async |c, _, io| {
        let mut list = remote_manifest(c)
            .await
            .map_err(|e| call_failed("$manifest", e))?;
        let described = describe(c).await.map_err(|e| call_failed("$describe", e))?;
        list.sort_by(|x, y| x.name.cmp(&y.name));
        let w = list
            .iter()
            .map(|m| m.name.chars().count())
            .max()
            .unwrap_or(0);
        for m in &list {
            let d = get(&described, &m.name);
            let desc = match d.and_then(|d| get(d, "desc")) {
                Some(Value::Text(t)) => t.as_str(),
                _ => "",
            };
            let kind = KIND_NAMES
                .get(m.kind as usize)
                .map_or(m.kind.to_string(), |k| k.to_string());
            io.out(format!("{:<w$}  {kind:<6}  {desc}", m.name).trim_end());
            // --schema: the schemas from $describe (SPEC 7.2), one line each
            if schema {
                for k in SCHEMA_KEYS {
                    if let Some(s) = d.and_then(|d| get(d, k)) {
                        io.out(&format!("    {k:<6}  {}", json_line(s, None)));
                    }
                }
            }
        }
        io.err(&msg(io.lang, "methodCount", &p!("n" => list.len())));
        Ok(())
    })
}

fn call_cmd(a: &Args, io: &mut Io) -> R<()> {
    let Some(m) = a.positional.first().cloned() else {
        return Err(fail("methodMissing", p!()));
    };
    let args = a.positional[1..]
        .iter()
        .map(|s| parse_value(s))
        .collect::<R<Vec<_>>>()?;
    if flag(a, "balance") || flag(a, "candidates") {
        return balance_cmd(a, io, &m, args);
    }
    let input = stream_input(a)?;
    let out = one(a, "out")?;
    with_node(a, io, async |c, _, io| {
        let kind = kind_of(std::slice::from_ref(c), &m).await;
        run_method(io, Via::Conn(c), &m, kind, args, input, out).await
    })
}

// ---------- streams in `node call` (kinds 1–4, SPEC 7.1) ----------

/// Input of a sink or duplex: a file in pieces of bytes, or lines of standard input
/// (each line one item: JSON, `hex:…` for bytes, otherwise text).
#[derive(Clone)]
enum Input {
    File(std::path::PathBuf, String),
    Stdin,
}

/// How a method is reached: over one connection or distributed (SPEC 13.5).
enum Via<'a> {
    Conn(&'a RpcConn),
    Balance(
        &'a alligator::distribute::Balancer,
        &'a alligator::distribute::BalanceOptions,
    ),
}

/// Pieces of a file as items (like the app, PLANUNG 5.7).
const CHUNK: usize = 32 * 1024;

fn stream_input(a: &Args) -> R<Option<String>> {
    one(a, "in")
}

/// The kind of `m` from the first manifest that has it; a call if none has it (the call then
/// reports 404 or 503).
async fn kind_of(conns: &[RpcConn], m: &str) -> u8 {
    use alligator::manifest::{KIND_CALL, find_method};
    for c in conns {
        if let Ok(ms) = remote_manifest(c).await
            && let Some(x) = find_method(&ms, m)
        {
            return x.kind;
        }
    }
    KIND_CALL
}

fn file_failed(name: &str, e: std::io::Error) -> Fail {
    fail("fileFailed", p!("file" => name, "text" => e.to_string()))
}

/// Calls `m` by its kind: a call prints the result; notify prints nothing; a source prints
/// its items one per line (bytes into `--out`); a sink sends `--in` or standard input and
/// prints the result; a duplex does both at once. After a stream its result, unless null.
async fn run_method(
    io: &mut Io,
    via: Via<'_>,
    m: &str,
    kind: u8,
    args: Vec<Value>,
    input: Option<String>,
    out: Option<String>,
) -> R<()> {
    use alligator::manifest::{KIND_CALL, KIND_DUPLEX, KIND_INPUT, KIND_NOTIFY, KIND_OUTPUT};
    let reads = kind == KIND_INPUT || kind == KIND_DUPLEX;
    let writes = kind == KIND_OUTPUT || kind == KIND_DUPLEX;
    if input.is_some() && !reads {
        return Err(fail("inOnlyInput", p!()));
    }
    if out.is_some() && !writes {
        return Err(fail("outOnlyOutput", p!()));
    }
    let input = match &input {
        Some(f) if f != "-" => Some(Input::File(io.path(f), f.clone())),
        _ if reads => Some(Input::Stdin),
        _ => None,
    };
    // the files before the call: a missing input file is no call at all
    let file = match &input {
        Some(Input::File(p, name)) => {
            Some(std::fs::File::open(p).map_err(|e| file_failed(name, e))?)
        }
        _ => None,
    };
    let mut out = match &out {
        Some(name) => Some((
            name.clone(),
            std::fs::File::create(io.path(name)).map_err(|e| file_failed(name, e))?,
        )),
        None => None,
    };
    match kind {
        KIND_CALL => {
            let v = match via {
                Via::Conn(c) => invoke(c, m, args).await?,
                Via::Balance(b, o) => alligator::distribute::balanced_call(b, m, args, o)
                    .await
                    .map_err(|e| call_failed(m, e))?,
            };
            io.out(&show(&v));
            return Ok(());
        }
        KIND_NOTIFY => {
            // no answer: closing gracefully at the end sends it out (SPEC 6.6)
            return match via {
                Via::Conn(c) => alligator::api::notify(c, m, args).await,
                Via::Balance(b, o) => alligator::distribute::balanced_notify(b, m, args, o).await,
            }
            .map_err(|e| call_failed(m, e));
        }
        _ => {}
    }
    // a sink over the balancer takes its input as items up front (it may start again elsewhere)
    if let (KIND_INPUT, Via::Balance(b, o)) = (kind, &via) {
        let items = input_items(input.expect("sink input"), file).await?;
        let v = alligator::distribute::balanced_sink(b, m, args, items, o)
            .await
            .map_err(|e| call_failed(m, e))?;
        io.out(&show(&v));
        return Ok(());
    }
    let opened = match (kind, &via) {
        (KIND_INPUT, Via::Conn(c)) => alligator::api::sink_open(c, m, args).await,
        (KIND_OUTPUT, Via::Conn(c)) => source(c, m, args).await,
        (KIND_DUPLEX, Via::Conn(c)) => alligator::api::duplex(c, m, args).await,
        (KIND_OUTPUT, Via::Balance(b, o)) => {
            alligator::distribute::balanced_source(b, m, args, o).await
        }
        (_, Via::Balance(b, o)) => alligator::distribute::balanced_duplex(b, m, args, o).await,
        _ => unreachable!("kinds 0 and 4 above"),
    }
    .map_err(|e| call_failed(m, e))?;
    let (sent, read) = match kind {
        KIND_INPUT => (
            send_input(&opened, m, input.expect("input"), file).await,
            Ok(()),
        ),
        KIND_OUTPUT => (Ok(()), read_items(&opened, m, io, &mut out).await),
        _ => tokio::join!(
            send_input(&opened, m, input.expect("input"), file),
            read_items(&opened, m, io, &mut out)
        ),
    };
    // reading failed on this side (file, not bytes): reported; dropping the stream cancels
    // the call if it still runs (499)
    read?;
    // sending failed while the call still runs: the same; if it has ended, it may still have
    // a result (the callee ended early, SPEC 6.2)
    if sent.is_err() && !alligator::rpc::stream_ended(&opened) {
        return sent.map(|_| ());
    }
    let v = match (sent, stream_result(&opened).await) {
        (_, Ok(v)) => v,
        (Err(e), Err(_)) => return Err(e),
        (Ok(()), Err(e)) => return Err(call_failed(m, e)),
    };
    if let Some((name, f)) = &mut out {
        use std::io::Write;
        f.flush().map_err(|e| file_failed(name, e))?;
        let n = f.metadata().map(|x| x.len()).unwrap_or(0);
        io.err(&msg(
            io.lang,
            "streamWritten",
            &p!("n" => n, "file" => name.clone()),
        ));
    }
    if kind == KIND_INPUT || v != Value::Null {
        io.out(&show(&v));
    }
    Ok(())
}

/// Sends the input as items, then closes the input; stops when the call has ended.
async fn send_input(
    s: &alligator::rpc::Stream,
    m: &str,
    input: Input,
    file: Option<std::fs::File>,
) -> R<()> {
    use alligator::rpc::{stream_close_send, stream_ended, stream_send};
    match (input, file) {
        (Input::File(_, name), Some(mut f)) => {
            use std::io::Read;
            let mut buf = vec![0u8; CHUNK];
            loop {
                let n = f.read(&mut buf).map_err(|e| file_failed(&name, e))?;
                if n == 0 || stream_ended(s) {
                    break;
                }
                stream_send(s, Value::Bytes(buf[..n].to_vec()))
                    .await
                    .map_err(|e| call_failed(m, e))?;
            }
        }
        _ => {
            // standard input is read by its own thread, so the connection keeps running; not a
            // blocking task of the runtime, which would wait for it at the end (the node may end
            // the duplex while the terminal still waits for a line)
            let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(16);
            std::thread::spawn(move || {
                for line in std::io::stdin().lines() {
                    let Ok(line) = line else { break };
                    if tx.blocking_send(line).is_err() {
                        break;
                    }
                }
            });
            while let Some(line) = rx.recv().await {
                let line = line.trim_end_matches('\r');
                if line.is_empty() {
                    continue;
                }
                if stream_ended(s) {
                    break;
                }
                stream_send(s, parse_value(line)?)
                    .await
                    .map_err(|e| call_failed(m, e))?;
            }
        }
    }
    if !stream_ended(s) {
        stream_close_send(s).map_err(|e| call_failed(m, e))?;
    }
    Ok(())
}

/// The input as a list of items, for a distributed sink (file pieces or input lines).
async fn input_items(input: Input, file: Option<std::fs::File>) -> R<Vec<Value>> {
    match (input, file) {
        (Input::File(_, name), Some(mut f)) => {
            use std::io::Read;
            let mut items = Vec::new();
            let mut buf = vec![0u8; CHUNK];
            loop {
                let n = f.read(&mut buf).map_err(|e| file_failed(&name, e))?;
                if n == 0 {
                    return Ok(items);
                }
                items.push(Value::Bytes(buf[..n].to_vec()));
            }
        }
        _ => {
            let lines = tokio::task::spawn_blocking(|| {
                std::io::stdin()
                    .lines()
                    .map_while(Result::ok)
                    .collect::<Vec<_>>()
            })
            .await
            .unwrap_or_default();
            lines
                .iter()
                .map(|l| l.trim_end_matches('\r'))
                .filter(|l| !l.is_empty())
                .map(parse_value)
                .collect()
        }
    }
}

/// Items of the output as lines, or bytes into the `--out` file.
async fn read_items(
    s: &alligator::rpc::Stream,
    m: &str,
    io: &mut Io,
    out: &mut Option<(String, std::fs::File)>,
) -> R<()> {
    while let Some(v) = stream_recv(s).await.map_err(|e| call_failed(m, e))? {
        match (out.as_mut(), v) {
            (Some((name, f)), Value::Bytes(b)) => {
                use std::io::Write;
                f.write_all(&b).map_err(|e| file_failed(name, e))?;
            }
            (Some(_), _) => return Err(fail("itemNotBytes", p!())),
            (None, v) => io.out(&show(&v)),
        }
    }
    Ok(())
}

/// Commands under `node`, by the second word.
pub fn node_command(name: &str) -> Option<fn(&Args, &mut Io) -> R<()>> {
    Some(match name {
        "whoami" => whoami,
        "connect" => connect,
        "status" => status,
        "peers" => peers,
        "log" => log,
        "roots" => roots,
        "groups" => groups,
        "tokens" => tokens,
        "revocations" => revocations,
        "config" => config,
        "privacy" => privacy,
        "methods" => methods,
        "call" => call_cmd,
        _ => return None,
    })
}

/// Targets for `node call --balance`: every `--node`, every `--target` file and `--peer …`;
/// without any the remembered one.
fn balance_targets(a: &Args, io: &Io) -> R<Vec<Target>> {
    let mut out = Vec::new();
    for node in many(a, "node") {
        out.push(local_target(node, a, io)?);
    }
    for f in many(a, "target") {
        let s = std::fs::read_to_string(io.path(&f)).map_err(|_| fail("noTarget", p!()))?;
        out.push(target_from_json(&s).ok_or_else(|| fail("noTarget", p!()))?);
    }
    if let Some(t) = network_target(a)? {
        out.push(t);
    }
    if out.is_empty() {
        out.push(target(a, io)?);
    }
    Ok(out)
}

fn target_name(t: &Target) -> String {
    match t {
        Target::Local { node, .. } => node.clone(),
        Target::Network { addr, .. } => addr.clone(),
    }
}

/// Root ID in text form or from a file (`datei.id`).
fn root_id_of(io: &Io, r: &str) -> R<Vec<u8>> {
    let p = io.path(r);
    let s = if p.is_file() {
        std::fs::read_to_string(p).map_err(text)?.trim().to_string()
    } else {
        r.to_string()
    };
    parse_root_id_text(&s).ok_or_else(|| fail("rootIdArg", p!("root" => r)))
}

/// Roots for the groups of the providers (4e.6, PLANUNG GZ12): every `--root` and the `roots`
/// of every `--node` file. Their `trustGroupsFrom` applies when every such file sets one
/// (together); `--trust-groups-from` narrows down in the balancer.
struct GroupRoots {
    roots: Vec<Vec<u8>>,
    /// Scopes of restricted roots from the `--node` files (PLANUNG BR9).
    scopes: Vec<(Vec<u8>, alligator::config::RootScope)>,
    trust: Option<Vec<Vec<u8>>>,
    narrow: Option<Vec<Vec<u8>>>,
}

fn group_roots(a: &Args, io: &Io) -> R<GroupRoots> {
    let mut roots = Vec::new();
    let mut scopes = Vec::new();
    for r in many(a, "root") {
        roots.push(root_id_of(io, &r)?);
    }
    let mut trust: Option<Vec<Vec<u8>>> = None;
    let mut all_set = true;
    for node in many(a, "node") {
        let n = load_node_config(&io.path(&node)).map_err(text)?;
        roots.extend(n.roots.iter().cloned());
        scopes.extend(n.scopes.iter().cloned());
        match &n.config.trust_groups_from {
            Some(t) => trust
                .get_or_insert_with(Vec::new)
                .extend(t.iter().filter_map(|r| parse_root_id_text(r))),
            None => all_set = false,
        }
    }
    roots.sort();
    roots.dedup();
    let narrow = match many(a, "trust-groups-from") {
        v if v.is_empty() => None,
        v => Some(v.iter().map(|r| root_id_of(io, r)).collect::<R<Vec<_>>>()?),
    };
    Ok(GroupRoots {
        roots,
        scopes,
        trust: trust.filter(|_| all_set),
        narrow,
    })
}

/// Access with the roots of the caller for the connections of the balancer; `None` without a
/// root (then groups cannot be checked).
fn group_access(
    g: &GroupRoots,
    profile: Profile,
    io: &mut Io,
) -> R<Option<std::sync::Arc<alligator::access::Access>>> {
    use alligator::access::{create_access, create_token_store, set_trust_groups_from};
    use alligator::authorizer::{DEFAULT_AUTHORIZER_LIMITS, new_authorizer};
    if g.roots.is_empty() {
        return Ok(None);
    }
    let seed: [u8; 32] = io.random(32).try_into().expect("32 bytes");
    let node = create_identity(&seed, profile).map_err(text)?.peer_id;
    let mut az = new_authorizer(
        profile,
        &node.0,
        &g.roots,
        &[],
        DEFAULT_AUTHORIZER_LIMITS,
        &[],
    )
    .map_err(|e| text(e.0))?;
    for (id, s) in &g.scopes {
        alligator::authorizer::set_root_scope(&mut az, id, Some(s));
    }
    let access = create_access(
        az,
        true,
        create_token_store(None, 0).map_err(text)?,
        std::time::Duration::from_secs(10),
    );
    set_trust_groups_from(&access, g.trust.clone());
    Ok(Some(access))
}

/// `--group a,b` (comma = one of them, repeated = and) as inner lists of `must.groups`.
fn group_args(a: &Args) -> R<Vec<Vec<String>>> {
    let lists: Vec<Value> = many(a, "group")
        .iter()
        .map(|g| {
            Value::Array(
                g.split(',')
                    .map(|x| Value::Text(x.trim().to_string()))
                    .collect(),
            )
        })
        .collect();
    if lists.is_empty() {
        return Ok(Vec::new());
    }
    alligator::balance::parse_groups(&Value::Array(lists), "--group")
        .map_err(|e| text(format!("--group: {}", e.0)))
}

/// `node call <method> --balance`: distributes the call over several nodes (SPEC 13.5) with
/// `--mode cost|roundRobin|key`, `--key`, `--needs json`, `--group a,b`, `--idempotent` and
/// `--repeat n`; `--candidates` shows the ranking instead of calling. The connections check the
/// groups of the providers against `--root` and the roots of the `--node` files (4e.6). A node
/// that cannot be reached is reported and left out.
fn balance_cmd(a: &Args, io: &mut Io, m: &str, args: Vec<Value>) -> R<()> {
    use alligator::balance::{Needs, parse_needs};
    use alligator::distribute::{
        BalanceOptions, BalancerOptions, balanced_call, balancer_candidates, close_balancer,
        create_balancer,
    };
    use alligator::manifest::KIND_CALL;
    let mode = one(a, "mode")?;
    if let Some(x) = mode.as_deref()
        && !["cost", "roundRobin", "key"].contains(&x)
    {
        return Err(fail("modeArg", p!()));
    }
    let key = one(a, "key")?;
    if mode.as_deref() == Some("key") && key.is_none() {
        return Err(fail("keyMissing", p!()));
    }
    let mut needs: Option<Needs> = match one(a, "needs")? {
        Some(s) => {
            Some(parse_needs(&parse_value(&s)?).map_err(|e| text(format!("--needs: {}", e.0)))?)
        }
        None => None,
    };
    let extra = group_args(a)?;
    if !extra.is_empty() {
        let n = needs.get_or_insert_with(Needs::default);
        let must = n.must.get_or_insert_with(Default::default);
        must.groups.get_or_insert_with(Vec::new).extend(extra);
    }
    let wants_groups = needs.as_ref().is_some_and(|n| {
        [n.must.as_ref(), n.should.as_ref()]
            .into_iter()
            .flatten()
            .any(|r| r.groups.as_ref().is_some_and(|g| !g.is_empty()))
    });
    let roots = group_roots(a, io)?;
    let repeat: usize = match one(a, "repeat")? {
        Some(n) => n
            .parse()
            .ok()
            .filter(|n| *n > 0)
            .ok_or_else(|| fail("repeatArg", p!()))?,
        None => 1,
    };
    let opts = BalanceOptions {
        needs: needs.clone(),
        mode,
        key,
        idempotent: flag(a, "idempotent").then_some(true),
        ..Default::default()
    };
    let input = stream_input(a)?;
    let out = one(a, "out")?;
    let targets = balance_targets(a, io)?;
    let profile = match targets.first() {
        Some(Target::Local { profile, .. } | Target::Network { profile, .. }) => *profile,
        None => Profile::Pq,
    };
    let access = group_access(&roots, profile, io)?;
    if access.is_none() && wants_groups {
        io.err(&msg(io.lang, "groupsNoRoot", &p!()));
    }
    // several unrestricted roots and no trustGroupsFrom: each of them confirms groups (PLANUNG
    // GZ6, BR9)
    let open: Vec<&Vec<u8>> = roots
        .roots
        .iter()
        .filter(|r| !roots.scopes.iter().any(|(id, _)| id == *r))
        .collect();
    if (wants_groups || flag(a, "candidates"))
        && open.len() > 1
        && roots.trust.is_none()
        && roots.narrow.is_none()
    {
        let ids: Vec<String> = open.iter().map(|r| root_id_text(r)).collect();
        io.err(&msg(
            io.lang,
            "groupsManyRoots",
            &p!("roots" => ids.join(", ")),
        ));
    }
    block_on(async {
        let mut conns = Vec::new();
        for t in &targets {
            match open_with(t, a, io, access.clone()).await {
                Ok(c) => conns.push(c),
                Err(e) => io.err(&msg(
                    io.lang,
                    "balanceSkip",
                    &p!("to" => target_name(t), "text" => crate::i18n::error_text(io.lang, &e)),
                )),
            }
        }
        if conns.is_empty() {
            return Err(fail("balanceNone", p!()));
        }
        let shared = conns.clone();
        let b = create_balancer(BalancerOptions {
            conns: Some(std::sync::Arc::new(move || shared.clone())),
            trust_groups_from: roots.narrow.clone(),
            ..Default::default()
        });
        let r = async {
            if flag(a, "candidates") {
                let kind = kind_of(&conns, m).await;
                let (ranked, excluded, _) = balancer_candidates(&b, m, kind, needs.as_ref())
                    .await
                    .map_err(|e| call_failed(m, e))?;
                print_candidates(io, &ranked, &excluded);
                return Ok(());
            }
            let kind = kind_of(&conns, m).await;
            if kind != KIND_CALL {
                if repeat > 1 {
                    return Err(fail("repeatOnlyCall", p!()));
                }
                return run_method(
                    io,
                    Via::Balance(&b, &opts),
                    m,
                    kind,
                    args.clone(),
                    input.clone(),
                    out.clone(),
                )
                .await;
            }
            for _ in 0..repeat {
                let v = balanced_call(&b, m, args.clone(), &opts)
                    .await
                    .map_err(|e| call_failed(m, e))?;
                io.out(&show(&v));
            }
            Ok(())
        }
        .await;
        close_balancer(&b);
        for c in &conns {
            close_rpc_gracefully(c, CLOSE_WAIT).await;
        }
        r
    })
}

/// Ranking as a table: peer, tier, cost, f, open/max, the free values and the proven groups
/// (`?` = cannot be checked, 4e.6); then the excluded.
fn print_candidates(
    io: &mut Io,
    ranked: &[alligator::balance::Ranked],
    excluded: &[alligator::balance::Excluded],
) {
    use alligator::identity::PeerId;
    let peer = |id: &[u8]| peer_id_text(&PeerId(id.to_vec()));
    let opt = |v: Option<u64>| v.map_or("–".to_string(), |x| x.to_string());
    io.out("peer  tier  cost  f  open/max  cpu  ram  net  groups");
    for r in ranked {
        let c = &r.candidate;
        let (open, max, cpu, ram, net) = match &c.load {
            Some(l) => (
                l.open.max(c.own_open),
                opt(Some(l.max)),
                opt(l.cpu),
                opt(l.ram),
                opt(l.net),
            ),
            None => (c.own_open, "–".into(), "–".into(), "–".into(), "–".into()),
        };
        let groups = match &c.groups {
            None => "?".to_string(),
            Some(g) if g.is_empty() => "–".to_string(),
            Some(g) => g.join(","),
        };
        io.out(&format!(
            "{}  {}  {:.0}  {:.2}  {open}/{max}  {cpu}  {ram}  {net}  {groups}",
            peer(&c.id),
            r.tier,
            r.cost,
            r.f
        ));
    }
    for e in excluded {
        io.out(&format!("{}  –  {}", peer(&e.id), e.reason));
    }
}
