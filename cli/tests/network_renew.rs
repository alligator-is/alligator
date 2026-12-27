//! `alligator network renew` (SPEC 2.6, PLANUNG GS.4): the note signed with the root of the network,
//! its copies next to every `node.json`, exclusions and errors. That running nodes notice the file
//! and refuse excluded peers: `rust/tests/key_watch.rs` and `interop/new.ts`.

mod common;

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use alligator::authorizer::TokenBundle;
use alligator::identity::{PeerId, Profile, create_identity, peer_id_text};
use alligator::renewals::{
    KeyRing, RENEWAL_FAST_MS, RENEWAL_SPREAD_MS, RENEWALS_FILE, RenewalChange, RenewalSigner,
    RenewalTrust, TakeResult, app_key_id, is_excluded, load_key_ring, make_renewal, ring_at,
    ring_keys, save_key_ring, take_renewal,
};
use alligator::roots::{parse_root_id_text, parse_token_text};

const PASS: &str = "richtig-lange-passphrase";

/// A temporary folder with `work/` (working directory) and `home/` (roots).
struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn run(d: &Dir, cwd: &str, args: &[&str]) -> (i32, String) {
    let o = Command::new(env!("CARGO_BIN_EXE_alligator"))
        .args(args)
        .current_dir(d.0.join("work").join(cwd))
        .env("ALLIGATOR_HOME", d.0.join("home"))
        .env("ALLIGATOR_PASSPHRASE", PASS)
        .env("ALLIGATOR_LANG", "en")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let all = [o.stdout, o.stderr].concat();
    let all = String::from_utf8_lossy(&all).replace("\r\n", "\n");
    (o.status.code().unwrap_or(-1), all)
}

fn ok(d: &Dir, cwd: &str, args: &[&str]) -> String {
    let (code, out) = run(d, cwd, args);
    assert_eq!(code, 0, "{args:?}: {out}");
    out
}

fn error(d: &Dir, args: &[&str]) -> String {
    let (code, out) = run(d, "stack", args);
    assert_eq!(code, 1, "{args:?}: {out}");
    out
}

/// The project `stack` with the services images and splat; the folder of its network dev.
fn project() -> (Dir, PathBuf) {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let d = common::base().join(format!("al-renew-{}", hex::encode(b)));
    std::fs::create_dir_all(d.join("work")).unwrap();
    let d = Dir(d);
    ok(&d, "", &["new", "project", "stack"]);
    for s in ["images", "splat"] {
        ok(&d, "stack", &["new", "service", s, "--lang", "go"]);
    }
    let net = d.0.join("work/stack/networks/dev");
    (d, net)
}

fn start_key(dir: &Path) -> String {
    let t = std::fs::read_to_string(dir.join("app.key")).unwrap();
    t.trim().to_string()
}

fn ring(dir: &Path) -> KeyRing {
    load_key_ring(&dir.join(RENEWALS_FILE), &start_key(dir)).unwrap()
}

fn now() -> u64 {
    std::time::UNIX_EPOCH.elapsed().unwrap().as_millis() as u64
}

/// A peer that is no service of the project.
fn stranger(n: u8) -> PeerId {
    create_identity(&[n; 32], Profile::Pq).unwrap().peer_id
}

/// Every key of the ring but the one everybody starts with, for the check that none is shown.
fn secrets(r: &KeyRing) -> Vec<String> {
    let keys = r.keys.values().map(|k| k.key.clone());
    keys.chain([r.start.clone()]).collect()
}

#[test]
fn a_new_key_for_every_service_signed_with_the_root() {
    let (d, net) = project();
    let before = now();
    let out = ok(&d, "stack/services/images", &["network", "renew"]);

    let r = ring(&net);
    assert_eq!(r.renewals.len(), 1);
    let root = std::fs::read_to_string(net.join("net.json")).unwrap();
    let root: serde_json::Value = serde_json::from_str(&root).unwrap();
    let root = parse_root_id_text(root["roots"][0].as_str().unwrap()).unwrap();
    assert_eq!(r.renewals[0].renewal.signer, root);
    // the present key goes on for 7 days, then the new one applies
    let keys = ring_at(&r, now());
    let (next, from) = keys.next.clone().unwrap();
    assert_eq!(keys.active, start_key(&net));
    assert_eq!(keys.accept, [next.clone(), keys.active.clone()]);
    assert!((before..=now()).contains(&(from - RENEWAL_SPREAD_MS)));
    assert_eq!(ring_at(&r, from).active, next);

    // the same file for every service, no key in the output, only where it is
    let file = std::fs::read(net.join(RENEWALS_FILE)).unwrap();
    for s in ["images", "splat"] {
        assert_eq!(
            std::fs::read(net.join(s).join(RENEWALS_FILE)).unwrap(),
            file
        );
    }
    for k in secrets(&r) {
        assert!(!out.contains(&k), "{out}");
    }
    assert!(out.contains("networks/dev/renewals.key"), "{out}");
    assert!(out.contains("images, splat"), "{out}");
    assert!(out.contains("within 10 seconds"), "{out}");

    // Git does not see it
    let ignore = std::fs::read_to_string(d.0.join("work/stack/.gitignore")).unwrap();
    assert!(ignore.contains("networks/**/*.key"), "{ignore}");

    // a service that comes later has it from the start
    ok(&d, "stack", &["new", "service", "video", "--lang", "go"]);
    assert_eq!(ring_at(&ring(&net.join("video")), from).active, next);
}

