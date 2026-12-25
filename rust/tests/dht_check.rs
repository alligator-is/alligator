//! Whom to check next against the independent model (vectors/dht-check.json, SPEC 2.3).

use alligator::{
    DhtChecks, create_dht_checks, dht_check_done, dht_check_forget, dht_check_next,
    dht_check_paused, dht_check_sweep, dht_check_want, dht_renew_due,
};
use serde_json::{Value, json};

fn vectors() -> Value {
    serde_json::from_str(include_str!("../../spec/vectors/dht-check.json")).unwrap()
}

#[test]
fn whom_to_check_next() {
    replay(false);
}

#[test]
fn forgetting_old_sources_changes_no_answer() {
    replay(true);
}

/// `sweep`: before each step the sources that count no more are forgotten (13.3).
fn replay(sweep: bool) {
    let v = vectors();
    let cases = v["cases"].as_array().unwrap();
    assert!(!cases.is_empty());
    for c in cases {
        let mut s: DhtChecks<String, String> = create_dht_checks();
        for (i, st) in c["steps"].as_array().unwrap().iter().enumerate() {
            let at = format!("{}, step {i}, sweep {sweep}", c["name"]);
            let text = |name: &str| st[name].as_str().unwrap_or_default().to_string();
            let yes = |name: &str| st[name].as_bool().unwrap();
            let clock = st["clock"].as_u64().unwrap_or(0);
            if sweep {
                dht_check_sweep(&mut s, clock);
            }
            match st["event"].as_str().unwrap() {
                "want" => {
                    let (key, source) = (text("key"), text("source"));
                    let got = dht_check_want(&mut s, key, source, yes("urgent"), clock);
                    assert_eq!(got.0, yes("wanted"), "{at}");
                    assert_eq!(got.1.unwrap_or_default(), text("dropped"), "{at}");
                }
                "next" => assert_eq!(json!(dht_check_next(&mut s, clock)), st["start"], "{at}"),
                "done" => dht_check_done(&mut s, &text("key"), yes("ok"), clock),
                "forget" => dht_check_forget(&mut s, &text("key")),
                "paused" => {
                    let got = dht_check_paused(&s, &text("key"), clock);
                    assert_eq!(got, yes("paused"), "{at}");
                }
                e => panic!("{at}: {e}"),
            }
        }
    }
}

#[test]
fn when_to_check_a_verified_contact_again() {
    let v = vectors();
    let all = v["renewals"].as_array().unwrap();
    assert!(!all.is_empty());
    for r in all {
        let n = |i: usize| r[i].as_u64().unwrap();
        let due = dht_renew_due(n(0), n(1), n(2));
        assert_eq!(due, r[3].as_bool().unwrap(), "{r}");
    }
}
