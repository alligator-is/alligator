use alligator_wire::*;
use serde_json::Value;

fn vectors() -> Value {
    let s = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../vectors/identity.json"
    ))
    .unwrap();
    serde_json::from_str(&s).unwrap()
}

fn hx(v: &Value) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

#[test]
fn identitaeten_aus_den_vektoren() {
    let v = vectors();
    for x in v["identities"].as_array().unwrap() {
        let seed: [u8; 32] = hx(&x["seed"]).try_into().unwrap();
        let c = create_identity(&seed, Profile::Classic).unwrap();
        let q = create_identity(&seed, Profile::Pq).unwrap();
        assert_eq!(c.ed25519_public.to_vec(), hx(&x["ed25519_public"]));
        assert_eq!(x25519_private(&seed).to_vec(), hx(&x["x25519_private"]));
        assert_eq!(
            peer_id_x25519(&c.peer_id).unwrap().to_vec(),
            hx(&x["x25519_public"])
        );
        assert_eq!(
            peer_id_x25519(&q.peer_id).unwrap().to_vec(),
            hx(&x["x25519_public"])
        );
        assert_eq!(c.peer_id.0, hx(&x["classic"]["peer_id"]));
        assert_eq!(
            peer_id_text(&c.peer_id),
            x["classic"]["text"].as_str().unwrap()
        );
        assert_eq!(mlkem_seed(&seed).to_vec(), hx(&x["pq"]["mlkem_seed"]));
        assert_eq!(q.mlkem.as_ref().unwrap().ek, hx(&x["pq"]["mlkem_ek"]));
        assert_eq!(q.peer_id.0, hx(&x["pq"]["peer_id"]));
        assert_eq!(peer_id_text(&q.peer_id), x["pq"]["text"].as_str().unwrap());
        assert_eq!(peer_id_ed25519(&q.peer_id), &c.ed25519_public[..]);
        assert_eq!(
            parse_peer_id_text(x["classic"]["text"].as_str().unwrap()).unwrap(),
            c.peer_id
        );
        assert_eq!(
            parse_peer_id_text(x["pq"]["text"].as_str().unwrap()).unwrap(),
            q.peer_id
        );
        verify_static_key(&q.peer_id, &hx(&x["pq"]["mlkem_ek"])).unwrap();
    }
}

#[test]
fn textform_in_grossbuchstaben() {
    let v = vectors();
    for x in v["text_valid"].as_array().unwrap() {
        assert_eq!(
            parse_peer_id_text(x["text"].as_str().unwrap()).unwrap().0,
            hx(&x["peer_id"])
        );
    }
}

#[test]
fn ungueltige_peer_ids_werden_abgelehnt() {
    let v = vectors();
    for x in v["invalid_peer_ids"].as_array().unwrap() {
        assert!(
            parse_peer_id(&hx(&x["peer_id"])).is_err(),
            "angenommen: {}",
            x["reason"]
        );
    }
}

#[test]
fn ungueltige_textformen_werden_abgelehnt() {
    let v = vectors();
    for x in v["invalid_texts"].as_array().unwrap() {
        assert!(
            parse_peer_id_text(x["text"].as_str().unwrap()).is_err(),
            "angenommen: {}",
            x["reason"]
        );
    }
}

#[test]
fn falscher_statischer_schluessel() {
    let v = vectors();
    let ids = v["identities"].as_array().unwrap();
    for x in v["static_key_mismatch"].as_array().unwrap() {
        let id = &ids[x["peer_id_of"].as_u64().unwrap() as usize];
        let p = PeerId(hx(&id[x["profile"].as_str().unwrap()]["peer_id"]));
        let ek = hx(&ids[x["mlkem_ek_of"].as_u64().unwrap() as usize]["pq"]["mlkem_ek"]);
        assert!(verify_static_key(&p, &ek).is_err());
    }
}

#[test]
fn seed_mit_falscher_laenge() {
    assert_eq!(
        create_identity(&[0u8; 31], Profile::Pq).err(),
        Some(IdentityError::SeedLength)
    );
}
