//! `alligator run <service>` (PLANUNG PN14) with services that need no packages: which one is
//! meant, what its program gets, and that output and exit code are those of the program.
//! With the real templates in all three languages: `interop/new.ts`.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn write(dir: &Path, file: &str, text: &str) {
    let p = dir.join(file);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, text).unwrap();
}

/// Prints the end of the path of node.json, the other arguments and a variable; ends with the
/// number after `--exit`.
const MAIN: &str = r#"const [node, ...args] = process.argv.slice(2)
console.log(node!.replaceAll("\\", "/").split("/").slice(-4).join("/"))
console.log(JSON.stringify(args), process.env["SIZE"] ?? "-")
console.error("to stderr")
const i = args.indexOf("--exit")
if (i >= 0) process.exit(Number(args[i + 1]))
"#;

fn service(dir: &Path, at: &str) {
    write(
        dir,
        &format!("{at}/package.json"),
        "{\"type\": \"module\"}\n",
    );
    write(dir, &format!("{at}/main.ts"), MAIN);
}

/// A project with the services one and two in the networks dev and prod.
fn project() -> Dir {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let d = Dir(std::env::temp_dir().join(format!("al-run-{}", hex::encode(b))));
    let dir = &d.0;
    write(dir, "project.json", "{\"v\": 1, \"name\": \"my-stack\"}\n");
    for s in ["one", "two"] {
        service(dir, &format!("services/{s}"));
        for net in ["dev", "prod"] {
            write(dir, &format!("networks/{net}/{s}/node.json"), "{}\n");
        }
    }
    d
}

struct Out {
    code: i32,
    out: String,
    err: String,
}

impl Out {
    fn last_err(&self) -> &str {
        self.err.lines().last().unwrap_or("")
    }
}

fn alligator(cwd: &Path, args: &[&str]) -> Out {
    let o = Command::new(env!("CARGO_BIN_EXE_alligator"))
        .args(args)
        .current_dir(cwd)
        .env("ALLIGATOR_LANG", "en")
        .env("SIZE", "7")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let s = |b: &[u8]| String::from_utf8_lossy(b).replace("\r\n", "\n");
    Out {
        code: o.status.code().unwrap_or(-1),
        out: s(&o.stdout),
        err: s(&o.stderr),
    }
}

/// Runs `args` in `cwd`: exit code 0 and exactly these two lines on stdout.
fn runs(cwd: &Path, args: &[&str], node_json: &str, given: &str) {
    let r = alligator(cwd, args);
    assert_eq!(r.code, 0, "{args:?}: {}", r.err);
    assert_eq!(r.out, format!("{node_json}\n{given} 7\n"), "{args:?}");
    assert!(r.err.contains("to stderr"), "{args:?}: {}", r.err);
}

#[test]
fn a_service_of_the_project() {
    let d = project();
    let dir = &d.0;
    let dev = "networks/dev/one/node.json";
    runs(dir, &["run", "one"], dev, "[]");
    // the same service from its folder, by its path, from another folder
    runs(&dir.join("services/one"), &["run"], dev, "[]");
    runs(dir, &["run", "services/one"], dev, "[]");
    runs(&dir.join("services/two"), &["run", "../one"], dev, "[]");
    runs(&dir.join("networks/dev"), &["run", "one"], dev, "[]");
    runs(
        dir,
        &["run", "one", "--network", "prod"],
        "networks/prod/one/node.json",
        "[]",
    );
    // everything after -- unchanged, also what alligator knows itself
    runs(
        dir,
        &["run", "one", "--", "--size", "5", "--version", "--lang=x"],
        dev,
        r#"["--size","5","--version","--lang=x"]"#,
    );
    // the exit code of the program
    let r = alligator(dir, &["run", "one", "--", "--exit", "7"]);
    assert_eq!(r.code, 7, "{}", r.err);
    let r = alligator(dir, &["run", "one"]);
    assert!(
        r.err.contains("building one (TypeScript)") && !r.err.contains("npm install"),
        "{}",
        r.err
    );
}

#[test]
fn code_comes_before_a_node_json() {
    let d = project();
    let dir = &d.0;
    // a folder of its own, outside services/
    service(dir, "alone");
    write(dir, "alone/node/node.json", "{}\n");
    let settings = "alone/node/node.json";
    let last4 = |p: &Path| {
        let all = p.display().to_string().replace('\\', "/");
        let v: Vec<&str> = all.split('/').collect();
        format!("{}/{settings}", v[v.len() - 1])
    };
    runs(dir, &["run", "alone"], &last4(dir), "[]");
    runs(&dir.join("alone"), &["run"], &last4(dir), "[]");
    // a node.json next to the code changes nothing; the file itself is a node without methods
    write(dir, "alone/node.json", "{}\n");
    runs(&dir.join("alone"), &["run"], &last4(dir), "[]");
    let r = alligator(&dir.join("alone"), &["run", "node.json"]);
    assert_eq!((r.code, r.out.as_str()), (1, ""), "{}", r.err);
    assert!(
        r.err.contains("\"appKey\" or \"appKeyFile\" is missing"),
        "{}",
        r.err
    );
    // without code in it, a folder with a node.json is a node
    let r = alligator(dir, &["run", "networks/dev/one"]);
    assert!(
        r.code == 1 && r.err.contains("\"appKey\" or \"appKeyFile\" is missing"),
        "{}",
        r.err
    );
}

