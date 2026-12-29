//! Splits the command line: positional arguments and options (`--name value`, repeatable,
//! `--switch`), and what comes after `--`; durations and dates.

use crate::i18n::{R, fail};
use crate::p;
use crate::time::parse_date_ms;

#[derive(Clone, Debug, Default)]
pub struct Args {
    pub positional: Vec<String>,
    pub options: Vec<(String, String)>,
    pub flags: Vec<String>,
    /// Everything after `--`, unchanged: for the program that `run` or `dev` starts.
    pub after: Vec<String>,
}

/// Options without a value.
const FLAGS: &[&str] = &[
    "also",
    "pq",
    "classic",
    "help",
    "force",
    "live",
    "qr",
    "light",
    "static-ek",
    "schema",
    "balance",
    "candidates",
    "idempotent",
    "all",
    "confirm",
    "mutual",
    "device",
    "follow",
    "net",
    "anywhere",
    "yes",
    "own",
    "check",
    "json",
    "stdio",
    "fast",
    "renew",
    "new",
];

/// Options with a value; anything else is an error (no silently ignored typos).
const OPTIONS: &[&str] = &[
    "addr",
    "as",
    "app-key",
    "app-key-file",
    "block",
    "dir",
    "engine",
    "exclude",
    "expires",
    "file",
    "from",
    "group",
    "identity",
    "lang",
    "listen",
    "local",
    "network",
    "node",
    "only",
    "out",
    "peer",
    "max-days",
    "days",
    "mandate",
    "pq-key",
    "prefix",
    "profile",
    "program",
    "readmit",
    "right",
    "root",
    "since",
    "target",
    "token",
    "until",
    "version",
    "installer",
    "base-url",
    "notes",
    "trust",
    "mode",
    "key",
    "needs",
    "repeat",
    "in",
    "trust-groups-from",
    "uses",
    "valid",
    "label",
    "lib",
    "back-group",
    "invite",
    "forward",
];

/// Git Bash (MSYS) turns an argument that starts with `/` into a Windows path, e.g. `/ip4/…`
/// into `C:/Program Files/Git/ip4/…` (PLANUNG BA3); also after `key=`.
pub fn msys_mangled(s: &str) -> bool {
    let drive_path = |v: &str| {
        let b = v.as_bytes();
        b.len() > 3
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && (b[2] == b'/' || b[2] == b'\\')
            && ["/ip4/", "/ip6/", "/dns/", "/dns4/", "/dns6/"]
                .iter()
                .any(|p| v.contains(p))
    };
    drive_path(s) || s.split_once('=').is_some_and(|(_, v)| drive_path(v))
}

/// The arguments for `alligator` itself, and those after `--`, which are not for it.
pub fn split_dashes(argv: &[String]) -> (&[String], &[String]) {
    match argv.iter().position(|a| a == "--") {
        Some(i) => (&argv[..i], &argv[i + 1..]),
        None => (argv, &[]),
    }
}

pub fn parse_args(argv: &[String]) -> R<Args> {
    let (argv, after) = split_dashes(argv);
    let mut out = Args {
        after: after.to_vec(),
        ..Args::default()
    };
    let mut i = 0;
    if let Some(m) = argv.iter().find(|a| msys_mangled(a)) {
        return Err(fail("gitBashPath", p!("s" => m)));
    }
    while i < argv.len() {
        let a = &argv[i];
        i += 1;
        let Some(body) = a.strip_prefix("--") else {
            out.positional.push(a.clone());
            continue;
        };
        let (name, inline) = match body.split_once('=') {
            Some((n, v)) => (n, Some(v.to_string())),
            None => (body, None),
        };
        let is_flag = FLAGS.contains(&name);
        if !is_flag && !OPTIONS.contains(&name) {
            return Err(fail("unknownOption", p!("name" => name)));
        }
        if is_flag && inline.is_none() {
            out.flags.push(name.to_string());
            continue;
        }
        let value = match inline {
            Some(v) => v,
            None => {
                let Some(v) = argv.get(i) else {
                    return Err(fail("needsValue", p!("name" => name)));
                };
                i += 1;
                v.clone()
            }
        };
        out.options.push((name.to_string(), value));
    }
    Ok(out)
}

pub fn flag(a: &Args, name: &str) -> bool {
    a.flags.iter().any(|f| f == name)
}

pub fn one(a: &Args, name: &str) -> R<Option<String>> {
    let v = many(a, name);
    if v.len() > 1 {
        return Err(fail("onlyOnce", p!("name" => name)));
    }
    Ok(v.into_iter().next())
}

pub fn many(a: &Args, name: &str) -> Vec<String> {
    a.options
        .iter()
        .filter(|(n, _)| n == name)
        .map(|(_, v)| v.clone())
        .collect()
}

/// `90d`, `12h`, `30m` → milliseconds.
pub fn duration_ms(s: &str) -> Option<i64> {
    let unit = match s.chars().last()? {
        'd' => 86_400_000,
        'h' => 3_600_000,
        'm' => 60_000,
        _ => return None,
    };
    let n = &s[..s.len() - 1];
    if n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    n.parse::<i64>().ok()?.checked_mul(unit)
}

