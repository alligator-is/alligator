//! Argument schemas (SPEC 7.2, 9.3, PLANUNG 3b.4): checks a value against a schema and
//! reports the first violation with path and reason. Same as js/src/schema.ts, checked with
//! vectors/schema.json.
//!
//! Order: at each position first the type, then `enum`, then `min`/`max`, then the
//! children. Arrays and tuples by index; maps and structs by their keys in the
//! order of W5 (bytewise by CBOR encoding), for structs the keys of
//! schema and value together. Reasons: `type`, `enum`, `min`, `max`, `missing`, `unknown`, and
//! `work` when a check takes more than [`MAX_SCHEMA_STEPS`].

use crate::cbor::{Value, encode_value};
use crate::describe_text::is_lang;
use crate::identity::parse_peer_id;
use std::collections::{BTreeMap, HashMap, HashSet};

/// A step in the path: index (array, tuple) or key (map, struct).
#[derive(Clone, Debug, PartialEq)]
pub enum PathStep {
    Index(usize),
    Key(Value),
}

/// The first violation: path and reason.
#[derive(Clone, Debug, PartialEq)]
pub struct SchemaError {
    pub path: Vec<PathStep>,
    pub reason: &'static str,
}

pub(crate) fn get<'a>(s: &'a Value, k: &str) -> Option<&'a Value> {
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

/// Entries of a map in W5 order.
fn w5(m: &[(Value, Value)]) -> Vec<&(Value, Value)> {
    let mut e: Vec<_> = m.iter().collect();
    e.sort_by_cached_key(|(k, _)| enc(k));
    e
}

/// Number as f64 or i128 for comparison; NaN satisfies no limit.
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

/// a < b, a > b exactly (integers up to 2^64 are exact in i128; mixed via f64 with
/// a correction for large values).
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
        _ => false, // unknown type: nothing matches
    }
}

