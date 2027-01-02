<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/quic.md)

# QUIC next to TCP

QUIC delivers data reliably like TCP, but runs over UDP. Every call has a stream of its own in it: when a packet is lost, only the call it belongs to waits. Over TCP all of them wait. You turn QUIC on with a second address in node.json; methods, tokens and encryption stay the same. Nodes in Rust and Go, the command `alligator` and the app can do it. Node.js and browsers skip the address and take TCP or WebSocket.

<details>
<summary>Terms: Node</summary>

- **Node**: A program that offers methods and takes calls: on your computer, a server or another device. Every node has its own secret key (`node.seed`).

</details>

**At the end you have:** A node you reach on the same port over TCP and over QUIC, and a call that takes QUIC and falls back to TCP where UDP does not get through.

## Measurements

### One call after the other

Milliseconds, less is faster. First value: half of the answers came this fast. Second: 99 of 100 did. For all measurements here two nodes run under Linux on one computer; a packet takes 20 ms there and back, and as many as chosen above are lost each way.

| | TCP | QUIC |
|---|---:|---:|
| Packets lost: 0 %, Rust | 21 / 22 ms | 21 / 22 ms |
| Packets lost: 0 %, Go | 21 / 22 ms | 21 / 23 ms |
| Packets lost: 1 %, Rust | 21 / 248 ms | 21 / 90 ms |
| Packets lost: 1 %, Go | 21 / 246 ms | 21 / 69 ms |
| Packets lost: 5 %, Rust | 21 / 293 ms | 21 / 184 ms |
| Packets lost: 5 %, Go | 21 / 352 ms | 21 / 70 ms |

### Time to answer at 200 calls per second

Milliseconds as above. Every call starts at its time, even while earlier ones wait for their answer.

| | TCP | QUIC |
|---|---:|---:|
| Packets lost: 0 %, Rust | 21 / 21 ms | 21 / 22 ms |
| Packets lost: 0 %, Go | 21 / 21 ms | 21 / 22 ms |
| Packets lost: 1 %, Rust | 21 / 50 ms | 21 / 46 ms |
| Packets lost: 1 %, Go | 21 / 52 ms | 21 / 45 ms |
| Packets lost: 5 %, Rust | 31 / 277 ms | 21 / 49 ms |
| Packets lost: 5 %, Go | 31 / 96 ms | 21 / 50 ms |

### 64 calls at once

Milliseconds as above, over one connection. Without a delay, on one computer, the work of the node is what counts: there Rust manages 129,000 calls per second over TCP and 30,000 over QUIC, Go 96,000 and 31,000.

| | TCP | QUIC |
|---|---:|---:|
| Packets lost: 0 %, Rust | 21 / 23 ms | 20 / 23 ms |
| Packets lost: 0 %, Go | 21 / 23 ms | 20 / 22 ms |
| Packets lost: 1 %, Rust | 21 / 62 ms | 20 / 41 ms |
| Packets lost: 1 %, Go | 22 / 61 ms | 22 / 45 ms |
| Packets lost: 5 %, Rust | 22 / 82 ms | 21 / 46 ms |
| Packets lost: 5 %, Go | 41 / 280 ms | 41 / 96 ms |

### Throughput

This much data goes through a stream per second, in pieces of 60 KiB.

| | TCP | QUIC |
|---|---:|---:|
| Packets lost: 0 %, Rust | 42.98 MB/s | 35.85 MB/s |
| Packets lost: 0 %, Go | 42.64 MB/s | 38.16 MB/s |
| Packets lost: 1 %, Rust | 0.90 MB/s | 14.65 MB/s |
| Packets lost: 1 %, Go | 0.75 MB/s | 1.09 MB/s |
| Packets lost: 5 %, Rust | 0.26 MB/s | 4.66 MB/s |
| Packets lost: 5 %, Go | 0.28 MB/s | 0.46 MB/s |

### New connection until the first answer

