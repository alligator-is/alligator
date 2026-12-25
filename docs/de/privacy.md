<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/privacy.md)

# Datenschutz: Fristen, Auskunft, Löschen

Ein Knoten führt ein Audit-Log: abgelehnte Aufrufe, ungültige Tokens, abgewiesene Verbindungen und Fehler. Darin stehen Pseudonyme statt Peer-IDs, manchmal eine IP-Adresse, nie der Inhalt eines Aufrufs. Auch das können Daten über Menschen sein. Hier siehst du, was der Knoten aufschreibt, wie lange es bleibt und wie du antwortest, wenn jemand Auskunft oder Löschung verlangt.

<details>
<summary>Begriffe: Knoten, Peer-ID</summary>

- **Knoten**: Ein Programm, das Methoden anbietet und Aufrufe annimmt: auf deinem Rechner, einem Server oder einem anderen Gerät. Jeder Knoten hat einen eigenen geheimen Schlüssel (`node.seed`).
- **Peer-ID**: Die Kennung eines Knotens oder Geräts, berechnet aus seinem geheimen Schlüssel. Rechte gehören immer zu einer Peer-ID; ein neuer Schlüssel ist eine neue Peer-ID.

</details>

**Am Ende hast du:** Einen Knoten, dessen Log so lange bleibt, wie du es brauchst, und die zwei Befehle für den Fall, dass jemand nach seinen Daten fragt.

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
Du am Rechner des Knotens         Knoten                        Zweites Gerät
│── CALL admin.config.set ───────▶│                             │  (neue Fristen, ab dem nächsten Start)
│── CALL admin.privacy.export ───▶│                             │
│◀── DONE … ──────────────────────│                             │  (alles zu dieser Peer-ID)
│── CALL admin.privacy.delete ───▶│                             │  (löschen, was nicht bleiben muss)
┄┄┄  ┄┄┄
│                                 │◀── CALL admin.config.set ───│  (dasselbe über das Netz)
│                                 │── ERROR 403 ───────────────▶│  (nur am Knoten selbst)
```

## Was du brauchst

- Die Anleitung „Dein erster Knoten“: der Knoten in `first-node` läuft in Terminal 1, das zweite Gerät hat ihn schon einmal aufgerufen.

Den Befehl `alligator`. Vor der ersten Veröffentlichung baust du ihn aus dem Repository (braucht Rust und dauert ein paar Minuten):

Shell:

```sh
cargo install --git https://github.com/alligator-is/alligator alligator-is-cli
```

**Gut zu wissen:**

- Jeder Block sagt, in welchem Terminal er läuft: Terminal 1 führt meist den Knoten aus, Terminal 2 spricht mit ihm. Blöcke „Ausgabe“ zeigen, was erscheinen sollte; die tippst du nicht ab.
- Wo `<peer-id>` oder `…` steht, setzt du deine Werte ein: Peer-IDs, Tickets und Tokens sind auf deinem Rechner andere.
- Unter Windows nimmst du PowerShell. In Git Bash zuerst `export MSYS_NO_PATHCONV=1`, sonst macht es aus Adressen wie `/ip4/…` Dateipfade.
- `root init` fragt nach einer Passphrase, die den Root-Schlüssel verschlüsselt; Skripte setzen sie in `ALLIGATOR_PASSPHRASE`.
- Der Befehl antwortet auf deutschen Systemen deutsch, sonst englisch. Die Ausgaben hier sind englisch; mit `--lang en` oder `ALLIGATOR_LANG=en` bekommst du dieselben (Rückfragen beantwortest du dann mit `y` statt `j`).

## Schritt für Schritt

### 1. Ansehen, was im Log steht

Jede Zeile: Zeit, Art, Pseudonym des Peers und worum es ging. Die IP-Adresse steht nur bei Verbindungen dabei. Das Log liegt in `audit/` neben node.json; nach 7 Tagen kürzt der Knoten die IP-Adressen, nach 30 Tagen löscht er die Einträge. In der App siehst du dasselbe unter „Log“.

Terminal 2:

```sh
cd first-node
alligator node log --since 30d
```

Ausgabe:

```text
…Z forbidden peer=8756… admin.config.get
1 entries
```

### 2. Die Fristen einstellen

Brauchst du andere, setzt du sie in Tagen: `log.keepDays` (1 bis 730) für den ganzen Eintrag, `log.ipDays` (0 bis 730, höchstens so viel wie `keepDays`) für die volle IP-Adresse; 0 kürzt sie schon beim Schreiben. Danach startest du den Knoten in Terminal 1 neu. Länger aufbewahren heißt mehr Daten über andere: Für mehr als 30 Tage brauchst du einen Grund (DSGVO, DSG). Kürzere Fristen löschen beim nächsten Start, was älter ist; längere holen nichts zurück. In der App sind es zwei Regler in den Einstellungen des Knotens.

Terminal 2:

```sh
alligator node config set log.keepDays=90 log.ipDays=7
```

Terminal 1:

```sh
alligator run node.json
```

Ausgabe:

```text
saved; takes effect after the node restarts
```

### 3. Auskunft geben

Fragt jemand, was du über ihn hast, brauchst du seine Peer-ID. Der Befehl gibt alles als JSON aus, was dieser Knoten dazu gespeichert hat: Einträge im Log, Tokens, Schlüssel, Einladungen, Adressen und offene Verbindungen. Mehrere Knoten fragst du einzeln.

Terminal 2:

```sh
alligator node privacy export <device-peer-id>
```

Ausgabe:

```text
{"log":[[1798161516287,"forbidden","hex:8756…",null,"admin.config.get"]],"from":[],"keys":["hex:2578…"],…,"tokens":[["hex:128a…",…]],…,"peer-id":"<device-peer-id>",…,"log-total":1,…}
```

### 4. Löschen

`deleted` zählt, was weg ist, `retained`, was bleibt. Die Einträge im Log bleiben bis zum Ende ihrer Frist, weil sie der Sicherheit dienen; `log-until` sagt, wann der letzte geht (Millisekunden seit 1970). Mit dem Token ist auch der Zugang weg, bis das Gerät es wieder vorlegt. Soll es das nicht mehr können, widerrufe das Token.

Terminal 2:

```sh
alligator node privacy delete <device-peer-id>
```

Ausgabe:

```text
{"deleted":{"keys":1,"tokens":1,…},"retained":{"log":1,…,"log-until":1805937516287,…,"revocations":0}}
```

### 5. Zugriffe mitschreiben, nur wenn du es musst

Von sich aus schreibt der Knoten nicht auf, wer verbunden war und was aufgerufen wurde. Musst du das belegen können, etwa bei Gesundheitsdaten, schaltest du es mit `log.access` ein und startest den Knoten neu. `open` steht für eine Verbindung, `call` für einen Aufruf mit dem Namen der Methode, nie mit dem Inhalt. Die zwei Zeilen mit `local` und `admin.log` bist du selbst. Das sind viel mehr Daten über andere: Sag den Leuten, dass du es tust. Für diese Einträge gelten dieselben Fristen, und sie verdrängen keine abgelehnten Aufrufe. Aus geht es mit `log.access=false`; in der App ist es ein Schalter unter den beiden Reglern.

Terminal 2:

```sh
alligator node config set log.access=true
```

Terminal 1:

```sh
alligator run node.json
```

Terminal 3:

```sh
alligator node status --peer <peer-id> --addr 127.0.0.1:4100 --token my-net.token --app-key-file ../first-node/app.key
```

Terminal 2:

```sh
alligator node log --since 1h
```

Ausgabe:

```text
…
…Z open peer=8756… ip=127.0.0.1 in
…Z call peer=8756… admin.status
…Z open peer=fe25… local
…Z call peer=fe25… admin.log
```

### 6. Übersicht für dein Verzeichnis

Viele Firmen müssen aufschreiben, welche Daten sie wofür verarbeiten (Art. 30 DSGVO, Art. 12 DSG). `alligator privacy report` liefert die Grundlage: je Knoten, was er speichert, wo, wie lange und wer es bekommt. Der Befehl liest nur node.json, der Knoten muss dafür nicht laufen; in einem Projekt nimmt er alle Knoten. Zweck, Rechtsgrund und Verantwortliche kennst nur du, dafür stehen Lücken am Anfang. Schlüssel, Tokens und Peer-IDs kommen nie vor. Mit `--json` können Programme sie lesen.

Terminal 2:

```sh
alligator privacy report
```

Ausgabe:

```text
Personal data on the nodes (1): basis for the records of processing activities
…
Only you know this, please fill in:
  …
  Purpose, what the nodes are for: …
  …

