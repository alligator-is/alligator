//! Names and texts of another node in the generated code (PLANUNG PN1). They are untrusted:
//! identifiers keep only ASCII letters and digits, comments are one visible line, and string
//! literals escape everything unusual, so nothing can end a comment or a literal.

use std::collections::HashSet;

/// Longest identifier and longest text of a comment, in characters.
const MAX_IDENT: usize = 60;
const MAX_TEXT: usize = 500;

/// The words of a name: split at everything that is not an ASCII letter or digit and where
/// small letters turn into capitals. `my-service.heldFor` → `my`, `service`, `held`, `For`.
pub fn words(s: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut before = ' ';
    for c in s.chars() {
        if c.is_ascii_alphanumeric() {
            let start = !before.is_ascii_alphanumeric()
                || (c.is_ascii_uppercase() && !before.is_ascii_uppercase());
            match out.last_mut() {
                Some(w) if !start => w.push(c),
                _ => out.push(c.to_string()),
            }
        }
        before = c;
    }
    out
}

/// The words one after the other, each with a capital in front.
fn joined(words: &[String]) -> String {
    let mut s = String::new();
    for w in words {
        s.push_str(&w[..1].to_ascii_uppercase());
        s.push_str(&w[1..]);
    }
    s
}

/// `ResizeImage`; other capitals stay (`getURL` → `GetURL`).
pub fn pascal(words: &[String]) -> String {
    ident(joined(words), "X")
}

/// `resizeImage`.
pub fn camel(words: &[String]) -> String {
    let Some((first, rest)) = words.split_first() else {
        return ident(String::new(), "x");
    };
    ident(first.to_ascii_lowercase() + &joined(rest), "x")
}

/// `resize_image`.
pub fn snake(words: &[String]) -> String {
    ident(words.join("_").to_ascii_lowercase(), "x")
}

/// Short enough and with a letter in front.
fn ident(mut s: String, letter: &str) -> String {
    s.truncate(MAX_IDENT);
    if !s.starts_with(|c: char| c.is_ascii_alphabetic()) {
        s.insert_str(0, letter);
    }
    s
}

/// The names already given in one scope and those the language or the generated file needs.
pub struct Names {
    taken: HashSet<String>,
    reserved: HashSet<&'static str>,
}

pub fn new_names(reserved: &[&[&'static str]]) -> Names {
    Names {
        taken: HashSet::new(),
        reserved: reserved.iter().flat_map(|r| r.iter().copied()).collect(),
    }
}

/// A free name: a reserved one gets `_`, one already given `_<id>` with the ID of the method.
pub fn take_function(n: &mut Names, name: String, id: u64) -> String {
    let name = unreserved(n, name);
    if n.taken.insert(name.clone()) {
        return name;
    }
    let mut name = format!("{name}_{id}");
    while !n.taken.insert(name.clone()) {
        name.push('_');
    }
    name
}

/// A free name for everything else: one already given gets a number, from 2 on.
pub fn take_name(n: &mut Names, name: String) -> String {
    let name = unreserved(n, name);
    let mut out = name.clone();
    let mut i = 2;
    while !n.taken.insert(out.clone()) {
        out = format!("{name}{i}");
        i += 1;
    }
    out
}

fn unreserved(n: &Names, name: String) -> String {
    if n.reserved.contains(name.as_str()) {
        name + "_"
    } else {
        name
    }
}

/// Characters nobody sees: control characters, line separators, and those that turn the
/// direction of the text around or have no width.
pub(super) fn invisible(c: char) -> bool {
    c.is_control()
        || matches!(c as u32,
            0xad | 0x600..=0x605 | 0x61c | 0x6dd | 0x70f | 0x8e2 | 0x180e
            | 0x200b..=0x200f | 0x2028..=0x202e | 0x2060..=0x206f | 0xfe00..=0xfe0f | 0xfeff
            | 0xfff0..=0xfffb | 0x110bd | 0x110cd | 0x13430..=0x1343f | 0x1bca0..=0x1bca3
            | 0x1d173..=0x1d17a | 0xe0000..=0xe0fff)
}

/// A text for a comment: one line, no invisible characters, single spaces, not too long.
pub fn one_line(s: &str) -> String {
    let visible: String = s
        .chars()
        .map(|c| if invisible(c) { ' ' } else { c })
        .collect();
    let line = visible.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= MAX_TEXT {
        return line;
    }
    line.chars().take(MAX_TEXT).chain(['…']).collect()
}

/// A string literal in double quotes; `escape` writes the characters that do not stay as they
/// are (all but printable ASCII and Latin letters).
pub fn quoted(s: &str, escape: fn(char) -> String) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' | '\\' => out.extend(['\\', c]),
            ' '..='~' | '\u{c0}'..='\u{24f}' => out.push(c),
            _ => out.push_str(&escape(c)),
        }
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(s: &str) -> Vec<String> {
        words(s)
    }

    #[test]
    fn names_in_each_form() {
        for (s, p, c, n) in [
            (
                "greeter.hello",
                "GreeterHello",
                "greeterHello",
                "greeter_hello",
            ),
            (
                "my-service.heldFor",
                "MyServiceHeldFor",
                "myServiceHeldFor",
                "my_service_held_for",
            ),
            ("getURL", "GetURL", "getURL", "get_url"),
            ("URL/x", "URLX", "urlX", "url_x"),
            ("a.Xyz", "AXyz", "aXyz", "a_xyz"),
            ("sha256", "Sha256", "sha256", "sha256"),
            ("2d.render", "X2dRender", "x2dRender", "x2d_render"),
            ("\"; rm -rf */ \n x", "RmRfX", "rmRfX", "rm_rf_x"),
            ("größe", "GrE", "grE", "gr_e"),
        ] {
            assert_eq!(
                (pascal(&w(s)), camel(&w(s)), snake(&w(s))),
                (p.into(), c.into(), n.into()),
                "{s}"
            );
        }
        assert!(w("$ …/").is_empty());
        assert_eq!(pascal(&w(&"ab.".repeat(100))).len(), MAX_IDENT);
    }

    #[test]
    fn every_name_only_once() {
        let mut n = new_names(&[&["delete"]]);
        assert_eq!(take_function(&mut n, "delete".into(), 8), "delete_");
        assert_eq!(take_function(&mut n, "aB".into(), 9), "aB");
        assert_eq!(take_function(&mut n, "aB".into(), 12), "aB_12");
        assert_eq!(take_function(&mut n, "aB_12".into(), 13), "aB_12_13");
        assert_eq!(take_name(&mut n, "T".into()), "T");
        assert_eq!(take_name(&mut n, "T".into()), "T2");
        assert_eq!(take_name(&mut n, "T".into()), "T3");
    }

    #[test]
    fn texts_are_one_visible_line() {
        assert_eq!(one_line("  a\r\n\tb\u{2028}c\u{0}d   e "), "a b c d e");
        assert_eq!(one_line("x\u{202e}y\u{feff}z"), "x y z");
        assert_eq!(one_line("größe 图片 🦀"), "größe 图片 🦀");
        assert_eq!(one_line(&"é".repeat(501)).chars().count(), MAX_TEXT + 1);
        let esc = |c: char| format!("<{:x}>", c as u32);
        assert_eq!(quoted("a\"\\b\nö\u{202e}", esc), "\"a\\\"\\\\b<a>ö<202e>\"");
    }
}
