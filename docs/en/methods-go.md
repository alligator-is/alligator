<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/methods-go.md)

# Methods in Go

In Go your program is the node: it loads node.json and offers a list of methods, each a handler that takes a context and the request.

<details>
<summary>Terms: Node, Method</summary>

- **Node**: A program that offers methods and takes calls: on your computer, a server or another device. Every node has its own secret key (`node.seed`).
- **Method**: A function a node offers over the network, with a name such as `admin.status` or `greeter.hello`. Tokens decide who may call it.

</details>

**At the end you have:** A Go program that offers two methods with an error code of its own as a node, called from the command line and tested with `go test`.

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
Command alligator         Your Go program
│── CALL add [2, 3] ─────▶│
│◀── DONE 5 ──────────────│
│── CALL div [1, 0] ─────▶│
│◀── ERROR 1000 ──────────│  (your own error code)
│── CALL add [2, "x"] ───▶│
│◀── ERROR 400 ───────────│  (from the schema, before your handler runs)
```

## What you need

- The command `alligator`.
- Go 1.27 or newer.

The command `alligator`. You install it with Rust, which takes a few minutes:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.5
```

Go 1.27 or newer.

**Good to know:**

- Each block says which terminal it runs in: Terminal 1 usually runs the node, Terminal 2 talks to it. Blocks labelled “Output” show what should appear; you don't type them.
- Where it says `<peer-id>` or `…`, use your own values: peer IDs, tickets and tokens differ on your computer.
- On Windows use PowerShell. In Git Bash run `export MSYS_NO_PATHCONV=1` first, otherwise it turns addresses like `/ip4/…` into file paths.
- `root init` asks for a passphrase that encrypts the root key; scripts can set it in `ALLIGATOR_PASSPHRASE`.
- The command speaks German on German systems and English everywhere else; the outputs here are English, `--lang en` or `ALLIGATOR_LANG=en` gives the same.

## Step by step

### 1. Create a project

`go get alligator.is/go` adds the library (package `alligator`).

Terminal 1:

```sh
mkdir adder
cd adder
go mod init example.com/adder
go get alligator.is/go
```

Output:

```text
go: creating new go.mod: module example.com/adder
go: added alligator.is/go v0.0.0-…
…
```

### 2. Create a root and a node

The same as in the first node: a root, and a node that trusts it.

<details>
<summary>Terms: Root</summary>

- **Root**: Your master key, encrypted with a passphrase. It signs tokens, and nodes that trust it accept them. It stays with you and never has to go onto a server.

</details>

Terminal 1:

```sh
alligator root init --file my-net.root
alligator node init --listen /ip4/127.0.0.1/tcp/4100 --root my-net.root.id
```

Output:

```text
root created (profile pq): …/my-net.root
bq…
node created in … (never check in node.seed and app.key)
This made a new network, its appKey is in …/app.key. …
config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100
```

### 3. Write the program

`add` and `div` take two unsigned numbers; the schema in `Describe` makes the node refuse anything else before the handler runs. `div` returns its own error with code 1000. `RunNode` starts the node from node.json with your methods. `desc` is one text, or one per language: whoever looks at the methods gets the one in their language, otherwise the English one.

<details>
<summary>Terms: Schema</summary>

- **Schema**: The description of a method's arguments and result. The node checks every call against it and refuses wrong ones with 400 before your code runs.

</details>

`main.go`:

```go
// adder is a node with two own methods, add and div. Its keys, addresses and
// trusted roots come from node.json.
package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/signal"

	alligator "alligator.is/go"
)

// uint2 describes the arguments of add and div: exactly two unsigned integers.
// The node checks every call against it before the handler runs.
var uint2 = map[string]any{"t": "tuple", "elems": []any{
	map[string]any{"t": "uint"},
	map[string]any{"t": "uint"},
}}

// methods are the node's own methods. IDs start at 8; lower ones belong to the protocol.
func methods() []alligator.ServiceMethod {
	return []alligator.ServiceMethod{
		{
			Name: "add",
			ID:   8,
			Describe: map[string]any{
				"desc":   map[string]string{"en": "adds two numbers", "de": "addiert zwei Zahlen"},
				"args":   uint2,
				"result": map[string]any{"t": "uint"},
			},
			Handler: func(_ context.Context, r alligator.Request) (any, error) {
				return r.Args[0].(uint64) + r.Args[1].(uint64), nil
			},
		},
		{
			Name:     "div",
			ID:       9,
			Describe: map[string]any{"desc": "divides a by b", "args": uint2, "result": map[string]any{"t": "uint"}},
			Handler: func(_ context.Context, r alligator.Request) (any, error) {
				a, b := r.Args[0].(uint64), r.Args[1].(uint64)
				if b == 0 {
					// Own error codes start at 1000; the caller gets code and text.
					return nil, alligator.NewCallError(1000, "division by zero")
				}
				return a / b, nil
			},
		},
	}
}

func main() {
	config := "node.json"
	if len(os.Args) > 1 {
		config = os.Args[1]
	}
	n, err := alligator.RunNode(config, alligator.RunOptions{
		Methods: methods(),
		OnHandlerError: func(method string, err error) {
			log.Printf("handler %s: %v", method, err)
		},
	})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println("peer", n.Peer)
	for _, a := range n.Addresses {
		fmt.Println("listening on", a)
	}

	// Run until Ctrl+C, then close connections and listeners.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	<-ctx.Done()
	alligator.CloseNode(n)
}
```

### 4. Run it

The program prints its peer ID and addresses and runs until Ctrl+C.

Terminal 1:

```sh
go mod tidy
go run .
```

Output:

```text
peer <peer-id>
listening on 127.0.0.1:4100
```

### 5. Call the methods

In a second terminal in the same folder, through the local pipe or socket.

