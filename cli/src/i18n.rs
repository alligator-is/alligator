//! Languages of `alligator`: German and English, chosen by the system language
//! (`de*` → German, everything else → English). `ALLIGATOR_LANG` or `--lang` override it.
//! Only the output for people is translated; commands, options, file formats and the
//! protocol stay the same in every language.

use crate::messages::MESSAGES;
use crate::privacy_texts::PRIVACY;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lang {
    De,
    En,
}

/// The language as `$describe` takes it (BCP 47, SPEC 7.2).
pub fn lang_code(lang: Lang) -> &'static str {
    match lang {
        Lang::De => "de",
        Lang::En => "en",
    }
}

/// Parameters of a message: `{name}` → value.
pub type Params = Vec<(&'static str, String)>;

/// Language from `ALLIGATOR_LANG`, then `LC_ALL`, `LC_MESSAGES`, `LANG`, `LANGUAGE`, then
/// the system locale.
pub fn detect_lang(env: &dyn Fn(&str) -> Option<String>, system_locale: &str) -> Lang {
    for k in [
        "ALLIGATOR_LANG",
        "LC_ALL",
        "LC_MESSAGES",
        "LANG",
        "LANGUAGE",
    ] {
        if let Some(v) = env(k) {
            // "C" and "POSIX" mean: no language set
            if !v.is_empty() && v != "C" && v != "POSIX" && !v.starts_with("C.") {
                return lang_of(&v);
            }
        }
    }
    lang_of(system_locale)
}

/// `de`, `de-CH`, `de_CH.UTF-8`, `German_Switzerland.1252` → German; everything else English.
pub fn lang_of(s: &str) -> Lang {
    let s = s.trim().to_ascii_lowercase();
    for p in ["german", "de"] {
        if let Some(rest) = s.strip_prefix(p)
            && (rest.is_empty() || rest.starts_with(['-', '_', '.', '@']))
        {
            return Lang::De;
        }
    }
    Lang::En
}

/// Locale of the system: on Windows the user's UI language, elsewhere empty (then only
/// the environment counts).
pub fn system_locale() -> String {
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetUserDefaultLocaleName(name: *mut u16, len: i32) -> i32;
        }
        let mut buf = [0u16; 85];
        // SAFETY: the buffer is valid for its length; the function writes at most that many
        // characters including the final zero.
        let n = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
        if n > 1 {
            return String::from_utf16_lossy(&buf[..n as usize - 1]);
        }
    }
    String::new()
}

fn fill(text: &str, p: &Params) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find('{') {
        out.push_str(&rest[..i]);
        let tail = &rest[i + 1..];
        let name_len = tail
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .unwrap_or(tail.len());
        let name = &tail[..name_len];
        match (name_len > 0 && tail[name_len..].starts_with('}'))
            .then(|| p.iter().find(|(k, _)| *k == name))
            .flatten()
        {
            Some((_, v)) => {
                out.push_str(v);
                rest = &tail[name_len + 1..];
            }
            None => {
                out.push('{');
                rest = tail;
            }
        }
    }
    out.push_str(rest);
    out
}

fn entry(key: &str) -> &'static (&'static str, &'static str, &'static str) {
    MESSAGES
        .iter()
        .chain(PRIVACY)
        .find(|m| m.0 == key)
        .unwrap_or_else(|| panic!("message {key} missing"))
}

/// Text of a message in a language.
pub fn msg(lang: Lang, key: &str, p: &Params) -> String {
    let e = entry(key);
    fill(if lang == Lang::De { e.1 } else { e.2 }, p)
}

/// Description of a built-in method (`admin.`, `node.`) in a language, the message
/// `method.<name>` (PLANUNG MB1); `None` for any other method and for one of a newer node.
/// The names are reserved (SPEC 7.1), so no own method gets such a text.
pub fn method_text(lang: Lang, name: &str) -> Option<&'static str> {
    let m = MESSAGES
        .iter()
        .find(|m| m.0.strip_prefix("method.") == Some(name))?;
    Some(if lang == Lang::De { m.1 } else { m.2 })
}

