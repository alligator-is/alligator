# Alligator – Hinweise für Claude (deutsche Fassung)

Diese Datei ist zum Lesen. Claude lädt `CLAUDE.md` (englisch); wer die eine ändert, ändert die andere gleich mit.

Alligator v2 ist ein verschlüsseltes Peer-to-Peer-RPC-Protokoll. Knoten bieten Methoden an,
Biscuit-Tokens bestimmen, wer was aufrufen darf. Es gibt drei native Umsetzungen
(TypeScript, Go, Rust), den Befehl `alligator` (Rust) und eine Desktop-App (Tauri + React).

## Aufbau

| Ordner | Inhalt |
|---|---|
| `spec/` | `SPEC.md` (Spezifikation), `SPEC.en.md`, `SPEC.fr.md`, `SPEC.it.md`, `SPEC.es.md` (Übersetzungen), `PLANUNG.md` (woran gearbeitet wird und was offen ist), `PLANUNG-ARCHIV.md` (erledigte Abschnitte: Befunde, Entscheide), `REVIEW.md` (Seite für Prüfer, Englisch), `uebersicht.html`, `vectors/` (Testvektoren) |
| `js/` | TypeScript-Bibliothek, npm-Paket `alligator`, Tests als `*.test.ts` neben dem Code |
| `go/` | Go-Modul `alligator.is/go` (Paket `alligator`), Programme in `go/cmd/` (u. a. `alligator-node`) |
| `rust/` | Rust-Bibliothek, Crate `alligator-is` (im Code `alligator`), Tests in `rust/tests/` |
| `cli/` | Befehl `alligator`, Crate `alligator-is-cli`, Texte de/en in `cli/src/messages.rs` (die von `privacy report`: `privacy_texts.rs`); `cli/templates/`: was `alligator new` schreibt (echter Code mit dem Namen `my-service`), `types/` darin: Hilfscode von `alligator types` |
| `ui/` | Desktop-App: React in `ui/src/`, Rust-Teil in `ui/src-tauri/` (Crate `alligator-ui`) |
| `interop/` | Prüfungen über alle drei Sprachen |
| `examples/` | Beispiele (Knoten, Browser, invite-chat) |
| `docs/` | die Anleitungen als Textseiten auf Englisch und Deutsch, aus den Quellen der Website erzeugt mit `node website/scripts/docs.ts`; nie von Hand ändern |
| `website/` | Website alligator.is: statischer Export mit Next.js, liest beim Bauen `spec/SPEC.md`, die Hilfetexte und das Icon der App und die API-Referenz aus den Kommentaren in `js/src`, `go`, `rust/src` |

Cargo-Workspace und `target/` liegen im Wurzelordner.

## Befehle

