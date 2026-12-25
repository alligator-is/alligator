<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/network-key.md)

# Den Netzschlüssel erneuern

Alle Knoten eines Netzes haben denselben App-Key. Wer ihn kennt, findet sie und sieht, wann sie laufen. Aufrufen kann er damit nichts, dafür braucht es ein Token. Geht ein Mensch oder ein Gerät, soll auch das Finden enden: Du gibst dem Netz einen neuen Schlüssel. Er gilt nach 7 Tagen und geht bis dahin von Knoten zu Knoten, an alle mit einem gültigen Token. Ausgeschlossene bekommen ihn nicht.

<details>
<summary>Begriffe: App-Key, Token</summary>

- **App-Key**: Trennt dein Netz von anderen: Nur Knoten mit demselben App-Key sprechen miteinander, ein Token allein reicht nicht. Er ist zufällig und steht in `app.key`.
- **Token**: Eine vom Root unterschriebene Erlaubnis: welche Peer-ID welche Methoden aufrufen darf und wie lange. Liegt als Datei bei dem, der aufruft, oder als Text `alt1…`.

</details>

**Am Ende hast du:** Ein Netz mit einem neuen Schlüssel, in dem ein ausgeschlossener Service niemanden mehr erreicht, während alle anderen ohne Unterbruch weiterlaufen.

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
Du                                     greeter                    guests
│── network renew ────────────────────▶│                          │  (neue Datei neben node.json)
│                                      │◀── CALL node.key.sync ───│  (sobald beide verbunden sind)
│                                      │── ITEM … ───────────────▶│  (der neue Schlüssel: guests hat ein gültiges Token)
┄┄┄  ┄┄┄
│── network renew --exclude guests ───▶│                          │  (guests ist ausgeschlossen)
│                                      │◀── … ────────────────────│  (keine Antwort mehr)
```

## Was du brauchst

- Die Anleitung „Mehrere Services in einem Projekt“: das Projekt `my-stack` mit `greeter` und `guests`; `alligator dev` läuft in Terminal 1.
- Den Befehl in einer Version nach `2.0.0-alpha.1`. Bis sie erscheint, baust du ihn aus dem Repository: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`.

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

### 1. Sehen, was gilt

Der laufende Knoten sagt, seit wann sein Schlüssel gilt, wer ihn erneuern darf und wer ausgeschlossen ist. Den Schlüssel selbst zeigt er nie.

Terminal 2:

```sh
cd my-stack
alligator node key --node networks/dev/greeter
```

Ausgabe:

```text
network key: still the first one
  whoever has the right to renews it, e.g. in the project with “alligator network renew”.
```

### 2. Einen neuen Schlüssel machen

Der Befehl fragt nach der Passphrase des Netzes, denn die Erneuerung ist mit dem Root unterschrieben. Es ändert sich 7 Tage lang nichts. Ein Gerät, das länger aus war, kommt mit dem alten Schlüssel noch 90 Tage nach dem Wechsel herein und holt sich dabei den neuen.

Terminal 2:

```sh
alligator network renew
```

Ausgabe:

```text
new appKey for the network dev, it applies from 2027-01-01T18:16:12Z. Until then everything goes on with the present one.
After that the present one still opens connections for 90 days, so that those who were off for long come back.
key: networks/dev/renewals.key, with a copy for: greeter, guests. It belongs in the backup, not in Git.

running services notice it by themselves within 10 seconds, no new start is needed.
```

### 3. Jemanden ausschließen

Statt eines Service geht auch eine Peer-ID. Sobald die Knoten davon wissen, trennen sie die Verbindung und nehmen keine mehr an. Finden kann der Ausgeschlossene sie noch, bis der neue Schlüssel gilt. Wurde etwas gestohlen, nimm dazu `--fast`: Dann gilt er nach einer Stunde. Wer gerade aus ist, findet die anderen danach nur noch über Adressen, die er kennt. Mit `--readmit` lässt du jemanden wieder zu. Ein Ausschluss bleibt, auch wenn du später den ausschließt, der ihn ausgesprochen hat; sieh also nach einem Diebstahl die Liste an und lass wieder zu, wen der Dieb ausgeschlossen hat.

<details>
<summary>Begriffe: Peer-ID</summary>

- **Peer-ID**: Die Kennung eines Knotens oder Geräts, berechnet aus seinem geheimen Schlüssel. Rechte gehören immer zu einer Peer-ID; ein neuer Schlüssel ist eine neue Peer-ID.

</details>

Terminal 2:

```sh
alligator network renew --exclude guests
```

Ausgabe:

```text
new appKey for the network dev, it applies from 2027-01-01T18:16:25Z. Until then everything goes on with the present one.
After that the present one still opens connections for 90 days, so that those who were off for long come back.
key: networks/dev/renewals.key, with a copy for: greeter. It belongs in the backup, not in Git.
excluded: <peer-id>
No node that knows of it accepts connections from there any more. The peer can still find the nodes until the switch.
excluded and therefore without a copy: guests

running services notice it by themselves within 10 seconds, no new start is needed.
```

