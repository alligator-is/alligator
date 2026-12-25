# alligator-is

Rust library of [Alligator v2](https://alligator.is), an encrypted peer-to-peer RPC protocol: nodes
offer methods, and Biscuit tokens decide who may call what. Connections use Noise IK with
ML-KEM (post-quantum hybrid by default); calls can stream in either direction with credits,
cancel and timeouts.

Alligator is still in development, so there may be bugs. This is an alpha: the format on the wire
and the API may still change. Use the same version for all your nodes.

The crate is called `alligator-is` on crates.io and `alligator` in code:

```sh
cargo add alligator-is@2.0.0-alpha.1
cargo add tokio --features macros,rt-multi-thread,signal
```

```rust
use alligator::run::{RunOptions, run_node, stop_node};
use alligator::{Call, ServiceMethod, Value, handler};
```

A node is a program that loads its keys, addresses and trusted roots from `node.json` (created
with the command [`alligator`](https://crates.io/crates/alligator-is-cli)) and offers its own
methods next to the built-in ones. Step by step: [Get started](https://github.com/alligator-is/alligator/blob/master/docs/en/start.md),
[methods in Rust](https://github.com/alligator-is/alligator/blob/master/docs/en/methods-rust.md) and [all guides](https://github.com/alligator-is/alligator/blob/master/docs/en/README.md).

The same protocol is implemented in TypeScript (npm `alligator`) and Go (`alligator.is/go`);
all three talk to each other. The protocol is described in the
[specification](https://github.com/alligator-is/alligator/blob/master/spec/SPEC.en.md) (English translation).

## License

MIT OR Apache-2.0, at your option.
