<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/port-forwarding.md)

# Ports weiterleiten: SSH und andere Programme

Ein Knoten kann seine Peers zu Programmen führen, die auf seinem Rechner oder in seinem Netz laufen. Er nennt sie in node.json mit einem Namen; alles andere bleibt zu, denn wer aufruft, gibt nur den Namen an, nie eine Adresse. Die Verbindung ist verschlüsselt, kommt auch durch Router und über ein Relay, und jede braucht das Recht dazu. Das Beispiel nimmt SSH; eine Datenbank oder ein Webserver geht genauso. Es geht nur mit TCP.

<details>
<summary>Begriffe: Knoten, Token</summary>

- **Knoten**: Ein Programm, das Methoden anbietet und Aufrufe annimmt: auf deinem Rechner, einem Server oder einem anderen Gerät. Jeder Knoten hat einen eigenen geheimen Schlüssel (`node.seed`).
- **Token**: Eine vom Root unterschriebene Erlaubnis: welche Peer-ID welche Methoden aufrufen darf und wie lange. Liegt als Datei bei dem, der aufruft, oder als Text `alt1…`.

</details>

**Am Ende hast du:** Eine SSH-Anmeldung, die durch deinen Knoten läuft, ohne dass der Port von SSH im Netz offen ist, und ein Token, das nur dafür gilt.

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
SSH-Programm        Zweites Gerät                          Knoten               SSH-Server
│◀═ ssh -p 2222 ═══▶│                                      │                    │  (nur auf diesem Rechner)
│                   │── CALL node.forward.open ["ssh"] ───▶│                    │  (mit dem Token für „ssh“)
│                   │                                      │◀═ 127.0.0.1:22 ═══▶│  (der Knoten verbindet)
│                   │◀═ ITEM … ═══════════════════════════▶│                    │  (die Bytes von SSH)
┄┄┄  ┄┄┄
│                   │── CALL node.forward.open ["web"] ───▶│                    │  (ein anderes Ziel)
│                   │◀── ERROR 403 ────────────────────────│                    │  (nicht im Token: abgelehnt)
```

## Was du brauchst

- Die Anleitung „Dein erster Knoten“: den Ordner `first-node` mit dem Knoten und das zweite Gerät in `device-b`.
- Den Befehl in einer Version nach `2.0.0-alpha.1`. Der Befehl aus der App `0.1.0` (Releases auf GitHub) ist neu genug, oder du baust ihn aus dem Repository: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`.
- Einen SSH-Server auf dem Rechner des Knotens. Ohne ihn nimmst du ein anderes Programm mit einem TCP-Port.

