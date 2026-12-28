//! `alligator allow` and `alligator network add` (PLANUNG PN1 step 4): token, `peers` in
//! node.json, renewal, other networks and errors; `alligator deny` and `alligator allow ls`
//! (SA6, SA7). That services from `alligator new` really call each other after `allow` and no
//! longer after `deny`: `interop/new.ts`.

mod common;
#[path = "../../rust/tests/ports/mod.rs"]
mod ports;

use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use alligator::authorizer::token_ref;
use alligator::cbor::Value;
use alligator::config::load_node_config;
use alligator::connmgr::ConnectOptions;
use alligator::distribute::BalanceOptions;
use alligator::identity::{PeerId, Profile, create_identity, peer_id_text};
use alligator::issue::{inspect_token, token_expiry};
use alligator::multiaddr::{multiaddr_text, parse_multiaddr};
use alligator::named_call::named_call;
use alligator::node::{held_dir, is_holder, load_held, load_held_from, load_held_root};
use alligator::peers::named_peer;
use alligator::revocations::{RevocationRootConfig, create_revocation_store, revoked_ids};
use alligator::roots::{parse_root_id_text, root_id_text};
use alligator::rpc::{Call, ServiceMethod, handler};
use alligator::run::{RunOptions, RunningNode, close_node, node_call, run_node, stop_node};
use alligator::ticket::{Ticket, parse_ticket, ticket_text};
use ports::free_port;
use serde_json::Value as J;

const PASS: &str = "richtig-lange-passphrase";
const DAY: i64 = 86_400;

/// A temporary folder with `work/` (working directory) and `home/` (roots).
struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Runs a command in `work/<cwd>`; exit code, stdout and stderr.
fn run_as(d: &Dir, cwd: &str, pass: &str, args: &[&str]) -> (i32, String, String) {
    let o = Command::new(env!("CARGO_BIN_EXE_alligator"))
        .args(args)
        .current_dir(d.0.join("work").join(cwd))
        .env("ALLIGATOR_HOME", d.0.join("home"))
        .env("ALLIGATOR_PASSPHRASE", pass)
        .env("ALLIGATOR_LANG", "en")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let s = |b: &[u8]| String::from_utf8_lossy(b).replace("\r\n", "\n");
    (o.status.code().unwrap_or(-1), s(&o.stdout), s(&o.stderr))
}

fn ok(d: &Dir, cwd: &str, args: &[&str]) -> String {
    let (code, out, err) = run_as(d, cwd, PASS, args);
    assert_eq!(code, 0, "{args:?}: {err}");
    out + &err
}

fn error(d: &Dir, args: &[&str]) -> String {
    let (code, out, err) = run_as(d, "stack", PASS, args);
    assert_eq!(code, 1, "{args:?}: {out}");
    err
}

/// The project `stack` with the services images and splat, both without a fixed port.
fn project() -> (Dir, PathBuf) {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let d = common::base().join(format!("al-allow-{}", hex::encode(b)));
    std::fs::create_dir_all(d.join("work")).unwrap();
    let d = Dir(d);
    ok(&d, "", &["new", "project", "stack"]);
    for s in ["images", "splat"] {
        ok(&d, "stack", &["new", "service", s, "--lang", "go"]);
    }
    let net = d.0.join("work/stack/networks/dev");
    for s in ["images", "splat"] {
        let path = net.join(s).join("node.json");
        let t = std::fs::read_to_string(&path).unwrap();
        let port = if s == "images" { "4100" } else { "4101" };
        let t = t.replace(&format!("/tcp/{port}"), "/tcp/0");
        std::fs::write(&path, t.replace(&format!("/udp/{port}/"), "/udp/0/")).unwrap();
    }
    (d, net)
}