#[test]
fn says_what_does_not_fit() {
    let d = project();
    let dir = &d.0;
    service(dir, "alone");
    for (args, want) in [
        (
            &["run"][..],
            "Which service? alligator run <name>. In the project: one, two",
        ),
        (&["run", "three"], "there is no three"),
        (&["run", "one", "two"], "exactly one service"),
        (
            &["run", "one", "--network", "test"],
            "alligator new network",
        ),
        (&["run", "alone"], "the settings are missing"),
        (&["run", "alone", "--network", "dev"], "--network is only"),
        (
            &["run", "networks/dev/one", "--network", "dev"],
            "--network is only",
        ),
        (
            &["run", "one", "--engine", "go"],
            "only work with node.json",
        ),
        (
            &["run", "one", "--program", "x"],
            "only work with node.json",
        ),
        (
            &["run", "networks/dev/one", "--", "x"],
            "only go to a program with own code",
        ),
        (&["node", "whoami", "--", "x"], "only go to a program"),
        (&["dev", "--", "x"], "name exactly one service"),
    ] {
        let r = alligator(dir, args);
        assert_eq!((r.code, r.out.as_str()), (1, ""), "{args:?}: {}", r.err);
        assert!(r.last_err().contains(want), "{args:?}: {}", r.err);
    }
    // no program in the folder: not started, and said on stderr
    std::fs::remove_file(dir.join("services/one/main.ts")).unwrap();
    let r = alligator(dir, &["run", "one"]);
    assert!(
        r.code == 1 && r.last_err().contains("no program found"),
        "{}",
        r.err
    );
    std::fs::remove_file(dir.join("project.json")).unwrap();
    let r = alligator(dir, &["run", "nothing"]);
    assert!(r.last_err().contains("neither a service"), "{}", r.err);
}

/// A node in a container is stopped with SIGTERM (PLANUNG KP5): it ends cleanly like with Ctrl+C.
#[cfg(unix)]
#[test]
fn sigterm_stops_a_node() {
    use std::io::{BufRead, BufReader};
    let d = project();
    let command = |args: &[&str]| {
        let mut c = Command::new(env!("CARGO_BIN_EXE_alligator"));
        c.args(args).current_dir(&d.0).stdin(Stdio::null());
        c.env("ALLIGATOR_LANG", "en")
            .env("ALLIGATOR_PASSPHRASE", "x");
        c
    };
    let init = ["node", "init", "--app-key", "test", "--dir", "n"];
    let listen = ["--listen", "/ip4/127.0.0.1/tcp/0"];
    let made = command(&[&init[..], &listen].concat()).output().unwrap();
    assert!(made.status.success(), "{made:?}");
    let mut c = command(&["run", "n/node.json"])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(c.stderr.take().unwrap())
        .lines()
        .map(Result::unwrap);
    // the last line of the report: the node runs and waits
    assert!(lines.any(|l| l.contains("stop with Ctrl+C")));
    let pid = c.id().to_string();
    let sent = Command::new("kill").args(["-TERM", &pid]).status();
    assert!(sent.unwrap().success());
    let rest: Vec<String> = lines.collect();
    assert_eq!(c.wait().unwrap().code(), Some(0), "{rest:?}");
    assert!(rest.iter().any(|l| l.contains("stopped")), "{rest:?}");
}

/// SIGTERM reaches the program itself: `alligator` made place for it.
#[cfg(unix)]
#[test]
fn sigterm_stops_the_program() {
    use std::io::{BufRead, BufReader};
    let d = project();
    write(
        &d.0,
        "services/one/main.ts",
        "process.on(\"SIGTERM\", () => { console.log(\"bye\"); process.exit(3) })\nsetInterval(() => {}, 1000)\nconsole.log(process.pid)\n",
    );
    let mut c = Command::new(env!("CARGO_BIN_EXE_alligator"))
        .args(["run", "one"])
        .current_dir(&d.0)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(c.stdout.take().unwrap()).lines();
    let pid = lines.next().unwrap().unwrap();
    assert_eq!(pid, c.id().to_string(), "the same process");
    let sent = Command::new("kill").args(["-TERM", &pid]).status();
    assert!(sent.unwrap().success());
    assert_eq!(lines.next().unwrap().unwrap(), "bye");
    assert_eq!(c.wait().unwrap().code(), Some(3));
}