| Zweck | Befehl |
|---|---|
| Go | `cd go && go test ./...`, Formatierung `gofmt -l .` (muss leer sein) |
| TypeScript | `cd js && npm run check && npm test`; das npm-Paket, wie es ein Nutzer bekommt: `npm run check:pack` |
| Rust | `CARGO_BUILD_JOBS=2 cargo test -p alligator-is` (bzw. `-p alligator-is-cli`, `-p alligator-ui`), dazu `cargo clippy` und `cargo fmt --check` |
| App prüfen | `cd ui && npm run check && npm test` |
| App bauen | `cd ui && node node_modules/@tauri-apps/cli/tauri.js build --debug --no-bundle` → `target/debug/alligator-ui.exe` |
| Abnahme der App | `cd ui && npm run acceptance` (`-- --no-build --profile pq`); die App darf dabei nicht laufen, außer mit `ACCEPTANCE_BESIDE=1` (auch beim Bauen): dann bekommt sie eigene Ordner. Einladungen `ali1…` haben ein eigenes Skript: `node scripts/invite-check.ts` (`--no-build`) |
| Lizenzen der Abhängigkeiten | `node ui/scripts/licenses.ts --check` (wie in der CI) nach einem neuen oder aktualisierten Paket; bei einer Lizenz, die nicht in `ui/scripts/licenses/spdx.ts` steht, bricht es ab: erst lesen |
| Website | `cd website && npm ci && npm run build` → `website/out/`; Vorschau `npm run serve` |
| Textseiten der Anleitungen | `node website/scripts/docs.ts` nach jeder Änderung an `website/lib/start.ts`, `lib/examples.ts`, `lib/measurements.ts`, `lib/i18n/{en,de}.ts`, `website/content/` oder `cli/templates/`; `--check` wie in der CI |
| Interop | `node interop/run.ts` (baut die Treiber selbst); Teile einzeln, z. B. `node interop/websocket.ts`; `node interop/new.ts [--only rust,ts,go] [--packed]`: Services aus `alligator new`, mit `--packed` gegen die gepackten Bibliotheken wie nach einer Veröffentlichung; `node interop/new-app.ts [--only rust,ts,go]`: Apps aus `alligator new app`; `node interop/types.ts [--only …]`: Dateien von `alligator types`; `node interop/noise.ts [--cases 1000] [--seed <hex>]`: der eigene Noise-Code in TypeScript gegen `flynn/noise` und `snow` mit zufälligen Eingaben |
| Docker-Netze | `node interop/docker-nat.ts` (echte NATs), `… invite` (Einladungen), `… punch` (Hole Punching, TCP gegen QUIC je Art von Router, etwa 4 Minuten), `… dht` (eigene DHT, etwa 6 Minuten; `dht measure [<Teil>]`, `dht idle`), `… mainline` (Mainline-DHT gegen einen eigenen Testserver und eine Bibliothek, nie die echte; `mainline only <Text>`): je ein Container, nichts verlässt ihn |
| Hohe Last | `node interop/load.ts` (Aufrufe, Antwortzeiten, Daten, neue Verbindungen, Speicher, über TCP und QUIC; etwa 10 Minuten), `node interop/load-nodes.ts` (Überlast, hundert Knoten); `--quick` wie in der CI. Beides unter Linux in einem Container: `node interop/load-docker.ts load\|nodes [--idle <Minuten>]`, und `… net`: TCP und QUIC mit Verzögerung und Verlust, etwa 14 Minuten. Nur messen, wenn sonst nichts auf dem Rechner läuft |
| Kubernetes | `node interop/k8s-dht.ts` (eigene DHT, 27 Pods im Cluster von Docker Desktop, etwa 5 Minuten und davor der Bau der Treiber; `only <Text>`, `idle [<Minuten>]`): alles im Namespace `alligator-dht`, der danach wieder weg ist |

- In einem neuen Worktree fehlen die npm-Pakete: zuerst `npm ci` in `js/` und `ui/`, dann
  `npm run build` in `js/` (das Paket exportiert `js/dist/`; die CLI-Tests lösen `alligator/bin/node` dort auf).
- Höchstens drei Rust-Builds gleichzeitig auf diesem Rechner, je mit `CARGO_BUILD_JOBS=2`;
  mehr hat den Rechner schon zum Einfrieren gebracht.
- Der direkte WebSocket-Teil der Interop schlägt unter Last manchmal fehl. Erst allein
  wiederholen, bevor man einen Fehler sucht.

## Code-Stil

- Funktionen statt Klassen: einfache Datentypen (TS `type`, Structs mit öffentlichen Feldern),
  die Logik in freien Funktionen kleiner Themenmodule, Fabrikfunktionen geben einfache Objekte zurück.
  Methoden nur dort, wo ein Interface oder Trait sie verlangt (`net.Conn`, `error`, `Drop`, `Display` …).
- Gleiche Namen in allen drei Sprachen: `heldFor` / `HeldFor` / `held_for`. Eine Änderung am
  Protokoll kommt in TS, Go und Rust zugleich, mit Tests in allen drei.
- Kleine Dateien; neue Dateien möglichst unter 800 Zeilen.
- Code, Bezeichner, Kommentare und Commit-Nachrichten auf Englisch. `SPEC.md`, `PLANUNG.md`, `PLANUNG-ARCHIV.md`,
  `README.de.md` und `uebersicht.html` bleiben deutsch; `README.md` ist englisch. `README.fr.md`,
  `README.it.md`, `README.es.md` sind kurze Zusammenfassungen (ohne Links auf Seiten der Website, solange sie eine Vorschau ist); sie
  ändern sich nur, wenn sich Links, Ordner, Befehle zum Installieren oder Lizenz ändern. Jede README verweist auf
  die Spezifikation in ihrer Sprache und sagt, dass das deutsche Original gilt.
  `SPEC.<lang>.md` (en, fr, it, es) sind Übersetzungen von `SPEC.md`, das gilt: sie werden nicht
  bei jedem Schritt nachgezogen. Die erste Zeile jeder Übersetzung nennt den Stand von `SPEC.md`, aus dem sie entstand; hat sich
  `SPEC.md` seither geändert, sagt die Website das über der Übersetzung. Zum Nachziehen
  `git diff <Blob aus ihrer ersten Zeile> HEAD:spec/SPEC.md` übernehmen und den neuen Blob in
  diese Zeile setzen (`git rev-parse HEAD:spec/SPEC.md`). Meldungen an
  den Nutzer auf Deutsch.
