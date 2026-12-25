//! `"log"` in `node.json` (SPEC 11.4, 14.3, PLANUNG LF1, LF10): how long the audit log keeps its
//! entries and the whole IP addresses in them, and whether it also has every access. `node.rs` starts the log with it. Same rules as
//! js/src/config-log.ts and go/config_log.go.

use crate::config::AddIssue;
use crate::config_values::check_int;
use serde_json::{Value as J, json};

/// Days an entry of the audit log stays without `keepDays`.
pub const LOG_KEEP_DAYS: u32 = 30;
/// Days the IP addresses in the audit log stay whole without `ipDays`.
pub const LOG_IP_DAYS: u32 = 7;
/// At most this many days for both.
pub const MAX_LOG_DAYS: u32 = 730;

/// The checked form of `"log"` in `node.json`; missing entries have their default.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LogConfig {
    /// Days an entry stays, 1 to 730.
    pub keep_days: u32,
    /// Days until the IP address of an entry is truncated, at most `keep_days`; 0 = truncated
    /// already when written. Default 7, or `keep_days` if that is less.
    pub ip_days: u32,
    /// Also write down every admitted connection and accepted call (9.3); default `false`.
    pub access: bool,
}

impl Default for LogConfig {
    fn default() -> Self {
        LogConfig {
            keep_days: LOG_KEEP_DAYS,
            ip_days: LOG_IP_DAYS,
            access: false,
        }
    }
}

impl LogConfig {
    /// As JSON, as in `vectors/config.json`.
    pub fn to_json(&self) -> J {
        json!({"keepDays": self.keep_days, "ipDays": self.ip_days, "access": self.access})
    }
}

/// Reads `"log"`: an object, every entry optional (LF1).
pub(crate) fn log_config(v: Option<&J>, add: &mut AddIssue) -> LogConfig {
    let mut c = LogConfig::default();
    let m = match v {
        None => return c,
        Some(J::Object(m)) => m,
        Some(_) => {
            add("log", "type", "\"log\" must be an object".into());
            return c;
        }
    };
    let known = ["keepDays", "ipDays", "access"];
    for k in m.keys().filter(|k| !known.contains(&k.as_str())) {
        add(
            &format!("log.{k}"),
            "unknown",
            format!("unknown key \"{k}\""),
        );
    }
    match m.get("access") {
        None => {}
        Some(J::Bool(on)) => c.access = *on,
        Some(_) => {
            let text = "\"log.access\" must be true or false";
            add("log.access", "type", text.into());
        }
    }
    let mut ok = true;
    let mut days = |key: &str, min: u32, value: &mut u32| {
        let Some(x) = m.get(key) else { return };
        match check_int(x, min.into(), MAX_LOG_DAYS.into()) {
            Ok(n) => *value = n as u32,
            Err(code) => {
                let text = format!("\"log.{key}\" must be an integer from {min} to {MAX_LOG_DAYS}");
                add(&format!("log.{key}"), code, text);
                ok = false;
            }
        }
    };
    days("keepDays", 1, &mut c.keep_days);
    days("ipDays", 0, &mut c.ip_days);
    if !m.contains_key("ipDays") {
        c.ip_days = LOG_IP_DAYS.min(c.keep_days);
    } else if ok && c.ip_days > c.keep_days {
        let text = "\"log.ipDays\" must not be larger than \"log.keepDays\"";
        add("log.ipDays", "conflict", text.into());
    }
    c
}
