//! The generated Go (PLANUNG PN1). What a node sends is read into the types of the file, and
//! a value that does not fit is an error with its place, like in the library.

use alligator::manifest::{KIND_CALL, KIND_DUPLEX, KIND_INPUT, KIND_NOTIFY, KIND_OUTPUT};

use super::model::{Def, Field, Form, Function, Model, Style, Ty, Variant, used_blocks};
use super::names::{camel, pascal, quoted};

pub const STYLE: Style = Style {
    function: pascal,
    param,
    field: Some(pascal),
    literals: false,
    keywords: &[
        "break",
        "case",
        "chan",
        "const",
        "continue",
        "default",
        "defer",
        "else",
        "fallthrough",
        "for",
        "func",
        "go",
        "goto",
        "if",
        "import",
        "interface",
        "map",
        "package",
        "range",
        "return",
        "select",
        "struct",
        "switch",
        "type",
        "var",
    ],
    functions: TYPES,
    params: &[
        "alligator",
        "any",
        "append",
        "arguments",
        "bool",
        "byte",
        "conn",
        "context",
        "ctx",
        "err",
        "error",
        "false",
        "float64",
        "input",
        "int64",
        "iter",
        "nil",
        "node",
        "none",
        "o",
        "optional",
        "optionalNil",
        "peer",
        "raw",
        "string",
        "true",
        "typed",
        "uint64",
        "v",
    ],
    types: TYPES,
};

/// What the helpers define, or name in lower case with `read` and `write` in front.
const TYPES: &[&str] = &[
    "Any",
    "BytesOrNull",
    "Elems",
    "Fields",
    "Float",
    "Int",
    "Items",
    "List",
    "ListOrNull",
    "Map",
    "MapOrNull",
    "Null",
    "OneOf",
    "OrNil",
    "PeerID",
    "Pointer",
    "Stream",
    "StreamCloseSend",
    "StreamRecv",
    "StreamResult",
    "StreamSend",
    "Type",
    "Value",
];

/// The helpers for a type begin with `read` or `write`: an argument must not hide them.
fn param(words: &[String]) -> String {
    let s = camel(words);
    if s.starts_with("read") || s.starts_with("write") {
        s + "_"
    } else {
        s
    }
}

const HELPERS: &str = include_str!("../../templates/types/helpers.go");

fn escape(c: char) -> String {
    let n = c as u32;
    if n < 0x10000 {
        format!("\\u{n:04x}")
    } else {
        format!("\\U{n:08x}")
    }
}

fn string(s: &str) -> String {
    quoted(s, escape)
}

/// Types that can be nil themselves; others need a pointer for that.
fn nilable(m: &Model, t: &Ty) -> bool {
    match t {
        Ty::Any | Ty::Bytes | Ty::List(_) | Ty::Map(_) => true,
        Ty::Def(i) => matches!(m.defs[*i].form, Form::Union(_)),
        _ => false,
    }
}

fn unsigned(t: &Ty) -> bool {
    matches!(t, Ty::Int(Some(min), _) if *min >= 0)
}

fn ty(m: &Model, t: &Ty) -> String {
    match t {
        Ty::Any => "any".into(),
        Ty::Null => "struct{}".into(),
        Ty::Bool => "bool".into(),
        t @ Ty::Int(..) => if unsigned(t) { "uint64" } else { "int64" }.into(),
        Ty::Float => "float64".into(),
        Ty::Text => "string".into(),
        Ty::Bytes => "[]byte".into(),
        Ty::PeerId => "alligator.PeerID".into(),
        Ty::List(t) => format!("[]{}", ty(m, t)),
        Ty::Map(t) => format!("map[any]{}", ty(m, t)),
        Ty::Nullable(t) if nilable(m, t) => ty(m, t),
        Ty::Nullable(t) => format!("*{}", ty(m, t)),
        Ty::OneOf(_, base) => ty(m, base),
        Ty::Def(i) => m.defs[*i].name.clone(),
    }
}

/// The type of something that can be left out: nil then.
fn optional(m: &Model, t: &Ty) -> String {
    if nilable(m, t) {
        ty(m, t)
    } else {
        format!("*{}", ty(m, t))
    }
}

