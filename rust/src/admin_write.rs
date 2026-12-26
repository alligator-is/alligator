//! Admin API, writing part (SPEC 11.1, PLANUNG 3b.2): changes go straight into the
//! authorizer and atomically into `node.json` or `access.datalog`. `admin.roots.*` and
//! `admin.config.set` are under takeover protection (authorizer: `adminRemote`, only
//! `right("…")`). Same as `adminWriteMethods` in js/src/admin.ts and Go.

use crate::access::{Access, set_trust_groups_from};
use crate::authorizer::{
    AddResult, add_root, check_token, remove_root, revoke, set_access, set_root_scope, token_ref,
};
use crate::cbor::Value;
use crate::config::{
    AccessFact, LIMITS, NodeConfigFile, RootEntry, RootScope, access_code, check_node_config,
    check_root_scope, is_name, root_ids,
};
use crate::config_dht::DhtConfig;
use crate::config_log::LogConfig;
use crate::config_mainline::MainlineConfig;
use crate::node::{NodeAdmin, NodeSetup, held_dir, save_held, write_atomic};
use crate::revocations::{
    RevocationResult, RevocationRootConfig, RevocationStore, add_revocation, add_revocation_root,
    remove_revocation_root,
};
use crate::roots::{parse_root_id, parse_root_id_text, parse_token_text, root_id_text};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_FORBIDDEN, CODE_INTERNAL, CODE_NOT_FOUND, Call, CallError,
    ServiceMethod, call_error, handler,
};
use crate::rpc_access::audit_conn;
use serde_json::{Map, Value as J};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// IDs of the writing methods (and `admin.config.get`).
#[derive(Clone, Copy, Debug)]
pub struct AdminWriteIds {
    pub roots_ls: u64,
    pub roots_add: u64,
    pub roots_remove: u64,
    pub groups_ls: u64,
    pub groups_set: u64,
    pub groups_remove: u64,
    pub tokens_ls: u64,
    pub tokens_put: u64,
    pub tokens_remove: u64,
    pub revocations_put: u64,
    pub config_get: u64,
    pub config_set: u64,
    /// Scopes of roots (PLANUNG BR10).
    pub roots_info: u64,
    pub roots_scope: u64,
}

/// The IDs when the caller does not choose others (as in TS and Go).
pub const ADMIN_WRITE_IDS: AdminWriteIds = AdminWriteIds {
    roots_ls: 43,
    roots_add: 44,
    roots_remove: 45,
    groups_ls: 46,
    groups_set: 47,
    groups_remove: 48,
    tokens_ls: 49,
    tokens_put: 50,
    tokens_remove: 51,
    revocations_put: 52,
    config_get: 53,
    config_set: 54,
    roots_info: 83,
    roots_scope: 84,
};

/// Keys that `admin.config.set` may change.
pub const CONFIG_SET_KEYS: [&str; 8] = [
    "mode",
    "listen",
    "limits",
    "metadata",
    "adminRemote",
    "trustGroupsFrom",
    "invite",
    "log",
];
/// Of these, the keys that only a call over the local transport may change (11.1, PLANUNG LF3).
pub const CONFIG_LOCAL_KEYS: [&str; 1] = ["log"];

struct Ctx {
    path: PathBuf,
    peer: Vec<u8>,
    access: Arc<Access>,
    revocations: Arc<Mutex<RevocationStore>>,
    admin: Arc<Mutex<NodeAdmin>>,
}

type R = Result<Value, CallError>;

fn bad(msg: &str) -> CallError {
    call_error(CODE_BAD_REQUEST, Some(msg))
}

