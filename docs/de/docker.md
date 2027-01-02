<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/docker.md)

# Ein Service in Docker

Ein Service braucht zum Laufen zwei Dinge: sein Programm und den Ordner mit seinen Einstellungen. Das Programm kommt in ein Docker-Image, den Ordner bindest du von außen ein. So steckt nie ein Schlüssel im Image, und du kannst dasselbe Image in jedem Netz benutzen.

<details>
<summary>Begriffe: Service</summary>

- **Service**: Dein Programm, angelegt mit `alligator new service`: Es startet einen Knoten mit deinen Methoden. Seine Einstellungen liegen in einem eigenen Ordner.

</details>

**Am Ende hast du:** Einen Service als Docker-Container, dessen Schlüssel außerhalb des Images liegt, und einen anderen Rechner, der genau seine Methoden aufrufen darf.

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
Root prod             Aufrufer                            Container greeter
│── greeter.token ───▶│                                   │  (darf greeter.* aufrufen, höchstens 90 Tage)
│                     │── CALL greeter.hello ["Anna"] ───▶│  (über Port 4100)
│                     │◀── DONE "Hello, Anna!" ───────────│
│                     │── CALL admin.status ─────────────▶│
│                     │◀── ERROR 403 ─────────────────────│  (nicht im Token)
```

## Was du brauchst

- Den Befehl `alligator` und Docker.
- Das Projekt `my-stack` aus „Erste Schritte“ mit dem Service `greeter`, mindestens einmal mit `alligator dev` gestartet. Dabei entsteht die Datei mit den genauen Paketversionen, die das Dockerfile braucht.

Den Befehl `alligator`. Du installierst ihn mit Rust, das dauert ein paar Minuten:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.6
```

**Gut zu wissen:**

- Jeder Block sagt, in welchem Terminal er läuft: Terminal 1 führt meist den Knoten aus, Terminal 2 spricht mit ihm. Blöcke „Ausgabe“ zeigen, was erscheinen sollte; die tippst du nicht ab.
- Wo `<peer-id>` oder `…` steht, setzt du deine Werte ein: Peer-IDs, Tickets und Tokens sind auf deinem Rechner andere.
- Unter Windows nimmst du PowerShell. In Git Bash zuerst `export MSYS_NO_PATHCONV=1`, sonst macht es aus Adressen wie `/ip4/…` Dateipfade.
- `root init` fragt nach einer Passphrase, die den Root-Schlüssel verschlüsselt; Skripte setzen sie in `ALLIGATOR_PASSPHRASE`.
- Der Befehl antwortet auf deutschen Systemen deutsch, sonst englisch. Die Ausgaben hier sind englisch; mit `--lang en` oder `ALLIGATOR_LANG=en` bekommst du dieselben (Rückfragen beantwortest du dann mit `y` statt `j`).

## Schritt für Schritt

### 1. Ein Netz für den Server anlegen

Das Netz `dev` ist nur für deinen Rechner. Für den echten Betrieb legst du ein eigenes an, mit eigenem Root und eigener Passphrase. Dein Service bekommt darin gleich seine Einstellungen; er lauscht dort auf allen Adressen statt nur auf 127.0.0.1. Der App-Key des Netzes ist zufällig und steht in `app.key`. Git nimmt diese Datei nicht: Sichere sie zusammen mit dem Root.

<details>
<summary>Begriffe: Netz, Root</summary>

- **Netz**: Die Knoten, die demselben Root vertrauen und denselben App-Key haben. `alligator new` legt das Netz `dev` für deinen Rechner an; für Server legst du ein eigenes an, etwa `prod`.
- **Root**: Dein Hauptschlüssel, verschlüsselt mit einer Passphrase. Er unterschreibt Tokens, und Knoten, die ihm vertrauen, nehmen sie an. Er bleibt bei dir und muss nie auf einen Server.

</details>

Terminal 1:

```sh
cd my-stack
alligator new network prod
```

Ausgabe:

```text
root created (profile pq): …/.alligator/my-stack-prod.root
Network prod created: networks/prod
services in it: greeter

Please back up both together, they are not in Git:
  networks/prod/app.key   the appKey: without it no new node finds the others
  …/.alligator/my-stack-prod.root   the root: without it nobody can grant rights any more
```

### 2. Das Image bauen

Das `Dockerfile` hat `alligator new service` schon angelegt. Es baut in einem ersten Container und legt nur das fertige Programm ins Image. Auf deinem Server brauchst du deshalb weder Rust noch Go.

Terminal 1:

```sh
docker build -t greeter services/greeter
```

### 3. Den Container starten

`-v` bindet den Ordner mit den Einstellungen als `/node` ein. Beim ersten Start legt der Service dort seinen Schlüssel an. Bewahre den Ordner auf: Ohne ihn hätte der Service beim nächsten Start eine neue Peer-ID. Unter Linux muss der Benutzer 1000 hineinschreiben dürfen; hast du eine andere Benutzernummer, dann vorher `sudo chown -R 1000 networks/prod/greeter`. Das zweite `-p` ist für QUIC; ein Service in Node.js braucht es nicht. Unter Windows meldet der Service, andere könnten seinen Schlüssel lesen: Ein Windows-Ordner sieht im Container immer so aus. Dort zählen die Rechte, die der Ordner in Windows hat.

