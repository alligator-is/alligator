//! Cross-check (step 3.1): tokens from alligator-admin (TypeScript) are read and decided
//! the same way in Rust; the revocation (SPEC 8.8, profile classic) is checked here.

use alligator::*;
use biscuit_auth::{Algorithm, AuthorizerBuilder, AuthorizerLimits, Biscuit, PublicKey};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde_json::Value as J;

const POLICIES: &str = r#"
allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;"#;

fn vectors() -> J {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec/vectors/tokens.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn unhex(v: &J) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

#[test]
fn tokens_from_the_admin() {
    let v = vectors();
    let pk = unhex(&v["root_public_key"]);
    let public = PublicKey::from_bytes(&pk, Algorithm::Ed25519).unwrap();
    let limits = AuthorizerLimits {
        max_facts: 1000,
        max_iterations: 100,
        max_time: std::time::Duration::from_millis(50),
        ..Default::default()
    };
    for (name, h) in v["tokens"].as_object().unwrap() {
        let raw = unhex(h);
        token_precheck(&raw, DEFAULT_TOKEN_LIMITS).unwrap();
        let t = Biscuit::from(&raw, public).unwrap();
        let ids: Vec<String> = t.revocation_identifiers().iter().map(hex::encode).collect();
        let want: Vec<String> = v["revocation_ids"][name]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap().to_string())
            .collect();
        assert_eq!(ids, want, "{name}");
    }
    for c in v["cases"].as_array().unwrap() {
        let raw = unhex(&v["tokens"][c["token"].as_str().unwrap()]);
        let t = Biscuit::from(&raw, public).unwrap();
        let code = format!(
            "peer(hex:{}); method({:?}); time({}); {} {}",
            c["peer"].as_str().unwrap(),
            c["method"].as_str().unwrap(),
            c["time"].as_str().unwrap(),
            v["authorizer"].as_str().unwrap(),
            POLICIES
        );
        let allowed = AuthorizerBuilder::new()
            .set_limits(limits.clone())
            .code(code.as_str())
            .and_then(|b| b.build(&t))
            .and_then(|mut a| a.authorize())
            .is_ok();
        assert_eq!(allowed, c["allow"].as_bool().unwrap(), "{}", c["name"]);
    }
}

#[test]
fn revocation_from_the_admin() {
    let v = vectors();
    let r = &v["revocation"];
    let Value::Array(parts) = decode_value(&unhex(&r["entry"])).unwrap() else {
        panic!("COSE_Sign1 expected")
    };
    let [
        Value::Bytes(prot),
        _,
        Value::Bytes(payload),
        Value::Bytes(sig),
    ] = parts.as_slice()
    else {
        panic!("COSE_Sign1 expected")
    };
    let want_prot = encode_value(&Value::Map(vec![(Value::Int(1), Value::Int(-8))])).unwrap();
    assert_eq!(prot, &want_prot);
    let tbs = encode_value(&Value::Array(vec![
        Value::Text("Signature1".into()),
        Value::Bytes(prot.clone()),
        Value::Bytes(b"alligator/2 revoke".to_vec()),
        Value::Bytes(payload.clone()),
    ]))
    .unwrap();
    let key = VerifyingKey::from_bytes(&unhex(&v["root_public_key"]).try_into().unwrap()).unwrap();
    let sig = Signature::from_slice(sig).unwrap();
    key.verify(&tbs, &sig).unwrap();
    let want_payload = encode_value(&Value::Array(vec![
        Value::Bytes(unhex(&v["root_id"])),
        Value::Int(r["seq"].as_u64().unwrap().into()),
        Value::Bytes(unhex(&r["revocation_id"])),
        Value::Int(r["until"].as_u64().unwrap().into()),
    ]))
    .unwrap();
    assert_eq!(payload, &want_payload);
    let mut bad = tbs.clone();
    bad[20] ^= 1;
    assert!(key.verify(&bad, &sig).is_err());
}

#[test]
fn text_form_of_the_tokens() {
    let v = vectors();
    let tt = &v["token_text"];
    assert!(!tt["valid"].as_array().unwrap().is_empty());
    for x in tt["valid"].as_array().unwrap() {
        let b = parse_token_text(x["text"].as_str().unwrap()).expect("valid");
        assert_eq!(hex::encode(b.token), x["token"].as_str().unwrap());
    }
    for x in tt["invalid"].as_array().unwrap() {
        assert!(
            parse_token_text(x["text"].as_str().unwrap()).is_none(),
            "accepted: {}",
            x["name"]
        );
    }
}