Den Befehl `alligator`. Du installierst ihn mit Rust, das dauert ein paar Minuten:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.1
```

**Gut zu wissen:**

- Jeder Block sagt, in welchem Terminal er läuft: Terminal 1 führt meist den Knoten aus, Terminal 2 spricht mit ihm. Blöcke „Ausgabe“ zeigen, was erscheinen sollte; die tippst du nicht ab.
- Wo `<peer-id>` oder `…` steht, setzt du deine Werte ein: Peer-IDs, Tickets und Tokens sind auf deinem Rechner andere.
- Unter Windows nimmst du PowerShell. In Git Bash zuerst `export MSYS_NO_PATHCONV=1`, sonst macht es aus Adressen wie `/ip4/…` Dateipfade.
- `root init` fragt nach einer Passphrase, die den Root-Schlüssel verschlüsselt; Skripte setzen sie in `ALLIGATOR_PASSPHRASE`.
- Der Befehl antwortet auf deutschen Systemen deutsch, sonst englisch. Die Ausgaben hier sind englisch; mit `--lang en` oder `ALLIGATOR_LANG=en` bekommst du dieselben (Rückfragen beantwortest du dann mit `y` statt `j`).

## Schritt für Schritt

### 1. Das Ziel nennen

Beende den Knoten, trage `forward` in `node.json` ein und starte ihn neu. Der Name ist frei wählbar, das Ziel ist `<host>:<port>`. Die Notiz von `node check` ist wichtig: Der SSH-Server sieht nur deinen Knoten, nicht das Gerät dahinter. SSH fragt trotzdem nach Schlüssel oder Passwort. Manche Datenbank tut das bei 127.0.0.1 nicht; dann schützt sie nur das Token.

<details>
<summary>Begriffe: Root</summary>

- **Root**: Dein Hauptschlüssel, verschlüsselt mit einer Passphrase. Er unterschreibt Tokens, und Knoten, die ihm vertrauen, nehmen sie an. Er bleibt bei dir und muss nie auf einen Server.

</details>

`first-node/node.json`:

```json
{
  …
  "forward": { "ssh": "127.0.0.1:22" },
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
config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100
note: port forwarding to ssh. The target sees only this node, often as 127.0.0.1. If it asks for no login from there, only the token protects it.
node running: <peer-id>
…
```

### 2. Ein Token nur für dieses Ziel

`--forward ssh` erlaubt diese eine Weiterleitung und sonst nichts, auch keine andere Methode des Knotens. Mehrere Ziele nennst du mit mehreren `--forward`.

Terminal 2:

```sh
cd first-node
alligator token issue <device-peer-id> --forward ssh --expires 30d --file my-net.root --out ../device-b/ssh.token
```

Ausgabe:

```text
token for <device-peer-id>, valid until …, 360 bytes + seal
written: ../device-b/ssh.token
```

### 3. Den Knoten merken

Mit `node connect` merkt sich das zweite Gerät Adresse, Token und App-Key in seinem Ordner. Die übrigen Befehle dort kommen dann ohne diese Angaben aus.

Terminal 3:

```sh
cd device-b
alligator node connect <peer-id> --addr 127.0.0.1:4100 --token ssh.token --app-key-file ../first-node/app.key
```

Ausgabe:

```text
connected (network), target saved: …/device-b/admin.target.json
You may not read the state of the node (admin.status). “node methods” shows its methods, “node call” calls them.
```

### 4. Über einen Port

Der Befehl lauscht auf Port 2222, nur auf diesem Rechner, und führt jede Verbindung zum Ziel. Solange er läuft, kann jedes Programm auf diesem Rechner den Port benutzen. Mit einer anderen Adresse, etwa `--listen 0.0.0.0:2222`, können es auch andere Rechner, mit deinem Recht; der Befehl warnt davor.

Terminal 3:

```sh
alligator node forward ssh --listen 2222
```

Terminal 4:

```sh
ssh -p 2222 <user>@127.0.0.1
```

Ausgabe:

```text
127.0.0.1:2222 now leads to “ssh”. Stop it with Ctrl+C.
```

### 5. Oder ohne Port, nur für SSH

SSH kann seine Verbindung über einen Befehl führen. Dann ist auf deinem Rechner kein Port offen, und `ssh home` genügt; `scp`, `sftp` und `git` gehen genauso. Für `<path>` setzt du den vollen Pfad ein, unter Windows mit `/` statt `\`.

`~/.ssh/config`:

```
Host home
  User <user>
  ProxyCommand alligator node forward ssh --stdio --dir <path>/device-b
```

Terminal 4:

```sh
ssh home
```

## Ausprobieren

### Ein anderes Ziel geht nicht

Das Token gilt nur für `ssh`. Welche Ziele der Knoten sonst hat, erfährt das Gerät nicht. Die Ablehnung steht im Audit-Log des Knotens.

Terminal 4:

```sh
cd device-b
alligator node forward web --stdio
```

Ausgabe:

```text
error: node.forward.open: 403 – not allowed: none of your tokens grants this method
```

### Widerrufen beendet auch, was läuft

Lass eine SSH-Sitzung offen und widerrufe das Token. Der Knoten beendet sie in etwa zwei Sekunden. Dasselbe geschieht, wenn das Token abläuft.

Terminal 2:

```sh
alligator token revoke ../device-b/ssh.token --file my-net.root --out ssh.rev
alligator node revocations put ssh.rev
```

Ausgabe:

```text
revocation 1 signed (3540 bytes, valid until …): ssh.rev
…
revocation added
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

- [SPEC 12.6 Port-Weiterleitung (seit 0.153)](../../spec/SPEC.md#126-port-weiterleitung-seit-0153)
- [SPEC 8.6 Einschränkung durch den Holder (Attenuation)](../../spec/SPEC.md#86-einschränkung-durch-den-holder-attenuation)

Vorherige Anleitung: [Lastverteilung](load-balancing.md) · Nächste Anleitung: [Den Netzschlüssel erneuern](network-key.md)

[Alle Anleitungen](README.md)