Milliseconds; half of them were this fast. The two nodes know each other already. Without loss that is three times there and back: for the connection, for the handshake (profile `pq`) and for the call.

| | TCP | QUIC |
|---|---:|---:|
| Packets lost: 0 %, Rust | 64 ms | 65 ms |
| Packets lost: 0 %, Go | 65 ms | 66 ms |
| Packets lost: 1 %, Rust | 63 ms | 65 ms |
| Packets lost: 1 %, Go | 66 ms | 68 ms |
| Packets lost: 5 %, Rust | 66 ms | 91 ms |
| Packets lost: 5 %, Go | 78 ms | 73 ms |

### The very first contact

Milliseconds as above, but between nodes that have never met. They fetch the key, the token and the list of methods once; without loss that is seven times there and back.

| | TCP | QUIC |
|---|---:|---:|
| Packets lost: 0 %, Rust | 148 ms | 154 ms |
| Packets lost: 0 %, Go | 150 ms | 155 ms |
| Packets lost: 1 %, Rust | 150 ms | 156 ms |
| Packets lost: 1 %, Go | 153 ms | 159 ms |
| Packets lost: 5 %, Rust | 203 ms | 196 ms |
| Packets lost: 5 %, Go | 202 ms | 202 ms |

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
Second device             Node
│◀═ UDP 4100, QUIC ══════▶│  (QUIC first)
│── CALL admin.status ───▶│
│◀── DONE … ──────────────│
┄┄┄  ┄┄┄
│── UDP 4199 ────────────▶│  (nobody answers here)
│◀═ TCP 4100 ════════════▶│  (TCP too after 250 ms)
│── CALL admin.status ───▶│
│◀── DONE … ──────────────│
```

## What you need

- The tutorial “Your first node”: the folder `first-node` with the node, and the second device in `device-b`.
- The command `alligator` from version `2.0.0-alpha.3` on. Rust needs a C compiler to build it.

The command `alligator`. You install it with Rust, which takes a few minutes:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.6
```

**Good to know:**

- Each block says which terminal it runs in: Terminal 1 usually runs the node, Terminal 2 talks to it. Blocks labelled “Output” show what should appear; you don't type them.
- Where it says `<peer-id>` or `…`, use your own values: peer IDs, tickets and tokens differ on your computer.
- On Windows use PowerShell. In Git Bash run `export MSYS_NO_PATHCONV=1` first, otherwise it turns addresses like `/ip4/…` into file paths.
- `root init` asks for a passphrase that encrypts the root key; scripts can set it in `ALLIGATOR_PASSPHRASE`.
- The command speaks German on German systems and English everywhere else; the outputs here are English, `--lang en` or `ALLIGATOR_LANG=en` gives the same.

## Step by step

### 1. Add the second address

Stop the node, extend `listen` in `node.json` and start it again. `/udp/4100/quic-v1` means QUIC on UDP port 4100. The number may be the same as for TCP. Leave the TCP address in place, for those who cannot do QUIC or are in a network that blocks UDP. A service in Rust or Go that you create with `alligator new service` has both addresses from the start.

<details>
<summary>Terms: Multiaddr</summary>

- **Multiaddr**: An address written as a path: `/ip4/127.0.0.1/tcp/4100` is the IP address 127.0.0.1 with TCP port 4100. A `/ws` at the end means WebSocket, and `/udp/4100/quic-v1` means QUIC on UDP port 4100.

</details>

`first-node/node.json`:

```json
{
  …
  "listen": ["/ip4/127.0.0.1/tcp/4100", "/ip4/127.0.0.1/udp/4100/quic-v1"],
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
config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100,/ip4/127.0.0.1/udp/4100/quic-v1
node running: <peer-id>
  listening    127.0.0.1:4100
  listening    127.0.0.1:4100 (QUIC)
…
```

### 2. Create the ticket again

A ticket names the addresses the node had when it was made. The new one names both. Whoever looks for the node by its peer ID alone finds both addresses in the DHT; the search in the LAN (mDNS) names only the one for TCP.

