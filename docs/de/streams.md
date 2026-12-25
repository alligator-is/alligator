<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/streams.md)

# Streams

Jeder Aufruf hat Argumente und ein Ergebnis. Ein Stream schickt dazwischen Items: vom Knoten zu dir, von dir zum Knoten oder in beide Richtungen. Credits sorgen dafür, dass ein schneller Sender einen langsamen Empfänger nicht überflutet; jeder Aufruf lässt sich abbrechen und hat ein Zeitlimit.

<details>
<summary>Begriffe: Stream</summary>

- **Stream**: Ein Aufruf, bei dem zwischen Anfrage und Ergebnis Items fließen: vom Knoten zu dir (Source), von dir zum Knoten (Sink) oder in beide Richtungen (Duplex).

</details>

**Am Ende hast du:** Je eine Methode jeder Art (Aufruf, Notify, Source, Sink, Duplex) und ein Gefühl dafür, wie Abbruch, Zeitlimit und Credits wirken.

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
Befehl alligator                           Dein Service
│── NOTIFY log ["hello without reply"] ───▶│  (Notify: keine Antwort)
│── CALL count [5] ───────────────────────▶│
│◀── ITEM 1 … ITEM 5 ──────────────────────│  (Source: Der Knoten sendet …)
│◀── DONE "5 counted" ─────────────────────│  (… dann das Ergebnis)
│── CALL sum ─────────────────────────────▶│
│── ITEM 1 … ITEM 100 ────────────────────▶│  (Sink: Du sendest …)
│◀── DONE 5050 ────────────────────────────│  (… der Knoten antwortet am Ende)
│── CALL upper ───────────────────────────▶│
│── ITEM "core" ──────────────────────────▶│  (Duplex: Beide senden)
│◀── ITEM "CORE" ──────────────────────────│
│── ERROR 499 ────────────────────────────▶│  (Strg+C bricht den Aufruf ab)
```

## Was du brauchst

- Den Befehl `alligator`.
- Node.js 24.12 oder neuer und die TypeScript-Bibliothek.

Den Befehl `alligator`. Vor der ersten Veröffentlichung baust du ihn aus dem Repository (braucht Rust und dauert ein paar Minuten):

Shell:

```sh
cargo install --git https://github.com/alligator-is/alligator alligator-is-cli
```

Node.js 24.12 oder neuer. Bis zur ersten Veröffentlichung nimmt `alligator new service --lang ts` die Bibliothek aus dem Repository: einmal klonen, bauen (`npm run build`, nach jedem `git pull` wieder) und den Ordner des Klons mit `--lib` angeben, zum Beispiel `--lib /path/to/alligator`:

Shell:

```sh
git clone https://github.com/alligator-is/alligator.git
cd alligator/js
npm ci
npm run build
```

**Gut zu wissen:**

- Jeder Block sagt, in welchem Terminal er läuft: Terminal 1 führt meist den Knoten aus, Terminal 2 spricht mit ihm. Blöcke „Ausgabe“ zeigen, was erscheinen sollte; die tippst du nicht ab.
- Wo `<peer-id>` oder `…` steht, setzt du deine Werte ein: Peer-IDs, Tickets und Tokens sind auf deinem Rechner andere.
- Unter Windows nimmst du PowerShell. In Git Bash zuerst `export MSYS_NO_PATHCONV=1`, sonst macht es aus Adressen wie `/ip4/…` Dateipfade.
- `root init` fragt nach einer Passphrase, die den Root-Schlüssel verschlüsselt; Skripte setzen sie in `ALLIGATOR_PASSPHRASE`.
- Der Befehl antwortet auf deutschen Systemen deutsch, sonst englisch. Die Ausgaben hier sind englisch; mit `--lang en` oder `ALLIGATOR_LANG=en` bekommst du dieselben (Rückfragen beantwortest du dann mit `y` statt `j`).

## Schritt für Schritt

### 1. Das Beispiel des Repositorys ausführen

Ein Programm mit Anbieter und Aufrufer, das alle fünf Arten nutzt. Dasselbe Beispiel gibt es in Go (`go run ./examples/streams` im Ordner `go`) und Rust (`cargo run --example streams`).

Terminal 1:

```sh
cd /path/to/alligator/js
node examples/streams.ts
```

Ausgabe:

```text
call add(2, 3) = 5
  log: Hello without reply
source count(5): 1 2 3 4 5 → 5 counted
sink sum(1..100) = 5050
duplex upper: ALLIGATOR
duplex upper: CORE
duplex upper: V2
duplex result: 3
after cancel: add(1, 1) = 2
wrong kind: call ended with 400: count is source, not call
```

### 2. Einen Service anlegen

Wie bei den Methoden in TypeScript.

<details>
<summary>Begriffe: Service</summary>

- **Service**: Dein Programm, angelegt mit `alligator new service`: Es startet einen Knoten mit deinen Methoden. Seine Einstellungen liegen in einem eigenen Ordner.

</details>

Terminal 1:

```sh
alligator new service streams --lang ts   # before the first release also: --lib /path/to/alligator
```

Ausgabe:

```text
Service streams created (TypeScript): streams
settings: streams/node

