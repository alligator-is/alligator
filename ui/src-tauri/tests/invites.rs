//! Invitations and links in the app (PLANUNG 68.6, step 4c.8): reading an invitation before
//! it is redeemed, a new node from an invitation, and links handed from
//! a second start to the running app.

use std::sync::mpsc;
use std::time::Duration;

use alligator::identity::{Profile, create_identity, peer_id_text};
use alligator::invite::{
    INVITE_CONFIRM, INVITE_DEVICE, INVITE_MUTUAL, Invite, invite_link, invite_text,
};
use alligator::multiaddr::parse_multiaddr;
use alligator_ui::deeplink::{
    Wish, ended, forward, is_link, link_arg, may_register, read_link, register, registered, serve,
    unregister,
};
use alligator_ui::invites::{held_info, invite_inspect, invite_net};
use alligator_ui::runner::{InitInput, node_init};
use serde_json::Value as J;

fn temp(name: &str) -> std::path::PathBuf {
    let d = std::env::temp_dir().join(format!("alligator-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn invite(profile: Profile, flags: u64, net: Option<&str>) -> (Invite, String) {
    let a = create_identity(&[7u8; 32], profile).unwrap();
    let inv = Invite {
        peer_id: a.peer_id.clone(),
        addrs: vec![parse_multiaddr("/ip4/127.0.0.1/tcp/4100").unwrap()],
        code: vec![9u8; 16],
        expires: 1_900_000_000,
        flags,
        net: net.map(str::to_string),
    };
    let text = invite_text(&inv).unwrap();
    (inv, text)
}

#[test]
fn inspect_shows_inviter_and_flags() {
    for profile in [Profile::Pq, Profile::Classic] {
        let (inv, text) = invite(profile, INVITE_CONFIRM | INVITE_MUTUAL, Some("secret"));
        let j: J = serde_json::from_str(&invite_inspect(&text).unwrap()).unwrap();
        assert_eq!(j["peer"], peer_id_text(&inv.peer_id));
        assert_eq!(
            j["profile"],
            if profile == Profile::Pq {
                "pq"
            } else {
                "classic"
            }
        );
        assert_eq!(j["addrs"][0], "/ip4/127.0.0.1/tcp/4100");
        assert_eq!(j["expires"], 1_900_000_000u64);
        assert_eq!(
            (
                j["confirm"].as_bool(),
                j["mutual"].as_bool(),
                j["device"].as_bool()
            ),
            (Some(true), Some(true), Some(false))
        );
        // whether the app key is inside, never the key itself
        assert_eq!(j["net"], true);
        assert!(!j.to_string().contains("secret"));
        // the same from a link, also in upper case as a QR code gives it, and https with '#'
        for t in [
            invite_link(&text),
            invite_link(&text).to_uppercase(),
            format!("https://example.org/join#{text}"),
        ] {
            let k: J = serde_json::from_str(&invite_inspect(&t).unwrap()).unwrap();
            assert_eq!(k, j);
        }
    }
    let bad = |t: &str| invite_inspect(t).unwrap_err().code;
    assert_eq!(bad("alg1abc"), "inviteInvalid");
    assert_eq!(bad(""), "inviteInvalid");
    let (_, text) = invite(Profile::Pq, 0, None);
    // the secret never in the path of an https link
    assert_eq!(bad(&format!("https://example.org/{text}")), "inviteInvalid");
}

#[test]
fn new_node_from_an_invitation_takes_key_and_profile() {
    let (_, text) = invite(
        Profile::Classic,
        INVITE_DEVICE | INVITE_MUTUAL,
        Some("netz-1"),
    );
    assert_eq!(
        invite_net(&text).unwrap(),
        ("netz-1".to_string(), "classic")
    );
    let d = temp("ui-invite-init");
    let path = node_init(&InitInput {
        dir: d.join("b").display().to_string(),
        app_key: "ignored".into(),
        profile: Some("pq".into()),
        invite: Some(invite_link(&text)),
        ..Default::default()
    })
    .unwrap();
    let cfg: J = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(cfg["appKeyFile"], "app.key");
    let key = std::fs::read_to_string(d.join("b/app.key")).unwrap();
    assert_eq!(key, "netz-1\n");
    assert_eq!(cfg["profile"], "classic");
    // without net there is nothing to join
    let (_, plain) = invite(Profile::Pq, 0, None);
    let e = node_init(&InitInput {
        dir: d.join("c").display().to_string(),
        invite: Some(plain),
        ..Default::default()
    })
    .unwrap_err();
    assert_eq!(e.code, "inviteNoNet");
    assert!(!d.join("c").exists());
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn held_info_needs_a_valid_ref() {
    let d = temp("ui-held");
    let node = d.join("node.json").display().to_string();
    assert_eq!(held_info(&node, "xyz").unwrap_err().code, "invalidArg");
    assert_eq!(
        held_info(&node, &"ab".repeat(16)).unwrap_err().code,
        "fileUnreadable"
    );
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn links_from_arguments() {
    let args = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(link_arg(args(&["app.exe", "--autostart"])), None);
    assert_eq!(
        link_arg(args(&["app.exe", "alligator://invite/ali1x"])).as_deref(),
        Some("alligator://invite/ali1x")
    );
    assert_eq!(
        link_arg(args(&["alligator://invite/ali1x"])),
        None,
        "the program itself is no link"
    );
    assert!(is_link("ALLIGATOR://INVITE/ALI1X"));
    assert!(!is_link("alligator://"));
    assert!(!is_link("https://example.org/#ali1x"));
    // Windows puts it into a command line (PLANUNG RA14)
    assert!(!is_link("alligator://invite/ali1x\" \"--autostart"));
    assert!(!is_link("alligator://invite/ali1x --autostart"));
    assert!(!is_link(&format!(
        "alligator://invite/{}",
        "a".repeat(3000)
    )));
}

/// The start that gets the link over its input instead of its arguments (PLANUNG RE7).
#[test]
fn link_from_the_input() {
    let read = |s: &str| read_link(s.as_bytes());
    let link = "alligator://invite/ali1x";
    assert_eq!(read(&format!("{link}\n")).as_deref(), Some(link));
    assert_eq!(read(&format!("{link}\r\nmore")).as_deref(), Some(link));
    for none in ["", "\n", "https://example.org/#ali1x\n"] {
        assert_eq!(read(none), None);
    }
    assert_eq!(read(&format!("alligator://{}\n", "a".repeat(3000))), None);
}

#[test]
fn second_start_hands_the_link_to_the_running_app() {
    let d = temp("ui-links");
    let link = |s: &str| Wish::Link(format!("alligator://invite/{s}"));
    // nobody running: the second start goes on by itself
    assert!(!forward(&d, &link("ali1a")));
    let (tx, rx) = mpsc::channel();
    let mine = serve(&d, move |l| tx.send(l).unwrap()).unwrap();
    for wish in [link("ali1a"), Wish::Show, Wish::Quiet] {
        assert!(forward(&d, &wish));
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), wish);
    }
    // a wrong secret or no link is refused
    let text = std::fs::read_to_string(d.join("instance")).unwrap();
    let port = text.split_whitespace().next().unwrap();
    std::fs::write(d.join("instance"), format!("{port} {}\n", "0".repeat(32))).unwrap();
    assert!(!forward(&d, &link("ali1b")));
    std::fs::write(d.join("instance"), &text).unwrap();
    let other = Wish::Link("https://example.org/#ali1c".into());
    assert!(!forward(&d, &other));
    assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
    // a stale file of an ended app: no answer, no hand-over
    std::fs::write(d.join("instance"), "1 00\n").unwrap();
    assert!(!forward(&d, &link("ali1d")));
    // the app removes its file when it ends, not that of a later one
    ended(&d, &mine);
    assert!(d.join("instance").exists());
    std::fs::write(d.join("instance"), &mine).unwrap();
    ended(&d, &mine);
    assert!(!d.join("instance").exists());
    let _ = std::fs::remove_dir_all(&d);
}

/// Somebody else on this computer has taken the port of an app that ended (PLANUNG RA4): they see
/// random numbers, neither the secret nor the link.
#[test]
fn a_link_does_not_go_to_a_stranger_on_the_old_port() {
    use std::io::{Read, Write};
    let d = temp("ui-links-old");
    let stranger = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = stranger.local_addr().unwrap().port();
    let secret = "ab".repeat(16);
    std::fs::write(d.join("instance"), format!("{port} {secret}\n")).unwrap();
    let seen = std::thread::spawn(move || {
        let (mut s, _) = stranger.accept().unwrap();
        let mut got = vec![0u8; 1024];
        let n = s.read(&mut got).unwrap();
        s.write_all(format!("{} {}\n", "0".repeat(32), "0".repeat(64)).as_bytes())
            .unwrap();
        let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
        let more = s.read(&mut got[n..]).unwrap_or(0);
        String::from_utf8_lossy(&got[..n + more]).into_owned()
    });
    assert!(!forward(&d, &Wish::Link("alligator://invite/ali1a".into())));
    let seen = seen.join().unwrap();
    assert_eq!(seen.trim().len(), 32, "only a random number: {seen}");
    assert!(!seen.contains(&secret) && !seen.contains("ali1"));
    let _ = std::fs::remove_dir_all(&d);
}

/// Who may take the scheme (PLANUNG RA14): not a build of a developer from an installed app.
#[test]
fn a_development_build_leaves_the_scheme_to_the_installed_app() {
    let me = std::env::current_exe().unwrap();
    let entry = |p: &std::path::Path| format!("\"{}\" \"%1\"", p.display());
    let (built, installed) = (
        temp("scheme").join("target/debug/app"),
        temp("scheme2").join("app"),
    );
    assert!(may_register(None, &built));
    assert!(
        may_register(Some(&entry(&installed)), &built),
        "its program is gone"
    );
    assert!(!may_register(Some(&entry(&me)), &built));
    assert!(may_register(Some(&entry(&me)), &installed));
    assert!(may_register(Some(&entry(&me)), &me));
}

#[test]
fn scheme_registration() {
    // own scheme name: the real registration "alligator" stays untouched
    let scheme = format!("alligator-test-{}", std::process::id());
    let exe = std::env::current_exe().unwrap();
    register(&scheme, &exe).unwrap();
    if cfg!(target_os = "macos") {
        // macOS takes the scheme from the app bundle (Info.plist): nothing to register at run time
        assert_eq!(registered(&scheme).unwrap(), None);
        return;
    }
    let got = registered(&scheme).unwrap().expect("registered");
    if cfg!(windows) {
        assert_eq!(got, format!("\"{}\" \"%1\"", exe.display()));
    }
    unregister(&scheme).unwrap();
    assert_eq!(registered(&scheme).unwrap(), None);
    unregister(&scheme).unwrap();
}
