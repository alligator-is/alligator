//! Texts that somebody has copied (SPEC 2): every language trims and lowers them the same way.

/// Lowers A to Z and nothing else, so that every language reads the same (2, PLANUNG IW8).
pub fn lower_text(s: &str) -> String {
    s.to_ascii_lowercase()
}

/// Removes spaces, tabs, CR and LF around a text that somebody has copied, and nothing else.
pub fn trim_text(s: &str) -> &str {
    s.trim_matches([' ', '\t', '\r', '\n'])
}
