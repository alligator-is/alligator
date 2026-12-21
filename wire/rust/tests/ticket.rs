//! Tickets gegen vectors/ticket.json (SPEC 2).
use alligator_wire::*;
use serde_json::Value as J;

fn s<'a>(x: &'a J, k: &str) -> &'a str {
    x[k].as_str().unwrap()
}

#[test]
fn vektoren() {
    let raw = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../vectors/ticket.json"
    ))
    .unwrap();
    let v: J = serde_json::from_str(&raw).unwrap();
    for x in v["valid"].as_array().unwrap() {
        let profile = if s(x, "profile") == "pq" {
            Profile::Pq
        } else {
            Profile::Classic
        };
        let id = create_identity(&hex::decode(s(x, "seed")).unwrap(), profile).unwrap();
        let addrs: Vec<Vec<u8>> = x["addrs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| parse_multiaddr(a.as_str().unwrap()).unwrap())
            .collect();
        let ek = x["static_ek"].as_bool().unwrap();
        let t = Ticket {
            peer_id: id.peer_id.clone(),
            addrs: addrs.clone(),
            static_ek: ek.then(|| id.mlkem.as_ref().unwrap().ek.clone()),
        };
        let text = ticket_text(&t).unwrap();
        assert_eq!(text, s(x, "text"), "{}", s(x, "name"));
        let got = parse_ticket(&text).unwrap();
        assert_eq!(hex::encode(&got.peer_id.0), s(x, "peer_id"));
        assert_eq!(got.addrs, addrs);
        assert_eq!(got.static_ek.is_some(), ek);
    }
    for x in v["aliases"].as_array().unwrap() {
        let t = parse_ticket(s(x, "text")).unwrap();
        assert_eq!(ticket_text(&t).unwrap(), s(x, "is"), "{}", s(x, "name"));
    }
    for x in v["invalid"].as_array().unwrap() {
        assert!(
            parse_ticket(s(x, "text")).is_err(),
            "angenommen: {}",
            s(x, "name")
        );
    }
}
