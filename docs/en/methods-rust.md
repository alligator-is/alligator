<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/methods-rust.md)

# Methods in Rust

In Rust your program is the node: the crate alligator-is (in code `alligator`) loads node.json and offers your methods with async handlers.

<details>
<summary>Terms: Node, Method</summary>

- **Node**: A program that offers methods and takes calls: on your computer, a server or another device. Every node has its own secret key (`node.seed`).
- **Method**: A function a node offers over the network, with a name such as `admin.status` or `greeter.hello`. Tokens decide who may call it.

</details>

**At the end you have:** A Rust program that offers two methods with an error code of its own as a node, called from the command line and tested with `cargo test`.

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
Command alligator         Your Rust program
│── CALL add [2, 3] ─────▶│
│◀── DONE 5 ──────────────│
│── CALL div [1, 0] ─────▶│
│◀── ERROR 1000 ──────────│  (your own error code)
│── CALL add [2, "x"] ───▶│
│◀── ERROR 400 ───────────│  (from the schema, before your handler runs)
```

## What you need

- The command `alligator`.
- Rust 1.89 or newer.

The command `alligator`. Before the first release, build it from the repository (needs Rust; takes a few minutes):

Shell:

```sh
cargo install --git https://github.com/alligator-is/alligator alligator-is-cli
```

Rust 1.89 or newer. Before the first release, `cargo add` takes the crate from the repository.

Shell:

```sh
cargo add alligator-is --git https://github.com/alligator-is/alligator
```

**Good to know:**

- Each block says which terminal it runs in: Terminal 1 usually runs the node, Terminal 2 talks to it. Blocks labelled “Output” show what should appear; you don't type them.
- Where it says `<peer-id>` or `…`, use your own values: peer IDs, tickets and tokens differ on your computer.
- On Windows use PowerShell. In Git Bash run `export MSYS_NO_PATHCONV=1` first, otherwise it turns addresses like `/ip4/…` into file paths.
- `root init` asks for a passphrase that encrypts the root key; scripts can set it in `ALLIGATOR_PASSPHRASE`.
- The command speaks German on German systems and English everywhere else; the outputs here are English, `--lang en` or `ALLIGATOR_LANG=en` gives the same.

## Step by step

### 1. Create a project

Besides the library: Tokio for async code and Ctrl+C, and `serde_json` to write the schema as JSON.

Terminal 1:

```sh
cargo new adder
cd adder
cargo add alligator-is --git https://github.com/alligator-is/alligator   # after the first release: cargo add alligator-is
cargo add tokio --features macros,rt-multi-thread,signal
cargo add serde_json
```

### 2. Create a root and a node

The same as in the first node: a root, and a node that trusts it.

<details>
<summary>Terms: Root</summary>

- **Root**: Your master key, encrypted with a passphrase. It signs tokens, and nodes that trust it accept them. It stays with you and never has to go onto a server.

</details>

Terminal 1:

```sh
alligator root init --file my-net.root
alligator node init --listen /ip4/127.0.0.1/tcp/4100 --root my-net.root.id
```

Output:

```text
root created (profile pq): …/my-net.root
bq…
node created in … (never check in node.seed and app.key)
This made a new network, its appKey is in …/app.key. …
config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100
```

### 3. Write the program

`add` and `div` take two unsigned numbers; the schema in `describe` makes the node refuse anything else before the handler runs. `div` returns its own error with code 1000. `run_node` starts the node from node.json with your methods. `desc` is one text, or one per language: whoever looks at the methods gets the one in their language, otherwise the English one.

<details>
<summary>Terms: Schema</summary>

- **Schema**: The description of a method's arguments and result. The node checks every call against it and refuses wrong ones with 400 before your code runs.

</details>

`src/main.rs`:

```rust
//! adder is a node with two own methods, add and div. Its keys, addresses and
//! trusted roots come from node.json.

use std::path::Path;
use std::sync::Arc;

use alligator::admin_client::json_to_value;
use alligator::run::{RunOptions, run_node, stop_node};
use alligator::{Call, ServiceMethod, Value, call_error, handler};
use serde_json::json;

/// Description of add and div: exactly two unsigned integers in, one out.
/// The node checks every call against "args" before the handler runs.
fn describe(desc: serde_json::Value) -> Option<Value> {
    Some(json_to_value(&json!({
        "desc": desc,
        "args": {"t": "tuple", "elems": [{"t": "uint"}, {"t": "uint"}]},
        "result": {"t": "uint"},
    })))
}

/// The two arguments; after the check both are unsigned integers.
fn two(c: &Call) -> (i128, i128) {
    match (&c.args[0], &c.args[1]) {
        (Value::Int(a), Value::Int(b)) => (*a, *b),
        _ => unreachable!("checked by the schema"),
    }
}

/// The node's own methods. IDs start at 8; lower ones belong to the protocol.
fn methods() -> Vec<ServiceMethod> {
    vec![
        ServiceMethod {
            name: "add".into(),
            id: 8,
            describe: describe(json!({"en": "adds two numbers", "de": "addiert zwei Zahlen"})),
            handler: handler(|c: Call| async move {
                let (a, b) = two(&c);
                Ok(Value::Int(a + b))
            }),
        },
        ServiceMethod {
            name: "div".into(),
            id: 9,
            describe: describe(json!("divides a by b")),
            handler: handler(|c: Call| async move {
                let (a, b) = two(&c);
                if b == 0 {
                    // Own error codes start at 1000; the caller gets code and text.
                    return Err(call_error(1000, Some("division by zero")));
                }
                Ok(Value::Int(a / b))
            }),
        },
    ]
}

