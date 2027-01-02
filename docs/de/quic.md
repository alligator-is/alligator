<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/quic.md)

# QUIC neben TCP

QUIC bringt Daten zuverlässig ans Ziel wie TCP, läuft aber über UDP. Jeder Aufruf hat darin einen eigenen Strom: Geht ein Paket verloren, wartet nur der Aufruf, zu dem es gehört. Über TCP warten alle. Du schaltest QUIC mit einer zweiten Adresse in node.json ein; Methoden, Tokens und Verschlüsselung bleiben dieselben. Das können Knoten in Rust und Go, der Befehl `alligator` und die App. Node.js und Browser überspringen die Adresse und nehmen TCP oder WebSocket.

<details>
<summary>Begriffe: Knoten</summary>

- **Knoten**: Ein Programm, das Methoden anbietet und Aufrufe annimmt: auf deinem Rechner, einem Server oder einem anderen Gerät. Jeder Knoten hat einen eigenen geheimen Schlüssel (`node.seed`).

</details>

**Am Ende hast du:** Einen Knoten, der auf demselben Port über TCP und über QUIC erreichbar ist, und einen Aufruf, der QUIC nimmt und auf TCP ausweicht, wo UDP nicht durchkommt.

## Messwerte

### Ein Aufruf nach dem anderen

Millisekunden, weniger ist schneller. Erster Wert: So schnell kam die Hälfte der Antworten. Zweiter: So schnell kamen 99 von 100. Für alle Messungen hier laufen zwei Knoten unter Linux auf demselben Rechner; ein Paket braucht 20 ms hin und zurück, und so viele, wie oben steht, gehen in jeder Richtung verloren.

| | TCP | QUIC |
|---|---:|---:|
| Verlorene Pakete: 0 %, Rust | 21 / 22 ms | 21 / 22 ms |
| Verlorene Pakete: 0 %, Go | 21 / 22 ms | 21 / 23 ms |
| Verlorene Pakete: 1 %, Rust | 21 / 248 ms | 21 / 90 ms |
| Verlorene Pakete: 1 %, Go | 21 / 246 ms | 21 / 69 ms |
| Verlorene Pakete: 5 %, Rust | 21 / 293 ms | 21 / 184 ms |
| Verlorene Pakete: 5 %, Go | 21 / 352 ms | 21 / 70 ms |

### Antwortzeit bei 200 Aufrufen pro Sekunde

Millisekunden wie oben. Jeder Aufruf startet zu seiner Zeit, auch wenn frühere noch auf Antwort warten.

| | TCP | QUIC |
|---|---:|---:|
| Verlorene Pakete: 0 %, Rust | 21 / 21 ms | 21 / 22 ms |
| Verlorene Pakete: 0 %, Go | 21 / 21 ms | 21 / 22 ms |
| Verlorene Pakete: 1 %, Rust | 21 / 50 ms | 21 / 46 ms |
| Verlorene Pakete: 1 %, Go | 21 / 52 ms | 21 / 45 ms |
| Verlorene Pakete: 5 %, Rust | 31 / 277 ms | 21 / 49 ms |
| Verlorene Pakete: 5 %, Go | 31 / 96 ms | 21 / 50 ms |

### 64 Aufrufe zugleich

Millisekunden wie oben, über eine Verbindung. Ohne Verzögerung, auf demselben Rechner, zählt die Arbeit des Knotens: Rust schafft dort 129 000 Aufrufe pro Sekunde über TCP und 30 000 über QUIC, Go 96 000 und 31 000.

| | TCP | QUIC |
|---|---:|---:|
| Verlorene Pakete: 0 %, Rust | 21 / 23 ms | 20 / 23 ms |
| Verlorene Pakete: 0 %, Go | 21 / 23 ms | 20 / 22 ms |
| Verlorene Pakete: 1 %, Rust | 21 / 62 ms | 20 / 41 ms |
| Verlorene Pakete: 1 %, Go | 22 / 61 ms | 22 / 45 ms |
| Verlorene Pakete: 5 %, Rust | 22 / 82 ms | 21 / 46 ms |
| Verlorene Pakete: 5 %, Go | 41 / 280 ms | 41 / 96 ms |

### Durchsatz

So viele Daten gehen pro Sekunde durch einen Stream, in Stücken von 60 KiB.

| | TCP | QUIC |
|---|---:|---:|
| Verlorene Pakete: 0 %, Rust | 42,98 MB/s | 35,85 MB/s |
| Verlorene Pakete: 0 %, Go | 42,64 MB/s | 38,16 MB/s |
| Verlorene Pakete: 1 %, Rust | 0,90 MB/s | 14,65 MB/s |
| Verlorene Pakete: 1 %, Go | 0,75 MB/s | 1,09 MB/s |
| Verlorene Pakete: 5 %, Rust | 0,26 MB/s | 4,66 MB/s |
| Verlorene Pakete: 5 %, Go | 0,28 MB/s | 0,46 MB/s |

