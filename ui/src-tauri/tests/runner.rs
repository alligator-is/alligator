//! Starting nodes from the app without Tauri (PLANUNG 61, step 5.4): a new node like
//! `alligator node init`, node.json checked and written, then run with the engines rust, go and
//! node (as far as present), stopped, and engines that fail.

use alligator_ui::runner::*;
use serde_json::Value as J;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The folder for the tests under `os`: the usual one under macOS is so long that the socket of a
/// node in a project does not fit (103 bytes, PLANUNG CI16, AK22).
fn base(os: &str) -> PathBuf {
    if os == "windows" {
        std::env::temp_dir()
    } else {
        PathBuf::from("/tmp")
    }
}

/// Fails on every system when the socket of a node in `dir` had no place under macOS.
fn socket_fits_macos(dir: &Path) {
    let root = if base("macos") == Path::new("/tmp") {
        "/private/tmp/"
    } else {
        "/private/var/folders/xx/123456789012345678901234567890/T/"
    };
    let socket = dir.join("node.sock");
    let below = socket.strip_prefix(base(std::env::consts::OS)).unwrap();
    let len = root.len() + below.as_os_str().len();
    let max = alligator::local::socket_path_max("macos");
    assert!(
        len <= max,
        "{}: {len} characters under macOS, at most {max}",
        below.display()
    );
}