fn reader(m: &Model, t: &Ty) -> String {
    match t {
        Ty::Any => "readAny".into(),
        Ty::Null => "readNull".into(),
        Ty::Bool | Ty::Text | Ty::Bytes => format!("readType[{}]", ty(m, t)),
        Ty::Int(..) if unsigned(t) => "readType[uint64]".into(),
        Ty::Int(..) => "readInt".into(),
        Ty::Float => "readFloat".into(),
        Ty::PeerId => "readPeerID".into(),
        Ty::List(t) => format!("readList({})", reader(m, t)),
        Ty::Map(t) => format!("readMap({})", reader(m, t)),
        Ty::Nullable(t) if nilable(m, t) => format!("readOrNil({})", reader(m, t)),
        Ty::Nullable(t) => format!("readPointer({})", reader(m, t)),
        Ty::OneOf(_, base) => reader(m, base),
        Ty::Def(i) => format!("read{}", m.defs[*i].name),
    }
}

fn writer(m: &Model, t: &Ty) -> String {
    match t {
        Ty::Null => "writeNull".into(),
        Ty::PeerId => "writePeerID".into(),
        Ty::List(t) => format!("writeList({})", writer(m, t)),
        Ty::Map(t) => format!("writeMap({})", writer(m, t)),
        Ty::Nullable(t) => match &**t {
            Ty::Bytes => "writeBytesOrNull".into(),
            Ty::List(t) => format!("writeListOrNull({})", writer(m, t)),
            Ty::Map(t) => format!("writeMapOrNull({})", writer(m, t)),
            // the writer of a union takes nil
            t if nilable(m, t) => writer(m, t),
            t => format!("writePointer({})", writer(m, t)),
        },
        Ty::OneOf(_, base) => writer(m, base),
        Ty::Def(i) => format!("write{}", m.defs[*i].name),
        _ => format!("writeValue[{}]", ty(m, t)),
    }
}

/// `x` as a value of the protocol.
fn write(m: &Model, t: &Ty, x: &str) -> String {
    let w = writer(m, t);
    if w.starts_with("writeValue[") {
        x.into()
    } else {
        format!("{w}({x})")
    }
}

/// The arguments of a call or the elements of a tuple as a list.
fn write_list(m: &Model, fields: &[Field], on: &str) -> String {
    let one = |f: &Field| {
        let x = format!("{on}{}", f.name);
        match f.optional {
            false => write(m, &f.ty, &x),
            true if nilable(m, &f.ty) => {
                format!("optionalNil({x} == nil, {})", write(m, &f.ty, &x))
            }
            true => format!("optional({x}, {})", writer(m, &f.ty)),
        }
    };
    let list: Vec<String> = fields.iter().map(one).collect();
    if fields.iter().any(|f| f.optional) {
        format!("arguments({})", list.join(", "))
    } else {
        format!("[]any{{{}}}", list.join(", "))
    }
}

fn comment(text: &str, indent: &str) -> String {
    format!("{indent}// {text}\n")
}

/// Lines of `name type`, aligned like gofmt does it: up to the next comment.
fn aligned(rows: &[(String, String, String)]) -> String {
    let mut out = String::new();
    let mut at = 0;
    while at < rows.len() {
        let more = rows[at + 1..].iter().take_while(|r| r.0.is_empty()).count();
        let run = &rows[at..=at + more];
        let w = run.iter().map(|r| r.1.len()).max().unwrap_or(0);
        for (comment, name, rest) in run {
            out += &format!("{comment}\t{name:<w$} {rest}\n");
        }
        at += more + 1;
    }
    out
}

fn struct_type(m: &Model, d: &Def, fields: &[Field]) -> String {
    let rows: Vec<_> = fields
        .iter()
        .map(|f| {
            let t = if f.optional {
                optional(m, &f.ty)
            } else {
                ty(m, &f.ty)
            };
            // the name first: gofmt would take some texts for a list or a heading
            let c = if f.desc.is_empty() {
                String::new()
            } else {
                comment(&format!("{}: {}", f.name, f.desc), "\t")
            };
            (c, f.name.clone(), t)
        })
        .collect();
    if rows.is_empty() {
        return format!("type {} struct{{}}\n\n", d.name);
    }
    format!("type {} struct {{\n{}}}\n\n", d.name, aligned(&rows))
}

/// Reads the fields into `x`; `key` is the key or the place of a field.
fn read_fields(m: &Model, fields: &[Field], key: impl Fn(usize, &Field) -> String) -> String {
    let mut s = String::new();
    for (i, f) in fields.iter().enumerate() {
        let how = match f.optional {
            false => "field",
            true if nilable(m, &f.ty) => "fieldOrNil",
            true => "fieldPointer",
        };
        s += &format!(
            "\tx.{} = {how}(f, {}, {})\n",
            f.name,
            key(i, f),
            reader(m, &f.ty)
        );
    }
    s + "\treturn x, f.bad\n}\n\n"
}

fn read_head(name: &str) -> String {
    format!("func read{name}(v any, left *int) ({name}, *alligator.SchemaError) {{\n")
}

