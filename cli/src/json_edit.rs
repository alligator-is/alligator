//! Changes single values in the text of a JSON file and keeps everything else as it is: the
//! order of the keys, indentation and line breaks. `alligator allow` enters `peers` in a
//! `node.json` this way, `alligator deny` takes them out again (PLANUNG PN1, SA6).

use std::ops::Range;

use serde_json::{Value as J, json};

/// A member of an object: where its name starts and where its value is.
struct Member {
    name: String,
    start: usize,
    value: Range<usize>,
}

fn space(b: &[u8], mut i: usize) -> usize {
    while b.get(i).is_some_and(u8::is_ascii_whitespace) {
        i += 1;
    }
    i
}

/// The end of the string that starts at `i`.
fn string_end(b: &[u8], mut i: usize) -> Option<usize> {
    i += 1;
    loop {
        match b.get(i)? {
            b'"' => return Some(i + 1),
            b'\\' => i += 2,
            _ => i += 1,
        }
    }
}

/// The end of the value that starts at `i`, in valid JSON.
fn value_end(b: &[u8], mut i: usize) -> Option<usize> {
    let mut depth = 0;
    loop {
        match b.get(i)? {
            b'"' => i = string_end(b, i)?,
            b'{' | b'[' => {
                depth += 1;
                i += 1;
            }
            b'}' | b']' => {
                depth -= 1;
                i += 1;
            }
            _ if depth > 0 => {
                i += 1;
                continue;
            }
            // a number, true, false or null
            _ => {
                let rest = &b[i..];
                let end = |c: &u8| matches!(c, b',' | b'}' | b']') || c.is_ascii_whitespace();
                i += rest.iter().position(end).unwrap_or(rest.len());
            }
        }
        if depth == 0 {
            return Some(i);
        }
    }
}

/// The members of the object that starts at `at`.
fn members(t: &str, at: usize) -> Option<Vec<Member>> {
    let b = t.as_bytes();
    let mut out = Vec::new();
    let mut i = space(b, at + 1);
    while *b.get(i)? != b'}' {
        let end = string_end(b, i)?;
        let value = space(b, space(b, end) + 1); // after the colon
        let value = value..value_end(b, value)?;
        out.push(Member {
            name: serde_json::from_str(t.get(i..end)?).ok()?,
            start: i,
            value: value.clone(),
        });
        i = space(b, value.end);
        if *b.get(i)? == b',' {
            i = space(b, i + 1);
        }
    }
    Some(out)
}

/// The value of `name` in the object at `at`; of several with one name the last one counts, as
/// for every reader of the file.
fn find<'a>(list: &'a [Member], name: &str) -> Option<&'a Member> {
    list.iter().rfind(|m| m.name == name)
}

fn replaced(t: &str, r: Range<usize>, new: &str) -> String {
    format!("{}{new}{}", &t[..r.start], &t[r.end..])
}

/// How a file is laid out: its line break and the indentation of the first level, if it has
/// one entry per line.
struct Layout {
    line: &'static str,
    step: String,
}

fn layout(t: &str, top: &[Member], at: usize) -> Option<Layout> {
    let before = &t[at + 1..top.first()?.start];
    let step = before.rsplit_once('\n')?.1.to_string();
    let line = if before.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    Some(Layout { line, step })
}

/// `text[key][name] = value`; `key` and `name` are added if they are missing. `None`: the text
/// is no JSON object, or `key` is something else than an object.
pub fn set_in(t: &str, key: &str, name: &str, value: &J) -> Option<String> {
    let mut wanted: J = serde_json::from_str(t).ok()?;
    let entry = (wanted.as_object_mut()?.entry(key)).or_insert_with(|| json!({}));
    entry.as_object_mut()?.insert(name.into(), value.clone());

    let at = space(t.as_bytes(), 0);
    let top = members(t, at)?;
    let look = layout(t, &top, at);
    let entry = format!("{}: {value}", json!(name));
    // {entry} on lines of its own, if the file has one entry per line
    let object = match &look {
        Some(l) => {
            let (nl, step) = (l.line, &l.step);
            format!("{{{nl}{step}{step}{entry}{nl}{step}}}")
        }
        None => format!("{{{entry}}}"),
    };
    let out = match find(&top, key) {
        None => {
            let last = top.last();
            let member = format!("{}: {object}", json!(key));
            match last {
                Some(m) => insert_after(t, at, &top, m, &member),
                None => replaced(
                    t,
                    at..value_end(t.as_bytes(), at)?,
                    &format!("{{{member}}}"),
                ),
            }
        }
        Some(m) => {
            let list = members(t, m.value.start)?;
            match (find(&list, name), list.last()) {
                (Some(old), _) => replaced(t, old.value.clone(), &value.to_string()),
                (None, Some(last)) => insert_after(t, m.value.start, &list, last, &entry),
                (None, None) => replaced(t, m.value.clone(), &object),
            }
        }
    };
    let same = serde_json::from_str::<J>(&out).ok()? == wanted;
    same.then_some(out)
}

