<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/several-services.md)

# Several services in one project

The services of a project may not simply call each other. You allow each pair with one command. If someone breaks into a service, they reach only the services it was allowed to call. Here a new service `guests` asks the `greeter` from “Get started”.

<details>
<summary>Terms: Service</summary>

- **Service**: Your program, created with `alligator new service`: it starts a node with your methods. Its settings are in a folder of their own.

</details>

**At the end you have:** Two services of which exactly one may call the other, by name and with a token you can renew and take back.

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
You                                  guests                              greeter
│── allow guests greeter ───────────▶│                                   │  (token: guests may call greeter.*)
│── CALL guests.welcome ["Anna"] ───▶│                                   │
│                                    │── CALL greeter.hello ["Anna"] ───▶│  (by name, with the token)
│                                    │◀── DONE "Hello, Anna!" ───────────│
│◀── DONE "Hello, Anna! Come in." ───│                                   │
│                                    │◀── CALL guests.hello ["Ben"] ─────│
│                                    │── ERROR 403 ─────────────────────▶│  (not the other way round)
```

## What you need

- The command `alligator` and the project `my-stack` from “Get started” with the service `greeter`, in any language.
- Node.js 24.12 or newer for the new service. The code for Go and Rust is in step 6.
- Before the first release TypeScript needs the library from the repository: add `--lib` and the folder of the clone in step 1.

The command `alligator`. Before the first release, build it from the repository (needs Rust; takes a few minutes):

Shell:

```sh
cargo install --git https://github.com/alligator-is/alligator alligator-is-cli
```

Node.js 24.12 or newer. Before the first release, `alligator new service --lang ts` takes the library from the repository: clone it once, build it (`npm run build`, again after each `git pull`) and give the folder of the clone with `--lib`, for example `--lib /path/to/alligator`:

Shell:

```sh
git clone https://github.com/alligator-is/alligator.git
cd alligator/js
npm ci
npm run build
```

**Good to know:**

- Each block says which terminal it runs in: Terminal 1 usually runs the node, Terminal 2 talks to it. Blocks labelled “Output” show what should appear; you don't type them.
- Where it says `<peer-id>` or `…`, use your own values: peer IDs, tickets and tokens differ on your computer.
- On Windows use PowerShell. In Git Bash run `export MSYS_NO_PATHCONV=1` first, otherwise it turns addresses like `/ip4/…` into file paths.
- `root init` asks for a passphrase that encrypts the root key; scripts can set it in `ALLIGATOR_PASSPHRASE`.
- The command speaks German on German systems and English everywhere else; the outputs here are English, `--lang en` or `ALLIGATOR_LANG=en` gives the same.

## Step by step

### 1. Create the second service

`guests` gets its own folder, its own port and its own settings.

Terminal 1:

```sh
cd my-stack
alligator new service guests --lang ts
```

Output:

```text
Service guests created (TypeScript): services/guests
settings: networks/dev/guests
```

### 2. Allow the call

First the service that calls, then the one that is called. The command asks for the passphrase of the network `dev`. `guests` gets a token for all methods that start with `greeter.`, and for nothing else.

<details>
<summary>Terms: Network, Token</summary>

- **Network**: The nodes that trust the same root and share the same app key. `alligator new` creates the network `dev` for your computer; for servers you create your own, such as `prod`.
- **Token**: A permission signed by the root: which peer ID may call which methods, and for how long. Kept as a file by whoever calls, or as text `alt1…`.

</details>

Terminal 1:

```sh
alligator allow guests greeter
```

Output:

```text
guests may now call all methods of greeter (network dev).
token valid until …: networks/dev/guests/held
peer ID and address of greeter: under “peers” in networks/dev/guests/node.json
```

### 3. What has changed

`greeter` now stands under `peers` in the settings of `guests`, with its peer ID and address packed into one text. So the name is enough in your code. The token is in the folder `held`; it never ends up in Git.

<details>
<summary>Terms: Peer ID</summary>

- **Peer ID**: The identifier of a node or device, computed from its secret key. Rights always belong to a peer ID; a new key is a new peer ID.

</details>

`networks/dev/guests/node.json`:

```json
{
  …
  "peers": {
    "greeter": "alg1…"
  }
}
```

### 4. Call the other service

`namedPeer` turns the name into the peer ID. `nodeCall` connects when needed and calls the method. Both need the running node; `main.ts` hands it over with `setNode`.

`services/guests/methods.ts`:

```ts
import { KIND, namedPeer, nodeCall, type RunningNode, type ServiceMethod } from "alligator"

