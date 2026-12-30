//! The command `alligator` as a program (ported from admin/src/cli.test.ts, ticket.test.ts,
//! i18n.test.ts and start.test.ts): every test works in its own temporary directory and
//! creates its own nodes; started nodes listen only on 127.0.0.1 without mDNS.

mod common;
#[path = "../../rust/tests/ports/mod.rs"]
mod ports;

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{Receiver, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use alligator::cbor::{Value, decode_sequence};
use alligator::identity::{
    Profile, create_identity, parse_peer_id_text, peer_id_profile, peer_id_text,
};
use alligator::invite::{invite_id, invite_text, parse_invite};
use alligator::issue::decrypt_root_file;
use alligator::multiaddr::{multiaddr_text, parse_multiaddr};
use alligator::revocations::{
    RevocationRootConfig, create_revocation_store, revoked_ids, verify_revocation,
};
use alligator::roots::parse_root_id_text;
use alligator::ticket::parse_ticket;
use ports::free_port;
use serde_json::Value as J;

const BIN: &str = env!("CARGO_BIN_EXE_alligator");
const PASS: &str = "richtig-lange-passphrase";
const DAY_S: i64 = 86_400;

/// A temporary directory, removed at the end of the test.
struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        // a stopped engine may hold files for a moment (Windows)
        for _ in 0..20 {
            if std::fs::remove_dir_all(&self.0).is_ok() || !self.0.exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// A short folder: a Unix socket path may have at most 103 bytes under macOS.
fn temp_dir(prefix: &str) -> Dir {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).expect("random");
    let name: String = b.iter().map(|x| format!("{x:02x}")).collect();
    let short = prefix.strip_prefix("alligator-").unwrap_or(prefix);
    let p = common::base().join(format!("al-{short}-{name}"));
    std::fs::create_dir_all(&p).expect("temp dir");
    Dir(p)
}

struct Out {
    code: i32,
    out: String,
    err: String,
}

impl Out {
    fn last_err(&self) -> &str {
        self.err.lines().last().unwrap_or("")
    }
}

/// The command with `ALLIGATOR_LANG` and (unless given) `--lang` set to `lang`.
fn command(cwd: &Path, lang: &str, pass: &str, args: &[&str]) -> Command {
    let mut c = Command::new(BIN);
    c.args(args)
        .current_dir(cwd)
        .env("ALLIGATOR_PASSPHRASE", pass)
        .env("ALLIGATOR_LANG", lang)
        .stdin(Stdio::null());
    if !args
        .iter()
        .any(|a| *a == "--lang" || a.starts_with("--lang="))
    {
        c.args(["--lang", lang]);
    }
    c
}

fn run_with(cwd: &Path, lang: &str, pass: &str, args: &[&str]) -> Out {
    let o = command(cwd, lang, pass, args)
        .output()
        .expect("start alligator");
    Out {
        code: o.status.code().unwrap_or(-1),
        out: String::from_utf8_lossy(&o.stdout).replace("\r\n", "\n"),
        err: String::from_utf8_lossy(&o.stderr).replace("\r\n", "\n"),
    }
}

fn cmd(cwd: &Path, lang: &str, args: &[&str]) -> Out {
    run_with(cwd, lang, PASS, args)
}

/// Stdout of a successful command, without the final line break.
fn ok(cwd: &Path, lang: &str, args: &[&str]) -> String {
    let r = cmd(cwd, lang, args);
    assert_eq!(r.code, 0, "{}: {}", args.join(" "), r.err);
    r.out.trim_end_matches('\n').to_string()
}

fn now_s() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

/// `2027-01-19T12:00:00Z` → seconds since 1970.
fn parse_iso_s(s: &str) -> i64 {
    let b = s.as_bytes();
    assert!(
        s.len() == 20 && b[4] == b'-' && b[10] == b'T' && b[19] == b'Z',
        "date {s}"
    );
    let n = |r: std::ops::Range<usize>| s[r].parse::<i64>().expect("number");
    let (y, m, d) = (n(0..4), n(5..7), n(8..10));
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    days * DAY_S + n(11..13) * 3600 + n(14..16) * 60 + n(17..19)
}

/// Asserts that `secs` lies between `from` and `to` (both inclusive).
fn assert_between(secs: i64, from: i64, to: i64, what: &str) {
    assert!(
        from <= secs && secs <= to,
        "{what}: {secs} not in {from}..={to}"
    );
}

fn holder() -> String {
    peer_id_text(
        &create_identity(&[1u8; 32], Profile::Classic)
            .unwrap()
            .peer_id,
    )
}

/// The value after `prefix` in a line of `text`.
fn line_value<'a>(text: &'a str, prefix: &str) -> &'a str {
    text.lines()
        .find_map(|l| l.strip_prefix(prefix))
        .unwrap_or_else(|| panic!("no line {prefix:?} in:\n{text}"))
}

fn is_base32(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|c| c.is_ascii_lowercase() || (b'2'..=b'7').contains(&c))
}

// ---------------------------------------------------------------- roots and tokens

fn flow(profile: &str) {
    let d = temp_dir("alligator-is-cli");
    let dir = d.0.as_path();
    let holder = holder();

    let root_id = ok(dir, "de", &["root", "init", &format!("--{profile}")]);
    let id_bytes = parse_root_id_text(&root_id).expect("root id");
    assert_eq!(id_bytes.len(), if profile == "pq" { 68 } else { 34 });
    assert_eq!(
        std::fs::read_to_string(dir.join("root.root.id"))
            .unwrap()
            .trim(),
        root_id
    );
    let file = std::fs::read(dir.join("root.root")).unwrap();
    let root = decrypt_root_file(&file, PASS).expect("decrypt");
    assert!(
        !file.windows(32).any(|w| w == root.seed),
        "seed not in plain text"
    );
    assert_eq!(
        ok(dir, "de", &["root", "show"]),
        format!("profil  {profile}\nroot-id {root_id}")
    );
    assert_eq!(
        cmd(dir, "de", &["root", "init"]).code,
        1,
        "do not overwrite"
    );

    let start = now_s();
    ok(
        dir,
        "de",
        &[
            "token",
            "issue",
            &holder,
            "--right",
            "echo",
            "--prefix",
            "contacts.",
            "--group",
            "admins",
            "--expires",
            "30d",
            "--out",
            "a.token",
        ],
    );
    let end = now_s();
    let shown = ok(dir, "de", &["token", "show", "a.token"]);
    let expiry = parse_iso_s(line_value(&shown, "ablauf   "));
    assert_between(
        expiry,
        start + 30 * DAY_S,
        end + 30 * DAY_S,
        "expiry of a.token",
    );
    assert!(shown.contains("right_prefix(\"contacts.\")"), "{shown}");
    if profile == "pq" {
        assert!(shown.lines().any(|l| l == "siegel   gültig"), "{shown}");
    } else {
        assert!(!shown.contains("siegel"), "{shown}");
    }

    ok(
        dir,
        "de",
        &[
            "token",
            "attenuate",
            "a.token",
            "--only",
            "contacts.",
            "--expires",
            "1d",
            "--out",
            "b.token",
        ],
    );
    let shown_b = ok(dir, "de", &["token", "show", "b.token", "--root", &root_id]);
    assert!(
        shown_b.contains("block 1 (einschränkung, version 3"),
        "{shown_b}"
    );
    assert!(
        shown_b.contains("check if method($m), $m.starts_with(\"contacts.\")"),
        "{shown_b}"
    );

    let rev = ok(dir, "de", &["token", "revoke", "a.token"]);
    assert!(
        rev.len() == 128
            && rev
                .bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
        "{rev}"
    );
    assert_eq!(
        cmd(dir, "de", &["token", "revoke", "a.token"]).code,
        1,
        "already revoked"
    );
    ok(dir, "de", &["token", "revoke", "b.token", "--block", "1"]);

    let log = decode_sequence(&std::fs::read(dir.join("root.root.revocations")).unwrap()).unwrap();
    let pq_key = root.mldsa.as_ref().map(|m| m.public_key.clone());
    assert_eq!(pq_key.is_some(), profile == "pq");
    let entries: Vec<_> = log
        .iter()
        .map(|e| {
            let Value::Bytes(b) = e else {
                panic!("entry is not bytes")
            };
            verify_revocation(b, &id_bytes, pq_key.as_deref()).expect("valid revocation")
        })
        .collect();
    assert_eq!(entries.iter().map(|e| e.seq).collect::<Vec<_>>(), [1, 2]);
    assert_eq!(
        entries[0].until as i64, expiry,
        "until = expiry of the token"
    );
    assert_eq!(entries[0].revocation_id, alligator_hex(&rev));
    let Value::Bytes(second) = &log[1] else {
        panic!()
    };
    assert_eq!(
        &std::fs::read(dir.join("revocation-2.rev")).unwrap(),
        second
    );
}

/// A lost list of revocations: nothing is signed under a number that the nodes know already; the list
/// comes back from a node (SPEC 11.3, PLANUNG RE5).
#[test]
fn a_lost_revocation_list_comes_back_from_a_node() {
    let t = temp_dir("alligator-revlog-");
    let dir = &t.0;
    let root = ok(dir, "en", &["root", "init", "--classic"]);
    let root = root.lines().last().unwrap();
    let node = ["node", "init", "--root", "root.root.id", "--dir", "one"];
    ok(dir, "en", &[&node[..], &["--profile", "classic"]].concat());
    let log = dir.join("root.root.revocations");
    let revoke = |id: &str| {
        cmd(
            dir,
            "en",
            &["token", "revoke", &id.repeat(64), "--node", "one"],
        )
    };
    let restore = |more: &[&str]| cmd(dir, "en", &[&["root", "revocations"], more].concat());
    let list = || -> Vec<(u64, u8)> {
        let key = parse_root_id_text(root).unwrap();
        let one = |v: &Value| match v {
            Value::Bytes(b) => verify_revocation(b, &key, None).unwrap(),
            _ => panic!("entry is not bytes"),
        };
        let l = decode_sequence(&std::fs::read(&log).unwrap()).unwrap();
        l.iter()
            .map(one)
            .map(|r| (r.seq, r.revocation_id[0]))
            .collect()
    };
    for id in ["a1", "a2"] {
        assert_eq!(revoke(id).code, 0);
    }
    std::fs::remove_file(&log).unwrap();
    let r = revoke("a3");
    assert_eq!(r.code, 1);
    assert!(r.err.contains("--from <node.json>"), "{}", r.err);
    assert!(!log.exists());

    let r = restore(&["--from", "one/node.json"]);
    assert_eq!(r.code, 0, "{}", r.err);
    assert_eq!(list(), [(1, 0xa1), (2, 0xa2)]);
    assert_eq!(revoke("a3").code, 0);
    assert_eq!(list(), [(1, 0xa1), (2, 0xa2), (3, 0xa3)]);

    // begun anew by mistake: the node says so, and what was signed gets a new number
    std::fs::remove_file(&log).unwrap();
    assert_eq!(restore(&["--new"]).code, 0);
    assert_eq!(restore(&["--new"]).code, 1, "never writes over a list");
    let r = revoke("a4");
    assert_eq!(r.code, 1);
    assert!(
        r.err.contains("the list of this root is incomplete"),
        "{}",
        r.err
    );
    let r = restore(&["--from", "one/node.json"]);
    assert_eq!(r.code, 0, "{}", r.err);
    assert_eq!(list(), [(1, 0xa1), (2, 0xa2), (3, 0xa3), (4, 0xa4)]);
    assert!(dir.join("revocation-4.rev").exists(), "{}", r.err);
    assert_eq!(restore(&["--from", "one/node.json"]).code, 0);
    assert_eq!(list().len(), 4, "the node has taken it");
    for wrong in [&[][..], &["--new", "--from", "one/node.json"]] {
        assert_eq!(restore(wrong).code, 1);
    }
}

/// `token revoke --node`: the folder of a node gets the revocations it reads when it starts.
#[test]
fn revoke_into_the_folder_of_a_node() {
    for profile in ["pq", "classic"] {
        let d = temp_dir("alligator-is-cli");
        let dir = d.0.as_path();
        let init: &[&str] = match profile {
            "classic" => &["root", "init", "--classic"],
            _ => &["root", "init"],
        };
        let root_id = ok(dir, "en", init);
        let root_id = root_id.lines().last().unwrap();
        for t in ["a.token", "b.token"] {
            let args = ["token", "issue", &holder(), "--right", "echo", "--out", t];
            ok(dir, "en", &args);
        }
        for n in ["one", "two"] {
            let args = ["node", "init", "--root", "root.root.id", "--dir", n];
            ok(dir, "en", &[&args[..], &["--profile", profile]].concat());
        }
        ok(dir, "en", &["node", "init", "--dir", "foreign"]);
        let count = |node: &str| {
            let dir = dir.join(node);
            let id = parse_root_id_text(root_id).unwrap();
            let config = RevocationRootConfig {
                root_pq_key: std::fs::read(dir.join(format!("roots/{}.pq", hex::encode(&id)))).ok(),
                root_id: id,
            };
            let from = Some(dir.join("revocations"));
            let s = create_revocation_store(vec![config], from, Duration::ZERO, 0).unwrap();
            revoked_ids(&s).len()
        };
        // a node that does not trust the root: said before anything is signed
        let r = cmd(
            dir,
            "en",
            &["token", "revoke", "a.token", "--node", "foreign"],
        );
        assert_eq!(r.code, 1);
        assert!(r.err.contains("does not trust this root"), "{}", r.err);
        let log = dir.join("root.root.revocations");
        assert!(std::fs::read(log).unwrap().is_empty());

        let r = cmd(dir, "en", &["token", "revoke", "a.token", "--node", "one"]);
        assert_eq!(r.code, 0, "{}", r.err);
        assert!(r.err.contains("revocations written to"), "{}", r.err);
        assert!(!dir.join("revocation-1.rev").exists(), "only with --out");
        assert_eq!((count("one"), count("two")), (1, 0));
        // all revocations of the root, so a node added later has the first one too
        let both = ["token", "revoke", "b.token", "--node", "one", "--node"];
        ok(dir, "en", &[&both[..], &["two/node.json"]].concat());
        assert_eq!((count("one"), count("two")), (2, 2));
        // signed already: written again, no error
        std::fs::remove_dir_all(dir.join("one/revocations")).unwrap();
        ok(dir, "en", &["token", "revoke", "a.token", "--node", "one"]);
        assert_eq!(count("one"), 2);
    }
}

