<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/start.md)

# Erste Schritte

In wenigen Minuten zu deinem ersten Service: anlegen, starten, aufrufen und eine eigene Methode dazuschreiben. Die Sprache wählst du: Rust, Go oder TypeScript.

- Ein **Service** ist ein Programm, das Methoden anbietet, die andere aufrufen können.
- Ein **Netz** sind alle Services und Geräte, die miteinander reden können. Zum Entwickeln gibt es das Netz `dev`, das nur auf deinem Rechner läuft.
- Der **Root** ist der Hauptschlüssel eines Netzes. Er entscheidet, wer was aufrufen darf.

## 1. Alligator installieren

Du brauchst den Befehl `alligator`. Du installierst ihn mit Rust; er wird dabei übersetzt, das dauert ein paar Minuten:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.2
```

Schneller geht es mit [cargo-binstall](https://github.com/cargo-bins/cargo-binstall): Es holt den fertigen Befehl für Windows und Linux und übersetzt nur auf anderen Systemen:

Shell:

```sh
cargo binstall alligator-is-cli@2.0.0-alpha.2
```

Für Windows und Linux gibt es den Befehl auch fertig, ohne Rust: [Release auf GitHub](https://github.com/alligator-is/alligator/releases/tag/app/v0.2.0).

Alligator ist noch in Entwicklung, Fehler sind möglich. Das hier ist eine Alpha: Format und API dürfen sich noch ändern. Nimm deshalb für alle Knoten dieselbe Version.

Dazu kommt das Werkzeug deiner Sprache: Rust ab 1.101, Go ab 1.27 oder Node.js ab 26. Fehlt es, sagt dir der Befehl, wo du es bekommst.

## 2. Ein Projekt anlegen

Ein Projekt ist ein Ordner für alle deine Services. Der Befehl legt ihn an und fragt nach einer Passphrase:

Terminal 1:

```sh
alligator new project my-stack
cd my-stack
```

Die Passphrase schützt den Root deines Netzes `dev`. Er liegt nicht im Projekt, sondern im Ordner `.alligator` in deinem Benutzerordner; so gerät er nie in Git.

## 3. Einen Service anlegen

Unser Service heißt `greeter`. Wähle deine Sprache:

### Rust

Terminal 1:

```sh
alligator new service greeter --lang rust
```

Der Service kann schon drei Dinge: `greeter.hello` gibt eine Antwort, `greeter.count` schickt mehrere Zahlen nacheinander (ein Stream), und `greeter.play` meldet Bewegungen wie in einem Spiel, bei denen nur die neueste zählt. Alles steht in einer Datei:

`services/greeter/src/methods.rs`:

```rust
//! The methods of this service. Add your own here.

use alligator::admin_client::json_to_value;
use alligator::*;
use serde_json::json;
use std::time::Duration;

/// IDs are part of the protocol: 8 and up are yours, never give an old ID a new meaning.
pub fn methods() -> Vec<ServiceMethod> {
    let one = |t: &str| json!({"t": "tuple", "elems": [{"t": t}]});
    vec![
        // A call: one answer per call.
        ServiceMethod {
            name: "greeter.hello".into(),
            id: 8,
            // "desc": one text for all, or one per language; without a match the caller gets "en"
            describe: Some(json_to_value(&json!({
                "desc": {"en": "greets", "de": "begrüßt"},
                "args": one("str"),
                "result": {"t": "str"}
            }))),
            handler: handler(hello),
        },
        // A stream: many items, then a result.
        ServiceMethod {
            name: "greeter.count".into(),
            id: 9,
            describe: Some(json_to_value(&json!({
                "desc": "counts from 1 to n",
                "args": one("uint"),
                "item": {"t": "uint"},
                "result": {"t": "str"}
            }))),
            handler: stream_handler(KIND_OUTPUT, count),
        },
        // Fast: only the newest item counts, as with a movement. Over QUIC a lost one is not sent
        // again. What has to arrive belongs in the result, here the points.
        ServiceMethod {
            name: "greeter.play".into(),
            id: 10,
            describe: Some(json_to_value(&json!({
                "desc": "a ball moves n steps; the result is the points",
                "delivery": "fast",
                "args": one("uint"),
                "item": {"t": "tuple", "elems": [{"t": "uint"}, {"t": "uint"}]},
                "result": {"t": "uint"}
            }))),
            handler: stream_handler(KIND_OUTPUT, play),
        },
    ]
}

