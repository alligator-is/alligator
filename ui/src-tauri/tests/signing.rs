//! Signing in the app without Tauri (PLANUNG 61, step 5.3): root file, tokens, revocations and
//! tickets like `alligator root|token|ticket`, with the same files.

use alligator::identity::{Profile, create_identity, peer_id_text};
use alligator::issue::decrypt_root_file;
use alligator::renewals::{is_excluded, load_key_ring, ring_at};
use alligator::revocations::verify_revocation;
use alligator::roots::parse_root_id_text;
use alligator_ui::admin::AppError;
use alligator_ui::signing::*;
use serde_json::Value as J;
use std::path::PathBuf;

fn temp_dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("alligator-ui-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn json(s: &str) -> J {
    serde_json::from_str(s).unwrap()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

const PASS: &str = "correct horse battery";

#[test]
fn root_token_revocation() {
    let dir = temp_dir("signing");
    let keys = create_keys();
    let file = dir.join("keys").join("app.root");
    let path = file.to_string_lossy().to_string();

    assert_eq!(
        root_init(&keys, &path, "pq", "short").unwrap_err().code,
        "passphraseShort"
    );
    let info = json(&root_init(&keys, &path, "pq", PASS).unwrap());
    assert_eq!(info["profile"], "pq");
    assert_eq!(info["pqKey"].as_str().unwrap().len(), 1952 * 2);
    let root_id = info["rootId"].as_str().unwrap().to_string();
    // the same files as the command: encrypted key file and <file>.id
    let root = decrypt_root_file(&std::fs::read(&file).unwrap(), PASS).unwrap();
    assert_eq!(alligator::roots::root_id_text(&root.root_id), root_id);
    let id_file = format!("{path}.id");
    assert_eq!(std::fs::read_to_string(&id_file).unwrap().trim(), root_id);
    assert_eq!(
        root_init(&keys, &path, "pq", PASS).unwrap_err().code,
        "exists"
    );

    // locked and unlocked
    let list = json(&root_list(&keys));
    assert_eq!(list[0]["rootId"], root_id.as_str());
    assert!(list[0]["locksInS"].as_u64().unwrap() > 800);
    root_lock(&keys, &path);
    assert_eq!(json(&root_list(&keys)), J::Array(vec![]));
    let holder = peer_id_text(&create_identity(&[7u8; 32], Profile::Pq).unwrap().peer_id);
    let input = |expires_ms: i64, out: Option<String>| IssueInput {
        root: path.clone(),
        holder: holder.clone(),
        rights: vec!["echo".into()],
        prefixes: vec!["chat.".into()],
        groups: vec![],
        expires_ms,
        out,
        mandates: vec![],
    };
    let day = 86_400_000;
    assert_eq!(
        token_issue(&keys, &input(now_ms() + day, None))
            .unwrap_err()
            .code,
        "rootLocked"
    );
    assert_eq!(
        root_unlock(&keys, &path, "wrong passphrase!")
            .unwrap_err()
            .code,
        "passphraseWrong"
    );
    assert_eq!(
        root_unlock(&keys, "missing.root", PASS).unwrap_err().code,
        "rootFileMissing"
    );
    root_unlock(&keys, &path, PASS).unwrap();

    // issue: expiry checked, token written to a file
    assert_eq!(
        token_issue(&keys, &input(now_ms() - 1, None))
            .unwrap_err()
            .code,
        "expiryPast"
    );
    assert_eq!(
        token_issue(&keys, &input(now_ms() + 91 * day, None))
            .unwrap_err()
            .code,
        "expiryMax"
    );
    let token_file = dir.join("peer.token").to_string_lossy().to_string();
    let t =
        json(&token_issue(&keys, &input(now_ms() + 30 * day, Some(token_file.clone()))).unwrap());
    assert_eq!(t["seal"], true);
    assert_eq!(t["out"], token_file.as_str());
    assert_eq!(
        std::fs::read_to_string(&token_file).unwrap().trim(),
        t["token"].as_str().unwrap()
    );

    // inspect from the file against the .id file: one block, seal valid, Datalog with the rights
    let shown = json(&token_inspect(&token_file, &id_file).unwrap());
    assert_eq!(shown["seal"], "valid");
    assert_eq!(shown["blocks"].as_array().unwrap().len(), 1);
    let code = shown["blocks"][0]["code"].as_str().unwrap();
    assert!(
        code.contains("\"echo\"") && code.contains("\"chat.\""),
        "{code}"
    );
    assert!(shown["expiresMs"].as_i64().unwrap() > now_ms());

    // attenuate (no root key needed): a second block
    let r = json(
        &token_attenuate(
            &token_file,
            &root_id,
            &["echo".into()],
            Some(now_ms() + day),
            &None,
        )
        .unwrap(),
    );
    let shown = json(&token_inspect(r["token"].as_str().unwrap(), &root_id).unwrap());
    assert_eq!(shown["blocks"][1]["kind"], "attenuation");

    // revoke: entry in <root file>.revocations and as .rev file; twice is refused
    let rev = json(&token_revoke(&keys, &path, &token_file, 0, None, &None).unwrap());
    assert_eq!(rev["seq"], 1);
    let entry = std::fs::read(rev["out"].as_str().unwrap()).unwrap();
    let checked = verify_revocation(
        &entry,
        &root.root_id,
        root.mldsa.as_ref().map(|m| m.public_key.as_slice()),
    )
    .unwrap();
    assert_eq!(
        checked
            .revocation_id
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>(),
        rev["revocationId"].as_str().unwrap()
    );
    assert!(dir.join("keys").join("app.root.revocations").is_file());
    assert_eq!(
        token_revoke(
            &keys,
            &path,
            rev["revocationId"].as_str().unwrap(),
            0,
            None,
            &None
        )
        .unwrap_err()
        .code,
        "alreadyRevoked"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// A network that a master key manages: the app signs the renewal, next to node.json lies what the node reads.
#[test]
fn renew_the_network_key() {
    let dir = temp_dir("netkey");
    let keys = create_keys();
    let root = |name: &str| {
        let path = dir.join(name).to_string_lossy().to_string();
        let info = json(&root_init(&keys, &path, "classic", PASS).unwrap());
        (path, info["rootId"].as_str().unwrap().to_string())
    };
    let ((own, id), (other, _)) = (root("own.root"), root("other.root"));
    std::fs::write(dir.join("node.seed"), "67".repeat(32)).unwrap();
    let node = dir.join("node.json");
    std::fs::write(
        &node,
        serde_json::json!({
            "v": 1, "seed": "node.seed", "appKey": "first", "profile": "classic", "mdns": false,
            "listen": ["/ip4/127.0.0.1/tcp/4100"], "roots": [id],
        })
        .to_string(),
    )
    .unwrap();
    let node = node.to_string_lossy().to_string();
    let file = dir.join("renewals.key");
    let peer = |b: u8| create_identity(&[b; 32], Profile::Classic).unwrap().peer_id;
    let text = |b: u8| peer_id_text(&peer(b));
    let ring = || load_key_ring(&file, "first").unwrap();
    let renew = |root: &str, fast: bool, out: &[String], back: &[String]| {
        network_key_renew(&keys, root, &node, fast, out, back)
    };
    let code = |r: Result<String, AppError>| r.unwrap_err().code;

    // refused: a root this node does not know, the node itself, no peer ID; nothing is written
    assert_eq!(code(renew(&other, false, &[], &[])), "keyOtherRoot");
    assert_eq!(code(renew(&own, false, &[text(0x67)], &[])), "keyOwnNode");
    assert_eq!(code(renew(&own, false, &["b".into()], &[])), "peerInvalid");
    assert!(!file.exists());

    // 7 days ahead, with somebody excluded; no key in the answer
    let answer = renew(&own, false, &[text(5)], &[]).unwrap();
    let from = json(&answer)["from"].as_u64().unwrap() as i64;
    let days = (from - now_ms()) as f64 / 86_400_000.0;
    assert!((6.9..7.1).contains(&days), "{days}");
    assert_eq!(json(&answer).as_object().unwrap().len(), 1);
    assert!(is_excluded(&ring(), &peer(5).0) && !is_excluded(&ring(), &peer(6).0));
    let now = ring_at(&ring(), now_ms() as u64);
    assert_eq!((now.active.as_str(), now.accept.len()), ("first", 2));

    // after a theft in one hour, and the excluded one back
    let answer = renew(&own, true, &[], &[text(5)]).unwrap();
    let hours = (json(&answer)["from"].as_u64().unwrap() as i64 - now_ms()) as f64 / 3_600_000.0;
    assert!((0.9..1.1).contains(&hours), "{hours}");
    assert!(!is_excluded(&ring(), &peer(5).0));

    // locked: nothing is signed
    root_lock(&keys, &own);
    assert!(renew(&own, false, &[], &[]).is_err());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn tickets_with_qr() {
    let dir = temp_dir("tickets");
    std::fs::write(dir.join("node.seed"), "66".repeat(32)).unwrap();
    let node = |listen: &str, profile: &str| {
        std::fs::write(
            dir.join("node.json"),
            format!(r#"{{"v": 1, "seed": "node.seed", "appKey": "t", "profile": "{profile}", "listen": ["{listen}"], "mdns": false}}"#),
        )
        .unwrap();
        dir.join("node.json").to_string_lossy().to_string()
    };
    let path = node("/ip4/127.0.0.1/tcp/4100", "pq");
    let t = json(&ticket_create(&path, &[], false).unwrap());
    assert!(t["ticket"].as_str().unwrap().starts_with("alg1"));
    assert_eq!(t["addrs"], serde_json::json!(["/ip4/127.0.0.1/tcp/4100"]));
    assert!(t["qr"]["svg"].as_str().unwrap().starts_with("<svg"));
    assert_eq!(t["staticEk"], false);
    // given addresses win; with static key the ticket grows
    let t2 = json(&ticket_create(&path, &["/ip4/203.0.113.7/tcp/4100".into()], true).unwrap());
    assert_eq!(
        t2["addrs"],
        serde_json::json!(["/ip4/203.0.113.7/tcp/4100"])
    );
    assert_eq!(t2["staticEk"], true);
    assert!(t2["ticket"].as_str().unwrap().len() > t["ticket"].as_str().unwrap().len());
    // read back: the same peer
    let back = json(&ticket_inspect(t["ticket"].as_str().unwrap()).unwrap());
    assert_eq!(back["peer"], t["peer"]);
    assert_eq!(
        ticket_inspect("alg1nonsense").unwrap_err().code,
        "ticketInvalid"
    );
    assert_eq!(
        ticket_create(&path, &["no address".into()], false)
            .unwrap_err()
            .code,
        "notMultiaddr"
    );

    let path = node("/ip4/0.0.0.0/tcp/4100", "pq");
    assert_eq!(
        ticket_create(&path, &[], false).unwrap_err().code,
        "listenUnspecified"
    );
    // port 0: the system picks it when listening, of no use in a ticket
    let path = node("/ip4/127.0.0.1/tcp/0", "pq");
    assert_eq!(
        ticket_create(&path, &[], false).unwrap_err().code,
        "listenUnspecified"
    );
    let path = node("/ip4/127.0.0.1/tcp/4100", "classic");
    assert_eq!(
        ticket_create(&path, &[], true).unwrap_err().code,
        "staticEkPqOnly"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Both sides of a mandate (SPEC 8.13, PLANUNG DK32): issuing, tokens of the partner, taking it back.
#[test]
fn partner_mandates() {
    use alligator_ui::partner::*;
    const DAY: i64 = 86_400_000;
    let dir = temp_dir("partner");
    let keys = create_keys();
    let make = |name: &str, profile: &str| {
        let path = dir.join(name).join("app.root").display().to_string();
        let info = json(&root_init(&keys, &path, profile, PASS).unwrap());
        (path, info["rootId"].as_str().unwrap().to_string())
    };
    let (own, own_id) = make("own", "pq");
    let (other, other_id) = make("partner", "pq");
    let (_, classic_id) = make("classic", "classic");
    let list = || json(&partner_list(&own).unwrap());
    assert_eq!(list(), serde_json::json!([]));

    let input = |partner: &str, prefix: &str| PartnerInput {
        root: own.clone(),
        partner: partner.into(),
        prefixes: vec![prefix.into()],
        groups: vec!["org:partner".into()],
        days: 90,
        max_days: 7,
    };
    let code = |r: Result<String, AppError>| r.unwrap_err().code;
    let allow = |i: PartnerInput| ask_partner(i).and_then(|a| partner_allow(&keys, &a));
    assert_eq!(code(allow(input(&own_id, "shop."))), "partnerSelf");
    assert_eq!(code(allow(input(&classic_id, "shop."))), "partnerProfile");
    assert_eq!(code(allow(input("nonsense", "shop."))), "invalidArg");
    for never in ["admin.", "admin", "admin.status", ""] {
        assert_eq!(code(allow(input(&other_id, never))), "sign", "{never}");
    }
    assert!(list().as_array().unwrap().is_empty());
    // the question names everything, and what goes to methods of the node itself
    let ask = |partner: &str, prefix: &str| ask_partner(input(partner, prefix)).unwrap();
    let shown = ask_text(&ask(&other_id, "shop."), "en");
    let lines = format!(
        "Partner: {other_id}\nMandate: 90 days, each permission at most 7 days\nMaster key: app.root\nAllowed: shop.*, org:partner"
    );
    assert_eq!(shown, lines);
    for lang in ["de-CH", "fr", "it", "es", "xx"] {
        let t = ask_text(&ask(&other_id, "a\nb"), lang);
        assert!(t.contains(&other_id) && t.contains("a\u{fffd}b"), "{t}");
        assert_eq!(t.lines().count(), 4);
    }
    for (prefix, of_node) in [("shop.", false), ("node.", true), ("n", true)] {
        assert_eq!(ask(&other_id, prefix).of_node, of_node, "{prefix}");
    }
    let mut long = input(&other_id, "shop.");
    long.groups = (0..12).map(|i| format!("g{i}")).collect();
    assert_eq!(code(allow(long)), "partnerScopeLong");
    // what it shows is signed: a file with the root ID is read once
    let id_file = dir.join("other-id.txt");
    std::fs::write(&id_file, &other_id).unwrap();
    let asked = ask(id_file.to_str().unwrap(), "shop.");
    std::fs::write(&id_file, &classic_id).unwrap();

    let given = json(&partner_allow(&keys, &asked).unwrap());
    assert_eq!(given["partner"], other_id.as_str());
    let file = given["out"].as_str().unwrap().to_string();
    assert!(file.ends_with(".mandate") && given["text"].as_str().unwrap().starts_with("alm1"));
    // a second one of the same day does not take its place
    let more = json(&allow(input(&other_id, "shop.")).unwrap());
    assert_ne!(more["out"], given["out"]);
    assert_eq!(list().as_array().unwrap().len(), 2);
    assert_eq!(list()[0]["state"], "holds");

    // the partner sees what it may do and issues a token within it
    let shown = json(&mandate_inspect(&file).unwrap());
    assert_eq!(shown["issuer"], own_id.as_str());
    assert_eq!(shown["partner"], other_id.as_str());
    assert_eq!(shown["maxDays"], 7);
    assert_eq!(code(mandate_inspect("alm1nonsense")), "mandateInvalid");
    let holder = create_identity(&[9; 32], Profile::Pq).unwrap().peer_id;
    let issue = |root: &str, right: &str, days: i64| {
        token_issue(
            &keys,
            &IssueInput {
                root: root.into(),
                holder: peer_id_text(&holder),
                rights: vec![right.into()],
                prefixes: vec![],
                groups: vec![],
                expires_ms: now_ms() + days * DAY - 1000,
                out: None,
                mandates: vec![file.clone()],
            },
        )
    };
    assert_eq!(code(issue(&own, "shop.list", 7)), "mandateOtherPartner");
    assert_eq!(code(issue(&other, "chat.list", 7)), "mandateOutside");
    assert_eq!(code(issue(&other, "shop.list", 8)), "mandateMaxDays");
    let token = json(&issue(&other, "shop.list", 7).unwrap());
    let info = json(&token_inspect(token["token"].as_str().unwrap(), &other_id).unwrap());
    assert_eq!(info["mandates"][0]["issuer"], own_id.as_str());
    assert_eq!(info["mandates"][0]["state"], "holds");
    // it is bound to the issuer of the mandate: at the own nodes of the partner it says nothing
    let id: String = (parse_root_id_text(&own_id).unwrap().iter())
        .map(|b| format!("{b:02x}"))
        .collect();
    let bound = format!("check if mandate(hex:{id})");
    assert!(info["blocks"][0].to_string().contains(&bound));

    // everything back: one revocation for all mandates, also for a partner that is not in the list
    assert_eq!(code(partner_revoke(&keys, &own, &own_id)), "partnerSelf");
    let unknown = json(&partner_revoke(&keys, &own, &classic_id).unwrap());
    assert_eq!(unknown["mandates"], 0);
    let done = json(&partner_revoke(&keys, &own, &other_id).unwrap());
    assert_eq!(done["mandates"], 2);
    let root = decrypt_root_file(&std::fs::read(&own).unwrap(), PASS).unwrap();
    let key = root.mldsa.as_ref().map(|k| k.public_key.clone());
    let entry = std::fs::read(done["file"].as_str().unwrap()).unwrap();
    assert!(verify_revocation(&entry, &root.root_id, key.as_deref()).is_some());
    assert_eq!(list()[1]["state"], "revoked");
    assert_eq!(code(allow(input(&other_id, "shop."))), "partnerTakenBack");
    assert_eq!(
        code(partner_revoke(&keys, &own, &other_id)),
        "alreadyRevoked"
    );

    // the list belongs to the backup of the root
    let copy = dir.join("copy").display().to_string();
    let saved = json(&root_backup(&own, &copy).unwrap());
    assert!(
        saved["files"]
            .as_array()
            .unwrap()
            .contains(&"app.root.mandates".into())
    );
    std::fs::remove_dir_all(&dir).unwrap();
}
