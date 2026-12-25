<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/streams.md)

# Streams

Every call has arguments and a result. A stream sends items in between: from the node to you, from you to the node, or both ways. Credits keep a fast sender from flooding a slow receiver; every call can be cancelled and has a timeout.

<details>
<summary>Terms: Stream</summary>

- **Stream**: A call in which items flow between request and result: from the node to you (source), from you to the node (sink) or both ways (duplex).

</details>

**At the end you have:** One method of each kind (call, notify, source, sink, duplex), and a feel for how cancelling, timeouts and credits work.

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
Command alligator                          Your service
│── NOTIFY log ["hello without reply"] ───▶│  (notify: no answer)
│── CALL count [5] ───────────────────────▶│
│◀── ITEM 1 … ITEM 5 ──────────────────────│  (source: the node sends …)
│◀── DONE "5 counted" ─────────────────────│  (… then the result)
│── CALL sum ─────────────────────────────▶│
│── ITEM 1 … ITEM 100 ────────────────────▶│  (sink: you send …)
│◀── DONE 5050 ────────────────────────────│  (… the node answers at the end)
│── CALL upper ───────────────────────────▶│
│── ITEM "core" ──────────────────────────▶│  (duplex: both send)
│◀── ITEM "CORE" ──────────────────────────│
│── ERROR 499 ────────────────────────────▶│  (Ctrl+C cancels the call)
```

## What you need

- The command `alligator`.
- Node.js 24.12 or newer and the TypeScript library.

The command `alligator`. Before the first release, build it from the repository (needs Rust; takes a few minutes):

Shell:

```sh
cargo install --git https://github.com/alligator-is/alligator alligator-is-cli
```

Node.js 24.12 or newer. Before the first release, `alligator new service --lang ts` takes the library from the repository: clone it once, build it (`npm run build`, again after each `git pull`) and give the folder of the clone with `--lib`, for example `--lib /path/to/alligator`:

Shell:

```sh
git clone https://github.com/alligator-is/alligator.git
cd alligator/js
npm ci
npm run build
```

**Good to know:**

- Each block says which terminal it runs in: Terminal 1 usually runs the node, Terminal 2 talks to it. Blocks labelled “Output” show what should appear; you don't type them.
- Where it says `<peer-id>` or `…`, use your own values: peer IDs, tickets and tokens differ on your computer.
- On Windows use PowerShell. In Git Bash run `export MSYS_NO_PATHCONV=1` first, otherwise it turns addresses like `/ip4/…` into file paths.
- `root init` asks for a passphrase that encrypts the root key; scripts can set it in `ALLIGATOR_PASSPHRASE`.
- The command speaks German on German systems and English everywhere else; the outputs here are English, `--lang en` or `ALLIGATOR_LANG=en` gives the same.

## Step by step

### 1. Run the example of the repository

One program with a provider and a caller that uses all five kinds. The same example exists in Go (`go run ./examples/streams` in `go`) and Rust (`cargo run --example streams`).

Terminal 1:

```sh
cd /path/to/alligator/js
node examples/streams.ts
```

Output:

```text
call add(2, 3) = 5
  log: Hello without reply
source count(5): 1 2 3 4 5 → 5 counted
sink sum(1..100) = 5050
duplex upper: ALLIGATOR
duplex upper: CORE
duplex upper: V2
duplex result: 3
after cancel: add(1, 1) = 2
wrong kind: call ended with 400: count is source, not call
```

### 2. Create a service

As for methods in TypeScript.

<details>
<summary>Terms: Service</summary>

- **Service**: Your program, created with `alligator new service`: it starts a node with your methods. Its settings are in a folder of their own.

</details>

Terminal 1:

```sh
alligator new service streams --lang ts   # before the first release also: --lib /path/to/alligator
```

Output:

```text
Service streams created (TypeScript): streams
settings: streams/node

Build and start, again after each change:
  alligator dev streams
