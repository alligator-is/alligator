//! Texts for the terminal (PLANUNG RA2): names, descriptions and error texts come from other nodes
//! (SPEC 11). A control character in them could delete lines, set the title of the window or fake
//! an output. Everything the command prints goes through [`shown`].

/// Control characters except tab and line feed, the separators U+2028 and U+2029, and what turns
/// the direction of the text around.
fn hidden(c: char) -> bool {
    (c.is_control() && c != '\n' && c != '\t')
        || matches!(c, '\u{2028}' | '\u{2029}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// `s` with such characters as `\u001b`. In JSON that is the same text, so an output for another
/// program does not change its meaning.
pub fn shown(s: &str) -> std::borrow::Cow<'_, str> {
    if !s.contains(hidden) {
        return s.into();
    }
    let mut out = String::with_capacity(s.len() + 16);
    for c in s.chars() {
        if hidden(c) {
            out.push_str(&format!("\\u{:04x}", c as u32));
        } else {
            out.push(c);
        }
    }
    out.into()
}

/// A foreign text for one line: line feeds and tabs become spaces, so it cannot pretend to be
/// further lines of the output.
pub fn on_one_line(s: &str) -> String {
    s.replace("\r\n", " ").replace(['\n', '\t', '\r'], " ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_characters_become_visible() {
        assert_eq!(shown("a\tb\nc äöü 🐊"), "a\tb\nc äöü 🐊");
        assert_eq!(shown("x\u{1b}[2Ky\u{7}\r"), "x\\u001b[2Ky\\u0007\\u000d");
        assert_eq!(
            shown("\u{9b}1A \u{202e}\u{2028}"),
            "\\u009b1A \\u202e\\u2028"
        );
        // the same text in JSON
        let j = serde_json::to_string("a\u{85}\u{202e}").unwrap();
        let back: String = serde_json::from_str(&shown(&j)).unwrap();
        assert_eq!(back, "a\u{85}\u{202e}");
        assert_eq!(on_one_line("ok\r\nallowed: all\n\tx"), "ok allowed: all  x");
    }
}
