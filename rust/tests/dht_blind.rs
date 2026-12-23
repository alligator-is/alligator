//! Key blinding of the own DHT against vectors/dht-blind.json (SPEC 2.1, PLANUNG DH7).
use alligator::*;
use serde_json::Value as J;

fn vectors() -> J {
    let s = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../spec/vectors/dht-blind.json"
    ))
    .unwrap();
    serde_json::from_str(&s).unwrap()
}

fn s<'a>(x: &'a J, k: &str) -> &'a str {
    x[k].as_str().unwrap()
}

fn b(x: &J, k: &str) -> Vec<u8> {
    hex::decode(s(x, k)).unwrap()
}

fn b32(x: &J, k: &str) -> [u8; 32] {
    b(x, k).try_into().unwrap()
}

fn list<'a>(v: &'a J, k: &str, min: usize) -> &'a Vec<J> {
    let l = v[k].as_array().unwrap();
    assert!(l.len() >= min, "{k}: vectors missing");
    l
}

#[test]
fn blinded_keys_and_signatures() {
    let v = vectors();
    for x in list(&v, "valid", 5) {
        let name = s(x, "name");
        let peer = parse_peer_id(&b(x, "peer_id")).unwrap();
        assert_eq!(hex::encode(net_key(s(x, "app_key"))), s(x, "k_net"));
        let day = x["day"].as_u64().unwrap() as u32;
        let h = dht_blind_factor(&b(x, "k_net"), &peer, day);
        assert_eq!(hex::encode(h), s(x, "factor"), "{name}");
        let public = blind_public_key(peer_id_ed25519(&peer), &h).unwrap();
        assert_eq!(hex::encode(public), s(x, "blind_key"), "{name}");
        let k = create_blinded_key(&b32(x, "seed"), &h);
        assert_eq!(hex::encode(k.public_key), s(x, "blind_key"), "{name}");
        assert_eq!(hex::encode(k.scalar), s(x, "blind_scalar"), "{name}");
        assert_eq!(hex::encode(k.prefix), s(x, "blind_prefix"), "{name}");
        let msg = b(x, "message");
        let sig = sign_blinded(&k, &msg).unwrap();
        assert_eq!(hex::encode(sig), s(x, "signature"), "{name}");
        assert!(verify_ed25519(&b(x, "signature"), &msg, &public), "{name}");
        assert!(
            !verify_ed25519(&sig, &msg, peer_id_ed25519(&peer)),
            "{name}"
        );
    }
    for x in list(&v, "factors", 4) {
        let name = s(x, "name");
        let k = create_blinded_key(&b32(x, "seed"), &b32(x, "raw"));
        let id = create_identity(&b(x, "seed"), Profile::Classic).unwrap();
        let public = blind_public_key(&id.ed25519_public, &b32(x, "factor")).unwrap();
        assert_eq!(hex::encode(public), s(x, "blind_key"), "{name}");
        assert_eq!(hex::encode(k.public_key), s(x, "blind_key"), "{name}");
        assert_eq!(hex::encode(k.scalar), s(x, "blind_scalar"), "{name}");
        let msg = b(x, "message");
        let sig = sign_blinded(&k, &msg).unwrap();
        assert_eq!(hex::encode(sig), s(x, "signature"), "{name}");
        assert!(verify_ed25519(&sig, &msg, &public), "{name}");
    }
}

#[test]
fn rejected_keys_and_bad_signatures() {
    let v = vectors();
    for x in list(&v, "rejected_keys", 5) {
        let r = blind_public_key(&b(x, "key"), &[0; 32]);
        assert!(r.is_err(), "blinded: {}", s(x, "name"));
    }
    for x in list(&v, "bad_signatures", 8) {
        let ok = verify_ed25519(&b(x, "signature"), &b(x, "message"), &b(x, "blind_key"));
        assert!(!ok, "accepted: {}", s(x, "name"));
    }
}

/// Both ways to the blinded key agree, and the signature passes the check.
#[test]
fn random_keys() {
    for _ in 0..100 {
        let (mut seed, mut h, mut msg) = ([0u8; 32], [0u8; 32], [0u8; 32]);
        for x in [&mut seed, &mut h, &mut msg] {
            getrandom::fill(x).unwrap();
        }
        let k = create_blinded_key(&seed, &h);
        let id = create_identity(&seed, Profile::Classic).unwrap();
        let public = blind_public_key(&id.ed25519_public, &h).unwrap();
        assert_eq!(public, k.public_key, "seed {seed:?}, h {h:?}");
        let sig = sign_blinded(&k, &msg).unwrap();
        assert!(verify_ed25519(&sig, &msg, &public), "seed {seed:?}");
    }
}

/// Why a key with a torsion component is rejected: with `h` as the clamped integer (a multiple
/// of 8) the torsion falls away, with `h` reduced modulo L it stays. Without it both agree.
#[test]
fn torsion_makes_the_result_ambiguous() {
    use curve25519_dalek::constants::EIGHT_TORSION;
    use curve25519_dalek::edwards::CompressedEdwardsY;
    use curve25519_dalek::scalar::{Scalar, clamp_integer};
    let v = vectors();
    for x in list(&v, "factors", 4) {
        let id = create_identity(&b(x, "seed"), Profile::Classic).unwrap();
        let a = CompressedEdwardsY(id.ed25519_public).decompress().unwrap();
        let raw = b32(x, "raw");
        let reduced = Scalar::from_bytes_mod_order(clamp_integer(raw));
        assert_eq!(a.mul_clamped(raw), a * reduced);
        let twisted = a + EIGHT_TORSION[1];
        assert_eq!(twisted.mul_clamped(raw), a * reduced);
        // [h mod L]T vanishes only for h mod L = 0 mod 8
        let vanishes = reduced.to_bytes()[0].is_multiple_of(8);
        assert_eq!(twisted * reduced == a * reduced, vanishes);
        assert!(blind_public_key(&twisted.compress().to_bytes(), &raw).is_err());
    }
}
