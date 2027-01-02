# Alligator v2 – Protokoll-Spezifikation (Entwurf 0.222)

Ziel: verschlüsseltes Peer-to-Peer-RPC mit **minimalem Traffic**, nativ implementierbar in
Rust, Go und JS/TS ohne FFI. Nachfolger von Alligator 1.x (secret-handshake +
box-stream + muxrpc + msgpack).

Bausteine:

| Schicht       | Wahl                                                         |
|---------------|--------------------------------------------------------------|
| Identität     | Ed25519 + statischer ML-KEM-768-Schlüssel (Profil `pq`), Peer-ID mit Multicodec-Präfix, Textform base32 |
| Ort           | Multiaddr (binär im Protokoll)                               |
| Verbreitung   | signierte Adress-Records (COSE_Sign1) mit Sequenznummer      |
| Handshake     | Noise `IK` (`Noise_IK_25519_ChaChaPoly_BLAKE2s`); im Standardprofil `pq` zusätzlich ML-KEM-768 für Vertraulichkeit **und** Authentisierung |
| Encoding      | CBOR (RFC 8949) mit festem Wertemodell (5.4), Frames als CBOR-Sequenz (RFC 8742) |
| Aufrufmodell  | ein Grundelement: Argumente, optional Ein-/Ausgabe-Stream, Ergebnis; plus `notify` |
| Rechte        | Biscuit-Tokens (Datalog v3.0), lokal geprüft, per Hash gecacht; hybride Roots mit ML-DSA-65-Siegel |
| Metadaten     | Padding (Abschnitt 5.3), verdeckte IDs in der Discovery |
| Schema        | CDDL (RFC 8610), siehe Anhang C; Argument-Schemas der Methoden in `$describe` (7.2) |
| Verwaltung    | Admin-API, Token-Textformat, Schlüsseldatei des Roots (Abschnitt 11) |
| Verbindungen  | Verbindungsmanager, Erreichbarkeit, Relay, Hole Punching, Lastverteilung (Abschnitt 12) |
| Datenschutz   | Voreinstellungen, Speicherfristen, pseudonyme Logs, Auskunft und Löschung (Abschnitt 13) |
| Sicherheit    | Bedrohungsmodell, Grenzen und Post-Quanten-Schutz in Abschnitt 9 |

Die Schlüsselwörter MUSS, SOLL, KANN sind wie MUST/SHOULD/MAY in RFC 2119 zu lesen.
Kompatibilität mit den bisherigen Alligator-Schlüsseln und -Adressen ist **kein** Ziel.

---

## 1. Identität

- Jeder Knoten hat ein Ed25519-Schlüsselpaar. Gespeichert wird nur der 32-Byte-Seed
  (Dateirechte `0600`, oder im OS-Keychain bzw. mit Passphrase verschlüsselt; Format
  der Seed-Datei in 11.4).
- Im Profil `pq` hat jeder Knoten zusätzlich ein **statisches ML-KEM-768-Schlüsselpaar**
  (FIPS 203). Es wird aus demselben Seed abgeleitet, es bleibt also bei einem Geheimnis:

  ```
  (d ‖ z)  = HKDF(seed, "alligator/2 mlkem", 64 Byte)   ; HKDF wie in Abschnitt 4.1
  (ek, dk) = ML-KEM-768.KeyGen_internal(d, z)
  ```

  Genauer: das HKDF der Noise-Spezifikation mit HMAC-BLAKE2s, Chaining-Key = Seed,
  Eingabe = die Bytes des Labels, zwei Ausgaben zu je 32 Byte (`d`, dann `z`).
  Testvektoren in `vectors/identity.json`.

  ML-KEM ist gegen gewählte Chiffretexte sicher (IND-CCA2). Der statische Schlüssel darf
  deshalb dauerhaft wiederverwendet werden.
- **Peer-ID** (binär), je nach Profil:

  | Profil | Aufbau | Länge |
  |---|---|---|
  | `classic` | `0xED 0x01` (Multicodec ed25519-pub) ‖ Ed25519-Public-Key | 34 Byte |
  | `pq` | `0x81 0x80 0xC0 0x01` (varint, Multicodec `0x300001`) ‖ Ed25519-Public-Key ‖ BLAKE2s-256(ML-KEM-`ek`) | 68 Byte |

  ```
  Peer-ID classic (34 Byte) | Präfix (0xED 0x01): 2 | Ed25519-Public-Key: 32
  Peer-ID pq (68 Byte) | Präfix (0x81 0x80 0xC0 0x01): 4 | Ed25519-Public-Key: 32 | BLAKE2s-256(ML-KEM-ek): 32
  ```

  - Der Code `0x300001` liegt im Private-Use-Bereich der Multicodec-Tabelle und gilt
    dauerhaft.
  - Der Hash bindet den ML-KEM-Schlüssel an die Peer-ID. Wer einen statischen
    Schlüssel erhält, MUSS ihn gegen den Hash prüfen.
  - Andere Präfixe MÜSSEN abgelehnt werden, solange kein weiteres Verfahren
    spezifiziert ist. Das Präfix erlaubt einen späteren Algorithmuswechsel ohne
    Protokollbruch.
- Eine Peer-ID MUSS abgelehnt werden, wenn der Public-Key nicht kanonisch codiert ist
  (`y` ≥ p) oder einen Punkt kleiner Ordnung darstellt. Solche Schlüssel ergeben beim
  X25519-DH ein Ergebnis aus lauter Nullen. Sie MUSS auch abgelehnt werden, wenn der
  Schlüssel einen Torsionsanteil hat (`[L]A ≠ O`, L die Ordnung der Basisgruppe); das
  gilt ebenso für Root-IDs (8.11). Ein echt erzeugter Schlüssel `a·B` hat nie einen.
- **Ed25519-Signaturen** außerhalb von Noise und Biscuit (Adress-Records 2, Einträge
  und Antworten der DHT 2.1, Widerrufe 8.8): Geprüft wird nach RFC 8032 ohne Cofactor, `[s]B = R + [k]A`. `s` MUSS kleiner
  als L sein, R und A MÜSSEN kanonisch codiert sein. Eine Implementierung, deren
  Bibliothek nur mit Cofactor prüft (z. B. noble in JS), MUSS zusätzlich verlangen, dass R
  keinen Torsionsanteil hat; zusammen mit der Regel für Schlüssel entscheiden dann alle
  gleich. R = Neutralelement ist erlaubt (`vectors/address-record.json`, `parse_valid`).
- Peer-IDs werden immer über alle Bytes verglichen, nie über den abgeleiteten
  X25519-Schlüssel. Die Abbildung Edwards → Montgomery hängt nur von `y` ab, deshalb
  ergeben `P` und `−P` denselben X25519-Schlüssel. Wer den privaten Schlüssel zu `P`
  hat, kann sich also auch als `−P` ausgeben. Das ist unschädlich, weil beide IDs nur
  demselben Besitzer gehören können und Tokens an die volle Peer-ID gebunden sind.
- **Textform**: Multibase `b` + base32 (RFC 4648, klein geschrieben, ohne Padding),
  56 Zeichen (`classic`) bzw. 110 Zeichen (`pq`). Eindeutig unabhängig von
  Groß-/Kleinschreibung. Als DNS-Label (≤ 63 Zeichen) passt nur die `classic`-Form. Das
  Protokoll braucht das nicht: pkarr verwendet einen Ed25519-Schlüssel des Tages, mDNS eine
  verdeckte ID (Abschnitt 2). Eine Prüfsumme hat die Textform nicht: Ein Tippfehler führt nie
  zu einem fremden Knoten, sondern nur zu einem Fehler. Rund 15 von 16 Tippfehlern im
  Ed25519-Teil fallen schon beim Lesen auf (Regeln oben), einer im Hash-Teil beim Verbinden
  (4.1).
- Ein Knoten SOLL pro Netz (`appKey`) einen eigenen Seed verwenden. Sonst lässt er sich
  über Netze hinweg wiedererkennen.
- Der statische Noise-Schlüssel wird aus dem Ed25519-Schlüssel abgeleitet
  (wie libsodium `crypto_sign_ed25519_*_to_curve25519`):
  - privat: `clamp(SHA-512(seed)[0..32])`
  - öffentlich: Edwards → Montgomery (`u = (1+y)/(1−y)`)
  Die gemeinsame Nutzung eines Schlüssels für Ed25519 und X25519 gilt als sicher
  (Thormarker 2021) und ist verbreitet (libsodium, age).
- Knoten-Schlüssel sind **austauschbar**. Dauerhaftes Vertrauen hängt an den
  Root-Schlüsseln der Biscuit-Tokens (Abschnitt 8). Ein Schlüsselwechsel bedeutet:
  neues Token ausstellen und das alte widerrufen.
- Root-Schlüssel SOLLEN offline bzw. in Hardware gehalten werden. Im Profil `pq` hat
  ein Root zusätzlich einen ML-DSA-65-Schlüssel (Abschnitt 8.11). YubiKeys können nur den
  Ed25519-Teil halten; der ML-DSA-Teil liegt verschlüsselt offline oder in einem HSM mit
  ML-DSA. Ein Root, der für mehrere Knoten gilt, DARF nicht auf einem Knoten liegen.
  Zum Ernstfall siehe Abschnitt 9.4.

### 1.1 Profile

| Profil | Handshake | Größe des Handshakes |
|---|---|---|
| `pq` (**Standard**) | `Noise_IK_25519_ChaChaPoly_BLAKE2s` + drei ML-KEM-768-Austausche in den HELLO-Payloads (Abschnitt 4.1) | 4720 Byte (Schlüssel bekannt), bei Metadaten-Stufe 1: 4994 Byte |
| `classic` (Option) | `Noise_IK_25519_ChaChaPoly_BLAKE2s` | 222 Byte, bei Metadaten-Stufe 1: 498 Byte |

- Ein Netz verwendet genau ein Profil. Der Profilname steht im Prologue (Abschnitt 4),
  deshalb können Knoten mit unterschiedlichen Profilen keine Verbindung aufbauen.
- `pq` schützt gegen Quantencomputer, und zwar hybrid: Ein Angreifer muss sowohl
  X25519 als auch ML-KEM brechen.
  - **Vertraulichkeit**, auch gegen spätere Entschlüsselung mitgeschnittenen Traffics
    („harvest now, decrypt later“), mit Forward Secrecy.
  - **Authentisierung beider Peers** über ihre statischen ML-KEM-Schlüssel.
  - **Rechte**: Roots signieren Tokens zusätzlich mit ML-DSA-65 (Abschnitt 8.11).
- Die Mehrkosten fallen nur beim Verbindungsaufbau an. Aufrufe und Leerlauf kosten in
  beiden Profilen gleich viel.
- `classic` ist nur für Netze gedacht, deren Leitungen sehr knapp sind und deren Inhalte
  nicht über Jahre vertraulich bleiben müssen.
- Im Profil `classic` ist alles klassisch (Ed25519/X25519).
- Auch im Profil `pq` ist die Payload der 1. Nachricht (HELLO_I mit der Peer-ID des
  Initiators) nur klassisch verschlüsselt. Ein späterer Quantencomputer könnte
  aufgezeichnete Handshakes also den Initiatoren zuordnen, aber nicht den Inhalt der
  Verbindung entschlüsseln.

## 2. Adressen und Discovery

- Verbunden wird nach **Peer-ID**. Adressen sind austauschbare Hinweise, wo ein Peer
  gerade erreichbar ist. Ein Peer kann mehrere Adressen haben (IPv4, IPv6, LAN, Relay).
- Adressen sind **Multiaddrs**: im Protokoll in Binärform, in Config und Logs als Text.

  ```
  /ip4/203.0.113.7/tcp/4239
  /ip6/2001:db8::7/udp/4239/quic-v1
  /dns/relay.example.net/tcp/443/tls/ws
  ```

- **Multiaddr-Teilmenge** (normativ): Binär ist eine Multiaddr eine Folge von Teilen aus
  `varint(Code)` und Wert; ein Wert ohne feste Länge hat davor `varint(Länge)`. Ein
  varint ist unsigned LEB128, minimal kodiert und höchstens 9 Byte lang. Eine Multiaddr
  hat mindestens einen Teil und höchstens 512 Byte. Unbekannte Codes und Namen MÜSSEN
  abgelehnt werden, ebenso jede Abweichung von den folgenden Regeln, in der Binär- wie
  in der Textform:

  | Name | Code | Wert binär | Wert im Text |
  |---|---|---|---|
  | `ip4` | `0x04` | 4 Byte | dezimal `a.b.c.d`, ohne führende Nullen |
  | `tcp` | `0x06` | 2 Byte, Big Endian | 0–65535, dezimal, ohne führende Nullen und Vorzeichen |
  | `ip6` | `0x29` | 16 Byte | IPv6 ohne Zone (`%…`) |
  | `dns`, `dns4`, `dns6` | `0x35`, `0x36`, `0x37` | Länge + Name | DNS-Name nach LDH: Labels mit 1–63 Zeichen aus Buchstaben, Ziffern und `-`, nicht am Anfang oder Ende eines Labels; insgesamt höchstens 253 Zeichen, kein Punkt am Ende |
  | `unix` | `0x0190` | Länge + Pfad (UTF-8, beginnt mit `/`, mindestens 2 Byte, kein NUL) | der Rest des Texts ab `/`; nur als letzter Teil |
  | `alg-relay` | `0x300003` | Länge + Peer-ID (gültig nach Abschnitt 1) | Textform der Peer-ID |
  | `tls` | `0x01c0` | kein Wert | kein Wert; nur direkt vor `ws` (seit 0.87) |
  | `ws` | `0x01dd` | kein Wert | kein Wert (3.1, seit 0.87) |
  | `http-path` | `0x01e1` | Länge + Pfad: 1–256 Byte aus `A–Z a–z 0–9 - . _ ~ /`, nicht mit `/` am Anfang oder Ende, kein `//`, keine Segmente `.` und `..` | derselbe Pfad, jedes `/` als `%2F` (gelesen auch `%2f`, sonst kein `%`); nur direkt nach `ws` (seit 0.87) |
  | `udp` | `0x0111` | 2 Byte, Big Endian | wie `tcp` (seit 0.121) |
  | `alg-dht` | `0x300004` | Länge + Peer-ID (gültig nach Abschnitt 1) | Textform der Peer-ID; nur direkt nach `udp` und nur als letzter Teil (seit 0.121) |
  | `quic-v1` | `0x01cd` | kein Wert | kein Wert; nur direkt nach `udp`, danach höchstens noch ein `alg-relay` (seit 0.157) |

  - **Kanonische Textform**: Text → Bytes → Text ergibt immer dieselbe Form. `ip6` wird
    nach RFC 5952 geschrieben: klein, führende Nullen weg, die längste Folge von
    mindestens zwei Null-Gruppen (bei Gleichstand die erste) als `::`; IPv4-mapped als
    `::ffff:a.b.c.d`, sonst ohne eingebettetes IPv4 (`::1.2.3.4` wird `::102:304`).
    Gelesen werden auch Großbuchstaben, ausgeschriebene Nullen und eingebettetes IPv4
    (ohne führende Nullen). Signiert und verglichen wird immer die Binärform.
    `/wss` wird als Kurzform für `/tls/ws` gelesen und immer als `/tls/ws` geschrieben;
    der Code `wss` (`0x01de`) ist binär unbekannt (seit 0.87).
  - **Reihenfolge von `tls`, `ws`, `http-path`** (seit 0.87): `tls` nur direkt vor `ws`,
    `http-path` nur direkt nach `ws`, `ws` nur direkt nach `tcp` oder `tls`, jedes
    höchstens einmal. Verstöße sind ungültig, in der Binär- wie in der Textform.
  - **`udp` und `alg-dht`** (seit 0.121) nennen Startkontakte der eigenen DHT
    (`dht.bootstrap`, 11.4): `<ip4|ip6|dns|dns4|dns6>/udp/<port>`, optional mit
    `/alg-dht/<peer-id>`. Wählbar sind diese Formen nicht. In Adress-Records, Tickets,
    Einladungen und `announce` sind sie ungültig.
  - **`<ip4|ip6|dns|dns4|dns6>/udp/<port>/quic-v1`** (seit 0.157), auch gefolgt von
    `/alg-relay/<peer-id>`, ist eine Adresse für QUIC (3.2) und seit 0.167 wählbar. Wer kein QUIC hat
    (TypeScript, Browser) oder dorthin gerade nicht darüber wählt, überspringt sie und nimmt die anderen.
    Sie zählt dabei nicht als Versuch und hält keinen Weg über ein Relay auf (12.1). In `listen` steht sie
    ohne `alg-relay`, in `dht.bootstrap` ist sie ungültig.
  - **Wählbar** sind `<ip4|ip6|dns|dns4|dns6>/tcp/<port>`, `/unix/<pfad>`
    (lokaler Transport, 11.1), WebSocket `<ip4|ip6|dns|dns4|dns6>/tcp/<port>/ws` bzw.
    `…/tcp/<port>/tls/ws`, jeweils optional mit `/http-path/<pfad>` (3.1, seit 0.87), QUIC
    `…/udp/<port>/quic-v1` (3.2, seit 0.167) und
    Relay-Adressen: jede dieser TCP-, WebSocket- oder QUIC-Formen gefolgt von
    `/alg-relay/<peer-id>` (12.3, seit 0.74; über WebSocket seit 0.87). `dns4` und `dns6`
    lösen nur IPv4 bzw. IPv6 auf. Andere Formen sind lesbar, werden aber beim Wählen
    übersprungen. Ein Browser wählt nur die WebSocket-Formen (3.1). Ein `<pfad>`, der mit zwei Schrägstrichen
    beginnt (`/` oder `\`), ist nur in der Form `\\.\pipe\<name>` wählbar, ohne weitere Schrägstriche im Namen (seit 0.171):
    Alle anderen führen unter Windows zu einem fremden Rechner, bei dem sich Windows mit dem Konto des
    Benutzers anmeldet. Die Adressen kommen auch aus Einladungen und Records, also von Fremden.
  - **Mehrere Adressen** (Happy Eyeballs, wie RFC 8305): Ein Initiator probiert die
    wählbaren Adressen in ihrer Reihenfolge, Relay-Adressen erst nach allen direkten.
    Versuch i beginnt 250 ms nach Versuch
    i−1, oder sofort, wenn alle laufenden Versuche gescheitert sind. Es gewinnt der
    erste vollständige Handshake mit HELLO. Eine Adresse, an der ein anderer Peer
    antwortet, ist ein Fehlschlag (Noise IK prüft den statischen Schlüssel). Die übrigen
    Versuche SOLLEN abgebrochen werden; eine Verbindung, die danach noch zustande
    kommt, MUSS geschlossen werden. Ausnahme (seit 0.108): Gewinnt ein Weg über ein Relay,
    DÜRFEN schon gestartete direkte Versuche bis zu ihrer Handshake-Frist weiterlaufen.
    Gelingt einer, wird er nach 5.2 bevorzugt und die Verbindung über das Relay abgebaut
    (12.1). Der Verbindungsmanager ordnet die Adressen aus seinen Quellen vorher und lässt
    direkten Wegen mehr Vorsprung vor denen über ein Relay (12.1).
  - Implementierungen brauchen dafür keine Multiaddr-Bibliothek. Die Codes stammen aus
    der Multicodec-Tabelle (`alg-relay` und `alg-dht` aus dem Bereich für private Nutzung); `unix`
    ist mit `go-multiaddr` verträglich. Die Vektoren stehen in `vectors/multiaddr.json`.

- **Adress-Record**: Jeder Peer veröffentlicht seine Adressen signiert.

  ```
  address-record = COSE_Sign1 (untagged) = [protected, {}, payload, signature]
  protected    = bstr .cbor {1: -8}                       ; alg: EdDSA
  payload      = bstr .cbor [peer-id, seq: uint, [* multiaddr-bytes], ttl: uint, ? static-ek]
  external_aad = "alligator/2 addr"                  ; wird nicht übertragen
  signature    = Ed25519(Schlüssel von peer-id, Sig_structure)   ; RFC 9052 §4.4
  ```

  - Ein Empfänger MUSS die Signatur mit dem Schlüssel aus `peer-id` prüfen (Regel für
    Ed25519-Signaturen in 1) und einen Record nur übernehmen, wenn `seq` größer ist als
    beim gespeicherten Record.
  - **Nur Ed25519, auch im Profil `pq`**: Ein gefälschter Record kann nur auf eine falsche
    Adresse lenken (DoS). Dort scheitert der Handshake, weil dem Fälscher der private
    ML-KEM-Schlüssel des Peers fehlt (4.1). Eine Signatur mit ML-DSA-65 bräuchte samt
    öffentlichem Schlüssel gut 5 KB und passt nicht in einen pkarr-Eintrag (1000 Byte).
    Siehe 9.6.
  - **Strenge Form** (MUSS, sonst ist der ganze Record ungültig): ohne Tag 18; protected
    genau `a1 01 27`; unprotected leer; Signatur 64 Byte; Record und Payload
    deterministisch codiert (neu codiert byte-gleich, eine Zahl als Gleitkommazahl ist
    ungültig); Payload mit 4 oder 5 Elementen; `peer-id` gültig nach 1; jede Adresse
    eine gültige Multiaddr nach der Teilmenge oben ohne `alg-dht` und mit `udp` nur
    direkt vor `quic-v1`; `static-ek` nur im Profil `pq`.
  - `seq` ist die Unix-Zeit der Erstellung in Millisekunden, höchstens 2^53−1. Das
    übersteht Neustarts ohne gespeicherten Zähler. Ein Knoten nimmt
    `seq = max(jetzt, letzte eigene seq + 1)`, damit eine zurückgestellte Uhr seine
    Records nicht veralten lässt. `ttl` ist in Sekunden, 1 bis 604 800 (7 Tage). Der
    Record gilt bis `seq + ttl·1000` (ms) einschließlich; danach und wenn `seq` mehr als
    5 min (300 000 ms) in der Zukunft liegt, MUSS er verworfen werden.
  - Ein Record hat höchstens 16 Adressen und ist ohne `static-ek` höchstens 1 KB groß:
    seine Länge, mit `static-ek` abzüglich 1187 Byte (der `static-ek` als `bstr`), ist
    höchstens 1024. Größere Records MÜSSEN verworfen werden.
  - **Speicher**: pro Peer-ID der gültige Record mit der höchsten `seq`. Ergebnisse beim
    Aufnehmen: `ok`, `known` (genau dieser Record ist gespeichert), `old` (`seq` nicht
    größer; bei gleicher `seq` bleibt der erste), `expired`, `future`, `invalid`.
    Abgelaufene Records fallen beim Lesen weg. Ist der Speicher voll (SOLL höchstens
    10 000 Einträge), weicht der Eintrag, der am frühesten abläuft, bei Gleichstand der
    mit der kleineren Peer-ID.
  - Ein Record darf jede andere gültige Multiaddr enthalten. Gefiltert wird beim Veröffentlichen
    (siehe unten: LAN-Adressen nur über mDNS) und beim Wählen fremder Adressen.
  - Im Profil `pq` KANN der Record den statischen ML-KEM-Schlüssel (`static-ek`,
    1184 Byte) enthalten. Dann entfällt beim ersten Kontakt der Abruf des Schlüssels
    (Abschnitt 4.1). Der Empfänger MUSS ihn gegen den Hash in der Peer-ID prüfen.
  - Records, die über `$lookup` oder pkarr verteilt werden, enthalten nur Adressen aus
    dem Bereich `public` (Tabelle unten, auch Relay-Adressen). LAN-Adressen (RFC 1918,
    IPv6-ULA, Link-local) werden nur über mDNS bekannt gegeben. So verrät ein Record
    nichts über interne Netze.
  - Das `external_aad` trennt diese Signaturen von anderen Signaturen desselben
    Schlüssels (Widerrufe, Biscuit-Blöcke).
- **Adressbereiche** (normativ, Vektoren `vectors/lookup.json`, 34 Fälle). Entscheidend
  ist der erste Teil der Multiaddr; IPv4-mapped (`::ffff:a.b.c.d`) zählt wie die
  IPv4-Adresse:

  | Bereich | Adressen |
  |---|---|
  | `unspecified` | `0.0.0.0/8`, `::` |
  | `loopback` | `127.0.0.0/8`, `::1`, `localhost` und `*.localhost` (RFC 6761) |
  | `multicast` | ab `224.0.0.0` (Multicast, `240.0.0.0/4`, Broadcast), `ff00::/8` |
  | `lan` | `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `fc00::/7`, `fe80::/10`, `local` und `*.local` |
  | `local` | `unix` |
  | `public` | alles andere, auch `alg-relay`, `100.64.0.0/10` (CGNAT) und `fec0::/10` |

- **Eigener Record**: Seine Adressen stehen in `announce` (11.4); ohne `announce` sind es
  die öffentlichen Adressen aus `listen`. Ein Knoten hinter NAT oder auf `0.0.0.0` gibt
  `announce` an. `seq = max(jetzt, letzte eigene seq + 1)`, `ttl` SOLL 3600 s sein. Er
  erstellt den Record neu, wenn sich die Adressen ändern und wenn ¾ der `ttl` vorbei
  sind, und legt ihn auch in den eigenen Speicher. `static-ek` steht standardmäßig nicht
  darin (1187 Byte mehr pro Antwort; der Schlüssel kommt beim ersten Kontakt, 4.1).
- **Wählen fremder Adressen**: Adressen aus Records, die ein Knoten über `$lookup` oder
  pkarr erhalten hat, MÜSSEN verworfen werden, wenn sie in den Bereichen `loopback`,
  `unspecified`, `multicast` oder `local` liegen (`unix` zeigt immer auf den eigenen
  Rechner), ebenso Adressen, die sich nicht lesen lassen. Sonst könnte ein Angreifer Knoten auf deren eigene lokale Dienste lenken.
  Verbindungsversuche pro Ziel-IP SOLLEN begrenzt werden (Abschnitt 9.2).
- **Nur die gefragte Peer-ID** (seit 0.172): Aus einer Antwort auf `$lookup(P)` kommt nur der Record von `P` in
  den eigenen Speicher. Andere darin hat niemand verlangt; genug davon könnten alle ehrlichen
  verdrängen (9.2).
- **Ticket** (zum Teilen, z. B. für Bootstrap, Config oder QR-Codes):
  `"alg1" ‖ base32(CBOR [peer-id, [0*16 multiaddr-bytes], ? static-ek])`.
  - base32 wie bei der Peer-ID (RFC 4648, ohne Padding, Füllbits null); erzeugt wird
    klein geschrieben, beim Lesen sind Groß- und Kleinschreibung egal. Leerraum vor und
    nach dem Ticket wird ignoriert, Leerraum darin macht es ungültig.
  - **Strenge Form** (MUSS, sonst ist das Ticket ungültig): deterministisches CBOR
    (neu codiert byte-gleich), Array mit 2 oder 3 Elementen, `peer-id` gültig nach 1,
    höchstens 16 Adressen und jede eine gültige Multiaddr wie im Record,
    `static-ek` nur im Profil `pq` und passend zur Peer-ID. Ohne `static-ek` sind die
    CBOR-Bytes höchstens 1024 Byte lang (mit `static-ek` abzüglich 1187, wie beim Record).
  - Größe (Seed 1, eine IPv4- und eine DNS-Adresse): `classic` 115 Zeichen, `pq` 169,
    `pq` mit `static-ek` 2 068; nur die Peer-ID 65 bzw. 120.
  - **QR-Code**: Das Ticket SOLL in Großbuchstaben im Alphanumerik-Modus codiert werden
    (`ALG1`, A–Z, 2–7; 5,5 statt 8 Bit pro Zeichen) und ohne `static-ek`. Dann reicht
    Version 5 bzw. 7 (Fehlerkorrektur M); mit `static-ek` wäre es Version 31. Den
    Schlüssel holt der Empfänger beim ersten Kontakt (5).
  - **Leerraum und Groß/Klein** beim Lesen (seit 0.162): Vor und nach dem Text gehen Leerzeichen, Tabulator, CR und LF weg, sonst
    nichts; Großbuchstaben sind nur A bis Z. So liest jede Sprache dasselbe.
  - Ist ein Peer über Discovery auffindbar, genügt die Peer-ID allein.
- **Einladung** (seit 0.81, PLANUNG 68, EL5–EL8, EL14): ein Ticket ohne `static-ek` plus
  Einmal-Code, Frist und Flags, zum Weitergeben als QR-Code oder Link:
  `"ali1" ‖ base32(CBOR [[peer-id, [0*16 multiaddr-bytes]], code, expires, flags, ? net])`.
  - base32, Groß- und Kleinschreibung und Leerraum wie beim Ticket. Das Präfix `ali1`
    zeigt, dass ein Geheimnis darin steht; ein Ticket-Leser lehnt `ali1` ab, ein
    Einladungs-Leser `alg1`.
  - **Strenge Form** (MUSS): deterministisches CBOR, Array mit 4 oder 5 Elementen; das
    erste ist das Ticket als Array aus genau `peer-id` und höchstens 16 Adressen (nach den
    Regeln des Tickets, ohne `static-ek`: die Peer-ID bindet den Schlüssel schon, 4.1);
    `code` genau 16 Byte; `expires` (Unix-Zeit in Sekunden) und `flags` ganze Zahlen bis
    2^53 − 1; `net` (der `appKey`) 1 bis 256 Byte UTF-8; höchstens 1024 Byte CBOR. Das
    Profil folgt aus der Länge der Peer-ID. Die Frist prüft erst, wer die Einladung
    einlöst.
  - `flags`: Bit 0 `confirm`, Bit 1 `mutual`, Bit 2 `device`, Bit 3 `guest` (seit 0.156, nur mit `device`: Der
    einladende Knoten ist im Netz selbst Gast, 2.6); unbekannte Bits werden
    ignoriert und bleiben beim Neu-Codieren erhalten.
  - **Größe**: Werkzeuge und Bibliotheken MÜSSEN Einladungen mit höchstens 400 Zeichen
    erzeugen (seit 0.197, PLANUNG RF19; QR Version 12, Fehlerkorrektur M, Alphanumerik-Modus).
    Adressen kommen in der Reihenfolge der Kandidaten hinein, solange es passt; eine zu lange
    wird übersprungen. Ohne `net` DARF nur die erste Adresse über 300 Zeichen hinausgehen (QR
    Version 10), damit gewöhnliche Einladungen kurz bleiben. Passt die Einladung schon ohne
    Adressen nicht (z. B. wegen `net`), ist das ein Fehler, keine Kürzung. Seed 1: `classic`
    nur Peer-ID 104 Zeichen, mit Relay 182; `pq` nur Peer-ID 158, mit IPv4 172, mit Relay
    (Relay im Profil `pq`) 291. Mit `net` oder `device` und einem `appKey` von 26 Zeichen hat
    `pq` mit Relay 337 Zeichen, mit Relay und IPv4 350; ein Name darf damit bis zu 40 Zeichen
    haben. Beim Lesen gilt nur die Grenze von 1024 Byte: Auch Knoten vor 0.197 lesen die längeren.
  - **Link**: Eine Anwendung setzt ein eigenes Präfix davor (`meinchat://invite/ali1…`);
    Befehl und App nutzen `alligator://invite/ali1…`. In einer `http(s)`-URL steht die
    Einladung nur im Fragment nach `#`, nie im Pfad oder in der Abfrage (die gingen an
    den Server). Beim Lesen: enthält der Text `://`, gilt der Teil nach `#`, sonst nach
    dem letzten `/`; eine `http(s)`-URL ohne `#` ist ungültig. Der bloße Text geht immer.
  - **Code**: 16 Byte aus dem CSPRNG. Der Einladende speichert nur
    `code-hash = BLAKE2s-256(key = code, "alligator/2 invite")`; `id` = die ersten 8 Byte
    davon als 16 Hex-Zeichen (Listen, Audit-Log).
  - **Weg der Einladung** (seit 0.148): Eine Einladung ist nur so gut geschützt wie der Weg,
    auf dem sie zur eingeladenen Person kommt. Wer sie unterwegs liest, kann sie zuerst
    einlösen; der Einladende sieht dann eine fremde Peer-ID (`admin.invites.ls`, Audit-Log) und
    kann widerrufen. Auch eine benutzte verrät noch etwas: die Peer-ID des Einladenden, seine Adressen, ob sie für ein
    eigenes Gerät war, und mit `net` den `appKey`. Damit kann der Finder den Knoten suchen und sich verbinden, bis der
    Schlüssel erneuert ist (2.6), aber nichts aufrufen. Wer sie gegen eine eigene austauscht, lädt selbst ein: Das merkt keine der
    beiden Seiten, und mit `device` gilt sein Knoten danach als eigenes Gerät. Werkzeuge SOLLEN
    beim Erstellen sagen, wie man sie weitergibt: als QR-Code direkt vom Bildschirm, als Link
    über einen Messenger mit Ende-zu-Ende-Verschlüsselung, an einen Server über SSH oder einen
    Speicher für Geheimnisse, nicht per E-Mail oder SMS. Ein Widerruf wirkt ab dann; er macht
    nicht ungeschehen, was vorher aufgerufen wurde.
  - Vektoren: `vectors/invite.json`.
- **Einladungen beim Einladenden** (seit 0.83, PLANUNG 68, EL2, EL4, EL5, EL13, EL18):
  - Nur mit `invite` in `node.json` (11.4). Dann hat der Knoten einen eigenen
    **Einladungs-Root**: Seed in `invites/root.seed` neben `node.json` (64 Hex-Zeichen,
    `0600`, beim ersten Start mit `invite` angelegt, nie überschrieben), daraus der Root
    wie in 8.1. Er ist nicht der eigene Schlüssel. Der Knoten vertraut ihm implizit, aber
    nur als Root mit Bereich `{"prefixes": [], "groups": invite.groups}`, also nur über
    diese Gruppen (8.12, seit 0.96; vorher 8.5 aus 0.82); er steht nicht in `roots` und nicht in
    `admin.roots.ls`, seine Widerrufe nimmt der Knoten an wie die jedes Roots (8.8).
    Andere Knoten tragen ihn mit `admin.invites.root` und `admin.roots.add` ein. Ohne
    `invite` lädt der Knoten die Datei nicht, sie bleibt aber liegen.
  - **Erstellen** (`admin.invites.create`, 11.1): Der Knoten prüft die Eingaben, zieht
    den Code, legt den Datensatz an und gibt den Text zurück; danach ist der Code nicht
    mehr abrufbar. Adressen: bei Erreichbarkeit `private` oder `unknown` (12.2) zuerst die
    Relays mit gehaltener Reservierung (12.3), dann die Adressen des eigenen Records, dann
    die gebundenen Listen-Adressen außer `0.0.0.0` und `::` (seit 0.107; ein Knoten im LAN
    oder auf 127.0.0.1 ohne `announce` hat sonst keine), ohne doppelte, so viele wie
    hineinpassen (siehe „Größe“). Die übrigen nennt der Knoten in der Antwort (`omitted`, seit 0.127).
    Werkzeuge SOLLEN warnen, wenn dadurch kein Relay oder gar keine Adresse darin steht:
    Hinter einem Router ist die Einladung dann von außen nicht einzulösen. Ebenso, wenn eine
    Adresse aus dem Bereich `public` fehlt und nur solche aus `lan` und `loopback` darin stehen.
    Warnungen und Logs enthalten weder die Einladung noch den `appKey`. `device` setzt auch `mutual`; mit
    `net` oder `device` steht der `appKey` darin. Mit `device` gibt es nur eine Nutzung
    (sonst `ERROR 400` `args[0].uses: 1 for an own device`, seit 0.162).
  - **Datensatz** `invites/<id>` (`invite-record`, Anhang C): `code-hash`, Gruppen,
    übrige Nutzungen, `expires`, `valid-s`, `flags`, `anywhere`, Zeit der Erstellung,
    Notiz und `net` (je `null`, wenn leer) und die Einlösungen; **nie der Code**. Das dritte
    Feld einer Einlösung ist unbenutzt (seit 0.148): Ein Knoten schreibt 0 und nimmt beim Lesen
    jede Zahl an, damit Tokens aus älteren Datensätzen widerrufbar bleiben. Ein sechstes steht dort nur, wenn die Gruppen dieser
    Einlösung geändert wurden (seit 0.211, siehe „Gruppen ändern“): ihre eigenen.
    Deterministisches CBOR, geschrieben über eine temporäre Datei und Umbenennen. Beim
    Lesen gilt die strenge Form (neu codiert byte-gleich, Typen und Längen wie in
    Anhang C) und der Name MUSS die `id` des `code-hash` sein; ein anderer Datensatz wird
    übergangen. Ist die Einladung abgelaufen oder aufgebraucht und kein Token einer
    Einlösung mehr gültig, löscht der Knoten den Datensatz (spätestens bei
    `admin.invites.ls`).
  - **Schließen** (`admin.invites.close`, 11.1, seit 0.162): Die übrigen Nutzungen werden 0, die Tokens der
    Eingelösten gelten weiter. **Jeder Widerruf schließt die Einladung auch**, gleich ob durch `admin.invites.revoke`, ein eigenes
    Gerät, eine Verlustmeldung oder eine Löschung (13.4): Wer widerrufen wurde, kennt den Code noch, und eine neue Peer-ID kostet nichts. Für die
    übrigen erstellt man eine neue.
  - **Token** einer Einlösung (vom Einladungs-Root): Authority-Block in dieser
    Reihenfolge `holder(hex:B);`, je Gruppe `group("g");`, `valid_s(<valid-s>);` (seit 0.162, für das Erneuern bei einem anderen Gerät),
    `check if time($t), $t < jetzt + valid-s;` und ohne `anywhere`
    `check if node(hex:A);` mit der Peer-ID des Einladenden. Ausgestellt werden, auch beim Erneuern, nur Gruppen, die jetzt noch in
    `invite.groups` stehen (seit 0.162); bleibt keine, lehnt der Knoten ab. Nach dem Ausstellen die
    Vorprüfung (8.2), im Profil `pq` das Siegel (8.11). Widerrufe signiert der Knoten mit
    dem Einladungs-Root selbst (8.8, im Profil `pq` beide Signaturen).
  - **Einlösen** (seit 0.84, PLANUNG EL9–EL12, IE1–IE6): B verbindet sich mit A (wie D4,
    im Profil `pq` beim ersten Kontakt mit Abruf des statischen Schlüssels, 4.1) und ruft
    `$invite [code]` (7.1) auf, auch vor der Zulassung. A prüft in dieser Reihenfolge:
    Argumente (`400`), `code-hash` nachschlagen und in konstanter
    Zeit vergleichen, Bremsen (9.2, `429`), Frist, Nutzungen, Ausgeschlossene (seit 0.163, siehe unten), Bestätigung. Jede Ablehnung ist `ERROR 403` mit dem
    Text `invite`; den Grund nennt nur das Audit-Log (9.3). Bei einer Einladung mit
    `confirm` wartet A auf die Bestätigung (siehe unten). Dann stellt A das Token aus, zählt
    eine Nutzung ab, trägt die Einlösung (Peer-ID, Zeit, `until`, Token) in den Datensatz ein
    und antwortet `[root-id, token-result]`. Zwei
    gleichzeitige Einlösungen derselben Einladung schließen sich aus. Ruft dieselbe
    Peer-ID erneut auf, solange ihre Einlösung im Datensatz steht und nicht abgelaufen ist,
    bekommt sie ihr letztes Token ohne neue Nutzung zurück, auch nach Frist oder letzter
    Nutzung (abgebrochene Verbindung). Das neue Token gilt sofort als vorgelegt (8.7):
    A legt es in seinen Speicher, und B ist zugelassen. Während `$invite` läuft, ruht die
    Frist der Zulassung (8.10). Der Code steht nie im HELLO.
  - **Annehmen** bei B (seit 0.84, PLANUNG EL16, IE7–IE9; `acceptInvite` /
    `AcceptInvite` / `accept_invite`, `admin.invites.accept`): Text lesen, `net` mit den
    eigenen Schlüsseln vergleichen (`accept`, 2.6; Ausnahme dort unter „Ist der Einladende weg“), A wählen, `$invite`, dann prüft B das Token selbst:
    Vorprüfung (8.2), Ed25519-Signatur mit dem Schlüssel aus der Root-ID, im Profil `pq`
    `root-pq-key` gegen den Hash in der Root-ID und das Siegel, `holder` = eigene Peer-ID.
    Ein laufender Knoten wählt A wie jeden Peer, mit den Adressen der Einladung als Hinweisen (12.1). Ein Werkzeug, das für einen Knoten annimmt, der nicht läuft,
    wählt zuerst die Adressen der Einladung. Führt keine zu A oder steht keine darin, SOLL es per mDNS nach A suchen, aber nur mit `mdns.ask` (11.4), unter dem aktiven
    Schlüssel und höchstens 3 s (seit 0.198). Wer antwortet, muss im Handshake A sein; sonst bleibt es beim ersten Fehler.
    B legt es in `held/` mit der Begleitdatei `held/<token-ref>.root` (11.4). Der
    Authorizer von B lernt den Einladungs-Root nicht: Das Token erlaubt bei B nichts.
    Das Ergebnis nennt, ob A ein Gegen-Token bekam (seit 0.85).
    **Eine Einladung für ein eigenes Gerät** (Bit `device`) nimmt B nur an, wenn der Aufrufer das ausdrücklich verlangt (`device`,
    seit 0.162), sonst `ERROR 400` `an invitation for an own device: accept it only with device`, umgekehrt ebenso
    (`not an invitation for an own device`; in der Bibliothek `acceptDevice` / `AcceptDevice` / `accept_device`): Das Bit setzt, wer die Einladung schreibt, und danach darf sein Knoten bei B in alle Gruppen und
    andere Geräte als verloren melden. Werkzeuge MÜSSEN das vorher sagen und fragen.
  - **Bestätigung** (seit 0.85, PLANUNG EL14, IC2–IC5): Mit dem Bit `confirm` wartet A nach
    der Prüfung von Frist, Nutzungen und `back` auf einen Menschen, höchstens 110 s (also
    innerhalb der ruhenden Frist, 8.10). Die wartende Einlösung zeigen
    `admin.invites.pending` und der Hook der Bibliothek (`onInvite` / `OnInvite` /
    `on_invite`) mit Notiz, Peer-ID von B und Gruppen. So sieht A, wer einlöst; eine
    ausgetauschte Einladung erkennt die Bestätigung nicht. Die erste Entscheidung (Hook oder `admin.invites.confirm`) gilt. Nein, keine
    Antwort oder ein Ende der Verbindung: `ERROR 403` `invite`, Audit `declined <id>`,
    keine Nutzung verbraucht. Nach dem Ja liest A den Datensatz neu und prüft Frist und
    Nutzungen noch einmal. Dieselbe Peer-ID erneut braucht keine Bestätigung.
  - **Gegeneinladung** (seit 0.85, PLANUNG EL15, IC1, IC6, IC7): Hat die Einladung das Bit
    `mutual` und gibt B `back-groups` an (1 bis 4 Gruppen aus dem eigenen
    `invite.groups`), stellt B mit seinem Einladungs-Root ein Token für A aus (diese
    Gruppen, `node` = B, 90 Tage), legt es in einen eigenen Datensatz in `invites/` (Bit
    `mutual`, keine Nutzungen, Code nie gezeigt) und schickt es als
    `back = [root-id, token-result]` mit. A prüft es wie `admin.tokens.put` mit Root-ID
    (Holder = A; Fehler `ERROR 400` `back rejected: <grund>`, ohne Nutzung) und legt es nach
    dem Ausstellen in `held/` mit `.root`. Ohne das Bit übergeht A `back`, und B schickt
    keines. Scheitert das Einlösen, auch an einer ungültigen Antwort (seit 0.162), widerruft B ein neu ausgestelltes Gegen-Token sofort;
    nach Erfolg nimmt B es für A in Authorizer und Speicher auf, A ist auf der Verbindung
    und auf jeder anderen offenen mit B (seit 0.221) sofort zugelassen und darf die Gruppen bei B aufrufen.
    A behält **ein** Gegen-Token je Einlösung (seit 0.162): Löst B noch einmal ein, ersetzt das neue das alte. In `held/<ref>.from` steht
    die Zeile `back <id>` (11.4). Damit zeigt A es nur B, bei einem eigenen Gerät allen, und A erneuert es bei B wie jedes andere. Vorher konnte ein Gast beliebig viele
    ablegen und die Tokens anderer verdrängen (8.7: höchstens 8 je Verbindung), und nach 90 Tagen war es weg. Hat A dasselbe Token schon aus einem anderen Grund, bleibt es, wie es ist.
  - **Widerruf** einer Einlösung (seit 0.84, `admin.invites.revoke`, PLANUNG EL18, IE10):
    je Token ein Eintrag mit dem Einladungs-Root (`seq` nach dem höchsten bekannten,
    `until` der Einlösung), sofort in Speicher und Authorizer, auch für offene
    Verbindungen; danach fällt die Einlösung aus dem Datensatz. Seit 0.162 (PLANUNG IW4, GS85) ist
    die Einladung damit geschlossen, sie hat keine Nutzungen mehr: Wer sein Token verliert, kennt
    ihren Text und käme sonst mit einem neuen Schlüsselpaar wieder. Das gilt für jeden Widerruf
    einer Einlösung, auch nach `node.devices.revoke`, bei einem verlorenen Gerät und bei der
    Löschung (13.4). Wer sie schon eingelöst hat, behält sein Token und bekommt es weiter zurück.
  - **Ausgeschlossene** (seit 0.163, PLANUNG GS85): Ist der Aufrufer aus dem Netz ausgeschlossen
    oder wartet er darauf (2.6), oder hat so jemand die Einladung schon eingelöst, schließt A sie
    ebenso und lehnt ab (`ERROR 403` `invite`, Audit `closed <id>`). Bei einem, der noch wartet,
    gilt das nur für Einladungen, die es schon gab, als er auf die Liste kam: Eine neuere ist für
    ihn gedacht.
  - **Erneuern** (seit 0.86, PLANUNG EL17, IR1–IR6): `node.invite.renew [? token-ref]`
    (ID 66, kind 0) gibt es nur bei einem Knoten mit `invite`; jeder zugelassene Peer darf
    sie ohne eigenes Recht aufrufen (wie `node.nat.*`, 12.2). A sucht eine Einlösung des
    Aufrufers, die noch nicht abgelaufen ist (mit `token-ref` die mit diesem Token, sonst
    die fällige, die zuerst endet), und erneuert nur, wenn höchstens ein Drittel von
    `valid-s` übrig ist: `(until − jetzt) · 3 ≤ valid-s`. Sonst `ERROR 403` `no
    redemption` (auch für Tokens anderer Roots, nach Widerruf und Löschung) bzw. `not
    due`; andere Argumente `ERROR 400` `[? token-ref]`. Das neue Token hat die Gruppen der Einlösung, dieselben
    Checks und die Frist jetzt + `valid-s`; die Einlösung bekommt das neue `until` und behält alle Tokens, die noch nicht
    abgelaufen sind, so dass ein Widerruf sie alle trifft: höchstens vier, ein älteres widerruft A (seit 0.211).
    Es gilt sofort als vorgelegt (8.7), Audit `invite` `renew <id>`, Ergebnis `[root-id, token-result]`.
    **Nennt der Aufrufer eines, das nicht das letzte seiner Einlösung ist**, bekommt er das letzte (seit 0.211): Die Antwort mit dem
    neuen ging verloren, oder seine Gruppen wurden geändert. Vorher gab es dann `not due`, und er verlor den Zugang mit dem Ende des alten.
  - **Erneuern bei B** (seit 0.86, PLANUNG EL17, IR5, IR6): B merkt sich beim Annehmen in
    `held/<token-ref>.from` (11.4), bei wem und wann es das Token bekam. Alle 10 Minuten
    erneuert B jedes solche Token, dessen Rest höchstens ein Drittel der Zeit ist, die es
    hatte, wenn gerade eine Verbindung zum einladenden Knoten offen ist (B wählt dafür
    nicht), höchstens einmal je Token und Stunde. Das neue Token prüft B wie beim Annehmen,
    legt es mit `.root` und `.from` ab, entfernt das alte und zeigt das neue mit `$present` auch auf den offenen Verbindungen, für
    die es zählt (8.7, seit 0.211). Hat B das Token der Antwort schon, ändert sich nichts. Von Hand:
    `renewInvites` / `RenewInvites` / `renew_invites`.
  - **Gruppen ändern** (seit 0.211, PLANUNG GR1): `admin.invites.regroup [id, peer-id, [1*4 gruppe]]` (ID 97) gibt **einer**
    Einlösung andere Gruppen. A prüft sie wie beim Erstellen: 1 bis 4, keine doppelt, jede in `invite.groups`. Sind es dieselben
    wie bisher, ändert sich nichts. Sonst stellt A ein neues Token aus (diese Gruppen, dieselben Checks, Frist jetzt + `valid-s`) und trägt
    es mit den Gruppen in die Einlösung ein; auch beim Erneuern gelten ab jetzt diese.
    - **Fällt eine Gruppe weg**, widerruft A vorher alle bisherigen Tokens der Einlösung (wie `admin.invites.revoke`) und schließt
      die Einladung: Der Peer kennt ihren Text und käme sonst mit einem neuen Schlüsselpaar in die alten Gruppen. Kommen nur
      welche dazu, gelten die bisherigen Tokens weiter und die Einladung bleibt offen.
    - **Bei A gilt das neue Token sofort**, ohne dass der Peer etwas tut: Das letzte Token einer Einlösung mit eigenen Gruppen zählt
      auf jeder Verbindung dieses Peers als vorgelegt (8.7, 8.10), auch nach einem Neustart. Sonst käme er mit dem widerrufenen
      nicht mehr herein und könnte das neue nicht holen. Die Peer-ID ist aus dem Handshake bewiesen, und das Token gilt nur für sie.
    - **Der Peer holt es selbst**: A ruft bei ihm `node.invite.changed []` (ID 98) auf, gleich auf den offenen Verbindungen und auf jeder
      neuen, solange sein HELLO es nicht nennt; A wählt dafür nicht. Der Aufruf enthält nichts, er heißt nur „frag nach“. B nimmt ihn
      nur von einem Knoten an, der es eingeladen oder ein Token davon erneuert hat (`.from`), sonst `ERROR 403` `not your inviting node`,
      und erneuert dann seine Tokens von dort sofort, auch wenn sie nicht fällig oder schon abgelaufen sind. Kennt A das Token nicht, das B nennt, weil ein anderes
      Gerät es erneuert hat, und nennt das HELLO das neue nicht, antwortet A mit dem neuen.
    - **Eigene Geräte**: Fällt eine Gruppe weg, bekommen die anderen `node.devices.revoke [peer-id, true]` (siehe unten), denn
      ein Token, das eines von ihnen auf das Wort von A erneuert hat, gibt noch die alten Gruppen. Ein eigenes Gerät selbst hat immer alle
      Gruppen (`ERROR 400` `an own device has all groups`), und eine Einlösung, die A für ein anderes Gerät erneuert hat (`via`), ändert nur, wer
      eingeladen hat (`ERROR 400` `renewed for another device: change it there`).
    - **Wer das darf**, kann nicht mehr als mit `admin.invites.create`: Mehr als `invite.groups` gibt es nicht. Ein Peer ändert seine
      Gruppen nie selbst. Audit `regroup <id>` mit seiner Peer-ID.
    - **Ältere Knoten** kennen `node.invite.changed` nicht (`404`): Bei A gelten für sie die neuen Gruppen trotzdem sofort. Das neue Token holen sie
      erst, wenn das alte fällig wäre; ein Token mit `anywhere`, das widerrufen ist, fehlt ihnen bis dahin bei anderen Knoten.
  - **Eigene Geräte** (seit 0.94, PLANUNG EL23, IG1–IG4): Jedes Gerät behält seinen
    eigenen Einladungs-Root. Eine Einladung mit dem Bit `device` (setzt `mutual`, `net`
    und `anywhere`) braucht `back` (sonst `ERROR 400` `device needs back`); B braucht
    selbst `invite` und schickt immer ein Gegen-Token mit allen eigenen `invite.groups`,
    ohne `check if node`, 90 Tage. Nach dem Erfolg trägt jeder die Root-ID des anderen
    mit dem eigenen `invite.groups` als Bereich in `roots` ein (wie `admin.roots.add`,
    11.1) und merkt sich das andere Gerät in `invites/devices` (11.4). `$invite` und
    `node.invite.renew` hängen `devices` an, die Peer-IDs der übrigen eigenen, nicht
    verlorenen Geräte (nur wenn es welche gibt, höchstens 16; was darüber ist, übergeht B); B schreibt sie in `held/<ref>.from`.
    Sobald es eigene Geräte gibt, ist `anywhere` der Standard neuer Einladungen.
  - **Erneuern bei einem anderen Gerät** (seit 0.94, PLANUNG EL24, IG5, IG11; Regeln seit 0.162): Hat der
    Aufrufer bei L keine Einlösung, nennt aber `token-ref`, erneuert L ein vorgelegtes
    Token vom Root eines eigenen, nicht verlorenen Geräts H mit **seinem** Root, wenn
    - es **jetzt bei L gilt**: nicht abgelaufen, nicht widerrufen, alle Checks erfüllt. Ein Token, das nur bei H gilt (`check if node`),
      erneuert nur H;
    - es nur den Authority-Block hat und darin nur den Check der Frist, ohne zweiten Weg (`or`) und ohne weitere Bedingung: Was ein weiterer
      Block oder Check verbietet, dürfte das neue;
    - es `valid_s` nennt, 1 h bis 90 Tage, und davon höchstens ein Drittel übrig ist (sonst `not due`). Ein Token ohne `valid_s`
      (vor 0.162) erneuert nur H.

    Das neue hat die Gruppen, die das alte bei L bestätigt, soweit in L's `invite.groups`, **dieselbe Frist** `valid-s` und keinen
    `check if node`. Sonst würde aus einer Stunde bei H ein Vierteljahr auf allen Geräten. Es nennt nach `valid_s` die Geräte, auf deren
    Wort es beruht: `via(hex:H);` und je Gerät, das schon im alten steht, noch eines, ohne L selbst, höchstens 16. Steht darin eines, das L nicht
    als eigenes, nicht verlorenes Gerät kennt, lehnt L ab: Von dessen Verlust erführe es nichts. L legt dafür einen Datensatz mit denselben Geräten an
    (`via`, Anhang C), höchstens 8 je Aufrufer und Gerät; ruft derselbe mit denselben Gruppen und derselben Frist noch einmal auf und nennt der Datensatz alle Geräte seines Tokens, bekommt er daraus das letzte Token oder, wenn es
    fällig ist, das nächste. Andernfalls `ERROR 403` `no redemption`. B fragt zuerst den einladenden Knoten, dann die übrigen Geräte aus `.from`, je über eine
    offene Verbindung; ein anderes Gerät antwortet mit seiner Root-ID. B merkt sich den, der eingeladen hat (Zeile `inviter`, 11.4).
  - **Gemeinsamer Widerruf** (seit 0.94, PLANUNG EL24, IG6, IG10): Nach
    `admin.invites.revoke` bekommt jedes eigene, nicht verlorene Gerät
    `node.devices.revoke [peer-id]` (ID 75) für jeden widerrufenen Peer, der kein eigenes
    Gerät ist; es fragt zuerst den Aufrufer nach neuen Widerrufen seines Einladungs-Roots (8.8, seit 0.162; sonst ließe der Peer hier mit dem alten Token gleich
    noch eines erneuern) und widerruft dann alle Einlösungen dieses Peers (Ergebnis die Zahl der Einträge). Nur eigene, nicht verlorene Geräte dürfen sie aufrufen, sonst `ERROR 403`
    `not an own device`. Meldungen gehen nur über offene Verbindungen (der Knoten wählt
    dafür nicht): sofort, bei jeder neuen Verbindung und alle 10 Minuten, je höchstens
    10 s; Erfolg oder `4xx` außer `429` und `421` beendet sie, sonst bleiben sie in
    `invites/devices`. `421` ist keine Absage: Die Verbindung geht zu Ende, der Handler lief nicht (6.4). Hat die
    Gegenseite mehrere, nimmt der Knoten keine, die zu Ende geht (seit 0.213). Mit `true` als zweitem Argument (seit 0.211, nach „Gruppen ändern“) widerruft das Gerät nur, was es für den
    Aufrufer erneuert hat (`via`), nicht, was es dem Peer selbst gab. Ein älteres lehnt zwei Argumente ab (`400`) und bekommt es dann ohne. Von Hand: `syncInvites` / `SyncInvites` / `sync_invites`.
  - **Gerät verloren** (seit 0.94, PLANUNG EL25, IG7, IG8): `admin.invites.lost [peer-id]`
    (ID 78) auf einem anderen Gerät markiert es als verloren, nimmt seinen Root aus
    `roots` und eigene Tokens dieses Roots aus `held/`, widerruft alle Einlösungen des
    Geräts **und alle Tokens, die er für dieses Gerät erneuert hat** (`via`, seit 0.162), und meldet es den übrigen Geräten mit `node.devices.lost [peer-id]` (ID 76;
    dort dasselbe ohne Weitermelden) und jedem eigenen Kontakt mit
    `node.invite.gone [peer-id]` (ID 77). Ein Kontakt nimmt die Meldung nur an, wenn eine
    `.from`-Gruppe (einladender Knoten mit `devices`, ohne `lost`) Aufrufer und Ziel
    enthält, sonst `ERROR 403` `not a device of your inviting node`; dann trägt er es in diesen Gruppen als `lost` ein. Hat
    das Ziel ihn selbst eingeladen (`inviter`), widerruft er auch alles, was er ihm gab, z. B. das Gegen-Token: Der Einladende hat den Meldenden als sein Gerät genannt.
    Bei jedem anderen nicht (seit 0.162): Wen jemand als sein Gerät nennt, prüft niemand, und so könnte er andere Gäste oder Geräte des Kontakts aussperren.
    Darum zählt so eine Meldung beim Netzschlüssel (2.6) nur für den Einladenden, oder wenn der Kontakt ihm ohnehin folgt (Zeile `key`), und nie für eigene Geräte.
    Ein verlorenes Gerät kann danach nichts mehr melden. Wer über das verlorene Gerät eingeladen wurde, braucht eine neue Einladung:
    Mit seinem Root kann der Dieb für jeden ein Token ausstellen, und niemand kann sie von den echten unterscheiden. Seit 0.156 schließt der Knoten es auch aus dem Netz aus und
    erneuert den `appKey` (2.6), wenn er das darf. Grenze: Ein Gerät kennt nur seine
    eigenen Kontakte.
    Jedes Gerät, das den Verlust meldet oder davon hört, widerruft auch alle Tokens, die es auf das Wort des verlorenen Geräts
    erneuert hat (`via`; PLANUNG IW1, GS83): Der Dieb konnte sich so eines für ein eigenes Schlüsselpaar holen. Datensätze von vor 0.162
    nennen kein Gerät und zählen darum für jedes eigene (seit 0.163): ohne `via`, ohne Bits und Nutzungen und schon beim Anlegen abgelaufen.
    Diese Kontakte bekommen `node.invite.gone` wie die anderen. Wer danach kein gültiges Token mehr hat, bekommt den neuen `appKey` nicht.
  - Vektoren: `records` und `invalid_records` in `vectors/invite.json`.
- **Netzschlüssel** für verdeckte Discovery: `k_net = BLAKE2s-256(key =
  "alligator/2 net", UTF-8(appKey))`. Er schützt nur, solange der `appKey` geheim ist.
  Welcher `appKey` gerade gilt, sagt 2.6.
- **Discovery** hat sechs Quellen. Der Verbindungsmanager fragt sie gleichzeitig (12.1); die
  Nummern sind keine Rangfolge:
  1. das lokale Adressbuch (Cache der Adress-Records),
  2. mDNS im LAN (nur mit `mdns`, standardmäßig aus, 11.4; Vektoren `vectors/mdns.json`). Statt der Peer-ID steht überall eine
     **verdeckte ID**, die täglich wechselt:
     `bid = base32(BLAKE2s-128(key = k_net, "mdns" ‖ peer-id ‖ uint32be(Tag)))` mit
     `Tag = floor(Unix-Zeit / 86400)` (26 Zeichen, klein). Fremde ohne `appKey` sehen nur
     Zufallswerte.
     - **Frage**: Wer `P` sucht, schickt von einem beliebigen UDP-Port an
       `224.0.0.251:5353` eine Nachricht mit zufälliger ID und einer Frage nach
       `<bid>._alligator._tcp.local`, Typ SRV, Klasse IN mit QU-Bit, mit dem `bid` von heute. In der
       ersten Stunde eines Tages (UTC) kommt eine zweite mit dem von gestern dazu, in der letzten eine
       mit dem von morgen, weil Uhren verschieden gehen (seit 0.172; vorher immer alle drei: Wer
       mithörte, konnte so von Tag zu Tag verfolgen, dass jemand nach demselben Peer sucht). Ohne
       Antwort wiederholt er sie nach 1 s.
     - **Antwort**: Ein Knoten antwortet nur auf eine Frage nach seinem `bid` von heute
       (Typ SRV oder ANY, Klasse IN; nicht auf Antworten, Opcodes ≠ 0 oder `TC`), und zwar
       per Unicast an Absender-IP und -Port (wie „legacy unicast“, RFC 6762 6.7): gleiche
       ID, Flags `0x8400`, die Frage wiederholt, ein SRV-Eintrag mit dem TCP-Port und dem
       Ziel `<bid>.local` sowie je ein A/AAAA-Eintrag dafür, TTL 10 s, ohne
       Namenskompression. Es gibt keinen TXT-, PTR- oder Rechnernamen und keine
       unaufgeforderten Ankündigungen: Wer den Knoten nicht schon sucht, sieht im LAN
       nichts. Ein Knoten antwortet nur Absendern im LAN: aus den Bereichen `lan` und `loopback`
       oder aus demselben /24 (IPv4) bzw. /64 (IPv6) wie eine seiner Adressen. Er sendet
       höchstens 20 Antworten pro Sekunde, davon höchstens 5 an dieselbe IP (beides seit 0.172).
     - **Mehrere Antworten** (seit 0.172): Die Frage sieht jeder im LAN, also kann auch jeder
       antworten. Darum entscheidet nicht die erste: Bis 3 s vorbei sind, nimmt der Sucher von den
       ersten 4 Absendern (IP und Port) je eine Antwort und wählt ihre Adressen sofort. Adressen, die nach
       der Regel oben nicht zum LAN gehören, übergeht er. So hält eine falsche Antwort die richtige nicht auf
       und lenkt niemanden zu einem fremden Rechner im Internet.
     - **Adressen** in Antworten und beim Lesen: ohne unspezifizierte, Multicast und IPv6
       Link-local (ohne Zone nicht wählbar); Loopback nur, wenn die Frage bzw. Antwort
       über Loopback kam; ohne doppelte, höchstens 16. Bei `listen` auf `0.0.0.0` bzw.
       `::` nennt der Knoten die Adressen seiner Schnittstellen. Stehen in `listen` mehrere
       TCP-Adressen, gilt die erste, für IP und Port (seit 0.126). Adressen für QUIC nennt mDNS nicht.
     - **Lesen**: Nachrichten bis 9000 Byte; Namenskompression nur mit Zeigern auf eine
       frühere Stelle der Nachricht; jeder Formfehler (abgeschnitten, Rest am Ende, A/AAAA/SRV
       mit falscher Länge, Label-Typen 0x40/0x80) verwirft die ganze Nachricht. Passend
       ist eine Antwort mit gleicher ID, QR, Opcode 0, RCODE 0 und einem SRV zu einem
       der gefragten Namen; die Adressen kommen aus A/AAAA zum SRV-Ziel.
     - **Sparsam fragen** (seit 0.100): Ein Knoten fragt nur, wenn er eine Verbindung braucht
       und keine offene hat (12.1), nie auf Vorrat. Bleibt eine
       Suche ohne Antwort, fragt er 10 min lang nicht mehr nach diesem Peer, nach einem
       Netzwechsel (12.1) sofort wieder.
     - Danach wählt der Sucher die Adressen mit der Peer-ID: Noise IK prüft den
       Schlüssel, eine gefälschte Antwort kostet nur einen Versuch. Den Adress-Record
       holt er bei Bedarf über die Verbindung (`$lookup`).
  3. pkarr (optional, **standardmäßig aus**, 13.2; Vektoren `vectors/pkarr.json`): Unter
     pkarr wird ein Peer mit einem z-base32-codierten Ed25519-Public-Key gefunden (`z32`: 52 Zeichen,
     Alphabet `ybndrfg8ejkmcpqxot1uwisza345h769`, Füllbits null). Seit 0.155 ist das nicht mehr der
     aus seiner Peer-ID, sondern ein **Schlüssel des Tages** wie in 2.5, aber mit eigenem Label:
     `h = clamp(BLAKE2s-256(key = k_net, "pkarr blind" ‖ peer-id ‖ uint32be(Tag)))`, `z32 = z-base32([h]A)`
     (Verblinden wie in 2.1). Nur wer `appKey` **und** Peer-ID kennt, kann ihn berechnen: Wer nur die Peer-ID
     kennt und das Relay erreicht, sieht nicht mehr, ob und wann der Knoten veröffentlicht.
     - **Paket**: eine DNS-Nachricht (ID 0, Flags `0x8400`, ohne Namenskompression) mit
       einem TXT-Eintrag `_alligator.<z32>`, Klasse IN, TTL 3600 s. Sein Inhalt ist das
       **verschlüsselte** Ticket ohne `static-ek`, mit denselben Adressen wie der eigene
       Record (nur `public`, siehe oben):
       `base32(nonce ‖ ChaCha20-Poly1305(k, nonce, CBOR [peer-id, [* multiaddr]]))` mit
       `k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id)` und zufälliger 12-Byte-Nonce,
       aufgeteilt in Zeichenketten zu höchstens 255 Byte. Seit 0.155 füllt es der Knoten wie in
       2.5 auf 512 oder 995 Byte auf, sonst verriete die Länge, welche Namen zweier Tage zusammengehören;
       ein Leser nimmt bis 1000 Byte an.
     - **Signatur** wie BEP44: mit dem verblindeten Schlüssel (2.1) über
       `"3:seqi" ‖ t ‖ "e1:v" ‖ länge ‖ ":" ‖ paket` (Zahlen dezimal), `t` = Unix-Zeit in
       Mikrosekunden.
     - **Relays nur selbst betrieben** (entschieden 2026-12-21): Ein Relay gehört zum
       eigenen Netz, speichert die Einträge selbst und gibt sie an keinen anderen Dienst
       weiter. Für die weltweite Suche gibt es die eigene DHT (2.1) und, nur auf Wunsch, die
       öffentliche Mainline-DHT (2.5).
     - **Relay** (HTTP wie bei pkarr): `PUT /<z32>` mit
       `signatur (64) ‖ uint64be(t) ‖ paket`, Antwort 2xx (409: älter als bekannt);
       `GET /<z32>` gibt dieselbe Nutzlast oder 404. Die Relays stehen in `pkarr` (11.4).
       Ein Knoten veröffentlicht beim Start und nach ¾ der TTL neu, unter dem Namen des Tages (UTC). Wer
       sucht, fragt nach dem von heute, in der ersten Stunde eines Tages auch nach dem von gestern; von zwei
       Einträgen gilt der neuere.
     - **Mehrere Relays, Ausfall** (seit 0.172): Der Knoten gibt seinen Eintrag allen Relays zugleich, mit einer
       Frist von 10 s. Nimmt einer ihn nicht, haben ihn die anderen trotzdem; der Knoten startet und versucht
       es nach 1, 2, 4 … min wieder, höchstens alle 45 min. Was beim Start schiefging, meldet er (`pkarrError`, 11). Vom
       Relay liest er nie mehr, als ein Eintrag haben kann, und einer Weiterleitung (`3xx`) folgt er nicht.
     - **Lesen** in dieser Reihenfolge, jeder Fehler verwirft den Eintrag: Größe
       (72 + 12 bis 72 + 1000 Byte), Signatur, Zeit (höchstens 5 min in der Zukunft), DNS
       nach den Regeln von oben, TXT `_alligator.<z32>` (Klasse genau IN, Name ohne
       Groß-/Kleinschreibung), Entschlüsseln, Ticket (gültig, dieselbe Peer-ID, ohne
       `static-ek`). Die Adressen werden wie fremde gefiltert (oben); der Noise-Handshake
       prüft danach den Schlüssel, ein alter Eintrag kostet nur einen Versuch.
     - Sichtbar bleiben für den Relay die IP-Adressen von Veröffentlichendem und Suchendem und,
       welcher Name wann kommt.
  4. Methode `$lookup` bei verbundenen Peers, Relays zuerst (7.1, 12.1).
  5. die eigene DHT (2.1–2.4, seit 0.128; standardmäßig aus, 13.2): findet einen Peer desselben
     Netzes nur mit seiner Peer-ID, ohne Relay und ohne gemeinsame Bekannte.
  6. die öffentliche Mainline-DHT (2.5, seit 0.142; standardmäßig aus, 13.2): dasselbe ohne einen
     einzigen eigenen Server, dafür sehen fremde Knoten weltweit die IP.

### 2.1 DHT: Schlüssel und Formate (seit 0.121)

Die eigene DHT ist eine Kademlia-DHT nur für die Knoten eines `appKey`, standardmäßig aus (`dht`,
11.4). Sie speichert nur Adress-Records, verschlüsselt und unter einem Schlüssel, der täglich
wechselt. Dieser Abschnitt legt die Formate fest, 2.2 Tabelle und Speicher, 2.3 den UDP-Dienst und
2.4, wie ein Knoten sucht, veröffentlicht und seine ersten Kontakte findet. Vektoren:
`vectors/dht.json` und `vectors/dht-blind.json`.

- **Schlüssel und Orte** (`Tag = floor(Unix-Zeit / 86400)`; `A` der Ed25519-Schlüssel aus der
  Peer-ID, L die Ordnung der Basisgruppe):

  ```
  k_dht     = BLAKE2s-256(key = k_net, "dht")
  node-id   = BLAKE2s-256(key = k_net, "dht node" ‖ peer-id)
  h         = clamp(BLAKE2s-256(key = k_net, "dht blind" ‖ peer-id ‖ uint32be(Tag)))
  blind-key = [h]A
  target    = BLAKE2s-256("alligator/2 dht key" ‖ blind-key)
  k_rec     = BLAKE2s-256(key = k_net, "dht rec" ‖ peer-id ‖ uint32be(Tag))
  ```

  `clamp` wie bei X25519: die Bits 0–2 und 255 löschen, Bit 254 setzen. `node-id` ist der
  Ort eines Servers, `target` der eines Eintrags. `A` MUSS nach Abschnitt 1 gültig sein,
  sonst hinge das Ergebnis davon ab, wann eine Bibliothek modulo L rechnet.
- **Tagesschlüssel**: Den privaten Teil bildet nur der Besitzer des Seeds. Mit `a` und
  `prefix`, den beiden Hälften von `SHA-512(seed)` nach RFC 8032 (`a` mit Clamping), gilt
  `a' = h·a mod L` und
  `prefix' = BLAKE2s-256(key = prefix, "alligator/2 blind prefix" ‖ blind-key)`; signiert
  wird mit `a'`, `prefix'` und `blind-key` wie in RFC 8032. Das Ergebnis ist eine
  gewöhnliche Ed25519-Signatur, geprüft nach Abschnitt 1. `a'` ist so geheim wie der Seed
  (`a = a'·h⁻¹ mod L`) und DARF NICHT gespeichert oder weitergegeben werden.
- **Eintrag**: `dht-entry = [blind-key, seq, exp, ct, sig]` mit

  ```
  klartext = uint16be(n) ‖ Record (n Byte) ‖ Null-Bytes             ; immer 770 Byte
  ct       = nonce (12) ‖ ChaCha20-Poly1305(k_rec, nonce, klartext) ; immer 798 Byte
  sig      = Ed25519(Tagesschlüssel, "alligator/2 dht entry" ‖ CBOR [blind-key, seq, exp, ct])
  ```

  Der Record ist ein Adress-Record (2) ohne `static-ek`, höchstens 768 Byte, mit den
  Adressen des eigenen Records (nur `public`, mit `"scope": "lan"` auch `lan`); hintere, die
  nicht hineinpassen, fallen weg.
  `seq` ist die des Records. `exp` (Unix-Zeit in ms, der letzte gültige Moment) ist
  höchstens das Ende des Records und höchstens 1 h nach dem Ende des Tages. Die feste
  Länge verrät nicht, wie viele Adressen ein Peer hat; daran wären sonst Einträge
  verschiedener Tage als dieselben zu erkennen. Aus demselben Grund MUSS jeder Tag seinen
  eigenen Record mit eigener `seq` bekommen.
- Wer einen Eintrag speichert, kann nur Form und Signatur prüfen und erfährt weder, wem er
  gehört, noch, was darin steht.
- **Eintrag lesen** für eine Peer-ID und einen Tag, in dieser Reihenfolge: `blind-key`
  passt; Signatur; `seq` höchstens 5 min in der Zukunft; `exp` nicht vorbei; `exp`
  höchstens 1 h nach dem Ende des Tages; Entschlüsseln und Null-Bytes; Record gültig, von
  dieser Peer-ID, ohne `static-ek`; `seq` gleich der des Records; `exp` höchstens das Ende
  des Records. Jeder Fehler verwirft den Eintrag. Die Adressen werden danach wie fremde
  gefiltert (2).
- **Paket** (UDP, ohne Handshake):
  `nonce (12) ‖ ChaCha20-Poly1305(k_dht, nonce, klartext, aad = "alligator/2 dht")` mit
  `klartext = uint16be(n) ‖ Nachricht (n Byte) ‖ Null-Bytes` und zufälliger Nonce. Seit
  0.157 sind in ihrem ersten Byte die beiden höchsten Bits 0, wenn ein Knoten sendet, damit sich
  das Paket am selben Port von anderen Protokollen unterscheiden lässt; ein Empfänger nimmt jede
  Nonce an. Das ganze Paket hat genau **256 Byte** (`ping`, seine Antwort, Antwort auf `store`), **416 Byte**
  (`find_node`, `find_value`) oder **1232 Byte** (deren Antworten, `store`). So wird keines
  fragmentiert, eine Antwort ist höchstens dreimal so groß wie die Anfrage, und Treffer und
  Fehlschlag sind gleich groß. Eine andere Größe, eine, die nicht zum Typ passt, ein
  falscher Schlüssel oder ein Byte ungleich null in der Auffüllung: verworfen, ohne Antwort.
- **Nachrichten** (CBOR, strenge Form wie beim Record, CDDL in Anhang C):

  | `typ` | Name | Anfrage | Antwort (`typ + 128`) |
  |---|---|---|---|
  | 0 | `ping` | `[]` | `[[ip, port], tcp-port / null]`: Adresse, von der die Anfrage kam, und TCP-Port des Antwortenden |
  | 1 | `find_node` | `[target]` | `[[0*8 contact]]` |
  | 2 | `find_value` | `[target]` | `[1, dht-entry]` oder `[0, [0*8 contact]]` |
  | 3 | `store` | `[dht-entry]` | `[ergebnis]`: 0 `ok`, 1 `known`, 2 `old`, 3 `expired`, 4 `future`, 5 `invalid`, 6 `far`, 7 `full` |

  Anfrage: `[typ, txid, t, inhalt, ? [peer-id, tcp-port / null]]`, `txid` 8 zufällige Byte,
  `t` die Unix-Zeit in Sekunden. Der letzte Teil steht nur, wenn ein Server fragt; ein Client
  nennt sich nicht. Antwort: `[typ + 128, txid, inhalt, peer-id, sig]` mit `sig` =
  Ed25519(Schlüssel von `peer-id`, `"alligator/2 dht msg" ‖ CBOR [typ + 128, txid, inhalt, h]`) und
  `h` = BLAKE2s-256(Bytes der Anfrage, also der Nachricht aus ihrem Paket). `h` steht nicht in der Antwort; seit
  0.172 gehört es zur Signatur. Sonst könnte jemand auf dem Weg die `txid` einer Anfrage in eine
  andere setzen und die ehrliche Antwort darauf als die richtige ausgeben, etwa „diesen Eintrag habe ich nicht“.
  Frisch ist die Antwort, weil der Fragende die `txid` gewählt hat. `contact = [peer-id, ip, port]` mit
  dem UDP-Port. Eine `ip` hat 4 oder 16 Byte, IPv4 immer 4 (`::ffff:a.b.c.d` ist ungültig);
  Ports sind 1–65535. Unbekannter `typ`, unbekanntes Ergebnis, falsche Form oder Rest nach
  der Nachricht: verworfen, ohne Antwort.

### 2.2 DHT: Routing-Tabelle und Speicher (seit 0.122)

Die eigene DHT (Phase 4d, A.2; standardmäßig aus) verbindet nur Knoten mit demselben `appKey`. Ihre
Server merken sich andere Server (`contact`) in einer Routing-Tabelle und speichern für andere
Adress-Records als Einträge unter einem Ziel (`target`). Tabelle und Speicher sind reine Funktionen
ohne Netz, der Dienst (2.3) benutzt sie. Die Vektoren (`vectors/dht-table.json`) legen jedes
Verhalten hier genau fest.

**Aufbau der Tabelle**: Knoten-IDs und Ziele haben 256 Bit, ihr Abstand ist XOR. Ein Bucket enthält
die Knoten, die mit der eigenen ID genau gleich viele führende Bits gemeinsam haben, höchstens 20
Kontakte und dazu höchstens 4 Ersatzkandidaten, beide in der Reihenfolge ihrer letzten Antwort. Die
Reihenfolge hängt nur an den Antworten, nie an der Uhr. Suchen und Antworten nennen nur Kontakte,
keine Ersatzkandidaten.

**Aufnehmen**:
- Wer in einer Anfrage als Server auftritt oder in einer Antwort genannt wird, ist nur ein
  **Kandidat**. Der Knoten fragt ihn mit `ping`, mehr nicht. In die Tabelle kommt, wer auf eine
  eigene Anfrage mit gültiger Signatur geantwortet hat.
- Nie aufgenommen und nie gefragt werden die eigene ID, Port 0 und Adressen aus den Bereichen
  `unspecified` und `multicast` (2); `lan` nur mit `"scope": "lan"`, `loopback` nur, wenn der Knoten
  selbst nur auf Loopback lauscht. IPv4 in IPv6 (`::ffff:a.b.c.d`) zählt überall als IPv4.
- **Vielfalt**: Je Bucket höchstens `perSubnet` (Standard 2, 0 = keine Grenze) Knoten aus einem /24
  (IPv4) bzw. /48 (IPv6), Kontakte und Ersatzkandidaten zusammen, gezählt nur im Bereich `public`.
  Dieselbe Grenze gilt seit 0.134 auch über alle Buckets hinweg, wenn der Knoten die nächsten Kontakte
  zu einem Ziel bestimmt: Aus einem solchen Netz stehen zuerst nur die `perSubnet` nächsten, weitere
  hinter allen anderen. Nahe an der eigenen ID gibt es viele Buckets, und ein einziges Netz könnte sonst
  in jedem zwei Plätze haben.
- Ist der Bucket voll, wird der Neue Ersatzkandidat, und der Knoten fragt den Kontakt, der am
  längsten nicht geantwortet hat, mit `ping`. Antwortet dieser, bleibt er. Sind auch die 4 Plätze
  für Ersatzkandidaten belegt, fragt der Knoten Neue gar nicht erst.

**Herausfallen**:
- Nach 3 unbeantworteten Anfragen hintereinander fällt ein Kontakt heraus; jede Antwort setzt die
  Zahl auf 0. Wartet ein anderer auf den Platz, fragt der Knoten nach jedem Fehlversuch sofort
  wieder, statt auf den nächsten Anlass zu warten. Ein einzelnes verlorenes Paket verdrängt also
  niemanden.
- Den Platz bekommt der Ersatzkandidat, der zuletzt geantwortet hat. Er steht dann als erster im
  Bucket und wird sofort gefragt, weil seine Antwort lange her sein kann.
- Ein Ersatzkandidat fällt schon nach einer unbeantworteten Anfrage heraus.
- Fehlversuche zählen nur für die Adresse, die gefragt wurde.

**Neue Adresse**: Antwortet ein bekannter Kontakt unter einer anderen Adresse, merkt sich der Knoten
diese und fragt die alte. Antwortet die alte, bleibt sie, und die neue ist vergessen. Erst nach 3
Fehlversuchen der alten gilt die neue, vor jedem Ersatzkandidaten, aber nur, wenn die Vielfalt es
dann noch zulässt. Sonst könnte ein Teilnehmer, der Anfragen und Antworten nur durchreicht, seine
eigene Adresse für einen fremden Knoten eintragen.

**Speicher eines Servers**: je Ziel ein Eintrag, der mit der höchsten `seq`. Für ein `store` prüft
der Server in dieser Reihenfolge; die Signatur kommt zuletzt, weil sie am meisten kostet:

| Prüfung | Ergebnis |
|---|---|
| `exp` ist vorbei | `expired` |
| `seq` mehr als 5 min oder `exp` mehr als 26 h in der Zukunft | `future` |
| mehr als 7 eigene Kontakte sind dem Ziel näher als der Server selbst; aus einem /24 bzw. /48 zählen höchstens `perSubnet` (seit 0.134) | `far` |
| genau dieser Eintrag ist schon da | `known` |
| `seq` ist nicht größer als die gespeicherte | `old` |
| neues Ziel, aber schon 256 Einträge von dieser Quelle (IPv4-Adresse bzw. IPv6-/64), oder 10 000 insgesamt und niemand macht Platz (siehe unten) | `full` |
| Signatur oder Form falsch | `invalid` |
| sonst | `ok`, gespeichert |

- Eine höhere `seq` ersetzt den Eintrag auch dann, wenn der Speicher voll ist. Er zählt weiter für
  die Quelle, die ihn zuerst gespeichert hat.
- Abgelaufene Einträge fallen beim Lesen und einmal pro Minute weg, ebenso solche, deren `exp` nach
  einem Rücksprung der Uhr mehr als 26 h voraus liegt.
- **Wer Platz macht** (seit 0.172): Ist der Speicher voll, verdrängt ein neuer Eintrag einen aus dem Netz mit den meisten
  Einträgen (IPv4-Adresse bzw. IPv6-/48), wenn dieses mindestens zwei mehr hat als das Netz des neuen. Es ist der
  mit dem frühesten `exp`; bei Gleichstand gilt jeweils der kleinere Schlüssel. Verdrängt wird erst,
  wenn die Signatur stimmt. Bis 0.171 verdrängte niemand einen anderen: Mit 40 Adressen konnte jemand
  den Speicher füllen, und danach nahm der Server von keinem mehr etwas an.
- Ein Server gibt Einträge nicht von sich aus weiter; der Besitzer veröffentlicht neu.

### 2.3 DHT: UDP-Dienst (seit 0.126)

Mit `dht` in `node.json` (11.4) öffnet der Knoten einen UDP-Port für die eigene DHT; ohne `dht`
öffnet er keinen und sendet kein Paket. Der Dienst endet mit dem Knoten. Eine Anfrage bekommt
höchstens eine Antwort, einen Handshake gibt es nicht, und kein Paket wird wiederholt.

**Rolle**:
- Ein **Server** beantwortet Anfragen, speichert Einträge (2.2) und nennt sich in seinen Anfragen.
  Ein **Client** fragt nur: Er beantwortet nichts, nennt sich nicht und speichert nichts.
- `"mode": "auto"`: Server, solange die Erreichbarkeit (12.2) `public` ist, mit `"scope": "lan"`
  immer; sonst Client.
- Wird ein Server zum Client, gibt er die Einträge für andere nicht mehr heraus und vergisst sie erst
  nach 10 min (seit 0.128). Nach einem Netzwechsel ist die Erreichbarkeit nämlich kurz unbekannt
  (12.2), und danach ist er meist wieder Server. Seine Kontakte behält er.

**Port und Adressen**:
- Der Dienst lauscht auf denselben IPs wie die Adressen aus `listen`, seit 0.142 auch die mit
  WebSocket, seit 0.167 auch die für QUIC, auf allen mit derselben Portnummer; steht dort keine, auf allen Adressen des Rechners.
  Ein Knoten, der nur auf Loopback lauscht, bleibt also auch hier dort. Sockets für IPv6 nehmen nur
  IPv6 an.
- `client` nimmt einen beliebigen Port. `server` und `auto` nehmen `dht.port`, bei `null` die Nummer
  der ersten Adresse für QUIC (seit 0.167), sonst die der ersten TCP-Adresse (WebSocket zählt dafür nicht). `auto` behält ihn in beiden Rollen, damit ein Wechsel der Rolle keinen Port
  öffnen oder schließen muss.
- **Geteilter Port** (seit 0.167): Lauscht der Knoten an derselben IP und Portnummer auch für QUIC, benutzen
  beide denselben Socket (3.2). Endet die DHT, läuft QUIC daran weiter.
- Ist der Port bei `null` für UDP nicht zu haben, nimmt der Knoten irgendeinen und meldet das
  (`dhtPortTaken`, 11). Das kommt vor: TCP und UDP haben getrennte Ports, und Windows sperrt für beide
  verschiedene Bereiche. Ein ausdrücklich gesetzter Port, der nicht zu haben ist, ist ein Fehler beim
  Start.
- `"mode": "server"` ohne `dht.port` und ohne Adresse für TCP oder QUIC in `listen` ist ein Fehler beim Start.
  `auto` bleibt dann Client.

**Anfragen annehmen** (nur als Server). Der Knoten prüft in dieser Reihenfolge; was scheitert,
bekommt keine Antwort. Die Schritte 2 bis 5 legen die Vektoren `vectors/dht-guard.json` genau fest.

1. Paket und Nachricht sind gültig (2.1), also mit dem Schlüssel des Netzes verschlüsselt.
2. `t` weicht höchstens 60 s von der eigenen Uhr ab.
3. Das Paket war noch nicht da: Der Knoten merkt sich die Nonce jeder angenommenen Anfrage, solange
   deren `t` im Zeitfenster liegt.
4. Von dieser Quelle (IPv4-Adresse bzw. IPv6-/64) kamen in dieser Sekunde noch keine 50 Anfragen.
   Antworten auf eigene Anfragen zählen nicht mit.
5. Es sind noch keine 100 000 Nonces gemerkt. Ist die Hälfte davon belegt, darf ein Netz (IPv4-Adresse bzw.
   IPv6-/48) höchstens 100 haben (seit 0.172). Sonst brächten wenige, die viel fragen, den Server für alle
   anderen zum Schweigen.

- Danach antwortet der Knoten, mit Signatur, an die Adresse, von der die Anfrage kam. Eine Antwort ist
  höchstens dreimal so groß wie die Anfrage (2.1). Nennt sich der Fragende als Server und ist er neu, bekommt er dazu
  einen `ping`, zusammen höchstens das 3,6fache.
- `find_node` und `find_value` nennen die bis zu 8 Kontakte der Tabelle, die dem Ziel am nächsten
  sind, den nächsten zuerst, aus einem /24 bzw. /48 zuerst nur `perSubnet` (2.2). Darunter kann der
  Fragende selbst sein.
- Ab dem 31. `store` einer Quelle in einer Minute ist das Ergebnis `full`, ohne weitere Prüfung.
  Schwiege der Knoten, zählte das beim Fragenden als Fehlversuch.
- Nennt sich der Fragende als Server, ist er ein Kandidat (2.2), unter der Adresse, von der das Paket
  kam.

**Fragen**:
- Eine Anfrage wartet 2 s. Es zählt nur eine Antwort mit derselben `txid` von genau der Adresse, an
  die sie ging. Die erste solche entscheidet: Passt der Typ, die erwartete Peer-ID oder die Signatur
  nicht, gilt die Anfrage als unbeantwortet. So kostet jede Anfrage höchstens eine Prüfung einer
  Signatur.
- Jede gültige Antwort zählt als Antwort im Sinn von 2.2, nicht nur die auf `ping`. Den TCP-Port nennt
  nur `ping`; ohne Angabe bleibt der bekannte.
- Kontakte aus Antworten sind Kandidaten und bekommen einen `ping`. Je Knoten (ID und Adresse) ist
  höchstens ein `ping` offen, und der Knoten sendet höchstens 20 `ping` pro Sekunde. Was darüber
  hinausgeht, wartet, bis wieder einer erlaubt ist (seit 0.136); höchstens 64 Knoten warten, weitere
  fallen aus. Sonst kennen sich zwei Server, die zugleich mit vielen anderen starten, bis zur nächsten
  Suche in ihrem Bucket nicht, also bis zu einer Stunde.
- Für Zieladressen einer Familie, auf der der Knoten nicht lauscht, gibt es keine Anfrage; das zählt
  nicht als Fehlversuch.

**Robustheit**: Kein Paket und kein Fehler beim Lesen oder Senden beendet den Dienst. Windows meldet
beim Lesen, dass ein früheres Paket auf einen geschlossenen Port traf (10054) oder dass eines größer
als der Puffer war (10040); beides betrifft nur dieses Paket. Der Puffer MUSS größer als 1232 Byte
sein. Grenzen und Fristen laufen nach einer Uhr, die nie zurückspringt; `t` und die Zeiten der
Einträge nach der Systemuhr.

**Nur geprüfte Kontakte** (`"verify": true`, seit 0.129). Standard ist `false`: Kontakt werden kann
dann jeder, der den `appKey` hat. Mit `true` nimmt der Knoten nur Kontakte, die ihm über eine direkte
Verbindung ein Token mit dem Recht auf `node.dht.join` gezeigt haben, empfohlen
`right_prefix("node.dht.")`. Geprüft ist die Peer-ID, nicht eine Adresse.
- **Wirkung**: Nur Geprüfte kommen in die Tabelle, in `dht.cache` und in Antworten an andere. Bei einer
  Suche (2.4) fragt der Knoten nur sie; einen Server, den ein anderer nennt, prüft er vorher.
  Antworten Ungeprüfter zählen nicht, auch nicht, wen sie nennen.
- **Weiter offen** ist das Fragen und `store`: Einträge sind signiert (2.1), und Clients stehen in
  keiner Tabelle.
- **Voraussetzung**: Jeder Knoten mit `verify`, auch ein Client, braucht ein Token mit dem Recht, von
  einem Root, dem die anderen vertrauen. `verify` gehört in alle Server eines Netzes: Wer es nicht
  eingeschaltet hat, bietet die Methode nicht an und wird von den anderen nicht aufgenommen. Er kann
  weiter suchen und veröffentlichen.
- **Ablauf einer Prüfung**: Hat ein Kandidat auf `ping` gültig geantwortet, ruft der Knoten bei ihm
  `node.dht.join` auf, über eine offene direkte Verbindung oder eine neue zur IP der Antwort und zum
  TCP-Port darin, mit der eigenen Identität und den eigenen Tokens (12.1). So geht eine Verbindung nur
  an eine IP, die dem Knoten selbst geantwortet hat und nach 2 für fremde Adressen erlaubt ist. Ein
  Server ohne TCP-Port lässt sich nicht prüfen. Eine Verbindung nur für die Prüfung schließt nach
  10 s ohne Nutzung.
- **Dauer**: Geprüft gilt, bis das letzte Token abläuft, das dem Peer dieses Recht gibt, höchstens
  24 h. Ändern sich Widerrufe, Roots, ihre Bereiche oder die Rechte der Gruppen, sieht der Knoten vor
  der nächsten Benutzung nach; wessen Recht dann fehlt, ist sofort draußen, auch aus `dht.cache`. Es
  hängt nicht an der Verbindung: Die Tokens dafür behält der Knoten im Arbeitsspeicher. In der letzten
  Stunde (bei weniger als 2 h: in der zweiten Hälfte) prüft er einen Kontakt der Tabelle neu; bis dahin
  bleibt er.
- **Reihenfolge und Grenzen** (genau in `vectors/dht-check.json`), damit niemand mit erfundenen
  Kontakten eine Flut von Verbindungen auslöst: 4 Prüfungen zugleich, davon 3 für Kontakte, auf die
  keine Suche und kein Start wartet, und nie zwei für dieselbe Quelle (IPv4-Adresse bzw. IPv6-/64);
  10 s je Prüfung. Zuerst kommen die, auf die jemand wartet, dann die mit den wenigsten gescheiterten
  Prüfungen ihrer Quelle in der letzten Stunde. 64 warten; darüber fällt der letzte der Quelle weg,
  die die meisten hat. Nach einer gescheiterten Prüfung pausiert ein Kontakt (Peer-ID mit Adresse) 1,
  2, 4 … höchstens 60 min und bekommt so lange auch keinen `ping`; zeigt er in der Zeit selbst sein
  Token, endet die Pause. Je IP zählen diese Verbindungen für sich, höchstens `dialsPerIp` pro Minute.

**`node.dht.join`** (ID 91, kind 0, `[]` → `null`, nur mit `verify`): Zwei Knoten zeigen einander ihr
Recht, mit einem Aufruf in jede Richtung auf derselben Verbindung.
1. Der Aufgerufene prüft den Aufrufer wie bei jeder Methode (8.5). Ohne das Recht kommt `403`, ebenso
   über den lokalen Transport und über ein Relay. Argumente geben `400`, `503` kommt, solange die DHT
   noch startet, und ohne `verify` fehlt die Methode (`404`).
2. Damit gilt ihm der Aufrufer als geprüft.
3. Er ruft vor seiner Antwort auf derselben Verbindung selbst `node.dht.join` auf und wartet darauf
   höchstens 5 s. Was dabei herauskommt, ändert seine Antwort nicht. Hat er auf dieser Verbindung schon
   einen eigenen Aufruf offen, lässt er das weg: So entsteht keine Schleife, und zwei, die sich zugleich
   prüfen, warten nicht aufeinander.
4. Er antwortet `null`. Der Aufrufer hat bis dahin den Aufruf der Gegenseite gesehen; sonst wartet er
   noch 1 s.

### 2.4 DHT: Suchen, Veröffentlichen, Startkontakte (seit 0.128)

Ein Knoten mit `dht` tut das alles von selbst, als Server und als Client. Reihenfolge und Ende einer
Suche, die Zeiten zum Veröffentlichen und die Form von `dht.cache` sind reine Funktionen und mit
`vectors/dht-search.json` genau festgelegt.

**Suche** nach einem Ziel. Sie findet 8 Server, die ihm nahe sind:
- Sie beginnt mit den bis zu 20 nächsten Kontakten der eigenen Tabelle. Jede Antwort nennt weitere.
- **Im Spiel** sind immer die 8 nächsten bekannten Server, die nicht ausgefallen sind. Wer davon noch
  nicht gefragt ist, wird gefragt, der nächste zuerst, mit höchstens 3 offenen Anfragen (α).
- **Vielfalt** (seit 0.134): Unter diesen 8 stehen aus einem /24 (IPv4) bzw. /48 (IPv6) im Bereich
  `public` zuerst nur die `perSubnet` nächsten (2.2, Standard 2). Weitere aus demselben Netz kommen erst
  hinter allen anderen dran, also wenn es sonst keine 8 gibt. Von denen im Spiel wird zuerst gefragt,
  aus wessen Netz diese Suche bisher am wenigsten Server gefragt hat, danach der nächste. Dieselbe Regel
  gilt für das Ergebnis, also auch dafür, wer einen Eintrag bekommt. Sonst bekäme jemand mit einem
  einzigen Netz, aber vielen IDs nahe am Ziel, alle 8 Plätze. `perSubnet` 0 schaltet sie ab.
  Die Grenze dieses Schutzes ist die Zahl der Netze: Mit `perSubnet` 2 reichen vier fremde /24 für alle
  8 Plätze, auch bei mehreren Pfaden. Dagegen hilft nur `verify` (2.3).
- **Langsame** (seit 0.172): Wer nach 500 ms nicht geantwortet hat, gibt seinen Platz frei, bei den 3 offenen Anfragen und
  bei den 8 im Spiel. Seine Antwort zählt bis zu den 2 s weiter. Sonst verbrauchten einige erfundene Server
  nahe am Ziel, die nie antworten, die ganze Zeit der Suche.
- Sie endet, wenn alle im Spiel geantwortet haben und unter den 8 nächsten, die nicht ausgefallen sind, kein
  langsamer mehr ist: Dann kennt keiner einen näheren. Eine offene Anfrage
  an einen Server, der nicht mehr im Spiel ist, hält sie nicht auf.
- Jeder Server wird höchstens einmal gefragt, unter der Adresse, die die Suche zuerst gehört hat, und
  nie der Knoten selbst. Nach 100 Anfragen oder 10 s ist Schluss; dann gilt, was bis dahin da ist.
- Höchstens 8 eigene Suchen laufen zugleich, weitere warten. Die 10 s zählen ab dem Beginn der Suche.

**Getrennte Pfade** (`"paths"`, 1 bis 4, Standard 1; seit 0.129). Mit mehr als einem Pfad läuft jede
Suche mehrfach nebeneinander, und kein Server wird von zwei Pfaden gefragt. Ein Angreifer, den ein Pfad
trifft, lenkt so nicht die ganze Suche um:
- Die Kontakte vom Anfang gehen reihum an die Pfade, der nächste zuerst. Danach kennt jeder Pfad nur,
  wen seine eigenen Server nennen. Nennt ein Pfad einen Server, den ein anderer schon gefragt hat,
  übergeht er ihn. Derselbe Server ist er nur mit derselben ID **und** Adresse; sonst könnte ein
  Angreifer einen fremden Server unter falscher Adresse nennen und ihn so den anderen Pfaden wegnehmen.
- Jeder Pfad hat seine eigenen 8 Server, seine 3 offenen Anfragen und sein Ende; auch die Vielfalt
  zählt jeder für sich. Die 100 Anfragen teilen sich gleich auf (100, 50, 33, 25 je Pfad), damit ein
  endloser Pfad den anderen nichts wegnimmt. Die 10 s gelten für die ganze Suche, und sie zählt als eine
  der 8.
- Das Ergebnis sind die Funde aller Pfade zusammen. Beim Suchen gilt der Eintrag mit der höchsten
  `seq`; beim Veröffentlichen geht `store` an alle 8 jedes Pfads, also an bis zu 32 Server.
- Das hilft gegen einzelne böswillige Server auf dem Weg. Gegen viele nahe am Ziel aus mehreren Netzen
  findet eine Suche mit 3 Pfaden noch, was ehrliche Server schon haben, längstens 1 h. Neue Einträge kommen
  dann nicht mehr zu ihnen; dagegen hilft nur `verify`.

**Einen Peer suchen**:
- Der Knoten sucht mit `find_value` unter dem Ziel von heute (UTC), in der ersten Stunde des Tages
  zugleich unter dem von gestern. Ein Server sieht vorher in seinem eigenen Speicher nach.
- Ein Eintrag zählt nur, wenn er nach 2.1 gültig ist. Lässt er sich nicht öffnen, übergeht ihn der Knoten; der
  Server hat trotzdem geantwortet (seit 0.172). Er sieht nämlich nur Form und Signatur: Ein Peer könnte sonst unter seinem eigenen Ziel
  einen unlesbaren Eintrag ablegen und damit ehrliche Server aus den Tabellen aller werfen, die ihn suchen.
- Der erste gültige Record genügt, um mit dem Wählen zu beginnen (12.1). Die Suche geht trotzdem bis zum
  Ende weiter, denn ein näherer Server kann einen neueren haben: Es gilt der mit der höchsten `seq`, und
  seine Adressen kommen in den laufenden Wettlauf dazu (seit 0.136). Steht die Verbindung, bricht der
  Knoten die Suche ab.

**Veröffentlichen**. Jeder Knoten legt seinen Record ab, auch ein Client. Dazu baut er einen Eintrag,
sucht mit `find_node` 8 Server nahe am Ziel und schickt jedem `store`:
- **Wann**: nach dem Start, sobald der erste Kontakt da ist; nach ¾ der `ttl`, also alle 45 min; und
  sofort, wenn sich seine Adressen ändern (er vergleicht sie alle 5 s).
- **Tageswechsel**: Ab 23:00 UTC geht auch der Eintrag für morgen hinaus, zu einer zufälligen Zeit vor
  Mitternacht und nie zusammen mit dem von heute. Sonst sähe ein Server, der beide bekommt, dass sie
  demselben Peer gehören. Ändern sich die Adressen danach noch, geht er zu einer neuen zufälligen Zeit
  noch einmal hinaus.
- **Niemand hat ihn genommen**: neuer Versuch nach 1, 2, 4, 8, dann alle 10 min.
- **Das Netz ist gewachsen**: Hat die Tabelle mindestens doppelt so viele Kontakte wie beim letzten
  Eintrag, den ein Server genommen hat, geht er noch einmal hinaus, frühestens nach 60 s. Starten viele
  Knoten zugleich, kennt am Anfang keiner die nächsten Server, und die Einträge lägen sonst 45 min
  lang bei den falschen.
- **Nachsehen** (seit 0.136): Server halten Einträge nur im Speicher und geben sie an niemanden weiter.
  Werden die 8 ersetzt oder neu gestartet, fände den Knoten sonst bis zu 45 min lang niemand. Darum fragt er
  alle 4 bis 6 min (zufällig) einen der Server, die den Eintrag von heute genommen haben, mit `find_value`
  danach. Hat dieser ihn nicht mehr oder antwortet er nicht, fragt der Knoten sofort alle anderen. Haben
  ihn weniger als die Hälfte, veröffentlicht er neu. Keine Antwort beweist nicht, dass der Eintrag fehlt;
  einmal zu oft zu veröffentlichen schadet aber nicht.
  - **Früher bei einem Zeichen**: Antwortet einer dieser Server auf irgendeine Anfrage nicht, hat er eine
    neue Adresse oder ist er kein Kontakt mehr, sieht der Knoten binnen 10 s nach (zufällig, denn viele
    merken dasselbe zugleich), frühestens 60 s nach dem Veröffentlichen. Jeder Server zählt nur einmal.
  - **Mehrmals weg**: Fehlt der Eintrag beim Nachsehen zum zweiten Mal hintereinander, verdoppeln sich beide
    Zeiten, dann jedes Mal wieder, das Nachsehen bis höchstens 45 min (±20 %). Sonst brächten Server, die ihn
    wegwerfen, den Knoten dazu, ständig zu veröffentlichen. Ist er einmal noch da, gelten wieder die kurzen
    Zeiten. Nimmt ihn niemand, gilt nur die Wartezeit von oben.
- **Adressen** wie im Record für `$lookup` (2), also nur `public`, auch die über Relays; mit
  `"scope": "lan"` dazu die eigenen aus dem Bereich `lan`, ohne `fe80::/10`. Ohne solche Adresse
  veröffentlicht der Knoten nichts.
- Ein Server legt seinen Eintrag auch bei sich selbst ab, wenn er selbst nah genug ist (2.2, `far`). In
  einem größeren Netz nehmen ihn dann nur 7 andere: Der achte zählt den Besitzer zu den näheren.
- Schaltet ein Knoten die DHT aus, laufen seine Einträge von selbst ab, nach höchstens 1 h (`ttl`).

**Startkontakte**. Ein Knoten ohne Kontakt fragt mit `ping`, immer 8 zugleich, bis 8 geantwortet haben:
1. die Kontakte aus `dht.cache` (11.4), der jüngste zuerst;
2. die aus `dht.bootstrap` in `node.json`. Ein DNS-Name kann mehrere IPs haben, dann alle. Ohne
   Peer-ID gilt, wer von dort mit gültiger Signatur antwortet. Antwortet der Knoten selbst, zählt das
   nicht.

- **Verbundene Peers**: Bei jeder neuen Verbindung, die nicht über ein Relay oder den lokalen Transport
  läuft, fragt der Knoten `node.dht.info`, wenn die Gegenseite es anbietet und die eigene Tabelle
  weniger als 20 Kontakte hat. Ist sie Server, bekommt sie einen `ping` an die IP der Verbindung und
  den genannten Port. So genügt eine einzige Verbindung als Einstieg.
- **Danach** sucht der Knoten seine eigene ID. So lernt er seine Nachbarn kennen, und sie ihn, wenn er
  Server ist. Dann fragt er für jeden Bucket mit Kontakten einmal nach einem zufälligen Ziel darin.
- **Wenige Kontakte** (seit 0.131): Hat er weniger als 8, sucht er seine eigene ID noch einmal, nach 5,
  10, 20, 40 … s, später alle 60 min. Bei der ersten Suche war der Startkontakt vielleicht selbst noch
  allein. Von allein erführe der Knoten davon nichts: Ein Server, der einen gesuchten Eintrag hat, nennt
  keine weiteren Server. Fiele der Startkontakt dann aus, wäre er abgeschnitten. Er fragt dabei auch
  die Startkontakte aus `dht.cache` und `bootstrap`, die in seiner Tabelle fehlen (seit 0.135).
- **Verlorene Kontakte** (seit 0.135): Auch mit genug Kontakten fragt er alle 60 min die Startkontakte,
  die in seiner Tabelle fehlen, und sucht dann seine eigene ID. Sonst blieben zwei Teile eines Netzes nach
  einer Störung für immer getrennt, denn jeder Teil nennt nur seine eigenen Knoten.
- **Niemand antwortet mehr** (seit 0.136): Haben 8 verschiedene Kontakte hintereinander nicht geantwortet
  (oder alle, wenn es weniger sind) und dazwischen auch sonst niemand (mit `verify`: niemand Geprüftes), fragt der Knoten die Startkontakte,
  die in seiner Tabelle fehlen; Namen löst er dabei neu auf. Antwortet einer, liegt es nicht am eigenen
  Netz: Alle Kontakte, die dabei nicht geantwortet haben, fallen heraus (seit 0.172 nur sie; wen er nicht gefragt hat, der bleibt), und der Knoten beginnt wie nach dem
  Start, auch mit dem Veröffentlichen. Antwortet keiner, bleibt die Tabelle, wie sie ist, und er versucht
  es nach 5, 10, 20 … s, dann alle 10 min wieder. Sonst fragte ein stiller Knoten, dessen Server alle ersetzt
  sind, bei seinen nächsten Suchen nur tote Adressen, denn jede fällt erst nach 3 Versuchen heraus.
- **Auffrischen**: Ein Bucket, in dem 1 h lang keine Suche lag, bekommt eine Anfrage (`find_node`,
  zufälliges Ziel darin) an seinen ersten Kontakt, also den, der am längsten nicht geantwortet hat. So
  fallen auch in vollen Buckets tote Kontakte auf.
- **Ohne Kontakt** versucht der Knoten es nach 5, 10, 20, 40, 80, 160, 320 s, dann alle 10 min wieder
  (bis 0.131 nach 1, 2, 4, 8 min), und sofort, wenn ein verbundener Server antwortet. Der Anfang ist
  kurz, weil in einem Netz, das auf einmal startet, die Startkontakte oft nur einen Augenblick später
  bereit sind.
- Wird ein Client zum Server, sucht er noch einmal seine eigene ID, damit die anderen ihn aufnehmen.

**`node.dht.info`** (ID 90, kind 0, `[]` → `[port, server]`): der UDP-Port der DHT und ob der Knoten
gerade Server ist. Jeder zugelassene Peer darf es aufrufen, ohne eigenes Recht (12.2). Argumente geben
`400`; solange die DHT noch startet, kommt `503`; ohne `dht` fehlt die Methode (`404`).

**Zustand** in `admin.status` (Anhang C, `dht`): `starting`, solange der erste Versuch läuft; `ready` mit
mindestens einem Kontakt; `alone`, wenn niemand antwortet. So sieht es auch aus, wenn die eigene Uhr mehr
als 60 s falsch geht (2.3): Die anderen verwerfen dann jede Anfrage. `published` ist die Zahl der anderen Server,
die den letzten Eintrag genommen haben. `inbound` zählt die Anfragen der letzten Stunde von Adressen,
die der Knoten in den 5 min davor nicht selbst gefragt hat. Bleibt sie bei einem Server mit Kontakten
bei 0, ist sein UDP-Port von außen wohl gesperrt. `weak-key` (seit 0.144) sagt wie bei der
Mainline-DHT (2.5), dass der `appKey` weniger als 20 Zeichen hat: `k_dht` hängt nur von ihm ab, und wer
ein Paket mitliest, probiert kurze Schlüssel beliebig schnell durch, ohne einen Knoten zu fragen.

### 2.5 Mainline-DHT (seit 0.142)

Die Mainline-DHT ist das öffentliche Netz von BitTorrent (BEP 5). Ein Knoten mit `mainline` (11.4,
**standardmäßig aus**, 13.2) legt dort seine Adressen ab, verschlüsselt und unter einem Schlüssel, der jeden
Tag wechselt, und findet andere Peers seines Netzes nur mit ihrer Peer-ID. Dafür braucht es keinen eigenen
Server, nur einen erreichbaren Startkontakt. Der Knoten ist dort **nur Client**: Er fragt, beantwortet nichts und
speichert nichts für andere. Mit der eigenen DHT (2.1–2.4) teilt er nur die Regeln für Tabelle und Suche; Schlüssel,
UDP-Port und Kontakte sind andere, und jede der beiden läuft ohne die andere. Form und Regeln unten prüft
`vectors/mainline.json`.

**Was Fremde sehen**. Jeder gefragte Knoten sieht die IP des Fragenden und ein Ziel, mit dem er nichts anfangen
kann. Wer einen Eintrag speichert oder zufällig danach fragt, sieht dazu den Schlüssel des Tages, die Zeit und
am Namen `_alligator.`, dass es einer von Alligator ist. Peer-ID und Adressen liest nur, wer `appKey` **und** Peer-ID
kennt; er sieht damit auch, wann der Knoten läuft. Zwei Tage desselben Peers verbindet nur die IP, von der
die Einträge kommen. Ist `appKey` kurz oder öffentlich (z. B. Teil einer App), schützt nur noch die Peer-ID:
Der Knoten warnt bei weniger als 20 Zeichen (`weak-key` in `admin.status`); dass ein langer öffentlich ist,
kann er nicht wissen.

**Schlüssel** des Tages `tag` (Tage seit 1970 in UTC), gebildet wie `blind-key` in 2.1, aber mit einem anderen
Label. So lässt sich ein Eintrag hier nicht mit einem in der eigenen DHT verbinden:

```
h_m   = clamp(BLAKE2s-256(key = k_net, "mainline blind" ‖ peer-id ‖ uint32be(tag)))
m-key = [h_m]·A                  ; A = Ed25519-Schlüssel aus der Peer-ID; unterschreiben wie in 2.1
ziel  = SHA-1(m-key)             ; 20 Byte
```

**Eintrag**: ein veränderlicher nach BEP 44, ohne `salt` und `cas`.
- `k` = `m-key`, `seq` = Zeit in Mikrosekunden, `sig` wie bei pkarr (2) mit dem Schlüssel des Tages.
- `v` = das Paket von pkarr (2) mit dem Namen `_alligator.<z32(m-key)>`, darin das verschlüsselte Ticket mit denselben
  Adressen wie im eigenen Record, also nur `public`, auch die über Relays.
- **Feste Größen**: Ein Knoten füllt das Paket auf genau 512 Byte auf, passt es nicht, auf 995. Dazu hängt er
  unter „Additional“ einen TXT-Eintrag mit leerem Namen an (Klasse IN, TTL 0, nur Nullbytes, in Zeichenketten zu
  höchstens 255 Byte), den Leser übergehen. Sonst verriete die Länge, welche Einträge zweier Tage zusammengehören. 995
  Byte sind mit der Länge davor 999: BEP 44 verlangt von `v` weniger als 1000. Passen die Adressen auch in 995 Byte
  nicht, veröffentlicht der Knoten nichts und sucht auch nicht danach, bis sie sich ändern; `admin.status` sagt es
  (`too-large`). Bei höchstens 16 Adressen kommt das nur mit sehr langen Namen vor.
- **Lesen**, in dieser Reihenfolge, jeder Fehler verwirft den Eintrag: `k` ist der erwartete `m-key`; Signatur; Zeit
  (höchstens 5 min in der Zukunft); dann DNS, TXT, Entschlüsseln und Ticket wie bei pkarr. Das Ticket MUSS die
  gesuchte Peer-ID nennen. Das Paket darf 12 bis 996 Byte lang sein, aufgefüllt oder nicht.

**Nachrichten**: `ping` und `find_node` (BEP 5), `get` und `put` (BEP 44), über UDP und **nur über IPv4**, denn die
IPv6-Hälfte der Mainline-DHT ist ein eigenes Netz. In einem Eintrag dürfen IPv6-Adressen stehen. Ohne IPv4 bleibt der
Knoten dort `alone`.
- Jede Anfrage trägt `ro: 1` (BEP 43): Der Knoten antwortet nicht und gehört in keine Tabelle. Kommt doch eine Anfrage,
  verwirft er sie.
- `put` nennt zusätzlich `target` (das Ziel), das BEP 44 dort nicht hat: Die Bibliothek `mainline`, auf der viele Knoten
  laufen, verwirft es sonst ohne Antwort. Die anderen übergehen das Feld.
- **Eigene ID**: für jede Suche und jeden `ping` eine neue zufällige, für `put` die der Suche davor. Sonst wäre der
  Knoten an ihr über Netzwechsel hinweg wiederzuerkennen.
- Eine Antwort zählt nur von der gefragten IP und dem gefragten Port, mit derselben Transaktions-ID (4 zufällige Byte)
  und binnen 1,5 s. War die ID des Gefragten bekannt, muss er sie nennen.
- **Alles aus diesem Netz ist fremd**. Pakete über 1500 Byte werden verworfen. Beim Lesen von bencode gelten
  höchstens 8 Ebenen, Zahlen von höchstens 16 Ziffern bis ±(2^53 − 1), jede in ihrer einzigen Form, kein doppelter
  Schlüssel, nichts hinter dem Wert; die Reihenfolge der Schlüssel ist egal. Aus einer Antwort zählen höchstens 8 Knoten
  (`nodes`, je 26 Byte). Ein `token` gilt nur mit 1 bis 128 Byte; ein anderes wird übergangen, der Rest der Antwort
  zählt. Steht `v` darin, müssen `k` (32 Byte), `sig` (64) und `seq` (nicht negativ) dabei sein. Eine Antwort, die sonst
  davon abweicht, gilt als Fehler des Gefragten, ebenso `y` = `e`.
- Kontakte kommen nur mit eigener Antwort in die Tabelle (Regeln aus 2.2 mit IDs von 20 Byte), und gefragt werden nur
  Adressen aus dem Bereich `public`. Das prüft der Knoten vor jeder einzelnen Anfrage, woher die Adresse auch kommt.

**Suche**: wie in 2.4 mit einem Pfad, 3 offenen Anfragen und der Vielfalt je /24, aber mit höchstens 200 Anfragen
und 15 s, höchstens 4 zugleich, und zusammen gehen höchstens 20 Anfragen pro Sekunde hinaus. Weitere warten.
- **Einen Peer suchen**: `get` unter dem Ziel von heute, in der ersten Stunde des Tages zugleich unter dem von gestern.
  Wer einen ungültigen Eintrag liefert, gilt als ausgefallen. Es gilt der mit der höchsten `seq`. Der erste gültige
  genügt zum Wählen, jeder spätere kommt in den laufenden Wettlauf dazu (12.1).
- **Veröffentlichen**: erst `get` auf das eigene Ziel, dann `put` mit dem `token` jedes der bis zu 8 gefundenen Knoten.
  `seq` ist die Zeit, aber immer höher als jede eigene, die dabei auftaucht; so gewinnt der neue Eintrag auch nach
  einem Neustart mit falscher Uhr. Das geschieht nach dem Start, bei neuen Adressen und alle 60 min; mit dem
  Tageswechsel und den Wartezeiten nach einem Fehlschlag wie in 2.4. Knoten dort halten einen Eintrag etwa 2 h.
- **Nicht nachgesehen**: Anders als in 2.4 prüft der Knoten dazwischen nicht, ob sein Eintrag noch da ist. Die 8 Knoten
  gehören Fremden und fallen nicht gemeinsam aus, sie halten ihn doppelt so lange, wie er bis zum nächsten Mal
  braucht, und jedes Veröffentlichen beginnt ohnehin mit der Suche danach.

**Startkontakte**: erst die aus `mainline.cache` (11.4), dann, wenn noch keine 8 geantwortet haben, die aus
`mainline.bootstrap`. Nur dafür stellt der Knoten DNS-Fragen, für alle Namen zugleich und mit einer Frist von 5 s; von den
Antworten nimmt er die IPv4-Adressen. Antwortet niemand, versucht er es nach 5, 10, 20 … s, dann alle
10 min wieder. Bleibt eine ganze Suche ohne jede Antwort, leert er seine Tabelle und beginnt von vorn. War 60 min lang keine
Suche, sucht er ein zufälliges Ziel, damit die Kontakte frisch bleiben.

**Nur auf diesem Rechner**: Lauscht der Knoten nur auf Loopback, geschieht das auch hier; alle Adressen aus `listen`
zählen, auch die mit WebSocket. Dann stellt er keine DNS-Fragen, fragt nur Loopback-Adressen, auch wenn `bootstrap`,
`mainline.cache` oder eine Antwort andere nennt, und veröffentlicht alles aus `announce`.

**Zustand** in `admin.status` (Anhang C, `mainline-status`): `starting`, `ready` und `alone` wie in 2.4; `published`
ist die Zahl der Knoten, die den letzten Eintrag genommen haben, `too-large` sagt, dass die eigenen Adressen in keinen
passen. Ist UDP nach außen gesperrt, steht dort `alone`, alles andere läuft weiter.

### 2.6 Den `appKey` erneuern (seit 0.154)

Der `appKey` ist für alle Knoten eines Netzes gleich: Wer ihn hat, findet die Knoten (2) und kommt durch den
Handshake (4). Geht jemand oder verliert er sein Gerät, bekommt das Netz einen neuen. Aufrufen darf der Gegangene
schon vorher nichts mehr, sobald sein Token widerrufen ist (8.8); mit dem neuen `appKey` findet er die Knoten auch
nicht mehr und sieht nicht mehr, wann sie laufen.

Eine **Erneuerung** ist ein signierter Zettel. Er nennt die Schlüssel des Netzes nur mit ihrer ID und sagt, ab
wann welcher gilt und wer ausgeschlossen ist. Die Schlüssel selbst stehen nie darin, sie reisen daneben.

```
key-id = BLAKE2s-256(key = "alligator/2 key id", UTF-8(appKey))[0..16]
who    = BLAKE2s-256(key = "alligator/2 out", peer-id oder root-id)[0..16]

payload = [signer, at, [+ [key-id, seq, from]], [* [who, at, how: 0..2]]]     (Anhang C)
```

- **`signer`** ist eine Root-ID oder eine Peer-ID. Signiert wird wie ein Widerruf (8.8), mit
  `external_aad = "alligator/2 renew"`: ein Root des Profils `pq` mit beiden Signaturen (`COSE_Sign`), alle anderen,
  auch ein Peer des Profils `pq`, mit Ed25519 (`COSE_Sign1`). Geht ein Token mit (unten), gehört es zur Signatur:
  `external_aad = "alligator/2 renew" ‖ CBOR(token-bundle)`. Sonst könnte es unterwegs jemand durch ein eingeschränktes ersetzen, und
  die Erneuerung gälte dort nicht mehr.
- **`at`** ist die Zeit der Signatur (Unix-Zeit in ms), aber höher als jede, die der Signierende schon kennt, auch die
  der Ausschlüsse aus weggefallenen Zetteln (unten).
- **Schlüssel**: 1 bis 16, der neueste zuerst (nach `seq`, dann nach `key-id`), keiner doppelt. `seq` ist die Zeit, zu der
  der Schlüssel entstand, `from` die, ab der er gilt: `seq ≤ at` und `seq ≤ from ≤ seq + 30 Tage`. Der erste
  Schlüssel eines Netzes hat für beide 0.
- **Ausgeschlossene**: höchstens 1000, aufsteigend nach `who`, keiner doppelt, je mit der Zeit (`≤ at`). `how` ist 0
  für wieder zugelassen, 1 für ausgeschlossen und nur abgeschrieben, 2 für ausgeschlossen, und der Signierende hat es selbst einmal
  gesagt (seit 0.156). Dort steht nur ein Hash: Wer die Peer-ID nicht schon kennt, erfährt
  nicht, wer gegangen ist.
- Der Zettel MUSS deterministisch codiert sein, auch außen. Alles andere ist ungültig. Weiter gibt ihn ein Knoten als
  `[note, token / null, root-pq-key / null]`, damit ihn der Empfänger allein prüfen kann: mit dem Token, das dem
  Signierenden das Recht gibt, und dem ML-DSA-Schlüssel eines Roots des Profils `pq` (8.11). Ein Token bei so einem Root
  oder ein ML-DSA-Schlüssel bei jedem anderen ist ungültig: Das prüft niemand, und der Knoten gäbe es ungeprüft weiter.

**Einen Schlüssel erneuern** heißt: 16 zufällige Byte in base32 (11), `seq = at`, `from` 7 Tage später, nach einem Diebstahl
1 Stunde später. Dazu alle Schlüssel, die noch gelten, und alle, die ausgeschlossen sind. So sagt der neueste Zettel allein, welche Schlüssel
gelten und wer ausgeschlossen ist, auch wenn ein Knoten mehrere verpasst hat. Derselbe Stand lässt sich mit neuem `at` noch einmal signieren, z. B. bevor
das Token des Signierenden abläuft.
- **Eine Wiederzulassung** schreibt nur, wer sie selbst ausgesprochen hat, wieder in seine neuen (seit 0.156); alle anderen lassen sie weg.
  Eine Abschrift gälte länger als das Wort dessen, von dem sie stammt: Hätte ein Dieb sich im Voraus wieder zugelassen und ein ehrlicher Knoten das
  abgeschrieben, bliebe der Ausschluss danach ohne Wirkung.
- **Wer signiert**, lässt sich selbst wieder zu, falls ihn jemand ausgeschlossen hat.
- **Zu viele Schlüssel**: Die ältesten fallen weg, nie aber der, der gerade gilt: Wer nur diese Erneuerung bekommt, würde sonst sofort wechseln.
- **Zu viele Einträge** (seit 0.156): zuerst, was sich gerade ändert, dann die Ausschlüsse, zuletzt die eigenen Wiederzulassungen. Die Ausschlüsse gehen
  reihum: von jedem, auf dessen Wort welche da sind (unten), der erste, dann von jedem der zweite und so fort. Bei jedem stehen zuerst die eigenen Worte der
  Signierenden (`how` 2), dann die abgeschriebenen, beide die jüngsten zuerst. Sonst könnte ein Dieb mit 1000 erfundenen Ausschlüssen die der anderen verdrängen.
- **Zu viele auf einmal**: Mehr als 1000 Änderungen, die eigene Wiederzulassung mitgezählt, gehen nicht.
- **Eine falsche Uhr** (seit 0.164): Jeder Zettel ist später als alle, die der Ring kennt. Liegt der letzte mehr als 5 min in der Zukunft, nähme niemand den nächsten an.
  Dann erneuert der Knoten nicht und signiert auch nicht noch einmal, bis die Zeit erreicht ist; `admin.key.status` nennt sie (`future`, 11.1).

**Der Schlüsselring** eines Knotens ist der `appKey` aus seinen Einstellungen zusammen mit allen Erneuerungen, die er
angenommen hat. Er zählt sie zusammen: Für dieselbe `key-id` gilt das höchste Paar aus `seq` und `from`. Ausgeschlossen ist, wen jemand
ausgeschlossen und danach niemand wieder zugelassen hat; bei gleicher Zeit gilt der Ausschluss. Ein Eintrag zählt, solange er weniger als 365 Tage älter
ist als die neueste Erneuerung. Das Ergebnis hängt nicht davon ab, in welcher Reihenfolge sie kamen, solange niemand ausgeschlossen ist, der selbst signiert hat. Waren
zwei Teile eines Netzes getrennt und haben beide erneuert, gilt danach überall der neuere Schlüssel, und die
Ausschlüsse beider Seiten gelten zusammen. Zu einem Zeitpunkt:

- **aktiv** ist der neueste Schlüssel, dessen `from` erreicht ist. Mit ihm wählt der Knoten, gibt sich bekannt, sucht und
  lädt ein.
- **angenommen** wird im Handshake jeder Schlüssel, den er hat, auch schon der kommende, und ein abgelöster
  bis 90 Tage nach dem `from` des nächsten neueren. Danach scheitert er wie jeder falsche (4). Die 90 Tage zählen frühestens ab dem
  Moment, in dem der Knoten den neueren nach seiner eigenen Uhr bekommen hat (seit 0.164): Sonst nähme jemand mit falscher Uhr allen den alten auf einmal weg.

Ein genannter Schlüssel, den der Knoten nicht hat, löst bei ihm keinen anderen ab. Ein Schlüssel, den kein Zettel nennt, gilt nicht mehr, sobald es einen gibt.
Eine Ausnahme (seit 0.164): Fällt mit einem Zettel auch der aktive Schlüssel weg und nennt kein anderer einen, der schon gilt, bleibt der bisherige aktiv, bis es wieder
so einen gibt. Der Knoten fällt also nie auf einen Schlüssel zurück, der längst abgelöst ist und den sonst niemand mehr annimmt.

**Annehmen** in dieser Reihenfolge; der erste Fehler gilt:

| Ergebnis | wenn |
|---|---|
| `invalid` | Form oder Signatur falsch |
| `time` | `at` mehr als 5 min in der Zukunft (wie beim Adress-Record, 2) |
| `signer` | der Signierende darf hier nicht erneuern |
| `network` | der Knoten hat keinen der genannten Schlüssel: ein anderes Netz, auch wenn derselbe Root es verwaltet |
| `key` | der neueste genannte Schlüssel ist nicht dabei |
| `ok` | der Ring sagt danach etwas anderes als vorher, auch wenn nur etwas wegfiel |
| `known` | nichts Neues |

Von den mitgeschickten Schlüsseln zählt nur, wessen `key-id` im Zettel steht. Einen Zettel, der nichts sagt, was
neuere desselben Signierenden nicht auch sagen, lässt der Knoten weg. Was nur ein anderer wiederholt, bleibt: Der könnte
später ausgeschlossen werden. Er behält höchstens 16. Sind es mehr, gibt der einen ab, auf dessen Wort die meisten da sind: der Letzte, der sie weitergegeben hat (der erste im
`renewal-path`, unten), oder ohne Pfad der Signierende. Von dessen Zetteln trifft es wieder den Nächsten im Pfad mit den meisten und so fort bis zum Signierenden, dann zuerst einen,
der nur andere wiederholt, dann den ältesten. Sonst könnte ein Dieb mit 16 Erneuerungen die der anderen verdrängen. Nach Signierenden zu zählen genügt nicht: Wer Zettel
weitergeben darf, kann beliebig viele Signierende erfinden.

**Wessen Wort zählt** (seit 0.156): Wer ausgeschlossen ist, hat nichts mehr zu sagen, auch nicht im Nachhinein, gleich welche Zeit seine Zettel nennen. Sonst könnte
ein Dieb sich im Voraus wieder zulassen, mit einer Zeit bis zu 5 min in der Zukunft. Mit jedem neuen Zettel rechnet der Knoten nach:
1. Es zählen alle Zettel, die auf niemandem beruhen, den je einer ausgeschlossen hat. Ein Zettel beruht auf seinem Signierenden und auf denen in seinem `renewal-path` (unten).
2. Dazu alle, deren Ausgeschlossene ein Zettel, der schon zählt, später wieder zugelassen hat; das so lange, bis keiner mehr dazukommt. Zwei Diebe, die einander
   zulassen, zählen darum beide nicht.
3. Die anderen entfernt er, mit ihren Wiederzulassungen und den Schlüsseln, die sonst keiner nennt. Nur der neue bleibt in jedem Fall, damit der Ring nie leer ist.

Die Zettel des Knotens selbst (Peer-ID, eigener Root, Einladungs-Root) bzw. die der Roots ohne Bereich in seinen Einstellungen (8.12) zählen immer.

**Ein Ausschluss geht nie verloren** (seit 0.156), gleich wer ihn ausgesprochen hat und was aus dessen Zettel wird: Fällt ein Zettel weg, merkt sich der Knoten, wen
er ausgeschlossen hat, und auf wessen Wort (der Erste im `renewal-path`, sonst der Signierende), außer ein anderer Zettel auf dessen Wort sagt es noch. Für jeden sind es höchstens 1000: zuerst eigene Worte der Signierenden, dann die aus dem Zettel, der zuletzt
wegfiel, dann die jüngsten. Zusammen sind es höchstens 16 000; sind es mehr, darf jeder gleich viele behalten. Wer wenig gesagt hat, verliert also nichts. Die nächste
Erneuerung nennt sie wieder. Niemand kommt also dadurch zurück, dass ein anderer ausgeschlossen wird: weder wen dieser ausgeschlossen, noch wen er wieder zugelassen
hatte. Das gilt auch für Ausschlüsse, die ein Dieb ausgesprochen hat; sie gelten, bis jemand sie aufhebt. Im Zweifel ist jemand draußen, nicht drin. Nur
Ausschlüsse derer, deren Zettel immer zählen, merkt er sich nicht.

**Benutzen** (seit 0.155): Bis zum Wechsel kennen noch nicht alle den neuen Schlüssel, und auch danach manche noch nicht.
- **Handshake** (4): Der Responder probiert die Schlüssel, die er annimmt. In Nachricht 1 geht der `appKey` nur in `h`, nicht
  in den Schlüssel der AEAD. `es` ist für alle gleich, je weiterem Schlüssel rechnet er nur Hashes und prüft 48 Byte. Passt
  keiner, scheitert der Handshake wie immer.
- **Wählen**: mit dem aktiven. Schließt die Gegenseite, ohne zu antworten, kennt sie ihn vielleicht noch nicht: Dann versucht
  der Initiator bis zu 2 ältere, die er noch annimmt, zusammen in derselben Frist (4). Hole Punching (12.4) nimmt
  nur den aktiven; sonst bleibt die Verbindung am Relay.
- **Ausgeschlossene**: Nennt HELLO_I eine ausgeschlossene Peer-ID, scheitert der Handshake wie bei einem falschen Schlüssel, auch
  mit dem richtigen und schon vor dem Wechsel. Der Knoten wählt sie auch nicht (`excluded`). Offene Verbindungen zu ihnen
  schließt er, sobald er vom Ausschluss erfährt.
- **Mit abgelöstem Schlüssel**: Kam eine Verbindung mit einem älteren als dem aktiven zustande, ist ihr Peer nie Gast
  eines Relays (12.3), und auch im offenen Modus gilt für ihn der geschlossene (8.10). Mit einem gültigen Token darf er,
  was er immer darf: So kommt ein Gerät zurück, das lange aus war. Es zählt, was der Knoten zu diesem Zeitpunkt weiß:
  Wer selbst noch keinen neueren kennt, behandelt niemanden so.
- **mDNS** (2): Ein Knoten antwortet unter dem aktiven, 5 min vor und nach dem Wechsel unter beiden, denn Uhren gehen verschieden.
  Er fragt nur mit dem aktiven.
- **pkarr** (2): Er veröffentlicht unter dem aktiven, ab 1 h vor dem Wechsel auch unter dem nächsten, und sofort, wenn einer
  dazukommt. Er sucht unter dem aktiven, und nur wenn dort nichts ist, unter bis zu 2 älteren, die er noch annimmt.
- **Eigene DHT** (2.1–2.4): `k_dht` und die Knoten-IDs hängen am Schlüssel, also hat jeder seine eigene Tabelle. Ab 1 h vor
  bis 5 min nach dem Wechsel nimmt der Knoten an beiden teil, auf demselben UDP-Port: Womit sich ein Paket öffnen
  lässt, dahin gehört es. In dieser Zeit sucht er weiter nur unter dem aktiven und nennt nur dessen Zustand.
  Die Kontakte der alten Tabelle sind die Startkontakte der neuen. Ein gezeigtes Token (`verify`) gilt für beide,
  `dht.cache` schreibt nur die des aktiven. Einträge unter dem alten laufen nach ihrer `ttl` aus.
- **Mainline-DHT** (2.5): Er veröffentlicht wie bei pkarr ab 1 h vor dem Wechsel unter beiden, danach nur noch unter dem neuen, und
  sucht nur unter dem aktiven. Der letzte alte Eintrag verschwindet nach etwa 2 h.
- **Wer den Wechsel verpasst hat**, findet in keiner der beiden DHTs mehr jemanden. Er erreicht die anderen nur über
  Adressen, die er kennt, oder sie ihn über pkarr.
- **Einladungen** (2) nennen den aktiven. Wer eine annimmt, erkennt jeden, den er selbst annimmt, als sein Netz.

**Die Datei `renewals.key`** liegt neben `node.json` und ist nur für den Benutzer des Knotens lesbar, denn darin stehen
die Schlüssel (unter Unix `0600`; unter Windows gelten die Rechte des Ordners). Inhalt `[2, key-id des appKey aus den Einstellungen, Erneuerungen mit ihrem renewal-path, Schlüssel und seit wann der Knoten sie hat, Ausschlüsse aus weggefallenen, der bisherige aktive Schlüssel oder null]` (Anhang C, so seit 0.164), geschrieben über eine
temporäre Datei mit eigenem Namen und Umbenennen, denn Knoten, Befehl und App können gleichzeitig schreiben. Der `appKey` in den Einstellungen bleibt, wie er ist. Fehlt sie, gab es keine
Erneuerung. Ist sie kaputt, startet der Knoten nicht: Sonst gäbe er sich wieder unter einem Schlüssel bekannt, den auch
Ausgeschlossene haben. Eine Kopie von einem anderen Knoten hilft nur, wenn dieser mit demselben `appKey` angefangen hat oder eine Erneuerung darin ihn nennt. Hat jemand den `appKey` in den Einstellungen von Hand gegen einen getauscht, den keine
Erneuerung nennt, ist das ein anderes Netz, und nichts in der Datei zählt.

Ein laufender Knoten (seit 0.155) sieht alle 10 s nach, ob dort eine andere Datei liegt, und übernimmt daraus, was er noch nicht
kennt; wer sie schreiben darf, dem glaubt er wie beim Start. Schließen Datei und Knoten einander aus, gilt die Datei: Er geht von ihr aus und nimmt dazu, was er selbst weiß, nur keinen Ausschluss derer, auf denen die Zettel der Datei beruhen. So genügt es, eine neue neben `node.json` zu legen, ohne Neustart.
Fehlt darin etwas, was er schon weiß, schreibt er sie neu, aber nie, ohne eine geänderte vorher gelesen zu haben. Eine kaputte übergeht er und läuft mit dem weiter, was er hat;
er ersetzt sie erst, wenn sie beim nächsten Nachsehen noch dieselbe ist, denn vielleicht kopiert sie gerade jemand. Eine gelöschte schreibt er wieder, wenn er Erneuerungen
kennt (seit 0.164): Ohne sie finge er beim nächsten Start mit dem ersten Schlüssel an. Kann er
die Datei gerade nicht lesen oder schreiben (z. B. weil sie unter Windows ein anderes Programm offen hat), versucht er es dann wieder. Bis
dahin bleibt Neues im Speicher, bei einem Secret in Kubernetes für immer.

**Übergabe** (seit 0.156): Erneuerungen gehen über bestehende Verbindungen von Knoten zu Knoten, mit einem Aufruf für beide
Richtungen: `node.key.sync` (ID 94, kind 3).

```
renewal-id = BLAKE2s-256(key = "alligator/2 renewal id", note)[0..16]

A                                                B
│── CALL node.key.sync [[* renewal-id]] ────────▶│   was A hat; haben beide dasselbe: Ergebnis null, fertig
│◀── [* renewal-id] ─────────────────────────────│   was B davon nicht kennt
│── [renewal-entry, [* appKey], path] … ────────▶│   nur, wenn B die Schlüssel haben darf; dann Ende der Eingabe
│◀── [renewal-entry, [* appKey], path] … ────────│   was A nicht genannt hat, oder ERROR 403
```

- **Wer fragt**: Wer eine Verbindung gewählt hat, sobald eine der beiden Seiten eine Erneuerung hat (Bit 5 im HELLO, 4). Erfährt ein Knoten
  etwas Neues, fragt er sofort alle verbundenen Peers, außer dem, von dem er es hat. Er fragt nur, wer Bit 4 setzt. Wer gewählt
  wurde und seine erste Erneuerung erst nach seinem HELLO bekommen hat, fragt mit der ersten Nachricht des anderen selbst (seit 0.165):
  Der weiß nichts davon. In einem Netz,
  das nie erneuert hat, geht dafür nichts über die Leitung.
- **Wer die Schlüssel bekommt**, entscheidet jede Seite für sich und in diesem Moment. Nie, wer ausgeschlossen oder als
  verloren gemeldet ist (2). Sonst nur:
  - wer ein Token gezeigt hat, das **jetzt** gilt, gleich wofür. Dass er zugelassen ist (8.10), genügt nicht: Das ist
    er auch mit einem Token, dessen Prüfungen gerade nicht erfüllt sind. Gilt das Token nur für bestimmte Methoden, MUSS der Knoten
    eine davon anbieten. Ein Zwischenspeicher für Entscheidungen (8.5) zählt hier nicht. Das können viele Fragen auf einmal
    sein: Zusammen dürfen zu lange Prüfungen darin nicht länger dauern als in einem Fenster von 9.2, und jedes Token des Peers bekommt
    denselben Teil davon (seit 0.164). So hält ein langsames Token weder den Knoten auf, noch verdeckt es ein gutes;
  - eigene Geräte und einladende Knoten mit ihren Geräten (2). Lässt sich die Liste der eigenen Geräte nicht lesen (`invites/devices`, 11.4), könnte
    jeder ein verlorenes sein: Dann bekommt sie niemand. Ist der einladende Knoten ausgeschlossen, sind auch seine anderen Geräte Fremde (seit 0.164): Gemeint ist die
    Person, nicht das eine Gerät. Hat ihn aber eines dieser Geräte oder der Root seiner Einladungen selbst ausgeschlossen, ist er nur ein verlorenes Gerät, und die anderen zählen weiter;
  - wen die eigene `node.json` nennt: in `peers`, `connect.keep` oder als Relay in `relay.use`. So gibt ein Client den Schlüssel
    seinem Server, der ihm kein Token zeigt.

  Im Zweifel bekommt er ihn nicht.
- **Wessen Erneuerung gilt** (Ergebnis `signer` oben): Wer ausgeschlossen oder als verloren gemeldet ist, darf nicht erneuern, gleich
  welche Zeit sein Zettel nennt, außer es ist ein Root ohne Bereich aus den eigenen Einstellungen. Sonst hängt es davon ab, ob der Knoten außer dem eigenen Schlüssel einen Root ohne Bereich (8.12) hat:
  - **Mit so einem Root**, z. B. ein Service: nur dieser Root, oder ein Peer mit einem Token davon, das ihm jetzt das Recht `node.key.renew`
    gibt. Eine Methode dieses Namens gibt es nicht. `right_prefix("node.")` und `right_prefix("")` enthalten es.
  - **Ohne**, z. B. der Knoten einer Person: er selbst und seine eigenen Geräte, mit Peer-ID, eigenem Root oder dem Root ihrer Einladungen.
    Dazu der Knoten, **durch den er ins Netz kam** (unten), und dessen Geräte, ebenso mit dem Root der Einladung, solange er nicht ausgeschlossen ist (wie oben). Es genügt auch, wenn
    einer von ihnen die Erneuerung übergibt: Dann hat er sie selbst geprüft, und sie gilt auf sein Wort hin (nächster Punkt). Schließt sie aber den Knoten selbst oder eines seiner
    Geräte aus, die nicht verloren sind, gilt sie nur mit der Unterschrift von ihm oder einem seiner Geräte: Kein anderer nimmt jemandem die eigenen Geräte.
    Hat ein Knoten weder Root noch Einladung, nimmt er nichts an; dort hilft nur die Datei.
- **Auf wessen Wort** (`renewal-path`): Kennt der Knoten den Signierenden nicht selbst, hält er fest, wer ihm die Erneuerung übergeben hat, als Hash wie `who`, und
  dahinter, was dieser schon als `path` mitgeschickt hat. So gibt er sie weiter. Wird einer davon ausgeschlossen, fällt sie weg (oben), auch bei Knoten, die den Dieb
  nie gesehen haben, sondern sie von einem ehrlichen bekamen. Steht darin schon ein Ausgeschlossener oder Verlorener oder wären es mehr als 16, nimmt er sie nicht an (`signer`).
  Kennt er den Signierenden selbst, ist der `path` leer, gleich was mitkam.
- **Was ein Knoten nennt und übergibt**: alles, was er behält. Nur was andere ablehnen würden, weil der Signierende inzwischen nicht mehr zählt (z. B. ist sein Token abgelaufen), lässt er
  weg, wenn der Rest dieselben Schlüssel und Ausschlüsse nennt. Lief das Token dessen ab, der jemanden wieder zugelassen hat, erfährt ein Knoten, der erst danach davon hört,
  also nur vom Ausschluss. Der Root des Netzes (`alligator network renew`, 11.1) hat kein Token, das abläuft.
- **Durch wen ein Knoten ins Netz kam**: durch den ersten, dessen Einladung er angenommen hat, solange er selbst noch kein eigenes Gerät hat und
  noch niemand eine Einladung von ihm eingelöst hat. Er merkt es sich in `held/<token-ref>.from` (Zeile `key`, 11.4) und in `renewals.todo`,
  ob er **Gast** ist: Das ist er, wenn die Einladung nicht für ein eigenes Gerät war oder Bit 3 (`guest`, 2) gesetzt ist. Wer das Netz
  gegründet hat, ist nie Gast und folgt niemandem, auch wenn er später Einladungen seiner Gäste annimmt. Sonst könnten zwei Knoten, die
  sich gegenseitig einladen, einander die Geräte nehmen.
  Seit 0.163 (PLANUNG GS84) schreibt er beides auf. `founder` in `renewals.todo`: sobald jemand eine Einladung von ihm einlöst oder er ein eigenes Gerät hat.
  Die Datensätze, an denen man es sähe, gehen mit Widerruf, Löschung und Ablauf. Ein Gast bleibt Gast, und wer `founder` ist, wird nie Gast.
  Die Zeile `guest` in `.from`: Er kam durch diese Einladung als Gast ins Netz.
  Beim Start und vor dem Annehmen liest er aus seinen Tokens, was noch nicht feststeht: Mit `guest`, oder mit `key` von einem Knoten, der kein eigenes Gerät ist, ist er Gast.
  Sonst ist er `founder`, wenn er eigene Geräte hat, eine Einladung angenommen hat oder jemand bei ihm eingelöst hat. Danach hat jedes `.from` einer Einladung die Zeile `settled`.
  Ein Token, das nur an einen Knoten gebunden ist (`.from` ohne `.root`, 11.4), ist keine Einladung und sagt dazu nichts.
  Nur in einem Ordner von vor 0.156 rät er, also ohne `renewals.todo` und ohne ein `.from` mit `key` oder `settled`: Er kam durch den ersten ins Netz, dessen Einladung er angenommen hat
  und der weder eigenes Gerät ist noch bei ihm eingelöst hat, wenn davor noch niemand bei ihm eingelöst hatte. Nimmt er zwei Einladungen gleichzeitig an, zählt nur die, die zuerst fertig ist.
  Lässt sich die Liste der eigenen Geräte nicht lesen, nimmt er keine an (`500`).
  Gleich nach dem Annehmen fragt er auf dieser Verbindung.
- **Ist der Einladende weg** (seit 0.166, PLANUNG NS5): Wer ausgeschlossen ist, nimmt seine Gäste nicht mit. Von selbst glauben sie es aber niemandem: Sonst könnte jeder
  einem Gast sagen, sein Einladender sei weg, und sich an dessen Stelle setzen. Ein Knoten folgt darum in zwei Fällen einem neuen Einladenden statt dem bisherigen:
  1. Der bisherige zählt nicht mehr: Das Token, durch das er ihm folgt, ist abgelaufen, oder der Knoten weiß selbst, dass er ausgeschlossen ist (und nicht nur ein verlorenes
     Gerät). Dann gilt die nächste Einladung, die der Knoten annimmt, wie die erste.
  2. Der Mensch sagt es beim Annehmen: `follow` in `admin.invites.accept` (11.1), `alligator invite accept … --follow`. Das ist der Weg für einen Gast, der vom
     Ausschluss nichts erfährt. Wer `founder` ist, folgt auch so niemandem: `ERROR 400` `this node renews the network key itself, it follows nobody`.

  Danach folgt er nur noch dem neuen und dessen Geräten: Bei den Tokens der anderen fallen in `.from` die Zeilen `key` und `guest` weg; die Tokens selbst bleiben. In beiden Fällen
  kann ihm der gültige Schlüssel schon fehlen. Nennt die Einladung in `net` einen, den er nicht kennt, wählt er A trotzdem: Der Handshake gelingt mit dem Schlüssel, den er hat, solange A diesen
  noch annimmt (90 Tage nach dem Wechsel), und den neuen bekommt er gleich danach. Gelingt es nicht, sagt er `ERROR 400` `invitation for another network` wie sonst.
- **Ohne Zulassung**: Ein Server hat seinem Client oft kein Token zu zeigen. Darum darf ein Peer, den der Knoten selbst gewählt hat,
  `node.key.sync` aufrufen, ohne zugelassen zu sein (8.10). Alle anderen erst danach, wie bei `node.nat.*` ohne eigenes Recht.
- **Aufrufer ohne Knoten**, z. B. der Befehl mit einem Ziel über das Netz (11.1): Setzt das Ziel Bit 4 und 5, KANN er ebenso fragen. Er nennt,
  was er kennt, gibt nichts und glaubt dem Ziel, was es übergibt. Darum benutzt er diese Schlüssel nur für dieses Ziel. Eine Webseite
  bekommt den `appKey` mit der Seite: Ihr Server gibt den heraus, der gerade gilt.
- **Prüfen**: Ein Item mit falscher Form, falscher Signatur oder mehr Items als verlangt beenden den Aufruf mit `ERROR 400`; was davor kam,
  bleibt. Was der Empfänger aus einem anderen Grund nicht annimmt, übergeht er. Er gibt nur weiter, was er selbst angenommen hat.
- **Grenzen** (9.2): 16 IDs, 30 s je Aufruf, 10 Aufrufe je Verbindung und Minute. Gelingt ein Vergleich nicht, versucht es der Knoten nach
  10 min wieder, solange die Verbindung besteht; nach `403`, oder wenn er selbst nichts geben durfte, nach 1 h. Ebenso fragt er noch einmal, wenn er
  eine Erneuerung mit `time` (nach 10 min) oder `signer` (nach 1 h) nicht angenommen hat: Eine der Uhren geht falsch, oder er kennt den Signierenden noch nicht. Hat er inzwischen etwas Neues erfahren, sofort.

**Von selbst erneuern** (seit 0.156). Ob ein Knoten das tut, ist seine Rolle:

| Rolle | wer | erneuert |
|---|---|---|
| `leads` | mit einem Root ohne Bereich: wer ein Token davon hat, das ihm `node.key.renew` gibt. Sonst: wer mit `invite` läuft und kein Gast ist | ja, signiert mit der Peer-ID und diesem Token bzw. mit dem Einladungs-Root |
| `right` | mit so einem Root, aber ohne so ein Token | nein |
| `follows` | Gast | nein, das tut der Knoten, durch den er ins Netz kam |
| `alone` | ohne `invite` | nein, niemand würde ihm folgen |

- **Verlorenes Gerät** (2): Wo es gemeldet wird, erneuert der Knoten sofort und schließt Peer-ID und Einladungs-Root des Geräts aus; der neue
  Schlüssel gilt nach 1 Stunde. Die anderen eigenen Geräte warten, ob sie davon hören, und tun es sonst selbst, nach einem zufälligen Teil von 10 min.
  Lässt später jemand das Gerät wieder zu, der vom Verlust nichts wusste, schließt der Knoten es noch einmal aus. Kann er die Liste seiner Geräte nicht lesen (`invites/devices`, 11.4),
  erneuert er nicht, sondern holt es nach, sobald es wieder geht.
- **Ein Ausschluss nennt ein Gerät, keine Person.** Die Antwort von `admin.key.renew` nennt darum in `also`, welche anderen Geräte desselben Besitzers der Knoten aus
  seinen Einladungen kennt und die noch nicht ausgeschlossen sind (seit 0.164). Die App fragt, ob sie auch gehen sollen.
- **Von Hand** mit `admin.key.renew` (11.1). Mit `later` höchstens ein neuer Schlüssel in 7 Tagen: Kommt der Ausschluss früher, wartet er in `renewals.todo`,
  und der Knoten erneuert danach einmal für alle, die warten (dazu ein zufälliger Teil von 1 h). Wer inzwischen eine Einladung eingelöst hat, die es erst seitdem gibt
  (seit 0.163; eine ältere kannte er vielleicht schon, und sie wird geschlossen, 2), oder schon ausgeschlossen ist, wartet nicht mehr. Scheitert die Erneuerung, wartet auch niemand:
  Der Aufrufer hat einen Fehler gehört.
- **Reihenfolge beim Schreiben** (seit 0.164): zuerst `renewals.key`, dann `renewals.todo`. Steht dort jemand als ausgeschlossen, von dem der Ring nichts weiß, z. B. weil
  `renewals.key` fehlt, wartet er wieder; am letzten seiner 365 Tage nicht mehr.
- **Nicht zu oft**: Sind mehr als 14 neue Schlüssel noch nicht an der Reihe, lehnt der Knoten `admin.key.renew` ab (`429`): In einer Erneuerung ist nicht für
  mehr Platz. Mit `later` wartet ein Ausschluss stattdessen in `renewals.todo`. Wer sofort auszuschließen ist, und was der Knoten von selbst tut, wartet darauf nie. Sonst könnte ein Dieb mit vielen Erneuerungen aufhalten, dass er ausgeschlossen wird.
- **Widerruf ist kein Ausschluss**: Verliert ein Peer ein Token, kann er bei einem anderen Knoten noch eines haben. Ausgeschlossen wird nur ausdrücklich
  oder mit einem verlorenen Gerät. Wer ausgeschlossen ist, kommt nicht über eine Einladung zurück, die er kennt (seit 0.163, 2).
- **Zwei zugleich**: Kennt eine Erneuerung, die den neuesten Schlüssel nennt, einen gültigen Ausschluss des Rings nicht, hat der Ausgeschlossene diesen
  Schlüssel vielleicht bekommen. Dann erneuert ein Knoten noch einmal, nach einem zufälligen Teil von 1 h, bei einem Schlüssel nach Diebstahl von 10 min. Hört er
  vorher von einer, die alles nennt, lässt er es. In einer vollen (1000 Einträge) fehlt immer etwas: Dort ist es nur ein Grund, wenn eine neue Erneuerung den Ausschluss
  nennen würde und der Signierende ihn nicht kannte: Keine im Ring nennt ihn, oder eine, deren eigenen neuesten Schlüssel die volle nicht nennt.
- **Eigene Geräte kommen zurück**: Mit jeder Erneuerung lässt der Knoten sich und seine Geräte, die nicht verloren sind, wieder zu, falls jemand sie ausgeschlossen
  hat, z. B. ein Dieb mit einem der Geräte. Wen jemand mit `back` ausdrücklich nennt, den lässt er immer zu, auch wenn nur andere von einem Ausschluss wissen.
- **Selbst ausgeschlossen**: In einem Netz mit einem Root ohne Bereich zählt dann nichts mehr, was der Knoten signiert. Er erneuert nicht von selbst und lehnt `admin.key.renew` ab
  (`400`): Ein anderer oder der Root muss ihn wieder zulassen.
- **Noch einmal signieren**: Der Knoten sieht 7 Tage voraus. Zählt dann kein Zettel mehr, der alles nennt, z. B. weil das Token des Signierenden abläuft oder er selbst ausgeschlossen
  ist, signiert ein Knoten mit der Rolle `leads` denselben Stand mit neuem `at`, außer es fehlt noch ein Ausschluss: Dann erneuert er ohnehin. Der zufällige Teil ist hier bis zu 1 Tag. So kann auch ein Knoten, der lange weg war, den Zettel prüfen.
- Der Knoten sieht mit der Datei nach (alle 10 s), ob etwas davon ansteht. Eine Erneuerung aus eigenem Antrieb gibt es sonst nicht, auch keine festen Abstände.

Was das nicht verhindert: Wer den neuen Schlüssel hat, kann ihn weitergeben. Und wer ein Gerät stiehlt, kann damit alles, was sein Besitzer
konnte, auch die anderen Geräte ausschließen, bis der Verlust gemeldet ist. Danach zählt dieses Gerät nirgends mehr, wo die Meldung angekommen ist.
Hat der Dieb aber bei einem Knoten zuerst alle anderen Geräte des Besitzers ausgeschlossen, zählt deren Meldung dort nicht. Bei eigenen Geräten hilft es, den Verlust auf jedem selbst zu melden.
Ein Gast, bei dem der Dieb zuerst war, muss neu anfangen: ohne seine alte `renewals.key`, mit einer neuen Einladung.

## 3. Transport-Framing

- **Byte-Streams** (TCP, Unix-Socket, Named Pipe, QUIC-Stream): jede Noise-Nachricht
  wird mit einer 2-Byte-Länge (uint16, big endian) versehen. Max. 65535 Byte.
- **Nachrichten-Transporte** (WebSocket, WebTransport mit Message-Framing):
  eine Noise-Nachricht pro Transport-Nachricht, ohne Längenpräfix.

### 3.1 WebSocket

Seit 0.87 (PLANUNG, Abschnitt „WebSocket-Transport“, WS1–WS21). WebSocket (RFC 6455) ist
der Transport für Browser und für Netze, die nur HTTP(S) durchlassen. Handshake (4),
HELLO, Frames, Zulassung und Grenzen sind dieselben wie über TCP; Knoten lauschen und
wählen, Browser wählen nur.

- **TLS nur, wo nötig**: Noise schützt Vertraulichkeit, Integrität und Identität allein;
  `/ws` hat kein TLS (die Maskierung ist keine Verschlüsselung). `/tls/ws` legt TLS um
  Noise und ist für diese Fälle: Browser auf `https://`-Seiten (Mixed Content; Ziele auf
  Loopback gehen auch mit `/ws`), Netze, die nur TLS auf Port 443 durchlassen,
  TLS-prüfende Proxys und Tarnung (5.3). Noise bleibt auch dort, weil TLS nur einen
  DNS-Namen beweist, nicht die Peer-ID, und oft schon am Reverse Proxy endet. Ein Knoten
  SOLL `/tls/ws` hinter einem Reverse Proxy anbieten, der TLS beendet und `/ws` an ihn
  weiterreicht.
- **URL**: `ws://` bzw. `wss://`, Host aus `ip4`, `ip6` (in eckigen Klammern) oder `dns*`,
  Port immer ausgeschrieben, Pfad `/` gefolgt von `http-path` (2), ohne `http-path` `/`.
- **Upgrade** (Server): genau eine Anfrage je TCP-Verbindung: `GET`, `HTTP/1.1`, `Host`,
  `Upgrade: websocket`, `Connection` mit `upgrade`, `Sec-WebSocket-Version: 13`,
  `Sec-WebSocket-Key` (16 Byte in Base64), kein Body; Kopf höchstens 8 KB und 64 Zeilen.
  Antwort `101` mit `Sec-WebSocket-Accept`. Sonst eine kurze Antwort ohne Hinweis auf
  Alligator, dann schließen: falscher Pfad oder kein Upgrade `404`, abgelehnter Origin
  `403`, sonst `400`. Nach der Antwort SOLL der Server noch bis zu 1 s lesen und
  verwerfen, bevor er schließt (sonst wird das Schließen bei ungelesenen Bytes zum Reset
  und die Antwort geht verloren; seit 0.89). Kein Keep-Alive, kein Pipelining. Ein Listener mit `http-path`
  nimmt nur diesen Pfad an, ohne `http-path` jeden (Proxys schreiben Pfade oft um).
- **Keine Erweiterungen, kein Subprotokoll**: Der Client bietet weder
  `Sec-WebSocket-Extensions` noch `Sec-WebSocket-Protocol` an; der Server wählt keins und
  ignoriert angebotene. Kompression bringt auf Chiffrat nichts und änderte Größen (5.3).
- **Rahmung**: eine Noise-Nachricht (auch des Handshakes) je Binärnachricht (Opcode 2),
  1–65535 Byte, ohne Längenpräfix; gesendet in einem Frame mit FIN. Empfangen werden auch
  geteilte Nachrichten (Fortsetzungs-Frames, dazwischen Kontroll-Frames) bis 65535 Byte.
  Frames vom Client sind mit einem zufälligen Schlüssel je Frame maskiert, Frames vom
  Server nicht. Verbindungsfehler (5.1): Textnachricht, leere oder zu große Nachricht,
  gesetzte reservierte Bits, unbekannter Opcode, unmaskierter Frame zum Server,
  maskierter Frame zum Client.
- **Origin**: Anfragen ohne `Origin` (native Clients) nimmt der Server immer an, Anfragen
  mit `Origin` nur, wenn er in `ws.origins` steht (11.4; Schema, Host und Port genau) oder
  dort `"*"` steht, sonst `403`. Der Origin ist kein Zugangsschutz (es gibt keine Cookies,
  Noise und Tokens entscheiden); er hält fremde Webseiten davon ab, die Browser ihrer
  Besucher auf einen Knoten zu lenken.
- **Zeiten und Grenzen**: Das Upgrade zählt in die Dauer des Handshakes ab der
  TCP-Annahme und in die Grenzen aus 9.2. Ein gescheiterter Handshake endet wie über TCP
  (4): still schließen nach 0–1 s, ohne Close-Frame.
- **Lebendigkeit** (4, Ebene 1): TCP-Keepalive wie bei TCP, wo die Implementierung den
  Socket hält, und WebSocket-Ping: Nach 30 s ohne empfangene Bytes sendet eine Seite einen
  leeren Ping; kommt in weiteren 30 s nichts, schließt sie. Pings werden mit Pong
  beantwortet (Nutzlast zurück, höchstens 125 Byte); mehr als 10 Pings pro Sekunde sind
  ein Verbindungsfehler. Der Ping reicht durch Reverse Proxys und hält deren
  Leerlauf-Frist offen. Browser können keinen Ping senden; sie beantworten die des
  Knotens und verlassen sich für eigene Aufrufe auf `$ping` (Ebene 3). 0 Byte im
  Protokoll.
- **Schließen** (6.6): Senderichtung schließen = Close-Frame mit Code 1000 senden; danach
  nur noch empfangen, bis der Close-Frame der Gegenseite kommt (Frist wie in 6.6), dann
  TCP schließen. Ein empfangener Close-Frame wird mit Close beantwortet. Hartes Schließen
  und Fehler: TCP ohne Close-Frame schließen.
- **Gegendruck** (6.5): Native Implementierungen lesen wie bei TCP nur wenige Nachrichten
  voraus. Browser können das Lesen nicht anhalten; dort begrenzen allein die Credits die
  Menge, und beim Senden wartet der Browser, solange `bufferedAmount` über 256 KB liegt.
- **Hinter Proxys**: Kommt die TCP-Verbindung von einer Adresse aus `ws.trustedProxies`
  (11.4), gilt der letzte Eintrag aus `Forwarded: for=` bzw. `X-Forwarded-For` als IP des
  Clients (Grenzen 9.2, Audit-Log 9.3, `admin.peers`); sonst werden beide Köpfe ignoriert.
  Ein Proxy setzt meist nur einen der beiden und reicht den anderen so weiter, wie ihn der Client geschrieben hat. Sind
  beide da, gelten sie darum nur, wenn sie dieselbe Adresse nennen (seit 0.171). Sonst, oder wenn dort keine IP
  steht, zählt die Adresse des Proxys. Wer einen Proxy betreibt, SOLL den Kopf löschen lassen, den dieser nicht setzt.
  Der Port des Clients ist dann unbekannt: `address` in `admin.peers` ist nur die IP (seit
  0.91).
  Solche Verbindungen zählen erst ab dem Kopf in die Grenzen aus 9.2, alle anderen ab der
  TCP-Annahme (seit 0.89).
  `node.nat.observed` antwortet dann `null` (12.2).
- **TLS beim Wählen**: Native Clients prüfen das Zertifikat gegen den
  Zertifikatsspeicher des Systems (damit gelten auch Firmen-CAs), Name aus `dns*`, ALPN
  `http/1.1`; die Prüfung lässt sich nicht abschalten (ohne echtes Zertifikat gilt
  `/ws`). **TLS beim Lauschen** (KANN, `ws.tls` in 11.4): mindestens TLS 1.2, ALPN nur
  `http/1.1`; Zertifikat und Schlüssel werden nach einer Änderung der Dateien ohne
  Neustart neu geladen, geprüft vor jedem TLS-Handshake; ein Paar, das sich (noch) nicht
  laden lässt, etwa weil erst eine der beiden Dateien geschrieben ist, lässt das alte
  gelten (seit 0.91). Eine Änderung ist ein geänderter Inhalt, nicht eine geänderte
  Änderungszeit: Kopien behalten die Zeit ihrer Quelle, und die Zeit hat grobe Schritte.
- **Proxy beim Wählen** (KANN): Native Clients wählen über einen HTTP-Proxy mit
  `CONNECT host:port`, für alle TCP- und WebSocket-Formen; welcher Proxy, sagt `proxy`
  (11.4). Genauer (seit 0.92):
  - Bei `proxy: null` gilt `HTTPS_PROXY` für TCP und `/tls/ws`, `HTTP_PROXY` für `/ws`,
    jeweils auch klein geschrieben (groß geht vor). Der Wert ist `http://host[:port]` oder
    `host[:port]`, ohne Port 80; alles andere (`https://`, Benutzer, Pfad) gilt als kein
    Proxy.
  - `NO_PROXY` (auch klein): Einträge durch Komma oder Leerzeichen getrennt; `*` nimmt
    alles aus, sonst eine IP, ein Präfix `a.b.c.d/n` bzw. `ip6/n` oder ein Name
    (`example.com` auch mit seinen Unternamen, `.example.com` nur diese), jeweils
    wahlweise mit `:port`; Groß- und Kleinschreibung zählt nicht.
  - Loopback (`localhost`, `*.localhost`, 127.0.0.0/8, `::1`) geht nie über einen Proxy.
  - Der Client sendet `CONNECT host:port HTTP/1.1` mit `Host` gleich dem Ziel; der Host
    steht wie in der Adresse, ein Name wird nicht selbst aufgelöst. Eine Antwort 2xx
    öffnet den Tunnel, darin folgen TLS, Upgrade und Noise wie direkt. Jede andere
    Antwort oder Bytes nach dem Kopf sind ein Fehler, der den Status nennt, ohne
    weiteres Warten; alles zählt in die 10 s des Handshakes.
  - Ohne Anmeldung am Proxy. Es gilt für die Verbindungen des Knotens (`node.dial`,
    Relay) und des Admin-Clients von Befehl und App (dort nur die Umgebung), nicht für
    Hole Punching und die Rückwahl (12.2).
  - Auch HTTP-Anfragen gehen über ihn (seit 0.183): die des Knotens an pkarr-Relays (2) nach
    `proxy`, die der App nach Updates (11.5) nach der Umgebung. Bei `http://` geht die Anfrage mit
    der ganzen URL in der ersten Zeile an den Proxy, denn einen Tunnel erlauben viele nur zu
    Port 443; dafür gilt `HTTP_PROXY`. Bei `https://` gilt `HTTPS_PROXY` mit `CONNECT` wie oben.
    Anfragen an den Router (12.2) gehen nie über einen Proxy.
- **Browser**: wählt nur `/ws` und `/tls/ws` (auch mit `alg-relay`), von einer
  `https://`-Seite `/ws` nur zu Loopback, und ist nur Initiator. Er hält nur seinen eigenen
  Peer-Schlüssel und Tokens, nie eine Root-Datei, einen Root-Schlüssel oder deren
  Passphrase; Tokens bekommt er von außen (Einladung, Backend der App, von Hand). Der Seed
  liegt standardmäßig nur im Speicher (Wegwerf-Identität); braucht eine App eine
  wiederkehrende Identität, liegt er in IndexedDB, verschlüsselt mit einem nicht
  exportierbaren AES-GCM-Schlüssel aus WebCrypto.
  - Schließen aus dem Browser (seit 0.93): Skripte können TCP nicht ohne Close-Frame
    schließen und nur die Codes 1000 und 3000–4999 senden. Bei Fehlern (Textnachricht,
    leere oder zu große Nachricht) schließt der Browser deshalb mit Close 1000 bzw. ohne
    Code; der Knoten behandelt jeden Close-Frame als Ende der Gegenseite.
  - Gegendruck beim Senden (seit 0.93): Liegt `bufferedAmount` über 256 KB, hält der
    Browser weitere Nachrichten zurück und gibt sie frei, sobald der Puffer abgebaut ist;
    das eigene Ende folgt den zurückgehaltenen Nachrichten. Die Menge begrenzen die
    Credits (6.5).
  - Auslieferung (seit 0.93): Die Bibliothek wird durch Entfernen der Typen zu `.js` (A.1);
    die Pakete `@noble/*` lädt die Seite über eine Import-Map.
- Nicht unterstützt: WebSocket über HTTP/2 (RFC 8441) und HTTP/3 (RFC 9220).

### 3.2 QUIC

Seit 0.159 (PLANUNG, Abschnitt „QU4“). QUIC (RFC 9000, 9001, 9002) ist ein Transport über UDP: Geht ein Paket
verloren, warten nur die Streams, deren Daten darin lagen. Knoten in Go und Rust benutzen ihn seit 0.167: Sie
lauschen an jeder Adresse aus `listen`, die auf `/udp/<port>/quic-v1` endet (11.4), und wählen solche Adressen
(12.1). TypeScript hat kein QUIC: Ein Knoten darin überspringt sie beim Wählen. Er startet nicht, wenn eine in
`listen` oder `announce` steht oder ein Relay in `relay.use` nur so eine hat (Fehler `config`). Seit 0.168 gibt es
die Prüfung der Erreichbarkeit, Port-Mapping (12.2) und Hole Punching (12.4) auch über QUIC. Dass ein Knoten
QUIC kann, sagt er im HELLO (4, Bit 6). Seit 0.169 wählen auch der Befehl `alligator` und die App über QUIC, wenn sie
einen Knoten aufrufen, mit demselben Wettlauf (12.1) und von einem eigenen Port.

- **Neben TCP** (seit 0.167): Manche Netze lassen UDP nicht durch, und nicht jeder Knoten hat QUIC. Wer für QUIC
  lauscht, SOLL darum auch eine Adresse für TCP anbieten; sonst warnt der Befehl beim Start. Dass UDP nicht
  durchkommt, ist kein Fehler: Es gewinnt TCP.

- **Name:** QUIC Version 1 mit ALPN `alligator/2`. Ohne diesen Namen MUSS der Lauschende ablehnen.
- **TLS ist nur Hülle.** QUIC geht nicht ohne, aber nichts verlässt sich darauf (5.5): TLS 1.3 mit `X25519`
  in **beiden** Profilen, denn `pq` kommt aus Noise. Der Lauschende zeigt ein Zertifikat, das nichts
  aussagt: ECDSA P-256, bei jedem Start neu, von sich selbst signiert, Seriennummer 1, ohne Namen, gültig
  von 2000-01-01 bis 9999-12-31. Wer wählt, DARF es NICHT prüfen und schickt weder ein eigenes noch einen
  Servernamen (SNI). Sitzungen werden nicht fortgesetzt, damit gibt es auch kein 0-RTT.
- **Handshake:** Wer wählt, öffnet den ersten Stream (ID 0, in beide Richtungen). Darauf läuft Abschnitt 4
  unverändert wie auf einem Byte-Stream (3), mit demselben Prologue. Danach hat jeder Stream eigene Schlüssel
  nach 5.5, auch der erste. Er bleibt offen; endet er, endet die Verbindung (6.6).
- **Weitere Streams** öffnen beide Seiten nach dem Handshake, einen für jeden Aufruf (5.6), immer in beide Richtungen. Öffnet die wählende
  Seite einen zweiten, bevor der Handshake fertig ist, beendet der Lauschende die Verbindung. Streams in nur
  eine Richtung sind nicht erlaubt (Grenze 0).
- **Ablehnen:** Scheitert der Handshake, endet die Verbindung mit dem Fehlercode 0, ohne Grund (5.1).
- **Lebendigkeit:** alle 20 s ein Lebenszeichen, nach 60 s ohne Paket ist die Verbindung beendet (5).
- **Halb offene Verbindungen:** Über UDP lässt sich der Absender fälschen. Ab 16 Verbindungen, deren
  QUIC-Handshake noch läuft, MUSS eine neue zuerst zeigen, dass ihr ihre Adresse gehört (`Retry`, RFC 9000 8.1). Mehr
  als 64 gibt es nicht (9.2). Kommt ein Versuch vom Port eines Dienstes, der selbst antworten würde (0, 17, 19, 53, 111,
  123, 137, 138, 161, 389, 500), gilt der Absender als gefälscht: Er bekommt nichts oder höchstens ein `Retry`
  (seit 0.210, PLANUNG QU6d).
- **Ein Port:** Lauschen, Wählen und die eigene DHT (2.1) SOLLEN sich einen UDP-Port teilen. Das erste Byte
  unterscheidet sie: Sind seine obersten zwei Bits 0, gehört das Paket der DHT, sonst QUIC (RFC 9000 17).
  Pakete einer DHT, die diese Bits noch zufällig wählt (vor 0.157), kommen an einem solchen Port nur zu etwa
  einem Viertel an.
- **Von welchem Port** (seit 0.167): Ein Knoten wählt von einem Port aus, an dem er lauscht, wenn der dorthin
  reicht: Die Familie stimmt, und er ist an alle Adressen gebunden, an die des Ziels oder an die, die das System
  für dieses Ziel nähme. Sonst öffnet er beim ersten Bedarf einen eigenen je Familie und behält ihn.
- **Proxy** (seit 0.167): Ein HTTP-Proxy (3.1) nimmt nur TCP. Gilt für ein Ziel ein Proxy, wählt der Knoten es
  nicht über QUIC: Sonst sähe es die Adresse, die der Proxy verbergen soll.
- **Nach einem Neustart** (seit 0.167) SOLL ein Knoten einer Gegenseite, die noch über eine alte Verbindung
  sendet, sagen, dass es sie nicht mehr gibt (Stateless Reset, RFC 9000 10.3); sonst merkt sie es erst nach 60 s.
  Dafür braucht er jedes Mal denselben Schlüssel, den nur er kennt, und für jeden Port einen eigenen (RFC 9000 21.11):
  Ein Port nennt jedem das Zeichen zu jeder Verbindungs-ID, die er nicht kennt, sonst auch das einer Verbindung eines
  anderen Ports. Die Bibliotheken nehmen `BLAKE2s-256(key = seed, "alligator/2 quic reset" ‖ IP-Adresse ‖ uint16be(Port))`
  mit der Adresse, an der sie lauschen (4 oder 16 Byte, bei allen Adressen Nullen; seit 0.210, vorher ohne sie). Ein Port
  nur zum Wählen ist nach dem Neustart ein anderer und bekommt einen zufälligen.
- **Neue Adresse bei offener Verbindung** (seit 0.168): Bekommt die Seite, die gewählt hat, eine andere Adresse
  (WLAN statt Mobilfunk), oder gibt ihr Router ihr einen anderen Port, läuft die Verbindung weiter (Connection
  Migration, RFC 9000 9). Der Lauschende SOLL das zulassen. Er DARF es ablehnen, wenn die neue Adresse eine andere
  Reichweite hat als die alte (privat statt öffentlich oder umgekehrt, RFC 9000 21.5.6); Knoten in Rust tun das.
  Er DARF auch begrenzen, wie viele Adressen eine Verbindung nacheinander haben kann (in Rust fünf). Dann endet sie nach 60 s
  ohne Antwort, und ein neuer Aufbau ist nötig wie über TCP. Die Seite, die gewählt wurde, kann ihre Adresse nicht wechseln.
  Eine neue Adresse zählt für Entscheidungen erst, wenn die Gegenseite bewiesen hat, dass sie ihr gehört (RFC 9000 8.2),
  etwa für `node.nat.dialback` und `node.nat.observed` (12.2); bis dahin gilt die alte (in Rust seit 0.210, PLANUNG QU6c).
  Dass gerade kein Netz da ist und ein Paket nicht hinauskommt, DARF eine Verbindung nicht beenden. Was der
  Verbindungsmanager daraus macht, steht in 12.1 („Netzwechsel“).
- **Grenzen** (seit 0.167): Verbindungen über QUIC zählen in 9.2 mit denen über TCP und WebSocket zusammen.
- **Fenster:** 4 MB je Stream und 8 MB je Verbindung (9.2), höchstens 256 offene Streams der Gegenseite.
- **Datagramme** (RFC 9221, seit 0.187) tragen Daten, bei denen nur der neueste Wert zählt (5.7). Ein Knoten SOLL sie
  annehmen und sagt das mit dem Transport-Parameter `max_datagram_frame_size`, mindestens 1200. Fehlt er bei der
  Gegenseite, sendet er ihr keine.

## 4. Handshake (Noise IK)

```
Prologue : "alligator/2" ‖ 0x00 ‖ UTF-8(profil) ‖ 0x00 ‖ UTF-8(appKey)

  <- s                          (Initiator kennt die Peer-ID des Ziels)
  ...
  -> e, es, s, ss   + HELLO_I   (1. Nachricht)
  <- e, ee, se      + HELLO_R   (2. Nachricht)
```

Als Ablauf bis zum ersten Aufruf:

```
Initiator                                  Responder
HELLO_I e, es, s, ss     ──────────▶  (prüft die Peer-ID)
                         ◀──────────  HELLO_R e, ee, se   (Verbindung steht nach 1 Round Trip)
CALL [1,5,8,["hi"]]      ──────────▶  (weiß erst jetzt, dass der Initiator live ist)
                         ◀──────────  DONE [3,5,"hi"]
```

- Der `appKey` trennt Netze voneinander. Ein falscher `appKey` oder ein anderes Profil
  lässt bereits die erste Nachricht scheitern. Wird er erneuert, gelten eine Zeit lang mehrere (2.6).
- Nach 1 Round Trip sind beide Seiten authentifiziert, und es gibt Forward Secrecy.
- Im Profil `classic`:
  - `HELLO_I = [features, peer-id, manifest-hash, ? [* token-ref], ? pad]`
  - `HELLO_R = [features, manifest-hash, ? [* token-ref], ? pad]`
- Im Profil `pq` kommen ML-KEM-Daten dazu (Abschnitt 4.1).
- `features` ist ein Bitfeld (uint) für Erweiterungen innerhalb von v2. Unbekannte Bits
  MÜSSEN ignoriert werden. Eine Erweiterung gilt nur, wenn beide Seiten ihr Bit setzen.
  **Ausnahme: Bits 0–1** sind die gewünschte Metadaten-Stufe (0 oder 1, Abschnitt 5.3). Die
  Werte 2 und 3 sind ungültig (Handshake scheitert). Jede Seite wendet mindestens das Maximum
  aus eigener und gewünschter Stufe an. `HELLO_R` trägt die **angewandte** Stufe;
  meldet der Responder eine kleinere Stufe, als der Initiator wünscht, ist das ein
  Verbindungsfehler (5.1).
  **Bit 2** (seit 0.120) gilt nur in `HELLO_I` und ohne Gegenstück in `HELLO_R`: Der Initiator
  stellt nur eine Frage (z. B. die Probe in 12.4) und schließt wieder; die Verbindung nimmt an
  der Auswahl in 5.2 nicht teil. Wer das Bit nicht kennt, behandelt sie wie jede andere.
  **Bit 3** (seit 0.125) sagt in `HELLO_I` und `HELLO_R`, ebenfalls ohne Gegenstück: Dieser Knoten
  ist ein Relay mit Gästen (12.3).
  **Bit 4** (seit 0.156) sagt in `HELLO_I` und `HELLO_R`: Dieser Knoten beantwortet `node.key.sync` (2.6) unter genau der ID 94.
  **Bit 5**, nur mit Bit 4: Er hat schon Erneuerungen. Die Bits sind verschlüsselt; ab dem Wert 24, also mit Bit 5 oder mit Bit 3 und 4
  zusammen, wird das HELLO ein Byte länger, auch ab Metadaten-Stufe 1, denn `pad` gleicht das nicht aus. Wer mitliest, sieht daran höchstens,
  dass das Netz seinen Schlüssel schon einmal erneuert hat.
  **Bit 6** (seit 0.168) sagt in `HELLO_I` und `HELLO_R`: Dieser Knoten wählt auch über QUIC (3.2) und versteht Adressen
  dafür in `node.nat.punch` (12.4) und `node.nat.dialback` (12.2). Er setzt es nicht mit `"connect": {"quic": false}`.
  Auch damit ist das HELLO ein Byte länger; wer mitliest, sieht daran höchstens, dass der
  Knoten QUIC kann.
  Weitere Bits sind nicht definiert. Die Protokollversion selbst steht im Prologue: Eine andere Version
  scheitert bereits an der 1. Nachricht.
- **Feste Größe ab Metadaten-Stufe 1**: Die Liste der `token-ref`s ist dann Pflicht,
  und am Ende steht `pad` (bstr). Seine Länge wird so gewählt, dass die codierte Payload
  genau so groß ist wie mit 8 `token-ref`s und leerem `pad`. Das ist für jede Zahl von
  Tokens (0–8) exakt erreichbar. Die Zahl der Tokens ist damit nicht mehr sichtbar.
  `pad` besteht aus Null-Bytes; der Empfänger ignoriert seinen Inhalt und seine genaue
  Länge, verlangt ab Stufe 1 aber Liste und `pad`. Liste und `pad` sind am Typ
  unterscheidbar (Array bzw. bstr), deshalb darf in Stufe 0 auch `pad` allein stehen.
  Ein HELLO ist darum nicht eindeutig: Zwei verschiedene Bytefolgen können denselben
  Inhalt tragen. Das ist unschädlich, weil das HELLO verschlüsselt ist und nirgends
  gehasht wird. Kanonisch (5.4, W6) MÜSSEN alle Felder vor `pad` sein und `pad` selbst
  als bstr.
- Der Responder MUSS prüfen, dass `peer-id` gültig ist (Abschnitt 1) und
  `toMontgomery(key)` dem statischen Noise-Schlüssel `rs` des Initiators entspricht.
  Sonst bricht er die Verbindung ab. Der Initiator ist durch IK implizit an die
  erwartete Peer-ID gebunden.
- Ergibt eine DH-Operation (`ee`, `es`, `se`, `ss`) lauter Nullen, MUSS die Verbindung
  abgebrochen werden.
- **Einmal-Schlüssel überschreiben** (seit 0.186): Sobald die Transport-Schlüssel feststehen, SOLL jede Seite im Speicher
  mit Nullen überschreiben, was nur der Handshake brauchte, so weit Sprache und Bibliothek es zulassen: den privaten
  Einmal-Schlüssel, die Ergebnisse der DH-Operationen und die Zwischenwerte daraus, im Profil `pq` dazu den
  Einmal-Schlüssel von ML-KEM, den Zufall für ML-KEM und `ss-e`, `ss-r`, `ss-i` (4.1). Wer den Speicher später liest,
  könnte damit sonst die Schlüssel noch einmal berechnen und aufgezeichneten Traffic entschlüsseln.
- **Einheitliches Scheitern**: Scheitert ein Handshake beim Responder, egal aus welchem
  Grund (falscher `appKey`, falsches Profil, falsche Peer-ID, ungültiger Schlüssel,
  ausgeschlossen, Grenze erreicht, Länge 0, Frist abgelaufen), MUSS er die Verbindung ohne Antwort schließen, nach einer zufälligen
  Wartezeit zwischen 0 und 1 s. Was in dieser Zeit noch kommt, liest er nicht mehr. So kann niemand ohne `appKey` testen, welche Peer-ID
  hinter einer Adresse steckt, und die Gründe sind nicht unterscheidbar.
- Die Payload der 1. Nachricht ist nur gegen den statischen Schlüssel des Responders
  verschlüsselt (keine Forward Secrecy für sie) und kann wiederholt gesendet werden
  (Replay). Sie enthält deshalb nur öffentliche Daten. Wer sie wiederholt, kann die Antwort ohne den
  privaten Schlüssel nicht entschlüsseln und darum nie eine gültige Transport-Nachricht senden.
- Wegen dieser Replays weiß der Responder erst nach der **ersten gültigen
  Transport-Nachricht des Initiators**, dass dieser tatsächlich live ist (Noise:
  Ziel-Eigenschaft 4 für Nachricht 2, 5 erst danach). Bis dahin SOLL der Responder
  keine eigenen `CALL`s oder `NOTIFY`s senden; ein Aufruf der Anwendung SOLL bis dahin
  warten statt scheitern. Das kostet praktisch nichts, weil der Responder Tokens ohnehin
  erst beim ersten `CALL` des Initiators abruft.
- **Erst dann zählt die Verbindung** (seit 0.165): Bis zu dieser Nachricht ist sie beim Responder ein
  laufender Handshake, mit derselben Frist und derselben Grenze (9.2), und zählt nicht zu den Verbindungen des Peers.
  Sonst könnte jemand, der eine Nachricht 1 mitgeschnitten hat, dem echten Peer alle Plätze wegnehmen und ihn als
  verbunden erscheinen lassen. Kommt sie, prüft der Responder noch einmal, ob der Peer
  ausgeschlossen (2.6) oder über seiner Grenze ist (9.2); erst danach erfährt die Anwendung von der Verbindung.
- **Der Initiator meldet sich** (seit 0.165): Hat er 2 s nach dem Handshake noch nichts gesendet, sendet er einen leeren
  `PAD` (6.1). So bleibt auch die Verbindung eines Programms offen, das erst später aufruft. Ein
  Knoten sendet ihn über eine Verbindung, die er behält, sofort (5.2).

Größe im Profil `classic` ohne Tokens: Nachricht 1 = 32 + 48 + 55 + 16 = **151 Byte**,
Nachricht 2 = 32 + 19 + 16 = **67 Byte**, zusammen mit Längenpräfixen **222 Byte**.
Der erste `token-ref` kostet 18 Byte zusätzlich (Array-Header + 17 Byte), jeder weitere
17 Byte. Ab Metadaten-Stufe 1 ist jede Nachricht um 138 Byte größer (Array-Kopf, Platz
für 8 `token-ref`s und leeres `pad`: 1 + 136 + 1 Byte): HELLO_I = 193 Byte, HELLO_R =
157 Byte, zusammen **498 Byte**, unabhängig von der Zahl der Tokens. (Im Profil `pq` ist
die Liste immer vorhanden; dort sind es 137 Byte pro Nachricht, 4.1.)

Ein **XX-Fallback** (Peer-ID des Ziels unbekannt) ist für eine spätere Version vorgesehen.

### 4.1 Profil `pq`: hybride Vertraulichkeit und Authentisierung mit ML-KEM-768

Im Profil `pq` läuft derselbe Noise-IK-Handshake. Zusätzlich führen beide Seiten in den
HELLO-Payloads **drei** Schlüsselaustausche mit ML-KEM-768 (FIPS 203) durch: einen
ephemeren für Forward Secrecy und je einen an den statischen Schlüssel jeder Seite
(Abschnitt 1) für die Authentisierung.

```
HELLO_I = [features, peer-id, manifest-hash, [* token-ref],
           kem-ek,              ; ephemerer Schlüssel des Initiators, 1184 Byte
           kem-ct-r / null,     ; Encaps an den statischen Schlüssel des Responders, 1088 Byte
           static-ek-i / null,  ; statischer Schlüssel des Initiators, 1184 Byte, nur bei Bedarf
           ? pad]               ; ab Metadaten-Stufe 1 (Abschnitt 4)
HELLO_R = [features, manifest-hash, [* token-ref],
           kem-ct,              ; Antwort auf kem-ek, 1088 Byte
           kem-ct-i / null,     ; Encaps an den statischen Schlüssel des Initiators, 1088 Byte
           static-ek-r / null,  ; statischer Schlüssel des Responders, nur bei Bedarf
           ? pad]
```

**Ablauf**

- Der Initiator erzeugt für **jede Verbindung** ein neues ephemeres Schlüsselpaar
  `(dk-e, kem-ek)`. Kennt er den statischen Schlüssel `ek-r` des Responders, berechnet
  er `(ss-r, kem-ct-r) = Encaps(ek-r)`.
- Der Responder MUSS `kem-ek` (und ggf. `static-ek-i`) nach FIPS 203 prüfen (Länge und
  Modulus-Prüfung) und `static-ek-i` gegen den Hash in der Peer-ID des Initiators. Sonst
  bricht er ab. Er berechnet `(ss-e, kem-ct) = Encaps(kem-ek)`, `ss-r = Decaps(dk-r,
  kem-ct-r)` und, wenn er `ek-i` kennt, `(ss-i, kem-ct-i) = Encaps(ek-i)`.
- Der Initiator berechnet `ss-e = Decaps(dk-e, kem-ct)` und `ss-i = Decaps(dk-i,
  kem-ct-i)` und löscht `dk-e` sofort.
- Danach werden die Transport-Schlüssel neu abgeleitet:

  ```
  (k1, k2)   = Schlüssel der beiden CipherStates aus Noise Split()   ; k1: Initiator → Responder
  h          = Handshake-Hash von Noise
  (k1', k2') = HKDF(h, "alligator/2 pq" ‖ k1 ‖ k2 ‖ ss-e ‖ ss-r ‖ ss-i, 2)
  ```

  `HKDF` ist die Funktion aus der Noise-Spezifikation (Abschnitt 4.3) mit BLAKE2s, `h`
  übernimmt die Rolle des Chaining-Keys. Beide Transport-CipherStates werden mit `k1'`
  bzw. `k2'` und Nonce 0 neu initialisiert. `k1`, `k2` und alle `ss` werden gelöscht.

**Statische Schlüssel cachen und abrufen**

- Statische Schlüssel werden nach Peer-ID gecacht, nachdem sie gegen den Hash in der
  Peer-ID geprüft sind (Grenze in Abschnitt 9.2). Sie kommen aus diesem Cache, aus
  Adress-Records oder aus Tickets (Abschnitt 2).
- Der Initiator sendet `static-ek-i`, wenn er `ek-r` kennt und annimmt, dass der
  Responder `ek-i` nicht kennt (z. B. beim ersten Kontakt), sonst `null`. Kennt er `ek-r`
  nicht, MUSS er `static-ek-i = null` senden: Die Verbindung dient dann nur dem Abruf,
  und der Schlüssel käme erst in der nächsten zum Einsatz.
- Woher der Initiator weiß, ob der Responder `ek-i` kennt, SOLL er sich im Cache
  merken: bekannt nach einer Verbindung, in der `kem-ct-i` gesetzt war; unbekannt nach
  `kem-ct-i = null`. Ein Irrtum kostet nur einen Neuaufbau.
- **Der Initiator kennt `ek-r` nicht** (Abruf): Er sendet `kem-ct-r = null`. Der
  Responder antwortet mit `kem-ct` wie immer, `kem-ct-i = null` und `static-ek-r` und
  schließt danach die Verbindung, aber so, dass die Antwort noch ankommt (über ein Relay
  zuerst nur die eigene Richtung, 12.3). Der Initiator prüft den Schlüssel gegen die Peer-ID
  und nach FIPS 203, speichert ihn und baut die Verbindung neu auf. Passt der Schlüssel nicht,
  ist die Peer-ID falsch (z. B. vertippt): Er baut nicht neu auf und SOLL das der Anwendung
  als eigenen Fehler melden, nicht als „nicht erreichbar“.
- **Der Responder kennt `ek-i` nicht** und hat ihn nicht erhalten: Er antwortet mit
  `kem-ct-i = null` und `static-ek-r = null` und schließt die Verbindung. Der Initiator
  baut neu auf und sendet dabei `static-ek-i`.
- `static-ek-r` darf nur stehen, wenn `kem-ct-r` `null` war; sonst ist HELLO_R ein
  Verbindungsfehler (5.1).
- Über eine Verbindung, in der ein `kem-ct-r` oder `kem-ct-i` `null` war, DÜRFEN keine
  Frames gesendet werden. Sie dient nur dem Abruf des Schlüssels. Beim Abruf
  (`kem-ct-r = null`) SOLL der Initiator darum keine `token-ref`s senden (17 Byte pro
  Token gespart). Der Responder schließt
  sie direkt nach HELLO_R; die zufällige Wartezeit aus Abschnitt 4 gilt nur für
  gescheiterte Handshakes.
- Pro Verbindungswunsch baut der Initiator höchstens **zweimal** neu auf (Abruf von
  `ek-r`, dann `static-ek-i`). Verlangt der Responder danach noch einen Neuaufbau, ist
  das ein Verbindungsfehler (5.1).

Erster Kontakt, keine Seite kennt den statischen Schlüssel der anderen (in den HELLOs nur die
ML-KEM-Felder; zusammen 9632 Byte, siehe Größe unten):

```
Initiator                                          Responder
HELLO_I kem-ek, kem-ct-r = null        ──────────▶  (nur Abruf des Schlüssels)
                                       ◀──────────  HELLO_R kem-ct, static-ek-r   (prüft static-ek-r gegen die Peer-ID und speichert ihn)
                       ┄┄┄ Responder schließt, Initiator baut neu auf ┄┄┄
HELLO_I kem-ek, kem-ct-r, static-ek-i  ──────────▶  (prüft static-ek-i gegen die Peer-ID)
                                       ◀──────────  HELLO_R kem-ct, kem-ct-i
CALL [1,5,8,["hi"]]                    ──────────▶
```

**Sicherheit**

- **Responder authentisiert**: Die Transport-Schlüssel hängen an `ss-r`, und `ss-r`
  kennt nur, wer den privaten statischen Schlüssel des Responders hat. Was der Initiator
  sendet, kann nur der echte Responder lesen. Jede Nachricht, die der Initiator
  entschlüsseln kann, stammt vom echten Responder.
- **Initiator authentisiert**: Ebenso über `ss-i`. Der Responder weiß es, sobald die
  erste Transport-Nachricht des Initiators gültig ist. Genau dann darf er nach
  Abschnitt 4 ohnehin erst reagieren. Es kommt also kein zusätzlicher Round Trip dazu.
- **Hybrid**: Ein Angreifer muss X25519 (Noise) *und* ML-KEM-768 brechen, um eine Seite
  zu imitieren oder mitzulesen. Ein Quantencomputer allein genügt nicht, eine Schwäche
  in ML-KEM allein auch nicht.
- **Forward Secrecy** auch gegen Quantencomputer über `ss-e`: Wird später ein statischer
  Schlüssel bekannt, bleibt aufgezeichneter Traffic geschützt.
- Alle KEM-Daten stehen in den verschlüsselten Payloads und sind über `h` an den
  Handshake gebunden. Ein Replay von Nachricht 1 bringt nichts, weil `dk-e` und `dk-i`
  nur der echte Initiator kennt.
- Die Regeln aus Abschnitt 4 gelten unverändert, auch die Sendesperre des Responders.

**Größe** (ohne Tokens, Metadaten-Stufe 0; Stufe 1 fügt pro Nachricht 137 Byte hinzu)

| Fall | Nachricht 1 | Nachricht 2 | zusammen |
|---|---|---|---|
| Beide statischen Schlüssel bekannt (Normalfall) | 2465 | 2251 | **4720 Byte** |
| Erster Kontakt, `ek-r` aus Record/Ticket, `static-ek-i` mitgesendet | 3651 | 2251 | **5906 Byte** |
| Erster Kontakt ohne `ek-r`: Abruf und Neuaufbau (2 RTT mehr) | | | **9632 Byte** |

Im Vergleich mit `classic` (Abschnitt 4), beide statischen Schlüssel bekannt, ohne Tokens:

```
classic (222 Byte) | Nachricht 1: 151 | Nachricht 2: 67 | Längenpräfixe: 4
pq (4720 Byte) | Nachricht 1: 2465 | Nachricht 2: 2251 | Längenpräfixe: 4
```

**Warum so**: Noise-HFS ist in den verbreiteten Bibliotheken nicht verfügbar (Go
`flynn/noise`) oder nur mit dem alten Kyber (Rust `snow`). Diese Lösung funktioniert
mit jeder Noise-Bibliothek, die die Split-Schlüssel und `h` herausgibt. Der klassische
Anteil des Hybrids kommt bereits aus Noise, deshalb ist ein eigener Hybrid-KEM wie
X-Wing nicht nötig. Die Authentisierung über KEM ist deutlich günstiger als über
Signaturen (mit ML-DSA-44 auf beiden Seiten wären es ~7,4 KB, mit ML-DSA-65 ~9,2 KB)
und braucht bei Peers keine PQ-Signaturen.

## 5. Datenphase

- Der Klartext jeder Noise-Transport-Nachricht ist eine **CBOR-Sequenz** aus einem
  oder mehreren Frames (max. 65519 Byte Klartext).
- Ein Frame MUSS vollständig in eine Noise-Nachricht passen. Er darf nicht über mehrere
  Nachrichten verteilt werden. Ein einzelner Wert ist damit auf knapp 64 KB begrenzt.
  Größere Daten werden über einen Stream (kind 1 bis 3) in Teilen übertragen.
- Werte und ihre Codierung legt Abschnitt 5.4 fest. Ein Decoder MUSS die
  Schachtelungstiefe von CBOR begrenzen (mindestens 32 Ebenen MÜSSEN unterstützt werden,
  tiefer verschachtelte Frames KÖNNEN als Verbindungsfehler behandelt werden).
- Byte-Stream-Transporte SOLLEN Nagle abschalten (`TCP_NODELAY`). Die Bündelung im
  Protokoll übernimmt dessen Aufgabe.
- Implementierungen SOLLEN Frames bündeln, die entstehen, bevor die Laufzeit wieder auf
  Eingaben wartet (im selben Durchlauf der Ereignisschleife bzw. vor dem nächsten
  Write). Ein ganzer Burst kostet dann nur einmal 18 Byte
  (2 Byte Länge + 16 Byte MAC). Das gilt ausdrücklich auch für Items, die ein Handler
  nacheinander sendet und dabei jeweils nur auf das Senden wartet: Solange Credits da
  sind und nichts vom Netz kommt, gehen sie zusammen hinaus. In JavaScript reicht
  dafür ein Microtask nicht (zwischen zwei `await` liegen nur Microtasks); geleert wird
  z. B. mit `setImmediate`. Über TCP und ohne Padding (Metadaten-Stufe 0, 5.3):

  ```
  echo("hi") allein (26 Byte) | Länge: 2 | CALL: 8 | MAC: 16
  drei Aufrufe gebündelt (42 Byte) | Länge: 2 | CALL: 8 | CALL: 8 | CALL: 8 | MAC: 16
  ```
- Es gibt **kein Keepalive bzw. Ping im Protokoll**. Lebendigkeit ergibt sich aus dem
  Transport (TCP-/QUIC-Keepalive, Idle-Timeout). Ein Leerlauf erzeugt 0 Byte.
  Verbindungen SOLLEN nach einem Idle-Timeout geschlossen und bei Bedarf neu
  aufgebaut werden; davor geht einmal `$goaway` (Grund 1, 6.6) hinaus. Offen gehalten werden
  nur die Verbindungen zu Relays mit einer Reservierung (12.3) und zu dauerhaften Peers
  (12.1).
- **Lebendigkeit in drei Ebenen** (seit 0.70; PLANUNG 66):
  1. Jeder Transport MUSS eine tote Gegenstelle innerhalb von etwa 60 s erkennen, auf
     seine Art und ohne Bytes im Protokoll: TCP mit Keepalive auf beiden Seiten (nach
     30 s Ruhe, 3 Proben im Abstand von 10 s; wo sich die Zahl der Proben nicht setzen
     lässt, kürzere Abstände, z. B. unter Windows 10 Proben alle 3 s), QUIC mit seiner
     Leerlauf-Frist, WebSocket mit Ping/Pong (3.1); der lokale Transport braucht nichts.
  2. Fristen pro Aufruf beim Aufgerufenen, unabhängig vom Transport (9.2):
     - **Höchstdauer**: Aufrufe (kind 0) und NOTIFY-Handler enden nach
       `limits.handlerTimeoutS` (Standard 300 s, 0 = nie). Der Knoten bricht den Handler
       ab und sendet `ERROR 504` (bei NOTIFY nichts; nur der Hook erfährt es). Streams
       (kind 1–3) haben keine Gesamtdauer, weil sie lange laufen dürfen (`node.load.watch`,
       ein Terminal über Duplex). `"timeoutS"` in `$describe` (7.2) ersetzt den Standard
       je Methode für jede Art (0 = nie).
     - **Blockiertes Senden**: Wartet der Aufgerufene beim Senden eines Items länger als
       `timeoutS` der Methode auf Credits oder auf Platz (6.5), endet der Aufruf mit `ERROR 504`. Nur mit
       `timeoutS`, nicht mit dem Standard: Ein Leser, der keine Credits gibt, macht Pause
       (Video, Download), und das darf beliebig lange dauern.
  3. Lebenszeichen nur bei offenen Aufrufen: Hat eine Seite offene Aufrufe (eigene oder
     eingehende) und 30 s lang nichts empfangen, ruft sie `$ping` (ID 6) auf, höchstens
     einen zugleich. Jede Antwort zählt, auch `ERROR` (z. B. `429`). Kommt 30 s lang keine,
     gilt die Verbindung als verloren: Sie schließt, alle Aufrufe enden lokal mit `502`.
     Der Ping belegt keinen Platz unter den eigenen offenen Aufrufen (6.5), sonst könnten
     ruhige Streams ihn aufhalten. `$ping` wird immer beantwortet, auch vor der Zulassung
     (8.10) und ohne Prüfung der Rechte; nach dem eigenen `$goaway` mit `ERROR 421` (6.6),
     auch das ist ein Lebenszeichen. Im Leerlauf bleibt es bei 0 Byte. Das deckt
     Relays (12.3; das Keepalive reicht dort nur bis zum Relay) und hängende Programme ab,
     deren Rechner noch Keepalives beantwortet. Ein pausierter, aber lebender Leser
     beantwortet den Ping; die Pause bleibt also erlaubt. Liest eine Seite selbst nicht weiter, weil eine ihrer
     Grenzen erreicht ist (6.5), zählt diese Zeit nicht als Stille, und ein offener Ping läuft nicht ab: Die
     Antwort kann schon da sein (seit 0.170). Ein offener `node.conn.hold`
     (12.1) zählt hier nicht, ebenso ein offenes `node.relay.reserve` (12.3, seit 0.178): Beide lösen
     keinen `$ping` aus, damit eine gehaltene Verbindung im Leerlauf bei 0 Byte bleibt (seit 0.102).

### 5.1 Verbindungsfehler

Manche Fehler lassen sich keinem Aufruf zuordnen. In diesen Fällen MUSS die Verbindung
**ohne weitere Nachricht** geschlossen werden:

- MAC-Fehler beim Entschlüsseln einer Noise-Nachricht,
- Längenpräfix bzw. Nachricht größer als erlaubt,
- ungültiges CBOR, unbekannter Frame-Typ oder ein Frame, der nicht Anhang C entspricht,
- überschrittene Schachtelungstiefe,
- `CALL` mit einer ID, die beim Empfänger noch aktiv ist, oder mit falscher Parität
  (Abschnitt 6.1).

`ERROR 400` gilt nur für Fehler innerhalb eines Aufrufs. Endet eine Verbindung, enden
alle offenen Aufrufe **lokal** mit Code 502 (Abschnitt 6.4). Dieser Code wird nie
gesendet.

**Schlüssel überschreiben** (seit 0.191): Endet eine Verbindung, SOLL jede Seite ihre Schlüssel im
Speicher mit Nullen überschreiben, so weit Sprache und Bibliothek es zulassen, bei mehreren Streams auch
die der Streams (5.5) und Datagramme (5.7). Wer den Speicher später liest, könnte damit sonst
aufgezeichneten Traffic entschlüsseln. Danach DARF die Verbindung nichts mehr ver- oder entschlüsseln,
sonst ginge es mit einem Schlüssel aus lauter Nullen.

### 5.2 Doppelte Verbindungen

Bestehen zwischen zwei Peers mehrere Verbindungen (z. B. weil sich beide gleichzeitig
angewählt haben oder ein direkter Weg später gelingt), wird eine davon **bevorzugt**. Neue
Aufrufe gehen nur noch über sie, die anderen werden abgebaut. Beide Seiten bestimmen sie
ohne Absprache, der Reihe nach:

1. Eine Verbindung, die mehr als 20 s jünger ist, geht vor (seit 0.120), gleich über welchen Weg
   und von welchem Initiator. Zugleich gewählte liegen höchstens 15 s auseinander (Frist des
   Aufbaus, 12.1); wer später noch einmal wählt, hat die alte verloren.
2. Sonst geht eine direkte Verbindung vor eine über ein Relay (12.3). Beide Seiten wissen, ob
   ihre Verbindung über ein Relay läuft.
3. Sonst geht die Verbindung vor, deren Initiator die bytewise kleinere Peer-ID hat.
4. Haben beide denselben Initiator (z. B. ein Neuaufbau nach einem Netzwechsel), geht die
   neuere vor.

- **Erst ab der ersten Nachricht** (seit 0.120): Eine angenommene Verbindung zählt erst, wenn die
  erste Transport-Nachricht ihres Initiators da ist. Er wählt oft mehrere Adressen zugleich,
  behält eine und schließt die übrigen wortlos; vorher weiß der Responder nicht, welche. Bis
  dahin baut er ihretwegen keine andere ab. Der Initiator MUSS deshalb über die Verbindung, die er
  behält, sofort etwas senden (über andere höchstens nach 2 s, 4), und zwar erst, wenn sie bei ihm selbst zählt: Sonst kann die
  Gegenseite die bisherige schon abbauen, und er hat kurz keine. Hat er nichts zu sagen, reicht
  ein leerer `PAD` (6.1).
- Eine Verbindung, die nur eine Frage stellt (`features` Bit 2, Abschnitt 4), ist nie die
  bevorzugte und verdrängt keine andere.
- Eine Verbindung, auf der eine Seite schon `$goaway` gesagt hat (6.6), ist nie die
  bevorzugte.
- Verbindungen über den lokalen Transport (11.1) stehen außerhalb dieser Regel: Sie werden
  nicht abgebaut und verdrängen keine andere. Bevorzugt wird eine nur, wenn es keine über das
  Netz gibt.
- **Abbau** (seit 0.111): Die Seite sendet `$goaway` (6.6), mit Grund 4, wenn eine Verbindung
  über ein Relay einer direkten weicht, sonst mit Grund 2. Laufende Aufrufe enden normal.
  Haben beide Seiten `$goaway` gesagt und ist kein Aufruf mehr offen, schließt die Verbindung
  sofort; kommt von der Gegenseite kein `$goaway`, erst nach 2 s ohne offene Aufrufe und ohne
  Verkehr.
- **Ist die Gegenseite noch da?** (seit 0.190): Besteht die abzubauende Verbindung nach diesen 2 s
  noch, SOLL die Seite darauf einmal `$ping` senden. Kommt binnen 5 s nichts, keine Antwort und
  auch sonst keine Nachricht, schließt sie; offene Aufrufe enden mit `502`. Oft ist die neue
  Verbindung nämlich da, weil es die alte nicht mehr gibt: Das Programm wurde beendet und neu
  gestartet, oder der Rechner ist in einem anderen Netz. Über TCP meldet das Betriebssystem das
  Ende eines Programms, über QUIC (5.6) niemand. Ein offener Aufruf hielte die alte sonst bis zu
  einer Minute (4), und sie zählte so lange unter `connectionsPerPeer` (9.2).
- Die Gegenseite kann noch über die unterlegene Verbindung rufen, bevor sie das `$goaway`
  gelesen hat. Dieser Aufruf bekommt `ERROR 421`, sein Handler lief nicht (6.4). Er darf auf
  der bevorzugten Verbindung wiederholt werden; `nodeCall` tut das selbst (12.1).
- **Hinweis**: Öffnet ein Programm mit demselben Schlüssel zwei Verbindungen zum selben Knoten
  (z. B. die App und der Befehl mit derselben Identität), baut der Knoten eine davon ab. Neue
  Aufrufe darauf enden mit `421`; wer Verbindungen selbst verwaltet, ruft dann über die andere
  auf.
- Sehen beide Seiten ausnahmsweise verschiedene Verbindungen als bevorzugt (z. B. zwei fast
  gleichzeitige vom selben Initiator), kann jede die andere abbauen. Dann entsteht beim
  nächsten Bedarf eine neue, bei dauerhaften Peers nach etwa 1 s (12.1).
- Wie ein Peer erreicht wird, regelt der Verbindungsmanager (12.1). Ein Pool ohne ihn bekommt
  dafür eine Wählfunktion der Anwendung. Gleichzeitige Anfragen zum selben Peer SOLLEN nur
  einmal wählen.

### 5.3 Schutz der Metadaten

Auch verschlüsselt verraten Größe und Zeitpunkt der Nachrichten viel: `echo("hi")` ist
ohne Schutz immer genau 26 Byte groß. Ein Netz wählt deshalb eine **Metadaten-Stufe**.
Sie wird im HELLO ausgehandelt (Abschnitt 4, `features` Bits 0–1).

| Stufe | Name | Schutz | Kosten |
|---|---|---|---|
| 0 | aus | keiner | keine |
| 1 | **Padding** (**Standard**) | Größen werden gerundet, HELLO hat feste Größe | kleine Nachrichten 26 → 82 Byte; ab ~100 Byte höchstens +11,6 %, meist 1–3 %; Handshake +276 Byte (`classic`) bzw. +274 Byte (`pq`); Leerlauf weiter 0 Byte |

**Padding-Frame**: `PAD = [6, bytes]` (Abschnitt 6.1). Der Empfänger ignoriert ihn
in jeder Stufe.

**Stufe 1**: Jede Noise-Transport-Nachricht wird mit einem oder zwei `PAD`-Frames auf
die Zielgröße `Z` aufgefüllt (L = Länge der übrigen Frames im Klartext):

```
Padmé(n): E = floor(log2 n); S = floor(log2 E) + 1; m = 2^(E − S) − 1
          return (n + m) & ~m
Z = min(65519, max(64, Padmé(L + 3)))
```

Ist `Z − L` kleiner als 3 (nur knapp unter der Maximalgröße), entfällt das Padding.
Padmé verrät über die Länge höchstens O(log log L) Bit (Nikitin u. a., 2019). Zwei
`PAD`-Frames sind erlaubt, weil sich manche Größen wegen der CBOR-Längenfelder mit
einem allein nicht genau treffen lassen (`Z − L` = 27 oder 260). Der Sender SOLL einen
einzelnen `PAD` verwenden, wenn er genau passt, sonst zuerst einen leeren (3 Byte) und
dann einen mit dem Rest; der Inhalt sind Null-Bytes. Empfänger akzeptieren jede
Aufteilung und jeden Inhalt. Die `PAD`-Frames stehen am Ende der Nachricht.

Zwei Beispiele über TCP, ohne und mit Padding. Kleine Nachrichten wachsen auf 64 Byte Klartext,
größere nur um wenige Prozent:

```
echo("hi") in Stufe 0 (26 Byte) | Länge: 2 | CALL: 8 | MAC: 16
echo("hi") in Stufe 1 (82 Byte) | Länge: 2 | CALL: 8 | PAD: 56 | MAC: 16
```

```
1000 Byte Frames in Stufe 0 (1018 Byte) | Länge: 2 | Frames: 1000 | MAC: 16
1000 Byte Frames in Stufe 1 (1042 Byte) | Länge: 2 | Frames: 1000 | PAD: 24 | MAC: 16
```

**Tarnung** (unabhängig von der Stufe): Über `/tls/ws` auf Port 443 (3.1) sieht eine
Verbindung aus wie normales HTTPS. Sonst ist das Protokoll an den Handshake-Größen
erkennbar. TLS kommt dabei zu Noise hinzu; diese doppelte Verschlüsselung gibt es nur
dort, wo TLS nötig ist (3.1).

**Was bleibt sichtbar**: wann und wie viel ein Knoten sendet, wer mit wem auf IP-Ebene spricht (verbergen nur Relays oder ein
Anonymisierungsnetz wie Tor), die Adresse eines Responders und damit praktisch seine
Identität, und in Stufe 1 der erste Kontakt (dann ist `static-ek-i` im HELLO).

### 5.4 Werte und Codierung

Alle CBOR-Daten des Protokolls (Frames, HELLO, Manifest, Records, Ergebnisse) verwenden
dasselbe **Wertemodell**. Es sorgt dafür, dass JS (nur `number`) und Go/Rust (getrennte
Ganzzahlen und Gleitkommazahlen) denselben Wert gleich codieren; sonst stimmen Hashes und
Byte-Zählungen nicht überein.

| Regel | Inhalt |
|---|---|
| W1 Werte | `null`, `false`, `true`, Ganzzahl, Gleitkommazahl, Bytes, Text (UTF-8), Array, Map. Keine Tags, kein `undefined`, keine anderen einfachen Werte. |
| W2 Ganzzahlen | −2^63 bis 2^64 − 1, immer in der kürzesten Form. |
| W3 Gleitkomma | Ganzzahlige Werte im Ganzzahlbereich werden als **Ganzzahl** codiert (1.0 → `01`). `-0` bleibt Gleitkomma. Sonst die kürzeste Form (16, 32 oder 64 Bit), die den Wert exakt erhält; NaN immer `f97e00`. |
| W4 Längen | Nur feste Längen in kürzester Form; keine unbestimmten Längen. |
| W5 Maps | Schlüssel nur Text oder Ganzzahl, eindeutig, bytewise sortiert nach ihrer Codierung (RFC 8949 §4.2.1). |
| W6 Decoder | Lehnt alles andere ab, auch nicht kanonische Codierung (z. B. durch erneutes Codieren und Vergleichen). Jeder Fehler in Frames ist ein Verbindungsfehler (5.1). Was ein Decoder annimmt, codiert der Encoder wieder zu genau denselben Bytes; einzige Ausnahme ist der Inhalt von `pad` im HELLO (4). |
| W7 Tiefe | Das Frame-Array zählt als Ebene 1. Implementierungen SOLLEN 40 Ebenen unterstützen (mindestens 32 MÜSSEN es sein). |
| W8 Frame-Felder | `id`, `method`, `code` und `n` sind höchstens 2^53 − 1, damit JS sie exakt als `number` darstellt. Größere Werte sind ein Verbindungsfehler. |
| W9 Ganzzahl verlangt | Wo diese Spezifikation eine Ganzzahl verlangt (`uint` und `int` in Anhang C, Schlüssel von Maps, Argumente der Protokoll- und Verwaltungsmethoden), MUSS der Empfänger eine Gleitkommazahl ablehnen wie jeden anderen falschen Typ. Nach W3 und W6 kommen als ganze Gleitkommazahlen nur noch `-0` (`f98000`) und Beträge außerhalb von W2 an (z. B. 2^64, `fa5f800000`). In JS sind beide ein `number`, und `Number.isInteger` hält sie für ganze Zahlen; dort braucht es eine eigene Prüfung. |

Folge für Schemas (7.2): Ein Wert vom Typ `float` kann als Ganzzahl ankommen.

### 5.5 Transporte mit mehreren Streams (seit 0.158)

Ein Transport wie QUIC hat in einer Verbindung viele Streams, und deren Nachrichten kommen in
beliebiger Reihenfolge an. Ein gemeinsamer Zähler je Richtung geht dann nicht mehr. Dieser Abschnitt
legt fest, wie Noise jeden Stream einzeln verschlüsselt. Er gilt für QUIC (3.2, seit 0.159). Über TCP, den
lokalen Transport und WebSocket ändert sich nichts.

- **Handshake:** Er läuft auf dem ersten Stream wie in Abschnitt 4, mit demselben Prologue. Am Ende
  hat jede Richtung ihren Schlüssel `k`, im Profil `pq` ist das `k1'` bzw. `k2'` (4.1).
- **Schlüssel je Stream und Richtung:** `k` verschlüsselt hier selbst **nie** etwas, auch nicht auf dem
  ersten Stream nach dem Handshake.

  ```
  stream-key = BLAKE2s-256(key = k, "alligator/2 stream" ‖ uint64be(stream))
  ```

  `stream` ist eine Zahl, die beide Seiten dem Stream geben und die in einer Verbindung nur einmal
  vorkommt. Über QUIC ist es die Stream-ID.
- **Nachricht:** wie auf einem Byte-Stream (3), mit eigenem Zähler `n` je Stream und Richtung, der bei 0
  beginnt. Der Wert 2^64 − 1 bleibt frei. Bündelung und Padding (5.3) gelten unverändert.

  ```
  uint16be(Länge) ‖ ChaCha20-Poly1305(stream-key, nonce = 4 Null-Bytes ‖ uint64le(n), ad = leer, klartext)
  ```
- **Fehler:** Ein Fehler nach 5.1 auf einem Stream beendet die **ganze Verbindung**. Nach einem Fehler gibt
  ein Stream nichts mehr heraus, auch keine spätere richtige Nachricht.
- **Ende eines Streams:** Es ist nicht von Noise geschützt, jemand in der Mitte kann es vortäuschen. Wer
  liest, MUSS ein Ende mitten in einer Nachricht (auch direkt nach dem Längenfeld) von einem Ende
  zwischen zwei Nachrichten unterscheiden. Auch ein Ende zwischen zwei Nachrichten beweist nichts: Ob ein
  Aufruf vollständig ist, sagen nur seine Frames (5.6, 6.2).
- **Verschlüsselung des Transports:** Bringt er eine eigene mit, wie QUIC sein TLS, ist sie nur Hülle. Sie
  weist niemanden aus, und nichts in diesem Protokoll verlässt sich auf sie.

### 5.6 Aufrufe über mehrere Streams (seit 0.160)

Über einen Transport nach 5.5 hat jeder Aufruf einen eigenen Stream. Geht ein Paket verloren oder holt eine
Anwendung die Items eines Aufrufs nicht ab, warten die anderen Aufrufe nicht mit. Frames, IDs und Regeln aus
Abschnitt 6 bleiben gleich, dazu kommt:

- **Erster Stream:** Nach dem Handshake trägt er nur `NOTIFY` (auch `$goaway`, 6.6, und `$fast`, 5.7) und `PAD`.
- **Ein Stream je Aufruf** (kind 0 bis 3, auch bei Protokoll-Methoden): Der Aufrufer öffnet ihn und sendet darauf
  zuerst `CALL`. Alle weiteren Frames des Aufrufs, in beide Richtungen, gehen über denselben Stream, dazu
  höchstens `PAD`.
- **Verbindungsfehler** (5.1) sind darum: auf dem ersten Stream jeder Frame mit einer ID; auf den anderen ein
  `NOTIFY`, ein Frame vor dem `CALL`, ein zweiter `CALL`, ein Frame mit einer anderen ID und ein Frame des
  Aufgerufenen nach seinem `DONE` oder `ERROR`.
- **Ende:** Der Aufgerufene beendet seine Richtung gleich nach seinem `DONE` oder `ERROR`. Was sein Handler danach
  noch sendet, etwa während der Aufrufer abbricht, verwirft er. Der Aufrufer beendet seine Richtung erst, wenn er
  diesen Frame hat, auch nach einem eigenen `DONE` oder `ERROR`.
- **Endet ein Stream vorher**, gleich ob sauber, mitten in einer Nachricht oder mit einem Reset, ist der Aufruf
  verloren: Der Aufrufer meldet `502`, nie ein Ergebnis; der Aufgerufene bricht den Handler ab. Weil dann
  offen ist, ob die Gegenseite die ID noch für belegt hält (6.1), endet auch die Verbindung: Eigene neue Aufrufe
  enden lokal mit `421`, Antworten auf andere Aufrufe haben noch bis zu 2 s.
- **Ein Stream ohne einen einzigen Frame** gehört zu einem Aufruf, der doch nicht begann. Er wird ignoriert.
- **Speicher vor dem `CALL`** (seit 0.210, PLANUNG QU6a): Mit einem kleinen Paket kann eine Seite alle 256 Streams öffnen. Ein
  Stream, über den noch kein ganzer `CALL` kam, SOLL die andere darum nur wenige KB kosten, und der Platz für eine Nachricht
  SOLL sich nach dem richten, was von ihr angekommen ist, nicht nach der angesagten Länge (5.5).
- **Reihenfolge** gibt es nur innerhalb eines Aufrufs und unter den `NOTIFY`s, nicht dazwischen. Wer eine braucht,
  wartet auf die Antwort.
- **IDs** werden wie in 6.1 neu vergeben. Ein später Frame auf dem Stream eines beendeten Aufrufs gehört nie zu
  einem neuen Aufruf mit derselben ID.
- **Die erste Transportnachricht des Initiators** (4) MUSS auf dem ersten Stream kommen (seit 0.174, vorher auf
  einem beliebigen). Ruft er zuerst etwas auf, sendet er dort davor einen leeren `PAD`. Der Responder nimmt die Streams der
  Aufrufe erst danach an. So zählt die Verbindung (4), bevor ein Aufruf läuft, und er wartet nur an einer Stelle.
- **Zahl der Streams:** Jede Seite erlaubt der anderen 256 (3.2). Ein Aufrufer DARF höchstens 224 eigene
  Aufrufe offen haben, auch wenn er die 64 aus 6.5 anhebt: Die übrigen braucht er für den ersten Stream und für
  `$ping`. Denn eine Gegenseite DARF beendete Streams gesammelt freigeben, spätestens wenn es 25 sind.
- **Bündelung** (5) gibt es nur innerhalb eines Streams.
- **Schnelle Daten** gehen an den Streams vorbei in Datagrammen (5.7, seit 0.187).

### 5.7 Schnelle Daten (seit 0.187)

Bei Bewegungen in einem Spiel oder Messwerten zählt nur der neueste Wert. Geht einer verloren, soll niemand auf
seine Wiederholung warten. Wer eine Methode anbietet, sagt das in ihrer Beschreibung: `"delivery": "fast"` (7.2).
Fehlt die Angabe, ist alles zuverlässig wie bisher.

- **Was schnell ist:** die `ITEM`s ihrer Streams, in beide Richtungen, und bei kind 4 ihre `NOTIFY`s. `CALL`, `DONE`,
  `ERROR` und Ergebnisse bleiben immer zuverlässig. Bei kind 0 ist die Angabe ein Fehler beim Anlegen des Dienstes.
- **Was die Anwendung erwarten darf:** Schnelle Items und `NOTIFY`s können fehlen, auch die letzten vor dem Ende
  eines Aufrufs. Items kommen nie doppelt und nie in falscher Reihenfolge (außer mit `"ordered": false`, unten), `NOTIFY`s nie
  doppelt. Was ankommen MUSS, gehört ins Ergebnis oder in eine Methode ohne diese Angabe.
- **Größe:** Der Frame eines schnellen Items oder `NOTIFY` hat höchstens 1024 Byte, gleich über welchen Transport. Ein
  größerer ist beim Senden ein lokaler Fehler; er wird nie aufgeteilt.
- **Kurze Schübe** (seit 0.201, PLANUNG FQ1): Kommen mehrere Items auf einmal, die zusammengehören, z. B. die Stücke eines Bildes,
  genügt das neueste nicht. Dafür nennt die Beschreibung eines Streams zusätzlich `"queue": n` mit n von 1 bis 256: So
  viele Items eines Aufrufs dürfen je Richtung warten, über n verfällt das älteste. Fehlt die Angabe, gilt 1. Bei kind 0 und 4
  ist sie ein Fehler beim Anlegen des Dienstes. Sie ist eine Obergrenze, kein Versprechen: Ein älterer Knoten hält weniger,
  und wo der Speicher der Verbindung knapp wird, darf jede Seite weniger halten (unten). Items können darum weiterhin fehlen;
  ob ein Schub vollständig ist, prüft die Anwendung. Je größer n, desto älter darf sein, was ankommt.
- **Ohne Reihenfolge** (seit 0.202, PLANUNG FQ5): In Datagrammen können sich Items überholen. Zählt nur das neueste, ist ein
  überholtes wertlos, und der Empfänger verwirft es. Gehören mehrere zusammen, fehlte dann eines, obwohl es angekommen ist. Mit
  `"ordered": false` in der Beschreibung eines Streams gibt der Empfänger auch überholte Items weiter, in der Reihenfolge der
  Ankunft und in beide Richtungen. Fehlt die Angabe oder ist sie `true`, gilt die Reihenfolge. Bei kind 0 und 4 ist sie ein Fehler
  beim Anlegen des Dienstes. Eine Nummer liefert die Bibliothek nicht mit: Wer die Reihenfolge braucht, nummeriert seine Items.
- **Der Aufrufer erfährt es** über `$fast` (7.1): die IDs aller Methoden mit `delivery`, die eine Eingabe haben oder kind 4.
  Danach folgt für jeden Stream, von dem er mehr wissen muss, ein Eintrag `[methode, queue, ? ordered]`: bei einer `queue` über 1
  (seit 0.201; ohne Eingabe erst über 16, denn so viele hält er ohnehin), und wenn er überholte Items bekommen soll, mit
  `ordered` = `false` (seit 0.202, nur bei kind 2 und 3; für die Eingabe genügt es, dass der Aufgerufene es weiß). Der Knoten
  sendet das `NOTIFY` einmal je Verbindung, sobald der Peer zum ersten Mal eine der genannten Methoden aufrufen durfte (8.5).
  Verbindungen, die keine brauchen, kosten so kein Byte. Bis es da ist, sendet der Aufrufer zuverlässig und verwirft Überholtes;
  danach gilt es auch für Aufrufe, die schon laufen. Für die Items des Aufgerufenen braucht es sonst nichts, er kennt seine
  Methoden.

**Über QUIC** gehen sie in Datagrammen (RFC 9221), wenn die Gegenseite welche annimmt (3.2) und der Sender nicht den Stream
des Aufrufs wählt (unten, seit 0.215):

```
datagram-key = BLAKE2s-256(key = k, "alligator/2 datagram")
datagram     = uint64be(n) ‖ ChaCha20-Poly1305(datagram-key, nonce = 4 Null-Bytes ‖ uint64le(n), ad = leer, klartext)
```

- `k` ist der Schlüssel der Richtung wie in 5.5. `n` zählt die Datagramme einer Richtung ab 0; 2^64 − 1 bleibt frei.
  Der Zähler steht dabei, weil Datagramme fehlen und sich überholen dürfen.
- **Klartext:** genau ein `ITEM` oder `NOTIFY`, danach höchstens `PAD`s (5.3). An der Stelle der ID trägt das `ITEM` die
  Nummer des Streams seines Aufrufs (5.5). Eine ID wird neu vergeben, die Nummer nie: So landet ein verspätetes Item
  nicht in einem späteren Aufruf.
- **Doppelte:** Der Empfänger MUSS sich merken, welche der letzten 1024 Zähler er schon hatte. Einen davon und alles
  Ältere verwirft er. Dass QUIC selbst nichts doppelt abgibt, genügt nicht, denn sein TLS weist niemanden aus (5.5).
- **Reihenfolge:** Ein Item mit kleinerem Zähler als das letzte desselben Aufrufs verwirft er. Mit `"ordered": false` gibt er es
  weiter, solange die Richtung offen ist (seit 0.202).
- **Fehler:** Ein Datagramm, das sich nicht entschlüsseln lässt, verwirft er. Stimmt sein Inhalt nicht (Frame, Form), ist
  das ein Verbindungsfehler (5.1).
- **Still verworfen** wird ein Item für einen Aufruf, den es nicht, noch nicht oder nicht mehr gibt, dessen Richtung zu ist
  oder dessen Methode keine schnelle Eingabe hat, ebenso ein `NOTIFY` für eine Methode ohne die Angabe.
- **Credits** (6.3) gelten hier nicht. Kann der Sender gerade nicht senden, ersetzt ein neues Item das wartende
  desselben Aufrufs; mit einer `queue` warten so viele, darüber verfällt das älteste. Der Aufruf behält dabei seinen Platz in der
  Reihe. Von `NOTIFY`s warten höchstens 32, darüber verfällt das älteste. Holt die Anwendung beim Empfänger
  nichts ab, behält er die neuesten 16 Items je Aufruf, bei einer größeren `queue` so viele. So wächst die Verzögerung nicht.
  Die neuesten sind die mit den größten Zählern, nicht die zuletzt angekommenen; was über den Stream kam, ist älter. Ist ein
  ankommendes Item selbst das älteste, verfällt es (seit 0.202).
- **Speicher** (seit 0.201, PLANUNG FQ2): Beim Sender warten je Verbindung zusammen höchstens 1 MiB schneller Items, beim
  Empfänger gilt das Byte-Budget (6.5) auch für Items aus Datagrammen. Passt ein neues nicht mehr hinein, verfallen die
  ältesten desselben Aufrufs; das neueste eines Aufrufs bleibt immer.
- **Wechsel:** Hat der Sender für einen Aufruf ein Datagramm benutzt, sendet er dessen Items nur noch so. Ein `ITEM`, das
  danach noch auf dem Stream ankommt, ist älter und wird verworfen; mit `"ordered": false` gibt der Empfänger auch das weiter
  (seit 0.202).

**Ohne Datagramme** (TCP, WebSocket, lokaler Transport, über ein Relay oder zu einer Gegenseite, die keine annimmt) gehen
sie wie alle anderen über die Verbindung, mit Credits. Nur wartet der Sender nicht: Hat er keinen Credit oder keinen
Platz (6.5), ersetzt ein neues Item das wartende desselben Aufrufs, und ein `NOTIFY` verfällt. Mit einer `queue` warten so
viele Items, in den Grenzen von oben. Was beim Ende der Richtung noch wartet, verfällt auch. Das Programm bleibt so überall
gleich; es kann nachsehen, ob eine Verbindung Datagramme hat.

**Größeres Fenster** (seit 0.214, PLANUNG FQ8): Mit 16 Credits kämen bei 50 ms hin und zurück höchstens rund 320 Items pro
Sekunde an, gleich wie groß die `queue` ist; der Rest verfiele beim Sender. Darum SOLL der Empfänger eines schnellen Streams
mit einer `queue` über 16 einmal je Aufruf zusätzlich `CREDIT [id, queue − 16]` vergeben, bei einer `queue` von 24 zweimal
`CREDIT [id, 4]` (seit 0.216, PLANUNG FQ19):

- Der **Aufgerufene** tut das für die Eingabe, sobald er den Aufruf angenommen hat.
- Der **Aufrufer** tut es für die Ausgabe gleich nach dem `CALL`. Kennt er die `queue` da noch nicht, tut er es für die laufenden
  Aufrufe, sobald `$fast` da ist.
- Danach gilt 6.3 wie sonst: `CREDIT 8` nach je 8 verarbeiteten Items. Unterwegs und ungelesen beim Empfänger sind so
  zusammen höchstens `queue` Items; ebenso viele dürfen noch beim Sender warten.
- Bei einer `queue` über 16 MUSS der Empfänger genau in diesen Schritten bestätigen, auch wenn er das Fenster nicht vergrößert (seit 0.217,
  PLANUNG FQ29). Nur an der Zahl 8 erkennt der Sender, was angekommen ist (unten); bei anderen Schritten stünde ein Sender, der
  bremst, nach 32 Items still.
- Ein Sender DARF sich nie selbst mehr als 16 Credits geben, auch wenn er die `queue` kennt: Ein Empfänger, der sie nicht vergeben hat,
  bricht den Aufruf mit `ERROR 400` ab. Für den Sender ist der zusätzliche `CREDIT` einer wie jeder andere, darum
  verstehen ihn auch ältere Knoten.
- **Was ein `CREDIT` bestätigt** (seit 0.216): Der Sender muss das nur für die beiden Abschnitte unten wissen. Einer über 8
  bestätigt 8 verarbeitete Items. Einer über eine andere Zahl bestätigt nichts, er vergrößert nur das Fenster, solange es damit nicht
  größer wird als `queue`. Dasselbe gilt für einen über 8, wenn weniger als 8 Items unterwegs sind: So kommt der zusätzliche bei einer
  `queue` von 24 von einem Knoten vor 0.216. `CREDIT 0` sagt nichts. Der Sender ändert
  Fenster und Credits in einem Schritt: Geht dazwischen ein Item hinaus, hält er Items für unterwegs, die es nicht gibt.
- Seit 0.215 vergibt er ihn auch auf Verbindungen mit Datagrammen. Items in Datagrammen brauchen ihn nicht; er erlaubt dem Sender
  den Stream (unten).
- Bei einer `queue` bis 16 und bei Streams ohne `delivery` ändert sich nichts.

**Stream statt Datagramme** (seit 0.215, PLANUNG FQ12): Hat der Empfänger das Fenster vergrößert, DARF der Sender die Items eines
Aufrufs auch auf einer Verbindung mit Datagrammen über dessen Stream senden, mit Credits wie ohne Datagramme. QUIC wiederholt
dann, was verloren geht, und die Credits sagen dem Sender, was der Weg schafft. Das passt, wenn Schübe ganz ankommen sollen.

- Er entscheidet sich vor dem ersten Item. Nach dem ersten Datagramm gilt „Wechsel“ von oben.
- Bis der erste `CREDIT` da ist, DARF er die 16 Items vom Anfang so senden. Bestätigt dieser erste schon Items, hat der Empfänger
  das Fenster nicht oder noch nicht vergrößert: Es ist ein Knoten vor 0.215, oder ein Aufrufer, der die `queue` erst später aus `$fast`
  erfährt. Dann sendet er ab da in Datagrammen, sonst kämen je Hin- und Rückweg nur 16.
- Beim Wechsel gehen die Items, die noch warten, in ihrer Reihenfolge in Datagrammen hinaus. Kein neueres darf eines überholen, das noch auf
  den Stream muss; ein Empfänger würde das ältere sonst verwerfen.
- Für den Empfänger ist nichts neu: Items eines schnellen Streams nimmt er auf beiden Wegen an.

**Bremse** (seit 0.215, PLANUNG FQ13): Ein langsamer Weg nimmt mehr an, als er weitergibt, und was sich unterwegs staut, kann niemand mehr
durch Neueres ersetzen. Darum DARF ein Sender weniger unterwegs haben, als die Credits erlauben: Aus den `CREDIT`s, die Items bestätigen,
ergeben sich Durchsatz und Laufzeit. Der Rest wartet beim Sender, wo über `queue` das älteste verfällt. Auf der Leitung ändert das nichts,
und die Gegenseite muss davon nichts wissen. Ohne Auftrag der Anwendung bremst die Bibliothek nicht (6, „Form der Bibliotheken“).

- Weniger als 8 Items unterwegs genügen nicht: Dann kommt kein `CREDIT` mehr, und alles steht.
- Brauchen die `CREDIT`s länger, staut sich etwas, oder der Weg ist länger geworden, etwa beim Wechsel von WLAN auf Mobilfunk (seit 0.216,
  PLANUNG FQ17). Nur gegen das Erste hilft es, weniger zu senden. Wer bremst, muss beides unterscheiden. Solange der Weg
  ständig zu langsam scheint, sendet die Bibliothek dafür ab und zu erst weiter, wenn fast alles angekommen ist, was unterwegs war. Aus den
  nächsten beiden `CREDIT`s ergibt sich, wie viel der Laufzeit Warten war und wie viel der Weg selbst. Auf einem langsamen Weg
  kostet das eine Pause; dort wartet sie zuerst einige Sekunden, ob ohnehin einmal fast nichts unterwegs ist.
- **Höchstens 256 Items unterwegs** (seit 0.222, PLANUNG FQ33): Wer bremst, merkt sich zu jedem Item, wann es hinausging. Mehr als 256 darf er
  nicht unterwegs haben, auch wenn die Gegenseite mehr Credits vergibt; sonst bestimmte sie, wie viel Speicher das kostet. Wer die `queue`
  einhält, kommt nie dorthin.
- Was die Bremse über den Weg meldet, ergibt sich aus dem, was die Gegenseite bestätigt: Wer spät bestätigt, lässt ihn langsam aussehen. Eine
  Anwendung, die dasselbe an mehrere sendet, SOLL darum für jeden Empfänger einzeln entscheiden.

**Rechte** sind die gewohnten: Der Aufruf wird zuverlässig geöffnet und dabei geprüft, seine Datagramme gehören zu ihm. Jedes
`NOTIFY` wird einzeln geprüft (8.5). **Größe und Takt** verraten mehr als bei Streams, denn jedes Item ist ein eigenes
Paket. Ab Metadaten-Stufe 1 wird es wie jede Nachricht aufgefüllt.

## 6. Aufrufmodell: ein Grundelement statt vier Typen

muxrpc kennt `async`, `source`, `sink` und `duplex` als getrennte Wire-Typen. Hier gibt
es **eine einzige Struktur: den Aufruf**. Er besteht aus

1. Argumenten,
2. optional einem **Eingabe-Stream** (Aufrufer → Aufgerufener),
3. optional einem **Ausgabe-Stream** (Aufgerufener → Aufrufer),
4. einem **Endergebnis** oder einem **Fehler**.

Welche Teile ein Aufruf hat, legt die Methode im Manifest fest (`kind`, Bitfeld).
Das Wire-Format ist für alle Arten gleich:

| kind | Bits            | entspricht muxrpc | Bedeutung                                |
|------|-----------------|-------------------|------------------------------------------|
| 0    | –               | async             | Argumente → Ergebnis                     |
| 1    | input           | sink              | Argumente + Eingabe-Stream → Ergebnis    |
| 2    | output          | source            | Argumente → Ausgabe-Stream + Ergebnis    |
| 3    | input\|output   | duplex            | beides                                   |
| 4    | notify          | –                 | Argumente, **keine Antwort, keine ID**   |

Gegenüber muxrpc kommen dazu:
- **ein Endergebnis auch bei Streams** (z. B. ein Upload, der am Ende eine Prüfsumme
  liefert, oder Fortschrittsmeldungen mit Ergebnis am Schluss),
- **`notify`** für Aufrufe ohne Antwort (Fire-and-forget), die billigste Nachricht,
- **getrennte Behandlung von Abbruch und Ende**: `DONE` beendet regulär, `ERROR` bricht
  ab (in beide Richtungen, auch durch den Aufrufer),
- **Flusskontrolle pro Aufruf** mit Credits.

In den Sprachen wird das idiomatisch abgebildet: async iterators in JS, Iteratoren
bzw. Channels in Go, `Stream` in Rust. Ein Abbruch durch die Anwendung wird ebenso
idiomatisch ausgelöst: `AbortSignal` in JS, `context` in Go, Verwerfen (`drop`) in Rust.
In Rust endet ein abgebrochener Handler, indem sein Future verworfen wird; Aufräumen geht
dort nur über `Drop`.

**Form der Bibliotheken** (informativ, gleich in allen drei Sprachen):

| | Aufrufer | Aufgerufener (Handler) |
|---|---|---|
| kind 0 | `call(conn, methode, args)` → Ergebnis | `(call) → Ergebnis` |
| kind 4 | `notify(conn, methode, args)`, keine Antwort | `(call)`, Ergebnis verworfen |
| kind 2 | `source(conn, methode, args)` → Items plus Ergebnis | `(call, in, out) → Ergebnis`, `in` ist leer |
| kind 1 | `sink(conn, methode, args, items)` → Ergebnis | `(call, in, out) → Ergebnis`, `out` nimmt nichts an |
| kind 3 | `duplex(conn, methode, args)` → Senden, Schließen, Items, Ergebnis | `(call, in, out) → Ergebnis` |

- Es sind freie Funktionen auf der Verbindung, keine Methoden eines Objekts.
- `methode` ist der Name oder die ID. Über den Namen prüft die Bibliothek das kind
  (6.2) und lehnt einen falschen Aufruf lokal mit 400 ab, ohne zu senden.
- `in` liest die Eingabe bis zu ihrem `DONE`; `out` sendet Items und wartet ohne Credit
  (6.3). Das Ergebnis des Handlers geht als `DONE`, ein Fehler als `ERROR` hinaus.
- Ein eigener Abbruch (Signal, `cancel`, Ende einer Schleife, `drop`) sendet `ERROR 499`.
  Lesen und Senden prüfen den Abbruch vor jedem Schritt; gepufferte Items gehen danach
  nicht mehr an die Anwendung. Das Ergebnis eines abgebrochenen Aufrufs ist der Abbruch.
- Items eines Aufrufs lassen sich nur einmal lesen. Ein Ergebnis, das niemand abholt,
  erzeugt keine Warnung.
- Fehler, die nicht zur Gegenseite gehen (NOTIFY-Handler, alles was als `ERROR 500`
  hinausgeht), meldet ein Hook `onHandlerError(methode, fehler)` zum Protokollieren.
  Ein Absturz des Handlers (Exception, `panic`) geht als `ERROR 500` ohne Text hinaus
  und an den Hook.
- Bei Methoden mit `"delivery": "fast"` (5.7, seit 0.187) sind es dieselben Funktionen; `out` und das Senden des Aufrufers warten dort nie. Ob eine
  Verbindung Datagramme hat, sagt `hasDatagrams(conn)` (Go `HasDatagrams`, Rust `has_datagrams`), in TS immer `false`.
- Mit `streamPace(stream, ms)` staut sich von einem schnellen Stream höchstens so viel auf dem Weg, wie dieser in der angegebenen Zeit
  schafft (5.7, seit 0.215); über QUIC wählt der Sender dann den Stream statt der Datagramme. `streamLine(stream)` sagt, ob der Weg gerade zu
  langsam ist, was er schafft, was wartet und was verfallen ist: Eine Anwendung mit Bild oder Ton sendet dann weniger, bevor etwas fehlt.
  Zu langsam heißt seit 0.219 (PLANUNG FQ30, FQ31): Items brauchen länger als im besten Fall, und beim Sender wartet schon eines mindestens
  die halbe angegebene Zeit, oder dort ist in den letzten 300 ms eines verfallen. Das Erste allein genügt nicht, denn über WLAN und Mobilfunk
  schwankt die Laufzeit auch auf einem freien Weg.
  Bei Datagrammen (Go und Rust) gilt das nicht, denn kein `CREDIT` bestätigt sie. Dort heißt zu langsam seit 0.220 (PLANUNG FQ32): Ein Item
  wartet beim Sender über 30 ms. Oder die Pakete brauchen nach der Messung von QUIC im Mittel über 50 ms länger als im besten Fall, mindestens
  die Hälfte der gesendeten Bytes sind Datagramme, und ein Teil kommt nicht durch: In der letzten Sekunde gingen über 5 % der Bytes und
  mindestens drei Pakete verloren, oder beim Sender verfällt wiederholt ein Item, an dessen Platz schon 5 ms etwas gewartet hat. Jedes davon
  allein kommt auch auf einem freien Weg vor. Ging in den letzten 300 ms kein Datagramm hinaus, zählt das Verlorene nicht: Sonst bliebe die
  Meldung stehen, wenn die Anwendung deswegen gar nichts mehr sendet, und sie finge nie wieder an.
  Ein Handler nimmt `call.stream` (Go `Request.Stream`), in Rust `output_pace` und `output_line`.
- Die untere Ebene (Aufruf über die ID, Stream öffnen, einzelnes Item senden oder lesen)
  bleibt für Werkzeuge und Tests zugänglich.

Pro Sprache:

| | Aufrufer | Handler für Streams | Abbruch |
|---|---|---|---|
| TS | `call(conn, "add", [1, 2])`, `source(…)` ist async iterable mit `.result`, `sink(…, iterable)`, `duplex(…)` mit `send`/`close` | `(call, input, output, signal)` | `AbortSignal`, `cancel()`, `break` |
| Go | `Call(ctx, conn, "add", 1, 2)`; `Source`/`Duplex` liefern einen Stream, gelesen mit `Items(ctx, s)` (`iter.Seq2`), Ergebnis mit `StreamResult`; `Sink(ctx, conn, m, args, iter.Seq)` | `(ctx, req, in, out)` | `ctx`, `break` |
| Rust | `call(&conn, "add", args)`; `source`/`duplex` liefern einen Stream, gelesen mit `stream_recv`, Ergebnis mit `stream_result`; `sink(…, IntoIterator)` oder `sink_open` für Eingaben, die nach und nach entstehen | `(call, input, output)` mit `input_next` und `output_send` | `drop` |

- Der eingehende Aufruf heißt in TS und Rust `Call`, in Go `Request`, weil dort die
  Funktion `Call` den Namen braucht. In Rust heißen Eingabe und Ausgabe des Handlers
  `Input` und `Output`, weil `send` und `recv` dort der Transport belegt.
- Methoden werden als Name oder ID übergeben (TS `string | number`, Go Typparameter
  `string | int | uint64`, Rust ein Enum oder `impl Into`).

### 6.1 Frames

```
NOTIFY = [0, method, args]
CALL   = [1, id, method, args]
ITEM   = [2, id, value]
DONE   = [3, id, ? result]
ERROR  = [4, id, code, ? message]
CREDIT = [5, id, n]
PAD    = [6, bytes]          ; wird ignoriert (Abschnitt 5.3)
```

- Ein leerer `PAD` ist auch die erste Nachricht über eine selbst gewählte Verbindung (5.2,
  seit 0.120), in jeder Metadaten-Stufe.

- `method` ist die numerische Methoden-ID aus dem Manifest des Aufgerufenen.
  IDs < 24 kosten 1 Byte.
- `args` ist immer ein CBOR-Array.
- `id` vergibt der Aufrufer. **Der Initiator verwendet ungerade, der Responder gerade
  IDs** (auch 0). So ordnet jede Seite jeden Frame eindeutig zu.
- `id`, `method`, `code` und `n` sind höchstens 2^53 − 1 (5.4); größere Werte sind ein
  Verbindungsfehler.
- Der Aufrufer gibt eine ID erst frei, wenn er vom Aufgerufenen `DONE` oder `ERROR`
  für diesen Aufruf **erhalten** hat. Erst dann darf er sie neu vergeben. Ein eigenes
  `ERROR` (Abbruch) gibt die ID nicht frei. Der Aufrufer SOLL freie kleine IDs bevorzugt
  wiederverwenden, damit sie 1 Byte kosten.

### 6.2 Ablauf eines Aufrufs

- Der Aufrufer sendet `CALL`.
  - Hat die Methode **kein** Input-Bit, ist die Richtung Aufrufer → Aufgerufener damit
    geschlossen.
  - Mit Input-Bit sendet der Aufrufer `ITEM`s und schließt seine Richtung mit `DONE`
    (ohne Ergebnis) halb.
- Der Aufgerufene sendet bei gesetztem Output-Bit `ITEM`s und beendet den
  **ganzen Aufruf** mit `DONE` (mit Ergebnis) oder `ERROR`, auch wenn die Eingabe noch
  offen ist. Danach eintreffende `ITEM`s des Aufrufers werden verworfen; der Aufrufer
  sendet keine weiteren.
- `DONE` des Aufgerufenen MUSS ein Ergebnis tragen, notfalls `null`. Ein `DONE` des
  Aufgerufenen ohne Ergebnis gilt beim Aufrufer als Ergebnis `null`.
- `ERROR` von **einer beliebigen Seite** beendet den Aufruf. Ein Abbruch durch
  den Aufrufer ist `ERROR` mit Code 499.
- Erhält der Aufgerufene ein `ERROR` des Aufrufers für einen Aufruf, den er noch nicht
  beendet hat, MUSS er mit `ERROR 499` antworten, gleich welchen Code das `ERROR` des
  Aufrufers trägt (z. B. 400 nach einer Credit-Verletzung). Damit bekommt der Aufrufer in jedem
  Fall genau ein abschließendes `DONE` oder `ERROR` und kann die ID danach sicher neu
  vergeben (Abschnitt 6.1). Frames des Aufgerufenen, die vor dieser Antwort eintreffen,
  verwirft der Aufrufer.
- Frames zu unbekannten oder beendeten IDs werden ignoriert, mit Ausnahme von `CALL`
  (Abschnitt 5.1).
- Endet ein Aufruf, während beim Empfänger noch `ITEM`s liegen, die die Anwendung nicht
  abgeholt hat, SOLL er sie zuerst übergeben und danach das Ende bzw. den Fehler melden.
  Ein Fehler verwirft also keine Items, die schon angekommen sind. Ein eigener Abbruch
  verwirft sie.
- Ein `NOTIFY` an eine Methode mit kind ≠ 4 wird still verworfen. Ein `CALL` an eine
  Methode mit kind 4 wird mit `ERROR 400` beantwortet.
- Ein `NOTIFY` hat keine Antwort, auch nicht bei falscher Adresse, fehlender
  Berechtigung oder einem Fehler des Handlers. Ergebnis und Fehler des Handlers DÜRFEN
  nicht gesendet werden; eine Bibliothek SOLL sie lokal melden können (z. B. über einen
  Hook zum Protokollieren). Ruft eine Anwendung eine Methode über ihren Namen auf, SOLL
  die Bibliothek das kind aus dem Manifest prüfen und einen falschen Aufruf lokal
  ablehnen, ohne zu senden.
- Endet die Verbindung, SOLLEN laufende Handler abgebrochen werden, auch die von
  `NOTIFY`s.
- Passt ein Ergebnis nicht in eine Nachricht (Abschnitt 5) oder lässt es sich nicht
  nach 5.4 codieren, sendet der Aufgerufene `ERROR 500`. Große Daten gehen über
  Streams.
- Der genaue Zustandsautomat beider Seiten steht in Anhang E.

Beispiel `echo("hi")`: `CALL [1,5,8,["hi"]]` = 8 Byte, `DONE [3,5,"hi"]` = 6 Byte. In CBOR:

```
CALL [1,5,8,["hi"]] (8 Byte) | Array-Kopf: 1 | Typ (1): 1 | ID (5): 1 | Methode (8): 1 | Argumente (["hi"]): 4
DONE [3,5,"hi"] (6 Byte) | Array-Kopf: 1 | Typ (3): 1 | ID (5): 1 | Ergebnis ("hi"): 3
```

Ablauf eines Abbruchs:

```
Aufrufer                              Aufgerufener
CALL  [1,5,9,[…]]        ──────────▶
                         ◀──────────  ITEM [2,5,…]
ERROR [4,5,499]          ──────────▶
                         ◀──────────  ITEM [2,5,…]   (war schon unterwegs, wird verworfen)
                         ◀──────────  ERROR [4,5,499] (ID 5 ist jetzt frei)
```

### 6.3 Flusskontrolle (Credits)

- Jede Stream-Richtung startet mit **16 Credits**. Jedes `ITEM` verbraucht einen Credit.
  Credits hat also der Aufrufer nur mit Input-Bit und der Aufgerufene nur mit
  Output-Bit; in der Gegenrichtung zählt jede Seite, wie viele Items sie noch annehmen
  muss.
- Ohne Credit darf ein Sender kein `ITEM` senden. Nur Items in Datagrammen brauchen keinen (5.7, seit 0.187).
- Bei einem schnellen Stream mit einer `queue` über 16 vergrößert der Empfänger das Fenster am Anfang einmal auf `queue` (5.7,
  seit 0.214, über QUIC auch bei Datagrammen seit 0.215).
- Der Empfänger vergibt mit `CREDIT [id, n]` neue Credits. Er SOLL das tun, sobald die
  Anwendung die Hälfte des Fensters vom Anfang verarbeitet hat (also 8 Items, auch bei einem größeren; bei einem schnellen
  Stream mit einer `queue` über 16 MUSS er es genau so tun, 5.7), und nur, solange
  die Richtung offen ist: nach dem `DONE` der Eingabe vergibt der Aufgerufene keine
  mehr. Ein `CREDIT` für eine geschlossene oder nicht vorhandene Richtung wird
  ignoriert.
- **Verarbeitet** heißt: an die Anwendung übergeben (z. B. vom Iterator geliefert).
  Credits für Items zu vergeben, die nur im Puffer der Bibliothek liegen, ist nicht
  erlaubt; sonst hätte ein langsamer Leser keinen Gegendruck. Das größere Fenster aus 5.7 ist keine Ausnahme: Es kommt einmal
  am Anfang und nicht für Items, die schon da sind. Holt die Anwendung nichts ab, kommen höchstens `queue` Items, danach
  verfallen beim Sender die ältesten.
- Credits und erlaubte Items sättigen bei 2^53 − 1. So lässt sich kein Zähler durch
  viele `CREDIT`-Frames zum Überlaufen bringen.
- Ein Empfänger, der mehr Items erhält als erlaubt, MUSS den Aufruf mit `ERROR 400`
  abbrechen.

### 6.4 Fehlercodes

| Code | Bedeutung                                 |
|------|-------------------------------------------|
| 400  | Protokollverletzung im Aufruf / ungültige Argumente |
| 403  | keine Berechtigung                        |
| 404  | unbekannte Methode                        |
| 421  | nicht angenommen: Der Aufgerufene hat auf dieser Verbindung schon `$goaway` gesagt (6.6). Der Handler lief nicht; der Aufruf darf auf einer anderen Verbindung oder bei einem anderen Anbieter wiederholt werden, auch wenn er nicht idempotent ist. Auch lokal für neue eigene Aufrufe nach einem `$goaway` (seit 0.111), auch wenn die Verbindung inzwischen zu ist (seit 0.135) |
| 429  | jetzt nicht: zu viele offene Aufrufe (Abschnitt 6.5) oder eine andere Grenze (9.2). Mit dem Text `busy`: Die Prüfung der Rechte hat zu lange gedauert (8.5, seit 0.150). Der Handler lief nicht, der Aufruf darf wiederholt werden |
| 499  | vom Aufrufer abgebrochen                  |
| 500  | Fehler im Handler                         |
| 503  | Ziel nicht erreichbar (Relay, 12.3; Port-Weiterleitung, 12.6) |
| 504  | Höchstdauer des Handlers überschritten oder zu lange ohne Credits (4, 9.2) |
| 502  | Verbindung verloren – **nur lokal**, wird nie gesendet (Abschnitt 5.1) |

Codes 400–599 sind für das Protokoll reserviert. Codes ab 1000 sind frei für
Anwendungen. Codes 0–399, 502 und 600–999 DÜRFEN nicht gesendet werden. Ein Empfänger
behandelt sie wie 500. `message` ist höchstens 1024 Byte lang; ein Sender kürzt längere
Texte an einer Zeichengrenze, und ein Empfänger ebenso (seit 0.171).

### 6.5 Grenzen

- Ein Knoten MUSS die Zahl der gleichzeitig offenen **eingehenden** Aufrufe pro
  Verbindung begrenzen. Empfohlen sind 64. Ein `CALL` über dieser Grenze wird mit
  `ERROR 429` beantwortet, ein `NOTIFY` über dieser Grenze still verworfen.
- Ein Aufruf zählt als offen ab dem `CALL`, bis der Aufgerufene `DONE` oder `ERROR`
  gesendet hat. Ein `NOTIFY` MUSS als offen zählen, solange sein Handler läuft; sonst
  könnte ein Peer mit `NOTIFY`s beliebig viele Handler gleichzeitig starten.
- Ein **Aufrufer** SOLL pro Verbindung nicht mehr als 64 eigene Aufrufe offen haben;
  weitere SOLLEN lokal warten. Sonst bekommt ein gebündelter Burst (5) für alles über
  der Grenze des Gegenübers `ERROR 429`.
  Ein Aufruf, den der Aufrufer selbst abgebrochen hat, SOLL dabei nicht mehr mitzählen, auch wenn die Antwort noch
  aussteht (seit 0.171). Sonst belegt ein Peer, der auf `ERROR 499` nie antwortet, nach und nach alle Plätze. Das Gegenüber
  liest den Abbruch vor dem nächsten `CALL`, seine Grenze wird also nicht überschritten. Höchstens 1024 solche Aufrufe
  dürfen offen bleiben, weitere behalten ihren Platz. Ihre ID bleibt vergeben, bis die Antwort da ist (6.1).
  Über QUIC (5.6, seit 0.174) könnte der nächste `CALL` den Abbruch auf einem anderen Stream überholen. Dort gibt darum
  erst die Antwort den Platz frei, spätestens aber nach 10 s, und ohne Platz bleiben höchstens so viele offen, dass es
  mit den eigenen Aufrufen zusammen nicht mehr als 224 sind.
- Zusammen mit den Credits (Abschnitt 6.3), der Frame-Größe (Abschnitt 5) und dem
  Byte-Budget pro Verbindung (Abschnitt 9.2) ist damit der Speicher begrenzt, den ein
  Peer beim Gegenüber belegen kann. Credits allein reichen dafür nicht: 64 Aufrufe ×
  16 Items × knapp 64 KB wären bis zu 64 MB. Das Byte-Budget von 8 MB ist deshalb
  Pflicht (MUSS), nicht nur Empfehlung.
- Das Byte-Budget DARF die Größe eines Werts schätzen, MUSS dabei aber zählen, was er ungefähr **im
  Speicher** belegt, nicht seine codierte Größe (seit 0.170): Eine leere Map ist auf der Leitung ein Byte
  und im Speicher je nach Sprache 32 bis 200. Über dem Budget liest die
  Verbindung nach der aktuellen Nachricht nicht weiter; es wird also höchstens um eine
  Nachricht (65519 Byte auf der Leitung) überschritten. Items eines beendeten Aufrufs zählen nicht
  mehr: Sie gehören dann der Anwendung.
- **Zurückgestellte Aufrufe** (8.7, 8.10) zählen mit ihren Argumenten und allem, was für sie ankommt, zum Budget
  (seit 0.170). Passt etwas davon nicht mehr hinein, bekommt der Aufruf `ERROR 429` und läuft nicht. Nicht weiter
  zu lesen hülfe hier nicht: Dann kämen auch die Tokens nicht an, auf die er wartet.
- **Was hinausgeht** (seit 0.170), braucht ebenso eine Grenze. Sonst sammelt ein Peer beliebig viel an, der ruft und
  die Antworten nie liest.
  1. Senden DARF den Knoten nie anhalten: Ein Frame kommt in eine Warteschlange, auch wenn der Peer gerade
     nichts abnimmt. Kein anderer Peer, keine Frist und kein Schließen wartet auf ihn.
  2. Warten dort mehr als 1 MiB, SOLLEN weitere Items und `NOTIFY`s der Anwendung lokal warten, auch wenn Credits da sind.
     Beim Aufgerufenen zählt das wie das Warten auf Credits (4).
  3. Warten dort mehr als 16 MiB, liest die Verbindung nicht weiter, bis der Peer etwas abgenommen hat. So weit
     kommt nur, wer die Antworten nicht liest: 64 Antworten und 64 eigene Aufrufe der größten Länge sind zusammen
     8 MiB. Der Wert DARF nicht kleiner sein, sonst können zwei Knoten aufeinander warten.
  4. Nimmt der Transport 30 s lang nichts ab, obwohl etwas wartet, gilt die Verbindung als verloren und schließt hart.
     Der Socket MUSS dabei wirklich zugehen, auch mitten in einer Nachricht.

  Über QUIC (5.6, seit 0.174) zählt zusammen, was auf allen Streams der Verbindung wartet. Über 1 MiB warten aber nur die Items
  eines Aufrufs, auf dessen Stream noch etwas liegt; die anderen senden weiter, jeder eine Nachricht nach der anderen.
  Über 16 MiB liest die Verbindung auf keinem Stream weiter. Verloren ist sie, wenn 30 s lang auf keinem Stream etwas
  abgenommen wird. Was die Bibliothek für QUIC selbst noch hält, weil es nicht bestätigt ist, braucht ebenso eine Grenze
  für die ganze Verbindung, nicht nur je Stream; empfohlen sind 16 MiB und je Stream höchstens zwei Nachrichten mehr.
- Puffer des Transports für noch nicht entschlüsselte Nachrichten SOLLEN klein bleiben
  (wenige Nachrichten), damit das Budget den Speicher wirklich begrenzt.
- **Hinweis für Anwendungen**: Solange das Budget voll ist, kommen auf der ganzen
  Verbindung auch `DONE`, `ERROR` und `CREDIT` anderer Aufrufe nicht an. Wer auf das
  Ergebnis eines anderen Aufrufs derselben Verbindung wartet, bevor er Items abholt,
  blockiert sich selbst. Items also abholen (oder den Stream abbrechen), bevor man
  auf andere Aufrufe wartet. Ein Stream hält höchstens 16 Items (knapp 1 MB); das
  Budget erreichen erst mehr als 8 volle, nicht abgeholte Streams. Ein schneller mit größerem Fenster (5.7) hält
  höchstens 256 Items zu je 1 KB. Schickt eine Gegenseite dort größere, begrenzt sie das Budget.
- Über QUIC (5.6, seit 0.160) gilt der Hinweis nicht: Über dem Budget hören nur die Streams auf zu lesen, deren
  Aufruf selbst Items liegen hat. Alle anderen lesen weiter. Das Budget wird damit höchstens um eine Nachricht
  je offenem Aufruf überschritten.

### 6.6 Schließen

Frames gehen gebündelt über eine Warteschlange hinaus (5). Ein hartes Schließen
(`closeRpc`) verwirft, was dort noch liegt; ein `NOTIFY` kurz davor geht so verloren, denn
es hat keine Antwort, auf die man warten könnte (Befund L21). Jede Implementierung MUSS
darum auch sanft schließen können (`closeRpcGracefully` / `CloseRPCGracefully` /
`close_rpc_gracefully`, mit Frist, Vorgabe 2 s):

1. Was in der Warteschlange liegt, geht noch hinaus.
2. Dann schließt die Seite nur ihre Senderichtung (TCP: FIN). Die Gegenseite liest das
   Ende und schließt wie bei jedem Verbindungsende; erst dann schließt auch diese Seite.
   So geht nichts verloren, was die Gegenseite noch schickt, und kein Reset verwirft
   Daten, die unterwegs sind.
3. Kommt das Ende nicht bis zur Frist, schließt sie hart.

Über QUIC (5.6, seit 0.160) geht zuerst hinaus, was für die Aufrufe bereitliegt. Dann beendet die Seite die Streams der
Aufrufe, die noch offen sind, und zuletzt den ersten Stream. Liest die Gegenseite dessen Ende, wartet sie noch bis zu 2 s auf
Antworten, die auf anderen Streams unterwegs sind, und beendet dann die Verbindung.

**`$goaway`** (seit 0.111; ID 2^20, 7.1): Vor dem sanften Schließen sagt eine Seite an, dass
sie auf dieser Verbindung keine Aufrufe mehr annimmt. So geht kein Aufruf verloren, der gerade
unterwegs ist. Es ist ein `NOTIFY` mit einem Grund, höchstens eines je Richtung:

| Grund | Name | Wann |
|---|---|---|
| 0 | Ende | Der Knoten oder das Programm beendet die Verbindung |
| 1 | Leerlauf | Idle-Timeout (5, 9.2) |
| 2 | doppelt | eine andere Verbindung zum selben Peer wird bevorzugt (5.2) |
| 3 | Grenze | eine Grenze (9.2) ist erreicht |
| 4 | direkt | eine direkte Verbindung ersetzt die über ein Relay (5.2, 12.1) |

- Der Grund sagt nur, wie schnell es sich lohnt, neu zu verbinden (12.1). Ein unbekannter,
  fehlender oder falscher Grund zählt wie 0.
- **Nach dem eigenen `$goaway`** beantwortet eine Seite jeden neuen `CALL` mit `ERROR 421`,
  auch `$ping`, und startet keinen Handler. Das prüft sie vor der Grenze für offene Aufrufe
  (6.5) und vor der Zulassung (8.10). Neue `NOTIFY`s verwirft sie. Laufende Aufrufe beider
  Richtungen gehen normal zu Ende. Zurückgestellte Aufrufe (8.7, 8.10) liefen noch nicht: Sie
  bekommen mit dem eigenen `$goaway` sofort `ERROR 421` (seit 0.129).
- **Nach dem `$goaway` der Gegenseite** bedient sie deren Aufrufe weiter, bis sie selbst
  `$goaway` sagt. Zurückgestellte bekommen `ERROR 421`, wenn die Gegenseite nicht mehr zugelassen werden
  kann (8.10, seit 0.135).
- In beiden Fällen beginnt sie auf dieser Verbindung nichts Neues: Eigene neue Aufrufe enden
  lokal mit `421`, auch solche, die noch auf einen freien Platz warten (6.5). Nur der eigene
  `$ping` (5) geht weiter. Das gilt auch, wenn die Verbindung nach dem `$goaway` schon zu ist (seit
  0.135): Der Aufruf ging nie hinaus und darf woanders laufen. `502` heißt, dass er vielleicht lief.
- **Reihenfolge** (seit 0.135): Das eigene `$goaway` geht erst hinaus, wenn alle eigenen `CALL`s
  gesendet sind, die davor begannen. Sonst hielte die Gegenseite die Verbindung für fertig.
- **Über QUIC** (5.6, seit 0.160) kann das `$goaway` einen `CALL` trotzdem überholen. Darum nennt es als zweites
  Argument, wie viele `CALL`s die Seite auf dieser Verbindung gesendet hat, ohne `$ping`. Die Gegenseite hält die
  Verbindung erst für fertig, wenn so viele da sind. Fehlt einer, wartet sie wie auf eine Seite, die `$goaway` nicht
  kennt.
- **Schließen**: Ist nichts mehr offen (Aufrufe beider Richtungen, auch zurückgestellte, und
  laufende `NOTIFY`-Handler), sind alle Antworten auf dem Weg und ist das `$goaway` der Gegenseite da,
  schließt die Seite sofort sanft wie oben. Fehlt es, weil die Gegenseite `$goaway` nicht kennt, schließt sie nach 2 s ohne
  offene Aufrufe und ohne Verkehr. Eine Gegenseite ohne `$goaway` verwirft das `NOTIFY` (6.2).
- Ein Responder sendet sein `$goaway` wie jeden eigenen Frame erst nach der ersten
  Transportnachricht des Initiators (4).
- `closeRpcGracefully` sendet zuerst `$goaway` mit Grund 0. Wer laufende Aufrufe abwarten
  will, nimmt `goawayRpc` (TS), `GoawayRPC` (Go) bzw. `goaway_rpc` (Rust) mit Grund und
  längster Wartezeit.
- **Knoten beenden** in zwei Schritten (seit 0.152):
  1. Der Knoten nimmt keine Verbindungen mehr an und sendet `$goaway` mit Grund 0 auf allen, die er angenommen
     hat. Dann wartet er, bis kein eingehender Aufruf der Anwendung (gezählt wie `open` in 12.5) und kein
     `NOTIFY`-Handler mehr läuft, höchstens `closeWaitS` Sekunden (9.2, 11.4; Standard 2). So lange dürfen die
     Handler selbst noch andere Knoten suchen und aufrufen. Läuft nichts, entfällt das Warten.
  2. Danach geht `$goaway` mit Grund 0 auf alle übrigen Verbindungen, mit höchstens 2 s für laufende Aufrufe und nicht mehr als
     dem Rest von `closeWaitS`. Dann schließt er sanft und zuletzt hart.

  Offene Holds, `node.load.watch`, Port-Weiterleitungen (12.6, seit 0.153) und Abos der Admin-API halten das Beenden
  nicht auf.
- Hartes Schließen (`closeRpc`) und Verbindungsfehler (5.1) senden kein `$goaway`.

Weiter gilt für das sanfte Schließen:

- Ein Transport ohne halbes Schließen (Named Pipe des lokalen Transports unter Windows,
  11.1) schließt nach Schritt 1 ganz; was geschrieben ist, kommt trotzdem an (der Knoten
  leert seinen Pipe vor dem Trennen).
- Offene Aufrufe enden wie bei jedem Verbindungsende lokal mit `502` (6.2). Wer ihre
  Ergebnisse braucht, wartet vorher auf sie.
- Sanft schließen heißt: Die Frames sind hinaus, nicht, dass der Handler lief. Wer das
  wissen muss, nimmt einen Aufruf (kind 0) statt `NOTIFY`.
- Werkzeuge (z. B. der Befehl `alligator`) SOLLEN am Ende sanft schließen.

## 7. Manifest

- Das Manifest beschreibt die Methoden, die ein Knoten anbietet:
  `[* [name, id, kind]]`, **sortiert nach `name`** (bytewise UTF-8), deterministisch
  codiert (5.4).
- Namen und IDs MÜSSEN eindeutig sein. Ein Name ist nicht leer, gültiges UTF-8 und
  beginnt nicht mit `$` (7.1). Namen SOLLEN nur aus ASCII-Buchstaben (`A–Z`, `a–z`),
  Ziffern (`0–9`) und den Zeichen `_ . : / -` bestehen und höchstens 128 Byte lang sein; nur solche Namen lassen
  sich mit Tokens einzeln freigeben (8.3). IDs liegen zwischen 8 und 2^53 − 1, außer
  2^20 bis 2^21 − 1 (dem Protokoll vorbehalten, 7.1, seit 0.84). Der Empfänger MUSS
  ein Manifest ablehnen, das nicht streng nach Namen sortiert ist oder diese Regeln
  verletzt. Hinweis: In JS vergleichen `<` und `sort()` UTF-16-Einheiten; außerhalb der
  BMP (z. B. Emoji) weicht das von der Reihenfolge nach UTF-8-Bytes ab.
- `manifest-hash = BLAKE2s-256(manifest-bytes)[0..16]`. Das leere Manifest ist `80`
  mit dem Hash `fc8447d55641beee0c65d385e8d8539a`.
- Ein Knoten, der nichts anbietet, hat das leere Manifest und sendet im HELLO dessen
  Hash. Einen besonderen Wert für „kein Manifest“ (etwa 16 Nullbytes) gibt es nicht:
  Lädt das Gegenüber dann `$manifest`, passt das Ergebnis nicht zum Hash, und es MUSS
  die Verbindung schließen. Bibliotheken SOLLEN den Hash des leeren Manifests als
  Standard im HELLO setzen und ein HELLO mit falscher Länge des Hashes mit einer
  klaren Meldung ablehnen statt nur „Handshake fehlgeschlagen“.
- Ein Aufrufer lädt das Manifest des Gegenübers nur, wenn er den Hash noch nicht
  kennt, und erst vor dem ersten eigenen Aufruf. Er MUSS den Hash prüfen und SOLL
  Manifeste dauerhaft nach Hash zwischenspeichern. Passt das Ergebnis von `$manifest`
  nicht zum Hash aus dem HELLO, MUSS er die Verbindung schließen. Ein Knoten SOLL für alle seine
  Verbindungen einen gemeinsamen Zwischenspeicher haben (seit 0.184, vorher einen je Verbindung), nach
  Peer-ID und Hash und nur im Speicher (Grenzen in 9.2).
- Beschreibungen, Usage-Texte usw. gehören **nicht** ins Manifest. Werkzeuge (CLI)
  holen sie bei Bedarf über eine eigene Methode.
- Methoden-IDs vergibt der Aufgerufene. Er SOLL sie stabil halten (neue Methoden hinten
  anhängen), damit Caches lange gültig bleiben. Häufig genutzte Methoden SOLLEN IDs
  < 24 bekommen.

### 7.1 Reservierte Protokoll-Methoden

Namen mit `$` sind Protokoll-Methoden mit festen IDs. Sie stehen nicht im Manifest.
Die IDs **0–7 sind für Protokoll-Methoden reserviert**. Anwendungsmethoden beginnen
bei ID 8. Damit bleiben 16 IDs mit 1 Byte (8–23) für Anwendungen. Seit 0.84 (PLANUNG
EL22) gehören auch die IDs **2^20 bis 2^21 − 1** (1 048 576 bis 2 097 151) dem Protokoll:
Ein Manifest mit so einer ID ist ungültig (7), die Bibliotheken lehnen sie schon beim Start
eines Dienstes ab, und ein Aufruf einer solchen ID ohne definierte Methode gibt `ERROR
404`. 2^20 hat `$goaway`, 2^20 + 1 `$fast`; die nächste Protokoll-Methode bekommt 2^20 + 2.

| ID | Name          | kind | Argumente                   | Ergebnis                         | Berechtigung |
|----|---------------|------|-----------------------------|----------------------------------|--------------|
| 0  | `$manifest`   | 0    | `[]`                        | bstr: Manifest-Bytes             | immer¹       |
| 1  | `$token`      | 0    | `[token-ref]`               | `[token-bytes, ? seal, ? root-pq-key, ? mandates]` (Abschnitte 8.11, 8.13; `mandates` seit 0.204) | wer es sehen darf (8.7, seit 0.175) |
| 2  | `$lookup`     | 0    | `[peer-id]`                 | `[* address-record]`             | wie Anwendungsmethoden (Abschnitt 8) |
| 3  | `$revocations`| 2    | `[root-id, since: uint]` | Items: Einträge mit `seq > since`, aufsteigend; Ergebnis: höchste `seq`, `null` bei unbekanntem Root (8.8) | immer¹ (mit Rate-Limit) |
| 4  | `$describe`   | 0    | `[? sprache: tstr]` (`sprache` seit 0.146) | Map: Name → Beschreibung (7.2)   | immer¹       |
| 5  | `$present`    | 0    | `[[* token-ref]]`           | `null` (nach der Prüfung)        | immer        |
| 6  | `$ping`       | 0    | `[]`                        | `null` (4)                       | immer        |
| 7  | `$invite`     | 0    | `[code: bstr .size 16, ? back: [root-id, token-result]]` (`back` seit 0.85) | `[root-id, token-result]` (2, seit 0.84) | immer², nur über das Netz und nur mit `invite` (11.4) |
| 2^20 | `$goaway`   | 4    | `[? reason: uint, ? calls: uint]` (6.6) | – (keine Antwort)                | immer (seit 0.111) |
| 2^20 + 1 | `$fast` | 4    | `[* methode: uint, * [methode: uint, queue: 1..256, ? ordered: bool, * any]]` (5.7; Einträge mit `queue` seit 0.201, `ordered` seit 0.202) | – (keine Antwort)                | immer (seit 0.187) |

¹ Im geschlossenen Modus (Abschnitt 8.10) erst, wenn der Peer zugelassen ist.
² Auch vor der Zulassung, mit eigenen Bremsen (9.2).

- Ein Aufruf einer reservierten ID ohne definierte (oder noch nicht umgesetzte) Methode
  wird mit `ERROR 404` beantwortet. `$manifest` mit Argumenten ≠ `[]` wird mit `ERROR 400`
  beantwortet, ebenso `$describe` mit etwas anderem als `[]` oder einem Text von höchstens
  35 Byte.
- `$token` mit etwas anderem als genau einer `bstr` von 16 Byte und `$present` mit etwas
  anderem als einer Liste solcher `bstr` werden mit `ERROR 400` beantwortet. Kennt der
  Knoten die Referenz bei `$token` nicht als eigenes Token, antwortet er mit `ERROR 404`.
  Wer keine Tokens sehen darf (8.7), erfährt das nicht: Im offenen Modus bekommt er immer `ERROR 403`, sonst wartet
  der Aufruf auf die Zulassung.
- `$revocations` mit etwas anderem als `[bstr, uint]` wird mit `ERROR 400` beantwortet.
  Ein Knoten ohne Speicher für Widerrufe antwortet mit `ERROR 404`.
- `$lookup` mit etwas anderem als genau einer gültigen Peer-ID (1) wird mit `ERROR 400`
  beantwortet. Den **eigenen** Record bekommt jeder Peer, der den Knoten aufrufen darf
  (im geschlossenen Modus erst nach der Zulassung); fremde Records nur mit dem Recht
  `$lookup` (`right("$lookup")` oder ein passendes `right_prefix`, 8.3; sonst `ERROR 403`
  und ein Eintrag `forbidden` im Audit-Log, zu lange geprüft wie in 8.5). Ist der gesuchte
  Peer direkt mit dem Knoten verbunden, fragt er diesen nach dessen eigenem Record, übernimmt
  ihn und gibt ihn weiter (**ein Hop**, nie weiter). Das tut er auch, wenn er schon einen Record
  gespeichert hat (2), denn die Adressen ändern sich, z. B. sobald der Peer eine Reservierung beim Relay hat;
  dann aber höchstens einmal in der Sekunde und mit höchstens 2 s Wartezeit (seit 0.196, PLANUNG CI33). Kommt
  keine Antwort oder ist der Peer nicht verbunden, gilt der gespeicherte. Gefragt wird nur über Verbindungen in
  Frage, auf denen er schon senden darf (Responder erst nach der ersten
  Transportnachricht des Initiators, 4); sonst wartete die Frage bis zur Frist. Ohne
  Record ist das Ergebnis `[]`. Der Empfänger prüft jeden Record (2) und nimmt nur den
  zur gesuchten Peer-ID.
- `$invite` (seit 0.84, 2, PLANUNG EL9–EL12) gibt es nur bei einem Knoten mit `invite`
  und nur über TCP oder ein Relay; sonst und über den lokalen Transport `ERROR 404`.
  Meldungen (gleich in allen Implementierungen): `400` `[code, ? back]`, `arguments too
  large` (CBOR der Argumentliste über 32 Byte, mit `back` über 12 288 Byte; geprüft vor den
  Typen), `code must be 16 bytes`, `back must be [root-id, token-result]` (seit 0.85; vorher
  `back must be a token-result`), `back rejected: <grund>`; jede Ablehnung `403` `invite`;
  die Bremsen `429` `too many invite attempts`. `back` ist das Gegen-Token (2, PLANUNG
  EL15, IC1); ohne Bit `mutual` übergeht A es. `token-result` wie bei `$token` (8.11).
- `$goaway` (seit 0.111, 6.6, PLANUNG VM11) verarbeitet ein Knoten immer, auch vor der
  Zulassung und ohne Prüfung der Rechte. Ein zweites auf derselben Verbindung übergeht er. Als
  `CALL` gibt die ID wie jede ohne Methode dieser Art `ERROR 404`.
- `$fast` (seit 0.187, 5.7) gilt für die Verbindung, auf der es kommt. Ein zweites übergeht der Knoten ohne weitere Arbeit, ebenso Einträge, die
  weder eine ID noch von der Form `[methode, queue, ? ordered]` sind, und alles nach dem 1024. Eintrag; beide Arten zählen dabei
  zusammen. Was in einem Eintrag nach `ordered` steht, übergeht er; so kann später etwas dazukommen. Ein Eintrag mit `queue`
  macht eine Methode nicht schnell, das tut nur ihre ID. Ältere Knoten kennen `$fast` nicht und verwerfen es still; sie
  senden weiter zuverlässig. Knoten von 0.187 bis 0.200 übergehen die Einträge mit `queue`; bei ihnen wartet ein Item, und
  Überholtes verwerfen sie. Entwurf 0.201, der nie veröffentlicht war, übergeht nur die mit `ordered`.
- `$describe` liefert die Beschreibungen, die nicht ins Manifest gehören (Abschnitt 7),
  z. B. für eine CLI oder den Admin. Ein Knoten DARF eine leere Map liefern. Mit einer Sprache
  kommen `desc` und `usage` in dieser Sprache, soweit es sie gibt (7.2, seit 0.146).
- **Präfixe des Knotens** (0.64): Namen, die mit `admin.` oder `node.` beginnen,
  gehören dem Knoten selbst: `admin.` für die Verwaltung (11.1), `node.` für Funktionen
  des Knotens, die berechtigte Peers nutzen (`node.load.*`, 12.5; `node.nat.*` und
  `node.relay.*`, 12.2–12.4; `node.conn.hold`, 12.1, seit 0.102, ID 82; `node.dht.info`, 2.4,
  seit 0.128, ID 90; `node.dht.join`, 2.3, seit 0.129, ID 91; `node.forward.open`, 12.6, seit 0.153, ID 93; `node.key.sync`, 2.6, seit 0.156, ID 94; `node.invite.renew`, 2, seit 0.86, ID 66; `node.invite.changed`, 2, seit 0.211, ID 98; `node.devices.revoke`, `node.devices.lost` und `node.invite.gone`, 2, seit 0.94, IDs 75–77). Eigene Methoden einer
  Anwendung DÜRFEN nicht so beginnen; die Bibliotheken lehnen sie beim Start des Knotens
  ab. Alle anderen Namen, z. B. `load`, `load.datei` oder `nodes.liste`, sind frei.
  Ein **Gateway**, das Methoden anderer Knoten weiterreicht, gibt deren
  Anwendungsmethoden unter demselben Namen weiter; `admin.*` und `node.*` eines anderen
  Knotens nur unter einem eigenen Vorsatz wie `storage-1/node.load.get`, denn unter dem
  bloßen Namen antwortet immer der Gateway selbst (z. B. mit seiner eigenen Last). Tun
  gleichnamige Anwendungsmethoden zweier gebündelter Knoten Verschiedenes, gibt er sie
  ebenfalls mit Vorsatz weiter; tun sie dasselbe, unter einem Namen und verteilt (12.5).
  **Ein Name ist kein Herkunftsnachweis** (0.65): Jeder Knoten kann eine Methode
  `storage-1/node.load.get` oder `image.render` anbieten. Wer antwortet, steht nur über die
  Peer-ID fest (Noise, 4); welchen Knoten ein Aufrufer vertraut, regeln Roots und Tokens
  (8, 8.10). Bei der Lastverteilung wählt der Aufrufer deshalb nur unter Anbietern, die er
  zulässt: eine feste Liste oder Gruppen unter `must`, die ein Token eines eigenen Roots
  belegt (12.5, 0.95).
- Mit `$present` reicht ein Peer während einer laufenden Verbindung weitere Tokens nach
  (Abschnitt 8.7). Die Referenzen gelten zusätzlich zu denen aus dem HELLO. Der Knoten
  antwortet erst, wenn er die Tokens geholt und geprüft hat (Ergebnis `null`). Gilt
  eines, ist der Peer danach schon zugelassen (8.10); Aufrufe direkt nach der Antwort
  werden nicht mehr zurückgestellt. Wer die Antwort nicht abwartet, bekommt über QUIC vielleicht
  `ERROR 403`: Dort kann ein späterer Aufruf `$present` überholen (5.6).

### 7.2 Beschreibungen und Argument-Schemas

`$describe` liefert pro Methodenname:

```
description = {? "desc": tstr, ? "usage": tstr,
                ? "args": schema,     ; immer ein Tupel, weil args ein Array ist
                ? "item": schema,     ; Items des Ausgabe-Streams (kind 2, 3)
                ? "input": schema,    ; Items des Eingabe-Streams (kind 1, 3)
                ? "result": schema,
                ? "idempotent": bool, ; mehrfach ausführen schadet nicht (12.1, 12.5)
                ? "needs": needs,   ; must, should, important (12.5)
                ? "delivery": "fast", ; nur der neueste Wert zählt (5.7), nicht bei kind 0; seit 0.187
                ? "queue": 1..256,    ; so viele Items dürfen warten (5.7), nur mit delivery und bei kind 1 bis 3; seit 0.201
                ? "ordered": bool,    ; false: auch überholte Items (5.7), nur mit delivery und bei kind 1 bis 3; seit 0.202
                ? "replacedBy": name, ; so heißt die Methode, die man stattdessen nimmt (7.3); seit 0.212
                ? "deprecated": bool, ; true: Der Knoten nimmt die Methode bald weg (7.3); seit 0.212
                ? "timeoutS": 0..86400} ; Höchstdauer in s, 0 = nie (4)
```

Ein **Schema** ist eine kleine CBOR-Beschreibung, keine vollständige CDDL:

```
schema = {"t": typ, ? "opt": bool, ? "min": zahl, ? "max": zahl,
          ? "items": schema, ? "fields": {* tstr => schema}, ? "values": schema,
          ? "elems": [* schema], ? "enum": [* any], ? "desc": tstr,
          ? "media": medientyp / [+ medientyp]}
typ    = "str" / "bytes" / "int" / "uint" / "float" / "bool" / "null" / "any"
       / "array" / "map" / "struct" / "tuple" / "enum" / "peer-id" / "union"
medientyp = tstr   ; RFC 6838 in Kleinbuchstaben, Untertyp darf "*" sein: "image/png", "image/*"
```

- `min`/`max` begrenzen bei `str`, `bytes`, `array` und `map` die Länge, bei Zahlen den
  Wert. Ein Wert vom Typ `float` kann als Ganzzahl ankommen (5.4); die Prüfung MUSS für
  `float` auch Ganzzahlen annehmen. `items` gilt für `array`, `fields` für `struct` (Map mit festen
  String-Schlüsseln), `values` für `map`, `elems` für `tuple` und `union`. `opt` markiert ein
  Feld bzw. Element als optional.
- **`union`** (0.62): Ein Wert hat eine von mehreren Formen; `elems` zählt sie auf (z. B.
  ein Bild als Bytes oder eine Adresse als Text). Er passt, wenn er zu einer der Formen
  ohne Verstoß passt, sonst ist der Grund `type` an der Stelle der Union (kein Pfad in
  eine Form hinein). Danach gilt `enum` der Union selbst, `min`/`max` gelten nur in den
  Formen. Ein Werkzeug lässt erst die Form wählen.
- **`media`** (0.62, nur bei `bytes`): Formate, die eine Methode annimmt oder liefert, als
  Medientyp oder Liste davon. Das ist ein Hinweis für Werkzeuge und Handler: Der Knoten
  prüft den Inhalt nicht (das Format zu prüfen ist Sache des Handlers). Ein Werkzeug
  SOLL nur passende Dateien anbieten und eine Datei vor dem Senden prüfen, an ihren
  ersten Bytes, sonst am Medientyp des Systems oder an der Endung.
- **Prüfung** (normativ, `vectors/schema.json`): Ergebnis ist der **erste Verstoß** mit
  Pfad und Grund. An jeder Stelle prüft der Knoten erst den Typ, dann `enum`, dann
  `min`/`max`, dann die Kinder: Arrays und Tupel nach Index, Maps und Structs nach ihren
  Schlüsseln in der Reihenfolge von W5 (5.4, bytewise nach der CBOR-Codierung), bei
  Structs die Schlüssel aus `fields` und aus dem Wert zusammen. Gründe: `type`, `enum`,
  `min`, `max`, `missing` (Pflichtfeld bzw. -element fehlt), `unknown` (Feld bzw. Element
  zu viel), `work` (zu viele Schritte, siehe unten).
  - `str`: `min`/`max` zählen UTF-8-Bytes, nicht Zeichen.
  - `int`/`uint` nehmen nur Ganzzahlen (`-0` ist Gleitkomma, W3), `float` beides.
    `min`/`max` vergleichen exakt über Ganzzahl und Gleitkomma; NaN erfüllt keine Grenze.
  - `struct` ist streng: Schlüssel nur Text, ein Schlüssel außerhalb von `fields` ist
    `unknown`. `map` nimmt Schlüssel nach W5 (Text oder Ganzzahl); für Schlüssel gibt es
    kein Schema. Wer später Schlüssel ergänzen will, nimmt `map`.
  - `tuple`: `opt` nur am Ende; ein Element nach den `elems` ist `unknown`.
  - `enum` vergleicht die kanonische Codierung und DARF auch neben einem anderen Typ
    stehen.
  - Fehlt `t` oder ist der Typ unbekannt, passt kein Wert (`type`).
  - **Schritte** (MUSS, seit 0.171): Eine Prüfung hat höchstens 1 000 000 Schritte (9.2); der Schritt darüber ist der
    Verstoß `work` an der Stelle, an der sie gerade ist, auch mitten in einer `union`. Mit `validate` (9.3) kommen Schema und
    Wert vom Peer, und eine `union` mit tausend Formen auf jedem von 60 000 Elementen hielte ein Programm sonst
    lange an. Jeder Wert, der gegen ein Schema geprüft wird, zählt 1, dazu: 1 je Eintrag, wenn der Wert eine Map ist; 1 je
    8 Schlüssel des Schemas; 1 je Eintrag in `fields` und in `elems` des Schemas (nicht bei `union`, dort zählt
    jede geprüfte Form selbst); mit `enum` 1 je 64 Byte der Codierung des Werts, gezählt beim Vergleich. Geteilt wird abgerundet.
- **Schemas selbst prüfen** (SOLL, `vectors/schema.json`, `wellformed` und `describes`):
  Eine Bibliothek prüft jede Beschreibung schon beim Anlegen des Dienstes und legt ihn
  mit einem kaputten Schema nicht an. Erster Fehler in dieser Reihenfolge: kein Map
  (`schema`); `t` fehlt, ist kein Text oder unbekannt (`t`, Pfad `….t`); dann die
  Schlüssel nach W5: unbekannt oder für den Typ nicht erlaubt (`key`; `items` nur bei
  `array`, `values` nur bei `map`, `fields` nur bei `struct`, `elems` nur bei `tuple`),
  falscher Wert (`value`: `opt` kein bool, `min`/`max` keine Zahl, `desc` kein Text,
  `enum` kein Array, `fields` kein Map mit Text-Schlüsseln, `elems` kein Array), Kinder
  rekursiv, im Tupel ein Pflichtelement nach einem optionalen (`opt`; in einer Union
  gilt diese Regel nicht); zuletzt `t = "enum"` ohne `enum` und `t = "union"` ohne
  oder mit leerem `elems` (`missing`). `media` nur bei `bytes` (sonst `key`), als
  gültiger Medientyp oder nicht leere Liste davon (sonst `value`). In der Beschreibung prüft sie `args`, `item`, `input`
  und `result`; `args` MUSS ein Tupel sein. Meldung wie 9.3 mit dem Schlüssel als Wurzel,
  z. B. `args.elems[1]: opt`.
- Dasselbe Schema prüft der Knoten vor dem Handler (Abschnitt 9.3). Werkzeuge wie der
  Admin erzeugen daraus Formulare.

**Texte in mehreren Sprachen** (seit 0.146, PLANUNG MB): `desc` und `usage` einer Methode und jedes
`desc` in ihren Schemas DÜRFEN beim Anlegen des Dienstes statt eines Textes eine Map Sprache → Text
sein. Übertragen wird nie die Map: Der Knoten setzt an jeder Stelle einen Text ein, die Antwort hat
also immer das Format oben. Namen von Methoden und Feldern, Werte aus `enum` und Fehlermeldungen
werden nicht übersetzt.

```
text = tstr / {+ sprache => tstr}     ; nur im Dienst, z. B. {"en": "greets", "de": "begrüßt"}
sprache = tstr .size (1..35)          ; BCP 47: "de", "de-CH", "zh-Hant"
```

- **Frage**: `$describe [sprache]`. `[]` und eine leere Sprache geben den **Standardtext**.
- **Auswahl** (normativ, `vectors/schema.json`, `texts` und `answers`), für jeden Text einzeln:
  1. ein Text ohne Map gilt für jede Sprache;
  2. die genaue Sprache;
  3. die Sprache ohne ihren letzten Teil, so oft es geht: `zh-Hant-TW`, `zh-Hant`, `zh`;
  4. der Standardtext: `en`, sonst die erste Sprache im Alphabet (bytewise, klein geschrieben).

  Groß und klein zählt dabei nicht (nur ASCII). Eine andere Region derselben Sprache gilt nicht: Aus
  `de` wird nie `de-CH`. Eine unbekannte Sprache ist kein Fehler.
- **Grenze**: Die Sprache der Frage hat höchstens 35 Byte (`asks` in den Vektoren). Ist sie länger, kein
  Text oder kommen mehr Argumente, antwortet der Knoten mit `ERROR 400` ohne Meldung. Ihre Form prüft er sonst nicht.
- **Ältere Knoten** antworten auf jedes Argument mit `ERROR 400`. Der Fragende fragt dann noch einmal
  mit `[]`. Weil `en` dasselbe gibt wie `[]`, SOLL er für Englisch gleich `[]` senden.
- **Prüfung beim Anlegen**: Die Map ist nicht leer (sonst `value`). Ihre Schlüssel haben die Form
  `[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*` und höchstens 35 Byte, und keiner kommt doppelt vor, wenn groß
  und klein nicht zählt (sonst `key`). Ihre Werte sind Texte (sonst `value`). Die Sprache steht im
  Pfad: `desc.de: value`. In der Beschreibung prüft die Bibliothek erst `timeoutS`, dann `delivery` (nur der Text `fast`, sonst `delivery: value`; seit 0.187), dann `queue` (eine Ganzzahl von 1 bis 256,
  sonst `queue: range`; ohne `delivery` `queue: delivery`; seit 0.201), dann `ordered` (ein Bool, sonst `ordered: value`; ohne `delivery`
  `ordered: delivery`; seit 0.202), dann `deprecated` (ein Bool, sonst `deprecated: value`), dann `replacedBy` (ein Name nach 7.3,
  sonst `replacedBy: value`; beide seit 0.212), dann `desc` und
  `usage`, dann die Schemas.
- **Datenschutz**: Die Sprache sagt etwas über den Menschen, der fragt (13.1). Ein Programm DARF sie nur
  senden, wenn ein Mensch die Beschreibungen ansieht (App, `alligator node methods`). Der Verteiler (12.5)
  und `alligator types` (11) fragen immer mit `[]`.

### 7.3 Methoden ändern und umbenennen

Seit 0.212 (PLANUNG MV1). Der Name ist der dauerhafte Schlüssel einer Methode: Aufrufer finden über ihn die ID, und Tokens,
Gruppen und `access.datalog` nennen ihn. Eine Methode umzubenennen heißt darum: eine neue anbieten und die alte wegnehmen.

**Was ohne neuen Namen geht.** Aktualisiert werden SOLLEN zuerst alle Knoten, die die Methode anbieten, danach die Aufrufer.

| Änderung | Aufrufer, der sie nicht kennt |
|---|---|
| Argument am Ende dazu, mit `opt`; neues Feld mit `opt` in einem `struct` der Argumente | merkt nichts |
| Argumente dürfen mehr als bisher (`min`, `max`, `enum`, `union`, `opt`) | merkt nichts |
| Neues Feld in einem `struct` oder neues Element am Ende eines `tuple` in Ergebnis oder Items | merkt nichts, Code von `alligator types` übergeht es (11) |
| ID | merkt nichts, er liest das Manifest neu (7) |

Alles andere stört ältere Aufrufer und SOLL einen neuen Namen bekommen: ein neues Pflichtargument, ein Feld weniger, ein anderer
Typ, ein neuer Wert in einem `enum` oder eine neue Form in einer `union` des Ergebnisses, ein anderer `kind` und jede andere
Bedeutung. Üblich ist der alte Name mit der Fassung am Ende: `shop.order`, dann `shop.order.v2`.

**Übergang.** Der Knoten SOLL die alte Methode neben der neuen weiter anbieten, unter ihrer bisherigen ID. Hat sich nur der Name
geändert, genügt dafür `renamedFrom` (TS), `RenamedFrom` (Go) bzw. `renamed_from` (Rust): derselbe Handler und dieselbe
Beschreibung unter dem alten Namen, dazu `replacedBy`. In `method` steht für den Handler der Name, der aufgerufen wurde.

- **`replacedBy`** nennt die Methode, die man stattdessen nimmt: 1 bis 128 Byte aus ASCII-Buchstaben, Ziffern und `_ . : / -`. Sie MUSS
  eine andere Methode desselben Dienstes sein, sonst legt ihn die Bibliothek nicht an (`replacedBy: method`). **`deprecated`** sagt, dass
  die Methode ohne Nachfolger wegfällt; neben `replacedBy` ist es nicht nötig.
- **Nur ein Hinweis für Menschen.** Bibliotheken und Werkzeuge DÜRFEN NICHT von selbst die andere Methode aufrufen: Der Hinweis kommt
  vom Knoten, und sie kann etwas anderes tun. Ein Werkzeug DARF `replacedBy` nur zeigen, wenn die Form stimmt und der Name im Manifest
  des Knotens steht. Der Befehl `alligator` zeigt den Hinweis in `node methods` und, wenn ein Mensch zusieht, nach `node call`; die App
  zeigt ihn bei der Methode; `alligator types` kennzeichnet die Funktion als veraltet.
- **Rechte** gelten je Name. Ein Token mit `right("shop.order")` deckt `shop.order.v2` nicht, und umgekehrt; `replacedBy` gibt keine
  Rechte. Mit `right_prefix("shop.")` oder einer Gruppe erreichen die Besitzer neue Fassungen ohne neues Token. Bei einer Gruppe trägt
  der Knoten den neuen Namen in `access.datalog` ein. Rechte SOLLEN deshalb über Präfixe und Gruppen vergeben werden.
- **Dauer**: Die alte Methode SOLL bleiben, bis die Tokens, die nur sie nennen, abgelaufen oder ersetzt sind (höchstens 90 Tage, 8.8).
- Ein **Versionsfeld** im Protokoll oder eine Aushandlung gibt es nicht. Das Manifest zeigt, was ein Knoten kann.

## 8. Berechtigungen: Biscuit-Tokens

Rechte werden als **Biscuit-Tokens** (Biscuit v3, Datalog) vorgelegt und vom
aufgerufenen Knoten **lokal und offline** geprüft. Es gibt keine replizierten
Gruppen- oder Identitätsdatenbanken mehr.

### 8.1 Rollen

- **Root**: stellt Tokens aus (z. B. der Admin eines Netzes). Im Profil `classic` ist
  ein Root ein Ed25519-Schlüssel, im Profil `pq` ein **hybrider Root** aus Ed25519- und
  ML-DSA-65-Schlüssel (Abschnitt 8.11). Jeder Knoten konfiguriert eine Liste
  vertrauenswürdiger Roots. Der eigene Schlüssel gehört implizit dazu; im Profil `pq`
  leitet ein Knoten dafür auch einen ML-DSA-65-Schlüssel aus seinem Seed ab
  (`ξ = HKDF(seed, "alligator/2 mldsa", 32 Byte)`, FIPS 204 `KeyGen_internal(ξ)`).
  Ein Root der Liste KANN einen **Bereich** haben (Methoden-Präfixe und Gruppen, 8.12);
  ohne Bereich kann er alle Rechte vergeben. Der eigene Schlüssel hat nie einen Bereich.
- **Holder**: der Peer, für den ein Token ausgestellt ist (seine Peer-ID).
- **Authorizer**: der aufgerufene Knoten. Er prüft jeden `CALL` und `NOTIFY`.
- **Rechte gibt es nur über Tokens.** Eine Liste von Peers mit Vollzugriff ohne Token
  („Friends“) gibt es nicht. Wer einem Peer alles erlauben will, z. B. einem eigenen
  Gerät, stellt mit dem eigenen Schlüssel als Root ein Token mit `right_prefix("")`
  und Ablauf aus. So gelten auch dafür Ablauf, Widerruf und das PQ-Siegel.
- **Ausnahme: lokaler Zugang.** Aufrufe über den lokalen Transport (11.1) sind ohne
  Token erlaubt. Das ist eine feste Regel des Knotens, keine konfigurierbare Liste.

### 8.2 Profil

- Die Biscuit-Signaturen MÜSSEN Ed25519 sein. Biscuit kennt keine PQ-Signaturen; den
  PQ-Schutz liefert das Siegel (Abschnitt 8.11).
- Tokens DÜRFEN nur Sprachmittel aus **Datalog v3.0** (Block-Version 3) verwenden:
  Facts, Rules, `check if`, Strings, Integer, Bytes (`hex:`), Datumswerte,
  `.starts_with()` und `.contains()`. So bleibt die Kompatibilität mit allen
  Biscuit-Bibliotheken am größten. `check all` (ab v3.1), `reject if` (ab v3.3) und
  Third-Party-Blöcke (ab v3.2) sind für eine spätere Version vorgesehen.
  Byte-Literale werden klein geschrieben (`hex:ed01…`).
- **So geschrieben bleibt ein Token in v3.0**: Die Parser von Rust und JS wählen sonst
  Sprachmittel aus v3.1 oder v3.3.

  | statt | so |
  |---|---|
  | `$a == $b` (v3.3) | `$a === $b` |
  | `$a != $b`, `$a !== $b` (v3.1, v3.3) | `!($a === $b)` |
  | `["a", "b"]` (Array, v3.3) | `{"a", "b"}` (Menge) |
  | `A \|\| B` (v3.3) | `A or B` zwischen zwei Abfragen eines Checks |
  | `$a + 5 < $b` (seit 0.161 verboten) | `$a < $b - 5` |
- Ein Authorizer MUSS Tokens ablehnen, die einen Block mit einer anderen Version als 3
  enthalten. Die Bibliotheken für Rust und JS können neuere Versionen lesen, die für Go
  nicht. Ohne diese Regel würde dasselbe Token je nach Sprache anders entschieden.
  Geprüft wird das Feld `version` jedes Blocks im Protobuf, selbst und nicht über den
  Datalog-Parser: Rust und JS schreiben z. B. einen Block mit `!=` als Version 6.
  **Die Version allein reicht nicht**: Rust und JS schreiben `["a", "b"]` als Array
  (Term-Feld 9, v3.3) in einen Block mit Version 3. Darum werden zusätzlich alle Felder
  geprüft (Positivliste unten).
- **Vorprüfung** (vor der Bibliothek, in allen Implementierungen gleich): Ein Token wird
  ignoriert, wenn es größer als 4 KB ist, mehr als 8 Blöcke hat, ein Block nicht
  Version 3 hat, ein Protobuf-Feld nicht zu Datalog v3.0 gehört oder ein einzelnes Feld
  doppelt vorkommt (Grenzen in 9.2).
  Erst danach sieht die Biscuit-Bibliothek das Token und prüft die Signaturen.
  Die Positivliste entspricht dem Schema von `biscuit-go` v2.2.3. Varints haben
  höchstens 10 Byte (negative Integer brauchen alle 10) und höchstens 64 Bit, das zehnte
  Byte ist also höchstens 1:

  | Nachricht | erlaubte Felder (Nummer, Typ) |
  |---|---|
  | Biscuit | 2 `authority` und 3 `blocks` (SignedBlock), 4 `proof` (Bytes) |
  | SignedBlock | 1 `block` (Block), 2 `nextKey` (PublicKey), 3 `signature` (Bytes) |
  | PublicKey | 1 `algorithm` (Varint, nur 0 = Ed25519), 2 `key` (Bytes) |
  | Block | 1 `symbols`, 2 `context` (Bytes), 3 `version` (Varint), 4 Facts (Fact), 5 Rules (Rule), 6 Checks (Check) |
  | Fact | 1 Prädikat (Predicate) |
  | Rule | 1 Kopf und 2 Rumpf (Predicate), 3 Ausdrücke (Expression) |
  | Check | 1 Abfragen (Rule) |
  | Predicate | 1 Name (Varint), 2 Terme (Term) |
  | Term, **genau ein Feld** | 1 Variable, 2 Integer, 3 String, 4 Datum, 6 Bool (Varint), 5 Bytes (Bytes), 7 Menge (Set) |
  | Set | 1 Elemente (Term ohne Feld 7); nicht leer, alle mit derselben Feldnummer |
  | Expression | 1 Operationen (Op) |
  | Op, **genau ein Feld** | 1 Wert (Term), 2 unär, 3 binär |
  | unär, binär | 1 Art (Varint): unär 0–2, binär 0–7 und 10–14 |

  Ein Feld, das nicht in der Liste steht, ein zu großer Wert für `algorithm` oder eine
  Art, eine leere Menge oder eine Menge mit gemischten Typen: Fehler `token-version`.
  Ein Feld mit falschem Wire-Typ oder ein Term bzw. eine Op ohne genau ein Feld:
  `token-format`. Grund: Protobuf überspringt unbekannte Felder still. `biscuit-go`
  würde so ein `check all` (v3.1, Feld `kind` im Check) als `check if` lesen und
  Signaturen Dritter (Feld 4 im SignedBlock) übergehen; leere oder gemischte Mengen
  lehnt es ab, biscuit-auth nicht.
  Feld 1 `rootKeyId` im Biscuit ist seit 0.161 nicht mehr erlaubt (`token-version`): Alligator braucht es nicht,
  keine Signatur schützt es, und so konnte jeder aus einem Token beliebig viele mit eigener `token-ref` machen (TK6).
  **Verbotene Operationen** (seit 0.161, `token-version`): `.matches()` (8), `+` (9, fügt auch Texte zusammen), `.intersection()` (15)
  und `.union()` (16) gehören zu v3.0, aber eine einzige davon kann beliebig lange dauern, und biscuit-auth sieht erst danach wieder auf die
  Uhr. Mit einem regulären Ausdruck in einem Token von 432 Byte stand ein Knoten in JS 58 s lang, und den Check kann
  jeder Holder selbst anhängen (8.6). Mit `.starts_with()`, `.ends_with()`, `.contains()`, Vergleichen, `-`, `*` und `/` lässt sich sagen, was ein Token braucht.
- **Kein Feld doppelt** (seit 0.145): Mehrfach vorkommen dürfen nur die Listen, also
  `blocks` im Biscuit, `symbols`, Facts, Rules und Checks im Block, Rumpf und Ausdrücke
  einer Rule, die Abfragen eines Checks, die Terme eines Prädikats, die Elemente einer
  Menge und die Operationen eines Ausdrucks. Jedes andere Feld steht auf jeder Ebene
  höchstens einmal, sonst `token-format`. Grund: Von einem doppelten Feld nimmt Protobuf
  das letzte, und bei `block` ist nur dieses signiert. Ein Authorizer, der Holder, Gruppen
  oder Symbole selbst aus dem Protobuf liest und dabei das erste nimmt, würde einem Inhalt
  glauben, den niemand signiert hat.
- Wer Tokens ausstellt oder einschränkt, MUSS danach dieselbe Prüfung auf das Ergebnis
  anwenden, denn nicht jeder Parser lehnt Sprachmittel nach v3.0 schon beim Schreiben ab.
- Tokens werden binär (Protobuf) übertragen, nicht base64.

### 8.3 Vokabular

**Facts im Authority-Block** (vom Root ausgestellt, nur diese gewähren Rechte):

| Fact                       | Bedeutung                                              |
|----------------------------|--------------------------------------------------------|
| `holder(hex:…)`            | **Pflicht.** Peer-ID (34 bzw. 68 Byte, Abschnitt 1), an die das Token gebunden ist |
| `right("echo")`            | erlaubt genau diese Methode                            |
| `right_prefix("contacts.")` | erlaubt alle Methoden mit diesem Präfix (`""` = alle)  |
| `group("admins")`          | Mitgliedschaft in einer Gruppe (Rechte siehe 8.4)      |

Ablauf als Check im Authority-Block:
`check if time($t), $t < 2027-06-30T00:00:00Z;`

Stellt es ein Partner mit einer Vollmacht aus, steht dahinter, von wem sie ist (8.13, seit 0.207):
`check if mandate(hex:…);`

Tokens SOLLEN höchstens 90 Tage gültig sein (Abschnitt 8.8). Knoten MÜSSEN eine
synchronisierte Uhr haben. Wer Tokens ausstellt, SOLL beim Beginn der Gültigkeit
mindestens 5 min Reserve lassen. Der Authorizer setzt `time` ohne Korrektur auf die
eigene Uhrzeit (zur Absicherung der Uhr siehe Abschnitt 9.5).

**Facts, die der Authorizer für jeden Aufruf setzt:**

| Fact                  | Inhalt                                                       |
|-----------------------|--------------------------------------------------------------|
| `peer(hex:…)`         | per Noise authentifizierte Peer-ID des Aufrufers             |
| `node(hex:…)`         | eigene Peer-ID                                               |
| `method("…")`         | Methodenname                                                 |
| `kind(n)`             | kind der Methode (0–4)                                       |
| `time(…)`             | aktuelle Zeit in ganzen Sekunden, UTC (`2027-01-01T00:00:00Z`) |
| `arg(i, v)`           | i-tes Argument (i < 16), wenn es sich abbilden lässt (unten) |
| `group_right(g, m)`, `group_prefix(g, p)` | lokale Gruppenrechte (siehe 8.4)         |
| `mandate(hex:…)`      | Root-ID des Ausstellers der Vollmacht, unter der das Token gefragt wird (8.13, seit 0.207); sonst fehlt er |

**Abbildung der Argumente**: Nur die ersten 16 Argumente werden zu `arg`-Facts, und nur
diese Werte (5.4):

| Wert | Fact | sonst kein Fact |
|---|---|---|
| `int` | Integer | −2⁶³ (vorsorglich: das Literal liest nicht jeder Parser gleich) und Werte außerhalb von 64 Bit |
| `bool` | `true` / `false` | – |
| `bytes` | `hex:…` | leere Bytes (seit 0.161: `hex:` ohne Ziffer liest nicht jeder Parser) |
| `str` | `"…"` | mehr als 1024 Byte UTF-8, oder mit `"`, `\`, U+0000–U+001F oder U+007F (Datalog-Strings haben keine Escapes, die Parser unterscheiden sich darin) |
| `float`, `null`, Array, Map | – | immer |

Ein Argument ohne Fact ist kein Fehler; ein Check, der es braucht, ist dann nicht
erfüllt. Ein Methodenname, der nicht den Regeln für Namen unten entspricht (auch der
leere), ergibt keine Facts: Der Aufruf ist dann nicht erlaubt.

**Namen in Tokens**: Die Strings in `right`, `right_prefix`, `group` und in
Einschränkungen (8.6) bestehen nur aus ASCII-Buchstaben, Ziffern und `_ . : / -` und
sind höchstens 128 Byte lang (`right_prefix("")` ist erlaubt). Einzige Ausnahme ist der
Name `$lookup` (7.1, seit 0.100): Er darf in `right` und in Einschränkungen stehen, und
ein Aufruf von `$lookup` ergibt die Facts mit `method("$lookup")`. „Buchstabe“ heißt hier
ausdrücklich ASCII: Die Unicode-Klassen der Sprachen unterscheiden sich (Rust zählt mit
`is_alphabetic` andere Zeichen als `\p{L}` in JS und Go), und jede Laufzeit bringt eine
andere Unicode-Version mit. Wer Tokens ausstellt, MUSS
andere Namen ablehnen, statt sie zu escapen; so kann kein Name den Datalog-Text
verändern. Werkzeuge SOLLEN den Datalog-Text selbst zusammensetzen und keine
Platzhalter der Bibliothek verwenden (`biscuit-wasm` 0.7.0 bricht bei Bytes und Datum
mit einem WASM-Panic ab, A.5).

Tokens SOLLEN keine Klarnamen, E-Mail-Adressen oder anderen direkten Kennungen von
Personen enthalten (13.4). Gruppen- und Rechtenamen beschreiben Rollen, nicht Personen.

Facts aus Attenuation-Blöcken gewähren **keine** Rechte, weil Authorizer-Policies
standardmäßig nur dem Authority-Block und dem Authorizer selbst vertrauen.
Attenuation-Blöcke können nur einschränken (mit `check if`).

### 8.4 Gruppen

Die Zuordnung „Gruppe → Methoden“ liegt **lokal beim Knoten**. Das Token bestätigt nur
die Mitgliedschaft. Ändern sich die Rechte einer Gruppe, muss kein Token neu
ausgestellt werden.

Die Gruppenrechte stehen in einer Datei `access.datalog` (11.4). Sie enthält nur
Facts dieser zwei Arten und Kommentare:

```
access    = *(leer / kommentar / fact)
fact      = ("group_right" / "group_prefix") "(" string "," string ")" ";"
string    = DQUOTE name DQUOTE           ; name wie in 8.3, ohne Escapes
kommentar = "//" bis zum Zeilenende      ; Leerraum: Leerzeichen, Tab, CR, LF
```

- Bei `group_right` und als Gruppe ist der Name nicht leer; `group_prefix("g", "")`
  gibt der Gruppe alle Methoden.
- Regeln, Checks, Policies und andere Facts sind nicht erlaubt. Ein Knoten liest die
  Datei mit einem eigenen kleinen Parser, nicht mit dem Parser der Biscuit-Bibliothek,
  damit alle Implementierungen sie gleich verstehen, und übergibt dem Authorizer einen
  kanonischen Text (ein Fact pro Zeile, `group_right("g", "m");`).
- Höchstens 10 000 Facts. Ein Fehler nennt die Zeile; der Knoten startet dann nicht.
- **Ein Name, eine Bedeutung** (0.95): Ein Gruppenname bedeutet im ganzen Netz dasselbe:
  im Token die Mitgliedschaft (8.3), hier die Rechte der Gruppe, im Bedarf eines
  verteilten Aufrufs die Auswahl (12.5). Hat ein Knoten `group_right("zone:ch", …)`,
  bekommt jedes Token mit `group("zone:ch")` dort diese Rechte. Gruppen, die nur
  beschreiben, wo ein Knoten steht oder wofür er zählt (Zonen), bekommen deshalb hier
  keine Rechte; ihre Mitgliedschaft steht am besten in einem eigenen, schmalen Token
  (nur `holder`, `group`, Ablauf), getrennt von den Tokens mit Rechten. Eine
  Organisation als Gruppe darf zugleich Rechte haben.
- Tokens eines Roots mit Bereich bestätigen nur die Gruppen seines Bereichs, für die
  Rechte hier (nie für `admin.*`) wie für den Nachweis in 12.5 (8.12, seit 0.96).

### 8.5 Authorizer-Policies (normativ)

```
allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;
```

- `holder($p)` bindet das Token an den Peer. Ein Biscuit ist sonst ein Bearer-Token:
  Wer es kopiert, könnte es benutzen. Weil Noise den Peer authentifiziert, nützt ein
  gestohlenes Token ohne den passenden privaten Schlüssel nichts.
- Alle `check if` im Token (Ablauf, Einschränkungen) MÜSSEN erfüllt sein.
- Hat ein Peer mehrere Tokens, wird jedes einzeln geprüft. Der Aufruf ist erlaubt,
  sobald eines zu `allow` führt. Ohne Token ist kein Aufruf erlaubt, außer über den
  lokalen Transport (8.1).
- Für die Protokoll-Methoden gilt die Spalte „Berechtigung“ in Abschnitt 7.1.
- Für Tokens eines Roots mit Bereich prüft der Authorizer zuerst im Code die Methode und
  wertet sie dann mit eigenen Policies aus (8.12).
- Lässt sich die Auswertung eines Tokens nicht beginnen oder endet sie mit einem Fehler, gewährt es für diesen Aufruf
  keine Rechte. Ein Fehler der Biscuit-Bibliothek DARF weder die Verbindung noch den Knoten beenden (seit 0.161).
- Ein nicht erlaubter `CALL` wird mit `ERROR 403` beantwortet, ein nicht erlaubter
  `NOTIFY` still verworfen.
- **Zu lange geprüft** (seit 0.150): Erlaubt kein Token den Aufruf und endete die Prüfung mindestens eines
  Tokens, weil sie zu lange dauerte (9.2), wird ein `CALL` mit `ERROR 429` und dem Text `busy` beantwortet statt mit
  `403`: Ob das Recht fehlt, weiß der Knoten dann nicht. Ausgeführt wurde nichts, der Aufrufer darf es also
  immer noch einmal versuchen, ein Verteiler auch bei einem anderen Anbieter (12.5). Ein `NOTIFY` wird auch dann
  still verworfen. Zu viele Facts oder Iterationen geben weiter `403`, denn sie hängen nicht von der Last ab.
- Tokens sind an den Peer gebunden, nicht an eine Verbindung: Die Tokens aller
  Verbindungen eines Peers gelten zusammen (höchstens 8, 9.2). Sie fallen weg, wenn
  die letzte Verbindung des Peers geschlossen ist (im Token-Cache aus 8.7 bleiben sie).
- Ein Authorizer KANN die Entscheidung pro (Peer, Methode) bis zu 60 s
  zwischenspeichern, aber nicht länger, als das nächste seiner Tokens noch gilt (Ende eines Tokens, 8.10;
  seit 0.200, PLANUNG RE3). Nur ein Ablauf in anderer Form kann dadurch bis zu 60 s nachwirken. Ein Widerruf
  wirkt sofort.
- Nicht zwischengespeichert werden:
  - Entscheidungen für einen Peer, von dessen Tokens irgendein Block das Prädikat
    `arg` verwendet. Das wird beim Laden des Tokens einmal statisch geprüft (Symbole
    der Blöcke, Feld 1 im Block).
  - Ablehnungen, bei denen eine Laufgrenze (9.2) erreicht wurde. Welche Grenze zuerst
    greift, hängt von Bibliothek und Last ab (`biscuit-go` zählt Facts erst nach einer
    ganzen Iteration und läuft darum eher in die Zeitgrenze); sonst gälte ein Zufall
    60 s lang.
- Ein neues Token (HELLO, `$present`) leert den Cache für den Peer, ein neuer Widerruf
  den ganzen Cache. Der Cache hat eine feste Obergrenze (10 000 Einträge).
- Die Auswertung MUSS begrenzt sein (Abschnitt 9.2: Blöcke, Facts, Iterationen, Zeit), auch innerhalb einer
  einzigen Regel. Erreicht die Auswertung eines Tokens eine Grenze, gewährt es für diesen Aufruf keine
  Rechte.

**Roots mit Bereich**: 8.12.

### 8.6 Einschränkung durch den Holder (Attenuation)

Ein Holder kann sein Token offline weiter einschränken, z. B. für einen Prozess, der
nur Lesezugriff braucht:

```
check if method($m), {"echo", "lb.addrs"}.contains($m)
      or method("contacts.put"), arg(0, $k), {hex:…, hex:…}.contains($k);
check if time($t), $t < 2026-12-21T00:00:00Z;
```

Mehrere `check if` gelten alle gleichzeitig. Alternativen werden mit `or` innerhalb
eines Checks geschrieben. Im Beispiel sind `echo` und `lb.addrs` erlaubt, außerdem
`contacts.put` mit einem der beiden Schlüssel, und das nur bis zum 21.12.2026.
Mengen werden mit `{…}` geschrieben, nicht mit `[…]` (8.2).

Das Token bleibt an denselben Holder gebunden. Eine **Weitergabe an einen anderen
Schlüssel** ist nicht vorgesehen: Neue Tokens stellt ein Root aus. Mehrstufige
Delegation (Holder A → Peer B) über Third-Party-Blöcke, die A signiert, ist für eine
spätere Version geplant.

### 8.7 Übertragung und Caching

- `token-ref = BLAKE2s-256(token-bytes)[0..16]`
- Das HELLO enthält nur `token-ref`s, nicht die Tokens selbst. Weitere Tokens kann ein
  Peer während der Verbindung mit `$present` nachreichen (Abschnitt 7.1).
- **Beide Seiten legen vor** (0.95): Ein Knoten setzt die Referenzen seiner eigenen Tokens
  (`held/`, 11.4) als Initiator ins HELLO_I und als Responder ins HELLO_R, je Verbindung
  neu; ein Token, das mit `admin.tokens.put` dazukommt, legt er auf offenen Verbindungen
  mit `$present` vor (11.1), wo es zur Auswahl gehört (nächster Punkt). Seit 0.221 (PLANUNG CI45) gilt das
  auch mit Root-ID und für das Token einer angenommenen Einladung, dort auf allen außer der, über die es kam. Und
  entsteht eine Verbindung, während ein Token dazukommt, steht es nicht in ihrem HELLO: Der Knoten legt es vor, sobald sie offen ist. Sonst
  wiese die Gegenstelle ihn dort nach der Frist ab (8.10). So kann auch der Initiator die Tokens des Responders prüfen,
  z. B. die Gruppen eines Anbieters bei der Lastverteilung (12.5).
- **Auswahl je Gegenstelle** (seit 0.97, PLANUNG EL26): Ein Knoten nennt einer Gegenstelle
  P nur die eigenen Tokens, die bei P gelten können: zuerst die einer Einladung, deren
  einladender Knoten oder eines von dessen eigenen Geräten P ist (`held/<ref>.from`, 11.4,
  ohne die als `lost` gemeldeten), dann die ohne `.from`; eines, dessen `.from` nur andere
  Knoten nennt, nie. Höchstens 8, so viele `token-ref`s fasst das HELLO ab Metadatenstufe 1
  (4). Dieselbe Auswahl gilt für HELLO_I, für HELLO_R (sobald HELLO_I die Peer-ID nennt),
  für `$token` und für das Vorlegen mit `$present`; zur eigenen Verbindung mit einem Relay
  gehört die Auswahl für das Relay. Sonst könnte ein Knoten mit mehr als 8 Tokens nicht
  mehr wählen, und jede Gegenstelle erführe die Referenzen aller seiner Tokens.
- **Wer die Tokens eines Knotens sieht** (seit 0.175, PLANUNG GZ14): Sie sagen, was er darf und zu welchen Gruppen er gehört.
  Ein Knoten beantwortet `$token` darum nur
  - einem Peer, den er selbst angerufen hat (Noise-Initiator): Sonst könnte er sich dort nicht ausweisen, und dessen Peer-ID hat er
    selbst gewählt;
  - einem Peer, der bei ihm die Bedingung der Zulassung erfüllt (8.10): mit einem gültig signierten, nicht widerrufenen Token oder als
    bekannter Peer. Das gilt auch im offenen Modus;
  - für ein Token, das er diesem Peer auf dieser Verbindung selbst mit `$present` vorgelegt hat. So kann ein offener Dienst sich
    ausweisen, bevor er einen Anrufer ohne Token zurückruft.

  Jeden anderen behandelt er wie bei jedem Aufruf vor der Zulassung: Er stellt `$token` zurück (8.10); im offenen Modus antwortet er
  mit `ERROR 403`, sobald die Tokens aus dem HELLO geladen sind. Von selbst (11.1) legt er ein neues Token nur vor, wem er seine Tokens
  auch zeigt. Über den lokalen Transport ändert sich nichts. Die `token-ref`s im HELLO sieht weiter jeder mit dem `appKey`: Sie verraten
  keine Rechte, aber wie die Peer-ID, dass es derselbe Knoten ist.
- Wer eine Einladung angenommen hat (`$invite`), SOLL danach die Tokens aus HELLO_R holen, die ihm noch fehlen (seit 0.175): Der
  einladende Knoten zeigt sie erst jetzt, und bestätigt ein Mensch die Einladung, dauert das oft länger als die Wartezeit unten.
- Bis die Tokens aus dem HELLO geladen oder abgelehnt sind, stellt der Knoten CALLs
  zurück (außer `$present` und einem `$token`, das der Peer sehen darf), in beiden Modi und höchstens bis zur Frist
  der Zulassung (8.10). Sonst entscheidet der Zufall, ob ein Aufruf, den erst ein
  solches Token erlaubt, `403` bekommt. NOTIFYs werden nicht zurückgestellt.
- Kennt der Authorizer eine Referenz nicht, ruft er beim Peer `$token(token-ref)` auf.
  Er MUSS den Hash prüfen und SOLL das Token (mit Siegel) dauerhaft unter seiner
  Referenz speichern. Der Hash geht nur über `token-bytes`.
  Auf alle Antworten zusammen SOLL er höchstens dreimal die Zeit bis zur Zulassung warten (9.2, seit 0.171) und danach
  ohne die fehlenden Tokens weitermachen. Sonst hält ein Peer, der nicht antwortet, alles auf, was auf seine
  Tokens wartet, zum Beispiel die Weitergabe des Netzschlüssels (2.6).
- Ab der zweiten Verbindung kosten Rechte damit nur noch 17 Byte pro Token.
- Ein Authorizer MUSS Größenlimits prüfen, bevor er ein Token deserialisiert, und
  Signaturen erst danach prüfen (Vorprüfung in 8.2, Grenzen in Abschnitt 9.2).
- Beim Vorlegen prüft der Authorizer in dieser Reihenfolge: Vorprüfung (8.2), schon
  vorhanden (gleiche `token-ref`), Zahl der Tokens des Peers (9.2), Signatur eines
  vertrauenswürdigen Roots oder eines Partners mit Vollmacht (8.13), noch einmal schon vorhanden (seit 0.161: dieselben Revocation-IDs aller
  Blöcke in derselben Reihenfolge, 8.8; dieselben Blöcke lassen sich mit anderen Bytes schreiben), Widerruf (8.8), im Profil `pq` das Siegel (8.11), zuletzt
  ob `holder` im Authority-Block die Peer-ID des Vorlegenden enthält. Ein Token eines
  anderen Peers zählt nicht (es belegt keinen Platz und lässt nicht zu). Den Holder
  liest der Knoten ohne Auswertung aus dem Protobuf: Facts `holder` mit genau einem
  `bytes`-Term im Authority-Block.
- Aus dem HELLO und aus `$present` holt der Knoten höchstens `tokensPerPeer` Referenzen
  (9.2), gern parallel; Referenzen, die nicht 16 Byte lang sind, übergeht er. Scheitert
  ein einzelnes Token (`ERROR 404`, falscher Hash, abgelehnt), zählt nur dieses nicht.
- Legt ein Peer, der die Bedingung der Zulassung nicht erfüllt (8.10), auf einer Verbindung 16 Tokens vor, die der Knoten ablehnt
  (Form, Root, Vollmacht, Signatur, Siegel, Holder), holt der Knoten von ihm keine weiteren (seit 0.207, 9.2) und beantwortet
  `$present` mit `ERROR 429`. Sonst ließe jeder mit dem `appKey` den Knoten ohne Ende Signaturen prüfen.
- Gespeichert werden nur Tokens, die alle Prüfungen beim Vorlegen bestanden haben. Der
  Speicher ist nicht vertrauenswürdig: Ein Token aus dem Speicher wird bei jedem
  Vorlegen wieder vollständig geprüft (Root, Vollmacht, Widerruf, Siegel, Holder). Format auf der
  Platte in 11.4. Token- und Manifest-Cache haben eine feste Obergrenze und
  verdrängen die am längsten nicht benutzten Einträge (Abschnitt 9.2).
- Zählt für ein gespeichertes Token keine Vollmacht mehr (`mandate` oder `root`), holt der Knoten es noch einmal beim Peer: Der
  hat vielleicht eine neuere (seit 0.204, 8.13).
- Von einem Bündel speichert der Knoten nur, was er geprüft hat (seit 0.207): das Token, sein Siegel, die Vollmachten, die er
  aufgenommen hat, und ML-DSA-65-Schlüssel, die zum Hash in der Root-ID passen. Was ein Peer sonst dazulegt, verwirft er; es käme
  sonst mit dem Token zu anderen Knoten. Siegel, Schlüssel und Vollmachten haben feste bzw. höchste Größen (8.11, 8.13); ein Bündel
  mit anderen ist ungültig.

### 8.8 Widerruf

- Jeder Block hat eine **Revocation-ID**: seine Signatur (Ed25519, 64 Byte).
- Ein Root veröffentlicht Widerrufe als nur wachsende Liste. Jeder Eintrag ist signiert,
  mit `external_aad = "alligator/2 revoke"` (wird nicht übertragen):
  - Profil `classic`: `COSE_Sign1 { payload: [root-id, seq: uint, revocation-id, until:
    uint] }`, Ed25519.
  - Profil `pq`: `COSE_Sign` mit **zwei** Signaturen über dieselbe Payload, Ed25519
    und ML-DSA-65. Beide MÜSSEN gültig sein. Ein Eintrag ist rund 3,5 KB groß und wird
    nur einmal pro Knoten übertragen.
  - Header: Der protected Header jeder Signatur enthält nur den Algorithmus, `{1: -8}`
    (EdDSA) bzw. `{1: -49}` (ML-DSA-65); unprotected Header und der protected Header
    des `COSE_Sign` selbst sind leer. Die Ed25519-Signatur steht zuerst. ML-DSA-65
    signiert die `Sig_structure` aus RFC 9052 ohne eigenen Kontext. Hinweis: −49 stammt
    aus draft-ietf-cose-dilithium und wird angepasst, falls die IANA eine andere Nummer
    vergibt.
  Knoten holen neue Einträge inkrementell über `$revocations(root-id, since)`.
- **Prüfung** (MUSS, `vectors/revocation.json`): Die Payload ist genau `[bstr, uint,
  bstr .size 64, uint]`, deterministisch codiert (neu codiert byte-gleich; eine `seq`
  als Gleitkommazahl ist ungültig), `seq` und `until` höchstens 2^53−1, und ihre
  `root-id` ist der konfigurierte Root. Die Ed25519-Signatur wird nach der Regel in 1
  geprüft. Der unprotected Header ist eine leere Map, die
  protected Header sind genau `a1 01 27` bzw. `a1 01 38 30`. Im Profil `pq` ist der
  protected Header des `COSE_Sign` eine leere `bstr`, es gibt genau zwei Signaturen in
  der Reihenfolge Ed25519, ML-DSA-65, und der ML-DSA-Schlüssel passt zum Hash in der
  Root-ID. Ein Knoten ohne ML-DSA-65 MUSS Einträge im Profil `pq` als ungültig
  behandeln.
- **Ergebnisse** beim Aufnehmen eines Eintrags: `ok` (neu, gespeichert, die
  Revocation-ID geht in den Authorizer), `known` (schon vorhanden), `conflict` (seit 0.200, PLANUNG RE5: Die `seq` ist
  schon für eine andere Revocation-ID vorhanden; der Eintrag wird nicht gespeichert, siehe 11.3), `expired`
  (`until` vorbei: nicht gespeichert, hebt aber die höchste bekannte `seq`), `root` (Root
  nicht konfiguriert, auch kein Partner mit Vollmacht), `full` (seit 0.204: Von einem Partner sind schon so viele da, wie der
  Knoten höchstens behält, 8.13; der Eintrag bleibt unbekannt und kommt später noch einmal), `invalid`. `full` und ein
  byte-gleich vorhandener Eintrag (`known`) stehen vor der Prüfung der Signaturen fest (seit 0.207), damit eine Liste, die immer
  wieder kommt, keine Arbeit macht.
- `until` ist der späteste Ablauf des widerrufenen Tokens (Unix-Zeit in Sekunden). Danach
  ist das Token ohnehin ungültig, und jeder Knoten SOLL den Eintrag löschen (13.3). So
  wächst die Liste nicht für immer. Der Root MUSS `until` mindestens auf den Ablauf des
  Tokens setzen, sonst würde es nach dem Löschen wieder gültig. Für ein Token ohne
  Ablauf setzt er `until = 0`; solche Einträge werden nie gelöscht. Werkzeuge SOLLEN
  `until` aus dem Ablauf im Authority-Block nehmen (Einschränkungen können ihn nur
  verkürzen) und `0` setzen, wenn sie das Token nicht kennen, sondern nur die
  Revocation-ID, oder wenn der Ablauf in einer Prüfung mit mehreren Möglichkeiten (`or`) steht: Dann kann das Token
  danach noch gelten (seit 0.200, PLANUNG RE4).
- `seq` MUSS pro Root bei 1 beginnen und um genau 1 steigen. Ein Knoten verwirft einen
  Eintrag, dessen `seq` er schon kennt. Er merkt sich pro Root die **lückenlose**
  `seq`: die höchste, bis zu der er jede `seq` kennt; abgelaufene (`expired`) und nach
  `until` gelöschte zählen als bekannt. Kommt `seq` 7 vor 6 an (z. B. über
  `admin.revocations.put`), bleibt die lückenlose `seq` bei 5, bis 6 da ist.
- Enthält ein Token eine widerrufene ID, ist es ungültig. Ein Widerruf eines späteren
  Attenuation-Blocks trifft nur die eingeschränkte Kopie.
- **Wessen Widerruf zählt** (seit 0.204, PLANUNG DK23): Die Liste eines Roots trifft die Tokens und Vollmachten (8.13), die er
  selbst unterschrieben hat. Die Liste eines Roots ohne Bereich (8.12) trifft alles, auch die Tokens anderer Roots und Partner. Der
  Knoten merkt sich darum zu jeder ID, wer sie widerrufen hat. Bekommt ein Root einen Bereich oder verliert er ihn, gilt das sofort
  auch für seine Widerrufe. Was eine Anwendung selbst widerruft, ohne signierten Eintrag, trifft alles.
- **Einen Partner als Ganzes widerrufen** (seit 0.207, 8.13): Statt einer Signatur steht in `revocation-id` dann
  `SHA-512("alligator/2 partner" ‖ partner)`, mit der Root-ID des Partners.
- Ein Widerruf gilt ab dem nächsten Aufruf.
- **Laufende Streams** (seit 0.200, PLANUNG RE1): Solange ein Stream einer Methode der Anwendung oder des Knotens läuft
  (`admin.*`, `node.*`, auch ohne eigenes Recht), prüft der Knoten nach, ob der Aufrufer sie noch aufrufen dürfte. Er sieht
  mindestens alle 2 s nach, ob sich Roots, Gruppenrechte oder Widerrufe geändert haben, und fragt spätestens alle 10 s
  auch ohne Änderung, denn ein Token kann abgelaufen sein. Ist das Recht weg oder der Peer nicht mehr zugelassen (8.10),
  endet der Stream mit `ERROR 403`, und der Handler wird abgebrochen. Ist die Prüfung nicht entschieden (`busy`, 8.5),
  läuft der Stream weiter, und der Knoten fragt beim nächsten Nachsehen wieder, aber höchstens zweimal in Folge (seit 0.205,
  PLANUNG RE8): Bleibt auch die dritte Prüfung ohne Entscheidung, endet der Stream ebenso, im Audit-Log als `busy`. Denn wie
  lange eine Prüfung dauert, bestimmen auch die Tokens des Aufrufers. Ein Aufruf ohne Stream läuft zu Ende; ihn
  begrenzt die Höchstdauer (4). Hat er keine (`timeoutS` oder `limits.handlerTimeoutS` 0), prüft der Knoten auch ihn nach
  (seit 0.208, PLANUNG RE11). Die Port-Weiterleitung prüft selbst (12.6). Methoden des Protokolls (`$…`) und Aufrufe über
  den lokalen Transport sind nicht betroffen.
- Löscht der Speicher einen Eintrag nach `until`, vergisst auch der Authorizer dessen
  Revocation-ID (das Token ist ohnehin abgelaufen). So wächst auch die Menge der
  widerrufenen IDs nicht für immer.
- `$revocations` ist immer erlaubt, ohne Recht im Token, denn die Einträge sind
  öffentlich und signiert. Im geschlossenen Modus beantwortet der Knoten die Abfrage
  erst nach der Zulassung (8.10). Ein Knoten KANN die Abfrage pro Peer begrenzen.
- Antwort: alle gespeicherten Einträge mit `seq > since`, aufsteigend, als Items;
  Ergebnis die höchste bekannte `seq`. Kennt der Knoten den Root nicht, antwortet er
  ohne Items mit `null` (nicht 404, die Methode gibt es). Daran sieht der Fragende,
  dass er einen anderen Peer fragen muss.
- Ein Knoten SOLL für jeden konfigurierten Root und jeden Partner mit Vollmacht (8.13) mindestens alle 15 min neue Einträge
  bei Peers abfragen, die diesen Root ebenfalls kennen, und sie an Peers
  weitergeben, die danach fragen. Gefragt wird ab der lückenlosen `seq` (`since`), so kommen fehlende
  Einträge nach.
- **Bis zu drei verschiedene Peers** (seit 0.208, PLANUNG RE9): Eine Antwort zählt nur für den Peer, der sie gab; ihn
  fragt der Knoten nach diesem Root erst nach dem Intervall wieder, auch über eine neue Verbindung. Haben im Intervall drei
  verschiedene ganz geantwortet, fragt er niemanden sonst. Vorher galt eine Antwort für alle: Ein einziger Peer, der schnell
  „nichts Neues“ sagt, konnte dem Knoten Widerrufe vorenthalten. Ergebnis `null` (Root unbekannt) und `ERROR 404` zählen
  nicht zu den dreien, auch diesen Peer fragt der Knoten aber erst nach dem Intervall wieder. Nach einem anderen Fehler
  darf er ihn nach etwa einer halben Minute wieder fragen, andere gleich. Drei Peers, die sich absprechen, können
  Widerrufe weiterhin zurückhalten.
- **Eine lange Liste kommt in Teilen** (seit 0.208, PLANUNG RE12): Eine Abfrage nimmt höchstens 10 000 Einträge an (9.2).
  Sind es mehr, bricht der Knoten sie ab und fragt denselben Peer beim nächsten Nachsehen nach dem letzten Eintrag weiter, den er
  bekam. Vorher begann er an einer Lücke immer wieder von vorn und sah das Ende nie. Eine Lücke bleibt, wenn Einträge
  abgelaufen sind, bevor der Knoten dazukam; er bekommt die Einträge darüber dann bei jeder Abfrage noch einmal. Die Einträge
  einer Antwort MÜSSEN aufsteigen; kommt einer nicht nach dem vorigen, bricht der Knoten ab wie bei `invalid`.
- **Wen der Knoten fragt** (seit 0.207): nur Peers, die er selbst angerufen hat oder die die Bedingung der Zulassung erfüllen
  (8.10), auch im offenen Modus. Wer danach eine von beiden erfüllt, etwa mit einem neuen Token, wird gleich gefragt.
- **Eine Abfrage hält keine andere auf** (seit 0.161): Solange eine läuft, fragt der Knoten zu diesem Root niemanden
  sonst. Darum MUSS sie enden: Ist die Antwort nach 30 s nicht ganz da oder ist ein Eintrag ungültig (`invalid`),
  bricht der Knoten sie ab. Das zählt nicht als Abfrage, eine andere Verbindung darf gleich fragen; dieselbe fragt er
  nach diesem Root erst nach dem Intervall wieder (seit 0.208 denselben Peer), außer sie hat bis dahin neue Einträge geliefert. Sonst könnte der
  Inhaber eines widerrufenen Tokens verhindern, dass der Knoten je davon erfährt: Er antwortet einfach nie. Neue
  Einträge gehen gleich nach der Abfrage eines Roots in den Authorizer, nicht erst nach der aller Roots.
- **Die Uhr ging vor** (seit 0.161): Löscht der Knoten einen Eintrag nach `until`, oder nimmt er ihn als `expired`
  nicht auf, merkt er sich zum Root die Uhrzeit, zu der er das tat (die späteste, 11.4). Liegt die eigene Uhr später mehr
  als 5 min davor, ging sie damals falsch: Er setzt die lückenlose `seq` des Roots auf 0, vergisst die gemerkte Zeit und
  fragt ohne Rücksicht auf das Intervall wieder, also beim nächsten Nachsehen (jede Minute). Die Einträge kommen dann noch einmal, und die widerrufenen Tokens bleiben ungültig. Geprüft wird
  beim Laden und vor jeder Abfrage. Den Abstand zweier Abfragen misst der Knoten mit einer Uhr, die niemand stellt.
- Lernt der Knoten den ML-DSA-65-Schlüssel eines Roots (8.11), fragt er nach dessen Widerrufen ohne Rücksicht auf das
  Intervall (seit 0.161): Bis dahin konnte er keinen prüfen.
- Ein Knoten kann Widerrufe zurückhalten. Der Widerruf ist deshalb eine Ergänzung,
  kein Ersatz für kurze Laufzeiten: Tokens SOLLEN höchstens 90 Tage gültig sein.

### 8.9 Beispiel

Ein Root stellt für Peer A ein Token aus:

```
// Authority-Block, signiert vom Root
holder(hex:ed017a3f…c901);
group("admins");
right("echo");
check if time($t), $t < 2027-06-30T00:00:00Z;
```

Knoten N konfiguriert lokal:

```
group_prefix("admins", "contacts.");
group_right("admins", "lb.addrs");
```

A ruft `contacts.put` bei N auf. Daraufhin setzt N `peer(hex:ed017a3f…c901)`,
`method("contacts.put")` und `time(…)`. Die 4. Policy greift: A hat `holder` und
`group("admins")`, und `"contacts.put"` beginnt mit `"contacts."`. Der Ablauf-Check ist
erfüllt, also ist der Aufruf **erlaubt**.

Als Ablauf, wenn A zum ersten Mal mit N verbunden ist (Übertragung nach 8.7):

```
Root                                 A                                    N
│── Root steht in der Liste der Roots ───────────────────────────────────▶│  (vertraut dem Root, Konfiguration)
│── Token für A ────────────────────▶│                                    │  (offline, z. B. mit einer Einladung)
│                                    │── HELLO_I mit token-ref ──────────▶│  (kennt das Token noch nicht)
│                                    │◀──────────────────────── HELLO_R ──│
│                                    │── CALL contacts.put […] ──────────▶│  (stellt den Aufruf zurück, bis das Token geprüft ist)
│                                    │◀──────── CALL $token [token-ref] ──│
│                                    │── DONE Token ─────────────────────▶│  (prüft Root, Widerruf, Siegel und holder)
│                                    │◀───────────────────────── DONE … ──│  (erlaubt über group_prefix("admins", "contacts."))
                                  ┄┄┄ nächste Verbindung ┄┄┄
│                                    │── HELLO_I mit token-ref ──────────▶│  (kennt das Token schon: 17 Byte statt des Tokens)
```

### 8.10 Geschlossener Modus (Standard)

Im geschlossenen Modus beantwortet ein Knoten nur Peers, die er **zugelassen** hat.
Das verhindert, dass jeder, der den `appKey` kennt, das Manifest und die
Beschreibungen ausspähen kann.

- Ein Peer ist zugelassen, wenn er über den lokalen Transport verbunden ist (sofort,
  ohne Token und ohne Frist, 11.1), wenn er ein eigenes, nicht verlorenes Gerät oder
  ein einladender Knoten bzw. eines seiner Geräte aus `held/<ref>.from` ist (seit 0.94,
  2, PLANUNG IG9; ohne Rechte, damit ihre Meldungen ankommen) oder
  mindestens ein Token vorlegt, das
  von einem vertrauenswürdigen Root signiert ist, im Authority-Block `holder` mit
  seiner Peer-ID enthält, nicht widerrufen ist (geprüft beim Vorlegen, 8.7) und nicht zu Ende ist. Die übrigen
  Einschränkungen prüft der Authorizer weiterhin bei jedem Aufruf. Das gilt auch für Roots mit Bereich, selbst
  mit leeren Listen (8.12): Welche Rechte ein Token gibt, spielt für die Zulassung keine Rolle. Als vorgelegt zählt auch das letzte Token
  einer Einlösung, deren Gruppen dieser Knoten geändert hat (2, seit 0.211).
- **Ende eines Tokens** (seit 0.200, PLANUNG RE2, `vectors/token-end.json`): Der Knoten liest es direkt aus dem Token: der
  früheste Zeitpunkt aus allen Prüfungen `check if time($t), $t < …` (mit `<=` eine Sekunde später), in jedem Block, auch
  wenn in derselben Prüfung noch andere Bedingungen stehen. Ab dieser Sekunde ist das Token zu Ende, denn eine seiner
  Prüfungen schlägt sicher fehl. Eine Prüfung mit mehreren Möglichkeiten (`or`) und jede andere Form zählt hier nicht; so ein
  Token lässt weiter zu, und seinen Ablauf prüft der Authorizer bei jedem Aufruf. Gibt der Bereich des Roots eine
  Höchstdauer vor (8.12), lässt ein Token nur zu, wenn das Ende aus seinem Authority-Block auf diese Art lesbar ist und in dieser
  Zeit liegt.
- Mit der ersten gültigen Transport-Nachricht des Peers holt der Knoten unbekannte
  Tokens mit `$token`. Damit gilt die Sendesperre des Responders (Abschnitt 4). Sind
  alle Tokens im Cache, ist die Zulassung sofort entschieden und kostet nichts.
- Bis zur Zulassung beantwortet der Knoten nur `$present`, `$token` für ein Token, das der Peer sehen darf (8.7, seit 0.175), (mit `invite`, seit
  0.84) `$invite`, als Relay mit Gästen die Aufrufe unten und `node.key.sync` von einem Peer, den er selbst gewählt hat (2.6, seit 0.156). Andere Aufrufe, auch `$revocations`, stellt er zurück. Ist der Peer nach der Frist
  (`admissionS` in 11.4, Standard 10 s) nicht zugelassen, schließt der Knoten die Verbindung (gemessen beim Knoten ab dem Ende
  des Handshakes; beim Peer kommt die Laufzeit dazu). Zum Ablauf der Frist prüft er
  noch einmal, denn ein Token kann inzwischen über eine andere Verbindung gekommen
  sein. Die Frist gilt nur bis zur ersten Zulassung.
- **Einlösen** (seit 0.84, PLANUNG EL12, IE6): Solange ein `$invite` des Peers läuft, ruht
  die Frist, höchstens 120 s ab dem Beginn des Aufrufs; danach läuft sie mit dem Rest
  weiter. Laufen mehrere, ruht sie bis zum Ende des letzten. Hat das Einlösen Erfolg, gilt
  das neue Token als vorgelegt, und der Peer ist zugelassen, bevor die Frist weiterläuft.
- **Gäste eines Relays** (seit 0.125, PLANUNG RF2): Ein Relay mit `guests` (12.3) beantwortet
  `node.relay.connect` und, falls angeboten, `node.nat.observed` auch vor der Zulassung, aber erst,
  wenn es die Tokens aus dem HELLO geholt hat: Wer das Recht hat, ist kein Gast. Alles andere
  stellt es weiter zurück. Solange eine Verbindung eines Gastes läuft, ruht die Frist, höchstens
  190 s (10 s bis zur Annahme und die 180 s aus 9.2). Ruht sie aus mehreren Gründen, zählt das
  späteste Ende.
- Wird ein Token widerrufen (8.8), entfernt der Authorizer es sofort, für alle
  Verbindungen. Jeder Aufruf, den nur dieses Token erlaubte, bekommt `ERROR 403`. Eine neue
  Verbindung mit nur diesem Token wird nicht mehr zugelassen.
- **Das letzte Token ist weg** (seit 0.200, PLANUNG RE2): Vor jedem Aufruf prüft der Knoten, ob der Peer noch zugelassen
  wäre. Hat er kein Token mehr, das gilt (widerrufen oder zu Ende), ist er es nicht mehr: Jeder weitere Aufruf bekommt sofort
  `ERROR 403`, auch `$describe`, `$manifest` und die Methoden, die sonst jedem zugelassenen Peer offenstehen; ein `NOTIFY`
  verwirft der Knoten still. `$token`, `$present`, `$ping`, `$invite` und `$revocations` gehen weiter, das letzte, weil
  Widerrufe sich bis zu jedem verbreiten sollen (8.8). Die Verbindung bleibt offen, denn der
  Knoten kann über sie selbst Aufrufe laufen haben; ohne Aufrufe endet sie nach der Leerlaufzeit (9.2). Legt der Peer mit
  `$present` ein gültiges Token vor, ist er wieder zugelassen. Ebenso, wenn ein bekanntes Token von ihm wieder gilt (seit
  0.208, PLANUNG RE10), etwa weil die Uhr des Knotens falsch ging (9.5): Auch das prüft der Knoten vor jedem Aufruf. Im Audit-Log steht `rejected` mit `admission`, einmal je
  Verlust (9.3).
- Ein Peer, der nur widerrufene Tokens oder Tokens unbekannter Roots vorlegt, wird nie
  zugelassen. Nach der Frist schließt der Knoten die Verbindung; seine zurückgestellten
  Aufrufe enden beim Peer mit dem lokalen Code 502 (Verbindung verloren, 6.4), nicht mit `403`.
  So erfährt er nicht, ob der Knoten sein Token kennt.
- **Eigene Verbindungen** (seit 0.76): Hat der Knoten die Verbindung selbst aufgebaut
  (Noise-Initiator, z. B. zu seinem Relay, einem Helfer der Erreichbarkeit oder einem
  Dienst, den er aufruft), schließt er sie nach der Frist nicht. Der nicht zugelassene
  Peer bekommt auf zurückgestellte und spätere Aufrufe `ERROR 403`, bis er mit `$present`
  ein Token vorlegt; `$token`, `$present`, `$ping` und `node.key.sync` gehen weiter. Rechte kommen dadurch
  keine dazu. Gefunden in 4b.6: Sonst trennt ein Knoten im geschlossenen Modus nach 10 s
  seine Reservierung bei einem Relay, das kein Token bei ihm hat.
- Was der Aufrufer zu einem zurückgestellten Aufruf schon schickt (`ITEM`, `DONE`, `CREDIT`),
  bearbeitet der Knoten nach dem Aufruf in derselben Reihenfolge (seit 0.125): Der Aufrufer darf
  die ersten Items sofort senden (6.3) und weiß nicht, dass der Aufruf wartet. Bis dahin zählt es
  gegen das Byte-Budget (6.5). Bricht er ab (`ERROR`), antwortet der Knoten gleich mit `ERROR 499`
  (6.2), und der Aufruf läuft nie.
- **Ein Peer geht, bevor er zugelassen ist** (seit 0.135): Hat er `$goaway` gesagt (6.6) und läuft nichts
  mehr, das ihn noch zulassen könnte, bekommen seine zurückgestellten Aufrufe sofort `ERROR 421`. Zulassen
  können ihn das Laden der Tokens aus dem HELLO, `$present` und `$invite`; so lange warten die Aufrufe
  weiter. Sonst hielten sie die Verbindung bis zum Ende der Frist offen: Ein Fremder, der ein paar Mal
  hintereinander ein Relay fragt, käme an die Grenze von 4 Verbindungen je Peer (9.2).
- Zurückgestellte Aufrufe zählen gegen die offenen eingehenden Aufrufe (6.5, sonst
  `ERROR 429`) und gegen die Regel, dass eine ID nicht doppelt aktiv sein darf (5.1).
  Nach der Zulassung bearbeitet der Knoten sie in der Reihenfolge des Eingangs. Ein
  `NOTIFY` vor der Zulassung verwirft er still, ebenso jedes `NOTIFY`, das der
  Authorizer ablehnt (8.5).
- **Zugelassen ist der Peer, nicht die Verbindung**: Tokens gelten pro Peer (8.5).
  Solange eine Verbindung mit seinen Tokens offen ist, ist jede weitere Verbindung
  desselben Peers sofort zugelassen, auch ohne Referenzen im HELLO. Mit der letzten
  Verbindung fallen seine Tokens weg.
- Der Modus gilt in beide Richtungen: Auch der Initiator kann die Tokens des
  Responders aus HELLO_R holen und dessen Aufrufe (z. B. Rückrufe) prüfen.
- Der **offene Modus**, in dem jeder mit `appKey` `$manifest` und `$describe` aufrufen
  darf, MUSS ausdrücklich eingeschaltet werden. Anwendungsmethoden prüft der
  Authorizer in beiden Modi gleich, und die Tokens des Knotens sieht ein Fremder in keinem (8.7). Wer mit einem abgelösten `appKey` kommt, für den gilt der geschlossene (2.6).

### 8.11 Hybride Roots und PQ-Siegel (Profil `pq`)

Würde der Handshake gegen Quantencomputer schützen, der Root aber nicht, würde ein
Angreifer einfach den Ed25519-Root-Schlüssel berechnen und sich ein Token für die
eigene Peer-ID ausstellen. Deshalb sind Roots im Profil `pq` hybrid.

- **Root-ID** (68 Byte) = `0x82 0x80 0xC0 0x01` (varint, Multicodec `0x300002`,
  Private-Use) ‖ Ed25519-Public-Key ‖
  BLAKE2s-256(ML-DSA-65-Public-Key). Die Root-Liste eines Knotens enthält Root-IDs.
- **Siegel**: Der Root signiert jedes Token zusätzlich mit ML-DSA-65 (FIPS 204, reine
  Variante, mit Kontext):

  ```
  seal = ML-DSA-65.Sign(sk-pq, root-id ‖ revocation-id-0, ctx = "alligator/2 seal")
  ```

  `revocation-id-0` ist die Ed25519-Signatur des Authority-Blocks (Abschnitt 8.8). Sie
  bindet den gesamten Inhalt des Authority-Blocks samt nächstem Schlüssel. Einen anderen
  Block mit derselben Signatur zu bauen, hieße, SHA-512 (reduziert auf 252 Bit) zu
  brechen. Das schafft auch ein Quantencomputer nicht. Weil die Signatur ein festes Feld
  ist, hängt das Siegel nicht davon ab, wie eine Bibliothek das Token serialisiert.
- `$token` liefert `[token-bytes, seal, root-pq-key]`, bei einem Token eines Partners dahinter die Vollmachten (8.13). `root-pq-key` ist der öffentliche
  ML-DSA-65-Schlüssel des Roots (1952 Byte); der Empfänger prüft ihn gegen den Hash in
  der Root-ID und speichert ihn.
- Ein Authorizer im Profil `pq` MUSS für jedes Token ein gültiges Siegel verlangen.
  Fehlt es oder ist es ungültig, gewährt das Token keine Rechte.
- Ein Root aus dem Profil `classic` kann kein Siegel ausstellen. Ein Knoten im Profil
  `pq` MUSS ihn darum schon beim Einrichten ablehnen (Konfiguration 11.4,
  `admin.roots.add`), statt ihn still zu führen. Ein hybrider Root gilt auch im Profil
  `classic`; dort zählt nur sein Ed25519-Teil. Widerrufe unterschreibt er aber mit beiden Schlüsseln (8.8): Ein Knoten im Profil
  `classic` behält seinen ML-DSA-65-Schlüssel darum, wenn er mit einem Token kommt und zum Hash passt (seit 0.207), und
  `node check` warnt, solange er in `roots/` fehlt (11.4).
- Kosten: Siegel 3309 Byte, einmal pro Token und Knoten, dann im Cache. Im Handshake und
  bei Aufrufen: 0 Byte.
- Attenuation-Blöcke brauchen kein Siegel, weil sie nur einschränken können. Eine
  Einschränkung ändert Block 0 nicht; das Siegel bleibt darum gültig und wird mit der
  eingeschränkten Kopie weitergegeben.
- **Restrisiko**: Attenuation-Blöcke sind mit Ed25519 verkettet. Wer eine eingeschränkte
  Kopie besitzt *und* einen Quantencomputer hat, könnte die Einschränkungen entfernen.
  Dazu bräuchte er aber auch den Schlüssel des Holders, denn das Token ist an dessen
  Peer-ID gebunden. Eingeschränkte Kopien sollen deshalb nur an Prozesse gehen, denen
  der Holder ohnehin vertraut.
- Adress-Records bleiben bei Ed25519: Ein gefälschter Record kann nur auf eine falsche
  Adresse lenken, dort scheitert die PQ-Authentisierung (Abschnitt 4.1). Das ist DoS,
  kein Einbruch.

### 8.12 Bereich je Root (seit 0.96)

Ein Knoten KANN einem Root, dem er vertraut, einen **Bereich** geben: welche Methoden
dessen Tokens direkt erlauben und welche Gruppen sie bestätigen. So kann ein
Rechenzentrum nur `compute.*` freigeben und seine Server als `zone:ch` bestätigen, ein
Partner nur Mitglieder von `org:partner`. Der Bereich ist rein lokal: Tokens, Protokoll
und Protokollversion bleiben, wie sie sind, und verschiedene Knoten dürfen denselben Root
verschieden beschränken. Seit 0.96 sind damit auch die Roots mit Bereich aus 0.82 (der
Einladungs-Root und die Roots eigener Geräte, 2) vereinheitlicht (PLANUNG ZB1).

- **Form** (11.4): Ein Eintrag in `roots` ist eine Root-ID in Textform (ohne Bereich)
  oder `{"id": root-id, "scope": {"prefixes": [* name], "groups": [* name], ? "maxDays": uint}}`. Ein Objekt
  ohne `scope` (oder mit `null`) heißt ohne Bereich. In der geprüften Konfiguration
  (`admin.config.get`, Zurückschreiben) steht ein Root ohne Bereich immer als Text, einer
  mit Bereich immer als Objekt mit beiden Listen.
- **Positivliste**: `prefixes` sind Methoden-Präfixe wie bei `right_prefix` (`""` = alle
  Methoden); sie begrenzen nur die **direkten** Rechte aus `right` und `right_prefix`.
  `groups` sind ganze Gruppennamen: Nur diese Mitgliedschaften dürfen die Tokens des Roots
  bestätigen, und die Rechte, die `access.datalog` diesen Gruppen gibt (8.4), gelten für
  jede Methode außer `admin.*`. Fehlt eine Liste oder ist sie leer, ist in dieser Hinsicht
  nichts erlaubt: `{"prefixes": [], "groups": ["chat"]}` gibt Rechte nur über die Gruppe
  `chat` (so stehen der Einladungs-Root, mit dem auch Gegen-Tokens ausgestellt werden, und
  die Roots eigener Geräte, je mit den Gruppen aus `invite.groups`), `{"groups": ["org:partner"]}` ohne Eintrag für
  `org:partner` in `access.datalog` bestätigt nur die Mitgliedschaft. Höchstens 32
  Einträge je Liste; Präfixe sind Namen nach 8.3, `""` erlaubt (`node check` warnt dann),
  Gruppen nicht leer.
- **Höchstdauer** (`maxDays`, 1 bis 365, freiwillig; seit 0.194, PLANUNG MD1): Ein Token dieses Roots zählt nur, wenn es in
  höchstens so vielen Tagen endet; 5 min mehr sind erlaubt, weil Uhren verschieden gehen. Ein Token ohne Ablauf zählt nie,
  eines mit späterem Ablauf erst in seinen letzten `maxDays` Tagen. Der Knoten kürzt nichts: Das Token gilt ganz oder gar nicht.
  Es zählt nur der Ablauf, den der Root selbst unterschrieben hat (seit 0.204): das Ende, das der Knoten wie in 8.10 direkt aus dem
  Token liest, hier aber allein aus dem Authority-Block. Eine andere Form eines Ablaufs zählt wie keiner. Ein Block, den der Inhaber
  angefügt hat (8.6), zählt nicht: Aus einem Token für ein Jahr könnte er sich sonst jeden Tag eine neue Kopie für ein paar Tage
  machen. Das gilt für Aufrufe, für Gruppen (12.5) und für die Zulassung (8.10).
  Es hilft, wenn der Aussteller Tokens länger ausstellt, als dem Knoten lieb ist: Wer bei ihm ausscheidet, kommt nach höchstens
  `maxDays` Tagen nicht mehr herein, auch ohne Widerruf. Gegen einen Aussteller, der täuschen will, hilft es nicht: Er kann Tokens
  im Voraus ausstellen, die erst später beginnen.
- **Regeln im Code**: Bevor der Authorizer ein Token eines Roots mit Bereich auswertet,
  entscheidet er im Code, welche Regeln für die Methode gelten: die direkten, wenn sie mit
  einem Präfix des Bereichs beginnt, bei `admin.*` nur mit einem Präfix, der selbst mit
  `admin.` beginnt (`""` zählt dort nicht); die über Gruppen, wenn sie nicht mit `admin.`
  beginnt, und dann nur für die Gruppen des Bereichs, denen `access.datalog` diese Methode gibt
  (`group_right` genau, `group_prefix` als Präfix, 8.4; seit 0.161 im Code). Gilt keine, wird das Token für diesen Aufruf
  übersprungen. Das gilt für alle Methoden, auch `$lookup`, `node.*` und `node.load.*`.
  Kein Fact im Token kann diese Entscheidung beeinflussen.
- **Gruppen in der Policy** (seit 0.161, TK1): Statt der Policies aus 8.5 gilt für solche Tokens eine
  Variante mit einer Regel je Gruppe, die der Code für diese Methode gefunden hat. Die Gruppe steht als
  Konstante darin, die Methode und die Gruppenrechte gar nicht:

  ```
  allow if peer($p), holder($p), group("org:partner");
  ```

  dazu, wenn die direkten Regeln gelten, die beiden Regeln für `right` und `right_prefix`
  aus 8.5, und `deny if true;`. Das Token bestätigt also nur noch den Holder, die Mitgliedschaft und seine
  Checks. Grund: Facts im Authority-Block wirken wie die des Authorizers. Bis 0.160 las die Policy
  `method`, `group_right` und `group_prefix` aus Facts; ein beschränkter Root schrieb `group_prefix("org:partner", "")`
  oder die Methode, die seine Gruppe darf, als `method("…")` ins Token und bekam jede Methode außer `admin.*`.
- **Übernahme-Schutz**: Tokens eines Roots mit Bereich erlauben **nie** `admin.roots.*`
  und `admin.config.set` (11.1), auch nicht mit `adminRemote` und passendem Präfix; sonst
  könnte er sich über `admin.roots.scope` selbst entgrenzen. Über Gruppen erlauben sie
  nie `admin.*`, auch wenn `access.datalog` eine Gruppe dorthin abbildet; andere `admin.*`
  nur direkt mit einem Präfix, der mit `admin.` beginnt.
- **Zulassung, Widerruf**: unverändert (8.8, 8.10, 8.11); ein Token eines Roots mit
  Bereich lässt den Peer zu, auch wenn es keine Methode erlaubt. Der eigene Schlüssel
  steht nicht in `roots` und hat nie einen Bereich.
- **Sofort wirksam**: Ändert sich ein Bereich (Admin-API oder Neustart), leert der
  Authorizer den Entscheidungs-Cache (8.5) und den Zwischenspeicher der Gruppen (12.5);
  geladene Tokens bleiben geladen.
- **Nachweis von Gruppen** (12.5): Von jedem Token zählen nur die Gruppen im Bereich
  seines Roots, danach wirkt `trustGroupsFrom` wie bisher. Partner- und
  Organisations-Roots werden am besten mit Bereich eingetragen statt mit
  `trustGroupsFrom`.
- **Datenschutz**: Der Bereich bleibt beim Knoten. Er geht in kein HELLO, keinen Record
  und keine Antwort an Peers, nur in die Admin-API; er nennt Präfixe und Gruppennamen,
  keine Personen.
- **Ältere Knoten** lesen ein Objekt mit `scope` in `roots` als Fehler (`type` vor 0.82,
  `unknown` von 0.82 bis 0.95) und starten nicht; sie laufen also nie ohne die Grenze.
  Dasselbe gilt für `maxDays` vor 0.194.
  Wer zurückgeht, entfernt die Bereiche vorher.

Beispiel (Knoten einer Klinik):

```json
"roots": [
  "ed01…eigener",
  {"id": "ed01…rz", "scope": {"prefixes": ["compute."], "groups": ["zone:ch"]}},
  {"id": "ed01…partner", "scope": {"prefixes": [], "groups": ["org:partner"]}}
]
```

Ein Token des Rechenzentrums mit `right_prefix("")` erlaubt direkt nur `compute.*`; ein
Token des Partners mit `group("admins")` bringt nichts, mit `group("zone:ch")` bestätigt
es keine Zone, mit `group("org:partner")` bekommt es die Rechte, die `access.datalog`
`org:partner` gibt, außer `admin.*`; keines der beiden erreicht `admin.roots.*` oder
`admin.config.set`.

### 8.13 Vollmacht für einen Partner (Form seit 0.203, im Knoten seit 0.204)

Ein Root KANN einem anderen Root, dem **Partner**, eine **Vollmacht** geben: Tokens des Partners gelten dann auf jedem
Knoten, der dem Aussteller vertraut, in einem festen Bereich und bis zu einem festen Tag. Kein Knoten braucht dafür einen
Eintrag in `roots`. Der Partner stellt gewöhnliche Tokens aus (8.3); eine Vollmacht weitergeben kann er nicht, es gibt nur
diese eine Stufe (PLANUNG DK2 bis DK27).

```
mandate = [1, issuer: root-id, partner: root-id, scope, from: uint, until: uint, nonce: bstr .size 16]
scope   = [prefixes: [* name], groups: [* name], maxDays: uint]
```

- **Signatur**: wie ein Widerruf (8.8), `COSE_Sign1` im Profil `classic`, `COSE_Sign` mit Ed25519 und ML-DSA-65 im Profil
  `pq`, mit `external_aad = "alligator/2 mandate"` und denselben Regeln für die Header.
- **Kennung**: SHA-512 der Payload (64 Byte). Sie steht in keinem Feld. Die Signatur taugt nicht dafür: Im Profil `pq`
  könnte jemand, der Ed25519 bricht, sie erneuern und so einem Widerruf entgehen.
- **Form** (MUSS, `vectors/mandate.json`): Die Payload ist deterministisch codiert (neu codiert byte-gleich) und die ganze
  Vollmacht höchstens 16 KiB groß. Aussteller und Partner sind verschieden und haben dasselbe Profil. Präfixe und Gruppen
  sind Namen nach 8.3 und nicht leer, höchstens 32 je Liste, keiner doppelt, und zusammen mindestens einer. Kein Präfix ist
  `admin` oder beginnt mit `admin.`. `maxDays` ist 1 bis 30. `from` liegt vor `until`, höchstens 365 Tage; beide sind Unix-Zeiten in
  Sekunden. Eine Vollmacht, die davon abweicht, ist ungültig, auch wenn der Aussteller sie unterschrieben hat.
- **Wann sie gilt**: Der Knoten vertraut dem Aussteller ohne Bereich (8.12; der eigene Schlüssel zählt dazu), `from` ist
  höchstens 5 min in der Zukunft, `until` noch nicht erreicht, und die Kennung ist nicht widerrufen. Das prüft der Knoten
  bei jeder Entscheidung; ein gemerktes „erlaubt“ endet spätestens mit `until`.
- **Was sie bewirkt**: Steht der Root eines Tokens in `roots`, zählt nur dieser Eintrag. Sonst gilt das Token wie eines
  von einem Root mit dem Bereich der Vollmacht (8.12), mit denselben Regeln im Code. Gelten mehrere Vollmachten für den
  Partner, zählt jede für sich: Ein Aufruf ist erlaubt, wenn eine ihn erlaubt. Die Bereiche werden nicht gemischt.
- **Bindung an den Aussteller** (seit 0.207, PLANUNG DK33): Methoden und Gruppen in einem solchen Token meinen die des Ausstellers.
  Bei den Knoten des Partners selbst, die seinem Root ganz vertrauen, könnten dieselben Namen etwas anderes und viel mehr bedeuten.
  Darum MUSS ein Werkzeug, das ein Token mit Vollmachten ausstellt, in den Authority-Block schreiben, von wem sie sind, mit den
  Root-IDs der Aussteller:

  ```
  check if mandate(hex:…) or mandate(hex:…);
  ```

  Der Knoten setzt den Fact `mandate` mit der Root-ID des Ausstellers überall, wo er ein Token unter einer Vollmacht auswertet
  (Aufruf, Gruppen, Zulassung, eigene Tokens), und nie für einen Root aus `roots`. Er liest diesen Check auch direkt aus dem
  Protobuf: nur im Authority-Block, nur `check if`, je Möglichkeit genau ein Prädikat `mandate` mit genau einem `bytes`-Term und
  kein Ausdruck. Mehrere solche Checks gelten zusammen; andere Formen wertet nur Datalog aus. Ein so gebundenes Token zählt nur
  unter einer Vollmacht eines genannten Ausstellers. Steht sein Root in `roots`, ist das Ergebnis beim Vorlegen `mandate`: Es erlaubt
  nichts, lässt nicht zu und belegt keinen Platz. Die Bindung nennt den Aussteller, nicht die Vollmacht, damit das Token mit einer
  verlängerten weiter gilt. Ein Token ohne diesen Check gilt wie bisher.
- **Höchstdauer**: Ob das Token noch gilt, prüft der Knoten bei einem Bereich mit `maxDays` (hier immer) auch selbst, an dem Ablauf,
  den er aus dem Authority-Block liest (8.12, seit 0.207), nicht nur mit Datalog: Ein Aussteller kann einen eigenen Fact `time(…)`
  ins Token schreiben, mit dem der Check immer erfüllt ist.
- **Weg zum Knoten** (seit 0.204): Der Holder legt sie mit seinem Token vor. Das Bündel aus `$token`, `tokens/`, `held/` und der
  Textform (11.2) endet dann mit einer Liste von 1 bis 4 Vollmachten, je mit dem ML-DSA-65-Schlüssel des Ausstellers:

  ```
  [token-bytes, ? seal, ? root-pq-key, ? mandates]
  mandates = [1*4 [mandate: bstr, ? issuer-pq-key: bstr]]
  ```

  Die `token-ref` geht weiter nur über `token-bytes`; dasselbe Token kann also mit einer neueren Vollmacht wiederkommen (8.7).
- **Aufnehmen**: nur zusammen mit einem Token, das dieser Partner unterschrieben hat und das alle Prüfungen aus 8.7 besteht, auch
  Siegel und Holder. Zählt von den mitgebrachten und den schon bekannten Vollmachten keine, ist das Ergebnis `mandate` (Audit-Log, 9.3);
  ohne mitgebrachte bleibt es `root`. Von da an kennt der Knoten sie, auch für andere Tokens dieses Partners. Er merkt sie sich nur im
  Speicher: Nach einem Neustart kommt sie mit dem nächsten Bündel wieder, auch aus `tokens/`, und wird ganz geprüft.
- **Ohne Vollmacht**: Ein vorgelegtes Token, für das keine mehr zählt, erlaubt nichts, lässt nicht zu (8.10) und belegt keinen Platz
  (9.2).
- **Reihenfolge**: Größe, Form, Aussteller, Zeit und Widerruf prüft der Knoten vor den Signaturen. Den Schlüssel jedes Partners
  probiert er je Token einmal, auch wenn es mehrere Vollmachten für ihn gibt.
- **Schlüssel des Ausstellers**: Im Profil `pq` geht der ML-DSA-65-Schlüssel des Ausstellers mit der Vollmacht mit, denn
  der Knoten kennt ihn vielleicht noch nicht (8.11). Er MUSS zum Hash in der Root-ID passen.
- **Grenzen**: höchstens 4 Vollmachten je Partner und 64 zusammen; weitere nimmt der Knoten nicht auf. Hat ein Partner schon 4,
  macht die, die am frühesten endet, einer Platz, die später endet (seit 0.207); sonst käme eine verlängerte nicht an. Aufgenommen wird
  nur, was ein eigener Root unterschrieben hat, ein Fremder kann die Plätze also nicht füllen. Abgelaufene und widerrufene
  zählen nicht mit und werden gelöscht.
- **Widerruf**: Der Aussteller widerruft die Kennung in seiner Liste wie ein Token (8.8), mit `until` der Vollmacht. Damit
  enden alle Tokens des Partners, die keine andere Vollmacht haben; laufende Streams wie dort.
- **Dem Partner alles nehmen** (seit 0.207, PLANUNG DK34): Der Aussteller widerruft in derselben Liste den Partner als Ganzes, mit
  der ID `SHA-512("alligator/2 partner" ‖ partner)` (64 Byte). Solange der Eintrag da ist, zählt keine Vollmacht dieses Ausstellers
  für den Partner, auch keine, von der er nichts mehr weiß oder die später unterschrieben wird. Wie jeder Widerruf eines Roots ohne
  Bereich trifft er bei demselben Knoten auch die anderer Aussteller (8.8), nicht aber einen Eintrag des Partners in `roots`. `until` SOLL mindestens einen Tag nach dem spätesten Ende liegen, das eine
  schon unterschriebene Vollmacht haben kann, also gut ein Jahr. Für einen neuen Anfang braucht der Partner bis dahin einen neuen Root.
- **Widerrufe des Partners** (seit 0.204): Der Partner widerruft seine Tokens in seiner eigenen Liste, und sie trifft nur diese (8.8).
  Mit der ersten Vollmacht, die zählt, nimmt der Knoten seinen Root in den Widerrufs-Speicher auf: Er liest dessen Datei in
  `revocations/` (11.4) und fragt sofort nach neuen Einträgen. Zählt keine mehr, vergisst er sie wieder; die Datei bleibt. Er behält
  höchstens 10 000 Einträge je Partner, damit eine fremde Liste ihn nicht füllt; weitere weist er mit `full` ab. Vorher
  gelöschte und abgelaufene, die er sich noch merkt, zählen mit (seit 0.207).
- **Was ein Partner nie ist**: ein Root aus `roots`. Er zählt nicht für das Weitergeben des Netzschlüssels durch einen Admin (2.6),
  stellt keine Vollmacht aus und gehört zu keiner Liste in `trustGroupsFrom` (12.5), die ihn nicht nennt.
- **Werkzeug** (seit 0.206, PLANUNG DK17): `alligator partner allow` stellt sie aus, Standard 90 Tage und `maxDays` 30, und schreibt
  sie in Textform (11.2) in eine Datei für den Partner. Er nennt die Datei beim Ausstellen (`alligator token issue --mandate`). Ein Werkzeug
  SOLL dabei ablehnen, was kein Knoten zulassen würde: ein Recht außerhalb des Bereichs, einen Ablauf nach `maxDays` oder eine fremde
  Vollmacht. Bei mehreren muss eine davon beides erlauben, das Recht und die Dauer (seit 0.207). Es SOLL 30 Tage vor dem Ende an eine
  neue erinnern; dafür führt es eine Liste (11.3). `alligator partner revoke` widerruft den Partner als Ganzes (seit 0.207), danach
  stellt das Werkzeug ihm keine Vollmacht mehr aus. Ein Partner SOLL für diese Rolle einen eigenen Root nehmen, nicht den seines
  eigenen Netzes.
- **Datenschutz**: Wer die Vollmacht sieht, sieht den Bereich. Namen von Personen gehören nicht hinein.
- **Ältere Knoten** kennen den Root des Partners nicht und lehnen seine Tokens ab wie bisher; ein Bündel mit Vollmachten können sie
  nicht lesen. Vertraut ein älterer Knoten dem Root des Partners, erlaubt ein gebundenes Token auch dort nichts: Der Fact `mandate`
  fehlt ihm.

## 9. Sicherheit

### 9.1 Bedrohungsmodell

Die Spezifikation soll gegen folgende Angreifer schützen:

| Angreifer | Fähigkeiten | Schutz |
|---|---|---|
| Passiver Lauscher | liest allen Traffic mit, auch zur späteren Entschlüsselung | Noise, Forward Secrecy, Profil `pq` |
| Angreifer mit Quantencomputer | bricht X25519 und Ed25519, aktiv oder rückwirkend | Profil `pq`: hybride Vertraulichkeit und Authentisierung (4.1), hybride Roots (8.11) |
| Beobachter von Metadaten | sieht Größen, Zeitpunkte, Discovery-Einträge | Metadaten-Stufen (5.3), verdeckte IDs (2), einheitliches Scheitern (4) |
| Peer mit Admin-Rechten über das Netz | will einen Knoten übernehmen | Root-Liste und Einstellungen standardmäßig nur lokal (11.1); kein Vollzugriff ohne Token (8.1) |
| Missbrauch von `node.nat.dialback` | will fremde Rechner anwählen lassen | nur die IP des Aufrufers, 8 Tests pro Minute, dieselbe Adresse 1 Mal (12.2) |
| Nutzer eines Relays | will Bandbreite verbrauchen oder mitlesen | Recht nötig, Grenzen; innen Ende-zu-Ende verschlüsselt (12.3) |
| Aktiver Angreifer im Netz | ändert, wiederholt oder verwirft Pakete | Authentisierte Schlüssel, AEAD, Sendesperre des Responders (4) |
| Fremder ohne `appKey` | erreicht die Ports | Nachricht 1 scheitert; Grenzen (9.2) |
| Teilnehmer ohne Rechte | schließt Handshakes ab, erzeugt beliebig viele Peer-IDs | geschlossener Modus (8.10), Grenzen (9.2) |
| Berechtigter Peer | will mehr, als sein Token erlaubt, oder Ressourcen erschöpfen | Policies (8.5), Credits (6.3), Grenzen (6.5, 9.2), Prüfung der Argumente (9.3) |
| Wer gegangen ist (seit 0.156) | hat den alten `appKey`, vielleicht noch offene Verbindungen; will den neuen | Erneuern mit Ausschluss, neuer Schlüssel nur an Peers mit einem Recht in diesem Moment (2.6) |
| Dieb eines Tokens | hat die Token-Bytes, aber nicht den Schlüssel | `holder`-Bindung an die per Noise geprüfte Peer-ID |
| Dieb eines Knoten- oder Root-Schlüssels | gibt sich als Knoten aus bzw. stellt Tokens aus | Widerruf, kurze Laufzeiten, Ablauf im Ernstfall (9.4) |
| Böswilliger Teilnehmer an Discovery | liefert falsche, alte oder zu große Records | Signatur, `seq`, Grenzen, Regeln zum Wählen (2) |
| Böswilliger Teilnehmer an der eigenen DHT | will Suchen umlenken, Tabellen füllen oder Verbindungen auslösen | signierte Antworten und Einträge, Grenzen je Netz (2.2) und Suche; auf Wunsch nur Kontakte mit Token und getrennte Pfade (`verify` 2.3, `paths` 2.4) |
| Fremder in der Mainline-DHT (2.5, seit 0.142) | sieht IP und Ziel jeder Anfrage; will Einträge fälschen, Suchen umlenken oder den Client mit Paketen treffen | Schlüssel des Tages, verschlüsseltes Ticket, Signatur, feste Längen; nur Client; Grenzen beim Lesen und je Suche; standardmäßig aus |
| Angriff auf die Lieferkette | manipulierte Abhängigkeit | Vorgaben für Implementierungen (9.3) |

**Nicht-Ziele** (Restrisiken):
- **Ein kurzer oder erratbarer `appKey`**: Er geht nur in den Hash des Handshakes ein (4). Wen ein Knoten anwählt, der kann an
  Nachricht 1 beliebig viele Werte durchprobieren, ohne noch einmal gefragt zu werden. Er SOLL darum zufällig sein (11).
- **Wer mit wem spricht, und wann**: Das Padding (5.3) verbirgt die genaue Größe der Nachrichten, aber nicht
  Zeitpunkte, Menge und die IP-Adressen der Gesprächspartner. Ein Relay (12.3) verbirgt die IP-Adressen voreinander, sieht aber selbst, wer mit wem
  verbunden ist. Vollständig verbirgt das nur ein Anonymisierungsnetz.
- **Mainline-DHT** (2.5): Wer dort genug Knoten nahe an einem Ziel betreibt, kann einen Eintrag verschwinden lassen,
  aber keinen fälschen. Einen Schutz wie `verify` gibt es in einem öffentlichen Netz nicht.
- **Eingeschränkte Token-Kopien gegen Quantencomputer**: siehe Restrisiko in 8.11.
- **Konstante Laufzeit in JS**: JavaScript garantiert keine konstante Laufzeit.
- **Kompromittierter Knoten mit gültigem Token**: Er wirkt bis zum Widerruf bzw. Ablauf.
- **Volumen-DoS**: Gegen reine Bandbreitenangriffe hilft nur Schutz auf Netzebene.
- **Fehler in der Anwendung**: Die Autorisierung entscheidet, *wer* eine Methode
  aufrufen darf, nicht, was der Handler mit den Argumenten tut.

### 9.2 Grenzen

Jeder Knoten MUSS die folgenden Ressourcen begrenzen. Die Werte sind Empfehlungen
(SOLL) und können konfiguriert werden (Namen und erlaubte Bereiche in 11.4).

| Grenze | Empfehlung | Bei Überschreitung |
|---|---|---|
| Verbindungen insgesamt (eigene mitgezählt, seit 0.101) | 1024 | neue Verbindung sofort schließen; eine eigene wählt der Knoten dann nicht (Fehler `limit`) |
| Verbindungen pro Peer-ID (eigene mitgezählt, seit 0.101) | 4 | neue Verbindung schließen; eine eigene wählt der Knoten dann nicht (Fehler `limit`) |
| Verbindungen pro IPv4-Adresse bzw. IPv6-/64 (IPv4 in IPv6, `::ffff:a.b.c.d`, zählt als IPv4; Verbindungen über den lokalen Transport zählen nicht, 11.1; hinter einem Proxy aus `ws.trustedProxies` zählt die weitergereichte IP, 3.1) | 16 | neue Verbindung schließen |
| Speicher für eine Nachricht auf einem Stream (5.6, seit 0.210) | 4 KiB, danach das Vierfache dessen, was von ihr da ist | nicht mehr anlegen, auch wenn die Länge mehr ansagt |
| gleichzeitig laufende Handshakes (bis zur ersten gültigen Transport-Nachricht, 4) | 64, davon über ein Relay (12.3) höchstens ein Viertel, also 16 (seit 0.209; dort macht der älteste über dasselbe Relay Platz); über QUIC verlangt der Knoten ab 16, deren QUIC-Handshake noch läuft, zuerst den Beweis der Adresse (3.2, seit 0.159) | den ältesten schließen, der neue bekommt seinen Platz (seit 0.165): Sonst hielten 64 Verbindungen, die nichts senden, jeden anderen fern |
| neue Handshakes pro IP (ohne den lokalen Transport, 11.1) | 10 pro Sekunde | neue Verbindung schließen |
| Dauer eines Handshakes (über WebSocket ab der TCP-Annahme, mit dem Upgrade, 3.1; bis zur ersten gültigen Transport-Nachricht, 4) | 10 s | Verbindung schließen |
| Zeit bis zur Zulassung (8.10) | 10 s | Verbindung schließen |
| Antworten auf `$token` für die Referenzen aus dem HELLO (8.7, seit 0.171) | dreimal die Zeit bis zur Zulassung | ohne diese Tokens weiter |
| Idle-Timeout | 5 min ohne offene Aufrufe, eingehende `NOTIFY`s mit laufendem Handler eingeschlossen (6.5); ein offener `node.conn.hold` (12.1) zählt als offener Aufruf | `$goaway` mit Grund 1 (6.6), dann schließen |
| offene eingehende Aufrufe pro Verbindung | 64 | `ERROR 429` (6.5) |
| gepufferte Bytes pro Verbindung (MUSS, 6.5) | 8 MB (Items, die die Anwendung noch nicht abgeholt hat, und zurückgestellte Aufrufe; geschätzt, was es im Speicher belegt) | nicht mehr vom Socket lesen, bis die Anwendung Daten verarbeitet hat (Gegendruck über den Transport; kein Deadlock, weil das Abholen den Puffer leert; Hinweis für Anwendungen in 6.5); ein zurückgestellter Aufruf bekommt `ERROR 429` |
| Bytes pro Verbindung, die auf das Senden warten (MUSS, 6.5, seit 0.170) | 1 MiB für Items und `NOTIFY`s der Anwendung, 16 MiB insgesamt | die Anwendung wartet; ab 16 MiB nicht mehr vom Socket lesen |
| etwas wartet auf das Senden, und der Peer nimmt nichts ab (6.5, seit 0.170) | 30 s | Verbindung schließen |
| eigene Aufrufe, abgebrochen und noch ohne Antwort (6.5, seit 0.171) | 1024 | weitere zählen als offene eigene Aufrufe |
| schnelle Daten (5.7, seit 0.187) | Frame 1024 Byte; je Aufruf wartet beim Sender ein Item, mit `queue` bis 256 (seit 0.201), beim Empfänger 16 oder so viele wie `queue`, wenn das mehr ist; mit Bremse höchstens 256 unterwegs (seit 0.222); je Verbindung beim Sender zusammen 1 MiB, beim Empfänger das Byte-Budget (seit 0.201); 32 wartende `NOTIFY`s; Zähler der letzten 1024 Datagramme; 1024 Einträge in `$fast` | größerer Frame: lokaler Fehler; sonst verfällt das älteste. Methoden darüber gelten als zuverlässig |
| Schritte einer Prüfung gegen ein Schema (7.2, seit 0.171) | 1 000 000 | Verstoß `work` |
| Tokens pro Peer | 8 | weitere ignorieren |
| Vollmachten (8.13, seit 0.204) | 4 je Partner und Token, 64 zusammen, je 16 KiB | weitere ignorieren; bei 4 je Partner bleiben die, die am spätesten enden (seit 0.207) |
| abgelehnte Tokens je Verbindung, solange der Peer die Bedingung der Zulassung nicht erfüllt (8.7, seit 0.207) | 16 | keine weiteren holen, `$present` mit `ERROR 429` beantworten |
| Größe eines Tokens | 4 KB | Token ignorieren |
| Blöcke pro Token | 8 | Token ignorieren |
| Datalog-Auswertung | 1000 Facts aus den Tokens, 100 Iterationen, 5 ms (immer ausdrücklich setzen, die Standardwerte der Bibliotheken unterscheiden sich) | Token gewährt für diesen Aufruf keine Rechte; nicht zwischenspeichern (8.5). Die Zeit ist Wanduhr-Zeit und reicht unter Last nicht immer: Endet die Auswertung wegen der Zeit, SOLL der Knoten sie einmal wiederholen; dauert sie wieder zu lange, gilt sie als zu lange geprüft: `ERROR 429` `busy` (8.5, seit 0.150) |
| Schritte einer Auswertung, wenn die Bibliothek die Zeit nur zwischen den Regeln misst (seit 0.150) | 10 000 je ms der Zeitgrenze, geteilt durch das Gewicht des Tokens (unten) | wie zu lange geprüft, ohne Wiederholung |
| zu lange Prüfungen pro Peer (seit 0.150) | 8 pro Sekunde (festes Fenster ab der ersten) und zusammen höchstens ein Viertel der Zeit (seit 0.151): Haben sie 250 ms gedauert, beginnt keine mehr, und das Fenster ist viermal so lang wie ihre Dauer, mindestens 1 s. Zu dieser Dauer zählt seit 0.161 auch jede Entscheidung, die mindestens ein Fünftel der Zeitgrenze (1 ms) dauert, über alle Tokens des Peers | bis zum Ende des Fensters keine neue Auswertung für diesen Peer: jede gilt als zu lange geprüft. Gespeicherte Entscheidungen gelten weiter |
| Token-Cache | 10 000 Einträge | am längsten nicht benutzten verdrängen |
| Widerrufe je Partner (8.13, seit 0.204) | 10 000 | Eintrag nicht aufnehmen (`full`) |
| Einträge pro Abfrage von `$revocations` (8.8) | 10 000 | Abfrage abbrechen, beim nächsten Nachsehen dort weiter (seit 0.208) |
| Dauer einer Abfrage von `$revocations`, je Root (8.8, seit 0.161) | 30 s | Abfrage abbrechen, eine andere Verbindung fragen |
| Manifest-Cache | 1 000 Einträge und 8 MB, je Methode 64 Byte und ihr Name (seit 0.184) | am längsten nicht benutzten verdrängen |
| Adress-Record | 16 Adressen, 1 KB (ohne `static-ek`) | Record verwerfen |
| Cache statischer ML-KEM-Schlüssel | 10 000 Einträge | am längsten nicht benutzten verdrängen |
| Abruf statischer Schlüssel (4.1) pro IP (ohne den lokalen Transport) | 10 pro Minute | Verbindung ohne Antwort schließen; Eintrag `rejected` mit `keyFetch` (9.3) |
| Neuaufbau für statische Schlüssel (4.1) | 2 pro Verbindungswunsch | Verbindungsfehler |
| gleichzeitige Verbindungsversuche des Verbindungsmanagers (12.1; auch mit `"connect": false`; ein Versuch über ein Relay ist einer, das Wählen des Relays dafür belegt keinen weiteren Platz, seit 0.185 auch dann nicht, wenn die Anwendung oder der Manager dieses Relay gerade selbst wählt: Sobald ein Versuch auf diese Verbindung wartet, braucht sie keinen Platz mehr) | 8 | warten, in der Reihenfolge ihres Starts |
| `node.nat.dialback` pro Aufrufer | 8 pro Minute (bis 0.167: 4), dieselbe Adresse 1 Mal | `ERROR 429` |
| `node.nat.dialback` gleichzeitig im Knoten | 4 | `ERROR 429` |
| `node.load.watch` pro Verbindung | 1 | `ERROR 429` |
| `$invite`: gescheiterte Versuche (`403`) pro IPv4-Adresse, IPv6-/64 bzw. Relay-Peer (seit 0.84) | 5 in 10 min (festes Fenster ab dem ersten Fehlversuch; `400` und `429` zählen nicht) | `ERROR 429` bis zum Ende des Fensters, aber nur für Codes, mit denen dieser Peer kein Token bekäme (falsch, abgelaufen, aufgebraucht; über ein Relay seit 0.125, sonst seit 0.162): Sonst sperrte einer alle anderen aus, die hinter derselben Adresse oder über dasselbe Relay kommen |
| `$invite` im Knoten (seit 0.84) | 4 zugleich, 60 Versuche pro Minute, gezählt nur mit einem Code, der gilt (seit 0.162); seit 0.125 gilt das je Relay-Peer für sich und einmal für alle direkten Verbindungen zusammen | `ERROR 429` |
| Argumente von `$invite` (seit 0.84) | 32 Byte, mit `back` 12 288 Byte (CBOR der Liste) | `ERROR 400` |
| Relay: Reservierungen | 128 | `ERROR 429` |
| Audit-Log: Einträge | 100 pro Sekunde (festes Fenster ab dem ersten Eintrag), Zugriffe (9.3) eigene 100 | verwerfen und zählen; Eintrag `dropped` (9.3) |
| Audit-Log: Größe (seit 0.147) | 16 777 216 Byte (16 MiB) je Tag (UTC), Zugriffe eigene 16 777 216 Byte | bis zum Ende des Tages verwerfen und zählen; alte Einträge verdrängt das nie, sonst könnte ein Angreifer Spuren überschreiben (9.3) |
| Rückstand eines Live-Streams der Admin-API (11.1) | 1024 Items | Stream mit `ERROR 429` beenden |
| Relay: Verbindungen von Peers mit dem Recht (12.3; je Peer und je Ziel seit 0.209) | je Peer 120 Versuche pro Minute (auch gescheiterte; festes Fenster) und 32 zugleich, davon 4 zum selben Ziel; 48 zugleich je Ziel; 256 zugleich im Knoten | bis 500 ms auf einen freien Platz warten (seit 0.213, 12.3), dann `ERROR 429` `relayed connections`; bei zu vielen Versuchen sofort |
| Relay: Wünsche, die auf den Inhaber einer Reservierung warten (12.3, seit 0.209) | 16 | `ERROR 429` an den Wählenden |
| Relay: Inhaber nimmt keinen Wunsch ab (12.3, seit 0.209) | 10 s | Reservierung mit `ERROR 504` `wishes not taken` beenden |
| Ziel: Wünsche von einem Relay (12.3, seit 0.209) | 10 pro Sekunde; 56 zugleich (so viele lässt ein Relay für ein Ziel zu, mit denen der Gäste) | warten, bis die Sekunde um ist; über 56 auslassen |
| Relay: Verbindungen von Gästen (12.3, seit 0.125) | je IPv4-Adresse, IPv6-/64 bzw. Relay-Peer 10 Versuche pro Minute (auch gescheiterte; festes Fenster) und 4 zugleich; 8 zugleich je Ziel; 32 zugleich im Knoten | bis 500 ms auf einen freien Platz warten (seit 0.213, 12.3), dann `ERROR 429` `guests`; bei zu vielen Versuchen sofort |
| mDNS: Antworten (2, seit 0.172 auch pro IP) | 20 pro Sekunde, davon 5 pro IP | nicht antworten |
| Relay: eine Verbindung eines Gastes (seit 0.125) | 256 KiB in beiden Richtungen zusammen, 180 s ab der Annahme durch das Ziel | beide Aufrufe mit `ERROR 429` `guest limit` beenden |
| DHT: Kontakte je Bucket (2.2, seit 0.122) | 20, dazu 4 Ersatzkandidaten; 2 pro /24 (IPv4) bzw. /48 (IPv6) | nicht aufnehmen, nicht fragen |
| DHT: gespeicherte Einträge (2.2, seit 0.122) | 10 000, davon 256 pro IPv4-Adresse bzw. IPv6-/64 | ein Eintrag des Netzes mit den meisten macht Platz (seit 0.172), sonst Ergebnis `full` |
| DHT: Anfragen pro IPv4-Adresse bzw. IPv6-/64 (2.3, seit 0.126) | 50 pro Sekunde | verwerfen, ohne Antwort |
| DHT: `store` pro IPv4-Adresse bzw. IPv6-/64 (2.3, seit 0.126) | 30 pro Minute | Ergebnis `full` |
| DHT: Nonces gegen Wiederholung (2.3, seit 0.126) | 100 000; ab der Hälfte 100 je Netz (IPv4-Adresse bzw. IPv6-/48, seit 0.172) | neue Anfragen verwerfen, ohne Antwort |
| DHT: eigene `ping` (2.3, seit 0.126) | 20 pro Sekunde, je Knoten einer offen | warten (seit 0.136); höchstens 64, darüber auslassen |
| DHT: eigene Suchen (2.4, seit 0.128) | 8 zugleich | warten |
| DHT: eine Suche (2.4, seit 0.128) | 3 offene Anfragen je Pfad, 100 Anfragen insgesamt (gleich auf die Pfade verteilt, seit 0.129), 10 s; wer nach 500 ms nicht geantwortet hat, belegt keinen Platz mehr (seit 0.172) | Suche beenden, es gilt, was da ist |
| DHT: Prüfungen mit `node.dht.join` (2.3, seit 0.129) | 4 zugleich, davon 3 für Kontakte, auf die niemand wartet, und eine je IPv4-Adresse bzw. IPv6-/64; 10 s je Prüfung | warten, höchstens 64; darüber fällt einer der Quelle mit den meisten weg |
| DHT: nach einer gescheiterten Prüfung (2.3, seit 0.129) | Pause 1, 2, 4 … höchstens 60 min je Kontakt; höchstens 10 000 gemerkt | nicht prüfen, kein `ping`; darüber alle vergessen |
| DHT: `dht.cache` (2.4, seit 0.128) | 64 Kontakte, 7 Tage | die ältesten weglassen |
| Mainline: Anfragen (2.5, seit 0.142) | 20 pro Sekunde insgesamt, 1,5 s je Antwort | warten; danach gilt der Gefragte als ausgefallen |
| Mainline: eigene Suchen (2.5, seit 0.142) | 4 zugleich; je 3 offene Anfragen, 200 Anfragen, 15 s | warten; danach gilt, was da ist |
| Mainline: eine Antwort (2.5, seit 0.142) | 1500 Byte, 8 Ebenen, 8 Knoten, `token` 128 Byte, `v` 996 Byte | verwerfen |
| Mainline: `mainline.cache` (2.5, seit 0.142) | 64 Kontakte, 7 Tage | die ältesten weglassen |
| Relay: Datenrate pro Verbindung, je Richtung | 1 MB/s; wer wenig sendet, spart höchstens eine Sekunde davon an (seit 0.209) | nicht mehr lesen (Gegendruck) |
| Relay: Dauer einer Reservierung | 1 h, dann erneuern | Aufruf mit `DONE` beenden |
| Verbindungsversuche des Verbindungsmanagers pro Ziel-IP (IPv6 je /64, ein DNS-Name für sich; Hinweise der Anwendung mitgezählt; über ein Relay zählt die IP des Relays, wenn er es dafür erst wählt) | 10 pro Minute | Versuch auslassen |
| offene `node.conn.hold` (12.1) | 1 pro Verbindung, 256 im Knoten | `ERROR 429` |
| `node.key.sync` (2.6, seit 0.156) | 10 Aufrufe je Verbindung und Minute, 30 s je Aufruf, 16 Erneuerungen je Richtung | `ERROR 429`, `ERROR 504`, `ERROR 400` |
| Port-Weiterleitung: Verbindungen (12.6, seit 0.153) | 64 zugleich je Ziel, dazu wie jeder Aufruf 64 pro Verbindung (oben) | `ERROR 429` `forwarded connections` |
| Port-Weiterleitung: Aufbau der Verbindung zum Ziel (12.6, seit 0.153) | 10 s | `ERROR 503` `target not reachable` |
| Port-Weiterleitung: eine Richtung ist beendet, und in der anderen kommt nichts mehr (12.6, seit 0.153) | 5 min | Aufruf mit `ERROR 504` beenden |

Zähler je IP-Adresse behält ein Knoten nur, solange sie etwas begrenzen; die Fristen stehen in 13.3
(seit 0.132).

Zur Datalog-Auswertung: Die Bibliotheken zählen für die Facts-Grenze alle Facts der
Auswertung, auch die lokalen (8.4, bis 10 000) und die des Aufrufs, prüfen sie aber nur,
wenn neue Facts entstehen. Ein Knoten übergibt der Bibliothek darum
`datalogFacts + Zahl der lokalen Facts + 21` (5 Facts des Aufrufs, höchstens 16 `arg`);
sonst scheitert mit großer `access.datalog` jedes Token mit einer Regel.

**Die Zeitgrenze MUSS auch innerhalb einer Regel greifen** (seit 0.150). Der Holder kann sein Token selbst
um einen Block ergänzen (8.6), auch um einen Check, der alle Kombinationen vieler Facts durchgeht:
Mit 200 Facts und drei Variablen sind das 8 Millionen, in einem Token von 2,7 KB. `biscuit-go` sieht dabei selbst
auf die Uhr. biscuit-auth (Rust, JS) tut es nur zwischen den Regeln; ein einziger Aufruf hielt einen Knoten
in JS darum 11 s an, mit einer vierten Variablen wären es Stunden. Dort begrenzt die Zahl der
Schritte (`max_steps`; jeder betrachtete Fact zählt) die Arbeit: 10 000 je ms der Zeitgrenze, etwas mehr, als ein Rechner in
der Zeit schafft. Der Standardwert der Bibliothek (1000) ist zu klein: Schon 300 Facts in einem Token oder
2000 lokale Facts überschreiten ihn. Was die Schritte beenden, wird nicht wiederholt, denn daran ist das
Token schuld und nicht die Last.

**Ein Schritt ist nicht immer gleich teuer** (seit 0.161). biscuit-auth kopiert mit jedem Fact alle Variablen der Regel und mit ihnen
die Mengen, für die sie stehen, und `.contains()` liest einen Text bis zum Ende. Eine Regel mit 200 Variablen hielt einen Knoten in JS 14 s an.
Wer Schritte zählt, teilt sie darum durch das **Gewicht** des Tokens, immer abgerundet, mindestens ein Schritt:
`1 + v²/256 + v·m/32 + t/512`. `v` ist die größte Zahl von Variablen im Rumpf einer Regel oder Abfrage, jedes Vorkommen zählt, mindestens 1;
`m` die Zahl der Elemente aller Mengen; `t` die Länge des längsten Symbols in Byte. Ein gewöhnliches Token hat das Gewicht 1, eines
mit einer Liste von 100 Peers 4. So dauert auch die teuerste gemessene Prüfung in JS unter 0,1 s statt vieler Sekunden, und sie zählt wie jede zu lange.

Auch so kostet eine zu lange Prüfung bis zum Doppelten der Zeitgrenze, in JS etwas mehr, und Ablehnungen wegen einer
Grenze werden nicht gespeichert (8.5). Darum ist ihre Zahl je Peer begrenzt: Sonst könnte ein Peer mit einem gültigen
Token den Knoten mit immer neuen Aufrufen beschäftigen. Die Zahl allein genügt nicht (seit 0.151): Auf einem
langsamen oder überlasteten Rechner dauert eine Prüfung so lange, dass keine 8 in eine Sekunde passen, und die Grenze
griffe nie. Darum zählt auch ihre Dauer. Und es genügt nicht, nur zu zählen, was die Grenze erreicht (seit 0.161):
Ein Token, das knapp darunter bleibt, kostet mit 8 Tokens fast 40 ms je Aufruf. Eine gewöhnliche Prüfung dauert
0,1 bis 0,2 ms und zählt nicht. Die Zeitgrenze gilt für die ganze Prüfung eines Tokens. Misst die Bibliothek sie je Block
neu (`biscuit-go`), bekommt jeder Block nur seinen Teil, mindestens 1 ms. Der Knoten MUSS die Grenze vor einer Entscheidung prüfen und nicht zwischen den
Tokens desselben Peers: Sonst verdeckte ein teures Token ein gutes, das den Aufruf erlaubt (8.5). Ein Knoten SOLL Policies und lokale Facts (8.4) nur einmal
parsen und den Authorizer beim Start einmal mit einem Probe-Token auswerten, das
denselben Pfad nimmt wie echte Aufrufe (Policies, lokale Facts, Facts des Aufrufs,
Ablauf, Präfix). Sonst kann die erste Prüfung die Zeitgrenze reißen: In JS dauert sie
wegen der Übersetzung des WASM ohne Aufwärmen etwa 20 ms, mit einem zu einfachen
Probe-Token noch 13 ms, mit dem echten Pfad unter 1 ms und danach rund 0,1–0,2 ms.

Warum das Byte-Budget nötig ist: Credits begrenzen nur die Zahl der Items. Ohne Budget
könnte ein Peer im schlimmsten Fall 64 Aufrufe × 16 Items × 64 KB = 64 MB pro
Verbindung belegen.

### 9.3 Vorgaben für Implementierungen

- **Argumente prüfen**: Bibliotheken SOLLEN pro Methode ein Schema für die Argumente
  anbieten (Typen, Längen; Format in Abschnitt 7.2) und es vor dem Handler prüfen. Bei einem Verstoß antwortet
  der Knoten mit `ERROR 400`. Ohne Schema begrenzt nur die Größe eines Frames (5) die
  Argumente.
  - **Reihenfolge**: unbekannte Methode `404`, falsches kind `400` (6.2), nicht erlaubt
    `403` oder zu lange geprüft `429` (8.5), erst dann das Schema `400`. So kann ein Peer ohne Recht die Schemas
    nicht über die Fehler ausspähen. Ein `NOTIFY` mit falschen Argumenten wird still
    verworfen.
  - **Meldung** (SOLL): `<pfad>: <grund>` mit dem Pfad ab `args`, Index und
    Ganzzahl-Schlüssel in Klammern, Text-Schlüssel mit Punkt, z. B.
    `args[0].limits.connections: type`. So melden alle Implementierungen denselben Text.
  - Geprüft wird `args`. `input` (Items des Eingabe-Streams) SOLL der Knoten ebenso
    prüfen, jedes Item vor dem Handler: Beim ersten Verstoß beendet er den Aufruf mit
    `ERROR 400` und der Meldung ab `input` (z. B. `input.n: type`) und bricht den
    Handler ab; das falsche Item erreicht ihn nicht. `item` und `result` beschreiben die
    eigene Ausgabe.
  - **Ausgaben prüfen** (`vectors/output.json`): Der aufgerufene Knoten SOLL Ergebnis
    und Items vor dem Senden gegen `result` bzw. `item` prüfen. Ein falsches Item erreicht
    die Leitung nicht; der Handler bekommt beim Senden den Fehler, jedes weitere Senden
    scheitert ebenso, und der Aufruf endet mit `ERROR 500` ohne Text (wie ein Absturz,
    keine Schema-Details an Fremde), auch wenn der Handler den Fehler abfängt. Lokal
    meldet der Hook `onHandlerError` die Stelle, z. B. `result.total: type` oder
    `item: min` (Pfad wie bei `args`, Wurzel `result` bzw. `item`). Fehlt das Ergebnis,
    wird `null` geprüft. In der Bibliothek abschaltbar, wenn die Prüfung zu teuer ist.
    Der Aufrufer KANN mit der Option `validate` selbst prüfen: Die Bibliothek holt
    `$describe` einmal pro Verbindung und prüft das Ergebnis und jedes Item, wenn die
    Anwendung es abholt; beim ersten falschen Item bricht sie den Aufruf ab (`ERROR 499`)
    und meldet lokal `item: …`, auch beim späteren Abholen des Ergebnisses; ein falsches
    Ergebnis meldet sie als `result: …`. So muss er einem fremden Knoten nicht blind
    trauen.
  Eine Methode KANN eine kleinere Grenze für die Item-Größe festlegen.
- **Audit-Log**: Ein Knoten SOLL protokollieren: abgelehnte Aufrufe (403) und zu lange geprüfte (429 `busy`) mit Peer-ID
  und Methode, Verbindungsfehler (5.1), ungültige Tokens, abgewiesene Verbindungen
  (9.2, 8.10). Das Log selbst hat ein Rate-Limit (9.2). Peer-IDs stehen darin pseudonym,
  Fristen und Kürzung der IP-Adressen in Abschnitt 13.3.
  - **Eintrag** (SOLL, `vectors/audit.json`): CBOR `audit-entry` (Anhang C), also
    `[zeit-ms, art, peer, ip, detail]`. `peer` ist das Pseudonym (16 Byte, 13.3) oder
    `null`, `ip` die Adresse in der Schreibweise aus 13.3 oder `null` (immer `null` bei
    Verbindungen über den lokalen Transport, 11.1).
  - **Arten**:

    | Art | Wann | `detail` | `peer` | `ip` |
    |---|---|---|---|---|
    | `forbidden` | `ERROR 403` auf eine App-Methode; verbotenes NOTIFY nach der Zulassung | Methodenname | ja | nein |
    | `busy` | zu lange geprüft (8.5, seit 0.150): `ERROR 429` `busy` auf eine App-Methode; ein NOTIFY, das darum verworfen wurde | Methodenname | ja | nein |
    | `token` | `addToken` mit anderem Ergebnis als `ok`/`duplicate` (8.7); Token aus `$token` passt nicht zur Referenz; Zettel mit anderem Ergebnis als `ok`/`known` (2.6, seit 0.156) | Ergebnis bzw. `hash`, bei einem Zettel `renewal ` und das Ergebnis | ja | nein |
    | `conn` | Länge 0 oder Entschlüsselung gescheitert | `transport` | ja | ja |
    | `conn` | CBOR oder Frames ungültig, Regel aus 5.1 verletzt | `protocol` | ja | ja |
    | `rejected` | Grenze vor dem Handshake (9.2); bei `handshakes` (seit 0.165) mit der Adresse dessen, der Platz machen musste | `total`, `handshakes`, `ip`, `rate` | nein | ja |
    | `rejected` | Grenze pro Peer nach dem HELLO oder mit der ersten Nachricht (9.2) | `peer` | ja | ja |
    | `rejected` | Abruf statischer Schlüssel pro IP (9.2, seit 0.101) | `keyFetch` | ja | ja |
    | `rejected` | Frist der Zulassung abgelaufen, oder das letzte Token ist widerrufen oder abgelaufen (8.10) | `admission` | ja | ja |
    | `invite` | Einlösen einer Einladung mit `$invite` (2, seit 0.83; geschrieben seit 0.84) | Grund `ok`, `unknown`, `expired`, `used`, `scope` (keine Gruppe mehr in `invite.groups`, seit 0.162), `declined`, `rate`, bei bekannter Einladung ` <id>`; nie der Code | ja | nein |
    | `dropped` | erster Eintrag nach verworfenen (9.2), der wieder Platz hat | Zahl als Text, bei verworfenen Zugriffen dahinter ` access` | nein | nein |
    | `open` | Peer zugelassen (8.10), nur mit `log.access` (seit 0.147) | `in`: er hat sich verbunden, `out`: dieser Knoten sich mit ihm, `local`: über den lokalen Transport (11.1) | ja | ja |
    | `call` | CALL oder NOTIFY angenommen, nur mit `log.access` (seit 0.147) | Methodenname | ja | nein |

  - **Zugriffe** (`open`, `call`, seit 0.147): nur, wenn der Betreiber `log.access` einschaltet (11.4, 13.2). `open` steht
    einmal je Verbindung darin, sobald der Peer zugelassen ist: im geschlossenen Modus mit dem ersten gültigen Token, im
    offenen und über den lokalen Transport sofort. `call` steht darin, wenn Recht und Argumente geprüft sind, also bevor
    die Methode läuft; ob sie gelingt, steht nicht im Log. Nicht hinein kommen die Methoden des Protokolls (`$…`) und
    `node.…`, wohl aber `admin.…` und seit 0.153 `node.forward.open`, denn eine Weiterleitung führt zu einem Programm
    hinter dem Knoten (12.6). Nie Argumente, Ergebnisse oder Inhalte.
  - **Zugriffe verdrängen nichts**: Sie haben eigene Dateien (11.4), eine eigene Rate und eigene Bytes je Tag (9.2). Sonst
    könnte jemand mit vielen erlaubten Aufrufen die Meldungen über abgelehnte aus dem Log halten. Gelesen werden beide
    Teile zusammen, nach Zeit; bei gleicher Zeit zuerst die übrigen Einträge.

  - **Sparsam** (13): Die IP-Adresse steht nur bei Ereignissen der Verbindung (`conn`,
    `rejected`, `open`). Argumente kommen nie ins Log. Ein normales Verbindungsende, Fehler des
    Sockets und gescheiterte Handshakes (ohne Peer-ID, meist Scanner; begrenzt durch
    9.2) kommen nicht ins Log. Ein NOTIFY vor der Zulassung wird ohne Eintrag verworfen.
  - **Voller Tag** (seit 0.147): Passt ein Eintrag nicht mehr unter die Grenze des Tages (9.2), kommt an
    diesem Tag keiner mehr hinein, auch kein kürzerer. Der erste Eintrag des nächsten Tages nennt davor
    die Zahl der verworfenen. Beim Start gilt die Größe der Datei von heute.
  - Fehler beim Schreiben des Logs halten den Knoten nicht an. Was sich nicht schreiben lässt, zählt als
    verworfen.
  - **Lesen** (`admin.log`, 11.1): mit Ordner aus den Tagesdateien ab dem Tag von
    `since`, sonst aus dem Speicher. Ein Knoten SOLL Tag für Tag lesen und senden, nie alle Tage zugleich
    im Speicher halten (seit 0.147). Eine Datei mit kaputtem Ende (Abbruch beim
    Schreiben) wird bis zum ersten Eintrag gelesen, der sich nicht lesen lässt.
- **Lieferkette**: möglichst wenige Abhängigkeiten, Lockfiles mit festen Versionen,
  regelmäßige Prüfung auf bekannte Lücken (z. B. `npm audit`, `govulncheck`,
  `cargo audit`). Eigene
  Kryptographie-Implementierungen (z. B. Noise in JS) MÜSSEN gegen die Testvektoren
  (Anhang B) und gegen eine zweite Implementierung geprüft werden.
- **Fehlertexte**: Bei `ERROR 500` SOLL kein interner Fehlertext gesendet werden
  (Stacktraces, Pfade, Meldungen von Bibliotheken). Text gehört nur zu Codes, die der
  Handler bewusst setzt.
- **Geheimnisse**: Seeds, `dk` und abgeleitete Schlüssel werden nach Gebrauch
  überschrieben, soweit die Sprache das zulässt.
- **Logs sind Metadaten**: Ein Log mit Peer-IDs und Methoden zeigt, wer wann was getan
  hat. Logs MÜSSEN nach 30 Tagen gelöscht werden, wenn der Betreiber nicht ausdrücklich eine andere Frist
  einstellt (13.3); Inhalte von Argumenten gehören nicht ins Log.

### 9.4 Ernstfall: gestohlene Schlüssel

- **Knoten-Schlüssel**: alle Tokens dieses Holders widerrufen, neuen Schlüssel
  erzeugen, neue Tokens ausstellen.
- **Root-Schlüssel**: den Root aus allen Root-Listen entfernen (Konfiguration jedes
  Knotens), einen neuen Root anlegen, alle Tokens neu ausstellen.
- Netze SOLLEN getrennte Roots pro Zuständigkeit verwenden, damit ein Verlust nicht
  alles betrifft.
- **Personendaten**: prüfen, ob Personendaten betroffen sind, und falls ja, die
  Meldepflichten einhalten (DSGVO 72 h, DSG so rasch als möglich; Abschnitt 13.5).

### 9.5 Uhrzeit

Ablauf von Tokens und Gültigkeit von Adress-Records hängen an der Uhr. Wer die Uhr
eines Knotens verstellen kann (z. B. über gefälschtes NTP), kann abgelaufene Tokens
verlängern. Knoten SOLLEN deshalb authentisierte Zeit verwenden (NTS statt NTP). Weicht
die eigene Uhr um mehr als 5 min von den `seq`-Zeiten frischer Adress-Records anderer
Peers ab, SOLL der Knoten das im Log melden.

Eine Uhr, die nur kurz vorging, lässt den Knoten Widerrufe löschen, die noch gebraucht werden. Er holt sie nach,
sobald die Uhr wieder stimmt (8.8, seit 0.161), aber nur, wenn er einen Peer erreicht, der sie kennt.

### 9.6 Quantencomputer

Ein Quantencomputer, der Kryptographie bricht, würde X25519 und Ed25519 brechen.
ChaCha20 und BLAKE2s mit 256 Bit bleiben sicher. Im Profil `pq` ist jede Stelle, an
der ein solcher Rechner Schaden anrichten könnte, hybrid geschützt:

| Was | Bedrohung | Schutz im Profil `pq` |
|---|---|---|
| Vertraulichkeit | heute aufgezeichneter Traffic wird später entschlüsselt | ephemeres ML-KEM-768 (4.1) |
| Authentisierung der Peers | aktiver Angreifer gibt sich als Peer aus | statische ML-KEM-768-Schlüssel (1, 4.1) |
| Root-Schlüssel, Tokens | beliebige Tokens fälschbar | ML-DSA-65-Siegel (8.11) |
| Widerrufe | Widerrufe fälschbar (ungültig machen fremder Tokens) | zweite Signatur mit ML-DSA-65 (8.8) |
| Adress-Records und pkarr-Einträge | auf falsche Adressen lenken | bleibt Ed25519: nur DoS, weil die PQ-Authentisierung scheitert (8.11) |
| Attenuation-Blöcke | Einschränkungen entfernen (nur mit Holder-Schlüssel nutzbar) | Restrisiko (8.11) |

Alles bleibt hybrid: Ein Angreifer muss sowohl das klassische als auch das
Post-Quanten-Verfahren brechen. Damit schadet auch eine spätere Schwäche in ML-KEM
oder ML-DSA allein nicht.

Austauschbarkeit: über das Multicodec-Präfix von Peer-ID und Root-ID, die
`features`-Bits und den Algorithmus-Header in COSE.

Laut dem Entwurf NIST IR 8547 sollen Verfahren wie Ed25519 und X25519 ab 2030 als
veraltet gelten und ab 2035 nicht mehr zulässig sein. Das Profil `classic` ist
deshalb nur eine Übergangsoption.

## 10. Vergleich mit Alligator 1.x

| Was                       | Alligator 1.x                                 | Alligator v2                                   |
|---------------------------|-----------------------------------------------|-------------------------------------------|
| Adressen                  | URL `shs+tcp://key@host:port`, eine pro Eintrag | Peer-ID + Multiaddr-Liste, signierte Records |
| Handshake                 | SHS (~320 B, 2 RTT) + ganzes Manifest         | Noise IK, 1 RTT; 4,7 KB (`pq`) bzw. 222 B (`classic`) |
| Manifest                  | bei jeder Verbindung, mit `desc`/`usage`      | 16-Byte-Hash, Abruf nur bei Cache-Miss    |
| Methodenadressierung      | String-Pfad pro Aufruf                        | Integer-ID (1 Byte)                       |
| Aufrufmodell              | async/source/sink/duplex, kein Stream-Ergebnis | ein Grundelement + notify, Ergebnis auch bei Streams |
| Overhead pro Nachricht    | Box-Stream 34 B pro Chunk                     | 18 B pro gebündeltem Paket                |
| Flusskontrolle            | keine                                         | Credits pro Aufruf                        |
| Rechte                    | replizierte Gruppen/Identitäten (Vollsync)    | Biscuit, lokal geprüft, per Hash gecacht  |
| Leerlauf                  | App-Ping alle 15 s pro Verbindung             | 0 Byte                                    |
| Post-Quanten              | nein                                          | Profil `pq` als Standard: Vertraulichkeit, Authentisierung und Roots hybrid |
| Metadaten                 | Größen und Peer-IDs sichtbar                  | Padding als Standard, verdeckte IDs |
| Verwaltung                | Admin-App, Identitäten und Gruppen per Replikation | einheitliche Admin-API, Tokens offline signierbar |
| Erreichbarkeit            | nicht Teil von Alligator 1.x                  | automatischer Aufbau, Relay, Hole Punching, Lastverteilung |
| Schutz vor Überlastung    | keiner                                        | Grenzen für Verbindungen, Aufrufe, Bytes, Tokens |

Alligator v2 ist mit 1.x nicht kompatibel. Alligator 1.x (zuletzt Version 1.2.2) wird nicht mehr
unterstützt: Seine Versionen sind auf npm als veraltet markiert, sein Repository ist archiviert.
Die Pakete von v2 beginnen deshalb mit 2.0.0.

Handshake und Zusatzkosten im Vergleich. Bei 1.x kommt zum Handshake noch das ganze Manifest
dazu, bei jeder Verbindung; seine Größe hängt von den Methoden ab und fehlt darum hier:

```
1.x: SHS (~320 Byte, ohne Manifest) | SHS: 320
v2 classic (222 Byte) | Nachricht 1: 151 | Nachricht 2: 67 | Längenpräfixe: 4
v2 pq (4720 Byte) | Nachricht 1: 2465 | Nachricht 2: 2251 | Längenpräfixe: 4
```

```
1.x: drei Nachrichten in drei Chunks (102 Byte) | Box-Stream: 34 | Box-Stream: 34 | Box-Stream: 34
v2: drei Nachrichten in einem Paket (18 Byte) | Länge: 2 | MAC: 16
```

## 11. Verwaltung

Verwaltet wird ein Netz mit dem Befehl `alligator` (ein Programm in Rust, seit 0.53;
Befehlszeile und später die Desktop-Oberfläche, siehe `PLANUNG.md`; Ausgaben deutsch
oder englisch nach Systemsprache, `--lang de|en`). Derselbe Befehl startet auch
Knoten, eigene Services (`alligator run <service>`, siehe unten) und Knoten ohne eigene
Methoden: `alligator run [node.json] [--engine rust|node|go] [--program datei]` mit
Admin-API. `rust` (Standard) betreibt den Knoten im Prozess, `node` in Node.js, `go` mit
dem Programm `alligator-node`; `--program` nimmt für `node` und `go` ein anderes Programm,
das die Bibliothek nutzt. Jede Engine meldet sich mit
einer JSON-Zeile auf stdout (`peer`, `addresses`, `webSockets`, `quic`, `local`, `discovery`,
`methods`; `webSockets` seit 0.90: die URLs der WebSocket-Listener nach 3.1; `quic` seit 0.167: die
Adressen `ip:port`, an denen der Knoten QUIC annimmt, 3.2, fehlt in Node.js; seit 0.110
`"newKey": true`, wenn der Knoten gerade seinen Seed angelegt hat, 11.4; seit 0.126 mit der eigenen
DHT `dhtPort`, ihr UDP-Port, und `dhtPortTaken`, der gewünschte, wenn er nicht zu haben war, 2.3; seit 0.172
`pkarrError`, wenn beim Start nicht jedes pkarr-Relay den Eintrag genommen hat, 2).
Alle übrigen Zeilen der Engine, vor und nach der Start-Zeile, gibt `alligator run`
unverändert weiter (seit 0.106; vorher ging die Standardausgabe nach der Start-Zeile
verloren). Ohne Start-Zeile nach 15 s sagt der Befehl, worauf er wartet, und wartet
weiter. Texte anderer Knoten (Namen, Beschreibungen, Fehlertexte, Ergebnisse) schreibt der Befehl nur ohne
Steuerzeichen ins Terminal, sichtbar als `\u001b`, und eine Beschreibung bleibt in ihrer Zeile (seit 0.173).
Hat das Programm eigene Methoden, nennt der Starttext ihre Zahl. Strg+C beendet die Engine sauber (sie bekommt es selbst) und der Befehl
meldet „Knoten beendet“; ein zweites Strg+C beendet sie sofort.
`alligator ui` startet die Desktop-App (`alligator-ui` neben dem Befehl, Tauri, seit 0.55);
sie kann seit 0.57 auch signieren (Root-Datei, Tokens, Widerrufe, Tickets mit QR-Code)
und seit 0.58 Knoten starten wie `alligator run node.json` (dieselben Engines und dieselbe
Start-Zeile; seit 0.115 auch ein eigenes Programm ohne Start-Zeile, etwa eines aus
`alligator new`: Ob es läuft, fragt die App seinen Knoten über den lokalen Transport), neue anlegen wie `alligator node init` und `node.json` bearbeiten. Von der
App gestartete Knoten laufen weiter, wenn das Fenster zu ist (Symbol im Infobereich), und
enden mit der App. Seit 0.59 gibt es sie als Installer mit signierten Updates (11.5).
Ein Ticket aus `node.json` nimmt ohne angegebene Adressen die Listen-Adressen außer
`0.0.0.0`, `::` und Port 0 (den wählt erst das System beim Lauschen).
`root`, `token`, `ticket` und `release` (Updates signieren, 11.5) laufen offline mit dem
Root-Schlüssel, `node …` spricht mit laufenden Knoten. Dieser Abschnitt legt fest, was
jede Knoten-Implementierung dafür anbieten MUSS, damit ein Admin Knoten in JS, Go und
Rust gleich verwalten kann.

`alligator new project|network|service <name>` (seit 0.110) legt Projekte an: Code je Service
unter `services/<name>` (Rust, TypeScript oder Go), die Einstellungen je Netz getrennt davon
unter `networks/<netz>/<service>` (`node.json` und `access.datalog` nach 11.4, ohne Seed) und
je Netz ein `net.json` mit Profil, Roots und der Adresse zum Lauschen. Der Root jedes
Netzes liegt außerhalb des Projekts, in `.alligator` im Benutzerordner (`ALLIGATOR_HOME`).
`project.json` und `net.json` liest nur der Befehl; ein Knoten braucht zur Laufzeit nur seinen
Ordner mit `node.json`.

**Das Netz `dev` hat jeder Entwickler für sich** (seit 0.189): `networks/dev/` ist nicht in Git, denn Schlüssel, Peer-IDs und
Root darin gelten nur auf einem Rechner. Was für alle gilt, steht in `project.json`: `alligator allow` und `deny` im Netz
`dev` führen dort unter `allow` Buch, wer wen aufrufen darf (`{"allow": {"<aufrufer>": ["<service>"]}}`). Nach `git clone` legt
`alligator new network dev` ein eigenes an, mit Einstellungen für jeden Service des Projekts, und stellt die Tokens für alle
Einträge dort gleich aus; mit einem fremden Root (`--root`) nennt es stattdessen die Befehle. `alligator dev` ohne
dieses Netz sagt, was zu tun ist. Für einen Service, der später mit `git pull` kommt, legt es die Einstellungen an, und es nennt
jede Erlaubnis aus `project.json`, für die hier ein gültiges Token fehlt.

**Der `appKey` eines neuen Netzes ist zufällig** (seit 0.144): 16 Byte in base32 wie bei der Peer-ID
(1), klein, 26 Zeichen. In einem Projekt steht er in `networks/<netz>/app.key`, und jeder Service hat
eine Kopie neben seiner `node.json`, die sie als `appKeyFile` nennt (11.4): Auf einen Server kommt nur
dieser Ordner. Keine dieser Dateien gehört in Git; wer `new network` aufruft, SOLL sie zusammen mit dem
Root sichern. `node init` ohne `--app-key`, `--app-key-file` und `--invite` macht genauso ein neues Netz,
mit `app.key` neben `node.json`, und sagt das. Der Befehl zeigt den `appKey` nie, nur den Pfad.
- **Fehlt `app.key`** beim Start mit `dev` oder `run`, z. B. nach `git clone`, kommt die Kopie aus dem
  Netz und umgekehrt. Hat sie niemand auf diesem Rechner, entsteht für `dev` ein neuer Schlüssel; für
  jedes andere Netz ist es ein Fehler, der sagt, woher die Datei kommt (Team oder Sicherung). Ein neuer
  Schlüssel wäre dort unbemerkt ein zweites Netz.
- **Erratbar** ist ein `appKey` mit weniger als 20 Zeichen oder mit dem Namen des Projekts, des Netzes
  oder eines Service darin (ab 3 Zeichen, ohne Groß und Klein; ein Schlüssel in der zufälligen Form von
  oben zählt nicht, dort ist es Zufall). Der Befehl warnt beim Anlegen, bei `node check` und, wenn `dht`
  oder `mainline` an ist, beim Start und in `node status`. Ein Fehler ist es nicht: Tests und Netze nur
  auf einem Rechner brauchen kein Geheimnis.
- Ein Projekt von vor 0.144 hat den `appKey` in `net.json` und in jeder `node.json`; das gilt weiter,
  auch für neue Services darin.

`alligator new app <name>` (seit 0.113) legt unter `apps/<name>` ein Programm für die Rechner der
Benutzer an: je Installation ein Knoten mit eigenem Schlüssel. Beim ersten Start legt es
`node.json`, `access.datalog` und den Seed im Datenordner des Benutzers an und nimmt eine
Einladung an (2); danach startet es ohne sie. Es lauscht nicht (kein `listen`), hält die
Verbindung zum einladenden Service (`connect.keep` mit einem Ticket) und erlaubt zuerst
niemandem, seine Methoden aufzurufen. Im Projekt stehen dafür keine Einstellungen, nur in `project.json`,
welchen Service die App aufruft (`{"apps": {"<app>": "<service>"}}`, seit 0.195).
`alligator dev [name]… [--network dev]` (seit 0.110) baut und startet die Services eines Projekts
mit dem Werkzeug ihrer Sprache (erkannt an `Cargo.toml`, `package.json` oder `go.mod`) und den
Einstellungen aus diesem Netz, zeigt ihre Ausgabe mit dem Namen davor und baut und startet einen
Service neu, wenn sich sein Code oder seine Einstellungen ändern. Baut er nicht, läuft die vorige
Fassung weiter. Antwortet ein gestarteter Service, schreibt `dev` die Dateien von `alligator types` neu, die im Projekt
von ihm stammen und nicht mehr zu ihm passen (seit 0.177, unten). Im Netz `dev` startet es auch die Apps des Projekts
(seit 0.195, PLANUNG DA): mit `--data networks/dev/.apps/<app>`, und solange dort keine `node.json` liegt, mit einer Einladung
als letztem Argument. Die holt es sich, sobald der Service antwortet, für die Gruppe `users`, einmal gültig und 10 min lang.
Ohne Eintrag in `project.json` nimmt es den einzigen Service des Projekts; gibt es mehrere, sagt es, was fehlt, und startet den Rest.
`alligator allow <aufrufer> <service> [--network dev]` (seit 0.112) erlaubt einem Service eines
Projekts, einen anderen aufzurufen: Es stellt mit dem Root des Netzes ein Token für die Peer-ID
des Aufrufers aus, nur mit dem Präfix `<service>.` und für höchstens 90 Tage, legt es in dessen
`held/` (gebunden an den Service, 11.4) und trägt den Service unter `peers` in dessen `node.json`
ein. Noch einmal ausgeführt, ersetzt es das Token durch ein neues. In `dev` kennt es Peer-ID und
Adresse aus dem Projekt (ein fehlender Seed entsteht wie beim ersten Start; ein Service ohne festen
Port bekommt einen). In anderen Netzen stehen sie unter `peers` in `net.json`, einmal eingetragen mit
`alligator network add <service> <peer-id|ticket> [--addr …] [--also]`.

**Mehrere Instanzen eines Service** (seit 0.189): Läuft er auf mehreren Servern, hat jeder seinen eigenen Schlüssel. `network add … --also`
trägt eine weitere Instanz ein, statt den Eintrag zu ersetzen; für eine bekannte Peer-ID ersetzt es nur deren Adressen. Der Name steht dann in
`net.json` und beim Aufrufer unter `peers` für alle (11.4, höchstens 16), und `namedCall` verteilt die Aufrufe (12.1). Hat der Aufrufer
mehrere Instanzen, stellt `allow` jeder ein eigenes Token aus. Alle liegen in demselben `held/`, das auf jeden Server kommt; ein Knoten nimmt daraus nur
Tokens, deren Holder er ist (11.4). `deny` widerruft die Tokens aller Instanzen, `network renew --exclude <service>` schließt alle aus.

`alligator deny <aufrufer> <service> [--network dev]` (seit 0.117) nimmt das zurück: Es widerruft
mit dem Root des Netzes (8.8) alle noch gültigen Tokens, die `allow` je für dieses Paar ausgestellt
hat, auch verlängerte, von denen es im Projekt nur noch Kopien geben kann (11.3), löscht das Token
beim Aufrufer und den Eintrag unter `peers`, wenn `allow` ihn geschrieben hat und er seither gleich
blieb. Ein laufender Service in `dev` bekommt die Widerrufe sofort (`admin.revocations.put`), sonst
liegen sie in seinem `revocations/` (11.4); für einen Server sagt der Befehl, welche Dateien
dorthin gehören. Ein Verbot auf Dauer ist das nicht: Rechte aus anderen Tokens, Gruppen und
Einladungen bleiben. `alligator allow ls [service] [--network …]` (seit 0.117) zeigt je Netz, wer
wen aufrufen darf und bis wann, dazu die Rechte der Gruppen aus `access.datalog`; es liest nur
Dateien, braucht keine Passphrase und keinen laufenden Knoten.

`alligator network renew [--network dev] [--exclude <service|peer-id|ticket>]… [--readmit …] [--fast]` (seit 0.155)
gibt einem Netz des Projekts einen neuen `appKey` (2.6), signiert mit dem Root des Netzes: gültig nach 7 Tagen, mit
`--fast` nach 1 Stunde. `--exclude` schließt aus, `--readmit` lässt wieder zu. Zuerst liest der Befehl, was die Services im Projekt schon
wissen. Aus ihren Dateien übernimmt er nur, was ein Root des Netzes signiert hat oder ein Peer, dem ein Token davon jetzt `node.key.renew` gibt, und warnt vor dem Rest (seit 0.164): Der neue
Zettel wiederholt die Ausschlüsse mit der Unterschrift des Roots, und wer in den Ordner eines Service schreiben darf, soll sich diese nicht holen können. Scheitert eine Kopie, bekommen die anderen Services sie trotzdem. `renewals.key` schreibt er neben `net.json` und in den Ordner jedes Service, außer bei Ausgeschlossenen und bei einem
mit anderem `appKey`, vor dem er warnt. Laufende Services in `dev` merken es selbst; für Server sagt der Befehl, welche
Datei dorthin gehört. Seit 0.156 genügt einer, der mit den anderen verbunden ist: Er gibt den Schlüssel weiter. `dev`, `run` und `new service` holen später aus dem Ordner des Netzes, was einem Service fehlt. Der Befehl zeigt
keinen Schlüssel, nur den Pfad; die Datei gehört wie `app.key` in die Sicherung und nicht in Git. `deny` nimmt nur das
Recht aufzurufen und nennt danach diesen Befehl.

`alligator node key [--renew] [--fast] [--exclude <peer-id|ticket>]… [--readmit …]` (seit 0.156) zeigt den Netzschlüssel eines laufenden
Knotens (`admin.key.status`, 11.1): seit wann er gilt, wer ihn erneuert, wer ausgeschlossen ist. Mit einer Option ruft er
`admin.key.renew` auf. `--exclude` allein nimmt `later`: Ist der letzte Schlüssel noch keine 7 Tage alt, wartet der Ausschluss auf den nächsten.
Mit `--renew` oder `--fast` geschieht er sofort.

`alligator token revoke <datei|revocation-id> --node <node.json|ordner>` (seit 0.152) widerruft ein einzelnes
Token und schreibt wie `deny` alle Widerrufe des Roots in `revocations/` dieses Knotens (mehrfach möglich),
auch wenn das Token schon widerrufen war. Der Root MUSS dort unter `roots` stehen, sonst wird nichts signiert.
Der Knoten liest die Dateien beim nächsten Start. Laufen **mehrere Instanzen mit demselben Schlüssel**, braucht
jede die Widerrufe: `admin.revocations.put` erreicht nur eine davon.

`alligator types [ziel] --lang ts|go|rust [--out datei] [--prefix p.]` (seit 0.114) fragt einen
laufenden Knoten nach `$manifest` und `$describe` (7) und schreibt eine Quelldatei mit Typen und
je Methode einer Funktion, die sie aufruft. Wen die Funktion aufruft, sagt eine Peer-ID oder (seit 0.192) der
Name eines Service unter `peers` (11.4); hat er mehrere Instanzen, verteilt sie die Aufrufe wie in 12.5.
Ein zentrales Verzeichnis braucht es dafür nicht. Das
Ziel ist dasselbe wie bei `alligator node …` (unten); eine Einladung allein genügt nicht, weil
`$describe` erst nach der Aufnahme antwortet (7.1). Die Datei nennt den Knoten (gekürzt) und den
Hash seines Manifests; derselbe Knoten ergibt dieselbe Datei, darum fragt der Befehl nie in einer
Sprache (7.2) und nimmt die Standardtexte. Unbekannte Formen eines Schemas (7.2)
werden zum allgemeinen Wert. Namen und Beschreibungen sind Daten eines fremden Knotens: Ein
Werkzeug, das daraus Code erzeugt, MUSS dafür sorgen, dass sie weder einen Kommentar noch ein
Zeichenketten-Literal beenden, und SOLL empfangene Werte gegen das Schema prüfen, bevor sie den
erzeugten Typ bekommen. Die Datei kann älter sein als der Knoten. Beim Lesen eines Ergebnisses
oder Items übergeht der erzeugte Code deshalb auf jeder Ebene die Felder eines `struct` und die
Elemente am Ende eines `tuple`, die sein Schema nicht kennt; sie stehen nicht im gelesenen Wert.
In einer `union` nimmt er die passende Form, bei der er am wenigsten übergeht, bei Gleichstand die
erste: Eine Form, die genau passt, geht also immer vor. Alles andere bleibt ein Fehler, der die
Stelle nennt (`result.width: missing`). Das gilt nur für den Aufrufer: Argumente und Items des
Eingabe-Streams prüft der Knoten streng nach 7.2.
Ist das Ziel ein Service des Projekts (die `node.json` liegt unter `networks/<netz>/<service>/`) und liegt die mit `--out`
genannte Datei im selben Projekt, nennt ihre dritte Zeile den Service und die Optionen (seit 0.177, PLANUNG PN21), z. B.
`// Service greeter, --lang ts --prefix greeter. (alligator dev keeps this file up to date)`. Daran erkennt `alligator dev`,
was es neu schreiben darf: nur Dateien, deren erste Zeile sie als erzeugt ausweist, nicht in `target`, `node_modules`,
`dist` und versteckten Ordnern. Eine Zeile mit einer unbekannten Option lässt es stehen. `--check` vergleicht die zweite
und die dritte Zeile nicht.

`alligator run <service> [--network dev] [-- argumente…]` (seit 0.115) baut einen Service und
startet ihn einmal, in jeder Sprache gleich: Rust mit `--release`, die Ausgabe des Programms
unverändert, sein Exit-Code ist der des Befehls. Strg+C und SIGTERM beenden es sauber. `<service>`
ist ein Service des Projekts oder ein Ordner mit einer Paketdatei, seine Einstellungen liegen dann
in `node/`. **Code geht vor**: Liegt in dem Ordner auch eine `node.json`, startet trotzdem der
Service; den Knoten ohne eigene Methoden startet die Datei selbst (`alligator run ordner/node.json`).
Was nach `--` steht, bekommt das Programm unverändert hinter dem Pfad der `node.json`; ebenso bei
`alligator dev` mit genau einem Service und bei `--program`.

Die Befehlszeile erreicht einen laufenden Knoten über die Admin-API (`alligator
node …`, informativ):
- **Ziel lokal**: `node.json` genügt; daraus folgen Peer-ID, App-Key, Profil und die
  Adresse des lokalen Transports (11.1). Ein Token braucht es nicht.
- **Ziel über das Netz**: Peer-ID, Adresse, App-Key, Profil und ein Token, das der Root
  dem Admin ausgestellt hat. Der Admin ist ein Peer mit eigener Identität (`admin.seed`,
  wie `node.seed` nie einchecken); dieselbe Identität SOLL er auch lokal nehmen, damit
  das Audit-Log ihn wiedererkennt.
- Das gemerkte Ziel (`admin.target.json`) enthält Pfade, den App-Key des Netzes und nach einer Erneuerung auch die neuen
  Netzschlüssel, aber keinen Seed und kein Token. Der Befehl schreibt es wie `renewals.key` (2.6), nur für den Benutzer lesbar.
- **Netzschlüssel** (seit 0.156): Hat das gemerkte Ziel über das Netz Erneuerungen, fragt der Befehl nach dem Verbinden, was er davon noch nicht kennt
  (2.6), und merkt es sich beim Ziel, Feld `renewals`. Beim nächsten Mal wählt er mit dem Schlüssel, der dann gilt. So kommt er auch lange nach
  einem Wechsel noch herein. Scheitert das Fragen, stört das den Aufruf nicht.
- **Statische Schlüssel** (seit 0.115): Im Profil `pq` merkt sich der Befehl den statischen
  Schlüssel jedes Knotens, den er über das Netz erreicht hat (4.1), in `admin.keys.json` neben
  `admin.target.json`, höchstens 100. Sonst holte ihn jeder Aufruf neu, und `keyFetchesPerIp`
  (9.2) wies bald alle ab. Der Schlüssel ist öffentlich und gehört fest zur Peer-ID (1); ein
  Eintrag, der nicht zu ihr passt, zählt nicht. Kommt schon beim Holen keine Antwort, sagt der
  Befehl das und nennt die möglichen Gründe; welcher es war, kann er nicht wissen.
- **Wiederholen** (seit 0.115): `node call` wiederholt einen Aufruf nach `421` über eine neue
  Verbindung wie `nodeCall` (12.1, seit 0.179 bis 15 s nach dem ersten), Streams nicht.
- **Neuer Knoten aus einer Einladung** (seit 0.115): `node init --invite` trägt ohne `--listen`
  keine Adresse zum Lauschen ein; ein solcher Knoten ruft nur andere auf.
- **Ziel ohne Angabe** (seit 0.104): erst die Optionen, dann das gemerkte Ziel, dann die
  `node.json` im Arbeitsordner; `--node` nimmt auch einen Ordner (dessen `node.json`).
  Wo Peer-ID und Adresse verlangt sind, genügt ein Ticket (2): `--peer alg1…` (Text oder
  Datei, `--addr` dann nur zusätzlich) und `node connect <node.json|ordner|ticket|peer-id>`;
  das Profil folgt aus der Peer-ID. Auch `token issue` nimmt ein Ticket statt der Peer-ID.
- **Klare Meldungen** (seit 0.104): Lauscht an der Adresse niemand (keine Pipe, kein
  Socket, TCP abgewiesen), meldet das Werkzeug „kein Knoten läuft“ bzw. „niemand
  antwortet“ statt eines gescheiterten Handshakes (Rust: `TransportError::Unreachable`).
  Die Codes 403, 404, 429, 499, 502, 503 und 504 erscheinen mit einer Erklärung. Eine
  Adresse, die Git Bash in einen Pfad verwandelt hat (`C:/Program Files/Git/ip4/…`),
  lehnt der Befehl mit Hinweis auf `MSYS_NO_PATHCONV=1` ab. `alligator --version`
  nennt die Version.
- **Lesbare Ausgabe** (seit 0.104): Zeiten als Datum (`since`, `end` in `node peers`),
  leere `addresses` als Hinweis, dass der Knoten keine öffentliche Adresse kennt, Bytes,
  die `$describe` als Multiaddr beschreibt (z. B. `node.nat.observed`), als Text.
  `node methods --own` zeigt nur die Methoden ohne `admin.` und `node.`. `node call`
  ruft die Protokoll-Methoden `$manifest`, `$lookup`, `$describe` und `$ping` über ihre
  feste ID (7.1). `node methods` fragt den Knoten in der Sprache des Befehls (7.2, seit 0.146); für die
  eingebauten Methoden haben Befehl und App eigene Texte. `node status` zeigt die DHT in Worten (seit 0.128): Rolle, Zustand, Kontakte, bei
  wie vielen Servern der eigene Eintrag liegt; mit `verify` sagt es, dass die Kontakte geprüft sind
  (seit 0.129). Die Tabelle von `--candidates` hat ausgerichtete Spalten und gekürzte
  Peer-IDs (6 Zeichen … 6 Zeichen, wie die App). Beschreibungen eingebauter Methoden
  (`desc` in `$describe`) nennen keine Nummern aus PLANUNG.
- **Als ein Knoten aufrufen** (seit 0.107): `--as <node.json|ordner>` nimmt über das Netz
  (`--peer`) die Identität dieses Knotens und seine Tokens aus `held/`, die für das Ziel
  zuerst (wie der Knoten selbst, EL26), statt `admin.seed` und `--token`; der `appKey`
  kommt aus seiner `node.json`. So ruft man z. B. als eingeladener Knoten. Lokal gilt
  `--as` nicht. `node config set invite.groups='["g"]'` schaltet Einladungen ein.
- **In der DHT suchen** (seit 0.128): `node dht lookup <peer-id>` (auch ein Ticket) lässt den Knoten
  nur in seiner DHT suchen (`admin.dht.lookup`) und gibt die Adressen aus, je eine Zeile, dazu auf
  stderr, wann der Record veröffentlicht wurde. Nichts gefunden oder `dht` aus: Meldung, Exit-Code 1.
- **Abbrechen** (seit 0.106): Strg+C während `node call` (auch mit `--balance`) bricht den
  Aufruf mit CANCEL ab (ERROR 499, 6.1), schließt die Verbindung geordnet und meldet
  das; ein zweites Strg+C beendet den Befehl sofort.
- Ein still gescheiterter Handshake (9.3) sieht für das Werkzeug gleich aus, ob die
  Peer-ID oder der App-Key falsch ist oder eine Grenze griff. Ein Werkzeug SOLL ihn
  darum wenige Male mit wachsender Pause wiederholen (z. B. 250, 500, 1000 ms) und dann
  alle möglichen Ursachen nennen.
- Schließt der Knoten die Verbindung erst nach dem Handshake (nicht zugelassen, 8.10: kein
  gültiges Token bis zur Frist), sieht das Werkzeug beim ersten Aufruf `502`. Es SOLL das
  als „nicht zugelassen“ melden, mit den Ursachen: kein Token für die eigene Peer-ID,
  Token abgelaufen oder widerrufen, Root dem Knoten unbekannt, Grenze des Knotens.
- Die eigene Identität hat je Profil eine eigene Peer-ID (gleicher Seed). Ein Werkzeug
  SOLL beide zeigen; ein Token für das Werkzeug nennt die ID im Profil seines Roots.
- **`node call` nach Art** (0.68): Die Art steht im Manifest (7.1). Ein Aufruf zeigt das
  Ergebnis, Notify nichts. Eine Source zeigt ihre Items je als Zeile (JSON, Bytes als
  `hex:…`); mit `--out datei` gehen Bytes-Items in die Datei, ein anderes Item ist ein
  Fehler. Sink und Duplex senden `--in datei` in Stücken zu 32 KiB als Bytes, sonst je
  Zeile der Standardeingabe ein Item (JSON, `hex:…` oder Text; leere Zeilen zählen nicht,
  Ende mit Strg+Z bzw. Strg+D); ein Duplex zeigt die Antworten, während er sendet. Nach
  einem Stream folgt das Ergebnis als letzte Zeile, außer es ist `null` (bei Sink immer).
  `--in` passt nur zu Sink und Duplex, `--out` nur zu Source und Duplex. Mit `--balance`
  (12.5) gilt dasselbe; ein verteilter Sink nimmt seine Eingabe vorab als Liste, weil er
  woanders neu beginnen kann. Am Ende schließt der Befehl seine Verbindungen sanft (6.6),
  so geht auch ein Notify sicher hinaus (seit 0.69; vorher wartete er dafür auf eine
  Antwort von `$describe`).
- Hat eine Methode ein Argument-Schema (`args` als Tupel, 7.2), SOLL ein grafisches
  Werkzeug ein Formular daraus anbieten (ein Feld je Element nach Typ, `opt` am Ende
  leer = weggelassen) und JSON nur auf Wunsch. Listen und Maps als Einträge zum
  Hinzufügen und Entfernen, optionale Felder eines `struct` zum Einschalten, bei `union`
  zuerst die Form; ebenso für die Items des Eingabe-Streams (`input`).
- Geheimes zeigt ein Werkzeug verdeckt, bis man es aufdeckt: Tokens, Tickets,
  Passphrasen, den App-Key (auch in `node.json` im Editor). Kopieren gibt den ganzen
  Wert. IDs (Peers, Roots, Widerrufe) sind keine Geheimnisse; ein Werkzeug SOLL sie
  auf Wunsch trotzdem überall verdecken können (Blicke über die Schulter).
- Dateien: Ein Wert ist auf knapp 64 KB begrenzt (5). Ein Werkzeug sendet eine Datei
  darum an Methoden der Art 1 oder 3 als Folge von Bytes-Items (Stücke bis 60 KB) und
  schreibt Bytes-Items von Art 2 oder 3 auf Wunsch aneinandergehängt in eine Datei.
  Einzelne Bytes-Werte (Argument, Ergebnis) bis 60 KB DARF es aus einer Datei lesen
  bzw. in eine speichern. Dateien liest und schreibt der Teil mit Dateizugriff, nicht
  die Oberfläche.
- Argumente auf der Befehlszeile sind JSON, Bytes `hex:…`; die Antwort zeigt Bytes als
  `hex:…` und Peer-IDs als Text. Fehler zeigt sie mit Code und der Meldung des Knotens,
  z. B. `400 args[0].seed: unknown` (9.3).

### 11.1 Admin-API

Die Admin-API besteht aus gewöhnlichen Anwendungsmethoden mit dem Präfix `admin.`. Sie
stehen im Manifest, ihre IDs vergibt der Knoten wie bei allen Anwendungsmethoden, und
der Authorizer prüft sie nach Abschnitt 8. Ein Admin bekommt Zugriff z. B. mit
`right_prefix("admin.")`. Die Implementierungen vergeben ohne andere Wahl die IDs 40 bis
54 in der Reihenfolge der Tabelle (`admin.status` 40 bis `admin.config.set` 54, ohne
`admin.privacy.*`), dazu `admin.privacy.export` 55, `admin.privacy.delete` 56 und
`admin.privacy.log` 85 (seit 0.147),
`admin.roots.info` 83 und `admin.roots.scope` 84 (0.96; 57–65 sind für `node.load.*`,
`node.nat.*` und `node.relay.*` vergeben, 66–81 für Einladungen und eigene Geräte, 82 für
`node.conn.hold`, 90–92 für die DHT: `node.dht.info` 90, `node.dht.join` 91, `admin.dht.lookup` 92; 93 für `node.forward.open`),
`admin.key.status` 95 und `admin.key.renew` 96 (seit 0.156); eine Anwendung DARF
andere wählen, nur 94 ist fest für `node.key.sync` (4, Bit 4). `$describe` liefert für jede
Admin-Methode `desc`, `args`, bei Streams `item`, und `result` (7.2); die Schemas stehen
in `vectors/schema.json` (`admin`) und sind in allen Implementierungen dieselben Bytes.
`admin.config.set` nimmt ein `struct` mit `mode` (`open`/`closed`), `listen`, `limits`
(Map mit `uint`), `metadata` (`uint`, 0 oder 1), `adminRemote`, `trustGroupsFrom` (Liste
von Root-IDs oder `null`, 0.95), `invite` (Map, seit 0.107) und `log` (Map, seit 0.147, nur über den lokalen
Transport); jeder andere Schlüssel ist
`unknown`. `limits`, `invite` und `log` ändern nur die angegebenen Schlüssel, die übrigen bleiben;
geprüft wird die ganze `node.json` danach (11.4).

| Methode | kind | Argumente | Ergebnis bzw. Items |
|---|---|---|---|
| `admin.status` | 0 | `[]` | `admin-status` (Anhang C) |
| `admin.peers` | 2 | `[live: bool]` | Items: `peer-info` (Anhang C); Ergebnis: Zahl der Items |
| `admin.log` | 2 | `[since: uint, live: bool]` | Items: Einträge des Audit-Logs (9.3, `audit-entry`) ab `since` (Zeit in ms); Ergebnis: Zahl der Items |
| `admin.roots.ls` | 0 | `[]` | `[* root-id]`: die Roots aus `node.json`, ohne den eigenen (8.1), auch die mit Bereich (seit 0.96; von 0.82 bis 0.95 kamen diese als Objekt) |
| `admin.roots.info` | 0 | `[]` | `[* root-info]` nach ID in Textform sortiert, ohne den eigenen; `scope` nur bei einem Root mit Bereich (8.12, seit 0.96) |
| `admin.roots.add` | 0 | `[root-id, ? root-pq-key / null, ? scope]` | `null`, auch wenn der Root schon da ist; `root-pq-key` im Profil `pq` (11.4); passt der Root nicht zum Profil oder der Schlüssel nicht zum Hash in der Root-ID (seit 0.207), `ERROR 400`. `scope` (seit 0.96, statt `groups` aus 0.82) gilt nur für einen neuen Root, ein vorhandener bleibt, wie er ist; ein falscher Bereich `ERROR 400` |
| `admin.roots.scope` | 0 | `[root-id, scope / null]` | `null`; setzt den Bereich (8.12), `null` entfernt ihn; `ERROR 404`, wenn der Root nicht in `node.json` steht, `ERROR 400` bei falschem Bereich mit den Befunden (seit 0.96) |
| `admin.roots.remove` | 0 | `[root-id]` | `null`; eine ungültige Root-ID gibt `ERROR 400` (vor 404), `ERROR 404`, wenn er nicht in `node.json` steht |
| `admin.groups.ls` | 0 | `[]` | `[* group]` nach Namen sortiert (`group` in Anhang C, 8.4) |
| `admin.groups.set` | 0 | `[name, [* methode], [* präfix]]` | `null`; ersetzt die Gruppe ganz; ohne Methoden und Präfixe `ERROR 400` |
| `admin.groups.remove` | 0 | `[name]` | `null`; `ERROR 404`, wenn die Gruppe unbekannt ist |
| `admin.tokens.ls` | 0 | `[]` | `[* token-ref]` aufsteigend: eigene Tokens des Knotens als Holder |
| `admin.tokens.put` | 0 | `[token-text, ? root-id]` (11.2) | `token-ref`; ein abgelehntes Token gibt `ERROR 400` mit Grund (`token rejected: <grund>`); mit `root-id` ein Token eines Roots, dem der Knoten nicht vertraut (seit 0.84) |
| `admin.tokens.remove` | 0 | `[token-ref]` | `null`; `ERROR 404`, wenn unbekannt; löscht auch `held/<token-ref>.root` und `.from` (seit 0.86) |
| `admin.revocations.put` | 0 | `[eintrag]` | `null`, wenn neu oder schon bekannt; sonst `ERROR 400` mit Grund (ungültig, unbekannter Root, abgelaufen, `seq` schon vergeben) |
| `admin.privacy.export` / `.delete` | 0 | `[peer-id]` | `privacy-export` bzw. `privacy-delete` (Anhang C); Auskunft bzw. Löschung (13.4); eine ungültige Peer-ID gibt `ERROR 400` |
| `admin.privacy.log` | 2 | `[peer-id]` | Items: alle Einträge des Audit-Logs zu dieser Peer-ID (`audit-entry`), die ältesten zuerst; Ergebnis: Zahl der Items (13.4, seit 0.147); eine ungültige Peer-ID gibt `ERROR 400` |
| `admin.dht.lookup` | 0 | `[peer-id]` | `address-record / null` (2, als `bstr`): der Record mit der höchsten `seq`, gesucht nur in der DHT (2.4, seit 0.128), höchstens 10 s lang; `null` = nicht gefunden. Nur mit `dht` im Manifest; `ERROR 400` bei ungültiger Peer-ID, `503`, solange die DHT noch startet |
| `admin.invites.ls` | 0 | `[]` | `[* invite-info]` (Anhang C) nach `id` sortiert, nie der Code; ohne `invite` `[]` (2, seit 0.83) |
| `admin.invites.create` | 0 | `[invite-create]` (Anhang C) | `{"id", "text", "expires", ? "omitted"}`; `omitted` (seit 0.127): die Adressen als Text, die nicht in die Einladung passten (2), in der Reihenfolge der Kandidaten; fehlt, wenn alle passen; Fehler `ERROR 400` mit Pfad, z. B. `args[0].groups[1]: scope` für eine Gruppe außerhalb von `invite.groups`; ohne `invite` `ERROR 400` (2, seit 0.83) |
| `admin.invites.remove` | 0 | `[id]` | `null`; löscht eine offene Einladung; `id` nicht 16 kleine Hex-Zeichen `ERROR 400`, unbekannt `ERROR 404`, mit noch gültigen Tokens einer Einlösung `ERROR 400` (dann `close` oder Widerruf) |
| `admin.invites.close` | 0 | `[id]` | `null`; keine weiteren Einlösungen, die Tokens gelten weiter (2, seit 0.162, ID 80); `id` wie bei `remove` |
| `admin.invites.regroup` | 0 | `[id, peer-id, [1*4 name]]` | `uint`: Zahl der Widerrufseinträge, 0, wenn nur Gruppen dazukamen oder es dieselben sind; andere Gruppen für eine Einlösung (2, seit 0.211, ID 97). `id` wie bei `remove`; ohne laufende Einlösung `ERROR 404` `peer has no running redemption`; Gruppen mit Pfad, z. B. `args[2][1]: scope` |
| `admin.invites.revoke` | 0 | `[id, ? peer-id]` | `uint`: Zahl der Widerrufseinträge; widerruft die Tokens aller bzw. einer Einlösung, entfernt sie aus dem Datensatz (2, seit 0.84) und schließt die Einladung (seit 0.162); unbekannt `ERROR 404` `unknown invitation`, Peer ohne Einlösung `ERROR 404` `peer did not redeem this invitation`, ungültige Peer-ID `ERROR 400` |
| `admin.invites.pending` | 2 | `[live: bool]` | Strom von `invite-pending` (Anhang C), die wartenden Einlösungen (älteste zuerst); mit `live` folgen neue und beendete (mit `end`); Ergebnis die Anzahl (2, seit 0.85) |
| `admin.invites.confirm` | 0 | `[id, peer-id, ok: bool]` | `null`; bestätigt bzw. lehnt eine wartende Einlösung ab; keine passende `ERROR 404` `no waiting redemption`, sonst `ERROR 400` mit Pfad (2, seit 0.85) |
| `admin.invites.accept` | 0 | `[invite-text, ? back-groups: [0*4 name] / null, ? device: bool, ? follow: bool]` | `invites-accept-result` (Anhang C): der Knoten wählt A mit eigener Identität und eigenen Tokens und löst ein (2, seit 0.84); mit `back-groups` und dem Bit `mutual` mit Gegen-Token (seit 0.85; Gruppen außerhalb von `invite.groups` `ERROR 400` `back-groups[i]: scope`). Fehler: `400` (Text ungültig, `invitation for another network`), `503` `inviting node unreachable`, `node cannot dial` oder der Grund des Relays (12.3, seit 0.125), `500` `invalid answer to $invite` bzw. `token of the invitation rejected: <grund>`; Fehler von A (`403`, `429`, `404`) unverändert; `device` sagt, ob B ein eigenes Gerät von A wurde (seit 0.94); eine Einladung dafür nimmt der Knoten nur mit dem Argument `device` = `true` an, sonst `400` (2, seit 0.162); mit `follow` = `true` nimmt der Knoten den Netzschlüssel ab jetzt von A (2.6, seit 0.166) |
| `admin.invites.root` | 0 | `[]` | `[root-id, ? root-pq-key]` des Einladungs-Roots zum Eintragen bei anderen Knoten; ohne `invite` `ERROR 400` |
| `admin.invites.lost` | 0 | `[peer-id]` | `{"revoked": uint, "waiting": uint, "renewed": bool}`: meldet ein eigenes Gerät als verloren (2, seit 0.94): Root weg, Einlösungen widerrufen, auch alles, was der Knoten auf das Wort dieses Geräts erneuert hat, übrige Geräte und Kontakte benachrichtigt, `appKey` erneuert (`renewed`, 2.6, seit 0.156); `waiting` = noch nicht zugestellte Meldungen. Kein eigenes Gerät `ERROR 404` `unknown device`, schon verloren `ERROR 400` `device already lost` |
| `admin.invites.devices` | 0 | `[]` | `[* invite-device-info]` (Anhang C): die eigenen Geräte mit Root-ID, verloren ja/nein und Zahl der wartenden Meldungen (2, seit 0.94) |
| `admin.key.status` | 0 | `[]` | `admin-key-status` (Anhang C, seit 0.156): wer den `appKey` erneuert (`role`, 2.6), seit wann der aktive bei diesem Knoten gilt (seit 0.164 nicht früher, als er ihn hat), wann der nächste und bis wann noch ein alter, wer ausgeschlossen ist und wer darauf wartet. **Nie ein Schlüssel**. Eine Peer-ID steht nur dort, wenn dieser Knoten sie selbst ausgeschlossen hat oder es ein eigenes Gerät ist, sonst `null` (im Zettel steht nur ein Hash). `future` nur, wenn die letzte Erneuerung aus der Zukunft ist: Bis dahin geht keine andere (2.6, seit 0.164) |
| `admin.key.renew` | 0 | `[? admin-key-renew]` | `{"from": uint / null, "also": [* peer-id]}`: erneuert den `appKey` (2.6, seit 0.156); `from` = ab wann der neue gilt, `null` = der Ausschluss wartet (`later`); `also` = andere Geräte derselben Besitzer, die noch drin sind (2.6, seit 0.164). `out` schließt aus, `back` lässt wieder zu. Andere Rolle als `leads` `ERROR 400` mit dem Grund, sich selbst ausschließen `ERROR 400` `this node cannot exclude itself`, ein eigenes Gerät `ERROR 400` `an own device: report it lost instead`, selbst ausgeschlossen in einem Netz mit Root `ERROR 400`, mehr als 999 in `out` und `back` zusammen `ERROR 400`, letzte Erneuerung aus der Zukunft `ERROR 400` |
| `admin.config.get` | 0 | `[]` | `node-config` (Anhang C): die Werte aus `node.json` mit allen Standardwerten |
| `admin.config.set` | 0 | `[{* tstr => any}]` | `null` |

- **Lesende Methoden**: `admin.status` meldet als `version` die Protokollversion
  `"alligator/2"` (nicht die der Bibliothek), damit alle Implementierungen gleich
  antworten. `admin.peers` liefert jede Verbindung, auch die des Aufrufers selbst
  (`open-calls` mindestens 1); `address` ist `ip:port` mit der IP in der Form aus
  9.3, IPv6 in Klammern. `admin.status` nennt unter `groups` (0.95) die Gruppen der
  eigenen Tokens in `held/`, sortiert, gültig wie in 12.5 (Nachweis), aber gegen die
  **eigenen** Roots; das ist nur ein Hinweis für den Betreiber, denn ob ein Aufrufer sie
  anerkennt, hängt an dessen Roots. Ohne Authorizer fehlt der Schlüssel. `tokens-end` (seit
  0.189) nennt die eigenen Tokens aus `held/`, die in den nächsten 14 Tagen ablaufen oder
  abgelaufen sind, das früheste zuerst: `ref` (8.7), `until` in Sekunden und `peer-id`, wenn
  das Token an einen Knoten gebunden ist (`.from`, 11.4); gibt es keines, ist die Liste leer.
  Die Bibliothek meldet dasselbe der Anwendung (`onTokenEnds`, Go `OnTokenEnds`, Rust
  `on_token_ends`): je Token einmal vorher und einmal beim Ablauf.
- **Gleiche Antworten**: Bei gleichem Zustand antworten alle Implementierungen mit
  denselben CBOR-Bytes, auch mit denselben Codes und Meldungen bei Fehlern. Notwendig
  verschieden sind nur: in `admin.status` `peer-id` und `uptime-s`, in `admin.peers`
  `since` (und `peer-id`, `address` der Gegenseite), in `admin.log` die Zeit und das
  Pseudonym (eigener log-key je Knoten).
- **`live`**: Nach dem Stand folgen bei `admin.peers` neue Verbindungen als Item und
  geschlossene als Item mit `end`, bei `admin.log` jeder neue Eintrag. Zwischen Stand
  und Änderungen DARF nichts fehlen. Der Stream läuft, bis der Aufrufer abbricht. Liegt
  er mehr als 1024 Items zurück (9.2), endet er mit `ERROR 429`.
- **Schreibende Methoden**: Änderungen wirken sofort im Authorizer (außer
  `admin.config.set`) und gehen atomar in die Dateien aus 11.4. Ein Knoten führt
  höchstens eine Änderung zur Zeit aus, damit zwei Admins `node.json` nicht gegenseitig
  überschreiben.
- **Roots**: `admin.roots.add` und `.remove` ändern `roots` in `node.json`; ein Root mit
  Bereich steht dort als Objekt (11.4). Ein
  entfernter Root nimmt seine Tokens sofort aus dem Authorizer; seine Datei in
  `revocations/` bleibt liegen (11.4) und gilt wieder, wenn er zurückkommt. Den eigenen
  Root (8.1) zeigen `admin.roots.ls` und `.info` nicht, und `.remove` kann ihn nicht
  entfernen. `admin.roots.scope` schreibt den Eintrag als Text bzw. Objekt (8.12) und
  wirkt sofort; `admin.roots.ls` bleibt für ältere Werkzeuge und zeigt keine Bereiche.
- **Gruppen**: `admin.groups.set` und `.remove` schreiben `access.datalog` neu (11.4).
  Steht in `node.json` kein `access`, legt der Knoten `access.datalog` neben
  `node.json` an und trägt es ein.
- **Eigene Tokens**: `admin.tokens.*` verwaltet die Tokens, die der Knoten selbst als
  Holder vorlegt, nicht die, die Peers ihm vorlegen (`tokens/`). `admin.tokens.put`
  prüft wie beim Vorlegen durch einen Peer (8.7, 8.11): Vorprüfung, Root bekannt, nicht
  widerrufen, `holder` = eigene Peer-ID, im Profil `pq` das Siegel. Der Knoten
  speichert sie in `held/` (11.4), legt die Auswahl für die Gegenstelle (8.7, seit 0.97)
  in jeder neuen Verbindung im HELLO bzw. HELLO_R vor und reicht ein neues Token auf den
  offenen Verbindungen, zu deren Auswahl es gehört, mit
  `$present` nach (0.95). Mit `root-id` (seit 0.84,
  PLANUNG EL16, IE9) prüft er statt „Root bekannt“ die Signatur mit dem Schlüssel aus der
  Root-ID und im Profil `pq` `root-pq-key` gegen deren Hash und das Siegel; im Profil
  `pq` muss auch die Root-ID `pq` sein. Gründe: `root`, `holder`, `seal` und die der Vorprüfung; eine ungültige Root-ID
  gibt `not a valid root ID`. Der Authorizer lernt den Root dabei nicht.
- `admin.revocations.put` prüft die Signaturen (8.8), speichert den Eintrag, nimmt die
  Revocation-ID sofort in den Authorizer und gibt den Eintrag über `$revocations`
  weiter. So kommt ein Widerruf, den ein Root offline signiert hat, ins Netz.
- **Einstellungen**: `admin.config.set` ändert nur `mode`, `listen`, `limits`,
  `metadata`, `adminRemote`, `trustGroupsFrom`, `invite` und `log` (11.4); jeder andere Schlüssel gibt
  `ERROR 400`. `trustGroupsFrom` wirkt sofort und leert den Zwischenspeicher der Gruppen
  (12.5).
  `seed`, `appKey`, `appKeyFile` und `profile` gehören zur Identität, `roots` und `access` haben
  eigene Methoden. `limits` wird mit den bisherigen Grenzen zusammengeführt. Die neue
  Datei wird nach 11.4 geprüft; mit einem Fehler bleibt sie unverändert, und die
  Antwort ist `ERROR 400` mit allen Befunden. Die Änderung wirkt erst nach einem
  Neustart; `admin.config.get` zeigt schon die neue Datei. `announce` und `local` zeigt
  nur `admin.config.get`: Eine falsche Adresse machte den Knoten unauffindbar bzw.
  schnitte den lokalen Zugang ab.
- **`log` nur am Knoten selbst** (seit 0.147): Ein `admin.config.set` mit `log` MUSS der Knoten über das Netz ganz
  ablehnen (`ERROR 403` mit dem Text `"log" can only be changed at the node itself`, Eintrag `forbidden` im Audit-Log), auch
  mit `adminRemote` und `right("admin.config.set")`: Wer einen Knoten aus der Ferne übernimmt, könnte sonst mit einer
  kurzen Frist seine Spuren löschen lassen oder heimlich mitschreiben lassen, wer was aufruft. Es geht nur über den lokalen Transport oder in `node.json`.
- **Lokaler Zugang**: Ein Knoten MUSS die Admin-API auch über einen lokalen Transport
  anbieten (Unix-Socket bzw. Named Pipe unter Windows), auf den nur der
  Betriebssystem-Benutzer des Knotens zugreifen kann. Aufrufe über diesen Transport
  sind ohne Token erlaubt (8.1). So lässt sich ein frischer Knoten einrichten, auch die
  erste Root-Liste. Der Schutz ist derselbe wie für die Datei mit dem Seed.
- **Lokaler Transport** (normativ):
  - **Handshake**: Über den lokalen Transport läuft derselbe Handshake mit HELLO wie
    über das Netz (3, 4). Der Client SOLL die Peer-ID des Knotens prüfen (Noise IK mit
    bekanntem statischem Schlüssel). So merkt er, wenn ein anderer Prozess die Adresse
    zuerst belegt hat, und es gibt keinen zweiten Weg durch die Aufrufschicht.
  - **Adresse** als Multiaddr (2): `/unix/<pfad>`. Unter Windows ist
    `/unix/\\.\pipe\<name>` die Named Pipe; beim Wählen fällt das führende `/` weg.
  - **Rechte**: Jeder Aufruf über den lokalen Transport ist erlaubt, wie ohne Zugang
    (8.1), auch im geschlossenen Modus (8.10, keine Frist) und für `admin.roots.*` und
    `admin.config.set` (der Übernahme-Schutz gilt nur über das Netz). Eigene Tokens
    (`held/`), Widerrufe und das Audit-Log gelten wie sonst.
  - **Zugriff** (MUSS): nur der Betriebssystem-Benutzer des Knotens. Unter Unix ein
    Socket mit den Rechten `0600`. Unter Windows eine Named Pipe mit einer Zugriffsliste
    nur für die SID dieses Benutzers (`D:P(A;;GA;;;<SID>)`) und ohne Clients über das
    Netz (`PIPE_REJECT_REMOTE_CLIENTS`); der Client SOLL mit `SECURITY_IDENTIFICATION`
    öffnen. Die Rechte gelten vom ersten Augenblick an, unter Unix also mit einer `umask` beim
    Binden und nicht erst danach (seit 0.173). Kann eine Umgebung die Zugriffsliste nicht setzen (Node.js), DARF sie die
    Standardliste nehmen, die anderen Benutzern nur Lesen erlaubt: Der Knoten sendet
    erst, wenn der Client geschrieben hat (Noise IK, der Initiator beginnt). Node.js kann auch Clients über
    das Netz nicht abweisen. Ein Knoten in Node.js unter Windows ist damit von einem anderen Computer aus erreichbar,
    wenn der Computer des Knotens Dateifreigaben annimmt und sich dort jemand mit dem Konto dieses Benutzers oder eines Administrators
    anmeldet. Wer das nicht will, setzt `local: false` oder nimmt Rust oder Go.
  - **Doppelstart**: Ist die Adresse schon belegt, MUSS der Start des lokalen
    Transports scheitern (Windows: erste Instanz mit `FILE_FLAG_FIRST_PIPE_INSTANCE`).
    Eine Socket-Datei, hinter der niemand lauscht, ist ein Rest und DARF entfernt werden. Jede andere Datei
    an dieser Stelle MUSS bleiben, und der Start scheitert (seit 0.173): Ein Tippfehler in `local` darf keine Datei kosten.
    Der Pfad eines Unix-Sockets hat höchstens 107 Byte unter Linux und 103 unter macOS. Ist er länger, MUSS der Start scheitern,
    bevor er etwas entfernt (seit 0.180): Verbinden geht über so einen Pfad nie, auch ein laufender Knoten sähe also wie ein Rest
    aus. Knoten und Aufrufer SOLLEN diesen Grund nennen.
  - **Adresse** (Standard): Windows `\\.\pipe\alligator-<peer-id als Text>`,
    sonst `node.sock` im Ordner von `node.json` (11.4). Zwei Knoten mit demselben Seed
    können darum unter Windows nicht gleichzeitig lokal lauschen.
  - Lokale Verbindungen haben keine IP-Adresse: `admin.peers` zeigt als `address` den
    Text `local`, das Audit-Log `ip: null` (9.3). Für die Grenzen pro IP
    (`connectionsPerIp`, `handshakeRate`, 9.2) zählen sie nicht: Den lokalen Transport
    erreicht nur der Benutzer des Knotens, und ein Werkzeug öffnet für jeden Befehl eine
    neue Verbindung. `connections` und `handshakes` gelten weiter.
- **Übernahme-Schutz**: `admin.roots.*` und `admin.config.set`
  entscheiden, wem der Knoten überhaupt glaubt. Sie MÜSSEN standardmäßig nur über
  den lokalen Transport erreichbar sein. Über das Netz nur mit `adminRemote: true`
  (11.4), und dann nur mit einem Token, das die Methode mit `right("…")` einzeln nennt.
  `right_prefix`, `group_right` und `group_prefix` genügen dafür nicht. Der Authorizer
  setzt das selbst durch: Für diese Methoden gilt ohne `adminRemote` jeder Aufruf über
  das Netz als abgelehnt (`ERROR 403`), mit `adminRemote` nur die erste Policy aus 8.5
  (`right($m)`). Über den lokalen Transport gilt der Schutz nicht. Tokens eines Roots mit
  Bereich erreichen diese Methoden nie (8.12).
  Der Schutz ist keine Grenze für Betreiber: Wer `admin.groups.set` und eine Gruppe hat, kann ihr jede andere Methode
  geben, und wer `admin.invites.create` hat, kann Tokens für die Gruppen aus `invite.groups` ausstellen lassen.
  `right_prefix("admin.")` gehört nur in Tokens von Betreibern.

### 11.2 Textformat für Tokens

Damit ein Token per Datei, Chat oder QR-Code zum Holder kommt:

```
token-text = "alt1" ‖ base32(CBOR [token-bytes, ? seal, ? root-pq-key, ? mandates])
```

base32 wie bei der Peer-ID (RFC 4648, klein, ohne Padding; beim Lesen ist Groß- und
Kleinschreibung egal). Das Array ist dasselbe, das `$token` liefert (8.11).

- Profil `classic`: nur `token-bytes`, etwa 520 Zeichen (mit einer Einschränkung 780).
- Profil `pq`: mit Siegel und Root-Schlüssel knapp 9 000 Zeichen. `root-pq-key` DARF
  fehlen, wenn der Empfänger den Schlüssel schon hat (aus einem früheren Token desselben
  Roots oder beim Einrichten des Roots); dann sind es etwa 5 800 Zeichen. Fehlt der
  Schlüssel und kennt ihn der Empfänger nicht, holt er ihn mit `$token`.
- Für einen QR-Code ist beides zu groß. Dafür genügt `token-bytes`; Siegel und Schlüssel
  holt sich der Empfänger beim Aussteller oder bei einem Peer mit `$token`.

Eine Vollmacht (8.13) geht in derselben Art an den Partner (seit 0.206, `vectors/mandate.json`):

```
mandate-text = "alm1" ‖ base32(CBOR [mandate: bstr, ? issuer-pq-key: bstr])
```

Im Profil `pq` SOLL der Schlüssel des Ausstellers dabei sein: Der Partner gibt beides unverändert mit jedem Token weiter. Der Text ist
nicht geheim. Ein Leser prüft daran nur die Form; ob die Vollmacht gilt, prüft er danach wie in 8.13.

### 11.3 Schlüsseldatei des Roots

Ein Root hat wie ein Knoten einen 32-Byte-Seed. Daraus werden der Ed25519-Schlüssel und
im Profil `pq` der ML-DSA-65-Schlüssel abgeleitet (8.1). Die Datei ist mit einer
Passphrase verschlüsselt:

```
root-file = {"v": 1,
              "kdf": ["argon2id", salt: bstr .size 16, m-kib: uint, t: uint, p: uint],
              "nonce": bstr .size 24,
              "ct": bstr}           ; XChaCha20-Poly1305(schlüssel, nonce, CBOR geheim)
geheim     = [? seed: bstr .size 32, ? mldsa-xi: bstr .size 32]
```

- Standard für Argon2id: 64 MiB, 3 Durchläufe, Parallelität 1 (in Node mit noble
  etwa 0,5 s). Passphrasen SOLLEN mindestens 12 Zeichen haben.
- Beim Lesen MUSS ein Werkzeug zu große KDF-Parameter ablehnen, bevor es rechnet:
  höchstens 4 GiB (`m-kib` ≤ 4 194 304), `t` ≤ 16, `p` ≤ 8. Sonst könnte eine fremde
  Datei beliebig viel Speicher verlangen.
- **Widerrufe des Roots**: Das Werkzeug hält alle signierten Einträge (8.8) in einer
  Datei neben der Schlüsseldatei (`<datei>.revocations`, CBOR-Folge), prüft sie beim
  Lesen und nimmt als nächste `seq` die höchste darin plus 1. Die Datei ist öffentlich, gehört aber zur
  Sicherung des Roots.
- **Fehlt die Liste oder ist sie zu alt**, bekäme ein neuer Widerruf eine `seq`, die die Knoten schon kennen, und sie nähmen
  ihn nicht (8.8). Darum gilt (seit 0.200, PLANUNG RE5):
  - Ein neuer Root bekommt gleich eine leere Liste. Fehlt die Datei, MUSS das Werkzeug das Signieren ablehnen und sagen, warum;
    es DARF sie nicht für leer halten.
  - Das Werkzeug MUSS die Liste aus dem ergänzen können, was Knoten gespeichert haben (`revocations/`, 11.4), hier
    `alligator root revocations --from <node.json>`. Jeden Eintrag prüft es dabei gegen den Root. Hat ein Knoten eine `seq` für eine andere
    Revocation-ID als die Liste, behält der Eintrag des Knotens sie, und der andere wird mit der nächsten freien `seq` neu signiert.
    Kennt ein Knoten eine höhere `seq`, als Einträge da sind (abgelaufene löscht er), signiert das Werkzeug für diese `seq` einen
    schon abgelaufenen Eintrag mit zufälliger Revocation-ID. So steht die höchste Nummer wieder in der Liste.
  - Eine leere Liste von Hand (`--new`) ist nur für einen Root richtig, der noch nie etwas widerrufen hat. Eine vorhandene überschreibt sie nie.
- **Erlaubnisse von `alligator allow`** (seit 0.117): Daneben liegt `<datei>.allowed` (JSON). Je
  Paar stehen dort Aufrufer, Service, der von `allow` geschriebene Eintrag unter `peers` und je
  Token Ablauf und Revocation-ID, nie ein Token. So kann `alligator deny` auch ein Token
  widerrufen, das es im Projekt nicht mehr gibt. Die Datei ist nicht geheim, gehört aber zur
  Sicherung des Roots. Ein abgelaufenes Token fällt beim nächsten Schreiben heraus, außer es ist
  das neueste seines Paars und nicht widerrufen:
  `{"v": 1, "pairs": [{"caller", "service", ? "peers", "tokens": [{"expires": unix-s,
  "revocationId": hex}]}]}`, je Paar das älteste Token zuerst. `peers` ist ein Text oder bei mehreren Instanzen eine Liste, wie in 11.4.
- **Vollmachten für Partner** (seit 0.206): Daneben liegt `<datei>.mandates`, eine CBOR-Folge der ausgestellten Vollmachten (8.13), die
  älteste zuerst. So kann das Werkzeug zeigen, wer was darf, und an das Ende erinnern. Was zu Ende ist, fällt beim nächsten Schreiben
  heraus. Die Datei ist nicht geheim, gehört aber zur Sicherung des Roots. Zum Widerrufen braucht es sie nicht: Dafür genügt die
  Root-ID des Partners (8.13, seit 0.207).
- Liegt der Ed25519-Teil auf einem YubiKey, fehlt `seed`, und die Datei enthält nur
  `mldsa-xi`. YubiKeys können kein ML-DSA.
- Roots SOLLEN auf einem Rechner ohne Netz signieren. Tokens, Siegel und Widerrufe
  werden als Datei hinübergetragen (11.2, 11.1 `admin.revocations.put`).
- Ein Werkzeug mit Oberfläche (z. B. `alligator ui`) DARF einen entsperrten Root im
  Speicher halten, MUSS ihn aber nach einer Zeit ohne Nutzung wieder vergessen (die App:
  15 Minuten) und DARF die Passphrase nicht speichern. Der Schlüssel bleibt im Prozess,
  der signiert; eine Web-Oberfläche bekommt nur öffentliche Angaben (Root-ID, Profil,
  `root-pq-key`). Die Zeit läuft auch ab, wenn niemand mehr nach dem Root fragt (seit 0.173).
- Ein Werkzeug, das die Passphrase aus einer Umgebungsvariable nimmt (`ALLIGATOR_PASSPHRASE`), MUSS sie vor allem
  anderen aus seiner Umgebung löschen (seit 0.173). Sonst bekommt sie jedes Programm, das es startet, etwa ein Werkzeug zum Bauen mit den
  Skripten fremder Pakete.

### 11.4 Konfiguration eines Knotens

Damit `alligator` Knoten in allen Sprachen gleich einrichten kann, lesen alle
Implementierungen dieselbe Datei `node.json` gleich. Testvektoren:
`vectors/config.json` (Anhang B). Ein JSON Schema (draft-07) aus denselben Regeln gibt
die Rust-Bibliothek aus (`node_config_schema`, für Editoren); es ist informativ, maßgeblich
bleibt die Prüfung nach diesem Abschnitt.

```json
{
  "v": 1,
  "seed": "node.seed",
  "appKey": "my-network",
  "profile": "pq",
  "listen": ["/ip4/0.0.0.0/tcp/4100"],
  "roots": ["bqkam…"],
  "mode": "closed",
  "access": "access.datalog",
  "limits": {"tokensPerPeer": 8, "datalogTimeMs": 5}
}
```

| Schlüssel | Pflicht | Standard | Regel |
|---|---|---|---|
| `v` | ja | – | genau 1 |
| `seed` | ja | – | Pfad der Seed-Datei |
| `appKey` | ja, oder `appKeyFile` | – | 1 bis 256 Byte UTF-8 (4) |
| `appKeyFile` | statt `appKey` | – | Pfad einer Datei mit dem `appKey` (seit 0.144, PLANUNG AK3), damit er nicht in `node.json` steht. Genau einer von beiden: beide zusammen `conflict` an `appKeyFile`, keiner `missing` an `appKey`. Leerer Pfad oder unbrauchbarer Inhalt `format`, Datei nicht da oder nicht lesbar `missing`. Weder in `admin.config.get` noch in `.set` |
| `profile` | nein | `pq` | `pq` oder `classic` |
| `listen` | nein | `[]` | Multiaddr-Text `/ip4/…`, `/ip6/…`, `/dns/…`, `/dns4/…` oder `/dns6/…`, gefolgt von `/tcp/<port>`; seit 0.87 danach optional `/ws` oder `/tls/ws` und dann optional `/http-path/<pfad>` (3.1); oder seit 0.167 von `/udp/<port>/quic-v1` für QUIC (3.2; ein Knoten in TypeScript startet damit nicht). Ein Eintrag mit `/tls/ws` (auch als `/wss` geschrieben) braucht `ws.tls` (sonst `conflict` an diesem Eintrag). `/ip4/0.0.0.0/…` lauscht nur über IPv4, `/ip6/::/…` nur über IPv6 (seit 0.79, PLANUNG J1); für beide Familien zwei Einträge, gern mit demselben Port |
| `announce` | nein | `null` | Adressen des eigenen Records (2): Liste von Multiaddr-Texten (Teilmenge aus 2), höchstens 16, keine doppelt; `null` = die öffentlichen aus `listen`. In `admin.config.get`, nicht in `.set` |
| `mdns` | nein | aus | mDNS im LAN (2, seit 0.100): `true` = `{"answer": true, "ask": true}`, `false` oder fehlt = beides aus, oder ein Objekt mit `answer` (auf Fragen nach der verdeckten ID antworten) und `ask` (selbst fragen, wenn eine Verbindung gebraucht wird; nach einer Suche ohne Antwort 10 min keine weitere nach demselben Peer, nach einem Netzwechsel, 12.1, wieder sofort); fehlende Teile `false`. Fehler `mdns` `type`, `mdns.<k>` `unknown`/`type`. `admin.config.get` zeigt immer das Objekt; nicht in `.set` |
| `connect` | nein | an | Verbindungsmanager (12.1, seit 0.100): `true` oder fehlt = `{"pkarr": true, "lookup": true, "punch": true, "quic": true, "keep": []}`, `false` = Manager sucht nichts, wählt nur Hinweise der Anwendung (seit 0.102; Wartezeiten und Grenzen gelten weiter), oder ein Objekt mit `pkarr` (bei den Relays unter `pkarr` nachsehen, seit 0.142 mit `mainline` auch in der Mainline-DHT), `lookup` (`$lookup` bei bis zu drei verbundenen Peers, Relays zuerst), `punch` (Hole Punching von selbst, seit 0.108; wirkt nur mit `"nat": {"punch": true}`), `quic` (Adressen für QUIC wählen, 3.2, seit 0.167; ohne Wirkung in TypeScript; mit `"connect": false` gilt es für die Hinweise) und `keep` (dauerhafte Peers, seit 0.102: höchstens 16, je eine Peer-ID in Textform oder ein Ticket `alg1…`, dessen Adressen Hinweise für jede Verbindung zu diesem Peer sind (seit 0.118), keine Peer-ID doppelt, nicht die eigene); fehlende Teile wie bei `true`. Fehler wie bei `nat`; `keep` keine Liste oder Eintrag kein Text `type`, ungültig `format`, doppelt `duplicate`, mehr als 16 `range`, die eigene Peer-ID beim Start. `admin.config.get` zeigt das Objekt oder `false`; nicht in `.set` |
| `peers` | nein | `{}` | Andere Knoten beim Namen (seit 0.112, PLANUNG PF5): Objekt von einem Namen auf eine Peer-ID in Textform oder ein Ticket `alg1…` (2), höchstens 64 Einträge. Seit 0.189 steht ein Name auch für mehrere Instanzen eines Service (PLANUNG SA5): eine Liste aus 1 bis 16 solchen Texten, kein Peer doppelt; eine Liste mit einem gilt wie der Text allein. Ein Name hat 1 bis 64 Zeichen aus `A–Z a–z 0–9 - _ .`; zwei Namen dürfen denselben Peer meinen. Die Bibliothek liefert die Peer-ID zu einem Namen (12.1, `namedPeer`); die Adressen eines Tickets sind Hinweise für jede Verbindung zu diesem Peer. Ein Eintrag gibt keine Rechte. Fehler: `peers` kein Objekt `type`, mehr als 64 `range`; `peers.<name>` ungültiger Name `format`, kein Text `type`, weder Peer-ID noch Ticket `format`, die Liste leer oder zu lang `range`, `peers.<name>[i]` wie ein einzelner Eintrag, ein Peer doppelt `duplicate`; die eigene Peer-ID beim Start. In `admin.config.get`, nicht in `.set` |
| `pkarr` | nein | `[]` | Höchstens 8 URLs von pkarr-Relays (`http://` oder `https://`, dann ein Host; höchstens 256 Zeichen, sichtbares ASCII ohne `?` und `#`); leer = pkarr aus (2, 13.2). In `admin.config.get`, nicht in `.set` |
| `dht` | nein | `false` | Eigene DHT (2.1–2.4, seit 0.121). Der Knoten öffnet damit einen UDP-Port (seit 0.126), veröffentlicht seine Adressen und findet andere nur mit der Peer-ID (seit 0.128). `false` = aus, `true` = an mit allen Standardwerten, oder ein Objekt (auch `{}`) = an mit `mode` (`auto`, `server` oder `client`, Standard `auto`: Server, solange der Knoten von außen erreichbar ist), `port` (UDP-Port eines Servers, 1–65535, oder `null` = die Nummer der ersten Adresse für QUIC aus `listen` (seit 0.167), sonst der ersten für TCP, Standard; Regeln in 2.3), `bootstrap` (höchstens 16 Startkontakte `<ip4\|ip6\|dns\|dns4\|dns6>/udp/<port>`, optional mit `/alg-dht/<peer-id>`, Port nicht 0, keiner doppelt; Standard `[]`), `scope` (`public`, Standard, oder `lan` für Netze, die ganz privat sind), `verify` (nur Kontakte, die ein Token mit dem Recht auf `node.dht.join` zeigen, Standard `false`; 2.3, wirkt seit 0.129), `paths` (getrennte Pfade je Suche, 1–4, Standard 1; 2.4, wirkt seit 0.129) und `perSubnet` (Kontakte je /24 bzw. /48 und Bucket, 0–20, 0 = ohne Grenze, Standard 2). Fehler: `dht` `type` (auch bei `null`); `dht.<k>` `unknown`, `type`, `range`, bei `mode` und `scope` `format`; `dht.bootstrap` `type`/`range`, `dht.bootstrap[i]` `type`/`format`/`duplicate`. `admin.config.get` zeigt immer das Objekt mit allen Werten und dazu `on`; in `node.json` gibt es `on` nicht. Nicht in `.set` |
| `mainline` | nein | `false` | Öffentliche Mainline-DHT, nur als Client (2.5, seit 0.142), unabhängig von `dht` und `pkarr`. Fremde Knoten weltweit sehen damit die IP des Knotens. `false` = aus, `true` = an mit allen Standardwerten, oder ein Objekt (auch `{}`) = an mit `port` (eigener UDP-Port, 1–65535, oder `null` = irgendeiner, Standard; ist er nicht frei, startet der Knoten nicht) und `bootstrap` (höchstens 8 Startkontakte `<host>:<port>` mit DNS-Name oder IPv4-Adresse, Port nicht 0, keiner doppelt; `[]` = nur `mainline.cache`; Standard `router.bittorrent.com:6881`, `dht.transmissionbt.com:6881`, `dht.libtorrent.org:25401`). Fehler: `mainline` `type` (auch bei `null`); `mainline.<k>` `unknown`, `type`, `range`; `mainline.bootstrap` `type`/`range`, `mainline.bootstrap[i]` `type`/`format`/`duplicate`. `admin.config.get` zeigt immer das Objekt mit allen Werten und dazu `on`. Nicht in `.set` |
| `roots` | nein | `[]` | Root-IDs in Textform (8.11) oder Objekte `{"id", "scope"}` mit Bereich (8.12, seit 0.96; die Form `{"id", "groups"}` aus 0.82 ist ein Fehler `unknown`), keine ID doppelt, auch nicht in beiden Formen; im Profil `pq` keine aus `classic`. Fehler mit Pfad: `roots[i]` `type`; `roots[i].id` `missing`/`format`/`profile`/`duplicate`; `roots[i].scope` `type`; unbekannter Schlüssel `roots[i].x` bzw. `roots[i].scope.x` `unknown`; `roots[i].scope.prefixes[j]` bzw. `…groups[j]` `format`/`duplicate`, mehr als 32 `range` |
| `mode` | nein | `closed` | `closed` oder `open` (8.10) |
| `metadata` | nein | `1` | Metadaten-Stufe 0 (aus) oder 1 (5.3); Bits 0–1 der Features im HELLO |
| `access` | nein | `null` | Pfad von `access.datalog` (8.4); `null` = keine lokalen Gruppenrechte |
| `limits` | nein | 9.2 | Objekt mit den Grenzen unten |
| `adminRemote` | nein | `false` | `true` oder `false`: `admin.roots.*` und `admin.config.set` auch über das Netz (11.1) |
| `trustGroupsFrom` | nein | `null` | Von welchen Roots der Knoten Gruppen glaubt (12.5, seit 0.95): `null` = von allen Roots, denen er vertraut; sonst eine Liste von Root-IDs in Textform (8.11), keine doppelt, Profil-Regeln wie bei `roots`; leer = von keinem. Fehler `trustGroupsFrom` `type` bzw. `trustGroupsFrom[i]` `format`/`duplicate`. Ein Eintrag, der nicht unter `roots` steht (auch nicht der eigene Schlüssel), ist erlaubt, zählt aber nichts; `node check` warnt davor und bei mehreren Roots ohne `trustGroupsFrom`. In `admin.config.get` und `.set` |
| `local` | nein | `null` | Lokaler Transport (11.1): `null` = Standardadresse, Pfad (relativ zu `node.json`; unter Windows mit `\\.\pipe\` am Anfang) oder `false` = aus |
| `log` | nein | `{"keepDays": 30, "ipDays": 7, "access": false}` | Audit-Log (9.3, seit 0.147). Fristen in Tagen (13.3): `keepDays` 1–730, so lange bleibt ein Eintrag; `ipDays` 0–730, so lange steht seine IP-Adresse ganz darin, 0 = schon beim Schreiben gekürzt. Fehlt `ipDays`, gilt 7 oder `keepDays`, wenn das kleiner ist. `access`: `true` schreibt auch jede zugelassene Verbindung und jeden angenommenen Aufruf hinein; das sind mehr Personendaten (13.1). Fehler: kein Objekt (auch `null`) `type` an `log`; `log.<k>` `unknown`, `type`, `range`; `ipDays` größer als `keepDays` `conflict` an `log.ipDays` (nur, wenn beide für sich gültig sind). In `admin.config.get`; in `.set` nur über den lokalen Transport (11.1) |
| `load` | nein | `false` | `true` oder `false`: `node.load.get` und `node.load.watch` anbieten (12.5, 13.2). In `admin.config.get`, nicht in `.set` |
| `nat` | nein | `true` | NAT-Hilfe und Hole Punching (12.2, 12.4): `true` (alles), `false` (nichts) oder einzeln `{"observe", "dialback", "punch"}` mit je `true`/`false`, fehlende Einträge `true` (seit 0.78, PLANUNG Y1–Y5). `observe` bietet `node.nat.observed` an, `dialback` `node.nat.dialback`, `punch` `node.nat.punch` und `node.nat.sync` und erlaubt Hole Punching. In der geprüften Konfiguration immer als Objekt. In `admin.config.get`, nicht in `.set` |
| `portMapping` | nein | `false` | `true` oder `false`: den Router per UPnP-IGD um eine Weiterleitung des eigenen Ports bitten (12.2), nur für die IPv4-Adressen aus `listen`. In `admin.config.get`, nicht in `.set` |
| `relay` | nein | `{"serve": false, "guests": false, "use": []}` | Objekt; `serve`: `node.relay.*` für Peers mit Recht anbieten; `guests` (seit 0.125, nur mit `serve`): `node.relay.connect` kurz auch für Peers ohne Recht; `use`: höchstens 4 Relay-Adressen `…/tcp/<port>/alg-relay/<peer-id>`, keine doppelt, bei denen der Knoten eine Reservierung hält (12.3; auch über WebSocket, 2, und seit 0.167 über QUIC, `…/udp/<port>/quic-v1/alg-relay/<peer-id>`). Mehrere dürfen dasselbe Relay nennen, etwa eine für QUIC und eine für TCP. In `admin.config.get`, nicht in `.set` |
| `forward` | nein | `{}` | Port-Weiterleitung (12.6, seit 0.153): Objekt von einem Namen auf ein Ziel `<host>:<port>`, höchstens 32 Einträge; leer = aus. Namen wie bei `peers`. Host wie bei `ws.origins` (DNS-Name, IPv4 oder `[IPv6]`), Port 1–65535 ohne führende Null; zwei Namen dürfen dasselbe Ziel meinen. Fehler: `forward` kein Objekt `type`, mehr als 32 `range`; `forward.<name>` ungültiger Name `format`, kein Text `type`, kein Ziel `format`. In `admin.config.get`, nicht in `.set`: Wer den Knoten nur aus der Ferne verwaltet, öffnet damit nichts in seinem Netz |
| `ws` | nein | `{"origins": [], "trustedProxies": [], "tls": null}` | Objekt (3.1, seit 0.87); fehlende Einträge bekommen den Standard. `origins`: höchstens 64 Origins `http://` oder `https://` mit Host und optional Port, ohne Pfad, keine doppelt, oder genau `["*"]`; leer = kein Browser. `trustedProxies`: höchstens 16 IP-Adressen oder Präfixe (`a.b.c.d/n`, `ip6/n`), keine doppelt. `tls`: `null` oder `{"cert": pfad, "key": pfad}` mit PEM-Dateien, beide nicht leer. Seit 0.88 genauer: Host wie in 2 (DNS-Name, IPv4 oder `[IPv6]`), Port 1–65535 ohne führende Null, Präfixlänge 0–32 bzw. 0–128 ohne führende Null; Einträge bleiben, wie sie geschrieben sind, und „doppelt“ heißt gleicher Text (der Knoten vergleicht `Origin` ebenso als Text, 3.1). In `admin.config.get`, nicht in `.set` |
| `proxy` | nein | `null` | HTTP-Proxy für ausgehende Verbindungen (3.1, seit 0.87): `null` = aus den Umgebungsvariablen `HTTPS_PROXY`/`HTTP_PROXY` mit `NO_PROXY`, `false` = keiner, oder `http://host:port` (sichtbares ASCII, höchstens 256 Zeichen; Host und Port wie bei `ws.origins`, seit 0.88 ausdrücklich ohne Benutzer und ohne Pfad). In `admin.config.get`, nicht in `.set` |
| `hw` | nein | `null` | Ausstattung für `node.load.*` in der Form `hw` aus 12.5 (Punkte Zweierpotenz mal 25); kein Objekt: `type`, unbekannter Schlüssel darin: `unknown` mit Pfad wie `hw.cpu.smt`, jeder andere Fehler `format` an `hw`. In `admin.config.get`, nicht in `.set` |
| `invite` | nein | `null` | Einladungen (2, seit 0.83): `null` = aus, sonst `{"groups": [1*16 name], "confirm": false}`: die Gruppen, die Einladungen vergeben dürfen (Bereich des Einladungs-Roots), und ob neue Einladungen eine Bestätigung verlangen, wenn `admin.invites.create` nichts anderes sagt. Fehler wie bei Roots mit Bereich mit den Pfaden `invite.groups` und `invite.groups[i]`; `confirm` kein Bool `type`; anderer Schlüssel `unknown`; kein Objekt `type` an `invite`. In `admin.config.get`, nicht in `.set` |

| Grenze | Standard | Bereich | | Grenze | Standard | Bereich |
|---|---|---|---|---|---|---|
| `connections` | 1024 | 1–1 000 000 | | `bufferedBytes` | 8 388 608 | 65 536–2^30 |
| `connectionsPerPeer` | 4 | 1–1024 | | `tokensPerPeer` | 8 | 1–64 |
| `connectionsPerIp` | 16 | 1–65 536 | | `tokenSize` | 4096 | 256–65 536 |
| `handshakes` | 64 | 1–65 536 | | `tokenBlocks` | 8 | 1–64 |
| `handshakeRate` | 10 | 1–10 000 | | `datalogFacts` | 1000 | 1–100 000 |
| `idleTimeoutS` | 300 | 0–86 400 (0 = nie) | | `datalogIterations` | 100 | 1–10 000 |
| `inboundCalls` | 64 | 1–4096 | | `datalogTimeMs` | 5 | 1–1000 |
| `admissionS` | 10 | 1–60 (Frist bis zur Zulassung, 8.10) | | `handlerTimeoutS` | 300 | 0–86 400 (0 = nie; Höchstdauer, 4) |
| `dials` | 8 | 1–256 (gleichzeitige Verbindungsversuche, 12.1; seit 0.101) | | `dialsPerIp` | 10 | 1–1000 (Versuche pro Minute und Ziel-IP; seit 0.101) |
| `keyFetchesPerIp` | 10 | 1–10 000 (Abrufe statischer Schlüssel pro Minute und IP, 4.1; seit 0.101) | | `holds` | 256 | 0–65 536 (offene `node.conn.hold` im Knoten, 12.1; 0 = keiner; seit 0.102) |
| `dhtRequestsPerIp` | 50 | 1–10 000 (Anfragen an die eigene DHT pro Sekunde und IP, 2.3; seit 0.126) | | `dhtStoresPerIp` | 30 | 1–10 000 (`store` pro Minute und IP, 2.3; seit 0.126) |
| `dhtEntries` | 10 000 | 0–1 000 000 (Einträge für andere, 2.2; 0 = keine; seit 0.126) | | `closeWaitS` | 2 | 1–3600 (so lange wartet der Knoten beim Beenden auf laufende Aufrufe, 6.6; seit 0.152) |

- **Streng**: Unbekannte Schlüssel, auch in `limits`, sind Fehler; so fallen Tippfehler
  auf. Fehlende Werte bekommen den Standard.
- **Zahlen**: Ganze Zahlen im Bereich. `1.0`, `1e3` und `6.4e1` gelten als ganze Zahlen,
  weil JavaScript sie nicht von `1`, `1000` und `64` unterscheidet.
- **Adressen**: IPv4 nur in Punktschreibweise ohne führende Nullen, IPv6 nach RFC 4291
  ohne Zone (`%eth0` hängt vom Rechner ab), DNS-Namen aus Labels mit `A–Z a–z 0–9 -`.
  Port 0–65 535 ohne führende Nullen; 0 heißt „vom System gewählt“.
- **Pfade** (`seed`, `appKeyFile`, `access`, `ws.tls.cert`, `ws.tls.key`) gelten relativ zum Ordner von `node.json`.
- **Seed-Datei**: genau 64 Hex-Zeichen, Leerraum am Ende erlaubt. Werkzeuge legen sie mit
  den Rechten `0600` an und überschreiben nie eine vorhandene. Unter Unix SOLL ein
  Knoten beim Start warnen, wenn andere Benutzer sie lesen dürfen.
- **App-Key-Datei** (`appKeyFile`, seit 0.144): der `appKey` in einer Zeile, UTF-8, 1 bis 256 Byte. Ein
  Zeilenende am Schluss (`\n` oder `\r\n`) gehört nicht dazu. Ein Fehler (`format`) sind Steuerzeichen
  (also auch eine zweite Zeile), ein Leerzeichen am Anfang oder Ende und ein BOM: Man sieht sie nicht,
  und der Knoten wäre unbemerkt in einem anderen Netz. Fehlt die Datei, legt ein Knoten sie NIE selbst
  an, auch nicht beim ersten Start: Ein neuer Schlüssel wäre ein neues Netz. Der `appKey` gilt als
  geheim (2); Werkzeuge legen die Datei mit den Rechten `0600` an und nennen nur ihren Pfad.
- **Schlüssel beim ersten Start** (seit 0.110): Fehlt die Seed-Datei beim Start eines Knotens und
  ist alles andere fehlerfrei, legt er sie mit einem zufälligen Seed an (`0600`, nie über eine
  vorhandene; ist ein zweiter Start schneller, gilt dessen Seed) und meldet das der Anwendung
  (`newKey`), die es zeigen SOLL: Es ist eine neue Peer-ID, und bei einem Knoten, den es schon gab,
  fehlt sein Ordner. Lässt sie sich nicht anlegen oder ist sie vorhanden, aber ungültig, bleibt es ein
  Fehler. Werkzeuge, die `node.json` nur lesen (`node check`, Tickets), legen keine an und melden
  `seed` `missing`.
- **Fehler**: Ein Knoten prüft alles vor dem Start und meldet alle Fehler auf einmal,
  jeweils mit Pfad (`limits.tokenSize`, `roots[2]`) und Code (`missing`, `type`,
  `range`, `format`, `unknown`, `duplicate`, `profile`, `conflict`), sortiert nach Pfad. Mit einem
  Fehler startet er nicht.
- Der eigene Schlüssel gehört implizit zu den Roots (8.1) und steht nicht in `roots`.
- **Roots mit Bereich** (seit 0.82): `groups` hat 1 bis 16 Gruppennamen (8.3, nicht
  leer), keiner doppelt. Fehler: fehlt `id` oder `groups`, `missing`; kein String bzw.
  keine Liste, `type`; leere oder zu lange Liste, `range`; ungültiger Name, `format`;
  doppelter Name, `duplicate`; anderer Schlüssel im Objekt, `unknown`; ein Eintrag, der
  weder String noch Objekt ist, `type` an `roots[i]`. `id` und `groups` werden
  unabhängig geprüft: Auch ein Eintrag mit fehlerhaften `groups` zählt für `duplicate`
  und `profile` (an `roots[i]`). Die geprüfte Konfiguration enthält die Root-ID in
  Kleinbuchstaben und `groups` unverändert.
- **Token-Speicher** (SOLL, 8.7): Vorgelegte Tokens liegen im Unterordner `tokens/`
  neben `node.json`, eine Datei pro Token. Name: `token-ref` als 32 kleine
  Hex-Zeichen. Inhalt: das CBOR der Antwort von `$token`
  (`[token-bytes, ? seal, ? root-pq-key, ? mandates]`). Geschrieben wird über eine temporäre
  Datei und Umbenennen. Beim Lesen MUSS der Knoten den Hash prüfen und einen Eintrag,
  der nicht passt, löschen. Obergrenze wie der Token-Cache (9.2); verdrängt wird nach
  der letzten Benutzung, beim Start nach der Änderungszeit der Dateien.
- **Widerrufs-Speicher** (SOLL, 8.8): Einträge liegen im Unterordner `revocations/`
  neben `node.json`, eine Datei pro Root. Name: `root-id` als kleine Hex-Zeichen.
  Inhalt: CBOR `[höchste seq, [* eintrag], lückenlose seq, ? gelöscht um]`, Einträge nach `seq`
  aufsteigend. Eine ältere Datei mit zwei Elementen gilt als lückenlos bis 0 (der Knoten
  fragt einmal alles neu ab). `gelöscht um` (Unix-Zeit in Sekunden, seit 0.161) steht nur da, wenn der Knoten
  schon einen Eintrag als abgelaufen gelöscht oder übergangen hat: die späteste Uhrzeit dabei (8.8). Ein Knoten vor
  0.161 liest eine solche Datei nicht und fragt alles neu ab.
  Geschrieben wird über eine temporäre Datei und Umbenennen. Die Datei ist nicht
  vertrauenswürdig: Beim Start prüft der Knoten jeden Eintrag erneut (8.8) und löscht
  abgelaufene; vor jeder Abfrage löscht er abgelaufene erneut.
- **Kontakte der DHT** (2.4, seit 0.128): Datei `dht.cache` neben `node.json`, nur mit `dht`. Inhalt
  `dht-cache` (Anhang C): die Kontakte der Tabelle, die in den letzten 24 h geantwortet haben, dazu die
  bisherigen aus der Datei, die jünger als 7 Tage sind; je Peer einer mit der jüngsten Zeit, der jüngste
  zuerst, bei gleicher Zeit nach Peer-ID, höchstens 64. Eine Zeit in der Zukunft gilt als jetzt. Der
  Knoten schreibt sie alle 10 min und beim Beenden, wie die übrigen Dateien erst daneben und dann
  umbenannt, nur für seinen Benutzer lesbar. Ohne Kontakte gibt es keine Datei. Eine kaputte gilt als
  leer; der Knoten startet trotzdem. Man kann sie jederzeit löschen.
- **Erneuerungen des `appKey`** (2.6, seit 0.154): Datei `renewals.key` neben `node.json`. Sie enthält Schlüssel und gehört
  wie `app.key` nie in Git oder ein Image; der Name passt auf das Muster `*.key`, das `alligator new` dafür schon einträgt.
- **Auf dem Weg hinaus** (2.6, seit 0.156): Datei `renewals.todo` neben `node.json`, Inhalt `renewals-todo` (Anhang C): ob der Knoten im Netz Gast ist oder nie einer wird (`founder`, seit 0.163), und wen er
  ausschließen soll oder ausgeschlossen hat. Die Peer-ID eines Ausgeschlossenen steht dort, damit der Betreiber sieht, wer es ist. Es gibt sie, sobald der Knoten eine Einladung
  angenommen oder jemanden ausgeschlossen hat, seit 0.163 auch, sobald jemand eine Einladung von ihm eingelöst hat oder er ein eigenes Gerät hat.
  Höchstens 1000; ist sie kaputt, startet der Knoten nicht, sonst hielte er sich vielleicht für den Gründer. Fehlt sie, liest er aus seinen Tokens, was er war (2.6).
- **Kontakte in Mainline** (2.5, seit 0.142): Datei `mainline.cache` neben `node.json`, nur mit `mainline`. Inhalt
  `mainline-cache` (Anhang C), sonst alles wie bei `dht.cache`: 64 Kontakte, 7 Tage, alle 10 min und beim Beenden.
- **Audit-Log** (SOLL, 9.3): Unterordner `audit/` neben `node.json`. Pro Tag (UTC) eine
  Datei `JJJJ-MM-TT` mit den Einträgen als CBOR-Folge (`audit-entry` hintereinander),
  angehängt. Zugriffe (`open`, `call`, seit 0.147) liegen ebenso in `audit/access/`, mit eigenem `truncated`; ausgeschaltet
  liest und kürzt der Knoten, was dort noch liegt. Die log-keys (13.3) liegen in `audit/keys` als CBOR
  `[* [beginn-ms: uint, key: bstr .size 32]]`. Zum Kürzen wird eine Datei über eine
  temporäre Datei und Umbenennen neu geschrieben. Beim Aufräumen geht der Knoten Datei für Datei vor und
  liest nur (seit 0.147): die von heute und gestern, die mit fälligen IP-Adressen und die, deren erste Einträge
  zu alt sind. Er liest sie bis zum ersten kaputten Eintrag und schreibt sie ohne den kaputten Rest neu;
  ist nichts lesbar, löscht er sie. Die Datei `audit/truncated` nennt den letzten Tag (`JJJJ-MM-TT` und Zeilenende), an dem
  und vor dem alle IP-Adressen gekürzt sind; diese Tage liest er dafür nicht mehr. Fehlt sie oder ist sie kaputt,
  liest er jeden Tag noch einmal. Schreibt er in einen solchen Tag (zurückgestellte Uhr), nennt sie danach den Tag davor.
- **Eigene Tokens** (SOLL, 11.1): Tokens, die der Knoten als Holder vorlegt, liegen im
  Unterordner `held/` neben `node.json`, Name und Inhalt wie in `tokens/`. Beim Start
  lädt er sie und prüft den Hash wie dort. Tokens mit einem anderen Holder übergeht er (seit 0.189): Die
  Instanzen eines Service bekommen denselben Ordner mit je einem Token für jede. Läuft er, sieht er alle 10 Sekunden nach (seit
  0.189): Ein neues Token legt er auf den offenen Verbindungen vor (8.7), ein entferntes
  vergisst er; die Gegenstelle behält es bis zum Ende der Verbindung. Wer ein Token von Hand
  ablegt, schreibt zuerst seine Begleitdateien. Ein Token eines fremden Roots (Einladung,
  seit 0.84) hat daneben `held/<token-ref>.root` mit der Root-ID in Textform (11.2) und
  Zeilenende; diese Datei ist kein Token. Ein Token aus einer Einladung hat zudem
  `held/<token-ref>.from` mit `<peer-id> <unix-s>` und Zeilenende: der einladende Knoten
  in Textform und wann das Token kam (seit 0.86, 2, PLANUNG IR5). Danach erneuert der
  Knoten es; ohne `.from` (z. B. nach `admin.tokens.put`) nicht. `.from` ohne `.root` (seit
  0.112, so legt es `alligator allow` ab, 11) bindet ein Token eines beliebigen Roots an einen
  Knoten: Es wird nur ihm vorgelegt (8.7) und nicht erneuert. Hat der Service mehrere Instanzen, stehen die übrigen in der Zeile `devices` (seit 0.189). Der Knoten lässt den genannten Peer
  damit auch zu (8.10), ohne Rechte. Seit 0.94 folgen
  wahlweise die Zeilen `devices <peer-id> …` (die übrigen Geräte des einladenden Knotens)
  und `lost <peer-id> …` (von ihnen als verloren gemeldete), je durch ein Leerzeichen
  getrennt (2, PLANUNG IG3, IG8). Seit 0.156 folgt die Zeile `key`, wenn der Knoten durch diese Einladung ins Netz kam (2.6). Seit 0.162 dazu `inviter <peer-id>`, wenn
  ein anderes Gerät erneuert hat als das, das einlud, und `back <id>` bei einem Gegen-Token: `<id>` ist die eigene
  Einladung, zu der es kam, `<peer-id>` wer es gab. Ein solches wird nur ihm vorgelegt (dem eines eigenen Geräts allen), bei ihm erneuert und macht ihn nicht zu einem einladenden Knoten.
  Seit 0.163 `guest`, wenn er dabei Gast wurde, und `settled`, sobald feststeht, was der Knoten für den Schlüssel des Netzes ist.
  Zeilen, die ein Knoten nicht kennt, übergeht er.
- **Einladungen** (seit 0.83, 2): Unterordner `invites/` neben `node.json` mit
  `root.seed` (Seed des Einladungs-Roots) und je Einladung einer Datei `<id>`
  (`invite-record`, Anhang C), seit 0.94 dazu `devices` (`invite-devices`, Anhang C: die
  eigenen Geräte und die noch zuzustellenden Meldungen; fehlend oder kaputt = keine). Andere Namen darin sind keine Datensätze. Beim Start mit
  `invite` lädt der Knoten den Einladungs-Root nach dem eigenen Root und vor
  `revocations/`, damit dessen Widerrufe geladen werden.
- **Schreiben durch den Knoten** (11.1): `node.json` wird über eine temporäre Datei und
  Umbenennen geschrieben, eingerückt mit Tabulatoren; Reihenfolge der Schlüssel und
  Leerraum DÜRFEN sich dabei ändern. `access.datalog` wird ganz neu geschrieben,
  Kommentare und Reihenfolge der Zeilen bleiben nicht erhalten. Wer eine der Dateien
  von Hand ändert, während der Knoten läuft, SOLL ihn danach neu starten; schreibt
  der Knoten dazwischen, gewinnt der letzte Schreiber.
- **Start** (SOLL): Ein Knoten nimmt erst Verbindungen an, wenn sein Zugang vollständig
  ist, in dieser Reihenfolge: Authorizer mit den Roots aus `roots` und dem eigenen Root
  (8.1), lokale Gruppenrechte aus `access`; dann `revocations/` für alle diese Roots
  laden (8.8) und die Revocation-IDs in den Authorizer übernehmen; dann `tokens/` und
  `held/`.
  Dateien in `revocations/` zu einem Root, der nicht mehr in `roots` steht, bleiben
  liegen, werden aber nicht geladen (falls der Root zurückkommt; die eines Partners erst mit seiner Vollmacht, 8.13); gelöscht werden sie
  nach `until` wie alle Einträge.
- **ML-DSA-Schlüssel der Roots** (Profil `pq`): `roots` enthält nur Root-IDs. Den
  öffentlichen ML-DSA-65-Schlüssel (`root-pq-key`, 8.11) übernimmt ein Knoten aus dem
  ersten gültigen Token des Roots oder aus `admin.roots.add` und speichert ihn als
  `roots/<root-id hex>.pq` neben `node.json`. Bis dahin kann er Widerrufe dieses Roots
  nicht prüfen und weist sie mit `root` ab. `admin.roots.add` mit `root-pq-key` für einen
  schon bekannten Root, dem der Schlüssel noch fehlt, MUSS den Schlüssel sofort
  übernehmen und die wartenden Einträge prüfen, nicht erst beim nächsten Start.
  Beim Start liest er die `.pq`-Dateien, bevor er `revocations/` lädt. Fehlt eine, bleiben
  die gespeicherten Einträge dieses Roots ungeprüft liegen (die Datei wird nicht
  überschrieben) und werden geprüft, sobald der Schlüssel bekannt ist; ihre
  Revocation-IDs gehen dann sofort in den Authorizer, noch bevor das Token, das den
  Schlüssel brachte, einen Peer zulässt.
- **Lokaler Transport** (11.1): Ein Knoten aus `node.json` lauscht zusätzlich auf der
  Adresse aus `local`, ohne Angabe auf der Standardadresse (Windows
  `\\.\pipe\alligator-<peer-id>`, sonst `node.sock` neben `node.json`). Mit
  `false` lauscht er nicht lokal; `alligator` verbindet sich dann nur über das Netz.
  Ein leerer Pfad ist `format`, ein anderer Typ `type`. `local` steht in
  `admin.config.get`, aber nicht in `admin.config.set` (sonst könnte ein Fehler den
  lokalen Zugang abschneiden).
- `admin.config.get` liefert diese Werte, `admin.config.set` prüft nach denselben Regeln
  (11.1).

### 11.5 Updates und Start der App

Die Desktop-App (`alligator ui`) holt Updates selbst; signiert werden sie wie Widerrufe
(8.8) von einem **Release-Root**, einer gewöhnlichen Root-Datei (11.3). Es SOLL ein
eigener Root sein, nicht der Root eines Netzes.

- **Manifest**: `update-payload` (Anhang C) mit Root-ID, Version `MAJOR.MINOR.PATCH`,
  Datum (Unix-Sekunden), Text und je Ziel (`windows-x86_64`, `macos-aarch64`,
  `linux-x86_64`, …) Adresse, SHA-256 und Größe des Installers. Signiert wie ein
  Widerruf: `classic` `COSE_Sign1` mit Ed25519, `pq` `COSE_Sign` mit Ed25519 und
  ML-DSA-65; `external_aad = "alligator/2 update"`. Ein Widerruf ist darum kein Update
  und umgekehrt. Höchstens 64 KB, Installer höchstens 256 MB.
- **Vertrauensanker**: Root-ID und, im Profil `pq`, der ML-DSA-Schlüssel des Release-Roots
  (der zur Root-ID passen MUSS). Beim Bauen eingebaut (`ALLIGATOR_UPDATE_URL`,
  `ALLIGATOR_UPDATE_ROOT`, `ALLIGATOR_UPDATE_ROOT_PQ_KEY`) oder in der App eingestellt
  aus der Datei von `alligator release trust` (`update.json` im Konfigurationsordner der
  App; sie gilt vor dem eingebauten).
- **Die App nimmt ein Update nur**, wenn die Signatur zum Vertrauensanker passt, die
  Version echt größer ist als die eigene (kein Zurückstufen) und der geladene Installer
  genau Größe und SHA-256 aus dem Manifest hat. Sonst installiert sie nichts. Weil die
  Signatur den Inhalt sichert, genügt `http://` oder ein lokaler Pfad (Freigabe im
  LAN); `https://` kommt mit TLS. Wer die Verbindung kontrolliert, kann Updates nicht
  fälschen, aber zurückhalten und statt des neuesten ein älteres liefern, solange es neuer ist als die eigene Version: Das
  Manifest hat noch kein Ablaufdatum.
- **Ein anderer Vertrauensanker** entscheidet, wessen Programme installiert werden. Die App fragt darum mit einem Dialog
  des Systems, bevor sie ihn übernimmt (seit 0.173).
- **Installieren** (Windows): Die App lädt den Installer in einen neuen Ordner mit zufälligem Namen, öffnet ihn so, dass
  ihn niemand mehr ändern kann, und prüft SHA-256 noch einmal, erst dann startet sie ihn (seit 0.173). Sie stoppt die gestarteten Knoten, startet den
  NSIS-Installer mit `/P /UPDATE /R` (passiv, als Update, danach neu starten) und
  beendet sich. Anderswo öffnet sie den Installer für den Benutzer.
- **Signieren**: `alligator release sign --version 1.2.3 --installer [ziel=]datei…
  [--base-url http://…/]`, prüfen mit `release show`, Vertrauensanker mit `release trust`.
- **Start beim Anmelden** ist abschaltbar und standardmäßig aus: Windows Wert `Alligator`
  unter `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, macOS ein LaunchAgent,
  Linux ein Eintrag in `~/.config/autostart`. So gestartet (`--autostart`) zeigt die App
  nur das Symbol im Infobereich. Knoten mit „Mit der App starten“ (Liste
  `autostart-nodes.json` im Konfigurationsordner) startet sie bei jedem Start.
- **Kindprozesse**: Engines, die `alligator run` oder die App als eigene Prozesse startet
  (`node`, `go`), enden mit ihnen, auch nach einem Absturz (Windows: Job-Objekt mit
  `KILL_ON_JOB_CLOSE`; Linux und macOS folgen).
- **Was der Web-Teil der App darf** (seit 0.173): Er läuft getrennt von dem Teil, der Schlüssel hält und Dateien öffnet,
  und dieser Teil prüft selbst:
  - Dateien mit einem Schlüssel (`*.seed`, `*.root`, `*.key`) und die Ordner der App liest und schreibt er nie für den Web-Teil.
  - Er schreibt nur dorthin, wo der Benutzer den Ort im Dialog des Systems gewählt hat. Sonst fragt er selbst, ebenso vor einem Pfad auf
    einem anderen Computer, vor einer Kopie mit Schlüsseln und vor dem ersten Start eines eigenen Programms. Ein erlaubtes Programm
    steht danach in `programs.json` im Konfigurationsordner.
  - Verbindungen, die bleiben sollen, hält er mit Ticket, Tokens und `appKey` in `connections.json` im Datenordner, nur für diesen Benutzer.
    Der Web-Teil sieht davon Peer und Art.
- **Links und zweiter Start**: Ein Link `alligator://…` (2) startet die App ein zweites Mal; dieser Start gibt ihn der laufenden App
  und endet. Ohne Link holt er nur ihr Fenster nach vorn (seit 0.173). Läuft noch keine App, startet er sie ohne den Link in den
  Argumenten, übergibt ihn über ihre Standardeingabe und endet (seit 0.200, PLANUNG RE7). Sonst stünde die Einladung in der Liste der
  Programme, solange die App läuft, unter Linux für jeden Benutzer des Rechners. Die laufende App lauscht auf `127.0.0.1` und schreibt
  Port und Geheimnis nach `instance` in ihren lokalen Datenordner. Beide Seiten zeigen einander, dass sie das Geheimnis kennen, ohne es zu senden;
  erst dann geht der Link hinüber (seit 0.173). Sonst bekäme ihn, wer nach dem Ende der App denselben Port nimmt.
  Einen Link mit Leerzeichen oder Anführungszeichen nimmt sie nicht. Beim System trägt sich die App nur ein, wenn dort kein anderes
  vorhandenes Programm steht oder sie selbst eine installierte ist.

## 12. Verbindungsaufbau, NAT-Traversal und Lastverteilung

Diese Bausteine setzen auf dem Protokoll auf: Aufrufe, Streams, Tokens und
Adress-Records. Sie brauchen keine neuen Frame-Typen.

### 12.1 Verbindungsmanager

Jede Implementierung SOLL einen Verbindungsmanager anbieten. Die Anwendung nennt nur
eine Peer-ID; der Manager findet die Adressen, baut die Verbindung auf, hält sie und baut
sie neu auf. Er gehört zum laufenden Knoten: Alle Verbindungen des Knotens, eigene und
angenommene, liegen in einem Pool je Peer-ID; welche davon bevorzugt wird, sagt 5.2.

| TS | Go | Rust | Was es tut |
|---|---|---|---|
| `nodeConnect` | `NodeConnect` | `node_connect` | liefert die bevorzugte Verbindung zu einer Peer-ID oder baut eine auf; wahlweise mit Adressen als Hinweisen und eigener Frist |
| `nodeCall` | `NodeCall` | `node_call` | dasselbe und darüber ein Aufruf (kind 0) nach Namen |
| `namedPeer`, `namedPeers` | `NamedPeer`, `NamedPeers` | `named_peer`, `named_peers` | liefert die Peer-ID zu einem Namen unter `peers` (11.4, seit 0.112), bei mehreren Instanzen die erste bzw. alle (seit 0.189); Fehler, wenn der Name fehlt |
| `namedCall` | `NamedCall` | `named_call` | Aufruf (kind 0) mit dem Namen des Service (seit 0.189): bei einer Instanz wie `nodeCall`, bei mehreren verteilt nach 12.5 über genau diese, mit denselben Optionen je Aufruf; `needs` gilt auch bei einer. Den Verteiler dazu liefert `namedBalancer`, z. B. für Streams; seine Verbindungen gehören dem Knoten |
| `nodeDial` | `NodeDial` | `node_dial` | wählt nur die angegebenen Adressen, ohne Suche, ohne Wartezeit und ohne die Grenzen für Versuche; die Verbindung kommt in den Pool |
| `onPeer` | `OnPeer` | `on_peer` | Option beim Start des Knotens: meldet jeden Wechsel des Zustands eines Peers |

- **Ablauf** von `nodeConnect`:
  1. Gibt es eine bevorzugte offene Verbindung (5.2), ist sie sofort das Ergebnis.
  2. Läuft zu diesem Peer schon ein Aufbau, warten alle auf denselben. Je Peer läuft höchstens
     einer. Hinweise, die dabei dazukommen, kommen in den laufenden Wettlauf (seit 0.167).
  3. Läuft noch die Wartezeit nach einem gescheiterten Aufbau und gibt es keine neuen
     Hinweise, kommt sofort der Fehler `backoff` (unten).
  4. Sonst fragt der Manager alle Quellen zugleich und wählt, sobald die erste Adresse da ist.
     Der ganze Aufbau hat eine Frist von 15 s.

  Er scheitert, wenn es keine Adresse gibt, wenn alle Versuche scheitern, wenn die Frist
  abläuft oder wenn eine Grenze für Verbindungen erreicht ist (`limit`, 9.2).
- **Quellen** (seit 0.100). Alle beginnen sofort und warten nicht aufeinander; jede Adresse
  kommt in den laufenden Wettlauf, sobald sie da ist:
  1. Hinweise: Adressen, die die Anwendung angibt; dahinter die aus den Tickets in
     `node.json` (11.4), zuerst die unter `connect.keep`, dann die unter `peers` (seit 0.112).
     Seit 0.118 gelten auch die aus `connect.keep` für jede Verbindung zu diesem Peer, nicht
     nur, wenn der Manager sie von selbst aufbaut,
  2. das Adressbuch (2),
  3. mDNS, nur mit `mdns.ask` (11.4), höchstens 3 s; sparsam nach 2,
  4. pkarr bei den Relays aus `pkarr`, nur mit `connect.pkarr`,
     höchstens 5 s je Relay; zugleich, als eigene Quelle, die Mainline-DHT (2.5), nur mit `mainline` und
     `connect.pkarr` (seit 0.142), höchstens 15 s. Jeder Eintrag mit höherer `seq` als die davor kommt sofort in den
     laufenden Wettlauf, keiner ins Adressbuch,
  5. `$lookup` (7.1), nur mit `connect.lookup`, bei bis zu 3 verbundenen Peers: zuerst die
     Relays aus `relay.use`, dann die ältesten Verbindungen, nie über den lokalen Transport,
     höchstens 5 s je Peer. Ein gefundener Record kommt ins Adressbuch,
  6. die eigene DHT (2.4), nur mit `dht` (seit 0.128), höchstens 10 s. Gewählt wird, sobald der erste
     gültige Record da ist; ein späterer mit höherer `seq` kommt ins Adressbuch und mit seinen Adressen in
     den laufenden Wettlauf (seit 0.136). Der Aufbau scheitert also erst, wenn auch die Suche zu Ende
     ist. Einen eigenen Schalter unter `connect` gibt es nicht.

  Adressen aus Adressbuch, pkarr, Mainline-DHT, `$lookup` und DHT werden wie fremde gefiltert (2), Hinweise nicht.
- **Wettlauf** (seit 0.100, „Happy Eyeballs“ nach 2 mit Nachschub): Noch nicht gestartete
  Adressen warten in fünf Klassen; die kleinere kommt zuerst:

  | Klasse | Adressen |
  |---|---|
  | 0 | direkte Hinweise, in ihrer Reihenfolge |
  | 1 | LAN: alle nicht öffentlichen, auch Loopback und lokale Pfade |
  | 2 | die übrigen direkten |
  | 3 | über ein Relay, zu dem schon eine Verbindung offen ist |
  | 4 | über andere Relays |

  In den Klassen 1 bis 4 kommt IPv6 zuerst, dann abwechselnd IPv4 und IPv6. Versuch i beginnt
  250 ms nach Versuch i−1, oder sofort, wenn keiner mehr läuft; ein direkter wartet dabei nur auf
  direkte, nie auf einen über ein Relay (seit 0.182). Ein Versuch über ein Relay beginnt frühestens
  500 ms nach dem ersten direkten. Fragt der Knoten gerade per mDNS nach dem Peer und läuft noch kein
  direkter Versuch, beginnt der über ein Relay frühestens 100 ms nach dem Anfang des Aufbaus (seit
  0.182): So kommt die Antwort aus dem LAN meist zuerst. Der erste vollständige Handshake gewinnt.
- **QUIC und TCP** (seit 0.167, PLANUNG QU4k): Warten in einer Klasse eine Adresse für QUIC und eine für TCP oder
  WebSocket mit derselben IP-Adresse oder demselben Namen, beginnt die für QUIC, gleich in welcher Reihenfolge sie
  kamen. Gewinnt dort trotzdem TCP oder WebSocket, obwohl QUIC vorher begonnen hat, lässt das Netz UDP
  vermutlich nicht durch. Dann beginnt bei diesem Peer 30 min lang TCP, oder bis zum nächsten Netzwechsel; die
  Adressen für QUIC kommen dahinter. Ein Netz ohne UDP kostet so meist nur einmal in 30 min 250 ms. Bei einer
  Relay-Adresse gilt das für die Verbindung zum Relay. Welche Verbindung bevorzugt wird (5.2), hängt nicht vom
  Transport ab: Eine offene über TCP bleibt.
- **Relay-Verbindung mitbenutzen**: Für einen Weg über ein Relay nimmt der Manager eine offene
  Verbindung zu diesem Relay, auch die der Reservierung (12.3). Muss er eine eigens dafür
  öffnen, schließt er sie sanft (`$goaway`, Grund 0), sobald die letzte innere Verbindung
  darüber endet.
- **Erste Nachricht**: Über jede selbst gewählte Verbindung, die er behält, sendet der Knoten
  gleich nach dem Handshake einen leeren `PAD` (5.2, seit 0.120) und ruft `$manifest` auf, wenn er
  das Manifest noch nicht hat. Er braucht es für Aufrufe nach Namen ohnehin, und ein Responder
  im geschlossenen Modus darf danach senden und Tokens abholen, statt die Verbindung nach der
  Frist zu trennen (4, 8.10).
- **Zustände** eines Peers, wie `onPeer` und `admin.status` (`keep`, Anhang C) sie nennen:

  | Zustand | Bedeutung |
  |---|---|
  | `idle` | keine Verbindung, kein Aufbau, keine Wartezeit |
  | `connecting` | keine nutzbare Verbindung, ein Aufbau läuft |
  | `direct` | die bevorzugte Verbindung ist direkt |
  | `relayed` | die bevorzugte Verbindung läuft über ein Relay |
  | `punching` | wie `relayed`, und Hole Punching (12.4) läuft |
  | `backoff` | der letzte Aufbau ist gescheitert, die Wartezeit läuft |
  | `closing` | die letzte Verbindung wird abgebaut (6.6), eine andere gibt es nicht |
- **Neu verbinden**: Die Wartezeit zwischen Versuchen zum selben Peer wächst
  exponentiell (1 s, 2 s, 4 s … höchstens 5 min) mit ±20 % Zufall. Nach einem Erfolg
  beginnt sie wieder bei 1 s. Sie beginnt nach einem gescheiterten Aufbau, nicht nach dem
  Ende einer Verbindung. Solange sie läuft, wählt der Manager diesen Peer nicht: Ein
  Bedarf bekommt sofort den Fehler `backoff` mit der Restzeit, ohne Netzverkehr; hat beim letzten
  Versuch ein Relay nicht verbunden, nennt der Fehler auch dessen Grund (12.3, seit 0.133). Neue
  Hinweise heben sie auf (seit 0.101): eine Adresse der Anwendung, die beim letzten
  Versuch nicht dabei war, ein Record des Peers mit höherer `seq` oder ein Netzwechsel
  (seit 0.109). Auch jede Verbindung zu diesem Peer beendet sie, gleich welche Seite gewählt
  hat. Kein gescheiterter Aufbau sind ein Abbruch durch die Anwendung, das Beenden des Knotens
  und `limit`.
- **Aus einer Methode aufrufen** (seit 0.189): Ein Handler bekommt mit jedem Aufruf den Knoten, in dem
  er läuft (TS und Rust `c.node`, Go `r.Node`), und ruft damit andere auf. Kommt ein Aufruf an, während
  der Knoten noch startet, wartet er, bis der Start vorbei ist.
- **Kein Token für die Gegenstelle** (seit 0.189): Endet ein Aufruf von `nodeCall` mit `502`, ohne dass die
  Gegenstelle auf dieser Verbindung je geantwortet hat, oder mit `403` ohne Meldung, und hat der Knoten
  für sie kein Token oder nur abgelaufene, sagt das die Meldung des Fehlers. Der Text entsteht beim
  Aufrufer; der Code bleibt, und die Gegenstelle sendet nichts zusätzlich.
- **Aufrufe wiederholen**: `nodeCall` wiederholt nach `421` (6.4), denn dann lief der Handler
  sicher nicht; die Wiederholung geht über eine andere Verbindung. Auch die kann gerade schließen,
  etwa wenn beide Seiten zugleich gewählt haben. Darum wiederholt es (seit 0.179, vorher genau
  einmal), bis seit dem ersten `421` die Frist für den Aufbau einer Verbindung (Standard 15 s) vorbei
  ist: zuerst sofort, dann nach 0,25 s, 0,5 s, 1 s und danach alle 2 s, je ±20 % Zufall. Danach endet
  der Aufruf mit `421`. Bricht der Aufrufer ab oder scheitert ein Aufbau, endet er sofort; nur die
  eigene Grenze (`limit`, 9.2) zählt beim Wiederholen wie `421`, denn eine Verbindung, die gerade
  schließt, belegt noch kurz einen Platz. Offene
  Aufrufe einer abgebrochenen Verbindung enden lokal mit `502` (5.1). Ob der Handler lief, weiß der
  Manager dann nicht. Darum wiederholt er (seit 0.181) nur Methoden mit `"idempotent": true` in
  `$describe` (7.2), und nur einmal: Bricht auch die zweite Verbindung ab, liegt es vielleicht am
  Aufruf selbst. Kennt er die Beschreibung noch nicht, fragt er sie über die neue Verbindung; so
  lange, höchstens die Frist für den Aufbau, wartet auch der Aufruf einer anderen Methode auf sein
  `502`. Kam über die abgebrochene Verbindung nie eine Antwort, endet er sofort: Dann hat die
  Gegenseite den Aufrufer wohl nie zugelassen (8.10). War ihr Manifest schon bekannt (7), sagt das
  wenig, denn dann ist der erste Aufruf auch die erste Frage. Der Manager wiederholt dann doch, wenn
  die Verbindung weniger als 5 s oder mehr als 60 s offen war: Am Ende der Frist zur Zulassung
  (`admissionS`, Standard 10 s, höchstens 60 s) lag es nicht. Streams wiederholt der Manager nie.
- **Dauerhafte Peers** (seit 0.102): Die Peers aus `connect.keep` (11.4, Peer-ID oder
  Ticket, dessen Adressen Hinweise sind) baut der Manager beim Start auf und hält sie. Endet
  die Verbindung und gibt es keine andere, baut er sie nach 1 s ±20 % neu auf, nur nach dem Ende
  des anderen Knotens (`$goaway`, Grund 0) sofort (seit 0.120; vorher auch nach Grund 2 und 4
  sofort, dann wählte er ohne Pause, wenn die Gegenseite jede neue für doppelt hielt).
  Weist die Gegenseite die neue mit Grund 2 oder 4 ab, obwohl es hier keine andere gibt, rechnet sie noch mit der, die
  hier zuletzt ohne `$goaway` endete. Sie gibt sie erst für eine auf, die mehr als 20 s jünger ist (5.2); so lange, und
  1 s mehr, wartet der Manager (seit 0.176, PLANUNG NW5).
  `$goaway` wegen einer Grenze (Grund 3) zählt wie ein gescheiterter Aufbau; danach baut er neu
  auf, sobald die Wartezeit um ist. Niemand muss fragen. Relays aus `relay.use` hält der
  Knoten, solange er bei ihnen reserviert (12.3); die Verbindung
  der Reservierung kommt aus dem Manager, und geht sie weg (`$goaway`, etwa als doppelte
  Verbindung nach 5.2), reserviert er sofort über die bevorzugte neu. Alle anderen
  Verbindungen entstehen bei Bedarf und schließen nach dem Idle-Timeout (9.2).
- **Halten ohne Bytes** (seit 0.102): Damit die Gegenseite eine gehaltene Verbindung nicht
  nach ihrem Idle-Timeout schließt, ruft der Halter **`node.conn.hold`** auf (ID 82,
  kind 2, `[]`, keine Items, Ergebnis `null`). Der Aufruf bleibt offen, bis eine Seite ihn
  beendet oder `$goaway` sagt; ein offener Aufruf zählt nach 9.2 als nicht leer. Er löst
  keinen `$ping` aus (5): Im Leerlauf geht nichts über die Verbindung, eine tote Gegenstelle
  erkennt das Keepalive des Transports, ein hängendes Programm erst der nächste echte
  Aufruf. `node.conn.hold` braucht kein Recht (wie `node.nat.*`), im geschlossenen Modus erst
  nach der Zulassung (8.10). Höchstens einer je Verbindung und `limits.holds` (Standard 256)
  im Knoten, sonst `ERROR 429`; dann hält der Manager ohne ihn und baut nach dem Leerlauf
  neu auf.
- **Direkt statt Relay** (seit 0.108): Gewinnt beim Aufbau ein Weg über ein Relay, laufen die
  schon gestarteten direkten Versuche bis zu ihrer Handshake-Frist weiter; gelingt einer, wird
  er bevorzugt, und die Verbindung über das Relay endet mit `$goaway` (Grund 4). Ist die
  bevorzugte Verbindung zu einem Peer eine über ein Relay, ist der Knoten auf ihr der
  Initiator und bietet die Gegenseite `node.nat.punch` an, startet der Manager von selbst
  Hole Punching (12.4), sofern `"nat": {"punch": true}` und `"connect": {"punch": true}`
  gelten. Nur der Initiator löst aus, damit nicht beide zugleich punchen. Fällt die
  Verbindung über das Relay währenddessen weg, zählt der Versuch nicht. Scheitert es (3
  Versuche), wartet der Knoten bei diesem Peer 30 min, nach jedem weiteren Fehlschlag doppelt
  so lang bis höchstens 24 h, ohne Zufall. Ein dauerhafter Peer, der über das Relay verbunden
  bleibt, versucht es nach Ablauf von selbst, andere bei ihrer nächsten Verbindung über ein
  Relay. Ein Netzwechsel und ein Erfolg mit dem Peer setzen die Wartezeit zurück. Scheitert ein Versuch
  binnen 6 min nach einem Netzwechsel (bis 0.192: 3 min), zählt er nicht, und der nächste folgt schon nach 3 min, bei jedem Peer, der dann
  noch über ein Relay verbunden ist (seit 0.176, PLANUNG NW3): Manche Router halten den Port noch bis zu 5 min für die alte Adresse. Hinter
  symmetrischem NAT versucht ein Knoten es so nach dem ersten Tag etwa einmal täglich je Peer.
- **Ausschalten** (seit 0.102): Mit `"connect": false` sucht der Manager keine Adressen, auch nicht in
  der DHT (die der Knoten sonst weiter betreibt, 2.4):
  Er nimmt eine bestehende Verbindung oder wählt nur die Hinweise der Anwendung. Dauerhafte
  Peers gibt es dann nicht, und Hole Punching löst er nicht von selbst aus. Wartezeiten,
  Grenzen, `$goaway` und die Reservierungen bei Relays (12.3) gelten weiter.
- **Netzwechsel** (seit 0.109): Der Knoten liest alle 5 s (bis 0.175: 30 s) die Adressen seiner
  Schnittstellen, ohne Netzverkehr. Ein Wechsel ist eine andere Menge von Adressen (die
  Reihenfolge zählt nicht), die beim nächsten Lesen noch gilt, oder dass alle direkten
  Verbindungen über das Netz binnen 5 s verloren gehen (mindestens zwei, ohne `$goaway`).
  Dann: ein neuer eigener Record mit höherer `seq`, auch bei gleichen Adressen; die
  Erreichbarkeit sofort neu prüfen (12.2, bis dahin `unknown`); pkarr neu veröffentlichen; in der DHT
  neu veröffentlichen, wenn sich die Adressen geändert haben (2.4);
  wartende Reservierungen bei Relays sofort, mit der kürzesten Wartezeit; alle Wartezeiten
  zurück (auch die des Hole Punching und der mDNS-Suche); dauerhafte Peers sofort neu
  aufbauen, auch neben einer offenen Verbindung. **Ausnahme** (seit 0.168, PLANUNG QU4j): Hat der Knoten die offene
  Verbindung selbst über QUIC gewählt, sendet er darauf zuerst `$ping`. Antwortet die Gegenseite binnen 5 s, läuft die
  Verbindung auf dem neuen Weg weiter (3.2), und der Neuaufbau entfällt; so auch bei jeder anderen Verbindung, die er
  über QUIC gewählt hat, etwa zum Relay: Der `$ping` zeigt der Gegenseite den neuen Weg sofort. mDNS-Antworten nennen ohnehin die aktuellen
  Adressen. Bestehende
  Verbindungen bleiben, solange sie leben; der Neuaufbau ersetzt sie nach 5.2. **Ausnahme** (seit 0.176, PLANUNG NW2):
  Eine Verbindung über TCP oder WebSocket, deren eigene Adresse der Rechner nicht mehr hat, ist tot. Der Knoten beendet
  sie, sobald er die neue Menge zum zweiten Mal gelesen hat, auch in der Sperrzeit unten, statt auf das Keepalive des
  Transports zu warten. Sie zählt nicht als verlorene Verbindung und kostet einen dauerhaften Peer keine Wartezeit. Ob
  er eine Adresse noch hat, prüft er, ohne etwas zu senden, z. B. indem er einen Socket an sie bindet; lässt es sich
  nicht sagen, bleibt die Verbindung. Was
  abgeschaltet ist, bleibt still. Damit ein flatterndes Netz keine Kette von Neuaufbauten
  auslöst, handelt der Knoten höchstens einmal je Sperrzeit: 60 s nach einem Wechsel,
  verdoppelt mit jedem weiteren bis 30 min, nach weiteren 30 min ohne Wechsel wieder 60 s.
- Grenzen in Abschnitt 9.2 (gleichzeitige Versuche, Versuche pro Ziel-IP).

### 12.2 Erreichbarkeit prüfen

Ein Knoten SOLL wissen, ob andere ihn direkt erreichen, und nur Adressen
veröffentlichen, die funktionieren.

1. **Port-Mapping**: Der Knoten KANN den Router per UPnP-IGD, NAT-PMP oder PCP um eine
   Portfreigabe bitten. Seit 0.76 (PLANUNG D7) nur mit `"portMapping": true` (Standard
   aus, weil es den Router ändert) und nur per UPnP-IGD: externer Port = eigener Port zum
   Lauschen, Dauer 1 h, nach 30 min erneuert, nach einem Fehler nach 5 min neu gesucht,
   Frist 5 s je Anfrage. Die externe Adresse ist ein Kandidat der Prüfung (E2) und kommt
   erst nach den Rückrufen in den Record. Beim Beenden löscht der Knoten die
   Weiterleitungen (`stop_node` in Rust, `CloseNode` in Go, `close` in TS; `alligator run`
   bei Strg+C), zusammen höchstens 5 s lang: auch solche, zu denen der Router nicht
   geantwortet oder keine brauchbare externe Adresse genannt hat, aber keinen Port, den er
   abgelehnt hat (seit 0.123, PLANUNG PM6), weil dieser einem anderen Rechner gehören kann. NAT-PMP und PCP später: In A.3 fehlt dafür eine Rust-Bibliothek, und die
   Adresse des Routers liefern die Standardbibliotheken nicht. Port-Mapping gilt nur für
   IPv4 (seit 0.79, PLANUNG J4): Für IPv6 bittet der Knoten den Router nicht um eine
   Freigabe (kein PCP-Pinhole, kein UPnP-IGD `AddPinhole`), weil sie den Port für das ganze
   Internet öffnet und Hole Punching hinter einer IPv6-Firewall meist gelingt (12.4); wer
   einen Knoten dauerhaft erreichbar braucht, gibt den Port von Hand im Router frei.
   Lauscht der Knoten für QUIC, bittet er auch um eine Weiterleitung für diesen UDP-Port (seit 0.168); die externe Adresse
   ist ebenso ein Kandidat. Der Knoten fragt nur einen Router mit einer privaten oder Link-local-Adresse (in Rust
   seit 0.209): Die Suche geht an das ganze lokale Netz, und eine Antwort könnte sonst auf irgendeinen Rechner im Internet zeigen.
   Mit `dht` bittet der Knoten auch um eine Weiterleitung für den UDP-Port der DHT (seit 0.128, 2.3),
   außer mit `"mode": "client"`. Sie gilt nicht als Adresse; ob sie wirkt, zeigt `inbound` (2.4).
2. **`node.nat.observed`** (ID 59, kind 0, `[]` → `multiaddr / null`): liefert die
   Adresse, von der die Verbindung des Aufrufers kommt, so wie der Knoten sie sieht:
   `/ip4/…/tcp/…` bzw. `/ip6/…/tcp/…` (IPv4 in IPv6 als `ip4`), über QUIC mit `/udp/…/quic-v1` am
   Ende (seit 0.167); über den lokalen Transport `null`. Über WebSocket die Adresse der TCP-Verbindung, hinter einem Proxy aus
   `ws.trustedProxies` `null` (Port unbekannt, 3.1). Mit Argumenten `400`.
3. **`node.nat.dialback`** (ID 60, kind 0, `[multiaddr]` → `bool`): Der Aufgerufene
   wählt die Adresse mit seiner eigenen Identität an und versucht einen Handshake auf
   die Peer-ID des Aufrufers (im Profil pq mit Abruf des statischen Schlüssels, 4.1),
   Frist 5 s. `true`, wenn er gelingt; danach schließt er die Probe sofort, ohne etwas
   aufzurufen.
   - Erlaubt sind nur `ip4` oder `ip6` mit `tcp`, bei einem Knoten mit Bit 6 im HELLO (4) auch mit
     `udp` und `quic-v1` (seit 0.168), sonst `ERROR 400` (kein DNS: der Name könnte woandershin zeigen).
   - Eine Adresse für QUIC wählt er von einem frischen Port, nie von dem, an dem er lauscht (seit 0.168). Den kennt der Router
     des Aufrufers womöglich schon von der offenen Verbindung und ließe ihn durch, andere aber nicht.
   - Der Aufgerufene MUSS ablehnen (`ERROR 403`), wenn die IP der Adresse nicht die IP
     ist, von der der Aufruf kommt; über den lokalen Transport immer. Sonst ließe sich
     die Methode missbrauchen, um fremde Rechner anwählen zu lassen.
   - Höchstens 8 Tests pro Minute und Aufrufer (bis 0.167: 4), dieselbe Adresse höchstens 1 Mal, und
     höchstens 4 zugleich im Knoten (9.2), sonst `ERROR 429` (0.72: ein Knoten mit IPv4
     und IPv6, mit TCP und QUIC oder mit mehreren Ports braucht mehrere Tests je Helfer). Gezählt wird erst nach den Prüfungen; `400` und `403`
     verbrauchen nichts.
4. Der Knoten fragt mindestens 3 verschiedene Peers. Die Mehrheit entscheidet:
   **öffentlich** (direkte Adressen veröffentlichen), **privat** (Relay reservieren,
   Relay-Adresse veröffentlichen) oder **unbekannt** (beides). Genau (0.72, PLANUNG E1–E5):
   - **Helfer** sind verbundene Peers, deren Manifest `node.nat.dialback` enthält, einer
     je Peer-ID. Der Knoten prüft, sobald es zum ersten Mal 3 Helfer gibt, danach alle
     30 min, nach dem Ergebnis `unknown` schon nach 5 min, nach einem Netzwechsel (12.1)
     sofort. Ohne Verbindungen fragt er niemanden (0 Byte).
   - **Kandidaten** (höchstens 8): die öffentlichen TCP-Adressen des eigenen Records und
     jede öffentliche IP aus `node.nat.observed` mit jedem eigenen TCP-Port derselben
     Familie, auf dem der Knoten lauscht (der beobachtete Port gehört zur ausgehenden
     Verbindung und zählt nicht; Familie seit 0.79, PLANUNG J6). Danach dasselbe für QUIC mit den
     eigenen UDP-Ports (seit 0.168), zusammen höchstens 8.
   - Der Knoten fragt alle Helfer (höchstens 8) nach `node.nat.observed`. Je Kandidat rufen
     bis zu 3 Helfer zugleich `node.nat.dialback` auf (Frist 10 s), und zwar nur solche,
     die ihn von der IP des Kandidaten aus sehen; die übrigen würden mit `403` antworten. Kandidaten
     für QUIC prüfen nur Helfer mit Bit 6 im HELLO (4).
     Sehen ihn weniger als 2 Helfer von dieser IP, wird der Kandidat nicht geprüft (seit
     0.79, PLANUNG J5: ein Knoten mit IPv4 und IPv6 ist mit manchen Helfern über die eine,
     mit anderen über die andere Familie verbunden). 2 Mal `true`: erreichbar; 2 Mal
     `false`: nicht erreichbar; sonst offen. Fehler zählen nicht. Ein `true` zählt nur, wenn seit
     der Frage wirklich ein Handshake dieses Helfers an einem eigenen Port desselben Transports
     angekommen ist (für eine TCP-Adresse über TCP oder WebSocket, für eine QUIC-Adresse über QUIC), nicht
     über ein Relay (seit 0.172, je Transport seit 0.174): Zwei Helfer, die lügen, könnten einen Knoten hinter
     NAT sonst dazu bringen, sein Relay aufzugeben. Zustand: `public`, wenn
     ein Kandidat für TCP erreichbar ist; `private`, wenn mindestens einer geprüft wurde und alle
     geprüften nicht erreichbar sind; sonst `unknown`. Kandidaten für QUIC zählen für `private` nur, wenn keiner
     für TCP geprüft wurde, und machen einen Knoten nie `public` (seit 0.168): Browser, TypeScript und Netze ohne UDP
     kämen sonst nicht hin. Auch dann stehen erreichbare Adressen für QUIC im Record, neben denen über das Relay.
   - **Record**: ohne `announce` die bisherigen Adressen ohne die nicht erreichbaren,
     dazu die erreichbaren Kandidaten (höchstens 16). Mit `announce` bleibt der Record,
     wie konfiguriert. `admin.status` zeigt `reach` und `addresses` (Anhang C).

Die Methoden `node.nat.*` darf jeder zugelassene Peer aufrufen (8.10), ohne eigenes Recht;
ebenso `node.dht.info` (2.4, seit 0.128), `node.invite.renew` (2, seit 0.86), `node.devices.*` und
`node.invite.gone` (2, seit 0.94), `node.key.sync` (2.6, seit 0.156) und `node.invite.changed` (2, seit 0.211); `node.devices.*`,
`node.invite.gone`, `node.invite.changed` und `node.key.sync` prüfen den Aufrufer selbst.
`node.nat.*` bietet ein Knoten an, solange `"nat"` in `node.json` sie nicht ausschaltet (11.4: ganz mit
`false` oder einzeln mit `observe`, `dialback`, `punch`); sonst fehlen sie im Manifest
(`404`). Die Schalter regeln nur, was der Knoten anbietet und selbst tut; andere nach der
eigenen Adresse fragen darf er immer. Bis 0.70 hießen sie `nat.*` und `relay.*`; seit 0.64
gehören dem Knoten aber nur Namen mit `admin.` und `node.` (7.1), deshalb tragen alle
Methoden aus 12.2–12.4 das Präfix `node.` (PLANUNG N1).

### 12.3 Relay

Ein öffentlich erreichbarer Knoten KANN als Relay dienen, wenn in `node.json`
`"relay": {"serve": true}` steht (11.4); sonst fehlen die drei Methoden (`404`). Standard-IDs
63, 64 und 65 (61 und 62 sind für `node.nat.punch` und `node.nat.sync`).

| Methode | kind | Argumente | Items bzw. Ergebnis |
|---|---|---|---|
| `node.relay.reserve` | 2 | `[]` | Items: `[conn-id: uint, von: peer-id]` für jeden Verbindungswunsch; der Aufruf bleibt offen, solange die Reservierung gilt |
| `node.relay.connect` | 3 | `[ziel: peer-id]` | Items in beide Richtungen: `bstr` mit den Bytes der inneren Verbindung |
| `node.relay.accept` | 3 | `[conn-id]` | wie `node.relay.connect` |

```
A                                   Relay                                   B
│                                     │◀───────── CALL node.relay.reserve ──│  (Reservierung für B, der Aufruf bleibt offen)
│                                     │── ITEM [0, B] ─────────────────────▶│  (Reservierung bestätigt)
│── CALL node.relay.connect [B] ─────▶│                                     │  (sucht die Reservierung von B)
│                                     │── ITEM [7, A] ─────────────────────▶│  (Wunsch von A, conn-id 7)
│                                     │◀────── CALL node.relay.accept [7] ──│  (verbindet beide Aufrufe)
│── ITEM bstr ───────────────────────▶│── ITEM bstr ───────────────────────▶│  (unverändert weitergereicht)
│◀═════════════ innere Verbindung, Ende-zu-Ende verschlüsselt ═════════════▶│
```

- Das Relay verbindet die beiden Duplex-Aufrufe und reicht die Items unverändert weiter.
  Die Items eines Duplex-Aufrufs bilden zusammen einen **Byte-Stream** im Sinne von
  Abschnitt 3. Darüber läuft eine **vollständige innere Alligator-v2-Verbindung** mit
  eigenem Handshake (A ist Initiator), PQ-Schutz und Padding. Das Relay sieht nur
  verschlüsselte Bytes, ihre Größen und Zeitpunkte und wer mit wem verbunden ist.
- **Reservierung**: eine je Peer-ID; eine neue ersetzt die alte, die mit `DONE` (Ergebnis
  `null`) endet, ebenso nach 1 h (9.2). Der Knoten erneuert sie. Das **erste Item**
  `[0, Peer-ID des Inhabers]` bestätigt die Reservierung (seit 0.74); die conn-id 0 kommt
  sonst nie vor. Wünsche warten auf einen Inhaber, der gerade keinen abnimmt, aber nur 16 und nur 10 s lang; dann endet
  die Reservierung mit `ERROR 504` und dem Text `wishes not taken`. Eine neue Reservierung und das Ende nach 1 h warten
  nicht auf ihn (seit 0.209, PLANUNG RL5). Die offene Reservierung löst auf keiner Seite `$ping` aus (5, seit 0.178): Ein Relay,
  das verschwunden ist, erkennt der Transport; eines, dessen Programm hängt, erst der nächste echte Aufruf.
- Hat das Ziel keine Reservierung oder nimmt es nicht innerhalb von 10 s an, endet
  `node.relay.connect` mit `ERROR 503` und dem Text `no reservation` bzw. `not accepted`; an sich
  selbst mit `ERROR 400`.
- `node.relay.accept` nimmt nur einen Wunsch an die eigene Reservierung an, und nur einmal;
  sonst `ERROR 404` (verrät nicht, ob es die Nummer gibt).
- **Weiterleiten**: Items MÜSSEN `bstr` sein, sonst `ERROR 400`. Endet eine Seite (`DONE`
  ihrer Eingabe, Abbruch, Fehler, Verbindung weg), endet auch die andere: normal mit
  `DONE` und `null`, sonst mit `ERROR 503`.
- **Byte-Stream**: Die Seiten schneiden ihre Bytes in Items von höchstens 16 KiB. Ein
  **leeres `bstr` beendet eine Richtung** (Halbschluss wie FIN bei TCP), damit sanftes
  Schließen (6.6) auch über das Relay geht. Wer sein Ende gesendet und das der Gegenseite
  empfangen hat, schließt seine Eingabe mit `DONE`. Das Relay reicht leere Items weiter.
  Ein Abbruch des Aufrufs ist dagegen ein hartes Ende: Was das Relay noch nicht weitergereicht
  hat, kann verloren gehen. Wer eben noch etwas gesendet hat, beendet darum zuerst seine
  Richtung (seit 0.116, PLANUNG AE2).
- **Innere Verbindung**: Das Ziel nimmt sie an wie eine über TCP (Grenzen aus 9.2,
  Zulassung, Rechte, Audit), aber ohne IP-Adresse und ohne das Vertrauen des lokalen
  Transports: `node.nat.observed` antwortet `null`, `node.nat.dialback` `ERROR 403`.
  Lebendigkeit (4) gilt innen wie außen.
- **Viele Wünsche über ein Relay** (seit 0.209, PLANUNG RL2, RL4): Die Grenzen je IP-Adresse greifen hier nicht. Darum
  nimmt das Ziel von einem Relay höchstens 10 Wünsche pro Sekunde und 56 Verbindungen zugleich an, und seine Handshakes
  über dieses Relay belegen höchstens ein Viertel der Plätze (9.2). Darüber macht der älteste über **dasselbe** Relay
  Platz, nie einer von anderswo. Gibt eine Seite die innere Verbindung auf, bricht sie auch den Aufruf beim Relay ab,
  selbst wenn die andere Seite nicht endet. Was sie noch gesendet hat, darf vorher hinaus, höchstens 10 s lang.
- `node.relay.*` braucht ein Recht beim Relay (z. B. `right_prefix("node.relay.")`), weil ein
  Relay Bandbreite kostet. Zum Wählen genügt `right("node.relay.connect")`. Eine Einladung (2)
  bringt kein Recht beim Relay mit: Ohne eigenes erreicht der Eingeladene einen Knoten, der nur
  über dieses Relay erreichbar ist, nur als Gast (unten).
- Ein Knoten verwendet nur Relays aus seiner konfigurierten Liste (13.2). Ein Relay
  speichert keine Verbindungsprotokolle, es zählt nur im Arbeitsspeicher (13.3).
- Ein Knoten hinter NAT SOLL auf der Verbindung zum Relay TCP-Keepalives senden
  (empfohlen alle 60–120 s), damit die NAT-Zuordnung nicht verfällt. Das kostet etwa
  80–160 KB pro Tag, nur für diese Verbindung.
- **Relay-Adresse** im Adress-Record: `<Multiaddr des Relays>/alg-relay/<Peer-ID des
  Relays>`, mit dem Multiaddr-Protokollcode `0x300003` (Private-Use). Das Ziel
  ist die Peer-ID des Records.
- Mehraufwand pro innerem Paket: etwa 25 Byte (Item-Kopf und äußerer Rahmen).

**Relays benutzen** (seit 0.74, PLANUNG U1–U8):
- In `node.json` stehen unter `"relay": {"use": [...]}` höchstens 4 Relay-Adressen (11.4).
  Der Knoten hält bei jedem eine Reservierung, solange er nicht als **öffentlich** gilt
  (12.2: im Zustand `private` und `unknown`); wird er öffentlich, beendet er sie.
  Nennen mehrere Adressen dasselbe Relay, ist es eine Reservierung, und sie gilt für alle; die Verbindung
  dafür kommt aus einem Wettlauf zwischen ihnen (12.1, seit 0.167). Vorher hielt der Knoten für jede eine
  eigene, und sie ersetzten sich gegenseitig.
- Die Verbindung dafür kommt aus dem Verbindungsmanager (12.1, seit 0.102): eine offene zu
  diesem Relay oder eine neue (Peer-ID aus der Adresse, eigene Tokens aus `held/` mit
  `node.relay.reserve` und `node.relay.accept`). Endet die Reservierung nach 1 h, durch Ersatz
  oder weil die Verbindung `$goaway` sagt, reserviert er sofort neu, über die dann bevorzugte;
  nach Fehlern (auch `403`) nach 10 s, dann doppelt so lang bis 5 min, je ±20 % Zufall. Ebenso, wenn das Relay eine
  Reservierung beendet, die keine 10 s gehalten hat (seit 0.209).
- Angenommene Verbindungen behandelt er wie eingehende über TCP; `admin.peers` zeigt als
  Adresse `relay`.
- **Record**: Ohne `announce` stehen hinter den direkten Adressen (12.2) die Adressen der
  Relays mit gehaltener Reservierung, zusammen höchstens 16. Mit `announce` bleibt der
  Record, wie konfiguriert.
- **Wählen** über eine Relay-Adresse: Verbindung zum Relay, `node.relay.connect` mit der
  Peer-ID des Ziels, darin die innere Verbindung. Mehrere innere Verbindungen teilen sich die
  Verbindung zum Relay; geschlossen wird sie nur, wenn sie eigens dafür geöffnet wurde (12.1).
  Für das Relay gibt der Wählende eigene Tokens mit.

**Gäste** (seit 0.125, PLANUNG RF1–RF8): Mit `"relay": {"serve": true, "guests": true}` dürfen auch
Peers ohne Recht kurz über das Relay verbinden. So erreicht den Einladenden auch, wer nur den Text
einer Einladung hat. Der Betreiber schaltet das ausdrücklich ein (Standard `false`), denn das Relay
trägt dann Verkehr von Unbekannten.

- Ein Gast darf nur `node.relay.connect`, dazu `node.nat.observed`, wenn das Relay es anbietet: Seine
  öffentliche Adresse braucht er für Hole Punching (12.4). `node.relay.reserve` und
  `node.relay.accept` brauchen weiter ein Recht. Im geschlossenen Modus gilt beides vor der
  Zulassung (8.10). Über den lokalen Transport gibt es keine Gäste. Wer mit einem abgelösten `appKey` kommt,
  ist auch keiner (2.6).
- **Ohne Manifest**: Ein nicht zugelassener Peer bekommt das Manifest nicht (8.10) und kann die ID
  einer Methode nicht nachschlagen. Ein Relay mit Gästen setzt darum `features` Bit 3 (4). Das Bit
  sichert zu: `node.relay.connect` hat die ID 64, `node.nat.observed` (falls angeboten) die ID 59.
  Der Wählende nimmt dann diese IDs, sonst wie bisher die aus dem Manifest. Was das Relay sonst
  anbietet, erfährt ein Gast nicht. Eine eigene Methode mit ID 59 lehnt ein solcher Knoten beim
  Start ab.
- **Grenzen** für Gäste stehen in 9.2. Peers mit dem Recht zählen dort nicht mit, haben eigene (9.2, seit 0.209) und
  verlieren nie einen Platz an Gäste. Jeder Versuch zählt, auch einer ohne Reservierung: Ein Gast kann erkennen,
  ob ein Peer mit bekannter Peer-ID gerade eine Reservierung hat, und das bremst solches Abfragen.
  Ist kein Platz frei, wartet das Relay bis zu 500 ms darauf, bevor es ablehnt, bei Gästen und bei Peers mit dem Recht (seit 0.213): In
  `pq` verbindet sich ein Peer beim ersten Kontakt zweimal hintereinander (4.1), und der zweite Aufruf kann das Ende der ersten Verbindung überholen.
- **Danach**: Gelingt Hole Punching, braucht der Eingeladene das Relay nicht mehr. Sonst (etwa mit
  symmetrischem NAT) hat er nur kurze Verbindungen als Gast. Endet eine, baut der
  Verbindungsmanager beim nächsten Aufruf eine neue auf, wenn die Anwendung die Adressen aus der
  Einladung mitgibt (12.1). Für dauernden Verkehr braucht er ein eigenes Recht beim Relay: Die Grenzen bremsen
  einen Gast, sie sperren ihn nicht aus; mit immer neuen Verbindungen bekommt er bis zu 10 in der Minute.
- Das Ziel stimmt nicht eigens zu: Es ist dann erreichbar wie ein Knoten mit öffentlicher Adresse,
  geschützt durch den geschlossenen Modus und die Grenzen aus 9.2.

**Gründe** (seit 0.125, auch ohne `guests`): Verbindet ein Relay nicht, sagt der Fehler des
Wählenden, warum. Die Texte sind in allen Implementierungen gleich, und das Annehmen einer Einladung
(2) gibt sie als `503` weiter:

| Text | Wann |
|---|---|
| `relay lets no guests through` | `403`; oder das Relay setzt Bit 3 nicht und antwortet nicht, bis es die Verbindung nach der Frist der Zulassung schließt (8.10) oder der Handshake nach 10 s abläuft |
| `relay busy` | `429` |
| `peer not at the relay` | `503` mit `no reservation` oder `not accepted` |

Von mehreren gescheiterten Adressen zählt zuerst ein falscher statischer Schlüssel (4.1), dann ein
solcher Grund, dann alles andere.

Der Grund gilt, bis der nächste Versuch läuft (seit 0.133): Wer es während der Wartezeit nach dem
gescheiterten Aufbau (12.1) noch einmal versucht, bekommt denselben Grund, auch beim Annehmen einer
Einladung. Scheitert der nächste Versuch an etwas anderem, ist er weg.

### 12.4 Hole Punching

Sind beide Peers hinter NAT, verbinden sie sich zuerst über ein Relay. Über die innere
Verbindung versuchen sie dann eine direkte; der Verbindungsmanager startet das von selbst
(12.1, seit 0.108):

1. A ruft bei B `node.nat.punch` auf (ID 61, kind 0, `[[* multiaddr]]` → `[* multiaddr]`):
   A sendet seine Kandidaten, B antwortet mit seinen. A misst dabei die Laufzeit `RTT`.
2. A sendet `node.nat.sync` als `NOTIFY` (ID 62, kind 4, `[]`). B wählt sofort alle
   Kandidaten von A, A wartet `RTT/2` und wählt dann alle von B; Frist 5 s. Das gilt für TCP;
   über QUIC wählt nur A („Über QUIC“ unten).
3. Beide wählen vom Port aus, auf dem sie lauschen (TCP Simultaneous Open, mit
   `SO_REUSEADDR`, unter Unix auch `SO_REUSEPORT`; der lauschende Socket bekommt es ebenso).
4. Auf jeder neuen Verbindung ist A der Noise-Initiator und B der Responder, egal ob sie
   durch Simultaneous Open, durch As Wählen oder beim Lauschen entstand: Nimmt As
   lauschender Socket während des Versuchs eine Verbindung von einem Kandidaten von B an,
   geht sie an den Versuch. B behandelt jede neue Verbindung wie eine eingehende über TCP
   (9.2). Der erste vollständige Handshake gewinnt, die übrigen schließt A. Danach gehen
   neue Aufrufe direkt; die Relay-Verbindung endet nach 5.2 mit `$goaway` (Grund 4), sobald
   sie leer ist. Nach 3 erfolglosen Versuchen bleibt es beim Relay.

Regeln (seit 0.75, PLANUNG P1–P9):
- Beide Methoden ohne Recht wie die übrigen `node.nat.*` (12.2), aber nur über eine
  Verbindung ohne IP-Adresse (Relay); über TCP oder QUIC `403`. Angeboten von Knoten mit `"nat"` und `punch`
  an (Standard) und mindestens einer Adresse zum Lauschen für TCP oder, mit Bit 6 im HELLO (4), für QUIC. Mit `"punch": false` versucht
  der Knoten auch selbst kein Hole Punching (Fehler „nicht bereit“).
- **Kandidaten**: höchstens 8 je Seite und Transport, nur `ip4`/`ip6` mit `tcp` oder für QUIC: die eigenen Adressen
  zum Lauschen (bei `0.0.0.0`/`::` die der Schnittstellen) und jede beobachtete
  öffentliche IP (12.2) mit jedem eigenen Port. Ohne Multicast, Link-local, unspezifizierte
  Adressen und Port 0; **Loopback nur, wenn der Knoten selbst nur auf Loopback lauscht**, damit
  niemand einen Knoten seine lokalen Dienste anwählen lässt. Eine leere Liste, mehr als 8
  Einträge für einen Transport oder andere Formen geben `400`.
- **Grenzen**: je Aufrufer höchstens 3 `node.nat.punch` pro Minute, im Knoten höchstens 4
  laufende Versuche, sonst `429`. Die Vorbereitung der Antwort (Probe, Fragen nach der eigenen Adresse) zählt mit. `node.nat.sync` gilt nur innerhalb von 10 s nach dem
  letzten `node.nat.punch` desselben Aufrufers über dieselbe Verbindung, sonst wird es
  verworfen.
- **Auslösen** (seit 0.108): Der Verbindungsmanager löst es von selbst aus (12.1). Eine
  Anwendung kann es auch selbst tun, mit `nodeHolePunch` (TS), `HolePunch` (Go) bzw.
  `node_hole_punch` (Rust) für eine Verbindung über ein Relay. Sie setzt dann
  `"connect": {"punch": false}`, damit nicht beide zugleich denselben Peer versuchen. Die
  direkte Verbindung zeigt `admin.peers` als `out`. Die Verbindung über das Relay baut ein laufender Knoten mit
  seiner eigenen Identität und seinen eigenen Tokens auf (`node_dial`, `NodeDial`,
  `nodeDial`, seit 0.76); auch sie zeigt `admin.peers` als `out`.
- **Beide kennen ihre öffentliche IP** (B seit 0.76, PLANUNG D5): Hat eine Seite noch keine beobachtete
  Adresse, fragt sie bis zu 3 Verbindungen mit `node.nat.observed`: A vor dem Aufruf von `node.nat.punch`
  (Frist 5 s), B vor der Antwort darauf (Frist 2 s). Sonst fehlte hinter NAT der Kandidat, über den die
  Gegenseite sie erreicht. Nach 1 min fragt sie neu (seit 0.168): Router ändern Ports. Wer sich selbst mit diesem
  Knoten verbunden hat, könnte die Adresse eines Fremden nennen, die die Gegenseite dann anwählt. Sein Wort zählt
  darum nur, wenn ein zweiter Peer dieselbe IP nennt; das eines Peers, den der Knoten selbst angewählt hat,
  zählt allein (seit 0.209, PLANUNG RL7).
- `node.nat.sync` ist ein `NOTIFY` und braucht wie alle `node.nat.*` kein Recht; das gilt
  auch für `NOTIFY` (8.5). Gefunden in 4b.6: Vorher verwarf B das `sync` still, weil der
  Authorizer es ablehnte, und wählte nie.
- Lauscht ein Knoten auf `0.0.0.0`, lauscht er nur über IPv4 (in Go `tcp4` statt `tcp`;
  `tcp` lauscht dort auf beiden und meldet `[::]`, dann fehlen die IPv4-Kandidaten); auf
  `::` nur über IPv6 (seit 0.79, `IPV6_V6ONLY`, auch ohne Hole Punching, 11.4).
- Unter Windows erlaubt `SO_REUSEADDR` auf dem lauschenden Socket anderen lokalen
  Programmen, denselben Port zu belegen. Der Knoten setzt es deshalb nur mit `punch` an;
  der Noise-Handshake schützt die Verbindungen ohnehin.

**Über QUIC** (seit 0.168, PLANUNG QU4i): Lauschen und Wählen teilen sich dort einen UDP-Port (3.2). Eine
Verbindung vom eigenen Lausch-Port zu einem anderen Peer, etwa zum Relay, zeigt also schon die Adresse samt Port, die der
Router vergeben hat. Darum gelingt es auch hinter Routern, die den Port ändern, solange er für alle Ziele derselbe bleibt.
- Adressen für QUIC schickt A nur einem B mit Bit 6 im HELLO (4), und B nennt seine nur, wenn A welche geschickt hat.
  Andere Knoten antworten darauf mit `400`. In der Liste stehen sie vor denen für TCP.
- Kandidaten: zuerst die beobachteten öffentlichen Adressen samt Port, aber nur von Verbindungen, die vom Lausch-Port
  ausgehen, dann wie oben die Adressen zum Lauschen und jede beobachtete öffentliche IP mit jedem eigenen Port.
- **Nur A wählt**, alle Adressen von B von seinem Lausch-Port, wie sonst `RTT/2` nach `node.nat.sync`. B sendet ab
  `node.nat.sync` von seinem Lausch-Port an jede Adresse von A alle 200 ms ein Paket, bis A direkt verbunden ist,
  höchstens 5 s lang. Diese Pakete öffnen seinen Router für A. Sie haben 16 zufällige Bytes, die obersten zwei Bits
  des ersten sind 0: Damit sind sie kein QUIC (3.2), und eine DHT am selben Port verwirft sie, weil ihre Pakete andere Längen haben (2.1).
- **TCP folgt 250 ms später**, auf beiden Seiten, wenn es auf beiden Seiten Adressen für QUIC gibt; sonst beginnt es sofort.
  B lässt es aus, wenn A dann schon direkt verbunden ist. Der erste vollständige Handshake gewinnt wie oben.
- Eine so entstandene Verbindung übersteht einen Wechsel der öffentlichen Adresse von A meist nicht: Der Router von B
  lässt nur die alte herein. Dann gilt 12.1 („Netzwechsel“).

**Reiner Wähl-Modus** (seit 0.77, PLANUNG X1–X7, nur für TCP): Kann eine Implementierung einen Port
nicht zwischen Lauschen und Wählen teilen (TS: `node:net`, mit Node 24 unter Windows
geprüft: `EADDRINUSE`; `reusePort` gibt es nur beim Lauschen und unter Windows nicht),
wählt sie von einem eigenen freien Port X ohne Listener, je Versuch einem neuen:
- Vor `node.nat.punch` (als A) bzw. vor der Antwort darauf (als B) baut sie von X eine
  Probe-Verbindung zu einem Helfer auf: zum Relay der Verbindung, sonst zu einem Peer, den
  sie selbst über TCP angewählt hat (höchstens 3, Frist 2 s). Sie ruft dort
  `node.nat.observed` und schließt die Probe; die Antwort ist die öffentliche Adresse von X.
  Die Probe setzt `features` Bit 2 (4, seit 0.120), sonst verdrängte sie beim Relay die Verbindung
  mit der Reservierung (5.2).
- Kandidaten: zuerst die öffentliche Adresse von X, dann die beobachteten öffentlichen IPs
  mit X (viele NATs behalten den Port), die Schnittstellen mit X, danach die Adressen zum
  Lauschen wie oben; Regeln wie oben, höchstens 8.
- Sie wählt alle Ziele zugleich von X und wiederholt ein abgelehntes Wählen (RST) alle
  200 ms bis zur Frist. Unter Windows geht von einem Port nur eine Verbindung zur selben
  Zeit; dort wählt sie nacheinander, öffentliche Ziele zuerst.
- Rollen, Gewinner und Grenzen wie oben. Verbindungen der Gegenseite an die eigenen
  Ports zum Lauschen gehen während des Versuchs an ihn; danach schließt A sie bis zur
  Frist, damit kein halber Handshake hängen bleibt.
- Das klappt bei endpunktunabhängigem NAT, das fremde SYN still verwirft (die meisten
  Heimrouter). Auf Loopback klappt Simultaneous Open nicht (der Kernel antwortet sofort mit
  RST); dort entsteht die Verbindung über die Adressen zum Lauschen.

**IPv6** (seit 0.79, PLANUNG J1–J8): Ein Router ohne NAT mit zustandsbehafteter Firewall
(herein nur, was zu einer bestehenden Verbindung gehört) verhält sich beim Hole Punching wie
endpunktunabhängiges NAT, das fremde SYN still verwirft: Die ausgehenden SYN beider Seiten
öffnen den Rückweg, Simultaneous Open gelingt, Adresse und Port bleiben gleich. Das
Protokoll bleibt unverändert.
- Kandidaten für `::` sind die Adressen der Schnittstellen (globale und ULA, ohne
  Link-local, Loopback und Multicast; Rust nimmt die Quelladresse, die das System für ein
  globales Ziel wählt) und jede beobachtete öffentliche IPv6 mit jedem eigenen IPv6-Port.
  In den Record (12.2) kommen nur öffentliche; ULA ist `lan` (2).
- Privacy-Adressen (RFC 8981): Ausgehende Verbindungen nehmen die Quelladresse, die das
  System wählt, meist die temporäre; dieselbe sehen die Helfer, und von ihr wählt der Knoten
  beim Hole Punching (er bindet nur den Port). Wechselt sie, gilt 12.1 „Netzwechsel“.
- Gemischte Kandidaten: Jede Seite wählt jeden Kandidaten der Gegenseite von ihrer Adresse
  derselben Familie (bzw. von X); hat sie keine, lässt sie ihn aus. Die erste Verbindung mit
  vollständigem Handshake gewinnt, gleich welche Familie. Im reinen Wähl-Modus sucht TS X auf
  `::`, damit der Port in beiden Familien frei ist.
- Keine automatische Freigabe der Firewall (12.2). Verwirft sie alles Eingehende, bleibt es
  beim Relay.

Bei symmetrischen NATs (z. B. vielen Mobilfunknetzen) gelingt Hole Punching meist nicht;
es bleibt beim Relay. Implementierungen, die es nicht können, verwenden nur das Relay und
antworten auf `node.nat.punch` mit `404`. Mit Port-Mapping (12.2) ist ein Knoten hinter
einem passenden Router auch ohne Hole Punching direkt erreichbar.

### 12.5 Lastverteilung

Bieten mehrere Knoten dieselbe Methode an, KANN die Anwendung sie beim Namen statt bei
einer Peer-ID aufrufen. Den Anbieter wählt ein Verteiler beim Aufrufer; es gibt keinen
zentralen Load-Balancer.

- **Nur auf Wunsch** (entschieden 2026-12-21): Der Normalfall ist der direkte Aufruf an
  die Peer-ID bzw. die Verbindung, die die Anwendung angibt; daran ändert die
  Lastverteilung nie etwas. Sie greift nur, wenn der Aufrufer sie für diesen Aufruf
  ausdrücklich verlangt, und ist nur für Methoden gedacht, die mehrere Anbieter
  gleichwertig erledigen (Rechnen, Rendern, Suchen). Methoden, die an ein bestimmtes
  Gegenüber gehen müssen (z. B. eine Person anrufen, eine Nachricht an ein Gerät), ruft
  man immer direkt auf.
- **Beides geht**: Ob direkt oder verteilt, entscheidet der Aufrufer bei jedem Aufruf,
  nicht die Methode. Dieselbe Methode kann einmal direkt an einen bestimmten Knoten und
  einmal verteilt aufgerufen werden.

- **Anbieter**: aus einer konfigurierten Liste pro Dienst und aus den Manifesten der
  Peers, mit denen der Knoten verbunden war (Cache nach Hash, 7). Ein Anbieter zählt nur,
  wenn sein Manifest die Methode in der verlangten Art (kind) hat. Weil ein Name nichts
  beweist (7.1), KANN die Anwendung die Wahl auf die konfigurierte Liste beschränken
  (`only`, 0.65).
- **In den Bibliotheken** (0.65): eigene Funktionen neben dem direkten Aufruf, denn der
  bekommt eine Verbindung: `createBalancer`, `balancedCall`, `balancedNotify`,
  `balancedSource`, `balancedSink`, `balancedDuplex`, `balancerCandidates` und
  `closeBalancer` (Go `NewBalancer`, `BalancedCall` …; Rust `create_balancer`,
  `balanced_call` …). Optionen je Aufruf: `needs` (ersetzt `must`, `should` und
  `important` aus `$describe` einzeln), `mode` (`cost` Standard, `roundRobin`, `key` mit
  `key`) und `idempotent` (ersetzt den Wert aus `$describe`). `needs` und `idempotent`
  kommen aus `$describe` des ersten Anbieters in Peer-ID-Reihenfolge, der sie angibt. Je
  Verbindung fragt der Verteiler einmal `$describe` (dessen Dauer gilt als RTT) und folgt
  `node.load.watch`, falls angeboten, mit einem Watch je Verbindung für alle Verteiler;
  ein neuer Anbieter wird beim ersten Aufruf höchstens 1 s auf seine erste Meldung
  gewartet. Ist schon ein Anbieter erreichbar, wartet ein Aufruf höchstens 1 s auf Verbindungen zu den übrigen (seit
  0.189); sie kommen dazu, sobald sie stehen, und werden für alle Aufrufe nur einmal aufgebaut. Eigene offene Aufrufe sind die offenen Aufrufe auf der Verbindung ohne den
  Watch. Die Dauer bis `DONE` misst er nur bei kind 0. Kein passender Anbieter: `503`
  (mit verlangten Gruppen nennt die Meldung sie). Weitere Optionen des Verteilers (0.95):
  `must` (Vorgabe für jeden seiner Aufrufe) und `trustGroupsFrom` (siehe Gruppen und
  Zonen unten). `closeBalancer` (seit 0.111 sanft) schließt nur die Verbindungen, die der
  Verteiler selbst gewählt hat: `$goaway` mit Grund 0, höchstens 2 s für laufende Aufrufe,
  dann sanft (6.6); es kehrt zurück, wenn sie zu sind. Verbindungen der Anwendung oder des
  Knotens bleiben offen, mit der Option `shared` (seit 0.189) auch die aus `dial`.
  Ein Abbruch durch den Aufrufer zählt für keinen Anbieter; `502` gilt als
  Verbindungsfehler, `504` als Timeout. `providerState` (Go `ProviderState`, Rust
  `provider_state`) nennt den Zustand eines Anbieters im Verteiler (`ok`, `paused`,
  `probe`, `avoid`), z. B. für Werkzeuge (0.66). Die Option `onChoose` (Go `OnChoose`,
  Rust `on_choose`) wird mit jedem gewählten Anbieter vor dem Versuch aufgerufen; bei
  Erfolg hat der zuletzt genannte geantwortet (0.67).
- **Befehl** (0.66): `alligator node call <methode> [arg…] --balance` verteilt über
  mehrere Knoten: jedes `--node node.json` (lokal), jede `--target`-Datei aus
  `node connect` und `--peer …`; ohne Angabe das gemerkte Ziel. Optionen `--mode
  cost|roundRobin|key`, `--key`, `--needs json`, `--idempotent` und `--repeat n`.
  `--candidates` zeigt statt eines Aufrufs die Rangfolge (Peer, Stufe, `cost`, `f`,
  `open/max`, freie CPU, RAM und Bandbreite) und die ausgelassenen Anbieter mit Grund. Ein
  Knoten, der nicht erreichbar ist, wird gemeldet und ausgelassen; ist keiner erreichbar,
  endet der Befehl mit einem Fehler. Die Werte erscheinen nur in der Ausgabe und werden
  nirgends gespeichert (13.2).
  **Gruppen** (0.95): `--group a,b` ergänzt `must.groups` um eine innere Liste (Komma =
  eine davon; mehrfach = und), z. B. `--group org:klinik-nord,org:klinik-sued --group
  zone:de`. Die Verbindungen bekommen einen Authorizer mit den Roots aus `--root
  <root-id|datei.id>` (mehrfach) und aus `roots` jeder `--node`-Datei; setzen alle diese
  Dateien `trustGroupsFrom`, gilt deren Vereinigung, einschränkbar mit
  `--trust-groups-from <root-id|datei.id>` (mehrfach). Ohne Root und mit Gruppen im
  Bedarf meldet der Befehl, dass Gruppen nicht prüfbar sind; bei mehr als einem Root
  ohne Einschränkung nennt er die Roots, die Gruppen bestätigen. `--candidates` zeigt die
  Spalte `groups` (`?` nicht prüfbar, `–` keine), `node status` die Gruppen aus
  `admin.status`.
- **App** (0.67): Bei einer Methode zeigt die App auf Wunsch die Kandidaten über alle
  verbundenen Knoten, gereiht wie beim verteilten Aufruf, mit freien Werten, grober
  Ausstattung, `cost` und RTT sowie den ausgelassenen Knoten mit Grund. Umschalter für
  `important` und ein eigener Bedarf (JSON) ersetzen den Bedarf aus `$describe` nur für
  diese Ansicht und den nächsten Aufruf. „Verteilt aufrufen“ (kind 0, nach Wartezeit oder
  reihum) nennt den Knoten, der geantwortet hat; direkt aufrufen bleibt der Normalfall.
  Jeder Kandidat und jede Knotenkarte mit `node.load.*` ist nach Auslastung eingefärbt:
  belegt ist `1 − frei/Ausstattung` (CPU und GPU in %, RAM gegen `hw.ram`, Bandbreite
  gegen `hw.net.up`) und `open/max`; unter 50 % grün, unter 80 % gelb, sonst rot; der
  Engpass unter `important` (und immer `open`) entscheidet. Die App fragt alle 5 s nach
  und hält nur den letzten Wert, keinen Verlauf (13.2).
  **Zonen** (0.95): Die Verbindungen der App prüfen Gruppen gegen die Roots, die die App
  selbst angelegt oder entsperrt hat (sie merkt sich deren IDs), nicht gegen
  `admin.roots.ls` des verbundenen Knotens, denn dann vertraute man dem Knoten, den man
  prüfen will. Jeder Kandidat zeigt seine Gruppen, Zonen (`zone:…`) getrennt, und als
  Grund „Gruppe fehlt“ bzw. „nicht prüfbar“ (die App kennt keinen Root). Felder
  „Gruppen (muss)“ und „Gruppen (bevorzugt)“ (Komma = eine davon, Semikolon = und);
  beim Signieren eines Tokens ein Feld „Zonen“ (setzt `group("zone:…")`); die
  Knotenkarte zeigt die Zonen aus `admin.status`.
- **Freie Leistung und Ausstattung melden**: Jeder Anbieter SOLL melden, wie viel
  Leistung er frei hat, und KANN melden, welche Ausstattung er hat:

  | Methode | kind | Ergebnis bzw. Items |
  |---|---|---|
  | `node.load.get` (ID 57) | 0 | `load` mit `hw` |
  | `node.load.watch` (ID 58) | 2 | Items: `load`, sobald sich ein Wert merklich ändert (unten), höchstens alle 5 s; `hw` nur im ersten Item und wenn sie sich ändert |

  ```
  load = {? "cpu": 0..100,    ; freie CPU in % (über alle Kerne, 10-%-Schritte); ohne Messung weglassen (0.63)
          ? "ram": uint,      ; freier Arbeitsspeicher in MB (auf 64 MB abgerundet); ohne Messung weglassen (0.64)
          ? "net": uint,      ; freie Bandbreite nach außen in KB/s (geschätzt); ohne hw.net weglassen (0.64)
          "open": uint,       ; laufende Aufrufe der Anwendung über alle Verbindungen (unten)
          "max": uint,        ; Grenze für offene Aufrufe je Verbindung (6.5, limits.inboundCalls)
          ? "gpu": 0..100,    ; freie GPU in % (10-%-Schritte), nur mit GPU
          ? "vram": uint,     ; freier VRAM in MB (auf 256 MB gerundet), nur mit GPU
          ? "hw": hw}         ; Ausstattung, siehe unten

  hw = {? "cpu":  {"cores": uint, "score": uint},   ; Punkte pro Kern, 100 = Referenz
        ? "ram":  uint,                              ; gesamt in MB, auf 1024 MB gerundet
        ? "gpu":  [* {"vram": uint,                  ; MB, auf 1024 MB gerundet
                      "score": uint,                ; 100 = Referenz
                      "api": [* tstr]}],             ; "cuda", "rocm", "metal", "vulkan", "webgpu"
        ? "net": {"up": uint, "down": uint}}         ; Anschluss in KB/s
  ```

  Die IDs sind eine Vorgabe wie bei `admin.*`; der Aufrufer nimmt sie aus dem Manifest.
  Das Präfix `node.` gehört dem Knoten (7.1).
  **Messen** (0.64): Freie CPU ist der Anteil der Leerlaufzeit aller Kerne seit der letzten
  Messung (die Basis rückt höchstens jede Sekunde nach), abgerundet auf 10 %; freier
  Arbeitsspeicher ist der verfügbare des Systems (z. B. `MemAvailable` unter Linux),
  abgerundet auf 64 MB. Die freie Bandbreite schätzt der Anbieter aus der konfigurierten
  Anschlussleistung `hw.net.up` minus dem, was er seit der letzten Messung gesendet hat,
  nicht unter 0, abgerundet auf 10 % von `hw.net.up`. **Limits eines Containers** (seit 0.152): Begrenzt
  unter Linux eine Control Group (cgroup v2) den Prozess, etwa in Docker, Kubernetes oder systemd, zählt, was sie
  übrig lässt. `cpu` ist dann der freie Anteil der erlaubten Kerne (`cpu.max`, `cpu.stat`), `ram` das Limit ohne das
  Belegte (`memory.max`, `memory.current` ohne `inactive_file`), beides höchstens so viel, wie der Rechner
  wirklich frei hat. Es gilt das engste Limit der eigenen Gruppe und der Gruppen darüber; Vektoren in
  `vectors/cgroup.json`. Ohne Limit und mit cgroup v1 bleibt es beim ganzen Rechner. Was ein Knoten nicht messen kann,
  lässt er weg (`cpu`, `ram`; `net` ohne `hw.net`; `gpu` und `vram` misst die Referenz
  nicht). Werte werden grob gerundet, weil sie Metadaten sind. `open` zählt die laufenden
  eingehenden Aufrufe der Anwendung über alle Verbindungen; Protokoll-Methoden (`$…`), die
  Methoden des Knotens (`admin.…`, `node.…`, darunter die Lastabfrage selbst, offene
  `node.load.watch` und Holds), NOTIFY und eigene ausgehende Aufrufe zählen nicht (seit 0.105).
  **Merklich** für `node.load.watch`: Das erste Item kommt sofort und mit `hw`; danach prüft der
  Knoten jede Sekunde und sendet, wenn seit dem letzten Item 5 s vergangen sind und sich
  `cpu` oder `gpu` um mindestens 10 Prozentpunkte, `ram`, `net` oder `vram` um mindestens
  10 % des zuletzt gesendeten Werts, `open` um mindestens 10 % von `max` (mindestens 1)
  oder `max` überhaupt geändert hat, oder wenn ein Wert dazukommt oder wegfällt.
  **Punkte** sind Leistungsklassen und MÜSSEN Zweierpotenzen mal 25 sein (25, 50, 100,
  200, 400, …). Sie stammen aus der Konfiguration des Knotens oder aus einem kurzen
  Messlauf beim Start. Modellnamen und Seriennummern werden nie gemeldet. Ein Knoten
  KANN `hw` ganz oder teilweise weglassen; fehlende Angaben gelten als 100 Punkte, ohne
  GPU. `hw` gilt, solange die Verbindung besteht; eine neue Meldung ersetzt sie ganz.
  Felder, die ein Leser nicht kennt (aus einer späteren Version), überliest er. `node.load.*` darf nur ein zugelassener Peer aufrufen, der beim Anbieter das Recht für
  mindestens eine Anwendungsmethode hat; der Anbieter KANN das weiter einschränken.
  Genau (0.64): Der Knoten prüft `node.load.*` nicht allein über `right("node.load.get")`; erlaubt
  ist der Aufruf, wenn der Peer die Methode selbst aufrufen darf oder mindestens eine
  Anwendungsmethode des Knotens (ID ab 8, nicht `admin.*`, nicht `node.*`), geprüft mit
  leeren Argumenten; sonst `403`. Höchstens ein `node.load.watch` je Verbindung (9.2).
  Kosten: `hw` etwa 40–80 Byte einmal pro Verbindung; im Leerlauf 0 Byte, sonst ein
  kleines Item höchstens alle 5 s.
- **Datenschutz der Lastmeldungen** (0.62): Auslastung und Ausstattung eines Geräts,
  das einer Person gehört (z. B. ein Handy), sind über die Peer-ID personenbezogen
  (13.1). Deshalb meldet ein Knoten `node.load.*` nur, wenn er es ausdrücklich anbietet
  (Schlüssel `load` in `node.json`, Standard `false`, 11.4); sonst fehlen `node.load.get` und
  `node.load.watch` im Manifest und antworten mit `404` wie jede fehlende Methode. Server und Rechenknoten, die verteilt aufgerufen werden sollen,
  schalten es ein. Der Aufrufer DARF die Werte nur für die Auswahl verwenden: im
  Speicher höchstens so lange, wie sie gelten (30 s), nicht ins Audit-Log, nicht auf
  Platte, nicht weitergeben. Werkzeuge zeigen sie live und führen keinen Verlauf.
- **Bedarf einer Methode** (optional in `$describe`, 7.2):

  ```
  needs = {? "must":    requirement,   ; harte Grenze
            ? "should":  requirement,   ; weiche Grenze
            ? "important": [* resource]} ; was die Auswahl entscheidet; Standard ["cpu"]
  requirement = {? "cpu":  {? "cores": uint, ? "score": uint, ? "free": 0..100},
                 ? "ram":  uint,                                   ; frei in MB
                 ? "gpu":  {? "vram": uint, ? "score": uint, ? "api": [* tstr], ? "free": 0..100},
                 ? "net": {? "up": uint, ? "down": uint},          ; frei in KB/s
                 ? "groups": [+ name] / [+ [+ name]]}              ; nachgewiesene Gruppen (0.95)
  resource = "cpu" / "gpu" / "ram" / "net"
  ```

  Anbieter, die `must` nicht erfüllen, werden nie gewählt. Anbieter, die `should` nicht
  erfüllen, kommen nur dran, wenn kein anderer passt. Bei `"api"` genügt eine der
  genannten Schnittstellen. Ist ein Wert unbekannt (keine Meldung oder älter als 30 s),
  gilt eine Anforderung an eine Ausstattung (`cores`, `score`, `vram`, `api`, `net.down`;
  `net.down` wird mit dem Anschluss `hw.net.down` verglichen) als nicht erfüllt, eine an
  freie Werte (`free`, `ram`, `net.up`) als erfüllt. Eine Anforderung an die GPU verlangt
  einen Beleg, dass es eine gibt (`hw.gpu` nicht leer oder ein frisches `load.gpu`).
  **Spätere Erweiterungen** (0.63): Schlüssel in einer Anforderung, die ein Leser nicht
  kennt, gelten unter `must` als nicht erfüllt (der Anbieter wird nicht gewählt; sicher,
  wenn der Schlüssel eine Datenschutz-Regel ist) und werden unter `should` übersprungen;
  unbekannte Ressourcen in `important` werden übersprungen, unbekannte Schlüssel auf
  oberster Ebene überlesen. Ein falscher Typ bei einem bekannten Schlüssel bleibt ein
  Fehler. So lassen sich z. B. Gruppen als Bedarf ohne neue Protokollversion ergänzen. Die Anwendung KANN den
  Bedarf beim Aufruf überschreiben (z. B. `call("image.render", args, {important: ["gpu"]})`).
  Die Form aus 0.8, `{? "cpu": 0..100, ? "ram": MB, ? "net": KB/s}`, bleibt gültig und
  bedeutet dasselbe wie `{"should": {"cpu": {"free": …}, "ram": …, "net": {"up": …}}}`.

  Beispiele je nach Art des Peers:

  | Peer-Art | Beispiel-Methode | `needs` |
  |---|---|---|
  | Grafik / KI | `image.render` | `{"must": {"gpu": {"vram": 8192, "api": ["cuda", "vulkan"]}}, "important": ["gpu"]}` |
  | Rechnen | `video.encode` | `{"should": {"cpu": {"cores": 8}}, "important": ["cpu"]}` |
  | Speicher / Cache | `cache.find` | `{"must": {"ram": 16384}, "important": ["ram"]}` |
  | Netz / Dateien | `file.upload` | `{"should": {"net": {"up": 10000}}, "important": ["net"]}` |
  | Alles zusammen | `simulation.start` | `{"must": {"gpu": {"vram": 4096}, "ram": 32768}, "important": ["gpu", "cpu", "ram"]}` |
  | Klein und schnell | `status` | kein `needs` |

- **Gruppen und Zonen** (0.95, PLANUNG 4e.6): Ein verteilter Aufruf KANN nur an Anbieter
  gehen, die eine Gruppe nachweisen, z. B. damit Personendaten nur in `zone:ch` oder
  `zone:eu` verarbeitet werden.
  - **Zone = Gruppe**: Eine Zone ist eine gewöhnliche Gruppe (8.3, 8.4); `zone:` vor dem
    Namen ist nur eine Empfehlung, damit Menschen und die App Zonen erkennen. Geprüft
    wird der ganze Name, Byte für Byte, ohne Rangordnung: `zone:eu` umfasst weder
    `zone:de` noch `zone:ch`; ein Knoten, der für mehrere Zonen zählt, bekommt jede als
    eigene Gruppe. Empfohlen: Ort mit Ländercode nach ISO 3166-1 klein (`zone:ch`,
    `zone:de`; Landesteile nach ISO 3166-2, `zone:de-by`), Rechtsraum (`zone:eu`, nach
    Bedarf z. B. `zone:eu-ok` für „Daten dürfen nach der DSGVO dorthin“; was darunter
    fällt, entscheidet der Root beim Ausstellen), Organisation mit `org:` (`org:klinik-nord`),
    andere Rollen ohne Vorsatz (`rechenfarm`). `:` trennt nur Art und Wert; anders als
    `.` bei Methoden bildet es keine Präfixe. Keine Namen von Personen (8.3).
  - **Form**: `groups` unter `must` und `should`. Eine Liste von Namen heißt „mindestens
    eine davon“ (`["zone:ch", "zone:eu"]`); eine Liste von Listen heißt „aus jeder inneren
    Liste eine“ (`[["org:klinik-nord", "org:klinik-sued"], ["zone:de"]]`). Höchstens 8
    innere Listen, je 1–16 Namen, zusammen höchstens 16, Namen wie in 8.3; doppelte Namen
    in einer inneren Liste werden übergangen. Leer, leere innere Liste, gemischt, tiefer
    geschachtelt, zu viele, kein Text oder ein ungültiger Name: Fehler `format` an
    `needs.must.groups` bzw. `needs.should.groups`.
  - **Nachweis**: Gruppen eines Anbieters zählen **nur aus Tokens**, die er als Holder
    vorlegt (HELLO bzw. HELLO_R und `$present`, 8.7) und die beim Aufrufer alle Prüfungen
    beim Vorlegen bestehen: Signatur eines Roots, dem der **Aufrufer** vertraut, Widerruf,
    im Profil `pq` das Siegel, `holder` = per Noise authentifizierte Peer-ID des
    Anbieters. Es zählen nur `group`-Facts mit genau einem `string`-Term im
    Authority-Block, gelesen ohne Auswertung aus dem Protobuf wie `holder`; ein Name, der
    8.3 verletzt, zählt nicht. Ein Token belegt seine Gruppen nur, wenn seine Checks jetzt
    erfüllt sind: Der Aufrufer wertet es mit den Facts `peer(Anbieter)`, `node(eigene
    ID)`, `time(jetzt)` aus, ohne `method`, `kind`, `arg` und ohne `access.datalog`, mit
    der Policy `allow if peer($p), holder($p);` und den Grenzen aus 9.2. Ein abgelaufenes
    oder auf Methoden eingeschränktes Token belegt also nichts. Das Ergebnis je Anbieter
    ist die Vereinigung über seine Tokens, sortiert. Nie zählen Angaben des Anbieters
    (`$describe`, `hw`, `load`, `node.json`, Record), lokale Gruppenrechte und Tokens,
    die der Aufrufer selbst hält.
  - **Zwischenspeicher**: Die Gruppen je Peer KANN der Aufrufer bis zu 60 s halten, aber nicht
    länger, als das nächste Token des Peers noch gilt (8.5); ein
    neues Token des Peers leert seinen Eintrag, ein neuer Widerruf alle, mit der letzten
    Verbindung des Peers fällt er weg. Eine Auswertung, die eine Laufgrenze erreicht,
    belegt nichts und wird nicht gespeichert.
  - **Welche Roots**: Standard sind alle Roots, denen der Authorizer des Aufrufers
    vertraut (8.1). `trustGroupsFrom` in `node.json` (11.4) und als Option des Verteilers
    (Go `TrustGroupsFrom`, Rust `trust_groups_from`) schränkt sie ein; die Option kann die
    Liste aus `node.json` nur weiter einschränken (Schnittmenge). Leer heißt: kein Root
    bestätigt Gruppen. Vertraut der Aufrufer mehreren Roots ohne Einschränkung, weisen
    Werkzeuge darauf hin, denn jeder davon kann Gruppen vergeben; Roots mit Bereich (8.12)
    zählen dafür nicht. Von einem Root mit Bereich zählen nur die Gruppen seines Bereichs.
  - **Verbindungen brauchen einen Authorizer**: Nur eine Verbindung mit `access` holt und
    prüft die Tokens der Gegenseite; ein Client ohne Knoten gibt `connect`/`dial` einen
    `access` mit den gewünschten Roots. Der Verteiler nimmt ihn aus der Verbindung und
    wartet bei einer neuen Verbindung, bis die Tokens aus dem HELLO der Gegenseite geladen
    oder gescheitert sind (`helloTokens`, Go `HelloTokens`, Rust `hello_tokens_loaded`;
    höchstens 1 s wie beim ersten Lastbericht). Ohne Nachweis (kein Token, kein `access`,
    nicht gültig) ist `groups` nicht erfüllt, unter `must` wie unter `should`; anders als
    bei freien Werten gilt hier nie „unbekannt = erfüllt“. `Candidate` hat `groups` (fehlt
    = nicht prüfbar).
  - **Vorgabe der Anwendung**: Die Option `must` des Verteilers (Go `Must`, Rust `must`)
    gilt für jeden seiner Aufrufe zusätzlich zum Bedarf; bei `groups` gelten die inneren
    Listen beider zusammen. Weder `needs` je Aufruf noch `$describe` ersetzen sie. Weil
    `needs` aus `$describe` vom Anbieter selbst kommt, gelten `groups` von dort nur als
    Ergänzung: **Eine Datenschutz-Regel MUSS der Aufrufer setzen**, als Vorgabe oder in
    `needs` des Aufrufs, z. B. `createBalancer({ conns, must: { groups: ["zone:ch",
    "zone:eu"] } })`.
  - **Kein Rückfall**: Erfüllt kein Anbieter `must.groups`, endet der Aufruf mit `503`,
    auch nach Pausen, `429` oder Wiederholungen. Wer einen Rückfall will, schreibt die
    Gruppe unter `should`: `{"must": {"groups": ["zone:eu-ok"]}, "should": {"groups":
    ["zone:ch"]}}` heißt „nur wo die DSGVO es erlaubt, am liebsten in der Schweiz“.
  - **Ältere Versionen**: Aufrufer vor 0.95 wählen bei `groups` unter `must` keinen
    Anbieter (unbekannter Schlüssel), unter `should` übergehen sie es. Ein Anbieter braucht
    nur ein Token in `held/`; mit mehr als 8 eigenen Tokens gehört es unter die ersten 8
    (9.2).

- **Auswahl (Standard)**:
  1. **Filtern** nach `must` (mit der Vorgabe des Verteilers) und nach dem Zustand
     (pausiert oder nach `429` gemieden, siehe Ausfälle). Bleibt kein Anbieter übrig,
     endet der Aufruf lokal mit `503`. In der Rangfolge bekommen ausgelassene Anbieter den
     Grund `groups`, wenn sie `must.groups` verfehlen (vor `must` geprüft), sonst `must`. Die übrigen
     kommen in **Stufen**: 0 erfüllt `should`, 1 verfehlt `should`, 2 ist an seiner Grenze
     (`open ≥ max` laut Meldung). Gewählt wird nur aus der besten belegten Stufe.
  2. **Bewerten** mit der **erwarteten Wartezeit**:

     ```
     cost = RTT + d × (open + 1)                            ; kleiner ist besser
     d    = 50 ms / min(8; max(0,05; f))                    ; geschätzte Dauer eines Aufrufs
     f    = min über r in "important" von power(r)          ; der Engpass entscheidet
     power("cpu") = cpu/100 × cpu.score/100
     power("gpu") = gpu/100 × gpu.score/100                 ; beste passende GPU, ohne: 0
     power("ram") = min(1; ram / needs.ram)                 ; ohne Bedarf: ram / 8192
     power("net") = min(1; net / needs.net.up)              ; ohne Bedarf: net / 10240
     ```

     Ohne `"important"` gilt `["cpu"]`; mit 100 Punkten ist das die Formel aus 0.8.
     Ist `load` unbekannt, gilt `power("ram") = power("net") = 0,5`. Der Bedarf an RAM
     bzw. `net.up` ist der größere aus `must` und `should`.
     `open` zählt der Aufrufer selbst mit (eigene offene Aufrufe beim Anbieter) und
     nimmt den größeren Wert aus eigener Zählung und Meldung, weil gemeldete Werte immer
     etwas veraltet sind. Meldungen, die älter als 30 s sind, gelten als unbekannt (dann
     `cpu = 50`, `gpu = 50`, 100 Punkte). Für Streams mit viel Daten (kind 1–3) bevorzugt
     der Aufrufer zusätzlich den Anbieter, mit dem er zuletzt den höchsten Durchsatz
     gemessen hat.
  3. **Messen statt glauben**: Der Aufrufer SOLL pro (Anbieter, Methode) die tatsächliche
     Dauer bis `DONE` als gleitenden Mittelwert führen (der erste Wert ist der Start,
     danach `neu = alt + 0,2 × (Messung − alt)`). Ab 5 Messungen ersetzt sie `d`.
     Ein Anbieter, der zu viel Leistung meldet, wird so nach wenigen Aufrufen richtig
     eingestuft; die Obergrenze 8 für `f` begrenzt den Vorteil bis dahin.
  4. **Zwei zufällig ziehen**, gewichtet nach `max(0,05; f)`, und den mit dem kleineren
     `cost` nehmen. Der Zufall verhindert, dass alle Aufrufer gleichzeitig denselben
     „besten“ Anbieter überrennen. Genau (damit Implementierungen sich mit Vektoren prüfen
     lassen): die Anbieter der besten Stufe nach Peer-ID-Bytes sortieren; die erste
     Zufallszahl u₁ ∈ [0, 1) zieht den ersten, u₂ unter den übrigen den zweiten (der
     Anbieter, bei dem die laufende Summe der Gewichte u × Gesamtgewicht übersteigt); bei
     gleichem `cost` gewinnt der erste. Ist nur einer da, wird er genommen.

  Die Formel ist eine Empfehlung; die Wahl findet nur beim Aufrufer statt und muss nicht
  in allen Implementierungen gleich sein. Die Bibliotheken in TS, Go und Rust rechnen
  gleich und werden mit `vectors/balance.json` geprüft (Auswahl, Lesen, Ausfälle,
  Wiederholen, Mittelwert).
- **Andere Verfahren** (wählbar): **reihum** über die beste Stufe, nach Peer-ID sortiert,
  gewichtet nach Konfiguration, und **fest nach Schlüssel** (Rendezvous-Hashing über
  einen Wert, den die Anwendung angibt: gewählt wird der Anbieter mit dem größten
  BLAKE2s-256(Schlüssel als UTF-8 ‖ Peer-ID); derselbe Schlüssel landet beim selben
  Anbieter, und fällt einer weg, wechseln nur seine Schlüssel).
- **Ausfälle**: Nach 3 Fehlern hintereinander (Verbindungsfehler, `500`, `502`, `503`,
  Timeout) wird ein Anbieter 30 s pausiert und danach mit einem einzelnen Aufruf
  getestet; scheitert dieser, wieder 30 s, gelingt er, zählt der Anbieter wieder normal.
  Während des Testaufrufs gilt er weiter als pausiert. Nach `429` wird er 5 s gemieden.
  `421` (6.4) sagt nichts über den Anbieter, nur über die Verbindung: Es zählt weder als Fehler
  noch als Erfolg (seit 0.111). Endet der Testaufruf ohne Aussage über den Anbieter (`421`,
  Abbruch durch den Aufrufer, `notify` ohne Antwort), ist der nächste Aufruf der Testaufruf.
  Jeder andere Ausgang setzt die Zählung der Fehler zurück.
- **Wiederholen bei einem anderen Anbieter**: wenn der Aufruf sicher nicht ausgeführt
  wurde (keine Verbindung, `421`, `429`, `404`), sonst nur bei `"idempotent": true`.
  Höchstens 2 Wiederholungen innerhalb der Frist des Aufrufs. Ein Stream wird nur
  wiederholt, solange noch kein `ITEM` angekommen ist. Genau (0.65): `source` wartet auf
  das erste Item oder das Ende, damit eine sofortige Ablehnung woanders laufen kann;
  `sink` hält das erste Item zurück, bis es gesendet ist, und wiederholt nur davor;
  `duplex` nur, wenn das Öffnen scheitert.
- Der Aufrufer braucht ein Token, das bei allen Anbietern gilt.
- **Gilt für alle Arten von Aufrufen** (kind 0–4):
  - **Methoden ohne Stream** (kind 0): Jeder Aufruf wird neu verteilt.
  - **Streams** (kind 1–3): Der Anbieter wird beim `CALL` gewählt, und der ganze Aufruf
    bleibt bei ihm, denn ein laufender Stream hat Zustand beim Anbieter. Offene Streams
    zählen bei der Auswahl als offene Aufrufe; so landen neue Streams bei den weniger
    belasteten Anbietern. Bricht ein Stream ab, wird er nur wiederholt, wenn noch kein
    `ITEM` geflossen ist (sonst wüsste der Anbieter nicht, wo weitermachen) und die
    Regeln oben es erlauben. Weitermachen an anderer Stelle ist Sache der Anwendung,
    z. B. mit einer Position als Argument.
  - **`notify`** (kind 4): wird an einen gewählten Anbieter gesendet; weil es keine
    Antwort gibt, wird nichts wiederholt.

### 12.6 Port-Weiterleitung (seit 0.153)

Programme, die Alligator nicht kennen (SSH, eine Datenbank, ein Webserver im Heimnetz), erreicht man über
eine Alligator-Verbindung: verschlüsselt, auch durch NAT und über ein Relay, und nur mit dem Recht dazu. Der
Knoten beim Ziel nennt in `node.json` unter `forward` benannte Ziele (11.4), z. B.
`"forward": {"ssh": "127.0.0.1:22"}`. Ohne Eintrag fehlt die Methode (`404`), und nichts ist offen.

| Methode | kind | Argumente | Items bzw. Ergebnis |
|---|---|---|---|
| `node.forward.open` (Standard-ID 93) | 3 | `[name: tstr]` | Items in beide Richtungen: `bstr` mit den Bytes der TCP-Verbindung; Ergebnis `null` |

```
Programm         Aufrufer                              Knoten                 Ziel "ssh" (127.0.0.1:22)
│── TCP ───────────▶│                                     │                       │
│                   │── CALL node.forward.open ["ssh"] ──▶│── TCP ───────────────▶│
│── Bytes ─────────▶│── ITEM bstr ───────────────────────▶│── Bytes ─────────────▶│
│◀───────── Bytes ──│◀─────────────────────── ITEM bstr ──│◀───────────── Bytes ──│
```

- **Eine TCP-Verbindung ist ein Aufruf.** Der Knoten öffnet dafür eine neue Verbindung zum Ziel. Der Aufrufer
  DARF Bytes senden, bevor sie steht; sie warten dann beim Knoten (6.3).
- **Nur Namen**: Der Aufrufer nennt einen Namen, nie eine Adresse; sonst käme er in das ganze Netz hinter dem
  Knoten. Bei einem unbekannten Namen kommt `ERROR 404` `no such target`. Ein DNS-Name im Ziel wird bei jedem
  Aufruf neu aufgelöst.
- **Recht**: wie bei jeder Methode (8.5), z. B. `right("node.forward.open")`, das für alle Ziele des Knotens gilt.
  Ein Token SOLL das Ziel nennen: `check if method("node.forward.open"), arg(0, "ssh")`. Ein Recht mit einem
  Präfix, das darauf passt, umfasst auch die Weiterleitung.
- **Solange sie läuft**, MUSS der Knoten das Recht weiter prüfen, mit derselben Entscheidung wie beim Aufruf
  (8.5): spätestens 2 s nach einer Änderung an Roots, Bereichen, lokalen Gruppenrechten oder Widerrufen, sonst
  mindestens alle 10 s. Fehlt es, endet die Weiterleitung mit `ERROR 403` und einem Eintrag `forbidden` im
  Audit-Log, und der Knoten schließt die Verbindung zum Ziel. Eine zu lange geprüfte Entscheidung (8.5) lässt sie
  weiterlaufen, aber höchstens zweimal in Folge, wie bei jedem Stream (8.8, seit 0.205). Ein abgelaufenes Token wirkt so
  höchstens 10 s länger, ein widerrufenes 2 s, sobald der Knoten den Widerruf kennt (8.8), und beides höchstens 4 s mehr,
  wenn die Prüfung zu lange dauert.
- **Bytes**: Items sind höchstens 16 KiB groß; etwas anderes als `bstr` gibt `ERROR 400` (7.2). Ein **leeres `bstr`
  beendet eine Richtung** (wie FIN bei TCP, 12.3), ebenso das Ende der Eingabe (`DONE`, 6.2). Sind beide
  Richtungen zu Ende, ist das Ergebnis `null`. Der Knoten liest vom Ziel nur, was er senden darf (6.3), und
  nimmt vom Aufrufer nur, was das Ziel annimmt.
- **Fehler**: Ist das Ziel nicht erreichbar, endet der Aufruf mit `ERROR 503` `target not reachable`; bricht die
  Verbindung zum Ziel ab, mit `ERROR 503` `target connection lost`. Bricht der Aufrufer ab oder endet die
  Alligator-Verbindung, schließt der Knoten die Verbindung zum Ziel hart. Der Aufrufer MUSS seinem Programm ein
  Ende mit Fehler als Abbruch zeigen (RST) und nicht als normales Ende: Sonst hielte es unvollständige Daten für
  vollständig.
- **Keine Leerlauf-Frist**, solange beide Richtungen offen sind: Eine SSH-Sitzung darf stundenlang still sein. Der
  Knoten SOLL zum Ziel TCP-Keepalives senden; ist der Aufrufer weg, endet seine Verbindung (4). Die übrigen
  Grenzen stehen in 9.2.
- **Das Ziel sieht nur den Knoten**, oft als `127.0.0.1`, und nicht, wer aufruft. Manche Programme verlangen von dort
  kein Passwort; dann schützt nur das Token. Das Recht ersetzt den Login des Ziels nicht, und Werkzeuge SOLLEN
  beim Prüfen von `node.json` darauf hinweisen. Wer wann eine Weiterleitung geöffnet hat, steht nur mit
  `log.access` im Audit-Log (9.3), ohne den Namen des Ziels.
- **Beim Aufrufer** kann jedes Programm auf dessen Rechner einen Port benutzen, der dort lauscht. Ein Werkzeug
  lauscht darum nur auf `127.0.0.1` bzw. `::1`, eine andere Adresse nur ausdrücklich und mit Warnung. Ohne Port
  geht es über die Standardeingabe und -ausgabe (`ProxyCommand` bei SSH).
- Nur TCP.

## 13. Datenschutz

„Konform“ mit der DSGVO bzw. dem Schweizer DSG ist nicht ein Protokoll, sondern der
**Betrieb** eines Netzes: Wer es betreibt, ist Verantwortlicher und regelt Zweck,
Rechtsgrundlage und die Information der Betroffenen. Alligator v2 ist so gebaut, dass es
dabei hilft: Datenschutz durch Technik und datenschutzfreundliche Voreinstellungen
(Art. 25 DSGVO, Art. 7 DSG), Sicherheit der Verarbeitung (Art. 32 DSGVO, Art. 8 DSG),
und Werkzeuge für Auskunft, Löschung und Meldungen. Dieser Abschnitt ist eine
technische Einordnung, keine Rechtsberatung.

### 13.1 Personendaten im Protokoll

| Daten | Personenbezug | Wo |
|---|---|---|
| Peer-ID | pseudonym; personenbezogen, sobald ein Gerät einer Person zugeordnet ist | Handshake, Tokens, Logs, Records |
| IP-Adressen | personenbezogen | Verbindungen, Adress-Records, Logs, `node.nat.observed`, `admin.peers` |
| Tokens | Peer-ID mit Gruppen und Rechten | Token-Cache, `$token` |
| Audit-Log | wer wann abgewiesen wurde und bei welcher Methode, ungültige Tokens, Fehler der Verbindung und Einlösungen von Einladungen; gelungene Verbindungen und Aufrufe stehen nicht darin. Peer-ID als Pseudonym, bei Verbindungen die IP-Adresse | jeder Knoten, `audit/` (9.3, 11.4) |
| Audit-Log: Zugriffe (seit 0.147) | wer sich wann verbunden und wer wann welche Methode aufgerufen hat, ohne Argumente und Ergebnisse. Peer-ID als Pseudonym, bei Verbindungen die IP-Adresse | nur Knoten mit `log.access`, `audit/access/` (9.3, 11.4) |
| Widerrufe | indirekt einem Holder zuordenbar | alle Knoten (8.8) |
| Adress-Records | Peer-ID, IP-Adressen, Zeitpunkte | Cache, `$lookup`, pkarr |
| Einlösungen von Einladungen (seit 0.84) | Peer-ID, Notiz, Zeit | `invites/<id>` (2, 11.4) |
| Eigene Geräte (seit 0.94) | Peer-ID und Root-ID der Geräte des Betreibers, ob verloren; dazu wartende Meldungen, auch an Kontakte und über sie | `invites/devices` (2, 11.4) |
| Herkunft eigener Tokens (seit 0.86) | Peer-ID des einladenden Knotens und seiner Geräte, Zeit | `held/<token-ref>.from` (11.4) |
| Ausschlüsse aus dem Netz (seit 0.155) | wer aus dem Netz ausgeschlossen oder wieder zugelassen ist, nur als Hash der Peer-ID oder des Einladungs-Roots, mit Zeit; dazu Peer-ID oder Root-ID dessen, der erneuert hat, und über wen die Erneuerung kam, auch nur als Hash. Zu weggefallenen Erneuerungen nur, wer auf wessen Wort hin ausgeschlossen ist, beides als Hash. Wer die Peer-IDs kennt, kann die Hashes zuordnen | `renewals.key` (2.6), bei jedem Knoten des Netzes |
| Wer ausgeschlossen wird (seit 0.156) | Peer-ID, Zeit, ob schon geschehen | `renewals.todo` (2.6), nur bei dem Knoten, der ausschließt |
| Einstellungen | Peer-IDs, Namen und Tickets mit Adressen, die der Betreiber einträgt | `node.json`: `peers`, `connect.keep`, `relay.use`, `dht.bootstrap`, `roots`, `trustGroupsFrom` (11.4) |
| Gescheiterte Verbindungen | Peer-ID, versuchte Adressen, Zahl der Fehlschläge; seit 0.167 auch, bis wann bei diesem Peer TCP vor QUIC beginnt | Verbindungsmanager, nur im Arbeitsspeicher (12.1, 12.4) |
| Zähler für Grenzen (seit 0.132 genannt) | IP-Adresse (IPv6 als /64) und Zeitpunkte: wer sich verbindet, statische Schlüssel abruft, die DHT fragt, als Gast über das Relay will oder bei `$invite` einen falschen Code schickt (über ein Relay dessen Peer-ID), und wohin der Knoten selbst wählt (auch DNS-Name). Mit Peer-ID, IP-Adresse und Port: wer `node.nat.dialback` oder `node.nat.punch` aufruft. Nur mit Peer-ID: wessen Aufrufe zu lange geprüft wurden (8.5, seit 0.150) | jeder Knoten, nur im Arbeitsspeicher (9.2) |
| DHT: Kontakte (seit 0.128) | Peer-ID, IP-Adresse und Port der Server, die der Knoten kennt; jeder Teilnehmer des Netzes erfährt sie. Seit 0.136 auch, wer davon den eigenen Eintrag genommen hat | Tabelle, `dht.cache`, Arbeitsspeicher (2.2, 2.4) |
| DHT: Einträge für andere (seit 0.128) | Adress-Records, verschlüsselt und unter täglich wechselnden Schlüsseln; lesbar nur, wer `appKey` und Peer-ID kennt. Dazu die IP-Adresse, von der ein Eintrag kam, für die Grenzen je Adresse | Speicher der Server (2.1, 2.2) |
| DHT: Anfragen (seit 0.128) | IP-Adresse des Fragenden und verdecktes Ziel; ein Server nennt dazu seine Peer-ID, ein Client nicht | jeder gefragte Server, ohne Protokoll (2.3) |
| DHT: Prüfungen mit `verify` (seit 0.129) | geprüfte Peers: Peer-ID, Tokens, Ende; gescheiterte Prüfungen: Peer-ID und Adresse, dazu je IP-Adresse (IPv6 als /64) Zahl und Zeit | nur im Arbeitsspeicher (2.3) |
| Mainline-DHT (seit 0.142) | IP-Adresse des Knotens, Ziel jeder Anfrage; im Eintrag die eigenen Adressen, verschlüsselt und unter täglich wechselnden Schlüsseln, lesbar nur, wer `appKey` und Peer-ID kennt | jeder gefragte Knoten, **fremd und weltweit** (2.5) |
| Mainline-DHT: Kontakte (seit 0.142) | IP-Adressen und Ports fremder Knoten mit ihrer zufälligen ID; keine Peer-IDs | Tabelle und `mainline.cache` (2.5, 11.4) |
| Relay | wer mit wem wann verbunden ist | Relay (12.3) |
| Lastmeldungen | Auslastung und Ausstattung eines Geräts (grobe Klassen, keine Modellnamen) | `node.load.*` (12.5) |
| Sprache bei `$describe` (seit 0.146) | Sprache des Menschen, der die Methoden ansieht, z. B. `de-CH` | nur beim gefragten Knoten, der sie nicht speichert (7.2) |
| Inhalte der Aufrufe | beliebig, Sache der Anwendung | unterwegs immer verschlüsselt |

### 13.2 Voreinstellungen

Ein Knoten MUSS mit diesen Werten starten; Abweichungen MÜSSEN ausdrücklich
konfiguriert werden:

- geschlossener Modus (8.10), Metadaten-Stufe 1 (5.3), Profil `pq`;
- **pkarr aus** und **eigene DHT aus** (2, 2.1): Der Knoten legt seinen Record von selbst
  weder bei einem Relay noch in einer DHT ab;
- **Mainline-DHT aus** (2.5, seit 0.142): Ohne `mainline` geht dafür kein UDP-Paket und keine DNS-Frage hinaus. Befehl
  und App sagen, solange sie an ist, dass Fremde weltweit die IP des Knotens sehen, und warnen bei kurzem `appKey`;
- **mDNS aus** (seit 0.100): weder antworten noch fragen, bis `mdns` es einschaltet (11.4);
  eine Frage verrät im LAN, nach wem gesucht wird, eine Antwort, dass der Knoten da ist;
- **Relays nur aus einer konfigurierten Liste** (12.3), kein automatisch gefundenes
  Relay;
- Lastmeldungen aus; eingeschaltet nur an berechtigte Peers (12.5);
- Gruppen der Anbieter (12.5) nur live: kein Log, keine Platte, nicht weitergeben, wie
  Lastmeldungen. Ein Gruppenname beschreibt eine Rolle oder einen Ort, nicht eine Person,
  ist an einer Peer-ID aber ein Metadatum. Seine Tokens, also auch die Zone, zeigt ein Knoten nur, wen er
  selbst anruft und wer bei ihm zugelassen ist (8.7, seit 0.175); vorher las sie jeder, der den `appKey` kennt.
  Eigene, schmale Zonen-Tokens (8.4) verraten auch diesen nur die Zone. Ein Gateway, das weiterreicht,
  muss eine Zone selbst einhalten; ein Root gibt ihm das Zonen-Token nur dann;
- pseudonyme Logs (13.3), **Zugriffe nicht darin** (`log.access` aus, 9.3, seit 0.147): Wer wann was aufgerufen hat, schreibt
  ein Knoten nur auf ausdrücklichen Wunsch auf;
- `$describe` ohne Sprache, außer ein Mensch sieht die Methoden an (7.2, seit 0.146);
- die Admin-API (11.1) nur für Tokens, die ihre Methoden nennen; `admin.peers` zeigt
  Peer-IDs und IP-Adressen, nicht pseudonym.

### 13.3 Speicherfristen und pseudonyme Logs

| Gespeichert | Frist |
|---|---|
| Audit-Log | 30 Tage; IP-Adressen darin nach 7 Tagen gekürzt (IPv4 auf /24, IPv6 auf /48). Einstellbar mit `log` in `node.json` (11.4, seit 0.147) |
| Audit-Log: Zugriffe (seit 0.147) | wie das Audit-Log |
| Token-Cache | bis zum Ablauf des Tokens |
| Adress-Records | bis zu ihrem Ablauf (2) |
| Einlösungen von Einladungen | bis zum Ablauf ihres Tokens oder bis zum Widerruf (11.4) |
| Eigene Geräte | ohne Frist, auch nach dem Verlust eines Geräts (2) |
| Wartende Meldungen | bis sie zugestellt oder endgültig abgelehnt sind (2) |
| Herkunft eigener Tokens | so lange wie das Token in `held/` |
| Ausschlüsse aus dem Netz (seit 0.155) | 365 Tage nach dem Ausschluss kommen sie in keine neue Erneuerung mehr; mit der nächsten danach gehen sie weg (2.6) |
| Wer ausgeschlossen wird (seit 0.156) | bis 365 Tage nach dem Ausschluss, wartend bis dahin |
| Einstellungen in `node.json` | bis der Betreiber sie ändert |
| Gescheiterte Verbindungen | bis zur nächsten gelungenen Verbindung oder zum Neustart; dass TCP vor QUIC beginnt (seit 0.167), 30 min; nur im Arbeitsspeicher |
| Zähler für Grenzen (9.2, seit 0.132) | solange sie etwas begrenzen, danach höchstens 1 min; nur im Arbeitsspeicher. Begrenzt wird 1 s bei neuen Handshakes, Anfragen an die DHT (2.3) und zu lange geprüften Aufrufen eines Peers (seit 0.150; dauern die Prüfungen lange, viermal so lange wie sie, 9.2); 1 min bei `store` in der DHT und Versuchen von Gästen am Relay (12.3); 1 min ab dem letzten gezählten Versuch bei Abrufen statischer Schlüssel, eigenen Verbindungsversuchen (auch für Prüfungen der DHT, 2.3), `node.nat.dialback` und `node.nat.punch`; 10 min ab dem ersten falschen Code bei `$invite`. Die Kandidaten aus `node.nat.punch` gelten 10 s (12.4) |
| DHT: Kontakte | `dht.cache` 7 Tage nach der letzten Antwort; in der Tabelle, solange sie antworten (2.2, 2.4); wer den eigenen Eintrag genommen hat, bis zum nächsten Veröffentlichen, höchstens 25 h |
| DHT: Einträge für andere | bis zu ihrem Ablauf, normal 1 h, höchstens 26 h; nur im Arbeitsspeicher (2.2) |
| DHT: Anfragen | keine Protokolle; Zähler je IP-Adresse wie „Zähler für Grenzen“ (2.3) |
| DHT: geprüfte Peers mit `verify` (seit 0.129) | Peer-ID und Tokens höchstens 24 h, gescheiterte Prüfungen (Peer-ID, Adresse) bis zur nächsten gelungenen, höchstens 10 000; ihre Zahl je IP-Adresse bis 1 h nach der letzten (seit 0.131); nur im Arbeitsspeicher (2.3) |
| Mainline-DHT (seit 0.142) | Kontakte: `mainline.cache` 7 Tage nach der letzten Antwort, in der Tabelle, solange sie antworten. Den eigenen Eintrag halten fremde Knoten etwa 2 h nach dem letzten Veröffentlichen; zurückholen lässt er sich nicht (2.5) |
| Cache statischer ML-KEM-Schlüssel | 90 Tage nach der letzten Verbindung |
| Widerrufe | bis zum Feld `until` des Eintrags (8.8) |
| Wen der Knoten nach Widerrufen gefragt hat (seit 0.208) | höchstens zwei Intervalle (30 min); nur im Arbeitsspeicher |
| Relay | keine Verbindungsprotokolle; wer zu wem, solange die Verbindung offen ist, und die Versuche je Peer-ID (bei Gästen je IP-Adresse) wie „Zähler für Grenzen“, höchstens 2 min; nur im Arbeitsspeicher |
| Lastmeldungen | werden nicht gespeichert |
| Manifeste | ohne Frist (keine Personendaten) |

- **Pseudonyme Logs**: Peer-IDs stehen im Log nicht im Klartext, sondern als
  `BLAKE2s-128(key = log-key, peer-id)`: BLAKE2s mit Schlüsselparameter (RFC 7693),
  16 Byte Ausgabe, über die binäre Peer-ID (`vectors/audit.json`). Der `log-key` ist ein
  Zufallswert (32 Byte), der nur auf dem Knoten liegt und alle 30 Tage wechselt, auch bei einer anderen
  Frist; ein alter Schlüssel wird gelöscht, wenn sein Nachfolger älter als `keepDays` ist (Standard 30 Tage; dann sind
  die Logs seines Zeitraums weg). Wer eine bestimmte Peer-ID sucht (Auskunft,
  Untersuchung), berechnet ihren Hash mit den vorhandenen Schlüsseln.
- **IP-Adressen** im Log: IPv4 mit Punkten, IPv6 nach RFC 5952 (klein, ohne führende
  Nullen, die längste Folge von mindestens zwei Nullgruppen als `::`), IPv4 in IPv6
  (`::ffff:a.b.c.d`) als IPv4, ohne Zone. Gekürzt: `a.b.c.0/24` bzw. die ersten drei
  Gruppen mit `::/48` (z. B. `2001:db8:1::/48`).
- Fristen gelten ab der Zeit des Eintrags: gekürzt, wenn er älter als `ipDays` ist (Standard 7 Tage, bei 0 schon beim
  Schreiben), gelöscht, wenn er älter als `keepDays` ist (Standard 30 Tage). Eine Tagesdatei (11.4) wird gelöscht, wenn
  ihr ganzer Tag älter als `keepDays` ist.
- Eine Implementierung MUSS die Fristen selbst durchsetzen (Löschen beim Start und
  mindestens täglich, auch wenn nichts Neues geschrieben wird; die Bibliotheken prüfen
  stündlich, ob das letzte Aufräumen 24 h her ist). Ein Betreiber KANN sie mit `log` (11.4) verkürzen,
  Verlängerungen MÜSSEN ausdrücklich konfiguriert werden: Für mehr als 30 Tage braucht er einen Grund, etwa eine
  Vorschrift. Eine neue Frist gilt ab dem nächsten Start: Eine kürzere löscht dann, was älter ist, eine längere bringt
  nichts zurück, weder gelöschte Einträge noch gekürzte Adressen.
- **Zähler für Grenzen** (seit 0.132): Ein laufender Knoten MUSS mindestens einmal pro Minute die
  Einträge entfernen, die nichts mehr begrenzen, auch wenn sich niemand mehr meldet. An den Grenzen
  ändert das nichts: Wer gerade gebremst ist, bleibt es.

### 13.4 Auskunft und Löschung

Die Admin-API (11.1) hat dafür drei Methoden:

| Methode | kind | Argumente | Ergebnis |
|---|---|---|---|
| `admin.privacy.export` | 0 | `[peer-id]` | `privacy-export` (Anhang C): alles, was der Knoten zu dieser Peer-ID speichert |
| `admin.privacy.log` | 2 | `[peer-id]` | alle Einträge im Audit-Log zu dieser Peer-ID, für den Fall, dass sie nicht in eine Antwort passen (seit 0.147) |
| `admin.privacy.delete` | 0 | `[peer-id]` | `privacy-delete` (Anhang C): was gelöscht wurde, und wie viel bis zum Ende der Frist oder in den Einstellungen des Betreibers bleibt |

- **Umfang**: Tokens mit der Peer-ID als `holder` (aufsteigend nach token-ref), Einträge
  im Audit-Log, offene Verbindungen (`peer-info`) und der statische ML-KEM-Schlüssel,
  soweit der Knoten sie hat; seit 0.84 die Einlösungen von Einladungen (`invites/`, 2:
  `id`, Notiz, Zeit, Ablauf); seit 0.128 mit `dht` der Kontakt in Tabelle und
  `dht.cache` (Adresse und Zeit der letzten Antwort), seit 0.136 auch als Server mit dem eigenen Eintrag. Eine Reservierung am Relay (12.3) lebt nur in
  ihrem offenen Aufruf und steht mit ihrer Verbindung in der Auskunft.
- **Weitere Teile** (seit 0.130):

  | Teil | Inhalt |
  |---|---|
  | `devices` | der Eintrag des Peers als eigenes Gerät (`invites/devices`): Root-ID, ob verloren |
  | `reports` | wartende Meldungen **an** den Peer (`to`) oder **über** ihn (`about`): sein Zugang ist zu widerrufen (`revoke`), er ist verloren, zu melden an ein eigenes Gerät (`lost`) oder an einen Kontakt (`gone`) |
  | `from` | jedes `held/<token-ref>.from`, das den Peer nennt, als einladenden Knoten, als dessen Gerät oder als verloren: ganz, aufsteigend nach token-ref |
  | `config` | jeder Eintrag in `node.json`, der auf den Peer zeigt, mit Pfad wie in 11.4 (`peers.anna`, `connect.keep[0]`) und Wert, in der Reihenfolge `roots`, `trustGroupsFrom`, `peers` (nach Namen), `connect.keep`, `relay.use`, `dht.bootstrap` |
  | `records` | der Adress-Record im Cache: Adressen, Zeit (`seq`) und Ablauf in ms |
  | `attempts` | gescheiterte Verbindungen (`dial`) und Hole Punchings (`punch`) in Folge, dazu die versuchten Adressen; seit 0.167 `tcp-until`, solange bei diesem Peer TCP vor QUIC beginnt (12.1): bis wann, in ms |
  | `renewals` | Erneuerungen des `appKey` (2.6, seit 0.155): ob der Peer ausgeschlossen (`out`: `true`) oder wieder zugelassen (`false`) ist und seit wann, sonst `null`, seit wann er darauf wartet (`waiting`, seit 0.156), sonst `null`, und die Zeiten der Erneuerungen, die er signiert hat (`signed`) und die auf sein Wort hin gelten (`passed`, seit 0.156, dazu die Zeiten der Ausschlüsse aus weggefallenen, die auf sein Wort hin da sind) |
  | `revocations` | Zahl der bekannten Widerrufe zu Blöcken der gespeicherten Tokens des Peers |
  | `dht-verify` | nur mit `dht`: was `verify` (2.3) über den Peer behält: bis wann er als geprüft gilt (`until`, `null` = ist es nicht) und die Adressen, an denen eine Prüfung gescheitert ist (`failed`); leer ohne `verify` und ohne Prüfung |

  Ein Root zeigt auf den Peer, wenn er denselben Ed25519-Schlüssel hat oder der Einladungs-Root
  seines Eintrags unter `devices` ist. `node.json` liest der Knoten bei jedem Aufruf neu; ist die
  Datei unlesbar, scheitern beide Methoden, die Löschung, bevor sie etwas entfernt.
- **Neue Speicher**: Jeder neue Speicher mit Personendaten MUSS in beide Methoden. Er gehört auch in
  13.1 und 13.3. In jeder Bibliothek erinnert ein Test daran, sobald ein neuer Speicher
  dazukommt.
- **Log**: Der Knoten sucht die Einträge über das Pseudonym mit **jedem** vorhandenen
  log-key (13.3), also auch im vorigen Zeitraum. Die Auskunft zeigt die Einträge wie
  gespeichert, mit dem Pseudonym. Ein Ergebnis hat höchstens 65 519 Byte (5), so viel sind rund 1000 Einträge.
  Darum nennt `log` nur die jüngsten, mit denen die ganze Auskunft höchstens 60 000 Byte hat, und `log-total` die Zahl
  aller; alle liefert `admin.privacy.log` als Strom (seit 0.147). Vorher scheiterte die Auskunft mit `ERROR 500`, sobald es
  zu viele waren.
- **Löschung**: Tokens (Speicher und Authorizer), der statische Schlüssel, seit 0.130 auch der
  Adress-Record und die gescheiterten Verbindungen gehen sofort. Den eigenen Adress-Record behält
  der Knoten, `$lookup` antwortet damit (2). Einlösungen von Einladungen (seit 0.84) widerruft er
  zuerst wie
  `admin.invites.revoke` und entfernt sie dann aus den Datensätzen; die Widerrufe zählen
  einmal unter `retained.revocations`. Es bleiben bis zum Ende ihrer Frist (13.3) alle Einträge im Audit-Log (jede Art
  dient der Sicherheit, 9.3) und die Widerrufe; das Ergebnis nennt ihre Zahl,
  `log-until` (jüngster Eintrag plus `keepDays`, in ms) und die Widerrufe zu Blöcken der
  gelöschten Tokens. Offene Verbindungen bleiben offen, aber ohne Tokens.
- **Was der Betreiber selbst entfernt** (seit 0.130): Eigene Geräte, wartende Meldungen, `.from`,
  Ausschlüsse (seit 0.155) und Einträge in `node.json` löscht die Methode nicht, sie zählt sie unter `retained`
  (`devices`, `reports`, `from`, `renewals`, `config`). Daran hängen der Schutz nach dem Verlust eines Geräts (2) und die
  Einstellungen des Betreibers: Still entfernt, erführen Kontakte und andere Geräte nicht mehr vom
  Verlust, und ein als verloren gemeldetes Gerät wäre über `.from` wieder zugelassen.
  Der Betreiber entscheidet einzeln: Ein eigenes Token geht mit seinem `.from` durch
  `admin.tokens.remove`, ein Eintrag in `node.json` in der Datei, ein Root auch durch
  `admin.roots.remove`; ein eigenes Gerät sperrt `admin.invites.lost`, sein Eintrag bleibt.
  Meldungen gehen weg, sobald sie zugestellt oder endgültig abgelehnt sind.
- **DHT** (seit 0.128): Die Löschung nimmt den Kontakt aus Tabelle, `dht.cache` und den Servern mit dem
  eigenen Eintrag (2.4, seit 0.136) und vergisst, dass er geprüft ist, mit seinen Tokens dafür, und die
  gescheiterten Prüfungen (2.3, seit 0.129). `dht` ist
  1, wenn etwas davon da war (seit 0.130). Der Kontakt kann wiederkommen, sobald sein Knoten sich
  meldet; wer das nicht will, schaltet dort `dht` aus. Einträge, die der Knoten für andere speichert,
  nennt die Auskunft nicht: Er weiß nicht, wem sie gehören, und kann sie nicht lesen. Sie laufen von
  selbst ab (13.3).
- **Mainline-DHT** (seit 0.142): Beide Methoden nennen und löschen dort nichts. Die Kontakte sind fremde Knoten mit
  zufälligen IDs; zu einer Peer-ID gehört keiner. Die Adressen eines gefundenen Peers behält der Knoten nur für den
  einen Verbindungsaufbau.
- **Löschen ist kein Widerruf**: Wer ein Token noch hat, legt es bei der nächsten
  Verbindung wieder vor, und der Knoten speichert es neu. Den Zugang beendet ein Widerruf
  (8.8); Auskunft und Löschung betreffen nur gespeicherte Daten.
- Die Auskunft ist selbst Personendaten: Sie geht nur über die Admin-API.
- `alligator privacy export <peer-id>` bzw. `delete` führt das auf allen Knoten
  eines Netzes aus und fasst die Ergebnisse zusammen.
- Tokens SOLLEN keine Klarnamen, E-Mail-Adressen oder anderen direkten Kennungen von
  Personen enthalten (8.3). Namen gehören in das Verzeichnis des Admins, nicht ins Netz.

### 13.5 Verzeichnis, Meldungen, Ausland

- **Verzeichnis der Verarbeitungen**: `alligator privacy report [<ordner>…]` (umgesetzt seit 0.147) erstellt aus der
  Konfiguration der Knoten eine Übersicht: welche Daten, auf welchen Knoten, wie lange,
  an wen (Relays, pkarr, Server der DHT, mit `mainline` fremde Knoten weltweit). Sie dient als Grundlage für das Verzeichnis nach Art. 30
  DSGVO bzw. Art. 12 DSG.
  - Der Befehl liest nur `node.json`, der Knoten muss nicht laufen; er legt nichts an und fragt niemanden. Ein Ordner ist der eines
    Knotens, eines Services oder ein Projekt, dann stehen alle Knoten seiner Netze darin. Ohne Angabe gilt der Ordner, in dem man ist, in
    einem Projekt das ganze Projekt.
  - Jede Zeile aus 13.1 und 13.3, die auf den Knoten zutrifft, steht darin, die Fristen des Logs mit den eingestellten Werten. Ist etwas
    ausgeschaltet, liegt aber noch auf der Platte (Zugriffe, Einladungen, Kontakte einer DHT), steht es trotzdem darin.
  - Was nur der Betreiber weiß, ist eine benannte Lücke: Verantwortliche, Zweck, Rechtsgrund, betroffene Personen, Inhalte seiner
    Methoden, wer hinter den Empfängern steht, Ausland, Schutz der Rechner.
  - Nie darin: Schlüssel, `appKey`, Tokens, ganze Tickets, Peer-IDs und Namen aus `node.json`; von einer Adresse nur Host und Port.
  - `--json` gibt dasselbe für Programme aus: `{v: 1, nodes: [{path, network?, service?, mode, profile, data, recipients, off}], apps, open}`.
- **Datenschutzverletzungen**: Zum Ernstfall (9.4) gehört die Prüfung, ob Personendaten
  betroffen sind. Eine Meldung an die Aufsichtsbehörde ist nach DSGVO innerhalb von
  72 h fällig (Art. 33), nach DSG so rasch als möglich (Art. 24). Der Admin listet dafür
  betroffene Peers und Zeiträume aus den Logs.
- **Ausland**: Relays und pkarr-Relays können im Ausland stehen; die Mainline-DHT (2.5) ist
  weltweit, und wer dort die IP-Adressen sieht, lässt sich nicht auswählen. Ein Betreiber wählt Relays deshalb bewusst (13.2) und dokumentiert das im
  Verzeichnis. Auch die eigene DHT (2.1) gehört hinein: Jeder Server des Netzes sieht die IP-Adressen
  der Fragenden, und ein Netz kann Server in mehreren Ländern haben.

---

## Anhang A: Umsetzungsplan

### A.1 Offene Entscheidungen (Vorschläge)

| Punkt | Vorschlag |
|---|---|
| Transport | **entschieden (0.87):** TCP und lokaler Transport, dazu WebSocket (3.1; TLS nur, wo nötig) und QUIC (3.2; Go und Rust, seit 0.167 im Knoten, weiter in Arbeit) |
| Datenschutz | **entschieden (0.9):** Voreinstellungen, Fristen, pseudonyme Logs, Auskunft und Löschung (Abschnitt 13) |
| Relay, NAT-Traversal, Lastverteilung | **entschieden (0.8):** eigene Bausteine von Alligator v2 (Abschnitt 12) |
| Lastverteilung nach Ausstattung | **entschieden (0.10):** CPU, GPU, Arbeitsspeicher und Netz mit `must`/`should`/`important` und gemessener Dauer (12.5) |
| XX-Fallback | später |
| Profil `pq` | **entschieden (0.4):** Standardprofil, umgesetzt als Phase 1b direkt nach `classic` (Abschnitt 4.1) |
| Sprachen | **entschieden (0.4):** JS, Go und Rust von Anfang an, in jeder Phase alle drei; Interop-Matrix 3 × 3 |
| JS-Variante | **entschieden (0.9):** TypeScript ohne Build-Schritt beim Entwickeln (Node ≥ 26 führt `.ts` direkt aus, Tests und Beispiele laufen aus `src/`); das npm-Paket liefert JavaScript mit `.d.ts` aus, weil Node.js unter `node_modules` keine Typen entfernt (seit 0.103: `npm run build` mit `tsc` nach `dist/`, beim Packen von selbst); für Browser werden die Typen beim Veröffentlichen entfernt, ohne Bundler (seit 0.93: `npm run build:browser` mit `stripTypeScriptTypes` aus `node:module`; nur die erreichten Dateien der `@noble`-Pakete, die eine Import-Map auflöst) |
| PQ-Authentisierung, hybride Roots | **entschieden (0.5):** jetzt statt in v3 (4.1, 8.11) |
| Metadaten-Stufe | **entschieden (0.5):** Stufe 1 als Standard (5.3) |
| Verwaltung | **entschieden (0.6, 0.53):** `alligator` als Befehlszeile in Rust (vorher TypeScript); Oberfläche als Desktop-App mit Tauri und React, die die Rust-Bibliothek direkt nutzt; Admin-API (11) |

### A.2 Phasen

1. **Noise IK + HELLO + Frames + Manifest** über TCP, in JS, Go und Rust, mit Aufrufen
   kind 0, `$manifest`, `$describe`, Verbindungsfehlern (5.1) und Grenzen (6.5).
   Interop-Test: jede Sprache als Client gegen jede als Server (9 Kombinationen).
   Details: `PLANUNG.md`, Abschnitt 3.
   Metadaten-Stufe 1 mit `PAD` (5.3) gehört dazu.
   Danach **Phase 1b, Profil `pq`** (Abschnitt 4.1) mit PQ-Authentisierung, Cache und
   Abruf der statischen Schlüssel, mit Vektoren.
2. **Streams und Credits** (kind 1–3), `notify`, Abbruch mit 499 samt Bestätigung (6.2).
3. **Biscuit**: Authorizer, `$token`, `$present`, Token-Cache, Gruppen, lokaler Zugang,
   Widerruf mit `$revocations`, geschlossener Modus (8.10), Grenzen (9.2), Audit-Log (9.3),
   hybride Roots mit PQ-Siegel und Widerrufen mit zwei Signaturen (8.11);
   Widerrufe mit `until`, Speicherfristen und pseudonyme Logs (13.3).
   Dazu die ersten Befehle von `alligator`: Root anlegen, Tokens ausstellen,
   einschränken und widerrufen (11.2, 11.3).
   Danach **Phase 3b**: Admin-API (11.1) samt lokalem Transport in allen drei
   Implementierungen, Schemas in `$describe` (7.2), Befehle `alligator node …`;
   Auskunft und Löschung (13.4), `alligator privacy …` (13.5).
4. **Adressen**: Peer-ID-Textform, Multiaddr, Adress-Records (mit `static-ek`), Tickets,
   `$lookup`, mDNS mit verdeckter ID, verschlüsselte pkarr-Einträge;
   Verbindungsmanager (12.1) und Lastverteilung (12.5).
   Davor der **gemeinsame Befehl `alligator`** (✅ 0.52, in Rust ✅ 0.53):
   `alligator run [node.json]` startet einen Knoten in Rust, Node.js oder Go (`--engine`),
   `alligator root|token|ticket|node …` verwaltet ihn;
   Offline-Befehle mit Root-Schlüssel und Befehle an laufende Knoten bleiben getrennte
   Unterbefehle. Danach die **Lebendigkeit in drei Ebenen** (✅ 0.70)
   (4: Keepalive je Transport, Fristen pro Aufruf mit `ERROR 504`, `$ping` nur bei
   offenen Aufrufen), erst dann Verbindungsmanager und Lastverteilung (✅ 0.63–0.67).
   Danach **Phase 4b, NAT** (PLANUNG 67; 4b.1 ✅ 0.71, 4b.2 ✅ 0.72, 4b.3 ✅ 0.73, 4b.4 ✅ 0.74, 4b.5 ✅ 0.75, 4b.6 ✅ 0.76 mit
   Port-Mapping und Testumgebung in Docker, 4b.6b ✅ 0.77 Hole Punching in TS, 4b.6d ✅ 0.78 Hole Punching und NAT-Hilfe einzeln schaltbar, 4b.6c ✅ 0.79 IPv6 hinter Router-Firewall, ohne automatische Freigabe, 4b.7 ✅ 0.80 Messung, Phase 4b abgenommen): Port-Mapping, `node.nat.observed`, `node.nat.dialback`, Relay,
   Hole Punching (12.2–12.4). Getestet mit Linux-Network-Namespaces und NAT
   (endpunktunabhängig und symmetrisch).
   Danach **Phase 4c, Einladungen** (PLANUNG 68; 4c.1 ✅ 0.81 Format, 4c.2 ✅ 0.82 Bereich der Roots, 4c.3 ✅ 0.83 Einladungen beim Einladenden, 4c.4 ✅ 0.84 Einlösen, 4c.5 ✅ 0.85 Bestätigung und Gegeneinladung, 4c.6 ✅ 0.86 Erneuern, 4c.6b ✅ 0.94 Eigene Geräte, 4c.9 ✅ 0.116 Messung, Phase 4c abgenommen, 4c.10 ✅ 0.125 Gäste am Relay): Einladungs-QR mit Ticket ohne `static-ek` und
   Einmal-Code, Einlösen über die Verbindung (`$invite`), Token vom
   Einladungs-Root nur mit den Rechten der Einladung (PLANUNG 10.7).
   Danach **Phase 4d, eigene DHT** nur für das eigene Netz (verdeckte Schlüssel,
   verschlüsselte Records, UDP ohne Handshake, standardmäßig aus; PLANUNG 20.3 und 69;
   4d.0 und 4d.1 ✅ 0.121 Schlüssel und Formate; 4d.2 ✅ 0.122 Tabelle und Speicher;
   4d.3 ✅ 0.126 UDP-Dienst; 4d.4 ✅ 0.128 Suche, Veröffentlichen, Startkontakte; 4d.5 ✅ 0.129
   Schutz mit Tokens und getrennte Pfade; 4d.6 ✅ 0.134 Abnahme in Docker; 4d.7 ✅ 0.136
   Abnahme in Kubernetes; 4d.8 ✅ 0.142 Mainline-DHT als Client, standardmäßig aus).
   Unabhängig davon **Phase 4f, Verbindungsmanager** (12.1, PLANUNG „Phase 4f“; 4f.1 ✅ `$goaway` und
   `421`, 4f.2 ✅ Pool im Knoten, 4f.3 ✅ 0.100 Adressen finden, 4f.4 ✅ 0.101 Wartezeit und
   Grenzen, 4f.5 ✅ 0.102 Dauerhafte Peers, 4f.6 ✅ 0.108 Direkt statt Relay, 4f.7 ✅ 0.109
   Netzwechsel, 4f.8 ✅ 0.120 Abnahme in Docker, 4f.9 ✅ 0.111 Übernahme in diese Spezifikation).
5. **Oberfläche `alligator ui`** als Desktop-App mit **Tauri** (Rust) und **React**: Netz,
   Peers und Tokens, Gruppen, Knoten, Methoden aufrufen, Knoten starten. Die App bindet
   die Rust-Bibliothek direkt ein (Root-Datei, Tokens, Widerrufe, Tickets, Admin-Client,
   `run_node`); die Webansicht ruft nur Tauri-Befehle auf und hält nie Schlüssel. Sie
   verbindet sich wie jeder Knoten per TCP (später QUIC), braucht also kein WebSocket.
   Die App läuft auf dem Rechner des Admins und verwaltet Knoten auf Servern über die
   Admin-API (11.1), wie `alligator node … --peer`; auf Servern läuft nur `alligator run`
   ohne Oberfläche. Ausgeliefert als Installer aus dem Tauri-Bundler (Windows MSI/NSIS,
   macOS `.app`/`.dmg`, Linux `.deb`/`.rpm`/AppImage) mit App-Icon, Eintrag im Startmenü
   bzw. unter Programme, auf Wunsch Desktop-Symbol, Symbol im Infobereich (Status, Knoten
   starten/stoppen) und signierten Updates.
   Dazu der **WebSocket-Transport** für reine Browser-Apps ohne Tauri und Netze, die nur
   HTTP(S) durchlassen, auch als Tarnung über TLS auf Port 443 (festgelegt in 0.87: 2 und
   3.1; Schritte WS.1–WS.9 in PLANUNG, Abschnitt „WebSocket-Transport“). Später, zusammen mit QUIC (Phase 7), **WebTransport** (HTTP/3)
   als zweiter Browser-Transport; WebSocket bleibt, wo WebTransport fehlt oder UDP
   gesperrt ist.
6. **Messung** des eigenen Traffics (A.4), dazu Lasttests über Sprachen hinweg
   (Byte-Budget mit großen Items, viele Verbindungen).
7. QUIC in Go und Rust (3.2, in Arbeit; seit 0.167 lauschen und wählen Knoten darüber, seit 0.168 mit Hole Punching, seit 0.187 mit schnellen Daten, 5.7). Später: XX-Fallback, WebTransport für Browser.

### A.3 Bibliotheken

Geprüft:

- JS `@noble/curves` 2.x: `ed25519.utils.toMontgomery(pub)` und
  `ed25519.utils.toMontgomerySecret(seed)` liefern zueinander passende X25519-Schlüssel.
- JS `@noble/hashes` (`blake2s`, `hmac`) und `@noble/ciphers` (`chacha20poly1305`)
  genügen für eine eigene Noise-Implementierung.

Verwendet (mit „später“: nur vorgesehen):

| Zweck | Go | Rust | JS |
|---|---|---|---|
| Noise | `github.com/flynn/noise` **v1.1.0** (IK, BLAKE2s; kein HFS; Hauptzweig markiert `DH25519` als veraltet) | `snow` (Split-Schlüssel über `dangerously_get_raw_split()`) | eigene Implementierung mit noble |
| CBOR | **eigener Codec nach 5.4** (Gegenprobe im Test mit `github.com/fxamacker/cbor/v2`) | eigener Codec nach 5.4 | eigener Codec nach 5.4 |
| Ed25519 → X25519 | `filippo.io/edwards25519` **≥ v1.1.1** (`BytesMontgomery`; ältere Versionen: CVE-2026-26958) | `ed25519-dalek` 3.x (`to_montgomery`) | `@noble/curves` |
| BLAKE2s | `golang.org/x/crypto/blake2s` | `blake2` | `@noble/hashes` |
| Multiaddr | **eigene Teilmenge nach 2** (keine Bibliothek, entschieden 2026-12-21) | eigene Teilmenge nach 2 | eigene Teilmenge nach 2 |
| mDNS | **eigene Umsetzung nach 2** (keine Bibliothek, entschieden 2026-12-21) | eigene Umsetzung; `socket2` für `SO_REUSEADDR` (schon über `tokio` im Lockfile) | eigene Umsetzung (`node:dgram`) |
| pkarr (optional) | **eigene Umsetzung nach 2** (keine Bibliothek, entschieden 2026-12-21; nur Relay-Client, keine eigene DHT), `net/http` | eigene Umsetzung mit eigenem HTTP/1.1-Client (nur `http://`, bis TLS in Phase 5); `chacha20poly1305` (schon über `snow` im Lockfile) | eigene Umsetzung, `fetch`; dazu ein Relay im Speicher (`servePkarrRelay`) für Tests und eigene Netze |
| Eigene DHT (2.1, seit 0.121) | **eigene Umsetzung** (keine Bibliothek): Tagesschlüssel mit `filippo.io/edwards25519`, Pakete mit `golang.org/x/crypto/chacha20poly1305` | eigene Umsetzung: `curve25519-dalek` und `ed25519-dalek` mit dem Feature `hazmat` (Signieren mit eigenem Skalar), `chacha20poly1305` | eigene Umsetzung: `@noble/curves`, `@noble/ciphers` |
| Mainline-DHT (2.5, seit 0.142) | **eigene Umsetzung** (keine Bibliothek, nur Client) mit den Bausteinen der eigenen DHT; SHA-1 aus `crypto/sha1` | eigene Umsetzung; `sha1` 0.11 wie bei WebSocket. Nur für die Abnahme in Docker die Bibliothek `mainline` 8.0.1 (MIT), in einem Programm außerhalb des Workspace | eigene Umsetzung; SHA-1 aus `node:crypto` |
| Async | – | `tokio` | – |
| Biscuit | `github.com/eclipse-biscuit/biscuit-go/v2` v2.2.3 (nur Datalog v3.0) | `biscuit-auth` 7.0.0 | `@biscuit-auth/biscuit-wasm` 0.7.0 (WASM) |
| ML-KEM (pq) | `crypto/mlkem` (Standardbibliothek ab Go 1.24; `mlkemtest` für Vektoren ab 1.26; `NewDecapsulationKey768(seed)` für die Ableitung aus `d ‖ z`) | `ml-kem` | `@noble/post-quantum` (`ml_kem768.keygen(seed)`) |
| ML-DSA-65 (Roots) | `crypto/mldsa` (Standardbibliothek) | `ml-dsa` 0.1.3 (RustCrypto, ohne Standard-Features, mit `alloc`; `ExpandedSigningKey::from_seed(ξ)`, `sign_deterministic`, `verify_with_context`) | `@noble/post-quantum` (`ml_dsa65`; Kontext und deterministisches Signieren geprüft) |
| Argon2id, XChaCha20 (Root-Datei) | `golang.org/x/crypto` | `argon2`, `chacha20poly1305` | `@noble/hashes`, `@noble/ciphers` |
| Port-Mapping (UPnP, NAT-PMP) | **eigene Teilmenge** (UPnP-IGD) über `net`, `net/http` (seit 0.123), `github.com/jackpal/go-nat-pmp` (später) | `igd-next` (seit 0.76) | **eigene Teilmenge** (UPnP-IGD) über `node:dgram`, `node:http` (seit 0.123) |
| Adressen der Schnittstellen (Netzwechsel 12.1, mDNS, Kandidaten beim Hole Punching) | `net` | `if-addrs` 0.16 (seit 0.199; vorher nur die Adressen, die das System für ausgehende Verbindungen wählt) | `node:os` |
| Sockets für Hole Punching | `net.ListenConfig`/`net.Dialer` mit `Control` | `socket2` | `node:net` |
| WebSocket (3.1, seit 0.87) | **eigene Teilmenge** über `net/http` (`Hijack`), `crypto/sha1`, `encoding/base64` | **eigene Teilmenge** auf `tokio`; `sha1` 0.11 (RustCrypto, Familie von `sha2`), Base64 eigen | **eigene Teilmenge** über `node:http`/`node:net`, `node:crypto`; im Browser das eingebaute `WebSocket` |
| TLS für `/tls/ws` (3.1, seit 0.87) | `crypto/tls`, Zertifikatsspeicher des Systems über `crypto/x509` | `rustls` 0.23 (ohne Standard-Features, `ring`, `std`, `tls12`) mit `tokio-rustls` 0.26, `rustls-platform-verifier` 0.7, `rustls-pki-types` 1 (seit 0.91, PLANUNG WS.7); `ring` kommt über `rustls`. `rustls` markiert den Anbieter `ring` seit 0.23.48 als veraltet, weil er im TLS keinen Post-Quanten-Schlüsseltausch hat; der Noise-Handshake darin hat ihn im Profil `pq` | `node:tls`; im Browser der Browser |
| QUIC (3.2, seit 0.159) | `github.com/quic-go/quic-go` 0.67; Tempo mit NewReno | `s2n-quic` 1.94 mit BBR (dazu `s2n-quic-core` und `s2n-quic-platform` 0.94 für den gemeinsamen Port, alle drei auf die Version genau); TLS mit `rustls` und `aws-lc-rs`. Verlangt einen C-Compiler | – (`node:quic` fehlt in den fertigen Programmen von Node.js) |
| Root-Datei, QR-Code, Passphrase (Befehl `alligator`) | – | `argon2`, `chacha20poly1305`; QR-Code eigene Umsetzung (`qr.rs`); verdeckte Eingabe über die Konsole des Systems, ohne weitere Kiste | – |
| Desktop-Oberfläche (`alligator ui`, Phase 5) | – | Tauri 2.13 (Feature `tray-icon` für das Symbol im Infobereich; `@tauri-apps/api`, `@tauri-apps/cli`; `tauri-plugin-dialog` 2.9 für die Auswahl von Ordnern und Dateien, nur aus dem Rust-Teil aufgerufen); Installer mit NSIS 3.13 über den Tauri-Bundler (lädt NSIS beim ersten Bauen); Updates, Autostart und Job-Objekt eigene Umsetzung ohne weitere Kisten | React mit Funktionskomponenten und Hooks, Vite als Build-Schritt nur für die Oberfläche |
| Bedienelemente der Oberfläche | – | – | Fluent UI v9 (`@fluentui/react-components`, `@fluentui/react-icons`) |
| Editor (Datalog, `node.json`, Argumente) | – | – | Monaco (`monaco-editor` 0.58.0), erst beim Öffnen geladen, nur Editor und JSON; im Installer lokal, ohne Netz. `dompurify` per `overrides` auf 3.5.2 (die mitgelieferte 3.4.17 hat GHSA-qm7q-q8h9-jg8q) |

### A.4 Messmethode

- Ein **zählender TCP-Proxy** (z. B. in Node) zwischen Client und Server zählt die
  Bytes pro Richtung. Das funktioniert für alle Implementierungen gleich.
- Szenarien:
  1. Verbindungsaufbau bis „bereit“, kalt (Manifest und Tokens nicht im Cache) und
     warm (im Cache),
  2. 100 sequenzielle `echo("hi")`-Aufrufe → Bytes pro Aufruf,
  3. 100 gleichzeitige Aufrufe → Wirkung der Bündelung,
  4. 60 s Leerlauf.
- Eine Test-API mit etwa 15 Methoden (mit `desc`, `usage` usw.), damit Manifest und
  `$describe` realistisch groß sind.
- Gemessen wird nur Alligator v2 selbst.
- Wie stark gebündelt wird, hängt von der Laufzeit ab (JS leert die Warteschlange nach
  dem Durchlauf der Ereignisschleife, Go und Rust vor dem Verschlüsseln). Szenario 3
  wird deshalb pro Sprache angegeben. Gemessen in Phase 1: Handshake 222 Byte (Stufe 1: 498),
  `echo("hi")` warm 26/24 Byte (Stufe 1: 82/82), in allen 9 Kombinationen gleich.
  Gemessen in Phase 1b (Profil `pq`): erster Kontakt mit Abruf 9632 Byte (Stufe 1:
  10180), danach 4720 Byte (Stufe 1: 4994), erster Kontakt mit bekanntem `ek-r`
  5906 Byte; `echo("hi")` wie bei `classic`.
  Gemessen in Phase 2: 100 Items `"hi"` in einem Source-Stream kosten Server → Client
  **6 Noise-Nachrichten, 709 Byte** (Differenz zu 0 Items, Server TS und Rust; Server Go
  je nach Zeitablauf 6–11 Nachrichten, bis 799 Byte). Das ist die Basis für Phase 6;
  der Interop-Test erlaubt höchstens 20 Nachrichten.
  Gemessen in Phase 3 (Spike): ein Token nach 8.3 (Peer-ID mit 34 Byte, ein Recht, ein
  Präfix, eine Gruppe, Ablauf) hat 319–321 Byte, mit einer Einschränkung 481–485 Byte
  (je nach Bibliothek). Im Handshake geht davon nur die Referenz mit 16 Byte (8.7).
  Gemessen in Schritt 3.1 (`alligator`, TS): Textform (11.2) im Profil `classic`
  521 Zeichen, im Profil `pq` 8 948 Zeichen (ohne Root-Schlüssel 5 820); Widerruf
  (8.8) 183 Byte bzw. 3 540 Byte.

### A.5 Noch zu prüfen

Laut Spezifikation und Quellen geklärt (2026-12-20), im Spike von Phase 3 noch auszuprobieren:
- Byte-Literale `hex:…` klein geschrieben; Policies vertrauen standardmäßig nur
  Authority-Block und Authorizer; `or` in Checks gibt es in v3.0, `!=` erst ab v3.1.
- `biscuit-go` kann nur Datalog v3.0, `biscuit-wasm` 0.7.0 bis v3.3.

Im Code geprüft (Phase 1, 2026-12-20):
- Noise: Die eigene JS-Implementierung besteht den cacophony-Vektor und erzeugt dieselben
  Bytes wie `flynn/noise` und `snow` (`vectors/noise-ik.json`).
- `flynn/noise` v1.1.0 gibt die Split-Schlüssel (`CipherState.UnsafeKey`) und den
  Handshake-Hash (`ChannelBinding`) heraus und bricht bei einem DH-Ergebnis aus lauter
  Nullen ab. Feste Ephemeral-Keys über `Config.Random`.
- `snow` 0.10.3 gibt Handshake-Hash und Split-Schlüssel heraus (Feature
  `risky-raw-split`) und erlaubt feste Ephemeral-Keys. **Es lehnt ein DH-Ergebnis aus
  lauter Nullen nicht ab**; die Rust-Implementierung setzt deshalb über einen eigenen
  Resolver ein X25519 mit dieser Prüfung ein.
- ML-KEM-Kapseln mit festem Zufall (Phase 1b): Go `crypto/mlkem/mlkemtest.Encapsulate768`,
  Rust `ml-kem` 0.3 `EncapsulationKey::encapsulate_deterministic` (ohne Feature `hazmat`
  nur versteckt dokumentiert), JS `ml_kem768.encapsulate(ek, m)`. Mit Systemzufall ist das
  genau Encaps nach FIPS 203 (zufälliges `m`, dann Encaps_internal). Alle drei prüfen `ek`
  dabei nach FIPS 203 (Länge und Modulus).
- `snow` setzt neue Transport-Schlüssel mit `rekey_manually`; die Nonces bleiben dabei
  stehen, nach dem Handshake also 0, wie 4.1 verlangt.

Im Code geprüft (Phase 2, 2026-12-20):
- Der Automat aus Anhang E läuft als reine Funktion in allen drei Sprachen und trägt
  jeden Aufruf, auch kind 0; Credits und Gegendruck sind in Go, TS und Rust getestet
  (Sender bleibt nach 16 Items stehen, `CREDIT 8` nach dem 8. abgeholten Item).
- `go test -race` braucht cgo und läuft deshalb nicht unter Windows ohne C-Compiler.
  Bis es eine CI unter Linux gibt, ersetzen wiederholte Testläufe den Race-Detektor.
- Fuzzing (Schritt 2.7): Go fuzzt abdeckungsgesteuert mit `go test -fuzz`; TS und Rust nutzen
  einen kleinen eigenen Mutator mit festem Startwert, ohne zusätzliche Pakete.
  `cargo-fuzz` braucht Rust nightly und libFuzzer und läuft unter Windows nur
  experimentell. Kein Fehler in 7 Zielen (CBOR, Frames, HELLO, Manifest, Peer-ID,
  Automat, seit 0.88 Multiaddr, seit 0.121 in allen drei Sprachen) und seit 0.121 in drei
  Zielen für die DHT (Nachricht, Eintrag, Inhalt eines Pakets). Alle drei Sprachen
  entscheiden die 1201 Eingaben aus dem Go-Korpus gleich (`vectors/fuzz-corpus.json`; fehlt für ein Ziel der
  lokale Korpus, behält `go run ./cmd/fuzzcorpus` dessen bisherige Einträge). Seit 0.145 vergleicht
  ein Ziel für Tokens (`FuzzToken`, nur Go) das eigene Lesen (8.2) mit der Protobuf-Bibliothek:
  Was die Vorprüfung annimmt, lesen beide gleich (Holder, Gruppen, Symbole, Signaturen, Version). Seit 0.156 ein Ziel für
  den Inhalt einer Erneuerung (2.6, `FuzzRenewal`), in allen drei Sprachen.
- Für eine spätere CI unter Linux: Race-Detektor (Go), `cargo-fuzz` für Rust, nachts
  10 min pro Fuzz-Ziel und Sprache, danach `vectors/fuzz-corpus.json` neu erzeugen
  (`go run ./cmd/fuzzcorpus`).
- Rust nutzt `ed25519-dalek` 3 und `curve25519-dalek` 5 (`to_montgomery`,
  `is_small_order`). Nicht kanonische Schlüssel lehnen alle drei Sprachen durch erneutes
  Codieren und Vergleichen ab, weil die Bibliotheken sie beim Decodieren annehmen.
- ML-KEM: deterministische Schlüssel aus `d ‖ z` in allen drei Sprachen gleich
  (Go `NewDecapsulationKey768`, Rust `ml-kem` 0.3 `from_seed`, JS `ml_kem768.keygen`).
- Interop Phase 2 (Schritt 2.8): `node interop/run.ts` prüft in allen 18 Kombinationen Source
  und Sink mit 10 000 Items, Duplex, `notify`, Abbruch und 100 abgebrochene Streams
  (kein Handler bleibt hängen), den langsamen Leser (der Sender hält genau beim
  Credit-Fenster an, es wird nichts gepuffert) und 65 gleichzeitige Aufrufe; gegen jeden
  Server mit rohen Frames die Credit-Verletzung (`ERROR 400`), genau ein `ERROR 499`
  nach dem Abbruch, dieselbe ID danach ohne vermischte Frames, und die Grenzen für
  Verbindungen aus 9.2 (10 Handshakes/s und 16 Verbindungen pro IP). Laufzeit etwa
  2 min.
- `ERROR 429` lässt sich nur mit einem Test-Schalter auslösen: Mit den Standardwerten
  wartet der Aufrufer ab dem 65. eigenen Aufruf lokal (6.5). Die Test-Peers setzen
  ihre eigene Grenze dafür auf 128.
- Das Byte-Budget (6.5, 9.2) prüfen nur die Tests jeder Sprache für sich; eine
  Lastprüfung über Sprachen hinweg mit großen Items gehört zu Phase 6.

Im Code geprüft (Phase 3, Spike 3.0, 2026-12-20):
- Tokens aus Go, Rust und JS werden in allen drei Sprachen gleich entschieden, sobald
  Blöcke mit einer anderen Version als 3 abgelehnt werden (8.2). Die Widerrufs-IDs
  stimmen überein.
- `biscuit-wasm` lädt in Node 24 ohne Flag. Mit dem normalen Import kommt eine
  ExperimentalWarning; wer das WASM selbst instanziiert (`biscuit_bg.js` und
  `snippets/…/inline0.js` als Imports), bekommt keine. Beim Start schreibt die
  Bibliothek „biscuit-wasm loading“ auf die Konsole.
- Blockversion: Rust meldet sie (`block_version`), JS nicht, Go liest nur Version 3.
  Darum prüfen alle drei sie selbst im Protobuf (8.2).
- Standardgrenzen: Go 1000 Facts, 100 Iterationen, 2 ms; Rust und JS 1000 Facts,
  100 Iterationen, 1 ms und zusätzlich 1000 „Steps“, die Go nicht kennt. Gezählt werden
  alle Facts, geprüft aber nur, wenn neue entstehen; 1200 lokale Facts gehen darum
  durch, solange das Token keine Regel hat (genauer in Schritt 3.3, 9.2). Rust und JS haben Grenzen beim
  Lesen (`DeserializationLimits`), Go nicht.
- Laufzeit einer Prüfung mit dem Parsen der Policies: Rust etwa 110 µs, JS etwa
  140 µs, Go etwa 690 µs (der Parser von Go ist langsam).

Im Code geprüft (Phase 3, Schritt 3.1, 2026-12-20):
- Dieselbe Vorprüfung (8.2) in allen drei Sprachen mit gemeinsamen Vektoren
  (`vectors/token-precheck.json`). Tokens und ein Widerruf (Profil `classic`) aus
  `alligator-admin` werden in Go und Rust gleich gelesen und entschieden
  (`vectors/tokens.json`, alle Policies aus 8.5).
- Die Signatur des Authority-Blocks (`revocation-id-0`, 8.11) geben alle drei
  Bibliotheken als erste Revocation-ID heraus. ML-DSA-65 in JS (`@noble/post-quantum`):
  Signieren mit Kontext und deterministisch für Vektoren geht.
- `biscuit-wasm` 0.7.0: `addCodeWithParameters` bricht bei Bytes und Datum mit einem
  WASM-Panic ab (8.3). Ohne ausdrückliche Grenzen scheitert die erste Prüfung im Test
  gelegentlich an der Zeitgrenze (9.2).

Im Code geprüft (Phase 3, Schritt 3.2, 2026-12-20):
- `node.json` und `access.datalog` (11.4, 8.4): TS, Go und Rust entscheiden alle 38 Fälle
  aus `vectors/config.json` gleich, auch die Fehler. Peers in allen drei Sprachen starten
  aus derselben Datei mit derselben Peer-ID und prüfen sie mit `--check`.
- `\p{L}` (JS, Go) und `char::is_alphabetic` (Rust) sind nicht gleich; darum ASCII für
  Namen (8.3).

Im Code geprüft (Phase 3, Schritt 3.3, 2026-12-20):
- Authorizer (8.3–8.5, 8.7) in allen drei Sprachen mit gemeinsamen Vektoren
  (`vectors/authorizer.json`: 8 Abläufe mit 76 Schritten, Facts für 6 Aufrufe): Matrix
  der Policies, Einschränkung aus 8.6 mit `arg`, Token eines anderen Peers oder Roots,
  Ablauf, Widerruf, mehrere Tokens und ihre Höchstzahl, Vorprüfung, teure Tokens,
  große `access.datalog`, Zeitgrenze, Cache. Alle drei entscheiden gleich.
- biscuit-auth (Rust 7, `biscuit-wasm` 0.7) schreibt `[…]` als Array in Blöcke mit
  Version 3; `==`, `!=`, `!==` und `||` ergeben Version 4 oder 6 (8.2).
- `biscuit-go` prüft die Facts-Grenze erst nach einer ganzen Iteration: Ein Token mit
  64 000 möglichen Facts läuft dort in die Zeitgrenze, in Rust und JS in die
  Facts-Grenze (8.5). Ein erster Aufruf in JS riss unter Last (parallele Tests) eine
  Zeitgrenze von 50 ms.
- ML-DSA-65 in Go aus der Standardbibliothek (`crypto/mldsa`, getestet mit Go 1.27.5):
  Siegel (8.11) und eigene Root-ID aus dem Seed (8.1) sind byte-gleich mit JS
  (`@noble/post-quantum`).
- Kosten einer neuen Entscheidung (2 Tokens, 2 lokale Facts): JS 0,15–0,2 ms, Go
  0,13 ms; aus dem Cache JS 3 µs, Go 0,24 µs.

Im Code geprüft (Phase 3, Schritt 3.4, 2026-12-20):
- Übertragung (7.1, 8.7, 8.10) in allen drei Sprachen: Tokens aus dem HELLO aus dem
  Speicher oder mit `$token`, `$present`, Holder beim Vorlegen, Speicher `tokens/`
  (11.4), geschlossener Modus mit Frist, 403 pro Anwendungsmethode. Interop im Profil
  `classic`: Token vom Admin (JS), jede Sprache als Client und als Server (9/9): ohne
  Token geschlossen, mit Token im HELLO erlaubt bzw. 403, mit `$present` nachgereicht.
- Ohne Holder-Prüfung hätte ein Peer mit fremden Tokens Plätze belegt und als
  zugelassen gegolten (8.7, 8.10).
- In JS reichte ein einfaches Probe-Token nicht: die erste echte Prüfung brauchte noch
  13 ms und wurde wegen der Zeitgrenze abgelehnt (9.2).
- Ab der zweiten Verbindung kommt das Token aus dem Speicher; die Zulassung braucht
  dann keinen Aufruf von `$token`.

Im Code geprüft (Phase 3, Schritt 3.5, 2026-12-20):
- Widerruf (7.1, 8.8, 11.4) in allen drei Sprachen: strenge Prüfung gegen
  `vectors/revocation.json` (Rust nur `classic`), Speicher `revocations/`, Antworten
  auf `$revocations` und Abfrage pro Root. Interop im Profil `classic`: Eintrag beim
  Client, der Server fragt alle 300 ms ab, danach `ERROR 403`, jede Sprache als
  Client und als Server (9/9).
- Ein classic-Eintrag hat 183 Byte (Payload 109; mit `until = 0` 179), ein pq-Eintrag
  3540 Byte (Payload 143). Eine Abfrage ohne Neues kostet einen CALL und ein DONE.
- Gefunden: In Rust trennte die Frist der Zulassung auch einen schon zugelassenen
  Peer, wenn sein einziges Token vor Ablauf der Frist widerrufen wurde (Verbindung zu
  statt 403); in Go konnte der Timer knapp nach dem Stoppen noch feuern. Jetzt gilt
  die Frist nur bis zur Zulassung (8.10).
- Interop: Der Server merkt sich Widerrufe über Verbindungen hinweg; jede Kombination
  braucht darum ein eigenes Token.

Im Code geprüft (Phase 3, Schritt 3.6, 2026-12-20):
- Audit-Log (9.3, 11.4, 13.3) in allen drei Sprachen mit denselben Bytes gegen
  `vectors/audit.json`: Pseudonyme, 23 Adressen (Schreibweise und Kürzung, auch
  führende Nullen, `::1.2.3.4`, Zonen), 5 Einträge und ein Ablauf von 16 Schritten
  (Rate-Limit mit `dropped`, Kürzen nach 7 und Löschen nach 30 Tagen). Go (`netip`) und
  Rust (`std::net`) parsen wie der eigene Parser in TS.
- Einträge aus echten Verbindungen: 403, verbotenes NOTIFY, Token eines fremden Roots,
  Frist der Zulassung, Handshake-Rate, Länge 0 und kaputter Frame. Interop: Jeder
  Server schreibt sein Log auf die Platte, TS liest die Dateien von TS, Go und Rust
  (3/3).
- Gefunden im Interop: „Phase 2“ scheiterte einmal im Profil `pq` (Go → Go), weil die
  Prüfungen davor über 10 Handshakes pro Sekunde und IP brauchten; der Server wies nach
  9.2 zu Recht ab. Der Lauf wartet jetzt ein Fenster ab. Ein Eintrag `rejected rate`
  hätte den Grund sofort gezeigt.

Abnahme Phase 3 (PLANUNG 5.3, 2026-12-20, Profil `classic`, `interop/run.ts`):
- Beispiel aus 8.9 in allen 9 Kombinationen: Token mit `group("admins")`, `right("echo")`
  und Ablauf, beim Knoten `group_prefix("admins", "contacts.")` und
  `group_right("admins", "lb.addrs")`; `contacts.put`, `lb.addrs` und `echo` erlaubt,
  `callback` 403.
- Token mit `!=` (Blockversion 6): jeder Server lehnt es mit `precheck:version` ab
  (8.2), gibt kein Manifest und schließt nach der Frist; im Audit-Log aller drei
  Sprachen derselbe Eintrag. Der Admin kann ein solches Token nicht erzeugen.
- Sicherheitstests (PLANUNG 8.6) über die gemeinsamen Vektoren in allen drei Sprachen:
  Matrix der Policies (`authorizer.json`, `tokens.json`), Token eines anderen Peers,
  abgelaufen, eingeschränkt, widerrufen (`revocation.json`), Müll-Bytes, zu groß, zu
  viele Blöcke (`token-precheck.json`), teure Regeln und Zeitgrenze (S4), geschlossener
  Modus (S2).
- Ohne Rechte mit der Standardfrist: kein Manifest, geschlossen nach 9997–10 022 ms
  (beim Peer gemessen ab dem Ende des Handshakes, dazu die Laufzeit).
- Warme Verbindung mit einem Token: Handshake 240 statt 222 Byte (+18, wie in 4
  berechnet; das Kriterium hat keine Reserve), je 4 Nachrichten wie ohne Token, kein
  `$token`.

Im Code geprüft (Phase 3b, Schritt 3b.0, 2026-12-20):
- Knoten aus `node.json` (11.4) in allen drei Sprachen (`nodeFromConfig`): Roots und
  eigener Root, Modus, `access.datalog`, alle Grenzen samt `admissionS`, Speicher
  `tokens/`, `revocations/`, `audit/`; gespeicherte Widerrufe gelten nach dem Neustart
  vor dem ersten Aufruf. Interop: jeder Server nur mit `--config`, Beispiel 8.9 in 9/9
  Kombinationen, ohne Token nach 1 s getrennt (`admissionS: 1`), danach ein Token in
  `tokens/` und ein gültiges `audit/`.
- `idleTimeoutS = 0` heißt „nie“; die Bibliotheken drücken das verschieden aus (TS 0,
  Go negativ, Rust `None`), `nodeFromConfig` übersetzt es.
- Fest und nicht in `node.json`: Größe des Token-Speichers (10 000), Rate des
  Audit-Logs (100/s), Abfrageintervall der Widerrufe (15 min).

Im Code geprüft (Phase 3b, Schritt 3b.1, 2026-12-21):
- `admin.status`, `admin.peers` und `admin.log` in allen drei Sprachen, mit `live`.
  `admin.log` liest die Tagesdateien; Lesen und Anmelden für `live` ohne Lücke.
  Interop: Jeder Server mit `--config` bietet die Methoden an; mit einem Token
  `right_prefix("admin.")` antworten alle 9 Kombinationen gleich (Stand, Verbindung des
  Aufrufers, 6 Einträge im Log).

Im Code geprüft (Phase 3b, Schritt 3b.2, 2026-12-21):
- Schreibende Admin-API (11.1) in allen drei Sprachen, IDs 43–54; Änderungen wirken
  sofort und stehen nach dem Neustart noch in `node.json`, `access.datalog` und
  `held/`. Übernahme-Schutz im Authorizer (`adminRemote`, nur `right($m)`). Interop mit
  `adminRemote: true`: mit `right_prefix("admin.")` sind `admin.roots.ls` und
  `admin.config.set` 403, mit einem Token, das sie mit `right("…")` nennt, erlaubt; alle
  9 Kombinationen und der Neustart geben dieselben Zeilen.
- Go und Rust schreiben die Schlüssel von `node.json` alphabetisch, TS behält die
  Reihenfolge (11.4 erlaubt beides).
- Unter Last (volle Test-Suite, Interop parallel) überschritt die Datalog-Auswertung
  einzelne Male die 5 ms Wanduhr-Zeit und gab ein falsches 403; die Tests setzen
  `datalogTimeMs` auf 1000.

Im Code geprüft (Phase 3b, Schritt 3b.3, 2026-12-21):
- Lokaler Transport (11.1) in allen drei Sprachen mit demselben Handshake: Windows Named
  Pipe (Go über `golang.org/x/sys/windows`, Rust über `tokio::net::windows::named_pipe`
  ohne weiteres Paket, TS über `node:net`), sonst Unix-Socket. Ein frischer Knoten ohne
  Roots: über das Netz sind `admin.roots.add` und `admin.config.set` auch mit einem Token
  des eigenen Roots 403, lokal ohne Token erlaubt; der neue Root gilt sofort über das
  Netz. Ein Client, der einen anderen Knoten erwartet, scheitert im Handshake; ein
  zweiter Knoten auf derselben Adresse startet nicht. Interop: alle 9 Kombinationen
  fügen lokal einen Root hinzu und entfernen ihn, mit derselben Zeile.
- Die Pipe in Go ist selbst gebaut (überlappende Ein-/Ausgabe); eine während eines
  Vorgangs neu gesetzte Frist wirkt erst beim nächsten. Reicht, weil Fristen nur im
  Handshake gesetzt werden.
- In Rust trägt die Verbindung jetzt einen beliebigen Byte-Strom; kein messbarer
  Unterschied.

Im Code geprüft (Phase 3b, Schritt 3b.4, 2026-12-21):
- Prüfung gegen Schemas (7.2) in allen drei Sprachen mit denselben 60 Vektoren; der
  Knoten prüft `args` nach der Berechtigung und sendet `ERROR 400` mit Pfad. Über das Netz
  ohne Recht 403 auch mit falschen Argumenten, lokal 400. Beschreibungen der 15
  Admin-Methoden: 1940 Byte, in allen Sprachen dieselben Bytes; im Interop ist der Hash
  von `$describe` bei allen 9 Kombinationen gleich.

Im Code geprüft (Phase 3b, Schritt 3b.5, 2026-12-21):
- `alligator-admin node …` (TS) gegen frische Knoten in JS, Go und Rust: Root, Identität
  des Admins, Token `right_prefix("admin.")` und Knoten nur mit der Befehlszeile; lokal
  ohne Token Roots, Gruppen, Konfiguration (mit Verstoß gegen das Schema), Tokens und
  Widerrufe; über das Netz lesen erlaubt, `admin.roots.add` 403 (Übernahme-Schutz). Die
  Ausgaben sind in allen drei Sprachen gleich.
- Mehr als 10 lokale Befehle pro Sekunde ließen den Handshake still scheitern, weil die
  lokalen Verbindungen zusammen wie eine Adresse zählten; daher 9.2 und 11.1 in 0.35.

Im Code geprüft (Phase 3b, Schritt 3b.6, 2026-12-21):
- `admin.privacy.export` und `.delete` (13.4) in allen drei Sprachen: Peer mit zwei
  Tokens und einem verbotenen Aufruf, Auskunft, ein Token widerrufen, Löschung (2
  Tokens, 1 Widerruf bleibt), danach 403 auf derselben Verbindung; Löschen wiederholbar.
  Revocation-IDs direkt aus dem Protobuf, gleich denen der Biscuit-Bibliotheken.
- `alligator-admin node privacy export|delete` gegen Knoten in JS, Go und Rust mit
  gleichen Zeilen; nach der Löschung legt der Admin sein Token wieder vor (kein
  Widerruf).

Im Code geprüft (PLANUNG RF26, 2026-12-24), in allen drei Sprachen gleich
(`privacy-stores.test.ts`, `privacy_stores_test.go`, `privacy_stores.rs`):
- Ein Peer steht in jedem Speicher eines Knotens: Die Auskunft nennt jeden, die Löschung sagt, was
  weg ist und was bleibt. Danach nennt keine Datei des Knotens die Peer-ID, außer den gezählten.
- Eine gescheiterte Verbindung steht mit ihrer Adresse in der Auskunft und ist nach der Löschung weg.
- Ein Test liest den Quelltext: Jede Stelle, die Dateien schreibt, und jede Tabelle nach Peer-ID,
  Bytes oder Text muss mit einer Begründung in seiner Liste stehen. Er sieht nur Felder und
  benannte Typen, keine Tabellen, die eine Funktion für sich hält.
- Gescheiterte Prüfungen der DHT je IP-Adresse sind 1 h nach der letzten vergessen, der Kontakt mit
  seiner Pause nicht (seit 0.131). `vectors/dht-check.json` gibt mit und ohne dieses Vergessen dieselben
  Antworten.

Im Code geprüft (Abnahme Phase 3b, 2026-12-21, Profil `classic`,
`admin/src/abnahme.test.ts`):
- Frischer Root und drei frische Knoten (JS, Go, Rust) nur mit `alligator-admin`: Token
  ausstellen, `echo` erlaubt, Widerruf an jeden Knoten, danach `403`.
- Übernahme-Schutz: über das Netz mit `right_prefix("admin.")` sind `admin.roots.*` und
  `admin.config.set` `403`, Lesen geht.
- 19 Aufrufe aller 17 `admin.*`-Methoden über den lokalen Transport mit denselben
  CBOR-Bytes in allen drei Sprachen (ohne die Felder aus 11.1 „Gleiche Antworten“),
  auch Codes, Meldungen und `$describe`; jede Methode mit ungültigen Argumenten
  `400 args[0]: …`. Gefunden: `admin.roots.remove` mit ungültiger Root-ID gab in JS 404
  statt 400 (behoben, 11.1).
- Volles Interop in beiden Profilen danach unverändert grün (18/18).

Im Code geprüft (Phase 4b, Schritt 4b.6, 0.76, 2026-12-21), in einer Docker-Testumgebung
mit echtem NAT (`node interop/docker-nat.ts`: ein Container mit Network-Namespaces,
öffentliches Netz mit Relay R in Go und Helfern H1 in Rust und H2 in TS, zwei private
Netze hinter `iptables` MASQUERADE, `miniupnpd` in NAT2), dazu in TS, Go und Rust je ein
Test mehr für 8.10 und in Go und Rust je eine Prüfung mehr für `node.nat.sync`:
- Endpunktunabhängiges NAT: A Go → B Rust und A Rust → B Go verbinden sich über R und
  dann direkt (Hole Punching in 8 bis 14 ms nach dem Relay); `echo` geht direkt.
- Symmetrisches NAT (`--random-fully`): A Go → B Rust bleibt nach 3 Versuchen beim Relay,
  `echo` geht weiter darüber.
- A TS → B Go und A Go → B TS: über das Relay; TS punktet nicht (`404`).
- Port-Mapping: B in Rust, Go und TS mit `"portMapping": true` hinter NAT2 bekommt die
  Weiterleitung von `miniupnpd`, A wählt B direkt über die öffentliche Adresse an, beim
  Beenden ist die Weiterleitung wieder weg.
- Gefunden und behoben: B verwarf `node.nat.sync` (Authorizer bei `NOTIFY`, 12.4); B kannte
  hinter NAT seine öffentliche IP nicht (12.4, D5); Go lauschte auf `0.0.0.0` über beide
  Protokolle und verlor die IPv4-Kandidaten (12.4); ein Knoten im geschlossenen Modus
  trennte nach 10 s seine eigene Verbindung zum Relay (8.10); `alligator run` löschte bei
  Strg+C die Weiterleitung nicht (12.2).

Im Code geprüft (Phase 4b, Schritt 4b.6b, 0.77, 2026-12-21), in TS 3 Tests mehr und in der
Docker-Umgebung aus 4b.6 (11 Szenarien grün):
- Endpunktunabhängiges NAT: A TS → B Go, A Go → B TS, A TS → B Rust und A TS → B TS
  verbinden sich über R und dann direkt (Hole Punching in 39 bis 93 ms nach dem Relay,
  mit Probe); `echo` geht direkt. Go ↔ Rust unverändert direkt.
- Symmetrisches NAT: A TS → B Go bleibt nach 3 Versuchen beim Relay (15 s), `echo` geht
  weiter darüber.
- Loopback (Windows und Linux): A und B in TS über ein Relay in TS, dann direkt über die
  Adressen zum Lauschen; A ist der Noise-Initiator, die Relay-Verbindung schließt sanft.
  `node.nat.punch` über TCP gibt `403`; Regeln für Kandidaten und Ziele.
- Vorher geprüft: Simultaneous Open mit Node 24 unter Linux geht, wenn fremde SYN still
  verworfen werden; auf Loopback und unter Windows nicht (sofort RST bzw.
  `ECONNREFUSED`). Vom selben Port gehen unter Linux mehrere Verbindungen zugleich, unter
  Windows nur eine (`EADDRINUSE`); nach dem Schließen ist der Port in beiden sofort wieder
  nutzbar.
- Gefunden und behoben: Eine späte Verbindung von B an As Port zum Lauschen hing nach dem
  Gewinn bis zur Handshake-Frist; A schließt solche Verbindungen jetzt bis zur Frist
  (12.4).

Im Code geprüft (Phase 4b, Schritt 4b.6d, 0.78, 2026-12-21), in TS, Go und Rust je ein
Test mehr und 68 Konfig-Vektoren (4 neue):
- `"nat": {"dialback": false, "punch": false}`: `node.nat.observed` geht, `node.nat.dialback`
  und `node.nat.punch` geben `404`; Hole Punching selbst ist nicht bereit (TS).
- `"nat": false` entfernt jetzt auch `node.nat.punch`.
- Vektoren: einzelne Einträge, unbekannter Eintrag (`nat.<name>` `unknown`), falscher Typ
  (`nat.<name>` `type`), Liste statt Objekt (`nat` `type`); die geprüfte Konfiguration
  zeigt `nat` immer als Objekt.
- Gefunden (offen, 4b.7): In Go schließt die Relay-Verbindung nach erfolgreichem Hole
  Punching erst nach der Frist von 5 s (sanftes Schließen nach 6.6), in TS sofort.
- Behoben (2026-12-22): Go schließt die weitergeleitete Verbindung nach erfolgreichem Hole
  Punching jetzt wie TS und Rust sofort, sobald nichts mehr offen ist. Die Verzögerung bis
  zum Deckel von 5 s kam aus dem Relay-Knoten (Go): Seine Handler warteten beim Aufräumen
  auf ein Lesen, das erst beim harten Schließen endete. Der Befund aus 4b.6d ist damit
  erledigt.

Im Code geprüft (Phase 4b, Schritt 4b.6c, 0.79, 2026-12-21), in TS, Go und Rust je ein
Test mehr (Helfer je Kandidat) und erweiterte Tests für Kandidaten; Docker-Umgebung aus
4b.6 mit IPv6 (PLANUNG J8), 21 Szenarien grün:
- IPv4 hinter symmetrischem NAT, IPv6 hinter einer Firewall ohne NAT (herein nur
  `ESTABLISHED,RELATED`): A Go → B Rust, A Rust → B Go, A TS → B Go, A Go → B TS und
  A Rust → B TS verbinden sich über R (IPv4) und dann direkt über IPv6
  (`[2001:db8:2::10]:…`), Hole Punching in 9 bis 242 ms; `echo` geht direkt. Kommt das
  erste SYN von B vor dem von A an der Firewall von A an, verwirft sie es, und TCP
  wiederholt es nach 1 s: dann rund 1 s.
- Firewall verwirft alles Eingehende über IPv6: A Go → B Rust bleibt nach 3 Versuchen beim
  Relay (15 s), `echo` geht weiter darüber.
- Erreichbarkeit: B mit H1 und H2 über IPv6 und R über IPv4 meldet in Go, Rust und TS
  `private` (der IPv4-Kandidat sieht nur R und bleibt ungeprüft, J5); mit Port 4100 von
  Hand freigegeben meldet B (Rust) `public`, und A wählt B direkt über IPv6 ohne Relay.
- Die 11 Szenarien aus 4b.6 und 4b.6b bleiben grün; R, H1 und H2 lauschen jetzt auf
  beiden Familien mit demselben Port.
- Gefunden und behoben: Lauschen auf `::` war in allen drei Sprachen dual-stack (Go auch
  auf `0.0.0.0` ohne Hole Punching), ein zweiter Eintrag mit demselben Port scheiterte
  (J1); Rust kannte für `::` keine eigene IPv6-Adresse (J2); die Erreichbarkeit fragte
  IPv6-Kandidaten bei Helfern über IPv4 (`403`) und blieb `unknown` (J5); Kandidaten mit
  Ports der anderen Familie (J6). In der Testumgebung legte jedes `nattest init` ein
  weiteres Token in `held/` ab; nach 9 Läufen im Debug-Container passte es nicht mehr in
  die 8 Plätze des HELLO und jeder Handshake scheiterte; `init` leert `held/` jetzt.
- Gefunden (offen, Protokoll): Ein Wählender, der nach dem Handshake 10 s lang nichts
  sendet, wird von einem Annehmenden im geschlossenen Modus getrennt, auch wenn sein HELLO
  gültige Tokens nennt: Der Annehmende darf `$token` erst nach der ersten
  Transport-Nachricht des Wählenden holen (B7) und trennt nach der Frist (8.10). In der
  Testumgebung traf das B (Go) bei H2 (TS) beim ersten Kontakt, etwa jeden zweiten Lauf,
  je nachdem, ob die Relay-Reservierung zufällig vorher eine Nachricht auslöste. Die
  Treiber rufen nach `connect` jetzt `$manifest` auf, wie eine Anwendung, die die
  Verbindung benutzt. Vorschlag: Der Wählende sendet direkt nach dem Handshake eine leere
  Nachricht (PAD), wenn sein HELLO Token-Refs nennt.

Im Code geprüft (Phase 4b, Schritt 4b.7, 0.80, 2026-12-22), Abnahme von Phase 4b: Messung in
der Docker-Umgebung aus 4b.6 (PLANUNG AM1–AM6), alle 21 Szenarien grün, gemessen nach dem
Go-Fix für das Schließen der Relay-Verbindung (R ist Go). Gezählt bei A, dem Wählenden, im
Namensraum von A: Bytes auf der Leitung mit IP- und TCP-Köpfen, beide Richtungen zusammen.
A und B halten ihre Reservierung bei R schon; Profil `classic`; je Szenario ein Lauf.
„Bis Relay“: Wählen über das Relay und ein `echo`; „bis direkt“: Hole Punching und ein
`echo`, direkt oder (wenn es scheitert) über das Relay.

| Szenario | bis Relay ms | über R | bis direkt ms | über R | zu B | Rest | direkt |
|---|---|---|---|---|---|---|---|
| eim: A Go → B Rust | 33 | 4324 | 17 | 1688 | 2342 | 148 | ja |
| eim: A Rust → B Go | 145 | 4084 | 12 | 1554 | 2156 | 148 | ja |
| sym: A Go → B Rust | 17 | 3762 | 15013 | 3598 | 900 | 500 | nein |
| eim: A TS → B Go | 30 | 3624 | 40 | 3164 | 2156 | 148 | ja |
| eim: A Go → B TS | 68 | 3592 | 55 | 1554 | 1970 | 296 | ja |
| eim: A TS → B Rust | 51 | 3946 | 51 | 3216 | 1970 | 148 | ja |
| eim: A TS → B TS | 65 | 3486 | 93 | 3164 | 1970 | 296 | ja |
| sym: A TS → B Go | 32 | 3454 | 15090 | 9234 | 900 | 1252 | nein |
| ip6 fw: A Go → B Rust | 66 | 4566 | 36 | 1606 | 2536 | 292 | ja |
| ip6 fw: A Rust → B Go | 28 | 3876 | 10 | 1554 | 2536 | 292 | ja |
| ip6 fw: A TS → B Go | 38 | 3820 | 234 | 3232 | 2534 | 292 | ja |
| ip6 fw: A Go → B TS | 29 | 3592 | 69 | 1570 | 2616 | 440 | ja |
| ip6 fw: A Rust → B TS | 62 | 4028 | 57 | 1570 | 2616 | 440 | ja |
| ip6 verwirft alles: A Go → B Rust | 34 | 3928 | 15017 | 3464 | 2100 | 916 | nein |

- Bis zur Verbindung über das Relay: 17 bis 145 ms und 3,5 bis 4,6 kB, alles über R
  (`node.relay.connect`, Noise-Handshake mit B durch das Relay, ein `echo`).
- Bis zur direkten Verbindung: Hole Punching in 10 bis 93 ms, einmal 234 ms (A in TS über
  IPv6). Über R 1,6 bis 1,7 kB (`node.nat.punch`, `node.nat.sync`, Schließen der
  Relay-Verbindung), mit A in TS 3,2 kB, weil TS vorher über eine Probe-Verbindung zu R die
  Adresse seines Ports X erfragt (X1). Direkt zu B 2,0 bis 2,6 kB (Handshake, `echo`,
  Schließen). Rest 148 bis 440 B an andere Adressen, vermutlich Versuche an weitere
  Kandidaten von B, die nicht erreichbar sind (nicht einzeln geprüft).
- Zusammen vom Wählen bis zur direkten Verbindung: 38 bis 272 ms und 7,4 bis 9,9 kB.
- Scheitert das Hole Punching (symmetrisches NAT, IPv6-Firewall verwirft alles): nach 3
  Versuchen 15,0 bis 15,1 s; über R 3,5 bis 3,6 kB, mit A in TS 9,2 kB (je Versuch eine
  neue Probe von X); 0,9 bis 2,1 kB SYNs zu B, die nicht ankommen; Rest 0,5 bis 1,3 kB.
- Die Werte schwanken zwischen Läufen um einige Dutzend ms: Ein Probelauf vor dem Go-Fix
  ergab 23 bis 74 ms bis zum Relay und Bytes innerhalb von etwa 10 % dieser Tabelle.

Im Code geprüft (Phase 4c, Schritt 4c.10, 0.125, 2026-12-23), Gäste am Relay (12.3) in derselben
Umgebung (`node interop/docker-nat.ts invite`, jetzt 69 Szenarien, PLANUNG „Erledigt 4c.10“), in
beiden Profilen. Das Relay läuft dabei in Go, Rust und TS:

- Ohne jedes Recht beim Relay gelingt das Einlösen über ein Relay mit `guests`; danach ruft B die
  Methoden der Einladung auf, auch länger als die Frist der Zulassung (10 s). Mit Hole Punching
  endet B direkt und braucht das Relay nicht mehr: Aufrufe gehen weiter, nachdem es beendet ist.
- Bytes bei B vom Lesen der Einladung bis zum ersten Aufruf: 4,3 bis 4,9 kB in `classic`, 36,2 bis
  36,7 kB in `pq`; mit eigenem Recht 7,2 bis 9,2 und 50,1 bis 52,1 kB, weil dann Token und Manifest
  dazukommen. Bis zum ersten direkten Aufruf über R 7,7 bis 9,2 und 39,4 bis 44,4 kB.
- Ohne `guests` nennt B den Grund nach 10,0 bis 10,2 s (Frist der Zulassung beim Relay). Ist A nicht
  am Relay, erfährt B das mit eigenem Recht sofort.
- Ein fünfter Gast von derselben Adresse bekommt `relay busy`, ein Peer mit Recht kommt weiter durch,
  auch wenn die Versuche der Gäste aufgebraucht sind. Nach 256 KiB endet die Verbindung eines
  Gastes, nach 180 s ebenso; ein neuer Aufruf baut sie wieder auf.
- Fünf Fehlversuche eines Gastes (verbraucht, falsch, abgelaufen) sperren über das Relay nur weitere
  falsche Codes. Über eine direkte Adresse sperren sie auch einen gültigen.

Im Code geprüft (PLANUNG RF17, 2026-12-24), in allen drei Sprachen gleich, nur auf `127.0.0.1`
(`guests.test.ts`, `guests_test.go`, `guests.rs`): Wer eine Einladung zweimal gleich nacheinander
annimmt, bekommt beide Male den Grund des Relays, mit und ohne `guests`.

Im Code geprüft (Phase 4c, Schritt 4c.9, 0.116, 2026-12-23), Abnahme von Phase 4c in der
Docker-Umgebung aus 4b.6 (`node interop/docker-nat.ts invite`, PLANUNG „Erledigt 4c.9“): 54
Szenarien, alle grün, in TS, Go und Rust und beiden Profilen. A lädt ein und sitzt hinter einem
NAT mit Reservierung bei R (Go); B sitzt hinter einem anderen NAT, hat beim Relay nur
`right("node.relay.connect")` und kennt sonst nur den Text der Einladung.
Gemessen vom Lesen der Einladung bis zur Antwort des ersten erlaubten Aufrufs; der Knoten von B
läuft schon. Bytes auf der Leitung bei B, mit IP- und TCP-Köpfen, beide Richtungen. „Bis direkt“:
ein neuer Knoten, der von selbst mit Hole Punching beginnt, bis zum ersten direkten Aufruf.
„Portfreigabe“: A ist direkt erreichbar, ohne Relay. Mittlerer von je drei Läufen, einer nach dem
andern, Rust mit Optimierung.

| A (lädt ein) → B | Relay `classic` ms / Bytes | Relay `pq` ms / Bytes | bis direkt `classic` / `pq` ms | Portfreigabe `classic` ms / Bytes | Portfreigabe `pq` ms / Bytes |
|---|---|---|---|---|---|
| Go → Go | 10 / 7300 | 15 / 50294 | 12 / 19 | 6 / 3904 | 8 / 30132 |
| Go → Rust | 9 / 7752 | 15 / 50698 | 14 / 18 | 4 / 3870 | 8 / 30174 |
| Go → TS | 70 / 8630 | 126 / 51626 | 96 / 153 | 40 / 4928 | 76 / 31372 |
| Rust → Go | 9 / 7608 | 16 / 50440 | 10 / 17 | 4 / 3788 | 7 / 29864 |
| Rust → Rust | 9 / 7822 | 13 / 50820 | 12 / 16 | 4 / 4578 | 6 / 29934 |
| Rust → TS | 67 / 8234 | 110 / 51392 | 100 / 164 | 54 / 4624 | 69 / 31238 |
| TS → Go | 32 / 8690 | 62 / 52064 | 72 / 92 | 30 / 4724 | 55 / 31574 |
| TS → Rust | 29 / 8880 | 64 / 52534 | 68 / 90 | 28 / 4736 | 55 / 31736 |
| TS → TS | 89 / 8156 | 156 / 51512 | 159 / 223 | 65 / 4382 | 116 / 31248 |

- Länge: über das Relay 182 Zeichen (`classic`) und 291 (`pq`), mit Portfreigabe 118 und 172;
  die Grenze ist 300. Je Einladung eine Adresse.
- Über das Relay in `classic` 9 bis 89 ms und 7,3 bis 8,9 kB, in `pq` 13 bis 156 ms und 50,3 bis
  52,5 kB. Darin ist das Abrufen des statischen Schlüssels von A über eine eigene Verbindung (4.1).
- Bis zum ersten direkten Aufruf in `classic` 10 bis 159 ms, in `pq` 16 bis 223 ms; über R 9,3 bis
  13,1 kB und 47,0 bis 55,0 kB, direkt zu A 3,4 bis 4,4 kB und 18,6 bis 19,9 kB.
- Mit Portfreigabe in `classic` 4 bis 65 ms und 3,8 bis 4,9 kB, in `pq` 6 bis 116 ms und 29,9 bis
  31,7 kB.
- Die Zeiten sind vor allem Rechenzeit: Das Netz im Container hat fast keine Laufzeit, in echten Netzen
  kommen die Umläufe dazu. Paare mit TS sind langsamer; TS lief je Szenario in einem neuen Prozess.
- B ruft danach nur die Methoden der Gruppe auf, alles andere `403`. Verbrauchte, abgelaufene
  und falsche Codes: `403` `invite`; derselbe Peer bekommt sein Token wieder. Nach 5
  Fehlversuchen über ein Relay `429` für alle Peers über dieses Relay, auch mit gültigem Code
  (seit 0.125 nur noch für falsche Codes, 9.2); über die direkte Adresse geht es weiter.
- Bei symmetrischem NAT bleibt alles beim Relay und funktioniert.

Im Code geprüft (Phase 4c, Schritt 4c.6b, 0.94, 2026-12-22), in TS, Go und Rust je mit
eigenen Tests (`invite-devices.test.ts`, `invite_devices_test.go`,
`rust/tests/invite_devices.rs`) und über Kreuz, je Profil mit drei Knoten H, L und B:
- H lädt L mit `device` ein: beide haben den Root des anderen mit Bereich `visitors` in
  `roots` und das andere Gerät in `invites/devices`; `admin.invites.devices` zeigt es.
- H lädt B ein (`mutual`, 1 h): `anywhere` ist ohne Angabe gesetzt, B bekommt `devices`
  mit L und schreibt es in `.from`; B ruft mit H's Token auch bei L auf.
- C löst bei H und L ein; der Widerruf auf L wirkt sofort auch auf H. Meldungen von
  Peers, die keine eigenen Geräte sind: `403` `not an own device`.
- H gestoppt: B erneuert bei L und bekommt ein Token von L's Root mit `devices` = H, das
  bei L gilt; L hat dafür einen eigenen Datensatz.
- Ein Widerruf auf L, während H gestoppt ist, wartet (`waiting` 1) und geht beim nächsten
  Kontakt hinaus.
- „H verloren“ auf L: `revoked` 1, `waiting` 0 (B sofort benachrichtigt), `roots` leer,
  H als verloren markiert; B widerruft sein Gegen-Token für H und trägt H in `.from` als
  `lost` ein. Ein zweites Mal `400` `device already lost`, ein Nicht-Gerät `404`
  `unknown device`. H mit eigener Identität und eigenen Tokens kann L nicht mehr als
  verloren melden und B nichts mehr melden.
- Interop (`interop/devices.ts`): drei echte Knoten in den Drehungen (H, L, B) = (ts, go,
  rust), (go, rust, ts), (rust, ts, go) in beiden Profilen, 48 Prüfungen.
- Befund (PLANUNG IG5): L kennt `valid-s` von H nicht und rechnet mit 90 Tagen. Befund
  (IG9): Im geschlossenen Modus ließe ein Kontakt das andere Gerät ohne Token nicht zu;
  eigene Geräte und einladende Knoten sind darum zugelassen (ohne Rechte). Befund (IG13):
  L kennt nur seine eigenen Kontakte.

Im Code geprüft (Phase 4c, Schritt 4c.6, 0.86, 2026-12-22), in TS, Go und Rust je mit
eigenen Tests (`invite-renew.test.ts`, `invite_renew_test.go`, `rust/tests/invite_renew.rs`)
und über Kreuz:
- In beiden Profilen mit `valid-s` 1 h: frisch gibt `node.invite.renew` `403` `not due`,
  auch mit `token-ref`; ein falsches Argument `400` `[? token-ref]`; B erneuert noch nicht.
- Mit A's Einlösung im letzten Drittel (15 von 60 Minuten übrig) und B's Uhr 45 Minuten
  vor erneuert B von selbst über die offene Verbindung: das alte Token ist samt `.root`
  und `.from` aus `held/` weg, das neue hat die Gruppe `visitors` und eine Frist von gut
  einer Stunde, der Datensatz bei A hat zwei Tokens. Gleich danach kein zweiter Versuch.
  Über eine neue Verbindung mit dem neuen Token geht echo.
- Ein fremdes Token (anderer Root, bei A zugelassen): `403` `no redemption`.
- `admin.invites.revoke` gibt 2 Einträge (altes und neues Token), danach `403` `no
  redemption`.
- Interop (`interop/invite.ts`), alle 9 Paare in beiden Profilen, 180 Prüfungen: zusätzlich
  zu früh `403` `not due`; mit A's Datensatz im letzten Drittel ein neues Token derselben
  Root-ID, zwei Tokens im Datensatz, echo mit dem neuen Token.
- Befund (PLANUNG IR2): B kann mehrere Tokens von A halten; darum `[? token-ref]`.
  Befund (IR7): `Code()` von biscuit-go lässt den ersten Block aus; Go liest die Frist aus
  `String()`. Befund (IR9): Im Profil `pq` braucht jeder neue Client ohne den statischen
  Schlüssel bis zu drei Handshakes (4.1); der Interop-Test kam so über 10 Handshakes pro
  Sekunde (9.2) und setzt bei A `handshakeRate` 100.

Im Code geprüft (Phase 4c, Schritt 4c.5, 0.85, 2026-12-22), in TS, Go und Rust je mit
eigenen Tests (`invite-confirm.test.ts`, `invite_confirm_test.go`,
`rust/tests/invite_redeem.rs`) und über Kreuz:
- Hook der Bibliothek: Er sieht B mit Peer-ID, Notiz und Gruppen; nach dem Ja ruft B
  sofort die Gruppe auf. B
  erneut: keine zweite Frage. Nein gibt B `403` `invite`, die Nutzung bleibt.
- Admin-API mit kurzer Wartezeit (0,4 s bzw. 1,5 s): ohne Antwort `403` und Audit genau
  `declined <id>`; `admin.invites.pending` zeigt die wartende Einlösung mit Peer,
  `.confirm` mit fremder Peer-ID gibt `404` `no waiting redemption`, mit kaputter ID
  `400`, mit der richtigen lässt es durch; danach ist `pending` leer.
- Gegeneinladung in beiden Profilen: B hat einen Datensatz mit Bit `mutual` und einer
  Einlösung für A, A hat das Token in `held/` mit `.root` und ruft damit über eine eigene
  Verbindung echo bei B auf (eine andere Methode `403`); erneutes Annehmen nutzt denselben
  Datensatz; ohne Bit `back: false`; `back-groups` außerhalb von `invite.groups` `400`
  `back-groups[0]: scope`; scheitert das Einlösen (Einladung aufgebraucht), ist das neue
  Gegen-Token widerrufen und sein Datensatz weg.
- `back` bei A: falscher Holder `400` `back rejected: holder`, falsche Root-ID
  `back rejected: root`, falsche Form `back must be [root-id, token-result]`, alle ohne
  Nutzung; richtig `ok` und in `held/`.
- `vectors/schema.json`: `admin.invites.pending`, `.confirm` und `.accept` mit
  `back` (jetzt 25 Beschreibungen).
- Interop (`interop/invite.ts`), alle 9 Paare in beiden Profilen, 162 Prüfungen: zusätzlich
  `back-groups` ohne Bit übergangen, `confirm` mit `mutual` über `pending` und `confirm`,
  A ruft mit dem Gegen-Token `node.load.get` bei B auf
  (`admin.status` `403`), Ablehnen gibt B `403` `invite`, `back` mit falschem Holder `400`.
- Befund (PLANUNG IC1): Ein Token trägt seinen Root-Schlüssel nicht; `back` braucht die
  Root-ID. Befund (IC8): Jedes Annehmen lässt eine Verbindung offen; mehrmaliges Annehmen
  kann die 4 Verbindungen je Peer (9.2) belegen. Befund (IC9): Ein Root mit Bereich gibt
  nie `admin.*` frei (8.5), auch nicht mit dem Gegen-Token.

Im Code geprüft (Phase 4c, Schritt 4c.4, 0.84, 2026-12-22), in TS, Go und Rust je mit
eigenen Tests (`invite-redeem.test.ts`, `invite_redeem_test.go`,
`rust/tests/invite_redeem.rs`) und über Kreuz:
- In beiden Profilen: B nimmt an und ruft über die Verbindung des Einlösens sofort die
  Methode der Gruppe auf (zugelassen ohne `$present`), eine andere gibt `403`; `held/`
  hat das Token und `.root` mit der Root-ID; der Datensatz hat keine Nutzung mehr und eine
  Einlösung. B erneut: dasselbe Token, keine zweite Einlösung. Im Profil `pq` gelingt der
  erste Kontakt ohne `static-ek` in der Einladung.
- C mit dem aufgebrauchten, einem zufälligen, einem abgelaufenen und einem gelöschten
  Code: jedes Mal `403` `invite`. Nach diesen 5 Fehlversuchen gibt auch ein gültiger Code
  von derselben IP `429`. Falsche Argumente (15 Byte, keine, 40 Byte) geben `400`.
- Vier gleichzeitige Einlösungen einer Einladung mit `uses: 1`: genau eine gelingt, drei
  bekommen `403`.
- Ruhende Frist: Mit `admissionS` = 1 und einem Einlösen, das 1,5 s dauert, bleibt die
  Verbindung offen und ist danach zugelassen. Die HELLO-Payloads beider Seiten enthalten
  den Code nicht. Das Audit-Log hat genau `invite` mit `ok <id>`.
- `admin.privacy.export` zeigt die Einlösung; `admin.invites.revoke` gibt 1 Eintrag, die
  offene Verbindung bekommt danach `403`, der erledigte Datensatz ist gelöscht, ein zweiter
  Widerruf gibt `404`. `admin.privacy.delete` eines anderen Peers entfernt seine
  Einlösung und meldet `deleted.invites` = 1 und `retained.revocations` = 1.
- Ohne `invite` und über den lokalen Transport gibt `$invite` `404`.
- `admin.tokens.put` mit Root-ID im Profil `pq`: ohne Root-ID `token rejected: root`,
  fremder Holder `token rejected: holder`, kaputte Root-ID `not a valid root ID`;
  gültig mit `.root`, das `.remove` mitlöscht.
- `vectors/manifest.json`: 6 gültige (IDs 2^20 − 1 und 2^21 statt bisher 2^20), 21
  ungültige (neu 2^20 und 2^21 − 1), `invalid_encode` mit den IDs 7 und 2^20; alle drei
  lehnen sie gleich ab. `vectors/schema.json`: `admin.tokens.put` mit `root-id`,
  `admin.invites.revoke` und `.accept` (jetzt 23 Beschreibungen).
- Interop (`interop/invite.ts`): A als Peer in jeder Sprache, B als laufender Knoten in
  jeder Sprache (TS, Go, `alligator run`), alle 9 Paare in beiden Profilen, 90 Prüfungen:
  B nimmt über `admin.invites.accept` an, mit B's Seed und dem Token aus `held/` ist echo
  erlaubt und eine andere Methode `403`, erneutes Annehmen gibt dieselbe Referenz, ein
  anderer Peer mit dem Code `403` `invite`.
- Befund: Rust ließ die Frist der Zulassung nach dem Einlösen weiterlaufen, bevor es B
  zuließ; bei fast abgelaufener Frist hätte der Knoten dazwischen schließen können.
  Jetzt wie in TS und Go erst zulassen, dann weiterlaufen lassen (8.10).
- Befund (PLANUNG IE13): Der bisher gültige Manifest-Fall „große IDs“ nutzte 2^20.

Im Code geprüft (Phase 4c, Schritt 4c.3, 0.83, 2026-12-22), in TS, Go und Rust gegen
dieselben Vektoren:
- `vectors/invite.json` hat `records` (2 Datensätze, einer mit allen Feldern und zwei
  Einlösungen) und `invalid_records` (13: falsche Länge, `code-hash` mit 31 Byte, keine
  oder 5 Gruppen, ungültige Gruppennamen, negative Zahl, falsche Typen, Einlösung mit 4
  Elementen oder ungültiger Peer-ID, Token mit 3 Elementen, nicht deterministisch).
- `vectors/config.json` hat 7 Fälle mehr (jetzt 81): `invite` mit und ohne `confirm`,
  `null`, alle Fehler in einem Objekt, ohne `groups`, 17 Gruppen, kein Objekt.
- `vectors/schema.json`: Beschreibungen von `admin.invites.ls`, `.create`, `.remove` und
  `.root` (jetzt 21); `vectors/audit.json`: ein Eintrag `invite`.
- Token des Einladungs-Roots in beiden Profilen: Vorprüfung, Holder, Gruppen, Ablauf und
  `node`-Check im Text des Authority-Blocks, ohne `node` mit `anywhere`, Siegel im Profil
  `pq`; ungültiger Holder, keine Gruppe, ungültiger Name und zu lange Frist werden
  abgelehnt. Widerrufseintrag des Einladungs-Roots gültig nach 8.8 (im Profil `pq` mit
  beiden Signaturen).
- Admin-API in allen drei Sprachen über das Netz: `admin.invites.root`, `root.seed` mit
  64 Hex-Zeichen, Einladungs-Root nicht in `admin.roots.ls`; zehn ungültige Eingaben von
  `.create` geben `400`; die Einladung hat Peer-ID, Flags, eine Adresse und passende
  `id`, der Datensatz enthält den `code-hash`, aber nicht den Code; `device` setzt
  `mutual` und `net`; `.ls` ohne Code; nach dem Neustart dieselben Einladungen und
  derselbe Root; `.remove` mit `404` und `400`; ein Token des Einladungs-Roots erlaubt
  die Gruppe im Bereich, nicht die außerhalb, mit fremdem `node` nichts; nach
  `admin.revocations.put` mit seinem Widerruf `403`. Ohne `invite`: `.create` und
  `.root` `400`, `.ls` leer, kein Ordner `invites/`.

Im Code geprüft (Phase 4c, Schritt 4c.2, 0.82, 2026-12-22), in TS, Go und Rust gegen
dieselben Vektoren:
- `vectors/authorizer.json` hat 2 Abläufe mehr (jetzt 11 mit 102 Schritten), mit einem
  Root mit Bereich `["chat"]` und denselben Tokens an einem Root ohne Bereich: Gruppe im
  Bereich erlaubt (`group_right` und `group_prefix`), Gruppe außerhalb `403`, `right` und
  `right_prefix("")` eines Roots mit Bereich erlauben nichts, eine Gruppe aus dem Bereich,
  die `access.datalog` auf `admin.status` abbildet, bleibt `403`, ebenso
  `admin.roots.add`; `check if node(…)` mit fremder Peer-ID `403`. Ohne Bereich erlauben
  dieselben Tokens alles bis auf den fremden `node`.
- `vectors/config.json` hat 6 Fälle mehr (jetzt 74): Roots mit Bereich, 16 Gruppen, 17
  Gruppen, alle Fehler in einem Objekt, doppelt und `classic` im Profil `pq` mit
  Bereich, `roots` kein Array.
- `vectors/schema.json`: neue Beschreibungen von `admin.roots.ls` und `.add`.
- Admin-API in allen drei Sprachen über das Netz: `admin.roots.add` mit `groups` (leer,
  doppelt, ungültig `400`), ohne `groups` bleibt der Bereich, `admin.roots.ls` mit
  Objekt, ein neuer Bereich wirkt sofort, nach dem Neustart gilt er weiter, nach
  `.remove` gilt das Token nicht mehr. `alligator node roots add … --group g` und `ls`
  im Test des Befehls.

Im Code geprüft (Phase 4c, Schritt 4c.1, 0.81, 2026-12-22), in TS, Go und Rust gegen
`vectors/invite.json` (aus Go): 9 gültige Einladungen (beide Profile, nur Peer-ID, IPv4,
Relay, eigenes Gerät mit `net`, auch mit Relay über IPv6, unbekannte Flag-Bits) werden byte-gleich erzeugt und
gelesen, mit `code-hash` und `id`; 2 lesbare, aber zu lange (16 Adressen, `net` mit 200
Byte) lehnt das Erzeugen ab; 6 Fälle zur Auswahl der Adressen; 7 Aliase (Groß- und
Kleinschreibung, Leerraum außen, Links mit `alligator://`, eigenem Schema und
`https://…#`); 34 ungültige (u. a. Leerraum innen, `static-ek`, Code mit 15 und 17 Byte,
nicht deterministisch, Ticket `alg1`, größer als 1 KB, `net` leer und 257 Byte, Frist und
Flags 2^53, `https`-Link mit der Einladung im Pfad oder in der Abfrage).
In Rust passt jede erzeugte Einladung groß geschrieben in einen QR-Code der Version 12
(Fehlerkorrektur M), bis 300 Zeichen in einen der Version 10.

Im Code geprüft (Phase 4b, Schritt 4b.5, 0.75, 2026-12-21), in Go und Rust je 2 Tests mehr,
in TS eine Prüfung:
- A und B kennen sich nur über ein Relay; nach `HolePunch`/`node_hole_punch` hat A eine
  direkte TCP-Verbindung zu B (richtige Peer-ID, `echo` geht), die über das Relay endet.
- `node.nat.punch` über TCP gibt `403`; Kandidaten mit Loopback nur bei Lauschen auf
  Loopback; Multicast, Link-local und Port 0 fallen weg; `dns`, leere Liste und 9 Einträge
  sind falsch. In TS gibt `node.nat.punch` `404`.
- Gefunden: Unter Windows darf ein Socket den Port eines Listeners nur teilen, wenn auch
  der Listener `SO_REUSEADDR` hat (sonst `WSAEACCES`); deshalb setzt der Knoten es mit
  `"nat"` auch dort.

Im Code geprüft (Phase 4b, Schritt 4b.4, 0.74, 2026-12-21), in TS, Go und Rust je 2 Tests
mehr:
- Ein Knoten mit `"relay": {"use": [...]}` und einem Token in `held/` hält eine
  Reservierung; ein Aufrufer wählt nur die Relay-Adresse (mit eigenem Token für das
  Relay) und ruft `echo`; `admin.status` zeigt das Relay als reserviert und seine Adresse
  im Record; `admin.peers` zeigt die angenommene Verbindung mit Adresse `relay` und die
  eigene zum Relay als `out`.
- Relay-Adressen zerlegen; ohne `tcp` nicht wählbar.
- `relay.use` in den Vektoren von `config.json` (gültig, doppelt, falsche Form, zu viele,
  keine Liste). Gefunden: `saveHeld` legte in JS den Ordner `held/` nicht an (Rust und Go
  schon); angeglichen.

Im Code geprüft (Phase 4b, Schritt 4b.3, 0.73, 2026-12-21), in TS, Go und Rust je 2 Tests:
- Ein Ziel ohne eigene Adresse hält eine Reservierung beim Relay; ein Aufrufer baut über
  `node.relay.connect` eine innere Verbindung mit eigenem Handshake auf und ruft `echo`
  mit 40 KB (mehrere Items) auf; die innere Verbindung hat keine IP; sanftes Schließen
  geht über das Relay.
- Ohne Reservierung `503`, an sich selbst `400`, fremde conn-id `404`, ohne Recht `403`;
  eine zweite Reservierung beendet die erste normal; ohne `"serve": true` `404`.
- `relay` in den Vektoren von `config.json` (an, falscher Typ, unbekannter Schlüssel).

Im Code geprüft (Phase 4b, Schritt 4b.2, 0.72, 2026-12-21), in TS, Go und Rust je 3 Tests
mehr:
- Drei Helfer prüfen zwei Kandidaten: der eine (dort lauscht die eigene Identität) ist
  erreichbar, der andere (freier Port) nicht → `public`; nur ein freier Port →
  `private`; dieselbe Adresse gleich noch einmal → `429` bei allen, also `unknown`;
  nur 2 Helfer → `unknown` ohne Prüfung. Gleiche Peer-ID zählt als ein Helfer (Go, TS).
- Loopback ist kein Kandidat; Kandidaten und neuer Record nach E2 und E4 mit festen
  Adressen; `admin.status` zeigt `reach` und `addresses`.

Im Code geprüft (Phase 4b, Schritt 4b.1, 0.71, 2026-12-21), in TS, Go und Rust je 3 Tests:
- Ein zugelassener Peer ohne Recht für eine Anwendungsmethode ruft `node.nat.observed`
  auf und bekommt `/ip4/127.0.0.1/tcp/<Port>`; mit Argument `400`.
- `node.nat.dialback`: ohne Argument und mit `/dns/…` `400`, mit fremder IP `403`;
  zu einem Knoten mit der Identität des Aufrufers `true`, gleich danach `429`; ein
  anderer Aufrufer an dieselbe Adresse (dort lauscht eine andere Identität) `false`.
- `"nat": false` entfernt beide Methoden (`404`); IPv4 in IPv6 wird `ip4`.
- `nat` in den Vektoren von `config.json` (an, aus, falscher Typ).

Im Code geprüft (Lebendigkeit, 0.70, 2026-12-21), in TS, Go und Rust je 8 Tests:
- `$ping` antwortet `null`, mit Argumenten `400`.
- Gegenstelle verschwindet bei offenem Aufruf (TCP-Proxy, der alles verschluckt, ohne zu
  schließen): Der Aufruf endet nach `pingAfter + pingTimeout` mit `502`, die Verbindung
  ist zu. Ohne Ping hängt derselbe Aufruf (Gegenprobe in Rust).
- Lebende Gegenstelle mit einem Aufruf, der 600 ms ruht: Pings gehen hinaus, werden
  beantwortet, die Verbindung bleibt. Leerlauf: keine Nachricht.
- Handler hängt: `504` nach der Höchstdauer, Handler abgebrochen, Platz wieder frei;
  `timeoutS` aus `$describe` gilt vor dem Standard.
- Leser gibt keine Credits: Stream ohne `timeoutS` übersteht 1,5 s Pause bei kurzem
  Standard; mit `timeoutS: 1` endet er mit `504`.
- Keepalive eingeschaltet (Rust liest es am Socket zurück); `limits.handlerTimeoutS` in
  den Vektoren von `config.json`.

Im Code geprüft (sanftes Schließen, 0.69, 2026-12-21):
- In TS, Go und Rust: ein `NOTIFY` direkt vor dem sanften Schließen kommt an, über TCP und
  über den lokalen Transport (Named Pipe); mit hartem Schließen scheitert derselbe Test.
  Über den Pipe dauert das Schließen keine Sekunde (nicht bis zur Frist).
- `alligator node call` mit Notify ohne Umweg über `$describe`.

Im Code geprüft (Ströme in `node call`, 0.68, 2026-12-21):
- `alligator node call` gegen zwei laufende Knoten (Node-Engine mit Modul aller Arten):
  Source als Zeilen und Bytes in eine Datei, Sink aus der Standardeingabe und aus einer
  Datei in Stücken, Duplex mit Antworten und Ergebnis, Notify kommt an; falsche
  Kombinationen von `--in`/`--out`, fehlende Datei; dasselbe verteilt mit `--balance`.

Im Code geprüft (Bereich je Root, 0.96, 2026-12-22):
- Konfiguration: `vectors/config.json` mit 85 Fällen (11 neu für `roots` mit Bereich: Text,
  Objekt ohne `scope`, beide Listen, nur `groups`, leere Listen, `""` als Präfix mit
  Warnung, doppelte ID in beiden Formen, unbekannter Schlüssel, falscher Name, 33 Präfixe,
  kein Objekt), geprüfte Form gleich in TS, Go und Rust.
- Authorizer: Vektoren aus `js/examples/authorizer-vectors.ts --scopes`: Methode im und
  außerhalb des Bereichs, `right_prefix("")` nur im Bereich, Gruppe im und außerhalb,
  eigener Fact im Token ohne Wirkung, leere Listen zugelassen, aber `403`,
  `admin.roots.add` trotz `right(…)`, `adminRemote` und Präfix verboten, Bereich entfernen
  wirkt sofort; gleiche Ergebnisse in allen drei Sprachen.
- Admin-API in TS, Go und Rust über das Netz: Root mit Bereich hinzufügen, `admin.roots.info`,
  Aufruf außerhalb `403`, ein Root mit Bereich erreicht `admin.roots.scope` nicht, Bereich
  entfernen, `add` auf vorhandenen Root ändert nichts, `404`, `400` (falscher Name,
  unbekannter Schlüssel), `node.json` nach BR1 geschrieben und nach Neustart wirksam.
- Befehl: `node roots ls/add/scope` und `node check` (Warnung für `""`, Hinweis zählt nur
  Roots ohne Bereich) gegen einen echten Knoten (`cli/tests/cli.rs`). App: Rust-Teil gegen
  einen echten Knoten (`roots.info`, `roots.scope`), UI-Tests für Spalte, Bearbeiten und
  Hinweis; die laufende App ist nicht von Hand geprüft.
- Interop: Server in TS, Go und Rust mit einem Partner-Root mit Bereich als einzigem Root,
  Beispiel aus 8.9 von jedem Client: mit allen Präfixen und der Gruppe erlaubt, ohne
  `echo` scheitert `echo`, ohne die Gruppe scheitert `contacts.put`, gleich in allen neun
  Paaren (`interop/run.ts`); verteilter Aufruf `zone:ch` in allen drei Sprachen: ein
  fremder Root mit Bereich `zone:us` bestätigt kein `zone:ch`, mit `zone:ch` schon
  (`interop/balance.ts`).
- Vereinheitlicht mit den Roots mit Bereich aus 4c.2 (PLANUNG ZB1, 2026-12-22):
  `vectors/config.json` mit 122 Konfigurationen (die Form `{"id", "groups"}` ist ein
  Fehler), `vectors/authorizer.json` mit den Abläufen aus `--groups`, `--scopes` und
  `--extend-scope` (ein Token mit `allowed_group($g) <- group($g)` erreicht weder `status`
  noch `admin.status`); Admin-API „Roots nur mit Gruppenrechten“ in TS, Go und Rust
  (`{"prefixes": [], "groups": G}`: Gruppenrechte gelten, direkte Rechte und `admin.*`
  nicht, `admin.roots.add` ohne Bereich lässt ihn stehen); Einladungs-Root und eigene
  Geräte mit diesem Bereich (Tests der Geräte in allen drei Sprachen, `interop/invite.ts`,
  `interop/devices.ts`).

Im Code geprüft (Phase 4e, Schritt 4e.6 Gruppen und Zonen, 0.95, 2026-12-22):
- Auswahl: `vectors/balance.json` mit 24 Auswahl- und 35 Lese-Fällen für `groups`
  (einfache und Und-Form, Vorgabe, Grund `groups`), gleich in TS, Go und Rust.
- Nachweis: `tokenGroups` und `peerGroups` mit Zwischenspeicher, Vektoren aus
  `js/examples/authorizer-vectors.ts --groups` (abgelaufen, eingeschränkt, nur im
  Attenuation-Block, fremder Root, `trustGroupsFrom`, Widerruf).
- Gegen echte Knoten in allen drei Sprachen: `must` `zone:ch` wählt nur Anbieter mit
  passendem Token eines eigenen Roots, auch nicht nach `429` oder Pause; Vorgabe nicht
  umgehbar; `$describe` ohne Token, fremder oder selbst signierter Root, Verbindung ohne
  `access` → nicht gewählt; Token nach `admin.tokens.put` auf offener Verbindung wirksam,
  `admin.status.groups`; Konfig-Vektoren für `trustGroupsFrom`.
- Befehl: `--group`, `--root`, `--trust-groups-from`, Spalte `groups`, Hinweise
  (`cli/tests/cli.rs`); Interop `interop/balance.ts` „Zones (4e.6)“: Aufrufer in TS, Go und
  Rust erhalten Antworten nur von den `zone:ch`-Anbietern.
- App: Rust-Teil gegen zwei echte Knoten (Kandidaten mit Zonen, verteilter Aufruf mit
  `zone:ch` trifft nur den passenden, ohne Root `503`), UI-Tests für Felder und Anzeige.
  Die Oberfläche in der laufenden App ist nicht von Hand geprüft.
- Befunde: Ein Responder legte seine Tokens nicht im HELLO_R vor (jetzt 8.7); der erste
  verteilte Aufruf kam vor den Tokens der Gegenseite (der Verteiler wartet jetzt darauf).

Im Code geprüft (Phase 4e, Schritt 4e.5 App, 0.67, 2026-12-21):
- Rust-Teil der App gegen zwei Knoten mit `"load": true`: Rangfolge mit Last und Handle,
  ein Bedarf, den keiner erfüllt (beide `must`), falsches JSON, reihum mit dem
  antwortenden Knoten, `503` ohne passenden Anbieter. `onChoose` in den Tests der drei
  Bibliotheken.
- Oberfläche: Auslastung, Stufen, Engpass und Bedarf als reine Funktionen getestet; in der
  echten App zwei verbundene Knoten, Kandidaten mit Balken, verteilter Aufruf, Knoten
  ausgelassen nach Bedarf, Auslastung auf den Knotenkarten.

Im Code geprüft (Phase 4e, Schritt 4e.4 Befehl und Interop, 0.66, 2026-12-21):
- `interop/balance.ts` (auch am Ende von `interop/run.ts`): je ein Aufrufer in TS, Go und
  Rust verteilt 9 Aufrufe reihum über Anbieter in allen drei Sprachen (mit
  `node.load.watch`), einen, der mit `429` antwortet, und einen ohne erreichbare Adresse.
  Alle drei geben dieselbe Zeile aus: 9 Antworten von ts, go und rust, der ausgelastete
  Anbieter `avoid`, der ausgefallene `paused`.
- `alligator node call --balance` gegen zwei laufende Knoten (Node-Engine mit Modul):
  reihum abwechselnd, `--mode key` immer derselbe Knoten, `--candidates` mit Last
  (`open/64`), falsches `--mode` mit Meldung, ein gestoppter Knoten wird gemeldet und
  ausgelassen.

Im Code geprüft (Phase 4e, Schritt 4e.3 verteilte Aufrufe, 0.65, 2026-12-21):
- `balancedCall`, `balancedSource`, `balancedSink`, `balancedDuplex` und `balancedNotify`
  in TS, Go und Rust gegen echte Knoten: reihum erreicht jeden Anbieter; die Last kommt
  aus `node.load.watch` (mit `hw`), ein Knoten ohne `"load": true` bleibt ohne Last; ein
  unerfüllbares `must` und eine unbekannte Methode geben `503`; derselbe Schlüssel landet
  beim selben Anbieter. `429` läuft beim anderen Anbieter weiter, der erste wird 5 s
  gemieden; `500` wird ohne `idempotent` nicht wiederholt, nach 3 Fehlern pausiert der
  Anbieter, mit `idempotent` läuft es woanders weiter. `only` mit einer Liste wählt nur
  diese und baut die Verbindung einmal auf. Ein Stream, der vor dem ersten Item mit `429`
  endet, läuft beim anderen Anbieter.

Im Code geprüft (Phase 4e, Schritt 4e.2 Lastmeldungen, 0.64, 2026-12-21):
- `node.load.get` und `node.load.watch` in TS, Go und Rust mit `alligator run` bzw. `runNode`, nur
  mit `"load": true`: `max` aus `limits.inboundCalls`, `hw` aus `node.json`, `net` in
  Schritten von 10 % von `hw.net.up`, keine GPU-Werte; nur Rechte für `admin.*` geben
  `403`, ein eigenes Recht für `node.load.get` genügt dafür, aber nicht für `node.load.watch`;
  zweites `node.load.watch` auf derselben Verbindung `429`; ohne `load` `404`. Messung der
  Bandbreite mit festgelegter Uhr (700 KB/s frei nach 300 KB in 1 s bei 1000 KB/s) und die
  Regel „merklich“ in allen drei Sprachen gleich. CPU und RAM unter Windows und Linux
  gemessen, sonst weggelassen. Eigene Methoden mit `admin.` oder `node.` am Anfang werden
  beim Start abgelehnt.
- `node.json` mit `load` und `hw`: 8 neue Fälle in `vectors/config.json`; `load` ohne
  `ram` und `net` in `vectors/balance.json`.

Im Code geprüft (Phase 4e, Schritt 4e.1 Auswahl, 0.63, 2026-12-21):
- Auswahl als reine Funktionen in TS, Go und Rust (`balance.ts`, `balance.go`,
  `balance.rs`), gleich nach `vectors/balance.json`: 15 Auswahl-Fälle (Filter nach
  `must`, Stufen, `cost`, Ziehen mit festen Zufallszahlen, fest nach Schlüssel, reihum,
  GPU ohne Ausstattung, veraltete Meldung, gemessene Dauer, Schlüssel späterer
  Versionen), 19 Lese-Fälle (`load` ohne `cpu`, Punkte keine Zweierpotenz mal 25, Form
  aus 0.8, unbekannte Felder), 5 Abläufe für Ausfälle (Pause, Testaufruf, `429`),
  36 Antworten zum Wiederholen und der gleitende Mittelwert.

Im Code geprüft (Schritt 5.7, Nachtrag 0.62, 2026-12-21):
- `union` und `media` in TS, Go und Rust gleich; `vectors/schema.json` mit 6 neuen
  Fällen und 10 neuen Schemas (Form passt, keine Form passt, Union im Tupel, Union mit
  `enum`, `media` an `bytes`, an `str`, falscher Medientyp, leere Liste, Union ohne Formen).
- App: Formulare rekursiv aus dem Schema (Einträge, optionale Felder, Form einer Union,
  Bytes aus Dateien nur in den Formaten von `media`, Prüfung an den ersten Bytes, auch
  für Dateien als Stream über `file_head` im Rust-Teil); Geheimes verdeckt, Einstellung
  „IDs verdecken“. Vorgeführt mit einem Knoten in TS mit Beispielmethoden: Profil mit
  optionalen Feldern, ZIP an eine Methode für Bilder abgewiesen, 200 KB als PNG in
  Stücken hochgeladen.
- App: Mitte je Arbeitsbereich (Netz: gewählter Knoten mit Kacheln und Live-Verlauf,
  darunter die gewählte Methode; Betrieb: `node.json`; Signieren: Token ausstellen;
  Zugang: Status), Symbole in der Leiste der Arbeitsbereiche; Übersicht mit Karten je
  Knoten (Verbindungen, offene Aufrufe aus `admin.peers`, Laufzeit, Profil, Live-Kurve),
  letzten Ereignissen aus `admin.log`, bald ablaufenden Tokens, entsperrten Roots mit
  Countdown und der letzten Ausgabezeile gestarteter Knoten.

Im Code geprüft (Phase 5, Schritt 5.7 Oberfläche, 0.61, 2026-12-21):
- App: Übersicht als Startseite (Kennzahlen, Warnungen, Knoten mit Live-Kurve, Netz-Graph),
  Statuszeile, Befehlspalette (Ctrl+K), Verlauf der Meldungen, Assistent „Erstes Netz“,
  Formulare aus `$describe`, Dateien über Streams (11), Panel „Ausgestellt“ (Zeitleiste,
  Rechte-Matrix), Peer-Symbole und Spitznamen, Filter nach Art im Log.
- Rust-Teil der App, Test `files_over_streams`: 100 000 Byte als Art 1 in vier Stücken
  (Ergebnis 100 000), dieselbe Datei als Art 3 hin und zurück in eine Datei (gleich), Items
  statt Datei, Art 2 mit 5 500 Byte in eine Datei, fehlende Eingabedatei als Fehler ohne
  Aufruf; Bytes speichern und laden, über 60 KB `fileTooBig`.
- Abnahme der App erweitert: Datei hoch- und herunterladen über einen Knoten in TS,
  Übersicht (ein Punkt je Knoten, Verbindungen, Statuszeile) und der widerrufene Token in
  der Zeitleiste, je Profil.

Im Code geprüft (Phase 5, Schritt 5.6 Abnahme, 0.60, 2026-12-21):
- Abnahme in der echten App (`npm run acceptance` in `ui/`: die App mit DevTools-Port auf
  127.0.0.1, Klicks und Eingaben wie ein Mensch), je Profil `pq` und `classic` in einem
  frischen Ordner, 50 Schritte, bestanden: Root-Datei erstellt; drei Knoten (TS mit eigenem
  Modul, Go, Rust) in der App angelegt, im Editor `"mdns": false` gesetzt, gestartet und
  lokal verbunden; Roots gelesen und `limits.admissionS` geändert; Tickets erstellt; ein
  Token für die App (`admin.` und `hello`) ausgestellt. Über das Netz ohne Token nach rund
  10 s „nicht zugelassen“, mit Token `admin.status` und `hello` erlaubt, `admin.roots.ls`
  `403` (Übernahme-Schutz, 11.1). Token in der App widerrufen, den Widerruf jedem Knoten
  lokal gegeben; danach über die offenen Verbindungen jeder Aufruf `403` (8.10). Aufrufe
  über das Netz rund 110 ms.
- Befunde (PLANUNG 62): eigene Peer-ID nicht sichtbar (AP1), „502“ statt „nicht
  zugelassen“ (AP2, jetzt 11), keine Bestätigung nach dem Verbinden (AP3), 403 als
  Fehlermeldung statt im Panel (AP4), Meldungen verdeckten Knöpfe (AP5), gemerkter Pfad
  einer gelöschten `node.json` (AP7); alle in der App behoben, AP5 nur gemildert. Dazu
  auf Wunsch IDs, Passphrasen und Tokens mit Auge und Kopieren (AP8).

Im Code geprüft (Phase 5, Schritt 5.5, 0.59, 2026-12-21):
- Installer: NSIS über den Tauri-Bundler (`npm run bundle` in `ui/`), für den aktuellen
  Benutzer ohne Admin-Rechte, Deutsch und Englisch, mit `alligator` neben der App; rund
  7 MB. Still installiert (`/S`), die installierte App gestartet, sauber deinstalliert
  (kein Ordner, kein Eintrag unter „Apps“, kein Autostart-Wert, kein Startmenü bleibt).
- Update echt durchgespielt: 0.1.1 mit einem Release-Root im Profil `pq` signiert
  (`alligator release sign`, 3,7 KB), in der installierten 0.1.0 Adresse und
  Vertrauensanker eingestellt, „Nach Updates suchen“ fand 0.1.1 mit Text und Größe;
  „Installieren und neu starten“ lud, prüfte Größe und SHA-256, startete den Installer
  mit `/P /UPDATE /R` – danach lief 0.1.1 mit denselben Einstellungen und fand keine
  neuere Version.
- Im Test abgewiesen: falscher Root, fehlender oder falscher pq-Schlüssel, ein gekipptes
  Byte, ein Widerruf als Update und ein Update als Widerruf, Version nicht größer,
  `1.2` und führende Nullen, fehlendes Ziel, falsche Größe, falscher Hash bei gleicher
  Größe.
- Autostart: Schalter setzt und entfernt den Wert unter `…\CurrentVersion\Run`; mit
  `--autostart` gestartet bleibt das Fenster versteckt und der Knoten mit „Mit der App
  starten“ läuft.
- Job-Objekt: `alligator run` mit der Engine Node.js hart beendet – die Engine endet mit
  (vorher lief sie weiter; der Test schlug ohne Job-Objekt fehl).
- Tests: Rust 188, clippy ohne Befund; App-Dienste 25; Interop Admin 63 Prüfungen und
  Abnahme 3b 81.

Im Code geprüft (Phase 5, Schritt 5.4, 0.58, 2026-12-21):
- Knoten aus der App: Rust im Prozess der App (`run_node`), Node.js und Go als
  Kindprozesse ohne Konsolenfenster mit derselben Start-Zeile wie `alligator run` (11);
  Zustände startet, läuft, gestoppt, beendet (mit Exit-Code) und Fehler; stdout und stderr
  der Engine als Ausgabe (höchstens 1000 Zeilen je Knoten). Gemeinsam neu in der
  Bibliothek: `engine.rs` (Start-Zeile lesen, `@alligator/core` finden), `node_init_json`
  und `node_config_schema`; `alligator run` und `alligator node init` nutzen sie auch.
- In der App geprüft: neuer Knoten (`node.seed`, `node.json`, `access.datalog`) auf
  127.0.0.1 mit Port 0; `"mdns": "nein"` im Editor unterstrichen (Schema) und von der
  Prüfung gemeldet, Speichern abgewiesen; korrigiert gespeichert; mit Rust gestartet,
  über den lokalen Transport verbunden (17 Methoden), gestoppt; Node.js ohne erreichbares
  `@alligator/core` mit klarer Meldung abgewiesen, mit angegebenem Programm gestartet.
  Fenster schließen mit laufendem Knoten versteckt nur; der Knoten lief weiter.
- Im Test des Rust-Teils alle drei Engines gegen echte Knoten, dazu ein Kindprozess, der
  mit Code 4 endet, eine Engine, die ohne Start-Zeile mit Code 3 endet, und alle
  Fehlercodes der Eingaben.
- Offen: Kindprozesse hängen unter Windows nicht an einem Job-Objekt; stürzt die App ab,
  laufen sie weiter (Schritt 5.5, dort erledigt).
- Tests: Rust 180, clippy ohne Befund; App-Dienste 25; Interop Admin 63 Prüfungen und Abnahme 3b 81.

Im Code geprüft (Phase 5, Schritt 5.3, 0.57, 2026-12-21):
- Signieren in der App: Root-Datei erstellen und entsperren, Tokens ausstellen, prüfen
  (Datalog im Editor, ML-DSA-Siegel), einschränken und widerrufen, Tickets aus `node.json`
  mit QR-Code als SVG. Alles im Rust-Teil der App mit denselben Bibliotheksfunktionen wie
  `alligator root|token|ticket` und denselben Dateien (`.root`, `.root.id`,
  `.root.revocations`, `revocation-<seq>.rev`); gemeinsam neu in der Bibliothek:
  `revoke_logged`, `qr_svg`, `multiaddr_unspecified`.
- Die Passphrase geht einmal an den Rust-Teil und wird im Formular gleich geleert; ein
  entsperrter Root sperrt sich nach 15 Minuten ohne Nutzung und ist nach einem Neustart
  der App weg. Argon2id und ML-DSA laufen außerhalb des UI-Threads.
- Gegen einen echten Knoten: falsche Passphrase abgewiesen, Token für den Knoten
  ausgestellt und ihm übergeben (`node tokens ls` zeigt ihn), geprüft (Siegel gültig),
  widerrufen, Widerruf dem Knoten übergeben (liegt danach in `revocations/`); Ticket mit
  und ohne statischen ML-KEM-Schlüssel (QR Version 6 bzw. 31 mit Hinweis „groß“).
- Monaco nur mit Editor und JSON (ein Teil von etwa 3,5 MB, erst beim Öffnen geladen);
  Datalog mit eigener Syntaxfärbung; Argumente im Methoden-Panel ebenfalls im Editor.
- Befund 1: Ein pq-Root, den ein Knoten nur mit Root-ID kannte, wurde durch
  `admin.roots.add` mit `root-pq-key` erst nach einem Neustart prüfbar; Widerrufe wurden
  bis dahin mit `root` abgewiesen. Behoben in Rust, Go und TS (11.4), mit Tests.
- Befund 2: `ticket create` übernahm `/ip4/127.0.0.1/tcp/0` aus `listen`; Port 0 gilt jetzt
  wie `0.0.0.0` als unbrauchbar (11).
- Die App startet jetzt hell; dunkel bleibt umschaltbar, eine gespeicherte Wahl gilt.
- Tests: Rust 179, clippy ohne Befund; Go und TS 165 grün; App-Dienste 23; Interop Admin
  63 Prüfungen und Abnahme 3b 81.

Im Code geprüft (Phase 5, Schritt 5.2, 0.56, 2026-12-21):
- Live-Ansichten der App: `admin.peers` und `admin.log` mit `live` als Streams. Der Rust-Teil
  liest jeden Stream in einer eigenen Aufgabe und schickt die Ereignisse `{"item"}`,
  `{"end"}` bzw. `{"error"}` als JSON-Text über einen Tauri-Kanal; Schließen der Ansicht
  bricht den Stream ab (ERROR 499 beim Knoten), Trennen beendet alle Streams der Verbindung.
- Gegen einen echten Knoten: eine zweite Verbindung von `alligator node peers --live`
  erschien in der Ansicht Peers und verschwand mit ihrem Ende; ein Token eines fremden Roots
  über das Netz erschien sofort im Log (`token … root`, `rejected … admission`).
- Arbeitsbereich „Zugang“ mit Roots, Gruppen, Tokens, Widerrufen, Konfiguration und
  Datenschutz. Root-IDs, Tokens, Widerrufs-Dateien und Peer-IDs liest der Rust-Teil
  (Befehl `admin`), die Oberfläche gibt nur Texte und Pfade weiter. Root und Gruppe, über
  die App gesetzt, zeigt `alligator node roots|groups ls` gleich an.
- Im Methoden-Panel lassen sich Source-Streams (kind 2) starten und stoppen.
- Tests: App-Rust 4 (Streams live/Ende/Fehler/Abbruch, alle Admin-Aktionen), App-Dienste 20
  ohne Browser.

Im Code geprüft (Phase 5, Schritt 5.1, 0.55, 2026-12-21):
- Desktop-App `alligator-ui` (Tauri 2, React 19, Fluent UI v9) in `ui/`: Shell, Dienste und
  Erweiterungen in einer Shell mit Docks; grünes Theme,
  Dunkelmodus als Standard, umschaltbar auf hell; Texte deutsch und englisch.
- Gegen einen echten Rust-Knoten über den lokalen Transport: verbinden, `admin.status`,
  17 Methoden aus `$describe` mit Art und Schema, Aufruf mit JSON-Argumenten; die
  Reihenfolge der Schlüssel bleibt, weil die Tauri-Befehle JSON-Text liefern. Schlüssel
  und Seeds bleiben im Rust-Teil (eigene Identität `identity.seed` im App-Datenordner).
- Neues Bibliotheksmodul `admin_client` (Ziel, Verbindung mit Wiederholung, JSON ⇄ CBOR,
  `describe_methods`), genutzt von `alligator node …` und der App; `alligator ui`.
- Tests: Rust 175 (davon `admin_client` 3, App 3, Befehl 12 und 12), clippy ohne Befund;
  Go und TS 165 grün; App-Dienste 14 Tests ohne Browser (`node --test`).
- Befund: Tauri hängt eine Nonce an `style-src`, dann gilt `'unsafe-inline'` nicht mehr und
  die Stile von Fluent fehlen; daher `dangerousDisableAssetCspModification: ["style-src"]`
  (Skripte bleiben mit Nonce bzw. `'self'`).

Im Code geprüft (Ordner neu aufgeteilt, 0.54, 2026-12-21):
- Ohne `core/`: `spec/`, `js/`, `go/`, `rust/`, `cli/`, `interop/`, `examples/`, alles mit
  `git mv`; Rust-Workspace im Wurzelordner (Bibliothek und Befehl als eigene Crates).
- Nach dem Umbau: Rust 168 (Bibliothek und `cli/`), clippy ohne Befund; Go (gofmt, vet,
  Tests) und TS 165 grün; voller Interop grün (18 Kombinationen, Abnahmen 3 und 3b,
  `$lookup`, pkarr 24, mDNS 24, Admin 63 Prüfungen).

Im Code geprüft (`alligator` in Rust, 2026-12-21):
- Das Programm `alligator` ist in Rust (`rust/src/bin/alligator/`) und ersetzt die
  TS-Fassung; Texte (deutsch und englisch), Optionen und Dateiformate sind gleich.
  Gegenproben: TS entschlüsselt Root-Dateien aus Rust und umgekehrt (gleiche Root-ID),
  liest Tokens, Siegel und Einschränkungen aus Rust, prüft Widerrufe aus Rust und hängt
  an deren Liste an; Datalog-Texte von Rechten und Einschränkungen sind Zeichen für
  Zeichen gleich (`vectors/rootfile.json`). Der QR-Code ist Modul für Modul gleich wie in
  TS, auch Maske und Terminal-Ausgabe (`vectors/qr.json`, 10 Fälle bis Version 40).
- `alligator run --engine rust|node|go`: Rust im Prozess (`run_node`), Node.js
  über `@alligator/core/bin/node`, Go über `alligator-node` (`RunNode`);
  alle drei getestet mit `node status`, `node methods`, `node call` (Schema-Fehler → 400).
- Tests: Rust 168 (davon Befehl 11 und 12 Einheitentests), Go (mit `RunNode`), TS 165;
  sprachübergreifend `interop/admin.ts`: `alligator node …` gegen Knoten in TS, Go und
  Rust (63 Prüfungen, 14 gleiche Zeilen) und Abnahme 3b (81 Prüfungen, 37 gleiche Zeilen);
  voller Interop grün.
- Befunde: `parse_date_ms` nahm Zonen wie `+1:00` an (behoben); JSON-Objekte in der
  Ausgabe behalten ihre Reihenfolge wie in TS (`node methods --schema`, `config get`);
  ohne `"mdns": false` startet `node init`-Konfiguration mDNS per Multicast (Standard
  laut 11.4), Tests setzen es deshalb ab.

Im Code geprüft (Befehl `alligator`, 2026-12-21):
- `alligator-admin` heißt jetzt `alligator` (Paket und Programm), mit dem neuen Befehl
  `alligator run [node.json]`: Knoten aus `node.json` über `runNode`
  (TS) mit Admin-API auf allen `listen`-Adressen, lokalem Transport, mDNS und pkarr wie
  konfiguriert, dazu eigene Methoden aus Modulen (bis 0.114). Ausgabe: Peer-ID, Adressen, lokaler Pfad,
  Suche; Fehler in Handlern gehen nach stderr; Strg+C bzw. SIGTERM schließt Verbindungen
  und Listener.
- Getestet im Prozess (Modul mit Schema, `node status|methods|call` gegen den Knoten,
  falsches Argument → 400, Modul ohne `methods` → Fehler) und als eigenes Programm.
- Befund: `runNode.close()` musste die offenen Verbindungen selbst schließen; sonst
  wartet `server.close()` auf sie.

Im Code geprüft (Ausgaben prüfen, 2026-12-21):
- Gemeinsame Vektoren `vectors/output.json` (13 Fälle: Ergebnis falsch, Feld im Ergebnis,
  unbekanntes Feld, `null` statt Zahl, `enum`, erstes und späteres Item, Pfad im Item,
  Items gut und Ergebnis falsch, `sink`, ohne Schemas) in allen drei Sprachen, je über
  eine echte Verbindung: Aufgerufener prüft (Aufrufer ohne `validate` sieht die Items
  vor dem Fehler und dann `ERROR 500` ohne Text, der Hook die Stelle) und Aufrufer prüft
  (Aufgerufener ohne Prüfung, gleiche Zahl Items, lokale Meldung).
- API: TS `checkOutput: false` in der Konfiguration, `{ validate: true }` bei `call`,
  `source`, `sink`, `duplex`, Fehler mit Code `schema`; Go `RPCConfig.SkipOutputCheck`,
  `WithValidate(ctx)`, Fehler `*SchemaError`; Rust `RpcConfig.check_output`,
  `CallOptions { validate }` mit `call_with`, `source_with`, `sink_with`, `duplex_with`,
  Fehler `CallError` mit dem nur lokalen Code `CODE_SCHEMA` (600, wird nie gesendet, 6.4).
- Die Admin-Methoden aller drei Sprachen halten ihre eigenen Schemas ein (alle Tests mit
  eingeschalteter Prüfung grün). `alligator-admin node methods --schema` zeigt `args`,
  `input`, `item` und `result`.
- Befund: `$describe` wird pro Verbindung zwischengespeichert, nicht pro Manifest-Hash:
  Der Hash deckt nur Namen und Arten, nicht die Beschreibungen.
- In TS neu `runNode(path, { methods })`: ein Knoten aus `node.json` mit eigenen Methoden,
  Admin-API, allen `listen`-Adressen, lokalem Transport, mDNS und pkarr (Grundlage für
  `alligator run`).
- Alle Tests grün (Go, TS 165, Rust 134, Admin 17, alle mit eingeschalteter Prüfung der
  Ausgaben); voller Interop unverändert grün.
- Befund: `alligator-admin node methods` suchte `$describe` im Manifest, wo
  Protokoll-Methoden nicht stehen (7.1); jetzt über den direkten Aufruf.

Im Code geprüft (Admin Deutsch und Englisch, 2026-12-21):
- `alligator-admin` gibt alles für Menschen über einen Katalog aus (rund 90 Meldungen, je
  Deutsch und Englisch mit gleichen Platzhaltern, im Test geprüft). Die Sprache kommt aus
  `--lang`, `ALLIGATOR_LANG`, `LC_ALL`, `LC_MESSAGES`, `LANG`, `LANGUAGE` (ohne `C` und
  `POSIX`) und sonst aus der Systemsprache; `de…` heißt Deutsch, alles andere Englisch.
  Fehler tragen einen Schlüssel und werden erst bei der Ausgabe übersetzt.
- Keine deutschen Argumente mehr: `token revoke --until` (vorher `--bis`), Ziel-Art
  `network` in `admin.target.json`, Feld `until` der Widerrufe in allen drei Sprachen und
  in den Vektoren. Unbekannte Optionen lehnt der Admin jetzt ab (vorher still übergangen).
- Neu `node methods`: Funktionen und Streams des Knotens mit Art und Beschreibung aus
  `$manifest` und `$describe` (7). Ob ein Aufruf erlaubt ist, entscheidet weiter der
  Knoten beim Aufruf.

Im Code geprüft (Umbenennung und Englisch, 2026-12-21):
- Ordner `core/` statt `wire/`; Go-Modul und -Paket `alligator`, Rust-Crate `alligator`,
  JS-Paket `@alligator/core`; `alligator-admin` bindet `@alligator/core` ein.
- Alle Protokoll-Strings `alligator/2 …` (Prologue, `net`, `addr`, `revoke`, `seal`, `mldsa`,
  `mlkem`, `pq`); alle Vektoren neu erzeugt und in allen drei Sprachen gleich.
- Schlüssel von `admin.status`, `admin.peers`, `admin.privacy.*` und Argumentnamen in
  `$describe` englisch (Anhang C); Richtung `in`/`out`, lokale Adresse `local`.
- Kommentare, Bezeichner, Testnamen, Fehlertexte und Vektor-Beschreibungen englisch; die
  Ausgaben von `alligator-admin` bleiben vorerst deutsch (nächster Schritt: Deutsch und
  Englisch nach Systemsprache).
- Alle Tests grün (Go, TS 162, Rust 132, Admin 13 mit Abnahme über alle drei Sprachen);
  voller Interop mit englischen Meldungen („all 18 combinations passed“, „Phase 3
  acceptance passed“, `$lookup`, pkarr und mDNS je 24 Prüfungen); Fehlertexte, die
  verglichen werden (Admin-Fehler, `$describe`), sind in allen drei Sprachen gleich.
- Befund: Die Tests erwarteten die Schlüssel von `admin.status` und `privacy-export` in
  der Sortierung der deutschen Namen; mit den englischen ändert sich die Reihenfolge.

Im Code geprüft (pkarr, 2026-12-21):
- z-base32, Name, Schlüssel `k`, BEP44-Form, Nutzlast und Lesen in allen drei Sprachen
  mit `vectors/pkarr.json` (4 Nutzlasten byte-gleich, auch pq und TXT in zwei Teilen;
  23 Fälle zum Öffnen mit allen sieben Fehlern; seit 0.155 mit dem Schlüssel des Tages).
- Interop mit einem Test-Relay auf 127.0.0.1 (keine öffentlichen Relays, keine DHT):
  jeder Server veröffentlicht, jeder Client findet ihn und ruft `echo` auf
  (18 Kombinationen); je Server einmal ohne `--dial-loopback` (Loopback verworfen) und
  mit falschem `appKey` (seit 0.155 findet er nichts, vorher `decrypt`).
- Relay: ältere Nutzlast 409, fremde Signatur 400, dieselbe noch einmal 204.
- Schlüssel `pkarr` in `node.json` mit neuem Code `conflict` (`vectors/config.json`
  jetzt 46 Fälle).

Im Code geprüft (mDNS, 2026-12-21):
- Verdeckte ID, Frage, Antwort und Lesen in allen drei Sprachen mit `vectors/mdns.json`
  (3 Netzschlüssel, 7 IDs, 13 Antworten, 8 Ergebnisse auch mit fremder, komprimierter
  Antwort, 13 ungültige Nachrichten); Antworten byte-gleich.
- Interop unter Windows per Unicast auf Loopback (kein Multicast, keine
  Firewall-Abfrage): 18 Kombinationen, je Server einmal mit falschem `appKey` ohne
  Antwort.
- Echtes Multicast in Kubernetes (`interop/k8s-mdns.ts`): alle drei Peers in einem Pod
  auf `224.0.0.251:5353` (gemeinsamer Port mit `SO_REUSEADDR`), jeder findet jeden über
  die Pod-IP, beide Profile.
- Uhr des Suchers einen Tag zurück: gefunden über die Nachbartage.
- Schlüssel `mdns` in `node.json` (`vectors/config.json` jetzt 40 Fälle).
- **Befund im Interop**: Der Test der Knoten aus `node.json` schlug im Profil `pq` je nach
  Lage des Sekundenfensters fehl: Die Clients kamen schneller als `handshakeRate` (10 pro
  Sekunde und IP, 9.2) erlaubt, Audit `rejected:rate`. Der Knoten verhielt sich richtig;
  der Test setzt die Grenze jetzt hoch.

Im Code geprüft (`$lookup`, 2026-12-21):
- Eigener Record, `$lookup` und Adressbereiche in allen drei Sprachen mit
  `vectors/lookup.json` (34 Adressen, 6 Schritte des eigenen Records mit zurückgestellter
  Uhr und Adresswechsel, Record byte-gleich). `announce` in `node.json` (11.4,
  `vectors/config.json` jetzt 39 Fälle).
- Interop „A findet C über B“: C meldet sich bei B an, A fragt B; B holt C's Record über
  die Verbindung von C (ein Hop). 18 Kombinationen (beide Profile, alle Paare B, C),
  A wählt die Adresse und ruft `echo`; ohne `--dial-loopback` fällt die
  Loopback-Adresse weg.
- **Befund**: Der Hop hing zuerst bis zur Frist: B ist bei der Verbindung von C
  Responder und darf erst senden, wenn C etwas geschickt hat (4). Jetzt nimmt B nur
  Verbindungen, auf denen er senden darf (7.1).
- Test-Peers nehmen bei `--connect` und `alligator-admin` bei `--addr` auch Multiaddrs
  (mehrere mit Komma, Happy Eyeballs).
- Echte Adressen hinter NAT kommen mit Phase 4b (Kubernetes).

Im Code geprüft (Konfiguration, Audit, Widerrufe, Schemas, 2026-12-21):
- `local` in `node.json` (11.4) in allen drei Sprachen und im Admin: Pfad relativ zu
  `node.json`, unter Windows nur Named Pipes, `false` schaltet ab
  (`vectors/config.json`, 34 Fälle).
- Audit-Log: Ein Timer (stündlich, hält den Prozess nicht am Leben) räumt auf, wenn das
  letzte Aufräumen 24 h her ist; Tagesdateien mit kaputtem Rest werden gekürzt, ganz
  unlesbare gelöscht (13.3, 11.4). Getestet mit Mock-Timern (JS) und kaputten Dateien
  in allen drei Sprachen.
- Widerrufe: lückenlose `seq` pro Root, abgefragt ab dort; Vektoren
  `revocation.json` mit Schritten `gapless`. Nach `until` gelöschte Einträge verschwinden
  auch aus dem Authorizer (8.8).
- Schemas: Prüfung der Schemas selbst (`wellformed`, 24 Fälle) und der Beschreibungen
  (`describes`, 4 Fälle) in `vectors/schema.json`; alle 15 Beschreibungen der Admin-API
  sind gültig. Ein Dienst mit kaputtem Schema lässt sich nicht anlegen; Items gegen
  `input` geprüft, der erste Verstoß gibt `400 input…` (alle drei Sprachen getestet).
- JS: `connectAddrs` bricht nach dem Gewinn die übrigen Versuche sofort ab (vorher liefen
  sie bis zur Handshake-Frist) und nimmt ein `AbortSignal`; ebenso `connectHello`.
- Volles Interop danach grün (alle Kombinationen, beide Profile).

Im Code geprüft (ML-DSA-65 in Rust, 2026-12-21):
- Rust prüft Siegel (8.11) und Widerrufe im Profil `pq` (`COSE_Sign` mit Ed25519 und
  ML-DSA-65, Header `{1: -49}`) mit der Crate `ml-dsa` 0.1.3; der eigene Root ist im
  Profil `pq` hybrid. Das deterministische Siegel aus dem Seed ist Byte für Byte gleich
  wie in JS (`sealToken(…, { deterministic: true })`). Alle pq-Abläufe aus
  `authorizer.json` und alle pq-Einträge aus `revocation.json` gelten jetzt auch in Rust.
- `authorizer.json` hat einen neuen pq-Ablauf: Schlüssel eines anderen Roots (`seal`)
  und eine eingeschränkte Kopie mit dem Siegel des Originals (`ok`). Neu erzeugt mit
  `node examples/authorizer-vectors.ts … --extend` (nur angehängt).
- Der Widerrufs-Speicher übernimmt den ML-DSA-Schlüssel eines Roots vom Authorizer,
  sobald dieser ihn aus einem gültigen Token kennt (vor jeder Abfrage, alle drei
  Sprachen). Vorher konnte ein Knoten mit pq-Root aus `roots` (ohne `.pq`-Datei) keinen
  pq-Widerruf annehmen.
- Die Test-Peers nehmen bei `--token` auch die Textform `alt1…`. Das Interop prüft
  Zugang, Widerruf, Audit-Log und die Abnahmen von Phase 3 und 3b jetzt in beiden
  Profilen (je 9 Kombinationen, alle grün).
- **Gefunden**: Fehlte beim Start der ML-DSA-Schlüssel eines pq-Roots, verwarf der
  Speicher die gespeicherten pq-Widerrufe, behielt aber `maxSeq` aus der Datei. Der
  Knoten holte sie nie wieder, und widerrufene Tokens galten nach dem Neustart wieder.
  Jetzt liest der Knoten `roots/<root-id>.pq` vor `revocations/`, ungeprüfte Einträge
  warten, und gelernte Schlüssel werden gespeichert (11.4). Ohne Schlüssel antworten
  alle drei jetzt `root` statt `invalid`, wie 11.4 es verlangt.
- **Gefunden**: Im Profil `pq` kostete eine warme Verbindung mit Token beim ersten
  Kontakt 34 statt 17 Byte mehr: Die `token-ref`s standen auch im HELLO der
  Abruf-Verbindung, die keine Frames trägt. Jetzt fehlen sie dort (4.1, SOLL).
- **Gefunden**: Der Rust-Knoten nahm beim Lernen des Schlüssels die Sperren von
  Authorizer und Widerrufs-Speicher in umgekehrter Reihenfolge wie die Abfrage der
  Widerrufe. Nach dem ersten Token im Profil `pq` blieb er hängen. Jetzt überall erst der
  Speicher, dann der Authorizer.
- `metadata` in `node.json` (11.4) in allen drei Sprachen: geprüft wie die Grenzen
  (0 oder 1, `vectors/config.json`), in `admin.config.get` und `.set` und im Schema
  von `admin.config.set`. Ein Knoten aus der Datei bietet die Stufe im HELLO an.

Im Code geprüft (offene Punkte, 2026-12-21):
- Token-Textform (11.2): `tokens.json` hat `token_text` (4 gültige Texte, 8 ungültige:
  Füllbits ungleich null, Padding, Präfix eines Tickets, Leerzeichen innen); Go
  vergleicht jetzt wie bei Peer-ID und Ticket die Neucodierung.
- `js/examples/revocation-vectors.ts` signiert ML-DSA deterministisch
  (`signRevocation(…, { deterministic: true })`); `revocation.json` ist reproduzierbar
  (die Einträge im Profil `pq` haben sich dabei einmal geändert).
- CALLs warten auf die Tokens aus dem HELLO (8.7), in allen drei Implementierungen;
  vorher bekam ein Aufruf unter Last gelegentlich `403`.
- Datalog: Endet die Auswertung wegen der Zeit, wird sie einmal wiederholt (9.2), in
  allen drei Implementierungen (JS `run_limit`/`timeout`, Go
  `ErrWorldRunLimitTimeout`, Rust `RunLimit::Timeout`). Ein Test mit Frist 300 ms ist
  auf 1 s gestellt. Die TS-Suite war danach 8 von 8 Mal grün.

Im Code geprüft (Schritt 4.4, 2026-12-21):
- Tickets (2) in allen drei Implementierungen gegen `vectors/ticket.json` (aus Go):
  7 gültige (classic und pq, mit und ohne `static-ek`, 16 Adressen, Relay, lokale
  Adresse) byte-gleich erzeugt, 3 Aliase (Großbuchstaben, gemischt, Leerraum außen),
  27 ungültige.
- `alligator-admin ticket create [node.json] [--addr …] [--static-ek] [--qr]` und
  `ticket show <ticket|datei> [--qr]`; ohne `--addr` die Listen-Adressen außer
  `0.0.0.0`/`::`. QR-Encoder ohne Bibliothek (`admin/src/qr.ts`), geprüft gegen Werte
  aus ISO/IEC 18004 und mit einem unabhängigen Decoder im Test.

Im Code geprüft (Ed25519-Regel aus 1, 2026-12-21):
- Peer-IDs und Root-IDs mit Torsionsanteil werden in allen drei Implementierungen
  abgelehnt (`[L]A = O`; Go über `[L−1]A + A`, Rust `is_torsion_free`, JS
  `isTorsionFree`). `vectors/identity.json`: B + T für T der Ordnung 2, 4 und 8.
- JS prüft Ed25519 für Records und Widerrufe mit `verifyEd25519`, das die Gleichung
  ohne Cofactor selbst rechnet wie Go: `s < L`, `encode([s]B − [k]A)` byte-gleich R
  (berichtigt in 0.42; zuerst noble mit `zip215: false` und R ohne Torsionsanteil,
  das kostete eine zweite teure Prüfung). Geprüfte Schlüssel merkt sich JS (4096),
  denn `isTorsionFree` kostet in noble rund 2,3 ms. Neue ungültige Fälle, die nur mit Cofactor gültig
  sind: in `address-record.json` R mit Torsionsanteil und Peer-ID mit
  Torsionsanteil, in `revocation.json` R mit Torsionsanteil.
- Das Fuzzkorpus aus Go enthielt eine HELLO mit einem zufälligen Kurvenpunkt als
  Schlüssel (Torsionsanteil); sie ist jetzt in allen drei Sprachen ungültig, die
  Erwartung in `fuzz-corpus.json` ist neu erzeugt (nur dieser Eintrag geändert).
- `js/examples/revocation-vectors.ts` erzeugt die Fälle im Profil `pq` nicht
  reproduzierbar (ML-DSA signiert randomisiert); der neue Fall wurde darum
  eingefügt, die übrigen Einträge blieben unverändert.

Im Code geprüft (Schritt 4.3, 2026-12-21):
- Adress-Records (2) in allen drei Implementierungen gegen
  `vectors/address-record.json` (aus Go): 6 gültige Records byte-gleich erzeugt
  (classic, pq mit und ohne `static-ek`, 16 Adressen, Relay-Adresse), 35 ungültige,
  der Grenzfall R = Neutralelement, 3 Abläufe für den Speicher (höchste `seq`,
  Zukunft und Ablauf, voller Speicher).
- Ed25519: Go `crypto/ed25519` und Rust `verify` (nicht `verify_strict`) prüfen ohne
  Cofactor; JS (noble) nur mit Cofactor und hier mit `zip215: false`.

Im Code geprüft (Schritt 4.2, 2026-12-21):
- Multiaddr nach 2 in allen drei Implementierungen ohne Bibliothek, gegen
  `vectors/multiaddr.json` (aus Go): 19 gültige Formen mit Bytes und Wählziel, 9 Aliase,
  36 ungültige Texte, 19 ungültige Bytes. Go (`netip`) und Rust geben die kanonische
  IPv6-Form von selbst aus, JS mit eigenem Formatierer; alle drei gleich.
- Happy Eyeballs: Hängt der erste Versuch, gewinnt der zweite nach 250 ms; nach einem
  Fehlschlag beginnt der nächste sofort; ein falscher Peer an einer Adresse ist kein
  Treffer.
- `listen` in `node.json` (11.4) läuft über denselben Parser; `vectors/config.json`
  unverändert grün.
- Unter Windows scheitert ein abgelehnter Verbindungsaufbau in Rust (tokio) erst nach
  etwa 2 s, in Go und Node sofort; mit mehreren Adressen fängt der Versatz das ab.

Im Code geprüft (nach der Abnahme Phase 3b, 2026-12-21):
- Lokaler Transport ohne Grenzen pro IP (9.2, 11.1): Für lokale Verbindungen gelten in
  allen drei Implementierungen nur `connections` und `handshakes`; 20 lokale
  Verbindungen auf einmal (über `handshakeRate` und `connectionsPerIp`) gehen durch.
- Die Befehlszeile nimmt lokal `admin.seed`, wenn es die Datei gibt (11): `admin.peers`
  zeigt lokal dieselbe Peer-ID wie über das Netz.

Im Code geprüft (Phase 4f, Verbindungsmanager, 0.111, 2026-12-23):
- `$goaway` und `421` in allen drei Sprachen: Ein `CALL`, der das `$goaway` kreuzt, bekommt
  `421`, und der Handler lief nicht; laufende Aufrufe enden normal; Leerlauf und sanftes
  Schließen senden den richtigen Grund.
- Pool und Aufbau: Gleichzeitige `nodeConnect` wählen einmal; beide Seiten behalten dieselbe
  Verbindung; direkt geht vor Relay; zwei Wege über dasselbe Relay teilen sich eine Verbindung.
- Wartezeiten, Grenzen, dauerhafte Peers, Hole Punching von selbst und Netzwechsel mit
  eingesetzter Uhr und eingesetzter Liste der Schnittstellen. Einen Platz unter `limits.dials`
  braucht jeder Versuch auch mit `"connect": false`; ein Versuch über ein Relay braucht genau
  einen, auch wenn `dials` 1 ist und die Anwendung dasselbe Relay gerade selbst wählt.
- Verteiler: Nach einem Testaufruf ohne Aussage (`421`, Abbruch, `notify`) ist der nächste
  Aufruf der Testaufruf (`vectors/balance.json`, 7 Abläufe für Ausfälle).
- `admin.config.get` zeigt alle Schlüssel aus 11.4 außer `v`, `seed`, `appKey` und `appKeyFile`.

Im Code geprüft (Phase 4f, Schritt 4f.8, 0.120, 2026-12-23), in der Docker-Testumgebung mit echtem NAT
(`node interop/docker-nat.ts`, 46 Szenarien, dazu `idle` für 10 min Leerlauf; PLANUNG 71):
- Finden nur mit der Peer-ID (`$lookup`) in allen 9 Sprachpaaren: über das Relay verbunden, dann
  ohne Zutun direkt. Alle Netze liegen in einem Container, also ohne Laufzeit im Netz: im Median 6
  bis 181 ms bis `relayed`, 12 bis 254 ms bis `direct`.
- Symmetrisches NAT: bleibt `relayed`, Aufrufe gehen vor, während und nach dem Hole Punching.
- Relay 6 s weg: dauerhafte Peers und Reservierungen sind 0 bis 11 s nach dem Neustart wieder da.
- LAN: mit `mdns` direkt und nie über das Relay, ohne den Schlüssel kein UDP-Paket.
- Neue IP: bemerkt nach 59 s, alle Verbindungen nach 83 bis 84 s wieder da.
- Leerlauf, 10 min: je gehaltene Verbindung nur das Keepalive von TCP (40 bis 80 Pakete, 2 bis 4 KB).
  Zum Relay kam bis 0.177 `$ping` wegen der offenen Reservierung dazu (8 bis 11 KB), seit 0.178 nicht mehr.

Im Code geprüft (Phase 4d, Schritt 4d.2, 0.122, 2026-12-23; PLANUNG 69):
- Routing-Tabelle und Speicher der DHT (2.2) in allen drei Sprachen gegen 49 Folgen von Ereignissen
  (`vectors/dht-table.json`), darunter drei lange Zufallsfolgen und IDs mit 160 und 256 Bit.

Im Code geprüft (Phase 4d, Schritt 4d.3, 0.126, 2026-12-23; PLANUNG 69), nur auf `127.0.0.1` unter
Windows 11:
- UDP-Dienst der DHT (2.3) in allen drei Sprachen: Zeitfenster, Wiederholung und Grenzen gegen 10
  Folgen von Ereignissen (`vectors/dht-guard.json`); je Sprache drei Knoten, die einander finden;
  Rollenwechsel; falsche, fremde und wiederholte Pakete; geschlossener Port und zu großes Paket.
- `interop/dht.ts`: Jede Sprache fragt Knoten aus `node.json` in jeder Sprache (9 Kombinationen) mit
  `ping`, `store`, `find_value` und `find_node` und liest die Einträge aller drei. Gemessen: Anfrage
  und Antwort 256/256 (`ping`), 416/1232 (`find_node`, `find_value`) und 1232/256 Byte (`store`). Ohne
  `dht` hat der Prozess keinen UDP-Socket, mit `dht` einen.
- Nicht geprüft: Linux und macOS, IPv6 zwischen zwei Rechnern, `0.0.0.0` und die Frage der Firewall
  dabei.

Im Code geprüft (Phase 4d, Schritt 4d.4, 0.128, 2026-12-23; PLANUNG 69), nur auf `127.0.0.1` unter
Windows 11:
- Suche, Zeiten zum Veröffentlichen und `dht.cache` in allen drei Sprachen gegen
  `vectors/dht-search.json`; je Sprache ein Netz mit 11 Knoten, in dem jeder jeden findet; Server, die
  schweigen, lügen oder ungültige Einträge liefern; Tageswechsel, Rollenwechsel, wachsendes Netz,
  Auskunft und Löschung; Weiterleitung des UDP-Ports gegen einen nachgebauten Router.
- `interop/dht.ts` mit 12 Knoten aus `node.json` (je 4 in TypeScript, Go und Rust): Jeder findet jeden
  und ruft jeden auf, nur mit der Peer-ID (132 Paare). Dasselbe, nachdem je einer pro Sprache nur mit
  `dht.cache` neu gestartet ist, nach Mitternacht und eine Stunde später (gestellte Uhr).
- Je Sprache ein Client, der startet, solange sein Startkontakt allein ist: 5 s später kennt er auch die
  beiden Server, die danach kamen, und findet Einträge ohne den Startkontakt (seit 0.131).
- Nicht geprüft: Linux und macOS, zwei Rechner, echte Router, ein Netz mit mehr als 12 Knoten.

Im Code geprüft (Phase 4d, Schritt 4d.5, 0.129, 2026-12-23; PLANUNG 69), nur auf `127.0.0.1` unter
Windows 11:
- Pfade und Reihenfolge der Prüfungen in allen drei Sprachen gegen `vectors/dht-search.json` und
  `vectors/dht-check.json`; je Sprache Dienste und ganze Knoten mit Tokens: zwei, die sich zugleich
  prüfen, Ablauf, Widerruf, Pause, neue Prüfung vor dem Ablauf, Löschung.
- `interop/dht.ts` mit 12 Servern (je 4 in TypeScript, Go und Rust), davon 3 ohne das Recht: Die 9 mit
  Token kennen und nennen nur einander, auch wenn man sie nach den nächsten zu den anderen fragt; suchen
  und veröffentlichen können alle. Drei widerrufene Tokens wirken sofort, drei abgelaufene zum
  Zeitpunkt im Token (gestellte Uhr); keiner kommt wieder.
- Ebenda: 12 Angreifer mit den nächsten IDs zum Ziel nennen nur einander. Mit einem Pfad endet die Suche
  bei ihnen, mit drei Pfaden findet sie den Eintrag, in jeder Sprache.
- Nicht geprüft: Linux und macOS, zwei Rechner, Prüfungen durch einen NAT, viele Angreifer mit echten
  Adressen (4d.6).

Im Code geprüft (Zähler je IP-Adresse, 0.132, 2026-12-24; PLANUNG PV19, PV24), in allen drei Sprachen
(`counter-sweep.test.ts`, `counter_sweep_test.go`, in Rust in den Modulen und in
`tests/dial_limits.rs`), mit gestellter Uhr:
- Handshakes pro Sekunde, Abrufe statischer Schlüssel, eigene Versuche je Ziel-IP, falsche Codes,
  Versuche von Gästen, Anfragen und `store` der DHT, `node.nat.dialback`, `node.nat.punch`: Ein
  abgelaufener Eintrag ist nach dem Aufräumen weg, ein noch wirksamer bleibt.
- Das Aufräumen läuft mit dem Listener bzw. dem Knoten und endet mit ihm.

Im Code geprüft (Phase 4d, Schritt 4d.6, 0.134, 2026-12-24; PLANUNG 69), in einem Container unter Linux
mit eigenen Netzen, Routern und NATs (`node interop/docker-nat.ts dht`): 21 Server in drei öffentlichen
/24 (je 7 in TypeScript, Go und Rust), ein Relay, zwei Clients hinter je einem NAT, Angreifer:
- Alle Server starten zugleich und finden nach rund 7 s jeden anderen (420 Paare), rufen ihn nur mit
  der Peer-ID auf und finden nach einem Neustart nur mit `dht.cache` nach rund 2 s wieder zusammen.
- Zwei Clients finden sich nur mit der Peer-ID über die DHT, verbinden sich über das Relay und bei
  endpunktunabhängigem NAT danach direkt; bei symmetrischem NAT bleibt es beim Relay.
- Knoten mit einem anderen `appKey` bekommen kein einziges Paket zurück.
- 30 Angreifer aus einem /24, näher am Ziel als jeder Server, dazu rund 100, die auf die Buckets aller
  Server zielen: Der Eintrag bleibt für alle auffindbar, auch wenn er erst während des Angriffs hinausgeht. Mit
  `verify` kommt keiner von ihnen in eine Tabelle.
- Gemessen, mit IP- und UDP-Köpfen: eine Suche 8–9 Anfragen und 14–16 KB, mit 3 Pfaden 18–20 Anfragen
  und 31–33 KB; ein Eintrag für einen Tag 16 Anfragen und 26 KB; ohne Aufrufe in einer
  Stunde 55–81 KB je Server und 32–38 KB je Client; eine Prüfung mit `verify` 9–10 KB in `classic`,
  41–48 KB in `pq`.
- Hinter einem NAT starten 30 Clients zugleich und sind sofort auffindbar, mit den Grenzen je IP aus 9.2.
- Nicht geprüft: macOS, das echte Internet, IPv6 zwischen Rechnern, mehr als 21 Server.

Im Code geprüft (0.135, 2026-12-24; PLANUNG DX18, DX19, DX20), in TypeScript, Go und Rust:
- Ein Knoten mit wenigen Kontakten fragt auch Startkontakte, die er verloren hat; einer mit genug Kontakten
  tut es nach 1 h.
- Ein Aufruf auf einer Verbindung, die mit `$goaway` endete, bekommt `421`, nach einem Abbruch `502`.
- Wer `$goaway` sagt, bevor er zugelassen ist, bekommt für wartende Aufrufe sofort `421`; ist sein Token noch
  unterwegs oder läuft sein `$invite`, laufen sie danach. Ein Fremder fragt sechsmal hintereinander, und
  beim Knoten bleibt keine Verbindung offen.
- Einladungen in Docker (`node interop/docker-nat.ts invite`), wieder alle 69 Szenarien.
- Go, Rust: Die Verbindung wartet auf eine Antwort, die noch nicht gesendet ist; Go: Das eigene `$goaway`
  überholt keinen `CALL`.
- Go: 12 Paare von Knoten rufen einander immer im selben Augenblick auf und trennen danach, 23 040 Aufrufe.
  Vorher endete rund 1 von 100 mit `502`, und einzelne hingen 10 s. Jetzt keiner; 11 endeten mit `421`.
- Im Netz von 4d.6, mit gestellten Uhren: Ein /24 mit 7 von 21 Servern ist 90 min abgeschnitten, beide Teile
  arbeiten für sich weiter. Wieder verbunden, findet innerhalb einer Stunde jeder jeden.
- Ebenda: Angreifer aus vier /24 stehen im Weg. Einen Eintrag von vorher finden mit einem Pfad nur die
  Server, die ihn selbst speichern (240 von 600 Suchen), mit 3 Pfaden alle (600 von 600).

Im Code geprüft (Phase 4d, Schritt 4d.7, 0.136, 2026-12-24; PLANUNG 69), in Kubernetes auf einer Maschine
(Docker Desktop, ein Kubernetes-Knoten), ein Befehl: `node interop/k8s-dht.ts`:
- 21 Server und 6 Clients in TypeScript, Go und Rust, je ein Pod, `"scope": "lan"`, ohne Multicast; als
  Startkontakt nur der Name eines Headless-Service (`/dns/<service>/udp/4100`). Alle starten zugleich und sind
  7 bis 8 s nach dem Anlegen bereit. Danach findet und ruft jeder jeden nur mit der Peer-ID (702 von
  702).
- Mit einem anderen oder leeren `appKey` antwortet kein Server; solche Knoten finden niemanden und niemand
  findet sie. Ohne `appKey` startet kein Knoten.
- Drei Pods gelöscht und mit neuer IP zurück: Nach 8 bis 17 s findet jeder die neue Adresse, und bald
  danach nennt niemand mehr die alte.
- Alle 21 Server nacheinander ersetzt (`rollout restart`, rund 28 s): Clients, die gerade suchen, sind sofort
  oder nach höchstens 1 min wieder auffindbar, stille nach 4 bis 6 min (2.4, Nachsehen).
- Bereitschaft (Readiness): Mit einer TCP-Probe startet das Netz mit jeder geprüften Einstellung. Hängt sie an
  Kontakten in der DHT, blockiert es sich selbst, wenn der Service nur bereite Pods nennt oder die Pods
  nacheinander starten.
- Mit `verify` und Profil `pq` hat jeder Server 1,8 bis 4,3 s nach seinem Start alle anderen 20 geprüft.
- Zwei Netze mit demselben `appKey`, die nichts voneinander wissen, werden innerhalb rund einer Stunde (gestellte
  Uhr) eins, sobald ein Name in `bootstrap` zu beiden führt.
- Gemessen (IP-Bytes, 21 Server und 3 Clients): eine Suche 8 Anfragen und 13,3 KB. In einer Stunde, in der
  niemand sucht, 74–136 KB je Server (Median 117–122) und 67–69 KB je Client, davon rund 14 KB, weil der
  Service hier auch die Clients nennt; ein Service soll nur Server nennen. Rund 20 KB je Knoten kostet das
  Nachsehen (2.4).
- In allen drei Sprachen mit gestellter Uhr: Der Besitzer merkt, dass seine Server den Eintrag verloren haben,
  dass einer nicht mehr antwortet und dass alle Kontakte weg sind; ein `ping` über der Grenze (9.2) wartet
  und geht später hinaus. Ohne dieses Warten fehlte in 15 von 30 gemeinsamen Starts von 21 Servern mit
  `verify` mindestens ein Paar, damit in keinem von 20.
- In allen drei Sprachen: Nennt die DHT zuerst den Record von vor einem Umzug und danach den neuen, wählt
  `nodeConnect` beide Adressen und verbindet sich, ob an der alten niemand antwortet oder jemand ablehnt.
- Nicht geprüft: mehrere Kubernetes-Knoten, andere Pod-Netze, NetworkPolicy, IPv6 im Cluster, mehr als 27 Pods;
  dass höchstens 4 Prüfungen zugleich laufen, zeigen nur Vektoren und Tests, nicht der Cluster.

Im Code geprüft (Phase 4d, Schritt 4d.8, 0.142, 2026-12-24; PLANUNG 69):
- Mainline-DHT (2.5) in allen drei Sprachen gegen `vectors/mainline.json`: Beispiele aus BEP 44, bencode,
  Anfragen und Antworten, Tagesschlüssel, Einträge, Längen und `mainline.cache`; dazu Fuzzing der Antworten.
  Unit-Tests nur auf `127.0.0.1`.
- `interop/docker-nat.ts mainline`: 6 Knoten (TypeScript, Go, Rust) in drei öffentlichen Netzen eines Containers
  ohne Netz nach außen, dazu 12 Knoten eines eigenen Testservers und 12 der Bibliothek `mainline` 8.0.1; in zwei
  Läufen nacheinander grün. Jeder findet jeden nur mit der Peer-ID, auch über die Knoten der Bibliothek. Ein
  ehrlicher von acht Knoten genügt, auch wenn die anderen sieben falsch signieren, alte Einträge oder fremde Schlüssel
  liefern, schweigen oder unlesbar antworten.
- Ohne `mainline` geht kein UDP-Paket und keine DNS-Frage hinaus. Ist die Mainline-DHT gesperrt, läuft der Knoten
  weiter und ist rund 5 s nach dem Freigeben wieder dabei.
- Mit verstellter Uhr: erneuert nach 60 min, ein gestoppter Knoten ist nach 2 h weg, und über Mitternacht hinweg
  findet jeder jeden.
- Nicht geprüft: das öffentliche Netz (siehe „Noch offen“), NAT zwischen Knoten und Mainline-DHT, Firewalls unter
  Windows und macOS, ein Netz mit Tausenden Knoten.

Im Code geprüft (Schritt HL.1, 0.150, 2026-12-25; PLANUNG HL), in TypeScript, Go und Rust:
- Zu lange geprüft (8.5, 9.2): Ein Token, dessen Check 8 Millionen Kombinationen durchgeht (`slow` in
  `vectors/authorizer.json`), ergibt in allen neun Paaren aus Aufrufer und Knoten `429` `busy`, nie `403`. Hat der Peer
  dazu ein Token, das den Aufruf erlaubt, ist er erlaubt.
- Dauer einer solchen Prüfung ohne die Grenze der Schritte: 11 s in JS, 40 s in Rust (ohne Optimierung), 13 ms in Go. Mit ihr und der
  Grenze je Peer dauern 501 Aufrufe hintereinander zusammen unter 1 s. Kostet eine Prüfung fünfmal so viel wie hier, sind es
  mit der Grenze der Dauer (0.151) weiter 0,5 s; mit der Zahl allein war Rust nach 40 s noch nicht fertig.
- Das Token `bomb` (zu viele Facts durch eine Regel) gibt in Go `429`, in JS und Rust `403`: `biscuit-go` zählt die Facts
  erst nach der ganzen Regel und läuft vorher in die Zeitgrenze. Beides ist erlaubt (8.5).

Im Code geprüft (Schritt KP, 0.152, 2026-12-25; PLANUNG KP), in TypeScript, Go und Rust:
- Knoten beenden (6.6): Mit `closeWaitS` 20 läuft ein Aufruf von 3 s zu Ende, und sein Handler wählt dabei noch
  einen anderen Knoten. Mit 1 bricht er nach 1 s mit `502` ab. Ein offener Hold hält das Beenden auch bei 3600 nicht auf.
- Limits eines Containers (12.5): `vectors/cgroup.json`, dazu unter Linux 6.8 mit cgroup v2 in einer virtuellen Maschine:
  halber Kern und 512 MB, an der Gruppe darüber und an der eigenen, von außen und mit eigenem cgroup-Namespace gesehen.
  Ist das Limit ausgeschöpft, meldet jede Sprache 0 % freie CPU, während der Rechner fast leer ist.
- In einem Cluster (Kubernetes 1.33, ein Rechner, Service in Go): Ein über `admin.revocations.put` übergebener
  Widerruf wirkte nur in einer von zwei Instanzen und war nach dem Austausch der Pods weg. Mit `token revoke --node`
  und einem Secret wies danach jede Instanz das Token ab. Ein Aufruf von 20 s überlebte den Austausch mit `closeWaitS` 30,
  mit dem Standard endete er mit `502`.
- Nicht geprüft: ein Cluster mit mehreren Rechnern, `node.load.*` in einem Pod (der Cluster lief mit cgroup v1), Windows.

Im Code geprüft (Schritt PW, 0.153, 2026-12-25; PLANUNG PW), in TypeScript, Go und Rust:
- Port-Weiterleitung (12.6) in allen neun Sprachpaaren direkt und in sechs Reihenfolgen über ein Relay (`interop/forward.ts`,
  246 Prüfungen): 1 MB in jede Richtung mit gleichem SHA-256, jede Seite endet einmal zuerst, zwei Abbrüche, unbekannter Name,
  nicht erreichbares Ziel und fehlendes Recht. Ein Abbruch kommt beim Programm als Abbruch an, nicht als normales Ende.
- Eine laufende Weiterleitung endet nach einem Widerruf und nach dem Ablauf des Tokens; mit einem Token für `ssh` und einem
  zweiten Ziel gibt dieses `403`.
- Mit dem Befehl `alligator` unter Windows gegen einen SSH-Server (OpenSSH, in einem Container): Anmeldung mit Schlüssel über
  einen Port und über `ProxyCommand`, mit dem SSH von Windows und dem von Git; 3 MB aus einer Sitzung und eine Datei mit `scp`.
  Nach dem Widerruf brach die Sitzung ab.
- Nicht geprüft: Tage lange Sitzungen, ein Ziel hinter einem DNS-Namen mit wechselnder Adresse, der Durchsatz.

Noch offen:
- Mainline-DHT: gegen das öffentliche Netz ist sie nie gelaufen, nur gegen den eigenen Testserver und die Bibliothek
  `mainline` im Container. Offen ist, wie viele der Knoten dort veränderliche Einträge nehmen, wie lange sie sie
  halten und ob die Standard-Startkontakte antworten.
- Mainline-DHT: eine an die eigene IP gebundene ID (BEP 42). Knoten, die sie verlangen, nehmen `put` von einer
  zufälligen ID womöglich nicht an.
- Verbindungsmanager: die Reihenfolge der Klassen und Hole Punching im echten Internet.
- `$goaway` mit Grund 3 verstehen alle Bibliotheken, aber noch keine sendet ihn: Über einer
  Grenze schließt ein Knoten die neue Verbindung noch ohne `$goaway` (9.2).
- Ein Verteiler, der Verbindungen über den Verbindungsmanager bekommt, statt selbst zu wählen
  (PLANUNG VM13).
- QR-Code einmal mit einer Handy-Kamera lesen (kein QR-Leser auf dem Testrechner).
- mDNS über IPv6 (`ff02::fb`): Antworten enthalten AAAA, gefragt wird nur über IPv4.
- mDNS in einem echten LAN mit mehreren Rechnern (bisher ein Pod; zwischen Pods gibt es in
  Kubernetes kein Multicast).
- pkarr: ein eigener Relay als Dienst (bisher nur der Test-Relay im Speicher); in Rust
  `https://` erst mit TLS (Phase 5).
- Auskunft, Löschung und Widerrufe über alle Knoten eines Netzes (`alligator
  privacy …`, 13.4; Widerrufe an Knoten ohne Verbindung untereinander) fehlen noch;
  bisher ein Knoten zur Zeit.
- Lokaler Transport unter Unix: Go nur mit `GOOS=linux go vet` geprüft, Rust nur
  geschrieben (kein Linux-Ziel installiert); gelaufen ist nur die Named Pipe. In CI unter
  Linux laufen lassen.
- Rate-Limit für `$revocations` (8.8, KANN) zusammen mit den übrigen Rate-Limits.
- Hole Punching: Erfolgsquote mit TCP außerhalb der Testumgebung (echte Router,
  Mobilfunk), auch für den reinen Wähl-Modus in TS (seit 0.77).
- YubiKey: ob sich Biscuit-Blöcke mit einem Ed25519-Schlüssel auf dem YubiKey
  signieren lassen.

## Anhang B: Testvektoren (zu erstellen)

- Peer-ID: Seed → Ed25519-Public-Key → binäre Peer-ID → Textform, für beide Profile;
  im Profil `pq` mit abgeleitetem ML-KEM-Schlüsselpaar (`d ‖ z`, `ek`, Hash).
- Ed25519 → X25519 (privat und öffentlich).
- Vollständiger Noise-IK-Handshake mit festen Ephemeral-Keys inkl. HELLO-Payloads.
- Frames: Bytes für jedes Frame-Beispiel.
- Manifest-Bytes und `manifest-hash` für ein Beispiel-Manifest, das leere Manifest
  (`80`, Hash `fc8447d55641beee0c65d385e8d8539a`) und eines, dessen Reihenfolge nach
  UTF-8 von der nach UTF-16 abweicht; seit 0.84 IDs am Rand des Bereichs des Protokolls
  (2^20 − 1 und 2^21 gültig, 2^20 und 2^21 − 1 ungültig, 7.1).
- CBOR-Werte nach 5.4 (gültig und ungültig, auch nicht kanonische Codierungen).
- Adress-Record (mit `external_aad`), Widerrufseintrag und Ticket für einen Beispiel-Peer.
- Einladung (`vectors/invite.json`, erstellt): gültige, zu lange, Auswahl der Adressen,
  Aliase mit Links, ungültige, `code-hash` und `id` (2, seit 0.81); seit 0.83 Datensätze in
  `invites/` (2 gültige, 13 ungültige), seit 0.148 auch ein älterer mit einer Zahl im
  unbenutzten Feld einer Einlösung (`old_records`).
- Eigene DHT (2.1, seit 0.121): `vectors/dht-blind.json` (erstellt): 7 Tagesschlüssel mit
  Signatur, 5 Grenzfälle von `h`, 9 abgelehnte Schlüssel, 12 ungültige Signaturen.
  `vectors/dht.json` (erstellt): 6 Ableitungen (`k_net`, `k_dht`, `node-id`, `blind-key`,
  `target`, `k_rec`), 7 Einträge mit Record, 27 gelesene Einträge mit Ergebnis (Schlüssel,
  Tag, Signatur, Zeit, `seq`, Record), 21 mit falscher Form, 21 Nachrichten mit Paket in
  allen drei Größen, 6 falsch signierte Antworten, 59 ungültige Nachrichten, 21 ungültige
  Pakete.
- Zustandsautomat (`vectors/call-states.json`, erstellt): 42 Folgen von Ereignissen für
  Aufrufer und Aufgerufenen in kind 0 bis 3 (seit 0.214 auch mit größerem Fenster, 5.7) mit Frames, Meldung an die Anwendung,
  Zustand und Credits nach jedem Schritt. Die Erwartungen berechnet ein eigenes Modell
  (`vectors/call-states.py`), nicht eine der drei Implementierungen.
- Datagramme (5.7, `vectors/datagram.json`, erstellt, seit 0.187): 3 Schlüssel, 5 Datagramme, 11 abgelehnte, 10 Folgen von
  Zählern (doppelt, vertauscht, zu alt) und 14 Inhalte. Die Erwartungen berechnet ein eigenes Modell in Python
  (`vectors/datagram.py`).
- Tabelle und Speicher der DHT (`vectors/dht-table.json`, erstellt, seit 0.122): 56 Folgen von
  Ereignissen (Kandidat, Antwort, Fehlversuch, Entfernen, Suche der nächsten Kontakte, `store`,
  Lesen, Aufräumen) mit dem nächsten Kontakt für `ping`, dem Ergebnis und dem Zustand danach (2.2);
  sieben davon seit 0.134 mit vielen nahen Kontakten aus wenigen Netzen.
  Die Erwartungen berechnet ein eigenes Modell (`vectors/dht-table.py`).
- Annahme von Anfragen der DHT (`vectors/dht-guard.json`, erstellt, seit 0.126): 10 Folgen mit 467
  Ereignissen (Anfrage, `store`, eigener `ping`) mit der Entscheidung und der Zahl der gemerkten
  Nonces (2.3), auch mit verstellter Uhr. Die Erwartungen berechnet ein eigenes Modell
  (`vectors/dht-guard.py`).
- Suchen und Veröffentlichen in der DHT (`vectors/dht-search.json`, erstellt, seit 0.128): 12 Suchen
  Schritt für Schritt (wer wird gefragt, Ende, Ergebnis), 20 Ziele in einem Bucket, 8 Zeitpläne zum
  Veröffentlichen, 6 Zeiten mit den Tagen einer Suche, 6 Inhalte von `dht.cache` und 12 kaputte (2.4,
  11.4); seit 0.129 dazu 22 Suchen auf getrennten Pfaden, seit 0.134 dazu 15 mit Servern aus mehreren
  Netzen und 10 Wartezeiten ohne Startkontakt. Die Erwartungen berechnet ein eigenes Modell
  (`vectors/dht-search.py`).
- Prüfungen von Kontakten der DHT (`vectors/dht-check.json`, erstellt, seit 0.129): 15 Folgen mit 1203
  Ereignissen (gewünscht, an der Reihe, zu Ende, vergessen, Pause), wer als Nächstes geprüft wird, wer
  wegfällt und wer pausiert, dazu 34 Zeiten für eine neue Prüfung (2.3). Die Erwartungen berechnet ein
  eigenes Modell (`vectors/dht-check.py`).
- Profil `pq` (`vectors/noise-ik-pq.json`, erstellt): vollständiger Handshake mit festen
  Ephemeral-Keys und festem ML-KEM-Zufall, mit HELLOs, `h`, `k1`, `k2`, `ss-e`, `ss-r`,
  `ss-i`, `k1'` und `k2'`, für fünf Fälle: beide Schlüssel bekannt, erster Kontakt mit
  `static-ek-i`, Abruf von `static-ek-r`, Responder kennt `ek-i` nicht, beide bekannt in
  Stufe 1. Reihenfolge des ML-KEM-Zufalls: Initiator 64 Byte KeyGen (`d ‖ z`), dann
  32 Byte Encaps an `ek-r`; Responder 32 Byte Encaps an `kem-ek`, dann 32 Byte an `ek-i`.
- Metadaten: Padmé-Zielgrößen für eine Liste von Längen; Nachricht mit `PAD`; HELLO mit
  0 und 8 `token-ref`s gleicher Größe; verdeckte mDNS-ID und
  verschlüsselter pkarr-Eintrag für einen Beispiel-`appKey`.
- Root-ID, ML-DSA-65-Siegel und Widerruf mit zwei Signaturen.
- Token-Text (`alt1…`), Schlüsseldatei des Roots mit fester Passphrase und festem Salt.
- Biscuit (erstellt): Vorprüfung nach 8.2 mit der Positivliste für v3.0
  (`vectors/token-precheck.json`, 47 Fälle, davon 14 mit einem doppelten Feld); Tokens und
  Widerruf (Profil `classic`) aus
  `alligator` mit Entscheidungen nach 8.5 (`vectors/tokens.json`).
- Ende eines Tokens (`vectors/token-end.json`, erstellt; seit 0.200): 15 Tokens, je mit der Sekunde, ab der es nicht mehr gilt (8.10),
  und mit dem Ende aus dem Authority-Block für `until` (8.8); erzeugt mit `go/cmd/vectors`.
- Authorizer (`vectors/authorizer.json`, erstellt): Abläufe aus Vorlegen, Aufrufen und
  Widerrufen mit erwartetem Ergebnis und Herkunft aus dem Cache, beide Profile; Facts
  eines Aufrufs als Datalog-Text (8.3), auch das Token eines anderen Peers (Ergebnis
  `holder`, 8.7). Die Grenzen setzen 1000 ms statt 5 ms, damit
  die Ergebnisse nicht von der Last abhängen; nur der Ablauf „Zeitgrenze überschritten“
  setzt 0 ms.
- Widerruf (`vectors/revocation.json`, erstellt): 25 Einträge in beiden Profilen
  (3 gültig, 22 ungültig: `external_aad`, fremder Root, Header, Codierung, Länge der
  ID, Reihenfolge und Zahl der Signaturen, ML-DSA-Schlüssel) und ein Ablauf von 15
  Schritten für den Speicher (Ergebnisse nach 8.8, Antworten auf `since`, Löschen
  nach `until`).
- Vollmacht (`vectors/mandate.json`, erstellt; seit 0.203): 49 Fälle in beiden Profilen (5 gültig, 44 ungültig: Form, Bereich,
  Zeiten, Codierung, `external_aad`, fremde Schlüssel), je mit dem Ergebnis vor der Prüfung der Signaturen (8.13), wann
  eine Vollmacht gilt, und seit 0.206 die Textform `alm1…` (11.2, 12 Fälle).
- Vollmacht im Knoten (`vectors/partner.json`, erstellt; seit 0.204): 21 Formen des Bündels und 23 Abläufe aus Vorlegen, Aufrufen,
  Gruppen, Zulassung und Widerrufen, in beiden Profilen, mit der Zeit jedes Schritts und dem, was gespeichert wird (8.7, 8.8, 8.13).
- Konfiguration (`vectors/config.json`, erstellt): 24 Fälle für `node.json` mit
  vollständigem Ergebnis bzw. allen Fehlern (Pfad, Code), 14 Texte für `access.datalog`
  mit Facts und kanonischem Text bzw. Zeile des Fehlers (11.4, 8.4). Seit 0.82 auch Roots
  mit Bereich, seit 0.83 `invite`, seit 0.100 `mdns` und `connect`, seit 0.112 `peers`,
  seit 0.121 `dht`, seit 0.125 `relay.guests`, seit 0.126 die Grenzen der DHT, seit 0.142 `mainline`,
  seit 0.144 `appKeyFile` (235 Fälle für `node.json`, dazu 18 Inhalte der App-Key-Datei).
- Erneuerung des `appKey` (`vectors/renewal.json`, erstellt, seit 0.154): 59 Zettel (14 gültig, 45 ungültig), 154 Schlüsselringe
  mit 1942 Schritten (annehmen, erneuern, noch einmal signieren, was wann gilt, wer ausgeschlossen ist, Inhalt von
  `renewals.key`), darunter 48 zufällige und die Versuche eines Diebs und zweier, die einander helfen, und 3 Mengen von Zetteln, die in jeder Reihenfolge dasselbe ergeben müssen. Die
  Erwartungen berechnet ein eigenes Modell in Python (`vectors/renewal.py`). Zettel von Roots des Profils `pq` mit beiden
  Signaturen: `vectors/renewal-pq.json` (17, davon 2 gültig).
- Transporte mit mehreren Streams (5.5, `vectors/transport-stream.json`, erstellt, seit 0.158): 18 Schlüssel, 4 Folgen von
  Nachrichten, die größte Nachricht, 11 abgelehnte (anderer Stream, andere Richtung, vertauscht, wiederholt, ausgelassen,
  verändert) und 9 Enden eines Streams. Die Erwartungen berechnet ein eigenes Modell in Python (`vectors/transport-stream.py`).
- Mainline-DHT (`vectors/mainline.json`, erstellt, seit 0.142): die Beispiele aus BEP 44 mit Ziel und Signatur,
  gültiges und ungültiges bencode, die 4 Anfragen und 41 Antworten (gültig, abgelehnt, keine), 6 Tagesschlüssel mit
  Ziel, 5 erzeugte Einträge (beide Profile, ohne Adresse, größte `seq`, 16 Adressen in der zweiten Größe) und 19 gelesene
  mit dem ersten Fehler (auch 996 Byte, das Längste), 24 Längen vor und nach dem Auffüllen, `mainline.cache` (2.5). Die Erwartungen berechnet ein eigenes
  Modell in Python (`vectors/mainline.py`).
- Schemas (`vectors/schema.json`, erstellt): 76 Fälle (Schema als JSON, Wert als
  CBOR-Hex) mit erstem Verstoß (Pfad, Grund, Meldung) und die Beschreibungen der
  33 Admin-Methoden (7.2, 9.3, 11.1). Seit 0.146 dazu Texte in mehreren Sprachen (7.2): `texts` (Wahl
  eines Textes), `answers` (ganze Antworten) und `asks` (Argumente von `$describe`).
- Datenschutz: Widerrufseintrag mit `until`.
- Audit-Log (`vectors/audit.json`, erstellt): `log-key`, Pseudonyme zweier Peers, 23
  Adressen (15 gültig mit Schreibweise und Kürzung, 8 ungültig), 8 Einträge als CBOR
  und ein Ablauf von 16 Schritten (Rate 3: Verwerfen, `dropped`, Kürzen, Löschen); seit 0.147 fünf weitere: mit anderen
  Fristen (`ipDays` 0; 30 und 365 Tage), einem vollen Tag, Zugriffen aus und an.
- Relay-Adresse als Multiaddr; Items von `node.relay.connect` als Byte-Stream mit innerem
  Handshake; Ablauf `node.nat.punch`/`node.nat.sync`.
- Lastverteilung: Auswahl nach Rendezvous-Hashing für feste Schlüssel und Anbieterlisten
  (gleiche Wahl in allen drei Sprachen); Filter nach `must` und Wert `f` für Beispiele
  aus `load`, `hw` und `needs`.
- Zustandsautomat (Anhang E): Folgen von Ereignissen mit erwarteten Zuständen und Frames.

## Anhang C: CDDL

Zum Lesen (informativ): CDDL (RFC 8610) beschreibt, wie die CBOR-Daten aufgebaut sind. Verbindlich ist
der Block darunter; die Tabelle erklärt nur die Schreibweisen, die in ihm vorkommen.

| Schreibweise | Bedeutung |
|---|---|
| `name = …` | Regel: `name` steht überall für das, was rechts steht |
| `a / b` | `a` oder `b`; Klammern `(a / b)` fassen zusammen |
| `[a, b]` | Array mit diesen Elementen in dieser Reihenfolge |
| `[0, id: u53]` | `id:` benennt ein Element nur zum Lesen; übertragen wird allein der Wert |
| `{"desc": a}`, `{"desc" => a}` | Map mit dem Text-Schlüssel `"desc"` und einem Wert der Art `a` |
| `{* tstr => a}` | Map mit beliebigen Text-Schlüsseln, jeder mit einem Wert der Art `a` |
| `? a` | `a` darf fehlen |
| `* a`, `+ a` | `a` beliebig oft (auch keinmal), mindestens einmal |
| `0*8 a`, `1*4 a` | `a` höchstens 8-mal, ein- bis viermal |
| `"pq"`, `0`, `false` | genau dieser Text, diese Zahl, dieser Wert |
| `uint`, `int`, `float` | ganze Zahl ohne Vorzeichen, ganze Zahl, Gleitkommazahl |
| `0..100` | ganze Zahl von 0 bis 100 |
| `tstr`, `bstr` | Text (UTF-8), Bytes |
| `bstr .size 16` | genau 16 Bytes; `tstr .size (0..64)`: Text mit höchstens 64 Byte |
| `bool`, `null`, `any` | `true` oder `false`, kein Wert, ein beliebiger Wert |
| `; …` | Kommentar bis zum Ende der Zeile |

```cddl
peer-id        = peer-id-classic / peer-id-pq
peer-id-classic = bstr .size 34           ; 0xED 0x01 ‖ Ed25519-Public-Key
peer-id-pq     = bstr .size 68            ; 0x81 0x80 0xC0 0x01 ‖ Ed25519-PK ‖ BLAKE2s-256(ML-KEM-ek)
root-id        = peer-id-classic / bstr .size 68   ; pq: 0x82 0x80 0xC0 0x01 ‖ Ed25519-PK ‖ BLAKE2s-256(ML-DSA-pk)
kem-ek         = bstr .size 1184
kem-ct         = bstr .size 1088
hash16         = bstr .size 16
multiaddr      = bstr                     ; binäre Multiaddr
token-ref      = hash16
manifest-hash  = hash16

features = uint                           ; Bits 0–1: Metadaten-Stufe 0 oder 1 (2, 3 ungültig); Bit 2, nur
                                          ; in HELLO_I: stellt nur eine Frage (5.2); Bit 3:
                                          ; Relay mit Gästen (12.3); Bits 4–5: node.key.sync
                                          ; (2.6); Bit 6: wählt auch über QUIC (3.2); sonst 0
pad      = bstr

hello-i = hello-i-classic / hello-i-pq
hello-r = hello-r-classic / hello-r-pq
hello-i-classic = [features, peer-id-classic, manifest-hash, ? [* token-ref], ? pad]
hello-r-classic = [features, manifest-hash, ? [* token-ref], ? pad]
; Liste und pad sind am Typ unterscheidbar; ab Metadaten-Stufe 1 sind beide Pflicht (4)
hello-i-pq      = [features, peer-id-pq, manifest-hash, [* token-ref],
                   kem-ek, kem-ct-r: kem-ct / null, static-ek-i: kem-ek / null, ? pad]
hello-r-pq      = [features, manifest-hash, [* token-ref],
                   kem-ct, kem-ct-i: kem-ct / null, static-ek-r: kem-ek / null, ? pad]
; pq: kem-ek 1184 Byte, kem-ct 1088 Byte; ein fehlender Wert ist CBOR null, ein leerer
; oder anders langer bstr ist ungültig. Abruf (4.1): kem-ct-r = null und static-ek-i = null
; in HELLO_I; kem-ct-i = null und static-ek-r gesetzt in HELLO_R.

frame  = notify / call / item / done / error / credit / pad-frame
notify = [0, method: u53, args: [* any]]
call   = [1, id: u53, method: u53, args: [* any]]
item   = [2, id: u53, value: any]
done   = [3, id: u53, ? result: any]
error  = [4, id: u53, code: u53, ? message: tstr .size (0..1024)]
credit = [5, id: u53, n: u53]
u53    = 0..9007199254740991                ; 2^53 − 1 (5.4)
pad-frame = [6, bstr]

manifest = [* [name: tstr, id: 8..9007199254740991, kind: 0..4]]   ; Namen eindeutig, streng sortiert, nicht leer, ohne führendes $

cose-sign1 = [protected: bstr, unprotected: {}, payload: bstr, signature: bstr .size 64]

address-record-payload = [peer-id, seq: 0..9007199254740991, [0*16 multiaddr],
                          ttl: 1..604800, ? static-ek: kem-ek]   ; ohne static-ek ≤ 1 KB, deterministisch (2)

; Eigene DHT (2.1), seit 0.121; Pakete: nonce ‖ AEAD(uint16be(n) ‖ Nachricht ‖ Null-Bytes)
dht-message  = dht-request / dht-answer
dht-request  = [0, dht-txid, t: u53, [], ? dht-sender]                    ; ping
             / [1..2, dht-txid, t: u53, [target: hash32], ? dht-sender]   ; find_node, find_value
             / [3, dht-txid, t: u53, [dht-entry], ? dht-sender]           ; store
dht-answer   = [128, dht-txid, [[ip-bytes, port], port / null], peer-id, ed25519-sig]
             / [129, dht-txid, [[0*8 dht-contact]], peer-id, ed25519-sig]
             / [130, dht-txid, [1, dht-entry] / [0, [0*8 dht-contact]], peer-id, ed25519-sig]
             / [131, dht-txid, [result: 0..7], peer-id, ed25519-sig]
dht-entry    = [blind-key: bstr .size 32, seq: u53, exp: u53, ct: bstr .size 798, ed25519-sig]
dht-contact  = [peer-id, ip-bytes, port]                ; UDP-Port
dht-sender   = [peer-id, port / null]                   ; TCP-Port; nur ein Server nennt sich
dht-txid     = bstr .size 8
dht-cache    = [0*64 [peer-id, ip-bytes, port, seen: u53]]   ; Datei dht.cache (2.4, 11.4); seen: letzte
                                                        ; Antwort, Unix-Zeit in ms; seit 0.128
mainline-cache = [0*64 [mainline-id, ip-bytes, port, seen: u53]]   ; Datei mainline.cache (2.5, 11.4), nur IPv4;
                                                        ; seen wie in dht-cache; seit 0.142
mainline-id  = bstr .size 20                            ; ID eines Knotens der Mainline-DHT
dht-info     = [port, server: bool]                     ; Ergebnis von node.dht.info (90), UDP-Port, seit 0.128
hash32       = bstr .size 32
ip-bytes     = bstr .size 4 / bstr .size 16             ; IPv4 immer 4 Byte
port         = 1..65535
ed25519-sig  = bstr .size 64
update-payload         = [root: root-id, version: tstr, date: uint, notes: tstr,
                          files: {+ tstr => [url: tstr, sha256: bstr .size 32, size: uint]}]
                          ; signiert wie ein Widerruf, external_aad "alligator/2 update" (11.5)
revocation-payload     = [root: root-id, seq: uint, revocation-id: bstr .size 64,
                          until: uint]                     ; 0 = für immer (8.8)
; deterministisch codiert, seq und bis ≤ 2^53−1, unprotected Header leer (8.8)
; pq: Widerruf als COSE_Sign mit zwei Signaturen (Ed25519, ML-DSA-65)

; Erneuerung des appKey (2.6), seit 0.154: signiert wie ein Widerruf, external_aad "alligator/2 renew", mit Token dazu das token-bundle; Zeiten in ms
renewal-payload = [signer: root-id / peer-id, at: uint, keys: [1*16 renewal-key], marks: [*1000 renewal-mark]]
renewal-key     = [key-id, seq: uint, from: uint]       ; der neueste zuerst
renewal-mark    = [who: bstr .size 16, at: uint, how: 0..2]   ; aufsteigend nach who; 0 wieder zugelassen, 1 ausgeschlossen, abgeschrieben, 2 ausgeschlossen, eigenes Wort (seit 0.156)
key-id          = bstr .size 16
renewal-entry   = [note: bstr, token-result / null, root-pq-key: bstr .size 1952 / null]
renewal-id      = bstr .size 16
key-sync-args   = [[*16 renewal-id]]                    ; node.key.sync (94), seit 0.156; Ergebnis null
renewal-path    = [*16 bstr .size 16]                   ; seit 0.156: auf wessen Wort sie gilt, als Hash wie who, der letzte zuerst; leer: der Signierende zählt selbst
key-sync-item   = [*16 renewal-id] / [renewal-entry, [*16 appKey: tstr .size (1..256)], renewal-path]   ; das erste Item von B sind IDs
renewals-file   = [2, start: key-id, [*16 [renewal-entry, renewal-path]], [* [appKey: tstr .size (1..256), since: uint]],
                   [* [bstr .size 16, [*1000 [bstr .size 16, uint, own: bool]]]],
                   last: renewal-key / null]              ; renewals.key (11.4), so seit 0.164; since: seit wann der Knoten den Schlüssel hat, ms; danach, auf wessen Wort (Hash wie who) wer in weggefallenen ausgeschlossen ist und wann, zusammen höchstens 16 000; last: der aktive Schlüssel, wenn ihn kein Zettel mehr nennt (2.6)
renewals-todo   = [2, guest: bool, founder: bool, [*1000 [peer-id, since: uint, state: 0..2]]]   ; renewals.todo (11.4), seit 0.163; ms; 0 wartet, 1 verlorenes Gerät, 2 ausgeschlossen; nie guest und founder zugleich
                ; gelesen wird auch die Form von 0.156: [1, guest: bool, [*1000 …]], founder ist dann false
admin-key-status = {"role": "leads" / "follows" / "right" / "alone",      ; admin.key.status (11.1), seit 0.156; alle Zeiten in ms
                    "since": uint, "next": uint / null, "old": uint / null,  ; since 0: noch der erste Schlüssel
                    "out": [* {"peer": peer-id / null, "time": uint}],       ; die jüngsten zuerst
                    "waiting": [* {"peer": peer-id, "time": uint}],
                    "renews": uint / null,                                   ; ab wann der Knoten für die Wartenden erneuert
                    ? "future": uint}                                        ; Zeit der letzten Erneuerung, wenn sie in der Zukunft liegt (seit 0.164)
admin-key-renew = {? "fast": bool, ? "later": bool, ? "out": [*1000 peer-id], ? "back": [*1000 peer-id]}

ticket-payload = [peer-id, [0*16 multiaddr], ? static-ek: kem-ek]   ; Text: "alg1" ‖ base32(cbor), deterministisch, ohne static-ek ≤ 1 KB (2)
invite-payload = [[peer-id, [0*16 multiaddr]], code: bstr .size 16, expires: uint, flags: uint, ? net: tstr .size (1..256)]
                 ; Text: "ali1" ‖ base32(cbor), deterministisch, ≤ 1 KB, erzeugt ≤ 400 Zeichen; expires, flags ≤ 2^53−1 (2)

token-result = [token: bstr, ? seal: bstr .size 3309, ? root-pq-key: bstr .size 1952, ? mandates]   ; $token
mandates     = [1*4 [mandate: bstr, ? issuer-pq-key: bstr .size 1952]]   ; 8.13, seit 0.204
mandate-payload = [1, issuer: root-id, partner: root-id, [prefixes: [* tstr], groups: [* tstr], maxDays: 1..30],
                   from: uint, until: uint, nonce: bstr .size 16]   ; signiert wie ein Widerruf, external_aad "alligator/2 mandate" (8.13)
invite-args   = [code: bstr .size 16, ? back: [root-id, token-result]]   ; $invite (7.1), seit 0.84; back seit 0.85
invite-result = [root-id, token-result, ? devices: [+ peer-id]]   ; $invite; devices seit 0.94
invite-renew-args   = [? token-ref]                           ; node.invite.renew (2), seit 0.86
invite-renew-result = [root-id, token-result, ? devices: [+ peer-id]]   ; devices seit 0.94
device-args   = [peer-id]          ; node.devices.revoke (75) → uint, .lost (76) und node.invite.gone (77) → null, seit 0.94
device-revoke-args = [peer-id, ? renewed-only: bool]          ; node.devices.revoke; das zweite seit 0.211

; Audit-Log (9.3, 13.3); Dateien in audit/ als CBOR-Folge (11.4)
audit-entry = [time-ms: uint, kind: "forbidden" / "busy" / "token" / "conn" / "rejected" / "invite" / "dropped" / "open" / "call",
               peer: bstr .size 16 / null, ip: tstr / null, detail: tstr]

; Admin-API, lesender Teil (11.1)
admin-status = {"version": tstr, "profile": "pq" / "classic", "metadata-level": 0..1,
                "peer-id": bstr, "uptime-s": uint, "connections": uint,
                ? "reach": "public" / "private" / "unknown",   ; 12.2, seit 0.72
                ? "addresses": [* tstr],       ; Adressen des eigenen Records in Textform
                ? "relays": [* {"address": tstr, "reserved": bool}],  ; 12.3, nur mit "use", seit 0.74
                ? "groups": [* tstr],          ; Gruppen der eigenen Tokens (11.1), seit 0.95
                ? "tokens-end": [* {"ref": bstr, "until": uint, ? "peer-id": bstr}],   ; 11.1, seit 0.189
                ? "keep": [* {"peer": tstr, "state": peer-state, ? "retryInS": uint}],  ; 12.1, nur mit connect.keep, seit 0.102
                                               ; retryInS nur im Zustand "backoff"
                ? "dht": {"mode": "server" / "client", "state": "starting" / "ready" / "alone",
                          "contacts": uint, "verified": uint / null, "stored": uint,
                          "published": uint, "inbound": uint,    ; 2.4, nur mit dht, seit 0.128;
                                               ; verified: geprüfte Kontakte (2.3), null ohne "verify"
                          ? "weak-key": bool},                   ; wie in mainline-status, seit 0.144
                ? "mainline": mainline-status}                   ; 2.5, nur mit mainline, seit 0.142
mainline-status = {"state": "starting" / "ready" / "alone", "contacts": uint,
                "published": uint, "weak-key": bool,   ; weak-key: appKey hat weniger als 20 Zeichen
                "too-large": bool}     ; die eigenen Adressen passen in keinen Eintrag
peer-state   = "idle" / "connecting" / "direct" / "relayed" / "punching" / "backoff" / "closing"   ; 12.1
peer-info    = {"peer-id": bstr, "address": tstr, "since": uint, "direction": "in" / "out",
                "open-calls": uint, ? "end": uint,     ; Zeiten in ms; "end" nur mit live
                "via": "direct" / "relay", "keep": bool,  ; 12.1, seit 0.102 hier; keep: dauerhafter Peer
                "transport": "tcp" / "ws" / "quic" / "local" / "relay"}   ; seit 0.167

; Admin-API, schreibender Teil (11.1)
group       = [name: tstr, methods: [* tstr], prefixes: [* tstr]]
root-scope  = {"prefixes": [* tstr], "groups": [* tstr], ? "maxDays": 1..365}  ; 8.12, seit 0.96 (0.82–0.95: {"id", "groups"}); maxDays seit 0.194
root-info   = {"id": root-id, ? "scope": root-scope}    ; admin.roots.info
node-config = {"profile": "pq" / "classic", "mode": "closed" / "open", "listen": [* tstr],
                                                          ; ohne v, seed, appKey, appKeyFile
               "announce": [0*16 tstr] / null, "local": tstr / false / null,
               "roots": [* (tstr / {"id": tstr, "scope": root-scope})],  ; Objekt seit 0.96
               "access": tstr / null, "limits": {* tstr => uint},
               "metadata": 0..1, "adminRemote": bool,
               ? "trustGroupsFrom": [* tstr] / null,      ; seit 0.95
               "mdns": {"answer": bool, "ask": bool},     ; seit 0.100
               "connect": {"pkarr": bool, "lookup": bool, "punch": bool, "quic": bool,
                           "keep": [0*16 tstr]} / false,
                                                          ; seit 0.100, keep und false seit 0.102, quic seit 0.167
               "peers": {0*64 tstr => tstr / [2*16 tstr]}, ; Name => Peer-ID oder Ticket, seit 0.112; mehrere Instanzen seit 0.189
               "pkarr": [0*8 tstr], "load": bool, "hw": hw / null,
               "dht": {"on": bool, "mode": "auto" / "server" / "client", "port": port / null,
                       "bootstrap": [0*16 tstr], "scope": "public" / "lan", "verify": bool,
                       "paths": 1..4, "perSubnet": 0..20},   ; seit 0.121
               "mainline": {"on": bool, "bootstrap": [0*8 tstr], "port": port / null},   ; 2.5, seit 0.142
               "log": {"keepDays": 1..730, "ipDays": 0..730, "access": bool},   ; 9.3, 13.3, seit 0.147
               "forward": {0*32 tstr => tstr},             ; 12.6, seit 0.153
               "nat": {"observe": bool, "dialback": bool, "punch": bool},
               "portMapping": bool, "relay": {"serve": bool, "guests": bool, "use": [0*4 tstr]},
                                                          ; diese drei hier seit 0.111, guests seit 0.125
               "ws": {"origins": [* tstr], "trustedProxies": [* tstr],
                      "tls": {"cert": tstr, "key": tstr} / null},
               "proxy": tstr / false / null,
               "invite": {"groups": [1*16 tstr], "confirm": bool} / null}     ; Werte wie in 11.4
; Einladungen beim Einladenden (2, 11.1, 11.4), seit 0.83
invite-record = [code-hash: bstr .size 32, groups: [1*4 tstr], uses: uint, expires: uint,
                 valid-s: uint, flags: uint, anywhere: bool, created: uint,
                 label: tstr / null, net: tstr / null, [* invite-redemption], ? via: [1*16 peer-id]]
                ; Datei invites/<id>, deterministisch; Zeiten in Unix-Sekunden
                ; via (seit 0.162): erneuert auf das Wort dieser eigenen Geräte (2)
invite-redemption = [peer: peer-id, time: uint, unused: uint, until: uint,
                     [* [token-bytes: bstr, ? seal: bstr]],   ; gefüllt ab dem Einlösen
                     ? groups: [1*4 tstr]]                    ; seit 0.211: eigene, nach admin.invites.regroup
                    ; unused: 0; beim Lesen gilt jede Zahl (Datensätze vor 0.148)
invite-create = {"groups": [1*4 tstr], ? "uses": 1..100, ? "expiresS": 60..2592000,
                 ? "validS": 3600..7776000, ? "confirm": bool, ? "mutual": bool,
                 ? "device": bool, ? "net": bool, ? "anywhere": bool,
                 ? "label": tstr .size (0..64)}
invite-info = {"id": tstr, "groups": [* tstr], "uses": uint, "expires": uint,
               "valid-s": uint, "flags": uint, "anywhere": bool, "label": tstr / null,
               "created": uint, "redeemed": [* {"peer": peer-id, "time": uint,
               "until": uint, ? "groups": [1*4 tstr]}]}   ; "groups" seit 0.211: nur, wenn sie geändert wurden
invites-accept-result = {"peer": peer-id, "root": root-id, "ref": bstr .size 16,   ; seit 0.84
                         "back": bool, "device": bool}                               ; seit 0.85, device seit 0.94
; eigene Geräte (2, 11.4), seit 0.94: Datei invites/devices, deterministisch
invite-devices = [[* [peer-id, root-id, lost: bool, [* [op: 0..2, peer-id]]]],   ; op 0 Widerruf, 1 verloren, 2 (seit 0.211) nur Erneuertes widerrufen
                  [* [contact: peer-id, lost: peer-id]]]                          ; noch zuzustellen
invite-device-info = {"peer": peer-id, "root": root-id, "lost": bool, "waiting": uint}
invites-lost-result = {"revoked": uint, "waiting": uint, "renewed": bool}   ; renewed seit 0.156
invite-pending = {"id": tstr, "peer": peer-id, "label": tstr / null, "groups": [* tstr],
                  "since": uint, ? "end": uint}   ; seit 0.85; ms; "end" nur mit live

; Auskunft und Löschung (13.4)
privacy-export = {"peer-id": bstr, "tokens": [* token-bundle], "log": [* audit-entry],
                  "log-total": uint,     ; seit 0.147; "log" nennt davon die jüngsten, die passen (13.4)
                  "connections": [* peer-info], "keys": [* bstr],
                  "invites": [* {"id": tstr, "label": tstr / null, "time": uint,
                                 "until": uint, ? "groups": [1*4 tstr]}],     ; "invites" seit 0.84, "groups" seit 0.211
                  ; "devices" bis "revocations" seit 0.130
                  "devices": [? {"root": root-id, "lost": bool}],   ; der Peer ist ein eigenes Gerät
                  "reports": [* {"to": peer-id, "about": peer-id,
                                 "kind": "revoke" / "lost" / "gone"}],
                  "from": [* {"ref": token-ref, "peer": peer-id, "time": uint,   ; Unix-Zeit in s
                              "devices": [* peer-id], "lost": [* peer-id],
                              "key": bool,                                 ; seit 0.156: er folgt ihm beim appKey (2.6)
                              ? "inviter": peer-id, ? "back": tstr}],      ; seit 0.162 (11.4)
                  "config": [* {"path": tstr, "value": tstr}],
                  "records": [? {"addresses": [* tstr], "time": uint, "until": uint}],   ; ms
                  "attempts": [? {"dial": uint, "punch": uint, "addresses": [* tstr],
                                  ? "tcp-until": uint}],                   ; seit 0.167; ms
                  "renewals": [? {"out": bool / null, "time": uint / null,   ; seit 0.155 (2.6); ms
                                  "waiting": uint / null,                  ; seit 0.156
                                  "signed": [* uint], "passed": [* uint]}],
                  "revocations": uint,
                  ? "dht": [? {"address": tstr, "seen": uint}],     ; nur mit dht, seit 0.128
                  ? "dht-verify": [? {"until": uint / null, "failed": [* tstr]}]}   ; nur mit dht, seit 0.130; ms
token-bundle   = [token-bytes: bstr, ? seal: bstr .size 3309, ? root-pq-key: bstr .size 1952, ? mandates]   ; wie $token
privacy-delete = {"deleted": {"tokens": uint, "keys": uint, "invites": uint,   ; "invites" seit 0.84
                              "records": 0..1, "attempts": 0..1,    ; seit 0.130
                              ? "dht": 0..1},                       ; nur mit dht, seit 0.128
                  "retained": {"log": uint, "log-until": uint / null, "revocations": uint,
                               "connections": uint,
                               "devices": 0..1, "reports": uint,    ; seit 0.130, nur gezählt
                               "from": uint, "config": uint,
                               "renewals": 0..1}}                    ; seit 0.155

; Protokoll-Methoden (Abschnitt 7.1)
goaway-args    = [? reason: uint, ? calls: uint]
                                           ; $goaway (6.6), NOTIFY an 2^20; 0 Ende, 1 Leerlauf, 2 doppelt,
                                           ; 3 Grenze, 4 direkt; fehlend oder unbekannt wie 0; seit 0.111
                                           ; calls: gesendete CALLs ohne $ping, nur über QUIC (5.6), seit 0.160
fast-args      = [* method: uint, * [method: uint, queue: 1..256, ? ordered: bool, * any]]
                                           ; $fast (5.7), NOTIFY an 2^20 + 1; seit 0.187, queue seit 0.201, ordered seit 0.202
describe-args   = [? language: tstr .size (0..35)]   ; seit 0.146; leer = Standardtext (7.2)
describe-result = {* tstr => description}            ; hier ist jeder Text ein tstr, nie eine Map
description    = {? "desc" => tstr, ? "usage" => tstr, ? "args" => schema,
                   ? "item" => schema, ? "input" => schema, ? "result" => schema,
                   ? "idempotent" => bool,
                   ? "needs" => needs,
                   ? "timeoutS" => 0..86400,
                   ? "delivery" => "fast",                  ; 5.7, seit 0.187, nicht bei kind 0
                   ? "queue" => 1..256,                     ; 5.7, seit 0.201, nur mit delivery, kind 1 bis 3
                   ? "ordered" => bool,                     ; 5.7, seit 0.202, nur mit delivery, kind 1 bis 3
                   ? "replacedBy" => tstr .size (1..128),   ; 7.3, seit 0.212, eine andere Methode dieses Knotens
                   ? "deprecated" => bool}                  ; 7.3, seit 0.212
needs       = {? "must" => requirement, ? "should" => requirement, ? "important" => [* resource]}
            / {? "cpu" => 0..100, ? "ram" => uint, ? "net" => uint}      ; Form aus 0.8 = "should"
requirement = {? "cpu" => {? "cores" => uint, ? "score" => uint, ? "free" => 0..100},
               ? "ram" => uint,
               ? "gpu" => {? "vram" => uint, ? "score" => uint, ? "api" => [* tstr], ? "free" => 0..100},
               ? "net" => {? "up" => uint, ? "down" => uint},
               ? "groups" => [+ tstr] / [+ [+ tstr]]}       ; 12.5, seit 0.95
resource   = "cpu" / "gpu" / "ram" / "net"
schema = {"t" => "str" / "bytes" / "int" / "uint" / "float" / "bool" / "null" / "any"
               / "array" / "map" / "struct" / "tuple" / "enum" / "peer-id",
          ? "opt" => bool, ? "min" => int / float, ? "max" => int / float,
          ? "items" => schema, ? "fields" => {* tstr => schema}, ? "values" => schema,
          ? "elems" => [* schema], ? "enum" => [* any], ? "desc" => tstr}

; Verwaltung (Abschnitt 11)
token-text = tstr                         ; "alt1" ‖ base32(cbor token-result)
mandate-text = tstr                       ; "alm1" ‖ base32(cbor [mandate: bstr, ? issuer-pq-key: bstr .size 1952]) (11.2, seit 0.206)
root-file = {"v" => 1, "kdf" => ["argon2id", bstr .size 16, uint, uint, uint],
              "nonce" => bstr .size 24, "ct" => bstr}

; Verbindungen (Abschnitt 12)
hold-args      = []                                 ; node.conn.hold (12.1), keine Items, Ergebnis null
relay-request  = [conn-id: uint, from: peer-id]      ; Item von node.relay.reserve
punch-args     = [[* multiaddr]]                    ; node.nat.punch, Ergebnis gleich aufgebaut
load           = {"cpu" => 0..100, "ram" => uint, "net" => uint, "open" => uint, "max" => uint,
                  ? "gpu" => 0..100, ? "vram" => uint, ? "hw" => hw}
hw             = {? "cpu" => {"cores" => uint, "score" => uint}, ? "ram" => uint,
                  ? "gpu" => [* {"vram" => uint, "score" => uint, "api" => [* tstr]}],
                  ? "net" => {"up" => uint, "down" => uint}}
; Relay-Adresse: <multiaddr des Relays>/alg-relay/<peer-id des Relays>, Code 0x300003

present-args    = [[* token-ref]]
```

## Anhang D: Änderungen

Bis zur ersten Version 2.0.0 führt die Spezifikation keine Liste der einzelnen Entwürfe. Was sich von
einem Entwurf zum nächsten geändert hat, steht in der Git-Historie dieser Datei
(`git log -- spec/SPEC.md`): Jeder Entwurf hat dort einen Commit, der ihn nennt und sagt, ob sich
Knoten des alten und des neuen Entwurfs noch verstehen. Die frühere Liste bis Entwurf 0.136 ist
dort ebenfalls erhalten. Die Begründungen stehen in `PLANUNG.md`.

Ab Version 2.0.0 steht hier je Version eine kurze Liste: zuerst, ob sich Knoten der alten und der
neuen Version verstehen, dann was neu, geändert, entfernt oder behoben ist, mit Verweis auf den
Abschnitt. Die Versionen 1.x gehören zum Vorgänger, der nicht mehr unterstützt wird (Abschnitt 10).

## Anhang E: Zustandsautomat eines Aufrufs

Normativ. Beide Seiten führen pro Aufruf-ID einen Zustand. Zu jedem Zustand gehören
die Credits zum Senden und die Zahl der Items, die noch empfangen werden dürfen (6.3).
`vectors/call-states.json` prüft die Tabellen Schritt für Schritt (Anhang B).

**Aufrufer**

| Zustand | Ereignis | Aktion | neuer Zustand |
|---|---|---|---|
| OFFEN | sendet `ITEM` (nur mit Input-Bit, Credit > 0) | Credit − 1 | OFFEN |
| OFFEN | sendet `DONE` (nur mit Input-Bit) | Eingabe geschlossen | EINGABE_ZU |
| OFFEN, EINGABE_ZU | empfängt `ITEM` mit Output-Bit | an die Anwendung; mehr als erlaubt → `ERROR 400` senden | unverändert bzw. ABBRUCH |
| OFFEN, EINGABE_ZU | empfängt `ITEM` ohne Output-Bit | `ERROR 400` senden | ABBRUCH |
| OFFEN, EINGABE_ZU | empfängt `CREDIT n` | Credit + n (für eine nicht vorhandene Richtung: ignorieren) | unverändert |
| OFFEN, EINGABE_ZU | kennt eine `queue` über 16 (5.7), einmal je Aufruf mit Output-Bit | `CREDIT queue − 16` senden, erlaubte Items + `queue − 16` | unverändert |
| OFFEN, EINGABE_ZU | empfängt `DONE`/`ERROR` | Ergebnis bzw. Fehler an die Anwendung, **ID frei**; auch bei noch offener Eingabe | ZU |
| OFFEN, EINGABE_ZU | Anwendung bricht ab | `ERROR 499` senden | ABBRUCH |
| ABBRUCH | empfängt `ITEM`/`CREDIT` | verwerfen | ABBRUCH |
| ABBRUCH | Anwendung bricht erneut ab | nichts | ABBRUCH |
| ABBRUCH | empfängt `DONE`/`ERROR` | **ID frei** | ZU |
| EINGABE_ZU, ABBRUCH, ZU | Anwendung sendet `ITEM` oder `DONE` | lokal ablehnen | unverändert |
| jeder | Verbindung endet, über QUIC auch nur der Stream des Aufrufs (5.6) | lokal 502 (nicht nach eigenem Abbruch) | ZU |

**Aufgerufener**

| Zustand | Ereignis | Aktion | neuer Zustand |
|---|---|---|---|
| – | empfängt `CALL` | Grenze (6.5), Zulassung (8.10) und Rechte (8.5) prüfen, Handler starten; abgelehnt → `ERROR` senden | OFFEN bzw. ZU |
| OFFEN | empfängt `ITEM` mit Input-Bit | Credit prüfen (zu viele → `ERROR 400`, Handler abbrechen), an den Handler | OFFEN bzw. ZU |
| OFFEN | empfängt `ITEM` ohne Input-Bit | `ERROR 400` senden, Handler abbrechen | ZU |
| OFFEN | empfängt `DONE` mit Input-Bit | Eingabe zu, an den Handler | EINGABE_ZU |
| OFFEN | empfängt `DONE` ohne Input-Bit | ignorieren | OFFEN |
| EINGABE_ZU | empfängt `ITEM` | `ERROR 400` senden, Handler abbrechen | ZU |
| EINGABE_ZU | empfängt `DONE` | ignorieren | EINGABE_ZU |
| OFFEN, EINGABE_ZU | empfängt `CREDIT n` | Credit + n (für eine nicht vorhandene Richtung: ignorieren) | unverändert |
| OFFEN, EINGABE_ZU | empfängt `ERROR` (jeder Code) | Handler abbrechen, `ERROR 499` senden | ZU |
| OFFEN, EINGABE_ZU | Handler sendet `ITEM` (nur mit Output-Bit, Credit > 0) | Credit − 1 | unverändert |
| OFFEN, EINGABE_ZU | Handler endet | `DONE` mit Ergebnis (auch `null`) bzw. `ERROR 500` oder Anwendungscode senden | ZU |
| OFFEN | Anwendung hat 8 Items verarbeitet | `CREDIT 8` senden | OFFEN |
| OFFEN | die Methode hat eine `queue` über 16 (5.7), einmal je Aufruf mit Input-Bit | `CREDIT queue − 16` senden, erlaubte Items + `queue − 16` | OFFEN |
| ZU | Frames zur ID außer `CALL` | ignorieren | ZU |
| ZU | Handler endet oder sendet `ITEM` | Ergebnis bzw. Item verwerfen | ZU |
| jeder | Verbindung endet, über QUIC auch nur der Stream des Aufrufs (5.6) | Handler abbrechen | ZU |
