//! Admin-API, schreibender Teil (SPEC 11.1, PLANUNG 3b.2): Änderungen gehen sofort in den
//! Authorizer und atomar in `node.json` bzw. `access.datalog`. `admin.roots.*` und
//! `admin.config.set` stehen unter dem Übernahme-Schutz (Authorizer: `adminRemote`, nur
//! `right("…")`). Gleich wie `adminWriteMethods` in js/src/admin.ts und Go.

use crate::access::Access;
use crate::authorizer::{
    AddResult, add_root, check_token, remove_root, revoke, set_access, token_ref,
};
use crate::cbor::Value;
use crate::config::{AccessFact, LIMITS, NodeConfigFile, access_code, check_node_config, is_name};
use crate::node::{NodeAdmin, NodeSetup, held_dir, save_held, write_atomic};
use crate::revocations::{
    RevocationResult, RevocationRootConfig, RevocationStore, add_revocation, add_revocation_root,
    remove_revocation_root,
};
use crate::roots::{parse_root_id, parse_root_id_text, parse_token_text, root_id_text};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_INTERNAL, CODE_NOT_FOUND, Call, CallError, ServiceMethod, call_error,
    handler,
};
use serde_json::{Map, Value as J};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// IDs der schreibenden Methoden (und `admin.config.get`).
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
}

/// Die IDs, wenn der Aufrufer keine anderen wählt (wie in TS und Go).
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
};

/// Schlüssel, die `admin.config.set` ändern darf.
pub const CONFIG_SET_KEYS: [&str; 5] = ["mode", "listen", "limits", "metadata", "adminRemote"];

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

fn read_raw(path: &Path) -> Result<J, CallError> {
    let data = std::fs::read(path).map_err(|_| internal("node.json nicht lesbar"))?;
    serde_json::from_slice(&data).map_err(|_| internal("node.json ungültig"))
}

fn read_config(path: &Path) -> Result<NodeConfigFile, CallError> {
    check_node_config(&read_raw(path)?).map_err(|_| internal("node.json ungültig"))
}

/// Ändert `node.json`: liest die Datei, wendet `f` an, prüft nach 11.4 und schreibt über
/// eine temporäre Datei (Tabulator-Einrückung).
pub fn update_node_json(
    path: &Path,
    f: impl FnOnce(&mut Map<String, J>),
) -> Result<NodeConfigFile, CallError> {
    let mut raw = read_raw(path)?;
    let Some(obj) = raw.as_object_mut() else {
        return Err(internal("node.json ungültig"));
    };
    f(obj);
    let cfg = check_node_config(&raw).map_err(|issues| {
        let msgs: Vec<String> = issues
            .iter()
            .map(|x| format!("{}: {}", x.path, x.message))
            .collect();
        bad(&msgs.join("; "))
    })?;
    // Zwei Leerzeichen je Stufe → Tabulator (JSON-Strings enthalten keine Zeilenumbrüche).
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

/// Ergebnis von `admin.config.get`: die Einstellungen mit allen Standardwerten.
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
            Value::Array(c.roots.iter().map(|x| text(x)).collect()),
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
        (text("mdns"), Value::Bool(c.mdns)),
        (
            text("pkarr"),
            Value::Array(c.pkarr.iter().map(|x| text(x)).collect()),
        ),
    ])
}

/// Gruppen für `admin.groups.ls`: `[name, [* methode], [* präfix]]` nach Namen.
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
    let err = || bad(&format!("{what}: Liste von Namen"));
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

/// Schreibt `access.datalog`; ohne Eintrag in `node.json` wird er angelegt.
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

