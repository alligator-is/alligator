//! Argument-Schemas (Schritt 3b.4) gegen vectors/schema.json, wie js/src/schema.test.ts.

use alligator_wire::*;

fn vectors() -> serde_json::Value {
    let t = std::fs::read_to_string("../vectors/schema.json").unwrap();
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
fn vektoren() {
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
fn admin_beschreibungen() {
    let v = vectors();
    let admin = v["admin"].as_object().unwrap();
    assert_eq!(admin.len(), 17);
    for (name, d) in admin {
        let ours = admin_describe(name).unwrap_or_else(|| panic!("{name} fehlt"));
        assert_eq!(
            encode_value(&ours).unwrap(),
            encode_value(&json_value(d)).unwrap(),
            "{name}"
        );
    }
}
