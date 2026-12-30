//! The generated Rust (PLANUNG PN1). The conversion to and from the values of the protocol
//! is in a private module at the end, through one trait; `rustfmt` leaves that module alone.

use alligator::manifest::{KIND_CALL, KIND_DUPLEX, KIND_INPUT, KIND_NOTIFY, KIND_OUTPUT};

use super::model::{Def, Field, Form, Function, Model, Style, Ty, used_blocks};
use super::names::{one_line, quoted, snake};

pub const STYLE: Style = Style {
    function: snake,
    param: snake,
    field: Some(snake),
    literals: false,
    keywords: &[
        "abstract", "as", "async", "await", "become", "box", "break", "const", "continue", "crate",
        "do", "dyn", "else", "enum", "extern", "false", "final", "fn", "for", "gen", "if", "impl",
        "in", "let", "loop", "macro", "match", "mod", "move", "mut", "override", "priv", "pub",
        "ref", "return", "self", "static", "struct", "super", "trait", "true", "try", "type",
        "typeof", "unsafe", "unsized", "use", "virtual", "where", "while", "yield",
    ],
    functions: &[
        "stream_close_send",
        "stream_recv",
        "stream_result",
        "stream_send",
    ],
    params: &["args", "input", "method", "node", "options", "peer"],
    types: &[
        "BTreeMap",
        "BalanceOptions",
        "CallError",
        "ConnectOptions",
        "From",
        "Into",
        "IntoIterator",
        "MapKey",
        "NodeRef",
        "Peer",
        "PeerId",
        "PhantomData",
    ],
};

const STREAMS: &str = include_str!("../../templates/types/stream.rs");
const WIRE: &str = include_str!("../../templates/types/wire.rs");
/// Longer lines `rustfmt` would break.
const WIDTH: usize = 100;

fn escape(c: char) -> String {
    format!("\\u{{{:x}}}", c as u32)
}

fn string(s: &str) -> String {
    quoted(s, escape)
}