fn alligator_hex(s: &str) -> Vec<u8> {
    hex::decode(s).expect("hex")
}

#[test]
fn flow_with_root_token_attenuation_and_revocation_classic() {
    flow("classic");
}

#[test]
fn flow_with_root_token_attenuation_and_revocation_pq() {
    flow("pq");
}

#[test]
fn error_cases_passphrase_lifetime_names_help() {
    let d = temp_dir("alligator-is-cli");
    let dir = d.0.as_path();
    let holder = holder();
    ok(dir, "de", &["root", "init", "--classic"]);
    let r = cmd(
        dir,
        "de",
        &[
            "token",
            "issue",
            &holder,
            "--right",
            "echo",
            "--expires",
            "91d",
        ],
    );
    assert_eq!(r.code, 1);
    assert!(r.last_err().contains("höchstens 90 Tage"), "{}", r.err);
    let r = cmd(dir, "de", &["token", "issue", &holder, "--right", "a\")"]);
    assert_eq!(r.code, 1);
    assert!(r.last_err().contains("name not allowed"), "{}", r.err);
    assert_eq!(
        cmd(dir, "de", &["token", "issue", &holder]).code,
        1,
        "token without right"
    );
    assert_eq!(
        cmd(dir, "de", &["token", "issue", "bkaputt", "--right", "echo"]).code,
        1
    );
    let r = run_with(dir, "de", "falsche-passphrase-123", &["root", "show"]);
    assert_eq!(r.code, 1);
    assert!(r.last_err().contains("wrong passphrase"), "{}", r.err);

    let short = temp_dir("alligator-is-cli");
    let r = run_with(&short.0, "de", "kurz", &["root", "init"]);
    assert_eq!(r.code, 1);
    assert_eq!(
        r.last_err(),
        "Fehler: Passphrase zu kurz (mindestens 12 Zeichen)"
    );
    assert!(!short.0.join("root.root").exists());

    let help = cmd(dir, "de", &[]);
    assert_eq!(help.code, 0);
    assert!(help.out.contains("token issue"), "{}", help.out);
    assert_eq!(cmd(dir, "de", &["gibt", "es-nicht"]).code, 2);
    // options are checked (no silently ignored typos)
    let r = cmd(dir, "en", &["root", "show", "--fiel", "x"]);
    assert_eq!(r.code, 1);
    // the value of a node call argument is parsed before the node is contacted
    let r = cmd(dir, "en", &["node", "call", "m", "hex:zz"]);
    assert_eq!((r.code, r.last_err()), (1, "error: invalid hex"));
}

#[test]
fn node_init_and_node_check() {
    let d = temp_dir("alligator-is-cli");
    let dir = d.0.as_path();
    ok(dir, "de", &["root", "init", "--pq"]);
    // only written, never started: the default listen address is part of the check
    let out = ok(
        dir,
        "de",
        &[
            "node",
            "init",
            "--app-key",
            "net",
            "--root",
            "root.root.id",
            "--dir",
            "node-dir",
        ],
    );
    assert_eq!(
        out.lines().last(),
        Some("config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/0.0.0.0/tcp/4100")
    );
    let seed = std::fs::read_to_string(dir.join("node-dir").join("node.seed")).unwrap();
    assert!(
        seed.len() == 65
            && seed.ends_with('\n')
            && seed[..64]
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)),
        "{seed:?}"
    );
    let r = cmd(
        dir,
        "de",
        &["node", "init", "--app-key", "net", "--dir", "node-dir"],
    );
    assert_eq!(r.code, 1, "overwrites nothing");
    assert!(r.last_err().contains("gibt es schon"), "{}", r.err);
    let node_json = Path::new("node-dir").join("node.json");
    let node_json = node_json.to_str().unwrap();
    ok(dir, "de", &["node", "check", node_json]);
    // other users may read the seed file: a warning, here and at the start (SPEC 11.4)
    #[cfg(unix)]
    for (mode, want) in [(0o644, true), (0o600, false)] {
        use std::os::unix::fs::PermissionsExt;
        let seed = dir.join("node-dir").join("node.seed");
        std::fs::set_permissions(seed, std::fs::Permissions::from_mode(mode)).unwrap();
        let r = cmd(dir, "de", &["node", "check", node_json]);
        assert_eq!(
            (r.code, r.err.contains("chmod 600")),
            (0, want),
            "{}",
            r.err
        );
    }
    std::fs::write(
        dir.join("node-dir").join("access.datalog"),
        "group_right(\"a\", \"b\")",
    )
    .unwrap();
    let r = cmd(dir, "de", &["node", "check", node_json]);
    assert_eq!(r.code, 1);
    assert!(
        r.last_err()
            .contains("access.datalog, line 1: \";\" expected"),
        "{}",
        r.err
    );
    // without an appKey: a new network with a random one (more in app_key.rs)
    let r = cmd(dir, "de", &["node", "init", "--dir", "leer"]);
    assert_eq!(r.code, 0, "{}", r.err);
    assert!(r.err.contains("neues Netz entstanden"), "{}", r.err);
    let root_id = std::fs::read_to_string(dir.join("root.root.id")).unwrap();
    let r = cmd(
        dir,
        "de",
        &[
            "node",
            "init",
            "--app-key",
            "x",
            "--profile",
            "pq",
            "--root",
            root_id.trim(),
            "--dir",
            "k2",
            "--listen",
            "/ip4/1.2.3.4/tcp/99999",
        ],
    );
    assert_eq!(r.code, 1);
    assert!(r.last_err().contains("listen[0]"), "{}", r.err);
    assert!(!dir.join("k2").exists(), "nothing written");
}

// ---------------------------------------------------------------- tickets

fn ticket(profile: &str) {
    let d = temp_dir("alligator-ticket");
    let dir = d.0.as_path();
    // only written, never started: the unspecified default address is what is checked
    ok(
        dir,
        "de",
        &[
            "node",
            "init",
            "--app-key",
            "test",
            "--profile",
            profile,
            "--dir",
            ".",
        ],
    );
    let r = cmd(dir, "de", &["ticket", "create"]);
    assert_eq!(r.code, 1);
    assert!(r.err.contains("unspezifisch"), "{}", r.err);
    ok(
        dir,
        "de",
        &[
            "ticket",
            "create",
            "--addr",
            "/ip4/203.0.113.7/tcp/4100",
            "--addr",
            "/dns/node.example.org/tcp/443",
            "--out",
            "t.txt",
        ],
    );
    let text = std::fs::read_to_string(dir.join("t.txt"))
        .unwrap()
        .trim()
        .to_string();
    let tk = parse_ticket(&text).expect("ticket");
    let expected = if profile == "pq" {
        Profile::Pq
    } else {
        Profile::Classic
    };
    assert_eq!(peer_id_profile(&tk.peer_id), expected);
    assert_eq!(tk.addrs.len(), 2);
    assert!(tk.static_ek.is_none());
    let shown = ok(dir, "de", &["ticket", "show", "t.txt"]);
    let lines: Vec<&str> = shown.lines().collect();
    assert!(
        lines[0].starts_with(&format!(
            "ticket ok: profil={profile} adressen=2 static-ek=nein"
        )),
        "{shown}"
    );
    assert_eq!(
        lines[2..],
        [
            "adresse  /ip4/203.0.113.7/tcp/4100",
            "adresse  /dns/node.example.org/tcp/443"
        ]
    );

    // upper case (as from a QR code) and QR output
    let r = cmd(dir, "de", &["ticket", "show", &text.to_uppercase(), "--qr"]);
    assert_eq!(r.code, 0, "{}", r.err);
    let info = r
        .err
        .split("Version ")
        .nth(1)
        .unwrap_or_else(|| panic!("no QR info: {}", r.err));
    let (version, rest) = info.split_once(" (").expect("version");
    let size: usize = rest.split_once('×').expect("size").0.parse().expect("size");
    assert!(version.parse::<usize>().is_ok(), "{version}");
    let qr_lines: Vec<&str> = r.out.trim_end_matches('\n').split('\n').skip(4).collect();
    assert_eq!(qr_lines.len(), (size + 8).div_ceil(2));
    for l in &qr_lines {
        assert_eq!(l.chars().count(), size + 8, "{l:?}");
        assert!(l.chars().all(|c| " █▀▄".contains(c)), "{l:?}");
    }

    // static-ek
    let r = cmd(
        dir,
        "de",
        &[
            "ticket",
            "create",
            "--addr",
            "/ip6/2001:db8::7/tcp/4100",
            "--static-ek",
        ],
    );
    if profile == "classic" {
        assert_eq!(r.code, 1);
        assert!(r.err.contains("nur im Profil pq"), "{}", r.err);
    } else {
        assert_eq!(r.code, 0, "{}", r.err);
        assert!(
            parse_ticket(r.out.trim())
                .expect("ticket")
                .static_ek
                .is_some()
        );
    }

    // invalid
    let r = cmd(dir, "de", &["ticket", "show", &text[..text.len() - 3]]);
    assert_eq!(r.code, 1);
    assert!(r.err.contains("Ticket ungültig"), "{}", r.err);
}

#[test]
fn ticket_create_and_show_classic() {
    ticket("classic");
}

#[test]
fn ticket_create_and_show_pq() {
    ticket("pq");
}

// ---------------------------------------------------------------- languages

#[test]
fn command_line_in_english_and_german_lang_overrides() {
    let d = temp_dir("alligator-lang");
    let dir = d.0.as_path();
    let help = cmd(dir, "en", &["--help"]);
    assert_eq!(help.code, 0);
    assert!(
        help.out
            .starts_with("alligator – nodes, roots, tokens and tickets"),
        "{}",
        help.out
    );
    assert!(help.out.contains("--until date"), "{}", help.out);
    let r = cmd(dir, "en", &["token", "show"]);
    assert_eq!((r.code, r.last_err()), (1, "error: token file missing"));
    let r = cmd(dir, "en", &["token", "show", "--lang", "de"]);
    assert_eq!((r.code, r.last_err()), (1, "Fehler: Token-Datei fehlt"));
    let r = cmd(dir, "en", &["token", "show", "--lang", "fr"]);
    assert_eq!((r.code, r.last_err()), (1, "error: --lang de or en"));
    // ALLIGATOR_LANG alone
    let r = command(dir, "de", PASS, &["token", "show", "--lang=de"])
        .output()
        .unwrap();
    assert!(String::from_utf8_lossy(&r.stderr).contains("Fehler: Token-Datei fehlt"));

    let r = cmd(dir, "en", &["root", "init", "--classic"]);
    assert_eq!(r.code, 0, "{}", r.err);
    assert!(
        r.last_err().starts_with("root created (profile classic)"),
        "{}",
        r.err
    );
    let shown = ok(dir, "en", &["root", "show"]);
    assert!(shown.starts_with("profile classic\nroot-id "), "{shown}");

    let zeros = "00".repeat(64);
    let r = cmd(dir, "en", &["token", "revoke", &zeros, "--bis", "1d"]);
    assert_eq!(r.code, 1, "German option is gone");
    let start = now_s();
    let r = cmd(dir, "en", &["token", "revoke", &zeros, "--until", "1d"]);
    let end = now_s();
    assert_eq!(r.code, 0, "{}", r.err);
    let rest = r
        .last_err()
        .strip_prefix("revocation 1 signed (")
        .unwrap_or_else(|| panic!("{}", r.err));
    let (bytes, rest) = rest.split_once(" bytes, valid until ").expect("bytes");
    assert!(bytes.parse::<usize>().is_ok(), "{bytes}");
    let (date, path) = rest.split_once("): ").expect("date");
    assert_eq!(path, "revocation-1.rev");
    // whole seconds, rounded up
    assert_between(
        parse_iso_s(date),
        start + DAY_S,
        end + 1 + DAY_S,
        "valid until",
    );
    assert_eq!(r.out.trim(), zeros);
}

// ---------------------------------------------------------------- alligator run

/// A running `alligator run`: stdout line by line, stderr collected. Drop stops it with
/// everything it started (the engine runs as a child of alligator).
struct Running {
    child: Child,
    lines: Receiver<String>,
    err: Arc<Mutex<String>>,
}

impl Drop for Running {
    fn drop(&mut self) {
        kill_tree(&mut self.child);
    }
}

#[cfg(windows)]
fn kill_tree(child: &mut Child) {
    let _ = Command::new("taskkill")
        .args(["/T", "/F", "/PID", &child.id().to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(unix)]
fn kill_tree(child: &mut Child) {
    // the child leads its own process group (see `start`)
    let _ = Command::new("kill")
        .args(["-KILL", "--", &format!("-{}", child.id())])
        .status();
    let _ = child.kill();
    let _ = child.wait();
}

fn start(cwd: &Path, args: &[&str]) -> Running {
    spawn_running(command(cwd, "en", PASS, args))
}

fn spawn_running(mut c: Command) -> Running {
    c.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut c, 0);
    let mut child = c.spawn().expect("start alligator run");
    let (tx, lines) = channel();
    let stdout = child.stdout.take().unwrap();
    std::thread::spawn(move || {
        for l in BufReader::new(stdout).lines() {
            let Ok(l) = l else { break };
            if tx.send(l.trim_end_matches('\r').to_string()).is_err() {
                break;
            }
        }
    });
    let err = Arc::new(Mutex::new(String::new()));
    let mut stderr = child.stderr.take().unwrap();
    let e = err.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        while let Ok(n) = stderr.read(&mut buf) {
            if n == 0 {
                break;
            }
            e.lock()
                .unwrap()
                .push_str(&String::from_utf8_lossy(&buf[..n]));
        }
    });
    Running { child, lines, err }
}

