//! The methods of this app, for others to call. Add your own here. A service in Rust can offer
//! the same ones with a copy of this file.

use alligator::admin_client::json_to_value;
use alligator::*;
use serde_json::json;

/// IDs are part of the protocol: 8 and up are yours, never give an old ID a new meaning.
///
/// This runs on the user's computer: ask the user each time before anything delicate. At first
/// nobody may call it, see `ACCESS` in app.rs.
pub fn methods() -> Vec<ServiceMethod> {
    vec![ServiceMethod {
        name: "my-app.show".into(),
        id: 8,
        describe: Some(json_to_value(&json!({
            "desc": "shows a message to the user",
            "args": {"t": "tuple", "elems": [{"t": "str"}]},
            "result": {"t": "bool"}
        }))),
        handler: handler(show),
    }]
}

/// The node has already checked the arguments against `args`.
async fn show(c: Call) -> Result<Value, CallError> {
    let Value::Text(message) = &c.args[0] else {
        // own error codes start at 1000
        return Err(call_error(1000, Some("text only")));
    };
    println!("Message: {message:?}");
    Ok(Value::Bool(true))
}