Build and start, again after each change:
  alligator dev streams
…
```

### 3. Je eine Methode jeder Art schreiben

Ersetze den Inhalt von `methods.ts`; der Test in `methods.test.ts` gehört zu den alten Methoden, lösche ihn. `kind` sagt, was fließt: ein Aufruf (Standard), Notify (keine Antwort), Source (der Knoten sendet Items), Sink (der Aufrufer sendet Items) oder Duplex (beide). `slow` hat eine Frist: `timeoutS: 2`. Was eine Methode mit `console.log` schreibt, erscheint im Terminal des Services.

`streams/methods.ts`:

```ts
// One method of each kind; main.ts starts a node with them.
import { callError, KIND, type ServiceMethod } from "alligator"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const int = { t: "int" }
const str = { t: "str" }

export const methods: ServiceMethod[] = [
	// kind 0, call: arguments → result
	{
		name: "add",
		id: 8,
		describe: { desc: "adds two numbers", args: { t: "tuple", elems: [int, int] }, result: int },
		handler: (c) => (c.args[0] as number) + (c.args[1] as number),
	},
	// kind 4, notify: arguments, no answer
	{
		name: "log",
		id: 9,
		kind: KIND.notify,
		describe: { desc: "writes a line on the node", args: { t: "tuple", elems: [str] } },
		handler: (c) => {
			console.log(`log: ${c.args[0]}`)
			return null
		},
	},
	// kind 2, source: the node sends items, then a result
	{
		name: "count",
		id: 10,
		kind: KIND.output,
		describe: {
			desc: "counts from 1 to n, waiting ms between items",
			args: { t: "tuple", elems: [int, { t: "int", opt: true }] },
			item: int,
			result: str,
		},
		stream: async (c, _input, output, signal) => {
			const n = c.args[0] as number
			const ms = (c.args[1] as number | undefined) ?? 0
			signal.addEventListener("abort", () => console.log(`count: cancelled by the caller`))
			for (let i = 1; i <= n; i++) {
				await output(i)
				if (ms > 0) await sleep(ms)
			}
			return `${n} counted`
		},
	},
	// kind 1, sink: the caller sends items, the node returns a result
	{
		name: "sum",
		id: 11,
		kind: KIND.input,
		describe: { desc: "adds up the numbers sent", args: { t: "tuple", elems: [] }, input: int, result: int },
		stream: async (_c, input) => {
			let sum = 0
			for await (const v of input) sum += v as number
			return sum
		},
	},
	// kind 3, duplex: both send
	{
		name: "upper",
		id: 12,
		kind: KIND.duplex,
		describe: { desc: "sends each text back in capitals; result: how many", args: { t: "tuple", elems: [] }, result: int },
		stream: async (_c, input, output) => {
			let n = 0
			for await (const v of input) {
				if (typeof v !== "string") throw callError(1000, "text only")
				await output(v.toUpperCase())
				n++
			}
			return n
		},
	},
	// kind 0 with a deadline: ends with ERROR 504 after 2 s
	{
		name: "slow",
		id: 13,
		describe: { desc: "waits ms, then answers; at most 2 s", args: { t: "tuple", elems: [int] }, result: str, timeoutS: 2 },
		handler: async (c) => {
			await sleep(c.args[0] as number)
			return "done"
		},
	},
]
```

### 4. Den Service starten

`alligator run` startet ihn einmal, ohne auf Änderungen zu achten.

Terminal 1:

```sh
cd streams
alligator run
```

Ausgabe:

```text
building streams (TypeScript) …
npm install …
New key created, this node has a new peer ID.
Node <peer-id> is running. Stop it with Ctrl+C.
Listening on 0.0.0.0:4100
```

### 5. Aufruf und Notify

In einem zweiten Terminal. Ein Notify bekommt keine Antwort; seine Zeile erscheint in Terminal 1: `log: hello without reply`.

Terminal 2:

```sh
cd streams
alligator node connect node
alligator node call add 2 3
alligator node call log "hello without reply"
```

Ausgabe:

```text
connected (local), target saved: …/streams/admin.target.json
…
5
```

### 6. Source

Der Knoten sendet die Items; der Befehl gibt jedes auf einer Zeile aus, dann das Ergebnis.

Terminal 2:

```sh
alligator node call count 5
```

Ausgabe:

```text
1
2
3
4
5
"5 counted"
```

### 7. Sink

Der Befehl sendet jede Zeile seiner Eingabe als Item, hier die Zahlen 1 bis 100, und gibt das Ergebnis aus.

Terminal 2 · PowerShell:

```powershell
1..100 | alligator node call sum
```

Terminal 2 · bash:

```sh
seq 1 100 | alligator node call sum
```

Ausgabe:

```text
5050
```

### 8. Duplex

Beide senden: Jeder Text geht hinein, kommt in Großbuchstaben zurück, und das Ergebnis zählt sie.

Terminal 2 · PowerShell:

```powershell
"alligator", "core", "v2" | alligator node call upper
```

Terminal 2 · bash:

```sh
printf 'alligator\ncore\nv2\n' | alligator node call upper
```

Ausgabe:

```text
"ALLIGATOR"
"CORE"
"V2"
3
```

### 9. Abbrechen

Starte eine langsame Source (500 ms zwischen den Items) und drücke Strg+C in Terminal 2. Der Befehl sendet CANCEL (499), der Knoten beendet den Handler; Terminal 1 zeigt `count: cancelled by the caller`.

<details>
<summary>Begriffe: Fehlercode</summary>

- **Fehlercode**: Eine Zahl wie bei HTTP: 400 falsche Argumente, 403 nicht erlaubt, 404 unbekannte Methode, 499 abgebrochen, 504 keine Antwort in der Zeit. Ab 1000 sind es deine eigenen.

</details>

Terminal 2:

```sh
alligator node call count 100 500
```

Ausgabe:

```text
1
2
3
^C
error: count: canceled with Ctrl+C (CANCEL 499 sent)
```

### 10. Zeitlimit

`slow` darf höchstens 2 Sekunden brauchen. Danach beendet der Knoten den Aufruf mit `504`.

Terminal 2:

```sh
alligator node call slow 500
alligator node call slow 5000
```

Ausgabe:

```text
"done"
error: slow: 504 – no answer in time (timeout)
```

### 11. Credits

Jede Richtung eines Streams beginnt mit 16 Credits; der Leser gibt weitere frei, während er die Items abarbeitet. Dieses Programm liest alle 100 ms ein Item und zeigt, dass der schnelle Sender wartet.

`streams/credits.ts`:

```ts
// Credits: a fast source and a slow reader in one process. Run: node credits.ts
import { randomBytes } from "node:crypto"
import type { AddressInfo } from "node:net"
import { closeRpc, connectHello, createIdentity, createService, KIND, serveNode, serveRpc, source, type RpcConn } from "alligator"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let sent = 0