impl Running {
    fn line(&self) -> String {
        self.lines
            .recv_timeout(Duration::from_secs(60))
            .unwrap_or_else(|_| {
                std::thread::sleep(Duration::from_millis(200));
                panic!(
                    "no line from alligator run; stderr:\n{}",
                    self.err.lock().unwrap()
                )
            })
    }

    /// The lines up to the local path: returns the peer ID.
    fn started(&self) -> String {
        self.started_at().0
    }

    /// Like `started`, with the TCP port.
    fn started_at(&self) -> (String, u16) {
        let first = self.line();
        let peer = first
            .strip_prefix("node running: ")
            .unwrap_or_else(|| panic!("{first}"));
        assert!(is_base32(peer), "{first}");
        let listen = self.line();
        let port = listen
            .strip_prefix("  listening    127.0.0.1:")
            .unwrap_or_else(|| panic!("{listen}"));
        assert!(port.parse::<u16>().is_ok_and(|p| p > 0), "{listen}");
        let local = self.line();
        assert!(
            local.starts_with("  local        ") && local.len() > 15,
            "{local}"
        );
        (peer.to_string(), port.parse().expect("port"))
    }
}

/// `node init` in `<dir>/n` and a node.json for tests: only 127.0.0.1, no mDNS.
fn test_node(dir: &Path) -> PathBuf {
    ok(
        dir,
        "en",
        &[
            "node",
            "init",
            "--app-key",
            "test",
            "--profile",
            "classic",
            "--listen",
            "/ip4/127.0.0.1/tcp/0",
            "--dir",
            "n",
        ],
    );
    let path = dir.join("n").join("node.json");
    let mut j: J = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    j["mdns"] = J::Bool(false);
    assert_eq!(j["listen"], serde_json::json!(["/ip4/127.0.0.1/tcp/0"]));
    std::fs::write(&path, serde_json::to_string_pretty(&j).unwrap()).unwrap();
    path
}

/// The status of the node, key → value.
fn status_value(dir: &Path, key: &str) -> String {
    let s = ok(dir, "en", &["node", "status", "--node", "n/node.json"]);
    s.lines()
        .find_map(|l| {
            let (k, v) = l.split_once("  ")?;
            (k.trim() == key).then(|| v.trim().to_string())
        })
        .unwrap_or_else(|| panic!("no {key} in status:\n{s}"))
}

/// A peer ID mistyped in its hash part (profile pq) is readable, but does not fit the node.
#[test]
fn names_a_peer_id_that_does_not_fit_the_node() {
    let d = temp_dir("alligator-typo");
    let dir = d.0.as_path();
    let path = test_node(dir);
    let mut j: J = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    j["profile"] = "pq".into();
    std::fs::write(&path, j.to_string()).unwrap();
    let caller = [
        "node",
        "init",
        "--app-key",
        "test",
        "--profile",
        "pq",
        "--dir",
        "b",
    ];
    ok(dir, "en", &caller);
    let node = start(dir, &["run", "n/node.json", "--lang", "en"]);
    let (peer, port) = node.started_at();
    let mut typo = parse_peer_id_text(&peer).unwrap();
    typo.0[50] ^= 1;
    let typo = peer_id_text(&typo);
    let addr = format!("127.0.0.1:{port}");
    let ping = [
        "node", "call", "$ping", "--peer", &typo, "--addr", &addr, "--as", "b",
    ];
    for (lang, want) in [
        (
            "en",
            format!("error: the node at {addr} does not match this peer ID – is it correct?"),
        ),
        (
            "de",
            format!("Fehler: Der Knoten an {addr} passt nicht zu dieser Peer-ID – stimmt sie?"),
        ),
    ] {
        let r = cmd(dir, lang, &ping);
        assert_eq!((r.code, r.last_err()), (1, want.as_str()));
    }
}

#[test]
fn run_rust_engine_starts_answers_and_stops() {
    let d = temp_dir("alligator-run");
    let dir = d.0.as_path();
    test_node(dir);
    let node = start(dir, &["run", "n/node.json", "--lang", "en"]);
    let peer = node.started();
    assert_eq!(status_value(dir, "profile"), "classic");
    assert_eq!(status_value(dir, "peer-id"), peer);
    let methods = ok(dir, "en", &["node", "methods", "--node", "n/node.json"]);
    assert!(
        methods
            .lines()
            .any(|l| l.split_whitespace().next() == Some("admin.status")),
        "{methods}"
    );
    // built-in methods in the language of the command (MB1)
    let methods = ok(dir, "de", &["node", "methods", "--node", "n/node.json"]);
    assert!(methods.contains("Zustand des Knotens"), "{methods}");
    // config set: key=value pairs, values as JSON
    let r = cmd(
        dir,
        "en",
        &["node", "config", "set", "--node", "n/node.json", "=x"],
    );
    assert_eq!((r.code, r.last_err()), (1, "error: key=value expected: =x"));
    let r = cmd(
        dir,
        "en",
        &[
            "node",
            "config",
            "set",
            "--node",
            "n/node.json",
            "mode=open",
        ],
    );
    assert_eq!(r.code, 0, "{}", r.err);
    assert!(
        r.err
            .contains("saved; takes effect after the node restarts"),
        "{}",
        r.err
    );
    let saved: J =
        serde_json::from_str(&std::fs::read_to_string(dir.join("n").join("node.json")).unwrap())
            .unwrap();
    assert_eq!(saved["mode"], "open");
    assert_eq!(saved["mdns"], false);
    // root with only group rights (PLANUNG ZB1): --group, shown with its scope in ls
    let root9 = alligator::roots::root_id_text(&alligator::roots::root_id_from_seed(
        &[9; 32],
        alligator::Profile::Classic,
    ));
    let node_arg = ["--node", "n/node.json"];
    ok(
        dir,
        "en",
        &[
            &["node", "roots", "add"][..],
            &node_arg,
            &[&root9, "--group", "chat", "--group", "ops"],
        ]
        .concat(),
    );
    ok(
        dir,
        "en",
        &[&["node", "roots", "add"][..], &node_arg, &[&root9]].concat(),
    );
    let ls = ok(
        dir,
        "en",
        &[&["node", "roots", "ls"][..], &node_arg].concat(),
    );
    assert_eq!(ls, format!("{root9}  prefixes=- groups=chat,ops"));
    ok(
        dir,
        "en",
        &[&["node", "roots", "remove"][..], &node_arg, &[&root9]].concat(),
    );
    assert_eq!(
        ok(
            dir,
            "en",
            &[&["node", "roots", "ls"][..], &node_arg].concat()
        ),
        ""
    );
    drop(node);
}

/// BA2, BA3: `--version`, the node.json here or a folder as the target, a ticket instead of
/// peer ID and address, plain messages when no node runs, codes with an explanation and
/// addresses that Git Bash turned into paths.
#[test]
fn targets_tickets_and_plain_errors() {
    let d = temp_dir("alligator-targets");
    let dir = d.0.as_path();
    let n = dir.join("n");
    let v = ok(dir, "en", &["--version"]);
    assert_eq!(v, format!("alligator {}", env!("CARGO_PKG_VERSION")));
    let r = cmd(dir, "en", &["release", "sign", "--lang", "en", "--version"]);
    assert_eq!(
        (r.code, r.last_err()),
        (1, "error: --version needs a value")
    );
    let r = cmd(
        dir,
        "en",
        &[
            "node",
            "init",
            "--app-key",
            "x",
            "--listen",
            "C:/Program Files/Git/ip4/127.0.0.1/tcp/4100",
        ],
    );
    assert!(r.last_err().contains("MSYS_NO_PATHCONV=1"), "{}", r.err);
    test_node(dir);
    // nothing runs yet: a plain message instead of a failed handshake
    let r = cmd(&n, "en", &["node", "status"]);
    assert!(
        r.last_err().starts_with("error: no node running at ")
            && r.last_err().contains("alligator run"),
        "{}",
        r.err
    );
    let r = cmd(dir, "en", &["node", "status"]);
    assert!(r.last_err().contains("no node.json here"), "{}", r.err);
    // a path that no Unix socket can have: the reason instead of "handshake" (PLANUNG CI24)
    if cfg!(unix) {
        let long = "n".repeat(110);
        std::fs::create_dir(dir.join(&long)).unwrap();
        for f in std::fs::read_dir(&n).unwrap().flatten() {
            std::fs::copy(f.path(), dir.join(&long).join(f.file_name())).unwrap();
        }
        for (lang, text) in [
            ("en", "the path of the local socket is too long ("),
            ("de", "Der Pfad des lokalen Sockets ist zu lang ("),
        ] {
            let r = cmd(&dir.join(&long), lang, &["node", "status"]);
            assert!(r.last_err().contains(text), "{}", r.err);
        }
    }
    let node = start(dir, &["run", "n/node.json"]);
    let (peer, port) = node.started_at();
    // the node.json here, or a folder
    assert!(ok(&n, "en", &["node", "status"]).contains(&peer));
    assert!(ok(dir, "en", &["node", "status", "--node", "n"]).contains(&peer));
    let r = cmd(&n, "en", &["node", "call", "nope"]);
    assert!(
        r.last_err()
            .contains("404 nope – the node does not offer this method"),
        "{}",
        r.err
    );
    // BA4: readable values, own methods only, protocol methods by name
    let s = ok(&n, "en", &["node", "status"]);
    assert!(
        s.lines().any(|l| l.starts_with("addresses")
            && l.ends_with("– (no public one; only LAN or 127.0.0.1)")),
        "{s}"
    );
    let r = cmd(&n, "en", &["node", "methods", "--own"]);
    assert_eq!((r.code, r.out.as_str()), (0, ""), "{}", r.err);
    assert!(r.err.contains("0 functions and streams"), "{}", r.err);
    assert_eq!(ok(&n, "en", &["node", "call", "$ping"]), "null");
    assert!(ok(&n, "en", &["node", "call", "$describe"]).contains("\"admin.status\""));
    assert!(
        !ok(&n, "en", &["node", "methods"]).contains("PLANUNG"),
        "no PLANUNG ids in descriptions"
    );
    // a ticket instead of peer ID and address; the profile from the peer ID
    let addr = format!("/ip4/127.0.0.1/tcp/{port}");
    let ticket = ok(
        dir,
        "en",
        &["ticket", "create", "n/node.json", "--addr", &addr],
    );
    std::fs::write(dir.join("t.txt"), &ticket).unwrap();
    ok(
        dir,
        "en",
        &["root", "init", "--classic", "--file", "net.root"],
    );
    ok(
        dir,
        "en",
        &["node", "roots", "add", "net.root.id", "--node", "n"],
    );
    let me = ok(dir, "en", &["node", "whoami", "--profile", "classic"]);
    let r = cmd(
        dir,
        "en",
        &[
            "token",
            "issue",
            &me,
            "--prefix",
            "admin.",
            "--file",
            "net.root",
            "--out",
            "adm.token",
        ],
    );
    assert_eq!(r.code, 0, "{}", r.err);
    // a ticket where a peer ID is asked: the token names the node
    let r = cmd(
        dir,
        "en",
        &[
            "token", "issue", "t.txt", "--right", "x", "--file", "net.root",
        ],
    );
    assert!(r.err.contains(&format!("token for {peer},")), "{}", r.err);
    let net = ["--token", "adm.token", "--app-key", "test"];
    let s = ok(
        dir,
        "en",
        &[&["node", "status", "--peer", &ticket][..], &net].concat(),
    );
    assert!(s.contains(&peer), "{s}");
    let r = cmd(
        dir,
        "en",
        &[&["node", "connect", "t.txt"][..], &net].concat(),
    );
    assert!(r.err.contains("connected (network)"), "{}", r.err);
    let saved: J =
        serde_json::from_str(&std::fs::read_to_string(dir.join("admin.target.json")).unwrap())
            .unwrap();
    assert_eq!(
        (
            saved["peer"].as_str(),
            saved["addr"].as_str(),
            saved["profile"].as_str()
        ),
        (Some(peer.as_str()), Some(addr.as_str()), Some("classic"))
    );
    // without the right to read the state the target is remembered as well (PN3)
    let hello = [
        "token", "issue", &me, "--right", "x", "--file", "net.root", "--out", "x.token",
    ];
    assert_eq!(cmd(dir, "en", &hello).code, 0);
    let to = [
        "--target",
        "x.json",
        "--token",
        "x.token",
        "--app-key",
        "test",
    ];
    let r = cmd(
        dir,
        "en",
        &[&["node", "connect", "t.txt"][..], &to].concat(),
    );
    assert_eq!(r.code, 0, "{}", r.err);
    assert!(
        r.err.contains("target saved") && r.err.contains("may not read"),
        "{}",
        r.err
    );
    assert!(dir.join("x.json").is_file());
    // the remembered target comes before the node.json here
    assert!(ok(dir, "en", &["node", "status"]).contains(&peer));
    let r = cmd(dir, "en", &["node", "connect", "n", "--node", "n"]);
    assert!(r.last_err().contains("target given twice"), "{}", r.err);
    let r = cmd(dir, "en", &["node", "status", "--peer", "bxyz"]);
    assert_eq!(
        r.last_err(),
        "error: bxyz: neither a peer ID (b…) nor a ticket (alg1…)"
    );
    // a peer ID with a character missing
    for (lang, want) in [
        ("en", "error: invalid peer ID – mistyped or incomplete?"),
        (
            "de",
            "Fehler: Peer-ID ungültig – vertippt oder unvollständig?",
        ),
    ] {
        let r = cmd(
            dir,
            lang,
            &["node", "status", "--peer", &peer[..peer.len() - 1]],
        );
        assert_eq!(r.last_err(), format!("{want} ({}…)", &peer[..16]));
    }
    drop(node);
    // stopped: nothing answers at the address
    let r = cmd(dir, "en", &["node", "status"]);
    assert_eq!(
        r.last_err(),
        format!(
            "error: nothing answers at {addr}: the node is not running, or the address is wrong"
        )
    );
    let r = cmd(dir, "en", &["token", "issue", &me, "--file", "none.root"]);
    assert!(r.last_err().contains("--file file.root"), "{}", r.err);
}

