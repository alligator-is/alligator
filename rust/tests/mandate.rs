//! Mandates for partners against vectors/mandate.json (SPEC 8.13), and issuing them.

use alligator::issue::create_root;
use alligator::*;
use serde_json::Value as J;

fn vectors() -> J {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec/vectors/mandate.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn unhex(v: &J) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

fn strings(v: &J) -> Vec<String> {
    serde_json::from_value(v.clone()).unwrap()
}

#[test]
fn mandate_vectors() {
    let v = vectors();
    let cases = v["cases"].as_array().unwrap();
    assert!(cases.len() >= 49);
    for c in cases {
        let entry = unhex(&c["entry"]);
        assert_eq!(read_mandate(&entry).is_some(), c["form"], "{}", c["name"]);
        let key = c["issuerPqKey"].as_str().map(|k| hex::decode(k).unwrap());
        let got = verify_mandate(&entry, key.as_deref());
        assert_eq!(got.is_some(), c["valid"], "{}", c["name"]);
        let Some(m) = got else { continue };
        let w = &c["mandate"];
        let want = Mandate {
            issuer: unhex(&w["issuer"]),
            partner: unhex(&w["partner"]),
            scope: RootScope {
                prefixes: strings(&w["scope"]["prefixes"]),
                groups: strings(&w["scope"]["groups"]),
                max_days: w["scope"]["maxDays"].as_u64().map(|d| d as u16),
            },
            from: w["from"].as_u64().unwrap(),
            until: w["until"].as_u64().unwrap(),
            nonce: unhex(&w["nonce"]).try_into().unwrap(),
            id: unhex(&w["id"]).try_into().unwrap(),
        };
        assert_eq!(m, want, "{}", c["name"]);
    }
    let m = read_mandate(&unhex(&cases[0]["entry"])).unwrap();
    for h in v["holds"].as_array().unwrap() {
        assert_eq!(
            mandate_holds(&m, h["now"].as_i64().unwrap()),
            h["holds"],
            "{h}"
        );
    }
}

#[test]
fn sign_mandates() {
    let v = vectors();
    let seed = |who: &str| <[u8; 32]>::try_from(unhex(&v["seeds"][who])).unwrap();
    for profile in [Profile::Classic, Profile::Pq] {
        let root = create_root(&seed("issuer"), profile).unwrap();
        let good = MandateGrant {
            partner: create_root(&seed("partner"), profile).unwrap().root_id,
            scope: RootScope {
                prefixes: vec!["shop.".into()],
                groups: Vec::new(),
                max_days: Some(30),
            },
            from: 1000,
            until: 2000,
        };
        let key = root.mldsa.as_ref().map(|m| m.public_key.clone());
        let issue = || {
            let b = sign_mandate(&root, &good).unwrap();
            verify_mandate(&b, key.as_deref()).unwrap()
        };
        let (a, b) = (issue(), issue());
        assert_eq!(
            (&a.issuer, &a.partner, &a.scope, a.from, a.until),
            (&root.root_id, &good.partner, &good.scope, 1000, 2000)
        );
        assert_ne!(a.id, b.id, "two mandates with the same ID");

        // nothing is signed that no node accepts
        type Change = fn(&mut MandateGrant);
        let changes: [(&str, Change); 8] = [
            ("all methods", |g| g.scope.prefixes = vec![String::new()]),
            ("admin", |g| g.scope.prefixes = vec!["admin.".into()]),
            ("31 days", |g| g.scope.max_days = Some(31)),
            ("0 days", |g| g.scope.max_days = Some(0)),
            ("without days", |g| g.scope.max_days = None),
            ("nothing", |g| g.scope.prefixes.clear()),
            ("no time", |g| g.until = g.from),
            ("366 days", |g| g.until = g.from + 366 * 86_400),
        ];
        for (name, change) in changes {
            let mut g = good.clone();
            change(&mut g);
            assert_eq!(
                sign_mandate(&root, &g).unwrap_err().code,
                "mandate",
                "{name}"
            );
        }
        let mut g = good.clone();
        g.partner = root.root_id.clone();
        assert_eq!(sign_mandate(&root, &g).unwrap_err().code, "mandate");
    }
    assert!(read_mandate(&vec![0; MAX_MANDATE_SIZE + 1]).is_none());
}

#[test]
fn mandate_texts() {
    let v = vectors();
    for c in v["texts"].as_array().unwrap() {
        let text = c["text"].as_str().unwrap();
        let got = parse_mandate_text(text);
        assert_eq!(got.is_some(), c["mandate"].is_string(), "{}", c["name"]);
        let Some(b) = got else { continue };
        assert_eq!(b.mandate, unhex(&c["mandate"]), "{}", c["name"]);
        let key = c["issuerPqKey"].as_str().map(|k| hex::decode(k).unwrap());
        assert_eq!(b.issuer_pq_key, key, "{}", c["name"]);
        assert_eq!(mandate_text(&b), text.trim().to_lowercase());
    }
}

/// The list next to the root file (11.3): what has ended goes out, and a partner loses all of them.
#[test]
fn list_of_mandates() {
    use alligator::issue::*;
    let dir = std::env::temp_dir().join(format!("al-mandates-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("root.root");
    let root = create_root(&[7; 32], Profile::Classic).unwrap();
    let partner = |seed: u8| create_root(&[seed; 32], Profile::Classic).unwrap().root_id;
    create_revocation_log(&file).unwrap();
    assert!(read_mandate_log(&root.root_id, &file).unwrap().is_empty());
    let grant = |seed: u8, from: u64, until: u64| MandateGrant {
        partner: partner(seed),
        scope: RootScope {
            prefixes: vec!["shop.".into()],
            groups: Vec::new(),
            max_days: Some(30),
        },
        from,
        until,
    };
    let sign = |seed: u8, from: u64, until: u64, now: i64| {
        let g = grant(seed, from, until);
        sign_mandate_logged(&root, &file, &g, now).unwrap().0
    };
    let old = sign(8, 1000, 2000, 1000);
    let [a, b, c] = [
        sign(8, 1500, 5000, 1500),
        sign(8, 1500, 6000, 1500),
        sign(9, 1500, 6000, 1500),
    ];
    let ids = |l: Vec<(Mandate, Vec<u8>)>| l.into_iter().map(|(m, _)| m.id).collect::<Vec<_>>();
    let list = || ids(read_mandate_log(&root.root_id, &file).unwrap());
    assert_eq!(list(), [old.id, a.id, b.id, c.id]);
    // at 2000 the first one has ended, and the second is revoked already
    revoke_logged(&root, &file, &a.id, a.until).unwrap();
    assert_eq!(partner_revoked(&file, &partner(8)), Ok(false));
    let year = 365 * 86_400;
    let done = revoke_partner(&root, &file, &partner(8), 2000)
        .unwrap()
        .unwrap();
    assert_eq!(
        (done.seq, done.until, done.mandates),
        (2, 2000 + year + 86_400, 1)
    );
    let r = verify_revocation(&done.entry, &root.root_id, None).unwrap();
    assert_eq!(r.revocation_id, partner_revocation_id(&partner(8)));
    assert_eq!(partner_revoked(&file, &partner(8)), Ok(true));
    assert_eq!(partner_revoked(&file, &partner(9)), Ok(false));
    assert_eq!(revoke_partner(&root, &file, &partner(8), 2000), Ok(None));
    // no mandate counts any more, so none is given
    let e = sign_mandate_logged(&root, &file, &grant(8, 2000, 7000), 2000).unwrap_err();
    assert_eq!(e.code, "partner-revoked");
    // also a partner the list does not know, or no longer
    let other = revoke_partner(&root, &file, &partner(10), 2000).unwrap();
    assert_eq!(other.map(|r| r.mandates), Some(0));
    // one that ends later than a new one could
    let late = sign(11, 1500, 1500 + year, 1500);
    let done = revoke_partner(&root, &file, &partner(11), 1000).unwrap();
    assert_eq!(done.map(|r| r.until), Some(late.until + 86_400));
    let d = sign(9, 2000, 7000, 2000);
    assert_eq!(list(), [a.id, b.id, c.id, late.id, d.id]);
    // of another root, or damaged: an error instead of an empty list
    assert!(read_mandate_log(&partner(8), &file).is_err());
    std::fs::write(mandate_log_path(&file), [0x44, 1]).unwrap();
    assert!(read_mandate_log(&root.root_id, &file).is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

/// Where the mandates of a root stand, and what a token with them may ask for (PLANUNG DK11, DK29).
#[test]
fn states_and_limits_for_tools() {
    use alligator::issue::MandateState as S;
    use alligator::issue::*;
    const DAY: i64 = 86_400;
    let dir = std::env::temp_dir().join(format!("alligator-mandate-states-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("r.root");
    let root = create_root(&[7; 32], Profile::Classic).unwrap();
    let partner = |n: u8| create_root(&[n; 32], Profile::Classic).unwrap().root_id;
    let now = 1_800_000_000;
    let sign = |p: u8, from: i64, until: i64, max_days: u16| {
        let g = MandateGrant {
            partner: partner(p),
            scope: RootScope {
                prefixes: vec!["shop.".into()],
                groups: vec!["org:partner".into()],
                max_days: Some(max_days),
            },
            from: from as u64,
            until: until as u64,
        };
        sign_mandate_logged(&root, &file, &g, from).unwrap().0
    };
    sign(1, now, now + 40 * DAY, 30);
    sign(2, now, now + 40 * DAY, 7);
    let states = |at: i64| -> Vec<S> {
        let l = issued_mandates(&root.root_id, &file, at).unwrap();
        l.into_iter().map(|(_, s)| s).collect()
    };
    assert_eq!(states(now), [S::Holds, S::Holds]);
    assert_eq!(states(now - DAY), [S::Later, S::Later]);
    let late = now + 20 * DAY;
    assert_eq!(states(late), [S::Renew, S::Renew]);
    // a newer one for the first partner: nothing to do there
    let new = sign(1, late, late + 90 * DAY, 30);
    assert_eq!(states(late), [S::Holds, S::Renew, S::Holds]);
    assert_eq!(states(now + 41 * DAY), [S::Over, S::Over, S::Holds]);
    // revoked: the older one of the partner has to be renewed again
    create_revocation_log(&file).unwrap();
    revoke_logged(&root, &file, &new.id, new.until).unwrap();
    assert_eq!(states(late), [S::Renew, S::Renew, S::Revoked]);
    // the whole partner: all of its own
    revoke_partner(&root, &file, &partner(1), late).unwrap();
    assert_eq!(states(late), [S::Revoked, S::Renew, S::Revoked]);

    std::fs::remove_dir_all(&dir).unwrap();
}

/// How long a token may hold under mandates, and what none of them allows.
#[test]
fn a_token_within_mandates() {
    use alligator::issue::*;
    const DAY: i64 = 86_400;
    let now = 1_800_000_000;
    let own = |l: &[&str]| -> Vec<String> { l.iter().map(ToString::to_string).collect() };
    let mandate = |prefixes: &[&str], groups: &[&str], max_days: u16, days: i64| {
        let root = create_root(&[7; 32], Profile::Classic).unwrap();
        let g = MandateGrant {
            partner: create_root(&[8; 32], Profile::Classic).unwrap().root_id,
            scope: RootScope {
                prefixes: own(prefixes),
                groups: own(groups),
                max_days: Some(max_days),
            },
            from: now as u64,
            until: (now + days * DAY) as u64,
        };
        read_mandate(&sign_mandate(&root, &g).unwrap()).unwrap()
    };
    let shop = mandate(&["shop."], &["org:partner"], 30, 40);
    let chat = mandate(&["chat."], &["org:partner"], 7, 40);
    let grant = |rights: &[&str], prefixes: &[&str], groups: &[&str]| Grant {
        rights: own(rights),
        prefixes: own(prefixes),
        groups: own(groups),
        ..Default::default()
    };
    let limit = |g: &Grant, l: &[&Mandate], now: i64| {
        let l: Vec<_> = l.iter().copied().cloned().collect();
        token_limit(g, &l, now)
    };
    let days = |n: i64| Ok(Some(n * DAY));
    let list = grant(&["shop.list"], &[], &[]);
    assert_eq!(limit(&list, &[], now), Ok(None), "without mandates");
    assert_eq!(limit(&list, &[&shop], now), days(30));
    let late = now + 20 * DAY;
    assert_eq!(limit(&list, &[&shop], late), days(20), "the mandate ends");

    // one mandate has to allow both the right and the time
    let both = [&shop, &chat];
    assert_eq!(limit(&list, &both, now), days(30));
    let talk = grant(&["chat.read"], &[], &[]);
    assert_eq!(limit(&talk, &both, now), days(7));
    let all = grant(&["shop.list", "chat.read"], &[], &["org:partner"]);
    assert_eq!(limit(&all, &both, now), days(7), "the one that ends first");
    let group = grant(&[], &[], &["org:partner"]);
    assert_eq!(limit(&group, &both, now), days(30));
    let wide = grant(&[], &["shop.", "shop.read.", "sh"], &[]);
    assert_eq!(limit(&wide, &both, now), days(30));
    let nothing = grant(&[], &[], &[]);
    assert_eq!(limit(&nothing, &both, now), days(30));

    let outside = |rights: &[&str], prefixes: &[&str], groups: &[&str]| {
        limit(&grant(rights, prefixes, groups), &[&shop], now).unwrap_err()
    };
    assert_eq!(outside(&["shop.list", "chat.read"], &[], &[]), "chat.read");
    assert_eq!(outside(&["shop"], &[], &[]), "shop");
    assert_eq!(outside(&[], &["chat."], &[]), "chat.");
    assert_eq!(outside(&[], &[], &["org:own"]), "org:own");
    assert_eq!(outside(&["admin.status"], &[], &[]), "admin.status");
}