/// Macht aus einem CBOR-Wert einen JSON-Wert für `node.json`.
fn json_of(v: &Value) -> Result<J, CallError> {
    Ok(match v {
        Value::Null => J::Null,
        Value::Bool(b) => J::Bool(*b),
        Value::Int(n) => {
            let n = i64::try_from(*n).map_err(|_| bad("Zahl zu groß"))?;
            J::from(n)
        }
        Value::Text(s) => J::String(s.clone()),
        Value::Array(a) => J::Array(a.iter().map(json_of).collect::<Result<_, _>>()?),
        Value::Map(m) => {
            let mut out = Map::new();
            for (k, x) in m {
                let Value::Text(k) = k else {
                    return Err(bad("Maps nur mit Text-Schlüsseln"));
                };
                out.insert(k.clone(), json_of(x)?);
            }
            J::Object(out)
        }
        Value::Bytes(_) => return Err(bad("Bytes sind nicht erlaubt")),
        Value::Float(_) => return Err(bad("Kommazahlen sind nicht erlaubt")),
    })
}

fn root_arg(v: Option<&Value>) -> Result<Vec<u8>, CallError> {
    match v {
        Some(Value::Bytes(b)) => parse_root_id(b).ok_or_else(|| bad("keine gültige Root-ID")),
        _ => Err(bad("root-id muss bstr sein")),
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
            .filter_map(|t| parse_root_id_text(t).map(Value::Bytes))
            .collect(),
    ))
}

fn roots_add(x: &Ctx, n: &mut NodeAdmin, c: &Call) -> R {
    if c.args.is_empty() || c.args.len() > 2 {
        return Err(bad("[root-id, ? root-pq-key]"));
    }
    let id = root_arg(c.args.first())?;
    let pq_key = match c.args.get(1) {
        None => None,
        Some(Value::Bytes(b)) => Some(b.clone()),
        Some(_) => return Err(bad("root-pq-key muss bstr sein")),
    };
    if !add_root(&mut x.access.authorizer.lock().unwrap(), &id) {
        return Err(bad("Root passt nicht zum Profil"));
    }
    let t = root_id_text(&id);
    update_node_json(&x.path, |raw| {
        let mut roots = raw
            .get("roots")
            .and_then(J::as_array)
            .cloned()
            .unwrap_or_default();
        if !roots
            .iter()
            .any(|r| r.as_str().map(str::to_ascii_lowercase) == Some(t.clone()))
        {
            roots.push(J::String(t.clone()));
        }
        raw.insert("roots".into(), J::Array(roots));
    })?;
    if let Some(k) = &pq_key {
        let hex: String = id.iter().map(|b| format!("{b:02x}")).collect();
        let file = x
            .path
            .parent()
            .unwrap_or(Path::new("."))
            .join("roots")
            .join(format!("{hex}.pq"));
        write_atomic(&file, k).map_err(|e| internal(&e.to_string()))?;
    }
    let ids = add_revocation_root(
        &mut x.revocations.lock().unwrap(),
        RevocationRootConfig {
            root_id: id.clone(),
            root_pq_key: pq_key,
        },
        now_secs(),
    );
    revoke(&mut x.access.authorizer.lock().unwrap(), &ids);
    if !n.roots.contains(&id) {
        n.roots.push(id);
    }
    Ok(Value::Null)
}

fn roots_remove(x: &Ctx, n: &mut NodeAdmin, c: &Call) -> R {
    args(c, 1, "[root-id]")?;
    let id = root_arg(c.args.first())?;
    let t = root_id_text(&id);
    if !read_config(&x.path)?.roots.contains(&t) {
        return Err(call_error(CODE_NOT_FOUND, Some("Root nicht in node.json")));
    }
    update_node_json(&x.path, |raw| {
        let mut roots = raw
            .get("roots")
            .and_then(J::as_array)
            .cloned()
            .unwrap_or_default();
        roots.retain(|r| r.as_str().map(str::to_ascii_lowercase) != Some(t.clone()));
        raw.insert("roots".into(), J::Array(roots));
    })?;
    remove_root(&mut x.access.authorizer.lock().unwrap(), &id);
    remove_revocation_root(&mut x.revocations.lock().unwrap(), &id);
    n.roots.retain(|r| *r != id);
    Ok(Value::Null)
}

