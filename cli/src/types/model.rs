//! What a node offers, ready to be written in a programming language (PLANUNG PN1): the
//! functions from `$manifest` and their types from the schemas of `$describe` (SPEC 7.2),
//! with all names given. A form this program does not know becomes the general value type.

use alligator::admin_client::{Outdated, map_get, outdated};
use alligator::cbor::Value;
use alligator::manifest::Method;
use alligator::schema::schema_fault;

use super::names::{Names, new_names, one_line, take_function, take_name, words};

/// How a language writes names, and which ones it or the generated file needs itself.
pub struct Style {
    pub function: fn(&[String]) -> String,
    pub param: fn(&[String]) -> String,
    /// Names of fields; `None`: they stay as they are in the protocol.
    pub field: Option<fn(&[String]) -> String>,
    /// Lists of allowed numbers are types of their own (`1 | 2`).
    pub literals: bool,
    /// Reserved words of the language, then what the generated file uses for itself.
    pub keywords: &'static [&'static str],
    pub functions: &'static [&'static str],
    pub params: &'static [&'static str],
    pub types: &'static [&'static str],
}

/// A type; `Def` is one of `Model::defs`.
#[derive(Clone, Debug, PartialEq)]
pub enum Ty {
    Any,
    Null,
    Bool,
    /// From `min` to `max`, as far as the schema says.
    Int(Option<i128>, Option<i128>),
    Float,
    Text,
    Bytes,
    PeerId,
    List(Box<Ty>),
    /// Keys are texts or integers (SPEC 5.4, W5).
    Map(Box<Ty>),
    /// The type or `null`.
    Nullable(Box<Ty>),
    /// Only these values of the type (`Style::literals`).
    OneOf(Vec<Value>, Box<Ty>),
    Def(usize),
}

pub struct Field {
    /// Key in the protocol; empty in a tuple.
    pub key: String,
    pub name: String,
    pub ty: Ty,
    pub optional: bool,
    pub desc: String,
}

/// One form of a union: `name` within the union, `type_name` for a type of its own.
pub struct Variant {
    pub name: String,
    pub type_name: String,
    pub ty: Ty,
}

/// A text of an enum: `name` within it, `const_name` outside.
pub struct EnumValue {
    pub name: String,
    pub const_name: String,
    pub value: String,
}

pub enum Form {
    Struct(Vec<Field>),
    Tuple(Vec<Field>),
    Enum(Vec<EnumValue>),
    Union(Vec<Variant>),
}

/// A type with a name.
pub struct Def {
    pub name: String,
    pub desc: String,
    pub form: Form,
}

pub struct Function {
    /// Name in the protocol.
    pub method: String,
    pub kind: u8,
    pub name: String,
    pub desc: String,
    /// What to do instead, if the method is an old one (SPEC 7.3); only plain characters.
    pub old: Option<String>,
    /// `None`: the node says nothing about the arguments.
    pub params: Option<Vec<Field>>,
    pub input: Ty,
    pub item: Ty,
    pub result: Ty,
    pub item_schema: Value,
    pub result_schema: Value,
    /// The types this function brings along, in `Model::defs`.
    pub defs: std::ops::Range<usize>,
}

pub struct Model {
    pub functions: Vec<Function>,
    pub defs: Vec<Def>,
}

fn text(v: &Value, key: &str) -> String {
    match map_get(v, key) {
        Some(Value::Text(t)) => t.clone(),
        _ => String::new(),
    }
}

fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    match map_get(v, key) {
        Some(Value::Array(a)) => a,
        _ => &[],
    }
}

fn int(v: &Value, key: &str) -> Option<i128> {
    match map_get(v, key) {
        Some(Value::Int(i)) => Some(*i),
        _ => None,
    }
}

fn is_opt(s: &Value) -> bool {
    matches!(map_get(s, "opt"), Some(Value::Bool(true)))
}

fn any_schema(opt: bool) -> Value {
    let mut m = vec![(Value::Text("t".into()), Value::Text("any".into()))];
    if opt {
        m.push((Value::Text("opt".into()), Value::Bool(true)));
    }
    Value::Map(m)
}

/// The schema with only what this program knows: an unknown or broken form (a newer version
/// of the protocol) becomes `any`, unknown keys are left out.
pub fn known_schema(s: &Value) -> Value {
    let any = any_schema(is_opt(s));
    let Value::Map(m) = s else { return any };
    let known = |v: &Value| {
        Value::Array(match v {
            Value::Array(a) => a.iter().map(known_schema).collect(),
            _ => Vec::new(),
        })
    };
    let mut out = Vec::new();
    for (k, v) in m {
        let Value::Text(key) = k else { continue };
        let v = match (key.as_str(), v) {
            ("t" | "opt" | "min" | "max" | "enum" | "desc", _) => v.clone(),
            ("items" | "values", _) => known_schema(v),
            ("elems", _) => known(v),
            ("fields", Value::Map(f)) => Value::Map(
                f.iter()
                    .map(|(k, v)| (k.clone(), known_schema(v)))
                    .collect(),
            ),
            _ => continue,
        };
        out.push((k.clone(), v));
    }
    let out = Value::Map(out);
    if schema_fault(&out).is_some() {
        any
    } else {
        out
    }
}

