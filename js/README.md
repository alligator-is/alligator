# alligator

TypeScript library of [Alligator v2](https://alligator.is), an encrypted peer-to-peer RPC protocol:
nodes offer methods, and Biscuit tokens decide who may call what. Connections use Noise IK with
ML-KEM (post-quantum hybrid by default); calls can stream in either direction with credits,
cancel and timeouts. It runs in Node.js 26 or newer and, over WebSocket, in browsers.

Alligator is still in development, so there may be bugs. This is an alpha: the format on the wire
and the API may still change. Use the same version for all your nodes.

```sh
npm install alligator@latest
```

Versions below 2 are the predecessor, which is something else. Without `@latest` npm takes one of them
if your Node.js is older than 26.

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

Examples in the repository, with notes in German:

- [In the browser over WebSocket](https://github.com/alligator-is/alligator/tree/master/examples/browser)
- [A chat with mutual invitations](https://github.com/alligator-is/alligator/tree/master/examples/invite-chat)

Step by step: [Get started](https://github.com/alligator-is/alligator/blob/master/docs/en/start.md), [methods in TypeScript](https://github.com/alligator-is/alligator/blob/master/docs/en/methods-typescript.md) and
[all guides](https://github.com/alligator-is/alligator/blob/master/docs/en/README.md).

The same protocol is implemented in Go (`alligator.is/go`) and Rust (crate `alligator-is`);
all three talk to each other. The protocol is described in the
[specification](https://github.com/alligator-is/alligator/blob/master/spec/SPEC.en.md) (English translation).

## License

MIT OR Apache-2.0, at your option (`LICENSE-MIT`, `LICENSE-APACHE`).
