<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/invitations.md)

# Invitations

An invitation (`ali1…`, also as QR code or `alligator://invite/…` link) holds a one-time code. The device that redeems it gets the rights of the chosen groups.

<details>
<summary>Terms: Invitation</summary>

- **Invitation**: A text `ali1…`, QR code or link with a one-time code. Whoever redeems it gets a token for the invitation's groups, without you copying any files.

</details>

**At the end you have:** A laptop that may call your service without you copying a file, an invitation that also works behind routers through a relay, and revoking it.

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
You (Terminal 2)      Service greeter                     Laptop (Terminal 3)
│── invite create ───▶│                                   │  (invitation with a one-time code)
│── ali1… ───────────────────────────────────────────────▶│  (as text, QR code or link)
│                     │◀── node init --invite ────────────│  (redeems the invitation)
│                     │── DONE token ────────────────────▶│  (token for the group users)
│                     │◀── CALL greeter.hello ["Anna"] ───│  (allowed through the group users)
│                     │── DONE "Hello, Anna!" ───────────▶│
```

## What you need

- The command `alligator`.
- The project `my-stack` from “Get started” with the service `greeter`, in any of the three languages.

The command `alligator`. You install it with Rust, which takes a few minutes:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.4
```

**Good to know:**

- Each block says which terminal it runs in: Terminal 1 usually runs the node, Terminal 2 talks to it. Blocks labelled “Output” show what should appear; you don't type them.
- Where it says `<peer-id>` or `…`, use your own values: peer IDs, tickets and tokens differ on your computer.
- On Windows use PowerShell. In Git Bash run `export MSYS_NO_PATHCONV=1` first, otherwise it turns addresses like `/ip4/…` into file paths.
- `root init` asks for a passphrase that encrypts the root key; scripts can set it in `ALLIGATOR_PASSPHRASE`.
- The command speaks German on German systems and English everywhere else; the outputs here are English, `--lang en` or `ALLIGATOR_LANG=en` gives the same.

## Step by step

### 1. See what is prepared

`alligator new service` has already written both: an invitation may give the group `users`, and members of `users` may call every method that starts with `greeter.`. At first nobody is in the group. The service needs no root of yours for this: it creates its own for the tokens it gives.

<details>
<summary>Terms: Group, Service, Root</summary>

- **Group**: A name for several rights, such as `users`. A token only names the group; what it allows is written at the node, in `access.datalog`.
- **Service**: Your program, created with `alligator new service`: it starts a node with your methods. Its settings are in a folder of their own.
- **Root**: Your master key, encrypted with a passphrase. It signs tokens, and nodes that trust it accept them. It stays with you and never has to go onto a server.

</details>

`networks/dev/greeter/node.json`:

```json
{
  …
  "invite": { "groups": ["users"] }
}
```

`networks/dev/greeter/access.datalog`:

```prolog
…
group_prefix("users", "greeter.");
```

### 2. Start the service

`alligator run` builds the service and starts it once; `alligator dev` works too.

Terminal 1:

```sh
cd my-stack
alligator run greeter
```

Output:

```text
building greeter (Go) …
Node <peer-id> is running. Stop it with Ctrl+C.
Listening on 127.0.0.1:4100
Listening on 127.0.0.1:4100 (QUIC)
```

### 3. Create an invitation

In a second terminal. `node connect` remembers the service, so the next commands need no `--node`. `--net` puts the app key into the invitation. It can be redeemed once within 24 hours; the code is only in this text. Pass it on as a QR code from the screen (`--qr`) or over a messenger with end-to-end encryption, to a server over SSH, not by e-mail or text message: whoever reads it on the way can redeem it, and whoever swaps it stays unnoticed. If you want to admit each redemption yourself, add `--confirm` and answer in `alligator invite confirm`.

Terminal 2:

```sh
cd my-stack
alligator node connect networks/dev/greeter
alligator invite create --group users --net --label laptop
```

Output:

```text
connected (local), target saved: …/my-stack/admin.target.json
…
ali1…
alligator://invite/ali1…
invitation 8dc2…, redeemable until …; the code is only in this text, it cannot be fetched again
Pass it on as a QR code from the screen (--qr) or over a messenger with end-to-end encryption, …
```

### 4. Accept it on the other device

In a third terminal, in the folder above `my-stack`. On a real second computer it works the same, once the service listens on an address that computer can reach instead of 127.0.0.1. `node init --invite` creates a node with the app key from the invitation and redeems it. The laptop then holds a token for the group `users` in `laptop/held/`; programs with this node use it when they call the service. Without `--listen` this node only calls others and cannot be reached itself.

<details>
<summary>Terms: App key</summary>

- **App key**: Keeps your network apart from others: only nodes with the same app key talk to each other; a token alone is not enough. It is random and in `app.key`.

</details>

Terminal 3:

```sh
alligator node init --invite ali1… --dir laptop
```

Output:

```text
node created in …/laptop (never check in node.seed and app.key)
…
invitation accepted; the token is in held/
from            <peer-id>
groups          users
```

### 5. Your own devices

`--device` invites a device of your own: both nodes exchange their invitation roots and may call each other's groups. So this one gets an address with `--listen`. When you accept, `--device` confirms that the invitation comes from a device of your own. Take special care when you pass on such an invitation: the device may do everything your other devices may.

