//! Configuration against vectors/config.json (PLANUNG 3.2).

use alligator::*;
use serde_json::Value as J;

fn vectors() -> J {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec/vectors/config.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

#[test]
fn node_json_per_the_vectors() {
    for c in vectors()["node"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let input: J = match c["json"].as_str() {
            Some(t) => serde_json::from_str(t).unwrap(),
            None => c["input"].clone(),
        };
        match (check_node_config(&input), c.get("issues")) {
            (Err(issues), Some(want)) => {
                let got: Vec<J> = issues
                    .iter()
                    .map(|x| serde_json::json!([x.path, x.code]))
                    .collect();
                assert_eq!(&J::Array(got), want, "{name}");
            }
            (Ok(cfg), None) => assert_eq!(cfg.to_json(), c["config"], "{name}"),
            (r, _) => panic!("{name}: {r:?}"),
        }
    }
}

#[test]
fn app_key_file_per_the_vectors() {
    let dir = std::env::temp_dir().join(format!("alligator-appkey-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("net")).unwrap();
    let (path, file, seed) = (
        dir.join("node.json"),
        dir.join("net").join("app.key"),
        dir.join("node.seed"),
    );
    let text = r#"{"v": 1, "seed": "node.seed", "appKeyFile": "net/app.key"}"#;
    std::fs::write(&path, text).unwrap();
    std::fs::write(&seed, "07".repeat(32)).unwrap();
    for c in vectors()["appKeyFile"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        if c["missing"] == true {
            let _ = std::fs::remove_file(&file);
        } else if let Some(h) = c["hex"].as_str() {
            let b: Vec<u8> = (0..h.len() / 2)
                .map(|i| u8::from_str_radix(&h[2 * i..2 * i + 2], 16).unwrap())
                .collect();
            std::fs::write(&file, b).unwrap();
        } else {
            std::fs::write(&file, c["text"].as_str().unwrap()).unwrap();
        }
        match load_node_config(&path) {
            Ok(n) => {
                assert_eq!(c["key"], n.config.app_key.as_str(), "{name}");
                let f = n.config.app_key_file.as_deref();
                assert_eq!(f, Some("net/app.key"), "{name}");
            }
            Err(e) => {
                let x = &e.issues[0];
                assert_eq!(
                    (e.issues.len(), &c["issue"]),
                    (1, &serde_json::json!([x.path, x.code])),
                    "{name}"
                );
            }
        }
    }
    // a start creates a missing seed, but never an app key: the first would be a new network
    std::fs::remove_file(&seed).unwrap();
    let _ = std::fs::remove_file(&file);
    let e = load_node_config_with(&path, true).unwrap_err();
    assert_eq!(
        (e.issues.len(), e.issues[0].path.as_str()),
        (1, "appKeyFile")
    );
    assert!(!file.exists() && !seed.exists());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn access_datalog_per_the_vectors() {
    for c in vectors()["access"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let r = parse_access(c["input"].as_str().unwrap());
        match c["error_line"].as_u64() {
            Some(line) => assert_eq!(r.map_err(|e| e.line as u64).err(), Some(line), "{name}"),
            None => {
                let facts = r.unwrap();
                let got: Vec<J> = facts
                    .iter()
                    .map(|f| serde_json::json!([f.kind, f.group, f.value]))
                    .collect();
                assert_eq!(J::Array(got), c["facts"], "{name}");
                assert_eq!(access_code(&facts), c["code"].as_str().unwrap(), "{name}");
            }
        }
    }
}

#[test]
fn load_from_the_file_system() {
    let dir = std::env::temp_dir().join(format!("alligator-config-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let w = |n: &str, s: &str| std::fs::write(dir.join(n), s).unwrap();
    w("node.seed", &format!("{}\n", "07".repeat(32)));
    w("access.datalog", r#"group_prefix("admins", "contacts.");"#);
    w(
        "node.json",
        r#"{"v": 1, "seed": "node.seed", "appKey": "net", "access": "access.datalog"}"#,
    );
    let n = load_node_config(&dir.join("node.json")).unwrap();
    assert_eq!(n.seed, [7; 32]);
    assert_eq!(n.access.len(), 1);
    assert_eq!(limit(&n.config.limits, "datalogTimeMs"), 5);
    let text = format!("{n:?}");
    assert!(
        !text.contains("7, 7") && !text.contains("\"net\""),
        "{text}"
    );
    w("node.seed", "too short");
    w("access.datalog", r#"right("x");"#);
    let e = load_node_config(&dir.join("node.json")).unwrap_err();
    let paths: Vec<&str> = e.issues.iter().map(|x| x.path.as_str()).collect();
    assert_eq!(paths, ["seed", "access"]);
    assert!(e.to_string().contains("line 1"));
    w("node.json", r#"{"v": 1} {}"#);
    let e = load_node_config(&dir.join("node.json")).unwrap_err();
    assert_eq!(e.issues[0].code, "format");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// Same as in js/src/run.test.ts: a second process with the same key (SPEC 11.1).
#[tokio::test(flavor = "multi_thread")]
async fn run_node_twice_says_why() {
    use alligator::run::{RunOptions, run_node, stop_node};
    let dir = std::env::temp_dir().join(format!("alligator-twice-{}", std::process::id()));
    let write = |name: &str, local: &str| {
        let d = dir.join(name);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("node.seed"), format!("{}\n", "07".repeat(32))).unwrap();
        let cfg = format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "twice-rust", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false{local}}}"#
        );
        std::fs::write(d.join("node.json"), cfg).unwrap();
        d.join("node.json")
    };
    let (a, b) = (write("a", ""), write("b", r#", "local": false"#));
    let first = run_node(&a, RunOptions::default()).await.unwrap();
    let e = run_node(&a, RunOptions::default()).await.err().unwrap();
    assert!(e.contains("Is this node already running?"), "{e}");
    let second = run_node(&b, RunOptions::default()).await.unwrap();
    assert_eq!(second.peer, first.peer);
    stop_node(&second).await;
    stop_node(&first).await;
    std::fs::remove_dir_all(&dir).unwrap();
}

/// Same as in js/src/local.test.ts: a path that does not fit into a Unix socket address says so
/// (PLANUNG CI16).
#[tokio::test]
async fn local_path_too_long() {
    assert_eq!(
        ["windows", "linux", "macos"].map(alligator::local::socket_path_max),
        [0, 107, 103]
    );
    if cfg!(windows) {
        return;
    }
    let base = std::env::temp_dir().join(format!("alg-long-{}", std::process::id()));
    let dir = base.join("n".repeat(110));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("node.seed"), format!("{}\n", "07".repeat(32))).unwrap();
    let cfg = r#"{"v": 1, "seed": "node.seed", "appKey": "long-rust", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false}"#;
    std::fs::write(dir.join("node.json"), cfg).unwrap();
    let r = alligator::run::run_node(&dir.join("node.json"), Default::default()).await;
    std::fs::remove_dir_all(&base).unwrap();
    let e = r.err().unwrap();
    assert!(e.contains("the path is too long"), "{e}");
}

/// Same as in js/src/run.test.ts: a missing seed file is created at the first start, and only then.
#[tokio::test(flavor = "multi_thread")]
async fn run_node_creates_a_missing_seed() {
    use alligator::run::{RunOptions, run_node, stop_node};
    let dir = std::env::temp_dir().join(format!("alligator-newkey-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (path, seed) = (dir.join("node.json"), dir.join("node.seed"));
    let write = |access: &str| {
        let cfg = format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false{access}}}"#
        );
        std::fs::write(&path, cfg).unwrap();
    };
    // any other error: nothing is created
    write(r#", "access": "access.datalog""#);
    let e = run_node(&path, RunOptions::default()).await.err().unwrap();
    assert!(e.contains("access.datalog not readable"), "{e}");
    assert!(!seed.exists());
    write("");
    let first = run_node(&path, RunOptions::default()).await.unwrap();
    stop_node(&first).await;
    assert!(first.new_key);
    let text = std::fs::read_to_string(&seed).unwrap();
    assert_eq!(text.len(), 65);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&seed).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    let second = run_node(&path, RunOptions::default()).await.unwrap();
    stop_node(&second).await;
    assert!(!second.new_key);
    assert_eq!(second.peer, first.peer, "the same key after a restart");
    assert!(!first.seed_readable && !second.seed_readable);
    // other users may read it: the node says so
    #[cfg(unix)]
    for (mode, want) in [(0o644, true), (0o640, true), (0o600, false)] {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&seed, std::fs::Permissions::from_mode(mode)).unwrap();
        let n = run_node(&path, RunOptions::default()).await.unwrap();
        stop_node(&n).await;
        assert_eq!(n.seed_readable, want, "{mode:o}");
    }
    // a broken seed file is an error and stays
    std::fs::write(&seed, "too short").unwrap();
    let e = run_node(&path, RunOptions::default()).await.err().unwrap();
    assert!(e.contains("64 hex characters"), "{e}");
    assert_eq!(std::fs::read_to_string(&seed).unwrap(), "too short");
    std::fs::remove_dir_all(&dir).unwrap();
}
