<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/performance.md)

# Measurements: Alligator and HTTPS

How many calls does a node manage? A program in the repository measures it and makes the same calls over HTTPS too, so that you can place the numbers. Only the call itself is compared, over a direct, encrypted connection. Finding other nodes and the way through routers or over a relay are not part of it.

<details>
<summary>Terms: Node, Stream</summary>

- **Node**: A program that offers methods and takes calls: on your computer, a server or another device. Every node has its own secret key (`node.seed`).
- **Stream**: A call in which items flow between request and result: from the node to you (source), from you to the node (sink) or both ways (duplex).

</details>

**At the end you have:** The measurements of Alligator and HTTPS side by side, and the program that takes them on your computer.

## Measurements

### One call after the other

Calls per second. Each starts after the answer to the one before.

| | Alligator | HTTP/1.1 | HTTP/2 |
|---|---:|---:|---:|
| Windows 11, TypeScript | 7,670/s | 7,440/s | 6,040/s |
| Windows 11, Go | 15,600/s | 13,000/s | 9,350/s |
| Windows 11, Rust | 12,500/s | – | – |
| Linux, TypeScript | 8,000/s | 6,800/s | 5,520/s |
| Linux, Go | 9,130/s | 7,860/s | 6,190/s |
| Linux, Rust | 9,810/s | – | – |

### 64 calls at once

Calls per second. Alligator and HTTP/2 use one connection for this, HTTP/1.1 opens 64.

| | Alligator | HTTP/1.1 | HTTP/2 |
|---|---:|---:|---:|
| Windows 11, TypeScript | 43,400/s | 14,500/s | 31,500/s |
| Windows 11, Go | 143,000/s | 92,500/s | 16,900/s |
| Windows 11, Rust | 126,000/s | – | – |
| Linux, TypeScript | 42,100/s | 14,100/s | 28,800/s |
| Linux, Go | 93,200/s | 113,000/s | 30,800/s |
| Linux, Rust | 132,000/s | – | – |

### Answer time with 64 calls at once

Milliseconds, less is faster. First value: half of the answers came this fast. Second: 99 of 100 came this fast.

| | Alligator | HTTP/1.1 | HTTP/2 |
|---|---:|---:|---:|
| Windows 11, TypeScript | 1.39 / 2.99 ms | 4.06 / 9.77 ms | 1.80 / 5.13 ms |
| Windows 11, Go | 0.38 / 1.21 ms | 0.53 / 3.34 ms | 3.61 / 6.01 ms |
| Windows 11, Rust | 0.49 / 0.92 ms | – | – |
| Linux, TypeScript | 1.48 / 2.25 ms | 4.10 / 11.54 ms | 1.96 / 6.40 ms |
| Linux, Go | 0.64 / 1.46 ms | 0.34 / 2.66 ms | 2.07 / 3.48 ms |
| Linux, Rust | 0.48 / 0.86 ms | – | – |

### Throughput

This much data goes over one connection per second, in items of 60 KiB. With Alligator this is a stream.

| | Alligator | HTTP/1.1 | HTTP/2 |
|---|---:|---:|---:|
| Windows 11, TypeScript | 110 MB/s | 479 MB/s | 392 MB/s |
| Windows 11, Go | 362 MB/s | 671 MB/s | 630 MB/s |
| Windows 11, Rust | 576 MB/s | – | – |
| Linux, TypeScript | 64 MB/s | 758 MB/s | 422 MB/s |
| Linux, Go | 564 MB/s | 2,380 MB/s | 1,050 MB/s |
| Linux, Rust | 676 MB/s | – | – |

### New connection with one call

Milliseconds, less is faster. With Alligator (profile `pq`) both sides check each other, with HTTPS only the caller checks the server.

| | Alligator | HTTP/1.1 | HTTP/2 |
|---|---:|---:|---:|
| Windows 11, TypeScript | 14.17 ms | 2.23 ms | 2.23 ms |
| Windows 11, Go | 2.99 ms | 1.31 ms | 1.40 ms |
| Windows 11, Rust | 3.09 ms | – | – |
| Linux, TypeScript | 18.81 ms | 1.93 ms | 1.92 ms |
| Linux, Go | 2.54 ms | 1.02 ms | 1.11 ms |
| Linux, Rust | 1.75 ms | – | – |

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
Caller            Node  HTTPS server
│── CALL echo ───▶│     │  (a short text there)
│◀── DONE … ──────│     │  (… and back)
┄┄┄  ┄┄┄
│── POST /echo ────────▶│  (the same over HTTPS)
│◀── 200 … ─────────────│
```

## What you need

- To measure yourself: Go 1.27 and Rust 1.89 or newer.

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

### 1. Measure everything

In the folder of the clone. The program first builds what it needs and then measures for about 12 minutes. Every measurement runs three times, the median counts. Let nothing heavy run beside it. Your values are different: they depend on the computer.

Terminal 1:

```sh
cd /path/to/alligator
node interop/load.ts --only ts,go,rust,https
```

### 2. Measure only a part

`--only` picks the languages, `https` in it adds HTTPS. `--what` picks the measurement: `one`, `many`, `data` or `dial`.

Terminal 1:

```sh
node interop/load.ts --only go,https --what many
```

## Test it

### Try it briefly

With `--quick` every measurement runs only once and short. This shows that everything works; the values do not count.

Terminal 1:

```sh
node interop/load.ts --only ts,go,rust,https --quick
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

- [SPEC 5. Data phase](../../spec/SPEC.en.md#5-data-phase)
- In the repository: [`interop/load.ts`](../../interop/load.ts)

Previous tutorial: [Privacy: periods, access requests, deletion](privacy.md)

[All guides](README.md)
