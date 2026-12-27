<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/start.md)

# Get started

Your first service in a few minutes: create it, start it, call it and add a method of your own. You choose the language: Rust, Go or TypeScript.

- A **service** is a program that offers methods others can call.
- A **network** is all services and devices that can talk to each other. For development there is the network `dev`, which runs only on your computer.
- The **root** is the master key of a network. It decides who may call what.

## 1. Install Alligator

You need the `alligator` command. You install it with Rust, which compiles it; that takes a few minutes:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.3
```

It is faster with [cargo-binstall](https://github.com/cargo-bins/cargo-binstall), which fetches the ready-made command for Windows and Linux and compiles only on other systems:

Shell:

```sh
cargo binstall alligator-is-cli@2.0.0-alpha.3
```

For Windows and Linux there is also a ready-made command, without Rust: [release on GitHub](https://github.com/alligator-is/alligator/releases/tag/app/v0.2.0).

Alligator is still in development, so there may be bugs. This is an alpha: format and API may still change. So use the same version for all nodes.

You also need the tool of your language: Rust 1.101, Go 1.27 or Node.js 26, or newer. If it is missing, the command tells you where to get it.

## 2. Create a project

A project is a folder for all your services. The command creates it and asks for a passphrase:

Terminal 1:

```sh
alligator new project my-stack
cd my-stack
```

The passphrase protects the root of your network `dev`. The root is not in the project but in the folder `.alligator` in your user folder, so it never ends up in Git.

## 3. Create a service

Our service is called `greeter`. Pick your language:

### Rust

Terminal 1:

```sh
alligator new service greeter --lang rust
```

The service can already do three things: `greeter.hello` gives one answer, `greeter.count` sends several numbers one after another (a stream), and `greeter.play` reports movements as in a game, where only the newest one counts. All of it is in one file:

`services/greeter/src/methods.rs`:

```rust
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
            name: "greeter.hello".into(),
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
            name: "greeter.count".into(),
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
            name: "greeter.play".into(),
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
```

### Go

Terminal 1:

```sh
alligator new service greeter --lang go
```

The service can already do three things: `greeter.hello` gives one answer, `greeter.count` sends several numbers one after another (a stream), and `greeter.play` reports movements as in a game, where only the newest one counts. All of it is in one file:

`services/greeter/methods.go`:

```go
package main

import (
	"context"
	"fmt"
	"iter"
	"time"

	alligator "alligator.is/go"
)

type object = map[string]any

// one is the schema of exactly one argument of type t.
func one(t string) object {
	return object{"t": "tuple", "elems": []any{object{"t": t}}}
}

// methods are the methods of this service. Add your own here.
//
// IDs are part of the protocol: 8 and up are yours, never give an old ID a new meaning.
// The node checks every call against "args" before the handler runs.
func methods() []alligator.ServiceMethod {
	return []alligator.ServiceMethod{
		{
			// A call: one answer per call.
			Name: "greeter.hello",
			ID:   8,
			Describe: object{
				// one text for all, or one per language; without a match the caller gets "en"
				"desc":   object{"en": "greets", "de": "begrüßt"},
				"args":   one("str"),
				"result": object{"t": "str"},
			},
			Handler: hello,
		},
		{
			// A stream: many items, then a result.
			Name:     "greeter.count",
			ID:       9,
			Kind:     alligator.KindOutput,
			Describe: object{"desc": "counts from 1 to n", "args": one("uint"), "item": object{"t": "uint"}, "result": object{"t": "str"}},
			Stream:   count,
		},
		{
			// Fast: only the newest item counts, as with a movement. Over QUIC a lost one is not sent
			// again. What has to arrive belongs in the result, here the points.
			Name: "greeter.play",
			ID:   10,
			Kind: alligator.KindOutput,
			Describe: object{
				"desc":     "a ball moves n steps; the result is the points",
				"delivery": "fast",
				"args":     one("uint"),
				"item":     object{"t": "tuple", "elems": []any{object{"t": "uint"}, object{"t": "uint"}}},
				"result":   object{"t": "uint"},
			},
			Stream: play,
		},
	}
}

func hello(_ context.Context, r alligator.Request) (any, error) {
	return fmt.Sprintf("Hello, %s!", r.Args[0]), nil
}

