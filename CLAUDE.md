# Alligator – notes for Claude

A German version for reading is `CLAUDE.de.md`. When you change one, change the other the same way.

Alligator v2 is an encrypted peer-to-peer RPC protocol. Nodes offer methods; Biscuit tokens decide
who may call what. There are three native implementations (TypeScript, Go, Rust), the command
`alligator` (Rust) and a desktop app (Tauri + React).

## Layout

| Folder | Content |
|---|---|
| `spec/` | `SPEC.md` (specification), `SPEC.en.md`, `SPEC.fr.md`, `SPEC.it.md`, `SPEC.es.md` (translations), `PLANUNG.md` (what is being worked on and what is open), `PLANUNG-ARCHIV.md` (finished chapters: findings, decisions), `REVIEW.md` (page for reviewers, English), `uebersicht.html`, `vectors/` (test vectors) |
| `js/` | TypeScript library, npm package `alligator`, tests as `*.test.ts` next to the code |
| `go/` | Go module `alligator.is/go` (package `alligator`), programs in `go/cmd/` (e.g. `alligator-node`) |
| `rust/` | Rust library, crate `alligator-is` (in code `alligator`), tests in `rust/tests/` |
| `cli/` | command `alligator`, crate `alligator-is-cli`, de/en texts in `cli/src/messages.rs` (of `privacy report`: `privacy_texts.rs`); `cli/templates/`: what `alligator new` writes (real code with the name `my-service`), `types/` in it: helper code of `alligator types` |
| `ui/` | desktop app: React in `ui/src/`, Rust part in `ui/src-tauri/` (crate `alligator-ui`) |
| `interop/` | checks across all three languages |
| `examples/` | examples (node, browser, invite-chat) |
| `docs/` | the guides as text pages in English and German, made from the sources of the website by `node website/scripts/docs.ts`; never edit them by hand |
| `website/` | website alligator.is: Next.js static export, reads `spec/SPEC.md`, the app's help texts and its icon, and the API reference from the comments in `js/src`, `go`, `rust/src` when built |

The Cargo workspace and `target/` are in the root folder.

## Commands

| Purpose | Command |
|---|---|
| Go | `cd go && go test ./...`, formatting `gofmt -l .` (must be empty) |
| TypeScript | `cd js && npm run check && npm test`; the npm package as a user gets it: `npm run check:pack` |
| Rust | `CARGO_BUILD_JOBS=2 cargo test -p alligator-is` (or `-p alligator-is-cli`, `-p alligator-ui`), plus `cargo clippy` and `cargo fmt --check` |
| Check the app | `cd ui && npm run check && npm test` |
| Build the app | `cd ui && node node_modules/@tauri-apps/cli/tauri.js build --debug --no-bundle` → `target/debug/alligator-ui.exe` |
| App acceptance | `cd ui && npm run acceptance` (`-- --no-build --profile pq`); the app must not be running, except with `ACCEPTANCE_BESIDE=1` (also in the build): then it gets folders of its own. Invitations `ali1…` have their own script: `node scripts/invite-check.ts` (`--no-build`) |
| Licenses of the dependencies | `node ui/scripts/licenses.ts --check` (as in CI) after a new or updated package; a license that is not in `ui/scripts/licenses/spdx.ts` stops it: read it first |
| Website | `cd website && npm ci && npm run build` → `website/out/`; preview `npm run serve` |
| Text pages of the guides | `node website/scripts/docs.ts` after each change to `website/lib/start.ts`, `lib/examples.ts`, `lib/measurements.ts`, `lib/i18n/{en,de}.ts`, `website/content/` or `cli/templates/`; `--check` as in CI |
| Interop | `node interop/run.ts` (builds the drivers itself); single parts, e.g. `node interop/websocket.ts`; `node interop/new.ts [--only rust,ts,go] [--packed]`: services from `alligator new`, with `--packed` against the packed libraries as after a release; `node interop/new-app.ts [--only rust,ts,go]`: apps from `alligator new app`; `node interop/types.ts [--only …]`: files of `alligator types`; `node interop/noise.ts [--cases 1000] [--seed <hex>]`: the own Noise code in TypeScript against `flynn/noise` and `snow` with random input |
| Docker networks | `node interop/docker-nat.ts` (real NATs), `… invite` (invitations), `… punch` (hole punching, TCP against QUIC for each kind of router, about 4 minutes), `… dht` (own DHT, about 6 minutes; `dht measure [<part>]`, `dht idle`), `… mainline` (Mainline DHT against an own test server and a library, never the real one; `mainline only <text>`): one container each, nothing leaves it |
| High load | `node interop/load.ts` (calls, answer times, data, new connections, memory, over TCP and QUIC; about 10 minutes), `node interop/load-nodes.ts` (overload, a hundred nodes); `--quick` as in CI. Both under Linux in a container: `node interop/load-docker.ts load\|nodes [--idle <minutes>]`, and `… net`: TCP and QUIC with delay and loss, about 25 minutes. Measure only when nothing else runs on the computer |
| Kubernetes | `node interop/k8s-dht.ts` (own DHT, 27 pods in the cluster of Docker Desktop, about 5 minutes and before that the build of the drivers; `only <text>`, `idle [<minutes>]`): everything in the namespace `alligator-dht`, which is removed again |