fn internal(msg: &str) -> CallError {
    call_error(CODE_INTERNAL, Some(msg))
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

fn text(s: &str) -> Value {
    Value::Text(s.to_string())
}

fn dht_value(c: &DhtConfig) -> Value {
    let boot = c.bootstrap.iter().map(|x| text(x)).collect();
    Value::Map(vec![
        (text("on"), Value::Bool(c.on)),
        (text("mode"), text(&c.mode)),
        (
            text("port"),
            c.port.map_or(Value::Null, |p| Value::Int(p.into())),
        ),
        (text("bootstrap"), Value::Array(boot)),
        (text("scope"), text(&c.scope)),
        (text("verify"), Value::Bool(c.verify)),
        (text("paths"), Value::Int(c.paths.into())),
        (text("perSubnet"), Value::Int(c.per_subnet.into())),
    ])
}

fn mainline_value(c: &MainlineConfig) -> Value {
    let boot = c.bootstrap.iter().map(|x| text(x)).collect();
    let port = c.port.map_or(Value::Null, |p| Value::Int(p.into()));
    Value::Map(vec![
        (text("on"), Value::Bool(c.on)),
        (text("bootstrap"), Value::Array(boot)),
        (text("port"), port),
    ])
}

fn log_value(c: &LogConfig) -> Value {
    Value::Map(vec![
        (text("keepDays"), Value::Int(c.keep_days.into())),
        (text("ipDays"), Value::Int(c.ip_days.into())),
        (text("access"), Value::Bool(c.access)),
    ])
}

fn read_raw(path: &Path) -> Result<J, CallError> {
    let data = std::fs::read(path).map_err(|_| internal("node.json not readable"))?;
    serde_json::from_slice(&data).map_err(|_| internal("node.json invalid"))
}

pub(crate) fn read_config(path: &Path) -> Result<NodeConfigFile, CallError> {
    check_node_config(&read_raw(path)?).map_err(|_| internal("node.json invalid"))
}

/// Changes `node.json`: reads the file, applies `f`, checks per 11.4 and writes via
/// a temporary file (tab indentation).
pub fn update_node_json(
    path: &Path,
    f: impl FnOnce(&mut Map<String, J>),
) -> Result<NodeConfigFile, CallError> {
    let mut raw = read_raw(path)?;
    let Some(obj) = raw.as_object_mut() else {
        return Err(internal("node.json invalid"));
    };
    f(obj);
    let cfg = check_node_config(&raw).map_err(|issues| {
        let msgs: Vec<String> = issues
            .iter()
            .map(|x| format!("{}: {}", x.path, x.message))
            .collect();
        bad(&msgs.join("; "))
    })?;
    // Two spaces per level → tab (JSON strings contain no line breaks).
    let pretty = serde_json::to_string_pretty(&raw).map_err(|_| internal("JSON"))?;
    let mut out = String::new();
    for line in pretty.lines() {
        let body = line.trim_start_matches(' ');
        out.push_str(&"\t".repeat((line.len() - body.len()) / 2));
        out.push_str(body);
        out.push('\n');
    }
    write_atomic(path, out.as_bytes()).map_err(|e| internal(&e.to_string()))?;
    Ok(cfg)
}

/// Result of `admin.config.get`: the settings with all defaults.
pub fn config_value(c: &NodeConfigFile) -> Value {
    let limits = LIMITS
        .iter()
        .zip(c.limits)
        .map(|(l, v)| (text(l.0), Value::Int(v as i128)))
        .collect();
    Value::Map(vec![
        (text("profile"), text(&c.profile)),
        (text("mode"), text(&c.mode)),
        (
            text("listen"),
            Value::Array(c.listen.iter().map(|x| text(x)).collect()),
        ),
        (
            text("announce"),
            c.announce.as_ref().map_or(Value::Null, |a| {
                Value::Array(a.iter().map(|x| text(x)).collect())
            }),
        ),
        (
            text("roots"),
            Value::Array(c.roots.iter().map(root_entry_value).collect()),
        ),
        (
            text("access"),
            c.access.as_deref().map_or(Value::Null, text),
        ),
        (text("limits"), Value::Map(limits)),
        (text("metadata"), Value::Int(c.metadata as i128)),
        (
            text("local"),
            match &c.local {
                None => Value::Null,
                Some(None) => Value::Bool(false),
                Some(Some(p)) => text(p),
            },
        ),
        (text("adminRemote"), Value::Bool(c.admin_remote)),
        (
            text("trustGroupsFrom"),
            c.trust_groups_from.as_ref().map_or(Value::Null, |t| {
                Value::Array(t.iter().map(|x| text(x)).collect())
            }),
        ),
        (
            text("mdns"),
            Value::Map(vec![
                (text("answer"), Value::Bool(c.mdns.answer)),
                (text("ask"), Value::Bool(c.mdns.ask)),
            ]),
        ),
        (
            text("connect"),
            c.connect.as_ref().map_or(Value::Bool(false), |k| {
                Value::Map(vec![
                    (text("pkarr"), Value::Bool(k.pkarr)),
                    (text("lookup"), Value::Bool(k.lookup)),
                    (text("punch"), Value::Bool(k.punch)),
                    (text("quic"), Value::Bool(k.quic)),
                    (
                        text("keep"),
                        Value::Array(k.keep.iter().map(|x| text(x)).collect()),
                    ),
                ])
            }),
        ),
        (
            text("peers"),
            Value::Map(c.peers.iter().map(|(k, x)| (text(k), text(x))).collect()),
        ),
        (
            text("pkarr"),
            Value::Array(c.pkarr.iter().map(|x| text(x)).collect()),
        ),
        (text("dht"), dht_value(&c.dht)),
        (text("mainline"), mainline_value(&c.mainline)),
        (text("log"), log_value(&c.log)),
        (text("load"), Value::Bool(c.load)),
        (
            text("nat"),
            Value::Map(vec![
                (text("observe"), Value::Bool(c.nat.observe)),
                (text("dialback"), Value::Bool(c.nat.dialback)),
                (text("punch"), Value::Bool(c.nat.punch)),
            ]),
        ),
        (text("portMapping"), Value::Bool(c.port_mapping)),
        (
            text("relay"),
            Value::Map(vec![
                (text("serve"), Value::Bool(c.relay_serve)),
                (text("guests"), Value::Bool(c.relay_guests)),
                (
                    text("use"),
                    Value::Array(c.relay_use.iter().map(|x| text(x)).collect()),
                ),
            ]),
        ),
        (
            text("forward"),
            Value::Map(c.forward.iter().map(|(k, x)| (text(k), text(x))).collect()),
        ),
        (
            text("hw"),
            c.hw.as_ref().map_or(Value::Null, crate::balance::hw_value),
        ),
        (
            text("invite"),
            c.invite.as_ref().map_or(Value::Null, |i| {
                Value::Map(vec![
                    (
                        text("groups"),
                        Value::Array(i.groups.iter().map(|g| text(g)).collect()),
                    ),
                    (text("confirm"), Value::Bool(i.confirm)),
                ])
            }),
        ),
        (
            text("ws"),
            Value::Map(vec![
                (
                    text("origins"),
                    Value::Array(c.ws.origins.iter().map(|x| text(x)).collect()),
                ),
                (
                    text("trustedProxies"),
                    Value::Array(c.ws.trusted_proxies.iter().map(|x| text(x)).collect()),
                ),
                (
                    text("tls"),
                    c.ws.tls.as_ref().map_or(Value::Null, |t| {
                        Value::Map(vec![
                            (text("cert"), text(&t.cert)),
                            (text("key"), text(&t.key)),
                        ])
                    }),
                ),
            ]),
        ),
        (
            text("proxy"),
            match &c.proxy {
                None => Value::Null,
                Some(None) => Value::Bool(false),
                Some(Some(p)) => text(p),
            },
        ),
    ])
}

/// Groups for `admin.groups.ls`: `[name, [* method], [* prefix]]` by name.
pub fn groups_value(facts: &[AccessFact]) -> Value {
    let mut names: Vec<&str> = Vec::new();
    for f in facts {
        if !names.contains(&f.group.as_str()) {
            names.push(&f.group);
        }
    }
    names.sort();
    Value::Array(
        names
            .iter()
            .map(|g| {
                let of = |kind: &str| {
                    Value::Array(
                        facts
                            .iter()
                            .filter(|f| f.group == *g && f.kind == kind)
                            .map(|f| text(&f.value))
                            .collect(),
                    )
                };
                Value::Array(vec![text(g), of("group_right"), of("group_prefix")])
            })
            .collect(),
    )
}

fn name_list(v: &Value, what: &str) -> Result<Vec<String>, CallError> {
    let err = || bad(&format!("{what}: list of names"));
    let Value::Array(a) = v else {
        return Err(err());
    };
    a.iter()
        .map(|x| match x {
            Value::Text(s) if !s.is_empty() && is_name(s) => Ok(s.clone()),
            _ => Err(err()),
        })
        .collect()
}

/// Writes `access.datalog`; without an entry in `node.json`, one is added.
fn save_access(path: &Path, facts: &[AccessFact]) -> Result<(), CallError> {
    let cfg = read_config(path)?;
    let name = cfg
        .access
        .clone()
        .unwrap_or_else(|| "access.datalog".into());
    let text = if facts.is_empty() {
        String::new()
    } else {
        access_code(facts) + "\n"
    };
    let file = Path::new(&name);
    let file = if file.is_absolute() {
        file.to_path_buf()
    } else {
        path.parent().unwrap_or(Path::new(".")).join(&name)
    };
    write_atomic(&file, text.as_bytes()).map_err(|e| internal(&e.to_string()))?;
    if cfg.access.is_none() {
        update_node_json(path, |raw| {
            raw.insert("access".into(), J::String(name));
        })?;
    }
    Ok(())
}

/// Turns a CBOR value into a JSON value for `node.json`.
fn json_of(v: &Value) -> Result<J, CallError> {
    Ok(match v {
        Value::Null => J::Null,
        Value::Bool(b) => J::Bool(*b),
        Value::Int(n) => {
            let n = i64::try_from(*n).map_err(|_| bad("number too large"))?;
            J::from(n)
        }
        Value::Text(s) => J::String(s.clone()),
        Value::Array(a) => J::Array(a.iter().map(json_of).collect::<Result<_, _>>()?),
        Value::Map(m) => {
            let mut out = Map::new();
            for (k, x) in m {
                let Value::Text(k) = k else {
                    return Err(bad("maps only with text keys"));
                };
                out.insert(k.clone(), json_of(x)?);
            }
            J::Object(out)
        }
        Value::Bytes(_) => return Err(bad("bytes are not allowed")),
        Value::Float(_) => return Err(bad("floats are not allowed")),
    })
}

/// A scope as CBOR value (PLANUNG BR10).
fn scope_value(s: &RootScope) -> Value {
    let list = |l: &[String]| Value::Array(l.iter().map(|x| text(x)).collect());
    Value::Map(vec![
        (text("prefixes"), list(&s.prefixes)),
        (text("groups"), list(&s.groups)),
    ])
}

/// A root entry for `admin.config.get`: text, or `{id, scope}` when restricted (PLANUNG BR1).
fn root_entry_value(e: &RootEntry) -> Value {
    match &e.scope {
        None => text(&e.id),
        Some(s) => Value::Map(vec![
            (text("id"), text(&e.id)),
            (text("scope"), scope_value(s)),
        ]),
    }
}

/// A scope in raw `node.json`.
fn scope_json(s: &RootScope) -> J {
    serde_json::json!({"prefixes": s.prefixes, "groups": s.groups})
}

/// A scope from the admin API (PLANUNG BR10), checked like in `node.json`; `None` = unrestricted.
fn scope_arg(v: Option<&Value>) -> Result<Option<RootScope>, CallError> {
    let j = match v {
        None | Some(Value::Null) => return Ok(None),
        Some(v) => json_of(v)?,
    };
    let mut msgs: Vec<String> = Vec::new();
    match check_root_scope(Some(&j), "scope", &mut |p, _, m| {
        msgs.push(format!("{p}: {m}"))
    }) {
        Ok(s) => Ok(s),
        Err(()) => {
            msgs.sort();
            Err(bad(&msgs.join("; ")))
        }
    }
}

/// A root entry of raw `node.json` as text, also inside an object.
fn raw_root_id(e: &J) -> Option<String> {
    e.as_str()
        .or_else(|| e.get("id").and_then(J::as_str))
        .map(str::to_ascii_lowercase)
}

fn root_arg(v: Option<&Value>) -> Result<Vec<u8>, CallError> {
    match v {
        Some(Value::Bytes(b)) => parse_root_id(b).ok_or_else(|| bad("not a valid root ID")),
        _ => Err(bad("root-id must be bstr")),
    }
}

fn args(c: &Call, n: usize, usage: &str) -> Result<(), CallError> {
    if c.args.len() == n {
        Ok(())
    } else {
        Err(bad(usage))
    }
}

fn roots_ls(x: &Ctx, _: &NodeAdmin, c: &Call) -> R {
    args(c, 0, "[]")?;
    let cfg = read_config(&x.path)?;
    Ok(Value::Array(
        cfg.roots
            .iter()
            .filter_map(|t| parse_root_id_text(&t.id).map(Value::Bytes))
            .collect(),
    ))
}

fn roots_info(x: &Ctx, _: &NodeAdmin, c: &Call) -> R {
    args(c, 0, "[]")?;
    let mut roots = read_config(&x.path)?.roots;
    roots.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(Value::Array(
        roots
            .iter()
            .filter_map(|r| {
                let id = parse_root_id_text(&r.id)?;
                let mut m = vec![(text("id"), Value::Bytes(id))];
                if let Some(s) = &r.scope {
                    m.push((text("scope"), scope_value(s)));
                }
                Some(Value::Map(m))
            })
            .collect(),
    ))
}

fn roots_scope(x: &Ctx, _: &mut NodeAdmin, c: &Call) -> R {
    args(c, 2, "[root-id, scope / null]")?;
    let id = root_arg(c.args.first())?;
    let scope = scope_arg(c.args.get(1))?;
    let t = root_id_text(&id);
    if !root_ids(&read_config(&x.path)?.roots).contains(&t) {
        return Err(call_error(CODE_NOT_FOUND, Some("root not in node.json")));
    }
    update_node_json(&x.path, |raw| {
        let mut roots = raw
            .get("roots")
            .and_then(J::as_array)
            .cloned()
            .unwrap_or_default();
        for r in roots.iter_mut() {
            if raw_root_id(r).as_deref() == Some(t.as_str()) {
                *r = match &scope {
                    None => J::String(t.clone()),
                    Some(s) => serde_json::json!({"id": t, "scope": scope_json(s)}),
                };
            }
        }
        raw.insert("roots".into(), J::Array(roots));
    })?;
    set_root_scope(
        &mut x.access.authorizer.lock().unwrap(),
        &id,
        scope.as_ref(),
    );
    Ok(Value::Null)
}

fn roots_add(x: &Ctx, n: &mut NodeAdmin, c: &Call) -> R {
    if c.args.is_empty() || c.args.len() > 3 {
        return Err(bad("[root-id, ? root-pq-key, ? scope]"));
    }
    let id = root_arg(c.args.first())?;
    let pq_key = match c.args.get(1) {
        None | Some(Value::Null) => None,
        Some(Value::Bytes(b)) => Some(b.clone()),
        Some(_) => return Err(bad("root-pq-key must be bstr")),
    };
    let scope = scope_arg(c.args.get(2))?;
    // PLANUNG BR10: a scope only for a new root; an existing one stays as it is.
    if !add_node_root(&x.path, &x.access, &x.revocations, n, &id, pq_key, scope)? {
        return Err(bad("root does not match the profile"));
    }
    Ok(Value::Null)
}

/// Trusts a root at run time and in node.json (`admin.roots.add`, own devices EL23):
/// authorizer, `roots/<id>.pq`, revocations. A scope (PLANUNG BR1, ZB1) only for a new root; a
/// known root stays as it is (BR10). `false` if the ID does not match the profile.
pub fn add_node_root(
    path: &Path,
    access: &Access,
    revocations: &Mutex<RevocationStore>,
    n: &mut NodeAdmin,
    id: &[u8],
    pq_key: Option<Vec<u8>>,
    scope: Option<RootScope>,
) -> Result<bool, CallError> {
    let t = root_id_text(id);
    let known = root_ids(&read_config(path)?.roots).contains(&t);
    if !add_root(&mut access.authorizer.lock().unwrap(), id) {
        return Ok(false);
    }
    if !known {
        update_node_json(path, |raw| {
            let mut roots = raw
                .get("roots")
                .and_then(J::as_array)
                .cloned()
                .unwrap_or_default();
            roots.push(match &scope {
                None => J::String(t.clone()),
                Some(s) => serde_json::json!({"id": t, "scope": scope_json(s)}),
            });
            raw.insert("roots".into(), J::Array(roots));
        })?;
        if let Some(s) = &scope {
            set_root_scope(&mut access.authorizer.lock().unwrap(), id, Some(s));
        }
    }
    if let Some(k) = &pq_key {
        let hex: String = id.iter().map(|b| format!("{b:02x}")).collect();
        let file = path
            .parent()
            .unwrap_or(Path::new("."))
            .join("roots")
            .join(format!("{hex}.pq"));
        write_atomic(&file, k).map_err(|e| internal(&e.to_string()))?;
    }
    let ids = add_revocation_root(
        &mut revocations.lock().unwrap(),
        RevocationRootConfig {
            root_id: id.to_vec(),
            root_pq_key: pq_key,
        },
        now_secs(),
    );
    revoke(&mut access.authorizer.lock().unwrap(), &ids);
    if !n.roots.iter().any(|r| r == id) {
        n.roots.push(id.to_vec());
    }
    Ok(true)
}

fn roots_remove(x: &Ctx, n: &mut NodeAdmin, c: &Call) -> R {
    args(c, 1, "[root-id]")?;
    let id = root_arg(c.args.first())?;
    let t = root_id_text(&id);
    if !root_ids(&read_config(&x.path)?.roots).contains(&t) {
        return Err(call_error(CODE_NOT_FOUND, Some("root not in node.json")));
    }
    remove_node_root(&x.path, &x.access, &x.revocations, n, &id)?;
    Ok(Value::Null)
}

/// Stops trusting a root (`admin.roots.remove`, lost device EL25): its tokens go at once.
pub fn remove_node_root(
    path: &Path,
    access: &Access,
    revocations: &Mutex<RevocationStore>,
    n: &mut NodeAdmin,
    id: &[u8],
) -> Result<(), CallError> {
    let t = root_id_text(id);
    update_node_json(path, |raw| {
        let mut roots = raw
            .get("roots")
            .and_then(J::as_array)
            .cloned()
            .unwrap_or_default();
        roots.retain(|r| raw_root_id(r).as_deref() != Some(t.as_str()));
        raw.insert("roots".into(), J::Array(roots));
    })?;
    remove_root(&mut access.authorizer.lock().unwrap(), id);
    remove_revocation_root(&mut revocations.lock().unwrap(), id);
    n.roots.retain(|r| r != id);
    Ok(())
}

fn set_groups(x: &Ctx, n: &mut NodeAdmin, facts: Vec<AccessFact>) -> R {
    save_access(&x.path, &facts)?;
    set_access(&mut x.access.authorizer.lock().unwrap(), &facts);
    n.access = facts;
    Ok(Value::Null)
}

fn groups_set(x: &Ctx, n: &mut NodeAdmin, c: &Call) -> R {
    args(c, 3, "[name, [* method], [* prefix]]")?;
    let g = name_list(&Value::Array(vec![c.args[0].clone()]), "name")?.remove(0);
    let methods = name_list(&c.args[1], "methods")?;
    let prefixes = name_list(&c.args[2], "prefixes")?;
    if methods.is_empty() && prefixes.is_empty() {
        return Err(bad(
            "group without rights; to delete use admin.groups.remove",
        ));
    }
    let mut facts: Vec<AccessFact> = n.access.iter().filter(|f| f.group != g).cloned().collect();
    let fact = |kind: &'static str, value: &String| AccessFact {
        kind,
        group: g.clone(),
        value: value.clone(),
    };
    facts.extend(methods.iter().map(|m| fact("group_right", m)));
    facts.extend(prefixes.iter().map(|p| fact("group_prefix", p)));
    set_groups(x, n, facts)
}

