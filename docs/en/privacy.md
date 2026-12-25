<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/privacy.md)

# Privacy: periods, access requests, deletion

A node keeps an audit log: refused calls, invalid tokens, refused connections and errors. It holds pseudonyms instead of peer IDs, sometimes an IP address, never the content of a call. Even that can be data about people. Here you see what the node writes down, how long it stays, and how you answer when someone asks for their data or wants it deleted.

<details>
<summary>Terms: Node, Peer ID</summary>

- **Node**: A program that offers methods and takes calls: on your computer, a server or another device. Every node has its own secret key (`node.seed`).
- **Peer ID**: The identifier of a node or device, computed from its secret key. Rights always belong to a peer ID; a new key is a new peer ID.

</details>

**At the end you have:** A node whose log stays for as long as you need it, and the two commands for the day someone asks about their data.

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
You, at the node's computer       Node                          Second device
│── CALL admin.config.set ───────▶│                             │  (new periods, from the next start on)
│── CALL admin.privacy.export ───▶│                             │
│◀── DONE … ──────────────────────│                             │  (everything about this peer ID)
│── CALL admin.privacy.delete ───▶│                             │  (delete what does not have to stay)
┄┄┄  ┄┄┄
│                                 │◀── CALL admin.config.set ───│  (the same over the network)
│                                 │── ERROR 403 ───────────────▶│  (only at the node itself)
```

## What you need

- The tutorial “Your first node”: the node in `first-node` runs in terminal 1, and the second device has called it before.

The command `alligator`. Before the first release, build it from the repository (needs Rust; takes a few minutes):

Shell:

```sh
cargo install --git https://github.com/alligator-is/alligator alligator-is-cli
```

**Good to know:**

- Each block says which terminal it runs in: Terminal 1 usually runs the node, Terminal 2 talks to it. Blocks labelled “Output” show what should appear; you don't type them.
- Where it says `<peer-id>` or `…`, use your own values: peer IDs, tickets and tokens differ on your computer.
- On Windows use PowerShell. In Git Bash run `export MSYS_NO_PATHCONV=1` first, otherwise it turns addresses like `/ip4/…` into file paths.
- `root init` asks for a passphrase that encrypts the root key; scripts can set it in `ALLIGATOR_PASSPHRASE`.
- The command speaks German on German systems and English everywhere else; the outputs here are English, `--lang en` or `ALLIGATOR_LANG=en` gives the same.

## Step by step

### 1. See what is in the log

Each line: time, kind, the pseudonym of the peer and what it was about. The IP address is there only for connections. The log is in `audit/` next to node.json; the node truncates the IP addresses after 7 days and deletes the entries after 30. In the app you find the same under “Log”.

Terminal 2:

```sh
cd first-node
alligator node log --since 30d
```

Output:

```text
…Z forbidden peer=8756… admin.config.get
1 entries
```

### 2. Set the periods

If you need others, set them in days: `log.keepDays` (1 to 730) for the whole entry, `log.ipDays` (0 to 730, at most as much as `keepDays`) for the full IP address; 0 truncates it when it is written. Then restart the node in terminal 1. Keeping entries longer means more data about others: for more than 30 days you need a reason (GDPR, Swiss DSG). Shorter periods delete what is older at the next start; longer ones bring nothing back. In the app these are two sliders in the settings of the node.

Terminal 2:

```sh
alligator node config set log.keepDays=90 log.ipDays=7
```

Terminal 1:

```sh
alligator run node.json
```

Output:

```text
saved; takes effect after the node restarts
```

### 3. Answer a request

If someone asks what you have about them, you need their peer ID. The command prints as JSON everything this node has stored about it: log entries, tokens, keys, invitations, addresses and open connections. Ask several nodes one by one.

Terminal 2:

```sh
alligator node privacy export <device-peer-id>
```

Output:

```text
{"log":[[1798161516287,"forbidden","hex:8756…",null,"admin.config.get"]],"from":[],"keys":["hex:2578…"],…,"tokens":[["hex:128a…",…]],…,"peer-id":"<device-peer-id>",…,"log-total":1,…}
```

### 4. Delete

`deleted` counts what is gone, `retained` what stays. The log entries stay until the end of their period, because they serve security; `log-until` says when the last one goes (milliseconds since 1970). With the token, access is gone too, until the device presents it again. If it should no longer be able to, revoke the token.

Terminal 2:

```sh
alligator node privacy delete <device-peer-id>
```

Output:

```text
{"deleted":{"keys":1,"tokens":1,…},"retained":{"log":1,…,"log-until":1805937516287,…,"revocations":0}}
```

### 5. Write down accesses, only if you have to

By default the node does not write down who was connected and what was called. If you have to be able to prove that, with health data for example, switch it on with `log.access` and restart the node. `open` stands for a connection, `call` for a call with the name of the method, never its content. The two lines with `local` and `admin.log` are you yourself. This is much more data about others: tell people that you do it. These entries have the same periods, and they never push out refused calls. `log.access=false` switches it off again; in the app it is a switch below the two sliders.

Terminal 2:

```sh
alligator node config set log.access=true
```

Terminal 1:

```sh
alligator run node.json
```

Terminal 3:

```sh
alligator node status --peer <peer-id> --addr 127.0.0.1:4100 --token my-net.token --app-key-file ../first-node/app.key
```

Terminal 2:

```sh
alligator node log --since 1h
```

Output:

```text
…
…Z open peer=8756… ip=127.0.0.1 in
…Z call peer=8756… admin.status
…Z open peer=fe25… local
…Z call peer=fe25… admin.log
```

### 6. An overview for your records

Many companies have to write down which data they process and what for (Art. 30 GDPR, Art. 12 Swiss DSG). `alligator privacy report` gives you the basis: per node what it stores, where, for how long and who gets it. The command only reads node.json, the node need not run; in a project it takes all nodes. The purpose, the legal basis and who is responsible only you know, so there are gaps for them at the top. Keys, tokens and peer IDs are never in it. With `--json` programs can read it.

Terminal 2:

```sh
alligator privacy report
```

Output:

```text
Personal data on the nodes (1): basis for the records of processing activities
…
Only you know this, please fill in:
  …
  Purpose, what the nodes are for: …
  …

