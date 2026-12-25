//! `alligator node forward` (SPEC 12.6, PLANUNG PW2, PW7): a program without Alligator reaches a
//! target of a node through an own port or over standard input and output. Everything listens on
//! 127.0.0.1 only.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use serde_json::Value as J;

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A started program, ended with the test.
struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn command(cwd: &Path, args: &[&str]) -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_alligator"));
    c.args(args)
        .current_dir(cwd)
        .env("ALLIGATOR_LANG", "en")
        .env("ALLIGATOR_PASSPHRASE", "only-for-this-test")
        .stdin(Stdio::null());
    c
}

/// Exit code, stdout and stderr, without the last line break.
fn run(cwd: &Path, args: &[&str]) -> (i32, String, String) {
    let o = command(cwd, args).output().unwrap();
    let s = |b: &[u8]| String::from_utf8_lossy(b).trim_end().replace("\r\n", "\n");
    (o.status.code().unwrap_or(-1), s(&o.stdout), s(&o.stderr))
}

fn ok(cwd: &Path, args: &[&str]) -> String {
    let (code, out, err) = run(cwd, args);
    assert_eq!(code, 0, "{args:?}: {err}");
    out
}

/// A program that answers everything it got, backwards, once the other side has ended.
fn backwards() -> String {
    let ln = TcpListener::bind("127.0.0.1:0").unwrap();
    let at = ln.local_addr().unwrap().to_string();
    std::thread::spawn(move || {
        for c in ln.incoming() {
            let mut c = c.unwrap();
            std::thread::spawn(move || {
                let mut all = vec![];
                if c.read_to_end(&mut all).is_ok() {
                    all.reverse();
                    let _ = c.write_all(&all);
                }
            });
        }
    });
    at
}

/// A program that says goodbye at once and then waits for the other side.
fn goodbye() -> String {
    let ln = TcpListener::bind("127.0.0.1:0").unwrap();
    let at = ln.local_addr().unwrap().to_string();
    std::thread::spawn(move || {
        for c in ln.incoming() {
            let mut c = c.unwrap();
            std::thread::spawn(move || {
                let _ = c.write_all(b"goodbye");
                let _ = c.shutdown(Shutdown::Write);
                let _ = c.read_to_end(&mut vec![]);
            });
        }
    });
    at
}