…
```

### 3. Write one method of each kind

Replace the content of `methods.ts`; the test in `methods.test.ts` belongs to the old methods, delete it. `kind` says what flows: a call (default), notify (no answer), source (the node sends items), sink (the caller sends items) or duplex (both). `slow` has a deadline: `timeoutS: 2`. What a method writes with `console.log` shows in the terminal of the service.

`streams/methods.ts`:

```ts
// One method of each kind; main.ts starts a node with them.
import { callError, KIND, type ServiceMethod } from "alligator"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const int = { t: "int" }
const str = { t: "str" }

export const methods: ServiceMethod[] = [
	// kind 0, call: arguments → result
	{
		name: "add",
		id: 8,
		describe: { desc: "adds two numbers", args: { t: "tuple", elems: [int, int] }, result: int },
		handler: (c) => (c.args[0] as number) + (c.args[1] as number),
	},
	// kind 4, notify: arguments, no answer
	{
		name: "log",
		id: 9,
		kind: KIND.notify,
		describe: { desc: "writes a line on the node", args: { t: "tuple", elems: [str] } },
		handler: (c) => {
			console.log(`log: ${c.args[0]}`)
			return null
		},
	},
	// kind 2, source: the node sends items, then a result
	{
		name: "count",
		id: 10,
		kind: KIND.output,
		describe: {
			desc: "counts from 1 to n, waiting ms between items",
			args: { t: "tuple", elems: [int, { t: "int", opt: true }] },
			item: int,
			result: str,
		},
		stream: async (c, _input, output, signal) => {
			const n = c.args[0] as number
			const ms = (c.args[1] as number | undefined) ?? 0
			signal.addEventListener("abort", () => console.log(`count: cancelled by the caller`))
			for (let i = 1; i <= n; i++) {
				await output(i)
				if (ms > 0) await sleep(ms)
			}
			return `${n} counted`
		},
	},
	// kind 1, sink: the caller sends items, the node returns a result
	{
		name: "sum",
		id: 11,
		kind: KIND.input,
		describe: { desc: "adds up the numbers sent", args: { t: "tuple", elems: [] }, input: int, result: int },
		stream: async (_c, input) => {
			let sum = 0
			for await (const v of input) sum += v as number
			return sum
		},
	},
	// kind 3, duplex: both send
	{
		name: "upper",
		id: 12,
		kind: KIND.duplex,
		describe: { desc: "sends each text back in capitals; result: how many", args: { t: "tuple", elems: [] }, result: int },
		stream: async (_c, input, output) => {
			let n = 0
			for await (const v of input) {
				if (typeof v !== "string") throw callError(1000, "text only")
				await output(v.toUpperCase())
				n++
			}
			return n
		},
	},
	// kind 0 with a deadline: ends with ERROR 504 after 2 s
	{
		name: "slow",
		id: 13,
		describe: { desc: "waits ms, then answers; at most 2 s", args: { t: "tuple", elems: [int] }, result: str, timeoutS: 2 },
		handler: async (c) => {
			await sleep(c.args[0] as number)
			return "done"
		},
	},
]
```

### 4. Start the service

`alligator run` starts it once, without watching for changes.

Terminal 1:

```sh
cd streams
alligator run
```

Output:

```text
building streams (TypeScript) …
npm install …
New key created, this node has a new peer ID.
Node <peer-id> is running. Stop it with Ctrl+C.
Listening on 0.0.0.0:4100
```

### 5. Call and notify

In a second terminal. A notify gets no answer; its line appears in Terminal 1: `log: hello without reply`.

Terminal 2:

```sh
cd streams
alligator node connect node
alligator node call add 2 3
alligator node call log "hello without reply"
```

Output:

```text
connected (local), target saved: …/streams/admin.target.json
…
5
```

### 6. Source

The node sends the items; the command prints each on a line, then the result.

Terminal 2:

```sh
alligator node call count 5
```

Output:

```text
1
2
3
4
5
"5 counted"
```

### 7. Sink

The command sends each line of its input as an item, here the numbers 1 to 100, and prints the result.

Terminal 2 · PowerShell:

```powershell
1..100 | alligator node call sum
```

Terminal 2 · bash:

```sh
seq 1 100 | alligator node call sum
```

Output:

```text
5050
```

### 8. Duplex

Both send: each text goes in, comes back in capitals, and the result counts them.

Terminal 2 · PowerShell:

```powershell
"alligator", "core", "v2" | alligator node call upper
```

Terminal 2 · bash:

```sh
printf 'alligator\ncore\nv2\n' | alligator node call upper
```

Output:

```text
"ALLIGATOR"
"CORE"
"V2"
3
```

### 9. Cancel

Start a slow source (500 ms between items) and press Ctrl+C in Terminal 2. The command sends CANCEL (499), the node stops the handler; Terminal 1 shows `count: cancelled by the caller`.

<details>
<summary>Terms: Error code</summary>

- **Error code**: A number as in HTTP: 400 wrong arguments, 403 not allowed, 404 unknown method, 499 cancelled, 504 no answer in time. From 1000 on they are your own.

</details>

Terminal 2:

```sh
alligator node call count 100 500
```

Output:

```text
1
2
3
^C
error: count: canceled with Ctrl+C (CANCEL 499 sent)
```

### 10. Timeout

`slow` may take at most 2 seconds. After that the node ends the call with `504`.

Terminal 2:

```sh
alligator node call slow 500
alligator node call slow 5000
```

Output:

```text
"done"
error: slow: 504 – no answer in time (timeout)
```

### 11. Credits

Each direction of a stream starts with 16 credits; the reader grants more as it works through the items. This program reads one item every 100 ms and shows that the fast sender waits.

`streams/credits.ts`:

```ts
// Credits: a fast source and a slow reader in one process. Run: node credits.ts
import { randomBytes } from "node:crypto"
import type { AddressInfo } from "node:net"
import { closeRpc, connectHello, createIdentity, createService, KIND, serveNode, serveRpc, source, type RpcConn } from "alligator"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let sent = 0

