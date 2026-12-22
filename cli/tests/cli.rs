//! The command `alligator` as a program (ported from admin/src/cli.test.ts, ticket.test.ts,
//! i18n.test.ts and start.test.ts): every test works in its own temporary directory and
//! creates its own nodes; started nodes listen only on 127.0.0.1 without mDNS.

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{Receiver, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use alligator::cbor::{Value, decode_sequence};
use alligator::identity::{Profile, create_identity, peer_id_profile, peer_id_text};
use alligator::issue::decrypt_root_file;
use alligator::revocations::verify_revocation;
use alligator::roots::parse_root_id_text;
use alligator::ticket::parse_ticket;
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

fn temp_dir(prefix: &str) -> Dir {
    let mut b = [0u8; 8];
    getrandom::fill(&mut b).expect("random");
    let name: String = b.iter().map(|x| format!("{x:02x}")).collect();
    let p = std::env::temp_dir().join(format!("{prefix}-{name}"));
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
    let d = temp_dir("alligator-cli");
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
            "kontakte.",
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
    assert!(shown.contains("right_prefix(\"kontakte.\")"), "{shown}");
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
            "kontakte.",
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
        shown_b.contains("check if method($m), $m.starts_with(\"kontakte.\")"),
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
    let d = temp_dir("alligator-cli");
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

    let short = temp_dir("alligator-cli");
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
    let d = temp_dir("alligator-cli");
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
    let r = cmd(dir, "de", &["node", "init", "--dir", "leer"]);
    assert_eq!(r.code, 1, "appKey missing");
    assert!(r.last_err().contains("appKey"), "{}", r.err);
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
            "/dns/knoten.example.org/tcp/443",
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
            "adresse  /dns/knoten.example.org/tcp/443"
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
    let mut c = command(cwd, "en", PASS, args);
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
        peer.to_string()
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

const MODULE: &str = r#"export const methods = [
	{
		name: "hello",
		id: 8,
		describe: { desc: "greets", args: { t: "tuple", elems: [{ t: "str" }] }, result: { t: "str" } },
		handler: (c) => "hi " + c.args[0],
	},
];
"#;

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
fn run_node_engine_with_a_module() {
    if !node_available() {
        eprintln!("note: node is not on PATH; skipping the Node.js engine");
        return;
    }
    let d = temp_dir("alligator-run-node");
    let dir = d.0.as_path();
    std::fs::write(dir.join("service.ts"), MODULE).unwrap();
    std::fs::write(dir.join("empty.ts"), "export const other = 1;\n").unwrap();
    let node_json = test_node(dir);
    let js = repo_dir().join("js");

    // without --program: @alligator/core/bin/node resolved from the working directory
    let empty = dir.join("empty.ts");
    let bad = cmd(
        &js,
        "en",
        &[
            "run",
            node_json.to_str().unwrap(),
            "--module",
            empty.to_str().unwrap(),
        ],
    );
    assert_eq!(bad.code, 1);
    assert!(
        bad.err.contains("empty.ts exports no list \"methods\""),
        "{}",
        bad.err
    );
    // the engine ends with code 2 on a bad start; alligator itself with 1
    assert_eq!(
        bad.last_err(),
        "error: node ended with code 2",
        "{}",
        bad.err
    );

    let program = js.join("src").join("bin").join("node.ts");
    let node = start(
        dir,
        &[
            "run",
            "n/node.json",
            "--module",
            "service.ts",
            "--program",
            program.to_str().unwrap(),
        ],
    );
    let peer = node.started();
    assert_eq!(status_value(dir, "peer-id"), peer);
    let target = ["--node", "n/node.json"];
    let methods = ok(dir, "en", &[&["node", "methods"][..], &target].concat());
    assert!(
        methods
            .lines()
            .any(|l| l.split_whitespace().collect::<Vec<_>>() == ["hello", "call", "greets"]),
        "{methods}"
    );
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
    assert_eq!(wrong.code, 1, "argument against the schema of the module");
    assert!(wrong.err.contains("400"), "{}", wrong.err);
    drop(node);

    // killed alligator: the engine ends with it (job object, Windows), no orphan
    #[cfg(windows)]
    {
        let mut node = start(
            dir,
            &[
                "run",
                "n/node.json",
                "--module",
                "service.ts",
                "--program",
                program.to_str().unwrap(),
            ],
        );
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

/// `node init` in `<dir>/<name>` with `"load": true`, only 127.0.0.1, no mDNS; a module
/// whose `who` answers the name.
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
        format!(
            "export const methods = [{{ name: \"who\", id: 8, handler: () => \"{name}\" }}];\n"
        ),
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
    let program = repo_dir()
        .join("js")
        .join("src")
        .join("bin")
        .join("node.ts");
    let mut running = Vec::new();
    for name in ["a", "b"] {
        balance_node(dir, name);
        let n = start(
            dir,
            &[
                "run",
                &format!("{name}/node.json"),
                "--module",
                &format!("{name}.ts"),
                "--program",
                program.to_str().unwrap(),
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
            &["--mode", "key", "--key", "kunde-17", "--repeat", "3"],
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
    assert!(rows[0].starts_with("peer  tier  cost"), "{cands}");
    assert!(
        rows[1..]
            .iter()
            .all(|r| r.split("  ").nth(4).is_some_and(|o| o.ends_with("/64"))),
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
    let program = repo_dir()
        .join("js")
        .join("src")
        .join("bin")
        .join("node.ts");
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
                "--module",
                &format!("{name}.ts"),
                "--program",
                program.to_str().unwrap(),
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
            &["node", "roots", "scope", &other, "--prefix", "rechnen."][..],
            &ch,
        ]
        .concat(),
    );
    let ls = ok(dir, "en", &[&["node", "roots", "ls"][..], &ch].concat());
    assert!(
        ls.lines()
            .any(|l| l == format!("{other}  prefixes=rechnen. groups=-")),
        "{ls}"
    );
    ok(
        dir,
        "en",
        &[&["node", "roots", "scope", &other, "--all"][..], &ch].concat(),
    );
    let ls = ok(dir, "en", &[&["node", "roots", "ls"][..], &ch].concat());
    assert!(ls.lines().any(|l| l == other), "{ls}");
    let usage = cmd(
        dir,
        "en",
        &[&["node", "roots", "scope", &other][..], &ch].concat(),
    );
    assert_eq!(usage.code, 1, "{}", usage.err);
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
/// a notify that writes a file next to the module.
fn stream_module(name: &str) -> String {
    format!(
        r#"import {{ appendFileSync }} from "node:fs";
export const methods = [
	{{ name: "count", id: 8, kind: 2, stream: async (c, _in, out) => {{ for (let i = 1; i <= Number(c.args[0]); i++) await out(i); return null; }} }},
	{{ name: "blob", id: 9, kind: 2, stream: async (c, _in, out) => {{ for (let i = 0; i < Number(c.args[0]); i += 1000) await out(new Uint8Array(Math.min(1000, Number(c.args[0]) - i)).fill(7)); return null; }} }},
	{{ name: "sum", id: 10, kind: 1, stream: async (c, input) => {{ let n = 0; for await (const x of input) n += typeof x === "number" ? x : x.length; return n; }} }},
	{{ name: "upper", id: 11, kind: 3, stream: async (c, input, out) => {{ let n = 0; for await (const x of input) {{ await out(String(x).toUpperCase() + "-{name}"); n++; }} return n; }} }},
	{{ name: "note", id: 12, kind: 4, handler: (c) => {{ appendFileSync(new URL("notes-{name}.txt", import.meta.url), String(c.args[0]) + "\n"); return null; }} }},
];
"#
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
    let program = repo_dir()
        .join("js")
        .join("src")
        .join("bin")
        .join("node.ts");
    let mut running = Vec::new();
    for name in ["a", "b"] {
        balance_node(dir, name);
        std::fs::write(dir.join(format!("{name}.ts")), stream_module(name)).unwrap();
        let n = start(
            dir,
            &[
                "run",
                &format!("{name}/node.json"),
                "--module",
                &format!("{name}.ts"),
                "--program",
                program.to_str().unwrap(),
            ],
        );
        n.started();
        running.push(n);
    }
    let a = ["--node", "a/node.json"];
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
    let r = cmd(
        dir,
        "en",
        &["run", "n/node.json", "--module", "x.ts", "--engine", "go"],
    );
    assert_eq!(
        (r.code, r.last_err()),
        (
            1,
            "error: --module only works with --engine node (modules are TypeScript)"
        )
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
    let d = temp_dir("alligator-cli");
    let dir = d.0.as_path();
    let r = cmd(dir, "de", &["ui", "--program", "fehlt.exe"]);
    assert_eq!(r.code, 1);
    assert!(
        r.err.contains("Die Oberfläche") && r.err.contains("fehlt.exe"),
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
