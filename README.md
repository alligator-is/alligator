# Alligator v2

Deutsch: [README.de.md](README.de.md) · Français: [README.fr.md](README.fr.md) · Italiano: [README.it.md](README.it.md) · Español: [README.es.md](README.es.md)

Encrypted peer-to-peer RPC: nodes offer APIs, and rights (Biscuit tokens) decide who may
call them. The encryption is end to end and hybrid against quantum computers, with little
traffic. Implemented natively in TypeScript, Go and Rust, without FFI.

The protocol is a draft: [specification](spec/SPEC.en.md). This is a translation and can be older than the
German original [spec/SPEC.md](spec/SPEC.md), which applies.

**Alpha:** Alligator is still in development, so there may be bugs. The format on the wire and the
API may still change; use the same version for all your nodes.

| Part | Install |
|---|---|
| Desktop app (Windows, Linux) | [installers on GitHub](https://github.com/alligator-is/alligator/releases), the command is included and also there as a single file |
| Command `alligator` | `cargo install alligator-is-cli@2.0.0-alpha.5`, or ready-made: `cargo binstall alligator-is-cli@2.0.0-alpha.5` |
| TypeScript | `npm install alligator@latest` |
| Go | `go get alligator.is/go` |
| Rust | `cargo add alligator-is@2.0.0-alpha.5` |

**Start here:** [Get started](docs/en/start.md) creates your first service in a few minutes; the
[guides](docs/en/README.md) go on from there, step by step.

To fix or extend something, see [CONTRIBUTING.md](CONTRIBUTING.md).

## What it does

- **Connections:** Noise IK with a fixed-size HELLO. Two profiles:
  - `classic`: a handshake takes 222 bytes, and a warm `echo("hi")` 26/24 bytes;
  - `pq`: adds three ML-KEM-768 exchanges. The first contact takes 9632 bytes, later ones 4720.
- **Calls:** one primitive for call, notify, source, sink and duplex streams, with credits,
  cancel, timeouts and liveness checks. Schemas come from `$describe`, and arguments and
  results are checked against them. The descriptions of methods can come in several languages.
- **Rights:** Biscuit tokens with Datalog. Rights can be granted:
  - per method (`right`) or per prefix (`right_prefix`);
  - through groups in `access.datalog`, with an optional scope per root;
  - for a limited time, and revoked again.
  - to a partner, who then issues tokens for its own people within that scope (`alligator partner`).

  In profile `pq`, tokens and revocations also carry an ML-DSA-65 seal.
- **Management:** `admin.*` methods over the network or a local pipe/socket. Through them you
  manage roots, groups, tokens, revocations, configuration, logs, and privacy export and deletion.
  `alligator privacy report` lists the personal data your nodes keep, from their `node.json`.
- **Finding each other:**
  - addresses and identities: multiaddrs, signed address records, tickets `alg1…`, `$lookup`;
  - in the LAN: mDNS with a daily changing hidden ID (off by default);
  - over the internet: the network's own DHT with encrypted entries under daily changing keys, or
    pkarr with your own relays (both off by default);
  - through NAT and firewalls: relays, hole punching, UPnP port mapping, IPv6, QUIC in Rust and Go, and WebSocket
    (`/ws`, `/tls/ws` behind a reverse proxy, also from browsers).
- **Invitations:** `ali1…` (also as a QR code or `alligator://invite/…` link). Each holds a
  one-time code and can be:
  - confirmed by the inviting side before it counts;
  - mutual;
  - redeemed over a relay without a right there, if that relay allows guests;
  - renewed automatically;
  - changed later: a single device gets other groups without a new invitation.

  Your own devices are linked: a revocation on one applies on all, and a lost device can be
  removed everywhere.
- **Load balancing:** spreads calls across the providers of a method. It uses their reported
  load (CPU, GPU, memory, bandwidth) and what a call needs (`must`, `should`, `important`),
  and can be limited to groups and zones such as `zone:ch`.
- **Port forwarding:** a node leads peers with the right to it to programs that do not know
  Alligator, such as SSH or a database. It names these targets in its `node.json`.
- **Renewing the network key:** all nodes of a network share one key, and whoever knows it finds
  them. When a person or a device leaves, the network gets a new one, which goes from node to
  node to everybody with a valid token (`alligator network renew`, `alligator node key`).
- **Privacy:** a pseudonymous audit log with short retention, plus export and deletion per peer
  (GDPR, Swiss DSG).
- **Command and app:**
  - the command `alligator` creates projects, services and apps in Rust, TypeScript or Go
    (`alligator new`), builds and runs services while you work (`alligator dev`) and for use
    (`alligator run`), lets them call each other (`alligator allow`, `alligator deny`), writes types
    and typed calls for the methods of a running node (`alligator types`), starts nodes without
    own methods, manages nodes, and issues roots, tokens and tickets;
  - the desktop app (Tauri + React, in German, English, French, Italian and Spanish) does the same
    with a UI. Keys stay in its Rust part.

## Layout

| Folder | Content |
|---|---|
| `spec/` | `SPEC.md` (specification), `PLANUNG.md` (plan, open points) with `PLANUNG-ARCHIV.md` (finished steps, decisions, findings), `uebersicht.html` (summary) – all in German; [`REVIEW.md`](spec/REVIEW.md) is for people who want to look for mistakes; `SPEC.en.md`, `SPEC.fr.md`, `SPEC.it.md` and `SPEC.es.md` are translations of the specification |
| `docs/` | the guides as text pages, in [English](docs/en/README.md) and [German](docs/de/README.md) (made by `website/scripts/docs.ts`) |
| `spec/vectors/` | test vectors, checked by all three languages (generated by `go/cmd/vectors`) |
| `js/` | npm package `alligator`, TypeScript (Node ≥ 26 runs it directly; the package ships JavaScript built by `npm run build`) |
| `go/` | Go module `alligator.is/go` (reference for the test vectors), program `alligator-node` |
| `rust/` | library, crate `alligator-is` (in code `alligator`) |
| `cli/` | the command `alligator` (Rust, uses `rust/`) |
| `ui/` | desktop app with Tauri and React (command `alligator ui`) |
| `interop/` | tests across the languages |
| `examples/` | examples |
| `website/` | the website alligator.is (Next.js, static export for GitHub Pages) |

Rust is a workspace in the root folder (`Cargo.toml`, `Cargo.lock`, `target/`).

Style: plain data and all logic in functions, no classes. The names are the same in the three
languages (`heldFor` / `HeldFor` / `held_for`).

## Tests

```
cd go   && go test ./...
cd js   && npm install && npm run build && npm test && npm run check
cd js   && npm run check:pack    # the npm package packed, installed as a copy and called
cargo test                       # in the root folder: library and command (app: -p alligator-ui; needs js/dist/)
cd ui   && npm install && npm test && npm run check
```

To regenerate the test vectors, run `cd go && go run ./cmd/vectors ../spec/vectors`.
The state machine of a call has its own model outside the three implementations:
`python spec/vectors/call-states.py spec/vectors/call-states.json`.

Interop runs each language as client against each as server, in both profiles:
`node interop/run.ts`. Add `--classic` or `--pq` for only one profile. `node interop/new.ts` creates,
builds and calls a service per language with `alligator new`, `node interop/new-app.ts` does the
same with an app that joins with an invitation.

Acceptance of the app (it clicks through the real app): `cd ui && npm run acceptance`.

## License

- **Code** (`js/`, `go/`, `rust/`, `cli/`, `ui/` with `ui/src-tauri/`, `interop/`, `examples/`,
  `website/`): at your option [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), short
  `MIT OR Apache-2.0`. Commercial use is allowed. Apache-2.0 also includes a patent license.
- **Specification and documentation** (`spec/`, `docs/`, the README files, the texts of the website):
  [CC BY 4.0](spec/LICENSE). You may share and adapt them with attribution. Code examples in them
  may also be used under `MIT OR Apache-2.0`.
- **Test vectors** (`spec/vectors/*.json`): [CC0 1.0](spec/vectors/LICENSE), without
  conditions, so other implementations can take them into their tests.
- **Contributions:** anything submitted for inclusion is under the same licenses (code under
  `MIT OR Apache-2.0`, texts under CC BY 4.0), with no further conditions, unless stated
  otherwise.
- **The name "Alligator"** is not covered by these licenses. They allow using the code and
  texts, not the name; saying where something comes from stays allowed.

## Status

| Phase | Content | State |
|---|---|---|
| 1, 1b | identity, Noise IK, framing, CBOR, HELLO, manifest, calls; profile `pq` | done |
| 2 | streams, credits, notify, APIs in TS/Go/Rust, connection pool, fuzzing | done |
| 3, 3b | Biscuit rights, revocation, audit log; admin API, local transport, schemas, privacy | done |
| 4 | multiaddrs, address records, tickets, `$lookup`, mDNS, pkarr | done |
| 4b | NAT: observed address, reachability, relays, hole punching, port mapping, IPv6, WebSocket | done |
| 4c | invitations: format, create, redeem, confirm, mutual, renew, own devices | done |
| 4d | own DHT | done: with `"dht": true` nodes publish their addresses and find each other by peer ID alone, off by default; optionally only contacts with a token and separate search paths; accepted in a Docker network with routers and NATs and in Kubernetes; the public Mainline DHT as a separate opt-in (`"mainline"`, client only, tested only in a closed network) |
| 4e | load balancing, load reports, groups and zones | done |
| 4f | connection manager: `$goaway`, node pool, finding addresses, lasting peers | done: also waiting time and limits, direct instead of relay, network change |
| 5 | desktop app, installer, signed updates, acceptance in the real app | done |
| 7 | QUIC next to TCP in Rust and Go: nodes, a stream for each call, hole punching, network change, datagrams for data of which only the newest value counts; command and app | done, on once `listen` has an address for it; WebTransport for browsers later |

The detailed progress log is in German, in [README.de.md](README.de.md#stand).
