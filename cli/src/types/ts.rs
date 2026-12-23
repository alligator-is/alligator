//! The generated TypeScript (PLANUNG PN1). The types are the values of the library as they
//! are; what a node sends is checked against the schema in the file before it gets its type.

use alligator::cbor::Value;
use alligator::manifest::{KIND_CALL, KIND_DUPLEX, KIND_INPUT, KIND_NOTIFY, KIND_OUTPUT};

use super::model::{Def, Field, Form, Function, Model, Style, Ty, used_blocks};
use super::names::{camel, one_line, quoted};

pub const STYLE: Style = Style {
    function: camel,
    param: camel,
    field: None,
    literals: true,
    keywords: &[
        "arguments",
        "await",
        "break",
        "case",
        "catch",
        "class",
        "const",
        "continue",
        "debugger",
        "default",
        "delete",
        "do",
        "else",
        "enum",
        "eval",
        "export",
        "extends",
        "false",
        "finally",
        "for",
        "function",
        "if",
        "implements",
        "import",
        "in",
        "instanceof",
        "interface",
        "let",
        "new",
        "null",
        "package",
        "private",
        "protected",
        "public",
        "return",
        "static",
        "super",
        "switch",
        "this",
        "throw",
        "true",
        "try",
        "typeof",
        "undefined",
        "var",
        "void",
        "while",
        "with",
        "yield",
    ],
    functions: &["alligator"],
    params: &["alligator", "conn", "input", "node", "options", "peer"],
    types: &["AsyncGenerator", "AsyncIterable", "Uint8Array"],
};

const HELPERS: &str = include_str!("../../templates/types/helpers.ts");
const SAFE: i128 = (1 << 53) - 1;

fn escape(c: char) -> String {
    format!("\\u{{{:x}}}", c as u32)
}

fn string(s: &str) -> String {
    quoted(s, escape)
}

/// Text in `/** … */`: it can neither end the comment nor be an instruction to `tsc`.
fn comment(s: &str) -> String {
    one_line(s).replace("*/", "* /").replace("@ts-", "@ ts-")
}

/// A value as a literal; also a type, except for bytes, lists and maps.
fn literal(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Int(i) if i.abs() <= SAFE => i.to_string(),
        Value::Int(i) => format!("{i}n"),
        Value::Float(f) if f.is_nan() => "NaN".into(),
        Value::Float(f) if f.is_infinite() && *f < 0.0 => "-Infinity".into(),
        Value::Float(f) if f.is_infinite() => "Infinity".into(),
        Value::Float(f) => format!("{f:?}"),
        Value::Text(t) => string(t),
        Value::Bytes(b) => {
            let b: Vec<String> = b.iter().map(u8::to_string).collect();
            format!("Uint8Array.of({})", b.join(", "))
        }
        Value::Array(a) => {
            let a: Vec<String> = a.iter().map(literal).collect();
            format!("[{}]", a.join(", "))
        }
        Value::Map(m) if m.iter().all(|(k, _)| matches!(k, Value::Text(_))) => {
            let m: Vec<String> = m
                .iter()
                .filter_map(|(k, v)| match k {
                    // as a plain key it would set the prototype
                    Value::Text(k) if k == "__proto__" => {
                        Some(format!("[{}]: {}", string(k), literal(v)))
                    }
                    Value::Text(k) => Some(format!("{}: {}", key(k), literal(v))),
                    _ => None,
                })
                .collect();
            if m.is_empty() {
                "{}".into()
            } else {
                format!("{{ {} }}", m.join(", "))
            }
        }
        Value::Map(m) => {
            let m: Vec<String> = m
                .iter()
                .map(|(k, v)| format!("[{}, {}]", literal(k), literal(v)))
                .collect();
            format!(
                "new Map<alligator.MapKey, alligator.Value>([{}])",
                m.join(", ")
            )
        }
    }
}

/// A key of an object, in quotes only if it needs them.
fn key(k: &str) -> String {
    let plain = k.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && (k.chars()).all(|c| c.is_ascii_alphanumeric() || c == '_');
    if plain { k.into() } else { string(k) }
}

/// The schema without its descriptions.
fn schema(s: &Value) -> String {
    fn strip(s: &Value) -> Value {
        let Value::Map(m) = s else { return s.clone() };
        let plain = |v: &Value| match v {
            Value::Map(f) => Value::Map(f.iter().map(|(k, v)| (k.clone(), strip(v))).collect()),
            _ => v.clone(),
        };
        let mut out: Vec<(Value, Value)> = Vec::new();
        for (k, v) in m {
            let Value::Text(name) = k else { continue };
            let v = match (name.as_str(), v) {
                ("desc", _) => continue,
                ("items" | "values", _) => strip(v),
                ("fields", _) => plain(v),
                ("elems", Value::Array(a)) => Value::Array(a.iter().map(strip).collect()),
                _ => v.clone(),
            };
            out.push((k.clone(), v));
        }
        Value::Map(out)
    }
    literal(&strip(s))
}

fn ty(m: &Model, t: &Ty) -> String {
    match t {
        Ty::Any => "alligator.Value".into(),
        Ty::Null => "null".into(),
        Ty::Bool => "boolean".into(),
        Ty::Int(Some(min), Some(max)) if *min >= -SAFE && *max <= SAFE => "number".into(),
        Ty::Int(..) => "number | bigint".into(),
        Ty::Float => "number".into(),
        Ty::Text => "string".into(),
        Ty::Bytes => "Uint8Array".into(),
        Ty::PeerId => "alligator.PeerId".into(),
        Ty::List(t) => format!("Array<{}>", ty(m, t)),
        Ty::Map(t) => format!("Map<alligator.MapKey, {}>", ty(m, t)),
        Ty::Nullable(t) => format!("{} | null", ty(m, t)),
        Ty::OneOf(values, base) => {
            let simple = |v: &Value| match v {
                Value::Float(f) => f.is_finite(),
                v => !matches!(v, Value::Bytes(_) | Value::Array(_) | Value::Map(_)),
            };
            if values.iter().all(simple) {
                values.iter().map(literal).collect::<Vec<_>>().join(" | ")
            } else {
                ty(m, base)
            }
        }
        Ty::Def(i) => m.defs[*i].name.clone(),
    }
}