struct Builder<'a> {
    style: &'a Style,
    types: Names,
    defs: Vec<Def>,
    /// The schema of each of `defs`: the same one again is the same type.
    schemas: Vec<Value>,
}

/// The schema without what belongs to the place where it is used.
fn without_place(s: &Value) -> Value {
    let Value::Map(m) = s else { return s.clone() };
    let place = |k: &Value| matches!(k, Value::Text(k) if k == "opt" || k == "desc");
    Value::Map(m.iter().filter(|(k, _)| !place(k)).cloned().collect())
}

fn path_with(path: &[String], more: &[String]) -> Vec<String> {
    [path, more].concat()
}

fn word(s: &str) -> Vec<String> {
    vec![s.to_string()]
}

/// The words of a name, else `fallback` (one with nothing usable in it).
fn words_or(s: &str, fallback: &str) -> Vec<String> {
    let w = words(s);
    if w.is_empty() { word(fallback) } else { w }
}

/// A description that is short enough to be the name of an argument, e.g. `peer-id`.
fn short_name(desc: &str) -> Option<Vec<String>> {
    let plain = desc.starts_with(|c: char| c.is_ascii_alphabetic())
        && desc.len() <= 24
        && (desc.chars()).all(|c| c.is_ascii_alphanumeric() || " -_".contains(c));
    let w = words(desc);
    (plain && w.len() <= 3).then_some(w)
}

fn define(b: &mut Builder, s: &Value, path: &[String], form: Form) -> Ty {
    let name = take_name(&mut b.types, super::names::pascal(path));
    add_def(b, s, name, form)
}

fn add_def(b: &mut Builder, s: &Value, name: String, form: Form) -> Ty {
    let desc = one_line(&text(s, "desc"));
    b.defs.push(Def { name, desc, form });
    b.schemas.push(without_place(s));
    Ty::Def(b.defs.len() - 1)
}

/// The allowed values if they are all texts: these become an enum.
fn enum_texts(s: &Value) -> Option<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for v in list(s, "enum") {
        let Value::Text(t) = v else { return None };
        if !out.contains(t) {
            out.push(t.clone());
        }
    }
    (!out.is_empty()).then_some(out)
}

/// The type of the allowed values if they are not all texts.
fn enum_base(s: &Value) -> Ty {
    let values = list(s, "enum");
    let ints = values.iter().map(|v| match v {
        Value::Int(i) => Some(*i),
        _ => None,
    });
    match ints.collect::<Option<Vec<i128>>>() {
        Some(i) if !i.is_empty() => Ty::Int(i.iter().min().copied(), i.iter().max().copied()),
        _ => Ty::Any,
    }
}

/// The type of a field, an argument or an element: its description is told there.
fn part_ty(b: &mut Builder, s: &Value, path: &[String]) -> Ty {
    ty(b, &without_place(s), path)
}

fn ty(b: &mut Builder, s: &Value, path: &[String]) -> Ty {
    let t = text(s, "t");
    let plain = without_place(s);
    if let Some(i) = b.schemas.iter().position(|x| *x == plain) {
        return Ty::Def(i);
    }
    if let (true, Some(values)) = (t == "enum" || t == "str", enum_texts(s)) {
        let mut names = new_names(&[&["Self"]]);
        let type_name = take_name(&mut b.types, super::names::pascal(path));
        let values = values.into_iter().map(|value| {
            let name = super::names::pascal(&words_or(&value, "Value"));
            let name = take_name(&mut names, name);
            EnumValue {
                const_name: take_name(&mut b.types, format!("{type_name}{name}")),
                name,
                value,
            }
        });
        let form = Form::Enum(values.collect());
        return add_def(b, s, type_name, form);
    }
    let base = match t.as_str() {
        "null" => Ty::Null,
        "bool" => Ty::Bool,
        "int" => Ty::Int(int(s, "min"), int(s, "max")),
        "uint" => Ty::Int(Some(int(s, "min").unwrap_or(0).max(0)), int(s, "max")),
        "float" => Ty::Float,
        "str" => Ty::Text,
        "bytes" => Ty::Bytes,
        "peer-id" => Ty::PeerId,
        "array" => Ty::List(Box::new(inner(b, s, "items", path, "Item"))),
        "map" => Ty::Map(Box::new(inner(b, s, "values", path, "Value"))),
        "struct" => {
            let fields = struct_fields(b, s, path);
            define(b, s, path, Form::Struct(fields))
        }
        "tuple" => {
            let fields = elems(b, list(s, "elems"), path, "Elem", b.style.field, &[]);
            define(b, s, path, Form::Tuple(fields))
        }
        "union" => union(b, s, path),
        "enum" => enum_base(s),
        _ => Ty::Any,
    };
    let values = list(s, "enum");
    if values.is_empty() || !b.style.literals {
        return base;
    }
    Ty::OneOf(values.to_vec(), Box::new(base))
}

