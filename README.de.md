# Alligator v2

English: [README.md](README.md) · Français: [README.fr.md](README.fr.md) · Italiano: [README.it.md](README.it.md) · Español: [README.es.md](README.es.md)

Verschlüsseltes P2P-RPC: Knoten bieten APIs an, Rechte (Biscuit-Tokens) entscheiden, wer sie
aufrufen darf. Die Verschlüsselung gilt Ende zu Ende, hybrid gegen Quantencomputer, mit wenig
Traffic. Umsetzung in TypeScript, Go und Rust.

**Alpha:** Alligator ist noch in Entwicklung, Fehler sind möglich. Format und API dürfen sich noch
ändern; nimm für alle Knoten dieselbe Version.

| Teil | Installieren |
|---|---|
| Desktop-App (Windows, Linux) | [Installer auf GitHub](https://github.com/alligator-is/alligator/releases), der Befehl ist dabei und liegt dort auch als einzelne Datei |
| Befehl `alligator` | `cargo install alligator-is-cli@2.0.0-alpha.6`, oder fertig gebaut: `cargo binstall alligator-is-cli@2.0.0-alpha.6` |
| TypeScript | `npm install alligator@latest` |
| Go | `go get alligator.is/go` |
| Rust | `cargo add alligator-is@2.0.0-alpha.6` |

**Hier anfangen:** [Loslegen](docs/de/start.md) führt in wenigen Minuten zum ersten eigenen Service, die
[Anleitungen](docs/de/README.md) gehen von da an Schritt für Schritt weiter.

- `spec/SPEC.md` – Spezifikation (Entwurf); `spec/SPEC.en.md`, `.fr.md`, `.it.md`, `.es.md` sind Übersetzungen
- `spec/PLANUNG.md` – woran gearbeitet wird, offene Punkte, Vorschläge
- `spec/PLANUNG-ARCHIV.md` – erledigte Schritte mit Befunden und Entscheidungen (Abschnitte 1 bis 74 und mehr)
- `spec/uebersicht.html` – Zusammenfassung zum Lesen
- `docs/` – die Anleitungen als Textseiten, [deutsch](docs/de/README.md) und [englisch](docs/en/README.md) (erzeugt von `website/scripts/docs.ts`)
- `spec/vectors/` – Testvektoren, von allen drei Sprachen geprüft (erzeugt von `go/cmd/vectors`)
- `js/` – npm-Paket `alligator`, TypeScript (Node ≥ 26 führt es direkt aus; das Paket liefert mit `npm run build` übersetztes JavaScript)
- `go/` – Go-Modul `alligator.is/go` (Referenz für die Testvektoren), Programm `alligator-node`
- `rust/` – Bibliothek, Crate `alligator-is` (im Code `alligator`)
- `cli/` – der Befehl `alligator` (Rust, nutzt `rust/`)
- `interop/` – Tests über die Sprachen hinweg; `examples/` – Beispiele; `website/` – die Website alligator.is
- `ui/` – Desktop-App mit Tauri und React (Befehl `alligator ui`)

Rust ist ein Workspace im Wurzelordner (`Cargo.toml`, `Cargo.lock`, `target/`).

Stil: einfache Daten, alle Logik in Funktionen, keine Klassen.

## Tests

```
cd go   && go test ./...
cd js   && npm install && npm run build && npm test && npm run check
cd js   && npm run check:pack    # das npm-Paket gepackt, als Kopie installiert und aufgerufen
cargo test                       # im Wurzelordner: Bibliothek und Befehl (braucht js/dist/)
```

Testvektoren neu erzeugen: `cd go && go run ./cmd/vectors ../spec/vectors`
(Zustandsautomat: `python spec/vectors/call-states.py spec/vectors/call-states.json`, ein eigenes
Modell außerhalb der drei Implementierungen)

Interop (jede Sprache als Client gegen jede als Server, beide Profile):
`node interop/run.ts` (nur ein Profil: `--classic` oder `--pq`)

## Lizenz

- Code (`js/`, `go/`, `rust/`, `cli/`, `ui/` mit `ui/src-tauri/`, `interop/`, `examples/`,
  `website/`): nach Wahl unter [MIT](LICENSE-MIT) oder [Apache-2.0](LICENSE-APACHE), kurz
  `MIT OR Apache-2.0`. Auch kommerzielle Nutzung ist erlaubt; Apache-2.0 enthält zusätzlich
  eine Patentlizenz.
- Spezifikation und Dokumentation (`spec/`, `docs/`, die README-Dateien, die Texte der Website):
  [CC BY 4.0](spec/LICENSE), Weitergabe und Bearbeitung mit Namensnennung. Codebeispiele darin
  dürfen auch unter `MIT OR Apache-2.0` verwendet werden.
- Testvektoren (`spec/vectors/*.json`): [CC0 1.0](spec/vectors/LICENSE), ohne Bedingungen,
  damit andere Implementierungen sie in ihre Tests übernehmen können.
- Beiträge: Was jemand zur Aufnahme beiträgt, steht ohne weitere Bedingungen unter denselben
  Lizenzen (Code unter `MIT OR Apache-2.0`, Texte unter CC BY 4.0), sofern nicht ausdrücklich
  anders angegeben.
- Der Name „Alligator“ ist von diesen Lizenzen nicht erfasst. Sie erlauben die Nutzung von
  Code und Texten, nicht die des Namens; ein Hinweis auf die Herkunft bleibt erlaubt.

## Stand

Phase 1:
- 1.1 Identität: Peer-ID in beiden Profilen, Textform, Ed25519 → X25519, Schlüsselprüfung,
  statischer ML-KEM-768-Schlüssel (`vectors/identity.json`).
- 1.2 Noise IK: Handshake mit HELLO und Transport, bytegleich in allen drei Sprachen
  (`vectors/noise-ik.json`), dazu der IK-Vektor aus cacophony (`vectors/cacophony-ik.json`).
- 1.3 Transport über TCP: Längenpräfix, Handshake mit Zeitgrenze, stilles Scheitern,
  Verbindungsfehler; Test-Peers und Interop über alle 9 Kombinationen.
- 1.4 CBOR und Frames: eigener kanonischer Codec nach dem Wertemodell (PLANUNG.md,
  Abschnitt 13), alle 7 Frame-Typen, strenge Prüfung nach Anhang C (`vectors/frames.json`).
- 1.5 HELLO im Profil `classic`: feste Größe ab Metadaten-Stufe 1, Aushandlung der Stufe,
  Prüfung Peer-ID ↔ statischer Schlüssel, Sendesperre des Responders (`vectors/hello.json`);
  Interop mit echtem HELLO.
- 1.6 Manifest: Codieren und strenges Lesen, `manifest-hash`, Prüfung des
  `$manifest`-Ergebnisses, Cache nach (Peer-ID, Hash) mit LRU (`vectors/manifest.json`).
- 1.7 Aufrufe mit kind 0 nach Anhang E: IDs nach Parität, Abbruch mit 499, Fehlercodes,
  429, Sendesperre, `$manifest`, `$describe`, Aufruf über den Namen, Idle-Timeout; Grenzen
  für Verbindungen nach 9.2. Interop mit echten Aufrufen in beide Richtungen.
- 1.8 Bündelung: Frames aus einem Tick gehen in einer Noise-Nachricht hinaus (bis
  65519 Byte), dazu das Padding der Datenphase nach Stufe 1 (Padmé, `vectors/padding.json`).
- 1.9 Interop-Matrix: `node interop/run.ts` prüft alle 9 Kombinationen mit Aufrufen,
  Byte-Zählung über einen Proxy (Handshake 222 Byte, `echo("hi")` 26/24 Byte in Stufe 0;
  498 und 82/82 in Stufe 1) und Negativtests.

Phase 1 ist abgeschlossen und an SPEC 0.11 angeglichen (höchstens 64 eigene offene
Aufrufe, Stufe 2 abgelehnt, Fehlertexte an Zeichengrenzen gekürzt).

Phase 1b (Profil `pq`, SPEC 4.1):
- Drei ML-KEM-768-Austausche in den HELLO-Payloads (ephemer und an beide statischen
  Schlüssel), neue Transport-Schlüssel per HKDF aus Noise-Split, `h` und den drei
  Geheimnissen; Cache statischer Schlüssel (LRU, 10 000) mit Abruf und Neuaufbau.
- `vectors/noise-ik-pq.json` mit 5 Fällen; jede Sprache spielt beide Seiten dagegen.
- Interop in beiden Profilen (18 Kombinationen): pq erster Kontakt 9632 Byte, danach
  4720 Byte (Stufe 1: 10180 und 4994), genau wie in der SPEC. Die Test-Peers verwenden
  `pq` als Standard.

Die Befunde aus Phase 1b (PLANUNG.md, Abschnitt 19) stehen in SPEC 0.12.

Phase 2 (Streams, Credits, `notify`):
- 2.1 Zustandsautomat eines Aufrufs nach Anhang E als reine Funktion, mit Credits
  (`callstate`), geprüft gegen `vectors/call-states.json` (42 Fälle). Die Befunde
  (PLANUNG.md, Abschnitt 21) stehen in SPEC 0.13.
- 2.2 Credits in der Verbindung: Jeder Aufruf läuft über den Automaten; Streams mit
  kind 1 bis 3 und vorläufigen Funktionen (`OpenStream`/`openStream`/`open_stream`,
  Senden, Lesen, Ergebnis, Abbruch). Ohne Credit wartet der Sender, nach 8 abgeholten
  Items geht `CREDIT 8` hinaus, zu viele Items → `ERROR 400`. Die Befunde
  (PLANUNG.md, Abschnitt 22) stehen in SPEC 0.14.
- 2.3 NOTIFY (kind 4): Senden (`Notify`/`notify`) und Handler in allen drei Sprachen;
  falsch adressierte `NOTIFY`s werden still verworfen, ein `CALL` an kind 4 bekommt
  `ERROR 400`; laufende NOTIFY-Handler zählen zur Grenze offener Aufrufe. Die Befunde
  (PLANUNG.md, Abschnitt 23) stehen in SPEC 0.15.
- 2.4 API in TypeScript (`js/src/api.ts`): `call`, `notify`, `source` (async iterable
  mit `.result`), `sink` (Array oder async iterable), `duplex`; Abbruch über
  `AbortSignal`, `cancel()` oder `break`. Beispiel: `node examples/streams.ts` (im Ordner
  `js`). Die Befunde (PLANUNG.md, Abschnitt 24) stehen in SPEC 0.16.
- 2.5 API in Go (`go/api.go`): `Call`, `Notify`, `Source`, `Sink`, `Duplex`, `Items`;
  Handler für Streams `(ctx, req, in, out)`, in TS jetzt `(call, input, output, signal)`;
  Hook `OnHandlerError`. Beispiel: `go run ./examples/streams` (im Ordner `go`).
  Die Befunde (PLANUNG.md, Abschnitt 25) stehen in SPEC 0.17.
- 2.5r API in Rust (`rust/src/api.rs`): `call`, `notify`, `source`, `sink`, `duplex`;
  Handler für Streams `(call, input, output)` mit `input_next`/`output_send`; Abbruch
  durch `drop`; Hook `on_handler_error`. Beispiel: `cargo run --example streams` (im
  Ordner `rust`). Die Befunde (PLANUNG.md, Abschnitt 26) stehen in SPEC 0.18.
- 2.6 Verbindungsverwaltung in allen drei Sprachen: ein Pool pro Peer-ID
  (`pool.ts`, `pool.go`, `pool.rs`), doppelte Verbindungen nach SPEC 5.2 (die
  unterlegene wird abgebaut, sobald keine Aufrufe mehr offen sind), Byte-Budget 8 MB
  pro Verbindung, HELLO ohne Manifest-Hash = Hash des leeren Manifests. Die Befunde
  stehen in SPEC 0.19 (PLANUNG.md, Abschnitt 27); der Transportpuffer in TS ist auf
  256 KB gesenkt.
- 2.7 Fuzzing von CBOR, Frames, HELLO, Manifest, Peer-ID und Automat in allen drei
  Sprachen: Go mit `go test -fuzz` (`fuzz_test.go`), TS (`src/fuzz.test.ts`) und Rust
  (`tests/fuzz.rs`) mit eigenem, geseedetem Mutator; Gegenprüfung über
  `vectors/fuzz-corpus.json` (`go run ./cmd/fuzzcorpus`). Kein Fehler gefunden. Die
  Befunde (PLANUNG.md, Abschnitt 28) stehen in SPEC 0.20.
- 2.8 Interop für Phase 2: `node interop/run.ts` prüft in allen 18 Kombinationen
  zusätzlich Source/Sink mit 10 000 Items, Duplex, NOTIFY, Abbruch und Abbruch-Sturm,
  langsamen Leser, 65 gleichzeitige Aufrufe (429) und die Stream-Bytes (100 × `"hi"`:
  6 Noise-Nachrichten, 709 Byte); pro Server mit rohen Frames Credit-Verletzung (400),
  genau ein `ERROR 499` nach dem Abbruch und die Grenzen für Verbindungen (S1).
  TS bündelt Items eines Handlers jetzt über `setImmediate`. Die Befunde (PLANUNG.md,
  Abschnitt 29) stehen in SPEC 0.21.

Phase 2 ist abgeschlossen: Alle Abnahmekriterien aus PLANUNG.md, Abschnitt 4.3, sind in
allen 18 Kombinationen erfüllt. Als Nächstes steht Phase 2b (Metadaten-Stufe 2) bzw.
Phase 3 (Biscuit) an.

Phase 3 (Rechte mit Biscuit):
- 3.0 Spike mit `biscuit-go` 2.2.3, `biscuit-auth` 7.0.0 und `biscuit-wasm` 0.7.0
  (`go run ./cmd/biscuitspike`, `cargo run --example biscuit_spike`,
  `node spike/biscuit.ts`): Tokens aus jeder Sprache werden in jeder gleich
  entschieden, wenn Blöcke über Version 3 abgelehnt werden; ein Token hat 319–321 Byte.
  `biscuit-wasm` lädt in Node 24 ohne Flag. Die Befunde (PLANUNG.md, Abschnitt 30)
  stehen in SPEC 0.22.
- 3.1 `alligator-admin` (im Monorepo unter `alligator/admin`, TypeScript ohne Build):
  `root init/show`, `token issue/show/attenuate/revoke`; Schlüssel nur verschlüsselt
  (Argon2id, XChaCha20-Poly1305) und nur im lokalen Node-Prozess. Vorprüfung der Tokens
  (SPEC 8.2) in TS, Go und Rust mit gemeinsamen Vektoren; Tokens aus dem Werkzeug werden
  in Go und Rust gleich entschieden. Die Befunde (PLANUNG.md, Abschnitt 31) stehen in
  SPEC 0.23; die Textform eines Tokens darf im Profil `pq` jetzt ohne Root-Schlüssel
  auskommen (11.2).
- 3.2 Konfiguration der Knoten: `node.json` (Seed-Datei, `appKey`, Profil, Adressen,
  Roots, Modus, Grenzen) und `access.datalog` (nur `group_right`/`group_prefix`) werden
  in TS, Go und Rust gleich geprüft, mit 38 gemeinsamen Vektoren (`vectors/config.json`).
  Die Peers starten mit `--config node.json` und prüfen mit `--check`; Beispiel in
  `examples/node/`, im Admin `node init` und `node check`. Die Befunde (PLANUNG.md,
  Abschnitt 32) stehen in SPEC 0.24, das Format als neuer Abschnitt 11.4.
- 3.3 Authorizer: Tokens werden beim Vorlegen geprüft (Vorprüfung, Root, Widerruf, im
  Profil `pq` das Siegel) und jeder Aufruf mit den Facts aus 8.3 gegen die Policies aus
  8.5 entschieden, mit Cache (60 s, nicht bei `arg` und nicht nach einer Laufgrenze), in
  TS, Go und Rust mit gemeinsamen Vektoren (`vectors/authorizer.json`). Die Vorprüfung
  prüft jetzt jedes Protobuf-Feld gegen Datalog v3.0, weil biscuit-auth Arrays in
  Blöcke mit Version 3 schreibt. Rust lehnt im Profil `pq` noch ab (ML-DSA fehlt, T9).
  Die Befunde (PLANUNG.md, Abschnitt 33) stehen in SPEC 0.25: Schreibweise und
  Positivliste für Datalog v3.0 (8.2), Abbildung der Argumente (8.3), Cache pro Peer
  (8.5) und die Facts-Grenze ohne lokale Facts (9.2).
- 3.4 Tokens übertragen: Die Aufrufschicht lädt die Tokens aus dem HELLO (aus dem
  Speicher `tokens/<ref>` oder mit `$token`), beantwortet `$token` und `$present`,
  stellt im geschlossenen Modus alles bis zur Zulassung zurück (Frist 10 s) und prüft
  jede Anwendungsmethode (403). Ein Token zählt nur, wenn `holder` die Peer-ID des
  Vorlegenden ist. Interop: Token vom Admin, jede Sprache als Client und als Server
  (9/9). Die Befunde (PLANUNG.md, Abschnitt 34) stehen in SPEC 0.26: Fehlercodes von
  `$token`/`$present` (7.1), Holder beim Vorlegen (8.7), Regeln für zurückgestellte
  Aufrufe und Zulassung pro Peer (8.10), Format von `tokens/` (11.4).
- 3.5 Widerruf: Einträge werden streng geprüft (classic und pq; Rust nur classic,
  pq bis ML-DSA abgelehnt), pro Root gespeichert (`revocations/<root-id>`) und über
  `$revocations` weitergegeben. Jeder Knoten fragt jeden Root höchstens einmal pro
  Intervall bei der Gegenseite ab; ein widerrufenes Token wird danach sofort mit 403
  abgelehnt. Vektoren in `vectors/revocation.json`. Interop: Widerruf 9/9. Die
  Befunde (PLANUNG.md, Abschnitt 35) stehen in SPEC 0.27: strenge Prüfung und
  Ergebnisse (8.8), Antwort `null` für unbekannte Roots (7.1), Abfrage pro Root,
  Frist nur bis zur Zulassung (8.10), Format von `revocations/` (11.4).
- 3.6 Audit-Log: Jeder Knoten protokolliert abgelehnte Aufrufe (403), ungültige Tokens,
  Verbindungsfehler und abgewiesene Verbindungen, mit pseudonymer Peer-ID (wechselnder
  log-key), IP-Adresse nur bei Ereignissen der Verbindung, Kürzung nach 7 und Löschen
  nach 30 Tagen, Rate-Limit 100 pro Sekunde. Gleiches Format in allen drei Sprachen
  (`vectors/audit.json`); Interop liest die Dateien jedes Servers. Befunde in
  PLANUNG.md, Abschnitt 36, übernommen in SPEC 0.28.

Phase 3 ist abgeschlossen (Profil `classic`): Alle Abnahmekriterien aus PLANUNG.md,
Abschnitt 5.3, sind erfüllt. Das Beispiel aus SPEC 8.9 läuft in allen 9 Kombinationen. Ein
Token mit `!=` wird überall mit `precheck:version` abgelehnt. Ein Peer ohne Rechte bekommt
kein Manifest und wird nach 10 s getrennt. Eine warme Verbindung mit Token kostet 18 Byte
mehr und keine weitere Nachricht. Im Profil `pq` fehlt noch ML-DSA in Rust. Befunde in
PLANUNG.md, Abschnitt 37, übernommen in SPEC 0.29. Als Nächstes Phase 3b (Admin-API).

Phase 3b (Admin-API, Schritte in PLANUNG.md, Abschnitt 5b):
- 3b.0 Knoten aus `node.json`: `nodeFromConfig` in allen drei Sprachen baut Zugang
  (Roots, Modus, `access.datalog`), Grenzen und die Speicher `tokens/`, `revocations/`,
  `audit/` neben der Datei; neue Grenze `admissionS`. Die Test-Peers starten mit
  `--config` vollständig daraus (Interop 9/9). Befunde in PLANUNG.md, Abschnitt 38,
  übernommen in SPEC 0.30.
- 3b.1 Admin-API lesen: `admin.status`, `admin.peers` und `admin.log` (Dateien und
  Speicher, `live`) in allen drei Sprachen; im Interop antworten alle 9 Kombinationen
  gleich. Befunde in PLANUNG.md, Abschnitt 39, übernommen in SPEC 0.31.
- 3b.2 Admin-API schreiben: `admin.roots.*`, `admin.groups.*`, `admin.tokens.*`,
  `admin.revocations.put`, `admin.config.get/set` in allen drei Sprachen; wirkt sofort und
  bleibt nach dem Neustart. Übernahme-Schutz: `admin.roots.*` und `admin.config.set` über
  das Netz nur mit `adminRemote: true` und `right("…")`. Interop 9/9 gleich. Befunde in
  PLANUNG.md, Abschnitt 40, übernommen in SPEC 0.32.
- 3b.3 Lokaler Transport: Named Pipe (Windows, nur der eigene Benutzer) bzw. Unix-Socket
  mit demselben Handshake; dort ist jeder Aufruf ohne Token erlaubt, so setzt man die
  ersten Roots eines frischen Knotens. Die Test-Peers lauschen mit `--config` auch lokal
  (`--local`). Interop 9/9 gleich. Befunde in PLANUNG.md, Abschnitt 41,
  übernommen in SPEC 0.33.
- 3b.4 Schemas: `$describe` liefert Schemas für alle `admin.*`; der Knoten prüft die
  Argumente nach der Berechtigung und antwortet mit `ERROR 400` und dem Pfad des ersten
  Verstoßes (`args[0].x: unknown`). Gemeinsame Vektoren `vectors/schema.json`, Interop
  9/9 gleich. Befunde in PLANUNG.md, Abschnitt 42, übernommen in SPEC 0.34.
- 3b.5 `alligator-admin node …`: `whoami`, `connect`, `status`, `peers`, `log`, `roots`,
  `groups`, `tokens`, `revocations put`, `config`, `call`; Ziel lokal (`--node node.json`)
  oder über das Netz (`--peer`, `--addr`, `--token`). Test im Admin gegen frische Knoten in
  TS, Go und Rust, gleiche Ausgaben. Befunde in PLANUNG.md, Abschnitt 43, übernommen in
  SPEC 0.35.
- 3b.6 Auskunft und Löschung: `admin.privacy.export` und `.delete` (13.4) in allen drei
  Sprachen; Tokens, Log-Einträge (über das Pseudonym), Verbindungen und statischer
  Schlüssel. Löschen entfernt Tokens und Schlüssel, Log und Widerrufe bleiben bis zum Ende
  ihrer Frist. `alligator-admin node privacy export|delete` mit gleichen Zeilen gegen TS,
  Go und Rust. Befunde in PLANUNG.md, Abschnitt 44, übernommen in SPEC 0.36.
- **Abnahme Phase 3b** (2026-12-21, Profil `classic`): `admin/src/abnahme.test.ts` richtet
  mit einem frischen Root drei frische Knoten (JS, Go, Rust) nur mit `alligator-admin` ein:
  Token ausstellen, Aufruf erlaubt, Widerruf, danach 403; Übernahme-Schutz über das Netz;
  alle 17 `admin.*`-Methoden mit denselben CBOR-Bytes und 400 bei ungültigen Argumenten.
  Befunde in PLANUNG.md, Abschnitt 45, übernommen in SPEC 0.37.
- Offenes aus 3b.5 umgesetzt: lokale Verbindungen ohne Grenzen pro IP (`connectionsPerIp`,
  `handshakeRate`) in allen drei Sprachen; die Befehlszeile nimmt lokal `admin.seed`.
  SPEC 0.38 (A.5).
- **Phase 4** (Adressen und Discovery) läuft. 4.1 (Textform der Peer-ID) war schon in 1.1
  erledigt. 4.2: Multiaddr als eigene Teilmenge in allen drei Sprachen (`ip4`, `ip6`, `dns`,
  `dns4`, `dns6`, `tcp`, `unix`, `alg-relay`) mit `vectors/multiaddr.json`; Verbinden über eine
  Adressliste mit Happy Eyeballs (250 ms Versatz). Befunde in PLANUNG.md, Abschnitt 46,
  übernommen in SPEC 0.39.
- 4.3: Adress-Record (COSE_Sign1 mit Ed25519, `external_aad`, `seq` in ms) erzeugen, streng
  prüfen und speichern („höchste seq gewinnt“) in allen drei Sprachen;
  `vectors/address-record.json`. Befunde in PLANUNG.md, Abschnitt 47, übernommen in
  SPEC 0.40.
- Ed25519-Regel (SPEC 1) im Code: Peer-IDs und Root-IDs ohne Torsionsanteil in allen
  drei Sprachen; JS prüft Records und Widerrufe mit `zip215: false` und R ohne
  Torsionsanteil; Vektoren mit Torsionsanteil; SPEC 0.41 (A.5).
- 4.4: Tickets `alg1…` erzeugen und streng lesen in allen drei Sprachen
  (`vectors/ticket.json`); `alligator-admin ticket create/show [--qr]` mit eigenem
  QR-Encoder. Befunde in PLANUNG.md, Abschnitt 48, übernommen in SPEC 0.42.
- Offene Punkte, Teil 1: CALLs warten auf die Tokens aus dem HELLO, Datalog wird nach
  Zeitablauf einmal wiederholt, Token-Text in Go streng, Widerrufs-Vektoren
  reproduzierbar. PLANUNG.md, Abschnitt 49; SPEC 0.43.
- ML-DSA-65 in Rust (`ml-dsa` 0.1.3): Siegel und pq-Widerrufe in allen drei Sprachen;
  `roots/<root-id>.pq` wird beim Start gelesen und mit dem ersten Token gelernt;
  Zugang, Widerruf und die Abnahmen 3 und 3b im Interop auch im Profil `pq`;
  `metadata` in `node.json` und `admin.config.*`. PLANUNG.md, Abschnitt 50; SPEC 0.44.
- Offene Punkte, Teil 2: Schlüssel `local` in `node.json`; Audit-Log räumt täglich auf
  und kürzt kaputte Tagesdateien; Widerrufe mit lückenloser `seq` und Vergessen nach
  `bis`; Schemas werden beim Anlegen geprüft, Items gegen `input`; JS bricht übrige
  Verbindungsversuche ab. PLANUNG.md, Abschnitt 51; SPEC 0.45.
- `$lookup` (Schritt 4.5): Jeder Knoten erstellt seinen eigenen Adress-Record (`announce` in
  `node.json`, sonst die öffentlichen Adressen aus `listen`) und beantwortet `$lookup` aus
  dem Speicher oder mit einem Hop über eine direkte Verbindung. Adressbereiche nach
  Tabelle; Interop „A findet C über B“ in 18 Kombinationen. Test-Peers und Admin nehmen
  Multiaddrs. PLANUNG.md, Abschnitt 52; SPEC 0.46.
- mDNS (Schritt 4.6), selbst gebaut: Ein Knoten antwortet im LAN nur auf gezielte Fragen nach
  seiner täglich wechselnden verdeckten ID, per Unicast mit Port und Adressen. Getestet
  per Loopback unter Windows und mit echtem Multicast in Kubernetes
  (`node interop/k8s-mdns.ts`). PLANUNG.md, Abschnitt 53; SPEC 0.47.
- pkarr (Schritt 4.7), selbst gebaut und standardmäßig aus: Ein Knoten legt sein Ticket
  verschlüsselt und signiert bei einem pkarr-Relay ab (`pkarr` in `node.json`); wer den
  `appKey` hat, findet ihn weltweit nur mit der Peer-ID. Getestet mit einem eigenen Relay
  auf 127.0.0.1. PLANUNG.md, Abschnitt 54; SPEC 0.48.
- Umbenennung (2026-12-21): **Alligator v2** im Ordner `core/` (Go-Modul und Rust-Crate
  `alligator`, JS `@alligator/core`); Protokoll-Strings `alligator/2 …`; aller Code und die
  Protokoll-Attribute englisch. pkarr nur mit eigenen Relays, keine Mainline-DHT.
  PLANUNG.md, Abschnitt 55; SPEC 0.49.
- Admin Deutsch und Englisch nach Systemsprache (`--lang de|en`), `token revoke --until`,
  `node methods`; gemeinsamer Befehl `alligator` eingeplant. PLANUNG.md, Abschnitt 56;
  SPEC 0.50.
- Ausgaben prüfen: Ergebnis und Stream-Items gegen `result`/`item` aus `$describe`, beim
  Aufgerufenen immer, beim Aufrufer mit `validate`; Lastverteilung nur auf Wunsch; `runNode`
  startet einen Knoten aus `node.json`. PLANUNG.md, Abschnitt 57; SPEC 0.51.
- Ein Befehl `alligator` statt `alligator-admin`, neu `alligator run [node.json]`
  startet einen Knoten. PLANUNG.md, Abschnitt 58; SPEC 0.52.
- `alligator` in Rust (ersetzt die TS-Fassung, Ordner `admin/` entfernt):
  `cargo build --bin alligator` in `rust/`. `alligator run [node.json] [--engine
  rust|node|go]` startet einen Knoten im Prozess, in Node.js mit TS-Modulen oder in Go
  (`go/cmd/alligator-node`); neu in der Bibliothek `run_node`, `issue` (Root-Datei,
  Tokens, Widerrufe) und `qr`, in Go `RunNode`. Oberfläche später als Tauri-App mit React.
  PLANUNG.md, Abschnitt 59; SPEC 0.53.
- Ordner neu aufgeteilt (ohne `core/`): `spec/`, `js/`, `go/`, `rust/`, `cli/`, `interop/`,
  `examples/`; Rust-Workspace im Wurzelordner. PLANUNG.md, Abschnitt 60; SPEC 0.54.
- Desktop-App (Phase 5.1) in `ui/`: Tauri 2 mit React und Fluent UI im Stil der
  Oberfläche mit Erweiterungen und Docks (grün, dunkel oder hell, deutsch oder englisch). Knoten
  verbinden, Status, Methoden aus `$describe` aufrufen. Bauen: `npm install` und
  `npx tauri build --debug --no-bundle` in `ui/`; starten mit `alligator ui`.
  PLANUNG.md, Abschnitt 61; SPEC 0.55.
- App, Schritt 5.2: Peers und Log live, Arbeitsbereich „Zugang“ mit Roots, Gruppen,
  Tokens, Widerrufen, Konfiguration und Datenschutz; Source-Streams im Methoden-Panel.
  PLANUNG.md, Abschnitt 61; SPEC 0.56.
- App, Schritt 5.3: Arbeitsbereich „Signieren“ – Root-Datei erstellen und entsperren,
  Tokens ausstellen, prüfen, einschränken und widerrufen, Tickets mit QR-Code; der Schlüssel
  bleibt im Rust-Teil, ein entsperrter Root sperrt sich nach 15 Minuten. Monaco für Datalog
  und Argumente. Die App startet hell. PLANUNG.md, Abschnitt 61; SPEC 0.57.
- App, Schritt 5.4: Arbeitsbereich „Betrieb“ – Knoten starten und stoppen wie mit
  `alligator run` (Rust im Prozess, Node.js und Go als Kindprozesse), Ausgabe live, neuer
  Knoten wie `alligator node init`, `node.json` im Editor mit Schema und Prüfung. Symbol im
  Infobereich; mit laufenden Knoten versteckt Schließen das Fenster nur. PLANUNG.md,
  Abschnitt 61; SPEC 0.58.
- Auslieferung, Schritt 5.5: Installer (NSIS, `npm run bundle` in `ui/`), signierte Updates
  aus der App (`alligator release sign|show|trust`, SPEC 11.5), Start beim Anmelden, Knoten
  mit der App starten; Engines enden mit `alligator run` und der App (Job-Objekt).
  PLANUNG.md, Abschnitt 61; SPEC 0.59.
- Abnahme Phase 5, Schritt 5.6: `npm run acceptance` in `ui/` spielt den ganzen Ablauf in der
  echten App durch (Root, Knoten in TS, Go und Rust, Token, über das Netz, Widerruf, 403), in
  beiden Profilen. IDs, Passphrasen und Tokens mit Auge und Kopieren. PLANUNG.md, Abschnitte
  61 und 62; SPEC 0.60.
- Oberfläche, Schritt 5.7: Übersicht als Startseite mit Netz-Graph, Statuszeile, Befehlspalette
  (Ctrl+K), Assistent „Erstes Netz“, Formulare aus `$describe`, Dateien und Binärdaten bei
  Methoden (über Streams), Zeitleiste und Rechte-Matrix der ausgestellten Tokens. Nachtrag:
  Formulare mit Einträgen, optionalen Feldern und Formen (`union`), Formate bei Bytes
  (`media`), Geheimes und auf Wunsch IDs verdeckt, Mitte je Arbeitsbereich, Übersicht mit
  Karten je Knoten. PLANUNG.md, Abschnitte 63 und 64; SPEC 0.62.
- App: Ordner und Dateien lassen sich überall, wo ein Pfad steht, mit dem Dialog des Systems
  auswählen (Erstes Netz, neuer Knoten, `node.json`, Root-Datei, Widerrufe, Dateien bei
  Methoden). Beim Anlegen eines Roots schlägt „Passphrase erzeugen“ eine starke Passphrase
  vor; mindestens 12 Zeichen auch im Assistenten.
- App, Sicherung: Der Assistent „Erstes Netz einrichten“ schlägt Ordner und Passphrase vor
  (Rest unter „Erweitert“), sichert am Ende den ganzen Netz-Ordner und druckt ein
  Notfallblatt mit Passphrase, Root-ID und App-Key; „Aus Sicherung wiederherstellen“
  kopiert ihn zurück, startet den Knoten und verbindet die App. Unter „Zugang“ sichert
  „Sicherung erstellen“ eine Root-Datei mit `.id` und `.revocations`.
- App, Aufbau: drei Bereiche, Übersicht (große Knöpfe), Knoten (eine Liste der gestarteten
  und verbundenen Knoten; selbst gestartete verbindet die App von allein) und Zugang (Recht
  vergeben, die Passphrase fragt ein kleiner Dialog beim Unterschreiben). Sprache, Design,
  Autostart und Updates liegen hinter dem Zahnrad.
- App, Zugang: „Wer darf was“ getrennt nach anderen Geräten und eigenen Knoten, mit Entziehen und Erneuern;
  „Gerät einladen“ in drei Schritten (welches Gerät, was, wie lange) ergibt eine Einladung zum
  Kopieren; „Gerät verbinden“ hat dafür nur noch ein Feld „Einladung“.
- App ohne Expertenansicht: Weiteres steht als aufklappbarer Abschnitt dort, wo es gebraucht wird
  („Mehr zu diesem Knoten“, unten in „Zugang“); Methoden probiert man mit einem Formular aus.
- Lastverteilung, Schritt 4e.1: Auswahl des Anbieters als reine Funktionen in TS, Go und
  Rust, gleich nach `vectors/balance.json` (Filtern nach `must`, Stufen, erwartete
  Wartezeit, zwei gewichtet ziehen, fest nach Schlüssel, reihum, Pausen nach Ausfällen,
  Wiederholen). Schlüssel späterer Versionen gelten unter `must` als nicht erfüllt, damit
  z. B. Gruppen als Bedarf ohne neue Protokollversion dazukommen. PLANUNG.md, Abschnitt
  65; SPEC 0.63.
- Lastverteilung, Schritt 4e.2: Knoten melden mit `"load": true` in `node.json` ihre freie
  CPU, ihren freien Arbeitsspeicher und ihre freie Bandbreite (`node.load.get`, `node.load.watch`)
  samt Ausstattung aus `hw`; nur an Peers, die dort eine Anwendungsmethode aufrufen
  dürfen. Die Präfixe `admin.` und `node.` gehören dem Knoten. SPEC 0.64.
- Lastverteilung, Schritt 4e.3: verteilte Aufrufe in TS, Go und Rust. Ein Verteiler
  (`createBalancer`) wählt unter den verbundenen Anbietern einer Methode, folgt ihren
  Lastmeldungen und wiederholt bei einem anderen Anbieter, wo das sicher ist:
  `balancedCall(b, "image.render", args, {needs: {important: ["gpu"]}})`, dazu
  `balancedSource`, `balancedSink`, `balancedDuplex`, `balancedNotify`. Mit `only` nur
  eine feste Liste. SPEC 0.65.
- Lastverteilung, Schritt 4e.4: `alligator node call <methode> --balance --node a/node.json
  --node b/node.json [--mode roundRobin] [--repeat n]` verteilt über mehrere Knoten,
  `--candidates` zeigt die Rangfolge. Interop: Aufrufer in TS, Go und Rust verteilen über
  Anbieter in allen drei Sprachen (`node interop/balance.ts`). SPEC 0.66.
- Lastverteilung, Schritt 4e.5: In der App zeigt jede Methode (ab zwei verbundenen Knoten)
  „Lastverteilung: Kandidaten“ mit Rangfolge, Auslastung als farbige Balken und „Verteilt
  aufrufen“; Knotenkarten zeigen die Auslastung, sobald ein Knoten sie meldet. SPEC 0.67.
- Ströme im Befehl: `alligator node call` richtet sich nach der Art der Methode. Source
  zeigt Items als Zeilen (`--out datei` für Bytes), Sink und Duplex senden `--in datei`
  oder Zeilen der Eingabe, Notify zeigt nichts; auch mit `--balance`. SPEC 0.68.
- Sanftes Schließen (`closeRpcGracefully` und Gegenstücke): Was noch wartet, geht hinaus,
  dann schließt die Senderichtung; ein Notify kurz vor dem Ende geht nicht mehr verloren.
  SPEC 0.69.
- Lebendigkeit: TCP-Keepalive, `$ping` nur bei offenen Aufrufen (verschwundene Gegenstelle →
  `502` nach etwa 60 s), Höchstdauer für Aufrufe (`limits.handlerTimeoutS`, `timeoutS` je
  Methode, danach `504`); Streams dürfen beliebig lange pausieren. SPEC 0.70.
- Phase 4b begonnen: `node.nat.observed` (eigene Adresse, wie andere sie sehen) und
  `node.nat.dialback` (Rückruf, ob man direkt erreichbar ist) für jeden zugelassenen Peer;
  aus mit `"nat": false`, einzeln mit `"nat": {"observe", "dialback", "punch"}` (seit
  SPEC 0.78, z. B. `{"punch": false}` ohne Hole Punching). SPEC 0.71.
- Erreichbarkeit: Ein Knoten mit mindestens 3 Verbindungen lässt sich zurückrufen, die
  Mehrheit entscheidet (`public`, `private`, `unknown`); nur funktionierende Adressen
  kommen in den eigenen Record. Anzeige in `alligator node status` und in der App. SPEC 0.72.
- Relay-Dienst: Mit `"relay": {"serve": true}` verbindet ein Knoten zwei Peers, die sich
  nicht direkt erreichen (`node.relay.reserve/connect/accept`, Recht nötig). Darüber läuft
  eine eigene, Ende-zu-Ende verschlüsselte Verbindung; das Relay sieht keinen Inhalt.
  SPEC 0.73.
- Relays benutzen: Mit `"relay": {"use": [...]}` hält ein Knoten hinter NAT eine
  Reservierung, veröffentlicht die Relay-Adresse und ist darüber erreichbar; wer wählt,
  probiert Relay-Adressen nach den direkten (auch `alligator call`). Anzeige in der App.
  SPEC 0.74.
- Hole Punching: Zwei Knoten hinter NAT, die sich über ein Relay erreichen, versuchen eine
  direkte Verbindung (TCP Simultaneous Open); gelingt sie, endet die über das Relay. In Go
  und Rust vom Port zum Lauschen, in TS von einem eigenen Port ohne Listener (Node.js kann
  einen Port nicht teilen). SPEC 0.75, TS seit 0.77.
- Port-Mapping und NAT-Test: Mit `"portMapping": true` bittet ein Knoten den Router per
  UPnP-IGD um eine Weiterleitung seines Ports und löscht sie beim Beenden.
  `node interop/docker-nat.ts` prüft Relay, Hole Punching und Port-Mapping mit echtem NAT
  in Docker (Linux-Network-Namespaces, `miniupnpd`). SPEC 0.76.
- IPv6: `listen` mit `/ip4/0.0.0.0/…` und `/ip6/::/…` lauscht auf beiden Familien getrennt
  (auch mit demselben Port). Hinter einer IPv6-Firewall ohne NAT gelingt Hole Punching
  direkt über IPv6; die Erreichbarkeit fragt je Adresse nur Helfer, die den Knoten von
  dieser Adresse aus sehen. Keine automatische Freigabe im Router; wer dauerhaft
  erreichbar sein muss, gibt den Port von Hand frei. Geprüft in Docker. SPEC 0.79.
- Messung (Abnahme NAT): In Docker steht eine Verbindung über das Relay nach 17 bis 145 ms
  und rund 4 kB, die direkte danach zusammen nach 38 bis 272 ms und 7 bis 10 kB; scheitert
  das Hole Punching, bleibt sie nach 15 s beim Relay. Werte je Szenario in SPEC A.5.
  SPEC 0.80.
- WebSocket-Transport (SPEC 3.1): Adressen `/ws` und `/tls/ws` (hinter einem Reverse Proxy,
  der TLS beendet), Relay-Adressen auch über WebSocket; ein Browser wählt nur diese Formen.
  Noise bleibt auch darin, der WebSocket-Ping hält Proxys offen. `node interop/websocket.ts`
  prüft alle 9 Sprachpaare und das Relay über WebSocket.
- Einladungen (Phase 4c, Format): `ali1…` ist ein Ticket mit Einmal-Code, Frist und
  Flags, höchstens 300 Zeichen (seit 0.197: 400, wenn eine Adresse es braucht), auch als Link
  `alligator://invite/ali1…`. Lesen und Schreiben in TS, Go und Rust mit gemeinsamen
  Testvektoren. SPEC 0.81.
- Roots mit Bereich (Phase 4c): Ein Eintrag in `roots` darf `{"id": …, "groups": […]}`
  sein. Tokens dieses Roots gewähren nur Gruppen aus dem Bereich, nie `right` oder
  `right_prefix` und nie `admin.*`. `admin.roots.add` nimmt die Gruppen als drittes
  Argument, `alligator node roots add <root-id> --group g`. SPEC 0.82; ersetzt durch den
  Bereich je Root (SPEC 0.96).
- Einladungen beim Einladenden (Phase 4c): Mit `"invite": {"groups": […]}` in
  `node.json` hat der Knoten einen eigenen Einladungs-Root (`invites/root.seed`), der nur
  diese Gruppen vergeben kann. `admin.invites.create` erstellt eine Einladung `ali1…`
  und speichert nur den Hash des Codes, `admin.invites.ls`, `.remove` und `.root`
  verwalten sie. SPEC 0.83.
- Einladungen einlösen (Phase 4c): B ruft bei A die Protokoll-Methode `$invite` (ID 7)
  mit dem Code auf, auch vor der Zulassung, und ist danach sofort zugelassen. Jede
  Ablehnung heißt nur `403 invite`, falsche Codes bremst A pro IP. B prüft das Token
  selbst und legt es mit `held/<ref>.root` ab (`acceptInvite` bzw. `admin.invites.accept`).
  `admin.invites.revoke` widerruft Einlösungen; Auskunft und Löschung zeigen bzw.
  entfernen sie. Getestet in allen 9 Sprachpaaren und beiden Profilen. SPEC 0.84.
- Bestätigung und Gegeneinladung (Phase 4c): Eine Einladung mit `confirm` wartet bei A
  bis zu 110 s auf ein Ja (`admin.invites.pending` und `.confirm` oder der Hook
  `onInvite` / `OnInvite` / `on_invite`), ein Nein oder keine Antwort gibt B `403`. Mit
  `mutual` schickt B ein eigenes Token für A mit (`back`), A prüft und behält es und darf
  danach die Gruppen bei B aufrufen. Getestet in allen 9 Sprachpaaren und beiden Profilen. SPEC 0.85.
- Erneuern (Phase 4c): `node.invite.renew` gibt B im letzten Drittel der Frist ein neues
  Token mit denselben Gruppen; ein Widerruf trifft altes und neues. B merkt sich in
  `held/<ref>.from`, bei wem es das Token bekam, und erneuert alle 10 Minuten von selbst,
  wenn eine Verbindung dorthin offen ist (`renewInvites` / `RenewInvites` /
  `renew_invites` von Hand). Getestet in allen 9 Sprachpaaren und beiden Profilen.
  SPEC 0.86.
- Eigene Geräte (Phase 4c): Eine Einladung mit `device` tauscht die Einladungs-Roots
  zweier eigener Geräte; jedes behält seinen eigenen Root. Eingeladene erfahren die
  übrigen Geräte (`devices`), rufen auch dort auf und erneuern dort, wenn das einladende
  Gerät fehlt. Ein Widerruf auf einem Gerät gilt auf allen; „Gerät verloren“
  (`admin.invites.lost`) entfernt dessen Root, widerruft und meldet es den übrigen
  Geräten und den Kontakten, die ihr Gegen-Token zurückziehen. `admin.invites.devices`
  zeigt die Geräte. Getestet mit drei Knoten in drei Sprachkombinationen und beiden
  Profilen. SPEC 0.87.
- Gruppen und Zonen (Phase 4e): Ein verteilter Aufruf wählt mit `groups` im Bedarf nur
  Anbieter, deren eigene Tokens die Gruppen nachweisen, etwa `zone:ch`; gültig ist nur,
  was ein Root des Aufrufers bestätigt (`trustGroupsFrom` schränkt ein). Beide Seiten
  legen ihre Tokens schon im HELLO vor. `alligator node call --balance --group zone:ch`,
  Zonen in der App. SPEC 0.95.
- Bereich je Root: Ein Eintrag in `roots` darf `{"id": …, "scope": {"prefixes": […],
  "groups": […]}}` sein. `prefixes` begrenzen die direkten Rechte, die Gruppen geben ihre
  Rechte aus `access.datalog` für alle Methoden außer `admin.*`; die Verwaltung der Roots
  erreicht so ein Root nie. Einladungs-Root und eigene Geräte stehen mit
  `{"prefixes": [], "groups": invite.groups}`. `admin.roots.info` und `.scope`,
  `alligator node roots add|scope <id> --prefix p --group g`. SPEC 0.96.
- Tokens je Gegenstelle: HELLO, `$token` und `$present` tragen nur die eigenen Tokens, die
  bei der Gegenstelle gelten können (zuerst die einer Einladung von ihr oder ihren Geräten
  nach `held/<ref>.from`, dann die ungebundenen), höchstens 8. So wählt auch ein Knoten mit
  mehr als 8 Tokens. SPEC 0.97.
- Paketnamen für eine spätere Veröffentlichung: Go-Modul `alligator.is/go`, npm-Paket
  `alligator` (vorher `@alligator/core`), Crate `alligator-is` (im Code `alligator`) und
  `alligator-cli`; Lizenzdateien auch in `js/`, `rust/`, `cli/`. Nichts veröffentlicht,
  kein Remote. SPEC 0.98.
- Zertifikate des WebSocket-Servers laden nach einer Änderung ihres Inhalts neu, nicht mehr
  nach ihrer Änderungszeit; eine Kopie mit alter Zeit wurde vorher nie geladen. SPEC 0.99.
- Große Dateien in Go, TypeScript und Rust in Themendateien aufgeteilt (Einladungen, RPC,
  Konfiguration, Knotenprogramm), mit denselben Namen in allen drei Sprachen; ohne Änderung
  am Verhalten.
- Die Crate des Befehls heißt `alligator-is-cli` (vorher `alligator-cli`), beide Crates beginnen
  also mit `alligator-is`; das Programm heißt weiter `alligator`. SPEC 0.99.
- Abläufe für GitHub Actions geschrieben (PLANUNG CI1): Prüfen bei jedem Push auf Linux,
  Windows und macOS, nachts Fuzzing und NAT-Umgebung, Veröffentlichen per Tag über Trusted
  Publishing, ohne gespeichertes Token. Der erste Lauf auf GitHub fand vier Fehler, alle
  behoben: ein Datenwettlauf in Go-Tests, ein zu langer Socket-Pfad unter macOS, mDNS in Rust
  unter macOS (Port 5353 nicht geteilt) und ein Interop-Lauf, der die App mitbaute. Der zweite
  Lauf fand noch einen Zeittest unter dem Race-Detektor und zu lange Socket-Pfade in den
  CLI-Tests unter macOS.
- App in sechs Sprachen: Deutsch, Schweizer Hochdeutsch (aus den deutschen Texten), Englisch,
  Französisch, Italienisch, Spanisch; vorgewählt „Wie System“, fehlende Texte auf Englisch.
- Verbindungsmanager, Schritt 4f.3 (Adressen finden): Braucht der Knoten eine Verbindung,
  fragt er alle Quellen zugleich (Hinweise, Adressbuch, mDNS, pkarr, `$lookup` bei bis zu drei
  verbundenen Peers) und wählt schon, während noch Antworten kommen: LAN vor öffentlich vor
  Relay, IPv6 zuerst, alle 250 ms ein weiterer Versuch, ein Relay frühestens 500 ms nach dem
  ersten direkten. mDNS ist jetzt standardmäßig aus (`"mdns": {"answer", "ask"}`), neu
  `connect` mit `pkarr` und `lookup`. Das Recht `$lookup` lässt sich jetzt ausstellen (vorher
  ein Widerspruch zwischen 7.1 und 8.3). Eine lokale Verbindung, z. B. die der App, bleibt neben
  einer Netzverbindung derselben Identität bestehen. SPEC 0.100.
- Verbindungsmanager, Schritt 4f.4 (Wartezeit und Grenzen): Nach einem gescheiterten Aufbau
  wartet der Knoten je Peer 1, 2, 4 … 300 s mit ±20 % Zufall und antwortet bis dahin sofort mit
  `backoff`, ohne Netzverkehr; eine neue Adresse oder ein neuerer Record hebt das auf. Höchstens
  8 Verbindungsversuche zugleich (`limits.dials`) und 10 pro Minute an dieselbe IP
  (`limits.dialsPerIp`); eigene Verbindungen zählen für `connections`. Höchstens 10 Abrufe
  statischer Schlüssel pro IP und Minute. SPEC 0.101.
- Verbindungsmanager, Schritt 4f.5 (Dauerhafte Peers): Peers aus `connect.keep` (Peer-ID oder
  Ticket, höchstens 16) baut der Knoten beim Start auf, hält sie mit `node.conn.hold` offen,
  ohne im Leerlauf Bytes zu senden, und verbindet sie nach einem Verlust von selbst neu.
  `"connect": false` schaltet die Suche ab. Neue Grenze `limits.holds`. `admin.status` und
  `alligator node status` zeigen die dauerhaften Peers, die App eine Kachel dafür.
  Reservierungen bei Relays laufen über den Verbindungsmanager. SPEC 0.102.
- Anleitungen auf der Website: Die Beispiele zeigen jetzt Schritt für Schritt, was man
  braucht, jeden Befehl mit Terminal, jede Datei, die echte Ausgabe, wie man es ausprobiert und
  was nie eingecheckt werden darf, in fünf Sprachen. Jeder Schritt lief gegen den aktuellen Code;
  das Browser-Beispiel ist englisch und im Browser geprüft. Die Befunde dabei stehen in
  PLANUNG unter BA (u. a. BA1: das npm-Paket muss JavaScript statt `.ts` ausliefern).
- crates.io vorbereitet (PLANUNG PUB1): Beide Crates haben Repository, Website, eine eigene
  README und Rust 1.89 als Mindestversion (so alt dürfen die Abhängigkeiten sein, geprüft); die
  App bleibt mit `publish = false` draußen. Ein Probelauf von `cargo publish` baut beide
  Pakete fehlerfrei. Hochgeladen ist nichts.
- Das npm-Paket `alligator` liefert JavaScript mit `.d.ts` aus `js/dist/` (BA1): `npm run build`
  übersetzt mit `tsc`, `npm pack` und `npm publish` bauen von selbst. Aus der Registry bzw. als
  Kopie unter `node_modules` installiert ging das Paket vorher nicht, weil Node.js dort keine
  Typen entfernt. `npm run check:pack` packt es, installiert es in ein leeres Projekt und ruft
  es dort auf, auch in CI. Entwickelt wird weiter ohne Build-Schritt. SPEC 0.103.
- npm vorbereitet (PLANUNG PUB1): `js/package.json` hat Repository (mit Ordner `js`) und
  Website, wie die Crates. Veröffentlicht ist nichts.
- Befehl, Ziele und Meldungen (BA2, BA3): `alligator node …` nimmt ohne Angabe die `node.json`
  im Ordner, `--node` auch einen Ordner, und ein Ticket überall, wo Peer-ID und Adresse verlangt
  sind (`--peer alg1…`, `node connect <ticket>`, `token issue <ticket>`). Läuft kein Knoten,
  sagt der Befehl das, statt einen Handshake-Fehler zu zeigen; Codes wie 403 oder 404 kommen mit
  Erklärung, von Git Bash verwandelte Adressen mit Hinweis. `alligator --version`. Zeiten und
  Adressen erscheinen lesbar, `node methods --own` zeigt nur die eigenen Methoden, `node call`
  ruft auch `$describe` per Name, und die Tabelle von `--candidates` ist ausgerichtet.
  Beschreibungen eingebauter Methoden nennen keine Nummern aus PLANUNG mehr. SPEC 0.104.
- Lastmeldung (BA7): `open` in `node.load.*` zählt nur noch laufende Aufrufe der Anwendung,
  nicht mehr die Lastabfrage selbst, offene Beobachtungen oder Holds. Ein meldender Knoten fällt
  in der Lastverteilung nicht mehr hinter Knoten ohne Meldung. SPEC 0.105.
- Engines und Abbruch im Befehl (BA5, BA6, BA9): `alligator run` gibt die Ausgabe der Engine
  weiter, auch `console.log` aus Modulen, sagt nach 15 s ohne Start-Zeile, worauf es wartet,
  nennt im Starttext die Herkunft der Methoden und meldet „Knoten beendet“ bei Strg+C.
  Strg+C bei `node call` sendet CANCEL (499); ein zweites beendet sofort. SPEC 0.106.
- Einladungen im Befehl (BA8): Einladungen enthalten die Listen-Adressen (außer 0.0.0.0 und
  ::), ein Knoten auf 127.0.0.1 oder im LAN braucht kein `announce` mehr. `node config set
  invite.groups=…` schaltet Einladungen ein. `node call --as <node.json>` ruft über das Netz
  als dieser Knoten mit seinen gehaltenen Tokens, z. B. als eingeladener Knoten. SPEC 0.107.
- Website-Anleitungen (BA2–BA8): rufen im Knotenordner ohne `--node node.json`, zeigen die
  Erklärungen zu 403, 404 und 504, die ausgerichtete Kandidaten-Tabelle mit gekürzten Peer-IDs
  und `0/64` offenen Aufrufen.
- Direkt statt Relay (Schritt 4f.6): Gewinnt beim Aufbau ein Weg über ein Relay, laufen die
  schon gestarteten direkten Versuche weiter; gelingt einer, wird er bevorzugt und die
  Verbindung über das Relay endet mit `$goaway` (Grund 4). Über ein Relay startet der
  Initiator Hole Punching von selbst (neuer Zustand `punching`), abschaltbar mit
  `"connect": {"punch": false}`. Nach einem Fehlschlag wartet er je Peer 30 min, verdoppelt bis
  24 h; dauerhafte Peers versuchen es danach von selbst. SPEC 0.108.
- Netzwechsel (Schritt 4f.7): Der Knoten liest alle 30 s (seit SPEC 0.176: 5 s) die Adressen seiner Schnittstellen,
  ohne Netzverkehr. Bei einem Wechsel (beim nächsten Lesen bestätigt, oder alle direkten
  Verbindungen binnen 5 s verloren) veröffentlicht er einen neuen Record, prüft die
  Erreichbarkeit sofort, veröffentlicht pkarr neu, reserviert bei Relays und baut dauerhafte
  Peers sofort neu auf; alle Wartezeiten fallen weg, auch die des Hole Punching und der
  mDNS-Suche. Gegen Flattern handelt er höchstens einmal je 60 s bis 30 min. Wartezeiten
  messen jetzt mit einer monotonen Uhr; ein Zurückstellen der Systemuhr verlängert sie nicht
  mehr (PLANUNG CI13). SPEC 0.109.
- Projekte anlegen (PN1, Schritt 1): `alligator new project` legt einen Ordner für Services, Apps
  und Netze an, `new service` einen Service in Rust, TypeScript oder Go mit Beispielmethoden, Tests
  und Dockerfile, `new network` ein weiteres Netz mit eigenem Root. Code und Einstellungen je Netz
  liegen getrennt. Ein Knoten legt seinen Schlüssel beim ersten Start selbst an (in allen drei
  Sprachen), im Projekt liegt nichts Geheimes. `node interop/new.ts` baut und prüft je Sprache
  einen Service. SPEC 0.110.
- `alligator dev` (PN1, Schritt 2) baut und startet alle Services eines Projekts zusammen und nach
  jeder Änderung neu; baut einer nicht, läuft seine vorige Fassung weiter.
- Website (PN1, Schritt 3): „Erste Schritte“ neu mit `alligator new` und `alligator dev`, dazu
  Anleitungen für Docker und Kubernetes, in fünf Sprachen.
- Startet derselbe Knoten ein zweites Mal, sagt er jetzt, dass er schon läuft (PN11), in allen drei
  Sprachen.
- Verbindungsmanager in der SPEC (Schritt 4f.9): Die SPEC beschreibt jetzt, was der Code seit
  4f.1 tut: `$goaway` und `421`, welche von mehreren Verbindungen bevorzugt wird, Ablauf,
  Quellen, Wettlauf und Zustände des Managers. Dabei behoben: `limits.dials` gilt auch mit
  `"connect": false`; ein pausierter Anbieter der Lastverteilung blieb nach einem abgebrochenen
  Testaufruf für immer pausiert; `admin.config.get` zeigt auch `nat`, `portMapping` und `relay`.
  Konfig-Vektoren jetzt 164 Fälle. Offen: Abnahme in Docker (4f.8). SPEC 0.111.
- Übersetzungen der SPEC (Englisch, Französisch, Italienisch, Spanisch) von 0.102 auf den Stand
  0.111 gebracht; der Hinweis auf der Website, dass sie veraltet sind, entfällt damit.
- Bei einer vertippten Peer-ID sagen Befehl und App jetzt, dass sie ungültig ist oder nicht zum
  Knoten passt, statt nur „nicht erreichbar“ (BA13), in allen drei Sprachen der Bibliothek.
- Services rufen einander auf (PN1, Schritt 4): `alligator allow <aufrufer> <service>` stellt dem
  Aufrufer ein Token nur für die Methoden des anderen aus und trägt diesen unter `peers` in dessen
  `node.json` ein. Im Code reicht dann der Name (`namedPeer`, in allen drei Sprachen); die Adresse
  kommt aus dem Eintrag. Derselbe Befehl verlängert das Token. Für Services auf Servern merkt sich
  `alligator network add` Peer-ID und Adresse in `net.json`. Neue Anleitung „Mehrere Services in
  einem Projekt“ auf der Website. Konfig-Vektoren jetzt 175 Fälle. SPEC 0.112.
- Apps anlegen (PN1, Schritt 5): `alligator new app` legt ein Programm für die Rechner der Benutzer
  an, in Rust, TypeScript oder Go. Beim ersten Start entstehen Schlüssel und Einstellungen im
  Datenordner des Benutzers, und die App kommt mit einer Einladung ins Netz; danach startet sie
  ohne. Sie öffnet keinen Port und bleibt mit dem Service verbunden, der sie eingeladen hat. Ihre
  eigenen Methoden darf zuerst niemand aufrufen. `node interop/new-app.ts` prüft je Sprache eine
  App. SPEC 0.113.
- `alligator types` (PN1, Schritt 6) fragt einen laufenden Knoten nach seinen Methoden und schreibt
  eine Quelldatei mit Typen und Funktionen zum Aufrufen, für TypeScript, Go oder Rust. Der Editor
  ergänzt dann Namen und Argumente und meldet Fehler. `--check` sagt, ob die Datei noch passt.
  Ergänzt ein Service später Felder oder Methoden, laufen Programme mit der älteren Datei weiter.
  `node interop/types.ts` baut und prüft das in allen drei Sprachen. SPEC 0.114.
- `alligator run` für alle Sprachen (PN1, Schritt 7): `alligator run <service>` baut einen Service in
  TypeScript, Go oder Rust und startet ihn einmal; alles nach `--` geht an das Programm.
  `alligator run node.json` startet weiter einen Knoten ohne eigene Methoden, Module lädt der Befehl
  nicht mehr. `node init --invite` trägt ohne `--listen` keine Adresse ein, `node call` merkt sich
  den statischen Schlüssel des Knotens und wiederholt einen Aufruf nach `421` einmal. Die
  Anleitungen der Website nutzen jetzt `new`, `dev` und `run`. SPEC 0.115.
- Erlaubnisse zurücknehmen und auflisten: `alligator deny <aufrufer> <service>` widerruft alle Tokens,
  die `alligator allow` für das Paar ausgestellt hat, auch verlängerte und Kopien davon, und räumt beim
  Aufrufer auf. `allow` merkt sich dafür neben dem Root Ablauf und Revocation-ID jedes Tokens, nie das
  Token. `alligator allow ls` zeigt je Netz, wer wen aufrufen darf und bis wann, dazu die Rechte der
  Gruppen. SPEC 0.117.
- Workflows gestrichen: Der Entwurf (damals Abschnitt 12 der SPEC) war nie umgesetzt. Ein Ablauf über mehrere
  Services ist gewöhnlicher Code in einem Service. SPEC 0.119.
- Abnahme des Verbindungsmanagers in Docker (Schritt 4f.8): `node interop/docker-nat.ts` prüft
  46 Szenarien in gut 2 min: Finden nur mit der Peer-ID, Relay, dann direkt; symmetrisches NAT;
  Neustart des Relays; mDNS im LAN; neue IP; dazu `idle` für 10 min Leerlauf. Dabei behoben, in
  allen drei Sprachen: keine Verbindung nach gleichzeitigem Wählen, verdrängte Reservierungen,
  eine tote direkte Verbindung blockierte neue, Wählen ohne Pause, unnötige Abfragen der Widerrufe
  im Leerlauf. SPEC 0.120.
- Aufrufe an dauerhafte Peers (NA1): Die Adressen eines Tickets unter `connect.keep` gelten jetzt für
  jede Verbindung zu diesem Peer, wie die unter `peers`. Bisher scheiterte ein Aufruf gleich nach
  dem Start oder nach einem Verlust der Verbindung mit „keine Adresse“. In allen drei Sprachen, mit
  Test; die Vorlagen von `alligator new app` sind damit kürzer. SPEC 0.118.
- Abnahme der Einladungen (Schritt 4c.9), Phase 4c ist damit fertig:
  `node interop/docker-nat.ts invite` lädt in Docker Knoten hinter verschiedenen NATs ein, in
  allen drei Sprachen und beiden Profilen, und prüft Länge, Rechte, verbrauchte, abgelaufene und
  falsche Codes und die Bremse; alle 54 Szenarien sind grün. Neues Beispiel
  `examples/invite-chat`: zwei Knoten laden sich gegenseitig ein und schreiben sich. Dabei
  behoben: Die Relay-Adresse stand doppelt in der Einladung; ein Go-Knoten war im Profil `pq`
  über ein Relay für neue Peers nicht erreichbar; nach gelungenem Hole Punching gingen Aufrufe
  verloren, die noch über das Relay liefen (alle drei Sprachen). Gemessen vom Lesen der Einladung
  bis zum ersten erlaubten Aufruf: direkt 4–65 ms (`pq` 6–116 ms), über das Relay
  9–89 ms (`pq` 13–156 ms); ohne die Laufzeit echter Netze. SPEC 0.116.
- Eigene DHT, Schlüssel und Formate (Schritte 4d.0 und 4d.1): Über die DHT soll ein Knoten jeden
  anderen seines Netzes nur mit der Peer-ID finden, ohne zentralen Server. Jeder Knoten bekommt dafür
  jeden Tag einen neuen Schlüssel, den nur er selbst zum Signieren nutzen kann. Seine Adressen stehen
  verschlüsselt darunter; wer sie speichert, erfährt weder, wem sie gehören, noch, was darin steht.
  Festgelegt und in allen drei Sprachen umgesetzt sind Schlüssel, Einträge, Nachrichten und Pakete,
  geprüft mit gemeinsamen Vektoren (`spec/vectors/dht-blind.json`, `dht.json`). Der Schlüssel `dht` in
  `node.json` wird gelesen und geprüft, startet aber noch nichts. SPEC 0.121.
- Eigene DHT, Tabelle und Speicher (Schritt 4d.2): Ein Knoten soll jeden anderen seines Netzes nur mit
  der Peer-ID finden. Dafür gibt es jetzt in allen drei Sprachen die Tabelle der bekannten Knoten und
  den Speicher für fremde Einträge, als reine Funktionen ohne Netz. Alte Kontakte bleiben, solange sie
  antworten, und aus einem Subnetz kommen höchstens zwei in einen Bucket. 49 gemeinsame Testfälle
  (`spec/vectors/dht-table.json`) prüfen das. Der Knoten startet die DHT noch nicht. SPEC 0.122.
- Port-Mapping in TS ohne fremdes Paket (PM): Die Bibliothek spricht UPnP-IGD jetzt selbst, nur mit
  Node.js, und versteht auch Router mit IGD v1, wie Go und Rust. Antworten aus dem lokalen Netz sind in
  Länge und Zeit begrenzt, und der Knoten fragt nur die private Adresse, die geantwortet hat. Wer das
  npm-Paket installiert, bekommt damit 7 statt 43 Pakete. SPEC 0.123.
- Port-Mapping in Go ohne fremdes Paket (PM): Auch die Go-Bibliothek spricht UPnP-IGD jetzt selbst, mit
  denselben Regeln wie in TS. Vorher konnte ein Gerät im lokalen Netz einen Go-Knoten mit
  `"portMapping": true` dazu bringen, eine beliebige Adresse abzurufen. Am Ende löscht der Knoten nur,
  was der Router nicht abgelehnt hat, und Rust macht es jetzt ebenso. Nennt der Router eine
  unbrauchbare externe Adresse wie `0.0.0.0`, sucht auch Rust nach 5 statt 30 Minuten neu. SPEC 0.123.
- Gleitkommazahl statt Ganzzahl (GK): TypeScript nahm an vielen Stellen die Gleitkommazahl `-0.0` an, wo
  das Protokoll eine Ganzzahl verlangt, Go an zwei; Rust lehnte sie ab. Jetzt entscheiden alle drei
  Sprachen gleich, geprüft mit neuen gemeinsamen Vektoren in acht Dateien. SPEC 0.124.
- Relay für Eingeladene (Schritt 4c.10): Mit `"relay": {"serve": true, "guests": true}` lässt ein Relay
  auch Peers ohne Recht kurz verbinden, höchstens 3 min und 256 KiB, mit eigenen Grenzen. Damit genügt
  der Text einer Einladung auch dann, wenn der Einladende nur über das Relay erreichbar ist. Standard
  ist aus. Klappt es nicht, sagen Befehl und App den Grund: keine Gäste, Relay ausgelastet, oder der
  Einladende ist nicht am Relay. Über ein Relay sperren falsche Codes keinen gültigen mehr. Dabei
  behoben, in allen drei Sprachen: Begann ein Stream gleich nach dem Verbinden, gingen seine ersten
  Daten verloren, solange der Knoten noch Tokens holte. Geprüft in Docker mit dem Relay in jeder
  Sprache. SPEC 0.125.
- Eigene DHT, UDP-Dienst (Schritt 4d.3): Ein Knoten mit `dht` in `node.json` öffnet jetzt einen
  UDP-Port und fragt und antwortet in allen drei Sprachen gleich. Er beantwortet nur Pakete aus dem
  eigenen Netz, jedes nur einmal und höchstens 50 pro Sekunde und Adresse; eine Antwort ist höchstens
  dreimal so groß wie die Anfrage. Ohne `dht` öffnet er keinen Port. `interop/dht.ts` prüft alle neun
  Kombinationen auf Loopback. Suchen und Veröffentlichen fehlen noch (4d.4). SPEC 0.126.
- mDNS bei mehreren TCP-Adressen: Ein Knoten in TypeScript nannte im LAN die letzte Adresse aus `listen`,
  Go und Rust die erste. Jetzt nennen alle drei die erste. SPEC 0.126.
- Warnung bei fehlender Adresse (RF19): Eine Einladung hat höchstens 300 Zeichen. Im Profil `pq` ist
  neben dem App-Key (`--net`, `--device`) meist kein Platz für die Adresse des Relays. Der Knoten nennt
  jetzt, was er weggelassen hat, und Befehl und App sagen, was das heißt und was hilft. Eigene Geräte
  lassen sich über ein Relay noch nicht hinzufügen. SPEC 0.127.
- Eigene DHT, Suchen und Veröffentlichen (Schritt 4d.4): Mit `"dht": true` in `node.json` findet ein
  Knoten jeden anderen seines Netzes nur mit der Peer-ID, ohne Relay und ohne gemeinsame Bekannte. Er
  legt seine Adressen verschlüsselt bei den 8 nächsten Servern ab, jeden Tag unter einem anderen
  Schlüssel. Als Einstieg genügt eine Verbindung zu einem Server, ein Eintrag unter `bootstrap` oder
  die Datei `dht.cache` vom letzten Mal. `alligator node dht lookup <peer-id>` sucht von Hand,
  `alligator node status` und die App zeigen Rolle und Kontakte. `interop/dht.ts` prüft 12 Knoten in
  drei Sprachen auf Loopback, auch über Mitternacht. Schutz mit Tokens und die Abnahme in Docker
  folgen (4d.5, 4d.6). SPEC 0.128.
- Erledigt: Die App erklärt, wofür ein Knoten ohne eigene Methoden gut ist und wie eigene dazukommen (neue
  Anleitung in der Hilfe), und öffnet den Code eines Service in VS Code oder
  Claude, wenn sie installiert sind (PN22).
- Erledigt: Die Einstellungen eines Knotens sind in der App ein Formular mit Schaltern und Schiebereglern
  statt einer Textliste, mit Neustart auf Wunsch (RF24). Die Auskunft über ein Gerät lässt sich als Datei
  speichern (RF25).
- Eigene DHT, Schutz (Schritt 4d.5), beides nur auf Wunsch: Mit `"dht": {"verify": true}` nimmt ein
  Knoten nur Kontakte, die ihm über eine direkte Verbindung ein Token mit dem Recht `node.dht.join`
  gezeigt haben. Wer keines hat, kommt in keine Tabelle, auch nicht über Antworten anderer; läuft ein
  Token ab oder wird es widerrufen, ist der Kontakt draußen. Alle Server eines Netzes brauchen dafür
  `verify` und ein Token, z. B. mit `alligator token issue <peer-id> --prefix node.dht.`. Mit
  `"paths": 3` läuft jede Suche auf drei getrennten Pfaden, damit ein Angreifer nicht die ganze Suche
  umlenkt. `alligator node status` und die App zeigen geprüfte Kontakte. Geprüft mit 12 Servern in drei
  Sprachen und 12 Angreifern auf Loopback. Die Abnahme in Docker folgt (4d.6). SPEC 0.129.
- Erledigt: Auskunft und Löschung zu einer Peer-ID sind vollständig (RF26). Die Auskunft nennt jetzt auch
  eigene Geräte mit wartenden Meldungen, von wem eigene Tokens kamen, Einträge in `node.json`, den
  Adress-Record, gescheiterte Verbindungen mit den versuchten Adressen, die Prüfungen der DHT und die Zahl
  der Widerrufe. Die Löschung entfernt Adress-Record, gescheiterte Verbindungen und Prüfungen; was am
  Betreiber hängt, zählt sie nur, denn sonst wäre etwa ein verloren gemeldetes Gerät wieder zugelassen. Ein
  Test je Sprache erinnert daran, wenn ein neuer Speicher dazukommt. SPEC 0.130.
- Erledigt: Die App bleibt nicht mehr stehen, wenn ein Link `alligator://invite/…` sie ein zweites Mal
  startet (RF21): Der zweite Start gibt nur noch den Link weiter und öffnet kein eigenes Fenster.
- Erledigt: Mit `"dht": {"verify": true}` vergisst ein Knoten nach einer Stunde, an welchen
  IP-Adressen Prüfungen gescheitert sind (PV23). Vorher blieb das oft bis zum Neustart im Speicher. SPEC 0.131.
- Erledigt: Ein Knoten, der die eigene DHT startet, solange sein Startkontakt noch allein ist, lernt die
  anderen jetzt nach 5 s kennen (DV14). Vorher kannte ein Client eine Stunde lang nur diesen einen Server
  und war abgeschnitten, wenn der ausfiel. SPEC 0.131.
- Erledigt: IP-Adressen in Zählern bleiben nicht mehr bis zum Neustart im Arbeitsspeicher (PV19, PV24). Ein
  Knoten zählt je Adresse zum Beispiel neue Verbindungen, falsche Einladungs-Codes, Gäste am Relay und
  Anfragen an die DHT. Einmal pro Minute entfernt er jetzt, was nichts mehr begrenzt; wer gerade gebremst
  ist, bleibt gebremst. Die Fristen stehen in SPEC 13.3. SPEC 0.132.
- Erledigt: Wer eine Einladung gleich nach einem Fehlschlag noch einmal annimmt, erfährt wieder den Grund
  des Relays statt nur „nicht erreichbar“ (RF17). SPEC 0.133.
- Eigene DHT, Abnahme in Docker (Schritt 4d.6): 21 Server in drei Sprachen, ein Relay, zwei Clients
  hinter je einem NAT und über 100 Angreifer laufen in einem Netz mit Routern, alles in einem Container:
  `node interop/docker-nat.ts dht`. Jeder findet jeden nur mit der Peer-ID, auch durch NATs, dann direkt
  oder über das Relay. Eine Suche kostet rund 15 KB. Dabei gefunden und behoben: Jemand mit einem einzigen
  /24-Netz konnte einen neuen Eintrag verschwinden lassen; die Grenze je Netz gilt jetzt auch in der Suche
  und über die ganze Tabelle. Ab vier Netzen hilft nur `verify`. Startet ein Netz auf einmal, sind alle nach
  wenigen Sekunden verbunden statt nach einer Minute. Findet ein Knoten niemanden, weisen
  `alligator node status` und die App jetzt auch auf die Uhr hin. Kubernetes folgt (4d.7). SPEC 0.134.
- Erledigt: Rufen sich zwei Knoten im selben Augenblick auf, endete rund einer von 100 Aufrufen mit `502`
  („Verbindung verloren“) oder hing 10 s, weil eine der zwei Verbindungen wieder schließt. Jetzt läuft der
  Aufruf über die andere. Und wer in der eigenen DHT Kontakte verloren hat, fragt seine Startkontakte
  wieder: Vorher blieben zwei Teile eines Netzes nach einer Störung getrennt. Im Docker-Netz geprüft: Ein
  Drittel der Server war 90 min abgeschnitten und findet danach innerhalb einer Stunde alle wieder. Ein Gast
  ohne Rechte, der ein Relay mehrmals hintereinander fragt, kommt wieder durch: Seine alten Verbindungen
  blieben bis zu 10 s hängen, und nach vieren war Schluss. SPEC 0.135.
- Eigene DHT, Abnahme in Kubernetes (Schritt 4d.7): 27 Pods in drei Sprachen starten zugleich, kennen nur
  den Namen eines Service und finden einander nach wenigen Sekunden, nur mit der Peer-ID:
  `node interop/k8s-dht.ts`, im lokalen Cluster, von außen ist nichts erreichbar. Kommt ein Pod mit neuer IP
  zurück, finden ihn alle nach 8 bis 17 s. Dabei gefunden und behoben: Wurden alle Server nacheinander
  ersetzt, wie bei jedem Update, war ein Client bis zu 45 min lang unauffindbar. Jetzt sieht jeder Knoten alle
  paar Minuten nach, ob sein Eintrag noch da ist, und legt ihn sonst neu ab; ein stiller Client fehlt noch
  höchstens etwa 6 min, einer, der gerade sucht, fast gar nicht. Und starteten viele Server mit `verify`
  zugleich, kannten sich danach manchmal zwei bis zu einer Stunde lang nicht. Und fand ein Aufruf zuerst die
  alte Adresse eines umgezogenen Pods, scheiterte er; jetzt probiert er die neue mit. Ein Knoten im Ruhezustand
  braucht rund 120 KB je Stunde als Server und rund 55 KB als Client. Die Anleitung „Kubernetes“ auf der
  Website zeigt genau die geprüften Einstellungen. Es fehlt noch die Mainline-DHT (4d.8). SPEC 0.136.
- Erledigt: Anhang D der Spezifikation, die Liste aller Entwürfe mit rund 1.500 Zeilen, ist gestrichen.
  Was sich je Entwurf ändert, steht in der Git-Historie; ab Version 2.0.0 kommt dort eine kurze Liste je
  Version hin. SPEC 0.137.
- Erledigt: Die Spezifikation hat auf der Website Grafiken. Der Ablauf eines Abbruchs ist gezeichnet statt
  als Text, und der Byte-Aufbau von Peer-ID, Handshake, Paket und Frames erscheint als Balken, so breit wie
  die Bytes. Auf GitHub bleibt es Text. SPEC 0.138.
- Erledigt: Auch der Handshake ist gezeichnet, einmal bis zum ersten Aufruf und einmal der erste Kontakt
  im Profil `pq`, bei dem der Schlüssel erst abgerufen und die Verbindung neu aufgebaut wird. SPEC 0.139.
- Erledigt: Das Relay ist gezeichnet, mit drei Beteiligten: Reservierung, Verbindungswunsch, Annehmen
  und die innere Verbindung, die das Relay nur weiterreicht. SPEC 0.140.
- Erledigt: Das Padding ist als Balken gezeichnet: `echo("hi")` wächst von 26 auf 82 Byte, eine
  Nachricht mit 1000 Byte Frames nur von 1018 auf 1042 Byte. SPEC 0.140.
- Erledigt: Die Kette der Rechte ist gezeichnet: N vertraut dem Root, der Root stellt A ein Token aus, A
  nennt N beim ersten Kontakt nur die Referenz, N holt das Token, prüft es und lässt den Aufruf zu; danach
  kostet das Token je Verbindung nur 17 Byte. SPEC 0.140.
- Erledigt: Der Vergleich mit 1.x hat Balken: Handshake von 1.x, `classic` und `pq` nebeneinander und die
  Zusatzkosten für drei Nachrichten, 102 Byte in 1.x gegen 18 Byte gebündelt in v2. SPEC 0.140.
- Erledigt: Anhang C hat eine Legende: was `?`, `*`, `/`, `=>`, `tstr`, `bstr` und die übrigen
  Schreibweisen der CDDL bedeuten, damit man die Formate auch ohne RFC 8610 lesen kann. SPEC 0.141.
- Schritt 4d.8, Mainline-DHT (2026-12-24): Mit `"mainline": true` in `node.json` legt ein Knoten seine
  Adressen verschlüsselt im öffentlichen Netz von BitTorrent ab und findet andere nur mit der Peer-ID, ohne
  einen einzigen eigenen Server. **Standardmäßig aus**, denn fremde Knoten weltweit sehen dabei seine IP; Befehl
  und App sagen das und warnen, wenn der `appKey` kurz ist. Der Knoten fragt nur, er beantwortet und speichert dort nichts. Der
  Schlüssel des Eintrags wechselt jeden Tag, seine Länge verrät nichts. Geprüft in einem Container ohne Netz,
  gegen einen eigenen Testserver, auch mit lügenden Knoten, und gegen eine fremde Bibliothek; nie gegen das
  echte Netz. Damit ist Phase 4d fertig. SPEC 0.142.
- Erledigt: Die Namen in Beispielen, Tests und Vektoren sind englisch, wie `greeter.add` in den
  Anleitungen, etwa `contacts.put`, `image.render`, die Gruppe `visitors`, der App-Key `my-network` und der
  Host `node.example.org`. Die Vektoren sind neu erzeugt; das Ticket im Beispiel ist dadurch 3 Zeichen
  kürzer. Auf dem Draht ändert sich nichts. SPEC 0.143.
- Schritt AK, zufälliger App-Key (2026-12-24): Der `appKey` trennt Netze und verdeckt die Knoten, aber nur,
  wenn ihn niemand errät. Er kann jetzt in einer eigenen Datei stehen (`appKeyFile` in `node.json`), die
  nicht in Git gehört. Ein Knoten legt sie nie selbst an: Ein neuer Schlüssel wäre ein neues Netz.
  `alligator new …` und `node init` machen einen zufälligen, in `app.key`; der Befehl zeigt nur den Pfad.
  Fehlt die Datei nach `git clone`, entsteht für `dev` ein neuer, für jedes andere Netz sagt der Befehl,
  woher sie kommt. Bei einem Schlüssel, den man erraten kann, warnt er. Die App startet solche Knoten und
  warnt genauso, und die Anleitungen der Website arbeiten mit der Datei.
  SPEC 0.144.
- Erledigt: Die Prüfung eines Tokens vor der Biscuit-Bibliothek lehnt doppelte Felder ab, in allen drei
  Sprachen. Vorher las der Knoten Holder, Gruppen und Symbole aus dem ersten Feld, die Bibliothek prüfte die
  Signatur des letzten: Wer ein Token hatte, konnte einen unsignierten Block davorsetzen. Dazu 17 neue
  Vektoren, zwei Abläufe mit echten Signaturen und ein Fuzz-Ziel, das unser Lesen mit der Bibliothek
  vergleicht. Echte Tokens sind nicht betroffen, alte und neue Knoten verstehen sich. SPEC 0.145.
- Neu: `spec/REVIEW.md` (Englisch) für Leute, die Alligator prüfen wollen: was geschützt ist und was nicht, wo
  man zuerst liest, welche Bibliotheken wir nutzen, wie getestet wird und zehn Fragen. `SECURITY.md` nennt den
  Weg, eine Schwachstelle vertraulich zu melden.
- Schritt MB, Beschreibungen in mehreren Sprachen, erster Teil (2026-12-24): Die App und
  `alligator node methods` zeigen die 46 eingebauten Methoden in ihrer Sprache. Kennen sie eine nicht, gilt der
  Text des Knotens. Tests vergleichen die Texte mit den Namen eines Knotens, bei dem alles eingeschaltet ist.
- Schritt MB, zweiter Teil (2026-12-24): Eigene Methoden dürfen `desc` und `usage` in mehreren Sprachen angeben,
  in TS, Go und Rust gleich. `$describe` nimmt dafür eine Sprache und antwortet mit einem Text je Stelle; fehlt
  sie, kommt Englisch. Vektoren, Interop über alle neun Kombinationen und eine Probe gegen echte Knoten mit 0.145:
  alte und neue verstehen sich, alte geben den Standardtext. SPEC 0.146.
- Schritt MB, dritter Teil (2026-12-24): App und `alligator node methods` fragen in ihrer Sprache nach den Texten,
  die App erst, wenn jemand die Methoden ansieht. Verteiler und `alligator types` fragen weiter ohne Sprache.
  Beispiele stehen in den Vorlagen von `alligator new` und in den Anleitungen der Website. SPEC 0.146.
- Schritt LF, erster Teil (2026-12-25): Die Fristen des Audit-Logs sind einstellbar: `log` in `node.json` mit
  `keepDays` (1 bis 730 Tage, Standard 30) und `ipDays` (Standard 7). Ändern geht nur am Knoten selbst, über das
  Netz kommt `403`. Höchstens 16 MiB am Tag, gelesen und aufgeräumt wird Tag für Tag. Die Auskunft zu einer Peer-ID
  brach bei sehr vielen Einträgen ab, jetzt nennt sie die Zahl, und `admin.privacy.log` schickt alle. SPEC 0.147.
- Schritt LF, zweiter Teil (2026-12-25): Die Fristen stehen in der App als zwei Regler, mit Hinweisen: Über 30 Tagen
  braucht man einen Grund, kürzere Fristen löschen beim nächsten Start, längere holen nichts zurück. Auf der Website
  zeigt eine neue Anleitung, wie man das Log ansieht, die Fristen einstellt, Auskunft gibt und löscht.
- Schritt LF, dritter Teil (2026-12-25): Auf Wunsch (`log.access`, Standard aus) schreibt ein Knoten auch auf, wer sich
  verbunden und wer welche Methode aufgerufen hat, nie den Inhalt. Diese Einträge haben eigene Dateien und Grenzen, damit
  viele erlaubte Aufrufe die Meldungen über abgelehnte nicht verdrängen. Schalter in der App. SPEC 0.147.
- Schritt LF, vierter Teil (2026-12-25): `alligator privacy report` macht aus `node.json` eine Übersicht: welche Daten über
  Personen ein Knoten speichert, wo, wie lange und wer sie bekommt, bei einem Projekt für alle Knoten. Grundlage für das
  Verzeichnis der Verarbeitungen (Art. 30 DSGVO, Art. 12 DSG); was nur der Betreiber weiß, steht als Lücke darin. SPEC 0.147.
- Schritt VZ (2026-12-25): Einladungen haben keine Vergleichszahl mehr, auch nicht bei eigenen Geräten. Niemand hat sie wirklich
  verglichen, und ein Knoten auf einem Server hat keinen Bildschirm dafür. Dafür sagen Befehl und App beim Erstellen, wie man eine
  Einladung weitergibt: als QR-Code vom Bildschirm oder über einen Messenger mit Ende-zu-Ende-Verschlüsselung, an einen Server über
  SSH. Mit `--confirm` oder `invite.confirm` fragt der einladende Knoten weiter nach und zeigt dabei die Peer-ID. Alte und neue
  Knoten verstehen sich, alte Einladungen bleiben widerrufbar. SPEC 0.148.
- Schritt NR1 (2026-12-25): Die Abschnitte der Spezifikation haben keine Lücke mehr. Der leere Abschnitt 12 ist weg,
  Verbindungsaufbau, NAT-Traversal und Lastverteilung sind jetzt 12, der Datenschutz ist 13. Alle Verweise in Code,
  Übersetzungen und Website sind angepasst; ein Test findet jeden Verweis auf einen Abschnitt, den es nicht gibt.
  Am Protokoll ändert sich nichts. SPEC 0.149.
- Schritte TX.1 bis TX.4 (2026-12-25): Der Einstieg und die Anleitungen stehen jetzt als Textseiten in `docs/`, auf Deutsch
  und Englisch, und lassen sich auf GitHub lesen. Ein Skript erzeugt sie aus den Quellen der Website; die CI meldet, wenn
  eine Seite nicht mehr dazu passt.
- Englische Spezifikation (2026-12-25): `spec/SPEC.en.md` ist wieder auf dem Stand des Originals (Entwurf 0.151, vorher
  0.111). Französisch, Italienisch und Spanisch stehen weiter auf 0.111. Am Protokoll ändert sich nichts.
- Schritt HL.1 (2026-12-25): Ist ein Knoten so ausgelastet, dass die Prüfung der Rechte zu lange dauert, sagt er jetzt
  `429 busy` statt fälschlich „kein Recht“ (`403`); im Log steht das als eigene Art. Dabei gefunden und behoben: Wer ein
  gültiges Token hatte, konnte es um eine sehr teure Bedingung ergänzen und damit einen Knoten in TypeScript oder Rust
  für viele Sekunden anhalten. Jetzt endet die Prüfung in jeder Sprache nach wenigen Millisekunden, und jeder Peer bekommt
  nur wenige davon pro Sekunde. Alte und neue Knoten verstehen sich. SPEC 0.150. Seit SPEC 0.151 zählt auch, wie lange sie
  dauern: Auf einem langsamen oder überlasteten Rechner griff die Grenze sonst nicht.
- Schritte HL.2 und HL.3 (2026-12-25): Zwei Programme messen in allen drei Sprachen, was ein Knoten schafft
  (`interop/load.ts`), und wie er sich bei viel zu vielen Aufrufen und mit hundert Knoten verhält (`interop/load-nodes.ts`).
  Bei Überlast bekommt der eine Peer `429`, alle anderen werden weiter bedient. Hundert Knoten finden sich allein über ihre
  Peer-ID. Die Werte stehen im Plan und, neben denen von HTTPS, in einer Anleitung auf der Website und in `docs/`. Dabei
  gefunden: Rust war in einem Image mit Alpine zwei- bis viermal langsamer. Das Dockerfile von `alligator new` nimmt jetzt
  das Alpine-Paket `mimalloc`, damit ist das behoben.
- Schritt LZ2 (2026-12-25): Installer und Befehl bringen die Lizenzen aller fremden Software mit. Ein Skript sammelt sie und
  bricht ab, wenn eine unbekannte Lizenz dazukommt; die App zeigt sie in der Hilfe.
- Vorbereitung der ersten Alpha (2026-12-25): Die Pakete tragen die Version `2.0.0-alpha.1`, READMEs und Anleitungen sagen,
  wie man sie installiert, und neue Services holen genau diese Version. `go/` hat eine eigene README. `interop/new.ts --packed`
  prüft Services in allen drei Sprachen gegen die gepackten Pakete, so wie nach einer Veröffentlichung.
- Erste Alpha veröffentlicht (2026-12-25): `2.0.0-alpha.1` auf crates.io und npm (unter `next`), `v0.1.0-alpha.1` für Go.
- Schritt KP (2026-12-25): Ein Service in mehreren Instanzen, etwa in Kubernetes, passt besser zusammen. Ein widerrufenes Token
  gilt jetzt in keiner Instanz mehr, auch nicht nach einem Neustart: `alligator token revoke --node` schreibt die Widerrufe in
  den Ordner, den die Anleitung an alle verteilt. In einem Container mit Limits meldet ein Knoten, was ihm davon bleibt, statt
  die Last des ganzen Rechners. Und `limits.closeWaitS` legt fest, wie lange er beim Beenden auf laufende Aufrufe wartet. Wer
  nichts davon einstellt, merkt nichts. Geprüft in einem kleinen Cluster auf einem Rechner. Alte und neue Knoten verstehen
  sich. SPEC 0.152.
- Schritt PW (2026-12-25): Port-Weiterleitung. Ein Knoten führt Peers mit einem Recht zu Programmen, die Alligator nicht kennen,
  etwa SSH: Er nennt sie in `node.json` unter `forward` mit einem Namen, und wer aufruft, gibt nur diesen Namen an.
  `alligator node forward ssh --listen 2222` macht daraus einen Port auf dem eigenen Rechner, `--stdio` führt SSH ganz ohne Port
  dorthin, und `alligator token issue <peer-id> --forward ssh` stellt ein Token nur dafür aus. Läuft es ab oder wird es
  widerrufen, endet auch, was gerade läuft. Geprüft in allen Sprachpaaren, auch über ein Relay, und mit einem echten SSH-Server.
  Anleitung: `docs/de/port-forwarding.md`. Alte und neue Knoten verstehen sich. SPEC 0.153.
- App als Alpha veröffentlicht (2026-12-25): `app/v0.1.0` mit Installern für Windows und Linux (deb, rpm) und dem Befehl als
  einzelner Datei auf GitHub. Ausprobiert unter Debian 12, Ubuntu 22.04 und Fedora 45. macOS folgt später. Website und
  Anleitungen verweisen darauf. `alligator run` endet jetzt auch auf SIGTERM sauber.
- App, Verbindungen und Erreichbarkeit (2026-12-25): Die Liste der Peers zeigt, ob eine Verbindung direkt, im lokalen Netz oder
  über ein Relay läuft, und ein Schalter hält sie dauerhaft. In den Einstellungen eines Knotens gibt es den Abschnitt
  „Erreichbarkeit“: Adressen, Webseiten für Browser, Reverse Proxys, eigenes Zertifikat und Proxy, geprüft wie beim Start. Das
  geht nur auf dem Rechner des Knotens, nicht über das Netz.
- Schritt GS.1 (2026-12-25): Erster Teil des Netzschlüssels, der sich erneuert. Ein signierter Zettel sagt, ab wann welcher
  `appKey` gilt und wer ausgeschlossen ist; der Schlüssel selbst steht nie darin. Der neueste Zettel genügt immer, auch wenn ein
  Gerät lange weg war. Geprüft in allen drei Sprachen gegen ein eigenes Modell. Benutzt wird er ab dem nächsten Schritt. Alte
  und neue Knoten verstehen sich. SPEC 0.154.
- Schritte GS.2 und GS.3 (2026-12-25): Ein Knoten kann mehrere Netzschlüssel zugleich. Bis zum Wechsel gilt der alte, danach
  der neue, und 90 Tage lang öffnet der alte noch die Tür: Ein Gerät, das lange aus war, kommt mit seinem Token zurück. Wer
  ausgeschlossen ist, kommt mit keinem Schlüssel mehr herein. Die eigene DHT läuft rund um den Wechsel unter beiden, auf demselben
  Port. Der Name eines Knotens an einem pkarr-Relay wechselt jetzt täglich: Wer nur die Peer-ID kennt, sieht dort nicht mehr,
  wann er läuft. Alte und neue Knoten verstehen sich, finden sich aber nicht mehr über pkarr. SPEC 0.155.
- Schritt GS.4 (2026-12-25): `alligator network renew` gibt einem Netz im Projekt einen neuen Schlüssel, mit `--exclude` ohne
  jemanden, der gegangen ist, mit `--fast` schon nach einer Stunde. Laufende Services merken es selbst. `alligator deny` nennt den
  Befehl, denn es nimmt nur das Recht aufzurufen.
- Schritte GS.5 und GS.6 (2026-12-25): Der neue Netzschlüssel verteilt sich selbst über bestehende Verbindungen, und nur an Peers,
  die in diesem Moment ein gültiges Token haben oder die der Betreiber selbst eingetragen hat. Meldet jemand ein Gerät als
  verloren, erneuert sein Knoten den Schlüssel sofort, nach einer Stunde findet das Gerät niemanden mehr. Wer eingeladen wurde,
  folgt dem Knoten, durch den er ins Netz kam; die eigenen Geräte kann ihm aber keiner nehmen. Ein Ausschluss geht nie
  verloren, und ein Dieb kann sich nicht im Voraus wieder zulassen, auch nicht mit einem zweiten zusammen. `alligator node key` zeigt bei
  einem laufenden Knoten, seit wann der Schlüssel gilt und wer ausgeschlossen ist, und erneuert ihn. SPEC 0.156.
- Schritt GS.7 (2026-12-25): Die App zeigt unter „Zugang“ den Netzschlüssel, erneuert ihn, schließt aus und lässt wieder zu. Beim
  Widerrufen fragt sie, ob das Gerät auch aus dem Netz soll. Der Schlüssel selbst kommt nie in die Oberfläche.
- Schritt GS.8 (2026-12-25): Der Netzschlüssel ist fertig: Wer 80 Tage nach dem Wechsel zurückkommt, holt sich den neuen selbst, geprüft
  mit echten Knoten in allen drei Sprachen. Neue Anleitung „Den Netzschlüssel erneuern“. Die Prüfung von außen steht noch aus.
- Schritt QU4.1 (2026-12-25): Vorbereitung für QUIC. Knoten nehmen Adressen mit `quic-v1` an und überspringen sie beim Wählen, und
  Pakete der DHT lassen sich an einem gemeinsamen Port von QUIC unterscheiden. QUIC selbst gibt es noch nicht. Alte und neue
  Knoten verstehen sich. SPEC 0.157.
- Schritt QU4.2 (2026-12-26): Die Spezifikation legt fest, wie Noise jeden Stream einzeln verschlüsselt, wenn ein Transport mehrere hat.
  Go und Rust können es schon, benutzt wird es erst mit QUIC. Ein eigenes Protokoll über UDP war ein Versuch und ist verworfen, es bleibt
  bei QUIC. Alte und neue Knoten verstehen sich. SPEC 0.158.
- Schritt QU4.3 (2026-12-26): Die Bibliotheken für Go und Rust können sich über QUIC verbinden, auch untereinander, in beiden Profilen und
  über denselben Port wie die DHT. Knoten benutzen es noch nicht. Rust braucht dafür `s2n-quic`: Zum Bauen gehört jetzt ein
  C-Compiler. Die Mindestversion ist die aktuelle, Rust 1.101. Alte und neue Knoten verstehen sich. SPEC 0.159.
- Schritt QU4.4 (2026-12-26): Aufrufe laufen in Go und Rust auch über QUIC, jeder auf einem eigenen Stream. Geht ein Paket verloren oder
  liest eine Anwendung langsam, warten die anderen Aufrufe nicht mehr mit. Knoten benutzen es noch nicht. Alte und neue Knoten
  verstehen sich. SPEC 0.160.
- Schritt QU4.5 (2026-12-26): Knoten in Go und Rust lauschen und wählen über QUIC. Eingeschaltet wird es mit einer Adresse wie
  `/ip4/0.0.0.0/udp/4100/quic-v1` in `listen`. Beim Verbinden beginnt QUIC, TCP folgt 250 ms später; sperrt ein Netz UDP, gewinnt TCP.
  DHT und QUIC teilen sich den Port. Knoten in Node.js überspringen solche Adressen. Hole Punching über QUIC folgt. Alte und neue
  Knoten verstehen sich. SPEC 0.167.
- Schritt QU4.6 (2026-12-26): Hole Punching über QUIC in Go und Rust. In Docker mit echtem NAT gelingt es öfter als über TCP: auch hinter
  Routern, die den Port ändern oder Fremdes abweisen statt es zu verwerfen. Vergibt ein Router je Ziel einen anderen Port, bleibt es beim Relay.
  Wechselt der wählende Knoten das Netz, läuft seine Verbindung über QUIC nach wenigen Millisekunden weiter, über TCP nach bis zu einer Minute.
  `portMapping` und die Prüfung der Erreichbarkeit gelten auch für QUIC. Messen mit `node interop/docker-nat.ts punch`. Alte und
  neue Knoten verstehen sich. SPEC 0.168.
- Schritt QU4.7 (2026-12-26): Auch der Befehl `alligator` und die App wählen über QUIC. `alligator node peers` und die Liste der Peers in
  der App zeigen, worüber eine Verbindung läuft. Neue Anleitung „QUIC neben TCP“ (`docs/de/quic.md`) mit Messwerten bei Verzögerung und
  Verlust; `node interop/load.ts` misst Go und Rust auch über QUIC, `node interop/load-docker.ts net` mit Verzögerung und Verlust. Damit ist QUIC
  in Go und Rust fertig; die Vorlagen von `alligator new` bekommen es nach einer Alpha. Alte und neue Knoten verstehen sich. SPEC 0.169.
- Tokens und Widerrufe durchgesehen (2026-12-26): Ein Root mit Bereich kann sich über eigene Facts keine weiteren Methoden mehr geben,
  leere Bytes als Argument halten keinen Knoten in TypeScript mehr an, und eine Gegenseite, die nicht antwortet, verhindert nicht mehr,
  dass ein Knoten von Widerrufen erfährt. Ein Check im Token, z. B. ein regulärer Ausdruck, hält keinen Knoten mehr an. Ging die Uhr eines Knotens einmal vor, holt er gelöschte Widerrufe nach. Alte und neue
  Knoten verstehen sich. SPEC 0.161.
- Eigene Geräte und Einladungen durchgesehen (2026-12-26): Ein anderes eigenes Gerät verlängert ein Token nur noch um dieselbe Frist,
  und geht das ausstellende Gerät verloren, gilt auch das verlängerte nicht mehr. Ein Kontakt kann niemanden mehr aussperren, indem er
  ihn als sein verlorenes Gerät meldet. Ein Widerruf schließt die Einladung, `invite close` schließt sie auch ohne. Eine Einladung für
  ein eigenes Gerät nimmt der Knoten nur an, wenn die Person das bestätigt. Alte und neue Knoten verstehen sich. SPEC 0.162.
- Schritt GS.9 (2026-12-26): Wer ein Netz gegründet hat, wird nie Gast seines Gasts. Und wer ausgeschlossen ist, kommt nicht über eine
  Einladung zurück, die er kennt: Sie wird geschlossen. Alte und neue Knoten verstehen sich. SPEC 0.163.
- Netzschlüssel durchgesehen (2026-12-26): Wer ausgeschlossen ist, bekommt den neuen Schlüssel auch über seine anderen Geräte nicht mehr,
  und die App fragt, ob diese mitgehen sollen. Ein Knoten verliert den gültigen Schlüssel nicht mehr, wenn eine Erneuerung wegfällt oder
  irgendwo eine Uhr falsch geht, und eine gelöschte oder kaputte `renewals.key` schreibt er wieder. `alligator network renew` übernimmt aus den
  Ordnern der Services nur noch, was ein Berechtigter signiert hat. Alte und neue Knoten verstehen sich. SPEC 0.164.
- Handshake durchgesehen (2026-12-26): Eine Verbindung zählt beim Angewählten erst, wenn die erste gültige Nachricht da ist; eine
  mitgeschnittene und wiederholte Anmeldung belegt keinem Peer mehr seine Plätze. Sind alle Plätze für laufende Handshakes voll, macht
  der älteste Platz, statt dass niemand mehr hereinkommt. Alte und neue Knoten verstehen sich. SPEC 0.165.
- Gäste eines Ausgeschlossenen (2026-12-26): Sie müssen nicht mit ihm gehen. Mit einer neuen Einladung und `alligator invite accept … --follow`
  nehmen sie den Netzschlüssel ab jetzt von einem anderen. Alte und neue Knoten verstehen sich. SPEC 0.166.
- Fremde Daten durchgesehen (2026-12-26): Wer ruft und die Antworten nie liest, kann einem Knoten weder den Speicher füllen noch in Go die
  anderen Verbindungen anhalten; nimmt er 30 s lang nichts ab, schließt der Knoten. Das Byte-Budget zählt, was ein Wert im Speicher belegt, auch
  bei Aufrufen, die auf die Zulassung warten. Viele leere Teile eines WebSocket-Rahmens halten keinen Knoten in TypeScript mehr an.
  Alte und neue Knoten verstehen sich. SPEC 0.170.
- Fremde Daten, zweiter Teil (2026-12-26): Eine Prüfung gegen ein Schema endet nach einer Million Schritten, eine Einladung führt unter Windows
  nie zur Pipe eines fremden Rechners, und hinter einem Proxy kann kein Client seine Adresse selbst wählen. Wer auf Abbrüche oder nach seinen
  Tokens gefragt nie antwortet, belegt damit keine Plätze mehr und hält nichts mehr auf. Alte und neue Knoten verstehen sich. SPEC 0.171.
- Durchgesehen, wie Knoten einander finden (2026-12-26): Eine falsche Antwort im LAN hält die richtige nicht mehr auf.
  In der eigenen DHT halten erfundene Server eine Suche nicht mehr an, niemand füllt allein den Speicher eines Servers, und
  eine signierte Antwort gilt nur noch für die Frage, auf die sie antwortet. Ein Knoten hinter NAT hält sich nur für
  öffentlich, wenn wirklich jemand bei ihm ankommt, und er startet auch, wenn ein pkarr-Relay nicht antwortet. Alte und neue Knoten
  verstehen sich in der eigenen DHT nicht mehr, sonst schon. SPEC 0.172.
- App und Befehl durchgesehen (2026-12-26): Der Befehl gibt die Passphrase aus der Umgebung an kein anderes Programm weiter, und Texte fremder
  Knoten steuern das Terminal nicht mehr. In der App prüft der Teil, der die Schlüssel hält, selbst, welche Dateien und Programme der Web-Teil
  nutzen darf, und fragt den Benutzer. Ein Link mit einer Einladung geht nur noch an die eigene App. Alte und neue Knoten verstehen sich.
  SPEC 0.173.
- QUIC mit den Regeln aus der Durchsicht zusammengeführt (2026-12-26): Auch über QUIC zählt eine Verbindung erst mit ihrer ersten gültigen
  Nachricht, der älteste laufende Handshake macht Platz, und wer nichts abnimmt, belegt nicht beliebig viel Speicher. Ein Stream, den
  niemand liest, hält die anderen nicht auf. Alte und neue Knoten verstehen sich über TCP und WebSocket; über QUIC muss die erste
  Nachricht jetzt auf dem ersten Stream kommen, das war in keiner Veröffentlichung anders. SPEC 0.174.
- Tokens nicht mehr für Fremde (2026-12-26): Wer nur den Netzschlüssel (`appKey`) kennt, kann nicht mehr lesen, welche Rechte und Gruppen ein
  Knoten hat. Er zeigt seine Tokens nur noch, wen er selbst anruft und wer bei ihm zugelassen ist. Alte und neue Knoten verstehen sich.
  SPEC 0.175.
- Tempo (2026-12-27): Die Durchsichten hatten Aufrufe in Go und neue Verbindungen in TypeScript langsamer gemacht. Go schafft jetzt mehr Aufrufe als
  davor, TypeScript holt rund die Hälfte wieder auf; der Rest gehört zum Schutz vor wiederholten Anmeldungen. Kein Schutz ist weggefallen. Alte und neue
  Knoten verstehen sich, die SPEC ist unverändert.
- Schritt FP (2026-12-26): Der Befehl `alligator` kommt mit der nächsten Version auch als fertiges Programm für jedes Linux
  (x86_64 und ARM64), auch für Alpine, und `cargo binstall` findet es. Für die Bibliothek braucht es weiter einen C-Compiler.
  Am Protokoll ändert sich nichts.
- Zweite Alpha veröffentlicht (2026-12-27): `2.0.0-alpha.2` auf crates.io und npm (unter `next`), `v0.1.0-alpha.2` für Go, die App `0.2.0`, und zum ersten Mal
  der Befehl als fertiges Programm für Windows und jedes Linux. Neu sind vor allem QUIC, der Netzschlüssel, der sich im Betrieb erneuern lässt, und viele
  behobene Fehler aus den Durchsichten. Was alte und neue Knoten miteinander können, steht im Text zum Release der App. SPEC 0.175.
- Netzwechsel über TCP schneller (2026-12-27): Wechselt ein Rechner das Netz, etwa vom WLAN ans Kabel, bemerkt der Knoten es nach 5 bis 10 s statt nach
  bis zu 60 s. Verbindungen von der alten Adresse beendet er sofort, statt auf das Keepalive zu warten. Klappt die direkte Verbindung danach nicht
  gleich, versucht er es nach 3 min noch einmal statt nach 30 min. Alte und neue Knoten verstehen sich. SPEC 0.176.
- `alligator dev` hält Typ-Dateien aktuell (PN21, 2026-12-27): Ändert ein Service seine Methoden, schreibt `dev` die Dateien von `alligator types` im Projekt
  neu, die nicht mehr passen. Aus welchem Service eine Datei stammt, steht in ihrer dritten Zeile. Am Protokoll ändert sich nichts. SPEC 0.177.
- Einladung mit zu langem Namen (RF20, 2026-12-27): Passt die öffentliche Adresse nicht in die Einladung und stehen nur Adressen aus dem lokalen Netz darin,
  warnen der Befehl und die App jetzt und nennen die Abhilfe. Am Protokoll ändert sich nichts. SPEC 0.177.
- Stille Verbindung zum Relay (2026-12-27): Wer bei einem Relay eine Reservierung hält, schickt im Leerlauf keine Nachrichten mehr dorthin, und das Relay
  auch nicht. Alte und neue Knoten verstehen sich. SPEC 0.178.
- Aufrufe wiederholen (2026-12-27): Trifft ein Aufruf eine Verbindung, die gerade schließt (`421`), wiederholt ihn der Knoten über eine andere, bis die Frist
  für den Aufbau vorbei ist, statt nur einmal. Der Befehl macht es ebenso. Am Protokoll ändert sich nichts. SPEC 0.179.
- Zu langer Pfad des lokalen Sockets (CI24, 2026-12-27, nur Linux und macOS): Bibliotheken, Befehl und App nennen jetzt den Grund statt nur `Handshake`, und
  ein zweiter Start über so einen Pfad löscht den Socket eines laufenden Knotens nicht mehr. Am Protokoll ändert sich nichts. SPEC 0.180.
- Wiederholen nach einem Abbruch (VM16, 2026-12-27): Bricht die Verbindung mitten in einem Aufruf ab (`502`), wiederholt ihn `nodeCall` einmal, aber nur bei
  Methoden, die mit `"idempotent": true` beschrieben sind. Am Protokoll ändert sich nichts. SPEC 0.181.
- Lokales Netz vor dem Relay (4f.8, Befund 11, 2026-12-27): Mit mDNS wartet der Weg über ein Relay 100 ms auf eine Antwort aus dem LAN, und ein direkter Versuch
  wartet nie auf einen über ein Relay. Am Protokoll ändert sich nichts. SPEC 0.182.
- Alles über den Proxy (WSB21, 2026-12-27): Ist ein HTTP-Proxy eingestellt, gehen jetzt auch die Anfragen an pkarr-Relays und die Suche der App nach Updates
  darüber. Bisher gingen sie an ihm vorbei. Am Protokoll ändert sich nichts. SPEC 0.183.
- Methodenliste nur einmal holen (VM23, 2026-12-27): Ein Knoten merkt sich das Manifest eines anderen für alle Verbindungen. Beim nächsten Verbinden
  fragt er nur neu, wenn sich der Hash geändert hat. Am Protokoll ändert sich nichts. SPEC 0.184.
- Keine Blockade am Relay (4f.9, Befund 5, 2026-12-27): Wählte die Anwendung ein Relay selbst, während viele Verbindungen über dieses Relay aufgebaut wurden,
  konnten beide 15 s lang aufeinander warten. Das kommt nicht mehr vor. Am Protokoll ändert sich nichts. SPEC 0.185.
- Tests in TypeScript (2026-12-27): Sie hängen nicht mehr davon ab, wie schnell der Rechner gerade ist. Vorher scheiterte unter Last ab und zu einer.
- Einmal-Schlüssel überschreiben (ES, 2026-12-27): Was nur der Handshake braucht, füllen TypeScript, Go und Rust danach im Speicher mit Nullen. Wer den
  Speicher später liest, findet diese Schlüssel dort nicht mehr. Am Protokoll ändert sich nichts. SPEC 0.186.
- Schnell oder zuverlässig, je Methode (QU3, 2026-12-27): Zählt nur der neueste Wert, etwa bei Bewegungen oder Messwerten, steht in der Beschreibung
  der Methode `"delivery": "fast"`. Zwischen Go und Rust gehen ihre Items über QUIC dann einzeln in Datagrammen; verlorene werden nicht wiederholt und
  halten nichts auf. Überall sonst laufen sie wie bisher über die Verbindung. Alte und neue Knoten verstehen sich. SPEC 0.187.
- `npm install alligator@latest` holt die Alpha (PUB18, 2026-12-27): `latest` zeigt auf npm nicht mehr auf den Vorgänger 1.2.2, sondern auf 2.0.0-alpha.2. Vorher
  fand die Suche von npm das Paket nicht, weil 1.2.2 als veraltet markiert ist. Am Protokoll ändert sich nichts.
- Metadaten-Stufe 2 gestrichen (G4b, 2026-12-27): Der feste Takt mit Deck-Traffic war geplant, aber nie gebaut; er hätte je Verbindung und Richtung rund 900 MB
  am Tag gekostet. `metadata` kennt jetzt 0 (aus) und 1 (Padding, Standard). Alte und neue Knoten verstehen sich. SPEC 0.188.
- Services rufen einander leichter auf (SA1 bis SA3, 2026-12-27): Eine Methode hat den laufenden Knoten jetzt bei sich (`c.node`, Go `r.Node`). Ein Knoten liest
  neue Tokens ein, während er läuft, und meldet 14 Tage vorher, wenn eines abläuft. Fehlt das Token für einen anderen Knoten, steht das in der Fehlermeldung.
  Alte und neue Knoten verstehen sich. SPEC 0.189.
- Mehrere Entwickler, mehrere Instanzen (SA4 und SA5, 2026-12-27): Wer ein Projekt aus Git holt, legt sich mit `alligator new network dev` sein eigenes
  Test-Netz an; die Erlaubnisse stehen in `project.json`. Läuft ein Service auf mehreren Servern, stehen alle unter einem Namen, und `namedCall` verteilt
  die Aufrufe auf sie. Am Protokoll ändert sich nichts. SPEC 0.189.
- Alte Verbindungen schneller loswerden (ND1, 2026-12-27): Stürzt ein Programm ab und startet neu, blieb seine alte QUIC-Verbindung bis zu einer Minute
  stehen; nach vier Neustarts wies der Knoten es ab. Jetzt fragt er auf der alten nach und schließt sie, wenn 5 s lang nichts kommt. Alte und neue Knoten
  verstehen sich. SPEC 0.190.
- Der Befehl für Linux ist schneller (FP4, 2026-12-27): Die fertigen Programme bringen den Speicher-Verwalter mimalloc mit, denn der von Alpine wird mit
  vielen Aufrufen zugleich langsam. Gemessen: vier Peers über TCP 370 000 statt 99 000 Aufrufe in der Sekunde, ein Stream 670 statt 180 MB/s. Der Knoten braucht
  dafür im Leerlauf 25 statt 14 MiB. Wer mit `alligator new service` anfängt, hat es im Dockerfile. Am Protokoll ändert sich nichts.
- Neue Services mit QUIC und schnellen Daten (VQ, 2026-12-27): `alligator new service` schreibt bei Rust und Go gleich die QUIC-Adresse mit hinein und in allen drei
  Sprachen die Methode `play` als Beispiel für schnelle Daten. Dürfen andere die Seed-Datei lesen, warnt der Service beim Start.
- Noise verglichen (ZN, 2026-12-27): `node interop/noise.ts` lässt den eigenen Noise-Code in TypeScript mit zufälligen Eingaben gegen `flynn/noise` und `snow`
  laufen. 4 500 Handshakes, kein Unterschied. Läuft jetzt bei jedem Prüflauf mit.
- Zone in der App (ZBB3, 2026-12-27): Bei den Berechtigungen eines Knotens gibt „Zone geben …“ ihm eine Zone wie `ch`. Bisher ging das nur mit dem Befehl.
- `node call` nennt über QUIC den richtigen Grund (CI28, 2026-12-28): Lässt ein Knoten den Aufrufer nicht zu, steht das jetzt da, nach 10 s. In den Versionen davor hieß
  es nach 20 s, der Knoten schließe gerade. Am Protokoll ändert sich nichts.
- Dritte Alpha veröffentlicht (2026-12-28): `2.0.0-alpha.3` auf crates.io und npm, `v0.1.0-alpha.3` für Go, die App `0.3.0` und der Befehl als fertiges Programm.
  Neu sind vor allem schnelle Daten über QUIC, Services, die neue Tokens im Betrieb einlesen, und Zonen in der App. Wer Go-Knoten mit QUIC betreibt, sollte
  aktualisieren: In `v0.1.0-alpha.2` konnte die Gegenseite einen solchen Knoten beenden. SPEC 0.190.
- Widerruf in der DHT (CI31, 2026-12-28): Kam ein Widerruf genau in dem Augenblick, in dem ein Knoten einen anderen in die eigene DHT aufnahm, blieb dieser bis zu
  einem Tag darin. Go und Rust prüfen das jetzt beim Aufnehmen noch einmal. Am Protokoll ändert sich nichts.
- Schlüssel am Ende einer Verbindung (ES6, 2026-12-28): TypeScript, Go und Rust überschreiben die Schlüssel einer Verbindung, sobald sie endet, über QUIC auch die
  ihrer Streams und Datagramme. Wer Traffic aufgezeichnet hat und später den Speicher liest, findet sie dort nicht mehr. Auf der Leitung ändert sich nichts.
  SPEC 0.191.
- Typ-Dateien mit dem Namen eines Service (SA10, 2026-12-28): Die Funktionen aus `alligator types` nehmen statt der Peer-ID auch den Namen, den `alligator allow`
  eingetragen hat, und verteilen die Aufrufe auf seine Instanzen, in Rust, Go und TypeScript und auch bei Streams. Am Protokoll ändert sich nichts. SPEC 0.192.
- Direkte Verbindung nach einem Netzwechsel (CI32, 2026-12-28): Wechselt ein Rechner das Netz und merkt sich der Router die alte Verbindung noch, klappt der direkte Weg erst später.
  Der Knoten versucht es jetzt 6 min lang alle 3 min statt nur einmal. Alte und neue Knoten verstehen sich. SPEC 0.193.
- Höchstdauer für Tokens je Aussteller (MD1, 2026-12-28): Ein Knoten kann festlegen, dass Tokens eines Roots nur gelten, wenn sie in höchstens so vielen Tagen enden,
  zum Beispiel 7. Das ist freiwillig: `alligator node roots scope … --max-days 7`, in der App oder in `node.json`. Ein Knoten vor 0.194 startet mit dieser Angabe
  nicht, sonst ändert sich nichts. SPEC 0.194.
- Apps in `alligator dev` (DA, 2026-12-28): Der Befehl startet die Apps eines Projekts zusammen mit den Services und nach jeder Änderung neu. Die Einladung, die eine
  App beim ersten Start braucht, holt er selbst. Ohne App ändert sich nichts, am Protokoll auch nicht. SPEC 0.195.
- Peers sofort finden (CI33, 2026-12-28): Wer gleich nach dem Start eines Knotens beim Relay nach ihm fragte, bekam bis zu eine Stunde lang veraltete Adressen und fand ihn oft
  nicht. Das Relay fragt den verbundenen Knoten jetzt jedes Mal neu. Es genügt, das Relay zu aktualisieren; alte und neue Knoten verstehen sich. SPEC 0.196.
- Eigene Geräte über ein Relay einladen (RF19, 2026-12-28): Eine Einladung mit App-Key (`--device`, `--net`) hat jetzt Platz für die Adresse des Relays. Dafür darf sie
  bis 400 statt 300 Zeichen lang sein, der QR-Code wird etwas feiner; gewöhnliche Einladungen bleiben kurz. Ältere Knoten lesen auch die längeren. SPEC 0.197.
- Annehmen im lokalen Netz (4c.7, 2026-12-28): Läuft der eigene Knoten beim Annehmen einer Einladung nicht und stimmen ihre Adressen nicht mehr, sucht der Befehl den
  Einladenden jetzt auch im lokalen Netz, wenn beide Knoten mDNS eingeschaltet haben. Ein laufender Knoten machte das schon. Alte und neue Knoten verstehen sich. SPEC 0.198.
- Alle Netzwerkkarten in Rust (OF8, 2026-12-28): Ein Rust-Knoten merkt jetzt auch, wenn sich nur eine zweite Netzwerkkarte ändert, und nennt im lokalen Netz die
  Adressen aller Karten, wie Go und Node.js. Dafür kam das kleine Paket `if-addrs` dazu. Alte und neue Knoten verstehen sich. SPEC 0.199.
- Rechte enden sofort (RE, 2026-12-28): Ein laufender Stream hört auf, wenn sein Token abläuft oder widerrufen wird, und ein abgelaufenes Token lässt niemanden mehr zu.
  Geht die Liste der Widerrufe eines Roots verloren, sagt der Befehl das und holt sie mit `alligator root revocations` aus einem Knoten zurück; vorher hätten die
  Knoten neue Widerrufe still weggelassen. Alte und neue Knoten verstehen sich. SPEC 0.200.
- `NOTIFY`s der Reihe nach (NO, 2026-12-29): In einem Rust-Knoten und in Go überholten sich Nachrichten ohne Antwort auf dem Weg zum Handler, über TCP und QUIC. Jetzt beginnt
  ihr Handler in allen drei Sprachen in der Reihenfolge, in der sie ankommen. In Rust und TypeScript gilt das, bis er zum ersten Mal wartet; in Go wartet er, bis der vorige
  derselben Verbindung fertig ist. Alte und neue Knoten verstehen sich. SPEC unverändert.
- Kurze Schübe schneller Daten (FQ, 2026-12-29): Gehören mehrere Items zusammen, z. B. die Stücke eines Bildes, steht in der Beschreibung der Methode neben
  `"delivery": "fast"` jetzt auch `"queue": 32`. So viele dürfen dann beim Sender und beim Empfänger warten; bisher ersetzte jedes neue Item das wartende. Der Speicher
  je Verbindung bleibt begrenzt. Ohne die Angabe ändert sich nichts. Alte und neue Knoten verstehen sich, ein alter übergeht die Angabe. SPEC 0.201.
- Rust: Schnelle Daten halten die Handler nicht mehr auf (2026-12-29): Kamen über QUIC so viele Datagramme, dass immer schon das nächste da war, las Rust ohne Pause weiter, und
  der Handler, der sie verarbeiten soll, stand sekundenlang still. Jetzt gibt das Lesen nach 16 Datagrammen ab. Go war nicht betroffen, TypeScript hat keine Datagramme.
- Go: Das Ende eines Streams überholt kein Item mehr (2026-12-29). Ging ohne Datagramme gerade noch ein schnelles Item hinaus, während die Anwendung den Stream schloss, kam
  selten erst das Ende und dann das Item an, und der Aufruf endete mit 400. Jetzt stellt Go das Item im selben Schritt in die Reihe, in dem es zählt, wie Rust.
- Überholte Items annehmen (FQ5, 2026-12-29): Über QUIC können sich schnelle Items überholen, und der Empfänger warf ein überholtes weg. Mit `"ordered": false` in der
  Beschreibung der Methode kommt es trotzdem an, zum Beispiel ein Stück eines Bildes. Braucht das Programm die Reihenfolge, nummeriert es die Items selbst. Ohne die
  Angabe ändert sich nichts. Alte und neue Knoten verstehen sich. SPEC 0.202.
- Schneller wieder direkt nach einem Netzwechsel (CI32, 2026-12-29): Wechselte ein Rechner das Netz, wusste sein Router je nach Linux der Gegenseite noch 6 bis 7 min nichts
  vom Ende der alten Verbindung, und die neue blieb so lange beim Relay, manchmal 30 min. Knoten in Go und Rust unter Linux beenden eine Verbindung, deren Gegenseite nicht mehr
  antwortet, jetzt mit einem Reset; die direkte steht nach gut 3 min. Es genügt, die Gegenseite zu aktualisieren. Am Protokoll ändert sich nichts.
- Ein Relay in Rust erkennt Rechte auch beim ersten Aufruf (CI35, 2026-12-29): Rief ein Knoten sofort nach dem Verbinden an, hielt ihn ein Relay in Rust selten für einen Gast und
  wies ihn ab, wenn die Plätze für Gäste voll waren. Jetzt wartet der Aufruf immer, bis die Rechte geladen sind, wie in Go und TypeScript. Am Protokoll ändert sich nichts.
- Vollmacht für Partner, erster Teil (DK, 2026-12-29): Ein Netz kann einem Partner erlauben, seinen Leuten selbst Tokens auszustellen, in einem festen Bereich und höchstens ein
  Jahr. Fertig sind die Form der Vollmacht, das Ausstellen und die Prüfung in Rust, Go und TypeScript. Methoden der Verwaltung oder alle Methoden kann sie nie enthalten. Die
  Knoten nutzen sie noch nicht, das kommt als Nächstes. Alte und neue Knoten verstehen sich. SPEC 0.203.
- Vollmacht für Partner, zweiter Teil (DK, 2026-12-29): Knoten in Rust, Go und TypeScript beachten die Vollmacht. Sie kommt mit dem Token; die Tokens des Partners gelten dann
  in ihrem Bereich, ohne dass ein Knoten etwas einträgt. Das eigene Netz kann sie jederzeit widerrufen, der Partner seine Tokens selbst. Dabei neu für alle Roots: Die Liste
  eines Roots mit Bereich trifft nur seine eigenen Tokens, und für die Höchstdauer zählt nur der Ablauf, den der Root selbst unterschrieben hat. Der Befehl und die App folgen.
  Alte und neue Knoten verstehen sich; alte lehnen Tokens von Partnern ab. SPEC 0.204.
- Ein Widerruf beendet laufende Streams auch dann, wenn die Prüfung zu lange dauert (RE8, 2026-12-29): Bisher liefen ein Stream und eine Port-Weiterleitung weiter, solange der
  Knoten zu keiner Entscheidung kam, und das lag auch in der Hand des Aufrufers. Jetzt gilt das höchstens zweimal in Folge, dann endet der Stream mit `403`. In Rust, Go und
  TypeScript. Alte und neue Knoten verstehen sich. SPEC 0.205.
- Vollmacht für Partner, dritter Teil (DK, 2026-12-29): der Befehl. `alligator partner allow` stellt eine Vollmacht aus und schreibt sie in eine Datei, `partner ls` zeigt alle
  und erinnert 30 Tage vor dem Ende, `partner revoke` nimmt einem Partner alles wieder. Er nennt die Datei bei `token issue --mandate`; was kein Knoten annehmen würde, lehnt schon
  der Befehl ab. Dazu eine Anleitung auf der Website. Die App folgt. SPEC 0.206.
- Vollmacht für Partner, vierter Teil (DK, 2026-12-29): die App. Unter Zugang gibt es „Partner selbst Zugang geben lassen“: Vollmacht ausstellen, sehen, was gilt, alles entziehen;
  und für den Partner das Ausstellen mit einer Vollmacht. Vor jeder Vollmacht fragt das System, nicht die Oberfläche. „Berechtigung prüfen“ zeigt, wessen Partner ein Token
  ausgestellt hat. Mit Anleitung in der Hilfe, in allen Sprachen der App. Zwischen Knoten ändert sich nichts.
- Vollmacht für Partner, eigene Prüfung (DK33 bis DK44, 2026-12-29): Vor der nächsten Alpha noch einmal ganz durchgesehen, die Funde sind behoben. Ein Token, das ein Partner
  mit einer Vollmacht ausstellt, nennt jetzt deren Aussteller und zählt nur bei dessen Knoten, nicht bei denen des Partners. „Alles entziehen“ trifft den Partner als Ganzes,
  auch wenn eine Vollmacht nirgends notiert ist; für einen neuen Anfang braucht er einen neuen Root. Knoten prüfen das Ende eines Tokens selbst, speichern nur, was sie
  geprüft haben, und holen von Fremden nach 16 abgelehnten Tokens keine weiteren. Alte und neue Knoten verstehen sich; alte lehnen Tokens von Partnern ab. SPEC 0.207.
- Widerrufe kommen zuverlässiger an (RE9 bis RE12, 2026-12-29): Ein Knoten fragt je Root und Viertelstunde bis zu drei verschiedene Peers statt einen; vorher konnte ihm einer allein
  Widerrufe vorenthalten. Lange Listen kommen in Teilen ganz an. Wessen Token wieder gilt, ist gleich wieder zugelassen, und auch ein Aufruf ohne Höchstdauer endet mit dem
  Recht. In Go bleibt nach dem Ende einer Verbindung keine Schlange von `NOTIFY`s übrig (NO6). Alte und neue Knoten verstehen sich. SPEC 0.208.
- Ein Einzelner kann ein Relay nicht mehr für andere blockieren (RL, 2026-12-29): Ein Relay zählt jetzt je Peer und je Ziel, auch bei Peers mit Recht; bisher konnte einer alle
  Plätze belegen. Ein Knoten hinter einem Relay hält für Handshakes über dieses Relay eigene Plätze frei, so stören sie die direkten nicht, und ein Relay, das lügt, bekommt
  nicht mehr Verbindungen von ihm als ein ehrliches. Beim Hole Punching zählt die eigene Adresse nur, wenn sie nicht von einem einzelnen Fremden kommt. Alte und neue Knoten
  verstehen sich. SPEC 0.209.
- QUIC: stille Streams kosten kaum noch Speicher (QU6, 2026-12-29): Eine Gegenseite kann mit einem kleinen Paket alle 256 Streams öffnen. Bisher legte der Knoten für jeden
  sofort Puffer an, zusammen rund 30 MB je Verbindung in Go; jetzt sind es knapp 3 MB. Dazu hat jeder QUIC-Port seinen eigenen Schlüssel, mit dem er nach einem Neustart alte
  Verbindungen beendet, Rust glaubt eine neue Adresse der Gegenseite erst, wenn sie bewiesen ist, und Go antwortet auf Versuche mit gefälschtem Absender nur noch mit einem
  kleinen Paket. Alte und neue Knoten verstehen sich. SPEC 0.210.
- Berechtigungen vor dem Ende erneuern (OF5, 2026-12-30): „Erneuern“ steht in der App jetzt schon, wenn ein Recht in höchstens 7 Tagen endet, nicht erst danach. Der Dialog
  zeigt alles, was die bisherige Berechtigung erlaubt, und nichts anderes wird unterschrieben. Ein verbundener Knoten bekommt die neue gleich, einem Gerät schickt man die
  Einladung. Ist eine Berechtigung schon ersetzt, warnt die App nicht mehr, und „Entziehen“ bei der neuen beendet auch die alte. Zwischen Knoten ändert sich nichts.
- Gruppen eines einzelnen Geräts ändern (GR1, 2026-12-30): Einem Gerät, das eine Einladung eingelöst hat, kann man andere Gruppen geben, ohne es neu einzuladen, mit
  `alligator invite regroup` oder in der App mit „Gruppen ändern“. Was wegfällt, gilt sofort nicht mehr; das neue Token holt sich das Gerät selbst. Geht beim Erneuern eines
  Tokens die Antwort verloren, bekommt das Gerät sie jetzt noch einmal, bisher verlor es später den Zugang. Alte und neue Knoten verstehen sich. SPEC 0.211.
- Zugang in der App einfacher (OF3, 2026-12-30): Vorne stehen Geräte, Einladungen und Gruppen, alles Technische liegt unter „Erweitert“. Jedes Gerät steht einmal da, darunter
  alle seine Rechte, woher sie kommen und bis wann sie gelten. Behält ein Gerät beim Entziehen andere Rechte, sagt es der Dialog, und eine Zeile nennt, wer sonst noch Zugang
  geben kann. Behoben: In Netzen mit Hauptschlüssel fehlte der Knopf, der den Netzschlüssel erneuert (OF11). Zwischen Knoten ändert sich nichts.
- Die App startet dunkel (OF12, 2026-12-30), wie auf den Bildern der Anleitungen. Wer schon hell oder dunkel gewählt hat, behält das.
- Methoden umbenennen (MV1, 2026-12-30): Ein Service bietet eine Methode mit `renamedFrom` eine Zeit lang auch unter ihrem alten Namen an, in Rust, Go und TypeScript.
  Der Befehl, die App und die erzeugten Typdateien zeigen, wie sie jetzt heißt; nichts wechselt von selbst, und jeder Name braucht sein eigenes Recht. SPEC 7.3 sagt, welche
  Änderungen ältere Aufrufer nicht stören. Behoben: Das Zeichen „schnell“ bei Methoden erschien in der App nie (OF13). Alte und neue Knoten verstehen sich. SPEC 0.212.
- Verlorene Geräte (CI39, 2026-12-30): Die Meldung, dass ein Gerät verloren ist, konnte verloren gehen, wenn die Verbindung zum Kontakt gerade zu Ende ging; er vertraute dem Gerät dann weiter.
  Jetzt wartet sie auf die nächste Verbindung, in Rust, Go und TypeScript. Ein Relay wies selten jemanden ab, obwohl noch ein Platz frei wurde (CI40); jetzt wartet es bis zu einer halben Sekunde.
  Alte und neue Knoten verstehen sich. SPEC 0.213.
- Vierte Alpha veröffentlicht (2026-12-30): `2.0.0-alpha.4` auf crates.io und npm, `v0.1.0-alpha.4` für Go, die App `0.4.0` und der Befehl als fertiges Programm.
  Wer Knoten betreibt, sollte alle aktualisieren: Viele Fehler bei Widerrufen, Relays und QUIC sind behoben. Neu sind vor allem Vollmachten für Partner, der einfachere Zugang
  in der App und umbenannte Methoden. Knoten der dritten Alpha und neue verstehen sich; Berechtigungen, die ein Partner ausstellt, lehnt ein alter Knoten aber ab. SPEC 0.213.
- Schnelle Streams über TCP und Relays nicht mehr gebremst (FQ8 bis FQ11, 2026-12-30): Auch mit einer großen `queue` durften nur 16 Items zugleich unterwegs sein. Von einem Video mit
  2,6 Mbit/s kam bei 50 ms hin und zurück darum nur gut die Hälfte an, während `NOTIFY` durchkam. Jetzt dürfen so viele Items unterwegs sein, wie `queue` sagt, und es kommt an, was
  gesendet wird, auch über ein Relay. Mit Datagrammen, ohne `queue` und bei normalen Streams ändert sich nichts. Alte und neue Knoten verstehen sich; schneller wird es, sobald
  der Empfänger neu ist. SPEC 0.214.
- Fünfte Alpha veröffentlicht (2026-12-30): `2.0.0-alpha.5` auf crates.io und npm, `v0.1.0-alpha.5` für Go und der Befehl als fertiges Programm; die App bleibt bei `0.4.0`.
  Neu sind die schnellen Streams mit großer `queue` über TCP und Relays. Knoten der vierten Alpha und neue verstehen sich. SPEC 0.214.
- Neue Verbindungen nachgemessen (VA1, VA2, 2026-12-31): Bei 20 ms hin und zurück kommt die erste Antwort nach rund 65 ms, beim allerersten Kontakt nach rund 150 ms, über TCP
  und QUIC fast gleich. In Rust war der erste Kontakt über QUIC 50 ms langsamer, weil es zweimal unnötig wartete; das ist behoben. Am Protokoll ändert sich nichts. SPEC 0.214.
- Schnelle Streams auf einer langsamen Leitung (FQ12 bis FQ16, 2026-12-31): Mit `streamPace` staut sich unterwegs nur noch so viel, wie die Anwendung erlaubt; der Rest wartet beim Sender, wo Neueres
  Älteres ersetzt. `streamLine` sagt, was die Leitung gerade schafft, damit die Anwendung rechtzeitig weniger sendet. Über QUIC gehen solche Streams mit einer `queue` über 16 über den Stream statt in
  Datagrammen, und Verlorenes wird wiederholt. In einem Videoanruf über 1 Mbit/s kam das Bild so nach 0,2 statt 0,7 s an und der Ton nach 0,16 statt 1,5 s (TCP); über QUIC stand das Bild 3 bis 5 statt
  9 bis 20 % der Zeit still. Behoben ist ein Fehler in Rust: Neben einer großen Übertragung über QUIC ging kein Datagramm hinaus. Alte und neue Knoten verstehen sich; für QUIC müssen beide neu sein. SPEC 0.215.
- Die Bremse überprüft (FQ17 bis FQ25, 2027-01-01): Beim Wechsel in ein Netz mit längeren Wegen, etwa von WLAN auf Mobilfunk, bremste `streamPace` gut 20 s viel zu stark; jetzt sind es rund 5 s.
  Auf langsamen Leitungen mit langer Laufzeit schwankte sie und nutzte zum Teil nur rund drei Viertel davon; jetzt ist es fast alles. „Zu langsam“ endet, auch wenn die Anwendung ganz aufhört zu senden, und viele
  kleine Items kosten kaum noch Rechenzeit. In Rust konnte beim Wechsel zu Datagrammen selten ein Item verfallen; das ist behoben. Bei einer `queue` von 24 vergibt der Empfänger das größere Fenster in zwei
  Teilen. Alte und neue Knoten verstehen sich. SPEC 0.216.
- Die Bremse noch einmal geprüft (FQ26 bis FQ29, 2027-01-01): In Rust blieb ein Stream mit `streamPace` manchmal nach 32 Items für immer stehen; das ist behoben. Go und TypeScript konnten abstürzen, wenn die
  Gegenstelle sehr viele Items auf einmal bestätigte; auch das ist behoben. Beides war nie in einer veröffentlichten Version. Die SPEC schreibt jetzt fest vor, in welchen Schritten der Empfänger bestätigt.
  Alte und neue Knoten verstehen sich. SPEC 0.217.
- „Zu langsam“ nur noch, wenn beim Sender wirklich etwas wartet (FQ30, 2027-01-01): Über WLAN schwankt die Laufzeit, und `streamLine` meldete auch auf einer freien Leitung oft „zu langsam“. Eine Anwendung,
  die darauf allein hört, sendete grundlos viel weniger; in echten Anrufen kommt jetzt knapp doppelt bis dreimal so viel Bild an. Bricht eine Leitung wirklich ein, steht das Bild bei einer solchen Anwendung danach etwas
  länger still. Was gesendet wird und das Protokoll ändern sich nicht. SPEC 0.218.
- „Zu langsam“ auch mit kurzer `queue` (FQ31, 2027-01-01): Mit `queue` 1 bis 4 wird das älteste Item verworfen, bevor es lange wartet, und nach 0.218 blieb die Meldung auf einer wirklich langsamen Leitung oft aus. Jetzt
  zählt auch, was in den letzten 300 ms verworfen wurde. SPEC 0.219.
- „Zu langsam“ auch bei Datagrammen mit kurzer `queue` (FQ32, 2027-01-01): Über QUIC ohne `streamPace` blieb die Meldung in Go und Rust auf einer wirklich langsamen Leitung fast immer aus. Jetzt zählt auch, was QUIC selbst
  misst: Alles braucht länger, und ein Teil kommt nicht durch. Gemessen steht die Meldung auf langsamen Leitungen 72 bis 100 % der Zeit und auf freien, auch neben einem großen Upload, gar nicht. Sendet eine
  Anwendung deswegen gar nichts mehr, kann sie nach 0,3 s wieder anfangen. SPEC 0.220.
- Eine Berechtigung zählt auf jeder Verbindung (CI45, 2027-01-02): Nahm ein Knoten über ein Relay eine Einladung an und entstand gleichzeitig die direkte Verbindung, kannte diese die neue Berechtigung selten nicht. Der erste
  Aufruf blieb dann 10 s ohne Antwort, und der Gastgeber trennte. Jetzt legt der Knoten sie auch dort vor, in Rust, Go und TypeScript. Dasselbe gilt für Berechtigungen, die jemand mit der Kennung ihres Ausstellers einträgt. Der
  Fehler steckte auch in den veröffentlichten Versionen. Alte und neue Knoten verstehen sich. SPEC 0.221.
- Sechste Alpha veröffentlicht (2027-01-02): `2.0.0-alpha.6` auf crates.io und npm, `v0.1.0-alpha.6` für Go und der Befehl als fertiges Programm; die App bleibt bei `0.4.0`.
  Neu sind eine Grenze für schnelle Streams auf langsamen Leitungen und die Meldung, dass eine Leitung zu langsam ist. Knoten der fünften Alpha und neue verstehen sich. SPEC 0.221.
- Grenzen für schnelle Streams gegenüber einem unehrlichen Empfänger (FQ33, 2027-01-02): Ein Sender mit `streamPace` hat nie mehr als 256 Items unterwegs, auch wenn der Empfänger mehr erlaubt, und ein wiederholtes
  `$fast` kostet nichts mehr. Gefunden bei einer eigenen Durchsicht. Alte und neue Knoten verstehen sich. SPEC 0.222.
