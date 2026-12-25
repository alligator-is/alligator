<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/browser.md)

# In the browser over WebSocket

The TypeScript library also runs in browsers. A page connects over WebSocket with a ticket and a token; it never holds a root key. If the page is served over https, the node must be reachable encrypted as well: at an address with `/tls/ws` or behind a reverse proxy with TLS.

<details>
<summary>Terms: Ticket, Token</summary>

- **Ticket**: A text `alg1…` or QR code with the peer ID and addresses of a node: who it is and where to reach it. It holds no rights.
- **Token**: A permission signed by the root: which peer ID may call which methods, and for how long. Kept as a file by whoever calls, or as text `alt1…`.

</details>

**At the end you have:** A web page that connects to your node over WebSocket, calls its methods and cancels a stream, without ever seeing a root key.

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
Web server                 Page in the browser         Node
│── index.html, app.js ───▶│                           │  (only the page, no keys)
│                          │◀═ WebSocket ═════════════▶│  (with ticket and token)
│                          │── CALL echo ["hello"] ───▶│
│                          │◀── DONE "hello" ──────────│
│                          │── CALL count [20] ───────▶│
│                          │◀── ITEM 1 … ITEM 3 ───────│
│                          │── ERROR 499 ─────────────▶│  (Cancel stops it)
```

## What you need

- The command `alligator`.
- Node.js 24.12 or newer, git, Python (or any static web server) and a browser.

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

### 1. Build the browser library and the page

The library becomes plain JavaScript without a bundler; the page is the example of the repository.

Terminal 1:

```sh
mkdir browser-demo
cd browser-demo
git clone https://github.com/alligator-is/alligator.git
cd alligator/js
npm ci
npm run build
npm run build:browser -- --out ../../page/lib
cd ../..
cp alligator/examples/browser/index.html page/
cp alligator/examples/browser/app.js page/
```

Output:

```text
…/browser-demo/page/lib: 27 modules, 24 files from @noble
```

### 2. Create the node

A service in its own folder, so that the web server never serves `node.seed` or the root. The methods come from the example of the repository. `my-net` is the app key already filled in on the page. The command warns that it can be guessed; to try things on your computer it is enough.

Terminal 1:

```sh
alligator new service web-node --lang ts --lib alligator --app-key my-net
cp alligator/examples/browser/methods.ts web-node/
cd web-node
alligator root init --file my-net.root
```

Output:

```text
…
root created (profile pq): …/browser-demo/web-node/my-net.root
bq…
```

### 3. Set root, addresses and origin

In `web-node/node/node.json`: `roots` gets the ID that `root init` has just printed. `listen` gets two addresses, the one with `/ws` is for browsers. `ws.origins` allows the page; without it the node refuses every browser.

<details>
<summary>Terms: Root, Multiaddr</summary>

- **Root**: Your master key, encrypted with a passphrase. It signs tokens, and nodes that trust it accept them. It stays with you and never has to go onto a server.
- **Multiaddr**: An address written as a path: `/ip4/127.0.0.1/tcp/4100` is the IP address 127.0.0.1 with TCP port 4100. A `/ws` at the end means WebSocket.

</details>

`web-node/node/node.json`:

```json
{
  …
  "listen": ["/ip4/127.0.0.1/tcp/4100", "/ip4/127.0.0.1/tcp/4101/ws"],
  "ws": { "origins": ["http://localhost:8080"] },
  "roots": ["bq…"],
  …
}
```

### 4. Start the node

Terminal 1:

```sh
alligator run
```

Output:

```text
building web-node (TypeScript) …
npm install …
New key created, this node has a new peer ID.
Node <peer-id> is running. Stop it with Ctrl+C.
Listening on 127.0.0.1:4100
```

### 5. Serve the page

In a second terminal. Only on 127.0.0.1.

Terminal 2:

```sh
cd browser-demo/page
python -m http.server 8080 --bind 127.0.0.1
```

Output:

```text
Serving HTTP on 127.0.0.1 port 8080 (http://127.0.0.1:8080/) ...
```

### 6. Create a ticket

In a third terminal, with the WebSocket address only.

Terminal 3:

```sh
cd browser-demo/web-node
alligator ticket create node/node.json --addr /ip4/127.0.0.1/tcp/4101/ws
```

Output:

```text
alg1…
```

### 7. A token for the page

Open exactly `http://localhost:8080/` (`127.0.0.1` would be another origin). Paste the ticket; the page shows its own peer ID. Issue a token for it, paste the token (`alt1…`) and press Connect. Do not reload the page: its throwaway identity would change and the token no longer fit.

Terminal 3:

```sh
alligator token issue <page-peer-id> --right echo --right count --expires 1d --file my-net.root
```

Output:

```text
alt1…
token for <page-peer-id>, valid until …, 315 bytes + seal
```

## Test it

### Call echo

The page lists the node's methods. Choose `echo`, enter `["hello"]` and press Call.

Output:

```text
connected to <peer-id>
…
echo → "hello"
```

### Read a stream and cancel it

Choose `count`, enter `[20]`, press Call, then Cancel.

Output:

```text
  item 1
  item 2
  item 3
count: cancelled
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

- [SPEC 3.1 WebSocket](../../spec/SPEC.en.md#31-websocket)
- In the repository: [`examples/browser/README.md`](../../examples/browser/README.md)
- In the repository: [`examples/browser/app.js`](../../examples/browser/app.js)
- In the repository: [`js/src/browser.ts`](../../js/src/browser.ts)

Previous tutorial: [Load balancing](load-balancing.md) · Next tutorial: [A service in Docker](docker.md)

[All guides](README.md)