node.json
  closed: only peers with a valid token; profile pq

  Which data
    …
    accesses in the audit log: who connected when and who called which method when, …
      where: audit/access/
      how long: 90 days; whole IP addresses: 7 days, then truncated
    …

  To whom
    connected peers: see the peer ID and IP address of this node and what your methods answer
    …
```

## Test it

### It does not work over the network

Someone who takes over a node from afar could otherwise have their traces deleted with a short period. Try it: the node allows management from afar, the second device even has the right to it, and still the node refuses new periods. Restart it in terminal 1 in between.

<details>
<summary>Terms: Token, Error code</summary>

- **Token**: A permission signed by the root: which peer ID may call which methods, and for how long. Kept as a file by whoever calls, or as text `alt1…`.
- **Error code**: A number as in HTTP: 400 wrong arguments, 403 not allowed, 404 unknown method, 499 cancelled, 504 no answer in time. From 1000 on they are your own.

</details>

Terminal 2:

```sh
alligator node config set adminRemote=true
alligator token issue <device-peer-id> --right admin.config.set --expires 1h --file my-net.root --out ../device-b/admin.token
```

Terminal 1:

```sh
alligator run node.json
```

Terminal 3:

```sh
cd device-b
alligator node config set log.keepDays=1 --peer <peer-id> --addr 127.0.0.1:4100 --token admin.token --app-key-file ../first-node/app.key
```

Output:

```text
error: admin.config.set: 403 "log" can only be changed at the node itself: run this on the computer of the node, with --node <node.json>
```

### The attempt is in the log

Afterwards you switch management from afar off again.

Terminal 2:

```sh
alligator node log --since 1h
alligator node config set adminRemote=false
```

Output:

```text
…
…Z forbidden peer=8756… admin.config.set
… entries
saved; takes effect after the node restarts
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

- [SPEC 9.3 Requirements for implementations](../../spec/SPEC.en.md#93-requirements-for-implementations)
- [SPEC 13. Privacy](../../spec/SPEC.en.md#13-privacy)

Previous tutorial: [Several instances in Kubernetes](kubernetes.md) · Next tutorial: [Measurements: Alligator and HTTPS](performance.md)

[All guides](README.md)
