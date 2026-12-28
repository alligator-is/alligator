//! `alligator new app` (PLANUNG PN1, step 5): files, names and errors. That the created apps
//! build, pass their tests and talk to a service: `interop/new-app.ts`.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::json;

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
    let d = std::env::temp_dir().join(format!("al-new-app-{}", hex::encode(b)));
    std::fs::create_dir_all(d.join("work")).unwrap();
    Dir(d)
}

/// Runs a command (arguments separated by one space); exit code, stdout and stderr.
fn run(d: &Dir, cwd: &str, args: &str) -> (i32, String, String) {
    let o = Command::new(env!("CARGO_BIN_EXE_alligator"))
        .args(args.split(' '))
        .current_dir(d.0.join("work").join(cwd))
        .env("ALLIGATOR_HOME", d.0.join("home"))
        .env("ALLIGATOR_PASSPHRASE", "richtig-lange-passphrase")
        .env("ALLIGATOR_LANG", "en")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let s = |b: &[u8]| String::from_utf8_lossy(b).replace("\r\n", "\n");
    (o.status.code().unwrap_or(-1), s(&o.stdout), s(&o.stderr))
}

fn ok(d: &Dir, cwd: &str, args: &str) -> String {
    let (code, out, err) = run(d, cwd, args);
    assert_eq!(code, 0, "{args}: {err}");
    out
}

/// The last line on stderr of a command that must fail.
fn error(d: &Dir, cwd: &str, args: &str) -> String {
    let (code, out, err) = run(d, cwd, args);
    assert_eq!(code, 1, "{args}: {out}");
    err.lines().last().unwrap_or("").to_string()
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

const APPS: [(&str, &str, &[&str]); 3] = [
    (
        "rust",
        "src/main.rs",
        &[
            "Cargo.toml",
            "README.md",
            "src/app.rs",
            "src/main.rs",
            "src/methods.rs",
            "src/tests.rs",
        ],
    ),
    (
        "ts",
        "main.ts",
        &[
            "README.md",
            "app.test.ts",
            "app.ts",
            "main.ts",
            "methods.ts",
            "package.json",
            "tsconfig.json",
        ],
    ),
    (
        "go",
        "main.go",
        &[
            "README.md",
            "app.go",
            "app_test.go",
            "go.mod",
            "main.go",
            "methods.go",
        ],
    ),
];

#[test]
fn apps_in_a_project() {
    let d = temp_dir();
    ok(&d, "", "new project my-stack");
    ok(&d, "my-stack", "new service splat --lang go");
    ok(&d, "my-stack", "new service greeter --lang ts");
    let p = d.0.join("work/my-stack");
    let settings = files(&p.join("networks"));
    for (lang, main, want) in APPS {
        let name = format!("shop-{lang}");
        let out = ok(&d, "my-stack", &format!("new app {name} --lang {lang}"));
        let dir = p.join("apps").join(&name);
        assert_eq!(files(&dir), want, "{lang}");
        // the first service of the project is the one it calls
        let read = |f: &str| std::fs::read_to_string(dir.join(f)).unwrap();
        assert!(read(main).contains("\"greeter.hello\""), "{lang}");
        assert!(out.contains("--node networks/dev/greeter"), "{out}");
        assert!(out.contains("\n  alligator dev\n"), "{out}");
        assert!(read("README.md").contains(&format!("`{name}.show`")));
        for f in want {
            let t = read(f);
            for x in ["my-app", "my-service", "ALLIGATOR:", "\"*\""] {
                assert!(!t.contains(x), "{lang}/{f}: {x}");
            }
        }
    }
    assert_eq!(files(&p.join("networks")), settings, "no settings");
    // `alligator dev` starts it with an invitation of this service
    let noted = std::fs::read_to_string(p.join("project.json")).unwrap();
    let noted: serde_json::Value = serde_json::from_str(&noted).unwrap();
    let all = json!({"shop-rust": "greeter", "shop-ts": "greeter", "shop-go": "greeter"});
    assert_eq!(noted["apps"], all);
    assert!(p.join(".cargo/config.toml").is_file(), "one target folder");

    // a name belongs to one service or one app
    let e = error(&d, "my-stack", "new app greeter --lang go");
    assert!(e.contains("already exists"), "{e}");
    let e = error(&d, "my-stack", "new app shop-ts --lang go");
    assert!(e.contains("already exists"), "{e}");
    let e = error(&d, "my-stack", "new service shop-ts --lang go");
    assert!(e.contains("already exists"), "{e}");
    for (cwd, line) in [
        ("my-stack", "dev shop-ts --network prod"),
        ("my-stack", "run shop-ts"),
        ("my-stack", "run apps/shop-ts"),
        ("my-stack/apps/shop-ts", "run"),
    ] {
        let e = error(&d, cwd, line);
        assert!(e.contains("shop-ts is an app"), "{cwd}: {line}: {e}");
    }
}

#[test]
fn an_app_without_a_project() {
    let d = temp_dir();
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let out = ok(
        &d,
        "",
        &format!("new app shop --lang ts --lib {}", repo.display()),
    );
    assert!(out.contains("in the folder shop;"), "{out}");
    let dir = d.0.join("work/shop");
    let read = |f: &str| std::fs::read_to_string(dir.join(f)).unwrap();
    assert!(read("package.json").contains("\"alligator\": \"file:"));
    assert!(read("package.json").contains("\"start\": \"node main.ts\""));
    assert!(read("main.ts").contains("\"images.hello\""));
    assert!(read(".gitignore").contains("*.seed"));
    assert!(!d.0.join("home").exists(), "no root needed");
    // German: the README in the language of the output
    ok(&d, "", "new app laden --lang go --lang de");
    let t = std::fs::read_to_string(d.0.join("work/laden/README.md")).unwrap();
    assert!(
        t.contains("## Starten") && t.contains("go run . --data"),
        "{t}"
    );
}

#[test]
fn errors_create_nothing() {
    let d = temp_dir();
    for (args, want) in [
        ("new app", "exactly one name"),
        ("new app Shop --lang go", "Try: shop"),
        ("new app shop", "programming language missing"),
        ("new app shop --lang python", "“python”"),
        ("new app shop --lang go --lib .", "--lib: "),
        (
            "new app shop --lang go --app-key k",
            "--app-key does not work",
        ),
        (
            "new app shop --lang go --classic",
            "--classic does not work",
        ),
    ] {
        let e = error(&d, "", args);
        assert!(e.contains(want), "{args}: {e}");
    }
    assert_eq!(files(&d.0.join("work")), Vec::<String>::new());
    assert!(!d.0.join("work/shop").exists());
}