### Neue Verbindung bis zur ersten Antwort

Millisekunden; so schnell war die Hälfte. Die beiden Knoten kennen sich schon. Ohne Verlust ist das dreimal hin und zurück: für die Verbindung, für den Handshake (Profil `pq`) und für den Aufruf.

| | TCP | QUIC |
|---|---:|---:|
| Verlorene Pakete: 0 %, Rust | 64 ms | 65 ms |
| Verlorene Pakete: 0 %, Go | 65 ms | 66 ms |
| Verlorene Pakete: 1 %, Rust | 63 ms | 65 ms |
| Verlorene Pakete: 1 %, Go | 66 ms | 68 ms |
| Verlorene Pakete: 5 %, Rust | 66 ms | 91 ms |
| Verlorene Pakete: 5 %, Go | 78 ms | 73 ms |

### Der allererste Kontakt

Millisekunden wie oben, aber zwischen Knoten, die sich noch nie begegnet sind. Sie holen dabei einmal den Schlüssel, das Token und die Liste der Methoden; ohne Verlust ist das siebenmal hin und zurück.

| | TCP | QUIC |
|---|---:|---:|
| Verlorene Pakete: 0 %, Rust | 148 ms | 154 ms |
| Verlorene Pakete: 0 %, Go | 150 ms | 155 ms |
| Verlorene Pakete: 1 %, Rust | 150 ms | 156 ms |
| Verlorene Pakete: 1 %, Go | 153 ms | 159 ms |
| Verlorene Pakete: 5 %, Rust | 203 ms | 196 ms |
| Verlorene Pakete: 5 %, Go | 202 ms | 202 ms |

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
Zweites Gerät             Knoten
│◀═ UDP 4100, QUIC ══════▶│  (zuerst QUIC)
│── CALL admin.status ───▶│
│◀── DONE … ──────────────│
┄┄┄  ┄┄┄
│── UDP 4199 ────────────▶│  (hier antwortet niemand)
│◀═ TCP 4100 ════════════▶│  (nach 250 ms auch TCP)
│── CALL admin.status ───▶│
│◀── DONE … ──────────────│
```

## Was du brauchst

- Die Anleitung „Dein erster Knoten“: den Ordner `first-node` mit dem Knoten und das zweite Gerät in `device-b`.
- Den Befehl `alligator` ab Version `2.0.0-alpha.3`. Zum Bauen braucht Rust einen C-Compiler.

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

### 1. Die zweite Adresse eintragen

Beende den Knoten, ergänze `listen` in `node.json` und starte ihn neu. `/udp/4100/quic-v1` heißt: QUIC auf dem UDP-Port 4100. Die Nummer darf dieselbe sein wie bei TCP. Die TCP-Adresse lässt du stehen, für alle, die QUIC nicht können oder in einem Netz sitzen, das UDP sperrt. Ein Service in Rust oder Go, den du mit `alligator new service` anlegst, hat beide Adressen von Anfang an.

<details>
<summary>Begriffe: Multiaddr</summary>

- **Multiaddr**: Eine Adresse als Pfad: `/ip4/127.0.0.1/tcp/4100` ist die IP-Adresse 127.0.0.1 mit dem TCP-Port 4100. Ein `/ws` am Ende heißt WebSocket, und `/udp/4100/quic-v1` heißt QUIC auf dem UDP-Port 4100.

</details>

`first-node/node.json`:

```json
{
  …
  "listen": ["/ip4/127.0.0.1/tcp/4100", "/ip4/127.0.0.1/udp/4100/quic-v1"],
  …
}
```

Terminal 1:

```sh
alligator node check
alligator run node.json
```

Ausgabe:

```text
config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100,/ip4/127.0.0.1/udp/4100/quic-v1
node running: <peer-id>
  listening    127.0.0.1:4100
  listening    127.0.0.1:4100 (QUIC)