fn temp_dir(name: &str) -> PathBuf {
    let d = base(std::env::consts::OS).join(format!("alligator-ui-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn json(s: &str) -> J {
    serde_json::from_str(s).unwrap()
}

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// A new node on 127.0.0.1 with a free port and without mDNS (no firewall prompt).
fn new_node(dir: &Path) -> String {
    socket_fits_macos(dir);
    let path = node_init(&InitInput {
        dir: dir.to_string_lossy().to_string(),
        app_key: "ui-test".into(),
        profile: Some("classic".into()),
        listen: vec!["/ip4/127.0.0.1/tcp/0".into()],
        roots: vec![],
        access_template: "// groups\n".into(),
        ..Default::default()
    })
    .unwrap();
    let text = config_read(&path).unwrap();
    // the key in a file of its own, like the command (PLANUNG RA11)
    assert!(!text.contains("ui-test"), "{text}");
    assert_eq!(app_key_read(&path).unwrap(), "ui-test");
    let with = text.replace(
        "\"mode\": \"closed\",",
        "\"mode\": \"closed\",\n  \"mdns\": false,",
    );
    config_write(&path, &with).unwrap();
    path
}

async fn wait_state(r: &Runner, id: u64, state: &str) -> J {
    for _ in 0..100 {
        let list = json(&node_list(r));
        if let Some(n) = list.as_array().unwrap().iter().find(|n| n["id"] == id)
            && n["state"] == state
        {
            return n.clone();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("state {state} not reached: {}", node_list(r));
}

#[tokio::test(flavor = "multi_thread")]
async fn init_check_and_run() {
    let dir = temp_dir("runner");
    let path = new_node(&dir);
    // the seed and access.datalog are there; a second init refuses
    assert_eq!(
        std::fs::read_to_string(dir.join("node.seed"))
            .unwrap()
            .trim()
            .len(),
        64
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("access.datalog")).unwrap(),
        "// groups\n"
    );
    let again = node_init(&InitInput {
        dir: dir.to_string_lossy().to_string(),
        app_key: "x".into(),
        ..Default::default()
    });
    assert_eq!(again.unwrap_err().code, "nodeFilesExist");

    // checks: JSON syntax with line, unknown key, valid
    let bad = json(&config_check("{\n  \"v\": 1,\n"));
    assert_eq!(bad[0]["code"], "json");
    assert_eq!(bad[0]["line"], 3);
    let unknown = json(&config_check(
        r#"{"v": 1, "seed": "s", "appKey": "a", "colour": 1}"#,
    ));
    assert_eq!(unknown[0]["path"], "colour");
    assert_eq!(unknown[0]["code"], "unknown");
    assert_eq!(
        json(&config_check(&config_read(&path).unwrap())),
        J::Array(vec![])
    );
    assert_eq!(config_write(&path, "{}").unwrap_err().code, "configInvalid");
    let schema = json(&config_schema());
    assert_eq!(schema["properties"].as_object().unwrap().len(), 31);
    assert_eq!(
        schema["properties"]["limits"]["properties"]["connections"]["maximum"],
        1_000_000
    );

    let r = create_runner();
    let changes = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let c2 = changes.clone();
    set_on_change(&r, move || {
        c2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    });

    // rust in this process
    let n = json(
        &node_start(
            &r,
            StartInput {
                path: path.clone(),
                ..Default::default()
            },
        )
        .await
        .unwrap(),
    );
    assert_eq!(n["state"], "running");
    assert_eq!(n["engine"], "rust");
    assert!(n["peer"].as_str().unwrap().len() > 40);
    assert!(
        n["addresses"][0]
            .as_str()
            .unwrap()
            .starts_with("127.0.0.1:")
    );
    assert_eq!(running_count(&r), 1);
    assert_eq!(
        running_names(&r)[0].1,
        format!("{} (rust)", dir.file_name().unwrap().to_string_lossy())
    );
    let twice = node_start(
        &r,
        StartInput {
            path: path.clone(),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(twice.unwrap_err().code, "alreadyRunning");
    let id = n["id"].as_u64().unwrap() as u32;
    node_stop(&r, id).unwrap();
    assert_eq!(running_count(&r), 0);
    assert_eq!(
        json(&node_list(&r))[0]["state"],
        "stopped",
        "{}",
        node_list(&r)
    );
    assert!(changes.load(std::sync::atomic::Ordering::SeqCst) >= 3);

    // go as a child process, if built (interop builds go/bin/alligator-node)
    let go = repo().join("go/bin").join(if cfg!(windows) {
        "alligator-node.exe"
    } else {
        "alligator-node"
    });
    if go.is_file() {
        let n = json(
            &node_start(
                &r,
                StartInput {
                    path: path.clone(),
                    engine: Some("go".into()),
                    program: Some(go.to_string_lossy().to_string()),
                },
            )
            .await
            .unwrap(),
        );
        assert_eq!(n["state"], "running", "{n}");
        let id = n["id"].as_u64().unwrap() as u32;
        node_stop(&r, id).unwrap();
        assert_eq!(running_count(&r), 0);
    } else {
        eprintln!("go engine not built, skipped");
    }

    // node with the TypeScript engine of the repository
    let ts = repo().join("js/src/bin/node.ts");
    let n = json(
        &node_start(
            &r,
            StartInput {
                path: path.clone(),
                engine: Some("node".into()),
                program: Some(ts.to_string_lossy().to_string()),
            },
        )
        .await
        .unwrap(),
    );
    assert_eq!(n["state"], "running", "{n}");
    assert_eq!(n["engine"], "node");
    let id = n["id"].as_u64().unwrap() as u32;
    node_stop(&r, id).unwrap();

    // an own program with own methods, as in a service from `alligator new`: it prints what it
    // likes, and its node says itself that it runs
    let own = dir.join("main.ts");
    let js = repo().join("js/src/main.ts").canonicalize().unwrap();
    let js = js.to_string_lossy().replace('\\', "/");
    let js = js.trim_start_matches("//?/").trim_start_matches('/');
    std::fs::write(
        &own,
        format!(
            r#"import {{ runNode }} from "file:///{js}"
const methods = [{{ name: "hello", id: 8, handler: () => "hi" }}]
const node = await runNode(process.argv[2]!, {{ methods }})
console.log(`Node ${{node.peer}} is running.`)
"#
        ),
    )
    .unwrap();
    let start_own = || StartInput {
        path: path.clone(),
        engine: Some("node".into()),
        program: Some(own.to_string_lossy().to_string()),
    };
    let n = json(&node_start(&r, start_own()).await.unwrap());
    assert_eq!(n["state"], "running", "{n}");
    assert_eq!(n["methods"], 1, "{n}");
    let peer = n["peer"].as_str().unwrap();
    assert!(peer.len() > 40 && n["local"].is_string(), "{n}");
    let id = n["id"].as_u64().unwrap() as u32;
    let out = json(&node_output(&r, id, 0).unwrap());
    assert_eq!(out["lines"][0], format!("Node {peer} is running."));
    // the same node, started elsewhere
    let other = create_runner();
    let twice = node_start(&other, start_own()).await.unwrap_err();
    assert_eq!(twice.code, "alreadyRunning");
    node_stop(&r, id).unwrap();

    // a child that ends by itself: state ended with exit code
    let ends = dir.join("ends.mjs");
    std::fs::write(&ends, "console.log(JSON.stringify({peer: 'p', addresses: [], discovery: [], methods: 0})); console.error('bye'); process.exit(4)").unwrap();
    let n = json(
        &node_start(
            &r,
            StartInput {
                path: path.clone(),
                engine: Some("node".into()),
                program: Some(ends.to_string_lossy().to_string()),
            },
        )
        .await
        .unwrap(),
    );
    let id = n["id"].as_u64().unwrap();
    let ended = wait_state(&r, id, "ended").await;
    assert_eq!(ended["exit"], 4);
    let out = json(&node_output(&r, id as u32, 0).unwrap());
    assert!(
        out["lines"].as_array().unwrap().iter().any(|l| l == "bye"),
        "{out}"
    );

    // engines that fail: missing program, exit without the line, wrong options
    let missing = node_start(
        &r,
        StartInput {
            path: path.clone(),
            engine: Some("go".into()),
            program: Some(dir.join("nothing.exe").to_string_lossy().to_string()),
        },
    )
    .await;
    assert_eq!(missing.unwrap_err().code, "engineStart");
    let fails = dir.join("fails.mjs");
    std::fs::write(&fails, "console.error('no config'); process.exit(3)").unwrap();
    let failed = node_start(
        &r,
        StartInput {
            path: path.clone(),
            engine: Some("node".into()),
            program: Some(fails.to_string_lossy().to_string()),
        },
    )
    .await
    .unwrap_err();
    assert_eq!(failed.code, "engineFailed");
    assert_eq!(failed.params["code"], "3");
    assert_eq!(
        node_start(
            &r,
            StartInput {
                path: path.clone(),
                program: Some("x".into()),
                ..Default::default()
            }
        )
        .await
        .unwrap_err()
        .code,
        "programNotRust"
    );
    assert_eq!(
        node_start(
            &r,
            StartInput {
                path: path.clone(),
                engine: Some("java".into()),
                ..Default::default()
            }
        )
        .await
        .unwrap_err()
        .code,
        "engineUnknown"
    );
    assert_eq!(
        node_start(
            &r,
            StartInput {
                path: dir.join("none.json").to_string_lossy().to_string(),
                ..Default::default()
            }
        )
        .await
        .unwrap_err()
        .code,
        "nodeConfig"
    );

    // forget keeps only running ones; stop_all ends the rest
    let n = json(
        &node_start(
            &r,
            StartInput {
                path: path.clone(),
                ..Default::default()
            },
        )
        .await
        .unwrap(),
    );
    node_forget(&r);
    assert_eq!(json(&node_list(&r)).as_array().unwrap().len(), 1);
    assert_eq!(json(&node_list(&r))[0]["id"], n["id"]);
    stop_all(&r);
    assert_eq!(running_count(&r), 0);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Stopping a Rust node with an open connection from a thread without a Tokio runtime (tray menu,
/// end of the app, a synchronous command): closing its connections starts tasks and must not panic
/// (it aborted the whole app).
#[tokio::test(flavor = "multi_thread")]
async fn stop_with_a_connection_outside_a_runtime() {
    let dir = temp_dir("stop-connected");
    let path = new_node(&dir);
    let r = create_runner();
    let n = json(
        &node_start(
            &r,
            StartInput {
                path: path.clone(),
                ..Default::default()
            },
        )
        .await
        .unwrap(),
    );
    let id = n["id"].as_u64().unwrap() as u32;
    let c = alligator_ui::admin::create_connections([6u8; 32]);
    let input: alligator_ui::admin::TargetInput =
        serde_json::from_value(serde_json::json!({"kind": "local", "node": path})).unwrap();
    alligator_ui::admin::connect(&c, &input).await.unwrap();
    let stopped = std::thread::scope(|s| s.spawn(|| node_stop(&r, id)).join());
    assert!(stopped.is_ok(), "node_stop panicked");
    stopped.unwrap().unwrap();
    assert_eq!(running_count(&r), 0);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A node from a project of `alligator new project` (PLANUNG AK): its `appKey` is in `app.key` next
/// to `node.json`. It starts here; without the file the app says which one is missing and makes none.
#[tokio::test(flavor = "multi_thread")]
async fn a_node_from_a_project_with_its_app_key_in_a_file() {
    let project = temp_dir("project");
    let dir = project.join("networks").join("prod").join("greeter");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(project.join("project.json"), r#"{"name": "my-stack"}"#).unwrap();
    let path = new_node(&dir);
    let mut c = json(&config_read(&path).unwrap());
    c["dht"] = serde_json::json!({"mode": "server", "scope": "lan"});
    config_write(&path, &c.to_string()).unwrap();

    let r = create_runner();
    let start = || StartInput {
        path: path.clone(),
        ..Default::default()
    };
    // as after `git clone`
    let file = dir.join("app.key");
    std::fs::remove_file(&file).unwrap();
    let e = node_start(&r, start()).await.unwrap_err();
    assert_eq!(e.code, "appKeyFileMissing");
    assert_eq!(e.params["path"], file.display().to_string());
    assert!(!file.exists());
    assert_eq!(app_key_read(&path).unwrap_err().code, "fileUnreadable");

    // a key with the name of the network in it: the node runs, and the app can warn
    std::fs::write(&file, "the-key-of-prod-in-my-tests\n").unwrap();
    assert_eq!(app_key_read(&path).unwrap(), "the-key-of-prod-in-my-tests");
    let n = json(&node_start(&r, start()).await.unwrap());
    assert_eq!(n["state"], "running", "{n}");
    assert_eq!(n["appKeyName"], "prod");
    node_stop(&r, n["id"].as_u64().unwrap() as u32).unwrap();

    // a random one: no warning
    let key = alligator::app_key::new_app_key();
    std::fs::write(&file, format!("{key}\n")).unwrap();
    let n = json(&node_start(&r, start()).await.unwrap());
    assert_eq!(n["state"], "running", "{n}");
    assert_eq!(n["appKeyName"], J::Null);
    node_stop(&r, n["id"].as_u64().unwrap() as u32).unwrap();

    // a second node of the same network gets the key without the UI seeing it
    let second = node_init(&InitInput {
        dir: project.join("second").display().to_string(),
        app_key_from: Some(path.clone()),
        ..Default::default()
    })
    .unwrap();
    assert!(app_key_read(&second).unwrap() == key);
    let _ = std::fs::remove_dir_all(&project);
}