fn groups_remove(x: &Ctx, n: &mut NodeAdmin, c: &Call) -> R {
    args(c, 1, "[name]")?;
    let Some(Value::Text(g)) = c.args.first() else {
        return Err(bad("name must be tstr"));
    };
    if !n.access.iter().any(|f| f.group == *g) {
        return Err(call_error(CODE_NOT_FOUND, Some("group unknown")));
    }
    let facts = n.access.iter().filter(|f| f.group != *g).cloned().collect();
    set_groups(x, n, facts)
}

fn tokens_ls(_: &Ctx, n: &NodeAdmin, c: &Call) -> R {
    args(c, 0, "[]")?;
    let mut refs: Vec<Vec<u8>> = n.held.iter().map(|b| token_ref(&b.token)).collect();
    refs.sort();
    Ok(Value::Array(refs.into_iter().map(Value::Bytes).collect()))
}

fn tokens_put(x: &Ctx, n: &mut NodeAdmin, c: &Call) -> R {
    if c.args.is_empty() || c.args.len() > 2 {
        return Err(bad("[token-text, ? root-id]"));
    }
    let Some(Value::Text(t)) = c.args.first() else {
        return Err(bad("token-text must be tstr"));
    };
    let b = parse_token_text(t).ok_or_else(|| bad("text form of the token invalid"))?;
    if c.args.len() == 2 {
        // a token of a root this node does not trust (PLANUNG EL16)
        let root_id = root_arg(c.args.get(1))?;
        let r = crate::authorizer::check_foreign_token(
            &x.access.authorizer.lock().unwrap(),
            &root_id,
            &x.peer,
            &b,
        );
        if r != AddResult::Ok {
            return Err(bad(&format!("token rejected: {}", r.code())));
        }
        let tref = crate::node::keep_foreign_token(&x.path, n, &root_id, &b)
            .map_err(|e| internal(&e.to_string()))?;
        return Ok(Value::Bytes(tref));
    }
    let r = check_token(&x.access.authorizer.lock().unwrap(), &x.peer, &b);
    if r != AddResult::Ok {
        return Err(bad(&format!("token rejected: {}", r.code())));
    }
    let tref = token_ref(&b.token);
    if !n.held.iter().any(|h| token_ref(&h.token) == tref) {
        save_held(&held_dir(&x.path), &b).map_err(|e| internal(&e.to_string()))?;
        n.held.push(b.clone());
        // Present at once on the open connections, not only on the next one (PLANUNG 4e.6),
        // only where it is among the tokens for that peer (8.7, PLANUNG EL26), and not to strangers (GZ14).
        if let (Some(conns), Ok(rt)) = (&n.conns, tokio::runtime::Handle::try_current()) {
            let chosen = |peer: &crate::identity::PeerId| {
                crate::invites::held_for_in(&x.path, &n.held, peer)
                    .iter()
                    .any(|h| token_ref(&h.token) == tref)
            };
            for conn in conns() {
                if !conn.peer.as_ref().is_some_and(chosen) {
                    continue;
                }
                let b = b.clone();
                rt.spawn(async move {
                    if !crate::rpc::shows_tokens(&conn) {
                        return;
                    }
                    let _ = tokio::time::timeout(
                        std::time::Duration::from_secs(10),
                        crate::rpc::present_tokens(&conn, &[b]),
                    )
                    .await;
                });
            }
        }
    }
    Ok(Value::Bytes(tref))
}

