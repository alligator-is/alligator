//! The random `appKey` of a network in `app.key` (PLANUNG AK): made by `new` and `node init`, never
//! shown, copied to every service, and what happens when the file is missing after `git clone`.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use alligator::config::load_node_config_with;
use serde_json::Value as J;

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
    // The usual folder under macOS is so long that the socket of a node in a project does not
    // fit (103 characters, PLANUNG CI16).
    let base = if cfg!(unix) {
        PathBuf::from("/tmp")
    } else {
        std::env::temp_dir()
    };
    let d = base.join(format!("al-key-{}", hex::encode(b)));
    std::fs::create_dir_all(d.join("work")).unwrap();
    Dir(d)
}

fn alligator(d: &Dir, cwd: &str, args: &[&str]) -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_alligator"));
    c.args(args)
        .current_dir(d.0.join("work").join(cwd))
        .env("ALLIGATOR_HOME", d.0.join("home"))
        .env("ALLIGATOR_PASSPHRASE", "a-long-enough-passphrase")
        .env("ALLIGATOR_LANG", "en")
        .stdin(Stdio::null());
    c
}

/// Runs a command that must work; stdout and stderr together.
fn ok(d: &Dir, cwd: &str, args: &[&str]) -> String {
    let o = alligator(d, cwd, args).output().unwrap();
    let all = format!(
        "{}{}",
        String::from_utf8_lossy(&o.stdout),
        String::from_utf8_lossy(&o.stderr)
    );
    assert_eq!(o.status.code(), Some(0), "{args:?}: {all}");
    all
}

/// The last line on stderr of a command that must fail.
fn error(d: &Dir, cwd: &str, args: &[&str]) -> String {
    let o = alligator(d, cwd, args).output().unwrap();
    assert_eq!(o.status.code(), Some(1), "{args:?}");
    let err = String::from_utf8_lossy(&o.stderr).into_owned();
    err.lines().last().unwrap_or("").to_string()
}

