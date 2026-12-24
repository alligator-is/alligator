# Alligator v2 – Planung

Stand: 2026-12-20. Bezieht sich auf [SPEC.md](SPEC.md) (jetzt Entwurf 0.9).

Dieses Dokument enthält:

- **Abschnitt 1:** Befunde aus der Durchsicht der SPEC 0.2 mit Änderungsvorschlägen
- **Abschnitt 2:** Entscheidungen, die vor Phase 1 noch fehlen
- **Abschnitte 3–6:** Phasen 1 bis 4 im Detail, mit Abnahmekriterien
- **Abschnitt 7:** Formulierungen für die offenen L-Punkte (Vorschlag für SPEC 0.4)
- **Abschnitt 8:** Sicherheit: Bedrohungsmodell, Härtung (S1–S12), Quantencomputer (Q1–Q3),
  Schutz der Metadaten (8.8, M1–M10) und die vorgezogene PQ-Authentisierung (8.9)
- **Abschnitt 9:** `alligator-admin`, das neue Verwaltungswerkzeug (Vorschlag)
- **Abschnitt 10:** Verbindungen: automatischer Aufbau, NAT-Traversal, Lastverteilung (ohne libp2p)
- **Abschnitt 11:** Datenschutz: DSGVO und Schweizer DSG
- **Abschnitt 12:** was ich von dir brauche

Reihenfolge der Phasen: 1 → **1b (`pq` mit PQ-Authentisierung)** → 2 → **2b (Metadaten-Stufe 2)**
→ 3 → **3b (`alligator-admin`, Admin-API; Schritte in 5b)** → 4 mit Verbindungsmanager und Lastverteilung
→ **4b (NAT: Relay, Hole Punching)** → 5 → 6 → 7.
Alle Phasen in JS, Go und Rust.

**Anhang D der SPEC** (die Liste aller Entwürfe, zuletzt rund 1.500 Zeilen) ist seit 0.137
gestrichen, Entscheidung des Nutzers vom 2026-12-24: Was sich je Entwurf ändert, steht in der
Git-Historie von `SPEC.md`, die Begründung hier. Ab 2.0.0 kommt in Anhang D eine kurze Liste je Version.

**Status:** Alle Befunde sind in die SPEC übernommen (siehe die Git-Historie von `SPEC.md`):
B1–B8, L12, L13 in 0.3; L1–L3, L5–L11, L14, S1–S12, `pq` als Standard (Q1), der
Stufenplan für Signaturen (Q2/Q3) und der Zustandsautomat (Anhang E) in 0.4.
L4 ist durch `$present` (B6) gelöst. Dieses Dokument bleibt als Begründung und als
Arbeitsplan für die Phasen.

In **0.5** übernommen: Schutz der Metadaten (8.8, SPEC 5.3) und die vorgezogene
PQ-Authentisierung der Peers samt hybriden Roots (8.9, SPEC 4.1 und 8.11).

---

## 1. Befunde aus der Durchsicht

### 1.1 Vor Phase 1 zu klären (betrifft das Wire-Format von Phase 1) – ✅ übernommen in 0.3

| Nr | Abschnitt | Problem | Vorschlag |
|---|---|---|---|
| B1 | 6.1, 6.2 | **ID-Wiederverwendung nach Abbruch ist nicht sicher.** Der Aufrufer bricht mit `ERROR 499` ab, hält den Aufruf damit für beendet und vergibt die ID sofort neu. Unterwegs befindliche `ITEM`s oder ein `DONE` des Aufgerufenen zum *alten* Aufruf landen dann beim *neuen*. | Der Aufrufer gibt eine ID erst frei, wenn er vom Aufgerufenen `DONE` oder `ERROR` erhalten hat. Der Aufgerufene beantwortet ein `ERROR` des Aufrufers mit `ERROR 499`, sofern er den Aufruf nicht schon beendet hat. Ein `CALL` mit einer noch aktiven ID ist eine Protokollverletzung (siehe B2). Kosten: höchstens 4 Byte pro Abbruch. |
| B2 | 5, 6.4 | **Fehler auf Verbindungsebene sind nicht definiert.** Bei ungültigem CBOR, einem unbekannten Frame-Typ oder einem MAC-Fehler gibt es keine ID, an die man ein `ERROR` senden könnte. | Neuer Abschnitt „Verbindungsfehler“: In diesen Fällen MUSS die Verbindung ohne weitere Nachricht geschlossen werden. `ERROR 400` gilt nur für Fehler innerhalb eines Aufrufs. Offene Aufrufe enden dann lokal mit einem Code, der nie gesendet wird (Vorschlag: 502 „Verbindung verloren“). |
| B3 | 5 | **Die maximale Frame-Größe steht nur indirekt in der SPEC.** Ein Frame kann nicht über mehrere Noise-Nachrichten verteilt werden. Damit ist jeder Wert auf etwa 65 KB begrenzt. | Ausdrücklich festhalten: Ein Frame MUSS in eine Noise-Nachricht passen (≤ 65519 Byte). Größere Daten werden über einen Stream (kind 1 bis 3) in Teilen übertragen. Zusätzlich eine maximale Schachtelungstiefe beim Decodieren festlegen (Vorschlag: 32), als Schutz gegen DoS. |
| B4 | 1, 4 | **Die Prüfung der Schlüssel fehlt.** Ein Ed25519-Public-Key mit kleiner Ordnung oder in nicht kanonischer Codierung ergibt ein X25519-DH-Ergebnis aus lauter Nullen. | Peer-IDs mit nicht kanonischem oder kleinordnungigem Schlüssel MÜSSEN abgelehnt werden. Ein DH-Ergebnis aus lauter Nullen MUSS zum Abbruch führen. Hinweis für die SPEC: `P` und `−P` ergeben denselben X25519-Schlüssel, weil `u` nur von `y` abhängt. Wer den Schlüssel zu `P` hat, kann sich also auch als `−P` ausgeben. Das ist unschädlich, weil beide IDs nur demselben Besitzer gehören können und Tokens an die volle Peer-ID gebunden sind. Es gehört aber in die SPEC, damit niemand Peer-IDs über den X25519-Schlüssel vergleicht. |
| B5 | 6.3 | **Es gibt keine Grenze für gleichzeitige Aufrufe.** Credits begrenzen nur Stream-Items. Aufrufe mit kind 0 und neue Streams kann ein Peer beliebig viele öffnen. | Neue Grenze: maximal offene eingehende Aufrufe pro Verbindung (Vorschlag: 64). Was darüber hinausgeht, wird mit einem neuen Code **429** („zu viele Aufrufe“) abgelehnt. |
| B6 | 7.1 | **Es fehlt Platz für künftige Protokoll-Methoden.** Anwendungen beginnen bei ID 4. Jede neue `$`-Methode würde mit bestehenden Manifesten kollidieren. Mindestens zwei werden absehbar gebraucht: `$describe` für die Beschreibungen, die laut Abschnitt 7 nicht ins Manifest gehören, damit eine CLI sie bei jedem Knoten gleich abfragen kann, und `$present` für Tokens, die ein Peer während einer laufenden Verbindung nachreicht (siehe L4). | IDs 0–7 reservieren, Anwendungsmethoden beginnen bei 8. Gleich festlegen: 4 = `$describe` (`[]` → Map Name → `{desc, usage}`), 5 = `$present`; 6 und 7 bleiben frei. Damit bleiben 16 IDs mit 1 Byte für Anwendungen. Im Beispiel bekommt `echo` dann ID 8; `CALL` bleibt 8 Byte groß. |
| B7 | 4 | **Der Responder kann zu früh senden.** Nachricht 1 kann ein Replay sein. Nach den Noise-Sicherheitseigenschaften (Ziel-Eigenschaft 4 statt 5) ist dem Responder erst nach der ersten gültigen Transport-Nachricht des Initiators sicher, dass dieser live ist. | Der Responder SOLL keine eigenen `CALL`s oder `NOTIFY`s senden, bevor er eine gültige Transport-Nachricht des Initiators erhalten hat. Das kostet praktisch nichts: `$token` holt er ohnehin erst beim ersten `CALL`. |
| B8 | 4 | **Die Versionsnummer im HELLO hat keine Wirkung.** Der Prologue enthält schon `alligator/2`. Bei einer anderen Version scheitert bereits die erste Nachricht, ein HELLO mit Version ≠ 2 kommt also nie an. | Das Feld umdeuten zu `features: uint` (Bitfeld für optionale Erweiterungen, 0 = Basis). Es bleibt 1 Byte groß, ermöglicht aber kompatible Erweiterungen innerhalb von v2. |

### 1.2 Vor späteren Phasen zu klären – ✅ übernommen in 0.4

| Nr | Phase | Abschnitt | Problem | Vorschlag |
|---|---|---|---|---|
| L1 | 3 | 8.6 | **Das Attenuation-Beispiel widerspricht sich.** Zusammen erlauben die drei Checks gar nichts, denn der zweite verlangt `method("friends.put")`, der erste aber eine Methode aus `["echo","lb.addrs"]`. | Beispiel mit `or` schreiben: `check if method($m), ["echo","lb.addrs"].contains($m) or method("friends.put"), arg(0,$k), [hex:…].contains($k);` (`or` in Checks gibt es in v3.0, laut Recherche bestätigt). |
| L2 | 3 | 8.5 | **Die Cache-Regel ist zur Laufzeit nicht prüfbar.** Ob eine Entscheidung von `arg(…)` abhängt, sieht der Authorizer dem Ergebnis nicht an. | Statisch prüfen: Kommt in irgendeinem Block der vorgelegten Tokens das Prädikat `arg` vor, wird nicht gecacht. Bei neuen Widerrufen wird der Cache geleert. |
| L3 | 3 | 8.3 | Die Toleranz für Uhrabweichungen bei `time` fehlt. | Empfehlung: Abläufe mit ±5 min Toleranz ausstellen. In der SPEC festhalten, dass Knoten eine synchronisierte Uhr brauchen. |
| L4 ✅ | 3 | 8.7 | **Ein Token lässt sich nicht nachreichen.** Neue Tokens gibt es nur über das HELLO, also nur mit einer neuen Verbindung. | `$present([* token-ref])` (ID 5, siehe B6), oder bewusst „Reconnect“ festschreiben. |
| L5 | 3/7 | 8.8 | **Die Verteilung der Widerrufe ist offen.** Root-Schlüssel sind offline. Wer `$revocations` beantwortet, wie oft abgefragt wird und wie aktuell die Liste ist, steht nirgends. Ein Knoten kann Widerrufe auch zurückhalten. | `$revocations` immer erlauben, denn es sind öffentliche, signierte Daten (mit Rate-Limit). Kurze Token-Laufzeiten (z. B. 30 bis 90 Tage) als Hauptmittel, Widerruf als Ergänzung. Ein Abfrageintervall als SOLL angeben. |
| L6 | 4 | 2 | **Der Bezugspunkt von `ttl` ist unklar.** Gilt `ttl` ab Empfang, verlängert jedes Weiterreichen den Record. | `seq` = Unix-Zeit in ms (übersteht Neustarts ohne gespeicherten Zähler). Ablauf = `seq/1000 + ttl`. |
| L7 | 4 | 2, 8.8 | **Die Signaturen sind nicht voneinander getrennt.** Derselbe Ed25519-Schlüssel signiert Adress-Records, Widerrufe und (als Root) Biscuit-Blöcke. | COSE `external_aad` = `"alligator/2 addr"` bzw. `"alligator/2 revoke"`. Das kostet auf der Leitung 0 Byte. |
| L8 | 4 | 2 | **pkarr passt nicht zur Textform.** pkarr verwendet z-base32 des rohen 32-Byte-Schlüssels (52 Zeichen) und eigene DNS-Pakete, nicht die 56 Zeichen lange Textform. | Die Abbildung festlegen: pkarr-Label aus dem Public-Key, Adress-Record als TXT- oder Binär-Record darin. |
| L9 | 2 | neu | **Doppelte Verbindungen sind nicht geregelt.** Wählen sich zwei Peers gleichzeitig an, entstehen zwei Verbindungen. | Regel: Behalten wird die Verbindung, deren Initiator die bytewise kleinere Peer-ID hat. Die andere wird geschlossen, sobald sie keine offenen Aufrufe mehr hat. |
| L10 | 2 | 6.4 | Es gibt keinen Bereich für Fehlercodes der Anwendung. | 400–599 für das Protokoll, ≥ 1000 frei für Anwendungen. |
| L11 | 2 | 6 | Falsch adressierte Aufrufe sind nicht geregelt: `NOTIFY` an eine Methode mit kind ≠ 4, `CALL` an eine Methode mit kind 4. | `NOTIFY` still verwerfen, `CALL` mit `ERROR 400` ablehnen. |
| L12 ✅ | 1 | 5 | Nagle ist nicht erwähnt. | `TCP_NODELAY` setzen. Die Bündelung im Protokoll übernimmt die Aufgabe von Nagle. |
| L13 ✅ | – | 4 | Kleiner Rechenfehler: Der erste `token-ref` kostet 18 Byte (dazu kommt der Array-Header), jeder weitere 17. | Text korrigieren. |
| L14 | 7 | 1.1 | Bei `pq` ist die Identität des Initiators in Nachricht 1 weiter nur klassisch geschützt (`es`). | Als Hinweis aufnehmen. Unkritisch, weil HELLO_I nur öffentliche Daten enthält. |

---

## 2. Entscheidungen vor Phase 1

| Punkt | Stand | Vorschlag |
|---|---|---|
| Sprachen | **JS, Go und Rust von Anfang an**, in jeder Phase alle drei | Drei unabhängige Implementierungen mit verschiedenen Bibliotheken (eigenes Noise in JS, `flynn/noise`, `snow`) prüfen sich gegenseitig. Jede Phase dauert dadurch länger. Falls Rust eine Phase aufhält, darf es höchstens eine Phase zurückliegen. |
| Rust-Toolchain | **nicht installiert** | aktuelles stabiles Rust über `rustup`; `rust-version` im `Cargo.toml` festlegen |
| Go-Toolchain | **nicht installiert** (lokal ist nur Node v24.19.0 vorhanden) | aktuelles Go installieren (derzeit 1.27; `crypto/mlkem` gibt es ab 1.24, die deterministischen Testhilfen `crypto/mlkem/mlkemtest` ab 1.26) |
| JS oder TS | **entschieden (2026-12-20)** | **TypeScript ohne Build-Schritt**: Node führt `.ts` seit v24.12 stabil und ohne Flag aus (lokal v24.19.0). Nicht erlaubt sind `enum`, `namespace` mit Code, Parameter-Properties, `import x = …` und Dekoratoren; Importe brauchen die Endung `.ts`, Typ-Importe `import type`. Prüfung mit `tsc --noEmit` (mit `erasableSyntaxOnly`), Tests mit `node:test`. **Browser** (Phase 5) können kein `.ts` ausführen: Für sie entstehen beim Veröffentlichen `.js`-Dateien durch reines Entfernen der Typen (`module.stripTypeScriptTypes` aus Node), ohne Bundler. |
| Code-Stil | **entschieden (2026-12-20)** | **Funktionen statt Klassen.** Daten sind einfache Typen (TS `type`, Go/Rust `struct` mit öffentlichen Feldern), alle Logik steckt in freien Funktionen der Module (`createIdentity`, `parsePeerId`, …). Factory-Funktionen geben einfache Objekte zurück. Keine Klassen in TS, keine Methoden-Sammlungen auf Typen in Go; in Rust freie Funktionen, `enum` nur für Fehler und Auswahlwerte. Kleine Module nach Thema, Tests neben dem Code (`*.test.ts`; Go `*_test.go`; Rust `tests/`). |
| Versionskontrolle | **entschieden (2026-12-20)**: Monorepo `alligator`, Alligator v2 im Unterordner `core/` (bis 2026-12-21 `wire/`; seit 0.54 ohne `core/`, Ordner direkt im Wurzelordner, Abschnitt 2.1) (vorher eigener Ordner `alligator-wire`, verschoben am 2026-12-20, noch ohne Commits) | ein Git-Repo im Wurzelordner `alligator` |
| Adressen in Phase 1 | Multiaddr kommt erst in Phase 4 | In Phase 1 nur `{host, port}`. Multiaddr kommt in Phase 4 dazu. |

### 2.1 Verzeichnisstruktur

Seit 0.54 (Abschnitt 60) ohne den Ordner `core/`:

```
alligator/            Monorepo, ein Git-Repo
  Cargo.toml          Rust-Workspace: rust/, cli/ (später ui/src-tauri)
  README.md
  spec/               SPEC.md, PLANUNG.md, uebersicht.html, vectors/
  js/                 Bibliothek @alligator/core (mit der Node-Engine src/bin/node.ts)
  go/                 Bibliothek, cmd/peer, cmd/alligator-node, cmd/vectors
  rust/               Bibliothek (Crate alligator), src/bin/peer
  cli/                Befehl alligator (Crate alligator-is-cli)
  interop/            Tests über die Sprachen hinweg (run.ts, admin.ts, k8s-mdns.ts)
  examples/
  ui/                 später: Tauri-App mit React (Phase 5)
```

Bis 0.53 lag alles unter `core/` (Stand von damals):

```
alligator/core/        (Monorepo alligator; bis 0.48 wire/)
  SPEC.md
  uebersicht.html     Zusammenfassung (Quelle der Übersichtsseite)
  PLANUNG.md
  vectors/            JSON-Testvektoren, von allen drei Implementierungen gelesen
    identity.json     Seed → Peer-ID → Textform → X25519
    noise-ik.json     Handshake mit festen Ephemeral-Keys inkl. HELLO
    frames.json       Frame → CBOR-Bytes (hex)
    manifest.json     Manifest → Bytes → manifest-hash
    multiaddr.json    Multiaddr Text ↔ Bytes, Aliase, ungültige Formen (4.2)
    address-record.json  Adress-Records erzeugen, prüfen, Speicher (4.3)
    ticket.json       Tickets alg1…: erzeugen, Aliase, ungültige (4.4)
  js/                 Paket `@alligator/core`
    src/identity.ts  src/noise.ts  src/frames.ts  src/manifest.ts
    src/conn.ts      src/node.ts   src/tcp.ts
    test/
  go/                 Modul `alligator`
    identity.go  noise.go  frames.go  manifest.go  conn.go  node.go
    cmd/vectors/      erzeugt vectors/*.json
    cmd/peer/         Test-Peer für die Interop-Tests
  rust/               Crate `alligator`
    src/identity.rs  src/noise.rs  src/frames.rs  src/manifest.rs
    src/conn.rs      src/node.rs
    src/bin/peer.rs   Test-Peer für die Interop-Tests
    tests/fuzz.rs     Fuzzing mit eigenem Mutator (2.7); cargo-fuzz-Ziele erst mit einer Linux-CI
  interop/            startet JS-, Go- und Rust-Peers in allen 9 Kombinationen (Node-Skript)
```

**Referenz für die Testvektoren** ist Go, weil es dort fertige, unabhängige Bibliotheken gibt (`flynn/noise`, `x/crypto`). Die eigene Noise-Implementierung in JS wird zuerst gegen die cacophony-Vektoren für `Noise_IK_25519_ChaChaPoly_BLAKE2s` geprüft und danach gegen die Vektoren aus Go. Rust prüft dieselben Vektoren mit `snow` (feste Ephemeral-Keys über `Builder::fixed_ephemeral_key_for_testing_only`) und erzeugt zusätzlich einen eigenen Handshake, der mit dem aus Go übereinstimmen muss. Damit ist jeder Vektor von zwei fertigen Bibliotheken bestätigt. Feste Ephemeral-Keys setzt man bei `flynn/noise` v1.1.0 über `Config.Random` (wie in dessen `vector_test.go`), nicht über `Config.EphemeralKeypair`. Die cacophony-Datei mit dem IK-Vektor: `https://raw.githubusercontent.com/haskell-cryptography/cacophony/master/vectors/cacophony.txt`.

**Festgelegte Versionen:** `flynn/noise` v1.1.0 (der Hauptzweig markiert `DH25519` als veraltet, siehe 8.7), `filippo.io/edwards25519` **≥ v1.1.1** (ältere Versionen haben die Lücke CVE-2026-26958), `biscuit-go` unter dem neuen Pfad `github.com/eclipse-biscuit/biscuit-go/v2`.

**Rust-Bibliotheken** (vorgesehen, Funktionen im ersten Schritt von Phase 1 zu prüfen):

| Zweck | Crate | Benötigte Funktionen |
|---|---|---|
| Noise | `snow` | IK mit BLAKE2s/ChaChaPoly; `fixed_ephemeral_key_for_testing_only` für Vektoren; `get_handshake_hash()` und `dangerously_get_raw_split()` für `pq` (SPEC 4.1) |
| Ed25519 → X25519 | `ed25519-dalek` 2.x | `VerifyingKey::to_montgomery()`, `is_weak()` für die Schlüsselprüfung, `SigningKey::to_scalar_bytes()` |
| BLAKE2s | `blake2` | `Blake2s256` |
| CBOR | `minicbor` | schreibt in der Reihenfolge der Aufrufe, damit deterministisch für Manifest und COSE |
| ML-KEM (1b) | `ml-kem` | ML-KEM-768; deterministisches Kapseln für Vektoren |
| Async | `tokio` | TCP, Tasks, Kanäle |
| Biscuit (3) | `biscuit-auth` 7.0.0 | kann bis Datalog v3.3, deshalb Blockversion prüfen (SPEC 8.2) |
| Multiaddr, mDNS, pkarr (4) | `multiaddr`, `mdns-sd`, `pkarr` 9.0.0 | – |

---

## 3. Phase 1 im Detail

Umfang: Identität, Noise IK über TCP, HELLO, alle Frame-Typen im Codec, Manifest mit `$manifest`, Aufrufe mit kind 0. Streams, Credits und `notify` folgen in Phase 2.

| Schritt | Inhalt | Ergebnis |
|---|---|---|
| 1.1 ✅ | **Identität**: Seed → Ed25519 → Peer-ID (34 Byte) → Textform; Ed25519 → X25519 (privat/öffentlich); Schlüsselprüfung nach B4 | `vectors/identity.json` (aus Go), JS- und Rust-Tests grün. **Erledigt 2026-12-20**: auch die `pq`-Peer-ID mit ML-KEM-Schlüssel; 4 Identitäten, 78 ungültige Peer-IDs, 9 ungültige Textformen; Go, TypeScript und Rust grün. |
| 1.2 ✅ | **Noise IK**: Go mit `flynn/noise`, Rust mit `snow`. In JS eigene `CipherState`/`SymmetricState`/`HandshakeState`, nur für IK, mit `@noble/*` | JS und Rust bestehen die cacophony-Vektoren. `vectors/noise-ik.json` aus Go, JS und Rust reproduzieren es bytegenau. **Erledigt 2026-12-20**: alle drei bytegleich, Nachricht 1 = 151 Byte, Nachricht 2 = 67 Byte wie in SPEC 4; falscher `appKey`, falsches Profil, veränderte Nachricht und Schlüssel kleiner Ordnung werden abgelehnt. `snow` prüft das DH-Ergebnis nicht auf Nullen, deshalb eigener Resolver in Rust (SPEC A.5). |
| 1.3 ✅ | **Transport**: TCP, 2-Byte-Längenpräfix, Noise-Transport ver- und entschlüsseln, Grenzen nach B3, `TCP_NODELAY` | Tests mit Nachrichten an der Grenze (65519/65520 Byte). **Erledigt 2026-12-20**: Handshake über TCP mit 10 s Zeitgrenze, stilles Scheitern nach 0–1 s, MAC-Fehler und Länge 0 schließen die Verbindung, 65519 Byte gehen durch, 65520 werden abgelehnt. Vorgezogen aus 1.9: Test-Peers in allen drei Sprachen und `node interop/run.ts`, alle 9 Kombinationen bestehen (bisher nur Transport mit Echo). Grenzen für Verbindungen pro IP usw. (9.2) kommen mit dem Knoten. |
| 1.4 ✅ | **CBOR und Frames**: deterministische Codierung, Decoder mit Prüfung nach CDDL (Anhang C), Schachtelungstiefe, Verbindungsfehler nach B2 | `vectors/frames.json`, Negativtests (Müll, falsche Typen, zu tief verschachtelt). **Erledigt 2026-12-20**: eigener kleiner Codec in allen drei Sprachen nach dem Wertemodell in Abschnitt 13 (Vorschlag). 38 Werte, 29 ungültige Werte, 15 Frame-Folgen, 30 ungültige Frames; alle drei Sprachen grün. Go prüft zusätzlich gegen `fxamacker/cbor` im Modus „Core Deterministic“. `echo("hi")` = 8 + 6 Byte wie in SPEC 6.2. |
| 1.5 ✅ | **HELLO**: Austausch, Prüfung Peer-ID ↔ `rs`, Feld `features` nach B8, Sendesperre des Responders nach B7 | Negativtests: falscher appKey, falsche Peer-ID, Peer-ID passt nicht zu `rs`. **Erledigt 2026-12-20**: HELLO_I/HELLO_R im Profil `classic` mit `token-ref`s und fester Größe ab Metadaten-Stufe 1; Aushandlung der Stufe; Peer-ID ↔ `rs` beim Responder; Sendesperre als `MayInitiate`/`mayInitiate`/`may_initiate`. `vectors/hello.json` mit 17 gültigen und 28 ungültigen HELLOs; alle drei Sprachen grün. Interop über alle 9 Kombinationen mit echtem HELLO (Server Stufe 0, Client Stufe 1, beide wenden Stufe 1 an). Befunde: Abschnitt 14. |
| 1.6 ✅ | **Manifest**: Aufbau, Sortierung, Hash, `$manifest`, Cache im Speicher (persistenter Cache in Phase 3 zusammen mit dem Token-Cache) | `vectors/manifest.json`; Test bei falschem Hash. **Erledigt 2026-12-20**: Codieren mit Sortierung nach UTF-8-Bytes, strenges Lesen, `manifest-hash`, Prüfung des `$manifest`-Ergebnisses gegen den Hash aus dem HELLO, Suche nach Namen, Cache nach (Peer-ID, Hash) mit LRU und Obergrenze 1000 (S5). 6 gültige und 19 ungültige Manifeste, 6 nicht codierbare Listen, 3 falsche Hashes; alle drei Sprachen grün. Die Test-Peers tragen den Hash ihres Manifests im HELLO, der Interop-Lauf prüft ihn sprachübergreifend. `$manifest` über die Leitung kommt mit den Aufrufen in 1.7. Befunde: Abschnitt 15. |
| 1.7 ✅ | **Aufrufe (kind 0)**: `CALL`/`DONE`/`ERROR`, ID-Vergabe nach Parität und B1, 404/500/400, Grenze nach B5 (429) | Unit-Tests pro Sprache. **Erledigt 2026-12-20**: Aufrufschicht in allen drei Sprachen nach Anhang E (kind 0): kleinste freie ID nach Parität, Freigabe erst nach DONE/ERROR der Gegenseite (B1), Abbruch mit 499, ITEM zu kind 0 → 400, Codes nach 6.4, 429 ab 64 offenen eingehenden Aufrufen, Verbindungsfehler bei falscher Parität, aktiver ID und ungültigem CBOR, Sendesperre des Responders (wartet bis zur ersten Nachricht), `$manifest` und `$describe`, Aufruf über den Namen mit Manifest-Cache, Idle-Timeout 5 min. Dazu die Grenzen aus 9.2 im Listener: insgesamt, pro Peer-ID, pro IPv4 bzw. IPv6-/64, laufende Handshakes, Handshakes pro IP und Sekunde. Interop: alle 9 Kombinationen mit echo (Text, Map, 60 000 Byte), 404, 400, `$describe` und einem Rückruf vom Responder zum Initiator. Befunde: Abschnitt 16. |
| 1.8 ✅ | **Bündelung**: JS sammelt Frames und schreibt sie per `queueMicrotask` gesammelt; Go und Rust leeren die Schreib-Queue nicht blockierend vor dem Verschlüsseln (Rust: `try_recv` auf dem `mpsc`-Kanal des Schreib-Tasks); Aufteilen bei > 65519 Byte | Test: 100 gleichzeitige Aufrufe ergeben deutlich weniger als 100 Noise-Nachrichten. **Erledigt 2026-12-20**: Schreib-Warteschlange in allen drei Sprachen, Aufteilen bei 65519 Byte; dazu das Padding der Datenphase nach Stufe 1 (Padmé mit `PAD`-Frames, 5.3), das bisher fehlte. 100 gleichzeitige Aufrufe: TypeScript 1 Nachricht pro Richtung, Rust 1–2, Go 5–21. `vectors/padding.json` (21 Padmé-Werte, 13 aufgefüllte Nachrichten, auch mit zwei `PAD`s). Interop: alle 9 Kombinationen mit 50 gleichzeitigen Aufrufen in Stufe 1. Befunde: Abschnitt 17. |
| 1.9 ✅ | **Interop**: `interop/` startet Server und Client in allen **9 Kombinationen** (jede Sprache als Client gegen jede als Server) | ein Befehl, der die ganze Matrix ausführt und als Tabelle ausgibt. **Erledigt 2026-12-20**: `node interop/run.ts` prüft pro Kombination vier Dinge: Aufrufe (inkl. 100 × `echo` und 50 gleichzeitige), Bytes in Stufe 0 und 1 über einen zählenden Proxy, Negativtests (falscher appKey, falsche Peer-ID, danach antwortet der Server weiter). Gemessen in allen 9 Kombinationen: Handshake ohne Tokens **222 Byte**, `echo("hi")` warm **26/24 Byte** (Stufe 0); **498 Byte** und **82/82 Byte** (Stufe 1, bestätigt Befund H1). Laufzeit etwa 20 s. Damit sind alle Abnahmekriterien aus 3.2 erfüllt. |

### 3.1 API-Skizze

```ts
// JS / TS
const node = await createNode({ seed, appKey, profile: 'classic' })
node.method('echo', { kind: 0 }, async ([s]) => s)
await node.listen({ host: '127.0.0.1', port: 4239 })
const conn = await node.connect(peerId, { host: '127.0.0.1', port: 4239 })
await conn.call('echo', ['hi'])            // → 'hi'
```

```go
// Go
n, _ := alligator.NewNode(wire.Config{Seed: seed, AppKey: "…"})
n.Handle("echo", alligator.Unary(func(ctx context.Context, args []any) (any, error) {
    return args[0], nil
}))
ln, _ := n.Listen("tcp", "127.0.0.1:4239")
c, _ := n.Dial(ctx, peerID, "tcp", "127.0.0.1:4239")
res, err := c.Call(ctx, "echo", "hi")
```

```rust
// Rust
let node = Node::builder().seed(seed).app_key("…").build()?;
node.handle("echo", unary(|args: Vec<Value>| async move { Ok(args[0].clone()) }));
node.listen("127.0.0.1:4239").await?;
let conn = node.connect(peer_id, "127.0.0.1:4239").await?;
let res: String = conn.call("echo", ("hi",)).await?;
```

### 3.2 Abnahmekriterien Phase 1

✅ Alle erfüllt (2026-12-20, Schritt 1.9).

- Alle Vektoren laufen in JS, Go und Rust grün, die Noise-Vektoren bytegenau.
- Alle 9 Interop-Kombinationen bestehen: Handshake, kalter `$manifest`-Abruf, 100 × `echo`.
- Byte-Zählung im Test (vorgezogene Light-Version des Proxys aus A.4):
  - Handshake ohne Tokens = **222 Byte**,
  - `echo("hi")` warm = 8 + 18 = **26 Byte** hin und 6 + 18 = **24 Byte** zurück.
- Alle Negativtests aus 1.4 und 1.5 schließen die Verbindung, ohne dass es abstürzt oder hängt.

### 3.3 Phase 1b: Profil `pq` (SPEC 4.1) – ✅ abgeschlossen (2026-12-20)

| Schritt | Inhalt | Ergebnis |
|---|---|---|
| 1b.1 ✅ | Prüfen, ob die Noise-Bibliotheken Split-Schlüssel und Handshake-Hash herausgeben (`flynn/noise` v1.1.0, `snow`); falls Go nicht, Noise IK in Go selbst bauen | Erledigt in 1.2: beide geben sie heraus (SPEC A.5) |
| 1b.2 ✅ | ML-KEM-768 in allen drei Sprachen (Go `crypto/mlkem`, Rust `ml-kem`, JS `@noble/post-quantum`), Prüfung von `ek`, HKDF-Mischung | `vectors/noise-ik-pq.json` mit 5 Fällen (beide Schlüssel bekannt, erster Kontakt mit `static-ek-i`, Abruf von `static-ek-r`, Responder kennt `ek-i` nicht, Stufe 1), unabhängig vom Ablauf in `alligator` berechnet; alle drei Sprachen spielen beide Seiten gegen die Vektoren |
| 1b.3 ✅ | `pq` als Standardprofil in der Konfiguration, `classic` als Option | Interop über alle 9 Kombinationen in beiden Profilen (18), Test-Peers mit `pq` als Standard |

Abnahme: Handshake ohne Tokens = **4720 Byte** bei bekannten statischen Schlüsseln
(Stufe 1: 4994 Byte; SPEC 1.1 und 4.1, drei ML-KEM-Austausche; 2502 Byte galten vor der
PQ-Authentisierung), dazu 5906 und 9632 Byte beim ersten Kontakt (Abschnitt 13); ein
Knoten mit `pq` und einer mit `classic` bekommen keine Verbindung zustande; verändertes
`ek` oder `ct` führt zum Abbruch.

**✅ Alle erfüllt**, gemessen mit dem zählenden Proxy in allen 9 Kombinationen: erster
Kontakt 9632 Byte (Abruf 1377 + 2349, Aufbau mit `static-ek-i` 3653 + 2253), danach
4720 Byte (2467 + 2253); Stufe 1: 10180 und 4994 Byte; `echo("hi")` warm wie bei
`classic` (26/24 bzw. 82/82). 5906 Byte (erster Kontakt mit bekanntem `ek-r`) messen die
Unit-Tests. Ein Client im jeweils anderen Profil scheitert. Ein veränderter `kem-ct-r`
oder `kem-ct` lässt die erste Transport-Nachricht scheitern, ein ungültiges `kem-ek` den
Handshake (Go-Test `TestPQTampered`). Befunde in Abschnitt 19.

---

## 4. Phase 2 im Detail: Streams, Credits, Notify

Umfang: kind 1 bis 4, Credits, Abbruch mit Bestätigung (6.2), Verbindungsverwaltung
(Idle-Timeout, doppelte Verbindungen nach L9). Voraussetzung: Phase 1 ist abgenommen.

### 4.1 Zustandsautomat eines Aufrufs

Die SPEC beschreibt den Ablauf in Prosa. Für die Umsetzung braucht es eine Tabelle, die
alle drei Sprachen gleich umsetzen. Sie steht inzwischen als Anhang E in der SPEC.
**Maßgeblich ist Anhang E** (seit 0.13 mit EINGABE_ZU beim Aufgerufenen, Abschnitt 21);
die Tabellen hier sind der erste Entwurf.

**Aufrufer**

| Zustand | Ereignis | Aktion | neuer Zustand |
|---|---|---|---|
| OFFEN | sendet `ITEM` (nur mit Input-Bit, Credit > 0) | Credit − 1 | OFFEN |
| OFFEN | sendet `DONE` (nur mit Input-Bit) | Eingabe geschlossen | EINGABE_ZU |
| OFFEN, EINGABE_ZU | empfängt `ITEM` (nur mit Output-Bit) | an Anwendung; zu viele → `ERROR 400` senden | unverändert bzw. ABBRUCH |
| OFFEN, EINGABE_ZU | empfängt `CREDIT n` | Credit + n | unverändert |
| OFFEN, EINGABE_ZU | empfängt `DONE`/`ERROR` | Ergebnis bzw. Fehler an Anwendung, **ID frei** | ZU |
| OFFEN, EINGABE_ZU | Anwendung bricht ab | `ERROR 499` senden | ABBRUCH |
| ABBRUCH | empfängt `ITEM`/`CREDIT` | verwerfen | ABBRUCH |
| ABBRUCH | empfängt `DONE`/`ERROR` | **ID frei** | ZU |
| jeder | Verbindung endet | lokal 502 | ZU |

**Aufgerufener**

| Zustand | Ereignis | Aktion | neuer Zustand |
|---|---|---|---|
| – | empfängt `CALL` | Grenze (6.5) und Rechte prüfen, Handler starten | OFFEN |
| OFFEN | empfängt `ITEM` (ohne Input-Bit: `ERROR 400`) | Credit prüfen, an Handler | OFFEN |
| OFFEN | empfängt `DONE` | Eingabe zu | OFFEN |
| OFFEN | empfängt `ERROR` | Handler abbrechen, `ERROR 499` senden | ZU |
| OFFEN | Handler sendet `ITEM` (nur mit Output-Bit, Credit > 0) | Credit − 1 | OFFEN |
| OFFEN | Handler endet | `DONE` mit Ergebnis bzw. `ERROR 500` senden | ZU |
| ZU | Frames zur ID außer `CALL` | ignorieren | ZU |

Noch festzulegen (geht mit Anhang E in die SPEC): Ein `CREDIT` für eine Richtung, die
es bei dieser Methode nicht gibt, wird ignoriert. Ein `ITEM` an den Aufrufer bei einer
Methode ohne Output-Bit führt zum Abbruch mit `ERROR 400`.

### 4.2 Schritte

| Schritt | Inhalt | Ergebnis |
|---|---|---|
| 2.1 ✅ | Zustandsautomat aus 4.1 in allen drei Sprachen, getrennt vom Transport (reine Funktionen: Zustand + Ereignis → Zustand + zu sendende Frames) | `vectors/call-states.json` mit 35 Fällen; `callstate.go`, `callstate.ts`, `callstate.rs` bestehen alle; Befunde in Abschnitt 21 |
| 2.2 ✅ | Credits: Startfenster 16, Nachvergabe nach 8 verarbeiteten Items, Prüfung beim Empfang | Automat aus 2.1 in der Verbindung (alle kinds, auch 0); einfache Stream-Funktionen als Grundlage für 2.4–2.5r; Tests in allen drei Sprachen: Sender bleibt nach 16 Items stehen, CREDIT erst nach dem 8. verarbeiteten Item, Puffer beim Empfänger = Fenster, 17 Items ohne Credit → `ERROR 400`, Source/Sink mit 10 000 Items, Duplex-Echo, Abbruch; Befunde in Abschnitt 22 |
| 2.3 ✅ | `NOTIFY` (kind 4), falsch adressierte Aufrufe nach L11 | Senden und Empfangen in allen drei Sprachen (`Notify`/`notify`, über den Namen nur an kind 4); Tests: Handler läuft, keine Antwort, Ergebnis verworfen, Absturz stört nicht, `CALL` an kind 4 → `ERROR 400`, `NOTIFY` an kind 0, unbekannte und Protokoll-Methoden still verworfen, laufende Handler zählen zur Grenze 64, Verbindungsende bricht sie ab; Befunde in Abschnitt 23 |
| 2.4 ✅ | API in JS: `conn.call()` für kind 0, `conn.source()` als async iterable mit `.result`, `conn.sink(args, iterable)`, `conn.duplex()`; Abbruch über `AbortSignal` | Umgesetzt als freie Funktionen (Code-Stil): `call`, `notify`, `source`, `sink`, `duplex` in `js/src/api.ts`, Methode über Namen oder ID, falsches kind lokal abgelehnt; `items(stream)` für Handler; Hook `onHandlerError` (N4); Beispiel `js/examples/streams.ts`; 5 Tests; Befunde in Abschnitt 24 |
| 2.5 ✅ | API in Go nach SPEC 6 (0.16), freie Funktionen: `Call`, `Notify`, `Source`, `Sink`, `Duplex` mit `(ctx, conn, methode, args…)`, Methode über Namen oder ID; Source als `iter.Seq2[any, error]` plus `Result`; Abbruch über `ctx`; Handler `func(ctx, call, in, out) (any, error)`; Hook `OnHandlerError`. **Dazu TS**: Handler auf `(call, in, out)` umstellen (A5) | `go/api.go` mit `Call`, `Notify`, `Source`, `Sink`, `Duplex`, `Items`; Handler `(ctx, req, in, out)`; `OnHandlerError`; Beispiel `go run ./examples/streams`; 4 Tests wie in 2.4; TS-Handler `(call, input, output, signal)`; Befunde in Abschnitt 25 |
| 2.5r ✅ | API in Rust nach SPEC 6 (0.16), freie Funktionen: `call`, `notify`, `source`, `sink`, `duplex` mit `(&conn, methode, args)`, Methode über Namen oder ID; Source mit `next().await` plus `result()` (ohne neue Crate; `futures::Stream` nur, wenn es sich lohnt); **Abbruch durch `drop`** sendet `ERROR 499`; Handler `async fn(call, in, out) -> Result<Value, CallError>`; Hook `on_handler_error` | `rust/src/api.rs` mit `call`, `notify`, `source`, `sink`, `sink_open`, `duplex`, `MethodRef`; Handler `(call, input, output)` mit `input_next`/`output_send`; Hook `on_handler_error`; Beispiel `cargo run --example streams`; 4 Tests wie in 2.4; Befunde in Abschnitt 26 |
| 2.6 ✅ | Verbindungsverwaltung: Idle-Timeout (Vorschlag: 5 min ohne offene Aufrufe), doppelte Verbindungen nach L9, ein Pool pro Peer-ID; dazu C1 (Byte-Budget 8 MB) und R5 (Standard-Hash im HELLO) | Pool in allen drei Sprachen (`pool.ts`, `pool.go`, `pool.rs`): bevorzugt die Verbindung, deren Initiator die kleinere Peer-ID hat, baut die andere ab (`drainRpc`), wählt pro Peer nur einmal; Byte-Budget mit Pause der Leseschleife; HELLO ohne Manifest-Hash = Hash des leeren Manifests; je 4 Pool-Tests (gleichzeitiges Wählen, Abbau mit offenem Aufruf, einmal wählen, leeres Manifest) und 1 Budget-Test; Befunde in Abschnitt 27 |
| 2.7 ✅ | Fuzzing des Decoders und des Automaten: Go mit `go test -fuzz`, Rust mit `cargo-fuzz`, JS mit `fast-check` | Kein Absturz, kein Hänger, Speicher begrenzt. **Erledigt 2026-12-20**: Go `fuzz_test.go` mit 6 Zielen (CBOR-Wert, Frames, HELLO, Manifest, Peer-ID, Automat), je 60 s ≈ 3 Mio. Eingaben, kein Fund; TS `fuzz.test.ts` und Rust `tests/fuzz.rs` mit eigenem, geseedetem Mutator (ohne neue Pakete) über dieselben Ziele, Rust 2 × 1 Mio., TS 200 000 pro Ziel, kein Fund; `vectors/fuzz-corpus.json` (833 Eingaben aus dem Go-Korpus, `go run ./cmd/fuzzcorpus`): TS und Rust entscheiden alle wie Go, mit denselben Bytes; riesige Längenangaben in allen drei Sprachen sofort und ohne Speicher abgelehnt. Befunde in Abschnitt 28 |
| 2.8 ✅ | Interop in allen 9 Kombinationen (siehe 4.3); dazu der Rest der Abnahme aus 4.3 (F6): Grenzen aus B5, S1, S3 mit Lasttests, langsamer Leser, Abbruch-Stürme | ein Befehl wie in Phase 1. **Erledigt 2026-12-20**: Test-Peers aller drei Sprachen mit den Methoden 10–19 (`js/src/bin/phase2.ts`, `go/cmd/peer/phase2.go`, `rust/src/bin/peer/phase2.rs`) und `--phase2`/`--his n`; `node interop/run.ts` prüft jetzt 6 Dinge pro Kombination, in beiden Profilen alle **18 bestanden**: Source/Sink 10 000, Duplex 1000, NOTIFY, Abbruch mitten im Burst, Abbruch-Sturm mit 100 Streams, langsamer Leser (Sender steht bei 16, nach 8 gelesenen bei 24), 65 gleichzeitige → genau einmal 429; Stream-Bytes 100 × `"hi"` = **6 Noise-Nachrichten, 709 Byte** (Go-Server 6–11). Dazu pro Server mit rohen Frames: Credit-Verletzung → `ERROR 400`, Abbruch → genau ein `ERROR 499`, dieselbe ID danach sauber; Last S1 mit Standardgrenzen: 12 Handshakes auf einmal → 10, 16 pro IP, die 17. abgelehnt. Gefunden und behoben: TS bündelte Items eines Handlers nicht (I1). Laufzeit etwa 2 min. Befunde in Abschnitt 29 |

### 4.3 Abnahmekriterien Phase 2

- Source mit 10 000 Items, Sink mit 10 000 Items, Duplex-Echo, jeweils mit Ergebnis.
- Abbruch mitten in einem Burst: Der Aufrufer bekommt genau ein abschließendes Frame,
  danach funktioniert die neu vergebene ID ohne vermischte Frames.
- Credit-Verletzung (über einen Test-Schalter erzwungen) führt zu `ERROR 400`.
- Langsamer Leser: Der Speicher beim Sender wächst nicht über das Credit-Fenster hinaus.
- 65 gleichzeitige Aufrufe: Der 65. bekommt `ERROR 429`.
- Byte-Zählung: 100 Items `"hi"` in einem Source-Stream bündeln sich zu wenigen
  Noise-Nachrichten. Die Zahl wird im Test festgehalten und dient als Basis für Phase 6.

---

## 5. Phase 3 im Detail: Rechte mit Biscuit

Umfang: Token-Werkzeug, Authorizer, `$token`, `$present`, Token-Cache, lokaler Zugang und
Gruppen, geschlossener Modus (S2), Widerruf mit `$revocations` (wegen der Sicherheit
aus Phase 7 vorgezogen).

### 5.1 Stand der Bibliotheken (recherchiert am 2026-12-20)

| Sprache | Bibliothek | Stand | Datalog |
|---|---|---|---|
| Go | `github.com/eclipse-biscuit/biscuit-go/v2` (neuer Modulpfad) | v2.2.2 vom 2026-10-14, aktiv gepflegt; im Spike 3.0 **v2.2.3** | **nur v3.0**; v3.1–3.3 liegen in einem offenen PR |
| Rust | `biscuit-auth` | 7.0.0 vom 2026-12-10 | v3.0 bis v3.3 |
| JS | `@biscuit-auth/biscuit-wasm` | 0.7.0 vom 2026-12-11 (WASM, baut auf `biscuit-auth` 7.0) | v3.0 bis v3.3; in Node laut README mit `--experimental-wasm-modules` |

Folgerungen:
- Die Beschränkung auf **Datalog v3.0** in SPEC 8.2 ist richtig. Sie ist sogar zwingend,
  solange Go mitmachen soll.
- `or` zwischen Check-Bedingungen gibt es in v3.0. Damit lässt sich L1 so lösen wie
  vorgeschlagen.
- `!=` gibt es erst ab v3.1. In Tokens wird stattdessen `!($a == $b)` geschrieben.
- Byte-Literale werden klein geschrieben (`hex:ed01…`).
- Bestätigt ist: Policies vertrauen standardmäßig nur dem Authority-Block und dem
  Authorizer, und die Revocation-ID ist die Signatur des Blocks.
- Token-Größe: laut Doku etwa 250 Byte für einen kleinen Authority-Block und etwa
  385 Byte mit einer Einschränkung. Das ist noch zu messen.

### 5.2 Schritte

| Schritt | Inhalt | Ergebnis |
|---|---|---|
| 3.0 ✅ | **Spike** (vor allem anderen): Token in Go ausstellen, in JS und Rust prüfen und umgekehrt; `biscuit-wasm` in Node 24 laden (geht es ohne Flag, z. B. über den CommonJS-Build?); Grenzen für die Auswertung in allen drei Bibliotheken finden (S4); prüfen, wie Rust und JS die Blockversion eines Tokens melden (SPEC 8.2); Größen messen | kurzer Bericht; Go/No-Go für `biscuit-wasm`. **Erledigt 2026-12-20**: `go run ./cmd/biscuitspike`, `cargo run --example biscuit_spike`, `node spike/biscuit.ts` (je `issue`, `verify`, `bench`); 4 Tokens pro Sprache × 7 Fälle nach SPEC 8.3/8.5 werden in allen drei Sprachen gleich entschieden, sobald Blöcke über Version 3 abgelehnt werden; Widerrufs-IDs gleich. Token 319–321 Byte, mit einer Einschränkung 481–485 Byte. **Go für `biscuit-wasm`**: lädt in Node 24 ohne Flag, selbst instanziiert auch ohne Warnung. Befunde in Abschnitt 30 |
| 3.1 ✅ | **Werkzeug für Roots**: `alligator-admin` in TypeScript im Monorepo (`alligator/admin`, nach Befund T8 statt einer Go-CLI; signiert nur im lokalen Node-Prozess, SPEC 11): `alligator-admin root new`, `token issue --holder … --group … --right … --expires 90d`, `token attenuate`, `token inspect`, `token revoke`. Prüft nach dem Ausstellen mit der Vorprüfung aus SPEC 8.2, dass jeder Block Version 3 hat. Root-Schlüssel nur verschlüsselt auf der Platte (11.3). Dazu die Vorprüfung als Funktion in allen drei Bibliotheken. | CLI mit Tests; Vorprüfung mit Vektoren in allen drei Sprachen. **Erledigt 2026-12-20**: Vorprüfung `tokenPrecheck` / `TokenPrecheck` / `token_precheck` mit 16 Vektoren (`vectors/token-precheck.json`, aus biscuit-go); TS-Modul `roots.ts` (Root und Root-ID, Tokens, PQ-Siegel, Textform `alt1…`, Schlüsseldatei, Widerruf); `alligator/admin` mit `root init/show`, `token issue/show/attenuate/revoke` (Namen wie 9.3). Querprüfung: Tokens und Widerruf aus TS (`vectors/tokens.json`, 13 Fälle mit allen Policies aus 8.5) gelten in Go und Rust gleich. Tests: TS 89, Go ok, Rust 75, Admin 3, clippy 0. Befunde in Abschnitt 31 |
| 3.2 ✅ | **Konfiguration**: `node.json` (Seed-Pfad, `appKey`, Profil, Listen-Adressen, Roots, Modus geschlossen/offen, Grenzen) und `access.datalog` mit den lokalen Facts wie in SPEC 8.9 (`group_right`, `group_prefix`). Dieselbe Syntax wie in den Tokens, wird vom Authorizer direkt geladen. | Beispielkonfiguration, Validierung beim Start. **Erledigt 2026-12-20**: `config.ts` / `config.go` / `config.rs` prüfen `node.json` gleich (strenge Schlüssel, Standardwerte aus 9.2, alle Fehler mit Pfad und Code auf einmal) und lesen `access.datalog` mit eigenem kleinen Parser (nur `group_right`/`group_prefix`); 38 gemeinsame Vektoren (`vectors/config.json`). Peers in allen drei Sprachen mit `--config node.json [--check]` (Exit 2 bei Fehlern), Beispiel in `examples/node/`, im Admin `node init` und `node check`. Tests: TS 92, Go ok, Rust 78, Admin 4, Interop 18/18. Befunde in Abschnitt 32 |
| 3.3 ✅ | **Authorizer**: Facts pro Aufruf (8.3), Policies (8.5), Grenzen (S4), Cache der Entscheidung (L2), mehrere Tokens pro Peer | Tests für die Matrix aus 8.6. **Erledigt 2026-12-20**: `authorizer.ts` / `authorizer.go` / `authorizer.rs` mit `addToken` (Vorprüfung, Root, Widerruf, Siegel in `pq`, höchstens `tokensPerPeer`, doppelte per `token-ref`), `authorize` (Facts nach 8.3, Policies nach 8.5, jedes Token einzeln, Cache 60 s pro Peer und Methode außer bei `arg` und Laufgrenzen), `revoke`, `removePeer` und `addOwnRoot` (K8). Vorprüfung prüft jetzt alle Protobuf-Felder gegen Datalog v3.0. Go prüft das Siegel mit `crypto/mldsa` (Standardbibliothek); Rust lehnt im Profil `pq` noch ab (T9). Gemeinsame Vektoren `vectors/authorizer.json` (8 Abläufe, 76 Schritte, 6 Fälle für Facts), `token-precheck.json` mit 9 neuen Fällen. Tests: TS 102, Go ok, Rust 82, Admin 4, Interop 18/18. Befunde in Abschnitt 33 |
| 3.4 ✅ | **Tokens übertragen**: `$token`, `$present`, Cache auf der Platte (`tokens/<ref>`), Grenzen (S5); geschlossener Modus (S2): Prüfung direkt nach dem Handshake | Interop: Token aus jeder Sprache, geprüft in jeder Sprache. **Erledigt 2026-12-20**: `access.ts` / `access.go` / `access.rs` mit Token-Speicher (`tokens/<ref>`, atomar, höchstens 10 000, Hash beim Lesen geprüft) und Zugang pro Knoten (Authorizer, Modus, Speicher, Verbindungen pro Peer). Die Aufrufschicht lädt die Tokens aus dem HELLO (Speicher oder `$token`), beantwortet `$token` und `$present`, stellt im geschlossenen Modus alles andere bis zur Zulassung zurück (Frist 10 s), prüft jede Anwendungsmethode (403) und verwirft verbotene NOTIFYs. `addToken` prüft jetzt auch `holder` = Peer (neues Ergebnis `holder`). Test-Peers mit `--root`/`--admission-ms` (Server) und `--token` (Client). Tests: TS 108, Go ok, Rust ok (je 6 neue Tests zum Zugang), Admin 4, Interop 18/18 und Zugang 9/9 (Token vom Admin, jede Sprache als Client und Server). Befunde in Abschnitt 34 |
| 3.5 ✅ | **Widerruf**: signierte Einträge (mit `external_aad` nach L7), Speicher pro Root, `$revocations` beantworten und regelmäßig abfragen (L5) | Test: widerrufenes Token wird innerhalb eines Abfrageintervalls abgelehnt. **Erledigt 2026-12-20**: `revocations.ts` / `revocations.go` / `revocations.rs` mit strenger Prüfung der Einträge (classic `COSE_Sign1`, pq `COSE_Sign` mit Ed25519 und ML-DSA-65; Rust nur classic, pq fail-closed nach T9) und Speicher pro Root (`revocations/<root-id>`, abgelaufene werden gelöscht). Die Aufrufschicht beantwortet `$revocations(root-id, since)` (Items ab `since`, Ergebnis höchste seq, `null` für unbekannten Root) und fragt jeden Root höchstens einmal pro Intervall bei der Gegenseite ab; neue Einträge gehen in den Authorizer. Vektoren `vectors/revocation.json` (25 Einträge, 15 Schritte für den Speicher). Test-Peers mit `--poll-ms` (Server) und `--revocation` (Client). Tests: TS 113, Go ok, Rust ok, Admin 4, Interop 18/18, Zugang 9/9 und Widerruf 9/9 (Server fragt alle 300 ms ab, echo danach 403). Dabei gefunden: Zulassungsfrist trennte in Rust auch zugelassene Peers (R12, behoben). Befunde in Abschnitt 35 |
| 3.6 ✅ | **Audit-Log** (S8) | Log-Einträge im Test geprüft. **Erledigt 2026-12-20**: `audit.ts` / `audit.go` / `audit.rs`: Einträge als CBOR `[zeit-ms, art, peer, ip, detail]` für 403 (auch verbotene NOTIFYs), ungültige Tokens, Verbindungsfehler (5.1) und abgewiesene Verbindungen (9.2, Frist aus 8.10). Peer-IDs pseudonym mit wechselndem log-key, IP-Adressen nur bei Ereignissen der Verbindung, gekürzt nach 7 Tagen, gelöscht nach 30 Tagen; Tagesdateien `audit/JJJJ-MM-TT`; Rate-Limit 100 pro Sekunde mit Eintrag `dropped`. Vektoren `vectors/audit.json`. Test-Peers mit `--audit`. Tests: TS 118, Go ok, Rust ok, Admin 4, Interop 18/18, Zugang 9/9, Widerruf 9/9, Audit-Log 3/3 (Dateien jeder Sprache mit TS gelesen). Dabei im Interop gefunden: „Phase 2“ konnte an der Handshake-Rate scheitern (V12, der Lauf wartet jetzt ein Fenster ab). Befunde in Abschnitt 36 |

### 5.3 Abnahmekriterien Phase 3

- Das Beispiel aus SPEC 8.9 läuft in allen 9 Kombinationen.
- Ein Token mit Datalog-v3.1-Sprachmitteln (z. B. `!=`) wird in allen drei Sprachen
  gleich abgelehnt.
- Die Sicherheitstests für Phase 3 aus 8.6 sind alle grün.
- Im geschlossenen Modus wird ein Peer ohne Rechte nach höchstens 10 s getrennt und
  sieht kein Manifest.
- Warme Verbindung mit einem Token: höchstens 18 Byte mehr im Handshake, kein
  weiterer Round Trip.

**Abgenommen 2026-12-20** (Profil `classic`, `node interop/run.ts`, Abschnitt „Abnahme
Phase 3“; Befunde in Abschnitt 37):

| Kriterium | Ergebnis |
|---|---|
| Beispiel aus SPEC 8.9 | ✅ 9/9: Token mit `group("admins")`, `right("echo")` und Ablauf, beim Server `group_prefix("admins", "kontakte.")` und `group_right("admins", "lb.addrs")`; `kontakte.put` und `lb.addrs` erlaubt, `echo` erlaubt, `callback` 403 |
| Token mit `!=` (v3.1) | ✅ 9/9 abgelehnt, ohne Manifest geschlossen; im Audit-Log jedes Servers 3× `token precheck:version`, in allen drei Sprachen dasselbe Ergebnis; dazu die Vektoren in `token-precheck.json` |
| Sicherheitstests aus 8.6 | ✅ über die gemeinsamen Vektoren in allen drei Sprachen (Zuordnung in Abschnitt 37, AB3) |
| Geschlossener Modus, ohne Rechte | ✅ jeder Server mit der Standardfrist, je drei Clients gleichzeitig: kein Manifest, geschlossen nach 9997–10 022 ms (beim Client gemessen ab dem Ende des Handshakes) |
| Warme Verbindung mit Token | ✅ 9/9: Handshake 240 statt 222 Byte (+18, genau die Grenze), je 4 Nachrichten wie ohne Token, kein `$token`, echo 26/24 |

---

## 5b. Phase 3b im Detail: Admin-API und `alligator-admin node …`

Umfang nach 9.6: die Admin-API aus SPEC 11.1 in allen drei Knoten, die Befehle
`alligator-admin node …` und Schemas in `$describe` (SPEC 7.2). Die Oberfläche
gehört zu Phase 5.

### 5b.1 Schritte

| Schritt | Inhalt | Prüfung |
|---|---|---|
| 3b.0 ✅ | **Knoten aus `node.json`**: Ein Knoten startet nur aus der Datei: Roots, Modus, `access.datalog`, Grenzen, Speicher `tokens/`, `revocations/` und `audit/` neben `node.json`; Grenze `admissionS` (11.4, AB6) | Interop: die Peers in allen drei Sprachen mit `--config`, Zugang wie in 3.4 ohne die Schalter `--root`/`--access`. **Erledigt 2026-12-20**: `nodeFromConfig` (`node.ts`), `NodeFromConfig` (`node.go`), `node_from_config` (`node.rs`); `admissionS` (1–60, Standard 10) in `limits`, `vectors/config.json` neu erzeugt. Tests je 3 (Gruppenrechte und Speicher, eigener Root und Frist, Widerrufe nach dem Neustart). Interop: jeder Server nur mit `--config`, 9/9 Beispiel 8.9 und Frist 1 s, danach 1 Token in `tokens/` und ein gültiges `audit/`. Befunde in Abschnitt 38 |
| 3b.1 ✅ | **Admin-API lesen**: `admin.status`, `admin.peers` (Stream, `live`), `admin.log` (Speicher und Dateien, `since` in ms, `live`) | gleiche Antworten in allen drei Sprachen; Interop mit Token `right_prefix("admin.")`. **Erledigt 2026-12-21**: `admin.ts`, `admin.go`, `admin.rs` (`createAdmin`, `trackConn`, `adminMethods`); Audit-Log mit `readAudit` (Tagesdateien, kaputtes Ende wird übersprungen) und `watchAudit` (live ohne Lücke). Tests je 4. Interop: Server mit `--config` bieten die Admin-API an, Client `--admin`; alle 9 Kombinationen antworten gleich. Befunde in Abschnitt 39 |
| 3b.2 ✅ | **Admin-API schreiben**: `admin.roots.*`, `admin.groups.*`, `admin.tokens.*`, `admin.revocations.put`, `admin.config.get/set`; Änderungen gehen sofort in den Authorizer und atomar in `node.json` bzw. `access.datalog`; Übernahme-Schutz (11.1) | Matrix: erlaubt/403 je Methode; nach Neustart ist die Änderung noch da. **Erledigt 2026-12-21**: `adminWriteMethods` (`admin.ts`), `AdminWriteMethods` (`admin_write.go`), `admin_write_methods` (`admin_write.rs`), IDs 43–54; neuer Schlüssel `adminRemote` (Standard false), eigene Tokens in `held/`. Tests je 3. Interop mit `adminRemote: true`: Präfix-Token 403 für `admin.roots.*` und `admin.config.set`, Token mit `right("…")` erlaubt, alle 9 Kombinationen gleich, nach dem Neustart gleich. Befunde in Abschnitt 40 |
| 3b.3 ✅ | **Lokaler Transport**: Named Pipe unter Windows, Unix-Socket sonst, nur für den Benutzer des Knotens; ohne Token, ohne Noise. Go ohne neues Paket über `golang.org/x/sys/windows` (schon im Modul-Cache), Rust über `tokio::net::windows::named_pipe` | frischer Knoten ohne Roots: erste Root-Liste nur lokal setzen; über das Netz 403. **Erledigt 2026-12-21**: `serveLocal`/`localPath` (`local.ts`), `ListenLocal`/`DialLocal`/`ServeLocal`/`DialHelloLocal` (`local.go`, `local_windows.go`, `local_other.go`), `serve_local`/`connect_hello_local` (`local.rs`); **mit** Noise-Handshake (LT1). Go mit `x/sys/windows` (jetzt direkte Abhängigkeit, kein Download), Rust ohne neues Paket (eigene Aufrufe in advapi32). Tests je 3 (erste Roots nur lokal, falscher Knoten und belegte Adresse, Standardadresse). Interop: jeder Server mit `--config` lauscht auch lokal, alle 9 Kombinationen `ok local roots=1/2/1 add=0 remove=0 echo=lokal`. Befunde in Abschnitt 41 |
| 3b.4 ✅ | **Schemas**: `$describe` liefert `args`/`item`/`result` (7.2); der Knoten prüft Argumente vor dem Handler (9.3, `ERROR 400`); Schemas für alle `admin.*` | gemeinsame Vektoren (gültig/ungültig). **Erledigt 2026-12-21**: `checkSchema` (`schema.ts`), `CheckSchema` (`schema.go`), `check_schema` (`schema.rs`): erster Verstoß mit Pfad und Grund, Meldung `args[0].x: unknown` im `ERROR 400`; Prüfung nach der Berechtigung, `NOTIFY` mit falschen Argumenten still verworfen. Beschreibungen aller 15 `admin.*` mit `desc`/`args`/`item`/`result`, in allen Sprachen dieselben Bytes. `vectors/schema.json` neu (60 Fälle und die Admin-Beschreibungen, erzeugt mit `examples/schema-vectors.ts`). Tests: TS 3, Go 3, Rust 3. Interop: der lokale Client vergleicht den Hash von `$describe` und den Verstoß gegen das Schema von `admin.config.set`, alle 9 Kombinationen gleich. Befunde in Abschnitt 42 |
| 3b.5 ✅ | **`alligator-admin node …`**: `connect`, `status`, `peers`, `log`, `roots`, `groups`, `tokens put`, `revocations put`, `config`, `call`; Ziel lokal (`--node node.json`) oder über das Netz (Peer-ID, Adresse, eigenes Token) | Tests im Admin gegen Knoten in JS, Go und Rust. **Erledigt 2026-12-21**: `admin/src/node.ts` mit `whoami`, `connect`, `status`, `peers`, `log`, `roots`, `groups`, `tokens`, `revocations put`, `config`, `call`; Ziel lokal aus `node.json` (Pipe bzw. Socket ohne Token) oder über das Netz (`--peer`, `--addr`, `--token`, eigene Identität `admin.seed`), gemerkt in `admin.target.json`. Test `node.test.ts` startet je einen frischen Knoten in TS, Go und Rust (Peers aus dem Interop) und geht alle Befehle lokal und über das Netz durch; die Ausgaben sind in allen drei Sprachen gleich. Admin 8/8. Befunde in Abschnitt 43 |
| 3b.6 ✅ | **Datenschutz**: `admin.privacy.export` / `.delete` (14.4) über Tokens, Audit-Log, Widerrufe | Auskunft und Löschung im Test. **Erledigt 2026-12-21**: `adminPrivacyMethods` (`privacy.ts`), `AdminPrivacyMethods` (`privacy.go`), `admin_privacy_methods` (`privacy.rs`), IDs 55 und 56, Schemas in `$describe` (`vectors/schema.json` neu: 17 Admin-Methoden). Auskunft: Tokens aus `tokens/` mit dem Peer als Holder, Log-Einträge über das Pseudonym mit jedem log-key, offene Verbindungen, statischer Schlüssel. Löschung: Tokens (Datei und Authorizer) und Schlüssel sofort; es bleiben Log, Widerrufe und offene Verbindungen. Neu `tokenRevocationIds` direkt aus dem Protobuf. Tests: TS 2, Go 2, Rust 2; dazu `alligator-admin node privacy export|delete` im Admin-Test gegen alle drei Knoten mit gleichen Zeilen. Befunde in Abschnitt 44 |

### 5b.2 Abnahmekriterien Phase 3b

- Mit einem frischen Root und drei frischen Knoten (JS, Go, Rust) lässt sich nur mit
  `alligator-admin` ein Netz einrichten, ein Token ausstellen, ein Aufruf erlauben, das
  Token widerrufen und der Aufruf danach mit `403` ablehnen (9.6).
- `admin.roots.*` und `admin.config.set` sind über das Netz nicht erreichbar, solange das
  nicht eingeschaltet ist; auch nicht mit `right_prefix("admin.")`.
- Jede `admin.*`-Methode antwortet in allen drei Sprachen gleich (gleiche CBOR-Bytes bei
  gleichem Zustand) und lehnt ungültige Argumente mit `ERROR 400` ab.

**Abgenommen 2026-12-21** (Profil `classic`, `admin/src/abnahme.test.ts` gegen frische
Knoten in JS, Go und Rust, die gleichzeitig laufen; Befunde in Abschnitt 45):

| Kriterium | Ergebnis |
|---|---|
| Netz nur mit `alligator-admin` | ✅ `root init`, `node whoami`, `token issue` (Admin-Token `right_prefix("admin.")`), dreimal `node init`; über das Netz `echo` 403, nach `token issue --right echo` erlaubt (`"hi"`), nach `token revoke` und `node revocations put` (lokal) in allen drei Knoten wieder 403 |
| Übernahme-Schutz | ✅ über das Netz mit `right_prefix("admin.")`: `roots ls`, `roots add`, `roots remove`, `config set` 403 in allen drei Sprachen; `config get` und `groups ls` erlaubt |
| Gleiche Antworten, 400 bei ungültigen Argumenten | ✅ 19 Aufrufe aller 17 `admin.*`-Methoden über den lokalen Transport mit denselben CBOR-Bytes in allen drei Sprachen (in `status`, `peers` und `log` ohne Laufzeit, eigene Peer-ID, Zeitpunkte und Pseudonym), dazu dieselben Codes und Meldungen (404, 400) und `$describe`; jede der 17 Methoden mit ungültigen Argumenten `400 args[0]: …`, gleich in allen drei Sprachen |

---

## 6. Phase 4 im Detail: Adressen und Discovery

Umfang: Textform der Peer-ID, Multiaddr, Adress-Records (mit L6, L7), Tickets,
`$lookup`, mDNS. Kann parallel zu Phase 3 laufen, weil `$lookup` nur die normale
Rechteprüfung braucht und bis dahin über den lokalen Zugang getestet werden kann.

| Schritt | Inhalt | Ergebnis |
|---|---|---|
| 4.1 ✅ | Textform `b` + base32, Parser mit Prüfung (Länge, Präfix, Schlüssel nach Abschnitt 1) | Vektoren in `identity.json` ergänzt. **Erledigt schon in 1.1 (2026-12-20)**: `peerIdText`/`parsePeerIdText` in allen drei Sprachen, `text_valid` (Großschreibung) und 9 ungültige Textformen in `identity.json` |
| 4.2 ✅ | Multiaddr binär/Text mit den Bibliotheken aus A.3; in Phase 4 nur `ip4`, `ip6`, `dns`, `tcp`, `unix`; `connect()` nimmt Peer-ID + Multiaddr-Liste und probiert parallel (Happy Eyeballs, 250 ms Versatz) | API-Umstellung von `{host, port}` auf Multiaddr. **Erledigt 2026-12-21**: eigene Teilmenge statt der Bibliotheken (Entscheidung 2026-12-21), `ip4`, `ip6`, `dns`, `dns4`, `dns6`, `tcp`, `unix` und `alg-relay`; `vectors/multiaddr.json` (19 gültig, 9 Aliase, 36 ungültige Texte, 19 ungültige Bytes); `connectAddrs`/`DialAddrs`/`connect_addrs` mit Happy Eyeballs; `listen` in `node.json` über denselben Parser; Befunde in Abschnitt 46 |
| 4.3 ✅ | Adress-Record: COSE_Sign1 mit `external_aad` (L7), `seq` als Zeit in ms (L6), Prüfung, Speicher mit „höchste `seq` gewinnt“ | `vectors/address-record.json`. **Erledigt 2026-12-21**: `addrrecord.go`, `addrrecord.ts`, `addrrecord.rs` (erzeugen, prüfen, Speicher); 6 gültige Records (byte-gleich erzeugt), 35 ungültige, 1 Grenzfall der Signatur, 3 Fälle für den Speicher; Befunde in Abschnitt 47 |
| 4.4 ✅ | Ticket `alg1…`: erzeugen, parsen, CLI-Befehl zum Anzeigen bzw. als QR-Code | Vektor im selben Dokument. **Erledigt 2026-12-21**: `ticket.go`, `ticket.ts`, `ticket.rs`; `vectors/ticket.json` (7 gültige, 3 Aliase, 27 ungültige); `alligator-admin ticket create/show [--qr]` mit eigenem QR-Encoder (`admin/src/qr.ts`, ohne Bibliothek); Befunde in Abschnitt 48 |
| 4.5 ✅ | `$lookup`: Antwort aus dem eigenen Record-Speicher; ein Knoten veröffentlicht seinen eigenen Record beim Start und bei Adressänderungen neu | Interop-Test: A findet C über B. **Erledigt 2026-12-21**: `lookup.go`, `lookup.ts`, `lookup.rs`; `vectors/lookup.json`; `announce` in `node.json`; Interop in 18 Kombinationen; Befunde in Abschnitt 52 |
| 4.6 ✅ | mDNS: Dienst `_alligator._tcp.local`, TXT-Eintrag `id=<Textform>`, Port aus dem SRV-Eintrag; der Adress-Record selbst wird danach per Verbindung geholt | Test im LAN bzw. auf Loopback. **Erledigt 2026-12-21**: eigene Umsetzung `mdns.go`, `mdns.ts`, `mdns.rs` mit verdeckter ID statt Peer-ID (M6); `vectors/mdns.json`; Interop auf Loopback, Multicast in Kubernetes; Befunde in Abschnitt 53 |
| 4.7 ✅ | pkarr (L8), optional: siehe unten | Record per Relay veröffentlicht und von der anderen Sprache gefunden. **Erledigt 2026-12-21**: eigene Umsetzung `pkarr.go`, `pkarr.ts`, `pkarr.rs`; `vectors/pkarr.json`; Interop mit Test-Relay auf Loopback; Befunde in Abschnitt 54 |

**pkarr** (Stand der Recherche): Schlüssel ist z-base32 des rohen 32-Byte-Ed25519-Schlüssels
(52 Zeichen), Inhalt ein signiertes DNS-Paket (< 1000 Byte) als BEP44-Item, Zeitstempel in
Mikrosekunden. Bibliotheken: Rust `pkarr` 9.0.0 (offiziell, Rust ist hier die Referenz) und JS `@synonymdev/pkarr` 9.0.0; **für Go
gibt es keine offizielle**. Vorschlag für L8:
- Label = z-base32 des Public-Keys aus der Peer-ID (die Umrechnung ist eindeutig).
- Im DNS-Paket ein TXT-Eintrag `_alligator` mit dem Ticket (`alg1…`). Der Adress-Record
  selbst wird danach wie gewohnt per Verbindung geholt.
- In Go nur Kodierung, Signatur und den HTTP-Relay-Client (`PUT`/`GET /:z32`) selbst
  bauen, das ist klein. Die DHT bleibt in Go vorerst weg.
- pkarr ist optional und nicht Teil der Abnahme von Phase 4.

Abnahme: Ein Knoten verbindet sich nur mit Peer-ID (ohne Adresse) zu einem anderen
im selben LAN, und über einen dritten Knoten per `$lookup` zu einem Knoten außerhalb.

---

## 7. Formulierungen für die L-Punkte – ✅ übernommen in SPEC 0.4

Diese Texte sind so geschrieben, dass sie direkt in die SPEC übernommen werden können.

**L1 → 8.6, Beispiel für Attenuation**
> ```
> check if method($m), ["echo", "lb.addrs"].contains($m)
>       or method("friends.put"), arg(0, $k), [hex:…, hex:…].contains($k);
> check if time($t), $t < 2026-12-21T00:00:00Z;
> ```
> Mehrere `check if` gelten alle gleichzeitig. Alternativen werden mit `or` innerhalb
> eines Checks geschrieben. `!=` gibt es in Datalog v3.0 nicht; stattdessen
> `!($a == $b)`. Byte-Literale werden klein geschrieben.

**L8 → 2, pkarr**
> Unter pkarr wird ein Peer mit dem z-base32-codierten Ed25519-Public-Key aus seiner
> Peer-ID gefunden (52 Zeichen). Das DNS-Paket enthält einen TXT-Eintrag `_alligator`
> mit dem Ticket des Peers. pkarr ist optional.

**L2 → 8.5, Cache der Entscheidung**
> Ein Authorizer KANN die Entscheidung pro (Verbindung, Methode) bis zu 60 s
> zwischenspeichern. Ein abgelaufenes Token kann dadurch bis zu 60 s länger wirken;
> das ist bewusst in Kauf genommen. Verwendet irgendein Block eines vorgelegten Tokens das Prädikat `arg`, DARF
> er für diesen Peer nicht cachen. Das wird beim Laden des Tokens einmal statisch
> geprüft. Neue Widerrufe und `$present` leeren den Cache für die Verbindung.

**L3 → 8.3, Uhrzeit**
> Knoten MÜSSEN eine synchronisierte Uhr haben (z. B. NTP). Wer Tokens ausstellt, SOLL
> Abläufe mit mindestens 5 min Reserve setzen. Der Authorizer setzt `time` ohne
> Korrektur auf die eigene Uhrzeit.

**L5 → 8.8, Verteilung der Widerrufe**
> `$revocations` ist immer erlaubt, denn die Einträge sind öffentlich und signiert.
> Ein Knoten KANN die Abfrage pro Peer begrenzen. Ein Knoten SOLL neue Einträge für
> jeden konfigurierten Root mindestens alle 15 min bei einem Peer abfragen, der diesen
> Root ebenfalls kennt, und sie an Peers weitergeben, die danach fragen. Tokens SOLLEN
> eine Laufzeit von höchstens 90 Tagen haben. Der Widerruf ist eine Ergänzung, kein
> Ersatz für kurze Laufzeiten, denn ein Knoten kann Widerrufe zurückhalten.

**L6 → 2, Adress-Record**
> `seq` ist die Unix-Zeit der Erstellung in Millisekunden. Der Record gilt bis
> `seq / 1000 + ttl` (Sekunden, Unix-Zeit). Ein Empfänger MUSS Records verwerfen, deren
> `seq` mehr als 5 min in der Zukunft liegt.

**L7 → 2 und 8.8, Trennung der Signaturen**
> Das `external_aad` im `Sig_structure` (RFC 9052 §4.4) ist bei Adress-Records
> `"alligator/2 addr"`, bei Widerrufen `"alligator/2 revoke"` (UTF-8). Es
> wird nicht übertragen.

**L9 → neuer Abschnitt 5.2, doppelte Verbindungen**
> Bestehen zwischen zwei Peers zwei Verbindungen, bleibt die bestehen, deren Initiator
> die bytewise kleinere Peer-ID hat. Neue Aufrufe gehen nur noch über diese. Die
> andere wird geschlossen, sobald sie keine offenen Aufrufe mehr hat.

**L10 → 6.4, Fehlercodes der Anwendung**
> Codes 400–599 sind für das Protokoll reserviert. Codes ab 1000 sind frei für
> Anwendungen. Codes 0–399 und 600–999 DÜRFEN nicht gesendet werden.

**L11 → 6.2, falsch adressierte Aufrufe**
> Ein `NOTIFY` an eine Methode mit kind ≠ 4 wird still verworfen. Ein `CALL` an eine
> Methode mit kind 4 wird mit `ERROR 400` beantwortet.

**L14 → 1.1, Hinweis zu `pq`**
> Im Profil `pq` ist die Payload der 1. Nachricht (HELLO_I mit der Peer-ID des
> Initiators) weiterhin nur klassisch verschlüsselt. Ein späterer Quantencomputer könnte
> aufgezeichnete Handshakes also den Initiatoren zuordnen, aber nicht den Inhalt der
> Verbindung entschlüsseln.

---

## 8. Sicherheit: Bedrohungsmodell und Härtung

### 8.1 Schutzziele

| Ziel | Wie erreicht | Stand in 0.3 |
|---|---|---|
| Vertraulichkeit | Noise IK, ChaChaPoly; optional `pq` gegen spätere Entschlüsselung | ✅ |
| Integrität, Schutz vor Replay | AEAD mit Nonce pro Nachricht, geordneter Transport | ✅ |
| Gegenseitige Authentisierung | Statische Schlüssel in IK, Bindung Peer-ID ↔ `rs` | ✅ |
| Forward Secrecy | Ephemeral-Keys (`ee`, `se`) | ✅ (nicht für die Payload von Nachricht 1, die ist öffentlich) |
| Autorisierung | Biscuit mit `holder`-Bindung, `deny if true` als Standard | ✅ |
| Netztrennung | `appKey` im Prologue | ✅ |
| Verfügbarkeit (DoS) | Credits, Grenze offener Aufrufe, Frame-Größe | ⚠️ teilweise, siehe S1–S6 |
| Schutz der Metadaten | – | ❌ kein Ziel von v2, siehe 8.5 |

### 8.2 Angreifer

| Nr | Angreifer | Fähigkeiten |
|---|---|---|
| A1 | Passiver Lauscher | liest den gesamten Traffic mit, auch zur späteren Entschlüsselung |
| A2 | Aktiver Angreifer im Netz | fängt Pakete ab, ändert, wiederholt oder verwirft sie (MITM) |
| A3 | Fremder ohne `appKey` | erreicht die Ports der Knoten |
| A4 | Teilnehmer mit `appKey`, aber ohne Rechte | kann Handshakes abschließen, beliebig viele Peer-IDs erzeugen (Sybil) |
| A5 | Berechtigter Peer | will mehr, als sein Token erlaubt, oder Ressourcen erschöpfen |
| A6 | Dieb eines Tokens | hat die Token-Bytes, aber nicht den Schlüssel des Holders |
| A7 | Dieb eines Knoten-Schlüssels | kann sich als dieser Knoten ausgeben |
| A8 | Dieb eines Root-Schlüssels | kann beliebige Tokens ausstellen |
| A9 | Böswilliger Teilnehmer an Discovery | liefert falsche, alte oder zu große Adress-Records, fälscht mDNS |
| A10 | Angriff auf die Lieferkette | manipulierte Abhängigkeit in npm oder Go |

### 8.3 Angriffe und Abwehr

| Angriff | Abwehr in 0.3 | Lücke |
|---|---|---|
| Mitlesen (A1) | Noise, Forward Secrecy, optional `pq` | – |
| MITM, Pakete ändern (A2) | Authentisierte Schlüssel, AEAD | – |
| Replay von Nachricht 1 (A2) | Antwort nur mit privatem Schlüssel lesbar; Sendesperre des Responders (B7) | – |
| Downgrade des Profils (A2) | Profil im Prologue, keine Aushandlung | – |
| Schwache Schlüssel (A4) | Prüfung kanonisch/kleine Ordnung, DH ≠ 0 (B4) | – |
| Scannen und Handshake-Flut (A3, A4) | Ohne `appKey` scheitert Nachricht 1 | **S1**: keine Grenzen für Verbindungen und Handshakes |
| API ausspähen (A4) | – | **S2**: `$manifest`/`$describe` sind für jeden mit `appKey` offen |
| Speicher erschöpfen (A4, A5) | Credits, 64 offene Aufrufe, Frame ≤ 64 KB | **S3**: schlimmster Fall 64 × 16 × 64 KB = **64 MB pro Verbindung** |
| Teure Tokens (A4, A5) | Größenlimits 4 KB, 8 Tokens | **S4**: keine Grenzen für die Datalog-Auswertung und Blöcke |
| Caches füllen (A4) | Hash-Prüfung | **S5**: Token- und Manifest-Cache wachsen unbegrenzt |
| Rechte überschreiten (A5) | Policies, Checks, Holder-Bindung | **S7**: ungeprüfte Argumente erreichen die Handler |
| Gestohlenes Token (A6) | `holder` = per Noise geprüfte Peer-ID | – |
| Gestohlener Knoten-Schlüssel (A7) | Widerruf, Ablauf | **S11**: kein festgelegter Ablauf für den Ernstfall |
| Gestohlener Root-Schlüssel (A8) | Root offline bzw. in Hardware | **S11** |
| Falsche Adress-Records (A9) | Signatur, höchste `seq` gewinnt | **S6**: keine Größenlimits; Adressen wie `127.0.0.1` werden gewählt |
| mDNS-Fälschung (A9) | Noise scheitert bei falschem Ziel | – (nur Verzögerung) |
| Widerrufe zurückhalten (A9) | – | L5 (kurze Laufzeiten) |
| Uhr manipulieren (A2 über NTP) | – | **S12** |
| Angriffe unbemerkt (alle) | – | **S8**: kein Audit-Log |
| Manipulierte Abhängigkeit (A10) | – | **S9** |
| Friends mit Vollzugriff | – | **S10**: ein falscher Eintrag gibt alles frei (seit SPEC 0.7 entfernt) |

### 8.4 Befunde und Vorschläge – ✅ übernommen in SPEC 0.4 (Abschnitte 8.10 und 9)

| Nr | Vorschlag |
|---|---|
| S1 | **Grenzen für Verbindungen.** Ein Knoten MUSS begrenzen: Verbindungen insgesamt (Vorschlag 1024), Verbindungen pro Peer-ID (4) und pro IP-Adresse bzw. IPv6-/64 (16), gleichzeitig laufende Handshakes (64). Handshake-Timeout 10 s. Neue Handshakes pro IP begrenzen (Vorschlag: 10/s). |
| S2 | **Geschlossener Modus als Standard.** Nach dem Handshake prüft der Responder sofort die `token-ref`s aus dem HELLO (holt sie mit `$token`). Ist der Peer innerhalb von 10 s weder Friend (seit 0.7: lokal verbunden) noch Holder eines gültigen Tokens, schließt er die Verbindung. `$manifest` und `$describe` gibt es dann nur für berechtigte Peers. Ein offener Modus (jeder mit `appKey` darf das Manifest sehen) muss ausdrücklich eingeschaltet werden. Kosten: Beim ersten Kontakt kommt der Token-Abruf hinzu (1 RTT). Danach ist er im Cache. |
| S3 | **Speicherbudget pro Verbindung.** Neben den Credits begrenzt ein Knoten die gepufferten Bytes pro Verbindung (Vorschlag 8 MB). Ist das Budget erreicht, liest er nicht mehr vom Socket (Gegendruck über TCP), bis die Anwendung Daten verarbeitet hat. Keine Änderung am Wire-Format. Zusätzlich SOLL eine Methode eine eigene, kleinere Grenze für die Item-Größe setzen können. |
| S4 | **Biscuit-Auswertung begrenzen.** Höchstens 8 Blöcke pro Token, und Grenzen für die Auswertung (Vorschlag: 1000 Facts, 100 Iterationen, 5 ms). Wer eine Grenze überschreitet, wird abgelehnt (403). Signaturen erst prüfen, nachdem die Größenlimits geprüft sind. |
| S5 | **Caches begrenzen.** Tokens nur speichern, wenn sie von einem vertrauenswürdigen Root signiert und gültig sind. Token- und Manifest-Cache mit fester Obergrenze und LRU (Vorschlag: 10 000 Tokens, 1 000 Manifeste). Ein Manifest ist durch die Frame-Größe ohnehin auf 64 KB begrenzt. |
| S6 | **Adress-Records begrenzen.** Höchstens 16 Adressen und 1 KB pro Record. Adressen aus fremden Records (`$lookup`, pkarr) werden nie gewählt, wenn sie Loopback, unspecified oder Multicast sind. Das verhindert, dass ein Angreifer Knoten auf lokale Dienste lenkt. Verbindungsversuche pro Ziel-IP begrenzen. |
| S7 | **Argumente prüfen.** Die Bibliotheken bieten pro Methode ein Schema für die Argumente (Typen, Längen). Es wird vor dem Handler geprüft; bei Verstoß `ERROR 400`. Standardgrenzen für Strings und Bytes, wenn kein Schema angegeben ist. Nicht auf der Leitung, nur in der Implementierung. |
| S8 | **Audit-Log.** Protokolliert werden: abgelehnte Aufrufe (403) mit Peer-ID und Methode, Verbindungsfehler (5.1), ungültige Tokens, abgewiesene Verbindungen nach S1/S2. Das Log selbst hat ein Rate-Limit. |
| S9 | **Lieferkette.** Möglichst wenige Abhängigkeiten, Lockfiles mit festen Versionen, `npm audit`, `govulncheck` und `cargo audit`/`cargo deny` in CI. Für die eigene Noise-Implementierung in JS: Testvektoren, Kreuztests mit Go und Rust, externe Prüfung vor der ersten Veröffentlichung (Entscheid 2026-12-23, PUB1). |
| S10 | **Friends absichern.** *(Erledigt anders: In SPEC 0.7 sind Friends ganz entfernt.)* Die Friends-Liste ist standardmäßig leer. Beim Start wird jeder Friend im Log genannt. Empfehlung in der Doku: Statt Friends lieber Tokens mit dem eigenen Schlüssel als Root ausstellen. Das ist genauso einfach, aber eingeschränkt und mit Ablauf. |
| S11 | **Notfallablauf festschreiben.** Gestohlener Knoten-Schlüssel: alle Tokens dieses Holders widerrufen, neuen Schlüssel erzeugen, neue Tokens ausstellen. Gestohlener Root: Root aus allen Root-Listen entfernen (Konfigurationsänderung auf jedem Knoten), neuen Root anlegen, alle Tokens neu ausstellen. Empfehlung: getrennte Roots pro Zuständigkeit, damit ein Verlust nicht alles betrifft. Root-Schlüssel liegen nie auf einem Knoten. |
| S12 | **Uhrzeit.** Authentisierte Zeit empfehlen (NTS statt NTP). Eine Uhr, die mehr als 5 min von Zeiten in Adress-Records anderer Peers abweicht, wird im Log gemeldet. |

### 8.5 Restrisiken und Nicht-Ziele

- **Metadaten**: Die Größe der Nachrichten verrät viel (z. B. ist `echo("hi")` immer
  26 Byte groß). Schutz gegen Traffic-Analyse ist kein Ziel von v2. Padding kann später
  als `features`-Bit dazukommen.
- **Konstante Laufzeit in JS**: JavaScript garantiert keine konstante Laufzeit. Die
  noble-Bibliotheken minimieren das Risiko, ausschließen können sie es nicht.
- **Kompromittierter Knoten mit gültigem Token**: Er wirkt bis zum Widerruf bzw. Ablauf.
  Deshalb kurze Laufzeiten (L5).
- **Volumen-DoS**: Gegen reine Bandbreitenangriffe hilft nur Schutz auf Netzebene.
- **Fehler in der Anwendung**: Die Autorisierung entscheidet nur, *wer* eine Methode
  aufrufen darf. Was der Handler mit den Argumenten tut, liegt bei der Anwendung (S7
  hilft dabei).

### 8.6 Sicherheitstests pro Phase

| Phase | Tests |
|---|---|
| 1 | Handshake mit falschem `appKey`, falscher Peer-ID, schwachem Schlüssel, verändertem Byte in jeder Nachricht; Replay von Nachricht 1; Timeouts; Fuzzing des Decoders |
| 2 | Fuzzing des Zustandsautomaten; Grenzen aus B5, S1, S3 mit Lasttests; langsamer Leser; Abbruch-Stürme |
| 3 | Matrix für jede Policy-Regel (erlaubt/verboten); Token eines anderen Peers → 403; abgelaufen, widerrufen, eingeschränkt; Token mit Müll-Bytes, zu groß, zu viele Blöcke, teure Regeln (S4); geschlossener Modus (S2) |
| 4 | Gefälschter, älterer, zu großer Record; Adressen wie `127.0.0.1` (S6); mDNS-Fälschung |
| vor 1.0 | Externes Review der Noise-Implementierung in JS und des Authorizers; Penetrationstest eines Testnetzes |

### 8.7 Quantencomputer – ✅ übernommen in SPEC 0.4 (Abschnitte 4.1 und 9.6)

Ein Quantencomputer, der Kryptographie bricht (CRQC), würde X25519 und Ed25519 brechen.
Symmetrische Verfahren (ChaCha20, BLAKE2s mit 256 Bit) bleiben sicher. Wie dringend
das ist, hängt davon ab, *wann* ein Angriff wirken kann:

| Was | Bedrohung | Ab wann relevant | Maßnahme |
|---|---|---|---|
| Vertraulichkeit der Verbindungen | Traffic wird **heute** aufgezeichnet und später entschlüsselt („harvest now, decrypt later“) | **heute** | Q1: `pq` als Standard, früh umsetzen |
| Root-Schlüssel und Tokens | Mit dem öffentlichen Root-Schlüssel lassen sich dann beliebige Tokens fälschen | sobald ein CRQC existiert; Roots leben jahrelang | Q2: hybride Roots (Stufe 2) |
| Authentisierung der Peers (statisches X25519 in Noise) | Ein aktiver Angreifer leitet den privaten Schlüssel aus der Peer-ID ab und gibt sich als dieser Peer aus | sobald ein CRQC existiert, nur live, nicht rückwirkend | Q3: PQ-Peer-Schlüssel (Stufe 3) |
| Adress-Records, Widerrufe | Fälschbar wie Tokens | wie oben | mit Stufe 2 bzw. 3 |
| Gekürzte Hashes (`manifest-hash`, `token-ref`, 128 Bit) | Zweites Urbild klassisch 2¹²⁸, mit Grover theoretisch 2⁶⁴ | unkritisch | Manifest-Cache nach (Peer-ID, Hash) schlüsseln oder Hash prüfen, wie in 7 schon verlangt |

Zum Zeitrahmen: Laut dem Entwurf NIST IR 8547 sollen klassische Signaturen und
Schlüsselaustausche wie Ed25519 und X25519 ab 2030 als veraltet gelten und ab 2035
nicht mehr zulässig sein. Die EU-Roadmap sieht vor, kritische Systeme bis 2030 umzustellen.

#### Q1: `pq` als Standard und wie ML-KEM eingebunden wird

Die SPEC sieht bisher Noise-HFS (`IKhfs`) vor. Geprüft habe ich drei Varianten:

| Variante | Vorteile | Nachteile |
|---|---|---|
| a) Noise-HFS (Stand 0.3) | sauber in Noise integriert | `flynn/noise` hat kein HFS, `snow` nur mit dem alten Kyber; HFS ist noch kein fertiger Standard. Für Go wäre eine eigene Noise-Implementierung nötig. |
| b) X-Wing (X25519 + ML-KEM-768 als ein KEM) an der HFS-Stelle | fertig analysierter Hybrid-KEM (IETF-Entwurf) | dasselbe Bibliotheksproblem wie a). Der X25519-Teil ist doppelt, weil Noise selbst schon `ee` macht. 64 Byte mehr. |
| **c) ML-KEM-768 in den HELLO-Payloads, Schlüssel danach mischen** | funktioniert mit jeder Noise-Bibliothek; hybrid ist es bereits durch Noise (`ee`, `es`, `se`); ML-KEM-768 gibt es in allen drei Sprachen (Go `crypto/mlkem`, Rust `ml-kem`, JS `@noble/post-quantum`) | Eigene Mischregel, die genau spezifiziert und mit Vektoren abgesichert werden muss. Die Noise-Bibliothek muss die Split-Schlüssel herausgeben, für Go zu prüfen. |

**Empfehlung: c).** Ablauf im Profil `pq`:

```
HELLO_I = [features, peer-id, manifest-hash, token-refs, kem-ek]   ; ek: 1184 Byte
HELLO_R = [features, manifest-hash, token-refs, kem-ct]            ; ct: 1088 Byte
(k1, k2) = Noise-Split()
k1', k2' = HKDF-BLAKE2s(salt = Noise-Handshake-Hash h, ikm = k1 ‖ k2 ‖ ML-KEM-ss)
Transport mit k1', k2' (ChaChaPoly, Nonce-Zähler wie Noise)
```

- Der Transport-Schlüssel ist sicher, solange Noise **oder** ML-KEM sicher ist.
  Ein Quantencomputer allein reicht also nicht, und eine Schwäche in ML-KEM allein auch nicht.
- `ek` und `ct` stehen in den verschlüsselten Payloads und sind über `h` an den
  Handshake gebunden. Ein Replay von Nachricht 1 bringt nichts, weil der private
  KEM-Schlüssel beim Initiator bleibt.
- Kosten: rund **2,5 KB pro Handshake** statt 222 Byte, nur beim Verbindungsaufbau.
  Leerlauf und Aufrufe kosten gleich viel wie bei `classic`.
- **ML-KEM-768** ist der richtige Mittelweg (NIST-Kategorie 3, wie TLS und Signal).
  ML-KEM-1024 würde rund 1 KB mehr pro Handshake kosten. Da ohnehin hybrid, ist der
  Gewinn klein.
- **Neu aus der Recherche:** `flynn/noise` hat im Dezember 2026 auf dem Hauptzweig
  `DH25519` als veraltet markiert ("Migrate to an ML-KEM handshake … as soon as
  possible") und reine KEM-Handshakes mit ML-KEM-768/1024 im Stil von PQNoise eingebaut.
  Das ist noch nicht veröffentlicht; die letzte Version ist v1.1.0 von 2024. Hybride gibt
  es dort nur mit P-384/P-521 oder einem selbst gelieferten DH, eine JS-Entsprechung fehlt.
  Folgerungen:
  - Für Phase 1 und 1b wird `flynn/noise` **v1.1.0** fest eingebunden. Für c) braucht
    Go die Split-Schlüssel; ob v1.1.0 sie herausgibt, prüft der erste Schritt von Phase 1b.
    Falls nicht, wird Noise IK auch in Go selbst gebaut. Das ist klein, und die
    Testvektoren gibt es ohnehin.
  - Die KEM-Handshakes von `flynn/noise` sind ein Kandidat für **Stufe 3**
    (PQ-Authentisierung), sobald sie veröffentlicht sind und es sie auch für JS gibt.
  - Das Signal ist deutlich: Reine X25519-Handshakes sollen nicht lange Standard bleiben.
    Das spricht zusätzlich dafür, `pq` zum Standard zu machen.
- Vorschlag: `pq` wird **Standardprofil**, `classic` bleibt als Option für sehr
  knappe Leitungen. `pq` kommt aus Phase 7 nach vorne, als **Phase 1b** direkt nach
  Phase 1, damit die Handshake-Vektoren nur einmal entstehen.

#### Q2 und Q3: Stufenplan für Post-Quanten-Signaturen

| Stufe | Wann | Inhalt |
|---|---|---|
| 1 | v2.0 (jetzt) | Ed25519 überall. Austauschbarkeit über das Multicodec-Präfix der Peer-ID, die `features`-Bits und einen Algorithmus-Header in COSE. |
| 2 | ~~v2.x~~ **mit Q3 vorgezogen, siehe 8.9** | **Hybride Roots**: Ein Root hat zusätzlich einen ML-DSA-65-Schlüssel. Er signiert den Authority-Block des Tokens zusätzlich mit ML-DSA („PQ-Siegel“, ~3,3 KB), `$token` liefert das Siegel mit. Ein Authorizer mit hybrid konfiguriertem Root verlangt beide Signaturen. Attenuation-Blöcke brauchen kein Siegel, weil sie nur einschränken können. **Unabhängig von Biscuit**, das selbst nur Ed25519 und P-256 kennt. Adress-Records und Widerrufe: zusätzliche ML-DSA-Signatur über COSE_Sign (mehrere Signaturen). |
| 3 | ~~v3~~ **vorgezogen, siehe 8.9** | **PQ-Peer-Schlüssel**: neue Peer-ID-Art (neues Multicodec-Präfix, Peer-ID = Hash über Ed25519- und PQ-Schlüssel) und ein Handshake mit PQ-Authentisierung (z. B. statische ML-KEM-Schlüssel wie bei PQNoise oder eine ML-DSA-Signatur über den Handshake-Hash). |

Warum nicht sofort Post-Quanten-Signaturen überall:
- Signaturen werden nur beim Prüfen gebraucht. Ein späterer Quantencomputer kann
  heutige Verbindungen nicht nachträglich fälschen. Anders als bei der Vertraulichkeit
  gibt es kein „harvest now“.
- Im Handshake würden ML-DSA-Schlüssel und -Signaturen (~5 KB) die Verbindung um
  ein Vielfaches verteuern.
- Biscuit unterstützt keine PQ-Signaturen. Hybride Signaturformate sind bei der IETF
  noch in Arbeit. YubiKeys können ML-DSA noch nicht.
- Für Root-Schlüssel, die selten signieren, ist **SLH-DSA** (nur hash-basiert, sehr
  konservativ; öffentlicher Schlüssel 32 Byte, Signatur ~7,8 KB) eine Alternative zu
  ML-DSA. Weil Tokens gecacht werden, fällt die Größe kaum ins Gewicht.

### 8.8 Schutz der Metadaten – ✅ übernommen in SPEC 0.5 (Abschnitte 2, 4, 5.3, 9)

Bisher ist der Schutz der Metadaten ein Nicht-Ziel (SPEC 9.1). Er widerspricht dem Ziel
„minimaler Traffic“. Deshalb schlage ich **einstellbare Stufen** vor, mit den Kosten in Byte.

#### Was heute sichtbar ist

| Metadatum | Wer sieht es | Heute |
|---|---|---|
| Größe jeder Nachricht | jeder im Netz | genau sichtbar. `echo("hi")` ist immer 26 Byte groß, daraus lassen sich Methoden und Inhalte erraten. |
| Zeitpunkt jeder Nachricht | jeder im Netz | genau sichtbar |
| Aktivität (wann eine Verbindung läuft) | jeder im Netz | sichtbar, Leerlauf = 0 Byte |
| Protokoll erkennbar | jeder im Netz | ja, an den festen Handshake-Größen (151/67 bzw. 1339/1159 Byte) |
| Anzahl der Tokens eines Peers | jeder im Netz | über die Größe von Nachricht 1 |
| Wer mit wem (IP-Adressen) | jeder im Netz | sichtbar |
| Identität des Responders | jeder, der seine Adresse kennt | praktisch öffentlich über Adress-Records und Discovery |
| Identität des Initiators | nur der Responder | verschlüsselt; ein späterer Quantencomputer könnte sie aufdecken (SPEC 1.1) |
| Anwesenheit im LAN | jeder im LAN | mDNS sendet die Peer-ID im Klartext |
| Anwesenheit über pkarr | jeder | Records liegen in einer öffentlichen DHT unter dem Public-Key |
| Interne Adressen | Empfänger von Adress-Records | LAN-Adressen stehen mit im Record |
| Wer wen sucht | der gefragte Peer | über `$lookup` |
| Gleiche Person in mehreren Netzen | Teilnehmer beider Netze | ja, wenn derselbe Schlüssel verwendet wird |

#### Stufen

| Stufe | Name | Schutz | Kosten |
|---|---|---|---|
| 0 | aus | keiner (wie bisher) | 0 |
| 1 | **Padding** (Vorschlag: Standard) | Größen werden auf Stufen gerundet, HELLO hat feste Größe | kleine Nachrichten: 26 → **82 Byte**; ab ~100 Byte höchstens **+11,6 %**, meist 1–3 %; Handshake ~+280 Byte; Leerlauf weiter 0 |
| 2 | **Konstant** | zusätzlich Zeitpunkte und Volumen: feste Nachrichtengröße im festen Takt, mit Deck-Traffic | dauerhaft, solange die Verbindung offen ist: siehe Tabelle unten |

Kosten der Stufe 2 pro Verbindung und Richtung:

| Nachrichtengröße | Takt | Bandbreite | pro Tag |
|---|---|---|---|
| 512 Byte | 200 ms | 2,6 KB/s | ~230 MB |
| 1024 Byte | 100 ms | 10,2 KB/s | ~900 MB |
| 1024 Byte | 50 ms | 20,4 KB/s | ~1,8 GB |

Dazu kommt **Tarnung**, unabhängig von der Stufe: Läuft die Verbindung über TLS +
WebSocket auf Port 443 (Phase 5), sieht sie aus wie normales HTTPS. Damit ist das
Protokoll nicht mehr an den Handshake-Größen erkennbar.

#### Vorschläge M1–M10

| Nr | Vorschlag |
|---|---|
| M1 | **Neuer Frame `PAD = [6, bstr]`**, wird vom Empfänger ignoriert. Muss schon jetzt in die SPEC, weil ein unbekannter Frame-Typ ein Verbindungsfehler ist. |
| M2 | **Stufe 1**: Jede Noise-Nachricht wird mit einem `PAD`-Frame auf die Zielgröße `Z = min(65519, max(64, Padmé(L + 3)))` aufgefüllt (L = Länge der Frames). Padmé rundet so, dass höchstens O(log log L) Bit über die Länge verraten werden (Nikitin u. a. 2019). |
| M3 | **HELLO mit fester Größe** ab Stufe 1: ein zusätzliches Feld `pad` füllt auf die Größe von 8 `token-ref`s auf. Die Anzahl der Tokens ist dann nicht mehr sichtbar. |
| M4 | **Stufe 2**: Jede Seite sendet im festen Takt T genau eine Nachricht der Größe S (konfigurierbar, Standard 1024 Byte / 100 ms), auch ohne Daten (dann nur `PAD`). Daten warten auf den nächsten Takt. Wahlweise streng (Durchsatz höchstens S/T) oder mit erlaubten Bursts (Volumen dann teilweise sichtbar). Verbindungen zu konfigurierten Peers bleiben offen, damit Auf- und Abbau keine Aktivität verraten. |
| M5 | **Stufe aushandeln**: Die Bits 0–1 von `features` im HELLO sind die gewünschte Stufe. Jede Seite wendet mindestens das Maximum aus eigener und gewünschter Stufe an. Das kostet 0 Byte, und die Bits sind verschlüsselt. Ausnahme von der Regel „gilt nur, wenn beide setzen“ (SPEC 4). |
| M6 | **mDNS mit verdeckter ID** (in allen Stufen): Statt der Peer-ID steht im TXT-Eintrag `bid = base32(BLAKE2s-128(key = k_mdns, peer-id ‖ Tag))`, mit `k_mdns = BLAKE2s-256(key = "alligator/2 mdns", appKey)` und `Tag = floor(Unix-Zeit / 86400)`. Wer einen Peer sucht, berechnet dessen `bid` für heute und die Nachbartage. Fremde ohne `appKey` sehen nur täglich wechselnde Zufallswerte. Wirkt nur, wenn der `appKey` geheim ist. |
| M7 | **pkarr verschlüsselt**: Der TXT-Eintrag (Ticket) wird mit einem aus `appKey` und Peer-ID abgeleiteten Schlüssel verschlüsselt (ChaCha20-Poly1305). Sichtbar bleibt nur, *dass* dieser Public-Key Records veröffentlicht. In Stufe 2 ist pkarr ausgeschaltet. |
| M8 | **Keine internen Adressen in Records**: Adress-Records, die über `$lookup` oder pkarr verteilt werden, enthalten nur öffentliche und Relay-Adressen. LAN-Adressen (RFC 1918, ULA, Link-local) gibt es nur über mDNS. |
| M9 | **Einheitliches Scheitern**: Ein Handshake, der aus irgendeinem Grund scheitert (falscher `appKey`, falsche Peer-ID, ungültiger Schlüssel), endet immer gleich: Verbindung ohne Antwort schließen, nach einer zufälligen Wartezeit (0–1 s). So kann niemand testen, welche Peer-ID hinter einer Adresse steckt, ohne den `appKey` zu kennen. |
| M10 | **Getrennte Identitäten und sparsame Logs**: Ein Knoten SOLL pro Netz (`appKey`) einen eigenen Schlüssel verwenden, damit er nicht über Netze hinweg verfolgt werden kann. Das Audit-Log enthält keine Inhalte von Argumenten und wird standardmäßig nach 30 Tagen gelöscht. |

#### Was auch mit Stufe 2 bleibt

- **Wer mit wem auf IP-Ebene**: Das verbirgt nur ein Weg über Relays bzw. ein
  Anonymisierungsnetz (z. B. Tor, Multiaddr `/onion3`). Das ist ein Kandidat für Phase 7
  und nicht Teil von v2.0.
- **Identität des Responders**: Wer seine Adresse kennt, kennt ihn praktisch. Das ist
  die Folge von Discovery über Peer-IDs.
- **Relays** (Phase 7) sehen, wer mit wem verbunden ist, aber keine Inhalte.

#### Einordnung in die Phasen

| Was | Phase |
|---|---|
| M1 (`PAD`-Frame), M5 (Aushandlung), M9 | Phase 1 (Wire-Format und Handshake) |
| M2, M3 (Stufe 1) | Phase 2, zusammen mit der Bündelung |
| M4 (Stufe 2) | neue **Phase 2b** nach Phase 2 |
| M6, M7, M8 | Phase 4 (Discovery) |
| M10 | Phase 3 (Audit-Log) bzw. Doku |
| Tarnung | Phase 5 (WebSocket über TLS) |

Tests: Für jede Stufe misst der Byte-Zähler aus A.4, dass Nachrichten verschiedener
Methoden gleich groß (Stufe 1) bzw. Größe und Takt konstant sind (Stufe 2), auch im
Leerlauf und bei Bursts.

### 8.9 Q3 vorgezogen: Post-Quanten-Authentisierung der Peers – ✅ übernommen in SPEC 0.5 (Abschnitte 1, 4.1, 8.11)

Entscheidung vom 2026-12-20: Stufe 3 wird **nicht** auf v3 verschoben, sondern jetzt
eingeplant. Weil sich dadurch das Format der Peer-ID und der Handshake ändern, muss das
**vor den Testvektoren von Phase 1** feststehen.

#### Varianten

| Variante | Handshake warm | Bewertung |
|---|---|---|
| Heute (0.4, `pq`): nur Vertraulichkeit hybrid | 2502 Byte | Authentisierung nur klassisch |
| **a) Authentisierung über statische ML-KEM-Schlüssel** (wie KEMTLS bzw. PQNoise) | **4720 Byte** | gleiche Bausteine wie 4.1, keine PQ-Signaturen bei Peers nötig, schnell |
| b) ML-DSA-44-Signatur über den Handshake-Hash, beide Seiten | 7381 Byte | zusätzlich ML-DSA in allen drei Sprachen, Signieren ist langsamer |
| b') dasselbe mit ML-DSA-65 | 9159 Byte | wie b |
| c) auf die KEM-Handshakes von `flynn/noise` warten | – | noch nicht veröffentlicht, kein JS, Hybrid nur mit P-384/P-521 |

**Empfehlung: a).** Sie erweitert den Mechanismus aus SPEC 4.1 nur um zwei statische
KEM-Schlüssel.

#### Entwurf

**Schlüssel**
- Aus dem einen 32-Byte-Seed wird zusätzlich ein statisches ML-KEM-768-Schlüsselpaar
  abgeleitet: `(d ‖ z) = HKDF(seed, "alligator/2 mlkem", 64 Byte)`, dann
  `KeyGen_internal(d, z)` nach FIPS 203. Es bleibt bei **einem** Geheimnis pro Knoten.
  In allen drei Sprachen gibt es dafür die deterministische Schlüsselerzeugung (Go
  `mlkem.NewDecapsulationKey768(seed)`, JS `ml_kem768.keygen(seed)`, Rust `ml-kem` mit
  deterministischer Erzeugung; zu prüfen).
- ML-KEM ist gegen gewählte Chiffretexte sicher (IND-CCA2). Einen statischen Schlüssel
  dauerhaft wiederzuverwenden ist deshalb in Ordnung.

**Peer-ID im Profil `pq`** (68 Byte; das varint-Präfix von `0x300001` hat 4 Byte)
```
peer-id = varint(Multicodec „ed25519+mlkem768“, Private-Use-Code 0x300001, 4 Byte)
          ‖ Ed25519-Public-Key (32)
          ‖ BLAKE2s-256(ML-KEM-Encapsulation-Key) (32)
```
- Der Ed25519-Teil bleibt direkt enthalten. IK funktioniert damit wie bisher, und
  Adress-Records lassen sich ohne weiteren Schlüssel prüfen.
- Der Hash bindet den ML-KEM-Schlüssel an die ID. Einen untergeschobenen Schlüssel
  erkennt jeder sofort.
- Textform: 110 Zeichen. Damit ist die ID **kein DNS-Label mehr** (≤ 63 Zeichen). Das
  schadet nicht: pkarr verwendet den Ed25519-Schlüssel und mDNS die verdeckte ID (M6).
- Im Profil `classic` bleibt die 34-Byte-ID.
- **Keine Registrierung** (entschieden vom Nutzer 2026-12-23): `0x300001` (Peer-ID),
  `0x300002` (Root-ID) und `0x300003` (`alg-relay`) bleiben dauerhaft im Private-Use-Bereich,
  den die Tabelle nie vergibt. Alligator-Knoten sprechen nur miteinander und prüfen das Präfix
  selbst; eine Registrierung brächte nur, dass fremde Multiformats-Werkzeuge die IDs erkennen.

**Handshake** (erweitert SPEC 4.1)
```
HELLO_I = [features, peer-id, manifest-hash, [* token-ref],
           kem-ek,                 ; ephemer, 1184 Byte (wie 4.1, für Forward Secrecy)
           kem-ct-r / null,        ; Encaps an den statischen Schlüssel des Responders, 1088 Byte
           static-ek-i / null]     ; eigener statischer Schlüssel, nur beim ersten Kontakt
HELLO_R = [features, manifest-hash, [* token-ref],
           kem-ct,                 ; Antwort auf kem-ek, 1088 Byte
           kem-ct-i / null,        ; Encaps an den statischen Schlüssel des Initiators
           static-ek-r / null]     ; nur wenn der Initiator ihn nicht hatte

(k1', k2') = HKDF(h, "alligator/2 pq" ‖ k1 ‖ k2 ‖ ss-e ‖ ss-r ‖ ss-i, 2)
```
- **Den Responder** kann nur authentisieren, wer `ss-r` kennt, also den statischen
  Schlüssel des Responders hat. Ohne ihn hat ein Angreifer die Transport-Schlüssel nicht.
  Alles, was der Initiator sendet, kann nur der echte Responder lesen. Jede Nachricht,
  die sich entschlüsseln lässt, stammt vom echten Responder.
- **Der Initiator** ist für den Responder über `ss-i` authentisiert, sobald dessen erste
  Transport-Nachricht gültig ist. Genau dann darf der Responder nach SPEC 4 ohnehin erst
  reagieren. Es kommt also **kein zusätzlicher Round Trip** dazu.
- **Hybrid**: Ein Angreifer muss X25519 (Noise) *und* ML-KEM brechen. `ss-e` sorgt
  für Forward Secrecy, auch gegen Quantencomputer.
- **Schlüssel unbekannt**: Statische `ek`s werden nach Peer-ID gecacht (geprüft gegen den
  Hash in der ID).
  - Fehlt dem Initiator der Schlüssel des Responders, sendet er `kem-ct-r = null`. Der
    Responder antwortet mit `static-ek-r`, und beide schließen die Verbindung. Der
    Initiator prüft den Schlüssel, speichert ihn und baut neu auf. Über diese erste
    Verbindung laufen **keine Aufrufe**.
  - Fehlt dem Responder der Schlüssel des Initiators, antwortet er mit
    `kem-ct-i = null`, und der Initiator baut mit `static-ek-i` neu auf.
  - Adress-Records und Tickets KÖNNEN den statischen Schlüssel mitführen, dann entfällt
    der zusätzliche Aufbau.

**Kosten in Byte**

| Fall | Profil `classic` | `pq` (0.4) | `pq` mit PQ-Authentisierung |
|---|---|---|---|
| Warm (Schlüssel gecacht), Normalfall | 222 | 2502 | **4720** |
| Erster Kontakt, Schlüssel des Responders aus Record oder Ticket | 222 | 2502 | 5906 |
| Erster Kontakt ohne Schlüssel (Abruf + Neuaufbau, 2 RTT mehr) | 222 | 2502 | 9632 |
| Aufrufe, Leerlauf | gleich | gleich | gleich |

Ein Aufruf kostet weiter 26/24 Byte (bzw. 82 Byte mit Metadaten-Stufe 1), der Leerlauf 0.
Die Mehrkosten fallen nur beim Verbindungsaufbau an.

#### Q2 muss mitkommen

Mit Q3 allein wäre ein Quantenangreifer nicht aufgehalten. Er würde nicht mehr den
Handshake angreifen, sondern den **Ed25519-Root**: mit einem gefälschten Token für die
eigene, korrekt PQ-authentisierte Peer-ID. Die Kette ist nur so stark wie ihr
schwächstes Glied. Deshalb schlage ich vor, **Q2 (hybride Roots) gleich mitzuziehen**:

- Ein Root hat zusätzlich einen ML-DSA-65-Schlüssel (öffentlich 1952 Byte). Er steht
  in der Root-Liste jedes Knotens.
- **PQ-Siegel**: ML-DSA-65-Signatur des Roots über
  Root-ID ‖ Signatur des Authority-Blocks, Kontext `"alligator/2 seal"`,
  3309 Byte. (In der SPEC über die Signatur statt über die Block-Bytes, weil die
  Signatur ein festes Feld ist und nicht von der Serialisierung abhängt.) `$token` liefert `[token-bytes, siegel]`. Ein Authorizer mit hybridem
  Root verlangt das Siegel.
- Kosten: einmal pro Token und Knoten, danach im Cache. Im Handshake: **0 Byte**.
- Attenuation-Blöcke brauchen kein Siegel, weil sie nur einschränken können.
- Widerrufe bekommen eine zweite Signatur mit ML-DSA-65 (COSE_Sign mit zwei
  Signaturen).
- Adress-Records bleiben bei Ed25519: Ein gefälschter Record kann nur auf eine falsche
  Adresse lenken. Dort scheitert dann die PQ-Authentisierung. Das ist DoS, kein Einbruch.
- Bibliotheken: JS `@noble/post-quantum` (`ml_dsa65`), Rust `ml-dsa`, Go
  Standardbibliothek oder `circl` (zu prüfen). YubiKeys können ML-DSA nicht. Der
  PQ-Root-Schlüssel liegt deshalb verschlüsselt offline oder in einem HSM mit ML-DSA.

#### Auswirkungen auf die Phasen

- **Phase 1** verwendet von Anfang an die 68-Byte-Peer-ID (im Profil `classic` die 34-Byte-ID).
  Die Vektoren für die Identität enthalten den abgeleiteten ML-KEM-Schlüssel.
- **Phase 1b** umfasst `pq` mit PQ-Authentisierung: die drei KEM-Austausche, Cache der
  statischen Schlüssel, die beiden Abläufe für unbekannte Schlüssel, Vektoren für warm
  und kalt.
- **Phase 3** umfasst Q2: Siegel ausstellen (CLI) und prüfen, hybride Root-Liste,
  Widerrufe mit zwei Signaturen.
- Die Abnahme von 1b misst 4720 Byte (warm), 5906 Byte und 9632 Byte (kalt).

---

## 9. alligator-admin – ✅ übernommen in SPEC 0.6 (Abschnitte 7.2 und 11)

Alligator v2 braucht ein Werkzeug für die Menschen, die ein Netz betreiben. Es wird neu
geschrieben; die bisherigen Projekte bleiben unangetastet.

### 9.1 Was es bisher gab

Es gibt vier Vorgänger, alle für Alligator 1.x:

| Projekt | Stand | Technik |
|---|---|---|
| Admin-App 1 | 2017–2019 | Electron |
| Admin-App 2 | 2019 | NW.js, lit-element |
| Admin-App 3 | 2020–2021 | Electron, Webpack |
| Admin-App 4 | 2021, v0.1.4 | React-Web-App über `shs+ws` und das RPC von 1.x |

Die letzte Version hatte drei Ansichten:
- **Functions**: jede Methode eines Knotens aufrufen, mit Formularen, die aus dem
  Eingabe-Schema der Methode erzeugt wurden (superstruct), auch Streams.
- **Identities**: Identitäten mit Namen, Gruppen und Metadaten pflegen
  (`identities.ls/put/remove`, live).
- **Groups**: Gruppen pflegen (`groups.ls/put/remove`).

Zugang: Die Admin-App zeigte ihre ID; auf dem Server wurde sie mit
`alligator friends.put <id>` freigeschaltet.

### 9.2 Was sich mit Alligator v2 ändert

In 1.x wurden Identitäten und Gruppen auf alle Knoten repliziert. In v2 gibt es das
nicht mehr: **Rechte stecken in Tokens**, die ein Root ausstellt. Jeder Knoten prüft sie
lokal. Der Admin bekommt damit neue Hauptaufgaben:

| Aufgabe | Wo in der SPEC | bisher |
|---|---|---|
| Root-Schlüssel erzeugen und sicher aufbewahren (Ed25519 + ML-DSA-65) | 1, 8.11 | – |
| Tokens ausstellen: Holder, Gruppen, Rechte, Ablauf; mit PQ-Siegel | 8.3–8.6, 8.11 | Identities, Groups |
| Tokens einschränken (Attenuation) und weitergeben (Datei, Text, QR) | 8.6 | – |
| Tokens widerrufen und den Widerruf ins Netz bringen | 8.8 | Identities löschen |
| Knoten einrichten: Root-Liste, Gruppenrechte, Profil, Metadaten-Stufe (Friends entfallen seit 0.7) | 8.1, 8.4, 8.10, 5.3 | `friends.put` |
| Methoden eines Knotens aufrufen (generische Formulare) | 6, 7 | Functions |
| Knoten beobachten: Verbindungen, abgelehnte Aufrufe, Grenzen | 9.2, 9.3 | – |

### 9.3 Vorschlag: ein Programm, Befehlszeile plus lokale Oberfläche

```
alligator-admin            (Node.js, nutzt die JS-Implementierung von Alligator v2)
├── Befehlszeile           für Skripte und für den Offline-Rechner des Roots
└── alligator-admin ui     startet die Oberfläche auf http://127.0.0.1:<port>
                           im Browser; Schlüssel bleiben im Node-Prozess
```

Warum so:
- **Schlüssel nie im Browser.** Die Oberfläche ist nur Anzeige; signiert wird im
  lokalen Prozess. Die alte Web-App hätte Root-Schlüssel im Browser halten müssen.
- **Keine Desktop-Hülle** wie Electron oder NW.js, die gepflegt werden muss.
- **Offline-Root**: Dieselbe Befehlszeile läuft auf einem Rechner ohne Netz. Tokens,
  Siegel und Widerrufe werden dort signiert und als Datei hinübergetragen.
- **Eine Sprache**: TypeScript ohne Build-Schritt, wie die Alligator-v2-Implementierung; Biscuit über `biscuit-wasm`,
  ML-DSA über `@noble/post-quantum`.

Der Admin ist selbst ein Peer mit eigener Identität. Er verbindet sich mit Knoten wie
jeder andere und braucht dafür ein Token mit `right_prefix("admin.")`, das ihm der Root
ausstellt.

**Befehle (Entwurf)**

```
alligator-admin root init [--pq]              Root-Schlüssel erzeugen (verschlüsselte Datei)
alligator-admin root show                     Root-ID anzeigen

alligator-admin token issue <peer-id> --group admins --right echo --expires 90d
alligator-admin token show <datei>            Inhalt, Ablauf, Siegel prüfen
alligator-admin token attenuate <datei> --only echo --expires 1d
alligator-admin token revoke <datei|revocation-id>
alligator-admin trust <peer-id> [--expires 90d]   Vollzugriff für eigene Geräte: Token mit
                                              right_prefix("") vom eigenen Root, beim
                                              Holder hinterlegt (ersetzt friends.put)

alligator-admin ticket create [node.json] [--addr ma]… [--static-ek] [--qr [--light]]
                                              Ticket alg1… eines Knotens (4.4, ohne --addr die
                                              Listen-Adressen außer 0.0.0.0/::)
alligator-admin ticket show <ticket|datei> [--qr]   prüfen, anzeigen, als QR-Code

alligator-admin node connect <ticket|peer-id>
alligator-admin node status | peers | log
alligator-admin node roots ls|add|remove
alligator-admin node groups ls|set|remove
alligator-admin node tokens put <datei>       Token beim Holder hinterlegen
alligator-admin node call <methode> [args…]   beliebige Methode aufrufen

alligator-admin ui                            Oberfläche starten
```

**Oberfläche** (Ansichten): Netz und Roots · Peers und Tokens (ersetzt Identities) ·
Gruppen · Knoten (Status, Verbindungen, Log) · Methoden (ersetzt Functions) · Widerrufe.

### 9.3b Oberfläche aus Erweiterungen, Shell und Docks (Vorschlag)

Die Oberfläche hat diesen Aufbau: ein **Service-Container**, eine **Shell** mit Docks und
Workspaces, und jede Ansicht ist eine **Erweiterung** (Extension).

**Technik**: React 19, Fluent UI v9, Monaco (lazy) für Token-Datalog,
Konfiguration und Argumente, eigene `createStore`/`useStore` statt Redux, kein Router.

**Ausnahme vom Build-Schritt**: JSX und die Browser-Pakete brauchen einen Bundler. Die
Oberfläche wird deshalb mit Vite gebaut. **Seit 0.53** (Abschnitt 59)
läuft sie als Desktop-App mit **Tauri**: Der Rust-Teil der App bindet die
Rust-Bibliothek ein (Schlüssel, Tokens, Tickets, Admin-Client, `run_node`), die
React-Oberfläche ruft nur Tauri-Befehle auf und hält nie Schlüssel. Ursprünglich
(bis 0.52) war ein Node-Prozess mit WebSocket zur Oberfläche geplant.

**Aufbau**

```
ui/                 Tauri-App (Stand 0.53; vorher admin/ mit cli/ und ui/)
  src-tauri/        Rust: Tauri-Befehle über der Bibliothek `alligator`
  src/
    core/           service-container, store, identities
    shell/          Docks, Panels, Toolbars, Workspaces
    services/       Verbindung, Netz, Auswahl, Befehle, Einstellungen, Meldungen
    extensions/     eine Datei oder ein Ordner pro Ansicht
```

**Dienste** (per `defineService`, Kennungen in `core/identities.ts`):

| Dienst | Aufgabe |
|---|---|
| Shell, Commands, Settings, Notifications | allgemeine Dienste der Shell |
| Connection | Tauri-Befehle an den Rust-Teil der App (seit 0.53; vorher WebSocket zum lokalen Node-Prozess); die Oberfläche spricht nie direkt mit dem Netz |
| Network | Knoten, Peers, Status, Log über `admin.*`; Daten als `Store`s |
| Selection | gewählter Knoten, Peer, Token |

**Eingebaute Erweiterungen** (jede abschaltbar, wie `excludeBuiltIns`):
Netz und Roots · Peers und Tokens · Gruppen · Knoten (Status, Verbindungen, Log) ·
Methoden (Aufruf mit Formularen aus den Schemas von `$describe`) · Widerrufe ·
Verbindungen und Last (13) · Datenschutz (Auskunft, Löschung, Verzeichnis; 14).

**Workspaces**: „Netz“ und „Methoden“ als Layout-Workspaces.

**Eigene Erweiterungen** kommen über die Liste `services` oder
`container.addServices(...)`, z. B. Ansichten für die Methoden eines bestimmten Netzes.

**Regeln**
- **Keine Schlüssel im Browser.** Erweiterungen sehen nur Dienste. Alles, was signiert
  (Tokens, Widerrufe, Siegel), ist ein Befehl im lokalen Prozess.
- **Ein Befehl, zwei Wege**: Jeder Befehl der Oberfläche ist auch ein Befehl der
  Befehlszeile.
- **Stil** wie überall: Factory-Funktionen, `Store`s, keine Klassen; Dienste werden ohne
  Browser getestet (`*.test.ts`).

**Offen**: Die Teile aus `core/` und `shell/` zuerst kopieren und anpassen. Ein
gemeinsames Paket für die Shell lohnt sich erst, wenn beide sich bewährt haben.

### 9.4 Was dafür in die SPEC muss

1. **Admin-API**: einheitliche Anwendungsmethoden zur Verwaltung, die jede
   Knoten-Implementierung (JS, Go, Rust) anbietet:

   | Methode | kind | Zweck |
   |---|---|---|
   | `admin.status` | 0 | Version, Profil, Metadaten-Stufe, Peer-ID, Laufzeit |
   | `admin.peers` | 2 | offene Verbindungen (Stream, live) |
   | `admin.log` | 2 | Audit-Log (9.3), live |
   | `admin.roots.ls/add/remove` | 0 | Root-Liste |
   | `admin.groups.ls/set/remove` | 0 | Gruppe → Methoden bzw. Präfixe (8.4) |
   | `admin.tokens.ls/put/remove` | 0 | eigene Tokens des Knotens (als Holder) |
   | `admin.revocations.put` | 0 | signierten Widerruf einspeisen; der Knoten verteilt ihn weiter |
   | `admin.config.get/set` | 0 | Grenzen, Modus, Metadaten-Stufe |

   **Schutz**: `admin.roots.*` entscheidet, wer überhaupt Rechte
   bekommen kann. Wer sie ändern darf, übernimmt den Knoten. Deshalb sind sie
   standardmäßig **nur lokal** erreichbar (Unix-Socket bzw. Named Pipe). Über das Netz
   nur, wenn das auf dem Knoten ausdrücklich eingeschaltet ist, und dann nur mit einem
   Token, das genau dieses Recht nennt (nicht über `right_prefix("")`).

2. **Argument-Schemas in `$describe`**: Für die generischen Formulare (bisher
   Functions) braucht der Admin das Schema der Argumente. SPEC 9.3 verlangt solche
   Schemas schon in den Bibliotheken; `$describe` liefert sie zusätzlich aus:
   `{? "desc", ? "usage", ? "args": schema, ? "item": schema, ? "result": schema}`.
   Format: eine kleine CBOR-Beschreibung (Typen `tstr`, `bstr`, `int`, `uint`, `bool`,
   `array`, `map`, optional, Längen- und Wertgrenzen), keine vollständige CDDL.

3. **Datei- und Textformat für Tokens**: `"alt1" ‖ base32(CBOR [token-bytes, siegel,
   root-pq-key])`, damit Tokens per Datei, Chat oder QR-Code zum Holder kommen.

4. **Schlüsseldatei des Roots**: Seed(s) verschlüsselt mit Passphrase (Argon2id +
   XChaCha20-Poly1305). Optional liegt der Ed25519-Teil auf einem YubiKey; der
   ML-DSA-Teil bleibt in der Datei.

### 9.5 Workflows: Funktionen im Graph verbinden und als neue Funktion anbieten – verworfen

**Status:** verworfen, Entscheidung des Nutzers vom 2026-12-23. Vor SPEC 0.119 stand der Entwurf dort als
Abschnitt 12 (optional), seit 0.119 nicht mehr. Umgesetzt war nichts. Der Text unten bleibt, falls
die Frage wiederkommt.

**Gründe:** (1) Der Entwurf verbindet Methoden ohne Code zu einem Graph. Diesen Code schreibt heute eine
KI schnell als normale Methode in einem Service; dort lässt er sich testen und liegt in Git. (2) Wo sich
ein Ablauf eher lohnt, kann ihn der Entwurf nicht: viele Geräte (IoT), die oft offline sind, z. B. ein
Firmware-Update auf 200 Geräte verteilen, auf jedes warten, prüfen, bei Fehlern zurückrollen. Ein Lauf
endet mit dem Aufruf, höchstens 60 s, und übersteht keinen Neustart.
**Stattdessen:** Der Ablauf ist Code in einem Service, der sich seinen Stand selbst merkt (Datei oder
Datenbank). Kommt die Frage wieder, dann mit gespeichertem Zustand, Warten auf ein Gerät und
Wiederholen je Gerät von Anfang an.

**Geht das? Ja, und ohne Änderung am Wire-Protokoll.** Ein Workflow („Flow“) ist für
seine Aufrufer eine ganz normale Methode. Ein Knoten mit Flow-Engine (der **Flow-Host**)
führt sie aus, indem er selbst die Methoden anderer Knoten aufruft.

```
Aufrufer ──CALL flow.bestellung──▶ Flow-Host ──CALL lager.reservieren──▶ Knoten A
                                      │      ──CALL preis.berechnen───▶ Knoten B
                                      │      ──CALL mail.senden───────▶ Knoten C
         ◀──────DONE (Ergebnis)───────┘
```

#### Ablauf für den Admin

1. **Katalog**: Der Admin sammelt von allen erreichbaren Knoten Manifest und
   `$describe` (mit Argument-Schemas, 9.4 Punkt 2). Das ergibt die Liste aller
   Funktionen im Netz, durchsuchbar nach Name, Knoten und Typ.
2. **Graph zeichnen**: Funktionen aus dem Katalog auf die Fläche ziehen, Ausgänge mit
   Eingängen verbinden. Die Schemas zeigen sofort, ob die Typen passen.
3. **Daten zuordnen**: Für jeden Eingang eine Zuordnung, z. B.
   `args.kunde.id` oder `steps.preis.result.total * 1.081`.
4. **Testlauf** mit Beispieldaten: Der Editor zeigt das Ergebnis jedes Schritts.
5. **Bereitstellen**: Der Admin sendet den Flow mit `admin.flows.put` an einen
   Flow-Host. Dort erscheint er als neue Methode, z. B. `flow.bestellung`, mit eigenem
   Schema, Beschreibung und `kind`.
6. **Beobachten**: Aufrufe, Fehler und Laufzeiten pro Flow und pro Schritt.

#### Flow-Dokument (Entwurf)

CBOR, deterministisch codiert; der Hash ist die Version.

```
flow = {
  name:   "bestellung",              ; wird zu flow.bestellung
  kind:   0..3,                      ; wie jede Methode (Streams möglich)
  args:   schema, result: schema,    ; für Manifest und $describe
  desc:   tstr,
  steps:  { * step-id => step },
  result: ausdruck                   ; was der Flow zurückgibt
}
step = { call: [peer-id / [* peer-id], methode], args: ausdruck,
         ? if: ausdruck, ? each: ausdruck,            ; Bedingung, Schleife über Liste/Stream
         ? timeout: ms, ? retry: uint, ? fallback: ausdruck }
```

- Abhängigkeiten ergeben sich aus den Ausdrücken (`steps.x` → `x` muss vorher fertig
  sein). Unabhängige Schritte laufen **parallel**. Zyklen sind verboten.
- Mehrere `peer-id`s je Schritt: werden der Reihe nach versucht (Ausfallsicherheit).
- **Ausdruckssprache: CEL** (Common Expression Language). Sie ist absichtlich nicht
  Turing-vollständig, hat eine Kostengrenze, läuft in einer Sandbox und ist in allen
  drei Sprachen verfügbar (Go `cel-go`, Rust `cel-interpreter`, JS `cel-js`; zu
  prüfen). JavaScript als Ausdruckssprache wäre unsicher und nicht portabel.
- Fehler: Ein Schritt ohne `fallback` bricht den Flow mit `ERROR` ab. Die Meldung nennt
  den Schritt. Bricht der Aufrufer ab (`499`), bricht die Engine alle laufenden
  Teilaufrufe ebenfalls mit `499` ab.

#### Rechte – der wichtigste Punkt

- **Den Flow aufrufen** braucht ein normales Recht beim Flow-Host, z. B.
  `right("flow.bestellung")`.
- **Der Flow selbst** ruft die Funktionen mit der Identität des Flow-Hosts auf. Der
  Host braucht dafür ein Token mit genau diesen Rechten. Der Admin berechnet die Liste
  aus dem Graphen und stellt dem Host beim Bereitstellen ein passendes Token aus
  (nicht mehr Rechte als nötig).
- **Folge**: Wer `flow.bestellung` aufrufen darf, kann damit indirekt
  `lager.reservieren` auslösen, aber nur so, wie der Flow es vorgibt (wie eine
  gespeicherte Prozedur). Das ist gewollt. Der Editor zeigt beim Bereitstellen an,
  welche Rechte der Flow damit weitergibt.
- Im Namen des ursprünglichen Aufrufers weiterzurufen, ginge nur mit
  Third-Party-Blöcken von Biscuit (ab Datalog v3.2). Die sind in v2.0 bewusst nicht
  erlaubt (SPEC 8.2), deshalb kommt das später. Bis dahin schreibt der Flow-Host ins
  Log, welcher Aufrufer welchen Lauf ausgelöst hat.
- `admin.flows.put/remove` sind Admin-Rechte wie `admin.groups.*`.

#### Grenzen pro Lauf (Empfehlungen)

100 Schritte · 60 s Laufzeit · 16 parallele Teilaufrufe · 8 MB Zwischendaten ·
Kostengrenze für CEL. Überschreitung: `ERROR 500` mit Hinweis.

#### Nicht in der ersten Version

- **Langlaufende Workflows** (warten auf Tage, Zustand übersteht Neustarts): v1 läuft
  nur so lange wie der Aufruf. Später mit gespeichertem Zustand möglich.
- **Auslöser** wie Zeitplan oder Ereignis: später (ein Flow-Host kann einen Flow per
  Zeitplan selbst aufrufen).
- **Eigener Code** in Schritten (z. B. WASM): später.

#### Editor in der Oberfläche

Graph-Bibliothek im Browser, Kandidaten (zu prüfen): **Drawflow** (reines JS, MIT,
ohne Build-Schritt, passt zur Oberfläche ohne Framework), Rete.js v2, LiteGraph.js.
React Flow (xyflow) ist am ausgereiftesten, braucht aber React und einen Build-Schritt.
Der Flow wird immer als Dokument gespeichert, nicht als Zeichnung. Die Positionen der
Kästen stehen in einem eigenen Feld, das nicht zum Hash gehört.

#### Was dazukommt

- SPEC: `admin.flows.ls/put/remove` und `admin.flows.runs` (Stream mit Läufen) in der
  Admin-API; Flow-Format und Grenzen als neuer Anhang. Das Wire-Protokoll bleibt
  unverändert.
- Flow-Engine als Bibliothek, zuerst in JS. Weil Format und CEL überall gleich sind,
  können Go und Rust sie später ebenfalls anbieten.

### 9.6 Einordnung in die Phasen

- **Phase 3** (Biscuit): `root init`, `token issue/show/attenuate/revoke` als
  Befehlszeile. Ohne sie lassen sich die Tokens für die Tests von Phase 3 gar nicht
  bequem erzeugen.
- **Neue Phase 3b**: Admin-API in allen drei Knoten-Implementierungen,
  `node …`-Befehle, Schemas in `$describe`; Interop: der Admin (JS) gegen Knoten in
  JS, Go und Rust.
- **Phase 3c (verworfen, 9.5)**: Flow-Engine (JS), Flow-Format, `admin.flows.*`, Flows als
  Datei mit der Befehlszeile bereitstellen (`alligator-admin flow deploy <datei>`).
- **Phase 5** (seit 0.53 als Tauri-App, Abschnitt 59): Oberfläche `alligator ui` nach dem Vorbild der
  Shell (9.3b) mit den eingebauten Erweiterungen; Flows mit Graph-Editor, Katalog,
  Testlauf und Beobachtung als eigene Erweiterung (verworfen, 9.5).

**Abnahme**: Mit einem frischen Root und drei frischen Knoten (JS, Go, Rust) lässt
sich nur mit `alligator-admin` ein Netz einrichten, ein Token ausstellen, ein Aufruf
erlauben, das Token widerrufen und der Aufruf danach mit `403` ablehnen. Für 3c: ein
Flow, der Funktionen auf allen drei Knoten verbindet, läuft als neue Methode und
liefert das erwartete Ergebnis; ohne Recht auf den Flow gibt es `403`.

**Ort**: Vorschlag `alligator/admin/` im Monorepo (Paketname `alligator-admin`), neben `core/` (früher geplant: neben `js/`, `go/`,
`rust/`). Die alte Admin-App von 1.x bleibt, wie sie ist.

---

## 10. Verbindungen: automatischer Aufbau, NAT-Traversal, Lastverteilung – ✅ übernommen in SPEC 0.8 (Abschnitt 13)

In der SPEC zusätzlich: Lastverteilung auch für Streams und `notify` sowie Meldung der
freien Leistung (CPU, Arbeitsspeicher, Bandbreite) mit `node.load.get`/`node.load.watch` und
Auswahl nach erwarteter Wartezeit (SPEC 13.5).

Entscheidung vom 2026-12-20: **kein libp2p.** Alles in diesem Abschnitt sind eigene
Bausteine von Alligator v2. Sie setzen auf dem bestehenden Protokoll auf (Aufrufe, Streams,
Tokens, Adress-Records) und brauchen keine neuen Frame-Typen.

```
Anwendung:  node.call(peer-id, "methode", args)        ein bestimmter Peer
            node.call("methode", args)                  irgendein Anbieter (Lastverteilung)
                │
Verbindungsmanager: Adressen finden → wählen → aufbauen → halten → neu aufbauen
                │
   LAN (mDNS) · direkt · Port-Mapping · Hole Punching · Relay
```

### 10.1 Verbindungsmanager: automatisch verbinden und neu verbinden

Die Anwendung nennt nur eine Peer-ID (oder einen Methodennamen, 10.5). Den Rest macht
der Verbindungsmanager jeder Implementierung:

1. **Bestehende Verbindung** zu dieser Peer-ID? Dann diese.
2. **Adressen sammeln** in der Reihenfolge aus SPEC 2: Cache der Adress-Records, mDNS,
   pkarr, `$lookup`.
3. **Parallel wählen** wie „Happy Eyeballs“ (RFC 8305): LAN-Adressen zuerst, dann
   direkte öffentliche Adressen, je 250 ms versetzt. Der erste erfolgreiche Handshake
   gewinnt, die übrigen Versuche werden abgebrochen.
4. Klappt nichts direkt: **über ein Relay** (10.3) verbinden und dort **Hole
   Punching** (10.4) versuchen. Gelingt es, wechseln neue Aufrufe auf die direkte
   Verbindung; die Relay-Verbindung schließt, sobald sie leer ist (SPEC 5.2).

**Neu verbinden**
- Bricht eine Verbindung ab, bekommen offene Aufrufe lokal `502` (SPEC 5.1). Der Manager
  baut die Verbindung neu auf, sobald sie wieder gebraucht wird.
- Wartezeit zwischen Versuchen wächst exponentiell: 1 s, 2 s, 4 s … höchstens 5 min,
  jeweils ±20 % Zufall, damit nicht alle Knoten gleichzeitig wählen. Nach einem Erfolg
  beginnt sie wieder bei 1 s.
- **Aufrufe werden nicht automatisch wiederholt**, weil unklar ist, ob der Aufgerufene
  sie schon ausgeführt hat. Ausnahme: Methoden, die in `$describe` als
  `"idempotent": true` markiert sind (mehrfach ausführen schadet nicht).
- Ändert sich die eigene Adresse (anderes WLAN, neue IP), veröffentlicht der Knoten einen
  neuen Adress-Record, prüft seine Erreichbarkeit neu (10.2) und baut dauerhafte
  Verbindungen neu auf.

**Dauerhafte Verbindungen**
- In der Konfiguration lassen sich Peers als **dauerhaft** markieren, z. B. das eigene
  Relay, der Admin oder wichtige Gegenstellen. Zu ihnen hält der Manager die Verbindung
  offen und baut sie nach einem Abbruch sofort (mit Wartezeit) neu auf.
- Alle anderen Verbindungen entstehen bei Bedarf und schließen nach dem Idle-Timeout
  (SPEC 9.2: 5 min ohne offene Aufrufe). Der Leerlauf bleibt bei 0 Byte.
- Grenzen: höchstens 8 gleichzeitige Verbindungsversuche, pro Ziel-IP 10 pro Minute
  (SPEC 9.2).

**API-Skizze**
```js
const node = await createNode({ seed, appKey, dauerhaft: [relayId, adminId] })
const r = await node.call(peerId, 'echo', ['hi'])     // verbindet bei Bedarf selbst
node.on('peer', (id, zustand) => …)                    // verbunden / getrennt / über Relay
```

### 10.2 Erreichbarkeit prüfen (wie AutoNAT)

Ein Knoten muss wissen, ob andere ihn direkt erreichen. Sonst veröffentlicht er
Adressen, die nicht funktionieren.

1. **Port-Mapping** zuerst: Der Knoten bittet den Router per UPnP-IGD, NAT-PMP oder PCP
   um eine Portfreigabe. Bei vielen Heimroutern genügt das schon.
2. **Beobachtete Adresse**: `nat.observed` liefert dem Aufrufer die Adresse, von der
   seine Verbindung kommt. So erfährt ein Knoten seine öffentliche IP und seinen
   öffentlichen Port.
3. **Rückruf-Test**: `nat.dialback [multiaddr]` bittet einen anderen Knoten, diese
   Adresse anzuwählen und einen Handshake auf die Peer-ID des Aufrufers zu versuchen.
   Ergebnis: `true` oder `false`.
   - Der Helfer wählt **nur die IP, von der der Aufruf kommt**. Sonst ließe sich die
     Methode missbrauchen, um fremde Rechner anwählen zu lassen.
   - Höchstens 1 Test pro Minute und Aufrufer.
4. Der Knoten fragt mindestens 3 verschiedene Helfer. Die Mehrheit entscheidet:
   **öffentlich** (direkte Adressen veröffentlichen), **privat** (Relay reservieren,
   Relay-Adresse veröffentlichen) oder **unbekannt** (beides).

`nat.*` darf jeder zugelassene Peer aufrufen, ohne eigenes Recht.

### 10.3 Relay

Ein öffentlich erreichbarer Knoten kann als **Relay** dienen, wenn das in seiner
Konfiguration eingeschaltet ist. Ein Knoten hinter NAT hält eine dauerhafte Verbindung
zu einem oder zwei Relays.

| Methode | kind | Zweck |
|---|---|---|
| `relay.reserve` | 2 | Platz reservieren. Der Aufruf bleibt offen; das Relay meldet als Items eingehende Verbindungswünsche `{conn-id, von: peer-id}`. |
| `relay.connect` | 3 | `[ziel-peer-id]`, Duplex: die Bytes der inneren Verbindung |
| `relay.accept` | 3 | `[conn-id]`, Duplex: die Gegenseite nimmt an |

```
A ──relay.connect(B)──▶ Relay ──Item {conn-id, von: A}──▶ B (hält relay.reserve offen)
                         Relay ◀──relay.accept(conn-id)── B
A ◀════ innere Alligator-v2-Verbindung: Noise IK, pq, Padding, Ende-zu-Ende ════▶ B
```

- Das Relay verbindet die beiden Duplex-Aufrufe und reicht die Items unverändert durch.
  **Innen läuft eine vollständige Alligator-v2-Verbindung**: eigener Handshake, PQ-Schutz,
  Padding. Das Relay sieht nur verschlüsselte Bytes, Größen, Zeitpunkte und wer mit
  wem verbunden ist.
- Rechte: `relay.reserve` und `relay.connect` brauchen ein Token des Relays
  (z. B. `right_prefix("relay.")`), weil ein Relay Bandbreite kostet. Ein Netz kann ein
  öffentliches Relay betreiben, indem es jedem Mitglied dieses Recht gibt.
- Grenzen (Empfehlungen): 128 Reservierungen, 256 weitergeleitete Verbindungen,
  1 MB/s pro Verbindung, Reservierung läuft nach 1 h ab und wird erneuert.
- Kosten: pro innerem Paket etwa 25 Byte zusätzlich (Item-Kopf und äußerer Rahmen).
  Damit die NAT-Zuordnung zum Relay nicht verfällt, sendet der Knoten hinter NAT auf
  dieser Verbindung TCP-Keepalives, z. B. alle 60–120 s: etwa 80–160 KB pro Tag, nur
  für Knoten hinter NAT und nur zum Relay.
- Adresse im Record: Relay-Adresse plus Relay-Peer-ID plus Ziel. Dafür braucht es
  einen eigenen Multiaddr-Code (Private-Use wie die Multicodec-Codes), weil
  `/p2p-circuit` an libp2p-Peer-IDs hängt.

### 10.4 Hole Punching (wie DCUtR)

Sind beide Peers hinter NAT, laufen sie zuerst über ein Relay. Über diese innere
Verbindung versuchen sie, eine direkte zu öffnen:

1. A ruft `nat.punch [eigene beobachtete Adressen]` bei B auf. B antwortet mit seinen
   Adressen. A misst dabei die Laufzeit (RTT).
2. A sendet `nat.sync` als `NOTIFY`. B wählt sofort, A wartet RTT/2 und wählt dann.
3. Beide wählen gleichzeitig vom Port aus, auf dem sie lauschen (TCP Simultaneous Open;
   `SO_REUSEADDR`/`SO_REUSEPORT`). Die NATs beider Seiten lassen die Antworten durch,
   weil sie wie Antworten auf eigene Pakete aussehen.
4. Auf der neuen TCP-Verbindung ist A der Noise-Initiator. Gelingt der Handshake,
   gehen neue Aufrufe direkt. Höchstens 3 Versuche, dann bleibt es beim Relay.

- Erfolgsquote: Nach meinem Kenntnisstand hat das libp2p-Projekt in einer großen
  Messung rund 70 % erfolgreiche Versuche gefunden, mit TCP und QUIC ähnlich gut (zu
  prüfen). Bei symmetrischen NATs, z. B. bei vielen Mobilfunknetzen, klappt es meist
  nicht. Dann bleibt das Relay.
- Umsetzung: Go über `net.ListenConfig`/`net.Dialer` mit `Control`, Rust über `socket2`.
  **Node.js ist offen**: Ob `net.connect` mit `localPort` auf dem Port eines laufenden
  Servers funktioniert, muss geprüft werden. Wenn nicht, nutzen JS-Knoten bis zu einem
  UDP- bzw. QUIC-Transport nur das Relay. Unter Windows hat `SO_REUSEADDR` eine andere
  Bedeutung als unter Linux und macOS; auch das ist zu prüfen.

### 10.5 Lastverteilung

Bieten mehrere Knoten dieselbe Methode an, z. B. `bild.render`, ruft die Anwendung die
Methode beim Namen statt bei einer Peer-ID auf. Der Verbindungsmanager wählt den
Anbieter. Verteilt wird beim **Aufrufer**; es braucht keinen zentralen Load-Balancer,
der ausfallen könnte.

**Anbieter finden**
- **Konfiguriert**: eine Liste von Peer-IDs pro Dienst, z. B. vom Admin gepflegt.
- **Aus den Manifesten**: Der Manager kennt die Manifeste aller Peers, mit denen er
  verbunden war (Cache nach Hash), und damit, wer welche Methode anbietet.

**Anbieter wählen** (Standard: „die Wenigsten offenen Aufrufe aus zwei zufälligen“)
- Zwei Anbieter zufällig ziehen und den mit weniger offenen Aufrufen nehmen; bei
  Gleichstand den mit kürzerer RTT. Das verteilt gut und braucht keine Absprache
  zwischen den Aufrufern.
- Wählbar: reihum, gewichtet (Gewichte aus der Konfiguration), oder **fest nach
  Schlüssel**: Dasselbe Argument (z. B. eine Kunden-ID) landet immer beim selben
  Anbieter (Rendezvous-Hashing). Das hilft bei Caches; fällt ein Anbieter aus, wandern
  nur seine Schlüssel weiter.

**Ausfälle**
- Ein Anbieter mit 3 Fehlern hintereinander (Verbindung, `500`, `502`, Timeout) wird
  30 s pausiert, danach mit einem einzelnen Aufruf getestet (Circuit Breaker). Bei
  `429` (überlastet, SPEC 6.5) wird er für einige Sekunden gemieden.
- **Wiederholen bei einem anderen Anbieter**: immer, wenn der Aufruf sicher nicht
  ausgeführt wurde (Verbindung kam nicht zustande, `429`, `404`); sonst nur bei
  Methoden mit `"idempotent": true`. Höchstens 2 Wiederholungen innerhalb einer
  Gesamtfrist.
- Rechte: Der Aufrufer braucht ein Token, das bei allen Anbietern gilt, z. B. von
  einem Root, dem alle vertrauen. Bei Workflows (verworfen, 9.5) könnte ein
  Schritt dieselbe Auswahl verwenden statt der festen Reihenfolge.

**Nur auf Wunsch, beides möglich** (entschieden 2026-12-21): Der Normalfall ist der
direkte Aufruf an eine Peer-ID; die Lastverteilung greift nur, wenn der Aufrufer sie für
diesen Aufruf verlangt. Das entscheidet der Aufrufer pro Aufruf, nicht die Methode:
Dieselbe Methode geht direkt an einen bestimmten Knoten oder verteilt an irgendeinen
Anbieter. Methoden für ein bestimmtes Gegenüber (eine Person anrufen, eine Nachricht an
ein Gerät) ruft man immer direkt auf (SPEC 13.5).

**API-Skizze**
```js
await call(connTo(peerAnna), 'phone.ring', [me])                 // direkt, der Normalfall
await call(conn, 'image.render', [file])                         // direkt an diesen Knoten
await callAny(node, 'image.render', [file], { balance: 'auto' }) // verteilt
await callAny(node, 'customers.read', [id], { balance: { key: id } })
```

### 10.6 Was dafür in die SPEC muss

1. Standardmethoden `nat.observed`, `nat.dialback`, `nat.punch`, `nat.sync` (für jeden
   zugelassenen Peer) und `relay.reserve`, `relay.connect`, `relay.accept` (mit Recht).
   Die reservierte ID 7 bleibt frei (ID 6 ist seit 0.51 für `$ping` eingeplant); die Methoden haben feste Namen wie die
   Admin-API.
2. `"idempotent": bool` in `$describe` (SPEC 7.2).
3. Multiaddr-Code für Relay-Adressen.
4. Verhalten des Verbindungsmanagers und der Lastverteilung als SOLL-Regeln
   (Reihenfolge, Wartezeiten, keine automatische Wiederholung ohne `idempotent`).
5. Neue Grenzen in SPEC 9.2 (Relay, Dialback, Verbindungsversuche).

### 10.7 Einordnung in die Phasen

- **Phase 4** (Adressen) wird erweitert: Verbindungsmanager mit automatischem Aufbau,
  Neuaufbau und dauerhaften Verbindungen; Lastverteilung.
- **Neuer Schritt: Ausgaben prüfen** (entschieden 2026-12-21, vor dem Befehl
  `alligator`; ✅ umgesetzt in SPEC 0.51, Abschnitt 57): Bisher prüft der Knoten nur `args` und `input`. Neu prüft der Aufgerufene
  auch Ergebnis und Items gegen `result` und `item` aus `$describe`, bevor er sie sendet:
  Verstoß → `ERROR 500` ohne Text, Stelle nur lokal über `onHandlerError` (z. B.
  `result.total: type`), Stream endet; pro Knoten abschaltbar. Der Aufrufer kann mit der
  Option `validate` selbst prüfen (Beschreibung aus `$describe`, pro Manifest-Hash
  zwischengespeichert; beim Verstoß `CANCEL` und lokaler Fehler `item: …`/`result: …`).
  In allen drei Sprachen mit gemeinsamen Vektoren (Verstöße bei Ergebnis, erstem und
  späterem Item, Aufrufer mit und ohne `validate`). Dazu zeigt `node methods --schema`
  die Schemas an.
- **Neuer Schritt: Lebendigkeit in drei Ebenen** (entschieden 2026-12-21, nach dem Befehl
  `alligator`, vor dem Verbindungsmanager, der sie braucht): Bisher ist nirgends
  TCP-Keepalive eingeschaltet; ein Peer, der bei offenen Aufrufen verschwindet, hält
  Plätze und Speicher für immer (der Idle-Timeout greift nur ohne offene Aufrufe), und
  ein hängender Handler belegt einen der 64 Plätze, bis der Aufrufer abbricht.
  1. Keepalive je Transport, ≤ 60 s bis zur Erkennung, 0 Byte im Protokoll (TCP:
     `setKeepAlive` bzw. `SetKeepAlivePeriod`/`socket2`; QUIC und WebSocket später mit
     ihren eigenen Mitteln).
  2. Fristen pro Aufruf: Höchstdauer des Handlers (Standard pro Knoten, z. B. 5 min;
     `"timeoutS"` in `$describe` pro Methode; danach `ERROR 504`, Handler abbrechen) und
     Frist für blockiertes Senden (ebenso lang ohne neue Credits → 504).
  3. `$ping` (ID 6, kind 0, `[]` → `null`) nur bei offenen Aufrufen nach 30 s ohne
     eingehende Bytes; keine Antwort in 30 s → Verbindung verloren (`502` lokal, alle
     Aufrufe enden). Im Leerlauf 0 Byte.
  Tests in allen drei Sprachen: Peer verschwindet bei offenem Aufruf (Netz-Namespace bzw.
  Pod ohne Antwort in Kubernetes), Handler hängt, Leser gibt keine Credits; dazu die
  Byte-Messung, dass Leerlauf weiter 0 Byte kostet.
- **Neuer Schritt: ein Befehl `alligator`** (entschieden 2026-12-21, vor dem
  Verbindungsmanager; ✅ umgesetzt in SPEC 0.52, Abschnitt 58): `alligator run [node.json]` startet einen Knoten (zuerst die
  JS-Implementierung, Konfiguration wie in SPEC 11.4), `alligator root|token|ticket|node …`
  verwaltet wie bisher `alligator-admin`, das darin aufgeht; `alligator invite …` kommt
  mit Phase 4c dazu. Die Trennung bleibt als Unterbefehle: `root`, `token` und `ticket`
  laufen offline mit dem Root-Schlüssel, `node …` spricht mit einem laufenden Knoten.
  Go und Rust behalten ihre Bibliotheken zum Einbetten; ein eigenes `run` dort nur bei
  Bedarf.
- **Neuer Schritt: `alligator` in Rust** (entschieden 2026-12-21, direkt nach dem Befehl;
  ✅ umgesetzt in SPEC 0.53, Abschnitt 59): Das Programm wird in Rust neu geschrieben und
  ersetzt die TS-Fassung; `alligator run` startet Knoten in Rust, Node.js oder Go
  (`--engine`). Grundlage für die Oberfläche mit Tauri.
- **Neue Phase 4b: NAT**: Port-Mapping, `nat.observed`, `nat.dialback`, Relay, Hole
  Punching. Braucht Duplex-Streams (Phase 2) und Rechte (Phase 3).
- **Neue Phase 4c: Einladungen** (entschieden 2026-12-21, direkt nach Phase 4b): Der
  Einladungs-QR enthält nur das Ticket ohne `static-ek` und einen geheimen Einmal-Code
  (16 Byte, zusammen etwa 200 Zeichen); das große pq-Token (≈ 9000 Zeichen) kommt erst über
  die Verbindung. Ablauf: QR scannen → Verbindung (pq holt den statischen Schlüssel beim
  ersten Kontakt, 4.1) → `invite.redeem(code)` → Token für die Peer-ID aus dem Handshake,
  nur mit den Rechten der Einladung, im Profil pq mit Siegel. Aussteller ist ein eigener
  **Einladungs-Root** (Ed25519 + ML-DSA-65) im einladenden Knoten; der Haupt-Root bleibt
  offline; über `access.datalog` darf der Einladungs-Root nur bestimmte Gruppen vergeben,
  nie `admin.*`, und ist einzeln widerrufbar. Code einmalig bzw. mit Zahl der Nutzungen,
  kurze Frist, Fehlversuche pro IP gebremst, im Audit-Log nur sein Hash; optional bestätigt
  der Einladende jede Einlösung. Befehl `alligator-admin invite create --group … --uses …
  --expires …` (QR und Link). Nach Phase 4b, weil Einladende oft hinter NAT sind. Plan im Detail: Abschnitt 68.
- **Neue Phase 4d: eigene DHT nur für das eigene Netz** (entschieden 2026-12-21, zuerst als
  Phase 4c eingeplant) nach der
  Skizze in 20.3: verdeckte, täglich wechselnde Schlüssel aus `appKey` und Peer-ID,
  verschlüsselte Records, UDP ohne Handshake, Schutz gegen Verstärkung, Sybil und
  Eclipse; standardmäßig aus. Nach Phase 4b, weil die DHT erreichbare Knoten braucht.
- **Testumgebung für NAT**: Linux-Network-Namespaces mit `iptables`-Masquerading, z. B.
  in der vorhandenen WSL-Ubuntu: zwei private Netze hinter je einem NAT, dazwischen ein
  öffentliches Netz mit dem Relay. Getestet werden beide NAT-Arten
  (endpunktunabhängig: Hole Punching muss klappen; symmetrisch: muss sauber beim Relay
  bleiben).

**Abnahme**
- Phase 4: Ein Peer ist nur über seine Peer-ID erreichbar. Nach einem Abbruch baut der
  Manager die Verbindung mit wachsender Wartezeit neu auf. Bei drei Anbietern einer
  Methode laufen Aufrufe weiter, wenn einer ausfällt, und verteilen sich unter Last
  etwa gleichmäßig.
- Phase 4b: Zwei Knoten hinter getrennten NATs verbinden sich über das Relay, danach
  per Hole Punching direkt; gemessen werden Bytes und Zeit bis zur direkten Verbindung.
- Phase 4c: Ein Knoten hinter NAT lädt per QR einen neuen Knoten ein (alle drei
  Sprachen, beide Profile); der löst den Code über die Verbindung ein und darf danach nur
  die Methoden der Einladung aufrufen; zweites Einlösen, abgelaufener und falscher Code
  scheitern, falsche Codes werden gebremst; der Einladungs-QR hat höchstens 300 Zeichen.
- Phase 4d: In einem Netz aus mindestens 20 Knoten in Kubernetes (alle drei Sprachen)
  findet jeder jeden nur mit der Peer-ID über die DHT; ohne `appKey` ist keine Suche
  möglich; gemessen werden Bytes pro Suche und der Grundverkehr pro Knoten.

**Bibliotheken für Port-Mapping** (zu prüfen): Go `github.com/huin/goupnp` und
`github.com/jackpal/go-nat-pmp`, Rust `igd-next`, JS `@achingbrain/nat-port-mapper`
(eigenständiges Paket, nicht Teil von libp2p). Go und JS haben seit SPEC 0.123 eine eigene
Teilmenge statt eines Pakets (PM).

---

## 11. Datenschutz: DSGVO und Schweizer DSG – ✅ übernommen in SPEC 0.9 (Abschnitt 14)

**Vorweg:** „DSGVO-konform“ ist nicht ein Protokoll, sondern ein **Betrieb**: Wer ein Netz
betreibt, ist Verantwortlicher und muss Zweck, Rechtsgrundlage, Information der
Betroffenen usw. selbst regeln. Alligator v2 kann dafür sorgen, dass es **datenschutzfreundlich
gebaut** ist (Art. 25 DSGVO „Privacy by Design und by Default“, Art. 32 Sicherheit) und
dass Betreiber die nötigen **Werkzeuge** haben (Auskunft, Löschung, Fristen). Für die
Schweiz gilt das revidierte DSG mit denselben Grundsätzen (Art. 7 Datenschutz durch
Technik und Voreinstellungen, Art. 8 Datensicherheit, Art. 24 Meldung von Verletzungen).
Das ist eine technische Einordnung, keine Rechtsberatung; vor dem Einsatz mit
Personendaten sollte eine Fachperson für Datenschutz draufschauen.

### 11.1 Welche Personendaten im Protokoll vorkommen

| Daten | Personenbezug | Wo |
|---|---|---|
| Peer-ID | pseudonym; personenbezogen, sobald ein Gerät einer Person zugeordnet ist | Handshake, Tokens, Logs, Records |
| IP-Adressen | personenbezogen (EuGH, Breyer, C-582/14) | Verbindungen, Adress-Records, Logs, `nat.observed` |
| Tokens | Peer-ID plus Gruppen und Rechte, also Rollen | Token-Cache, `$token` |
| Audit-Log | wer wann welche Methode aufgerufen hat | jeder Knoten (SPEC 9.3) |
| Widerrufe | Revocation-IDs, indirekt einem Holder zuordenbar | `$revocations`, bei allen Knoten |
| Adress-Records | Peer-ID, IP-Adressen, Zeitpunkte | Cache, `$lookup`, pkarr (weltweite DHT) |
| Relay | wer mit wem wann verbunden ist | Relay-Knoten |
| Lastmeldungen | Auslastung eines Geräts | `node.load.*` |
| Workflow-Läufe | Aufrufer und Zeitpunkt | Flow-Host |
| Inhalte der Aufrufe | beliebig, Sache der Anwendung | Ende-zu-Ende verschlüsselt unterwegs |

### 11.2 Was schon eingebaut ist

- Inhalte immer verschlüsselt, hybrid gegen Quantencomputer (Art. 32).
- Rechte werden lokal geprüft; es gibt keinen zentralen Server, der Zugriffe sammelt.
- Datensparsam: Manifest und Tokens nur als Hash, Lastwerte grob gerundet.
- Geschlossener Modus als Standard; Lastmeldungen nur an berechtigte Peers.
- Metadaten-Schutz: Padding als Standard, verdeckte mDNS-ID, verschlüsselte
  pkarr-Einträge, keine LAN-Adressen in verteilten Records, ein Seed pro Netz
  (Netze lassen sich nicht verknüpfen).
- Logs höchstens 30 Tage, keine Argumente im Log (SPEC 9.3).

### 11.3 Was fehlt (D1–D9)

| Nr | Vorschlag | DSGVO / DSG |
|---|---|---|
| D1 | **Datenschutzfreundliche Voreinstellungen** festschreiben: geschlossener Modus, Metadaten-Stufe 1, **pkarr standardmäßig aus** (veröffentlicht in eine weltweite DHT), Relays nur aus einer konfigurierten Liste. | Art. 25 Abs. 2 / Art. 7 DSG |
| D2 | **Speicherfristen** für alles, was ein Knoten speichert: Audit-Log 30 Tage; IP-Adressen darin nach 7 Tagen kürzen (IPv4 auf /24, IPv6 auf /48); Token-Cache bis zum Ablauf des Tokens; Adress-Records bis zu ihrem Ablauf; Workflow-Läufe 30 Tage; Relays speichern keine Verbindungsprotokolle, nur Zähler; Lastmeldungen werden nicht gespeichert. | Art. 5 Abs. 1 lit. e |
| D3 | **Widerrufe mit Ablauf**: Jeder Widerrufseintrag bekommt `bis`, den spätesten Ablauf des widerrufenen Tokens. Danach dürfen alle Knoten den Eintrag löschen. Ohne das wächst die Liste für immer. | Art. 5 Abs. 1 lit. e |
| D4 | **Pseudonyme Logs**: Peer-IDs im Log als verschlüsselter Hash mit einem Schlüssel, der nur auf dem Knoten liegt. Der Admin kann sie für eine Untersuchung auflösen. | Art. 25, Art. 32 |
| D5 | **Auskunft und Löschung**: Admin-API `admin.privacy.export [peer-id]` liefert alles, was ein Knoten zu dieser Peer-ID gespeichert hat (Tokens, Log-Einträge, Records, Workflow-Läufe). `admin.privacy.delete [peer-id]` löscht es, außer was für die Sicherheit noch innerhalb der Frist nötig ist (Widerrufe, Sicherheitslog). `alligator-admin privacy export/delete <peer-id>` macht das über alle Knoten eines Netzes. | Art. 15, 17 / Art. 25, 32 DSG |
| D6 | **Keine Klarnamen in Tokens**: Tokens enthalten nur Peer-ID, Gruppen und Rechte. Namen und Kontaktdaten stehen nur im Verzeichnis des Admins. | Art. 5 Abs. 1 lit. c |
| D7 | **Verzeichnis der Verarbeitungen**: `alligator-admin privacy report` erstellt aus Konfiguration und Fristen eine Übersicht: welche Daten, wo, wie lange, an wen (Relays, pkarr). Grundlage für das Verzeichnis nach Art. 30 bzw. Art. 12 DSG. | Art. 30 / Art. 12 DSG |
| D8 | **Datenschutzverletzungen**: Ernstfall-Ablauf (SPEC 9.4) um die Meldung innerhalb von 72 h ergänzen. Der Admin listet betroffene Peers und Zeiträume aus den Logs. | Art. 33, 34 / Art. 24 DSG |
| D9 | **Übermittlung ins Ausland**: Relays und pkarr-Relays können im Ausland stehen. Konfiguration mit erlaubten Relays; Hinweis, dass die pkarr-DHT weltweit ist. | Kapitel V / Art. 16 DSG |

### 11.4 Was in die SPEC müsste

- D1: Standardwerte in SPEC 2 (pkarr aus), 13.3 (Relay-Liste).
- D2, D4: neue Tabelle „Speicherfristen“ in SPEC 9.3.
- D3: Feld `bis` im Widerrufseintrag (SPEC 8.8, Anhang C).
- D5: `admin.privacy.export` und `admin.privacy.delete` in der Admin-API (SPEC 11.1).
- D6: Regel in SPEC 8.3.
- D7–D9: Werkzeuge des Admins und Hinweise in SPEC 9.4 und 13.3.

Kosten in Byte: keine im Normalbetrieb. D3 macht jeden Widerrufseintrag einige Byte
größer und die Liste langfristig kleiner.

---

## 12. Was ich von dir brauche

Erledigt: SPEC 0.9 (PQ-Authentisierung, hybride Roots, Metadaten-Stufe 1 als Standard,
Admin-API, keine Friends, kein libp2p, Verbindungsmanager, NAT-Traversal, Lastverteilung,
Datenschutz). JS-Variante in TypeScript ohne Build-Schritt.
Peer-ID und Handshake stehen für die Testvektoren von Phase 1 fest.

Entscheidungen für den Start der Umsetzung:

1. Go und Rust installieren (beide fehlen auf diesem Rechner).
2. Git: `git init` hier, oder liegt `alligator` schon irgendwo als Repository?
Testumgebung: lokaler Kubernetes-Cluster in Docker Desktop (Kontext `docker-desktop`,
kind, 1 Knoten, Kubernetes 1.36.1), eingerichtet 2026-12-20. Gedacht für Interop-Tests
mit Peers in Containern und später für Netztests (Phase 4, 4b).

3. ✅ Workflows (9.5): verworfen (2026-12-23). Der Admin selbst ist in SPEC 0.6 übernommen.

## 13. CBOR-Wertemodell (aus Schritt 1.4) – ✅ übernommen in SPEC 0.11 (Abschnitt 5.4)

SPEC 5 verlangt deterministisches CBOR, legt aber nicht fest, welche Werte es gibt. Ohne
diese Festlegung codieren die Sprachen dieselbe Zahl verschieden (JS kennt nur `number`,
Go und Rust unterscheiden `int` und `float`). Dann stimmen Hashes (Manifest, Flows) und
Byte-Zählungen nicht mehr überein. Umgesetzt ist in Schritt 1.4 deshalb dieses
Wertemodell:

| Regel | Inhalt |
|---|---|
| W1 Werte | `null`, `false`, `true`, Ganzzahl, Gleitkommazahl, Bytes, Text (UTF-8), Array, Map. Keine Tags, kein `undefined`, keine anderen einfachen Werte. |
| W2 Ganzzahlen | −2^63 bis 2^64 − 1, immer in der kürzesten Form. |
| W3 Gleitkomma | Ganzzahlige Werte im Ganzzahlbereich werden als **Ganzzahl** codiert (1.0 → `01`), damit JS und Go/Rust gleich codieren. `-0` bleibt Gleitkomma. Sonst die kürzeste Form (16, 32 oder 64 Bit), die den Wert exakt erhält; NaN immer `f9 7e00`. |
| W4 Längen | Nur feste Längen in kürzester Form; keine unbestimmten Längen. |
| W5 Maps | Schlüssel nur Text oder Ganzzahl, eindeutig, bytewise sortiert nach ihrer Codierung (RFC 8949 §4.2.1). |
| W6 Decoder | Lehnt alles andere ab, auch nicht kanonische Codierung (Prüfung durch erneutes Codieren und Vergleichen). Jeder Fehler ist ein Verbindungsfehler (SPEC 5.1). |
| W7 Tiefe | Das Frame-Array zählt als Ebene 1. Unterstützt werden 40 Ebenen (SPEC verlangt mindestens 32); tiefer ist ein Verbindungsfehler. |
| W8 Frame-Felder | `id`, `method`, `code` und `n` höchstens 2^53 − 1, damit JS sie exakt als `number` darstellt. Größere Werte sind ein Verbindungsfehler. |

Folgen:

- Ein Parameter mit Schematyp `float` (SPEC 7.2) kann als Ganzzahl ankommen. Die
  Schemaprüfung MUSS für `float` auch Ganzzahlen annehmen.
- Statt `fxamacker/cbor`, `minicbor` und `cbor-x` (SPEC A.3) gibt es einen eigenen kleinen
  Codec pro Sprache (je etwa 300 Zeilen), weil keine der drei Bibliotheken W3, W6 und W8
  genau so umsetzt. Go testet gegen `fxamacker/cbor` als unabhängige Gegenprobe.
- `vectors/frames.json` beschreibt Werte sprachneutral (`{"t":"int","v":"-5"}` usw.).

Was in die SPEC müsste: W1–W8 als neuer Abschnitt 5.4 „Werte und Codierung“, Hinweis zu
`float` in 7.2, Zeile CBOR in A.3 („eigener Codec nach 5.4“).

### GK Gleitkommazahl statt Ganzzahl (erledigt 2026-12-23, SPEC 0.124)

Anlass: Beim Bau der Formate der DHT (4d.1) fiel auf, dass TypeScript die Gleitkommazahl `-0`
(`f98000`) für die Ganzzahl 0 hielt. Go und Rust unterscheiden die Typen, JS hat nur `number`, und
`Number.isSafeInteger(-0)` ist wahr. Gefährlich war das nach heutigem Stand nicht, aber alle drei
Sprachen sollen dieselben Bytes annehmen.

**Erledigt:** `isInt` und `isUint` in `js/src/cbor.ts` sind jetzt die einzige Prüfung auf Ganzzahlen in
CBOR-Werten; alle Dekoder in `js/src` nutzen sie statt eigener Kopien. Neue Regel W9 in SPEC 5.4.
Gemeinsame Vektoren in acht Dateien; der alte TypeScript-Code scheitert an jeder davon.

| Nr. | Befund | Stand |
|---|---|---|
| GK1 | **TypeScript nahm `-0` als Ganzzahl an**: Frames (ID, Methode, Code, `n`, Typ), HELLO, Adress-Record, Einladung und ihre Records, Manifest (`kind`), Widerruf, Protokolleintrag, `load` und `hw`, `timeoutS`, Argumente von `admin.log`, `$revocations` und `node.relay.accept`. | Behoben, mit Vektoren oder Tests. |
| GK2 | **Dasselbe mit ganzen Gleitkommazahlen ab 2^64**: TypeScript nahm sie als `features` im HELLO, als Schlüssel einer Map und für `int`/`uint` in Schemas (7.2) an. Unter 2^64 kann das nicht vorkommen, weil W3 dort die Ganzzahl verlangt. | Behoben, mit Vektoren. |
| GK3 | **Auch Go nahm `-0` an**, in `load` und `hw` (13.5) und in jedem Wert von `admin.config.set`; TypeScript ebenso, Rust lehnte es ab. | Behoben: `400` mit „floats are not allowed“ in allen drei Sprachen. |
| GK4 | **Grund von `$goaway`**: Negative Zahlen und Brüche übernahm TypeScript, Go und Rust werten sie als 0. | Behoben, mit Test. |
| GK5 | Die Fälle zu `admin.config.set` in `schema.json` enthielten noch das Schema ohne `invite`, weil die Datei danach nicht neu erzeugt wurde. Kein Test bemerkt das, denn die Fälle bringen ihr Schema mit. | Neu erzeugt. |

In `node.json` ist `-0` weiter gleich 0, in allen drei Sprachen: JSON kennt nur eine Art Zahl.
Ausnahme ist `hw`, dort lehnen jetzt alle drei `-0` ab.

## 14. Befunde aus Schritt 1.5: HELLO – ✅ übernommen in SPEC 0.11

| Nr. | Befund | Umgesetzt im Code | Was in die SPEC müsste |
|---|---|---|---|
| H1 | **Größe ab Metadaten-Stufe 1 im Profil `classic` falsch berechnet.** Ohne Tokens fehlen dort Liste und `pad` ganz. Ab Stufe 1 kommen Array-Kopf (1 Byte), 8 `token-ref`s (136 Byte) und leeres `pad` (1 Byte) dazu, also **138 Byte** pro Nachricht statt 137. HELLO_I = 193 Byte, HELLO_R = 157 Byte. Im Profil `pq` ist die Liste immer da, dort stimmen 137 Byte. | Größen in `vectors/hello.json` | 4: „um 138 Byte größer … zusammen **498 Byte**“; 1.1-Tabelle `classic` 498 Byte; 4.1 „Stufe 1 fügt pro Nachricht 137 Byte hinzu“ bleibt (pq); 5.3 Tabelle: „Handshake +276 Byte (`classic`) bzw. +274 Byte (`pq`)“. Übersichtsseite: 496 → 498. |
| H2 | **Metadaten-Bits mit Wert 3** sind nicht definiert. | Abgelehnt (Handshake scheitert beim Responder, Verbindungsfehler beim Initiator) | 4: „Der Wert 3 in Bits 0–1 ist ungültig.“ |
| H3 | **Welche Stufe meldet HELLO_R?** Die SPEC sagt nur, dass jede Seite das Maximum anwendet. | HELLO_R trägt die **angewandte** Stufe (Maximum aus eigener und gewünschter). Meldet der Responder weniger, als der Initiator wünscht, ist das ein Verbindungsfehler. | 4: diese beiden Sätze. |
| H4 | **CDDL `? [* token-ref], ? pad`** erlaubt auch `pad` ohne Liste. Beide sind am Typ unterscheidbar (Array bzw. Bytes). | So umgesetzt; ab Stufe 1 MÜSSEN Liste und `pad` da sein. Die genaue Größe prüft der Empfänger nicht. | Anhang C: Hinweis zur Unterscheidung am Typ; 4: Pflicht ab Stufe 1 auch für den Empfänger. |
| H5 | **Inhalt von `pad`**: nicht festgelegt. | Null-Bytes (die Payload ist ohnehin verschlüsselt); Empfänger ignorieren den Inhalt. | 4: „`pad` besteht aus Null-Bytes; der Empfänger ignoriert den Inhalt.“ |
| H6 | **Sendesperre (B7)** als Abfrage pro Verbindung: Der Initiator darf sofort, der Responder erst nach der ersten gültig entschlüsselten Transport-Nachricht. Die eigentliche Sperre beim Senden von `CALL`/`NOTIFY` kommt mit den Aufrufen in 1.7. | `MayInitiate` usw. | – (entspricht SPEC 4) |

## 15. Befunde aus Schritt 1.6: Manifest – ✅ übernommen in SPEC 0.11

| Nr. | Befund | Umgesetzt im Code | Was in die SPEC müsste |
|---|---|---|---|
| F1 | **Eindeutigkeit**: SPEC 7 sagt nicht, dass Namen und IDs im Manifest eindeutig sein müssen. | Doppelte Namen oder IDs sind ungültig; der Decoder verlangt streng aufsteigende Namen. | 7: „Namen und IDs MÜSSEN eindeutig sein; der Empfänger MUSS ein Manifest ablehnen, das nicht streng sortiert ist.“ |
| F2 | **Gültige Namen** sind nicht festgelegt. | Nicht leer, gültiges UTF-8, nicht mit `$` beginnend (reserviert, 7.1). Keine eigene Längengrenze; die Frame-Größe begrenzt ohnehin. | 7: diese drei Regeln. |
| F3 | **IDs**: Anwendungen ab 8 (7.1), aber keine Obergrenze. | 8 bis 2^53 − 1, wie W8 für Frames (Abschnitt 13). | 7: Bereich der IDs. |
| F4 | **Sortierung in JS**: `<` und `sort()` vergleichen UTF-16-Einheiten, nicht UTF-8-Bytes. Ab Zeichen außerhalb der BMP (z. B. Emoji) weicht die Reihenfolge ab, und der Hash stimmt nicht mehr. | Eigener Vergleich nach UTF-8-Bytes in TS; Testvektor „UTF-8 statt UTF-16“. | 7: Hinweis für Implementierungen. |
| F5 | **Cache** nach (Peer-ID, Hash), LRU, 1000 Einträge (S5), nur im Speicher; dauerhaft in Phase 3. | So umgesetzt. Abgelegt werden nur Manifeste, deren Hash geprüft ist. | – (entspricht 7 und S5) |
| F6 | **Leeres Manifest** = `80`, Hash `fc8447d55641beee0c65d385e8d8539a`. Ein Knoten ohne Anwendungsmethoden sendet diesen Hash im HELLO. | Testvektor „leer“. | Anhang B: als Beispiel aufnehmen. |

## 16. Befunde aus Schritt 1.7: Aufrufe – ✅ übernommen in SPEC 0.11

| Nr. | Befund | Umgesetzt im Code | Was in die SPEC müsste |
|---|---|---|---|
| A1 | **Empfangenes 502**: 6.4 sagt, 502 wird nie gesendet, aber nicht, was ein Empfänger damit macht. | Wie 500 behandelt (wie 0–399 und 600–999). | 6.4: „Ein empfangenes 502 gilt als 500.“ |
| A2 | **Länge von `message`** in ERROR ist nicht begrenzt. | Höchstens 1024 Byte; längere werden gekürzt (an einer Zeichengrenze). | 6.4: Obergrenze 1024 Byte. |
| A3 | **Details nach außen**: Unerwartete Fehler im Handler könnten interne Details verraten. | Go und TS senden für unerwartete Fehler und Abstürze nur `ERROR 500` ohne Text; Text nur bei bewusst gesetztem Code. | 9.3: „Bei 500 SOLL kein interner Fehlertext gesendet werden.“ |
| A4 | **Protokoll-Methoden ohne Umsetzung**: `$token`, `$lookup`, `$revocations`, `$present` kommen erst in Phase 3/4. | Bis dahin 404. `$manifest` und `$describe` mit Argumenten ≠ `[]` → 400. | – (vorübergehend) |
| A5 | **Sendesperre (B7) beim Aufrufen**: Ein Aufruf des Responders vor der ersten Nachricht des Initiators wartet, statt zu scheitern. | So umgesetzt; Abbruch über Kontext, Signal bzw. Timeout. | 4: „… SOLL warten, bis …“ als Empfehlung. |
| A6 | **Responder-IDs ab 0**: Gerade IDs schließen 0 ein. | Der Responder beginnt bei 0, der Initiator bei 1. | 6.1: klarstellen, dass 0 erlaubt ist. |
| A7 | **Falsches Manifest**: Passt das Ergebnis von `$manifest` nicht zum Hash, sagt 7 nicht, was folgt. | Die Verbindung wird geschlossen. | 7: „… MUSS die Verbindung schließen.“ |
| A8 | **IPv4 in IPv6** (`::ffff:a.b.c.d`) zählt sonst als eigenes /64. | Als IPv4-Adresse gezählt. | 9.2: Hinweis. |
| A9 | **Ergebnis zu groß** (> 65519 Byte Klartext) oder nicht codierbar. | `ERROR 500`; beim Aufrufer lokal ein Fehler vor dem Senden. Große Daten gehen über Streams (Phase 2). | 6.2: „Passt ein Ergebnis nicht in eine Nachricht, sendet der Aufgerufene ERROR 500.“ |
| A10 | **Noch nicht umgesetzt**: Zulassung innerhalb von 10 s (8.10) und Rechte (8.5) kommen mit den Tokens in Phase 3; bis dahin sind alle Aufrufe erlaubt. Bündelung kommt in 1.8; bis dahin geht jeder Frame in einer eigenen Noise-Nachricht. | – | – |

## 17. Befunde aus Schritt 1.8: Bündelung und Padding – ✅ übernommen in SPEC 0.11

| Nr. | Befund | Umgesetzt im Code | Was in die SPEC müsste |
|---|---|---|---|
| G1 | **Bündelung trifft die Grenze von 64 offenen Aufrufen**: Gute Bündelung bringt einen Burst auf einmal an. 100 gleichzeitige Aufrufe aus TypeScript kamen in einer Nachricht an; alle über 64 bekamen 429. Ohne Bündelung verteilen sie sich und fallen selten auf. | Noch nichts. Die Tests heben die Grenze des Servers auf 128, die Interop-Peers senden 50 gleichzeitig. | 6.5: „Ein Aufrufer SOLL nicht mehr als 64 eigene Aufrufe pro Verbindung offen haben; weitere SOLLEN lokal warten.“ Dann eine Warteschlange im Aufrufer (Phase 2, mit den Credits). |
| G2 | **Wahl der `PAD`-Frames**: 5.3 erlaubt einen oder zwei, sagt aber nicht, welche. Für bytegleiche Testvektoren braucht es eine feste Regel. | Ein `PAD`, wenn er genau passt; sonst zuerst ein leerer (3 Byte), dann einer mit dem Rest. Nötig nur bei 27 und 260 Byte. Inhalt sind Null-Bytes. | 5.3: Regel als SOLL, Empfänger akzeptieren jede Aufteilung. |
| G3 | **Padding der Datenphase fehlte**: In 1.5 wurde nur das HELLO in fester Größe umgesetzt. | Jetzt in allen drei Sprachen, gegen `vectors/padding.json` geprüft. `echo("hi")` wird wie in 5.3 angegeben 82 Byte groß. | – |
| G4 | **Stufe 2 ist noch nicht umgesetzt**: Wird sie ausgehandelt, füllen die Implementierungen wie in Stufe 1 auf. Das ist falsch, denn Stufe 2 hat ein eigenes Klartext-Format. | – | Bis zur Umsetzung (Phase 5) SOLL kein Knoten Stufe 2 anbieten; besser: HELLO mit Stufe 2 ablehnen, solange sie nicht unterstützt wird. |
| G5 | **Wie gut gebündelt wird, hängt von der Laufzeit ab**: TypeScript fasst alles aus einem Tick zusammen, Rust nach `yield_now`, Go nach `runtime.Gosched`. Go streut am meisten (5–21 Nachrichten für 100 Aufrufe). | So belassen; deutlich unter 100. | – (Hinweis in Anhang A.4: Messwerte pro Sprache) |
| G6 | **Zähler für die Messung** (Phase 6): gesendete Nachrichten und Frames pro Verbindung. | `SentStats` / `sentStats` / `sent_stats`. | – |

**Code an SPEC 0.11 angeglichen (2026-12-20)** in allen drei Sprachen:

- **G1:** Höchstens 64 eigene offene Aufrufe pro Verbindung (`MaxOutbound` /
  `maxOutbound` / `max_outbound`); weitere warten beim Aufrufer, auch abbrechbar. 100
  gleichzeitige Aufrufe gehen jetzt ohne 429 durch die übliche Grenze von 64.
- **G4:** Stufe 2 wird weder angeboten noch angenommen; der Handshake scheitert. Die
  Interop-Matrix prüft das in den Negativtests.
- **A2:** `message` wird an einer Zeichengrenze auf 1024 Byte UTF-8 gekürzt. Bisher
  schnitt Go mitten in Zeichen und TypeScript zählte UTF-16-Einheiten statt Bytes.

## 18. Lastverteilung nach Ausstattung: CPU, GPU, Arbeitsspeicher, Netz – ✅ übernommen in SPEC 0.10 (Abschnitt 13.5)

**Ziel:** Je nachdem, was ein Peer kann und was eine Methode braucht, wählt der Aufrufer
den passenden Anbieter. Ein Render- oder KI-Peer braucht eine starke GPU mit viel VRAM,
ein Rechen-Peer schnelle CPU-Kerne, ein Cache-Peer viel Arbeitsspeicher, ein Upload- oder
Relay-Peer eine schnelle Verbindung. Manche Methoden brauchen mehreres zugleich.

Ergänzt SPEC 13.5. Bisher kennt sie nur **freie** CPU, RAM und Bandbreite. Es fehlen:

- die GPU,
- wie **schnell** ein Gerät ist (50 % frei auf einem alten Laptop ist etwas anderes als
  50 % frei auf einem Server),
- harte Mindestanforderungen,
- die Angabe, welche Ressource bei einer Methode den Ausschlag gibt.

### 18.1 Ausstattung melden (neu, selten geändert)

`node.load.get` liefert zusätzlich einmal pro Verbindung die Ausstattung `hw`; `node.load.watch`
schickt sie nur, wenn sie sich ändert.

```
hw = {? "cpu":  {"cores": uint, "score": uint},       ; Punkte pro Kern, 100 = Referenz
      ? "ram":  uint,                                  ; gesamt in MB, auf 1 GB gerundet
      ? "gpu":  [* {"vram": uint,                      ; MB, auf 1 GB gerundet
                    "score": uint,                    ; 100 = Referenz
                    "api": [* tstr]}],                 ; "cuda", "rocm", "metal", "vulkan", "webgpu"
      ? "net": {"up": uint, "down": uint}}             ; Anschluss in KB/s
```

- **Punkte** sind grobe Leistungsklassen in Zweierpotenzen (25, 50, 100, 200, 400, …).
  Sie stammen aus einem kurzen Messlauf beim Start oder aus der Konfiguration. Es gibt
  keine Modellnamen, damit Geräte schwer wiederzuerkennen sind (Metadaten, SPEC 5.3/14).
- **Woher die Werte kommen:**
  - Zuerst aus der Konfiguration des Knotens. Der Betreiber trägt ein, was das Gerät
    hat; das reicht für Server und feste Rollen.
  - Erkennung später und optional: Rust über `wgpu`, Go und Node über `nvidia-smi` bzw.
    Plattform-Werkzeuge.
- `load` bekommt zwei Felder: `"gpu": 0..100` (freie GPU in %) und `"vram": uint` (freier
  VRAM in MB).

### 18.2 Bedarf einer Methode (Erweiterung von `"needs"` in `$describe`)

```
needs = {? "must":    requirement,      ; harte Grenze: wer sie nicht erfüllt, wird nie gewählt
         ? "should":  requirement,      ; weiche Grenze (wie bisher): nur, wenn kein anderer passt
         ? "important": [* resource]}     ; was die Auswahl entscheidet; Standard ["cpu"]
requirement = {? "cpu": {? "cores": uint, ? "score": uint, ? "free": 0..100},
               ? "ram": uint,                                    ; frei in MB
               ? "gpu": {? "vram": uint, ? "score": uint, ? "api": [* tstr], ? "free": 0..100},
               ? "net": {? "up": uint, ? "down": uint}}          ; frei in KB/s
resource    = "cpu" / "gpu" / "ram" / "net"
```

Die bisherige Form `{"cpu", "ram", "net"}` bleibt gültig und bedeutet dasselbe wie `"should"`.

### 18.3 Beispiele: je nachdem, was für ein Peer man baut

| Peer-Art | Beispiel-Methode | `needs` |
|---|---|---|
| Grafik / KI | `bild.rendern`, `ki.antwort` | `{"must": {"gpu": {"vram": 8192, "api": ["cuda", "vulkan"]}}, "important": ["gpu"]}` |
| Rechnen | `video.kodieren`, `daten.auswerten` | `{"should": {"cpu": {"cores": 8}}, "important": ["cpu"]}` |
| Speicher / Cache | `cache.suchen`, `index.laden` | `{"must": {"ram": 16384}, "important": ["ram"]}` |
| Netz / Dateien / Relay | `datei.hochladen`, `relay.verbinden` | `{"should": {"net": {"up": 10000}}, "important": ["net"]}` |
| Alles zusammen | `simulation.starten` | `{"must": {"gpu": {"vram": 4096}, "ram": 32768}, "important": ["gpu", "cpu", "ram"]}` |
| Klein und schnell | `echo`, `status` | kein `needs` → Standard (freie CPU und Wartezeit) |

Die Anwendung KANN den Bedarf beim Aufruf überschreiben, z. B.
`call("bild.rendern", args, {important: ["gpu"]})`.

### 18.4 Auswahl

1. **Filtern:** Anbieter, die `must` nicht erfüllen, fallen weg. Bleibt keiner übrig,
   endet der Aufruf lokal mit `503`.
2. **Bewerten** wie bisher nach erwarteter Wartezeit, aber mit der Leistung der
   wichtigen Ressourcen:

   ```
   cost = RTT + 50 ms × (open + 1) / max(0,05; f)         ; kleiner ist besser
   f    = min über r in "important" von power(r)           ; der Engpass entscheidet
   power("cpu") = cpu.free/100 × cpu.score/100
   power("gpu") = gpu.free/100 × gpu.score/100             ; ohne passende GPU: 0
   power("ram") = min(1; ram.free / needs.ram)             ; ohne Bedarf: ram.free / 8 GB
   power("net") = min(1; net.free / needs.net.up)          ; ohne Bedarf: net.free / 10 MB/s
   ```

   Ohne `"important"` gilt `["cpu"]`; mit `cpu_punkte = 100` ist das genau die heutige
   Formel.
3. **Zwei zufällig ziehen**, den besseren nehmen (wie bisher), gewichtet nach `f`.
4. **Messen statt glauben:** Der Aufrufer misst pro (Anbieter, Methode) die tatsächliche
   Dauer, als gleitenden Mittelwert. Sobald es mindestens 5 Messungen gibt, ersetzt
   diese Dauer die Schätzung `50 ms / f`. Wer zu viel meldet, wird damit nach wenigen
   Aufrufen richtig eingestuft.

### 18.5 Sicherheit und Datenschutz

- **Falsche Meldungen:** Ein Peer könnte eine riesige GPU melden, um Arbeit (und Daten)
  anzuziehen. Dagegen helfen:
  - Nur Anbieter mit gültigem Token kommen überhaupt in Frage (13.5, 8).
  - Die gemessene Dauer zählt mehr als die Meldung (18.4, Punkt 4).
  - Der Vorteil aus einer Meldung ist begrenzt: `f` höchstens 8.
- **Wiedererkennbarkeit:** `hw` gibt es nur in groben Klassen. Es geht nur an Peers mit
  Recht auf `node.load.*` (wie bisher). Ein Knoten KANN `hw` ganz weglassen und wird dann wie
  ein Gerät mit 100 Punkten behandelt.
- **Kosten:** `hw` etwa 40–80 Byte einmal pro Verbindung; `load` wächst um etwa 8 Byte.
  Im Leerlauf weiterhin 0 Byte.

### 18.6 Einordnung im Plan

Gehört zur Lastverteilung in **Phase 4**. Vorher braucht es nichts im Code. Wenn du es
übernimmst, ändern sich in der SPEC:

- Abschnitt 13.5: `hw`, die neuen Felder in `load`, `needs` mit `must`/`should`/`important`,
  die Formel und die Messung,
- Abschnitt 7.2: die Form von `needs`,
- Anhang C: die CDDL,
- Abschnitt 14: `hw` als Metadatum.

## 19. Befunde aus Phase 1b: Profil `pq` – ✅ übernommen in SPEC 0.12 (Q1–Q8; Q9 bleibt für Phase 4)

Umgesetzt in Go, TypeScript und Rust; alle Größen aus SPEC 4.1 stimmen genau. Diese
Punkte sind in der SPEC offen oder nur implizit und sollten normativ werden:

| Nr. | Befund | Vorschlag für die SPEC | Abschnitt |
|---|---|---|---|
| Q1 | **static-ek-i beim Abruf**: Die 9632 Byte für den ersten Kontakt gelten nur, wenn der Initiator ohne `ek-r` kein `static-ek-i` mitsendet. Die SPEC sagt „wenn er annimmt, dass der Responder ihn nicht kennt“. | „Ohne `ek-r` (Abruf) sendet der Initiator `static-ek-i = null`; der Schlüssel käme erst in der nächsten Verbindung zum Einsatz.“ | 4.1 |
| Q2 | **HELLO_R beim Abruf**: Was in `kem-ct-i` steht, ist nicht festgelegt. `kem-ct` bleibt Pflicht (Format), obwohl die Verbindung nur dem Abruf dient. | „Beim Abruf: `kem-ct` wie immer, `kem-ct-i = null`, `static-ek-r` gesetzt.“ | 4.1, Anhang C |
| Q3 | **Woher der Initiator weiß, ob der Responder `ek-i` kennt**: Umgesetzt als Merker im Cache: gesetzt nach einer Verbindung mit `kem-ct-i`, gelöscht nach `kem-ct-i = null`. | Als Empfehlung (SOLL) aufnehmen; der Neuaufbau deckt jeden Irrtum ab. | 4.1 |
| Q4 | **Neuaufbau begrenzen**: Ohne Grenze könnte ein Responder den Initiator endlos neu verbinden lassen. Umgesetzt: höchstens zwei Neuaufbauten pro Verbindungswunsch. | „Höchstens zwei Neuaufbauten; danach Verbindungsfehler.“ | 4.1, 9.2 |
| Q5 | **Responder schließt sofort**: Nach HELLO_R einer Abruf-Verbindung schließt der Responder ohne die zufällige Wartezeit aus Abschnitt 4 (die gilt nur für gescheiterte Handshakes). | Klarstellen. | 4.1 |
| Q6 | **Leeres bstr ist nicht null**: Die drei ML-KEM-Felder sind bstr fester Länge oder null; ein leeres bstr ist ungültig. | In Anhang C die Längen der Felder angeben (1184, 1088, 1184 bzw. 1088, 1088, 1184). | Anhang C |
| Q7 | **Rust `ml-kem`**: Deterministisches Kapseln gibt es als `encapsulate_deterministic` (ohne Feature `hazmat` nur versteckt dokumentiert). Mit Systemzufall ist das genau Encaps nach FIPS 203 (zufälliges `m`, dann Encaps_internal). | A.5: Punkt „Deterministisches Kapseln in `ml-kem`“ als geklärt eintragen. | A.5 |
| Q8 | **Vektoren**: `vectors/noise-ik-pq.json` hat 5 Fälle statt der 3 aus Anhang B (dazu „Responder kennt `ek-i` nicht“ und Stufe 1), mit `ss-e`, `ss-r`, `ss-i`, `k1`, `k2` zur Fehlersuche. Reihenfolge des ML-KEM-Zufalls: Initiator 64 Byte KeyGen, dann 32 Byte Encaps an `ek-r`; Responder 32 Byte Encaps an `kem-ek`, dann 32 Byte an `ek-i`. | Anhang B ergänzen. | Anhang B |
| Q9 | **Umgesetzt in 4f.4** (2026-12-22, SPEC 0.101): die Grenze „Abruf statischer Schlüssel pro IP: 10 pro Minute“ (9.2) beim Annehmen in TS, Go und Rust; darüber schließt der Knoten ohne Antwort, Audit `rejected` mit `keyFetch`. Einstellbar als `limits.keyFetchesPerIp` (10, 1–10 000). | – | 9.2 |

## 20. Discovery: mDNS, DHT (Kademlia) oder beides? – Vorschlag, offen

Frage: Gibt es Besseres als mDNS, z. B. eine Kademlia-DHT?

### 20.1 Einordnung

mDNS und eine DHT lösen verschiedene Aufgaben. mDNS findet Peers **im selben LAN**, ohne
Server und ohne Internet; eine DHT findet Adressen **weltweit** ohne zentralen Server.
Eine DHT ersetzt mDNS also nicht, sondern ergänzt es.

| Verfahren | Reichweite | Server nötig | Traffic | Schwächen |
|---|---|---|---|---|
| Cache der Records | bekannte Peers | nein | 0 | nur wer schon einmal da war |
| mDNS (SPEC 2, Schritt 2) | LAN | nein | wenige 100 Byte pro Anfrage, nur im LAN | nur LAN; Multicast in manchen Netzen gesperrt (WLAN-Isolation, Docker, Kubernetes) |
| `$lookup` bei bekannten Peers bzw. Relay (Schritt 4) | so weit die Bekannten reichen | einige gut erreichbare Peers | 1 Aufruf | braucht mindestens einen bekannten, erreichbaren Peer |
| pkarr (Schritt 3, optional) | weltweit | eigener HTTP-Relay (die Mainline-DHT ist seit 4d.8 ein eigener Schalter, standardmäßig aus, Abschnitt 69) | ~1 KB pro Abfrage über Relay | Go ohne Bibliothek; Record höchstens 1000 Byte (ohne `static-ek`); sichtbar, *dass* ein Schlüssel veröffentlicht |
| eigene Kademlia-DHT (neu, Vorschlag) | weltweit im eigenen Netz | nein, nur Bootstrap-Peers | ständiger Grundverkehr, ~13 KB pro Suche (20.3) | Sybil- und Eclipse-Angriffe, Grundverkehr, IP-Adressen aller Teilnehmer sichtbar |

Früher stand hier: Mit pkarr sei eine Kademlia-DHT schon vorgesehen, weil pkarr die
Records in der Mainline-DHT von BitTorrent ablegt. **Entschieden 2026-12-21: Die
Mainline-DHT wird nicht genutzt** (Metadaten bei fremden Knoten, keine Kontrolle über
Verfügbarkeit). pkarr bleibt nur mit eigenen Relays; die weltweite Suche übernimmt die
eigene DHT (Phase 4d). **Geändert 2026-12-22 (DQ9, umgesetzt in 4d.8):** Es gibt sie als eigenen
Schalter `mainline`, standardmäßig aus und nur als Client, für Netze ohne einen einzigen eigenen Server.
Die Gründe von damals gelten weiter; darum sagen Befehl und App, wer dabei zusieht (Abschnitt 69, SPEC 2.5).

### 20.2 Vorschlag

1. **mDNS bleibt** für das LAN (Standard an). Es kostet fast nichts und funktioniert
   ohne Internet.
2. **pkarr nur mit eigenen Relays** (optional, Standard aus, 14.2); keine öffentlichen Relays
   (2026-12-21). Die Mainline-DHT nur auf ausdrücklichen Wunsch (seit 4d.8, Abschnitt 69).
3. **Eigene Kademlia-DHT als Phase 4d** (entschieden 2026-12-21; früher: Option, nur wenn sich zeigt, dass
   `$lookup` plus pkarr nicht reichen, z. B. für große Netze ohne Relays oder wenn die
   Mainline-DHT nicht erreichbar ist. Ohne libp2p, im eigenen Format.
4. Für Container und Kubernetes, wo Multicast oft fehlt: **Bootstrap-Liste** aus Tickets
   bzw. ein Kubernetes-Headless-Service als Einstieg, danach `$lookup`.

### 20.3 Skizze einer eigenen DHT (falls Punkt 3 kommt)

- **Schlüssel**: Knoten-ID = BLAKE2s-256(`"alligator/2 dht"` ‖ peer-id). Ein Record
  liegt unter einem **verdeckten Schlüssel**, der täglich wechselt:
  BLAKE2s-256(key = `k_net`, `"dht"` ‖ peer-id ‖ uint32be(Tag)). Wer den `appKey` nicht
  kennt, kann nicht nach einer Peer-ID suchen und sieht nicht, wessen Record er speichert.
- **Wert**: der Adress-Record, verschlüsselt wie bei pkarr (ChaCha20-Poly1305 mit einem
  Schlüssel aus `k_net` und peer-id). Speichernde Knoten prüfen nur Größe und Ablauf;
  der Suchende prüft die Signatur (SPEC 2).
- **Parameter**: k = 20 Kontakte pro Bucket, α = 3 parallele Anfragen, 256-Bit-IDs.
  Records werden stündlich neu veröffentlicht, TTL 24 h; Buckets ohne Verkehr werden
  stündlich aufgefrischt.
- **Transport: UDP ohne Handshake**, eine Anfrage, eine Antwort (≤ 1200 Byte, passt
  ohne Fragmentierung). Über Noise wäre jede Suche teuer, weil sie rund 10 fremde Knoten
  anspricht: im Profil `pq` 10 × 4720 Byte warm bzw. 10 × 9632 Byte kalt (≈ 50–100 KB).
  Die DHT braucht keinen vertraulichen Kanal, weil die Records signiert und
  verschlüsselt sind.
- **Kosten** (Netz mit 10 000 Knoten, ~10 Anfragen pro Suche): Suche ≈ 10 × (100 +
  1200) Byte ≈ **13 KB**. Grundverkehr pro Knoten ≈ 14 Auffrischungen pro Stunde plus
  Neuveröffentlichung an 20 Knoten ≈ 200 KB pro Stunde. Zum Vergleich: mDNS ≈ 0,
  `$lookup` ≈ 100 Byte.
- **Schutz**:
  - Gegen Verstärkungsangriffe (gefälschte Absender-IP): Eine Antwort ist höchstens 3×
    so groß wie die Anfrage, außer die Anfrage enthält ein **Token** aus einer früheren
    Antwort (wie BEP 5); `store` nur mit Token.
  - Gegen Sybil- und Eclipse-Angriffe: höchstens 2 Kontakte pro /24 (IPv4) bzw. /48
    (IPv6) pro Bucket; alte, erreichbare Kontakte werden nicht verdrängt (Kademlia-LRU);
    Suche über d = 3 getrennte Pfade (S/Kademlia), Ergebnis = Record mit höchster `seq`
    und gültiger Signatur.
  - Grenzen wie in 9.2: Anfragen pro IP und Minute, gespeicherte Records pro IP.
- **Datenschutz**: Wer an der DHT teilnimmt, macht seine IP-Adresse allen Teilnehmern
  sichtbar. Darum wie pkarr **standardmäßig aus** (14.2), in Metadaten-Stufe 2 aus, und
  im Verzeichnis der Bearbeitungen aufführen (14.5).

### 20.4 Offene Fragen an dich

- E1: Reicht für den Anfang mDNS + `$lookup` + pkarr (Empfehlung), und die eigene DHT
  kommt nur bei Bedarf als Phase 4b?
- E2: Soll die Bootstrap-Liste für Kubernetes (Headless-Service) schon in Phase 4?

Antwort zu E1 (2026-12-21): mDNS, `$lookup` und pkarr sind gebaut (4.5–4.7); die eigene
DHT kommt fest als **Phase 4d** nach NAT und Relay (Phase 4b).

## 21. Befunde aus Schritt 2.1: Zustandsautomat – ✅ übernommen in SPEC 0.13 (6.2, 6.3, Anhang E)

Der Automat ist in allen drei Sprachen eine reine Funktion `StepCall` / `stepCall` /
`step_call`: Zustand + Ereignis → neuer Zustand, zu sendende Frames, Meldung an die
Anwendung und ein lokaler Fehler (`blocked` = kein Credit, `invalid` = Aktion nicht
erlaubt). Die Erwartungen in `vectors/call-states.json` stammen aus einem vierten,
eigenen Modell. Credits stecken mit im Automaten (`out`, `in`, verarbeitete Items),
damit 2.2 nur noch das Warten und die Verbindung ergänzen muss.

Diese Punkte lässt Anhang E offen; so sind sie umgesetzt:

| Nr. | Befund | Vorschlag für die SPEC | Abschnitt |
|---|---|---|---|
| Z1 | Der Aufgerufene kennt in Anhang E nur OFFEN. Nach dem `DONE` des Aufrufers braucht er aber EINGABE_ZU, sonst nimmt er weitere `ITEM`s an. | Zustand EINGABE_ZU auch beim Aufgerufenen; `ITEM` in EINGABE_ZU → `ERROR 400`. | Anhang E |
| Z2 | `DONE` des Aufrufers ohne Input-Bit oder ein zweites `DONE`: nicht geregelt. | Ignorieren (schadet nicht, kostet keinen Abbruch). | Anhang E |
| Z3 | Credits addieren sich unbegrenzt. Ein Peer kann mit vielen `CREDIT [id, 2^53 − 1]` den Zähler in Go und Rust überlaufen lassen. | Credits und erlaubte Items sättigen bei 2^53 − 1. | 6.3 |
| Z4 | Neue Credits nur für offene Richtungen: Nach dem `DONE` der Eingabe vergibt der Aufgerufene keine mehr, und ein `CREDIT` für die geschlossene Eingabe ignoriert der Aufrufer. | So aufnehmen. | 6.3 |
| Z5 | Der Aufgerufene endet, während der Aufrufer noch sendet (`DONE`/`ERROR` in OFFEN): Der Aufruf ist sofort ZU, weitere `ITEM`s des Aufrufers sind lokal ungültig. | Klarstellen in 6.2 („beendet den ganzen Aufruf“ gilt auch bei offener Eingabe). | 6.2, Anhang E |
| Z6 | `ERROR` des Aufrufers mit einem anderen Code als 499 (z. B. 400 nach einer Verletzung) bestätigt der Aufgerufene ebenfalls mit `ERROR 499`. | So aufnehmen (6.2 sagt „ein `ERROR` des Aufrufers“, ohne Code). | 6.2 |
| Z7 | `DONE` des Aufgerufenen trägt immer ein Ergebnis, auch `null`. Ein `DONE` ohne Ergebnis gilt beim Aufrufer als Ergebnis `null`. | Klarstellen. | 6.2 |
| Z8 | Endet der Handler nach einem Abbruch, wird sein Ergebnis verworfen; ein zweiter Abbruch durch die Anwendung sendet kein zweites `ERROR`. | Klarstellen in Anhang E (Ereignisse in ZU bzw. ABBRUCH). | Anhang E |
| Z9 | Die Startwerte hängen von Rolle und kind ab: Der Aufrufer hat Credits nur mit Input-Bit, der Aufgerufene nur mit Output-Bit; „erlaubte Items“ entsprechend umgekehrt. | Als Satz in 6.3. | 6.3 |

## 22. Befunde aus Schritt 2.2: Credits in der Verbindung – ✅ übernommen in SPEC 0.14 (C1 wird in 2.6 umgesetzt, C5 mit einer CI)

Umgesetzt: Jeder Aufruf (auch kind 0) läuft jetzt über den Automaten aus 2.1. Empfangene
ITEMs liegen in einem Puffer pro Aufruf, bis die Anwendung sie abholt; „verarbeitet“
heißt „abgeholt“. Ohne Credit wartet der Sender. Vorläufige Funktionen (die Form der
API kommt in 2.4 bis 2.5r): Go `OpenStream`/`OpenStreamName`, `StreamSend`,
`StreamCloseSend`, `StreamRecv` (io.EOF am Ende), `StreamResult`, `StreamCancel`;
TypeScript `openStream`, `streamSend`, `streamCloseSend`, `streamRecv`
(`{ done: true }` am Ende), `streamResult`, `streamCancel`; Rust dieselben Namen, Abbruch
auch durch `drop` des Streams. Handler für Streams: Go `ServiceMethod.Stream`, TS
`stream`, Rust `stream_handler(kind, …)`.

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| C1 | **Speicher pro Verbindung**: Ein Peer kann pro Aufruf 16 Items à knapp 64 KB in den Puffer legen, bei 64 Aufrufen also bis zu 64 MB. Die Grenze „gepufferte Bytes pro Verbindung 8 MB“ aus 9.2 ist noch nicht umgesetzt. | In 2.6 umsetzen: Über 8 MB liest die Verbindung nicht mehr vom Socket, bis die Anwendung Items abholt. Kein Deadlock, weil das Abholen den Puffer leert. | 9.2, Schritt 2.6 |
| C2 | **„Verarbeitet“** ist in 6.3 nicht definiert. Umgesetzt als „von der Anwendung abgeholt“; sonst hätte ein Empfänger, der Items nur puffert, keinen Gegendruck. | In 6.3: „verarbeitet = an die Anwendung übergeben“. | 6.3 |
| C3 | **Ende eines Streams beim Aufrufer**: Das Lesen meldet zuerst alle gepufferten Items, dann das Ende (bzw. den Fehler); das Ergebnis kommt getrennt. Ein Fehler des Aufgerufenen verwirft also keine Items, die schon da sind. | So in 2.4–2.5r übernehmen. | API |
| C4 | **Abbruch beim Aufgerufenen in Rust**: Der Task des Handlers wird abgebrochen (das Future verworfen); Aufräumen geht nur über `Drop`. In Go und TS sieht der Handler den Abbruch über `ctx` bzw. `signal`. | So lassen (üblich in Rust), in 2.5r dokumentieren. | API |
| C5 | **Kein Race-Detektor unter Windows**: `go test -race` braucht cgo. Ersatz: Aufruf- und Stream-Tests 10× wiederholt, Zugriffe ohne Sperre nur auf unveränderliche Felder (ID, Rolle). | `-race` in einer CI unter Linux, sobald es das GitHub-Repo gibt. | Test |

## 23. Befunde aus Schritt 2.3: NOTIFY – ✅ übernommen in SPEC 0.15 (Hook aus N4 kommt in 2.4–2.5r)

Umgesetzt: Ein `NOTIFY` an eine Methode mit kind 4 startet deren Handler, das Ergebnis
wird verworfen. Alles andere wird still verworfen (L11). Senden: Go `Notify`/`NotifyName`,
TS `notify`/`notifyName`, Rust `notify`/`notify_name`; Handler: Go `Kind: KindNotify`,
TS `kind: KIND.notify`, Rust `notify_handler(…)`. `NOTIFY [0, 8, ["hi"]]` hat 7 Byte
Klartext (Methoden-IDs 8 bis 23 kosten 1 Byte, ab 24 zwei).

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| N1 | **NOTIFY ohne Grenze**: 6.5 zählt nur Aufrufe „ab dem `CALL`“. Ein Peer könnte mit `NOTIFY`s beliebig viele Handler gleichzeitig starten. Umgesetzt: Ein laufender NOTIFY-Handler zählt als offener eingehender Aufruf, bis er endet; über der Grenze wird ein `NOTIFY` still verworfen, ein `CALL` bekommt 429. | In 6.5: „Ein `NOTIFY` zählt als offen, solange sein Handler läuft.“ (MUSS) | 6.5 |
| N2 | **Verbindungsende**: Was mit laufenden NOTIFY-Handlern passiert, ist nicht geregelt. Umgesetzt: Sie werden abgebrochen, wie Handler von Aufrufen. | In 6.2: SOLL abgebrochen werden. | 6.2 |
| N3 | **Leerlauf**: Laufende NOTIFY-Handler halten die Verbindung offen; sonst würde der Leerlauf-Timeout sie über N2 abbrechen. | In 9.2 bei „ohne offene Aufrufe schließen“ ergänzen. | 9.2 |
| N4 | **Rückmeldung an den Sender**: Ein `NOTIFY` hat keine Antwort, auch nicht bei falscher Adresse oder fehlender Berechtigung. Über den Namen prüft die Bibliothek das kind lokal (Manifest) und meldet einen Fehler ohne zu senden; über die ID nicht. Ergebnis, Fehler und Absturz eines NOTIFY-Handlers verschwinden still. | API (2.4–2.5r): Fehler des Handlers lokal protokollierbar machen (Hook), nicht senden. | API |

## 24. Befunde aus Schritt 2.4: API in TypeScript – ✅ übernommen in SPEC 0.16 (A1 und A5 als Vorgabe für 2.5/2.5r; TS-Handler werden in 2.5 auf `(call, in, out)` umgestellt)

Umgesetzt in `js/src/api.ts` (Beispiel: `node examples/streams.ts`):

```ts
const n = await call(conn, "add", [1, 2]);                 // kind 0
await notify(conn, "log", ["hi"]);                          // kind 4
const s = source(conn, "count", [10]);                      // kind 2
for await (const x of s) …; const r = await s.result;
const sum = await sink(conn, "sum", [], [1, 2, 3]);         // kind 1, auch async iterable
const d = duplex(conn, "pipe"); await d.send(1); await d.close(); for await (const y of d) …
```

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| A1 | **Freie Funktionen statt `conn.call()`**: Der Plan schreibt Methoden am Verbindungsobjekt; der vereinbarte Code-Stil heißt freie Funktionen auf einfachen Daten. Umgesetzt als `call(conn, …)` usw. | Texte von 2.5 und 2.5r anpassen: Go `alligator.Open(ctx, conn, name, args…)`, Rust `open(&conn, name, args)`, ebenfalls frei. | PLANUNG 4.2 |
| A2 | **Abbruch mit vollem Puffer**: Nach einem Abbruch über `signal` lieferte das Lesen erst noch gepufferte Items und meldete dann „Stream geschlossen“ statt `AbortError`. Behoben: Lesen und Senden prüfen das Signal vor jedem Schritt; das entspricht 6.2 („ein eigener Abbruch verwirft sie“). | erledigt | Code |
| A3 | **Name oder ID**: Über den Namen prüft die Bibliothek das kind (SPEC 6.2) und meldet z. B. „count ist source, nicht call“ mit 400, ohne zu senden; über die ID nicht (es gibt evtl. kein Manifest). `notify` aus `rpc.ts` heißt jetzt `notifyId`, damit `notify` aus der API beides annimmt. | so lassen | API |
| A4 | **Ergebnis und `break`**: `break` in `for await` bricht ab (499); `.result` lehnt dann mit dem Abbruch ab. Wer `.result` nie abholt, bekommt keine Warnung „unhandled rejection“. Items lassen sich nur einmal lesen. | so lassen, in die Doku | API |
| A5 | **Handler-Seite**: Handler bleiben `stream: (call, s, signal)` mit `items(s)` und `streamSend(s, v)`. Der Plan für Go/Rust beschreibt Handler als `(ctx, args, in, out)`. | Entscheiden, ob alle drei Sprachen dieselbe Form bekommen; Vorschlag: `(call, in, out)` mit `in` als iterable und `out.send`, in 2.5/2.5r einheitlich. | API |
| A6 | **Hook `onHandlerError`** (N4): meldet Fehler von NOTIFY-Handlern und alles, was als `ERROR 500` hinausgeht; Fehler mit sendbarem Code (z. B. 1001) nicht. Go und Rust folgen in 2.5/2.5r. | wie umgesetzt | API |

## 25. Befunde aus Schritt 2.5: API in Go – ✅ übernommen in SPEC 0.17

Umgesetzt in `go/api.go` (Beispiel: `go run ./examples/streams` im Ordner `go`):

```go
n, err := alligator.Call(ctx, conn, "add", 1, 2)                     // kind 0
err = alligator.Notify(ctx, conn, "log", "hi")                       // kind 4
s, err := alligator.Source(ctx, conn, "count", 10)                   // kind 2
for v, err := range alligator.Items(ctx, s) { … }
r, err := alligator.StreamResult(ctx, s)
sum, err := alligator.Sink(ctx, conn, "sum", nil, slices.Values(xs)) // kind 1
d, err := alligator.Duplex(ctx, conn, "pipe")                        // kind 3: StreamSend, StreamCloseSend, Items
// Handler kind 1 bis 3:
Stream: func(ctx context.Context, req wire.Request, in iter.Seq2[any, error], out func(any) error) (any, error)
```

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| G1 | **Namenskonflikt in Go**: Die Funktion `Call` und der bisherige Typ `Call` (eingehender Aufruf für den Handler) können nicht gleich heißen. Der Typ heißt jetzt `Request` (wie `http.Request`); in TS und Rust bleibt `Call`. | In SPEC 6 (Form der Bibliotheken) vermerken. | SPEC 6 |
| G2 | **Kein Objekt mit Methoden**: `Source` und `Duplex` liefern `*Stream`; Lesen über `Items(ctx, s)` (`iter.Seq2`), Senden über `StreamSend`/`StreamCloseSend`, Ergebnis über `StreamResult`. So bleibt es bei freien Funktionen. | so lassen | API |
| G3 | **Name oder ID** als Typparameter `string | int | uint64`; ungetypte Zahlen werden zu `int`, darum ist `int` dabei. Argumente sind variadisch (`Call(ctx, conn, "add", 1, 2)`), bei `Sink` als `[]any` vor der Eingabe `iter.Seq[any]`. | so lassen | API |
| G4 | **Alte Funktionen**: `Invoke`, `InvokeName`, `OpenStream` bleiben als untere Ebene; `NotifyName` ist entfallen, `Notify` nimmt Name oder ID. | so lassen | API |
| G5 | **Handler-Form vereinheitlicht** (A5): Go `(ctx, req, in, out)`, TS jetzt `(call, input, output, signal)`; `in` ist bei kind 2 leer, `out` meldet bei kind 1 einen Fehler. Abbruch: Go über `ctx`, TS über `signal`. | In SPEC 6 die Reihenfolge pro Sprache nennen. | SPEC 6 |
| G6 | **Abstürze**: Ein `panic` im Handler geht als `ERROR 500` hinaus (ohne Text) und an `OnHandlerError` als „Handler abgestürzt: …“; ebenso bei NOTIFY. Lesen und Senden prüfen `ctx` jetzt vor jedem Schritt (SPEC 0.16). | wie umgesetzt | Code |

## 26. Befunde aus Schritt 2.5r: API in Rust – ✅ übernommen in SPEC 0.18 (Standard-Hash aus R5 kommt in 2.6)

Umgesetzt in `rust/src/api.rs` (Beispiel: `cargo run --example streams` im Ordner `rust`):

```rust
let n = call(&conn, "add", vec![int(1), int(2)]).await?;      // kind 0
notify(&conn, "log", vec![text("hi")]).await?;                // kind 4
let s = source(&conn, "count", vec![int(10)]).await?;         // kind 2
while let Some(v) = stream_recv(&s).await? { … }
let r = stream_result(&s).await?;                             // drop(s) bricht ab: 499
let sum = sink(&conn, "sum", vec![], (1..=100).map(int)).await?; // kind 1
let d = duplex(&conn, "pipe", vec![]).await?;                 // kind 3, Senden und Lesen mit tokio::join!
// Handler kind 1 bis 3:
stream_handler(KIND_DUPLEX, |call: Call, input: Input, output: Output| async move { … })
```

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| R1 | **Namen im Handler**: `send` und `recv` gibt es schon (Transport, über `pub use` im ganzen Crate). Die Eingabe heißt darum `Input` mit `input_next`, die Ausgabe `Output` mit `output_send`. | In SPEC 6 (Tabelle Rust) eintragen. | SPEC 6 |
| R2 | **Name oder ID** über `impl Into<MethodRef>`: `&str`, `String`, `u64` und `i32` (damit `call(&conn, 10, …)` ohne Typangabe geht); eine negative ID wird lokal mit 400 abgelehnt. | so lassen | API |
| R3 | **Sink nur mit synchroner Eingabe** (`IntoIterator`), ohne neue Crate. Für Eingaben, die erst nach und nach entstehen: `sink_open`, dann `stream_send` und `stream_close_send`. | so lassen; `futures::Stream` erst, wenn ein Nutzer es braucht | API |
| R4 | **Abbruch nur über `drop`**: Ein verworfener Stream sendet 499; ein Aufruf-Future, das vor dem Öffnen verworfen wird, sendet nichts. Eine Prüfung „vor jedem Schritt“ wie bei Signal/ctx braucht Rust nicht. | so lassen | API |
| R5 | **`Hello::default()` ist ungültig**: Ohne Manifest-Hash mit 16 Byte scheitert der Handshake nur mit „Handshake“. Dasselbe gilt für ein leeres `Hello{}` in Go. **Korrektur beim Übernehmen**: SPEC 7 kennt schon das leere Manifest `80` mit Hash `fc8447d5…`; einen Null-Hash gibt es nicht. Die drei Beispiele sendeten 16 Nullbytes; das fiel nur nicht auf, weil die Gegenseite ihr Manifest nie lädt (sonst hätte sie die Verbindung geschlossen). Beispiele korrigiert. | Standard im HELLO = Hash des leeren Manifests, klare Meldung bei falscher Länge (SPEC 7, 0.18); Code in 2.6 | SPEC 7, Code |
| R6 | **Abstürze**: Ein `panic` geht als `ERROR 500` ohne Text hinaus und als „Handler abgestürzt: …“ an `on_handler_error` (Typ `HandlerErrorHook`, Argumente Methode und `CallError`). Der Test `fehlercodes` hat dabei einen eigenen Fehler sofort gefunden: Der Text des Absturzes ging kurz mit hinaus. | wie umgesetzt | Code |
| R7 | **Alte Funktionen**: `notify` mit ID heißt jetzt `notify_id`, `notify_name` ist entfallen (wie in TS und Go); `invoke`, `invoke_name`, `open_stream` bleiben als untere Ebene. | so lassen | API |

## 27. Befunde aus Schritt 2.6: Verbindungsverwaltung – ✅ übernommen in SPEC 0.19 (P6 im Code: Transportpuffer in TS 256 KB)

Umgesetzt in allen drei Sprachen (TS `js/src/pool.ts`, Go `go/pool.go`, Rust `rust/src/pool.rs`):

```ts
const pool = createPool(selfId, (peer) => dialPeer(peer));        // Wählen gibt die Anwendung vor
serveNode(service, { …, onConn: (c) => poolAdd(pool, c) });       // angenommene kommen dazu
const conn = await poolGet(pool, peerId);                         // bevorzugte oder neu gewählt
```

Go: `NewPool`, `PoolAdd`, `PoolGet(ctx, …)`, `PoolClose`; Rust: `new_pool`, `pool_add`,
`pool_get(&pool, &peer).await`, `pool_close`. Abbau einzeln: `drainRpc` / `DrainRPC` /
`drain_rpc`. Budget: Einstellung `maxBufferedBytes` / `MaxBufferedBytes` /
`max_buffered_bytes`, Stand über `bufferedBytes`.

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| P1 | **Wettlauf beim Abbau**: Die Gegenseite kann noch über die unterlegene Verbindung rufen, bevor sie selbst von der zweiten weiß. Schließt man sofort bei null offenen Aufrufen, scheitert dieser Aufruf mit 502. Umgesetzt: Eine Verbindung im Abbau nimmt weiter Aufrufe an und schließt erst, wenn keine Aufrufe offen sind **und** 2 s lang nichts kam oder ging. | SPEC 5.2 ergänzen: Im Abbau werden ankommende Aufrufe weiter bedient; schließen erst nach einer kurzen Wartezeit ohne Verkehr (SOLL, Vorschlag 2 s). Ein Aufruf, der trotzdem verloren geht, endet wie jeder bei Verbindungsende mit 502 (6.2). | SPEC 5.2 |
| P2 | **Gleicher Initiator**: Baut derselbe Peer neu auf (z. B. nach einem Netzwechsel), haben beide Verbindungen denselben Initiator; L9 entscheidet dann nicht. Umgesetzt: die jüngste gewinnt. Sehen beide Seiten eine andere als jüngste, baut jede die andere ab; das endet trotzdem mit einer Verbindung, weil die abgebaute nach P1 schließt und dann wegfällt. | SPEC 5.2: bei gleichem Initiator bleibt die neuere. | SPEC 5.2 |
| P3 | **Pool wählt nicht selbst**: Wie man einen Peer erreicht (Adresse, Discovery, Relay), weiß der Pool nicht; die Anwendung gibt eine Wählfunktion. Gleichzeitige `poolGet` zum selben Peer wählen nur einmal, ein Fehler beim Wählen kommt bei allen Wartenden an. Die Grenze von 4 Verbindungen pro Peer-ID (9.2) prüft weiter der Listener. | so lassen; die Wählfunktion füllt Phase 3 (Discovery) | API |
| P4 | **Byte-Budget ist eine Schätzung** aus dem decodierten Wert (Bytes und Text mit Länge, sonst wenige Byte), nicht die genaue CBOR-Länge. Über dem Budget liest die Verbindung nach der aktuellen Nachricht nicht weiter, also höchstens 65519 Byte darüber. Items eines beendeten Aufrufs zählen nicht mehr: Sie gehören dann der Anwendung. | SPEC 6.5: „geschätzt nach der codierten Größe“ erlauben. | SPEC 6.5 |
| P5 | **Gegendruck trifft die ganze Verbindung**: Solange gepausiert ist, kommen auch DONE, ERROR und CREDIT anderer Aufrufe nicht an. Wartet die Anwendung auf das Ergebnis eines anderen Aufrufs, bevor sie die Items abholt, blockiert sie sich selbst. Der Test zeigt genau das (Antwort auf `who` kommt erst nach dem Abholen). In der Praxis selten: Ein Stream hält höchstens 16 Items (~1 MB), erst mehr als 8 volle, nicht abgeholte Streams erreichen 8 MB. | SPEC 6.5 / 9.2: Hinweis für Anwendungen ergänzen (Items abholen, bevor man auf andere Aufrufe derselben Verbindung wartet). | SPEC 6.5 |
| P6 | **TS liest doppelt vor**: Der Transport in TS hat für noch nicht entschlüsselte Nachrichten einen eigenen Puffer von 8 MB, erst dann pausiert er den Socket. Im schlimmsten Fall hält eine TS-Verbindung also 16 MB. Go und Rust lesen nur eine Nachricht im Voraus. | Puffer des TS-Transports auf wenige Nachrichten senken (Vorschlag 256 KB); keine Änderung an der SPEC | Code TS |
| P7 | **Standard-Hash umgesetzt** (R5, SPEC 7): Ohne Manifest-Hash sendet das HELLO den Hash des leeren Manifests (TS: Feld weglassen, Go: `nil`, Rust: leerer `Vec` bzw. `Hello::default()`). Eine falsche Länge gibt eine klare Meldung („manifestHash muss 16 Byte haben …“; Rust: `HelloError::ManifestHashLength`). Die drei Beispiele brauchen den Hash nicht mehr anzugeben. | wie umgesetzt | Code |

## 28. Befunde aus Schritt 2.7: Fuzzing – ✅ übernommen in SPEC 0.20 (F2 in 4 und 5.4, F3–F5 in A.5, F6 in Zeile 2.8)

Ziele in allen drei Sprachen: CBOR-Wert, Frames, HELLO, Manifest, Peer-ID und der
Zustandsautomat (Anhang E). Startkorpus sind die Testvektoren. Geprüft wird: kein
Absturz, kein Hänger, und was ein Decoder annimmt, codiert der Encoder wieder zu genau
denselben Bytes (SPEC 5.4). Für den Automaten gelten: nie mehr ITEMs angenommen als
Credits vergeben, nie mehr gesendet als Credits da waren, ZU bleibt ZU und sendet nichts
mehr, jeder Frame trägt die ID des Aufrufs, das Empfangsfenster bleibt ≤ 16.

```
go test -run '^$' -fuzz '^FuzzFrames$' -fuzztime 60s .        # Go, Ordner go
FUZZ_ITERS=200000 FUZZ_SEED=7 node --test src/fuzz.test.ts    # TS, Ordner js
FUZZ_ITERS=1000000 cargo test --release --test fuzz           # Rust, Ordner rust
go run ./cmd/fuzzcorpus                                        # Korpus → vectors/fuzz-corpus.json
```

| Ziel | Go (60 s, abdeckungsgesteuert) | Rust (2 × 1 Mio.) | TS (200 000) |
|---|---|---|---|
| CBOR-Wert | 3,0 Mio., 327 im Korpus | ok | ok |
| Frames | 3,3 Mio., 273 | ok | ok |
| HELLO | 2,9 Mio., 370 | ok | ok |
| Manifest | 3,1 Mio., 219 | ok | ok |
| Peer-ID | 2,8 Mio., 91 | ok | ok |
| Automat | 3,9 Mio., 211 | ok | ok |

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| F1 | **Kein Fehler in den Bibliotheken gefunden**: kein Absturz, kein Hänger, keine Eingabe, die anders codiert zurückkommt; die Invarianten des Automaten halten auch mit Credits bis 2^53−1. Riesige Längenangaben (z. B. Array mit 2^40 Elementen, unbestimmte Länge) lehnen alle drei Sprachen sofort und ohne nennenswerten Speicher ab (fester Test in allen drei). | so lassen | – |
| F2 | **HELLO ist nicht eindeutig**: Der erste Fund des TS-Fuzzers war ein HELLO mit einem Byte ≠ 0 im `pad`. Das ist richtig so: Nach SPEC 4 ignoriert der Empfänger Inhalt und Länge von `pad`. Angenommene HELLO-Bytes kommen darum nicht gleich zurück; geprüft wird dort, dass das Ergebnis stabil codiert. Unschädlich, weil das HELLO verschlüsselt ist und nirgends gehasht wird. | SPEC 4 / 5.4 klarstellen: „kanonisch“ gilt für Werte, Frames und Manifest; beim HELLO nur für die Felder vor `pad`. | SPEC 4, 5.4 |
| F3 | **Werkzeuge**: `cargo-fuzz` braucht Rust nightly und libFuzzer (unter Windows nur experimentell), `fast-check` wäre ein neues npm-Paket. Umgesetzt stattdessen: Go abdeckungsgesteuert mit Bordmitteln, TS und Rust mit einem kleinen eigenen Mutator (geseedet, ein Fund lässt sich mit demselben `FUZZ_SEED` nachstellen), ohne neue Abhängigkeit. | Abdeckungsgesteuertes Fuzzing für Rust (`cargo-fuzz`) in der Linux-CI, zusammen mit dem Race-Detector aus C5; `fast-check` nicht nötig. Zeile `fuzz/` in der Ordnerstruktur (3.1) entsprechend ändern. | PLANUNG 3.1, CI |
| F4 | **Gegenprüfung über alle Sprachen**: `vectors/fuzz-corpus.json` enthält 833 Eingaben aus dem Go-Korpus mit Entscheidung und neu codierten Bytes; TS und Rust entscheiden alle gleich. Der Korpus besteht fast nur aus abgelehnten Eingaben (Manifest 0, HELLO 1 angenommen): Abdeckungsgesteuertes Fuzzing sucht neue Fehlerpfade. Angenommene Eingaben decken die normalen Vektoren ab. | Korpus in der CI nach längeren Läufen neu erzeugen; als Vektor-Datei im Repo lassen | Vektoren |
| F5 | **60 s pro Ziel sind kurz**: Für die Abnahme „kein Hänger“ reicht das als Rauchtest, nicht als Nachweis. | In der CI nachts 10 min pro Ziel und Sprache; Funde landen in `go/testdata/fuzz` bzw. als Seed im Test. | CI |
| F6 | **Rest aus der Abnahme Phase 2** (Abschnitt 4.3): Grenzen aus B5, S1, S3 mit Lasttests, langsamer Leser und Abbruch-Stürme sind noch nicht geprüft. Der langsame Leser ist mit dem Byte-Budget-Test aus 2.6 teilweise abgedeckt. | in 2.8 zusammen mit der Interop-Matrix für Phase 2 | 2.8 |

## 29. Befunde aus Schritt 2.8: Interop Phase 2 und Lasttests – ✅ übernommen in SPEC 0.21 (I1 in 5, I2 in A.4, I5–I6 in A.5, I6 auch in A.2 Phase 6)

Die Test-Peers aller drei Sprachen haben dieselben Methoden 10–19 (`count`, `sum`,
`pipe`, `note`, `ticks`, `stats`, `slow`, `hold`, `his`, `stuck`); die Zähler gelten pro
Prozess, der Client prüft darum Differenzen. `node interop/run.ts` ergänzt die Matrix aus
1.9 um zwei Spalten und zwei Prüfungen pro Server:

| Prüfung | Ergebnis |
|---|---|
| Phase 2 (Client `--phase2`) | 18/18 ok, beide Profile, je 2–4,5 s |
| Stream-Bytes (100 × `"hi"`, Differenz zu 0 Items) | TS- und Rust-Server **6 Nachrichten, 709 Byte**; Go-Server 6–11 Nachrichten, 709–799 Byte |
| Rohe Frames (Client TS) | alle 6 Server: 17 Items ohne Credit → `ERROR 400`; nach `ERROR 499` genau ein `ERROR 499` zurück, danach trägt dieselbe ID nur `ITEM`s und `DONE` des neuen Aufrufs |
| Last S1 (Standardgrenzen, classic) | alle 3 Server: 12 Handshakes auf einmal → 10 angenommen, eine Sekunde später 6 → 16 offen, die 17. abgelehnt, nach dem Schließen wieder angenommen |

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| I1 | **TS bündelte die Items eines Handlers nicht** (behoben): Ein Handler, der Item für Item mit `await` sendet, gibt zwischen zwei Items nur Microtasks ab. Die Warteschlange wurde per `queueMicrotask` geleert, also ging jedes Item in einer eigenen Noise-Nachricht hinaus: 100 × `"hi"` = 100 Nachrichten und 2401 Byte statt 6 und 709. Jetzt leert `setImmediate` die Warteschlange nach dem Durchlauf der Ereignisschleife; alle 79 TS-Tests und die Matrix bestehen, die Bytes aus Phase 1 bleiben gleich. | SPEC 5 präzisieren: „im selben Tick“ heißt „bevor die Laufzeit wieder auf Eingaben wartet“; eine Implementierung SOLL Items, die ein Handler nacheinander sendet, ohne dass dazwischen etwas vom Netz kommt, zusammen hinausschicken. Satz in A.x „JS fasst einen Tick zusammen“ anpassen. | SPEC 5, A |
| I2 | **Go bündelt je nach Zeitablauf unterschiedlich** (6–13 Nachrichten bei 100 Items): Der Schreiber-Goroutine leert die Warteschlange, sobald sie Arbeit hat; ob der Handler schon weitere Items eingereiht hat, hängt vom Scheduler ab. Die Bytes bleiben klein (höchstens rund 90 Byte mehr). | so lassen; in der Matrix gilt eine Grenze von höchstens 20 Nachrichten. Als Basis für Phase 6 gilt **6 Nachrichten, 709 Byte**. | Phase 6 |
| I3 | **Langsamer Leser: Speicher beim Sender = Credit-Fenster**, in allen 9 Kombinationen genau 16 erzeugte Items, nach 8 gelesenen genau 24. Der Handler wartet in `output_send`, es wird nichts gepuffert. | so lassen | – |
| I4 | **Abbruch und Abbruch-Sturm**: Nach `ERROR 499` kommt genau ein abschließendes `ERROR 499`, ohne späte Items (im rohen Test waren alle Credits verbraucht; späte Items im Flug decken die Unit-Tests aus 2.2 ab). 100 abgebrochene Streams beenden alle Handler (`openCalls` zurück auf 1), keine Lecks. In Rust bricht der Abbruch den Handler-Task ab, der Zähler läuft über einen Drop-Guard. | so lassen | – |
| I5 | **429 nur mit Test-Schalter**: Mit Standardwerten wartet der Aufrufer ab dem 65. eigenen Aufruf lokal (SPEC 6.5), der Server sieht nie mehr als 64. Für die Abnahme setzen die Test-Peers `maxOutbound` auf 128. | so lassen (gewollt) | – |
| I6 | **S3 (Byte-Budget) nur in den Unit-Tests**: Die Matrix prüft den langsamen Leser über Credits; das Budget von 8 MB mit großen Items prüfen die Budget-Tests aus 2.6 in jeder Sprache für sich, nicht sprachübergreifend. | sprachübergreifende Last mit großen Items in Phase 6 (Lasttests) | Phase 6 |
| I7 | **Laufzeit der Matrix** steigt von etwa 20 s auf etwa 2 min (65 × `hold(1000)`, Pausen für das Handshake-Fenster). | so lassen; für die CI ist das tragbar | CI |

## 30. Befunde aus Schritt 3.0: Spike Biscuit – ✅ übernommen in SPEC 0.22 (T2–T3 in 8.2, T4–T5 in 9.2, T1/T4/T6 in A.4–A.5, T8 in Zeile 3.1, T9 bleibt offen in A.5)

Bibliotheken: Go `github.com/eclipse-biscuit/biscuit-go/v2` **v2.2.3** (neuer als die
recherchierte 2.2.2; nur Datalog v3.0, `MaxSchemaVersion = 3`), Rust `biscuit-auth`
7.0.0 (vorerst nur für das Beispiel, `dev-dependencies`), JS `@biscuit-auth/biscuit-wasm`
0.7.0 (2,5 MB). Spike-Programme mit denselben Tokens und Fällen in allen drei Sprachen:

```
go run ./cmd/biscuitspike issue|verify|bench <ordner>           # Ordner go
cargo run --example biscuit_spike -- issue|verify|bench <ordner>  # Ordner rust
node spike/biscuit.ts issue|verify|bench <ordner>                 # Ordner js
```

Tokens: `basic` (Authority-Block nach 8.3 mit `holder`, `right`, `right_prefix`,
`group`, Ablauf), `att` (+ Einschränkung auf `kontakte.`), `v31` (+ Check mit `!=`),
`bomb` (40 Facts und eine Regel, die 64 000 Facts erzeugt). Fälle: eigene Methode,
Präfix, Gruppenrecht, fremde Methode, anderer Peer, abgelaufen, `kontakte.geheim`.

| Token | Größe (Go / Rust / JS) | Entscheidung, gleich in allen drei Sprachen |
|---|---|---|
| `basic` | 321 / 319 / 319 Byte | erlaubt: eigene Methode, Präfix, Gruppe; abgelehnt: fremd, anderer Peer, abgelaufen |
| `att` | 485 / 481 / 481 Byte | nur noch `kontakte.*` erlaubt |
| `v31` | – / 500 / 500 Byte | Go: nicht ausstellbar und nicht lesbar; Rust und JS lesen es (Version 6) → mit Regel aus 8.2 abgelehnt |
| `bomb` | 727 / 725 / 725 Byte | überall Grenze überschritten → keine Rechte |

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| T1 | **`biscuit-wasm` geht in Node 24 (Go)**: Der normale Import lädt das WASM über einen ESM-Import; das klappt in Node 24.19 ohne Flag, gibt aber eine ExperimentalWarning aus. Selbst instanziiert (WASM kompilieren, `biscuit_bg.js` und die `snippets/…/inline0.js` als Imports) gibt es weder Flag noch Warnung. Die Bibliothek schreibt beim Start „biscuit-wasm loading“ auf die Konsole. | Laden wie im Spike in einer kleinen Funktion der TS-Bibliothek kapseln; die Konsolenzeile hinnehmen oder beim Laden `console.log` kurz umleiten. A.5-Punkt „ohne Flag laden“ ist erledigt. | TS, SPEC A.5 |
| T2 | **Version 3 zwingend prüfen**: Rust und JS lesen Blöcke bis Version 6 und würden das `v31`-Token gelten lassen, Go lehnt es schon beim Lesen ab. Mit `!=` schreiben Rust und JS Version **6**, nicht 4 wie erwartet. Rust meldet die Version (`block_version(i)`), JS nicht; im Spike liest TS sie mit 40 Zeilen selbst aus dem Protobuf (Biscuit-Felder 2/3 → SignedBlock 1 → Block 3). | SPEC 8.2 bestätigt. Präzisieren: geprüft wird das Feld `version` jedes Blocks, bevor der Authorizer läuft; erlaubt ist genau 3 (v3.0). Bibliotheken prüfen das selbst und verlassen sich nicht auf den Parser. | SPEC 8.2 |
| T3 | **Vorprüfung ohne Bibliothek**: Rust und JS haben Grenzen beim Lesen (`DeserializationLimits`: Größe, Zahl der Blöcke, erlaubte Operatoren), Go hat keine und prüft beim Lesen sofort die Signaturen. S4 verlangt Größenprüfung vor der Signatur. | In allen drei Sprachen dieselbe Vorprüfung über das Protobuf, bevor die Bibliothek das Token sieht: Größe ≤ 4 KB, Blöcke ≤ 8, jede Version = 3. | SPEC 8.2, 9.2 |
| T4 | **Grenzen unterscheiden sich im Standard**: Go 1000 Facts, 100 Iterationen, 2 ms; Rust und JS 1000 Facts, 100 Iterationen, 1 ms und zusätzlich 1000 „Steps“ (nur dort). Die Faktenbombe scheitert überall. 1200 lokale `group_right`-Facts gehen überall durch (gezählt werden nur erzeugte Facts). | Grenzen aus 9.2 immer ausdrücklich setzen (1000, 100, 5 ms), nie den Standard der Bibliothek nehmen. „Steps“ bleiben beim Standard von Rust/JS, weil Go sie nicht kennt; in A.5 vermerken. | Bibliotheken, SPEC 9.2 |
| T5 | **Zeitgrenze und Aufwärmen**: In JS braucht die erste Prüfung nach dem Start etwa 20 ms (WASM wird erst übersetzt) und wird bei 5 ms **fälschlich abgelehnt**; danach etwa 140 µs. Rust 110 µs, Go 690 µs im Mittel, jeweils mit dem Parsen der Policies (der Parser von Go ist langsam); einzelne Ausreißer bis 8 ms. | SPEC 9.2: Ein Knoten SOLL den Authorizer beim Start einmal aufwärmen und Policies und lokale Facts nur einmal parsen. Die Zeitgrenze schützt gegen Ausreißer des Tokens, nicht gegen Last der Maschine. | SPEC 9.2, 3.3 |
| T6 | **Größen**: 319–321 Byte für ein Token nach 8.3, 481–485 Byte mit einer Einschränkung (Doku: 250 bzw. 385 Byte; die Peer-ID mit 34 Byte und der Ablauf-Check kosten mehr). Weit unter der Grenze von 4 KB. Im Handshake geht nur die Referenz (8.7). | Zahlen in SPEC A.4 eintragen | SPEC A.4 |
| T7 | **Widerrufs-IDs** sind in allen drei Sprachen für dasselbe Token gleich (Signatur jedes Blocks). | so lassen; Grundlage für 3.5 | – |
| T8 | **Werkzeug für 3.1**: Weil `biscuit-wasm` in Node gut läuft, kann das Ausstellen in TypeScript passieren, wie in SPEC 11 vorgesehen (`alligator-admin`, signiert nur im lokalen Node-Prozess). Der Parser von Go lehnt `!=` schon beim Ausstellen ab, der von JS nicht. | 3.1 als `alligator-admin` in TS im Monorepo (`alligator/admin`) statt Go-CLI `wire …`; nach dem Ausstellen prüft das Werkzeug mit T2/T3, dass jeder Block Version 3 hat. Zeile 3.1 anpassen. | PLANUNG 3.1 |
| T9 | **Noch nicht im Spike**: ML-DSA-65 für hybride Roots und das PQ-Siegel (8.11), Signatur des Authority-Blocks aus den Bibliotheken herausholen. | in 3.1 bzw. einem kleinen zweiten Spike vor 3.5 | SPEC A.5 |

## 31. Befunde aus Schritt 3.1: alligator-admin und Vorprüfung – ✅ übernommen in SPEC 0.23 (A1 in 7 und 8.3, A2 und A5–A6 in 8.8, A4 in 8.11, A3 in 11.2, A6 und A8 in 11.3, A7–A9 in A.4–A.5; A9 bleibt offen)

Neu: `core/js/src/biscuit.ts` (Vorprüfung, Laden von `biscuit-wasm`), `core/js/src/roots.ts`
(Formate aus 8.1, 8.3, 8.6, 8.8, 8.11, 11.2, 11.3), `core/go/biscuit.go`,
`core/rust/src/biscuit.rs`, Vektoren `token-precheck.json` (Go, `go run ./cmd/vectors`)
und `tokens.json` (TS, `node examples/token-vectors.ts`), dazu das Paket
`alligator/admin` (bindet `@alligator/core` über `file:../core/js` ein, ohne Download).
Im Monorepo liegt jetzt eine `.gitignore` mit `node_modules/`, `*.seed`, `*.root`.

```
alligator-admin root init [--pq|--classic]          # root.root (verschlüsselt) + root.root.id
alligator-admin token issue <peer-id> --right echo --prefix kontakte. --expires 30d --out a.token
alligator-admin token attenuate a.token --only kontakte. --expires 1d --out b.token
alligator-admin token show b.token                  # Blöcke, Ablauf, Siegel, Revocation-IDs
alligator-admin token revoke a.token                # signiert, sammelt in root.root.revocations
```

Messung (Profil `pq`): Token 300 Byte, mit Einschränkung 504 Byte; Textform mit Siegel und
ML-DSA-Schlüssel 8 919 Zeichen; Widerruf 3 540 Byte (classic etwa 190 Byte); Öffnen der
Schlüsseldatei mit Argon2id 64 MiB/t=3 etwa 0,5 s; `root init --pq` 2,3 s.

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| A1 | **Parameter von `biscuit-wasm` unbrauchbar**: `addCodeWithParameters` bricht bei Bytes (Peer-ID) und Datum mit einem WASM-Panic ab, das den Prozess beendet. Das Werkzeug baut den Datalog-Text darum selbst; Namen von Rechten, Präfixen und Gruppen sind auf `[\p{L}\p{N}_.:/-]{0,128}` beschränkt, damit nichts in den Text einbrechen kann. Die SPEC legt für Methodennamen bisher keine Zeichen fest. | SPEC 7: erlaubte Zeichen und Länge von Methoden- und Gruppennamen festlegen (z. B. wie oben, Groß-/Kleinschreibung beachtet, höchstens 128 Byte); Knoten lehnen andere Namen im Manifest ab. | SPEC 7, 8.3 |
| A2 | **COSE-Algorithmus für ML-DSA-65 fehlt**: Für den Widerruf im Profil `pq` (8.8, `COSE_Sign`) braucht die zweite Signatur eine Algorithmusnummer. Verwendet: **−49** (draft-ietf-cose-dilithium, ML-DSA-65); Kontext leer, deterministisch nicht vorgeschrieben. | In 8.8 festlegen: protected `{1: -8}` bzw. `{1: -49}`, Reihenfolge Ed25519 vor ML-DSA, beide MÜSSEN gültig sein; Hinweis, dass −49 aus einem Entwurf stammt. | SPEC 8.8 |
| A3 | **Textform im Profil `pq` ist groß**: 8 919 Zeichen, weil jedes Token Siegel (3 309 B) und ML-DSA-Schlüssel (1 952 B) mitträgt. Für Kopieren und Einfügen geht das, für QR-Codes nicht. Der Schlüssel ist für alle Tokens eines Roots gleich. | In 11.2: `root-pq-key` DARF fehlen, wenn der Empfänger ihn schon hat (z. B. über `trust` oder ein früheres Token); dann sind es etwa 5 300 Zeichen. Klassische Tokens bleiben bei etwa 500 bzw. 800 Zeichen. | SPEC 11.2 |
| A4 | **Siegel überlebt Einschränkung**: Das Siegel deckt `root-id ‖ revocation-id-0`, also nur den Authority-Block. Nach `token attenuate` ist es unverändert gültig (Test). | In 8.11 ausdrücklich sagen: Einschränkungen ändern Block 0 nicht, das Siegel bleibt gültig und wird mitgegeben. | SPEC 8.11 |
| A5 | **`bis` beim Widerruf**: Das Werkzeug setzt `bis` auf den Ablauf aus dem Authority-Block (Einschränkungen können ihn nur verkürzen), ohne Ablauf 0 = für immer; bei Widerruf über eine bloße Revocation-ID ohne `--bis` ebenfalls 0. | In 8.8 als Empfehlung für Werkzeuge aufnehmen. | SPEC 8.8 |
| A6 | **Zustand des Werkzeugs**: `seq` der Widerrufe ergibt sich aus `<root-datei>.revocations` (CBOR-Folge aller signierten Einträge, beim Lesen jeder Eintrag geprüft); doppelte Widerrufe werden abgelehnt. Die SPEC sagt nicht, wo ein Root seine Widerrufe hält. | In 11.3 bzw. 11: Datei neben der Schlüsseldatei beschreiben; `seq` MUSS streng steigen, auch nach Wiederherstellung aus einer Sicherung (sonst gelten neue Einträge als alt). | SPEC 11.3, 8.8 |
| A7 | **Standardgrenzen von `biscuit-wasm` brechen Tests**: Ohne `setLimits` (Standard 1 ms) scheiterte die erste Prüfung im Testlauf gelegentlich (T5). Mit ausdrücklichen Grenzen stabil. | bestätigt SPEC 9.2 („immer ausdrücklich setzen“); nichts zu ändern | – |
| A8 | **Höchstlaufzeit**: Das Werkzeug lehnt `--expires` über 90 Tage ab (8.3) und Passphrasen unter 12 Zeichen. Beim Lesen der Schlüsseldatei werden zu große KDF-Parameter abgelehnt (höchstens 4 GiB, t ≤ 16, p ≤ 8), damit eine fremde Datei keinen unbegrenzten Speicher verlangt. | Grenzen für KDF-Parameter in 11.3 aufnehmen. | SPEC 11.3 |
| A9 | **Noch offen aus T9**: Siegel und `pq`-Widerruf prüft nur TS; Go und Rust haben noch kein ML-DSA. Die Querprüfung deckt darum nur Profil `classic` (Biscuit-Entscheidungen, Revocation-IDs, `COSE_Sign1`). | ML-DSA in Go und Rust mit 3.5 (Widerrufe verteilen) oder einem kleinen Schritt davor; dann `tokens.json` um Profil `pq` erweitern. | PLANUNG 3.5 |

## 32. Befunde aus Schritt 3.2: Konfiguration der Knoten – ✅ übernommen in SPEC 0.24 (K1, K5–K7 in 11.4 und 9.2, K7 auch in 1, K2 in 7 und 8.3, K3 in 8.4, K4 in 8.11, K9 in A.5; K8 bleibt für 3.3)

Neu: `core/js/src/config.ts`, `core/go/config.go` mit `roots.go`, `core/rust/src/config.rs`
mit `roots.rs`; Vektoren `vectors/config.json` (24 Konfigurationen, 14 Texte für
`access.datalog`, erzeugt mit `node examples/config-vectors.ts`); Beispiel
`core/examples/node/` (ohne `node.seed`). In Rust ist `serde_json` jetzt eine normale
Abhängigkeit (war schon da, kein Download).

```json
{
  "v": 1,
  "seed": "node.seed",
  "appKey": "beispiel-netz",
  "profile": "pq",
  "listen": ["/ip4/127.0.0.1/tcp/4100"],
  "roots": ["bqkam…"],
  "mode": "closed",
  "access": "access.datalog",
  "limits": {"tokensPerPeer": 8, "datalogTimeMs": 5}
}
```

| Schlüssel | Pflicht | Standard | Regel |
|---|---|---|---|
| `v` | ja | – | genau 1 |
| `seed` | ja | – | Pfad (relativ zu `node.json`); Datei mit 64 Hex-Zeichen |
| `appKey` | ja | – | 1 bis 256 Byte UTF-8 |
| `profile` | nein | `pq` | `pq` oder `classic` |
| `listen` | nein | `[]` | Multiaddr-Text `/ip4\|ip6\|dns\|dns4\|dns6/<host>/tcp/<port>` |
| `roots` | nein | `[]` | Root-IDs in Textform, keine doppelt; im Profil `pq` keine Roots aus `classic` |
| `mode` | nein | `closed` | `closed` oder `open` (8.10) |
| `access` | nein | `null` | Pfad von `access.datalog` |
| `limits` | nein | 9.2 | 14 Grenzen mit Bereich (z. B. `tokenSize` 256–65 536, `datalogTimeMs` 1–1000, `idleTimeoutS` 0–86 400) |

Fehlercodes: `missing`, `type`, `range`, `format`, `unknown`, `duplicate`, `profile`;
Pfade wie `limits.tokenSize` oder `roots[2]`, sortiert. Beim Start (`--check` oder
`alligator-admin node check`) eine gleiche Zeile in allen drei Sprachen, z. B.
`config ok: profil=pq modus=closed roots=1 facts=4 listen=/ip4/127.0.0.1/tcp/4100`.

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| K1 | **Format gehört in die SPEC**: Damit `alligator-admin` Knoten in allen drei Sprachen gleich einrichten kann (11), muss `node.json` überall gleich gelesen werden; die Vektoren zeigen, dass das geht (alle 38 Fälle in TS, Go und Rust gleich, auch die Fehler). | Neuer Abschnitt SPEC 11.4 „Konfiguration eines Knotens“ mit der Tabelle oben: strenge Schlüssel (unbekannte sind Fehler, damit Tippfehler wie `limit` auffallen), Standardwerte aus 9.2, alle Fehler auf einmal mit Pfad. Bereiche der Grenzen als Tabelle. | SPEC 11.4, 9.2 |
| K2 | **„Buchstaben“ ist über Sprachen nicht gleich**: `\p{L}` (TS, Go) und `char::is_alphabetic` (Rust) unterscheiden sich (Rust zählt z. B. manche Kombinationszeichen und Zahlbuchstaben mit), und jede Sprache bringt eine andere Unicode-Version mit. Für Namen in Tokens und in `access.datalog` gilt darum jetzt nur ASCII: `A–Z a–z 0–9 _ . : / -`. `roots.ts` (3.1) ist angepasst. | SPEC 7 und 8.3: „ASCII-Buchstaben und Ziffern“ statt „Buchstaben, Ziffern“. Umlaute in Methodennamen gehen damit in Tokens nicht; sie wären im Manifest weiter erlaubt, aber nicht einzeln freizugeben. | SPEC 7, 8.3 |
| K3 | **`access.datalog` mit eigenem Parser**: Erlaubt sind nur `group_right("g", "m");` und `group_prefix("g", "p");` mit Kommentaren `//`. So kann keine Regel, kein `check` und keine Policy in die lokalen Facts gelangen, und alle drei Sprachen lesen die Datei gleich (die Biscuit-Parser unterscheiden sich, T8). Der Authorizer bekommt einen kanonischen Text (ein Fact pro Zeile). Fehler nennen die Zeile. Höchstens 10 000 Facts. | SPEC 8.4: Format der lokalen Gruppenrechte normativ, mit Grammatik und Höchstzahl. | SPEC 8.4 |
| K4 | **Classic-Root im Profil `pq` ist nutzlos**: Ein solcher Root kann kein Siegel ausstellen (8.11), seine Tokens gewähren dort nie Rechte. Die Prüfung meldet das als Fehler (`profile`) statt still. Umgekehrt geht ein hybrider Root im Profil `classic` (nur der Ed25519-Teil zählt). | SPEC 8.11: Ein Knoten im Profil `pq` MUSS Roots aus `classic` beim Einrichten ablehnen. | SPEC 8.1, 8.11 |
| K5 | **Zahlen in JSON**: JS kennt `1.0` und `1` nicht getrennt; damit alle gleich entscheiden, gelten in Go und Rust ebenfalls `1.0`, `1e3` und `6.4e1` als ganze Zahlen. | in 11.4 festhalten | SPEC 11.4 |
| K6 | **Adressen zum Lauschen**: Multiaddr als Text, nur `ip4`, `ip6` (ohne Zone `%eth0`, Zonen sind rechnerabhängig) und `dns…` mit `tcp`; eigene Prüfung in jeder Sprache, weil noch keine Multiaddr-Bibliothek eingebunden ist (A.3). Port 0 ist erlaubt (Port vom System). | in 11.4; Multiaddr-Bibliotheken mit Phase 4 | SPEC 11.4, A.3 |
| K7 | **Seed-Datei**: SPEC 1 sagt nur, dass der Seed gespeichert wird. Gewählt: 64 Hex-Zeichen, Leerraum am Ende erlaubt; `alligator-admin node init` schreibt sie mit Modus 600 und nie über eine vorhandene. Unter Unix SOLL ein Knoten warnen, wenn andere die Datei lesen dürfen (noch nicht umgesetzt; unter Windows nicht sinnvoll prüfbar). | SPEC 1 bzw. 11.4: Format der Seed-Datei; Warnung bei zu weiten Rechten | SPEC 1, 11.4 |
| K8 | **Eigener Schlüssel als Root**: Nach 8.1 gehört der eigene Schlüssel implizit zu den Roots. Er steht nicht in `roots`; der Authorizer (3.3) fügt ihn hinzu. | so lassen, in 3.3 umsetzen | PLANUNG 3.3 |
| K9 | **Ablauf beim Start**: Peers in allen drei Sprachen laden mit `--config` Seed, `appKey`, Profil und erste Adresse, `--check` prüft nur; Fehler beenden mit Exit 2 und allen Befunden. Getestet: Server aus derselben `node.json` in TS, Go und Rust haben dieselbe Peer-ID, ein Go-Client verbindet sich mit jedem. | so lassen; im Knoten aus Phase 3b übernehmen | – |

## 33. Befunde aus Schritt 3.3: Authorizer – ✅ übernommen in SPEC 0.25 (Z1–Z3 in 8.2, Z1 auch in 8.6 und 12.3, Z4–Z5 in 9.2, Z6–Z7 in 8.5 und 8.7, Z8 in 8.3, Z9–Z12 in A.5 und Anhang B; Z10 und die Frage aus Z6 bleiben offen)

Neu: `core/js/src/authorizer.ts`, `core/go/authorizer.go`, `core/rust/src/authorizer.rs`
(gleiche Funktionen in allen drei Sprachen: `createAuthorizer`/`NewAuthorizer`/`new_authorizer`,
`addToken`, `authorize`, `revoke`, `removePeer`, `addOwnRoot`, `callFacts`); Vektoren
`vectors/authorizer.json` (erzeugt mit `node examples/authorizer-vectors.ts`). In Rust ist
`biscuit-auth` jetzt eine normale Abhängigkeit (war schon da, kein Download).

Ergebnis von `addToken`: `ok`, `duplicate` (gleiche `token-ref`), `precheck:size|blocks|version|format`,
`root` (kein vertrauenswürdiger Root hat signiert), `revoked`, `seal` (Profil `pq`: Siegel
fehlt oder falsch, Root nicht hybrid), `limit` (mehr als `tokensPerPeer`).

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| Z1 | **Arrays rutschen durch die Versionsprüfung**: biscuit-auth (Rust 7, biscuit-wasm 0.7) schreibt `["a", "b"]` als **Array** (Term-Feld 9, Datalog 3.3), setzt die Blockversion aber auf 3. biscuit-go kennt nur v3.0 und lehnt das Token ab („unsupported id type“); TS und Rust würden es annehmen. Das Beispiel in 8.6 (`["echo", "lb.addrs"].contains($m)`) und das Flow-Token in 12.3 (`[hex:…, hex:…]`) sind darum nicht portabel. Mit `{…}` entsteht eine echte Menge (Feld 7), die alle drei lesen. | SPEC 8.2: Die Vorprüfung MUSS jedes Protobuf-Feld gegen Datalog v3.0 prüfen (Positivliste nach dem Schema von biscuit-go v2.2.3: Term-Typen 1–7, Operationen 0–16 binär und 0–2 unär, Block-Felder 1–6); sonst `token-version`. SPEC 8.6 und 12.3: Mengen mit `{…}`. | SPEC 8.2, 8.6, 12.3 |
| Z2 | **Unbekannte Felder liest Go stillschweigend nicht**: Protobuf überspringt sie. Ein `check all` (v3.1, Feld `kind` im Check) würde in Go zu `check if`, eine Signatur eines Dritten (SignedBlock Feld 4) oder ein Schlüssel mit P-256 (Algorithmus 1) würde nicht beachtet. Die Positivliste aus Z1 lehnt das ab. Ebenso: leere Mengen und Mengen mit gemischten Typen (lehnt biscuit-go ab, biscuit-auth nicht). | mit Z1; 9 neue Fälle in `token-precheck.json` (Array, `check all`, BitwiseAnd, gemischte und leere Menge, P-256, Dritter, Term ohne Inhalt, falscher Wire-Typ); Größen-Fälle füllen jetzt `context` statt eines unbekannten Felds | SPEC 8.2, Anhang B |
| Z3 | **Schreibweise in v3.0**: `==`, `!=`, `!==` und `\|\|` erzeugen in biscuit-auth Blöcke mit Version 4 oder 6 und werden abgewiesen. In v3.0 gehen `===`, `!($a === $b)`, `{…}.contains()` und Alternativen mit `or`. | SPEC 8.6: kurze Liste „so schreiben“ für Einschränkungen | SPEC 8.6 |
| Z4 | **`max_steps` nur in biscuit-auth**: Rust und wasm haben eine vierte Grenze (Schritte, Standard 1000), die biscuit-go nicht kennt. Schon 300 Facts im Token oder 2000 in `access.datalog` überschreiten sie, weil jeder betrachtete Fact zählt; TS und Rust lehnten dann ab, Go nicht. | SPEC 9.2: Grenzen sind Facts, Iterationen und Zeit; eine zusätzliche Schrittgrenze der Bibliothek MUSS aus sein (in TS `Number.MAX_SAFE_INTEGER`, in Rust `u64::MAX`). | SPEC 9.2 |
| Z5 | **`max_facts` zählt die ganze Welt**: auch die lokalen Facts aus `access.datalog` (bis 10 000) und die des Aufrufs, geprüft aber nur, wenn neue Facts entstehen. Mit mehr als 1000 lokalen Facts scheiterte so jedes Token mit einer Regel. | SPEC 9.2: Die Grenze `datalogFacts` gilt für Facts aus den Tokens; der Bibliothek wird `datalogFacts + lokale Facts + 21` übergeben (5 Facts des Aufrufs, höchstens 16 `arg`). | SPEC 9.2 |
| Z6 | **Laufgrenzen sind nicht deterministisch**: Go zählt Facts erst nach einer ganzen Iteration und läuft darum bei der „Bombe“ in die Zeitgrenze, TS und Rust in die Facts-Grenze; unter Last kann jeder Aufruf die Zeitgrenze reißen (im Test lief der erste Aufruf mit parallelen Tests über 50 ms). Eine Ablehnung wegen einer Laufgrenze darf darum **nie** gespeichert werden, sonst gilt ein Zufall 60 s lang. | SPEC 8.5: Ergebnis „Grenze erreicht“ zählt als Ablehnung, wird aber nicht gespeichert. Frage für 3.4: eigener Fehlercode (z. B. „später erneut“) statt 403? | SPEC 8.5, PLANUNG 3.4 |
| Z7 | **Cache**: pro (Peer, Methode) 60 s; nicht gespeichert, wenn ein Token des Peers `arg` verwendet (Symboltabelle, statisch) oder eine Laufgrenze griff; geleert für den Peer bei neuem Token, ganz bei Widerruf; höchstens 10 000 Einträge (dann leer). Eine Entscheidung kann so bis zu 60 s **über den Ablauf** eines Tokens hinaus gelten (Vektor: erlaubt um 00:00:30 nach Ablauf um 00:00:00). | SPEC 8.5: ausdrücklich so festhalten (Ablauf wird bis zu 60 s später wirksam, Widerruf sofort). | SPEC 8.5 |
| Z8 | **`arg`-Facts**: aus `int` (ohne −2⁶³), `bool`, `bytes` (als `hex:`) und `str` (höchstens 1024 Byte, ohne `"`, `\` und Steuerzeichen, weil Datalog-Strings keine Escapes haben); `float`, `null`, Arrays und Maps werden kein Fact; höchstens die ersten 16 Argumente. Zeit in Sekunden (RFC 3339, ohne Bruchteile). Methodennamen außerhalb von 8.3 (leer, Leerzeichen, Umlaute) ergeben keine Facts und damit Ablehnung. | SPEC 8.3: Tabelle der Abbildung, mit „fehlt“ statt Fehler | SPEC 8.3 |
| Z9 | **Eigener Root (K8)**: `addOwnRoot(az, seed)` nimmt den eigenen Schlüssel auf, im Profil `pq` mit dem ML-DSA-Schlüssel aus `ξ` (eigene Tokens brauchen dann keinen `rootPqKey`). Die pq-Root-ID aus Go (`crypto/mldsa`) ist byte-gleich mit TS (noble). | so lassen | – |
| Z10 | **Rust ohne ML-DSA (T9)**: Im Profil `pq` lehnt der Rust-Authorizer jedes Token mit `seal` ab (fail-closed), `add_own_root` gibt dort `None`. Go hat ML-DSA in der Standardbibliothek (`crypto/mldsa`, getestet mit Go 1.27.5). | Für Rust die Crate `ml-dsa` (RustCrypto) aufnehmen – braucht dein OK für den Download. | A.5 (T9) |
| Z11 | **Kosten**: neue Entscheidung TS 0,15–0,2 ms, Go 0,13 ms (2 Tokens, 2 lokale Facts); aus dem Cache TS 3 µs, Go 0,24 µs. Erster Aufruf in TS ohne Aufwärmen ~20 ms (T5), darum wertet `createAuthorizer` einmal ein Probe-Token aus. | in A.5 | SPEC A.5 |
| Z12 | **Vektoren und Last**: Die Vektoren setzen `timeMs` 1000 statt 5, damit die Entscheidungen nicht von der Last abhängen; nur der Ablauf „Zeitgrenze überschritten“ setzt 0 ms mit hohen Facts-/Iterationsgrenzen (dann greift in allen drei Sprachen die Zeit). | so lassen | Anhang B |

## 34. Befunde aus Schritt 3.4: Tokens übertragen – ✅ übernommen in SPEC 0.26 (U1 in 8.7 und 8.10, U2 in 7.1, U3, U4 und U9 in 8.10, U5 in 8.7 und 11.4, U6 in 8.7, U7 in 9.2, U1/U7/U11 in A.5, U1 in Anhang B; U10 bleibt offen in A.5, U8 ohne Wirkung auf die SPEC)

Neu: `core/js/src/access.ts`, `core/go/access.go`, `core/rust/src/access.rs` (Token-Speicher
`createTokenStore`/`storeGet`/`storePut`, Zugang `createAccess`, `tokenRefsOf`); in der
Aufrufschicht `RpcConfig.access` und `RpcConfig.tokens` (eigene Tokens) sowie
`presentTokens`/`PresentTokens`/`present_tokens`. Ohne `access` verhält sich die
Aufrufschicht wie bisher (für Tests und lokale Werkzeuge). Tests `access.test.ts`,
`access_test.go`, `tests/access.rs` (je 6 Fälle); Interop mit neuem Teil „Zugang“.

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| U1 | **Holder beim Vorlegen prüfen**: 8.10 verlangt für die Zulassung ein Token mit `holder` = Peer-ID, 8.7 prüft beim Vorlegen aber nur Vorprüfung, Doppel, Zahl, Root, Widerruf und Siegel. Ohne Prüfung könnte ein Peer mit fremden Tokens Plätze belegen (bis zu 8) und gälte als zugelassen. Die Holder lassen sich ohne Datalog direkt aus dem Protobuf lesen: Symbol `holder` im Authority-Block (Index ab 1024), Facts mit diesem Namen und einem `bytes`-Term. | SPEC 8.7: nach dem Siegel als letzter Schritt „`holder` enthält die Peer-ID“, neues Ergebnis `holder`; 8.10 verweist darauf. Vektor „Matrix nach 8.5“ hat den Fall schon (Token von P1, vorgelegt von P2 → `holder`). | SPEC 8.7, 8.10, Anhang B |
| U2 | **Argumente von `$token` und `$present`**: `$token` ohne genau eine 16-Byte-`bstr` → 400, unbekannte Referenz → 404. `$present` mit etwas anderem als einer Liste von 16-Byte-`bstr` → 400. `$present` antwortet erst, wenn die Tokens geholt und geprüft sind; danach gilt die Zulassung schon. Alle drei Sprachen senden dabei DONE mit `null` (wie andere Handler ohne Ergebnis), 7.1 sagt „kein Ergebnis“. | SPEC 7.1: die beiden Fehlerfälle, „antwortet nach der Prüfung“ und „Ergebnis `null`“ ergänzen. Der Test „Fehlercodes“ (TS/Go/Rust) prüft beides. | SPEC 7.1 |
| U3 | **Zurückgestellte Aufrufe**: zählen gegen `inboundCalls` (64, sonst 429) und gegen die Regel „ID nicht doppelt“ (5.1); nach der Zulassung laufen sie in der Reihenfolge des Eingangs. NOTIFY vor der Zulassung und verbotene NOTIFYs werden still verworfen (es gibt nichts zum Zurückstellen und keine Antwort). | SPEC 8.10: so festhalten. | SPEC 8.10 |
| U4 | **Zulassung gilt pro Peer**: Weil Tokens pro Peer gelten (8.5), ist eine zweite Verbindung desselben Peers sofort zugelassen, solange eine Verbindung mit seinen Tokens offen ist, auch ohne Refs im HELLO. Nach Ablauf der Frist wird erneut geprüft (ein Token kann über eine andere Verbindung gekommen sein). Mit der letzten Verbindung fallen die Tokens weg. Der Interop-Client prüft darum zuerst „ohne Token“. | SPEC 8.10: Satz „zugelassen ist der Peer, nicht die Verbindung“. | SPEC 8.10 |
| U5 | **Token-Speicher**: Datei `tokens/<ref als 32 Hex-Zeichen>`, Inhalt CBOR wie die Antwort von `$token`, geschrieben über eine temporäre Datei mit Umbenennen; höchstens 10 000 Einträge, am längsten nicht benutzte fallen weg (beim Start nach Änderungszeit). Beim Lesen wird der Hash geprüft, ein kaputter Eintrag gelöscht. Gespeichert wird nur, was mit `$token` geholt wurde und `addToken` mit `ok` bestanden hat. Der Speicher ist nicht vertrauenswürdig: jedes Token aus dem Speicher geht wieder durch `addToken` (Root, Widerruf, Holder). | SPEC 11.4 (Ordner des Knotens): `tokens/` mit diesem Format als SOLL, damit Admin und alle Sprachen denselben Ordner lesen. | SPEC 8.7, 11.4 |
| U6 | **Zahl der Refs**: Aus dem HELLO und aus `$present` werden höchstens `tokensPerPeer` (8) Refs geholt, parallel; Refs mit falscher Länge werden übergangen. Fehler einzelner Tokens (404, falscher Hash, abgelehnt) zählen nicht, der Peer ist zugelassen, sobald eines gilt. | SPEC 8.7 / 9.2: so festhalten. | SPEC 8.7, 9.2 |
| U7 | **Aufwärmen in TS**: Das Probe-Token aus 3.3 reichte nicht. Der erste echte Aufruf brauchte noch 13 ms, über der Zeitgrenze von 5 ms, und wurde abgelehnt (403 beim ersten `echo` nach dem Start). Jetzt läuft das Aufwärmen durch denselben Pfad (Policies, lokale Facts, Ablauf, Präfix, vier Methoden); die erste Entscheidung braucht unter 1 ms. | SPEC A.5 (T5): Aufwärmen MUSS den echten Pfad nehmen; sonst greift die Zeitgrenze beim ersten Aufruf. | SPEC A.5 |
| U8 | **Zähler der gesendeten Nachrichten (Go, Rust)**: wurden erst nach dem Schreiben erhöht; der Client konnte die Antwort sehen, bevor sie gezählt war. Der Test „100 Aufrufe, wenige Nachrichten“ in Rust schlug darum einmal fehl. Jetzt wird vor dem Schreiben gezählt. Keine Wirkung auf das Protokoll. | so lassen | – |
| U9 | **Symmetrisch**: Die Aufrufschicht ist auf beiden Seiten gleich. Hat der Initiator einen Zugang, holt er die Tokens des Responders aus HELLO_R und prüft Rückrufe (z. B. `callback`) genauso. Die Test-Peers nutzen das nur auf der Server-Seite. | so lassen; in 8.10 erwähnen, dass der Modus für beide Richtungen gilt | SPEC 8.10 |
| U10 | **Noch offen**: (a) Lokaler Transport gilt nach 8.10 als zugelassen; es gibt ihn noch nicht. (b) Die Peers mit `--config node.json` bauen den Zugang noch nicht aus `roots`, `mode`, `access.datalog` und den Grenzen. Das gehört zu 3.5 oder einem eigenen Schritt. (c) Die Frist von 10 s ist fest, `node.json` hat keine Grenze dafür; Vorschlag `admissionS` (1–60, Standard 10). (d) Zugang im Profil `pq` über alle Sprachen erst mit ML-DSA in Rust (T9). | (c) in 9.2 und 11.4 aufnehmen; (a), (b), (d) später | SPEC 9.2, 11.4 |
| U11 | **Kosten**: Ab der zweiten Verbindung liegt das Token im Speicher: Zulassung ohne `$token`, 17 Byte pro Token im HELLO (8.7). Die erste Verbindung holt jedes Token einmal (`$token` hin, Token mit Siegel zurück). Nur der Admin (TS) stellt Tokens aus; Go und Rust prüfen nur, das genügt für die Abnahme („Token aus jeder Sprache“ = jede Sprache liefert es mit `$token` aus). | so lassen | – |

## 35. Befunde aus Schritt 3.5: Widerruf – ✅ übernommen in SPEC 0.27 (R1 in 7.1 und 8.10, R2 in 8.8, CDDL und Anhang B, R3, R5 und R6 in 8.8, R5 auch in 9.2, R6 auch in 7.1, R7 in 11.4, R8 und R12 in 8.10, R9, R11 und R12 in A.5; R4 und R10 bleiben offen in A.5)

Neu: `core/js/src/revocations.ts`, `core/go/revocations.go`, `core/rust/src/revocations.rs`
(Prüfung `verifyRevocation`/`VerifyRevocation`/`verify_revocation`, Speicher pro Root
`createRevocationStore`/`addRevocation`/`revocationsSince`/`pruneRevocations`); in der
Aufrufschicht `RpcConfig.revocations`: beantwortet `$revocations` und fragt die Gegenseite
ab (`pollRevocations`/`PollRevocations`/`poll_revocations`), neue Einträge gehen in den
Authorizer. Vektoren `vectors/revocation.json` (25 Einträge, davon 3 gültig, und 15
Schritte für den Speicher). Tests `revocations.test.ts` (5), `revocations_test.go` (3),
`tests/revocations.rs` (3); Interop mit neuem Teil „Widerruf“.

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| R1 | **`$revocations` im geschlossenen Modus**: 8.8 und die Tabelle in 7.1 sagen „immer erlaubt“, 8.10 nimmt vor der Zulassung aber nur `$token` und `$present` aus. Im Code wird `$revocations` darum bis zur Zulassung zurückgestellt (wie jeder andere Aufruf), danach immer beantwortet, auch ohne passendes Recht. Ein Peer ohne Token bekommt also keine Widerrufe; das ist richtig, denn er kann sie nicht brauchen. | SPEC 8.8 und 7.1: „immer erlaubt“ heißt „ohne Recht, aber erst nach der Zulassung“; 8.10 so ergänzen. | SPEC 7.1, 8.8, 8.10 |
| R2 | **Strenge Prüfung**: Payload genau `[bstr, uint, bstr(64), uint]`, deterministisch codiert (neu codiert MUSS sie gleich sein; ein `seq` als Gleitkommazahl fällt durch), `seq` und `bis` höchstens 2^53−1 (damit TS mit `number` gleich entscheidet), `root-id` der Payload gleich dem konfigurierten Root. Unprotected Header MUSS eine leere Map sein, der Body des `COSE_Sign` eine leere `bstr`, genau zwei Signaturen in der Reihenfolge Ed25519, ML-DSA-65; der ML-DSA-Schlüssel MUSS zum Hash in der Root-ID passen. 22 ungültige Vektoren decken das ab. | SPEC 8.8: diese Regeln als MUSS, mit Verweis auf `vectors/revocation.json`. | SPEC 8.8, Anhang B |
| R3 | **Ergebnisse von `addRevocation`**: `ok`, `known` (seq schon da), `expired` (`bis` vorbei, wird nicht gespeichert, hebt aber die höchste seq), `root` (Root nicht konfiguriert), `invalid`. Nur `ok` geht in den Authorizer. | SPEC 8.8: Ergebnisse wie bei `addToken` (8.7) benennen. | SPEC 8.8 |
| R4 | **Lücken**: Abgefragt wird ab der höchsten bekannten seq. Kommt seq 7 (z. B. über `admin.revocations.put`) vor seq 6 an, holt der Knoten 6 nie. 8.8 verlangt nur „streng steigend“, nicht lückenlos, darum kann der Knoten eine Lücke nicht erkennen. | Vorschlag: `seq` MUSS pro Root genau um 1 steigen; der Knoten fragt ab der höchsten seq ohne Lücke darunter (abgelaufene zählen als vorhanden). Entscheidung offen. | SPEC 8.8 |
| R5 | **Abfrage pro Root, nicht pro Verbindung**: Jeder Root wird höchstens einmal pro Intervall abgefragt, über alle Verbindungen (sonst fragen 100 Verbindungen 100-mal). Jede Verbindung prüft alle `pollMs/4` (50 ms bis 60 s), ob ein Root fällig ist; die Verzögerung ist darum höchstens etwa 1,25 Intervalle. Antwortet die Gegenseite mit `null` (Root unbekannt) oder einem Fehler, zählt die Abfrage nicht, eine andere Verbindung darf gleich fragen; 404 (kein Speicher) zählt. Höchstens 10 000 Einträge pro Abfrage, danach Abbruch. | SPEC 8.8: „pro Root, nicht pro Verbindung“, `null` für unbekannten Root und die Obergrenze festhalten. | SPEC 8.8, 9.2 |
| R6 | **Ergebnis `null`**: Ein Knoten, der den Root nicht kennt, antwortet ohne Items mit `null` (nicht 404, denn die Methode gibt es). Damit sieht der Fragende, wem er vertraut; im geschlossenen Modus nur zugelassene Peers (R1). | SPEC 7.1 (Tabelle) und 8.8: „Ergebnis `null`, wenn der Root unbekannt ist“. | SPEC 7.1, 8.8 |
| R7 | **Speicher auf der Platte**: `revocations/<root-id als Hex>`, Inhalt CBOR `[höchste seq, [einträge …]]`, über eine temporäre Datei geschrieben. Beim Start wird jeder Eintrag wieder geprüft (die Datei ist nicht vertrauenswürdig); abgelaufene werden gelöscht, vor jeder Abfrage erneut. | SPEC 11.4: `revocations/` mit diesem Format als SOLL (wie `tokens/`, U5). | SPEC 11.4 |
| R8 | **Widerrufenes Token, offene Verbindung**: Der Authorizer entfernt das Token sofort, für alle Verbindungen des Knotens; die Verbindung bleibt offen, jeder Aufruf bekommt 403. Der Peer bleibt zugelassen und kann mit `$present` ein neues Token vorlegen. Eine neue Verbindung mit nur diesem Token wird nicht mehr zugelassen (im ersten Interop-Lauf sichtbar: derselbe Server, dasselbe Token für den zweiten Client → Verbindung zu; jetzt bekommt jede Kombination ein eigenes Token). | SPEC 8.10: so festhalten (kein Trennen beim Widerruf). | SPEC 8.10 |
| R9 | **Rust ohne ML-DSA (T9)**: Einträge im Profil `pq` sind in Rust immer `invalid` (fail-closed). Ein Rust-Knoten mit pq-Root lernt also keine pq-Widerrufe; da er pq-Tokens ohnehin nicht annimmt (kein Siegel), entsteht keine Lücke. Der Test in Rust erwartet für den gültigen pq-Vektor „ungültig“. | so lassen bis ML-DSA in Rust; A.5 (T9) ergänzen. | SPEC A.5 |
| R10 | **Menge im Authorizer wächst**: Der Speicher löscht abgelaufene Einträge, die Menge der widerrufenen IDs im Authorizer behält sie. Bei 90 Tagen Laufzeit (8.8) ist das klein, aber unnötig. Kein Rate-Limit für Antworten (8.8: KANN) eingebaut. | später: beim Löschen auch aus dem Authorizer nehmen; Rate-Limit mit Q9 | SPEC A.5 |
| R11 | **Kosten**: Ein classic-Eintrag hat 183 Byte (Payload 109; mit `bis = 0` 179), ein pq-Eintrag 3540 Byte (Payload 143), wie in 8.8 geschätzt. Eine Abfrage ohne Neues kostet einen CALL und ein DONE mit der seq. | so lassen | – |
| R12 | **Fehler aus 3.4 gefunden: Frist nach der Zulassung**: In Rust lief der Timer der Zulassungsfrist auch nach der Zulassung weiter und trennte die Verbindung, wenn der Peer an der Frist kein Token mehr hatte. Wird das einzige Token vor Ablauf der Frist widerrufen, kam 502 (Verbindung zu) statt 403. In Go wurde der Timer gestoppt, konnte aber knapp danach noch feuern. Jetzt tut die Frist bei einem zugelassenen Peer nichts (TS, Go, Rust gleich). Der Interop-Lauf zeigte es nur bei Rust ← Rust; die Tests prüfen jetzt nach der Frist erneut auf 403. | SPEC 8.10: „Die Frist gilt nur bis zur Zulassung; danach entscheidet jeder Aufruf (403).“ | SPEC 8.10 |

## 36. Befunde aus Schritt 3.6: Audit-Log – ✅ übernommen in SPEC 0.28 (9.2 Rate-Limit; 9.3 Format, Arten, Sparsamkeit; 11.1 `admin.log`; 11.4 `audit/`; 14.3 Pseudonym, log-key, IP-Schreibweise, Fristen; CDDL `audit-entry`; A.5 V6/V8/V9/V12 und Anhang B)

Neu: `core/js/src/audit.ts`, `core/go/audit.go`, `core/rust/src/audit.rs` (Log
`createAuditLog`/`audit`/`auditEntries`/`pruneAudit`, Pseudonym `auditPseudonym`,
`canonicalIp`/`truncateIp`); in der Aufrufschicht `RpcConfig.audit`, das `serveNode`
auch für abgewiesene Verbindungen nimmt. Vektoren `vectors/audit.json` (Pseudonyme, 23
Adressen, 5 Einträge, Ablauf mit 16 Schritten). Tests `audit.test.ts`, `audit_test.go`,
`tests/audit.rs` (je 5); Test-Peers mit `--audit <ordner>`; Interop liest die Dateien
jedes Servers mit TypeScript.

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| V1 | **Format fehlte**: 9.3 sagt, *was* ins Log gehört, aber nicht wie. Gewählt: ein Eintrag ist CBOR `[zeit-ms: uint, art: tstr, peer: bstr .size 16 / null, ip: tstr / null, detail: tstr]`. Alle drei Sprachen schreiben und lesen dieselben Bytes (Vektoren, Interop). | SPEC 9.3: Format als SOLL, CDDL in Anhang C, Vektoren in Anhang B. | SPEC 9.3, Anhang B, C |
| V2 | **Arten und Details**: `forbidden` (403 und verbotenes NOTIFY, Detail = Methodenname), `token` (Ergebnis von `addToken` außer `ok`/`duplicate`, oder `hash`, wenn ein mit `$token` geholtes Token nicht zur Referenz passt), `conn` (`transport`: Länge 0 oder Entschlüsselung; `protocol`: CBOR oder Regel aus 5.1), `rejected` (`total`, `handshakes`, `ip`, `rate` vor dem Handshake ohne Peer; `peer` nach dem HELLO; `admission` nach der Frist aus 8.10), `dropped` (Rate-Limit, Detail = Zahl). Ein normales Verbindungsende und Fehler des Sockets kommen nicht ins Log. | SPEC 9.3: diese Tabelle. | SPEC 9.3 |
| V3 | **Sparsam**: Die IP-Adresse steht nur bei `conn` und `rejected` (Ereignissen der Verbindung), nicht bei `forbidden` und `token`; dort genügt das Pseudonym. Argumente nie, Methodennamen ja (sie sind Metadaten, 14). | SPEC 9.3 und 14.3: so festhalten. | SPEC 9.3, 14.3 |
| V4 | **Pseudonym und log-key**: `BLAKE2s-128(key = log-key, peer-id)` ist BLAKE2s mit Schlüsselparameter (RFC 7693), 16 Byte Ausgabe, über die binäre Peer-ID; in allen drei Sprachen aus vorhandenen Bibliotheken. Der log-key entsteht beim ersten Eintrag und gilt 30 Tage; ein alter Schlüssel bleibt, bis 30 Tage nach Beginn seines Nachfolgers (dann sind die Einträge seines Zeitraums weg). Ablage `audit/keys` als CBOR `[[beginn-ms, key], …]`. | SPEC 14.3: „Schlüsselparameter von BLAKE2s, 16 Byte“, Ablauf und Ablage. | SPEC 14.3, 11.4 |
| V5 | **Form der IP-Adressen**: IPv4 mit Punkten, IPv6 nach RFC 5952 (klein, ohne führende Nullen, längste Folge von mindestens zwei Nullgruppen als `::`), IPv4 in IPv6 als IPv4, ohne Zone. Gekürzt: `a.b.c.0/24` bzw. `x:y:z::/48`. Go (`netip`) und Rust (`std::net`) parsen gleich wie der eigene Parser in TS (23 Fälle, auch führende Nullen und `::1.2.3.4`). | SPEC 14.3: diese Schreibweise. | SPEC 14.3 |
| V6 | **Fristen**: Gekürzt wird, wenn ein Eintrag älter als 7 Tage ist, gelöscht, wenn er älter als 30 Tage ist (jeweils „älter als“, nicht „genau“). Auf der Platte: Tagesdateien `audit/JJJJ-MM-TT` (UTC) als CBOR-Folge; eine Datei wird gelöscht, wenn ihr ganzer Tag älter als 30 Tage ist, und zum Kürzen neu geschrieben (temporäre Datei, Umbenennen). Durchgesetzt beim Start und beim ersten Eintrag eines neuen Tages. **Lücke**: Schreibt ein Knoten tagelang nichts, bleiben alte Dateien bis zum nächsten Eintrag oder Neustart liegen. | SPEC 11.4: Ordner `audit/`; 14.3: „älter als“; Lücke: täglicher Timer im Knoten (offen). | SPEC 11.4, 14.3 |
| V7 | **Rate-Limit**: 100 Einträge pro Sekunde, festes Fenster ab dem ersten Eintrag. Darüber wird verworfen und gezählt; der erste Eintrag des nächsten Fensters ist `dropped` mit der Zahl. Ein Angreifer kann so das Log nicht fluten, und es fehlt trotzdem nicht stumm. | SPEC 9.2: Zeile „Audit-Log: 100 Einträge pro Sekunde, Rest zählen (`dropped`)“. | SPEC 9.2, 9.3 |
| V8 | **Kaputte Datei**: Bricht ein Knoten beim Schreiben ab, ist der letzte Eintrag unvollständig, und die ganze Tagesdatei lässt sich nicht mehr lesen. Sie bleibt dann bis zum Ende der Frist, ohne gekürzt zu werden (IP-Adressen eines Tages länger als 7 Tage). | später: beim Lesen bis zum ersten kaputten Eintrag nehmen und den Rest verwerfen | SPEC A.5 |
| V9 | **Speicher und `admin.log`**: Im Speicher liegen die letzten 10 000 Einträge, `auditEntries(since)` liest daraus (`since` in Millisekunden). Nach einem Neustart sind nur die Dateien da; `admin.log` (Phase 3b) muss sie lesen. Fehler beim Schreiben werden übergangen (der Knoten läuft weiter). | `admin.log`: `since` = Zeit in ms; liest Speicher und Dateien (Phase 3b) | SPEC 11.1 |
| V10 | **Nicht im Log**: Gescheiterte Handshakes (falscher `appKey`, kaputte Nachricht). Sie haben keine Peer-ID, kommen oft von Scannern und würden das Rate-Limit füllen; S1 begrenzt sie schon. | so lassen; in 9.3 erwähnen | SPEC 9.3 |
| V11 | **Interop**: Jeder Server schreibt im Zugangs-Teil sein Log auf die Platte; TypeScript liest die Dateien von TS, Go und Rust: je 3× `rejected admission` (erste Verbindung ohne Token), 3× `forbidden callback`, IP nur bei `rejected`, ein Pseudonym, ein log-key. | so lassen | – |
| V12 | **Interop: Handshake-Rate**: Im Profil pq schlug „Phase 2“ Go → Go einmal mit „Handshake gescheitert“ fehl. „Negativ“ davor startet fünf Clients gegen denselben Server, im Profil pq teils mit zwei Handshakes; Go-Clients sind schnell genug, dass mit „Aufrufe“ mehr als 10 Handshakes in eine Sekunde fallen, und der Server weist nach 9.2 ab (richtig). Der Lauf wartet vor „Phase 2“ jetzt 1,1 s. Gerade hier hätte ein Audit-Log mit `rejected rate` den Grund sofort gezeigt. | so lassen; in A.5 festhalten | SPEC A.5 |

## 37. Befunde aus der Abnahme von Phase 3 – ✅ übernommen in SPEC 0.29 (8.10 Frist ab Ende des Handshakes; A.5 Ergebnisse der Abnahme, AB1–AB3; „Noch offen“ AB5 und AB6)

Neu: In `interop/run.ts` der Abschnitt „Abnahme Phase 3“; die Test-Peers in allen drei
Sprachen mit `--access <datalog>` (Server: lokale Gruppenrechte, dazu `kontakte.put` und
`lb.addrs`), `--example`, `--closed` und `--measure` mit `--token` (Client).

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| AB1 | **18 Byte ohne Reserve**: Gemessen 240 statt 222 Byte, genau wie in SPEC 4 berechnet (der erste `token-ref` kostet Array-Kopf + 17 Byte, weil das leere Feld im Profil `classic` auf Stufe 0 ganz fehlt). Das Kriterium hat damit keine Reserve. Im Profil `pq` steht das leere Array immer drin: +17 Byte. | so lassen; Messung in A.5 festhalten | SPEC A.5 |
| AB2 | **v3.1 gleich abgelehnt**: Ein Token mit `!=` hat in biscuit-wasm die Blockversion 6; alle drei Vorprüfungen melden `precheck:version`, und der Server schreibt genau das ins Audit-Log. Der Admin selbst kann ein solches Token nicht erzeugen (`attenuateToken` prüft das Ergebnis vor); der Test baut es direkt mit biscuit-wasm. | so lassen | – |
| AB3 | **Sicherheitstests aus PLANUNG 8.6 (Phase 3)**, alle in TS, Go und Rust über gemeinsame Vektoren: Matrix der Policies (`authorizer.json` „Matrix nach 8.5“, `tokens.json` right/right_prefix/group_right/group_prefix/kein Recht); Token eines anderen Peers (`tokens.json` „anderer Peer“, Ergebnis `holder`); abgelaufen, eingeschränkt (`tokens.json`, `authorizer.json` „Einschränkung aus 8.6“); widerrufen (`authorizer.json` „Widerruf leert den Cache“, `revocation.json`, Interop 9/9); Müll-Bytes, zu groß, zu viele Blöcke (`token-precheck.json`, 25 Fälle); teure Regeln S4 (`authorizer.json` „Vorprüfung und teure Tokens“, „Zeitgrenze überschritten“); geschlossener Modus S2 (Tests `access.*` und Interop). | so lassen; in A.5 festhalten | SPEC A.5 |
| AB4 | **Frist gemessen**: Der Client misst 9997–10 022 ms ab dem Ende des Handshakes bis zum Schließen. Die Frist beim Server beginnt mit der Verbindung; dazu kommen beim Client die Zeit bis zum Lesen des Endes und das Scheduling. „Höchstens 10 s“ gilt beim Server; im Test gilt ≤ 10,5 s. | SPEC 8.10: „Frist ab dem Ende des Handshakes beim Server“ klarstellen | SPEC 8.10 |
| AB5 | **Nur Profil `classic`**: Im Profil `pq` lehnt Rust jedes Token ab (ML-DSA fehlt, fail-closed). Die Abnahme in `pq` über alle drei Sprachen steht aus, bis ML-DSA-65 in Rust da ist (Paket `ml-dsa`, Download noch nicht freigegeben). | offen lassen; in A.5 unter „Noch offen“. ✅ Erledigt in SPEC 0.44 (Abschnitt 50) | SPEC A.5 |
| AB6 | **Zugang nur über Schalter**: Die Gruppenrechte kommen in den Test-Peers aus `--access`, nicht aus `access.datalog` neben `node.json`. Echte Knoten brauchen den Zugang aus der Datei (offen seit 3.4). | in Phase 3b zusammen mit der Admin-API | PLANUNG 3b |
| AB7 | **Handshake-Rate im Test**: Pro Client und Server gibt es vier Verbindungen; der Lauf wartet vor jedem Client 1,1 s (wie V12). | so lassen | – |

## 38. Befunde aus Schritt 3b.0: Knoten aus `node.json` – ✅ übernommen in SPEC 0.30 (8.10 und 11.4 `admissionS`; 11.4 Reihenfolge beim Start, entfernte Roots, `roots/<root-id>.pq`; 11.1 `admin.roots.add` mit Schlüssel; A.5 NK2, NK4, NK6)

Neu: `core/js/src/node.ts`, `core/go/node.go`, `core/rust/src/node.rs` (`nodeFromConfig`
baut Identität, Handshake, Grenzen und Aufrufschicht aus einer geprüften `node.json`);
Tests `node.test.ts`, `node_test.go`, `tests/node.rs` (je 3); die Test-Peers bauen den
Server mit `--config` daraus; Interop-Abschnitt „Knoten aus node.json“.

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| NK1 | **`admissionS` fehlte**: Die Frist bis zur Zulassung (8.10) ließ sich nicht einstellen. Jetzt in `limits`: 1–60 s, Standard 10. `vectors/config.json` enthält den Wert in allen 24 Konfigurationen. | SPEC 11.4: Zeile in der Tabelle der Grenzen; 8.10 verweist darauf | SPEC 11.4, 8.10 |
| NK2 | **Eigener Root immer dabei**: Der eigene Schlüssel ist Root, ohne Eintrag in `roots` (8.1, K8), auch für Widerrufe (`revocations/` kennt ihn). In Rust fehlt er im Profil `pq`, solange ML-DSA fehlt. | so lassen | – |
| NK3 | **Reihenfolge beim Start**: Der Widerrufs-Speicher lädt nur Dateien bekannter Roots. Darum: erst Authorizer mit eigenem Root, dann `revocations/` laden, dann deren Revocation-IDs in den Authorizer, erst dann annehmen. Dateien eines Roots, der aus `roots` entfernt wurde, bleiben liegen und werden nicht geladen. | SPEC 11.4: Reihenfolge als SOLL; entfernte Roots: Dateien bis `bis` behalten (falls der Root zurückkommt) | SPEC 11.4 |
| NK4 | **`idleTimeoutS = 0` heißt „nie“** (11.4), aber in den APIs verschieden: TS `idleTimeoutMs: 0` = nie, Go `IdleTimeout: 0` = 5 min (nie = negativ), Rust `None` = nie. `NodeFromConfig` übersetzt das; eine Bibliothek ohne `node.json` muss es wissen. | so lassen; im Code dokumentiert | – |
| NK5 | **pq-Roots ohne `root-pq-key`**: `node.json` hat keinen Platz für den ML-DSA-Schlüssel eines Roots. Tokens bringen ihn mit (`$token`), Widerrufe eines pq-Roots kann der Knoten aber erst prüfen, wenn er den Schlüssel kennt. | SPEC 11.4: Schlüssel aus dem ersten gültigen Token des Roots übernehmen und in `roots/<root-id>.pq` speichern, oder `admin.roots.add` mit Schlüssel (3b.2) | SPEC 11.4, 11.1 |
| NK6 | **Nicht in `node.json`**: Größe des Token-Speichers (10 000), Rate des Audit-Logs (100/s) und Abfrageintervall der Widerrufe (15 min) bleiben feste Werte. | so lassen bis Bedarf; über `admin.config` (3b.2) zeigen | – |
| NK7 | **Rust**: `HandshakeConfig` ist jetzt `Clone`/`Copy` (nur Referenzen); Seed und `appKey` aus `node.json` werden für die Laufzeit des Prozesses festgehalten (`'static`). | so lassen | – |
| NK8 | **Seltener Testfehler in TS**: „Widerruf erreicht den Knoten innerhalb eines Abfrageintervalls“ bekam einmal in der ganzen Suite schon beim ersten Aufruf 403; danach 7 Läufe ohne Fehler. Vermutlich Zeit unter Last (Abfrage alle 300 ms, Frist 600 ms). | beobachten; bei Wiederholung untersuchen | – |

## 39. Befunde aus Schritt 3b.1: Admin-API lesen – ✅ übernommen in SPEC 0.31 (11.1 und Anhang A Form, `version`, eigene Verbindung und `live`; 9.2 Rückstand 1024; 9.3 Lesen der Dateien; 11.4 `metadata`; 14.1/14.2 Adressen in `admin.peers`; AL7 bleibt so)

Neu: `core/js/src/admin.ts`, `core/go/admin.go`, `core/rust/src/admin.rs`; im Audit-Log
`readAudit`/`watchAudit` (TS), `ReadAudit`/`WatchAudit` (Go), `read_audit`/`watch_audit`
(Rust) und `decodeSequencePrefix`; Tests `admin.test.ts`, `admin_test.go`,
`tests/admin.rs` (je 4). Interop-Zeile in allen 9 Kombinationen:
`ok admin alligator/2 classic s0 c1 peers=1[ein:1:ip] log=6[forbidden:callback,rejected:admission,…]`.

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| AL1 | **Form der Antworten**: SPEC 11.1 nennt nur Feldnamen. Umgesetzt als CBOR-Map mit Text-Schlüsseln: `admin.status` = `{"version": "alligator/2", "profil", "metadaten-stufe": uint, "peer-id": bstr, "laufzeit-s": uint, "verbindungen": uint}`; Item von `admin.peers` = `{"peer-id": bstr, "adresse": "ip:port", "seit": ms, "richtung": "ein"/"aus", "offene-aufrufe": uint, ? "ende": ms}`; Item von `admin.log` = `audit-entry`. Ergebnis der Streams: Zahl der Items. | SPEC 11.1 und CDDL: `admin-status`, `peer-info`; Ergebnis = Zahl | SPEC 11.1, Anhang A |
| AL2 | **`version`** ist die Protokollversion, nicht die Version der Bibliothek, damit alle drei gleich antworten. Welche Implementierung läuft, sieht der Admin so nicht. | so lassen; Implementierung und Version später in `$describe` oder `admin.config.get` | – |
| AL3 | **`live`**: Nach dem Stand kommen neue Verbindungen als Item, geschlossene als Item mit `ende`; bei `admin.log` jeder neue Eintrag. Der Stream läuft, bis der Aufrufer abbricht. Liest der Empfänger zu langsam (mehr als 1024 Items im Rückstand), endet der Stream mit `ERROR 429`, statt Speicher zu belegen. | SPEC 11.1: `live` so beschreiben; Rückstand 1024 als Grenze in 9.2 | SPEC 11.1, 9.2 |
| AL4 | **`admin.log` liest die Dateien**: Mit Ordner kommen die Einträge aus den Tagesdateien ab dem Tag von `since` (damit auch ältere als die 10 000 im Speicher), ohne Ordner aus dem Speicher. Eine Datei mit kaputtem letztem Eintrag wird bis dahin gelesen. Lesen und Anmelden für `live` geschehen ohne Lücke (TS: synchron; Go und Rust: unter der Sperre des Logs). | SPEC 9.3/11.1 so festhalten; A.5 „admin.log liest Dateien“ und „bis zum ersten kaputten Eintrag lesen“ (nur für das Lesen) erledigt; Kürzen beim Aufräumen kaputter Dateien bleibt offen | SPEC 9.3, 11.1, A.5 |
| AL5 | **`admin.peers` sieht den Aufrufer selbst** (`offene-aufrufe` mindestens 1: der laufende Aufruf). Ausgehende Verbindungen (`richtung: "aus"`) nimmt `trackConn` an, die Test-Peers haben aber keine. | so lassen | – |
| AL6 | **Metadaten-Stufe fehlt in `node.json`**: `admin.status` meldet die Stufe aus dem eigenen HELLO; ein Knoten aus `node.json` (3b.0) bekommt keine und läuft mit Stufe 0, obwohl SPEC 5.3 Stufe 1 als Standard nennt. | SPEC 11.4: Schlüssel `metadata` (0–2, Standard 1) in `node.json`; `nodeFromConfig` setzt die Features im HELLO | SPEC 11.4, 5.3 |
| AL7 | **Admin-Tokens landen in `tokens/`** wie alle anderen (im Interop zwei Tokens). Ein Admin-Token liegt damit 30 Tage beim Knoten. | so lassen; `admin.tokens.ls` (3b.2) zeigt sie | – |
| AL8 | **Adresse der Verbindung**: Rust hielt nur die IP für das Audit-Log; jetzt Adresse mit Port (`remote_addr`). Die Adresse ist personenbezogen (14.2) und steht nur in der Antwort, nicht im Log. | SPEC 14.2: `admin.peers` zeigt Adressen nur Admins (Rechte nach 8) | SPEC 14.2 |

## 40. Befunde aus Schritt 3b.2: Admin-API schreiben – ✅ übernommen in SPEC 0.32 (11.1 Form, IDs, Roots, Gruppen, eigene Tokens, `admin.config.set`, Übernahme-Schutz mit `adminRemote`; 11.4 `adminRemote`, `held/`, Schreiben der Dateien; 9.2 Wiederholung bei der Zeitgrenze; 8.10 Hinweis 502; Anhang C `gruppe`, `node-config`; AW3 über 3b.3, AW8 bleibt so)

Neu: `adminWriteMethods` (`core/js/src/admin.ts`), `AdminWriteMethods`
(`core/go/admin_write.go`), `admin_write_methods` (`core/rust/src/admin_write.rs`); im
Authorizer `addRoot`/`removeRoot`/`setAccess`/`checkToken` und `STRICT_POLICIES`, im
Widerrufs-Speicher Roots hinzufügen und entfernen, im Knoten `held/` für eigene Tokens,
Textform der Tokens (`alt1…`) jetzt auch in Go und Rust. Tests `admin-write.test.ts`,
`admin_write_test.go`, `tests/admin_write.rs` (je 3: Schutz ohne `adminRemote`, Schutz mit
`adminRemote`, Änderungen wirken sofort und bleiben nach dem Neustart). Interop mit
`adminRemote: true`, in allen 9 Kombinationen gleich:
Präfix-Token `ok write roots=403 config.set=403 groups.set=0 groups=2 config=closed/1 tokens=0 rev=400`,
Token mit `right("admin.roots.ls")` und `right("admin.config.set")`
`ok write roots=1 config.set=0 groups.set=0 groups=2 config=closed/2 tokens=0 rev=400`;
nach dem Neustart dieselbe Zeile, `node.json` und `access.datalog` enthalten die Änderungen.

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| AW1 | **Form und IDs**: SPEC 11.1 nennt nur Namen. Umgesetzt (IDs 43–54): `admin.roots.ls` `[]` → `[* root-id]`; `.add` `[root-id, ? root-pq-key]` → null (schon da: auch null); `.remove` `[root-id]` → null, 404 wenn nicht in `node.json`; `admin.groups.ls` `[]` → `[* [name, [* methode], [* präfix]]]` nach Namen; `.set` `[name, [* methode], [* präfix]]` → null (ersetzt die Gruppe, ohne Rechte 400); `.remove` `[name]` → null, 404 wenn unbekannt; `admin.tokens.ls` `[]` → `[* token-ref]` sortiert; `.put` `[token-text]` → token-ref; `.remove` `[token-ref]` → null, 404; `admin.revocations.put` `[eintrag]` → null (neu oder schon bekannt), sonst 400 mit Grund; `admin.config.get` `[]` → Map; `admin.config.set` `[map]` → null. | SPEC 11.1 und CDDL so festhalten; IDs in einer Tabelle (wie 40–42) | SPEC 11.1, Anhang A |
| AW2 | **Übernahme-Schutz**: Neuer Schlüssel `adminRemote` in `node.json` (bool, Standard false). Ohne ihn sind `admin.roots.*` und `admin.config.set` über das Netz immer 403, auch mit passendem Token. Mit ihm gilt für diese Methoden nur `right("<methode>")` genau; `right_prefix`, `group_right` und `group_prefix` zählen nicht. Alle anderen `admin.*` folgen den normalen Regeln (8.5). Der Authorizer prüft das selbst (`STRICT_POLICIES`), nicht der Handler. | SPEC 11.1: Übernahme-Schutz so festhalten; 11.4: Zeile `adminRemote` | SPEC 11.1, 11.4 |
| AW3 | **Ohne lokalen Transport sind die geschützten Methoden gesperrt**: Mit `adminRemote: false` (Standard) lassen sich Roots und Einstellungen derzeit nur durch Ändern der Datei und Neustart setzen. | 3b.3 (Named Pipe / Unix-Socket) schließt die Lücke; bis dahin so lassen | PLANUNG 3b.3 |
| AW4 | **`admin.tokens.*` verwaltet die eigenen Tokens** (der Knoten ist Holder), nicht die, die Peers vorlegen (`tokens/`). Ablage in `held/<token-ref hex>` (CBOR wie in `tokens/`); `put` prüft wie bei einem Peer (Vorprüfung, Root bekannt, nicht widerrufen, Holder = eigene Peer-ID, im Profil pq Siegel) und gibt ein abgelehntes Token mit 400 und Grund zurück. Neue Verbindungen legen die Tokens im HELLO vor; offene bleiben, wie sie sind. | SPEC 11.1: Bedeutung so festhalten; 11.4: Ordner `held/` neben `tokens/`; Tokens der Peers zeigt später `admin.peers` (Refs) | SPEC 11.1, 11.4 |
| AW5 | **`admin.config.set` ändert nur** `mode`, `listen`, `limits` (wird mit den bisherigen Grenzen gemischt) und `adminRemote`; alles andere gibt 400. `seed`, `appKey` und `profile` ändern die Identität, `roots` und `access` haben eigene Methoden. Die neue Datei wird nach 11.4 geprüft (sonst 400 mit allen Befunden) und wirkt **erst nach dem Neustart**; `admin.config.get` zeigt schon die neue Datei. | SPEC 11.1: Schlüssel und „wirkt nach Neustart“ festhalten; später ein Feld „neu starten nötig“ in `admin.status` | SPEC 11.1 |
| AW6 | **Schreiben von `node.json`**: atomar (temporäre Datei, umbenennen), Tabulator-Einrückung. Die Reihenfolge der Schlüssel bleibt in TS erhalten, Go und Rust schreiben sie alphabetisch. `access.datalog` wird ganz neu geschrieben (Kommentare und Reihenfolge gehen verloren); fehlt `access`, legt `admin.groups.set` `access.datalog` an und trägt es ein. | SPEC 11.4: „Der Knoten darf beide Dateien neu schreiben; Kommentare in `access.datalog` bleiben nicht erhalten“ | SPEC 11.4 |
| AW7 | **`admin.roots.ls` zeigt nur die Roots aus `node.json`**, nicht den eigenen (8.1); den eigenen kann `admin.roots.remove` nicht entfernen (404). Ein entfernter Root nimmt seine Tokens sofort aus dem Authorizer; seine Datei in `revocations/` bleibt (11.4) und gilt wieder, wenn er zurückkommt. | so festhalten in SPEC 11.1 | SPEC 11.1 |
| AW8 | **`admin.roots.add` mit `root-pq-key`** schreibt `roots/<root-id hex>.pq` (NK5) und gibt den Schlüssel dem Widerrufs-Speicher. Rust prüft pq-Siegel weiter nicht (T9, ML-DSA fehlt). | so lassen | – |
| AW9 | **Datalog-Zeitgrenze 5 ms unter Last**: Läuft viel gleichzeitig (volle Test-Suite, Interop parallel), überschreitet eine Prüfung die Wanduhr-Grenze; das Ergebnis `limit` wird zu 403 (nicht gespeichert). So entstanden die seltenen Ausreißer (NK8; heute einmal `audit.test.ts`, einmal `kontakte.put` nach `groups.set`). Die Tests nehmen jetzt `datalogTimeMs: 1000`. | SPEC 9.2: Standard `datalogTimeMs` auf 20 heben **oder** bei `limit` einmal wiederholen, bevor 403 kommt; Ausreißer im Audit-Log als `limit` erkennbar machen | SPEC 9.2, 8.5 |
| AW10 | **Geschlossener Modus und ungültige Tokens**: Legt ein Peer nur ein widerrufenes Token oder eines eines unbekannten Roots vor, wird er nie zugelassen; die Verbindung schließt nach `admissionS`, der Client sieht 502 statt 403. | so lassen (8.10 gewollt); in SPEC 8.10 als Hinweis | SPEC 8.10 |
| AW11 | **Ein Schreiber zur Zeit**: Alle schreibenden Methoden laufen unter einer Sperre pro Knoten (TS: ohne `await` zwischen Lesen und Schreiben; Go und Rust: Mutex), damit zwei Admins `node.json` nicht gegenseitig überschreiben. Ändert jemand die Datei von Hand, während der Knoten läuft, gewinnt der letzte Schreiber. | SPEC 11.4: Datei nicht von Hand ändern, solange der Knoten läuft, oder danach neu starten | SPEC 11.4 |

## 41. Befunde aus Schritt 3b.3: Lokaler Transport – ✅ übernommen in SPEC 0.33 (11.1 lokaler Transport normativ: Handshake, Rechte, Zugriff, Doppelstart, Adresse; 8.10 sofort zugelassen; 9.2 eine Adresse für alle lokalen; 9.3 `ip` null; 11.4 Standardadresse, Schlüssel `local` vorgesehen; 3 Named Pipe; LT7 und LT9 bleiben so, LT8 in A.5 offen)

Neu: `core/js/src/local.ts` (`serveLocal`, `localPath`, Adresse `{ path }` in
`connectHello`), `core/go/local.go` mit `local_windows.go` (Named Pipe mit überlappender
Ein-/Ausgabe über `golang.org/x/sys/windows`) und `local_other.go` (Unix-Socket),
`core/rust/src/local.rs` (`tokio::net::windows::named_pipe`, Unix-Socket); in Rust trägt
`SecureConn` jetzt einen beliebigen Byte-Strom (`BoxStream`) und `remote_addr`,
`serve_listener` ist in `start_node` und `serve_conn` geteilt. Tests `local.test.ts`,
`local_test.go`, `tests/local.rs` (je 3): frischer Knoten ohne Roots: über das Netz mit
einem Token des eigenen Roots `admin.roots.add` und `admin.config.set` 403, lokal ohne
Token Root hinzufügen und Grenze setzen, danach gilt der neue Root sofort über das Netz,
`admin.peers` zeigt die Verbindung mit Adresse `lokal`; ein Client, der einen anderen
Knoten erwartet, scheitert im Handshake; ein zweiter Knoten auf derselben Adresse scheitert
sofort. Interop: jeder Server mit `--config` lauscht zusätzlich lokal (`--local`), jeder
Client fügt dort ohne Token einen Root hinzu und entfernt ihn wieder.

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| LT1 | **Noise bleibt auch lokal**: Die Planung sagte „ohne Noise“. Umgesetzt ist derselbe Handshake mit HELLO wie über TCP. Nur so weiß der Client, dass die Pipe wirklich vom erwarteten Knoten gehalten wird (ein anderer Prozess könnte einen freien Namen zuerst belegen, „Pipe Squatting“), und es gibt keinen zweiten Weg durch die Aufrufschicht. Kosten: ein Handshake pro Verbindung, lokal unter 1 ms. | SPEC 11.1: lokaler Transport = gleicher Handshake (4) über Named Pipe/Unix-Socket; der Client SOLL die Peer-ID des Knotens prüfen | SPEC 11.1 |
| LT2 | **Lokal ist alles erlaubt**: Auf dem lokalen Listener läuft die Aufrufschicht ohne Zugang (8.1 „alle erlaubt“), auch im geschlossenen Modus, ohne Token, ohne Frist `admissionS`; der Übernahme-Schutz gilt nicht. Eigene Tokens (`held/`), Widerrufe und Audit-Log bleiben. Wer zugreifen darf, regelt allein das Betriebssystem. | SPEC 11.1: so festhalten; 8.10: lokaler Transport ausgenommen | SPEC 11.1, 8.10 |
| LT3 | **Rechte der Pipe**: Go und Rust setzen die Zugriffsliste `D:P(A;;GA;;;<SID des Benutzers>)`, also nur der Benutzer des Knotens, und `PIPE_REJECT_REMOTE_CLIENTS` (kein Zugriff über SMB). Node.js kann keine Zugriffsliste setzen: Die Standardliste gibt anderen Benutzern nur Lesen; da der Knoten erst antwortet, wenn der Client geschrieben hat (Noise IK: der Initiator beginnt), kann ein anderer Benutzer nichts tun. Unter Unix: Socket mit 0600. Der Client öffnet mit `SECURITY_IDENTIFICATION` (der Knoten kann nicht in seinem Namen handeln). | SPEC 11.1: Zugriff nur für den Benutzer des Knotens (MUSS); Hinweis zu Node.js | SPEC 11.1 |
| LT4 | **Doppelstart verhindert**: Die erste Instanz wird mit `FILE_FLAG_FIRST_PIPE_INSTANCE` angelegt (libuv tut das selbst), ein zweiter Knoten auf demselben Namen scheitert sofort mit Fehler statt Verbindungen zu teilen. Unter Unix wird eine Socket-Datei ohne lauschenden Knoten als Rest entfernt, eine belegte nicht. | so festhalten in SPEC 11.1 | SPEC 11.1 |
| LT5 | **Standardadresse**: Windows `\\.\pipe\alligator-<peer-id als Text>`, sonst `node.sock` im Ordner von `node.json`. Einen Schlüssel in `node.json` dafür gibt es noch nicht; die Peers nehmen `--local <Pfad>`. Zwei Knoten mit demselben Seed teilen sich unter Windows die Adresse (der zweite startet nicht, LT4). | SPEC 11.4: Standardadresse festhalten; Schlüssel `local` (Pfad oder false zum Abschalten) später, wenn ihn jemand braucht | SPEC 11.4 |
| LT6 | **Keine IP-Adresse**: Lokale Verbindungen stehen im Audit-Log ohne `ip`, `admin.peers` zeigt `lokal`. Für die Grenzen pro IP (9.2) zählen alle lokalen Verbindungen zusammen wie eine Adresse (TS und Go Schlüssel „“, Rust `::`); die Gesamtgrenzen gelten auch lokal. | SPEC 9.2: lokale Verbindungen zählen als eine Adresse; Anhang C: `ip` fehlt bei lokalen Verbindungen | SPEC 9.2, 11.3 |
| LT7 | **Go-Pipe selbst gebaut**: `net.Conn` über überlappende `ReadFile`/`WriteFile` mit Ereignis pro Vorgang; Fristen werden zu Beginn jedes Vorgangs gelesen (eine während eines Vorgangs neu gesetzte Frist wirkt erst beim nächsten), Ablauf bricht mit `CancelIoEx` ab. Reicht für den Handshake (nur dort gibt es Fristen) und die Aufrufschicht. | so lassen; falls später nötig `go-winio` prüfen (neues Paket, erst fragen) | – |
| LT8 | **Unix-Socket nur übersetzt**: Go wird mit `GOOS=linux go vet` geprüft, Rust nur mit `#[cfg(not(windows))]` geschrieben (kein Linux-Ziel installiert), TS nutzt denselben Code wie unter Windows. Gelaufen ist nur die Named Pipe. | in CI unter Linux laufen lassen (offen seit 1.9) | CI |
| LT9 | **Rust-Transport allgemein**: `SecureConn.stream` ist jetzt `Box<dyn AsyncRead + AsyncWrite>` statt `TcpStream`, die Aufrufschicht teilt mit `tokio::io::split` (eine Sperre statt zwei Hälften). Kein messbarer Unterschied in den Tests; `remote_addr` ist eigenes Feld. | so lassen | – |

## 42. Befunde aus Schritt 3b.4: Schemas – ✅ übernommen in SPEC 0.34 (7.2 Prüfung normativ: Reihenfolge, Gründe, `str` in Bytes, Zahlen, `struct`/`map`, `opt`, unbekannter Typ; 9.3 Reihenfolge 403 vor 400, Meldung, NOTIFY, Größe eines Frames statt Standardgrenzen, `input` SOLL; 11.1 Schemas der Admin-API; Anhang B `schema.json`; SC4 und SC8 in A.5 offen)

Neu: `core/js/src/schema.ts`, `core/go/schema.go` und `admin_describe.go`,
`core/rust/src/schema.rs` (mit `json_value` und `admin_describe`); `ADMIN_DESCRIBE` in
`admin.ts`. Die Prüfung sitzt in der Aufrufschicht (`handleCall`/`handleNotify` bzw.
`check_args`) und nimmt `args` aus der Beschreibung der Methode, ohne neues Feld. Vektoren
`vectors/schema.json`: 60 Fälle (Schema als JSON, Wert als CBOR-Hex, weil JSON 1 und 1.0
oder Bytes nicht unterscheidet) mit Pfad, Grund und Meldung, dazu die Beschreibungen der
Admin-API. Tests `schema.test.ts`, `schema_test.go`, `tests/schema.rs` und ein Test im
Knoten (über das Netz 403, lokal 400 mit Pfad, `$describe` mit den Schemas).

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| SC1 | **Erster Verstoß, festgelegte Reihenfolge**: An jeder Stelle erst der Typ, dann `enum`, dann `min`/`max`, dann die Kinder; Arrays und Tupel nach Index, Maps und Structs nach ihren Schlüsseln in der Reihenfolge von W5 (bytewise nach der CBOR-Codierung, also kurze Schlüssel zuerst), bei Structs die Schlüssel aus Schema und Wert zusammen. Gründe `type`, `enum`, `min`, `max`, `missing`, `unknown`. Ohne feste Reihenfolge würden die Sprachen verschiedene Verstöße melden (Go-Maps sind ungeordnet, JS ordnet Zahlen-Schlüssel um). | SPEC 7.2: Reihenfolge und Gründe normativ | SPEC 7.2 |
| SC2 | **Meldung im `ERROR 400`**: `<pfad>: <grund>`, Pfad ab `args`, Index in Klammern, Text-Schlüssel mit Punkt (`args[0].limits.connections: type`), Ganzzahl-Schlüssel ebenfalls in Klammern. Alle drei Sprachen senden denselben Text. | SPEC 9.3: Form der Meldung (SOLL) | SPEC 9.3 |
| SC3 | **Erst die Berechtigung, dann das Schema**: Ein Peer ohne Recht bekommt 403, auch mit falschen Argumenten; so kann er Schemas nicht über die Fehler ausspähen. `$describe` selbst ist für zugelassene Peers frei (7.1). Ein `NOTIFY` mit falschen Argumenten wird still verworfen. | SPEC 9.3: Reihenfolge 404 → 400 (kind) → 403 → 400 (Schema) | SPEC 9.3, 6.2 |
| SC4 | **Nur `args` wird geprüft**: `input` (Items des Eingabe-Streams) noch nicht; `item` und `result` beschreiben die eigene Ausgabe und werden nicht geprüft. | `input` später in der Aufrufschicht prüfen (Item verwerfen → `ERROR 400`, Aufruf endet); bis dahin so in A.5 | SPEC 7.2, A.5 |
| SC5 | **`str` in UTF-8-Bytes**: `min`/`max` zählen bei `str` die Bytes, nicht die Zeichen („äö“ hat 4). Das ist in allen Sprachen billig und passt zu den Grenzen der Frames. | SPEC 7.2: so festhalten | SPEC 7.2 |
| SC6 | **`struct` ist streng**: Ein Schlüssel, der nicht in `fields` steht, ist ein Verstoß (`unknown`); Schlüssel nur Text. `map` nimmt Schlüssel nach W5 (Text oder Ganzzahl) ohne eigenes Schema für die Schlüssel. Ein neuer optionaler Schlüssel lässt ältere Knoten 400 antworten. | SPEC 7.2: so festhalten; wer erweitern will, nimmt `map` | SPEC 7.2 |
| SC7 | **Zahlen**: `int`/`uint` nur Ganzzahlen (−0 ist Gleitkomma, W3), `float` nimmt beides; `min`/`max` vergleichen exakt über Ganzzahl und Gleitkomma (Go `big.Float`, Rust `i128`/`f64`, JS `number`/`bigint`); NaN erfüllt keine Grenze. `enum` vergleicht die kanonische Codierung und gilt auch neben einem anderen Typ. | SPEC 7.2: so festhalten | SPEC 7.2 |
| SC8 | **Kaputte Schemas**: Fehlt `t` oder ist der Typ unbekannt, passt kein Wert (`type`); die Methode ist dann nicht aufrufbar. Beim Anlegen des Dienstes wird das Schema noch nicht geprüft. `opt` wirkt bei Tupeln nur am Ende (Arrays haben keine Lücken). | Schema beim Anlegen des Dienstes prüfen (später); `opt` nur am Ende erlaubt, in SPEC 7.2 | SPEC 7.2, A.5 |
| SC9 | **Schemas der Admin-API**: alle 15 Methoden mit `desc`, `args`, bei Streams `item`, und `result`; `admin.config.set` mit `struct` (`mode` als `enum`, `limits` als `map` mit `uint`, `listen`, `adminRemote`). Dieselben CBOR-Bytes in allen Sprachen (1940 Byte für die 15 Einträge). Die Handler prüfen weiter selbst (Inhalt, z. B. gültige Root-ID); manche Meldungen sind jetzt die des Schemas. | SPEC 11.1: Schemas der Admin-API als Teil der Tabelle bzw. in Anhang C | SPEC 11.1, Anhang C |
| SC10 | **„Standardgrenzen ohne Schema“** (9.3) sind nicht umgesetzt: Ohne Schema begrenzt nur die Größe eines Frames (65519 Byte) die Argumente. | SPEC 9.3: Satz streichen oder durch „Größe eines Frames“ ersetzen | SPEC 9.3 |

## 43. Befunde aus Schritt 3b.5: `alligator-admin node …` – ✅ übernommen in SPEC 0.35 (9.2/11.1 lokale Verbindungen ohne Grenzen pro IP; 11 Befehlszeile: Ziel, Identität, Ziel-Datei ohne Schlüssel, Wiederholen still gescheiterter Handshakes, Werte; A.5: NC2 und NC3 im Code offen; NC6 „neu starten nötig“ bleibt Vorschlag)

Neu: `admin/src/node.ts` (Befehle unter `node`, eingehängt in `cli.ts`) und
`admin/src/node.test.ts`. Der Test legt mit den Befehlen der Phase 3 einen Root, die
Identität des Admins, ein Admin-Token (`right_prefix("admin.")`) und einen frischen Knoten
an, startet ihn als Peer in TS, Go bzw. Rust (`--config`, `--local`) und prüft: lokal
`connect`, `roots ls`, `groups set/ls`, `config set/get` (mit Verstoß gegen das Schema),
`call echo`, `tokens put/ls`, `revocations put`; über das Netz `connect`, `peers`, `log`,
`roots add` (403), `groups ls`, `tokens ls` und einen falschen Knoten. Die Zeilen sind in
allen drei Sprachen gleich (bis auf die neue Root-ID und Token-Ref je Test).

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| NC1 | **Ziel**: lokal genügt `--node node.json`; daraus folgen Peer-ID, App-Key, Profil und die Adresse der Pipe bzw. des Sockets (11.1, `--local` überschreibt sie). Über das Netz braucht es Peer-ID, `host:port`, App-Key, Profil und eine Token-Datei. `node connect` prüft das Ziel mit `admin.status` und merkt es in `admin.target.json` (nur Pfade und öffentliche Angaben, keine Schlüssel); die übrigen Befehle nehmen es von dort. | so lassen; später Ziel aus einem Ticket (Peer-ID und Adressen) | PLANUNG 9.3 |
| NC2 | **Identität des Admins**: `node whoami` legt `admin.seed` an (0600, über `*.seed` nie eingecheckt) und zeigt die Peer-ID für `token issue`. Lokal verbindet sich der Admin mit einer Wegwerf-Identität, denn der lokale Transport braucht kein Token; im Audit-Log hat so jeder lokale Befehl eine andere Peer-ID. | lokal `admin.seed` nehmen, wenn vorhanden, damit das Log einen Admin wiedererkennt | PLANUNG 9.3 |
| NC3 | **`handshakeRate` trifft lokale Befehle**: Alle lokalen Verbindungen teilen einen Schlüssel für die Grenzen pro IP (3b.3). Mehr als 10 Befehle in einer Sekunde (Skript, Test) lassen den Handshake still scheitern. Die Befehlszeile wiederholt deshalb nach 250, 500 und 1000 ms. | SPEC 9.3/11.1: lokale Verbindungen von `handshakeRate` und `connectionsPerIp` ausnehmen (nur der eigene Benutzer kommt an Pipe bzw. Socket) oder Wiederholen für Werkzeuge empfehlen | SPEC 9.3, 11.1 |
| NC4 | **Stille Fehler sind nicht unterscheidbar**: falsche Peer-ID, falscher App-Key und eine Grenze sehen für den Client gleich aus („Handshake gescheitert“, 9.3). Mit den Wiederholungen dauert ein falsches Ziel etwa 1,75 s bis zur Meldung. | so lassen (Absicht der Spec); die Meldung nennt die Ursachen | – |
| NC5 | **Werte auf der Befehlszeile**: Argumente als JSON, `hex:…` für Bytes, sonst Text; Ausgabe als JSON mit Bytes als `hex:…`, Peer-IDs als Text und Ganzzahlen über 2^53 als Text. JSON unterscheidet 1 und 1.0 nicht (W1 macht daraus ohnehin 1) und kennt keine Ganzzahl-Schlüssel. | reicht für Admin und Tests; für Gleitkomma und Ganzzahl-Schlüssel später `--cbor <hex>` | – |
| NC6 | **`config set schlüssel=wert…`**: Punkte bilden verschachtelte Maps (`limits.admissionS=3`); der Knoten prüft mit dem Schema aus 3b.4 und meldet z. B. `400 args[0].seed: unknown` wörtlich. Die Änderung wirkt erst nach dem Neustart (AW5); die Befehlszeile sagt das. | Feld „neu starten nötig“ in `admin.status` (wie AW5) | SPEC 11.1 |
| NC7 | **Übernahme-Schutz in der Praxis**: Mit dem Token `right_prefix("admin.")` über das Netz gibt `roots add` 403, lesen geht. Lokal geht alles ohne Token. Damit ist der Ablauf aus 5b.2 (frischer Root, frischer Knoten, Admin nur über die Befehlszeile) in allen drei Sprachen durchgespielt. | Abnahme 3b mit diesem Test belegen | PLANUNG 5b.2 |
| NC8 | **Ausgabe von `peers` und `log`**: `peers` zeigt die eigene Verbindung (`offen=1`, der Aufruf selbst); `log` zeigt den Peer als Pseudonym in Hex (14.2), nicht als Peer-ID. `--live` folgt beiden, bis der Prozess endet. | so lassen | – |

## 44. Befunde aus Schritt 3b.6: Auskunft und Löschung – ✅ übernommen in SPEC 0.36 (14.4 Umfang, Log über alle log-keys, Audit-Log bleibt ganz, Widerrufe zu gelöschten Tokens, „Löschen ist kein Widerruf“; 11.1 IDs 55/56; Anhang C `privacy-export`/`privacy-delete`; PV8 in A.5 offen)

Neu: `core/js/src/privacy.ts`, `core/go/privacy.go`, `core/rust/src/privacy.rs`, dazu
`storeEntries`/`storeRemove` (Token-Speicher), `keyCacheOf`/`forgetStaticKey` (Cache
statischer Schlüssel) und `tokenRevocationIds` (Revocation-IDs aus dem Protobuf, gleich
denen der Biscuit-Bibliothek). Die Peers bieten beide Methoden mit `--config` an. Tests
`privacy.test.ts`, `privacy_test.go`, `tests/privacy.rs`: Peer mit zwei Tokens und einem
verbotenen Aufruf, Auskunft, ein Token widerrufen, Löschung, danach `echo` 403, Löschen
wiederholbar. Im Admin-Test `node privacy export|delete` gegen TS, Go und Rust.

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| PV1 | **Form der Antworten**: `export` = `{peer-id, tokens: [* token-bundle], log: [* audit-entry], verbindungen: [* peer-info], schluessel: [* bstr]}`; `delete` = `{geloescht: {tokens, schluessel}, bleibt: {log, log-bis, widerrufe, verbindungen}}`. `log-bis` ist der jüngste Eintrag plus 30 Tage (ms) oder `null`. Tokens aufsteigend nach token-ref, Log in der Reihenfolge der Dateien. In allen drei Sprachen gleich. | SPEC 14.4 und Anhang C: CDDL `privacy-export`, `privacy-delete` | SPEC 14.4, Anhang C |
| PV2 | **Was ein Knoten heute zu einer Peer-ID hält**: Tokens in `tokens/` (der Speicher kennt nur token-refs, darum werden alle Tokens gelesen und die `holder`-Facts verglichen; höchstens 10 000), dieselben im Authorizer, Log-Einträge als Pseudonym, den statischen ML-KEM-Schlüssel (nur Profil `pq`) und offene Verbindungen. Adress-Records, Workflow-Läufe und Relay-Reservierungen gibt es noch nicht. | SPEC 14.4: Liste als „soweit der Knoten sie hat“; neue Speicher (Phase 4, 3c) gehören in beide Methoden | SPEC 14.4 |
| PV3 | **Log über alle log-keys**: Das Pseudonym wird mit jedem vorhandenen Schlüssel berechnet (14.3), so findet die Auskunft auch Einträge aus dem vorigen Zeitraum. Die Einträge zeigen das Pseudonym, nicht die Peer-ID. | so festhalten | SPEC 14.3, 14.4 |
| PV4 | **Löschen ist kein Widerruf**: Ein Peer, der das Token noch hat, legt es bei der nächsten Verbindung wieder vor, und der Knoten speichert es neu (im Admin-Test: nach `delete` geht `status` wieder, `tokens=1`). Wer den Zugang beenden will, widerruft (8.8). Offene Verbindungen bleiben offen, verlieren aber ihre Tokens (gleich danach `echo` 403). | SPEC 14.4: Hinweis „Löschung entfernt gespeicherte Daten; den Zugang beendet ein Widerruf“; offene Verbindungen nicht schließen (der Admin kann selbst die eigene sein) | SPEC 14.4 |
| PV5 | **Widerrufe zählen**: `bleibt.widerrufe` zählt bekannte Widerrufe, deren Revocation-ID zu einem Block eines gelöschten Tokens gehört. Dafür liest `tokenRevocationIds` die Signaturen der Blöcke direkt aus dem Protobuf, ohne Root und ohne Bibliothek (Rust und Go ohne `pq`-Root). Widerrufe zu Tokens, die nicht mehr im Speicher sind, lassen sich keinem Peer zuordnen. | SPEC 14.4: „Widerrufe zu den gelöschten Tokens“ | SPEC 14.4 |
| PV6 | **Audit-Log bleibt ganz**: Alle Arten (`forbidden`, `token`, `conn`, `rejected`) dienen der Sicherheit (9.3); darum löscht `delete` keine Einträge, sondern nennt Zahl und Frist. Die IP-Adressen darin werden nach 7 Tagen gekürzt wie immer. | SPEC 14.4: „Einträge im Audit-Log bleiben bis zum Ende ihrer Frist“ statt „die für die Sicherheit nötig sind“ | SPEC 14.4 |
| PV7 | **IDs und Schemas**: `admin.privacy.export` 55, `.delete` 56; Argument `[peer-id]` als `bytes`, die Peer-ID wird wie im Handshake geprüft (sonst 400). Ergebnis `map`. Die Admin-Beschreibungen in `vectors/schema.json` haben jetzt 17 Einträge. | SPEC 11.1: IDs 40–56 in der Reihenfolge der Tabelle bzw. 55/56 für `privacy` | SPEC 11.1 |
| PV8 | **Auskunft ist selbst Personendaten**: Die Antwort enthält Tokens (mit Rechten und Gruppen) und Zeitpunkte; sie geht nur über die Admin-API und verschlüsselt. `alligator-admin node privacy export` gibt sie als JSON aus; über alle Knoten zusammengefasst (14.4) gibt es das noch nicht. | `alligator-admin privacy export|delete` über alle Knoten eines Netzes später (mit einer Liste von Zielen) | PLANUNG 9.3 |

**Nachtrag 2026-12-24 (RF26, SPEC 0.130)**: alles durchgesehen, was ein Knoten auf die Platte schreibt
oder länger im Speicher hält.

| Speicher | Inhalt | Auskunft | Löschung |
|---|---|---|---|
| `tokens/`, Authorizer | Tokens mit `holder` | `tokens` | gelöscht |
| `audit/` | Pseudonym, IP-Adresse, Methode | `log` | bleibt bis zur Frist, gezählt |
| `revocations/` | Revocation-IDs | neu `revocations` (Zahl) | bleibt bis zur Frist, gezählt |
| `invites/<id>` | Einlösungen | `invites` | gelöscht, Tokens widerrufen |
| `invites/devices` | eigene Geräte, wartende Meldungen | **fehlte**, neu `devices`, `reports` | bleibt, neu gezählt |
| `held/<token-ref>.from` | einladender Knoten, seine Geräte, verlorene | **fehlte**, neu `from` | bleibt, neu gezählt |
| `node.json` | `peers`, `connect.keep`, `relay.use`, `dht.bootstrap`, `roots`, `trustGroupsFrom` | **fehlte**, neu `config` | bleibt, neu gezählt |
| `dht.cache`, Tabelle | Peer-ID, Adresse, Zeit | `dht` | gelöscht |
| DHT mit `verify` (Arbeitsspeicher, seit 0.129) | geprüfte Peers bis höchstens 24 h, Adressen gescheiterter Prüfungen | **fehlte**, neu `dht-verify` | gelöscht, neu unter `dht` mitgezählt |
| Cache statischer Schlüssel | ML-KEM-Schlüssel je Peer-ID | `keys` | gelöscht |
| Adress-Records (Arbeitsspeicher) | Peer-ID, Adressen, Zeit | **fehlte**, neu `records` | neu gelöscht |
| Verbindungsmanager (Arbeitsspeicher) | Fehlschläge in Folge mit versuchten Adressen, bis zum nächsten Erfolg oder Neustart | **fehlte**, neu `attempts` | neu gelöscht |
| offene Verbindungen | Peer-ID, IP-Adresse; dazu Reservierungen am Relay, Manifeste, vorgelegte Tokens | `connections` | bleiben offen, gezählt |

| Nr. | Befund | Festlegung | Wo |
|---|---|---|---|
| PV9 | **Zwei Speicher mehr als in RF26 vermutet**: Den Cache der Adress-Records verlangte 14.4 schon („sobald es sie gibt“), er fehlte seit 4c. Der Verbindungsmanager behält die versuchten Adressen eines Peers, den er nicht erreicht, bis zum Neustart. | beide in Auskunft und Löschung | SPEC 14.1, 14.3, 14.4 |
| PV10 | **`config` statt `peers`**: In `node.json` steht ein Peer nicht nur unter `peers`, sondern auch in `connect.keep`, als Relay, als Startkontakt der DHT und als Root (im Profil `classic` hat der Root eines Netzes dieselbe Form wie eine Peer-ID). | eine Liste `{path, value}` mit dem Pfad wie in 11.4, damit der Betreiber den Eintrag findet | SPEC 14.4, Anhang C |
| PV11 | **Meldungen an und über den Peer**: Wer nur seinen eigenen Eintrag sieht, erfährt nicht, dass eine Meldung über ihn auf ein anderes Gerät wartet. | `reports` mit `to`, `about` und Art | SPEC 14.4 |
| PV12 | **Die Löschung entfernt nichts, woran Schutz oder Einstellungen hängen**: Ohne `lost` in `.from` wäre ein verloren gemeldetes Gerät wieder zugelassen, ohne die wartenden Meldungen erführe kein Kontakt vom Verlust. | nur zählen, unter `retained`; SPEC sagt, womit der Betreiber sie entfernt | SPEC 14.4 |
| PV13 | **Der eigene Adress-Record bleibt**, wenn jemand die eigene Peer-ID des Knotens löscht: `$lookup` antwortet damit. | nicht gelöscht, Zahl 0 | SPEC 14.4 |
| PV14 | **Unlesbare `node.json`**: Die Löschung hätte erst gelöscht und dann beim Zählen versagt. | was bleibt, liest sie zuerst | SPEC 14.4 |
| PV15 | **Nicht in den Methoden, mit Grund**: Einlösungen, die auf eine Bestätigung warten (höchstens 110 s); Zeit einer mDNS-Frage je Peer (10 min, ohne Adresse); Zeiten von `node.nat.*` je Peer (1 min); Entscheidungen im Cache (1 min); eigene Tokens in `held/` (der Knoten selbst ist `holder`, `admin.tokens.ls`); in TS der Cache geprüfter Ed25519-Schlüssel (höchstens 4096, ohne Zeit und Adresse). | so lassen; die Tests nennen je Speicher den Grund | – |
| PV16 | **DHT-Einträge für andere** kann der Knoten keinem Peer zuordnen. Neben jedem steht aber die IP-Adresse, von der er kam (IPv4 oder /64), für die Grenze je Adresse, bis der Eintrag abläuft (höchstens 26 h). Das stand nirgends. | in 14.1 genannt | SPEC 14.1 |
| PV17 | **Erinnerung an neue Speicher**: Ein Test je Sprache liest den Quelltext. Jede Stelle, die Dateien schreibt, und jede Tabelle nach Peer-ID, Bytes oder Text steht dort mit Begründung; kommt eine dazu, ist er rot und sagt, was zu tun ist. | Grenze: Er sieht Felder und benannte Typen, keine Tabellen innerhalb einer Funktion | SPEC 14.4, A.5 |
| PV18 | **Außerhalb des Knotens**: Dateien von Befehl und App (Liste der Knoten, `.allowed`, das Verzeichnis des Admins) erreicht die Admin-API nicht. | gehört zu PV8 (über alle Knoten) | – |
| PV19 | **Zähler je IP-Adresse bleiben oft bis zum Neustart**: `limits.rate`, `limits.keyFetches`, die Grenze eigener Verbindungen je Ziel-IP und falsche Einladungs-Codes räumen erst ab 10 000 Einträgen oder beim nächsten Mal derselben Adresse auf. 14.3 nennt für die DHT 1 min, für diese keine Frist. | Erledigt 2026-12-24 in SPEC 0.132, siehe „Erledigt PV19“ in Abschnitt 68 | SPEC 14.3 |
| PV20 | **Prüfungen der DHT fehlten**: 4d.5 (0.129) und RF26 entstanden zur selben Zeit. Beim Zusammenführen meldeten die neuen Tests fünf Tabellen von `verify`; zwei davon gehören zu einem Peer (geprüft bis wann, Adressen gescheiterter Prüfungen). Dazu fehlte in `dht` der Kontakt, der bei einem vollen Bucket nur Ersatzkandidat ist, obwohl die Löschung ihn schon entfernte. | neues Feld `dht-verify`; Ersatzkandidaten unter `dht` | SPEC 14.4, Anhang C |
| PV21 | **Der Erinnerungstest war in Rust und Go zu eng**: Er fand nur Tabellen, deren Schlüssel Text, Bytes oder Peer-ID heißt, nicht die mit eigenem Typnamen (`HashMap<Key, …>`) oder Platzhalter (`HashMap<K, …>`). | Er meldet jetzt jede Tabelle, deren Schlüssel keine Zahl ist. | `rust/tests/privacy_stores.rs`, `go/privacy_stores_test.go` |
| PV22 | **Anzeige in Befehl und App**: Peer-IDs unter `to`, `about`, `devices` und `lost` standen als `hex:…` da, und „IDs verdecken“ in der App ließ ein Ticket `alg1…` lesbar, das jetzt unter `config` vorkommt. | beides behoben, mit Test | – |
| PV23 | **Quellen gescheiterter Prüfungen der DHT** (`dht-check.sources`): Je IP-Adresse (IPv6 als /64) merkt sich ein Knoten mit `verify`, wie viele Prüfungen gescheitert sind. Das zählt nur 1 h, blieb aber bis zum Neustart oder bis 10 000 Einträge zusammenkamen. In 14.1 und 14.3 stand es nicht. | Erledigt 2026-12-24 in SPEC 0.131: Die Schleife der DHT (alle 5 s) vergisst sie nach 1 h, in TS, Go und Rust. Die Vektoren geben mit und ohne Vergessen dieselben Antworten. Gescheiterte Prüfungen je **Kontakt** bleiben: Nach ihrer Zahl verdoppelt sich die Pause (2.3); sie stehen in der Auskunft, und die Löschung nimmt sie weg. | SPEC 14.1, 14.3 |
| PV24 | **Weitere Zähler räumten nur auf, wenn wieder jemand kam**: Gäste am Relay, Anfragen und `store` der DHT, `node.nat.punch` mit den Adressen der Gegenseite, `node.nat.dialback`. | Erledigt 2026-12-24 in SPEC 0.132, siehe „Erledigt PV24“ in Abschnitt 68 | SPEC 14.1, 14.3 |

## 45. Befunde aus der Abnahme von Phase 3b – ✅ übernommen in SPEC 0.37 (11.1 `roots.remove` 400 vor 404, „Gleiche Antworten“ mit den zustandsabhängigen Feldern; A3b3 stand schon in 8.10; A.5: A3b4 und A3b5 offen; A3b6 umgesetzt 2026-12-21, in SPEC 0.38)

Neu: `admin/src/abnahme.test.ts` (die drei Kriterien aus 5b.2), `admin/src/testkit.ts`
(Peers starten, gemeinsam mit `node.test.ts`); `--token` darf bei `alligator-admin node …`
mehrfach stehen. Mit `ABNAHME_ZEILEN=1` gibt der Test die verglichenen Zeilen aus.

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| A3b1 | **`admin.roots.remove` mit kaputter Root-ID**: TS antwortete 404 („nicht in node.json“), Go und Rust 400 („keine gültige Root-ID“). TS prüft jetzt wie bei `admin.roots.add` (behoben). | SPEC 11.1: „ungültige Root-ID `ERROR 400`“ auch für `.remove`; Reihenfolge 400 vor 404 | SPEC 11.1 |
| A3b2 | **„Gleiche Bytes bei gleichem Zustand“** gilt bis auf Werte, die sich zwischen Knoten notwendig unterscheiden: in `admin.status` die eigene Peer-ID und die Laufzeit, in `admin.peers` `seit`, in `admin.log` Zeit und Pseudonym (eigener log-key je Knoten). Alles andere, auch die Arten und Details der Log-Einträge nach demselben Ablauf (`forbidden echo`, `token revoked` …), ist byte-gleich. | SPEC 11.1: diese Felder als zustandsabhängig nennen | SPEC 11.1 |
| A3b3 | **Ein widerrufenes Token allein lässt nicht zu**: Im geschlossenen Modus (8.10) wird eine Verbindung, deren einziges Token widerrufen ist, nie zugelassen; der Client sieht dann keinen 403, sondern das Ende der Verbindung. Für „danach 403“ legt der Admin zusätzlich sein Admin-Token vor; dafür darf `--token` jetzt mehrfach stehen. | so lassen (richtiges Verhalten); in 8.10 als Beispiel nennen | SPEC 8.10 |
| A3b4 | **Widerrufe gehen an jeden Knoten einzeln**: `node revocations put` lokal an drei Knoten. Untereinander verteilen sich Widerrufe nur über `$revocations` (8.8) bei bestehender Verbindung; frische Knoten ohne Verbindung erfahren nichts. | `alligator-admin` mit einer Liste von Zielen (wie PV8): Widerruf, Auskunft und Löschung an alle Knoten eines Netzes | PLANUNG 9.3 |
| A3b5 | **Nur Profil `classic`**: wie AB5; im Profil `pq` lehnt Rust jedes Token ab, solange ML-DSA-65 fehlt. | offen lassen (A.5). ✅ Erledigt in SPEC 0.44 (Abschnitt 50) | SPEC A.5 |
| A3b6 ✅ | **Offen aus 3b.5** (umgesetzt 2026-12-21: `admitConn`/`AdmitConn`/`admit_conn` lassen für lokale Verbindungen nur `total` und `handshakes` gelten, Test je Sprache mit 20 lokalen Verbindungen auf einmal; die Befehlszeile nimmt lokal `admin.seed`): lokale Verbindungen zählen in allen drei Knoten noch für `connectionsPerIp` und `handshakeRate` (SPEC 0.35 sagt: nicht); die Befehlszeile wiederholt. Die Abnahme läuft trotzdem, braucht aber die Wiederholungen. Lokal nimmt die Befehlszeile noch eine Wegwerf-Identität statt `admin.seed`. | vor Phase 4 umsetzen (klein: `ipKey` für lokale Verbindungen ausnehmen) | SPEC 9.2, 11.1 |

## 46. Befunde aus Schritt 4.2 – ✅ übernommen in SPEC 0.39 (2 Multiaddr-Teilmenge mit M2, M3, M6, M8; 11.1 M4; A.3 M1; A.5 M6 offen in JS, M7, M9; M5, M10, M11 nur im Code)

Neu: `go/multiaddr.go`, `js/src/multiaddr.ts`, `rust/src/multiaddr.rs` mit Tests,
`go/cmd/vectors/multiaddr.go` erzeugt `vectors/multiaddr.json`. Ohne neues Paket.

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| M1 | **Eigene Teilmenge statt Bibliothek**: je Sprache etwa 300 Zeilen für Kodierung, Prüfung und Happy Eyeballs. Die Bytes sind mit dem Multiaddr-Standard verträglich (gleiche Codes, `unix` mit führendem `/` wie `go-multiaddr`). | A.3: Multiaddr ohne Bibliothek, eigene Teilmenge mit gemeinsamen Vektoren | SPEC A.3 |
| M2 | **Strenge Regeln fehlten in der SPEC**: varint minimal (höchstens 9 Byte), höchstens 512 Byte; `ip4` ohne führende Nullen; `ip6` ohne Zone; `tcp` 0–65535 ohne führende Nullen und ohne Vorzeichen; `dns*` nach LDH (Labels 1–63 aus Buchstaben, Ziffern und `-`, nicht am Rand, insgesamt höchstens 253, kein `_`, kein Punkt am Ende); `unix` nur am Ende; `alg-relay` ist eine gültige Peer-ID mit Längenpräfix (Textform wie 1); unbekannte Codes und Namen werden abgelehnt. | als Regeln in Abschnitt 2 | SPEC 2 |
| M3 | **Kanonischer Text**: Text → Bytes → Text gibt eine feste Form. `ip6` nach RFC 5952 (klein, längste Nullfolge ab 2 Gruppen als `::`, eine einzelne Null bleibt), IPv4-mapped als `::ffff:a.b.c.d`, sonst kein eingebettetes IPv4 (`::1.2.3.4` wird `::102:304`). Go (`netip`) und Rust (`Display`) geben das von selbst aus, JS hat einen eigenen Formatierer. Signiert wird immer über die Bytes. | in Abschnitt 2; `listen` in `node.json` bleibt so, wie es geschrieben ist | SPEC 2 |
| M4 | **Named Pipes**: `/unix/\\.\pipe\…` ist unter Windows die Named Pipe; beim Wählen fällt das führende `/` weg. | in 11.1 nennen | SPEC 11.1 |
| M5 | **Eine Regel für DNS-Namen**: `listen` in `node.json` hatte eigene Prüfungen für `ip4`, `ip6` und DNS-Namen; sie laufen jetzt in allen drei Sprachen über denselben Parser (`config.json` unverändert grün). Die eigenen Prüfungen sind entfernt. | — | — |
| M6 | **Happy Eyeballs**: Versuch i beginnt 250 ms nach Versuch i−1 oder sofort, wenn alle laufenden gescheitert sind (wie RFC 8305). Es gewinnt der erste vollständige Handshake mit HELLO, also auch mit geprüfter Peer-ID; eine falsche Peer-ID an einer Adresse ist ein Fehlschlag, kein Treffer. Nicht wählbare Adressen werden übersprungen. Die übrigen Versuche: Go bricht sie über den Kontext ab, Rust verwirft sie, TS schließt sie erst, wenn sie fertig sind (ein hängender Versuch läuft bis zur Handshake-Frist). | SPEC 2 so fassen; in TS ein `AbortSignal` für `connect` (klein) | SPEC 2, Code |
| M7 | **Windows**: Ein abgelehnter Verbindungsaufbau scheitert in Rust (tokio) erst nach etwa 2 s (SYN-Wiederholungen), in Go und Node sofort. Mit mehreren Adressen fängt Happy Eyeballs das ab, mit einer einzigen Adresse wartet Rust 2 s. | so lassen, in den Tests eine Adresse nehmen, die sofort schließt | — |
| M8 | **`dns4`/`dns6`** schränken die Auflösung ein (Go `tcp4`/`tcp6`, Node `family`, Rust filtert nach `lookup_host`). Wählbar sind in Phase 4 nur `<ip4\|ip6\|dns\|dns4\|dns6>/tcp` und `unix`; `alg-relay` wird gelesen, aber noch nicht gewählt (Phase 6). | — | — |
| M9 | **API**: `connectAddrs` (TS), `DialAddrs` (Go), `connect_addrs` (Rust) kommen neben die bisherigen Funktionen mit Host und Port, die als untere Schicht bleiben. Die Test-Peers und `alligator-admin` nehmen weiter `host:port`. | Umstellung der Peers und der Befehlszeile auf Multiaddr mit 4.5 (`$lookup` liefert Multiaddrs) | PLANUNG 4.5 |
| M10 | **Vektor-Generator war nicht deterministisch**: Biscuit hängt Blöcke mit zufälligen Schlüsseln an, deshalb schrieb jeder Lauf `token-precheck.json` neu (die Tokens bleiben gültig, alle Tests grün). Jetzt mit festem Seed (`biscuit.WithRNG`, ChaCha8); zwei Läufe ergeben dieselben Dateien. `token-precheck.json` hat sich dabei einmal geändert. | — | — |
| M11 | **Zeitkritische TS-Tests**: Direkt nach den Builds schwankte die TS-Suite (Frist `admissionMs` 300 ms, Rate pro Sekunde); danach neun Läufe hintereinander grün. Der Audit-Test macht die drei Handshakes jetzt direkt hintereinander. | im Blick behalten | — |

## 47. Befunde aus Schritt 4.3 – ✅ übernommen in SPEC 0.40 (1 Torsionsfreiheit und Ed25519-Regel aus R5; 2 Record mit R1–R4, R6–R8; 8.8 R5; Anhang C; A.5). R5 im Code umgesetzt, SPEC 0.41 (A.5): Torsionsprüfung in allen drei Sprachen, `verifyEd25519` in JS, Vektoren mit Torsionsanteil, Fuzzkorpus neu erzeugt

Neu: `go/addrrecord.go`, `js/src/addrrecord.ts`, `rust/src/addrrecord.rs` mit Tests;
`go/cmd/vectors/addrrecord.go` erzeugt `vectors/address-record.json`. Aus Seed, Profil,
Zeit, Adressen und ttl entsteht in allen drei Sprachen derselbe Record (Ed25519 ist
deterministisch).

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| R1 | **`ttl` hatte keine Grenzen**: Ein Record mit sehr großem `ttl` gälte praktisch ewig, und `seq + ttl·1000` könnte in JS über 2^53 laufen. Umgesetzt: 1 ≤ `ttl` ≤ 7 Tage (604 800 s), `seq` ≤ 2^53 − 1 (wie bei Widerrufen). | in 2 | SPEC 2 |
| R2 | **Gültigkeit in ms**: „bis `seq / 1000 + ttl` (Sekunden)“ lässt offen, wie gerundet wird. Umgesetzt: gültig bis `seq + ttl·1000` ms einschließlich, abgelaufen bei `now > seq + ttl·1000`; Zukunft: `seq > now + 300 000` wird verworfen. | in 2 so fassen | SPEC 2 |
| R3 | **„Ohne static-ek höchstens 1 KB“** präzisiert: Länge des ganzen Records minus 1187 Byte (der `static-ek` als CBOR-bstr) ≤ 1024. 16 IPv6-Adressen passen leicht (rund 460 Byte), 16 lange DNS-Namen nicht. | in 2 | SPEC 2 |
| R4 | **Strenge Prüfung**: ohne Tag 18; protected genau `bstr(a10127)`; unprotected leer; Signatur 64 Byte; Record und Payload kanonisch codiert (JS vergleicht mit der Neucodierung, weil `decodeValue` Floats wie `1.0` als Zahl liest); jede Adresse eine gültige Multiaddr nach 2, sonst ist der ganze Record ungültig; 0–16 Adressen; `static-ek` nur im Profil `pq` und passend zum Hash. 35 ungültige Fälle in den Vektoren. | in 2 | SPEC 2 |
| R5 | **Ed25519-Prüfung war nicht festgelegt**: Go (`crypto/ed25519`) und Rust (`verify`, nicht `verify_strict`) prüfen nach RFC 8032 **ohne** Cofactor, verlangen `s < L` und kanonische Codierungen und nehmen R kleiner Ordnung an. noble (JS) prüft **immer mit** Cofactor; mit `zip215: false` verlangt es wenigstens kanonische Codierungen. Gleich entscheiden die drei nur, wenn A und R keinen Torsionsanteil haben. Wer seinen eigenen Schlüssel oder seine Signatur absichtlich mit Torsionsanteil baut, bekommt einen Record, den JS annimmt und Go und Rust nicht (schadet nur seiner eigenen Erreichbarkeit, ist aber eine Abweichung). Der Grenzfall R = Neutralelement steht als `parse_valid` in den Vektoren; alle drei nehmen ihn an. **Die Widerrufe in JS prüfen noch mit der Voreinstellung `zip215: true`** (nimmt auch nicht kanonische Codierungen an). | Eine Regel für alle Ed25519-Signaturen außerhalb von Noise und Biscuit (Records, Widerrufe): RFC 8032 ohne Cofactor, `s < L`, kanonische Codierung; Peer-IDs und Root-IDs MÜSSEN torsionsfrei sein (`[L]A = O`), und JS prüft zusätzlich R auf Torsionsfreiheit; Vektoren mit Torsionsanteil; JS-Widerrufe auf `zip215: false` | SPEC 1, 2, 8.8, Code |
| R6 | **Speicher**: pro Peer-ID der Record mit der höchsten `seq`; derselbe Record noch einmal = `known`; gleiche `seq` mit anderem Inhalt = `old` (der erste bleibt); Ergebnisse `ok`, `known`, `old`, `expired`, `future`, `invalid`. Höchstens 10 000 Einträge; ist der Speicher voll, weicht der Eintrag, der am frühesten abläuft (bei Gleichstand die kleinere Peer-ID). Abgelaufene Einträge fallen beim Lesen weg. | in 2 | SPEC 2 |
| R7 | **Zeit rückwärts**: `seq` ist die Uhrzeit. Geht die Uhr eines Knotens zurück, sind seine neuen Records `old`, bis die alte Zeit wieder erreicht ist. | Knoten nimmt `seq = max(jetzt, letzte seq + 1)`; mit 4.5 | SPEC 2, PLANUNG 4.5 |
| R8 | **Filter beim Prüfen?** Ein Record darf jede gültige Multiaddr enthalten, auch Loopback und LAN. Gefiltert wird beim Veröffentlichen (LAN nur über mDNS) und beim Wählen fremder Adressen (2); beides kommt mit 4.5. | so lassen | — |

## 48. Befunde aus Schritt 4.4 – ✅ übernommen in SPEC 0.42 (2 Ticket mit T1–T3; Anhang C; A.5 mit T5–T8; T4 in 9.3)

Neu: `go/ticket.go`, `js/src/ticket.ts`, `rust/src/ticket.rs` mit Tests;
`go/cmd/vectors/ticket.go` erzeugt `vectors/ticket.json`. Im Admin: `admin/src/qr.ts`
(QR-Code nach ISO/IEC 18004, selbst gebaut, entschieden 2026-12-21), `admin/src/ticket.ts`
mit `ticket create` und `ticket show`, Tests `qr.test.ts` und `ticket.test.ts`.

Größen (Seed 1, Adressen `/ip4/203.0.113.7/tcp/4100` und `/dns/knoten.example.org/tcp/443`,
QR mit Fehlerkorrektur M):

| Ticket | Zeichen | QR in Großbuchstaben (alphanumerisch) | QR im Byte-Modus |
|---|---|---|---|
| classic, nur Peer-ID | 65 | Version 4 (33×33) | Version 5 |
| classic, 2 Adressen | 118 | Version 5 (37×37) | Version 7 |
| pq, 2 Adressen | 172 | Version 7 (45×45) | Version 9 |
| pq, 2 Adressen, `static-ek` | 2 072 | Version 31 (141×141) | Version 38 |

| Nr. | Befund | Vorschlag | Wo |
|---|---|---|---|
| T1 | **Ticket war nur als Form beschrieben.** Umgesetzt, streng wie beim Record: Präfix `alg1` (Groß- und Kleinschreibung egal), Leerraum nur außen, base32 ohne Padding mit Füllbits null, deterministisches CBOR, Array mit 2 oder 3 Elementen, gültige Peer-ID, **höchstens 16** gültige Multiaddrs (SPEC sagt `[* …]`), `static-ek` nur im Profil `pq` und passend zum Hash, ohne `static-ek` höchstens 1024 Byte. Erzeugt wird klein geschrieben. | in 2 und Anhang C | SPEC 2, C |
| T2 | **QR-Codes in Großbuchstaben**: base32 in Großbuchstaben und `ALG1` liegen ganz im Alphanumerik-Modus des QR-Codes (5,5 statt 8 Bit pro Zeichen); das spart zwei Versionen. Ein gelesenes Ticket in Großbuchstaben ist gültig (T1). | in 2: „Für QR-Codes SOLL das Ticket in Großbuchstaben im Alphanumerik-Modus codiert werden, ohne `static-ek`.“ | SPEC 2 |
| T3 | **`static-ek` im QR-Code ist unhandlich** (Version 31, 141×141 Module, im Terminal nicht scanbar). `ticket create` lässt ihn darum ohne `--static-ek` weg und warnt ab Version 16. Der Empfänger holt den Schlüssel beim ersten Kontakt (Noise IK mit Rückfall, SPEC 5). | so lassen; in 2 „rund 2 KB“ durch die gemessenen Werte ersetzen | SPEC 2 |
| T4 | **CLI**: `ticket create [node.json]` nimmt `--addr` oder die Listen-Adressen ohne `0.0.0.0`/`::`; sind alle unspezifisch, bricht es mit Hinweis ab; ganz ohne Adresse entsteht ein Ticket nur mit Peer-ID (mit Hinweis). `ticket show` nimmt Text oder Datei. `--qr` zeichnet mit Halbblöcken und 4 Modulen Ruhezone, `--light` für helle Terminals. | in PLANUNG 9.3 (Admin-Befehle) aufnehmen | PLANUNG 9.3 |
| T5 | **QR-Encoder geprüft** gegen Werte aus dem Standard (Formatbits L und M, Versionsbits 7, Ausrichtungsmuster, Kapazitäten, Beispiel „HELLO WORLD“ 1-Q mit Daten- und Korrekturcodewörtern) und mit einem unabhängig geschriebenen Decoder im Test (eigene GF-Tabellen, Syndrome, Segment). Auf dem Rechner gibt es keinen QR-Leser (auch kein `BarcodeDetector` im Browser); **einmal mit dem Handy scannen** steht noch aus. | Handy-Test beim Abnehmen | — |
| T6 | **Ed25519 in JS war teuer**: `isTorsionFree` kostet in noble rund 2,3 ms, `parsePeerId` damit 2,6 ms pro Aufruf; das machte zeitkritische Tests unter Last wackelig. Geändert: geprüfte Schlüssel werden gemerkt (4096, älteste zuerst raus; `parsePeerId` jetzt 0,01 ms), und `verifyEd25519` rechnet die Gleichung ohne Cofactor selbst, genau wie Go: `encode([s]B − [k]A)` muss byte-gleich R sein. Damit braucht es keine eigene Prüfung von R. A.5 in SPEC 0.41 beschreibt noch den alten Weg. | A.5 berichtigen | SPEC A.5 |
| T7 | **Go nimmt Token-Text mit Füllbits ungleich null an**: `encoding/base32` ignoriert sie; Peer-ID und Ticket prüfen in Go die Neucodierung, `ParseTokenText` nicht. JS und Rust lehnen ab. | `ParseTokenText` in Go wie bei der Peer-ID prüfen; Vektor in `tokens.json` | Code, Vektoren |
| T8 | **Wackelige TS-Tests unter Last** (Aufruf endet mit 403, weil das Token noch nicht angekommen ist; Fristen): schon vorher gelegentlich, mit T6 seltener. Nach T6 7 Läufe in Folge grün. | beobachten; bei Bedarf in den Tests auf das Ereignis warten statt auf Zeit | Tests |

## 49. Offene Punkte, Teil 1 – ✅ übernommen in SPEC 0.43 (8.7, A.5)

Abgearbeitet aus A.5 (2026-12-21, Auftrag „alles fertig machen, nur lokal“):

| Nr. | Befund | Umsetzung |
|---|---|---|
| O1 | Go `ParseTokenText` nahm Füllbits ungleich null an. | Neucodierung vergleichen; `tokens.json` um `token_text` ergänzt (`node examples/token-vectors.ts … --text-only`, weil Biscuit-Signaturen zufällig sind). |
| O2 | `revocation.json` war nicht reproduzierbar (ML-DSA hedged). | `signRevocation(…, { deterministic: true })` nur für Vektoren; Datei einmal neu erzeugt. |
| O3 | **Rennen beim Zugang**: Im offenen Modus (und im geschlossenen, wenn der Peer schon zugelassen war) bearbeitete der Knoten CALLs, während die Tokens aus dem HELLO noch geladen wurden; ein erlaubter Aufruf bekam dann manchmal `403`. Betraf alle drei Sprachen. | CALLs warten (`helloLoading`/`helloLoad`/`hello_load`), höchstens bis zur Frist; NOTIFYs nicht (sie haben keine Antwort, ein verlorenes NOTIFY vor dem Laden steht als `forbidden` im Audit-Log). SPEC 8.7. |
| O4 | Datalog-Zeitgrenze unter Last (5 ms Wanduhr): Aufrufe bekamen `403`. 9.2 verlangte schon eine Wiederholung. | In allen drei umgesetzt. |
| O5 | Audit-Test mit Frist 300 ms war unter Last zu knapp. | 1 s. TS-Suite 8 von 8 Mal grün. |

## 50. ML-DSA-65 in Rust und Abnahmen im Profil pq – ✅ übernommen in SPEC 0.44 (4.1, 11.4, A.3, A.5)

Paket `ml-dsa` 0.1.3 (RustCrypto, in A.3 freigegeben; ohne Standard-Features, nur
`alloc`). Rust prüft jetzt Siegel (8.11) und pq-Widerrufe (COSE_Sign) und erzeugt den
eigenen hybriden Root wie JS und Go (gleiche Bytes, gleiches Siegel).

| Nr. | Befund | Umsetzung |
|---|---|---|
| P1 | Rust hatte im Profil `pq` jedes Token abgelehnt (AB5, A3b5). | `mldsa_key` aus ξ = HKDF(seed, "alligator/2 mldsa"), `ExpandedSigningKey`; Siegel und Widerrufe geprüft; Vektoren `authorizer.json` (neues Szenario „Profil pq: falscher Schlüssel“), `revocation.json`. |
| P2 | **Ohne Schlüssel `invalid` statt `root`**: 11.4 verlangt `root`, solange der ML-DSA-Schlüssel eines pq-Roots fehlt. Alle drei antworteten `invalid`. | Alle drei antworten `root`. |
| P3 | **Widerrufe nach dem Neustart verloren**: Fehlte beim Start der Schlüssel, verwarf der Speicher die gespeicherten pq-Widerrufe, behielt aber `maxSeq`. Der Knoten fragte nur ab `maxSeq` und holte sie nie wieder; widerrufene Tokens galten wieder (fail-open). | `roots/<root-id>.pq` vor `revocations/` lesen; ohne Schlüssel bleiben die Einträge ungeprüft liegen, die Datei wird nicht überschrieben; mit dem ersten Token, das den Schlüssel bringt, werden sie geprüft und sofort widerrufen, noch vor der Zulassung. Gelernte Schlüssel werden als `.pq` gespeichert. Tests in allen drei Sprachen. |
| P4 | **token-refs in der Abruf-Verbindung**: Beim ersten Kontakt im Profil `pq` standen die `token-ref`s auch im HELLO der Abruf-Verbindung (`kem-ct-r = null`), die keine Frames trägt: 17 Byte pro Token umsonst. Das Interop maß +34 statt ≤ 18 Byte gegenüber der Verbindung ohne Token. | Der Initiator lässt sie dort weg (4.1, SOLL). |
| P5 | Das Interop prüfte Zugang, Widerruf, Audit-Log und die Abnahmen 3 und 3b nur in `classic`. | Alle Blöcke laufen über beide Profile; die Test-Peers nehmen bei `--token` die Textform `alt1…` (mit Siegel und Schlüssel). |
| P6 | **Verklemmung in Rust**: Das Lernen des Schlüssels nach `add_token` nahm erst den Authorizer, dann den Widerrufs-Speicher; die Abfrage der Widerrufe umgekehrt. Nach dem ersten Client mit Token blieb der Server im Profil `pq` hängen (gefunden vom Interop, nicht von den Unit-Tests). | Überall erst Speicher, dann Authorizer. Go hält die Reihenfolge schon ein; JS hat keine Sperren. |
| P7 | `metadata` in `node.json` wurde nicht gelesen; Knoten aus der Datei liefen mit Stufe 0, `admin.config.*` kannte den Schlüssel nicht (aus A.5). | In allen drei Sprachen gelesen, geprüft (Vektoren), in `admin.config.get/set` und im Schema; der Peer nimmt die Stufe aus der Datei, außer `--level` steht da. Stufe 2 gibt beim Start einen Fehler, bis Phase 2b sie umsetzt. |

## 51. Konfiguration, Audit, Widerrufe, Schemas – ✅ übernommen in SPEC 0.45 (7.2, 8.8, 9.3, 11.4, 14.3, A.5)

Offene Punkte aus A.5, Teil 2. Alles in Go, TS und Rust mit gemeinsamen Vektoren; keine
neuen Pakete.

| Nr. | Befund | Umsetzung |
|---|---|---|
| K1 | Den lokalen Transport konnte man nicht verlegen oder abschalten; 11.4 nannte einen späteren Schlüssel `local`. | `local` in `node.json`: `null` = Standardadresse, Pfad relativ zu `node.json` (unter Windows nur `\\.\pipe\…`), `false` = aus. Vektoren `config.json` (34 Fälle). In `admin.config.get`, bewusst nicht in `.set`: ein Tippfehler schnitte sonst den lokalen Zugang ab. `alligator-admin` meldet bei `false` klar, dass nur das Netz bleibt. |
| K2 | **Audit-Fristen ohne Schreiben**: Aufgeräumt wurde nur beim Start und beim Schreiben. Ein Knoten, der tagelang nichts protokolliert, hielt alte Einträge (und ungekürzte IPs) zu lange (14.3, MUSS). | Stündlicher Timer (unref bzw. schwache Referenz, hält den Prozess nicht), räumt auf, wenn das letzte Mal 24 h her ist; gestartet beim Einrichten des Knotens. JS-Test mit Mock-Timern. |
| K3 | Tagesdateien mit kaputtem Ende blieben bis zum Ende der Frist liegen; jedes Lesen stolperte wieder darüber. | Aufräumen liest bis zum ersten kaputten Eintrag und schreibt die Datei ohne den Rest neu; ganz unlesbare werden gelöscht. Dafür fiel die Regel „junge Dateien überspringen“ weg. |
| K4 | **Lücken bei `seq`**: Kam `seq` 7 vor 6 an, fragte der Knoten ab 7 und holte 6 nie (ein Widerruf ging verloren). | Entschieden: `seq` beginnt bei 1 und steigt um genau 1 (8.8). Der Speicher führt pro Root die lückenlose `seq` und die bekannten darüber (auch abgelaufene und gelöschte); abgefragt wird ab der lückenlosen. Datei `[höchste, [* eintrag], lückenlos]`, alte Dateien mit 0. Vektoren `revocation.json` mit Schritten `gapless`. |
| K5 | Nach `bis` löschte der Speicher einen Eintrag, der Authorizer behielt die ID für immer. | `forgetRevoked`: Was das Aufräumen löscht, verlässt auch den Authorizer (Cache geleert). Das Rate-Limit für `$revocations` bleibt bei den übrigen Rate-Limits (das Interop fragt alle 300 ms, eine feste Grenze brächte nur Zeitfehler). |
| K6 | **Kaputte Schemas** fielen erst beim Aufruf auf: Ein Schema mit Tippfehler (`t: "zahl"`) ließ jeden Aufruf mit `400 args[0]: type` scheitern, ohne Hinweis auf die Ursache. | `schemaFault`/`describeFault` in allen drei Sprachen, Gründe `schema`, `t`, `key`, `value`, `opt`, `missing`; `createService` lehnt ab mit „Methode x: Schema args.elems[0].t: t“. Vektoren `schema.json`: `wellformed` (24) und `describes` (4); alle Admin-Beschreibungen gültig. |
| K7 | `input` wurde nicht geprüft; der Handler bekam beliebige Items. | Jedes Item vor dem Handler gegen `input`; der erste Verstoß beendet mit `400 input…` und bricht den Handler ab (9.3). Tests in allen drei Sprachen (das falsche Item erreicht den Handler nicht). |
| K8 | JS `connectAddrs` ließ die übrigen Versuche nach dem Gewinn weiterlaufen, ein hängender bis zur Handshake-Frist (10 s, offener Socket). | Ein `AbortController` für alle Versuche: Gewinn bricht die anderen sofort ab; `connectAddrs` und `connectHello` nehmen ein `AbortSignal`. Test: der hängende Socket schließt sofort. |

Offen bleiben: Multiaddrs in Test-Peers und Admin (mit `$lookup`, 4.5), Auskunft und
Widerrufe über alle Knoten (14.4).

## 52. `$lookup` und eigener Record – ✅ übernommen in SPEC 0.46 (2, 7.1, 11.4, A.5)

Schritt 4.5 in Go, TS und Rust mit gemeinsamen Vektoren (`vectors/lookup.json`); keine
neuen Pakete.

| Nr. | Befund | Umsetzung |
|---|---|---|
| L1 | Woher kommen die Adressen des eigenen Records? `listen` ist oft `0.0.0.0` oder eine Adresse hinter NAT. | Neuer Schlüssel `announce` in `node.json` (Multiaddr-Text, höchstens 16, keine doppelt); `null` = die öffentlichen aus `listen`. In `admin.config.get`, nicht in `.set` (eine falsche Adresse macht den Knoten unauffindbar). |
| L2 | `seq = max(jetzt, letzte + 1)` stand seit 0.39 in der SPEC, aber niemand erzeugte eigene Records. | `ownRecord`/`OwnRecord`/`own_record`: `ttl` 3600 s, neu bei Adresswechsel und nach ¾ der `ttl`, auch im eigenen Speicher. Vektoren mit zurückgestellter Uhr und Adresswechsel, Record byte-gleich. |
| L3 | „öffentlich“, „LAN“ und „Loopback“ waren nur in Worten beschrieben; `0.0.0.0/8`, `localhost`, `*.local`, IPv4-mapped und CGNAT blieben offen. | Tabelle der Bereiche in SPEC 2 und 34 Vektoren: `unspecified`, `loopback`, `multicast`, `lan`, `local`, `public`. CGNAT (`100.64/10`) und `fec0::/10` gelten als öffentlich. |
| L4 | Beim Wählen fremder Adressen fehlte `unix`: Ein fremder Record konnte auf den lokalen Admin-Zugang zeigen. | `unix` (Bereich `local`) fällt beim Wählen fremder Adressen weg. |
| L5 | **Hop hing bis zur Frist**: B fragte C über die Verbindung, die C aufgebaut hatte. Als Responder darf B dort erst senden, wenn C etwas geschickt hat (SPEC 4). | B nimmt für den Hop nur Verbindungen, auf denen er senden darf. Im Test meldet sich C deshalb mit einem `$lookup` bei B an (`--join`). |
| L6 | Wer darf was fragen? | Eigener Record: jeder zugelassene Peer (wer verbunden ist, kennt die Adresse ohnehin). Fremde: Recht `$lookup`, sonst 403 mit Audit `forbidden`. Falsche Argumente 400. Nur ein Hop, keine Weitergabe über mehrere Knoten. |
| L7 | Test-Peers und Admin nahmen nur `host:port`. | `--connect` (Peers) und `--addr` (Admin) nehmen auch Multiaddrs, im Admin mehrere mit Komma (Happy Eyeballs). Interop nutzt beides. |

Interop „A findet C über B“: pro Profil alle 9 Paare B, C (A wechselt), A wählt mit
`--dial-loopback` und ruft `echo`, ohne den Schalter bleibt keine Adresse übrig. Echte
Adressen hinter NAT kommen mit Phase 4b.

Offen bleiben: Auskunft und Widerrufe über alle Knoten (14.4).

## 53. mDNS – ✅ übernommen in SPEC 0.47 (2, 11.4, A.3, A.5)

Schritt 4.6 in Go, TS und Rust mit gemeinsamen Vektoren (`vectors/mdns.json`). Keine neuen
Pakete: Rust nutzt `socket2` direkt, das über `tokio` schon im Lockfile war.

| Nr. | Befund | Umsetzung |
|---|---|---|
| N1 | 4.6 nannte noch `id=<Textform>` im TXT-Eintrag; seit M6 steht dort die verdeckte ID. Ein Instanzname, ein TXT- und ein PTR-Eintrag hätten die ID dreimal ins LAN getragen, Ankündigungen sogar ungefragt. | Die verdeckte ID ist der Instanzname `<bid>._alligator._tcp.local`, kein TXT, kein PTR, keine Ankündigungen. Geantwortet wird nur auf eine gezielte Frage; wer niemanden sucht, sieht nichts. |
| N2 | Wer sucht, müsste sonst selbst auf 5353 lauschen (mit `SO_REUSEADDR` neben anderen mDNS-Diensten). | Frage von einem beliebigen Port; Antwort per Unicast an den Absender (wie „legacy unicast“, RFC 6762 6.7), TTL 10 s. So lernt auch niemand sonst im LAN, welche IP zu welcher ID gehört. |
| N3 | Welche Adressen? Rechnername, Loopback und IPv6 Link-local verraten etwas oder sind nicht wählbar. | Ziel `<bid>.local` statt Rechnername; ohne unspezifizierte, Multicast und Link-local IPv6; Loopback nur über Loopback; höchstens 16. |
| N4 | Bibliotheken (`hashicorp/mdns`, `mdns-sd`, `multicast-dns`) bringen Ankündigungen, Browsing und je eigene Regeln mit; byte-gleiche Vektoren wären so nicht möglich. | Eigene Umsetzung, etwa 350 Zeilen pro Sprache: DNS-Nachrichten ohne Kompression schreiben, mit Kompression lesen (Zeiger nur nach vorn), jeder Formfehler verwirft die Nachricht. 13 ungültige Nachrichten in den Vektoren. |
| N5 | Eine Frage mit gefälschtem Absender lässt einen Knoten an Dritte senden. | Höchstens 20 Antworten pro Sekunde; eine Antwort ist etwa 1,5- bis 2-mal so groß wie die Frage. |
| N6 | Die Uhren von Sucher und Knoten können um einen Tag auseinanderliegen. | Der Sucher fragt nach heute, gestern und morgen; der Knoten antwortet nur für heute. Test mit der Uhr des Suchers einen Tag zurück. |
| N7 | Unter Windows löste ein Lauschen auf 0.0.0.0:5353 eine Firewall-Abfrage aus. | Tests unter Windows nur per Unicast auf Loopback (`--mdns 127.0.0.1:0`, `--mdns-at`); echtes Multicast in Kubernetes (`interop/k8s-mdns.ts`, ein Pod, alle drei Sprachen). Die Test-Peers starten mDNS nur mit `--mdns`. |
| N8 | mDNS an- und abschalten. | `mdns` in `node.json`, Standard `true` (wie in Abschnitt 20 vorgeschlagen); in `admin.config.get`, nicht in `.set`. |
| N9 | Der Interop-Test der Knoten aus `node.json` schlug im Profil `pq` plötzlich fehl, auch auf dem Stand von 4.5: Die Clients brauchen dort mehr Handshakes und kamen schneller als `handshakeRate` (10/s pro IP) erlaubt; ob es reichte, hing von der Lage des Sekundenfensters ab (Audit `rejected:rate`). | Der Knoten verhielt sich richtig. Der Test setzt `handshakeRate` auf 1000; er prüft die Verwaltung, nicht die Grenzen. |

Offen bleiben: IPv6-Multicast (`ff02::fb`); in Rust bei `0.0.0.0` nur die Adresse der
Standardroute; ein echtes LAN mit mehreren Rechnern; Auskunft und Widerrufe über alle
Knoten (14.4).

## 54. pkarr – ✅ übernommen in SPEC 0.48 (2, 11.4, A.3, A.5)

Schritt 4.7 in Go, TS und Rust mit gemeinsamen Vektoren (`vectors/pkarr.json`). Keine neuen
Pakete: Rust nutzt `chacha20poly1305` direkt, das über `snow` schon im Lockfile war.

| Nr. | Befund | Umsetzung |
|---|---|---|
| P1 | Das Format von pkarr (Design-Dokumente im Repository `pubky/pkarr`): signiertes Paket `schlüssel ‖ signatur ‖ uint64be(µs) ‖ dns`, signiert in BEP44-Form; der Relay bekommt es ohne den Schlüssel, der in der URL steht. | Genau so übernommen, damit echte pkarr-Relays unsere Einträge annehmen. Namen relativ zum Schlüssel: `_alligator.<z32>`. |
| P2 | Bibliotheken: Rust `pkarr` bringt DHT-Client und HTTP-Stack mit, JS `@synonymdev/pkarr` ebenso, für Go gibt es keine. Byte-gleiche Vektoren wären so nicht möglich. | Eigene Umsetzung, etwa 250 Zeilen pro Sprache, nur der Relay-Client. Die DHT spricht der Relay. |
| P3 | Was steht im Eintrag? Ein Adress-Record mit `static-ek` passt nicht in 1000 Byte. | Das Ticket ohne `static-ek` mit den Adressen des eigenen Records; 16 IPv6-Adressen passen. Den Record holt der Sucher danach per `$lookup`. |
| P4 | Ein Angreifer kann einen alten, echt signierten Eintrag ausliefern. | Kein Ablauf beim Lesen: Ein alter Eintrag liefert höchstens veraltete Adressen, der Noise-Handshake prüft den Schlüssel. Nur Einträge mehr als 5 min in der Zukunft werden verworfen (wie beim Record). |
| P5 | Strenge beim Lesen, gleich in allen Sprachen. | Feste Reihenfolge der sieben Fehler (`size`, `signature`, `future`, `dns`, `txt`, `decrypt`, `ticket`); TXT nur mit Klasse genau IN; Name ohne Groß-/Kleinschreibung; base32 und z-base32 nur kanonisch. 22 Fälle in den Vektoren. |
| P6 | pkarr an- und abschalten, und welche Relays (Datenschutz D9: Ausland). | `pkarr` in `node.json` als Liste der Relays, Standard leer = aus (14.2). Mit Metadaten-Stufe 2 ein Fehler mit dem neuen Code `conflict`. |
| P7 | Rust hat keinen HTTP-Client im Projekt; `reqwest` wäre ein großes neues Paket. | Eigener kleiner HTTP/1.1-Client (`Connection: close`, `Content-Length` oder `chunked`), nur `http://`, bis TLS in Phase 5 kommt. |
| P8 | Tests dürfen nicht weltweit veröffentlichen. | `servePkarrRelay` in JS: Relay im Speicher, prüft Signatur, 409 für Älteres. Interop gegen ihn auf 127.0.0.1; Go und Rust haben einen eigenen kleinen Relay im Test. Er taugt auch für ein eigenes Netz ohne DHT. |

Offen bleiben: ein eigener Relay als Dienst; `https://` in Rust (Phase 5). Ein Test mit
öffentlichem Relay und Mainline-DHT entfällt (2026-12-21). Seit 4d.8 gibt es die
Mainline-DHT als eigenen Schalter, geprüft nur im eigenen Netz (Abschnitt 69, 4d.8).

## 55. Umbenennung in Alligator v2, Code auf Englisch, keine Mainline-DHT – ✅ übernommen in SPEC 0.49 (1, 2, 4, 8.8, 8.11, Anhang C, A.5)

Entschieden 2026-12-21: „alligator-wire ist kein guter Name“ → **Alligator v2**; aller Code
wird englisch (Bezeichner, Funktionsnamen, Kommentare, Protokoll-Attribute), die Dokumente
(SPEC, PLANUNG, README, Übersicht) bleiben deutsch; `alligator-admin` bekommt danach Deutsch
und Englisch nach Systemsprache. Außerdem: **die Mainline-DHT von BitTorrent wird nicht
genutzt**; pkarr bleibt nur mit eigenen Relays. (Überholt seit 4d.8: Sie ist ein eigener Schalter,
standardmäßig aus, Abschnitt 69.)

| # | Was | Umsetzung |
|---|---|---|
| U1 | Ordner und Pakete | `wire/` → `core/`; Go-Modul und -Paket `alligator` (vorher `alligator-wire`, Paket `wire`); Rust-Crate `alligator` (vorher `alligator-wire`); JS `@alligator/core`; Admin-Abhängigkeit `file:../core/js`; VS-Code-Workspace angepasst. |
| U2 | Protokoll-Strings | `"alligator-wire/2 …"` → `"alligator/2 …"` überall (Prologue, KDF-Labels, COSE-AAD, ML-DSA-Kontext, `version` in `admin.status`); Named Pipe `\\.\pipe\alligator-<peer-id>`. Alle Vektoren neu erzeugt, auch die Tokens (Biscuit-Signaturen sind zufällig). |
| U3 | Attribute | Deutsche CBOR-Schlüssel in Admin- und Datenschutz-Antworten englisch (Anhang C); Argumentnamen in `$describe` (`methods`, `prefixes`); Beschreibungen englisch. Noch nicht umgesetzte Teile (Lastverteilung, Relay) nur in SPEC. |
| U4 | Code | Kommentare, Bezeichner, Testnamen, Fehlertexte, Vektor-Namen und -Kommentare englisch in Go, TS, Rust, Interop und Beispielen; Fehlerpräfix in Go `alligator: `; `alligatorError` statt `wireError`. |
| U5 | Admin | Bezeichner und Kommentare englisch; Ausgaben vorerst deutsch, danach Katalog Deutsch/Englisch. |
| U6 | Mainline-DHT | SPEC 2, PLANUNG 20 und Übersicht: pkarr nur mit eigenen Relays; weltweite Suche über Phase 4d. Seit 4d.8 auch über die Mainline-DHT, nur mit `mainline` (Abschnitt 69). |

## 56. Admin Deutsch und Englisch – ✅ übernommen in SPEC 0.50 (8.8, 11, A.2, A.5)

Entschieden 2026-12-21: `alligator-admin` spricht Deutsch oder Englisch nach
Systemsprache; „deutsche Argumente weg machen“, z. B. `--bis`. Dazu gewünscht: ein Befehl,
der die Funktionen und Streams eines Knotens auflistet, und ein gemeinsamer Befehl
`alligator` statt getrennter Werkzeuge (eingeplant, 10.7).

| # | Was | Umsetzung |
|---|---|---|
| M1 | Katalog | `admin/src/i18n.ts`: jede Meldung als `{ de, en }`, Platzhalter `{name}`; `msg(lang, key, params)`; Fehler mit `fail(key, params)` werfen einen Schlüssel und werden erst bei der Ausgabe übersetzt (`errorText`). Fehler aus `@alligator/core` bleiben englisch. Hilfe, Vorlage für `access.datalog`, Zeilen von `node peers` und `ticket show` gehören dazu. |
| M2 | Sprache | `--lang de|en` vor allem anderen; sonst `ALLIGATOR_LANG`, `LC_ALL`, `LC_MESSAGES`, `LANG`, `LANGUAGE` (ohne `C`/`POSIX`), sonst `Intl` (Systemsprache unter Windows). `de`, `de-CH`, `de_CH.UTF-8` und `German_Switzerland.1252` sind Deutsch, alles andere Englisch. |
| M3 | Keine deutschen Argumente | `token revoke --until` ohne Alias `--bis`; `admin.target.json` mit `"kind": "network"`; Feld `until` der Widerrufe in JS, Go, Rust und in `revocation.json`/`tokens.json` (nur Namen, Bytes gleich). Unbekannte Optionen sind jetzt ein Fehler mit Hinweis auf `--help`. |
| M4 | `node methods` | Liste aus `$manifest` (Name, Art: call, sink, source, duplex, notify) und `$describe` (Beschreibung), sortiert. Erlaubt oder nicht zeigt die Liste nicht: Das entscheidet der Authorizer erst beim Aufruf, eine Vorab-Prüfung pro Methode gibt es im Protokoll nicht. |
| M5 | Tests | Bisherige Tests mit `lang: "de"`; neu `i18n.test.ts`: Erkennung, beide Sprachen je Meldung mit gleichen Platzhaltern, Fehler erst bei der Ausgabe übersetzt, Befehlszeile englisch, `--lang`, `--bis` abgelehnt, `--until` geht. |

Offen bleiben: eine Vorab-Anzeige, welche Methoden ein Token erlaubt (bräuchte eine
Protokoll-Methode oder die Auswertung des Tokens im Admin); die Prüfung der Ausgaben gegen
`result` und `item` und der Befehl `alligator` (beide eingeplant, 10.7).

## 57. Ausgaben prüfen, Lastverteilung nur auf Wunsch – ✅ übernommen in SPEC 0.51 (9.3, 13.5, A.5)

Entschieden 2026-12-21: Bisher prüfte der Knoten nur, was hereinkommt (`args`, `input`).
Neu auch, was hinausgeht (`result`, `item`), beim Aufgerufenen standardmäßig und beim
Aufrufer auf Wunsch. Dazu: Lastverteilung nur, wenn der Aufrufer sie verlangt; direkt und
verteilt müssen beide gehen („es muss beides gehen“).

| # | Was | Umsetzung |
|---|---|---|
| O1 | Aufgerufener | Beim Start eines Aufrufs nimmt der Knoten `item` und `result` aus der Beschreibung. Senden eines Items prüft es; der erste Verstoß wird am Aufruf gemerkt und als Fehler an den Handler gegeben, jedes weitere Senden scheitert gleich. Am Ende gewinnt ein gemerkter Fehler, sonst wird das Ergebnis geprüft (`null`, wenn keins). Weiter wie ein Absturz: `ERROR 500` ohne Text, Stelle an `onHandlerError`. |
| O2 | Aufrufer | Option `validate`: `$describe` einmal pro Verbindung (Fehler werden nicht gemerkt), eine Methoden-ID wird über das Manifest zum Namen. Items werden geprüft, wenn die Anwendung sie abholt; beim ersten Verstoß `ERROR 499` an die Gegenseite und lokal `item: …`, auch beim Ergebnis danach. Ergebnis gegen `result`. |
| O3 | Fehlerformen | TS `AlligatorError` mit Code `schema`; Go `*SchemaError` (neues Feld `Root`); Rust `CallError` mit lokalem Code `CODE_SCHEMA = 600` (600–999 werden nie gesendet, 6.4; ein empfangener 600 wird 500). |
| O4 | Vektoren | `vectors/output.json`, 13 Fälle; Tests in TS (`output.test.ts`), Go (`output_test.go`), Rust (`tests/output.rs`) über echte Verbindungen. Go und Rust prüfen zusätzlich den Aufruf über die Methoden-ID. |
| O5 | Admin | `node methods --schema` zeigt `args`, `input`, `item`, `result` als JSON. |
| O6 | Lastverteilung | SPEC 13.5 und 10.5: direkt ist der Normalfall, verteilt nur auf Wunsch, pro Aufruf; Methoden für ein bestimmtes Gegenüber (anrufen, Nachricht an ein Gerät) immer direkt. API-Skizze englisch. |
| O7 | `runNode` | TS `runNode(path, { methods, onHandlerError, checkOutput })` startet einen Knoten aus `node.json` mit Admin-API auf allen `listen`-Adressen, lokalem Transport, mDNS und pkarr; Grundlage für `alligator run` (10.7). |

Befund: Der Manifest-Hash deckt nur Namen und Arten; Beschreibungen können sich bei
gleichem Hash unterscheiden. `$describe` wird darum pro Verbindung gemerkt (SPEC 9.3).

Eingeplant (gefragt: „gibt es Schutzmechanismen für hängende Peers?“, „es gibt noch andere
Protokolle als TCP, was wäre die beste Lösung?“): Lebendigkeit in drei Ebenen, unabhängig
vom Transport (10.7, SPEC 4): Keepalive je Transport, Fristen pro Aufruf mit `ERROR 504`,
`$ping` nur bei offenen Aufrufen. QUIC allein genügt nicht, weil UDP in manchen Netzen
gesperrt ist und Browser kein rohes QUIC können; TCP und WebSocket bleiben nötig.

## 58. Ein Befehl `alligator` – ✅ übernommen in SPEC 0.52 (11, 14, A.2, A.5)

Entschieden 2026-12-21: „warum gibt es nicht einen `alligator`-Befehl, der alles
erledigt?“ → `alligator-admin` geht in `alligator` auf; dazu `alligator run`.

| # | Was | Umsetzung |
|---|---|---|
| B1 | Name | Paket und Programm `alligator` (Ordner `admin/` bleibt vorerst); Hilfe, Kommentare und SPEC 11, 14, A.2 angepasst. Ältere Abschnitte dieser Planung behalten den alten Namen. |
| B2 | `alligator run [node.json] [--module datei.ts]…` | `admin/src/start.ts` über `runNode` aus `@alligator/core`: Admin-API, alle `listen`-Adressen, lokaler Transport, mDNS und pkarr wie in `node.json`. Ein Modul exportiert `methods` (Liste von `ServiceMethod`, IDs ab 8); ohne `methods` ein Fehler. Fehler in Handlern gehen nach stderr. |
| B3 | Beenden | Strg+C bzw. SIGTERM: Suche stoppen, Listener zu, offene Verbindungen schließen, „Knoten beendet“. Im Test über `Io.started`. |
| B4 | Tests | `start.test.ts`: im Prozess (Modul mit Schema, `node status`, `node methods`, `node call`, falsches Argument → 400, Modul ohne `methods`) und als eigenes Programm (`main.ts run …`, erste Zeile, `node status`). |

Offen bleiben: `run` für Knoten in Go und Rust (dort bindet man die Bibliothek ein; ein
eigenes `run` nur bei Bedarf); Umbenennen des Ordners `admin/`; Module in anderen Sprachen
als TS.

## 59. `alligator` in Rust, Oberfläche mit Tauri – ✅ übernommen in SPEC 0.53 (11, A.1, A.2, A.3, A.5)

Entschieden 2026-12-21: „alligator in Rust umschreiben“ (TS-Fassung ersetzen), „man soll
mit `alligator run` alles starten können, auch einen Node-Peer, oder einen Go-Peer“, „mit
Tauri“, „und React“. Den Befehl nicht in jeder Sprache bauen: Root-Datei, Tokens,
Widerrufe, QR, Sprachen und Admin-Client gäbe es sonst dreimal, ohne Nutzen für
Anwender; jede Sprache hat dafür ihre Bibliothek mit `runNode`/`RunNode`/`run_node`.

| # | Was | Umsetzung |
|---|---|---|
| R1 | Programm | `core/rust/src/bin/alligator/` (seit 0.54 `cli/src/`): Argumente, Sprachen (Katalog `messages.rs`, aus der TS-Fassung übernommen, gleiche Texte), `root`, `token`, `ticket`, `node …`, `run`. Datumsangaben ohne Bibliothek (`time.rs`). |
| R2 | Bibliothek | neu `issue.rs` (Root anlegen, Root-Datei mit Argon2id und XChaCha20-Poly1305 im TS-Format, Tokens ausstellen, einschränken, ansehen, Widerrufe signieren), `qr.rs` (QR-Code wie in TS, gleiche Matrizen), `run.rs` (`run_node`, `close_node`). Vektoren `rootfile.json` und `qr.json` aus der TS-Fassung. |
| R3 | `alligator run --engine` | `rust` (Standard) im Prozess; `node` startet `@alligator/core/bin/node` (vom Arbeitsordner aus aufgelöst, sonst `--program`) mit den Modulen, `--module` wählt `node`; `go` startet `alligator-node` (`core/go/cmd/alligator-node`, über `RunNode`) oder ein eigenes Programm. Jede Engine schreibt eine JSON-Zeile `{peer, addresses, local, discovery, methods}`; `alligator` zeigt sie übersetzt an. |
| R4 | Go | neu `RunNode`/`CloseNode` (`run.go`) und das Programm `alligator-node`; `Setup` und `Admin` sind für eigene Go-Programme zugänglich. |
| R5 | Passphrase | `ALLIGATOR_PASSPHRASE` oder verdeckte Eingabe über die Konsole des Systems (Windows Konsolenmodus, sonst `stty`), ohne weitere Kiste. |
| R6 | Strg+C | beendet den Prozess (keine Signal-Kiste für Rust, damit nichts Neues dazukommt); Kind-Engines bekommen Strg+C von der Konsole selbst und schließen sauber. |
| R7 | Tests | `core/rust/tests/cli.rs` (seit 0.54 `cli/tests/cli.rs`) (Ablauf mit Root, Token, Einschränkung, Widerruf, Fehlerfälle, `node init|check`, Tickets mit QR, Sprachen, `run` mit allen drei Engines); sprachübergreifend `core/interop/admin.ts` (früher `node.test.ts` und Abnahme 3b). |
| R8 | Oberfläche | `alligator ui` als Tauri-App mit React (Funktionskomponenten und Hooks), flexibel mit Erweiterungen (Aufbau in 9.3b): Service-Container, Shell mit Docks, Panels und Workspaces, jede Ansicht eine abschaltbare Erweiterung, eigene Erweiterungen über `services`; nur der Dienst Connection ruft Tauri-Befehle statt WebSocket auf; Graph-Editor React Flow, nur wenn Workflows kommen. Kein WebSocket nötig: Die App verbindet sich wie ein Knoten per TCP (später QUIC). Sie läuft auf dem Rechner des Admins und verwaltet Knoten auf Servern über die Admin-API; auf Servern läuft nur `alligator run`. Eine reine Web-Oberfläche bräuchte WebSocket und einen lokalen Prozess, der signiert (Schlüssel nie im Browser). |
| R9 | Browser | WebSocket bleibt für reine Browser-Apps (Phase 5); WebTransport (HTTP/3) später mit QUIC (Phase 7) als zweiter Browser-Transport. |
| R10 | Auslieferung | Installer aus dem Tauri-Bundler: Windows MSI oder NSIS, macOS `.app`/`.dmg`, Linux `.deb`, `.rpm`, AppImage. Dabei App-Icon (ein Alligator-Symbol in allen Größen, aus einer Vorlage erzeugt mit `tauri icon`), Startmenü bzw. Programme, Desktop-Symbol auf Wunsch, Symbol im Infobereich (verbunden/getrennt, Knoten starten und stoppen, Oberfläche öffnen), Autostart abschaltbar, Updates signiert über den Tauri-Updater. Code-Signierung (Windows, macOS) erst mit eigenem Zertifikat. |

Gegenproben: TS liest Root-Dateien, Tokens, Siegel und Widerrufe aus Rust und
umgekehrt. Der Ordner `admin/` (TS) ist entfernt.

## 60. Ordner neu aufgeteilt – ✅ übernommen in SPEC 0.54 (A.5)

Entschieden 2026-12-21: „braucht es den `alligator/core`-Ordner noch oder könnte man das
besser aufteilen?“ → „ja, so aufteilen“. Seit `admin/` weg ist, trennte `core/` nichts mehr.

| # | Was | Umsetzung |
|---|---|---|
| O1 | Ordner | `core/js`, `core/go`, `core/rust`, `core/interop`, `core/examples` direkt in den Wurzelordner; `SPEC.md`, `PLANUNG.md`, `uebersicht.html` und `vectors/` nach `spec/`; `README.md` in den Wurzelordner; eine `.gitignore`. Alles mit `git mv`, die Historie bleibt. |
| O2 | Befehl | eigene Crate `cli/` (`alligator-is-cli`, bis 0.98 `alligator-cli`; Programm `alligator`) mit `cli/tests/cli.rs`; die Bibliothek `rust/` enthält keinen Befehlscode mehr. QR bleibt in der Bibliothek (auch für die Oberfläche). |
| O3 | Rust-Workspace | `Cargo.toml` und `Cargo.lock` im Wurzelordner (Mitglieder `rust`, `cli`, später `ui/src-tauri`), ein `target/`; die Profile für `argon2` und `blake2` im Workspace. |
| O4 | Pfade | Vektoren `../vectors` → `../spec/vectors` (gleiche Tiefe), Interop baut mit `cargo build --bins` im Wurzelordner und startet `target/debug/…`, dazu `go/bin/alligator-node`; das K8s-Skript bindet den ganzen Ordner ein und baut `-p alligator --bin peer`. |
| O5 | Namen | unverändert: `@alligator/core`, Go-Modul `alligator`, Crate `alligator`. |

## 61. Phase 5: Oberfläche als Tauri-App – Schritte

Entschieden 2026-12-21: „Tauri-Oberfläche (Phase 5)“, „das UI so machen in der Art wie die
Oberfläche, so flexibel“; „Style so machen, grün, aber im Darkmode“, „auch Hellmodus umschaltbar machen“; seit 5.3: „default
heller Modus im App“. MCP („mcp erstmal weglassen“) ist nicht eingeplant. Aufbau wie in 9.3b und R8.

| Schritt | Inhalt |
|---|---|
| 5.1 Grundgerüst ✅ | `ui/` mit Tauri 2, React 19, Vite, Fluent UI v9; `core/` (Service-Container, Store) und `shell/` (Docks, Panels, Workspaces); Dienste Settings, Notifications, Commands, I18n (de/en nach Systemsprache), Connection (Tauri-Befehle), Network, Selection. Rust: neues Bibliotheksmodul `admin_client.rs` (Ziel, Verbindung mit Wiederholung, JSON ⇄ CBOR), genutzt vom Befehl und von der App. Tauri-Befehle `connect`, `disconnect`, `call`, `describe`. Erweiterungen „Knoten“ (verbinden, Status) und „Methoden“ (Liste aus `$describe`, Aufruf mit JSON-Argumenten). `alligator ui` startet die App. Tests der Dienste ohne Browser, Rust-Tests für `admin_client`. **Erledigt 2026-12-21:** wie geplant, dazu ein grünes Theme (`#008000` als Markenfarbe) mit Dunkelmodus als Standard und Schalter hell/dunkel, Titelleiste folgt; Sprachschalter DE/EN. Gegen einen echten Knoten bedient (verbinden, Status, 17 Methoden, Aufruf). Befund: Tauris Nonce in `style-src` blockiert die Stile von Fluent (SPEC A.5). |
| 5.2 Live-Ansichten ✅ | `admin.peers` und `admin.log` als Streams → Tauri-Ereignisse; Ansichten Peers, Log, Roots, Gruppen, Tokens, Widerrufe, Konfiguration, Datenschutz. **Erledigt 2026-12-21:** Streams über einen Tauri-Kanal statt globaler Ereignisse (geordnet, nur für die eine Ansicht); Befehle `open_stream`, `close_stream` und `admin` (Root-IDs, Tokens, Widerrufs-Dateien, Peer-IDs liest der Rust-Teil). Arbeitsbereiche „Netz“ (Knoten, Status, Methoden, Peers, Log) und „Zugang“ (Roots, Gruppen, Tokens, Widerrufe, Konfiguration, Datenschutz); Entfernen und Löschen fragen nach („Sicher?“). Source-Streams im Methoden-Panel. Offen: Streams mit Eingabe (Sink, Duplex) in der Oberfläche; eine Liste der Widerrufe gibt die Admin-API nicht her. |
| 5.3 Signieren ✅ | Root-Datei, Tokens ausstellen/einschränken/widerrufen, Tickets mit QR (SVG aus `qr.rs`) – alles im Rust-Teil; Passphrase nur kurz durchgereicht, nie gespeichert; Monaco für Datalog, `node.json` und Argumente. **Erledigt 2026-12-21:** Arbeitsbereich „Signieren“ mit Schlüssel (Root erstellen, entsperren, sperren; dem Knoten als Root mit `root-pq-key` geben), Token ausstellen (Inhaber „Gewählter Knoten“, Rechte, Präfixe, Gruppen, 1–90 Tage; dem Knoten geben), Token prüfen (Blöcke als Datalog, Siegel, einschränken, widerrufen, Widerruf dem Knoten geben) und Ticket (aus `node.json`, QR-Code als SVG, lesen). Rust-Modul `signing.rs` der App mit zehn Befehlen; der entsperrte Root bleibt im Prozess und sperrt sich nach 15 Minuten ohne Nutzung. In die Bibliothek verschoben: `revoke_logged` (Liste `<root>.revocations`), `qr_svg`, `multiaddr_unspecified`; der Befehl nutzt sie auch. Monaco nur mit Editor und JSON (lazy), Datalog-Färbung eigen, Argumente im Methoden-Panel im Editor; `node.json` im Editor kommt mit 5.4. Die App startet hell. Befunde: (1) `admin.roots.add` mit Schlüssel für einen schon bekannten pq-Root wirkte erst nach Neustart – behoben in Rust, Go, TS (SPEC 11.4); (2) Tickets übernahmen Port 0 aus `listen` – jetzt weggelassen (SPEC 11); (3) Monaco 0.58 bringt `dompurify` 3.4.17 mit Sicherheitslücke – per `overrides` 3.5.2 (SPEC A.3). |
| 5.4 Knoten starten ✅ | Knoten aus der App mit `run_node` (oder einer Engine wie bei `alligator run`); Symbol im Infobereich; `node.json` im Editor (Monaco, JSON mit Schema). **Erledigt 2026-12-21:** Arbeitsbereich „Betrieb“ mit Gestartet (Start mit Engine Rust, Node.js oder Go, eigenem Programm und Modulen; Liste mit Zustand, Adressen, Exit-Code und Fehler; Stoppen, Verbinden über den lokalen Transport; neuer Knoten wie `alligator node init`), node.json (Editor mit JSON Schema, Prüfen mit den Regeln des Rust-Teils, Speichern nur ohne Befunde, atomar) und Ausgabe (stdout/stderr der Engine, live). Rust-Teil `runner.rs` (Rust im Prozess, Node.js und Go als Kindprozesse ohne Konsolenfenster, Start-Zeile wie `alligator run`, 30 s Frist, 1000 Zeilen je Knoten) und `tray.rs` (Menü mit laufenden Knoten, einzeln oder alle stoppen, Öffnen, Beenden; Texte in der Sprache der App). Fenster schließen versteckt die App, solange Knoten laufen; Beenden stoppt alle. In die Bibliothek verschoben: `engine.rs` (Start-Zeile, Engine finden, kein Konsolenfenster), `node_init_json`, `node_config_schema` (draft-07 aus `TOP_KEYS` und `LIMITS`); der Befehl nutzt sie auch. Offen: Kindprozesse hängen nicht an einem Job-Objekt – stürzt die App ab, laufen sie weiter (5.5). Tests: Rust 180, clippy ohne Befund; App-Dienste 25; Interop Admin 63 Prüfungen und Abnahme 3b 81. |
| 5.5 Auslieferung ✅ | Icons, Installer (MSI/NSIS, dmg, deb/rpm/AppImage), Autostart, signierte Updates (R10). **Erledigt 2026-12-21:** Installer NSIS (Tauri-Bundler, `npm run bundle`; aktueller Benutzer, Deutsch und Englisch, `alligator` neben der App, rund 7 MB); dmg und deb/rpm/AppImage folgen, wenn dort gebaut wird. Eigener Updater statt Tauri-Plugin: Manifest (`update-payload`) vom Release-Root signiert wie ein Widerruf (`alligator/2 update`), Installer mit Größe und SHA-256; Bibliothek `update.rs`, `http.rs`, `sign_root_cose`/`verify_root_cose`; Befehl `alligator release sign|show|trust`; Vertrauensanker beim Bauen (`ALLIGATOR_UPDATE_TRUST`) oder in der App. Panel „App“ in „Betrieb“: Start beim Anmelden, Updates einrichten, suchen, installieren und neu starten. Schalter „Mit der App starten“ je Knoten. Job-Objekt (Windows): Engines enden mit `alligator run` und der App. Echt geprüft: 0.1.0 still installiert, Update auf 0.1.1 aus der App, Autostart mit verstecktem Fenster und gestartetem Knoten, Deinstallation ohne Reste. Kennung der App jetzt `dev.alligator.desktop` (Tauri warnt bei `.app`). Tests: Rust 188, clippy ohne Befund; App-Dienste 25; Interop Admin 63 und Abnahme 3b 81. |
| 5.6 Abnahme ✅ | Ablauf Root → Token → Knoten verwalten in der App gegen Knoten in TS, Go und Rust. **Abgenommen 2026-12-21** mit `npm run acceptance` in `ui/` (die echte App, gesteuert über DevTools auf 127.0.0.1), je Profil pq und classic 25 Schritte, alle bestanden: Root, drei Knoten (TS mit Modul, Go, Rust) anlegen, im Editor ändern, starten, lokal verwalten, Tickets, Token für die App; über das Netz ohne Token „nicht zugelassen“, mit Token erlaubt, `admin.roots.*` 403; Widerruf an alle drei, danach 403. Befunde AP1–AP8 in Abschnitt 62 (behoben; dazu Auge und Kopieren bei IDs, Passphrasen, Tokens). Tests: Rust 188, clippy ohne Befund; App-Dienste 25. |
| 5.7 Oberfläche verbessern ✅ | Übersicht als Startseite, Netz-Graph, Formulare aus `$describe`, Statuszeile, Peer-Symbole und Spitznamen, Meldungen, Befehlspalette, leere Zustände, Filter, Rechte-Matrix, Zeitleiste der Tokens, Live-Diagramme, Assistent „Erstes Netz“. **Erledigt 2026-12-21**, dazu auf Wunsch Binärdaten und Dateien bei Methoden; Einzelheiten und Befunde in Abschnitt 63. |

## 62. Befunde aus der Abnahme von Phase 5 – ✅ übernommen in SPEC 0.60 (11, A.5)

Neu: `ui/scripts/acceptance.ts` (`npm run acceptance` in `ui/`). Das Skript startet die echte
App mit einem DevTools-Port auf 127.0.0.1 (WebView2), klickt und tippt wie ein Mensch und liest,
was die App zeigt. Je Profil (pq, classic) läuft in einem frischen Ordner: Root-Datei, drei
Knoten (TS mit Modul `hello`, Go, Rust) mit `"mdns": false` im Editor, Start, lokal verwalten,
Tickets, Token für die App, über das Netz ohne und mit Token, Widerruf, danach 403, Aufräumen.
Werte holt es nur dort aus Dateien, wo ein Mensch sie kopieren würde (`.id`, Token-, `.rev`-Datei).
Wunsch während der Abnahme: „bei ids und passwörter ein auge hinmachen zum anzeigen und ein copy
to clipboard button“, „bei token“ (AP8).

| Nr. | Befund | Umsetzung | Wo |
|---|---|---|---|
| AP1 | **Eigene Peer-ID nirgends sichtbar**: Für ein Token an die App braucht man ihre Peer-ID; `app_info` lieferte sie, gezeigt wurde sie nicht. Dazu hat dieselbe Identität je Profil eine eigene ID. | Panel „App“ zeigt beide (pq, classic) mit Kopieren; beim Ausstellen setzt „Diese App“ die passende zum Profil des Roots. `app_info` liefert `peerClassic`. | App |
| AP2 | **Ohne Token unverständlich**: Der Knoten schließt die Verbindung nach dem Handshake (8.10, nach rund 10 s); die App meldete „admin.status: 502“. | Eigener Fehler `notAdmitted` mit den möglichen Ursachen (kein Token für diese Peer-ID, abgelaufen oder widerrufen, Root unbekannt, Grenze); `connectFailed` nennt, was zu prüfen ist. | App, SPEC 11 |
| AP3 | **Keine Bestätigung nach dem Verbinden** über das Panel „Knoten“ (der Text war da, wurde aber nie gezeigt). | Meldung „Verbunden mit …“. | App |
| AP4 | **403 über das Netz**: Das Panel „Roots“ zeigte für `admin.roots.ls` über das Netz (Übernahme-Schutz, 11.1) eine rote Meldung „Aktion fehlgeschlagen“, Gruppen, Tokens und Konfiguration zeigten bei Fehlern gar nichts. | Ladefehler stehen im Panel selbst (`LoadError`), ohne Meldung bei jedem Wechsel; 403 über das Netz mit Erklärung („nur über den lokalen Zugang“). `admin(…, quiet)` im Dienst. | App |
| AP5 | **Meldungen stapeln sich** und verdecken Knöpfe unten im rechten Dock. | Höchstens 3 zugleich, Erfolg 2,5 s, Warnung 5 s, Fehler 8 s. Ort und Verlauf der Meldungen in 5.7. | App, 5.7 |
| AP6 | **Monaco tippt mit**: Ein ganzer JSON-Text als Eingabe bekommt automatisch schließende Klammern; die App lehnte das Speichern mit Zeile und Spalte richtig ab. | so lassen (Verhalten eines Editors); das Skript tippt wie ein Mensch nur die Änderung. | — |
| AP7 | **Gemerkter Pfad weg**: Ist der Ordner der zuletzt bearbeiteten `node.json` gelöscht (z. B. nach der Abnahme), meldete die App beim Start einen Fehler. | Automatisches Laden still (`readConfig(…, quiet)`); eine Datei, die es nicht mehr gibt, wird vergessen. Nur „Laden“ meldet Fehler. | App |
| AP8 | **IDs, Passphrasen, Tokens**: IDs waren gekürzt nur mit Tooltip, Passphrasen nur verdeckt, Tokens ganz ausgeschrieben. | Einheitlich: IDs (Peer, Root, Widerruf, Token-Ref) gekürzt mit Auge (ganz anzeigen) und Kopieren; Passphrasen mit Auge (anzeigen) und Kopieren; Tokens und Tickets gekürzt mit Auge und Kopieren (`IdText`, `LongText`, `SecretInput`). Kopierte Passphrasen landen in der Zwischenablage, auch im Verlauf von Windows (Win+V). | App |

## 63. Phase 5, Schritt 5.7: Oberfläche verbessert – ✅ übernommen in SPEC 0.61 und 0.62 (7.2, 11, A.5)

Umgesetzt 2026-12-21. Wunsch während des Schritts: „auch um die Methoden auszuführen: manche
Methoden kann man auch binäre Daten reinschicken oder empfangen oder Dateien“ (O9).

| Nr. | Was | Umsetzung |
|---|---|---|
| O1 | Übersicht als Startseite | Eigener Arbeitsbereich „Übersicht“ (ganze Fläche, die App startet darin): Kennzahlen (verbundene, gestartete Knoten, entsperrte Roots, gültige Tokens, Warnungen), Warnungen mit Sprung zum Knoten, verbundene Knoten mit Live-Kurve der Verbindungen (alle 5 s `admin.status`, still, 5 Minuten), gestartete Knoten. Leer: Erklärung und drei Wege (Assistent, Knoten starten, verbinden). |
| O2 | Netz-Graph | Diese App in der Mitte, die verbundenen Knoten im Kreis (lokal gestrichelt, über das Netz durchgezogen, rot bei Problemen), bei lokalen Knoten ihre Verbindungen live aus `admin.peers`; bekannte Peers als Linien, andere außen. Klick öffnet den Knoten. |
| O3 | Formulare aus `$describe` | Ein Feld je Element des `args`-Tupels nach Typ (Text, Zahl mit Grenzen, Schalter, Auswahl bei `enum`, Bytes als Hex oder Datei, sonst JSON); Fehler am Feld; JSON-Ansicht auf Wunsch, Werte gehen beim Wechsel mit. |
| O4 | Statuszeile | Verbunden/laufen, Countdown bis der nächste Root sich sperrt, Anzahl Warnungen, Befehle (Ctrl+K), Glocke mit Verlauf. |
| O5 | Meldungen | Unten in der Mitte über der Statuszeile (nicht mehr über den Knöpfen der Docks, AP5); alle Meldungen bleiben im Verlauf (100, ungelesene gezählt). |
| O6 | Befehlspalette | Ctrl+K: Arbeitsbereiche, Panels, verbundene Knoten und jeder Befehl mit Titel (Layout zurücksetzen, Hell/Dunkel, Sprache, Assistent); Wörter in beliebiger Reihenfolge, Umlaute egal. |
| O7 | Peers erkennen | Symbol aus der ID (5×5, gespiegelt, Farbe aus der ID) und eigene Namen (Stift neben der ID, nur in der App gespeichert). |
| O8 | Tokens im Blick | Die App vermerkt beim Ausstellen Inhaber, Rechte, Ablauf und Revocation-ID (kein Token-Text, kein Schlüssel), beim Widerruf das Datum. Panel „Ausgestellt“: Zeitleiste (grün, grau, rot, Linie jetzt) und Rechte-Matrix (Inhaber × Rechte, Präfixe, Gruppen). |
| O9 | Binärdaten und Dateien | Ein Wert ist auf knapp 64 KB begrenzt (SPEC 5): Bytes-Argumente aus einer Datei bis 60 KB; Bytes im Ergebnis mit Größe, Vorschau (Text, sonst Hex) und „Speichern unter“. Streams aller Arten: Art 1 und 3 senden eine Datei in Stücken (Größe einstellbar, bis 60 KB) oder Items, Art 2 und 3 schreiben Bytes-Items in eine Datei; Fortschritt gesendet/geschrieben. Dateien liest und schreibt der Rust-Teil (`open_stream` mit Optionen, `save_bytes`, `load_bytes`). |
| O10 | Kleineres | Log nach Art filtern (mit Anzahl), leere Panels mit Weg zur Übersicht, Assistent „Erstes Netz“ (Ordner, Profil, Passphrase: Root, Knoten mit Root, Start, lokal verbinden; mDNS nur auf Wunsch; zufälliger App-Key). |

Befunde beim Prüfen:

| Nr. | Befund | Umsetzung |
|---|---|---|
| UB1 | Eine fehlende Eingabedatei ließ den Stream hängen (Aufruf offen, Ergebnis nie). | Datei vor dem Aufruf öffnen; scheitert das Senden auf dieser Seite, wird der Stream abgebrochen (499). Test `files_over_streams`. |
| UB2 | Nach einem Widerruf meldete die Übersicht „antwortet nicht“; der Knoten antwortet aber, mit 403. | Eigene Warnung „lässt diese App nicht mehr zu (403)“. |
| UB3 | Die Revocation-ID eines ausgestellten Tokens fehlte im Vermerk (Prüfung mit der Root-Datei statt der Root-ID), der Widerruf erschien nicht in der Zeitleiste. | Prüfung mit der Root-ID. |
| UB4 | Die Abnahme lief mit den Einstellungen des Benutzers (Layout, gemerkte Pfade, Vermerke). | Eigener Ordner für den Web-Teil (`WEBVIEW2_USER_DATA_FOLDER`), bei jedem Lauf frisch. |

Nachtrag (Wünsche während der Abnahme von 5.7, SPEC 0.62):

| Nr. | Wunsch | Umsetzung |
|---|---|---|
| O11 | „alles was unsicher ist zu sehen verdecken“ | Tokens, Tickets, Passphrasen und App-Key überall verdeckt (Punkte und Länge), aufdecken mit dem Auge, kopieren geht immer; im Editor von `node.json` der Wert von `appKey` abgedeckt. Schalter „IDs verdecken“ (links unten und Ctrl+K): Peer-, Root- und Widerrufs-IDs als Punkte, auch in Status, Log, Ausgabe, Ergebnissen, Meldungen, Graph und Palette; Symbol und Spitzname bleiben. |
| O12 | Argumente „schöner hinzufügen mit Einträgen“, bei Streams Dateien oder JSON je nach dem, was der Stream kann | Formular rekursiv aus dem Schema: Listen und Maps mit Einträgen zum Hinzufügen und Entfernen, optionale Felder zum Einschalten, Tupel, Pflichtfelder mit *. Eingabe-Streams nach `input`: Bytes aus einer Datei, sonst Einträge im Formular; JSON pro Zeile nur ohne Schema. Das Schema selbst lässt sich aufklappen. |
| O13 | „manche können nur Bilder oder ZIP oder andere Formate“, auch bei Funktionen je Argument verschieden | `media` an `bytes` (SPEC 7.2): Dateiauswahl zeigt nur passende Dateien, die App prüft die ersten Bytes (PNG, JPEG, GIF, WebP, PDF, ZIP, GZIP, WASM, …), sonst Typ oder Endung, vor dem Senden; bei Streams über `file_head` im Rust-Teil. Je Argument eigenes Schema. |
| O14 | Argumente mit verschiedenen Formen | Typ `union` (SPEC 7.2) in TS, Go und Rust mit Vektoren; im Formular zuerst die Form wählen. |
| O15 | Größe | Alle Argumente zusammen höchstens knapp 60 KB (ein Frame); das Formular sagt es vor dem Senden und verweist auf Streams. |
| O16 | „warum wird bei jedem Tab der Status in der Mitte angezeigt“, „vielleicht so Diagramme wie auf Übersicht“ | Die Mitte gehört zum Arbeitsbereich (`workspaces` an zentralen Inhalten): Netz zeigt den gewählten Knoten mit Kacheln (Verbindungen, offene Aufrufe, Laufzeit, Methoden, Profil) und Live-Verlauf, darunter die gewählte Methode mit ihrem Formular, die ganze Statustabelle zum Aufklappen; Betrieb den Editor von `node.json`, Signieren „Token ausstellen“, Zugang den Status. Die Methodenliste rechts ist nur noch Liste. |
| O17 | Leiste oben „mit Icon und so“, „auch gleich funktionieren“ | Jeder Arbeitsbereich hat ein Symbol (Übersicht, Netz, Betrieb, Zugang, Signieren); der aktive hervorgehoben, Beschreibung als Tooltip. |
| O18 | „bei der Übersicht könnte man auch mehr anzeigen“, „Verbundene Knoten ist noch nicht schön“ | Knoten als Karten (Statuspunkt, Symbol, Name, lokal oder über das Netz, Verbindungen, offene Aufrufe, Laufzeit, Profil, Live-Kurve mit beiden Werten); letzte Ereignisse aus `admin.log` aller Knoten; Tokens, die als Nächste ablaufen; entsperrte Roots mit Countdown; bei gestarteten Knoten die letzte Ausgabezeile. Offene Aufrufe sind die Summe von `open-calls` aus `admin.peers` (nicht im Status). |

Geprüft: Rust 189 Tests, clippy ohne Warnung; Oberfläche 51 Tests (neu: Verdecken,
Formulare aus dem Schema, Größe eines Frames, Übersicht); JS 165, Go und Rust mit den neuen
Schema-Vektoren; Abnahme der App (`npm run acceptance`) 54 von 54 Schritten in pq und
classic, neu darin Datei hoch- und herunterladen über Streams und die Übersicht. Die
Abnahme klickt jetzt in die Mitte des Editors (oben liegt bei gescrolltem Editor ein
Schatten, der den Klick schluckte).

## 64. Vorschlag: Kandidaten der Lastverteilung in der App – ✅ umgesetzt in 4e.5 (SPEC 0.67)

Wunsch: „könnte man auch Load-Balancing-Kandidaten, die besten, anzeigen, je nachdem was
man machen will?“ Voraussetzung ist die Lastverteilung im Code (SPEC 13.5: `node.load.get`,
`node.load.watch`, `needs`, Auswahl nach erwarteter Wartezeit); bisher steht sie nur in der
Spezifikation.

| Nr. | Teil | Inhalt |
|---|---|---|
| K1 | Kandidaten einer Methode | Bei einer gewählten Methode alle verbundenen Knoten, die sie anbieten, gereiht wie die Auswahl beim Aufrufer: zuerst nach `must` gefiltert, dann nach `cost` (RTT und Wartezeit aus `open`, `max` und Leistung). |
| K2 | „je nachdem, was man machen will“ | Umschalter für `important` (CPU, GPU, RAM, Netz) und optional ein eigener Bedarf; überschreibt den Bedarf aus `$describe` nur für diese Ansicht und den nächsten Aufruf, wie `call(…, {important})`. |
| K3 | Werte und Gründe | Je Kandidat die freien Werte (`load`) und die Ausstattung (`hw`, grob gerundet), sein Rang und warum ein Knoten wegfällt (`must` nicht erfüllt, Werte unbekannt oder älter als 30 s, Grenze `max` erreicht). |
| K4 | Aufrufen | „Verteilt aufrufen“ neben dem direkten Aufruf; das Ergebnis nennt den gewählten Anbieter. Direkt bleibt der Normalfall (13.5, „nur auf Wunsch“). |
| K5 | „einfärben, welche ausgelastet sind und wie viel“ | Jeder Kandidat nach Auslastung eingefärbt (grün frei, gelb mittel, rot ausgelastet; der Engpass unter `important` entscheidet), dazu kleine Balken für belegte CPU, GPU, RAM, Netz und offene Aufrufe (`open`/`max`). Dieselben Farben und Balken auch auf den Knotenkarten der Übersicht und in der Mitte von Netz, sobald ein Knoten `load` meldet. |
| K6 | „node.load.get/node.load.watch, darf man das (DSGVO)?“ | Auslastung eines Geräts einer Person ist über die Peer-ID personenbezogen. Übernommen in SPEC 0.62 (13.5, 14.2): Lastmeldungen standardmäßig aus, ein Knoten bietet sie nur mit `"load": true` an (Server, Rechenknoten); ohne das `404`. Der Aufrufer nutzt die Werte nur für die Auswahl (höchstens 30 s im Speicher, kein Log, keine Platte, keine Weitergabe). Die App zeigt sie live und führt keinen Verlauf. Keine Rechtsberatung: Wer ein Netz mit Geräten von Personen betreibt, prüft das selbst. |

Datenschutz: `load` und `hw` sind Metadaten; die Ansicht zeigt nur, was die Knoten ohnehin
melden, und IDs nach dem Schalter „IDs verdecken“.

## 65. Phase 4e: Lastverteilung im Code (SPEC 13.5)

Wunsch: „Lastverteilung umsetzen“ (2026-12-21). Bisher stand 13.5 nur in der
Spezifikation. Direkt bleibt der Normalfall; verteilt wird nur, wenn der Aufrufer es für
einen Aufruf verlangt.

| Schritt | Inhalt |
|---|---|
| 4e.1 Auswahl | Reine Funktionen in TS, Go und Rust, gleich nach Vektoren `vectors/balance.json`: `load`, `hw` und `needs` lesen und prüfen; Filtern nach `must`, Stufen nach `should`; `power`, `f`, `d` (gemessen ab 5 Aufrufen), `cost`; zwei gewichtet ziehen (mit vorgegebenen Zufallszahlen prüfbar); fest nach Schlüssel (Rendezvous); Pausen nach Fehlern und nach `429`; ob ein Aufruf wiederholt werden darf. |
| 4e.2 Anbieter | `node.load.get` und `node.load.watch` in allen drei Knoten, nur mit `"load": true` in `node.json` (Standard aus, 14.2), sonst `404`. Messung von freier CPU und freiem Arbeitsspeicher des Systems (Windows, Linux; sonst unbekannt), freie Bandbreite aus `hw.net.up` minus gemessenem Durchsatz, `open` und `max` aus dem Knoten; `hw` aus `node.json`. Rechte wie 13.5 (zugelassener Peer mit Recht für eine Anwendungsmethode). |
| 4e.3 Aufrufer | Verteilter Aufruf in den Bibliotheken: Anbieter aus den verbundenen Peers, deren Manifest die Methode hat, und einer Liste der Anwendung; `node.load.watch` je Anbieter, eigene offene Aufrufe, gemessene Dauer; `call`, `notify`, `source`, `sink`, `duplex` mit Option `balance` (Bedarf überschreibbar, Verfahren `cost`, `roundRobin`, `key`); Wiederholen nach den Regeln. |
| 4e.4 Befehl und Interop | `alligator node call --balance …` über mehrere Knoten; Interop: ein Aufrufer in jeder Sprache verteilt über Anbieter in TS, Go und Rust, ein überlasteter Anbieter wird gemieden, ein ausgefallener pausiert. |
| 4e.5 App | Kandidaten-Ansicht (Abschnitt 64, K1–K5) mit Einfärbung nach Auslastung. |
| 4e.6 Gruppen und Zonen | Wünsche: „aus DSGVO-Gründen mehrere Zonen unterstützen“, „Zonen könnten vielleicht auch Gruppen sein“, „so, dass man mit `must` Gruppen angeben kann“, „auch später in anderen Versionen einbauen“. Im Bedarf `"groups": [* tstr]` unter `must` (nur Anbieter mit mindestens einer dieser Gruppen) oder `should` (bevorzugt), z. B. `{"must": {"groups": ["zone:ch", "zone:eu"]}}` oder `["rechenfarm"]`. Der Name der Gruppe ist frei; geprüft wird nur, ob der Anbieter eine der genannten Gruppen hat. `zone:` vor Zonen ist nur eine Empfehlung, damit man sie erkennt und die App sie getrennt zeigen kann; wichtig ist, dass Root und Methoden im ganzen Netz dieselben Namen verwenden. Ein Knoten kann in mehreren Gruppen und Zonen sein. Frage dazu: „ob die Gruppe zone heißt oder anders, ist egal?“ – ja. Die Gruppen eines Anbieters stehen in einem vom Root signierten Token, das der Anbieter selbst hält (Signatur, Ablauf, Widerruf wie in 8); es zählen nur Tokens eines Roots des Aufrufers, keine lokalen Gruppen aus `access.datalog` und keine selbst angegebenen. Anders als sonst prüft der **Aufrufer** das Token des **Anbieters** (vorgelegt beim Verbinden oder auf Anfrage). Dazu eine Vorgabe der Anwendung für alle verteilten Aufrufe (z. B. nur `zone:ch` und `zone:eu`), damit Personendaten nie außerhalb landen. Ohne geprüftes Token gilt `groups` als nicht erfüllt. Nachrüstbar ohne neue Protokollversion dank L8: ältere Aufrufer wählen bei unbekanntem `groups` unter `must` keinen Anbieter. **Erledigt 2026-12-22** (4e.6a–e, übernommen in SPEC 0.95; Planung und Befunde im Abschnitt „Schritt 4e.6“). |

Festgelegt für die Umsetzung (Lücken in 13.5, übernommen in SPEC 0.63):

| Nr. | Frage | Festlegung |
|---|---|---|
| L1 | Wie lange gilt `hw`? | Solange die Verbindung besteht (kommt nur im ersten Item); die 30 s gelten nur für `load`. |
| L2 | `power` bei unbekanntem `ram` oder `net` | 0,5 wie bei CPU und GPU (50 %). |
| L3 | `net.down` im Bedarf | `load` hat keine freie Empfangsbandbreite; verglichen wird mit `hw.net.down` (Ausstattung). |
| L4 | Anbieter an der Grenze `max` | Meldet ein Anbieter `open ≥ max`, kommt er nach allen anderen dran (eigene Stufe), weil er sonst mit `429` antwortet. |
| L5 | Reihenfolge bei gleichen Kosten und Gewichte beim Ziehen | Kandidaten nach Peer-ID (Bytes) sortiert; Gewicht `max(0,05; f)`; die erste Zahl zieht den ersten, die zweite unter den übrigen; bei gleichem `cost` gewinnt der zuerst gezogene. |
| L6 | Gleitender Mittelwert der Dauer | Exponentiell mit Gewicht 0,2 für den neuen Wert, Start mit dem ersten Wert; gilt ab der 5. Messung. |
| L7 | Freie CPU ohne Messung | Ein Knoten, der die CPU nicht messen kann, meldet `cpu` nicht; `cpu` wird dafür in `load` optional und gilt dann als unbekannt (50). |
| L8 | Erweiterungen in späteren Versionen (z. B. Zonen) | Unbekannte Schlüssel in einer Anforderung gelten unter `must` als nicht erfüllt (der Anbieter wird nicht gewählt, sicher für Datenschutz-Regeln) und werden unter `should` übersprungen; unbekannte Ressourcen in `important` werden übersprungen; unbekannte Felder in `load` und `hw` überlesen. Ein falscher Typ bei einem bekannten Schlüssel bleibt ein Fehler. |

Festgelegt für 4e.2 (übernommen in SPEC 0.64):

| Nr. | Frage | Festlegung |
|---|---|---|
| L9 | IDs von `node.load.*` | Vorgabe wie bei `admin.*`: `node.load.get` 57, `node.load.watch` 58; der Aufrufer nimmt die IDs wie immer aus dem Manifest. |
| L10 | Recht „für mindestens eine Anwendungsmethode“ | Der Knoten prüft `node.load.*` nicht wie sonst über `right("node.load.get")` allein: erlaubt ist der Aufruf, wenn der Peer `node.load.get` bzw. `node.load.watch` ausdrücklich aufrufen darf oder mindestens eine Anwendungsmethode des Knotens (ID ab 8, nicht `admin.*`, nicht `node.*`), geprüft mit leeren Argumenten. Sonst `403`. Ohne `"load": true` fehlen die Methoden im Manifest, also `404`. |
| L11 | Was der Knoten nicht messen kann | Er lässt es weg: neben `cpu` werden auch `ram` und `net` in `load` optional und gelten dann als unbekannt (Leistung 0,5, Bedarf an freien Werten erfüllt). |
| L12 | Messung | CPU frei = Anteil der Leerlaufzeit aller Kerne seit der letzten Messung (Basis rückt höchstens jede Sekunde nach), abgerundet auf 10 %; RAM frei = verfügbarer Arbeitsspeicher des Systems, abgerundet auf 64 MB (Windows: `GlobalMemoryStatusEx`/`GetSystemTimes`, Linux: `/proc/meminfo` `MemAvailable` und `/proc/stat`, sonst weglassen; TS über `node:os`). `net` nur mit `hw.net`: `hw.net.up` minus dem, was der Prozess über alle Verbindungen gesendet hat (KB/s seit der letzten Messung), nicht unter 0, abgerundet auf 10 % von `hw.net.up`. GPU wird nicht gemessen (`gpu`, `vram` fehlen); `hw.gpu` aus `node.json` wird gemeldet. `open` = offene eingehende Aufrufe über alle Verbindungen, `max` = `limits.inboundCalls`. |
| L13 | Wann `node.load.watch` ein Item sendet | Erstes Item sofort, mit `hw`. Danach prüft der Knoten jede Sekunde und sendet höchstens alle 5 s, wenn sich `cpu` um mindestens 10 Prozentpunkte, `ram` oder `net` um mindestens 10 % des letzten gesendeten Werts, `open` um mindestens 10 % von `max` (mindestens 1) oder `max` überhaupt geändert hat, oder ein Wert dazukommt oder wegfällt. Ein zweites `node.load.watch` auf derselben Verbindung: `429`. |
| L14 | Schlüssel in `node.json` | `load`: `true` oder `false` (Standard `false`, sonst `type`). `hw`: Form aus 13.5 oder `null` (Standard); kein Objekt ist `type`, unbekannte Schlüssel darin sind `unknown` mit Pfad (z. B. `hw.cpu.smt`), jeder andere Fehler `format` an `hw`. Beide in `admin.config.get`, nicht in `.set`. |
| L15 | Name der Lastmeldungen | Fragen: „ist load vielleicht der falsche Name, wenn eine Methode load heißt, kollidiert das dann?“ und „node.load.* ist glaub besser oder anderer Name, welcher nicht load heißt“. Die Methoden heißen `node.load.get` (57) und `node.load.watch` (58); die Präfixe `admin.` und `node.` gehören dem Knoten (SPEC 7.1), eigene Methoden mit diesem Anfang lehnen `runNode`/`RunNode`/`run_node` beim Start ab. `load`, `load.x` und alle anderen Namen sind frei. Der Schlüssel `load` in `node.json` bleibt (er ist keine Methode). Wunsch dazu: „node verwenden für node-spezifische Funktionen, admin für admin“: `node.` für Funktionen des Knotens, die berechtigte Peers nutzen, `admin.` für die Verwaltung. |
| L16 | API-Gateways | Frage: „falls man API-Gateways machen will, könnten die kollidieren“. Nur bei `admin.*` und `node.*` eines Knotens dahinter: Unter dem bloßen Namen antwortet immer der Gateway selbst (seine Verwaltung, seine Last). Ein Gateway reicht Anwendungsmethoden unter demselben Namen weiter und die Methoden des Knotens dahinter nur mit eigenem Vorsatz, z. B. `lager-1/node.load.get` (`/` ist in Namen erlaubt, 8.3; der Start lehnt nur Namen ab, die mit `admin.` oder `node.` beginnen). Verteilt ein Gateway selbst auf mehrere Knoten, meldet sein `node.load.*` seine eigene Last; eine zusammengefasste Last der Knoten dahinter ist eine spätere Erweiterung. Frage dazu: „wenn eine API die gleichen Methoden hat?“: Auf einem Knoten ist jeder Name eindeutig (Manifest); auf verschiedenen Knoten sind gleiche Namen erwünscht (darauf baut die Lastverteilung). Tun gleichnamige Methoden zweier gebündelter APIs Verschiedenes, gibt der Gateway sie mit Vorsatz weiter (`lager-1/bild.rendern`, `lager-2/bild.rendern`), sonst unter einem Namen und verteilt. In SPEC 7.1 (0.64). |
| L17 | Gefälschte Methoden | Frage: „was ist, wenn jemand eine Fake-Funktion macht mit dem Pfad?“ Ein Name beweist nichts; die Herkunft steht nur über die Peer-ID fest (Noise), das Vertrauen über Roots und Tokens. Im geschlossenen Modus kommen nur Peers mit gültigem Token eines eigenen Roots hinein; ein zugelassener, aber böswilliger Knoten könnte aber eine gleichnamige Methode anbieten und verteilte Aufrufe abbekommen. Abhilfe: im Verteiler eine feste Liste der Anbieter (4e.3, Option `only`), später Gruppen unter `must` mit Token vom Root (4e.6). In SPEC 7.1 und 13.5 (0.65). |

Festgelegt für 4e.3 (übernommen in SPEC 0.65):

| Nr. | Frage | Festlegung |
|---|---|---|
| L18 | Form der API und Einzelheiten | Eigene Funktionen statt einer Option an `call`, weil `call` eine Verbindung bekommt: `createBalancer`, `balancedCall`, `balancedNotify`, `balancedSource`, `balancedSink`, `balancedDuplex`, `balancerCandidates`, `closeBalancer` (Go `NewBalancer`, `BalancedCall` …, Rust `create_balancer`, `balanced_call` …). Optionen je Aufruf: `needs` (überschreibt `must`, `should`, `important` aus `$describe` einzeln), `mode` (`cost` Standard, `roundRobin`, `key` mit `key`), `idempotent` (überschreibt `$describe`), `signal`/Kontext. `needs` und `idempotent` kommen aus `$describe` des ersten Anbieters in Peer-ID-Reihenfolge, der sie angibt. Anbieter: verbundene Peers mit der Methode in passender Art, dazu eine Liste der Anwendung (bei Bedarf gewählt und gehalten), mit `only` nur diese. Je Verbindung einmal `$describe` (die Dauer ist die RTT) und `node.load.watch`, falls angeboten; der erste Aufruf wartet höchstens 1 s auf die erste Meldung. Ein Watch je Verbindung für alle Verteiler; eigene offene Aufrufe = offene Aufrufe auf der Verbindung ohne den Watch. Dauer gemessen nur bei kind 0 (bei Streams hängt sie an den Daten der Anwendung); den Durchsatz von Streams misst 4e.3 nicht. Wiederholen: Aufrufe nach 13.5; `source` wartet auf das erste Item oder das Ende, damit eine sofortige Ablehnung (`429`, `404`) noch woanders laufen kann; `sink` hält das erste Item zurück, bis es gesendet ist; `duplex` nur, wenn das Öffnen scheitert; `notify` nie. Ein Abbruch durch den Aufrufer zählt für keinen Anbieter. Fehlercode `502` zählt als Verbindungsfehler, `504` als Timeout. Kein Anbieter oder keiner passt: `503`. |
| L19 | Befehl und Interop (4e.4) | `alligator node call <methode> --balance` sammelt Ziele aus jedem `--node`, jeder `--target`-Datei und `--peer …`, ohne Angabe das gemerkte Ziel; Optionen `--mode`, `--key`, `--needs` (JSON), `--idempotent`, `--repeat n`. `--candidates` zeigt die Rangfolge statt aufzurufen (Peer, Stufe, `cost`, `f`, `open/max`, freie CPU, RAM, Netz; dann die ausgelassenen mit Grund). Ein Ziel, das nicht erreichbar ist, wird gemeldet und ausgelassen; ohne erreichbares Ziel ein Fehler. `providerState` nennt den Zustand eines Anbieters (`ok`, `paused`, `probe`, `avoid`) für Werkzeuge. Interop mit den Testpeers: `--work`, `--work-fail`, `--load` als Anbieter, `--balance host:port=peer,… --calls n` als Aufrufer, eine Zeile, die in allen Sprachen gleich sein muss. |
| L20 | App (4e.5) | Ein Verteiler im Rust-Teil der App über alle offenen Verbindungen; Befehle `candidates` und `balanced_call`, Handle der Verbindung je Kandidat. Damit die App nennen kann, wer geantwortet hat, die Option `onChoose` in allen drei Bibliotheken (statt einer eigenen Funktion je Art). Der Abschnitt „Lastverteilung: Kandidaten“ steht bei jeder Methode, erst ab zwei verbundenen Knoten und zugeklappt (direkt bleibt der Normalfall); offen lädt er alle 2 s neu. Belegt = `1 − frei/Ausstattung` und `open/max`, Stufen unter 50 % grün, unter 80 % gelb, sonst rot; der Engpass unter `important`, `open` zählt immer. Die Übersicht und die Mitte von Netz zeigen die Auslastung, sobald ein Knoten `node.load.get` anbietet; der Dienst für die Messwerte fragt alle 5 s und hält nur den letzten Wert. |
| L21 | Ströme im Befehl | Wunsch: „Ströme im Befehl auch einbauen“. `node call` richtet sich nach der Art im Manifest; ohne neue Befehle. Eingabe: `--in datei` (Bytes in Stücken zu 32 KiB wie in der App) oder Zeilen der Standardeingabe, gelesen in einem eigenen Thread (kein blockierender Task der Laufzeit, der am Ende auf die Eingabe warten würde). Ausgabe: Zeilen oder `--out datei` für Bytes. Ergebnis als letzte Zeile außer `null`. Verteilt: dieselben Arten; ein Sink nimmt seine Eingabe vorab als Liste. `--repeat` nur bei Aufrufen. **Befund**: `close_rpc` verwirft Frames, die noch in der Warteschlange liegen; ein Notify kurz vor dem Schließen ging verloren. Im Befehl bestätigte zuerst ein `$describe` danach die Zustellung; seit L22 schließt er sanft. |
| L22 | Sanftes Schließen | Wunsch: „Ja, bauen“ (Befund L21). `closeRpcGracefully` / `CloseRPCGracefully` / `close_rpc_gracefully`: Warteschlange leeren, Senderichtung schließen, auf das Ende der Gegenseite warten, Frist 2 s, dann hart. **Befund**: Der Named Pipe unter Windows kann nicht halb schließen; die CLI wartete darum jedes Mal die volle Frist (Tests 50 statt 8 s). Rust schließt einen Pipe nach dem Leeren ganz, Go ebenso (kein `CloseWrite`), Node beendet auch über den Pipe sauber. Vergleich: HTTP/2 und QUIC melden beim Schließen mit `GOAWAY` zusätzlich, bis zu welchem Aufruf alles bearbeitet ist; so etwas wäre für den Balancer nützlich (welche Aufrufe darf er woanders wiederholen) und ist offen. Offen auch: `closeBalancer` schließt die selbst gewählten Verbindungen hart. |

Erledigt 4e.1 (2026-12-21): Auswahl in `js/src/balance.ts`, `go/balance.go` und
`rust/src/balance.rs`, Vektoren aus `js/examples/balance-vectors.ts` in
`spec/vectors/balance.json` (15 Auswahl-Fälle, 19 Lese-Fälle, 5 Abläufe für Ausfälle,
36 Antworten zum Wiederholen, Mittelwert). L1–L8 in SPEC 0.63 übernommen.
Geprüft: JS 168 Tests, Go alle Pakete grün, Rust 192 Tests, clippy ohne Warnung.

Erledigt 4e.2 (2026-12-21): `node.load.get` und `node.load.watch` in `js/src/load.ts`, `go/load.go`
(Messung in `load_windows.go`, `load_linux.go`, sonst weggelassen) und `rust/src/load.rs`,
eingehängt in `runNode`/`RunNode`/`run_node` nur mit `"load": true`; Rechte nach L10 in der
Aufrufschicht; gesendete Bytes zählt die Transportschicht. `node.json` mit `load` und `hw`
(8 neue Fälle in `vectors/config.json`), beide in `admin.config.get`. Eigene Methoden mit
`admin.` oder `node.` am Anfang lehnt der Start ab (L15). L9–L16 in SPEC 0.64 übernommen.
Geprüft: JS 173 Tests, Go alle Pakete grün, Rust 197 Tests (mit der App), clippy ohne Warnung.

Erledigt 4e.3 (2026-12-21): verteilte Aufrufe in `js/src/distribute.ts`, `go/distribute.go`
und `rust/src/distribute.rs` nach L17 und L18, geprüft gegen echte Knoten in
`distribute.test.ts`, `distribute_test.go` und `rust/tests/distribute.rs` (reihum, Last aus
dem Watch, `must`, Schlüssel, `429` woanders, Pause nach 3 Fehlern, `idempotent`, `only`
mit Liste, Streams und `notify`). Neu in der Aufrufschicht: `OpenOutgoing` (Go),
`stream_wait_first` und `stream_end` (Rust). L17 und L18 in SPEC 0.65 übernommen.
Geprüft: JS 178 Tests, Go alle Pakete grün, Rust 202 Tests (mit der App), clippy ohne Warnung.

Erledigt 4e.4 (2026-12-21): `alligator node call --balance` und `--candidates` in
`cli/src/node.rs` nach L19, geprüft in `cli/tests/cli.rs` gegen zwei laufende Knoten (reihum,
Schlüssel, Rangfolge mit Last, falsches `--mode`, gestoppter Knoten ausgelassen). Interop
`interop/balance.ts` (auch am Ende von `interop/run.ts`): Aufrufer in TS, Go und Rust verteilen
über Anbieter in allen drei Sprachen, der mit `429` wird gemieden, der unerreichbare pausiert;
dieselbe Zeile in allen drei Sprachen. L19 in SPEC 0.66 übernommen. Geprüft: JS 178 Tests, Go
alle Pakete grün, Rust 203 Tests, ganzer Interop-Lauf grün, clippy ohne Warnung.

Erledigt 4e.5 (2026-12-21): Kandidaten und Auslastung in der App nach Abschnitt 64 (K1–K5)
und L20: `ui/src/extensions/candidates.tsx`, `ui/src/services/load.ts`, Befehle `candidates`
und `balanced_call` in `ui/src-tauri`; `onChoose` in TS, Go und Rust. L20 in SPEC 0.67
übernommen. Geprüft: JS 178 Tests, Go alle Pakete grün, Rust 204 Tests (mit der
App), UI 55 Tests, in der echten App zwei Knoten mit Kandidaten, verteiltem Aufruf und
Auslastung auf den Karten, clippy ohne Warnung.

Erledigt Ströme im Befehl (2026-12-21): `alligator node call` für alle Arten nach L21, geprüft
in `cli/tests/cli.rs` (direkt und mit `--balance`). L21 in SPEC 0.68 übernommen. Geprüft:
JS 178 Tests, Go alle Pakete grün, Rust 205 Tests, clippy ohne Warnung.

Erledigt sanftes Schließen (2026-12-21): nach L22 in TS, Go und Rust, Tests über TCP und den
lokalen Transport; der Befehl schließt sanft. L22 in SPEC 0.69 (6.6) übernommen. Geprüft:
JS 180 Tests, Go alle Pakete grün, Rust 206 Tests, UI 55 Tests, clippy ohne Warnung.


## 66. Lebendigkeit in drei Ebenen (SPEC 4, eingeplant in A.2)

Wunsch: „Weiter mit Lebendigkeit“. Bisher erkennt keine Seite einen Peer, der bei offenen
Aufrufen verschwindet: Plätze und Speicher bleiben belegt, ein hängender Handler hält einen
der 64 Plätze, bis der Aufrufer abbricht. Entwurf (entschieden 2026-12-21):

| Punkt | Entscheidung |
|---|---|
| LB1 Keepalive | Jede TCP-Verbindung, gewählt und angenommen: Keepalive nach 30 s Ruhe, Proben alle 10 s, 3 Proben (Linux/macOS), also tot nach etwa 60 s. Go `KeepAliveConfig{Idle 30 s, Interval 10 s, Count 3}` an `net.Dialer` und `net.ListenConfig`. Rust über `socket2::SockRef` (schon im Lockfile über `tokio`); unter Windows lässt `socket2` die Zahl der Proben nicht setzen (Windows nimmt 10), darum dort Abstand 3 s (30 + 10 × 3 = 60 s). Node `setKeepAlive(true, 30000)`; Abstand und Zahl setzt libuv selbst (1 s, 10 Proben). Der lokale Transport braucht nichts (der Knoten merkt das Ende des Prozesses sofort). 0 Byte im Protokoll. |
| LB2 `$ping` | ID 6, kind 0, `[]` → `null`. Jede Verbindung mit offenen Aufrufen (eigenen oder eingehenden, ohne laufende NOTIFY-Handler), die seit `pingAfter` (30 s) nichts empfangen hat, ruft `$ping`; höchstens ein Ping zugleich. Jede Antwort zählt, auch `ERROR` (z. B. `429`). Kommt bis `pingTimeout` (30 s) nichts, gilt die Verbindung als verloren: Sie schließt, alle Aufrufe enden lokal mit `502`. Im Leerlauf (keine Aufrufe) wird nie gepingt, also weiter 0 Byte. Der Ping belegt keinen Platz unter den eigenen offenen Aufrufen (sonst könnten 64 ruhige Streams ihn aufhalten und eine lebende Verbindung fiele weg). Beantwortet wird `$ping` immer, auch vor der Zulassung (8.10) wie `$token`, und ohne Prüfung der Rechte. |
| LB3 Höchstdauer | Für Aufrufe (kind 0) und NOTIFY-Handler: Standard des Knotens `limits.handlerTimeoutS` = 300 (0–86 400, 0 = nie). Danach bricht der Knoten den Handler ab und sendet `ERROR 504` (bei NOTIFY nichts, nur Abbruch und Meldung an den Hook). Streams (kind 1–3) haben keine Gesamtdauer, weil sie lange laufen dürfen (`node.load.watch`, Terminal über Duplex). `"timeoutS"` in `$describe` je Methode ersetzt den Standard für jede Art (0 = nie; so bekommt auch ein Stream eine Grenze). |
| LB4 Blockiertes Senden | Wartet ein Handler (Seite des Aufgerufenen) beim Senden eines Items länger als `timeoutS` der Methode auf Credits, endet der Aufruf mit `ERROR 504`; der Handler bekommt den Fehler beim Senden. Gemessen ab dem ersten vergeblichen Versuch, jedes neue Credit setzt die Uhr zurück. **Nur mit `timeoutS` der Methode, nicht mit dem Standard des Knotens** (Befund aus der Frage „wäre bei Streams auch Pause möglich, z. B. bei Video oder Downloads?“): Pause heißt, der Leser gibt keine Credits mehr; das darf beliebig lange dauern. Zuerst galt hier der Standard von 300 s, damit hätte jede Pause über 5 Minuten den Stream mit `504` beendet. Eine tote Gegenseite fangen Keepalive und `$ping` ab (eine pausierte, lebende Seite beantwortet den Ping). Springen (Seek) und Fortsetzen nach Abbruch sind Sache der Anwendung (neuer Aufruf mit Startposition oder Steuerbefehle über Duplex). |
| LB5 Einstellungen | `RpcConfig`: `pingAfter`/`pingTimeout` (Standard 30 s, 0 bzw. `None` = aus) und `handlerTimeout` (Standard 300 s). Der Knoten setzt `handlerTimeout` aus `limits.handlerTimeoutS`. Tests setzen kurze Zeiten. |
| LB6 Tests | In allen drei Sprachen: Gegenseite antwortet nicht mehr bei offenem Aufruf (Frames werden verschluckt) → `502` nach `pingAfter + pingTimeout`; lebende Gegenseite mit ruhigem Stream bleibt verbunden (Ping beantwortet); Leerlauf sendet nichts (Zähler der gesendeten Nachrichten); Handler hängt → `504`, Handler abgebrochen; `timeoutS` aus `$describe` gilt; Leser ohne Credits → `504`; `$ping` vor der Zulassung beantwortet. |

Erledigt Lebendigkeit (2026-12-21): LB1–LB6 in TS, Go und Rust (`transport`, `rpc`, `stream`,
Grenze `handlerTimeoutS` in `config`, Vektoren in `config.json` neu erzeugt), Tests
`liveness.test.ts`, `liveness_test.go`, `rust/tests/liveness.rs` (je 8). LB4 nach dem
Befund zu Pausen geändert (Frist nur mit `timeoutS`). In SPEC 0.70 übernommen (4, 6.4,
7.1, 7.2, 9.2, A.2, A.5).


## 67. Phase 4b: NAT, Relay, Hole Punching (SPEC 13.2–13.4)

Wunsch: „Weiter mit Phase 4b NAT“ (2026-12-21). Ziel nach der Abnahme in Abschnitt 4: Zwei
Knoten hinter getrennten NATs verbinden sich über ein Relay und danach, wenn die NATs es
zulassen, direkt.

| Schritt | Inhalt |
|---|---|
| 4b.1 Beobachten und Rückruf | `node.nat.observed` und `node.nat.dialback` in TS, Go und Rust nach N1–N5. Tests: beobachtete Adresse, gelungener und gescheiterter Rückruf, fremde IP `403`, zweiter Rückruf in derselben Minute `429`, lokaler Transport. |
| 4b.2 Erreichbarkeit | Mindestens 3 verbundene Peers fragen (13.2); die Mehrheit entscheidet `public`, `private` oder `unknown`; nur funktionierende direkte Adressen in den eigenen Record. Anzeige in `alligator node status` und in der App. Festlegungen E1–E7. |
| 4b.3 Relay-Dienst | `node.relay.reserve`, `node.relay.connect`, `node.relay.accept` nach 13.3 in allen drei Knoten, nur mit `"relay": {"serve": true}`; Recht `right_prefix("node.relay.")`; Grenzen aus 9.2 (Reservierungen, Verbindungen, 1 MB/s, 1 h). Byte-Stream über Duplex-Items als Transport für eine innere Verbindung (eigener Handshake, Ende-zu-Ende). |
| 4b.4 Relay nutzen | Knoten mit `"relay": {"use": [Adressen der Relays]}` halten eine Reservierung (dauerhafter Peer, neu nach Abbruch und nach 1 h), veröffentlichen `…/alg-relay/<Relay>` und nehmen Verbindungswünsche an. Wählen über Relay-Adressen in `connect_addrs` (nach den direkten Adressen) und damit im Befehl, in der Lastverteilung und in der App. |
| 4b.5 Hole Punching | `node.nat.punch` und `node.nat.sync` (13.4) über eine Relay-Verbindung, TCP Simultaneous Open vom Port, von dem der Knoten auch hinausgeht; danach neue Aufrufe direkt, Relay-Verbindung sanft schließen. In Go und Rust; in TS nur, wenn `node:net` den Port teilen kann (sonst nur Relay, 13.4 erlaubt das). |
| 4b.6 NAT-Testumgebung | Port-Mapping per UPnP-IGD (NAT-PMP später, D7) mit den Bibliotheken aus A.3, nur mit `"portMapping": true` (Standard aus, weil es den Router ändert), geprüft gegen `miniupnpd` im NAT der Testumgebung (E7). Docker Desktop statt WSL (in der WSL fehlen Go, Rust und Node): ein Container mit Network-Namespaces, zwei private Netze hinter je einem NAT (`iptables` MASQUERADE), dazwischen ein öffentliches Netz mit dem Relay. Beide NAT-Arten: endpunktunabhängig (Hole Punching muss klappen) und symmetrisch (`--random-fully`, muss sauber beim Relay bleiben). Knoten in allen drei Sprachen als Linux-Programme. |
| 4b.6b Hole Punching in TS | Reiner Wähl-Modus ohne geteilten Port (P2): der TS-Knoten nimmt einen eigenen freien Port X ohne Listener, lernt über einen Helfer (`node.nat.observed` auf einer Verbindung von X) seine öffentliche Adresse für X, schickt sie als Kandidat in `node.nat.punch` und wählt gleichzeitig mit der Gegenseite (TCP Simultaneous Open ohne Listener, `net.connect({ localPort })`). Klappt nur bei endpunktunabhängigem NAT; bei symmetrischem bleibt es beim Relay. Prüfung in der Docker-Umgebung aus 4b.6 (A TS ↔ B Go/Rust, eim direkt, sym beim Relay). |
| 4b.6d NAT einzeln schaltbar (vor 4b.6c) | Wunsch 2026-12-21: Hole Punching und die übrige NAT-Hilfe nur dort, wo man sie braucht, einzeln ein- und ausschaltbar wie bei libp2p. Bisher schaltet `"nat"` Beobachten, Rückruf und Punch nur gemeinsam; `"portMapping"` und `relay.serve`/`relay.use` sind schon eigene Schalter. Eigener Schlüssel in `node.json` für Hole Punching (anbieten und nutzen getrennt prüfen), Standardwerte und Form zu Beginn festlegen; in TS, Go und Rust, SPEC 11.4 und 13.4, Konfig-Vektoren. |
| 4b.6c IPv6 | Testumgebung mit IPv6: öffentliche und private Netze mit eigenen IPv6-Adressen, Router ohne NAT, aber mit Firewall (`ip6tables`: nur bestehende Verbindungen herein). Erwartet: Hole Punching gelingt (beide wählen gleichzeitig, die Firewalls öffnen den Rückweg), Erreichbarkeit meldet `private` ohne Freigabe. Keine automatische Firewall-Freigabe für IPv6 (entschieden 2026-12-21): Sie öffnet den Port für das ganze Internet und ist für die meisten Knoten unnötig, weil Hole Punching bei IPv6 ohne NAT gut geht und sonst das Relay bleibt; wer einen Knoten dauerhaft erreichbar braucht, gibt den Port von Hand im Router frei. Lauschen auf IPv4 und IPv6 mit zwei Einträgen in `listen`; Kandidaten beider Familien. |
| 4b.7 Abnahme | Messung: Bytes und Zeit bis zur Relay-Verbindung und bis zur direkten; Ergebnis in SPEC A.5. |

Festgelegt für 4b.1 (übernommen in SPEC 0.71):

| Nr. | Frage | Festlegung |
|---|---|---|
| N1 | Namen der Methoden | **Befund**: 13.2–13.4 nannten `nat.*` und `relay.*`. Seit 0.64 gehören dem Knoten aber nur `admin.*` und `node.*`; alle anderen Namen sind für Anwendungen frei (7.1). Eine Anwendung mit einer eigenen Methode `relay.connect` (z. B. ein Gateway) hätte sonst kollidiert. Deshalb `node.nat.observed`, `node.nat.dialback`, `node.nat.punch`, `node.nat.sync`, `node.relay.reserve`, `node.relay.connect`, `node.relay.accept`. |
| N2 | Wer darf `node.nat.*` aufrufen? | Jeder zugelassene Peer (8.10) ohne eigenes Recht, wie in 13.2. Angeboten mit `"nat": true` in `node.json` (Standard an, weil Erreichbarkeit sonst nicht prüfbar ist); `"nat": false` entfernt die Methoden aus dem Manifest (`404`). |
| N3 | `node.nat.observed` | `[]` → `multiaddr` der Gegenseite, wie der Knoten sie sieht: `/ip4/…/tcp/…` bzw. `/ip6/…/tcp/…` (IPv4 in IPv6 als `ip4`). Über den lokalen Transport `null`. Kostet keine Prüfung, weil der Aufrufer nur seine eigene Adresse erfährt. |
| N4 | `node.nat.dialback` | `[multiaddr]` → `bool`. Nur `ip4`/`ip6` mit `tcp`, sonst `400` (kein DNS: der Name könnte woandershin zeigen). Die IP MUSS die des Aufrufers sein, sonst `403`; über den lokalen Transport immer `403`. Gewählt wird mit der eigenen Identität auf die Peer-ID des Aufrufers (im Profil pq mit Abruf des statischen Schlüssels, 4.1), Frist 5 s; `true`, wenn der Handshake gelingt; danach schließt der Knoten die Probe sofort. Die Probe ruft nichts auf. |
| N5 | Grenzen für den Rückruf | 1 pro Minute je Peer-ID des Aufrufers (9.2), dazu höchstens 4 Rückrufe zugleich im Knoten; sonst `429`. Gezählt wird erst nach den Prüfungen aus N4, ein `400`/`403` verbraucht nichts. |

Erledigt 4b.1 (2026-12-21): `node.nat.observed` und `node.nat.dialback` nach N1–N5 in TS, Go und
Rust (`nat.ts`, `nat.go`, `nat.rs`), Schlüssel `nat` in `node.json` (Vektoren neu erzeugt),
Tests `nat.test.ts`, `nat_test.go`, `rust/tests/nat.rs` (je 3). In SPEC 0.71 übernommen
(7.1, 9.2, 11.4, 13.2–13.4, A.2, A.5).

Festgelegt für 4b.2 (übernommen in SPEC 0.72):

| Nr. | Frage | Festlegung |
|---|---|---|
| E1 | Wen fragt der Knoten? | **Helfer** sind verbundene Peers (ein- oder ausgehend), deren Manifest `node.nat.dialback` enthält, je Peer-ID einer. Geprüft wird, sobald es zum ersten Mal mindestens 3 Helfer gibt, danach alle 30 min; war das Ergebnis `unknown`, schon nach 5 min. Ohne Verbindungen fragt der Knoten niemanden: 0 Byte. Der Knoten schaut alle 30 s nach, ob eine Prüfung fällig ist (ohne Netzverkehr). |
| E2 | Welche Adressen werden geprüft? | **Kandidaten**: die öffentlichen Adressen des Records (aus `announce` oder `listen`, 2) und für jede öffentliche IP, die Helfer über `node.nat.observed` melden, diese IP mit jedem TCP-Port, auf dem der Knoten lauscht. Der beobachtete Port selbst nicht: er gehört zur ausgehenden Verbindung. Höchstens 8 Kandidaten. |
| E3 | Wann gilt eine Adresse? | Je Kandidat fragen 3 Helfer `node.nat.dialback` (zugleich, Frist 10 s). 2 Mal `true`: **erreichbar**; 2 Mal `false`: **nicht erreichbar**; sonst offen. Fehler (`403`, `429`, `502`, Frist) zählen nicht. Zustand des Knotens: `public`, wenn ein Kandidat erreichbar ist; `private`, wenn es Kandidaten gibt und alle nicht erreichbar sind; sonst `unknown`. |
| E4 | Was kommt in den Record? | Ohne `announce`: die bisherigen öffentlichen Adressen ohne die nicht erreichbaren, dazu erreichbare Kandidaten aus `node.nat.observed`. Offene bleiben, ungeprüfte beobachtete kommen nicht hinein. Mit `announce` bleibt der Record, wie konfiguriert (die Anwenderin hat entschieden); nur der Zustand wird angezeigt. Bei `private` kommt in 4b.4 die Relay-Adresse dazu. |
| E5 | Anzeige | `admin.status` bekommt `"reach": "public" / "private" / "unknown"` und `"addresses": [* tstr]` (die Adressen des eigenen Records in Textform, für Menschen). `alligator node status` zeigt beides; die App zeigt die Erreichbarkeit als Kachel in der Übersicht. |
| E6 | Grenze für den Rückruf (**Befund**) | 1 Rückruf pro Minute und Aufrufer (N5) reicht nicht: ein Knoten mit IPv4 und IPv6 oder mit zwei Ports braucht je Helfer mehrere Prüfungen. Neu: höchstens 4 pro Minute und Aufrufer, dieselbe Adresse höchstens 1 Mal pro Minute; weiter höchstens 4 zugleich im Knoten. Ersetzt N5. |
| E7 | Port-Mapping (**Befund**) | Ändert den Router und lässt sich nur mit einem Router prüfen. Deshalb nicht in 4b.2, sondern mit der Testumgebung in 4b.6, dort gegen `miniupnpd`. |

Erledigt 4b.2 (2026-12-21): Erreichbarkeit nach E1–E6 in TS, Go und Rust (`reach.ts`, `reach.go`,
`reach.rs`, Ablauf im Knoten alle 30 s ohne Netzverkehr), `reach` und `addresses` in
`admin.status`, Kachel „Erreichbarkeit“ in der App. Tests je 3 mehr in `nat.test.ts`,
`nat_test.go`, `rust/tests/nat.rs`. In SPEC 0.72 übernommen (9.1, 9.2, 13.2, Anhang C, A.2, A.5).

Festgelegt für 4b.3 (übernommen in SPEC 0.73):

| Nr. | Frage | Festlegung |
|---|---|---|
| R1 | Einschalten | `"relay": {"serve": true}` in `node.json` (Standard aus, 14.2); nur dann stehen `node.relay.reserve` (ID 63), `node.relay.connect` (ID 64) und `node.relay.accept` (ID 65) im Manifest, sonst `404`. IDs 61 und 62 bleiben für `node.nat.punch` und `node.nat.sync` (4b.5). In 4b.4 kommt `"use"` dazu. |
| R2 | Rechte | Normale Rechte (8.5) für jede der drei Methoden, empfohlen `right_prefix("node.relay.")`. Auch `accept` braucht ein Recht: wer reservieren darf, darf auch annehmen. |
| R3 | `node.relay.reserve` | kind 2, `[]`. Eine Reservierung je Peer-ID; eine neue ersetzt die alte (die alte endet mit `DONE`, Ergebnis `null`). Nach 1 h endet sie ebenso, der Knoten erneuert sie (4b.4). Höchstens 128 Reservierungen, sonst `429`. Items `[conn-id: uint, von: peer-id]`. |
| R4 | `node.relay.connect` | kind 3, `[ziel: peer-id]`. Ohne Reservierung des Ziels sofort `503`; nimmt das Ziel nicht innerhalb von 10 s an, `503`. Höchstens 256 weitergeleitete Verbindungen, sonst `429`. Ein Peer darf sich nicht selbst anwählen (`400`). |
| R5 | `node.relay.accept` | kind 3, `[conn-id]`. Nur der Inhaber der Reservierung, an die der Wunsch ging, und nur einmal; sonst `404` (verrät nicht, ob es die Nummer gibt). |
| R6 | Weiterleiten | Items MÜSSEN `bstr` sein, sonst endet die Verbindung mit `400`. Das Relay reicht sie unverändert weiter, je Richtung höchstens 1 MB/s (es liest langsamer, Gegendruck über Credits). Endet eine Seite (`DONE` ihrer Eingabe, Abbruch, Fehler, Verbindung weg), endet auch die andere: normal mit `DONE` und `null`, sonst mit `ERROR 503`. |
| R7 | Byte-Stream über Items | Die Seiten schneiden ihre Bytes in Items von höchstens 16 KiB. **Ein leeres `bstr` heißt: diese Richtung ist zu Ende** (Halbschluss, wie FIN bei TCP); damit funktioniert sanftes Schließen (6.6) auch über das Relay. Hat eine Seite ihr Ende gesendet und das der Gegenseite empfangen, schließt sie ihre Eingabe mit `DONE`. Das Relay muss leere Items nicht verstehen, es reicht sie weiter. |
| R8 | Innere Verbindung | Über den Byte-Stream läuft eine vollständige Alligator-Verbindung: A ist Initiator mit Ziel-Peer-ID, B nimmt an wie über TCP (Grenzen aus 9.2, Zulassung, Rechte, Audit), aber ohne IP-Adresse (wie beim lokalen Transport, also kein Vertrauen wie dort): `node.nat.observed` antwortet `null`, `node.nat.dialback` mit `403`; `admin.peers` zeigt `relay` (U5). Lebendigkeit (4) gilt innen wie außen; das äußere Keepalive reicht nur bis zum Relay, `$ping` innen bis zur Gegenseite. |
| R9 | Datenschutz | Das Relay speichert keine Verbindungsprotokolle, nur Zähler ohne Peer-IDs (14.3). Es sieht, wer mit wem verbunden ist, Größen und Zeitpunkte, aber keinen Inhalt. |

Erledigt 4b.3 (2026-12-21, SPEC 0.73): Relay-Dienst `node.relay.reserve/connect/accept` in Rust, Go und TS, Byte-Stream über Duplex-Items (Rust `relay_stream`, Go `net.Conn`, TS Socket-artiger Duplex), `relay_connect`/`RelayConnect`/`relayConnect` und `relay_listen`/`RelayListen`/`relayListen` für Aufrufer und Ziel; je 2 Tests, Konfigurations-Vektoren mit `relay`. Nächster Schritt: 4b.4 (Relays benutzen).

Festgelegt für 4b.4 (übernommen in SPEC 0.74):

| Nr. | Frage | Festlegung |
|---|---|---|
| U1 | Konfiguration | `"relay": {"use": [Relay-Adressen]}`, höchstens 4, jede in der Form `/<ip4\|ip6\|dns\|dns4\|dns6>/<host>/tcp/<port>/alg-relay/<Peer-ID des Relays>` (13.3), keine doppelt; sonst Fehler `relay.use[i]` (`format`, `duplicate`, `range`). Standard `[]`. Ein Knoten kann zugleich Relay sein (`serve`) und Relays benutzen. |
| U2 | Bestätigung | Als **erstes Item** sendet `node.relay.reserve` `[0, Peer-ID des Inhabers]`: Die Reservierung gilt (conn-id 0 kommt sonst nie vor). Erst danach zählt sie als gehalten (R3 ergänzt). |
| U3 | Wann reservieren | Nach 13.2: im Zustand `private` und `unknown`, nicht bei `public` (dann wird eine gehaltene Reservierung beendet und die Verbindung zum Relay geschlossen). Ohne Prüfung bleibt der Zustand `unknown`, also wird reserviert. |
| U4 | Verbindung zum Relay | Eine eigene ausgehende Verbindung je Relay (Peer-ID aus der Adresse, eigene Tokens aus `held/` mit `node.relay.reserve` und `node.relay.accept`), wie jede andere in `admin.peers` (Richtung `out`). Endet die Reservierung (1 h, Ersatz), sofort neu; bei Fehlern (auch `403`, Token fehlt noch) nach 10 s, dann doppelt so lang bis 5 min; nach Erfolg wieder 10 s. Das TCP-Keepalive (30 s) erfüllt die 60–120 s aus 13.3. |
| U5 | Angenommene Verbindungen | Wie eingehende über TCP (Grenzen aus 9.2 je Relay, Zulassung, Rechte, Audit); `admin.peers` zeigt als Adresse `relay` (ersetzt den Hinweis in R8). |
| U6 | Record | Ohne `announce`: Record nach E4 und dahinter die Adressen der Relays mit gehaltener Reservierung (zusammen höchstens 16). Ändert sich eine Reservierung, wird der Record neu gesetzt. Mit `announce` bleibt er wie konfiguriert. |
| U7 | Wählen | `connect_addrs` (Rust), `DialAddrs` (Go), `connectAddrs` (TS) wählen auch Relay-Adressen: erst alle direkten, dann die über Relays (Happy Eyeballs über die ganze Liste). Über ein Relay: Verbindung zum Relay (Peer-ID aus der Adresse), `node.relay.connect`, innere Verbindung; endet sie, wird auch die zum Relay geschlossen. Tokens für das Relay gibt `connect_addrs_with`/`DialAddrsWith`/`connectAddrsWith` mit; ohne sie nur die Token-Refs des HELLO. Der Befehl `alligator` gibt seine Tokens mit. |
| U8 | Anzeige | `admin.status` bekommt `? "relays": [* {"address": tstr, "reserved": bool}]`, nur mit `use`; `addresses` zeigt den veröffentlichten Record mit Relay-Adressen. App: Kachel „Relays“ (n von m reserviert). |

Erledigt 4b.4 (2026-12-21, SPEC 0.74): `"relay": {"use"}` in Rust, Go und TS: Reservierung mit Bestätigung, Erneuern und Warten nach U4, Record mit Relay-Adressen, `admin.status` mit `relays`, `admin.peers` mit `relay`; Wählen über Relay-Adressen in `connect_addrs_with`/`DialAddrsWith`/`connectAddrsWith`, auch im Befehl `alligator`; App-Kachel „Relays“. Je 2 Tests mehr, Konfigurations-Vektoren mit `relay.use`. Nächster Schritt: 4b.5 (Hole Punching).

Festgelegt für 4b.5 (übernommen in SPEC 0.75):

| Nr. | Frage | Festlegung |
|---|---|---|
| P1 | Wer, wo | `node.nat.punch` (ID 61) und `node.nat.sync` (ID 62) wie die anderen `node.nat.*` ohne Recht (N2), aber nur über eine Verbindung ohne IP (Relay); über TCP `403`. Angeboten von Knoten mit `"nat"` und mindestens einer TCP-Adresse zum Lauschen, in Rust und Go. |
| P2 | TS | `node:net` kann einen Port nicht zwischen Lauschen und Wählen teilen. **Geprüft** mit Node 24 unter Windows: Wählen von einem Port, auf dem schon gelauscht wird, gibt `EADDRINUSE`; `reusePort` gibt es nur für `listen` (unter Windows `ENOTSUP`, unter Linux/BSD nur auf der lauschenden Seite), nicht für `connect`. Nur Wählen von einem festen freien Port ginge, aber nur einmal pro Port (danach `EADDRINUSE`) und ohne bekannte öffentliche Abbildung dieses Ports. TS bietet `node.nat.punch` deshalb nicht an (`404`) und bleibt beim Relay (13.4 erlaubt das); „nur wählen“ ist eine mögliche spätere Erweiterung. |
| P3 | Adressen | Jede Seite schickt höchstens 8 eigene Kandidaten: ihre Adressen zum Lauschen (bei `0.0.0.0`/`::` die Adressen der Schnittstellen) und jede beobachtete öffentliche IP (13.2, aus `node.nat.observed` bei verbundenen Peers über TCP, auch beim Relay) mit jedem eigenen Port. Nur `ip4`/`ip6` mit `tcp`; ohne Multicast, Link-local und unspezifizierte Adressen; **Loopback nur, wenn der Knoten selbst nur auf Loopback lauscht** (sonst könnte man ihn lokale Dienste anwählen lassen). Ungültige Einträge im Argument geben `400`, leere Liste `400`. |
| P4 | Grenzen | Je Aufrufer höchstens 3 `node.nat.punch` pro Minute, im Knoten höchstens 4 laufende Versuche, sonst `429`. Ein `node.nat.sync` gilt nur innerhalb von 10 s nach dem letzten `node.nat.punch` desselben Aufrufers über dieselbe Verbindung, sonst wird es verworfen. |
| P5 | Wählen | Von der eigenen Adresse zum Lauschen aus (gleiche Familie), mit `SO_REUSEADDR`, unter Unix auch `SO_REUSEPORT` (auch der lauschende Socket bekommt es). B wählt bei `node.nat.sync` sofort alle Kandidaten von A, A wartet `RTT/2` und wählt dann alle von B; Frist 5 s. |
| P6 | Rollen | A ist auf jeder neuen Verbindung Noise-Initiator, B Responder, egal ob die Verbindung durch Simultaneous Open, durch `connect` oder beim Lauschen entstand. Nimmt As lauschender Socket während des Versuchs eine Verbindung von einem Kandidaten von B an, geht sie an den Versuch (A Initiator) statt an die normale Annahme. B behandelt jede neue Verbindung wie eine eingehende über TCP (Grenzen, Zulassung, Rechte). |
| P7 | Ergebnis | Der erste vollständige Handshake gewinnt, die übrigen Verbindungen schließt A. A gibt die direkte Verbindung zurück (in `admin.peers` als `out`) und schließt die über das Relay sanft (6.6). Nach 3 erfolglosen Versuchen bleibt es beim Relay. |
| P8 | Auslösen | Bis zum Verbindungsmanager (13.1) ruft die Anwendung es auf: `node_hole_punch` (Rust), `HolePunch` (Go) mit dem laufenden Knoten und der Verbindung über das Relay. |
| P9 | Prüfung | Unit-Tests auf Loopback (zwei Knoten, ein Relay); echte NATs prüft 4b.6 in Docker. |

Erledigt 4b.5 (2026-12-21, SPEC 0.75): `node.nat.punch` und `node.nat.sync` in Go und Rust nach P1–P9, mit `HolePunch`/`node_hole_punch`; Listener mit geteiltem Port nur bei `"nat"`; TS bietet es nicht an (P2). Je 2 Tests in Go und Rust, eine Prüfung in TS. Gefunden: Windows braucht `SO_REUSEADDR` auch auf dem Listener. Nächster Schritt: 4b.6 (Docker-Testumgebung mit echtem NAT).

Festgelegt für 4b.6 (übernommen in SPEC 0.76):

| Nr. | Frage | Festlegung |
|---|---|---|
| D1 | Ablauf | `node interop/docker-nat.ts` auf dem Rechner: baut die Treiber für Linux (Go mit `GOOS=linux`, Rust in `rust:1-alpine` offline wie 4.6), ein Image `alligator-nat` aus `node:24-alpine` mit `iproute2`, `iptables` und `miniupnpd`, und startet **einen** Container mit `--privileged` (nur lokal, für Network-Namespaces und `iptables`). Darin richtet `interop/nat-net.ts` die Netze ein, startet die Knoten, prüft die Szenarien und gibt eine Tabelle aus. Nichts verlässt den Container. |
| D2 | Netz | Öffentlich `203.0.113.0/24` (TEST-NET-3, gilt für 13.2 als öffentlich) an einer Bridge: Relay R `.10`, Helfer H1 `.11` und H2 `.12`, NAT1 `.1`, NAT2 `.2`. Privat `10.0.1.0/24` hinter NAT1 (A) und `10.0.2.0/24` hinter NAT2 (B). NAT mit `iptables` MASQUERADE; neue TCP-Verbindungen an den NAT selbst verwirft er (wie Heimrouter; sonst antwortet er mit RST und bricht das Hole Punching ab). Art `eim`: MASQUERADE (der Port bleibt, wenn frei). Art `sym`: MASQUERADE `--random-fully`. |
| D3 | Treiber | `nattest` in jeder Sprache (Go `cmd/nattest`, Rust `src/bin/nattest.rs`, TS `src/bin/nattest.ts`): startet den Knoten aus `node.json` und gibt seine Peer-ID aus; mit `-connect` wählt er weitere Knoten an (Helfer), mit `-dial <relay-adresse> -punch` wählt er das Ziel über das Relay, ruft `echo`, versucht Hole Punching (Go, Rust) und ruft `echo` auf der neuen Verbindung. Ausgabe: eine JSON-Zeile. `nattest init` (Rust) schreibt die Ordner der Testumgebung: Seeds, `node.json`, Tokens in `held/`, Root aus festem Seed (nur für den Test). |
| D4 | Wählen aus dem Knoten | Neu `node_dial` (Rust), `NodeDial` (Go), `nodeDial` (TS): ein laufender Knoten wählt Adressen (13.1, auch Relay-Adressen) mit eigener Identität und eigenen Tokens aus `held/` (wie U4). Die Verbindung bedient seinen Dienst und steht in `admin.peers` als `out`. Bisher konnte das nur der Knoten selbst für Relays. |
| D5 | Beobachtete IP bei B (**Befund**) | In 4b.5 fragte nur A nach seiner beobachteten IP; B antwortete auf `node.nat.punch` nur mit privaten Adressen. Jetzt fragt auch B, wenn er noch keine kennt, vor der Antwort höchstens 3 über TCP verbundene Peers (Frist 2 s). |
| D6 | Szenarien | (1) `eim`: A Go → B Rust und A Rust → B Go: direkt. (2) `sym`: A Go → B Rust: bleibt nach 3 Versuchen beim Relay, `echo` geht weiter. (3) TS: A TS → B Go und A Go → B TS: über das Relay. (4) Port-Mapping (D7). |
| D7 | Port-Mapping | `"portMapping": false` (Standard; true ändert den Router, 14.2). Mit true: **UPnP-IGD** mit den Bibliotheken aus A.3 in allen drei Sprachen: Gateway per SSDP suchen, TCP-Weiterleitung externer Port = eigener Port zum Lauschen, Lebensdauer 1 h, nach 30 min erneuern, beim Schließen löschen. Die Adresse (externe IP und Port) wird Kandidat für die Erreichbarkeit (E2) und erst nach den Rückrufen veröffentlicht. **Befund**: NAT-PMP und PCP nicht jetzt: Für Rust gibt es in A.3 keine Bibliothek, und Go und TS bräuchten die IP des Gateways, die die Standardbibliotheken nicht liefern; später. Geprüft mit `miniupnpd` in NAT2: B wird `public`, A wählt B direkt ohne Relay. |
| D8 | Messung | 4b.7 misst in dieser Umgebung. |
| D9 | Grenze | Geprüft wird nur Linux-NAT im Container; NAT von Windows oder macOS und echte Router nicht. |

Erledigt 4b.6 (2026-12-21, SPEC 0.76): Docker-Testumgebung mit echtem NAT (`interop/docker-nat.ts`, `interop/nat-net.ts`, Treiber `nattest` in allen drei Sprachen), 8 Szenarien grün: eim direkt (Go ↔ Rust in beide Richtungen), sym beim Relay, TS über das Relay, Port-Mapping mit `miniupnpd` für Rust, Go und TS samt Löschen beim Beenden. Port-Mapping per UPnP-IGD mit `"portMapping"` (D7); `node_dial`/`NodeDial`/`nodeDial` (D4); `stop_node` in Rust, `alligator run` löscht die Weiterleitung bei Strg+C. Gefunden und behoben: `node.nat.sync` wurde vom Authorizer verworfen (NOTIFY ohne Recht wie die übrigen `node.nat.*`); B kannte hinter NAT seine öffentliche IP nicht (D5); Go lauschte auf `0.0.0.0` über beide Protokolle und verlor die IPv4-Kandidaten; ein Knoten im geschlossenen Modus trennte nach 10 s seine eigene Verbindung zum Relay (8.10: eigene Verbindungen bleiben offen, Aufrufe ohne Zulassung `403`); in der Testumgebung braucht Alpines `miniupnpd` die Legacy-Tabellen und `ext_allow_private_ipv4`. Nächste Schritte: 4b.6b (Hole Punching in TS), 4b.6c (IPv6), dann 4b.7.

Festgelegt für 4b.6b (übernommen in SPEC 0.77; vorher geprüft: Simultaneous Open mit Node 24 unter Linux geht, wenn das NAT fremde SYN still verwirft; vom selben Port gehen unter Linux mehrere Verbindungen zugleich, unter Windows nur eine):

| Nr. | Thema | Festlegung |
|---|---|---|
| X1 | Wähl-Modus | TS punktet von einem eigenen freien Port X ohne Listener, je Versuch ein neuer (`net.connect({ localPort })`, TCP Simultaneous Open). Angeboten wie in Go und Rust nur mit `"nat"` und mindestens einer TCP-Adresse zum Lauschen; die Familien kommen aus `listen`. |
| X2 | Öffentliche Adresse von X | Vor `node.nat.punch` (A) bzw. vor der Antwort (B) baut der Knoten von X eine Probe-Verbindung zu einem Peer auf, den er selbst über TCP angewählt hat, ruft `node.nat.observed` und schließt sie (höchstens 3 Peers, Frist 2 s). Ohne Ergebnis nimmt er die beobachteten öffentlichen IPs mit Port X (viele NATs behalten den Port). |
| X3 | Kandidaten | Zuerst die öffentlichen Adressen von X, dann die Adressen der Schnittstellen mit X, dann die eigenen Adressen zum Lauschen wie in Go und Rust; Regeln P3, höchstens 8. |
| X4 | Wählen | Alle Ziele zugleich von X, bis zur Frist von 5 s nach einer Ablehnung (RST) alle 200 ms neu. Unter Windows geht von einem Port nur eine Verbindung zur selben Zeit: dort nacheinander, öffentliche Ziele zuerst. |
| X5 | Rollen | Wie P6: A ist auf jeder neuen Verbindung Noise-Initiator. Nimmt der Listener von A eine Verbindung von einem Kandidaten von B an, geht sie an den Versuch; B bedient seine neuen Verbindungen wie eingehende (Grenzen 9.2). |
| X6 | API | `nodeHolePunch(n, relayed, signal?)` und `n.holePunch(relayed)` wie `HolePunch`/`node_hole_punch`; Ergebnis die direkte Verbindung, die Relay-Verbindung schließt sanft. |
| X7 | Prüfung | Unit-Test auf Loopback über die Adressen zum Lauschen (Simultaneous Open geht auf Loopback nicht: der Kernel antwortet sofort mit RST, unter Windows geprüft); echtes NAT in Docker: A TS ↔ B Go/Rust direkt bei eim, beim Relay bei sym. |

Erledigt 4b.6b (2026-12-21, SPEC 0.77): Hole Punching in TS im reinen Wähl-Modus (`js/src/punch.ts`, X1–X7): `node.nat.punch` und `node.nat.sync` auch in TS, `nodeHolePunch` bzw. `n.holePunch`; Relay-Sockets kennen die Adresse ihres Relays für die Probe von X; `serveNode` gibt angenommene Verbindungen während eines Versuchs an ihn (`take`). Docker-Umgebung mit 11 Szenarien grün: eim direkt für TS → Go, Go → TS, TS → Rust und TS → TS (39 bis 93 ms nach dem Relay), sym TS → Go beim Relay; dazu 3 TS-Tests (Loopback über die Adressen zum Lauschen, `403` über TCP, Kandidaten). Gefunden und behoben: eine späte Verbindung von B an As Port zum Lauschen hing nach dem Gewinn bis zur Handshake-Frist; A schließt sie jetzt bis zur Frist. Nächste Schritte: 4b.6d (NAT einzeln schaltbar), 4b.6c (IPv6), dann 4b.7.

Festgelegt für 4b.6d (übernommen in SPEC 0.78; Wunsch: Hole Punching und NAT-Hilfe nur dort, wo man sie braucht, einzeln schaltbar wie bei libp2p):

| Nr. | Thema | Festlegung |
|---|---|---|
| Y1 | Form | `"nat"` bleibt ein Schlüssel: `true` (alles an), `false` (alles aus) oder ein Objekt `{"observe", "dialback", "punch"}` mit je `true`/`false`. Fehlende Einträge sind `true`. Kein neuer Schlüssel oben in `node.json`; bestehende Dateien bleiben gültig. |
| Y2 | Bedeutung | `observe` bietet `node.nat.observed` an, `dialback` bietet `node.nat.dialback` an, `punch` bietet `node.nat.punch` und `node.nat.sync` an und erlaubt `nodeHolePunch`/`HolePunch`/`node_hole_punch` (sonst Fehler „nicht bereit“, die Gegenseite bekommt `404`). Die Schalter regeln nur, was der Knoten tut; selbst andere fragen (Erreichbarkeit 13.2) darf er immer. |
| Y3 | Standard | Alles an wie bisher. Hole Punching läuft ohnehin nur über eine Verbindung über ein Relay und nur auf Wunsch der Anwendung (später des Verbindungsmanagers): Ohne Relay passiert nichts. Wer es nicht braucht (öffentlicher Server, Firmennetz, Mobilfunk mit symmetrischem NAT), schaltet `"punch": false`. `portMapping` bleibt aus, Relay bleibt aus. |
| Y4 | Fehler | Andere Form als Wahrheitswert oder Objekt: `nat` `type`; unbekannter Eintrag: `nat.<name>` `unknown`; Eintrag kein Wahrheitswert: `nat.<name>` `type`. |
| Y5 | Vollständige Konfiguration | In der geprüften Konfiguration (Vektoren, `admin.config.get`, Zurückschreiben) steht `nat` immer als Objekt mit allen drei Einträgen; so vergleichen TS, Go und Rust ohne Sonderfall. |

Erledigt 4b.6d (2026-12-21, SPEC 0.78): `"nat"` in TS, Go und Rust als `true`, `false` oder `{"observe", "dialback", "punch"}` (Y1–Y5); die Methoden kommen nur mit ihrem Schalter ins Manifest, ohne `punch` kein Hole Punching und kein geteilter Port; JSON-Schema in Rust (für den Editor der App) mit den drei Einträgen; 68 Konfig-Vektoren (4 neue), je ein Test in allen drei Sprachen. Befund (offen, für 4b.7): In Go schließt die Relay-Verbindung nach erfolgreichem Hole Punching erst nach der Frist von 5 s statt sofort (sanftes Schließen wartet vergeblich auf das Ende der Gegenseite); in TS schließt sie sofort. Der Go-Test wartete genau 5 s und schlug unter Last gelegentlich fehl; er wartet jetzt 10 s. Nächste Schritte: 4b.6c (IPv6), dann 4b.7.

Festgelegt für 4b.6c (übernommen in SPEC 0.79; Entscheidung 2026-12-21: keine automatische Freigabe für IPv6):

| Nr. | Thema | Festlegung |
|---|---|---|
| J1 | Lauschen | `/ip6/::/tcp/<port>` lauscht in allen drei Sprachen **nur über IPv6** (`IPV6_V6ONLY`: Go `tcp6`, Rust `set_only_v6`, TS `ipv6Only`), `/ip4/0.0.0.0/…` nur über IPv4, mit und ohne Hole Punching. Wer beide Familien will, schreibt zwei Einträge in `listen`, gern mit demselben Port. **Befund**: Go lauschte ohne `punch` mit `net.Listen("tcp", …)` auf `0.0.0.0` wie auf `::` über beide Familien, Rust und TS auf `::` ebenso (Linux-Standard `bindv6only=0`); ein zweiter Eintrag mit demselben Port gab `EADDRINUSE`, mit `SO_REUSEPORT` (Hole Punching) hätten sich die beiden Sockets die IPv4-Verbindungen geteilt. |
| J2 | IPv6-Kandidaten | Für `::` die Adressen der Schnittstellen wie bei IPv4 (P3): globale Adressen und ULA (`fc00::/7`, wie private IPv4 nur im eigenen Netz nützlich), ohne Link-local (`fe80::/10`, braucht eine Zone), Loopback und Multicast. Dazu jede beobachtete öffentliche IPv6 mit jedem eigenen IPv6-Port. Nach außen (Record, 13.2) nur öffentliche Adressen; ULA und Link-local sind `lan` (Abschnitt 2). **Befund**: Rust nahm für `::` nur die IPv4-Adresse der Standardroute; jetzt dazu die IPv6-Quelladresse, die das System für ein globales Ziel wählt. |
| J3 | Privacy-Adressen | Ausgehende Verbindungen nehmen die Quelladresse, die das System wählt (bei SLAAC meist eine temporäre Adresse, RFC 8981). Dieselbe sehen die Helfer bei `node.nat.observed`, und von ihr wählt der Knoten beim Hole Punching (er bindet nur den Port, nicht die Adresse). Darum stehen in den Kandidaten die Adressen der Schnittstellen (Go, TS: alle, also auch die temporäre; Rust: die gewählte Quelladresse) und die beobachtete. Wechselt die temporäre Adresse, gilt 13.1 „Neue eigene Adresse“. In Docker nicht geprüft (keine SLAAC-Adressen). |
| J4 | Firewall ohne NAT | Ein IPv6-Router ohne NAT mit zustandsbehafteter Firewall (herein nur, was zu einer bestehenden Verbindung gehört) verhält sich beim Hole Punching wie endpunktunabhängiges NAT, das fremde SYN still verwirft: Die ausgehenden SYN beider Seiten öffnen den Rückweg, Simultaneous Open gelingt; Adresse und Port bleiben gleich. Nichts Neues im Protokoll. **Keine automatische Freigabe** (kein PCP-Pinhole, kein UPnP-IGD `AddPinhole`): Sie öffnet den Port für das ganze Internet und ist meist unnötig, weil Hole Punching gelingt und sonst das Relay bleibt. Wer einen Knoten dauerhaft erreichbar braucht, gibt den Port von Hand im Router frei. `"portMapping"` bleibt IPv4 (nur die Ports der IPv4-Adressen zum Lauschen). Verwirft eine Firewall alles Eingehende, bleibt es beim Relay. |
| J5 | Erreichbarkeit | `node.nat.dialback` prüft nur die IP, von der die Verbindung des Aufrufers kommt (13.2). Ein Knoten mit beiden Familien ist mit manchen Helfern über IPv4, mit anderen über IPv6 verbunden. **Befund**: Bisher fragte er für jeden Kandidaten die ersten 3 Helfer; wer über die andere Familie verbunden war, antwortete `403`, das zählte nicht, der Kandidat blieb offen und der Zustand `unknown` statt `private`. Jetzt fragt der Knoten alle Helfer (höchstens 8) nach `node.nat.observed` und je Kandidat nur die, die ihn von dessen IP aus sehen, höchstens 3. Haben weniger als 2 Helfer diese IP, wird der Kandidat nicht geprüft und zählt nicht. Zustand: `public`, wenn ein Kandidat erreichbar ist; `private`, wenn mindestens einer geprüft wurde und alle geprüften nicht erreichbar sind; sonst `unknown`. Mit weniger als 3 Helfern insgesamt wie bisher keine Prüfung. |
| J6 | Ports | Kandidaten aus beobachteten IPs (13.2 E2) nur mit eigenen Ports derselben Familie (wie schon beim Hole Punching, P3); bisher mit jedem eigenen Port. |
| J7 | Gemischte Kandidaten | Beim Hole Punching wählt jede Seite jeden Kandidaten der Gegenseite von ihrer Adresse zum Lauschen derselben Familie (P5) bzw. von X (X1); hat sie keine, lässt sie ihn aus. Mit beiden Familien entstehen oft zwei Verbindungen; die erste mit vollständigem Handshake gewinnt (P7), gleich welche Familie. TS sucht X auf `::`, wenn eine IPv6-Adresse zum Lauschen da ist, damit der Port in beiden Familien frei ist. |
| J8 | Prüfung | Docker (D1): öffentliches Netz zusätzlich `2001:db8::/64` (R `::10`, H1 `::11`, H2 `::12`, NAT1 `::1`, NAT2 `::2`), hinter den Routern `2001:db8:1::/64` (A) und `2001:db8:2::/64` (B); das Dokumentationspräfix gilt in 13.2 wie TEST-NET-3 als öffentlich. Router: IPv4 mit NAT wie bisher, IPv6 ohne NAT mit `ip6tables`: herein nur `ESTABLISHED,RELATED`. R, H1 und H2 lauschen auf beiden Familien, A und B in diesen Szenarien auch; das Relay bleibt über IPv4. IPv4 hinter symmetrischem NAT, damit eine direkte Verbindung nur über IPv6 gehen kann: (a) A ↔ B direkt über IPv6 für Go, Rust und TS; (b) Firewall verwirft alles Eingehende: bleibt beim Relay; (c) B mit H1 und H2 über IPv6 verbunden, mit R über IPv4: Erreichbarkeit `private` in allen drei Sprachen (J5); (d) Port 4100 für B von Hand freigegeben: B wird `public`, A wählt B direkt über IPv6 ohne Relay. |

Erledigt 4b.6c (2026-12-21, SPEC 0.79): IPv6 hinter einer Router-Firewall ohne NAT, ohne automatische Freigabe (J1–J8). `/ip6/::` lauscht in TS, Go und Rust nur über IPv6, `/ip4/0.0.0.0` nur über IPv4, beide Familien mit zwei Einträgen in `listen`; Rust kennt für `::` seine IPv6-Quelladresse; die Erreichbarkeit fragt je Kandidat nur Helfer, die den Knoten von dessen IP aus sehen (mindestens 2, sonst ungeprüft), und nimmt nur Ports derselben Familie; Port-Mapping nur für IPv4. Je ein Test mehr in allen drei Sprachen. Docker-Umgebung mit IPv6 (`2001:db8::/64` öffentlich, `2001:db8:1::/64` und `2001:db8:2::/64` hinter den Routern, `ip6tables` mit `ESTABLISHED,RELATED`), 21 Szenarien grün: die 11 bisherigen; IPv4 symmetrisch, IPv6 Firewall: A ↔ B direkt über IPv6 für Go → Rust, Rust → Go, TS → Go, Go → TS und Rust → TS; Firewall verwirft alles: bleibt beim Relay; Erreichbarkeit `private` in Go, Rust und TS (Helfer über IPv6, Relay über IPv4); Port von Hand freigegeben: B `public`, A wählt B direkt über IPv6. Treiber: `reach`, `directAddr`, `only <text>` in `nat-net.ts`, `init` leert `held/`. Gefunden und behoben: Lauschen dual-stack (J1), Rust ohne eigene IPv6 (J2), Erreichbarkeit blieb bei gemischten Familien `unknown` (J5), Ports der anderen Familie (J6), im Debug-Container häuften sich Tokens in `held/` über die 8 Plätze des HELLO. Befund (offen, Protokoll): Ein Wählender, der nach dem Handshake 10 s nichts sendet, wird von einem Annehmenden im geschlossenen Modus getrennt, auch wenn sein HELLO gültige Tokens nennt, weil der Annehmende `$token` erst nach der ersten Nachricht des Wählenden holen darf (B7) und nach der Frist trennt (8.10); in Docker traf das B (Go) bei H2 (TS) etwa jeden zweiten Lauf. Die Treiber rufen nach `connect` jetzt `$manifest` auf. Vorschlag zum Entscheiden: Der Wählende sendet direkt nach dem Handshake eine leere Nachricht, wenn sein HELLO Token-Refs nennt. Nächste Schritte: 4b.7.

Befund aus 4b.6d behoben (Go, 2026-12-22): Die Relay-Verbindung schloss nach dem Hole Punching erst nach dem Deckel von 5 s. Grund war das `stop()` von `iter.Pull2` in den Relay-Handlern `connect`/`accept`: Es wartete, bis die andere Pump-Goroutine ihr Lesen beendete, und das geschah erst beim harten Schließen der Gegenseite. Die Pumpen lesen die Eingabe jetzt selbst mit `range`, der Handler endet sofort und mit ihm das Lesen. Der Test `TestHolePunchGivesADirectConnection` wartet wieder nur 2 s.

Festgelegt für 4b.7 (übernommen in SPEC 0.80):

| Nr. | Frage | Festlegung |
|---|---|---|
| AM1 | Was gemessen wird | Zeit und Bytes bei A, dem Wählenden: bis zur Verbindung über das Relay (`connectMs`, vom Wählen bis die RPC-Verbindung steht) und bis zur direkten (`punchMs`, vom Beginn des Hole Punching bis die direkte Verbindung steht). Bytes auf der Leitung, mit IP- und TCP-Köpfen, beide Richtungen zusammen. |
| AM2 | Wo gezählt wird | Zähler von `iptables` und `ip6tables` im Namensraum von A (`OUTPUT` und `INPUT`, ohne `lo`), getrennt nach R, B (NAT2 bzw. `2001:db8:2::/64`) und Rest. Die Bibliotheken zählen nichts, die Messung braucht keinen Code in den Knoten. |
| AM3 | Phasen | Der Treiber hält mit `measure` vor dem Wählen und vor dem Hole Punching an (`{"phase": "ready"}`, `{"phase": "relay"}`, weiter nach einer Zeile auf stdin); die Umgebung liest die Zähler dort und setzt sie zurück. Phase 1: Wählen über das Relay und ein `echo`; Phase 2: Hole Punching und ein `echo`, direkt oder (wenn es scheitert) über das Relay. |
| AM4 | Ausgangslage | A und B halten ihre Reservierung bei R schon (3 s nach dem Start), wie im Betrieb; der Kaltstart (Verbindung zu R, Reservierung) wird nicht gemessen. |
| AM5 | Umfang | Alle 14 Szenarien mit Hole Punching aus 4b.6, 4b.6b und 4b.6c, je ein Lauf; Ergebnis als Tabelle in A.5. |
| AM6 | Abnahme | Keine Schwellen: abgenommen ist 4b.7, wenn alle Szenarien grün sind und die Werte in A.5 stehen; sie dienen später als Vergleich. |

Erledigt 4b.7 (2026-12-22, SPEC 0.80): Abnahme von Phase 4b. Die Treiber `nattest` in Go, Rust und TS halten mit `measure` vor dem Wählen und vor dem Hole Punching an; `interop/nat-net.ts` zählt in diesen Pausen die Bytes im Namensraum von A mit `iptables` und `ip6tables` (AM1–AM6). Vorher master hereingeholt, damit der Go-Fix für das Schließen der Relay-Verbindung mitgemessen wird. Alle 21 Szenarien grün; Ergebnis in SPEC A.5: bis zur Verbindung über das Relay 17 bis 145 ms und 3,5 bis 4,6 kB, bis zur direkten zusammen 38 bis 272 ms und 7,4 bis 9,9 kB; scheitert das Hole Punching, bleibt es nach 15 s beim Relay. Gefunden: TS braucht beim Hole Punching rund doppelt so viele Bytes über R wie Go und Rust (Probe-Verbindung für X, X1), beim Scheitern 9,2 statt 3,5 kB, weil es je Versuch neu probt; das ist der Preis des reinen Wähl-Modus. Offen bleibt der Befund zu B7 aus 4b.6c (schweigender Wählender wird nach 10 s getrennt). Nächste Schritte: Phase 4c (Einladungen, Abschnitt 68).

Erledigt in der App (2026-12-21, Wunsch des Nutzers): Ordner und Dateien überall mit dem Dialog des Systems auswählen (Befehl `pick_path` im Rust-Teil mit `tauri-plugin-dialog`, Feld `PathInput` mit Ordner-Knopf; Erstes Netz, neuer Knoten, `node.json`, Programm, Root-Datei, Widerrufe, Dateien bei Methoden). Knopf „Passphrase erzeugen“ beim Anlegen eines Roots und im Assistenten (5 Gruppen zu 5 Zeichen ohne Verwechslungsgefahr, etwa 145 Bit, ohne Verzerrung). Befund und behoben: Der Assistent ließ Passphrasen ab 8 Zeichen zu, der Rust-Teil verlangt 12; jetzt prüft auch der Assistent 12.

Erledigt in der App, Sicherung (2026-12-21, Wunsch des Nutzers): Assistent „Erstes Netz einrichten“ neu: Ordner-Vorschlag `Dokumente/Alligator/mein-netz` (Befehl `suggest_dir`), Passphrase gleich erzeugt und sichtbar (eigene wird wiederholt), die Passphrase wird auf der Fertig-Seite gesichert (kopieren oder Notfallblatt drucken; vorher nachfragen beim Schließen, bis dahin bleibt sie nur im Dialog), Profil und mDNS unter „Erweitert“, Fortschritt statt Formular. Sicherung: Befehl `copy_folder` kopiert den ganzen Netz-Ordner (Root-Datei verschlüsselt, Knoten-Ordner mit `node.seed`, `node.json`, `access.datalog`, `held/`; `node.json` nennt die Dateien relativ, darum geht die Kopie an jedem Ort), überschreibt nie und vergleicht jede Kopie; Befehl `root_backup` sichert unter „Signieren“ eine Root-Datei mit `.id` und `.revocations`. Die Passphrase gehört nie in die Sicherung: Ein Notfallblatt zum Ausdrucken (Passphrase, Root-ID, App-Key, Ordner) wird nur im Fenster gedruckt und nirgends gespeichert. „Aus Sicherung wiederherstellen“ kopiert zurück, startet den Knoten und verbindet die App; signiert wird danach wie bisher nach dem Entsperren mit der Passphrase.

Erledigt in der App, neuer Aufbau (2026-12-21, Wunsch des Nutzers: „alles bischen komisch zum bedienen“): Statt fünf Bereichen gibt es drei. **Übersicht** mit drei großen Knöpfen „Knoten hinzufügen“, „Gerät verbinden“, „Jemanden einladen“. **Knoten** (vorher Netz und Betrieb): links eine Liste „Meine Knoten“, die gestartete und verbundene Knoten zusammenführt (gleiche `node.json`), mit Starten und Stoppen in der Zeile und darunter den Formularen Starten, Neu (übernimmt App-Key, Profil und Roots eines laufenden Knotens und schlägt einen Ordner vor) und Gerät verbinden; rechts Methoden und `node.json`, unten Ausgabe und Peers. Knoten, die die App startet, verbindet sie selbst, sobald sie laufen (je Start einmal versucht), und trennt sie, wenn sie enden. **Zugang** (vorher Zugang und Signieren): in der Mitte „Recht vergeben“, rechts „Wer darf was“ und Gruppen, links der Hauptschlüssel, unten der Verbindungscode. Ist kein Root entsperrt, fragt ein kleiner Dialog beim Unterschreiben nach der Passphrase; die Root-Datei vom letzten Mal (nur der Pfad) ist vorgeschlagen. Sprache, Hell/Dunkel, IDs verdecken, Start beim Anmelden und Updates liegen hinter dem Zahnrad oben rechts; dort schaltet „Expertenansicht“ die selten nötigen Paneele dazu (Protokoll, Konfiguration, Datenschutz, Roots, Tokens, Widerrufe, Token prüfen). Fachwörter sind in den Texten ersetzt (Hauptschlüssel statt Root, Verbindungscode statt Ticket), Hinweise auf einen Satz gekürzt. Die Anordnung der Paneele wird unter neuem Schlüssel gespeichert; alte Anordnungen bleiben unbenutzt liegen. Nachgezogen: „Neu“ heißt „Erstellen und starten“ und nimmt den Port nach dem höchsten der Knoten hier; der Schalter „Auch für andere Geräte im lokalen Netz erreichbar“ (beim gewählten Knoten und im Assistenten unter „Erweitert“) setzt die Listen-Adressen auf 0.0.0.0 bzw. :: oder 127.0.0.1 bzw. ::1 und `mdns` gleich mit, ein laufender Knoten startet dafür neu; er ersetzt den eigenen mDNS-Schalter.

Erledigt in der App, Zugang einfach (2026-12-22, Wunsch des Nutzers: „Zugang ist noch sehr unverständlich“, „klar unterscheiden … Personen … Peers … wegen Load Balancer“): Die Mitte von Zugang zeigt „Wer darf was“ in zwei Abschnitten, **Andere Geräte** und **Meine Knoten** (Peer-ID eines hier bekannten Knotens), je mit Rechten, Restlaufzeit, „Entziehen“ (Widerruf unterschreiben und gleich an alle verbundenen Knoten geben) und „Erneuern“. Ein Recht gehört immer einem Gerät (Peer-ID); eine Wahl „Person oder Knoten“ gibt es nicht, das hatte nur verwirrt. „Jemanden einladen“ in drei Schritten: für welches Gerät (Name, ID oder „Meine Geräte“: diese App und die verbundenen Knoten), was (Methoden des Knotens zum Ankreuzen ohne `admin.*`, `node.*`, `$…`, dazu die Zugangsgruppen), wie lange (1 Tag, 1 Woche, 1 Monat, 3 Monate); die Passphrase fragt ein kleiner Dialog. Ergebnis ist eine Einladung als ein Text aus Verbindungscode (`alg1…`), Token (`alt1…`) und `key:` mit dem App-Key in base64url, nur eine Hilfe der App bis zu den Einladungen aus 4c; eingefügt unter „Gerät verbinden“ füllt sie Code, Berechtigung und App-Key aus. „Gruppen“ heißen in der App jetzt „Zugangsgruppen“, getrennt von Gruppen und Zonen der Lastverteilung (4e.6). Die bisherigen Paneele (Hauptschlüssel, Token ausstellen, Verbindungscode, Token prüfen, Zeitleiste, Zugangsgruppen, Roots, Tokens, Widerrufe) stehen in der Expertenansicht; unten bleibt eine Zeile für den Hauptschlüssel mit „Sichern“ und „Zugangsgruppen“.

Nachgezogen (2026-12-22, Wunsch des Nutzers): „Gerät verbinden“ im Bereich Knoten hat nur noch ein Feld **Einladung** und den Knopf „Verbinden“; die App liest Verbindungscode, Berechtigung und App-Key heraus und sagt, was sie erkannt hat (fehlt der App-Key, klappt „Erweitert“ auf). Verbindungscode, App-Key, Berechtigungen, Peer-ID mit Adresse, Profil und ein Knoten auf diesem Computer über seine `node.json` stehen unter „Erweitert“; die Tabs sind weg. Beim Anlegen eines Knotens („Neu“) erzeugt ein Knopf im Feld einen neuen App-Key (32 Hex-Zeichen), gedacht nur für ein eigenes, neues Netz; vorgeschlagen bleibt der Schlüssel des laufenden Knotens. Die Einladung schreibt den App-Key jetzt in Base32 (RFC 4648, klein, ohne Auffüllen) statt base64url; damit lässt sich der ganze Text groß schreiben, und „Als QR-Code zeigen“ im Einladen-Dialog gibt ihn im Alphanumerik-Modus aus (Rust `qr.rs`, Befehl `qr_text` der App). Beim Einlesen ist die Schreibung egal. Einlesen per Kamera oder aus einem Bild und ein Link `alligator://…` brauchen einen QR-Decoder bzw. die Anmeldung eines URL-Schemas beim System; beides ist noch offen (kein Paket in A.3). Zugangsgruppen sind in „Zugang“ nur noch ein Name und angekreuzte Methoden (dieselben Kästchen wie beim Einladen), Präfixe unter „Erweitert“. Methoden ausprobieren (Wunsch des Nutzers „einfach und mit UI“): Die Liste zeigt die Methoden im Netz mit ihrer Beschreibung, die eingebauten (`$…`, `admin.*`, `node.*`) eingeklappt darunter; die Art heißt Aufruf, Senden, Empfangen, Hin und her oder Nachricht. Die Mitte zeigt das Formular und „Ausprobieren“; die Antwort erscheint lesbar (Text, Ja/Nein, Listen, Tabellen), JSON auf Wunsch. Eingabe als JSON und Schema stehen unter „Technische Details“. Keine Expertenansicht mehr (Wunsch des Nutzers „alles zusammen, verständlich und schön“, „Sinn ergeben“): Doppeltes fällt weg – „Token ausstellen“ (das macht „Jemanden einladen“), die Zeitleiste (das ist „Wer darf was“ mit „Abgelaufene und entzogene zeigen“) und das alte Gruppen-Paneel. Der Rest steht dort, wo er gebraucht wird, als aufklappbarer Abschnitt: unter dem gewählten Knoten „Mehr zu diesem Knoten“ mit Verbindungscode teilen, Wem der Knoten vertraut (Roots), Berechtigungen des Knotens (Tokens), Widerruf nachreichen, Einstellungen im Betrieb und Gespeicherte Daten über Geräte; in „Zugang“ unten Hauptschlüssel verwalten und Berechtigung prüfen. Das Protokoll ist ein gewöhnliches Paneel unten in „Knoten“. Deutsche Texte sagen durchgehend Hauptschlüssel statt Root und Berechtigung statt Token (außer beim Release-Root der Updates). Befund (inzwischen nachgezogen, siehe unten): `ui/scripts/acceptance.ts` kannte noch die Arbeitsbereiche vor dem neuen Aufbau. Nachgezogen (2026-12-22, Wunsch des Nutzers „Admin-Programm mit Dashboards und QR-Tickets“): Die App merkt sich Verbindungen, die man von Hand aufbaut („Gerät verbinden“), und baut sie beim Start still wieder auf (`nodes.remembered` in den Einstellungen, ohne private Schlüssel); „Trennen“ vergisst sie. Ein neu angelegter Knoten, der nur auf diesem Computer lauscht, bekommt `mdns: false` wie beim LAN-Schalter. „QR-Ticket“ steht als Knopf in der Knoten-Ansicht und als Kachel in der Übersicht und zeigt den Verbindungscode des gewählten (sonst ersten lokalen) Knotens gleich mit QR-Code. Übersicht kompakt umgebaut (Skizze vom Nutzer bestätigt): Statuszeile mit „x von y Knoten erreichbar“ und Hinweisen, fünf kleine Kennzahlen, Netz-Graph und Verlauf „Verbindungen im Netz“ nebeneinander, Knotenliste je Zeile mit farbiger Auslastung (schlechtester Teil), „Als Nächstes“ mit Warnungen und den üblichen Aufgaben, darunter Ereignisse, ablaufende Berechtigungen und Hauptschlüssel. Knoten-Ansicht: Zustand im Kopf, kleinere Kacheln, Verlauf und Auslastung nebeneinander. Abnahme-Skript nachgezogen (2026-12-22): Es geht nur noch die Wege des neuen Aufbaus – Hauptschlüssel in „Zugang → Hauptschlüssel verwalten“; Knoten mit „Neu“ (startet mit Rust, für 127.0.0.1 schreibt die App `mdns: false`), TS und Go gestoppt und mit „Starten“ und ihrer Engine neu gestartet, die App verbindet sie selbst; Verwalten über die Abschnitte unter dem Knoten; Streams mit Dateien; QR-Ticket; je Knoten eine Gruppe „verwalten“ (Präfix `admin.`) und eine Einladung für diese App mit dieser Gruppe (TS auch `hello`), aus dem Dialog kopiert; „Gerät verbinden“ ohne Berechtigung abgewiesen, mit der Einladung verbunden (`admin.status` und `hello` ja, `admin.roots.*` 403); „Entziehen“ in „Zugang“, danach alles 403; Übersicht mit Graph, Knotenliste und Statuszeile. Ergebnis: 58 von 58 Schritten (pq und classic). Befunde dabei, alle behoben: (1) Lokale Verbindungen meldeten den Pipe-Namen statt der `node.json` als Ziel; laufende Knoten erschienen doppelt (Zeile „pipe“) und wurden beim Stoppen nicht getrennt; jetzt ist das Ziel der Pfad der `node.json`. (2) Wer nur eigene Methoden darf, konnte sich nicht verbinden, weil die App beim Verbinden `admin.status` liest; ein 403 dort lässt die Verbindung jetzt stehen und zeigt den Knoten als „keine Verwaltungsrechte“. (3) Die Einladung gab die Adressen eines gestarteten Knotens als `host:port` an das Ticket; jetzt als Multiaddr (`ticketAddrs`). (4) Berechtigungen als Text (`alt1…`, aus der Einladung) wurden als Dateiname gelesen; jetzt nimmt das Feld Text und Dateipfade, und eine Fehlermeldung zeigt nie die ganze Berechtigung. (5) „Diese App“ in der Einladung nahm immer die pq-Kennung; jetzt die zum Profil des Knotens. (6) „Neu“ setzte ein von Hand gewähltes Profil zurück, wenn die Vorschläge eines laufenden Knotens später kamen. (7) Ein gerade gestarteter Knoten nahm die erste Verbindung manchmal nicht an, und die App versuchte es nie wieder; jetzt bis zu fünf Versuche, nur der letzte Fehlschlag wird gemeldet. Übersicht mit Lastverteilung und Protokoll (Wunsch des Nutzers „Lastverteilung sehen, Logs wenn es gibt, Auslastung von GPU“): Ein Bereich „Lastverteilung“ zeigt je verbundenem Knoten CPU, GPU, GPU-Speicher, RAM, Netz und offene Aufrufe als farbige Balken (grün frei, gelb mittel, rot ausgelastet; eine Spalte nur, wenn ein Knoten den Wert meldet), daneben „Am besten geeignet gerade“: für eigene Methoden, die mehrere Knoten anbieten, der erste der Rangfolge, die auch ein verteilter Aufruf nimmt (SPEC 13.5), alle 5 s neu. GPU-Speicher (`vram` gegen `hw.vram`) ist ein eigener Teil der Auslastung und zählt dort, wo die GPU zählt. „Letzte Ereignisse“ wird breit und zeigt bis zu 20 Einträge, sobald es welche gibt, mit dem Weg zum ganzen Protokoll. Werte werden nur gezeigt, nie gespeichert (SPEC 14.2). Der Knopf „Jemanden einladen“ heißt jetzt „Gerät einladen“ (englisch „Invite a device“; Wunsch des Nutzers, der alte Name war ihm zu komisch); er gibt immer einem Gerät Rechte. Gruppen und Protokoll (2026-12-22, Wunsch des Nutzers: „wo kann man Gruppen … einstellen“, „Gruppen verwalten gefällt mir noch nicht … mit Code Completion“, „gibt es auch Logs für die UI? vielleicht extra Tab“): **Gruppen** sind ein eigener Abschnitt in Zugang statt eines kleinen Knopfs mit Dialog, mit der Wahl des Knotens oben (Vorgabe: der gewählte Knoten). Jede Gruppe ist eine Karte mit ihren Rechten als Chips (Bereiche wie `chat.*` farbig). Der Editor hat ein Feld **Rechte**: Beim Tippen schlägt es Methoden und Bereiche aller verbundenen Knoten vor (Treffer am Anfang zuerst, mit „Bereich · bekannte Methoden: n“), Enter oder Klick macht daraus einen Chip; frei getippte Namen gehen auch (`x.*` oder `x.` ist ein Bereich). Darunter „Schnell hinzufügen“ (eigene Methoden zuerst, dann `admin.*`, `node.*`) und wie viele der bekannten Methoden die Gruppe abdeckt; Namen werden geprüft (ohne Leerzeichen, nicht doppelt). Gespeichert wird wie bisher mit `admin.groups.set` (Methoden und Präfixe getrennt). Ein neuer Bereich **Protokoll** oben zeigt die Meldungen der App (Fehler, Warnungen, Verbinden und Trennen, auch leise Versuche beim Start, die sonst nicht als Hinweis kommen) und die Protokolle (`admin.log`) aller antwortenden Knoten in einer Liste, neueste zuerst, live: Filter nach Quelle, „nur Fehler“, „Warnungen“ (abgelehnte Aufrufe der Knoten zählen als Warnung) und Text, Kopieren (IDs verdeckt, wenn verdeckt), Leeren; ein Klick klappt einen Eintrag auf. Nichts wird gespeichert (SPEC 14.2); die App hält bis 500 eigene Einträge. Befund der Abnahme, behoben: Beim leisen Verbinden mit einem eben gestarteten Knoten (Go, classic) kam die Verbindung zustande, aber `$describe` scheiterte mit 502; die App meldete das als Fehler und versuchte es nicht wieder. Jetzt zählt das bei leisen Versuchen als fehlgeschlagene Verbindung: getrennt und neu versucht. Lastverteilung leer (Befund des Nutzers: „kommt immer: Kein verbundener Knoten meldet seine Auslastung“): Knoten melden die Last nur mit `"load": true` in `node.json` (Standard aus, SPEC 14.2), und die App legt Knoten ohne an. Die Übersicht nennt jetzt die Knoten auf diesem Computer ohne Last und hat je einen Knopf „Auslastung melden einschalten“: Er setzt `"load": true` und startet den Knoten neu, wenn die App ihn gestartet hat (`load` ist zur Laufzeit nicht änderbar); sonst gilt es ab dem nächsten Start. Die Abnahme schaltet es für einen Knoten ein und wartet auf die farbigen Werte; das Skript zählt Texte im Protokoll-Tab nicht als neue Meldungen. Abnahme: pq und classic, 62 Schritte. „Berechtigung prüfen“ neu (Wunsch des Nutzers: „ist auch noch nicht schön“): ein Feld zum Einfügen; ein Text `alt1…` wird gleich geprüft, ohne Frage nach dem Hauptschlüssel: die App probiert ihre eigenen, die aus dem Verlauf ihrer Berechtigungen und die, denen die verbundenen Knoten vertrauen (leise, `inspect(…, quiet)`); ein anderer nur auf Wunsch. Das Ergebnis in Klartext statt Datalog: ein Band „Gültig · noch …“, „Abgelaufen am …“ oder ein Problem mit dem ML-DSA-Siegel; **Für** (Symbol, Name, ID, Gerät oder Knoten), **Darf** (Methoden, Bereiche `x.*`, Gruppen als Chips), **Eingeschränkt** (je Block „nur …“, „bis …“, „nur auf …“, sonst der Code), **Unterschrieben von** (mit „dein Hauptschlüssel“), Größe. Gelesen wird der kanonische Datalog-Text der Blöcke (`token-view.ts`, auch die Form `method("a") or method($m), $m.starts_with("x.")` aus SPEC 8.6). Aktionen: „Einschränken“ mit demselben Feld wie bei Gruppen und Dauer 1/7/30/90 Tage, „Ganz widerrufen“ und den Widerruf an alle verbundenen Knoten geben; Datalog und Widerruf einzelner Blöcke unter „Details“. Gruppen speichert die App standardmäßig auf allen verbundenen Knoten („Auch auf den anderen N Knoten speichern“, weil eine Berechtigung nur den Namen der Gruppe trägt), dazu „Auf die anderen Knoten übertragen“ je Gruppe. Abnahme: pq und classic, 64 Schritte (neu: Prüfen der eigenen Einladung, Gruppe vom ersten Knoten auf den anderen). Gruppen netzweit (Frage des Nutzers: „warum ist denn eine Knotenauswahl bei Berechtigung?“): Die Auswahl des Knotens fällt weg. Zugang zeigt die Gruppen aller verbundenen eigenen Knoten als eine Liste (`mergeGroups`: je Name die Fassung, die die meisten Knoten haben); Speichern und Löschen gehen an alle Knoten, die `admin.groups.*` beantworten. Fehlt eine Gruppe auf einem Knoten oder ist sie dort anders, steht das auf der Karte („fehlt auf …“, „anders auf …“) mit „Überall gleich machen“. Eine Berechtigung gilt auf allen Knoten, die dem Hauptschlüssel vertrauen; pro Knoten gibt es nichts einzurichten außer dem Hauptschlüssel in `roots` (macht die App beim Anlegen) und den Gruppen (macht sie jetzt netzweit). Abnahme: pq und classic, 64 Schritte. Einladen mit sichtbarem Einstieg (Frage des Nutzers: „wo ist das Ticket, wo der Knoten ist?“): Der Dialog „Gerät einladen“ hat einen Schritt „4 · Verbindet sich mit“: der Knoten auf diesem Computer, dessen Adresse und App-Key in die Einladung kommen (Vorgabe: der gewählte, sonst der erste), mit seinen Adressen, wählbar, wenn es mehrere gibt. Lauscht er nur auf 127.0.0.1/::1, warnt der Dialog, dass ein anderes Gerät so nicht hinkommt, und nennt den Schalter „Auch für andere Geräte im lokalen Netz erreichbar“. Zum Ankreuzen stehen jetzt die Methoden aller verbundenen Knoten (die Berechtigung gilt auf allen). Abnahme: 64 Schritte, prüft Einstieg und Warnung. „QR-Ticket“ heißt jetzt **„Adresse teilen“** (Knopf in Knoten, Kachel in der Übersicht, Dialog, Abschnitt unter dem Knoten; Wunsch des Nutzers): Der Dialog sagt, dass der Code nur Adresse und Peer-ID enthält, keine Rechte, und dass ein neues Gerät dafür „Gerät einladen“ unter Zugang braucht. **Hilfe** (Wunsch des Nutzers: „Docs, Anleitungen in der UI“, „auch Screenshots“): ein neuer Bereich oben mit zehn kurzen Anleitungen Schritt für Schritt (Erstes Netz einrichten, Gerät einladen, Mit einer Einladung verbinden, Adresse teilen, Gruppen anlegen, Berechtigung prüfen, Rechte entziehen oder erneuern, Lastverteilung einschalten, Methode ausprobieren, Protokoll lesen) und „Begriffe“ (Knoten, Hauptschlüssel, Berechtigung, Gruppe, Peer-ID, App-Key, Adresse, Einladung, Profil); links Suche über alle Texte (ohne Groß/Klein und Akzente, Treffer im Titel zuerst), rechts Einleitung, Bild, nummerierte Schritte mit „Hingehen“ zum passenden Bereich, „Gut zu wissen“ und „Siehe auch“. Ein kleines „?“ öffnet die passende Anleitung: Lastverteilung, Gruppen, Wer darf was, Berechtigung prüfen, Gerät einladen und Adresse teilen (schließt den Dialog), Gerät verbinden; nicht im Assistenten, weil das Verlassen eine noch nicht gesicherte Passphrase verlöre. Texte deutsch und englisch in `texts.ts` (`help.<id>.*`), Aufbau in `services/help.ts`, ein Test prüft, dass jede Anleitung alle Texte hat. Die Bilder nimmt die Abnahme auf (`ACCEPTANCE_HELP_SHOTS=1`, nur pq, Meldungen ausgeblendet, IDs verdeckt) und legt sie in `ui/public/help/`; sie werden nicht eingecheckt (keine Bilder im Repository), der nächste Build nimmt sie mit, fehlt eins, bleibt die Stelle leer. Befunde dabei: (1) „Meine Knoten“ zeigte einen Knoten doppelt, wenn die App ihn hier und über das Netz erreichte (Frage des Nutzers „warum werden die Knoten doppelt angezeigt“), und einen neu gestarteten Knoten zusätzlich mit seinem alten, gestoppten Lauf. Jetzt eine Zeile je Knoten (gleiche `node.json` oder gleiche Peer-ID; die Verbindung hier hat Vorrang), in der Zeile „auf diesem Computer“ und „über das Netz“ zum Umschalten (die beiden haben andere Rechte: hier volle Verwaltung, über das Netz die Berechtigung der App), „×“ trennt und vergisst den Weg über das Netz; vom selben Knoten zählt nur der neueste Lauf. (2) Methoden ließen sich scheinbar nicht ausprobieren (Frage des Nutzers): Das Formular stand ganz unten in der Mitte, unter Kacheln und Verlauf. Jetzt steht die gewählte Methode direkt unter dem Kopf des Knotens, rollt ins Bild und schließt mit „×“; ohne Methoden sagt die Mitte, warum (keine Rechte über das Netz oder noch beim Lesen). (3) „Ganzes Protokoll“ in der Übersicht führt jetzt in den Bereich Protokoll. (4) „Als Nächstes“ zeigte die ganze Adresse (`alg1…`) eines nicht antwortenden Knotens; jetzt gekürzt und verdeckt, wenn IDs verdeckt sind. (5) Das Abnahme-Skript wartet beim ersten Zugriff, bis die Seite einen `body` hat. Offen: Fehlermeldungen beim Verbinden („Verbinden fehlgeschlagen“) nennen das Ziel noch ganz. Abnahme: pq und classic, 66 Schritte (neu: Hilfe mit „?“, Suche und „Hingehen“, keine doppelten Zeilen in Meine Knoten).

Idee für später (2026-12-21, ohne Zeitplan, erst ansehen, wenn gewünscht): `alligator update [--check]` aktualisiert den Befehl selbst über dieselben signierten Updates wie die App (11.5, `release sign` mit einem Ziel für die CLI, Vertrauensanker eingebettet); unter Windows die laufende Datei erst umbenennen; nie ungefragt im Hintergrund; bei Installation über `cargo install` nur Hinweis. Dazu passend `alligator install <teil>@<version>` (sich selbst, App, Go-Knoten-Datei für `--engine go`, jede Datei gegen den Release-Root geprüft); für `--engine node` die Node.js-Version prüfen (ab 24) und auf fnm/nvm/Volta verweisen oder Node.js von nodejs.org laden, geprüft mit den signierten Prüfsummen des Node-Teams. Go- und Rust-Knoten werden als fertige, signierte Programmdateien je Plattform ausgeliefert, ohne Toolchain beim Nutzer; der Rust-Knoten steckt in `alligator` selbst, separat kommt nur die Go-Datei `alligator-node`; `alligator run` prüft die Node.js-Version und nennt bei einer zu alten den Befehl zum Aktualisieren. Ebenso liest `alligator run --engine go` die Version von `alligator-node` und meldet, wenn sie zu alt ist oder nicht zum Befehl passt; `alligator install go@<version>` lädt dann die passende signierte Datei.

Entschieden für die Veröffentlichung (2026-12-21, ohne Zeitplan): **eine Rust-CLI, viele Installationswege**: `cargo install`, npm-Paket mit fertigen Programmdateien je Plattform (`npx`/`npm i -g`), winget, Homebrew, GitHub-Releases mit signierten Dateien. Keine CLI je Sprache; die Sprachen bleiben über `alligator run --engine rust|node|go` erreichbar.

---

## 68. Phase 4c: Einladungen – Plan (eingeplant in SPEC A.2, Skizze in 10.7)

Wunsch des Nutzers (2026-12-21): Leute einfach einladen, die danach einen bestimmten Dienst
benutzen dürfen, z. B. lädt der Messenger auf dem Handy von Person 1 Person 2 ein. So
einfach wie ein Link oder QR-Code, aber sicher, im Profil `pq` auch gegen Quantencomputer.
Dieser Abschnitt plant 4c im Detail und ersetzt die Skizze in 10.7 dort, wo er abweicht
(Befunde in EL3, EL9, EL16). Die SPEC ändert sich erst mit den Schritten.

### 68.1 Ziele

- **Ein Schritt für beide**: Person 1 tippt „Einladen“, wählt den Dienst (eine Gruppe) und
  zeigt einen QR-Code oder schickt einen Link. Person 2 scannt bzw. öffnet ihn; danach darf
  ihr Knoten genau die Methoden dieser Gruppe beim Knoten von Person 1 aufrufen. Niemand
  tippt Peer-IDs, Root-IDs oder Tokens ab.
- **Kein Haupt-Root nötig**: Der Haupt-Root bleibt offline (1, 11.3). Aussteller ist ein
  eigener **Einladungs-Root** im einladenden Knoten, der nur einen festen Bereich vergeben
  darf (Gruppen, nie `admin.*`).
- **Klein genug für einen QR-Code**: höchstens 300 Zeichen (QR Version 10, Fehlerkorrektur
  M, Alphanumerik-Modus). Das große Token (im Profil `pq` knapp 9 000 Zeichen, 11.2) kommt
  erst über die Verbindung.
- **Sicher ohne Vertrauen in den Übertragungsweg für alles außer dem Code**: Die Einladung
  enthält nur öffentliche Angaben und einen geheimen Einmal-Code. Wer den Code nicht hat,
  kann nichts einlösen; wer ihn abfängt, hat ein kurzes Zeitfenster, eine einzige Nutzung,
  und der Einladende sieht, wer eingelöst hat.
- **Gleich in TS, Go und Rust**, gemeinsame Testvektoren, Befehl `alligator invite …` und
  Dialoge in der App.
- **Hinter NAT** (darum nach Phase 4b): Der Einladende ist oft ein Handy oder Laptop
  hinter NAT; die Einladung nennt dann sein Relay (13.3).

Nicht in 4c: Einladungen ohne laufenden Einladenden (Briefkasten bei einem Dritten),
Delegation über Third-Party-Blöcke (8.6, erst mit Datalog v3.2), die eigene DHT (Phase 4d;
die Mainline-DHT ist seit 4d.8 ein eigener Schalter, standardmäßig aus; pkarr nur mit eigenen Relays), Apps für Handys.

### 68.2 Bedrohungen

| Bedrohung | Gegenmaßnahme | Rest |
|---|---|---|
| **Abgefangener Link oder QR** (Blick über die Schulter, Foto, mitgelesener Chat, Vorschau eines Messengers, Verlauf) | Code einmalig (EL5), kurze Frist (Standard 24 h, EL5), Einlösen nur über die verschlüsselte Verbindung (EL9); der Einladende sieht jede Einlösung mit Peer-ID und kann widerrufen (EL18); optional bestätigt er jede Einlösung mit Vergleichszahl (EL14). Löst der Angreifer zuerst ein, scheitert die echte Person mit `403` und meldet sich. Das Geheimnis steht nie in einem Teil der URL, den ein Webserver sieht (EL8). | Ohne Bestätigung gewinnt, wer zuerst einlöst. Wer Link **und** Zeitvorsprung hat, bekommt bis zum Widerruf die Rechte der Gruppe. |
| **Weitergabe** der Einladung durch die eingeladene Person | Einmalig; Bestätigung mit Vergleichszahl; Einladungen mit mehreren Nutzungen nur ausdrücklich (`uses`, höchstens 100) | Mehrfach-Einladungen sind bewusst weitergebbar. |
| **Weitergabe des Tokens** | Das Token ist an die Peer-ID des Einlösenden gebunden (`holder`, 8.5); ohne dessen privaten Schlüssel nützt es nichts. | Wer das ganze Gerät (Seed) weitergibt, gibt alles weiter. |
| **Wiederverwendung, Replay** | Zähler der Nutzungen wird atomar vor dem Ausstellen gesenkt; der Code liegt beim Einladenden nur als Hash (EL5); ein mitgeschnittener Aufruf ist durch Noise geschützt und an die Verbindung gebunden. Erneutes Einlösen **derselben** Peer-ID gibt dasselbe Token zurück (EL10, für abgebrochene Verbindungen). | – |
| **Erraten des Codes** | 16 Byte Zufall (128 Bit); Prüfung nur online beim Einladenden, gebremst pro IP bzw. Relay (EL11). Auch gegen Grover reicht das: es gibt keinen Offline-Test. | Liest jemand die Dateien des Einladenden, kann er die Hashes offline angreifen; bei 128 Bit und kurzer Frist aussichtslos. |
| **Ablauf** | Einladung mit Frist (`expires`, in der Einladung und beim Einladenden gespeichert; maßgeblich ist der Einladende); das ausgestellte Token mit eigener Frist (Standard 90 Tage, 8.3) und Erneuerung (EL17). | Uhren nach 9.5. |
| **Widerruf** | Offene Einladung löschen; eingelöste über Widerrufe des Einladungs-Roots (8.8, im Profil `pq` mit beiden Signaturen); den ganzen Einladungs-Root entfernt man aus `roots` der anderen Knoten (EL18). | Ein Knoten, der Widerrufe zurückhält, wirkt bis zum Ablauf (8.8). |
| **Gestohlenes Gerät des Einladenden** | Der Einladungs-Root darf nur seinen Bereich vergeben, nie `admin.*` (EL3); seine Tokens gelten standardmäßig nur beim einladenden Knoten (EL13). Ein Root je Gerät (EL23); „Gerät verloren“ auf einem anderen eigenen Gerät entfernt den Root, widerruft und meldet es den Kontakten (EL25). | Bis jemand den Verlust bemerkt, kann der Dieb Tokens im Bereich ausstellen; danach höchstens noch falsche Verlustmeldungen (EL25). |
| **Falscher Einladender (MITM beim ersten Kontakt)** | Die Peer-ID in der Einladung bindet im Profil `pq` auch den ML-KEM-Schlüssel (Hash, 1); B prüft den geholten Schlüssel dagegen (4.1). Ein Angreifer müsste X25519 **und** ML-KEM-768 brechen. | Wer den QR-Code vor dem Anzeigen austauscht, lädt selbst ein; dagegen hilft nur die Vergleichszahl. |
| **„Jetzt aufzeichnen, später entschlüsseln“** | Der Code geht nie in HELLO_I (nur klassisch verschlüsselt, 1.1), sondern erst in einer Transport-Nachricht mit den hybriden Schlüsseln (4.1); Token mit ML-DSA-65-Siegel (8.11). | Ein Quantencomputer könnte aufgezeichnete Handshakes später B zuordnen (1.1), nicht den Inhalt lesen. |
| **Überlastung des Einladenden** | `$invite` vor der Zulassung erlaubt, aber nur mit kleinen Argumenten, Bremsen pro IP, Relay und Knoten; ML-DSA-Signatur erst nach gültigem Code (EL11). | – |
| **Datenschutz** | Die Einladung verrät Peer-ID und Adressen des Einladenden; Peer-IDs der Eingeladenen und eine Notiz liegen nur lokal (EL19). | Ein abgefangener Link zeigt, wo der Einladende zu erreichen ist (ein Seed pro Netz, 1). |

### 68.3 Festlegungen (Präfix EL)

| Nr. | Thema | Festlegung |
|---|---|---|
| EL1 | Rollen | **A** lädt ein (Knoten von Person 1, läuft beim Einlösen und ist erreichbar, direkt oder über ein Relay), **B** wird eingeladen. A stellt das Token selbst aus; ein Admin oder Haupt-Root wird nicht gebraucht. B braucht dasselbe Profil und denselben `appKey` wie A (Prologue, 4). |
| EL2 | Einladungs-Root | Jeder Knoten mit Einladungen hat einen eigenen Root, **nicht** den eigenen Schlüssel (der ist implizit Root mit allen Rechten, 8.1). Seed zufällig, Datei `invites/root.seed` neben `node.json` (64 Hex-Zeichen, `0600`, nie überschreiben, wie die Seed-Datei in 11.4); daraus Ed25519 und im Profil `pq` ML-DSA-65 wie in 8.1 (`ξ = HKDF(seed, "alligator/2 mldsa")`), Root-ID nach 8.11 bzw. 34 Byte im Profil `classic`. Angelegt beim ersten Start mit `invite`. Der Knoten vertraut ihm implizit, aber nur im Bereich aus EL4. Weil er online liegt, signiert der Knoten Tokens, Siegel und Widerrufe selbst. |
| EL3 | Bereich eines Roots (**Befund** zu 10.7) | 10.7 wollte den Bereich in `access.datalog`; die Datei kennt aber nur Gruppe → Methoden (8.4), und Vertrauen gehört zu `roots` in `node.json` mit dem Übernahme-Schutz (11.1). Neu: Ein Eintrag in `roots` ist entweder die Root-ID (wie bisher, volle Rechte) oder ein Objekt `{"id": root-id, "groups": [1*16 name]}`. Für Tokens eines Roots mit `groups` gelten nur die beiden Gruppen-Policies aus 8.5, ergänzt um `allowed_group($g)` (der Authorizer setzt je Gruppe aus `groups` ein Fact); `right` und `right_prefix` aus solchen Tokens gewähren nichts; Methoden, die mit `admin.` beginnen, erlaubt so ein Token **nie**, auch wenn `access.datalog` die Gruppe dorthin abbildet. `admin.roots.add` bekommt ein optionales drittes Argument `groups`; `admin.roots.ls` liefert Objekte für Roots mit Bereich. Zulassung (8.10) wie bisher. Vektoren in `authorizer.json` und `config.json`. |
| EL4 | Konfiguration | Neuer Schlüssel `invite` in `node.json`: Standard `null` (aus, 14.2). Sonst `{"groups": [1*16 name], "confirm": false}`: welche Gruppen Einladungen vergeben dürfen (Bereich des eigenen Einladungs-Roots, EL3) und ob jede Einlösung bestätigt werden muss (EL14, Standard für alle Einladungen dieses Knotens). Fehler wie in 11.4 (`invite.groups[i]` `format`, `duplicate`; leere Liste `range`). Nur in `admin.config.get`, nicht in `.set`: der Bereich entscheidet über Rechte. |
| EL5 | Einladung erstellen | Eingaben: `groups` (1–4, jede in `invite.groups`, sonst `400` `args[0].groups[i]: scope`), `uses` (Standard 1, 1–100), `expiresS` (Standard 86 400, 60 s bis 30 Tage), `validS` (Frist des Tokens, Standard 90 Tage, 1 h bis 90 Tage), `confirm` (Standard aus `invite.confirm`), `mutual` (EL15), `net` (EL6), `label` (Notiz bis 64 Byte UTF-8, nur lokal, EL19), `anywhere` (EL13), `device` (EL23). Der Knoten zieht 16 Byte Code aus dem CSPRNG und speichert **nur** `code-hash = BLAKE2s-256(key = code, "alligator/2 invite")`; `id` = die ersten 8 Byte davon als 16 Hex-Zeichen (für Listen und das Audit-Log). Der Code ist danach nicht mehr abrufbar: verloren heißt neu einladen. Datensatz in `invites/<id>` (CBOR, temporäre Datei und Umbenennen wie 11.4). |
| EL6 | Format | `invite-text = "ali1" ‖ base32(CBOR invite-payload)` mit `invite-payload = [ticket-payload ohne static-ek, code: bstr .size 16, expires: uint, flags: uint, ? net: tstr]`; base32, Groß-/Kleinschreibung und Leerraum wie beim Ticket (2). **Strenge Form** (MUSS): deterministisches CBOR (neu codiert byte-gleich), Ticket nach den Regeln aus 2 und **ohne** `static-ek` (die Peer-ID bindet ihn schon, 4.1), `expires` ≤ 2^53−1, `net` 1–256 Byte wie `appKey` (11.4), höchstens 1024 Byte CBOR. `flags`: Bit 0 `confirm` (B zeigt „wartet auf Bestätigung“ und die Vergleichszahl), Bit 1 `mutual`, Bit 2 `device` (eigenes Gerät, EL23); unbekannte Bits werden ignoriert. `net` (der `appKey`) nur, wenn der Einladende es wählt (Befehl und App für „Gerät ins eigene Netz“; eine Anwendung mit festem `appKey` lässt es weg). Das Profil folgt aus der Länge der Peer-ID. |
| EL7 | Größe und Adressen | Werkzeuge und Bibliotheken MÜSSEN Einladungen mit höchstens 300 Zeichen erzeugen. Adressen in dieser Reihenfolge, solange es passt: bei Erreichbarkeit `private`/`unknown` (13.2) zuerst eine Relay-Adresse mit gehaltener Reservierung, dann öffentliche direkte Adressen, sonst keine (B findet A dann über mDNS, pkarr oder `$lookup` beim Relay, 2). Größen im Profil `pq`: nur Peer-ID und Code etwa 160 Zeichen, mit einer IPv4-Adresse etwa 175 (QR Version 7), mit einer Relay-Adresse etwa 290 (Version 10); im Profil `classic` mit Relay etwa 180. Ein `net`, das nicht mehr passt, ist ein Fehler, keine stille Kürzung. QR wie beim Ticket: Großbuchstaben im Alphanumerik-Modus (`ALI1…`), Fehlerkorrektur M. |
| EL8 | Link | Als Link setzt eine Anwendung ein eigenes Präfix vor den Text, z. B. `meinchat://invite/ali1…`. Das Geheimnis DARF nie im Pfad oder in der Abfrage einer `https://`-URL stehen, nur im Fragment nach `#` (das sendet kein Browser an den Server). Befehl und App nutzen `alligator://invite/ali1…` (in QR-Codes als Byte-Segment für das Präfix und Alphanumerik-Segment für `ALI1…`). Jedes Lesen nimmt auch den bloßen Text. |
| EL9 | Einlösen (**Befund** zu 10.7) | 10.7 nannte `invite.redeem`. Zwei Gründe dagegen: Namen ohne `admin.`/`node.` gehören Anwendungen (N1), und vor der Zulassung kann B das Manifest nicht laden (8.10, 7.1), kennt also keine Methoden-ID. Darum eine **Protokoll-Methode `$invite`** mit der letzten reservierten ID **7**: kind 0, Argumente `[code: bstr .size 16, ? back: token-result]`, Ergebnis `[root-id, token-result, ? devices: [* peer-id]]` (`devices` nach EL23; `token-result` wie bei `$token`, 8.11: im Profil `pq` mit Siegel und `root-pq-key`). Berechtigung „immer“, auch vor der Zulassung (wie `$token` und `$present`), aber nur über das Netz und nur bei Knoten mit `invite`; sonst `404`. Der Code geht nie ins HELLO. **Entschieden 2026-12-21**: `$invite` bekommt die ID 7 (statt einer Methoden-ID in der Einladung): Was vor der Zulassung gehen muss, hat wie `$token` und `$present` eine feste Nummer, die Regel steht an einer Stelle im Protokoll, und die Einladung hängt an keiner Nummer, die A neu vergeben könnte. Damit sind die IDs 0–7 belegt; weitere Protokoll-Methoden bekommen Nummern aus EL22. |
| EL10 | Prüfung beim Einlösen | Reihenfolge: Argumente (`400`), Bremse (EL11, `429`), Code-Hash nachschlagen (konstante Zeit), Frist, Nutzungen, ggf. Bestätigung (EL14), dann ausstellen. Unbekannt, abgelaufen, aufgebraucht und abgelehnt geben **alle** `ERROR 403` mit dem Text `invite` (kein Orakel; der Grund steht nur im Audit-Log). Ausnahme: Löst dieselbe Peer-ID dieselbe Einladung erneut ein, solange der Datensatz besteht, bekommt sie dasselbe Token ohne neue Nutzung (abgebrochene Verbindung). Zwei gleichzeitige Einlösungen einer Einladung mit `uses: 1`: genau eine gewinnt. |
| EL11 | Bremsen | Pro IPv4-Adresse bzw. IPv6-/64 höchstens 5 gescheiterte `$invite` in 10 min, danach `429` bis zum Ende des Fensters; Verbindungen über ein Relay (ohne IP, R8) zählen gemeinsam pro Relay-Peer-ID; über den lokalen Transport gibt es kein `$invite`. Im Knoten höchstens 4 Einlösungen zugleich und 60 Versuche pro Minute (`429`). Argumente über 32 Byte ohne `back` bzw. über 12 KB mit `back` (Token, Siegel und `root-pq-key` im Profil `pq`) sind `400`. Grenzen in 9.2 und `limits` (Namen beim Umsetzen). |
| EL12 | Zulassung | Solange ein `$invite` von B läuft, ruht die Frist der Zulassung (8.10), höchstens 120 s (Bestätigung durch einen Menschen). Nach Erfolg gilt das neue Token sofort als von B vorgelegt (8.7): B ist zugelassen und kann ohne `$present` und ohne neue Verbindung aufrufen; künftige Verbindungen legen es im HELLO vor. Scheitert `$invite`, läuft die Frist weiter. |
| EL13 | Inhalt des Tokens | Authority-Block: `holder(hex:<Peer-ID von B aus dem Handshake>)`, je Gruppe `group("…")`, Ablauf `check if time($t), $t < …` (`validS`), und standardmäßig `check if node(hex:<Peer-ID von A>)`, damit das Token nur beim einladenden Knoten gilt. Mit `anywhere` fehlt dieser Check, dann gilt das Token bei jedem Knoten, der den Einladungs-Root mit passendem Bereich kennt (z. B. weitere Server eines Admins). Keine Namen, keine Notiz (8.3). Vorprüfung nach dem Ausstellen (8.2), Siegel im Profil `pq` (8.11). |
| EL14 | Bestätigung und Vergleichszahl | Mit `confirm` wartet `$invite`, bis der Mensch bei A zustimmt (höchstens 120 s, sonst `403`). A zeigt Notiz, Peer-ID von B und eine **Vergleichszahl**: `sas = uint32be(BLAKE2s-256(key = code, "alligator/2 invite sas" ‖ peer-id-A ‖ peer-id-B)[0..4]) mod 1 000 000`, sechs Ziffern als `123 456`. B berechnet sie aus Einladung und eigener Peer-ID und zeigt sie während des Wartens. Stimmen die Zahlen nicht (ein anderer löst gerade ein), lehnt A ab. Auch ohne `confirm` zeigen beide Seiten die Zahl nach der Einlösung (Liste in EL18). Vektoren in `invite.json`. |
| EL15 | Gegeneinladung (`mutual`) | Für Messenger: Beide sollen einander aufrufen dürfen. Mit Bit `mutual` stellt B vor dem Aufruf mit seinem eigenen Einladungs-Root ein Token für die Peer-ID von A aus (Gruppen aus seinem `invite.groups`, die die Anwendung wählt, Frist wie bei sich) und gibt es als `back` mit. A prüft es wie `admin.tokens.put` (EL16) und legt es in `held/`. Ohne Bit `mutual` ignoriert A `back`. Hat B kein `invite`, fehlt `back`; A bekommt dann keine Rechte bei B. |
| EL16 | Speichern bei B (**Befund**) | `admin.tokens.put` verlangt einen bekannten Root (11.1); B vertraut dem Einladungs-Root von A aber nicht (er soll bei B nichts erlauben). Darum liefert `$invite` die `root-id` mit, und B prüft selbst: Vorprüfung (8.2), Ed25519-Signatur mit dem Schlüssel aus der Root-ID, im Profil `pq` `root-pq-key` gegen den Hash und das Siegel, `holder` = eigene Peer-ID. Dann legt B es in `held/` (11.4) mit einer Begleitdatei `held/<token-ref>.root` (Root-ID), und `admin.tokens.put` nimmt künftig ebenso ein Token eines fremden Roots, wenn die Root-ID mitkommt (`[token-text, ? root-id]`). Der Authorizer von B lernt dadurch keinen Root. |
| EL17 | Erneuern | `node.invite.renew` (ID 66, kind 0, `[]` → `[root-id, token-result, ? devices]`) für jeden zugelassenen Peer ohne eigenes Recht (wie N2), aber nur bei Knoten mit `invite`. A antwortet nur, wenn der Aufrufer ein gültiges, nicht widerrufenes Token seines Einladungs-Roots hält, das A bei einer noch bestehenden Einlösung ausgestellt hat, und höchstens ein Drittel der Frist übrig ist; sonst `403`. Das neue Token hat dieselben Gruppen und Checks und eine neue Frist; das alte bleibt bis zu seinem Ablauf (beide stehen im Datensatz, ein Widerruf trifft beide). B erneuert von selbst, wenn er mit A verbunden ist; höchstens einmal pro Stunde je Token. Ist A nicht erreichbar, erneuert ein anderes eigenes Gerät von Person 1 (EL24). |
| EL18 | Widerruf und Übersicht | Offene Einladung: `admin.invites.remove` löscht den Datensatz (kein Widerruf nötig, es gibt noch kein Token). Eingelöste: `admin.invites.revoke [id, ? peer-id]` signiert mit dem Einladungs-Root Widerrufseinträge (8.8; `seq` aus `revocations/<root-id>`, `until` = Ablauf des Tokens) für alle Tokens dieser Einlösung(en), übernimmt sie sofort und gibt sie über `$revocations` weiter; danach wird die Einlösung aus dem Datensatz gelöscht. Den ganzen Einladungs-Root entfernt ein Admin mit `admin.roots.remove` bei den anderen Knoten; ein neuer Einladungs-Root entsteht durch Löschen von `invites/root.seed` (offene Frage 1). `admin.invites.ls` zeigt je Einladung `id`, Gruppen, übrige Nutzungen, Frist, Notiz, Flags und die Einlösungen (Peer-ID, Zeit, Ablauf, Vergleichszahl), nie den Code. |
| EL19 | Audit und Datenschutz | Neue Art `invite` im Audit-Log (9.3): `detail` = Grund (`ok`, `unknown`, `expired`, `used`, `declined`, `rate`) und bei bekannter Einladung ` <id>`; `peer` ja, `ip` nein; nie der Code. Datensätze in `invites/` enthalten Peer-IDs und die Notiz (die eine Person nennen kann): sie gehören zu Auskunft und Löschung (14.4, `admin.privacy.*`) und werden gelöscht, sobald die Einladung abgelaufen oder aufgebraucht ist und alle ihre Tokens abgelaufen oder widerrufen sind. |
| EL20 | Profil `pq` zusammen | Gegen Quantencomputer schützen: Peer-ID mit ML-KEM-Hash in der Einladung und Prüfung des geholten Schlüssels (1, 4.1; erster Kontakt mit Abruf, etwa 9,6 KB Handshake, 4.1), Code nur in Transport-Nachrichten mit hybriden Schlüsseln (EL9), hybrider Einladungs-Root mit ML-DSA-65-Siegel auf jedem Token (8.11) und Widerrufen mit zwei Signaturen (8.8), Gegeneinladung ebenso. Klassisch bleiben nur Adress-Records (DoS, 8.11) und die Zuordnung von HELLO_I (1.1). |
| EL21 | Admin-API und IDs | `admin.invites.ls` (67, kind 0), `.create` (68, `[struct]` → `{"id", "text", "expires"}`), `.remove` (69), `.revoke` (70), `.pending` (71, kind 2, `[live: bool]`: wartende Einlösungen mit Vergleichszahl), `.confirm` (72, `[id, peer-id, bool]`), `.accept` (73, `[invite-text, ? back-groups]`: der laufende Knoten wählt A mit eigener Identität und eigenen Tokens wie D4 und löst ein), `.root` (74, `[]` → `[root-id, ? root-pq-key]` zum Eintragen bei anderen Knoten). Rechte wie bei jeder Admin-Methode (11.1); `invite.groups` ändert nur `node.json` (Übernahme-Schutz). Schemas in `schema.json`. Für eigene Geräte dazu `node.devices.revoke` (75), `node.devices.lost` (76), `node.invite.gone` (77), `admin.invites.lost` (78) und `admin.invites.devices` (79, `[]` → eigene Geräte mit Peer-ID, Root-ID, verloren ja/nein) (EL23–EL25). |
| EL22 | Nummern für spätere Protokoll-Methoden (entschieden 2026-12-21) | Weil `$invite` die letzte reservierte ID 7 belegt, gehören die IDs **2^20 bis 2^21 − 1** (1 048 576 bis 2 097 151) ebenfalls dem Protokoll. Ein Knoten DARF sie im Manifest nicht vergeben; ein Manifest mit so einer ID ist ungültig (7, wie die anderen Regeln für Manifeste) und ein Aufruf einer solchen ID ohne definierte Methode `ERROR 404` (wie 7.1). Die nächste Protokoll-Methode bekommt 2^20. Eine ID dort kostet im Aufruf 5 statt 1 Byte, das ist für seltene Aufrufe egal. Heute vergibt keine Implementierung so große IDs, darum bricht die Regel keinen bestehenden Knoten. Mit 4c.4 in SPEC 7 und 7.1 und als Fälle in `manifest.json`. |
| EL23 | Eigene Geräte, ein Root je Gerät (entschieden 2026-12-21) | Hat Person 1 mehrere Geräte (Handy H, Laptop L), behält **jedes seinen eigenen Einladungs-Root**; Seeds werden nie kopiert. Grund: Ein gestohlenes Gerät trifft nur seinen Root und nur die, die es eingeladen hat. Ein eigenes Gerät lädt man mit `device` ein (Flag-Bit 2; setzt `mutual` und `net`). Beim Einlösen tauschen beide ihre Einladungs-Roots: A trägt die Root-ID aus `back`, B die aus dem Ergebnis in `roots` ein, mit dem Bereich `invite.groups` des eintragenden Geräts (EL3), und beide merken sich das andere als eigenes Gerät in `invites/devices` (Peer-ID, Root-ID). Damit gilt ein Token eines eigenen Geräts mit `anywhere` genau auf den eigenen Geräten; sobald es eigene Geräte gibt, ist `anywhere` der Standard für neue Einladungen. `$invite` und `node.invite.renew` liefern in `devices` die Peer-IDs der übrigen eigenen Geräte (ohne verlorene), damit Kontakte sie erreichen und ihre Meldungen annehmen (EL25). Ein Root kommt auf diesem Weg nur mit dem Bit `device`, das der Mensch beim Erstellen setzt, und nur beim Einlösen in `roots`; sonst bleibt der Übernahme-Schutz (11.1). |
| EL24 | Erneuern durch ein anderes eigenes Gerät (entschieden 2026-12-21) | Ist H weg oder nicht erreichbar, erneuert L: `node.invite.renew` bei L gilt auch für ein Token vom Einladungs-Root eines eigenen Geräts, das nicht als verloren markiert ist, mit denselben Regeln wie EL17 (gültig, nicht widerrufen, letztes Drittel). L stellt das neue Token mit **seinem** Root aus (den Schlüssel von H hat er nicht), mit denselben Gruppen und `anywhere`, und legt einen eigenen Datensatz an. Ein Widerruf eines Kontakts auf einem eigenen Gerät gilt für alle: Das Gerät ruft bei jedem erreichbaren eigenen Gerät `node.devices.revoke [peer-id]` (ID 75, nur für eigene Geräte, sonst `403`) auf, das alle eigenen Tokens dieses Peers widerruft (EL18); nicht erreichbare bekommen es beim nächsten Kontakt (Liste offener Widerrufe in `invites/devices`). B fragt beim Erneuern zuerst das ausstellende Gerät, dann die übrigen aus `devices`. |
| EL25 | Gerät verloren (entschieden 2026-12-21) | Auf einem anderen eigenen Gerät (App, Befehl, `admin.invites.lost [peer-id]`, ID 78): (1) Root des verlorenen Geräts aus `roots` entfernen und es in `invites/devices` als verloren markieren, sofort; (2) dasselbe bei jedem erreichbaren eigenen Gerät mit `node.devices.lost [peer-id]` (ID 76, nur von eigenen, nicht verlorenen Geräten, sonst `403`), nicht erreichbare beim nächsten Kontakt; (3) eigene Tokens für das verlorene Gerät widerrufen (EL18); (4) jedem Kontakt, der von einem eigenen Gerät eingeladen wurde oder ein Gegen-Token gab, `node.invite.gone [peer-id]` (ID 77) schicken. Ein Kontakt nimmt die Meldung nur von einem Peer an, der für ihn zu denselben eigenen Geräten gehört (`devices` aus EL23) und nicht selbst als verloren gemeldet ist (sonst `403`); dann widerruft er seine Tokens für das verlorene Gerät (mit seinem Einladungs-Root, EL18), streicht es aus der Liste und antwortet `null`. Ein als verloren gemeldetes Gerät kann danach niemanden mehr als verloren melden. Rest: Ein Dieb, der zuerst meldet, kann ein echtes Gerät aussperren (DoS, keine Rechte; offene Frage 7). Bis jemand den Verlust bemerkt, bleibt die Frist von 90 Tagen die Grenze. |

### 68.4 Ablauf

```
A (Person 1, z. B. hinter NAT mit Relay R)            B (Person 2)
1. erstellen: Gruppe "chat", 1 Nutzung, 24 h
   Code ← Zufall, speichert nur code-hash
   Einladung = ali1[Ticket(A, R-Adresse), Code, Frist, Flags]
2. zeigen ── QR / Link ─────────────────────────────▶ scannen, streng prüfen (EL6),
                                                       Frist grob prüfen (±5 min)
3.                     ◀── Verbindung (direkt oder über R) ── wählt A per Peer-ID;
                                                       pq: holt ek-A, prüft gegen den Hash,
                                                       baut neu auf und sendet static-ek-B
4.                     ◀── CALL $invite [Code, ? back] ──  erste Transport-Nachricht
   nicht zugelassen, aber $invite erlaubt (EL9);
   Frist ruht (EL12); Bremse, Hash, Frist, Nutzung;
   bei confirm: Mensch vergleicht die Zahl (EL14)
5. Token ausstellen: holder = B aus dem Handshake,
   group("chat"), node(A), Ablauf, pq: Siegel;
   Nutzung −1, Einlösung im Datensatz; B zugelassen
                       ── DONE [root-id, token-result] ──▶ prüft (EL16), legt nach held/
6.                     ◀── CALL chat.send … ──────────  sofort erlaubt (Gruppe "chat" bei A)
7. später: B erneuert mit node.invite.renew (EL17); A widerruft mit admin.invites.revoke (EL18)
```

- **Übertragen**: QR auf dem Bildschirm von A (Countdown bis zur Frist), Link zum
  Kopieren oder Teilen, Text `ali1…`. Wer den Link über einen Chat schickt, sollte
  `confirm` einschalten; die App schlägt es dann vor.
- **Einmal-Code und Gültigkeit**: Der Code gilt für `uses` Einlösungen und bis `expires`;
  das Token gilt `validS` und wird erneuert. Endet die Einladung ungenutzt, löscht A den
  Datensatz.
- **Bindung an den Schlüssel von B**: A nimmt die Peer-ID nicht aus den Argumenten,
  sondern aus dem Noise-Handshake (im Profil `pq` mit ML-KEM authentisiert, 4.1). Ein
  Angreifer, der den Aufruf weiterreicht, bekäme ein Token für B, das ihm nichts nützt.

### 68.5 Bezug zu Tickets

Die Einladung **ist** ein Ticket (2) plus Code, Frist und Flags: dieselbe strenge Form,
dieselben Adressen, dieselbe Peer-ID. Ohne `static-ek`, weil der Hash in der Peer-ID den
Schlüssel bindet und der QR-Code sonst Version 31 bräuchte. Das Präfix `ali1` (statt
`alg1`) zeigt jedem Leser, dass ein Geheimnis darin steht: Werkzeuge zeigen Einladungen
verdeckt (11, „Geheimes zeigt ein Werkzeug verdeckt“), Tickets nicht unbedingt. Ein
Ticket-Leser lehnt `ali1` ab, ein Einladungs-Leser `alg1`. Gemeinsamer Code: Ticket
lesen und schreiben aus Schritt 4.4 wird wiederverwendet.

### 68.6 Befehl `alligator` und App

**Befehl** (spricht über die Admin-API mit dem laufenden Knoten, 11):
- `alligator invite create [node.json] --group chat [--group …] [--uses 1] [--expires 24h]
  [--valid 90d] [--confirm] [--mutual] [--net] [--anywhere] [--label text] [--qr]`:
  gibt Text, Link `alligator://invite/…` und mit `--qr` den QR-Code im Terminal aus
  (vorhandener QR-Code aus 4.4, `vectors/qr.json`).
- `alligator invite ls`, `invite remove <id>`, `invite revoke <id> [--peer <peer-id>]`,
  `invite confirm` (wartende Einlösungen live, mit Vergleichszahl, `j`/`n`),
  `invite root` (Root-ID und `root-pq-key` zum Eintragen mit
  `alligator node roots add <root-id> --groups …` bei anderen Knoten).
- Eigene Geräte (EL23–EL25): `alligator invite create --device …` (eigenes Gerät einladen,
  tauscht die Einladungs-Roots), `alligator invite devices` (Liste), `alligator invite lost
  <peer-id>` (Gerät verloren: Root entfernen, widerrufen, eigene Geräte und Kontakte
  benachrichtigen; mit Rückfrage und Zusammenfassung, wer erreicht wurde).
- `alligator invite accept <ali1…|Link|Datei> [node.json] [--back-group g]`: Läuft der
  Knoten, über `admin.invites.accept`; sonst nimmt der Befehl die Identität aus
  `node.json` und schreibt `held/` selbst. Zeigt danach Einladenden, Gruppen, Ablauf und
  Vergleichszahl.
- `alligator node init --invite <ali1…>`: neuer Knoten mit `appKey` und Profil aus der
  Einladung (`net` nötig), danach `accept`. Für „neues Gerät ins Netz“.
- Fehler beim Annehmen mit allen Ursachen wie in 11 (Code falsch, abgelaufen, schon
  benutzt oder abgelehnt; A nicht erreichbar; anderes Profil oder `appKey`).

**App** (Tauri, React):
- Knoten-Ansicht: Knopf **„Einladen“** → Dialog mit Gruppe (aus `invite.groups`, mit den
  Methoden aus `access.datalog` als Hilfe), Nutzungen, Gültigkeit (15 min, 1 h, 24 h,
  7 Tage), „jede Einlösung bestätigen“, „gegenseitig“; dann großer QR-Code mit Countdown,
  Link kopieren, Text verdeckt. Liste der Einladungen (offen, eingelöst von …, abgelaufen)
  mit Löschen und Widerrufen.
- Bestätigung: Benachrichtigung im Infobereich und Dialog „Peer … möchte die Einladung
  ‚Notiz‘ einlösen. Vergleichszahl 123 456“ mit Annehmen/Ablehnen (über
  `admin.invites.pending`/`.confirm`).
- **„Einladung annehmen“**: Text oder Link einfügen, QR-Bild aus einer Datei; Link
  `alligator://invite/…` öffnet die App (Deep Link, Tauri-Plugin). Zeigt vorher
  Einladenden (Peer-ID verdeckbar) und Frist, nachher Gruppen und Ablauf.
- Assistent **„Einem Netz beitreten“** neben „Erstes Netz einrichten“: Einladung mit
  `net` → Ordner, Knoten, `node.json`, annehmen, Knoten starten.
- Abschnitt „Einladungs-Root“ in „Signieren“: Root-ID zeigen, bei anderen Knoten mit
  Bereich eintragen.
- **„Meine Geräte“**: Liste der eigenen Geräte, „Gerät hinzufügen“ (Einladung mit `device`)
  und **„Gerät verloren“** mit Rückfrage; danach zeigt die App, welche eigenen Geräte und
  Kontakte schon benachrichtigt sind und wer noch fehlt.

### 68.7 Schritte

| Schritt | Inhalt | Prüfkriterien |
|---|---|---|
| 4c.1 Format | `ali1` lesen und schreiben (EL6–EL8), Auswahl der Adressen bis 300 Zeichen, Link-Präfixe, Vergleichszahl (EL14), `code-hash` und `id` (EL5) in TS, Go und Rust. Vektoren `spec/vectors/invite.json` aus Go (wie `ticket.json`). | Alle drei lesen `parse_valid` gleich und lehnen `parse_invalid` ab (Leerraum innen, `static-ek`, Code 15/17 Byte, nicht deterministisch, `alg1`-Präfix, zu groß, `net` leer); Groß- und Kleinschreibung, Link mit `#` und mit eigenem Schema; unbekannte Flag-Bits ignoriert; Vergleichszahl und `id` byte-gleich; erzeugte Einladung im Profil `pq` mit einer Relay-Adresse ≤ 300 Zeichen und als QR Version ≤ 10 (M). |
| 4c.2 Bereich der Roots | `roots` mit Objekten, `allowed_group`, keine `right`/`right_prefix`, nie `admin.*` (EL3); `admin.roots.add` mit `groups`, `admin.roots.ls` mit Objekten; `node.json`-Prüfung. | Vektoren in `authorizer.json` (Gruppe im Bereich erlaubt, außerhalb `403`, `right_prefix("")` eines Roots mit Bereich erlaubt nichts, Gruppe auf `admin.` abgebildet bleibt `403`, `node`-Check) und `config.json` (Formen, Fehler) in allen drei gleich; bestehende Vektoren unverändert grün. |
| 4c.3 Einladungen bei A | `invite` in `node.json` (EL4), `invites/root.seed` und Datensätze (EL2, EL5), Tokens ausstellen (EL13), `admin.invites.create/ls/remove/root` (EL21), Widerruf mit dem Einladungs-Root (EL18), Audit `invite` (EL19). | Tests `invite.test.ts`, `invite_test.go`, `rust/tests/invite.rs`: Datensatz enthält keinen Code; Token besteht die Vorprüfung, hat Holder, Gruppen, `node`-Check und Ablauf, im Profil `pq` ein gültiges Siegel; Widerrufseintrag gültig nach `revocation.json`-Regeln (beide Signaturen in `pq`); Neustart behält Einladungen und Root; Schemas in `schema.json`. |
| 4c.4 Einlösen | `$invite` (ID 7) vor der Zulassung (EL9–EL12), Annehmen bei B als Bibliotheksfunktion (`accept_invite` / `AcceptInvite` / `acceptInvite`) mit Prüfung und `held/` samt `.root` (EL16), `admin.tokens.put` mit Root-ID, `admin.invites.accept`. | In allen drei Sprachen und beiden Profilen, auch über Kreuz (Interop 3 × 3): B ruft danach genau die Methoden der Gruppe auf, andere `403`; zweites Einlösen durch C `403`, durch B dasselbe Token; abgelaufener, falscher und gelöschter Code `403` mit demselben Text; 6. Fehlversuch pro IP `429`; zwei gleichzeitige Einlösungen: eine gewinnt; Frist der Zulassung ruht während des Aufrufs; im Profil `pq` erster Kontakt ohne `static-ek` gelingt; der Code steht in keinem HELLO (Prüfung am Klartext der HELLO-Payloads im Test); ohne `invite` `404`; ein Manifest mit einer ID aus 2^20 bis 2^21 − 1 lehnen alle drei ab (EL22). |
| 4c.5 Bestätigung und Gegeneinladung | `confirm` mit Vergleichszahl, `admin.invites.pending/confirm`, Hook in den Bibliotheken (`onInvite` o. ä.); `mutual` mit `back` (EL14, EL15). | Ablehnen gibt B `403`, keine Antwort nach 120 s ebenso; beide Seiten zeigen dieselbe Zahl; mit `mutual` darf A danach die Gruppe bei B aufrufen, ohne Bit wird `back` ignoriert; `back` mit falschem Holder wird abgewiesen. |
| 4c.6 Erneuern | `node.invite.renew` (ID 66) und automatisches Erneuern bei B (EL17). | Mit `validS` = 1 h und vorgestellter Uhr: Erneuern erst im letzten Drittel, neues Token mit denselben Gruppen; nach Widerruf `403`; ein fremdes Token `403`; Widerruf trifft altes und neues. |
| 4c.6b Eigene Geräte | Bit `device`, Austausch der Roots, `invites/devices`, `devices` im Ergebnis (EL23); Erneuern durch ein anderes eigenes Gerät und gemeinsamer Widerruf (EL24); „Gerät verloren“ mit `node.devices.*`, `node.invite.gone`, `admin.invites.lost/devices` (EL25). | Drei Knoten H, L (eigene Geräte) und B, alle drei Sprachen: B, von H eingeladen, ruft auch bei L auf; H gestoppt, B erneuert bei L; Widerruf von B auf L wirkt auch auf H (sofort bzw. beim nächsten Kontakt); „H verloren“ auf L: Tokens von H gelten bei L nicht mehr, B widerruft sein Gegen-Token für H, H kann danach L nicht als verloren melden; eine Verlustmeldung von einem fremden Peer gibt `403`. |
| 4c.7 Befehl | `alligator invite …` und `node init --invite` (68.6), Meldungen deutsch und englisch. | Tests im Befehl: erstellen, QR im Terminal, annehmen mit laufendem und gestopptem Knoten, widerrufen, bestätigen; Fehlermeldungen nennen alle Ursachen. |
| 4c.8 App | Dialoge aus 68.6, Deep Link, Assistent „Einem Netz beitreten“. | Prüfung mit zwei Knoten auf einem Rechner: einladen, annehmen per Link, bestätigen mit Zahl, widerrufen; QR-Code lesbar mit einem Handy. |
| 4c.9 Abnahme | Abnahme aus 10.7 in der Docker-Umgebung von 4b.6: A hinter NAT mit Relay lädt B hinter einem anderen NAT ein; alle drei Sprachen, beide Profile; Beispiel `examples/invite-chat` (zwei Knoten, gegenseitige Einladung, Nachrichten). | Einladung ≤ 300 Zeichen; B ruft danach nur die Methoden der Einladung; zweites Einlösen, abgelaufener und falscher Code scheitern, falsche Codes werden gebremst; gemessen: Bytes und Zeit vom Scannen bis zum ersten erlaubten Aufruf (direkt, über das Relay, `pq` mit Abruf des Schlüssels); Ergebnis in SPEC A.5. |
| 4c.10 Relay für Eingeladene | Schalter `relay.guests` am Relay, Grenzen für Gäste, Bremse bei A, klare Meldungen (68.9, RF1–RF8). | Siehe 68.9: Einlösen ohne Recht beim Relay, in allen drei Sprachen und beiden Profilen; ohne den Schalter wie heute, aber mit Grund. |

Jeder Schritt endet wie in Phase 4b mit „Festgelegt für 4c.n“ (falls Neues auftaucht),
„Erledigt 4c.n“ und einer neuen Version der SPEC (7 und 7.1 `$invite` und Bereich ab 2^20, 8.5/8.10 Bereich und
Zulassung, 9.2 Grenzen, 9.3 Audit, 11.1 Admin-API, 11.2 `admin.tokens.put`, 11.4 `invite`
und `roots`, 2 bzw. neuer Abschnitt für das Format, Anhang B und C).

Festgelegt für 4c.1 (übernommen in SPEC 0.81):

| Nr. | Frage | Festlegung |
|---|---|---|
| IV1 | Ticket in der Einladung | EL6 schreibt `[ticket-payload ohne static-ek, code, …]`: Das Ticket steht als **eigenes Array** `[peer-id, [* multiaddr]]` an erster Stelle (ein Byte mehr als flach), genau zwei Elemente. So bleibt die Grenze zwischen Ticket und Einladung sichtbar, und die Prüfung der Adressen ist dieselbe wie beim Ticket. |
| IV2 | Zahlen | `expires` und `flags` sind ganze Zahlen bis 2^53 − 1 (in JS genau); größere oder negative machen die Einladung ungültig. Unbekannte Bits in `flags` bleiben beim Lesen erhalten, damit Neu-Codieren byte-gleich bleibt. |
| IV3 | Link lesen | Enthält der Text `://`, gilt der Teil nach dem ersten `#`, sonst der nach dem letzten `/`. Eine `http`- oder `https`-URL ohne `#` ist ungültig, weil das Geheimnis dann im Pfad oder in der Abfrage stünde (EL8). Das Schema ist beim Lesen egal (auch groß geschrieben aus einem QR-Code). |
| IV4 | 300 Zeichen | Die Grenze gilt für den Text `ali1…` ohne Link-Präfix. Erzeugen über 300 Zeichen ist ein eigener Fehler (`inviteTooLong`), Lesen nimmt bis 1024 Byte CBOR. Die Auswahl der Adressen (`FitInvite`/`fit_invite`/`fitInvite`) nimmt die Kandidaten in ihrer Reihenfolge und überspringt eine, die nicht mehr passt; die Reihenfolge selbst (Relay zuerst bei `private`/`unknown`, EL7) bestimmt der Knoten in 4c.3. |
| IV5 | Vergleichszahl | Immer sechs Ziffern mit führenden Nullen in zwei Dreiergruppen (`012 345`). |

Erledigt 4c.1 (2026-12-22, SPEC 0.81): Einladung `ali1…` in TS (`js/src/invite.ts`), Go (`go/invite.go`) und Rust (`rust/src/invite.rs`): lesen und schreiben nach EL6, auch aus Links (EL8), Auswahl der Adressen bis 300 Zeichen (EL7), `code-hash` und `id` (EL5), Vergleichszahl (EL14); Vektoren `spec/vectors/invite.json` aus `go/cmd/vectors` (8 gültige, 2 zu lange, 3 Auswahl, 7 Aliase, 34 ungültige, 4 Vergleichszahlen), in allen drei gleich; in Rust jede erzeugte Einladung als QR Version ≤ 10 (M). Größen wie geplant: `pq` mit Relay 291 Zeichen, `classic` mit Relay 182. Befunde: das Format ließ offen, ob das Ticket verschachtelt oder flach steht (IV1), wie große Zahlen und Links gelesen werden (IV2, IV3) und was bei 300 Zeichen mit einer zu langen Adresse geschieht (IV4). Nächste Schritte: 4c.2 (Bereich der Roots).

Festgelegt für 4c.2 (übernommen in SPEC 0.82):

| Nr. | Frage | Festlegung |
|---|---|---|
| RB1 | Prüfung eines Eintrags in `roots` | `id` und `groups` werden unabhängig geprüft, alle Fehler auf einmal: `roots[i].id` (`missing`, `type`, `format`), `roots[i].groups` (`missing`, `type`, `range` für 0 oder mehr als 16), `roots[i].groups[j]` (`type`, `format`, `duplicate`), `roots[i].<schlüssel>` (`unknown`), `roots[i]` (`duplicate`, `profile`, `type` für weder String noch Objekt). Auch ein Eintrag mit fehlerhaften `groups` zählt für `duplicate`, damit das Ergebnis nicht von der Reihenfolge der Prüfungen abhängt. `roots` selbst kein Array: `type`. |
| RB2 | `admin.roots.add` ohne PQ-Schlüssel, aber mit Bereich | Optionale Argumente stehen in einem Tupel an fester Stelle. Darum darf `root-pq-key` `null` sein (`[root-id, null, groups]`). `groups` ersetzt den Bereich auch bei einem schon bekannten Root, sofort im Authorizer und in `node.json`; ohne `groups` bleibt ein bekannter Root, wie er ist. Den Bereich entfernen geht nur mit `.remove` und erneutem `.add`, damit ein Aufruf ohne drittes Argument nie still Rechte erweitert. |
| RB3 | Grenzen | Die `allowed_group`-Facts zählen wie die aus `access.datalog` nicht gegen `datalogFacts` (9.2). Die Gruppennamen sind nach 8.3 geprüft und brauchen darum im Datalog-Text keine Escapes. |
| RB4 | Wo `admin.*` abgewiesen wird | Vor der Auswertung, nicht in den Policies: Ein Token eines Roots mit Bereich wird für Methoden mit `admin.` gar nicht ausgewertet. Damit erfüllt so ein Token auch den Übernahme-Schutz nie. Über den lokalen Transport ist das ohne Belang, dort entscheidet kein Token. |
| RB5 | Befehl `alligator` | `node roots add <root-id> --group g …` setzt den Bereich (wie `--group` bei `token issue`); `node roots ls` zeigt einen Root mit Bereich als `<root-id> g1,g2`. |

Erledigt 4c.2 (2026-12-22, SPEC 0.82): Roots mit Bereich in TS, Go und Rust: `roots` in `node.json` mit Objekten `{"id", "groups"}` (RB1), Authorizer mit eigenen Policies je Root mit Bereich (`allowed_group`, kein `right`/`right_prefix`, nie `admin.*`; EL3, RB3, RB4), `admin.roots.add` mit `groups` und `admin.roots.ls` mit Objekten (RB2), `$describe` dazu; `alligator node roots add --group` (RB5). Vektoren: `authorizer.json` 2 Abläufe mehr (Erzeuger `js/examples/authorizer-vectors.ts --extend-scope`, die alten Abläufe und Tokens unverändert), `config.json` 6 Fälle mehr, `schema.json` neue Beschreibungen; Tests der Admin-API über das Netz in allen drei Sprachen. Offen für die App (nicht Teil dieses Schritts): Sie zeigt in `roots.ls` nur Root-IDs und lässt Roots mit Bereich weg (`ui/src-tauri/src/admin.rs`). Nächste Schritte: 4c.3.

Festgelegt für 4c.3 (übernommen in SPEC 0.83):

| Nr. | Frage | Festlegung |
|---|---|---|
| IA1 | Prüfung von `invite` | Wie die Gruppen eines Roots mit Bereich (RB1): `invite.groups` (`missing`, `type`, `range` für 0 oder mehr als 16), `invite.groups[i]` (`type`, `format`, `duplicate`), `invite.confirm` (`type`), andere Schlüssel `invite.<k>` (`unknown`), kein Objekt `type` an `invite`. Die Rust-Bibliothek nimmt `invite` auch in das JSON-Schema von `node.json` auf und erlaubt dort seit diesem Schritt auch Roots mit Bereich (das fehlte in 4c.2). |
| IA2 | Datensatz | CBOR-Array mit 11 Elementen (`invite-record`, SPEC Anhang C): `code-hash`, Gruppen, übrige Nutzungen, `expires`, `valid-s`, `flags`, `anywhere`, Zeit der Erstellung (Unix-Sekunden), Notiz und `net` je `null` wenn leer, Einlösungen `[peer, time, sas, until, [* [token, ? seal]]]`. Die Einlösungen füllt 4c.4; `until` ist der Ablauf ihrer Tokens, damit Löschen (EL19) und Widerruf (`until`, 8.8) ohne Auswerten der Tokens gehen. Strenge Form beim Lesen, Name gleich `id`, sonst übergangen. |
| IA3 | Einladungs-Root im Knoten | Beim Start nach dem eigenen Root und vor `revocations/`: als Root mit Bereich `invite.groups` (EL3) und mit seinem ML-DSA-Schlüssel aus dem Seed, damit der Widerrufs-Speicher seine Einträge prüfen kann. Nicht in `roots`, nicht in `admin.roots.ls` (die zeigen nur `node.json`). Ohne `invite` wird `root.seed` nicht geladen und nicht gelöscht: Schaltet man `invite` wieder ein, gelten die alten Tokens wieder (solange nicht widerrufen). |
| IA4 | `admin.invites.create` | Argument ist ein Struct (SPEC Anhang C, `invite-create`), das Schema prüft Typen und Grenzen vor dem Handler. Danach prüft der Handler in dieser Reihenfolge: Anzahl der Gruppen (`args[0].groups: 1 to 4 groups`), je Gruppe doppelt (`args[0].groups[i]: duplicate`) und Bereich (`…: scope`), `uses`, `expiresS`, `validS` (`args[0].x: min to max`), `label` (Bytes). Passt die Einladung auch ohne Adressen nicht in 300 Zeichen (langer `appKey` mit `net`), `400` `invite longer than 300 characters`; so sind die Meldungen in allen drei Sprachen gleich (11.1). |
| IA5 | Adressen einer neuen Einladung | Wie EL7: bei `reach` nicht `public` zuerst die Relays aus `relay.use` mit gehaltener Reservierung, dann die Adressen des eigenen Records (`admin.status`); `FitInvite` nimmt davon, was passt. |
| IA6 | `admin.invites.ls` | Je Einladung `id`, `groups`, `uses`, `expires`, `valid-s`, `flags`, `anywhere`, `label`, `created`, `redeemed` (`peer`, `time`, `until`, `sas` als Text), nach `id` sortiert; ohne `invite` `[]`. Erledigte Datensätze (EL19) löscht der Knoten dabei. |
| IA7 | `admin.invites.remove` | Nur offene Einladungen. Eine Einladung mit noch gültigen Tokens gibt `400` `redeemed: revoke it instead` (Widerruf mit `admin.invites.revoke` ab 4c.4); ist kein Token mehr gültig, darf sie gelöscht werden. |
| IA8 | Bibliotheken | Ausstellen mit beliebigem Authority-Block als eigene Funktion (`issueTokenCode` / `IssueTokenCode` / `issue_code`); das Token der Einladung baut `inviteTokenCode` / `InviteTokenCode` / `invite_token_code` aus `InviteGrant` (Holder, Gruppen, `node`, `validS`) in fester Reihenfolge. Go bekommt dazu `NewRootKey`, `SealToken` und `SignRevocation` (bisher nur in TS und Rust). |
| IA9 | Was 4c.4 nachzieht | `admin.invites.revoke` (70), das Schreiben der Audit-Einträge `invite` (die Art ist schon in allen drei Lesern bekannt) und Auskunft und Löschung der Datensätze (`admin.privacy.*`, EL19); alles braucht Einlösungen. |

Erledigt 4c.3 (2026-12-22, SPEC 0.83): Einladungen beim Einladenden in TS, Go und Rust: `invite` in `node.json` (EL4, IA1), Einladungs-Root in `invites/root.seed` als Root mit Bereich (EL2, IA3), Datensätze `invites/<id>` ohne Code (EL5, IA2), `admin.invites.ls/create/remove/root` mit IDs 67, 68, 69, 74 und `$describe` (EL21, IA4–IA7), Token des Einladungs-Roots mit Holder, Gruppen, Ablauf, `node`-Check und Siegel (EL13, IA8), Widerruf mit dem Einladungs-Root (EL18), Audit-Art `invite` (EL19). Vektoren: `invite.json` mit `records` und `invalid_records` (Erzeuger `go/cmd/vectors`), `config.json` 7 Fälle mehr, `schema.json` 4 Beschreibungen mehr, `audit.json` ein Eintrag mehr. Tests: Datensätze, Token und Widerruf in `invite.test.ts`, `invites_test.go`, `rust/tests/invite.rs`; Admin-API über das Netz mit Neustart in `admin-write.test.ts`, `invites_test.go`, `rust/tests/admin_write.rs`. Der Befehl `alligator` hat noch keine Unterbefehle für Einladungen (mit dem Einlösen in 4c.4). Nächste Schritte: 4c.4.

Festgelegt für 4c.4 (übernommen in SPEC 0.84):

| Nr. | Frage | Festlegung |
|---|---|---|
| IE1 | Meldungen von `$invite` | In allen drei Sprachen gleich: `400` `[code, ? back]` (Anzahl), `arguments too large` (CBOR der ganzen Argumentliste über 32 Byte bzw. mit `back` über 12 288 Byte, geprüft vor den Typen), `code must be 16 bytes`, `back must be a token-result`; jede Ablehnung `403` `invite`; die Bremse `429` `too many invite attempts`. |
| IE2 | Bremsen | Feste Werte im Code (`INVITE_LIMITS`, 9.2), nicht in `limits`: kein Betreiber braucht sie zu ändern, und sie sollen überall gleich wirken. Schlüssel der Fehlversuche: IPv4-Adresse, IPv6-/64 oder `relay:<peer-id hex>` des Relays. Das Fenster von 10 min beginnt mit dem ersten Fehlversuch. Es zählen nur Ablehnungen mit `403`; `400` (vor der Bremse) und `429` zählen nicht. Die 60 Versuche pro Minute zählen alle Aufrufe, die an der Bremse vorbeikommen. |
| IE3 | `confirm` vor 4c.5 | Bis die Bestätigung in 4c.5 kommt, lehnt der Knoten Einladungen mit dem Bit `confirm` ab (`403` `invite`, Audit `declined <id>`): Niemand kann bestätigen, und ein Ausstellen ohne Bestätigung wäre falsch. Abgelöst durch IC2. |
| IE4 | Dieselbe Peer-ID erneut | Solange ihre Einlösung im Datensatz steht und deren `until` in der Zukunft liegt, bekommt sie das zuletzt ausgestellte Token dieser Einlösung zurück (die Liste `tokens` wächst mit dem Erneuern in 4c.6), ohne neue Nutzung und mit Audit `ok <id>`. Die Prüfung kommt vor Frist und Nutzungen: Auch nach Ablauf der Einladung oder wenn sie aufgebraucht ist, bekommt B nach einer abgebrochenen Verbindung sein Token. |
| IE5 | Ergebnis | `[root-id, token-result]` mit `token-result` wie bei `$token` (8.11): `classic` `[token]`, `pq` `[token, seal, root-pq-key]`. `devices` kommt erst mit EL23. A legt das Token zusätzlich in seinen Speicher (`tokens/`, 8.7), damit es eine spätere Verbindung von B im HELLO nur nennen muss. |
| IE6 | Frist der Zulassung | Sie ruht ab dem Beginn des Aufrufs, höchstens 120 s lang, und läuft danach mit dem Rest weiter. Nach Erfolg gilt B sofort als zugelassen, wie nach `$present` (8.7). Laufen mehrere `$invite` derselben Verbindung, ruht die Frist, bis der letzte endet. |
| IE7 | Annehmen bei B | `acceptInvite` / `AcceptInvite` / `accept_invite` des laufenden Knotens: Text lesen (`400` mit der Meldung des Lesers, z. B. `invalid invite`), `net` gegen den eigenen `appKey` (`400` `invitation for another network`), A wählen wie D4 (`503` `inviting node unreachable`), `$invite`, Antwort prüfen (`500` `invalid answer to $invite`), Token prüfen (EL16; `500` `token of the invitation rejected: <grund>` mit den Gründen von `admin.tokens.put`), speichern. Fehler von A (`403`, `429`, `404`) kommen unverändert zurück. Ergebnis: die Verbindung zu A (B ist dort schon zugelassen), Peer-ID von A, Root-ID, Token-Referenz und Token. |
| IE8 | `held/<token-ref>.root` | Root-ID in Textform (11.2) mit Zeilenende. Das Laden von `held/` übergeht die Datei (nur Namen aus 32 Hex-Zeichen sind Tokens). `admin.tokens.remove` löscht sie mit. |
| IE9 | `admin.tokens.put [token-text, ? root-id]` | Mit Root-ID prüft der Knoten wie EL16 statt gegen den Authorizer und schreibt `.root`. Meldungen: `[token-text, ? root-id]`, `not a valid root ID`, `token rejected: root` (Signatur passt nicht zur Root-ID; im Profil `pq` auch eine Root-ID `classic`), `token rejected: holder`, `token rejected: seal`. |
| IE10 | `admin.invites.revoke [id, ? peer-id]` | Ergebnis: Anzahl der Widerrufseinträge (`uint`). Je Token einer Einlösung ein Eintrag (Revocation-ID des Blocks 0, `seq` fortlaufend nach dem höchsten bekannten des Einladungs-Roots, `until` = `until` der Einlösung), sofort in Speicher und Authorizer, also auch auf offenen Verbindungen. Dann fallen die Einlösungen aus dem Datensatz; ist er erledigt (EL19), wird er gelöscht. Meldungen: `404` `unknown invitation`, `404` `peer did not redeem this invitation`, `400` `peer-id must be bstr`, `not a valid peer ID`, `invalid invite record`. |
| IE11 | `admin.invites.accept [invite-text, ? back-groups]` | Ergebnis `{"peer", "root", "ref"}` (je `bstr`). `back-groups` wird geprüft (`back-groups must be a list of group names`, höchstens 4 im Schema), aber erst mit 4c.5 verwendet (IC6). Ein Programm ohne eigenes Wählen (die Interop-Peers) antwortet `503` `node cannot dial`. Die Verbindung zu A bleibt offen und steht in `admin.peers` als `out`. |
| IE12 | Auskunft und Löschung | `admin.privacy.export` hat neu `invites`: `[* {"id", "label", "time", "until", "sas"}]`, die Einlösungen des Peers. `.delete` widerruft zuerst die Tokens seiner Einlösungen (wie IE10) und entfernt sie; `deleted.invites` zählt die Einlösungen, ihre Widerrufe zählen wie bisher einmal in `retained.revocations`. |
| IE13 | Befund zu EL22 | Der gültige Fall „große IDs“ in `manifest.json` hatte die ID 2^20, die nun dem Protokoll gehört. Er nimmt jetzt 2^20 − 1 und 2^21; neu ungültig sind Manifeste mit 2^20 und 2^21 − 1, und `invalid_encode` bekommt die IDs 7 (`$invite`) und 2^20. Die Bibliotheken lehnen solche IDs auch beim Start eines Dienstes ab. |
| IE14 | Interop | Die Peers mit `--config` bieten `admin.invites.*` ohne `.accept`; `interop/invite.ts` lässt je Sprache A einladen und je Sprache einen echten Knoten B annehmen (3 × 3, beide Profile). |

Erledigt 4c.4 (2026-12-22, SPEC 0.84): Einlösen in TS, Go und Rust: `$invite` (ID 7) vor der Zulassung mit Prüfreihenfolge, gleichem Text für jede Ablehnung und Bremsen (EL9–EL11, IE1–IE5), ruhende Frist und sofortige Zulassung (EL12, IE6), Annehmen bei B als Bibliotheksfunktion und `admin.invites.accept` (EL16, IE7, IE11), `held/<ref>.root` und `admin.tokens.put` mit Root-ID (IE8, IE9), `admin.invites.revoke` (EL18, IE10), Audit `invite` und Auskunft und Löschung der Einlösungen (EL19, IE12), IDs ab 2^20 für das Protokoll (EL22, IE13). Vektoren: `manifest.json` (IE13), `schema.json` mit `admin.tokens.put`, `.invites.revoke` und `.invites.accept`. Tests: `invite-redeem.test.ts`, `invite_redeem_test.go`, `rust/tests/invite_redeem.rs` (beide Profile, Gleichzeitigkeit, ruhende Frist, Code in keinem HELLO, Widerruf, Datenschutz, `404` ohne `invite` und über den lokalen Transport, fremder Root); Interop `interop/invite.ts` 3 × 3 in beiden Profilen. Der Befehl `alligator` bekommt die Unterbefehle in 4c.7. Nächste Schritte: 4c.5 (Bestätigung und Gegeneinladung).

Festgelegt für 4c.5 (übernommen in SPEC 0.85):

| Nr. | Frage | Festlegung |
|---|---|---|
| IC1 | Befund: `back` braucht die Root-ID | Ein Biscuit-Token trägt seinen Root-Schlüssel nicht; A kann ein bloßes `token-result` also nicht prüfen (EL15 verlangt die Prüfung wie EL16). `$invite` hat darum `[code, ? back: [root-id, token-result]]`, dieselbe Form wie das Ergebnis. Meldung `back must be [root-id, token-result]`; die 12 288 Byte reichen auch im Profil `pq`. |
| IC2 | Warten auf die Bestätigung | Höchstens 110 s, damit es innerhalb der ruhenden Frist von 120 s (IE6) endet. Nein oder keine Antwort: `403` `invite`, Audit `declined <id>`, zählt als Fehlversuch der Bremse, verbraucht keine Nutzung. Während des Wartens ist der Datensatz nicht gesperrt; nach dem Ja liest A ihn neu und prüft Frist und Nutzungen noch einmal (hat inzwischen ein anderer die letzte Nutzung genommen: `used <id>`). Dieselbe Peer-ID erneut (IE4) braucht keine Bestätigung. Eine zweite Einlösung derselben Peer-ID für dieselbe Einladung ersetzt die wartende (die erste wird abgelehnt). Das Warten belegt einen der 4 gleichzeitigen Plätze (IE2); endet die Verbindung, verschwindet der Eintrag. Für Tests ist die Wartezeit kürzer einstellbar (`createInviteHook(n, {confirmMs})`, Go intern, `create_invite_hook_with`). |
| IC3 | `admin.invites.pending [live]` (71, Strom), `admin.invites.confirm [id, peer-id, ok]` (72) | `pending` liefert je wartender Einlösung `{"id", "peer", "label", "groups", "sas", "since"}` (`sas` als Text „012 345“, `since` in ms), die älteste zuerst, Ergebnis die Anzahl; mit `live` folgen neue und beendete (mit `"end"` in ms) wie bei `admin.peers`. `confirm` gibt `null`; Meldungen `[id, peer-id, ok]`, `id must be 16 lowercase hex characters`, `peer-id must be bstr`, `ok must be bool`, keine passende wartende Einlösung `404` `no waiting redemption`. |
| IC4 | Hook in den Bibliotheken | `onInvite` (TS, `RunOptions`, gibt `boolean` oder ein Promise davon), `OnInvite` (Go, `func(InvitePending) bool`), `on_invite` (Rust, `InviteDecider`, async). Er bekommt jede neu wartende Einlösung; die erste Entscheidung von Hook oder `admin.invites.confirm` gilt. Ein Fehler (TS) oder eine Panik (Go) ist ein Nein; in Rust bleibt eine abgebrochene Entscheidung ohne Antwort (dann nach 110 s Nein). Dazu `confirmInvite` / `ConfirmInvite` / `confirm_invite` und in Go `WatchInvites`. |
| IC5 | Vergleichszahl bei B | `acceptInvite` gibt `sas` (Zahl) und `back` (ob A ein Gegen-Token bekam) zurück, `admin.invites.accept` `"sas"` als Text und `"back"`. Während A wartet, kann B die Zahl schon mit `inviteSas(code, A, B)` zeigen; sie ist dieselbe wie in `pending` bei A. |
| IC6 | Gegen-Token bei B | Nur wenn die Einladung das Bit `mutual` hat und `back-groups` gegeben sind; sonst wird nichts mitgeschickt (`back: false`). `back-groups`: 1 bis 4 Namen aus dem eigenen `invite.groups` (`400` `back-groups[i]: scope`, `back-groups[i]: duplicate`, `back-groups: 1 to 4 groups`; ohne `invite` `invitations are off (no invite in node.json)`), geprüft vor dem Wählen. B stellt mit seinem Einladungs-Root für A aus: Gruppen = `back-groups`, `node` = B, 90 Tage. Es steht in einem eigenen Datensatz in `invites/` (Bit `mutual`, `uses` 0, `expires` = jetzt, Code zufällig und nie gezeigt, eine Einlösung für A), so dass `admin.invites.ls`, `.revoke` und Auskunft und Löschung es sehen; ein noch gültiger Datensatz für A mit denselben Gruppen wird wiederverwendet. Scheitert `$invite`, widerruft B ein eben ausgestelltes Gegen-Token sofort (IE10). Nach Erfolg nimmt B es für A in Authorizer und Speicher auf und lässt A auf der Verbindung sofort zu. |
| IC7 | Prüfung bei A | Mit dem Bit `mutual` und `back` nach Frist und Nutzungen und vor Bestätigung und Ausstellen wie `admin.tokens.put` mit Root-ID (EL16, IE9): Holder = A, Signatur zur Root-ID, im Profil `pq` Siegel. Fehler `400` `back rejected: <grund>` (`holder`, `root`, `seal`, `precheck:…`), keine Nutzung, kein Fehlversuch der Bremse. Nach Erfolg legt A es in `held/` mit `.root` (IE8). Ohne das Bit übergeht A `back`. Kommt dieselbe Peer-ID erneut mit `back`, prüft und legt A es ebenso ab. |
| IC8 | Befund: Verbindungen je Peer | Jedes Annehmen wählt A neu und lässt die Verbindung offen (IE11). Mehrmaliges Annehmen derselben Einladung (z. B. nach einem Abbruch) belegt so mehrere der 4 Verbindungen je Peer (9.2); die fünfte scheitert mit `503` `inviting node unreachable`. Wer `acceptInvite` als Bibliothek nutzt, schließt `conn`, wenn er sie nicht braucht; der Befehl (4c.7) tut das. Der Interop-Test setzt bei A `connectionsPerPeer` 8. |
| IC9 | Befund: Gruppe bei B im Interop | Ein Root mit Bereich gibt nie `admin.*` frei (EL3). Der Interop-Test erlaubt der Gruppe `gaeste` bei B darum `node.load.get` (mit `load: true`), um zu zeigen, dass A mit dem Gegen-Token die Gruppe bei B aufrufen darf. |
| IC10 | Interop | `interop/invite.ts` prüft zusätzlich je Paar: `back` ohne Bit wird übergangen, `confirm` mit `mutual` über `pending` und `confirm` mit derselben Zahl auf beiden Seiten, A ruft mit dem Gegen-Token aus `held/` die Gruppe bei B auf (`admin.status` gibt `403`), Ablehnen gibt B `403` `invite`, `back` mit falschem Holder `400` (9 Prüfungen je Paar, 162 in allen). |

Erledigt 4c.5 (2026-12-22, SPEC 0.85): Bestätigung und Gegeneinladung in TS, Go und Rust: `back` als `[root-id, token-result]` (IC1), Warten auf die Bestätigung mit erneuter Prüfung (EL14, IC2), `admin.invites.pending` und `.confirm` (IC3), Hook `onInvite` / `OnInvite` / `on_invite` (IC4), Vergleichszahl und `back` im Ergebnis des Annehmens (IC5), Gegen-Token bei B mit eigenem Datensatz, Widerruf bei Misserfolg und sofortiger Zulassung von A (EL15, IC6), Prüfung und Ablage bei A (IC7). Vektoren: `schema.json` mit `admin.invites.pending`, `.confirm` und dem neuen Ergebnis von `.accept` (25 Beschreibungen). Tests: `invite-confirm.test.ts`, `invite_confirm_test.go`, `rust/tests/invite_redeem.rs` (Hook mit gleicher Zahl, Nein gibt `403`, keine Antwort gibt `403` mit Audit `declined`, `pending` und `confirm` mit `404` und `400`, Gegen-Token in beiden Profilen mit Aufruf bei B, ohne Bit übergangen, Gruppen außerhalb des Bereichs, Widerruf nach Misserfolg, falscher Holder und falsche Root-ID); Interop `interop/invite.ts` 3 × 3 in beiden Profilen mit 162 Prüfungen. Nächste Schritte: 4c.6 (Erneuern).

Festgelegt für 4c.6 (übernommen in SPEC 0.86):

| Nr. | Frage | Festlegung |
|---|---|---|
| IR1 | Wo `node.invite.renew` (66) steht | Nur bei Knoten mit `invite` und Einladungs-Root, bei den Einladungs-Methoden (`adminInviteMethods` / `AdminInviteMethods` / `admin_invite_methods`, ID `renew` 66). Wie `node.nat.*` darf jeder zugelassene Peer sie ohne eigenes Recht aufrufen (N2), auch als NOTIFY nicht verworfen; die Beschreibung trägt die Methode selbst (wie `node.nat.*`), nicht die Liste der Admin-Beschreibungen. |
| IR2 | Befund: welches Token | B kann mehrere Tokens von A halten (zwei Einladungen). Die Argumente sind darum `[? token-ref]`: mit Ref die Einlösung, die dieses Token enthält; ohne die fällige Einlösung des Aufrufers, die zuerst endet. Andere Argumente `400` `[? token-ref]` (Ref genau 16 Byte). |
| IR3 | Regel bei A | Der Aufrufer braucht eine Einlösung mit seiner Peer-ID, `until` > jetzt und mindestens einem Token (Widerruf und Löschung auf Anfrage entfernen Einlösungen, EL18, EL19); sonst `403` `no redemption`, ebenso für ein Token eines anderen Roots. Fällig ist sie, wenn `(until − jetzt) · 3 ≤ valid-s`; sonst `403` `not due`. A liest den Datensatz bei jedem Aufruf neu und ändert ihn unter derselben Sperre wie beim Einlösen. |
| IR4 | Das neue Token | Dieselben Gruppen, `check if node(A)` außer bei `anywhere`, Frist jetzt + `valid-s`. Die Einlösung behält nur das letzte bisherige und das neue Token (ältere sind abgelaufen, weil erst im letzten Drittel erneuert wird) und bekommt das neue `until`; ein Widerruf trifft so beide. Das neue Token gilt wie bei `$invite` als vorgelegt (Authorizer und Speicher), Audit `invite` `renew <id>`. Ergebnis `[root-id, token-result]`; `devices` kommt mit 4c.6b. |
| IR5 | Woher B weiß, bei wem | Begleitdatei `held/<token-ref>.from` mit `<peer-id> <unix-s>` und Zeilenende: der einladende Knoten und wann das Token kam, geschrieben beim Annehmen und beim Erneuern, entfernt mit dem Token (auch `admin.tokens.remove`). Ein Token aus `admin.tokens.put` hat keine `.from` und wird nicht von selbst erneuert. |
| IR6 | Automatisches Erneuern bei B | Alle 10 Minuten (Timer, der den Prozess nicht offen hält) für jedes Token mit `.from` und `.root`: fällig, wenn `(E − jetzt) · 3 ≤ E − erhalten` mit E aus dem Check `time($t), $t < …` des ersten Blocks. B wählt dafür nicht: nur wenn eine Verbindung zum einladenden Knoten offen ist (egal welche Richtung). Höchstens ein Versuch je Token und Stunde (im Speicher). Das neue Token prüft B wie EL16 (Holder, Root-ID, Siegel), legt es mit `.root` und `.from` in `held/` und entfernt das alte samt Begleitdateien; neue Verbindungen legen das neue vor. Von Hand: `renewInvites(n, nowMs?)` / `RenewInvites(ctx, n, now)` / `renew_invites(&n, now_s)`, Ergebnis die Anzahl. |
| IR7 | Befund: Frist in Go lesen | `(*Biscuit).Code()` von biscuit-go lässt den ersten Block aus; Go liest die Frist darum aus `String()` (nur der Teil vor `blocks:`). |
| IR8 | Interop | `interop/invite.ts` prüft je Paar zusätzlich: `node.invite.renew` gibt bei frischem Token `403` `not due`; mit A's Datensatz im letzten Drittel bekommt B ein neues Token derselben Root-ID, der Datensatz hält beide, und echo geht mit dem neuen (10 Prüfungen je Paar, 180 in allen). Das automatische Erneuern bei B prüfen die Tests der Sprachen mit vorgestellter Uhr. |
| IR9 | Befund: Handshakes im Interop | Im Profil `pq` braucht jeder neue Test-Client ohne den statischen Schlüssel von A bis zu drei Handshakes (4.1). Mit der zusätzlichen Verbindung für das erneuerte Token kamen so mehr als 10 neue Handshakes pro Sekunde von 127.0.0.1 (9.2), und A schloss die nächste Verbindung. Der Interop-Test setzt bei A `handshakeRate` 100; die Grenze selbst bleibt. |

Erledigt 4c.6 (2026-12-22, SPEC 0.86): Erneuern in TS, Go und Rust: `node.invite.renew` bei A ohne eigenes Recht (IR1), `[? token-ref]` (IR2), Regel des letzten Drittels mit `403` `no redemption` und `not due` (IR3), neues Token mit denselben Gruppen, beide im Datensatz (IR4), `held/<ref>.from` (IR5), automatisches Erneuern bei B alle 10 Minuten bei offener Verbindung, höchstens einmal je Stunde und Token (IR6). Tests: `invite-renew.test.ts`, `invite_renew_test.go`, `rust/tests/invite_renew.rs` (je Profil: zu früh `403` `not due`, falsches Argument `400`, mit vorgestellter Uhr erneuert B von selbst, altes Token samt `.root` und `.from` weg, neues mit Gruppe `gaeste` und neuer Frist, zwei Tokens im Datensatz, kein zweiter Versuch in der Stunde, echo mit dem neuen Token, fremdes Token `403` `no redemption`, Widerruf gibt 2 Einträge und danach `403`); Interop `interop/invite.ts` 3 × 3 in beiden Profilen mit 180 Prüfungen. Nächste Schritte: 4c.6b (eigene Geräte).

Festgelegt für 4c.6b (übernommen in SPEC 0.94):

| Nr. | Frage | Festlegung |
|---|---|---|
| IG1 | Einladung eines eigenen Geräts | Das Bit `device` setzt `mutual` und `net` und immer `anywhere`. A lehnt eine Einlösung mit `device` ohne `back` mit `400` `device needs back` ab. B braucht zum Annehmen selbst `invite` (sonst `400` `invitations are off (no invite in node.json)`) und schickt immer ein Gegen-Token, auch ohne `back-groups`: alle eigenen `invite.groups`, ohne `check if node`, 90 Tage, im Datensatz mit den Bits `mutual` und `device`. |
| IG2 | Austausch der Roots | Nach dem Erfolg trägt A die Root-ID aus `back` (mit `root-pq-key` im Profil `pq`), B die aus dem Ergebnis in `roots` ein, je mit dem eigenen `invite.groups` als Bereich (wie `admin.roots.add` mit Gruppen: `node.json`, `roots/<id>.pq`, Widerrufe), und beide merken sich das andere Gerät in `invites/devices`. Datei (CBOR, deterministisch, temporäre Datei und Umbenennen): `[[* [peer-id, root-id, lost: bool, [* [op, peer-id]]]], [* [contact, lost-peer]]]`: die eigenen Geräte mit den noch zuzustellenden Meldungen (`op` 0 Widerruf, 1 verloren) und die noch zuzustellenden `node.invite.gone`. Kaputt oder fehlend = keine Geräte. |
| IG3 | `devices` im Ergebnis | `$invite` und `node.invite.renew` hängen `devices` an, wenn es außer dem Aufrufer eigene, nicht verlorene Geräte gibt (sonst bleibt das Ergebnis zweiteilig). B schreibt sie in `held/<ref>.from` als zweite Zeile `devices <peer-id> …`; als verloren gemeldete stehen in einer Zeile `lost <peer-id> …`. Ältere `.from` mit nur einer Zeile bleiben gültig. |
| IG4 | `anywhere` als Standard | Ohne Angabe ist `anywhere` wahr, sobald es eigene, nicht verlorene Geräte gibt; `device` setzt es immer. |
| IG5 | Erneuern bei L für ein Token von H | Hat der Aufrufer bei L keine passende Einlösung und nennt er `token-ref`, sucht L das Token unter den vorgelegten des Aufrufers; sein Root muss der eines eigenen, nicht verlorenen Geräts sein (sonst `403` `no redemption`). **Befund**: L kennt `valid-s` von H nicht; fällig ist darum, wenn höchstens ein Drittel der längsten Frist (90 Tage) übrig ist. Gruppen = die `group`-Fakten des Tokens, soweit sie in L's `invite.groups` stehen (keine: `403` `no redemption`). L stellt mit seinem Root aus (`anywhere`, 90 Tage), legt einen eigenen Datensatz an (keine Nutzungen, Code nie gezeigt) und antwortet wie IR4 mit `devices`. |
| IG6 | Gemeinsamer Widerruf | Nach `admin.invites.revoke` kommt jeder widerrufene Peer, der kein eigenes Gerät ist, für jedes nicht verlorene eigene Gerät in dessen Liste; dann stellt der Knoten zu. `node.devices.revoke [peer-id]` (75) dürfen nur eigene, nicht verlorene Geräte aufrufen (sonst `403` `not an own device`, falsches Argument `400` `[peer-id]`); es widerruft alle Einlösungen dieses Peers und gibt die Zahl der Einträge. Andere Löschungen (`admin.privacy.delete`) gehen nicht an die Geräte. |
| IG7 | Gerät verloren | `admin.invites.lost [peer-id]` (78): kein eigenes Gerät `404` `unknown device`, schon verloren `400` `device already lost`. Dann (1) als verloren markieren, Root aus `roots`, eigene Tokens dieses Roots aus `held/`; (2) `node.devices.lost` für jedes andere Gerät in die Liste; (3) alle Einlösungen des Geräts widerrufen; (4) `node.invite.gone` für jeden Kontakt in die Liste; zustellen. Ergebnis `{"revoked", "waiting"}`. `node.devices.lost [peer-id]` (76) nur von eigenen, nicht verlorenen Geräten (sonst `403`), für sich selbst oder den Aufrufer `400`, unbekannt `404` `unknown device`, schon verloren `null`; dann (1), (3) und (4) ohne (2). |
| IG8 | `node.invite.gone [peer-id]` (77) | Bei jedem Knoten. Angenommen nur, wenn eine `.from`-Gruppe (einladender Knoten mit `devices`, ohne `lost`) Aufrufer und Ziel enthält und beide verschieden sind; sonst `403` `not a device of your inviting node`. Dann widerruft der Kontakt seine Einlösungen des Ziels (sein Gegen-Token), trägt es in die `lost`-Zeile der betroffenen `.from` ein und antwortet `null`. |
| IG9 | Befund: Zulassung | Im geschlossenen Modus ließe ein Kontakt das andere Gerät gar nicht zu: Es hält kein Token, das er kennt. Zugelassen (ohne Rechte, 8.10) werden darum auch die eigenen, nicht verlorenen Geräte und für jedes eigene Token mit `.from` die Gruppe aus einladendem Knoten und `devices` ohne `lost`; neu berechnet beim Start und nach jeder Änderung. `node.invite.renew`, `node.devices.*` und `node.invite.gone` darf jeder zugelassene Peer ohne Recht aufrufen; jede prüft den Aufrufer selbst. |
| IG10 | Zustellen | Nur über offene Verbindungen (der Knoten wählt dafür nicht), je Meldung höchstens 10 s: sofort nach der Aktion, bei jeder neuen Verbindung und alle 10 Minuten. Erfolg oder `4xx` (außer `429`) beendet die Meldung, sonst bleibt sie. Von Hand: `syncInvites` / `SyncInvites` / `sync_invites`. `admin.invites.devices` zeigt je Gerät die wartenden Meldungen. |
| IG11 | Erneuern bei B | B fragt zuerst den einladenden Knoten, dann die übrigen Geräte der `.from`-Gruppe, je über eine offene Verbindung. Vom einladenden Knoten muss die Root-ID gleich bleiben; ein anderes Gerät antwortet mit seiner, die B wie beim Annehmen prüft. Die neue `.from` nennt das antwortende Gerät, dessen `devices` und übernimmt `lost`. |
| IG12 | Admin-API | `admin.invites.devices` (79) `[]` → `[* {"peer", "root", "lost", "waiting"}]`; `admin.invites.accept` gibt zusätzlich `device`. Beide neuen Beschreibungen in `schema.json` (27). |
| IG13 | Befund: Grenzen | L kennt nur seine eigenen Kontakte: Wen nur H eingeladen hat und wer nie bei L war, bekommt von L kein `node.invite.gone` (H's Root ist bei L trotzdem sofort weg). Ein drittes Gerät lernt neue Geräte nur durch eine eigene Gerät-Einladung (kein Abgleich unter Geräten). Interop: `interop/devices.ts` mit drei echten Knoten in den drei Drehungen beider Profile. |

Erledigt 4c.6b (2026-12-22, SPEC 0.94): eigene Geräte in TS, Go und Rust: Einladung mit `device` und Austausch der Roots (IG1, IG2), `devices` in `$invite` und `node.invite.renew` und in `held/<ref>.from` (IG3), `anywhere` als Standard (IG4), Erneuern bei einem anderen eigenen Gerät (IG5, IG11), gemeinsamer Widerruf mit `node.devices.revoke` (IG6), „Gerät verloren“ mit `admin.invites.lost`, `node.devices.lost` und `node.invite.gone` (IG7, IG8), Zulassung der Geräte und einladenden Knoten (IG9), Zustellen über offene Verbindungen (IG10), `admin.invites.devices` (IG12). Vektoren: `schema.json` mit 27 Beschreibungen. Tests: `invite-devices.test.ts`, `invite_devices_test.go`, `rust/tests/invite_devices.rs` (je Profil drei Knoten: Roots getauscht, B ruft bei L auf, Widerruf auf L wirkt sofort auf H, fremde Meldungen `403`, B erneuert bei L ohne H, Widerruf bei gestopptem H wartet und geht beim nächsten Kontakt hinaus, „H verloren“ entfernt den Root, B widerruft sein Gegen-Token und markiert H, H kann nichts mehr melden); Interop `interop/devices.ts` mit 48 Prüfungen. Nächste Schritte: 4c.7.

Erledigt 4c.7 (2026-12-22, ohne Änderung der SPEC): Befehl `alligator invite …` in `cli/src/invite.rs` über die Admin-API (68.6): `create` mit Text, Link `alligator://invite/…` und `--qr` (QR-Code aus 4.4), `ls`, `remove`, `revoke [--peer]`, `confirm` (live über `admin.invites.pending` mit Vergleichszahl, Antwort `j`/`n`, endet mit der Eingabe), `root`, `devices`, `lost` (Rückfrage oder `--yes`, danach je eigenes Gerät „benachrichtigt“ oder „wartet“ und die Zahl der wartenden Meldungen an Kontakte), `accept` (laufender Knoten über `admin.invites.accept`, sonst Identität aus `node.json` und `accept_invite_with` mit eigener Wählfunktion; die Verbindung zu A schließt der Befehl danach, IC8) und `node init --invite` (`appKey` und Profil aus der Einladung; `--group` setzt `invite.groups`, nötig für eine Geräte-Einladung). Ziel wie bei `node …`, sonst `node.json` im Ordner; bei `revoke` meint `--peer` den einlösenden Peer. Fehler beim Annehmen nennen alle Ursachen; Profil, `net` und Frist prüft der Befehl vor dem Wählen, und mit `confirm` zeigt B die Vergleichszahl schon vor dem Warten. Tests in `cli/tests/cli.rs`: erstellen mit QR, annehmen mit laufendem und gestopptem Knoten, widerrufen, löschen, bestätigen (ja, nein), `node init --invite`, Gerät und „verloren“, Fehlertexte. Befund: Eine Einladung trägt nur die Adressen des eigenen Records (öffentliche aus `listen`, `announce`, Relays); ein Knoten nur im LAN oder auf 127.0.0.1 erzeugt eine ohne Adresse, und das Annehmen wählt nur diese (keine Discovery), scheitert also. Der Befehl weist beim Erstellen darauf hin; ob das Annehmen dann mDNS oder `$lookup` nutzen soll, ist offen. Nächste Schritte: 4c.8 (App), 4c.9 (Abnahme).

Festgelegt für 4c.8 (Entscheid des Nutzers, 2026-12-22): Ein Recht gehört immer einem Gerät (Peer-ID), nie einer Person. Hauptansichten und Listen sagen „Gerät“ (Zugang: „Andere Geräte“ und „Meine Knoten“; die Wahl „Person oder Knoten“ ist bewusst entfallen, weil sie verwirrte); Einladungen listen Einlösungen je Gerät, die Bestätigung zeigt „Gerät …“, widerrufen wird je Gerät. In Details, Tooltips und Hilfe genauer „Gerät oder App (eigene Peer-ID)“: Eine Peer-ID gehört zu einer Instanz mit eigenem Seed, ein Computer kann mehrere haben (Knoten und App nebeneinander, oder je Netz bzw. App-Key einen Knoten); die Hilfe erklärt das beim Begriff Peer-ID. „Person“ steht nur im Knopf „Jemanden einladen“ und im Einladungsdialog; die Gegenseite beim Annehmen heißt „der einladende Knoten“.

Erledigt 4c.8 (2026-12-22): Einladungen in der App (`ui/`). „Einladen“ in Zugang und Übersicht: Gruppen aus `invite.groups` (daneben die Methoden der Gruppe), Notiz, Gültigkeit 15 min bis 7 Tage, Bestätigung (mit Hinweis, sie beim Versand über Chat oder E-Mail einzuschalten), gegenseitig; unter „Erweitert“ Einlösungen, Dauer der Rechte, App-Key mitgeben und „bei allen Knoten“. Ergebnis als QR-Code (Link in Großbuchstaben, aus `qr_text`), Restzeit, Link kopieren, Text verdeckt; ohne Adresse in der Einladung ein Hinweis. Sind Einladungen aus, trägt die App `invite` in `node.json` ein und startet einen von ihr gestarteten Knoten neu (für andere Knoten das Stück zum Eintragen). Bestätigen: `admin.invites.pending` live bei jedem einladenden Knoten; wartet eine Einlösung, kommt die App nach vorn und zeigt Notiz, Gerät (verdeckt wie sonst), Gruppen, Vergleichszahl und Restzeit, Ja/Nein über `admin.invites.confirm`. Liste unter Zugang → „Einladungen“ je Knoten mit Einlösungen (bis wann, Zahl), Widerrufen je Einlösung oder alle, Löschen. „Einladung annehmen“ mit Text oder Link: Einladender, Ablauf, Bits, Warnung bei anderem Profil, Gruppen zurück bei `mutual`, Vergleichszahl während des Wartens, danach Gruppen und Ablauf des Tokens aus `held/` und ob ein Gegen-Token zurückging. Assistent „Einem Netz beitreten“: neuer Knoten mit App-Key und Profil aus der Einladung (nur im Rust-Teil, die Oberfläche sieht den App-Key nie), freier Port, starten, verbinden, annehmen; „Eigenes Gerät hinzufügen“ mit `device`, beim beitretenden Gerät dessen `invite.groups`. Deep Link ohne neue Kiste (wie Autostart): Schema `alligator` unter HKCU bei jedem Start (Linux Desktop-Datei), ein zweiter Start gibt den Link über 127.0.0.1 mit einem Geheimnis aus der Datei `instance` (nur für den Benutzer) an die laufende App. Der alte Weg (Berechtigung von Hand signieren, Verbindungscode `alg1… alt1… key:…`) nur noch unter „Erweitert“; Hilfe „Einladen“, „Eigenes Gerät hinzufügen“, „Einladung annehmen“ neu, der alte Weg als „Berechtigung von Hand signieren“. Tests: `invitations.test.ts`, `invite-watch.test.ts`, `ui/src-tauri/tests/invites.rs` (Lesen, Knoten aus Einladung, `held/`, Link an die laufende App, Schema), `runner.rs` (Stopp mit offener Verbindung ohne Laufzeit). Prüfung mit zwei Knoten auf einem Rechner: `ui/scripts/invite-check.ts` (einschalten mit Neustart, einladen mit QR, beitreten mit Bestätigung per Zahl an beiden Enden gleich, zweite Einladung als Link an einen zweiten Start der App, annehmen, widerrufen, eigenes Gerät, stoppen; gemeinsame Teile mit `acceptance.ts` in `app-driver.ts`). Befunde: (1) Stoppen eines Rust-Knotens mit offener Verbindung brach die ganze App ab (Verbindungsmanager ruft `tokio::spawn` ohne Laufzeit, `rust/src/connmgr.rs` `set_on_going_away`; auch Tray und Beenden); in der App behoben, in der Bibliothek offen. (2) Ein Knoten ohne `announce` nimmt nur öffentliche Adressen in seinen Datensatz, Einladungen eines Knotens nur auf 127.0.0.1 oder im LAN ohne öffentliche Adresse haben deshalb keine Adresse (B findet A nur über mDNS oder Relay); die Prüfung trägt `announce` ein. Offen für EL7: private und Loopback-Adressen aus `listen` nehmen, wenn der Datensatz keine hat. (3) Unter `peer` kommen Bytes als Peer-ID-Text aus dem Rust-Teil; die App rechnet für `confirm` und `revoke` zurück. (4) Abnahme der App (`npm run acceptance -- --profile pq`): Schritte 1–29 grün, Schritt 30 (Protokoll) nicht: Sobald die App einen Knoten zusätzlich über das Netz verbindet (Schritte 19–24), enden alle Aufrufe über die lokale Verbindung zu ihm mit `502`, die App zeigt sie aber weiter als verbunden (vermutlich eine Verbindung je Peer im Verbindungsmanager von 4f); bei allen drei Sprachen, unabhängig von 4c.8. Vor 4c.8 brach die Abnahme schon bei Schritt 3 ab (Befund 1). (5) Einmal in fünf Läufen zeigte „Einladung annehmen“ nach einem Link an die laufende App den Inhalt der Einladung nicht an (Text da, kein Fehler); nicht nachgestellt. Nicht gemacht: QR-Code aus einem Bild lesen (bräuchte eine Kiste), Deep Link unter macOS, „Meine Geräte“ und „Gerät verloren“, Meldung des Betriebssystems bei wartender Bestätigung (nur Fenster nach vorn und Hinweis in der App). Beide Skripte stellen die Registrierung des Schemas nach dem Lauf wieder her. Nicht geprüft: QR-Code mit einem Handy gelesen, Deep Link unter Linux. Nächste Schritte: 4c.9.

Erledigt 4c.9 (2026-12-23, SPEC 0.116): Abnahme von Phase 4c, ein Befehl: `node interop/docker-nat.ts invite`. Er baut die Treiber `invitetest` (Go, Rust, TS) und startet 54 Szenarien aus `interop/nat-invite.ts`, je Szenario ein eigenes Netz aus `interop/nat-world.ts` (4f.8), acht zugleich, rund 3 min. A, der Einladende, sitzt hinter NAT2 und hält eine Reservierung bei R; die Eingeladenen sitzen hinter NAT1 und haben beim Relay nur `right("node.relay.connect")`. Alle 54 grün, in allen drei Sprachen und beiden Profilen:

| Kriterium | Geprüft | Ergebnis |
|---|---|---|
| Einladung ≤ 300 Zeichen | alle 9 Paare × 2 Profile, über das Relay und mit Portfreigabe | über das Relay 182 (`classic`) und 291 (`pq`), mit Portfreigabe 118 und 172 |
| B ruft nur die Methoden der Einladung auf | `chat.send` geht; `chat.secret`, `admin.status`, `admin.invites.ls` geben `403` | ja, über das Relay und direkt |
| Zweites Einlösen | ein anderer Peer mit demselben Code | `403` `invite`; derselbe Peer bekommt sein Token wieder |
| Abgelaufen, falscher Code | Einladung mit 60 s Frist nach dem Ablauf; zufälliger Code | `403` `invite`, derselbe Text |
| Falsche Codes gebremst | nach 5 Fehlversuchen über dasselbe Relay | `429` auch für einen gültigen Code und für einen anderen Peer über dieses Relay; über die direkte Adresse geht es weiter; wer schon eingelöst hat, behält seine Rechte (seit 4c.10 geht über ein Relay ein gültiger Code durch, RF5) |
| Symmetrisches NAT | Hole Punching scheitert | alles geht weiter über das Relay |
| Ohne Recht beim Relay | Gast ohne Token für R | `503` `inviting node unreachable` (AE5; seit 4c.10 mit Grund, mit `guests` gelingt es) |

Gemessen vom Lesen der Einladung bis zur Antwort des ersten erlaubten Aufrufs, alle 9 Paare, mittlerer von je drei Läufen (die Werte je Paar stehen in SPEC A.5):

| Weg | `classic` ms | `classic` kB | `pq` ms (mit Abrufen des Schlüssels) | `pq` kB |
|---|---|---|---|---|
| direkt (Portfreigabe bei A) | 4–65 | 3,8–4,9 | 6–116 | 29,9–31,7 |
| über das Relay | 9–89 | 7,3–8,9 | 13–156 | 50,3–52,5 |
| mit Hole Punching bis zum ersten direkten Aufruf | 10–159 | über R 9,3–13,1, zu A 3,4–4,4 | 16–223 | über R 47,0–55,0, zu A 18,6–19,9 |

Nur Go und Rust: direkt 4–8 ms, über das Relay 9–16 ms, bis direkt 10–19 ms. Last dabei: ein Szenario nach dem andern (`invite only redeem jobs 1 release`, ebenso `direct`), kein fremder Build und keine andere NAT-Umgebung; Prozessor im Mittel 17–31 % (Grundlast kurz vorher, ohne Messung, 22–36 %), loadavg im Container 1,0–2,2 bei 20 Kernen. Mit acht Szenarien zugleich und Builds daneben waren es bis 2,2 s. `release` baut den Rust-Treiber mit Optimierung; ohne sie brauchte Rust → Rust über das Relay 186 statt 9 ms (ein Lauf, bei mehr Last).

Dazu das Beispiel `examples/invite-chat` (zwei Knoten, gegenseitige Einladung, Nachrichten, README) und `interop/invite-chat.ts`, das es wirklich startet: Einladung annehmen, Nachrichten in beide Richtungen, ein dritter Knoten bekommt `403`, nach einem Neustart geht es ohne neue Einladung weiter. In der CI: die Abnahme in `nightly.yml`, das Beispiel in `ci.yml`.

Befunde (Präfix AE):

| Nr. | Befund | Stand |
|---|---|---|
| AE1 | **Relay-Adresse doppelt**: Hinter einem NAT nennt auch der eigene Record die Relays; die Einladung enthielt die Adresse deshalb zweimal (`classic` 260 statt 182 Zeichen). Alle drei Sprachen. SPEC 2 verlangt „ohne doppelte“. | behoben, Test je Sprache |
| AE2 | **Go im Profil `pq` über ein Relay nicht erreichbar**: Die Verbindung, die nur den statischen Schlüssel abruft (4.1), endete in Go hart. Über das Relay überholte der Abbruch die Antwort mit dem Schlüssel; kein neuer Peer kam durch. TCP liefert in diesem Fall trotzdem aus, darum fiel es bisher nicht auf. TS und Rust waren richtig. | behoben, Test je Sprache; SPEC 4.1 und 13.3 sagen es jetzt |
| AE3 | **Laufende Aufrufe gingen beim Hole Punching verloren**: Gelang es, schloss der Anrufer die Verbindung über das Relay sofort; ein Aufruf, der dort noch lief, endete mit `502`. Alle drei Sprachen. SPEC 13.4 verlangt das Ende mit `$goaway` (Grund 4), sobald sie leer ist. Aufgefallen in 1 von 54 Szenarien; ein Aufruf von 1 s verlor seine Antwort in jeder Sprache. | behoben, Test je Sprache |
| AE4 | **`403` unter Last** (wie AW9): Ein Aufruf mit gültigem Recht bekam in zwei Szenarien zugleich `403`, als die Maschine stark belastet war. Vermutlich die 5 ms Zeitgrenze für Datalog; nachstellen ließ es sich nicht, weder mit 1 ms in einem Szenario noch mit 5 ms und nur einem Prozessor für alle sechs. Die Abnahme setzt jetzt wie alle Tests `datalogTimeMs: 1000`. | Ursache nicht bewiesen; Vorschlag aus AW9 gilt weiter |
| AE5 | **Eine Einladung bringt kein Recht beim Relay mit**: Wer noch zu keinem Netz gehört, das R vertraut, erreicht einen Einladenden nur dann, wenn er direkt erreichbar ist. Die Meldung `inviting node unreachable` nennt den Grund nicht. | Entschieden 2026-12-23: Schalter am Relay, umgesetzt in 4c.10 (68.9) |
| AE6 | **Keine Funktion der Bibliothek zum Einladen**: Ein laufender Knoten kann Einladungen annehmen (`acceptInvite`), aber nur über die Admin-API erstellen. Das Beispiel ruft deshalb `admin.invites.create` über den lokalen Transport des eigenen Knotens. Vorschlag: `createInvite` / `CreateInvite` / `create_invite` für einen laufenden Knoten, mit denselben Prüfungen. | Vorschlag |
| AE7 | **Antwort und sanftes Schließen in Go und Rust**: Ein beendeter Aufruf zählt schon nicht mehr als offen, bevor seine Antwort in der Warteschlange steht. Schließt ein anderer Thread die Verbindung genau dazwischen, ginge die Antwort verloren. Nur im Code gesehen, nie beobachtet. | offen, Vorschlag: erst einreihen, dann austragen |

### 68.8 Offene Fragen

1. **Neuer Einladungs-Root** (nach Verlust oder regelmäßig): Bisher nur durch Löschen der
   Datei; alle Tokens werden bei den anderen Knoten ungültig, sobald der alte Root dort
   entfernt ist. Braucht es `admin.invites.rotate` mit Übergangszeit?
2. **Webseite für Links** unter der eigenen Domain (`https://…/i#ali1…`, das Geheimnis nur
   im Fragment), damit ein Link auch ohne installierte App etwas Sinnvolles zeigt? Oder nur
   eigene Schemata?
3. **QR-Code mit der Kamera scannen** in der Desktop-App (Bibliothek zum Lesen) oder nur
   Bild aus Datei und Einfügen?
4. **Standardwerte**: 24 h für die Einladung und 90 Tage für das Token, `confirm` aus.
   Lieber 1 h und `confirm` an, wenn ein Link (nicht ein QR-Code vor Ort) geteilt wird?
5. **`net` im Befehl standardmäßig an?** Für „neues Gerät ins eigene Netz“ nötig, für
   Dienste einer Anwendung unnötig; der `appKey` ist kein starkes Geheimnis (2), steht aber
   dann in jedem abgefangenen Link.
6. **A schläft** (Handy im Hintergrund): Einlösen und Erneuern brauchen A online. Reicht
   das für den Messenger, oder kommt später ein Briefkasten bei einem Relay, der den Aufruf
   aufhebt, bis A wieder da ist?
7. **Widersprüchliche Verlustmeldungen** (EL25): Meldet ein Dieb mit H zuerst L als verloren,
   sperrt er L bei Kontakten aus, die die Meldung von H zuerst bekommen. Reicht „neu einladen“,
   oder braucht eine Verlustmeldung eine zweite Bestätigung (z. B. vom Haupt-Root oder von
   einem zweiten eigenen Gerät), wenn es mehr als zwei Geräte gibt?
8. **Relay für Eingeladene** (AE5): Wie kommt jemand ohne Recht beim Relay zum Einladenden?
   **Entschieden vom Nutzer 2026-12-23:** ein Schalter am Relay, standardmäßig aus (68.9), umgesetzt in 4c.10.

### 68.9 Schritt 4c.10: Relay für Eingeladene (umgesetzt, SPEC 0.125)

**Ziel:** Wer nur den Text einer Einladung hat, erreicht den Einladenden auch dann, wenn dieser
nur über ein Relay erreichbar ist. Bisher braucht er dafür schon ein Recht beim Relay (AE5). Der
Betreiber des Relays schaltet das ausdrücklich ein, denn es trägt dann auch Verkehr von
Unbekannten. Ein Relay-Token in der Einladung wäre die Alternative; es passt nicht in die 300
Zeichen.

Die Zahlen in dieser Tabelle waren Vorschläge; was sich beim Bauen geändert hat, steht darunter. Grundlage ist die Messung aus 4c.9: Einlösen
und Hole Punching brauchen über das Relay höchstens 55 kB (`pq`).

| Nr. | Punkt | Vorschlag |
|---|---|---|
| RF1 | Schalter | `"relay": {"serve": true, "guests": false}` in `node.json`. `guests` ist `true` oder `false`, Standard `false`; `true` ohne `serve` ist ein Fehler. In `admin.config.get`, nicht in `.set`. |
| RF2 | Was ein Gast darf | Nur `node.relay.connect`, und nur zu einem Peer mit Reservierung. `node.relay.reserve` und `node.relay.accept` brauchen weiter ein Recht. Im geschlossenen Modus (8.10) beantwortet das Relay diesen einen Aufruf vor der Zulassung; solange er läuft, ruht die Frist, wie bei `$invite`. Zuerst holt es die Tokens des Peers: Wer das Recht hat, bekommt nie die Grenzen für Gäste. |
| RF3 | Grenze je Gast-Verbindung | 256 KiB in beiden Richtungen zusammen und 180 s. Das reicht auch mit `confirm` (A wartet höchstens 110 s) und einem gescheiterten Hole Punching (15 s). Danach endet sie mit einem eigenen Text, nicht mit dem allgemeinen `503`. |
| RF4 | Grenzen am Relay | Neue Gast-Verbindungen: 4 pro Minute je IPv4-Adresse bzw. IPv6-/64. Gleichzeitig: 4 je Ziel und 32 insgesamt, also höchstens 8 MiB auf einmal unterwegs. Darüber `429`. Peers mit Recht zählen nicht mit und werden nie verdrängt. |
| RF5 | **Bremse bei A, Bedingung für den Schalter** | Verbindungen über ein Relay zählen bei `$invite` gemeinsam (EL11): Nach 5 falschen Codes bekommt jeder über dieses Relay 10 min lang `429`, auch mit gültigem Code. Heute kann das nur, wer ein Recht beim Relay hat; mit `guests` könnte es jeder, der die Peer-ID von A kennt. Vorschlag: Über ein Relay bremst A nur noch falsche Codes, ein gültiger geht durch. Raten bleibt aussichtslos (16 zufällige Byte), und die Prüfung kostet einen Hash. Die Grenzen im Knoten (4 zugleich, 60 pro Minute) treffen auch gültige Codes und brauchen einen eigenen Anteil je Relay. |
| RF6 | Meldungen | B erfährt den Grund: Das Relay lässt keine Gäste zu, die Grenze ist erreicht, oder A hat keine Reservierung. Heute heißt alles `inviting node unreachable`. Das hilft auch ohne den Schalter. |
| RF7 | Nach dem Einlösen | Gelingt das Hole Punching, braucht B das Relay nicht mehr. Sonst (symmetrisches NAT) bleibt B auf kurze Gast-Verbindungen beschränkt; für dauernden Verkehr braucht B ein eigenes Recht beim Relay. Das muss in der Anleitung stehen. |
| RF8 | Was es verrät | Ein Gast kann erkennen, ob ein Peer mit bekannter Peer-ID gerade eine Reservierung hat. RF4 bremst das Abfragen. Das Relay zählt Gäste getrennt, ohne Peer-IDs (14.3). |

**Fertig heißt:** in TS, Go und Rust mit Tests in allen drei; SPEC 13.3, 8.10, 9.2 und 11.4 samt
Konfig-Vektoren; der Schalter und RF7 in der Anleitung auf der Website erklärt. Die Abnahme
`node interop/docker-nat.ts invite` bekommt Szenarien ohne Recht beim Relay: mit `guests`
gelingt das Einlösen in beiden Profilen, ohne den Schalter nennt B den Grund. Dazu die Grenzen aus
RF3 und RF4, und dass fünf falsche Codes eines Gastes einen gültigen Code nicht sperren (RF5). R
läuft dabei in allen drei Sprachen; bisher war es immer Go.

**Zustimmung von A:** Soll A beim Reservieren zustimmen müssen, dass Gäste zu ihm dürfen?
Umgesetzt wie empfohlen: nein. A ist dann erreichbar wie ein Knoten mit öffentlicher Adresse, und davor
schützen der geschlossene Modus und die Grenzen aus 9.2 und RF4.

Festgelegt beim Bauen (alles in SPEC 0.125):

| Nr. | Punkt | Festlegung |
|---|---|---|
| RF9 | **Wie ein Gast die Methode findet** | Im geschlossenen Modus zeigt das Relay einem nicht zugelassenen Peer kein Manifest, der Wählende kennt also die ID von `node.relay.connect` nicht. Ein Relay mit Gästen setzt darum `features` Bit 3 im HELLO; dann gelten die festen IDs 64 und 59. Der Rest des Manifests bleibt verdeckt. |
| RF10 | **`node.nat.observed` auch für Gäste** | Anders als in RF2: Ohne die eigene öffentliche Adresse scheitert das Hole Punching, und gerade das soll den Gast vom Relay wegbringen (RF7). Verraten wird nur, was der Gast selbst ist. |
| RF11 | **Andere Zahlen als in RF4** | 10 Versuche pro Minute und Quelle statt 4; gleichzeitig 4 je Quelle, 8 je Ziel (statt 4), 32 insgesamt. Im Profil `pq` braucht schon ein erstes Verbinden zwei weitergeleitete Verbindungen (Schlüssel abrufen, Handshake), und mehrere Geräte hinter einer IPv4-Adresse sind normal: Mit 4 pro Minute käme das dritte nicht durch. Die Grenze je Quelle liegt unter der je Ziel, damit eine Adresse nicht alle Plätze eines Ziels belegt. Ein Versuch zählt auch ohne Reservierung (RF8). 256 KiB und 180 s bleiben. |
| RF12 | **RF5 genauer** | „Gültig“ heißt: Dieser Peer bekäme mit dem Code ein Token. Verbrauchte und abgelaufene Codes zählen als falsche. Für direkte Verbindungen bleibt die Bremse, wie sie war. |
| RF13 | **Antwort nach 10 s** | Ein Relay ohne Gäste im geschlossenen Modus sagt einem Fremden nichts (8.10). Den Grund erfährt B darum erst nach der Frist der Zulassung, im Test nach gut 10 s. Schneller ginge es nur, wenn das Relay mehr über sich verriete. |

Erledigt 4c.10 (2026-12-23, SPEC 0.125): RF1–RF8 in TS, Go und Rust (`guests.ts`, `guests.go`, `guests.rs`), mit Tests in allen drei, vier neuen Konfig-Vektoren, Meldungen im Befehl und in der App (fünf Sprachen) und drei neuen Schritten in der Anleitung „Einladungen“ der Website (mit `serve`, `guests`, RF7; durchgespielt auf 127.0.0.1). `node interop/docker-nat.ts invite` hat jetzt 69 Szenarien, davon 15 neue, und alle sind grün; das Relay läuft reihum in Go, Rust und TS. `refuse` ist an RF5 angepasst.

| Kriterium | Szenario | Ergebnis |
|---|---|---|
| Einlösen ohne Recht beim Relay | `guest`, beide Profile × 3 Sprachen fürs Relay | gelingt; danach gehen die Methoden der Einladung, auch nach der Frist der Zulassung; mit Hole Punching direkt, auch nachdem das Relay beendet ist |
| Ohne den Schalter der Grund | `token`, beide Profile × 3 | `503` `relay lets no guests through` nach 10,0–10,2 s |
| Zeit einer Gast-Verbindung | `time`, `classic` × 3 | endet nach 180 s; ein neuer Aufruf verbindet wieder; ein Peer mit Recht bleibt verbunden |
| Bytes und Zahl der Gäste | `limits`, beide Profile × 3 | Ende nach 256 KiB; über der Zahl je Quelle `relay busy`; ein Peer mit Recht kommt weiter durch |
| Fünf falsche Codes sperren einen gültigen nicht | `refuse`, beide Profile × 3 | über das Relay geht der gültige durch, falsche bekommen `429`; direkt bleibt die Bremse |
| Bytes beim Gast bis zum ersten Aufruf | `guest` | 4,3–4,9 kB (`classic`), 36,2–36,7 kB (`pq`); mit eigenem Recht 7,2–9,2 und 50,1–52,1 kB |

Zeiten stehen hier nicht: Der Lauf war unter Last (loadavg 1,8 bis 12,5, acht Szenarien gleichzeitig, Rust ohne Optimierung). Die Werte aus 4c.9 gelten weiter; der Weg ist derselbe.

Befunde:

| Nr. | Befund | Stand |
|---|---|---|
| RF14 | **Daten eines wartenden Aufrufs gingen verloren**: Bis die Tokens geladen sind, stellt ein Knoten Aufrufe zurück (8.10). Was der Aufrufer dazu schon schickte, verwarf er als „unbekannte ID“, ebenso einen Abbruch; der Aufruf lief später trotzdem. Alle drei Sprachen. Das betraf jeden Stream, der gleich nach dem Verbinden begann, z. B. mit einem Manifest aus dem Cache. Aufgefallen ist es erst hier: Ein Peer mit Recht kam an einem Relay mit Gästen manchmal nicht durch und wartete 10 s. | behoben, Test je Sprache; SPEC 8.10 |
| RF15 | **Rust: Die Frist ruhte nach einem abgebrochenen `$invite` weiter**, bis zu 120 s statt bis zum Ende des Aufrufs. | behoben |
| RF16 | **B vergisst die Adresse des Einladenden**: Endet die Verbindung, scheitert der nächste Aufruf mit „keine Adresse“, wenn die Anwendung die Adressen aus der Einladung nicht selbst mitgibt (wie `examples/invite-chat`). Bei Gästen fällt das auf, weil ihre Verbindung nach 3 min endet. Auch das Erneuern (EL17) wartet nur auf eine offene Verbindung. Vorschlag: Beim Annehmen die Adressen in `held/<ref>.from` merken und als Hinweise für diesen Peer benutzen, wie die unter `peers`. | Vorschlag |
| RF17 | **Der Grund nur beim ersten Versuch**: Wer es gleich nach einem Fehlschlag noch einmal versucht, bekommt während der Wartezeit des Verbindungsmanagers (VM8, ab 1 s, nach vielen Fehlschlägen bis 5 min) den allgemeinen Text statt des Grundes. Daran scheiterte manchmal auch der Rust-Test `redeem_over_a_relay`: Er versuchte es nach 1,1 s wieder, die Wartezeit dauert aber bis 1,2 s (±20 %). Mit ausgegebenem Fehler waren 11 von 32 Läufen rot, alle mit `backoff`. Die Tests in TS und Go warteten gleich lang. | Erledigt 2026-12-24 in SPEC 0.133 (13.1, 13.3), in TS, Go und Rust: Der Verbindungsmanager merkt sich den Grund des letzten Versuchs, `backoff` nennt ihn, und das Annehmen einer Einladung gibt ihn weiter. Die Tests lösen jetzt zweimal gleich nacheinander ein und verlangen beide Male den Grund |
| RF18 | **Der Befehl verlor den Grund**: `invite accept` und `node init --invite` bei angehaltenem Knoten meldeten immer „nicht erreichbar“, weil der Befehl selbst wählt und den Fehler falsch in Text umwandelte. Aufgefallen beim Durchspielen der Anleitung. | behoben, Test in `cli/tests/cli.rs` |
| RF19 | **Mit App-Key passt keine Relay-Adresse in eine `pq`-Einladung**: Peer-ID, Code und Relay-Adresse brauchen schon 291 der 300 Zeichen. Mit `--net` oder `--device` wird die Adresse übersprungen (Abschnitt 2), und niemand erfährt es; hinter einem Router ist die Einladung dann nutzlos. Die Anleitung lässt `--net` darum weg und gibt den App-Key bei `node init` an. Für `--device` gibt es über ein Relay noch keinen Weg. | Warnung erledigt 2026-12-23, SPEC 0.127 (vom Nutzer entschieden); die Grenze von 300 Zeichen bleibt. Offen: ein Weg für `--device` über ein Relay, z. B. eine höhere Grenze für solche Einladungen (QR Version 11) |
| RF20 | **Langer DNS-Name fehlt ohne Warnung**: Passt eine angekündigte Adresse mit langem DNS-Namen (`announce`) nicht in die Einladung, die kurze Adresse aus `listen` (LAN oder `127.0.0.1`) aber schon, warnen Befehl und App nicht: Eine direkte Adresse steht ja darin. Von außen kommt das andere Gerät damit nicht durch. Aufgefallen beim Ansehen der Warnung zu RF19 in der App; selten, denn in `pq` mit App-Key ist Platz für rund 60 Bytes Adresse. | Offen. Vorschlag: auch warnen, wenn eine öffentliche Adresse fehlt und nur private oder Loopback-Adressen in der Einladung stehen |
| RF21 | **App hängt nach einem Link** (gefunden am 2026-12-23 bei der Prüfung von 4d.4): Startet Windows die App ein zweites Mal mit `alligator://invite/…`, blieb die laufende App in 6 von 9 Läufen zwischen 6 und 75 s stehen und machte dann richtig weiter; `invite-check.ts` scheiterte dreimal an der Frist von 20 s. Ab 22:00 Uhr trat es in keinem Lauf mehr auf, weder mit noch ohne 4d.4. Gemessen: In einem Lauf mit 52 s war der Hauptfaden der App frei; die WebView antwortet beim zweiten Start immer etwa 2 s lang nicht. Am 2026-12-24 wieder da, in 8 von 14 Läufen. | Erledigt 2026-12-24: Das Fenster entsteht erst, wenn klar ist, dass die App weiterläuft (`"create": false` in `tauri.conf.json`, angelegt in `setup` nach `deeplink::forward`). Der zweite Start gibt nur noch den Link weiter und legt keine zweite WebView an. Gemessen direkt nacheinander: vorher 4 von 8 Läufen mit Hänger (10 bis über 60 s, zwei davon rot), nachher 0 von 26, auch neben einem Rust-Bau; Schritt 6 dauert 1 bis 4 s. Warum eine zweite WebView die erste anhält, ist nicht geklärt; es ist Verhalten von WebView2. Dabei gesehen, nicht wiederholbar (1 von 40 Läufen): Der Dialog einer neuen Einladung schloss sich von selbst |
| RF22 | **Mitte und Liste zeigten verschiedene Knoten** (App, beim Ansehen der Demo 2026-12-23): Startete ein Knoten neu, etwa durch den Schalter für das lokale Netz, blieb er links markiert, die Mitte sprang aber auf den ersten anderen Knoten. Ebenso beim Klick auf einen gestoppten Knoten. Links zählte der gestartete Knoten, in der Mitte nur die Verbindung. | Erledigt 2026-12-23: Die Auswahl merkt sich einen hier gestarteten Knoten auch ohne Verbindung (`waiting` in `selection-service.ts`). Die Mitte zeigt dann seinen Namen und Zustand und danach wieder ihn. Ein gerade gestarteter Knoten wird ausgewählt. Links ist immer der Knoten markiert, den die Mitte zeigt. |
| RF23 | **Die Mitte scrollte nicht** (App, gemeldet vom Nutzer 2026-12-23): War eine Seite unter „Knoten“ oder „Zugang“ länger als das Fenster, etwa eine Methode mit langer Antwort und der Lastverteilung darunter, kam man nicht bis zum Ende. Der Rahmen schnitt die Mitte ab. | Erledigt 2026-12-23: Der Rahmen (`Shell.tsx`) lässt die Mitte scrollen, beim Wechsel des Bereichs beginnt sie oben. Die App-Abnahme prüft es mit dem Mausrad in beiden Bereichen. |
| RF24 | **Einstellungen eines Knotens waren eine Textliste** (App, Wunsch des Nutzers 2026-12-23): „Einstellungen im Betrieb“ zeigte `schlüssel=wert` und ein Textfeld. Man musste Namen und erlaubte Bereiche kennen, und dass eine Änderung erst nach einem Neustart gilt, stand nicht da. | Erledigt 2026-12-23: Formular mit Schaltern, Auswahl und Schiebereglern (`config-panel.tsx`, `config-form.ts`), Bereiche und Standardwerte aus dem Schema von `node.json`. Ein Regler springt über runde Werte, das Zahlenfeld daneben nimmt jeden erlaubten; ein Knopf stellt den Standard wieder her. Seltenes und „Alles als Text“ unter „Mehr Einstellungen“. Gesendet wird nur, was geändert ist; einen hier gestarteten Knoten startet die App auf Wunsch gleich neu. Metadaten-Stufe 2 bietet sie nicht an, weil ein Knoten damit noch nicht startet (G4). |
| RF25 | **Auskunft ließ sich nicht herunterladen** (App, 2026-12-23): Der Text unter „Gespeicherte Daten über Geräte“ versprach es, einen Knopf gab es nicht. | Erledigt 2026-12-23: „Speichern unter“ unter der Auskunft, mit den Mitteln von `bytes.save`. Die Datei ist vollständig, auch wenn die App IDs verbirgt. |
| RF26 | **Auskunft und Löschung sind nicht vollständig** (gefunden 2026-12-23 beim Lesen von `privacy.ts`, `privacy.go`, `privacy.rs`): Es fehlen `invites/devices` (eigene Geräte und wartende Meldungen, seit 0.94), `held/<ref>.from` (einladender Knoten und seine Geräte, seit 0.86) und `peers` in `node.json` (seit 0.112). 14.4 verlangt jeden Speicher mit Personendaten in beiden Methoden. Widerrufe zählt nur die Löschung, die Auskunft nennt sie nicht. | Erledigt 2026-12-24 in SPEC 0.130 (14.1, 14.3, 14.4, Anhang C), in TS, Go und Rust gleich. `privacy-export` hat neu `devices`, `reports`, `from`, `config`, `records`, `attempts`, `revocations` und `dht-verify`; die Löschung nimmt Adress-Record und gescheiterte Verbindungen weg und zählt den Rest unter `retained`. Ein Test je Sprache erinnert an neue Speicher. Alle geprüften Speicher und die Festlegungen: PV9–PV23 (Abschnitt 44) |
| RF27 | **Übersicht zählte neu gestartete Knoten doppelt** (App, gefunden 2026-12-23 von der Abnahme zu RF24): Nach einem Neustart, auch durch den Schalter für das lokale Netz oder die Auslastung, blieb der alte Start als gestoppter Knoten in „Gestartete Knoten“ (3/6 statt 3/3) und als eigene Zeile stehen. | Erledigt 2026-12-23: Die Übersicht nimmt wie die Liste der Knoten je Knoten nur den neuesten Start (`newestRuns`). Die App-Abnahme prüft beide Zahlen. |
| RF28 | **Der Grund eines Relays kam zu spät** (gefunden 2026-12-24): Nimmt das Ziel den Wunsch nicht an, antwortet das Relay nach 10 s mit `not accepted`. Der Handshake des Wählenden gibt aber auch nach 10 s auf, einen Augenblick früher. `peer not at the relay` (13.3) kam in diesem Fall nie an: 0 von 8 in jeder Sprache. TS und Go brachen den Aufruf beim Relay dann auch noch ab. Anlass der Suche war der Test `redeem_over_a_relay` mit dem Stand 4c5af7f; der hat eine andere Ursache: 6 von 40 rot, jedes Mal in der Wartezeit des Verbindungsmanagers (VM8, RF17), seit CI18 (5) 0 von 40. | Behoben 2026-12-24 in TS, Go und Rust: Kam vom Ziel noch nichts, wartet der Wählende nach dem Scheitern bis zu 500 ms auf das Ende des Aufrufs, dann bricht er ab. Danach 8 von 8 je Sprache, nach 10,00–10,03 s. Auf der Leitung ändert sich nichts. Test je Sprache mit künstlicher Uhr (in Rust `test-util` von tokio, nur für Tests) |

Erledigt RF19 (2026-12-23, SPEC 0.127): `admin.invites.create` nennt in `omitted` die Adressen, die nicht
hineinpassten, in TS, Go und Rust (`omittedAddrs`, `OmittedAddrs`, `omitted_addrs`), mit Tests in beiden
Profilen. Der Befehl (de, en) und die App (fünf Sprachen) warnen in drei Teilen: was fehlt, was das heißt
und was hilft. Ohne den Schlüssel, also bei älteren Knoten, bleibt alles wie bisher.

Wann gewarnt wird: wenn ein Relay weggelassen wurde und keines in der Einladung steht, oder wenn gar keine
Adresse hineinpasste. Steht ein Relay darin und fehlen nur direkte Adressen oder ein zweites Relay, bleibt
es still: In `pq` ist das der Normalfall, und das andere Gerät kommt trotzdem durch.

Erledigt PV19 (2026-12-24, SPEC 0.132; Befund aus RF26, Abschnitt 44): Zähler je IP-Adresse bleiben nicht
mehr bis zum Neustart im Arbeitsspeicher. Einmal pro Minute entfernt der Knoten, was nichts mehr begrenzt,
in TS, Go und Rust gleich (`sweepGate`, `sweepDialLimits`, `sweepInviteBrake`). Die Zähler für eingehende
Verbindungen räumt jeder Listener selbst auf, also auch bei Knoten ohne `node.json`; den Rest räumt der
laufende Knoten auf. Die Prüfung vorab ergab:

| Zähler | Bisher | Eintrag weg nach |
|---|---|---|
| `limits.rate` (Handshakes pro Sekunde) | wie in PV19 beschrieben | 1 s, dazu höchstens 1 min |
| `limits.keyFetches` (Abruf statischer Schlüssel) | wie beschrieben | 1 min, dazu höchstens 1 min |
| eigene Versuche je Ziel-IP | wie beschrieben, aber es gibt zwei davon: eine zweite Tabelle für die Prüfungen der DHT (4d.5) | 1 min, dazu höchstens 1 min |
| falsche Einladungs-Codes | anders als beschrieben: gar kein Aufräumen, auch nicht ab 10 000 Einträgen. Ebenso die Anteile je Relay (mit dessen Peer-ID) | 10 min, dazu höchstens 1 min; Anteile 1 min, dazu höchstens 1 min |

Die Schwelle von 10 000 Einträgen bleibt für den Fall, dass innerhalb einer Minute sehr viele Adressen
kommen. Die Bremse für Einladungen gehört jetzt zum Knoten (`NodeSetup`) statt zu ihrem Handler, damit der
Knoten sie aufräumen kann.

Erledigt PV24 (2026-12-24, SPEC 0.132; gefunden bei PV19): Weitere Zähler räumten nur auf, wenn wieder
jemand kam. Jetzt gehen sie beim selben Aufräumen mit, in TS, Go und Rust gleich:

| Zähler | Bisher | Eintrag weg nach |
|---|---|---|
| Versuche von Gästen am Relay (`sweepGuests`) | beim nächsten Versuch eines Gastes | 1 min, dazu höchstens 1 min |
| Anfragen an die DHT und `store` (`dhtGuardSweep`) | bei der nächsten Anfrage | 1 s bzw. 1 min, dazu höchstens 1 min |
| `node.nat.punch` (`sweepPunch`), je Peer-ID | wenn derselbe Peer wiederkommt | 1 min, dazu höchstens 1 min |
| Kandidaten aus `node.nat.punch`, mit den IP-Adressen der Gegenseite | beim nächsten Aufruf | 10 s, dazu höchstens 1 min |
| `node.nat.dialback` (`sweepDialbacks`), je Peer-ID mit IP-Adresse und Port | beim nächsten Aufruf | 1 min, dazu höchstens 1 min |

Die letzten beiden standen nicht im Befund und kamen beim Umsetzen dazu. Die DHT räumt ihr Dienst selbst
auf (er läuft dafür schon einmal pro Minute), den Rest der laufende Knoten.

- SPEC 14.3 nannte für die DHT höchstens 1 min. Jetzt gilt dort die Regel aller Zähler, bei `store` also
  höchstens 2 min. Genau 1 min bräuchte einen eigenen Timer am Ende jedes Fensters.
- Gescheiterte Prüfungen der DHT (`dht-check`) bleiben, wie SPEC 14.3 es beschreibt: bis zur nächsten
  gelungenen, höchstens 10 000. Ihre Zahl je IP-Adresse geht nach 1 h weg (PV23).

## 69. Phase 4d: Eigene DHT (SPEC 2, 13.1; Skizze in 20.3)

Wunsch (2026-12-21): Eine eigene Kademlia-ähnliche DHT **nur für das eigene Netz** (gleicher
`appKey`), zusätzlich zu mDNS. pkarr-Relays bleiben nur selbst betrieben. Die Mainline-DHT
von BitTorrent kommt als **eigener Schalter, standardmäßig aus** dazu (Wunsch 2026-12-21,
ersetzt „nie die Mainline-DHT“; DH21–DH24). Ziel: Ein Knoten findet jeden anderen Knoten seines Netzes **nur mit der
Peer-ID**, auch wenn beide hinter NAT sitzen, ohne zentralen Server und ohne dass jemand
ohne `appKey` mitlesen oder mitmachen kann.

### Ziele und Abgrenzung

- Die DHT speichert genau eine Art von Wert: den **Adress-Record** eines Peers (2), signiert,
  verschlüsselt und unter einem täglich wechselnden, verdeckten Schlüssel. Kein allgemeiner
  Schlüssel-Wert-Speicher, keine Anbieter-Einträge („wer bietet Methode X an“, siehe DQ6),
  kein Finden von Relays (Relays nur aus der konfigurierten Liste, 14.2).
- Sie ergänzt Cache, mDNS, pkarr und `$lookup` (2) und ersetzt keines davon. mDNS bleibt für
  das LAN, `$lookup` für bekannte Peers.
- **Mainline-DHT** (BitTorrent, weltweit, fremde Knoten) nur auf ausdrücklichen Wunsch
  (`"mainline"`, Standard aus, DH21): Der Knoten legt sein pkarr-Paket unter einem täglich
  wechselnden, verdeckten Schlüssel direkt in die Mainline-DHT, als reiner Client. Für Netze
  ohne eigene erreichbare Knoten und ohne eigenen pkarr-Relay. Unabhängig von `dht` und
  `pkarr` schaltbar; die eigene DHT bleibt der Weg für Netze, die keine fremden Knoten wollen.
- Knoten hinter NAT nehmen als **Client** teil: Sie suchen und veröffentlichen ihren Record
  (mit Relay-Adressen aus 4b.4), werden aber nicht in fremde Routing-Tabellen aufgenommen.
  Gefunden werden sie über ihren Record, verbunden über Relay und Hole Punching (13.3, 13.4).
- Standardmäßig **aus** (wie pkarr, 14.2). Eingeschaltet ist sie ohne weitere Konfiguration
  benutzbar, wenn mindestens ein Knoten des Netzes erreichbar ist.
- Eigene Umsetzung in TS, Go und Rust ohne Bibliothek (wie mDNS und pkarr), gemeinsame
  Vektoren, kein libp2p.

### Warum nach Phase 4b, und warum der Schutz gegen Sybil und Eclipse standardmäßig aus ist

- **Kademlia lebt von erreichbaren Knoten.** In eine Routing-Tabelle gehört nur, wer
  unaufgeforderte Pakete annimmt. Ohne die Erreichbarkeit aus 13.2 weiß ein Knoten nicht,
  ob er Server sein kann; Knoten hinter NAT würden die Tabellen mit toten Kontakten füllen.
  Und der Record eines Knotens hinter NAT nützt erst etwas, seit er Relay-Adressen enthält
  (4b.4) und Hole Punching danach direkt verbindet (4b.5). Deshalb 4d nach 4b.
- **Der starke Schutz braucht Verbindungen zu jedem Kontakt.** Gegen Sybil hilft nur, dass
  ein Kontakt etwas vorweist, das man nicht beliebig oft erzeugen kann: hier ein Token eines
  Roots des Netzes. Das prüft der Knoten über eine normale Alligator-Verbindung (Noise,
  HELLO, Authorizer). Dafür muss jeder Kontakt per TCP erreichbar sein, also wieder 4b.
- **Standardmäßig aus**, weil
  1. nur Teilnehmer mit `appKey` überhaupt Pakete der DHT erzeugen können (DH4). Fremde
     scheitern wie beim Handshake (9.1). Sybil und Eclipse sind also Angriffe von innen (A4);
  2. der Schaden auch ohne Schutz auf **Verweigerung** begrenzt ist: Records sind doppelt
     signiert (DH8), ein Angreifer kann einen Peer höchstens unauffindbar machen, nie auf
     falsche Adressen lenken. Dann helfen weiter `$lookup`, pkarr und der Cache;
  3. der Schutz kostet: je Kontakt ein Handshake (im Profil `pq` 4,7 KB warm, 9,6 KB kalt),
     und jeder Server-Knoten braucht ein Token mit `node.dht.join`, also Arbeit für den Admin;
  4. die meisten Netze klein sind (unter 100 Knoten), mit wenigen, bekannten Teilnehmern.
- **Immer an** ist der Grundschutz, weil er fast nichts kostet: Verschlüsselung mit `k_dht`,
  signierte Kontakte, Aufnahme nur nach eigener Probe, höchstens 2 Kontakte pro /24 bzw. /48
  und Bucket, alte Kontakte werden nicht verdrängt, Grenzen pro IP, verdeckte Schlüssel.
- **Als Option** (DH14) für große Netze oder Netze, deren `appKey` weit verteilt ist (z. B. in
  einer App): `"verify": true` nimmt nur Kontakte mit Token auf, `"paths": 3` sucht über
  getrennte Pfade (S/Kademlia).

### Bedrohungen

| Angreifer | Ziel | Grundschutz (immer) | Option |
|---|---|---|---|
| Fremder ohne `appKey` | mitmachen, suchen, mitlesen | jedes Paket mit `k_dht` verschlüsselt (DH4); falsche Pakete werden still verworfen, es gibt keine Antwort | – |
| Lauscher auf dem Weg, ohne `appKey` | Pakete wiederholen, Opfer per gefälschter Absender-IP fluten | Zeitfenster ± 60 s und Speicher der Nonces (DH5); Antwort höchstens 3× so groß wie die Anfrage (DH5) | – |
| Teilnehmer mit `appKey` | falsche Adressen unterschieben | Eintrag mit verdecktem Schlüssel signiert (DH8), Record darin mit dem Schlüssel des Peers (2); danach prüft Noise den Schlüssel | – |
| Teilnehmer mit `appKey` | alten Record wieder einspielen, fremde Einträge überschreiben | Speicher nimmt nur höhere `seq` unter gültiger Signatur (DH9) | – |
| Teilnehmer mit `appKey` | Speicher füllen | Grenzen pro IP und insgesamt (DH16), nur Knoten nahe am Schlüssel speichern (DH9) | – |
| Teilnehmer mit `appKey` (Sybil) | viele Knoten, Tabellen übernehmen | Kontakt nur nach signierter Antwort auf eigene Probe (DH11), 2 pro /24 bzw. /48 und Bucket, alte Kontakte bleiben (DH12) | nur Kontakte mit Token (`verify`) |
| Teilnehmer mit `appKey` (Eclipse) | einen Peer unauffindbar machen (Knoten-IDs nahe an seinem Schlüssel erzeugen) | Schlüssel wechselt täglich (DH7), die Lage muss jeden Tag neu erzeugt und eingeschleust werden; Rückfall auf `$lookup`, pkarr, Cache | `verify` (ohne Token kein Platz in Tabellen), `paths` 3 |
| Teilnehmer mit `appKey` | falsche Kontakte in Antworten | Kontakte aus Antworten sind nur Hinweise; aufgenommen wird erst nach eigener Probe (DH11) | `verify` |
| Teilnehmer mit `appKey` | CPU-Last durch Signaturen | erst `k_dht` prüfen (billig), dann Grenzen pro IP, Signaturen nur bei Antworten auf eigene Anfragen (DH16) | – |
| Teilnehmer mit `appKey` | mitlesen, wer wen sucht und wo jemand ist | Client-Anfragen ohne Peer-ID (DH6), Record nur mit der Peer-ID lesbar (DH8), verdeckter Schlüssel (DH7) | – |
| Knoten der Mainline-DHT (weltweit, fremd; nur mit `mainline`) | mitlesen, verknüpfen, Einträge unterdrücken | Inhalt verschlüsselt wie pkarr (M7), Schlüssel täglich verdeckt (DH22): ohne `appKey` und Peer-ID nur Zufallswerte; Fälschen scheitert an der Signatur und danach an Noise. Sichtbar bleiben die IPs von Veröffentlichendem und Suchendem. Unterdrücken ist in Mainline billig (Sybil dort frei); dann bleiben die anderen Wege | Mainline aus lassen (Standard) |
| Angreifer mit Quantencomputer | Signaturen fälschen | `k_dht` ist symmetrisch, Fremde lesen auch dann nichts; Signaturen sind Ed25519 wie beim Record (2), Fälschen führt nur zu einem gescheiterten Handshake im Profil `pq` | – |

### Festlegungen

| Nr. | Thema | Festlegung | SPEC |
|---|---|---|---|
| DH1 | Einschalten | Schlüssel `dht` in `node.json`: `false` (Standard), `true` (alle Standardwerte) oder ein Objekt `{"mode", "port", "bootstrap", "scope", "verify", "paths", "perSubnet"}`; fehlende Einträge haben ihren Standard. In der geprüften Konfiguration (Vektoren, `admin.config.get`) steht `dht` immer als Objekt mit `"on"` und allen Einträgen (wie Y5). Fehler wie in Y4: `dht` `type`, `dht.<name>` `unknown`, `type`, `range`, `format`, `duplicate`. Mit `metadata: 2` ein Fehler `conflict` (wie pkarr, P6). In `admin.config.get`, nicht in `.set`. | 11.4, 14.2 |
| DH2 | Rolle | `"mode"`: `"auto"` (Standard), `"server"` oder `"client"`. Bei `auto` ist der Knoten Server, solange die Erreichbarkeit (13.2) `public` ist, bei `"scope": "lan"` immer; sonst Client. Ein Server beantwortet Anfragen, speichert Einträge und bietet sich als Kontakt an (DH6). Ein Client fragt nur und veröffentlicht seinen Record; Anfragen an ihn werden nicht beantwortet. | 2 |
| DH3 | Transport | **UDP ohne Handshake**, eine Anfrage, eine Antwort. `"port"`: `null` (Standard) = dieselbe Portnummer wie die erste TCP-Adresse aus `listen`, sonst 1–65 535; gelauscht wird auf denselben IPs wie bei `listen`. Ein Client nimmt einen zufälligen Port. Einen Port mit QUIC teilen erst in Phase 7 (DQ7). Frist je Anfrage 2 s, keine Wiederholung derselben Anfrage (die Suche fragt stattdessen den nächsten Kontakt). Jedes Paket hat höchstens 1232 Byte (IPv6-Mindest-MTU 1280 minus Kopf), wird also nie fragmentiert. | 2, 3 |
| DH4 | Netzschlüssel | `k_dht = BLAKE2s-256(key = k_net, "dht")` (`k_net` aus 2). Jedes Paket: `nonce (12) ‖ ChaCha20-Poly1305(k_dht, nonce, klartext, aad = "alligator/2 dht")`, Nonce zufällig. Wer den `appKey` nicht kennt, kann kein gültiges Paket bauen und keines lesen; ein Paket, das nicht entschlüsselt, wird still verworfen. | 2 |
| DH5 | Größen, Wiederholung, Verstärkung | Klartext `= uint16be(n) ‖ Nachricht (n Byte CBOR) ‖ Null-Bytes` bis zur **Größenklasse** des ganzen Pakets: S = 256 Byte (`ping`, `pong`, Antwort auf `store`), M = 416 Byte (`find_node`, `find_value`), L = 1232 Byte (ihre Antworten, `store`). So ist jede Antwort höchstens 3× so groß wie ihre Anfrage, und Treffer und Fehlschlag einer Suche sind gleich groß. Jede Anfrage trägt `t` (Unix-Zeit in s); der Empfänger verwirft sie bei mehr als 60 s Abweichung und merkt sich die Nonces der letzten 120 s (höchstens 100 000; ist der Speicher voll, verwirft er neue Anfragen). Antworten passen nur zur eigenen offenen `txid` (8 Byte zufällig). | 2, 9.2 |
| DH6 | Absender | Anfragen eines **Servers** nennen `[peer-id, tcp-port / null]`, damit der Empfänger ihn als Kontakt prüfen kann (DH11). Anfragen eines **Clients** nennen nichts: Der Server sieht nur IP und Port. Jede **Antwort** ist signiert: `[typ, txid, body, peer-id, sig]` mit `sig = Ed25519(Schlüssel von peer-id, "alligator/2 dht msg" ‖ CBOR [typ, txid, body])` (Regel für Ed25519 aus 1). Die `txid` des Fragenden macht die Signatur frisch. | 2 |
| DH7 | Knoten-ID und verdeckter Schlüssel | Knoten-ID `= BLAKE2s-256(key = k_net, "dht node" ‖ peer-id)`, fest; Abstand XOR, 256 Bit. Ein Record liegt unter einem **verdeckten Schlüssel**, der täglich wechselt (`Tag = floor(Unix-Zeit / 86400)` wie bei mDNS): `h = clamp(BLAKE2s-256(key = k_net, "dht blind" ‖ peer-id ‖ uint32be(Tag)))`, `blind-key = [h]·A` (A der Ed25519-Schlüssel aus der Peer-ID, Blinding wie Tor v3, rend-spec Anhang A.2), Ziel in der DHT `target = BLAKE2s-256("alligator/2 dht key" ‖ blind-key)`. Den privaten Schlüssel dazu kann nur der Peer bilden (`a' = h·a mod L`; Präfix für die Nonce `BLAKE2s-256(key = SHA-512(seed)[32..64], "alligator/2 blind prefix" ‖ blind-key)`, festgelegt in 4d.0). Wer Peer-ID und `appKey` kennt, kann `blind-key` berechnen; alle anderen sehen tägliche Zufallswerte und können verschiedene Tage nicht verknüpfen. | 2 |
| DH8 | Eintrag | `dht-entry = [blind-key: bstr 32, seq: uint, exp: uint, ct: bstr 798, sig: bstr 64]` mit `ct = nonce (12) ‖ ChaCha20-Poly1305(k_rec, nonce, uint16be(n) ‖ address-record (n Byte) ‖ Null-Bytes)`, der Klartext immer 770 Byte lang (geändert in 4d.1, DB10), und `k_rec = BLAKE2s-256(key = k_net, "dht rec" ‖ peer-id ‖ uint32be(Tag))`, `sig` = Ed25519 mit dem geblindeten Schlüssel über `"alligator/2 dht entry" ‖ CBOR [blind-key, seq, exp, ct]`. Der Record darin ist ein normaler Adress-Record (2) **ohne** `static-ek`, höchstens 768 Byte (passen nicht alle Adressen, lässt der Knoten hintere weg), seine `seq` gleich der `seq` des Eintrags. `exp` (Unix-Zeit in ms) ist höchstens das Ende des Records und höchstens 1 h nach dem Ende des Tages. Der Suchende prüft: Signatur des Eintrags, `blind-key` passt zur gesuchten Peer-ID und zum Tag, Entschlüsseln, Record nach 2 (Signatur, strenge Form, Zeit, Peer-ID), gleiche `seq`. Danach Adressen filtern wie fremde (2). | 2, Anhang C |
| DH9 | Speichern | Ein Server speichert je Ziel einen Eintrag: den mit gültiger Signatur und der höchsten `seq` (Ergebnisse wie beim Record: `ok`, `known`, `old`, `expired`, `future`, `invalid`, dazu `far` und `full`). `exp` vorbei, `seq` mehr als 5 min in der Zukunft oder `exp` mehr als 26 h in der Zukunft: verworfen. **Nur nahe Knoten**: Ein Server nimmt einen Eintrag nur, wenn höchstens 7 Kontakte seiner Tabelle dem Ziel näher sind als er selbst (sonst `far`; so lässt sich nicht jeder Server als Ablage missbrauchen). Abgelaufene Einträge fallen beim Lesen und einmal pro Minute weg. Ein Server gibt Einträge nicht selbst weiter; das tut der Besitzer beim Neuveröffentlichen (DH13). | 2 |
| DH10 | Nachrichten | `typ` 0 `ping`: `[]` → `pong` `[beobachtet: [ip: bstr 4/16, port], tcp-port / null]` (wie `node.nat.observed`, aber für UDP). `typ` 1 `find_node`: `[target]` → `[[* contact]]`, die bis zu 8 nächsten Kontakte. `typ` 2 `find_value`: `[target]` → `[1, dht-entry]` oder `[0, [* contact]]`. `typ` 3 `store`: `[dht-entry]` → `[ergebnis: uint]`, 0 `ok`, 1 `known`, 2 `old`, 3 `expired`, 4 `future`, 5 `invalid`, 6 `far`, 7 `full`. `contact = [peer-id, ip: bstr 4/16, port]`, IPv4 immer mit 4 Byte. Anfrage `[typ, txid, t, inhalt, ? [peer-id, tcp-port / null]]`, der letzte Teil nur bei einem Server (DH6). Antworten tragen `typ + 128`. Unbekannter `typ`, falsche Form oder Rest nach der Nachricht: verworfen ohne Antwort. Deterministisches CBOR, neu codiert byte-gleich (wie überall). | 2, Anhang C |
| DH11 | Kontakte aufnehmen | Ein Kontakt kommt in die Tabelle, wenn er auf eine **eigene** Anfrage signiert geantwortet hat (`pong` oder Antwort auf `find_*`) und sich als Server meldet (DH6 bzw. Antwort an sich). Wer in einer Anfrage als Server auftritt oder in einer Antwort genannt wird, ist nur ein Kandidat: Der Knoten schickt ihm ein `ping` und nimmt ihn erst nach dem `pong`. Adressen: nie `unspecified`, `multicast`; `loopback` nur, wenn der Knoten selbst nur auf Loopback lauscht (Tests, wie P3); `lan` nur mit `"scope": "lan"`. | 2 |
| DH12 | Routing-Tabelle | 256 Buckets nach gemeinsamen Präfixbits, je höchstens **k = 20** Kontakte, dazu je 4 Ersatzkandidaten. **Vielfalt**: höchstens `perSubnet` (Standard 2, 0 = aus) Kontakte pro /24 (IPv4) bzw. /48 (IPv6) und Bucket, gezählt nur im Bereich `public` (seit 4d.6 auch in jeder Suche und bei den 8 Speicherorten, DX1, und über alle Buckets hinweg, wenn der Knoten die nächsten nennt oder zählt, DX4). Ist ein Bucket voll, fragt der Knoten den am längsten nicht gesehenen Kontakt mit `ping`; antwortet er, bleibt er (alte Kontakte werden nicht verdrängt, Kademlia-LRU), sonst nimmt der Kandidat seinen Platz. Ein Kontakt, der 3 Anfragen hintereinander nicht beantwortet, fällt heraus. | 2 |
| DH13 | Veröffentlichen | Jeder Teilnehmer (auch Clients) veröffentlicht seinen Record: nach dem Start, wenn sich seine Adressen ändern, nach ¾ der `ttl` (wie beim eigenen Record, 2) und ab 23:00 UTC zusätzlich unter dem Schlüssel des nächsten Tages. Dafür sucht er die 8 nächsten Server zum Ziel (`find_node`) und schickt jedem `store`. Adressen wie beim eigenen Record für `$lookup` (nur `public`, auch Relay-Adressen; mit `"scope": "lan"` auch `lan`). Ein Knoten, der die DHT ausschaltet, veröffentlicht nichts mehr; seine Einträge laufen spätestens nach 26 h ab. | 2 |
| DH14 | Schutz (Option) | `"verify": false` (Standard). Mit `true` nimmt ein Knoten nur Kontakte auf, die er **geprüft** hat: Er verbindet sich per TCP (IP des Kontakts, Port aus `pong`, Peer-ID aus `contact`; eigene Identität und Tokens aus `held/` wie D4) und ruft `node.dht.join` auf. Der Aufgerufene prüft den Aufrufer mit seinem Authorizer (normales Recht, empfohlen `right_prefix("node.dht.")`), ruft vor seiner Antwort auf derselben Verbindung seinerseits `node.dht.join` auf und antwortet dann `null`. Wessen Aufruf erlaubt war, gilt beim anderen als geprüft, bis zum frühesten Ablauf der benutzten Tokens (geändert mit DW5: bis das letzte endet), höchstens 24 h, und bis zu einem Widerruf (8.8). Antworten ungeprüfter Kontakte zählen bei der Suche nicht. Einträge (`store`) nimmt ein Server weiter von jedem an, weil sie signiert sind. `"paths"`: 1 (Standard) bis 4 getrennte Pfade bei jeder Suche (S/Kademlia: die ersten Kontakte werden auf die Pfade verteilt, kein Knoten wird von zwei Pfaden gefragt). | 2, 8.3, 9.1 |
| DH15 | Discovery | Die DHT ist eine weitere **Quelle** des Verbindungsmanagers (Planung 4f, VM4 und VM15): als letzte gestartet, nach `$lookup`, aber ohne auf die anderen zu warten; Frist 10 s. Sie liefert Records wie pkarr; die gehen ins Adressbuch und ihre Adressen werden wie fremde gefiltert (2). Der erste gültige Record genügt zum Wählen (Noise prüft den Schlüssel), ein später eintreffender mit höherer `seq` ersetzt ihn. Die Quelle ist an, solange `dht` an ist; `connect` (VM) bekommt keinen eigenen Eintrag. Die Mainline-DHT (DH24) läuft in der Quelle pkarr mit, nur mit `mainline` an. | 2, 13.1 |
| DH16 | Grenzen (9.2) | Pakete pro IP: 50 pro Sekunde (darüber still verwerfen). `store` pro IP: 30 pro Minute. Gespeicherte Einträge: 10 000 insgesamt, 256 pro Quell-IP (IPv4) bzw. /64 (`full`). `ping` an Kandidaten: 20 pro Sekunde im Knoten. Eigene Suchen gleichzeitig: 8 (danach warten), je Suche α = 3 offene Anfragen, Frist der ganzen Suche 10 s. Prüfungen nach DH14: 4 gleichzeitig, je Kontakt höchstens 1 pro Stunde (geändert mit DW9: Pause 1, 2, 4 … 60 min). Namen in `limits` (11.4) beim Umsetzen festlegen. | 9.2, 11.4 |
| DH17 | Bootstrap | Startkontakte, in dieser Reihenfolge, alle als Kandidaten (DH11): (1) der Kontakt-Speicher `dht.cache` im Knoten-Ordner (bis 64 Kontakte, die in den letzten 24 h geantwortet haben; alle 10 min und beim Beenden geschrieben; Einträge älter als 7 Tage fallen weg, D2); (2) `"bootstrap"`: höchstens 16 Multiaddrs `/<ip4\|ip6\|dns\|dns4\|dns6>/<host>/udp/<port>[/alg-dht/<peer-id>]`; ohne Peer-ID gilt die erste signierte Antwort von dort (für einen Kubernetes-Headless-Service, der mehrere IPs liefert); (3) **verbundene Peers**, deren Manifest `node.dht.info` enthält: IP der Verbindung und Port aus der Antwort (so reichen ein Relay oder der einladende Knoten aus 4c als Einstieg). Danach sucht der Knoten seine eigene Knoten-ID (`find_node`) und frischt die Buckets auf. Ohne Kontakt versucht er es nach 1 min erneut (seit 4d.6 nach 5 s, DX2), dann doppelt so lang bis 10 min, und sofort bei einer neuen Verbindung zu einem Peer mit `node.dht.info`. Mit weniger als 8 Kontakten sucht er seine ID nach 5, 10, 20 … s noch einmal (DV14). | 2, 11.4 |
| DH18 | Multiaddr | Für `bootstrap` kommen zwei Codes in die Teilmenge (2): `udp` (`0x0111`, 2 Byte Big Endian, Text wie `tcp`) und `alg-dht` (`0x300004`, Länge + Peer-ID, Text Textform der Peer-ID, nur als letzter Teil nach `udp`). Beide sind nicht wählbar (2), nur in `bootstrap` erlaubt; Records enthalten sie nicht. | 2 |
| DH19 | Anzeige | `admin.status` bekommt mit eingeschalteter DHT `? "dht": {"mode": "server" / "client", "state": "starting" / "ready" / "alone", "contacts": uint, "verified": uint / null, "stored": uint, "published": uint, "inbound": uint}` (`published`: wie viele `store` beim letzten Veröffentlichen `ok` oder `known` ergaben; `inbound`: unaufgeforderte Anfragen der letzten Stunde, bleibt bei einem Server 0, wenn UDP gesperrt ist, DQ4). `alligator node status` zeigt es, `alligator node dht lookup <peer-id>` sucht über `admin.dht.lookup`; die App bekommt eine Kachel „DHT“ (Rolle, Kontakte, zuletzt veröffentlicht). | 11, 11.1, Anhang C |
| DH20 | Datenschutz | Neue Zeilen in 14.1 (Kontakte der DHT: Peer-ID und IP der Server; gespeicherte Einträge: ohne Peer-ID nicht zuordenbar) und 14.3 (`dht.cache` höchstens 7 Tage, Einträge höchstens 26 h, keine Protokolle über Anfragen); 14.5: im Verzeichnis aufführen, Server sehen die IPs der Fragenden. `admin.privacy.delete` löscht Kontakte zu einer Peer-ID aus Tabelle und `dht.cache`. | 14 |
| DH21 | Mainline-DHT: Schalter | Neuer Schlüssel `mainline` in `node.json`: `false` (**Standard**), `true` oder ein Objekt `{"bootstrap", "port"}`; geprüfte Form immer als Objekt mit `"on"` (wie DH1), Fehler wie DH1. Unabhängig von `dht` und `pkarr`; ein Knoten kann nur Mainline nutzen. Mit `metadata: 2` ein Fehler `conflict`. In `admin.config.get`, nicht in `.set`. Beim Einschalten warnen `alligator node status` und die App, dass der verdeckte Schlüssel bei schwachem oder öffentlichem `appKey` nur noch die Peer-ID schützt (DQ11). **Warum aus**: Fremde Knoten weltweit sehen die IP von Veröffentlichendem und Suchendem und wann veröffentlicht wird; die Verfügbarkeit liegt nicht in unserer Hand; Übermittlung ins Ausland (14.5, D9). **Wozu**: Ein Netz ohne eigenen erreichbaren Knoten und ohne eigenen pkarr-Relay findet sich trotzdem, nur mit der Peer-ID. | 2, 11.4, 14.2 |
| DH22 | Mainline-DHT: verdeckter Schlüssel | Nie unter dem echten Ed25519-Schlüssel des Peers (der wäre weltweit über Tage verknüpfbar), sondern geblindet wie DH7 mit eigenem Label: `h_m = clamp(BLAKE2s-256(key = k_net, "mainline blind" ‖ peer-id ‖ uint32be(Tag)))`, `m-key = [h_m]·A`. Eintrag nach BEP 44 (veränderlich, ohne `salt`): `k = m-key`, `seq` = Zeit in µs wie pkarr, `v` = pkarr-Paket (2) mit dem Namen `_alligator.<z32(m-key)>` und dem verschlüsselten Ticket (M7), `sig` nach BEP 44 mit dem geblindeten privaten Schlüssel; Ziel in der DHT `SHA-1(m-key)`. Mainline-Knoten prüfen die Signatur wie jede andere; ohne `appKey` und Peer-ID sehen sie täglich neue Zufallsschlüssel. Tageswechsel wie DH13 (ab 23:00 UTC auch morgen), Suche in der ersten Stunde des Tages auch gestern. Lesen nach den Regeln für pkarr (2), mit `m-key` statt des Schlüssels; das Ticket darin muss die gesuchte Peer-ID tragen. | 2 |
| DH23 | Mainline-DHT: nur Client | Nur Client nach BEP 43 (`ro: 1`): Der Knoten fragt, speichert nichts für andere und beantwortet keine Anfragen. KRPC (bencode über UDP, BEP 5) mit `ping`, `find_node`, `get` und `put` (BEP 44, `put` mit dem `token` aus `get`) an die 8 nächsten Knoten. Die Suche nutzt die Maschine aus 4d.2 und 4d.4 (XOR, α = 3, Ende bei den 8 nächsten), aber mit 160-Bit-IDs und einer eigenen Tabelle ohne Verbindung zur eigenen DHT. `"port"`: `null` = zufällig. `"bootstrap"`: höchstens 8 Einträge `host:port`, Standard die bekannten Router (`router.bittorrent.com:6881`, `dht.transmissionbt.com:6881`, `dht.libtorrent.org:25401`); danach der Kontakt-Speicher `mainline.cache` (64 Kontakte, 7 Tage, wie DH17). Eigene Umsetzung (DQ9). | 2, A.3 |
| DH24 | Mainline-DHT: Ablauf und Grenzen | Veröffentlichen beim Start, bei neuen Adressen und alle 60 min (Mainline-Knoten vergessen Einträge nach etwa 2 h). Suchen in Schritt 3 der Discovery (2) zugleich mit den pkarr-Relays; der erste gültige Eintrag genügt (DH15). Grenzen: höchstens 4 Suchen zugleich, Frist 15 s, höchstens 200 Anfragen pro Suche, Antworten über 1500 Byte verworfen, höchstens 20 Anfragen pro Sekunde insgesamt. `admin.status` bekommt `? "mainline": {"state", "contacts", "published"}` wie DH19. Datenschutz: 14.1 (Einträge weltweit, verschlüsselt), 14.3 (`mainline.cache` 7 Tage), 14.5 (weltweite DHT, `privacy report` nennt sie). | 2, 9.2, 11.1, 14 |

### Datenmodell (was gespeichert wird)

| Wo | Was | Wie lange | Grenze |
|---|---|---|---|
| Routing-Tabelle (Speicher) | `contact` = Peer-ID, IP, UDP-Port, TCP-Port, zuletzt gesehen, Fehlversuche, bei `verify` geprüft bis | bis zum Herausfallen (DH12) | 256 × (20 + 4) |
| Einträge (Speicher, nur Server) | `dht-entry` je Ziel (DH8) mit Quell-IP für die Grenzen | bis `exp`, höchstens 26 h | 10 000, je 1 KB |
| `dht.cache` (Datei im Knoten-Ordner) | bis 64 Kontakte als CBOR `[* contact]` | 7 Tage | 64 |
| Nonce-Speicher | Nonces der letzten 120 s | 120 s | 100 000 |
| Gefundene Records | wie jeder Record im Speicher aus 2 | bis zum Ablauf | wie in 2 |

Der Besitzer eines Records speichert nichts Zusätzliches: Er berechnet `blind-key`, `target`
und `k_rec` aus Seed, `appKey` und Tag neu.

### Methoden-IDs (Vorgabe wie bei `admin.*` und `node.*`; der Aufrufer nimmt sie aus dem Manifest)

| ID | Name | kind | Argumente → Ergebnis | Recht | Nur wenn |
|---|---|---|---|---|---|
| 90 | `node.dht.info` | 0 | `[]` → `[port: uint, server: bool]` | keins (zugelassene Peers, wie `node.nat.*`, N2) | `dht` an |
| 91 | `node.dht.join` | 0 | `[]` → `null` (DH14) | normales Recht, empfohlen `right_prefix("node.dht.")`; über den lokalen Transport und über Relay-Verbindungen `403` | `dht.verify` an |
| 92 | `admin.dht.lookup` | 0 | `[peer-id]` → `address-record / null` (nur DHT, ohne Cache; Frist 10 s) | Admin wie 11.1 | `dht` an |

Ohne die Bedingung fehlen die Methoden im Manifest (`404`). Belegt sind bisher 0–7 und
40–65 (65 = `node.relay.accept`). Abgleich mit den anderen Planungen (2026-12-22): Der
Verbindungsmanager (4f) nimmt 66 (`node.conn.hold`), die Einladungen (4c, schon im Code) 66–81
(`node.invite.renew` 66, `admin.invites.*` 67–74, Geräte 75–78, 80, 81). Die beiden haben 66
doppelt; schiebt die Hauptsitzung 4c um eins, reicht es bis 82. Die DHT nimmt darum mit Abstand
**90–92**; die IDs sind nur Vorgaben (DQ1). Endgültig beim Zusammenführen (2026-12-22, Hauptsitzung): 66–81 Einladungen (4c, wie im Code: `node.invite.renew` 66, `admin.invites.*` 67–74, Geräte 75–78, 80, 81), 82 `node.conn.hold` (Verbindungsmanager), 83 `admin.roots.info` und 84 `admin.roots.scope` (Bereich je Root, 8.12), 90–92 die DHT.

### Ablauf

**Start und Bootstrap** (DH17): Socket öffnen, Kandidaten aus `dht.cache`, `bootstrap` und
verbundenen Peers sammeln, jedem ein `ping`. Mit dem ersten Kontakt `find_node` nach der
eigenen Knoten-ID (füllt die nahen Buckets), dann jeden Bucket weiter weg einmal auffrischen.
Zustand `ready`, sobald mindestens ein Kontakt in der Tabelle ist, sonst `alone`. Danach
veröffentlichen (DH13).

**Suche** nach Peer P (`find_value`):
1. Ziele berechnen: `target` von heute; in der ersten Stunde des Tages zusätzlich das von
   gestern (der Besitzer hat vielleicht noch nicht neu veröffentlicht). Beide Suchen laufen
   zugleich.
2. Die nächsten Kontakte aus der eigenen Tabelle nehmen, nach Abstand sortiert, auf `paths`
   Pfade verteilt. Je Pfad höchstens α = 3 offene Anfragen; jede Antwort liefert näher
   liegende Kontakte (nur Hinweise), die als nächste gefragt werden. Ein Kontakt wird je
   Suche nur einmal gefragt.
3. Ende, sobald ein Eintrag alle Prüfungen aus DH8 besteht (Ergebnis: Record), oder wenn die
   8 nächsten bekannten Kontakte geantwortet haben, ohne einen gültigen Eintrag (Ergebnis:
   keiner), oder nach 10 s. Ungültige Einträge zählen wie keine Antwort, der Kontakt bekommt
   einen Fehlversuch.
4. Der Record geht in den Speicher (2) und an den Verbindungsmanager (DH15).

**Veröffentlichen** (DH13): `find_node` nach dem eigenen `target` wie oben (ohne Wert), dann
`store` an die 8 nächsten Server, die geantwortet haben. Ergebnis in `admin.status`
(`published`).

**Auffrischen**: Ein Bucket, durch den eine Stunde keine Suche lief, wird aufgefrischt: ein
`find_node` mit einem zufälligen Ziel im Bereich des Buckets an einen seiner Kontakte (keine
ganze Suche, das spart Grundverkehr). Neue Kontakte aus der Antwort werden Kandidaten
(DH11). Einträge im Speicher fallen nach `exp` weg. `dht.cache` alle 10 min schreiben.

**Rollenwechsel**: Wird die Erreichbarkeit `private` (13.2), hört ein Knoten mit `"mode":
"auto"` auf, sich als Server zu melden, beantwortet keine Anfragen mehr und vergisst seine
Einträge; die anderen entfernen ihn nach 3 Fehlversuchen. Wird sie `public`, meldet er sich
mit seinen nächsten Anfragen als Server. Neue eigene Adresse (13.1): neu veröffentlichen.

**Prüfung (nur `verify`)**: Ein Kandidat nach dem `pong` wird geprüft (DH14), bevor er in die
Tabelle kommt; bis dahin bleibt er Kandidat. Vor dem Ablauf prüft der Knoten den Kontakt neu
(SPEC 2.3), danach, sobald er ihn das nächste Mal braucht.

### Kosten (Schätzung; gemessen mit 21 Servern in 4d.6 und 4d.7, siehe dort)

- Je Anfrage und Antwort 416 + 1232 = 1648 Byte (`find_*`), 256 + 256 (`ping`), 1232 + 256
  (`store`).
- **Suche**: bei 20 Knoten 3–6 Anfragen ≈ 5–10 KB (gemessen 8–9 und 13–16 KB, DX5); bei 10 000 Knoten etwa 10–15 ≈ 16–25 KB.
  Das ist mehr als die 13 KB der Skizze (20.3), weil die Anfragen auf M aufgefüllt werden
  (Verstärkungsschutz und gleiche Größen). Mit `paths` 3 etwa das Dreifache.
- **Grundverkehr** pro Knoten (10 000 Knoten): Veröffentlichen ≈ 1,3 × (Suche 20 KB + 8 ×
  1,5 KB) ≈ 40 KB/h, Auffrischen ≈ 10 Buckets × 1,6 KB ≈ 16 KB/h, Antworten an andere etwa
  ebenso viel wie eigene Anfragen: zusammen etwa **100–150 KB/h** für einen Server, etwa
  40 KB/h für einen Client. Bei 20 Knoten unter 30 KB/h (gemessen in 4d.6 55–81 für einen Server, 32–38 für
  einen Client).
- **Nachsehen** (KU1, seit 4d.7): 12 Anfragen je Stunde, 20 KB für den Besitzer und ebenso viel verteilt auf
  die Server, unabhängig von der Größe des Netzes. Ein Server sieht so rund 40 KB/h mehr. Gemessen in 4d.7
  mit allem: 117–122 KB/h für einen Server, rund 54 für einen Client. Für 10 000 Knoten heißt das geschätzt
  **140–190 KB/h** für einen Server und etwa 60 für einen Client.
- Mit `verify`: einmal je Kontakt ein Handshake (`pq` 4,7–9,6 KB) plus zwei Aufrufe, alle
  24 h; bei etwa 180 Kontakten (10 000 Knoten) ≈ 1,7 MB pro Tag ≈ 70 KB/h (gemessen in `pq` 41–48 KB
  je Paar, also rund 8 MB pro Tag, DX6).
- CPU: je Antwort eine Signatur (Server), je Suche 5–15 Prüfungen, je Eintrag ein Blinding
  (eine Skalarmultiplikation) beim Besitzer und beim Suchenden.

### Metadaten-Schutz

- **Fremde ohne `appKey`** sehen nur UDP-Pakete fester Größen (256, 416, 1232 Byte) zwischen
  IPs. Sie erkennen daran, dass hier vermutlich diese DHT läuft, aber weder Peer-IDs noch
  Ziele noch Records. Fragen können sie nicht (DH4).
- **Teilnehmer mit `appKey`** sehen von **Servern** Peer-ID und IP (sie sind Kontakte), von
  **Clients** nur die IP, und das nur die wenigen Server, die sie fragen. Ein Server, der
  einen Eintrag speichert, erfährt nicht, wem er gehört, und kann ihn nicht lesen, solange er
  die Peer-ID nicht kennt (DH7, DH8). Wer eine Peer-ID kennt, kann deren Record finden und
  lesen: das ist der Zweck der DHT.
- **Verknüpfen über Tage**: `blind-key`, `target` und `k_rec` wechseln täglich; ohne die
  Peer-ID lassen sich die Einträge verschiedener Tage nicht verbinden. Die Knoten-ID eines
  Servers bleibt fest (sonst müssten sich die Tabellen täglich neu ordnen).
- **Keine internen Adressen**: Records in der DHT enthalten nur `public`-Adressen (M8), außer
  bei `"scope": "lan"` für Netze, die ganz privat sind (Kubernetes, Firmennetz).
- **Mainline-DHT** (nur mit `mainline`): Fremde Knoten weltweit sehen die IP des Knotens,
  wann er veröffentlicht und sucht, und täglich einen neuen Zufallsschlüssel. Ohne `appKey`
  und Peer-ID verknüpfen sie weder Tage noch Knoten und lesen keine Adressen (DH22). Das ist
  mehr als bei pkarr über einen eigenen Relay (dort sieht nur der eigene Relay die IPs) und
  der Grund, warum der Schalter aus ist.
- **Metadaten-Stufe 2**: DHT und Mainline aus (`conflict`), wie pkarr. Suchen, Veröffentlichen und die
  Rolle als Server verraten Aktivität und IP an alle Teilnehmer.
- **Wer Server sein will**, macht seine IP allen Teilnehmern bekannt. `"mode": "client"` für
  Knoten, die das nicht wollen; sie finden und werden gefunden, solange es Server gibt.

### Schritte

| Schritt | Inhalt | Prüfung |
|---|---|---|
| 4d.0 Spike Blinding ✅ | Ed25519-Blinding (DH7) in Go (`filippo.io/edwards25519`, schon da), Rust (`curve25519-dalek`, `ed25519-dalek` mit `hazmat` für Signieren mit erweitertem Schlüssel) und TS (`@noble/curves`): `blind-key`, privater Schlüssel, Signieren, Prüfen mit der normalen Prüfung aus 1 (ohne Cofactor, Torsionsregel). Genaue Ableitung von `h` und Präfix festlegen, Clamping und Torsion prüfen. Dazu UDP unter Windows (Firewall-Abfrage beim Lauschen auf 0.0.0.0 wie N7; Tests nur auf 127.0.0.1). | Gemeinsame Vektoren `vectors/dht-blind.json` (byte-gleiche `blind-key` und Signaturen in allen drei Sprachen; Signatur einer Sprache prüft in den anderen). Gelingt das nicht in allen drei Sprachen, Rückfall nach DQ2. |
| 4d.1 Formate ✅ | `k_dht`, Knoten-ID, `target`, `k_rec`, `dht-entry` bauen und prüfen (DH8), Paket ver- und entschlüsseln mit Größenklassen (DH4, DH5), Nachrichten lesen und schreiben (DH10), Multiaddr `udp` und `alg-dht` (DH18), Schlüssel `dht` in `node.json` (DH1). CDDL in Anhang C. | `vectors/dht.json` (Ableitungen, Einträge gültig und ungültig: falsche Signatur, falscher Tag, `seq` ungleich, zu groß, abgelaufen, Zukunft; Pakete jeder Art und Klasse, kaputte Pakete), `vectors/multiaddr.json` und `vectors/config.json` erweitert; alle drei Sprachen byte-gleich; Fuzz-Ziele für Paket und Eintrag (wie 2.7). |
| 4d.2 Tabelle und Speicher ✅ | Reine Funktionen ohne Netz: Buckets, Vielfalt pro /24 bzw. /48, LRU mit Ersatzkandidaten, nächste k, Speicher nach DH9 (nur nahe, höchste `seq`, Grenzen DH16). | `vectors/dht-table.json`: Folgen von Ereignissen (Kandidat, `pong`, Zeitablauf, Fehlversuch, `store`) → erwarteter Zustand, wie `vectors/call-states.json`; je Sprache ein Test, der alle Fälle abspielt. |
| 4d.3 UDP-Dienst ✅ | Socket, Anfragen beantworten (signiert), Zeitfenster und Nonces, Grenzen pro IP, Rolle Server/Client (DH2, DH3, DH5, DH6, DH11). | Loopback: je Sprache 3 Knoten; Interop auf Loopback: jede Sprache fragt jede andere (`ping`, `find_node`, `find_value`, `store`; 9 Kombinationen); Paket mit falschem `appKey` bekommt keine Antwort; Wiederholung wird verworfen; Antwort nie größer als 3× die Anfrage (gemessen). |
| 4d.4 Suche, Veröffentlichen, Bootstrap ✅ | Iterative Suche (α, Ende, gestern/heute), Veröffentlichen mit Tageswechsel, Auffrischen, `dht.cache`, Bootstrap DH17 mit `node.dht.info` (90), Rollenwechsel nach 13.2, Discovery-Schritt DH15 im Verbindungsmanager, `admin.status` und `admin.dht.lookup` (92), Befehl `alligator node dht lookup`, App-Kachel (DH19). | Loopback mit 12 Knoten gemischt (je 4 TS, Go, Rust): jeder findet jeden nur mit der Peer-ID; Neustart eines Knotens nur mit `dht.cache`; Tageswechsel mit verstellter Uhr (Test-Uhr); `metadata: 2` gibt `conflict`. |
| 4d.5 Schutz (Option) ✅ | `verify` mit `node.dht.join` (91) nach DH14, Widerruf entfernt die Prüfung, `paths` 1–4. | Loopback: Knoten ohne Token kommen in keine Tabelle (auch nicht über Antworten anderer); Widerruf wirkt; Suche mit `paths` 3 findet den Record, obwohl ein Pfad nur Angreifer trifft (Test-Angreifer antwortet mit falschen Kontakten). |
| 4d.6 Docker-Netz ✅ | `interop/dht-net.ts` nach dem Vorbild von `interop/nat-net.ts` (ein Container, Network-Namespaces): drei öffentliche Netze (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`) mit je 7 Servern (TS, Go, Rust gemischt), ein Relay, zwei Clients hinter NAT (`eim` und `sym`), ein Angreifer. Szenarien: (1) jeder Server findet jeden; (2) Client A findet Client B nur mit der Peer-ID über die DHT, verbindet über das Relay und bei `eim` per Hole Punching direkt, bei `sym` bleibt es beim Relay; (3) Knoten mit falschem `appKey`: keine Antworten, keine Suche; (4) Eclipse-Versuch: Angreifer mit `appKey` und 30 Knoten aus einer /24 mit Knoten-IDs nahe am Ziel von heute: mit Grundschutz bleibt der Record auffindbar (Vielfalt, LRU), mit `verify` kommt er in keine Tabelle; (5) Neustart nur mit `dht.cache`. | Tabelle der Szenarien wie in 4b.6, alle grün; Bytes pro Suche und Grundverkehr pro Knoten je Rolle gemessen. |
| 4d.7 Kubernetes und Abnahme ✅ | Mindestens 20 Pods (alle drei Sprachen) mit `"scope": "lan"`, Bootstrap über einen Headless-Service (`/dns/<service>/udp/<port>`, DH17), ohne Multicast. Abnahme aus Abschnitt 10: jeder findet jeden nur mit der Peer-ID; ohne `appKey` keine Suche; Bytes pro Suche und Grundverkehr pro Knoten über eine Stunde. | Ergebnisse in SPEC A.5; Vergleich mit der Schätzung oben. |
| 4d.8 Mainline-DHT (optional) ✅ | Schlüssel `mainline` (DH21), verdeckter Schlüssel und BEP-44-Eintrag (DH22), KRPC-Client nur lesend und schreibend ohne Server (DH23), Ablauf und Grenzen (DH24); nach 4d.4, weil es Blinding (4d.0) und die Suche (4d.2, 4d.4) wiederverwendet. | `vectors/mainline.json` (`m-key`, BEP-44-Signatur, bencode der vier Anfragen und Antworten, gültige und ungültige Einträge), alle drei Sprachen byte-gleich. Tests nie gegen die echte Mainline-DHT (wie P8): ein **lokales Mainline-Testnetz** im Docker-Netz aus 4d.6 (etwa 10 Knoten, z. B. die Rust-Bibliothek `mainline` im Testnetz-Modus nur als Gegenstelle im Test, zu prüfen); Go veröffentlicht, TS und Rust finden, alle Kombinationen; Mainline aus: kein UDP-Paket nach außen (gemessen). Ein Versuch gegen die echte Mainline-DHT nur von Hand, auf ausdrücklichen Wunsch, mit Wegwerf-`appKey` und Wegwerf-Seed. |

Jeder Schritt endet wie bisher mit Befunden, die in SPEC übernommen werden. Änderungen in
SPEC, die 4d bringt (für die Übernahme, jetzt nicht geändert): 2 (DHT als Discovery-Schritt,
Formate DH4–DH13, Multiaddr DH18), 7.1 (`node.dht.*`), 9.1 (Bedrohungen), 9.2 (DH16), 11.1
(`admin.dht.lookup`, `admin.status`), 11.4 (`dht`, Grenzen, `dht.cache`), 13.1 (DH15), 14
(DH20), A.2, A.3 (eigene Umsetzung, keine Bibliothek), Anhang B (Vektoren), Anhang C (CDDL).
Für die Mainline-DHT (DH21–DH24) außerdem: 2 (Absatz „Relays nur selbst betrieben“: pkarr-Relays
weiter nur eigene, Mainline als eigener Schalter, standardmäßig aus), 11.4 (`mainline`), 14.2
(Mainline aus), 14.5 (weltweite DHT); in PLANUNG die Stellen, die „Mainline-DHT wird nicht
genutzt“ sagen (20.1, 20.2, 54, 55 U6), mit Verweis auf diesen Abschnitt; ebenso VM15 der Planung
des Verbindungsmanagers („Keine Mainline-DHT“), die die Hauptsitzung gleichzeitig zusammenführt.

Erledigt 4d.0 (2026-12-23): Das Blinding geht in allen drei Sprachen, der Rückfall aus DQ2 wird nicht gebraucht. Neue Module `go/dht_blind.go`, `js/src/dht-blind.ts` und `rust/src/dht_blind.rs` mit `dhtBlindFactor`, `blindPublicKey`, `createBlindedKey` (Go `NewBlindedKey`) und `signBlinded`; die strenge Prüfung aus SPEC 1 heißt jetzt in allen drei Sprachen `verifyEd25519`. Kein neues Paket, nur das Feature `hazmat` von `ed25519-dalek`. Vektoren `vectors/dht-blind.json`: 7 Schlüsselpaare mit Signatur (beide Profile, zwei Tage, zwei Netze), 5 Grenzfälle von `h`, 9 Schlüssel, die nicht geblindet werden dürfen, 12 Signaturen, die scheitern müssen. Alle drei Sprachen rechnen jeden Wert selbst nach und kommen auf dieselben Bytes; weil auch die Signaturen byte-gleich sind, prüft jede Sprache damit die der anderen.

**Ableitung**, L ist die Ordnung der Basisgruppe, `a` und `prefix` sind die beiden Hälften von `SHA-512(seed)` nach RFC 8032:

```
h         = clamp(BLAKE2s-256(key = k_net, "dht blind" ‖ peer-id ‖ uint32be(Tag)))
blind-key = [h]A                                 ; nur für ein A, das SPEC 1 annimmt
a'        = h·a mod L                            ; [a']B = blind-key
prefix'   = BLAKE2s-256(key = prefix, "alligator/2 blind prefix" ‖ blind-key)
Signatur  = RFC 8032 mit a', prefix' und blind-key
```

**Vergleich mit Tor** (Onion-Services v3, rend-spec, Anhang A):

| Punkt | Tor | Alligator | Warum |
|---|---|---|---|
| Faktor `h` | SHA3-256 über Label, A, ein optionales Geheimnis, B und den Zeitraum | BLAKE2s-256 mit Schlüssel `k_net` über Label, Peer-ID und Tag | `k_net` übernimmt die Rolle des Geheimnisses: Ohne `appKey` kann niemand `h` berechnen, auch wer die Peer-ID kennt. BLAKE2s wie bei allen anderen Ableitungen. Der Hash enthält A (in der Peer-ID): Niemand kann sich zu einem gegebenen `blind-key` einen passenden Schlüssel ausrechnen. |
| Clamping | ja | ja, dieselben Bits | siehe DB1 |
| `a'`, `A'` | `h·a mod l`, `hA` | gleich | |
| Präfix | `SHA-512(Label ‖ RH)[:32]`, gleich für alle Zeiträume | hängt auch am `blind-key` | siehe DB3 |
| Prüfung | gewöhnliches Ed25519 | gewöhnliches Ed25519, streng nach SPEC 1 | Ein Server prüft einen Eintrag, ohne etwas vom Blinding zu wissen. |

Befunde (Präfix DB):

| Nr. | Befund | Folge |
|---|---|---|
| DB1 | **Clamping ist hier kein Schutz vor Torsion, aber nützlich.** Go und noble rechnen nur mit Zahlen modulo L; `h mod L` ist kein Vielfaches von 8 mehr, die Wirkung des Clampings auf den Cofaktor ist damit weg. Es sichert etwas anderes: `h = 8m` mit `2^251 ≤ m < 2^252 < L`, also nie `h ≡ 0 mod L`. Dasselbe gilt für `a`. Weil L prim ist, ist auch `a' ≠ 0`, und `blind-key` ist nie das Neutralelement und hat immer genau die Ordnung L. | Clamping bleibt, Sonderfälle für 0 entfallen. |
| DB2 | **Torsion macht das Ergebnis mehrdeutig.** Bei `A + T` mit T der Ordnung 8 fällt T weg, wenn mit dem ganzen `h` multipliziert wird, und bleibt meist, wenn `h` vorher modulo L reduziert wird. Die Bibliotheken kämen dann auf verschiedene Schlüssel. | `blindPublicKey` prüft den Schlüssel zuerst nach SPEC 1 und lehnt ihn sonst ab; ein Rust-Test zeigt den Unterschied, die Vektoren enthalten T der Ordnung 2, 4 und 8. |
| DB3 | **Ein fester Präfix wäre riskant.** Hinge er wie bei Tor nicht am Tag, bekäme dieselbe Nachricht unter zwei Tagesschlüsseln dieselbe Nonce `r`. Aus den zwei Signaturen und den beiden `h` (die kennt jeder Teilnehmer, der die Peer-ID kennt) ließe sich `a` ausrechnen, also der Schlüssel des Knotens. In der DHT steht der `blind-key` zwar in der signierten Nachricht (DH8), aber darauf soll die Sicherheit nicht beruhen. | Der Präfix hängt am `blind-key`: gleiche Nonce nur bei gleichem Schlüssel und gleicher Nachricht, also gleicher Signatur. |
| DB4 | **`a'` ist so geheim wie der Seed.** Wer `a'` und `h` hat, rechnet `a = a'·h⁻¹ mod L` aus. Ein Tagesschlüssel lässt sich also nicht an einen anderen Rechner abgeben (wie bei Tor). | `BlindedKey` nie speichern, senden oder protokollieren; steht so an der Funktion. |
| DB5 | **Die Mainline-DHT braucht nichts Neues** (DH22): nur ein eigenes Label für `h_m`. Weil der Präfix am Schlüssel hängt, sind auch dort die Nonces getrennt. | `blindPublicKey` und `createBlindedKey` nehmen `h` als Argument. |
| DB6 | **UDP unter Windows, Rust**: Nach dem Senden an einen geschlossenen Port liefert das nächste `recv_from` von `tokio` den Fehler 10054 (`ConnectionReset`), obwohl der Socket gesund ist; das Paket danach kommt an. Go und Node zeigen ihn nicht. | 4d.3: Lesefehler dieser Art übergehen und weiterlesen, nie den Dienst beenden. |
| DB7 | **UDP unter Windows, zu kleiner Puffer**: Ein Paket, das größer als der Puffer ist, gibt in Go und Rust einen Fehler (10040). | 4d.3: Puffer größer als 1232 Byte (z. B. 2048), den Fehler übergehen. Längen außer 256, 416 und 1232 sind ohnehin ungültig (DH5). |
| DB8 | **Gleiche Portnummer für TCP und UDP** (DH3, `"port": null`) geht. Windows hält aber für UDP andere Portbereiche frei als für TCP (`netsh int ipv4 show excludedportrange`), und bei `tcp/0` kann die gewürfelte Nummer für UDP belegt sein. | 4d.3 braucht eine Regel. Vorschlag: Scheitert der Port bei `null`, nimmt der Knoten einen beliebigen und meldet es im Protokoll; ein ausdrücklich gesetzter `port` bleibt ein Fehler. **Erledigt mit 4d.3** (DU1). |
| DB9 | **Firewall-Abfrage** beim Lauschen auf `0.0.0.0` (wie N7): nicht ausprobiert, weil Tests nur auf 127.0.0.1 hören. Auf 127.0.0.1 kam keine. | Offen: auch in 4d.3 nicht geprüft, von Hand nachzuholen. |

Erledigt 4d.1 (2026-12-23, SPEC 0.121): Alle Formate der DHT als reine Funktionen in den drei Sprachen, ohne Netz und ohne Uhr. Neue Module je Sprache gleich: `dht-entry` (Schlüssel, Orte, Eintrag machen, prüfen und öffnen), `dht-message` (vier Anfragen, ihre signierten Antworten, Pakete in drei Größen) und `config-dht` (Schlüssel `dht` in `node.json`, Startkontakte lesen). Multiaddr kennt `udp` und `alg-dht`. SPEC 2.1 ist neu, dazu 11.4 und die CDDL in Anhang C. **`dht` in `node.json` wird nur gelesen und geprüft, der Knoten startet damit noch nichts**; so steht es auch im JSON-Schema für Editoren.

Vektoren `vectors/dht.json`: 6 Ableitungen, 7 Einträge, 27 gelesene Einträge mit Ergebnis, 21 mit falscher Form, 21 Nachrichten mit ihrem Paket, 6 falsch signierte Antworten, 59 ungültige Nachrichten, 21 ungültige Pakete; `config.json` hat 23 Fälle mehr, `multiaddr.json` die neuen Teile. Fuzz-Ziele für Nachricht, Eintrag und den Inhalt eines Pakets in allen drei Sprachen, in Go auch im nächtlichen Lauf; der Korpus hat 191 Eingaben mehr. Je 40 s in Go kein Fehler.

| Nr. | Befund | Folge |
|---|---|---|
| DB10 | **Die Länge von `ct` hätte einen Peer über Tage verfolgbar gemacht.** DH8 verschlüsselte den Record so lang, wie er ist. Die Länge verrät dann Profil sowie Zahl und Art der Adressen, und weil sie von Tag zu Tag gleich bleibt, könnte ein Server die verdeckten Schlüssel zweier Tage verknüpfen, genau das, was DH7 verhindern soll. | **Abweichung von DH8**: Der Record wird auf 768 Byte aufgefüllt, `ct` hat immer 798 Byte. Auf der Leitung kostet das nichts, das Paket hat ohnehin 1232 Byte; im Speicher eines Servers höchstens rund 0,6 KB je Eintrag. |
| DB11 | **Gleiche `seq` verknüpft ebenso.** Ab 23:00 veröffentlicht ein Knoten für heute und morgen (DH13). Nähme er für beide denselben Record, stünde in beiden Einträgen dieselbe `seq`, offen lesbar. Auch zwei Records im Abstand weniger Millisekunden, von derselben IP an dieselben Server, fallen auf. | Jeder Tag bekommt seinen eigenen Record (SPEC 2.1). 4d.4: den Eintrag für morgen zu einer zufälligen Zeit zwischen 23:00 und Mitternacht schicken, nicht zusammen mit dem für heute. |
| DB12 | **26 h sind knapp.** Ein Eintrag für morgen, um 23:00 veröffentlicht, darf genau 26 h gelten (1 h bis Mitternacht, der Tag, 1 h Nachlauf). Geht die Uhr des Servers nach, sieht er mehr als 26 h und lehnt mit `future` ab. Das trifft nur Records mit einer `ttl` über 25 h; der eigene Record gilt 1 h (2). | 4d.4: `ttl` beim Standard von 3600 s lassen, dann ist der Abstand groß genug. |
| DB13 | **Zufällige Nonces unter einem gemeinsamen Schlüssel**: Alle Pakete eines Netzes nutzen `k_dht`, die Nonce hat 96 Bit. Nach 2^32 Paketen liegt die Wahrscheinlichkeit für eine doppelte bei etwa 2^−33. Eine doppelte verriete nur Fremden ohne `appKey` etwas. | So lassen. |
| DB14 | IPv4 als `::ffff:a.b.c.d` in einem `contact` zählte als IPv6 und umginge so die Vielfalt pro /24 (DH12). | Schon beim Lesen der Nachricht ungültig. |
| DB15 | DH10 ließ offen, wo `t` und Absender in einer Anfrage stehen und welche Zahl welches Ergebnis meint. | Festgelegt in DH10 und SPEC 2.1. |
| DB16 | **TypeScript hielt die Kommazahl `-0.0` für die ganze Zahl 0**, Go und Rust nicht. In den Formaten der DHT behoben, mit Vektoren. Dieselbe Prüfung steht auch an älteren Stellen in TypeScript: Der Frame `82 03 f9 80 00` (`DONE` mit ID `-0.0`) wird dort angenommen, in Go abgelehnt (beides ausprobiert) und nach dem Code auch in Rust. Gefährlich ist das nach heutigem Stand nicht, aber es widerspricht 5.4 und „alle drei entscheiden gleich“. | Erledigt mit GK (SPEC 0.124): `isInt` und `isUint` in `cbor.ts` prüfen überall, auch in den Formaten der DHT. |
| DB17 | Der alte Vektor „alg-relay: empty peer ID“ in `multiaddr.json` prüfte das nie: Seine Bytes waren ein unbekannter Code. | Berichtigt, der gemeinte Fall ist dazugekommen. |
| DB18 | `admin.config.get` zeigt `dht` mit `on`; in `node.json` ist `on` unbekannt. Wer die Ausgabe hineinkopiert, bekommt einen Fehler mit Pfad. | So lassen: `on` neben `true`/`false` wäre doppelt. In 11.4 steht es. |
| DB19 | `"mode": "server"` mit leerem `listen` und ohne `port` ist gültig, hat aber weder Port noch IP. | Beim Start ein Fehler, der beides nennt. **Erledigt mit 4d.3** (DU3). |
| DB20 | In 768 Byte passen im Profil `pq` 7 Relay-Adressen, mehr als die 4 aus `relay.use`. | Die Grenze reicht. |
| DB21 | Records und Tickets lehnen `udp` ab, weil dort nur wählbare Adressen stehen sollen. | Kommt QUIC (Phase 7), muss `/udp/…/quic-v1` wieder erlaubt werden; bis dahin lehnen ältere Knoten einen solchen Record ganz ab. In Phase 7 einplanen. |
| DB22 | Die 23 neuen Fälle für `dht` standen nur in `config.json`, nicht in `js/examples/config-vectors.ts`, das die Datei erzeugt. Beim nächsten Erzeugen wären sie still weggefallen (gefunden beim Zusammenführen). | Nachgetragen; Datei und Programm stimmen wieder überein. |

Erledigt 4d.2 (2026-12-23, SPEC 0.122): Routing-Tabelle und Speicher als reine Funktionen in allen drei Sprachen: `js/src/dht-table.ts` und `dht-store.ts`, `go/dht_table.go` und `dht_store.go`, `rust/src/dht_table.rs` und `dht_store.rs`. Sie senden nichts und kennen weder Uhr noch Zufall. Die Tabelle gibt zurück, wen der Knoten als Nächstes mit `ping` fragen soll: `dhtCandidate` (jemand wurde genannt), `dhtAnswered` (hat signiert geantwortet), `dhtFailed` (Frist vorbei), `dhtRemove`; dazu `dhtNearest` und `dhtCloserCount`. Der Speicher hat `dhtStorePut`, `dhtStoreGet` und `dhtStoreSweep`; ob die Signatur stimmt, sagt ihm eine Funktion des Aufrufers. Die Länge der IDs ist die der eigenen ID (32 Byte, für Mainline 20). Vektoren `vectors/dht-table.json`: 49 Folgen mit 1863 Ereignissen, berechnet von einem eigenen Modell (`dht-table.py`), das anders gebaut ist als die drei Umsetzungen. Gegenprobe: 28 absichtlich eingebaute Fehler in TypeScript fielen alle auf, die unveränderte Kopie lief durch. **Der Knoten startet die DHT noch nicht.**

Befunde (Präfix DT):

| Nr. | Befund | Folge |
|---|---|---|
| DT1 | DH12 sagt für volle Buckets „antwortet er nicht, nimmt der Kandidat seinen Platz“ und danach „3 Anfragen hintereinander“. Mit nur einer Frage verdrängte jedes verlorene UDP-Paket einen alten Kontakt, und wer Kandidaten schickt, bekäme mit der Zeit die Plätze. | Es gelten immer 3 Fehlversuche. Wartet jemand auf den Platz, fragt der Knoten sofort wieder; die Entscheidung fällt so nach etwa 6 s. |
| DT2 | Zählte die Vielfalt nur Kontakte, könnte ein einziges /24 alle 4 Ersatzplätze belegen. | Kontakte und Ersatzkandidaten zählen zusammen. |
| DT3 | Jede Antwort auf `find_*` nennt bis zu 8 Kontakte, in großen Netzen meist unbekannte für schon volle Buckets. | Sind Bucket und Ersatzliste voll, fragt der Knoten Neue nicht; auch hier bleibt, wer zuerst da war. |
| DT4 | Die Antwort eines Ersatzkandidaten kann Stunden her sein, wenn er nachrückt. | Er rückt an die erste Stelle und wird sofort gefragt. So räumt sich eine Liste mit toten Ersatzkandidaten von selbst auf. |
| DT5 | **Neue Adresse einer bekannten Peer-ID**: Die Signatur eines `pong` deckt die Adresse des Antwortenden nicht ab. Ein Teilnehmer könnte einen fremden Knoten unter seiner eigenen Adresse nennen, das `ping` durchreichen und danach dessen Anfragen verschlucken. | Die alte Adresse bleibt, solange sie antwortet. Die neue wird nur gemerkt und gilt nach 3 Fehlversuchen der alten. |
| DT6 | Eine Reihenfolge nach Zeitstempeln bräche, wenn die Uhr zurückspringt. | Die Listen stehen in der Reihenfolge der Antworten; `lastSeen` ist nur Auskunft (für `dht.cache`, DH17). |
| DT7 | Dieselbe IPv4-Adresse kann als `a.b.c.d` und als `::ffff:a.b.c.d` kommen und umginge so Bereich, Vielfalt und Grenze pro IP. | Überall als IPv4 behandelt, auch im Speicher. |
| DT8 | Eine Signatur zu prüfen ist die teuerste Prüfung im Speicher. | Sie kommt zuletzt und höchstens einmal. Ein gefälschter Eintrag kann darum auch `old`, `far` oder `full` ergeben; gespeichert wird er nie. |
| DT9 | Zählte ein erneuerter Eintrag für die neue Quelle, könnte ein Besitzer mit neuer IP an deren Grenze scheitern und seinen alten Record nicht ersetzen. | Eine höhere `seq` geht immer durch und zählt weiter für die erste Quelle. |
| DT10 | Springt die Uhr zurück, lägen Einträge länger als die 26 h, die 14.3 zusagen soll. | Beim Lesen und Aufräumen fällt auch weg, was mehr als 26 h voraus abläuft. |

Für die nächsten Schritte:

- **4d.3**: Zu einem Kontakt soll höchstens ein `ping` offen sein. Mehrere Antworten nennen oft zugleich denselben Kandidaten, und die Tabelle merkt sich offene Fragen nicht. Auch die 20 `ping` pro Sekunde (DH16) gehören in den UDP-Dienst; fällt dadurch ein `ping` aus, geht in der Tabelle nichts verloren. (Nachtrag 4d.7: Ein neuer Server fehlt dann aber bis zu eine Stunde, KU8.)
- **4d.3**: Antworten auf `find_*` enthalten keinen TCP-Port (DH10). Ein unbekannter Port (`null`) lässt den bekannten stehen.
- **4d.4**: Beim Auffrischen den Kontakt fragen, der im Bucket an erster Stelle steht (am längsten ohne Antwort). Sonst fallen tote Kontakte in vollen Buckets kaum auf, weil dort niemand Neues mehr gefragt wird (DT3).
- **4d.5**: Mit `verify` ruft der Knoten `dhtAnswered` erst nach der Prüfung auf; ein Feld „geprüft bis“ kommt dann dazu.

Erledigt 4d.3 (2026-12-23, SPEC 0.126): UDP-Dienst in allen drei Sprachen: `dht-guard` (Zeitfenster, Nonces, Grenzen; reine Funktionen), `dht-service` (Sockets, Anfragen beantworten, eigene Anfragen, `ping`) und `dht-node` (Anschluss an `node.json`: Rolle, Port, IPs), je in `js/src/`, `go/` und `rust/src/`. Ein Knoten mit `dht` startet den Dienst und beendet ihn mit sich; `RunningNode` und die Start-Zeile nennen `dhtPort` und `dhtPortTaken`, `alligator run` meldet einen Port, der nicht zu haben war. Neue Grenzen in `limits`: `dhtRequestsPerIp`, `dhtStoresPerIp`, `dhtEntries`. Vektoren `vectors/dht-guard.json`: 10 Folgen mit 467 Ereignissen aus einem eigenen Modell (`dht-guard.py`). Geprüft auf Loopback: je Sprache 3 Knoten, dazu Rollenwechsel, falsche, fremde, alte und wiederholte Pakete, geschlossener Port (10054) und zu großes Paket (10040); `interop/dht.ts` (auch aus `interop/run.ts`): 9 Kombinationen mit `ping`, `store`, `find_value`, `find_node`, gemessene Größen 256/256, 416/1232, 1232/256, kein UDP-Socket ohne `dht`. Nicht geprüft: Linux, macOS, IPv6 zwischen zwei Rechnern, `0.0.0.0` mit Firewall (DB9), Race-Detektor von Go (braucht cgo).

Befunde (Präfix DU):

| Nr. | Befund | Folge |
|---|---|---|
| DU1 | **Der Port von TCP ist für UDP nicht immer zu haben** (bestätigt DB8). Windows sperrt für UDP andere Bereiche als für TCP, hier z. B. 59649–59748, mitten in den Nummern, die das System bei `tcp/0` vergibt. In den Tests kam das mehrmals vor. | Bei `"port": null` nimmt der Knoten dann irgendeinen und meldet `dhtPortTaken`. Ein gesetzter `port` bleibt ein Fehler. Tests suchen einen Port, der für beide frei ist. |
| DU2 | **`auto` und der Port**: Nach DH3 hat ein Client einen zufälligen Port. Bei `auto` müsste jeder Rollenwechsel den Socket tauschen, offene Anfragen gingen verloren, und der Server-Port könnte inzwischen belegt sein. | **Abweichung von DH3**: `auto` öffnet den Server-Port beim Start und behält ihn in beiden Rollen. Nur `"mode": "client"` nimmt einen zufälligen. |
| DU3 | DB19: `"mode": "server"` ohne `port` und ohne TCP-Adresse. | Fehler beim Start, der `dht.port` und `listen` nennt. `auto` bleibt dann Client. |
| DU4 | **Zu viele `store`**: DH16 sagt nicht, was der Server dann tut. Schwiege er, zählte das beim Fragenden als Fehlversuch, und ein gesunder Server fiele aus dessen Tabelle. | Antwort `full`, ohne die Signatur zu prüfen. |
| DU5 | **Nonces kosten Speicher.** Merkte sich der Knoten auch die abgelehnter Anfragen, könnte eine Quelle den Platz trotz der Grenze pro IP füllen. | Nur angenommene Anfragen zählen, höchstens 100 000. Danach verwirft der Knoten neue Anfragen, statt alte Nonces zu vergessen: Sonst wäre Wiederholen wieder möglich. |
| DU6 | Eine erste falsche Antwort mit richtiger `txid` und Adresse beendet die Anfrage. Wer mitliest und den `appKey` hat, kann sie also stören. | So lassen: höchstens eine Prüfung je Anfrage. Wer das kann, kann das Paket auch unterdrücken; die Suche fragt mehrere. |
| DU7 | **Mehrere IPs auf `0.0.0.0`**: Das System wählt die Absenderadresse der Antwort. Ist es eine andere als die gefragte, verwirft der Fragende sie, und der Server gilt als stumm. | So lassen: Die Adresse zu prüfen, schützt vor Fälschungen. Abhilfe: in `listen` die IP nennen. Bestätigt in 4d.6 (DX7). |
| DU8 | **Verstärkung mit `ping`**: Eine Anfrage mit gefälschter Absenderadresse, die sich als Server nennt, löst außer der Antwort einen `ping` (256 Byte) an diese Adresse aus. Die Antwort allein bleibt unter 3×, zusammen sind es bis zu 3,6×. | So lassen: Neue Pakete dieser Art kann nur bauen, wer den `appKey` hat (Wiederholung: DU14); höchstens 20 `ping` pro Sekunde, je Adresse einer offen. |
| DU9 | `"verify": true` bliebe ohne 4d.5 still ohne Wirkung, und der Nutzer glaubte sich geschützt. | Fehler beim Start bis 4d.5. |
| DU10 | Bei einem Netzwechsel (4f.7) ist die Erreichbarkeit erst wieder `unknown`. Ein Knoten mit `auto` wird dadurch kurz Client und vergisst die Einträge für andere. | So lassen; die Besitzer veröffentlichen neu. 4d.4: Häufigkeit ansehen, notfalls eine Frist, bevor er vergisst. |
| DU11 | **`portMapping` leitet nur TCP weiter.** Hinter einem Router ist ein Knoten dann für TCP `public`, also bei `auto` Server, sein UDP-Port aber von außen zu. | Kein Schaden (DQ4: niemand nimmt ihn auf), aber auch kein Nutzen. Für 4d.4: den UDP-Port ebenfalls weiterleiten. |
| DU12 | Kontakte mit einer IPv6-Adresse `fe80::…` sind nicht zu fragen: Die Zone (Schnittstelle) steht nicht in der Nachricht. | So lassen; im LAN haben Knoten auch IPv4 oder andere IPv6-Adressen. |
| DU13 | **mDNS bei mehreren TCP-Adressen**: TypeScript nannte im LAN den Port der letzten Adresse aus `listen`, Go und Rust den der ersten. | Behoben: überall die erste (SPEC 2), mit Test in allen drei Sprachen. |
| DU14 | **Wiederholung bei anderen Servern**: Jeder Server merkt sich Nonces nur für sich, und eine Anfrage nennt den gefragten Server nicht. Wer ein Paket mitgelesen hat, kann es also auch ohne `appKey` binnen 60 s an jeden anderen Server einmal schicken, mit gefälschter Absender-IP. DU8 gilt damit nicht nur für Teilnehmer. | So lassen: je mitgelesenem Paket und Server höchstens eine Antwort und ein `ping`, zusammen bis zu 3,6×. Den Server in der Anfrage zu nennen, ginge beim Bootstrap nicht, weil seine Peer-ID dort oft unbekannt ist. Gemessen in 4d.6: 3,0× (DX8). |

Hinweise für die nächsten Schritte:

- **4d.4**: `dhtAsk` stellt eine Anfrage und führt die Tabelle selbst nach (Antwort, Fehlversuch, Kandidaten). Die Suche braucht nur noch Reihenfolge, α und Ende. `dhtHint` nennt dem Dienst einen Kandidaten (Bootstrap, `dht.cache`), `dhtStatus` liefert Rolle, Port und Zahlen für `admin.status`.
- **4d.4**: `bootstrap` ist gelesen, aber ohne Wirkung. Die App bekommt `dhtPortTaken` schon, zeigt es aber noch nicht.
- **4d.4**: SPEC 14.1 und 14.3 brauchen die Zeilen aus DH20, sobald ein Knoten veröffentlicht. Heute liegen Kontakte und Einträge nur im Arbeitsspeicher.
- **4d.5**: Fehler bei `verify` im Start entfernen (`dht-node`, SPEC 2.3 und 11.4).

Erledigt 4d.4 (2026-12-23, SPEC 0.128): Suche, Veröffentlichen, Startkontakte, Auffrischen und Rollenwechsel in allen drei Sprachen. Reine Funktionen: `dht-search` (Reihenfolge und Ende), `dht-schedule` (Zeiten zum Veröffentlichen), `dht-cache` (Datei `dht.cache`); dazu `dht-lookup` (`dhtFind`, `dhtLookup`) und `dht-run` (die Schleife im Knoten). Die DHT ist eine Quelle des Verbindungsmanagers (`discover`), `portMapping` leitet auch den UDP-Port weiter. Neu: `node.dht.info` (90), `admin.dht.lookup` (92), `dht` in `admin.status`, Befehl `alligator node dht lookup`, `alligator node status` in Worten, Kachel „DHT“ in der App und eine Warnung bei `dhtPortTaken`; für Anwendungen `nodeDhtLookup` und `nodeDhtStatus`. Datenschutz: Auskunft und Löschung (SPEC 14.4). Vektoren `vectors/dht-search.json` aus einem eigenen Modell (`dht-search.py`). Geprüft auf Loopback: je Sprache 11 Knoten, alle 121 Suchen; `interop/dht.ts` mit 12 Knoten (je 4 TS, Go, Rust), 132 Paare finden und rufen sich nur mit der Peer-ID, auch nach einem Neustart nur mit `dht.cache`, nach Mitternacht und eine Stunde später (gestellte Uhr); `metadata: 2` startet in keiner Sprache. Nicht geprüft: Linux, macOS, zwei Rechner, echte Router, mehr als 12 Knoten, Race-Detektor von Go (braucht cgo).

Befunde (Präfix DV):

| Nr. | Befund | Folge |
|---|---|---|
| DV1 | **Ein Netz, das auf einmal startet**: Die ersten Einträge gehen an die wenigen Server, die ein Knoten schon kennt, nicht an die nächsten, und blieben 45 min dort. In `interop/dht.ts` lagen so nach dem Start manche nur bei 1 bis 3 Servern. | **Ergänzung zu DH13**: Hat sich die Zahl der Kontakte seit dem letzten Eintrag verdoppelt, geht er noch einmal hinaus, frühestens nach 60 s (SPEC 2.4). Grenze: Bei großen Netzen wächst die Tabelle langsamer als das Netz; dann gleicht es das Veröffentlichen alle 45 min aus. |
| DV2 | **8 nächste, aber nur 7 nehmen an**: Ist der Besitzer selbst Server und nah am Ziel, zählt ihn der achte zu den näheren und antwortet `far`. | So lassen: Mit dem eigenen Speicher liegt der Eintrag bei 8. `published` nennt nur die anderen, 7 oder 8 ist also normal. |
| DV3 | **Die Suche nach dem ersten Treffer beenden?** Ein weiter entfernter Server kann einen älteren Eintrag haben als ein näherer. | Sie geht bis zum Ende weiter. Der erste gültige Record genügt aber, um mit dem Wählen zu beginnen; spätere kommen in den Wettlauf dazu (KU10). Steht die Verbindung, bricht der Knoten sie ab. |
| DV4 | **Ungültige Einträge**: Ein Server könnte immer etwas Falsches liefern und bliebe Kontakt, weil seine Signatur stimmt. | Der Knoten prüft den Eintrag, bevor die Antwort in der Tabelle zählt. Falsches gilt als keine Antwort; nach 3 Mal fällt der Server heraus. |
| DV5 | **Endlose Suche**: Ein Angreifer mit dem `appKey` kann immer nähere, erfundene Server nennen. | Höchstens 100 Anfragen je Suche, dazu die Frist von 10 s (SPEC 9.2). |
| DV6 | **DU10 angesehen**: Unter 3 Helfern ändert ein Netzwechsel die Rolle nicht. Sonst wird ein Knoten mit `auto` höchstens etwa einmal pro Minute Client (Sperrzeit aus 13.1) und meist gleich wieder Server. Vergäße er jedes Mal alles, fehlten die Einträge bis zu 45 min. | Er gibt sie als Client nicht heraus, vergisst sie aber erst nach 10 min (SPEC 2.3). |
| DV7 | DH13 sagt nicht, wie ein Knoten merkt, dass sich seine Adressen ändern: Relay, Port-Mapping, Prüfung und Netzwechsel ändern sie an verschiedenen Stellen. | Er vergleicht die Liste alle 5 s. Ohne Netzverkehr, und keine Stelle kann vergessen werden. |
| DV8 | Auch ein Server fragt sich nicht selbst; er fände also einen Eintrag nicht, der nur bei ihm liegt. | Er sieht vor der Suche im eigenen Speicher nach und legt den eigenen Eintrag auch dort ab, wenn er nah genug ist. |
| DV9 | **Ein neuer Server bleibt unbekannt**, wenn er nur antwortet: Andere lernen ihn aus seinen Anfragen kennen. | Wird ein Client zum Server, sucht er noch einmal seine eigene ID. |
| DV10 | **Viele Knoten hinter einer IP** teilen sich die Grenzen je IP (50 Anfragen pro Sekunde, 30 `store` pro Minute). Darüber kommt keine Antwort, und gesunde Server zählen beim Fragenden als stumm. Die 12 Knoten auf `127.0.0.1` liefen in diese Grenze, auch in `dialsPerIp`. | Tests setzen die Grenzen höher. Für echte Netze so lassen, in 4d.6 mit zwei Clients hinter einem NAT messen. Gemessen mit bis zu 90 (DX9). |
| DV11 | **Signieren in Rust ohne Optimierung** dauert so lange, dass 11 Knoten in einem Testprozess die Frist von 2 s verfehlten (Test 20 bis 60 s). | Im Profil `dev` ist nur `curve25519-dalek` optimiert (`Cargo.toml`); der Test dauert unter 1 s. Fertige Programme sind nicht betroffen. |
| DV12 | `admin.privacy.delete` kann Einträge anderer im Speicher nicht zuordnen: Sie sind verschlüsselt. | So lassen, in SPEC 14.4 gesagt; sie laufen nach höchstens 26 h ab, normal nach 1 h. |
| DV13 | **Falsche Uhr**: Geht die Uhr eines Knotens mehr als 60 s falsch, verwirft jeder Server seine Anfragen, und er bleibt `alone`, ohne den Grund zu nennen. | So lassen (DH5). Für 4d.6: Falls das vorkommt, sollte `alligator node status` darauf hinweisen. Seit 4d.6 so (DX13). |
| DV14 | **Ein Kontakt, und dabei blieb es** (gefunden 2026-12-24, weil `interop/dht.ts` in 6 von 7 Läufen rot war): Ein Knoten suchte beim Start genau einmal seine eigene ID. War sein Startkontakt da noch allein, kannte er bis zur Auffrischung nach 1 h nur diesen. Auch Suchen halfen nicht, wenn der Startkontakt die Einträge selbst hatte, denn dann nennt er keine Server. Server in einem Netz ohne `verify` fallen nicht auf, weil die anderen ihnen begegnen; betroffen sind Clients und, neben Servern mit `verify`, solche ohne Token. Fiel der Startkontakt aus, fand ein solcher Client niemanden und niemand ihn, obwohl andere Server liefen. In der Prüfung traf es meist Go oder Rust, weil sie schneller starten als TypeScript und den Startkontakt fragten, bevor er jemanden kannte. | Erledigt in SPEC 0.131 (2.4), in TS, Go und Rust: Mit weniger als 8 Kontakten sucht er noch einmal nach 5, 10, 20 … s, höchstens alle 60 min. In einem Netz mit weniger als 8 Servern sind das in der ersten Stunde 9 Suchen mehr, danach eine je Stunde. Kennt er doppelt so viele Server wie vorher, geht auch sein Eintrag neu hinaus (Netz ist gewachsen). |

Hinweise für die nächsten Schritte:

- **4d.5**: `dhtAsk` hat ein Argument, das die Antwort prüft, bevor die Tabelle sie zählt (`valid`, DV4). `verify` kann dort ansetzen; die Regel „Antworten ungeprüfter Kontakte zählen nicht“ gehört in `dhtFind`. `paths` sind mehrere Listen aus `dht-search`, die sich merken, wen eine andere schon gefragt hat. ID 91 (`node.dht.join`) ist frei. `verified` in `admin.status` ist bis dahin `null`. In SPEC 2.3 und 11.4 die Sätze zu `verify` und `paths` ändern.
- **4d.6**: DV10 messen, ebenso DU7 und DU14. Ein Netz, das Docker auf einmal startet, trifft DV1. `dhttest serve` liest Befehle (`lookup`, `call`, `status`, `clock`) und eignet sich für die Knoten im Netz.
- **4d.7**: Mit einem Headless-Service fragt der Knoten alle IPs des Namens, immer 8 zugleich, bis 8 geantwortet haben. Bei jedem neuen Versuch löst er den Namen neu auf. Seine eigene IP zählt nicht als Antwort.
- **4d.8**: `dht-search` hängt nicht an der Länge der IDs; für Mainline kommen andere Grenzen dazu (200 Anfragen, 4 Suchen). `dht-schedule` passt nicht: Dort wechselt der Schlüssel anders.

Erledigt 4d.5 (2026-12-23, SPEC 0.129): Schutz als Option in allen drei Sprachen. `"verify": true` mit `node.dht.join` (ID 91): Nur Kontakte, die ein Token mit dem Recht gezeigt haben, kommen in Tabelle, `dht.cache`, Suchen und Antworten. `"paths"` 1 bis 4: getrennte Pfade bei jeder Suche. Neue Module, je Sprache gleich: `dht-check` (wer als Nächstes geprüft wird; reine Funktionen), `dht-verify` (wer geprüft ist, laufende Prüfungen), `dht-join` (die Methode und die Verbindung dafür); `dht-search` kann mehrere Pfade; im Authorizer `tokenGrant` (ein Recht, das die Verbindung überdauert) und ein Zähler für Änderungen der Regeln. `verified` in `admin.status`; `alligator node status` und die Kachel der App sagen, dass die Kontakte geprüft sind, und bei `alone`, dass vielleicht das Token fehlt. Vektoren: `vectors/dht-check.json` (15 Folgen, 1203 Ereignisse, 34 Zeiten; Modell `dht-check.py`) und 22 Suchen mit Pfaden in `vectors/dht-search.json`; die alten sind unverändert. Geprüft auf Loopback: je Sprache Dienste und ganze Knoten; `interop/dht.ts` mit 12 Servern in drei Sprachen (3 ohne Recht, 3 widerrufen, 3 abgelaufen) und mit 12 Angreifern nahe am Ziel (ein Pfad findet nichts, drei finden den Eintrag). Nicht geprüft: Linux, macOS, zwei Rechner, Prüfungen durch einen NAT, viele Angreifer mit eigenen IPs (4d.6), Race-Detektor von Go (braucht cgo).

Befunde (Präfix DW):

| Nr. | Befund | Folge |
|---|---|---|
| DW1 | **Grenzen mit mehreren Pfaden** lässt DH14 offen. Eine gemeinsame α ließe einen langsamen Pfad die anderen aufhalten; 100 Anfragen je Pfad machten eine Suche viermal so teuer. | α = 3 und das Ende gelten je Pfad. Die 100 Anfragen teilen sich gleich auf (100, 50, 33, 25), sonst verbraucht ein Pfad mit endlos erfundenen Servern die der anderen. Die 10 s gelten für die ganze Suche, und sie zählt als eine der 8. |
| DW2 | **Einen Server wegnehmen**: Gälte für „schon gefragt“ nur die ID, könnte ein Angreifer im ersten Pfad einen ehrlichen Server mit falscher Adresse nennen; kein anderer Pfad fragte ihn dann noch. | Derselbe Server ist er nur mit derselben ID **und** Adresse. |
| DW3 | **Was Pfade nicht können**: Sitzen viele Angreifer nahe am Ziel, stehen sie schon in der eigenen Tabelle, und jeder Pfad beginnt bei einem von ihnen. Ein Pfad endet nach 8 Antworten: 12 Angreifer halten einen Pfad auf, aber nicht drei (so im Test); etwa 24 hielten auch drei auf. | In SPEC 2.4 gesagt: `paths` hilft gegen einzelne auf dem Weg, `verify` gegen viele. Gemessen in 4d.6: Es zählt die Zahl der Netze, nicht der Angreifer (DX15). |
| DW4 | **Wann endet ein Recht?** Ein Biscuit hat kein Feld für den Ablauf, nur Prüfungen, auch in später angehängten Blöcken. | Der Knoten fragt den Authorizer nach späteren Zeiten und sucht das Ende durch Halbieren, bis 25 h voraus, damit er das Ende des Tokens vom Ende der 24 h unterscheiden kann. |
| DW5 | **Mehrere Tokens**: DH14 nimmt den frühesten Ablauf der benutzten Tokens. Wer sein Token erneuert hat und beide zeigt, fiele beim Ablauf des alten heraus, obwohl das neue das Recht noch gibt. | **Abweichung von DH14**: bis das letzte Token endet, das dieses Recht gibt, höchstens 24 h. |
| DW6 | **Widerruf ohne Verbindung**: Der Authorizer vergisst die Tokens eines Peers mit dessen letzter Verbindung. Geprüft muss aber länger gelten, und ein Widerruf muss trotzdem wirken. | Der Knoten behält die Tokens des Rechts und einen Zähler, der bei jeder Änderung an Widerrufen, Roots, Bereichen und Gruppen steigt. Er vergleicht ihn vor jeder Benutzung; nur nach einer Änderung prüft er neu. |
| DW7 | **Schleife und Blockade**: Ruft jeder vor seiner Antwort zurück, rufen sich zwei ohne Ende auf oder warten aufeinander. | Wer auf dieser Verbindung schon einen eigenen Aufruf offen hat, antwortet, ohne zurückzurufen. Der Rückruf hat 5 s, die ganze Prüfung 10 s. |
| DW8 | **Flut von Verbindungen**: Ein Angreifer kann beliebig viele Kontakte erfinden, auch mit der IP eines Unbeteiligten. | Geprüft wird erst nach einem gültigen `pong` mit TCP-Port: Die Verbindung geht nur an eine IP, die selbst geantwortet hat. Dazu 4 Prüfungen zugleich (3 für ungefragte), eine je Quelle, 64 warten. Wer viele IPs hat und Prüfungen 10 s hinhält, belegt so höchstens 3 Plätze; der vierte bleibt für Suchen frei, und Quellen mit weniger Fehlschlägen kommen zuerst. Schnell abgelehnte Verbindungen begrenzt nur `dialsPerIp` je IP. Gemessen in 4d.6 (DX10). |
| DW9 | **Pause nach einem Fehlschlag**: DH16 erlaubt je Kontakt eine Prüfung pro Stunde. Ein einziger Abbruch schlösse einen gesunden Server für eine Stunde aus. | **Abweichung von DH16**: 1, 2, 4 … höchstens 60 min. Die Pause gilt für Peer-ID **und** Adresse; sonst könnte jemand einen fremden Server sperren, indem er dessen Peer-ID nennt. |
| DW10 | **Das Token kommt später**: Bekommt ein Knoten sein Recht erst nach dem Start, pausieren ihn die anderen schon. | Zeigt er sein Token selbst, endet die Pause, und er bekommt sofort einen `ping`. Im Test gefunden: Ohne diesen `ping` blieb er draußen, bis ihn wieder jemand nannte. |
| DW11 | **`verify` nur in einem Teil des Netzes**: Wer es nicht hat, bietet `node.dht.join` nicht an (`404`) und fehlt in den Tabellen der anderen, auch mit Token. | So lassen und in SPEC 2.3 gesagt: in alle Server eines Netzes. Böte jeder Knoten mit `dht` die Methode an, sähe er sich geschützt, ohne selbst zu prüfen. |
| DW12 | **`dht.cache`** hielt auch Kontakte, deren Recht geendet hat; nach einem Neustart fragte der Knoten sie zuerst. | Wer abgelaufen oder widerrufen ist oder kein Recht gezeigt hat, fällt auch dort heraus. Nur nach den 24 h bleibt er als Startkontakt. Geschrieben wird die Datei dabei nur, wenn sie ihn enthielt; sonst schriebe jeder Fremde auf die Platte. |
| DW13 | **Doppelte Verbindung** (5.2): Wählen sich zwei zugleich, schließt eine der beiden Verbindungen, vielleicht mitten in der Prüfung. | Dann ein zweiter Versuch auf der anderen. |
| DW14 | **Zeitgrenze der Rechteprüfung** (OF9): Unter Last kann `datalogTimeMs` überschritten werden. Das darf ein gezeigtes Recht nicht beenden. | Nur ein klares Nein beendet es. Bei der ersten Prüfung bleibt es wie bei jeder Methode: `403`, nächster Versuch nach 1 min. |
| DW15 | **Löschung** (14.4): Beim Schreiben von SPEC 14.3 gefunden: `admin.privacy.delete` nahm den Kontakt aus der Tabelle, der Knoten wusste aber weiter, dass der Peer geprüft ist, samt Kopie seiner Tokens. | Behoben in allen drei Sprachen, mit Test. |
| DW16 | **Viele Server hinter einer IP** werden nacheinander geprüft, weil je Quelle nur eine Prüfung läuft. Antwortet einer nicht, warten die anderen bis zu 10 s. | So lassen: Sonst wäre die Grenze je Quelle wertlos. Auf Loopback kennen sich 9 Server mit `verify` nach wenigen Sekunden. Gemessen in 4d.6 (DX11). |
| DW17 | **`published` mit Pfaden**: Der Eintrag geht an die 8 nächsten jedes Pfads, bei 4 Pfaden an bis zu 32 Server. | So lassen: In einem ehrlichen Netz finden alle Pfade fast dieselben. Nur so liegt er auch bei den richtigen, wenn ein Pfad umgelenkt wird. |
| DW18 | **Verlorene Aufrufe beim Abbau** (6.6): Ein Aufruf, der noch auf die Tokens oder die Zulassung wartet, zählte beim Abbau einer Verbindung nicht als offen. Die Gegenseite schloss, und er endete mit `502` statt `421`; `nodeCall` wiederholt ihn dann nicht. Als offener Punkt schon bekannt (SPEC A.5). Er trifft vor allem Knoten, die sich gleichzeitig wählen; mit `verify` geschieht das nach dem Start oft. Im Dauertest mit 9 Knoten endeten 8 von rund 6000 Aufrufen so, einer davon ohne `verify`. | Behoben in allen drei Sprachen, mit Test: Mit dem eigenen `$goaway` bekommen wartende Aufrufe sofort `421`, sonst halten sie die Verbindung offen. Danach im gleichen Test kein `502` bei rund 5000 Aufrufen. |
| DW19 | **Zweimal `421`**: Einer von rund 5000 Aufrufen im Dauertest traf zweimal nacheinander auf eine Verbindung, die gerade abgebaut wurde. `nodeCall` wiederholt nur einmal (13.1). | So lassen: Der Aufrufer erfährt, dass sein Aufruf nicht lief, und darf ihn wiederholen. Zeigt es sich in 4d.6 öfter, 13.1 noch einmal ansehen. |

Hinweise für die nächsten Schritte:

- **4d.6**: Für `verify` braucht jeder Server ein Token (`right_prefix("node.dht.")`) von einem Root, dem alle vertrauen, und einen TCP-Port. In langsamen Containern `limits.datalogTimeMs` höher setzen (DW14). `dhttest serve` kennt neu `revoke` und nennt `verified=` in `status`, `dhttest find` sucht von außen mit 1 bis 4 Pfaden. Messen: DW3 mit 1 und 3 Pfaden, DW8 (Verbindungen, die ein Angreifer mit 30 IPs auslöst), DW16 hinter einem NAT, Bytes einer Prüfung im Profil `pq`.
- **4d.7**: Starten 20 Pods zugleich mit `verify`, prüft jeder 19 andere, höchstens 4 zugleich. Zeit bis `verified` 19 messen.
- **4d.8**: `verify` gilt nur für die eigene DHT; in der Mainline gibt es keine Peers mit Tokens. Die Pfade in `dht-search` hängen nicht an der Länge der IDs und gehen dort auch.

Erledigt 4d.6 (2026-12-24, SPEC 0.134): Die eigene DHT läuft in einem Netz mit Routern und NATs, ein Befehl: `node interop/docker-nat.ts dht` (rund 5½ min, dazu der Bau der Treiber). Ein Container ohne eigenes Netz, darin Network-Namespaces: ein Router, drei öffentliche /24 mit je 7 Servern (TS, Go, Rust reihum), Relay, zwei Clients hinter NAT, Angreifer. Neu: `interop/dht-world.ts` (Netz und Server), `dht-net.ts` (Szenarien), `dht-attack.ts` (Angreifer), `dht-measure.ts` und `dht-replay.ts` (Messungen). Drei Fehler gefunden und in allen drei Sprachen behoben: Die Vielfalt je /24 galt nicht in der Suche (DX1), nur je Bucket und nicht über die ganze Tabelle (DX4), und ein Netz, das auf einmal startet, blieb zum Teil eine Minute lang allein (DX2). Ein vierter (Startkontakt zu früh gefragt) war inzwischen schon in 0.131 behoben (DV14, DX16). Zwei weitere kamen nach dem Zusammenführen dazu und stehen in 0.135: Aufrufe mit `502` beim Abbau doppelter Verbindungen (DX18) und zwei Teile eines Netzes, die getrennt blieben (DX19). `vectors/dht-search.json` hat dafür 15 Suchen mit Adressen und 10 Wartezeiten mehr, `vectors/dht-table.json` 7 Folgen; die unabhängigen Modelle rechnen sie nach, die alten Vektoren sind unverändert. `alligator node status` und die App nennen bei `alone` auch die Uhr (DV13). Täglich in `nightly.yml`.

Szenarien, alle grün in zwei Läufen nacheinander (328 und 329 s mit dem Stand von 0.135; je 19 Zeilen, auf dem Entwicklungsrechner):

| Szenario | Ergebnis |
|---|---|
| (1) Jeder findet jeden | 21 Server starten zugleich und sind nach 6–7 s alle `ready` und veröffentlicht. 420 von 420 Suchen finden sofort die richtige Adresse (Median 60–110 ms, während alle zugleich suchen), 420 von 420 Aufrufen nur mit der Peer-ID gelingen. 10–18 Kontakte je Server. Dasselbe Netz mit `verify`: ebenso. |
| (2) Clients hinter NAT | A und B hinter je einem NAT, drei Sprachpaare je Art. B hat keinen Startkontakt; ihm genügt die Verbindung zum Relay (DH17). A findet B nur mit der Peer-ID in der DHT und ist nach 6–136 ms über das Relay verbunden. `eim`: nach 16–173 ms direkt. `sym`: Hole Punching gibt nach 15 s auf, es bleibt beim Relay. Vorher: `none`. |
| (3) Anderer `appKey` | 3 Knoten schicken 9–18 Pakete an die Startkontakte und bekommen kein einziges zurück (gezählt mit `iptables`). Sie finden niemanden, niemand findet sie, 0 Kontakte. |
| (4) Eclipse, Grundschutz | 30 Angreifer aus einer /24, alle näher am Ziel als jeder Server (mindestens 8 gemeinsame Bits), dazu rund 100, die auf die Buckets aller Server zielen. Sie nennen nur einander, bestätigen `store` und werfen den Eintrag weg. 20 von 20 finden den Eintrag von vorher und 20 von 20 einen, der erst während des Angriffs veröffentlicht wurde (gestellte Uhr, der alte ist abgelaufen); alle übrigen Einträge ebenso (420 von 420). Höchstens 4 der 8 genannten Kontakte sind Angreifer: 2 nach der Grenze, 2 auf Plätzen, die drei /24 nicht füllen. Vor DX1 und DX4: 0 von 20. |
| (4) Eclipse mit `verify` | Kein Angreifer in einer Tabelle, 20 von 20, auch neu veröffentlicht. |
| (5) Neustart nur mit `dht.cache` | Erst drei, dann alle 21 zugleich, ohne `bootstrap`: nach rund 2 s `ready`, 420 von 420. |
| (6) Getrenntes /24 (0.135, DX19) | Ein /24 wird abgeschnitten, die Zeit vergeht mit gestellten Uhren. Jeder Teil arbeitet für sich weiter (42 von 42 und 182 von 182 Suchen). Nach 15 min findet sofort wieder jeder jeden, denn die Einträge gelten noch. Nach 90 min sind die Einträge der anderen Seite abgelaufen (0 von 98); wieder verbunden, findet nach 15 min jeder jeden (3 Läufe), nach 180 min Trennung waren es 45 min. Mit dem Stand vor DX19 blieben es auch nach 60 min 224 von 420. |

Gemessen (`node interop/docker-nat.ts dht measure`; Bytes mit IP- und UDP- bzw. TCP-Köpfen, 21 Server):

| Größe | Gemessen | Schätzung im Plan |
|---|---|---|
| eine Suche, 1 Pfad | 8–9 Anfragen, 14–16 KB; 5–10 ms in Go und Rust, 55 ms in TS | 3–6 Anfragen, 5–10 KB (DX5) |
| eine Suche, 3 Pfade | 18–20 Anfragen, 31–33 KB | das Dreifache; es ist gut das Doppelte, weil die Pfade sich 21 Server teilen |
| einmal veröffentlichen | 16 Anfragen, 26 KB; mit 3 Pfaden 38 Anfragen, 62 KB | 13 + 12 KB; stimmt |
| Start eines Clients bis zum Eintrag | 46–50 Anfragen, 58–62 KB; mit 3 Pfaden 84–102 KB | – |
| Grundverkehr in einer Stunde, Client | 32–38 KB, davon gut die Hälfte empfangen; einmal veröffentlicht (im Mittel 1,3-mal, also eher 45 KB) | unter 30 KB (DX5) |
| Grundverkehr in derselben Stunde, Server | 55–81 KB, etwa so viel gesendet wie empfangen; die ersten 40 min nichts, dann Veröffentlichen und Auffrischen | unter 30 KB (DX5) |
| Prüfung mit `verify`, `classic` | 9–10 KB TCP je Paar, 2 Verbindungen | – |
| Prüfung mit `verify`, `pq` | 41–48 KB TCP je Paar, 4 Verbindungen | 5–10 KB und zwei Aufrufe (DX6) |
| Speicher je Server (RSS) | TS 106–139 MB, Go 15–17 MB, Rust 21–22 MB; das ganze Netz 1,5 GB | – |

Angreifer aus mehreren /24 (alle näher am Ziel; „hält“: 20 von 20 finden den während des Angriffs veröffentlichten Eintrag, „weg“: keiner):

| Angreifer | 1 Pfad | 3 Pfade |
|---|---|---|
| 30 aus 1 × /24 | hält | hält |
| 30 aus 1 oder 2 × /24, dazu rund 100 für die Buckets aller Server (DX4) | hält | – |
| dasselbe aus 4 × /24 | weg | – |
| 30 aus 3 × /24 | hält | hält |
| 30 aus 4 × /24 | weg | weg |
| 12 aus 4 × /24 | weg | weg |
| 30 aus 8 × /24 | weg | weg |

Wie oft eine Suche während des Angriffs gelingt (0.135, `dht measure rate`; je 3 Angriffe mit neuen Schlüsseln, 20 Server suchen je 5-mal):

| Angreifer | Eintrag | 1 Pfad | 3 Pfade |
|---|---|---|---|
| 12 oder 30 aus 4 × /24 | von vor dem Angriff | 240 von 600 | 600 von 600 |
| 12 oder 30 aus 4 × /24 | erst während des Angriffs veröffentlicht | 0 von 600 | 0 von 600 |
| 30 aus 3 × /24 | beide | 200 von 200 (2 Angriffe) | 300 von 300 |

Die 40 % bei einem Pfad sind immer dieselben: die 8 von 20 Servern, die den Eintrag selbst speichern. Alle anderen, also auch jeder Client, finden ihn nicht. Dass ein ehrlicher Server schneller ist und die Suche trotzdem gelingt (DX17, dort 2 von 40), kam hier in 360 Suchen nicht vor.

Befunde (Präfix DX):

| Nr. | Befund | Folge |
|---|---|---|
| DX1 | **Vielfalt nur in der Tabelle**: `perSubnet` begrenzte Kontakte, nicht die Suche. Ein einziger Angreifer in der Tabelle nennt 8 weitere, und diese 8 sind dann die nächsten: Alle 8 Speicherorte lagen bei ihnen, ein neuer Eintrag war für alle verloren (0 von 20), obwohl `published` 8 meldete. Der alte Eintrag blieb auffindbar; deshalb fiel es erst auf, als der Test auch neu veröffentlichte. | Behoben in allen drei Sprachen (SPEC 2.4): In der Suche und im Ergebnis stehen aus einem öffentlichen /24 bzw. /48 zuerst nur die `perSubnet` nächsten. Gefragt wird zuerst, aus wessen Netz der Pfad am wenigsten Server gefragt hat: Sonst verbrauchten Angreifer, die immer nähere erfinden, alle 100 Anfragen. |
| DX2 | **Start auf einmal**: Go- und Rust-Server sind schneller bereit als ein Startkontakt in TS. Ihr erster Versuch ging ins Leere, der nächste kam erst nach 1 min: 5 von 21 blieben so lange `alone`. In Kubernetes (4d.7) träfe es jeden neuen Cluster. | Behoben in allen drei Sprachen: 5, 10, 20, 40, 80, 160, 320 s, dann alle 10 min (ändert DH17). Alle 21 sind nach 6–7 s bereit. |
| DX3 | **Test abhängig von der Uhrzeit**: „a network that grows quickly“ nahm die echte Uhr. Zwischen 23 und 24 Uhr UTC geht auch der Eintrag für morgen hinaus, und der Test fiel manchmal um (hier 1 von 6, auch mit dem Stand vor 4d.6). | Fester Mittag, in allen drei Sprachen. |
| DX4 | **Vielfalt nur je Bucket**: Nahe an der eigenen ID gibt es viele Buckets, und in jedem hatte ein einziges /24 zwei Plätze. Zielte jemand mit einem /24 auf die Buckets aller Server, kannte jeder ehrliche Server mindestens 8 Nähere und lehnte `store` mit `far` ab; auch seine Antworten nannten nur Angreifer. Wieder war ein neuer Eintrag für alle verloren (0 von 20). Aufgefallen ist es an einem einzelnen Messwert, der nicht passen konnte: 8 genannte Angreifer aus zwei /24. | Behoben in allen drei Sprachen (SPEC 2.2, 2.3): Wer die nächsten Kontakte bestimmt oder für `far` zählt, nimmt aus einem /24 bzw. /48 höchstens `perSubnet`, weitere erst hinter allen anderen. Danach 20 von 20, dreimal. Der Angriff gehört jetzt zu Szenario (4). |
| DX5 | **Kleine Netze kosten mehr als geschätzt**: Eine Suche endet erst, wenn die 8 nächsten geantwortet haben, also nie unter 8 Anfragen. Darum liegt auch der Grundverkehr über der Schätzung: ein Server 55–81 statt unter 30 KB je Stunde, also höchstens 2 MB am Tag. | Kein Fehler; die Schätzung für 20 Knoten war zu niedrig, die für 10 000 (10–15 Anfragen) bleibt. |
| DX6 | **Prüfung in `pq` teurer als geschätzt**: Beide Seiten prüfen sich fast immer zugleich, also zwei Handshakes. In `pq` kommt je Seite eine kurze Verbindung davor, die nur den Schlüssel holt (4.1), und Tokens sind größer. Bei 180 Kontakten rund 8 MB am Tag statt 1,7 MB. | Festgehalten. Halbieren ließe es sich, wenn nur die Seite mit der kleineren Peer-ID sofort prüft und die andere kurz wartet. Lohnt sich, falls 4d.7 es bestätigt. |
| DX7 | **Mehrere IPs auf `0.0.0.0`** (DU7) bestätigt, in allen drei Sprachen: An der ersten IP gefragt `ready`, an der zweiten `alone`, weil die Antwort von der ersten kommt. | So lassen. Im Betrieb lernen die anderen ohnehin die Adresse, von der ein Server sendet; betroffen ist nur ein Eintrag in `bootstrap` mit der zweiten IP. Abhilfe wie in DU7: in `listen` die IP nennen. |
| DX8 | **Wiederholung bei anderen Servern** (DU14): Ein mitgelesenes Paket, zweimal an 21 Server mit der Absender-IP eines Opfers: Das Opfer bekommt 21 Antworten und 5 `ping`, 27,9 KB für 9,3 KB, also das 3,0-Fache. Das zweite Mal: nichts. | So lassen: 3,0 liegt unter den geschätzten 3,6. Je Paket und Server einmal, danach ist es wertlos. |
| DX9 | **Viele Knoten hinter einem NAT** (DV10): 2, 10 und 30 Clients, alle zugleich gestartet, stehen auf 5–8 Servern und sind sofort auffindbar. Bei 90 bremst die Grenze von 30 `store` je Minute und IP: 88 von 90 sofort, die beiden übrigen warten auf ihren nächsten Versuch nach 1 und dann 2 min. Je eine Suche pro Sekunde und Knoten geht auch bei 90 gut (719 von 720, Median 19 ms). So schnell es geht, sind es für die ganze IP rund 20–30 Suchen pro Sekunde; darüber wartet jede verworfene Anfrage 2 s, gefunden wird trotzdem (629 von 630). | So lassen: Die Grenzen genügen für ein Büro oder eine Schule. Wer mehr Knoten hinter einer IP hat, setzt `limits.dhtRequestsPerIp` und `dhtStoresPerIp` der eigenen Server höher. |
| DX10 | **Flut von Verbindungen** (DW8): 30 Angreifer, die jede Verbindung festhalten: höchstens 3 zugleich je Server, 18 in 65 s. Schließen sie sofort: 30 in 65 s, einmal je Angreifer, dann greift die Pause. Betroffen waren nur 7–9 der Server; bei den anderen ist im Bucket des Ziels für dieses /24 kein Platz. Ein neuer Server ist währenddessen nach 0,2–1 s geprüft und gleich danach für alle auffindbar, 420 von 420 Suchen gelingen. | Keine Änderung nötig. |
| DX11 | **Viele Server hinter einer IP mit `verify`** (DW16): 10 Server auf einer IP und 3 andere finden einander nach 5–12 s vollständig (156 von 156); mit der Standardgrenze kennt jeder nur 5–9 geprüfte Kontakte, weil sie alle im selben /24 stehen. Mit `perSubnet` 0 sind alle 12 nach 10,5 s geprüft. Ein Angreifer auf derselben IP, der die Verbindung festhält, ändert daran nichts (10,8 s). | So lassen: Eine Prüfung je Quelle zur gleichen Zeit genügt. |
| DX12 | **8 Kontakte und 8 Speicherorte** (DQ5) genügen hier: Ohne Angreifer und unterhalb der Grenzen je IP (DX9) scheiterte keine Suche. Fallen 7 von 21 Servern auf einmal aus (eine ganze /24), finden die übrigen 182 von 182 sofort; bei 14 von 21 sind es 42 von 42. Die erste Suche dauert dann bis 6 s, weil jede Anfrage an einen Toten 2 s wartet; die zweite wieder unter 0,2 s. Auch hier hilft DX1: Die 8 Plätze verteilen sich auf alle Netze. | DQ5 für 21 Server beantwortet, für größere Netze misst 4d.7. |
| DX13 | **Falsche Uhr** (DV13) gezeigt: 90 s vor, und ein Knoten bleibt in jeder Sprache `alone`; richtig gestellt, ist er nach rund 7 s verbunden. | `alligator node status` nennt bei `alone`, was zu prüfen ist: `dht.bootstrap`, UDP, `appKey` und die Uhr. Die Kachel der App fragt nach der Uhr (alle fünf Sprachen). |
| DX14 | **DW19 und OF9** zeigten sich nicht: 1680 Aufrufe in zwei Läufen, keiner mit `421` oder `403`. `datalogTimeMs` steht im Testnetz allerdings auf 1000 (A.5). Nachtrag 0.135: Bei `interop/dht.ts` endete unter Last 1 von 924 Aufrufen mit `421` (7 Läufe, einer rot; Go → Rust). Nachtrag 0.142: in `interop/k8s-dht.ts` 1 von 60, zwei Pods, die gerade zugleich neu gestartet waren (Rust → TS, mit `verify`); 4d.8 hat an diesem Code nichts geändert. | Nur festgehalten. Ist dort einmal genau ein Aufruf mit `421` rot, allein wiederholen. |
| DX15 | **Die Grenze ist die Zahl der Netze** (DW3): Mit `perSubnet` 2 und 8 Plätzen reichen 4 fremde /24, egal ob 12 oder 30 Angreifer. **`paths` 3 hilft dagegen nicht**: Dann kennen alle ehrlichen Server 8 Angreifer, die näher sind, und lehnen einen neuen Eintrag selbst mit `far` ab. Einen, den sie noch haben, findet eine Suche mit 3 Pfaden aber immer, mit einem nie (Quote oben). DW3 vermutete, 3 Pfade hielten bis etwa 24 Angreifer. | So lassen, in SPEC 2.4 gesagt. `paths` hilft gegen einzelne auf dem Weg und überbrückt einen Angriff mit 4 Netzen höchstens 1 h, bis der Eintrag abläuft; danach hilft nur `verify`. |
| DX16 | **Zu früh gefragt** (DV14): Fragt ein Knoten seinen Startkontakt, bevor dieser selbst jemanden kennt, bleibt er mit ihm allein `ready`. Hier unabhängig gefunden, weil `interop/dht-verify.ts` umfiel, mit dem Stand vor 4d.6 in 3 von 4 Läufen. In Kubernetes mit `verify` träfe es jeden Pod. | Schon in 0.131 behoben; diese Fassung ist übernommen. Netze mit 8 oder mehr Kontakten je Knoten sind nicht betroffen, die Messwerte oben gelten also weiter. |
| DX17 | **Zwei Prüfungen hingen vom Ablauf ab**: `interop/dht.ts` verlangte 7 oder 8 Speicherorte. Wer zuerst veröffentlicht, wenn er 6 andere kennt, behält aber diesen Eintrag seine 45 min, denn 11 sind nicht doppelt so viele. Und nach dem Neustart galt die Uhr, die der Test vorher vorgestellt hatte: Der alte Eintrag war dann jünger als der neue. In „attackers near the target“ antwortete manchmal ein ehrlicher Server schneller als der eine Angreifer. | Nur die Prüfungen geändert, in allen drei Sprachen. |
| DX18 | **Aufrufe mit `502` beim Abbau doppelter Verbindungen**: 1 von rund 800 in `interop/dht.ts` (Go → Rust), 1 von 420 im Docker-Netz (Rust → TS). Wählen zwei Knoten einander zugleich an, bleibt nur eine Verbindung, die andere endet mit `$goaway`. Ein Dauertest in Go (12 Paare, je 3840 Aufrufe) zeigte es bei rund 1 von 100, einzelne Aufrufe hingen 10 s. Vier Ursachen: (1) War die Verbindung schon zu, meldete ein nie gesendeter Aufruf `502` statt `421`, und `nodeCall` wiederholt nur nach `421`. (2) Go, Rust: Das eigene `$goaway` konnte einen gerade begonnenen `CALL` überholen. (3) Go, Rust: Die Verbindung schloss, bevor die letzte Antwort in der Warteschlange stand. (4) Sagte der Aufrufer `$goaway`, bevor sein Token geholt war, wurde er dort nie zugelassen, und seine Aufrufe warteten bis zum Ende der Frist. | Behoben (0.135) mit Tests; (1) und (4) in allen drei Sprachen, (2) und (3) kann es in TS nicht geben. Danach 0 von 23 040 mit `502`, keiner hängt, 11 mit `421`. Von VM16 fehlt noch das Wiederholen idempotenter Aufrufe nach `502`. |
| DX19 | **Zwei Teile eines Netzes fanden nicht mehr zusammen**: Wer mindestens einen Kontakt hatte, fragte seine Startkontakte nie wieder. Im Docker-Netz verloren zwei Server unter Last alle Kontakte bis auf einander und blieben zu zweit: 344 von 420 Paaren, auch nach 90 s. | Behoben in allen drei Sprachen (0.135): Mit weniger als 8 Kontakten fragt ein Knoten bei jeder weiteren Suche auch die Startkontakte, die ihm fehlen, sonst einmal je Stunde. Szenario (6) prüft es im Docker-Netz. Dafür hat `dhttest` den Befehl `later <ms>`, der auch die Uhr der Wartezeiten vorstellt. |
| DX20 | **Einladungen in Docker rot** (`node interop/docker-nat.ts invite`, 5 der 6 Szenarien `limits …`; schon mit 4d.5). Zwei Ursachen: (1) Ein Gast ohne Token fragt das Relay nach `$manifest`, und das wartet auf eine Zulassung, die nie kommt (8.10). Seit 0.129 zählen wartende Aufrufe als offen. Nach dem `$goaway` des Gastes blieb die Verbindung deshalb bis zum Ende der Frist, 10 s. Beim fünften Versuch griff `connectionsPerPeer` (4), und der Gast meldete `inviting node unreachable` statt `peer not at the relay`. Gefunden bei der Abnahme von RF26. (2) Gäste in Go und Rust sind so schnell, dass über 10 Handshakes in derselben Sekunde von derselben Adresse kommen, in `pq` zwei je Verbindung; das Relay weist sie zu Recht ab (9.2). Deshalb waren sie schon vor 0.129 rot, TS-Gäste nicht. | (1) Behoben in allen drei Sprachen (0.135, SPEC 8.10): Geht ein Peer und kann ihn nichts mehr zulassen, bekommen seine wartenden Aufrufe sofort `421`. Das ersetzt den Sonderfall (4) aus DX18. (2) Nur das Szenario: Zwischen den Versuchen liegen 0,3 s, keine Grenze ist höher gesetzt. Gegenprobe mit Pausen, aber ohne (1): 4 von 6 rot. |
| DX21 | **Angreifer manchmal zu spät bereit**: Liegt zufällig ein ehrlicher Server sehr nah am Ziel, brauchen die Angreifer des Tests länger als 120 s, um 30 nähere IDs zu erzeugen (rund 1200 je Sekunde). Bei der Messung 1 von 18 Teilen; den täglichen Lauf hätte es auch getroffen. Außerdem endete eine Messung mit Fehler trotzdem mit Exit-Code 0. | Behoben, nur in `interop/`: `easyTarget` wählt unter 7 Servern den, dessen Ziel am freiesten liegt. |

Hinweise für die nächsten Schritte:

- **4d.7**: DX2 und DV14 machen den gleichzeitigen Start schnell; ein Headless-Service darf trotzdem erst Adressen nennen, wenn Pods laufen. In einem Pod-Netz ist die Adresse `lan`, dort zählt `perSubnet` nicht: Der Schutz aus DX1 und DX4 wirkt nur zwischen öffentlichen Adressen. Mit `verify` und Profil `pq` kosten 20 Pods beim Start rund 190 Prüfungen zu 45 KB, also 9 MB (DX6). Speicher: 20 Pods in allen Sprachen brauchen etwa 1,5 GB. Trennt eine Störung zwei Zonen, finden sie seit 0.135 innerhalb einer Stunde wieder zusammen, sofern `bootstrap` oder `dht.cache` Adressen beider Seiten nennt (DX19). `dht-measure.ts` zählt Bytes mit `iptables` im Namespace; in einem Pod geht das nur mit `NET_ADMIN`, sonst die Zähler der Schnittstelle nehmen.
- **4d.8**: Das Netz eignet sich für das lokale Mainline-Testnetz: `openDhtWorld` und `addHost` geben eigene Hosts mit öffentlichen Adressen, `--network none` schließt Pakete nach außen aus, `countUdp` zählt sie je Host (für „Mainline aus: kein UDP-Paket“).

Erledigt 4d.7 (2026-12-24, SPEC 0.136): Die eigene DHT läuft in Kubernetes, ein Befehl: `node interop/k8s-dht.ts` (rund 5 min, dazu der Bau der Treiber). 21 Server und 6 Clients in TS, Go und Rust, je ein Pod, kennen nur den Namen eines Headless-Service. Neu: `interop/k8s-dht.ts` (Abnahme), `k8s-world.ts` (Namespace, Pods), `k8s-control.ts` (Helfer im Cluster), `k8s-pod.sh` (läuft im Pod), `k8s-measure.ts` (Messung). Die Pods entstehen aus derselben YAML-Datei, die die Anleitung der Website zeigt; der Lauf ändert nur Namen, Anzahl und Programm. Nach außen ist nichts erreichbar (nur Headless-Services, kein NodePort, kein `hostNetwork`). Schlüssel, Tokens und `appKey` entstehen bei jedem Lauf, liegen nur in Secrets des eigenen Namespace `alligator-dht` und gehen mit ihm. Hängt der Lauf, bricht er nach 20 min ab und räumt trotzdem auf.

Die Abnahme aus Abschnitt 10, alle Zeilen grün in zwei Läufen nacheinander (289 und 324 s, je 21 Punkte; Docker Desktop, ein Kubernetes-Knoten). Zwei volle Läufe davor waren in einem Punkt rot, siehe KU8. Zwei Werte mit „/“ sind Lauf 1 und Lauf 2:

| Punkt | Ergebnis |
|---|---|
| (1) Alle starten zugleich | Alle 27 Pods bereit 8,2 / 7,2 s nach dem Anlegen, 3,8 / 3,2 s nach dem Start des letzten Programms. Eine Suche dauert im Median 66 / 65 ms, höchstens 295 / 251 ms. |
| (1) Jeder findet und ruft jeden nur mit der Peer-ID | 702 von 702 Suchen gelingen sofort, 702 von 702 Aufrufen ebenso, keiner mit `421`, `502` oder `403`. |
| (2) Anderer oder kein `appKey` | Mit dem richtigen antworten 21 von 21 Servern, Clients nie; mit einem anderen oder leeren keiner. Drei fremde Knoten schicken 9 Pakete und bekommen keines zurück; sie finden niemanden, niemand findet sie. Ohne `appKey` startet kein Programm. |
| (3) Drei Pods gelöscht, mit neuer IP zurück | Die neuen Pods laufen nach 1,5–3,2 s. Nach 16,7 / 8,4 s findet jeder die neue Adresse, bis 18,3 / 14,4 s nennt noch jemand die alte. Danach 702 von 702 Suchen, alle Aufrufe gelingen. |
| (3) Alle Server nacheinander ersetzt (`rollout restart`) | Dauer 27,8 / 29,2 s. Unmittelbar danach gelingen 529 / 467 von 624 Suchen. Wieder auffindbar sind Clients, die gerade suchen, sofort / nach 0,4 min, Server nach höchstens 1,3 min, stille Clients nach 0,4 / 3,8–5,3 min (gestellte Uhr); dann 702 von 702 Suchen und Aufrufe. In Echtzeit gemessen (`--real`, einmal): stille Clients nach 3,9, 4,7 und 5,5 min, ein Server nach 0,9 min, alle anderen sofort. Vor KU1: alle drei Clients nach 90 s noch verloren, längstens 45 min. |
| (4) Readiness, sechs Einstellungen | siehe unten; zwei davon blockieren sich selbst (KU3). |
| (5) Mit `verify` und Profil `pq` | Alle 21 Server bereit nach 6,5 / 5,5 s. `verified` 19 nach 2,0–4,3 s (Median 3,1) / 1,8–3,1 s (2,7) ab dem eigenen Start, alle 20 nach 2,0–4,3 (3,2) / 1,8–3,3 s (3,0). 420 von 420 Suchen und Aufrufe. Drei ersetzte Pods findet jeder nach 10,7 / 10,5 s; sie haben alle anderen nach 2,2–4,2 / 2,2–8,3 s geprüft. |
| (6) Zwei Netze werden eins | Zweimal 9 Server mit demselben `appKey`, die nichts voneinander wissen: innen 72 von 72, hinüber 0 von 81. Nennt ein Name im Headless-Service beide Seiten, findet nach 60,8 / 60,8 min (gestellte Uhr) jeder jeden, 306 von 306. Das ist DX19, wie dort höchstens eine Stunde. |

Readiness (je 3 Pods in Go; „Probe DHT“: bereit erst mit Kontakten in der DHT):

| Probe | `publishNotReadyAddresses` | Start | Ergebnis |
|---|---|---|---|
| TCP (Anleitung) | `true` | `Parallel` | nach 4 s bereit |
| TCP | `true` | `OrderedReady` | nach 6–7 s |
| TCP | `false` | `Parallel` | geht, aber erst nach 11–12 s: Bis eine Adresse im Namen steht, findet niemand jemanden |
| DHT | `true` | `Parallel` | nach 8–9 s |
| DHT | `true` | `OrderedReady` | **blockiert sich**: Der erste Pod wartet auf Kontakte, der zweite auf den ersten |
| DHT | `false` | `Parallel` | **blockiert sich**: Der Name nennt nur bereite Pods, bereit wird nur, wer andere kennt. `publishNotReadyAddresses: true` löst es, nach 8 s sind alle bereit |

Gemessen über eine Stunde (`node interop/k8s-dht.ts idle`, einmal; 21 Server und 3 Clients, niemand sucht; IP-Bytes im Netz des Pods mit IPv4- und UDP-Köpfen und DNS, ohne `NET_ADMIN`; die Treiber schauen alle 100 ms statt 5 s nach, ob etwas fällig ist):

| Größe | Gemessen in 4d.7 | 4d.6 (Docker) | Schätzung |
|---|---|---|---|
| eine Suche, 1 Pfad | 8 Anfragen, 13,3 KB, von jedem Client und Server und in jeder Sprache gleich | 8–9, 14–16 KB (DX5) | 3–6, 5–10 KB |
| Grundverkehr eines Servers in einer Stunde | 74–136 KB, Median TS 117, Go 122, Rust 119; gesendet und empfangen etwa gleich viel | 55–81 KB | unter 30 KB |
| Grundverkehr eines Clients in derselben Stunde | TS 68,5, Go 66,9, Rust 68,5 KB; davon rund 14 KB, weil der Service auch die Clients nennt (KU9), sonst also rund 54 KB | 32–38 KB | unter 30 KB |
| `verify`, `pq` | im Cluster nicht in Bytes gemessen | 41–48 KB je Paar (DX6) | 5–10 KB |
| Speicher (RSS) | TS 113–115, Go 16–18, Rust 8 MB | 106–139, 15–17, 21–22 MB | – |

Nach der Stunde findet wieder jeder jeden (552 von 552). Woher der Verkehr kommt, zeigen die Zehn-Minuten-Werte und derselbe Ablauf mit gestellter Uhr:

| Anteil je Stunde | Client | Server |
|---|---|---|
| Nachsehen alle 4–6 min (KU1) | 20 KB (12-mal 1,7 KB) | 20 KB, dazu rund 23 KB Antworten für andere |
| Einmal Veröffentlichen | 25 KB | rund 60 KB samt den Antworten und dem Speichern für andere |
| Stündliche Runde: Startkontakte (DX19), Buckets auffrischen, DNS | 8–10 KB, dazu 14 KB, wenn der Service den Client nennt | 13–24 KB |

Der Unterschied zu 4d.6 ist damit erklärt: Dort gab es weder das Nachsehen noch die stündliche Frage an die Startkontakte. Veröffentlicht wird alle 45 min, im Mittel also 1,3-mal je Stunde; auf Dauer sind es rund 140 KB je Stunde für einen Server (gut 3 MB am Tag) und rund 60 KB für einen Client.

Befunde (Präfix KU):

| Nr. | Befund | Folge |
|---|---|---|
| KU1 | **Einträge gehen bei einem Rollout verloren**: Server halten Einträge nur im Speicher und geben sie an niemanden weiter (DH9, DH13). `kubectl rollout restart` ersetzt alle Server in rund 25 s; danach hat keiner mehr den Eintrag eines Clients, und dieser veröffentlicht erst nach bis zu 45 min neu. Gemessen: 483 von 552 Paaren, verloren genau die drei Clients. Ersetzte Server trifft es auch, wenn sie früh dran waren. | Behoben in allen drei Sprachen (SPEC 2.4 „Nachsehen“): Der Besitzer fragt alle 4–6 min einen der Server mit seinem Eintrag und veröffentlicht neu, wenn weniger als die Hälfte ihn noch hat; nach einem Zeichen (einer antwortet nicht, hat eine neue Adresse oder ist kein Kontakt mehr) binnen 10 s, frühestens 60 s nach dem Veröffentlichen. Kein neues Nachrichtenformat. |
| KU1, die Zeiten | Alle 5 min nachsehen kostet 20 KB je Stunde (12 × 1,7 KB, gemessen) und lässt einen stillen Knoten höchstens etwa 6 min unauffindbar. Ein Server beantwortet dazu die Fragen der anderen; für ihn sind es rund 43 KB. Alle 10 min: die Hälfte, bis 12 min. Alle 2 min: 50 bzw. rund 107 KB, bis 2,4 min. Ein Knoten, der selbst sucht oder aufruft, merkt es ohnehin am Zeichen. | 5 min ± 20 %. Fehlt der Eintrag zweimal hintereinander, verdoppelt sich die Zeit, damit Server, die ihn wegwerfen, den Knoten nicht dauernd veröffentlichen lassen. Beim ersten Mal noch nicht: Ein Rollout, in dessen Mitte er nachsieht, nimmt ihm den Eintrag leicht zweimal. |
| KU1, verworfen | Server geben Einträge weiter (widerspricht DH9: Dann bekäme jeder Neue am Ziel alle Einträge, und jeder Server müsste Fremdes senden). Beim Beenden übergeben (hilft nicht bei Absturz, und beim Rollout geht auch der Empfänger bald). Der Suchende legt den Fund bei den Servern ab, denen er fehlt (hilft nur, solange ihn noch jemand hat, und verrät den Suchenden). Alle 5 min veröffentlichen (26 KB je Mal statt 1,65). Nur `ping` (sagt nichts über den Eintrag: Ein neu gestarteter Server antwortet). | – |
| KU2 | **Eine tote Tabelle**: Sucht ein stiller Client nach dem Rollout zum ersten Mal, sind alle seine Kontakte weg. Jede Anfrage wartet 2 s, die Suche endet nach 10 s ohne Ergebnis, und jeder Kontakt fällt erst nach drei Versuchen heraus. Die Startkontakte fragte er erst, wenn keiner mehr übrig war. | Behoben (SPEC 2.4 „Niemand antwortet mehr“): Schweigen 8 Kontakte hintereinander und antworten andere Startkontakte, beginnt der Knoten mit diesen von vorn. Der Name des Service wird dabei neu aufgelöst. Fällt nur das eigene Netz aus, bleibt die Tabelle. |
| KU3 | **Readiness kann sich selbst blockieren** (Tabelle oben), aber nur, wenn die Probe Kontakte in der DHT verlangt. | Die Anleitung nimmt eine TCP-Probe, `publishNotReadyAddresses: true` und `podManagementPolicy: Parallel` und sagt, warum. |
| KU4 | **Eine Probe kostet mehr als die DHT**: `tcpSocket` alle 5 s sind 267 KB je Stunde und Pod, mehr als doppelt so viel wie die DHT eines Servers. | Festgehalten. Sie bleibt auf der Maschine des Pods (kubelet). Die Messung läuft ohne Probe. |
| KU5 | **`100.64.0.0/10` zählt als `public`** (2, CGNAT). Manche Cluster geben Pods Adressen daraus. Dort gilt `perSubnet` 2, also höchstens zwei Kontakte je /24 und Bucket. | Nicht geändert, hier nicht geprüft. In so einem Cluster `"perSubnet": 0` setzen. |
| KU6 | **Suchen während eines Rollouts dauern**: Solange die meisten bekannten Adressen tot sind, brauchen sie 2–10 s, und manche nennen noch die alte Adresse. | So lassen; `connect` wählt schon mit dem ersten gültigen Record, und danach ist alles wieder unter 0,3 s. War dieser Record veraltet, scheiterte der Aufruf aber: KU10. |
| KU7 | **Auskunft und Löschung**: Der Knoten merkt sich jetzt, wer seinen Eintrag hat, also Peer-ID und Adresse. Der Test, der neue Speicher sucht, fand davon nur die Hälfte. | `admin.privacy.export` nennt diese Server, `admin.privacy.delete` vergisst sie (SPEC 14.1, 14.3, 14.4), in allen drei Sprachen mit Test. |
| KU8 | **Zwei Server kennen sich nicht**: Starten 21 Server zugleich mit `verify`, will jeder binnen etwa 2 s rund 40 `ping` senden, 20 an Genannte und 20 an frisch Geprüfte. Erlaubt sind 20 pro Sekunde (DH16). Der Rest fiel aus, und SPEC 2.3 verließ sich darauf, dass bald wieder jemand den Server nennt. Im ruhigen Netz geschieht das erst mit der stündlichen Suche. In 15 von 30 Starts fehlte so mindestens ein Paar, auch schon vor KU1; der Punkt „jeder hat alle anderen geprüft“ war deshalb in zwei vollen Läufen rot. Suchen und Aufrufe gelangen trotzdem alle. | Behoben in allen drei Sprachen mit Test (SPEC 2.3): Ein `ping` über der Grenze wartet, und die Schleife sendet ihn, sobald wieder einer erlaubt ist, höchstens 64 Knoten. An den 20 pro Sekunde ändert sich nichts. Danach fehlte in 20 von 20 Starts keiner. Die Schleife schaut alle 5 s nach, in den Treibern alle 100 ms; im Betrieb dauert es also einige Sekunden länger als hier gemessen. |
| KU9 | **Nennt der Service auch Clients**, fragt jeder Knoten auch sie als Startkontakt, beim Start und dann jede Stunde (DX19). Ein Client lauscht nicht auf dem Port und antwortet mit „Port nicht erreichbar“ (ICMP). Bei 24 Knoten sind das rund 14 KB je Stunde und Client; mit gestellter Uhr und einem Service, der nur Server nennt, fallen sie weg. | Kein Fehler. Der Headless-Service soll nur Server nennen; so ist es in der Anleitung, dort sind alle Pods Server. Der Lauf selbst bleibt beim schwereren Fall. |
| KU10 | **Ein veralteter erster Record lässt den Aufruf scheitern**: Gleich nachdem drei Pods mit neuer IP zurück waren, nannte ein Teil der Server noch die alte Adresse. Kam deren Antwort zuerst, wählte der Verbindungsmanager nur diese; der neuere Record derselben Suche kam bloß ins Adressbuch (DH15, DV3). An der alten Adresse antwortet niemand, also endete der Aufruf nach 10 s mit `503`. Gesehen beim Zusammenführen: einer von 72 Aufrufen in einem von acht Läufen; der Code war in allen drei Sprachen gleich. | Behoben in allen drei Sprachen mit Test, der ohne die Änderung rot ist (SPEC 2.4, 13.1): Jeder neuere Record gibt seine Adressen in den laufenden Wettlauf; eine Quelle darf dafür schon vor ihrem Ende Adressen liefern. Nebenwirkung: Lehnt die einzige bekannte Adresse sofort ab, wartet der Aufbau noch auf das Ende der Suche, statt gleich zu scheitern. |

Nicht geprüft: mehrere Kubernetes-Knoten (alles lief auf einer Maschine), ein anderes Pod-Netz als das von Docker Desktop, Netzregeln (NetworkPolicy), IPv6 im Cluster, echte Störungen zwischen Zonen (die getrennten Teile wussten nur nichts voneinander), mehr als 27 Pods. Dass höchstens 4 Prüfungen zugleich laufen (DW8), war im Cluster nicht zu sehen; das prüfen nur `vectors/dht-check.json` und die Tests je Sprache.

Hinweise für den nächsten Schritt:

- **4d.8**: „Nachsehen“ (KU1) gehört nur zur eigenen DHT. In der Mainline halten Knoten Einträge rund 2 h und verlieren sie auch; ob der Besitzer dort nachsieht oder nur öfter veröffentlicht, dort entscheiden (DH24). Ein Testnetz dafür braucht kein Kubernetes; das Docker-Netz aus 4d.6 reicht. In einem Cluster, der Pakete nach außen verbietet, muss `mainline` ohne Fehler aus bleiben können.

Erledigt 4d.8 (2026-12-24, SPEC 0.142): Mit `mainline` in `node.json` legt ein Knoten seine Adressen verschlüsselt in der öffentlichen Mainline-DHT ab und findet andere seines Netzes nur mit der Peer-ID, ohne einen einzigen eigenen Server. Standardmäßig aus, nur Client, in TS, Go und Rust gleich. Neue Module je Sprache: `bencode`, `mainline-message` (Anfragen und Antworten), `mainline-entry` (Schlüssel und Eintrag), `mainline-cache`, `mainline-service` (UDP), `mainline-lookup`, `mainline-run` (Startkontakte, Veröffentlichen), `mainline-node` (Einbau im Knoten), `config-mainline`. Kein neues Paket: Blinding, Tabelle, Reihenfolge der Suche und Zeitplan kommen aus der eigenen DHT, das Paket von pkarr. Vektoren `vectors/mainline.json` aus einem eigenen Modell in Python (`mainline.py`): die Beispiele aus BEP 44, 15 gültige und 31 ungültige Texte in bencode, 4 Anfragen, 41 Antworten, 6 Tagesschlüssel, 5 erzeugte und 19 gelesene Einträge, 24 Längen, `mainline.cache`; dazu 22 Fälle in `vectors/config.json`. Alle drei Sprachen kommen auf dieselben Bytes. Neues Fuzz-Ziel „Mainline answer“ in allen drei Sprachen: beliebige Bytes führen zu keinem Absturz, und bencode wird stabil wieder geschrieben. `alligator node status`, die Start-Zeile und die App zeigen den Zustand, sagen, dass Fremde weltweit die IP sehen, und warnen bei kurzem `appKey` (DQ11).

**Kein Paket ging an das echte Netz, und kein Name seiner Router wurde abgefragt.** Tests laufen auf `127.0.0.1` (dort fragt der Knoten nie nach Namen) oder in einem Container ohne Netz (`--network none`). Die neun Testtreiber starten mit `mainline` nur, wenn `bootstrap` ausdrücklich eigene Startkontakte nennt (`mainlineTestOnly`); auch das ist geprüft.

Die Abnahme: `node interop/docker-nat.ts mainline` (rund 2 min, dazu der Bau der Treiber), in zwei Läufen nacheinander grün. Router und drei öffentliche Netze aus 4d.6, darin 6 Knoten (TS, Go, Rust je zweimal). Dazu 12 Mainline-Knoten eines kleinen Servers, der nur für diesen Test nach dem Text von BEP 3, 5, 43 und 44 geschrieben ist (`interop/dht-mainline-server.ts`, eigenes bencode, prüft Signaturen mit `node:crypto`), und 12 Knoten der Rust-Bibliothek `mainline`. Zwei Werte mit „/“ sind Lauf 1 und Lauf 2:

| Teil | Ergebnis |
|---|---|
| 1 Finden | 30 von 30 Suchen (jeder sucht jeden), Median 286 / 325 ms, höchstens 750 / 760 ms; 1,2 s nach dem Start ist alles veröffentlicht. 20 Aufrufe nur mit der Peer-ID zwischen den fünf `classic`-Knoten (der sechste ist `pq`, die Profile verbinden sich nicht miteinander). |
| 1 Was die Fremden sehen | Alle 485 / 484 Anfragen mit `ro: 1`, nur Felder aus BEP 5, 43 und 44, größtes Paket 764 Byte, 74 verschiedene IDs. Kein Mainline-Knoten nimmt einen Client in seine Tabelle. Je Eintrag 8 Kopien, alle gleich lang (516 Byte kodiert); keine enthält Peer-ID oder Adresse im Klartext. |
| 2 Aus | Ohne `mainline` in 3 Sprachen 0 UDP-Pakete und 0 DNS-Fragen; eingeschaltet zählt derselbe Zähler 2 bis 4 davon, er wirkt also. Keiner der neun Testtreiber startet mit den öffentlichen Startkontakten. |
| 3 Gesperrt | Bei drei Knoten wird UDP zu allen Mainline-Knoten verworfen: Sie starten in 0,5 s, melden `alone` und rufen einander über bekannte Adressen auf. 5,0 s nach dem Freigeben sind sie wieder drin, 30 von 30 Suchen. |
| 4 Bibliothek | TS, Go und Rust finden und rufen einander über 12 Knoten der Bibliothek `mainline` (Median 0,9 / 2,4 s, höchstens 1,5 / 3,0 s). Umgekehrt liest ihr Client unsere Einträge, aus ihren Knoten und aus unserem Server. |
| 5 Lügen | 7 der 8 nächsten Knoten lügen: falsche Signatur, erhöhte `seq`, Eintrag unter fremdem Schlüssel, falsche ID, private und kaputte Kontakte, Schweigen, zu große und tief verschachtelte Antworten, alles gemischt. In allen 9 Fällen gefunden, meist unter 1 s, bei Schweigen und Unlesbarem nach 4,5 s (dreimal 1,5 s Frist). Lügen alle, findet der Knoten niemanden, nie einen Falschen. Haben 7 von 8 einen alten Eintrag, gewinnt der neue. Zu genannten privaten Adressen geht kein Paket. |
| 6 Uhr | Neuer Eintrag nach 60 min mit höherer `seq`, nicht früher; der eines gestoppten Knotens ist nach 2 h weg. Der Eintrag für morgen geht vor Mitternacht hinaus, um 22:30 noch nicht. Nach Mitternacht findet jeder jeden, auch wer nur noch den Eintrag von gestern hat (Median 1,0 s). |

Festgelegt beim Umsetzen, wo der Plan offen war:

- **Nicht nachsehen** (Frage aus 4d.7): KU1 gilt hier nicht. Die 8 Knoten gehören verschiedenen Fremden und fallen nicht gemeinsam aus wie bei einem Rollout; sie halten den Eintrag 2 h, erneuert wird alle 60 min; und jedes Veröffentlichen beginnt mit `get` auf das eigene Ziel. Nachsehen brächte nur mehr Anfragen, an denen Fremde den Knoten sehen.
- **`dht-schedule` passt doch** (Hinweis aus 4d.2): Auch hier wechselt der Schlüssel um 00:00 UTC, und der Eintrag für morgen geht ab 23:00 zu einer zufälligen Zeit hinaus. Nur die Frist nach einem Erfolg ist eine andere (60 statt 45 min).
- **Suche bis zum Ende** (statt „der erste genügt“, DH24): Der erste gültige Eintrag genügt zum Wählen, jeder mit höherer `seq` kommt sofort dazu (`more`, KU10).
- **`connect.pkarr`** steuert auch die Suche in der Mainline-DHT; ein eigener Schalter unter `connect` wäre einer zu viel. Im Verbindungsmanager ist sie eine eigene Quelle mit 15 s, damit pkarr-Relays nicht auf sie warten.
- **Nur IPv4**: Die IPv6-Hälfte der Mainline-DHT ist ein eigenes Netz mit eigener Tabelle (BEP 32). Im Eintrag dürfen IPv6-Adressen stehen.
- **`admin.privacy.export` und `.delete`** nennen dort nichts: Die Kontakte sind Fremde mit zufälligen IDs, zu einer Peer-ID gehört keiner. Der Test, der neue Speicher sucht, kennt sie jetzt mit dieser Begründung.
- **`privacy report`** (14.5) gibt es im Befehl noch nicht; SPEC sagt, was er zu `mainline` nennen muss.

Befunde (Präfix ML):

| Nr. | Befund | Folge |
|---|---|---|
| ML1 | **Die Länge verbindet Tage**: `v` ist so lang wie die Adressen des Knotens, und die ändern sich selten. Wer Einträge sammelt, erkennt so denselben Knoten trotz neuem Schlüssel jeden Tag wieder (wie DB10). | Ein Knoten füllt das Paket auf 512 oder 995 Byte auf, mit einem DNS-Eintrag, den Leser übergehen. Kein neues Format: Auch ein Paket ohne ihn wird gelesen. |
| ML2 | **BEP 44 widerspricht sich um ein Byte**: Beim `put` steht für veränderliche Einträge „weniger als 1000“ Byte (kodiert), an anderer Stelle höchstens 1000. | Schreiben höchstens 995 Byte (mit der Länge davor 999), lesen bis 996 (1000). Vektor genau an der Grenze. |
| ML3 | **Einträge sind als solche von Alligator erkennbar**: Der Name `_alligator.` steht im Klartext, weil das Paket das von pkarr ist. Wer Mainline-Knoten betreibt, kann damit zählen, wie viele es gibt, und die IPs dazu sammeln. | So gelassen und in SPEC 2.5 gesagt: Den Schlüssel des Tages verbindet ohnehin schon die IP mit dem Knoten, und ein eigenes Format brächte nur Schein. |
| ML4 | **Die IP verbindet die Tage**: Die 8 Knoten, die einen Eintrag nehmen, sehen die IP. Wer an zwei Tagen dabei ist, verbindet zwei Tagesschlüssel, sofern die IP gleich blieb. | Nicht zu verhindern ohne Umweg über andere. In SPEC 2.5 und in den Texten von Befehl und App gesagt. |
| ML5 | **Eine feste ID wäre eine Spur**: Mit derselben Knoten-ID über Netzwechsel hinweg wäre der Knoten wiederzuerkennen. | Jede Suche und jeder `ping` zeigt eine neue zufällige ID, `put` die der Suche davor (dazu gehört das `token`). |
| ML6 | **BEP 42** (ID muss zur IP passen) kennt der Client nicht. Knoten, die es verlangen, könnten Anfragen einer zufälligen ID schlechter behandeln. | Offen (SPEC A.5): Nur im echten Netz zu sehen. Die ID aus der IP zu bilden brächte ML5 zum Teil zurück. |
| ML7 | **Ein Neustart mit falscher Uhr** hätte einen Eintrag mit kleinerer `seq` ergeben, den jeder ablehnt. | Vor dem `put` liest der Knoten seinen alten Eintrag bei derselben Suche und nimmt eine höhere `seq`. |
| ML8 | **Bricht das Netz weg**, blieben 20 tote Kontakte in der Tabelle, jede Suche liefe 15 s ins Leere (wie KU2). | Antwortet in einer ganzen Suche niemand, sichert der Knoten die Kontakte in `mainline.cache`, leert die Tabelle und beginnt mit Startkontakten von vorn. |
| ML9 | **Die Bibliothek `mainline` verwirft jedes `put` ohne `target`**, ohne Fehlerantwort. BEP 44 nennt das Feld beim `put` nicht. Der erste Lauf gegen sie: kein einziger Eintrag abgelegt. | Der Client nennt `target` (SHA-1 des Schlüssels) in jedem `put` mit, in allen drei Sprachen und in den Vektoren. Wer das Feld nicht kennt, übergeht es. Ohne die Gegenprobe mit einer fremden Umsetzung wäre das erst im echten Netz aufgefallen. |
| ML10 | **Das Testnetz verlor Pakete, nicht der Client**: In 2 von 7 Läufen fand ein einzelner Knoten bis zu 27 s lang niemanden. Eine Linux-Bridge ohne eigene MAC-Adresse nimmt die kleinste ihrer Anschlüsse; kommt ein Host dazu, kann sie wechseln, und die anderen schicken an die alte. Nachgestellt: 19 von 20 Hosts erreichten den Router 16 s lang nicht, mit fester Adresse keiner. | Die drei Bridges in `interop/dht-world.ts` haben eine feste MAC-Adresse; danach 16 Läufe ohne Fehler (4 ganze, 12 nur mit diesem Teil). Gilt auch für `docker-nat.ts dht`. |
| ML11 | **Knoten der Bibliothek nennen bis zu 20 andere**, zuerst die mit einer ID nach BEP 42. Der Client liest die ersten 8 (BEP 5: 8). | So gelassen: Im Test genügt es. Im echten Netz nicht geprüft. |
| ML12 | **Die Sperre hielt neue Knoten auf**: Sie las `node.json` samt Seed, den ein Knoten aber erst beim ersten Start anlegt. Im Docker-Netz gab es ihn schon, erst `interop/dht.ts` zeigte es. | Sie liest nur noch die Einstellungen. Tests in allen drei Sprachen ohne Seed. |
| ML13 | **Nur WebSocket auf Loopback ging nach außen** (Durchsicht vor dem Zusammenführen, alle drei Sprachen): Die IPs für den UDP-Socket kamen nur aus den TCP-Adressen. Mit `listen` nur aus `/ip4/127.0.0.1/…/ws` war die Liste leer, das hieß `0.0.0.0`, also DNS-Fragen und Pakete an Fremde. Umgekehrt galt TCP auf Loopback mit öffentlichem WebSocket als „nur Loopback“. Die eigene DHT nutzte dieselbe Liste. | Beide zählen alle Listener. Den Port der eigenen DHT gibt weiter nur die erste TCP-Adresse vor. |
| ML14 | **Rust: Nach dem Schließen blieb der UDP-Socket offen.** Er hing am Dienst, und den hielt ein Kreis aus Methoden und Knoten fest. In der App scheiterte Stoppen und wieder Starten mit festem Port, mit zufälligem blieb je Start ein Socket liegen. Der Kreis bestand ein zweites Mal über das Hole Punching. Außerdem war direkt nach `stop_node` ein Port, auch der von TCP, noch einen Moment belegt. | `close_mainline` gibt den Socket frei, beide Stellen halten den Knoten nur noch schwach, und `stop_node` wartet (höchstens 2 s), bis alle Ports frei sind. Test: derselbe Knoten viermal nacheinander mit festen Ports für TCP, WebSocket, DHT und Mainline; danach ist von keinem etwas übrig. |
| ML15 | **Ein zu großer Eintrag löste in TypeScript alle paar Sekunden eine volle Suche aus**, in Go und Rust nach 1, 2, 4 … 10 min; niemand sah, warum `published` 0 blieb. | Der Knoten prüft die Größe vor der Suche, wenn sich die Adressen ändern. Passt es nicht, sucht und veröffentlicht er nicht und meldet `too-large` in `admin.status`; Befehl und App zeigen es. Im Status statt bei `node check`, weil Relays und Erreichbarkeit die Adressen im Betrieb ändern. |
| ML16 | **Auf Loopback gingen Anfragen an öffentliche Adressen**, wenn `bootstrap`, eine alte `mainline.cache` oder eine Antwort sie nannte. Die eigene DHT hat dafür schon keinen passenden Socket. | Eine Prüfung direkt vor dem Senden: auf Loopback nur Loopback, sonst nur `public`. |
| ML17 | Die SPEC nannte ein `token` außerhalb von 1 bis 128 Byte einen Fehler des Knotens; Code und Vektoren übergehen nur das `token`. | Satz in 2.5 angepasst. |
| ML18 | TypeScript: Endete der Client genau dann, wenn eine Anfrage an der Reihe war, sendete sie auf einem geschlossenen Socket, eine unbehandelte Ablehnung war möglich. | Nach dem Warten wird noch einmal geprüft. Go und Rust taten das schon. |
| ML19 | **DNS**: Go und Rust lösten die Startkontakte nacheinander und ohne eigene Frist auf; ein Server, der nicht antwortet, hielt alle auf. | Alle Namen zugleich, zusammen höchstens 5 s, in allen drei Sprachen. TypeScript und Go fragen nur nach IPv4. In Rust kann die Standardbibliothek das nicht trennen: Das System fragt dort auch nach AAAA, für denselben Namen beim selben Server, und der Knoten wirft diese Adressen weg. Eine eigene Bindung an `getaddrinfo` für drei Systeme oder ein neues Paket ist das nicht wert. |

Die Bibliothek für die Gegenprobe (vom Nutzer erlaubt, nur zum Testen): `mainline` 8.0.1, Lizenz MIT, nur mit dem Feature `node`, in `interop/mainline-peer` mit eigener `Cargo.toml` und `Cargo.lock` außerhalb des Workspace; weder die Bibliothek `alligator-is` noch Befehl oder App hängen davon ab. Ihr Lockfile nennt 48 Pakete, darunter `ed25519-dalek` 3.0.0, `curve25519-dalek` 5.1.0, `serde_bencode` 0.2.5, `sha1_smol` 1.0.1, `flume` 0.12.0, `lru` 0.18.5 und `tracing` 0.1.45; alle unter MIT, Apache-2.0, BSD-3-Clause oder Unicode-3.0. Das Programm nimmt nur Adressen aus `198.18.0.0/15` (für Messungen reserviert, führt nirgends hin), Startkontakte immer ausdrücklich, und bricht sonst ab.

Nicht geprüft: **das echte Mainline-Netz** (bewusst nie, auch nicht von Hand), also ob die Standard-Startkontakte antworten, wie viele der Knoten dort Einträge nach BEP 44 nehmen und wie lange sie sie halten; Router mit NAT zwischen Knoten und Mainline-DHT; Windows- und macOS-Firewalls, die UDP nach außen sperren; ein Netz aus Tausenden Knoten (im Testnetz sind es 12); IPv6 als Transport (gibt es nicht).

Hinweise für den nächsten Schritt:

- **AK (zufällige App-Keys)**: Die Warnung aus DQ11 hängt an `weak-key` in `admin.status.mainline`: wahr bei weniger als 20 Zeichen (`APP_KEY_MIN`), im Knoten berechnet, weil Befehl und App den `appKey` nicht kennen. AK8 kann dort den Namen von Projekt, Netz oder Service mitprüfen und dasselbe Feld neben `dht` setzen. Texte: `mainlineWeakKey` (Befehl), `center.mainline.weakKey` und `overview.warn.mainlineKey` (App). Mit einem zufälligen Schlüssel nach AK2 (26 Zeichen) verschwindet die Warnung von selbst.
- **AK3 (`appKeyFile`)**: `weak-key` liest den fertigen Schlüssel aus der geprüften Einstellung; kommt er aus einer Datei, ändert sich dort nichts. Die Sperre der Testtreiber (`mainlineTestOnly`) sieht nur `bootstrap` an.
- **Vor der Alpha**: Ein Versuch gegen das echte Netz nur von Hand, auf ausdrücklichen Wunsch, mit Wegwerf-`appKey` und Wegwerf-Seed (Zeile 4d.8).

### Offene Fragen – Vorschläge übernommen (2026-12-21, „weiter“)

Die Vorschläge gelten als entschieden und stehen schon in den Festlegungen (DH2, DH3, DH7, DH19,
DH21, DH23). Offen bleibt nur, was erst die Umsetzung zeigt: DQ1 beim Zusammenführen, DQ2 nach
dem Spike 4d.0, DQ5 nach der Messung in 4d.6 und 4d.7 (jetzt entschieden), und für 4d.8 eine Rückfrage vor dem
Herunterladen der Test-Gegenstelle (Rust `mainline` steht nicht in A.3; erlaubt 2026-12-24, nur zum Testen).

| Nr. | Frage | Vorschlag (übernommen) |
|---|---|---|
| DQ1 | Methoden-IDs: Kollisionen mit anderen Planungen. | **Abgeglichen 2026-12-22**: 66 hat der Verbindungsmanager (4f), 66–81 die Einladungen (4c, schon im Code); die DHT nimmt 90–92. **Erledigt beim Zusammenführen:** 4c 66–81, `node.conn.hold` 82, `admin.roots.info`/`admin.roots.scope` 83/84, DHT 90–92; die IDs sind nur Vorgaben, Aufrufer nehmen sie aus dem Manifest. |
| DQ2 | Blinding (DH7) ist eigene Kryptografie in drei Sprachen. Rückfall, wenn 4d.0 scheitert? | Rückfall wie in der Skizze 20.3: Eintrag mit dem echten Schlüssel signiert, aber Peer-ID nur verschlüsselt; Server prüfen dann nur Größe und Ablauf und halten bis zu 4 Einträge je Ziel, der Suchende prüft. Schwächer: Wer die Peer-ID kennt, kann Einträge verdrängen. Empfehlung: Blinding, weil es Speichern prüfbar macht und Server nichts über den Besitzer lernen. **Erledigt mit 4d.0 (2026-12-23):** Das Blinding geht in allen drei Sprachen, der Rückfall entfällt. |
| DQ3 | Soll `"mode": "auto"` einen öffentlichen Knoten wirklich zum Server machen (seine IP wird allen Teilnehmern bekannt)? | Ja, weil die DHT ohne Server nicht funktioniert und ein öffentlicher Knoten seine IP ohnehin im Record zeigt. Wer das nicht will, setzt `client`. |
| DQ4 | UDP-Erreichbarkeit wird nicht eigens geprüft (13.2 prüft TCP). Ein Server hinter einer Firewall, die UDP sperrt, wird von anderen nie aufgenommen, hält sich aber für Server. | So lassen (die Aufnahme erst nach eigener Probe, DH11, heilt das von selbst); in `admin.status` zusätzlich zählen, wie viele unaufgeforderte Anfragen kamen, damit man es sieht. |
| DQ5 | Reichen 8 Kontakte pro Antwort und 8 Speicherorte bei `k = 20`? | Ja für den Anfang (BEP 5 nimmt 8, libp2p 20); 4d.6 und 4d.7 messen, ob Suchen scheitern. 4d.6: Mit 21 Servern scheitert keine (DX12). 4d.7: Auch in Kubernetes keine, solange die Server bleiben. Werden alle ersetzt, hälfe auch kein größeres `k`; das löst KU1. **Entschieden: so lassen**, neu fragen erst bei Hunderten von Servern. |
| DQ6 | Anbieter-Einträge („wer bietet Methode X an“) für die Lastverteilung (13.5)? | Nicht in 4d. Später möglich mit demselben Format (Ziel aus `k_net` und Methodenname), aber das verrät allen Teilnehmern, welche Methoden es gibt. Erst bei Bedarf. |
| DQ7 | QUIC (Phase 7) braucht ohnehin UDP. Soll die DHT später denselben Port teilen? | Ja, dann über ein Unterscheidungsbyte vor dem Paket (QUIC setzt das oberste Bit des ersten Bytes, die DHT nicht). Jetzt nur den Port nicht anders belegen als nötig (`"port": null`). |
| DQ8 | Soll ein Knoten im Profil `pq` die DHT-Signaturen hybrid machen (ML-DSA)? | Nein: Die Peer-ID enthält keinen ML-DSA-Schlüssel, und Fälschen führt nur zu einem gescheiterten Handshake (Noise `pq` prüft). Wie beim Adress-Record (2). |
| DQ9 | Mainline-DHT selbst umsetzen oder Bibliotheken (Rust `mainline`, Go `github.com/anacrolix/dht/v2` mit BEP 44, JS `bittorrent-dht`)? | **Entschieden vom Nutzer (2026-12-21): selbst umsetzen, nur als Client.** **Beim Zusammenführen bestätigt (2026-12-22):** Mainline nur als eigener Schalter, standardmäßig aus; das ersetzt die frühere Festlegung „Mainline-DHT nicht benutzen“. Hauptgrund: Der Eintrag wird mit dem geblindeten Schlüssel signiert (DH22), zu dem es keinen Seed gibt, nur einen Skalar; Rust `mainline` und Go `anacrolix/dht` erwarten nach bisheriger Kenntnis einen normalen Ed25519-Schlüssel aus einem Seed (nicht im Code geprüft; für die Entscheidung nicht mehr nötig), nur JS `bittorrent-dht` nimmt eine eigene Signierfunktion. Dazu: Die Suche aus 4d ist schon da, KRPC ist klein (bencode, vier Anfragen, etwa 400–600 Zeilen pro Sprache); die Bibliotheken bringen einen Server-Modus und große Abhängigkeiten (9.3) und verhalten sich je Sprache anders, gleiche Vektoren wären schwer (wie P2 bei pkarr). Kein Mittelweg mit einer Bibliothek nur in Rust. Rust `mainline` höchstens als Gegenstelle im lokalen Testnetz (Rückfrage vor dem Herunterladen), dazu ein Versuch von Hand gegen die echte DHT. **2026-12-24:** Der Nutzer hat die Bibliothek erlaubt, nur zum Testen; so genutzt in 4d.8 (`interop/mainline-peer`). Der Versuch von Hand ist nicht gemacht. |
| DQ10 | Soll `mainline` auch ohne geblindeten Schlüssel gehen, damit öffentliche pkarr-Werkzeuge den Eintrag unter der normalen pkarr-Adresse des Peers finden? | Nein: Das machte den Peer weltweit über Tage verknüpfbar. Wer das will, kann später einen eigenen Wert `"plainKey": true` bekommen; jetzt nicht. |
| DQ11 | Darf ein Knoten die Mainline-DHT nutzen, wenn `appKey` schwach oder öffentlich ist? | Erlauben, aber beim Einschalten warnen (`alligator node status`, App): Dann schützt der verdeckte Schlüssel nur noch die Peer-ID, nicht mehr die Adressen. |

## 70. Schritt 4e.6: Gruppen und Zonen (übernommen in SPEC 0.95)

Wünsche (Zeile 4e.6 in Abschnitt 65): „aus DSGVO-Gründen mehrere Zonen unterstützen“, „Zonen
könnten vielleicht auch Gruppen sein“, „so, dass man mit `must` Gruppen angeben kann“, „auch
später in anderen Versionen einbauen“. Entschieden: Zonen sind einfach Gruppen, der Name ist
egal; Root und Methoden verwenden im ganzen Netz dieselben Namen.

**Ziele**

- Ein verteilter Aufruf geht nur an Anbieter, die eine verlangte Gruppe nachweisen, z. B. nur
  an Knoten in `zone:ch` oder `zone:eu`, damit Personendaten nur dort verarbeitet werden.
- Den Nachweis kann kein Anbieter fälschen: Er steht in einem Token, das ein Root des
  **Aufrufers** signiert hat und das an die Peer-ID des Anbieters gebunden ist.
- Eine Anwendung kann die Regel einmal für alle ihre verteilten Aufrufe festlegen; ein
  Anbieter kann sie über `$describe` nicht aufweichen.
- Bevorzugen geht auch (`should`), z. B. erst `zone:ch`, sonst `zone:eu`.
- Keine neue Protokollversion, keine neue Methode, kein neues Feld im HELLO: Tokens mit
  `group(…)` gibt es seit Phase 3, beide Seiten holen die Tokens der Gegenseite schon heute
  (8.10, HELLO_R). Ältere Aufrufer wählen bei `groups` unter `must` keinen Anbieter (L8).
- Direkt aufrufen bleibt der Normalfall (13.5); Gruppen wirken nur beim verteilten Aufruf.

**Befund aus dem Code** (Stand 4e.5): Ein Knoten gibt mit `rpc.tokens = held` die Referenzen
seiner eigenen Tokens in jedes HELLO, auch als Responder; `loadTokens` holt die Tokens der
Gegenseite in beiden Richtungen mit `$token` und prüft sie mit `addToken` (Root, Widerruf,
Siegel, Holder) in den Authorizer des eigenen Knotens. Der Verteiler (`distribute.ts`,
`distribute.go`, `distribute.rs`) liest diese Tokens bisher nicht. Der Befehl (`cli/src/node.rs`)
und die App (`ui/src-tauri/src/admin.rs`) bauen ihre Verbindungen ohne `access`, prüfen also
keine Tokens der Anbieter. `alligator token issue … --group g` gibt es schon.

### Festlegungen

| Nr. | Thema | Festlegung |
|---|---|---|
| GZ1 | Zone = Gruppe | Eine Zone ist eine gewöhnliche Gruppe. `zone:` vor dem Namen ist nur eine Empfehlung, damit Menschen und die App Zonen erkennen (die App zeigt sie getrennt als „Zonen“); geprüft wird überall nur der ganze Name, Byte für Byte, ohne Groß/klein-Ausgleich und ohne Rangordnung (entschieden 2026-12-22): `zone:eu` umfasst weder `zone:de` noch `zone:ch`; ein Knoten, der für mehrere Zonen zählen soll, bekommt jede als eigene Gruppe im Token (Platz: 4 KB je Token). Gründe: Ob ein Knoten für eine Regel zählt, ist eine rechtliche Frage, keine geografische (die Schweiz ist nicht in der EU, Daten dürfen aber nach der DSGVO dorthin; das entscheidet der Root bewusst mit `zone:eu` oder ohne); Präfix-Regeln sind fehleranfällig (`zone:eu` passte auch auf `zone:europe-west`). Eine Präfix-Regel bleibt als eigener Schlüssel (z. B. `groupPrefix`) später nachrüstbar; ältere Aufrufer wählen dann unter `must` keinen Anbieter (L8). Namen wie in 8.3: nur ASCII-Buchstaben, Ziffern und `_ . : / -`, 1–128 Byte. |
| GZ2 | Ein Name, eine Bedeutung im Netz | Ein Gruppenname bedeutet im ganzen Netz dasselbe: im Token die Mitgliedschaft (8.3), in `access.datalog` die Rechte der Gruppe (8.4), im Bedarf die Auswahl (13.5). Roots und Anwendungen sprechen die Namen ab (z. B. `zone:ch`, `zone:eu`, `rechenfarm`). Folge: Hat ein Knoten `group_right("zone:ch", …)`, bekommt jedes Token mit `group("zone:ch")` dort diese Rechte. Empfehlung: Zonen in `access.datalog` keine Rechte geben und die Mitgliedschaft in einem eigenen, schmalen Token ausstellen (nur `holder`, `group`, Ablauf), getrennt von den Tokens mit Rechten. |
| GZ3 | Woher die Gruppen eines Anbieters kommen | **Nur aus Tokens**, die der Anbieter als Holder vorlegt (HELLO_R bzw. HELLO und `$present`, geholt mit `$token`) und die beim Aufrufer alle Prüfungen beim Vorlegen bestehen (8.7: Vorprüfung, Signatur eines Roots, dem der **Aufrufer** vertraut, Widerruf, im Profil `pq` das Siegel, `holder` = per Noise authentifizierte Peer-ID des Anbieters). Es zählen nur `group`-Facts im **Authority-Block** (Facts aus Attenuation-Blöcken gewähren nichts, 8.3). **Nicht** zählen: Angaben des Anbieters in `$describe`, `hw`, `load`, `node.json` oder im Record; lokale Gruppenrechte aus `access.datalog` (sie sagen, was eine Gruppe darf, nicht wer dazugehört); Tokens, die der Aufrufer selbst hält. |
| GZ4 | Gültig zum Zeitpunkt der Wahl | Ein Token belegt seine Gruppen nur, wenn seine Checks jetzt erfüllt sind. Der Aufrufer wertet es mit dem Authorizer aus: Facts `peer(Anbieter)`, `node(eigene ID)`, `time(jetzt)`, **ohne** `method`, `kind` und `arg`, ohne `access.datalog`, Policy `allow if peer($p), holder($p);`, Grenzen aus 9.2. Ergibt das `allow`, gelten die `group`-Namen des Authority-Blocks, gelesen ohne Auswertung aus dem Protobuf wie `holder` (Facts `group` mit genau einem `string`-Term; ein Name gegen GZ1 zählt nicht). Folge: Ein abgelaufenes Token belegt nichts; ein Token, das sein Holder auf Methoden eingeschränkt hat (`check if method($m), …`), belegt ebenfalls nichts, weil `method` fehlt. Ein Anbieter, der Gruppen nachweisen will, legt ein uneingeschränktes Token vor. Das Ergebnis je Anbieter ist die Vereinigung über alle seine Tokens, sortiert. |
| GZ5 | Zwischenspeicher | Die Gruppen je Peer KANN der Aufrufer bis zu 60 s halten, wie Entscheidungen in 8.5 (ein gerade abgelaufenes Token wirkt so bis zu 60 s länger, bewusst in Kauf genommen). Ein neues Token des Peers leert seinen Eintrag, ein neuer Widerruf alle (sofort wirksam), mit der letzten Verbindung des Peers fällt er weg. Eine Auswertung, die eine Laufgrenze erreicht, belegt keine Gruppe und wird nicht gespeichert. |
| GZ6 | Welche Roots zählen | Standard: jeder Root, dem der Authorizer des Aufrufers vertraut (`roots` aus `node.json`, der eigene Schlüssel, 8.1). Weil bei mehreren Roots auch ein Partner-Root Zonen-Namen vergeben könnte, lassen sich die Roots für Gruppen einschränken, Name `trustGroupsFrom` („von welchen Roots ich Gruppen glaube“, entschieden 2026-12-22): (1) **in `node.json`** durch den Betreiber, gilt für alle Verbindungen des Knotens; (2) **als Option des Verteilers** (Go `TrustGroupsFrom`, Rust `trust_groups_from`), die die Liste aus `node.json` nur weiter einschränken kann (Schnittmenge), nie erweitern. Dann zählen nur Tokens dieser Roots. Eine leere Liste heißt: kein Root bestätigt Gruppen (`groups` ist dann nie erfüllt); weggelassen bzw. `null` heißt alle. **Entschieden 2026-12-22.** Vertraut der Authorizer mehr als einem Root (ohne den eigenen Schlüssel) und ist `trustGroupsFrom` weder in `node.json` noch im Verteiler gesetzt, zeigen Befehl (`--candidates`) und App einen Hinweis „Gruppen werden von mehreren Roots anerkannt: …“. Begründung: Ein Root in `roots` kann heute schon beliebige Rechte vergeben (8.5, keine Grenzen je Root); dass er Zonen bestätigt, öffnet kaum eine neue Lücke, wirkt aber leise (kein `403`, kein Audit-Eintrag), darum der Hinweis. Strenger „nur ausdrücklich genannte Roots“ verworfen: doppelte Pflege, und ohne Einstellung endete jeder Aufruf mit Zone mit `503`. **Folgeschritt „Bereiche je Root“** (eigener Schritt, betrifft 8.4, 8.5, 11.4, Admin-API, nicht Teil von 4e.6): Ein Eintrag in `roots` darf ein Objekt sein, z. B. `{"id": …, "scope": {"prefixes": ["rechnen."], "groups": ["org:klinik-nord"]}}` (Name `scope`, „Bereich“; nicht „friends“, das hieß in 1.x Vollzugriff ohne Token, 8.1); der Root vergibt dann nur Rechte unter diesen Präfixen und nur diese Gruppen; die bloße ID bleibt gültig und heißt unbeschränkt. Das löst Partner- und Organisations-Roots für Rechte und Zonen zugleich. |
| GZ7 | Form im Bedarf | `requirement` bekommt `? "groups": [+ name] / [+ [+ name]]`, unter `must` und unter `should`. **Einfache Form**, eine Liste von Namen: Der Anbieter erfüllt sie, wenn er **mindestens eine** der Gruppen nachweist (GZ3–GZ6), z. B. `["zone:ch", "zone:eu"]`. **Und-Form** (Wunsch 2026-12-22: „könnte auch Organisationen sein in Deutschland als Gruppen“), eine Liste von Listen: Jede innere Liste heißt „eine davon“, und **alle** inneren Listen müssen erfüllt sein, z. B. `[["org:klinik-nord", "org:klinik-sued"], ["zone:de"]]` = „Klinik Nord oder Klinik Süd, und in Deutschland“. Intern ist die einfache Form eine Und-Form mit einer inneren Liste. Die Und-Form kommt gleich mit 4e.6: Ein Leser, der `groups` kennt, aber nur die einfache Form, läse sie sonst als falschen Typ (Fehler) statt sie nach L8 sicher zu behandeln. Grenzen: höchstens 8 innere Listen, je 1–16 Namen, zusammen höchstens 16 Namen, Namen nach GZ1; doppelte Namen in einer inneren Liste werden übergangen. Leere Liste, leere innere Liste, gemischte Einträge (Namen und Listen), tiefer geschachtelt, zu viele, kein Text oder ein Name gegen GZ1: Fehler `format` an `needs.must.groups` bzw. `needs.should.groups` (falscher Typ bei einem bekannten Schlüssel, L8). Ohne Nachweis (kein Token, Verbindung ohne `access`, nicht gültig) gilt `groups` als nicht erfüllt, unter `must` wie unter `should`; anders als bei freien Werten gibt es hier kein „unbekannt = erfüllt“. |
| GZ8 | Auswahl | `must.groups` filtert wie jedes `must` (Stufe 1 in 13.5): Wer es nicht erfüllt, wird nie gewählt. `should.groups` wirkt wie jedes `should`: wer es verfehlt, kommt in Stufe 1, also nur, wenn kein Anbieter der Stufe 0 da ist. Damit geht „bevorzugt `zone:ch`, sonst `zone:eu`, nie anderswo“ als `{"must": {"groups": ["zone:ch", "zone:eu"]}, "should": {"groups": ["zone:ch"]}}`. Kosten, Ziehen, `roundRobin` und `key` bleiben, wie sie sind, nur über die übrigen Anbieter. |
| GZ9 | Kein Rückfall bei `must` | Erfüllt kein Anbieter `must.groups`, endet der Aufruf lokal mit `503` (wie heute bei `must`); es gibt bewusst keinen Rückfall auf Anbieter außerhalb, auch nicht nach Pausen, `429` oder Wiederholungen (eine Wiederholung wählt nur unter denen, die `must` erfüllen). Wer einen Rückfall will, schreibt die Zone unter `should`. In `balancerCandidates` und `--candidates` bekommen solche Anbieter den neuen Grund `groups` (vor `must` geprüft; `must` bleibt für die übrigen Anforderungen); die Meldung bei `503` nennt die verlangten Gruppen. |
| GZ10 | Vorgabe der Anwendung | Neue Option des Verteilers `must` (Requirement, Go `Must`, Rust `must`): gilt für **jeden** verteilten Aufruf dieses Verteilers zusätzlich zum Bedarf des Aufrufs (beide müssen erfüllt sein; bei `groups` werden die inneren Listen beider zusammengenommen, also muss jede innere Liste aus Vorgabe und Bedarf erfüllt sein). Weder `needs` je Aufruf noch `$describe` können sie ersetzen. Beispiel: `createBalancer({ conns, must: { groups: ["zone:ch", "zone:eu"] } })`. |
| GZ11 | `$describe` ist nur ein Hinweis | `needs` kommt aus `$describe` des ersten Anbieters in Peer-ID-Reihenfolge (L18), also vom Anbieter selbst; ein Knoten mit kleiner Peer-ID könnte `groups` weglassen, und ein falsches `needs` ergibt heute ganz `{}`. `groups` aus `$describe` gelten weiter (für bequeme Methoden ohne eigene Regel), aber **eine Datenschutz-Regel MUSS der Aufrufer setzen**: als Vorgabe GZ10 oder in `needs` des Aufrufs. So steht es in 13.5 und in der Hilfe der Bibliotheken. Entschieden 2026-12-22: `groups` aus `$describe` gelten weiter als Ergänzung; die Vorgabe GZ10 gilt immer zusätzlich, ein Anbieter kann sie also nicht aufweichen. |
| GZ12 | Verbindungen brauchen `access` | Nachweisen kann nur eine Verbindung mit `access` (Authorizer mit Roots), denn nur dort werden die Tokens der Gegenseite geholt und geprüft. Verbindungen eines Knotens haben das. Für einen Client ohne Knoten: ein `access` mit einem Authorizer, der die gewünschten Roots kennt (`createAuthorizer`, `addRoot`, `createAccess`), an `connect`/`dial` geben (Go, Rust entsprechend); der Verteiler nimmt den Authorizer aus der Verbindung (`conn.access`), keine eigene Option. Ohne `access` hat ein Kandidat `groups` nicht (unbekannt) und erfüllt `groups` nie (GZ7). Gilt auch für Verbindungen, die der Verteiler mit `dial` selbst aufbaut. |
| GZ13 | Anzeige und Werkzeuge | `Candidate` bekommt `groups` (nachgewiesene Gruppen, sortiert; fehlt = nicht prüfbar). Der Befehl zeigt sie in `--candidates` (Spalte „Gruppen“), die App bei jedem Kandidaten (Zonen getrennt) und den Grund „Gruppe fehlt“ bzw. „nicht prüfbar (kein Root)“. Die Gruppen sind Metadaten wie `hw`: nur live, kein Log, keine Platte (14.2). |
| GZ14 | Datenschutz | Gruppennamen beschreiben Rollen und Orte, nicht Personen (8.3); `zone:ch` an einer Peer-ID ist trotzdem ein Metadatum. **Befund**: `$token` beantwortet ein Knoten vor der Zulassung (7.1), wer den `appKey` kennt, kann also nach dem Handshake die Tokens des Knotens lesen (heute schon, mit allen Rechten darin); mit Zonen-Tokens kommt die Zone dazu. Vorerst so lassen (eigene Zonen-Tokens nach GZ2 verraten nur die Zone), eigene Frage für 8.7/8.10 (unten „Später“). Ein Relay sieht keine Inhalte (R9) und ändert an einer Zonen-Regel nichts; ein Gateway, das weiterreicht (L16), muss die Zone selbst einhalten: Ein Root gibt ihm das Zonen-Token nur dann. |
| GZ15 | Ältere Versionen | Aufrufer vor 4e.6 lesen `groups` unter `must` als unbekannten Schlüssel und wählen den Anbieter nie (L8, sicher), unter `should` übergehen sie es. Anbieter brauchen nichts Neues außer einem Token in `held/`, das sie seit 3.4 ohnehin im HELLO anbieten; ein Knoten mit mehr als 8 eigenen Tokens bietet nur 8 an (9.2), das Zonen-Token gehört dann unter die ersten. |
| GZ16 | Empfehlung für Namen | Frei wählbar (GZ1), empfohlen sind drei Arten, die ein Root auch zusammen vergibt: **Ort**, wo der Rechner steht: `zone:` mit Ländercode nach ISO 3166-1 klein (`zone:ch`, `zone:de`, `zone:us`), für Teile eines Landes ISO 3166-2 (`zone:de-by`, z. B. für Behörden, deren Daten im Bundesland bleiben). **Rechtsraum**, wofür der Rechner zählt: `zone:eu` (EU/EWR, die DSGVO gilt direkt), dazu nach Bedarf ein Name für „Daten dürfen nach der DSGVO dorthin“, z. B. `zone:eu-ok` (EU, EWR und Länder mit Angemessenheitsbeschluss wie die Schweiz); was darunter fällt, entscheidet der Root beim Ausstellen und erneuert die Tokens, wenn sich die Lage ändert (keine Rechtsberatung). **Organisation**: `org:` mit einem Kürzel (`org:klinik-nord`, `org:stadtwerke-x`); andere Rollen ohne Vorsatz (`rechenfarm`, `gpu-pool`). **Doppelpunkt statt Punkt** (entschieden 2026-12-22, getrennt halten): Bei Methoden bildet `.` eine Rangordnung, auf die sich `right_prefix` stützt (`kontakte.` umfasst `kontakte.put`); Gruppen haben keine (GZ1), `:` trennt nur Art und Wert (`zone:` + `ch`). So hält niemand `zone.eu` für ein Präfix, das `zone.eu.de` einschließt. Namensräume sind ohnehin getrennt (`group_right(Gruppe, Methode)`). Nur ASCII (`ue` statt `ü`). Keine Namen von Personen, auch nicht in Firmennamen (8.3: „Praxis Dr. Meier“ → `org:praxis-0421`). Beispiele: Server in Frankfurt `zone:de`, `zone:eu`, `zone:eu-ok`; in Zürich `zone:ch`, `zone:eu-ok`, nicht `zone:eu`; Regel „nur wo die DSGVO es erlaubt, am liebsten in der Schweiz“: `{"must": {"groups": ["zone:eu-ok"]}, "should": {"groups": ["zone:ch"]}}`. Eine Organisation als Gruppe kann in `access.datalog` zugleich Rechte bekommen (GZ2, hier erwünscht). Hat jede Organisation einen eigenen Root, sollte dieser nur ihre eigene Gruppe vergeben dürfen (Folgeschritt „Bereiche je Root“, GZ6). |

### Wie ein Knoten seine Gruppen belegt

1. Der Root stellt für die Peer-ID des Anbieters ein Token aus:
   `alligator token issue <peer-id> --group zone:ch [--group zone:eu] --expires 90d --out zone.tok`
   (gibt es schon; im Profil `pq` mit Siegel).
2. Der Betreiber legt es in `held/` des Anbieters: `alligator node tokens put zone.tok`
   (`admin.tokens.put`, gibt es schon). Ab der nächsten Verbindung steht seine Referenz im
   HELLO bzw. HELLO_R; auf laufenden Verbindungen KANN der Knoten es mit `$present`
   nachreichen (Schritt c).
3. Der Aufrufer holt es mit `$token`, prüft es gegen **seine** Roots und wertet es nach GZ4
   aus. Erneuern vor Ablauf wie bei jedem Token (8.8: höchstens 90 Tage); ein Widerruf wirkt
   sofort (GZ5).

**Selbst behauptet vs. bestätigt**: Selbst behauptet wäre alles, was der Anbieter frei
schreiben kann (`$describe`, `hw`, `node.json`, Record) – das zählt nie (GZ3). Bestätigt ist
nur die Signatur eines Roots, dem der Aufrufer vertraut, über ein Token, dessen `holder` die
Peer-ID ist, mit der die Verbindung per Noise authentifiziert ist. Damit:

- kann ein Anbieter keine Gruppe erfinden (keine Signatur eines Roots des Aufrufers),
- kann er kein fremdes Token benutzen (`holder` passt nicht, 8.7: das Token zählt nicht),
- kann er per Attenuation keine Gruppe ergänzen (nur der Authority-Block zählt),
- hilft ihm ein eigener Schlüssel als Root nicht (das ist sein Root, nicht der des Aufrufers;
  der eigene Schlüssel ist nur beim Aufrufer selbst ein Root, das ist dessen Entscheidung),
- endet die Mitgliedschaft mit Ablauf oder Widerruf,
- bleibt nur ein Partner-Root mit eigener Namenswahl: dagegen `trustGroupsFrom` (GZ6).

### Änderungen an Konfiguration und API

- **`needs`** (13.5, 7.2, Anhang C): `requirement = {…, ? "groups": [+ name] / [+ [+ name]]}` nach GZ7.
- **Bibliotheken, Auswahl** (`balance.ts`, `balance.go`, `balance.rs`): `Requirement.groups` (immer als Und-Form gelesen: TS `string[][]`, Go `[][]string`, Rust `Vec<Vec<String>>`),
  `Candidate.groups` (Go `Groups []string` mit `nil` = unbekannt, Rust `Option<Vec<String>>`),
  `meets` prüft Gruppen nach GZ7, `rank` gibt den Grund `groups` (GZ9) und bekommt die
  Vorgabe GZ10 als zusätzliches Requirement (`rank(candidates, needs, baseline?)`, Go und Rust
  entsprechend): ein Anbieter muss `needs.must` und `baseline` erfüllen. Die Form von `needs`
  bleibt gleich.
- **Bibliotheken, Authorizer** (`authorizer.ts`, `authorizer.go`, `authorizer.rs`, `biscuit.*`):
  `tokenGroups(token)` liest die `group`-Namen des Authority-Blocks aus dem Protobuf (wie
  `tokenHolders`, Symbole aus der Tabelle des Blocks und den Standardsymbolen);
  `peerGroups(az, peer, now, roots?)` (Go `PeerGroups`, Rust `peer_groups`) nach GZ4–GZ6,
  mit dem Zwischenspeicher aus GZ5. Dafür merkt sich der Authorizer je Token den Root, der es
  signiert hat.
- **Verteiler** (`distribute.*`): Optionen `must` (GZ10) und `trustGroupsFrom` (GZ6); `candidateOf`
  setzt `groups` aus `conn.access` (GZ12); die Meldung bei `503` nennt die Gruppen.
- **Knoten**: neuer Schlüssel `trustGroupsFrom` in `node.json` (GZ6): `null` (Standard, alle Roots) oder
  eine Liste von Root-IDs in Textform (8.11), keine doppelt, Profil-Regeln wie bei `roots`; Fehler `trustGroupsFrom`
  `type` bzw. `trustGroupsFrom[i]` `format`/`duplicate`. Einträge, die nicht unter den Roots des Knotens
  sind (auch nicht der eigene Schlüssel), sind erlaubt, zählen aber nichts; `node check` und `admin.config.get`
  melden sie als Warnung (Tippfehler). In `admin.config.get` und `.set`; eine Änderung wirkt sofort und leert
  den Zwischenspeicher aus GZ5. Neu `$present` aus dem Knoten heraus: Nach
  `admin.tokens.put` legt ein laufender Knoten das neue Token auf allen offenen Verbindungen
  mit `$present` vor (bisher erst bei der nächsten Verbindung). `admin.status` bekommt
  `? "groups": [* tstr]`: die Gruppen der eigenen Tokens in `held/`, gültig nach GZ4 gegen die
  **eigenen** Roots (nur ein Hinweis für den Betreiber: ob ein Aufrufer sie anerkennt, hängt
  an dessen Roots).
- **Befehl**: `node call … --balance` bekommt `--group a,b` (Komma = „eine davon“, mehrfach = „und“; ergänzt
  `must.groups` als innere Listen, Kurzform für `--needs`, z. B. `--group org:klinik-nord,org:klinik-sued --group zone:de`) und `--root <root-id|datei.id>` (mehrfach). Die
  Verbindungen bekommen `access` mit diesen Roots und den `roots` aus jeder `--node`-Datei
  (dazu deren `trustGroupsFrom`, einschränkbar mit `--trust-groups-from <root-id|datei.id>`, mehrfach);
  ohne Root und mit `groups` im Bedarf ein Hinweis „Gruppen nicht prüfbar: kein Root
  (--root)“. `--candidates` zeigt die Spalte „Gruppen“. `node status` zeigt `groups`.
- **App**: Die Verbindungen des Verteilers bekommen `access` mit den Roots der Netze im
  Arbeitsbereich (Root-IDs aus den `.id`-Dateien, die die App selbst anlegt und mit denen sie signiert; entschieden
  2026-12-22, nicht `admin.roots.ls` des verbundenen Knotens, denn dann vertraute man dem Knoten,
  den man prüfen will).
  Kandidaten-Ansicht: Zonen und Gruppen je Kandidat, Grund „Gruppe fehlt“ bzw. „nicht
  prüfbar“; im Bedarf ein Feld „Gruppen (muss)“ und „Gruppen (bevorzugt)“. Beim Signieren
  eines Tokens ein Feld „Zonen“ (setzt `group("zone:…")`), Hinweis aus GZ2. Übersicht: Zonen
  eines Knotens aus `admin.status.groups`.

### Schritte mit Prüfkriterien

| Schritt | Inhalt | Geprüft, wenn |
|---|---|---|
| 4e.6a Auswahl | `groups` lesen und prüfen (GZ1, GZ7), `meets` und `rank` mit Grund `groups` (GZ8, GZ9), Vorgabe verbinden (GZ10) in TS, Go und Rust. Vektoren in `vectors/balance.json` aus `js/examples/balance-vectors.ts`. | Neue Lese-Fälle (gültig, doppelt, leer, 17 Namen, kein Text, Name mit Leerzeichen, 129 Byte, unter `should`; Und-Form gültig, leere innere Liste, gemischt, dreifach geschachtelt, 9 innere Listen, zusammen 17 Namen) und Auswahl-Fälle (erfüllt, nicht erfüllt, `groups` unbekannt, zwei Gruppen „mindestens eine“, Und-Form erfüllt und nur halb erfüllt, Und-Form unter `should`, `should` in Stufe 1, `must` + `should` „ch vor eu“, Vorgabe und Bedarf zusammen, kein Anbieter → leere Rangfolge mit Grund `groups`, unbekannter Schlüssel daneben weiter nach L8) in allen drei Sprachen gleich; bestehende Fälle unverändert. **Erledigt 2026-12-22**: `parseGroups`/`ParseGroups`/`parse_groups`, `meets` mit `groups`, `rank` mit Vorgabe (`rankBaseline`), Grund `groups` vor `must`; `vectors/balance.json` 24 Auswahl- und 35 Lese-Fälle, gleich in TS, Go und Rust. |
| 4e.6b Nachweis | `tokenGroups` und `peerGroups` mit Zwischenspeicher (GZ3–GZ6) in allen drei Sprachen; Root je Token merken. Vektoren in `vectors/authorizer.json` (bzw. eigener Teil `groups`). | Fälle: Token mit zwei Gruppen → beide; abgelaufen → keine; Attenuation mit `check if method(…)` → keine; `group` nur im Attenuation-Block → keine; fremder Holder, unbekannter Root, widerrufen, falsches Siegel → nicht geladen, keine; zwei Tokens → Vereinigung; `trustGroupsFrom` filtert (aus `node.json`, aus dem Verteiler, beide zusammen als Schnittmenge, leere Liste); Name gegen GZ1 im Token → übergangen; Laufgrenze → keine und nicht gespeichert; Widerruf leert den Zwischenspeicher sofort. Gleiche Ergebnisse in TS, Go und Rust. **Erledigt 2026-12-22**: `tokenGroups` (Authority-Block, Symbol 15 aus der Standardtabelle) und `peerGroups` mit Zwischenspeicher 60 s je Peer, Regel `allow if peer($p), holder($p);` mit `peer`/`node`/`time`; Vektoren im Modus `--groups` von `js/examples/authorizer-vectors.ts` (drei Szenarien und `tokenGroups`). |
| 4e.6c Verteiler und Knoten | `must` und `trustGroupsFrom` im Verteiler und aus `node.json`, `groups` aus `conn.access` (GZ12), Meldung bei `503`; `$present` nach `admin.tokens.put`; `admin.status.groups`; Schlüssel `trustGroupsFrom` in `node.json` (Lesen, Prüfen, `admin.config.get`/`.set`, Warnung bei fremden Einträgen). | Tests gegen echte Knoten in `distribute.test.ts`, `distribute_test.go`, `rust/tests/distribute.rs`: drei Anbieter (zwei mit `zone:ch`, einer mit `zone:us`), `must` `zone:ch` wählt nie den dritten, auch nicht nach `429` oder Pause der anderen (dann `503`); `should` bevorzugt und fällt zurück; Vorgabe lässt sich mit `needs` je Aufruf nicht umgehen; Anbieter mit `groups` in `$describe`, aber ohne Token → nicht gewählt; Token eines Roots, dem der Aufrufer nicht vertraut → nicht gewählt; selbst signiertes Token des Anbieters → nicht gewählt; Verbindung ohne `access` → Grund `groups`; Token nach `admin.tokens.put` ohne neue Verbindung wirksam; Widerruf → sofort nicht mehr gewählt; Konfig-Vektoren in `vectors/config.json` für `trustGroupsFrom` (fehlt, `null`, gültig, leer, doppelt, falsches Format, kein Text, Root aus `classic` im Profil `pq`, Eintrag ohne passenden Root → Warnung); Partner-Root ohne Eintrag in `trustGroupsFrom` bestätigt keine Zone. **Erledigt 2026-12-22**: wie beschrieben in TS, Go und Rust, dazu GZB1 und GZB2 (unten). Tests gegen echte Knoten: `distribute.test.ts`, `distribute_groups_test.go`, `rust/tests/distribute_groups.rs` (je drei: Auswahl nur mit Nachweis inkl. Vorgabe, `trustGroupsFrom` von Knoten und Verteiler, ohne `access`; Token nach `admin.tokens.put` auf offener Verbindung mit `admin.status.groups`; `heldGroups`). Konfig-Vektoren 74 (6 neu), Admin-Beschreibung in `vectors/schema.json`. |
| 4e.6d Befehl und Interop | `--group`, `--root`, Spalte „Gruppen“, `node status` mit `groups`; Interop in `interop/balance.ts`. | `cli/tests/cli.rs`: zwei Knoten mit verschiedenen Zonen, `--group zone:ch` ruft nur den einen, `--candidates` zeigt Gruppen und Grund; ohne `--root` der Hinweis. Interop: Aufrufer in TS, Go und Rust verteilen mit `must` `zone:ch` über Anbieter in allen drei Sprachen (Zonen-Tokens vom gemeinsamen Test-Root, einer mit `zone:us`, einer mit Token eines fremden Roots); dieselbe Zeile in allen drei Sprachen. **Erledigt 2026-12-22**: `--group` (Komma = eine davon, mehrfach = und), `--root` und `--trust-groups-from` (je `root-id` oder `datei.id`), Zugang mit den Roots aus `--root` und den `--node`-Dateien (deren `trustGroupsFrom`, wenn alle eins setzen), Spalte `groups` in `--candidates` (`?` = nicht prüfbar), `node status` zeigt `groups`, Hinweis ohne Root; `node check` warnt bei Einträgen außerhalb von `roots` und bei mehreren Roots ohne `trustGroupsFrom` (GZB3). Test `node_call_balance_with_groups` in `cli/tests/cli.rs`; Interop-Abschnitt „Zones (4e.6)“ in `interop/balance.ts` (Test-Peers mit `--held`, `--group`, `--root`): alle drei Aufrufer erhalten Antworten nur von den `zone:ch`-Anbietern in TS und Go, nicht von `zone:us` (Rust) und nicht vom fremden Root. |
| 4e.6e App | Roots für die Verbindungen, Kandidaten mit Zonen und Gründen, Felder im Bedarf, Feld „Zonen“ beim Signieren, Zonen in der Übersicht. | UI-Tests für Anzeige und Felder; in der echten App zwei Knoten mit verschiedenen Zonen: Kandidaten zeigen Zonen, „verteilt aufrufen“ mit Gruppe trifft nur den passenden. **Erledigt 2026-12-22**: Die Rust-Seite der App hält je Profil einen Zugang mit den Roots der App (`group_roots`, gesetzt aus `signing.knownRoots`: jede Root-ID, die die App angelegt oder entsperrt hat, bleibt gemerkt); Kandidaten mit `groups`, Zonen als eigene Plaketten, Gründe „Gruppe fehlt“ bzw. „Gruppe nicht prüfbar“ (ohne Root), Felder „Gruppen (muss)“ und „Gruppen (bevorzugt)“ (Komma = eine davon, Semikolon = und), Feld „Zonen“ beim Signieren (setzt `group("zone:…")`), Zonen auf der Knotenkarte aus `admin.status.groups`. Tests: UI 59 (neu `groupLists`/`needsText`/`zonesOf`, gemerkte Roots), `ui/src-tauri/tests/admin.rs` `zones_in_candidates_and_balanced_call` gegen zwei echte Knoten (Kandidaten mit Zonen, verteilter Aufruf mit `zone:ch` trifft nur den passenden, ohne Root `503`). Nicht geprüft: die Oberfläche in der laufenden App von Hand. |
| Übernahme | SPEC: 13.5 (Form, Nachweis, Auswahl, Vorgabe, Hinweis zu `$describe`), 8.3/8.4 (Gruppe auch als Nachweis gegenüber dem Aufrufer, GZ2), 7.1 (Verweis aus „Ein Name ist kein Herkunftsnachweis“), 11.1 (`admin.status.groups`), 11.4 (`trustGroupsFrom`), 11 Befehl, 14.2 (GZ13, GZ14), Anhang C (`requirement`), A.5, Anhang D. | Abschnitt hier mit „übernommen in SPEC …“ markiert. **Erledigt 2026-12-22**: übernommen in SPEC 0.95 (13.5, 7.1, 8.4, 8.7, 11.1, 11.4, 14.2, Anhang C, A.5, Anhang D). |

Reihenfolge: a und b unabhängig voneinander (zwei Sitzungen möglich), c braucht beide, d und e
brauchen c.

### Befunde der Umsetzung

| Nr. | Befund | Festlegung |
|---|---|---|
| GZB1 | **Kein Token im HELLO_R**: In allen drei Sprachen setzte ein laufender Knoten die Referenzen seiner Tokens aus `held/` nur als Initiator ins HELLO, als Responder blieb die Liste im HELLO_R leer (die Tokens lieferte `$token` trotzdem). Ein Aufrufer, der zum Anbieter wählt, hätte dessen Zone darum nie gesehen (GZ3 setzt HELLO_R voraus). | Der Responder setzt die Referenzen der eigenen Tokens seiner Verbindung (`tokens` der Aufrufschicht) ins HELLO_R, je Verbindung neu, damit ein Token nach `admin.tokens.put` ab der nächsten Verbindung mitkommt; eine ausdrücklich gesetzte Liste bleibt. SPEC 8.7: „beide Seiten legen ihre Tokens im HELLO vor“ ausdrücklich machen. |
| GZB2 | **Erster Aufruf vor den Tokens**: Der Verteiler wartete bei einer neuen Verbindung auf `$describe` und den ersten Lastbericht, nicht auf die Tokens aus dem HELLO der Gegenseite. Der erste Aufruf mit `must` `groups` bekam darum `503`, obwohl der Anbieter die Gruppe nachweist. | Die Verbindung meldet, wann die Tokens aus dem HELLO geladen oder gescheitert sind (`helloTokens` / `HelloTokens` / `hello_tokens_loaded`, ohne `access` sofort); der Verteiler wartet darauf wie auf den ersten Bericht (höchstens 1 s, L18). |
| GZB3 | **Warnung zu `trustGroupsFrom` in `admin.config.get`**: Die Antwort ist bisher nur die Konfiguration; ein Feld für Warnungen wäre eine neue Form nur für diesen Fall. | `node check` warnt (Eintrag außerhalb von `roots`; mehrere Roots ohne `trustGroupsFrom`), `admin.config.get` bleibt unverändert; die App vergleicht `trustGroupsFrom` mit `roots` aus derselben Antwort selbst. |
| GZB4 | **Hinweis „mehrere Roots“ (GZ6)**: Im Befehl erscheint er bei `--candidates` und bei `--group`/Gruppen im Bedarf, wenn die Verbindungen mehr als einen Root kennen und weder die `--node`-Dateien noch `--trust-groups-from` die Roots für Gruppen einschränken. Die App vertraut nur Roots, die sie selbst angelegt oder entsperrt hat (eigene Schlüssel), darum dort kein Hinweis. Roots, die die App neu kennt, wirken für Verbindungen, die danach geöffnet werden. | So festhalten. |

### Später (entschieden 2026-12-22, nicht Teil von 4e.6)

- **Bereiche je Root** (`scope` in `roots`, GZ6): eigener Schritt direkt nach 4e.6; begrenzt
  Rechte und Gruppen je Root. Bis dahin `trustGroupsFrom`. Geplant in Abschnitt 74 „Schritt: Bereich je Root“ (BR1–BR13). **Erledigt 2026-12-22**, übernommen in SPEC 0.96 (8.12).
- **Mehr als zwei Stufen der Bevorzugung** (erst `ch`, dann `eu`, dann Rest): `must` und `should`
  reichen für „am liebsten ch, sonst eu-ok“; eine geordnete Liste `prefer` ist später ohne neue
  Protokollversion nachrüstbar (L8).
- **Gruppen beim direkten Aufruf prüfen** (Option `must` an `call`, prüft vor dem Senden, ob die
  Gegenseite eine Gruppe nachweist): nützlich für Datenschutz auch ohne Lastverteilung, eigener
  Schritt.
- **`$token` erst nach der Zulassung** (GZ14): betrifft die Zulassung allgemein, nicht 4e.6; als
  Frage zu 8.7/8.10 vormerken (schützt Tokens vor jedem, der nur den `appKey` kennt, verzögert
  aber die gegenseitige Zulassung). Mit eigenen Zonen-Tokens (GZ2) verrät es bis dahin nur die Zone.

### Offene Fragen

Keine (alle entschieden 2026-12-22).

## 71. Phase 4f: Verbindungsmanager (13.1)

Auftrag (2026-12-21): den Verbindungsmanager aus SPEC 13.1 im Detail planen: Verbindungen
automatisch aufbauen und halten, neu verbinden, Grenzen, direkte Wege vor dem Relay,
Zusammenspiel mit Hole Punching, mDNS, pkarr und später der eigenen DHT. Dazu der offene
Punkt aus L22: eine Meldung wie `GOAWAY` für sauberes Schließen und ein sanftes
`closeBalancer`. Nur Planung; SPEC bleibt bis zur Übernahme unverändert. Vorgeschlagen als
**Phase 4f** nach der Abnahme 4b.7 und vor 4c (Einladungen) und 4d (DHT), die beide auf
ihm aufbauen; Nummer und Platz legt die Hauptsitzung beim Zusammenführen fest.

### Ziele

1. **Nur die Peer-ID nennen**: Die Anwendung ruft `nodeConnect(n, peer)` bzw. `nodeCall(n,
   peer, "methode", args)` auf. Der Knoten findet die Adressen, wählt, hält die Verbindung
   und baut sie bei Bedarf neu auf. `nodeDial` mit festen Adressen bleibt für Werkzeuge.
2. **Direkt vor Relay**: LAN vor öffentlich, direkt vor Relay. Steht nur ein Relay-Weg,
   versucht der Knoten selbst Hole Punching und wechselt auf die direkte Verbindung, sobald
   es sie gibt; neue Aufrufe gehen dann direkt.
3. **Dauerhafte Peers** (Relay, Admin, wichtige Gegenstellen) bleiben verbunden und kommen
   nach einem Abbruch mit Wartezeit von selbst wieder.
4. **Sparsam**: Leerlauf bleibt bei 0 Byte im Protokoll (5), Verbindungen bei Bedarf
   schließen nach dem Idle-Timeout (9.2). Wartezeit bei Fehlschlägen mit Zufall, damit
   nicht alle Knoten gleichzeitig wählen.
5. **Grenzen** aus 9.2 endlich umgesetzt: höchstens 8 gleichzeitige Verbindungsversuche,
   je Ziel-IP 10 pro Minute; dazu Q9 (Abruf statischer Schlüssel pro IP).
6. **Sauber schließen**: Die Gegenseite erfährt, dass eine Verbindung endet, und ein
   Aufrufer erfährt sicher, welche Aufrufe nicht ausgeführt wurden (L22). `closeBalancer`
   schließt sanft.
7. **Erweiterbar**: Quellen für Adressen sind austauschbar; die eigene DHT (4d), Tickets
   aus Einladungen (4c) und neue Transporte (WebSocket, später QUIC) docken an, ohne den
   Ablauf zu ändern.
8. **Gleich in TS, Go und Rust**, mit gemeinsamen Konfig-Vektoren und Interop in Docker.

### Ist-Stand im Code

Gemeinsam in allen drei Sprachen:
- **Pool** aus Schritt 2.6 (`js/src/pool.ts`, `go/pool.go`, `rust/src/pool.rs`): Verbindungen
  je Peer-ID, bevorzugt nach 5.2 (Initiator mit kleinerer Peer-ID, bei gleichem Initiator die
  neuere), die übrigen werden mit `drainRpc`/`DrainRPC`/`drain_rpc` abgebaut; gleichzeitige
  `poolGet` wählen nur einmal; die Wählfunktion gibt die Anwendung. **Der laufende Knoten
  benutzt den Pool nicht.** `runNode`/`RunNode`/`run_node` führt eine eigene Menge offener
  Verbindungen (`conns`) nur für `admin.peers` und das Beenden.
- **Wählen**: `connectAddrsWith`/`DialAddrsWith`/`connect_addrs_with` mit Happy Eyeballs (250 ms
  versetzt, Relay-Adressen nach allen direkten, U7). Die Adressen kommen in der gegebenen
  Reihenfolge dran, ohne Sortierung nach LAN und öffentlich. Über ein Relay baut jedes Wählen
  eine **neue** Verbindung zum Relay auf, auch wenn schon eine besteht.
- **`nodeDial`/`NodeDial`/`node_dial`** (D4): Der Knoten wählt mit eigener Identität und
  Tokens aus `held/`, aber nur die Adressen, die der Aufrufer nennt; keine Suche, keine
  Wiederverwendung einer bestehenden Verbindung, kein Pool.
- **Discovery** liegt in Einzelteilen vor und ist nicht verkettet: Adressbuch mit Records
  (`lookup.*`), Suche per mDNS (`findMdns`/`FindMDNS`/`find_mdns`), pkarr lesen
  (`fetchPkarr` + `openPkarr` bzw. Gegenstücke), `$lookup` an einer Verbindung
  (`lookupPeer`/`LookupPeer`/`lookup_peer`). Den Rest ruft heute die Anwendung bzw. der Befehl
  `alligator` selbst auf.
- **Relays benutzen** (U4): `startRelays` (TS `relayuse.ts`), `relayLoop` (Go `relayuse.go`),
  Schleife in `rust/src/run.rs`: je Relay eine eigene Verbindung mit Reservierung, nach
  Fehlern 10 s, verdoppelt bis 5 min, **ohne Zufall**. Das ist heute der einzige
  „dauerhafte Peer“.
- **Hole Punching** nur auf Aufruf der Anwendung (`nodeHolePunch`/`HolePunch`/
  `node_hole_punch`, P8), 3 Versuche (`PunchAttempts`), danach sanftes Schließen der
  Relay-Verbindung; sie schließt in allen drei Sprachen sofort (Befund aus 4b.6d in Go
  behoben 2026-12-22: der Relay-Knoten wartete beim Aufräumen auf ein offenes Lesen).
- **Leerlauf**: Idle-Timeout je Verbindung in `rpc` (`idleTimeoutS`, Standard 300 s), auch
  für ausgehende; TCP-Keepalive 30 s + 3 × 10 s; `$ping` nur bei offenen Aufrufen (5).
- **Schließen**: `closeRpcGracefully` (6.6) und `drainRpc` (5.2, 2 s ohne Verkehr). Es gibt
  keine Meldung an die Gegenseite, dass eine Verbindung endet.
- **Lastverteilung**: `createBalancer` mit Option `dial` und einer eigenen Liste `dialed`;
  `closeBalancer` schließt diese Verbindungen **hart** (`closeRpc`, L22 offen).
- **Netzwechsel** wird nirgends erkannt; Schnittstellen werden nur für mDNS-Antworten und
  Kandidaten des Hole Punchings gelesen.
- **Grenzen** „gleichzeitige Verbindungsversuche 8“ und „Versuche pro Ziel-IP 10/min“ (9.2)
  stehen in der SPEC, sind aber nirgends umgesetzt; ebenso Q9.

Je Sprache abweichend: TS punktet im reinen Wähl-Modus (X1–X7); Go lauscht bei `0.0.0.0` nur
über IPv4 (`tcp4`); Rust hält die Teile des Knotens für Wählen und Punch in `NodeParts`.
Sonst sind die drei gleich gebaut, darum planen die Schritte unten alle drei zugleich.

### Festlegungen

| Nr. | Thema | Festlegung |
|---|---|---|
| VM1 | Ort | Der Manager gehört zum **laufenden Knoten** (`runNode`/`RunNode`/`run_node`). Alle Verbindungen des Knotens gehen in **einen Pool** (2.6): eingehende über TCP und den lokalen Transport, über ein Relay angenommene, eigene (`nodeDial`, `nodeConnect`, Relays, Punch). `admin.peers` und das Beenden lesen aus dem Pool; die Menge `conns` entfällt. Die Bibliotheksteile ohne Knoten (`connectAddrs…`, `createPool`) bleiben, wie sie sind. |
| VM2 | API | `nodeConnect(n, peer, {addrs?, signal?, timeoutMs?})` / `NodeConnect(ctx, n, peer, ConnectOptions)` / `node_connect(n, peer, opts)` gibt die bevorzugte Verbindung zurück und baut sie bei Bedarf auf. `nodeCall(n, peer, name, args, opts?)` (Go `NodeCall`, Rust `node_call`; in TS auch `n.connect`/`n.call`, VM-F7) = `nodeConnect` + `invokeName`, mit der Wiederholung aus VM16; Streams über die Verbindung wie bisher. `addrs` sind Hinweise der Anwendung (z. B. aus einem Ticket), keine ausschließliche Liste. Option `onPeer(peer, state)` in `RunOptions` (Go `OnPeer`, Rust `on_peer`) meldet die Zustände aus VM13. `nodeDial` bleibt, geht aber auch in den Pool. |
| VM3 | Ablauf bei Bedarf | (1) Bevorzugte offene Verbindung im Pool, auch über ein Relay: sofort. (2) Läuft schon ein Aufbau zu diesem Peer: auf ihn warten (ein Aufbau je Peer). (3) Läuft eine Wartezeit (VM8) und gibt es keine neuen Hinweise: sofort Fehler `backoff` mit Restzeit, ohne Netzverkehr. (4) Adressen sammeln (VM4) und zugleich wählen (VM5). (5) Gewinnt ein Relay-Weg: Hole Punching im Hintergrund (VM7). Frist für den ganzen Aufbau 15 s, mit `timeoutMs` je Aufruf änderbar (VM-F9). |
| VM4 | Quellen | In dieser Reihenfolge gestartet, ohne aufeinander zu warten: Hinweise der Anwendung (`addrs`), Adressbuch (gültige Records, 2), mDNS (nur mit `ask`, VM22; Frage nach 2, gibt nach 3 s auf), pkarr (nur mit Relays in `pkarr`, je Relay ein `GET`, Frist 5 s), `$lookup` bei höchstens 3 verbundenen Peers (zuerst Relays aus `relay.use`, dann dauerhafte Peers, dann die übrigen nach Alter der Verbindung; ein Hop wie 7.1; Frist 5 s). Später die DHT (VM15) als letzte Quelle. Jede Quelle ist eine Funktion `(peer, signal) → Adressen`; was sie liefert, kommt sofort in das laufende Wählen. Records aus `$lookup` und pkarr gehen auch ins Adressbuch. Fremde Adressen werden nach 2 gefiltert (kein `loopback`, `unspecified`, `multicast`, `local`); Hinweise der Anwendung nicht. Doppelte fallen weg. |
| VM5 | Wählen | **Rennen mit Nachschub**: Die noch nicht gestarteten Adressen bilden eine Warteschlange in Klassen: (0) Hinweise der Anwendung in ihrer Reihenfolge, (1) `lan`, (2) übrige direkte (`public`, DNS), (3) Relay-Adressen, dabei Relays mit schon offener Verbindung zuerst. Neue Adressen reihen sich in ihre Klasse ein. Versuch i startet 250 ms nach Versuch i−1 oder sofort, wenn alle laufenden gescheitert sind (wie 2). Ein Relay-Versuch startet frühestens 500 ms nach dem ersten direkten, damit ein schneller direkter Weg gewinnt. Es gewinnt der erste vollständige Handshake. Innerhalb einer Klasse IPv6 zuerst, dann abwechselnd IPv4 und IPv6 (RFC 8305, VM-F4). |
| VM6 | Direkt vor Relay | (a) **Späte direkte Verbindung**: Gewinnt ein Relay-Weg, laufen die schon gestarteten direkten Versuche bis zu ihrer Handshake-Frist weiter. Gelingt einer, wird er bevorzugt (b). Das weicht von 2 ab („übrige abbrechen, späte schließen“) und braucht dort einen Satz. (b) **5.2 erweitert**: Unter mehreren Verbindungen zu einem Peer geht eine direkte vor einer über ein Relay; erst unter gleichen gilt die Regel mit dem Initiator. Beide Seiten wissen, ob eine Verbindung über ein Relay läuft (ohne IP-Adresse), sie entscheiden also gleich. Die unterlegene wird abgebaut (VM11, Grund 4). Davor gilt seit 4f.8: Eine mehr als 20 s jüngere Verbindung ersetzt die ältere, und eine angenommene zählt erst ab der ersten Nachricht ihres Initiators (Befunde 1 und 3). (c) **Relay-Verbindung wiederverwenden**: Besteht schon eine Verbindung zum Relay (Reservierung oder eigene), läuft `node.relay.connect` über sie statt über eine neue. Endet die innere Verbindung, bleibt die äußere, wenn sie vorher schon da war. |
| VM7 | Hole Punching automatisch | Ist die bevorzugte Verbindung zu einem Peer eine über ein Relay **und** ist der Knoten auf ihr Initiator (A, 13.4) **und** steht `"nat": {"punch": true}` und `"connect": {"punch": true}` **und** hat das Manifest der Gegenseite `node.nat.punch`, startet der Manager sofort nach dem Aufbau `nodeHolePunch` (3 Versuche, P7). Nur A löst aus, damit nicht beide zugleich punchen. Gelingt es: neue Aufrufe direkt, die Relay-Verbindung wird abgebaut (VM11, Grund 4). Scheitert es (3 Versuche): **Wartezeit je Peer** 30 min, nach jedem weiteren Fehlschlag doppelt so lang bis höchstens 24 h (VM-F6); zurück auf 30 min nach einem Netzwechsel (VM14, dann sofort ein neuer Versuch) und nachdem es mit diesem Peer einmal gelungen ist. Bei dauerhaften Peers, die über das Relay verbunden bleiben, nach Ablauf von selbst, sonst bei der nächsten Relay-Verbindung zu diesem Peer. Keine Erkennung der NAT-Art: Hinter symmetrischem NAT versucht ein Knoten es so nach einem Tag nur noch etwa einmal täglich je Peer, ohne Fehlalarme und ohne IPv6 abzuschalten. |
| VM8 | Wartezeit | Je Peer nach einem **gescheiterten Aufbau**: 1 s, 2 s, 4 s … höchstens 5 min, jeweils ±20 % gleichverteilter Zufall (13.1). Nach einem gelungenen Handshake wieder 1 s. Ein Verbindungsende ist kein Fehlschlag: Wer nach Leerlauf, `GOAWAY` oder Verlust neu braucht, wählt sofort. Neue Hinweise heben eine laufende Wartezeit auf: neue Adressen der Anwendung, ein Record mit höherer `seq`, eine mDNS-Antwort, ein Netzwechsel. Reservierungen bei Relays behalten ihre Werte aus U4 (10 s bis 5 min), bekommen aber auch ±20 % Zufall. Die Werte sind Konstanten, nicht in `node.json` (VM-F5, entschieden). |
| VM9 | Dauerhafte Peers | `"connect": {"keep": [...]}` in `node.json`: höchstens 16 Einträge, jeder eine Peer-ID in Textform (11.2) oder ein Ticket `alg1…` (2; seine Adressen sind Hinweise wie `addrs`), keine Peer-ID doppelt, nicht die eigene. Der Manager baut sie beim Start auf, hält sie (VM10) und baut sie nach einem Verlust nach VM8 neu auf, ohne dass jemand fragt. Relays aus `relay.use` sind dauerhaft, solange der Knoten reserviert (U3); sie stehen nicht noch einmal in `keep`. In Metadaten-Stufe 2 sind die Peers aus `keep` die „konfigurierten Peers“ aus 9.2 (kein Idle-Timeout). |
| VM10 | Halten ohne Bytes | Damit die Gegenseite eine gehaltene Verbindung nicht nach ihrem Idle-Timeout schließt, öffnet der Halter einen Aufruf **`node.conn.hold`** (kind 2, `[]`, keine Items, endet mit `DONE` und `null`, wenn eine Seite ihn beendet; ID 82, VM-F2). Ein offener Aufruf zählt nach 9.2 als nicht leer, also schließt keine Seite. Er braucht kein Recht (wie `node.nat.*`), im geschlossenen Modus erst nach der Zulassung; höchstens 1 je Verbindung und `limits.holds` (Standard 256) im Knoten, sonst `429`. Bei `429` hält der Manager ohne ihn und baut nach dem Leerlauf neu auf. **Der Hold-Aufruf löst kein `$ping` aus** (wie der Ping selbst keinen Platz belegt, 5): Im Leerlauf bleibt es bei 0 Byte; tote Gegenstellen erkennt das TCP-Keepalive, über ein Relay endet die innere Verbindung mit der äußeren (13.3). Ein hängendes Programm bemerkt erst der nächste echte Aufruf (VM-F3). |
| VM11 | Sauber schließen (`GOAWAY`) | Neue Protokoll-Methode **`$goaway`** (ID 2^20 = 1 048 576, die erste aus dem Bereich für spätere Protokoll-Methoden nach 4c EL22, denn ID 7 bekommt `$invite`; als `NOTIFY`, kind 4, `[grund: uint]`; Gründe 0 Ende des Knotens, 1 Leerlauf, 2 doppelte Verbindung (5.2), 3 Grenze, 4 Wechsel auf einen direkten Weg; unbekannte Gründe wie 0). Wer sie sendet, beginnt auf dieser Verbindung keine neuen Aufrufe mehr. Jeden `CALL`, der nach dem eigenen `$goaway` ankommt, beantwortet er mit **`ERROR 421`** (neu: „nicht angenommen, die Verbindung schließt“; der Handler lief nicht). Aufrufe, die vorher ankamen, laufen zu Ende. Wer `$goaway` empfängt, beginnt dort keine neuen Aufrufe mehr, nimmt für neue eine andere Verbindung (Manager) und schließt, sobald auf beiden Seiten nichts mehr offen ist, selbst sanft (6.6). So endet die Relay-Verbindung nach dem Hole Punching sofort (Befund 4b.6d). Ein Knoten, der `$goaway` nicht kennt, verwirft das `NOTIFY` still (6.2: ein `NOTIFY` hat nie eine Antwort); es bleibt beim heutigen Verhalten. |
| VM12 | Wo `$goaway` gesendet wird | Vor jedem sanften Schließen (`closeRpcGracefully`, Grund 0), vor dem Schließen nach dem Idle-Timeout (Grund 1, eine kleine Nachricht am Ende des Leerlaufs, nicht im Leerlauf), beim Abbau der unterlegenen Verbindung nach 5.2 (Grund 2; sie schließt dann, sobald beide Seiten `$goaway` gesendet haben und nichts offen ist, statt erst nach 2 s ohne Verkehr), wenn eine Grenze den Knoten zum Schließen zwingt (Grund 3), und beim Wechsel vom Relay auf direkt (Grund 4). Beim Verbindungsfehler (5.1) nie: Dort schließt der Knoten weiter ohne Nachricht. |
| VM13 | `closeBalancer` | Ein Verteiler aus einem Knoten (`nodeBalancer(n, opts)`, Go `NodeBalancer`, Rust `node_balancer`) wählt über `nodeConnect`; die Verbindungen gehören dem Manager, `closeBalancer` gibt sie nur frei (sie schließen nach dem Idle-Timeout oder bleiben, wenn andere sie nutzen). Ein Verteiler ohne Knoten mit eigenem `dial` schließt seine selbst gewählten Verbindungen jetzt **sanft**: `$goaway` (Grund 0), höchstens 2 s auf eigene offene Aufrufe warten, dann `closeRpcGracefully`. Die Lastverteilung zählt `421` wie `429` und `404`: nicht ausgeführt, woanders wiederholen, auch wenn die Methode nicht idempotent ist. |
| VM14 | Netzwechsel | Der Knoten liest alle 30 s (im Takt der Erreichbarkeit, ohne Netzverkehr) die Adressen seiner Schnittstellen. Ändern sie sich (oder enden alle Verbindungen über TCP binnen 5 s): neuer eigener Record (`seq` neu), Erreichbarkeit sofort neu prüfen (E1, Frist zurück), pkarr neu veröffentlichen, mDNS-Antworten mit den neuen Adressen, dauerhafte Peers und Reservierungen sofort neu (Wartezeiten zurück), Sperren für Hole Punching (VM7) aufheben. Bestehende Verbindungen bleiben, solange sie leben; der Neuaufbau ersetzt sie nach 5.2 (gleicher Initiator: die neuere). Entschieden in 4f.7: Die Reihenfolge der Adressen zählt nicht (Menge, ohne Loopback). Eine neue Menge zählt erst, wenn sie beim nächsten Lesen noch gilt (kurzes Flattern löst nichts aus); „alle Verbindungen über TCP binnen 5 s“ heißt mindestens zwei direkte Verbindungen über das Netz (nicht lokal, nicht über ein Relay), verloren ohne `$goaway`, und zählt sofort. Sperrzeit: höchstens ein Netzwechsel je 60 s, verdoppelt mit jedem weiteren bis 30 min, nach weiteren 30 min ohne Wechsel wieder 60 s. Bis zur neuen Prüfung gilt die Erreichbarkeit als `unknown` (Relays reservieren). |
| VM15 | DHT und andere Quellen | Die eigene DHT (4d) kommt als weitere Quelle nach `$lookup` hinzu (VM4); sie fragt per UDP ohne Handshake und liefert Records wie pkarr. Sonst ändert sich am Manager nichts. Tickets aus Einladungen (4c) sind Hinweise (`addrs`). Neue Transporte (WebSocket, QUIC) bekommen in VM5 eine Klasse neben ihrer Art (direkt bzw. über Relay); ohne Transport werden ihre Adressen übersprungen wie heute. Keine öffentlichen pkarr-Relays (2). Die Mainline-DHT ist seit 4d.8 eine weitere Quelle, nur mit `mainline` (standardmäßig aus) und `connect.pkarr`; sie nutzt `more` aus KU10. |
| VM16 | Aufrufe wiederholen | `nodeCall` wiederholt **einmal** auf einer anderen bzw. neuen Verbindung, wenn sicher ist, dass der Handler nicht lief: `ERROR 421`, oder die Verbindung endete, bevor der `CALL` hinausging (er lag noch in der Warteschlange). Mit `"idempotent": true` in `$describe` (7.2) auch nach `502`. Sonst bekommt die Anwendung den Fehler (13.1). Streams: nur bis zum ersten gesendeten Item (wie L18). |
| VM17 | Grenzen | **Gleichzeitige Verbindungsversuche** `limits.dials` (Standard 8, 1–256): Ein Versuch ist ein Wählen bis zum Ende des Handshakes, über ein Relay als einer; weitere warten in der Reihenfolge ihres Starts. Probe-Verbindungen für Rückruf und Hole Punching zählen nicht (sie haben eigene Grenzen, 9.2, P4). **Versuche pro Ziel-IP** `limits.dialsPerIp` (Standard 10 pro Minute, 1–1000; IPv6 je /64 wie bei den Verbindungen): darüber wird die Adresse ausgelassen. Hinweise der Anwendung zählen mit. Ausgehende Verbindungen zählen für `connections` und `connectionsPerPeer` (9.2); ist die Grenze erreicht, wählt der Manager nicht (Fehler `limit`). Dazu Q9: Abruf statischer Schlüssel pro IP höchstens 10 pro Minute, beim Annehmen. |
| VM18 | Anzeige | `admin.peers` bekommt je Verbindung `"via": "direct" / "relay"` und `"keep": bool`. `admin.status` bekommt `? "keep": [* {"peer": tstr, "state": tstr, ? "retryInS": uint}]`, nur mit `keep` (wie `relays`, U8). `alligator node status` und die App (Kachel „Dauerhafte Peers“, n von m verbunden) zeigen es. Keine Verlaufsdaten (14.2). |
| VM19 | Ausschalten | Mit `"connect": false` baut der Manager nichts selbst auf: `nodeConnect` nimmt eine bestehende Verbindung oder wählt nur die Hinweise der Anwendung; keine Suche, kein automatisches Hole Punching, `keep` muss leer sein. Wartezeiten, Grenzen (VM17) und `$goaway` gelten trotzdem. Relays aus `relay.use` hält der Knoten weiter (eigener Schalter). |
| VM20 | Prüfung mit Zeit und Zufall | Uhr und Zufall sind im Manager einsetzbar (wie `now`/`random` im Verteiler), damit Tests Wartezeiten und Zufall ohne Warten prüfen. |
| VM21 | Erste Nachricht | Direkt nach jedem eigenen Handshake ruft der Manager `$manifest` auf (gebraucht für VM7 und die Lastverteilung); seit 4f.8 geht davor immer ein leerer `PAD` hinaus, auch wenn das Manifest schon im Cache liegt (Befund 1). So sendet der Wählende sofort, und ein Annehmender im geschlossenen Modus kann `$token` holen, statt ihn nach 10 s zu trennen (Befund 4b.6c). |
| VM22 | mDNS | **Standard aus** (Wunsch 2026-12-22): Ein Knoten ist im LAN still, bis `mdns` es erlaubt (Form im Abschnitt Konfiguration). `answer` antwortet auf Fragen nach der eigenen verdeckten ID (2), `ask` sucht Peers (VM4). Grund: Eine Frage geht per Multicast an alle im LAN und zeigt dort im Klartext `_alligator._tcp.local`, also dass das Gerät Alligator benutzt, dazu wann und wie oft es sucht; wer den `appKey` kennt, sieht über die verdeckte ID (einen Tag gültig) auch, wen es sucht. In einem fremden WLAN ist das unnötig. **Sparsam fragen**, wenn `ask` an ist: nicht, wenn schon eine Verbindung zum Peer besteht; nach einer Suche ohne Antwort 10 min lang nicht erneut nach demselben Peer (nach einem Netzwechsel, VM14, wieder sofort); mit `metadata: 2` nie. Ohne mDNS finden sich Knoten hinter demselben Router trotzdem direkt, wenn sie ein Relay teilen: Hole Punching schickt die Adressen der Schnittstellen als Kandidaten (13.4). |

### Zustände und Übergänge

Je Peer-ID führt der Manager einen Eintrag; ohne Verbindung, Wartezeit oder `keep` fällt er
weg. Namen im Code englisch, wie sie `onPeer` und `admin.status` melden:

| Zustand | Bedeutung |
|---|---|
| `idle` | keine Verbindung, keine Wartezeit (nur dauerhafte Peers bleiben so stehen) |
| `connecting` | Adressen sammeln und wählen; höchstens ein Aufbau je Peer |
| `direct` | bevorzugte Verbindung direkt (TCP, später QUIC) |
| `relayed` | bevorzugte Verbindung über ein Relay |
| `punching` | wie `relayed`, Hole Punching läuft |
| `backoff` | letzter Aufbau gescheitert, Wartezeit bis `retryAt` |
| `closing` | `$goaway` gesendet oder empfangen, offene Aufrufe laufen aus |

| Von | Ereignis | Nach | Was geschieht |
|---|---|---|---|
| `idle` | Bedarf (`nodeConnect`, `nodeCall`, Verteiler) oder `keep` beim Start | `connecting` | Quellen fragen, wählen (VM3–VM5) |
| jeder | eingehende Verbindung angenommen, direkt bzw. über Relay | `direct` bzw. `relayed` | in den Pool, 5.2 mit VM6b |
| `connecting` | direkter Handshake gelungen | `direct` | Wartezeit auf 1 s; übrige Versuche abbrechen |
| `connecting` | Weg über Relay gewinnt | `relayed` | gestartete direkte Versuche laufen weiter (VM6a); Hole Punching (VM7) |
| `connecting` | alles gescheitert oder Frist 15 s | `backoff` | Fehler an alle Wartenden; Wartezeit verdoppeln (VM8) |
| `relayed` | Bedingungen aus VM7 erfüllt | `punching` | `nodeHolePunch` |
| `relayed`, `punching` | späte direkte Verbindung oder Hole Punching gelungen | `direct` | Relay-Verbindung: `$goaway` (Grund 4), sanft schließen |
| `punching` | 3 Fehlschläge | `relayed` | nächster Versuch nach der Wartezeit aus VM7 (30 min, verdoppelt bis 24 h) |
| `direct`, `relayed` | `$goaway` empfangen oder gesendet (Leerlauf, Ende, 5.2) | `closing` | keine neuen Aufrufe darüber; neue gehen über eine andere bzw. neue Verbindung |
| `closing` | nichts mehr offen | `idle`; mit `keep` `connecting` | sanft schließen; dauerhafte Peers neu (kein Fehlschlag), sofort nur nach dem Ende des anderen Knotens (Grund 0), sonst nach 1 s ±20 % (4f.8, Befund 4) |
| `direct`, `relayed` | Verbindung verloren (`502`) | `idle`; mit `keep` `connecting` | dauerhafte Peers nach 1 s ±20 % neu (13.1) |
| `backoff` | Wartezeit um, mit `keep` | `connecting` | neuer Aufbau |
| `backoff` | Wartezeit um, ohne `keep` | `idle` | nichts (Aufbau erst beim nächsten Bedarf) |
| `backoff` | Bedarf vor Ablauf | `backoff` | sofort Fehler `backoff` mit Restzeit, kein Netzverkehr |
| `backoff` | neuer Hinweis (VM8) | `connecting` | Wartezeit zurück auf 1 s |
| jeder | Netzwechsel (VM14) | – | dauerhafte Peers neu, Sperren für Hole Punching weg |
| jeder | `closeNode`/`CloseNode`/`stop_node` | – | `$goaway` (Grund 0) auf allen Verbindungen, sanft schließen (Frist 2 s), dann hart |

Beispiele:
- A kennt nur die Peer-ID von B. Adressbuch leer, mDNS ohne Antwort, `$lookup` beim Relay R
  liefert den Record von B mit `…/alg-relay/R`. A wählt über die schon offene Verbindung zu
  R (VM6c), ist nach etwa einer RTT zu R und zwei Handshakes `relayed`, punktet sofort und
  ist bei endpunktunabhängigem NAT nach weiteren etwa 40–90 ms `direct` (Messung 4b.6b); die
  Relay-Verbindung endet sofort mit `$goaway` (4).
- Ein Admin steht in `keep` eines Knotens hinter NAT. Der Knoten hält die Verbindung mit
  `node.conn.hold`; der Admin ruft über genau diese Verbindung auf, obwohl er den Knoten
  selbst nicht erreicht. Startet der Admin neu, verliert der Knoten die Verbindung und wählt
  nach 1 s, 2 s, 4 s … neu, bis der Admin wieder lauscht.

### Konfiguration in `node.json`

Neuer Schlüssel `"connect"`, geformt wie `"nat"` (Y1–Y5): `true` (Standard, alles an),
`false` (Manager aus, VM19) oder ein Objekt. Fehlende Einträge haben ihren Standard. In der
geprüften Konfiguration (Vektoren, `admin.config.get`, Zurückschreiben) steht `connect` als
Objekt mit allen Einträgen, `false` bleibt aber `false` (geändert in 4f.5, Befund 1). In `admin.config.get`, nicht in `.set` (wie `nat`, `relay`).

| Eintrag | Standard | Regel |
|---|---|---|
| `pkarr` | `true` | Peers bei den Relays aus `pkarr` suchen; ohne Relays dort wirkungslos (kein Fehler). Mit `metadata: 2` immer aus. |
| `lookup` | `true` | `$lookup` bei verbundenen Peers (VM4). |
| `punch` | `true` | Hole Punching selbst auslösen (VM7); wirkt nur mit `"nat": {"punch": true}`. |
| `keep` | `[]` | dauerhafte Peers (VM9): höchstens 16, Peer-ID oder Ticket, keine Peer-ID doppelt, nicht die eigene. |

Geänderter Schlüssel `"mdns"` (VM22, Wunsch 2026-12-22: Standard aus):

| Form | Bedeutung |
|---|---|
| fehlt oder `false` | **Standard**: still im LAN, weder antworten noch fragen |
| `true` | antworten und fragen |
| `{"answer": bool, "ask": bool}` | einzeln; fehlende Einträge `false` (anders als bei `nat`, weil der Standard hier aus ist: `{"ask": true}` heißt nur fragen) |

In der geprüften Konfiguration steht `mdns` immer als Objekt mit beiden Einträgen (wie Y5).
Fehler: andere Form `mdns` `type`; unbekannter Eintrag `mdns.<name>` `unknown`; Eintrag kein
Wahrheitswert `mdns.<name>` `type`. Mit `metadata: 2` und `ask` ein Fehler (`conflict`), wie
bei `pkarr`. Bisher war `"mdns": true` (nur antworten) der Standard; wer sich darauf verlässt,
schreibt es jetzt hin. Die App setzt `mdns` im Assistenten „Erstes Netz“ schon ausdrücklich
(Standard aus, unter „Erweitert“); dort wird der Schalter zu „Im LAN finden und gefunden
werden“.

Neue Grenzen in `limits` (9.2, 11.4):

| Grenze | Standard | Bereich |
|---|---|---|
| `dials` | 8 | 1–256 (gleichzeitige Verbindungsversuche) |
| `dialsPerIp` | 10 | 1–1000 (pro Minute und Ziel-IP bzw. IPv6-/64) |
| `holds` | 256 | 0–65 536 (offene `node.conn.hold` im Knoten; 0 = keiner) |

Fehler wie bei `nat` (Y4): andere Form als Wahrheitswert oder Objekt `connect` `type`;
unbekannter Eintrag `connect.<name>` `unknown`; Eintrag mit falschem Typ `connect.<name>`
`type`; `keep[i]` ungültig `format`, doppelt `duplicate`, eigene Peer-ID `format`, mehr als 16
`range`; `connect: false` mit nicht leerem `keep` `conflict` (entfällt in 4f.5: mit `false` gibt
es kein `keep`). Bestehende Dateien bleiben
gültig. JSON-Schema in Rust (für den Editor der App) mit den Einträgen.

Beispiele:

```json
"connect": true
"connect": {"punch": false}
"connect": {"keep": ["alg1…", "bqkam…"], "pkarr": false}
"mdns": {"answer": true, "ask": false}
"connect": false
```

### Schritte

| Schritt | Inhalt | Prüfkriterien |
|---|---|---|
| 4f.1 `$goaway` und `421` | VM11, VM12, VM13 in TS, Go und Rust: `$goaway` senden und auswerten, `421` nach dem eigenen `$goaway`, sanftes Schließen und Idle-Timeout mit `$goaway`, Abbau nach 5.2 mit Grund 2, `closeBalancer` sanft, `421` in der Lastverteilung wie `429`. | Je Sprache: Ein `CALL`, der das `$goaway` kreuzt, bekommt `421` und der Handler lief nicht (Zähler 0); ein `NOTIFY` kurz vor dem Schließen kommt an; nach Hole Punching ist die Relay-Verbindung in allen drei Sprachen nach weniger als 1 s zu (Regressionstest zu 4b.6d); `closeBalancer` wartet auf einen laufenden Aufruf. Interop TS ↔ Go ↔ Rust mit `$goaway`; ein Peer ohne `$goaway` (alter Stand, simuliert durch Verwerfen) verhält sich wie heute. |
| 4f.2 Pool im Knoten | VM1, VM2, VM6b, VM6c, VM21: alle Verbindungen in den Pool, `nodeConnect` mit bestehender Verbindung und Hinweisen, `nodeCall`, `onPeer`, `nodeDial` in den Pool, 5.2 mit „direkt vor Relay“, Relay-Verbindung wiederverwenden. `admin.peers` mit `via` und `keep`. | Gleichzeitige `nodeConnect` zum selben Peer wählen einmal; beide Seiten wählen sich gleichzeitig an und behalten dieselbe; Relay- und direkte Verbindung zum selben Peer: beide Seiten bevorzugen die direkte, die Relay-Verbindung schließt; zwei Wählvorgänge über dasselbe Relay öffnen nur eine äußere Verbindung; im geschlossenen Modus bleibt eine gewählte Verbindung ohne weiteren Aufruf länger als 10 s offen (VM21). |
| 4f.3 Adressen finden | VM3–VM5, VM15 (Schnittstelle der Quellen): Adressbuch, mDNS, pkarr, `$lookup`, Rennen mit Nachschub, Klassen, Filter fremder Adressen, Frist 15 s. Schalter `mdns` (Objekt, VM22), `connect.pkarr`, `connect.lookup`. | Konfig-Vektoren für `mdns` (fehlt, `true`, `false`, Objekt, Fehler, `conflict` mit Stufe 2); ohne `mdns` antwortet und fragt kein Knoten; mit `ask` nach einer Suche ohne Antwort 10 min keine weitere nach demselben Peer (eingesetzte Uhr); ein Peer nur über mDNS gefunden (Loopback, `"mdns": true`), nur über `$lookup` bei einem verbundenen Peer, nur über pkarr (Test-Relay auf Loopback wie in 4.7); eine fremde Loopback-Adresse aus `$lookup` wird nicht gewählt; LAN-Adresse vor öffentlicher; ein Relay-Weg verliert gegen einen direkten, der 300 ms braucht; bei IPv4 und IPv6 in einer Klasse startet IPv6 zuerst. |
| 4f.4 Wartezeit und Grenzen | VM8, VM17, VM20, Q9: Wartezeit je Peer mit Zufall, Aufheben durch neue Hinweise, `limits.dials`, `limits.dialsPerIp`, Grenzen für ausgehende Verbindungen, Abruf statischer Schlüssel pro IP. | Mit eingesetzter Uhr: 1, 2, 4 … 300 s, Zufall innerhalb ±20 %; Fehler `backoff` ohne Netzverkehr (gezählte Verbindungsversuche); ein neuer Record mit höherer `seq` hebt die Wartezeit auf; der neunte gleichzeitige Versuch wartet; der elfte Versuch an dieselbe IP in einer Minute wird ausgelassen. |
| 4f.5 Dauerhafte Peers | VM9, VM10, VM18, VM19: `connect` in `node.json` mit Vektoren, `keep` mit Peer-ID oder Ticket, `node.conn.hold`, `limits.holds`, Neuaufbau nach Verlust, `admin.status` mit `keep`, `alligator node status`, App-Kachel; Reservierungen der Relays über den Manager, mit Zufall. | Konfig-Vektoren für alle Fehler aus dem Abschnitt Konfiguration (TS, Go, Rust gleich); die Gegenseite mit `idleTimeoutS` 1 schließt eine gehaltene Verbindung nicht; nach Beenden und Neustart der Gegenseite ist die Verbindung nach der Wartezeit wieder da; im Leerlauf mit `keep` sendet keine Seite Bytes im Protokoll (gezählte Nachrichten über 2 min: 0). |
| 4f.6 Direkt statt Relay | VM6a, VM7: späte direkte Verbindung annehmen, Hole Punching automatisch, Wartezeit 30 min bis 24 h, bei dauerhaften Peers von selbst. | Loopback-Test: Ziel nur mit Relay-Adresse im Record und erreichbarem Port zum Lauschen: der Manager endet nach Hole Punching `direct` ohne Zutun der Anwendung; mit `"connect": {"punch": false}` bleibt es `relayed`; nur der Initiator löst aus (Zähler der `node.nat.punch` beim Ziel 1); mit eingesetzter Uhr und gesperrtem direktem Weg: Wartezeiten 30 min, 1 h, 2 h … 24 h, nach einem Netzwechsel sofort ein neuer Versuch und wieder 30 min. |
| 4f.7 Netzwechsel | VM14: Schnittstellen alle 30 s lesen, neuer Record, Erreichbarkeit, pkarr, mDNS, dauerhafte Peers und Reservierungen neu. | Mit eingesetzter Liste der Schnittstellen: Wechsel löst neuen Record (höhere `seq`), Prüfung der Erreichbarkeit und Neuaufbau der dauerhaften Peers aus; ohne Wechsel kein Netzverkehr. |
| 4f.8 Abnahme in Docker | Neue Szenarien in `interop/nat-net.ts` (Testumgebung aus 4b.6, Treiber `nattest` mit `-find <peer-id>` statt `-dial`): (1) A kennt nur die Peer-ID von B, findet B per `$lookup` beim Relay, verbindet über das Relay, endet ohne Zutun direkt (eim), für alle Sprachpaare; (2) `sym`: bleibt `relayed`, `echo` geht weiter, nach 3 Versuchen kein weiterer während des Szenarios; (3) `keep`: Relay R und Helfer neu starten, A und B sind nach der Wartezeit wieder verbunden und reserviert; (4) zwei Knoten im selben privaten Netz mit `"mdns": true` finden sich per mDNS und verbinden sich über LAN, nicht über das Relay; ohne den Schlüssel sendet keiner eine mDNS-Nachricht (Mitschnitt im Namespace); (5) Netzwechsel: neue IP von A im Namespace, dauerhafte Peers wieder da; (6) Bytes im Leerlauf mit `keep` über 10 min (nur TCP-Keepalive, keine Protokollnachricht). | Tabelle wie in 4b.6 alle grün; Zeiten bis `relayed` und bis `direct` in A.5 (zusammen mit 4b.7, falls diese noch offen ist). |
| 4f.9 Übernahme in die SPEC | Hauptsitzung: 2 (späte direkte Verbindung, VM6a), 5.2 (direkt vor Relay; Schließen nach beidseitigem `$goaway`), 6.4 (`421`), 6.6 und 7.1 (`$goaway`), 9.2 (`dials`, `dialsPerIp`, `holds`; Hold ohne `$ping`), 11.4 (`connect`), 13.1 (Ablauf, Quellen, Zustände, API), 13.4 (Auslösen durch den Manager), 13.5 (`closeBalancer`, `421`), 11.4 und 14.2 (`mdns` als Objekt, Standard aus; Konfig-Vektoren neu), 2 (sparsames Fragen), Anhang C (`admin.status`, `admin.peers`), A.2, A.5; Konfig-Vektoren. | SPEC, Vektoren und Code stimmen überein; Anhang D mit einem Eintrag. |

Erledigt 4f.1 (2026-12-22, SPEC unverändert, Übernahme in 4f.9): `$goaway` (beim Zusammenführen ID 2^20 statt 7, NOTIFY
`[Grund]`, Gründe 0 Ende, 1 Leerlauf, 2 doppelt, 3 Grenze, 4 direkt) und `421` in TS, Go und Rust
(`rpc.ts`, `rpc.go` mit `goaway.go`, `rpc.rs`). Wer `$goaway` gesendet hat, beantwortet jeden
späteren `CALL` mit `421`, ohne den Handler zu starten, und verwirft spätere `NOTIFY`. Wer es
empfängt, startet keine eigenen Aufrufe mehr (lokal `421`, `$ping` geht weiter). Beide schließen
sanft (6.6), sobald nichts mehr offen ist, nach beidseitigem `$goaway` sofort, sonst nach 2 s
Ruhe (Peer ohne `$goaway`). Der Antwortende sendet `$goaway` erst, wenn der Wählende lebt (B7).
Sanftes Schließen sendet Grund 0, der Idle-Timeout Grund 1, der Abbau nach 5.2 (`drainRpc`)
Grund 2. `closeBalancer` ist sanft: `$goaway`, höchstens 2 s für laufende Aufrufe, dann
sanftes Schließen; in Go und Rust wartet es jetzt auf das Ende (Rust `async`, Aufrufer im Befehl
`alligator`, in der App und im Test-Peer angepasst). In der Lastverteilung zählt `421` nicht als
Fehler des Anbieters und darf immer woanders wiederholt werden, wie `429` und `404`. Neue Tests:
TS 5 (`goaway.test.ts`), Go 4 (`goaway_test.go`), Rust 4 (`tests/goaway.rs`): ein `CALL`, der
das `$goaway` kreuzt (rohe Frames), bekommt `421`, und der Handler lief nicht; laufende Aufrufe
enden nach empfangenem `$goaway`, neue bekommen `421`; Idle-Timeout und sanftes Schließen senden
den richtigen Grund; `closeBalancer` wartet auf einen laufenden Aufruf; in TS zusätzlich ein
Peer, der `$goaway` übergeht (geschlossen nach der Ruhezeit). Offen aus den Prüfkriterien:
der Regressionstest „Relay nach Hole Punching unter 1 s zu“ (braucht die Docker-Umgebung aus
4b.6) und ein Interop-Test eigens für `$goaway`; die bestehende Interop-Suite läuft mit
`$goaway` zwischen allen drei Sprachen.

Erledigt 4f.2 (2026-12-22, SPEC unverändert, Übernahme in 4f.9): Verbindungsmanager im Knoten
in TS, Go und Rust (`connmgr.ts`, `connmgr.go`, `connmgr.rs`). Alle Verbindungen des Knotens
gehen in einen Pool: angenommene, eigene, über ein Relay angenommene, die Reservierung und die
nach Hole Punching. `nodeConnect(peer, {addrs})` gibt die bevorzugte offene Verbindung zurück
oder wählt die Hinweise einmal, auch bei gleichzeitigen Anfragen (Frist 15 s). Ohne offene
Verbindung und ohne Adresse kommt sofort „keine Adresse bekannt“; Adressquellen folgen in 4f.3.
`nodeCall` ruft darüber auf und wiederholt einmal bei `421`. `onPeer` meldet die Zustände
`connecting`, `direct`, `relayed`, `closing`, `idle` (ohne Lochen und Backoff, die folgen in
4f.4 und 4f.6). Die Rangfolge nach 5.2 stellt eine direkte Verbindung vor eine über ein Relay.
Die unterlegene Relay-Verbindung baut mit `$goaway` Grund 4 ab, eine doppelte mit Grund 2. Beide
Seiten erkennen „über Relay“ ohne Absprache: in Rust neu als Merkmal der Verbindung, weil dort
der lokale Transport ebenfalls keine IP-Adresse hat. Wählen über ein Relay nimmt eine offene
Verbindung zum Relay aus dem Pool (VM6c). Eine eigens dafür geöffnete schließt sanft (Grund 0),
sobald die letzte innere Verbindung endet; eine schon vorhandene bleibt. `nodeDial` legt die
Verbindung in den Pool und fragt gleich nach dem Handshake `$manifest` ab (VM21). Die
Relay-Schleife der Reservierung schließt mit `$goaway` statt hart, ebenso das Schließen des
Knotens (höchstens 2 s für laufende Aufrufe; Rust: `close_node` wartet nicht, `stop_node`
wartet). `admin.peers` hat `via` (`direct`/`relay`) und `keep` (vorerst immer `false`, 4f.5).
Neue Tests: TS 6 (`connmgr.test.ts`), Go 5 (`connmgr_test.go`), Rust 5 (`tests/connmgr.rs`), je
einer pro Prüfkriterium, in TS zusätzlich die `onPeer`-Folge bis `idle`.

Befunde: (1) Der VM21-Test trennt in keiner Sprache. Der Wählende sendet ohnehin gleich nach dem
Handshake: die erste Abfrage der Sperrlisten (`$revocations`), dazu `node.nat.observed` bei
eingeschalteter Erreichbarkeitsprüfung und `$token`, wenn die Gegenseite Tokens hat. Ohne die
`$manifest`-Abfrage blieb die Verbindung im Test ebenfalls offen. Der Test bleibt als
Regressionstest; VM21 sichert den Fall, dass diese Abfragen später wegfallen oder seltener
werden. Statt „länger als 10 s“ prüfen die Tests mit `admissionS` 1 über 2,5 s. (2) Ein Knoten
baut jetzt doppelte Verbindungen desselben Peers mit `$goaway` Grund 2 ab; neue Aufrufe darauf
bekommen `421`. Das betrifft Clients, die mit demselben Schlüssel zwei Verbindungen
gleichzeitig öffnen (App und Befehl mit derselben Identität). `nodeCall` wiederholt das, rohe
Aufrufe nicht. In 4f.9 in SPEC 5.2 zusammen mit VM12 beschreiben. Auch die Verbindung der
Reservierung zum Relay kann so abgebaut werden, wenn das Relay den Knoten seinerseits anwählt.
Dann scheitern neue `node.relay.accept` darüber, bis die Reservierung endet. Das ist selten,
weil Wählen über das Relay die Verbindung der Reservierung mitbenutzt; ungetestet. In 4f.5
prüfen: eine Verbindung mit laufender Reservierung nicht abbauen. (3) Eine Verbindung zum Relay, die nur für innere
Verbindungen geöffnet wurde, endet mit der letzten inneren. Das entspricht U7, gilt jetzt aber
pro Verbindung zum Relay statt pro Wählvorgang. (4) Die Interop-Abnahme 3b deckte einen alten
Fehler in TS auf: Socket-Fehler von Node (`EPIPE`, `ECONNRESET`) kamen als „protocol“ ins
Audit-Log, weil sie einen `code` als Text haben. Sichtbar wurde er, weil der Knoten jetzt eine
ältere Verbindung desselben Clients (aufeinanderfolgende Befehle) mit `$goaway` abbaut, deren
Gegenseite schon weg ist. Behoben: Socket-Fehler sind wie in Go und Rust das Ende der
Verbindung, kein Protokollfehler. Alle Tests grün in TS (215), Go, Rust und `interop/run.ts`.


Erledigt 4f.3 (2026-12-22, SPEC 0.100 wegen Befund 1 und der Konfiguration; der Rest wird in 4f.9 übernommen): Adressen finden
in TS, Go und Rust (`discover.ts`, `discover.go`, `discover.rs`). Braucht der Manager eine
Verbindung und ist keine offen, startet er alle Quellen zugleich (VM4): Hinweise der
Anwendung, Adressbuch, mDNS (nur mit `ask`), pkarr (nur mit `connect.pkarr`, Relays unter
`pkarr` und nicht in Stufe 2, je Relay 5 s) und `$lookup` bei bis zu drei verbundenen Peers
(Relays aus `relay.use` zuerst, dann die ältesten Verbindungen, je 5 s; das Ergebnis kommt ins
Adressbuch). Was eine Quelle liefert, kommt sofort ins laufende Rennen (VM5): Klassen
Hinweis, LAN (auch Loopback und lokale Pfade), übrige direkte, Relay mit offener Verbindung,
übrige Relays; innerhalb einer Klasse IPv6 zuerst, dann abwechselnd; Versuch i 250 ms nach
Versuch i−1 oder sofort, wenn keiner läuft; ein Relay-Versuch frühestens 500 ms nach dem
ersten direkten. Der erste vollständige Handshake gewinnt. Findet keine Quelle etwas, endet
der Aufbau mit „keine Adresse bekannt“, sobald alle geantwortet haben. Adressen aus fremden
Records (Adressbuch, pkarr, `$lookup`) laufen durch den Filter aus 2. `mdns` ist ein Objekt
`{answer, ask}`, standardmäßig aus; `ask` mit Stufe 2 ist `conflict`; nach einer Suche ohne
Antwort 10 min keine weitere nach demselben Peer (VM22). Neu `connect` mit `pkarr` und
`lookup` (Standard an; `false` schaltet vorerst beides ab, `punch` und `keep` folgen in 4f.5
und 4f.6). `admin.config.get` zeigt beide als Objekt; `vectors/config.json` hat jetzt 138 Fälle.
In SPEC 0.100 schon übernommen: 11.4 (`mdns`, `connect`), 14.2 (mDNS aus), 8.3 und 7.1
(Befund 1). Wählen über ein Relay für die Relay-Verbindung selbst sucht nicht (VM6c). Testhaken in den
Startoptionen, gleich in allen drei Sprachen: `now` (Uhr), `dialLoopback` (Loopback aus
fremden Records wählen) und `mdnsTest` (mDNS per Unicast: `bind` für den Antwortenden, `to`
für den Fragenden, `timeoutMs`); der laufende Knoten nennt `mdnsPort`.
Neue Tests: TS 11 (`discover.test.ts`), Go 11 (`discover_test.go`), Rust 12 (`tests/discover.rs`), je einer pro
Prüfkriterium: Klassen und Reihenfolge, IPv6 zuerst, Relay mit offener Verbindung vor
anderen, Rennen mit Nachschub, ohne `mdns` weder Antwort noch Frage (Pakete gezählt), 10 min
Ruhe nach erfolgloser Suche (eingesetzte Uhr), nur über mDNS, nur über `$lookup` (ohne
`dialLoopback` wird die fremde Loopback-Adresse nicht gewählt), nur über pkarr (mit
`connect.pkarr` aus nicht gefragt), Relay verliert gegen eine direkte mit 300 ms, lokale
Verbindung bleibt neben einer Netzverbindung.

Befunde: (1) **Widerspruch in der SPEC, behoben in 0.100**: 7.1 verlangt für fremde Records
das Recht `$lookup`, aber 8.3 ließ kein `$` in Namen zu, und ein Methodenname mit `$` ergab
keine Facts (8.5). Kein Token konnte das Recht tragen, über das Netz bekam nie jemand einen
fremden Record, und die Quelle `$lookup` lief ins Leere. Jetzt ist `$lookup` als einziger
Name mit `$` in `right` und in Einschränkungen erlaubt (`isRightName` / `IsRightName` /
`is_right_name`). (2) **4c.8 Befund 4 behoben**: Der Pool baute die lokale Verbindung der App
ab (5.2, „die neuere gewinnt“), sobald die App denselben Knoten auch über das Netz
verband; Aufrufe darauf endeten mit `421`, in der App als `502`. Verbindungen über den
lokalen Transport (11.1) stehen jetzt außerhalb von 5.2: Sie werden nie abgebaut und bauen
keine ab; bevorzugt wird eine Netzverbindung, die lokale nur ohne sie. In 4f.9 in SPEC 5.2
beschreiben (in Anhang D 0.100 schon erwähnt). Ob App-Abnahme Schritt 30 damit grün ist, zeigt
erst der nächste Lauf der Abnahme. (3) **4c.8 Befund 1 behoben** (Rust): Der Hook für `$goaway` in `connmgr.rs` startete mit
`tokio::spawn` auch ohne Runtime, z. B. wenn ein Knoten mit offener Verbindung außerhalb einer
Runtime geschlossen oder fallen gelassen wurde. Jetzt mit `Handle::try_current()`: ohne Runtime
meldet er direkt, und `manager_close` schließt hart (`close_rpc`) statt mit `$goaway`. Der
zwölfte Rust-Test `close_outside_a_runtime` prüft das. Den Umweg der App in `runner.rs` braucht es
nicht mehr, er bleibt aber richtig.
(4) pkarr liefert ein Ticket, keinen signierten Record; seine Adressen kommen darum nicht ins
Adressbuch, nur ins laufende Rennen. (5) SPEC 2 nennt die Quellen noch „in dieser
Reihenfolge“; seit 4f.3 laufen sie zugleich. Das ändert 4f.9 (13.1). (6) Die Tests prüfen
„LAN vor öffentlich“ und „IPv6 zuerst“ an der Warteschlange, nicht im Netz: Auf Loopback
gibt es keine zweite Familie und keine öffentliche Adresse. Ende-zu-Ende folgt in 4f.8
(Docker). (7) Der Rust-Test `two_dials_over_one_relay_connection` (4f.2) schlug in etwa 2 von
3 Läufen fehl: Der erste Versuch über das Relay kann kommen, bevor die Reservierung des Ziels
steht, und die äußere Verbindung bleibt dann eine Weile „wird abgebaut“. Der Test zählt jetzt nur
Verbindungen, die nicht abgebaut werden (danach 4 von 4). Die Tests in TS und Go könnten dieselbe
Schwäche haben; aufgefallen ist sie dort nicht.


Erledigt 4f.4 (2026-12-22, SPEC 0.101): Wartezeit und Grenzen in TS, Go und Rust
(`dial-limits.ts`, `dial_limits.go`, `dial_limits.rs`, Manager und Knoten). Nach einem
gescheiterten Aufbau wartet der Manager je Peer 1, 2, 4 … 300 s mit ±20 % Zufall (VM8). Bis
dahin bekommt ein Bedarf sofort den Fehler `backoff` mit der Restzeit (`retryInMs` / `RetryIn` /
`retry_in`), ohne Netzverkehr; `onPeer` meldet `backoff` und nach Ablauf wieder `idle`. Neue
Hinweise heben die Wartezeit auf und setzen sie auf 1 s zurück: eine Adresse der Anwendung, die
beim letzten Versuch nicht dabei war, oder ein Record des Peers mit höherer `seq`. Jede neue
Verbindung zum Peer, eigene oder angenommene, löscht sie. Kein Fehlschlag sind ein Abbruch durch
den Aufrufer, das Schließen des Knotens und der Fehler `limit`. Reservierungen bei Relays warten
jetzt ebenfalls mit ±20 %. Uhr und Zufall sind einsetzbar (`now`, neu `random`, VM20). Neue
Grenzen `limits.dials` (8, gleichzeitige Versuche, in der Reihenfolge ihres Starts; über ein
Relay einer) und `limits.dialsPerIp` (10 pro Minute und Ziel-IP bzw. IPv6-/64 oder DNS-Name,
darüber wird die Adresse ausgelassen; Hinweise der Anwendung zählen mit; Relay-Adressen zählen
über das Wählen des Relays). Eigene Verbindungen zählen jetzt für `connections` und
`connectionsPerPeer`; ist eine erreicht, wählt der Manager nicht (Fehler `limit`). Q9: höchstens
10 Abrufe statischer Schlüssel pro IP und Minute beim Annehmen, darüber ohne Antwort zu, Audit
`rejected` mit `keyFetch`; einstellbar als `limits.keyFetchesPerIp` (10, 1–10 000). Neu `nodeAddRecord` / `NodeAddRecord` / `node_add_record`: ein
signierter Record von außen ins Adressbuch. Konfig-Vektoren jetzt 141 Fälle.
Neue Tests: TS 7 (`dial-limits.test.ts`), Go 7 (`dial_limits_test.go`), Rust 7 (`tests/dial_limits.rs`), je einer pro
Prüfkriterium: Folge der Wartezeiten und Grenzen des Zufalls; `backoff` ohne Netzverkehr
(gezählte Verbindungen), Verdoppeln mit eingesetzter Uhr, neue Adresse hebt auf; neuer Record
hebt auf; der neunte gleichzeitige Versuch wartet; der elfte an dieselbe IP in einer Minute wird
ausgelassen; eigene Verbindungen zählen für `connections`; der elfte Schlüsselabruf pro IP
bekommt keinen Schlüssel.

Befunde: (1) Ein Record kam bisher nur über die Suche ins Adressbuch, und die blockiert die
Wartezeit. „Ein Record mit höherer `seq` hebt sie auf“ greift darum nur, wenn ein Record
anders ankommt: über `nodeAddRecord` (etwa von der Anwendung aus einem Ticket) oder wenn der
Knoten selbst `$lookup` für andere beantwortet und dabei nachfragt. (2) Eine mDNS-Antwort und
der Netzwechsel als Hinweise (VM8) bleiben offen: mDNS fragt nur während eines Aufbaus, und
den Netzwechsel bringt erst VM14 (4f.7; erledigt, er beendet alle Wartezeiten). (3) `nodeDial` wählt weiter ohne Manager und ohne die
neuen Grenzen; nur `nodeConnect`, `nodeCall` und das Wählen über Relays laufen über sie.
(4) Die Grenze pro IP zählt Hinweise der Anwendung mit, wie VM17 es will. Eine Anwendung, die
viele Peers hinter einer IP anwählt (z. B. Tests auf Loopback), braucht dafür einen höheren
Wert in `dialsPerIp`. (5) Go: `Initiate` beachtete den Abbruch über `ctx` nicht und lief bis
zur Handshake-Frist weiter; mit 4f.4 hielt ein abgebrochener Aufbau so auch seinen Platz unter
`limits.dials` (der Test zum neunten Versuch schlug fehl). Jetzt beendet der Abbruch den
Handshake sofort; verlierende Versuche im Rennen enden ebenfalls früher. (6) Rust: `run.rs` war
auf etwa 900 Zeilen gewachsen; Record und Erreichbarkeit stehen jetzt in `run_reach.rs`.
(7) Interop fiel im Profil `pq` mit der Grenze aus Q9: Jeder Client ist ein neuer Prozess
ohne Schlüsselspeicher und holt den statischen Schlüssel neu, alle von 127.0.0.1, so kam der
elfte in einer Minute nicht mehr durch. Darum ist die Grenze jetzt wie die übrigen in
`limits` einstellbar (`keyFetchesPerIp`, wie Q9 es ursprünglich vorsah). Die Testtreiber ohne
`node.json` setzen sie hoch, die Konfigurationen in `interop/run.ts` ebenso wie
`handshakeRate`. Für Betreiber heißt das: Viele Clients hinter einer IP (NAT im Büro), die den
Knoten zum ersten Mal sehen, brauchen einen höheren Wert.

Erledigt 4f.5 (2026-12-22, SPEC 0.102): Dauerhafte Peers in TS, Go und Rust (`hold.ts`,
`hold.go`, `hold.rs`, Manager, Knoten, Konfiguration). `connect.keep` in `node.json`: höchstens
16 Einträge, je eine Peer-ID in Textform oder ein Ticket `alg1…` (seine Adressen sind
Hinweise), keine Peer-ID doppelt (auch nicht als Ticket und Peer-ID), nicht die eigene (beim
Start geprüft, der Prüfer allein kennt sie nicht). Der Manager baut die Peers beim Start auf,
hält die bevorzugte Verbindung mit `node.conn.hold` und wechselt den Halt mit, wenn eine andere
bevorzugt wird. Endet die gehaltene Verbindung ohne `$goaway` oder nach dem Leerlauf, baut er
nach 1 s ±20 % neu auf, nach `$goaway` mit Grund 0, 2 oder 4 sofort; `$goaway` mit Grund 3
(Grenze) zählt als Fehlschlag mit Wartezeit (Befund 6). Nach einem gescheiterten Aufbau baut er
neu auf, sobald die Wartezeit um ist; ein Fehlschlag ohne Wartezeit (`limit`) wartet 1 s ±20 %. `node.conn.hold` (ID 82,
kind 2, `[]`, keine Items, Ergebnis `null`): kein Recht, höchstens einer je Verbindung und
`limits.holds` (256, 0–65 536) im Knoten, sonst `429` (dann hält der Halter ohne ihn); endet,
wenn eine Seite ihn beendet, `$goaway` sagt oder die Verbindung endet. Ein offener Hold zählt
als offener Aufruf für das Idle-Timeout, löst aber keinen `$ping` aus (Merkmal `quiet` am
Aufruf). `"connect": false` sucht nichts, nur Hinweise der Anwendung (VM19). `admin.status`
hat `keep` (Peer, Zustand, `retryInS`) nur mit `connect.keep`, `admin.peers` je Verbindung
`keep`. `alligator node status` zeigt sie, die App hat die Kachel „Dauerhafte Peers“ (n von m
verbunden). Reservierungen bei Relays nehmen ihre Verbindung jetzt aus dem Manager
(`managerRelay`, wie das Wählen über ein Relay) und reservieren sofort neu, wenn diese
Verbindung `$goaway` bekommt (Befund 2 aus 4f.2). Testhaken `pingAfterMs` in den
Startoptionen. Konfig-Vektoren jetzt 150 Fälle.
Neue Tests: TS 4 (`keep.test.ts` 3, `discover.test.ts` 1), Go 5 (`keep_test.go` 4 mit der
eigenen Peer-ID in `keep`, `discover_test.go` 1), Rust 4 (`tests/keep.rs` 3, `tests/discover.rs` 1), je einer pro
Prüfkriterium: die Gegenseite mit `idleTimeoutS` 1 schließt eine gehaltene Verbindung nicht,
und im Leerlauf sendet keine Seite eine Nachricht (Ping nach 100 ms statt 30 s, 2,5 s
gemessen statt 2 min); `admin.status` und `admin.peers` zeigen `keep`; nach Beenden und
Neustart der Gegenseite auf demselben Port ist die Verbindung ohne Zutun wieder da; ein
zweiter Hold auf derselben Verbindung, einer über `limits.holds` und einer mit `holds` 0
bekommen `429`, `$goaway` beendet einen Hold; mit `"connect": false` findet der Knoten einen
Peer nicht über `$lookup`, über einen Hinweis aber schon. Die Konfig-Vektoren decken alle
Fehler aus dem Abschnitt Konfiguration ab.

Befunde: (1) `"connect": false` stand in der geprüften Konfiguration bisher als Objekt mit
allen Teilen aus. So ließ sich „Manager aus“ (VM19) nicht ausdrücken: Adressbuch und mDNS
hätten weiter gesucht, und beim Zurückschreiben wäre aus `false` das Objekt geworden. Jetzt
bleibt `false` stehen (SPEC 11.4); `admin.config.get` zeigt `false`. (2) Der Fehler `conflict`
für `"connect": false` mit nicht leerem `keep` kann in `node.json` nicht vorkommen: Mit `false`
gibt es kein `keep`. Er entfällt. (3) Ohne eigenen Ausgang aus dem Hold hätte `$goaway` die
Verbindung nie schließen lassen: Der offene Hold hielt sie auf beiden Seiten. Beide Seiten
beenden ihn darum beim ersten `$goaway` (`away` am Aufruf-Layer). (4) Die Reservierung startete
vor dem Wählen des Knotens; über den Manager scheiterte der erste Versuch („not started“) und
wartete 10 s. Sie startet jetzt danach. (5) Metadaten-Stufe 2 ist noch nicht umgesetzt; „die
Peers aus `keep` sind die konfigurierten Peers aus 9.2“ folgt mit ihr. (6) Aus der Portierung
nach Go: „nach `$goaway` sofort neu“ galt für jeden Grund. Ein Peer, der jede Verbindung sofort
mit Grund 3 (Grenze) abbaut, wäre ohne Pause neu gewählt worden, denn jede gelungene Verbindung
setzt die Wartezeit zurück. Jetzt zählt Grund 3 als Fehlschlag mit Wartezeit, Grund 1
(Leerlauf, etwa nach einem abgelehnten Hold) wie ein Verlust (1 s); in TS, Go und Rust.
(7) Go: Der erste `$goaway` setzt jetzt sofort `drain`, nicht erst beim Beginn des Schließens;
sonst konnte ein Halter oder die Reservierung, die bei `away` aufwacht, die gehende Verbindung
noch als bevorzugte bekommen. Der Hold ist in Go von Anfang an `quiet` (in TS erst nach dem
Öffnen gesetzt, ohne Folgen, weil der Ping-Takt frühestens nach 30 s prüft). (8) Offen: Mit `"connect": false`
wählt der Manager ohne Suche, und ohne Suche nimmt ein Versuch keinen Platz unter `limits.dials`
(so war das innere Wählen des Relays aus 4f.4 gedacht). Ein Knoten mit `false` ist darum nur
durch `dialsPerIp` begrenzt; trennen in 4f.9 (Suche und Platz als eigene Merkmale; behoben in 4f.9). (9) Endet
ein Hold mit `429` oder fehlt die Methode, versucht der Halter es auf derselben Verbindung nicht
noch einmal; die Gegenseite schließt nach ihrem Idle-Timeout, und der Manager baut nach 1 s neu
auf, also einmal je Idle-Timeout, wie VM10 es vorsieht. (10) Während der 1 s nach einem Verlust
zeigt `admin.status` den Peer als `idle` ohne `retryInS`. (11) Eine Reservierung bekommt jetzt
auch die Wartezeit des Managers für das Relay; läuft sie noch, scheitert der Versuch ohne
Verkehr, und die Schleife wartet ihre eigenen 10 s (verdoppelt). Die wirkliche Wartezeit ist das
Längere von beiden. (12) Rust: `ServiceMethod` bekam kein Feld `quiet` (96 Stellen); der Dienst
kennt die stillen Methoden über ihren Namen. Die Beschreibung von `connect` im JSON-Schema
nannte für `false` noch das Adressbuch, was nie stimmte; korrigiert.

Erledigt 4f.6 (2026-12-23, SPEC 0.108): Direkt statt Relay in TS, Go und Rust (`punch-wait.ts`,
`punch_wait.go`, `punch_wait.rs`; `connmgr.ts`, `connmgr_punch.go`, `connmgr_punch.rs`). VM6a:
Gewinnt im Rennen ein Weg über ein Relay, laufen die schon gestarteten direkten Versuche bis zu
ihrer Handshake-Frist weiter (Option `late` von `raceFound`); ein später Erfolg geht in den
Pool, der ihn nach 5.2 bevorzugt und die Verbindung über das Relay mit `$goaway` 4 abbaut.
SPEC 2 hat dafür den Satz mit der Ausnahme. VM7: Kommt eine Verbindung über ein Relay in den
Pool, prüft der Manager (`autoPunch`), ob sie die bevorzugte ist, der Knoten ihr
Noise-Initiator ist, `"nat": {"punch": true}` und `"connect": {"punch": true}` gelten, kein
Hole Punching zu dem Peer läuft und keine Wartezeit; dann holt er das Manifest und startet
`nodeHolePunch`, wenn es `node.nat.punch` enthält (fehlt die Methode, ist das kein Fehlschlag).
Solange es läuft, meldet `onPeer` den Zustand `punching`. Nach einem Fehlschlag wartet der
Knoten je Peer 30 min, 1 h, 2 h … 24 h, ohne Zufall; ein Erfolg setzt zurück. Ein dauerhafter
Peer versucht es nach Ablauf von selbst (Timer), andere bei ihrer nächsten Verbindung über ein
Relay. `managerNetChanged` beendet alle Wartezeiten und versucht es bei jeder Verbindung über
ein Relay sofort neu; aufgerufen wird es ab 4f.7 (VM14). `connect.punch` in `node.json`,
`admin.config.get` und im JSON-Schema der App; Konfig-Vektoren jetzt 152 Fälle.
Neue Tests: TS 4 (`punch-auto.test.ts` 3, `discover.test.ts` 1), Go 4 (`punch_auto_test.go` 3,
`discover_test.go` 1), Rust 4 (`tests/punch_auto.rs` 3, `tests/discover.rs` 1): Ziel nur mit
Relay-Adresse und lauschendem Port, der Manager endet ohne Zutun der Anwendung `direct` und die
Verbindung über das Relay ist weg; der Initiator meldet `punching` genau einmal, das Ziel nie;
mit `"connect": {"punch": false}` bleibt es `relayed`; mit eingesetzter Uhr die Wartezeiten 30
min bis 24 h, nach einem Netzwechsel sofort erlaubt und wieder 30 min, nach einem Erfolg wieder
30 min; ein direkter Versuch, der nach dem Relay-Gewinner gelingt, wird noch übergeben.

Befunde: (1) Tests, die selbst `nodeHolePunch` aufrufen oder Verbindungen über ein Relay
prüfen, kreuzten sich mit dem Hole Punching des Managers (in Go: „B did not dial after
node.nat.sync“). Sie setzen jetzt `"connect": {"punch": false}`. Ruft eine Anwendung
`nodeHolePunch` selbst auf, während der Manager punchen darf, sind beide nicht abgestimmt;
der zweite Versuch läuft in das Limit von `node.nat.punch` oder kreuzt sich. Offen, ggf. mit
4f.9. (2) „Nur der Initiator löst aus“ prüfen die Tests über die Zustände (der Initiator punchte
einmal, das Ziel nie), nicht über einen Zähler von `node.nat.punch` beim Ziel: Der Zähler ist
innen im Punch-Kontext. Beides ist gleichwertig, solange der erste Versuch gelingt. (3) Die
Wartezeiten mit eingesetzter Uhr und der Netzwechsel sind an den Funktionen der Wartezeit
geprüft, nicht an einem Knoten mit gesperrtem direktem Weg; auf Loopback lässt sich der
direkte Weg nicht sperren, ohne das Lauschen abzuschalten, das das Relay braucht. Der Weg vom
Netzwechsel zum neuen Versuch folgt mit 4f.7. (4) Go: Der Setup-Kontext endet direkt nach dem
Wählen; späte direkte Versuche behalten darum nur dessen Frist (ohne Frist `ConnectTimeout`,
15 s). `RaceFound` ohne Frist begrenzt direkte Versuche damit jetzt auf 15 s. (5) Rust: Späte
direkte Versuche laufen in einer eigenen Task bis zu ihrer Handshake-Frist und lassen sich
nicht früher abbrechen; `race_found` braucht dafür `Send + 'static`. (6) Rust und Go brauchen
für das Hole Punching des Managers einen TCP-Listener (den Punch-Kontext); in TS scheitert
`punchConn` ohne ihn ebenso. (7) Bei Erfolg schließt `punchConn` die Verbindung über das Relay
selbst, und der Pool baut sie zusätzlich mit `$goaway` 4 ab; doppelt, aber harmlos. (8)
`connmgr.rs` hat 793 Zeilen, `run.rs` 797; neuer Code kommt in eigene Dateien. (9) Go `-race`
lief lokal nicht (kein gcc); CI prüft es. (10) Interop: Beim Relay über WebSocket punchte der
Aufrufer in Go von selbst zum Ziel und baute die Verbindung über das Relay ab, bevor der Test
auf ihr `admin.status` aufrief (`admin` false). Wer eine Verbindung aus `nodeDial` selbst
behält statt `nodeCall` zu nutzen, muss also mit `$goaway` 4 rechnen; `nodeCall` wählt dann von
selbst die direkte. Die Knoten `a`/`a6` aus `nattest init` setzen jetzt
`"connect": {"punch": false}`: Sie prüfen den Weg über das Relay oder punchen von Hand und
zählen die Bytes.

Erledigt 4f.7 (2026-12-23, SPEC 0.109): Netzwechsel in TS, Go und Rust (`netwatch.ts`,
`netchange.ts`, `netwatch.go`, `netchange.go`, `connmgr_net.go`, `netwatch.rs`, `netchange.rs`,
`connmgr_net.rs`). Der Knoten liest alle 30 s die Adressen seiner Schnittstellen, ohne
Netzverkehr. Entschiedene Regeln (VM14):
- Verglichen wird die Menge: sortiert, ohne Doppelte, ohne Loopback. Eine andere Reihenfolge ist
  kein Wechsel.
- Eine neue Menge zählt erst, wenn sie beim nächsten Lesen noch gilt; ein kurzes Flattern
  (B, dann wieder A) löst nichts aus.
- Verlorene Verbindungen: Enden mindestens 2 direkte Netzverbindungen (nicht lokal, nicht über
  ein Relay) ohne `$goaway` binnen 5 s und ist danach keine mehr offen, gilt das sofort als
  Wechsel, ohne zweites Lesen.
- Sperrzeit: höchstens ein Wechsel je Sperrzeit. Sie beginnt bei 60 s und verdoppelt sich mit
  jedem weiteren Wechsel bis 30 min; kommt der nächste Wechsel später als Sperrzeit + 30 min nach
  dem letzten, beginnt sie wieder bei 60 s. Eine Liste, die alle 2,5 min wechselt, löst in 6 h
  rund 16 Neuaufbauten aus statt 144.

Bei einem Wechsel (`nodeNetChanged`, die Teile in dieser Reihenfolge): neuer eigener Record mit
höherer `seq` (`renewOwnRecord`, `seq = max(jetzt, alte + 1)`, im Adressbuch, also auch in
`$lookup`); Erreichbarkeit „unbekannt“ und sofort neu geprüft (ein Aufruf während einer
laufenden Prüfung prüft gleich danach noch einmal); pkarr sofort neu veröffentlicht; mDNS fragt
Peers ohne Antwort sofort wieder (VM22; die Antworten lesen die Schnittstellen ohnehin je
Antwort); die Wartezeiten der Relay-Reservierungen auf das Minimum, lebende Reservierungen
bleiben; `managerNetChanged`: alle Wartezeiten des Managers weg (Peers in `backoff` melden
`idle`), dauerhafte Peers sofort neu, auch neben einer offenen Verbindung (5.2 behält die
neuere; scheitert der Neuaufbau, gibt es keine Wartezeit, und `keepTick` sieht nach, ob die
alte noch lebt), Hole Punching über jedes Relay sofort neu. Was aus ist, bleibt still. Optionen
`interfaces`, `netTickMs` (Go `NetTick`, Rust `net_tick`) und `onNetChange` für Tests.
Neue Tests: TS 4 (`netchange.test.ts`), Go 4 (`netchange_test.go`), Rust 5 (`tests/netchange.rs`):
die Regeln an der reinen Funktion (Reihenfolge, Flattern, Sperrzeit, 6 h Flattern, verlorene
Verbindungen); ein Knoten mit eingesetzter Liste und dauerhaftem Peer: gleiche Menge anders
sortiert ändert nichts (dieselbe Verbindung, dieselbe `seq`), ein Wechsel gibt genau
`record, reach, keep, punch`, eine neue Verbindung ersetzt die alte, `seq` steigt, ein zweiter
Wechsel in der Sperrzeit bleibt ohne Wirkung; der Weg zum neuen Hole Punching (offen aus 4f.6):
ein Knoten mit demselben Schlüssel braucht vorher die 3 Aufrufe von `node.nat.punch` pro Minute
beim Ziel auf, der erste Versuch scheitert mit 429 und wartet 30 min, nach dem Wechsel puncht
der Manager sofort wieder; ein Manager in `backoff` wählt nach dem Wechsel sofort und meldet
`idle`, mDNS fragt wieder.

Befunde: (1) Der Go-Port fand vier Fehler in TS, behoben in allen drei Sprachen: Endete die alte
Verbindung, während der Neuaufbau eines dauerhaften Peers lief, und scheiterte der, blieb der
Peer ohne Verbindung; ein Aufruf der Erreichbarkeit während einer laufenden Prüfung ging
verloren; Peers blieben in `backoff` gemeldet; mDNS fragte erst nach 10 min wieder. (2) Rust
liest die Schnittstellen ohne eigenes Paket: als die Quelladressen, die das System für das
LAN (mDNS-Gruppe) und das Internet über IPv4 und IPv6 wählt (UDP „connect“, es geht nichts
hinaus), wie `local_ips` für mDNS. Das erfasst neues WLAN, neue IP, Netz weg und VPN, aber
nicht jede Schnittstelle wie TS (`os.networkInterfaces`) und Go (`net.InterfaceAddrs`). Gleich
wäre es nur mit einem Paket (etwa `if-addrs` oder `netdev`), das A.3 nicht nennt. Offen,
Entscheidung des Nutzers (OF8). (3) Mit temporären IPv6-Adressen (Privacy Extensions) wechselt
die Menge etwa täglich; das ist ein Neuaufbau am Tag und erwünscht, die Sperrzeit fängt
schnelleres Wechseln ab. (4) Der eigene Record behält bis zur neuen Prüfung der Erreichbarkeit
die bisher angekündigten Adressen; erst die Prüfung und die Relays ändern sie. (5) Die Prüfung
der Erreichbarkeit lässt sich ohne 3 Helfer nicht beobachten; die Tests prüfen, dass sie
angestoßen wird. (6) Go: `node.nat.punch` fragt vor der Grenze von 3 Aufrufen pro Minute bis zu
3 Peers nach der beobachteten Adresse (`refreshObserved`, bis 2 s); TS prüft die Grenze zuerst.
Ein Aufruf, der 429 bekommt, erzeugt in Go also trotzdem Verkehr. Offen, klein. (7) Rust:
Verbindungen kommen über einen Haken in `manager_add` zur Beobachtung, weil eine per Hole
Punching entstandene Verbindung dort `adopt` nicht durchläuft; TS und Go geben sie in `adopt`
und beim Annehmen weiter. Rust ruft `manager_net_changed` vor dem Wecken der Relays, weil ein
geweckter Relay-Lauf sonst parallel auf eine Wartezeit treffen kann, die gleich gelöscht wird.
(8) Ruft die Anwendung `nodeHolePunch` selbst auf, bleibt das wie in 4f.6 unabgestimmt. (9) Jeder
Knoten liest jetzt auch in Tests alle 30 s die echten Schnittstellen; alle Läufe blieben grün.
(10) Siehe CI13: Wartezeiten nehmen jetzt eine monotone Uhr, auch die Sperrzeit des
Netzwechsels.

Erledigt 4f.8 (2026-12-23, die Regeln daraus stehen seit 0.120 in der SPEC): Abnahme des Verbindungsmanagers in Docker. Die Testumgebung ist aufgeteilt:
`interop/nat-world.ts` (Netze, NAT, Treiber), `interop/nat-find.ts` (die Szenarien aus 4f.8),
`interop/nat-net.ts` (die 21 bisherigen und der Ablauf). Jedes Szenario hat eigene Namespaces,
deshalb laufen acht zugleich: `node interop/docker-nat.ts` prüft 46 Szenarien in gut 2 min,
dazu kommt der Bau. `only "<text>|<text>"` wählt aus, `jobs <n>` setzt die Zahl zugleich,
`idle [min]` misst den Leerlauf für sich (rund 11 min). Die Treiber `nattest` nehmen `watch`,
`find <peer-id>`, `conns`, `echo` und `status` entgegen und schreiben jeden Zustand mit seiner
Zeit. Ergebnis: alle 46 grün, zweimal nacheinander mit acht zugleich, dazu die drei zum Leerlauf.

| Szenario | Paare | Ergebnis |
|---|---|---|
| (1) Finden per `$lookup`, eim | alle 9 | über das Relay verbunden, dann ohne Zutun direkt; die Verbindung über das Relay ist 6–18 ms danach zu (unter Last bis 83 ms) |
| (2) `sym` | go→rust, rust→ts, ts→go | bleibt `relayed`, `echo` geht vor, während und nach dem Hole Punching; 3 Versuche in 15 s, danach 0 Byte zum NAT von B |
| (3) `keep`, Relay und Helfer 6 s weg, `sym` | go→rust, rust→ts, ts→go | beide warten in `backoff`; B, H1 und H2 sind 0 bis 11 s nach dem Neustart wieder verbunden (Wartezeit je nach Zufall), A und B wieder reserviert; `echo` geht |
| (3) dasselbe mit `eim` | go→rust | die direkte Verbindung zu B überlebt den Neustart des Relays; Helfer und Reservierungen wie oben |
| (4) LAN mit `"mdns": true` | go→rust, rust→ts, ts→go | direkt über die LAN-Adresse, nie über das Relay; je Seite 1 mDNS-Paket |
| (4) LAN ohne den Schlüssel | go→rust, rust→ts, ts→go | 0 UDP-Pakete im Namespace; über das Relay, dann direkt über die LAN-Adresse |
| (5) Neue IP von A | go→rust, rust→ts, ts→go | bemerkt nach 59 s, H1 sofort danach wieder da, R nach 66–77 s, B nach 83–84 s samt Reservierung; Ende `direct` bei Rust→TS und TS→Go, `relayed` bei Go→Rust (Befund 10) |
| (6) Leerlauf, 10 min | go→rust, rust→ts, ts→go | je gehaltene Verbindung 0 Datenpakete, nur TCP-Keepalive (40–80 Pakete, 2–4 KB); kein Zustandswechsel, danach geht `echo` überall. Zum Relay zusätzlich `$ping` wegen der offenen Reservierung: 38–48 Datenpakete, 8–11 KB (Befund 8) |
| Bisherige aus 4b.6 bis 4b.6c | 21 | unverändert grün |

Zeiten ab dem Aufruf in ms, ein Szenario zur Zeit, Median aus 3 Läufen (kleinster bis größter);
alle Netze liegen in einem Container, also ohne Laufzeit im Netz (Vorschlag für SPEC A.5):

| A → B | bis `relayed` | bis `direct` |
|---|---|---|
| Go → Go | 6 (5–6) | 12 (11–13) |
| Go → Rust | 69 (65–70) | 101 (92–102) |
| Go → TS | 52 (47–63) | 115 (114–123) |
| Rust → Go | 120 (119–130) | 138 (133–147) |
| Rust → Rust | 175 (167–191) | 212 (202–229) |
| Rust → TS | 181 (166–299) | 254 (234–387) |
| TS → Go | 44 (42–58) | 102 (95–112) |
| TS → Rust | 97 (96–114) | 166 (163–189) |
| TS → TS | 103 (97–125) | 218 (196–260) |
| LAN mit mDNS: Go → Rust | – | 16 (15–30) |
| LAN mit mDNS: Rust → TS | – | 90 (84–101) |
| LAN mit mDNS: TS → Go | – | 50 (44–56) |
| LAN ohne mDNS: Go → Rust | – | 94 (88–213) |
| LAN ohne mDNS: Rust → TS | – | 235 (221–314) |
| LAN ohne mDNS: TS → Go | – | 112 (94–262) |

Rust ist in den Treibern ein Debug-Build; die Zeiten vergleichen die Wege, nicht die Sprachen.
Gemessen mit dem endgültigen Stand, 45 von 45 grün, während andere Arbeitskopien bauten. Bei
stärkerer Last waren es im Median bis zu sechsmal längere Zeiten (`direct` höchstens 1,3 s).
Für A.5 bei Gelegenheit auf einem ganz ruhigen Rechner wiederholen:
`node interop/docker-nat.ts only "find eim|LAN" jobs 1`.

Befunde, behoben in TS, Go und Rust mit Tests: (1) **Keine Verbindung nach dem Rennen**: Wählt A
mehrere Adressen zugleich, behält es eine und schließt die übrigen wortlos. B bevorzugte nach
5.2 die jüngste und baute die ab, die A behielt; dann blieb keine (Rust → TS im LAN). Jetzt
zählt eine angenommene Verbindung erst ab der ersten Nachricht ihres Initiators, und dieser
schickt über die behaltene sofort einen leeren `PAD` (6.1). Bisher ging mit einem Manifest im
Cache gar nichts hinaus (VM21). (2) **Probe-Verbindungen verdrängten echte**: Die Probe von TS
(X2) kam beim Relay als zweite Verbindung an, das Relay baute die alte samt Reservierung ab.
Neu ist Bit 2 von `features` im HELLO_I („stellt nur eine Frage“): Eine solche Verbindung
konkurriert nie und wird nie bevorzugt. (3) **Eine tote direkte Verbindung schlug jede neue**:
Nach dem Netzwechsel von A kannte B noch die alte direkte und lehnte jede neue über das Relay
ab, bis das TCP-Keepalive sie nach rund 100 s beendete. Jetzt ersetzt eine mehr als 20 s jüngere
Verbindung die ältere, gleich über welchen Weg und von wem; zugleich gewählte liegen höchstens
15 s auseinander (Frist des Aufbaus). (4) **Wählen ohne Pause**: Schloss die Gegenseite die
Verbindung eines dauerhaften Peers als doppelt, wählte der Manager sofort wieder, etwa zehnmal
pro Sekunde. Sofort geht es jetzt nur noch nach Grund 0 (Ende des anderen Knotens), sonst nach
1 s ±20 %. (5) **30 min Wartezeit zu Unrecht**: Hole Punching galt als gescheitert, wenn die
Relay-Verbindung währenddessen abgebaut wurde. (6) In Go und Rust ging eine per Hole Punching
entstandene Verbindung an `adopt` vorbei und zählte nicht als eigene (VM17; vgl. 4f.7, Befund 7).
In TS wartete der Gewinner des Hole Punching bis zu 200 ms unnötig. (7) **Verkehr im Leerlauf**:
Kennt eine Gegenstelle einen Root nicht (`$revocations` antwortet `null`, 8.8), zählte das nicht
als Abfrage, und der Knoten fragte über jede Verbindung jede Minute wieder: 40 Pakete in 10 min
je Verbindung. Jetzt fragt er dieselbe Verbindung erst nach dem Intervall (15 min) wieder, eine
andere weiterhin sofort. Diese eine Abfrage je 15 min bleibt, wie 8.8 es verlangt; die Messung
über 10 min enthält sie nicht. (7a) Nur Go: Der leere `PAD` aus (1) ging hinaus, bevor die
Verbindung im eigenen Pool stand. War B schneller, baute es die über das Relay schon ab, und A
hatte kurz keine (`punching`, `closing`, `direct` statt `punching`, `direct`).

Befunde, offen: (8) Im Leerlauf ist nur die Verbindung zum Relay nicht still. Die Reservierung
ist ein offener Aufruf, und nach 5 löst nur `node.conn.hold` keinen `$ping` aus. Vorschlag für
4f.9: Auch `node.relay.reserve` ausnehmen; ein totes Relay bemerkt das TCP-Keepalive, ein
hängendes erst der nächste Aufruf. (9) Nach einem Netzwechsel dauert es rund 83 s, bis B wieder
da ist: Bemerkt wird er nach 30 bis 60 s (zweimal lesen), und die alten Verbindungen enden erst
mit dem Keepalive. Vorschlag: Verbindungen, deren eigene Adresse es nicht mehr gibt, beim Wechsel
sofort schließen. (10) Lauschen A und B beide mit Hole Punching vom eigenen Port (Go und Rust),
bleibt B nach dem Wechsel beim Relay: Der Router hält den Port noch rund 2 min für die alte
Adresse und gibt der neuen einen anderen, der erste Versuch scheitert, der nächste kommt nach
30 min. Das Szenario lässt `relayed` für dieses Paar zu. Vorschlag: nach einem Netzwechsel einmal
nach 3 min wiederholen. (11) mDNS und `$lookup` laufen um die Wette. Kennt der Knoten noch keine
direkte Adresse, startet der Weg über das Relay sofort (VM5); antwortet mDNS unter Last später,
gewinnt das Relay, und die Verbindung wird erst durch Hole Punching direkt, auch dann über die
LAN-Adresse (1 von 12 Läufen mit voller Last). Diese drei Szenarien laufen deshalb allein.
Vorschlag: mit `mdns.ask` den ersten Weg über ein Relay erst nach 100 ms starten. (12) Go fragt
per mDNS von einem eigenen Port statt von 5353; die SPEC erlaubt das. (13)
`interop/docker-ws.ts` teilt das Volume mit den Rust-Builds aller Arbeitskopien und kann den
Stand einer anderen nehmen; `docker-nat.ts` legt den Treiber jetzt nach dem Hash seiner Quellen
ab. (14) `alligator node call --as` nutzt den Schlüssel eines Knotens, der vielleicht läuft, und
kann dessen Verbindung verdrängen; Bit 2 aus Befund 2 würde das verhindern. (15) **Falsches
403 unter Last**: Ein `echo` an einen Rust-Knoten bekam einmal 403 statt der Antwort. Die Auswertung der Rechte
dauert dort sonst höchstens 1 ms; mit gedrosselter CPU waren es in einem Lauf 85 ms, also über
der Grenze von 5 ms (9.2). Die eine Wiederholung rettete ihn. Reißt auch sie die Grenze, ist das
Ergebnis genau dieses 403; bei dem Fehlschlag selbst war der Grund nicht protokolliert. Die
Testumgebung setzt jetzt wie die übrigen Tests `datalogTimeMs` auf 1000. Für 4f.9 zu überlegen:
nach der zweiten Überschreitung ein eigener Fehler statt 403, damit der Aufrufer es noch einmal
versuchen kann. (16) **Ungeklärt**, je einmal gesehen: (a) TS → TS wurde auf überlastetem
Rechner nicht `relayed`, zwei Verbindungsversuche von A waren in `backoff`. Mehr als 100
Wiederholungen unter Last, auch mit nur einem Kern, zeigten es nicht wieder. Das Szenario wartet
jetzt, bis A und B mit dem Relay verbunden sind, und meldet den Grund, wenn das Finden scheitert.
(b) Ein `echo` von TS an TS schlug nach `direct` fehl, vielleicht wegen (15). (c) Ein Go-Test aus
Pool, `keep`, Hole Punching, `$goaway` und Netzwechsel scheiterte; sein Name ging verloren. 66
weitere Läufe dieser Gruppe und 900 von `TestPoolSimultaneousDial` waren grün.

In der SPEC seit 0.120: 4 (`features`, Bit 2, nur im HELLO_I), 5.2 (erste Nachricht; mehr als
20 s jünger; Fragen konkurrieren nicht), 6.1 (leerer `PAD` als erste Nachricht über eine eigene
Verbindung, erst wenn sie im eigenen Pool steht), 8.8 (`null` gilt je Verbindung für das
Intervall), 13.1 (dauerhafte Peers: 1 s ±20 % außer nach Grund 0), 13.4 (Probe mit Bit 2; kein
Fehlschlag, wenn die Relay-Verbindung wegfällt), A.5 (Zeiten und Leerlauf). Offen ist die
Entscheidung zu den Befunden 8 bis 11 und 15 (OF9).

Nicht geprüft: echtes Internet und echte Router (nur `iptables`), QUIC und WebSocket hinter NAT,
der Netzwechsel ohne vorherige Adresse (Kabel ab, später neues Netz), mehr als zwei Knoten im
selben LAN.

Erledigt 4f.9 (2026-12-23, SPEC 0.111): Verbindungsmanager in der SPEC. Verglichen wurde jede
Aussage mit dem Code in TS, Go und Rust; maßgeblich war der Code. Neu geschrieben sind 5.2, der
Teil `$goaway` in 6.6 und in 13.1 Funktionen, Ablauf, Quellen, Wettlauf und Zustände; nachgezogen
2, 5, 6.4, 7.1, 9.2, 11.4, 13.2 bis 13.5, A.2, A.5 und die Anhänge B und C. 14.2 stimmte schon.
Konfig-Vektoren 152 → 164 Fälle (leere Objekte und `null` bei `mdns` und `connect`, 16 dauerhafte
Peers, Groß- und Kleinschreibung derselben Peer-ID, Ränder von `dials` und `holds`), Vektoren der
Lastverteilung mit `421` (7 Abläufe für Ausfälle, 40 Antworten zum Wiederholen).

Im Code behoben, je in TS, Go und Rust mit Test: (1) Befund 8 aus 4f.5: Mit `"connect": false`
nahm ein Versuch keinen Platz unter `limits.dials`. Suche und Platz sind jetzt getrennt (`DialHow`
bzw. `dialHow` mit `search` und `slot`). Nur das Wählen eines Relays für einen Weg darüber nimmt
keinen Platz: Der Versuch hat schon einen, und mit `dials` 1 wartete er sonst auf sich selbst.
(2) Endete der Testaufruf eines pausierten Anbieters (13.5) mit `421`, durch Abbruch oder war er
ein `notify`, blieb der Anbieter für immer pausiert. Jetzt ist der nächste Aufruf der
Testaufruf (`endProbe`, `EndProbe`, `end_probe`; in Rust auch, wenn das Future verworfen wird).
(3) `admin.config.get` nannte `nat`, `portMapping` und `relay` nicht, obwohl 11.4 es verlangt.
(4) Nur TS: `node.nat.punch` wurde auch ohne TCP-Adresse zum Lauschen angeboten.

Befunde: (1) Grund 3 (Grenze) verstehen alle, aber keine Sprache sendet ihn: Über
`connectionsPerPeer` schließt der Knoten nach dem HELLO ohne Nachricht. Ein dauerhafter Peer
wählt darum nach 1 s ±20 % neu statt mit wachsender Wartezeit. Offen. (2) VM16 ist nur zum Teil
umgesetzt: `nodeCall` wiederholt nur nach `421`, nicht nach `502` bei idempotenten Methoden oder
wenn der `CALL` nie hinausging. Die SPEC beschreibt den Stand des Codes. (3) Aus VM13 fehlt der
Verteiler, der seine Verbindungen vom Manager bekommt (`nodeBalancer`), in allen drei Sprachen;
offen. (4) `CALL`s, die bis zur Zulassung zurückgestellt sind, zählen beim Abbau nicht als offen;
schließt die Verbindung in diesem Augenblick, enden sie mit `502`. Schmales Fenster, offen.
(5) Wählt die Anwendung ein Relay selbst mit `nodeConnect`, während alle Plätze unter
`limits.dials` von Wegen über eben dieses Relay belegt sind, warten beide bis zur Frist von 15 s.
Selten, offen. (6) Ruft die Anwendung `nodeHolePunch` selbst auf (4f.6, 4f.7), soll sie
`connect.punch` ausschalten; so steht es jetzt in 13.4. (7) 13.2 nannte falsche frühere Namen der
Methoden (`node.nat.*` statt `nat.*`, siehe N1); berichtigt. (8) Die Übersetzungen der SPEC
standen noch auf 0.102; erledigt 2026-12-23: en, fr, it und es sind auf dem Stand 0.111.

### Entschiedene Fragen

Beantwortet am 2026-12-22 (Wunsch: „Offene Fragen jetzt beantworten“), nach dem Vorschlag;
VM-F6 und VM-F8 nach Rückfrage des Nutzers neu entschieden. Die Festlegungen oben sind
angepasst.

| Nr. | Frage | Entscheidung |
|---|---|---|
| VM-F1 | `$goaway` auf ID 7, Code `421`? | **Ja, beides; beim Zusammenführen ID 2^20 statt 7** (7 ist `$invite`, 2^20 bis 2^21 − 1 gehören seit 4c dem Protokoll, PLANUNG 73). `$goaway` muss auch ohne Knoten wirken (Pool, Befehl `alligator`, Verteiler), darum eine Protokoll-Methode mit fester ID und nicht `node.conn.goaway`. ID 7 ist damit die letzte reservierte; weitere Protokoll-Methoden bräuchten später einen eigenen Bereich (offen bis zum Bedarf). `421` nach dem Vorbild von HTTP („Misdirected Request“, nicht ausgeführt, woanders wiederholen). |
| VM-F2 | ID für `node.conn.hold` | **82** beim Zusammenführen (PLANUNG 73; 66–81 haben die Einladungen); vorher vorgeschlagen 66, weil 4f in der Reihenfolge der Phasen vor 4c und 4d kommt. Die Planung der DHT schlägt ebenfalls 66–68 vor (ihr DQ1) und vergibt in der Reihenfolge der Phasen neu, also ab 67. Die Hauptsitzung bestätigt beim Zusammenführen. |
| VM-F3 | Hold ohne `$ping`? | **Ja, ohne `$ping`.** 0 Byte im Leerlauf ist ein Grundsatz (5). Ein toter Rechner fällt über das TCP-Keepalive binnen etwa 60 s auf, ein totes Relay über die äußere Verbindung. Ein hängendes Programm bemerkt der nächste echte Aufruf, weil dann `$ping` nach 5 (Ebene 3) greift. Wer mehr braucht, ruft selbst etwas auf. |
| VM-F4 | Reihenfolge der Familien | **Wie RFC 8305**: innerhalb einer Klasse IPv6 zuerst, dann abwechselnd IPv4 und IPv6. Passt zu 4b.6c: Dort ist IPv6 oft ohne NAT, nur hinter einer Firewall; es gewinnt ohnehin der erste vollständige Handshake, gleich welche Familie (J7). |
| VM-F5 | Wartezeiten einstellbar? | **Nein, Konstanten** (1 s bis 5 min; Relay 10 s bis 5 min; je ±20 %). Sie schützen das Netz, nicht den einzelnen Knoten; Tests setzen Uhr und Zufall ein (VM20). |
| VM-F6 | Symmetrisches NAT erkennen? | **Nein** (2026-12-22). Der Nutzen ist klein (ein gescheiterter Versuch kostet wenige KB im Hintergrund, das Relay läuft weiter), ein Fehlalarm teuer (der Knoten bliebe für immer beim Relay), Hole Punching über IPv6 gelingt oft trotz symmetrischem NAT bei IPv4 (J8), ob es klappt, hängt von beiden Seiten ab, und Messen bräuchte eigene Proben vom selben Port. Stattdessen lernt der Manager aus den Fehlschlägen: Wartezeit je Peer 30 min, verdoppelt bis 24 h, zurück nach Netzwechsel oder Erfolg (VM7). |
| VM-F7 | Namen der API | **Beides wie beim Wählen**: freie Funktionen `nodeConnect`/`nodeCall` (Go `NodeConnect`/`NodeCall`, Rust `node_connect`/`node_call`) und in TS zusätzlich `n.connect`/`n.call` am laufenden Knoten, wie `nodeDial` und `n.dial`. |
| VM-F8 | mDNS-Suche als Standard? | **Nein, mDNS ganz aus als Standard** (Wunsch 2026-12-22, ersetzt die erste Antwort „Ja“): weder antworten noch fragen, bis `mdns` es einschaltet; ein Schalter für beides wie bei `nat`, sparsames Fragen und aus in Metadaten-Stufe 2 (VM22). 14.2 bekommt „mDNS aus“ in die Liste der Voreinstellungen. |
| VM-F9 | Frist für den Aufbau | **15 s Standard, je Aufruf änderbar**: `nodeConnect` und `nodeCall` bekommen die Option `timeoutMs` (Go `Timeout`, Rust `timeout`), auch länger; nicht in `node.json`. |

Dazu aus den anderen Sitzungen übernommen:
- **Befund 4b.6d ist schon behoben** (Zweig `go-relay-close`): In Go blockierten die
  Handler des Relays beim Halbschluss; die Relay-Verbindung endet nach dem Hole Punching jetzt
  sofort. `$goaway` (VM11) bleibt trotzdem sinnvoll; die Prüfung in 4f.1 dient als
  Regressionstest.
- **Befund 4b.6c (offen)**: Ein Wählender, der nach dem Handshake 10 s nichts sendet, wird im
  geschlossenen Modus getrennt, weil der Annehmende `$token` erst nach der ersten Nachricht
  holen darf. Neu **VM21**: Der Manager ruft direkt nach jedem eigenen Handshake `$manifest`
  auf (er braucht das Manifest ohnehin für VM7 und die Lastverteilung); so sendet er sofort.
  Die allgemeine Lösung im Protokoll (leere Nachricht nach dem Handshake) entscheidet die
  Hauptsitzung.
- **Gruppen und Zonen (4e.6, GZ12)**: Neue Verbindungen sollen Tokens und Rechte mitbringen.
  Der Manager wählt wie `nodeDial` mit den eigenen Tokens aus `held/` (VM1); mehr braucht er
  nicht.

## 72. WebSocket-Transport

Auftrag: WebSocket-Transport im Detail planen (2026-12-21). Bisher steht er nur als Absicht
in SPEC A.1/A.2 (Phase 5: „für reine Browser-Apps ohne Tauri, auch als Tarnung über TLS auf
Port 443“), in SPEC 3 (Nachrichten-Transporte: eine Noise-Nachricht pro Transport-Nachricht,
ohne Längenpräfix), in SPEC 4 (Lebendigkeit: „WebSocket mit Ping/Pong“), in SPEC 5.3
(Tarnung) und als Beispiel `/dns/relay.example.net/tcp/443/tls/ws` in SPEC 2. Entscheidungen
des Nutzers: **keine doppelte Verschlüsselung** (Noise schützt ohnehin; TLS unter WebSocket
nur, wo es nötig ist) und **keine Schlüssel von Root-Dateien im Browser**.

**Ist-Stand im Code** (geprüft 2026-12-21):

- TS: `SecureConn` hält ein `Socket` aus `node:net` und einen `FrameReader` mit 2-Byte-Längen
  (`transport.ts`); `send` schreibt `encodeFrame(…)` direkt auf den Socket. `connect` kennt
  `Address` (TCP oder Pfad) und `Opener` (beliebiger Byte-Stream, z. B. Relay). `dialTarget`
  in `multiaddr.ts` liefert nur `tcp`, `tcp4`, `tcp6` und `unix`; `MA` kennt die Codes aus
  SPEC 2, nicht `ws`, `tls` oder `http-path`. `run.ts` lauscht über `node:net`-Server je
  `listen`-Eintrag (nur `…/tcp/<port>`, SPEC 11.4). Mehrere Module (`transport.ts`,
  `run.ts`, `local.ts`, `mdns.ts`, …) importieren `node:`-Module; eine Browser-Fassung
  gibt es nicht.
- Go: `SecureConn.Conn` ist ein `net.Conn`, `WriteFrame`/`ReadFrame` setzen das
  Längenpräfix (`transport.go`); `Initiate`/`Accept` nehmen jedes `net.Conn`.
- Rust: `SecureConn.stream` ist `Box<dyn AsyncRead + AsyncWrite>` (LT9), das Längenpräfix
  steckt in `transport.rs`; eigener HTTP/1.1-Client in `http.rs` (nur `http://`, „bis TLS in
  Phase 5“, SPEC A.3 pkarr).
- Alle drei Transporte sind **Byte-Ströme**. Ein WebSocket ist ein Nachrichten-Transport;
  ihn als Byte-Strom mit Längenpräfix in WebSocket-Nachrichten zu verpacken, widerspräche
  SPEC 3. Darum kommt zuerst ein Adapter, der einen Nachrichten-Transport intern als
  Byte-Strom zeigt (WS.1, Befund WSB1).

### Ziele

1. **Browser-Apps** (ohne Tauri) sprechen direkt mit Alligator-Knoten: als Initiator, mit
   eigener Peer-ID, Tokens und denselben Aufrufen wie jeder andere Client.
2. **Durch Netze, die nur HTTP(S) durchlassen**: Firmen-Proxys, Hotel- und Gäste-WLANs,
   Firewalls mit nur Port 80/443 nach außen. Dort hilft `/tls/ws` auf Port 443.
3. **Tarnung** (SPEC 5.3): Über TLS auf Port 443 sieht die Verbindung aus wie HTTPS; die
   Handshake-Größen von Noise sind dann nicht mehr sichtbar.
4. **Hinter einem Reverse Proxy** (nginx, Caddy, Traefik) auf derselben Domain wie eine
   Webseite, mit eigenem Pfad.
5. **Keine doppelte Verschlüsselung**: Noise IK bleibt die einzige Schicht, die Vertraulichkeit,
   Integrität und Identität sichert. TLS ist nur Verpackung, wo die Umgebung es verlangt.
6. **Keine neue Angriffsfläche vor Noise**: Das HTTP-Upgrade ist klein, streng begrenzt und
   zählt in die bestehenden Grenzen (SPEC 9.2).

Nicht Ziel: Browser als Responder (Browser können nicht lauschen), WebSocket über HTTP/2
(RFC 8441) oder HTTP/3 (RFC 9220), Kompression, ein Admin-Werkzeug mit Root-Schlüsseln im
Browser (R8 bleibt: signiert wird in App oder Befehl).

### Wann TLS (`/tls/ws`) nötig ist und wann nicht

Noise IK authentisiert den Responder über seine Peer-ID und verschlüsselt alles ab der
ersten Nachricht (im Profil `pq` hybrid). TLS darunter fügt für Vertraulichkeit und
Identität **nichts** hinzu; ein TLS-Zertifikat beweist nur den Besitz eines DNS-Namens,
nicht den einer Peer-ID. TLS ist trotzdem nötig, wenn:

| Fall | Warum TLS | Form |
|---|---|---|
| Browser-Seite über `https://` | Browser sperren `ws://` von HTTPS-Seiten (Mixed Content). Ausnahme: Ziele auf Loopback (`localhost`, `127.0.0.1`, `[::1]`) gelten als vertrauenswürdig und gehen auch mit `ws://`. | `/dns/<name>/tcp/443/tls/ws` |
| Nur Port 443 mit TLS kommt durch | Firewalls und Proxys, die nur TLS auf 443 (oder `CONNECT` nur zu 443) erlauben; transparente HTTP-Proxys auf Port 80, die das Upgrade brechen | `/tls/ws` auf 443 |
| TLS-prüfender Firmen-Proxy | Er lässt nur echtes TLS mit HTTP darin durch und bricht es mit eigener CA auf. Noise bleibt Ende-zu-Ende; der Proxy sieht nur Chiffrat. Der Client muss dafür dem Zertifikatsspeicher des Systems vertrauen (WS16). | `/tls/ws` |
| Tarnung | ohne TLS sind Upgrade und Noise-Größen sichtbar | `/tls/ws` auf 443 |

**Ohne TLS** (`/ws`) genügt es: Browser-Seiten über `http://` (z. B. im LAN), Browser-Seiten
mit Ziel auf Loopback, native Clients in Netzen, die WebSocket auf beliebigen Ports
durchlassen, und der Weg vom Reverse Proxy zum Knoten (der Proxy beendet TLS, dahinter
`ws://127.0.0.1:<port>`). Ein Knoten SOLL `/tls/ws` darum meist **nicht selbst** anbieten,
sondern hinter einem Reverse Proxy, der ohnehin das Zertifikat der Domain verwaltet.

**Doppelte Verschlüsselung bei `/tls/ws`** (bewusst in Kauf genommen, Nachfrage des Nutzers
2026-12-22): Bei `/ws` verschlüsselt nur Noise; WebSocket selbst verschlüsselt nichts, die
Maskierung vom Client zum Server ist keine Verschlüsselung (WS7). Bei `/tls/ws` (`wss`)
liegt TLS außen und Noise innen. Das lässt sich in den Fällen der Tabelle oben nicht
vermeiden: Browser kennen keine TLS-Variante ohne Verschlüsselung (auch TLS 1.3 nicht), und
Netze mit nur Port 443 sowie die Tarnung verlangen echtes TLS. Noise bleibt trotzdem
darunter, weil

- TLS nur den Besitz eines DNS-Namens beweist, nicht die Peer-ID; die prüft allein Noise IK;
- TLS oft am Reverse Proxy endet: ohne Noise läge der Inhalt dort im Klartext, mit Noise
  sieht der Proxy nur Chiffrat (Ende-zu-Ende bis zum Knoten);
- Handshake, HELLO, Tokens, Zulassung und Grenzen so auf allen Transporten gleich bleiben.

Kosten: Hinter einem Reverse Proxy ist es nur auf der Strecke Client → Proxy doppelt, dahinter
läuft `/ws` mit Noise allein. Die Rechenzeit ist gering (AES-GCM rechnet die CPU in
Hardware), dazu etwa 22 Byte je TLS-Record und der TLS-Handshake beim Aufbau; gemessen in
WS.9. Dasselbe gilt später für WebTransport, weil QUIC TLS immer vorschreibt (F10).

### Festlegungen WS1–WS21

| Nr | Punkt | Festlegung |
|---|---|---|
| WS1 | Rolle | WebSocket ist ein weiterer Transport neben TCP, lokalem Transport und Relay, für alle drei Knoten (lauschen und wählen) und für Browser (nur wählen). Handshake (SPEC 4), HELLO, Frames, Aufrufe, Zulassung und Grenzen bleiben unverändert. |
| WS2 | Multiaddr-Codes | Neu in der Teilmenge aus SPEC 2: `tls` (`0x01c0`, ohne Wert), `ws` (`0x01dd`, ohne Wert), `http-path` (`0x01e1`, Länge + Pfad). Codes aus der Multicodec-Tabelle (geprüft 2026-12-21: `ws` permanent, `tls` und `http-path` Entwurf). `wss` (`0x01de`, permanent) wird **binär abgelehnt**; im Text wird `/wss` als Kurzform gelesen und als `/tls/ws` geschrieben (wie Großbuchstaben bei `ip6`: eine Binärform, eine kanonische Textform). `sni` (`0x01c1`) zunächst nicht (F3). |
| WS3 | Wählbare Formen | `<ip4\|ip6\|dns\|dns4\|dns6>/tcp/<port>/ws`, dieselbe mit `/tls/ws`, jeweils optional gefolgt von `/http-path/<pfad>`, und jede dieser Formen gefolgt von `/alg-relay/<peer-id>` (Relay über WebSocket, wichtig für Browser zu Knoten hinter NAT). `tls` nur direkt vor `ws`; `http-path` nur direkt nach `ws`. Andere Kombinationen (z. B. `/tls` allein, `/unix/…/ws`) MÜSSEN abgelehnt werden. |
| WS4 | `http-path` | Binär: Pfad ohne führendes `/`, 1–256 Byte aus `A-Z a-z 0-9 - . _ ~ /`, kein `//`, kein `/` am Ende, keine Segmente `.` oder `..`. Text: dieselben Zeichen, jedes `/` als `%2F` (gelesen auch `%2f`, sonst kein Prozent-Escape). Beispiel `/dns/example.org/tcp/443/tls/ws/http-path/alligator%2Fv2` → URL `wss://example.org/alligator/v2`. Ohne `http-path` ist der Pfad `/`. Vektoren in `vectors/multiaddr.json`. |
| WS5 | URL aus Multiaddr | `ws://` bzw. `wss://`, Host aus `ip4` (dezimal), `ip6` (in eckigen Klammern) oder `dns*`; Port immer ausgeschrieben; Pfad aus WS4. `dns4`/`dns6` lösen wie bei TCP nur eine Familie auf (im Browser nicht durchsetzbar: dort wie `dns`). |
| WS6 | Rahmung | Eine Noise-Nachricht (Handshake wie Transport) = eine WebSocket-**Binärnachricht**, ohne Längenpräfix (SPEC 3). Höchstens 65535 Byte Nutzlast; leere Nachricht oder größere → Verbindungsfehler (wie Länge 0 bei TCP, 1.3). **Textnachrichten** → Verbindungsfehler. Senden immer in einem Frame (FIN gesetzt, Opcode 2); **Empfangen** setzt Fortsetzungs-Frames zusammen (Browser und Proxys dürfen teilen), bis höchstens 65535 Byte, sonst Verbindungsfehler. Kontroll-Frames (Ping, Pong, Close) zwischen Fortsetzungen sind erlaubt (RFC 6455). |
| WS7 | Maskierung | Client → Server maskiert mit zufälligem Schlüssel je Frame (RFC 6455, MUSS; Browser tun es selbst), Server → Client unmaskiert. Ein Server schließt bei unmaskiertem Frame, ein Client bei maskiertem. Reservierte Bits gesetzt oder unbekannter Opcode → Verbindungsfehler. |
| WS8 | Keine Erweiterungen, kein Subprotokoll | Der Client bietet weder `Sec-WebSocket-Extensions` noch `Sec-WebSocket-Protocol` an; der Server antwortet ohne beide und ignoriert angebotene. Kompression (`permessage-deflate`) bringt auf Chiffrat nichts und würde Größen verändern (SPEC 5.3). Ein Subprotokoll-Name würde ohne TLS das Protokoll benennen und schützt nichts; zur Trennung dient der Pfad. |
| WS9 | HTTP-Upgrade (Server) | Genau eine Anfrage pro TCP-Verbindung: `GET`, `HTTP/1.1`, `Host` vorhanden, `Upgrade: websocket`, `Connection` enthält `upgrade`, `Sec-WebSocket-Version: 13`, `Sec-WebSocket-Key` = 16 Byte in Base64, kein Body. Kopf höchstens 8 KB und 64 Zeilen. Antwort `101` mit `Sec-WebSocket-Accept` (Base64 von SHA-1 aus Key + GUID). Sonst eine kurze Antwort ohne Hinweis auf Alligator und schließen: falscher Pfad oder kein Upgrade `404`, Origin abgelehnt `403`, sonst kaputt `400`. Kein Keep-Alive, kein Pipelining, keine weiteren Anfragen. |
| WS10 | Zeiten und Grenzen | Das Upgrade zählt in die **Dauer des Handshakes** (10 s ab TCP-Annahme) und in die Grenzen aus SPEC 9.2 (gleichzeitige Handshakes, neue Handshakes pro IP, Verbindungen pro IP). Gescheiterter Noise-Handshake: wie bisher still schließen nach 0–1 s (M9), ohne Close-Frame (der Browser sieht Code 1006). Grenzen sind dieselben Schlüssel in `limits`; keine eigenen für WebSocket. |
| WS11 | Origin | Native Clients senden keinen `Origin`. Browser senden ihn immer. Der Knoten nimmt Anfragen **ohne** `Origin` immer an und Anfragen **mit** `Origin` nur, wenn er in `ws.origins` steht (genaue Übereinstimmung von Schema, Host und Port, z. B. `https://app.example.org`); `"*"` erlaubt alle. Standard `[]`: kein Browser. Begründung: Origin ist hier kein Zugangsschutz (es gibt keine Cookies, Noise und Tokens entscheiden), aber er verhindert, dass beliebige Webseiten die Browser ihrer Besucher auf einen Knoten (auch im LAN) lenken und so Handshakes, Grenzen pro IP und Logs belasten. |
| WS12 | Lebendigkeit (SPEC 4, Ebene 1) | Auf dem TCP darunter Keepalive wie bei TCP (LB1), wo der Knoten den Socket hält. Dazu **WebSocket-Ping**: Hat eine Seite 30 s nichts empfangen, sendet sie einen Ping (leer); kommt in weiteren 30 s nichts (Pong oder Daten), schließt sie: tot nach ≤ 60 s. Der Ping reicht durch Reverse Proxys bis zur Gegenseite (TCP-Keepalive nur bis zum Proxy) und hält die Leerlauf-Frist üblicher Proxys (nginx `proxy_read_timeout` 60 s) offen. Pings beantwortet jede Seite mit Pong (Nutzlast ≤ 125 Byte zurück); mehr als 10 Pings pro Sekunde → Verbindungsfehler. 0 Byte im Protokoll. Im Browser kann JavaScript keinen Ping senden: Der Browser beantwortet Pings des Knotens selbst und verlässt sich für eigene Aufrufe auf `$ping` (Ebene 3). |
| WS13 | Schließen | Sanftes Schließen (L22, SPEC 6.6): „Senderichtung schließen“ = Close-Frame (Code 1000) senden; danach nur noch empfangen, bis der Close-Frame der Gegenseite kommt (Frist 2 s wie bisher), dann TCP schließen. Ein empfangener Close-Frame wird mit Close beantwortet (Ende der Gegenrichtung). Hartes Schließen und Fehler: TCP ohne Close-Frame schließen. |
| WS14 | Gegendruck und Puffer | Native Seiten lesen wie bei TCP nur wenige Nachrichten voraus (SPEC 6.5, P6: TS 256 KB) und pausieren sonst den Socket. Der **Browser** kann das Lesen nicht anhalten (das `WebSocket`-API liefert jede Nachricht als Ereignis; `WebSocketStream` gibt es nur in Chromium): Dort begrenzt allein das Credit-System die Menge; eine Gegenseite, die mehr schickt als die Credits erlauben, verletzt das Protokoll (Verbindungsfehler, wie bisher). Beim Senden wartet der Browser, solange `bufferedAmount` über 256 KB liegt. |
| WS15 | Adressen hinter Proxys | Hinter einem Reverse Proxy sieht der Knoten nur dessen IP; ohne Ausgleich teilen sich alle Browser die Grenzen pro IP (16 Verbindungen). `ws.trustedProxies` (Liste von IPs bzw. Präfixen, Standard `[]`): Kommt die TCP-Verbindung von dort, gilt der **letzte** Eintrag aus `Forwarded: for=` bzw. `X-Forwarded-For` als Adresse des Clients (Grenzen, Audit-Log, `admin.peers`); sonst werden beide Köpfe ignoriert. `node.nat.observed` antwortet bei einer weitergereichten Adresse `null` (Port unbekannt), `node.nat.dialback` gilt nur für TCP-Adressen (wie bisher). |
| WS16 | TLS beim Wählen | Native Clients prüfen das Zertifikat wie ein Browser gegen den **Zertifikatsspeicher des Systems** (damit auch Firmen-CAs gelten, siehe Tabelle oben), Name aus `dns*`; ALPN `http/1.1`. Die Prüfung lässt sich nicht abschalten (F2); ohne echtes Zertifikat gilt `/ws`. Mit `ip4`/`ip6` vor `/tls/ws` braucht der Server ein Zertifikat für die IP. |
| WS17 | TLS beim Lauschen | Optional, nicht der empfohlene Weg: `ws.tls = {"cert": "…", "key": "…"}` (PEM-Dateien relativ zu `node.json`, wie `seed`), nur für `listen`-Einträge mit `/tls/ws`. Neu laden beim Ändern der Dateien (Let's-Encrypt-Erneuerung) ohne Neustart. ALPN nur `http/1.1`, mindestens TLS 1.2. Empfohlen bleibt der Reverse Proxy (Beispiele für nginx und Caddy in der Doku). |
| WS18 | Konfiguration | `listen` nimmt zusätzlich `…/tcp/<port>/ws` und `…/tcp/<port>/tls/ws`, jeweils optional mit `/http-path/…` (dann nur dieser Pfad, sonst `404`; ohne `http-path` jeder Pfad, weil Proxys ihn oft umschreiben). Ein Port gehört genau einem Transport (kein Erkennen von `GET ` gegen Noise auf demselben Port; F4). Neuer Schlüssel `ws` (optional): `{"origins": [], "trustedProxies": [], "tls": null}`. `announce` nimmt alle wählbaren Formen aus WS3; hinter einem Proxy steht dort die öffentliche Adresse (`/dns/example.org/tcp/443/tls/ws/http-path/…`), in `listen` die innere (`/ip4/127.0.0.1/tcp/4101/ws`). Ohne `announce` kommen nur öffentliche `listen`-Adressen in den Record (wie bisher). In `admin.config.get`; in `.set` nur `listen` (wie bisher), `ws` erst nach Neustart. Konfig-Vektoren. |
| WS19 | Reihenfolge beim Wählen | Unverändert SPEC 2: Adressen in ihrer Reihenfolge (Happy Eyeballs), Relay-Adressen nach allen direkten. Native Clients wählen alle Formen, der Browser überspringt alles außer `/ws` und `/tls/ws` (und deren Relay-Formen); von einer `https://`-Seite auch `/ws`, außer zu Loopback. Wer `announce` schreibt, stellt TCP vor WebSocket. |
| WS20 | Browser-Identität und Schlüssel | Der Browser hält **nur seinen eigenen Peer-Schlüssel** (Seed, im Profil `pq` mit ML-KEM-Schlüssel) und Tokens, **nie** eine Root-Datei, einen Root-Schlüssel oder ein Passwort dafür. Der Seed entsteht im Browser (`crypto.getRandomValues`) und liegt standardmäßig nur im Speicher (Wegwerf-Identität pro Sitzung); braucht die App eine wiederkehrende Identität, liegt er in IndexedDB, verschlüsselt mit einem nicht exportierbaren AES-GCM-Schlüssel aus WebCrypto (F6). Tokens bekommt der Browser von außen: über eine Einladung (Phase 4c, `invite.redeem` über die WebSocket-Verbindung), von einem Backend der App oder von Hand; signiert wird in der App oder mit dem Befehl. Empfohlen: kurze Gültigkeit und Rechte nur für die App. Ein verlorener Browser wird über seine Peer-ID bzw. seine Tokens widerrufen (8.8). |
| WS21 | Browser-Bibliothek | Ein eigener Einstiegspunkt `js/src/browser.ts` mit genau dem, was ein Client braucht (Noise, HELLO, Frames, Aufrufe, CBOR, Multiaddr, WebSocket-Wählen); keine `node:`-Importe im Importgraphen (Test prüft das), kein `@biscuit-auth/biscuit-wasm` (der Client reicht Tokens nur als Bytes weiter), kein mDNS, kein pkarr, kein Lauschen. Ausgeliefert als `.js` durch reines Entfernen der Typen (SPEC A.1, ohne Bundler); Zufall über `crypto.getRandomValues`, Zeit über `performance.now()`. |

### Rahmung im Bild

```
TCP ─ [HTTP/1.1 GET … Upgrade: websocket] → [101 Switching Protocols]
    ─ WS-Binärnachricht: Noise-Handshake 1 (HELLO_I)       Client → Server, maskiert
    ─ WS-Binärnachricht: Noise-Handshake 2 (HELLO_R)       Server → Client
    ─ WS-Binärnachricht: Noise-Transport (Frames, PAD)     beide Richtungen
    ─ WS-Ping/Pong (nur bei 30 s Stille), Close am Ende
mit /tls/ws: dasselbe in TLS (ALPN http/1.1)
```

Zusatzkosten gegenüber TCP: einmalig das Upgrade (Anfrage etwa 200–400 Byte, Antwort etwa
130 Byte), je Nachricht 2–4 Byte Kopf statt 2 Byte Länge (Server → Client) bzw. 6–8 Byte
mit Maske (Client → Server), bei 65535 Byte 10 bzw. 14 Byte. Gemessen wird in WS.9.

### Bibliotheken

Keine der Kandidaten stand in SPEC Anhang A.3. Gebraucht wird nur eine kleine Teilmenge von
RFC 6455 (ein Opcode für Daten, keine Erweiterungen, kein Subprotokoll); das passt zur Linie
des Projekts (Multiaddr, mDNS, pkarr und CBOR selbst umgesetzt). **Entschieden (F1,
2026-12-22): eigene Umsetzung der Teilmenge in allen drei Sprachen** (je Sprache etwa
300–400 Zeilen für Upgrade, Rahmen, Maske, Ping und Close); in Go und TS kein neues Paket,
in Rust freigegeben `sha1` (WS.5) und `rustls` samt Zubehör (WS.7). Die übrigen
WebSocket-Bibliotheken bleiben nur als Rückfall genannt.

| Zweck | Go | Rust | TS (Node) | Browser |
|---|---|---|---|---|
| WebSocket | **eigen** über `net/http` (Server: `Hijack`; Client: eigene Anfrage auf `net.Conn`). Kandidaten, *Vorschlag, nicht in A.3*: `github.com/coder/websocket` (früher `nhooyr.io/websocket`), `github.com/gorilla/websocket`. `golang.org/x/net/websocket` nicht (eingeschränkt, die eigene Doku verweist auf andere Pakete). | **eigen** auf `tokio` (Upgrade über den vorhandenen HTTP-Code in `http.rs` erweitern). Kandidaten, *Vorschlag, nicht in A.3*: `tokio-tungstenite`/`tungstenite` (zieht `http`, `httparse`, `sha1`, `rand`, …), `fastwebsockets`. | **eigen** über `node:http` (Server: Ereignis `upgrade`, Client: `http.request` mit `Upgrade`, beide liefern den rohen Socket) und `node:net`. Der eingebaute `WebSocket` (Node ≥ 22, undici) kann nicht lauschen und hat beim Lesen keinen Gegendruck (WS14). Kandidat, *Vorschlag, nicht in A.3*: `ws`. | eingebautes `WebSocket` (`binaryType = "arraybuffer"`), keine Bibliothek |
| SHA-1 und Base64 (nur `Sec-WebSocket-Accept`) | `crypto/sha1`, `encoding/base64` (Standardbibliothek) | **`sha1`** (freigegeben 2026-12-22; RustCrypto, dieselbe Familie wie `sha2` 0.11, teilt `digest` und `block-buffer`, fast nichts Neues im Lockfile; eigenes SHA-1 lohnt nicht); Base64 eigen (wenige Zeilen) | `node:crypto` | – (macht der Browser) |
| TLS (Wählen und optional Lauschen) | `crypto/tls`, Zertifikatsspeicher des Systems über `crypto/x509` | **`rustls`** mit **`tokio-rustls`** (freigegeben 2026-12-22, erst ab WS.7), Anbieter `ring` (nicht `aws-lc-rs`, das unter Windows CMake und NASM braucht), Zertifikatsspeicher des Systems über `rustls-platform-verifier` (nicht `webpki-roots`, das Firmen-CAs nicht kennt, WS16); `rustls-pki-types` für PEM. Nützt zugleich pkarr über `https://` (A.3: „bis TLS in Phase 5“). | `node:tls` | – (macht der Browser) |

Nicht gewählt: `native-tls` (zöge unter Linux OpenSSL nach sich) und eine eigene TLS-Umsetzung.
WS.1–WS.6 laufen ganz ohne TLS und damit in Rust nur mit `sha1` als neuem Paket; bis WS.7
steht ein Rust-Knoten für `/tls/ws` hinter einem Reverse Proxy und kann `/tls/ws` nicht
wählen. Versionen werden beim Einbau festgelegt und mit WS.0 bzw. WS.7 in SPEC A.3
eingetragen. Jede weitere Abhängigkeit geht vorher als Vorschlag an den Nutzer (A.3).

### Schritte

| Schritt | Inhalt | Prüfkriterien |
|---|---|---|
| WS.0 Festlegungen ✅ | WS1–WS21 und F1–F10 in die SPEC. **Erledigt 2026-12-22 (SPEC 0.87):** 2 (Teile `tls`, `ws`, `http-path`, Reihenfolgeregeln, `/wss` als Kurzform, wählbare Formen auch vor `alg-relay`), neuer Abschnitt 3.1 WebSocket (alles aus WS6–WS21 und F2–F10, darunter die Begründung „TLS nur, wo nötig“), 4 und 5.3 Verweise, 9.2 Upgrade in der Dauer des Handshakes und IP hinter Proxys, 11.4 `listen` mit WS sowie neue Schlüssel `ws` und `proxy` (Form von WS.7b damit festgelegt), 13.2 `node.nat.observed` hinter Proxy `null`, A.1/A.2/A.3 (Bibliotheken nach F1), A.5. Die Vektoren sind nach WS.2 verschoben: Neue gültige Fälle ließen die Tests aller drei Sprachen scheitern, bis die Codes umgesetzt sind. | SPEC 0.87 mit Eintrag in Anhang D |
| WS.1 Nachrichten-Adapter ✅ | **Erledigt 2026-12-22, anders als geplant (Befund WSB1):** kein Umbau von `SecureConn`, sondern ein Adapter, der einen Nachrichten-Transport intern wieder als Byte-Strom mit 2-Byte-Länge zeigt, wie es das Relay schon tut (13.3). Auf der Leitung bleibt es eine Noise-Nachricht je Transport-Nachricht ohne Längenpräfix (SPEC 3); Handshake, Aufrufschicht, Gegendruck, halbes Schließen, Grenzen und Byte-Zähler bleiben unverändert. TS `messageSocket(open, address)` mit `MessageLink { send, end, destroy, pause, resume }` und `MessageEvents { message, end, error }` (`message.ts`, `Duplex` als `Socket` wie `relaySocket`); Go `MessageConn(MessageLink) net.Conn` mit `ReadMessage`, `WriteMessage`, `CloseWrite`, `Close`, Adressen und Fristen (`message.go`, ohne Goroutine; `CloseWrite` für das sanfte Schließen); Rust `message_stream(MessageRead, MessageWrite) -> BoxStream` (`message.rs`, zwei Pumpen über `tokio::io::duplex` mit Platz für genau eine Nachricht; wird die Verbindung fallen gelassen, endet auch der Transport). Leere oder zu große Nachrichten der Gegenseite sind ein Verbindungsfehler (Rust reicht sie als Länge 0 weiter, wie bei TCP). WS.3–WS.5 schreiben damit nur noch die WebSocket-Rahmen als Nachrichten-Transport. | Tests mit einem Transport im Speicher: TS 5 (Handshake pq und Nachrichten bis 65535 Byte ohne Präfix auf der Leitung, halbes Schließen, leere und zu große Nachricht, Gegendruck, geteilte Schreibvorgänge), Go 4 (dazu Fristen), Rust 5 (dazu: fallen gelassene Verbindung beendet den Transport). Gesamt: TS 209/209, Go grün, Rust 193 von 194; rot nur `admin_client::connects_over_tcp_and_local_transport`, weil ein fremder Prozess die Named Pipe des Testknotens hielt („Zugriff verweigert“), unabhängig von WS.1. Clippy und rustfmt ohne Befund, `go vet` und `tsc` ohne Befund. Interop nicht gelaufen: kein bestehender Codepfad geändert, und andere Sitzungen ließen zur selben Zeit Peers laufen. |
| WS.2 Multiaddr ✅ | **Erledigt 2026-12-22 (SPEC 0.88):** Codes `tls` (`0x01c0`), `ws` (`0x01dd`), `http-path` (`0x01e1`) mit den Reihenfolgeregeln, `/wss` als Kurzform beim Lesen und `http-path` mit `%2F` in TS, Go und Rust. Für das Wählen eine eigene Funktion statt eines erweiterten `dialTarget` (Befund WSB2): `webSocketTarget` / `WebSocketTarget` / `web_socket_target` liefert Netz (`tcp`, `tcp4`, `tcp6`), Host, Port, `tls`, Pfad und die URL nach SPEC 3.1. `relayBase` nimmt auch WebSocket-Basen, auch in `relay.use`. Konfiguration: `listen` mit `/ws`, `/tls/ws` (auch `/wss`) und `/http-path`, neue Schlüssel `ws` (`origins`, `trustedProxies`, `tls`) und `proxy` mit den Regeln aus SPEC 11.4, genauer gefasst in 0.88 (Befund WSB3), `conflict` am Eintrag mit `/tls/ws` ohne `ws.tls`; `admin.config.get` zeigt `ws` und `proxy`, das Schema für Editoren (Rust) kennt beide. Bis WS.3–WS.5 lauscht der Knoten nicht auf WebSocket-Einträgen (Befund WSB4). Vektoren: `multiaddr.json` 29 gültige (neues Feld `ws`: Netz und URL), 12 Kurzformen, 57 ungültige Texte, 27 ungültige Bytes; `config.json` 96 Konfigurationen (28 neu). Fuzzing: neues Go-Ziel `FuzzMultiaddr` (Text hin und zurück gibt dieselben Bytes; `DialTarget`, `WebSocketTarget`, `RelayBase` ohne Absturz), 90 s ohne Fehler; `fuzz-corpus.json` hat den neuen Abschnitt `multiaddr` (177 Eingaben, `text` und `re`), den TS und Rust gegenprüfen. `go run ./cmd/fuzzcorpus` behält für Ziele ohne lokalen Korpus die bisherigen Einträge. | Neue Vektoren in allen drei grün; alte Multiaddr-Vektoren unverändert, alte Config-Fälle bekommen nur `ws` und `proxy` mit Standardwerten dazu, alte Fuzz-Abschnitte unverändert. Gesamt: TS 209/209, Go grün (`go vet` ohne Befund), Rust 193 von 194 (rot wie in WS.1 nur `admin_client::connects_over_tcp_and_local_transport`: ein fremder Prozess hält die Named Pipe des Testknotens, „Zugriff verweigert“); `tsc`, Clippy und rustfmt ohne Befund. Interop nicht gelaufen: an der Leitung ändert sich nichts. |
| WS.3 TS (Node) ✅ | **Erledigt 2026-12-22 (SPEC 0.89):** `js/src/websocket.ts` mit eigener RFC-6455-Teilmenge auf `node:net` und `node:tls`, ohne neues Paket: Rahmen-Parser nach WS6/WS7 (Binärnachrichten 1–65535 Byte, Fortsetzungs-Frames mit Kontroll-Frames dazwischen, Maskierung je Richtung, sonst Verbindungsfehler), `wsLink` als Nachrichten-Transport für den Adapter aus WS.1 mit Ping nach 30 s und Abbruch nach weiteren 30 s, Pong, Grenze 10 Pings/s, Close 1000 als halbes Schließen und Gegendruck über den Socket. Server `serveWs`: eigener HTTP-Kopf-Leser statt `node:http` (Befund WSB8), Prüfungen nach WS9 mit `404`/`403`/`400`, Origin nach WS11, `trustedProxies` nach WS15 (Befund WSB7), Upgrade in den 10 s des Handshakes, Grenzen aus 9.2 über denselben Zähler wie TCP (Befund WSB6), TLS beim Lauschen mit Neuladen der PEM-Dateien (alle 5 s geprüft). Client `wsOpener`: `/ws` und `/tls/ws` mit SNI, ALPN `http/1.1`, Prüfung gegen den System-Speicher (Befund WSB9), Upgrade in den 10 s des Handshakes. `connectAddrs`, Relay-Wählen und Relay-Reservierung wählen WebSocket über `dialAddress`. `runNode` lauscht auf WebSocket-Einträgen aus `listen` (`webSockets` mit den URLs), WSB4 ist in TS aufgehoben (WebSocket-Adressen kommen auch in den eigenen Record). Test-Zertifikat für `127.0.0.1`/`localhost` in `js/src/testdata`. | 15 neue Tests: Echo über `/ws` mit und ohne `http-path`; 65535 Byte gehen, 65536, leere und geteilt zu große Nachrichten schließen; Text, reservierte Bits, unbekannte Opcodes, unmaskiert zum Server, maskiert zum Client, geteilter Kontroll-Frame, Fortsetzung ohne Anfang schließen; geteilte Nachricht mit Ping dazwischen kommt an, Pong mit Nutzlast; mehr als 10 Pings/s schließt; Ping nach Stille und Abbruch (verkürzte Zeiten), antwortende Seite bleibt offen; sanftes Schließen mit Close-Frames in beide Richtungen; Gegendruck (Server puffert < 1 MB, solange die Anwendung nicht liest); Upgrade-Fehler `404`/`403`/`400` (auch Kopf > 8 KB, > 64 Zeilen, Body, Bytes nach dem Kopf), Erweiterungen und Subprotokoll ignoriert, kein Hinweis auf Alligator; Accept-Schlüssel nach RFC 6455; Upgrade nicht in der Frist fertig schließt; `trustedProxies` mit `X-Forwarded-For`, `Forwarded` und ohne Kopf, fremder Absender ignoriert; Grenze pro IP zählt TCP und WebSocket zusammen; `/tls/ws` mit Prüfung (ohne Test-CA abgelehnt); `runNode` mit `/ws/http-path` und `/wss`. Gesamt TS 224/224, `tsc` ohne Befund. Nicht automatisch getestet: Neuladen des Zertifikats (Abfrage alle 5 s). Interop nicht gelaufen: TCP an der Leitung unverändert. |
| WS.4 Go ✅ | **Erledigt 2026-12-22 (SPEC unverändert 0.89):** `go/websocket.go` wie WS.3 mit eigener RFC-6455-Teilmenge auf `net` und `crypto/tls`, ohne neues Paket und ohne `net/http` (eigener Kopf-Leser wie in TS, WSB8): `wsLink` als `MessageLink` für `MessageConn` aus WS.1 (Rahmen nach WS6/WS7, Ping und Tod nach WS12, Close nach WS13, Gegendruck von selbst, weil nur gelesen wird, was die Anwendung abholt), `ServeWS` mit Upgrade-Prüfung, Origin, `trustedProxies` (Adresse `WSForwardedAddr` ohne Port, zählt erst ab dem Kopf, WSB7) und TLS mit Neuladen (WSB11), `DialWS` für `/ws` und `/tls/ws` gegen den System-Speicher. `DialHelloAddr` wählt TCP, lokalen Transport und WebSocket; `DialAddrsWith`, Relay-Wählen und Relay-Reservierung benutzen es. `NodeConfig.Gate`: ein Zähler für alle Listener eines Knotens (WSB6). `RunNode` lauscht auf WebSocket-Einträgen (`WebSockets` mit den URLs, `NodeSetup.WSListen`), WSB4 in Go aufgehoben. | 13 neue Tests, dieselben wie WS.3 (Echo mit und ohne `http-path`, Größen, alle Rahmenfehler, geteilte Nachricht mit Ping, Ping-Flut, Ping und Tod, sanftes Schließen auf Knoten- und Rahmenebene, TCP-Ende ohne Close, Gegendruck, alle Upgrade-Antworten, Frist, Proxys, gemeinsame Grenzen mit TCP, TLS, `RunNode`), dazu das **Neuladen des Zertifikats** (in TS ungetestet). 5 Läufe hintereinander ohne Ausfall; Go gesamt ok, `go vet` ohne Befund. Gegenprobe von Hand: TS-Client gegen Go-Knoten und Go-Client gegen TS-Knoten über `/ws` (Handshake, HELLO, Aufruf mit Antwort); die volle Matrix bleibt WS.6. |
| WS.5 Rust ✅ | **Erledigt 2026-12-22 (SPEC unverändert 0.89):** `rust/src/websocket.rs` wie WS.3 auf `tokio`, neues Paket nur `sha1` 0.11 (F1), Base64 eigen. Leser und Schreiber auf den getrennten Hälften des Sockets, dazu eine Ping-Wache; `ws_stream` hängt sie an `message_stream` aus WS.1. `serve_ws` mit Upgrade-Prüfung, Origin, `trustedProxies` (Adresse des Clients mit Port 0, `node.nat.observed` antwortet dann `null`; zählt erst ab dem Kopf, WSB7), `dial_ws` für `/ws`. `DialTarget::Ws`: `connect_addrs`, Relay-Adressen über WebSocket und die Relay-Reservierung wählen darüber. `limits.rs`: `admit_or_close` und `serve_admitted` statt eines Stücks, damit das Upgrade zwischen Annahme und Handshake passt. `run_node` lauscht auf WebSocket-Einträgen mit demselben Zähler wie die TCP-Listener (`web_sockets` mit den URLs), WSB4 in Rust aufgehoben. **Ohne TLS bis WS.7:** `/tls/ws` beim Wählen schlägt fehl, ein `/tls/ws`-Eintrag in `listen` lässt den Start mit einer Meldung scheitern, statt still nicht zu lauschen. | 13 neue Tests, dieselben wie WS.3 ohne TLS (Echo mit und ohne `http-path`, Größen, alle Rahmenfehler, geteilte Nachricht mit Ping, Ping-Flut, Ping und Tod, sanftes Schließen auf Knoten- und Rahmenebene samt Antwort-Close nach hartem Schließen (WSB10), TCP-Ende ohne Close, hartes Schließen ohne Close-Frame, Gegendruck, alle Upgrade-Antworten, Frist, Proxys, gemeinsame Grenzen mit TCP, Base64 und Accept-Schlüssel, `run_node`), dreimal hintereinander ohne Ausfall. Rust gesamt 206/207 (einziger Ausfall wie seit WS.1 `admin_client::connects_over_tcp_and_local_transport`: die Named Pipe hält ein fremder Prozess, „Zugriff verweigert“); der WS.1-Test zum Fallenlassen des Verbindungsendes auf hartes Schließen umgestellt (WSB14). Clippy und `cargo fmt --check` ohne Befund. Gegenprobe von Hand über `/ws`: Rust ↔ Go und Rust ↔ TS in beide Richtungen; die volle Matrix bleibt WS.6. |
| WS.6 Interop ✅ | **Erledigt 2026-12-22 (SPEC 0.90):** neuer Lauf `interop/websocket.ts`, am Ende von `interop/run.ts` (wie `balance.ts`). Knoten aus `node.json` über die NAT-Treiber `nattest` der drei Sprachen (Ordner aus `nattest init`, nur 127.0.0.1, ohne TLS). **Direkt:** jede Sprache als Client gegen jede als Server über `/ws`; der Server mit Ping und Tod nach je 300 ms, der Client ruft echo und `admin.status` (Token mit `right_prefix("admin.")`), schweigt 1,5 s, ruft echo erneut und schließt sanft. Ein TCP-Proxy dazwischen zählt die Rahmen: mindestens 2 Pings des Servers, jeder mit Pong beantwortet. **Relay:** Relay lauscht nur auf `/ws`, das Ziel reserviert über `…/ws/alg-relay/<relay>`, der Anrufer wählt dieselbe Adresse; alle 6 Reihenfolgen von Relay, Ziel und Anrufer. Dafür: Startzeile mit `webSockets` in allen drei Sprachen (WSB12, SPEC 11), `alligator run` und die App zeigen die URLs bei den Adressen; `RunOptions` mit kurzen WS-Zeiten (nur für Tests); `nattest` meldet `webSockets`, ruft `admin.status`, kann schweigen und misst das sanfte Schließen. | 9/9 direkt (je 4–5 Pings, alle beantwortet; sanftes Schließen 0–8 ms) und 6/6 Relay-Reihenfolgen, mehrmals hintereinander. Dabei gefunden: Relay Go + Ziel Rust schloss nur über die 5-s-Grenze (WSB15). TS, Go und Rust gesamt: TS 224/224; Go ok (vereinzelt scheitert unter Windows ein Test beim Binden mit „zu wenig Pufferplatz“, nach vielen Interop-Verbindungen, ohne Bezug zu WebSocket); Rust 246/247 mit Workspace (Ausfall nur der bekannte Pipe-Test in `admin_client`). Nebenbei: Der UI-Test `init_check_and_run` zählte seit WS.2 die Schlüssel im Schema von `node.json` noch ohne `ws` und `proxy` (20 statt 22); angepasst. |
| WS.7 TLS und Proxy ✅ | **Erledigt 2026-12-22 (SPEC 0.91):** **Rust:** `/tls/ws` beim Wählen und Lauschen mit `rustls` 0.23 (Anbieter `ring`), `tokio-rustls` 0.26, `rustls-platform-verifier` 0.7 und `rustls-pki-types` 1; `ring` nur über `rustls`, keine direkte Abhängigkeit. Der Transport läuft jetzt über jeden Bytestrom (TCP oder TLS), das Abbruchsignal aus WSB13 bleibt am TCP-Socket darunter. `ws_tls_server` lädt Zertifikat und Schlüssel vor jedem Handshake neu, wenn sich die Dateien geändert haben, und behält das alte Paar, solange das neue nicht passt. `WsDialOptions` mit eigenen Wurzeln nur für Tests, sonst der Speicher des Systems. `run_node` lauscht auf `/tls/ws` mit `ws.tls` relativ zu `node.json`. **TS:** Neuladen vor jedem Handshake statt Abfrage alle 5 s (WSB11). **Go:** unverändert. **Docker** (`interop/docker-ws.ts`, im Container `interop/ws-proxy-net.ts`): nginx auf Port 443 mit Zertifikat einer eigenen Test-CA im Speicher des Containers, dazu ein Zertifikat einer fremden CA; dahinter Knoten in TS, Go und Rust auf `/ws` mit eigenem Pfad, `ws.trustedProxies` und Ping nach 1 s; nginx schließt nach 3 s ohne Daten. Die Clients sitzen in einem Netz, das nach außen nur TCP-Port 443 erlaubt. | **Docker:** 9/9 über den Proxy mit Pfad: Echo, `admin.status`, 5 s Ruhe und Echo, sanftes Schließen; der Server sieht die Client-Adresse aus `Forwarded` in `admin.peers`. Je Sprache abgelehnt: die fremde CA, der direkte TCP-Port; ohne kurze Pings beendet der Proxy die ruhige Verbindung (Gegenprobe). Audit-Log in allen drei mit der Client-Adresse aus `Forwarded`. **Neuladen ohne Neustart:** in den Tests aller drei Sprachen, Rust und TS neu auch mit halb geschriebenem Paar. Rust 15 WS-Tests (neu: TLS mit Zertifikatsprüfung, ALPN und Neuladen; Test-CAs in `rust/tests/testdata`, für TS kopiert), TS 16. Gesamt: TS 225/225, Go ok, Rust 249/250 mit Workspace (Ausfall nur der bekannte Pipe-Test in `admin_client`); Clippy und `cargo fmt --check` ohne Befund. Lokal `interop/websocket.ts` wieder 9/9 und 6/6, jetzt auch mit der Adresse in `admin.peers`. |
| WS.7b `CONNECT`-Proxy (F5) ✅ | **Erledigt 2026-12-22 (SPEC 0.92):** Wählen über einen HTTP-Proxy mit `CONNECT` in TS (`js/src/proxy.ts`), Go (`go/proxy.go`) und Rust (`rust/src/proxy.rs`), ohne neues Paket. Welcher Proxy: `proxy` aus `node.json` oder bei `null` die Umgebung, `HTTPS_PROXY` für TCP und `/tls/ws`, `HTTP_PROXY` für `/ws`, beide mit `NO_PROXY` (`*`, IP, Präfix, Name mit Unternamen, `.name`, wahlweise `:port`); Loopback immer direkt (wie Gos `httpproxy`, Befund WSB19). Der Tunnel steht vor TLS, Upgrade und Noise und zählt in die 10 s des Handshakes; die Antwort liest derselbe Kopf-Leser wie das Upgrade. Eine Antwort ohne 2xx ist ein eigener Fehler mit dem Status (TS Code `proxy` mit `status`, Go `ProxyError`, Rust `TransportError::Proxy(status)`) statt „handshake failed“ (Befund WSB20). Weitergereicht an `node.dial` und die Relay-Reservierung; der Admin-Client von Befehl und App nimmt die Umgebung, auch für `host:port`. Nicht über den Proxy: Hole Punching, Rückwahl (13.2), pkarr-Relays und Updates der App (Befund WSB21). Die `nattest`-Treiber melden beim Fehlschlag `error` und `failMs`; Rust `DialError` hat jetzt `Display`. **Tests:** je Sprache `NO_PROXY`-Fälle, Wahl des Proxys, ein Test-Proxy (Tunnel, 403, unsinnige Antwort, stumm) für TCP, `/ws` und `/tls/ws` zu einem Namen, den nur der Proxy kennt (`node.test`, neues Test-Paar `ca3`/`leaf3`). **Docker** (`interop/docker-ws.ts`, jetzt mit Squid): ein Namensraum, der nur Squid auf Port 3128 erreicht, Squid lässt nur `CONNECT` zu Port 443 durch. Jede Sprache als Client mit `HTTPS_PROXY` über `/tls/ws` zu jeder als Server (9/9, der Server sieht die Adresse von Squid), rohes TCP zu Port 443 (TS-Knoten auf `198.51.100.12:443`), `proxy` aus `node.json` ohne Umgebung, `NO_PROXY=proxy.test` und `proxy: false` wählen direkt und werden gesperrt, `CONNECT` zu Port 4100 lehnt Squid mit 403 ab und der Client meldet das nach 0,2–0,3 s mit dem Status. Lokal: TS 229/229, Go grün, Rust 255/255, Interop WS 9/9 und 6/6 (Befund WSB22). | in der Docker-Umgebung ein Proxy (z. B. Squid), der nur `CONNECT` zu Port 443 erlaubt: Verbindung über `/tls/ws` in allen drei Sprachen; `NO_PROXY` wird beachtet; Proxy verweigert → klarer Fehler statt Hängen |
| WS.8 Browser ✅ | `js/src/browser.ts` (WS21); Erzeugen der `.js`-Dateien beim Veröffentlichen; Beispiel `examples/browser/` (statische Seite, die sich mit Ticket und Token an einen Knoten verbindet und `$describe` sowie einen Stream aufruft); Wegwerf- oder gespeicherte Identität nach WS20. Doku: Hinweise zu Mixed Content und zu Chromes Nachfrage bei Zielen im LAN („Local Network Access“, F7). **Erledigt 2026-12-22 (SPEC 0.93):** Kern ohne Node: `js/src/secure.ts` (Rahmung, Initiator, Senden und Empfangen; `transport.ts` behält TCP und Responder und reicht es weiter), `js/src/token.ts` (Token-Bündel, Ref, Textform `alt1…`), `js/src/dial.ts` (Wählen in Node; `multiaddr.ts` nur noch Parsen), `rpc.ts` ohne `Buffer` und `setImmediate`, die Knoten-Teile (Zugriff, Widerrufe, Audit, `$lookup`) hängen sich mit `installRpcParts` ein, `pq.ts` mit `crypto.getRandomValues`. `js/src/browser.ts` mit `js/src/bytesocket.ts`: `connectBrowser` (Ticket oder Peer und Adressen, Tokens als Text, Profil aus der Peer-ID, Happy Eyeballs über `raceAttempts`), WebSocket des Browsers, Relay über die Items eines eigenen Duplex-Aufrufs, `throwawayIdentity`, `storedIdentity`/`forgetIdentity` (IndexedDB, AES-GCM nicht exportierbar), `browserAddrs` nach WS19. `npm run build:browser` (`js/src/bin/build-browser.ts`): Typen entfernen, `.ts`→`.js`, nur die erreichten `@noble`-Dateien (24, 670 KB) unter `vendor/`, `importmap.json`, `LICENSES.txt`. Beispiel `examples/browser/` (Seite, `app.js`, `methods.ts` mit `echo` und der Source `count`, README mit Mixed Content und Local Network Access). Geprüft: `js/src/browser.test.ts` (Importgraph, Build, Adressen, Zurückhalten über 256 KB, classic und pq mit Aufruf, `$describe`, Duplex mit 200 Items, Abbruch, Relay; TS 238/238), `node interop/browser.ts` in Chrome 159 und Edge 159 headless über `http://127.0.0.1` und `https://node.test` sowie Firefox 156 über `http://`: alle 32 Fälle bestanden (Origin abgelehnt, `/ws` von `https://` übersprungen, `/tls/ws` gewählt, Relay über `/tls/ws` bzw. `/ws`, gespeicherte Identität). Beispielseite von Hand im eingebauten Browser: pq, `$describe`, `count` mit 5 Items, Abbruch nach 33 Items. Interop WebSocket 9/9 und 6/6 nach dem Umbau. Befunde WSB23–WSB28. | Test ohne Browser: Importgraph ohne `node:` und ohne `biscuit-wasm`. Im Browser (Chromium und Firefox, eine Seite über `http://localhost` und eine über `https://` hinter dem Proxy aus WS.7): Profil `classic` und `pq`, Aufruf, Stream mit Credits, Abbruch 499, Origin abgelehnt, `/ws` von `https://` wird übersprungen, Relay über `/tls/ws` zu einem Knoten hinter NAT. Automatisiert, wenn ohne neues Paket möglich (Chromium headless über das DevTools-Protokoll mit dem eingebauten `WebSocket` von Node), sonst einmal von Hand beim Abnehmen. |
| WS.9 Abnahme | Messung nach A.4: Bytes des Upgrades, Zusatz je Nachricht, Zeit bis HELLO über `/ws` und `/tls/ws` im Vergleich zu TCP; Ergebnis in SPEC A.5. App (`alligator ui`): WS-Adressen in Ticket, `node.json`-Editor (Schema), Anzeige des Transports in den Peers. Dazu aus WS.8 (WSB27): Browser über den Reverse Proxy aus WS.7 (nginx) und Firefox über `https://` einmal von Hand. | Messwerte in A.5; App zeigt und wählt WS-Adressen |

Reihenfolge: WS.0 → WS.1 → WS.2, dann WS.3–WS.5 einzeln (je Sprache, unabhängig), dann WS.6,
WS.7, WS.7b, WS.8, WS.9. WS.8 braucht nur WS.3 und den Proxy aus WS.7 für den Teil über `https://`.

### Fragen (alle entschieden 2026-12-22)

| Nr | Frage | Entscheidung |
|---|---|---|
| F1 ✅ | Eigene Umsetzung oder Bibliothek je Sprache? | **Entschieden 2026-12-22** („machen“): eigene Teilmenge in allen drei; Go und TS ohne neues Paket; Rust mit `sha1` (WS.5) und `rustls`, `tokio-rustls`, `ring`, `rustls-platform-verifier`, `rustls-pki-types` (WS.7) |
| F2 ✅ | Sollen native Clients bei `/tls/ws` die Zertifikatsprüfung abschalten dürfen (Noise authentisiert ohnehin), etwa für selbst signierte Zertifikate im LAN? | **Entschieden 2026-12-22** (Vorschlag übernommen): Zunächst nein: Wer kein echtes Zertifikat hat, nimmt `/ws`. Später denkbar mit `certhash` (`0x01d2`) wie bei libp2p, das den Hash des Zertifikats in die Adresse schreibt |
| F3 ✅ | `sni` (`0x01c1`) für `/ip4/…/tls/sni/<name>/ws` (IP bekannt, Name fürs Zertifikat)? | **Entschieden 2026-12-22** (Vorschlag übernommen): Erst, wenn jemand es braucht; bis dahin `dns*` |
| F4 ✅ | TCP und WebSocket auf **einem** Port (Erkennen an `GET ` gegen 2-Byte-Länge)? | **Entschieden 2026-12-22** (Vorschlag übernommen): Nein (WS18): ein Port je Transport ist einfacher und klarer für Firewalls |
| F5 ✅ | HTTP-`CONNECT`-Proxy für native Clients (`HTTPS_PROXY`), der eigentliche Fall „nur HTTP(S) kommt durch“ in Firmen? Darüber ginge auch rohes TCP zu Port 443. | **Entschieden 2026-12-22** (Vorschlag übernommen): Als eigener kleiner Schritt WS.7b nach WS.7, in allen drei Sprachen; Proxy-Adresse aus der Umgebung oder `node.json` |
| F6 ✅ | Browser-Identität: Seed in IndexedDB im Klartext oder mit WebCrypto (nicht exportierbarer AES-Schlüssel, der den Seed verschlüsselt)? Noble braucht den Seed roh. | **Entschieden 2026-12-22** (Vorschlag übernommen): Wegwerf-Identität als Standard; gespeicherte Identität mit WebCrypto-verschlüsseltem Seed, wenn die App Wiederkehr braucht |
| F7 ✅ | Chromes „Local Network Access“ fragt nach, wenn eine öffentliche Seite eine private Adresse wählt. Hinweis in der Doku genügt? | **Entschieden 2026-12-22** (Vorschlag übernommen): Ja; LAN-Knoten für Browser über `http://`-Seiten im LAN oder über den Reverse Proxy |
| F8 ✅ | WebSocket-Adressen in Tickets und mDNS: Tickets ja (WS3); mDNS nur TCP? | **Entschieden 2026-12-22** (Vorschlag übernommen): MDNS nur TCP (Browser können kein mDNS); Tickets und Records mit allen Formen |
| F9 ✅ | Soll der Knoten auf Anfragen ohne Upgrade etwas Neutrales ausliefern (Tarnung, z. B. eine leere Seite statt `404`)? | **Entschieden 2026-12-22** (Vorschlag übernommen): Nein, `404` wirkt wie ein gewöhnlicher Webserver; wer mehr Tarnung braucht, stellt den Knoten hinter einen Reverse Proxy mit echter Seite |
| F10 ✅ | WebTransport (Phase 7) später mit denselben Regeln (Rahmung SPEC 3, Origin, Browser-Identität)? | **Entschieden 2026-12-22** (Vorschlag übernommen): Ja; WS6, WS11, WS20 und WS21 so schreiben, dass sie für beide Browser-Transporte gelten |

### Befunde aus der Umsetzung

| Nr | Befund | Folge |
|---|---|---|
| WSB1 | **Adapter statt Umbau** (WS.1): Ein eigener Weg für Nachrichten durch Handshake und Aufrufschicht hätte `SecureConn` in allen drei Sprachen geändert (TS nutzt `sc.socket` an über 20 Stellen, Rust teilt den Strom mit `tokio::io::split`, Go nimmt `net.Conn`). Das Relay zeigt seinen Nachrichten-Strom schon heute als Byte-Strom. Derselbe Weg für WebSocket kostet je Nachricht eine Kopie und 2 Byte im Speicher, nicht auf der Leitung. Der Byte-Zähler (`node.load.*`, L12) zählt dabei weiter 2 Byte Länge je Nachricht statt der echten 2–14 Byte des WebSocket-Rahmens; für die Last genügt das, gemessen wird in WS.9. Ping und Pong (SPEC 3.1) gehören in den Nachrichten-Transport, nicht in den Adapter. | so umgesetzt; SPEC unverändert (nur innerhalb des Prozesses) |
| WSB2 | **Eigene Funktion für WebSocket-Ziele** (WS.2): `dialTarget` wird an vielen Stellen als „TCP oder `unix`“ benutzt (NAT-Hilfe, Hole Punching, Relay-Nutzung, Konfiguration). Ein erweitertes Ergebnis hätte dort WebSocket-Adressen still als rohes TCP gewählt. Darum bleibt `dialTarget` wie es ist und WebSocket-Adressen haben eine eigene Funktion `webSocketTarget` (Go `WebSocketTarget`, Rust `web_socket_target`); wer sie wählen kann, fragt sie ausdrücklich. | so umgesetzt; der Text von WS.2 („`dialTarget` liefert zusätzlich …“) ist damit überholt; SPEC unverändert |
| WSB3 | **Regeln für `ws` und `proxy` genauer** (WS.2): SPEC 0.87 ließ offen, wie Host und Port in `ws.origins` und `proxy` aussehen, ob Präfixlängen führende Nullen haben dürfen, was „doppelt“ heißt und an welchem Pfad `conflict` steht. Gewählt: Host wie in SPEC 2 (DNS-Name, IPv4, `[IPv6]`), Port 1–65535 und Präfixlänge ohne führende Null, Einträge bleiben wie geschrieben und werden als Text verglichen (wie später `Origin`), `proxy` ohne Benutzer und Pfad, `ws.tls.cert`/`.key` nicht leer, `conflict` am `listen`-Eintrag. Ein fehlerhaftes `ws.tls` gibt keinen zusätzlichen `conflict`. | ✅ übernommen in SPEC 0.88 (11.4) |
| WSB4 | **Übergang bis WS.3–WS.5**: Die Konfiguration nimmt WebSocket-Einträge in `listen` schon an, der Knoten lauscht aber noch nicht auf ihnen und setzt sie nicht in den eigenen Record (TS `node.ts`, Go `node.go`, Rust `node.rs` filtern sie aus). Relay-Adressen über WebSocket bestehen `relayBase` und die Prüfung von `relay.use`; das Wählen darüber schlägt fehl, bis es den Transport gibt. | WS.3–WS.5 nehmen den Filter wieder heraus |
| WSB5 | **Nebenbefund, nicht behoben**: `admin.config.get` liefert in allen drei Sprachen `nat`, `portMapping` und `relay` nicht, obwohl SPEC 11.4 bei allen dreien „In `admin.config.get`“ sagt; auch `node-config` in Anhang C nennt nur einen Teil der Schlüssel. Unabhängig von WebSocket. | eigener kleiner Schritt außerhalb dieses Plans |
| WSB6 | **Ein Zähler für alle Listener** (WS.3): TS legte je Listener einen eigenen Zähler für die Grenzen aus 9.2 an, Rust einen für alle TCP-Listener, Go je Listener. Damit „Verbindungen pro IP“ TCP und WebSocket zusammen zählen, teilt `runNode` in TS jetzt einen Zähler über alle Listener, Hole Punching und Relays (wie Rust). | in TS und Go (WS.4, `NodeConfig.Gate`) umgesetzt, in Rust (WS.5) für TCP- und WebSocket-Listener; Verbindungen über Relays zählen in Rust weiter getrennt |
| WSB7 | **Grenzen hinter einem Proxy erst ab dem Kopf** (WS.3): Kommt die Verbindung von einer Adresse aus `ws.trustedProxies`, kennt der Knoten die IP des Clients erst aus dem Kopf. Zählte er schon bei der TCP-Annahme, teilten sich alle Clients die Grenzen der Proxy-IP. Darum zählt er solche Verbindungen erst nach dem Kopf (höchstens 8 KB, innerhalb der 10 s); Verbindungen von anderen Adressen zählen wie bisher ab der TCP-Annahme. | ✅ übernommen in SPEC 0.89 (3.1) |
| WSB8 | **Eigener Kopf-Leser statt `node:http`** (WS.3): `node:http` kennt Keep-Alive, Pipelining und eigene Kopf-Grenzen; die Regeln aus WS9 (eine Anfrage, 8 KB, 64 Zeilen, kein Body) lassen sich mit einem kleinen eigenen Leser auf `node:net` genauer und mit weniger Code einhalten. Dazu: Nach einer Ablehnung liest der Server noch bis zu 1 s weiter, bevor er schließt; sonst macht der Kernel aus dem Schließen bei ungelesenen Bytes ein Reset und die Antwort geht verloren (im Test bei einem Kopf über 8 KB gesehen). | ✅ das Weiterlesen übernommen in SPEC 0.89 (3.1, SOLL); der Leser ist Sache der Umsetzung |
| WSB9 | **Nur der System-Speicher** (WS.3): Node bringt eigene Wurzelzertifikate mit. SPEC 3.1 nennt den Zertifikatsspeicher des Systems, damit auch Firmen-CAs gelten und alle drei Sprachen dasselbe vertrauen; TS nimmt darum nur `getCACertificates("system")`. Tests reichen ein eigenes CA-Zertifikat herein; die Prüfung selbst lässt sich nicht abschalten. | so umgesetzt; SPEC unverändert |
| WSB10 | **Antwort-Close beim Schließen** (WS.4): Die Aufrufschicht in Go schließt die ganze Verbindung, sobald die Gegenseite ihre Richtung beendet hat (bei TCP ein normales FIN). Über WebSocket hieße das: TCP zu ohne Close-Frame, die Gegenseite sähe einen Fehler. Darum sendet `wsLink.Close` noch den Close-Frame, wenn der der Gegenseite schon da war (RFC 6455 verlangt die Antwort), und nur dann; nach einem Fehler bleibt es beim Schließen ohne Close. TS beendet die Richtung über die Aufrufschicht selbst; das Ergebnis auf der Leitung ist dasselbe. | in Go umgesetzt; SPEC 3.1 deckt es schon („wird mit Close beantwortet“) |
| WSB11 | **Neuladen des Zertifikats** (WS.4): Go prüft bei jedem TLS-Handshake die Änderungszeit von Zertifikat und Schlüssel und lädt neu, wenn sie sich geändert hat; lässt sich das neue Paar (noch) nicht laden, etwa weil nur eine Datei geschrieben ist, bleibt das alte. TS fragt alle 5 s ab und ist darin ungetestet. | in WS.7 erledigt: TS und Rust prüfen wie Go vor jedem Handshake, in allen drei getestet; SPEC 0.91 (3.1) |
| WSB12 | **Startzeile ohne WebSocket** (WS.4): Die erste Zeile von `alligator-node` (Go) und `bin/node.ts` (TS) nennt nur `addresses` (TCP), nicht die URLs der WebSocket-Listener. Der Befehl `alligator run` und der Interop-Lauf brauchen sie, sobald sie WebSocket-Knoten starten. | in WS.6 erledigt: Feld `webSockets` in allen drei Sprachen, SPEC 0.90 (11) |
| WSB13 | **Abbruch weckt das Lesen nicht überall** (WS.5): Unter Windows weckt ein `shutdown` auf einem zweiten Handle des Sockets ein wartendes Lesen von `tokio` nicht; die Ping-Wache hätte eine tote Verbindung erkannt, aber niemand hätte es gemerkt. Darum warten Leser und Schreiber in Rust zusätzlich auf ein eigenes Abbruchsignal; das `shutdown` bleibt, damit die Gegenseite das Ende sieht. | in Rust umgesetzt (Test „Ping und Tod“) |
| WSB14 | **Adapter aus WS.1 (Rust) nachgeschärft** (WS.5): Ein Fehler des Nachrichten-Transports kam bisher nicht bei der Verbindung an (sie wartete, bis ihre eigene Lebendigkeitsprüfung griff); jetzt gibt der Adapter Länge 0 weiter, also einen Verbindungsfehler nach 5.1. Und das Fallenlassen des Verbindungsendes galt als halbes Schließen; jetzt ist es hartes Schließen (`MessageWrite::abort`), sonst hätte ein `close_rpc` die Gegenseite mit einem Close-Frame verabschiedet. Go und TS reichen Fehler und hartes Schließen schon so durch. | in Rust umgesetzt; SPEC unverändert |
| WSB15 | **Go-Relay schloss nach halbem Schließen erst nach 5 s** (WS.6): Mit Go als Relay und Rust als Ziel lief das sanfte Schließen des Anrufers in die 2-s-Frist, über `/ws` wie über TCP. Ursache ist der schon bekannte Fehler aus 4b.6d (`iter.Pull2` in `go/relay.go`), auf `master` mit 862374e behoben, in diesem Zweig noch nicht. | 862374e per Cherry-Pick übernommen; danach alle Reihenfolgen ok |
| WSB16 | **`ring` in `rustls` als veraltet markiert** (WS.7): `rustls` 0.23.48 und neuer warnen bei `rustls::crypto::ring::default_provider`, weil `ring` im TLS keinen Post-Quanten-Schlüsseltausch (X25519MLKEM768) hat. Für Alligator verbirgt TLS nur das Protokoll; der Noise-Handshake darin ist im Profil `pq` post-quanten-sicher. `aws-lc-rs` hätte ihn, braucht unter Windows aber CMake und einen C-Compiler-Aufbau (F1: nein). | Warnung an der einen Stelle unterdrückt, mit Begründung; bei einem Wechsel von `rustls` (0.24) oder einem PQ-fähigen `ring` neu prüfen |
| WSB17 | **Adresse hinter dem Proxy in `admin.peers` uneinheitlich** (WS.7, Docker): Go zeigte nur die IP, TS und Rust `ip:0`. | angeglichen: nur die IP; SPEC 0.91 (3.1) |
| WSB18 | **`js/node_modules` im Worktree ein Verweis** (WS.7): `docker-nat.ts` und `docker-ws.ts` kopierten ihn als toten Link in den Container, das TS-Modul fand `@noble/hashes` nicht. | beide kopieren jetzt aufgelöst (`dereference`) |
| WSB19 | **Loopback und der Proxy** (WS.7b): Mit `HTTPS_PROXY` in der Umgebung gingen sonst auch Tests und Admin-Verbindungen zu `127.0.0.1` über den Proxy. | Loopback geht nie über einen Proxy, wie bei Go `httpproxy` und curl; SPEC 0.92 (3.1) |
| WSB20 | **Ablehnung des Proxys ging als „handshake failed“ unter** (WS.7b): In TS und Rust wurde jeder Fehler vor dem Noise-Handshake zu `handshake`. | eigener Fehler mit dem Status in allen drei Sprachen; die Treiber zeigen ihn |
| WSB21 | **HTTP-Anfragen ohne Proxy** (WS.7b): Die Anfragen an pkarr-Relays (`pkarr` in 11.4) und nach Updates der App (11.5) gehen weiter direkt; hinter einem Proxy, der nur 443 durchlässt, scheitern sie. | offen, für später (bei `http://` über `HTTP_PROXY` mit voller URL); Knoten hinter einem Firmen-Proxy nutzen Tickets |
| WSB22 | **Einmal ein Fehler bei Rust-Server und TS-Client hinter nginx** (WS.7b, Docker): In einem von zwei Läufen meldete die alte WS.7-Prüfung Rust-Server mit TS-Client als Fehler, bei richtiger Adresse und schnellem Schließen; welcher Teil (Echo, `admin.status`, Echo nach der Ruhe) scheiterte, zeigte die Zeile nicht. Der zweite Lauf war ganz grün. | beobachten: fehlgeschlagene Zeilen zeigen jetzt das ganze Ergebnis des Treibers |
| WSB23 | **Close-Codes aus dem Browser** (WS.8): Skripte dürfen nur 1000 und 3000–4999 senden; `close(1002)` wirft. Bei einer ungültigen Nachricht schließt `browser.ts` deshalb ohne Code, und TCP kann ein Browser nie ohne Close-Frame schließen. Die Knoten nehmen jeden Close-Frame als Ende, das genügt. | SPEC 0.93, 3.1 |
| WSB24 | **Gegendruck beim Senden nur im Adapter** (WS.8): Die Aufrufschicht schreibt auch in Node ohne zu warten (die Credits begrenzen die Menge, 6.5). Im Browser hält der Adapter Nachrichten zurück, solange `bufferedAmount` über 256 KB liegt, und schließt erst, wenn sie draußen sind. Der Speicher wandert so vom Browser in die Seite, wächst aber nicht über die Credits. | SPEC 0.93, 3.1; Test mit Ersatz-`WebSocket` |
| WSB25 | **Bloße Paketnamen der noble-Bibliotheken** (WS.8): Die `@noble`-Dateien importieren einander als `@noble/hashes/…`; Umschreiben wäre ein Bundler. Gewählt: eine Import-Map, die die Seite inline trägt (Chrome lädt keine externe). `stripTypeScriptTypes` meldet in Node 24 noch „experimental“; fällt es weg, bleibt `tsc` als Ersatz ohne neues Paket. | so umgesetzt; SPEC 0.93, A.1 |
| WSB26 | **Knotenteile in der Aufrufschicht** (WS.8): `rpc.ts` zog über Zugriff, Widerrufe, Audit und `$lookup` `node:fs` und Biscuit in jeden Client. Statt einer zweiten Aufrufschicht hängen sich diese Module jetzt beim Laden ein (`installRpcParts`); wer sie konfiguriert, hat sie geladen. Ein Konfigurationsobjekt ohne geladenes Modul ist ein Programmfehler mit klarer Meldung. | so umgesetzt; SPEC unverändert |
| WSB27 | **Nicht automatisch geprüft** (WS.8): Firefox über `https://` (eine eigene Test-CA bräuchte die NSS-Werkzeuge im Profil) und ein Browser hinter dem nginx aus WS.7 (dort sind nur die nativen Clients geprüft; die Leitung ist dieselbe wie bei `/tls/ws`). Die Seite über `https://` kam direkt von Node mit `leaf3`, Chromium mit `--ignore-certificate-errors`. | in WS.9 einmal von Hand |
| WSB28 | **Edge startet sich außerhalb des Prozessbaums neu** (WS.8, Windows): `taskkill /T` erreichte die neu gestarteten Edge-Prozesse nicht, das Profil blieb gesperrt. `interop/browser.ts` beendet deshalb zusätzlich jeden Prozess, dessen Befehlszeile den eigenen Profilordner nennt. | so umgesetzt |
| WSB29 | **Rust-Treiber aus einer anderen Arbeitskopie** (2026-12-23, Docker): `docker-ws.ts` baute `nattest` und `k8s-mdns.ts` baute `peer` in einem Volume, das alle Arbeitskopien teilen, jede als `/src`. Cargo vergleicht nur Dateizeiten und konnte den Build einer anderen Arbeitskopie für aktuell halten; dann wurde fremder Code geprüft. | wie in `docker-nat.ts` (4f.8): ein Treiber je Hash der Quellen, höchstens 5; für alle drei Skripte in `interop/docker-drivers.ts`. Neu dabei: eine Sperre, denn auch zwei gleichzeitige Läufe konnten sich so vermischen |
| WSB30 | **NAT-Prüfung scheiterte auf GitHub** (2026-12-23, erster nächtlicher Lauf, Linux): Der Container schreibt den Rust-Treiber als `root`, danach setzte das Skript als normaler Benutzer dessen Rechte (`EPERM`). Unter Windows fällt das nicht auf. Der Text des Fehlers aus dem Lauf lag nicht vor; nachgestellt in einem Linux-Container. | behoben: Das `chmod` entfällt, die Treiber sind schon ausführbar. Ob der ganze Lauf unter Linux grün ist, zeigt der nächste |

## 73. Zusammenführen der Zweige (2026-12-22)

Die Zweige der parallelen Sitzungen kommen nacheinander in `master`: Go-Relay, Plan 4d,
IPv6 mit 4b.7 und Einladungen 4c.1–4c.6 (SPEC bis 0.86), WebSocket WS.0–WS.8 (0.87–0.93),
eigene Geräte 4c.6b (0.94). Danach Gruppen und Zonen mit Bereich je Root (4e.6, ab 0.95),
der Verbindungsmanager (4f.1, 4f.2) und die Planungstexte des 4c-Zweigs.

**Methoden-IDs** (endgültig): 66–81 Einladungen (wie im Code), 82 `node.conn.hold`,
83 `admin.roots.info`, 84 `admin.roots.scope`, 90–92 DHT. `$goaway` bekommt nicht ID 7
(die hat `$invite`), sondern die nächste freie Protokoll-ID.

### ZB1 Bereich je Root: eine Form statt zwei

Beide Zweige haben „Roots mit Bereich“ gebaut: 4c.2 (`{"id", "groups"}`, für Einladungen)
und 4e.6 (`{"id", "scope": {"prefixes", "groups"}}`, Bereich je Root, 8.12).

**Befund (Sicherheit):** 4c.2 setzt je Gruppe des Bereichs ein Fact `allowed_group("g")` in
den Authorizer. Biscuit vertraut Facts im Authority-Block eines Tokens wie denen des
Authorizers; ein eingeschränkter Root (z. B. der Root eines Gegeneinladenden) kann also
`allowed_group("admins"); group("admins");` in sein eigenes Token schreiben und erhält alle
Rechte, die `access.datalog` der Gruppe `admins` gibt. 4e.6 vermeidet das mit Gruppen als
Konstanten in der Policy (8.12).

**Entschieden:**

1. **Form** wie 4e.6: `{"id": root-id, "scope": {"prefixes": [...], "groups": [...]}}`. Die
   Form `{"id", "groups"}` aus 4c.2 entfällt (nie veröffentlicht). Admin-API wie 4e.6
   (`admin.roots.info` 83, `admin.roots.scope` 84); das dritte Argument `groups` von
   `admin.roots.add` entfällt.
2. **Policies** wie 4e.6: jede Gruppe des Bereichs als Konstante, keine Facts. Test: ein
   Token eines Roots mit Bereich, das selbst `allowed_group(…)` oder ähnliche Facts
   mitbringt, erhält dadurch nichts.
3. **Bedeutung der zwei Listen** (vereint beide Zwecke):
   - `prefixes` begrenzen die **direkten Rechte** des Tokens (`right`, `right_prefix`): sie
     gelten nur für Methoden unter einem Präfix des Bereichs.
   - `groups` sind die Mitgliedschaften, die der Root bestätigen kann. Was eine Gruppe
     darf, sagt allein der Knoten in `access.datalog`; diese Gruppenrechte gelten für jede
     Methode außer `admin.*`.
   - `{"prefixes": [], "groups": G}` heißt also: Rechte nur über die Gruppen G, keine
     direkten. Das ist der Fall der Einladungen (Einladungs-Root mit `invite.groups`,
     Gegeneinladung mit `back-groups`, eigene Geräte).
4. **`admin.*`**: Tokens eines Roots mit Bereich erreichen nie `admin.roots.*` und
   `admin.config.set`; über Gruppen nie `admin.*`; andere `admin.*` nur mit einem Präfix,
   das selbst mit `admin.` beginnt (`""` zählt dafür nicht).
5. **Nachweis von Gruppen** (13.5) wie 4e.6: nur die Gruppen im Bereich zählen.

Abweichung von 4e.6: `{"prefixes": [], "groups": ["org:partner"]}` gewährt jetzt die
Gruppenrechte, die der Knoten `org:partner` in `access.datalog` gibt (vorher: nur
Mitgliedschaft). Der Knoten entscheidet das selbst; der Root kann nichts dazutun.

**Erledigt 2026-12-22** (SPEC 0.96, 8.12): eine Form in TS, Go und Rust; Authorizer
entscheidet im Code, welche Regeln gelten (`scopeRules`/`ScopeRules`/`scope_rules`: direkt,
Gruppen, beide oder keine) und hält je Root drei Policy-Varianten mit Gruppen als
Konstanten; `allowed_group`, `rootGroups` und `admin.roots.add … groups` sind entfernt.
Einladungs-Root und Roots eigener Geräte stehen mit `{"prefixes": [], "groups":
invite.groups}`. Vektoren: `authorizer.json` neu erzeugt (Abläufe aus `--groups`,
`--scopes`, `--extend-scope`; das Token mit `allowed_group($g) <- group($g)` erreicht weder
`admin.status` noch `status`), `config.json` (die Form `{"id", "groups"}` ist ein Fehler),
`schema.json`. Tests der Admin-API „Roots nur mit Gruppenrechten“ in allen drei Sprachen.

Befunde beim Zusammenführen:

| Nr. | Befund | Festlegung |
|---|---|---|
| ZBB1 | **IDs**: `admin.roots.info`/`.scope` hatten im Zweig 66/67, in `master` gehören 66–81 den Einladungen; das Manifest war ungültig (doppelte IDs). | 83/84 in allen drei Sprachen, SPEC 11.1. |
| ZBB2 | **`admin.roots.ls`**: 4c.2 lieferte Roots mit Bereich als Objekt. | Wieder nur Root-IDs (BR10); Bereiche zeigt `admin.roots.info`. Befehl und App lesen `admin.roots.info`. |
| ZBB4 | **Reste der alten Form**: Beim Zusammenführen mit 4f kam Masters `--group`-Zweig von `node roots add` (drittes Argument `groups`) ohne Konflikt zurück. | Entfernt; `--group` geht über den Bereich (`{"prefixes": [], "groups": […]}`), `cli/tests/cli.rs` prüft die Zeile `prefixes=- groups=chat,ops`. |
| ZBB5 | **Behoben 2026-12-22** (Annehmen über die bevorzugte Verbindung `nodeConnect`/`NodeConnect`/`manager_connect`, einmal neu bei `421`; im Test der Client mit As Schlüssel erst nach dem Ende von A, SPEC 5.2). Befund: `interop/invite.ts` bricht im ersten Paar ab (`accept ended early: 421 connection going away`), bei Wiederholung auch mit „A calls the group at B“. Der Pool (4f.2, `pool.ts` `settle`) schließt doppelte Verbindungen zum selben Peer mit `$goaway`; der Test verbindet einen Client mit As Schlüssel zu B, während die Knoten A und B schon verbunden sind, und ein laufendes `$invite` trifft die geschlossene Verbindung. | Gehört zu 4f; zu klären, ob `$invite` und andere laufende Aufrufe vor dem Schließen fertig werden (Gnadenfrist) oder der Test eigene Schlüssel braucht. Alle übrigen Interop-Prüfungen bestehen. |
| ZBB6 | **Behoben 2026-12-22** (Ursache im Produktcode, in allen drei Sprachen): `js/src/websocket.test.ts` „certificate reloads without restart“ scheiterte unter Windows je nach Checkout bei „new certificate“. Das Neuladen (WS17, WSB11) erkannte eine Änderung nur an der Änderungszeit (TS `mtimeMs`, Go `ModTime`, Rust `modified()`). Eine Kopie unter Windows (`copyFileSync`, `std::fs::copy`, beide `CopyFileW`) behält die Änderungszeit der Quelle, und `ws-leaf1.pem`/`ws-leaf2.pem` (Rust: `leaf1`/`leaf2` samt Schlüsseln) bekommen beim Checkout oft dieselbe Zeit, weil NTFS sie im groben Takt der Systemuhr setzt; dann sah der Knoten das neue Paar nie. In diesem Zweig hatten die Zertifikate gleiche, die Schlüssel verschiedene Zeiten (Test grün), in zwei anderen Worktrees beides gleich (Test rot). Mit gleich gesetzten Zeiten rot bei jedem Lauf. Im Betrieb trifft es ebenso `cp -p`, `rsync -t` und zwei Änderungen im selben Takt. Go verdeckte es im Test mit `Chtimes` eine Minute in die Zukunft. | Neuladen vergleicht jetzt vor jedem Handshake den **Inhalt** beider Dateien mit dem zuletzt gelesenen (`websocket.ts`, `websocket.go`, `websocket.rs`); ein Paar, das nicht lädt, wird erst nach der nächsten Änderung wieder versucht, eine kurz fehlende Datei lässt das alte gelten. SPEC 3.1 ergänzt (Änderung = Inhalt, SPEC 0.99). Go-Test jetzt mit der alten Änderungszeit statt `Chtimes` in die Zukunft (alter Code: rot bei „new certificate“, neuer 20/20) und mit halb geschriebenem Paar wie TS und Rust. TS 20/20 mit gleichen Zeiten, Rust `tls_*` 20/20 (dort haben alle vier Testdateien dieselbe Zeit). |
| ZBB3 | **Feld „Zonen“ beim Signieren** (4e.6e): `master` hat das alte Formular zum Ausstellen entfernt; Tokens entstehen in der App jetzt im Einladungsdialog für Personen, wo Zonen nicht passen. | Feld entfällt; Zonen-Tokens mit `alligator token issue … --group zone:ch`. Zonen in der Übersicht stehen jetzt in der Knotenzeile. Offen: eigener Dialog für Zonen-Tokens in der App. |

### ZB2 Zweig `plan-4c-einladungen`: nur der Befund EL56 kommt herüber

Zwei Sitzungen haben 4c gleichzeitig umgesetzt. In `master` steht die Umsetzung des Zweigs
`ipv6-4b6c` (4c.1–4c.6b mit EL1–EL25 und den Reihen IV, IA, IE, IC, IR, IG). Der Zweig
`plan-4c-einladungen` hat 4c.1–4c.5 ein zweites Mal gebaut, mit eigenen Festlegungen
EL26–EL55. Die beiden Umsetzungen passen nicht zusammen; der Zweig bleibt darum stehen und wird
nicht zusammengeführt. Herüber kommt nur sein Befund, der auch `master` betrifft:

**EL26 (dort EL56), erledigt 2026-12-22 (SPEC 0.97, 8.7): Tokens im HELLO je Gegenstelle.**
Umgesetzt in TS, Go und Rust: `heldFor`/`HeldFor`/`held_for` (zuerst die an P gebundenen nach
`held/<ref>.from` samt Geräten ohne `lost`, dann die ohne `.from`, höchstens 8), über
`tokensFor` in der RPC-Konfiguration für HELLO_I, HELLO_R (sobald HELLO_I die Peer-ID nennt),
`$token`, Hole Punching, Relay-Reservierung und die eigene Verbindung zum Relay (dort die
Auswahl für das Relay, auch wenn sie leer ist); `admin.tokens.put` legt nur dort vor, wo das
Token zur Auswahl gehört. Ein nicht lesbares `.from` zählt als ungebunden; über den lokalen
Transport (Befehl, App) gehen nur die ungebundenen. Tests: Auswahl mit 9 Einladenden, Geräten
und `lost`, höchstens 8; Ende zu Ende ein Knoten mit mehr als 8 Tokens auf Metadatenstufe 1,
der wählt und als Antwortender nur die passenden Refs zeigt (in allen drei Sprachen, Go und
Rust auch mit `$token` und HELLO_R; Rust zusätzlich der Relay-HELLO). Befund: Ein Knoten zeigt beim Wählen
alle Tokens aus `held/` im HELLO (`tokenRefsOf(setup.held)`). Mit Polsterung (Metadatenstufe
ab 1) sind höchstens 8 `token-refs` erlaubt. Wer von mehreren Knoten eingeladen wurde (oder
eigene Geräte hat), hält schnell mehr als 8 Tokens und kann dann nicht mehr wählen; außerdem
erfährt jede Gegenstelle die Refs aller gehaltenen Tokens. Vorschlag wie im Zweig: Beim Wählen
von P zuerst die Tokens, die für P gelten (in `master` aus `held/<ref>.from` bzw. `.root`),
dann die ohne Bindung an einen Knoten, nie die nur für andere Knoten, höchstens 8; dieselbe
Auswahl gibt `$token` heraus; die Verbindung zu einem Relay bekommt die Auswahl für das Relay.
Tests: ein Knoten mit 9 Tokens kann jeden Einladenden wählen. Umsetzen nach dem
Zusammenführen, in allen drei Sprachen.

### EL27 Wieder hinein nach langer Abwesenheit (offen, 2026-12-22)

**Befund:** War B länger offline, als sein Einladungs-Token gilt (`valid-s`), kommt B
nicht mehr allein zurück: Bei A ist B ohne gültiges Token nicht zugelassen (8.10), also
kann B `node.invite.renew` nicht aufrufen; `$invite` mit dem alten Code gibt das letzte
Token nur zurück, solange die Einlösung nicht abgelaufen ist; nach Frist bzw. letzter
Nutzung löscht A den Datensatz, sobald kein Token mehr gilt. B braucht dann eine neue
Einladung, obwohl A ihn weder gesperrt noch vergessen hat.

**Vorschlag:** Eine Nachfrist je Einladung (`grace-s`, Vorgabe z. B. 90 Tage, 0 = aus).
- A behält eine abgelaufene, nicht widerrufene Einlösung bis `until + grace-s` im
  Datensatz.
- `node.invite.renew` ist wie `$invite` auch vor der Zulassung erlaubt (Bremsen wie
  9.2), aber nur, wenn die per Noise authentifizierte Peer-ID eine solche Einlösung hat.
  Die Peer-ID ist der Beweis; der Code ist nicht nötig.
- Ergebnis wie beim Erneuern: neues Token mit denselben Gruppen (bzw. den geänderten,
  GR1), Frist jetzt + `valid-s`; Audit `invite` `renew-late <id>`.
- Mit `confirm` wartet A wie beim Einlösen auf einen Menschen (Vergleichszahl wie beim
  ersten Mal), damit ein lange verschwundenes Gerät nicht unbemerkt zurückkommt.
- Widerruf (`admin.invites.revoke`) und „Gerät verloren“ löschen die Einlösung sofort;
  dann hilft nur eine neue Einladung.
- B versucht das automatisch beim ersten Kontakt mit A, wenn ein Token aus `held/` mit
  `.from` abgelaufen ist; die App zeigt „Zugang abgelaufen, wird erneuert …“ bzw. „neue
  Einladung nötig“.
- Eigene Geräte (IG5): dasselbe bei jedem nicht verlorenen eigenen Gerät.

## 74. Schritt: Bereich je Root (übernommen in SPEC 0.96, vereinheitlicht nach ZB1)

**Geändert durch ZB1 (Abschnitt 73):** `prefixes` begrenzen nur die direkten Rechte, die
Gruppen des Bereichs geben ihre Rechte aus `access.datalog` für jede Methode außer `admin.*`
(BR2, BR4, BR5); `admin.*` nur mit einem Präfix, der mit `admin.` beginnt (BR6). Die Texte
unten sind der Stand vor dem Zusammenführen; verbindlich ist SPEC 8.12.

Wunsch (2026-12-22): „Bereiche je Root jetzt planen“, Folgeschritt aus 4e.6 (GZ6). Name
`scope` („Bereich“), nicht „friends“ (in 1.x hieß das Vollzugriff ohne Token, 8.1).

**Befund**: `roots` in `node.json` enthält nur Root-IDs (11.4). Jeder eingetragene Root kann
Tokens mit beliebigen Rechten ausstellen (`right_prefix("")`, 8.3) und beliebige Gruppen
bestätigen, für die Rechte aus `access.datalog` (8.4) und für die Auswahl beim verteilten
Aufruf (4e.6). Wer einen Partner-Root einträgt, damit dessen Knoten einige Methoden aufrufen
dürfen, gibt ihm damit fast alles. Im Code kennt jedes geprüfte Token schon seinen Root
(`StoredToken.root` in `authorizer.ts`, entsprechend in Go und Rust).

**Ziele**

- Der Betreiber eines Knotens legt je Root fest, **was** dessen Tokens bei ihm bewirken
  können: unter welchen Methoden Rechte gelten und welche Gruppen zählen.
- Ein beschränkter Root kann die Grenze nicht umgehen, weder mit eigenen Facts im Token
  noch über Gruppen, Präfixe oder die Admin-API.
- Nur lokal beim Knoten: keine Änderung an Tokens, am Protokoll oder an der
  Protokollversion. Roots stellen Tokens aus wie bisher; verschiedene Knoten dürfen
  denselben Root verschieden beschränken.
- Bestehende `node.json` bleiben gültig und bedeuten dasselbe (ohne Bereich = unbeschränkt).
- Löst für 4e.6 das Problem der Partner- und Organisations-Roots: `trustGroupsFrom` (GZ6)
  wird damit meist überflüssig, bleibt aber.

### Festlegungen

| Nr. | Thema | Festlegung |
|---|---|---|
| BR1 | Form in `node.json` | Ein Eintrag in `roots` ist wie bisher eine Root-ID in Textform (unbeschränkt) **oder** ein Objekt `{"id": root-id, "scope": {"prefixes": [* name], "groups": [* name]}}`. Beispiel: `"roots": ["ed01…", {"id": "ed01…", "scope": {"prefixes": ["rechnen."], "groups": ["org:partner"]}}]`. Ein Objekt ohne `scope` ist erlaubt und heißt unbeschränkt; in der geprüften Konfiguration (Vektoren, `admin.config.get`, Zurückschreiben) steht ein unbeschränkter Root immer als Text, ein beschränkter immer als Objekt mit beiden Listen (wie Y5), damit TS, Go und Rust ohne Sonderfall vergleichen. |
| BR2 | Bedeutung der Listen | Der Bereich ist eine **Positivliste**. `prefixes`: Tokens dieses Roots erlauben nur Methoden, die mit einem dieser Präfixe beginnen, egal ob über `right`, `right_prefix` oder eine Gruppe (`""` = alle Methoden, wie `right_prefix("")`). `groups`: nur diese Gruppen zählen, für Rechte aus `access.datalog` (8.4) und als Nachweis beim verteilten Aufruf (GZ3–GZ6); andere `group`-Facts eines Tokens dieses Roots wirken nicht. Fehlt eine Liste oder ist sie leer, ist in dieser Hinsicht **nichts** erlaubt; z. B. `{"groups": ["org:partner"]}` ohne `prefixes`: der Root bestätigt nur die Mitgliedschaft (für 4e.6), gewährt aber keine Rechte. Gruppen werden als ganzer Name verglichen (GZ1), Präfixe wie bei `right_prefix`. |
| BR3 | Grenzen und Fehler | Höchstens 32 Präfixe und 32 Gruppen; Präfixe sind Namen nach 8.3 (`""` erlaubt), Gruppen nach GZ1 (nicht leer). Fehler mit Pfad: Eintrag weder Text noch Objekt `roots[i]` `type`; `roots[i].id` wie bisher (`format`, `profile`, `missing`); dieselbe ID zweimal, auch in beiden Formen, `duplicate`; `roots[i].scope` kein Objekt `type`; unbekannter Schlüssel `roots[i].x` bzw. `roots[i].scope.x` `unknown`; Listeneintrag falsch `roots[i].scope.prefixes[j]` bzw. `…groups[j]` `format`, doppelt `duplicate`, zu viele `range`. Warnung (kein Fehler) bei `prefixes` mit `""`: für Methoden dann unbeschränkt. |
| BR4 | Prüfung der Methoden | Vor der Auswertung eines Tokens prüft der Authorizer im Code, ob der Methodenname mit einem Präfix aus dem Bereich seines Roots beginnt; sonst wird das Token für diesen Aufruf übersprungen (keine Auswertung, kein `allow`). Im Code, nicht in Datalog: billig, in allen Sprachen gleich, und kein Fact im Token kann es beeinflussen. Das gilt für alle Methoden, auch `$lookup` (fremde Records, 7.1) und `node.*`; `node.load.*` nach L10 prüft „mindestens eine Anwendungsmethode“ über dieselbe Auswertung, der Bereich wirkt dort also mit. |
| BR5 | Prüfung der Gruppen | Für Tokens eines beschränkten Roots nimmt der Authorizer statt der Policies aus 8.5 eine Variante, in der die beiden Regeln über Gruppen die erlaubten Gruppen als feste Menge in der Policy enthalten: `allow if peer($p), holder($p), method($m), group($g), {"org:partner"}.contains($g), group_right($g, $m);` (ebenso für `group_prefix`). Ohne Gruppen im Bereich fallen beide Regeln weg (eine leere Menge ist in 8.2 nicht erlaubt). **Nicht** über Facts wie `scope_group(…)`: Facts im Authority-Block gelten wie die des Authorizers, ein beschränkter Root könnte sie selbst ins Token schreiben. Eine Menge in der Policy kann kein Token ändern. Die Policies je Root erzeugt der Authorizer einmal und hält sie, bis sich der Bereich ändert. |
| BR6 | Übernahme-Schutz | Tokens eines beschränkten Roots erlauben **nie** die Methoden unter Übernahme-Schutz (11.1: `admin.roots.*`, `admin.config.set`), auch nicht mit `adminRemote` und passendem Präfix. Sonst könnte ein beschränkter Root sich über `admin.roots.scope` selbst entgrenzen. Übrige `admin.*` nur, wenn der Bereich sie über ein Präfix enthält (z. B. `admin.status` mit `"admin.status"`). |
| BR7 | Zulassung und Widerruf | Unverändert: Ein gültiges Token eines beschränkten Roots lässt den Peer zu (8.10), auch mit leeren Listen (dann darf er nur `$manifest`, `$describe` und, was ohne Recht geht). Entschieden 2026-12-22: Zulassung bleibt eine Frage der Signatur; wer einen Root gar nicht zulassen will, trägt ihn nicht ein (kein `"admit": false`). Widerrufe, `$revocations`, Siegel (8.11), Token-Speicher und Obergrenzen gelten wie bisher. Der eigene Schlüssel (8.1) ist immer unbeschränkt und steht nicht in `roots`. |
| BR8 | Änderungen wirken sofort | Ändert sich ein Bereich (Admin-API oder Neustart), leert der Authorizer den Entscheidungs-Cache (8.5) und den Zwischenspeicher der Gruppen (GZ5); geladene Tokens bleiben geladen, der Bereich wird bei jeder Entscheidung angewandt. |
| BR9 | Zusammenspiel mit 4e.6 | `peerGroups` (GZ4) zählt von jedem Token nur die Gruppen im Bereich seines Roots, danach wirkt `trustGroupsFrom` (GZ6) wie bisher; beide müssen eine Gruppe zulassen. Empfehlung in der Hilfe: Partner- und Organisations-Roots mit Bereich eintragen statt mit `trustGroupsFrom` zu arbeiten. Der Hinweis „mehrere Roots“ aus GZ6 erscheint nur noch, wenn mindestens zwei Roots **unbeschränkt** Gruppen bestätigen können (ohne den eigenen Schlüssel). |
| BR10 | Admin-API | `admin.roots.ls` bleibt (`[* root-id]`), damit ältere Werkzeuge weiter gehen. Neu: `admin.roots.info` kind 0 `[]` → `[* root-info]` mit `root-info = {"id": root-id, ? "scope": {"prefixes": [* tstr], "groups": [* tstr]}}`, nach ID sortiert; `admin.roots.scope` kind 0 `[root-id, scope / null]` → `null` setzt bzw. entfernt (`null` = unbeschränkt) den Bereich, `ERROR 404` bei unbekanntem Root, `ERROR 400` bei falschem Bereich (mit den Befunden aus BR3). `admin.roots.add` bekommt ein optionales drittes Argument `scope` (davor `root-pq-key` oder `null`); es gilt nur für einen neuen Root, bei einem vorhandenen bleibt alles, wie es ist (kein stilles Erweitern). Beide neuen Methoden stehen unter Übernahme-Schutz (beginnen mit `admin.roots.`). IDs: die nächsten freien Admin-IDs, beim Umsetzen in 11.1 festgelegt. Anhang C: `root-info`, `scope`. |
| BR11 | Befehl und App | `alligator node roots ls` zeigt den Bereich; `node roots add <id> [--prefix p]… [--group g]…` (mit einer der beiden Optionen beschränkt, sonst unbeschränkt); `node roots scope <id> [--prefix p]… [--group g]… \| --all` (`--all` = unbeschränkt); `node init --root` bleibt unbeschränkt. App, Bereich „Zugang“ → Roots: Spalte „Bereich“ („alles“ oder die Präfixe und Gruppen), Bearbeiten mit zwei Listen, Hinweis beim Hinzufügen eines fremden Roots: „Bereich festlegen? Ohne Bereich kann dieser Root alle Rechte vergeben.“ |
| BR12 | Ältere Versionen | Ein Knoten vor diesem Schritt liest ein Objekt in `roots` als Fehler `type` und startet nicht (sicher: er läuft nie ohne die Grenze). Wer zurückgeht, entfernt die Bereiche vorher (dann gelten die Roots unbeschränkt). Ältere Admin-Werkzeuge sehen über `admin.roots.ls` weiter alle Roots, aber keine Bereiche; `admin.roots.info` und `.scope` beantworten ältere Knoten mit `404`. |
| BR13 | Datenschutz | Der Bereich bleibt beim Knoten: Er geht in kein HELLO, keinen Record und keine Antwort an Peers, nur in die Admin-API. Er nennt Methoden-Präfixe und Gruppennamen, keine Personen (8.3). |

### Beispiel

Knoten einer Klinik. Eigener Root unbeschränkt; Root eines Rechenzentrums, das nur
`rechnen.*` aufrufen und seine Server als `zone:ch` bestätigen darf; Root eines Partners,
der nur Mitgliedschaften in `org:partner` bestätigt:

```json
"roots": [
  "ed01…eigener",
  {"id": "ed01…rz", "scope": {"prefixes": ["rechnen."], "groups": ["zone:ch"]}},
  {"id": "ed01…partner", "scope": {"prefixes": [], "groups": ["org:partner"]}}
]
```

- Ein Token des Rechenzentrums mit `right_prefix("")` erlaubt nur `rechnen.*` (BR4).
- Ein Token des Partners mit `group("admins")` bringt nichts: `admins` ist nicht in seinem
  Bereich (BR5); mit `group("zone:ch")` bestätigt er keine Zone (BR9).
- Kein Token der beiden kann `admin.roots.*` oder `admin.config.set` aufrufen (BR6).

### Schritte mit Prüfkriterien

| Schritt | Inhalt | Geprüft, wenn |
|---|---|---|
| Konfiguration | Form, Prüfung und Schreiben von `roots` mit Bereich (BR1–BR3, BR12) in TS, Go und Rust; JSON-Schema in Rust (Editor der App). | Neue Fälle in `vectors/config.json`: Text, Objekt ohne `scope`, mit beiden Listen, nur `groups`, leere Listen, `""` als Präfix (Warnung), doppelte ID in beiden Formen, unbekannter Schlüssel, falscher Name, 33 Präfixe, kein Objekt; geprüfte Form nach BR1 in allen drei Sprachen gleich; alle bisherigen Fälle unverändert.  **Erledigt 2026-12-22**: in TS, Go und Rust (`checkRootScope`/`CheckRootScope`/`check_root_scope`), geprüfte Form nach BR1; `vectors/config.json` 85 Fälle (11 neu); JSON-Schema der App erlaubt Objekte. |
| Authorizer | Methoden-Prüfung im Code (BR4), Policies je Root mit fester Menge (BR5), Übernahme-Schutz (BR6), Cache leeren (BR8), Gruppen in `peerGroups` (BR9). | Neue Fälle in `vectors/authorizer.json` (alle Sprachen gleich): `right` im und außerhalb des Bereichs; `right_prefix("")` eines beschränkten Roots nur im Bereich; Gruppe im Bereich mit `group_right` → erlaubt; Gruppe außerhalb → verboten; Methode über eine erlaubte Gruppe, aber außerhalb der Präfixe → verboten; Token mit eigenem Fact `scope_group("admins")` bzw. ähnlichen Facts → keine Wirkung; leere Listen → zugelassen, aber jeder Aufruf `403`; `admin.roots.add` mit `right("admin.roots.add")`, `adminRemote` und Präfix `admin.` → verboten; eigener Root unbeschränkt; Bereich ändern leert den Cache; `peerGroups` nur mit Gruppen im Bereich.  **Erledigt 2026-12-22**: `inScope`/`scopePolicies`/`setRootScope` in allen drei Sprachen, dazu BRB1; Vektoren im Modus `--scopes` von `js/examples/authorizer-vectors.ts` (Szenario „Scope of a root (BR4–BR9)“), gleich in TS, Go und Rust. |
| Admin-API, Befehl, App | `admin.roots.info`, `admin.roots.scope`, drittes Argument von `admin.roots.add` (BR10); Befehle und App (BR11). | Tests der Admin-API in allen drei Sprachen (setzen, entfernen, `404`, `400` mit Befunden, `add` auf vorhandenen Root ändert nichts, Übernahme-Schutz über das Netz); `cli/tests/cli.rs` für `roots ls/add/scope`; UI-Tests für Spalte, Bearbeiten und Hinweis; in der echten App einen Root mit Bereich anlegen und einen Aufruf außerhalb mit `403` sehen.  **Erledigt 2026-12-22**: Admin-API wie beschrieben in TS, Go und Rust (Tests „scopes of roots“ / `TestRootScopes` / `root_scopes`, IDs nach BRB2); `node roots ls/add/scope` mit Test gegen einen TS-Knoten in `cli/tests/cli.rs`; App: Spalte „Bereich“, Bearbeiten, Hinweis (UI 60/60), Rust-Teil gegen einen echten Knoten (`streams_and_admin_ops`). Offen: der Blick in die laufende App (BRB4). |
| Interop | Knoten in TS, Go und Rust mit einem beschränkten Partner-Root. | `interop/run.ts`: Aufrufer mit Token des Partner-Roots erreicht in allen drei Sprachen nur die Methoden im Bereich, Gruppe außerhalb wirkt nicht, verteilter Aufruf mit `zone:ch` wählt keinen Knoten, dessen Zone nur ein Root ohne `zone:ch` im Bereich bestätigt; dieselbe Zeile in allen drei Sprachen.  **Erledigt 2026-12-22**: `interop/run.ts` „Scope per root“: Server in TS, Go und Rust mit einem Partner-Root als einzigem Root, je drei Bereiche, Zeile `wide=ok noEcho=echo noGroup=kontakte.put` für alle neun Paare; `interop/balance.ts` „Scope per root (BR9)“ mit BRB3. |
| Übernahme | SPEC 8.1 (beschränkte Roots), 8.4 (Gruppen nur im Bereich), 8.5 (Prüfung im Code und Policies je Root), 8.10 (Zulassung unverändert), 11.1 (Übernahme-Schutz, neue Methoden), 11.4 (`roots`), 13.5 (Nachweis der Gruppen), Anhang C, A.5, Anhang D. | Abschnitt hier mit „übernommen in SPEC …“ markiert.  **Erledigt 2026-12-22**: übernommen in SPEC 0.96 als eigener Abschnitt 8.12 mit Verweisen aus 8.1, 8.4, 8.5, 8.10 und 13.5; 11.1, 11.4, Anhang C, A.5, Anhang D. |

Reihenfolge: nach 4e.6b (dort entsteht `peerGroups`); Konfiguration und Authorizer
unabhängig voneinander, Admin-API danach, Interop zuletzt.

### Befunde der Umsetzung

| Nr. | Befund | Festlegung |
|---|---|---|
| BRB1 | **Menge in der Policy**: `{"org:partner"}.contains($g)` aus BR5 braucht ein Mengen-Literal; Mengen stehen nicht im Sprachumfang aus 8.2, und die Policies des Knotens sollen darin bleiben. | Je Gruppe des Bereichs zwei Regeln mit der Gruppe als Konstante (`group("org:partner"), group_right("org:partner", $m)`). Gleiche Wirkung, kein Token kann sie ändern; so in SPEC 8.12. |
| BRB2 | **IDs**: Die „nächsten freien Admin-IDs“ (BR10) sind nicht 57/58: 57–65 sind für `node.load.*`, `node.nat.*` und `node.relay.*` vergeben. | `admin.roots.info` 66, `admin.roots.scope` 67 (SPEC 11.1). Beim Zusammenführen mit `master` belegt (Einladungen 66–81): jetzt **83 und 84** (ZB1, DQ1). |
| BRB3 | **Interop des Aufrufers**: Die Test-Peers kannten für den verteilten Aufruf nur einen Root (`--root`). | Neue Option `--scoped-root <hex>=<g1,g2>` in allen drei Test-Peers: ein weiterer Root mit Bereich `{prefixes: [], groups: […]}`. Fremdes `zone:ch` zählt nur, wenn `zone:ch` in seinem Bereich steht. |
| BRB4 | **Ältere Knoten**: `admin.roots.info` antwortet einem älteren Knoten mit `404` (BR12). | Befehl und App fallen dann auf `admin.roots.ls` zurück (ohne Bereiche). Der Blick in die laufende App (Root mit Bereich anlegen, Aufruf außerhalb `403`) steht noch aus; Rust-Teil der App und Oberfläche sind getestet. |

### Später (entschieden 2026-12-22)

- **Höchstdauer je Root**: Ein Bereich soll später eine kürzere Höchstdauer der Tokens dieses
  Roots erzwingen können (z. B. 7 statt 90 Tage), als eigener Schlüssel im Bereich (`maxDays`).
  Gefahrlos nachrüstbar: Unbekannte Schlüssel im Bereich sind ein Fehler (BR3), ältere Knoten
  laufen also nie ohne die Grenze.

### Offene Fragen

Keine (alle entschieden 2026-12-22).

## 75. Offene Architekturfragen

### DK1 Delegationsketten statt fremder Roots mit Bereich (offen, 2026-12-22)

**Heute:** Wer einem fremden Aussteller (z. B. dem Admin eines Partners) Rechte bei sich
geben will, trägt dessen Root in `roots` ein und begrenzt ihn mit `scope` (`prefixes`,
`groups`, ZB1). Der Bereich steht in der Konfiguration des Knotens, nicht in einem
signierten Token. Ebenso arbeiten Einladungs-Roots (`invite.groups`) und eigene Geräte
(gegenseitig eingetragene Roots mit Bereich). Das Sicherheitsloch aus ZB1 (ein Root mit
Bereich schrieb sich Gruppen als Fact ins eigene Token) zeigt, wie leicht diese Form
falsch umgesetzt wird.

**Idee (wie UCAN bzw. SPKI/SDSI):** Der Knoten stellt dem Partner-Admin ein Token aus, das
das Weitergeben erlaubt, z. B. `delegate_prefix("shop.")` mit Ablauf. Der Partner hängt
einen Block an, der einen neuen Inhaber nennt und die Rechte höchstens einengt. Der Knoten
prüft die Kette bis zum eigenen Schlüssel bzw. einem eigenen Root.

- Der Partner steht nicht in `roots`; der Bereich ist vom Knoten signiert statt
  konfiguriert.
- Läuft das Token des Partners ab oder wird es widerrufen, endet alles, was er
  weitergegeben hat.
- Einladungs-Roots und eigene Geräte könnten denselben Weg nehmen (Einladung = Token mit
  Weitergaberecht für genau eine Einlösung), statt eigener Roots mit Bereich.

**Offene Punkte:**
1. Biscuit-Blöcke dürfen Rechte nur einengen; ein Wechsel von `holder` je Block gibt es
   so nicht. Nötig: eine Regel, dass im Block n+1 der Inhaber aus Block n die
   Weitergabe signiert (Third-Party-Block oder eigener Kettenblock), und dass `holder`
   nur aus dem letzten Block gilt.
2. Länge der Kette begrenzen (z. B. höchstens 4 Glieder) und Größe im HELLO/`$token`.
3. Widerruf einzelner Glieder (Revocation-ID je Block ist bei Biscuit vorhanden).
4. Profil `pq`: Siegel über die ganze Kette oder je Glied (8.11).
5. Übergang: `roots` mit `scope` bleiben gültig, bis alle Implementierungen Ketten
   können; Vektoren in `vectors/authorizer.json`.

**Bewertung:** Kein Fehler im heutigen Modell, sondern eine mögliche Vereinfachung mit
stärkerer Sicherheit. Erst nach 4f und EL26 genauer planen; vorher prüfen, ob die
Biscuit-Bibliotheken (A.3) Third-Party-Blöcke in allen drei Sprachen gleich können.

### MV1 Methoden umbenennen und weiterentwickeln (offen, 2026-12-22)

**Befund:** Die SPEC sagt, wie IDs stabil bleiben (7), aber nicht, wie eine Anwendung
eine Methode umbenennt oder ihre Argumente ändert. Der Name ist der dauerhafte Schlüssel:
Aufrufer finden die ID über das Manifest, Tokens nennen Namen (`right`, `right_prefix`),
`access.datalog` ebenso. Eine Umbenennung ist darum „alte Methode weg, neue da“:

- Alte Aufrufer bekommen `ERROR 404`.
- Tokens mit `right("alt")` decken die neue Methode nicht; Tokens mit `right_prefix`
  oder Gruppen nur, wenn der Präfix gleich bleibt bzw. `access.datalog` angepasst wird.
- Ändern sich nur die Argumente, merkt der Aufrufer es erst am `ERROR 400`.

**Vorschlag:**
1. SPEC 7 bekommt einen Abschnitt „Methoden weiterentwickeln“ (SOLL-Regeln):
   - Argumente nur hinten und optional (`"opt": true`) ergänzen; sonst neuer Name.
   - Neuer Name mit Version am Ende (`shop.order.v2`), alte Methode eine Übergangszeit
     parallel anbieten (zwei Einträge im Manifest, ein Handler).
   - Rechte über Präfixe und Gruppen vergeben, damit neue Fassungen ohne neue Tokens
     erreichbar sind; `right("…")` nur für Einzelfälle und den Übernahme-Schutz (11.1).
2. `$describe` bekommt optional `"replacedBy": tstr` (und `"deprecated": true`); der
   Befehl `alligator` und die App warnen beim Aufruf und zeigen den Nachfolger.
3. Bibliotheken: Hilfsfunktion zum Registrieren eines Handlers unter einem zweiten Namen
   (Alias) mit `replacedBy`; Vektoren in `vectors/schema.json`.
4. Kein Versionsfeld im Protokoll und keine Aushandlung: Das Manifest zeigt ohnehin,
   was ein Knoten kann.

Gilt auch für die eigenen `admin.*`/`node.*`-Methoden (die Präfixe bleiben, siehe
Entscheidung 2026-12-21; es geht nur um die Namen dahinter).

### GR1 Gruppen eines einzelnen Peers ändern, ohne Handarbeit (offen, 2026-12-22)

**Befund:** Was eine Gruppe darf, ändert `admin.groups.set` sofort für alle Mitglieder,
ohne neue Tokens. Wer aber in welcher Gruppe ist, steht im Token. Einen einzelnen Peer
aus einer Gruppe nehmen oder ihm eine dazugeben heißt heute: Token widerrufen
(`admin.invites.revoke` bzw. `admin.revocations.put`) und ein neues ausstellen und
übergeben. `node.invite.renew` gibt immer dieselben Gruppen wie bisher.

**Vorschlag:** `admin.invites.regroup [id, peer-id, [* name]]` ändert die Gruppen einer
Einlösung im Datensatz und widerruft das laufende Token sofort. Der Peer bekommt beim
nächsten `node.invite.renew` (auch wenn noch nicht fällig, weil sein Token widerrufen
ist) ein Token mit den neuen Gruppen; bis dahin ist er ohne diese Rechte. Optional
meldet A dem Peer über eine offene Verbindung, dass er erneuern soll. Für Tokens ohne
Einladung bleibt es beim Widerrufen und neu Ausstellen.

**Ergänzung GR1: Einzelrechte je Peer am Knoten (`peer_right`, Vorschlag 2026-12-22).**
Heute braucht ein dauerhaftes, änderbares Einzelrecht eine „persönliche Gruppe“
(`group("person-anna")` im Token, Rechte in `access.datalog`). Das funktioniert ohne
Änderung, ist aber ein Kunstgriff (Gruppe mit einem Mitglied). Vorschlag:

- `access.datalog` erlaubt zusätzlich `peer_right(hex:<peer-id>, "m");` und
  `peer_prefix(hex:<peer-id>, "p");` (Grammatik 8.4 um `hex:`-Wert erweitern; Peer-ID
  34 bzw. 68 Byte).
- Neue Policies in 8.5, nach den Gruppen:
  `allow if peer($p), holder($p), method($m), peer_right($p, $m);` und
  `allow if peer($p), holder($p), method($m), peer_prefix($p, $x), $m.starts_with($x);`
  Sie greifen nur zusammen mit einem gültigen Token des Peers (`holder($p)` aus dem
  Authority-Block): Ablauf, Widerruf und PQ-Siegel bleiben die Grundlage, die Regel
  „Rechte nur über Tokens“ (8.1) gilt weiter. Es ist keine Liste von Freunden: Ohne Token
  bewirkt ein Eintrag nichts.
- Nie für `admin.roots.*` und `admin.config.set` (Übernahme-Schutz, 11.1), wie Gruppen.
  Für Roots mit Bereich (ZB1) zählen `peer_*` wie Gruppenrechte nicht für `admin.*`.
- Admin-API: `admin.peers.rights [peer-id]`, `admin.peers.grant [peer-id, [* methode],
  [* präfix]]` (ersetzt die Einträge des Peers ganz), `admin.peers.revoke [peer-id]`;
  IDs nach dem Zusammenführen vergeben. Die App zeigt sie als „Einzelrechte“ bei der
  Person, nicht als Gruppe.
- Grenzen: zählt mit den Gruppen-Facts gegen die 10 000 Facts von `access.datalog`.
- Vektoren: `vectors/authorizer.json` (Recht greift nur mit gültigem Token, nicht nach
  Widerruf, nicht für fremde Peer-ID, nie für den Übernahme-Schutz), `config.json`
  (Parser von `access.datalog`).

### UZ1 Umzug einer Peer-ID bei Schlüssel- oder Verfahrenswechsel (Idee, 2026-12-23)

Nur eine Idee auf Wunsch des Nutzers: nicht eingeplant, nicht in der SPEC.

**Heute:** Ein neuer Schlüssel ergibt immer eine neue Peer-ID (SPEC 1). Das Präfix lässt neue
Verfahren zu, und das Vertrauen hängt an den Roots. Was andere Knoten zur alten ID verwalten,
geht aber nicht mit: Tokens aus Einladungen, Gegen-Tokens, eigene Geräte, Einträge in
`node.json`. Das muss man heute von Hand neu ausstellen lassen.

**Idee:** Der alte Schlüssel signiert „meine neue Peer-ID ist X“ (mit Zeit und Ablauf, im Profil
`pq` an die ganze neue ID gebunden), die neue ID signiert gegen. Ein Knoten, der der alten ID
Rechte gegeben hat, kann sie nach der Prüfung übertragen: neue Tokens ausstellen, `node.json`
anpassen, die alten Tokens widerrufen.

**Offen:**

- Automatisch oder erst nach einer Rückfrage beim Nutzer?
- **Gestohlener Schlüssel:** Ein Dieb könnte ebenso „umziehen“. Der Umzug taugt also nur, solange
  der alte Schlüssel gut ist, und gilt nie gegen einen Widerruf. Nach einem Diebstahl bleibt es
  beim Weg aus SPEC 9.4.
- **Wer signiert im Profil `pq`?** Ein Peer hat dort Ed25519 und ML-KEM; mit ML-KEM lässt sich
  nicht signieren. Die Signatur des alten Schlüssels wäre also nur klassisch, und wer Ed25519
  bricht, könnte Umzüge fälschen. Auswege: nur vor diesem Zeitpunkt nutzen, oder den Umzug nur
  über eine offene Verbindung der alten ID annehmen (die ist mit ML-KEM authentisiert, SPEC 4.1).
- Verteilung: direkt an bekannte Peers, im Adress-Record oder über ein Relay. Nur der erste Weg
  passt zu einer offenen Verbindung.

**Zeitpunkt:** erst, wenn ein Wechsel des Verfahrens absehbar ist, spätestens vor 2030 (Entwurf
NIST IR 8547: Ed25519 und X25519 ab 2030 veraltet).

### QU1 QUIC ohne doppelte Verschlüsselung (Vorschlag für Phase 7, 2026-12-23)

Frage des Nutzers. QUIC schreibt TLS 1.3 vor; mit Noise darin wäre jedes Byte zweimal
verschlüsselt. Schwerer wiegt: Eine Noise-Sitzung zählt ihre Nachrichten der Reihe nach, sie
passt also nur auf einen Stream, und der Vorteil von QUIC (ein verlorenes Paket hält nur einen
Aufruf auf) wäre weg.

| Weg | Bewertung |
|---|---|
| (a) **Noise statt TLS** in QUIC (nQUIC, 2019) | Technisch möglich, aber nicht in allen drei Sprachen: Rust (`quinn`) lässt den Handshake austauschen, die Pakete dafür sind Vorabversionen oder alt; in Go und Node.js ist TLS fest eingebaut; Browser (WebTransport) verlangen TLS. |
| (b) **Noise nur für den Handshake**, danach verschlüsselt QUIC allein | **Vorschlag.** Der erste Stream trägt den Handshake aus SPEC 4 samt HELLO; in seinen Prologue geht ein Wert aus der TLS-Sitzung ein (Exporter, RFC 8446 7.5). Damit gilt die geprüfte Peer-ID für genau diese TLS-Verbindung, ein Angreifer in der Mitte fällt auf. Danach laufen die Frames ohne Noise, jeder Aufruf auf eigenem Stream. |
| (c) Beides behalten | Einfachster Bau, doppelte Arbeit, nur ein Stream. |
| (d) **Selbstsigniertes Zertifikat mit der Peer-ID**, Noise entfällt (Frage des Nutzers) | In `classic` möglich und einfach: Der Peer-Schlüssel signiert das Zertifikat, beide Seiten prüfen es gegen die Peer-ID. Reicht aber nicht für alles: In `pq` fehlt der Beweis mit ML-KEM (ein Zertifikat braucht eine Signatur, der Peer hat nur Ed25519); Browser prüfen keine eigenen Zertifikate dieser Art und zeigen kein eigenes; ein Knoten verriete seine Peer-ID jedem, der sich verbindet, während er heute still bleibt (SPEC 4); die Trennung der Netze über `appKey` müsste neu gebaut werden. (b) deckt alles mit einem Weg ab. |

- Profil `pq`: Vertraulichkeit käme dann allein aus TLS. Es MUSS dort den hybriden Austausch
  `X25519MLKEM768` verwenden, sonst wird die Verbindung abgelehnt; die Authentisierung mit ML-KEM
  bleibt im Noise-Handshake.
- Vor dem Bau prüfen: Exporter in Browsern (`exportKeyingMaterial` bisher in Firefox belegt;
  sonst den Hash des Zertifikats in den Prologue), Stand von `node:quic` (Ende 2026 noch
  experimentell), Padding (SPEC 5.3) ohne Noise-Rahmen, und ob die Zertifikate etwas über den
  Knoten verraten (Wegwerf-Schlüssel, kein Name).

Andere Protokolle über UDP (Fragen des Nutzers, 2026-12-23; nach Kenntnisstand, nicht gemessen):

| Protokoll | Bewertung |
|---|---|
| UDX (Holepunch) | Mehrere Streams, ohne eigene Verschlüsselung, also mit Noise nur einmal verschlüsselt. Aber kein Standard, nicht im Browser, Bibliothek vor allem in C mit Anbindung für Node.js. Für Rust gibt es `udx` 0.2.0 (Übertragung der C-Bibliothek, Pflege unklar), für Go nichts gefunden (nachgesehen 2026-12-24). Auch hier hält ein verlorenes Paket seinen Stream auf. |
| µTP | Für Downloads im Hintergrund gebaut, weicht anderem Verkehr aus; ein Stream je Verbindung, keine Verschlüsselung. |
| KCP | Wenig Verzögerung: schickt Verlorenes sehr früh noch einmal und braucht dafür mehr Bandbreite. Ein Stream, in der Grundform weder Verschlüsselung noch Verbindungsaufbau, nicht im Browser. Höchstens für Spiele oder Live-Steuerung. |
| SCTP über DTLS (WebRTC) | Browser können damit direkt miteinander sprechen. Aufwendiger Aufbau (ICE, SDP), wieder doppelt verschlüsselt. Nur erwägen, wenn Browser zu Browser gefragt ist. |
| WireGuard | Kein Transport für Aufrufe, sondern ein VPN zwischen Rechnern (ebenfalls Noise IK). Braucht Rechte am System, überträgt nur Pakete ohne Streams, nicht im Browser. Darunter benutzen lässt es sich schon heute: die private Adresse als `/ip4/…/tcp/…` eintragen. |

Es bleibt bei QUIC: Standard, für Go und Rust erprobt, und WebTransport im Browser baut darauf auf.

Idee dazu, **eigener Transport** (Frage des Nutzers, 2026-12-23: µTP, UDX oder KCP zusätzlich, je nach
Anwendungsfall): Der Handshake nimmt schon jeden zuverlässigen Byte-Stream (Go `net.Conn`, Rust
`IoStream`, TS `Socket`), nur `node.json`, Multiaddr und die Verbindungssuche des Knotens kennen
keine eigenen. Statt solche Protokolle selbst mitzuliefern (je drei Sprachen, Tests, Lücken schließen),
könnte ein Programm beim Start des Knotens einen eigenen Transport anmelden: Name in der Multiaddr,
wählen, lauschen. Peer-ID, Verschlüsselung, Tokens und Grenzen bleiben gleich. Erst nach QUIC
entscheiden, weil es die meisten Fälle abdeckt: Dateien und Aufrufe auf getrennten Streams, für
Live-Daten später Datagramme (RFC 9221).

### QU2 Eigener UDP-Kanal für Spiele und Live-Daten (Idee, 2026-12-24, Ausweg zu QU3)

Fragen des Nutzers: ob man Alligator für Spiele nehmen kann und ob es etwas Besseres als QUIC ohne TLS gibt; danach „UDP-Kanal für
Spiele als Idee im Plan notieren“. Seit dem Entscheid zu QU3 (unten) ist er nur noch der Ausweg, falls
Datagramme in QUIC in einer der drei Sprachen nicht gut genug laufen. Entschieden wird das in QU.1. Nichts davon steht in der SPEC.

**Zweck:** Position, Bewegung, Sprache oder Fernsteuerung: Es zählt nur der neueste Wert. Über TCP, UDX und einen
QUIC-Stream hält ein verlorenes Paket alles dahinter auf, hier käme einfach das nächste. Alles, was ankommen muss
(Punkte, Chat, Käufe), bleibt auf der normalen Verbindung.

| Punkt | Vorschlag |
|---|---|
| Aufbau | Zwei Knoten sind schon über Alligator verbunden. Aus dieser Noise-Sitzung leiten beide je Richtung einen eigenen Schlüssel ab; ein zweiter Handshake entfällt, und `pq` schützt den Kanal mit. Er endet mit der Verbindung. |
| Paket | Kennbyte (getrennt von DHT und QUIC, DQ7), Nummer des Kanals, Zähler, Inhalt mit ChaCha20-Poly1305. Der Zähler steht im Paket, weil Pakete fehlen oder sich überholen dürfen; ein Fenster verwirft Wiederholtes. So macht es WireGuard. Höchstens rund 1200 Byte, nie zerlegt. |
| Rechte | Ein Kanal gehört zu einem Aufruf einer Methode und endet mit ihm. So entscheiden die Tokens wie überall, und es gibt keinen zweiten Weg hinein. |
| NAT | Eigenes Hole Punching über UDP, abgesprochen über die bestehende Verbindung. An eine Adresse geht erst etwas, wenn von dort ein echtes Paket kam; sonst ließe sich ein Knoten gegen Dritte benutzen. Geht UDP nicht, laufen die Daten über die normale Verbindung, und das Programm erfährt es. |
| Grenzen | UDP bremst nicht von selbst: höchstens so viele Pakete und Byte je Sekunde, einstellbar. Standardmäßig aus. |
| Pakete von außen | Keine neuen nötig: UDP und ChaCha20-Poly1305 sind in allen drei Sprachen schon da. |
| Browser | Können kein UDP. Mit WebTransport (Phase 7) gäbe es dort QUIC-Datagramme. |

**Beides mit einem Protokoll** (Wunsch des Nutzers 2026-12-24: zuverlässig und schnell über UDP, „müste beides können“):

| Weg | Bewertung |
|---|---|
| **QUIC** (Phase 7) | **Eingeplant** (QU3). Streams für alles, was ankommen muss, Datagramme (RFC 9221) für den neuesten Wert, beides über einen UDP-Port. Mit QU1 (b) nur einmal verschlüsselt, und im Browser geht dasselbe mit WebTransport. |
| TCP und dieser Kanal | Kann zusammen auch beides und käme ohne QUIC aus. Zwei Wege durch das NAT statt einem. |
| Eigenes zuverlässiges Protokoll über UDP | Nicht: Wiederholen, Reihenfolge und vor allem die Anpassung an volle Leitungen müssten in drei Sprachen neu entstehen und geprüft werden. Genau das ist QUIC schon. |

Programme sehen davon nur zwei Arten: Aufrufe und Streams wie heute, dazu Datagramme an einem Aufruf. Was darunter
läuft, entscheidet die Verbindung.

**Vor einer Entscheidung klären:**

- Reichen Datagramme in QUIC (RFC 9221)? Die gibt es mit Phase 7 ohnehin, dann aber mit TLS und nicht in jeder Sprache
  gleich gut. Die Schnittstelle für Programme so bauen, dass beides darunter passt.
- Messen: Verzögerung bei 1 % und 5 % Verlust über TCP, über QUIC-Datagramme und über den Kanal, im Docker-Netz.
- Metadaten: Größe und Takt der Pakete verraten mehr als bei TCP (5.3); auffüllen kostet Bandbreite.
- Ein eigenes Format mit Verschlüsselung gehört in die externe Prüfung (PUB1).

### QU3 Schnell oder zuverlässig, je Methode (angenommen 2026-12-24, Phase 7, nach der Alpha)

**Entscheid des Nutzers 2026-12-24:** Der Entwickler legt für jede Methode fest, wie ihre Daten ankommen, und beides läuft
zugleich über dieselbe Verbindung. „Zuverlässig“ ist wie heute, „schnell“ sind Datagramme in QUIC (RFC 9221).

| Nr. | Festlegung |
|---|---|
| QU3a | **Angabe** in der Definition der Methode und in `$describe` (7.2): `"delivery": "fast"`. Fehlt sie, ist alles zuverlässig. In TS, Go und Rust gleich (`delivery`, `Delivery`, `delivery`). |
| QU3b | **Wofür:** Items von Streams (kind 1 bis 3) und `NOTIFY` (kind 4). Anfang, Ende, Ergebnis und Fehler eines Streams bleiben immer zuverlässig. Ein einfacher Aufruf (kind 0) braucht seine Antwort; die Angabe ist dort ein Fehler beim Start. |
| QU3c | **Was ein Handler erwarten darf:** Items können fehlen. Jedes trägt eine laufende Nummer; ein älteres als das letzte wird verworfen, die Reihenfolge stimmt also. Nichts wird wiederholt. |
| QU3d | **Größe:** Ein Item muss in ein Paket passen, rund 1200 Byte. Ein größeres ist beim Senden ein Fehler, nie ein stilles Aufteilen. |
| QU3e | **Volle Leitung:** Statt Credits (6.5) ersetzt beim Sender ein neues Item das wartende alte. So wächst die Verzögerung nicht. |
| QU3f | **Ohne QUIC** (TCP, WebSocket, Relay): dieselben Items zuverlässig über die normale Verbindung, mit derselben Regel für wartende. Das Programm bleibt gleich und kann nachsehen, was gerade gilt. |
| QU3g | **Rechte** wie heute: Der Stream wird zuverlässig geöffnet und dabei geprüft; seine Datagramme gehören zu ihm und enden mit ihm. `NOTIFY` wird wie sonst je Nachricht geprüft. |
| QU3h | **Verschlüsselung** wie QU1 (b), also einmal. Größe und Takt verraten mehr als bei Streams (5.3); welche Stufe auffüllt, klärt QU.1. |

| Schritt | Inhalt | Prüfung |
|---|---|---|
| QU.1 | Versuch: Datagramme mit `quinn` (Rust), `quic-go` (Go) und `node:quic`, noch ohne Änderung an Alligator. `node:quic` ist in früher Entwicklung und fehlt in Node.js 24 ganz, auch mit dem Schalter (nachgesehen 2026-12-24). Bis es fertig ist, spricht TypeScript weiter TCP (QU3f); `quinn` als fertiges Programm im npm-Paket wäre fremder Code und bleibt weg. | Alle drei Sprachen miteinander; Verzögerung bei 0, 1 und 5 % Verlust gegen TCP, im Docker-Netz. Danach entscheiden: QUIC oder QU2 |
| QU.2 | QU3a bis QU3h in SPEC und drei Sprachen, zusammen mit QUIC selbst | Vektoren; Interop über alle Kombinationen; verlorene, doppelte und vertauschte Pakete; Rückfall auf TCP |
| QU.3 | Vorlage für `alligator new`, Anleitung, Anzeige in App und `alligator node methods` | Ein kleines Beispiel: Bewegung schnell, Punkte zuverlässig |

Neue Pakete (QUIC in Go und Rust) erst nach Rückfrage beim Nutzer (A.3).

### GS Gruppenschlüssel, der sich selbst erneuert (angenommen 2026-12-24, eigene Phase nach der Alpha)

**Entscheid des Nutzers 2026-12-24:** Er wird gebaut, nach der ersten Alpha. In AK stand er zuerst als zu
aufwendig unter den Alternativen. Verbreitet sich aber eine App mit vielen Benutzern, z. B. eine für
Teams, kommen und gehen dort ständig Leute, und niemand wechselt den `appKey` jedes Mal von Hand auf
allen Geräten.

**Was er bringt:** Wer gegangen ist oder sein Gerät verloren hat, findet die Knoten von selbst nicht mehr
und sieht nicht mehr, wann sie laufen. Aufrufen kann er schon heute nichts mehr, sobald sein Token
widerrufen ist. Bis dahin hilft ein eigenes Netz je Firma oder Team: Ein Wechsel trifft dann nur wenige
Geräte.

**Baut auf** AK (`appKeyFile`: der Schlüssel steht in einer eigenen Datei) und OF4 (alter und neuer
Schlüssel gelten eine Zeit lang nebeneinander).

**Vor dem Bau zu entscheiden** (mit dem Nutzer, erst nach der Alpha):

| Nr. | Frage |
|---|---|
| GS1 | Wer darf erneuern: nur der Root, eine Gruppe oder jedes eigene Gerät? |
| GS2 | Wann: nur wenn jemand ausgeschlossen wird, oder auch in festen Abständen? |
| GS3 | Wie lange gilt der alte Schlüssel daneben weiter? |
| GS4 | Wie kommt ein Gerät wieder hinein, das länger weg war als diese Zeit? |
| GS5 | Welcher Schlüssel gilt, wenn zwei zugleich erneuern oder das Netz gerade geteilt ist? |
| GS6 | Eigenes Verfahren oder ein vorhandenes für Gruppen (z. B. MLS, RFC 9420)? Neue Pakete nur nach Rückfrage (A.3). |

**Umfang (grobe Schätzung):** 5 bis 6 Schritte: Regeln in der SPEC, TS, Go und Rust mit Vektoren, Befehl,
App, Tests mit Geräten, die lange weg waren. Vor der Freigabe eine Prüfung von außen, wie bei Biscuit,
Post-Quanten und Noise.

### OF Offene Punkte ohne eigenen Abschnitt (2026-12-22)

| Nr. | Punkt | Vorschlag |
|---|---|---|
| OF1 | **Behoben 2026-12-22**: Wackelige Tests unter voller Last: `ui/src-tauri/tests/admin.rs` `connect_call_describe` (Start des Knotens) und TS `message.test.ts` „backpressure: the transport is paused while nobody reads“; einzeln grün. **App-Test:** Kein Lastproblem, sondern ein fester Name: Unter Windows lauscht ein Knoten ohne `local` auf `\\.\pipe\alligator-<peer-id>`, und der Test startet mit festem Seed (`22…`). Läuft dieselbe Testdatei zur selben Zeit noch einmal (anderer Worktree, andere Sitzung – also gerade bei voller Last), hält der erste Prozess den Namen und `run_node` scheitert sofort mit „Zugriff verweigert (os error 5)“ (`admin.rs:91`, wie gemeldet). Reproduziert mit einer fremd belegten Pipe und mit zwei gleichzeitigen Läufen (je Runde einer rot). **TS-Test:** Der Test wartete Zeit ab (50 ms, seit WS.8 bis 2 s in 20-ms-Schritten, danach fest 100 ms), die Pause kommt aber aus `setImmediate`. Ein Timer zählt ab seinem Anlegen; die 63 gepufferten Schreibvorgänge laufen erst danach als Microtasks (je 64 KB kopieren). Startet der Test in der Check-Phase – der vorige endet über das `setImmediate` des Test-Transports, gemessen in etwa jedem fünften Lauf –, kommen seine Zustellungen erst in der nächsten Runde nach deren Timer-Phase; dauert der Rest der Phase unter Last länger als die Frist, feuert der Timer zuerst: „paused“. Die gemeldeten Fehlschläge (2781 ms bei WS.8, 2327 ms in `master` um 09:28, beide vor dem Zusammenführen von WS.8) kamen aus der 50-ms-Fassung; diese scheitert mit Test und Last auf einem gemeinsamen Kern 12/12, die Fassung mit 2-s-Schleife 0/12. **Interop WebSocket direkt** (`interop/websocket.ts`, gemeldet auf `1e75ed4`: 3 von 9 Kombinationen rot, während andere Sitzungen bauten, einzeln grün): Der Server lief mit 300 ms Ping- und 300 ms Totzeit und schloss also nach 600 ms Stille. Ein Knoten auf einem ausgelasteten Rechner steht länger still. Ein Frame-Mitschnitt (Rust-Server, Go-Client, 40 rechnende Threads auf 20 Kernen; 6 von 32 Runden rot, ganze Läufe 1 von 5) zeigt Handshake-Nachricht 1 und 2 nach etwa 100 ms, dann Stille, den Ping nach 300 ms und das Ende nach 600 ms. Der erste GC-Zyklus des Go-Clients (`GODEBUG=gctrace=1`: 0,8–1,4 s Wanduhrzeit) fiel genau in den Handshake; der Client meldet danach `connected`, aber Echo scheitert („1/0“). Kein Produktfehler: Der Server erklärt die Verbindung zu Recht für tot, mit den Zeiten der SPEC (je 30 s) tritt das nicht auf. „6/5“ ist ein Ping, der sich mit dem Close des Clients kreuzt: Nach dem eigenen Close sendet keine der drei Implementierungen noch etwas, auch kein Pong, und die Bedingung „Pongs ≥ Pings“ ließ das nicht zu. | **App:** Die Knoten der Tests in `admin.rs` bekommen unter Windows eine Pipe je Testprozess (`local`, Name mit Prozess-ID); 20 Runden mit je zwei gleichzeitigen Läufen unter CPU-Last 40/40 grün. **TS:** Der Test wartet in Runden der Event-Loop (`setImmediate`, höchstens 100) statt in Millisekunden, für die Pause wie für die Daten; mit Last auf einem Kern 20/20, ganze Suite 283/283. Offen als Hinweis: Auch andere Tests mit festem Seed und Standard-Pipe (TS, Go, Rust, `cli/`) können sich zwischen gleichzeitig laufenden Worktrees stören; Tests sollten `local` abschalten oder einen eigenen Namen setzen. **Interop:** Ping- und Totzeit des Servers je 1,5 s (3 s Stille erlaubt), ruhiger Abschnitt 3,5 s: Die Verbindung übersteht ihn nur, wenn der Server die Pongs zählt (Gegenprobe: ein Proxy, der die Pongs verwirft, lässt den Test bei allen drei Servern scheitern). Verlangt werden Pongs des Clients, unbeantwortet bleiben darf höchstens der letzte Ping. Der direkte Teil dauert 9 × 2 s länger. Abwechselnd unter derselben Last (dazu Builds anderer Sitzungen, zuletzt 0,9 GB RAM frei): alt 3 von 24 Runden rot, neu 1 von 24 (Stillstand von 3,8 s). Getrennte Zeiten (Ping 300 ms, Totzeit 5 s) gehen nicht: Alle drei Implementierungen prüfen nach einem Ping erst nach der Totzeit wieder, der nächste Ping kommt also erst dann; das betrifft nur den Test-Hook, die SPEC kennt nur gleiche Zeiten. Offen als Hinweis: Unter extremer Last (ein Knoten 10 s ohne Antwort auf den Upgrade, Aufbau bis 33 s) scheitern auch die Relay-Fälle (`CLOSE_MAX_MS`) und die Dials selbst; dagegen hilft keine feste Frist. |
| OF2 | **Fehlermeldungen beim Verbinden** in der App (Toasts) zeigen Teile von Adressen bzw. IDs, auch wenn die IDs ausgeblendet sind. | Text wie die übrige App maskieren; ganzer Text nur im Detailbereich. |
| OF3 | **Rechte in der App zu technisch**: Roots, Tokens, Bereiche und Gruppen stehen gleichrangig. | Hauptansicht „Geräte, Gruppen, Einladungen“ (ein Recht gehört immer einem Gerät, Peer-ID; die Wahl „Person oder Knoten“ ist seit 2026-12-22 auf Wunsch des Nutzers entfernt, „Person“ nur bei „Jemanden einladen“), je Gerät Gruppen und Einzelrechte (GR1, `peer_right`); Roots, Tokens und Bereiche unter „Erweitert“. |
| OF4 | **`appKey` wechseln** geht nur von Hand auf jedem Knoten. | Baut auf AK auf (`appKeyFile`: ein Wechsel ändert dann eine Datei). Ablauf planen: neuer `appKey` als zweiter Wert für eine Übergangszeit (beide im Prologue probieren), Verteilung an eigene Geräte und Eingeladene über bestehende Verbindungen, dann alten entfernen. |
| OF5 | **Von Hand ausgestellte Tokens werden nicht erneuert** (z. B. Vollzugriff für ein eigenes Gerät, `right_prefix("")`): Sie laufen nach höchstens 90 Tagen ab. Nur Einladungs-Tokens erneuern sich. | Eigene Geräte über Einladungen mit `device` verbinden (erneuern sich); für übrige Tokens in der App vor Ablauf warnen und „Verlängern“ anbieten (neues Token, altes widerrufen). |
| OF6 | **Verbindungen in der App**: Die Liste der Peers zeigt nicht, ob eine Verbindung direkt oder über ein Relay läuft (`via` in `admin.peers`, 4f.2), und bietet kein „dauerhaft halten“ (`keep`, 4f.5). | Spalte „Weg“ (direkt, über Relay X, LAN) und Schalter „Verbindung halten“, sobald 4f.5 da ist. |
| OF7 | **WebSocket und Proxy nur in `node.json`**: `ws.origins`, `ws.trustedProxies`, `ws.tls` und `proxy` lassen sich in der App nicht einstellen. | Abschnitt „Erreichbarkeit“ in den Knoten-Einstellungen; Zertifikat über den Dateidialog, Prüfung wie beim Start. |
| OF8 | **Schnittstellen in Rust ohne Paket** (4f.7): Der Netzwechsel liest in Rust nur die Quelladressen, die das System für LAN (mDNS-Gruppe) und Internet über IPv4 und IPv6 wählt; TS und Go lesen alle Schnittstellen. Ein Wechsel auf einer Schnittstelle ohne Standardweg (zweite Netzkarte, Docker-Brücke) bleibt in Rust unbemerkt; mDNS-Antworten in Rust melden ebenso nur diese Adressen. | Reicht für den Netzwechsel (neues WLAN, neue IP, Netz weg, VPN). Wenn mehr gewünscht ist: `if-addrs` (klein, nur Adressen) in A.3 aufnehmen und in `netwatch.rs` und `local_ips` nutzen. Entscheidung des Nutzers. |
| OF9 | **Falsches 403 unter Last** (SPEC 9.2, A.5): Dauert die Prüfung der Rechte zweimal länger als `datalogTimeMs` (5 ms Wanduhr-Zeit), lehnt der Knoten mit `403` ab. Der Aufrufer sieht ein fehlendes Recht, wo der Rechner nur ausgelastet war, z. B. in `alligator dev`, während ein Service baut. In den Tests kam es 2026-12-23 einmal vor und ließ sich nicht wiederholen; 4f.8 sah es auch einmal und maß mit gedrosselter CPU 85 ms statt höchstens 1 ms (4f.8, Befund 15). | Statt `403` einen Code, der zum Wiederholen einlädt (`429` oder `503`), dazu ein eigener Grund im Audit-Log; das ändert SPEC 8.5 und alle drei Sprachen. Oder nur in `dev` eine größere Grenze eintragen. |
| OF10 | **Gruppenschlüssel für große Netze** (2026-12-24): In einer verbreiteten App, z. B. einer für Teams, kommen und gehen ständig Leute; niemand wechselt den `appKey` dann jedes Mal von Hand (OF4). | **Entschieden**: eigene Phase nach der Alpha, siehe GS. |

### PM Port-Mapping in TS und Go ohne Paket (erledigt 2026-12-23, SPEC 0.123)

Anlass: eine Bestandsaufnahme aller Abhängigkeiten (2026-12-23). Keine bekannte Lücke, aber 36 der 43
npm-Pakete, die ein Benutzer der Bibliothek installiert, kamen nur über `@achingbrain/nat-port-mapper`:
ein Betreuer, letzte Version vom Oktober 2025, darunter Pakete von libp2p, ein XML-Parser und ein
Nightly von `ms`. Unser Lockfile gilt beim Benutzer nicht, er bekommt also die Versionen, die an dem
Tag passen. Port-Mapping ist standardmäßig aus, geladen wurde das Paket trotzdem bei jedem Start.

**Erledigt:** `js/src/igd.ts` spricht den nötigen Teil von UPnP-IGD selbst, nur mit `node:dgram` und
`node:http`; `js/src/portmap.ts` hält die Weiterleitungen wie bisher (`startPortMap` und die
Konstanten unverändert). Installierte Laufzeitpakete: **vorher 43, jetzt 7** (`@noble/*` und
`biscuit-wasm`); mit den Paketen zum Entwickeln vorher 67, jetzt 31. App, Website und Beispiele
brauchten das Paket nicht.

- **Suche:** M-SEARCH an 239.255.255.250:1900 von jeder privaten IPv4-Adresse des Rechners, dreimal im
  Abstand von 1 s, nach IGD v1 und v2 und den Diensten `WANIPConnection:2`, `:1` und
  `WANPPPConnection:1` (in dieser Reihenfolge bevorzugt, wie in Go).
- **Antworten gelten als nicht vertrauenswürdig:** Antwort der Suche höchstens 2048 Byte, HTTP-Antwort
  höchstens 64 KiB, 5 s Frist für die Suche und je Anfrage, höchstens 16 Beschreibungen je Suche und 4 je
  Absender. Die URL der Beschreibung und die Control-URL müssen `http` sein und genau die private oder
  Link-Local-Adresse nennen, die geantwortet hat. Umleitungen folgt der Knoten nicht. Kein
  XML-Parser: Gelesen werden nur `serviceType`, `controlURL`, `URLBase`, die externe Adresse und das Element
  der Antwort; Entitäten aus einer DTD kennt er nicht. Schlechte Antworten zählen wie keine.
- **Geprüft:** `js/src/portmap.test.ts` gegen ein falsches Gateway auf `127.0.0.1` (zuordnen, erneuern,
  löschen, abgelehnt, kein Gateway, keine Antwort, zu lange und kaputte Antworten, fremder Host in den
  URLs). In Docker mit echtem NAT und `miniupnpd` (`node interop/docker-nat.ts only upnp`): B in TS, Go
  und Rust bekommt die Weiterleitung, A erreicht B direkt, beim Beenden ist sie gelöscht. Nicht
  geprüft: echte Heimrouter (wie D9).

| Nr. | Befund | Stand |
|---|---|---|
| PM1 | **Das Paket konnte weniger als Go und Rust:** Es suchte nur IGD v2 und nur `WANIPConnection:2`. Hinter einem Router mit IGD v1 oder `WANPPPConnection` (viele DSL-Router) fand ein TS-Knoten nie ein Gateway. | Behoben. |
| PM2 | **Anderer externer Port:** Das Paket rief `AddAnyPortMapping` auf; damit darf der Router einen anderen Port wählen als verlangt. SPEC 13.2 sagt „externer Port = eigener Port“, Go und Rust halten das ein. | Behoben: `AddPortMapping`. Ist der Port vergeben, ist das ein Fehler, nach 5 min neu, wie in Go und Rust. |
| PM3 | **Eigene Adresse:** Das Paket trug der Reihe nach jede IPv4-Adresse des Rechners als Ziel ein, auch die von VPN, WSL oder Docker, und nahm die erste, die der Router annahm. | Behoben: die Adresse, auf der die Antwort des Gateways ankam (Go ebenso; Rust fragt das System nach der Adresse zum Gateway). Auch die Anfragen gehen von ihr aus. |
| PM4 | **IPv6:** Das Paket suchte auch über IPv6 und rief dann `AddPinhole` am falschen Dienst auf (`WANIPConnection` statt `WANIPv6FirewallControl`), das konnte nie gelingen. | Entfällt: Port-Mapping gilt nur für IPv4, ohne Freigabe in der IPv6-Firewall (13.2, J4). |
| PM5 | **`::ffff:`:** `portmap.ts` entfernte das Präfix von der externen Adresse und nahm auch IPv6-Adressen an. | Das Präfix fällt weiter weg, wie in Go und Rust. Eine reine IPv6-Adresse zählt nicht mehr: Zu einer Weiterleitung von IPv4 gehört keine. Ebenso wenig zählen `0.0.0.0` (Router ohne Verbindung), Loopback, Multicast und Text, der keine Adresse ist. |
| PM6 | **Löschen am Ende, Unterschied zwischen den Sprachen:** TS löscht beim Beenden jede Weiterleitung, die der Router angenommen oder nicht beantwortet hat, auch wenn er keine brauchbare externe Adresse nannte, und keine, die er abgelehnt hat (sie gehört womöglich einem anderen Rechner). Go und Rust löschten alle Ports, auch abgelehnte. Nannte der Router keine brauchbare externe Adresse, löschten sie die Weiterleitung nicht; sie blieb dann bis zum Ablauf nach höchstens 1 h. | Behoben, auch in Go und Rust. Alle drei merken sich den Port vor der Anfrage und vergessen ihn nur bei einer Ablehnung. |
| PM7 | **Go prüfte die Antworten der Suche nicht:** `goupnp` ruft jede URL aus `LOCATION` ab, auch auf fremden Hosts, folgt Umleitungen und begrenzt die Länge der Beschreibung nicht (nur 3 s Frist). Ein Gerät im LAN konnte einen Go-Knoten mit `"portMapping": true` so eine beliebige Adresse abrufen lassen. `igd-next` (Rust) verlangt die Adresse des Absenders und höchstens 1 MiB. | Behoben mit der eigenen Teilmenge. |
| PM8 | **Lücke in den Tests:** Eine Fehlerantwort mit Status 200 auf `AddPortMapping` war in TS nicht geprüft; gefunden mit absichtlich kaputtem Code in Go. | Geprüft in allen drei Sprachen; der Code war richtig. |
| PM9 | **Rust nahm jede externe Adresse an,** auch `0.0.0.0` (Router ohne Verbindung), Loopback und IPv6. Veröffentlicht wurde sie nicht, denn die Prüfung der Erreichbarkeit nimmt nur öffentliche Adressen und fragt zurück. Der Knoten suchte aber erst nach 30 min neu statt nach 5 min. | Behoben: dieselbe Regel wie in Go und TS (PM5). |
| PM10 | **Lücke in den Tests:** Findet der Knoten denselben Router ein zweites Mal, muss er noch wissen, was dieser schon weiterleitet. Das war in keiner Sprache geprüft. | Geprüft in allen drei Sprachen; der Code war richtig. |

**Go (SPEC 0.123, Entscheid des Nutzers 2026-12-23):** `go/igd.go` ist dieselbe Teilmenge wie `igd.ts`, mit
denselben Grenzen und Regeln, nur mit `net` und `net/http`; `go/portmap.go` hält die Weiterleitungen.
`goupnp` und das nur von ihm verlangte `golang.org/x/sync` stehen nicht mehr in `go.mod`: 9 statt 11
Module, davon 7 im Programm und 2 nur in Tests. Jede Suche geht über die Schnittstelle ihrer Adresse hinaus
(`IP_MULTICAST_IF`, `multicast_*.go`). Die Frist gilt jetzt je Anfrage; vorher teilten sich alle Ports 5 s.
Geprüft: `go/portmap_test.go` mit denselben Fällen wie in TS, unter Windows und Linux (dort mit dem
Race-Detektor), und in Docker gegen `miniupnpd` wie oben. Der Commit nennt noch 0.124; diese Nummer
gehört zu GK.

**Rust (SPEC 0.123, Entscheid des Nutzers 2026-12-23):** Rust bleibt bei `igd-next`, denn es prüft Absender
und Länge selbst (PM7). Angeglichen ist `rust/src/portmap.rs`: Löschen am Ende (PM6) mit einer Frist für
alle Ports zusammen (vorher 5 s je Port) und die externe Adresse (PM9). `igd-next` meldet einen Fehler ohne
`errorDescription` als unlesbare Antwort; enthält sie ein `Fault`, zählt sie als Ablehnung, sonst wie keine
Antwort. Geprüft mit Tests in `portmap.rs` gegen ein falsches Gateway auf
`127.0.0.1` und in Docker gegen `miniupnpd` wie oben.

**Verworfen:** Weiterleitungen ohne Ablauf für Router, die nur solche können (UPnP-Fehler 725): Nach einem
Absturz bliebe der Port für immer offen; Go und Rust tun das auch nicht. Ein vollständiger
XML-Parser oder ein anderes npm-Paket: für fünf Felder zu viel fremder Code.

### SP1 Sprache der Dokumentation (entschieden 2026-12-22)

Entscheid des Nutzers, ersetzt für die README die Festlegung aus Abschnitt 55 („Doku bleibt deutsch“):

- `README.md` ist englisch und kurz: was Alligator kann, Aufbau, Tests, Stand je Phase.
- `README.de.md` ist deutsch und führt weiter das ausführliche Protokoll unter „Stand“.
- `CLAUDE.md` ist englisch, weil jede Sitzung sie lädt; `CLAUDE.de.md` ist dieselbe Anleitung deutsch zum Lesen.
- SPEC, PLANUNG und `uebersicht.html` bleiben vorerst deutsch. Vor einer Veröffentlichung werden sie einmal ganz ins Englische übersetzt (offen).
- `.gitattributes` hält alle Dateien im Ordner auf LF, auch mit `core.autocrlf=true`.

### SP2 Sprachen der App (2026-12-22)

Entscheid des Nutzers: Die App bekommt neben Deutsch und Englisch auch Schweizer Hochdeutsch, Französisch, Italienisch und Spanisch.

- **Erledigt:**
  - Die Sprachwahl in den Einstellungen ist eine Liste. Vorgewählt ist „Wie System“: Die App nimmt bei jedem Start die Windows-Sprache.
  - `de-CH`/`de-LI` ergibt Schweizer Hochdeutsch. Das ist kein eigener Katalog, sondern die deutschen Texte mit „ss“ statt „ß“ und «…»/‹…› statt „…“/‚…‘. Eingesetzte Werte bleiben unverändert.
  - Fehlt einer Sprache ein Text, erscheint er auf Englisch.
  - Die Texte stehen in einer Datei pro Sprache (`ui/src/texts/de.ts`, `en.ts`, `fr.ts`, `it.ts`, `es.ts`), alle mit denselben Schlüsseln in derselben Reihenfolge wie `en.ts`.
  - Französisch, Italienisch und Spanisch sind übersetzt (je 1221 Texte):
    - Französisch siezt, Italienisch und Spanisch duzen.
    - Anführungszeichen sind « ».
    - Vor `: ; ? !` steht im Französischen ein Leerzeichen.
    - Namen, die zu Ordnern oder Gruppen werden, bleiben ASCII (`mon-reseau`, `rete`, `dispositivos`).
    - Protokollnamen bleiben englisch.
  - Ein Test prüft für jede Sprache die Schlüssel, ihre Reihenfolge und die Platzhalter. Er prüft auch, dass `fr-CH` und `it-CH` als Systemsprache erkannt werden.
  - Zwei alte Texte waren falsch und sind in allen Sprachen berichtigt:
    - Der Sprachwechsel in der Befehlspalette nannte „Deutsch/Englisch“. Er wechselt aber zwischen Englisch und der Systemsprache.
    - `run.connectHint` nannte den Arbeitsbereich „Netz“; er heißt „Knoten“.
- **Offen:**
  - Die Übersetzungen hat niemand gegengelesen, der die Sprache als Muttersprache spricht.
  - Die Fachwörter sind je Sprache verschieden gewählt, zum Beispiel „Token“: fr „jeton“, it „autorizzazione“, es „permiso“. Vor einer Veröffentlichung sollte man sie gegenlesen lassen.
  - Der Befehl `alligator` (`cli/src/messages.rs`) kann nur Deutsch und Englisch; ob er dieselben Sprachen bekommt, ist offen.

## Lizenzen (2026-12-22)

**Entscheidung des Nutzers (2026-12-22):** Code (`js/`, `go/`, `rust/`, `cli/`, `ui/` mit
`ui/src-tauri/`, `interop/`, `examples/`) unter `MIT OR Apache-2.0` nach Wahl (kommerzielle
Nutzung durch jeden erlaubt, Patentlizenz aus Apache-2.0); Spezifikation und Dokumentation
(`spec/`, README-Dateien) unter CC BY 4.0; Beiträge unter denselben Bedingungen. Der Name
„Alligator“ (npm-Name und Domain gehören dem Nutzer) ist nicht lizenziert (Apache-2.0 Abschnitt 6,
CC BY 4.0 Abschnitt 2(b)(2)). Copyright-Zeile „Alligator contributors“, weil kein Manifest einen
Autor nennt.

**Umgesetzt:** `LICENSE-MIT` und `LICENSE-APACHE` (Text unverändert wie auf apache.org) im
Wurzelordner und als Kopie in `go/`: Das Modularchiv von Go enthält nur den Ordner mit `go.mod`
(aus dem Wurzelordner übernimmt `go` nur eine Datei namens `LICENSE`), dort sucht auch
pkg.go.dev. `spec/LICENSE` (CC BY 4.0, Hinweis mit Link auf den Rechtstext, Ausnahmen: Code
und Codebeispiele auch unter `MIT OR Apache-2.0`). Cargo: `[workspace.package] license`, in den
drei Crates `license.workspace = true`. `"license"` in allen `package.json` (im Wurzelordner statt
`ISC`). Tauri: `bundle.license`, `bundle.copyright`. README-Abschnitt „Lizenz“, Lizenzzeile in
der App unten in der Leiste der Hilfe.

**Testvektoren unter CC0 1.0** (`spec/vectors/LICENSE`): Sie sollen in Testsuiten anderer
Implementierungen unter beliebiger Lizenz wandern; eine Namensnennung in Testdaten ist
unpraktisch, und es sind fast nur erzeugte Daten. `cacophony-ik.json` ist ein Auszug aus den
Vektoren von cacophony (Unlicense, gemeinfrei). `call-states.py` ist Code: `MIT OR Apache-2.0`.

**Abhängigkeiten** (aus `cargo metadata --offline`, den `package-lock.json` von `js/` und `ui/`
und den Lizenzdateien im Go-Modulcache; alle Plattformen, ohne neues Werkzeug):

| Bereich | Pakete | Lizenzen | Ergebnis |
|---|---|---|---|
| Rust `rust/`, `cli/` | 226 bzw. 227 | MIT, Apache-2.0 (meist beide wahlweise), BSD-3-Clause (curve25519-dalek, ed25519-dalek, subtle), ISC (rustls-webpki, untrusted), Apache-2.0 AND ISC (ring), Unicode-3.0 (ICU über `url`), CDLA-Permissive-2.0 (webpki-root-certs, Daten), Zlib, Unlicense OR MIT | freizügig ✅; r-efi `MIT OR Apache-2.0 OR LGPL-2.1-or-later`: MIT gewählt |
| Rust `ui/src-tauri` | 476 | wie oben, dazu Tauri und GTK-Bindungen (MIT, Apache-2.0), brotli (BSD-3-Clause AND MIT) | **MPL-2.0** (LZ1): cssparser, cssparser-macros, dtoa-short, selectors (über dom_query), option-ext (über dirs-sys) |
| npm `js/` | 67 mit dev (seit SPEC 0.123: 31, davon 7 zur Laufzeit) | MIT, Apache-2.0, Apache-2.0 OR MIT, BlueOak-1.0.0 (sax über xml2js über nat-port-mapper; seit SPEC 0.123 nicht mehr dabei) | freizügig ✅ |
| npm `ui/` | 178 mit dev | MIT, Apache-2.0, Apache-2.0 OR MIT, ISC, BSD-3-Clause, 0BSD | dompurify `MPL-2.0 OR Apache-2.0`: Apache-2.0 gewählt; **MPL-2.0** lightningcss nur im Build (vite), nicht im Ergebnis |
| Go `go/` | 11 Module (2 nur Tests); seit SPEC 0.123: 9, ohne goupnp und x/sync | BSD-3-Clause (x/crypto, x/sys, x/sync, protobuf, edwards25519, flynn/noise), BSD-2-Clause (goupnp), MIT (participle; cbor, float16 nur Tests), Apache-2.0 (biscuit-go) | freizügig ✅ |

Keine GPL, AGPL und keine LGPL ohne Wahl; kein Paket ohne Lizenzangabe.

| Nr. | Befund | Vorschlag |
|---|---|---|
| LZ1 | **MPL-2.0 in der App** (cssparser, selectors, dtoa-short, cssparser-macros, option-ext): Copyleft je Datei. Verträglich mit der Weitergabe der App unter `MIT OR Apache-2.0` (MPL 3.3, „Larger Work“); wir ändern diese Dateien nicht. | Bei Binärweitergabe nennen, wo der Quelltext liegt (crates.io, Version), mit LZ2. |
| LZ2 | **Lizenzhinweise der Abhängigkeiten fehlen bei Binärweitergabe**: MIT, BSD, ISC und Apache-2.0 verlangen Copyright und Lizenztext auch beim Installer der App, beim Befehl `alligator`, bei `alligator-node` und beim gebündelten JS der App. Bisher legt nur `npm run build:browser` eine `LICENSES.txt` bei. | Vor der ersten Veröffentlichung eine Datei mit den Lizenzen der Abhängigkeiten erzeugen (aus `cargo metadata`, Vite-Bundle bzw. `package-lock.json`, Go-Modulcache), Installern und Archiven beilegen und in der App von der Hilfe aus zeigen. |
| LZ3 | **npm und crates.io packen nur den Paketordner**: `js/`, `rust/`, `cli/` haben keine eigenen Lizenzdateien (heute `js` privat, nichts veröffentlicht). | Vor einer Veröffentlichung `LICENSE-MIT` und `LICENSE-APACHE` hineinkopieren, wie in `go/`. **Erledigt 2026-12-22 (PUB1):** `LICENSE-MIT` und `LICENSE-APACHE` liegen auch in `js/`, `rust/`, `cli/`. |

### PUB1 Vorbereitung der Veröffentlichung (2026-12-22, SPEC 0.98)

Entscheid des Nutzers: ein Repository (Monorepo), daraus mehrere Pakete. Bis der Nutzer es sagt, gibt es keinen Push, kein Remote und keine Repository-Adresse in den Paketdateien.

**Erledigt**

| Teil | Name | Hinweis |
|---|---|---|
| Go-Modul | `alligator.is/go` (Paket weiter `alligator`) | Imports mit ausdrücklichem Namen `alligator "alligator.is/go"`; der Fuzz-Korpus liegt jetzt unter `GOCACHE/fuzz/alligator.is/go` |
| npm | `alligator` (vorher `@alligator/core`) | Die Node.js-Engine heißt `alligator/bin/node`. `"private": true` bleibt bis zur Veröffentlichung, damit nichts aus Versehen hinausgeht. |
| crates.io | Bibliothek `alligator-is` mit `[lib] name = "alligator"`; Befehl `alligator-is-cli` (bis 0.98 `alligator-cli`; Entscheid des Nutzers 2026-12-22: beide Crates mit dem Präfix `alligator-is`, SPEC 0.99) | Abhängigkeiten mit `package = "alligator-is"`, `version` und `path`; Tests mit `cargo test -p alligator-is` |
| Lizenzdateien | auch in `js/`, `rust/`, `cli/` | LZ3 |
| crates.io vorbereitet (2026-12-23) | `repository`, `homepage`, `rust-version`, `readme`, `keywords`, `categories` in beiden Crates; je eine `README.md` für die Seite auf crates.io; `alligator-ui` mit `publish = false` | `rust-version = "1.89"`: so alt dürfen die Abhängigkeiten sein (ml-kem, aes, keccak), geprüft mit `cargo +1.89 check`; die Anleitungen sagten vorher 1.85. Die Tests von `alligator-is` lesen Vektoren aus `spec/` und bleiben deshalb aus dem Paket (`exclude`), ebenso das Beispiel `biscuit_spike`. `cargo publish --workspace --dry-run` baut beide Pakete ohne Fehler (324 KiB bzw. 90 KiB gepackt). Veröffentlichen kann nur der Nutzer: Token im crates.io-Konto, `cargo login`, dann `cargo publish -p alligator-is` und `cargo publish -p alligator-is-cli`; ab der zweiten Version CI1.3. |
| npm vorbereitet (2026-12-23) | `repository` (Git-URL mit `directory: "js"`, damit npm den Ordner im Monorepo verlinkt) und `homepage` in `js/package.json`; JavaScript aus `dist/`, `files` und `js/README.md` seit BA1 | `npm pkg fix` ändert nichts mehr, `npm publish` muss also nichts normalisieren |

**Offen**

- **Go über die eigene Domain: erledigt 2026-12-23.** Die Website hat `<meta name="go-import" content="alligator.is git https://github.com/alligator-is/alligator">` unter `/` und unter `/go/`. Das Modul liegt im Unterordner `go/`, seine Versionen sind Tags der Form `go/v0.1.0`. Geprüft mit `GOPRIVATE=alligator.is` (ohne Proxy und Prüfsummen-Datenbank): `go get alligator.is/go` holt ohne Tag eine Pseudo-Version, `go install alligator.is/go/cmd/alligator-node@master` geht auch, obwohl `/go/cmd/…` 404 liefert.
- **Versionen (Entscheid des Nutzers 2026-12-22: npm ab 2.0.0):**
  - Auf npm hat `alligator` schon Versionen 1.x des Vorgängers, zuletzt 1.2.2. v2 beginnt deshalb mit 2.0.0. Bis dahin steht in `js/` `2.0.0-alpha.0`.
  - Vorabversionen erscheinen mit `--tag next`, damit `latest` erst mit 2.0.0 wechselt.
  - **Erledigt 2026-12-22 (Entscheid des Nutzers, schon vor 2.0.0):** Alle Versionen 1.x von `alligator` sind auf npm als veraltet markiert, über die Website von npm und deshalb mit deren Standardtext (einen eigenen Text setzt nur `npm deprecate`, und das verlangt Zwei-Faktor). Eine spätere 2.0.0 ist davon nicht betroffen.
  - Go kann nicht mitziehen: Ab v2 müsste der Pfad `alligator.is/go/v2` heißen. Das Go-Modul bleibt deshalb bei v0, später v1. Tags heißen `go/v0.x.y`.
  - Auch die Crates `alligator-is` und `alligator-is-cli` beginnen mit 2.0.0 (Entscheid des Nutzers 2026-12-22), bis dahin `2.0.0-alpha.0`, gleich wie npm.
  - Die App (`alligator-ui`) behält vorerst ihre eigene Nummer `0.1.0`.
  - Gemeinsame Tags `v2.x.y` gibt es für npm und die Crates. Go hat eigene Tags `go/v0.x.y`.
- **GitHub: erledigt 2026-12-22.** Der Vorgänger ist umbenannt und archiviert, der Repository-Name ist frei für v2.
- **Vor der ersten Veröffentlichung:**
  - LZ2 (Lizenzhinweise der Abhängigkeiten in Binärdateien);
  - BA1: Das npm-Paket muss JavaScript ausliefern, nicht `.ts` (erledigt 2026-12-23, SPEC 0.103);
  - Feld `repository` in den Paketdateien (erledigt 2026-12-23: beide Crates und `js/package.json`, jeweils mit `homepage`);
  - `"private": true` entfernen;
  - npm-Konto und crates.io-Konto des Nutzers;
  - Zwei-Faktor-Anmeldung (App oder Sicherheitsschlüssel) im npm-Konto: Ohne sie lehnt npm Änderungen an Paketen ab, die sie verlangen (`403`), so am 2026-12-22 beim Markieren als veraltet.
  - **Externe Prüfung (Entscheid des Nutzers 2026-12-23):** Biscuit und Post-Quanten bleiben, werden aber vor der ersten Veröffentlichung extern geprüft, zusammen mit dem eigenen Noise-Code:
    - Biscuit: unsere Anbindung in allen drei Sprachen (Vorprüfung, Grenzen, Holder-Bindung, Widerruf, SPEC 8 und 9) und die benutzten Bibliotheken;
    - Post-Quanten: der hybride Handshake mit ML-KEM-768 (SPEC 4.1) und die Siegel der Roots mit ML-DSA-65;
    - Noise: die eigene Umsetzung in TypeScript, dazu der Zugriff auf die Split-Schlüssel in Rust (`snow`, `risky-raw-split`).
    - Vorschlag, noch nicht entschieden: auch die verdeckten Schlüssel der DHT (4d.0), weil das ebenfalls eigener Kryptocode ist.
    - Entschieden 2026-12-24 vom Nutzer: Eine Alpha darf vorher erscheinen, mit deutlichem Hinweis (PUB2). Die Bedingung gilt ab der Beta.
    - Offen: wer prüft, Kosten und Termin.
  - Abläufe für Prüfen und Veröffentlichen über GitHub Actions (CI1); mit Trusted Publishing braucht es für npm und crates.io kein Token auf dem Rechner.

### PUB2 Erste Vorabversion (geplant 2026-12-24, noch nicht umgesetzt)

**Entscheid des Nutzers 2026-12-24:** Die Veröffentlichung wird vorbereitet, sobald AK auf GitHub ist. Zuerst erscheint eine Vorabversion. Die Website bleibt dabei, wie sie ist: `/` zeigt nur „In Bearbeitung“ und den Link zu GitHub, bis die Adresse fürs Impressum da ist.

**Entscheid des Nutzers 2026-12-24:** Veröffentlicht werden nur `/` (wie bisher), `/go/` für `go get` und die Fehlerseite; alles andere bleibt offline, bis es eine c/o-Adresse eines Adressdienstes fürs Impressum gibt. GitHub Pages kennt kein Passwort, und eine unverlinkte Seite kann jeder öffnen, der die Adresse kennt. Umgesetzt: `npm run published` (`website/scripts/published.ts`) legt genau diese Seiten ohne Skripte nach `website/published/`, `pages.yml` veröffentlicht nur diesen Ordner und bricht ab, wenn eine der Seiten auf eine andere verweist. Die Vorschau gibt es nur noch auf dem eigenen Rechner (`npm run build`, `npm run serve`, `/preview/`). Der Quelltext der Website liegt weiter offen im Repository. Die READMEs (`js/`, `rust/`, `cli/`, `README.fr.md`, `README.it.md`, `README.es.md`) verwiesen auf Seiten der Vorschau (`/en/start/`, `/en/api/` …) und zeigen jetzt ins Repository; Links auf die Startseite `https://alligator.is` bleiben. Mit der Adresse geht die ganze Website von selbst online: `IMPRESSUM_STREET` nimmt die Zeile „c/o …, Straße Nr.“ auf, eingetragen nur als Repository-Variable. Die Links in den READMEs kommen dann von Hand zurück.

**Entscheid des Nutzers 2026-12-24:** Erst einmal gibt es keine eigene Website, also auch keinen Adressdienst. Der Ordner `website/` bleibt im Repository, online bleiben nur die drei Seiten oben.

**Anleitungen als Textseiten** (vom Nutzer angenommen 2026-12-24, vor der Alpha, nach AK, weil AK.4 die Anleitungen ändert): Der Einstieg und die 11 Anleitungen stehen heute nur im Code der Website und sind auf GitHub nicht als Text lesbar.

| Schritt | Inhalt | Prüfung |
|---|---|---|
| TX.1 | `website/scripts/docs.ts` schreibt `docs/en/` und `docs/de/` als Markdown: `start.md` und je Anleitung eine Datei, dazu ein Verzeichnis. Quellen sind dieselben wie für die Website (`website/lib/start.ts`, `lib/examples.ts`, `lib/i18n/`, `content/`), nichts wird doppelt gepflegt. Weitere Sprachen später, wenn jemand sie braucht. | Jeder Schritt, jede Datei und jede Ausgabe einer Anleitung steht auch in der Textseite; Links zeigen auf Dateien im Repository, keiner auf Seiten der Website |
| TX.2 | `docs/` kommt mit ins Repository. `--check` meldet, wenn eine Seite nicht mehr zu den Quellen passt; `ci.yml` ruft das auf. | Text in `lib/i18n/en.ts` geändert, ohne `docs/` neu zu erzeugen: `--check` ist rot |
| TX.3 | Die READMEs verweisen auf `docs/`: `README.md`, `js/`, `rust/`, `cli/` auf Englisch, `README.de.md` auf Deutsch. Die Zeile „Step-by-step tutorials will follow on the website“ fällt weg. | Auf GitHub angesehen, alle Links gehen |
| TX.4 | Lizenz: `docs/` steht wie die übrige Dokumentation unter CC BY 4.0, in `README.md` ergänzt. | – |

**Stufen** (vom Nutzer angenommen 2026-12-24):

| Stufe | Version (npm, Crates / Go) | Bedeutung |
|---|---|---|
| Alpha | `2.0.0-alpha.1` / `go/v0.1.0-alpha.1` | Zum Ausprobieren. Format und API dürfen sich noch ändern, noch nicht extern geprüft. Das steht deutlich in jeder README, auf der Seite des Pakets und in der Anleitung. |
| Beta | `2.0.0-beta.1` / `go/v0.1.0-beta.1` | Nach der externen Prüfung (PUB1). Das Format auf der Leitung steht fest, es kommen nur noch Korrekturen. |
| Fertig | `2.0.0` / `go/v0.1.0` | `latest` auf npm, Website mit Impressum. |

**Entscheid des Nutzers 2026-12-24:** Die Alpha darf vor der externen Prüfung erscheinen, mit dem Hinweis „nicht extern geprüft, nicht für den echten Betrieb“. Beta und 2.0.0 erst danach.

**Abschnitte der SPEC neu nummerieren** (NR1, vom Nutzer angenommen 2026-12-24): Abschnitt 12 ist seit 0.119 leer und nur noch Platzhalter. Er fällt weg, 13 (Verbindungsaufbau) wird 12, 14 (Datenschutz) wird 13. Einmal, nach 4d.8, AK, MB und LF und vor den Textseiten: Dann arbeitet keine andere Sitzung an denselben Dateien, und nach der ersten Veröffentlichung verweisen schon andere auf die Nummern.
- **Umfang** (gezählt 2026-12-24): rund 175 Stellen in `SPEC.md`, 247 in `PLANUNG.md`, 111 Zeilen in 83 Dateien mit Code und Kommentaren, dazu die vier Übersetzungen (rund 200 je Datei), `README.de.md`, `uebersicht.html` und die Anker der Website (`specAnchor`).
- **Vorgehen:** ein Skript, nicht von Hand, und jede geänderte Zeile durchsehen. `13.3` kann auch eine Versionsnummer oder ein eigener Abschnitt dieses Plans sein; hier ändern sich nur Verweise auf die SPEC. Alte Commit-Nachrichten bleiben, wie sie sind.
- **Prüfung:** Ein kleiner Test findet jeden Verweis auf einen Abschnitt in SPEC, Übersetzungen und Code und ist rot, wenn es den Abschnitt nicht gibt. Danach alle Tests und der Bau der Website. Am Protokoll ändert sich nichts.

**Vorbereiten** (ohne etwas zu veröffentlichen):

1. MB und LF (unten), NR1 (oben), dann Anleitungen als Textseiten (TX.1 bis TX.4, oben).
2. LZ2: Lizenzen der Abhängigkeiten erzeugen und beilegen.
3. `"private": true` in `js/` entfernen, Versionen setzen, `RELEASED` in `cli/src/new_files.rs` auf `true`.
4. Hinweis zur Stufe in `js/`, `rust/`, `cli/`, `go/` und `README.md`.
5. Befehle zum Installieren in READMEs, Vorlagen und Anleitungen: Auf npm zeigt `latest` bis 2.0.0 auf das alte 1.2.2, ein bloßes `npm install alligator` holt also den Vorgänger. Es muss `alligator@next` heißen. Bei `cargo install` und `go get` ebenso die Version nennen und nachprüfen.
6. Probelauf: `npm publish --dry-run`, `npm run check:pack`, `cargo publish --workspace --dry-run`, `interop/new.ts` mit den gepackten Paketen statt mit der Arbeitskopie.
7. Liste für den Nutzer: Konten, Zwei-Faktor, erste Version jeder Crate von Hand, Trusted Publishing, Umgebung `release` in GitHub. Veröffentlichen tut nur der Nutzer; eine veröffentlichte Nummer lässt sich nicht noch einmal vergeben.

### CI1 GitHub Actions: prüfen und veröffentlichen (geplant 2026-12-22)

Auftrag: Prüfen und Veröffentlichen laufen über GitHub Actions (Vorschlag vom 2026-12-22 zu PUB1, „alles an einem Ort“: ein Tag, und alles Weitere läuft von selbst). Nur Planung; die Abläufe laufen erst nach dem ersten Push. Die Dateien lassen sich vorher lokal schreiben. Heute gibt es nur `.github/workflows/pages.yml` (Website).

**Registries (Entscheid 2026-12-22):** npm-Paket auf npmjs.com, Crates auf crates.io, Go ohne Registry (Tag im Repository, `alligator.is/go` über die eigene Domain), App-Installer und Updates als GitHub Release. Nicht GitHub Packages: Installieren bräuchte dort auch bei öffentlichen Paketen ein Token, der Name hieße `@alligator-is/alligator`, und Cargo gibt es dort nicht. Keine Registry „für alles“: Jedes Werkzeug fragt seine eigene öffentliche Registry, und eine Crate auf crates.io darf nur von Crates auf crates.io abhängen.

| Nr. | Ablauf | Wann | Inhalt |
|---|---|---|---|
| CI1.1 | `ci.yml` | jeder Push und Pull Request | Linux, Windows, macOS: Go (`gofmt -l .` leer, `go vet`, `go test ./...`), TS (`npm ci`, `check`, `test`), Rust (`cargo fmt --check`, `clippy --workspace --all-targets` ohne Warnung, `cargo test --workspace`), App (`check`, `test`). Nur unter Linux: `go test -race` (C5), Unix-Socket wirklich (LT8), `node interop/run.ts` (I7). Abhängigkeiten prüfen (S9): `npm audit`, `govulncheck`, `cargo audit` (seit 2026-12-23 in `audit.yml`, CI14). |
| CI1.2 | `nightly.yml` | täglich | Fuzzing 10 min pro Ziel und Sprache (F5), `cargo-fuzz` unter Linux mit nightly (F3); NAT-Umgebung aus 4b.6 (`interop/nat-net.ts`), Abnahme der Einladungen aus 4c.9, später die Abnahmen 4d.6, 4f.8; bekannte Lücken in Abhängigkeiten (CI14). Funde als Issue, die Eingabe in den Korpus. |
| CI1.3 | `release.yml` | Tag `v2.x.y` (npm, Crates), `go/v0.x.y` (Go) bzw. `app/v0.x.y` (App, behält ihre eigene Nummer, PUB1) | Zuerst die ganze Prüfung aus CI1.1. **npm:** Trusted Publishing (OIDC, `id-token: write`, npm ab 11.5) mit Herkunftsnachweis; Vorabversionen mit `--tag next`. **crates.io:** Trusted Publishing, zuerst `alligator-is`, dann `alligator-is-cli`; die erste Version jeder Crate von Hand mit Token (Trusted Publishing nur für bestehende Crates; Ankündigung von crates.io, Juli 2025). **Go:** nur der Tag; `proxy.golang.org` holt das Modul beim ersten Abruf, dafür muss die Seite `alligator.is/go` mit `go-import` stehen (PUB1). **App:** Installer für Windows (NSIS/MSI), macOS (dmg), Linux (deb, rpm, AppImage) und `alligator` als Archiv je System, mit Lizenzdatei (LZ2), SHA-256, Update-Manifest; GitHub Release als Entwurf. |
| CI1.4 | `pages.yml` | Push auf `master` | Website; läuft nur, wenn die Repository-Variable `WEBSITE_PUBLISH` `true` ist (2026-12-22, Wunsch des Nutzers: Repository veröffentlichen, Website erst auf Zuruf). Ohne Impressum-Adresse ist die Website eine Vorschau: `/` zeigt „In Bearbeitung“, und seit 2026-12-24 geht außer `/go/` und der Fehlerseite nichts weiter online (`website/README.md`, Preview; PUB2). |

**Sicherheit:**
- **Rechte:** Jeder Ablauf bekommt nur die nötigen `permissions`.
- **Aktionen:** Fremde Aktionen sind auf eine Commit-Nummer festgelegt (S9).
- **Pull Requests aus Forks:** Sie sehen keine Secrets.
- **Veröffentlichen:** Es läuft nur in einer GitHub-Umgebung `release`, die der Nutzer jedes Mal freigibt.
- **Tokens:** Bei npm und crates.io bleibt kein Token liegen (OIDC).
- **Update-Manifest:** Der Release-Root (5.5, `alligator release sign`) bleibt offline beim Nutzer. Die Aktion baut die Installer und ein unsigniertes Manifest. Der Nutzer signiert es lokal und lädt die Signatur hoch, dann gibt er das Release frei. Die Alternative, den Root als Secret mit Passphrase in GitHub zu speichern, ist bequemer, aber wer das Repository übernimmt, könnte Updates signieren.

**Offen (Entscheid des Nutzers):**
- **Codesignatur Windows:** Zertifikat oder Azure Trusted Signing (kostet); ohne sie warnt SmartScreen.
- **macOS:** Notarisierung mit Apple-Entwicklerkonto (99 USD im Jahr); ohne sie startet die App nur mit Umweg.
- **Prüfwerkzeuge:** `cargo deny` bzw. `cargo audit` und `govulncheck`.
- **Systeme:** ob jeder Push auf allen drei Systemen prüft oder macOS nur nachts (öffentliche Repositories haben die Standard-Runner frei).

**Schritte:** CI1.1 schreiben (lokal; prüfen erst nach dem ersten Push), CI1.2, CI1.3 mit den Punkten aus PUB1 „Vor der ersten Veröffentlichung“, dann eine erste Vorabversion `2.0.0-alpha.1` über den ganzen Weg.

Erledigt 2026-12-22 (nur geschrieben, nichts gelaufen; Wunsch des Nutzers: keine Tokens in den Abläufen): `.github/workflows/ci.yml`, `nightly.yml`, `release.yml`.
- **Ohne Geheimnisse:** Kein Ablauf liest ein Secret. npm und crates.io über Trusted Publishing, das Release über das automatische Token des Laufs; die einzigen Repository-Variablen sind `ALLIGATOR_UPDATE_TRUST` (öffentlicher Root) und `ALLIGATOR_UPDATE_URL`.
- **Aktionen:** alle auf eine Commit-Nummer festgelegt, auch in `pages.yml` (dort mit den bisherigen Hauptversionen).
- **`ci.yml`:** Go, TS, Rust und App auf Linux, Windows und macOS (Entscheid offen, vorerst alle drei), unter Linux zusätzlich `go test -race`, `gofmt`, `cargo fmt`, `npm audit` und Interop. Der Rust-Teil baut vorher die Oberfläche (`frontendDist`) und installiert unter Linux die Pakete für Tauri. `release.yml` ruft ihn vor jeder Veröffentlichung auf.
- **`nightly.yml`:** Go-Fuzzing je Ziel 10 min (sieben Ziele), Rust und TS mit 2 000 000 Durchläufen und täglich neuem Startwert, NAT-Umgebung über `interop/docker-nat.ts`. `cargo-fuzz` fehlt noch, weil es dafür keine Ziele gibt (F3).
- **`release.yml`:** prüft je Teil, dass die Version zum Tag passt. npm mit `--provenance`, Vorabversionen unter `next`; scheitert, solange `"private": true` steht (PUB1). Crates in der Reihenfolge `alligator-is`, `alligator-is-cli`. Go fragt nur `proxy.golang.org` an. App: NSIS, dmg, deb/rpm/AppImage und `alligator` je System, mit Lizenzdateien und `SHA256SUMS` als Entwurf eines Release; das Update-Manifest signiert der Nutzer lokal. Veröffentlichen auf npm und crates.io läuft in der Umgebung `release`, die der Nutzer in GitHub mit sich als Prüfer anlegt.
- **Noch nicht drin:** LZ2 (Lizenzen der Abhängigkeiten in Installern), Codesignatur und Notarisierung.

Erster Lauf auf GitHub (2026-12-22, nach dem ersten Push von `master`): TS und App auf allen drei Systemen grün, Rust unter Linux und Windows grün, Go unter Windows grün. Vier Befunde, behoben:
- **CI2 Datenwettlauf in Go-Tests:** `go test -race` (nur Linux) fand vier Wettläufe in `invite_confirm_test.go` und `invite_redeem_test.go`. Die Tests tauschten den `$invite`-Hook im laufenden Knoten, während Verbindungen ihn lasen. Jetzt liest der Testserver ihn unter seiner Sperre, getauscht wird über `setInvite`. Nur die Tests betroffen, nicht die Bibliothek.
- **CI3 Socket-Pfad zu lang unter macOS (Go):** `TestLocalConnStaysNextToNetworkOne` (aus 4f.3) legte den Socket unter `t.TempDir()` an, dessen Pfad den Testnamen enthält; mit über 104 Byte lehnt macOS `bind` ab. Neu `shortLocalPath` mit kurzem eigenem Ordner.
- **CI4 mDNS in Rust unter macOS:** Der Systemdienst hält 5353 mit `SO_REUSEPORT`; Rust setzte nur `SO_REUSEADDR` und bekam „Address already in use“. Damit lief mDNS eines Rust-Knotens unter macOS nie. Jetzt setzt Rust dort und auf den BSDs auch `SO_REUSEPORT` (Go und Node tun das dort von selbst); `socket2` mit Feature `all`. Ungeprüft bis zum nächsten Lauf, weil es hier kein macOS gibt.
- **CI5 Interop baute die App mit:** `cargo build --bins` im Wurzelordner baute auch `alligator-ui`, das unter Linux die WebKit-Pakete und `ui/dist` braucht. Jetzt `default-members = ["rust", "cli"]` im Workspace: ein schlichtes `cargo build`/`cargo test` im Wurzelordner nimmt die App nicht mit, `--workspace` oder `-p alligator-ui` schon (so stand es in `README.de.md` schon).
- Zweiter Lauf (nach dem Push von 4f.4): Go unter macOS, Rust unter Linux und Windows, mDNS in Rust unter macOS und Interop grün. Zwei neue Befunde, behoben:
- **CI6 Bündeln unter dem Race-Detektor:** `TestBundling100Calls` verlangt höchstens 50 Noise-Nachrichten für 100 Aufrufe; mit `-race` waren es 60, weil jede Goroutine langsamer läuft. Unter `-race` gilt jetzt 80 (`raceOn` über Build-Tag), sonst weiter 50.
- **CI7 Socket-Pfad der CLI-Tests unter macOS:** `run_node_engine_with_a_module` scheiterte mit „Handshake“. Unter macOS ist `/var` ein Link auf `/private/var`; das Arbeitsverzeichnis kommt aufgelöst zurück, und der Pfad des Sockets wurde 104 Byte lang, eins über der Grenze. Die Testordner heißen jetzt kurz (`al-…` mit 8 statt 16 Zeichen Zufall).
- **CI8 Offen: Fehlermeldung beim lokalen Verbinden (Rust).** `local.rs` meldet jeden Fehler beim Verbinden mit dem Socket als `Handshake`, auch „Pfad zu lang“ oder „keine Datei“. Besser wäre der eigentliche Grund; dazu prüfen, wie Go und TS einen zu langen Socket-Pfad melden (beim Anlegen und beim Verbinden), und das in allen drei Sprachen gleich machen.
- Dritter Lauf (nach CI6/CI7): Go überall grün, auch mit `-race`; CLI-Tests unter macOS grün. Ein neuer Befund, behoben:
- **CI9 Link-Schema der App unter macOS:** `scheme_registration` erwartete eine Registrierung zur Laufzeit. Unter macOS kommt das Schema aus dem App-Paket (`Info.plist`), `register` tut dort absichtlich nichts; der Test prüft das jetzt so. Weil `cargo test` beim ersten roten Testprogramm aufhört, zeigte jeder Lauf nur einen Fehler; `ci.yml` nutzt jetzt `--no-fail-fast`.
- **CI10 Zu langer Socket-Pfad im Go-Test von BA4 (macOS):** `TestBuiltInDescriptionsWithoutPlanungIDs` legte den Socket in `t.TempDir()` an, dessen Pfad den Namen des Tests enthält; unter macOS sind nur 104 Byte erlaubt (`bind: invalid argument`). Der Test nimmt jetzt `shortLocalPath` wie die übrigen Go-Tests mit Socket.
- **CI11 Falsches 403 in Rust-Tests auf macOS:** `access.rs`, `audit.rs` und `revocations.rs` prüften Aufrufe über echte Verbindungen mit den Standardgrenzen, also 5 ms Datalog-Zeit; auf dem langsamen macOS-Rechner der CI überschritt `revocation_takes_effect_immediately` sie und bekam 403 statt der Antwort. Die drei Tests setzen jetzt 1000 ms wie die übrigen (A.5).
- **CI12 Interop nach BA3/BA4 nicht nachgezogen:** `interop/admin.ts` erwartete bei `node peers` `seit=` als Zahl (seit BA4 ein Datum) und bei 403 nur den Code (seit BA3 mit Erklärung). Die Prüfungen erwarten jetzt die neuen Ausgaben. Vor dem Übernehmen eines Zweigs, der Ausgaben des Befehls ändert, den ganzen Interop-Lauf (`node interop/run.ts`) laufen lassen, nicht nur einzelne Teile.
- **CI13 Dauerhafter Peer nie wieder gewählt, wenn die Uhr zurückgeht (4f.5, 4f.6):** `ts (ubuntu-latest)` für b712040 rot in `keep.test.ts` („back without anyone asking“), lokal und in Docker grün. `failed` stellte genau einen Timer auf die Wartezeit + 1 ms; fand er die Wartezeit nach der Uhr des Managers (`Date.now`) noch nicht um, etwa weil die Systemuhr zurückgestellt wurde, kehrte `keepTick` zurück und kein Timer kam mehr. Ebenso der Timer fürs Hole Punching eines dauerhaften Peers (genau die Wartezeit, ohne Reserve). Behoben in allen drei Sprachen: Wartezeiten, Grenzen pro IP und die Sperrzeit des Netzwechsels nehmen eine monotone Uhr (TS `monotonicNow`, Rust `monotonic_now`, Go misst ohnehin über den monotonen Anteil von `time.Now`); Records behalten die Systemuhr. Ein Timer, der nach der Uhr zu früh kommt, wartet den Rest ab (`punchRetryIn` fürs Hole Punching). Tests: eingesetzte Uhr 300 ms zurück, TS `Date.now` 1 h zurück mit der Standarduhr. Dass genau eine Zeitkorrektur den CI-Fehler auslöste, ist nicht bewiesen; geprüft und verworfen: Timer von Node, die vor `Date.now` feuern (Windows und Linux, 0 von 30).
- **CI14 Abhängigkeiten auf bekannte Lücken geprüft (S9, 2026-12-23):** `audit.yml` mit `govulncheck` 1.11.0, `cargo audit` 0.23.0 und `npm audit` für `js/`, `ui/` und `website/` (bisher nur `js/`), bei jedem Push und jede Nacht. Bestand an diesem Tag: 807 Pakete, keine bekannte Lücke (Abgleich mit OSV). Eigentliche Risiken: Biscuit (kleines Projekt, entscheidet alle Rechte), `ml-kem`, `ml-dsa` und `@noble/post-quantum` (laut Herstellern nie unabhängig geprüft; hybrid, also nur zusätzlich zum klassischen Verfahren) und `@achingbrain/nat-port-mapper` (zieht 36 der 43 npm-Pakete nach; wird durch eigenen Code ersetzt). Biscuit und Post-Quanten bleiben und werden vor der ersten Veröffentlichung extern geprüft (PUB1).
- **CI15 Gescheiterte Tests ohne Anmeldung lesbar (2026-12-23):** GitHub zeigt das Protokoll eines Laufs nur angemeldet, die Anmerkungen allen. `.github/annotate.mjs` ruft einen Befehl auf und gibt die gescheiterten Tests von `cargo test`, `go test` und `node --test` als Anmerkung aus, bei anderen Programmen die letzten Zeilen. Anlass: Rust unter macOS für 20bec75 rot (als einziger Teil), der Name des Tests steht nur im Protokoll.
- **CI16 Pfad des lokalen Sockets zu lang (macOS, 2026-12-23):** `rust (macos-latest)` für 20bec75 und 13cc21b rot, zwei Tests in `cli/tests/allow.rs` (gefunden mit CI15). Unter macOS darf der Pfad eines Unix-Sockets 103 Bytes haben, unter Linux 107; `node.sock` neben `node.json` lag im Ordner für Temporäres mit `networks/dev/images/` darüber. Das trifft auch Nutzer mit tief liegenden Projekten: Der Knoten startet dann nicht, und die Meldung war unverständlich (Go „bind: invalid argument“, Node `EINVAL`, Rust „path must be shorter than SUN_LEN“). Behoben: Alle drei Sprachen sagen, dass der Pfad zu lang ist und `"local"` in `node.json` auf einen kürzeren gesetzt werden kann (`socketPathMax`), mit Test; der Test in `cli/` legt seinen Ordner unter macOS in `/tmp` an. Offen: ob ein zu langer Pfad von selbst auf einen kürzeren ausweicht (dann müssten Knoten und `alligator` denselben berechnen, SPEC 11.1).
- **CI17 Wettlauf in der Prüfung von `alligator deny` (2026-12-23):** `interop/new.ts` war einmal rot. Die Prüfung entzog
  drei Rechte direkt nacheinander; jedes startet den betroffenen Service unter `alligator dev` neu. Der erste war beim
  dritten `deny` noch nicht zurück, und unter Last dauerte das länger als die 2 s, die `deny` auf ihn wartet. Dann
  meldet es richtig, dass er den Widerruf beim nächsten Start liest. Jetzt wartet die Prüfung nach jedem `deny` auf den
  Neustart.
- **CI18 Tests, die mit dem Rechner um die Wette liefen (2026-12-24):** Für 4c5af7f (4d.5) waren sechs Läufe auf GitHub
  rot, auf dem eigenen Rechner alles grün. Der Code war in keinem Fall falsch, nur die Tests:
  (1) `dht-verify`: Die Uhr sprang einen Tag weiter, während ein `ping` unterwegs war; der gilt dann als veraltet
  (2.1, 60 s). In 200 zufälligen Reihenfolgen 29-mal rot, danach nie. Der Test fragt jetzt nach, bis einer ankommt.
  (2) `dht-run`, neue Adressen: C veröffentlichte manchmal nur bei A, weil A den Knoten B noch nicht kannte, und dann erst
  nach einer Minute wieder. (3) `dht-run` und `interop/dht-verify.ts`, Angreifer: Auch mit einem Pfad findet die Suche den
  Eintrag, wenn die ehrlichen Server zuerst antworten (2 von 40). Verloren geht er ohne `paths` also meist, nicht
  immer. Die Prüfung sucht jetzt bis zu fünfmal. (4) `dht-run` in Rust, Tageswechsel: Der Test wartete 200 ms statt auf den
  Plan des Knotens. (5) `guests`, Einladung über ein Relay: 1,1 s zwischen zwei Versuchen, die Wartezeit ist aber 1 s ±20 %
  und verdoppelt sich (VM8); 6 von 40 rot, danach 0 von 60. (6) Go, 100 Aufrufe auf einmal: auf GitHub 51 und 57
  Nachrichten statt höchstens 50. Vor und nach 4d.5 gleich (je 960 Läufe, höchstens 31 und 33); jetzt zählt der beste von
  fünf Versuchen. (7) `pool`, offener Aufruf beim Abbau: Der Test gab dem Aufruf 20 ms bis zur Gegenseite. Kommt er
  später an, schließt sie die alte Verbindung zu Recht (mit 0 ms jedes Mal rot). Jetzt wartet er, bis der Aufruf läuft.
  (8) `dht-run`, Startkontakt allein: wie (2); kam einer der beiden neuen Server zuerst an, waren es erst nach einer
  Minute zwei Speicherorte. Nacheinander gestartet 5 von 5 rot, mit der neuen Bedingung 10 von 10 grün.
  (9) `dial-limits`, der neunte Versuch wartet: acht Verbindungen nach festen 400 ms. Unter Last einmal rot (TS); jetzt
  wartet der Test, bis es acht sind, und sieht dann nach, ob es dabei bleibt.
  (10) `access`, `$goaway` vor dem Token (neu in 0.135, auf GitHub unter Windows rot): Der Test nahm an, der Knoten habe
  noch nicht nach dem Token gefragt, und antwortete ihm sonst nie. Der Knoten wartete dann zu Recht. Go hier in 70 von
  600 Läufen rot, mit fester Reihenfolge 5 von 5. Jetzt antwortet der Test wie ein echter Peer mit `421`.
  (11) `dht-run`, der Client kennt alle Server (auf GitHub unter macOS rot): Lernt er sie nicht gleich am Anfang kennen,
  sucht er nach 5 s noch einmal (2.4), der Go-Test wartete nur 4 s. Mit fester Reihenfolge 12 von 12 rot, mit 20 s wie
  in Rust 12 von 12 grün.
- **CI19 Zwei Läufe auf GitHub rot, beide Male nur der Test (2026-12-24):** b5e603a und 7bc4b16 änderten nur Texte und
  Website. (1) `dht_kept` in Rust: Der Test startete die Server neu, sobald der Knoten veröffentlicht hatte, dessen Runde
  lief aber noch. Bleibt dabei eine Anfrage ohne Antwort, ist das ein Zeichen (KU1), und der Knoten sieht zu Recht früher
  nach. Mit Absicht abgeschnitten 6 von 6 rot, nach einer abgewarteten Runde 0 von 6; der Test wartet jetzt. Go und
  TypeScript leeren nur den Speicher und haben das Problem nicht. (2) `TestIGDControl` in Go unter Windows: `fmt.Sprint`
  mit einem leeren `*url.URL` greift auf `nil` zu; `fmt` fängt das still ab. Windows legt den Bericht darüber auf den Stack
  der Goroutine (hier rund 6 KB frei). Auf dem Rechner der CI ragte er darüber hinaus, vermutlich wegen großer
  Vektorregister, und Go 1.27 bricht dann mit `exception dispatched below goroutine stack bottom` ab. Mit einer Go-Laufzeit,
  die jeden solchen Zugriff mitschreibt, war es die einzige Stelle in allen Go-Tests; jetzt keine mehr. Dasselbe könnte
  einem Dienst passieren, dessen Methode unter Windows auf `nil` zugreift: Statt `ERROR 500` endet dann der ganze Prozess.
  Das liegt an der Go-Laufzeit, der Knoten kann es nicht abfangen.

### AT1 Große Dateien aufgeteilt (erledigt 2026-12-22)

Die größten Dateien sind in Themendateien geteilt, mit denselben Namen in allen drei Sprachen; der Code ist unverändert verschoben, ohne Änderung am Verhalten.

| Datei | Teile |
|---|---|
| Einladungen (`invites`) | `invite_records`, `invite_create`, `invite_admin`, `invite_redeem`, `invite_confirm`, `invite_accept`, `invite_renew`, `invite_devices` |
| RPC (`rpc`) | `rpc_service`, `rpc_inbound`, `rpc_outbound`, `stream`, `goaway`, `rpc_access` (TS zusätzlich `rpc-calls`) |
| Konfiguration (`config`) | `config_values`, `config_check`, `config_access`, `config_load` (Rust zusätzlich `config_init`) |
| Knotenprogramm (`peer`) | `serve`, `admin`, `discovery`, `access`; im Befehl `node.rs` zusätzlich `node_target`, `node_access`, `node_stream`, `node_balance` |

Die alten Module exportieren weiter dieselben Namen (TS `export … from`, Rust `pub use`), Aufrufer bleiben gleich. Tests wie vorher grün: Go, TS 285, Rust 308 (ganzer Workspace), App 94.

### BA Befunde aus den Anleitungen der Website (2026-12-23)

**Erledigt:** Die Beispielseiten der Website sind jetzt Anleitungen Schritt für Schritt statt Gliederungen: erster Knoten, Methoden in TypeScript, Go und Rust, Streams, Einladungen, Lastverteilung, Browser. Jede nennt, was man braucht (vor der ersten Veröffentlichung aus dem Repository), jeden Befehl mit Terminal, jede Datei, die echte Ausgabe, wie man es ausprobiert und was nie eingecheckt werden darf; Texte in fünf Sprachen. Jeder Schritt wurde in einem leeren Ordner gegen den aktuellen Code ausgeführt, die Dateien der Anleitungen liegen geprüft in `website/content/examples/`. Das Browser-Beispiel (`examples/browser/`) hat eine englische Oberfläche und legt den Knoten in einen eigenen Ordner, damit der Webserver nie `node.seed` oder den Root ausliefert; im eingebauten Browser geprüft: verbinden, `echo`, `count` lesen und abbrechen. `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli` geht direkt von GitHub (hier 8,5 Minuten), die TypeScript-Bibliothek aus einem frischen Klon auch.

Dabei gefunden:

| Nr. | Befund | Vorschlag |
|---|---|---|
| BA1 | **npm-Paket liefert `.ts` aus (blockiert die Veröffentlichung):** `js/package.json` exportiert TypeScript-Dateien. Aus einem Ordner installiert ist das Paket ein Symlink, und Node.js entfernt die Typen; aus der Registry bzw. als Kopie unter `node_modules` scheitert es mit `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`. Ein Feld `files` fehlt. | Beim Veröffentlichen nach JavaScript mit `.d.ts` übersetzen (`exports` auf die übersetzten Dateien, `files` mit genau diesen und den Lizenzen); in CI1 ein Test, der das gepackte Paket (`npm pack`) in einen leeren Ordner installiert und importiert. ✅ Erledigt 2026-12-23 (SPEC 0.103), siehe unten. |
| BA2 | **Befehl: Ziel und Version.** `alligator --version` ist ein Fehler. `node connect <ziel>` übergeht sein Argument; ein Ticket geht nicht als Ziel, `--peer alg1…` meldet nur „PeerIdText“. `node status` braucht `--node`, obwohl andere Befehle `node.json` im Ordner nehmen. | `--version`; ein Ticket überall annehmen, wo Peer-ID und Adresse verlangt sind; ein Standardziel für alle Befehle. **Erledigt 2026-12-23 (SPEC 0.104):** `alligator --version`; Ziel ohne Angabe: Optionen, gemerktes Ziel, sonst `node.json` im Ordner (auch `invite …`); `--node` nimmt einen Ordner; `--peer` nimmt ein Ticket (Text oder Datei, `--addr` dann unnötig), das Profil folgt aus der Peer-ID; `node connect [node.json|ordner|ticket|peer-id]`; `token issue`, `privacy`, `invite revoke --peer` und `invite lost` nehmen ein Ticket statt der Peer-ID. |
| BA3 | **Befehl: Meldungen.** Läuft der Knoten nicht, meldet der Befehl einen Handshake-Fehler (`rust/src/local.rs:251/290`, `admin_client.rs:203`) statt „kein Knoten an `<pipe>`“. Fehler erscheinen als nackte Codes (403, 404, 502, 504). `token issue` ohne `--file` sucht `root.root` mit irreführender Meldung, und `--file` fehlt in der Hilfe zu `token issue`. Strg+C bei `run` und `node call` gibt nichts aus. Git Bash macht aus `/ip4/…` einen Dateipfad (`C:/Program Files/Git/ip4/…`); die Anleitungen nennen `MSYS_NO_PATHCONV=1`. | Klartext zu jedem Code; Hinweis auf `--file`; eine Adresse, die mit einem Laufwerk beginnt und `/ip4/` enthält, mit Hinweis auf Git Bash ablehnen. **Erledigt 2026-12-23 (SPEC 0.104):** Rust-Bibliothek: neue Variante `TransportError::Unreachable` (keine Pipe, kein Socket, TCP abgewiesen), `admin_client::not_running_text`; der Befehl meldet „kein Knoten läuft an …“ bzw. „an … antwortet niemand“. TS und Go unverändert (der Befehl ist Rust; die App zeigt den neuen Text in ihrer Meldung „Verbindung gescheitert“). Erklärungen zu 403, 404, 429, 499, 502, 503, 504; `rootFileMissing` nennt `--file`, die Hilfe zu `token issue` auch; Werte mit Laufwerk und `/ip4/`, `/ip6/`, `/dns…/` (auch nach `schlüssel=`) lehnt der Befehl mit Hinweis auf `MSYS_NO_PATHCONV=1` ab. Strg+C bei `run` und `node call`: siehe BA5, BA6. Nachtrag 2026-12-23: Ein 503 mit Grund (verteilter Aufruf: „no provider for … fits“, Gruppen) zeigt nur den Grund, ohne „nicht erreichbar“. Die Anleitungen der Website zeigen die neuen Texte und rufen im Knotenordner ohne `--node node.json`. |
| BA4 | **Befehl: Ausgabe.** `$describe` lässt sich mit `node call` nicht über den Namen aufrufen. Beschreibungen eingebauter Methoden enthalten Nummern aus PLANUNG (z. B. VM10, EL25). Rohwerte: `node.nat.observed` als hex, `since` in ms, leere `addresses []`. `node methods` kann nicht nur die eigenen Methoden zeigen. Die Tabelle von `--candidates` ist mit vollen Peer-IDs nicht ausgerichtet. | Nummern aus den Beschreibungen entfernen; Zeiten und Adressen lesbar; `node methods --own`; gekürzte IDs in Tabellen. **Erledigt 2026-12-23 (SPEC 0.104):** Beschreibungen von `node.conn.hold`, `node.invite.renew` und den Geräte-Methoden ohne VM10, EL17, EL24, EL25 in TS, Go und Rust, mit einem Test je Sprache, der alle `desc` aus `$describe` eines Knotens mit Einladungen prüft; `node call` ruft `$manifest`, `$lookup`, `$describe`, `$ping` per Name; `node peers` zeigt `since` und `end` als Datum, `node status` leere `addresses` als „– (keine öffentliche; nur LAN oder 127.0.0.1)“, `node call` Bytes, die `$describe` eine Multiaddr nennt, als Text (`node.nat.observed`); `node methods --own`; `--candidates` mit ausgerichteten Spalten und Peer-IDs wie in der App (6 … 6 Zeichen). |
| BA5 | **`console.log` in Modulen geht verloren:** `alligator run --module` liest die Standardausgabe des Node-Prozesses mit `read_to_end` (`cli/src/run.rs:145-148`) und zeigt sie nicht; `console.error` erscheint. Die Anleitungen nehmen deshalb `console.error`. | Nach der JSON-Startzeile jede weitere Zeile der Standardausgabe weitergeben. **Erledigt 2026-12-23 (SPEC 0.106):** `cli/src/run.rs` liest die Standardausgabe der Engine Zeile für Zeile in einem eigenen Thread und gibt alles außer der Start-Zeile sofort weiter, auch Zeilen davor; nach der Start-Zeile wartet der Leser, bis der Starttext steht, damit die Reihenfolge stimmt (Test `run_forwards_the_engine_output`). Strg+C bei `run`: Der Befehl zählt Strg+C statt zu enden, die Engine bekommt es selbst und endet; dann „Knoten beendet“ (alle Engines, auch Rust); ein zweites Strg+C beendet die Engine sofort. Von Hand geprüft mit Strg+C an die Konsole (Rust- und Node-Engine). Die Anleitungen nehmen wieder `console.log`. |
| BA6 | **Abbruch:** Strg+C bei `node call` sendet kein CANCEL (499); der Knoten bricht den Handler erst ab, wenn die Verbindung endet. | Beim ersten Strg+C CANCEL senden und auf das Ende warten, beim zweiten sofort beenden. **Erledigt 2026-12-23 (SPEC 0.106):** `node call` (auch `--balance`, Streams) läuft bis zum Ende oder bis Strg+C; dann wird der Aufruf fallen gelassen, was CANCEL (499) sendet, die Verbindung schließt geordnet und der Befehl meldet „abgebrochen mit Strg+C (CANCEL 499 gesendet)“. Ein zweites Strg+C beendet sofort (Code 130). Unit-Test mit einer Unterbrechung als Parameter; von Hand geprüft: Der Knoten meldet `count: cancelled by the caller`. |
| BA7 | **Lastverteilung:** Im Modus `cost` gewinnen Knoten ohne Lastmeldung, weil die offenen Aufrufe die eigene Beobachtung mitzählen. | Eigene Beobachtung nicht als offenen Aufruf zählen; Knoten ohne Meldung hinter gemeldete mit Platz. **Erledigt 2026-12-23 (SPEC 0.105):** `open` in `node.load.*` zählt nur laufende eingehende Aufrufe der Anwendung; `$…`, `admin.…`, `node.…` (die fragende Abfrage, offene `node.load.watch`, Holds), NOTIFY und eigene ausgehende Aufrufe zählen nicht. TS, Go und Rust gleich, Test je Sprache (Abfrage und Beobachtung 0, laufender Aufruf 1). Nachgespielt mit drei Knoten: Der meldende Knoten zeigt `0/64` statt `1/64` und liegt bei gleicher CPU gleichauf. **Entscheidung zur Rangfolge:** Die Formel bleibt (ohne Meldung `cpu = 50`, 100 Punkte); ein meldender Knoten mit mindestens 50 % freier CPU und ohne offene Aufrufe liegt gleichauf oder vorn, sonst entscheidet die RTT. Ein Vorzug allein dafür, dass ein Knoten meldet, würde Knoten mit wenig freier CPU bevorzugen und bleibt weg. |
| BA8 | **Einladungen im Befehl:** Ein Knoten auf 127.0.0.1 oder im LAN legt ohne `announce` keine Adresse in die Einladung. Einladungen lassen sich mit `node config set` nicht einschalten (nur in `node.json`). `invite confirm` verliert Einlösungen, die vor seinem Start ankamen. Als eingeladener Knoten kann man vom Befehl aus nicht aufrufen: Das gehaltene Token liegt als CBOR in `held/`, `--identity` ist nicht beschrieben (P15). | Adressen aus `listen` nehmen, wenn sie nicht 0.0.0.0 sind; `invite.groups` per `config set`; `invite confirm` zeigt auch Wartende; `node call --as <node.json>` mit den gehaltenen Tokens. **Erledigt 2026-12-23 (SPEC 0.107):** (1) Einladungen nehmen nach den Adressen des Records die gebundenen Listen-Adressen außer `0.0.0.0` und `::` (TS, Go, Rust, Test je Sprache); nachgespielt: Einladung auf 127.0.0.1 ohne `announce` mit Adresse (pq 172 statt 158 Zeichen). (2) `admin.config.set` nimmt `invite`, zusammengeführt wie `limits`; `node config set invite.groups='["friends"]'` (Test je Sprache, Schema in `vectors/schema.json`). (3) `invite confirm` zeigt Wartende schon jetzt zuerst (`admin.invites.pending` mit `live`, SPEC 11.1): nachgespielt mit Rust- und Node-Engine, Einlösung 4 s vor dem Start erscheint und lässt sich bestätigen; der CLI-Test löst jetzt vor dem Start von `invite confirm` ein. Nicht nachvollziehbar; verloren ist nur eine Einlösung, deren Frist (110 s, IC2) vor dem Start ablief. (4) `node call --peer … --as <node.json|ordner>`: Identität und `held/`-Tokens des Knotens (für das Ziel zuerst, wie `heldFor`), `appKey` aus seiner `node.json`; lokal abgelehnt (CLI-Test: B ruft A als eingeladener Knoten). |
| BA9 | **`run --engine go --program`** wartet ohne Meldung, wenn das Programm die JSON-Startzeile nicht schreibt; der Text „Funktionen und Streams aus Modulen“ steht auch bei Go. | Frist mit Meldung; Text je Engine. **Erledigt 2026-12-23 (SPEC 0.106):** Ohne Start-Zeile nach 15 s sagt der Befehl, worauf er wartet (eine JSON-Zeile mit `peer` und `addresses`), nennt dabei das Skript statt `node` und wartet weiter; die Ausgabe des Programms erscheint inzwischen (BA5). Starttext je Herkunft: Rust-Engine nur „beenden mit Strg+C“, Module „Funktionen und Streams aus Modulen: n“, Programm „Funktionen und Streams aus <programm>: n“ (Zahl hinten, damit es auch für 1 passt). |
| BA10 | **Bibliotheken:** Rust: `json_to_value` gibt es nur in `admin_client`, `run` ist nicht im Wurzelmodul, `run_node` liefert `Result<_, String>`, ein Zugriff `as_u64` fehlt, Tests brauchen viel Aufbau. Go: kein einfacher Client „mit Seed und Token verbinden“. | In allen drei Sprachen eine kleine Funktion zum Verbinden (`connect` / `Connect` / `connect`) und eine für Tests; Rust mit eigenem Fehlertyp. |
| BA11 | **Dateien des Knotens:** Neben `node.json` legt der Knoten `audit/`, `held/`, `revocations/`, `roots/` und `tokens/` an, ohne es zu sagen. | `node init` schreibt eine `.gitignore` mit Schlüsseln, Tokens und diesen Ordnern. |
| BA12 | **`examples/node/README.md`** ist deutsch und veraltet (`peer.ts --check`, `beispiel-netz`, `leser`). | Englisch neu schreiben und auf die Anleitungen der Website verweisen. |
| BA13 | **Vertippte Peer-ID:** Befehl und App sagten nur „Argument nicht lesbar“, „weder Peer-ID noch Ticket“ oder „Verbindung gescheitert: Connection“. Der Fehler „Schlüssel passt nicht zur Peer-ID“ ging in allen drei Sprachen im Handshake verloren; bei mehreren Adressen überschrieb ihn der letzte Fehlversuch. | **Erledigt 2026-12-23** (Wunsch des Nutzers): eigener Fehler bis zum Aufrufer (`static-key-hash`, `ErrStaticKeyHash`, `TransportError::StaticKeyHash`), er geht anderen Fehlversuchen vor, der Befehl wiederholt dann nicht. Meldungen: „Peer-ID ungültig – vertippt oder unvollständig?“ und „Der Knoten an … passt nicht zu dieser Peer-ID – stimmt sie?“, in der App in allen Sprachen; Ticket und Einladung ebenso „vertippt oder unvollständig?“. Rest: Ein Tippfehler im Ed25519-Teil, der trotzdem gültig ist (1 von 16), scheitert im Handshake wie ein falscher App-Key; die Meldung nennt darum, was zu prüfen ist. Beim Annehmen einer Einladung bleibt „nicht erreichbar“: Sie wird gescannt oder kopiert, nicht getippt. |

**Erledigt BA1 (2026-12-23, SPEC 0.103):** `npm run build` übersetzt `js/src` mit `tsc` nach `js/dist/` (`js/tsconfig.build.json`, ab den Einstiegen `main.ts`, `browser.ts` und `bin/node.ts`): JavaScript mit `.d.ts`, relative Importe auf `.js` umgeschrieben. `exports` zeigt mit `types` und `default` auf diese Dateien, neu auch `alligator/browser`. `files` nimmt nur `dist/**/*.js`, `dist/**/*.d.ts`, die neue `js/README.md` (englisch, für npm) und die Lizenzen: 162 Dateien, 278 KB gepackt. `"private": true` bleibt.
- **Bauen:** `prepack` baut vor `npm pack` und `npm publish` von selbst. Nicht `prepare`: npm 12 meldet ein `prepare` beim Installieren aus einer Datei als blockiertes Installationsskript. `js/dist/` ist nicht eingecheckt. Entwickeln, Tests und Beispiele laufen weiter aus `src/` ohne Build-Schritt.
- **Prüfen:** `npm run check:pack` (`js/src/bin/check-pack.ts`, in `ci.yml` auf allen drei Systemen) packt das Paket und installiert es als Kopie in ein leeres Projekt mit `"type": "module"`. Dort ruft JavaScript `alligator` und `alligator/browser` auf. `alligator/bin/node` wird mit demselben Skript wie `resolve_node_engine` aufgelöst und mit einem Modul gestartet, das selbst `alligator` importiert. Zuletzt prüft `tsc` eine TypeScript-Datei gegen die `.d.ts`, ohne `skipLibCheck`.
- **`alligator run --module`:** Bei einer Kopie findet der Befehl die Engine unter `node_modules/alligator/dist/bin/node.js`; am Befehl war nichts zu ändern.
- **Aus dem Klon:** Wer das Paket vor der ersten Veröffentlichung aus dem Klon verknüpft (`npm install /pfad/zu/alligator/js`), baut einmal mit `npm run build` und nach jedem `git pull` wieder. Die Anleitungen der Website nennen das (`needs.ts`, Browser-Beispiel).
- **CLI-Tests:** Sie lösen `alligator/bin/node` aus `js/` auf und brauchen deshalb `js/dist/`. `ci.yml` baut es im Rust-Teil.

### PN1 Projekte schnell anlegen: `alligator new`, `dev`, `types` (2026-12-23; Schritte 1 bis 7 erledigt)

**Wunsch des Nutzers:** Ein Programmierer soll eine RPC-API einfach erstellen, testen und
betreiben können. Eine Firma schreibt ihre API in Rust, eine andere in TypeScript oder Go,
und beide laufen im selben Netz. Wo eine API läuft, entscheidet jeder selbst.

**Begriffe:**

| Name | Bedeutung |
|---|---|
| **Netz** | Alle Knoten mit demselben `appKey` und Profil. |
| **Projekt** | Der Ordner einer Firma mit ihren Services und Apps. Das Netz ist größer: Es umfasst auch die Services anderer Firmen. |
| **Service** | Ein Ordner mit Code, den du selbst auf Servern betreibst: wenige Knoten, feste Adresse. Nicht der „Service“ von Kubernetes, der nur eine Netzadresse ist. |
| **App** | Ein Programm, das auf vielen Rechnern der Benutzer installiert wird (z. B. mit Electron oder Tauri): je Installation ein Knoten mit eigenem Schlüssel, meist hinter einem Router. |
| **Knoten** | Eine laufende Instanz eines Service oder einer App, mit eigener Peer-ID (Ausnahme: gemeinsamer Schlüssel in Kubernetes, unten). |

**Struktur (Wünsche des Nutzers, 2026-12-23):** Ein Projekt-Ordner; darin je Service und App ein
eigener Ordner mit Code in seiner Programmiersprache und, getrennt davon, je Netz ein Ordner mit
den Einstellungen. Jeder Service läuft für sich und wird dorthin gebracht, wo man will.

```text
my-stack/                    alligator new project my-stack
  project.json
  .gitignore, README.md
  services/                  nur Code, kein Netz und kein Schlüssel
    bilder/                  alligator new service bilder --lang rust
      Cargo.toml | package.json | go.mod
      src/main.rs | main.ts | main.go
      Dockerfile             nur ein Angebot
    splat/                   alligator new service splat --lang go
  apps/
    desktop/                 alligator new app desktop --lang ts
  networks/
    dev/                     zum Entwickeln, legt new project gleich mit an
      net.json               appKey, Profil, öffentliche Root-IDs
      bilder/
        node.json, access.datalog
        node.seed            geheim, entsteht beim ersten Start (PF7)
      splat/
    prod/                    alligator new network prod
```

**`.gitignore`** (Wunsch des Nutzers, 2026-12-23): `new project` legt sie gleich mit an, die Vorlage ist
`cli/templates/gitignore` (PN13). Code, `net.json`, `node.json` und `access.datalog` werden eingecheckt;
Schlüssel, Tokens, was der Knoten selbst schreibt, und Build-Ausgaben nicht. Die Ordner des Knotens (BA11)
stehen mit ganzem Pfad da, damit ein eigener Code-Ordner namens `tokens/` oder `roots/` nicht verschwindet.

- **Code und Netz getrennt:** Derselbe Service läuft in beliebig vielen Netzen, ohne den Code zu
  verdoppeln. `new service` legt seine Einstellungen in jedem vorhandenen Netz an, `new network`
  für jeden vorhandenen Service, mit `appKey`, Profil und Roots aus `net.json`.
- **Auf den Server** kommen zwei Dinge: das Programm oder Image aus `services/bilder` und der
  Ordner `networks/prod/bilder`, im Container als `/node`. Zur Laufzeit liest niemand
  `net.json` oder `project.json`. Das Image enthält nie einen Schlüssel.
- **Entwicklung und Betrieb getrennt:** `dev` und `prod` haben verschiedene `appKey` und Roots;
  ein Knoten aus dem einen kann sich mit dem anderen nicht verbinden.
- **Namen:** Befehle, Ordner und Dateien heißen in jeder Sprache gleich. Das Beispielprojekt heißt
  in allen Anleitungen `my-stack` (entschieden 2026-12-23). Erlaubt sind kleine Buchstaben a–z,
  Ziffern und Bindestriche, weil npm und Cargo keine Umlaute annehmen; bei anderen Zeichen nennt der
  Befehl einen passenden Vorschlag.
- **Einzelner Service ohne Projekt:** `new service` geht auch allein; die Einstellungen liegen dann
  in `node/` im Ordner des Service.
- **Andere Firmen** haben ihr eigenes Projekt mit eigenem Root und demselben `appKey` in ihrem
  `net.json`; sie verbinden sich mit Einladungen (2).
- **Apps** haben keine Einstellungen unter `networks/`: Jede Installation legt beim ersten Start
  ihren eigenen Schlüssel im Datenordner des Benutzers an und kommt mit einer Einladung ins Netz.
- **Beide können anbieten und aufrufen:** Service und App unterscheiden sich nur darin, wo sie
  laufen und wie der Schlüssel entsteht. Eine App kann Methoden anbieten, etwa für eine
  Fernsteuerung. Dafür reicht das Vorhandene: Verbindung ohne offenen Port (13.3, 13.4),
  Gegen-Token mit `invite create --mutual` und Bestätigung mit `--confirm` (2). In der Vorlage
  darf zuerst niemand etwas aufrufen; bei heiklen Methoden fragt die App den Benutzer jedes Mal.
- **Methoden getrennt vom Start:** Die Vorlagen legen die Methoden in eine eigene Datei (z. B.
  `methods.ts`, `src/methods.rs`, `methods.go`), der Start des Knotens in eine andere. So kann eine
  App dieselben Methoden wie ein Service der gleichen Sprache anbieten, ohne Code zu verdoppeln.

**Befehle:**

| Befehl | Was er tut |
|---|---|
| `alligator new project <name>` | Legt den Projekt-Ordner an: `project.json`, `.gitignore` und das Netz `dev`. |
| `alligator new network <name>` | Legt ein weiteres Netz an: `net.json` mit eigenem `appKey` und Root (außerhalb, PF1), dazu die Einstellungen für jeden Service. |
| `alligator new service <name> [--lang ts\|rust\|go]` | Legt einen Service an: Beispielmethode mit Test, Knoten mit freiem Port und `invite.groups`, `access.datalog`, `Dockerfile`. Ohne `--lang` fragt er nach der Sprache. |
| `alligator new app <name> [--lang ts\|rust\|go]` | Legt eine App an: Schlüssel beim ersten Start, Einladung annehmen, ein Aufruf und eine eigene Methode als Beispiel, `access.datalog` ohne Rechte. |
| `alligator dev [name]… [--network dev]` | Erkennt die Sprache an der Paketdatei, baut, startet und startet nach jeder Änderung neu. Im Projekt-Ordner ohne Namen startet er alle Services zusammen, mit dem Namen vor jeder Zeile. Das Netz `dev` lauscht nur auf `127.0.0.1` (PN6). |
| `alligator run <service> [--network dev] [-- argumente…]` | Baut einen Service einmal und startet ihn, in allen drei Sprachen gleich und ohne Neustart bei Änderungen (PN14). `alligator run node.json` startet einen Knoten ohne eigene Methoden. |
| `alligator allow <aufrufer> <service> [--network dev]` | Erlaubt einem Service, einen anderen aufzurufen, und trägt dessen Peer-ID und Adresse beim Aufrufer ein (PF2, PF5, PF8). |
| `alligator allow ls [service] [--network dev]` | Zeigt, wer wen aufrufen darf und bis wann, dazu die Rechte der Gruppen (SA7). |
| `alligator deny <aufrufer> <service> [--network dev]` | Nimmt eine Erlaubnis von `allow` zurück und widerruft ihre Tokens (SA6). |
| `alligator network add <service> <peer-id\|ticket> [--addr …]… [--network prod]` | Trägt in `net.json` ein, wer und wo ein Service auf einem Server ist (PF8). |
| `alligator types [node.json\|ordner\|ticket] --lang … [--out datei] [--prefix p.]` | Fragt den laufenden Knoten nach `$describe` (7.2) und erzeugt Typen und Aufrufe für die eigene Sprache. Kein zentrales Verzeichnis nötig. |

**Autoscaling in Kubernetes** (im lokalen Cluster ausprobiert, ein Go-Service, Anzahl von Hand
geändert, weil dort die Messwerte für den Autoscaler fehlen):

| | A: ein gemeinsamer Schlüssel | B: eigener Schlüssel je Instanz |
|---|---|---|
| Aufbau | Deployment, `node.seed` als Secret, davor ein Kubernetes-Service | StatefulSet mit einem Volume je Instanz; der Schlüssel entsteht beim ersten Start |
| Nach außen | ein Knoten mit einer Peer-ID und einer Adresse | je Instanz eine Peer-ID; nach 3 → 1 → 3 dieselben wie vorher |
| Verteilung | je Verbindung durch Kubernetes: 16 Aufrufe auf 4 Instanzen 5/5/4/2 | je Aufruf durch die Lastverteilung (13.5) |
| Neue Instanz finden | nicht nötig | der Aufrufer muss sie kennen; oder er findet sie über die eigene DHT (✅ 4d.7, Anleitung „Kubernetes“) |
| Grenzen | Ein Aufrufer mit einer Verbindung bleibt bei einer Instanz. Einladungen und Änderungen über die Admin-API gelten nur in der Instanz, die sie bekam; Konfiguration und Widerrufe kommen über ConfigMap an alle. | Der Autoscaler legt je Instanz ein Volume an; Entfernen gibt es nicht frei. |

Vorschlag: A für Services ohne eigenen Zustand (Bilder verkleinern, umwandeln, rechnen), B, wenn
jede Instanz eigene Daten oder besondere Ausstattung hat. In beiden Fällen vertrauen alle
Instanzen demselben Root, damit ein Token für alle gilt.
Nicht ausprobiert: der Autoscaler selbst, die Lastverteilung über die Instanzen von B, mehrere
Rechner im Cluster und eine App mit Electron.

**Abhängigkeiten:** `new` prüft, ob das Werkzeug der Sprache da und neu genug ist, und sagt
sonst, was zu installieren ist. Er installiert nichts selbst.

| Sprache | Muss installiert sein | Pakete der API |
|---|---|---|
| TypeScript | Node.js ab 24.12 (mit npm) | `npm install` |
| Rust | Rust ab 1.89 mit Cargo; unter Windows dazu die C++ Build Tools von Visual Studio | holt Cargo beim Bauen |
| Go | Go ab 1.27 | holt Go beim Bauen |

Mit Docker braucht der Server keins davon, weil im Container gebaut wird. Ein fertig
gebautes Programm in Rust oder Go braucht auf dem Server auch ohne Docker kein Werkzeug.

**Nicht dabei:** Verteilen auf Server, Kubernetes, Cloud. Das hängt von der Infrastruktur ab;
die Anleitung zeigt Docker und Kubernetes nur als Beispiel.

**Ausprobiert (von Hand, ohne neue Befehle):** Eine Firma mit einer Identität hat mit zwei
Einladungen eine API in Go und eine in TypeScript aufgerufen, ohne gemeinsamen Root und ohne
gemeinsames Projekt. Zwei APIs in einem Repository in allen drei Sprachen. Eine API je Sprache
in Docker, aufgerufen und mit `docker stop` in unter 1 s sauber beendet: Rust (36 MB) und Go
(40 MB) in zwei Stufen, erst bauen, dann nur das Programm auf `alpine`; TypeScript (286 MB) auf
`node:24-alpine`. Alle ohne Root-Rechte und mit `STOPSIGNAL SIGINT`, weil die Programme aus
„Erste Schritte“ nur auf Strg+C hören. Das Rust-Image baut mit 2 Aufträgen gut 4 Minuten.
Nicht ausprobiert: Rust über Firmengrenzen, getrennte Server, Rechte des Ordners `node/`
unter Linux.

**Dabei aufgefallen:**

| Nr. | Befund | Vorschlag |
|---|---|---|
| PN2 | `node init --invite` trägt `/ip4/0.0.0.0/tcp/4100` ein, auch bei einem Knoten, der nur aufruft. | Erledigt 2026-12-23: Ohne `--listen` steht `"listen": []` in `node.json`: Der Knoten ruft nur auf und lauscht nirgends. |
| PN3 | `node connect` braucht `admin.status`; wer nur eine API aufrufen darf, bekommt 403 und muss `--peer`, `--token` und `--app-key` bei jedem Aufruf angeben. | Erledigt 2026-12-23: `node connect` merkt sich das Ziel auch ohne dieses Recht und sagt es; danach reicht `node call <methode>`. |
| PN4 | Ein Knoten hat genau einen `appKey`. Wer in zwei Netzen aufruft, braucht zwei Identitäten. | In den Anleitungen sagen; `new` fragt nach dem Namen des Netzes oder nimmt ihn aus der Einladung. |
| PN5 | `cargo new` kann im Unterordner ein eigenes Git-Repository anlegen; der Code landet dann nicht im äußeren. | Vorlage selbst schreiben, nicht `cargo new` aufrufen. |
| PN6 | Im Container muss `listen` auf `0.0.0.0` stehen, auf dem eigenen Rechner reicht `127.0.0.1`; beides aus derselben `node.json` geht nicht. | Gelöst: Jedes Netz hat seine Adresse zum Lauschen in `net.json`, `dev` 127.0.0.1, jedes andere 0.0.0.0. |
| PN7 | **Mehrere Instanzen eines Service** auf eigenen Servern brauchen je einen eigenen Ordner `node/` mit eigenem Schlüssel; mit demselben hält ein Aufrufer, der beide direkt erreicht, sie für einen Knoten (5.2). Hinter einer gemeinsamen Adresse (Kubernetes, Fassung A oben) geht ein gemeinsamer Schlüssel. | Ein Befehl für weitere Knoten-Ordner eines Service; Vorlagen für A und B in der Anleitung. |
| PN8 | **Grenzen pro IP hinter Proxy oder Kubernetes-Service:** Alle Aufrufer kommen dort oft von einer Adresse. `keyFetchesPerIp` (10 pro Minute) ließ im Test genau 10 Aufrufe zu, danach schloss der Knoten ohne Antwort (Audit `rejected`, `keyFetch`); `alligator node call` ruft den statischen Schlüssel bei jedem Aufruf neu ab und meldet nur „gescheitert: Handshake“. | Erledigt 2026-12-23: Der Befehl merkt sich den statischen Schlüssel je Peer in `admin.keys.json` (er ist öffentlich, sein Hash steckt in der Peer-ID, er ändert sich also nie) und fragt nur beim ersten Aufruf danach. Scheitert der Handshake, nennt die Meldung die wahrscheinlichen Gründe. Offen, nicht Teil von Schritt 7: Anleitung: Ticket mit `--static-ek` oder höhere `limits` hinter einem Proxy; prüfen, ob der Knoten die echte Adresse erfahren kann (wie `ws.trustedProxies`). |
| PN9 | **Herunterskalieren:** Ohne Wartezeit bekam 1 von 40 Aufrufen `421`, weil Kubernetes kurz noch an stoppende Instanzen verteilt (die Bibliotheken wiederholen `421` von selbst, der Befehl nicht); mit `preStop` und 8 s Wartezeit 0 von 40. | `preStop` steht in der Kubernetes-Anleitung. Erledigt 2026-12-23: Der Befehl wiederholt einen Aufruf nach `421` einmal über eine neue Verbindung, wie `nodeCall`. |
| PN10 | **Doppelter Name oder doppelte Nummer:** Zwei Methoden eines Service mit gleichem Namen oder gleicher ID lehnten alle drei Sprachen beim Start ab, aber nur mit „invalid manifest“ (Rust: `Invalid`). Zwischen Services ist beides unabhängig. | Erledigt 2026-12-23: Die Meldung nennt beide Methoden und die Nummer, in TS, Go und Rust mit demselben Text; ebenso bei einer reservierten ID oder einem Namen mit `$`. |
| PN11 | **Zweimal derselbe Knoten auf einem Rechner:** Der zweite Start scheitert am lokalen Transport (11.1, „Doppelstart“), unter Windows auch aus einem eigenen Ordner, meldete aber nur „Zugriff verweigert“. | Erledigt 2026-12-23: Alle drei Sprachen melden, dass der Knoten schon läuft und was ein zweiter Prozess mit demselben Schlüssel braucht (eigener Ordner und `"local": false`); Tests in allen drei, auch unter Linux gelaufen (TypeScript, Go). |
| PN12 | **Zwei Aufrufer mit demselben Schlüssel:** Rufen zwei Prozesse mit derselben Peer-ID abwechselnd denselben Knoten auf, baut dieser immer die ältere Verbindung ab (5.2). Gemessen am 2026-12-23 in TypeScript, je 30 Aufrufe: mit eigenen Schlüsseln 30 und 30 gelungen, mit demselben Schlüssel 9 und 30; der Rest scheiterte an Wartezeit und `dialsPerIp`-Grenze. | Der gemeinsame Schlüssel (Variante A) nur für Services, die selbst nichts aufrufen; sonst Variante B mit eigenem Schlüssel je Instanz. Steht seit 2026-12-23 in der Kubernetes-Anleitung. |
| PN13 | **`.gitignore` eines neuen Projekts:** Sie hielt Schlüssel, Tokens und die Ordner des Knotens heraus, aber keine `.env`-Dateien, TLS-Schlüssel, `dist/`, `bin/` und Dateien des Editors. | Erledigt 2026-12-23: Vorlage `cli/templates/gitignore` ergänzt; die Ordner stehen mit ganzem Pfad da, damit `src/bin/` oder ein eigener Ordner `tokens/` im Code bleibt. `.dockerignore` hält `.env` aus dem Image. Ein Test fragt Git selbst (`git check-ignore`). |
| PN14 | **`alligator run` ist je Sprache verschieden:** Eigene Methoden lädt es nur für TypeScript mit `--module`; Rust und Go brauchen ein eigenes Programm. | Erledigt 2026-12-23 (Schritt 7). Entschieden vom Nutzer 2026-12-23: `alligator run <service> [--network n]` baut und startet einen Service in allen drei Sprachen gleich, einmal und ohne Neustart bei Änderungen. `--module` fällt ganz weg (im Befehl, in `alligator/bin/node`, in der App und in den Anleitungen); veröffentlicht ist noch nichts. `alligator run node.json` startet weiter einen Knoten ohne eigene Methoden. Alles nach `--` geht unverändert an das Programm, hinter dem Pfad der `node.json` (`alligator run greeter -- --size 5`, ebenso `alligator dev greeter -- …` mit genau einem Service); Umgebungsvariablen erbt es wie bisher. Einen eigenen Startbefehl gibt es nicht: Das Programm lässt sich auch ohne `alligator` starten. |
| PN20 | **Ältere Datei aus `alligator types`:** Bekam die Antwort eines Service ein neues Feld, scheiterte jedes Programm mit einer älteren Datei an `unknown`, in allen drei Sprachen. Von Hand geschriebene Aufrufe hatten das nicht, weil die Bibliothek beim Aufrufer nichts prüft. | Erledigt 2026-12-23, vom Nutzer entschieden („Zuerst beheben“): Beim Lesen übergeht der erzeugte Code unbekannte Felder und zusätzliche Elemente am Ende eines Tupels, auf jeder Ebene; in einer `union` gewinnt die Form, bei der am wenigsten wegfällt, also zuerst die genau passende. Der Service prüft weiter streng, Protokoll und `vectors/schema.json` sind unverändert, die Bibliotheken auch. Bleibender Unterschied: `min`, `max` und erlaubte Zahlen prüft nur TypeScript; unterscheiden sich zwei Formen einer `union` nur darin, können Go und Rust eine andere Form nehmen. Tabelle der verträglichen Änderungen nach „Erledigt PN1 Schritt 6“. |
| PN21 | **Veraltete Datei fällt erst spät auf:** Ändert sich ein Service, muss man `alligator types` in jedem Aufrufer von Hand neu ausführen oder `--check` in der CI haben. | Offen: `alligator dev` könnte die Datei selbst neu schreiben, wenn sich ein Service ändert. Dafür müsste das Projekt festhalten, welcher Aufrufer welche Datei von welchem Service hat. |
| PN22 | **Wozu ein Knoten ohne eigene Funktionen?** (Frage des Nutzers 2026-12-23) Die App legt Knoten an, sagte aber nirgends, wofür so ein Knoten gut ist und wie eigene Methoden dazukommen. | Erledigt 2026-12-23: Zwei Sätze im Formular „Neuer Knoten“, neue Anleitung „Eigene Funktionen hinzufügen“ in der Hilfe (auch auf der Webseite) und ein Knopf dorthin, wenn ein Knoten keine eigenen Methoden hat. Dazu, vom Nutzer gewünscht, „In VS Code öffnen“ und „In Claude öffnen“ beim gewählten Knoten: nur wenn das Programm installiert ist und es eigenen Code gibt (Projekt aus `alligator new project`, Service um `node/node.json` oder der Ordner des eigenen Programms). Den Ordner bestimmt immer der Rust-Teil. Claude öffnet sich über den Link `claude://code/new?folder=…` der App, sonst über `claude-cli://open?cwd=…` von Claude Code; Claude fragt vor dem Ordner nach. Bei Knoten ohne eigenen Code fehlen die Knöpfe, denn ihr Ordner enthält nur Einstellungen und den Schlüssel. Ein Service aus `alligator new service` heißt in der App jetzt wie sein Ordner, nicht mehr „node“. |

**Reihenfolge:** `new project`, `new network` und `new service` für alle drei Sprachen, dann
`dev`, `allow`, `new app` und `types`. Die Vorlagen stecken
im Befehl (`cli/templates/`); die CI legt je Sprache einen Service an, baut ihn und ruft ihn auf.
Danach die Anleitungen für die Website („Erste Schritte“ mit `new`, mehrere Services, Docker,
Kubernetes; Wunsch des Nutzers). `npm install alligator` geht erst nach der ersten Veröffentlichung.

**Aufteilung der offenen Schritte (2026-12-23, Wunsch des Nutzers: so viel wie möglich parallel):**
je Schritt eine eigene Sitzung mit eigenem Branch und eigener SPEC-Version, zusammengeführt wird
nacheinander: Schritt 4 `allow` mit `peers` in `node.json` (0.112), Schritt 5 `new app` (0.113),
Schritt 6 `types` (0.114), Schritt 7 `run` für alle Sprachen mit PN2, PN8, PN9 und PN14 (0.115),
dazu die Übersetzungen der SPEC auf den Stand 0.111 (erledigt 2026-12-23).

**Vorschläge zu den offenen Fragen** (der Nutzer kann jeden ändern):

| Nr. | Frage | Vorschlag |
|---|---|---|
| PF1 | Wo liegt der Root eines Netzes? | Außerhalb, im Benutzerordner. So gerät er nie in Git oder in ein Image. |
| PF2 | Dürfen die Services eines Projekts einander aufrufen? | Nur wenn erlaubt, mit einem Befehl je Paar (z. B. `alligator allow bilder splat`): Er stellt ein Token für `bilder` aus, nur für `splat.`. Ein gehackter Service kommt so nicht an alle anderen. |
| PF3 | Ein Repository oder je Service eins? | Eins für das ganze Projekt; jeder Service bleibt für sich lauffähig und kann herausgelöst werden. |
| PF4 | Welcher Weg in Kubernetes ist der Normalfall? | A, ein gemeinsamer Schlüssel; B nur für Instanzen mit eigenen Daten oder besonderer Ausstattung. |
| PF5 | Wie findet ein Service den anderen? | Beim Namen: `allow` trägt Peer-ID und Adresse des anderen beim Aufrufer ein. Braucht einen neuen Schlüssel in `node.json` (SPEC 11.4). |
| PF6 | Was ist mit mehreren Netzen? | Je Netz ein Ordner unter `networks/` (Vorschlag des Nutzers), mit eigenem `appKey`, Root und Schlüssel je Service; ein Knoten gehört immer zu genau einem Netz (PN4). Getrennte Kunden oder Produkte mit eigenem Code sind eigene Projekte. |
| PF7 | Muss der Schlüssel schon im Projekt liegen? | Nein: `new service` schreibt nur `node.json` und `access.datalog` (beide in Git); der Schlüssel entsteht beim ersten Start dort, wo der Service läuft, in seinem Ordner unter `networks/` bzw. im Volume. Nichts Geheimes im Projekt, nichts zu kopieren, und Entwicklungsrechner und Server haben nie dieselbe Peer-ID. Der Knoten meldet einen neuen Schlüssel deutlich mit seiner Peer-ID, damit ein vergessenes Volume auffällt. Für Kubernetes (Fassung A) wird er vorher als Secret angelegt. |
| PF8 | Woher kennt `allow` die Peer-ID, wenn der Schlüssel erst auf dem Server entsteht (PF2, PF7)? | Der Service zeigt sie beim ersten Start; sie wird einmal in `net.json` eingetragen, zusammen mit der Adresse (z. B. `alligator network add bilder <peer-id> --addr …`). In `dev` geschieht das von selbst, weil alles auf einem Rechner läuft. |

Entschieden 2026-12-23 („machen“): Der Plan gilt mit diesen Vorschlägen; gebaut wird in der
Reihenfolge oben.

Erledigt PN1 Schritt 1 (2026-12-23, SPEC 0.110): `alligator new project`, `new network` und
`new service` (`cli/src/new.rs`, `new_files.rs`, Vorlagen in `cli/templates/`), Schlüssel beim
ersten Start in TS, Go und Rust (PF7). Abweichungen vom Plan und Befunde: (1) PN6 ist ohne
Umgebungsvariable gelöst: `net.json` enthält die Adresse zum Lauschen, `127.0.0.1` in `dev` und
`0.0.0.0` in jedem anderen Netz. (2) `--lang` wählt bei `new` die Programmiersprache; `de` und
`en` bleiben die Sprache der Ausgabe, beides geht zusammen. (3) Methoden heißen
`<service>.<methode>`, damit ein Recht mit Präfix genau einen Service trifft (PF2);
`access.datalog` gibt der Gruppe `users` dieses Präfix, in der Gruppe ist zuerst niemand, und
`invite.groups` erlaubt Einladungen in sie. (4) Ein Service behält in allen Netzen denselben Port,
ab 4100. (5) Go verwechselt ein Modul `image` mit seiner Standardbibliothek; der Modulname ist
darum `example.com/<name>`. (6) Ein Rust-Service hat eine eigene `[workspace]`-Tabelle, damit er
auch in einem anderen Workspace für sich baut; jeder hat dann ein eigenes `target/` (der erste
Bau dauert je Service Minuten, `dev` soll den Ordner teilen). (7) Die Vorlagen beenden sich auch
mit SIGTERM sauber, `STOPSIGNAL` ist nicht mehr nötig: In Docker Go und TypeScript in rund 0,5 s
mit Exit 0, ohne Root-Rechte, Schlüssel `0600` im Volume; ein nicht beschreibbarer Ordner ist ein
klarer Fehler. (8) `--lib <ordner>` nimmt die Bibliothek aus einem Checkout. Bis zur ersten
Veröffentlichung nimmt Rust das Git-Repository, und TypeScript braucht `--lib`; bei der
Veröffentlichung `RELEASED` in `cli/src/new_files.rs` auf `true` stellen. (9) Die Vorlagen sind
nicht dieselben Dateien wie in „Erste Schritte“: Methoden und Start stehen getrennt, mit Tests.
Die Seite wird darauf umgestellt. (10) Die App startet einen Knoten ohne Seed-Datei jetzt auch.
Geprüft: `cli/tests/new.rs` (5 Tests), `interop/new.ts` (je Sprache anlegen, bauen, testen,
starten, lokal und als Eingeladener über TCP aufrufen, 403 für andere Methoden, Neustart mit
derselben Peer-ID, nichts Geheimes in Git; in der CI).

Erledigt PN1 Schritt 2 (2026-12-23, SPEC 0.110): `alligator dev` (`cli/src/dev.rs`). (1) Die
Option heißt `--network`; `--net` ist bei Einladungen schon ein Schalter. (2) Änderungen erkennt
der Befehl ohne neues Paket: Er vergleicht alle 0,3 s Namen, Größen und Zeiten der Dateien und
wartet, bis zwei Blicke dasselbe sehen. `target`, `node_modules`, `dist`, versteckte Ordner und
die Lock-Dateien zählen nicht; bei `node.json` und `access.datalog` zählt der Inhalt. (3) Die
Programme liegen in `target/dev` unter zwei Namen im Wechsel, weil Windows ein laufendes Programm
nicht überschreiben lässt. (4) `new service --lang rust` schreibt im Projekt `.cargo/config.toml`:
Alle Rust-Services bauen in denselben Ordner, nur der erste Bau dauert Minuten; Cargo baut sie
dann nacheinander. (5) Unter Windows werden die Services bei einer Änderung hart beendet (es gibt
kein SIGTERM), bei Strg+C sauber. (6) `npm install` und `go mod tidy` laufen beim ersten Mal von
selbst, `npm install` auch nach einer Änderung der `package.json`. (7) TypeScript wird nicht
geprüft, weil Node.js die Typen nur entfernt; dafür bleibt `npm run check`. Geprüft:
`cli/tests/dev.rs` und `interop/new.ts` (alle drei zusammen, kaputter Code, reparierter Code).

Erledigt PN1 Schritt 3 (2026-12-23): Website. „Erste Schritte“ zeigt jetzt den Weg eines
Programmierers in sieben Schritten: installieren, Projekt, Service, starten, aufrufen, eigene
Methode, testen. Der gezeigte Code kommt aus `cli/templates/`. Neu sind die Anleitungen „Ein
Service in Docker“ und „Mehrere Instanzen in Kubernetes“, alles in fünf Sprachen. Jeder Befehl lief
wirklich, mit dem Go-Service: Container, Token, Aufruf über TCP, Compose; im lokalen Cluster zwei bis
vier Instanzen, 30 von 30 Aufrufen bei vier Instanzen, 40 von 40 beim Herunterskalieren, 40 von 40
beim Ausrollen einer neuen Version. Den Autoscaler hat nur der Cluster geprüft
(`--dry-run=server`), unter Last lief er nicht. TypeScript in Docker geht erst mit dem Paket auf npm;
Rust in Docker ist mit der neuen Vorlage nicht gebaut.

Erledigt PN1 Schritt 4 (2026-12-23, SPEC 0.112): `alligator allow` und `alligator network add`
(`cli/src/allow.rs`, `cli/src/json_edit.rs`) und der Schlüssel `peers` in `node.json` in TS, Go und
Rust (`namedPeer` / `NamedPeer` / `named_peer`). Entscheidungen und Abweichungen vom Plan:
(1) `peers` ist ein eigener Schlüssel neben `connect`: Er wirkt auch mit `"connect": false`. Die
Adressen eines Tickets kommen nach denen der Anwendung; zwei Namen für einen Peer sind erlaubt, die
eigene Peer-ID ist ein Fehler beim Start wie bei `connect.keep`. (2) `net.json` hat denselben
Schlüssel `peers`. Ein Eintrag dort geht in jedem Netz vor, auch in `dev`. (3) In `dev` nimmt der
Befehl die Adresse aus `listen` (`0.0.0.0` wird `127.0.0.1`, TLS zählt nicht). Hat der Service nur
Port 0, bekommt er einen festen: den ersten ab 4100, den kein Service des Projekts hat und der
gerade frei ist; er steht danach in seiner `node.json`, und der Befehl sagt es. (4) Das Token
bekommt ein `.from` mit der Peer-ID des Aufgerufenen, aber kein `.root`: So legt der Aufrufer es nur
diesem vor (sonst zählte es bei jedem Knoten zu den höchstens 8, EL26) und versucht nicht, es wie das
einer Einladung zu erneuern. (5) Noch einmal ausgeführt, ersetzt der Befehl das alte Token, auch wenn
eine Seite eine neue Peer-ID hat. Tokens aus Einladungen und von Hand hinterlegte bleiben. (6) Alles
wird vor der Frage nach der Passphrase geprüft; `node.json` ändert sich zuletzt, weil `alligator dev`
dann neu startet. Der Rest der Datei bleibt Zeichen für Zeichen gleich. (7) Der Befehl prüft, dass
der Aufgerufene dem Root vertraut, und `network add`, dass das Profil der Peer-ID passt.
Geprüft: 11 neue Fälle in `vectors/config.json`, Tests je Sprache (`js/src/peers.test.ts`,
`go/peers_test.go`, `rust/tests/peers.rs`), `cli/tests/allow.rs`, `interop/new-allow.ts` (Services in
Rust, TypeScript und Go rufen einander im Ring auf; ohne `allow` und ohne Token nicht), dazu die
Anleitung „Mehrere Services in einem Projekt“ in fünf Sprachen, jeder Befehl wirklich ausgeführt.
Nicht ausprobiert: zwei getrennte Server; das zweite Netz lief auf einem Rechner.

Dabei aufgefallen, offen:

| Nr. | Befund | Vorschlag |
|---|---|---|
| SA1 | Eine Methode bekommt den laufenden Knoten nicht. Wer in ihr einen anderen Service aufruft, muss ihn selbst übergeben (`setNode` in TS, Variable in Go, `OnceLock` in Rust); ein Aufruf in den ersten Augenblicken nach dem Start trifft ihn noch nicht an. | Den Knoten in allen drei Sprachen mit dem Aufruf übergeben (z. B. `c.node`). |
| SA2 | Ein laufender Knoten liest `held/` nur beim Start. Nach dem Verlängern muss der Aufrufer neu starten; läuft sein Token ab, merkt man es erst an den Aufrufen. | Der Knoten liest `held/` von selbst neu und meldet ein Token, das bald abläuft (Log, `admin.status`). |
| SA3 | Ohne gültiges Token endet ein Aufruf zwischen Services erst nach `admissionS` (10 s) und nur mit `502`: Der andere trennt die Verbindung (8.10), der Grund bleibt unklar. | Hat ein Knoten für einen Peer kein Token, soll die Meldung das sagen. |
| SA4 | `networks/dev/<service>/node.json` liegt in Git und enthält nach `allow` die Peer-ID vom Rechner dessen, der den Befehl ausführte; auch den Root von `dev` hat nur er. Ein zweiter Entwickler kann `dev` so nicht benutzen. | Je Entwickler ein eigenes Netz für die Entwicklung, nicht in Git; vor dem ersten Release entscheiden. |
| SA5 | Ein Name steht für genau einen Knoten. Mehrere Instanzen mit eigenem Schlüssel (Variante B, PN7) brauchen je einen Namen und ein eigenes `allow`. | Mit PN7 lösen: ein Name für mehrere Peers, verteilt nach 13.5. |
| SA6 | Eine Erlaubnis von `allow` ließ sich nicht zurücknehmen. Beim Verlängern löschte der Befehl das alte Token nur; dessen Revocation-ID kannte danach niemand mehr, eine Kopie galt bis zu 90 Tage weiter. | erledigt (0.117): `alligator deny`, siehe unten |
| SA7 | Niemand sah auf einen Blick, wer in einem Projekt wen aufrufen darf und bis wann. | erledigt (0.117): `alligator allow ls`, siehe unten |
| SA8 | Das `.from`, mit dem `allow` das Token an den aufgerufenen Service bindet, hat eine Nebenwirkung: Der Aufrufer lässt diesen Service zu, ohne Token (SPEC 8.10, gedacht für einladende Knoten). Rechte hat er dadurch keine, jeder Aufruf bekommt `403`; er sieht aber, welche Methoden es gibt. | So lassen: Der Aufrufer hat diesen Service selbst gewählt. In SPEC 11.4 festgehalten. |
| SA9 | Tokens, die `allow` vor 0.117 ausgestellt und dann ersetzt hat, stehen in keiner Liste und lassen sich nicht mehr einzeln widerrufen. | Betrifft nur Projekte vom 23.12.2026 mit der Fassung 0.112; sie laufen spätestens im März 2027 ab. Sonst ein neuer Root. |

Erledigt SA6 und SA7 (2026-12-23, SPEC 0.117): `alligator deny` (`cli/src/deny.rs`) und
`alligator allow ls` (`cli/src/allow_ls.rs`), dazu die Liste der ausgestellten Tokens
(`cli/src/allow_log.rs`). Entscheidungen:
(1) Die Liste liegt als `<root-datei>.allowed` neben dem Root, nicht im Projekt. Widerrufen kann nur,
wer den Root hat; die Widerrufe (`.revocations`) liegen auch dort, und beide gehören in dieselbe
Sicherung. Im Projekt läge sie in Git auch bei Leuten, die mit ihr nichts tun können.
(2) `allow` schreibt den Eintrag, bevor es das Token ablegt, damit nie ein Token ohne Eintrag gilt.
Tokens in `held/`, die in keiner Liste stehen (anderer Rechner, Fassung 0.112), nimmt es beim
Verlängern auf; `deny` und `ls` finden sie dort ebenfalls.
(3) `deny` widerruft zuerst und räumt danach beim Aufrufer auf: Bricht es dazwischen ab, gilt die
Erlaubnis nicht mehr, und ein zweiter Lauf bringt den Rest zu Ende. Ist alles widerrufen, braucht er
keine Passphrase.
(4) In `dev` bekommt ein laufender Service die Widerrufe über seine lokale Admin-API, sofort und
ohne Neustart; kennt er den ML-DSA-Schlüssel des Roots noch nicht, bekommt er ihn dabei
(`admin.roots.add`). Läuft er nicht, schreibt `deny` die Datei in `revocations/`, die der Knoten beim
Start liest und prüft.
(5) Für einen Server schreibt `deny` dieselben Dateien nach `networks/<netz>/<service>/`:
`revocations/` und `roots/` kopieren und neu starten geht auch ohne den Befehl `alligator` auf dem
Server und auch, wenn der Service noch nie ein Token dieses Roots sah. Dazu je Widerruf eine Datei
`revocations/<seq>.rev` für `alligator node revocations put`, ohne Neustart. In `revocations/` stehen
alle Widerrufe des Roots, nicht nur die des Paars, damit die Kopie auf dem Server nichts verliert.
(6) `ls` zeigt ohne `--network` alle Netze und mit einem Namen die Paare, in denen er auf einer der
beiden Seiten steht. Das neueste Token eines Paars zählt; ab 14 Tagen vor dem Ablauf stehen die Tage da.
(7) `access.datalog` kennt nur Rechte von Gruppen, keine einzelnen Peers (SPEC 8.4); deshalb zeigt
`ls` nur Gruppen. Lässt sich die Datei nicht lesen, nennt es sie mit dem Fehler. Wer in einer Gruppe
ist, steht in den Tokens; für Einladungen verweist es auf `alligator invite ls`.
(8) Ein Service darf nicht mehr `ls` heißen.
(9) Hat ein Netz mehrere Roots, kann nur der ausstellende ein Token widerrufen; der Widerruf eines
anderen gälte nirgends (SPEC 8.8). `deny` bricht dann ab, nennt den Root und verlangt `--file`.
(10) Die Sicherung eines Roots in der App nimmt `.allowed` mit (`ui/src-tauri/src/signing.rs`).
Geprüft: `cli/tests/allow.rs` (Kopie des ersten von zwei Tokens abgelehnt, über die offene Verbindung,
nach einem Neustart, und wenn der Service beim Widerruf nicht lief; ohne den Widerruf gälte sie noch),
`interop/new-allow.ts` (dasselbe mit laufenden Services in Rust, TypeScript und Go) und die Anleitung.
Nicht ausprobiert: ein echter Server.

Erledigt PN1 Schritt 5 (2026-12-23, SPEC 0.113): `alligator new app` (`cli/src/new_app.rs`, Vorlagen
in `cli/templates/app/`), ein Programm für die Konsole ohne Fenster in Rust, TypeScript und Go. Je
Sprache vier Dateien: `main` (Datenordner, Einladung, Aufruf), `app` (beitreten, starten,
aufrufen), `methods` (eine eigene Methode) und Tests im selben Prozess ohne Netz.

So arbeitet die Vorlage: (1) **Datenordner:** Windows `%LOCALAPPDATA%\<app>`, macOS
`~/Library/Application Support/<app>`, Linux `$XDG_DATA_HOME/<app>` oder `~/.local/share/<app>`;
`--data <ordner>` nimmt einen anderen, z. B. für eine zweite Installation zum Testen. Windows nicht
im wandernden Profil (`%APPDATA%`), sonst hätten zwei Rechner denselben Schlüssel (PN12).
(2) **Erster Start:** Die Einladung steht auf der Befehlszeile, oder die App fragt danach. Sie muss mit
`--net` ausgestellt sein, weil die App den `appKey` daraus nimmt; sonst sagt sie es. Sie zeigt die
Vergleichszahl für `--confirm`. `node.json` entsteht erst, wenn die Einladung angenommen ist; bricht der
erste Start ab, beginnt der nächste von vorn. (3) **Danach** steht der Service als Ticket in
`connect.keep`. Die App hält die Verbindung zu ihm und braucht keinen offenen Port (kein `listen`),
und der Service kann sie über dieselbe Verbindung zurückrufen. (4) **Rechte:** `access.datalog`
erlaubt niemandem etwas. Eine Zeile mit `group_prefix` steht als Kommentar bereit; der Service kommt mit
`invite create --mutual` in die Gruppe `services`. (5) Die App ruft `<service>.hello` des ersten Service
im Projekt auf, ohne Projekt `images.hello`.

Abweichungen vom Plan: (1) **`alligator dev` startet keine Apps**; nennt man eine, sagt der Befehl,
wie man sie startet. Eine App braucht eine Einladung und einen eigenen Datenordner; `dev` müsste beides
von selbst anlegen, sonst arbeiteten der Versuch und eine echte Installation auf demselben Rechner im
selben Ordner. Electron und Tauri bringen zudem ihren eigenen Startbefehl mit. Offen: ob
`alligator dev <app>` das später tun soll. (2) `new app` nimmt `--app-key`, `--profile` und `--root`
nicht an: Das alles kommt aus der Einladung.

| Nr. | Befund | Vorschlag |
|---|---|---|
| NA1 | **Adressen aus `connect.keep` gelten nur für die Schleife der dauerhaften Peers.** `nodeConnect` und `nodeCall` kennen sie nicht: In Rust endete ein Aufruf gleich nach `run_node` mit 503 „no address known for the peer“; in TS und Go ging er nur, weil die Schleife schon wählte. | Die Vorlagen geben die Adressen des Tickets bei jedem Aufruf mit. Besser: Der Manager nimmt die Tickets aus `connect.keep` als Quelle für Adressen, in allen drei Sprachen, mit Test; danach die Vorlagen kürzen. **Erledigt 2026-12-23 (SPEC 0.118), siehe unten.** |
| NA2 | **Neue Adresse des Service:** Die App kennt nur die Adressen aus der Einladung. Zieht der Service um, findet sie ihn nur über pkarr, `$lookup` oder mDNS; ist davon nichts eingerichtet, braucht sie eine neue Einladung. | In der Anleitung sagen: Einladungen mit einem DNS-Namen (`--addr /dns/…`) ausstellen. |
| NA3 | **Viele Apps hinter einer Adresse** (Firma, Mobilfunk): `keyFetchesPerIp` (10 pro Minute, PN8) begrenzt auch sie, wenn viele zugleich starten. Nicht gemessen. | Den statischen Schlüssel im Ticket mitgeben (wie `--static-ek`) oder im Datenordner merken. |

Geprüft: `cli/tests/new_app.rs` (3 Tests) und `interop/new-app.ts` (in der CI): je Sprache anlegen, bauen,
testen, ohne Einladung starten (Exit 1), mit Einladung beitreten, den Service aus `alligator dev`
aufrufen, Neustart ohne Einladung mit derselben Peer-ID, dieselbe Einladung ein zweites Mal
(abgelehnt), Rückruf mit `--mutual` und `--confirm` (gleiche Vergleichszahl auf beiden Seiten; 403, nach dem
Freischalten erlaubt), nichts Geheimes in Git. Die Tests der Vorlagen für Go und TypeScript liefen auch
in Linux-Containern. Nicht ausprobiert: Rust unter Linux, macOS, Electron und Tauri, eine App hinter einem
echten Router oder über ein Relay.

Eine Anleitung auf der Website braucht: einen Service mit Adresse im Internet (Docker-Anleitung),
`invite create` mit `--net` und wie die Einladung zum Benutzer kommt, das Einpacken in ein Programm zum
Installieren (`go build`, `cargo build --release`; für TypeScript Electron), ein Beispiel mit Fenster
(Tauri oder Electron, der Knoten im Hintergrundteil) und den Rückruf mit `--mutual` und `--confirm`.

Erledigt NA1 (2026-12-23, SPEC 0.118; 0.115 bis 0.117 haben andere Branches): `peers` (0.112) hatte
schon einen Weg für bekannte Adressen in den Verbindungsmanager gebracht. Die Tickets aus
`connect.keep` nehmen jetzt denselben (`managerTicket` in `js/src/connmgr.ts`, `managerTickets` in
`go/peers.go`, `manager_tickets` in `rust/src/peers.rs`): Der Knoten trägt beim Start die Adressen
aller Tickets aus `node.json` je Peer ein, zuerst die aus `connect.keep`, dann die aus `peers` nach
Namen, jede einmal; `nodeConnect` und `nodeCall` hängen sie an die Adressen der Anwendung an. Eine
eigene Quelle in `discover.ts` brauchte es nicht: Hinweise werden nicht gefiltert, Adressen aus
Quellen schon, und ein Ticket mit einer LAN-Adresse muss gelten.

Der Fehler war größer als im Befund: Gleich nach dem Start traf er auch Go, nicht nur Rust. Und
war die Verbindung zu einem dauerhaften Peer gerade verloren gegangen, endete ein Aufruf auch in TS
und Go mit „no address known for the peer“: Die Schleife wartet dann 1 s, und in dieser Zeit wählte
niemand. Der neue Test je Sprache prüft beides (`js/src/keep.test.ts`, `go/keep_test.go`,
`rust/tests/keep.rs`) und scheiterte vor der Änderung in allen dreien.
`callService` in den Vorlagen gibt keine Adressen mehr mit; `App.service` ist dort nur noch die
Peer-ID.

Erledigt PN1 Schritt 6 (2026-12-23, SPEC 0.114): `alligator types [ziel] --lang ts|go|rust
[--out datei] [--prefix p.] [--all] [--check]` (`cli/src/types.rs`, je Sprache eine Datei unter
`cli/src/types/`, Hilfscode in `cli/templates/types/`). (1) Das Ziel ist dasselbe wie bei
`node methods`, auch ohne Option wie bei `node connect`. **Abweichung vom Plan:** Eine Einladung
ist kein Ziel. `$describe` antwortet erst nach der Aufnahme, und die gibt es nur gegen Einlösen;
das verbraucht die Einladung und gehört zu `alligator invite accept`. Der Befehl sagt das. (2) Je
Methode eine Funktion mit den Parametern von `nodeCall`: Knoten, Peer, die Argumente, Optionen
(bei `sink` davor der Eingang). `source` und `duplex` geben einen Stream mit typisierten Items
zurück. `admin.*` und `node.*` nur mit `--all` oder wenn `--prefix` sie nennt; `$…` nie, dafür
hat die Bibliothek Funktionen. (3) Abbildung der Formen:

| Schema (SPEC 7.2) | TypeScript | Go | Rust |
|---|---|---|---|
| `str`, `bool`, `bytes` | `string`, `boolean`, `Uint8Array` | `string`, `bool`, `[]byte` | `String`, `bool`, `Vec<u8>`; als Argument `&str`, `&[u8]` |
| `uint`, `int` mit `min` ≥ 0 | `number \| bigint`; nur `number`, wenn `min` und `max` sicher sind | `uint64` | `u64` |
| `int` | wie oben | `int64` | `i64` |
| `float` | `number` | `float64` | `f64` |
| `null` | `null`; als Ergebnis `void` | `struct{}`; als Ergebnis nur `error` | `()` |
| `any`, unbekannte oder kaputte Form | `alligator.Value` | `any` | `alligator::Value` |
| `peer-id` | `alligator.PeerId` | `alligator.PeerID` | `PeerId` |
| `array` | `Array<T>` | `[]T` | `Vec<T>` |
| `map` | `Map<alligator.MapKey, T>` | `map[any]T` | `BTreeMap<MapKey, T>` |
| `struct` | Objekt-Typ | `struct` | `struct` |
| `tuple` | Tupel mit Namen | `struct` | Tupel-`struct` |
| `enum` aus Texten | `"a" \| "b"` | Typ mit Konstanten | `enum` |
| `enum` aus Zahlen | `1 \| 2` | `uint64` oder `int64` | `u64` oder `i64` |
| `union` | `A \| B` | Interface, das nur die Formen erfüllen | `enum` |
| `union` mit `null` | `T \| null` | `*T` oder `nil` | `Option<T>` |
| `opt` | `?` | `*T` oder `nil` | `Option<T>` |

Dasselbe Schema ist überall derselbe Typ, so passt das Ergebnis einer Methode in die nächste. (4)
**Namen:** Aus dem Namen im Protokoll bleiben nur ASCII-Buchstaben und Ziffern, geschrieben wie in
der Sprache üblich (`heldFor`, `HeldFor`, `held_for`), höchstens 60 Zeichen. Mit `--prefix` fällt
der Teil bis zum letzten Trennzeichen weg. Eine Ziffer am Anfang bekommt ein `x` davor, ein
reserviertes Wort ein `_` dahinter, ein leerer Name heißt `method<ID>`. Bei gleichen Namen behält
die Methode mit der kleinsten ID ihren, die anderen bekommen `_<ID>`; so ändert eine neue Methode
die Namen der alten nicht. Ein Argument heißt wie seine Beschreibung, wenn diese höchstens drei
Wörter und 24 Zeichen hat, sonst `arg1`, `arg2` … Weglassen lassen sich Argumente nur am Ende
(7.2); fehlt eines dazwischen, geht dort `null` mit, und der Knoten entscheidet. (5) **Fremde Texte:** Eine Beschreibung wird zu
einer sichtbaren Zeile mit höchstens 500 Zeichen, ohne Steuerzeichen, Zeichen ohne Breite und
Umkehrungen der Schreibrichtung. In Literalen stehen nur druckbares ASCII und lateinische
Buchstaben, alles andere als Escape. In TypeScript verlieren `*/` und `@ts-` ihre Wirkung, in Go
steht der Name vor dem Text, in Rust ist Markdown maskiert: Sonst führte `cargo test` einen
Codeblock aus der Beschreibung aus. (6) Der Wert eines Knotens wird geprüft, bevor er den Typ
bekommt; ein Fehler nennt die Stelle (`result.width: type`). `min`, `max` und Listen erlaubter
Zahlen prüft nur TypeScript, weil es dafür die Prüfung der Bibliothek nimmt. Was der Service seit
der Datei ergänzt hat, übergeht sie (PN20, Tabelle unten). (7) Die ersten zwei
Zeilen sagen, dass die Datei erzeugt ist, von welchem Knoten (gekürzt) und mit welchem
Manifest-Hash. `--check` vergleicht ohne die zweite Zeile, denn jeder Rechner hat in `dev` seine
eigene Peer-ID, und endet mit 1, wenn die Datei veraltet ist. `--out` ersetzt nur eine Datei, die
dieser Befehl geschrieben hat. (8) Neu in der npm-Bibliothek ist nur der Export des Typs
`ConnectOptions`; Go und Rust hatten ihn schon. Prüfung: `node interop/types.ts` baut die Dateien
für drei Services in je ein kleines Programm in TypeScript, Go und Rust und ruft auf: alle Formen,
`source`, `sink`, `duplex`, `notify`, dazu zwölf Methoden mit feindlichen Namen und Texten;
der dritte Service läuft in einer neueren Fassung als seine Dateien (PN20). `tsc --strict`,
`gofmt`, `go vet` und `rustfmt` nehmen die Dateien, wie sie sind.

**Was ältere Programme vertragen, wenn sich ein Service ändert** (PN20, Frage des Nutzers
2026-12-23). „Älter“ heißt: gebaut mit einer Datei aus `alligator types` von vor der Änderung.

| Änderung am Service | Älteres Programm |
|---|---|
| neue Methode | läuft weiter |
| neues Argument am Ende mit `opt`, neues Feld mit `opt` in einem Argument | läuft weiter |
| neues Feld in Ergebnis oder Item, neues Element am Ende eines Tupels dort | läuft weiter, sieht es nicht |
| neues Feld in einer Form einer `union` | läuft weiter; passt der Wert damit genau auf eine andere Form, bekommt es diese |
| Feld mit `opt` aus Ergebnis oder Item entfernt | läuft weiter, das Feld fehlt |
| neuer Text in einem `enum`, neue Form in einer `union` | läuft, bis ein solcher Wert kommt: `result: enum`, `result: type` |
| Pflichtfeld aus Ergebnis oder Item entfernt oder umbenannt | Fehler `result.name: missing` |
| Typ eines Feldes in Ergebnis oder Item geändert | Fehler `result.at.city: type` |
| neues Pflichtargument, neues Pflichtfeld in einem Argument | Fehler 400 vom Service, `args[1]: missing` |
| Feld aus einem Argument entfernt | Fehler 400 vom Service, `args[0].x: unknown`, wenn das Programm es sendet |
| Methode entfernt oder umbenannt | Fehler 404 |

**Regel:** Für eine Änderung, die ältere Programme nicht vertragen, eine neue Methode neben die alte
stellen (z. B. `bilder.resize2` neben `bilder.resize`) und die alte erst entfernen, wenn alle
Aufrufer aktualisiert sind. Bei verträglichen Änderungen zuerst den Service aktualisieren, dann die
Aufrufer: Einer neueren Datei kann bei einem älteren Service ein Pflichtfeld fehlen.

Erledigt PN1 Schritt 7 (2026-12-23, SPEC 0.115): `alligator run` für alle Sprachen, `--module` ist
weg. (1) `alligator run <service> [--network n] [-- …]` baut einmal und startet
(`cli/src/service.rs`, gemeinsam mit `dev`). Unter Linux und macOS nimmt das Programm den Platz des
Befehls ein (`exec`), Signale und Exit-Code sind also seine eigenen; unter Windows wartet der
Befehl, das Programm bekommt Strg+C selbst, ein zweites Strg+C beendet es hart. (2) **Regel, wenn
beides passt: Der Code geht vor.** Ein Service des Projekts oder ein Ordner mit Paketdatei wird
gebaut, auch wenn darin eine `node.json` liegt. Eine Datei `node.json` oder ein Ordner nur mit
einer `node.json` startet einen Knoten ohne eigene Methoden. (3) **Rust baut `run` mit
`--release`:** Was `run` startet, ist zum Benutzen da, wie das Image aus dem Dockerfile. Gemessen auf diesem
Rechner, je zweimal 45 neue Aufrufer im Profil `pq` über `127.0.0.1`, Mittelwert (Median) für den
ganzen Aufbau samt dem Anteil des Aufrufers in TypeScript: 33 ms mit `--release`, 80 ms ohne; das
Programm ist 14 statt 26 MB groß. Dafür dauert der erste Bau einige Minuten. Für schnelles Bauen
beim Schreiben gibt es `dev`. (4) Die Programme von `run` liegen in
`target/run`, eins je Service und Netz; so laufen `dev` und `run` nebeneinander. (5) Alles nach
`--` geht unverändert an das Programm, bei `run` und bei `dev` mit genau einem Service. (6) Die App
startet eigene Programme weiter: Statt `--module` trägt man das Programm ein; ob der Knoten läuft,
fragt sie ihn selbst über den lokalen Transport, denn ein Programm schreibt keine Startzeile.
(7) Website: Die Anleitungen Methoden in TypeScript, Streams, Einladungen, Lastverteilung und
Browser gehen jetzt mit `alligator new service`, `dev` und `run`; jeder Befehl lief wirklich, auf
`127.0.0.1`. (8) PN2, PN8 und PN9 sind im Befehl erledigt, mit Tests (`cli/tests/cli.rs`,
`remote_call.rs`, `run.rs`). Geprüft: `interop/new.ts` startet jeden Service auch mit `run`, in
allen drei Sprachen; unter Windows Strg+C und Exit-Code von Hand; unter Linux (Container, Go und
TypeScript) SIGTERM mit Exit-Code 0, 1 bei einem gescheiterten Programm, Argumente nach `--` und kein
Prozess, der übrig bleibt; die Abnahme der App im Profil `pq` (33 Schritte). Nicht geprüft: macOS
und ein Rust-Service unter Linux.

| Nr. | Befund aus Schritt 7 | Stand |
|---|---|---|
| PN15 | **`dev` startete neu nach `node connect`:** Liegt das Ziel (`admin.target.json`, `admin.seed`, `admin.keys.json`) im Ordner eines einzelnen Service, hielt `dev` das für eine Änderung am Code. | Behoben: Diese Dateien zählen nicht mehr. |
| PN16 | **Gemerkte Schlüssel und das Ziel in Git:** `admin.keys.json` ist neu und nennt, mit wem man spricht. | Steht in der `.gitignore` neuer Projekte. |
| PN17 | **App, „im lokalen Netz erreichbar“:** Ein Knoten ohne `listen` galt in der App als im Netz erreichbar, und das Ausschalten trug ihm eine Adresse ein. | Behoben (`ui/src/services/lan.ts`), mit Test. |
| PN18 | **Browser-Beispiel:** Der Webserver der Anleitung lieferte den Ordner mit `node/node.seed` und dem Root mit aus. | Behoben: Der Service liegt jetzt neben dem Ordner der Seite, nicht darin. |
| PN19 | **Die App baut keine Services:** Sie startet ein fertiges Programm, aber keinen Service-Ordner wie `alligator run <service>`. | Entschieden vom Nutzer 2026-12-23: vorerst nicht, später möglich (siehe unten). |

**Services in der App bauen (PN19), Idee für später, ohne Zeitplan.** Vorerst nicht, weil es wenig
bringt: Wer einen Service schreibt, hat ein Terminal offen und nimmt dort `alligator dev` oder
`run`; verwalten kann die App den laufenden Service trotzdem. Zum Bauen müsste sie `cargo`, `go` und
`npm` finden und Baufehler verständlich zeigen, und beim Bauen läuft fremder Code aus Paketen, in
einer App, die auch Schlüssel verwendet. Wenn es später kommt, dann so: Die App baut nicht selbst,
sondern startet `alligator run <service>` und zeigt dessen Ausgabe; so gibt es den Code zum Bauen nur
einmal. Nötig sind ein Feld für den Ordner des Service, ein Zustand „baut“ ohne die Grenze von 30 s
beim Start, die Texte in allen fünf Dateien und der Befehl `alligator` neben der App. Es lohnt sich,
sobald Leute ohne Terminal Services aus ihrem Code starten sollen.

### AK Zufälliger App-Key (geplant 2026-12-23, SPEC 0.QQQ)

**Anlass:** Der Nutzer fragte, ob es Besseres gibt als den `appKey`. Der `appKey` bleibt: Er trennt
Netze (Prologue, SPEC 4) und verdeckt die Knoten in mDNS, pkarr und DHT (`k_net`, SPEC 2). Wer etwas
aufrufen darf, entscheiden weiterhin die Tokens. Verdeckt ist aber nur, was niemand erraten kann.

**Befund:** Die App erzeugt für ein neues Netz einen zufälligen Schlüssel (`randomAppKey`). Der Befehl
nimmt ohne `--app-key` den Namen: `new project` und `new network` `<projekt>-<netz>` (z. B.
`my-stack-prod`), `new service` ohne Projekt den Namen des Service. Dazu steht der Schlüssel in
`net.json` und in jeder `node.json`, und beide gehören in Git (PN13). Wer ein DHT-Paket mitliest, kann
Namen beliebig oft durchprobieren, ohne einen Knoten zu fragen, denn `k_dht` hängt nur vom `appKey` ab.
Mit dem richtigen kann er fremde Pakete lesen und sich selbst in die Tabellen stellen (Sybil,
Abschnitt 69). Methoden aufrufen kann er nicht.

**Geprüfte Alternativen:**

| Möglichkeit | Warum nicht (allein) |
|---|---|
| Nur Ausweise je Gerät, kein gemeinsamer Schlüssel | Die Ausweise gibt es schon (Tokens, geschlossener Modus). Ohne gemeinsamen Schlüssel müsste ein Knoten Fremden antworten, und mDNS, pkarr und DHT hätten nichts, womit sie die Peer-ID verdecken. |
| Gruppenschlüssel, der sich selbst erneuert (wie in Gruppenchats) | Ausgeschlossene Geräte verlören ihn von selbst. Dafür braucht es eine Reihenfolge der Änderungen für alle und einen Weg für Geräte, die lange offline waren. Zu viel Aufwand für diesen Nutzen; OF4 (von Hand gewechselt, mit Übergangszeit) reicht zuerst. Für große Netze kommt er nach der Alpha als eigene Phase (GS). |

**Festlegungen (Vorschlag vom Nutzer angenommen 2026-12-23):**

| Nr. | Thema | Festlegung |
|---|---|---|
| AK1 | Zufällig als Standard | `new project`, `new network`, `new service` ohne Projekt und `node init` ohne `--app-key` und ohne `--invite` erzeugen 16 zufällige Bytes. `node init` sagt dazu, dass ein neues Netz entstanden ist und wie man in ein bestehendes kommt (`--invite` oder `--app-key`); bisher war das ein Fehler. |
| AK2 | Form | base32 klein, 26 Zeichen, wie bei der Peer-ID. Die App wechselt von 32 Zeichen hex auf dieselbe Form. Das spart 10 Zeichen in jeder Einladung mit `net`. Andere Werte (1 bis 256 Byte UTF-8) bleiben erlaubt. |
| AK3 | Eigene Datei | Neuer Schlüssel `appKeyFile` in `node.json`: Pfad einer Datei mit dem `appKey` in einer Zeile, relativ zu `node.json` wie `seed`. Genau einer von `appKey` und `appKeyFile` muss da sein; beide zusammen sind ein Fehler (`conflict`). In allen drei Sprachen, mit Vektoren in `vectors/config.json`. |
| AK4 | Ort im Projekt | `networks/<netz>/app.key` ist die Vorlage, jeder Service hat eine Kopie `networks/<netz>/<service>/app.key`, denn auf den Server kommt nur dieser Ordner. `net.json` und `node.json` nennen den Schlüssel nicht mehr. Git beachtet die Datei schon heute nicht (`networks/**/*.key`); in `dockerignore` kommt `*.key` dazu. |
| AK5 | Datei fehlt | Nach `git clone` fehlt `app.key`. Für `dev` legt der Befehl eine neue an, wie den Seed (PF7). Für jedes andere Netz ist es ein Fehler, der sagt, woher die Datei kommt: von jemandem aus dem Team oder aus der Sicherung. Nie still eine neue anlegen, sonst entstünde unbemerkt ein zweites Netz. |
| AK6 | Sicherung | `new network` sagt, dass `app.key` und der Root zusammen gesichert werden müssen. |
| AK7 | Nicht anzeigen | Der `appKey` gilt als geheim: Der Befehl nennt nur noch den Pfad (bisher steht er in der Meldung von `new network`). Neu ist `--app-key-file <datei>`, damit er nicht im Verlauf der Shell landet. |
| AK8 | Warnung | Befehl und App warnen bei weniger als 20 Zeichen oder wenn der Name von Projekt, Netz oder Service darin steckt. Mit `dht` steht die Warnung auch in der Start-Zeile und in `node status` (erweitert DQ11). Kein Fehler: Tests, Beispiele und Netze nur auf `127.0.0.1` brauchen kein Geheimnis. |
| AK9 | Bestehende Netze | `appKey` in `node.json` und `net.json` gilt weiter, niemand muss umstellen. Ein neuer Schlüssel in einem bestehenden Netz ist ein Wechsel auf allen Knoten zugleich (OF4). |
| AK10 | Andere Firma, neues Gerät | Unverändert: Der `appKey` kommt mit der Einladung (`net`, `device`) oder als Datei. Apps aus `new app` und Knoten der App behalten `appKey` in `node.json`; diese Datei liegt im Datenordner des Benutzers, nicht in Git. |

**Einladungen (gemessen, höchstens 300 Zeichen):** `pq` mit einer IPv4-Adresse hat ohne `appKey` 172
Zeichen, mit AK2 217 (mit hex 227), mit IPv4 und IPv6 zusammen 251. Direkte Adressen passen also
weiterhin. Ein Relay passt in `pq` neben einem zufälligen `appKey` nie (heute schon ab 6 Zeichen nicht);
damit wird die offene höhere Grenze aus RF19 wichtiger.

**Schritte** (nach Phase 4d, weil beide `config` und den Start ändern; vor der ersten Veröffentlichung,
weil danach Projekte mit erratbaren Schlüsseln entstünden):

| Schritt | Inhalt | Prüfung |
|---|---|---|
| AK.1 | `appKeyFile` in SPEC 11.4 und Anhang C, Lesen und Prüfen in TS, Go und Rust | Vektoren: nur `appKey`, nur `appKeyFile`, beide, keiner, Datei fehlt, Datei leer, Zeilenende am Schluss; Knoten mit Datei und Knoten mit Wert verbinden sich in allen Kombinationen |
| AK.2 | Befehl: AK1, AK2, AK4 bis AK8, Vorlagen, Texte de und en | Zwei `new network` geben verschiedene Schlüssel; kein Schlüssel in den Dateien, die Git aufnimmt (`interop/new.ts` prüft das schon für Seeds); `git clone` ohne `app.key`: `dev` läuft, `prod` nennt den Fehler; ein altes Projekt läuft unverändert |
| AK.3 | App: `appKeyFile` lesen, Form nach AK2, Warnung nach AK8, Texte in allen fünf Dateien | Abnahme der App; ein Knoten aus einem Projekt startet in der App |
| AK.4 | Anleitungen und Website: Projekt, Docker, Kubernetes (`app.key` kommt mit dem Ordner ins Secret), mehrere Services | Jeder Befehl wirklich gelaufen |

Erledigt AK.1 (2026-12-24, SPEC 0.QQQ): `appKeyFile` in `node.json`, in TS, Go und Rust gleich. Nach dem
Laden steht der Schlüssel wie bisher in `config.appKey`; Handshake, mDNS, pkarr, DHT, Mainline und
Einladungen mussten nicht geändert werden. Vektoren: 7 neue Fälle für `node.json` (jetzt 235) und 18
Inhalte der Datei, die jede Sprache wirklich aus dem Dateisystem lädt. Neu ist `interop/app-key.ts`, auch
am Ende von `interop/run.ts`: jede Sprache als Server und als Client, je einmal mit Wert und mit Datei (36
Kombinationen), dazu je Sprache ein anderer Schlüssel in der Datei, der keine Verbindung bekommt.

| Nr. | Befund | Lösung |
|---|---|---|
| AK11 | **Unsichtbare Zeichen**: `echo "…" > app.key` schreibt in der alten PowerShell UTF-16, manche Editoren setzen ein BOM oder lassen ein Leerzeichen am Ende stehen. Der Knoten liefe damit, aber in einem anderen Netz, und fände niemanden. | Strenger als beim Seed: nur UTF-8 in einer Zeile, ohne Steuerzeichen, BOM und Leerzeichen am Rand; sonst `format`. Ein Zeilenende am Schluss zählt nicht. |
| AK12 | Wie sich die Datei beim ersten Start verhält, stand nicht im Plan. Den Seed legt ein Knoten an, wenn er fehlt (0.110). | Den `appKey` nie: Es entstünde unbemerkt ein zweites Netz (wie AK5). Fehlt die Datei, legt er auch den Seed nicht an, wie bei jedem anderen Fehler. |

Erledigt AK.2 (2026-12-24, SPEC 0.QQQ): `new project`, `new network`, `new service` ohne Projekt und
`node init` machen einen zufälligen `appKey` (AK1, AK2). Er steht nur noch in `app.key`, dazu eine Kopie
je Service (AK4), und der Befehl nennt nur den Pfad (AK7). Neu ist `--app-key-file`, überall, wo es
`--app-key` gibt. Fehlt die Datei, verhält sich der Befehl wie in AK5; `new network` sagt, was zu sichern
ist (AK6). Die Warnung (AK8) kommt beim Anlegen, bei `node check` und mit `dht` oder `mainline` beim Start
und in `node status`. Der Knoten selbst meldet `weak-key` jetzt auch bei `dht` (TS, Go und Rust).
`interop/new.ts` prüft dazu einen echten `git clone`: `dev` läuft dort mit einem neuen Schlüssel, `prod`
nennt den Fehler, und in keiner Datei, die Git nimmt, steht ein Schlüssel.

| Nr. | Befund | Lösung |
|---|---|---|
| AK13 | **Namen durch Zufall**: Ein zufälliger Schlüssel enthält etwa einmal in 1400 Netzen „dev“ oder einen anderen kurzen Namen. Die Warnung wäre dann falsch. | Schlüssel in der Form von AK2 (26 Zeichen base32 mit mindestens einer Ziffer) sind ausgenommen, Namen unter 3 Zeichen zählen nie. |
| AK14 | **`node init`** stand in AK1, aber nicht, wohin der Schlüssel kommt. | Der zufällige und der aus `--app-key-file` stehen in `app.key` neben `node.json`. Ein Wert aus `--app-key` oder aus einer Einladung bleibt in `node.json` wie bisher. |
| AK15 | **Neuer Service nach `git clone`**: Wer den Schlüssel von `prod` nicht hat, soll trotzdem einen Service anlegen können. | Die Einstellungen für `prod` entstehen ohne `app.key`, mit einem Hinweis, wohin die Datei gehört. |
| AK16 | **Nur eine der Dateien fehlt** oder eine Kopie hat einen anderen Inhalt, z. B. weil jemand nur die Vorlage getauscht hat. | Fehlt eine, kommt sie aus der anderen: Es ist dasselbe Netz. Sind sie verschieden, startet der Service mit seiner Kopie, und der Befehl warnt. |
| AK17 | **Der Knoten kennt keine Namen** von Projekt, Netz und Service; auf einem Server liegt nur sein Ordner. | Er prüft nur die Länge. Die Namen prüft der Befehl, aus dem Pfad `networks/<netz>/<service>/node.json`. |

Erledigt AK.3 (2026-12-24, SPEC 0.QQQ): Ein Knoten aus einem Projekt startet in der App, auch wenn sein
`appKey` in `app.key` steht; fehlt die Datei, nennt die App sie und legt keine an. Neue Schlüssel haben die
Form von AK2. Die Warnung (AK8) kommt unter dem Eingabefeld für einen neuen Knoten, in der Übersicht und in
der Zentrale beim Knoten. Texte in allen fünf Dateien.

| Nr. | Befund | Lösung |
|---|---|---|
| AK18 | **Zweiter Knoten im selben Netz**: Das Formular übernimmt den `appKey` eines laufenden Knotens aus dessen `node.json`. Mit `appKeyFile` steht er dort nicht, das Feld bliebe leer. | Die Oberfläche nennt nur den Knoten (`appKeyFrom`), der Rust-Teil holt den Schlüssel. Im leeren Feld steht „wie bei Knoten …“. |
| AK19 | **Verbindungscode von Hand** (der Text mit Ticket, Token und `appKey`): Er las den Schlüssel ebenso aus `node.json`. | Der Rust-Teil gibt den Schlüssel für diesen Text heraus (`app_key_read`), auch aus `app.key`. |
| AK20 | **Dieselben Regeln** für „zufällig“ und „erratbar“ brauchen jetzt der Befehl und die App. | Sie stehen einmal in der Rust-Bibliothek (`alligator::app_key`). Die Oberfläche hat eine kleine eigene Fassung für die Warnung beim Tippen. |

### MB Beschreibungen der Methoden in mehreren Sprachen (geplant 2026-12-24, noch nicht umgesetzt)

**Wunsch des Nutzers 2026-12-24:** „könnte man die descripe von den methoden auch übersetzen und in den sprachen
anbieten?“ Angenommen am selben Tag, beide Teile. Nach AK und vor NR1, weil es das Protokoll ändert.

**Heute:** `desc` und `usage` in `$describe` (7.2) sind je ein Text. Die 39 Texte der eingebauten Methoden in
`js/src/admin.ts` sind englisch, auch in der deutschen App.

| Nr. | Festlegung |
|---|---|
| MB1 | **Eingebaute Methoden** (`admin.`, `node.`) übersetzen App und Befehl selbst, wie ihre übrigen Texte. Die Namen sind dem Knoten vorbehalten (7.1), eine eigene Methode kann sie nicht tragen. Fehlt ein Text (neuerer Knoten), gilt der des Knotens. Kein neues Format. |
| MB2 | **Eigene Methoden:** `desc` und `usage` dürfen in der Bibliothek ein Text sein (wie heute) oder eine Map Sprache → Text, auch das `desc` in Schemas: `desc: { en: "greets", de: "begrüßt" }`. In TS, Go und Rust gleich. |
| MB3 | **Auf der Leitung** fragt `$describe [sprache]` nach einer Sprache (BCP 47, z. B. `de` oder `de-CH`), `$describe []` bleibt wie heute. Die Antwort hat das heutige Format mit einem Text je Stelle, in der Sprache, die der Knoten dafür hat. So wird sie nicht mit jeder Sprache größer: Der Verteiler (13.5) fragt `$describe` je Verbindung ab. |
| MB4 | **Wahl** je Text: die genaue Sprache, dann ohne Region (`de-CH` → `de`), dann der Standardtext: `en`, sonst die erste Sprache nach Alphabet. Gleich in allen drei Sprachen, mit Vektoren. |
| MB5 | **Ältere Knoten** antworten auf Argumente mit `400`. Wer fragt, fragt dann noch einmal mit `[]`. |
| MB6 | **Datenschutz:** Die Sprache geht nur mit, wenn ein Mensch die Methoden ansieht (App, `alligator node methods`), nie beim Verteiler und nie bei `alligator types`. |
| MB7 | **Grenzen:** Sprachangabe höchstens 35 Byte, sonst `400`; eine unbekannte gibt den Standardtext, keinen Fehler. `describeFault` prüft die Maps beim Start. |
| MB8 | **Nicht übersetzt:** Namen der Methoden und Felder (an ihnen hängen Aufrufe und Rechte) und Fehlermeldungen. Auch keinen eigenen Titel für die Anzeige (`title`, vorgeschlagen und vom Nutzer am 2026-12-24 abgelehnt: „Nur Beschreibung“). |

| Schritt | Inhalt | Prüfung |
|---|---|---|
| MB.1 | MB1: Texte in allen fünf Dateien der App und in `cli/src/messages.rs` (de, en) | Ein Test holt die Namen aus `$describe` eines Knotens und ist rot, wenn einer eingebauten Methode ein Text fehlt; Abnahme der App auf Deutsch und Französisch |
| MB.2 | MB2 bis MB5, MB7 in SPEC 7.2, TS, Go und Rust | Vektoren für die Wahl der Sprache und für falsche Maps; Interop über alle neun Kombinationen, auch gegen einen Knoten ohne MB |
| MB.3 | App und `alligator node methods` fragen in ihrer Sprache (MB6); Beispiel in den Vorlagen von `alligator new` und in den Anleitungen zu eigenen Methoden | Wechsel der Sprache in der App zeigt die anderen Texte ohne neue Verbindung; der Verteiler schickt weiter `[]` |

### LF Aufbewahrung der Logs einstellen (geplant 2026-12-24, noch nicht umgesetzt)

**Anlass:** Frage des Nutzers 2026-12-24, ob Alligator für Firmen in China passt. Dort müssen Firmen Logs länger
aufheben, nach Fachseiten mindestens sechs Monate (nicht am Gesetzestext geprüft). Auch anderswo ist das oft
verlangt. Angenommen am selben Tag, vor der Alpha.

**Heute:** 14.3 erlaubt einem Betreiber, die Fristen zu ändern. In TS, Go und Rust sind sie aber fest: 30 Tage für
Einträge, 7 Tage bis zur gekürzten IP-Adresse.

| Nr. | Festlegung |
|---|---|
| LF1 | **`log` in `node.json`** (11.4): `{"keepDays": 30, "ipDays": 7}`. `keepDays` 1–730, `ipDays` 0–730 (0 = schon beim Schreiben gekürzt). Fehlt `ipDays`, gilt 7 oder `keepDays`, wenn das kleiner ist; ein größeres `ipDays` als `keepDays` ist ein Fehler (`conflict`). |
| LF2 | **Standard bleibt** 30 und 7 Tage. Ohne eigenes Zutun ändert sich nichts (14.2). |
| LF3 | **Ändern nur am Knoten selbst:** in `node.json` oder mit `admin.config.set` über den lokalen Transport. Über das Netz `403`, auch mit `adminRemote`: Wer einen Knoten aus der Ferne übernimmt, könnte sonst mit `keepDays: 1` seine Spuren löschen. |
| LF4 | **`log-key`** wechselt weiter alle 30 Tage. Ein alter Schlüssel bleibt, bis sein Nachfolger älter als `keepDays` ist, sonst fände die Auskunft (14.4) die alten Einträge nicht mehr. `log-until` rechnet mit der eingestellten Frist. |
| LF5 | **Größe:** Heute begrenzt nur die Rate (100 Einträge je Sekunde, 9.2). Ein Eintrag hat 37 bis 72 Byte (gemessen), bei voller Rate wären das gerechnet 320 bis 620 MB am Tag. Darum höchstens 16 MB je Tag, danach nur noch zählen (`dropped`). Alte Einträge verdrängt das nie, sonst könnte ein Angreifer Spuren überschreiben. |
| LF6 | **Lesen und Aufräumen Tag für Tag:** `readAudit` lädt heute alle Tage auf einmal in den Speicher, das Aufräumen liest täglich jede Datei. Bei zwei Jahren muss beides Datei für Datei gehen, und fertig gekürzte Tage werden nicht mehr gelesen. |
| LF7 | **Hinweise:** Über 30 Tage sagt die App, dass man dafür einen Grund braucht (DSGVO, DSG). Beim Verkürzen sagt sie vorher, dass ältere Einträge beim nächsten Start gelöscht werden. Verlängern holt nichts zurück. |

| Schritt | Inhalt | Prüfung |
|---|---|---|
| LF.1 | LF1 bis LF6 in SPEC 9.3, 11.1, 11.4 und 14.3, in TS, Go und Rust | Konfig-Vektoren (Grenzen, `conflict`, fehlendes `ipDays`); `vectors/audit.json` mit anderer Frist; Auskunft findet Einträge unter dem ältesten Schlüssel; `403` über das Netz |
| LF.2 | App (zwei Regler, LF7, alle fünf Textdateien) und Anleitung zum Datenschutz | Abnahme der App: Frist ändern, Neustart, Anzeige stimmt |

**Reihenfolge:** nach MB und vor NR1. Nicht zugleich mit AK: Beide ändern `node.json` und `vectors/config.json`.

**Zwei Befunde dabei**, vom Nutzer am 2026-12-24 beide zum Einplanen angenommen:

- **LF8 Zugriffe:** Das Log enthält nur Abgelehntes, Fehler und Einladungen (9.3), keine gelungenen Verbindungen und
  Aufrufe. Wer nachweisen muss, wer wann zugegriffen hat, findet das dort nicht. Die Tabelle in 14.1 sagt „wer wann
  welche Methode aufgerufen hat“ und verspricht damit zu viel; LF.1 berichtigt den Satz.
- **LF9 Übersicht:** `alligator privacy report` steht in 14.5 (D7), ist aber noch in keinem Programm gebaut.

| Nr. | Festlegung |
|---|---|
| LF10 | **`log.access`** in `node.json`: `false` (Standard, 14.2) oder `true`. Es sind mehr Personendaten, darum nur auf ausdrücklichen Wunsch. Ändern wie LF3 nur am Knoten selbst, denn sonst ließe es sich aus der Ferne abschalten. |
| LF11 | **Zwei neue Arten** in `audit-entry`: `open` (Verbindung zugelassen, mit Pseudonym und IP-Adresse) und `call` (App-Methode angenommen, mit Pseudonym und Name der Methode, auch bei NOTIFY). Nie Argumente, Ergebnisse oder Inhalte. Methoden mit `$` und `node.` kommen nicht hinein, `admin.` schon. |
| LF12 | **Eigene Grenzen:** `open` und `call` zählen getrennt von den Einträgen zur Sicherheit, mit eigener Rate und eigenen 16 MB am Tag (LF5). Sonst könnte jemand mit vielen erlaubten Aufrufen die Meldungen über abgelehnte verdrängen. |
| LF13 | **Sonst wie das übrige Log:** Pseudonyme, Fristen (LF1), Lesen mit `admin.log`, Auskunft mit `admin.privacy.export`. `admin.privacy.delete` nennt Zahl und Frist, löscht sie aber nicht (PV6). Programme, die eine Art nicht kennen, zeigen sie mit ihrem Namen an. |
| LF14 | **`alligator privacy report [<ordner>…]`** liest `node.json` ohne laufenden Knoten, bei einem Projekt alle Knoten darin. Je Knoten: welche Daten, wo sie liegen, wie lange, an wen (Relays, pkarr, Server der eigenen und der Mainline DHT). Text auf Deutsch oder Englisch, mit `--json` für Programme. Nie `appKey`, Schlüssel, Tokens oder ganze Tickets. |
| LF15 | **Grundlage, kein fertiges Dokument:** Zweck, Rechtsgrund und Verantwortliche kennt nur der Betreiber. Die Übersicht lässt dafür benannte Lücken (Art. 30 DSGVO, Art. 12 DSG). |

| Schritt | Inhalt | Prüfung |
|---|---|---|
| LF.3 | LF10 bis LF13 in SPEC 9.3, 11.4, 14.1 und 14.2, in TS, Go und Rust; Schalter in der App | `vectors/audit.json` mit den neuen Arten; aus ist aus (kein Eintrag); viele Aufrufe verdrängen kein `forbidden`; kein Argument im Log |
| LF.4 | LF14 und LF15 im Befehl, dazu die Anleitung zum Datenschutz | Übersicht eines Knotens mit allem an und eines mit Standardwerten; ein Test ist rot, wenn 14.1 oder 14.3 eine Zeile hat, die in der Übersicht fehlt; Suche nach Geheimnissen in der Ausgabe |

### SG Grafiken in der Spezifikation (2026-12-24, SPEC 0.138 bis 0.141)

**Wunsch des Nutzers:** „kann man die spezifikation noch schönner machen z.b mit diagrammen“, „auch mit
css“, „protokol wie viel bites das braucht header und so“; für Relay, Padding, Rechte und den Vergleich mit 1.x:
„alles machen“.

**Erledigt:** Die Website zeichnet zwei Arten von Textblöcken aus `SPEC.md` mit HTML und CSS; auf GitHub
bleiben sie Text:

- Ablauf zwischen zwei Seiten (`website/lib/sequence.ts`): der Abbruch in 6.2, der Handshake bis zum
  ersten Aufruf (4) und der erste Kontakt im Profil `pq` mit Abruf und Neuaufbau (4.1, SPEC 0.139). Dafür
  kennt die Zeichnung auch `HELLO_I`, `HELLO_R` und eine Zeile `┄┄┄ … ┄┄┄` als Bruch, etwa für eine neue
  Verbindung.
- Byte-Aufbau als Balken, so breit wie die Bytes (`website/lib/bytes.ts`): Peer-ID (1), Handshake `classic`
  und `pq` (4.1), Paket mit einem oder drei Frames (5), CBOR von `CALL` und `DONE` (6.2). Alle Zahlen
  standen schon im Text.
- Ablauf mit drei bis vier Seiten und ihren Lebenslinien `│` (SPEC 0.140): das Relay in 13.3 mit
  Reservierung, Verbindungswunsch, Annehmen und der inneren Verbindung `◀═══ … ═══▶`.
- Padding in Stufe 1 als Balken (5.3, SPEC 0.140): `echo("hi")` und 1000 Byte Frames, je ohne und mit
  `PAD`, nachgerechnet mit Padmé aus 5.3.
- Kette der Rechte (8.9, SPEC 0.140): Root, Holder A und Knoten N auf ihren Lebenslinien, vom Token über
  `token-ref` im HELLO und `$token` bis zum erlaubten Aufruf, danach nur noch die Referenz.
- Vergleich mit 1.x als Balken (10, SPEC 0.140): Handshake (SHS ~320 Byte ohne Manifest, 222 und
  4720 Byte) und Zusatzkosten für drei Nachrichten (3 × 34 Byte gegen 18 Byte).

Die Übersetzungen bekommen Balken und Skizzen mit ihrer nächsten Nachführung.

**Farben im CDDL (Anhang C):** Die Website färbt den Block beim Bauen, und jede verwendete Regel ist ein Link
zu ihrer Definition (`website/lib/cddl.ts`, ohne neues Paket). Der Text bleibt Buchstabe für Buchstabe gleich.

**Legende zum CDDL (Anhang C, SPEC 0.141):** Auf die Frage des Nutzers, ob jemand das CDDL lesen kann („nein
ob jemand das lessen kann ?“, dann „Ja, Legende dazu“), steht vor dem Block eine Tabelle mit den
Schreibweisen, die er verwendet. Sie ist informativ; die Übersetzungen bekommen sie mit ihrer nächsten
Nachführung.

**Farben für die übrigen Codeblöcke** (Wunsch des Nutzers 2026-12-24: „Syntax-Highlighting ohne Paket machen“, „auch
erste schritte und so sollten syntaxhilighting haben“): Die Website färbt beim Bauen, ohne neues Paket und ohne
JavaScript im Browser: in der Spezifikation Datalog, Definitionen, Formeln und JSON (`website/lib/highlight.ts`), auf der
Startseite, in den Anleitungen und auf den API-Seiten TypeScript, Go, Rust, Shell, YAML, JSON und Datalog
(`website/lib/code.ts`). Ausgaben, Dateibäume und Adressen bleiben schlicht.

**Anleitungen, die sich selbst erklären** (Wunsch des Nutzers 2026-12-24, nur Website): Die Übersicht hat vier Gruppen, jede
Anleitung beginnt mit „Am Ende hast du“ und einer Skizze, wer mit wem spricht (gezeichnet wie in der Spezifikation), 16
Begriffe lassen sich dort aufklappen, wo sie zuerst vorkommen, jedes Terminal hat seine Farbe, und am Ende geht es zur
nächsten Anleitung. Alles steht als Daten in `website/lib/examples.ts` und `website/lib/i18n/`, damit TX.1 es in die
Textseiten unter `docs/` übernehmen kann.

**Bilder der App in den App-Anleitungen** (Entscheidung des Nutzers 2026-12-24, auch im Repository): 15 Bilder je Sprache,
zusammen 2,4 MB, aufgenommen in der echten App von `ui/scripts/help-shots.ts` (erstes Netz, Abnahme, Einladungen; dunkel,
IDs verdeckt, eigener kurzer Ordner statt dem des Nutzers). Sichtbare Passphrasen und QR-Codes gehören zu Testknoten, die
danach gelöscht sind. Jede neue Aufnahme vergrößert die Geschichte: nur, wenn sich die App sichtbar ändert.