fn json(path: &Path) -> J {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn peer_of(node_json: &Path) -> PeerId {
    let n = load_node_config(node_json).unwrap();
    create_identity(&n.seed, Profile::Pq).unwrap().peer_id
}

/// The only own token of a service: the code of its one block, its expiry and the peer it is
/// bound to. It is no token of an invitation.
fn own_token(net: &Path, service: &str) -> (String, i64, PeerId) {
    let path = net.join(service).join("node.json");
    let held = load_held(&held_dir(&path)).unwrap();
    assert_eq!(held.len(), 1);
    let root = json(&net.join("net.json"))["roots"][0].clone();
    let root = parse_root_id_text(root.as_str().unwrap()).unwrap();
    let info = inspect_token(&held[0].token, &root).unwrap();
    assert_eq!(info.blocks.len(), 1);
    assert!(held[0].seal.is_some(), "profile pq");
    let r = token_ref(&held[0].token);
    assert!(load_held_root(&path, &r).is_none());
    let expiry = token_expiry(&info).unwrap();
    let from = load_held_from(&path, &r).unwrap();
    (info.blocks[0].code.clone(), expiry, from.peer)
}

fn days_left(expiry: i64) -> i64 {
    let now = std::time::UNIX_EPOCH.elapsed().unwrap().as_secs() as i64;
    (expiry - now + DAY / 2) / DAY
}

/// Starts a service of the network in this process, with the method `<service>.hello`.
async fn start(net: &Path, service: &str) -> RunningNode {
    let hello = ServiceMethod {
        name: format!("{service}.hello"),
        id: 8,
        describe: None,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
    };
    let opts = RunOptions {
        methods: vec![hello],
        ..Default::default()
    };
    let path = net.join(service).join("node.json");
    common::socket_fits_macos(&path);
    run_node(&path, opts).await.unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn in_dev_one_service_may_call_another() {
    let (d, net) = project();
    let (images, splat) = (net.join("images/node.json"), net.join("splat/node.json"));
    let before = std::fs::read_to_string(&images).unwrap();
    // from any folder of the project
    let out = ok(&d, "stack/services/images", &["allow", "images", "splat"]);

    // splat had no fixed port and has one now
    let at = json(&splat)["listen"][0].as_str().unwrap().to_string();
    assert!(
        at.starts_with("/ip4/127.0.0.1/tcp/") && !at.ends_with("/0"),
        "{at}"
    );
    assert!(out.contains(&at), "{out}");
    // only peers is new in the node.json of the caller
    let after = std::fs::read_to_string(&images).unwrap();
    let entry = json(&images)["peers"]["splat"]
        .as_str()
        .unwrap()
        .to_string();
    let peers = format!(",\n  \"peers\": {{\n    \"splat\": \"{entry}\"\n  }}");
    assert_eq!(after.replace(&peers, ""), before);
    let ticket = parse_ticket(&entry).unwrap();
    assert_eq!(ticket.peer_id, peer_of(&splat));
    assert_eq!(ticket.addrs, [parse_multiaddr(&at).unwrap()]);
    // a token for splat. only, bound to splat, for as long as possible
    let (code, expiry, bound) = own_token(&net, "images");
    assert!(code.contains("right_prefix(\"splat.\")"), "{code}");
    assert!(
        !code.contains("right(") && !code.contains("group("),
        "{code}"
    );
    let holder = hex::encode(&peer_of(&images).0);
    assert!(code.contains(&holder), "{code}");
    assert_eq!((days_left(expiry), &bound), (90, &ticket.peer_id));
    // nothing secret in the output
    let seed = std::fs::read_to_string(net.join("images/node.seed")).unwrap();
    assert!(!out.contains(seed.trim()) && !out.contains(&entry), "{out}");

    // again: a new token instead of the old one, node.json stays as it is
    let out = ok(
        &d,
        "stack",
        &["allow", "images", "splat", "--expires", "7d"],
    );
    assert!(out.contains("new token valid until"), "{out}");
    let (_, expiry, _) = own_token(&net, "images");
    assert_eq!(days_left(expiry), 7);
    assert_eq!(std::fs::read_to_string(&images).unwrap(), after);

    // images reaches splat by its name, splat does not reach images
    let (a, b) = (start(&net, "images").await, start(&net, "splat").await);
    let o = ConnectOptions::default();
    let peer = named_peer(&a, "splat").unwrap();
    let hi = vec![Value::Text("hi".into())];
    let r = node_call(&a, &peer, "splat.hello", hi.clone(), &o).await;
    assert_eq!(r.unwrap(), Value::Text("hi".into()));
    let e = node_call(&b, &a.peer_id, "images.hello", hi, &o).await;
    assert!(e.is_err());
    close_node(&a);
    close_node(&b);
}

/// The project on the computer of somebody else, from Git: without the network `dev`, but with who may
/// call whom in `project.json` (PLANUNG SA4). Their own `dev` gets the same permissions, with a root and
/// keys of its own.
#[tokio::test(flavor = "multi_thread")]
async fn another_developer_makes_a_dev_of_their_own() {
    let (d, net) = project();
    let out = ok(&d, "stack", &["allow", "images", "splat"]);
    assert!(out.contains("noted in project.json"), "{out}");
    let again = ok(&d, "stack", &["allow", "images", "splat"]);
    assert!(!again.contains("noted"), "{again}");
    ok(&d, "stack", &["allow", "splat", "images"]);
    ok(&d, "stack", &["deny", "splat", "images"]);

    let stack = d.0.join("work/stack");
    let pairs = json(&stack.join("project.json"));
    assert_eq!(pairs["allow"], serde_json::json!({"images": ["splat"]}));
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let other = Dir(common::base().join(format!("al-allow-{}", hex::encode(b))));
    let clone = other.0.join("work/stack");
    std::fs::create_dir_all(clone.join("services")).unwrap();
    std::fs::copy(stack.join("project.json"), clone.join("project.json")).unwrap();
    for s in ["images", "splat"] {
        let to = clone.join("services").join(s);
        copy_files(&stack.join("services").join(s), &to);
    }
    let e = error(&other, &["dev"]);
    assert!(
        e.contains("Create it with alligator new network dev"),
        "{e}"
    );
    let out = ok(&other, "stack", &["new", "network", "dev"]);
    assert!(out.contains("  images → splat\n"), "{out}");
    assert!(!out.contains("back up"), "{out}");

    let own = clone.join("networks/dev");
    assert_ne!(root_id_of(&own), root_id_of(&net));
    let (images, splat) = (own.join("images/node.json"), own.join("splat/node.json"));
    assert_ne!(peer_of(&splat), peer_of(&net.join("splat/node.json")));
    let (_, expiry, bound) = own_token(&own, "images");
    assert_eq!((days_left(expiry), &bound), (90, &peer_of(&splat)));
    // the ports of the templates may be in use on this computer
    for f in [&images, &splat] {
        let mut t = std::fs::read_to_string(f).unwrap();
        for (nr, any) in ["tcp/0", "udp/0/quic-v1"].into_iter().enumerate() {
            let fixed = json(f)["listen"][nr].as_str().unwrap().to_string();
            t = t.replacen(&fixed, &format!("/ip4/127.0.0.1/{any}"), 1);
        }
        std::fs::write(f, t).unwrap();
    }
    ok(&other, "stack", &["allow", "images", "splat"]);
    let (a, b) = (start(&own, "images").await, start(&own, "splat").await);
    assert_eq!(hello(&a).await, Ok(Value::Text("hi".into())));
    close_node(&a);
    close_node(&b);

    // a root from elsewhere: only the commands
    std::fs::remove_dir_all(&own).unwrap();
    let id = root_id_text(&root_id_of(&net));
    let out = ok(&other, "stack", &["new", "network", "dev", "--root", &id]);
    assert!(out.contains("  alligator allow images splat"), "{out}");
}

#[test]
fn another_network_needs_the_peer_ids_from_its_servers() {
    let (d, dev) = project();
    let missing = error(
        &d,
        &["network", "add", "splat", &peer_id_text(&peer_id(1, true))],
    );
    assert!(missing.contains("alligator new network prod"), "{missing}");
    ok(&d, "stack", &["new", "network", "prod"]);
    let net = dev.parent().unwrap().join("prod");
    let (caller, called) = (peer_id(1, true), peer_id(2, true));

    let allow = ["allow", "images", "splat", "--network", "prod"];
    let e = error(&d, &allow);
    let hint = "alligator network add images <peer-id>";
    assert!(e.contains(hint), "{e}");
    assert!(
        !net.join("images/node.seed").exists(),
        "no key for a server"
    );
    let text = peer_id_text(&caller);
    ok(&d, "stack", &["network", "add", "images", &text]);
    assert!(error(&d, &allow).contains("alligator network add splat"));

    // a peer ID without an address: allowed, with a hint
    let text = peer_id_text(&called);
    ok(&d, "stack", &["network", "add", "splat", &text]);
    let out = ok(&d, "stack", &allow);
    assert!(out.contains("no address of splat is known"), "{out}");
    let images = net.join("images/node.json");
    assert_eq!(json(&images)["peers"]["splat"], text.as_str());

    let called_before = std::fs::read_to_string(net.join("splat/node.json")).unwrap();
    // a ticket, and one more address: replaces the entry, the rest of net.json stays
    let addrs = ["/ip4/203.0.113.7/tcp/4101", "/dns4/example.org/tcp/4101"];
    let ticket = Ticket {
        peer_id: called.clone(),
        addrs: vec![parse_multiaddr(addrs[0]).unwrap()],
        static_ek: None,
    };
    let ticket = ticket_text(&ticket).unwrap();
    let old = json(&net.join("net.json"));
    let add = ["network", "add", "splat", &ticket, "--addr", addrs[1]];
    let out = ok(&d, "stack", &add);
    assert!(out.contains(&addrs.join(", ")), "{out}");
    let new = json(&net.join("net.json"));
    for k in ["v", "profile", "listen", "roots"] {
        assert_eq!(new[k], old[k], "{k}");
    }
    assert_eq!(new["peers"]["images"], old["peers"]["images"]);
    let out = ok(&d, "stack", &allow);
    assert!(out.contains("copy to the server of images"), "{out}");
    let entry = json(&images)["peers"]["splat"].clone();
    assert_eq!(entry, new["peers"]["splat"]);
    let entry = parse_ticket(entry.as_str().unwrap()).unwrap();
    let got: Vec<String> = (entry.addrs.iter())
        .map(|a| multiaddr_text(a).unwrap())
        .collect();
    assert_eq!(
        (entry.peer_id, got),
        (called.clone(), addrs.map(String::from).to_vec())
    );
    let (code, _, bound) = own_token(&net, "images");
    assert!(code.contains(&hex::encode(&caller.0)), "{code}");
    assert_eq!(bound, called);
    // the called service's settings and dev are untouched
    assert_eq!(
        std::fs::read_to_string(net.join("splat/node.json")).unwrap(),
        called_before
    );
    assert!(json(&dev.join("images/node.json")).get("peers").is_none());

    // a new key on the server: a new token, not a second one
    let text = peer_id_text(&peer_id(3, true));
    ok(&d, "stack", &["network", "add", "images", &text]);
    ok(&d, "stack", &allow);
    let (code, _, _) = own_token(&net, "images");
    assert!(code.contains(&hex::encode(&peer_id(3, true).0)), "{code}");

    // the wrong profile, no address, no such service, several networks
    let classic = peer_id_text(&peer_id(1, false));
    let e = error(&d, &["network", "add", "images", &classic]);
    assert!(e.contains("has the profile classic"), "{e}");
    for bad in ["/ip4/0.0.0.0/tcp/4100", "/ip4/203.0.113.7/tcp/0", "x:4100"] {
        let e = error(&d, &["network", "add", "images", &text, "--addr", bad]);
        assert!(e.contains(bad), "{e}");
    }
    let e = error(&d, &["network", "add", "video", &text]);
    assert!(e.contains("there is no video in the network prod"), "{e}");
    ok(&d, "stack", &["new", "network", "stage"]);
    let e = error(&d, &["network", "add", "images", &text]);
    assert!(e.contains("--network with one of: prod, stage"), "{e}");
}

fn peer_id(seed: u8, pq: bool) -> PeerId {
    let profile = if pq { Profile::Pq } else { Profile::Classic };
    create_identity(&[seed; 32], profile).unwrap().peer_id
}

/// A server of the network `prod` with an instance of a service: the folder as copied there, with a
/// key of its own. It answers `<service>.who` with its number.
async fn server(d: &Dir, net: &Path, service: &str, key: u8, port: Option<u16>) -> RunningNode {
    let own = d.0.join(format!("server-{key}"));
    copy_files(&net.join(service), &own.join(service));
    std::fs::copy(net.join("app.key"), own.join("app.key")).unwrap();
    let path = own.join(service).join("node.json");
    let mut c = json(&path);
    c["listen"] = serde_json::json!([format!("/ip4/127.0.0.1/tcp/{}", port.unwrap_or(0))]);
    c["mdns"] = false.into();
    c["local"] = false.into();
    std::fs::write(&path, c.to_string()).unwrap();
    let seed = format!("{}\n", format!("{key:02x}").repeat(32));
    std::fs::write(own.join(service).join("node.seed"), seed).unwrap();
    let who = ServiceMethod {
        name: format!("{service}.who"),
        id: 8,
        describe: None,
        handler: handler(move |_: Call| async move { Ok(Value::Int(key.into())) }),
    };
    let opts = RunOptions {
        methods: vec![who],
        ..Default::default()
    };
    run_node(&path, opts).await.unwrap()
}

/// Two servers with `splat` and two with `images` (PLANUNG SA5): a token for each instance of the
/// caller, and calls by name reach both of the called service.
#[tokio::test(flavor = "multi_thread")]
async fn several_instances_of_a_service_stand_under_one_name() {
    let (d, dev) = project();
    ok(&d, "stack", &["new", "network", "prod"]);
    let net = dev.parent().unwrap().join("prod");
    let ports = [free_port(), free_port()];
    let at = |i: usize| format!("/ip4/127.0.0.1/tcp/{}", ports[i]);
    let id = |n| peer_id_text(&peer_id(n, true));
    let add = |service: &str, n: u8, more: &[&str]| {
        let id = id(n);
        let all = [&["network", "add", service, &id][..], more].concat();
        ok(&d, "stack", &all)
    };
    let peers = || json(&net.join("net.json"))["peers"].clone();

    let out = add("splat", 11, &["--addr", &at(0)]);
    assert!(out.contains("alligator allow <caller> <service>"), "{out}");
    add("images", 21, &[]);
    let allow = ["allow", "images", "splat", "--network", "prod"];
    let out = ok(&d, "stack", &allow);
    assert!(!out.contains("instances"), "{out}");
    assert!(peers()["splat"].is_string());

    // a second instance of each: the permissions are to be given again
    let out = add("splat", 12, &["--also"]);
    let again = "run again and copy the files to the servers:\n  alligator allow images splat --network prod\n";
    assert!(out.contains("splat now has 2 instances"), "{out}");
    assert!(out.contains(again), "{out}");
    let out = add("images", 22, &["--also"]);
    assert!(out.contains(again), "{out}");
    // a known one gets its address, and is no third
    add("splat", 12, &["--addr", &at(1), "--also"]);
    assert_eq!(peers()["splat"].as_array().unwrap().len(), 2);
    let out = ok(&d, "stack", &allow);
    assert!(
        out.contains("images has 2 instances: each has a token of its own"),
        "{out}"
    );
    let images = net.join("images/node.json");
    assert_eq!(json(&images)["peers"]["splat"], peers()["splat"]);
    let held = load_held(&held_dir(&images)).unwrap();
    assert_eq!(held.len(), 2);
    for n in [21, 22] {
        let own: Vec<_> = (held.iter().filter(|b| is_holder(b, &peer_id(n, true).0))).collect();
        assert_eq!(own.len(), 1);
        let from = load_held_from(&images, &token_ref(&own[0].token)).unwrap();
        assert_eq!(
            (from.peer, from.devices),
            (peer_id(11, true), vec![peer_id(12, true)])
        );
    }

    let called = [
        server(&d, &net, "splat", 11, Some(ports[0])).await,
        server(&d, &net, "splat", 12, Some(ports[1])).await,
    ];
    let turns = BalanceOptions {
        mode: Some("roundRobin".into()),
        ..Default::default()
    };
    for key in [21, 22] {
        let n = server(&d, &net, "images", key, None).await;
        let mut seen = std::collections::BTreeSet::new();
        for _ in 0..4 {
            match named_call(&n, "splat", "splat.who", vec![], &turns).await {
                Ok(Value::Int(k)) => seen.insert(k),
                r => panic!("{key}: {r:?}"),
            };
        }
        assert_eq!(seen, [11, 12].into());
        close_node(&n);
    }
    called.iter().for_each(close_node);

    // taken back for all of them
    let out = ok(
        &d,
        "stack",
        &["deny", "images", "splat", "--network", "prod"],
    );
    for want in [
        "revocations/1.rev",
        "revocations/2.rev",
        "revocations/3.rev",
    ] {
        assert!(out.contains(want), "{want}: {out}");
    }
    assert!(json(&images)["peers"].get("splat").is_none());
    assert!(load_held(&held_dir(&images)).unwrap().is_empty());

    // without --also there is one again; a name stands for at most 16
    add("splat", 11, &[]);
    assert_eq!(peers()["splat"], id(11).as_str());
    let mut c = json(&net.join("net.json"));
    let many: Vec<String> = (30..46).map(id).collect();
    c["peers"]["splat"] = serde_json::json!(many);
    std::fs::write(net.join("net.json"), c.to_string()).unwrap();
    let e = error(&d, &["network", "add", "splat", &id(11), "--also"]);
    assert!(e.contains("more than 16 instances"), "{e}");
}

#[test]
fn errors_say_what_is_wrong_and_change_nothing() {
    let (d, net) = project();
    let state = || {
        ["images", "splat"].map(|s| std::fs::read_to_string(net.join(s).join("node.json")).unwrap())
    };
    let before = state();
    for (args, want) in [
        (
            &["allow", "images"][..],
            "alligator allow <caller> <service>",
        ),
        (&["allow", "images", "images"], "no permission for itself"),
        (
            &["allow", "images", "video"],
            "there is no video in the network dev",
        ),
        (&["allow", "../images", "splat"], "there is no ../images"),
        (
            &["allow", "images", "splat", "--network", "prod"],
            "there is no network prod; there are: dev",
        ),
        (
            &["allow", "images", "splat", "--expires", "91d"],
            "at most 90 days",
        ),
        (
            &["allow", "images", "splat", "--file", "other.root"],
            "the root of the network dev is not here",
        ),
        (
            &["network", "add", "splat"],
            "alligator network add <service>",
        ),
    ] {
        let e = error(&d, args);
        assert!(e.contains(want), "{args:?}: {e}");
    }
    // a wrong passphrase, and a root the service does not trust
    let (code, _, _) = run_as(
        &d,
        "stack",
        "falsche-lange-passphrase",
        &["allow", "images", "splat"],
    );
    assert_eq!(code, 1);
    ok(&d, "stack", &["root", "init", "--file", "other.root"]);
    let e = error(&d, &["allow", "images", "splat", "--file", "other.root"]);
    assert!(e.contains("splat does not trust this root"), "{e}");
    assert_eq!(state(), before);
    assert!(load_held(&net.join("images/held")).unwrap().is_empty());

    // the same key twice: copied by mistake
    std::fs::copy(net.join("images/node.seed"), net.join("splat/node.seed")).unwrap();
    let e = error(&d, &["allow", "images", "splat"]);
    assert!(e.contains("have the same peer ID"), "{e}");
    // outside of a project
    let (code, _, e) = run_as(&d, "", PASS, &["allow", "images", "splat"]);
    assert_eq!(code, 1, "{e}");
}

/// Copies the files of a folder into another one.
fn copy_files(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for e in std::fs::read_dir(from).unwrap() {
        let e = e.unwrap();
        if e.path().is_dir() {
            copy_files(&e.path(), &to.join(e.file_name()));
            continue;
        }
        std::fs::copy(e.path(), to.join(e.file_name())).unwrap();
    }
}

fn root_id_of(net: &Path) -> Vec<u8> {
    let root = json(&net.join("net.json"))["roots"][0].clone();
    parse_root_id_text(root.as_str().unwrap()).unwrap()
}

/// The answer of `splat.hello`, called by its name.
async fn hello(images: &RunningNode) -> Result<Value, u32> {
    let peer = named_peer(images, "splat").unwrap();
    let hi = vec![Value::Text("hi".into())];
    let o = ConnectOptions::default();
    let r = node_call(images, &peer, "splat.hello", hi, &o).await;
    r.map_err(|e| e.code as u32)
}

#[tokio::test(flavor = "multi_thread")]
async fn deny_takes_it_back_also_from_a_copy() {
    let (d, net) = project();
    let (images, splat) = (net.join("images/node.json"), net.join("splat/node.json"));
    // a refused caller is not to wait for ten seconds, and a busy computer is no refusal (SPEC
    // 9.2: the check of the rights is limited by wall-clock time); an own port, since another
    // test at the same time finds the same free one from 4100 on (none the system gives out by
    // itself)
    let t = std::fs::read_to_string(&splat).unwrap();
    let port = (20_000 + (std::process::id() % 10_000) as u16..)
        .find(|p| TcpListener::bind(("127.0.0.1", *p)).is_ok())
        .unwrap();
    let port = format!("/tcp/{port}");
    let quick = (t.replacen(
        "{",
        "{\n  \"limits\": {\"admissionS\": 1, \"datalogTimeMs\": 1000},",
        1,
    ))
    .replace("/tcp/0", &port);
    std::fs::write(&splat, quick).unwrap();
    let before = std::fs::read_to_string(&images).unwrap();
    let (allow, deny) = (["allow", "images", "splat"], ["deny", "images", "splat"]);

    // two tokens: the first one is only in a copy after the renewal
    ok(&d, "stack", &allow);
    let (held, copy) = (net.join("images/held"), d.0.join("copy"));
    copy_files(&held, &copy);
    let first = load_held(&copy).unwrap()[0].token.clone();
    ok(&d, "stack", &allow);
    let with_peers = std::fs::read_to_string(&images).unwrap();
    // the list next to the root knows both, but holds no token
    let list = std::fs::read_to_string(d.0.join("home/stack-dev.root.allowed")).unwrap();
    assert_eq!(list.matches("revocationId").count(), 2, "{list}");
    assert!(!list.contains(&hex::encode(&first)[..40]), "{list}");

    let (a, b) = (start(&net, "images").await, start(&net, "splat").await);
    assert_eq!(hello(&a).await, Ok(Value::Text("hi".into())));
    let out = ok(&d, "stack", &deny);
    assert!(out.contains("revoked tokens: 2"), "{out}");
    assert!(out.contains("already knows the revocation"), "{out}");
    // the caller has nothing left, its node.json is as before
    assert!(load_held(&held).unwrap().is_empty());
    assert_eq!(std::fs::read_dir(&held).unwrap().count(), 0);
    assert_eq!(std::fs::read_to_string(&images).unwrap(), before);
    // refused at once, also over the connection that is still open
    assert!(hello(&a).await.is_err());
    stop_node(&a).await;

    // a second time: no error, no passphrase
    let (code, out, err) = run_as(&d, "stack", "falsche-lange-passphrase", &deny);
    assert_eq!(code, 0, "{err}");
    assert!(out.contains("may already no longer call"), "{out}");

    // with the copy of the first token and the entry in node.json put back
    let put_back = || {
        copy_files(&copy, &held);
        std::fs::write(&images, &with_peers).unwrap();
    };
    put_back();
    let a = start(&net, "images").await;
    assert!(hello(&a).await.is_err());
    stop_node(&a).await;
    // splat still knows it after a restart
    stop_node(&b).await;
    let (a, b) = (start(&net, "images").await, start(&net, "splat").await);
    assert!(hello(&a).await.is_err());
    stop_node(&a).await;

    // allowed again: a new token counts
    ok(&d, "stack", &allow);
    let a = start(&net, "images").await;
    assert_eq!(hello(&a).await, Ok(Value::Text("hi".into())));
    stop_node(&a).await;
    stop_node(&b).await;

    // the same while splat does not run: it reads the revocation when it starts
    std::fs::remove_dir_all(&copy).unwrap();
    copy_files(&held, &copy);
    let out = ok(&d, "stack", &deny);
    assert!(out.contains("reads the revocation when it starts"), "{out}");
    put_back();
    let (a, b) = (start(&net, "images").await, start(&net, "splat").await);
    assert!(hello(&a).await.is_err());
    stop_node(&b).await;
    // it is the revocation that refuses: without it the copy would still count
    std::fs::remove_dir_all(net.join("splat/revocations")).unwrap();
    let b = start(&net, "splat").await;
    assert_eq!(hello(&a).await, Ok(Value::Text("hi".into())));
    stop_node(&a).await;
    stop_node(&b).await;
}

#[test]
fn deny_leaves_an_entry_that_is_not_from_allow() {
    let (d, net) = project();
    let images = net.join("images/node.json");
    let deny = ["deny", "images", "splat"];
    let out = ok(&d, "stack", &deny);
    assert!(out.contains("no permission from alligator allow"), "{out}");
    assert!(!d.0.join("home/stack-dev.root.allowed").exists());

    // changed by hand after allow
    ok(&d, "stack", &["allow", "images", "splat"]);
    let entry = json(&images)["peers"]["splat"]
        .as_str()
        .unwrap()
        .to_string();
    let own = peer_id_text(&parse_ticket(&entry).unwrap().peer_id);
    let t = std::fs::read_to_string(&images).unwrap();
    std::fs::write(&images, t.replace(&entry, &own)).unwrap();
    let out = ok(&d, "stack", &deny);
    assert!(out.contains("revoked tokens: 1"), "{out}");
    assert!(
        out.contains("under “peers” in networks/dev/images/node.json stays"),
        "{out}"
    );
    assert_eq!(json(&images)["peers"]["splat"], own.as_str());

    // there before allow: even if allow replaces it, deny does not take it away
    ok(&d, "stack", &["allow", "images", "splat"]);
    assert_eq!(json(&images)["peers"]["splat"], entry.as_str());
    let out = ok(&d, "stack", &deny);
    assert!(out.contains("node.json stays"), "{out}");
    assert_eq!(json(&images)["peers"]["splat"], entry.as_str());

    for (args, want) in [
        (&["deny", "images"][..], "alligator deny <caller> <service>"),
        (
            &["deny", "images", "video"],
            "there is no video in the network dev",
        ),
        (
            &["deny", "images", "splat", "--network", "prod"],
            "there is no network prod",
        ),
    ] {
        let e = error(&d, args);
        assert!(e.contains(want), "{args:?}: {e}");
    }
    // without the root nothing can be revoked, and nothing else changes
    ok(&d, "stack", &["allow", "images", "splat"]);
    let root = d.0.join("home/stack-dev.root");
    std::fs::rename(&root, d.0.join("home/away.root")).unwrap();
    let e = error(&d, &deny);
    assert!(e.contains("the root of the network dev is not here"), "{e}");
    assert_eq!(load_held(&net.join("images/held")).unwrap().len(), 1);
}

#[test]
fn deny_says_what_a_server_needs() {
    let (d, dev) = project();
    ok(&d, "stack", &["new", "network", "prod"]);
    let net = dev.parent().unwrap().join("prod");
    for (s, n) in [("images", 1), ("splat", 2)] {
        let peer = peer_id_text(&peer_id(n, true));
        ok(&d, "stack", &["network", "add", s, &peer]);
    }
    let on = |cmd| [cmd, "images", "splat", "--network", "prod"];
    ok(&d, "stack", &on("allow"));
    ok(&d, "stack", &on("allow"));
    let out = ok(&d, "stack", &on("deny"));
    for want in [
        "this counts only once splat has the revocation",
        "from networks/prod/splat: revocations/, roots/",
        "alligator node revocations put networks/prod/splat/revocations/1.rev",
        "alligator node revocations put networks/prod/splat/revocations/2.rev",
        "alligator allow images splat --network prod",
    ] {
        assert!(out.contains(want), "{want}: {out}");
    }
    // the files are what a node reads when it starts
    let root = root_id_of(&net);
    let dir = net.join("splat");
    let key = std::fs::read(dir.join(format!("roots/{}.pq", hex::encode(&root)))).unwrap();
    let config = RevocationRootConfig {
        root_id: root,
        root_pq_key: Some(key),
    };
    let s = create_revocation_store(
        vec![config],
        Some(dir.join("revocations")),
        std::time::Duration::ZERO,
        0,
    )
    .unwrap();
    assert_eq!(revoked_ids(&s).len(), 2);
    assert!(!dev.join("splat/revocations").exists());
}

#[test]
fn the_list_shows_who_may_call_whom() {
    let (d, net) = project();
    let ls = |args: &[&str]| {
        let mut all = vec!["allow", "ls"];
        all.extend(args);
        // it never asks for the passphrase
        let (code, out, err) = run_as(&d, "stack", "", &all);
        assert_eq!((code, err.as_str()), (0, ""), "{args:?}");
        out
    };
    let none = ls(&[]);
    assert!(
        none.contains("no service may call another one yet"),
        "{none}"
    );
    assert!(!net.join("images/held").exists(), "only read");

    ok(
        &d,
        "stack",
        &["allow", "images", "splat", "--expires", "5d"],
    );
    ok(&d, "stack", &["allow", "splat", "images"]);
    let out = ls(&[]);
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines[0], "network dev");
    assert_eq!(lines[1], "  images → splat   all methods   ends in 5 days");
    let until = "  splat → images   all methods   until 20";
    assert!(
        lines[2].starts_with(until) && lines[2].len() == until.len() + 8,
        "{out}"
    );
    let rest = "access.datalog):\n    images   users: images.*\n    splat    users: splat.*\n";
    assert!(out.contains(rest), "{out}");
    assert!(out.contains("to renew: alligator allow"), "{out}");
    assert!(
        out.contains("alligator invite ls --node networks/dev/"),
        "{out}"
    );
    // without names the same, in German with a German date
    let (_, same, _) = run_as(&d, "stack", "", &["allow"]);
    assert_eq!(same, out);
    let (_, de, _) = run_as(&d, "stack", "", &["allow", "ls", "--lang", "de"]);
    assert!(
        de.contains("  images → splat   alle Methoden   läuft in 5 Tagen ab"),
        "{de}"
    );
    assert!(
        de.contains("alle Methoden   bis ") && de.contains(".20"),
        "{de}"
    );
    // no token and no ticket in full
    let entry = json(&net.join("images/node.json"))["peers"]["splat"].clone();
    assert!(!out.contains(entry.as_str().unwrap()), "{out}");

    // without the list next to the root: from the tokens in held/
    let list = d.0.join("home/stack-dev.root.allowed");
    let kept = std::fs::read_to_string(&list).unwrap();
    std::fs::remove_file(&list).unwrap();
    assert_eq!(ls(&[]), out);
    std::fs::write(&list, "{").unwrap();
    assert!(ls(&[]).contains("stack-dev.root.allowed"));
    std::fs::write(&list, kept).unwrap();

    // revoked, expired; what cannot be read is named, not guessed
    ok(&d, "stack", &["deny", "images", "splat"]);
    let mut old = json(&list);
    for x in old["pairs"].as_array_mut().unwrap() {
        if x["caller"] == "splat" {
            x["tokens"][0]["expires"] = 1_000_000_000.into();
        }
    }
    std::fs::write(&list, old.to_string()).unwrap();
    let access = net.join("splat/access.datalog");
    std::fs::write(
        &access,
        "group_right(\"users\", \"splat.hello\");\nallow if true;",
    )
    .unwrap();
    let out = ls(&[]);
    assert!(
        out.contains("images → splat   all methods   revoked\n"),
        "{out}"
    );
    assert!(
        out.contains("splat → images   all methods   expired\n"),
        "{out}"
    );
    let bad = "not readable: networks/dev/splat/access.datalog (access.datalog, line 2";
    assert!(out.contains(bad) && !out.contains("splat.hello"), "{out}");

    // one service, one network
    ok(&d, "stack", &["new", "network", "prod"]);
    ok(&d, "stack", &["new", "service", "video", "--lang", "go"]);
    let out = ls(&[]);
    assert!(
        out.contains("network dev") && out.contains("network prod"),
        "{out}"
    );
    let out = ls(&["video", "--network", "dev"]);
    assert!(
        out.contains("video   users: video.*") && !out.contains("images"),
        "{out}"
    );
    assert!(!out.contains("network prod"), "{out}");
    let e = error(&d, &["allow", "ls", "audio"]);
    assert!(e.contains("there is no audio in any network"), "{e}");
}

#[test]
fn deny_uses_the_root_that_issued_the_token() {
    let (d, net) = project();
    ok(&d, "stack", &["root", "init", "--file", "other.root"]);
    let id = ok(&d, "stack", &["root", "show", "--file", "other.root"]);
    let id = id.split_whitespace().find(|w| w.starts_with("bq")).unwrap();
    for file in ["net.json", "splat/node.json"] {
        let file = net.join(file);
        let mut j = json(&file);
        j["roots"].as_array_mut().unwrap().push(id.into());
        std::fs::write(&file, j.to_string()).unwrap();
    }
    let with = |args: &[&'static str]| [args, &["--file", "other.root"]].concat();
    let (allow, deny) = (["allow", "images", "splat"], ["deny", "images", "splat"]);
    ok(&d, "stack", &with(&allow));

    // the root of the network cannot revoke it: said, and nothing changed
    let held = held_dir(&net.join("images/node.json"));
    let e = error(&d, &deny);
    assert!(e.contains("issued by another root of the network"), "{e}");
    assert!(e.contains(id), "{e}");
    assert_eq!(load_held(&held).unwrap().len(), 1);
    let log = std::fs::read(d.0.join("home/stack-dev.root.revocations")).unwrap();
    assert!(log.is_empty(), "nothing signed");
    assert!(!net.join("splat/revocations").exists());

    let out = ok(&d, "stack", &with(&deny));
    assert!(out.contains("revoked tokens: 1"), "{out}");
    assert!(load_held(&held).unwrap().is_empty());
    let root = parse_root_id_text(id).unwrap();
    let file = net.join("splat/revocations").join(hex::encode(root));
    assert!(file.exists());
    let out = ok(&d, "stack", &deny);
    assert!(out.contains("no permission from alligator allow"), "{out}");
}
