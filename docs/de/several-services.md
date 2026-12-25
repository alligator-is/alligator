<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/several-services.md)

# Mehrere Services in einem Projekt

Die Services eines Projekts dürfen einander nicht einfach aufrufen. Du erlaubst jedes Paar mit einem Befehl. Bricht jemand in einen Service ein, kommt er so nur an die Services, die dieser aufrufen durfte. Hier fragt ein neuer Service `guests` den `greeter` aus „Erste Schritte“.

<details>
<summary>Begriffe: Service</summary>

- **Service**: Dein Programm, angelegt mit `alligator new service`: Es startet einen Knoten mit deinen Methoden. Seine Einstellungen liegen in einem eigenen Ordner.

</details>

**Am Ende hast du:** Zwei Services, von denen genau einer den anderen aufrufen darf, beim Namen und mit einem Token, das du verlängern und zurücknehmen kannst.

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
Du                                   guests                              greeter
│── allow guests greeter ───────────▶│                                   │  (Token: guests darf greeter.* aufrufen)
│── CALL guests.welcome ["Anna"] ───▶│                                   │
│                                    │── CALL greeter.hello ["Anna"] ───▶│  (beim Namen, mit dem Token)
│                                    │◀── DONE "Hello, Anna!" ───────────│
│◀── DONE "Hello, Anna! Come in." ───│                                   │
│                                    │◀── CALL guests.hello ["Ben"] ─────│
│                                    │── ERROR 403 ─────────────────────▶│  (nicht in die andere Richtung)
```

## Was du brauchst

- Den Befehl `alligator` und das Projekt `my-stack` aus „Erste Schritte“ mit dem Service `greeter`, in einer beliebigen Sprache.
- Node.js ab 24.12 für den neuen Service. Der Code für Go und Rust steht in Schritt 6.
- Vor der ersten Veröffentlichung braucht TypeScript die Bibliothek aus dem Repository: In Schritt 1 `--lib` und den Ordner des Klons anhängen.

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

### 1. Den zweiten Service anlegen

`guests` bekommt einen eigenen Ordner, einen eigenen Port und eigene Einstellungen.

Terminal 1:

```sh
cd my-stack
alligator new service guests --lang ts
```

Ausgabe:

```text
Service guests created (TypeScript): services/guests
settings: networks/dev/guests
```

### 2. Den Aufruf erlauben

Zuerst der Service, der aufruft, dann der, der aufgerufen wird. Der Befehl fragt nach der Passphrase des Netzes `dev`. `guests` bekommt ein Token für alle Methoden, die mit `greeter.` beginnen, und für nichts anderes.

<details>
<summary>Begriffe: Netz, Token</summary>

- **Netz**: Die Knoten, die demselben Root vertrauen und denselben App-Key haben. `alligator new` legt das Netz `dev` für deinen Rechner an; für Server legst du ein eigenes an, etwa `prod`.
- **Token**: Eine vom Root unterschriebene Erlaubnis: welche Peer-ID welche Methoden aufrufen darf und wie lange. Liegt als Datei bei dem, der aufruft, oder als Text `alt1…`.

</details>

Terminal 1:

```sh
alligator allow guests greeter
```

Ausgabe:

```text
guests may now call all methods of greeter (network dev).
token valid until …: networks/dev/guests/held
peer ID and address of greeter: under “peers” in networks/dev/guests/node.json
```

### 3. Was sich geändert hat

`greeter` steht jetzt unter `peers` in den Einstellungen von `guests`, mit Peer-ID und Adresse in einem Text. In deinem Code reicht deshalb der Name. Das Token liegt im Ordner `held`; es landet nie in Git.

<details>
<summary>Begriffe: Peer-ID</summary>

- **Peer-ID**: Die Kennung eines Knotens oder Geräts, berechnet aus seinem geheimen Schlüssel. Rechte gehören immer zu einer Peer-ID; ein neuer Schlüssel ist eine neue Peer-ID.

</details>

`networks/dev/guests/node.json`:

```json
{
  …
  "peers": {
    "greeter": "alg1…"
  }
}
```

### 4. Den anderen Service aufrufen

`namedPeer` macht aus dem Namen die Peer-ID. `nodeCall` verbindet sich bei Bedarf und ruft die Methode auf. Beide brauchen den laufenden Knoten; `main.ts` übergibt ihn mit `setNode`.

`services/guests/methods.ts`:

```ts
import { KIND, namedPeer, nodeCall, type RunningNode, type ServiceMethod } from "alligator"