<details>
<summary>Terms: Ticket</summary>

- **Ticket**: A text `alg1…` or QR code with the peer ID and addresses of a node: who it is and where to reach it. It holds no rights.

</details>

Terminal 2:

```sh
cd first-node
alligator ticket create node.json
```

Terminal 3:

```sh
cd device-b
alligator ticket show alg1…
```

Output:

```text
ticket ok: profile=pq addresses=2 static-ek=no chars=153
peer-id  <peer-id>
address  /ip4/127.0.0.1/tcp/4100
address  /ip4/127.0.0.1/udp/4100/quic-v1
```

### 3. Watch who connects

`node peers --live` shows every connection as it opens or closes. The end of the line says what it runs over: `over=quic`, `over=tcp` or `over=ws`. Your own command talks to the node on the same computer and is listed as `local`. Leave it running.

Terminal 2:

```sh
alligator node peers --live
```

Output:

```text
<peer-id> in local since=…Z open=1 over=local
```

### 4. Call the node

The second device now has two addresses and starts with QUIC. If nobody answers there for 250 ms, it tries TCP as well; the connection that is ready first stays. The last two lines appear in terminal 2.

Terminal 3:

```sh
alligator node status --peer alg1… --token my-net.token --app-key-file ../first-node/app.key
```

Output:

```text
connections     2
peer-id         <peer-id>
…

<device-peer-id> in 127.0.0.1:60399 since=…Z open=0 over=quic
<device-peer-id> in 127.0.0.1:60399 since=…Z open=0 over=quic end=…Z
```

### 5. On a server

With `0.0.0.0` the node accepts connections from the network. The firewall then has to let port 4100 through for TCP and for UDP; with Docker you publish both: `-p 4100:4100 -p 4100:4100/udp`. If `alligator run` says that Linux gives the QUIC port little room, the node runs all the same; the message names the setting that gives it more. If a node should never connect to others over QUIC, its node.json says `"connect": { "quic": false }`.

`first-node/node.json`:

```json
{
  …
  "listen": ["/ip4/0.0.0.0/tcp/4100", "/ip4/0.0.0.0/udp/4100/quic-v1"],
  …
}
```

Terminal 1:

```sh
alligator node check
```

Output:

```text
config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/0.0.0.0/tcp/4100,/ip4/0.0.0.0/udp/4100/quic-v1
```

### 6. When only the newest value counts

With movements in a game or with readings nobody should wait for a lost value once there is a newer one. A new service has the example `play` for this. One entry in the description of the method is enough: `delivery` with the value `fast`, for streams and notify. Over QUIC every item then goes on its own and is not sent again. It can be missing, even the last one, but never comes twice and never in the wrong order; with its frame it has at most 1024 bytes. What has to arrive belongs in the result or in another method. In a measurement with Go 5 of 100 packets were lost, and there and back they took 40 ms: 99 of 100 ordinary items were at most 119 ms old when they arrived, fast ones 21 ms. Over TCP, WebSocket and with Node.js everything still goes through the connection in order, only the sender does not wait: a new item takes the place of one that has not gone out yet.

`main.rs`:

```rust
describe: Some(json_to_value(&json!({ "desc": "where the players are", "delivery": "fast" }))),
```

`main.go`:

```go
Describe: map[string]any{"desc": "where the players are", "delivery": "fast"},
```

`methods.ts`:

```ts
describe: { desc: "where the players are", delivery: "fast" },
```

Terminal 2:

```sh
alligator node methods --own
```

Output:

```text
positions  source fast  where the players are
```

### 7. Several items that belong together

