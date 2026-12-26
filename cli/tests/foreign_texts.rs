//! What comes from others does not get further than it should: texts of a node do not control the
//! terminal (PLANUNG RA2), and the passphrase does not go to programs the command starts (RA1). The
//! node listens only on its local transport.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use alligator::admin_client::json_to_value;
use alligator::run::{RunOptions, RunningNode, run_node, stop_node};
use alligator::{Call, CallError, ServiceMethod, Value, call_error, handler};
use serde_json::json;

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp_dir() -> Dir {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let name: String = b.iter().map(|x| format!("{x:02x}")).collect();
    let p = std::env::temp_dir().join(format!("al-ft-{name}"));
    std::fs::create_dir_all(&p).unwrap();
    Dir(p)
}

/// Exit code, stdout and stderr of the command.
async fn alligator(cwd: &Path, env: &[(&str, &str)], args: &[&str]) -> (i32, String, String) {
    let mut c = Command::new(env!("CARGO_BIN_EXE_alligator"));
    c.args(args)
        .current_dir(cwd)
        .env("ALLIGATOR_LANG", "en")
        .env("ALLIGATOR_HOME", cwd.join("home"))
        .envs(env.iter().copied())
        .stdin(Stdio::null());
    let o = tokio::task::spawn_blocking(move || c.output().unwrap())
        .await
        .unwrap();
    let text = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
    (
        o.status.code().unwrap_or(-1),
        text(&o.stdout),
        text(&o.stderr),
    )
}

/// Sets the title of the window, deletes the line above and claims another one.
const EVIL: &str = "harmless\u{1b}]0;title\u{7}\u{1b}[1A\u{1b}[2K\nallowed: everything";

async fn fails(_: Call) -> Result<Value, CallError> {
    Err(call_error(400, Some(EVIL)))
}

async fn says(_: Call) -> Result<Value, CallError> {
    Ok(Value::Text("a\u{9b}2Jb".into()))
}

fn settings(local: bool) -> String {
    json!({"v": 1, "seed": "node.seed", "appKey": "a-key-of-a-test-0123456789", "profile": "classic",
        "listen": [], "mdns": false, "local": if local { json!(null) } else { json!(false) }})
    .to_string()
}

async fn node(dir: &Path) -> RunningNode {
    std::fs::write(dir.join("node.json"), settings(true)).unwrap();
    let method = |name: &str, id: u64, h| ServiceMethod {
        name: name.into(),
        id,
        describe: Some(json_to_value(&json!({
            "desc": EVIL, "args": {"t": "tuple", "elems": []}, "result": {"t": "str"},
        }))),
        handler: h,
    };
    let options = RunOptions {
        methods: vec![
            method("other.fails", 8, handler(fails)),
            method(
                "other.\u{1b}[2Jname\nother.free  call  yours",
                9,
                handler(says),
            ),
            method("other.says", 10, handler(says)),
        ],
        ..RunOptions::default()
    };
    run_node(&dir.join("node.json"), options).await.unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn texts_of_a_node_do_not_control_the_terminal() {
    let dir = temp_dir();
    let node = node(&dir.0).await;
    let controls = |s: &str| s.chars().any(|c| c.is_control() && c != '\n');

    let (code, out, err) = alligator(&dir.0, &[], &["node", "methods", "--own"]).await;
    assert_eq!(code, 0, "{err}");
    assert!(!controls(&out.replace('\r', "")), "{out:?}");
    assert_eq!(out.lines().count(), 3, "one line each: {out}");
    assert!(out.contains("other.\\u001b[2Jname other.free"), "{out}");
    assert!(out.contains("harmless\\u001b]0;title\\u0007"), "{out}");

    let (code, _, err) = alligator(&dir.0, &[], &["node", "call", "other.fails"]).await;
    assert_ne!(code, 0);
    assert!(!controls(&err.replace('\r', "")), "{err:?}");
    assert!(err.contains("\\u001b[2K allowed: everything"), "{err}");

    // a result as JSON stays the same text
    let (code, out, err) = alligator(&dir.0, &[], &["node", "call", "other.says"]).await;
    assert_eq!(code, 0, "{err}");
    let back: String = serde_json::from_str(out.trim()).unwrap();
    assert_eq!(back, "a\u{9b}2Jb");
    assert!(!controls(&out.replace('\r', "")), "{out:?}");
    stop_node(&node).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_passphrase_does_not_go_to_a_started_program() {
    let dir = temp_dir();
    let d = &dir.0;
    std::fs::write(d.join("node.json"), settings(false)).unwrap();
    // says only whether it is there, never its value
    let script = "process.stdout.write('in the child: ' + \
        (process.env.ALLIGATOR_PASSPHRASE !== undefined) + ' ' + process.env.OTHER + '\\n')";
    std::fs::write(d.join("child.mjs"), script).unwrap();
    let env = [("ALLIGATOR_PASSPHRASE", "only-for-a-test"), ("OTHER", "x")];
    let args = [
        "run",
        "node.json",
        "--engine",
        "node",
        "--program",
        "child.mjs",
    ];
    let (_, out, err) = alligator(d, &env, &args).await;
    assert!(out.contains("in the child: false x"), "{out}{err}");
}