// The running node, set by main.ts: calls to other services start from it.
let node: RunningNode
export const setNode = (n: RunningNode) => {
	node = n
}

export const methods: ServiceMethod[] = [
	// … guests.hello and guests.count stay as they are
	{
		// Asks the service greeter, by its name under "peers" in node.json.
		name: "guests.welcome",
		id: 10,
		describe: {
			desc: "welcomes a guest",
			args: { t: "tuple", elems: [{ t: "str" }] },
			result: { t: "str" },
		},
		handler: async (c) => {
			const hello = await nodeCall(node, namedPeer(node, "greeter"), "greeter.hello", [c.args[0]!])
			return `${hello} Come in.`
		},
	},
]
```

`services/guests/main.ts`:

```ts
import { methods, setNode } from "./methods.ts"

// … after "const node = await runNode(…)"
setNode(node)
```

### 5. Beide starten

Läuft `alligator dev` noch, dann beende es zuerst mit Strg+C, damit es den neuen Service findet.

Terminal 1:

```sh
alligator dev
```

Ausgabe:

```text
greeter | Node <peer-id> is running. Stop it with Ctrl+C.
greeter | Listening on 127.0.0.1:4100
guests  | Node <peer-id> is running. Stop it with Ctrl+C.
guests  | Listening on 127.0.0.1:4101
```

### 6. Dasselbe in Go oder Rust

Hast du `guests` mit `--lang go` oder `--lang rust` angelegt, ist das der Code statt Schritt 4.

`services/guests/methods.go`:

```go
		// … in the list, after guests.count
		{
			// Asks the service greeter, by its name under "peers" in node.json.
			Name:     "guests.welcome",
			ID:       10,
			Describe: object{"desc": "welcomes a guest", "args": one("str"), "result": object{"t": "str"}},
			Handler:  welcome,
		},

// … at the end of the file
// node is the running node, set by main.go: calls to other services start from it.
var node *alligator.RunningNode

