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
- Rust 1.101 or newer for the new service. The code for Go and TypeScript is in step 6.

The command `alligator`. You install it with Rust, which takes a few minutes:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.6
```

Rust 1.101 or newer.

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
alligator new service guests --lang rust
```

Output:

```text
Service guests created (Rust): services/guests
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

`named_call` finds the service by its name, connects when needed and calls the method. For this it needs the running node; every call brings it along: `c.node`.

`services/guests/src/methods.rs`:

```rust
        // … in the list, after guests.play
        ServiceMethod {
            name: "guests.welcome".into(),
            id: 11,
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
    let hello =
        named_call(&c.node, "greeter", "greeter.hello", c.args, &Default::default()).await?;
    let Value::Text(hello) = hello else {
        return Err(call_error(1000, Some("text only")));
    };
    Ok(Value::Text(format!("{hello} Come in.")))
}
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
greeter | Listening on 127.0.0.1:4100 (QUIC)
guests  | Node <peer-id> is running. Stop it with Ctrl+C.
guests  | Listening on 127.0.0.1:4101
guests  | Listening on 127.0.0.1:4101 (QUIC)
```

### 6. The same in Go or TypeScript

If you created `guests` with `--lang go` or `--lang ts`, this is the code instead of step 4. There the node is `r.Node` and `c.node`.

`services/guests/methods.go`:

```go
		// … in the list, after guests.play
		{
			// Asks the service greeter, by its name under "peers" in node.json.
			Name:     "guests.welcome",
			ID:       11,
			Describe: object{"desc": "welcomes a guest", "args": one("str"), "result": object{"t": "str"}},
			Handler:  welcome,
		},

// … at the end of the file
// welcome asks the service greeter: r.Node is the node this method runs in.
func welcome(ctx context.Context, r alligator.Request) (any, error) {
	hello, err := alligator.NamedCall(ctx, r.Node, "greeter", "greeter.hello", r.Args, alligator.BalanceOptions{})
	if err != nil {
		return nil, err
	}
	return fmt.Sprintf("%s Come in.", hello), nil
}
```

`services/guests/methods.ts`:

```ts
import { KIND, namedCall, type ServiceMethod } from "alligator"

export const methods: ServiceMethod[] = [
	// … guests.hello, guests.count and guests.play stay as they are
	{
		// Asks the service greeter, by its name under "peers" in node.json.
		name: "guests.welcome",
		id: 11,
		describe: {
			desc: "welcomes a guest",
			args: { t: "tuple", elems: [{ t: "str" }] },
			result: { t: "str" },
		},
		handler: async (c) => {
			const hello = await namedCall(c.node, "greeter", "greeter.hello", [c.args[0]!])
			return `${hello} Come in.`
		},
	},
]
```

### 7. Renew the token

A token is valid for at most 90 days. The same command replaces it with a new one. A running service notices it within ten seconds, you need not restart anything. From 14 days before the end it writes a line into its output. If the token is missing or has ended, the error of the call says so.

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

### 9. Pass the project on to others

The network `dev` belongs to your computer and is not in Git. Whoever gets the project creates one of their own once, with their own keys and their own passphrase; nobody needs anything from you for this. `alligator allow` has noted in `project.json` who may call whom, so the same permissions hold there right away. After that, go on with `alligator dev`.

Terminal 1:

```sh
git clone …/my-stack
cd my-stack
alligator new network dev
```

Output:

```text
Network dev created: networks/dev
services in it: greeter, guests

allowed according to project.json, tokens valid until …:
  guests → greeter
```

### 10. On servers

In a network for servers every service creates its key there, so your computer does not know it. Start both services on their servers; each shows its peer ID. Enter it once, for `greeter` with the address of its server. After `allow`, copy `node.json` and the folder `held` from `networks/prod/guests` to the server of `guests` and start it again. We tried this step with both services on one computer, not with two servers.

Terminal 2:

```sh
alligator new network prod
alligator network add guests <peer-id>
alligator network add greeter <peer-id> --addr /ip4/203.0.113.7/tcp/4100
alligator allow guests greeter --network prod
```

### 11. Several instances

If `greeter` runs on several servers, each instance has a key of its own. Note every further one with `--also` and allow the call again. `named_call` then spreads the calls over all of them and takes another one if one is down; the code stays the same. If `guests` has several instances itself, all of them get the same folder: each takes only its own token from it.

Terminal 2:

```sh
alligator network add greeter <peer-id> --addr /ip4/203.0.113.8/tcp/4100 --also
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
renewals.todo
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