#[test]
fn a_program_reaches_a_target_of_the_node() {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let d = Dir(std::env::temp_dir().join(format!("al-forward-{}", hex::encode(b))));
    std::fs::create_dir_all(&d.0).unwrap();
    let dir = d.0.as_path();
    let root = ok(dir, &["root", "init", "--classic"]);
    let init = ["node", "init", "--app-key", "test", "--profile", "classic"];
    let listen = ["--listen", "/ip4/127.0.0.1/tcp/0", "--root", &root];
    ok(dir, &[&init[..], &listen, &["--dir", "n"]].concat());
    let file = dir.join("n/node.json");
    let mut j: J = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    j["mdns"] = J::Bool(false);
    j["forward"] = serde_json::json!({"back": backwards(), "bye": goodbye(), "other": backwards()});
    std::fs::write(&file, j.to_string()).unwrap();
    // the check says what protects the targets
    let (code, _, err) = run(dir, &["node", "check", "n/node.json"]);
    assert_eq!(code, 0, "{err}");
    assert!(err.contains("port forwarding to back, bye, other"), "{err}");

    let mut child = command(dir, &["run", "n/node.json"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let _node = Running(child);
    let mut value = |prefix: &str| {
        let l = lines.next().unwrap().unwrap();
        l.strip_prefix(prefix)
            .unwrap_or_else(|| panic!("{l}"))
            .trim()
            .to_string()
    };
    let (peer, addr) = (value("node running: "), value("  listening    "));

    // a token for two of the three targets, and for nothing else
    let me = ok(dir, &["node", "whoami", "--profile", "classic"]);
    let issue = ["token", "issue", &me, "--forward", "back"];
    let (code, _, err) = run(dir, &[&issue[..], &["--right", "echo"]].concat());
    assert_eq!(code, 1);
    assert!(err.contains("makes a token of its own"), "{err}");
    let more = ["--forward", "bye", "--forward", "nowhere"];
    ok(dir, &[&issue[..], &more, &["--out", "me.token"]].concat());
    let shown = ok(dir, &["token", "show", "me.token"]);
    assert!(
        shown.contains(r#"method("node.forward.open"), arg(0, "bye")"#),
        "{shown}"
    );
    let to = ["--peer", &peer, "--addr", &addr, "--token", "me.token"];
    let to = [&to[..], &["--app-key", "test"]].concat();

    // over standard input and output, with an end of each side of its own
    let stdio = |name: &str| {
        let args = [&["node", "forward", name, "--stdio"][..], &to].concat();
        let mut c = command(dir, &args);
        c.stdin(Stdio::piped()).stdout(Stdio::piped());
        c.stderr(Stdio::piped()).spawn().unwrap()
    };
    let all: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
    let mut c = stdio("back");
    c.stdin.take().unwrap().write_all(&all).unwrap();
    let o = c.wait_with_output().unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let want: Vec<u8> = all.iter().rev().copied().collect();
    assert!(o.stdout == want, "{} bytes", o.stdout.len());
    // the target ends first: the program sees it although its own side is still open
    let mut c = stdio("bye");
    let mut got = String::new();
    c.stdout.take().unwrap().read_to_string(&mut got).unwrap();
    assert_eq!(got, "goodbye");
    drop(c.stdin.take());
    assert!(c.wait().unwrap().success());
    // what the node refuses, in plain words
    for (name, want) in [
        ("nowhere", "the node has no target “nowhere”"),
        ("other", "none of your tokens grants this method"),
    ] {
        let o = stdio(name).wait_with_output().unwrap();
        let err = String::from_utf8_lossy(&o.stderr);
        assert_eq!(o.status.code(), Some(1), "{err}");
        assert!(err.contains(want), "{err}");
    }

    // through an own port, several programs over one connection
    let args = [&["node", "forward", "back", "--listen", "0"][..], &to].concat();
    let mut child = command(dir, &args).stdout(Stdio::piped()).spawn().unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let _forward = Running(child);
    let at = line.split(' ').next().unwrap().to_string();
    assert!(at.starts_with("127.0.0.1:"), "{line}");
    let programs = ["one", "two", "three"].map(|word| {
        let at = at.clone();
        std::thread::spawn(move || {
            let mut c = TcpStream::connect(at).unwrap();
            c.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
            c.write_all(word.as_bytes()).unwrap();
            c.shutdown(Shutdown::Write).unwrap();
            let mut got = String::new();
            c.read_to_string(&mut got).unwrap();
            assert_eq!(got, word.chars().rev().collect::<String>());
        })
    });
    for p in programs {
        p.join().unwrap();
    }
    // from another folder with the target that `node connect` remembers, as SSH starts it
    ok(dir, &[&["node", "connect"][..], &to].concat());
    std::fs::create_dir(dir.join("elsewhere")).unwrap();
    let args = ["node", "forward", "bye", "--stdio", "--dir", ".."];
    let (code, out, err) = run(&dir.join("elsewhere"), &args);
    assert_eq!((code, out.as_str()), (0, "goodbye"), "{err}");
    let left = std::fs::read_dir(dir.join("elsewhere")).unwrap().count();
    assert_eq!(left, 0, "nothing is written where the user is");
    // the port is taken, and one of the two ways has to be named
    let args = [&["node", "forward", "back", "--listen", &at][..], &to].concat();
    let (code, _, err) = run(dir, &args);
    assert_eq!(code, 1);
    assert!(err.contains(&format!("cannot listen on {at}")), "{err}");
    let (code, _, err) = run(dir, &[&["node", "forward", "back"][..], &to].concat());
    assert_eq!(code, 1);
    assert!(err.contains("--stdio"), "{err}");
}
