//! `alligator node call` over TCP: the static key of the node is fetched once and remembered
//! (PLANUNG PN8), and a call that a closing node takes no more is repeated once (PN9).
//! Everything listens on 127.0.0.1 only.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use alligator::*;
use serde_json::Value as J;

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp_dir() -> Dir {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let d = std::env::temp_dir().join(format!("al-call-{}", hex::encode(b)));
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

/// A node that lets each IP address fetch its key only once a minute: the second command
/// needs no fetch, one without the remembered key says what may be wrong, a ticket with the key
/// in it needs none either.
#[test]
fn the_static_key_is_fetched_once() {
    let d = temp_dir();
    let dir = d.0.as_path();
    let root = ok(dir, &["root", "init"]);
    let listen = "/ip4/127.0.0.1/tcp/0";
    ok(
        dir,
        &[
            "node",
            "init",
            "--app-key",
            "test",
            "--listen",
            listen,
            "--root",
            &root,
            "--dir",
            "n",
        ],
    );
    let file = dir.join("n/node.json");
    let mut j: J = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    j["mdns"] = J::Bool(false);
    j["limits"] = serde_json::json!({"keyFetchesPerIp": 1});
    std::fs::write(&file, j.to_string()).unwrap();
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

    let me = ok(dir, &["node", "whoami"]);
    let token = ["--right", "admin.status", "--out", "me.token"];
    ok(dir, &[&["token", "issue", &me][..], &token].concat());
    let call = |peer: &str| {
        let to = [
            "--peer",
            peer,
            "--addr",
            &addr,
            "--token",
            "me.token",
            "--app-key",
            "test",
        ];
        run(dir, &[&["node", "call", "admin.status"][..], &to].concat())
    };
    let keys = dir.join("admin.keys.json");
    for i in 0..3 {
        let (code, _, err) = call(&peer);
        assert_eq!(code, 0, "call {i}: {err}");
        assert!(std::fs::read_to_string(&keys).unwrap().contains(&peer));
    }
    // the key is gone, and the node gives it out no more
    std::fs::remove_file(&keys).unwrap();
    let (code, _, err) = call(&peer);
    assert_eq!(code, 1);
    assert!(
        err.contains("did not send its key") && err.contains("keyFetchesPerIp"),
        "{err}"
    );
    assert!(!keys.exists());
    // a ticket with the key in it
    let ticket = ["ticket", "create", "n/node.json", "--static-ek", "--addr"];
    let port = addr.rsplit_once(':').unwrap().1;
    let ma = format!("/ip4/127.0.0.1/tcp/{port}");
    let ticket = ok(dir, &[&ticket[..], &[&ma]].concat());
    let (code, _, err) = call(ticket.lines().next().unwrap());
    assert_eq!(code, 0, "{err}");
    assert!(keys.exists());
}

static SEED: [u8; 32] = [77; 32];

/// A node whose first `closing` connections say `$goaway` at once: its calls get 421.
async fn closing_node(closing: usize) -> (String, String, Arc<AtomicUsize>) {
    let ln = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let runs = Arc::new(AtomicUsize::new(0));
    let r = runs.clone();
    let service = create_service(vec![ServiceMethod {
        name: "hello".into(),
        id: 8,
        handler: handler(move |_c: Call| {
            r.fetch_add(1, Ordering::SeqCst);
            async { Ok(Value::Text("hi".into())) }
        }),
        describe: None,
    }])
    .unwrap();
    let seen = AtomicUsize::new(0);
    let cfg = NodeConfig {
        handshake: HandshakeConfig {
            profile: Profile::Classic,
            app_key: "test",
            net: None,
            seed: &SEED,
            remote: None,
            ephemeral: None,
            keys: None,
            kem_random: None,
        },
        accept: AcceptOptions {
            timeout: std::time::Duration::from_secs(10),
            failure_delay: std::time::Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(RpcConfig::default),
        on_conn: Some(Arc::new(move |c| {
            if seen.fetch_add(1, Ordering::SeqCst) < closing {
                goaway_rpc(&c, GOAWAY_END, DEFAULT_DRAIN_GRACE, None);
            }
        })),
    };
    tokio::spawn(serve_listener(ln, service, cfg));
    let peer = create_identity(&SEED, Profile::Classic).unwrap().peer_id;
    (peer_id_text(&peer), addr, runs)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_call_is_repeated_once_after_421() {
    let d = temp_dir();
    let dir = d.0.clone();
    // the server admits everyone; the command wants a token all the same
    for (closing, code, ran) in [(1, 0, 1), (2, 1, 0)] {
        let (peer, addr, runs) = closing_node(closing).await;
        let dir = dir.clone();
        let (got, out, err) = tokio::task::spawn_blocking(move || {
            if !dir.join("me.token").exists() {
                ok(&dir, &["root", "init", "--classic"]);
                let me = ok(&dir, &["node", "whoami", "--profile", "classic"]);
                let token = ["--right", "hello", "--out", "me.token"];
                ok(&dir, &[&["token", "issue", &me][..], &token].concat());
            }
            let to = ["--peer", &peer, "--addr", &addr, "--token", "me.token"];
            let call = ["node", "call", "hello", "--app-key", "test"];
            run(&dir, &[&call[..], &to].concat())
        })
        .await
        .unwrap();
        assert_eq!(got, code, "closing {closing}: {out} {err}");
        assert_eq!(runs.load(Ordering::SeqCst), ran, "closing {closing}");
        if code == 0 {
            assert_eq!(out, "\"hi\"");
        } else {
            assert!(
                err.contains("hello: 421") && err.contains("just closing"),
                "{err}"
            );
        }
    }
}
