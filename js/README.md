# alligator

TypeScript library of [Alligator v2](https://alligator.is), a secure peer-to-peer RPC protocol:
nodes offer methods, and Biscuit tokens decide who may call what. Connections use Noise IK with
ML-KEM (post-quantum hybrid by default); calls can stream in either direction with credits,
cancel and timeouts. It runs in Node.js 24.12 or newer and, over WebSocket, in browsers.

```sh
npm install alligator
```

The package ships JavaScript with type declarations (`.d.ts`):

| Import | Content |
|---|---|
| `alligator` | the library for Node.js |
| `alligator/browser` | the part for browsers: identities, WebSocket connections, calls |
| `alligator/bin/node` | the Node.js engine of `alligator run node.json --engine node` |

A node loads its keys, addresses and trusted roots from `node.json` (created with the command
[`alligator`](https://crates.io/crates/alligator-is-cli)) and offers its own methods next to the
built-in ones:

```ts
import { KIND, runNode } from "alligator";

const node = await runNode(process.argv[2] ?? "node.json", {
	methods: [
		{ name: "hello", id: 8, handler: (c) => `Hello, ${c.args[0]}!` },
		{
			name: "count",
			id: 9,
			kind: KIND.output,
			stream: async (c, _input, output) => {
				for (let i = 1; i <= Number(c.args[0]); i++) await output(i);
				return "done";
			},
		},
	],
});
console.log(`Node ${node.peer} is running. Stop it with Ctrl+C.`);
process.once("SIGINT", () => void node.close().then(() => process.exit(0)));
```

Step-by-step tutorials with complete programs and tests:

- [Get started](https://alligator.is/en/start/)
- [Methods in TypeScript](https://alligator.is/en/examples/methods-typescript/)
- [Streams](https://alligator.is/en/examples/streams/)
- [In the browser over WebSocket](https://alligator.is/en/examples/browser/)
- [API reference](https://alligator.is/en/api/)

The same protocol is implemented in Go (`alligator.is/go`) and Rust (crate `alligator-is`);
all three talk to each other. The specification is in the
[repository](https://github.com/alligator-is/alligator/tree/master/spec).

## License

MIT OR Apache-2.0, at your option (`LICENSE-MIT`, `LICENSE-APACHE`).