/// Length or value against which `min`/`max` are measured.
fn measure(t: &str, v: &Value) -> Option<Num> {
    let len = |n: usize| Some(Num::Int(n as i128));
    match (t, v) {
        ("str", Value::Text(s)) => len(s.len()), // UTF-8 bytes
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

/// Most steps of one check (9.2). With `validate` the other side chooses the schema and the value,
/// and many forms of a `union` times many elements would hold up the program for a long time.
pub const MAX_SCHEMA_STEPS: usize = 1_000_000;

/// One check: the steps so far, and the values of each `enum` as encoded bytes, for a quick look-up.
#[derive(Default)]
struct Check {
    steps: usize,
    enums: HashMap<*const Value, HashSet<Vec<u8>>>,
}

/// Does the schema have no `enum`, or is `v` in it? Every 64 bytes of `v` cost a step.
fn in_enum(c: &mut Check, schema: &Value, v: &Value) -> bool {
    let Some(Value::Array(list)) = get(schema, "enum") else {
        return true;
    };
    let known = c
        .enums
        .entry(list.as_ptr())
        .or_insert_with(|| list.iter().map(enc).collect());
    let x = enc(v);
    c.steps += x.len() / 64;
    known.contains(&x)
}

/// Entries of a map, 0 for anything else.
fn entries(v: &Value) -> usize {
    match v {
        Value::Map(m) => m.len(),
        _ => 0,
    }
}

/// First violation of `schema` by `v`, otherwise `None`. Reason `work`: more than
/// [`MAX_SCHEMA_STEPS`] steps.
pub fn check_schema(schema: &Value, v: &Value) -> Option<SchemaError> {
    check_at(&mut Check::default(), schema, v, &[])
}

/// Counts steps, the same in all languages: one for each value against each schema, and more where
/// that looks at more: one for each entry of a map, for each of the `fields` and `elems` of the
/// schema (of a `union` they count themselves), for every 8 keys of the schema, and with `enum` for
/// every 64 bytes of the encoded value.
fn check_at(c: &mut Check, schema: &Value, v: &Value, path: &[PathStep]) -> Option<SchemaError> {
    let t = match get(schema, "t") {
        Some(Value::Text(t)) => t.as_str(),
        _ => "", // matches nothing
    };
    c.steps += 1 + entries(v) + entries(schema) / 8;
    if t != "union" {
        c.steps += get(schema, "fields").map_or(0, entries);
        if let Some(Value::Array(e)) = get(schema, "elems") {
            c.steps += e.len();
        }
    }
    if c.steps > MAX_SCHEMA_STEPS {
        return err(path, "work");
    }
    if t == "union" {
        // one of the forms must match (SPEC 0.62); then only `enum` of the union itself
        let mut fits = false;
        if let Some(Value::Array(alts)) = get(schema, "elems") {
            for a in alts {
                match check_at(c, a, v, path) {
                    None => {
                        fits = true;
                        break;
                    }
                    Some(e) if e.reason == "work" => return Some(e),
                    Some(_) => {}
                }
            }
        }
        if !fits {
            return err(path, "type");
        }
        if !in_enum(c, schema, v) {
            return err(path, "enum");
        }
        return None;
    }
    if !type_ok(t, v) {
        return err(path, "type");
    }
    if !in_enum(c, schema, v) {
        return err(path, "enum");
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
                    if let Some(e) = check_at(c, items, x, &with(path, PathStep::Index(i))) {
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
                        if let Some(e) = check_at(c, &elems[i], x, &p) {
                            return Some(e);
                        }
                    }
                }
            }
        }
        ("map", Value::Map(m)) => {
            if let Some(values) = get(schema, "values") {
                for (k, x) in w5(m) {
                    if let Some(e) = check_at(c, values, x, &with(path, PathStep::Key(k.clone()))) {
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
            // the keys of both in W5 order, each with its field and its value
            type Both<'a> = (&'a Value, Option<&'a Value>, Option<&'a Value>);
            let mut keys: BTreeMap<Vec<u8>, Both> = BTreeMap::new();
            for (k, f) in fields {
                keys.insert(enc(k), (k, Some(f), None));
            }
            for (k, x) in m {
                keys.entry(enc(k)).or_insert((k, None, None)).2 = Some(x);
            }
            for (k, f, x) in keys.into_values() {
                let p = with(path, PathStep::Key(k.clone()));
                match (f, x) {
                    (None, _) => return err(&p, "unknown"),
                    (Some(f), None) if opt(f) => {}
                    (Some(_), None) => return err(&p, "missing"),
                    (Some(f), Some(x)) => {
                        if let Some(e) = check_at(c, f, x, &p) {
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

/// Path as text: `args[0].limits` (index in brackets, key with a dot).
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

/// Message for `ERROR 400` (9.3): `args[0].x: unknown`.
pub fn schema_message(e: &SchemaError) -> String {
    format!("{}: {}", schema_path_text("args", &e.path), e.reason)
}

const SCHEMA_TYPES: [&str; 15] = [
    "str", "bytes", "int", "uint", "float", "bool", "null", "any", "array", "map", "struct",
    "tuple", "enum", "peer-id", "union",
];

/// A media type for `media` (RFC 6838, the subtype may be `*`): `image/png`, `image/*`.
fn media_ok(m: &str) -> bool {
    let part = |s: &str| {
        let mut c = s.chars();
        c.next()
            .is_some_and(|f| f.is_ascii_lowercase() || f.is_ascii_digit())
            && c.all(|x| x.is_ascii_lowercase() || x.is_ascii_digit() || "!#$&^_.+-".contains(x))
    };
    match m.split_once('/') {
        Some((a, b)) => part(a) && (b == "*" || part(b)),
        None => false,
    }
}

/// Error in the schema itself (7.2), the first in this order: not a map (`schema`), `t`
/// missing or unknown (`t`), then the keys per W5: unknown or not allowed for this type
/// (`key`), wrong value (`value`), child schemas recursively, in a tuple a
/// required element after an optional one (`opt`); finally `enum` without a list and `union`
/// without forms (`missing`). `media` only for `bytes`: a media type or a list of them.
/// Same as `schemaFault` in js/src/schema.ts.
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
            "desc" => {
                if let Some(f) = text_fault(v, &p) {
                    return Some(f);
                }
            }
            "enum" if !matches!(v, Value::Array(_)) => return err(&p, "value"),
            "opt" | "min" | "max" | "enum" => {}
            "media" => {
                if t != "bytes" {
                    return err(&p, "key");
                }
                let ok = match v {
                    Value::Text(m) => media_ok(m),
                    Value::Array(l) => {
                        !l.is_empty()
                            && l.iter().all(|m| matches!(m, Value::Text(m) if media_ok(m)))
                    }
                    _ => false,
                };
                if !ok {
                    return err(&p, "value");
                }
            }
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
                if t != "tuple" && t != "union" {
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
                    if t != "tuple" {
                        continue;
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
    if t == "union" && !matches!(get(schema, "elems"), Some(Value::Array(l)) if !l.is_empty()) {
        return err(&with(path, key("elems")), "missing");
    }
    None
}

/// Error in a `desc` or `usage` (7.2): neither a text nor a map with at least one language, or a
/// language without a text (`value`); a key that is no language, or twice if case does not count
/// (`key`).
fn text_fault(text: &Value, path: &[PathStep]) -> Option<SchemaError> {
    let langs = match text {
        Value::Text(_) => return None,
        Value::Map(m) if !m.is_empty() => w5(m),
        _ => return err(path, "value"),
    };
    let mut seen = std::collections::HashSet::new();
    for (k, v) in langs {
        let Value::Text(lang) = k else {
            return err(path, "key");
        };
        if !is_lang(lang) || !seen.insert(lang.to_ascii_lowercase()) {
            return err(&with(path, key(lang)), "key");
        }
        if !matches!(v, Value::Text(_)) {
            return err(&with(path, key(lang)), "value");
        }
    }
    None
}

/// Checks the description of a method for `$describe` (7.2): `desc` and `usage` must be a text or
/// a map language → text, `args` (a tuple), `item`, `input` and `result` valid schemas. Result:
/// the first error as text, e.g. `args.elems[1]: opt` or `desc.de: value`.
pub fn describe_fault(d: &Value) -> Option<String> {
    if !matches!(d, Value::Map(_)) {
        return Some("description: schema".into());
    }
    // maximum duration of the handler in seconds (SPEC 4, 7.2), 0 = none
    if let Some(t) = get(d, "timeoutS")
        && !matches!(t, Value::Int(n) if (0..=86_400).contains(n))
    {
        return Some("timeoutS: range".into());
    }
    if let Some(v) = get(d, "delivery")
        && !matches!(v, Value::Text(t) if t == crate::fast::DELIVERY_FAST)
    {
        return Some("delivery: value".into());
    }
    if let Some(v) = get(d, "queue") {
        let max = crate::fast_queue::MAX_FAST_QUEUE as i128;
        if !matches!(v, Value::Int(n) if (1..=max).contains(n)) {
            return Some("queue: range".into());
        }
        if get(d, "delivery").is_none() {
            return Some("queue: delivery".into());
        }
    }
    if let Some(v) = get(d, "ordered") {
        if !matches!(v, Value::Bool(_)) {
            return Some("ordered: value".into());
        }
        if get(d, "delivery").is_none() {
            return Some("ordered: delivery".into());
        }
    }
    if let Some(v) = get(d, "deprecated")
        && !matches!(v, Value::Bool(_))
    {
        return Some("deprecated: value".into());
    }
    // tools show the name, so nothing in it can hide or look like something else (SPEC 7.3)
    if let Some(v) = get(d, "replacedBy")
        && !matches!(v, Value::Text(t) if crate::balance::is_group_name(t))
    {
        return Some("replacedBy: value".into());
    }
    for k in ["desc", "usage"] {
        if let Some(f) = get(d, k).and_then(|text| text_fault(text, &[])) {
            return Some(format!("{}: {}", schema_path_text(k, &f.path), f.reason));
        }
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

/// JSON (e.g. a schema) as a value: numbers without a fractional part become integers (W3).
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

/// Schema of a scope of a root (PLANUNG BR1, BR10) or `null` = unrestricted.
fn scope_or_null(opt: bool) -> serde_json::Value {
    let names = serde_json::json!({"t": "array", "items": {"t": "str"}, "opt": true});
    let mut s = serde_json::json!({"t": "union", "elems": [{"t": "struct", "fields": {"prefixes": names, "groups": names, "maxDays": {"t": "uint", "min": 1, "max": crate::config::MAX_SCOPE_DAYS, "opt": true}}}, {"t": "null"}], "desc": "scope"});
    if opt {
        s["opt"] = serde_json::json!(true);
    }
    s
}

/// Result of `admin.privacy.export` (13.4, Appendix C).
fn privacy_export_schema() -> serde_json::Value {
    use serde_json::json;
    let list = |of: serde_json::Value| json!({"t": "array", "items": of});
    let row = |fields: serde_json::Value| list(json!({"t": "struct", "fields": fields}));
    let (s, u, b) = (
        json!({"t": "str"}),
        json!({"t": "uint"}),
        json!({"t": "bytes"}),
    );
    let mut dht = row(json!({"address": s, "seen": u}));
    dht["opt"] = json!(true);
    let until = json!({"t": "union", "elems": [u, {"t": "null"}]});
    let mut verify = row(json!({"until": until, "failed": list(s.clone())}));
    verify["opt"] = json!(true);
    json!({"t": "struct", "fields": {
        "peer-id": b,
        "tokens": list(list(b.clone())),
        "log": list(json!({"t": "array"})),
        "log-total": u,
        "connections": list(json!({"t": "map"})),
        "keys": list(b.clone()),
        "invites": row(json!({"id": s, "label": {"t": "union", "elems": [s, {"t": "null"}]}, "time": u, "until": u, "groups": {"t": "array", "items": s, "opt": true}})),
        "devices": row(json!({"root": b, "lost": {"t": "bool"}})),
        "reports": row(json!({"to": b, "about": b, "kind": {"t": "enum", "enum": ["revoke", "lost", "gone"]}})),
        "from": row(json!({"ref": b, "peer": b, "time": u, "devices": list(b.clone()), "lost": list(b.clone()), "key": {"t": "bool"},
            "inviter": {"t": "bytes", "opt": true}, "back": {"t": "str", "opt": true}})),
        "config": row(json!({"path": s, "value": s})),
        "records": row(json!({"addresses": list(s.clone()), "time": u, "until": u})),
        "attempts": row(json!({"dial": u, "punch": u, "addresses": list(s.clone()), "tcp-until": {"t": "uint", "opt": true}})),
        "renewals": row(json!({"out": {"t": "union", "elems": [{"t": "bool"}, {"t": "null"}]},
            "time": {"t": "union", "elems": [u, {"t": "null"}]},
            "waiting": {"t": "union", "elems": [u, {"t": "null"}]}, "signed": list(u.clone()),
            "passed": list(u.clone())})),
        "revocations": u,
        "dht": dht,
        "dht-verify": verify}})
}

/// Result of `admin.privacy.delete` (13.4, Appendix C).
fn privacy_delete_schema() -> serde_json::Value {
    use serde_json::json;
    let u = json!({"t": "uint"});
    json!({"t": "struct", "fields": {
        "deleted": {"t": "struct", "fields": {"tokens": u, "keys": u, "invites": u, "records": u, "attempts": u,
            "dht": {"t": "uint", "opt": true}}},
        "retained": {"t": "struct", "fields": {"log": u, "log-until": {"t": "union", "elems": [u, {"t": "null"}]},
            "revocations": u, "connections": u, "devices": u, "reports": u, "from": u, "config": u, "renewals": u}}}})
}

/// Descriptions and schemas of the admin API for `$describe` (SPEC 7.2, 11.1); same as
/// `ADMIN_DESCRIBE` in js/src/admin.ts (vectors/schema.json). `None` for a name that is
/// not an admin method.
pub fn admin_describe(name: &str) -> Option<Value> {
    use serde_json::json;
    let bytes = |d: &str| json!({"t": "bytes", "desc": d});
    let str_ = |d: &str| json!({"t": "str", "desc": d});
    let strs = |d: &str| json!({"t": "array", "items": {"t": "str"}, "desc": d});
    let tuple = |e: Vec<serde_json::Value>| json!({"t": "tuple", "elems": e});
    let nul = json!({"t": "null"});
    let d = match name {
        "admin.status" => {
            json!({"desc": "node state", "args": tuple(vec![]), "result": {"t": "map"}})
        }
        "admin.peers" => json!({"desc": "connections; with live, new and ended ones follow",
            "args": tuple(vec![json!({"t": "bool", "desc": "live"})]),
            "item": {"t": "map"}, "result": {"t": "uint"}}),
        "admin.log" => {
            json!({"desc": "audit log from since (time in ms); with live, new entries follow",
            "args": tuple(vec![json!({"t": "uint", "desc": "since"}), json!({"t": "bool", "desc": "live"})]),
            "item": {"t": "array"}, "result": {"t": "uint"}})
        }
        "admin.roots.ls" => json!({"desc": "roots from node.json", "args": tuple(vec![]),
            "result": {"t": "array", "items": {"t": "bytes"}}}),
        "admin.roots.add" => json!({"desc": "add a root; a scope only for a new root",
            "args": tuple(vec![bytes("root-id"),
                json!({"t": "union", "elems": [{"t": "bytes"}, {"t": "null"}], "opt": true, "desc": "root-pq-key"}),
                scope_or_null(true)]),
            "result": nul}),
        "admin.roots.info" => {
            json!({"desc": "roots from node.json with their scopes", "args": tuple(vec![]),
            "result": {"t": "array", "items": {"t": "map"}}})
        }
        "admin.roots.scope" => json!({"desc": "set the scope of a root; null = unrestricted",
            "args": tuple(vec![bytes("root-id"), scope_or_null(false)]), "result": nul}),
        "admin.roots.remove" => {
            json!({"desc": "remove a root", "args": tuple(vec![bytes("root-id")]), "result": nul})
        }
        "admin.groups.ls" => {
            json!({"desc": "groups with methods and prefixes", "args": tuple(vec![]),
            "result": {"t": "array", "items": tuple(vec![json!({"t": "str"}),
                json!({"t": "array", "items": {"t": "str"}}), json!({"t": "array", "items": {"t": "str"}})])}})
        }
        "admin.groups.set" => json!({"desc": "set a group (replaces it completely)",
            "args": tuple(vec![str_("name"), strs("methods"), strs("prefixes")]), "result": nul}),
        "admin.groups.remove" => {
            json!({"desc": "remove a group", "args": tuple(vec![str_("name")]), "result": nul})
        }
        "admin.tokens.ls" => json!({"desc": "own tokens (token-refs)", "args": tuple(vec![]),
            "result": {"t": "array", "items": {"t": "bytes"}}}),
        "admin.tokens.put" => {
            json!({"desc": "add an own token in text form; with root-id also of a root this node does not trust",
            "args": tuple(vec![str_("token-text"), json!({"t": "bytes", "opt": true, "desc": "root-id"})]), "result": {"t": "bytes"}})
        }
        "admin.tokens.remove" => json!({"desc": "remove an own token",
            "args": tuple(vec![bytes("token-ref")]), "result": nul}),
        "admin.revocations.put" => json!({"desc": "add a revocation",
            "args": tuple(vec![bytes("entry")]), "result": nul}),
        "admin.privacy.export" => {
            json!({"desc": "export: everything the node stores about this peer ID",
            "args": tuple(vec![bytes("peer-id")]), "result": privacy_export_schema()})
        }
        "admin.privacy.log" => {
            json!({"desc": "audit log entries of this peer ID, oldest first",
            "args": tuple(vec![bytes("peer-id")]), "item": {"t": "array"}, "result": {"t": "uint"}})
        }
        "admin.privacy.delete" => {
            json!({"desc": "deletion: what was deleted, and how much stays until the end of the period or in the operator's settings",
            "args": tuple(vec![bytes("peer-id")]), "result": privacy_delete_schema()})
        }
        "admin.dht.lookup" => {
            json!({"desc": "look for the address record of a peer in the DHT, only there",
            "args": tuple(vec![bytes("peer-id")]), "result": {"t": "union", "elems": [{"t": "bytes"}, nul]}})
        }
        // Invitations at the inviting node (PLANUNG 68, EL21)
        "admin.invites.ls" => json!({"desc": "invitations with redemptions, never the code",
            "args": tuple(vec![]), "result": {"t": "array", "items": {"t": "map"}}}),
        "admin.invites.create" => {
            use crate::invites::*;
            json!({"desc": "create an invitation; the code is only in the text",
            "args": tuple(vec![json!({"t": "struct", "fields": {
                "groups": {"t": "array", "items": {"t": "str"}, "min": 1, "max": MAX_INVITE_GROUPS},
                "uses": {"t": "uint", "min": 1, "max": MAX_INVITE_USES, "opt": true},
                "expiresS": {"t": "uint", "min": INVITE_EXPIRES_S.1, "max": INVITE_EXPIRES_S.2, "opt": true},
                "validS": {"t": "uint", "min": INVITE_VALID_S.1, "max": INVITE_VALID_S.2, "opt": true},
                "confirm": {"t": "bool", "opt": true},
                "mutual": {"t": "bool", "opt": true},
                "device": {"t": "bool", "opt": true},
                "net": {"t": "bool", "opt": true},
                "anywhere": {"t": "bool", "opt": true},
                "label": {"t": "str", "max": MAX_INVITE_LABEL, "opt": true}}, "desc": "invitation"})]),
            "result": {"t": "struct", "fields": {"id": {"t": "str"}, "text": {"t": "str"}, "expires": {"t": "uint"},
                "omitted": {"t": "array", "items": {"t": "str"}, "opt": true}}}})
        }
        "admin.invites.remove" => json!({"desc": "remove an open invitation",
            "args": tuple(vec![str_("id")]), "result": nul}),
        "admin.invites.close" => {
            json!({"desc": "close an invitation: nobody redeems it any more, the tokens stay valid",
            "args": tuple(vec![str_("id")]), "result": nul})
        }
        "admin.invites.regroup" => {
            json!({"desc": "give one peer of an invitation other groups; if one is taken away, its tokens so far are revoked and the invitation is closed",
            "args": tuple(vec![str_("id"), bytes("peer-id"),
                json!({"t": "array", "items": {"t": "str"}, "min": 1, "max": crate::invites::MAX_INVITE_GROUPS, "desc": "groups"})]), "result": {"t": "uint"}})
        }
        "admin.invites.revoke" => {
            json!({"desc": "revoke the tokens of an invitation, of all or one peer, and close it",
            "args": tuple(vec![str_("id"), json!({"t": "bytes", "opt": true, "desc": "peer-id"})]), "result": {"t": "uint"}})
        }
        "admin.invites.accept" => {
            json!({"desc": "redeem an invitation of another node; the token goes to held/",
            "args": tuple(vec![str_("invite-text"),
                json!({"t": "union", "elems": [{"t": "array", "items": {"t": "str"}, "max": crate::invites::MAX_INVITE_GROUPS}, nul], "opt": true, "desc": "back-groups"}),
                json!({"t": "bool", "opt": true, "desc": "device"}),
                json!({"t": "bool", "opt": true, "desc": "follow"})]),
            "result": {"t": "struct", "fields": {"peer": {"t": "bytes"}, "root": {"t": "bytes"}, "ref": {"t": "bytes"}, "back": {"t": "bool"}, "device": {"t": "bool"}}}})
        }
        "admin.invites.pending" => {
            json!({"desc": "redemptions waiting for confirmation; with live, new and ended ones follow",
            "args": tuple(vec![json!({"t": "bool", "desc": "live"})]), "item": {"t": "map"}, "result": {"t": "uint"}})
        }
        "admin.invites.confirm" => json!({"desc": "confirm or decline a waiting redemption",
            "args": tuple(vec![str_("id"), bytes("peer-id"), json!({"t": "bool", "desc": "ok"})]), "result": nul}),
        "admin.invites.root" => {
            json!({"desc": "invitation root for other nodes", "args": tuple(vec![]),
            "result": tuple(vec![bytes("root-id"), json!({"t": "bytes", "opt": true, "desc": "root-pq-key"})])})
        }
        "admin.invites.lost" => {
            json!({"desc": "report an own device lost: its root goes, its tokens are revoked, the other devices and the contacts are told, the network gets a new key",
            "args": tuple(vec![bytes("peer-id")]),
            "result": {"t": "struct", "fields": {"revoked": {"t": "uint"}, "waiting": {"t": "uint"}, "renewed": {"t": "bool"}}}})
        }
        "admin.invites.devices" => json!({"desc": "own devices", "args": tuple(vec![]),
            "result": {"t": "array", "items": {"t": "struct", "fields": {"peer": {"t": "bytes"}, "root": {"t": "bytes"}, "lost": {"t": "bool"}, "waiting": {"t": "uint"}}}}}),
        "admin.key.status" => {
            json!({"desc": "network key: who renews it, since when it applies, who is excluded; never the key itself",
            "args": tuple(vec![]),
            "result": {"t": "struct", "fields": {
                "role": {"t": "enum", "enum": ["leads", "follows", "right", "alone"]},
                "since": {"t": "uint"},
                "next": {"t": "union", "elems": [{"t": "uint"}, {"t": "null"}]},
                "old": {"t": "union", "elems": [{"t": "uint"}, {"t": "null"}]},
                "out": {"t": "array", "items": {"t": "struct", "fields": {"peer": {"t": "union", "elems": [{"t": "bytes"}, {"t": "null"}]}, "time": {"t": "uint"}}}},
                "waiting": {"t": "array", "items": {"t": "struct", "fields": {"peer": {"t": "bytes"}, "time": {"t": "uint"}}}},
                "renews": {"t": "union", "elems": [{"t": "uint"}, {"t": "null"}]},
                "future": {"t": "uint", "opt": true, "desc": "the last renewal is from the future: a clock is wrong, and until then no other one is possible"}}}})
        }
        "admin.key.renew" => {
            json!({"desc": "renew the network key; excluded peers do not get the new one and no connection any more",
            "args": tuple(vec![json!({"t": "struct", "opt": true, "fields": {
                "fast": {"t": "bool", "opt": true, "desc": "takes over after 1 hour, not 7 days"},
                "later": {"t": "bool", "opt": true, "desc": "no second new key within 7 days: exclusions wait until then"},
                "out": {"t": "array", "items": {"t": "bytes"}, "opt": true, "desc": "peer IDs to exclude"},
                "back": {"t": "array", "items": {"t": "bytes"}, "opt": true, "desc": "peer IDs to admit again"}}})]),
            "result": {"t": "struct", "fields": {
                "from": {"t": "union", "elems": [{"t": "uint"}, {"t": "null"}]},
                "also": {"t": "array", "items": {"t": "bytes"}, "desc": "other known devices of the excluded peers: they stay unless they are excluded too"}}}})
        }
        "admin.config.get" => json!({"desc": "settings from node.json with defaults",
            "args": tuple(vec![]), "result": {"t": "map"}}),
        "admin.config.set" => json!({"desc": "change settings; takes effect after restart",
            "args": tuple(vec![json!({"t": "struct", "fields": {
                "mode": {"t": "enum", "enum": ["open", "closed"], "opt": true},
                "listen": {"t": "array", "items": {"t": "str"}, "opt": true},
                "limits": {"t": "map", "values": {"t": "uint"}, "opt": true},
                "metadata": {"t": "uint", "opt": true},
                "adminRemote": {"t": "bool", "opt": true},
                "trustGroupsFrom": {"t": "union", "elems": [{"t": "array", "items": {"t": "str"}}, {"t": "null"}], "opt": true},
                "invite": {"t": "map", "opt": true},
                "log": {"t": "map", "opt": true}}})]),
            "result": nul}),
        _ => return None,
    };
    Some(json_value(&d))
}