Terminal 2:

```sh
alligator node call add 2 3
alligator node call div 7 2
```

Output:

```text
5
3
```

### 6. Errors and their codes

1000 and up are your own codes. 400 comes from the schema, 404 means there is no such method.

<details>
<summary>Terms: Error code</summary>

- **Error code**: A number as in HTTP: 400 wrong arguments, 403 not allowed, 404 unknown method, 499 cancelled, 504 no answer in time. From 1000 on they are your own.

</details>

Terminal 2:

```sh
alligator node call div 1 0
alligator node call add 2 x
alligator node call mul 2 3
```

Output:

```text
error: div: 1000 division by zero
error: add: 400 args[1]: type
error: mul: 404 mul – the node does not offer this method (list with “node methods”)
```

### 7. Rename a method

Callers find a method by its name. If `add` is to be called `sum` from now on, it gets the new name and a new ID, and `RenamedFrom` offers it for a while under the old name and the old ID as well. Whoever still calls the old name notices nothing; the command, the app and the files of `alligator types` say what the method is called now. Nothing switches by itself: a right for the old name does not count for the new one, so allow both.

`main.go`:

```go
func methods() []alligator.ServiceMethod {
	all := []alligator.ServiceMethod{
		// sum, once add: Name "sum", ID 10
		// div as before
	}
	return append(all, alligator.RenamedFrom(all[0], "add", 8))
}
```

Terminal 2:

```sh
alligator node methods --own
alligator node call add 2 3
```

Output:

```text
add  call    [old, now sum] adds two numbers
div  call    divides a by b
sum  call    adds two numbers
3 functions and streams (whether you may call them is decided by the node)
5
add is old: use sum instead.
```

## Test it

### An automated test

Two nodes in one test, with fixed test keys and without node.json: a provider with your methods and a caller.

`main_test.go`:

```go
package main

import (
	"bytes"
	"context"
	"errors"
	"net"
	"testing"

	alligator "alligator.is/go"
)

// connect starts a provider with methods() on a free port and returns a connection
// to it. Two nodes in one test, with fixed test keys and without node.json.
func connect(t *testing.T) *alligator.RPCConn {
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	svc, err := alligator.NewService(methods())
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	providerSeed := bytes.Repeat([]byte{2}, 32)
	server := alligator.HandshakeConfig{Profile: alligator.ProfilePQ, AppKey: "test", Seed: providerSeed}
	go alligator.ServeListener(ctx, ln, svc, alligator.NodeConfig{Accept: alligator.AcceptConfig{Handshake: server}})

	provider, err := alligator.NewIdentity(providerSeed, alligator.ProfilePQ)
	if err != nil {
		t.Fatal(err)
	}
	cfg := alligator.HandshakeConfig{Profile: alligator.ProfilePQ, AppKey: "test", Seed: bytes.Repeat([]byte{1}, 32), Remote: provider.PeerID}
	sc, err := alligator.DialHello(ctx, "tcp", ln.Addr().String(), cfg, alligator.Hello{})
	if err != nil {
		t.Fatal(err)
	}
	conn := alligator.ServeRPC(sc, nil, alligator.RPCConfig{})
	t.Cleanup(func() { alligator.CloseRPC(conn) })
	return conn
}

// code returns the error code of a failed call, or 0.
func code(err error) uint64 {
	var ce *alligator.CallError
	if errors.As(err, &ce) {
		return ce.Code
	}
	return 0
}

func TestAdd(t *testing.T) {
	conn := connect(t)
	r, err := alligator.Call(context.Background(), conn, "add", 2, 3)
	if err != nil || r != uint64(5) {
		t.Fatalf("add(2, 3) = %v, %v", r, err)
	}
}

func TestErrors(t *testing.T) {
	conn := connect(t)
	ctx := context.Background()
	cases := []struct {
		method string
		args   []any
		code   uint64
	}{
		{"div", []any{1, 0}, 1000},  // own error of the handler
		{"add", []any{2, "x"}, 400}, // the schema rejects the text
		{"add", []any{2}, 400},      // an argument is missing
		{"mul", []any{2, 3}, 404},   // no such method
	}
	for _, c := range cases {
		_, err := alligator.Call(ctx, conn, c.method, c.args...)
		t.Logf("%s%v: %v", c.method, c.args, err)
		if code(err) != c.code {
			t.Errorf("%s%v: got %v, want code %d", c.method, c.args, err, c.code)
		}
	}
}
```

Terminal 2:

```sh
go test -v
```

Output:

```text
=== RUN   TestAdd
--- PASS: TestAdd (0.02s)
=== RUN   TestErrors
    main_test.go:77: div[1 0]: alligator: call ended with 1000: division by zero
    main_test.go:77: add[2 x]: alligator: call ended with 400: args[1]: type
    main_test.go:77: add[2]: alligator: call ended with 400: args[1]: missing
    main_test.go:77: mul[2 3]: alligator: call ended with 404: mul
--- PASS: TestErrors (0.01s)
PASS
ok  	example.com/adder	2.085s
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

- [SPEC 6. Call model: one primitive instead of four types](../../spec/SPEC.en.md#6-call-model-one-primitive-instead-of-four-types)
- [SPEC 6.2 Course of a call](../../spec/SPEC.en.md#62-course-of-a-call)
- [SPEC 7.3 Methoden ändern und umbenennen](../../spec/SPEC.md#73-methoden-ändern-und-umbenennen)
- In the repository: [`go/examples/streams/main.go`](../../go/examples/streams/main.go)
- In the repository: [`go/cmd/alligator-node/main.go`](../../go/cmd/alligator-node/main.go)

Previous tutorial: [Methods in Rust](methods-rust.md) · Next tutorial: [Methods in TypeScript](methods-typescript.md)

[All guides](README.md)
