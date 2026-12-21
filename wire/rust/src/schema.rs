//! Argument-Schemas (SPEC 7.2, 9.3, PLANUNG 3b.4): prüft einen Wert gegen ein Schema und
//! meldet den ersten Verstoß mit Pfad und Grund. Gleich wie js/src/schema.ts, geprüft mit
//! vectors/schema.json.
//!
//! Reihenfolge: an jeder Stelle erst der Typ, dann `enum`, dann `min`/`max`, dann die
//! Kinder. Arrays und Tupel nach Index; Maps und Structs nach ihren Schlüsseln in der
//! Reihenfolge von W5 (bytewise nach der CBOR-Codierung), bei Structs die Schlüssel aus
//! Schema und Wert zusammen. Gründe: `type`, `enum`, `min`, `max`, `missing`, `unknown`.

use crate::cbor::{Value, encode_value};
use crate::identity::parse_peer_id;

/// Ein Schritt im Pfad: Index (Array, Tupel) oder Schlüssel (Map, Struct).
#[derive(Clone, Debug, PartialEq)]
pub enum PathStep {
    Index(usize),
    Key(Value),
}

/// Der erste Verstoß: Pfad und Grund.
#[derive(Clone, Debug, PartialEq)]
pub struct SchemaError {
    pub path: Vec<PathStep>,
    pub reason: &'static str,
}

fn get<'a>(s: &'a Value, k: &str) -> Option<&'a Value> {
    match s {
        Value::Map(m) => m
            .iter()
            .find(|(x, _)| matches!(x, Value::Text(t) if t == k))
            .map(|(_, v)| v),
        _ => None,
    }
}

fn enc(v: &Value) -> Vec<u8> {
    encode_value(v).unwrap_or_default()
}

/// Einträge einer Map in der Reihenfolge von W5.
fn w5(m: &[(Value, Value)]) -> Vec<&(Value, Value)> {
    let mut e: Vec<_> = m.iter().collect();
    e.sort_by_key(|(k, _)| enc(k));
    e
}

/// Zahl als f64 bzw. i128 zum Vergleichen; NaN erfüllt keine Grenze.
#[derive(Clone, Copy)]
enum Num {
    Int(i128),
    Float(f64),
}

fn num(v: &Value) -> Option<Num> {
    match v {
        Value::Int(i) => Some(Num::Int(*i)),
        Value::Float(f) => Some(Num::Float(*f)),
        _ => None,
    }
}

/// a < b, a > b genau (Ganzzahlen bis 2^64 sind in i128 exakt; gemischt über f64 mit
/// Korrektur für große Werte).
fn cmp(a: Num, b: Num) -> Option<std::cmp::Ordering> {
    match (a, b) {
        (Num::Int(x), Num::Int(y)) => Some(x.cmp(&y)),
        (Num::Float(x), Num::Float(y)) => x.partial_cmp(&y),
        (Num::Int(x), Num::Float(y)) => cmp_int_float(x, y),
        (Num::Float(x), Num::Int(y)) => cmp_int_float(y, x).map(|o| o.reverse()),
    }
}

fn cmp_int_float(i: i128, f: f64) -> Option<std::cmp::Ordering> {
    if f.is_nan() {
        return None;
    }
    if f >= 1.8446744073709552e19 * 2.0 {
        return Some(std::cmp::Ordering::Less);
    }
    if f <= -1.8446744073709552e19 * 2.0 {
        return Some(std::cmp::Ordering::Greater);
    }
    let t = f.trunc();
    match i.cmp(&(t as i128)) {
        std::cmp::Ordering::Equal if f > t => Some(std::cmp::Ordering::Less),
        std::cmp::Ordering::Equal if f < t => Some(std::cmp::Ordering::Greater),
        o => Some(o),
    }
}