fn inner(b: &mut Builder, s: &Value, key: &str, path: &[String], name: &str) -> Ty {
    match map_get(s, key) {
        Some(x) => ty(b, x, &path_with(path, &word(name))),
        None => Ty::Any,
    }
}

fn struct_fields(b: &mut Builder, s: &Value, path: &[String]) -> Vec<Field> {
    let Some(Value::Map(m)) = map_get(s, "fields") else {
        return Vec::new();
    };
    let mut names = new_names(&[b.style.keywords]);
    let mut out = Vec::new();
    for (k, f) in m {
        let Value::Text(key) = k else { continue };
        let w = words_or(key, "field");
        let name = match b.style.field {
            Some(style) => take_name(&mut names, style(&w)),
            None => key.clone(),
        };
        out.push(Field {
            key: key.clone(),
            name,
            ty: part_ty(b, f, &path_with(path, &w)),
            optional: is_opt(f),
            desc: one_line(&text(f, "desc")),
        });
    }
    out
}

/// Arguments and the elements of a tuple: named by a short description, else by their place.
fn elems(
    b: &mut Builder,
    list: &[Value],
    path: &[String],
    place: &str,
    style: Option<fn(&[String]) -> String>,
    reserved: &'static [&'static str],
) -> Vec<Field> {
    let mut names = new_names(&[b.style.keywords, reserved]);
    let mut out = Vec::new();
    for (i, e) in list.iter().enumerate() {
        let desc = one_line(&text(e, "desc"));
        let short = short_name(&desc);
        let desc = if short.is_some() { String::new() } else { desc };
        let w = short.unwrap_or_else(|| word(&format!("{place}{}", i + 1)));
        out.push(Field {
            key: String::new(),
            name: take_name(&mut names, style.unwrap_or(super::names::camel)(&w)),
            ty: part_ty(b, e, &path_with(path, &w)),
            optional: is_opt(e),
            desc,
        });
    }
    out
}

/// The forms of a union without those of `null`; unions in it count as their forms.
fn union_forms<'a>(s: &'a Value, out: &mut Vec<&'a Value>, null: &mut bool) {
    for f in list(s, "elems") {
        match text(f, "t").as_str() {
            "union" => union_forms(f, out, null),
            "null" => *null = true,
            _ => out.push(f),
        }
    }
}

fn form_name(s: &Value) -> &'static str {
    match text(s, "t").as_str() {
        "bool" => "Bool",
        "int" => "Int",
        "uint" => "Uint",
        "float" => "Float",
        "str" => "Text",
        "bytes" => "Bytes",
        "peer-id" => "PeerId",
        "array" => "List",
        "map" => "Map",
        "struct" => "Struct",
        "tuple" => "Tuple",
        _ => "Enum",
    }
}

fn union(b: &mut Builder, s: &Value, path: &[String]) -> Ty {
    let (mut forms, mut null) = (Vec::new(), false);
    union_forms(s, &mut forms, &mut null);
    let texts = |f: &Value| text(f, "t") == "enum" && enum_texts(f).is_some();
    let any = |f: &&Value| match text(f, "t").as_str() {
        "any" => true,
        // values of any type
        "enum" => !b.style.literals && !texts(f) && enum_base(f) == Ty::Any,
        _ => false,
    };
    if forms.iter().any(any) {
        return Ty::Any;
    }
    let ty = match forms.as_slice() {
        [] => return Ty::Null,
        [one] => ty(b, one, path),
        _ => {
            let mut names = new_names(&[&["Self"]]);
            let mut variants: Vec<Variant> = Vec::new();
            for f in forms {
                let form = path_with(path, &word(form_name(f)));
                let t = ty(b, f, &form);
                if variants.iter().any(|v| v.ty == t) {
                    continue;
                }
                let type_name = match &t {
                    Ty::Def(i) => b.defs[*i].name.clone(),
                    _ => take_name(&mut b.types, super::names::pascal(&form)),
                };
                variants.push(Variant {
                    name: take_name(&mut names, form_name(f).into()),
                    type_name,
                    ty: t,
                });
            }
            match variants.len() {
                1 => variants.remove(0).ty,
                _ => define(b, s, path, Form::Union(variants)),
            }
        }
    };
    if null { Ty::Nullable(Box::new(ty)) } else { ty }
}

