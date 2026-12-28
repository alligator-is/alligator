//! Commands `alligator node …` against a running node (PLANUNG 3b.5; SPEC 11.1).
//!
//! The target is either **local** (`--node node.json`: named pipe or Unix socket, without
//! token, 11.1) or **over the network** (`--peer <peer-id> --addr host:port --token file`:
//! with the own identity from `admin.seed` and a token issued by the root).
//! `node connect` checks the target and remembers it in `admin.target.json`; the other
//! commands take it from there if no target options are given. Keys never leave the process.

use alligator::addrrecord::parse_address_record;
use alligator::admin_client::{
    json_text, json_text_at, key_text, map_get, parse_arg, plain_json, privacy_export_all,
};
use alligator::api::source;
use alligator::app_key::names_of;
use alligator::cbor::Value;
use alligator::connmgr::CONNECT_TIMEOUT;
use alligator::dial_limits::{repeat_pause, system_random};
use alligator::fast::DELIVERY_FAST;
use alligator::identity::{create_identity, peer_id_text};
use alligator::multiaddr::multiaddr_text;
use alligator::node::write_private;
use alligator::rpc::{
    CODE_CONNECTION_LOST, CallError, RpcConn, close_rpc_gracefully, describe_in, invoke_name,
    remote_manifest, stream_recv, stream_result,
};
use alligator::text::trim_text;
use serde_json::Value as J;
use std::time::{Duration, Instant};

use crate::app_key::weak_app_key_text;
use crate::args::{Args, duration_ms, flag, one};
use crate::i18n::{Fail, R, error_text, fail, lang_code, method_text, msg, text};
use crate::node_access::{groups, revocations, roots, tokens};
use crate::node_balance::balance_cmd;
use crate::node_stream::{Via, kind_of, run_method, stream_input, until_ctrl_c};
use crate::node_target::{
    DEFAULT_NODE, DEFAULT_TARGET, identity_seed, key_now, learn, take_target, target_from_args,
    target_json,
};
use crate::p;
use crate::shown::on_one_line;
use crate::ticket::profile_of;
use crate::time::{iso_ms, parse_date_ms};
use crate::{Io, to_hex};

pub(crate) use crate::node_access::texts;
pub(crate) use crate::node_target::{Target, local_target, open, target};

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

/// Message of a call that the node took no more, because it is just closing the connection: the
/// handler surely did not run (SPEC 6.4).
const GOING_AWAY: &str = "code421";

/// A failed call as `method: code message`; codes that say little by themselves get a plain
/// explanation (PLANUNG BA3).
pub(crate) fn call_failed(m: &str, e: CallError) -> Fail {
    let tail = e
        .message
        .map(|x| format!(" {}", on_one_line(&x)))
        .unwrap_or_default();
    let key = match e.code {
        // the distributed call names its reason itself ("no provider for … fits")
        503 if !tail.is_empty() => return text(format!("{m}: 503{tail}")),
        403 => "code403",
        404 => "code404",
        421 => GOING_AWAY,
        429 => "code429",
        499 => "code499",
        502 => "code502",
        503 => "code503",
        504 => "code504",
        _ => return text(format!("{m}: {}{tail}", e.code)),
    };
    fail(key, p!("m" => m, "code" => e.code, "tail" => tail))
}

/// Calls a method and translates errors into a message with code.
pub(crate) async fn invoke(c: &RpcConn, m: &str, args: Vec<Value>) -> R<Value> {
    invoke_name(c, m, args).await.map_err(|e| call_failed(m, e))
}

pub(crate) fn block_on<T>(f: impl std::future::Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime")
        .block_on(f)
}

/// How long closing waits for frames still queued to go out (SPEC 6.6).
pub(crate) const CLOSE_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// Opens the target, runs `f` and closes the connection gracefully.
pub(crate) fn with_node<F>(a: &Args, io: &mut Io, f: F) -> R<()>
where
    F: AsyncFnOnce(&RpcConn, &Target, &mut Io) -> R<()>,
{
    let t = target(a, io)?;
    with_target(t, a, io, f)
}