fn type_ok(t: &str, v: &Value) -> bool {
    match t {
        "any" | "enum" => true,
        "str" => matches!(v, Value::Text(_)),
        "bytes" => matches!(v, Value::Bytes(_)),
        "int" => matches!(v, Value::Int(_)),
        "uint" => matches!(v, Value::Int(i) if *i >= 0),
        "float" => matches!(v, Value::Int(_) | Value::Float(_)),
        "bool" => matches!(v, Value::Bool(_)),
        "null" => matches!(v, Value::Null),
        "array" | "tuple" => matches!(v, Value::Array(_)),
        "map" => matches!(v, Value::Map(_)),
        "struct" => {
            matches!(v, Value::Map(m) if m.iter().all(|(k, _)| matches!(k, Value::Text(_))))
        }
        "peer-id" => matches!(v, Value::Bytes(b) if parse_peer_id(b).is_ok()),
        _ => false, // unbekannter Typ: nichts passt
    }
}

/// Länge bzw. Wert, an dem `min`/`max` gemessen werden.
fn measure(t: &str, v: &Value) -> Option<Num> {
    let len = |n: usize| Some(Num::Int(n as i128));
    match (t, v) {
        ("str", Value::Text(s)) => len(s.len()), // UTF-8-Bytes
        ("bytes" | "peer-id", Value::Bytes(b)) => len(b.len()),
        ("array", Value::Array(a)) => len(a.len()),
        ("map" | "struct", Value::Map(m)) => len(m.len()),
        ("int" | "uint" | "float", _) => num(v),
        _ => None,
    }
}

fn err(path: &[PathStep], reason: &'static str) -> Option<SchemaError> {
    Some(SchemaError {
        path: path.to_vec(),
        reason,
    })
}

fn with(path: &[PathStep], s: PathStep) -> Vec<PathStep> {
    let mut p = path.to_vec();
    p.push(s);
    p
}

fn opt(s: &Value) -> bool {
    matches!(get(s, "opt"), Some(Value::Bool(true)))
}

/// Erster Verstoß von `v` gegen `schema`, sonst `None`.
pub fn check_schema(schema: &Value, v: &Value) -> Option<SchemaError> {
    check_at(schema, v, &[])
}

fn check_at(schema: &Value, v: &Value, path: &[PathStep]) -> Option<SchemaError> {
    let Some(Value::Text(t)) = get(schema, "t") else {
        return err(path, "type");
    };
    let t = t.as_str();
    if !type_ok(t, v) {
        return err(path, "type");
    }
    if let Some(Value::Array(list)) = get(schema, "enum") {
        let x = enc(v);
        if !list.iter().any(|e| enc(e) == x) {
            return err(path, "enum");
        }
    }
    if let Some(n) = measure(t, v) {
        if let Some(m) = get(schema, "min").and_then(num)
            && cmp(n, m).is_none_or(|o| o.is_lt())
        {
            return err(path, "min");
        }
        if let Some(m) = get(schema, "max").and_then(num)
            && cmp(n, m).is_none_or(|o| o.is_gt())
        {
            return err(path, "max");
        }
    }
    match (t, v) {
        ("array", Value::Array(a)) => {
            if let Some(items) = get(schema, "items") {
                for (i, x) in a.iter().enumerate() {
                    if let Some(e) = check_at(items, x, &with(path, PathStep::Index(i))) {
                        return Some(e);
                    }
                }
            }
        }
        ("tuple", Value::Array(a)) => {
            let elems: &[Value] = match get(schema, "elems") {
                Some(Value::Array(e)) => e,
                _ => &[],
            };
            for i in 0..a.len().max(elems.len()) {
                let p = with(path, PathStep::Index(i));
                if i >= elems.len() {
                    return err(&p, "unknown");
                }
                match a.get(i) {
                    None if opt(&elems[i]) => {}
                    None => return err(&p, "missing"),
                    Some(x) => {
                        if let Some(e) = check_at(&elems[i], x, &p) {
                            return Some(e);
                        }
                    }
                }
            }
        }
        ("map", Value::Map(m)) => {
            if let Some(values) = get(schema, "values") {
                for (k, x) in w5(m) {
                    if let Some(e) = check_at(values, x, &with(path, PathStep::Key(k.clone()))) {
                        return Some(e);
                    }
                }
            }
        }
        ("struct", Value::Map(m)) => {
            let fields: &[(Value, Value)] = match get(schema, "fields") {
                Some(Value::Map(f)) => f,
                _ => &[],
            };
            let mut keys: Vec<&Value> = fields.iter().chain(m.iter()).map(|(k, _)| k).collect();
            keys.sort_by_key(|k| enc(k));
            keys.dedup_by_key(|k| enc(k));
            let find = |l: &'_ [(Value, Value)], k: &Value| {
                l.iter().find(|(x, _)| x == k).map(|(_, v)| v.clone())
            };
            for k in keys {
                let p = with(path, PathStep::Key(k.clone()));
                match (find(fields, k), find(m, k)) {
                    (None, _) => return err(&p, "unknown"),
                    (Some(f), None) if opt(&f) => {}
                    (Some(_), None) => return err(&p, "missing"),
                    (Some(f), Some(x)) => {
                        if let Some(e) = check_at(&f, &x, &p) {
                            return Some(e);
                        }
                    }
                }
            }
        }
        _ => {}
    }
    None
}

