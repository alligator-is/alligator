//! Bytes inside the arguments of a call. JSON has none: the UI writes them as text `hex:…`, and
//! [`parse_arg`] only turns a whole argument into bytes. Inside a list or a struct the description of the
//! method says where bytes belong, so a text that happens to begin with `hex:` stays a text elsewhere.

use alligator::admin_client::{map_get, parse_arg};
use alligator::cbor::Value;
use alligator::schema::admin_describe;

fn kind(schema: &Value) -> &str {
    match map_get(schema, "t") {
        Some(Value::Text(t)) => t,
        _ => "",
    }
}

fn parts<'a>(schema: &'a Value, key: &str) -> &'a [Value] {
    match map_get(schema, key) {
        Some(Value::Array(a)) => a,
        _ => &[],
    }
}

/// `v` with every text `hex:…` as bytes where `schema` (SPEC 7.2) wants bytes; the rest as it is.
pub fn fit_bytes(schema: &Value, v: Value) -> Value {
    match (kind(schema), v) {
        ("bytes", Value::Text(s)) if s.starts_with("hex:") => {
            parse_arg(&s).unwrap_or(Value::Text(s))
        }
        ("array", Value::Array(a)) => Value::Array(match map_get(schema, "items") {
            Some(items) => a.into_iter().map(|x| fit_bytes(items, x)).collect(),
            None => a,
        }),
        ("tuple", Value::Array(a)) => {
            let mut elems = parts(schema, "elems").iter();
            let fit = |x| match elems.next() {
                Some(e) => fit_bytes(e, x),
                None => x,
            };
            Value::Array(a.into_iter().map(fit).collect())
        }
        ("struct", Value::Map(m)) => {
            let fields = map_get(schema, "fields");
            let field = |k: &Value| match k {
                Value::Text(k) => map_get(fields?, k),
                _ => None,
            };
            let fit = |(k, x)| match field(&k) {
                Some(f) => (k, fit_bytes(f, x)),
                None => (k, x),
            };
            Value::Map(m.into_iter().map(fit).collect())
        }
        ("union", v) => {
            let elems = parts(schema, "elems");
            // where a text fits as well, it is one
            match elems.iter().any(|e| matches!(kind(e), "str" | "enum" | "")) {
                true => v,
                false => elems.iter().fold(v, |v, e| fit_bytes(e, v)),
            }
        }
        (_, v) => v,
    }
}

/// The arguments of `method`: for the built-in `admin.*` the description is known without asking the node.
pub fn fit_args(method: &str, args: Vec<Value>) -> Vec<Value> {
    let describe = admin_describe(method);
    match describe.as_ref().and_then(|d| map_get(d, "args")) {
        Some(schema) => match fit_bytes(schema, Value::Array(args)) {
            Value::Array(a) => a,
            other => vec![other],
        },
        None => args,
    }
}
