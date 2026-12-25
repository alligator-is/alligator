<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/browser.md)

# Im Browser über WebSocket

Die TypeScript-Bibliothek läuft auch im Browser. Eine Seite verbindet sich über WebSocket mit einem Ticket und einem Token; einen Root-Schlüssel hat sie nie. Liegt die Seite auf https, muss auch der Knoten verschlüsselt erreichbar sein: über eine Adresse mit `/tls/ws` oder hinter einem Reverse Proxy mit TLS.

<details>
<summary>Begriffe: Ticket, Token</summary>

- **Ticket**: Ein Text `alg1…` oder QR-Code mit Peer-ID und Adressen eines Knotens: wer er ist und wo er erreichbar ist. Rechte enthält es keine.
- **Token**: Eine vom Root unterschriebene Erlaubnis: welche Peer-ID welche Methoden aufrufen darf und wie lange. Liegt als Datei bei dem, der aufruft, oder als Text `alt1…`.

</details>

**Am Ende hast du:** Eine Webseite, die sich über WebSocket mit deinem Knoten verbindet, seine Methoden aufruft und einen Stream abbricht, ohne je einen Root-Schlüssel zu sehen.

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
Webserver                  Seite im Browser            Knoten
│── index.html, app.js ───▶│                           │  (nur die Seite, keine Schlüssel)
│                          │◀═ WebSocket ═════════════▶│  (mit Ticket und Token)
│                          │── CALL echo ["hello"] ───▶│
│                          │◀── DONE "hello" ──────────│
│                          │── CALL count [20] ───────▶│
│                          │◀── ITEM 1 … ITEM 3 ───────│
│                          │── ERROR 499 ─────────────▶│  (Cancel bricht ab)
```

## Was du brauchst

- Den Befehl `alligator`.
- Node.js 24.12 oder neuer, git, Python (oder einen anderen statischen Webserver) und einen Browser.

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

### 1. Browser-Bibliothek und Seite bauen

Die Bibliothek wird ohne Bundler zu einfachem JavaScript; die Seite ist das Beispiel aus dem Repository.

Terminal 1:

```sh
mkdir browser-demo
cd browser-demo
git clone https://github.com/alligator-is/alligator.git
cd alligator/js
npm ci
npm run build
npm run build:browser -- --out ../../page/lib
cd ../..
cp alligator/examples/browser/index.html page/
cp alligator/examples/browser/app.js page/
```

Ausgabe:

```text
…/browser-demo/page/lib: 27 modules, 24 files from @noble
```

### 2. Den Knoten anlegen

Ein Service in einem eigenen Ordner, damit der Webserver nie `node.seed` oder den Root ausliefert. Die Methoden kommen aus dem Beispiel des Repositorys. `my-net` ist der App-Key, der in der Seite schon eingetragen ist. Der Befehl warnt, dass man ihn erraten kann; zum Ausprobieren auf deinem Computer genügt er.

Terminal 1:

```sh
alligator new service web-node --lang ts --lib alligator --app-key my-net
cp alligator/examples/browser/methods.ts web-node/
cd web-node
alligator root init --file my-net.root
```

Ausgabe:

```text
…
root created (profile pq): …/browser-demo/web-node/my-net.root
bq…
```

### 3. Root, Adressen und Origin eintragen

In `web-node/node/node.json`: `roots` bekommt die ID, die `root init` gerade gezeigt hat. `listen` bekommt zwei Adressen, die mit `/ws` ist für Browser. `ws.origins` erlaubt die Seite; ohne das lehnt der Knoten jeden Browser ab.

<details>
<summary>Begriffe: Root, Multiaddr</summary>

- **Root**: Dein Hauptschlüssel, verschlüsselt mit einer Passphrase. Er unterschreibt Tokens, und Knoten, die ihm vertrauen, nehmen sie an. Er bleibt bei dir und muss nie auf einen Server.
- **Multiaddr**: Eine Adresse als Pfad: `/ip4/127.0.0.1/tcp/4100` ist die IP-Adresse 127.0.0.1 mit dem TCP-Port 4100. Ein `/ws` am Ende heißt WebSocket.

</details>

`web-node/node/node.json`:

```json
{
  …
  "listen": ["/ip4/127.0.0.1/tcp/4100", "/ip4/127.0.0.1/tcp/4101/ws"],
  "ws": { "origins": ["http://localhost:8080"] },
  "roots": ["bq…"],
  …
}
```

### 4. Den Knoten starten

Terminal 1:

```sh
alligator run
```

Ausgabe:

```text
building web-node (TypeScript) …
npm install …
New key created, this node has a new peer ID.
Node <peer-id> is running. Stop it with Ctrl+C.
Listening on 127.0.0.1:4100
```

### 5. Die Seite ausliefern

In einem zweiten Terminal. Nur auf 127.0.0.1.

Terminal 2:

```sh
cd browser-demo/page
python -m http.server 8080 --bind 127.0.0.1
```

Ausgabe:

```text
Serving HTTP on 127.0.0.1 port 8080 (http://127.0.0.1:8080/) ...
```

### 6. Ein Ticket erzeugen

In einem dritten Terminal, nur mit der WebSocket-Adresse.

Terminal 3:

```sh
cd browser-demo/web-node
alligator ticket create node/node.json --addr /ip4/127.0.0.1/tcp/4101/ws
```

Ausgabe:

```text
alg1…
```

### 7. Ein Token für die Seite

Öffne genau `http://localhost:8080/` (`127.0.0.1` wäre ein anderer Origin). Füge das Ticket ein; die Seite zeigt ihre eigene Peer-ID. Stelle dafür ein Token aus, füge es (`alt1…`) ein und drücke Connect. Lade die Seite nicht neu: Ihre Wegwerf-Identität würde sich ändern, und das Token passte nicht mehr.

Terminal 3:

```sh
alligator token issue <page-peer-id> --right echo --right count --expires 1d --file my-net.root
```

Ausgabe:

```text
alt1…
token for <page-peer-id>, valid until …, 315 bytes + seal
```

## Ausprobieren

### echo aufrufen

Die Seite listet die Methoden des Knotens. Wähle `echo`, gib `["hello"]` ein und drücke Call.

Ausgabe:

```text
connected to <peer-id>
…
echo → "hello"
```

### Einen Stream lesen und abbrechen

Wähle `count`, gib `[20]` ein, drücke Call, dann Cancel.

Ausgabe:

```text
  item 1
  item 2
  item 3
count: cancelled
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

- [SPEC 3.1 WebSocket](../../spec/SPEC.md#31-websocket)
- Im Repository: [`examples/browser/README.md`](../../examples/browser/README.md)
- Im Repository: [`examples/browser/app.js`](../../examples/browser/app.js)
- Im Repository: [`js/src/browser.ts`](../../js/src/browser.ts)

Vorherige Anleitung: [Lastverteilung](load-balancing.md) · Nächste Anleitung: [Ein Service in Docker](docker.md)

[Alle Anleitungen](README.md)
