//! Commands `alligator node …` against a running node (PLANUNG 3b.5; SPEC 11.1).
//!
//! The target is either **local** (`--node node.json`: named pipe or Unix socket, without
//! token, 11.1) or **over the network** (`--peer <peer-id> --addr host:port --token file`:
//! with the own identity from `admin.seed` and a token issued by the root).
//! `node connect` checks the target and remembers it in `admin.target.json`; the other
//! commands take it from there if no target options are given. Keys never leave the process.

use std::sync::Arc;
use std::time::Duration;

use alligator::access::token_refs_of;
use alligator::api::source;
use alligator::authorizer::TokenBundle;
use alligator::cbor::Value;
use alligator::config::load_node_config;
use alligator::hello::Hello;
use alligator::identity::{Profile, create_identity, parse_peer_id_text, peer_id_text};
use alligator::local::{config_local_path, connect_hello_local};
use alligator::multiaddr::{connect_addrs, parse_multiaddr};
use alligator::noise::HandshakeConfig;
use alligator::roots::{parse_root_id_text, parse_token_text, root_id_text, token_text};
use alligator::rpc::{
    CallError, RpcConfig, RpcConn, Service, close_rpc, create_service, describe, invoke_name,
    remote_manifest, serve_rpc, stream_recv, stream_result,
};
use alligator::transport::{TransportError, connect_hello};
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
        return Ok(Some(Target::Local {
            node,
            path,
            peer: peer_id_text(&peer),
            app_key: n.config.app_key.clone(),
            profile,
        }));
    }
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
    let bad = || fail("addressUnreadable", p!("s" => s));
    let (h, port) = s.rsplit_once(':').ok_or_else(bad)?;
    let port: u16 = port.parse().map_err(|_| bad())?;
    if port == 0 {
        return Err(bad());
    }
    let h = h
        .strip_prefix('[')
        .and_then(|x| x.strip_suffix(']'))
        .unwrap_or(h);
    Ok((h.to_string(), port))
}

fn client() -> Arc<Service> {
    create_service(vec![]).expect("empty service")
}

/// Wait times between attempts; together longer than one handshakeRate window.
const RETRY_MS: [Option<u64>; 4] = [Some(250), Some(500), Some(1000), None];