#[test]
fn whoever_is_excluded_gets_no_copy_until_readmitted() {
    let (d, net) = project();
    // the key of images is only there after its first start
    let e = error(&d, &["network", "renew", "--exclude", "images"]);
    assert!(e.contains("peer ID of images"), "{e}");
    std::fs::write(
        net.join("images/node.seed"),
        format!("{}\n", "07".repeat(32)),
    )
    .unwrap();
    let images = stranger(7);
    let gone = peer_id_text(&stranger(9));

    let args = [
        "network",
        "renew",
        "--exclude",
        "images",
        "--exclude",
        &gone,
    ];
    let out = ok(&d, "stack", &[&args[..], &["--fast"]].concat());
    let r = ring(&net);
    assert!(is_excluded(&r, &images.0) && is_excluded(&r, &stranger(9).0));
    assert!(!is_excluded(&r, &stranger(8).0));
    let first = ring_keys(&r)[0];
    assert_eq!(first.from - first.seq, RENEWAL_FAST_MS);
    assert!(out.contains(&gone), "{out}");
    assert!(out.contains("without a copy: images"), "{out}");
    assert!(!net.join("images").join(RENEWALS_FILE).exists());
    assert_eq!(ring_keys(&ring(&net.join("splat"))).len(), 2);

    // back again: the other one stays excluded, and images learns both keys at once
    let out = ok(&d, "stack", &["network", "renew", "--readmit", "images"]);
    assert!(out.contains("readmitted"), "{out}");
    let r = ring(&net.join("images"));
    assert!(!is_excluded(&r, &images.0) && is_excluded(&r, &stranger(9).0));
    assert_eq!(ring_keys(&r).len(), 3);
}

#[test]
fn what_a_service_has_heard_of_in_the_meantime_counts_too() {
    let (d, net) = project();
    let gone = peer_id_text(&stranger(9));
    ok(&d, "stack", &["network", "renew", "--exclude", &gone]);
    // as if only the running splat had heard of it
    std::fs::remove_file(net.join(RENEWALS_FILE)).unwrap();
    std::fs::remove_file(net.join("images").join(RENEWALS_FILE)).unwrap();
    ok(&d, "stack", &["network", "renew"]);
    for dir in [net.clone(), net.join("images"), net.join("splat")] {
        let r = ring(&dir);
        assert!(is_excluded(&r, &stranger(9).0));
        assert_eq!(ring_keys(&r).len(), 3);
    }
}

