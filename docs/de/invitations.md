<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/invitations.md)

# Einladungen

Eine Einladung (`ali1…`, auch als QR-Code oder Link `alligator://invite/…`) enthält einen Einmal-Code. Das Gerät, das sie einlöst, bekommt die Rechte der gewählten Gruppen.

<details>
<summary>Begriffe: Einladung</summary>

- **Einladung**: Ein Text `ali1…`, QR-Code oder Link mit einem Einmal-Code. Wer sie einlöst, bekommt ein Token für die Gruppen der Einladung, ohne dass du Dateien kopierst.

</details>

**Am Ende hast du:** Einen Laptop, der deinen Service aufrufen darf, ohne dass du eine Datei kopiert hast, eine Einladung, die über ein Relay auch hinter Routern funktioniert, und den Widerruf.

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
Du (Terminal 2)       Service greeter                     Laptop (Terminal 3)
│── invite create ───▶│                                   │  (Einladung mit Einmal-Code)
│── ali1… ───────────────────────────────────────────────▶│  (als Text, QR-Code oder Link)
│                     │◀── node init --invite ────────────│  (löst die Einladung ein)
│                     │── DONE token ────────────────────▶│  (Token für die Gruppe users)
│                     │◀── CALL greeter.hello ["Anna"] ───│  (erlaubt über die Gruppe users)
│                     │── DONE "Hello, Anna!" ───────────▶│
```

## Was du brauchst

- Den Befehl `alligator`.
- Das Projekt `my-stack` aus „Erste Schritte“ mit dem Service `greeter`, in einer der drei Sprachen.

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

### 1. Ansehen, was vorbereitet ist

Beides hat `alligator new service` schon geschrieben: Eine Einladung darf die Gruppe `users` vergeben, und Mitglieder von `users` dürfen jede Methode aufrufen, die mit `greeter.` beginnt. Zuerst ist niemand in der Gruppe. Einen Root von dir braucht der Service dafür nicht: Für die Tokens, die er vergibt, legt er einen eigenen an.

<details>
<summary>Begriffe: Gruppe, Service, Root</summary>

- **Gruppe**: Ein Name für mehrere Rechte, zum Beispiel `users`. Ein Token nennt nur die Gruppe; was sie erlaubt, steht beim Knoten in `access.datalog`.
- **Service**: Dein Programm, angelegt mit `alligator new service`: Es startet einen Knoten mit deinen Methoden. Seine Einstellungen liegen in einem eigenen Ordner.
- **Root**: Dein Hauptschlüssel, verschlüsselt mit einer Passphrase. Er unterschreibt Tokens, und Knoten, die ihm vertrauen, nehmen sie an. Er bleibt bei dir und muss nie auf einen Server.

</details>

`networks/dev/greeter/node.json`:

```json
{
  …
  "invite": { "groups": ["users"] }
}
```

`networks/dev/greeter/access.datalog`:

```prolog
…
group_prefix("users", "greeter.");
```

### 2. Den Service starten

`alligator run` baut den Service und startet ihn einmal; `alligator dev` geht auch.

Terminal 1:

```sh
cd my-stack
alligator run greeter
```

Ausgabe:

```text
building greeter (Go) …
Node <peer-id> is running. Stop it with Ctrl+C.
Listening on 127.0.0.1:4100
Listening on 127.0.0.1:4100 (QUIC)
```

### 3. Eine Einladung erzeugen

In einem zweiten Terminal. `node connect` merkt sich den Service, darum brauchen die nächsten Befehle kein `--node`. `--net` legt den App-Key in die Einladung. Sie lässt sich einmal innerhalb von 24 Stunden einlösen; der Code steht nur in diesem Text. Gib sie als QR-Code vom Bildschirm weiter (`--qr`) oder über einen Messenger mit Ende-zu-Ende-Verschlüsselung, an einen Server über SSH, nicht per E-Mail oder SMS: Wer sie unterwegs liest, kann sie einlösen, und wer sie austauscht, bleibt unbemerkt. Willst du jede Einlösung selbst zulassen, nimm `--confirm` dazu und antworte in `alligator invite confirm`.

Terminal 2:

```sh
cd my-stack
alligator node connect networks/dev/greeter
alligator invite create --group users --net --label laptop
```

Ausgabe:

```text
connected (local), target saved: …/my-stack/admin.target.json
…
ali1…
alligator://invite/ali1…
invitation 8dc2…, redeemable until …; the code is only in this text, it cannot be fetched again
Pass it on as a QR code from the screen (--qr) or over a messenger with end-to-end encryption, …
```

### 4. Sie auf dem anderen Gerät annehmen

In einem dritten Terminal, im Ordner über `my-stack`. Auf einem echten zweiten Computer geht es genauso, sobald der Service statt auf 127.0.0.1 auf einer Adresse lauscht, die dieser erreicht. `node init --invite` legt einen Knoten mit dem App-Key aus der Einladung an und löst sie ein. Der Laptop hält danach in `laptop/held/` ein Token für die Gruppe `users`; Programme mit diesem Knoten nutzen es, wenn sie den Service aufrufen. Ohne `--listen` ruft dieser Knoten nur andere auf und ist selbst nicht erreichbar.

<details>
<summary>Begriffe: App-Key</summary>

- **App-Key**: Trennt dein Netz von anderen: Nur Knoten mit demselben App-Key sprechen miteinander, ein Token allein reicht nicht. Er ist zufällig und steht in `app.key`.

</details>

Terminal 3:

```sh
alligator node init --invite ali1… --dir laptop
```

Ausgabe:

```text
node created in …/laptop (never check in node.seed and app.key)
…
invitation accepted; the token is in held/
from            <peer-id>
groups          users
```

### 5. Eigene Geräte

`--device` lädt ein eigenes Gerät ein: Beide Knoten tauschen ihre Einladungs-Roots aus und dürfen die Gruppen des anderen aufrufen. Darum bekommt dieser mit `--listen` eine Adresse. Beim Annehmen bestätigst du mit `--device`, dass die Einladung von deinem eigenen Gerät kommt. Gib eine solche Einladung besonders vorsichtig weiter: Das Gerät darf alles, was deine anderen Geräte dürfen.

Terminal 2:

```sh
alligator invite create --device --group users --label phone
```

Terminal 3:

```sh
alligator node init --invite ali1… --device --group users --listen /ip4/127.0.0.1/tcp/4101 --dir phone
```

Ausgabe:

```text
…
counter-token sent to the inviting node: it may call your own groups here
now an own device of the inviting node: the invitation roots are exchanged
```

### 6. Hinter einem Router: ein Relay

Erreicht das andere Gerät deinen Service nicht, weil er hinter einem Router steht, hilft ein Relay: ein Knoten auf einem Rechner mit öffentlicher Adresse, über den beide verbinden. `serve` schaltet es ein. Das Relay gehört zum selben Netz, darum bekommt es die Datei `app.key`. Mit `guests` dürfen auch Geräte ohne Recht am Relay kurz verbinden; dann genügt ihnen die Einladung. Jede solche Verbindung endet nach 3 Minuten oder 256 KiB, und das Relay trägt dann auch Verkehr von Unbekannten. Ohne `guests` braucht jedes Gerät dort ein Token, sonst meldet das Annehmen, dass das Relay keine Gäste durchlässt.

<details>
<summary>Begriffe: Relay</summary>

- **Relay**: Ein Knoten mit öffentlicher Adresse, über den zwei Geräte verbinden, die einander nicht direkt erreichen, etwa hinter Routern. Lesen kann das Relay nichts: Die Verbindung bleibt Ende-zu-Ende verschlüsselt.

</details>

Terminal 3:

```sh
alligator node init --app-key-file my-stack/networks/dev/app.key --listen /ip4/0.0.0.0/tcp/4200 --root $HOME/.alligator/my-stack-dev.root.id --dir relay
```

`relay/node.json`:

```json
{
  …
  "relay": { "serve": true, "guests": true }
}
```

Terminal 3:

```sh
alligator run relay/node.json
```

Ausgabe:

```text
node running: <relay-peer-id>
```

### 7. Den Service anmelden

Der Service braucht am Relay ein Recht, darum das Token; `tokens put` legt es in seinen Ordner `held/`. Nach einem Neustart hält er die Verbindung zum Relay. Nach dem Annehmen suchen beide Seiten einen direkten Weg und brauchen das Relay dann nicht mehr. Das gelingt nicht hinter jedem Router: Soll ein Gerät dauerhaft über das Relay arbeiten, gib auch ihm ein Token, mit `--right node.relay.connect`.

Terminal 2:

```sh
alligator token issue <peer-id> --prefix node.relay. --file $HOME/.alligator/my-stack-dev.root --out relay.token
alligator node tokens put relay.token
```

`networks/dev/greeter/node.json`:

```json
{
  …
  "relay": { "use": ["/ip4/<public-ip>/tcp/4200/alg-relay/<relay-peer-id>"] }
}
```

### 8. Über das Relay einladen

Neue Einladungen enthalten jetzt die Adresse des Relays. Sonst bleibt alles wie oben: `--net` legt den App-Key in die Einladung, und `node init --invite` löst sie ein, jetzt über das Relay. Mit `--device` geht es genauso für ein eigenes Gerät.

Terminal 2:

```sh
alligator invite create --group users --net --label tablet
```

Terminal 3:

```sh
alligator node init --invite ali1… --dir tablet
```

Ausgabe:

```text
…
invitation accepted; the token is in held/
```

## Ausprobieren

### Die Einladungen auflisten

Die Liste zeigt, wer welche Einladung eingelöst hat.

Terminal 2:

```sh
alligator invite ls
```

Ausgabe:

```text
…
8dc2…  groups=users left=0 until=… valid=90d flags=- anywhere=no label=laptop
  redeemed by <laptop-peer-id> at …, token until …
