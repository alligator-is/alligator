//! Texts of `$describe` in several languages (SPEC 7.2, PLANUNG MB2 to MB7), like
//! js/src/describe-text.test.ts.

use alligator::*;
use std::sync::Arc;
use tokio::net::TcpListener;

fn vectors() -> serde_json::Value {
    let t = std::fs::read_to_string("../spec/vectors/schema.json").unwrap();
    serde_json::from_str(&t).unwrap()
}

fn list<'a>(v: &'a serde_json::Value, k: &str, min: usize) -> &'a [serde_json::Value] {
    let l = v[k].as_array().unwrap();
    assert!(l.len() > min, "{k}: vectors missing");
    l
}

fn same(a: &Value, b: &Value) -> bool {
    encode_value(a).unwrap() == encode_value(b).unwrap()
}

fn ask_args(x: &serde_json::Value) -> Vec<Value> {
    let b = hex::decode(x["args"].as_str().unwrap()).unwrap();
    let Value::Array(args) = decode_value(&b).unwrap() else {
        panic!("no list")
    };
    args
}

#[test]
fn text_vectors() {
    let v = vectors();
    for x in list(&v, "texts", 20) {
        let got = pick_text(&json_value(&x["text"]), x["lang"].as_str().unwrap());
        assert_eq!(got.as_deref(), x["pick"].as_str(), "{}", x["name"]);
    }
    for x in list(&v, "answers", 3) {
        let got = descriptions_in(&json_value(&x["methods"]), x["lang"].as_str().unwrap());
        assert!(same(&got, &json_value(&x["answer"])), "{}", x["name"]);
    }
    for x in list(&v, "asks", 9) {
        assert_eq!(
            describe_lang(&ask_args(x)),
            x["lang"].as_str(),
            "{}",
            x["name"]
        );
    }
    assert_eq!(pick_text(&Value::Int(5), "de"), None);
    assert_eq!(pick_text(&Value::Map(vec![]), "de"), None);
}

fn config(seed: &'static [u8; 32], remote: Option<&'static PeerId>) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn describe_in_a_language_over_a_connection() {
    let v = vectors();
    let answers = list(&v, "answers", 3);
    let german = answers.iter().find(|x| x["lang"] == "de-CH").unwrap();
    let raw = json_value(&german["methods"]);
    let standard = descriptions_in(&raw, "");
    let Value::Map(all) = raw else {
        panic!("no map")
    };
    let methods = all.into_iter().zip(8..).map(|((name, d), id)| {
        let Value::Text(name) = name else {
            panic!("no name")
        };
        let two_ways =
            matches!(&d, Value::Map(m) if m.iter().any(|(k, _)| *k == Value::Text("input".into())));
        ServiceMethod {
            name,
            id,
            describe: Some(d),
            handler: if two_ways {
                stream_handler(KIND_DUPLEX, |_: Call, _: Input, _: Output| async {
                    Ok(Value::Null)
                })
            } else {
                handler(|_: Call| async { Ok(Value::Null) })
            },
        }
    });
    let service: Arc<Service> = create_service(methods.collect()).unwrap();
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let node = NodeConfig {
        handshake: config(&[2; 32], None),
        accept: AcceptOptions {
            failure_delay: std::time::Duration::ZERO,
            ..AcceptOptions::default()
        },
        hello: Hello::default(),
        rpc: Arc::new(RpcConfig::default),
        limits: DEFAULT_LIMITS,
        on_conn: None,
    };
    tokio::spawn(serve_listener(ln, service, node));
    let id = create_identity(&[2; 32], Profile::Classic).unwrap().peer_id;
    let cfg = config(&[1; 32], Some(Box::leak(Box::new(id))));
    let sc = connect_hello(&addr, &cfg, &Hello::default()).await.unwrap();
    let c = serve_rpc(sc, None, RpcConfig::default());
    assert!(same(&describe(&c).await.unwrap(), &standard));
    let got = describe_in(&c, "de").await.unwrap();
    assert!(same(&got, &json_value(&german["answer"])));
    // too long a language is refused like any by an older node: then the standard texts
    for lang in ["", "en", "EN", "pt", &"x".repeat(36)] {
        assert!(
            same(&describe_in(&c, lang).await.unwrap(), &standard),
            "{lang}"
        );
    }
    for x in list(&v, "asks", 9) {
        let code = invoke(&c, METHOD_DESCRIBE, ask_args(x))
            .await
            .err()
            .map(|e| e.code);
        let want = x["lang"].is_null().then_some(CODE_BAD_REQUEST);
        assert_eq!(code, want, "{}", x["name"]);
    }
    close_rpc(&c);
}