fn def(m: &Model, d: &Def) -> String {
    let n = &d.name;
    let doc = match (&d.desc, &d.form) {
        (t, Form::Union(_)) if t.is_empty() => {
            comment(&format!("{n} is one of its forms, or nil."), "")
        }
        (t, _) if t.is_empty() => String::new(),
        (t, _) => comment(&format!("{n}: {t}"), ""),
    };
    doc + &match &d.form {
        Form::Struct(fields) => {
            let mut s = struct_type(m, d, fields);
            s += &format!("func write{n}(x {n}) any {{\n\tm := map[any]any{{}}\n");
            for f in fields {
                let x = format!("x.{}", f.name);
                let key = string(&f.key);
                s += &match f.optional {
                    false => format!("\tm[{key}] = {}\n", write(m, &f.ty, &x)),
                    true => {
                        let inner = if nilable(m, &f.ty) {
                            x.clone()
                        } else {
                            format!("*{x}")
                        };
                        format!(
                            "\tif {x} != nil {{\n\t\tm[{key}] = {}\n\t}}\n",
                            write(m, &f.ty, &inner)
                        )
                    }
                };
            }
            s += "\treturn m\n}\n\n";
            let known: String = fields
                .iter()
                .map(|f| format!(", {}", string(&f.key)))
                .collect();
            s += &format!(
                "{}\tvar x {n}\n\tf := readFields(v, left{known})\n",
                read_head(n)
            );
            s + &read_fields(m, fields, |_, f| string(&f.key))
        }
        Form::Tuple(fields) => {
            let mut s = struct_type(m, d, fields);
            let list = write_list(m, fields, "x.");
            s += &format!("func write{n}(x {n}) any {{\n\treturn {list}\n}}\n\n");
            s += &format!(
                "{}\tvar x {n}\n\tf := readElems(v, left, {})\n",
                read_head(n),
                fields.len()
            );
            s + &read_fields(m, fields, |i, _| i.to_string())
        }
        Form::Enum(values) => {
            let rows: Vec<_> = values
                .iter()
                .map(|v| {
                    (
                        String::new(),
                        v.const_name.clone(),
                        format!("{n} = {}", string(&v.value)),
                    )
                })
                .collect();
            let all: String = values
                .iter()
                .map(|v| format!(", {}", v.const_name))
                .collect();
            format!(
                "type {n} string\n\nconst (\n{})\n\nfunc write{n}(x {n}) any {{\n\treturn string(x)\n}}\n\n{}\treturn readOneOf(v{all})\n}}\n\n",
                aligned(&rows),
                read_head(n),
            )
        }
        Form::Union(variants) => union(m, n, variants),
    }
}

/// A union is an interface that only its forms have.
fn union(m: &Model, n: &str, variants: &[Variant]) -> String {
    let mut s = format!("type {n} interface{{ is{n}() }}\n\n");
    for v in variants {
        if !matches!(v.ty, Ty::Def(_)) {
            s += &format!(
                "// {} is a {n}.\ntype {} {}\n\n",
                v.type_name,
                v.type_name,
                ty(m, &v.ty)
            );
        }
        s += &format!("func ({}) is{n}() {{}}\n\n", v.type_name);
    }
    s += &format!("func write{n}(x {n}) any {{\n\tswitch x := x.(type) {{\n");
    for v in variants {
        let x = match v.ty {
            Ty::Def(_) => "x".into(),
            _ => format!("{}(x)", ty(m, &v.ty)),
        };
        s += &format!(
            "\tcase {}:\n\t\treturn {}\n",
            v.type_name,
            write(m, &v.ty, &x)
        );
    }
    s += &format!(
        "\t}}\n\treturn nil\n}}\n\n{}\tvar best {n}\n\tleast := -1\n",
        read_head(n)
    );
    for (i, v) in variants.iter().enumerate() {
        let x = match v.ty {
            Ty::Def(_) => "x".into(),
            _ => format!("{}(x)", v.type_name),
        };
        s += &format!(
            "\tn{i} := 0\n\tif x, bad := {}(v, &n{i}); bad == nil && fewer(n{i}, &least) {{\n\t\tbest = {x}\n\t}}\n",
            reader(m, &v.ty)
        );
    }
    s + "\tif best == nil {\n\t\treturn nil, wrong(\"type\")\n\t}\n\t*left += least\n\treturn best, nil\n}\n\n"
}

