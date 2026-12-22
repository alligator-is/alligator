//! Argument schemas (step 3b.4) against vectors/schema.json, like js/src/schema.test.ts.

use alligator::*;

fn vectors() -> serde_json::Value {
    let t = std::fs::read_to_string("../spec/vectors/schema.json").unwrap();
    serde_json::from_str(&t).unwrap()
}

fn path_json(p: &[PathStep]) -> serde_json::Value {
    serde_json::Value::Array(
        p.iter()
            .map(|s| match s {
                PathStep::Index(i) => serde_json::json!(i),
                PathStep::Key(Value::Text(t)) => serde_json::json!(t),
                PathStep::Key(Value::Int(i)) => serde_json::json!(*i as i64),
                PathStep::Key(_) => serde_json::Value::Null,
            })
            .collect(),
    )
}

#[test]
fn vector_cases() {
    let v = vectors();
    for c in v["cases"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let value = decode_value(&hex::decode(c["value"].as_str().unwrap()).unwrap()).unwrap();
        let got = check_schema(&json_value(&c["schema"]), &value).map(|e| {
            serde_json::json!({"path": path_json(&e.path), "reason": e.reason, "message": schema_message(&e)})
        });
        let want = if c["error"].is_null() {
            None
        } else {
            Some(c["error"].clone())
        };
        assert_eq!(got, want, "{name}");
    }
}

#[test]
fn schemas_themselves() {
    let v = vectors();
    for w in v["wellformed"].as_array().unwrap() {
        let got = schema_fault(&json_value(&w["schema"]))
            .map(|f| format!("{}: {}", schema_path_text("schema", &f.path), f.reason));
        assert_eq!(got.as_deref(), w["fault"].as_str(), "{}", w["name"]);
    }
    for d in v["describes"].as_array().unwrap() {
        let got = describe_fault(&json_value(&d["describe"]));
        assert_eq!(got.as_deref(), d["fault"].as_str(), "{}", d["name"]);
    }
    for (name, _) in v["admin"].as_object().unwrap() {
        assert_eq!(
            describe_fault(&admin_describe(name).unwrap()),
            None,
            "{name}"
        );
    }
    let bad = create_service(vec![ServiceMethod {
        name: "x".into(),
        id: 8,
        handler: handler(|_c: Call| async { Ok(Value::Null) }),
        describe: Some(json_value(
            &serde_json::json!({"args": {"t": "tuple", "elems": [{"t": "bogus"}]}}),
        )),
    }]);
    assert_eq!(
        bad.err(),
        Some(ManifestError::Schema(
            "method x: schema args.elems[0].t: t".into()
        ))
    );
}

#[test]
fn admin_descriptions() {
    let v = vectors();
    let admin = v["admin"].as_object().unwrap();
    assert_eq!(admin.len(), 29);
    for (name, d) in admin {
        let ours = admin_describe(name).unwrap_or_else(|| panic!("{name} missing"));
        assert_eq!(
            encode_value(&ours).unwrap(),
            encode_value(&json_value(d)).unwrap(),
            "{name}"
        );
    }
}