…
```

### 2. Das Ticket neu erzeugen

Ein Ticket nennt die Adressen, die der Knoten beim Erzeugen hatte. Das neue nennt beide. Wer den Knoten nur mit der Peer-ID sucht, findet beide Adressen in der DHT; die Suche im LAN (mDNS) nennt nur die für TCP.

<details>
<summary>Begriffe: Ticket</summary>

- **Ticket**: Ein Text `alg1…` oder QR-Code mit Peer-ID und Adressen eines Knotens: wer er ist und wo er erreichbar ist. Rechte enthält es keine.

</details>

Terminal 2:

```sh
cd first-node
alligator ticket create node.json
```

Terminal 3:

```sh
cd device-b
alligator ticket show alg1…
```

Ausgabe:

```text
ticket ok: profile=pq addresses=2 static-ek=no chars=153
peer-id  <peer-id>
address  /ip4/127.0.0.1/tcp/4100
address  /ip4/127.0.0.1/udp/4100/quic-v1
```

### 3. Zusehen, wer verbindet

`node peers --live` zeigt jede Verbindung, sobald sie auf- oder zugeht. Am Ende steht, worüber sie läuft: `over=quic`, `over=tcp` oder `over=ws`. Dein eigener Befehl spricht mit dem Knoten auf demselben Rechner und steht als `local` da. Lass ihn laufen.

Terminal 2:

```sh
alligator node peers --live
```

Ausgabe:

```text
<peer-id> in local since=…Z open=1 over=local
```

### 4. Den Knoten aufrufen

Das zweite Gerät hat jetzt zwei Adressen und beginnt mit QUIC. Antwortet darüber 250 ms lang niemand, versucht es dazu TCP; die Verbindung, die zuerst steht, bleibt. Die letzten zwei Zeilen erscheinen in Terminal 2.

Terminal 3:

```sh
alligator node status --peer alg1… --token my-net.token --app-key-file ../first-node/app.key
```

Ausgabe:

```text
connections     2
peer-id         <peer-id>
…