/// Pfad als Text: `args[0].limits` (Index in Klammern, Schlüssel mit Punkt).
pub fn schema_path_text(root: &str, path: &[PathStep]) -> String {
    let mut s = root.to_string();
    for p in path {
        match p {
            PathStep::Index(i) => s.push_str(&format!("[{i}]")),
            PathStep::Key(Value::Text(t)) => s.push_str(&format!(".{t}")),
            PathStep::Key(Value::Int(i)) => s.push_str(&format!("[{i}]")),
            PathStep::Key(_) => s.push_str("[?]"),
        }
    }
    s
}

/// Meldung für `ERROR 400` (9.3): `args[0].x: unknown`.
pub fn schema_message(e: &SchemaError) -> String {
    format!("{}: {}", schema_path_text("args", &e.path), e.reason)
}

const SCHEMA_TYPES: [&str; 14] = [
    "str", "bytes", "int", "uint", "float", "bool", "null", "any", "array", "map", "struct",
    "tuple", "enum", "peer-id",
];

/// Fehler im Schema selbst (7.2), der erste in dieser Reihenfolge: kein Map (`schema`), `t`
/// fehlt oder unbekannt (`t`), dann die Schlüssel nach W5: unbekannt oder für diesen Typ
/// nicht erlaubt (`key`), falscher Wert (`value`), Kind-Schemas rekursiv, im Tupel ein
/// Pflichtelement nach einem optionalen (`opt`); zuletzt `enum` ohne Liste (`missing`).
/// Gleich wie `schemaFault` in js/src/schema.ts.
pub fn schema_fault(schema: &Value) -> Option<SchemaError> {
    fault_at(schema, &[])
}

fn key(k: &str) -> PathStep {
    PathStep::Key(Value::Text(k.into()))
}

