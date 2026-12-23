//! Invitations and links in the app (PLANUNG 68.6, step 4c.8): reading an invitation before
//! it is redeemed, the comparison number, a new node from an invitation, and links handed from
//! a second start to the running app.

use std::sync::mpsc;
use std::time::Duration;

use alligator::identity::{Profile, create_identity, peer_id_text};
use alligator::invite::{
    INVITE_CONFIRM, INVITE_DEVICE, INVITE_MUTUAL, Invite, invite_link, invite_sas, invite_sas_text,
    invite_text,
};
use alligator::multiaddr::parse_multiaddr;
use alligator_ui::deeplink::{forward, is_link, link_arg, register, registered, serve, unregister};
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
fn inspect_shows_inviter_flags_and_comparison_number() {
    for profile in [Profile::Pq, Profile::Classic] {
        let (inv, text) = invite(profile, INVITE_CONFIRM | INVITE_MUTUAL, Some("geheim"));
        let b = create_identity(&[8u8; 32], profile).unwrap();
        let j: J =
            serde_json::from_str(&invite_inspect(&text, Some(&peer_id_text(&b.peer_id))).unwrap())
                .unwrap();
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
        assert!(!j.to_string().contains("geheim"));
        assert_eq!(
            j["sas"],
            invite_sas_text(invite_sas(&inv.code, &inv.peer_id, &b.peer_id))
        );
        // the same from a link, also in upper case as a QR code gives it, and https with '#'
        for t in [
            invite_link(&text),
            invite_link(&text).to_uppercase(),
            format!("https://example.org/join#{text}"),
        ] {
            let k: J = serde_json::from_str(&invite_inspect(&t, None).unwrap()).unwrap();
            assert_eq!(k["peer"], j["peer"]);
            assert!(k["sas"].is_null());
        }
    }
    let bad = |t: &str| invite_inspect(t, None).unwrap_err().code;
    assert_eq!(bad("alg1abc"), "inviteInvalid");
    assert_eq!(bad(""), "inviteInvalid");
    let (_, text) = invite(Profile::Pq, 0, None);
    // the secret never in the path of an https link
    assert_eq!(bad(&format!("https://example.org/{text}")), "inviteInvalid");
    assert_eq!(
        invite_inspect(&text, Some("kein")).unwrap_err().code,
        "peerInvalid"
    );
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
    assert_eq!(cfg["appKey"], "netz-1");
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
    assert!(!is_link(&format!(
        "alligator://invite/{}",
        "a".repeat(3000)
    )));
}

#[test]
fn second_start_hands_the_link_to_the_running_app() {
    let d = temp("ui-links");
    // nobody running: the second start goes on by itself
    assert!(!forward(&d, "alligator://invite/ali1a"));
    let (tx, rx) = mpsc::channel();
    serve(&d, move |l| tx.send(l).unwrap()).unwrap();
    assert!(forward(&d, "alligator://invite/ali1a"));
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(5)).unwrap(),
        "alligator://invite/ali1a"
    );
    // a wrong secret or no link is refused
    let text = std::fs::read_to_string(d.join("instance")).unwrap();
    let port = text.split_whitespace().next().unwrap();
    std::fs::write(d.join("instance"), format!("{port} {}\n", "0".repeat(32))).unwrap();
    assert!(!forward(&d, "alligator://invite/ali1b"));
    std::fs::write(d.join("instance"), &text).unwrap();
    assert!(!forward(&d, "https://example.org/#ali1c"));
    assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
    // a stale file of an ended app: no answer, no hand-over
    std::fs::write(d.join("instance"), "1 00\n").unwrap();
    assert!(!forward(&d, "alligator://invite/ali1d"));
    let _ = std::fs::remove_dir_all(&d);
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
