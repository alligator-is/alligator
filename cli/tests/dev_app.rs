//! `alligator dev` with an app of the project (PLANUNG DA): it waits for the service, gets an
//! invitation from it once and starts again after a change without one. The program of the service
//! only waits; the node that answers for it runs in this test. With the real templates:
//! `interop/new-app.ts`.

mod common;

use std::io::{BufRead, BufReader, Read};
use std::path::PathBuf;
use std::process::{Child, Command, Output, Stdio};
use std::sync::mpsc::{Receiver, channel};
use std::time::Duration;

use alligator::run::{RunOptions, run_node, stop_node};
use serde_json::json;

/// A project with the service `greeter` and the app `shop`, removed at the end of the test.
struct Project(PathBuf);

impl Drop for Project {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// `alligator dev`, ended with the test, and what it shows.
struct Dev(Child, Receiver<String>);

impl Drop for Dev {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn write(p: &Project, file: &str, text: &str) {
    let path = p.0.join(file);
    std::fs::create_dir_all(path.parent().expect("folder")).expect("folder");
    std::fs::write(path, text).expect("write");
}

/// Shows what it gets, of an invitation only the beginning, and has joined after its first start.
fn app(says: &str) -> String {
    format!(
        "import {{ mkdirSync, writeFileSync }} from \"node:fs\"
const [option, dir, ...rest] = process.argv.slice(2)
console.log({says:?}, option, dir!.split(/[\\\\/]/).slice(-4).join(\"/\"), ...rest.map((a) => a.slice(0, 4)))
mkdirSync(dir!, {{ recursive: true }})
writeFileSync(`${{dir}}/node.json`, \"{{}}\")
setInterval(() => {{}}, 1000)
"
    )
}

fn project() -> Project {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).expect("random");
    let p = Project(common::base().join(format!("al-dapp-{}", hex::encode(b))));
    write(
        &p,
        "project.json",
        "{\"v\": 1, \"name\": \"my-stack\", \"apps\": {\"shop\": \"greeter\"}}\n",
    );
    for dir in ["services/greeter", "services/other", "apps/shop"] {
        write(
            &p,
            &format!("{dir}/package.json"),
            "{\"type\": \"module\"}\n",
        );
        write(
            &p,
            &format!("{dir}/main.ts"),
            "setInterval(() => {}, 1000)\n",
        );
    }
    write(&p, "apps/shop/main.ts", &app("v1"));
    let node = json!({"v": 1, "seed": "node.seed", "appKey": "dev-app-test", "mdns": false,
        "invite": {"groups": ["users"]}});
    write(&p, "networks/dev/greeter/node.json", &node.to_string());
    write(&p, "networks/dev/other/node.json", "{}");
    common::socket_fits_macos(&p.0.join("networks/dev/greeter/node.json"));
    p
}

fn command(p: &Project, args: &[&str]) -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_alligator"));
    c.args(args)
        .current_dir(&p.0)
        .env("ALLIGATOR_LANG", "en")
        .env("ALLIGATOR_HOME", p.0.join("home"))
        .stdin(Stdio::null());
    c
}

async fn output(p: &Project, args: &[&str]) -> Output {
    let mut c = command(p, args);
    let o = tokio::task::spawn_blocking(move || c.output().expect("start alligator"));
    o.await.expect("alligator")
}

fn dev(p: &Project, args: &[&str]) -> Dev {
    let mut c = command(p, &[&["dev"], args].concat())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start alligator");
    let (tx, rx) = channel();
    let outs: [Box<dyn Read + Send>; 2] = [
        Box::new(c.stdout.take().expect("stdout")),
        Box::new(c.stderr.take().expect("stderr")),
    ];
    for out in outs {
        let tx = tx.clone();
        std::thread::spawn(move || {
            for l in BufReader::new(out).lines().map_while(Result::ok) {
                let _ = tx.send(l);
            }
        });
    }
    Dev(c, rx)
}

/// The next lines up to the one that begins like this.
fn until(d: &Dev, start: &str) -> Vec<String> {
    let mut seen = Vec::new();
    loop {
        match d.1.recv_timeout(Duration::from_secs(40)) {
            Ok(l) => seen.push(l),
            Err(_) => panic!("no line {start:?} in {seen:#?}"),
        }
        if seen.last().is_some_and(|l| l.starts_with(start)) {
            return seen;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_app_joins_once_and_starts_again_after_a_change() {
    let p = project();
    let run = dev(&p, &["shop"]);
    until(&run, "0 service(s) and 1 app(s)");
    let lines = until(&run, "shop | waits for the service greeter: ");
    assert!(!lines.iter().any(|l| l.contains("v1")), "{lines:#?}");

    let settings = p.0.join("networks/dev/greeter/node.json");
    let node = run_node(&settings, RunOptions::default())
        .await
        .expect("node");
    until(&run, "shop | first start, with an invitation from greeter");
    let joined = until(&run, "shop | v1 ");
    let data = "--data networks/dev/.apps/shop";
    assert_eq!(joined.last(), Some(&format!("shop | v1 {data} ali1")));

    write(&p, "apps/shop/main.ts", &app("v2"));
    let lines = until(&run, "shop | v2 ");
    assert_eq!(lines.last(), Some(&format!("shop | v2 {data}")));
    // what the app writes itself does not start it again
    let changed = lines.iter().filter(|l| l.contains("changed, building"));
    assert_eq!(changed.count(), 1, "{lines:#?}");
    let shown: Vec<&String> = joined.iter().chain(&lines).collect();
    assert!(!shown.iter().any(|l| l.contains("ali1") && l.len() > 60));
    drop(run);

    // one invitation, and arguments after -- come before it
    let ls = output(&p, &["invite", "ls", "--node", "networks/dev/greeter"]).await;
    let ls = String::from_utf8_lossy(&ls.stdout).into_owned();
    assert_eq!(ls.matches("shop").count(), 1, "{ls}");
    std::fs::remove_dir_all(p.0.join("networks/dev/.apps")).expect("remove");
    let run = dev(&p, &["shop", "--", "more"]);
    let again = until(&run, "shop | v2 ");
    assert_eq!(again.last(), Some(&format!("shop | v2 {data} more ali1")));
    drop(run);
    stop_node(&node).await;
}

/// Which service the app calls has to be known; the services run without it.
#[tokio::test(flavor = "multi_thread")]
async fn an_app_without_its_service() {
    let p = project();
    write(
        &p,
        "project.json",
        "{\"v\": 1, \"name\": \"my-stack\", \"apps\": {}}\n",
    );
    write(&p, "services/other/main.ts", "console.log(\"up\")\n");
    let error = async |args: &[&str]| {
        let o = output(&p, args).await;
        assert_eq!(o.status.code(), Some(1), "{args:?}");
        String::from_utf8_lossy(&o.stderr).into_owned()
    };
    let which = "shop: which service does this app call? Note it in project.json: \
                 \"apps\": {\"shop\": \"<service>\"}. Services of the project: greeter, other";
    let e = error(&["dev", "shop"]).await;
    assert_eq!(e.trim(), format!("error: {which}"));
    std::fs::create_dir_all(p.0.join("networks/prod")).expect("folder");
    let e = error(&["dev", "shop", "--network", "prod"]).await;
    assert!(e.contains("only in the network dev"), "{e}");
    std::fs::remove_dir_all(p.0.join("networks/prod")).expect("remove");

    let run = dev(&p, &[]);
    let lines = until(&run, "other   | up");
    assert!(lines.iter().any(|l| l == which), "{lines:#?}");
    assert!(!lines.iter().any(|l| l.contains("app(s)")), "{lines:#?}");
}
