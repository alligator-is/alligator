use alligator::*;
use serde_json::Value as J;

fn load() -> J {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec/vectors/manifest.json");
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
fn manifest_vectors() {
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
            "accepted: {}",
            x["reason"]
        );
    }
    for x in f["invalid_encode"].as_array().unwrap() {
        assert!(
            encode_manifest(&methods(&x["methods"])).is_err(),
            "encoded: {}",
            x["reason"]
        );
    }
    for x in f["wrong_hash"].as_array().unwrap() {
        let r = verify_manifest(&Value::Bytes(hx(&x["hex"])), &hx(&x["manifest_hash"]));
        assert_eq!(r, Err(ManifestError::Hash), "accepted: {}", x["reason"]);
    }
    assert_eq!(
        verify_manifest(&Value::Text("not a bstr".into()), &manifest_hash(&[0x80])),
        Err(ManifestError::Invalid)
    );
    assert_eq!(find_method(&[], "echo"), None);
}

/// The error for own methods names them.
#[test]
fn faults_of_own_methods() {
    let text = |ms: &[(&str, u64)]| {
        let ms: Vec<Method> = (ms.iter())
            .map(|(name, id)| Method {
                name: (*name).into(),
                id: *id,
                kind: 0,
            })
            .collect();
        encode_manifest(&ms).unwrap_err().to_string()
    };
    for (ms, want) in [
        (
            &[("a.x", 8), ("a.y", 8)][..],
            r#"methods "a.x" and "a.y" have the same ID 8; every ID may be used once"#,
        ),
        (
            &[("a.x", 8), ("a.x", 9)],
            r#"two methods are called "a.x"; every name may be used once"#,
        ),
        (
            &[("a.x", 3)],
            r#"method "a.x": ID 3 is not allowed; use 8 or higher"#,
        ),
        (
            &[("$x", 8)],
            r#"method name "$x": not empty and without $ in front"#,
        ),
    ] {
        assert_eq!(text(ms), format!("invalid manifest: {want}"));
    }
}

#[test]
fn cache_with_lru() {
    let mut c = create_manifest_cache(2);
    let a = create_identity(&[1; 32], Profile::Classic).unwrap().peer_id;
    let b = create_identity(&[2; 32], Profile::Classic).unwrap().peer_id;
    let (h1, h2) = (manifest_hash(&[1]), manifest_hash(&[2]));
    let m = vec![Method {
        name: "echo".into(),
        id: 8,
        kind: KIND_CALL,
    }];
    let m = std::sync::Arc::new(m);
    cache_put(&mut c, &a, &h1, m.clone());
    cache_put(&mut c, &b, &h1, Default::default());
    assert_eq!(cache_get(&mut c, &a, &h2), None);
    assert_eq!(cache_get(&mut c, &a, &h1), Some(m.clone()));
    cache_put(&mut c, &a, &h2, m.clone()); // evicts (b, h1)
    assert_eq!(cache_get(&mut c, &b, &h1), None);
    assert_eq!(cache_len(&c), 2);
    assert_eq!(cache_get(&mut c, &a, &h1), Some(m.clone()));
    // also bounded by bytes: 68 for each of these; one that is too large alone does not stay
    let mut c = create_manifest_cache(2);
    c.max_bytes = 100;
    cache_put(&mut c, &a, &h1, m.clone());
    cache_put(&mut c, &a, &h2, m.clone());
    assert_eq!(cache_get(&mut c, &a, &h1), None);
    assert_eq!(cache_get(&mut c, &a, &h2), Some(m.clone()));
    cache_put(&mut c, &b, &h2, vec![m[0].clone(); 2].into());
    assert_eq!(cache_len(&c), 0);
    cache_put(&mut c, &b, &h1, m.clone());
    assert_eq!(cache_len(&c), 1);
}