fn fault_at(schema: &Value, path: &[PathStep]) -> Option<SchemaError> {
    let Value::Map(m) = schema else {
        return err(path, "schema");
    };
    let t = match get(schema, "t") {
        Some(Value::Text(t)) if SCHEMA_TYPES.contains(&t.as_str()) => t.as_str(),
        _ => return err(&with(path, key("t")), "t"),
    };
    for (k, v) in w5(m) {
        let Value::Text(k) = k else {
            return err(path, "key");
        };
        let p = with(path, key(k));
        match k.as_str() {
            "t" => {}
            "opt" if !matches!(v, Value::Bool(_)) => return err(&p, "value"),
            "min" | "max" if num(v).is_none() => return err(&p, "value"),
            "desc" if !matches!(v, Value::Text(_)) => return err(&p, "value"),
            "enum" if !matches!(v, Value::Array(_)) => return err(&p, "value"),
            "opt" | "min" | "max" | "desc" | "enum" => {}
            "items" | "values" => {
                let want = if k == "items" { "array" } else { "map" };
                if t != want {
                    return err(&p, "key");
                }
                if let Some(f) = fault_at(v, &p) {
                    return Some(f);
                }
            }
            "fields" => {
                if t != "struct" {
                    return err(&p, "key");
                }
                let Value::Map(fm) = v else {
                    return err(&p, "value");
                };
                for (fk, fv) in w5(fm) {
                    let Value::Text(fk) = fk else {
                        return err(&p, "value");
                    };
                    if let Some(f) = fault_at(fv, &with(&p, key(fk))) {
                        return Some(f);
                    }
                }
            }
            "elems" => {
                if t != "tuple" {
                    return err(&p, "key");
                }
                let Value::Array(list) = v else {
                    return err(&p, "value");
                };
                let mut seen_opt = false;
                for (i, el) in list.iter().enumerate() {
                    let q = with(&p, PathStep::Index(i));
                    if let Some(f) = fault_at(el, &q) {
                        return Some(f);
                    }
                    if opt(el) {
                        seen_opt = true;
                    } else if seen_opt {
                        return err(&q, "opt");
                    }
                }
            }
            _ => return err(&p, "key"),
        }
    }
    if t == "enum" && get(schema, "enum").is_none() {
        return err(&with(path, key("enum")), "missing");
    }
    None
}

/// Prüft die Beschreibung einer Methode für `$describe` (7.2): `args` (ein Tupel), `item`,
/// `input` und `result` müssen gültige Schemas sein. Ergebnis: der erste Fehler als Text,
/// z. B. `args.elems[1]: opt`.
pub fn describe_fault(d: &Value) -> Option<String> {
    if !matches!(d, Value::Map(_)) {
        return Some("beschreibung: schema".into());
    }
    for k in ["args", "item", "input", "result"] {
        let Some(s) = get(d, k) else { continue };
        if let Some(f) = schema_fault(s) {
            return Some(format!("{}: {}", schema_path_text(k, &f.path), f.reason));
        }
        if k == "args" && !matches!(get(s, "t"), Some(Value::Text(t)) if t == "tuple") {
            return Some("args.t: t".into());
        }
    }
    None
}

/// JSON (z. B. ein Schema) als Wert: Zahlen ohne Bruchteil werden Ganzzahlen (W3).
pub fn json_value(j: &serde_json::Value) -> Value {
    use serde_json::Value as J;
    match j {
        J::Null => Value::Null,
        J::Bool(b) => Value::Bool(*b),
        J::Number(n) => match (n.as_u64(), n.as_i64()) {
            (Some(u), _) => Value::Int(u as i128),
            (_, Some(i)) => Value::Int(i as i128),
            _ => {
                let f = n.as_f64().unwrap_or(f64::NAN);
                if f.fract() == 0.0 && f.abs() < 9.2e18 && !(f == 0.0 && f.is_sign_negative()) {
                    Value::Int(f as i128)
                } else {
                    Value::Float(f)
                }
            }
        },
        J::String(s) => Value::Text(s.clone()),
        J::Array(a) => Value::Array(a.iter().map(json_value).collect()),
        J::Object(o) => Value::Map(
            o.iter()
                .map(|(k, v)| (Value::Text(k.clone()), json_value(v)))
                .collect(),
        ),
    }
}