- A new worktree has no npm packages: run `npm ci` in `js/` and `ui/` first, then `npm run build`
  in `js/` (the package exports `js/dist/`; the CLI tests resolve `alligator/bin/node` there).
- At most three Rust builds at once on this machine, each with `CARGO_BUILD_JOBS=2`;
  more has frozen the machine before.
- The direct WebSocket part of interop sometimes fails under load. Rerun it alone
  before looking for a bug.

## Code style

- Functions, not classes: plain data types (TS `type`, structs with public fields), logic in
  free functions of small topic modules, factory functions return plain objects.
  Methods only where an interface or trait requires them (`net.Conn`, `error`, `Drop`, `Display` …).
- Same names in all three languages: `heldFor` / `HeldFor` / `held_for`. A protocol change goes
  into TS, Go and Rust together, with tests in all three.
- Small files; new files preferably under 800 lines.
- Code, identifiers, comments and commit messages in English. `SPEC.md`, `PLANUNG.md`, `PLANUNG-ARCHIV.md`,
  `README.de.md` and `uebersicht.html` stay German; `README.md` is English. `README.fr.md`,
  `README.it.md`, `README.es.md` are short summaries (no links to pages of the website while it is a preview); they change only
  when the links, folders, install commands or license change. Each README links to the specification in its
  own language and says that the German original applies.
  `SPEC.<lang>.md` (en, fr, it, es) are translations of `SPEC.md`, which applies: they are not
  updated with every step. The first line of each names the version of `SPEC.md` it was made from; once `SPEC.md` has changed
  the website says so above the translation. To update one, carry over
  `git diff <blob from its first line> HEAD:spec/SPEC.md` and put the new blob in that line
  (`git rev-parse HEAD:spec/SPEC.md`). Messages to the
  user in German.
- Protocol keys always English. The prefixes `admin.` and `node.` stay, also in what is shown.
- The app has six languages (`ui/src/texts/de.ts`, `en.ts`, `fr.ts`, `it.ts`, `es.ts`; `de-CH` is derived from German). New texts always go into all five files, same key order as `en.ts`.
  The app follows the pattern services (`defineService`) + shell with workspaces + extensions.

## Way of working

- "PLANUNG 67" or "PLANUNG EL26" in code and texts may be in either file: `git grep -n EL26 spec/PLANUNG*.md`. When a step is
  finished and in the SPEC, move its chapter to `PLANUNG-ARCHIV.md`; what stays open goes into the list "Offene Punkte" in `PLANUNG.md`.
- Adopt findings right away: after each step bump the SPEC version, update PLANUNG
  ("Erledigt …", findings with ids like `EL26`, `OF1`), the progress log in `README.de.md`
  ("Stand") and `uebersicht.html`. The commit message names the new draft and says whether
  nodes of the old and the new draft still understand each other; `SPEC.md` keeps no list of
  the drafts (appendix D only says so; a short list per version starts with 2.0.0). `README.md` (English)
  only gets a change when a feature or a phase's state in its lists changes.
- One local commit after each finished step. No remote, no push, nothing on GitHub.
- Line endings: `.gitattributes` keeps everything LF, also with `core.autocrlf=true`. A worktree
  created before that file may still have CRLF code files (`git status` stays clean, but
  `gofmt -l` lists them); convert them to LF, this changes nothing in Git.
  `interop/run.ts` counts as binary for Git (it contains a lone CR) and keeps CRLF.
- Tests and checks listen only on `127.0.0.1` and set `"mdns": false`.
- New packages only if SPEC A.3 names them; otherwise ask first.
- Rust, Go and Node.js (LTS) stay at the current stable version: `rust-version`, `go.mod`, `engines`, `tool` in
  `cli/src/new.rs`, `cli/templates/`, the guides, `.github/workflows/`. Look before each release, also
  whether the image `rust:1-alpine` already has that Rust: the template for Docker builds with it.
- Guides and website name the languages in the order Rust, Go, Node.js (TypeScript).

## Never in the repository or its history

- Names of private projects, local paths, passwords, seeds, tokens. Before each commit,
  search the added lines of the diff for them.
- No `*.seed`, `*.root`, revocation or token files, no generated pictures
  (`ui/public/help/`), no binaries. One exception, decided by the user: the pictures of the
  app for the guides of the website (`website/public/shots/`, WebP, taken by
  `ui/scripts/help-shots.ts`); take them again only when the app changes visibly.
- No comments like "taken from …".

## Security in the app

- The UI never holds keys. Signing happens only in the app's Rust part
  (`ui/src-tauri/src/signing.rs`); the passphrase is only passed through, never stored.
- Never show tokens, invitations or rights in full in messages, toasts, logs or commits.
