<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/first-node.md)

# Dein erster Knoten

Ein Knoten bietet seinen Peers Methoden an. Der Root ist dein Hauptschlüssel: Knoten vertrauen ihm, und die Tokens, die er signiert, entscheiden, wer was aufrufen darf. Hier legst du beides mit dem Befehl alligator an, startest den Knoten, schaust ihn an und lässt ein zweites Gerät herein.

<details>
<summary>Begriffe: Knoten, Methode, Root, Token</summary>

- **Knoten**: Ein Programm, das Methoden anbietet und Aufrufe annimmt: auf deinem Rechner, einem Server oder einem anderen Gerät. Jeder Knoten hat einen eigenen geheimen Schlüssel (`node.seed`).
- **Methode**: Eine Funktion, die ein Knoten über das Netz anbietet, mit einem Namen wie `admin.status` oder `greeter.hello`. Wer sie aufrufen darf, entscheiden Tokens.
- **Root**: Dein Hauptschlüssel, verschlüsselt mit einer Passphrase. Er unterschreibt Tokens, und Knoten, die ihm vertrauen, nehmen sie an. Er bleibt bei dir und muss nie auf einen Server.
- **Token**: Eine vom Root unterschriebene Erlaubnis: welche Peer-ID welche Methoden aufrufen darf und wie lange. Liegt als Datei bei dem, der aufruft, oder als Text `alt1…`.

</details>

**Am Ende hast du:** Einen laufenden Knoten, der nur Peers mit einem Token von deinem Root hereinlässt, und ein zweites Gerät, das genau eine Methode aufrufen darf.

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
Root                   Knoten                        Zweites Gerät
│── my-net.root.id ───▶│                             │  (steht in node.json: Der Knoten vertraut ihm)
│── my-net.token ───────────────────────────────────▶│  (darf 7 Tage lang admin.status aufrufen)
│                      │◀── CALL admin.status ───────│  (mit Token und App-Key)
│                      │── DONE … ──────────────────▶│  (erlaubt)
│                      │◀── CALL admin.config.get ───│
│                      │── ERROR 403 ───────────────▶│  (nicht im Token: abgelehnt)
```

## Was du brauchst

- Den Befehl `alligator`, sonst nichts: Dieser Knoten hat nur seine eingebauten Methoden.

Den Befehl `alligator`. Du installierst ihn mit Rust, das dauert ein paar Minuten:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.4
```

**Gut zu wissen:**

- Jeder Block sagt, in welchem Terminal er läuft: Terminal 1 führt meist den Knoten aus, Terminal 2 spricht mit ihm. Blöcke „Ausgabe“ zeigen, was erscheinen sollte; die tippst du nicht ab.
- Wo `<peer-id>` oder `…` steht, setzt du deine Werte ein: Peer-IDs, Tickets und Tokens sind auf deinem Rechner andere.
- Unter Windows nimmst du PowerShell. In Git Bash zuerst `export MSYS_NO_PATHCONV=1`, sonst macht es aus Adressen wie `/ip4/…` Dateipfade.
- `root init` fragt nach einer Passphrase, die den Root-Schlüssel verschlüsselt; Skripte setzen sie in `ALLIGATOR_PASSPHRASE`.
- Der Befehl antwortet auf deutschen Systemen deutsch, sonst englisch. Die Ausgaben hier sind englisch; mit `--lang en` oder `ALLIGATOR_LANG=en` bekommst du dieselben (Rückfragen beantwortest du dann mit `y` statt `j`).

## Schritt für Schritt

### 1. Einen Root anlegen

`root init` fragt nach einer Passphrase und legt den Root-Schlüssel verschlüsselt in `my-net.root` ab; daneben steht in `my-net.root.id` die öffentliche Root-ID (`bq…`) und in `my-net.root.revocations` die Liste seiner Widerrufe, noch leer. Alle drei gehören in die Sicherung. Behalte die Passphrase: Du brauchst sie, um Tokens auszustellen.

Terminal 1:

```sh
mkdir first-node
cd first-node
alligator root init --file my-net.root
```

Ausgabe:

```text
root created (profile pq): …/first-node/my-net.root
bq…
```

### 2. Den Knoten einrichten

`node init` schreibt `node.seed` (den geheimen Schlüssel des Knotens), `node.json` (seine Einstellungen), `access.datalog` (Rechte von Gruppen) und `app.key`. Darin steht ein zufälliger App-Key. Er trennt dein Netz von anderen: Nur Knoten mit demselben App-Key können miteinander sprechen. Halte ihn geheim, und gib ihn weiteren Knoten deines Netzes mit `--app-key-file` mit.

Terminal 1:

```sh
alligator node init --listen /ip4/127.0.0.1/tcp/4100 --root my-net.root.id
```

Ausgabe:

```text
node created in …/first-node (never check in node.seed and app.key)
This made a new network, its appKey is in …/first-node/app.key. …
config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100
```

### 3. node.json ansehen und prüfen

`mode: closed` lässt nur Peers mit einem gültigen Token von einem der `roots` herein. `listen` sagt, wo der Knoten lauscht; 127.0.0.1 heißt: nur für diesen Rechner. `node check` meldet alle Fehler auf einmal.

<details>
<summary>Begriffe: Multiaddr</summary>

- **Multiaddr**: Eine Adresse als Pfad: `/ip4/127.0.0.1/tcp/4100` ist die IP-Adresse 127.0.0.1 mit dem TCP-Port 4100. Ein `/ws` am Ende heißt WebSocket, und `/udp/4100/quic-v1` heißt QUIC auf dem UDP-Port 4100.

</details>

`node.json`:

```json
{
  "v": 1,
  "seed": "node.seed",
  "appKeyFile": "app.key",
  "profile": "pq",
  "listen": ["/ip4/127.0.0.1/tcp/4100"],
  "roots": ["bq…"],
  "mode": "closed",
  "access": "access.datalog"
}
```

Terminal 1:

```sh
alligator node check
```

Ausgabe:

```text
config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100
```

### 4. Den Knoten starten

Der Knoten läuft, bis du ihn beendest. Neben seiner Netzadresse lauscht er an einer lokalen Pipe (unter Linux und macOS eine Socket-Datei): Befehle auf demselben Rechner erreichen ihn dort ohne Token.

Terminal 1:

```sh
alligator run node.json
```

Ausgabe:

```text
node running: <peer-id>
  listening    127.0.0.1:4100
  local        \\.\pipe\alligator-<peer-id>
stop with Ctrl+C
```

### 5. Den laufenden Knoten ansehen

Öffne ein zweites Terminal im Ordner über `first-node`. Ein Knoten ohne eigene Methoden bietet nur seine eingebauten Methoden `admin.` und `node.` an; die Anleitungen zu Methoden fügen deine eigenen hinzu.

Terminal 2:

```sh
cd first-node
alligator node status
alligator node methods
```

Ausgabe:

```text
connections     1
peer-id         <peer-id>
profile         pq
uptime-s        7
…
admin.status           call    node state
…
36 functions and streams (whether you may call them is decided by the node)
```

### 6. Ein zweites Gerät: seine Peer-ID

Das zweite Gerät ist ein drittes Terminal im selben übergeordneten Ordner; auf einem echten zweiten Rechner geht es genauso. `node whoami` legt seine Identität an (`admin.seed`) und zeigt seine Peer-ID.

<details>
<summary>Begriffe: Peer-ID</summary>

- **Peer-ID**: Die Kennung eines Knotens oder Geräts, berechnet aus seinem geheimen Schlüssel. Rechte gehören immer zu einer Peer-ID; ein neuer Schlüssel ist eine neue Peer-ID.

</details>

Terminal 3:

```sh
mkdir device-b
cd device-b
alligator node whoami
```

Ausgabe:

```text
identity created: …/device-b/admin.seed (never check it in)
<device-peer-id>
```

### 7. Ein Token für das zweite Gerät

Zurück in Terminal 2: Der Root signiert ein Token, mit dem genau dieser Peer sieben Tage lang `admin.status` aufrufen darf. Ohne `--file` sucht der Befehl `root.root`.

Terminal 2:

```sh
alligator token issue <device-peer-id> --right admin.status --expires 7d --file my-net.root --out ../device-b/my-net.token
```

Ausgabe:

```text
token for <device-peer-id>, valid until …, 335 bytes + seal
written: ../device-b/my-net.token
```

### 8. Das Ticket des Knotens

Ein Ticket (`alg1…`) enthält Peer-ID und Adressen des Knotens, damit man es als Text oder QR-Code (`--qr`) weitergeben kann. Das zweite Gerät liest es mit `ticket show`.

<details>
<summary>Begriffe: Ticket</summary>

- **Ticket**: Ein Text `alg1…` oder QR-Code mit Peer-ID und Adressen eines Knotens: wer er ist und wo er erreichbar ist. Rechte enthält es keine.

</details>

Terminal 2:

```sh
alligator ticket create node.json
```

Terminal 3:

```sh
alligator ticket show alg1…
```

Ausgabe:

```text
ticket ok: profile=pq addresses=1 static-ek=no chars=134
peer-id  <peer-id>
address  /ip4/127.0.0.1/tcp/4100
```

## Ausprobieren

### Den Knoten vom zweiten Gerät aus aufrufen

Über das Netz, mit Peer-ID und Adresse aus dem Ticket, dem Token und dem App-Key. Auf einem echten zweiten Computer kopierst du dafür `app.key` dorthin.

Terminal 3:

```sh
alligator node status --peer <peer-id> --addr 127.0.0.1:4100 --token my-net.token --app-key-file ../first-node/app.key
```

Ausgabe:

```text
connections     1
peer-id         <peer-id>
…
```

### Eine Methode ohne Recht wird abgelehnt

Das Token erlaubt nur `admin.status`, also antwortet der Knoten mit `403`. Sein Audit-Log hält die Ablehnung fest.

<details>
<summary>Begriffe: Fehlercode</summary>

- **Fehlercode**: Eine Zahl wie bei HTTP: 400 falsche Argumente, 403 nicht erlaubt, 404 unbekannte Methode, 499 abgebrochen, 504 keine Antwort in der Zeit. Ab 1000 sind es deine eigenen.

</details>

Terminal 3:

```sh
alligator node call admin.config.get --peer <peer-id> --addr 127.0.0.1:4100 --token my-net.token --app-key-file ../first-node/app.key
```

Terminal 2:

```sh
alligator node log --since 1h
```

Ausgabe:

```text
error: admin.config.get: 403 – not allowed: none of your tokens grants this method

…Z forbidden peer=1b24… admin.config.get
1 entries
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

- [SPEC 11.3 Schlüsseldatei des Roots](../../spec/SPEC.md#113-schlüsseldatei-des-roots)
- [SPEC 11.4 Konfiguration eines Knotens](../../spec/SPEC.md#114-konfiguration-eines-knotens)
- [SPEC 8.10 Geschlossener Modus (Standard)](../../spec/SPEC.md#810-geschlossener-modus-standard)

Nächste Anleitung: [Methoden in Rust](methods-rust.md)

[Alle Anleitungen](README.md)
