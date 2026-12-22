# alligator-is

Rust library of [Alligator v2](https://alligator.is), a secure peer-to-peer RPC protocol: nodes
offer methods, and Biscuit tokens decide who may call what. Connections use Noise IK with
ML-KEM (post-quantum hybrid by default); calls can stream in either direction with credits,
cancel and timeouts.

The crate is called `alligator-is` on crates.io and `alligator` in code:

```sh
cargo add alligator-is
cargo add tokio --features macros,rt-multi-thread,signal
```

```rust
use alligator::run::{RunOptions, run_node, stop_node};
use alligator::{Call, ServiceMethod, Value, handler};
```

A node is a program that loads its keys, addresses and trusted roots from `node.json` (created
with the command [`alligator`](https://crates.io/crates/alligator-is-cli)) and offers its own
methods next to the built-in ones. Step-by-step tutorials with complete programs and tests:

- [Get started](https://alligator.is/en/start/)
- [Methods in Rust](https://alligator.is/en/examples/methods-rust/)
- [Streams](https://alligator.is/en/examples/streams/)
- [API reference](https://alligator.is/en/api/)

The same protocol is implemented in TypeScript (npm `alligator`) and Go (`alligator.is/go`);
all three talk to each other. The specification is in the
[repository](https://github.com/alligator-is/alligator/tree/master/spec).

## License

MIT OR Apache-2.0, at your option.
