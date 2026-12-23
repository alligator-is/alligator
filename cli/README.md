# alligator-is-cli

The command `alligator` for [Alligator v2](https://alligator.is), a secure peer-to-peer RPC
protocol. It creates projects and services in Rust, TypeScript or Go, roots, nodes, tokens,
tickets and invitations, runs nodes and calls their methods.

```sh
cargo install alligator-is-cli
```

A project with a first service:

```sh
alligator new project my-stack
cd my-stack
alligator new service images --lang rust     # or ts, go
alligator new app shop --lang ts             # a program for the users' computers
alligator dev                                # build and start, again after each change
alligator node call images.hello Anna --node networks/dev/images     # in a second terminal
```

Types and typed calls for the methods of a running node, for the program that calls it:

```sh
alligator types networks/dev/images --lang ts --prefix images. --out src/images.ts     # or go, rust
```

A node without own code:

```sh
alligator root init --file my-net.root
alligator node init --app-key my-net --listen /ip4/127.0.0.1/tcp/4100 --root my-net.root.id
alligator run node.json
alligator node methods --node node.json
```

`alligator` without arguments lists all commands. The root key is encrypted with a passphrase
(asked in the terminal or taken from `ALLIGATOR_PASSPHRASE`); never check in `*.root`,
`node.seed` or token files.

Step-by-step tutorials:

- [Your first node](https://alligator.is/en/examples/first-node/)
- [Invitations](https://alligator.is/en/examples/invitations/)
- [Load balancing](https://alligator.is/en/examples/load-balancing/)

The library behind it is [`alligator-is`](https://crates.io/crates/alligator-is).

## License

MIT OR Apache-2.0, at your option.
