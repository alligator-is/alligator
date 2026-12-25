<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/port-forwarding.md)

# Forwarding ports: SSH and other programs

A node can lead its peers to programs that run on its computer or in its network. It names them in node.json; everything else stays closed, because the caller gives only the name, never an address. The connection is encrypted, gets through routers and over a relay, and each one needs the right to it. The example takes SSH; a database or a web server works the same way. It works with TCP only.

<details>
<summary>Terms: Node, Token</summary>

- **Node**: A program that offers methods and takes calls: on your computer, a server or another device. Every node has its own secret key (`node.seed`).
- **Token**: A permission signed by the root: which peer ID may call which methods, and for how long. Kept as a file by whoever calls, or as text `alt1…`.

</details>

**At the end you have:** An SSH login that runs through your node, without SSH's port being open to the network, and a token that is good for nothing else.

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
SSH program         Second device                          Node                 SSH server
│◀═ ssh -p 2222 ═══▶│                                      │                    │  (only on this computer)
│                   │── CALL node.forward.open ["ssh"] ───▶│                    │  (with the token for “ssh”)
│                   │                                      │◀═ 127.0.0.1:22 ═══▶│  (the node connects)
│                   │◀═ ITEM … ═══════════════════════════▶│                    │  (the bytes of SSH)
┄┄┄  ┄┄┄
│                   │── CALL node.forward.open ["web"] ───▶│                    │  (another target)
│                   │◀── ERROR 403 ────────────────────────│                    │  (not in the token: refused)
```

## What you need

- The tutorial “Your first node”: the folder `first-node` with the node, and the second device in `device-b`.
- The command in a version after `2.0.0-alpha.1`. The one that comes with the app `0.1.0` (releases on GitHub) is new enough, or build it from the repository: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`.
- An SSH server on the computer of the node. Without one, take another program with a TCP port.

The command `alligator`. You install it with Rust, which takes a few minutes:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.1
```

**Good to know:**

- Each block says which terminal it runs in: Terminal 1 usually runs the node, Terminal 2 talks to it. Blocks labelled “Output” show what should appear; you don't type them.
- Where it says `<peer-id>` or `…`, use your own values: peer IDs, tickets and tokens differ on your computer.
- On Windows use PowerShell. In Git Bash run `export MSYS_NO_PATHCONV=1` first, otherwise it turns addresses like `/ip4/…` into file paths.
- `root init` asks for a passphrase that encrypts the root key; scripts can set it in `ALLIGATOR_PASSPHRASE`.
- The command speaks German on German systems and English everywhere else; the outputs here are English, `--lang en` or `ALLIGATOR_LANG=en` gives the same.

## Step by step

### 1. Name the target

Stop the node, add `forward` to `node.json` and start it again. The name is up to you, the target is `<host>:<port>`. The note of `node check` matters: the SSH server sees only your node, not the device behind it. SSH still asks for a key or a password. Some databases do not when you come from 127.0.0.1; then only the token protects them.

<details>
<summary>Terms: Root</summary>

- **Root**: Your master key, encrypted with a passphrase. It signs tokens, and nodes that trust it accept them. It stays with you and never has to go onto a server.

</details>

`first-node/node.json`:

```json
{
  …
  "forward": { "ssh": "127.0.0.1:22" },
  …
}
```

Terminal 1:

```sh
alligator node check
alligator run node.json
```

Output:

```text
config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100
note: port forwarding to ssh. The target sees only this node, often as 127.0.0.1. If it asks for no login from there, only the token protects it.
node running: <peer-id>
…
```

### 2. A token for this target only

`--forward ssh` allows this one forwarding and nothing else, no other method of the node either. Name several targets with several `--forward`.

Terminal 2:

```sh
cd first-node
alligator token issue <device-peer-id> --forward ssh --expires 30d --file my-net.root --out ../device-b/ssh.token
```

Output:

```text
token for <device-peer-id>, valid until …, 360 bytes + seal
written: ../device-b/ssh.token
```

### 3. Remember the node

With `node connect` the second device remembers address, token and app key in its folder. The other commands there then work without them.

Terminal 3:

```sh
cd device-b
alligator node connect <peer-id> --addr 127.0.0.1:4100 --token ssh.token --app-key-file ../first-node/app.key
```

Output:

```text
connected (network), target saved: …/device-b/admin.target.json
You may not read the state of the node (admin.status). “node methods” shows its methods, “node call” calls them.
```

### 4. Through a port

The command listens on port 2222, only on this computer, and leads every connection to the target. While it runs, every program on this computer can use the port. With another address, such as `--listen 0.0.0.0:2222`, other computers can too, with your right; the command warns about it.

Terminal 3:

```sh
alligator node forward ssh --listen 2222
```

Terminal 4:

```sh
ssh -p 2222 <user>@127.0.0.1
```

Output:

```text
127.0.0.1:2222 now leads to “ssh”. Stop it with Ctrl+C.
```

### 5. Or without a port, for SSH only

SSH can run its connection through a command. Then no port is open on your computer and `ssh home` is enough; `scp`, `sftp` and `git` work the same way. For `<path>` put in the full path, on Windows with `/` instead of `\`.

`~/.ssh/config`:

```
Host home
  User <user>
  ProxyCommand alligator node forward ssh --stdio --dir <path>/device-b
```

Terminal 4:

```sh
ssh home
```

## Test it

### Another target is refused

The token is good for `ssh` only. The device does not learn which other targets the node has. The refusal is in the audit log of the node.

Terminal 4:

```sh
cd device-b
alligator node forward web --stdio
```

Output:

```text
error: node.forward.open: 403 – not allowed: none of your tokens grants this method
```

### Revoking also ends what is running

Leave an SSH session open and revoke the token. The node ends it within about two seconds. The same happens when the token expires.

Terminal 2:

```sh
alligator token revoke ../device-b/ssh.token --file my-net.root --out ssh.rev
alligator node revocations put ssh.rev
```

Output:

```text
revocation 1 signed (3540 bytes, valid until …): ssh.rev
…
revocation added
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

- [SPEC 12.6 Port forwarding (since 0.153)](../../spec/SPEC.en.md#126-port-forwarding-since-0153)
- [SPEC 8.6 Restriction by the holder (attenuation)](../../spec/SPEC.en.md#86-restriction-by-the-holder-attenuation)

Previous tutorial: [Load balancing](load-balancing.md) · Next tutorial: [Renewing the network key](network-key.md)

[All guides](README.md)