fn set_groups(x: &Ctx, n: &mut NodeAdmin, facts: Vec<AccessFact>) -> R {
    save_access(&x.path, &facts)?;
    set_access(&mut x.access.authorizer.lock().unwrap(), &facts);
    n.access = facts;
    Ok(Value::Null)
}

fn groups_set(x: &Ctx, n: &mut NodeAdmin, c: &Call) -> R {
    args(c, 3, "[name, [* methode], [* präfix]]")?;
    let g = name_list(&Value::Array(vec![c.args[0].clone()]), "name")?.remove(0);
    let methods = name_list(&c.args[1], "Methoden")?;
    let prefixes = name_list(&c.args[2], "Präfixe")?;
    if methods.is_empty() && prefixes.is_empty() {
        return Err(bad("Gruppe ohne Rechte; zum Löschen admin.groups.remove"));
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
        return Err(bad("name muss tstr sein"));
    };
    if !n.access.iter().any(|f| f.group == *g) {
        return Err(call_error(CODE_NOT_FOUND, Some("Gruppe unbekannt")));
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
    args(c, 1, "[token-text]")?;
    let Some(Value::Text(t)) = c.args.first() else {
        return Err(bad("token-text muss tstr sein"));
    };
    let b = parse_token_text(t).ok_or_else(|| bad("Textform des Tokens ungültig"))?;
    let r = check_token(&x.access.authorizer.lock().unwrap(), &x.peer, &b);
    if r != AddResult::Ok {
        return Err(bad(&format!("Token abgelehnt: {}", r.code())));
    }
    let tref = token_ref(&b.token);
    if !n.held.iter().any(|h| token_ref(&h.token) == tref) {
        save_held(&held_dir(&x.path), &b).map_err(|e| internal(&e.to_string()))?;
        n.held.push(b);
    }
    Ok(Value::Bytes(tref))
}

fn tokens_remove(x: &Ctx, n: &mut NodeAdmin, c: &Call) -> R {
    args(c, 1, "[token-ref]")?;
    let Some(Value::Bytes(r)) = c.args.first() else {
        return Err(bad("token-ref muss bstr sein"));
    };
    let Some(i) = n.held.iter().position(|h| token_ref(&h.token) == *r) else {
        return Err(call_error(CODE_NOT_FOUND, Some("Token unbekannt")));
    };
    n.held.remove(i);
    let hex: String = r.iter().map(|b| format!("{b:02x}")).collect();
    let _ = std::fs::remove_file(held_dir(&x.path).join(hex));
    Ok(Value::Null)
}

fn revocations_put(x: &Ctx, _: &mut NodeAdmin, c: &Call) -> R {
    args(c, 1, "[eintrag]")?;
    let Some(Value::Bytes(entry)) = c.args.first() else {
        return Err(bad("eintrag muss bstr sein"));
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
        (r, _) => Err(bad(&format!("Widerruf abgelehnt: {}", r.code()))),
    }
}

fn config_get(x: &Ctx, _: &NodeAdmin, c: &Call) -> R {
    args(c, 0, "[]")?;
    Ok(config_value(&read_config(&x.path)?))
}

fn config_set(x: &Ctx, _: &mut NodeAdmin, c: &Call) -> R {
    args(c, 1, "[{* tstr => any}]")?;
    let Some(Value::Map(m)) = c.args.first() else {
        return Err(bad("Argument muss eine Map sein"));
    };
    let mut set = Vec::new();
    for (k, v) in m {
        match k {
            Value::Text(k) if CONFIG_SET_KEYS.contains(&k.as_str()) => {
                set.push((k.clone(), json_of(v)?))
            }
            _ => return Err(bad(&format!("„{k:?}“ lässt sich hier nicht ändern"))),
        }
    }
    update_node_json(&x.path, |raw| {
        for (k, v) in set {
            match (k.as_str(), v) {
                ("limits", J::Object(lm)) => {
                    let mut merged = raw
                        .get("limits")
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
                // Ein Schreiber zur Zeit: NodeAdmin hält die Sperre über die ganze Änderung.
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

/// Die schreibenden Methoden der Admin-API für einen Knoten aus `node.json`.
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
