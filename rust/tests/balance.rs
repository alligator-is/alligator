//! Load balancing on the caller (step 4e.1) against vectors/balance.json, like js/src/balance.test.ts.

use alligator::*;
use serde_json::{Map, Value as J, json};

fn vectors() -> J {
    let t = std::fs::read_to_string("../spec/vectors/balance.json").unwrap();
    serde_json::from_str(&t).unwrap()
}

fn put(m: &mut Map<String, J>, k: &str, v: Option<J>) {
    if let Some(v) = v {
        m.insert(k.into(), v);
    }
}

fn hw_json(h: &Hw) -> J {
    let mut m = Map::new();
    put(
        &mut m,
        "cpu",
        h.cpu.as_ref().map(|c| {
            let mut x = Map::new();
            put(&mut x, "cores", c.cores.map(|n| json!(n)));
            put(&mut x, "score", c.score.map(|n| json!(n)));
            J::Object(x)
        }),
    );
    put(&mut m, "ram", h.ram.map(|n| json!(n)));
    put(
        &mut m,
        "gpu",
        h.gpu.as_ref().map(|g| {
            J::Array(
                g.iter()
                    .map(|g| json!({"vram": g.vram, "score": g.score, "api": g.api}))
                    .collect(),
            )
        }),
    );
    put(
        &mut m,
        "net",
        h.net.as_ref().map(|n| json!({"up": n.up, "down": n.down})),
    );
    J::Object(m)
}

fn load_json(l: &Load) -> J {
    let mut m = Map::new();
    put(&mut m, "cpu", l.cpu.map(|n| json!(n)));
    put(&mut m, "ram", l.ram.map(|n| json!(n)));
    put(&mut m, "net", l.net.map(|n| json!(n)));
    m.insert("open".into(), json!(l.open));
    m.insert("max".into(), json!(l.max));
    put(&mut m, "gpu", l.gpu.map(|n| json!(n)));
    put(&mut m, "vram", l.vram.map(|n| json!(n)));
    J::Object(m)
}

fn req_json(r: &Requirement) -> J {
    let mut m = Map::new();
    put(
        &mut m,
        "cpu",
        r.cpu.as_ref().map(|c| {
            let mut x = Map::new();
            put(&mut x, "cores", c.cores.map(|n| json!(n)));
            put(&mut x, "score", c.score.map(|n| json!(n)));
            put(&mut x, "free", c.free.map(|n| json!(n)));
            J::Object(x)
        }),
    );
    put(&mut m, "ram", r.ram.map(|n| json!(n)));
    put(
        &mut m,
        "gpu",
        r.gpu.as_ref().map(|g| {
            let mut x = Map::new();
            put(&mut x, "vram", g.vram.map(|n| json!(n)));
            put(&mut x, "score", g.score.map(|n| json!(n)));
            put(&mut x, "free", g.free.map(|n| json!(n)));
            put(&mut x, "api", g.api.as_ref().map(|a| json!(a)));
            J::Object(x)
        }),
    );
    put(
        &mut m,
        "net",
        r.net.as_ref().map(|n| {
            let mut x = Map::new();
            put(&mut x, "up", n.up.map(|v| json!(v)));
            put(&mut x, "down", n.down.map(|v| json!(v)));
            J::Object(x)
        }),
    );
    put(&mut m, "groups", r.groups.as_ref().map(|g| json!(g)));
    if !r.unknown.is_empty() {
        m.insert("unknown".into(), json!(r.unknown));
    }
    J::Object(m)
}

fn needs_json(n: &Needs) -> J {
    let mut m = Map::new();
    put(&mut m, "must", n.must.as_ref().map(req_json));
    put(&mut m, "should", n.should.as_ref().map(req_json));
    put(&mut m, "important", n.important.as_ref().map(|i| json!(i)));
    J::Object(m)
}

fn candidate(w: &J) -> Candidate {
    let mut c = Candidate {
        id: hex::decode(w["id"].as_str().unwrap()).unwrap(),
        rtt_ms: w["rttMs"].as_f64().unwrap(),
        own_open: w["ownOpen"].as_u64().unwrap(),
        load_age_ms: w["loadAgeMs"].as_f64().unwrap_or(0.0),
        state: w["state"].as_str().unwrap_or("").to_string(),
        groups: w["groups"]
            .as_array()
            .map(|a| a.iter().map(|g| g.as_str().unwrap().to_string()).collect()),
        ..Default::default()
    };
    if !w["load"].is_null() {
        let (l, hw) = parse_load(&json_value(&w["load"])).unwrap();
        c.load = Some(l);
        c.hw = hw;
    }
    if !w["hw"].is_null() {
        c.hw = Some(parse_hw(&json_value(&w["hw"])).unwrap());
    }
    if !w["measured"].is_null() {
        c.measured = Some(Measured {
            ms: w["measured"]["ms"].as_f64().unwrap(),
            count: w["measured"]["count"].as_u64().unwrap() as u32,
        });
    }
    c
}