/// Connection to the target with the own identity (`admin.seed`), so that the audit log
/// recognizes the admin (SPEC 11). Locally it also works without: then with a throwaway
/// identity.
async fn open(t: &Target, a: &Args, io: &mut Io) -> R<RpcConn> {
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
    let (peer, app_key, profile) = match t {
        Target::Local {
            peer,
            app_key,
            profile,
            ..
        } => (peer, app_key, *profile),
        Target::Network {
            peer,
            app_key,
            profile,
            ..
        } => (peer, app_key, *profile),
    };
    let remote = parse_peer_id_text(peer).map_err(text)?;
    let cfg = HandshakeConfig {
        profile,
        app_key,
        seed: &seed,
        remote: Some(&remote),
        ephemeral: None,
        keys: None,
        kem_random: None,
    };
    let svc = client();
    let hello = Hello {
        features: 0,
        manifest_hash: svc.manifest_hash.clone(),
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let to = match t {
        Target::Local { path, .. } => path.clone(),
        Target::Network { addr, .. } => addr.clone(),
    };
    // A node lets handshakes beyond its limits fail silently (SPEC 9.3, e.g.
    // handshakeRate per second); many commands in a row therefore wait briefly.
    for wait in RETRY_MS {
        let r: Result<_, String> = match t {
            Target::Local { path, .. } => connect_hello_local(path, &cfg, &hello)
                .await
                .map_err(|e| e.to_string()),
            Target::Network { addr, .. } if addr.starts_with('/') => {
                let mas: Vec<Vec<u8>> = addr
                    .split(',')
                    .map(|m| parse_multiaddr(m).map_err(text))
                    .collect::<R<_>>()?;
                connect_addrs(&mas, &cfg, &hello)
                    .await
                    .map_err(|e| format!("{e:?}"))
            }
            Target::Network { addr, .. } => {
                let hp = host_port(addr)?;
                connect_hello(hp, &cfg, &hello).await.map_err(|e| {
                    if e == TransportError::Handshake {
                        "Handshake".into()
                    } else {
                        e.to_string()
                    }
                })
            }
        };
        match r {
            Ok(sc) => {
                return Ok(serve_rpc(
                    sc,
                    Some(svc),
                    RpcConfig {
                        tokens,
                        ..RpcConfig::default()
                    },
                ));
            }
            Err(e) => match wait {
                Some(ms) => tokio::time::sleep(Duration::from_millis(ms)).await,
                None => {
                    return Err(fail("connectFailed", p!("to" => to, "text" => e)));
                }
            },
        }
    }
    Err(fail("unreachable", p!()))
}

/// Value as plain JSON: bytes as `hex:…`, peer IDs in text form.
pub fn plain(v: &Value, key: Option<&str>) -> J {
    match v {
        Value::Null => J::Null,
        Value::Bool(b) => J::Bool(*b),
        Value::Int(i) => {
            if i.unsigned_abs() < (1u128 << 53) {
                J::from(*i as i64)
            } else {
                J::String(i.to_string())
            }
        }
        Value::Float(f) => serde_json::Number::from_f64(*f).map_or(J::Null, J::Number),
        Value::Text(s) => J::String(s.clone()),
        Value::Bytes(b) => {
            if matches!(key, Some("peer-id" | "peer"))
                && let Ok(p) = alligator::identity::parse_peer_id(b)
            {
                return J::String(peer_id_text(&p));
            }
            J::String(format!("hex:{}", to_hex(b)))
        }
        Value::Array(a) => J::Array(a.iter().map(|x| plain(x, None)).collect()),
        Value::Map(m) => {
            let mut o = serde_json::Map::new();
            for (k, x) in m {
                let k = match k {
                    Value::Text(s) => s.clone(),
                    other => match plain(other, None) {
                        J::String(s) => s,
                        j => j.to_string(),
                    },
                };
                let x = plain(x, Some(&k));
                o.insert(k, x);
            }
            J::Object(o)
        }
    }
}

/// Value as one line of JSON; object keys in their order.
pub fn show(v: &Value) -> String {
    json_line(v, None)
}

fn json_line(v: &Value, key: Option<&str>) -> String {
    match v {
        Value::Array(a) => format!(
            "[{}]",
            a.iter()
                .map(|x| json_line(x, None))
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Map(m) => format!(
            "{{{}}}",
            m.iter()
                .map(|(k, x)| {
                    let k = match plain(k, None) {
                        J::String(s) => s,
                        j => j.to_string(),
                    };
                    format!("{}:{}", J::String(k.clone()), json_line(x, Some(&k)))
                })
                .collect::<Vec<_>>()
                .join(",")
        ),
        _ => plain(v, key).to_string(),
    }
}

fn to_value(j: &J) -> Value {
    match j {
        J::Null => Value::Null,
        J::Bool(b) => Value::Bool(*b),
        J::Number(n) => match n.as_i64() {
            Some(i) => Value::Int(i.into()),
            None => match n.as_u64() {
                Some(u) => Value::Int(u.into()),
                None => Value::Float(n.as_f64().unwrap_or(0.0)),
            },
        },
        J::String(s) => Value::Text(s.clone()),
        J::Array(a) => Value::Array(a.iter().map(to_value).collect()),
        J::Object(o) => Value::Map(
            o.iter()
                .map(|(k, v)| (Value::Text(k.clone()), to_value(v)))
                .collect(),
        ),
    }
}

/// Command line argument: `hex:…` = bytes, else JSON, else text.
pub fn parse_value(s: &str) -> R<Value> {
    if let Some(h) = s.strip_prefix("hex:") {
        return from_hex(h)
            .map(Value::Bytes)
            .ok_or_else(|| text("invalid hex"));
    }
    Ok(match serde_json::from_str::<J>(s) {
        Ok(j) => to_value(&j),
        Err(_) => Value::Text(s.to_string()),
    })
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

/// Opens the target, runs `f` and closes the connection.
fn with_node<F>(a: &Args, io: &mut Io, f: F) -> R<()>
where
    F: AsyncFnOnce(&RpcConn, &Target, &mut Io) -> R<()>,
{
    block_on(async {
        let t = target(a, io)?;
        let c = open(&t, a, io).await?;
        let r = f(&c, &t, io).await;
        close_rpc(&c);
        r
    })
}

/// Key of a map entry as text.
fn key_text(k: &Value) -> String {
    match plain(k, None) {
        J::String(s) => s,
        j => j.to_string(),
    }
}

/// Entry of a CBOR map by text key.
fn get<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    match v {
        Value::Map(m) => m.iter().find(|(k, _)| key_text(k) == key).map(|(_, x)| x),
        _ => None,
    }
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
        close_rpc(&c);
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
fn read_arg(s: &str, io: &Io) -> String {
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

fn roots(a: &Args, io: &mut Io) -> R<()> {
    let cmd = a.positional.first().cloned().unwrap_or_default();
    let arg = a.positional.get(1).cloned();
    with_node(a, io, async |c, _, io| {
        match cmd.as_str() {
            "ls" => {
                if let Value::Array(rs) = invoke(c, "admin.roots.ls", vec![]).await? {
                    for r in rs {
                        if let Value::Bytes(b) = r {
                            io.out(&root_id_text(&b));
                        }
                    }
                }
            }
            "add" => {
                let mut args = vec![Value::Bytes(root_id_arg(arg.as_ref(), io)?)];
                if let Some(pq) = one(a, "pq-key")? {
                    let key = from_hex(&read_arg(&pq, io)).ok_or_else(|| text("invalid hex"))?;
                    args.push(Value::Bytes(key));
                }
                invoke(c, "admin.roots.add", args).await?;
                io.err(&msg(io.lang, "rootAdded", &p!()));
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
    with_node(a, io, async |c, _, io| {
        let v = invoke(c, &m, args).await?;
        io.out(&show(&v));
        Ok(())
    })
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
