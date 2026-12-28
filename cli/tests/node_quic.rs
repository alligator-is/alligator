//! The command over QUIC (SPEC 3.2): `alligator node …` at a node that listens over QUIC alone, the
//! transport in `node peers`, and accepting an invitation with a stopped node. 127.0.0.1 only.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use serde_json::{Value as J, json};

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp_dir() -> Dir {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let d = std::env::temp_dir().join(format!("al-quic-{}", hex::encode(b)));
    std::fs::create_dir_all(&d).unwrap();
    Dir(d)
}

/// A started node, ended with the test.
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

/// Changes `node.json` in the folder `name`.
fn change(dir: &Path, name: &str, entries: J) {
    let file = dir.join(name).join("node.json");
    let mut j: J = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    for (k, v) in entries.as_object().unwrap() {
        j[k] = v.clone();
    }
    std::fs::write(&file, j.to_string()).unwrap();
}

/// A node in the folder `n` that listens over QUIC alone: its peer ID and its address.
fn node(dir: &Path) -> (Running, String, String) {
    let root = ok(dir, &["root", "init"]);
    let free = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let port = free.local_addr().unwrap().port();
    drop(free);
    let listen = format!("/ip4/127.0.0.1/udp/{port}/quic-v1");
    let init = ["node", "init", "--app-key", "test", "--root", &root];
    ok(
        dir,
        &[&init[..], &["--listen", &listen, "--dir", "n"]].concat(),
    );
    let invite = json!({"groups": ["chat"], "confirm": false});
    change(
        dir,
        "n",
        json!({"mdns": false, "invite": invite, "limits": {"admissionS": 1}}),
    );
    let mut child = command(dir, &["run", "n/node.json"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let node = Running(child);
    let mut value = |prefix: &str| {
        let l = lines.next().unwrap().unwrap();
        let v = l.strip_prefix(prefix).unwrap_or_else(|| panic!("{l}"));
        v.trim().to_string()
    };
    let peer = value("node running: ");
    assert_eq!(value("  listening    "), format!("127.0.0.1:{port} (QUIC)"));
    (node, peer, listen)
}

/// Each command is a process of its own: the node must learn at once that its connection has ended, or
/// it would count for up to a minute.
#[test]
fn commands_reach_a_node_over_quic_alone() {
    let d = temp_dir();
    let dir = d.0.as_path();
    let (_node, peer, addr) = node(dir);
    let me = ok(dir, &["node", "whoami"]);
    let token = ["--right", "admin.peers", "--out", "me.token"];
    ok(dir, &[&["token", "issue", &me][..], &token].concat());
    let ticket = ok(dir, &["ticket", "create", "n/node.json"]);
    let with = ["--token", "me.token", "--app-key", "test"];
    for to in [
        vec!["--peer", &ticket],
        vec!["--peer", &peer, "--addr", &addr],
    ] {
        let mut out = String::new();
        // at once, but the message of the last one may still be on its way
        for _ in 0..20 {
            out = ok(dir, &[&["node", "peers"][..], &to, &with].concat());
            if out.ends_with(" open=1 over=quic") {
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        assert_eq!(out.lines().count(), 1, "the others have ended: {out}");
        assert!(out.starts_with(&format!("{me} in 127.0.0.1:")), "{out}");
        assert!(out.ends_with(" open=1 over=quic"), "{out}");
    }
}

/// Without a token the node closes the connection after its deadline. The command says that over QUIC too, not
/// that the node is just closing, and does not wait for a second one (PLANUNG CI28).
#[test]
fn a_call_without_a_token_says_not_admitted_over_quic() {
    let d = temp_dir();
    let dir = d.0.as_path();
    let (_node, peer, addr) = node(dir);
    ok(dir, &["node", "init", "--app-key", "test", "--dir", "b"]);
    change(dir, "b", json!({"mdns": false}));
    let to = ["--peer", &peer, "--addr", &addr, "--as", "b/node.json"];
    let (code, _, err) = run(dir, &[&["node", "call", "x.hello"][..], &to].concat());
    assert_eq!(code, 1, "{err}");
    assert!(err.contains("502") && err.contains("not admitted"), "{err}");
}

/// With a stopped node the command dials as the node would: over QUIC unless its `connect` says no.
#[test]
fn a_stopped_node_accepts_over_quic() {
    let d = temp_dir();
    let dir = d.0.as_path();
    let (_node, _, _) = node(dir);
    let create = [
        "invite",
        "create",
        "--group",
        "chat",
        "--node",
        "n/node.json",
    ];
    let text = ok(dir, &create).lines().next().unwrap().to_string();
    let init = ["node", "init", "--app-key", "test", "--dir", "b"];
    ok(dir, &init);
    let accept = ["invite", "accept", &text, "b/node.json"];
    change(dir, "b", json!({"mdns": false, "connect": {"quic": false}}));
    let (code, _, err) = run(dir, &accept);
    assert_eq!(code, 1, "{err}");
    assert!(err.contains("inviting node unreachable"), "{err}");
    change(dir, "b", json!({"connect": {}}));
    ok(dir, &accept);
    assert!(dir.join("b/held").is_dir());
}
