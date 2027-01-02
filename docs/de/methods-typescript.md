<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/methods-typescript.md)

# Methoden in TypeScript

Methoden sind einfache Funktionen mit einem Namen, einer Nummer und einer Beschreibung ihrer Argumente. `alligator new service` schreibt ein Programm, das einen Knoten mit deinen Methoden startet; Node.js führt die TypeScript-Dateien direkt aus, ein Build-Schritt ist nicht nötig.

<details>
<summary>Begriffe: Methode, Schema</summary>

- **Methode**: Eine Funktion, die ein Knoten über das Netz anbietet, mit einem Namen wie `admin.status` oder `greeter.hello`. Wer sie aufrufen darf, entscheiden Tokens.
- **Schema**: Die Beschreibung der Argumente und des Ergebnisses einer Methode. Der Knoten prüft jeden Aufruf daran und lehnt falsche mit 400 ab, bevor dein Code läuft.

</details>

**Am Ende hast du:** Einen Service in TypeScript mit einer Methode und einem Stream, den du von der Kommandozeile aufrufst und mit einem automatischen Test prüfst.

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
Befehl alligator            Dein Service
│── CALL echo ["hello"] ───▶│
│◀── DONE "hello" ──────────│  (ein Aufruf, eine Antwort)
│── CALL count [5] ────────▶│
│◀── ITEM 1 … ITEM 5 ───────│  (eine Source: Items …)
│◀── DONE "5 counted" ──────│  (… dann das Ergebnis)
│── CALL echo [42] ────────▶│
│◀── ERROR 400 ─────────────│  (passt nicht zum Schema: Dein Code läuft gar nicht erst)
```

## Was du brauchst

- Den Befehl `alligator`.
- Node.js 26 oder neuer und die TypeScript-Bibliothek.

Den Befehl `alligator`. Du installierst ihn mit Rust, das dauert ein paar Minuten:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.6
```

Node.js 26 oder neuer.

**Gut zu wissen:**

- Jeder Block sagt, in welchem Terminal er läuft: Terminal 1 führt meist den Knoten aus, Terminal 2 spricht mit ihm. Blöcke „Ausgabe“ zeigen, was erscheinen sollte; die tippst du nicht ab.
- Wo `<peer-id>` oder `…` steht, setzt du deine Werte ein: Peer-IDs, Tickets und Tokens sind auf deinem Rechner andere.
- Unter Windows nimmst du PowerShell. In Git Bash zuerst `export MSYS_NO_PATHCONV=1`, sonst macht es aus Adressen wie `/ip4/…` Dateipfade.
- `root init` fragt nach einer Passphrase, die den Root-Schlüssel verschlüsselt; Skripte setzen sie in `ALLIGATOR_PASSPHRASE`.
- Der Befehl antwortet auf deutschen Systemen deutsch, sonst englisch. Die Ausgaben hier sind englisch; mit `--lang en` oder `ALLIGATOR_LANG=en` bekommst du dieselben (Rückfragen beantwortest du dann mit `y` statt `j`).

## Schritt für Schritt

### 1. Einen Service anlegen

Im Ordner `my-node` liegen jetzt das Programm (`main.ts`), seine Methoden (`methods.ts`), ein Test und in `node/` die Einstellungen des Knotens: Port und Rechte.

<details>
<summary>Begriffe: Service, Knoten</summary>

- **Service**: Dein Programm, angelegt mit `alligator new service`: Es startet einen Knoten mit deinen Methoden. Seine Einstellungen liegen in einem eigenen Ordner.
- **Knoten**: Ein Programm, das Methoden anbietet und Aufrufe annimmt: auf deinem Rechner, einem Server oder einem anderen Gerät. Jeder Knoten hat einen eigenen geheimen Schlüssel (`node.seed`).

</details>

Terminal 1:

```sh
alligator new service my-node --lang ts
```

Ausgabe:

```text
Service my-node created (TypeScript): my-node
settings: my-node/node

Build and start, again after each change:
  alligator dev my-node
…
```

### 2. Die Methoden schreiben