/// `member` after `last`, the last of `list`, with the same space in front as `last` has.
fn insert_after(t: &str, at: usize, list: &[Member], last: &Member, member: &str) -> String {
    let from = match list.len() {
        1 => at + 1,
        n => {
            let end = list[n - 2].value.end;
            end + t[end..].find(',').unwrap_or(0) + 1
        }
    };
    let gap = &t[from..last.start];
    let at = last.value.end;
    replaced(t, at..at, &format!(",{gap}{member}"))
}

/// The text without the member `i` of `list`, the object at `at`, and without its comma.
fn without(t: &str, at: usize, list: &[Member], i: usize) -> Option<String> {
    let range = match (i, list.get(i + 1)) {
        (0, None) => at..value_end(t.as_bytes(), at)?,
        (0, Some(next)) => list[0].start..next.start,
        _ => list[i - 1].value.end..list[i].value.end,
    };
    Some(replaced(t, range, if list.len() == 1 { "{}" } else { "" }))
}

/// Removes `text[key][name]`, and `key` as well if nothing else is in it: the opposite of
/// `set_in`. `None`: the text is no JSON object, or there is no such entry.
pub fn remove_in(t: &str, key: &str, name: &str) -> Option<String> {
    let mut wanted: J = serde_json::from_str(t).ok()?;
    let entry = wanted.get_mut(key)?.as_object_mut()?;
    entry.remove(name)?;
    if entry.is_empty() {
        wanted.as_object_mut()?.remove(key);
    }
    let mut out = t.to_string();
    // more than once only if a name stands there twice
    while serde_json::from_str::<J>(&out).ok()? != wanted {
        let at = space(out.as_bytes(), 0);
        let top = members(&out, at)?;
        let k = top.iter().rposition(|m| m.name == key)?;
        let inner = top[k].value.start;
        let list = members(&out, inner)?;
        out = match list.iter().rposition(|m| m.name == name) {
            Some(i) if list.len() > 1 => without(&out, inner, &list, i)?,
            _ => without(&out, at, &top, k)?,
        };
    }
    Some(out)
}

