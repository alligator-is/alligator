<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/load-balancing.md)

# Lastverteilung

Knoten können melden, wie ausgelastet sie sind. Ein Aufruf, den mehrere Knoten annehmen könnten, geht dann an den mit dem meisten Platz. Du kannst dazu sagen, was der Aufruf braucht, etwa eine GPU, und ihn auf eine Gruppe von Knoten beschränken, zum Beispiel auf eine Zone wie `zone:ch`.

<details>
<summary>Begriffe: Knoten, Gruppe</summary>

- **Knoten**: Ein Programm, das Methoden anbietet und Aufrufe annimmt: auf deinem Rechner, einem Server oder einem anderen Gerät. Jeder Knoten hat einen eigenen geheimen Schlüssel (`node.seed`).
- **Gruppe**: Ein Name für mehrere Rechte, zum Beispiel `users`. Ein Token nennt nur die Gruppe; was sie erlaubt, steht beim Knoten in `access.datalog`.

</details>

**Am Ende hast du:** Drei Knoten mit derselben Methode und Aufrufe, die an den freiesten gehen, sich auf eine Zone beschränken lassen und den Ausfall eines Knotens überstehen.

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
Aufrufer                     a  b  c
│── CALL work ──────────────▶│  │  │  (a hat am meisten Platz)
│◀── DONE "answered by a" ───│  │  │
│── CALL work ────────────────────▶│  (mit --group zone:de: nur c)
│◀── DONE "answered by c" ─────────│
┄┄┄ a fällt aus ┄┄┄
│── CALL work ─────────────────▶│  │  (b übernimmt)
│◀── DONE "answered by b" ──────│  │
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

### 1. Einen Service und einen Root anlegen

Das Programm, das `alligator new service` schreibt, startet einen Knoten. Hier läuft es dreimal, jedes Mal mit anderen Einstellungen; der vorbereitete Ordner `node` bleibt ungenutzt.

<details>
<summary>Begriffe: Service, Root</summary>

- **Service**: Dein Programm, angelegt mit `alligator new service`: Es startet einen Knoten mit deinen Methoden. Seine Einstellungen liegen in einem eigenen Ordner.
- **Root**: Dein Hauptschlüssel, verschlüsselt mit einer Passphrase. Er unterschreibt Tokens, und Knoten, die ihm vertrauen, nehmen sie an. Er bleibt bei dir und muss nie auf einen Server.

</details>

Terminal 1:

```sh
alligator new service lb --lang ts   # before the first release also: --lib /path/to/alligator
cd lb
npm install
alligator root init --file my-net.root
```

### 2. Drei Knoten anlegen

Derselbe Root, je ein Ordner und ein Port. Der erste Knoten macht einen zufälligen App-Key; die anderen bekommen ihn aus seiner Datei `a/app.key`.

<details>
<summary>Begriffe: App-Key</summary>

- **App-Key**: Trennt dein Netz von anderen: Nur Knoten mit demselben App-Key sprechen miteinander, ein Token allein reicht nicht. Er ist zufällig und steht in `app.key`.

</details>

Terminal 1:

```sh
alligator node init --listen /ip4/127.0.0.1/tcp/4101 --root my-net.root.id --dir a
alligator node init --app-key-file a/app.key --listen /ip4/127.0.0.1/tcp/4102 --root my-net.root.id --dir b
alligator node init --app-key-file a/app.key --listen /ip4/127.0.0.1/tcp/4103 --root my-net.root.id --dir c
```

### 3. Lastmeldungen einschalten

Trage `"load": true` in `a/node.json`, `b/node.json` und `c/node.json` ein. Ohne das meldet ein Knoten nichts.

`a/node.json`:

```json
{
  …
  "access": "access.datalog",
  "load": true
}
```

### 4. Die Methode schreiben

Ersetze den Inhalt von `methods.ts`. Die Methode ist auf jedem Knoten dieselbe; sie antwortet mit dem Namen des Ordners ihres Knotens.

`methods.ts`:

```ts
// The same method on every node: answers with the name of the node's folder (a, b, c).
import { basename, dirname, resolve } from "node:path"
import type { ServiceMethod } from "alligator"

// The program is started as: node main.ts <path of node.json>
const name = basename(dirname(resolve(process.argv[2] ?? "node.json")))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export const methods: ServiceMethod[] = [
	{
		name: "work",
		id: 8,
		describe: {
			desc: "does 100 ms of work and says which node did it",
			args: { t: "tuple", elems: [] },
			result: { t: "str" },
			idempotent: true,
		},
		handler: async () => {
			await sleep(100)
			console.log(`work done on ${name}`)
			return `answered by ${name}`
		},
	},
]
```

### 5. Die drei Knoten starten

Je ein Terminal, alle im Ordner `lb`. `alligator run` startet einen Service mit dem einen Ordner, in dem seine Einstellungen liegen. Für mehrere Knoten startest du das Programm selbst und gibst ihm den Pfad der jeweiligen `node.json`.