const HELLO: &str = r#"[{
	name: "hello",
	id: 8,
	describe: {
		desc: { en: "greets", de: "begrüßt" },
		args: { t: "tuple", elems: [{ t: "str", desc: { en: "name", de: "Name" } }] },
		result: { t: "str" },
	},
	handler: (c) => "hi " + c.args[0],
}]"#;

/// An own program for `run node.json --engine node --program`: a node with these methods that
/// prints the start line of an engine.
fn own_program(methods: &str) -> String {
    let js = repo_dir().join("js/src/main.ts").display().to_string();
    let js = format!("file:///{}", js.replace('\\', "/").trim_start_matches('/'));
    format!(
        r#"import {{ runNode }} from "{js}";
const methods = {methods};
const n = await runNode(process.argv[2], {{ methods }});
console.log(JSON.stringify({{ peer: n.peer, addresses: n.addresses, local: n.local, methods: methods.length }}));
for (const s of ["SIGINT", "SIGTERM"]) process.once(s, () => void n.close().then(() => process.exit(0)));
"#
    )
}

fn repo_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

fn node_available() -> bool {
    Command::new("node")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[test]
fn run_node_engine_and_an_own_program() {
    if !node_available() {
        eprintln!("note: node is not on PATH; skipping the Node.js engine");
        return;
    }
    let d = temp_dir("alligator-run-node");
    let dir = d.0.as_path();
    std::fs::write(dir.join("service.ts"), own_program(HELLO)).unwrap();
    let node_json = test_node(dir);
    let js = repo_dir().join("js");

    // without --program: alligator/bin/node resolved from the working directory, without own
    // methods
    let path = node_json.to_str().unwrap();
    let node = start(&js, &["run", path, "--engine", "node"]);
    let peer = node.started();
    assert_eq!(status_value(dir, "peer-id"), peer);
    drop(node);
    // a bad start: the engine ends with code 2, alligator itself with 1
    let bad = cmd(&js, "en", &["run", "missing.json", "--engine", "node"]);
    assert_eq!(bad.code, 1);
    assert_eq!(
        bad.last_err(),
        "error: node ended with code 2",
        "{}",
        bad.err
    );

    let args = [
        "run",
        "n/node.json",
        "--engine",
        "node",
        "--program",
        "service.ts",
    ];
    let node = start(dir, &args);
    let peer = node.started();
    assert_eq!(status_value(dir, "peer-id"), peer);
    let target = ["--node", "n/node.json"];
    // own methods in the language of the command, also inside the schemas (SPEC 7.2)
    for (lang, text, name) in [("en", "greets", "\"name\""), ("de", "begrüßt", "\"Name\"")] {
        let list = [&["node", "methods", "--own", "--schema"][..], &target];
        let methods = ok(dir, lang, &list.concat());
        let mut lines = methods.lines();
        let first: Vec<_> = lines.next().unwrap_or("").split_whitespace().collect();
        assert_eq!(first, ["hello", "call", text], "{methods}");
        assert!(
            lines.any(|l| l.contains("args") && l.contains(name)),
            "{methods}"
        );
    }
    assert_eq!(
        ok(
            dir,
            "en",
            &[&["node", "call"][..], &target, &["hello", "Anna"]].concat()
        ),
        "\"hi Anna\""
    );
    let wrong = cmd(
        dir,
        "en",
        &[&["node", "call"][..], &target, &["hello", "1"]].concat(),
    );
    assert_eq!(wrong.code, 1, "argument against the schema of the method");
    assert!(wrong.err.contains("400"), "{}", wrong.err);
    drop(node);

    // killed alligator: the engine ends with it (job object, Windows), no orphan
    #[cfg(windows)]
    {
        let mut node = start(dir, &args);
        node.started();
        let _ = node.child.kill();
        let _ = node.child.wait();
        let gone = (0..20).any(|_| {
            std::thread::sleep(Duration::from_millis(250));
            cmd(dir, "en", &["node", "status", "--node", "n/node.json"]).code != 0
        });
        assert!(gone, "the Node.js engine outlived alligator");
    }
}

/// An engine program for `--program`: what it writes before and after its start line goes
/// through, and the start text names it (PLANUNG BA5, BA9).
#[test]
fn run_forwards_the_engine_output() {
    if !node_available() {
        eprintln!("note: node is not on PATH; skipping the engine output");
        return;
    }
    let d = temp_dir("alligator-run-out");
    let dir = d.0.as_path();
    test_node(dir);
    let start = r#"{"peer":"bfake","addresses":["127.0.0.1:1"],"webSockets":[],"local":null,"discovery":[],"methods":2}"#;
    std::fs::write(
        dir.join("engine.mjs"),
        format!(
            "console.log('before');\nconsole.log('{start}');\nconsole.log('after');\nsetTimeout(() => console.log('later'), 200);\n"
        ),
    )
    .unwrap();
    let r = cmd(
        dir,
        "en",
        &[
            "run",
            "n/node.json",
            "--engine",
            "node",
            "--program",
            "engine.mjs",
        ],
    );
    assert_eq!(r.code, 0, "{}", r.err);
    let lines: Vec<&str> = r.out.lines().map(|l| l.trim_end()).collect();
    assert_eq!(
        lines,
        [
            "before",
            "node running: bfake",
            "  listening    127.0.0.1:1",
            "after",
            "later"
        ],
        "{}",
        r.out
    );
    assert!(
        r.err
            .contains("functions and streams from engine.mjs: 2; stop with Ctrl+C"),
        "{}",
        r.err
    );
    // without a start line: its output still shows, then the exit code
    std::fs::write(
        dir.join("silent.mjs"),
        "console.log('only this');\nprocess.exit(3);\n",
    )
    .unwrap();
    let r = cmd(
        dir,
        "en",
        &[
            "run",
            "n/node.json",
            "--engine",
            "node",
            "--program",
            "silent.mjs",
        ],
    );
    assert_eq!((r.code, r.out.trim()), (1, "only this"), "{}", r.err);
    assert_eq!(r.last_err(), "error: node ended with code 3", "{}", r.err);
}

/// `node init` in `<dir>/<name>` with `"load": true`, only 127.0.0.1, no mDNS; a program
/// `<name>.ts` whose `who` answers the name.
fn balance_node(dir: &Path, name: &str) {
    ok(
        dir,
        "en",
        &[
            "node",
            "init",
            "--app-key",
            "test",
            "--profile",
            "classic",
            "--listen",
            "/ip4/127.0.0.1/tcp/0",
            "--dir",
            name,
        ],
    );
    let path = dir.join(name).join("node.json");
    let mut j: J = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    j["mdns"] = J::Bool(false);
    j["load"] = J::Bool(true);
    std::fs::write(&path, serde_json::to_string_pretty(&j).unwrap()).unwrap();
    std::fs::write(
        dir.join(format!("{name}.ts")),
        own_program(&format!(
            "[{{ name: \"who\", id: 8, handler: () => \"{name}\" }}]"
        )),
    )
    .unwrap();
}

#[test]
fn node_call_balance_over_two_nodes() {
    if !node_available() {
        eprintln!("note: node is not on PATH; skipping node call --balance");
        return;
    }
    let d = temp_dir("alligator-balance");
    let dir = d.0.as_path();
    let mut running = Vec::new();
    for name in ["a", "b"] {
        balance_node(dir, name);
        let n = start(
            dir,
            &[
                "run",
                &format!("{name}/node.json"),
                "--engine",
                "node",
                "--program",
                &format!("{name}.ts"),
            ],
        );
        n.started();
        running.push(n);
    }
    let both = ["--node", "a/node.json", "--node", "b/node.json"];
    let out = ok(
        dir,
        "en",
        &[
            &["node", "call", "who", "--balance"][..],
            &both,
            &["--mode", "roundRobin", "--repeat", "4"],
        ]
        .concat(),
    );
    let mut lines: Vec<&str> = out.lines().collect();
    lines.sort();
    assert_eq!(lines, ["\"a\"", "\"a\"", "\"b\"", "\"b\""], "{out}");
    // fixed by key: always the same node
    let keyed = ok(
        dir,
        "en",
        &[
            &["node", "call", "who", "--balance"][..],
            &both,
            &["--mode", "key", "--key", "customer-17", "--repeat", "3"],
        ]
        .concat(),
    );
    let first = keyed.lines().next().unwrap().to_string();
    assert!(keyed.lines().all(|l| l == first), "{keyed}");
    // the ranking: a header and both nodes, with load from node.load.watch
    let cands = ok(
        dir,
        "en",
        &[&["node", "call", "who", "--candidates"][..], &both].concat(),
    );
    let rows: Vec<&str> = cands.lines().collect();
    assert_eq!(rows.len(), 3, "{cands}");
    assert!(
        rows[0]
            .split_whitespace()
            .take(3)
            .eq(["peer", "tier", "cost"]),
        "{cands}"
    );
    assert!(
        rows[1..].iter().all(|r| r
            .split_whitespace()
            .nth(4)
            .is_some_and(|o| o.ends_with("/64"))),
        "{cands}"
    );
    // errors of the options
    let bad = cmd(
        dir,
        "en",
        &[
            &["node", "call", "who", "--balance", "--mode", "fast"][..],
            &both,
        ]
        .concat(),
    );
    assert_eq!(bad.code, 1);
    assert_eq!(
        bad.last_err(),
        "error: --mode must be cost, roundRobin or key",
        "{}",
        bad.err
    );
    // b stopped: reported and left out, a answers
    drop(running.pop());
    let rest = cmd(
        dir,
        "en",
        &[&["node", "call", "who", "--balance"][..], &both].concat(),
    );
    assert_eq!(rest.code, 0, "{}", rest.err);
    assert_eq!(rest.out.trim(), "\"a\"");
    assert!(
        rest.err.contains("b/node.json: not reachable, left out"),
        "{}",
        rest.err
    );
}

/// A value of `node status` for the node `<dir>/<name>`.
fn status_of(dir: &Path, name: &str, key: &str) -> String {
    let s = ok(
        dir,
        "en",
        &["node", "status", "--node", &format!("{name}/node.json")],
    );
    s.lines()
        .find_map(|l| {
            let (k, v) = l.split_once("  ")?;
            (k.trim() == key).then(|| v.trim().to_string())
        })
        .unwrap_or_else(|| panic!("no {key} in status:\n{s}"))
}

#[test]
fn node_call_balance_with_groups() {
    if !node_available() {
        eprintln!("note: node is not on PATH; skipping node call --balance --group");
        return;
    }
    let d = temp_dir("alligator-zones");
    let dir = d.0.as_path();
    let root_id = ok(dir, "en", &["root", "init", "--classic"]);
    let mut running = Vec::new();
    for (name, zone) in [("ch", "zone:ch"), ("us", "zone:us")] {
        balance_node(dir, name);
        let path = dir.join(name).join("node.json");
        let mut j: J = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        j["roots"] = J::Array(vec![J::String(root_id.clone())]);
        std::fs::write(&path, serde_json::to_string_pretty(&j).unwrap()).unwrap();
        let n = start(
            dir,
            &[
                "run",
                &format!("{name}/node.json"),
                "--engine",
                "node",
                "--program",
                &format!("{name}.ts"),
            ],
        );
        n.started();
        running.push(n);
        // the root confirms the zone with a token for the node, put into its held/
        let peer = status_of(dir, name, "peer-id");
        let tok = format!("{name}.tok");
        ok(
            dir,
            "en",
            &["token", "issue", &peer, "--group", zone, "--out", &tok],
        );
        ok(
            dir,
            "en",
            &[
                "node",
                "tokens",
                "put",
                &tok,
                "--node",
                &format!("{name}/node.json"),
            ],
        );
        assert_eq!(status_of(dir, name, "groups"), format!("[\"{zone}\"]"));
    }
    let both = ["--node", "ch/node.json", "--node", "us/node.json"];
    // the roots of the --node files check the groups: only ch
    let out = ok(
        dir,
        "en",
        &[
            &["node", "call", "who", "--balance"][..],
            &both,
            &["--group", "zone:ch,zone:li", "--repeat", "4"],
        ]
        .concat(),
    );
    assert_eq!(out.lines().collect::<Vec<_>>(), ["\"ch\""; 4], "{out}");
    let cands = ok(
        dir,
        "en",
        &[
            &["node", "call", "who", "--candidates"][..],
            &both,
            &["--group", "zone:ch"],
        ]
        .concat(),
    );
    let rows: Vec<&str> = cands.lines().collect();
    assert_eq!(rows.len(), 3, "{cands}");
    assert!(rows[0].ends_with("  groups"), "{cands}");
    assert!(rows[1].ends_with("  zone:ch"), "{cands}");
    assert!(rows[2].ends_with("  –  groups"), "{cands}");
    // nobody proves both groups: 503 names them
    let none = cmd(
        dir,
        "en",
        &[
            &["node", "call", "who", "--balance"][..],
            &both,
            &["--group", "zone:ch", "--group", "zone:us"],
        ]
        .concat(),
    );
    assert_eq!(none.code, 1);
    assert!(
        none.err.contains("proves the groups zone:ch and zone:us"),
        "{}",
        none.err
    );
    assert!(
        !none.err.contains("not reachable"),
        "the reason only: {}",
        none.err
    );
    // a root that confirms nothing: --trust-groups-from with another root
    let other = ok(
        dir,
        "en",
        &["root", "init", "--classic", "--file", "other.root"],
    );
    let narrowed = cmd(
        dir,
        "en",
        &[
            &["node", "call", "who", "--balance"][..],
            &both,
            &["--group", "zone:ch", "--trust-groups-from", "other.root.id"],
        ]
        .concat(),
    );
    assert_eq!(narrowed.code, 1, "{}", narrowed.out);
    // two roots, no trustGroupsFrom: a hint naming them
    let many = cmd(
        dir,
        "en",
        &[
            &["node", "call", "who", "--candidates"][..],
            &both,
            &["--root", "other.root.id"],
        ]
        .concat(),
    );
    assert_eq!(many.code, 0, "{}", many.err);
    assert!(
        many.err.contains("groups are accepted from several roots") && many.err.contains(&other),
        "{}",
        many.err
    );
    // a node file without roots: groups cannot be checked, a hint
    let bare = dir.join("ch").join("bare.json");
    let mut j: J =
        serde_json::from_str(&std::fs::read_to_string(dir.join("ch").join("node.json")).unwrap())
            .unwrap();
    j["roots"] = J::Array(vec![]);
    std::fs::write(&bare, serde_json::to_string_pretty(&j).unwrap()).unwrap();
    let blind = cmd(
        dir,
        "en",
        &[
            "node",
            "call",
            "who",
            "--balance",
            "--node",
            "ch/bare.json",
            "--group",
            "zone:ch",
        ],
    );
    assert_eq!(blind.code, 1);
    assert!(
        blind
            .err
            .contains("groups cannot be checked: no root (--root)"),
        "{}",
        blind.err
    );
    // ... unless --root names it
    let with_root = ok(
        dir,
        "en",
        &[
            "node",
            "call",
            "who",
            "--balance",
            "--node",
            "ch/bare.json",
            "--group",
            "zone:ch",
            "--root",
            "root.root.id",
        ],
    );
    assert_eq!(with_root, "\"ch\"");
    // node check: trustGroupsFrom with a root outside roots, several roots without it
    j["roots"] = J::Array(vec![J::String(root_id.clone())]);
    j["trustGroupsFrom"] = J::Array(vec![J::String(other.clone())]);
    std::fs::write(&bare, serde_json::to_string_pretty(&j).unwrap()).unwrap();
    let check = cmd(dir, "en", &["node", "check", "ch/bare.json"]);
    assert_eq!(check.code, 0, "{}", check.err);
    assert!(
        check.err.contains("trustGroupsFrom names") && check.err.contains(&other),
        "{}",
        check.err
    );
    j["roots"] = J::Array(vec![J::String(root_id.clone()), J::String(other.clone())]);
    j["trustGroupsFrom"] = J::Null;
    std::fs::write(&bare, serde_json::to_string_pretty(&j).unwrap()).unwrap();
    let check = cmd(dir, "en", &["node", "check", "ch/bare.json"]);
    assert!(
        check
            .err
            .contains("2 roots without scope and no trustGroupsFrom"),
        "{}",
        check.err
    );
    // a root with a scope does not count for the hint; prefix "" gives a warning (PLANUNG BR3, BR9)
    j["roots"] = serde_json::json!([root_id, {"id": other, "scope": {"prefixes": [""], "groups": ["zone:ch"]}}]);
    std::fs::write(&bare, serde_json::to_string_pretty(&j).unwrap()).unwrap();
    let check = cmd(dir, "en", &["node", "check", "ch/bare.json"]);
    assert_eq!(check.code, 0, "{}", check.err);
    assert!(!check.err.contains("without scope"), "{}", check.err);
    assert!(
        check.err.contains("contains the prefix \"\""),
        "{}",
        check.err
    );
    // node roots (PLANUNG BR11): add with a scope, change it, show it
    let ch = ["--node", "ch/node.json"];
    ok(
        dir,
        "en",
        &[
            &["node", "roots", "add", &other, "--group", "zone:ch"][..],
            &ch,
        ]
        .concat(),
    );
    let ls = ok(dir, "en", &[&["node", "roots", "ls"][..], &ch].concat());
    assert!(
        ls.lines().any(|l| l == root_id)
            && ls
                .lines()
                .any(|l| l == format!("{other}  prefixes=- groups=zone:ch")),
        "{ls}"
    );
    ok(
        dir,
        "en",
        &[
            &["node", "roots", "scope", &other, "--prefix", "compute."][..],
            &["--max-days", "7"],
            &ch,
        ]
        .concat(),
    );
    let ls = ok(dir, "en", &[&["node", "roots", "ls"][..], &ch].concat());
    assert!(
        ls.lines()
            .any(|l| l == format!("{other}  prefixes=compute. groups=- max-days=7")),
        "{ls}"
    );
    ok(
        dir,
        "en",
        &[&["node", "roots", "scope", &other, "--all"][..], &ch].concat(),
    );
    let ls = ok(dir, "en", &[&["node", "roots", "ls"][..], &ch].concat());
    assert!(ls.lines().any(|l| l == other), "{ls}");
    // the days alone would be a scope that allows nothing
    for more in [
        &[][..],
        &["--max-days", "7"],
        &["--group", "a", "--max-days", "x"],
    ] {
        let usage = cmd(
            dir,
            "en",
            &[&["node", "roots", "scope", &other][..], more, &ch].concat(),
        );
        assert_eq!(usage.code, 1, "{}", usage.err);
        assert!(usage.err.contains("[--max-days n]"), "{}", usage.err);
    }
    drop(running);
}

/// Like `cmd`, with `input` on standard input.
fn cmd_stdin(cwd: &Path, args: &[&str], input: &str) -> Out {
    use std::io::Write;
    let mut c = command(cwd, "en", PASS, args);
    c.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = c.spawn().expect("start alligator");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    let o = child.wait_with_output().unwrap();
    Out {
        code: o.status.code().unwrap_or(-1),
        out: String::from_utf8_lossy(&o.stdout).replace("\r\n", "\n"),
        err: String::from_utf8_lossy(&o.stderr).replace("\r\n", "\n"),
    }
}

/// All kinds: a source of numbers and one of bytes, a sink that adds up, a duplex in capitals,
/// a notify that writes a file next to the program.
fn stream_program(name: &str) -> String {
    let methods = format!(
        r#"[
	{{ name: "count", id: 8, kind: 2, stream: async (c, _in, out) => {{ for (let i = 1; i <= Number(c.args[0]); i++) await out(i); return null; }} }},
	{{ name: "blob", id: 9, kind: 2, stream: async (c, _in, out) => {{ for (let i = 0; i < Number(c.args[0]); i += 1000) await out(new Uint8Array(Math.min(1000, Number(c.args[0]) - i)).fill(7)); return null; }} }},
	{{ name: "sum", id: 10, kind: 1, stream: async (c, input) => {{ let n = 0; for await (const x of input) n += typeof x === "number" ? x : x.length; return n; }} }},
	{{ name: "upper", id: 11, kind: 3, stream: async (c, input, out) => {{ let n = 0; for await (const x of input) {{ await out(String(x).toUpperCase() + "-{name}"); n++; }} return n; }} }},
	{{ name: "total", id: 13, kind: 1, describe: {{ desc: "adds up", replacedBy: "sum" }}, stream: async () => 0 }},
	{{ name: "note", id: 12, kind: 4, describe: {{ delivery: "fast" }}, handler: (c) => {{ appendFileSync(new URL("notes-{name}.txt", import.meta.url), String(c.args[0]) + "\n"); return null; }} }},
]"#
    );
    format!(
        "import {{ appendFileSync }} from \"node:fs\";\n{}",
        own_program(&methods)
    )
}

