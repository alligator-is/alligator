# alligator.is/go

Go module of [Alligator v2](https://alligator.is), an encrypted peer-to-peer RPC protocol: nodes
offer methods, and Biscuit tokens decide who may call what. Connections use Noise IK with
ML-KEM (post-quantum hybrid by default); calls can stream in either direction with credits,
cancel and timeouts.

Alligator is still in development, so there may be bugs. This is an alpha: the format on the wire
and the API may still change. Use the same version for all your nodes.

```sh
go get alligator.is/go
```

```go
import alligator "alligator.is/go"
```

A node is a program that loads its keys, addresses and trusted roots from `node.json` (created
with the command [`alligator`](https://crates.io/crates/alligator-is-cli)) and offers its own
methods next to the built-in ones. Step by step: [Get started](https://github.com/alligator-is/alligator/blob/master/docs/en/start.md),
[methods in Go](https://github.com/alligator-is/alligator/blob/master/docs/en/methods-go.md) and [all guides](https://github.com/alligator-is/alligator/blob/master/docs/en/README.md).

A node without own code, installed with `go install alligator.is/go/cmd/alligator-node@latest`:
`alligator-node node.json`.

The same protocol is implemented in TypeScript (npm `alligator`) and Rust (crate `alligator-is`);
all three talk to each other. The protocol is described in the
[specification](https://github.com/alligator-is/alligator/blob/master/spec/SPEC.en.md) (English translation).

## License

MIT OR Apache-2.0, at your option (`LICENSE-MIT`, `LICENSE-APACHE`).