Terminal 1:

```sh
node main.ts a/node.json
```

Terminal 2:

```sh
cd lb
node main.ts b/node.json
```

Terminal 3:

```sh
cd lb
node main.ts c/node.json
```

Ausgabe:

```text
New key created, this node has a new peer ID.
Node <peer-id> is running. Stop it with Ctrl+C.
Listening on 127.0.0.1:4101
```

### 6. Die Rangfolge ansehen

In einem vierten Terminal. `--candidates` zeigt, in welcher Reihenfolge die Knoten gewählt würden, und warum: Kosten, freier Anteil, offene Aufrufe, CPU, RAM, Bandbreite, Gruppen. Peer-IDs sind auf die ersten und letzten sechs Zeichen gekürzt; offene Aufrufe zählen nur laufende Aufrufe der Anwendung, nicht diese Abfrage.

Terminal 4:

```sh
cd lb
alligator node call work --balance --node a/node.json --node b/node.json --node c/node.json --candidates
```

Ausgabe:

```text
peer           tier  cost  f     open/max  cpu  ram   net  groups
<peer-a>       0     89    0.60  0/64      60   3136  –    –
<peer-b>       0     91    0.60  0/64      60   3136  –    –
<peer-c>       0     93    0.60  0/64      60   3136  –    –
```

### 7. Aufrufe verteilen

`cost` (Standard) wählt nach Last, `roundRobin` reihum, `key` schickt denselben Schlüssel an denselben Knoten.

Terminal 4:

```sh
alligator node call work --balance --node a/node.json --node b/node.json --node c/node.json --repeat 6
alligator node call work --balance --node a/node.json --node b/node.json --node c/node.json --mode roundRobin --repeat 3
alligator node call work --balance --node a/node.json --node b/node.json --node c/node.json --mode key --key customer-17 --repeat 3
```

Ausgabe:

```text
"answered by a"
"answered by b"
"answered by a"
"answered by b"
"answered by b"
"answered by a"

"answered by b"
"answered by c"
"answered by a"

"answered by b"
"answered by b"
"answered by b"
```

### 8. Sagen, was der Aufruf braucht

`must` nennt, was ein Knoten haben muss, `should`, was besser wäre, und `important`, was beim Vergleich am meisten zählt. Hier hat kein Knoten eine GPU, also findet sich kein Anbieter (503).

Terminal 4:

```sh
alligator node call work --balance --node a/node.json --node b/node.json --node c/node.json --needs '{"must":{"gpu":{"vram":8192}}}'
```

Ausgabe:

```text
error: work: 503 no provider for work fits
```

### 9. Die Wahl auf eine Zone beschränken

Eine Zone ist eine Gruppe, die der Knoten mit einem Token vom Root belegt. Nimm die Peer-ID jedes Knotens aus `node status`, stelle die Tokens aus und lege sie in die Knoten; danach beschränkt `--group` die Wahl.

<details>
<summary>Begriffe: Token</summary>

- **Token**: Eine vom Root unterschriebene Erlaubnis: welche Peer-ID welche Methoden aufrufen darf und wie lange. Liegt als Datei bei dem, der aufruft, oder als Text `alt1…`.

</details>

Terminal 4:

```sh
alligator node status --node a/node.json
alligator token issue <peer-a> --group zone:ch --file my-net.root --out a-zone.token
alligator token issue <peer-b> --group zone:ch --file my-net.root --out b-zone.token
alligator token issue <peer-c> --group zone:de --file my-net.root --out c-zone.token
alligator node tokens put a-zone.token --node a/node.json
alligator node tokens put b-zone.token --node b/node.json
alligator node tokens put c-zone.token --node c/node.json
alligator node call work --balance --node a/node.json --node b/node.json --node c/node.json --group zone:de --repeat 3
```

Ausgabe:

```text
"answered by c"
"answered by c"
"answered by c"
```

## Ausprobieren

### Ein Knoten fällt aus

Drücke Strg+C in Terminal 1 (Knoten a): Die Aufrufe gehen an b und c.

Terminal 4:

```sh
alligator node call work --balance --node a/node.json --node b/node.json --node c/node.json --repeat 4
```

Ausgabe:

```text
a/node.json: not reachable, left out (…)
"answered by c"
"answered by b"
…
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

- [SPEC 12.5 Lastverteilung](../../spec/SPEC.md#125-lastverteilung)
- [SPEC 11.4 Konfiguration eines Knotens](../../spec/SPEC.md#114-konfiguration-eines-knotens)
- [SPEC 8.4 Gruppen](../../spec/SPEC.md#84-gruppen)

Vorherige Anleitung: [Mehrere Services in einem Projekt](several-services.md) · Nächste Anleitung: [Im Browser über WebSocket](browser.md)

[Alle Anleitungen](README.md)