#[tokio::main]
async fn main() {
    let config = std::env::args().nth(1).unwrap_or("node.json".into());
    let options = RunOptions {
        methods: methods(),
        on_handler_error: Some(Arc::new(|method: &str, e| {
            eprintln!("handler {method}: {e}");
        })),
        ..RunOptions::default()
    };
    let node = match run_node(Path::new(&config), options).await {
        Ok(node) => node,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };
    println!("peer {}", node.peer);
    for a in &node.addresses {
        println!("listening on {a}");
    }

    // Run until Ctrl+C, then close connections and listeners.
    let _ = tokio::signal::ctrl_c().await;
    stop_node(&node).await;
}

#[cfg(test)]
mod tests;
```

### 4. Run it

The first build takes a few minutes. The program prints its peer ID and addresses and runs until Ctrl+C.

Terminal 1:

```sh
cargo run
```

Output:

```text
     Running `target/debug/adder`
peer <peer-id>
listening on 127.0.0.1:4100
```

### 5. Call the methods

In a second terminal in the same folder, through the local pipe or socket.

Terminal 2:

```sh
alligator node call add 2 3
alligator node call div 7 2
```

Output:

```text
5
3
```

### 6. Errors and their codes

1000 and up are your own codes. 400 comes from the schema, 404 means there is no such method.

<details>
<summary>Terms: Error code</summary>

- **Error code**: A number as in HTTP: 400 wrong arguments, 403 not allowed, 404 unknown method, 499 cancelled, 504 no answer in time. From 1000 on they are your own.

</details>

Terminal 2:

```sh
alligator node call div 1 0
alligator node call add 2 x
alligator node call mul 2 3
```

Output:

```text
error: div: 1000 division by zero
error: add: 400 args[1]: type
error: mul: 404 mul – the node does not offer this method (list with “node methods”)
```

## Test it

### An automated test

Two nodes in one test, with fixed test keys and without node.json: a provider with your methods and a caller. `main.rs` already declares the module `tests`.

`src/tests.rs`:

```rust
//! Two nodes in one test: a provider with methods() and a caller, with fixed
//! test keys and without node.json.

use std::sync::Arc;
use std::time::Duration;

use alligator::*;
use tokio::net::TcpListener;

use super::methods;

static CALLER: [u8; 32] = [1; 32];
static PROVIDER: [u8; 32] = [2; 32];

fn handshake<'a>(seed: &'a [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
    HandshakeConfig {
        profile: Profile::Pq,
        app_key: "test",
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
    }
}

/// Starts a provider on a free port and returns a connection to it.
async fn connect() -> RpcConn {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let cfg = NodeConfig {
        handshake: handshake(&PROVIDER, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(RpcConfig::default),
        on_conn: None,
    };
    let service = create_service(methods()).unwrap();
    tokio::spawn(serve_listener(ln, service, cfg));

    let remote = create_identity(&PROVIDER, Profile::Pq).unwrap().peer_id;
    let sc = connect_hello(&addr, &handshake(&CALLER, Some(&remote)), &Hello::default())
        .await
        .unwrap();
    serve_rpc(sc, None, RpcConfig::default())
}

fn int(n: i128) -> Value {
    Value::Int(n)
}

#[tokio::test]
async fn add() {
    let conn = connect().await;
    let r = call(&conn, "add", vec![int(2), int(3)]).await.unwrap();
    assert_eq!(r, int(5));
    close_rpc(&conn);
}

#[tokio::test]
async fn errors() {
    let conn = connect().await;
    let cases = [
        ("div", vec![int(1), int(0)], 1000), // own error of the handler
        ("add", vec![int(2), Value::Text("x".into())], 400), // the schema rejects the text
        ("add", vec![int(2)], 400),          // an argument is missing
        ("mul", vec![int(2), int(3)], 404),  // no such method
    ];
    for (method, args, code) in cases {
        let err = call(&conn, method, args).await.unwrap_err();
        println!("{method}: {err}");
        assert_eq!(err.code, code, "{method}");
    }
    close_rpc(&conn);
}
```

Terminal 2:

```sh
cargo test -- --nocapture
```

Output:

```text
running 2 tests
div: call ended with 1000: division by zero
test tests::add ... ok
add: call ended with 400: args[1]: type
add: call ended with 400: args[1]: missing
mul: call ended with 404: mul
test tests::errors ... ok
test result: ok. 2 passed; 0 failed; …
```

## Stop and clean up

Press Ctrl+C in each terminal that runs a node. The folders hold secrets: `node.seed`, `app.key`, `*.root`, `admin.seed` and the token files, and next to each node.json the folders the node creates (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Never check them in; a `.gitignore` for the project:

`.gitignore`:

```
*.seed
*.root
*.key
*.token
audit/
held/
revocations/
roots/
tokens/
node_modules/
target/
```

## Read on

- [SPEC 6. Call model: one primitive instead of four types](../../spec/SPEC.en.md#6-call-model-one-primitive-instead-of-four-types)
- [SPEC 6.4 Error codes](../../spec/SPEC.en.md#64-error-codes)
- In the repository: [`rust/examples/streams.rs`](../../rust/examples/streams.rs)

Previous tutorial: [Methods in Go](methods-go.md) · Next tutorial: [Streams](streams.md)

[All guides](README.md)