fn id_of(r: Option<&Ranked>) -> J {
    r.map_or(J::Null, |r| json!(hex::encode(&r.candidate.id)))
}

#[test]
fn balance_choice_vectors() {
    let v = vectors();
    let cases = v["choice"].as_array().unwrap();
    assert!(cases.len() >= 10);
    for c in cases {
        let name = c["name"].as_str().unwrap();
        let needs = if c["needs"].is_null() {
            Needs::default()
        } else {
            parse_needs(&json_value(&c["needs"])).unwrap()
        };
        let cands: Vec<Candidate> = c["providers"]
            .as_array()
            .unwrap()
            .iter()
            .map(candidate)
            .collect();
        let baseline = if c["baseline"].is_null() {
            None
        } else {
            Some(parse_requirement(&json_value(&c["baseline"]), "baseline").unwrap())
        };
        let (ranked, excluded) = rank_baseline(&cands, &needs, baseline.as_ref());
        let want = c["expect"]["ranked"].as_array().unwrap();
        assert_eq!(ranked.len(), want.len(), "{name}");
        for (r, e) in ranked.iter().zip(want) {
            assert_eq!(
                hex::encode(&r.candidate.id),
                e["id"].as_str().unwrap(),
                "{name}"
            );
            assert_eq!(r.tier as u64, e["tier"].as_u64().unwrap(), "{name}");
            for (got, k) in [(r.f, "f"), (r.d, "d"), (r.cost, "cost")] {
                assert!(
                    (got - e[k].as_f64().unwrap()).abs() < 1e-6,
                    "{name} {k}: {got}"
                );
            }
        }
        let ex: Vec<J> = excluded
            .iter()
            .map(|e| json!({"id": hex::encode(&e.id), "reason": e.reason}))
            .collect();
        assert_eq!(J::Array(ex), c["expect"]["excluded"], "{name}");
        for p in c["expect"]["picks"].as_array().unwrap() {
            let got = id_of(pick_two(
                &ranked,
                p["u1"].as_f64().unwrap(),
                p["u2"].as_f64().unwrap(),
            ));
            assert_eq!(got, p["id"], "{name} pick {p}");
        }
        for k in c["expect"]["keys"].as_array().unwrap() {
            assert_eq!(
                id_of(by_key(&ranked, k["key"].as_str().unwrap())),
                k["id"],
                "{name} key {k}"
            );
        }
        for (turn, id) in c["expect"]["turns"].as_array().unwrap().iter().enumerate() {
            assert_eq!(&id_of(round_robin(&ranked, turn)), id, "{name} turn {turn}");
        }
    }
}

#[test]
fn balance_parse_vectors() {
    for p in vectors()["parse"].as_array().unwrap() {
        let name = p["name"].as_str().unwrap();
        let value = json_value(&p["value"]);
        let got: Result<J, BalanceFormat> = match p["what"].as_str().unwrap() {
            "load" => parse_load(&value).map(|(l, hw)| {
                let mut m = Map::new();
                m.insert("load".into(), load_json(&l));
                put(&mut m, "hw", hw.as_ref().map(hw_json));
                J::Object(m)
            }),
            "hw" => parse_hw(&value).map(|h| hw_json(&h)),
            _ => parse_needs(&value).map(|n| needs_json(&n)),
        };
        if p["ok"].as_bool().unwrap() {
            assert_eq!(got.unwrap(), p["result"], "{name}");
        } else {
            assert!(got.is_err(), "{name}");
        }
    }
}

#[test]
fn balance_health_retry_durations() {
    let v = vectors();
    for h in v["health"].as_array().unwrap() {
        let mut health = Health::new();
        let who = [9u8; 32];
        for e in h["events"].as_array().unwrap() {
            let t = e["t"].as_f64().unwrap();
            if let Some(o) = e["outcome"].as_str() {
                health.note_outcome(&who, o, t);
            } else if e["probe"].as_bool() == Some(true) {
                health.start_probe(&who);
            } else {
                assert_eq!(
                    health.state(&who, t),
                    e["query"].as_str().unwrap(),
                    "{} at {t}",
                    h["name"]
                );
            }
        }
    }
    for r in v["retry"].as_array().unwrap() {
        let got = may_retry(
            r["outcome"].as_str().unwrap(),
            r["idempotent"].as_bool().unwrap(),
            r["itemSeen"].as_bool().unwrap(),
        );
        assert_eq!(got, r["retry"].as_bool().unwrap(), "{r}");
    }
    let mut m = None;
    for d in v["durations"].as_array().unwrap() {
        let n = note_duration(m, d["ms"].as_f64().unwrap());
        assert!((n.ms - d["mean"].as_f64().unwrap()).abs() < 1e-6);
        assert_eq!(n.count as u64, d["count"].as_u64().unwrap());
        m = Some(n);
    }
}
