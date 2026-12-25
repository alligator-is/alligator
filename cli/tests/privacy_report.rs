//! `alligator privacy report` (SPEC 14.5, PLANUNG LF14, LF15): a node with the defaults, one with
//! everything on, a whole project, and that no secret is in it. The rows of SPEC 14.1 and 14.3 are
//! compared in `src/privacy_report.rs`.

use std::path::{Path, PathBuf};
use std::process::Command;

use alligator::identity::{Profile, create_identity, peer_id_text};
use serde_json::{Value as J, json};

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp(name: &str) -> Dir {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let d = std::env::temp_dir().join(format!("al-privacy-{name}-{}", hex::encode(b)));
    std::fs::create_dir_all(&d).unwrap();
    Dir(d)
}

/// Exit code, stdout and stderr.
fn run(cwd: &Path, home: &Path, lang: &str, args: &[&str]) -> (i32, String, String) {
    let o = Command::new(env!("CARGO_BIN_EXE_alligator"))
        .args(args)
        .current_dir(cwd)
        .env("ALLIGATOR_LANG", lang)
        .env("ALLIGATOR_PASSPHRASE", "only-for-this-test")
        .env("HOME", home)
        .env("USERPROFILE", home)
        .output()
        .unwrap();
    let s = |b: &[u8]| String::from_utf8_lossy(b).replace("\r\n", "\n");
    (o.status.code().unwrap_or(-1), s(&o.stdout), s(&o.stderr))
}

fn ok(cwd: &Path, home: &Path, lang: &str, args: &[&str]) -> String {
    let (code, out, err) = run(cwd, home, lang, args);
    assert_eq!(code, 0, "{args:?}: {err}");
    out
}

/// Creates a node with these settings on top of the defaults.
fn create(dir: &Path, name: &str, settings: J) -> PathBuf {
    let secret = "a-secret-app-key-of-this-test";
    ok(
        dir,
        dir,
        "en",
        &["node", "init", "--app-key", secret, "--dir", name],
    );
    let file = dir.join(name).join("node.json");
    let mut j: J = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    for (k, v) in settings.as_object().unwrap() {
        j[k] = v.clone();
    }
    std::fs::write(&file, j.to_string()).unwrap();
    file
}

fn report(cwd: &Path, args: &[&str]) -> J {
    let all = [&["privacy", "report", "--json"], args].concat();
    serde_json::from_str(&ok(cwd, cwd, "en", &all)).unwrap()
}

fn ids(list: &J) -> Vec<&str> {
    let id = |x: &'_ J| -> String { x.as_str().or(x["id"].as_str()).unwrap().to_string() };
    (list.as_array().unwrap().iter())
        .map(|x| Box::leak(id(x).into_boxed_str()) as &str)
        .collect()
}

fn entry<'a>(list: &'a J, id: &str) -> &'a J {
    let mut found = list.as_array().unwrap().iter().filter(|x| x["id"] == id);
    found.next().unwrap_or_else(|| panic!("{id} missing"))
}

/// Names of the files below a folder.
fn files(dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    v.sort();
    v
}

const ALWAYS: [&str; 6] = [
    "connections",
    "log",
    "tokens",
    "revocations",
    "records",
    "origin",
];