#[test]
fn node_call_streams_direct_and_distributed() {
    if !node_available() {
        eprintln!("note: node is not on PATH; skipping streams in node call");
        return;
    }
    let d = temp_dir("alligator-streams");
    let dir = d.0.as_path();
    let mut running = Vec::new();
    for name in ["a", "b"] {
        balance_node(dir, name);
        std::fs::write(dir.join(format!("{name}.ts")), stream_program(name)).unwrap();
        let n = start(
            dir,
            &[
                "run",
                &format!("{name}/node.json"),
                "--engine",
                "node",
                "--program",
                &format!("{name}.ts"),
            ],
        );
        n.started();
        running.push(n);
    }
    let a = ["--node", "a/node.json"];
    let list = ok(dir, "en", &[&["node", "methods", "--own"][..], &a].concat());
    assert!(list.contains("count  source\n"), "{list}");
    assert!(list.contains("note   notify fast\n"), "{list}");
    let old = "total  sink         [old, now sum] adds up";
    assert!(list.lines().any(|l| l == old), "{list}");
    // source: items as lines, a null result is not shown
    assert_eq!(
        ok(
            dir,
            "en",
            &[&["node", "call", "count", "3"][..], &a].concat()
        ),
        "1\n2\n3"
    );
    // source of bytes into a file
    let r = cmd(
        dir,
        "en",
        &[
            &["node", "call", "blob", "2500", "--out", "blob.bin"][..],
            &a,
        ]
        .concat(),
    );
    assert_eq!(r.code, 0, "{}", r.err);
    assert_eq!(
        std::fs::read(dir.join("blob.bin")).unwrap(),
        vec![7u8; 2500]
    );
    assert!(
        r.err.contains("2500 bytes written to blob.bin"),
        "{}",
        r.err
    );
    // sink from standard input (one item per line) and from a file in pieces
    let r = cmd_stdin(
        dir,
        &[&["node", "call", "sum"][..], &a].concat(),
        "1\n2\r\n\n3\n",
    );
    assert_eq!((r.code, r.out.trim()), (0, "6"), "{}", r.err);
    std::fs::write(dir.join("in.bin"), vec![1u8; 70_000]).unwrap();
    assert_eq!(
        ok(
            dir,
            "en",
            &[&["node", "call", "sum", "--in", "in.bin"][..], &a].concat()
        ),
        "70000"
    );
    // duplex: answers while sending, then the result
    let r = cmd_stdin(
        dir,
        &[&["node", "call", "upper"][..], &a].concat(),
        "x\ny\n",
    );
    assert_eq!(
        (r.code, r.out.as_str()),
        (0, "\"X-a\"\n\"Y-a\"\n2\n"),
        "{}",
        r.err
    );
    // notify: nothing on the output, the node got it
    assert_eq!(
        ok(
            dir,
            "en",
            &[&["node", "call", "note", "hello"][..], &a].concat()
        ),
        ""
    );
    let notes = dir.join("notes-a.txt");
    let until = std::time::Instant::now() + Duration::from_secs(10);
    while !std::fs::read_to_string(&notes).is_ok_and(|t| t == "hello\n") {
        assert!(std::time::Instant::now() < until, "notify did not arrive");
        std::thread::sleep(Duration::from_millis(50));
    }
    // options that do not fit the kind
    let bad = cmd(
        dir,
        "en",
        &[&["node", "call", "count", "1", "--in", "in.bin"][..], &a].concat(),
    );
    assert_eq!(
        bad.last_err(),
        "error: --in is only for sink and duplex (input stream)",
        "{}",
        bad.err
    );
    let bad = cmd(
        dir,
        "en",
        &[
            &["node", "call", "sum", "--in", "in.bin", "--out", "x.bin"][..],
            &a,
        ]
        .concat(),
    );
    assert_eq!(
        bad.last_err(),
        "error: --out is only for source and duplex in node call (output stream)",
        "{}",
        bad.err
    );
    let bad = cmd(
        dir,
        "en",
        &[&["node", "call", "count", "2", "--out", "x.bin"][..], &a].concat(),
    );
    assert_eq!(bad.code, 1);
    assert!(
        bad.err.contains("an item is not a bytes value"),
        "{}",
        bad.err
    );
    let bad = cmd(
        dir,
        "en",
        &[&["node", "call", "sum", "--in", "missing.bin"][..], &a].concat(),
    );
    assert_eq!(bad.code, 1);
    assert!(bad.err.contains("missing.bin: "), "{}", bad.err);
    // distributed over both nodes
    let both = [
        "--balance",
        "--node",
        "a/node.json",
        "--node",
        "b/node.json",
    ];
    assert_eq!(
        ok(
            dir,
            "en",
            &[&["node", "call", "count", "2"][..], &both].concat()
        ),
        "1\n2"
    );
    let r = cmd_stdin(
        dir,
        &[&["node", "call", "sum"][..], &both].concat(),
        "4\n5\n",
    );
    assert_eq!((r.code, r.out.trim()), (0, "9"), "{}", r.err);
    assert_eq!(
        ok(
            dir,
            "en",
            &[&["node", "call", "sum", "--in", "in.bin"][..], &both].concat()
        ),
        "70000"
    );
    let r = cmd_stdin(
        dir,
        &[
            &["node", "call", "upper", "--mode", "roundRobin"][..],
            &both,
        ]
        .concat(),
        "q\n",
    );
    assert_eq!(r.code, 0, "{}", r.err);
    assert!(
        r.out == "\"Q-a\"\n1\n" || r.out == "\"Q-b\"\n1\n",
        "{}",
        r.out
    );
    assert_eq!(
        ok(
            dir,
            "en",
            &[&["node", "call", "note", "hi"][..], &both].concat()
        ),
        ""
    );
    let bad = cmd(
        dir,
        "en",
        &[&["node", "call", "count", "1", "--repeat", "2"][..], &both].concat(),
    );
    assert_eq!(
        bad.last_err(),
        "error: --repeat is only for calls, not for streams and notify",
        "{}",
        bad.err
    );
}

#[test]
fn run_go_engine() {
    let exe = if cfg!(windows) {
        "alligator-node.exe"
    } else {
        "alligator-node"
    };
    let program = repo_dir().join("go").join("bin").join(exe);
    if !program.is_file() {
        eprintln!(
            "note: {} is missing; skipping the Go engine",
            program.display()
        );
        return;
    }
    let d = temp_dir("alligator-run-go");
    let dir = d.0.as_path();
    test_node(dir);
    let node = start(
        dir,
        &[
            "run",
            "n/node.json",
            "--engine",
            "go",
            "--program",
            program.to_str().unwrap(),
        ],
    );
    let peer = node.started();
    assert_eq!(status_value(dir, "profile"), "classic");
    assert_eq!(status_value(dir, "peer-id"), peer);
    drop(node);
}

#[test]
fn run_rejects_wrong_engine_options() {
    let d = temp_dir("alligator-run-args");
    let dir = d.0.as_path();
    test_node(dir);
    let r = cmd(dir, "en", &["run", "n/node.json", "--no-such", "x.ts"]);
    assert_eq!(
        (r.code, r.last_err()),
        (1, "error: unknown option --no-such (list with --help)")
    );
    let r = cmd(dir, "en", &["run", "n/node.json", "--", "x"]);
    assert!(
        r.code == 1
            && r.last_err()
                .contains("arguments after -- only go to a program"),
        "{}",
        r.err
    );
    let r = cmd(dir, "de", &["run", "n/node.json", "--engine", "foo"]);
    assert_eq!(
        (r.code, r.last_err()),
        (1, "Fehler: unbekannte Engine foo (rust, node oder go)")
    );
    let r = cmd(dir, "en", &["run", "n/node.json", "--program", "x"]);
    assert_eq!(r.code, 1);
    assert!(
        r.last_err().starts_with("error: --program only works"),
        "{}",
        r.err
    );
}

