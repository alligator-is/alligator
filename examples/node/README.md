# Example settings of a node

- `node.json`: file with the seed, `appKey`, profile, addresses, the roots the node trusts, mode and
  limits. Limits that are missing get the recommended values (SPEC 9.2). Paths are relative to
  `node.json`. An unknown key is an error.
- `access.datalog`: what the groups of this node may do (SPEC 8.4). Only `group_right` and
  `group_prefix` are allowed.
- `node.seed` is not here on purpose: it is the secret key of the node. The node creates it at its
  first start. Never put it into Git (`*.seed` is in the `.gitignore`).

To try it, copy the folder and start the node from there:

```
cp -r examples/node my-node
alligator run my-node/node.json
```

The root under `roots` is a test root whose key is public (the test vectors use it). Before you use
the node for anything, make a root of your own with `alligator root init` and put its ID there.

The libraries can check the settings without starting a node. All errors come at once, and the exit
code is 2. The seed file must exist, so this works after the first start:

```
node js/src/bin/peer.ts --config my-node/node.json --check
cd go && go run ./cmd/peer -config ../my-node/node.json -check
cargo run -p alligator-is --bin peer -- --config my-node/node.json --check
```

For a service with methods of its own, start with `alligator new project` instead. The guides are in
[`docs/en`](../../docs/en/README.md).
