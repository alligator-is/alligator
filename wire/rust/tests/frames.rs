use alligator_wire::*;
use serde_json::Value as J;

fn load() -> J {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../vectors/frames.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn hx(v: &J) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

/// Baut einen Wert aus der typisierten Form der Vektoren.
fn from_typed(x: &J) -> Value {
    let v = &x["v"];
    match x["t"].as_str().unwrap() {
        "null" => Value::Null,
        "bool" => Value::Bool(v.as_bool().unwrap()),
        "int" => Value::Int(v.as_str().unwrap().parse().unwrap()),
        "float" => Value::Float(match v.as_str().unwrap() {
            "NaN" => f64::NAN,
            "Infinity" => f64::INFINITY,
            "-Infinity" => f64::NEG_INFINITY,
            "-0" => -0.0,
            s => s.parse().unwrap(),
        }),
        "bytes" => Value::Bytes(hx(v)),
        "text" => Value::Text(v.as_str().unwrap().into()),
        "array" => Value::Array(v.as_array().unwrap().iter().map(from_typed).collect()),
        "map" => Value::Map(
            v.as_array()
                .unwrap()
                .iter()
                .map(|p| (from_typed(&p[0]), from_typed(&p[1])))
                .collect(),
        ),
        t => panic!("unbekannter Typ {t}"),
    }
}

#[test]
fn kanonische_werte() {
    let f = load();
    assert_eq!(f["max_depth"].as_u64().unwrap() as usize, MAX_DEPTH);
    for x in f["values"].as_array().unwrap() {
        let name = x["name"].as_str().unwrap();
        assert_eq!(
            hex::encode(encode_value(&from_typed(&x["value"])).unwrap()),
            x["hex"].as_str().unwrap(),
            "{name}"
        );
        let back = decode_value(&hx(&x["hex"])).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(
            hex::encode(encode_value(&back).unwrap()),
            x["hex"].as_str().unwrap(),
            "{name}"
        );
    }
}

#[test]
fn ungueltige_werte() {
    for x in load()["invalid_values"].as_array().unwrap() {
        assert!(
            decode_value(&hx(&x["hex"])).is_err(),
            "angenommen: {}",
            x["reason"]
        );
    }
}

#[test]
fn frames() {
    for x in load()["frames"].as_array().unwrap() {
        let name = x["name"].as_str().unwrap();
        let frames = decode_frames(&hx(&x["hex"])).unwrap_or_else(|e| panic!("{name}: {e}"));
        let want = x["frames"].as_array().unwrap();
        assert_eq!(frames.len(), want.len(), "{name}");
        for (f, w) in frames.iter().zip(want) {
            assert_eq!(
                encode_value(&frame_value(f)).unwrap(),
                encode_value(&from_typed(w)).unwrap(),
                "{name}"
            );
        }
        assert_eq!(
            hex::encode(encode_frames(&frames).unwrap()),
            x["hex"].as_str().unwrap(),
            "{name}"
        );
    }
}

#[test]
fn ungueltige_frames() {
    for x in load()["invalid_frames"].as_array().unwrap() {
        assert!(
            decode_frames(&hx(&x["hex"])).is_err(),
            "angenommen: {}",
            x["reason"]
        );
    }
}

#[test]
fn echo_kostet_8_und_6_byte() {
    let call = Frame::Call {
        id: 5,
        method: 8,
        args: vec![Value::Text("hi".into())],
    };
    let done = Frame::Done {
        id: 5,
        result: Some(Value::Text("hi".into())),
    };
    assert_eq!(encode_frames(&[call]).unwrap().len(), 8);
    assert_eq!(encode_frames(&[done]).unwrap().len(), 6);
}

#[test]
fn doppelte_schluessel_und_bereich() {
    let m = Value::Map(vec![
        (Value::Int(1), Value::Null),
        (Value::Int(1), Value::Null),
    ]);
    assert_eq!(encode_value(&m), Err(CborError::Value));
    assert_eq!(encode_value(&Value::Int(1 << 64)), Err(CborError::Value));
    assert_eq!(
        encode_value(&Value::Map(vec![(Value::Null, Value::Null)])),
        Err(CborError::Value)
    );
}
