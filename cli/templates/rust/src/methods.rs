//! The methods of this service. Add your own here.

use alligator::admin_client::json_to_value;
use alligator::*;
use serde_json::json;
use std::time::Duration;

/// IDs are part of the protocol: 8 and up are yours, never give an old ID a new meaning.
pub fn methods() -> Vec<ServiceMethod> {
    let one = |t: &str| json!({"t": "tuple", "elems": [{"t": t}]});
    vec![
        // A call: one answer per call.
        ServiceMethod {
            name: "my-service.hello".into(),
            id: 8,
            // "desc": one text for all, or one per language; without a match the caller gets "en"
            describe: Some(json_to_value(&json!({
                "desc": {"en": "greets", "de": "begrüßt"},
                "args": one("str"),
                "result": {"t": "str"}
            }))),
            handler: handler(hello),
        },
        // A stream: many items, then a result.
        ServiceMethod {
            name: "my-service.count".into(),
            id: 9,
            describe: Some(json_to_value(&json!({
                "desc": "counts from 1 to n",
                "args": one("uint"),
                "item": {"t": "uint"},
                "result": {"t": "str"}
            }))),
            handler: stream_handler(KIND_OUTPUT, count),
        },
        // Fast: only the newest item counts, as with a movement. Over QUIC a lost one is not sent
        // again. What has to arrive belongs in the result, here the points.
        ServiceMethod {
            name: "my-service.play".into(),
            id: 10,
            describe: Some(json_to_value(&json!({
                "desc": "a ball moves n steps; the result is the points",
                "delivery": "fast",
                "args": one("uint"),
                "item": {"t": "tuple", "elems": [{"t": "uint"}, {"t": "uint"}]},
                "result": {"t": "uint"}
            }))),
            handler: stream_handler(KIND_OUTPUT, play),
        },
    ]
}

/// The node has already checked the arguments against `args`.
async fn hello(c: Call) -> Result<Value, CallError> {
    match &c.args[0] {
        Value::Text(name) => Ok(Value::Text(format!("Hello, {name}!"))),
        // own error codes start at 1000
        _ => Err(call_error(1000, Some("text only"))),
    }
}

async fn count(c: Call, _input: Input, output: Output) -> Result<Value, CallError> {
    let Value::Int(n) = c.args[0] else {
        return Err(call_error(1000, Some("number only")));
    };
    for i in 1..=n {
        output_send(&output, Value::Int(i)).await?;
    }
    Ok(Value::Text(format!("{n} counted")))
}

async fn play(c: Call, _input: Input, output: Output) -> Result<Value, CallError> {
    let Value::Int(n) = c.args[0] else {
        return Err(call_error(1000, Some("number only")));
    };
    for x in 1..=n {
        let position = vec![Value::Int(x), Value::Int(x % 5)];
        output_send(&output, Value::Array(position)).await?;
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    Ok(Value::Int(n * 10))
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