/// Beschreibungen und Schemas der Admin-API für `$describe` (SPEC 7.2, 11.1); gleich wie
/// `ADMIN_DESCRIBE` in js/src/admin.ts (vectors/schema.json).
pub fn admin_describe(name: &str) -> Option<Value> {
    use serde_json::json;
    let bytes = |d: &str| json!({"t": "bytes", "desc": d});
    let str_ = |d: &str| json!({"t": "str", "desc": d});
    let strs = |d: &str| json!({"t": "array", "items": {"t": "str"}, "desc": d});
    let tuple = |e: Vec<serde_json::Value>| json!({"t": "tuple", "elems": e});
    let nul = json!({"t": "null"});
    let d = match name {
        "admin.status" => {
            json!({"desc": "Zustand des Knotens", "args": tuple(vec![]), "result": {"t": "map"}})
        }
        "admin.peers" => json!({"desc": "Verbindungen; mit live folgen neue und beendete",
            "args": tuple(vec![json!({"t": "bool", "desc": "live"})]),
            "item": {"t": "map"}, "result": {"t": "uint"}}),
        "admin.log" => {
            json!({"desc": "Audit-Log ab since (Zeit in ms); mit live folgen neue Einträge",
            "args": tuple(vec![json!({"t": "uint", "desc": "since"}), json!({"t": "bool", "desc": "live"})]),
            "item": {"t": "array"}, "result": {"t": "uint"}})
        }
        "admin.roots.ls" => json!({"desc": "Roots aus node.json", "args": tuple(vec![]),
            "result": {"t": "array", "items": {"t": "bytes"}}}),
        "admin.roots.add" => json!({"desc": "Root hinzufügen",
            "args": tuple(vec![bytes("root-id"), json!({"t": "bytes", "opt": true, "desc": "root-pq-key"})]),
            "result": nul}),
        "admin.roots.remove" => {
            json!({"desc": "Root entfernen", "args": tuple(vec![bytes("root-id")]), "result": nul})
        }
        "admin.groups.ls" => {
            json!({"desc": "Gruppen mit Methoden und Präfixen", "args": tuple(vec![]),
            "result": {"t": "array", "items": tuple(vec![json!({"t": "str"}),
                json!({"t": "array", "items": {"t": "str"}}), json!({"t": "array", "items": {"t": "str"}})])}})
        }
        "admin.groups.set" => json!({"desc": "Gruppe setzen (ersetzt sie ganz)",
            "args": tuple(vec![str_("name"), strs("methoden"), strs("präfixe")]), "result": nul}),
        "admin.groups.remove" => {
            json!({"desc": "Gruppe entfernen", "args": tuple(vec![str_("name")]), "result": nul})
        }
        "admin.tokens.ls" => json!({"desc": "eigene Tokens (token-refs)", "args": tuple(vec![]),
            "result": {"t": "array", "items": {"t": "bytes"}}}),
        "admin.tokens.put" => json!({"desc": "eigenes Token in Textform hinzufügen",
            "args": tuple(vec![str_("token-text")]), "result": {"t": "bytes"}}),
        "admin.tokens.remove" => json!({"desc": "eigenes Token entfernen",
            "args": tuple(vec![bytes("token-ref")]), "result": nul}),
        "admin.revocations.put" => json!({"desc": "Widerruf eintragen",
            "args": tuple(vec![bytes("eintrag")]), "result": nul}),
        "admin.privacy.export" => {
            json!({"desc": "Auskunft: alles, was der Knoten zu dieser Peer-ID speichert",
            "args": tuple(vec![bytes("peer-id")]), "result": {"t": "map"}})
        }
        "admin.privacy.delete" => {
            json!({"desc": "Löschung: was gelöscht wurde und was bis zum Ende der Frist bleibt",
            "args": tuple(vec![bytes("peer-id")]), "result": {"t": "map"}})
        }
        "admin.config.get" => json!({"desc": "Einstellungen aus node.json mit Standardwerten",
            "args": tuple(vec![]), "result": {"t": "map"}}),
        "admin.config.set" => json!({"desc": "Einstellungen ändern; wirkt nach dem Neustart",
            "args": tuple(vec![json!({"t": "struct", "fields": {
                "mode": {"t": "enum", "enum": ["open", "closed"], "opt": true},
                "listen": {"t": "array", "items": {"t": "str"}, "opt": true},
                "limits": {"t": "map", "values": {"t": "uint"}, "opt": true},
                "metadata": {"t": "uint", "opt": true},
                "adminRemote": {"t": "bool", "opt": true}}})]),
            "result": nul}),
        _ => return None,
    };
    Some(json_value(&d))
}
