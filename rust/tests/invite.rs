//! Invites against vectors/invite.json (PLANUNG 68, EL5–EL8, EL14).
use alligator::qr::{Ecc, qr_data};
use alligator::*;
use serde_json::Value as J;

fn s<'a>(x: &'a J, k: &str) -> &'a str {
    x[k].as_str().unwrap()
}

fn addrs(x: &J, k: &str) -> Vec<Vec<u8>> {
    x[k].as_array()
        .unwrap()
        .iter()
        .map(|a| parse_multiaddr(a.as_str().unwrap()).unwrap())
        .collect()
}

fn invite(x: &J) -> Invite {
    let profile = if s(x, "profile") == "pq" {
        Profile::Pq
    } else {
        Profile::Classic
    };
    let id = create_identity(&hex::decode(s(x, "seed")).unwrap(), profile).unwrap();
    Invite {
        peer_id: id.peer_id,
        addrs: if x.get("addrs").is_some() {
            addrs(x, "addrs")
        } else {
            vec![]
        },
        code: hex::decode(s(x, "code")).unwrap(),
        expires: x["expires"].as_u64().unwrap(),
        flags: x["flags"].as_u64().unwrap(),
        net: x.get("net").map(|n| n.as_str().unwrap().to_string()),
    }
}

fn vectors() -> J {
    let raw = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../spec/vectors/invite.json"
    ))
    .unwrap();
    serde_json::from_str(&raw).unwrap()
}

#[test]
fn invite_vectors() {
    let v = vectors();
    for x in v["valid"].as_array().unwrap() {
        let inv = invite(x);
        let text = invite_text(&inv).unwrap();
        assert_eq!(text, s(x, "text"), "{}", s(x, "name"));
        assert_eq!(parse_invite(&text).unwrap(), inv, "{}", s(x, "name"));
        assert_eq!(hex::encode(invite_code_hash(&inv.code)), s(x, "code_hash"));
        assert_eq!(invite_id(&inv.code), s(x, "id"));
    }
    for x in v["too_long"].as_array().unwrap() {
        let inv = invite(x);
        assert_eq!(
            invite_text(&inv),
            Err(InviteError::TooLong),
            "{}",
            s(x, "name")
        );
        assert_eq!(parse_invite(s(x, "text")).unwrap(), inv, "{}", s(x, "name"));
    }
    for x in v["fit"].as_array().unwrap() {
        let inv = invite(x);
        let (text, taken) = fit_invite(&inv, &addrs(x, "candidates")).unwrap();
        assert_eq!(text, s(x, "text"), "{}", s(x, "name"));
        assert_eq!(taken, addrs(x, "addrs"), "{}", s(x, "name"));
    }
    for x in v["aliases"].as_array().unwrap() {
        let inv = parse_invite(s(x, "text")).unwrap();
        assert_eq!(invite_text(&inv).unwrap(), s(x, "is"), "{}", s(x, "name"));
    }
    for x in v["invalid"].as_array().unwrap() {
        assert_eq!(
            parse_invite(s(x, "text")),
            Err(InviteError::Invalid),
            "accepted: {}",
            s(x, "name")
        );
    }
    for x in v["sas"].as_array().unwrap() {
        let n = invite_sas(
            &hex::decode(s(x, "code")).unwrap(),
            &PeerId(hex::decode(s(x, "peer_a")).unwrap()),
            &PeerId(hex::decode(s(x, "peer_b")).unwrap()),
        );
        assert_eq!(u64::from(n), x["sas"].as_u64().unwrap(), "{}", s(x, "name"));
        assert_eq!(invite_sas_text(n), s(x, "text"));
    }
    assert_eq!(invite_sas_text(7), "000 007");
}

/// Every created invite fits a QR code of version 10 with error correction M in
/// alphanumeric mode (EL7), the link of the app too if the prefix goes as a byte segment.
#[test]
fn invite_qr_version() {
    let v = vectors();
    for x in v["valid"].as_array().unwrap() {
        let up = s(x, "text").to_ascii_uppercase();
        let ver = qr_data(&up, Ecc::M).unwrap().version;
        assert!(ver <= 10, "{}: version {ver}", s(x, "name"));
    }
    let pq_relay = v["valid"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| s(x, "name") == "pq, relay address")
        .unwrap();
    assert_eq!(s(pq_relay, "profile"), "pq");
    assert!(s(pq_relay, "text").len() <= MAX_INVITE_CHARS);
}
