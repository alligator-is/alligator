<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/first-node.md)

# Your first node

A node offers methods to its peers. The root is your master key: nodes trust it, and the tokens it signs decide who may call what. Here you set up both with the command alligator, start the node, look at it, and let a second device in.

<details>
<summary>Terms: Node, Method, Root, Token</summary>

- **Node**: A program that offers methods and takes calls: on your computer, a server or another device. Every node has its own secret key (`node.seed`).
- **Method**: A function a node offers over the network, with a name such as `admin.status` or `greeter.hello`. Tokens decide who may call it.
- **Root**: Your master key, encrypted with a passphrase. It signs tokens, and nodes that trust it accept them. It stays with you and never has to go onto a server.
- **Token**: A permission signed by the root: which peer ID may call which methods, and for how long. Kept as a file by whoever calls, or as text `alt1…`.

</details>

**At the end you have:** A running node that only lets in peers with a token from your root, and a second device that may call exactly one method.

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
Root                   Node                          Second device
│── my-net.root.id ───▶│                             │  (in node.json: the node trusts it)
│── my-net.token ───────────────────────────────────▶│  (may call admin.status for 7 days)
│                      │◀── CALL admin.status ───────│  (with token and app key)
│                      │── DONE … ──────────────────▶│  (allowed)
│                      │◀── CALL admin.config.get ───│
│                      │── ERROR 403 ───────────────▶│  (not in the token: refused)
```

## What you need

- The command `alligator`, nothing else: this node has only its built-in methods.

The command `alligator`. You install it with Rust, which takes a few minutes:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.5
```

**Good to know:**

- Each block says which terminal it runs in: Terminal 1 usually runs the node, Terminal 2 talks to it. Blocks labelled “Output” show what should appear; you don't type them.
- Where it says `<peer-id>` or `…`, use your own values: peer IDs, tickets and tokens differ on your computer.
- On Windows use PowerShell. In Git Bash run `export MSYS_NO_PATHCONV=1` first, otherwise it turns addresses like `/ip4/…` into file paths.
- `root init` asks for a passphrase that encrypts the root key; scripts can set it in `ALLIGATOR_PASSPHRASE`.
- The command speaks German on German systems and English everywhere else; the outputs here are English, `--lang en` or `ALLIGATOR_LANG=en` gives the same.

## Step by step

### 1. Create a root

`root init` asks for a passphrase and stores the root key encrypted in `my-net.root`; next to it, `my-net.root.id` holds the public root ID (`bq…`) and `my-net.root.revocations` the list of what it has revoked, empty for now. All three belong in the backup. Keep the passphrase: you need it to issue tokens.

Terminal 1:

```sh
mkdir first-node
cd first-node
alligator root init --file my-net.root
```

Output:

```text
root created (profile pq): …/first-node/my-net.root
bq…
```

### 2. Set up the node