fn json(p: &Path) -> J {
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

/// All files below `dir`.
fn files(dir: &Path) -> Vec<PathBuf> {
    let mut v = Vec::new();
    for e in std::fs::read_dir(dir).unwrap() {
        let p = e.unwrap().path();
        match p.is_dir() {
            true => v.extend(files(&p)),
            false => v.push(p),
        }
    }
    v
}

fn key(dir: &Path) -> String {
    let t = std::fs::read_to_string(dir.join("app.key")).unwrap();
    t.strip_suffix('\n').unwrap().to_string()
}

fn is_random(k: &str) -> bool {
    k.len() == 26 && k.bytes().all(|c| matches!(c, b'a'..=b'z' | b'2'..=b'7'))
}

/// A free port and no mDNS: tests run side by side and stay on this computer.
fn quiet(node_json: &Path) {
    let mut j = json(node_json);
    j["listen"] = serde_json::json!(["/ip4/127.0.0.1/tcp/0"]);
    j["mdns"] = false.into();
    std::fs::write(node_json, j.to_string()).unwrap();
}

/// Starts a node until its first line; that line and stderr.
fn start(d: &Dir, cwd: &str, node_json: &str) -> (String, String) {
    let mut c = alligator(d, cwd, &["run", node_json])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut first = String::new();
    let mut out = BufReader::new(c.stdout.take().unwrap());
    out.read_line(&mut first).unwrap();
    let _ = c.kill();
    let o = c.wait_with_output().unwrap();
    (first, String::from_utf8_lossy(&o.stderr).into_owned())
}

/// A project with the services `images` and `text` and the networks `dev` and `prod`; what the
/// last command said.
fn project(d: &Dir) -> (PathBuf, String) {
    ok(d, "", &["new", "project", "my-stack"]);
    for s in ["images", "text"] {
        ok(d, "my-stack", &["new", "service", s, "--lang", "go"]);
    }
    let said = ok(d, "my-stack", &["new", "network", "prod"]);
    (d.0.join("work/my-stack"), said)
}

#[test]
fn every_network_has_a_random_key_of_its_own() {
    let d = temp_dir();
    let (p, said) = project(&d);
    let nets = p.join("networks");
    let keys = [key(&nets.join("dev")), key(&nets.join("prod"))];
    assert_ne!(keys[0], keys[1]);
    for (net, k) in ["dev", "prod"].iter().zip(&keys) {
        assert!(is_random(k), "26 characters of base32");
        for s in ["images", "text"] {
            let dir = nets.join(net).join(s);
            assert_eq!(key(&dir), *k, "the copy of {net}/{s}");
            let j = json(&dir.join("node.json"));
            assert_eq!(j["appKeyFile"], "app.key");
            assert!(j.get("appKey").is_none());
            let n = load_node_config_with(&dir.join("node.json"), true).unwrap();
            assert_eq!(n.config.app_key, *k);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let m = std::fs::metadata(nets.join(net).join("app.key")).unwrap();
            assert_eq!(m.permissions().mode() & 0o777, 0o600);
        }
    }
    // in no other file, and the command shows only the path
    for f in files(&p).iter().filter(|f| !f.ends_with("app.key")) {
        let t = String::from_utf8_lossy(&std::fs::read(f).unwrap()).into_owned();
        assert!(!keys.iter().any(|k| t.contains(k)), "{}", f.display());
    }
    assert!(!said.contains(&keys[1]));
    assert!(said.contains("networks/prod/app.key") && said.contains("my-stack-prod.root"));
    assert!(!said.contains("warning: "), "{said}");
    // Git takes none of them
    let git = |args: &[&str]| {
        let o = Command::new("git").args(args).current_dir(&p).output();
        String::from_utf8_lossy(&o.unwrap().stdout).into_owned()
    };
    git(&["init", "-q"]);
    let taken = git(&["ls-files", "--others", "--exclude-standard"]);
    assert!(taken.contains("networks/prod/images/node.json"), "{taken}");
    assert!(!taken.contains("app.key"), "{taken}");
    let docker = std::fs::read_to_string(p.join("services/images/.dockerignore")).unwrap();
    assert!(docker.lines().any(|l| l == "*.key"));
}

#[test]
fn after_git_clone_the_key_is_missing() {
    let d = temp_dir();
    let (p, _) = project(&d);
    let nets = p.join("networks");
    let old = key(&nets.join("prod"));
    for f in files(&p).iter().filter(|f| f.ends_with("app.key")) {
        std::fs::remove_file(f).unwrap();
    }
    for net in ["dev", "prod"] {
        for s in ["images", "text"] {
            quiet(&nets.join(net).join(s).join("node.json"));
        }
    }

    // dev: a new one, once, the same for all services
    let (line, err) = start(&d, "my-stack", "networks/dev/images/node.json");
    assert!(line.starts_with("node running"), "{line}{err}");
    assert!(err.contains("new appKey for the network"), "{err}");
    let dev = key(&nets.join("dev"));
    assert!(is_random(&dev) && !err.contains(&dev));
    let (_, err) = start(&d, "my-stack", "networks/dev/text/node.json");
    assert!(!err.contains("new appKey"), "{err}");
    for s in ["images", "text"] {
        assert_eq!(key(&nets.join("dev").join(s)), dev);
    }

    // any other network: an error that says where the file comes from, and nothing is made
    let prod = "networks/prod/images/node.json";
    let e = error(&d, "my-stack", &["run", prod]);
    for x in ["app.key is missing", "team", "backup", "another network"] {
        assert!(e.contains(x), "{e}");
    }
    assert!(!nets.join("prod/app.key").exists());
    assert!(!nets.join("prod/images/app.key").exists());
    assert!(!nets.join("prod/images/node.seed").exists());
    // a new service gets its settings, with a hint
    let args = ["new", "service", "late", "--lang", "go"];
    let said = ok(&d, "my-stack", &args);
    assert!(said.contains("Network prod: "), "{said}");
    assert_eq!(key(&nets.join("dev/late")), dev);
    let late = nets.join("prod/late");
    assert_eq!(json(&late.join("node.json"))["appKeyFile"], "app.key");
    assert!(!late.join("app.key").exists());

    // with the file from the team every service gets its copy
    std::fs::write(nets.join("prod/app.key"), format!("{old}\r\n")).unwrap();
    let (line, err) = start(&d, "my-stack", prod);
    assert!(line.starts_with("node running"), "{line}{err}");
    assert_eq!(key(&nets.join("prod/images")), old);
    // only a service has it: the network gets it back from there
    std::fs::remove_file(nets.join("prod/app.key")).unwrap();
    start(&d, "my-stack", "networks/prod/text/node.json");
    assert_eq!(key(&nets.join("prod")), old);
    assert_eq!(key(&nets.join("prod/text")), old);
    // another key in one copy: it would find none of the others
    std::fs::write(
        nets.join("prod/text/app.key"),
        "another key of 26 letters\n",
    )
    .unwrap();
    let (line, err) = start(&d, "my-stack", "networks/prod/text/node.json");
    assert!(line.starts_with("node running"), "{line}{err}");
    assert!(err.contains("holds another appKey than"), "{err}");
}

#[test]
fn allow_after_git_clone() {
    let d = temp_dir();
    let (p, _) = project(&d);
    for f in files(&p).iter().filter(|f| f.ends_with("app.key")) {
        std::fs::remove_file(f).unwrap();
    }
    ok(&d, "my-stack", &["allow", "images", "text"]);
    let dev = p.join("networks/dev");
    assert_eq!(key(&dev.join("images")), key(&dev));
    assert_eq!(key(&dev.join("text")), key(&dev));
    ok(&d, "my-stack", &["allow", "ls"]);
}

#[test]
fn a_project_from_before() {
    let d = temp_dir();
    let (p, _) = project(&d);
    let dev = p.join("networks/dev");
    // as `new` wrote it before: the key in net.json and in every node.json
    let old = |file: PathBuf, key: &str| {
        let mut j = json(&file);
        j.as_object_mut().unwrap().remove("appKeyFile");
        j["appKey"] = key.into();
        std::fs::write(&file, j.to_string()).unwrap();
        std::fs::remove_file(file.with_file_name("app.key")).unwrap();
    };
    old(dev.join("net.json"), "my-stack-dev");
    for s in ["images", "text"] {
        old(dev.join(s).join("node.json"), "my-stack-dev");
        quiet(&dev.join(s).join("node.json"));
    }
    let (line, err) = start(&d, "my-stack", "networks/dev/images/node.json");
    assert!(line.starts_with("node running"), "{line}{err}");
    assert!(!err.contains("warning"), "no DHT: {err}");
    ok(&d, "my-stack", &["allow", "images", "text"]);
    // a new service like the others
    ok(&d, "my-stack", &["new", "service", "late", "--lang", "go"]);
    let late = json(&dev.join("late/node.json"));
    assert_eq!(late["appKey"], "my-stack-dev");
    assert!(late.get("appKeyFile").is_none());
    assert!(files(&dev).iter().all(|f| !f.ends_with("app.key")));
}

#[test]
fn a_given_key() {
    let d = temp_dir();
    let work = d.0.join("work");
    let long = "a long key with more than 20 characters";
    std::fs::write(work.join("team.key"), format!("{long}\n")).unwrap();
    ok(&d, "", &["new", "project", "my-stack"]);
    let new = |args: &[&str]| {
        let args = [&["new", "network"], args].concat();
        ok(&d, "my-stack", &args)
    };
    let said = new(&["prod", "--app-key-file", "../team.key"]);
    assert!(
        !said.contains(long) && !said.contains("warning: "),
        "{said}"
    );
    let nets = work.join("my-stack/networks");
    assert_eq!(key(&nets.join("prod")), long);
    // one that can be guessed is no error
    let said = new(&["test-net", "--app-key", "short"]);
    assert!(said.contains("fewer than 20 characters"), "{said}");
    let said = new(&["office", "--app-key", "The key of My-Stack, number 7"]);
    assert!(
        said.contains("the name “my-stack” is in the appKey"),
        "{said}"
    );
    let root = ["--root", "../../home/my-stack-dev.root.id"];
    let said = new(&[&["other", "--app-key", long][..], &root].concat());
    assert!(said.contains("back up together with the root"), "{said}");

    let e = |args: &[&str]| error(&d, "my-stack", &[&["new", "network", "x"], args].concat());
    let both = e(&["--app-key", "a", "--app-key-file", "../team.key"]);
    assert!(both.contains("not both"), "{both}");
    std::fs::write(work.join("two.key"), "one\ntwo\n").unwrap();
    let two = e(&["--app-key-file", "../two.key"]);
    assert!(two.contains("two.key: not a valid appKey"), "{two}");
    let none = e(&["--app-key-file", "../none.key"]);
    assert!(none.contains("none.key"), "{none}");
    let space = e(&["--app-key", " space"]);
    assert!(space.contains("--app-key: 1 to 256 bytes"), "{space}");
    assert!(!nets.join("x").exists());
}

#[test]
fn node_init_makes_a_new_network() {
    let d = temp_dir();
    let work = d.0.join("work");
    let said = ok(&d, "", &["node", "init", "--dir", "node-1"]);
    let k = key(&work.join("node-1"));
    assert!(is_random(&k) && !said.contains(&k));
    for x in [
        "made a new network",
        "app.key",
        "--invite",
        "--app-key-file",
    ] {
        assert!(said.contains(x), "{x}: {said}");
    }
    let node = work.join("node-1/node.json");
    let j = json(&node);
    assert!(j.get("appKey").is_none() && j["appKeyFile"] == "app.key");
    // the second node of this network
    let file = ["--app-key-file", "node-1/app.key"];
    let said = ok(
        &d,
        "",
        &[&["node", "init", "--dir", "node-2"][..], &file].concat(),
    );
    assert!(!said.contains("new network"), "{said}");
    assert_eq!(key(&work.join("node-2")), k);
    // the file is already in the folder of the new node
    std::fs::create_dir(work.join("node-3")).unwrap();
    std::fs::copy(work.join("node-1/app.key"), work.join("node-3/app.key")).unwrap();
    let e = error(&d, "node-3", &["node", "init"]);
    assert!(e.contains("app.key"), "{e}");
    ok(&d, "node-3", &["node", "init", "--app-key-file", "app.key"]);
    assert_eq!(key(&work.join("node-3")), k);
    // a given value stays in node.json, as before
    let said = ok(
        &d,
        "",
        &["node", "init", "--dir", "node-4", "--app-key", "test"],
    );
    assert!(said.contains("fewer than 20 characters"), "{said}");
    assert_eq!(json(&work.join("node-4/node.json"))["appKey"], "test");
    assert!(!work.join("node-4/app.key").exists());

    // without the file: an error that says where it comes from
    ok(&d, "", &["node", "check", "node-1/node.json"]);
    std::fs::remove_file(work.join("node-1/app.key")).unwrap();
    let e = error(&d, "", &["run", "node-1/node.json"]);
    assert!(e.contains("app.key is missing"), "{e}");
}

#[test]
fn a_key_that_can_be_guessed_with_the_dht() {
    let d = temp_dir();
    ok(
        &d,
        "",
        &["node", "init", "--dir", "node-1", "--app-key", "test"],
    );
    let node = d.0.join("work/node-1/node.json");
    quiet(&node);
    let (line, err) = start(&d, "", "node-1/node.json");
    assert!(line.starts_with("node running"), "{line}{err}");
    assert!(!err.contains("warning"), "{err}");
    let mut j = json(&node);
    j["dht"] = serde_json::json!({"mode": "server", "scope": "lan"});
    std::fs::write(&node, j.to_string()).unwrap();
    let (line, err) = start(&d, "", "node-1/node.json");
    assert!(line.starts_with("node running"), "{line}{err}");
    assert!(err.contains("fewer than 20 characters"), "{err}");
}
