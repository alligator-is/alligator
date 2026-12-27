//! `alligator dev` (PLANUNG PN1) with two services that need no packages: started with their
//! settings, output with the name in front, built and started again after a change.
//! With the real templates: `interop/new.ts`.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{Receiver, channel};
use std::time::{Duration, Instant};

struct Project {
    dir: PathBuf,
    child: Option<Child>,
}

impl Drop for Project {
    fn drop(&mut self) {
        if let Some(c) = &mut self.child {
            let _ = c.kill();
            let _ = c.wait();
        }
        for _ in 0..50 {
            if std::fs::remove_dir_all(&self.dir).is_ok() {
                break;
            }
            // the services end just after `alligator` on Windows
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

fn write(dir: &Path, file: &str, text: &str) {
    let p = dir.join(file);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, text).unwrap();
}

fn main_ts(says: &str) -> String {
    format!(
        "console.log({says:?}, process.argv[2]!.replaceAll(\"\\\\\", \"/\").split(\"/\").slice(-3).join(\"/\"))
process.on(\"SIGTERM\", () => {{
	console.log(\"bye\")
	process.exit(0)
}})
setInterval(() => {{}}, 1000)
"
    )
}

fn project() -> Project {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let dir = std::env::temp_dir().join(format!("al-dev-{}", hex::encode(b)));
    write(&dir, "project.json", "{\"v\": 1, \"name\": \"my-stack\"}\n");
    for s in ["one", "three"] {
        write(
            &dir,
            &format!("services/{s}/package.json"),
            "{\"type\": \"module\"}\n",
        );
        write(&dir, &format!("services/{s}/main.ts"), &main_ts("v1"));
        write(&dir, &format!("networks/dev/{s}/node.json"), "{}\n");
    }
    Project { dir, child: None }
}

fn dev(p: &Project, args: &[&str]) -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_alligator"));
    c.arg("dev")
        .args(args)
        .current_dir(&p.dir)
        .env("ALLIGATOR_LANG", "en")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    c
}

/// Waits for all these lines, in any order; other lines may come in between.
fn wait_for(rx: &Receiver<String>, want: &[&str]) {
    let mut left: Vec<&str> = want.to_vec();
    let mut seen = Vec::new();
    let until = Instant::now() + Duration::from_secs(40);
    while !left.is_empty() {
        let wait = until.saturating_duration_since(Instant::now());
        let Ok(l) = rx.recv_timeout(wait) else {
            panic!("missing {left:?}, seen {seen:#?}");
        };
        left.retain(|w| *w != l);
        seen.push(l);
    }
}

#[test]
fn starts_and_restarts_all_services() {
    let mut p = project();
    let mut c = dev(&p, &[]).spawn().unwrap();
    let (tx, rx) = channel();
    let out = BufReader::new(c.stdout.take().unwrap());
    std::thread::spawn(move || {
        for l in out.lines().map_while(Result::ok) {
            let _ = tx.send(l);
        }
    });
    p.child = Some(c);
    wait_for(
        &rx,
        &[
            "one   | building (TypeScript) …",
            "one   | npm install …",
            "one   | v1 dev/one/node.json",
            "three | v1 dev/three/node.json",
        ],
    );
    // code, settings, a program that ends by itself
    write(&p.dir, "services/one/main.ts", &main_ts("second"));
    wait_for(
        &rx,
        &[
            "one   | changed, building again …",
            "one   | second dev/one/node.json",
        ],
    );
    write(&p.dir, "networks/dev/three/node.json", "{\"v\": 1}\n");
    wait_for(&rx, &["three | v1 dev/three/node.json"]);
    write(&p.dir, "services/three/main.ts", "process.exit(3)\n");
    wait_for(
        &rx,
        &["three | ended with 3; starts again after the next change"],
    );
    #[cfg(unix)]
    {
        let mut c = p.child.take().unwrap();
        let pid = c.id().to_string();
        assert!(
            Command::new("kill")
                .args(["-TERM", &pid])
                .status()
                .unwrap()
                .success()
        );
        wait_for(&rx, &["one   | bye"]);
        assert_eq!(c.wait().unwrap().code(), Some(0));
    }
}

