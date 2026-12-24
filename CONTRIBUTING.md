# Contributing to Alligator

For everyone who wants to fix or extend something, with or without an AI tool.

**You only run the tests of the part you change.** GitHub runs the others by itself for each pull
request ([ci.yml](.github/workflows/ci.yml)): Go, TypeScript, Rust and the app on Linux, Windows and
macOS, and on Linux also the three languages against each other.

## What you need

| For | Install |
|---|---|
| everything | Git and [Node.js](https://nodejs.org) 24.12 or newer |
| `go/` | [Go](https://go.dev/dl/) 1.27 or newer |
| `rust/`, `cli/`, `ui/src-tauri/` | [Rust](https://rustup.rs) stable with `clippy` and `rustfmt`, and a C compiler (on Windows the C++ build tools of Visual Studio) |
| the app on Linux | also the packages that [ci.yml](.github/workflows/ci.yml) installs for Tauri |

Only protocol changes and `cli/templates/` need Node.js, Go and Rust together.

## Set up a fresh checkout

```
cd js && npm ci && npm run build    # the tests of the command need js/dist/
cd ui && npm ci && npm run build    # only for the app; its Rust part needs ui/dist/
```

Each line here and in the table starts in the root folder. On Windows use Git Bash or PowerShell 7.
Go and Rust fetch their packages themselves.

## You change this → run these tests

| You change | Run | First time | Later |
|---|---|---|---|
| TypeScript (`js/`) | `cd js && npm run check && npm test` | 1 min | 1 min |
| Go (`go/`) | `cd go && gofmt -l . && go vet ./... && go test ./...` (`gofmt` must print nothing) | 5 min | 3 min |
| Rust library (`rust/`) | `cargo test -p alligator-is` | 13 min | 8 min |
| command (`cli/`) | `cargo test -p alligator-is-cli` | 3 min | 2 min |
| what `alligator new` writes (`cli/templates/`) | also `node interop/new.ts` | 9 min | 7 min |
| app, React (`ui/src/`) | `cd ui && npm run check && npm test` | 20 s | 20 s |
| app, Rust part (`ui/src-tauri/`) | `cargo test -p alligator-ui` | 7 min | 2 min |
| anything in Rust | also `cargo fmt --check` and `cargo clippy --workspace --all-targets -- -D warnings` | 7 min | 1 min |
| website (`website/`) | `cd website && npm ci && npm run build` | 2 min | 2 min |
| protocol | the tests of TypeScript, Go and the Rust library, then `node interop/run.ts` | 11 min for `run.ts` | 11 min |

Measured on a desktop PC with 16 GB of memory while other builds ran, Rust with two build jobs
(`CARGO_BUILD_JOBS=2`). The first times of the command and the app count from a built library;
without it add up to 8 minutes. "Later" means after a small change.

- While you work, run one file, which takes seconds: `node --test src/ticket.test.ts` in `js/`,
  `go test -run Ticket .` in `go/`, `cargo test -p alligator-is --test ticket` in the root folder.
- Some tests wait for real connections and fail when the computer is out of memory or very busy.
  Run them again alone before you look for a bug.
- Clippy with `--workspace` takes in the app and needs `ui/dist/`; without the app, leave out
  `--workspace`.
- GitHub does not build the website for a pull request, so build it yourself when you change it.
- The other checks in [CLAUDE.md](CLAUDE.md) (clicking through the app, Docker, Kubernetes) are not
  needed for a pull request.

## Protocol changes

Open an issue first: a protocol change is written three times.

- It goes into TypeScript, Go and Rust together, with the same names and with tests in all three.
- It is described in [spec/SPEC.md](spec/SPEC.md). That file is in German; if you do not write
  German, put the text in English into the pull request.
- New or changed bytes also go into the test vectors in `spec/vectors/`, which all three languages
  check.
- Say whether nodes with and without the change still understand each other.

## Style

- Functions, not classes: plain data, and the logic in free functions of small modules.
- The same names in the three languages: `heldFor` / `HeldFor` / `held_for`.
- Code, comments and commit messages in English.
- New texts of the app go into all five files in `ui/src/texts/`.
- Tests listen only on `127.0.0.1` and set `"mdns": false`.
- Ask before you add a new package.
- Never commit keys, tokens, seed files or paths of your own machine.

## With an AI tool

[CLAUDE.md](CLAUDE.md) holds the rules for AI tools, with the layout and all commands. Claude Code
reads it by itself; point other tools to it. Its lines about answers in German, about not pushing
and about the number of Rust builds are for the maintainer's own machine.

A person reads every change before it becomes a pull request and can explain it. This matters most
in cryptography (handshake, keys, seals) and in rights (tokens, groups, revocation): a mistake there
can pass every test.

## A vulnerability

Please do not open an issue or a pull request for it, see [SECURITY.md](SECURITY.md).

## Pull request

One topic per pull request, against `master`. Say what changes, why, and which tests you ran. For
your first one, a maintainer may have to start the run on GitHub.

## License

What you submit is under the licenses of the project, with no further conditions, unless you state
otherwise: code under `MIT OR Apache-2.0`, texts under CC BY 4.0. Details are in the
[README](README.md#license).