func count(_ context.Context, r alligator.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
	n := r.Args[0].(uint64)
	for i := uint64(1); i <= n; i++ {
		if err := out(i); err != nil {
			return nil, err
		}
	}
	return fmt.Sprintf("%d counted", n), nil
}

func play(_ context.Context, r alligator.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
	n := r.Args[0].(uint64)
	for x := uint64(1); x <= n; x++ {
		if err := out([]any{x, x % 5}); err != nil {
			return nil, err
		}
		time.Sleep(20 * time.Millisecond)
	}
	return n * 10, nil
}
```

### TypeScript

Terminal 1:

```sh
alligator new service greeter --lang ts
```

The service can already do three things: `greeter.hello` gives one answer, `greeter.count` sends several numbers one after another (a stream), and `greeter.play` reports movements as in a game, where only the newest one counts. All of it is in one file:

`services/greeter/methods.ts`:

```ts
// The methods of this service. Add your own here.
import { setTimeout as sleep } from "node:timers/promises"
import { KIND, type ServiceMethod } from "alligator"

// IDs are part of the protocol: 8 and up are yours, never give an old ID a new meaning.
// The node checks every call against `args` before the handler runs.
export const methods: ServiceMethod[] = [
	{
		// A call: one answer per call.
		name: "greeter.hello",
		id: 8,
		describe: {
			// one text for all, or one per language; without a match the caller gets "en"
			desc: { en: "greets", de: "begrüßt" },
			args: { t: "tuple", elems: [{ t: "str" }] },
			result: { t: "str" },
		},
		handler: (c) => `Hello, ${c.args[0]}!`,
	},
	{
		// A stream: many items, then a result.
		name: "greeter.count",
		id: 9,
		kind: KIND.output,
		describe: {
			desc: "counts from 1 to n",
			args: { t: "tuple", elems: [{ t: "uint" }] },
			item: { t: "uint" },
			result: { t: "str" },
		},
		stream: async (c, _input, output) => {
			const n = Number(c.args[0])
			for (let i = 1; i <= n; i++) await output(i)
			return `${n} counted`
		},
	},
	{
		// Fast: only the newest item counts, as with a movement. Over QUIC (Rust, Go) a lost one is not
		// sent again. What has to arrive belongs in the result, here the points.
		name: "greeter.play",
		id: 10,
		kind: KIND.output,
		describe: {
			desc: "a ball moves n steps; the result is the points",
			delivery: "fast",
			args: { t: "tuple", elems: [{ t: "uint" }] },
			item: { t: "tuple", elems: [{ t: "uint" }, { t: "uint" }] },
			result: { t: "uint" },
		},
		stream: async (c, _input, output) => {
			const n = Number(c.args[0])
			for (let x = 1; x <= n; x++) {
				await output([x, x % 5])
				await sleep(20)
			}
			return n * 10
		},
	},
]
```

### Folders

Your code and the settings are kept apart. That way the same code can later run in another network too, for example on your server:

Folders:

```text
my-stack/
  services/
    greeter/              your code, tests and a Dockerfile
  networks/
    dev/                  the network on this computer
      greeter/
        node.json         settings of the service, e.g. its port
        access.datalog    who may call what
