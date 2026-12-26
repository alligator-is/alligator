//! The audit log in `alligator node …` (SPEC 11.1, 13.4): `node privacy export` completes a long
//! log, and the settings of the log change only at the node itself. Everything on 127.0.0.1.

mod common;

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

use alligator::*;
use serde_json::{Value as J, json};

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A started node, ended with the test.
struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn command(cwd: &Path, lang: &str, args: &[&str]) -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_alligator"));
    c.args(args)
        .current_dir(cwd)
        .env("ALLIGATOR_LANG", lang)
        .env("ALLIGATOR_PASSPHRASE", "only-for-this-test")
        .stdin(Stdio::null());
    c
}

/// Exit code, stdout and stderr, without the last line break.
fn run(cwd: &Path, lang: &str, args: &[&str]) -> (i32, String, String) {
    let o = command(cwd, lang, args).output().unwrap();
    let s = |b: &[u8]| String::from_utf8_lossy(b).trim_end().replace("\r\n", "\n");
    (o.status.code().unwrap_or(-1), s(&o.stdout), s(&o.stderr))
}

fn ok(cwd: &Path, args: &[&str]) -> String {
    let (code, out, err) = run(cwd, "en", args);
    assert_eq!(code, 0, "{args:?}: {err}");
    out
}

#[test]
fn a_long_log_is_exported_whole_and_its_settings_change_only_at_the_node() {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let d = Dir(common::base().join(format!("al-log-{}", hex::encode(b))));
    let dir = d.0.as_path();
    std::fs::create_dir_all(dir).unwrap();
    let root = ok(dir, &["root", "init", "--classic"]);
    let init = ["node", "init", "--app-key", "test", "--profile", "classic"];
    let more = ["--listen", "/ip4/127.0.0.1/tcp/0", "--root", &root];
    ok(dir, &[&init[..], &more, &["--dir", "n"]].concat());
    let file = dir.join("n").join("node.json");
    let settings = || -> J { serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap() };
    let mut j = settings();
    j["mdns"] = json!(false);
    j["adminRemote"] = json!(true);
    j["log"] = json!({"keepDays": 100});
    std::fs::write(&file, j.to_string()).unwrap();

    // 40 days ago this peer was refused more often than one message can say
    let peer = create_identity(&[5; 32], Profile::Classic).unwrap().peer_id;
    let old = now_ms() - 40 * DAY_MS;
    let o = AuditOptions {
        dir: Some(dir.join("n").join("audit")),
        rate: 5000,
        ..Default::default()
    };
    let mut l = create_audit_log(o, old).unwrap();
    for i in 0..1500 {
        audit(&mut l, "forbidden", Some(&peer.0), None, "echo", old + i);
    }
    drop(l);

    let mut child = command(dir, "en", &["run", "n"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let _node = Running(child);
    let mut value = |prefix: &str| {
        let l = lines.next().unwrap().unwrap();
        let v = l.strip_prefix(prefix).unwrap_or_else(|| panic!("{l}"));
        v.trim().to_string()
    };
    let (id, addr) = (value("node running: "), value("  listening    "));
    let peer = peer_id_text(&peer);
    let entries = |out: &str| {
        let v: J = serde_json::from_str(out).unwrap();
        (v["log"].as_array().unwrap().len(), v["log-total"].clone())
    };

    // at the node itself, with every right
    let export = ["node", "privacy", "export", &peer];
    let (code, out, err) = run(dir, "en", &[&export[..], &["--node", "n"]].concat());
    assert_eq!((code, err.as_str()), (0, ""));
    assert_eq!(entries(&out), (1500, json!(1500)));

    // over the network, without the right for the whole log
    let me = ok(dir, &["node", "whoami", "--profile", "classic"]);
    let rights = ["--right", "admin.privacy.export", "--right"];
    let token = ["admin.config.set", "--out", "me.token"];
    ok(
        dir,
        &[&["token", "issue", &me][..], &rights, &token].concat(),
    );
    let to = ["--peer", &id, "--addr", &addr, "--token", "me.token"];
    std::fs::write(dir.join("net.key"), "test\n").unwrap();
    let net = |lang: &str, args: &[&str]| {
        let key = ["--app-key-file", "net.key"];
        run(dir, lang, &[args, &to[..], &key].concat())
    };
    let (code, out, err) = net("en", &export);
    assert_eq!(code, 0, "{err}");
    let (shown, total) = entries(&out);
    assert!(shown > 900 && shown < 1500, "{shown}");
    assert_eq!(total, json!(1500));
    let note = "note: \"log\" has only the latest entries, \"log-total\" says how many there are \
                (admin.privacy.log: 403 – not allowed: none of your tokens grants this method)";
    assert_eq!(err, note);
    let (_, _, err) = net("de", &export);
    assert!(err.starts_with("Hinweis: „log“ enthält nur"), "{err}");

    // the settings of the log, in one step with another key: nothing of it is taken over
    let set = ["node", "config", "set", "log.keepDays=90"];
    let (code, _, err) = net("en", &[&set[..], &["metadata=0"]].concat());
    let text = "error: admin.config.set: 403 \"log\" can only be changed at the node itself: \
                run this on the computer of the node, with --node <node.json>";
    assert_eq!((code, err.as_str()), (1, text));
    assert!(settings().get("metadata").is_none());
    let here = ["--node", "n"];
    ok(dir, &[&set[..], &here].concat());
    assert_eq!(settings()["log"], json!({"keepDays": 90}));
    let all = ok(dir, &[&["node", "config", "get"][..], &here].concat());
    let line = all.lines().find(|l| l.starts_with("log ")).unwrap();
    let shown = line.trim_start_matches("log").trim();
    assert_eq!(shown, r#"{"access":false,"ipDays":7,"keepDays":90}"#);
}
