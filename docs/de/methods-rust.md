<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/methods-rust.md)

# Methoden in Rust

In Rust ist dein Programm der Knoten: Das Crate alligator-is (im Code `alligator`) lädt node.json und bietet deine Methoden mit asynchronen Handlern an.

<details>
<summary>Begriffe: Knoten, Methode</summary>

- **Knoten**: Ein Programm, das Methoden anbietet und Aufrufe annimmt: auf deinem Rechner, einem Server oder einem anderen Gerät. Jeder Knoten hat einen eigenen geheimen Schlüssel (`node.seed`).
- **Methode**: Eine Funktion, die ein Knoten über das Netz anbietet, mit einem Namen wie `admin.status` oder `greeter.hello`. Wer sie aufrufen darf, entscheiden Tokens.

</details>

**Am Ende hast du:** Ein Rust-Programm, das als Knoten zwei Methoden mit eigenem Fehlercode anbietet, aufgerufen von der Kommandozeile und geprüft mit `cargo test`.

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
Befehl alligator          Dein Rust-Programm
│── CALL add [2, 3] ─────▶│
│◀── DONE 5 ──────────────│
│── CALL div [1, 0] ─────▶│
│◀── ERROR 1000 ──────────│  (dein eigener Fehlercode)
│── CALL add [2, "x"] ───▶│
│◀── ERROR 400 ───────────│  (vom Schema, bevor dein Handler läuft)
```

## Was du brauchst

- Den Befehl `alligator`.
- Rust 1.101 oder neuer.

Den Befehl `alligator`. Du installierst ihn mit Rust, das dauert ein paar Minuten:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.6
```

Rust 1.101 oder neuer.

**Gut zu wissen:**

- Jeder Block sagt, in welchem Terminal er läuft: Terminal 1 führt meist den Knoten aus, Terminal 2 spricht mit ihm. Blöcke „Ausgabe“ zeigen, was erscheinen sollte; die tippst du nicht ab.
- Wo `<peer-id>` oder `…` steht, setzt du deine Werte ein: Peer-IDs, Tickets und Tokens sind auf deinem Rechner andere.
- Unter Windows nimmst du PowerShell. In Git Bash zuerst `export MSYS_NO_PATHCONV=1`, sonst macht es aus Adressen wie `/ip4/…` Dateipfade.
- `root init` fragt nach einer Passphrase, die den Root-Schlüssel verschlüsselt; Skripte setzen sie in `ALLIGATOR_PASSPHRASE`.
- Der Befehl antwortet auf deutschen Systemen deutsch, sonst englisch. Die Ausgaben hier sind englisch; mit `--lang en` oder `ALLIGATOR_LANG=en` bekommst du dieselben (Rückfragen beantwortest du dann mit `y` statt `j`).

## Schritt für Schritt

### 1. Ein Projekt anlegen

Neben der Bibliothek: Tokio für asynchronen Code und Strg+C, und `serde_json`, um das Schema als JSON zu schreiben.

Terminal 1:

```sh
cargo new adder
cd adder
cargo add alligator-is@2.0.0-alpha.6
cargo add tokio --features macros,rt-multi-thread,signal
cargo add serde_json
```

### 2. Einen Root und einen Knoten anlegen

Wie beim ersten Knoten: ein Root und ein Knoten, der ihm vertraut.

<details>
<summary>Begriffe: Root</summary>

- **Root**: Dein Hauptschlüssel, verschlüsselt mit einer Passphrase. Er unterschreibt Tokens, und Knoten, die ihm vertrauen, nehmen sie an. Er bleibt bei dir und muss nie auf einen Server.

</details>

Terminal 1:

```sh
alligator root init --file my-net.root
alligator node init --listen /ip4/127.0.0.1/tcp/4100 --root my-net.root.id
```

Ausgabe:

```text
root created (profile pq): …/my-net.root
bq…
node created in … (never check in node.seed and app.key)
This made a new network, its appKey is in …/app.key. …
config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100
```

### 3. Das Programm schreiben

`add` und `div` nehmen zwei vorzeichenlose Zahlen; mit dem Schema in `describe` lehnt der Knoten alles andere ab, bevor der Handler läuft. `div` gibt einen eigenen Fehler mit Code 1000 zurück. `run_node` startet den Knoten aus node.json mit deinen Methoden. `desc` ist ein Text oder einer je Sprache: Wer die Methoden ansieht, bekommt den in seiner Sprache, sonst den englischen.

