//! `alligator new project|network|service` (PLANUNG PN1): files, ports, roots and errors.
//! That the created services build, pass their tests and answer calls: `interop/new.ts`.

mod common;

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use alligator::config::load_node_config;
use alligator::roots::parse_root_id_text;
use serde_json::Value as J;

const PASS: &str = "richtig-lange-passphrase";

/// A temporary folder with `work/` (working directory) and `home/` (roots).
struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp_dir() -> Dir {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let d = common::base().join(format!("al-new-{}", hex::encode(b)));
    std::fs::create_dir_all(d.join("work")).unwrap();
    Dir(d)
}

fn alligator(d: &Dir, cwd: &str, pass: &str, args: &[&str]) -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_alligator"));
    c.args(args)
        .current_dir(d.0.join("work").join(cwd))
        .env("ALLIGATOR_HOME", d.0.join("home"))
        .env("ALLIGATOR_PASSPHRASE", pass)
        .env("ALLIGATOR_LANG", "en")
        .stdin(Stdio::null());
    c
}

/// Runs a command; exit code, stdout and stderr.
fn run(d: &Dir, cwd: &str, args: &[&str]) -> (i32, String, String) {
    let o = alligator(d, cwd, PASS, args).output().unwrap();
    let s = |b: &[u8]| String::from_utf8_lossy(b).replace("\r\n", "\n");
    (o.status.code().unwrap_or(-1), s(&o.stdout), s(&o.stderr))
}

fn ok(d: &Dir, cwd: &str, args: &[&str]) -> String {
    let (code, out, err) = run(d, cwd, args);
    assert_eq!(code, 0, "{args:?}: {err}");
    out
}

/// The last line on stderr of a command that must fail.
fn error(d: &Dir, cwd: &str, args: &[&str]) -> String {
    let (code, out, err) = run(d, cwd, args);
    assert_eq!(code, 1, "{args:?}: {out}");
    err.lines().last().unwrap_or("").to_string()
}

