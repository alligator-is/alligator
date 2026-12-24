//! `alligator node dht lookup` and the DHT in `alligator node status` (SPEC 2.4): one server and
//! one client of the DHT on 127.0.0.1. Also the Mainline DHT there (2.5), with a node of this test.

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

/// Creates a node with these settings.
fn create(dir: &Path, name: &str, settings: J) {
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
}

/// Starts a new node with these settings; returns its peer ID.
fn start(dir: &Path, name: &str, settings: J) -> (Running, String) {
    create(dir, name, settings);
    launch(dir, name)
}

fn launch(dir: &Path, name: &str) -> (Running, String) {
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

fn temp_dir() -> Dir {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let d = Dir(std::env::temp_dir().join(format!("al-dht-{}", hex::encode(b))));
    std::fs::create_dir_all(&d.0).unwrap();
    d
}

/// The lines about the DHT in `node status`.
fn status(dir: &Path, lang: &str, at: &str) -> Vec<String> {
    status_of("dht", dir, lang, at)
}

/// The lines about this key in `node status`.
fn status_of(key: &str, dir: &Path, lang: &str, at: &str) -> Vec<String> {
    lines_of(key, dir, lang, &["node", "status", "--node", at])
}

/// The lines about this key in the output of a command.
fn lines_of(key: &str, dir: &Path, lang: &str, args: &[&str]) -> Vec<String> {
    let (code, out, err) = run(dir, lang, args);
    assert_eq!(code, 0, "{err}");
    let first = |l: &str| l.split(' ').next() == Some(key);
    let lines = out.lines().skip_while(|l| !first(l));
    let lines = lines.take_while(|l| first(l) || l.starts_with(' '));
    let words = |l: &str| l.trim_start_matches(key).trim().to_string();
    lines.map(words).collect()
}

/// A node of the Mainline DHT on 127.0.0.1 that knows no other one and says yes to everything;
/// returns its port.
fn mainline_node() -> u16 {
    use alligator::{Bencode, decode_bencode, encode_bencode};
    let socket = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let port = socket.local_addr().unwrap().port();
    let text = |s: &str| Bencode::Bytes(s.as_bytes().to_vec());
    let dict = |list: Vec<(&str, Bencode)>| {
        Bencode::Dict(list.into_iter().map(|(k, v)| (k.into(), v)).collect())
    };
    std::thread::spawn(move || {
        let mut buf = [0u8; 2000];
        while let Ok((n, from)) = socket.recv_from(&mut buf) {
            let Some(Bencode::Dict(m)) = decode_bencode(&buf[..n]) else {
                continue;
            };
            let id = Bencode::Bytes(vec![7; 20]);
            let r = dict(vec![("id", id), ("nodes", text("")), ("token", text("x"))]);
            let out = dict(vec![
                ("r", r),
                ("t", m[b"t".as_slice()].clone()),
                ("y", text("r")),
            ]);
            let _ = socket.send_to(&encode_bencode(&out), from);
        }
    });
    port
}

#[test]
fn mainline_in_status() {
    let d = temp_dir();
    let dir = d.0.as_path();
    let settings = |port: u16, key: &str| {
        json!({ "listen": ["/ip4/127.0.0.1/tcp/0"], "announce": ["/ip4/192.0.2.7/tcp/4100"], "appKey": key,
            "mainline": { "bootstrap": [format!("127.0.0.1:{port}")] } })
    };
    // already at the start it says that strangers see the IP
    create(dir, "a", settings(mainline_node(), "test"));
    let mut child = command(dir, "en", &["run", "a"])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stderr.take().unwrap()).lines();
    let _a = Running(child);
    let said = lines.find(|l| l.as_ref().unwrap().contains("Mainline DHT on"));
    assert!(said.unwrap().unwrap().contains("see the IP of this node"));

    let end = Instant::now() + Duration::from_secs(20);
    let of_a = loop {
        let s = status_of("mainline", dir, "en", "a");
        if s[1] != "nodes with the own entry: 0" || Instant::now() > end {
            break s;
        }
        std::thread::sleep(Duration::from_millis(200));
    };
    assert_eq!(of_a[0], "connected, contacts: 1");
    assert_eq!(of_a[1], "nodes with the own entry: 1");
    assert!(of_a[2].contains("strangers all over the world see the IP"));
    assert!(of_a[3].starts_with("warning: \"appKey\" has fewer than 20"));

    // nobody answers at this port; and a long key brings no warning
    let _b = start(
        dir,
        "b",
        settings(free_port(), "nobody can guess this one 7f3a"),
    );
    let end = Instant::now() + Duration::from_secs(20);
    let of_b = loop {
        let s = status_of("mainline", dir, "de", "b");
        if s[0].starts_with("allein") || Instant::now() > end {
            break s;
        }
        std::thread::sleep(Duration::from_millis(200));
    };
    assert!(of_b[0].starts_with("allein: kein Startkontakt antwortet"));
    assert_eq!(of_b.len(), 3, "{of_b:?}");

    // the own addresses are too long for an entry
    let part = format!("{}.", "x".repeat(60)).repeat(3);
    let long = |i| format!("/dns/{part}n{i}.example/tcp/443/tls/ws");
    let mut c = settings(mainline_node(), "nobody can guess this one 7f3a");
    c["announce"] = (0..8).map(long).collect();
    let _c = start(dir, "c", c);
    let end = Instant::now() + Duration::from_secs(20);
    let of_c = loop {
        let s = status_of("mainline", dir, "en", "c");
        if s.len() > 3 || Instant::now() > end {
            break s;
        }
        std::thread::sleep(Duration::from_millis(200));
    };
    assert_eq!(of_c[1], "nodes with the own entry: 0");
    assert!(of_c[3].starts_with("warning: the own addresses together are too long"));
}

