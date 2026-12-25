<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/load-balancing.md)

# Load balancing

Nodes can report how busy they are. A call that several nodes could take then goes to the one with the most room. You can say what the call needs, such as a GPU, and limit it to a group of nodes, for example a zone like `zone:ch`.

<details>
<summary>Terms: Node, Group</summary>

- **Node**: A program that offers methods and takes calls: on your computer, a server or another device. Every node has its own secret key (`node.seed`).
- **Group**: A name for several rights, such as `users`. A token only names the group; what it allows is written at the node, in `access.datalog`.

</details>

**At the end you have:** Three nodes with the same method, and calls that go to the least busy one, can be limited to a zone and survive a node going down.

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
Caller                       a  b  c
│── CALL work ──────────────▶│  │  │  (a has the most room)
│◀── DONE "answered by a" ───│  │  │
│── CALL work ────────────────────▶│  (with --group zone:de: only c)
│◀── DONE "answered by c" ─────────│
┄┄┄ a goes down ┄┄┄
│── CALL work ─────────────────▶│  │  (b takes over)
│◀── DONE "answered by b" ──────│  │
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

### 1. Create a service and a root

The program that `alligator new service` writes starts one node. Here it runs three times, each time with other settings; the prepared folder `node` stays unused.

<details>
<summary>Terms: Service, Root</summary>

- **Service**: Your program, created with `alligator new service`: it starts a node with your methods. Its settings are in a folder of their own.
- **Root**: Your master key, encrypted with a passphrase. It signs tokens, and nodes that trust it accept them. It stays with you and never has to go onto a server.

</details>

Terminal 1:

```sh
alligator new service lb --lang ts   # before the first release also: --lib /path/to/alligator
cd lb
npm install
alligator root init --file my-net.root
```

### 2. Create three nodes

Same root, one folder and port each. The first node makes a random app key; the others get it from its file `a/app.key`.

<details>
<summary>Terms: App key</summary>

- **App key**: Keeps your network apart from others: only nodes with the same app key talk to each other; a token alone is not enough. It is random and in `app.key`.

</details>

Terminal 1:

```sh
alligator node init --listen /ip4/127.0.0.1/tcp/4101 --root my-net.root.id --dir a
alligator node init --app-key-file a/app.key --listen /ip4/127.0.0.1/tcp/4102 --root my-net.root.id --dir b
alligator node init --app-key-file a/app.key --listen /ip4/127.0.0.1/tcp/4103 --root my-net.root.id --dir c
```

### 3. Switch on load reports

Add `"load": true` to `a/node.json`, `b/node.json` and `c/node.json`. Without it a node reports nothing.

`a/node.json`:

```json
{
  …
  "access": "access.datalog",
  "load": true
}
```

### 4. Write the method

Replace the content of `methods.ts`. The method is the same on every node; it answers with the name of the node's folder.

`methods.ts`:

```ts
// The same method on every node: answers with the name of the node's folder (a, b, c).
import { basename, dirname, resolve } from "node:path"
import type { ServiceMethod } from "alligator"

// The program is started as: node main.ts <path of node.json>
const name = basename(dirname(resolve(process.argv[2] ?? "node.json")))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export const methods: ServiceMethod[] = [
	{
		name: "work",
		id: 8,
		describe: {
			desc: "does 100 ms of work and says which node did it",
			args: { t: "tuple", elems: [] },
			result: { t: "str" },
			idempotent: true,
		},
		handler: async () => {
			await sleep(100)
			console.log(`work done on ${name}`)
			return `answered by ${name}`
		},
	},
]
```

### 5. Start the three nodes

One terminal each, all in the folder `lb`. `alligator run` starts a service with the one folder that holds its settings. For several nodes, start the program yourself and give it the path of each `node.json`.

Terminal 1:

```sh
node main.ts a/node.json
```

Terminal 2:

```sh
cd lb
node main.ts b/node.json
```

Terminal 3:

```sh
cd lb
node main.ts c/node.json
```

Output:

```text
New key created, this node has a new peer ID.
Node <peer-id> is running. Stop it with Ctrl+C.
Listening on 127.0.0.1:4101
```

### 6. See the ranking

In a fourth terminal. `--candidates` shows the order in which the nodes would be chosen, and why: cost, free share, open calls, CPU, RAM, bandwidth, groups. Peer IDs are shortened to their first and last six characters; open calls count only running calls of the application, not this query.

Terminal 4:

```sh
cd lb
alligator node call work --balance --node a/node.json --node b/node.json --node c/node.json --candidates
```

Output:

```text
peer           tier  cost  f     open/max  cpu  ram   net  groups
<peer-a>       0     89    0.60  0/64      60   3136  –    –
<peer-b>       0     91    0.60  0/64      60   3136  –    –
<peer-c>       0     93    0.60  0/64      60   3136  –    –
```

### 7. Spread calls

`cost` (default) chooses by load, `roundRobin` takes turns, `key` sends the same key to the same node.

Terminal 4:

```sh
alligator node call work --balance --node a/node.json --node b/node.json --node c/node.json --repeat 6
alligator node call work --balance --node a/node.json --node b/node.json --node c/node.json --mode roundRobin --repeat 3
alligator node call work --balance --node a/node.json --node b/node.json --node c/node.json --mode key --key customer-17 --repeat 3
```

Output:

```text
"answered by a"
"answered by b"
"answered by a"
"answered by b"
"answered by b"
"answered by a"

"answered by b"
"answered by c"
"answered by a"

"answered by b"
"answered by b"
"answered by b"
```

### 8. Say what the call needs

`must` names what a node must have, `should` what would be better, and `important` what counts most when comparing. No node here has a GPU, so there is no provider (503).

Terminal 4:

```sh
alligator node call work --balance --node a/node.json --node b/node.json --node c/node.json --needs '{"must":{"gpu":{"vram":8192}}}'
```

Output:

```text
error: work: 503 no provider for work fits
```

### 9. Limit the choice to a zone

A zone is a group that the node proves with a token from the root. Take each node's peer ID from `node status`, issue the tokens and put them into the nodes; then `--group` limits the choice.

<details>
<summary>Terms: Token</summary>

- **Token**: A permission signed by the root: which peer ID may call which methods, and for how long. Kept as a file by whoever calls, or as text `alt1…`.

</details>

Terminal 4:

```sh
alligator node status --node a/node.json
alligator token issue <peer-a> --group zone:ch --file my-net.root --out a-zone.token
alligator token issue <peer-b> --group zone:ch --file my-net.root --out b-zone.token
alligator token issue <peer-c> --group zone:de --file my-net.root --out c-zone.token
alligator node tokens put a-zone.token --node a/node.json
alligator node tokens put b-zone.token --node b/node.json
alligator node tokens put c-zone.token --node c/node.json
alligator node call work --balance --node a/node.json --node b/node.json --node c/node.json --group zone:de --repeat 3
```

Output:

```text
"answered by c"
"answered by c"
"answered by c"
```

## Test it

### A node fails

Press Ctrl+C in Terminal 1 (node a): the calls go to b and c.

Terminal 4:

```sh
alligator node call work --balance --node a/node.json --node b/node.json --node c/node.json --repeat 4
```

Output:

```text
a/node.json: not reachable, left out (…)
"answered by c"
"answered by b"
…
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

- [SPEC 12.5 Load balancing](../../spec/SPEC.en.md#125-load-balancing)
- [SPEC 11.4 Configuration of a node](../../spec/SPEC.en.md#114-configuration-of-a-node)
- [SPEC 8.4 Groups](../../spec/SPEC.en.md#84-groups)

Previous tutorial: [Several services in one project](several-services.md) · Next tutorial: [In the browser over WebSocket](browser.md)

[All guides](README.md)