/// Like `with_node` with a target chosen by the caller (`invite …`, PLANUNG 68.6).
pub(crate) fn with_target<F>(t: Target, a: &Args, io: &mut Io, f: F) -> R<()>
where
    F: AsyncFnOnce(&RpcConn, &Target, &mut Io) -> R<()>,
{
    block_on(async {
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
    print_lines(io, v, |k, x| vec![one_line(k, x)]);
}

/// The result of admin.status like `print_map`, but what is a state there in plain words: the
/// kept peers (`keep`, PLANUNG VM18) one per line, the addresses and both DHTs. Settings can have
/// the same names, so this is only for admin.status (PLANUNG BA14). `weak`: warning for an `appKey`
/// that can be guessed, at the DHT.
fn print_status(io: &mut Io, v: &Value, weak: Option<String>) {
    let lang = io.lang;
    print_lines(io, v, |k, x| match (k, x) {
        ("keep", Value::Array(list)) if !list.is_empty() => {
            list.iter().map(|e| kept_line(lang, e)).collect()
        }
        // no public address known (PLANUNG BA4)
        ("addresses", Value::Array(list)) if list.is_empty() => {
            vec![msg(lang, "noPublicAddress", &p!())]
        }
        ("dht", Value::Map(_)) => {
            let mut lines = dht_lines(lang, x);
            lines.extend(weak.clone());
            lines
        }
        ("mainline", Value::Map(_)) => mainline_lines(lang, x),
        _ => vec![one_line(k, x)],
    });
}

/// A value on one line: text as it is, everything else as JSON.
fn one_line(k: &str, x: &Value) -> String {
    match plain(x, Some(k)) {
        J::String(s) => on_one_line(&s),
        _ => json_line(x, Some(k)),
    }
}

/// The fields of a map, keys sorted and aligned, each with the lines that `lines` makes of it.
fn print_lines(io: &mut Io, v: &Value, lines: impl Fn(&str, &Value) -> Vec<String>) {
    let Value::Map(m) = v else {
        io.out(&show(v));
        return;
    };
    let mut rows: Vec<(String, Vec<String>)> = m
        .iter()
        .map(|(k, x)| {
            let k = key_text(k);
            let lines = lines(&k, x);
            (k, lines)
        })
        .collect();
    rows.sort();
    let w = rows
        .iter()
        .map(|(k, _)| k.chars().count())
        .max()
        .unwrap_or(0);
    for (k, lines) in rows {
        for (i, x) in lines.iter().enumerate() {
            let k = if i == 0 { k.as_str() } else { "" };
            io.out(&format!("{k:<w$}  {x}"));
        }
    }
}

/// The warning for the `appKey` of the target (PLANUNG AK8). The node itself knows only its length
/// (`weak-key`); in a project the command also knows the names somebody would try.
fn weak_key_text(t: &Target, io: &Io) -> Option<String> {
    let names = match t {
        Target::Local { node, .. } => names_of(&io.path(node)),
        Target::Network { .. } => Vec::new(),
    };
    weak_app_key_text(&key_now(t, io), &names, io.lang)
}

/// A kept peer of admin.status: peer, state and, while waiting, the time until the next try.
fn kept_line(lang: crate::i18n::Lang, e: &Value) -> String {
    let field = |k: &str| match get(e, k) {
        Some(Value::Text(t)) => t.clone(),
        Some(x) => show(x),
        None => String::new(),
    };
    let retry = match get(e, "retryInS") {
        Some(Value::Int(s)) => msg(lang, "keepRetry", &p!("s" => s)),
        _ => String::new(),
    };
    msg(
        lang,
        "keepLine",
        &p!("peer" => field("peer"), "state" => field("state"), "retry" => retry),
    )
}

fn whoami(a: &Args, io: &mut Io) -> R<()> {
    let seed = identity_seed(a, io, true)?;
    let profile = profile_of(&one(a, "profile")?.unwrap_or("pq".into()));
    let id = create_identity(&seed, profile).map_err(text)?;
    io.out(&peer_id_text(&id.peer_id));
    Ok(())
}

/// `node connect [<node.json|folder|ticket|peer-id>]`: a node.json or folder is local, a
/// ticket or peer ID over the network (with `--token` and `--app-key`); without an argument
/// the options, failing that the node.json here (PLANUNG BA2).
fn connect(a: &Args, io: &mut Io) -> R<()> {
    let a = &take_target(a, io)?;
    let mut t = match target_from_args(a, io)? {
        Some(t) => t,
        None if io.path(DEFAULT_NODE).is_file() => local_target(DEFAULT_NODE.into(), a, io)?,
        None => return Err(fail("targetMissing", p!())),
    };
    block_on(async {
        let c = open(&t, a, io).await?;
        let r = async {
            // who may only call some methods can still save the target (PLANUNG PN3)
            let status = match invoke_name(&c, "admin.status", vec![]).await {
                Ok(v) => Some(v),
                Err(e) if e.code == 403 => None,
                Err(e) => return Err(call_failed("admin.status", e)),
            };
            learn(&mut t, &c, io).await;
            let path = io.path(&one(a, "target")?.unwrap_or(DEFAULT_TARGET.into()));
            // the network key is in it, also the next one
            write_private(&path, target_json(&t).as_bytes()).map_err(text)?;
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
            match status {
                Some(s) => print_status(io, &s, weak_key_text(&t, io)),
                None => io.err(&msg(io.lang, "connectedNoStatus", &p!())),
            }
            Ok(())
        }
        .await;
        close_rpc_gracefully(&c, CLOSE_WAIT).await;
        r
    })
}

fn status(a: &Args, io: &mut Io) -> R<()> {
    with_node(a, io, async |c, t, io| {
        let v = invoke(c, "admin.status", vec![]).await?;
        print_status(io, &v, weak_key_text(t, io));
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

/// A time in ms as a date (PLANUNG BA4).
fn time_field(o: &J, k: &str) -> String {
    match o.get(k).and_then(J::as_i64) {
        Some(ms) => iso_ms(ms),
        None => field(o, k),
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
                Some(_) => msg(io.lang, "peerEnd", &p!("end" => time_field(&o, "end"))),
            };
            // a node before SPEC 0.167 does not tell it
            let over = match o.get("transport") {
                None => String::new(),
                Some(_) => msg(
                    io.lang,
                    "peerOver",
                    &p!("transport" => field(&o, "transport")),
                ),
            };
            msg(
                io.lang,
                "peerLine",
                &p!(
                    "peer" => field(&o, "peer-id"),
                    "direction" => field(&o, "direction"),
                    "address" => field(&o, "address"),
                    "since" => time_field(&o, "since"),
                    "open" => field(&o, "open-calls"),
                    "over" => over,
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
            Some(Value::Text(s)) => on_one_line(s),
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
        trim_text(&std::fs::read_to_string(p).unwrap_or_default()).to_string()
    } else {
        trim_text(s).to_string()
    }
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
                let m = "admin.config.set";
                let r = invoke_name(c, m, vec![config_args(&pairs)?]).await;
                r.map_err(|e| match e {
                    // a right does not help here (SPEC 11.1): the node says which key it is
                    CallError {
                        code: 403,
                        message: Some(t),
                    } => fail("localOnly", p!("m" => m, "text" => t)),
                    e => call_failed(m, e),
                })?;
                io.err(&msg(io.lang, "configSaved", &p!()));
            }
            _ => return Err(fail("usageConfig", p!())),
        }
        Ok(())
    })
}

/// Export or deletion for a peer ID on this node (SPEC 13.4).
fn privacy(a: &Args, io: &mut Io) -> R<()> {
    let cmd = a.positional.first().cloned().unwrap_or_default();
    let (true, Some(peer)) = (cmd == "export" || cmd == "delete", a.positional.get(1)) else {
        return Err(fail("usagePrivacy", p!()));
    };
    let id = crate::node_target::peer_arg(peer, io)?.id;
    with_node(a, io, async |c, _, io| {
        let m = format!("admin.privacy.{cmd}");
        if cmd == "delete" {
            let v = invoke(c, &m, vec![Value::Bytes(id.0)]).await?;
            io.out(&show(&v));
            return Ok(());
        }
        let r = privacy_export_all(c, &id.0).await;
        let (v, missing) = r.map_err(|e| call_failed(&m, e))?;
        if let Some(e) = missing {
            let reason = error_text(io.lang, &call_failed("admin.privacy.log", e));
            io.err(&msg(io.lang, "logIncomplete", &p!("reason" => reason)));
        }
        io.out(&show(&v));
        Ok(())
    })
}

/// `node dht lookup <peer-id>`: the addresses of a peer as this node finds them in the DHT, and
/// only there (SPEC 2.4).
fn dht(a: &Args, io: &mut Io) -> R<()> {
    let (Some("lookup"), Some(peer)) = (
        a.positional.first().map(String::as_str),
        a.positional.get(1),
    ) else {
        return Err(fail("usageDht", p!()));
    };
    let id = crate::node_target::peer_arg(peer, io)?.id;
    with_node(a, io, async |c, _, io| {
        let m = "admin.dht.lookup";
        let r = invoke_name(c, m, vec![Value::Bytes(id.0.clone())]).await;
        let r = r.map_err(|e| match e.code {
            404 => fail("dhtOff", p!()), // the method exists only with "dht" on
            _ => call_failed(m, e),
        })?;
        let Value::Bytes(record) = r else {
            return Err(fail("dhtNotFound", p!()));
        };
        let record = parse_address_record(&record).map_err(text)?;
        for a in &record.addrs {
            io.out(&multiaddr_text(a).map_err(text)?);
        }
        let time = iso_ms(record.seq as i64);
        io.err(&msg(io.lang, "dhtFound", &p!("time" => time)));
        Ok(())
    })
}

/// The own DHT of admin.status in plain words (SPEC 2.4).
fn dht_lines(lang: crate::i18n::Lang, e: &Value) -> Vec<String> {
    let number = |k: &str| match get(e, k) {
        Some(Value::Int(n)) => *n,
        _ => 0,
    };
    let word = |k: &str| match get(e, k) {
        Some(Value::Text(t)) => t.as_str(),
        _ => "",
    };
    let server = word("mode") == "server";
    let mode = msg(lang, if server { "dhtServer" } else { "dhtClient" }, &p!());
    // with "dht.verify" the number of verified contacts, else null (2.3)
    let verify = matches!(get(e, "verified"), Some(Value::Int(_)));
    let state = match (word("state"), verify) {
        ("ready", true) => "dhtReadyVerify",
        ("ready", false) => "dhtReady",
        ("alone", true) => "dhtAloneVerify",
        ("alone", false) => "dhtAlone",
        _ => "dhtStarting",
    };
    let n = p!("contacts" => number("contacts"), "verified" => number("verified"));
    let state = msg(lang, state, &n);
    let mut out = vec![
        format!("{mode}, {state}"),
        msg(lang, "dhtPublished", &p!("n" => number("published"))),
    ];
    if server {
        let n = p!("stored" => number("stored"), "inbound" => number("inbound"));
        out.push(msg(lang, "dhtServes", &n));
    }
    if word("state") == "alone" {
        out.push(msg(lang, "dhtAloneCheck", &p!())); // a wrong clock looks the same (DV13)
    }
    out
}

/// The Mainline DHT of admin.status in plain words (SPEC 2.5): also what strangers see, and whether
/// `appKey` protects too little (PLANUNG DQ11) or the addresses fit into no entry (ML15).
fn mainline_lines(lang: crate::i18n::Lang, e: &Value) -> Vec<String> {
    let number = |k: &str| match get(e, k) {
        Some(Value::Int(n)) => *n,
        _ => 0,
    };
    let state = match get(e, "state") {
        Some(Value::Text(t)) if t == "ready" => "dhtReady",
        Some(Value::Text(t)) if t == "alone" => "mainlineAlone",
        _ => "dhtStarting",
    };
    let mut out = vec![
        msg(lang, state, &p!("contacts" => number("contacts"))),
        msg(lang, "mainlinePublished", &p!("n" => number("published"))),
        msg(lang, "mainlineSeen", &p!()),
    ];
    if matches!(get(e, "weak-key"), Some(Value::Bool(true))) {
        out.push(msg(lang, "mainlineWeakKey", &p!()));
    }
    if matches!(get(e, "too-large"), Some(Value::Bool(true))) {
        out.push(msg(lang, "mainlineTooLarge", &p!()));
    }
    out
}

const KIND_NAMES: [&str; 5] = ["call", "sink", "source", "duplex", "notify"];
/// Prefixes of the methods every node brings along (SPEC 11.1, 12).
pub(crate) const BUILT_IN: [&str; 2] = ["admin.", "node."];
const SCHEMA_KEYS: [&str; 4] = ["args", "input", "item", "result"];

/// Functions and streams of the node: name, kind and description from `$manifest` and
/// `$describe` (SPEC 7).
fn methods(a: &Args, io: &mut Io) -> R<()> {
    let schema = flag(a, "schema");
    let own = flag(a, "own");
    with_node(a, io, async |c, _, io| {
        let mut list = remote_manifest(c)
            .await
            .map_err(|e| call_failed("$manifest", e))?;
        // --own: without the built-in admin.* and node.* (PLANUNG BA4)
        if own {
            list.retain(|m| !BUILT_IN.iter().any(|p| m.name.starts_with(p)));
        }
        // a person reads the list: the texts in the language of the command (SPEC 7.2)
        let described = describe_in(c, lang_code(io.lang))
            .await
            .map_err(|e| call_failed("$describe", e))?;
        list.sort_by(|x, y| x.name.cmp(&y.name));
        let w = list
            .iter()
            .map(|m| m.name.chars().count())
            .max()
            .unwrap_or(0);
        // only the newest value counts (SPEC 5.7)
        let fast = |d: Option<&Value>| matches!(d.and_then(|d| get(d, "delivery")), Some(Value::Text(t)) if t == DELIVERY_FAST);
        let any = list.iter().any(|m| fast(get(&described, &m.name)));
        let kinds = if any { "source fast".len() } else { 6 };
        // names and texts come from the node: one line each (PLANUNG RA2)
        for m in &list {
            let d = get(&described, &m.name);
            // built-in ones have texts of the command, others come from the node (MB1)
            let desc = match d.and_then(|d| get(d, "desc")) {
                Some(Value::Text(t)) => on_one_line(method_text(io.lang, &m.name).unwrap_or(t)),
                _ => String::new(),
            };
            let mut kind = KIND_NAMES
                .get(m.kind as usize)
                .map_or(m.kind.to_string(), |k| k.to_string());
            if fast(d) {
                kind += " fast";
            }
            io.out(format!("{:<w$}  {kind:<kinds$}  {desc}", on_one_line(&m.name)).trim_end());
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

/// `node call`. A plain call is repeated over a new connection after 421, like `nodeCall` (SPEC
/// 12.1, PLANUNG PN9, QU4zzj); a stream is not, its input may be read already.
fn call_cmd(a: &Args, io: &mut Io) -> R<()> {
    repeated(CONNECT_TIMEOUT, |again| call_once(a, io, again))
}

/// Runs `once` again after 421 while it allows that: at once the first time, then with growing
/// pauses, until `limit` has passed since the first 421.
fn repeated(limit: Duration, mut once: impl FnMut(&mut bool) -> R<()>) -> R<()> {
    let mut end = None;
    for n in 1.. {
        let mut again = true;
        let r = once(&mut again);
        if !again || !matches!(r, Err(Fail::Msg(GOING_AWAY, _))) {
            return r;
        }
        let now = Instant::now();
        let end = *end.get_or_insert(now + limit);
        if n > 1 && now >= end {
            return r;
        }
        std::thread::sleep(repeat_pause(n, &system_random).min(end - now));
    }
    unreachable!("the loop ends with a return")
}

/// One attempt of `node call`; `again` tells whether another one may follow.
fn call_once(a: &Args, io: &mut Io, again: &mut bool) -> R<()> {
    let Some(m) = a.positional.first().cloned() else {
        return Err(fail("methodMissing", p!()));
    };
    let args = a.positional[1..]
        .iter()
        .map(|s| parse_value(s))
        .collect::<R<Vec<_>>>()?;
    if flag(a, "balance") || flag(a, "candidates") {
        *again = false; // the balancer repeats by itself
        return balance_cmd(a, io, &m, args);
    }
    // protocol methods are not in the manifest: by their fixed ID (SPEC 7.1, PLANUNG BA4)
    if let Some(id) = protocol_method(&m) {
        return with_node(a, io, async |c, _, io| {
            let v = until_ctrl_c(&m, async {
                alligator::rpc::invoke(c, id, args)
                    .await
                    .map_err(|e| call_failed(&m, e))
            })
            .await?;
            io.out(&show(&v));
            Ok(())
        });
    }
    let input = stream_input(a)?;
    let out = one(a, "out")?;
    with_node(a, io, async |c, _, io| {
        // lost already with the first question: usually not admitted. Over QUIC the call after it would only
        // get 421, as if the node was just closing (SPEC 5.6, PLANUNG CI28)
        if let Err(e) = remote_manifest(c).await
            && e.code == CODE_CONNECTION_LOST
        {
            return Err(call_failed(&m, e));
        }
        let kind = kind_of(std::slice::from_ref(c), &m).await;
        *again = kind == alligator::manifest::KIND_CALL;
        until_ctrl_c(&m, run_method(io, Via::Conn(c), &m, kind, args, input, out)).await
    })
}

/// The protocol methods `node call` can call by name: `$manifest`, `$lookup`, `$describe`,
/// `$ping`.
fn protocol_method(m: &str) -> Option<u64> {
    use alligator::manifest::{METHOD_DESCRIBE, METHOD_LOOKUP, METHOD_MANIFEST, METHOD_PING};
    Some(match m {
        "$manifest" => METHOD_MANIFEST,
        "$lookup" => METHOD_LOOKUP,
        "$describe" => METHOD_DESCRIBE,
        "$ping" => METHOD_PING,
        _ => return None,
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
        "dht" => dht,
        "methods" => methods,
        "call" => call_cmd,
        "forward" => crate::node_forward::forward,
        "key" => crate::node_key::key,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs an attempt that ends with `code` and tells how often it ran and for how long.
    fn attempts(code: &'static str, may_repeat: bool) -> (usize, Duration) {
        let (mut n, start) = (0, Instant::now());
        let r = repeated(Duration::from_millis(600), |again| {
            n += 1;
            *again = may_repeat;
            Err(fail(code, p!()))
        });
        assert!(matches!(r, Err(Fail::Msg(c, _)) if c == code));
        (n, start.elapsed())
    }

    #[test]
    fn only_421_is_repeated_until_the_limit() {
        // at once, after 0.25 s and at the limit of 0.6 s
        let (n, took) = attempts(GOING_AWAY, true);
        assert_eq!(n, 4);
        assert!(took >= Duration::from_millis(600), "{took:?}");
        assert_eq!(attempts(GOING_AWAY, false).0, 1, "a stream");
        assert_eq!(attempts("code429", true).0, 1);
    }
}
