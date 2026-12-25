<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/network-key.md)

# Renewing the network key

All nodes of a network have the same app key. Whoever knows it finds them and sees when they run. It does not let anybody call anything; that takes a token. When a person or a device goes, finding should end, too: you give the network a new key. It applies after 7 days, and until then it goes from node to node, to everybody with a valid token. Whoever is excluded does not get it.

<details>
<summary>Terms: App key, Token</summary>

- **App key**: Keeps your network apart from others: only nodes with the same app key talk to each other; a token alone is not enough. It is random and in `app.key`.
- **Token**: A permission signed by the root: which peer ID may call which methods, and for how long. Kept as a file by whoever calls, or as text `alt1…`.

</details>

**At the end you have:** A network with a new key in which an excluded service no longer reaches anybody, while all others go on without interruption.

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
You                                    greeter                    guests
│── network renew ────────────────────▶│                          │  (new file next to node.json)
│                                      │◀── CALL node.key.sync ───│  (as soon as both are connected)
│                                      │── ITEM … ───────────────▶│  (the new key: guests has a valid token)
┄┄┄  ┄┄┄
│── network renew --exclude guests ───▶│                          │  (guests is excluded)
│                                      │◀── … ────────────────────│  (no answer any more)
```

## What you need

- The tutorial “Several services in one project”: the project `my-stack` with `greeter` and `guests`; `alligator dev` runs in terminal 1.
- The command in a version after `2.0.0-alpha.1`. Until it is out, build it from the repository: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`.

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

### 1. See what applies

The running node says since when its key applies, who may renew it and who is excluded. It never shows the key itself.

Terminal 2:

```sh
cd my-stack
alligator node key --node networks/dev/greeter
```

Output:

```text
network key: still the first one
  whoever has the right to renews it, e.g. in the project with “alligator network renew”.
```

### 2. Make a new key

The command asks for the passphrase of the network, because the renewal is signed with the root. For 7 days nothing changes. A device that was off for longer still gets in with the old key until 90 days after the switch and fetches the new one while doing so.

Terminal 2:

```sh
alligator network renew
```

Output:

```text
new appKey for the network dev, it applies from 2027-01-01T18:16:12Z. Until then everything goes on with the present one.
After that the present one still opens connections for 90 days, so that those who were off for long come back.
key: networks/dev/renewals.key, with a copy for: greeter, guests. It belongs in the backup, not in Git.

running services notice it by themselves within 10 seconds, no new start is needed.
```

### 3. Exclude somebody

Instead of a service, a peer ID works, too. As soon as the nodes know of it, they close the connection and accept none any more. The excluded one can still find them until the new key applies. If something was stolen, add `--fast`: then it applies after one hour. Whoever is off at that time finds the others afterwards only through addresses they know. With `--readmit` you let somebody in again. An exclusion stays even if you later exclude the one who said it; so after a theft look at the list and readmit whom the thief has excluded.

<details>
<summary>Terms: Peer ID</summary>

- **Peer ID**: The identifier of a node or device, computed from its secret key. Rights always belong to a peer ID; a new key is a new peer ID.

</details>

Terminal 2:

```sh
alligator network renew --exclude guests
```

Output:

```text
new appKey for the network dev, it applies from 2027-01-01T18:16:25Z. Until then everything goes on with the present one.
After that the present one still opens connections for 90 days, so that those who were off for long come back.
key: networks/dev/renewals.key, with a copy for: greeter. It belongs in the backup, not in Git.
excluded: <peer-id>
No node that knows of it accepts connections from there any more. The peer can still find the nodes until the switch.
excluded and therefore without a copy: guests

running services notice it by themselves within 10 seconds, no new start is needed.
```

### 4. On servers

A server is not on your computer, so you copy the file there. One is enough if it is connected to the others: it passes the key on, without a new start. In Kubernetes `renewals.key` goes into the secret as well. What an instance hears from others after that it forgets when it restarts, and asks for it again.

Terminal 2:

```sh
alligator network renew --network prod --exclude <peer-id>
scp networks/prod/greeter/renewals.key <user>@203.0.113.7:greeter/
```

Output:

```text
new appKey for the network prod, it applies from 2027-01-01T18:18:47Z. Until then everything goes on with the present one.
After that the present one still opens connections for 90 days, so that those who were off for long come back.
key: networks/prod/renewals.key, with a copy for: greeter, guests. It belongs in the backup, not in Git.
excluded: <peer-id>
No node that knows of it accepts connections from there any more. The peer can still find the nodes until the switch.

copy to one server that is connected to the others: renewals.key from the folder of the service in networks/prod, there next to node.json. A running node notices it by itself within 10 seconds and passes the new key on to the others.
Whoever was not connected to any of them by 2027-01-01T18:18:47Z needs the file, too.
```

### 5. Nodes of people, without a project

Where somebody invites others with invitations, the network has no root. There the node that invites renews the key: with `node key`, or in the app under “Access”, “Network key”. If you report an own device lost, it does so by itself, and the new key applies after one hour. Report it quickly and on each of your devices: until then a thief can do everything with it that you can, including excluding your other devices. If that has already happened at one of your guests, they need a new invitation and a new folder.

<details>
<summary>Terms: Root</summary>

- **Root**: Your master key, encrypted with a passphrase. It signs tokens, and nodes that trust it accept them. It stays with you and never has to go onto a server.

</details>

Terminal 2:

```sh
alligator node key --exclude <peer-id> --node <path>/my-node
alligator invite lost <peer-id> --node <path>/my-node
```

Output:

```text
new network key, it applies from 2027-01-01T18:17:38Z. It goes by itself to everybody who may have it.
network key: still the first one
  the new one applies from 2027-01-01T18:17:38Z
  this node can renew it: alligator node key --renew, --exclude <peer-id>, --readmit <peer-id>
  excluded since 2026-12-25T18:17:38Z: <peer-id>

<peer-id> reported lost: 1 revocation entries
  the network gets a new key that applies in one hour. After that the device no longer finds anybody.
```

## Test it

### The excluded one no longer gets in

Its token is still valid, but the connection itself already fails. It does not learn why.

Terminal 2:

```sh
alligator node call greeter.hello Ben --as networks/dev/guests --peer <peer-id> --addr 127.0.0.1:4100
```

Output:

```text
error: connection to 127.0.0.1:4100 failed: Handshake. Check: peer ID, app key and profile
```

### Readmit

That is a new key, too. `guests` needs a token all the same; its own is still valid.

Terminal 2:

```sh
alligator network renew --readmit guests
alligator node key --node networks/dev/greeter
```

Output:

```text
new appKey for the network dev, it applies from 2027-01-01T18:16:41Z. Until then everything goes on with the present one.
After that the present one still opens connections for 90 days, so that those who were off for long come back.
key: networks/dev/renewals.key, with a copy for: greeter, guests. It belongs in the backup, not in Git.
readmitted: <peer-id>

running services notice it by themselves within 10 seconds, no new start is needed.
network key: still the first one
  the new one applies from 2027-01-01T18:16:12Z
  whoever has the right to renews it, e.g. in the project with “alligator network renew”.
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

- [SPEC 2.6 Renewing the `appKey` (since 0.154)](../../spec/SPEC.en.md#26-renewing-the-appkey-since-0154)
- [SPEC 11.4 Configuration of a node](../../spec/SPEC.en.md#114-configuration-of-a-node)
- In the repository: [`interop/keys.ts`](../../interop/keys.ts)

Previous tutorial: [Forwarding ports: SSH and other programs](port-forwarding.md) · Next tutorial: [In the browser over WebSocket](browser.md)

[All guides](README.md)