/// An error of the command: a message translated only on output, or a text from the
/// library (English) that stays as it is.
#[derive(Debug)]
pub enum Fail {
    Msg(&'static str, Params),
    Text(String),
}

pub type R<T> = Result<T, Fail>;

/// Error with a message key.
pub fn fail(key: &'static str, p: Params) -> Fail {
    Fail::Msg(key, p)
}

/// Error with a text from the library.
pub fn text(e: impl std::fmt::Display) -> Fail {
    Fail::Text(e.to_string())
}

/// Text of an error for the user.
pub fn error_text(lang: Lang, e: &Fail) -> String {
    match e {
        Fail::Msg(k, p) => msg(lang, k, p),
        Fail::Text(t) => t.clone(),
    }
}

/// `p!("name" => value, …)`: parameters of a message.
#[macro_export]
macro_rules! p {
    () => { Vec::new() };
    ($($k:literal => $v:expr),+ $(,)?) => { vec![$(($k, $v.to_string())),+] };
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn language_from_the_system() {
        for s in [
            "de",
            "de-CH",
            "de_CH.UTF-8",
            "de_DE@euro",
            "German_Switzerland.1252",
            "DE-de",
        ] {
            assert_eq!(lang_of(s), Lang::De, "{s}");
        }
        for s in [
            "en",
            "en-US",
            "fr-CH",
            "it_CH.UTF-8",
            "",
            "dex",
            "C",
            "germanic",
        ] {
            assert_eq!(lang_of(s), Lang::En, "{s}");
        }
        let env = |pairs: &[(&str, &str)]| -> HashMap<String, String> {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect()
        };
        let detect =
            |e: HashMap<String, String>, sys: &str| detect_lang(&|k| e.get(k).cloned(), sys);
        assert_eq!(detect(env(&[]), "de-CH"), Lang::De);
        assert_eq!(
            detect(env(&[("LANG", "C.UTF-8")]), "de-CH"),
            Lang::De,
            "C means: not set"
        );
        assert_eq!(detect(env(&[("LANG", "POSIX")]), "de-CH"), Lang::De);
        assert_eq!(detect(env(&[("LANG", "")]), "de-CH"), Lang::De);
        assert_eq!(detect(env(&[("LANG", "en_US.UTF-8")]), "de-CH"), Lang::En);
        assert_eq!(
            detect(
                env(&[("LC_ALL", "de_AT.UTF-8"), ("LANG", "en_US.UTF-8")]),
                "en-US"
            ),
            Lang::De
        );
        assert_eq!(
            detect(
                env(&[("ALLIGATOR_LANG", "en"), ("LC_ALL", "de_CH.UTF-8")]),
                "de-CH"
            ),
            Lang::En
        );
        assert_eq!(detect(env(&[("LANGUAGE", "de")]), "en-US"), Lang::De);
        assert_eq!(detect(env(&[]), ""), Lang::En);
    }

    /// Placeholder names of a text, sorted.
    fn names(s: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut rest = s;
        while let Some(i) = rest.find('{') {
            rest = &rest[i + 1..];
            let n = rest
                .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                .unwrap_or(rest.len());
            if n > 0 && rest[n..].starts_with('}') {
                out.push(rest[..n].to_string());
            }
        }
        out.sort();
        out
    }

    #[test]
    fn every_message_in_both_languages_with_the_same_placeholders() {
        let mut keys = std::collections::HashSet::new();
        for (key, de, en) in MESSAGES.iter().chain(PRIVACY) {
            assert!(keys.insert(*key), "{key} twice");
            assert!(!de.is_empty() && !en.is_empty(), "{key}");
            assert_eq!(names(de), names(en), "{key}");
        }
    }

    /// Names from `$describe` of a node with everything switched on, only on 127.0.0.1.
    async fn built_in_methods() -> Vec<String> {
        use alligator::admin_client::{connect_admin, local_target};
        use alligator::cbor::Value;
        use alligator::run::{RunOptions, close_node, run_node};
        let mut b = [0u8; 4];
        getrandom::fill(&mut b).unwrap();
        // short under macOS, too, or the socket of the node does not fit (PLANUNG CI16, AK22)
        let base = if cfg!(unix) {
            "/tmp".into()
        } else {
            std::env::temp_dir()
        };
        let dir = base.join(format!("al-texts-{}", hex::encode(b)));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("node.seed"), "07".repeat(32)).unwrap();
        let config = r#"{"v": 1, "seed": "node.seed", "appKey": "method-texts", "profile": "classic",
            "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "load": true, "invite": {"groups": ["g"]},
            "relay": {"serve": true}, "nat": {"observe": true, "dialback": true, "punch": true},
            "dht": {"mode": "client", "scope": "lan", "verify": true}, "forward": {"ssh": "127.0.0.1:22"}}"#;
        let file = dir.join("node.json");
        std::fs::write(&file, config).unwrap();
        let n = run_node(&file, RunOptions::default()).await.unwrap();
        let local = local_target(&file).unwrap().unwrap();
        let c = connect_admin(&local, &[9u8; 32], vec![]).await.unwrap();
        let described = alligator::rpc::describe(&c).await.unwrap();
        close_node(&n);
        let _ = std::fs::remove_dir_all(&dir);
        let Value::Map(m) = described else {
            panic!("$describe is no map")
        };
        let mut names: Vec<String> = m
            .into_iter()
            .filter_map(|(k, _)| match k {
                Value::Text(k) => Some(k),
                _ => None,
            })
            .collect();
        names.sort();
        names
    }

    /// PLANUNG MB1: a new built-in method without a text makes this test fail.
    #[tokio::test(flavor = "multi_thread")]
    async fn every_built_in_method_has_a_text_and_no_text_is_left_over() {
        let names = built_in_methods().await;
        for name in [
            "admin.dht.lookup",
            "node.dht.join",
            "node.forward.open",
            "node.relay.accept",
        ] {
            assert!(names.iter().any(|n| n == name), "{name}: everything is on");
        }
        let mut texts: Vec<&str> = MESSAGES
            .iter()
            .filter_map(|m| m.0.strip_prefix("method."))
            .collect();
        texts.sort();
        assert_eq!(texts, names);
        assert_eq!(
            method_text(Lang::De, "admin.status"),
            Some("Zustand des Knotens")
        );
        assert_eq!(method_text(Lang::En, "admin.status"), Some("node state"));
        assert_eq!(method_text(Lang::De, "hello"), None);
    }

    #[test]
    fn fill_keeps_unknown_placeholders() {
        let p: Params = vec![("x", "1".into()), ("y_2", "{x}".into())];
        assert_eq!(fill("a {x} {y_2} {z} {} {x", &p), "a 1 {x} {z} {} {x");
        assert_eq!(fill("{{x}}", &p), "{1}");
        assert_eq!(fill("ä {x}ö{", &p), "ä 1ö{");
        assert_eq!(fill("", &p), "");
    }

    #[test]
    fn errors_are_translated_only_on_output() {
        let e = fail("blockMissing", p!("n" => 3));
        assert_eq!(error_text(Lang::De, &e), "Block 3 gibt es nicht");
        assert_eq!(error_text(Lang::En, &e), "block 3 does not exist");
        assert_eq!(
            error_text(Lang::De, &text("from the library")),
            "from the library"
        );
        assert_eq!(msg(Lang::En, "entries", &p!("n" => 2)), "2 entries");
        assert_eq!(msg(Lang::De, "entries", &p!("n" => 2)), "2 Einträge");
    }
}
