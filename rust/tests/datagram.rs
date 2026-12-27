//! Encryption of the datagrams with fast data against vectors/datagram.json (SPEC 5.7).

use alligator::*;
use serde_json::Value as Json;

fn vectors() -> Json {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec/vectors/datagram.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn list<'a>(v: &'a Json, key: &str, least: usize) -> &'a [Json] {
    let l = v[key].as_array().unwrap();
    assert!(l.len() >= least, "{key}: vectors missing");
    l
}

fn text<'a>(x: &'a Json, key: &str) -> &'a str {
    x[key].as_str().unwrap()
}

fn un(x: &Json, key: &str) -> Vec<u8> {
    hex::decode(text(x, key)).unwrap()
}

fn key(x: &Json) -> [u8; 32] {
    un(x, "k").try_into().unwrap()
}

#[test]
fn keys_and_datagrams() {
    let v = vectors();
    for x in list(&v, "keys", 3) {
        assert_eq!(hex::encode(datagram_key(&key(x))), text(x, "key"));
    }
    for x in list(&v, "datagrams", 5) {
        let mut s = datagram_sealer(&key(x));
        s.n = text(x, "n").parse().unwrap();
        let (n, plaintext, msg) = (s.n, un(x, "plaintext"), un(x, "datagram"));
        assert_eq!(seal_datagram(&mut s, &plaintext).unwrap(), msg);
        let got = open_datagram(&mut datagram_opener(&key(x)), &msg);
        assert_eq!(got, Some((plaintext, n)));
    }
    for x in list(&v, "rejected", 11) {
        let got = open_datagram(&mut datagram_opener(&key(x)), &un(x, "datagram"));
        assert_eq!(got, None, "{}", text(x, "name"));
    }
}

#[test]
fn window() {
    for x in list(&vectors(), "windows", 10) {
        let (mut o, mut s) = (datagram_opener(&[1; 32]), datagram_sealer(&[1; 32]));
        let accepted = x["accepted"].as_array().unwrap();
        for (n, want) in list(x, "counters", 1).iter().zip(accepted) {
            s.n = n.as_str().unwrap().parse().unwrap();
            let msg = seal_datagram(&mut s, &[1]).unwrap();
            let mut forged = msg.clone();
            *forged.last_mut().unwrap() ^= 1; // takes no place
            assert_eq!(open_datagram(&mut o, &forged), None);
            let got = open_datagram(&mut o, &msg).is_some();
            assert_eq!(got, want.as_bool().unwrap(), "{}: {n}", text(x, "name"));
        }
    }
}

#[test]
fn contents() {
    for x in list(&vectors(), "contents", 14) {
        let ok = datagram_frame(&un(x, "plaintext")).is_some();
        assert_eq!(ok, x["ok"].as_bool().unwrap(), "{}", text(x, "name"));
    }
}

#[test]
fn counter_ends() {
    let mut s = datagram_sealer(&[1; 32]);
    s.n = u64::MAX;
    assert_eq!(seal_datagram(&mut s, &[]), None);
}
