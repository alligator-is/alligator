//! Output checks (SPEC 9.3) against vectors/output.json: the callee checks what it sends
//! (`check_output`), the caller what it receives (`validate`).

use alligator::*;
use serde_json::Value as J;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;

static S1: [u8; 32] = [5; 32];
static S2: [u8; 32] = [2; 32];

type Hook = Arc<Mutex<Vec<(String, CallError)>>>;

fn cases() -> Vec<J> {
    let s = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../spec/vectors/output.json"
    ))
    .unwrap();
    let v: J = serde_json::from_str(&s).unwrap();
    v["cases"].as_array().unwrap().clone()
}

fn values(j: &J) -> Vec<Value> {
    j.as_array()
        .map(|a| a.iter().map(json_value).collect())
        .unwrap_or_default()
}

fn kind_of(cs: &J) -> u8 {
    match cs["kind"].as_str().unwrap() {
        "call" => KIND_CALL,
        "source" => KIND_OUTPUT,
        "sink" => KIND_INPUT,
        "duplex" => KIND_DUPLEX,
        k => panic!("unknown kind {k}"),
    }
}

/// One method per case: `m0`, `m1`, …; the handler sends the items and returns the result
/// (sink: after reading the input).
fn methods(cases: &[J]) -> Vec<ServiceMethod> {
    cases
        .iter()
        .enumerate()
        .map(|(i, cs)| {
            let kind = kind_of(cs);
            let result = json_value(&cs["result"]);
            let items = values(&cs["items"]);
            let handler = if kind == KIND_CALL {
                handler(move |_c: Call| std::future::ready(Ok(result.clone())))
            } else {
                stream_handler(kind, move |_c: Call, input: Input, out: Output| {
                    let (items, result) = (items.clone(), result.clone());
                    async move {
                        if kind == KIND_INPUT {
                            while input_next(&input).await?.is_some() {}
                        }
                        for x in items {
                            output_send(&out, x).await?;
                        }
                        Ok(result)
                    }
                })
            };
            ServiceMethod {
                name: format!("m{i}"),
                id: 8 + i as u64,
                handler,
                describe: Some(json_value(&cs["describe"])),
            }
        })
        .collect()
}

async fn connect(cases: &[J], check_output: bool, hook: Hook) -> RpcConn {
    let svc = create_service(methods(cases)).unwrap();
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let on_error: HandlerErrorHook = Arc::new(move |m: &str, e: &CallError| {
        hook.lock().unwrap().push((m.to_string(), e.clone()));
    });
    let cfg = NodeConfig {
        handshake: HandshakeConfig {
            profile: Profile::Classic,
            app_key: "test",
            seed: &S2,
            remote: None,
            ephemeral: None,
            keys: None,
            kem_random: None,
            net: None,
        },
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || RpcConfig {
            check_output,
            on_handler_error: Some(on_error.clone()),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    tokio::spawn(serve_listener(ln, svc.clone(), cfg));
    let sid = create_identity(&S2, Profile::Classic).unwrap().peer_id;
    let hs = HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed: &S1,
        remote: Some(&sid),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    };
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        ..Hello::default()
    };
    let sc = connect_hello(&addr, &hs, &hello).await.unwrap();
    serve_rpc(sc, None, RpcConfig::default())
}

/// How a call ended: the error code (500 without text) or the text of a schema error.
fn error_of(name: &str, e: CallError) -> J {
    if e.code == CODE_SCHEMA {
        return J::from(e.message.expect("schema error with text"));
    }
    assert_eq!(e.message, None, "{name}: 500 without text");
    J::from(e.code)
}

/// Calls case `i`: how many items came, and the result or the error.
async fn run(c: &RpcConn, cs: &J, i: usize, validate: bool) -> (u64, Result<Value, J>) {
    let name = cs["name"].as_str().unwrap();
    let m = format!("m{i}");
    let opts = CallOptions { validate };
    let mut received = 0;
    let res = match cs["kind"].as_str().unwrap() {
        "call" => call_with(c, m, vec![], &opts).await,
        "sink" => sink_with(c, m, vec![], values(&cs["input"]), &opts).await,
        kind => {
            let s = if kind == "source" {
                source_with(c, m, vec![], &opts).await
            } else {
                duplex_with(c, m, vec![], &opts).await
            };
            match s {
                Err(e) => Err(e),
                Ok(s) => loop {
                    match stream_recv(&s).await {
                        Ok(Some(_)) => received += 1,
                        Ok(None) => break stream_result(&s).await,
                        Err(e) => break Err(e),
                    }
                },
            }
        }
    };
    (received, res.map_err(|e| error_of(name, e)))
}

fn check(cs: &J, side: &str, got: (u64, Result<Value, J>)) {
    let name = cs["name"].as_str().unwrap();
    let want = &cs[side];
    assert_eq!(
        got.0,
        want["received"].as_u64().unwrap(),
        "{name}: received"
    );
    match got.1 {
        Ok(v) => {
            assert!(want["error"].is_null(), "{name}: expected an error");
            assert_eq!(v, json_value(&cs["result"]), "{name}: result");
        }
        Err(e) => assert_eq!(e, want["error"], "{name}: error"),
    }
}

#[tokio::test]
async fn output_checks_by_the_callee() {
    let cases = cases();
    let hook: Hook = Arc::new(Mutex::new(vec![]));
    let c = connect(&cases, true, hook.clone()).await;
    for (i, cs) in cases.iter().enumerate() {
        hook.lock().unwrap().clear();
        let got = run(&c, cs, i, false).await;
        check(cs, "callee", got);
        let m = format!("m{i}");
        let seen = hook
            .lock()
            .unwrap()
            .iter()
            .find(|(x, e)| *x == m && e.code == CODE_SCHEMA)
            .map(|(_, e)| J::from(e.message.clone().unwrap()))
            .unwrap_or(J::Null);
        assert_eq!(seen, cs["callee"]["hook"], "{}: hook", cs["name"]);
    }
    close_rpc(&c);
}

#[tokio::test]
async fn output_checks_by_the_caller_with_validate() {
    let cases = cases();
    let hook: Hook = Arc::new(Mutex::new(vec![]));
    let c = connect(&cases, false, hook.clone()).await;
    for (i, cs) in cases.iter().enumerate() {
        let got = run(&c, cs, i, true).await;
        check(cs, "caller", got);
    }
    assert!(hook.lock().unwrap().is_empty(), "the callee checks nothing");
    // without validate the caller takes everything as it comes
    let wrong = cases
        .iter()
        .position(|cs| cs["name"] == "call: result of the wrong type")
        .unwrap();
    let got = run(&c, &cases[wrong], wrong, false).await;
    assert_eq!(got.1, Ok(Value::Text("five".into())));
    // a schema error reads as such
    let e = call_with(
        &c,
        format!("m{wrong}"),
        vec![],
        &CallOptions { validate: true },
    )
    .await
    .unwrap_err();
    assert_eq!(e.to_string(), "schema violated: result: type");
    // a method by its ID: the name comes from the manifest
    let e = call_with(
        &c,
        8 + wrong as u64,
        vec![],
        &CallOptions { validate: true },
    )
    .await
    .unwrap_err();
    assert_eq!(
        (e.code, e.message.as_deref()),
        (CODE_SCHEMA, Some("result: type"))
    );
    close_rpc(&c);
}