fn tokens_remove(x: &Ctx, n: &mut NodeAdmin, c: &Call) -> R {
    args(c, 1, "[token-ref]")?;
    let Some(Value::Bytes(r)) = c.args.first() else {
        return Err(bad("token-ref must be bstr"));
    };
    if !n.held.iter().any(|h| token_ref(&h.token) == *r) {
        return Err(call_error(CODE_NOT_FOUND, Some("token unknown")));
    }
    crate::node::remove_held(&x.path, n, r);
    Ok(Value::Null)
}

fn revocations_put(x: &Ctx, _: &mut NodeAdmin, c: &Call) -> R {
    args(c, 1, "[entry]")?;
    let Some(Value::Bytes(entry)) = c.args.first() else {
        return Err(bad("entry must be bstr"));
    };
    let (r, rev) = add_revocation(&mut x.revocations.lock().unwrap(), entry, now_secs());
    match (r, rev) {
        (RevocationResult::Ok, Some(rev)) => {
            revoke(
                &mut x.access.authorizer.lock().unwrap(),
                &[rev.revocation_id],
            );
            Ok(Value::Null)
        }
        (RevocationResult::Known, _) => Ok(Value::Null),
        (r, _) => Err(bad(&format!("revocation rejected: {}", r.code()))),
    }
}

