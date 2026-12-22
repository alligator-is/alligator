//! `access.datalog` (SPEC 8.4, 8.9): local group rights and their datalog text.

use crate::config_values::is_name;

/// Local group right (SPEC 8.4): `group_right` or `group_prefix`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessFact {
    pub kind: &'static str,
    pub group: String,
    pub value: String,
}

/// Maximum number of facts in `access.datalog`.
pub const MAX_ACCESS_FACTS: usize = 10_000;

/// Error in `access.datalog` with the line (from 1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessError {
    pub line: usize,
    pub message: String,
}

impl std::fmt::Display for AccessError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "access.datalog, line {}: {}", self.line, self.message)
    }
}

impl std::error::Error for AccessError {}

/// Reads `access.datalog`: only `group_right("g", "m");` and `group_prefix("g", "p");` with
/// names per SPEC 8.3, plus comments `// …`.
pub fn parse_access(text: &str) -> Result<Vec<AccessFact>, AccessError> {
    let b = text.as_bytes();
    let mut facts = Vec::new();
    let (mut i, mut line) = (0usize, 1usize);
    let fail = |line: usize, m: String| AccessError { line, message: m };
    let skip = |i: &mut usize, line: &mut usize| {
        while *i < b.len() {
            match b[*i] {
                b'\n' => {
                    *line += 1;
                    *i += 1;
                }
                b' ' | b'\t' | b'\r' => *i += 1,
                b'/' if b.get(*i + 1) == Some(&b'/') => {
                    while *i < b.len() && b[*i] != b'\n' {
                        *i += 1;
                    }
                }
                _ => return,
            }
        }
    };
    let expect = |i: &mut usize, line: &mut usize, ch: u8| -> Result<(), AccessError> {
        skip(i, line);
        if b.get(*i) != Some(&ch) {
            return Err(fail(*line, format!("\"{}\" expected", ch as char)));
        }
        *i += 1;
        Ok(())
    };
    let string = |i: &mut usize, line: &mut usize| -> Result<String, AccessError> {
        skip(i, line);
        if b.get(*i) != Some(&b'"') {
            return Err(fail(*line, "string expected".into()));
        }
        let rest = &text[*i + 1..];
        let end = rest.find('"');
        let nl = rest.find('\n');
        let Some(end) = end.filter(|e| nl.is_none_or(|n| n > *e)) else {
            return Err(fail(*line, "string not terminated".into()));
        };
        let s = &rest[..end];
        if !is_name(s) {
            return Err(fail(
                *line,
                format!(
                    "name not allowed: {s:?} (only A–Z, a–z, 0–9 and _ . : / -, at most 128 bytes)"
                ),
            ));
        }
        *i += end + 2;
        Ok(s.to_string())
    };
    loop {
        skip(&mut i, &mut line);
        if i >= b.len() {
            return Ok(facts);
        }
        let start = i;
        while i < b.len() && i - start < 32 && (b[i] == b'_' || b[i].is_ascii_lowercase()) {
            i += 1;
        }
        if i == start {
            return Err(fail(
                line,
                "fact expected (group_right or group_prefix)".into(),
            ));
        }
        let kind: &'static str = match &text[start..i] {
            "group_right" => "group_right",
            "group_prefix" => "group_prefix",
            other => {
                return Err(fail(
                    line,
                    format!("unknown fact \"{other}\"; allowed are group_right and group_prefix"),
                ));
            }
        };
        expect(&mut i, &mut line, b'(')?;
        let group = string(&mut i, &mut line)?;
        if group.is_empty() {
            return Err(fail(line, "group name is empty".into()));
        }
        expect(&mut i, &mut line, b',')?;
        let value = string(&mut i, &mut line)?;
        if value.is_empty() && kind == "group_right" {
            return Err(fail(line, "method name is empty".into()));
        }
        expect(&mut i, &mut line, b')')?;
        expect(&mut i, &mut line, b';')?;
        if facts.len() >= MAX_ACCESS_FACTS {
            return Err(fail(line, format!("more than {MAX_ACCESS_FACTS} facts")));
        }
        facts.push(AccessFact { kind, group, value });
    }
}

/// Canonical datalog text for the authorizer: one fact per line.
pub fn access_code(facts: &[AccessFact]) -> String {
    facts
        .iter()
        .map(|f| format!("{}(\"{}\", \"{}\");", f.kind, f.group, f.value))
        .collect::<Vec<_>>()
        .join("\n")
}