```

## 4. Start it

This command builds and starts all services of the project. It keeps running until you press Ctrl+C:

Terminal 1:

```sh
alligator dev
```

Output:

```text
greeter | building …
greeter | New key created, this node has a new peer ID.
greeter | Node bqgamaa… is running. Stop it with Ctrl+C.
greeter | Listening on 127.0.0.1:4100
greeter | Listening on 127.0.0.1:4100 (QUIC)
```

At its first start the service creates its own key (`node.seed`). Its peer ID, its name in the network, comes from that key. The key is secret; the project's `.gitignore` keeps it out of Git. The first build with Rust takes a few minutes, after that it is quick. In Rust and Go the service can also be reached over QUIC, on the UDP port with the same number; Node.js cannot do that, so the last line is missing there.

## 5. Call it

Open a second terminal in the folder `my-stack`. `--node` says which service you mean:

Terminal 2:

```sh
alligator node call greeter.hello Anna --node networks/dev/greeter
alligator node call greeter.count 3 --node networks/dev/greeter
```

Output:

```text
"Hello, Anna!"
1
2
3
"3 counted"
```

You need not type `--node` every time: `node connect` remembers the service for this folder, in the file `admin.target.json`. It is always just one; for another service keep giving `--node` or connect again.

Terminal 2:

```sh
alligator node connect networks/dev/greeter
alligator node call greeter.count 3
```

If an argument does not fit, the service refuses the call before your code runs. Here `x` is not a number:

Terminal 2:

```sh
alligator node call greeter.count x --node networks/dev/greeter
```

Output:

```text
error: greeter.count: 400 args[0]: type
```

### Or with the desktop app

The app is there for Windows and Linux: [release on GitHub](https://github.com/alligator-is/alligator/releases/tag/app/v0.2.0). This is how it works there:

1. In the workspace “Nodes”, click “Connect device”.
2. Under “Or a node on this computer (node.json)”, choose the file `networks/dev/greeter/node.json` and click “Connect”.
3. Select the node in the list, click `greeter.hello` under “Methods”, enter a name and click “Try it”.

## 6. Add a method of your own

Insert this entry at the end of the list, after `greeter.play`:

`services/greeter/src/methods.rs`:

```rust
        ServiceMethod {
            name: "greeter.add".into(),
            id: 11,
            describe: Some(json_to_value(&json!({
                "desc": "adds two numbers",
                "args": {"t": "tuple", "elems": [{"t": "uint"}, {"t": "uint"}]},
                "result": {"t": "uint"}
            }))),
            handler: handler(async |c: Call| match (&c.args[0], &c.args[1]) {
                (Value::Int(a), Value::Int(b)) => Ok(Value::Int(a + b)),
                _ => Err(call_error(1000, Some("numbers only"))),
            }),
        },
```

`services/greeter/methods.go`:

```go
		{
			Name: "greeter.add",
			ID:   11,
			Describe: object{
				"desc":   "adds two numbers",
				"args":   object{"t": "tuple", "elems": []any{object{"t": "uint"}, object{"t": "uint"}}},
				"result": object{"t": "uint"},
			},
			Handler: func(_ context.Context, r alligator.Request) (any, error) {
				return r.Args[0].(uint64) + r.Args[1].(uint64), nil
			},
		},
```

`services/greeter/methods.ts`:

```ts
	{
		name: "greeter.add",
		id: 11,
		describe: {
			desc: "adds two numbers",
			args: { t: "tuple", elems: [{ t: "uint" }, { t: "uint" }] },
			result: { t: "uint" },
		},
		handler: (c) => Number(c.args[0]) + Number(c.args[1]),
	},
```

Saving is enough: `alligator dev` builds the service again and restarts it. If it does not build, you see the error and the previous version keeps running.

Terminal 1:

```text
greeter | changed, building again …
greeter | Node bqgamaa… is running. Stop it with Ctrl+C.
```

Terminal 2:

```sh
alligator node call greeter.add 2 3 --node networks/dev/greeter
```

Output:

```text
5
```

Every method has a name and a number (`id`). Only the short number goes over the wire, which saves data. Both may appear only once in a service, and your numbers start at 8; 0 to 7 belong to Alligator itself, for example for presenting rights and for invitations. Never give an old number to another method. In another service you may use the same numbers again.

## 7. Test it

The service comes with tests. They start it with test keys in the same process and call its methods, without a network:

Rust, Terminal 2:

```sh
cd services/greeter
cargo test
```

Go, Terminal 2:

```sh
cd services/greeter
go test
```

TypeScript, Terminal 2:

```sh
cd services/greeter
npm test
```

## What next?

- [Several services in one project](several-services.md): let one service call another.
- [A service in Docker](docker.md): build the service as a container and run it on a server.
- [Several instances in Kubernetes](kubernetes.md): several instances behind one address.
- [Invitations](invitations.md): allow someone else to call your service.
- [Load balancing](load-balancing.md): spread calls over several nodes.
- An example with all five kinds of methods, also with streams in both directions: [Rust](../../rust/examples/streams.rs), [Go](../../go/examples/streams/main.go), [TypeScript](../../js/examples/streams.ts).
- API reference: [Rust](../../rust/README.md), [Go](../../go), [TypeScript](../../js/README.md)

[All guides](README.md)
