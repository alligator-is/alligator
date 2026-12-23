//! `alligator node dht lookup` and the DHT in `alligator node status` (SPEC 2.4): one server and
//! one client of the DHT on 127.0.0.1.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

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

/// Starts a new node with these settings; returns its peer ID.
fn start(dir: &Path, name: &str, settings: J) -> (Running, String) {
    let init = ["node", "init", "--app-key", "test", "--dir", name];
    let (code, _, err) = run(dir, "en", &init);
    assert_eq!(code, 0, "{err}");
    let file = dir.join(name).join("node.json");
    let mut j: J = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    j["mdns"] = json!(false);
    for (k, v) in settings.as_object().unwrap() {
        j[k] = v.clone();
    }
    std::fs::write(&file, j.to_string()).unwrap();
    let mut child = command(dir, "en", &["run", name])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let node = Running(child);
    let line = lines.next().unwrap().unwrap();
    std::thread::spawn(move || lines.for_each(drop));
    let peer = line
        .strip_prefix("node running: ")
        .unwrap_or_else(|| panic!("{line}"));
    (node, peer.trim().to_string())
}

/// A port that is free for TCP and for UDP.
fn free_port() -> u16 {
    loop {
        let u = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let port = u.local_addr().unwrap().port();
        if std::net::TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return port;
        }
    }
}

#[test]
fn lookup_and_status() {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let d = Dir(std::env::temp_dir().join(format!("al-dht-{}", hex::encode(b))));
    std::fs::create_dir_all(&d.0).unwrap();
    let dir = d.0.as_path();
    let port = free_port();
    let listen = format!("/ip4/127.0.0.1/tcp/{port}");
    let server = json!({ "listen": [listen], "dht": { "mode": "server" } });
    let (_a, a) = start(dir, "a", server);
    let bootstrap = [format!("/ip4/127.0.0.1/udp/{port}")];
    let client = json!({ "listen": ["/ip4/127.0.0.1/tcp/0"], "announce": ["/ip4/192.0.2.7/tcp/4100"],
        "dht": { "mode": "client", "bootstrap": bootstrap } });
    let (_b, b) = start(dir, "b", client);

    let lookup =
        |lang, at: &str, peer: &str| run(dir, lang, &["node", "dht", "lookup", peer, "--node", at]);
    let end = Instant::now() + Duration::from_secs(20);
    let (_, out, err) = loop {
        let r = lookup("en", "a", &b);
        if r.0 == 0 {
            break r;
        }
        assert!(r.2.contains("not found in the DHT"), "{}", r.2);
        assert!(Instant::now() < end, "B is not published");
        std::thread::sleep(Duration::from_millis(200));
    };
    assert_eq!(out, "/ip4/192.0.2.7/tcp/4100");
    assert!(err.starts_with("published 20"), "{err}");
    // A publishes nothing: it has only a loopback address
    let (code, out, err) = lookup("de", "b", &a);
    assert_eq!((code, out.as_str()), (1, ""));
    assert!(err.contains("in der DHT nicht gefunden"), "{err}");

    let status = |lang, at: &str| {
        let (code, out, err) = run(dir, lang, &["node", "status", "--node", at]);
        assert_eq!(code, 0, "{err}");
        let lines = out.lines().skip_while(|l| !l.starts_with("dht "));
        let lines = lines.take_while(|l| l.starts_with("dht ") || l.starts_with(' '));
        let words = |l: &str| l.trim_start_matches("dht").trim().to_string();
        lines.map(words).collect::<Vec<_>>()
    };
    let of_b = status("en", "b");
    assert_eq!(
        of_b,
        [
            "client, connected, contacts: 1",
            "servers with the own entry: 1"
        ]
    );
    let of_a = status("de", "a");
    assert_eq!(
        of_a[..2],
        [
            "Server, allein: kein anderer Server antwortet",
            "Server mit dem eigenen Eintrag: 0"
        ]
    );
    assert!(
        of_a[2].starts_with("gespeicherte Einträge: 1, Anfragen von außen"),
        "{of_a:?}"
    );

    let (code, _, err) = run(dir, "en", &["node", "dht", "find", &a, "--node", "a"]);
    assert_eq!(code, 1);
    assert!(err.contains("node dht lookup <peer-id>"), "{err}");
    let (_c, _) = start(dir, "c", json!({ "listen": [] }));
    let (code, _, err) = lookup("en", "c", &a);
    assert_eq!(code, 1);
    assert!(err.contains("the DHT is off on this node"), "{err}");
}
