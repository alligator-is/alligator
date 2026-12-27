<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/docker.md)

# A service in Docker

A service needs two things to run: its program and the folder with its settings. The program goes into a Docker image, the folder is mounted from outside. That way no key is ever in the image, and you can use the same image in every network.

<details>
<summary>Terms: Service</summary>

- **Service**: Your program, created with `alligator new service`: it starts a node with your methods. Its settings are in a folder of their own.

</details>

**At the end you have:** A service as a Docker container whose key lives outside the image, and another computer that may call exactly its methods.

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
Root prod             Caller                              Container greeter
│── greeter.token ───▶│                                   │  (may call greeter.*, at most 90 days)
│                     │── CALL greeter.hello ["Anna"] ───▶│  (over port 4100)
│                     │◀── DONE "Hello, Anna!" ───────────│
│                     │── CALL admin.status ─────────────▶│
│                     │◀── ERROR 403 ─────────────────────│  (not in the token)
```

## What you need

- The command `alligator` and Docker.
- The project `my-stack` from “Get started” with the service `greeter`, started at least once with `alligator dev`. That creates the file with the exact package versions the Dockerfile needs.

The command `alligator`. You install it with Rust, which takes a few minutes:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.3
```

**Good to know:**

- Each block says which terminal it runs in: Terminal 1 usually runs the node, Terminal 2 talks to it. Blocks labelled “Output” show what should appear; you don't type them.
- Where it says `<peer-id>` or `…`, use your own values: peer IDs, tickets and tokens differ on your computer.
- On Windows use PowerShell. In Git Bash run `export MSYS_NO_PATHCONV=1` first, otherwise it turns addresses like `/ip4/…` into file paths.
- `root init` asks for a passphrase that encrypts the root key; scripts can set it in `ALLIGATOR_PASSPHRASE`.
- The command speaks German on German systems and English everywhere else; the outputs here are English, `--lang en` or `ALLIGATOR_LANG=en` gives the same.

## Step by step

### 1. Create a network for the server

The network `dev` is only for your computer. For real use you create one of its own, with its own root and passphrase. Your service gets its settings there right away; in it, the service listens on all addresses instead of only 127.0.0.1. The app key of the network is random and in `app.key`. Git does not take this file: back it up together with the root.

<details>
<summary>Terms: Network, Root</summary>

- **Network**: The nodes that trust the same root and share the same app key. `alligator new` creates the network `dev` for your computer; for servers you create your own, such as `prod`.
- **Root**: Your master key, encrypted with a passphrase. It signs tokens, and nodes that trust it accept them. It stays with you and never has to go onto a server.

</details>

Terminal 1:

```sh
cd my-stack
alligator new network prod
```

Output:

```text
root created (profile pq): …/.alligator/my-stack-prod.root
Network prod created: networks/prod
services in it: greeter

Please back up both together, they are not in Git:
  networks/prod/app.key   the appKey: without it no new node finds the others
  …/.alligator/my-stack-prod.root   the root: without it nobody can grant rights any more
```

### 2. Build the image

`alligator new service` has already written the `Dockerfile`. It builds in a first container and puts only the finished program into the image. So your server needs neither Rust nor Go.

Terminal 1:

```sh
docker build -t greeter services/greeter
```

### 3. Start the container

`-v` mounts the folder with the settings as `/node`. At its first start the service creates its key there. Keep this folder: without it the service would have a new peer ID at the next start. On Linux the user 1000 must be allowed to write to it; if your user number is different, first run `sudo chown -R 1000 networks/prod/greeter`. The second `-p` is for QUIC; a service in Node.js does not need it. On Windows the service says that others can read its key: a Windows folder always looks like that inside a container. There the rights count that the folder has in Windows.

<details>
<summary>Terms: Peer ID</summary>

- **Peer ID**: The identifier of a node or device, computed from its secret key. Rights always belong to a peer ID; a new key is a new peer ID.

</details>

Terminal 1:

```sh
docker run -d --name greeter -p 4100:4100 -p 4100:4100/udp -v ./networks/prod/greeter:/node greeter
docker logs greeter
```

Output:

```text
New key created, this node has a new peer ID.
Node <peer-id> is running. Stop it with Ctrl+C.
Listening on 0.0.0.0:4100
Listening on 0.0.0.0:4100 (QUIC)
```

### 4. Give the other computer an identity

Nobody may call the service yet. First the caller shows who it is. Here we play the caller in a second terminal, in a folder outside the project.

Terminal 2:

```sh
mkdir caller
cd caller
alligator node whoami
```

Output:

```text
identity created: …/caller/admin.seed (never check it in)
<caller-peer-id>
```

### 5. Give it a right

This token allows exactly this caller all methods that start with `greeter.`, and nothing else. It is valid for at most 90 days. It is signed with the root of the network `prod`; the command asks for its passphrase.

<details>
<summary>Terms: Token</summary>

- **Token**: A permission signed by the root: which peer ID may call which methods, and for how long. Kept as a file by whoever calls, or as text `alt1…`.

</details>

Terminal 1:

```sh
alligator token issue <caller-peer-id> --prefix greeter. --file $HOME/.alligator/my-stack-prod.root --out greeter.token
```

Output:

```text
token for <caller-peer-id>, valid until …, 316 bytes + seal
written: greeter.token
```

### 6. Connect

Copy `greeter.token` and `networks/prod/app.key` into the caller's folder. The peer ID is in the output of the container. `node connect` remembers all of it, after that the name of the method is enough.

Terminal 2:

```sh
alligator node connect <peer-id> --addr 127.0.0.1:4100 --token greeter.token --app-key-file app.key
```

Output:

```text
connected (network), target saved: …/caller/admin.target.json
You may not read the state of the node (admin.status). “node methods” shows its methods, “node call” calls them.
```

### 7. With Docker Compose

Instead of the long commands you describe everything in one file next to `project.json`. More services are simply added, each with its port and its folder.

`compose.yaml`:

```yaml
services:
  greeter:
    build: services/greeter
    ports: ["4100:4100", "4100:4100/udp"]
    volumes: ["./networks/prod/greeter:/node"]
    restart: unless-stopped
```

Terminal 1:

```sh
docker rm -f greeter
docker compose up -d --build
```

### 8. On the real server

Two things go there: the image (for example through a registry) and the folder `networks/prod/greeter`, which also holds the app key. Open port 4100 in the firewall for TCP and UDP and connect to the address of the server instead of 127.0.0.1. The root stays with you.

## Test it

### Call it

The allowed method answers, the service refuses any other.

Terminal 2:

```sh
alligator node call greeter.hello Anna
alligator node call admin.status
```

Output:

```text
"Hello, Anna!"
error: admin.status: 403 – not allowed: none of your tokens grants this method
```

### Restart it

The peer ID stays the same because the key is in the folder.

Terminal 1:

```sh
docker compose restart
docker compose logs --tail 3
```

Output:

```text
greeter-1  | Node <peer-id> is running. Stop it with Ctrl+C.
greeter-1  | Listening on 0.0.0.0:4100
greeter-1  | Listening on 0.0.0.0:4100 (QUIC)
```

### Stop it

The service closes its connections and is gone in less than a second.

Terminal 1:

```sh
docker compose down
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

- [SPEC 8.10 Closed mode (default)](../../spec/SPEC.en.md#810-closed-mode-default)
- [SPEC 11.4 Configuration of a node](../../spec/SPEC.en.md#114-configuration-of-a-node)
- In the repository: [`cli/templates/go/Dockerfile`](../../cli/templates/go/Dockerfile)
- In the repository: [`cli/templates/rust/Dockerfile`](../../cli/templates/rust/Dockerfile)

Previous tutorial: [In the browser over WebSocket](browser.md) · Next tutorial: [Several instances in Kubernetes](kubernetes.md)

[All guides](README.md)