// The running node, set by main.ts: calls to other services start from it.
let node: RunningNode
export const setNode = (n: RunningNode) => {
	node = n
}

export const methods: ServiceMethod[] = [
	// … guests.hello and guests.count stay as they are
	{
		// Asks the service greeter, by its name under "peers" in node.json.
		name: "guests.welcome",
		id: 10,
		describe: {
			desc: "welcomes a guest",
			args: { t: "tuple", elems: [{ t: "str" }] },
			result: { t: "str" },
		},
		handler: async (c) => {
			const hello = await nodeCall(node, namedPeer(node, "greeter"), "greeter.hello", [c.args[0]!])
			return `${hello} Come in.`
		},
	},
]
```

`services/guests/main.ts`:

```ts
import { methods, setNode } from "./methods.ts"

// … after "const node = await runNode(…)"
setNode(node)
```

### 5. Start both

If `alligator dev` is still running, stop it with Ctrl+C first, so that it finds the new service.

Terminal 1:

```sh
alligator dev
```

Output:

```text
greeter | Node <peer-id> is running. Stop it with Ctrl+C.
greeter | Listening on 127.0.0.1:4100
guests  | Node <peer-id> is running. Stop it with Ctrl+C.
guests  | Listening on 127.0.0.1:4101
```

### 6. The same in Go or Rust

If you created `guests` with `--lang go` or `--lang rust`, this is the code instead of step 4.

`services/guests/methods.go`:

```go
		// … in the list, after guests.count
		{
			// Asks the service greeter, by its name under "peers" in node.json.
			Name:     "guests.welcome",
			ID:       10,
			Describe: object{"desc": "welcomes a guest", "args": one("str"), "result": object{"t": "str"}},
			Handler:  welcome,
		},

// … at the end of the file
// node is the running node, set by main.go: calls to other services start from it.
var node *alligator.RunningNode