#[test]
fn a_node_with_the_defaults() {
    let d = temp("default");
    let file = create(&d.0, "a", json!({}));
    let before = files(&d.0.join("a"));
    let r = report(&d.0, &["a"]);
    let nodes = r["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 1);
    let n = &nodes[0];
    assert_eq!(
        (&n["path"], &n["mode"], &n["profile"]),
        (&json!("a/node.json"), &json!("closed"), &json!("pq"))
    );
    let data = ids(&n["data"]);
    let more = ["attempts", "counters", "staticKeys", "language", "contents"];
    assert_eq!(data, [&ALWAYS[..], &more[..]].concat());
    let log = entry(&n["data"], "log");
    assert_eq!((&log["days"], &log["ipDays"]), (&json!(30), &json!(7)));
    assert_eq!(
        log["keep"],
        "30 days; whole IP addresses: 7 days, then truncated"
    );
    assert_eq!(ids(&n["recipients"]), ["peers", "admins"]);
    let off = [
        "access", "invites", "relay", "pkarr", "dht", "mainline", "mdns", "load",
    ];
    assert_eq!(ids(&n["off"]), off);
    // it only reads: no key, no folder
    assert_eq!(files(&d.0.join("a")), before);
    // the same from its folder and with the file
    assert_eq!(report(&d.0.join("a"), &[])["nodes"][0]["data"], n["data"]);
    assert_eq!(
        report(&d.0, &[file.to_str().unwrap()])["nodes"][0]["data"],
        n["data"]
    );
    // for people, in both languages, with a gap for what only the operator knows (LF15)
    let de = ok(&d.0, &d.0, "de", &["privacy", "report", "a"]);
    for t in [
        "Art. 30 DSGVO, Art. 12 DSG",
        "Zweck, wofür die Knoten da sind: …",
        "30 Tage; ganze IP-Adressen: 7 Tage",
        "Ausgeschaltet: Zugriffe im Log, Einladungen",
    ] {
        assert!(de.contains(t), "{t}:\n{de}");
    }
    let en = ok(&d.0, &d.0, "en", &["privacy", "report", "a"]);
    assert!(
        en.contains("Legal basis (contract, consent, legitimate interest, law): …"),
        "{en}"
    );
}

#[test]
fn a_node_with_everything_on_and_no_secret_in_the_report() {
    let d = temp("all");
    let peer = |n: u8| peer_id_text(&create_identity(&[n; 32], Profile::Classic).unwrap().peer_id);
    let (relay, friend) = (peer(5), peer(6));
    create(
        &d.0,
        "a",
        json!({
            "mode": "open",
            "mdns": true,
            "load": true,
            "log": {"keepDays": 400, "ipDays": 0, "access": true},
            "invite": {"groups": ["g"]},
            "relay": {"serve": true, "use": [format!("/dns4/relay.example.org/tcp/443/alg-relay/{relay}")]},
            "pkarr": ["https://pkarr.example.org/path-with-secret"],
            "dht": {"mode": "server", "verify": true, "bootstrap": ["/ip6/2001:db8::7/udp/4100", "/ip4/203.0.113.7/udp/4101"]},
            "mainline": {"bootstrap": ["mainline.example.org:6881"]},
            "peers": {"anna-example": friend},
            "connect": {"keep": [friend]},
            "proxy": "http://proxy.example.org:8080",
        }),
    );
    let r = report(&d.0, &["a"]);
    let n = &r["nodes"][0];
    let data = ids(&n["data"]);
    // everything there is: the test in the source compares this list with the SPEC
    for id in [
        "access",
        "invites",
        "devices",
        "settings",
        "dhtContacts",
        "dhtEntries",
        "dhtQueries",
        "dhtVerify",
        "mainline",
        "relay",
        "load",
    ] {
        assert!(data.contains(&id), "{id}");
    }
    assert_eq!(data.len(), 22);
    assert_eq!(n["off"], json!([]));
    for id in ["log", "access"] {
        let x = entry(&n["data"], id);
        assert_eq!((&x["days"], &x["ipDays"]), (&json!(400), &json!(0)), "{id}");
        assert_eq!(
            x["keep"],
            "400 days; IP addresses already truncated when written"
        );
    }
    assert_eq!(
        entry(&n["data"], "settings")["what"],
        "peer IDs, names and addresses you entered yourself: peers (1), connect.keep (1), relay.use (1), dht.bootstrap (2)"
    );
    let to = |id: &str| entry(&n["recipients"], id)["addresses"].clone();
    assert_eq!(to("relay"), json!(["relay.example.org:443"]));
    assert_eq!(to("pkarr"), json!(["pkarr.example.org"]));
    assert_eq!(to("dht"), json!(["[2001:db8::7]:4100", "203.0.113.7:4101"]));
    assert_eq!(to("mainline"), json!(["mainline.example.org:6881"]));
    assert_eq!(to("proxy"), json!(["proxy.example.org:8080"]));
    assert_eq!(to("mdns"), json!([]));

    let seed = std::fs::read_to_string(d.0.join("a/node.seed")).unwrap();
    let mut all = r.to_string();
    for lang in ["de", "en"] {
        all += &ok(&d.0, &d.0, lang, &["privacy", "report", "a"]);
    }
    for secret in [
        seed.trim(),
        "a-secret-app-key",
        "path-with-secret",
        &relay,
        &friend,
        "anna-example",
    ] {
        assert!(
            !all.contains(secret),
            "{} characters of a secret",
            secret.len()
        );
    }
}

/// Switched off, but still on the disk: it stays in the report until it is gone.
#[test]
fn what_is_left_from_before_is_still_there() {
    let d = temp("left");
    create(&d.0, "a", json!({}));
    let a = d.0.join("a");
    std::fs::create_dir_all(a.join("audit/access")).unwrap();
    assert!(
        !ids(&report(&a, &[])["nodes"][0]["data"]).contains(&"access"),
        "an empty folder"
    );
    std::fs::write(a.join("audit/access/2027-01-01"), "x").unwrap();
    std::fs::write(a.join("dht.cache"), "x").unwrap();
    let r = report(&a, &[]);
    let data = ids(&r["nodes"][0]["data"]);
    assert!(
        data.contains(&"access") && data.contains(&"dhtContacts") && !data.contains(&"dhtQueries"),
        "{data:?}"
    );
}

#[test]
fn a_project_and_errors() {
    let d = temp("project");
    let (home, stack) = (d.0.join("home"), d.0.join("my-stack"));
    std::fs::create_dir_all(&home).unwrap();
    ok(&d.0, &home, "en", &["new", "project", "my-stack"]);
    for name in ["greeter", "orders"] {
        ok(
            &stack,
            &home,
            "en",
            &["new", "service", name, "--lang", "ts"],
        );
    }
    std::fs::create_dir_all(stack.join("apps/phone")).unwrap();
    // from anywhere in the project, or by its folder
    let r: J = serde_json::from_str(&ok(
        &stack.join("services"),
        &home,
        "en",
        &["privacy", "report", "--json"],
    ))
    .unwrap();
    let place: Vec<_> = (r["nodes"].as_array().unwrap().iter())
        .map(|n| {
            format!(
                "{}/{} {}",
                n["network"].as_str().unwrap(),
                n["service"].as_str().unwrap(),
                n["path"].as_str().unwrap().replace('\\', "/")
            )
        })
        .collect();
    assert_eq!(place.len(), 2, "{place:?}");
    assert!(
        place[0].starts_with("dev/greeter ")
            && place[0].ends_with("networks/dev/greeter/node.json"),
        "{place:?}"
    );
    assert!(place[1].starts_with("dev/orders "), "{place:?}");
    assert_eq!(r["apps"], json!(["phone"]));
    let text = ok(&d.0, &home, "en", &["privacy", "report", "my-stack"]);
    assert!(
        text.contains("greeter [dev]") && text.contains("Apps (phone)"),
        "{text}"
    );
    // twice the same node counts once
    let twice = ok(
        &d.0,
        &home,
        "en",
        &[
            "privacy",
            "report",
            "my-stack",
            "my-stack/networks/dev/greeter",
            "--json",
        ],
    );
    let twice: J = serde_json::from_str(&twice).unwrap();
    assert_eq!(twice["nodes"].as_array().unwrap().len(), 2);

    let (code, _, err) = run(&d.0, &home, "de", &["privacy", "report", "home"]);
    assert!(
        code != 0 && err.contains("weder eine node.json noch ein Projekt"),
        "{err}"
    );
    std::fs::write(
        home.join("node.json"),
        r#"{"v": 1, "log": {"keepDays": 0}}"#,
    )
    .unwrap();
    let (code, _, err) = run(&d.0, &home, "en", &["privacy", "report", "home"]);
    assert!(code != 0 && err.contains("log.keepDays: range"), "{err}");
}
