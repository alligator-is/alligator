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