// Provider: sends 40 items as fast as the credits allow.
const service = createService([
	{
		name: "count",
		id: 8,
		kind: KIND.output,
		stream: async (_c, _input, output) => {
			for (let i = 1; i <= 40; i++) {
				await output(i) // waits while the reader has granted no credit
				sent = i
			}
			return "40 counted"
		},
	},
])
const providerSeed = randomBytes(32)
const conns: RpcConn[] = []
const server = serveNode(service, { accept: { handshake: { profile: "pq", appKey: "my-net", seed: providerSeed } }, onConn: (c) => conns.push(c) })
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
const port = (server.address() as AddressInfo).port

// Caller: reads one item every 100 ms.
const remote = createIdentity(providerSeed, "pq").peerId
const sc = await connectHello({ host: "127.0.0.1", port }, { profile: "pq", appKey: "my-net", seed: randomBytes(32), remote }, { features: 0n, tokenRefs: [] })
const conn = serveRpc(sc, undefined)
const s = source(conn, "count", [])
for await (const v of s) {
	console.log(`read ${v}, provider has sent ${sent}`)
	await sleep(100)
}
console.log(await s.result)

closeRpc(conn)
for (const c of conns) closeRpc(c)
server.close()
```

Terminal 2:

```sh
node credits.ts
```

Output:

```text
read 1, provider has sent 16
…
read 8, provider has sent 16
read 9, provider has sent 24
…
read 17, provider has sent 32
…
read 40, provider has sent 40
40 counted
```

## Test it

### Error cases

A wrong argument, a missing argument and an unknown method:

Terminal 2:

```sh
alligator node call add 2 x
alligator node call count
alligator node call nope
```

Output:

```text
error: add: 400 args[1]: type
error: count: 400 args[0]: missing
error: nope: 404 nope – the node does not offer this method (list with “node methods”)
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
- [SPEC 6.3 Flow control (credits)](../../spec/SPEC.en.md#63-flow-control-credits)
- [SPEC 6.6 Closing](../../spec/SPEC.en.md#66-closing)
- In the repository: [`js/examples/streams.ts`](../../js/examples/streams.ts)
- In the repository: [`go/examples/streams/main.go`](../../go/examples/streams/main.go)
- In the repository: [`rust/examples/streams.rs`](../../rust/examples/streams.rs)

Previous tutorial: [Methods in Rust](methods-rust.md) · Next tutorial: [Invitations](invitations.md)

[All guides](README.md)