Ersetze den Inhalt von `methods.ts`. `echo` ist ein Aufruf: eine Antwort je Aufruf. `count` ist eine Source: Sie sendet Items und dann ein Ergebnis. Die IDs 0 bis 7 gehören dem Protokoll. `describe` nennt Aufrufern Argumente und Ergebnis; der Knoten prüft jeden Aufruf daran, bevor dein Handler läuft. `desc` ist ein Text oder einer je Sprache: Wer die Methoden ansieht, bekommt den in seiner Sprache, sonst den englischen.

<details>
<summary>Begriffe: Stream</summary>

- **Stream**: Ein Aufruf, bei dem zwischen Anfrage und Ergebnis Items fließen: vom Knoten zu dir (Source), von dir zum Knoten (Sink) oder in beide Richtungen (Duplex).

</details>

`my-node/methods.ts`:

```ts
// The methods of this service; main.ts starts a node with them.
import { KIND, type ServiceMethod } from "alligator"

export const methods: ServiceMethod[] = [
	{
		// A call: one answer per call.
		name: "echo",
		id: 8, // 0–7 belong to the protocol; your own methods start at 8
		describe: {
			desc: { en: "returns the text it gets", de: "gibt den Text zurück" },
			args: { t: "tuple", elems: [{ t: "str" }] },
			result: { t: "str" },
		},
		handler: (c) => c.args[0],
	},
	{
		// A source stream: many items, then one result.
		name: "count",
		id: 9,
		kind: KIND.output,
		describe: {
			desc: "counts from 1 to n, one item every 200 ms",
			args: { t: "tuple", elems: [{ t: "uint", max: 100 }] },
			item: { t: "uint" },
			result: { t: "str" },
		},
		stream: async (c, _input, output, signal) => {
			const n = Number(c.args[0])
			for (let i = 1; i <= n && !signal.aborted; i++) {
				await output(i)
				await new Promise((r) => setTimeout(r, 200))
			}
			return `${n} counted`
		},
	},
]
```

### 3. Den Service starten

`alligator dev` holt die Pakete, startet den Service und startet ihn nach jeder Änderung neu. Der Knoten bietet jetzt zwei eigene Methoden an.

Terminal 1:

```sh
cd my-node
alligator dev
```

Ausgabe:

```text
1 service(s): building and starting, again after each change. Stop with Ctrl+C.
my-node | building (TypeScript) …
my-node | npm install …
my-node | New key created, this node has a new peer ID.
my-node | Node <peer-id> is running. Stop it with Ctrl+C.
my-node | Listening on 0.0.0.0:4100
```

### 4. Die Methoden ansehen

In einem zweiten Terminal im selben Ordner. `node connect` merkt sich den Knoten für diesen Ordner. `--schema` zeigt auch Argumente und Ergebnisse.

Terminal 2:

```sh
cd my-node
alligator node connect node
alligator node methods
```

Ausgabe:

```text
connected (local), target saved: …/my-node/admin.target.json
…
count                  source  counts from 1 to n, one item every 200 ms
echo                   call    returns the text it gets
…
40 functions and streams (whether you may call them is decided by the node)
```

### 5. Sie aufrufen

Argumente sind JSON, wo es geht, sonst Text. Eine Source gibt ihre Items zeilenweise aus, dann ihr Ergebnis. Andere Peers rufen genauso über das Netz mit einem Token auf: siehe den ersten Knoten.

Terminal 2:

```sh
alligator node call echo hello
alligator node call count 5
```

Ausgabe:

```text
"hello"
1
2
3
4
5
"5 counted"
```

### 6. Eine Methode umbenennen

Aufrufer finden eine Methode über ihren Namen. Soll `echo` jetzt `say` heißen, bekommt sie den neuen Namen und eine neue ID, und `renamedFrom` bietet sie eine Zeit lang auch unter dem alten Namen und der alten ID an. Wer noch den alten Namen aufruft, merkt nichts; der Befehl, die App und die Dateien von `alligator types` sagen, wie die Methode jetzt heißt. Nichts wechselt von selbst: Ein Recht für den alten Namen gilt nicht für den neuen, also erlaube beide.

`my-node/methods.ts`:

```ts
import { KIND, renamedFrom, type ServiceMethod } from "alligator"

export const methods: ServiceMethod[] = [
	// say, once echo: name "say", id 10
	// count as before
]
methods.push(renamedFrom(methods[0]!, "echo", 8))
```