`node init` writes `node.seed` (the node's secret key), `node.json` (its settings), `access.datalog` (rights of groups) and `app.key`. That file holds a random app key. It separates your network from others: only nodes with the same app key can talk to each other. Keep it secret, and give it to further nodes of your network with `--app-key-file`.

Terminal 1:

```sh
alligator node init --listen /ip4/127.0.0.1/tcp/4100 --root my-net.root.id
```

Output:

```text
node created in …/first-node (never check in node.seed and app.key)
This made a new network, its appKey is in …/first-node/app.key. …
config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100
```

### 3. Look at node.json and check it

`mode: closed` lets in only peers with a valid token from one of the `roots`. `listen` says where the node listens; 127.0.0.1 means: only for this computer. `node check` reports all errors at once.

<details>
<summary>Terms: Multiaddr</summary>

- **Multiaddr**: An address written as a path: `/ip4/127.0.0.1/tcp/4100` is the IP address 127.0.0.1 with TCP port 4100. A `/ws` at the end means WebSocket, and `/udp/4100/quic-v1` means QUIC on UDP port 4100.

</details>

`node.json`:

```json
{
  "v": 1,
  "seed": "node.seed",
  "appKeyFile": "app.key",
  "profile": "pq",
  "listen": ["/ip4/127.0.0.1/tcp/4100"],
  "roots": ["bq…"],
  "mode": "closed",
  "access": "access.datalog"
}
```

Terminal 1:

```sh
alligator node check
```

Output:

```text
config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100
```

### 4. Start the node

The node runs until you stop it. Besides its network address it listens on a local pipe (on Linux and macOS a socket file): commands on the same computer reach it there without a token.

Terminal 1:

```sh
alligator run node.json
```

Output:

```text
node running: <peer-id>
  listening    127.0.0.1:4100
  local        \\.\pipe\alligator-<peer-id>
stop with Ctrl+C
```

### 5. Look at the running node

Open a second terminal in the folder above `first-node`. A node without own methods offers only its built-in `admin.` and `node.` methods; the tutorials on methods add your own.

Terminal 2:

```sh
cd first-node
alligator node status
alligator node methods
```

Output:

```text
connections     1
peer-id         <peer-id>
profile         pq
uptime-s        7
…
admin.status           call    node state
…
36 functions and streams (whether you may call them is decided by the node)
```

### 6. A second device: its peer ID

The second device is a third terminal in the same parent folder; on a real second computer it works the same. `node whoami` creates its identity (`admin.seed`) and prints its peer ID.

<details>
<summary>Terms: Peer ID</summary>

- **Peer ID**: The identifier of a node or device, computed from its secret key. Rights always belong to a peer ID; a new key is a new peer ID.

</details>

Terminal 3:

```sh
mkdir device-b
cd device-b
alligator node whoami
```

Output:

```text
identity created: …/device-b/admin.seed (never check it in)
<device-peer-id>
```

### 7. A token for the second device

Back in Terminal 2: the root signs a token that lets this one peer call `admin.status` for seven days. Without `--file` the command looks for `root.root`.

Terminal 2:

```sh
alligator token issue <device-peer-id> --right admin.status --expires 7d --file my-net.root --out ../device-b/my-net.token
```

Output:

```text
token for <device-peer-id>, valid until …, 335 bytes + seal
written: ../device-b/my-net.token
```

### 8. The node's ticket

A ticket (`alg1…`) holds the node's peer ID and addresses, so it can be shared as text or QR code (`--qr`). The second device reads it with `ticket show`.

<details>
<summary>Terms: Ticket</summary>

- **Ticket**: A text `alg1…` or QR code with the peer ID and addresses of a node: who it is and where to reach it. It holds no rights.

</details>

Terminal 2:

```sh
alligator ticket create node.json
```

Terminal 3:

```sh
alligator ticket show alg1…
```

Output:

```text
ticket ok: profile=pq addresses=1 static-ek=no chars=134
peer-id  <peer-id>
address  /ip4/127.0.0.1/tcp/4100
```

## Test it

### Call the node from the second device

Over the network, with the peer ID and address from the ticket, the token and the app key. On a real second computer you copy `app.key` there for this.

Terminal 3:

```sh
alligator node status --peer <peer-id> --addr 127.0.0.1:4100 --token my-net.token --app-key-file ../first-node/app.key
```

Output:

```text
connections     1
peer-id         <peer-id>
…
```

### A method without a right is refused

The token allows only `admin.status`, so the node answers `403`. Its audit log records the refusal.

<details>
<summary>Terms: Error code</summary>

- **Error code**: A number as in HTTP: 400 wrong arguments, 403 not allowed, 404 unknown method, 499 cancelled, 504 no answer in time. From 1000 on they are your own.

</details>

Terminal 3:

```sh
alligator node call admin.config.get --peer <peer-id> --addr 127.0.0.1:4100 --token my-net.token --app-key-file ../first-node/app.key
```

Terminal 2:

```sh
alligator node log --since 1h
```

Output:

```text
error: admin.config.get: 403 – not allowed: none of your tokens grants this method

…Z forbidden peer=1b24… admin.config.get
1 entries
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

- [SPEC 11.3 Key file of the root](../../spec/SPEC.en.md#113-key-file-of-the-root)
- [SPEC 11.4 Configuration of a node](../../spec/SPEC.en.md#114-configuration-of-a-node)
- [SPEC 8.10 Closed mode (default)](../../spec/SPEC.en.md#810-closed-mode-default)

Next tutorial: [Methods in Rust](methods-rust.md)

[All guides](README.md)
