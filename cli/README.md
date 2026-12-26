# alligator-is-cli

The command `alligator` for [Alligator v2](https://alligator.is), an encrypted peer-to-peer RPC
protocol. It creates projects and services in Rust, TypeScript or Go, roots, nodes, tokens,
tickets and invitations, runs nodes and calls their methods.

Alligator is still in development, so there may be bugs. This is an alpha: the format on the wire
and the API may still change. Use the same version for all your nodes.

```sh
cargo install alligator-is-cli@2.0.0-alpha.2
```

Cargo takes a pre-release only if you name its version. With
[cargo-binstall](https://github.com/cargo-bins/cargo-binstall), the command comes ready-made for Windows and
every Linux, and nothing is compiled:

```sh
cargo binstall alligator-is-cli@2.0.0-alpha.2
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
alligator node init --listen /ip4/127.0.0.1/tcp/4100 --root my-net.root.id     # a new network
alligator run node.json
alligator node methods --node node.json
```

`alligator` without arguments lists all commands. The root key is encrypted with a passphrase
(asked in the terminal or taken from `ALLIGATOR_PASSPHRASE`); never check in `*.root`,
`app.key`, `node.seed` or token files. `app.key` holds the random `appKey` of the network: more nodes
join it with `node init --app-key-file app.key`. Back it up together with the root.

Step by step: [Get started](https://github.com/alligator-is/alligator/blob/master/docs/en/start.md), [your first node](https://github.com/alligator-is/alligator/blob/master/docs/en/first-node.md) and
[all guides](https://github.com/alligator-is/alligator/blob/master/docs/en/README.md). The
[specification](https://github.com/alligator-is/alligator/blob/master/spec/SPEC.en.md) (English translation) describes nodes, rights
and invitations.

The library behind it is [`alligator-is`](https://crates.io/crates/alligator-is).

## License

MIT OR Apache-2.0, at your option.
