<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/methods-go.md)

# Methoden in Go

In Go ist dein Programm der Knoten: Es lädt node.json und bietet eine Liste von Methoden an, jede ein Handler, der einen Context und die Anfrage bekommt.

<details>
<summary>Begriffe: Knoten, Methode</summary>

- **Knoten**: Ein Programm, das Methoden anbietet und Aufrufe annimmt: auf deinem Rechner, einem Server oder einem anderen Gerät. Jeder Knoten hat einen eigenen geheimen Schlüssel (`node.seed`).
- **Methode**: Eine Funktion, die ein Knoten über das Netz anbietet, mit einem Namen wie `admin.status` oder `greeter.hello`. Wer sie aufrufen darf, entscheiden Tokens.

</details>

**Am Ende hast du:** Ein Go-Programm, das als Knoten zwei Methoden mit eigenem Fehlercode anbietet, aufgerufen von der Kommandozeile und geprüft mit `go test`.

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
Befehl alligator          Dein Go-Programm
│── CALL add [2, 3] ─────▶│
│◀── DONE 5 ──────────────│
│── CALL div [1, 0] ─────▶│
│◀── ERROR 1000 ──────────│  (dein eigener Fehlercode)
│── CALL add [2, "x"] ───▶│
│◀── ERROR 400 ───────────│  (vom Schema, bevor dein Handler läuft)
```

## Was du brauchst

- Den Befehl `alligator`.
- Go 1.27 oder neuer.

Den Befehl `alligator`. Du installierst ihn mit Rust, das dauert ein paar Minuten:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.3
```

Go 1.27 oder neuer.

**Gut zu wissen:**

- Jeder Block sagt, in welchem Terminal er läuft: Terminal 1 führt meist den Knoten aus, Terminal 2 spricht mit ihm. Blöcke „Ausgabe“ zeigen, was erscheinen sollte; die tippst du nicht ab.
- Wo `<peer-id>` oder `…` steht, setzt du deine Werte ein: Peer-IDs, Tickets und Tokens sind auf deinem Rechner andere.
- Unter Windows nimmst du PowerShell. In Git Bash zuerst `export MSYS_NO_PATHCONV=1`, sonst macht es aus Adressen wie `/ip4/…` Dateipfade.
- `root init` fragt nach einer Passphrase, die den Root-Schlüssel verschlüsselt; Skripte setzen sie in `ALLIGATOR_PASSPHRASE`.
- Der Befehl antwortet auf deutschen Systemen deutsch, sonst englisch. Die Ausgaben hier sind englisch; mit `--lang en` oder `ALLIGATOR_LANG=en` bekommst du dieselben (Rückfragen beantwortest du dann mit `y` statt `j`).

## Schritt für Schritt

### 1. Ein Projekt anlegen

`go get alligator.is/go` fügt die Bibliothek hinzu (Paket `alligator`).

Terminal 1:

```sh
mkdir adder
cd adder
go mod init example.com/adder
go get alligator.is/go
```

Ausgabe:

```text
go: creating new go.mod: module example.com/adder
go: added alligator.is/go v0.0.0-…
…
```

### 2. Einen Root und einen Knoten anlegen

Wie beim ersten Knoten: ein Root und ein Knoten, der ihm vertraut.

<details>
<summary>Begriffe: Root</summary>

- **Root**: Dein Hauptschlüssel, verschlüsselt mit einer Passphrase. Er unterschreibt Tokens, und Knoten, die ihm vertrauen, nehmen sie an. Er bleibt bei dir und muss nie auf einen Server.

</details>

Terminal 1:

```sh
alligator root init --file my-net.root
alligator node init --listen /ip4/127.0.0.1/tcp/4100 --root my-net.root.id
```

Ausgabe:

```text
root created (profile pq): …/my-net.root
bq…
node created in … (never check in node.seed and app.key)
This made a new network, its appKey is in …/app.key. …
config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100
```

### 3. Das Programm schreiben