/// A service writes what it has signed itself into its own folder: everybody else in the network would
/// refuse it, so the root does not sign it either. With the right to it the same renewal counts.
#[test]
fn a_service_cannot_get_something_signed_through_its_file() {
    let (d, net) = project();
    ok(&d, "stack", &["network", "renew"]);
    let file = net.join("splat").join(RENEWALS_FILE);
    let start = start_key(&net);
    let me = create_identity(&[5; 32], Profile::Pq).unwrap();
    let signed = |token: Option<TokenBundle>, out: u8, at: u64| {
        let mut r = load_key_ring(&file, &start).unwrap();
        let by = RenewalSigner::Identity {
            identity: &me,
            token: token.as_ref(),
        };
        let c = RenewalChange {
            out: vec![stranger(out).0],
            ..RenewalChange::default()
        };
        let (e, key) = make_renewal(&r, &by, at, &c, None).unwrap();
        let trust = |_: &_, _: &_| Some(RenewalTrust::default());
        assert_eq!(take_renewal(&mut r, &e, &[key], at, trust), TakeResult::Ok);
        save_key_ring(&file, &r).unwrap();
    };
    signed(None, 9, now());
    let out = ok(&d, "stack", &["network", "renew"]);
    assert!(out.contains("not taken over from"), "{out}");
    for dir in [net.clone(), net.join("splat")] {
        let r = ring(&dir);
        assert!(!is_excluded(&r, &stranger(9).0));
        assert_eq!((ring_keys(&r).len(), r.renewals.len()), (3, 1));
    }

    // a token of the root of the network with the right to it
    let id = peer_id_text(&me.peer_id);
    let to = d.0.join("work/right.token");
    let args = ["token", "issue", &id, "--right", "node.key.renew", "--out"];
    let root = d.0.join("home/stack-dev.root");
    let more = [to.to_str().unwrap(), "--file", root.to_str().unwrap()];
    ok(&d, "", &[&args[..], &more].concat());
    let text = std::fs::read_to_string(&to).unwrap();
    signed(Some(parse_token_text(text.trim()).unwrap()), 8, now());
    let out = ok(&d, "stack", &["network", "renew"]);
    assert!(!out.contains("not taken over"), "{out}");
    for dir in [net.clone(), net.join("images"), net.join("splat")] {
        assert!(is_excluded(&ring(&dir), &stranger(8).0));
    }
    // nothing is left over from writing
    let left = |x: &Path| x.to_string_lossy().ends_with(".tmp");
    for dir in [net.clone(), net.join("splat")] {
        assert!(
            !std::fs::read_dir(dir)
                .unwrap()
                .any(|e| left(&e.unwrap().path()))
        );
    }
}

#[test]
fn a_network_for_servers_says_what_to_copy() {
    let (d, dev) = project();
    ok(&d, "stack", &["new", "network", "prod"]);
    let net = dev.parent().unwrap().join("prod");
    let peer = peer_id_text(&stranger(5));
    ok(&d, "stack", &["network", "add", "images", &peer]);
    // two instances (PLANUNG SA5): the name of the service means both
    let peer = peer_id_text(&stranger(6));
    ok(&d, "stack", &["network", "add", "images", &peer, "--also"]);
    let on = |more: &[&str]| -> Vec<String> {
        let all = [&["network", "renew", "--network", "prod"], more].concat();
        all.iter().map(|x| x.to_string()).collect()
    };
    let args = on(&["--exclude", "images"]);
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = ok(&d, "stack", &args);
    assert!(
        out.contains("copy to one server that is connected to the others: renewals.key"),
        "{out}"
    );
    assert!(is_excluded(&ring(&net), &stranger(5).0));
    assert!(is_excluded(&ring(&net), &stranger(6).0));
    assert!(!net.join("images").join(RENEWALS_FILE).exists());
    assert!(net.join("splat").join(RENEWALS_FILE).exists());
    // another network of the project has nothing to do with it
    assert!(!dev.join(RENEWALS_FILE).exists());
}

#[test]
fn errors_change_nothing() {
    let (d, net) = project();
    let peer = peer_id_text(&stranger(3));
    let both = ["network", "renew", "--exclude", &peer, "--readmit", &peer];
    for (args, want) in [
        (&["network", "renew", "prod"][..], "goes after --network"),
        (&["network", "renew", "--network", "prod"], "prod"),
        (&["network", "renew", "--exclude", "nobody"], "nobody"),
        (&both, "after --exclude and after --readmit"),
        (&["network", "renew", "--file", "gone.root"], "gone.root"),
    ] {
        let e = error(&d, args);
        assert!(e.contains(want), "{args:?}: {e}");
    }

    // the root of another network counts nowhere in this one
    ok(&d, "stack", &["new", "network", "prod"]);
    let root = d.0.join("home/stack-prod.root");
    let e = error(&d, &["network", "renew", "--file", root.to_str().unwrap()]);
    assert!(e.contains("not one of the roots"), "{e}");
    assert!(!net.join(RENEWALS_FILE).exists());

    // a service with another key belongs to another network: a warning, no copy
    let other = net.join("splat");
    std::fs::write(other.join("app.key"), "another-key-0123456789abcdef\n").unwrap();
    let out = ok(&d, "stack", &["network", "renew"]);
    assert!(out.contains("another appKey"), "{out}");
    assert!(!other.join(RENEWALS_FILE).exists());
    assert_ne!(app_key_id(&start_key(&other)), app_key_id(&start_key(&net)));

    // a broken file is never overwritten in silence
    std::fs::write(net.join(RENEWALS_FILE), b"broken").unwrap();
    let e = error(&d, &["network", "renew"]);
    assert!(e.contains("renewals.key is broken"), "{e}");
    assert_eq!(std::fs::read(net.join(RENEWALS_FILE)).unwrap(), b"broken");
}
