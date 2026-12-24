//! Texts of `$describe` in several languages (SPEC 7.2, PLANUNG MB2 to MB7): `desc` and `usage`
//! of a method and `desc` in its schemas are a text or a map from language to text. The answer
//! carries one text at each place, in the language the caller asked for. Same as
//! js/src/describe-text.ts, checked with vectors/schema.json.

use std::collections::BTreeMap;

use crate::cbor::Value;

/// Longest language a caller may ask for with `$describe`, in bytes (SPEC 7.2).
pub const LANG_MAX: usize = 35;

/// The language of the standard text: what a caller gets who names none, or one the node has not.
pub(crate) const STANDARD_LANG: &str = "en";

/// May `s` be a key of a map language → text? Only its form counts (BCP 47: `de`, `de-CH`,
/// `zh-Hant-TW`), not whether the language exists.
pub(crate) fn is_lang(s: &str) -> bool {
    let mut parts = s.split('-');
    let first = parts.next().unwrap_or_default();
    s.len() <= LANG_MAX
        && (2..=8).contains(&first.len())
        && first.bytes().all(|b| b.is_ascii_alphabetic())
        && parts.all(|p| (1..=8).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_alphanumeric()))
}

/// The language a call of `$describe` asks for: `[]` is the standard text (""), `[language]` has
/// at most [`LANG_MAX`] bytes. `None` for any other arguments (`ERROR 400`, SPEC 7.1). A language
/// the node has not, or none at all like "?", is no error: the standard text.
pub fn describe_lang(args: &[Value]) -> Option<&str> {
    match args {
        [] => Some(""),
        [Value::Text(lang)] if lang.len() <= LANG_MAX => Some(lang),
        _ => None,
    }
}

/// The text of a map language → text for `lang` (BCP 47, e.g. `de-CH`): exactly this language,
/// then without its last parts (`de`), then the standard text: `en`, otherwise the first language
/// in the alphabet. Case does not matter. A plain text is the same in every language; `None` if
/// `text` is neither.
pub fn pick_text(text: &Value, lang: &str) -> Option<String> {
    let map = match text {
        Value::Text(t) => return Some(t.clone()),
        Value::Map(m) => m,
        _ => return None,
    };
    let texts: BTreeMap<String, &String> = map
        .iter()
        .filter_map(|(k, v)| match (k, v) {
            (Value::Text(k), Value::Text(v)) => Some((k.to_ascii_lowercase(), v)),
            _ => None,
        })
        .collect();
    let lang = lang.to_ascii_lowercase();
    let mut l = lang.as_str();
    while !l.is_empty() {
        if let Some(t) = texts.get(l) {
            return Some(t.to_string());
        }
        l = l.rfind('-').map_or("", |i| &l[..i]);
    }
    let standard = texts.get(STANDARD_LANG).or_else(|| texts.values().next());
    standard.map(|t| t.to_string())
}

/// A copy of the map `m` with `f` over its entries; anything else stays as it is.
fn mapped(m: &Value, f: impl Fn(&str, &Value) -> Value) -> Value {
    let Value::Map(m) = m else { return m.clone() };
    let entry = |(k, v): &(Value, Value)| {
        let name = if let Value::Text(k) = k { k } else { "" };
        (k.clone(), f(name, v))
    };
    Value::Map(m.iter().map(entry).collect())
}

fn text_in(text: &Value, lang: &str) -> Value {
    pick_text(text, lang).map_or_else(|| text.clone(), Value::Text)
}

/// A schema with one text per `desc`. A field may be called `desc` too: only the places where
/// 7.2 has a text count.
fn schema_in(schema: &Value, lang: &str) -> Value {
    mapped(schema, |k, v| match (k, v) {
        ("desc", _) => text_in(v, lang),
        ("items" | "values", _) => schema_in(v, lang),
        ("fields", _) => mapped(v, |_, f| schema_in(f, lang)),
        ("elems", Value::Array(l)) => Value::Array(l.iter().map(|e| schema_in(e, lang)).collect()),
        _ => v.clone(),
    })
}

/// The descriptions of a service (method name → description, SPEC 7.2) with one text at each
/// place, in `lang` where there is one, chosen like [`pick_text`].
pub fn descriptions_in(all: &Value, lang: &str) -> Value {
    mapped(all, |_, d| {
        mapped(d, |k, v| match k {
            "desc" | "usage" => text_in(v, lang),
            "args" | "item" | "input" | "result" => schema_in(v, lang),
            _ => v.clone(),
        })
    })
}