func welcome(ctx context.Context, r alligator.Request) (any, error) {
	greeter, err := alligator.NamedPeer(node, "greeter")
	if err != nil {
		return nil, err
	}
	hello, err := alligator.NodeCall(ctx, node, greeter, "greeter.hello", r.Args, alligator.ConnectOptions{})
	if err != nil {
		return nil, err
	}
	return fmt.Sprintf("%s Come in.", hello), nil
}
```

`services/guests/main.go`:

```go
	// instead of: node, err := alligator.RunNode(…
	var err error
	node, err = alligator.RunNode(path, alligator.RunOptions{
```

`services/guests/src/methods.rs`:

```rust
// … next to the other "use" lines
use alligator::run::{RunningNode, node_call};
use std::sync::OnceLock;

/// The running node, set by main.rs: calls to other services start from it.
pub static NODE: OnceLock<RunningNode> = OnceLock::new();

        // … in the list, after guests.count
        ServiceMethod {
            name: "guests.welcome".into(),
            id: 10,
            describe: Some(json_to_value(&json!({
                "desc": "welcomes a guest",
                "args": one("str"),
                "result": {"t": "str"}
            }))),
            handler: handler(welcome),
        },

// … after the function count
/// Asks the service greeter, by its name under "peers" in node.json.
async fn welcome(c: Call) -> Result<Value, CallError> {
    let node = NODE.get().ok_or(call_error(CODE_UNREACHABLE, None))?;
    let greeter = named_peer(node, "greeter")?;
    let hello = node_call(node, &greeter, "greeter.hello", c.args, &Default::default()).await?;
    let Value::Text(hello) = hello else {
        return Err(call_error(1000, Some("text only")));
    };
    Ok(Value::Text(format!("{hello} Come in.")))
}
```

`services/guests/src/main.rs`:

```rust
    // instead of the last two lines of main
    let node = methods::NODE.get_or_init(|| node);
    stop_signal().await;
    stop_node(node).await;
```

### 7. Das Token verlängern

Ein Token gilt höchstens 90 Tage. Derselbe Befehl ersetzt es durch ein neues. Starte danach `guests` neu: Ein Service liest seine Tokens beim Start. Ohne gültiges Token endet ein Aufruf nach rund zehn Sekunden mit dem Code 502.

Terminal 2:

```sh
alligator allow guests greeter
```

Ausgabe:

```text
guests may keep calling greeter (network dev).
new token valid until …: networks/dev/guests/held
```

### 8. Sehen, wer wen aufrufen darf

Je Netz zeigt die Liste jede Erlaubnis und wie lange sie noch gilt; ab 14 Tagen vor dem Ablauf zählt sie die Tage. Darunter stehen die Rechte der Gruppen. In die Gruppe `users` kommt man mit einer Einladung. Dafür muss kein Service laufen.

Terminal 2:

```sh
alligator allow ls
```

Ausgabe:

```text
network dev
  guests → greeter   all methods   until 2027-03-23
  rights of the groups (access.datalog):
    greeter   users: greeter.*
    guests    users: guests.*
```

### 9. Auf Servern

In einem Netz für Server legt jeder Service seinen Schlüssel dort an, dein Rechner kennt ihn also nicht. Starte beide Services auf ihren Servern; jeder zeigt seine Peer-ID. Trage sie einmal ein, bei `greeter` mit der Adresse seines Servers. Kopiere nach `allow` die `node.json` und den Ordner `held` aus `networks/prod/guests` auf den Server von `guests` und starte ihn neu. Diesen Schritt haben wir mit beiden Services auf einem Rechner ausprobiert, nicht mit zwei Servern.

Terminal 2:

```sh
alligator new network prod
alligator network add guests <peer-id>
alligator network add greeter <peer-id> --addr /ip4/203.0.113.7/tcp/4100
alligator allow guests greeter --network prod
```

## Ausprobieren

### Aufrufen

In einem zweiten Terminal im Ordner `my-stack`: `guests` fragt `greeter` und hängt eigene Worte an.

Terminal 2:

```sh
alligator node call guests.welcome Anna --node networks/dev/guests
```

Ausgabe:

```text
"Hello, Anna! Come in."
```

### Alles andere bleibt verboten

`--as` ruft mit dem Schlüssel und den Tokens eines Service auf. `guests` darf die Methoden von `greeter` aufrufen, aber nicht seine Verwaltung. Die Peer-ID ist die von `greeter` aus der Ausgabe von `alligator dev`.

Terminal 2:

```sh
alligator node call greeter.hello Ben --as networks/dev/guests --peer <peer-id> --addr 127.0.0.1:4100
alligator node call admin.status --as networks/dev/guests --peer <peer-id> --addr 127.0.0.1:4100
```

Ausgabe:

```text
"Hello, Ben!"
error: admin.status: 403 – not allowed: none of your tokens grants this method
```

### Nicht in die andere Richtung

`greeter` hat kein Recht bekommen, `guests` aufzurufen. Die Peer-ID ist hier die von `guests`.

Terminal 2:

```sh
alligator node call guests.hello Ben --as networks/dev/greeter --peer <peer-id> --addr 127.0.0.1:4101
```

Ausgabe:

```text
error: guests.hello: 403 – not allowed: none of your tokens grants this method
```

### Die Erlaubnis zurücknehmen

`deny` widerruft jedes Token, das es für diese Erlaubnis je gab, auch verlängerte und Kopien davon, und nimmt den Namen aus den Einstellungen von `guests`. Die Methode `guests.welcome` schlägt jetzt fehl: zuerst mit 403 und, sobald `alligator dev` `guests` neu gestartet hat, mit 500, weil es den Namen nicht mehr kennt. Ein Verbot auf Dauer ist das nicht: Rechte aus anderen Tokens und aus Einladungen bleiben. Mit `alligator allow guests greeter` erlaubst du es wieder. Bei Services auf Servern sagt `deny`, welche Dateien wohin gehören; bis dahin gelten die alten Tokens dort noch.

Terminal 2:

```sh
alligator deny guests greeter
alligator node call guests.welcome Anna --node networks/dev/guests
```

Ausgabe:

```text
guests may no longer call greeter (network dev).
revoked tokens: 2. Copies of them no longer count either.
greeter is running and already knows the revocation.
…
error: guests.welcome: 403 – not allowed: none of your tokens grants this method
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

- [SPEC 11. Verwaltung](../../spec/SPEC.md#11-verwaltung)
- [SPEC 11.4 Konfiguration eines Knotens](../../spec/SPEC.md#114-konfiguration-eines-knotens)
- [SPEC 12.1 Verbindungsmanager](../../spec/SPEC.md#121-verbindungsmanager)
- Im Repository: [`interop/new-allow.ts`](../../interop/new-allow.ts)

Vorherige Anleitung: [Einladungen](invitations.md) · Nächste Anleitung: [Lastverteilung](load-balancing.md)

[Alle Anleitungen](README.md)
