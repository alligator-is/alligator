//! `alligator node key` (SPEC 2.6, 11): the network key of a running node, shown and renewed; and a
//! remembered target over the network that goes on working long after a switch (PLANUNG GS44).
//! Everything listens on 127.0.0.1 only.

mod common;

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

use alligator::identity::{Profile, create_identity, parse_peer_id_text, peer_id_text};
use alligator::issue::{Grant, Root, create_root, issue_token};
use alligator::renewals::{
    RENEWALS_FILE, RenewalChange, RenewalSigner, TakeResult, create_key_ring, is_excluded,
    load_key_ring, make_renewal, save_key_ring, take_renewal,
};
use alligator::roots::{root_id_text, token_text};
use serde_json::{Value as J, json};

const DAY: u64 = 86_400_000;

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp_dir() -> Dir {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let d = common::base().join(format!("al-key-{}", hex::encode(b)));
    std::fs::create_dir_all(&d).unwrap();
    Dir(d)
}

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
        .stdin(Stdio::null());
    c
}

fn run(cwd: &Path, args: &[&str]) -> (i32, String) {
    let o = command(cwd, args).output().unwrap();
    let all = [o.stdout, o.stderr].concat();
    let all = String::from_utf8_lossy(&all).replace("\r\n", "\n");
    (o.status.code().unwrap_or(-1), all)
}

fn ok(cwd: &Path, args: &[&str]) -> String {
    let (code, out) = run(cwd, args);
    assert_eq!(code, 0, "{args:?}: {out}");
    out
}

/// A folder `n` with node.json; `more` goes into it. Every test has a seed of its own: the name of the
/// local pipe follows from it.
fn node(dir: &Path, seed: u8, more: J) {
    std::fs::create_dir_all(dir.join("n")).unwrap();
    std::fs::write(dir.join("n/node.seed"), hex::encode([seed; 32])).unwrap();
    let mut j = json!({"v": 1, "seed": "node.seed", "appKey": "one", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false});
    for (k, v) in more.as_object().unwrap() {
        j[k] = v.clone();
    }
    std::fs::write(dir.join("n/node.json"), j.to_string()).unwrap();
}

