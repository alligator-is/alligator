<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/methods-typescript.md)

# Methods in TypeScript

Methods are plain functions with a name, a number and a description of their arguments. `alligator new service` writes a program that starts a node with your methods; Node.js runs the TypeScript files as they are, no build step is needed.

<details>
<summary>Terms: Method, Schema</summary>

- **Method**: A function a node offers over the network, with a name such as `admin.status` or `greeter.hello`. Tokens decide who may call it.
- **Schema**: The description of a method's arguments and result. The node checks every call against it and refuses wrong ones with 400 before your code runs.

</details>

**At the end you have:** A TypeScript service with a method and a stream that you call from the command line and check with an automated test.

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
Command alligator           Your service
│── CALL echo ["hello"] ───▶│
│◀── DONE "hello" ──────────│  (one call, one answer)
│── CALL count [5] ────────▶│
│◀── ITEM 1 … ITEM 5 ───────│  (a source: items …)
│◀── DONE "5 counted" ──────│  (… then the result)
│── CALL echo [42] ────────▶│
│◀── ERROR 400 ─────────────│  (does not fit the schema: your code does not even run)
```

## What you need

- The command `alligator`.
- Node.js 26 or newer and the TypeScript library.

The command `alligator`. You install it with Rust, which takes a few minutes:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.4
```

Node.js 26 or newer.

**Good to know:**

- Each block says which terminal it runs in: Terminal 1 usually runs the node, Terminal 2 talks to it. Blocks labelled “Output” show what should appear; you don't type them.
- Where it says `<peer-id>` or `…`, use your own values: peer IDs, tickets and tokens differ on your computer.
- On Windows use PowerShell. In Git Bash run `export MSYS_NO_PATHCONV=1` first, otherwise it turns addresses like `/ip4/…` into file paths.
- `root init` asks for a passphrase that encrypts the root key; scripts can set it in `ALLIGATOR_PASSPHRASE`.
- The command speaks German on German systems and English everywhere else; the outputs here are English, `--lang en` or `ALLIGATOR_LANG=en` gives the same.

## Step by step

### 1. Create a service

The folder `my-node` now holds the program (`main.ts`), its methods (`methods.ts`), a test, and in `node/` the settings of the node: port and rights.

<details>
<summary>Terms: Service, Node</summary>

- **Service**: Your program, created with `alligator new service`: it starts a node with your methods. Its settings are in a folder of their own.
- **Node**: A program that offers methods and takes calls: on your computer, a server or another device. Every node has its own secret key (`node.seed`).

</details>

Terminal 1:

```sh
alligator new service my-node --lang ts
```

Output:

```text
Service my-node created (TypeScript): my-node
settings: my-node/node

Build and start, again after each change:
  alligator dev my-node
…
```

### 2. Write the methods

Replace the content of `methods.ts`. `echo` is a call: one answer per call. `count` is a source: it sends items, then a result. IDs 0 to 7 belong to the protocol. `describe` tells callers the arguments and results; the node checks every call against it before your handler runs. `desc` is one text, or one per language: whoever looks at the methods gets the one in their language, otherwise the English one.

<details>
<summary>Terms: Stream</summary>

- **Stream**: A call in which items flow between request and result: from the node to you (source), from you to the node (sink) or both ways (duplex).

</details>

`my-node/methods.ts`:

```ts
// The methods of this service; main.ts starts a node with them.
import { KIND, type ServiceMethod } from "alligator"

export const methods: ServiceMethod[] = [
	{
		// A call: one answer per call.
		name: "echo",
		id: 8, // 0–7 belong to the protocol; your own methods start at 8
		describe: {
			desc: { en: "returns the text it gets", de: "gibt den Text zurück" },
			args: { t: "tuple", elems: [{ t: "str" }] },
			result: { t: "str" },
		},
		handler: (c) => c.args[0],
	},
	{
		// A source stream: many items, then one result.
		name: "count",
		id: 9,
		kind: KIND.output,
		describe: {
			desc: "counts from 1 to n, one item every 200 ms",
			args: { t: "tuple", elems: [{ t: "uint", max: 100 }] },
			item: { t: "uint" },
			result: { t: "str" },
		},
		stream: async (c, _input, output, signal) => {
			const n = Number(c.args[0])
			for (let i = 1; i <= n && !signal.aborted; i++) {
				await output(i)
				await new Promise((r) => setTimeout(r, 200))
			}
			return `${n} counted`
		},
	},
]
```

### 3. Start the service

`alligator dev` fetches the packages, starts the service and starts it again after each change. The node now offers two methods of its own.

Terminal 1:

```sh
cd my-node
alligator dev
```

Output:

```text
1 service(s): building and starting, again after each change. Stop with Ctrl+C.
my-node | building (TypeScript) …
my-node | npm install …
my-node | New key created, this node has a new peer ID.
my-node | Node <peer-id> is running. Stop it with Ctrl+C.
my-node | Listening on 0.0.0.0:4100
```

### 4. Look at the methods

In a second terminal in the same folder. `node connect` remembers the node for this folder. `--schema` also shows the arguments and results.

Terminal 2:

```sh
cd my-node
alligator node connect node
alligator node methods
```

Output:

```text
connected (local), target saved: …/my-node/admin.target.json
…
count                  source  counts from 1 to n, one item every 200 ms
echo                   call    returns the text it gets
…
40 functions and streams (whether you may call them is decided by the node)
```

### 5. Call them

Arguments are JSON where they can be, otherwise text. A source prints its items one per line, then its result. Other peers call the same way over the network with a token: see the first node.

Terminal 2:

```sh
alligator node call echo hello
alligator node call count 5
```

Output:

```text
"hello"
1
2
3
4
5
"5 counted"
```

### 6. Rename a method

Callers find a method by its name. If `echo` is to be called `say` from now on, it gets the new name and a new ID, and `renamedFrom` offers it for a while under the old name and the old ID as well. Whoever still calls the old name notices nothing; the command, the app and the files of `alligator types` say what the method is called now. Nothing switches by itself: a right for the old name does not count for the new one, so allow both.

`my-node/methods.ts`:

```ts
import { KIND, renamedFrom, type ServiceMethod } from "alligator"

export const methods: ServiceMethod[] = [
	// say, once echo: name "say", id 10
	// count as before
]
methods.push(renamedFrom(methods[0]!, "echo", 8))
```

Terminal 2:

```sh
alligator node methods --own
alligator node call echo hello
```

Output:

```text
count  source  counts from 1 to n, one item every 200 ms
echo   call    [old, now say] returns the text it gets
say    call    returns the text it gets
3 functions and streams (whether you may call them is decided by the node)
"hello"
echo is old: use say instead.
```

## Test it

### Wrong arguments are refused

`42` is a number, not a text, and `count` allows at most 100: the node answers `400` before the handler runs.

<details>
<summary>Terms: Error code</summary>

- **Error code**: A number as in HTTP: 400 wrong arguments, 403 not allowed, 404 unknown method, 499 cancelled, 504 no answer in time. From 1000 on they are your own.

</details>

Terminal 2:

```sh
alligator node call echo 42
alligator node call count 1000
```

Output:

```text
error: echo: 400 args[0]: type
error: count: 400 args[0]: max
```

### An automated test

Replace the content of `methods.test.ts` too. The test starts a node with your methods and a caller in one process, with fixed test keys, and calls them over 127.0.0.1.

`my-node/methods.test.ts`:

```ts
// Tests for methods.ts: node --test
// A provider with these methods and a caller run in this process and talk over 127.0.0.1.
import assert from "node:assert/strict"
import type { AddressInfo } from "node:net"
import { after, before, test } from "node:test"
import { call, closeRpc, connectHello, createIdentity, createService, serveNode, serveRpc, source, type RpcConn } from "alligator"
import { methods } from "./methods.ts"

// Fixed test keys, only for this test.
const seed = (b: number) => new Uint8Array(32).fill(b)
const appKey = "test"
const server = serveNode(createService(methods), {
	accept: { handshake: { profile: "pq", appKey, seed: seed(2) } },
	onConn: (c) => conns.push(c),
})
const conns: RpcConn[] = []
let conn: RpcConn

before(async () => {
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
	const { port } = server.address() as AddressInfo
	const remote = createIdentity(seed(2), "pq").peerId
	const sc = await connectHello({ host: "127.0.0.1", port }, { profile: "pq", appKey, seed: seed(1), remote }, { features: 0n, tokenRefs: [] })
	conn = serveRpc(sc, undefined)
})

after(() => {
	closeRpc(conn)
	for (const c of conns) closeRpc(c)
	server.close()
})

test("echo returns its argument", async () => {
	assert.equal(await call(conn, "echo", ["hello"]), "hello")
})

test("count sends 1 to n, then its result", async () => {
	const s = source(conn, "count", [3])
	const items = []
	for await (const v of s) items.push(v)
	assert.deepEqual(items, [1, 2, 3])
	assert.equal(await s.result, "3 counted")
})

test("the schema refuses a number for echo", async () => {
	await assert.rejects(call(conn, "echo", [42]), (e: { callCode?: number }) => e.callCode === 400)
})
```

Terminal 2:

```sh
npm test
```

Output:

```text
✔ echo returns its argument
✔ count sends 1 to n, then its result
✔ the schema refuses a number for echo
ℹ tests 3
ℹ pass 3
ℹ fail 0
```

## Stop and clean up

Press Ctrl+C in each terminal that runs a node. The folders hold secrets: `node.seed`, `app.key`, `*.root`, `admin.seed` and the token files, and next to each node.json the folders the node creates (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Never check them in; a `.gitignore` for the project:

`.gitignore`:

```
*.seed
*.root
*.key
*.token
renewals.todo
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
- [SPEC 7.2 Descriptions and argument schemas](../../spec/SPEC.en.md#72-descriptions-and-argument-schemas)
- [SPEC 7.3 Methoden ändern und umbenennen](../../spec/SPEC.md#73-methoden-ändern-und-umbenennen)
- In the repository: [`cli/templates/ts/main.ts`](../../cli/templates/ts/main.ts)
- In the repository: [`js/examples/streams.ts`](../../js/examples/streams.ts)

Previous tutorial: [Methods in Go](methods-go.md) · Next tutorial: [Streams](streams.md)

[All guides](README.md)