// Provider: sends 40 items as fast as the credits allow.
const service = createService([
	{
		name: "count",
		id: 8,
		kind: KIND.output,
		stream: async (_c, _input, output) => {
			for (let i = 1; i <= 40; i++) {
				await output(i) // waits while the reader has granted no credit
				sent = i
			}
			return "40 counted"
		},
	},
])
const providerSeed = randomBytes(32)
const conns: RpcConn[] = []
const server = serveNode(service, { accept: { handshake: { profile: "pq", appKey: "my-net", seed: providerSeed } }, onConn: (c) => conns.push(c) })
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
const port = (server.address() as AddressInfo).port

// Caller: reads one item every 100 ms.
const remote = createIdentity(providerSeed, "pq").peerId
const sc = await connectHello({ host: "127.0.0.1", port }, { profile: "pq", appKey: "my-net", seed: randomBytes(32), remote }, { features: 0n, tokenRefs: [] })
const conn = serveRpc(sc, undefined)
const s = source(conn, "count", [])
for await (const v of s) {
	console.log(`read ${v}, provider has sent ${sent}`)
	await sleep(100)
}
console.log(await s.result)

closeRpc(conn)
for (const c of conns) closeRpc(c)
server.close()
```

Terminal 2:

```sh
node credits.ts
```

Ausgabe:

```text
read 1, provider has sent 16
…
read 8, provider has sent 16
read 9, provider has sent 24
…
read 17, provider has sent 32
…
read 40, provider has sent 40
40 counted
```

## Ausprobieren

### Fehlerfälle

Ein falsches Argument, ein fehlendes Argument und eine unbekannte Methode:

Terminal 2:

```sh
alligator node call add 2 x
alligator node call count
alligator node call nope
```

Ausgabe:

```text
error: add: 400 args[1]: type
error: count: 400 args[0]: missing
error: nope: 404 nope – the node does not offer this method (list with “node methods”)
```

## Beenden und aufräumen

Drücke Strg+C in jedem Terminal, in dem ein Knoten läuft. Die Ordner enthalten Geheimnisse: `node.seed`, `app.key`, `*.root`, `admin.seed` und die Token-Dateien, dazu neben jeder node.json die Ordner, die der Knoten anlegt (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Checke sie nie ein; eine `.gitignore` für das Projekt:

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

## Weiterlesen

- [SPEC 6. Aufrufmodell: ein Grundelement statt vier Typen](../../spec/SPEC.md#6-aufrufmodell-ein-grundelement-statt-vier-typen)
- [SPEC 6.3 Flusskontrolle (Credits)](../../spec/SPEC.md#63-flusskontrolle-credits)
- [SPEC 6.6 Schließen](../../spec/SPEC.md#66-schließen)
- Im Repository: [`js/examples/streams.ts`](../../js/examples/streams.ts)
- Im Repository: [`go/examples/streams/main.go`](../../go/examples/streams/main.go)
- Im Repository: [`rust/examples/streams.rs`](../../rust/examples/streams.rs)

Vorherige Anleitung: [Methoden in Rust](methods-rust.md) · Nächste Anleitung: [Einladungen](invitations.md)

[Alle Anleitungen](README.md)