func welcome(ctx context.Context, r alligator.Request) (any, error) {
	greeter, err := alligator.NamedPeer(node, "greeter")
	if err != nil {
		return nil, err
	}
	hello, err := alligator.NodeCall(ctx, node, greeter, "greeter.hello", r.Args, alligator.ConnectOptions{})
	if err != nil {
		return nil, err
	}
	return fmt.Sprintf("%s Come in.", hello), nil
}
```

`services/guests/main.go`:

```go
	// instead of: node, err := alligator.RunNode(…
	var err error
	node, err = alligator.RunNode(path, alligator.RunOptions{
```

`services/guests/src/methods.rs`:

```rust
// … next to the other "use" lines
use alligator::run::{RunningNode, node_call};
use std::sync::OnceLock;

/// The running node, set by main.rs: calls to other services start from it.
pub static NODE: OnceLock<RunningNode> = OnceLock::new();

        // … in the list, after guests.count
        ServiceMethod {
            name: "guests.welcome".into(),
            id: 10,
            describe: Some(json_to_value(&json!({
                "desc": "welcomes a guest",
                "args": one("str"),
                "result": {"t": "str"}
            }))),
            handler: handler(welcome),
        },

// … after the function count
/// Asks the service greeter, by its name under "peers" in node.json.
async fn welcome(c: Call) -> Result<Value, CallError> {
    let node = NODE.get().ok_or(call_error(CODE_UNREACHABLE, None))?;
    let greeter = named_peer(node, "greeter")?;
    let hello = node_call(node, &greeter, "greeter.hello", c.args, &Default::default()).await?;
    let Value::Text(hello) = hello else {
        return Err(call_error(1000, Some("text only")));
    };
    Ok(Value::Text(format!("{hello} Come in.")))
}
```

`services/guests/src/main.rs`:

```rust
    // instead of the last two lines of main
    let node = methods::NODE.get_or_init(|| node);
    stop_signal().await;
    stop_node(node).await;
```

### 7. Renew the token

A token is valid for at most 90 days. The same command replaces it with a new one. Then start `guests` again: a service reads its tokens when it starts. Without a valid token a call ends after about ten seconds with the code 502.

Terminal 2:

```sh
alligator allow guests greeter
```

Output:

```text
guests may keep calling greeter (network dev).
new token valid until …: networks/dev/guests/held
```

### 8. See who may call whom

Per network the list shows each permission and how long it lasts; from 14 days before the end on it counts the days. Below are the rights of the groups. Peers get into the group `users` by an invitation. No service has to run for this.

Terminal 2:

```sh
alligator allow ls
```

Output:

```text
network dev
  guests → greeter   all methods   until 2027-03-23
  rights of the groups (access.datalog):
    greeter   users: greeter.*
    guests    users: guests.*
```

### 9. On servers

In a network for servers every service creates its key there, so your computer does not know it. Start both services on their servers; each shows its peer ID. Enter it once, for `greeter` with the address of its server. After `allow`, copy `node.json` and the folder `held` from `networks/prod/guests` to the server of `guests` and start it again. We tried this step with both services on one computer, not with two servers.

Terminal 2:

```sh
alligator new network prod
alligator network add guests <peer-id>
alligator network add greeter <peer-id> --addr /ip4/203.0.113.7/tcp/4100
alligator allow guests greeter --network prod
```

## Test it

### Call it

In a second terminal in the folder `my-stack`: `guests` asks `greeter` and adds its own words.

Terminal 2:

```sh
alligator node call guests.welcome Anna --node networks/dev/guests
```

Output:

```text
"Hello, Anna! Come in."
```

### Everything else stays forbidden

`--as` calls with the key and the tokens of a service. `guests` may call the methods of `greeter`, but not its administration. The peer ID is the one of `greeter` from the output of `alligator dev`.

Terminal 2:

```sh
alligator node call greeter.hello Ben --as networks/dev/guests --peer <peer-id> --addr 127.0.0.1:4100
alligator node call admin.status --as networks/dev/guests --peer <peer-id> --addr 127.0.0.1:4100
```

Output:

```text
"Hello, Ben!"
error: admin.status: 403 – not allowed: none of your tokens grants this method
```

### Not the other way round

`greeter` got no right to call `guests`. The peer ID here is the one of `guests`.

Terminal 2:

```sh
alligator node call guests.hello Ben --as networks/dev/greeter --peer <peer-id> --addr 127.0.0.1:4101
```

Output:

```text
error: guests.hello: 403 – not allowed: none of your tokens grants this method
```

### Take the permission back

`deny` revokes every token this permission ever had, also renewed ones and copies of them, and removes the name from the settings of `guests`. The method `guests.welcome` now fails: at first with 403, and with 500 once `alligator dev` has started `guests` again, because it no longer knows the name. This is no lasting ban: rights from other tokens and from invitations stay. `alligator allow guests greeter` allows it again. For services on servers `deny` says which files belong where; until then their old tokens still count there.

Terminal 2:

```sh
alligator deny guests greeter
alligator node call guests.welcome Anna --node networks/dev/guests
```

Output:

```text
guests may no longer call greeter (network dev).
revoked tokens: 2. Copies of them no longer count either.
greeter is running and already knows the revocation.
…
error: guests.welcome: 403 – not allowed: none of your tokens grants this method
```

## Stop and clean up

Press Ctrl+C in each terminal that runs a node. The folders hold secrets: `node.seed`, `app.key`, `*.root`, `admin.seed` and the token files, and next to each node.json the folders the node creates (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Never check them in; a `.gitignore` for the project:

`.gitignore`:

```
*.seed
*.root
*.key
*.token
audit/
held/
revocations/
roots/
tokens/
node_modules/
target/
```

## Read on

- [SPEC 11. Administration](../../spec/SPEC.en.md#11-administration)
- [SPEC 11.4 Configuration of a node](../../spec/SPEC.en.md#114-configuration-of-a-node)
- [SPEC 12.1 Connection manager](../../spec/SPEC.en.md#121-connection-manager)
- In the repository: [`interop/new-allow.ts`](../../interop/new-allow.ts)

Previous tutorial: [Invitations](invitations.md) · Next tutorial: [Load balancing](load-balancing.md)

[All guides](README.md)