- Protokollschlüssel immer englisch. Die Präfixe `admin.` und `node.` bleiben, auch in der Anzeige.
- Die App hat sechs Sprachen (`ui/src/texts/de.ts`, `en.ts`, `fr.ts`, `it.ts`, `es.ts`; `de-CH` wird aus dem Deutschen abgeleitet). Neue Texte kommen immer in alle fünf Dateien, in derselben Reihenfolge wie `en.ts`.
  Die App folgt dem Muster Dienste (`defineService`) + Shell mit Arbeitsbereichen + Erweiterungen.

## Arbeitsweise

- „PLANUNG 67“ oder „PLANUNG EL26“ in Code und Texten kann in beiden Dateien stehen: `git grep -n EL26 spec/PLANUNG*.md`. Ist ein
  Schritt fertig und in der SPEC, wandert sein Abschnitt nach `PLANUNG-ARCHIV.md`; was offen bleibt, kommt in die Liste „Offene Punkte“ in `PLANUNG.md`.
- Befunde gleich übernehmen: Nach jedem Schritt SPEC-Version erhöhen, PLANUNG („Erledigt …“,
  Befunde mit Kürzel wie `EL26`, `OF1`), das Protokoll in `README.de.md` („Stand“) und
  `uebersicht.html` nachziehen. Die Commit-Nachricht nennt den neuen Entwurf und sagt, ob sich
  Knoten des alten und des neuen Entwurfs noch verstehen; `SPEC.md` führt keine Liste der
  Entwürfe (Anhang D sagt nur das; eine kurze Liste je Version beginnt mit 2.0.0). `README.md`
  (englisch) ändert sich nur, wenn sich eine Funktion oder der Stand einer Phase in ihren
  Listen ändert.
- Nach jedem fertigen Schritt ein lokaler Commit. Kein Remote, kein Push, nichts auf GitHub.
- Zeilenenden: `.gitattributes` hält alles auf LF, auch mit `core.autocrlf=true`. Ein Worktree,
  der vor dieser Datei angelegt wurde, kann noch CRLF-Dateien haben (`git status` bleibt sauber,
  aber `gofmt -l` listet sie); dann auf LF umstellen, an Git ändert das nichts.
  `interop/run.ts` gilt für Git als Binärdatei (ein einzelnes CR darin) und behält CRLF.
- Tests und Prüfungen lauschen nur auf `127.0.0.1` und setzen `"mdns": false`.
- Neue Pakete nur, wenn sie in SPEC A.3 stehen; sonst erst fragen.
- Rust, Go und Node.js (LTS) bleiben auf der aktuellen stabilen Version: `rust-version`, `go.mod`, `engines`, `tool`
  in `cli/src/new.rs`, `cli/templates/`, die Anleitungen, `.github/workflows/`. Vor jeder Veröffentlichung nachsehen, auch
  ob das Image `rust:1-alpine` dieses Rust schon hat: Die Vorlage für Docker baut damit.
- Anleitungen und Webseite nennen die Sprachen in der Reihenfolge Rust, Go, Node.js (TypeScript).

## Was nie ins Repository oder in die Git-Geschichte darf

- Namen privater Projekte, lokale Pfade, Passwörter, Seeds, Tokens. Vor jedem Commit die
  hinzugefügten Zeilen des Diffs danach durchsuchen.
- Keine Dateien `*.seed`, `*.root`, Widerrufs- oder Token-Dateien, keine erzeugten Bilder
  (`ui/public/help/`), keine Binärdateien. Eine Ausnahme, vom Nutzer entschieden: die Bilder der
  App für die Anleitungen der Website (`website/public/shots/`, WebP, aufgenommen von
  `ui/scripts/help-shots.ts`); nur neu aufnehmen, wenn sich die App sichtbar ändert.
- Keine Kommentare der Art „übernommen aus …“.

## Sicherheit in der App

- Die Oberfläche hält nie Schlüssel. Signiert wird nur im Rust-Teil der App
  (`ui/src-tauri/src/signing.rs`); die Passphrase wird nur durchgereicht, nie gespeichert.
- Tokens, Einladungen und Rechte nie ganz in Meldungen, Toasts, Logs oder Commits zeigen.