/// The node has already checked the arguments against `args`.
async fn hello(c: Call) -> Result<Value, CallError> {
    match &c.args[0] {
        Value::Text(name) => Ok(Value::Text(format!("Hello, {name}!"))),
        // own error codes start at 1000
        _ => Err(call_error(1000, Some("text only"))),
    }
}

async fn count(c: Call, _input: Input, output: Output) -> Result<Value, CallError> {
    let Value::Int(n) = c.args[0] else {
        return Err(call_error(1000, Some("number only")));
    };
    for i in 1..=n {
        output_send(&output, Value::Int(i)).await?;
    }
    Ok(Value::Text(format!("{n} counted")))
}

async fn play(c: Call, _input: Input, output: Output) -> Result<Value, CallError> {
    let Value::Int(n) = c.args[0] else {
        return Err(call_error(1000, Some("number only")));
    };
    for x in 1..=n {
        let position = vec![Value::Int(x), Value::Int(x % 5)];
        output_send(&output, Value::Array(position)).await?;
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    Ok(Value::Int(n * 10))
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
```

### Go

Terminal 1:

```sh
alligator new service greeter --lang go
```

Der Service kann schon drei Dinge: `greeter.hello` gibt eine Antwort, `greeter.count` schickt mehrere Zahlen nacheinander (ein Stream), und `greeter.play` meldet Bewegungen wie in einem Spiel, bei denen nur die neueste zählt. Alles steht in einer Datei:

`services/greeter/methods.go`:

```go
package main

import (
	"context"
	"fmt"
	"iter"
	"time"

	alligator "alligator.is/go"
)

type object = map[string]any

// one is the schema of exactly one argument of type t.
func one(t string) object {
	return object{"t": "tuple", "elems": []any{object{"t": t}}}
}

// methods are the methods of this service. Add your own here.
//
// IDs are part of the protocol: 8 and up are yours, never give an old ID a new meaning.
// The node checks every call against "args" before the handler runs.
func methods() []alligator.ServiceMethod {
	return []alligator.ServiceMethod{
		{
			// A call: one answer per call.
			Name: "greeter.hello",
			ID:   8,
			Describe: object{
				// one text for all, or one per language; without a match the caller gets "en"
				"desc":   object{"en": "greets", "de": "begrüßt"},
				"args":   one("str"),
				"result": object{"t": "str"},
			},
			Handler: hello,
		},
		{
			// A stream: many items, then a result.
			Name:     "greeter.count",
			ID:       9,
			Kind:     alligator.KindOutput,
			Describe: object{"desc": "counts from 1 to n", "args": one("uint"), "item": object{"t": "uint"}, "result": object{"t": "str"}},
			Stream:   count,
		},
		{
			// Fast: only the newest item counts, as with a movement. Over QUIC a lost one is not sent
			// again. What has to arrive belongs in the result, here the points.
			Name: "greeter.play",
			ID:   10,
			Kind: alligator.KindOutput,
			Describe: object{
				"desc":     "a ball moves n steps; the result is the points",
				"delivery": "fast",
				"args":     one("uint"),
				"item":     object{"t": "tuple", "elems": []any{object{"t": "uint"}, object{"t": "uint"}}},
				"result":   object{"t": "uint"},
			},
			Stream: play,
		},
	}
}

func hello(_ context.Context, r alligator.Request) (any, error) {
	return fmt.Sprintf("Hello, %s!", r.Args[0]), nil
}

func count(_ context.Context, r alligator.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
	n := r.Args[0].(uint64)
	for i := uint64(1); i <= n; i++ {
		if err := out(i); err != nil {
			return nil, err
		}
	}
	return fmt.Sprintf("%d counted", n), nil
}

func play(_ context.Context, r alligator.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
	n := r.Args[0].(uint64)
	for x := uint64(1); x <= n; x++ {
		if err := out([]any{x, x % 5}); err != nil {
			return nil, err
		}
		time.Sleep(20 * time.Millisecond)
	}
	return n * 10, nil
}
```

### TypeScript

Terminal 1:

```sh
alligator new service greeter --lang ts
```

Der Service kann schon drei Dinge: `greeter.hello` gibt eine Antwort, `greeter.count` schickt mehrere Zahlen nacheinander (ein Stream), und `greeter.play` meldet Bewegungen wie in einem Spiel, bei denen nur die neueste zählt. Alles steht in einer Datei:

`services/greeter/methods.ts`:

```ts
// The methods of this service. Add your own here.
import { setTimeout as sleep } from "node:timers/promises"
import { KIND, type ServiceMethod } from "alligator"

// IDs are part of the protocol: 8 and up are yours, never give an old ID a new meaning.
// The node checks every call against `args` before the handler runs.
export const methods: ServiceMethod[] = [
	{
		// A call: one answer per call.
		name: "greeter.hello",
		id: 8,
		describe: {
			// one text for all, or one per language; without a match the caller gets "en"
			desc: { en: "greets", de: "begrüßt" },
			args: { t: "tuple", elems: [{ t: "str" }] },
			result: { t: "str" },
		},
		handler: (c) => `Hello, ${c.args[0]}!`,
	},
	{
		// A stream: many items, then a result.
		name: "greeter.count",
		id: 9,
		kind: KIND.output,
		describe: {
			desc: "counts from 1 to n",
			args: { t: "tuple", elems: [{ t: "uint" }] },
			item: { t: "uint" },
			result: { t: "str" },
		},
		stream: async (c, _input, output) => {
			const n = Number(c.args[0])
			for (let i = 1; i <= n; i++) await output(i)
			return `${n} counted`
		},
	},
	{
		// Fast: only the newest item counts, as with a movement. Over QUIC (Rust, Go) a lost one is not
		// sent again. What has to arrive belongs in the result, here the points.
		name: "greeter.play",
		id: 10,
		kind: KIND.output,
		describe: {
			desc: "a ball moves n steps; the result is the points",
			delivery: "fast",
			args: { t: "tuple", elems: [{ t: "uint" }] },
			item: { t: "tuple", elems: [{ t: "uint" }, { t: "uint" }] },
			result: { t: "uint" },
		},
		stream: async (c, _input, output) => {
			const n = Number(c.args[0])
			for (let x = 1; x <= n; x++) {
				await output([x, x % 5])
				await sleep(20)
			}
			return n * 10
		},
	},
]
```

### Ordner

Dein Code und die Einstellungen liegen getrennt. So läuft derselbe Code später auch in einem anderen Netz, zum Beispiel auf deinem Server:

Ordner:

```text
my-stack/
  services/
    greeter/              your code, tests and a Dockerfile
  networks/
    dev/                  the network on this computer
      greeter/
        node.json         settings of the service, e.g. its port
        access.datalog    who may call what
```

## 4. Starten

Dieser Befehl baut und startet alle Services des Projekts. Er läuft weiter, bis du Strg+C drückst:

Terminal 1:

```sh
alligator dev
```

Ausgabe:

```text
greeter | building …
greeter | New key created, this node has a new peer ID.
greeter | Node bqgamaa… is running. Stop it with Ctrl+C.
greeter | Listening on 127.0.0.1:4100
greeter | Listening on 127.0.0.1:4100 (QUIC)
```

Beim ersten Start legt der Service seinen eigenen Schlüssel an (`node.seed`). Daraus entsteht seine Peer-ID, also sein Name im Netz. Der Schlüssel ist geheim; die `.gitignore` des Projekts hält ihn aus Git heraus. Der erste Bau mit Rust dauert ein paar Minuten, danach geht es schnell. In Rust und Go ist der Service auch über QUIC erreichbar, auf dem UDP-Port mit derselben Nummer; Node.js kann das nicht, dort fehlt die letzte Zeile.

## 5. Aufrufen

Öffne ein zweites Terminal im Ordner `my-stack`. `--node` sagt, welchen Service du meinst:

Terminal 2:

```sh
alligator node call greeter.hello Anna --node networks/dev/greeter
alligator node call greeter.count 3 --node networks/dev/greeter
```

Ausgabe:

```text
"Hello, Anna!"
1
2
3
"3 counted"
```

`--node` musst du nicht jedes Mal tippen: `node connect` merkt sich den Service für diesen Ordner, in der Datei `admin.target.json`. Es ist immer nur einer; für einen anderen gibst du weiter `--node` an oder verbindest dich neu.

Terminal 2:

```sh
alligator node connect networks/dev/greeter
alligator node call greeter.count 3
```

Passt ein Argument nicht, lehnt der Service den Aufruf ab, bevor dein Code läuft. Hier ist `x` keine Zahl:

Terminal 2:

```sh
alligator node call greeter.count x --node networks/dev/greeter
```

Ausgabe:

```text
error: greeter.count: 400 args[0]: type
```

### Oder mit der Desktop-App

Die App gibt es für Windows und Linux: [Release auf GitHub](https://github.com/alligator-is/alligator/releases/tag/app/v0.2.0). Damit geht es so:

1. Im Arbeitsbereich „Knoten“ auf „Gerät verbinden“ klicken.
2. Bei „Oder ein Knoten auf diesem Computer (node.json)“ die Datei `networks/dev/greeter/node.json` wählen und „Verbinden“ klicken.
3. Den Knoten in der Liste wählen, unter „Methoden“ auf `greeter.hello` klicken, einen Namen eintragen und „Ausprobieren“ klicken.

## 6. Eine eigene Methode dazuschreiben

Füge diesen Eintrag am Ende der Liste ein, nach `greeter.play`:

`services/greeter/src/methods.rs`:

```rust
        ServiceMethod {
            name: "greeter.add".into(),
            id: 11,
            describe: Some(json_to_value(&json!({
                "desc": "adds two numbers",
                "args": {"t": "tuple", "elems": [{"t": "uint"}, {"t": "uint"}]},
                "result": {"t": "uint"}
            }))),
            handler: handler(async |c: Call| match (&c.args[0], &c.args[1]) {
                (Value::Int(a), Value::Int(b)) => Ok(Value::Int(a + b)),
                _ => Err(call_error(1000, Some("numbers only"))),
            }),
        },
```

`services/greeter/methods.go`:

```go
		{
			Name: "greeter.add",
			ID:   11,
			Describe: object{
				"desc":   "adds two numbers",
				"args":   object{"t": "tuple", "elems": []any{object{"t": "uint"}, object{"t": "uint"}}},
				"result": object{"t": "uint"},
			},
			Handler: func(_ context.Context, r alligator.Request) (any, error) {
				return r.Args[0].(uint64) + r.Args[1].(uint64), nil
			},
		},
```

`services/greeter/methods.ts`:

```ts
	{
		name: "greeter.add",
		id: 11,
		describe: {
			desc: "adds two numbers",
			args: { t: "tuple", elems: [{ t: "uint" }, { t: "uint" }] },
			result: { t: "uint" },
		},
		handler: (c) => Number(c.args[0]) + Number(c.args[1]),
	},
```

Speichern genügt: `alligator dev` baut den Service neu und startet ihn. Baut er nicht, siehst du den Fehler, und die vorige Fassung läuft weiter.

Terminal 1:

```text
greeter | changed, building again …
greeter | Node bqgamaa… is running. Stop it with Ctrl+C.
```

Terminal 2:

```sh
alligator node call greeter.add 2 3 --node networks/dev/greeter
```

Ausgabe:

```text
5
```

Jede Methode hat einen Namen und eine Nummer (`id`). Über die Leitung geht nur die kurze Nummer, das spart Daten. Beide dürfen in einem Service nur einmal vorkommen, deine Nummern beginnen bei 8; 0 bis 7 gehören Alligator selbst, etwa für das Vorlegen von Rechten und Einladungen. Gib eine alte Nummer nie einer anderen Methode. In einem anderen Service darfst du dieselben Nummern wieder verwenden.

## 7. Testen

Der Service bringt Tests mit. Sie starten ihn mit Testschlüsseln im selben Prozess und rufen seine Methoden auf, ohne Netz:

Rust, Terminal 2:

```sh
cd services/greeter
cargo test
```

Go, Terminal 2:

```sh
cd services/greeter
go test
```

TypeScript, Terminal 2:

```sh
cd services/greeter
npm test
```

## Wie geht es weiter?

- [Mehrere Services in einem Projekt](several-services.md): einen Service einen anderen aufrufen lassen.
- [Ein Service in Docker](docker.md): den Service als Container bauen und auf einem Server betreiben.
- [Mehrere Instanzen in Kubernetes](kubernetes.md): mehrere Instanzen hinter einer Adresse.
- [Einladungen](invitations.md): jemand anderem erlauben, deinen Service aufzurufen.
- [Lastverteilung](load-balancing.md): Aufrufe auf mehrere Knoten verteilen.
- Ein Beispiel mit allen fünf Arten von Methoden, auch mit Streams in beide Richtungen: [Rust](../../rust/examples/streams.rs), [Go](../../go/examples/streams/main.go), [TypeScript](../../js/examples/streams.ts).
- API-Referenz: [Rust](../../rust/README.md), [Go](../../go), [TypeScript](../../js/README.md)

[Alle Anleitungen](README.md)