/// A service that came with Git gets its settings in the own network `dev`, and a permission of
/// `project.json` without a token here is named (PLANUNG SA4).
#[test]
fn a_service_of_somebody_else_gets_its_settings() {
    let mut p = project();
    std::fs::remove_dir_all(&p.dir).unwrap();
    std::fs::create_dir_all(&p.dir).unwrap();
    let home = p.dir.join("home");
    let ran = Command::new(env!("CARGO_BIN_EXE_alligator"))
        .args(["new", "project", "stack"])
        .current_dir(&p.dir)
        .env("ALLIGATOR_HOME", &home)
        .env("ALLIGATOR_PASSPHRASE", "richtig-lange-passphrase")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(ran.status.success(), "{ran:?}");
    let stack = p.dir.join("stack");
    let allow = "{\"v\": 1, \"name\": \"stack\", \"allow\": {\"one\": [\"three\"]}}\n";
    write(&stack, "project.json", allow);
    for s in ["one", "three"] {
        let package = format!("services/{s}/package.json");
        write(&stack, &package, "{\"type\": \"module\"}\n");
        write(&stack, &format!("services/{s}/main.ts"), &main_ts("v1"));
    }
    let mut c = dev(&p, &[]).current_dir(&stack).spawn().unwrap();
    let (tx, rx) = channel();
    for out in [
        Box::new(c.stdout.take().unwrap()) as Box<dyn std::io::Read + Send>,
        Box::new(c.stderr.take().unwrap()),
    ] {
        let tx = tx.clone();
        std::thread::spawn(move || {
            for l in BufReader::new(out).lines().map_while(Result::ok) {
                let _ = tx.send(l);
            }
        });
    }
    p.child = Some(c);
    wait_for(
        &rx,
        &[
            "one: new settings in networks/dev/one",
            "three: new settings in networks/dev/three",
            "allowed according to project.json, but a valid token is missing here:",
            "  alligator allow one three",
            "one   | v1 dev/one/node.json",
            "three | v1 dev/three/node.json",
        ],
    );
    let port = |s: &str| {
        let t = std::fs::read_to_string(stack.join(format!("networks/dev/{s}/node.json"))).unwrap();
        assert!(!stack.join(format!("networks/dev/{s}/node.seed")).exists());
        t.split("/tcp/").nth(1).unwrap()[..4].to_string()
    };
    assert_eq!((port("one"), port("three")), ("4100".into(), "4101".into()));
}

#[test]
fn says_what_is_missing() {
    let p = project();
    write(&p.dir, "services/empty/readme.txt", "");
    write(&p.dir, "services/new/go.mod", "module x\n");
    let error = |args: &[&str]| {
        let o = dev(&p, args).output().unwrap();
        assert_eq!(o.status.code(), Some(1), "{args:?}");
        let err = String::from_utf8_lossy(&o.stderr).replace('\\', "/");
        err.lines().last().unwrap_or("").to_string()
    };
    for (args, want) in [
        (
            &["empty"][..],
            "Cargo.toml, package.json or go.mod is missing",
        ),
        (&["new"], "the settings are missing"),
        (&["--network", "prod"], "alligator new network"),
    ] {
        let e = error(args);
        assert!(e.contains(want), "{args:?}: {e}");
    }
    // after `git clone`: the network dev is not in Git (PLANUNG SA4)
    std::fs::remove_dir_all(p.dir.join("networks")).unwrap();
    let e = error(&[]);
    assert!(
        e.contains("Create it with alligator new network dev"),
        "{e}"
    );
    std::fs::remove_file(p.dir.join("project.json")).unwrap();
    assert!(error(&[]).contains("no project here"));
}