<details>
<summary>Begriffe: Peer-ID</summary>

- **Peer-ID**: Die Kennung eines Knotens oder Geräts, berechnet aus seinem geheimen Schlüssel. Rechte gehören immer zu einer Peer-ID; ein neuer Schlüssel ist eine neue Peer-ID.

</details>

Terminal 1:

```sh
docker run -d --name greeter -p 4100:4100 -p 4100:4100/udp -v ./networks/prod/greeter:/node greeter
docker logs greeter
```

Ausgabe:

```text
New key created, this node has a new peer ID.
Node <peer-id> is running. Stop it with Ctrl+C.
Listening on 0.0.0.0:4100
Listening on 0.0.0.0:4100 (QUIC)
```

### 4. Der andere Rechner bekommt eine Identität

Noch darf niemand den Service aufrufen. Der Aufrufer zeigt zuerst, wer er ist. Hier spielen wir ihn in einem zweiten Terminal, in einem Ordner außerhalb des Projekts.

Terminal 2:

```sh
mkdir caller
cd caller
alligator node whoami
```

Ausgabe:

```text
identity created: …/caller/admin.seed (never check it in)
<caller-peer-id>
```

### 5. Ihm ein Recht geben

Dieses Token erlaubt genau diesem Aufrufer alle Methoden, die mit `greeter.` anfangen, und sonst nichts. Es gilt höchstens 90 Tage. Unterschrieben wird es mit dem Root des Netzes `prod`; der Befehl fragt nach dessen Passphrase.

<details>
<summary>Begriffe: Token</summary>

- **Token**: Eine vom Root unterschriebene Erlaubnis: welche Peer-ID welche Methoden aufrufen darf und wie lange. Liegt als Datei bei dem, der aufruft, oder als Text `alt1…`.

</details>

Terminal 1:

```sh
alligator token issue <caller-peer-id> --prefix greeter. --file $HOME/.alligator/my-stack-prod.root --out greeter.token
```

Ausgabe:

```text
token for <caller-peer-id>, valid until …, 316 bytes + seal
written: greeter.token
```

### 6. Verbinden

Kopiere `greeter.token` und `networks/prod/app.key` in den Ordner des Aufrufers. Die Peer-ID steht in der Ausgabe des Containers. `node connect` merkt sich alles, danach genügt der Name der Methode.

Terminal 2:

```sh
alligator node connect <peer-id> --addr 127.0.0.1:4100 --token greeter.token --app-key-file app.key
```

Ausgabe:

```text
connected (network), target saved: …/caller/admin.target.json
You may not read the state of the node (admin.status). “node methods” shows its methods, “node call” calls them.
```

### 7. Mit Docker Compose

Statt der langen Befehle beschreibst du alles in einer Datei neben `project.json`. Weitere Services kommen einfach dazu, jeder mit seinem Port und seinem Ordner.

`compose.yaml`:

```yaml
services:
  greeter:
    build: services/greeter
    ports: ["4100:4100", "4100:4100/udp"]
    volumes: ["./networks/prod/greeter:/node"]
    restart: unless-stopped
```

Terminal 1:

```sh
docker rm -f greeter
docker compose up -d --build
```

### 8. Auf den echten Server

Dorthin bringst du das Image (zum Beispiel über eine Registry) und den Ordner `networks/prod/greeter`; darin liegt auch der App-Key. Öffne den Port 4100 in der Firewall für TCP und UDP und verbinde dich mit der Adresse des Servers statt mit 127.0.0.1. Der Root bleibt bei dir.

## Ausprobieren

### Aufrufen

Die erlaubte Methode antwortet, jede andere lehnt der Service ab.

Terminal 2:

```sh
alligator node call greeter.hello Anna
alligator node call admin.status
```

Ausgabe:

```text
"Hello, Anna!"
error: admin.status: 403 – not allowed: none of your tokens grants this method
```

### Neu starten

Die Peer-ID bleibt gleich, weil der Schlüssel im Ordner liegt.

Terminal 1:

```sh
docker compose restart
docker compose logs --tail 3
```

Ausgabe:

```text
greeter-1  | Node <peer-id> is running. Stop it with Ctrl+C.
greeter-1  | Listening on 0.0.0.0:4100
greeter-1  | Listening on 0.0.0.0:4100 (QUIC)
```

### Beenden

Der Service schließt seine Verbindungen und ist in unter einer Sekunde weg.

Terminal 1:

```sh
docker compose down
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

- [SPEC 8.10 Geschlossener Modus (Standard)](../../spec/SPEC.md#810-geschlossener-modus-standard)
- [SPEC 11.4 Konfiguration eines Knotens](../../spec/SPEC.md#114-konfiguration-eines-knotens)
- Im Repository: [`cli/templates/go/Dockerfile`](../../cli/templates/go/Dockerfile)
- Im Repository: [`cli/templates/rust/Dockerfile`](../../cli/templates/rust/Dockerfile)

Vorherige Anleitung: [Im Browser über WebSocket](browser.md) · Nächste Anleitung: [Mehrere Instanzen in Kubernetes](kubernetes.md)

[Alle Anleitungen](README.md)