/// Starts it; its address.
fn start(dir: &Path) -> (Running, String) {
    let mut child = command(dir, &["run", "n/node.json"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let node = Running(child);
    loop {
        let l = lines.next().expect("the node says its address").unwrap();
        if let Some(a) = l.trim().strip_prefix("listening") {
            return (node, a.trim().to_string());
        }
    }
}

fn peer(b: u8) -> alligator::PeerId {
    create_identity(&[b; 32], Profile::Classic).unwrap().peer_id
}

#[test]
fn show_exclude_and_readmit() {
    let d = temp_dir();
    let dir = d.0.as_path();
    node(dir, 11, json!({"invite": {"groups": ["g"]}}));
    let (_node, _) = start(dir);
    let key = |more: &[&str]| ok(dir, &[&["node", "key", "--node", "n"][..], more].concat());
    let out = key(&[]);
    assert!(
        out.contains("still the first one") && out.contains("this node can renew it"),
        "{out}"
    );
    let ring = || load_key_ring(&dir.join("n").join(RENEWALS_FILE), "one").unwrap();
    assert!(ring().renewals.is_empty());

    // never renewed: the first exclusion happens at once
    let (five, six) = (peer_id_text(&peer(5)), peer_id_text(&peer(6)));
    let out = key(&["--exclude", &five]);
    assert!(out.contains("new network key, it applies from"), "{out}");
    assert!(out.contains(&format!(": {five}")), "{out}");
    assert!(is_excluded(&ring(), &peer(5).0));
    // the next one within 7 days waits, unless it has to be now
    let out = key(&["--exclude", &six]);
    assert!(
        out.contains("noted:") && out.contains("will be excluded"),
        "{out}"
    );
    assert!(!is_excluded(&ring(), &peer(6).0));
    let out = key(&["--fast", "--exclude", &six]);
    assert!(
        out.contains("new network key") && !out.contains("will be excluded"),
        "{out}"
    );
    assert!(is_excluded(&ring(), &peer(6).0));
    let out = key(&["--readmit", &five]);
    assert!(!out.contains(&five) && out.contains(&six), "{out}");
    assert!(!is_excluded(&ring(), &peer(5).0));
    // the keys themselves never come out
    for k in ring().keys.values().map(|k| &k.key).filter(|k| *k != "one") {
        assert!(!out.contains(k.as_str()));
    }
}

#[test]
fn only_who_may_renews() {
    let d = temp_dir();
    let dir = d.0.as_path();
    let root = create_root(&[9; 32], Profile::Classic).unwrap();
    node(dir, 12, json!({"roots": [root_id_text(&root.root_id)]}));
    let (_node, _) = start(dir);
    let out = ok(dir, &["node", "key", "--node", "n"]);
    assert!(out.contains("whoever has the right to"), "{out}");
    let (code, out) = run(dir, &["node", "key", "--node", "n", "--renew"]);
    assert_eq!(code, 1, "{out}");
    assert!(!dir.join("n").join(RENEWALS_FILE).exists());
}

/// The node has switched from `one` to `two` this many days ago.
fn switched(dir: &Path, root: &Root, days: u64) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let at = now - (days + 7) * DAY;
    let mut r = create_key_ring("one");
    let signer = RenewalSigner::Root(root);
    let change = RenewalChange::default();
    let (entry, key) = make_renewal(&r, &signer, at, &change, Some("two".into())).unwrap();
    let took = take_renewal(&mut r, &entry, &[key], at, |_, _| Some(Default::default()));
    assert!(took == TakeResult::Ok);
    save_key_ring(&dir.join("n").join(RENEWALS_FILE), &r).unwrap();
}

#[test]
fn a_remembered_target_learns_the_new_key() {
    let d = temp_dir();
    let dir = d.0.as_path();
    let root = create_root(&[9; 32], Profile::Classic).unwrap();
    node(dir, 13, json!({"roots": [root_id_text(&root.root_id)]}));
    switched(dir, &root, 1);
    let me = ok(dir, &["node", "whoami", "--profile", "classic"]);
    let mut lines = me.lines();
    let holder = lines.find_map(|l| parse_peer_id_text(l.trim()).ok());
    let holder = holder.expect("the own peer ID");
    let grant = Grant {
        holder: holder.0,
        rights: vec!["admin.status".into()],
        ..Grant::default()
    };
    let token = token_text(&issue_token(&root, &grant).unwrap());
    std::fs::write(dir.join("me.token"), token).unwrap();
    let node_peer = peer_id_text(&peer(13));
    let connect = |addr: &str| {
        let to = ["node", "connect", "--peer", &node_peer, "--addr", addr];
        let with = ["--token", "me.token", "--app-key", "one"];
        run(dir, &[&to[..], &with].concat())
    };
    let target = dir.join("admin.target.json");
    let remembered =
        || -> J { serde_json::from_str(&std::fs::read_to_string(&target).unwrap()).unwrap() };

    let (running, addr) = start(dir);
    let (code, out) = connect(&addr);
    assert_eq!(code, 0, "{out}");
    let mut t = remembered();
    assert!(t["renewals"].is_string() && t["appKey"] == "one");
    // without it the next command asks again
    t.as_object_mut().unwrap().remove("renewals");
    std::fs::write(&target, t.to_string()).unwrap();
    ok(dir, &["node", "status"]);
    assert!(remembered()["renewals"].is_string());
    drop(running);

    // 91 days after the switch the node no longer takes the first key: the remembered target goes on
    switched(dir, &root, 91);
    let (_running, addr) = start(dir);
    let mut t = remembered();
    t["addr"] = J::String(addr.clone());
    std::fs::write(&target, t.to_string()).unwrap();
    ok(dir, &["node", "status"]);
    let (code, out) = connect(&addr);
    assert_eq!(code, 1, "{out}");
}