<details>
<summary>Begriffe: Schema</summary>

- **Schema**: Die Beschreibung der Argumente und des Ergebnisses einer Methode. Der Knoten prüft jeden Aufruf daran und lehnt falsche mit 400 ab, bevor dein Code läuft.

</details>

`src/main.rs`:

```rust
//! adder is a node with two own methods, add and div. Its keys, addresses and
//! trusted roots come from node.json.

use std::path::Path;
use std::sync::Arc;

use alligator::admin_client::json_to_value;
use alligator::run::{RunOptions, run_node, stop_node};
use alligator::{Call, ServiceMethod, Value, call_error, handler};
use serde_json::json;

/// Description of add and div: exactly two unsigned integers in, one out.
/// The node checks every call against "args" before the handler runs.
fn describe(desc: serde_json::Value) -> Option<Value> {
    Some(json_to_value(&json!({
        "desc": desc,
        "args": {"t": "tuple", "elems": [{"t": "uint"}, {"t": "uint"}]},
        "result": {"t": "uint"},
    })))
}

/// The two arguments; after the check both are unsigned integers.
fn two(c: &Call) -> (i128, i128) {
    match (&c.args[0], &c.args[1]) {
        (Value::Int(a), Value::Int(b)) => (*a, *b),
        _ => unreachable!("checked by the schema"),
    }
}

/// The node's own methods. IDs start at 8; lower ones belong to the protocol.
fn methods() -> Vec<ServiceMethod> {
    vec![
        ServiceMethod {
            name: "add".into(),
            id: 8,
            describe: describe(json!({"en": "adds two numbers", "de": "addiert zwei Zahlen"})),
            handler: handler(|c: Call| async move {
                let (a, b) = two(&c);
                Ok(Value::Int(a + b))
            }),
        },
        ServiceMethod {
            name: "div".into(),
            id: 9,
            describe: describe(json!("divides a by b")),
            handler: handler(|c: Call| async move {
                let (a, b) = two(&c);
                if b == 0 {
                    // Own error codes start at 1000; the caller gets code and text.
                    return Err(call_error(1000, Some("division by zero")));
                }
                Ok(Value::Int(a / b))
            }),
        },
    ]
}

#[tokio::main]
async fn main() {
    let config = std::env::args().nth(1).unwrap_or("node.json".into());
    let options = RunOptions {
        methods: methods(),
        on_handler_error: Some(Arc::new(|method: &str, e| {
            eprintln!("handler {method}: {e}");
        })),
        ..RunOptions::default()
    };
    let node = match run_node(Path::new(&config), options).await {
        Ok(node) => node,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };
    println!("peer {}", node.peer);
    for a in &node.addresses {
        println!("listening on {a}");
    }

    // Run until Ctrl+C, then close connections and listeners.
    let _ = tokio::signal::ctrl_c().await;
    stop_node(&node).await;
}

#[cfg(test)]
mod tests;
```

### 4. Es starten

Der erste Build dauert ein paar Minuten. Das Programm zeigt seine Peer-ID und Adressen und läuft bis Strg+C.

Terminal 1:

```sh
cargo run
```

Ausgabe:

```text
     Running `target/debug/adder`
peer <peer-id>
listening on 127.0.0.1:4100
```

### 5. Die Methoden aufrufen

In einem zweiten Terminal im selben Ordner, über die lokale Pipe bzw. den Socket.

Terminal 2:

```sh
alligator node call add 2 3
alligator node call div 7 2
```

Ausgabe:

```text
5
3
```

### 6. Fehler und ihre Codes

Ab 1000 sind es deine eigenen Codes. 400 kommt vom Schema, 404 heißt: Diese Methode gibt es nicht.

<details>
<summary>Begriffe: Fehlercode</summary>

- **Fehlercode**: Eine Zahl wie bei HTTP: 400 falsche Argumente, 403 nicht erlaubt, 404 unbekannte Methode, 499 abgebrochen, 504 keine Antwort in der Zeit. Ab 1000 sind es deine eigenen.

</details>

Terminal 2:

```sh
alligator node call div 1 0
alligator node call add 2 x
alligator node call mul 2 3
```

Ausgabe:

```text
error: div: 1000 division by zero
error: add: 400 args[1]: type
error: mul: 404 mul – the node does not offer this method (list with “node methods”)
```

### 7. Eine Methode umbenennen