fn config_get(x: &Ctx, _: &NodeAdmin, c: &Call) -> R {
    args(c, 0, "[]")?;
    Ok(config_value(&read_config(&x.path)?))
}

fn config_set(x: &Ctx, _: &mut NodeAdmin, c: &Call) -> R {
    args(c, 1, "[{* tstr => any}]")?;
    let Some(Value::Map(m)) = c.args.first() else {
        return Err(bad("argument must be a map"));
    };
    // whoever takes over a node from far away must not delete the traces (LF3)
    let local = |k: &Value| matches!(k, Value::Text(k) if CONFIG_LOCAL_KEYS.contains(&k.as_str()));
    if c.conn.access.is_some() && m.iter().any(|(k, _)| local(k)) {
        audit_conn(&c.conn, "forbidden", "admin.config.set");
        let text = "\"log\" can only be changed at the node itself";
        return Err(call_error(CODE_FORBIDDEN, Some(text)));
    }
    let mut set = Vec::new();
    for (k, v) in m {
        match k {
            Value::Text(k) if CONFIG_SET_KEYS.contains(&k.as_str()) => {
                set.push((k.clone(), json_of(v)?))
            }
            _ => return Err(bad(&format!("\"{k:?}\" cannot be changed here"))),
        }
    }
    let trust = set.iter().any(|(k, _)| k == "trustGroupsFrom");
    let cfg = update_node_json(&x.path, |raw| {
        for (k, v) in set {
            match (k.as_str(), v) {
                // limits, invite and log: the given keys change, the others stay (invite since BA8)
                ("limits" | "invite" | "log", J::Object(lm)) => {
                    let mut merged = raw
                        .get(&k)
                        .and_then(J::as_object)
                        .cloned()
                        .unwrap_or_default();
                    merged.extend(lm);
                    raw.insert(k, J::Object(merged));
                }
                (_, v) => {
                    raw.insert(k, v);
                }
            }
        }
    })?;
    // trustGroupsFrom takes effect at once (PLANUNG GZ6), the other keys after a restart.
    if trust {
        set_trust_groups_from(
            &x.access,
            cfg.trust_groups_from
                .as_ref()
                .map(|t| t.iter().filter_map(|r| parse_root_id_text(r)).collect()),
        );
    }
    Ok(Value::Null)
}