<device-peer-id> in 127.0.0.1:60399 since=…Z open=0 over=quic
<device-peer-id> in 127.0.0.1:60399 since=…Z open=0 over=quic end=…Z
```

### 5. Auf einem Server

Mit `0.0.0.0` nimmt der Knoten Verbindungen aus dem Netz an. Die Firewall muss Port 4100 dann für TCP und für UDP durchlassen, bei Docker gibst du beide frei: `-p 4100:4100 -p 4100:4100/udp`. Meldet `alligator run`, dass Linux dem QUIC-Port wenig Platz gibt, läuft der Knoten trotzdem; die Meldung nennt die Einstellung für mehr. Soll ein Knoten sich nie über QUIC mit anderen verbinden, steht in seiner node.json `"connect": { "quic": false }`.

`first-node/node.json`:

```json
{
  …
  "listen": ["/ip4/0.0.0.0/tcp/4100", "/ip4/0.0.0.0/udp/4100/quic-v1"],
  …
}
```

Terminal 1:

```sh
alligator node check
```

Ausgabe:

```text
config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/0.0.0.0/tcp/4100,/ip4/0.0.0.0/udp/4100/quic-v1
```

### 6. Wenn nur der neueste Wert zählt

Bei Bewegungen in einem Spiel oder bei Messwerten soll niemand auf einen verlorenen Wert warten, wenn schon ein neuerer da ist. Ein neuer Service hat dafür das Beispiel `play`. Es genügt eine Angabe in der Beschreibung der Methode: `delivery` mit dem Wert `fast`, für Streams und Notify. Über QUIC geht dann jedes Item einzeln und wird nicht wiederholt. Es kann fehlen, auch das letzte, kommt aber nie doppelt und nie in falscher Reihenfolge; mit seinem Rahmen hat es höchstens 1024 Byte. Was ankommen muss, gehört ins Ergebnis oder in eine andere Methode. In einer Messung mit Go gingen 5 von 100 Paketen verloren, hin und zurück brauchten sie 40 ms: 99 von 100 gewöhnlichen Items waren bei der Ankunft höchstens 119 ms alt, schnelle 21 ms. Über TCP, WebSocket und mit Node.js kommt weiter alles der Reihe nach über die Verbindung, nur wartet der Sender nicht: Ein neues Item ersetzt eines, das noch nicht hinausging.

`main.rs`:

```rust
describe: Some(json_to_value(&json!({ "desc": "where the players are", "delivery": "fast" }))),
```

`main.go`:

```go
Describe: map[string]any{"desc": "where the players are", "delivery": "fast"},
```

`methods.ts`:

```ts
describe: { desc: "where the players are", delivery: "fast" },
```

Terminal 2:

```sh
alligator node methods --own
```

Ausgabe:

```text
positions  source fast  where the players are
```

### 7. Mehrere Items, die zusammengehören

Manchmal gehören mehrere Items zusammen, zum Beispiel die Stücke eines Bildes. Dann reicht das neueste nicht. `queue` sagt, wie viele Items eines Aufrufs in jeder Richtung höchstens warten dürfen, von 1 bis 256; ohne die Angabe ist es eines. Kommen mehr, fällt das älteste weg. Über QUIC können sich Items unterwegs überholen. Ein überholtes fällt sonst weg; mit `ordered: false` kommt es trotzdem an, dann aber nach den späteren. Nummeriere darum die Stücke, denn Alligator liefert keine Nummer mit: So kannst du sie sortieren und merkst, ob alle da sind. Fehlen können Items weiterhin, und wird der Speicher knapp, warten weniger als `queue`. Endet der Stream, fällt weg, was noch wartet; lass ihn offen, bis alles angekommen ist. Über TCP, WebSocket und ein Relay dürfen auch so viele Items zugleich unterwegs sein, wie `queue` sagt. Dort sollte die Zahl mindestens so groß sein wie das, was du während eines Hin- und Rückwegs sendest: Bei 600 Items pro Sekunde und 100 ms sind das 60. Nimm sie nicht größer als nötig, denn je mehr Items warten, desto älter sind sie bei der Ankunft. Beides gibt es ab `2.0.0-alpha.4`; ältere Knoten übergehen die Angaben. Hat der Empfänger `2.0.0-alpha.4`, sind höchstens 16 Items unterwegs.

`main.rs`:

```rust
describe: Some(json_to_value(&json!({ "desc": "a picture in pieces", "delivery": "fast", "queue": 32, "ordered": false }))),
```

`main.go`:

```go
Describe: map[string]any{"desc": "a picture in pieces", "delivery": "fast", "queue": 32, "ordered": false},
```

`methods.ts`:

```ts
describe: { desc: "a picture in pieces", delivery: "fast", queue: 32, ordered: false },
```

Terminal 2:

```sh
alligator node methods --own
```

Ausgabe:

```text
picture  source fast queue 32 unordered  a picture in pieces
```

### 8. Eine langsame Leitung bemerken

Ist die Leitung langsamer als das, was du sendest, staut sich alles auf dem Weg, und jedes Item kommt später an als das vorige. Mit `streamPace` staut sich dort höchstens so viel, wie in der angegebenen Zeit durchgeht, hier 50 ms. Der Rest wartet bei dir, und über `queue` fällt das älteste weg. `streamLine` sagt, ob die Leitung gerade zu langsam ist und wie viele Bytes pro Sekunde sie schafft: Sende dann weniger, zum Beispiel ein kleineres Bild, bevor etwas fehlt. Zu langsam heißt: Items brauchen länger als im besten Fall, und bei dir wartet schon eines mindestens die halbe angegebene Zeit, hier 25 ms, oder es ist gerade eines weggefallen. Dass die Laufzeit über WLAN schwankt, genügt dafür nicht. Sendest du dasselbe an mehrere, entscheide für jeden Empfänger einzeln: Was `streamLine` sagt, hängt davon ab, wie schnell er bestätigt, und sonst macht einer das Bild für alle kleiner. Rufe `streamPace` vor dem ersten Item auf. Über QUIC gehen die Items bei einer `queue` über 16 dann über den Stream, und was unterwegs verloren geht, wird wiederholt.

`main.rs`:

```rust
output_pace(&output, Duration::from_millis(50)); // stream_pace for a caller
…
if output_line(&output).slow { /* send less */ }
```

`main.go`:

```go
alligator.StreamPace(call.Stream, 50*time.Millisecond)
…
if alligator.StreamLine(call.Stream).Slow { /* send less */ }
```

`methods.ts`:

```ts
streamPace(call.stream!, 50);
…
if (streamLine(call.stream!).slow) { /* send less */ }
```

## Ausprobieren

### Ohne UDP geht es über TCP

Der Aufruf bekommt für QUIC einen Port, auf dem niemand lauscht, so wie bei einer Firewall, die UDP sperrt. Er dauert eine Viertelsekunde länger, und Terminal 2 zeigt `over=tcp`.

Terminal 3:

```sh
alligator node status --peer <peer-id> --addr /ip4/127.0.0.1/tcp/4100,/ip4/127.0.0.1/udp/4199/quic-v1 --token my-net.token --app-key-file ../first-node/app.key
```

Ausgabe:

```text
connections     2
peer-id         <peer-id>
…

<device-peer-id> in 127.0.0.1:54810 since=…Z open=0 over=tcp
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

- [SPEC 3.2 QUIC](../../spec/SPEC.md#32-quic)
- [SPEC 5.6 Aufrufe über mehrere Streams (seit 0.160)](../../spec/SPEC.md#56-aufrufe-über-mehrere-streams-seit-0160)
- [SPEC 5.7 Schnelle Daten (seit 0.187)](../../spec/SPEC.md#57-schnelle-daten-seit-0187)
- [SPEC 12.1 Verbindungsmanager](../../spec/SPEC.md#121-verbindungsmanager)
- Im Repository: [`interop/load-net.ts`](../../interop/load-net.ts)

Vorherige Anleitung: [Ports weiterleiten: SSH und andere Programme](port-forwarding.md) · Nächste Anleitung: [Den Netzschlüssel erneuern](network-key.md)

[Alle Anleitungen](README.md)