/// A result that is always `null` is no result.
fn result(m: &Model, t: &Ty) -> String {
    if *t == Ty::Null {
        "void".into()
    } else {
        ty(m, t)
    }
}

fn doc(text: &str, indent: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    format!("{indent}/** {} */\n", comment(text))
}

fn def(m: &Model, d: &Def) -> String {
    let body = match &d.form {
        Form::Struct(fields) if fields.is_empty() => "Record<string, never>".into(),
        Form::Struct(fields) => {
            let mut s = String::from("{\n");
            for f in fields {
                s += &doc(&f.desc, "\t");
                s += &match f.optional {
                    true => format!("\t{}?: {} | undefined\n", key(&f.key), ty(m, &f.ty)),
                    false => format!("\t{}: {}\n", key(&f.key), ty(m, &f.ty)),
                };
            }
            s + "}"
        }
        Form::Tuple(fields) => {
            let t: Vec<String> = fields.iter().map(|f| param(m, f)).collect();
            format!("[{}]", t.join(", "))
        }
        Form::Enum(values) => {
            let v: Vec<String> = values.iter().map(|v| string(&v.value)).collect();
            v.join(" | ")
        }
        Form::Union(variants) => {
            let v: Vec<String> = variants.iter().map(|v| ty(m, &v.ty)).collect();
            v.join(" | ")
        }
    };
    format!("{}export type {} = {body}\n\n", doc(&d.desc, ""), d.name)
}

/// `name: type`, `name?: type` if it can be left out.
fn param(m: &Model, f: &Field) -> String {
    let opt = if f.optional { "?" } else { "" };
    format!("{}{opt}: {}", f.name, ty(m, &f.ty))
}

fn function_doc(f: &Function) -> String {
    let desc = if f.desc.is_empty() {
        format!("calls {}", f.method)
    } else {
        f.desc.clone()
    };
    let params: Vec<&Field> = f
        .params
        .iter()
        .flatten()
        .filter(|p| !p.desc.is_empty())
        .collect();
    if params.is_empty() {
        return doc(&desc, "");
    }
    let mut s = format!("/**\n * {}\n", comment(&desc));
    for p in params {
        s += &format!(" * @param {} {}\n", p.name, comment(&p.desc));
    }
    s + " */\n"
}

fn function(m: &Model, f: &Function) -> String {
    let mut params = vec![
        "node: alligator.RunningNode".into(),
        "peer: alligator.PeerId".into(),
    ];
    let args = match &f.params {
        None => {
            params.push("args: alligator.Value[]".into());
            "args".into()
        }
        Some(p) => {
            params.extend(p.iter().map(|p| param(m, p)));
            let names: Vec<&str> = p.iter().map(|p| p.name.as_str()).collect();
            if names.is_empty() {
                "[]".into()
            } else {
                format!("$args({})", names.join(", "))
            }
        }
    };
    let (input, item) = (ty(m, &f.input), ty(m, &f.item));
    let result = result(m, &f.result);
    if f.kind == KIND_INPUT {
        params.push(format!("input: Iterable<{input}> | AsyncIterable<{input}>"));
    }
    params.push("options?: alligator.ConnectOptions".into());
    let method = string(&f.method);
    let connect = "\tconst conn = await alligator.nodeConnect(node, peer, options)\n";
    let (items, results) = (schema(&f.item_schema), schema(&f.result_schema));
    let (returns, body) = match f.kind {
        KIND_CALL => (
            result.clone(),
            format!(
                "\treturn $read<{result}>(await alligator.nodeCall(node, peer, {method}, {args}, options), {results}, \"result\")\n"
            ),
        ),
        KIND_NOTIFY => (
            "void".into(),
            format!("{connect}\tawait alligator.notify(conn, {method}, {args}, options)\n"),
        ),
        KIND_INPUT => (
            result.clone(),
            format!(
                "{connect}\treturn $read<{result}>(await alligator.sink(conn, {method}, {args}, $values(input), options), {results}, \"result\")\n"
            ),
        ),
        KIND_OUTPUT => (
            format!("Source<{item}, {result}>"),
            format!(
                "{connect}\treturn $source(alligator.source(conn, {method}, {args}, options), {items}, {results})\n"
            ),
        ),
        KIND_DUPLEX => (
            format!("Duplex<{input}, {item}, {result}>"),
            format!(
                "{connect}\treturn $duplex(alligator.duplex(conn, {method}, {args}, options), {items}, {results})\n"
            ),
        ),
        _ => return String::new(),
    };
    format!(
        "{}export async function {}({}): Promise<{returns}> {{\n{body}}}\n\n",
        function_doc(f),
        f.name,
        params.join(", "),
    )
}

pub fn render(m: &Model, head: &str) -> String {
    let mut s = String::new();
    for f in &m.functions {
        s += &function(m, f);
        s += &m.defs[f.defs.clone()]
            .iter()
            .map(|d| def(m, d))
            .collect::<String>();
    }
    let helpers = used_blocks(HELPERS, &s);
    let all = format!("{head}import * as alligator from \"alligator\"\n\n{s}{helpers}");
    format!("{}\n", all.trim_end())
}