2 entries
```

### Den Service vom Laptop aus aufrufen

In Terminal 3: `--as laptop` ruft mit der Identität des Laptops und dem Token aus `laptop/held/`. Die Peer-ID des Services steht oben nach `from`.

Terminal 3:

```sh
alligator node call greeter.hello Anna --peer <peer-id> --addr 127.0.0.1:4100 --as laptop
```

Ausgabe:

```text
"Hello, Anna!"
```

### Ändern, was ein einzelnes Gerät darf

`regroup` gibt dem Laptop andere Gruppen, ohne neue Einladung. Eine Einladung gibt nur Gruppen aus `invite.groups`: Trage die neue zuerst dort ein, gib ihr in `access.datalog` Rechte und starte den Service neu. Was wegfällt, gilt sofort nicht mehr, und die Einladung wird dabei geschlossen. Das neue Token holt sich der Laptop selbst.

`networks/dev/greeter/node.json`:

```json
{
  …
  "invite": { "groups": ["users", "readers"] }
}
```

`networks/dev/greeter/access.datalog`:

```prolog
…
group_prefix("users", "greeter.");
group_right("readers", "greeter.hello");
```

Terminal 2:

```sh
alligator invite regroup 8dc2… <laptop-peer-id> --group readers
```

Ausgabe:

```text
invitation 8dc2…: <laptop-peer-id> has the groups readers now; 1 revocation entries, effective at once
```

### Sie widerrufen

Das Token des Laptops gilt sofort nicht mehr: Derselbe Aufruf aus Terminal 3 scheitert jetzt.

Terminal 2:

```sh
alligator invite revoke 8dc2…
alligator invite ls
```

Terminal 3:

```sh
alligator node call greeter.hello Anna --peer <peer-id> --addr 127.0.0.1:4100 --as laptop
```

Ausgabe:

```text
invitation 8dc2…: 1 revocation entries, effective at once
…
error: greeter.hello: 502 – connection lost; at the first call usually: not admitted (no valid token for your peer ID, token expired or revoked, root unknown to the node, or a limit of the node)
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

- [SPEC 2. Adressen und Discovery](../../spec/SPEC.md#2-adressen-und-discovery)
- [SPEC 8.12 Bereich je Root (seit 0.96)](../../spec/SPEC.md#812-bereich-je-root-seit-096)

Vorherige Anleitung: [Streams](streams.md) · Nächste Anleitung: [Mehrere Services in einem Projekt](several-services.md)

[Alle Anleitungen](README.md)