fn json(p: &Path) -> J {
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

/// All files below `dir`, relative, with `/`, sorted.
fn files(dir: &Path) -> Vec<String> {
    fn walk(base: &Path, dir: &Path, out: &mut Vec<String>) {
        for e in std::fs::read_dir(dir).unwrap() {
            let p = e.unwrap().path();
            if p.is_dir() {
                walk(base, &p, out);
            } else {
                let r = p.strip_prefix(base).unwrap();
                out.push(r.display().to_string().replace('\\', "/"));
            }
        }
    }
    let mut v = Vec::new();
    walk(dir, dir, &mut v);
    v.sort();
    v
}

fn listen(node_json: &Path) -> Vec<String> {
    serde_json::from_value(json(node_json)["listen"].clone()).unwrap()
}

#[test]
fn project_with_services_and_networks() {
    let d = temp_dir();
    let out = ok(&d, "", &["new", "project", "my-stack"]);
    assert!(out.starts_with("Project my-stack created"), "{out}");
    let p = d.0.join("work/my-stack");
    assert_eq!(
        files(&p),
        [
            ".gitignore",
            "README.md",
            "networks/dev/app.key",
            "networks/dev/net.json",
            "project.json"
        ]
    );
    assert!(p.join("services").is_dir() && p.join("apps").is_dir());
    // the root is outside, encrypted; the project knows only its ID
    let id = std::fs::read_to_string(d.0.join("home/my-stack-dev.root.id")).unwrap();
    let dev = json(&p.join("networks/dev/net.json"));
    assert_eq!(dev["roots"][0], id.trim());
    assert!(parse_root_id_text(id.trim()).is_some());
    assert_eq!(dev["profile"], "pq");
    assert!(dev.get("appKey").is_none(), "it is in app.key");

    // from a folder inside the project as well
    ok(
        &d,
        "my-stack",
        &["new", "service", "images", "--lang", "rust"],
    );
    ok(
        &d,
        "my-stack/services",
        &["new", "service", "splat", "--lang=go"],
    );
    let out = ok(
        &d,
        "my-stack",
        &["new", "service", "text", "--lang", "ts", "--lang", "en"],
    );
    assert!(
        out.contains("alligator dev") && out.contains("text.hello"),
        "{out}"
    );
    let (_, out, _) = run(
        &d,
        "my-stack",
        &["new", "network", "prod", "--app-key", "all"],
    );
    assert_eq!(
        out,
        "Network prod created: networks/prod\nservices in it: images, splat, text\n"
    );
    // a service after the second network gets its settings in both
    ok(
        &d,
        "my-stack",
        &["new", "service", "late", "--lang", "golang"],
    );
    for (i, s) in ["images", "splat", "text", "late"].iter().enumerate() {
        let port = 4100 + i;
        for (net, ip) in [("dev", "127.0.0.1"), ("prod", "0.0.0.0")] {
            let dir = p.join("networks").join(net).join(s);
            // Node.js has no QUIC (PLANUNG QU4n)
            let mut want = vec![format!("/ip4/{ip}/tcp/{port}")];
            if *s != "text" {
                want.push(format!("/ip4/{ip}/udp/{port}/quic-v1"));
            }
            assert_eq!(listen(&dir.join("node.json")), want, "{net}/{s}");
            // no key: the node creates it; otherwise the settings are complete
            let e = load_node_config(&dir.join("node.json")).unwrap_err();
            let paths: Vec<&str> = e.issues.iter().map(|x| x.path.as_str()).collect();
            assert_eq!(paths, ["seed"], "{e}");
            std::fs::write(dir.join("node.seed"), "07".repeat(32)).unwrap();
            let n = load_node_config(&dir.join("node.json")).unwrap();
            assert_eq!(n.access.len(), 1);
            assert_eq!(
                (n.access[0].group.as_str(), n.access[0].value.clone()),
                ("users", format!("{s}."))
            );
            assert_eq!(n.roots.len(), 1);
            std::fs::remove_file(dir.join("node.seed")).unwrap();
        }
        let docker = p.join("services").join(s).join("Dockerfile");
        let docker = std::fs::read_to_string(docker).unwrap();
        let expose = match *s {
            "text" => format!("\nEXPOSE {port}\n"),
            _ => format!("\nEXPOSE {port} {port}/udp\n"),
        };
        assert!(docker.contains(&expose), "{docker}");
    }
    let prod = json(&p.join("networks/prod/net.json"));
    assert_ne!(prod["roots"], dev["roots"], "a root of its own");
    // nothing of the templates is left, nothing secret is there
    for f in files(&p) {
        let t = std::fs::read_to_string(p.join(&f)).unwrap();
        for x in ["my-service", "ALLIGATOR:", "NODE/", "\"*\""] {
            assert!(!t.contains(x), "{f}: {x}");
        }
        assert!(!f.ends_with(".seed") && !f.ends_with(".root"), "{f}");
    }
}

#[test]
fn package_files_name_the_library() {
    let d = temp_dir();
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let lib = repo.display().to_string();
    let read = |f: &str| std::fs::read_to_string(d.0.join("work").join(f)).unwrap();
    // a pre-release is asked for exactly, a release also in its later versions
    let version = env!("CARGO_PKG_VERSION");
    let sign = |exactly| {
        if version.contains('-') { exactly } else { "^" }
    };
    let rust = format!("version = \"{}{version}\"", sign("="));
    let ts = format!("\"alligator\": \"{}{version}\"", sign(""));
    for (lang, file, own, published) in [
        ("rust", "Cargo.toml", "path = ", rust.as_str()),
        ("ts", "package.json", "\"file:", ts.as_str()),
        ("go", "go.mod", "replace alligator.is/go => ", "go 1.27"),
    ] {
        let (a, b) = (format!("{lang}-a"), format!("{lang}-b"));
        ok(
            &d,
            "",
            &["new", "service", &a, "--lang", lang, "--lib", &lib],
        );
        ok(&d, "", &["new", "service", &b, "--lang", lang]);
        assert!(read(&format!("{a}/{file}")).contains(own), "{lang}");
        let t = read(&format!("{b}/{file}"));
        assert!(t.contains(published) && !t.contains(own), "{lang}: {t}");
    }
    let j = json(&d.0.join("work/ts-b/package.json"));
    assert_eq!(j["scripts"]["start"], "node main.ts node/node.json");
}

#[test]
fn service_without_a_project() {
    let d = temp_dir();
    let args = [
        "new",
        "service",
        "images",
        "--lang",
        "ts",
        "--app-key",
        "media",
    ];
    let out = ok(&d, "", &args);
    assert!(out.contains("--node images/node"), "{out}");
    let dir = d.0.join("work/images");
    let j = json(&dir.join("node/node.json"));
    assert_eq!(j["appKeyFile"], "app.key");
    let key = std::fs::read_to_string(dir.join("node/app.key")).unwrap();
    assert_eq!(key, "media\n");
    // Node.js has no QUIC (PLANUNG QU4n)
    assert_eq!(j["listen"], serde_json::json!(["/ip4/0.0.0.0/tcp/4100"]));
    assert_eq!(j["invite"]["groups"][0], "users");
    let ignore = std::fs::read_to_string(dir.join(".gitignore")).unwrap();
    assert!(ignore.contains("\n/node/held/\n") && ignore.contains("*.seed"));
    ignored(
        &dir,
        &[
            "node/node.seed",
            "node/held/a",
            "node/dht.cache",
            "node/mainline.cache",
            "node/tls.key",
            "node/app.key",
            "node/renewals.key",
            "node/renewals.todo",
            ".env",
            "bin/x",
        ],
        &[
            "node/node.json",
            "node/access.datalog",
            "src/bin/x.rs",
            "tokens/a.ts",
        ],
    );
    assert!(!d.0.join("home").exists(), "no root needed");
}

/// Asks Git itself which files the `.gitignore` in `dir` keeps out.
fn ignored(dir: &Path, out: &[&str], stay: &[&str]) {
    let git = |args: &[&str]| {
        let o = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        o.status.success()
    };
    assert!(git(&["init", "-q"]));
    let hit = |f: &str| git(&["check-ignore", "-q", "--no-index", f]);
    for f in out {
        assert!(hit(f), "{f} would go into Git");
    }
    for f in stay {
        assert!(!hit(f), "{f} would be missing in Git");
    }
}

#[test]
fn gitignore_of_a_project() {
    let d = temp_dir();
    ok(&d, "", &["new", "project", "my-stack"]);
    ignored(
        &d.0.join("work/my-stack"),
        &[
            // the network dev is one of its own on each computer (PLANUNG SA4)
            "networks/dev/net.json",
            "networks/dev/greeter/node.json",
            "networks/prod/greeter/node.seed",
            "networks/prod/greeter/audit/1.log",
            "networks/prod/greeter/held/a",
            "networks/prod/greeter/dht.cache",
            "networks/prod/greeter/mainline.cache",
            "networks/prod/renewals.key",
            "networks/prod/greeter/renewals.todo",
            "networks/prod/greeter/tls/server.key",
            "admin.target.json",
            "greeter.token",
            "x.root",
            "services/greeter/.env",
            "services/greeter/.env.local",
            "services/greeter/dist/main.js",
            "services/greeter/bin/greeter",
            "apps/shop/dist/x.js",
            "services/greeter/node_modules/a/b.js",
            "target/dev/greeter",
        ],
        &[
            "project.json",
            ".cargo/config.toml",
            "networks/prod/net.json",
            "networks/prod/greeter/node.json",
            "networks/prod/greeter/access.datalog",
            "services/greeter/.env.example",
            "services/greeter/src/bin/tool.rs",
            "services/greeter/tokens/list.ts",
            "services/greeter/package-lock.json",
        ],
    );
}

#[test]
fn errors_change_nothing() {
    let d = temp_dir();
    let e = error(&d, "", &["new", "project", "meinstäck"]);
    assert!(e.ends_with("Try: meinstaeck"), "{e}");
    let e = error(&d, "", &["new", "project", "1a"]);
    assert!(e.contains("a letter first"), "{e}");
    let e = error(&d, "", &["new", "project"]);
    assert!(e.contains("exactly one name"), "{e}");
    let e = error(&d, "", &["new", "network", "prod"]);
    assert!(e.contains("no project here"), "{e}");
    let e = error(&d, "", &["new", "service", "x"]);
    assert!(e.contains("programming language missing"), "{e}");
    let e = error(&d, "", &["new", "service", "x", "--lang", "python"]);
    assert!(e.contains("“python”"), "{e}");
    let e = error(
        &d,
        "",
        &["new", "service", "x", "--lang", "go", "--lib", "."],
    );
    assert!(e.contains("--lib: "), "{e}");
    // a short passphrase: no project
    let o = alligator(&d, "", "short", &["new", "project", "a"]);
    let o = { o }.output().unwrap();
    assert_eq!(o.status.code(), Some(1));
    assert_eq!(files(&d.0.join("work")), Vec::<String>::new());
    assert!(!d.0.join("work/a").exists());

    ok(&d, "", &["new", "project", "a"]);
    let e = error(&d, "", &["new", "project", "a"]);
    assert!(e.contains("already exists"), "{e}");
    let e = error(&d, "a/services", &["new", "project", "b"]);
    assert!(e.contains("already a project here"), "{e}");
    let e = error(&d, "a", &["new", "network", "dev"]);
    assert!(e.contains("already exists"), "{e}");
    let e = error(
        &d,
        "a",
        &["new", "service", "x", "--lang", "go", "--app-key", "k"],
    );
    assert!(e.contains("app.key"), "{e}");
    ok(&d, "a", &["new", "service", "x", "--lang", "go"]);
    let e = error(&d, "a", &["new", "service", "x", "--lang", "ts"]);
    assert!(e.contains("already exists"), "{e}");
    // the root of a deleted project is kept, never overwritten; --root uses it again
    std::fs::rename(d.0.join("work/a"), d.0.join("work/old")).unwrap();
    let before = std::fs::read(d.0.join("home/a-dev.root")).unwrap();
    let e = error(&d, "", &["new", "project", "a"]);
    assert!(
        e.contains("there is already a root") && e.contains("--root"),
        "{e}"
    );
    let id = d.0.join("home/a-dev.root.id").display().to_string();
    ok(&d, "", &["new", "project", "a", "--root", &id]);
    assert_eq!(std::fs::read(d.0.join("home/a-dev.root")).unwrap(), before);
    let roots =
        |p: &str| json(&d.0.join("work").join(p).join("networks/dev/net.json"))["roots"].clone();
    assert_eq!(roots("a"), roots("old"));
    let e = error(&d, "a", &["new", "network", "prod", "--root", "nonsense"]);
    assert!(e.contains("roots[0]"), "{e}");
    assert!(!d.0.join("work/a/networks/prod").exists());
}

#[test]
fn run_says_when_the_key_is_new() {
    let d = temp_dir();
    ok(&d, "", &["new", "service", "images", "--lang", "go"]);
    let node = d.0.join("work/images/node/node.json");
    let t = std::fs::read_to_string(&node).unwrap();
    std::fs::write(&node, t.replace("0.0.0.0/tcp/4100", "127.0.0.1/tcp/0")).unwrap();
    let start = || {
        let mut c = alligator(&d, "", PASS, &["run", "images/node/node.json"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut first = String::new();
        let mut out = BufReader::new(c.stdout.take().unwrap());
        out.read_line(&mut first).unwrap();
        // the line on stderr comes before the addresses
        let mut second = String::new();
        out.read_line(&mut second).unwrap();
        c.kill().unwrap();
        let o = c.wait_with_output().unwrap();
        (first, String::from_utf8_lossy(&o.stderr).into_owned())
    };
    let (first, err) = start();
    assert!(first.starts_with("node running: b"), "{first}{err}");
    assert!(err.contains("new key created"), "{err}");
    let (second, err) = start();
    assert_eq!(second, first, "the same peer ID");
    assert!(!err.contains("new key"), "{err}");
}