fn function_doc(f: &Function) -> String {
    let desc = if f.desc.is_empty() {
        format!("calls {}.", f.method)
    } else {
        f.desc.clone()
    };
    let desc = super::names::one_line(&desc);
    let mut s = comment(&format!("{} {desc}", f.name), "");
    let params: Vec<&Field> = f
        .params
        .iter()
        .flatten()
        .filter(|p| !p.desc.is_empty())
        .collect();
    if !params.is_empty() {
        s += "//\n";
    }
    for p in params {
        s += &comment(&format!("{}: {}", p.name, p.desc), "");
    }
    s
}

fn function(m: &Model, f: &Function) -> String {
    let mut params = vec![
        "ctx context.Context".into(),
        "node *alligator.RunningNode".into(),
        "peer alligator.PeerID".into(),
    ];
    let args = match &f.params {
        None => {
            params.push("args []any".into());
            "args".into()
        }
        Some(p) => {
            params.extend(p.iter().map(|p| {
                let t = if p.optional {
                    optional(m, &p.ty)
                } else {
                    ty(m, &p.ty)
                };
                format!("{} {t}", p.name)
            }));
            if p.is_empty() {
                "nil".into()
            } else {
                write_list(m, p, "")
            }
        }
    };
    let no_result = f.result == Ty::Null;
    let (input, item, result) = (ty(m, &f.input), ty(m, &f.item), ty(m, &f.result));
    if f.kind == KIND_INPUT {
        params.push(format!("input iter.Seq[{input}]"));
    }
    params.push("o alligator.ConnectOptions".into());
    let method = string(&f.method);
    let connect = |none: &str| {
        format!(
            "\tconn, err := alligator.NodeConnect(ctx, node, peer, o)\n\tif err != nil {{\n\t\treturn {none}err\n\t}}\n"
        )
    };
    let none = if no_result {
        String::new()
    } else {
        "none, ".into()
    };
    let var = if no_result {
        String::new()
    } else {
        format!("\tvar none {result}\n")
    };
    let answer = match no_result {
        true => "\t_, err = typed(\"result\", v, err, readNull)\n\treturn err\n".to_string(),
        false => format!(
            "\treturn typed(\"result\", v, err, {})\n",
            reader(m, &f.result)
        ),
    };
    let returns = if no_result {
        "error".into()
    } else {
        format!("({result}, error)")
    };
    let stream = format!("Stream[{input}, {item}, {result}]");
    let spread = if args == "nil" {
        String::new()
    } else {
        format!(", {args}...")
    };
    let open = |kind: &str| {
        let write = if f.kind == KIND_DUPLEX {
            writer(m, &f.input)
        } else {
            "nil".into()
        };
        format!(
            "{}\traw, err := alligator.{kind}(ctx, conn, {method}{spread})\n\tif err != nil {{\n\t\treturn nil, err\n\t}}\n\treturn &{stream}{{raw, {write}, {}, {}}}, nil\n",
            connect("nil, "),
            reader(m, &f.item),
            reader(m, &f.result),
        )
    };
    let (returns, body) = match f.kind {
        KIND_CALL => (
            returns,
            format!(
                "\tv, err := alligator.NodeCall(ctx, node, peer, {method}, {args}, o)\n{answer}"
            ),
        ),
        KIND_NOTIFY => (
            "error".into(),
            format!(
                "{}\treturn alligator.Notify(ctx, conn, {method}{spread})\n",
                connect("")
            ),
        ),
        KIND_INPUT => (
            returns,
            format!(
                "{var}{}\tv, err := alligator.Sink(ctx, conn, {method}, {args}, writeItems(input, {}))\n{answer}",
                connect(&none),
                writer(m, &f.input),
            ),
        ),
        KIND_OUTPUT => (format!("(*{stream}, error)"), open("Source")),
        KIND_DUPLEX => (format!("(*{stream}, error)"), open("Duplex")),
        _ => return String::new(),
    };
    format!(
        "{}func {}({}) {returns} {{\n{body}}}\n\n",
        function_doc(f),
        f.name,
        params.join(", ")
    )
}

pub fn render(m: &Model, head: &str, package: &str) -> String {
    let mut s = String::new();
    for f in &m.functions {
        s += &function(m, f);
        s += &m.defs[f.defs.clone()]
            .iter()
            .map(|d| def(m, d))
            .collect::<String>();
    }
    s += &used_blocks(HELPERS, &s);
    let iter = if s.contains("iter.Seq") {
        "\t\"iter\"\n"
    } else {
        ""
    };
    let all = format!(
        "{head}\npackage {package}\n\nimport (\n\t\"context\"\n{iter}\n\talligator \"alligator.is/go\"\n)\n\n{s}"
    );
    format!("{}\n", all.trim_end())
}