Terminal 2:

```sh
alligator node methods --own
alligator node call echo hello
```

Ausgabe:

```text
count  source  counts from 1 to n, one item every 200 ms
echo   call    [old, now say] returns the text it gets
say    call    returns the text it gets
3 functions and streams (whether you may call them is decided by the node)
"hello"
echo is old: use say instead.
```

## Ausprobieren

### Falsche Argumente werden abgelehnt

`42` ist eine Zahl, kein Text, und `count` erlaubt höchstens 100: Der Knoten antwortet mit `400`, bevor der Handler läuft.

<details>
<summary>Begriffe: Fehlercode</summary>

- **Fehlercode**: Eine Zahl wie bei HTTP: 400 falsche Argumente, 403 nicht erlaubt, 404 unbekannte Methode, 499 abgebrochen, 504 keine Antwort in der Zeit. Ab 1000 sind es deine eigenen.

</details>

Terminal 2:

```sh
alligator node call echo 42
alligator node call count 1000
```

Ausgabe:

```text
error: echo: 400 args[0]: type
error: count: 400 args[0]: max
```

### Ein automatischer Test

Ersetze auch den Inhalt von `methods.test.ts`. Der Test startet einen Knoten mit deinen Methoden und einen Aufrufer in einem Prozess, mit festen Testschlüsseln, und ruft sie über 127.0.0.1 auf.

`my-node/methods.test.ts`:

```ts
// Tests for methods.ts: node --test
// A provider with these methods and a caller run in this process and talk over 127.0.0.1.
import assert from "node:assert/strict"
import type { AddressInfo } from "node:net"
import { after, before, test } from "node:test"
import { call, closeRpc, connectHello, createIdentity, createService, serveNode, serveRpc, source, type RpcConn } from "alligator"
import { methods } from "./methods.ts"

// Fixed test keys, only for this test.
const seed = (b: number) => new Uint8Array(32).fill(b)
const appKey = "test"
const server = serveNode(createService(methods), {
	accept: { handshake: { profile: "pq", appKey, seed: seed(2) } },
	onConn: (c) => conns.push(c),
})
const conns: RpcConn[] = []
let conn: RpcConn

before(async () => {
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
	const { port } = server.address() as AddressInfo
	const remote = createIdentity(seed(2), "pq").peerId
	const sc = await connectHello({ host: "127.0.0.1", port }, { profile: "pq", appKey, seed: seed(1), remote }, { features: 0n, tokenRefs: [] })
	conn = serveRpc(sc, undefined)
})

after(() => {
	closeRpc(conn)
	for (const c of conns) closeRpc(c)
	server.close()
})

test("echo returns its argument", async () => {
	assert.equal(await call(conn, "echo", ["hello"]), "hello")
})

test("count sends 1 to n, then its result", async () => {
	const s = source(conn, "count", [3])
	const items = []
	for await (const v of s) items.push(v)
	assert.deepEqual(items, [1, 2, 3])
	assert.equal(await s.result, "3 counted")
})

test("the schema refuses a number for echo", async () => {
	await assert.rejects(call(conn, "echo", [42]), (e: { callCode?: number }) => e.callCode === 400)
})
```

Terminal 2:

```sh
npm test
```

Ausgabe:

```text
✔ echo returns its argument
✔ count sends 1 to n, then its result
✔ the schema refuses a number for echo
ℹ tests 3
ℹ pass 3
ℹ fail 0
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
- [SPEC 7.2 Beschreibungen und Argument-Schemas](../../spec/SPEC.md#72-beschreibungen-und-argument-schemas)
- [SPEC 7.3 Methoden ändern und umbenennen](../../spec/SPEC.md#73-methoden-ändern-und-umbenennen)
- Im Repository: [`cli/templates/ts/main.ts`](../../cli/templates/ts/main.ts)
- Im Repository: [`js/examples/streams.ts`](../../js/examples/streams.ts)

Vorherige Anleitung: [Methoden in Go](methods-go.md) · Nächste Anleitung: [Streams](streams.md)

[Alle Anleitungen](README.md)