Aufrufer finden eine Methode über ihren Namen. Soll `add` jetzt `sum` heißen, bekommt sie den neuen Namen und eine neue ID, und `renamed_from` bietet sie eine Zeit lang auch unter dem alten Namen und der alten ID an. Wer noch den alten Namen aufruft, merkt nichts; der Befehl, die App und die Dateien von `alligator types` sagen, wie die Methode jetzt heißt. Nichts wechselt von selbst: Ein Recht für den alten Namen gilt nicht für den neuen, also erlaube beide.

`src/main.rs`:

```rust
use alligator::{Call, ServiceMethod, Value, call_error, handler, renamed_from};

fn methods() -> Vec<ServiceMethod> {
    let mut all = vec![
        // sum, once add: name "sum", id 10
        // div as before
    ];
    all.push(renamed_from(&all[0], "add", 8));
    all
}
```

Terminal 2:

```sh
alligator node methods --own
alligator node call add 2 3
```

Ausgabe:

```text
add  call    [old, now sum] adds two numbers
div  call    divides a by b
sum  call    adds two numbers
3 functions and streams (whether you may call them is decided by the node)
5
add is old: use sum instead.
```

## Ausprobieren

### Ein automatischer Test

Zwei Knoten in einem Test, mit festen Testschlüsseln und ohne node.json: ein Anbieter mit deinen Methoden und ein Aufrufer. `main.rs` meldet das Modul `tests` schon an.

`src/tests.rs`:

```rust
//! Two nodes in one test: a provider with methods() and a caller, with fixed
//! test keys and without node.json.

use std::sync::Arc;
use std::time::Duration;

use alligator::*;
use tokio::net::TcpListener;

use super::methods;

static CALLER: [u8; 32] = [1; 32];
static PROVIDER: [u8; 32] = [2; 32];

fn handshake<'a>(seed: &'a [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
    HandshakeConfig {
        profile: Profile::Pq,
        app_key: "test",
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
    }
}

/// Starts a provider on a free port and returns a connection to it.
async fn connect() -> RpcConn {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let cfg = NodeConfig {
        handshake: handshake(&PROVIDER, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(RpcConfig::default),
        on_conn: None,
    };
    let service = create_service(methods()).unwrap();
    tokio::spawn(serve_listener(ln, service, cfg));

    let remote = create_identity(&PROVIDER, Profile::Pq).unwrap().peer_id;
    let sc = connect_hello(&addr, &handshake(&CALLER, Some(&remote)), &Hello::default())
        .await
        .unwrap();
    serve_rpc(sc, None, RpcConfig::default())
}

fn int(n: i128) -> Value {
    Value::Int(n)
}

#[tokio::test]
async fn add() {
    let conn = connect().await;
    let r = call(&conn, "add", vec![int(2), int(3)]).await.unwrap();
    assert_eq!(r, int(5));
    close_rpc(&conn);
}

#[tokio::test]
async fn errors() {
    let conn = connect().await;
    let cases = [
        ("div", vec![int(1), int(0)], 1000), // own error of the handler
        ("add", vec![int(2), Value::Text("x".into())], 400), // the schema rejects the text
        ("add", vec![int(2)], 400),          // an argument is missing
        ("mul", vec![int(2), int(3)], 404),  // no such method
    ];
    for (method, args, code) in cases {
        let err = call(&conn, method, args).await.unwrap_err();
        println!("{method}: {err}");
        assert_eq!(err.code, code, "{method}");
    }
    close_rpc(&conn);
}
```

Terminal 2:

```sh
cargo test -- --nocapture
```

Ausgabe:

```text
running 2 tests
div: call ended with 1000: division by zero
test tests::add ... ok
add: call ended with 400: args[1]: type
add: call ended with 400: args[1]: missing
mul: call ended with 404: mul
test tests::errors ... ok
test result: ok. 2 passed; 0 failed; …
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

- [SPEC 6. Aufrufmodell: ein Grundelement statt vier Typen](../../spec/SPEC.md#6-aufrufmodell-ein-grundelement-statt-vier-typen)
- [SPEC 6.4 Fehlercodes](../../spec/SPEC.md#64-fehlercodes)
- [SPEC 7.3 Methoden ändern und umbenennen](../../spec/SPEC.md#73-methoden-ändern-und-umbenennen)
- Im Repository: [`rust/examples/streams.rs`](../../rust/examples/streams.rs)

Vorherige Anleitung: [Dein erster Knoten](first-node.md) · Nächste Anleitung: [Methoden in Go](methods-go.md)

[Alle Anleitungen](README.md)