#[test]
fn ui_command_names_the_missing_app() {
    let d = temp_dir("alligator-is-cli");
    let dir = d.0.as_path();
    let r = cmd(dir, "de", &["ui", "--program", "missing.exe"]);
    assert_eq!(r.code, 1);
    assert!(
        r.err.contains("Die Oberfläche") && r.err.contains("missing.exe"),
        "{}",
        r.err
    );
    let r = cmd(dir, "en", &["ui", "--program", "missing.exe"]);
    assert_eq!(r.code, 1);
    assert!(
        r.err.contains("The app") && r.err.contains("missing.exe"),
        "{}",
        r.err
    );
    assert!(ok(dir, "en", &["--help"]).contains("ui [--program file]"));
    assert!(ok(dir, "de", &["ui", "--help"]).contains("ui [--program datei]"));
}

// ---------------------------------------------------------------- alligator release

#[test]
fn release_sign_show_trust() {
    for profile in ["pq", "classic"] {
        let d = temp_dir("alligator-release");
        let dir = d.0.as_path();
        ok(dir, "en", &["root", "init", &format!("--{profile}")]);
        std::fs::write(
            dir.join("Alligator_0.2.0_x64-setup.exe"),
            b"installer bytes",
        )
        .unwrap();
        let r = cmd(dir, "en", &["release", "trust"]);
        assert_eq!(r.code, 0, "{}", r.err);
        let trust: J =
            serde_json::from_str(&std::fs::read_to_string(dir.join("update-trust.json")).unwrap())
                .unwrap();
        assert_eq!(trust["rootPqKey"].is_string(), profile == "pq", "{trust}");

        let r = cmd(
            dir,
            "en",
            &[
                "release",
                "sign",
                "--version",
                "0.2.0",
                "--installer",
                "windows-x86_64=Alligator_0.2.0_x64-setup.exe",
                "--base-url",
                "http://127.0.0.1:8080/dl/",
                "--notes",
                "Fixes",
            ],
        );
        assert_eq!(r.code, 0, "{}", r.err);
        assert!(
            r.err.contains("update 0.2.0 signed (1 installers"),
            "{}",
            r.err
        );
        let shown = ok(
            dir,
            "en",
            &[
                "release",
                "show",
                "update.cbor",
                "--trust",
                "update-trust.json",
            ],
        );
        assert!(shown.contains("version  0.2.0"), "{shown}");
        assert!(shown.contains("notes    Fixes"), "{shown}");
        assert!(
            shown.contains("windows-x86_64  15 bytes  sha256 "),
            "{shown}"
        );
        assert!(
            shown.contains("http://127.0.0.1:8080/dl/Alligator_0.2.0_x64-setup.exe"),
            "{shown}"
        );

        // another root does not accept it, a changed byte neither
        let other = temp_dir("alligator-release-other");
        let other_id = ok(other.0.as_path(), "en", &["root", "init", "--classic"]);
        let wrong = cmd(
            dir,
            "en",
            &["release", "show", "update.cbor", "--root", &other_id],
        );
        assert_eq!(wrong.code, 1);
        assert!(wrong.err.contains("not a valid update"), "{}", wrong.err);
        let mut b = std::fs::read(dir.join("update.cbor")).unwrap();
        let n = b.len();
        b[n - 3] ^= 1;
        std::fs::write(dir.join("bad.cbor"), b).unwrap();
        let bad = cmd(
            dir,
            "en",
            &[
                "release",
                "show",
                "bad.cbor",
                "--trust",
                "update-trust.json",
            ],
        );
        assert_eq!(bad.code, 1, "{}", bad.out);

        let r = cmd(
            dir,
            "en",
            &["release", "sign", "--version", "1.2", "--installer", "x"],
        );
        assert!(r.err.contains("MAJOR.MINOR.PATCH"), "{}", r.err);
    }
}

// ---------------------------------------------------------------- invitations (4c.7)

const REFUSED: &str = "error: invitation refused: the code is wrong, expired, already used, or the redemption was declined; only the inviting node's audit log names the reason";

/// `node init` in `<dir>/<name>` for invitations: only 127.0.0.1, no mDNS; `invite` with
/// the groups chat and ops if `confirm` is given. A free port goes into `announce` too: an
/// invitation carries the addresses of the own record, and that takes from `listen` only
/// public ones (SPEC 2, 11.4).
fn invite_node(dir: &Path, name: &str, profile: &str, app_key: &str, confirm: Option<bool>) {
    ok(
        dir,
        "en",
        &[
            "node",
            "init",
            "--app-key",
            app_key,
            "--profile",
            profile,
            "--listen",
            "/ip4/127.0.0.1/tcp/0",
            "--dir",
            name,
        ],
    );
    let path = dir.join(name).join("node.json");
    let mut j: J = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    j["mdns"] = J::Bool(false);
    let addr = format!("/ip4/127.0.0.1/tcp/{}", free_port());
    j["listen"] = serde_json::json!([addr]);
    j["announce"] = serde_json::json!([addr]);
    if let Some(c) = confirm {
        j["invite"] = serde_json::json!({"groups": ["chat", "ops"], "confirm": c});
    }
    std::fs::write(&path, serde_json::to_string_pretty(&j).unwrap()).unwrap();
}

/// Peer ID of a node folder from its seed.
fn node_peer(node_dir: &Path, profile: Profile) -> String {
    let s = std::fs::read_to_string(node_dir.join("node.seed")).unwrap();
    let seed: [u8; 32] = alligator_hex(s.trim()).try_into().unwrap();
    peer_id_text(&create_identity(&seed, profile).unwrap().peer_id)
}

/// `invite create …`: the text (the link follows it) and the ID.
fn create_invite(dir: &Path, args: &[&str]) -> (String, String) {
    let r = cmd(dir, "en", &[&["invite", "create"][..], args].concat());
    assert_eq!(r.code, 0, "{}", r.err);
    let mut lines = r.out.lines();
    let text = lines.next().unwrap().to_string();
    assert_eq!(lines.next().unwrap(), format!("alligator://invite/{text}"));
    let id = line_value(&r.err, "invitation ").split(',').next().unwrap();
    (text, id.to_string())
}

/// A line `key   value` of the output of accepting.
fn accepted(out: &str, key: &str) -> String {
    out.lines()
        .find_map(|l| l.strip_prefix(key).map(|v| v.trim().to_string()))
        .unwrap_or_else(|| panic!("no {key} in:\n{out}"))
}