/// The part of `prefix` that function names leave out: up to its last separator.
fn stem(prefix: &str) -> &str {
    let end = prefix.rfind(['.', '/', ':']);
    end.map_or("", |i| &prefix[..=i])
}

/// The functions of `methods` in their order. Names are given in the order of the IDs, so a
/// new method (with a higher ID, SPEC 7) does not change those of the older ones.
/// `offered` are all methods of the node, `methods` those that go into the file.
pub fn build(
    methods: &[Method],
    offered: &[Method],
    described: &Value,
    prefix: &str,
    style: &Style,
) -> Model {
    let mut order: Vec<usize> = (0..methods.len()).collect();
    order.sort_by_key(|i| methods[*i].id);
    let mut names = new_names(&[style.keywords, style.functions]);
    let mut b = Builder {
        style,
        types: new_names(&[style.types]),
        defs: Vec::new(),
        schemas: Vec::new(),
    };
    let mut named: Vec<(usize, Vec<String>, String)> = Vec::new();
    for i in order {
        let m = &methods[i];
        let short = m.name.strip_prefix(stem(prefix)).unwrap_or(&m.name);
        let w = words_or(short, &format!("method{}", m.id));
        let name = take_function(&mut names, (style.function)(&w), m.id);
        // in Go functions and types share their names
        take_name(&mut b.types, name.clone());
        named.push((i, w, name));
    }
    let old: Vec<Option<String>> = (methods.iter())
        .map(|m| match outdated(offered, described, &m.name)? {
            Outdated::Ending => Some("the node is going to take this method away".into()),
            Outdated::ReplacedBy(next) => {
                let here = named.iter().find(|(i, ..)| methods[*i].name == next);
                Some(match here {
                    Some((_, _, function)) => format!("use {function}, which calls {next}"),
                    None => format!("use the method {next}"),
                })
            }
        })
        .collect();
    let mut functions: Vec<(usize, Function)> = Vec::new();
    for (i, w, name) in named {
        let m = &methods[i];
        let none = Value::Map(Vec::new());
        let d = map_get(described, &m.name).unwrap_or(&none);
        let first = b.defs.len();
        let schema = |k: &str| map_get(d, k).map_or(any_schema(false), known_schema);
        let args = schema("args");
        let params = (text(&args, "t") == "tuple").then(|| {
            elems(
                &mut b,
                list(&args, "elems"),
                &w,
                "Arg",
                Some(style.param),
                style.params,
            )
        });
        let mut part = |k: &str, name: &str| ty(&mut b, &schema(k), &path_with(&w, &word(name)));
        let f = Function {
            method: m.name.clone(),
            kind: m.kind,
            name,
            desc: one_line(&text(d, "desc")),
            old: old[i].clone(),
            params,
            // only what the kind of the method has (SPEC 6)
            input: if m.kind & 5 == 1 {
                part("input", "Input")
            } else {
                Ty::Null
            },
            item: if m.kind & 6 == 2 {
                part("item", "Item")
            } else {
                Ty::Null
            },
            result: if m.kind < 4 {
                part("result", "Result")
            } else {
                Ty::Null
            },
            item_schema: schema("item"),
            result_schema: schema("result"),
            defs: first..b.defs.len(),
        };
        functions.push((i, f));
    }
    functions.sort_by_key(|(i, _)| *i);
    Model {
        functions: functions.into_iter().map(|(_, f)| f).collect(),
        defs: b.defs,
    }
}

/// The blocks of `code` that `body` uses, also through other blocks. A block starts with a
/// line `//# word…`; it is used if one of the words occurs.
pub fn used_blocks(code: &str, body: &str) -> String {
    let blocks: Vec<(Vec<&str>, &str)> = code
        .split("//# ")
        .skip(1)
        .filter_map(|b| b.split_once('\n'))
        .map(|(names, text)| (names.split_whitespace().collect(), text))
        .collect();
    let mut used = vec![false; blocks.len()];
    let mut seen = body.to_string();
    let part = |c: char| c.is_alphanumeric() || c == '_' || c == '$';
    loop {
        let next = blocks.iter().enumerate().position(|(i, (names, _))| {
            !used[i] && seen.split(|c| !part(c)).any(|w| names.contains(&w))
        });
        let Some(i) = next else { break };
        used[i] = true;
        seen.push_str(blocks[i].1);
    }
    let texts = blocks.iter().zip(used).filter(|(_, u)| *u);
    texts.map(|((_, t), _)| *t).collect()
}