/// Replaces the text `old`, an element of the list `key`, with `new`. `None`: there is none.
pub fn set_element(t: &str, key: &str, old: &str, new: &str) -> Option<String> {
    serde_json::from_str::<J>(t).ok()?;
    let b = t.as_bytes();
    let top = members(t, space(b, 0))?;
    let list = find(&top, key)?.value.clone();
    if b[list.start] != b'[' {
        return None;
    }
    let mut i = space(b, list.start + 1);
    while *b.get(i)? != b']' {
        let end = value_end(b, i)?;
        if serde_json::from_str::<J>(&t[i..end]).ok()? == json!(old) {
            return Some(replaced(t, i..end, &json!(new).to_string()));
        }
        i = space(b, end);
        if *b.get(i)? == b',' {
            i = space(b, i + 1);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_key_follows_the_layout_of_the_file() {
        let t = "{\n  \"v\": 1,\n  \"listen\": [\"a\"]\n}\n";
        let one =
            "{\n  \"v\": 1,\n  \"listen\": [\"a\"],\n  \"peers\": {\n    \"b\": \"x\"\n  }\n}\n";
        let two = "{\n  \"v\": 1,\n  \"listen\": [\"a\"],\n  \"peers\": {\n    \"b\": \"x\",\n    \"c\": \"y\"\n  }\n}\n";
        assert_eq!(set_in(t, "peers", "b", &json!("x")).as_deref(), Some(one));
        assert_eq!(set_in(one, "peers", "c", &json!("y")).as_deref(), Some(two));
        // the same again changes nothing, another value only this value
        assert_eq!(set_in(two, "peers", "b", &json!("x")).as_deref(), Some(two));
        let z = two.replace("\"x\"", "\"z\"");
        assert_eq!(set_in(two, "peers", "b", &json!("z")), Some(z));
        // line breaks and indentation of the file
        let crlf = t.replace('\n', "\r\n").replace("  ", "\t");
        let want = one.replace('\n', "\r\n").replace("  ", "\t");
        assert_eq!(set_in(&crlf, "peers", "b", &json!("x")), Some(want));
    }

    #[test]
    fn compact_and_unusual_files() {
        for (t, want) in [
            ("{}", r#"{"peers": {"b": "x"}}"#),
            (r#"{"v":1}"#, r#"{"v":1,"peers": {"b": "x"}}"#),
            (
                r#"{"v": 1, "w": 2}"#,
                r#"{"v": 1, "w": 2, "peers": {"b": "x"}}"#,
            ),
            (
                r#"{"peers": {}, "v": 1}"#,
                r#"{"peers": {"b": "x"}, "v": 1}"#,
            ),
            (
                r#"{"peers" : { "a,}" : "\"]" } }"#,
                r#"{"peers" : { "a,}" : "\"]", "b": "x" } }"#,
            ),
            // brackets, commas and names inside texts and nested values
            (
                r#"{"x": {"peers": {"b": 1}}, "y": "\\", "z": [{"b": "]"}, -1.5e3, null]}"#,
                r#"{"x": {"peers": {"b": 1}}, "y": "\\", "z": [{"b": "]"}, -1.5e3, null], "peers": {"b": "x"}}"#,
            ),
            // of two with one name the last one counts
            (
                r#"{"peers": {"b": "1"}, "peers": {"b": "2"}}"#,
                r#"{"peers": {"b": "1"}, "peers": {"b": "x"}}"#,
            ),
        ] {
            assert_eq!(
                set_in(t, "peers", "b", &json!("x")).as_deref(),
                Some(want),
                "{t}"
            );
        }
        for t in [
            "",
            "[]",
            "{",
            r#"{"peers": []}"#,
            r#"{"peers": null}"#,
            "// x\n{}",
        ] {
            assert_eq!(set_in(t, "peers", "b", &json!("x")), None, "{t}");
        }
    }

    #[test]
    fn removing_is_the_opposite_of_setting() {
        for t in [
            "{\n  \"v\": 1,\n  \"listen\": [\"a\"]\n}\n",
            "{\r\n\t\"v\": 1\r\n}",
            "{}",
            r#"{"v":1,"w":{"b":"}"}}"#,
            r#"{"peers": {"a": "x, }"}, "v": 1}"#,
            "{\n  \"peers\": {\n    \"a\": \"x\"\n  }\n}\n",
        ] {
            let with = set_in(t, "peers", "b", &json!("y")).unwrap();
            assert_eq!(remove_in(&with, "peers", "b").as_deref(), Some(t));
        }
        let first = "{\n  \"peers\": {\n    \"b\": \"x\",\n    \"c\": \"y\"\n  },\n  \"v\": 1\n}";
        let second = "{\n  \"peers\": {\n    \"c\": \"y\"\n  },\n  \"v\": 1\n}";
        assert_eq!(remove_in(first, "peers", "b").as_deref(), Some(second));
        let none = "{\n  \"v\": 1\n}";
        assert_eq!(remove_in(second, "peers", "c").as_deref(), Some(none));
        // the same name twice: neither of them stays
        let twice = r#"{"peers": {"b": "1", "c": "2", "b": "3"}, "peers": {"b": "4", "b": "5"}}"#;
        let got = remove_in(twice, "peers", "b");
        assert!(got.is_none_or(|t| !t.contains("\"b\"")));
        for t in ["", "[]", "{}", r#"{"peers": {}}"#, r#"{"peers": "b"}"#] {
            assert_eq!(remove_in(t, "peers", "b"), None, "{t}");
        }
    }

    #[test]
    fn an_element_of_a_list() {
        let t = r#"{"announce": ["/tcp/0"], "listen": [ "/x, ]", "/tcp/0" ]}"#;
        let want = r#"{"announce": ["/tcp/0"], "listen": [ "/x, ]", "/tcp/4100" ]}"#;
        let set = |t, key| set_element(t, key, "/tcp/0", "/tcp/4100");
        assert_eq!(set(t, "listen").as_deref(), Some(want));
        assert_eq!(set(want, "listen"), None);
        assert_eq!(set(t, "roots"), None);
        assert_eq!(set(r#"{"listen": "/tcp/0"}"#, "listen"), None);
    }
}
