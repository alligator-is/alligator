<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/performance.md)

# Messwerte: Alligator und HTTPS

Wie viele Aufrufe schafft ein Knoten? Ein Programm im Repository misst es und macht dieselben Aufrufe auch über HTTPS, damit du die Zahlen einordnen kannst. Verglichen wird nur der Aufruf selbst über eine direkte, verschlüsselte Verbindung. Andere Knoten zu finden und der Weg durch Router oder über ein Relay gehören nicht dazu.

<details>
<summary>Begriffe: Knoten, Stream</summary>

- **Knoten**: Ein Programm, das Methoden anbietet und Aufrufe annimmt: auf deinem Rechner, einem Server oder einem anderen Gerät. Jeder Knoten hat einen eigenen geheimen Schlüssel (`node.seed`).
- **Stream**: Ein Aufruf, bei dem zwischen Anfrage und Ergebnis Items fließen: vom Knoten zu dir (Source), von dir zum Knoten (Sink) oder in beide Richtungen (Duplex).

</details>

**Am Ende hast du:** Die Messwerte von Alligator und HTTPS nebeneinander, und das Programm, mit dem du sie auf deinem Rechner misst.

## Messwerte

### Ein Aufruf nach dem anderen

Aufrufe pro Sekunde. Jeder startet nach der Antwort auf den vorigen.

| | Alligator | HTTP/1.1 | HTTP/2 |
|---|---:|---:|---:|
| Windows 11, TypeScript | 7.670/s | 7.440/s | 6.040/s |
| Windows 11, Go | 15.600/s | 13.000/s | 9.350/s |
| Windows 11, Rust | 12.500/s | – | – |
| Linux, TypeScript | 8.000/s | 6.800/s | 5.520/s |
| Linux, Go | 9.130/s | 7.860/s | 6.190/s |
| Linux, Rust | 9.810/s | – | – |

### 64 Aufrufe zugleich

Aufrufe pro Sekunde. Alligator und HTTP/2 nehmen dafür eine Verbindung, HTTP/1.1 öffnet 64.

| | Alligator | HTTP/1.1 | HTTP/2 |
|---|---:|---:|---:|
| Windows 11, TypeScript | 43.400/s | 14.500/s | 31.500/s |
| Windows 11, Go | 143.000/s | 92.500/s | 16.900/s |
| Windows 11, Rust | 126.000/s | – | – |
| Linux, TypeScript | 42.100/s | 14.100/s | 28.800/s |
| Linux, Go | 93.200/s | 113.000/s | 30.800/s |
| Linux, Rust | 132.000/s | – | – |

### Antwortzeit bei 64 Aufrufen zugleich

Millisekunden, weniger ist schneller. Erster Wert: So schnell kam die Hälfte der Antworten. Zweiter: So schnell kamen 99 von 100.

| | Alligator | HTTP/1.1 | HTTP/2 |
|---|---:|---:|---:|
| Windows 11, TypeScript | 1,39 / 2,99 ms | 4,06 / 9,77 ms | 1,80 / 5,13 ms |
| Windows 11, Go | 0,38 / 1,21 ms | 0,53 / 3,34 ms | 3,61 / 6,01 ms |
| Windows 11, Rust | 0,49 / 0,92 ms | – | – |
| Linux, TypeScript | 1,48 / 2,25 ms | 4,10 / 11,54 ms | 1,96 / 6,40 ms |
| Linux, Go | 0,64 / 1,46 ms | 0,34 / 2,66 ms | 2,07 / 3,48 ms |
| Linux, Rust | 0,48 / 0,86 ms | – | – |

### Durchsatz

So viele Daten gehen pro Sekunde über eine Verbindung, in Stücken von 60 KiB. Bei Alligator ist das ein Stream.

| | Alligator | HTTP/1.1 | HTTP/2 |
|---|---:|---:|---:|
| Windows 11, TypeScript | 110 MB/s | 479 MB/s | 392 MB/s |
| Windows 11, Go | 362 MB/s | 671 MB/s | 630 MB/s |
| Windows 11, Rust | 576 MB/s | – | – |
| Linux, TypeScript | 64 MB/s | 758 MB/s | 422 MB/s |
| Linux, Go | 564 MB/s | 2.380 MB/s | 1.050 MB/s |
| Linux, Rust | 676 MB/s | – | – |

### Neue Verbindung mit einem Aufruf

Millisekunden, weniger ist schneller. Bei Alligator (Profil `pq`) prüfen beide Seiten einander, bei HTTPS prüft nur der Aufrufer den Server.

| | Alligator | HTTP/1.1 | HTTP/2 |
|---|---:|---:|---:|
| Windows 11, TypeScript | 14,17 ms | 2,23 ms | 2,23 ms |
| Windows 11, Go | 2,99 ms | 1,31 ms | 1,40 ms |
| Windows 11, Rust | 3,09 ms | – | – |
| Linux, TypeScript | 18,81 ms | 1,93 ms | 1,92 ms |
| Linux, Go | 2,54 ms | 1,02 ms | 1,11 ms |
| Linux, Rust | 1,75 ms | – | – |

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
Aufrufer          Knoten  HTTPS-Server
│── CALL echo ───▶│       │  (ein kurzer Text hin)
│◀── DONE … ──────│       │  (… und zurück)
┄┄┄  ┄┄┄
│── POST /echo ──────────▶│  (dasselbe über HTTPS)
│◀── 200 … ───────────────│
```

## Was du brauchst

- Zum Selbermessen: Go 1.27 und Rust 1.89 oder neuer.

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

### 1. Alles messen

Im Ordner des Klons. Das Programm baut zuerst, was es braucht, und misst dann etwa 12 Minuten. Jede Messung läuft dreimal, es gilt der mittlere Wert. Lass nebenher nichts Schweres laufen. Deine Werte sind andere: Sie hängen vom Rechner ab.

Terminal 1:

```sh
cd /path/to/alligator
node interop/load.ts --only ts,go,rust,https
```

### 2. Nur einen Teil messen

`--only` wählt die Sprachen, `https` darin nimmt HTTPS dazu. `--what` wählt die Messung: `one`, `many`, `data` oder `dial`.

Terminal 1:

```sh
node interop/load.ts --only go,https --what many
```

## Ausprobieren

### Kurz ausprobieren

Mit `--quick` läuft jede Messung nur einmal und kurz. Das zeigt, dass alles läuft; die Werte zählen nicht.

Terminal 1:

```sh
node interop/load.ts --only ts,go,rust,https --quick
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

- [SPEC 5. Datenphase](../../spec/SPEC.md#5-datenphase)
- Im Repository: [`interop/load.ts`](../../interop/load.ts)

Vorherige Anleitung: [Datenschutz: Fristen, Auskunft, Löschen](privacy.md)

[Alle Anleitungen](README.md)