Terminal 2:

```sh
alligator invite create --device --group users --label phone
```

Terminal 3:

```sh
alligator node init --invite ali1… --device --group users --listen /ip4/127.0.0.1/tcp/4101 --dir phone
```

Output:

```text
…
counter-token sent to the inviting node: it may call your own groups here
now an own device of the inviting node: the invitation roots are exchanged
```

### 6. Behind a router: a relay

If the other device cannot reach your service because it is behind a router, a relay helps: a node on a computer with a public address through which both connect. `serve` turns it on. The relay belongs to the same network, so it gets the file `app.key`. With `guests`, devices without a right at the relay may connect for a short time too; then the invitation is all they need. Each such connection ends after 3 minutes or 256 KiB, and the relay then also carries traffic of strangers. Without `guests` every device needs a token there, otherwise accepting says that the relay lets no guests through.

<details>
<summary>Terms: Relay</summary>

- **Relay**: A node with a public address through which two devices connect that cannot reach each other directly, for example behind routers. The relay can read nothing: the connection stays end-to-end encrypted.

</details>

Terminal 3:

```sh
alligator node init --app-key-file my-stack/networks/dev/app.key --listen /ip4/0.0.0.0/tcp/4200 --root $HOME/.alligator/my-stack-dev.root.id --dir relay
```

`relay/node.json`:

```json
{
  …
  "relay": { "serve": true, "guests": true }
}
```

Terminal 3:

```sh
alligator run relay/node.json
```

Output:

```text
node running: <relay-peer-id>
```

### 7. Register the service

The service needs a right at the relay, hence the token; `tokens put` puts it into its folder `held/`. After a restart it keeps a connection to the relay. After accepting, both sides look for a direct way and then no longer need the relay. This does not work behind every router: if a device is to work over the relay for good, give it a token too, with `--right node.relay.connect`.

Terminal 2:

```sh
alligator token issue <peer-id> --prefix node.relay. --file $HOME/.alligator/my-stack-dev.root --out relay.token
alligator node tokens put relay.token
```

`networks/dev/greeter/node.json`:

```json
{
  …
  "relay": { "use": ["/ip4/<public-ip>/tcp/4200/alg-relay/<relay-peer-id>"] }
}
```

### 8. Invite over the relay

New invitations now contain the address of the relay. Everything else stays as above: `--net` puts the app key into the invitation, and `node init --invite` redeems it, now over the relay. With `--device` it works the same way for a device of your own.

Terminal 2:

```sh
alligator invite create --group users --net --label tablet
```

Terminal 3:

```sh
alligator node init --invite ali1… --dir tablet
```

Output:

```text
…
invitation accepted; the token is in held/
```

## Test it

### List the invitations

The list shows who redeemed which invitation.

Terminal 2:

```sh
alligator invite ls
```

Output:

```text
…
8dc2…  groups=users left=0 until=… valid=90d flags=- anywhere=no label=laptop
  redeemed by <laptop-peer-id> at …, token until …
2 entries
```

### Call the service from the laptop

In Terminal 3: `--as laptop` calls with the identity of the laptop and the token in `laptop/held/`. The peer ID of the service is the one after `from` above.

Terminal 3:

```sh
alligator node call greeter.hello Anna --peer <peer-id> --addr 127.0.0.1:4100 --as laptop
```

Output:

```text
"Hello, Anna!"
```

### Change what a single device may do

`regroup` gives the laptop other groups, without a new invitation. The invitation may only give groups in `invite.groups`, so add the new one there first, give it rights in `access.datalog`, and start the service again. What is taken away ends at once, and the invitation is closed as well. The laptop fetches its new token itself.

`networks/dev/greeter/node.json`:

```json
{
  …
  "invite": { "groups": ["users", "readers"] }
}
```

`networks/dev/greeter/access.datalog`:

```prolog
…
group_prefix("users", "greeter.");
group_right("readers", "greeter.hello");
```

Terminal 2:

```sh
alligator invite regroup 8dc2… <laptop-peer-id> --group readers
```

Output:

```text
invitation 8dc2…: <laptop-peer-id> has the groups readers now; 1 revocation entries, effective at once
```

### Revoke it

The token of the laptop stops working at once: the same call from Terminal 3 now fails.

Terminal 2:

```sh
alligator invite revoke 8dc2…
alligator invite ls
```

Terminal 3:

```sh
alligator node call greeter.hello Anna --peer <peer-id> --addr 127.0.0.1:4100 --as laptop
```

Output:

```text
invitation 8dc2…: 1 revocation entries, effective at once
…
error: greeter.hello: 502 – connection lost; at the first call usually: not admitted (no valid token for your peer ID, token expired or revoked, root unknown to the node, or a limit of the node)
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

- [SPEC 2. Addresses and discovery](../../spec/SPEC.en.md#2-addresses-and-discovery)
- [SPEC 8.12 Scope per root (since 0.96)](../../spec/SPEC.en.md#812-scope-per-root-since-096)

Previous tutorial: [Streams](streams.md) · Next tutorial: [Several services in one project](several-services.md)

[All guides](README.md)