enum Op {
    Read(fn(&Ctx, &NodeAdmin, &Call) -> R),
    Write(fn(&Ctx, &mut NodeAdmin, &Call) -> R),
}

fn method(name: &str, id: u64, x: &Arc<Ctx>, op: Op) -> ServiceMethod {
    let x = x.clone();
    let op = Arc::new(op);
    ServiceMethod {
        name: name.into(),
        id,
        handler: handler(move |c: Call| {
            let (x, op) = (x.clone(), op.clone());
            async move {
                // One writer at a time: NodeAdmin holds the lock for the whole change.
                let mut n = x.admin.lock().unwrap();
                match *op {
                    Op::Read(f) => f(&x, &n, &c),
                    Op::Write(f) => f(&x, &mut n, &c),
                }
            }
        }),
        describe: crate::schema::admin_describe(name),
    }
}

/// The writing methods of the admin API for a node from `node.json`.
pub fn admin_write_methods(n: &NodeSetup, ids: AdminWriteIds) -> Vec<ServiceMethod> {
    let x = Arc::new(Ctx {
        path: n.path.clone(),
        peer: n.identity.peer_id.0.clone(),
        access: n.access.clone(),
        revocations: n.revocations.clone(),
        admin: n.admin.clone(),
    });
    vec![
        method("admin.roots.ls", ids.roots_ls, &x, Op::Read(roots_ls)),
        method("admin.roots.add", ids.roots_add, &x, Op::Write(roots_add)),
        method("admin.roots.info", ids.roots_info, &x, Op::Read(roots_info)),
        method(
            "admin.roots.scope",
            ids.roots_scope,
            &x,
            Op::Write(roots_scope),
        ),
        method(
            "admin.roots.remove",
            ids.roots_remove,
            &x,
            Op::Write(roots_remove),
        ),
        method(
            "admin.groups.ls",
            ids.groups_ls,
            &x,
            Op::Read(|_, n, c| {
                args(c, 0, "[]")?;
                Ok(groups_value(&n.access))
            }),
        ),
        method(
            "admin.groups.set",
            ids.groups_set,
            &x,
            Op::Write(groups_set),
        ),
        method(
            "admin.groups.remove",
            ids.groups_remove,
            &x,
            Op::Write(groups_remove),
        ),
        method("admin.tokens.ls", ids.tokens_ls, &x, Op::Read(tokens_ls)),
        method(
            "admin.tokens.put",
            ids.tokens_put,
            &x,
            Op::Write(tokens_put),
        ),
        method(
            "admin.tokens.remove",
            ids.tokens_remove,
            &x,
            Op::Write(tokens_remove),
        ),
        method(
            "admin.revocations.put",
            ids.revocations_put,
            &x,
            Op::Write(revocations_put),
        ),
        method("admin.config.get", ids.config_get, &x, Op::Read(config_get)),
        method(
            "admin.config.set",
            ids.config_set,
            &x,
            Op::Write(config_set),
        ),
    ]
}