Sometimes several items belong together, for example the pieces of a picture. Then the newest one is not enough. `queue` says how many items of a call may wait in each direction at most, from 1 to 256; without it, it is one. If more come, the oldest is dropped. Over QUIC items can overtake each other on the way. One that was overtaken is normally dropped; with `ordered: false` it still arrives, but after the later ones. So number the pieces, because Alligator does not supply a number: then you can sort them and tell whether all are there. Items can still be missing, and if memory gets short, fewer than `queue` wait. When the stream ends, whatever still waits is dropped; leave it open until everything has arrived. Over TCP, WebSocket and a relay, as many items as `queue` may also be on the way at the same time. There it should be at least as large as what you send during one trip there and back: at 600 items a second and 100 ms that is 60. Do not make it larger than needed, because the more items wait, the older they are when they arrive. Both exist from `2.0.0-alpha.4` on; older nodes ignore them. If the receiver has `2.0.0-alpha.4`, at most 16 items are on the way.

`main.rs`:

```rust
describe: Some(json_to_value(&json!({ "desc": "a picture in pieces", "delivery": "fast", "queue": 32, "ordered": false }))),
```

`main.go`:

```go
Describe: map[string]any{"desc": "a picture in pieces", "delivery": "fast", "queue": 32, "ordered": false},
```

`methods.ts`:

```ts
describe: { desc: "a picture in pieces", delivery: "fast", queue: 32, ordered: false },
```

Terminal 2:

```sh
alligator node methods --own
```

Output:

```text
picture  source fast queue 32 unordered  a picture in pieces
```

### 8. Noticing a slow line

If the line is slower than what you send, everything piles up on the way, and each item arrives later than the one before. With `streamPace` at most as much piles up there as gets through in the given time, here 50 ms. The rest waits on your side, and beyond `queue` the oldest is dropped. `streamLine` says whether the line is too slow right now and how many bytes per second it takes: then send less, for example a smaller picture, before something is missing. Too slow means: items take longer than at best, and on your side one has already waited for at least half of the given time, here 25 ms, or one has just been dropped. That the trip varies over Wi-Fi is not enough for that. If you send the same to several, decide for each receiver on its own: what `streamLine` says depends on how fast that one confirms, and otherwise one of them makes the picture smaller for all. Call `streamPace` before the first item. Over QUIC the items then go over the stream if `queue` is above 16, and what is lost on the way is sent again.

`main.rs`:

```rust
output_pace(&output, Duration::from_millis(50)); // stream_pace for a caller
…
if output_line(&output).slow { /* send less */ }
```

`main.go`:

```go
alligator.StreamPace(call.Stream, 50*time.Millisecond)
…
if alligator.StreamLine(call.Stream).Slow { /* send less */ }
```

`methods.ts`:

```ts
streamPace(call.stream!, 50);
…
if (streamLine(call.stream!).slow) { /* send less */ }
```

## Test it

### Without UDP it takes TCP

For QUIC the call gets a port nobody listens on, as behind a firewall that blocks UDP. It takes a quarter of a second longer, and terminal 2 shows `over=tcp`.

Terminal 3:

```sh
alligator node status --peer <peer-id> --addr /ip4/127.0.0.1/tcp/4100,/ip4/127.0.0.1/udp/4199/quic-v1 --token my-net.token --app-key-file ../first-node/app.key
```

Output:

```text
connections     2
peer-id         <peer-id>
…

<device-peer-id> in 127.0.0.1:54810 since=…Z open=0 over=tcp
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

- [SPEC 3.2 QUIC](../../spec/SPEC.en.md#32-quic)
- [SPEC 5.6 Calls over several streams (since 0.160)](../../spec/SPEC.en.md#56-calls-over-several-streams-since-0160)
- [SPEC 5.7 Schnelle Daten (seit 0.187)](../../spec/SPEC.md#57-schnelle-daten-seit-0187)
- [SPEC 12.1 Connection manager](../../spec/SPEC.en.md#121-connection-manager)
- In the repository: [`interop/load-net.ts`](../../interop/load-net.ts)

Previous tutorial: [Forwarding ports: SSH and other programs](port-forwarding.md) · Next tutorial: [Renewing the network key](network-key.md)

[All guides](README.md)