/// Duration (`90d`, `12h`, `30m`) from `now` (whole seconds) or a date (`2027-03-01`,
/// `2027-03-01T12:00:00Z`), in milliseconds.
pub fn parse_expiry(s: &str, now_ms: i64) -> R<i64> {
    if let Some(d) = duration_ms(s) {
        return Ok((now_ms + d) / 1000 * 1000);
    }
    parse_date_ms(s).ok_or_else(|| fail("expiryUnreadable", p!("s" => s)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::i18n::{Fail, Lang, error_text};

    fn argv(s: &[&str]) -> Vec<String> {
        s.iter().map(|x| x.to_string()).collect()
    }

    fn err_en(e: Fail) -> String {
        error_text(Lang::En, &e)
    }

    #[test]
    fn positional_options_and_flags() {
        let a = parse_args(&argv(&[
            "token",
            "issue",
            "--right",
            "a",
            "--qr",
            "peer",
            "--right=b",
            "--out=x=y",
            "--pq",
        ]))
        .unwrap();
        assert_eq!(a.positional, ["token", "issue", "peer"]);
        assert_eq!(many(&a, "right"), ["a", "b"]);
        assert_eq!(one(&a, "out").unwrap().as_deref(), Some("x=y"));
        assert!(flag(&a, "qr") && flag(&a, "pq") && !flag(&a, "classic"));
        assert_eq!(one(&a, "until").unwrap(), None);
        assert_eq!(
            err_en(one(&a, "right").unwrap_err()),
            "give --right only once"
        );
        // a value may start with a dash
        let a = parse_args(&argv(&["--until", "-1"])).unwrap();
        assert_eq!(many(&a, "until"), ["-1"]);
    }

    #[test]
    fn unknown_options_and_missing_values() {
        let e = parse_args(&argv(&["--bis", "1d"])).unwrap_err();
        assert_eq!(err_en(e), "unknown option --bis (list with --help)");
        let e = parse_args(&argv(&["root", "--out"])).unwrap_err();
        assert_eq!(err_en(e), "--out needs a value");
    }

    #[test]
    fn after_two_dashes_everything_stays_as_it_is() {
        let given = argv(&[
            "run",
            "greeter",
            "--network",
            "prod",
            "--",
            "--size",
            "5",
            "--",
            "--version",
            "C:/x/ip4/y",
        ]);
        let a = parse_args(&given).unwrap();
        assert_eq!(a.positional, ["run", "greeter"]);
        assert_eq!(one(&a, "network").unwrap().as_deref(), Some("prod"));
        assert_eq!(a.after, ["--size", "5", "--", "--version", "C:/x/ip4/y"]);
        assert!(parse_args(&argv(&["run", "--"])).unwrap().after.is_empty());
        // `--` is no value
        let e = parse_args(&argv(&["run", "--network", "--", "x"])).unwrap_err();
        assert_eq!(err_en(e), "--network needs a value");
    }

    #[test]
    fn addresses_turned_into_paths_by_git_bash() {
        for s in [
            "C:/Program Files/Git/ip4/127.0.0.1/tcp/4100",
            "--listen=C:/Program Files/Git/ip4/0.0.0.0/tcp/4100",
            "listen=D:/Git/ip6/::1/tcp/1",
            "c:\\x/dns4/example.org/tcp/443",
        ] {
            assert!(msys_mangled(s), "{s}");
        }
        for s in [
            "/ip4/127.0.0.1/tcp/4100",
            "C:/work/node.json",
            "listen=/ip4/0.0.0.0/tcp/1",
            "x",
            "",
        ] {
            assert!(!msys_mangled(s), "{s}");
        }
        let e = parse_args(&argv(&[
            "node",
            "init",
            "--listen",
            "C:/Program Files/Git/ip4/127.0.0.1/tcp/4100",
        ]))
        .unwrap_err();
        assert!(err_en(e).contains("MSYS_NO_PATHCONV=1"));
    }

    #[test]
    fn durations() {
        assert_eq!(duration_ms("90d"), Some(90 * 86_400_000));
        assert_eq!(duration_ms("12h"), Some(12 * 3_600_000));
        assert_eq!(duration_ms("30m"), Some(30 * 60_000));
        assert_eq!(duration_ms("0d"), Some(0));
        for s in [
            "", "d", "1", "1s", "1D", "-1d", "+1d", "1.5d", " 1d", "1 d", "1dd", "ⅷd",
        ] {
            assert_eq!(duration_ms(s), None, "{s}");
        }
        assert_eq!(duration_ms("99999999999999999999d"), None, "overflow");
        assert_eq!(duration_ms("9999999999999999d"), None, "overflow");
    }

    #[test]
    fn expiry() {
        // 2026-12-21T12:00:00.500Z
        let now = 1_797_854_400_500;
        assert_eq!(
            parse_expiry("1d", now).unwrap(),
            1_797_854_400_000 + 86_400_000
        );
        assert_eq!(
            parse_expiry("30m", now).unwrap(),
            1_797_854_400_000 + 1_800_000
        );
        assert_eq!(parse_expiry("2027-03-01", now).unwrap(), 1_803_859_200_000);
        assert_eq!(
            parse_expiry("2027-03-01T12:00:00Z", now).unwrap(),
            1_803_859_200_000 + 43_200_000
        );
        let e = parse_expiry("tomorrow", now).unwrap_err();
        assert_eq!(
            err_en(e),
            "cannot read expiry: tomorrow (e.g. 90d, 12h or 2027-03-01)"
        );
    }
}