### 4. Auf Servern

Ein Server ist nicht auf deinem Rechner, also kopierst du die Datei hin. Einer genügt, wenn er mit den anderen verbunden ist: Er gibt den Schlüssel weiter, ohne Neustart. In Kubernetes kommt `renewals.key` mit ins Secret. Was eine Instanz danach von anderen erfährt, vergisst sie beim Neustart und fragt wieder danach.

Terminal 2:

```sh
alligator network renew --network prod --exclude <peer-id>
scp networks/prod/greeter/renewals.key <user>@203.0.113.7:greeter/
```

Ausgabe:

```text
new appKey for the network prod, it applies from 2027-01-01T18:18:47Z. Until then everything goes on with the present one.
After that the present one still opens connections for 90 days, so that those who were off for long come back.
key: networks/prod/renewals.key, with a copy for: greeter, guests. It belongs in the backup, not in Git.
excluded: <peer-id>
No node that knows of it accepts connections from there any more. The peer can still find the nodes until the switch.

copy to one server that is connected to the others: renewals.key from the folder of the service in networks/prod, there next to node.json. A running node notices it by itself within 10 seconds and passes the new key on to the others.
Whoever was not connected to any of them by 2027-01-01T18:18:47Z needs the file, too.
```

### 5. Knoten von Personen, ohne Projekt

Wo jemand mit Einladungen einlädt, gibt es keinen Root für das Netz. Dort erneuert der Knoten, der einlädt: mit `node key` oder in der App unter „Zugang“, „Netzschlüssel“. Meldest du ein eigenes Gerät als verloren, macht er es von selbst, und der neue Schlüssel gilt nach einer Stunde. Melde es schnell und auf jedem deiner Geräte: Bis dahin kann ein Dieb damit alles, was du kannst, auch deine anderen Geräte ausschließen. Hat er das bei einem deiner Gäste schon getan, braucht der eine neue Einladung und einen neuen Ordner.

<details>
<summary>Begriffe: Root</summary>

- **Root**: Dein Hauptschlüssel, verschlüsselt mit einer Passphrase. Er unterschreibt Tokens, und Knoten, die ihm vertrauen, nehmen sie an. Er bleibt bei dir und muss nie auf einen Server.

</details>

Terminal 2:

```sh
alligator node key --exclude <peer-id> --node <path>/my-node
alligator invite lost <peer-id> --node <path>/my-node
```

Ausgabe:

```text
new network key, it applies from 2027-01-01T18:17:38Z. It goes by itself to everybody who may have it.
network key: still the first one
  the new one applies from 2027-01-01T18:17:38Z
  this node can renew it: alligator node key --renew, --exclude <peer-id>, --readmit <peer-id>
  excluded since 2026-12-25T18:17:38Z: <peer-id>

<peer-id> reported lost: 1 revocation entries
  the network gets a new key that applies in one hour. After that the device no longer finds anybody.
```

## Ausprobieren

### Der Ausgeschlossene kommt nicht mehr herein

Sein Token gilt noch, aber schon der Aufbau der Verbindung scheitert. Warum, erfährt er nicht.

Terminal 2:

```sh
alligator node call greeter.hello Ben --as networks/dev/guests --peer <peer-id> --addr 127.0.0.1:4100
```

Ausgabe:

```text
error: connection to 127.0.0.1:4100 failed: Handshake. Check: peer ID, app key and profile
```

### Wieder zulassen

Auch das ist ein neuer Schlüssel. Ein Token braucht `guests` trotzdem; seines gilt noch.

Terminal 2:

```sh
alligator network renew --readmit guests
alligator node key --node networks/dev/greeter
```

Ausgabe:

```text
new appKey for the network dev, it applies from 2027-01-01T18:16:41Z. Until then everything goes on with the present one.
After that the present one still opens connections for 90 days, so that those who were off for long come back.
key: networks/dev/renewals.key, with a copy for: greeter, guests. It belongs in the backup, not in Git.
readmitted: <peer-id>

running services notice it by themselves within 10 seconds, no new start is needed.
network key: still the first one
  the new one applies from 2027-01-01T18:16:12Z
  whoever has the right to renews it, e.g. in the project with “alligator network renew”.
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

- [SPEC 2.6 Den `appKey` erneuern (seit 0.154)](../../spec/SPEC.md#26-den-appkey-erneuern-seit-0154)
- [SPEC 11.4 Konfiguration eines Knotens](../../spec/SPEC.md#114-konfiguration-eines-knotens)
- Im Repository: [`interop/keys.ts`](../../interop/keys.ts)

Vorherige Anleitung: [Ports weiterleiten: SSH und andere Programme](port-forwarding.md) · Nächste Anleitung: [Im Browser über WebSocket](browser.md)

[Alle Anleitungen](README.md)