/// Text after `///`. That is Markdown, and `cargo test` runs code in it: so nothing in the
/// text may begin a block of code, a link or HTML.
fn comment(text: &str) -> String {
    let mut out = String::new();
    for c in one_line(text).chars() {
        if "\\`<[~".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

fn doc(text: &str, indent: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    format!("{indent}/// {}\n", comment(text))
}

fn ty(m: &Model, t: &Ty) -> String {
    match t {
        Ty::Any => "alligator::Value".into(),
        Ty::Null => "()".into(),
        Ty::Bool => "bool".into(),
        Ty::Int(Some(min), _) if *min >= 0 => "u64".into(),
        Ty::Int(..) => "i64".into(),
        Ty::Float => "f64".into(),
        Ty::Text => "String".into(),
        Ty::Bytes => "Vec<u8>".into(),
        Ty::PeerId => "PeerId".into(),
        Ty::List(t) => format!("Vec<{}>", ty(m, t)),
        Ty::Map(t) => format!("BTreeMap<MapKey, {}>", ty(m, t)),
        Ty::Nullable(t) => format!("Option<{}>", ty(m, t)),
        Ty::OneOf(_, base) => ty(m, base),
        Ty::Def(i) => m.defs[*i].name.clone(),
    }
}

fn field_ty(m: &Model, f: &Field) -> String {
    let t = ty(m, &f.ty);
    if f.optional {
        format!("Option<{t}>")
    } else {
        t
    }
}

/// Type of an argument and how it becomes the owned type.
fn param(m: &Model, f: &Field) -> (String, String) {
    let (borrowed, owned) = match f.ty {
        Ty::Text => ("&str", "str::to_string"),
        Ty::Bytes => ("&[u8]", "<[u8]>::to_vec"),
        _ => return (field_ty(m, f), f.name.clone()),
    };
    if f.optional {
        (
            format!("Option<{borrowed}>"),
            format!("{}.map({owned})", f.name),
        )
    } else {
        let how = owned.rsplit(':').next().unwrap_or_default();
        (borrowed.into(), format!("{}.{how}()", f.name))
    }
}

/// An item as it is, or left alone by `rustfmt` if it would break one of its lines.
fn item(doc: String, code: String) -> String {
    let long = code.lines().any(|l| l.chars().count() > WIDTH);
    let skip = if long { "#[rustfmt::skip]\n" } else { "" };
    format!("{doc}{skip}{code}\n\n")
}

fn def(m: &Model, d: &Def) -> String {
    let n = &d.name;
    let mut derive = "#[derive(Clone, Debug, PartialEq)]\n";
    let mut s = String::new();
    match &d.form {
        Form::Struct(fields) if fields.is_empty() => s += &format!("pub struct {n} {{}}"),
        Form::Struct(fields) => {
            s += &format!("pub struct {n} {{\n");
            for f in fields {
                s += &format!(
                    "{}    pub {}: {},\n",
                    doc(&f.desc, "    "),
                    f.name,
                    field_ty(m, f)
                );
            }
            s += "}";
        }
        Form::Tuple(fields) => {
            let t: Vec<String> = fields
                .iter()
                .map(|f| format!("pub {}", field_ty(m, f)))
                .collect();
            s += &format!("pub struct {n}({});", t.join(", "));
        }
        Form::Enum(values) => {
            derive = "#[derive(Clone, Copy, Debug, PartialEq, Eq)]\n";
            let v: String = values
                .iter()
                .map(|v| format!("    {},\n", v.name))
                .collect();
            s += &format!("pub enum {n} {{\n{v}}}");
        }
        Form::Union(variants) => {
            let v: String = variants
                .iter()
                .map(|v| format!("    {}({}),\n", v.name, ty(m, &v.ty)))
                .collect();
            s += &format!("pub enum {n} {{\n{v}}}");
        }
    }
    item(doc(&d.desc, ""), format!("{derive}{s}"))
}

/// How a type travels: `impl Wire`, for the private module.
fn wire(d: &Def) -> String {
    let n = &d.name;
    let (write, read) = match &d.form {
        Form::Struct(fields) => {
            let mut w = String::from("let mut m = Vec::new();\n");
            let known: Vec<String> = fields.iter().map(|f| string(&f.key)).collect();
            let mut r = format!(
                "let mut m = fields(v, &[{}], left)?;\n            Ok(Self {{\n",
                known.join(", ")
            );
            for f in fields {
                let opt = if f.optional { "_opt" } else { "" };
                let key = string(&f.key);
                w += &format!("            put{opt}(&mut m, {key}, self.{});\n", f.name);
                r += &format!(
                    "                {}: field{opt}(&mut m, {key}, left)?,\n",
                    f.name
                );
            }
            if fields.is_empty() {
                (w, r) = (
                    "let m = Vec::new();\n".into(),
                    "fields(v, &[], left)?;\n            Ok(Self {\n".into(),
                );
            }
            (w + "            Value::Map(m)", r + "            })")
        }
        Form::Tuple(fields) => {
            let mut w = String::from("let mut a = Vec::new();\n");
            let mut r = format!(
                "let mut a = elems(v, {}, left)?;\n            Ok(Self(\n",
                fields.len()
            );
            for (i, f) in fields.iter().enumerate() {
                let opt = if f.optional { "_opt" } else { "" };
                w += &format!("            push{opt}(&mut a, self.{i});\n");
                r += &format!("                elem{opt}(&mut a, {i}, left)?,\n");
            }
            if fields.is_empty() {
                (w, r) = (
                    "let a = Vec::new();\n".into(),
                    "elems(v, 0, left)?;\n            Ok(Self(\n".into(),
                );
            }
            (
                w + "            Value::Array(list(a))",
                r + "            ))",
            )
        }
        Form::Enum(values) => {
            let w: String = values
                .iter()
                .map(|v| {
                    format!(
                        "                Self::{} => {},\n",
                        v.name,
                        string(&v.value)
                    )
                })
                .collect();
            let r: String = values
                .iter()
                .map(|v| {
                    format!(
                        "                {} => Ok(Self::{}),\n",
                        string(&v.value),
                        v.name
                    )
                })
                .collect();
            (
                format!("Value::Text(match self {{\n{w}            }}.into())"),
                format!(
                    "match String::read(v, left)?.as_str() {{\n{r}                _ => Err(\": enum\".into()),\n            }}"
                ),
            )
        }
        Form::Union(variants) => {
            let w: String = variants
                .iter()
                .map(|v| format!("                Self::{}(x) => x.write(),\n", v.name))
                .collect();
            let r: String = variants
                .iter()
                .map(|v| format!("form(&mut best, &v, Self::{});\n            ", v.name))
                .collect();
            (
                format!("match self {{\n{w}            }}"),
                format!(
                    "let mut best = None;\n            {r}let (x, n) = best.ok_or(\": type\")?;\n            *left += n;\n            Ok(x)"
                ),
            )
        }
    };
    format!(
        "\n    impl Wire for {n} {{\n        fn write(self) -> Value {{\n            {write}\n        }}\n        fn read(v: Value, left: &mut usize) -> Result<Self, String> {{\n            {read}\n        }}\n    }}\n"
    )
}

fn function(m: &Model, f: &Function) -> String {
    let desc = if f.desc.is_empty() {
        format!("calls {}", f.method)
    } else {
        f.desc.clone()
    };
    let mut docs = doc(&desc, "");
    let mut params = vec![
        ("node".to_string(), "&NodeRef".to_string()),
        ("peer".into(), "impl Into<Peer<'_>>".into()),
    ];
    let mut args = String::new();
    match &f.params {
        None => {
            params.push(("args".into(), "Vec<alligator::Value>".into()));
            args += "    let args = args.into_iter().map(Some).collect();\n";
        }
        Some(p) if p.is_empty() => args += "    let args = Vec::new();\n",
        Some(p) => {
            args += "    let mut args = Vec::new();\n";
            for p in p {
                let (t, owned) = param(m, p);
                params.push((p.name.clone(), t));
                let opt = if p.optional { "_opt" } else { "" };
                args += &format!("    wire::push{opt}(&mut args, {owned});\n");
                if !p.desc.is_empty() {
                    docs += &format!("///\n{}", doc(&format!("{}: {}", p.name, p.desc), ""));
                }
            }
        }
    }
    let old = f.old.as_ref();
    let old = old.map_or(String::new(), |o| {
        format!("#[deprecated(note = \"{o}\")]\n")
    });
    let (input, item_ty, result) = (ty(m, &f.input), ty(m, &f.item), ty(m, &f.result));
    let (how, returns) = match f.kind {
        KIND_CALL => ("call", result),
        KIND_NOTIFY => ("notify", "()".into()),
        KIND_INPUT => ("sink", result),
        KIND_OUTPUT => ("source", format!("Stream<Infallible, {item_ty}, {result}>")),
        KIND_DUPLEX => ("duplex", format!("Stream<{input}, {item_ty}, {result}>")),
        _ => return String::new(),
    };
    if f.kind == KIND_INPUT {
        params.push(("input".into(), format!("impl IntoIterator<Item = {input}>")));
    }
    params.push(("options".into(), "&ConnectOptions".into()));
    let input = if f.kind == KIND_INPUT { "input, " } else { "" };
    let params: String = params
        .iter()
        .map(|(n, t)| format!("    {n}: {t},\n"))
        .collect();
    let code = format!(
        "{old}pub async fn {}(\n{params}) -> Result<{returns}, CallError> {{\n    let method = {};\n{args}    wire::{how}(node, peer.into(), method, args, {input}options).await\n}}",
        f.name,
        string(&f.method),
    );
    item(docs, code)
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
    s += &used_blocks(STREAMS, &s);
    let impls: String = m.defs.iter().map(wire).collect();
    let wire = used_blocks(WIRE, &format!("{s}{impls}"));
    let uses: &[(&str, &str)] = &[
        ("BTreeMap", "use std::collections::BTreeMap;\n"),
        ("Infallible", "use std::convert::Infallible;\n"),
        ("PhantomData", "use std::marker::PhantomData;\n"),
    ];
    let uses: String = uses
        .iter()
        .filter(|(w, _)| s.contains(w))
        .map(|(_, u)| *u)
        .collect();
    let uses = if uses.is_empty() { uses } else { uses + "\n" };
    format!(
        "{head}#![allow(dead_code, clippy::all)]\n\n{uses}use alligator::{{BalanceOptions, CallError, ConnectOptions, NodeRef, PeerId}};\n\n{s}/// The types of this file as values of the protocol and back.\n#[rustfmt::skip]\nmod wire {{\n{}{impls}}}\n",
        wire.trim_end_matches('\n').to_string() + "\n",
    )
}