fn held_files(node_dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(node_dir.join("held"))
        .map(|r| {
            r.filter_map(|e| e.ok()?.file_name().into_string().ok())
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

/// Accepting says why the relay in the invitation did not connect (SPEC 12.3): with a stopped
/// node the command dials itself, with a running one the node does.
#[test]
fn invite_accept_names_the_reason_of_the_relay() {
    let d = temp_dir("alligator-invite-relay");
    let dir = d.0.as_path();
    invite_node(dir, "a", "classic", "test", Some(false));
    for name in ["r", "b", "c"] {
        invite_node(dir, name, "classic", "test", None);
    }
    let path = dir.join("r/node.json");
    let mut j: J = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    j["relay"] = serde_json::json!({"serve": true, "guests": true});
    std::fs::write(&path, j.to_string()).unwrap();
    let a = start(dir, &["run", "a/node.json"]);
    a.started();
    let r = start(dir, &["run", "r/node.json"]);
    let (relay, port) = r.started_at();
    let b = start(dir, &["run", "b/node.json"]);
    b.started();

    // an invitation of A that names only the relay, where A is not registered
    let (text, _) = create_invite(dir, &["--group", "chat", "--node", "a/node.json"]);
    let mut inv = parse_invite(&text).unwrap();
    let addr = format!("/ip4/127.0.0.1/tcp/{port}/alg-relay/{relay}");
    inv.addrs = vec![parse_multiaddr(&addr).unwrap()];
    let text = invite_text(&inv).unwrap();
    for args in [&["c/node.json"][..], &["--node", "b/node.json"]] {
        let r = cmd(
            dir,
            "en",
            &[&["invite", "accept", &text][..], args].concat(),
        );
        assert_eq!(r.code, 1, "{}", r.err);
        assert!(
            r.last_err()
                .starts_with("error: the inviting node is not registered at its relay right now"),
            "{args:?}: {}",
            r.err
        );
    }
}

/// The address of the relay is in every invitation of the profile pq, also beside an app key as long
/// as `alligator` makes them, for an own device too, and nothing warns (PLANUNG RF19).
#[test]
fn invite_create_has_the_relay_beside_the_app_key() {
    let d = temp_dir("alligator-invite-relay");
    let dir = d.0.as_path();
    const KEY: &str = "abcdefghijklmabcdefghijklm";
    invite_node(dir, "a", "pq", KEY, Some(false));
    invite_node(dir, "r", "pq", KEY, None);
    let root = ok(dir, "en", &["root", "init", "--pq", "--file", "net.root"]);
    let edit = |name: &str, key: &str, v: J| {
        let path = dir.join(name).join("node.json");
        let mut j: J = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        j[key] = v;
        std::fs::write(&path, j.to_string()).unwrap();
    };
    for name in ["a", "r"] {
        edit(name, "roots", serde_json::json!([root]));
    }
    edit("r", "relay", serde_json::json!({"serve": true}));
    let r = start(dir, &["run", "r/node.json"]);
    let (relay, port) = r.started_at();
    let addr = format!("/ip4/127.0.0.1/tcp/{port}/alg-relay/{relay}");
    edit("a", "relay", serde_json::json!({"use": [addr]}));
    let a_peer = node_peer(&dir.join("a"), Profile::Pq);
    let issue = ["token", "issue", &a_peer, "--prefix", "node.relay."];
    let file = ["--file", "net.root", "--out", "relay.token"];
    ok(dir, "en", &[&issue[..], &file[..]].concat());
    let a = start(dir, &["run", "a/node.json"]);
    a.started();
    let at_a = ["--node", "a/node.json"];
    ok(
        dir,
        "en",
        &[&["node", "tokens", "put", "relay.token"][..], &at_a].concat(),
    );
    drop(a);
    let a = start(dir, &["run", "a/node.json"]);
    a.started();
    let reserved = || ok(dir, "en", &[&["node", "status"][..], &at_a].concat());
    let until = std::time::Instant::now() + Duration::from_secs(30);
    while !reserved().contains("\"reserved\":true") {
        assert!(std::time::Instant::now() < until, "{}", reserved());
        std::thread::sleep(Duration::from_millis(200));
    }

    let relays_in = |out: &str| {
        let addrs = parse_invite(out.lines().next().unwrap()).unwrap().addrs;
        let texts = addrs.iter().map(|a| multiaddr_text(a).unwrap());
        texts.filter(|a| a.contains("/alg-relay/")).count()
    };
    let create = |lang: &str, option: &[&str]| {
        let args = ["invite", "create", "--group", "chat"];
        let r = cmd(dir, lang, &[&args[..], option, &at_a].concat());
        assert_eq!(r.code, 0, "{}", r.err);
        assert!(!r.err.contains(KEY) && !r.err.contains("ali1"), "{}", r.err);
        r
    };
    let r = create("en", &[]);
    assert_eq!(relays_in(&r.out), 1);
    assert!(!r.err.contains("warning"), "{}", r.err);
    // how to pass it on, with a further sentence for an own device
    assert!(r.err.contains("Pass it on as a QR code"), "{}", r.err);
    assert!(!r.err.contains("a device of your own"), "{}", r.err);
    let r = create("en", &["--net"]);
    assert_eq!(relays_in(&r.out), 1);
    assert!(!r.err.contains("warning"), "{}", r.err);
    // the QR code of the longer invitation can be drawn as well
    let r = create("en", &["--device", "--qr"]);
    assert_eq!(relays_in(&r.out), 1);
    assert!(r.out.lines().next().unwrap().len() > 300, "{}", r.err);
    assert!(r.err.contains("a device of your own"), "{}", r.err);
    assert!(!r.err.contains("warning"), "{}", r.err);
}

/// A public address with a long DNS name does not fit, the short one from `listen` does: the command
/// says that the other device cannot get through from outside (PLANUNG RF20).
#[test]
fn invite_create_warns_when_only_local_addresses_fit() {
    let d = temp_dir("alligator-invite-local");
    let dir = d.0.as_path();
    const KEY: &str = "alligator-test";
    invite_node(dir, "a", "pq", KEY, Some(false));
    let path = dir.join("a").join("node.json");
    let long = ["a", "b", "c"].map(|x| x.repeat(60)).join(".");
    let create = |lang: &str, host: &str| {
        let mut j: J = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        j["announce"] = serde_json::json!([format!("/dns/{host}/tcp/4001")]);
        std::fs::write(&path, j.to_string()).unwrap();
        let a = start(dir, &["run", "a/node.json"]);
        a.started();
        let args = ["invite", "create", "--group", "chat", "--node"];
        let r = cmd(dir, lang, &[&args[..], &["a/node.json"]].concat());
        assert_eq!(r.code, 0, "{}", r.err);
        assert!(!r.err.contains(KEY) && !r.err.contains("ali1"), "{}", r.err);
        let addrs = parse_invite(r.out.lines().next().unwrap()).unwrap().addrs;
        let hosts = addrs.iter().map(|a| multiaddr_text(a).unwrap());
        let hosts: Vec<String> = hosts
            .map(|a| a.split('/').nth(2).unwrap().to_string())
            .collect();
        (hosts, r)
    };
    let (hosts, r) = create("en", &format!("{long}.example.org"));
    assert_eq!(hosts, ["127.0.0.1"]);
    assert!(
        r.last_err()
            .starts_with("warning: The public address of this node does not fit")
            && r.last_err().contains("from outside")
            && r.last_err()
                .contains("a shorter name or the public IP address"),
        "{}",
        r.err
    );
    let (_, r) = create("de", &format!("{long}.example.org"));
    assert!(
        r.last_err()
            .starts_with("Warnung: Die öffentliche Adresse dieses Knotens"),
        "{}",
        r.err
    );
    // a short name fits; a name of the local network is no public address
    let (hosts, r) = create("en", "node.example.org");
    assert_eq!(hosts, ["node.example.org", "127.0.0.1"]);
    assert!(!r.err.contains("warning"), "{}", r.err);
    let (hosts, r) = create("en", &format!("{long}.local"));
    assert_eq!(hosts, ["127.0.0.1"]);
    assert!(!r.err.contains("warning"), "{}", r.err);
}

#[test]
fn invite_create_qr_accept_running_and_stopped_revoke_errors() {
    let d = temp_dir("alligator-invite");
    let dir = d.0.as_path();
    invite_node(dir, "a", "classic", "test", Some(false));
    invite_node(dir, "b", "classic", "test", Some(false));
    invite_node(dir, "c", "classic", "test", None);
    invite_node(dir, "e", "classic", "other", None);
    invite_node(dir, "f", "pq", "test", None);
    invite_node(dir, "g", "classic", "test", None);
    let a = start(dir, &["run", "a/node.json"]);
    let a_peer = a.started();
    let b = start(dir, &["run", "b/node.json"]);
    let b_peer = b.started();
    let c_peer = node_peer(&dir.join("c"), Profile::Classic);
    let a_node = ["--node", "a/node.json"];

    // create: text, link and the QR code in the terminal
    let r = cmd(
        dir,
        "en",
        &[
            "invite",
            "create",
            "a/node.json",
            "--group",
            "chat",
            "--uses",
            "2",
            "--expires",
            "1h",
            "--label",
            "Anna",
            "--qr",
        ],
    );
    assert_eq!(r.code, 0, "{}", r.err);
    let out: Vec<&str> = r.out.lines().collect();
    let text = out[0].to_string();
    assert!(text.starts_with("ali1") && text.len() <= 300, "{text}");
    assert_eq!(out[1], format!("alligator://invite/{text}"));
    let inv = parse_invite(&text).unwrap();
    assert_eq!(peer_id_text(&inv.peer_id), a_peer);
    assert_eq!((inv.flags, inv.net.as_deref()), (0, None));
    assert!(!inv.addrs.is_empty(), "an address of A");
    assert_between(
        inv.expires as i64,
        now_s() + 3590,
        now_s() + 3600,
        "expires",
    );
    let id = line_value(&r.err, "invitation ").split(',').next().unwrap();
    let id = id.to_string();
    assert_eq!(id, invite_id(&inv.code));
    assert!(r.err.contains("the code is only in this text"), "{}", r.err);
    let qr = line_value(&r.err, "QR code: version ");
    let version: usize = qr.split(' ').next().unwrap().parse().unwrap();
    assert!(version <= 10, "{qr}");
    let width = 17 + 4 * version + 8;
    assert_eq!(out.len() - 2, width.div_ceil(2), "{}", r.out);
    assert!(
        out[2..]
            .iter()
            .all(|l| l.chars().count() == width && l.chars().all(|c| " █▀▄".contains(c))),
        "{}",
        r.out
    );

    // ls and root
    let ls = ok(dir, "en", &[&["invite", "ls"][..], &a_node].concat());
    assert!(
        ls.starts_with(&format!("{id}  groups=chat left=2 until=")),
        "{ls}"
    );
    assert!(
        ls.ends_with("valid=90d flags=- anywhere=no label=Anna"),
        "{ls}"
    );
    let root = ok(dir, "en", &[&["invite", "root"][..], &a_node].concat());
    let root_id = root.strip_prefix("root-id     ").unwrap().to_string();
    assert!(parse_root_id_text(&root_id).is_some(), "{root}");

    // accept through the running node B, as a link
    let from = now_s();
    let link = format!("alligator://invite/{text}");
    let r = cmd(
        dir,
        "en",
        &["invite", "accept", &link, "--node", "b/node.json"],
    );
    assert_eq!(r.code, 0, "{}", r.err);
    assert!(r.err.contains("invitation accepted"), "{}", r.err);
    assert_eq!(accepted(&r.out, "from"), a_peer);
    assert_eq!(accepted(&r.out, "groups"), "chat");
    assert_between(
        parse_iso_s(&accepted(&r.out, "expiry")),
        from + 90 * DAY_S - 1,
        now_s() + 90 * DAY_S + 1,
        "token expiry",
    );
    assert!(!r.out.contains("comparison"), "{}", r.out);
    assert!(held_files(&dir.join("b")).contains(&accepted(&r.out, "token-ref")));

    // accept with the stopped node C, from a file: identity from node.json, held/ here
    std::fs::write(dir.join("invite.txt"), format!("{text}\n")).unwrap();
    let r = cmd(
        dir,
        "en",
        &["invite", "accept", "invite.txt", "c/node.json"],
    );
    assert_eq!(r.code, 0, "{}", r.err);
    assert!(
        r.err
            .contains("node not running: accepting the invitation with the identity from"),
        "{}",
        r.err
    );
    assert_eq!(accepted(&r.out, "from"), a_peer);
    assert_eq!(accepted(&r.out, "groups"), "chat");
    let c_ref = accepted(&r.out, "token-ref");
    assert_eq!(
        held_files(&dir.join("c")),
        [
            c_ref.clone(),
            format!("{c_ref}.from"),
            format!("{c_ref}.root")
        ]
    );
    let held_root = std::fs::read_to_string(dir.join("c/held").join(format!("{c_ref}.root")));
    assert_eq!(held_root.unwrap().trim(), root_id);
    let ls = ok(dir, "en", &[&["invite", "ls"][..], &a_node].concat());
    assert!(ls.contains(" left=0 "), "{ls}");
    for p in [&b_peer, &c_peer] {
        assert!(ls.contains(&format!("  redeemed by {p} at ")), "{ls}");
    }

    // used up: a third node is refused, the error names all causes (also in German)
    let r = cmd(dir, "en", &["invite", "accept", &text, "g/node.json"]);
    assert_eq!((r.code, r.last_err()), (1, REFUSED));
    let r = cmd(dir, "de", &["invite", "accept", &text, "g/node.json"]);
    assert!(
        r.last_err().starts_with(
            "Fehler: Einladung abgelehnt: Der Code ist falsch, abgelaufen, schon benutzt oder"
        ),
        "{}",
        r.err
    );

    // revoke the redemption of C, then the rest: the used-up invitation is gone
    let revoke = |extra: &[&str]| {
        cmd(
            dir,
            "en",
            &[&["invite", "revoke", &id][..], extra, &a_node].concat(),
        )
    };
    let r = revoke(&["--peer", &c_peer]);
    let one = format!("invitation {id}: 1 revocation entries, effective at once");
    assert_eq!((r.code, r.last_err()), (0, one.as_str()), "{}", r.err);
    let ls = ok(dir, "en", &[&["invite", "ls"][..], &a_node].concat());
    assert!(!ls.contains(&c_peer) && ls.contains(&b_peer), "{ls}");
    let r = revoke(&["--peer", &c_peer]);
    assert_eq!(
        r.last_err(),
        "error: this peer did not redeem the invitation"
    );
    let r = revoke(&[]);
    assert_eq!((r.code, r.last_err()), (0, one.as_str()), "{}", r.err);
    let r = cmd(dir, "en", &[&["invite", "ls"][..], &a_node].concat());
    assert_eq!((r.out.as_str(), r.last_err()), ("", "0 entries"));

    // close: nobody redeems it any more, whoever has keeps its token
    let two = ["--node", "a/node.json", "--group", "chat", "--uses", "2"];
    let (two, two_id) = create_invite(dir, &two);
    ok(dir, "en", &["invite", "accept", &two, "c/node.json"]);
    let on_two = |what: &str| {
        cmd(
            dir,
            "en",
            &[&["invite", what, &two_id][..], &a_node].concat(),
        )
    };
    let r = on_two("remove");
    assert_eq!(
        r.last_err(),
        "error: invitation already redeemed and tokens still valid: close it with “invite close <id>” or revoke it with “invite revoke <id>”"
    );
    let r = on_two("close");
    let closed =
        format!("invitation {two_id} closed: nobody redeems it any more, its tokens stay valid");
    assert_eq!((r.code, r.last_err()), (0, closed.as_str()));
    let r = cmd(dir, "en", &["invite", "accept", &two, "g/node.json"]);
    assert_eq!((r.code, r.last_err()), (1, REFUSED));
    let ls = ok(dir, "en", &[&["invite", "ls"][..], &a_node].concat());
    assert!(ls.contains(" left=0 ") && ls.contains(&c_peer), "{ls}");
    // other groups for one of them (SPEC 2): seen in the list, and what is taken away is revoked
    let regroup = |peer: &str, groups: &[&str]| {
        let mut args = vec!["invite", "regroup", &two_id, peer];
        groups.iter().for_each(|g| args.extend(["--group", g]));
        args.extend(a_node);
        cmd(dir, "en", &args)
    };
    for (groups, n) in [(&["chat", "ops"][..], 0), (&["ops"], 2)] {
        let r = regroup(&c_peer, groups);
        let names = groups.join(",");
        let done = format!(
            "invitation {two_id}: {c_peer} has the groups {names} now; {n} revocation entries, effective at once"
        );
        assert_eq!((r.code, r.last_err()), (0, done.as_str()), "{}", r.err);
        let ls = ok(dir, "en", &[&["invite", "ls"][..], &a_node].concat());
        assert!(ls.contains(&format!(", own groups {names}")), "{ls}");
    }
    let r = regroup(&b_peer, &["chat"]);
    assert_eq!(
        r.last_err(),
        "error: this peer has no token of this invitation that is still valid (list with “invite ls”)"
    );
    assert_eq!(
        regroup(&c_peer, &["admins"]).code,
        1,
        "not in invite.groups"
    );
    assert!(regroup(&c_peer, &[]).last_err().contains("--group missing"));

    let r = on_two("revoke");
    assert_eq!(r.code, 0, "{}", r.err);
    let r = on_two("close");
    assert_eq!(
        r.last_err(),
        "error: unknown invitation (list with “invite ls”)"
    );

    // remove: an open invitation with net
    let (net, net_id) = create_invite(dir, &["--node", "a/node.json", "--group", "ops", "--net"]);
    assert_eq!(parse_invite(&net).unwrap().net.as_deref(), Some("test"));
    let remove = || {
        cmd(
            dir,
            "en",
            &[&["invite", "remove", &net_id][..], &a_node].concat(),
        )
    };
    let r = remove();
    assert_eq!(
        (r.code, r.last_err()),
        (0, format!("invitation {net_id} deleted").as_str())
    );
    let r = remove();
    assert_eq!(
        r.last_err(),
        "error: unknown invitation (list with “invite ls”)"
    );

    // errors of accepting: other network, other profile, unknown code, unreadable text
    let r = cmd(dir, "en", &["invite", "accept", &net, "e/node.json"]);
    assert_eq!(
        r.last_err(),
        "error: invitation for another network: its appKey is not this node's. If it is the same network and this node has missed a new key, accept it with --follow"
    );
    let r = cmd(dir, "en", &["invite", "accept", &net, "f/node.json"]);
    assert_eq!(
        r.last_err(),
        "error: invitation from profile classic, this node has profile pq: both need the same profile"
    );
    let r = cmd(
        dir,
        "en",
        &["invite", "accept", &net, "--node", "b/node.json"],
    );
    assert_eq!(
        (r.code, r.last_err()),
        (1, REFUSED),
        "deleted: like a wrong code"
    );
    let r = cmd(dir, "en", &["invite", "accept", "ali1abc", "c/node.json"]);
    assert!(
        r.last_err()
            .starts_with("error: not a valid invitation (invalid invite)"),
        "{}",
        r.err
    );
    let r = cmd(dir, "en", &["invite", "accept"]);
    assert!(
        r.last_err().starts_with("error: invitation missing"),
        "{}",
        r.err
    );

    // errors of creating
    let create = |extra: &[&str]| {
        cmd(
            dir,
            "en",
            &[&["invite", "create"][..], &a_node, extra].concat(),
        )
    };
    for (extra, e) in [
        (
            &[][..],
            "error: --group missing: at least one group from the node's invite.groups",
        ),
        (
            &["--group", "nope"][..],
            "error: args[0].groups[0]: group is not in the node's invite.groups",
        ),
        (
            &["--group", "chat", "--expires", "5x"][..],
            "error: cannot read --expires: 5x (e.g. 15m, 24h or 90d)",
        ),
        (
            &["--group", "chat", "--uses", "0"][..],
            "error: --uses must be a number from 1 to 100: 0",
        ),
    ] {
        let r = create(extra);
        assert_eq!((r.code, r.last_err()), (1, e), "{extra:?}");
    }

    // a node without a public address and without announce: the invitation carries the
    // bound listen address (PLANUNG BA8)
    invite_node(dir, "h", "classic", "test", Some(false));
    let h_json = dir.join("h/node.json");
    let mut j: J = serde_json::from_str(&std::fs::read_to_string(&h_json).unwrap()).unwrap();
    j.as_object_mut().unwrap().remove("announce");
    std::fs::write(&h_json, serde_json::to_string_pretty(&j).unwrap()).unwrap();
    let h = start(dir, &["run", "h/node.json"]);
    let (_, h_port) = h.started_at();
    let r = cmd(
        dir,
        "en",
        &["invite", "create", "h/node.json", "--group", "chat"],
    );
    assert_eq!(r.code, 0, "{}", r.err);
    assert!(!r.err.contains("contains no address"), "{}", r.err);
    let addrs = parse_invite(r.out.lines().next().unwrap()).unwrap().addrs;
    let listen = format!("/ip4/127.0.0.1/tcp/{h_port}");
    assert_eq!(
        addrs
            .iter()
            .map(|a| multiaddr_text(a).unwrap())
            .collect::<Vec<_>>(),
        [listen]
    );
    drop(h);

    // only local transport, no TCP: the invitation has no address
    j["listen"] = serde_json::json!([]);
    std::fs::write(&h_json, serde_json::to_string_pretty(&j).unwrap()).unwrap();
    let h = start(dir, &["run", "h/node.json"]);
    assert!(h.line().starts_with("node running: "));
    assert!(h.line().starts_with("  local        "));
    let r = cmd(
        dir,
        "en",
        &["invite", "create", "h/node.json", "--group", "chat"],
    );
    assert_eq!(r.code, 0, "{}", r.err);
    assert!(
        r.err
            .contains("note: the invitation contains no address, the node knows no public one"),
        "{}",
        r.err
    );
    assert!(
        parse_invite(r.out.lines().next().unwrap())
            .unwrap()
            .addrs
            .is_empty()
    );
    drop(h);

    // A unreachable: an invitation of A, then A stops
    let (later, _) = create_invite(dir, &["--node", "a/node.json", "--group", "chat"]);
    let r = cmd(
        dir,
        "en",
        &[
            "invite",
            "create",
            "--node",
            "a/node.json",
            "--group",
            "chat",
        ],
    );
    assert!(!r.err.contains("no address"), "{}", r.err);
    drop(a);
    let r = cmd(dir, "en", &["invite", "accept", &later, "g/node.json"]);
    assert_eq!(
        r.last_err(),
        "error: inviting node unreachable: it is not running, the addresses in the invitation are outdated, or it belongs to another network (other appKey); get a new invitation. In the same local network the search finds it, too, if both nodes have \"mdns\": true in node.json"
    );
    drop(b);
}

#[test]
fn invite_confirm_live() {
    use std::io::Write;
    let d = temp_dir("alligator-confirm");
    let dir = d.0.as_path();
    invite_node(dir, "a", "classic", "test", Some(true));
    invite_node(dir, "b", "classic", "test", None);
    invite_node(dir, "c", "classic", "test", None);
    let a = start(dir, &["run", "a/node.json"]);
    let (a_peer, a_port) = a.started_at();
    let (text, id) = create_invite(
        dir,
        &[
            "--node",
            "a/node.json",
            "--group",
            "chat",
            "--uses",
            "2",
            "--label",
            "Ben",
        ],
    );
    assert_eq!(
        parse_invite(&text).unwrap().flags,
        1,
        "invite.confirm applies"
    );
    let accept = |node: &'static str| {
        let (dir, text) = (dir.to_path_buf(), text.clone());
        std::thread::spawn(move || cmd(&dir, "en", &["invite", "accept", &text, node]))
    };

    // B redeems before `invite confirm` starts: the waiting redemption comes first (BA8)
    let b_peer = node_peer(&dir.join("b"), Profile::Classic);
    let b = accept("b/node.json");
    let pending = [
        "node",
        "call",
        "admin.invites.pending",
        "false",
        "--node",
        "a/node.json",
    ];
    let waiting = (0..100).any(|_| {
        std::thread::sleep(Duration::from_millis(100));
        cmd(dir, "en", &pending).out.contains("Ben")
    });
    assert!(waiting, "B waits for a confirmation");
    let mut c = command(
        dir,
        "en",
        PASS,
        &["invite", "confirm", "--node", "a/node.json"],
    );
    c.stdin(Stdio::piped());
    let mut confirm = spawn_running(c);
    let mut input = confirm.child.stdin.take().unwrap();

    // B: A sees its peer ID, then yes
    assert_eq!(
        confirm.line(),
        format!("peer {b_peer} wants to redeem the invitation “Ben”: groups chat")
    );
    writeln!(input, "y").unwrap();
    assert_eq!(confirm.line(), format!("{id}: {b_peer} accepted"));
    let r = b.join().unwrap();
    assert_eq!(r.code, 0, "{}", r.err);
    assert!(
        r.err.contains(&format!(
            "confirms each redemption and sees this peer ID: {b_peer} (at most 2 minutes)"
        )),
        "{}",
        r.err
    );
    assert_eq!(accepted(&r.out, "groups"), "chat");

    // B calls A as itself with its held token, over the network (BA8)
    let addr = format!("127.0.0.1:{a_port}");
    let as_b = ["node", "call", "$ping", "--peer", &a_peer, "--addr", &addr];
    let r = cmd(dir, "en", &as_b);
    assert_eq!(r.code, 1, "without --as and --token: no way to call");
    let r = cmd(dir, "en", &[&as_b[..], &["--as", "b"]].concat());
    assert_eq!((r.code, r.out.trim()), (0, "null"), "{}", r.err);
    let r = cmd(
        dir,
        "en",
        &[
            "node",
            "call",
            "$ping",
            "--node",
            "a/node.json",
            "--as",
            "b",
        ],
    );
    assert_eq!(
        (r.code, r.last_err()),
        (
            1,
            "error: --as only works over the network: give the target with --peer <peer-id|ticket>"
        )
    );

    // C: an answer that is none asks again, then no
    let c_peer = node_peer(&dir.join("c"), Profile::Classic);
    let c = accept("c/node.json");
    let line = confirm.line();
    assert!(line.starts_with(&format!("peer {c_peer} wants")), "{line}");
    writeln!(input, "vielleicht").unwrap();
    writeln!(input, "n").unwrap();
    assert_eq!(confirm.line(), format!("{id}: {c_peer} declined"));
    let r = c.join().unwrap();
    assert_eq!((r.code, r.last_err()), (1, REFUSED));
    assert!(held_files(&dir.join("c")).is_empty());

    // the end of the input ends the command
    drop(input);
    let status = confirm.child.wait().unwrap();
    assert!(status.success(), "{}", confirm.err.lock().unwrap());
    assert!(
        confirm
            .err
            .lock()
            .unwrap()
            .contains("Waiting for redemptions that need a confirmation"),
    );
    drop(a);
}

#[test]
fn node_init_with_invite_devices_and_lost() {
    let d = temp_dir("alligator-device");
    let dir = d.0.as_path();
    invite_node(dir, "a", "pq", "test", Some(false));
    let a = start(dir, &["run", "a/node.json"]);
    let a_peer = a.started();
    let a_node = ["--node", "a/node.json"];
    let root = ok(dir, "en", &[&["invite", "root"][..], &a_node].concat());
    let lines: Vec<&str> = root.lines().collect();
    assert_eq!(lines.len(), 2, "{root}");
    assert!(lines[0].starts_with("root-id     ") && lines[1].starts_with("root-pq-key "));
    let listen = ["--listen", "/ip4/127.0.0.1/tcp/0"];
    let init = |extra: &[&str]| cmd(dir, "en", &[&["node", "init"][..], &listen, extra].concat());

    // without net there is no appKey; --app-key contradicts the invitation
    let (plain, _) = create_invite(dir, &["--node", "a/node.json", "--group", "chat"]);
    let r = init(&["--invite", &plain, "--dir", "x"]);
    assert!(
        r.last_err()
            .starts_with("error: the invitation contains no appKey"),
        "{}",
        r.err
    );
    let r = init(&["--invite", &plain, "--app-key", "k", "--dir", "x"]);
    assert_eq!(
        r.last_err(),
        "error: with --invite the appKey and profile come from the invitation: leave out --app-key, --app-key-file and --profile"
    );
    assert!(!dir.join("x").exists());

    // with net: a new node with appKey and profile of the invitation, accepted at once
    let (net, _) = create_invite(dir, &["--node", "a/node.json", "--group", "chat", "--net"]);
    let r = init(&["--invite", &net, "--dir", "n"]);
    assert_eq!(r.code, 0, "{}", r.err);
    let j: J =
        serde_json::from_str(&std::fs::read_to_string(dir.join("n/node.json")).unwrap()).unwrap();
    assert_eq!(
        (j["appKey"].as_str(), j["profile"].as_str()),
        (Some("test"), Some("pq"))
    );
    assert!(j.get("invite").is_none());
    assert_eq!(accepted(&r.out, "from"), a_peer);
    assert_eq!(accepted(&r.out, "groups"), "chat");
    assert!(held_files(&dir.join("n")).contains(&accepted(&r.out, "token-ref")));

    // without --listen it listens nowhere: it only calls (PLANUNG PN2)
    let (net, _) = create_invite(dir, &["--node", "a/node.json", "--group", "chat", "--net"]);
    let args = ["node", "init", "--invite", &net, "--dir", "caller"];
    ok(dir, "en", &args);
    let j: J =
        serde_json::from_str(&std::fs::read_to_string(dir.join("caller/node.json")).unwrap())
            .unwrap();
    assert_eq!(j["listen"], serde_json::json!([]));

    // an own device needs invite at the new node (--group)
    let (dev, _) = create_invite(
        dir,
        &["--node", "a/node.json", "--group", "chat", "--device"],
    );
    // and nobody becomes one without having asked for it (PLANUNG IW5): no terminal, no question
    let only = "error: this invitation is for an own device: the inviting node may then do everything the groups of this node allow; only if that node is yours, accept it with --device";
    let r = init(&["--invite", &dev, "--dir", "x", "--group", "chat"]);
    assert_eq!((r.code, r.last_err()), (1, only));
    let r = init(&["--invite", &net, "--dir", "x", "--device"]);
    let none = "error: this invitation is not for an own device: accept it without --device";
    assert_eq!((r.code, r.last_err()), (1, none));
    assert!(!dir.join("x").exists());
    let r = init(&["--invite", &dev, "--dir", "nogroup", "--device"]);
    assert_eq!(r.code, 1);
    assert!(
        r.last_err().starts_with(
            "error: node created, but the invitation was not accepted: invitations are off"
        ),
        "{}",
        r.err
    );
    let r = init(&[
        "--invite", &dev, "--dir", "dev", "--group", "chat", "--device",
    ]);
    assert_eq!(r.code, 0, "{}", r.err);
    assert!(
        r.err.contains("now an own device of the inviting node"),
        "{}",
        r.err
    );
    assert!(r.err.contains("counter-token sent"), "{}", r.err);
    let j: J =
        serde_json::from_str(&std::fs::read_to_string(dir.join("dev/node.json")).unwrap()).unwrap();
    assert_eq!(
        j["invite"],
        serde_json::json!({"groups": ["chat"], "confirm": false})
    );
    let dev_peer = node_peer(&dir.join("dev"), Profile::Pq);
    let devices = || ok(dir, "en", &[&["invite", "devices"][..], &a_node].concat());
    let list = devices();
    assert!(
        list.starts_with(&format!("{dev_peer}  root=")) && list.ends_with(" lost=no waiting=0"),
        "{list}"
    );

    // lost: asks first; no stops
    let lost = |extra: &[&str], input: &str| {
        cmd_stdin(
            dir,
            &[&["invite", "lost", &dev_peer][..], &a_node, extra].concat(),
            input,
        )
    };
    let r = lost(&[], "n\n");
    assert_eq!(r.code, 1, "{}", r.err);
    assert!(r.err.contains("This cannot be undone."), "{}", r.err);
    assert!(r.err.ends_with("error: aborted\n"), "{}", r.err);
    assert!(devices().ends_with(" lost=no waiting=0"));
    let r = lost(&[], "j\n");
    assert_eq!(r.code, 0, "{}", r.err);
    assert!(
        r.out.starts_with(&format!("{dev_peer} reported lost: ")),
        "{}",
        r.out
    );
    assert!(r.out.contains("\n  contacts: "), "{}", r.out);
    assert!(devices().contains(" lost=yes "));
    let r = lost(&["--yes"], "");
    assert_eq!(r.last_err(), "error: this device is already reported lost");
    let r = cmd(
        dir,
        "en",
        &[&["invite", "lost", &a_peer, "--yes"][..], &a_node].concat(),
    );
    assert_eq!(
        r.last_err(),
        "error: not an own device of this node (list with “invite devices”)"
    );
    drop(a);
}

/// An own device only with `--device` (PLANUNG IW5): with a running node, with a stopped one, and
/// over the admin API of a node that has not been asked by the command.
#[test]
fn invite_accept_as_an_own_device_only_with_the_option() {
    let d = temp_dir("alligator-invite-device");
    let dir = d.0.as_path();
    for name in ["a", "b", "c"] {
        invite_node(dir, name, "classic", "test", Some(false));
    }
    let a = start(dir, &["run", "a/node.json"]);
    let b = start(dir, &["run", "b/node.json"]);
    let a_peer = a.started();
    b.started();
    let to_a = ["--node", "a/node.json", "--group", "chat"];
    let device = || create_invite(dir, &[&to_a[..], &["--device"]].concat()).0;
    let r = cmd(
        dir,
        "en",
        &[
            &["invite", "create"][..],
            &to_a,
            &["--device", "--uses", "2"],
        ]
        .concat(),
    );
    assert_eq!(
        r.last_err(),
        "error: an invitation for an own device can be used only once: leave out --uses"
    );
    let (plain, _) = create_invite(dir, &to_a);
    let (running, stopped) = (device(), device());
    let running_node = ["--node", "b/node.json"];
    let of = |text: &str, to: &[&str]| {
        let args = [&["invite", "accept", text][..], to].concat();
        cmd(dir, "en", &args)
    };
    let missing = "error: this invitation is for an own device: ";
    for (text, to) in [(&running, &running_node[..]), (&stopped, &["c/node.json"])] {
        let r = of(text, to);
        assert_eq!(r.code, 1);
        assert!(r.last_err().starts_with(missing), "{}", r.err);
        let r = of(&plain, &[to, &["--device"]].concat());
        assert_eq!(
            (r.code, r.last_err()),
            (
                1,
                "error: this invitation is not for an own device: accept it without --device"
            )
        );
        let r = of(text, &[to, &["--device"]].concat());
        assert_eq!(r.code, 0, "{}", r.err);
        assert!(r.err.contains("now an own device of the inviting node"));
        assert_eq!(accepted(&r.out, "from"), a_peer);
    }
    // the node itself refuses it, too
    let last = device();
    let args = ["node", "call", "admin.invites.accept", &format!("{last:?}")];
    let r = cmd(dir, "en", &[&args[..], &running_node].concat());
    assert_eq!(r.code, 1);
    let why = "400 an invitation for an own device: accept it only with device";
    assert!(r.err.contains(why), "{}", r.err);
    drop((a, b));
}