#[test]
fn lookup_and_status() {
    let d = temp_dir();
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

    let of_b = status(dir, "en", "b");
    assert_eq!(
        of_b,
        [
            "client, connected, contacts: 1",
            "servers with the own entry: 1",
            // appKey "test" (PLANUNG AK8)
            "warning: the appKey has fewer than 20 characters and can be guessed. Then strangers see too which nodes there are and when they run; they cannot call anything. On one computer alone it is enough."
        ]
    );
    let of_a = status(dir, "de", "a");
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
    assert!(of_a[3].contains("die Uhr prüfen"), "{of_a:?}");

    let (code, _, err) = run(dir, "en", &["node", "dht", "find", &a, "--node", "a"]);
    assert_eq!(code, 1);
    assert!(err.contains("node dht lookup <peer-id>"), "{err}");
    let (_c, _) = start(dir, "c", json!({ "listen": [] }));
    let (code, _, err) = lookup("en", "c", &a);
    assert_eq!(code, 1);
    assert!(err.contains("the DHT is off on this node"), "{err}");
}

/// `node config get` shows the settings of `node.json`, also where `node status` has a field of the
/// same name with the state (PLANUNG BA14).
#[test]
fn config_get_shows_the_settings() {
    let d = temp_dir();
    let dir = d.0.as_path();
    let setting = |key: &str, at: &str| -> J {
        let lines = lines_of(key, dir, "en", &["node", "config", "get", "--node", at]);
        assert_eq!(lines.len(), 1, "{key}: {lines:?}");
        serde_json::from_str(&lines[0]).unwrap_or_else(|_| panic!("{key}: {lines:?}"))
    };
    // both off, as `node init` leaves them
    let _a = start(dir, "a", json!({ "listen": [] }));
    assert_eq!(setting("dht", "a")["on"], json!(false));
    assert_eq!(setting("mainline", "a")["on"], json!(false));
    assert_eq!(status(dir, "en", "a"), [""; 0]);

    let bootstrap = [format!("/ip4/127.0.0.1/udp/{}", free_port())];
    let mainline = [format!("127.0.0.1:{}", free_port())];
    let on = json!({ "listen": ["/ip4/127.0.0.1/tcp/0"], "dht": { "bootstrap": bootstrap },
        "mainline": { "bootstrap": mainline } });
    let _b = start(dir, "b", on);
    let dht = setting("dht", "b");
    assert_eq!(dht["on"], json!(true));
    assert_eq!(dht["bootstrap"], json!(bootstrap));
    assert_eq!(dht["scope"], json!("public"));
    let main = setting("mainline", "b");
    assert_eq!(main["on"], json!(true));
    assert_eq!(main["bootstrap"], json!(mainline));
    // the state stays in plain words
    assert!(status(dir, "en", "b")[0].starts_with("client, "));
    assert_eq!(
        status_of("mainline", dir, "en", "b")[1],
        "nodes with the own entry: 0"
    );
}

/// `"dht.verify"` with tokens as a user makes them; one node has none (SPEC 2.3).
#[test]
fn status_with_verify() {
    let d = temp_dir();
    let dir = d.0.as_path();
    let ok = |args: &[&str]| {
        let (code, out, err) = run(dir, "en", args);
        assert_eq!(code, 0, "{args:?}: {err}");
        out
    };
    ok(&["root", "init", "--file", "net.root"]);
    let root = std::fs::read_to_string(dir.join("net.root.id")).unwrap();
    let port = free_port();
    let settings = |port: u16, bootstrap: &[String]| {
        json!({ "listen": [format!("/ip4/127.0.0.1/tcp/{port}")], "roots": [root.trim()],
            "limits": { "datalogTimeMs": 1000 },
            "dht": { "mode": "server", "verify": true, "bootstrap": bootstrap } })
    };
    let first = [format!("/ip4/127.0.0.1/udp/{port}")];
    create(dir, "a", settings(port, &[]));
    create(dir, "b", settings(free_port(), &first));
    create(dir, "c", settings(free_port(), &first));
    for name in ["a", "b"] {
        let node = dir.join(name).join("node.json");
        let ticket = ok(&["ticket", "create", node.to_str().unwrap()]);
        let file = format!("{name}.token");
        ok(&[
            "token",
            "issue",
            ticket.trim(),
            "--prefix",
            "node.dht.",
            "--file",
            "net.root",
            "--out",
            &file,
        ]);
        let text = std::fs::read_to_string(dir.join(file)).unwrap();
        let token = alligator::parse_token_text(text.trim()).unwrap();
        alligator::save_held(&alligator::held_dir(&node), &token).unwrap();
    }
    let _nodes = ["a", "b", "c"].map(|name| launch(dir, name));
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        let (a, b) = (status(dir, "de", "a"), status(dir, "en", "b"));
        if a[0] == "Server, verbunden, geprüfte Kontakte: 1"
            && b[0] == "server, connected, verified contacts: 1"
        {
            break;
        }
        assert!(Instant::now() < end, "{a:?} {b:?}");
        std::thread::sleep(Duration::from_millis(200));
    }
    loop {
        let c = status(dir, "en", "c");
        if c[0].starts_with("server, alone: no other server answers and shows a token") {
            break;
        }
        assert!(Instant::now() < end, "{c:?}");
        std::thread::sleep(Duration::from_millis(200));
    }
}
