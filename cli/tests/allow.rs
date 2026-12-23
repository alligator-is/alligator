//! `alligator allow` and `alligator network add` (PLANUNG PN1 step 4): token, `peers` in
//! node.json, renewal, other networks and errors. That services from `alligator new` really
//! call each other after it: `interop/new.ts`.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use alligator::authorizer::token_ref;
use alligator::cbor::Value;
use alligator::config::load_node_config;
use alligator::connmgr::ConnectOptions;
use alligator::identity::{PeerId, Profile, create_identity, peer_id_text};
use alligator::issue::{inspect_token, token_expiry};
use alligator::multiaddr::{multiaddr_text, parse_multiaddr};
use alligator::node::{held_dir, load_held, load_held_from, load_held_root};
use alligator::peers::named_peer;
use alligator::roots::parse_root_id_text;
use alligator::rpc::{Call, ServiceMethod, handler};
use alligator::run::{RunOptions, RunningNode, close_node, node_call, run_node};
use alligator::ticket::{Ticket, parse_ticket, ticket_text};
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
    let d = std::env::temp_dir().join(format!("al-allow-{}", hex::encode(b)));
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
        std::fs::write(&path, t.replace(&format!("/tcp/{port}"), "/tcp/0")).unwrap();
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
    run_node(&net.join(service).join("node.json"), opts)
        .await
        .unwrap()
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
    for k in ["v", "appKey", "profile", "listen", "roots"] {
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
