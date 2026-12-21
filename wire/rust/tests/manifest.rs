use alligator_wire::*;
use serde_json::Value as J;

fn load() -> J {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../vectors/manifest.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn hx(v: &J) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

fn methods(v: &J) -> Vec<Method> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|m| Method {
            name: m["name"].as_str().unwrap().into(),
            id: m["id"].as_u64().unwrap(),
            kind: m["kind"].as_u64().unwrap() as u8,
        })
        .collect()
}

#[test]
fn manifest_vektoren() {
    let f = load();
    for x in f["valid"].as_array().unwrap() {
        let name = x["name"].as_str().unwrap();
        let b = encode_manifest(&methods(&x["methods"])).unwrap();
        assert_eq!(hex::encode(&b), x["hex"].as_str().unwrap(), "{name}");
        assert_eq!(
            hex::encode(manifest_hash(&b)),
            x["manifest_hash"].as_str().unwrap(),
            "{name}"
        );
        let back = verify_manifest(&Value::Bytes(b), &hx(&x["manifest_hash"])).unwrap();
        let names: Vec<&str> = back.iter().map(|m| m.name.as_str()).collect();
        let want: Vec<&str> = x["sorted_names"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| n.as_str().unwrap())
            .collect();
        assert_eq!(names, want, "{name}");
        for m in &back {
            assert_eq!(find_method(&back, &m.name), Some(m), "{name}");
        }
    }
    for x in f["invalid"].as_array().unwrap() {
        assert!(
            decode_manifest(&hx(&x["hex"])).is_err(),
            "angenommen: {}",
            x["reason"]
        );
    }
    for x in f["invalid_encode"].as_array().unwrap() {
        assert!(
            encode_manifest(&methods(&x["methods"])).is_err(),
            "codiert: {}",
            x["reason"]
        );
    }
    for x in f["wrong_hash"].as_array().unwrap() {
        let r = verify_manifest(&Value::Bytes(hx(&x["hex"])), &hx(&x["manifest_hash"]));
        assert_eq!(r, Err(ManifestError::Hash), "angenommen: {}", x["reason"]);
    }
    assert_eq!(
        verify_manifest(&Value::Text("kein bstr".into()), &manifest_hash(&[0x80])),
        Err(ManifestError::Invalid)
    );
    assert_eq!(find_method(&[], "echo"), None);
}

#[test]
fn cache_mit_lru() {
    let mut c = create_manifest_cache(2);
    let a = create_identity(&[1; 32], Profile::Classic).unwrap().peer_id;
    let b = create_identity(&[2; 32], Profile::Classic).unwrap().peer_id;
    let (h1, h2) = (manifest_hash(&[1]), manifest_hash(&[2]));
    let m = vec![Method {
        name: "echo".into(),
        id: 8,
        kind: KIND_CALL,
    }];
    cache_put(&mut c, &a, &h1, m.clone());
    cache_put(&mut c, &b, &h1, vec![]);
    assert_eq!(cache_get(&mut c, &a, &h2), None);
    assert_eq!(cache_get(&mut c, &a, &h1), Some(m.clone()));
    cache_put(&mut c, &a, &h2, m.clone()); // verdrängt (b, h1)
    assert_eq!(cache_get(&mut c, &b, &h1), None);
    assert_eq!(cache_len(&c), 2);
    assert_eq!(cache_get(&mut c, &a, &h1), Some(m));
}