`add` und `div` nehmen zwei vorzeichenlose Zahlen; mit dem Schema in `Describe` lehnt der Knoten alles andere ab, bevor der Handler läuft. `div` gibt einen eigenen Fehler mit Code 1000 zurück. `RunNode` startet den Knoten aus node.json mit deinen Methoden. `desc` ist ein Text oder einer je Sprache: Wer die Methoden ansieht, bekommt den in seiner Sprache, sonst den englischen.

<details>
<summary>Begriffe: Schema</summary>

- **Schema**: Die Beschreibung der Argumente und des Ergebnisses einer Methode. Der Knoten prüft jeden Aufruf daran und lehnt falsche mit 400 ab, bevor dein Code läuft.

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

### 4. Es starten

Das Programm zeigt seine Peer-ID und Adressen und läuft bis Strg+C.

Terminal 1:

```sh
go mod tidy
go run .
```

Ausgabe:

```text
peer <peer-id>
listening on 127.0.0.1:4100
```

### 5. Die Methoden aufrufen

In einem zweiten Terminal im selben Ordner, über die lokale Pipe bzw. den Socket.

Terminal 2:

```sh
alligator node call add 2 3
alligator node call div 7 2
```

Ausgabe:

```text
5
3
```

### 6. Fehler und ihre Codes

Ab 1000 sind es deine eigenen Codes. 400 kommt vom Schema, 404 heißt: Diese Methode gibt es nicht.

<details>
<summary>Begriffe: Fehlercode</summary>

- **Fehlercode**: Eine Zahl wie bei HTTP: 400 falsche Argumente, 403 nicht erlaubt, 404 unbekannte Methode, 499 abgebrochen, 504 keine Antwort in der Zeit. Ab 1000 sind es deine eigenen.

</details>

Terminal 2:

```sh
alligator node call div 1 0
alligator node call add 2 x
alligator node call mul 2 3
```

Ausgabe:

```text
error: div: 1000 division by zero
error: add: 400 args[1]: type
error: mul: 404 mul – the node does not offer this method (list with “node methods”)
```

### 7. Eine Methode umbenennen

Aufrufer finden eine Methode über ihren Namen. Soll `add` jetzt `sum` heißen, bekommt sie den neuen Namen und eine neue ID, und `RenamedFrom` bietet sie eine Zeit lang auch unter dem alten Namen und der alten ID an. Wer noch den alten Namen aufruft, merkt nichts; der Befehl, die App und die Dateien von `alligator types` sagen, wie die Methode jetzt heißt. Nichts wechselt von selbst: Ein Recht für den alten Namen gilt nicht für den neuen, also erlaube beide.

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

Ausgabe:

```text
add  call    [old, now sum] adds two numbers
div  call    divides a by b
sum  call    adds two numbers
3 functions and streams (whether you may call them is decided by the node)
5
add is old: use sum instead.
```

## Ausprobieren

### Ein automatischer Test

Zwei Knoten in einem Test, mit festen Testschlüsseln und ohne node.json: ein Anbieter mit deinen Methoden und ein Aufrufer.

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

Ausgabe:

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

## Beenden und aufräumen

Drücke Strg+C in jedem Terminal, in dem ein Knoten läuft. Die Ordner enthalten Geheimnisse: `node.seed`, `app.key`, `*.root`, `admin.seed` und die Token-Dateien, dazu neben jeder node.json die Ordner, die der Knoten anlegt (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Checke sie nie ein; eine `.gitignore` für das Projekt:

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

## Weiterlesen

- [SPEC 6. Aufrufmodell: ein Grundelement statt vier Typen](../../spec/SPEC.md#6-aufrufmodell-ein-grundelement-statt-vier-typen)
- [SPEC 6.2 Ablauf eines Aufrufs](../../spec/SPEC.md#62-ablauf-eines-aufrufs)
- [SPEC 7.3 Methoden ändern und umbenennen](../../spec/SPEC.md#73-methoden-ändern-und-umbenennen)
- Im Repository: [`go/examples/streams/main.go`](../../go/examples/streams/main.go)
- Im Repository: [`go/cmd/alligator-node/main.go`](../../go/cmd/alligator-node/main.go)

Vorherige Anleitung: [Methoden in Rust](methods-rust.md) · Nächste Anleitung: [Methoden in TypeScript](methods-typescript.md)

[Alle Anleitungen](README.md)