node.json
  closed: only peers with a valid token; profile pq

  Which data
    …
    accesses in the audit log: who connected when and who called which method when, …
      where: audit/access/
      how long: 90 days; whole IP addresses: 7 days, then truncated
    …

  To whom
    connected peers: see the peer ID and IP address of this node and what your methods answer
    …
```

## Ausprobieren

### Über das Netz geht es nicht

Wer einen Knoten aus der Ferne übernimmt, könnte sonst mit einer kurzen Frist seine Spuren löschen lassen. Probier es aus: Der Knoten erlaubt die Verwaltung aus der Ferne, das zweite Gerät hat sogar das Recht dazu, und trotzdem lehnt der Knoten neue Fristen ab. Starte ihn dazwischen in Terminal 1 neu.

<details>
<summary>Begriffe: Token, Fehlercode</summary>

- **Token**: Eine vom Root unterschriebene Erlaubnis: welche Peer-ID welche Methoden aufrufen darf und wie lange. Liegt als Datei bei dem, der aufruft, oder als Text `alt1…`.
- **Fehlercode**: Eine Zahl wie bei HTTP: 400 falsche Argumente, 403 nicht erlaubt, 404 unbekannte Methode, 499 abgebrochen, 504 keine Antwort in der Zeit. Ab 1000 sind es deine eigenen.

</details>

Terminal 2:

```sh
alligator node config set adminRemote=true
alligator token issue <device-peer-id> --right admin.config.set --expires 1h --file my-net.root --out ../device-b/admin.token
```

Terminal 1:

```sh
alligator run node.json
```

Terminal 3:

```sh
cd device-b
alligator node config set log.keepDays=1 --peer <peer-id> --addr 127.0.0.1:4100 --token admin.token --app-key-file ../first-node/app.key
```

Ausgabe:

```text
error: admin.config.set: 403 "log" can only be changed at the node itself: run this on the computer of the node, with --node <node.json>
```

### Der Versuch steht im Log

Danach stellst du die Verwaltung aus der Ferne wieder ab.

Terminal 2:

```sh
alligator node log --since 1h
alligator node config set adminRemote=false
```

Ausgabe:

```text
…
…Z forbidden peer=8756… admin.config.set
… entries
saved; takes effect after the node restarts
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

- [SPEC 9.3 Vorgaben für Implementierungen](../../spec/SPEC.md#93-vorgaben-für-implementierungen)
- [SPEC 13. Datenschutz](../../spec/SPEC.md#13-datenschutz)

Vorherige Anleitung: [Mehrere Instanzen in Kubernetes](kubernetes.md) · Nächste Anleitung: [Messwerte: Alligator und HTTPS](performance.md)

[Alle Anleitungen](README.md)
