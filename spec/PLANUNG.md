# Alligator v2 – Planung

Bezieht sich auf [SPEC.md](SPEC.md); welcher Entwurf gilt, steht dort in der ersten Zeile. Was zuletzt fertig wurde, steht in
[README.de.md](../README.de.md) unter „Stand“.

Hier steht, woran gearbeitet wird und was offen ist. Erledigtes und Verworfenes steht in [PLANUNG-ARCHIV.md](PLANUNG-ARCHIV.md), mit
denselben Nummern und Kennungen:

- **Abschnitte 1 bis 74** sind ganz im Archiv. „PLANUNG 67“ oder „PLANUNG.md, Abschnitt 28“ in der SPEC, im Code und in den READMEs meint sie.
- **Kennungen** wie `EL26` stehen in einer der beiden Dateien: `git grep -n EL26 spec/PLANUNG*.md`.
- **Ist ein Schritt fertig** und in der SPEC, wandert sein Abschnitt ins Archiv. Was davon offen bleibt, kommt in die Liste „Offene Punkte“.

Reihenfolge der Phasen (in Klammern der Abschnitt im Archiv): 1 (3) → 1b (`pq` mit PQ-Authentisierung; 8.9, 19) → 2 (4) → 3 (5) → 3b (Admin-API; 5b) → 4 (Adressen; 6) → 4b (NAT; 67), 4c (Einladungen; 68), 4d (eigene DHT; 69),
4e (Lastverteilung; 65), 4f (Verbindungsmanager; 71) → 5 (Oberfläche; 61, dazu der WebSocket-Transport; 72) → 6 (Messung) → 7 (QUIC;
hier, QU4). Was davon fertig ist, steht in SPEC A.2. Alle Phasen in JS, Go und Rust, QUIC nur in Go und Rust.

**Anhang D der SPEC** (die Liste aller Entwürfe, zuletzt rund 1.500 Zeilen) ist seit 0.137
gestrichen, Entscheidung des Nutzers vom 2026-12-24: Was sich je Entwurf ändert, steht in der
Git-Historie von `SPEC.md`, die Begründung hier und im Archiv. Ab 2.0.0 kommt in Anhang D eine kurze Liste je Version.

---

## Offene Punkte

Gesammelt am 2026-12-26 aus den Abschnitten, die ins Archiv gingen. Was SPEC A.5 unter „Noch offen“ führt, steht nur dort; was zu einem
Abschnitt in dieser Datei gehört, steht bei ihm. Erledigte sind dabei weggefallen, aber nicht jeder
Punkt ist am Code geprüft: vor der Arbeit daran nachsehen, ob er noch gilt.

**Noch zu tun oder zu entscheiden**

**Regel (Entscheidung des Nutzers, 2026-12-28):** Gebaut wird nur, was keine neuen Angriffswege öffnet. Jeder Vorschlag nennt, was ein Angreifer
damit könnte und was ihn aufhält; bleibt eine Lücke, wird er verworfen. Verworfen sind damit der Umzug einer Peer-ID (UZ1) und die Suche nach
Methoden in der DHT (DQ6), beide im Archiv. Für die Rechte an Partner (DK) heißt das: Ablaufdatum, Widerruf, nie Admin-Rechte, nur eine Stufe.

**Reihenfolge (Entscheidung des Nutzers, 2026-12-28):** zuerst OF2 und OF8 (`if-addrs` in Rust ist erlaubt). Danach die Rechte an Partner
(DK), dann OF5 (vor Ablauf eines Tokens warnen, „Verlängern“), GR1 (Gruppen eines Peers ändern), OF3 (Rechte in der App einfacher zeigen) und
MV1 (Methoden umbenennen). Bei OF3 und OF5 zuerst nachsehen, was die App schon löst. OF2, OF8 und DK sind fertig, ebenso die eigenen
Durchsichten vom 2026-12-29 (DK33 bis DK44, RE9 bis RE12, RL, QU6; im Archiv), OF5, GR1, OF3 und MV1 (alle 2026-12-30). Damit ist
diese Liste fertig; als Nächstes kommt die nächste Alpha.

| Kennung | Archiv | Punkt |
|---|---|---|
| DB9 | 69 | Die Abfrage der Firewall beim Lauschen auf `0.0.0.0` über UDP ist nie von Hand geprüft worden. |
| 4e.6, „Später“ | 70 | Mehr als zwei Stufen der Bevorzugung (`prefer`); Gruppen auch beim direkten Aufruf prüfen (`must` an `call`). |
| PR1 | RE | **Vor der Beta selbst prüfen, was noch niemand gezielt auf Lücken angesehen hat** (Entscheidung des Nutzers, 2026-12-28; eine Lücke ist dort nicht bekannt): QUIC, Relay und Hole Punching, der Installer für Windows, das Veröffentlichen über GitHub Actions und der Betrieb unter Linux (im Container). |
| PR2 | RE | **macOS:** Die Tests der Bibliotheken, des Befehls und der App laufen dort schon bei jedem Push (`ci.yml`). Es fehlt: die App in GitHub Actions auch bauen und einmal starten. Von Hand macht der Nutzer vor der Beta auf einem Mac: App installieren und öffnen, einen Knoten anlegen und starten, Autostart ein- und nach dem Abmelden prüfen. Einladungslinks öffnen die App unter macOS noch nicht (`deeplink.rs`), das ist vorher zu bauen. |
| SP2 | 75 | Die Übersetzungen der App hat niemand mit dieser Muttersprache gelesen; ob der Befehl mehr als Deutsch und Englisch spricht. |
| ES3 | ES | Go: den Einmal-Schlüssel von ML-KEM mit `runtime/secret` löschen, sobald es ohne Schalter zu Go gehört (Entscheidung des Nutzers, 2026-12-27). Bei jeder neuen Go-Version nachsehen. |
| PK1 | – | **Pakete, die am 2026-12-30 nicht mit aktualisiert wurden**, vor der nächsten Veröffentlichung wieder ansehen: `flate2` bleibt auf 1.1.11 (nur in der App), denn ab 1.2.0 bringt es zwei neue Pakete mit (`sirocco`, `adler32furious`, beide erst seit Oktober 2026 auf crates.io); neue Pakete nur nach Rückfrage. `tao` 0.38.1 und `wry` 0.58.3 (App) sowie `lucide-react` 1.97.0 (Webseite) waren am selben Tag erschienen. `@fontsource/source-code-pro` 6 ist ein Sprung der Hauptversion, nur für die Webseite. **Achtung bei `cargo update`:** Cargo stellte dabei vier Pakete von `windows-sys` 0.61.2 auf 0.52.0 zurück, die App bekam es doppelt. Danach die Zahl der Pakete in `node ui/scripts/licenses.ts --check` vergleichen und in `Cargo.lock` zurückstellen. |

**Bewusst so gelassen** (Gründe im Archiv)

| Kennung | Punkt |
|---|---|
| G4, Phase 2b | Metadaten-Stufe 2 (fester Takt, Deck-Traffic) wird nicht gebaut und steht seit 0.188 nicht mehr in der SPEC (Archiv, G4b). |
| DS5 | Der Absender eines `store` in der DHT weist seine Adresse nicht nach. |
| DS11 | Zwei Helfer, die zusammen lügen, können eine erreichbare Adresse „nicht erreichbar“ nennen. |
| DS13 | Einträge bei pkarr und Mainline ohne Höchstalter; eine Anfrage an die DHT nennt ihren Empfänger nicht; Startkontakte ohne Peer-ID. |
| RA6 | Kein Ablaufdatum im Manifest der Updates, bis es den Release-Root gibt (PUB15). |
| RA10 | Der Speicher eines gesperrten Roots wird nicht überall überschrieben. |
| RA11, RA13 | Unter Windows setzt Alligator keine eigenen Zugriffslisten; Node.js kann dort Clients über das Netz nicht abweisen. |
| RA17 | Der Seed der App bleibt, wo er ist. |

---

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

**Geprüft (2026-12-28):** Sie können es nicht. `biscuit-go` v2.2.3, die neueste Fassung, liest nur Datalog v3.0 und kennt keine Blöcke, die ein anderer signiert.

**Entscheidung (2026-12-28, wird seit 2026-12-29 gebaut; die Dauer nach DK6 hat der Nutzer bestätigt): eine Vollmacht statt einer Kette im Token.** Der eigene Root unterschreibt einen Zettel: „Tokens
von Root P gelten bei uns, in diesem Bereich, bis zu diesem Tag.“ Der Partner stellt damit gewöhnliche Tokens mit seinem eigenen Root aus. Kein Knoten braucht einen neuen
Eintrag in `node.json`; es genügt, dass er dem eigenen Root vertraut.

| Nr. | Frage | Vorschlag |
|---|---|---|
| DK2 | Form | `[1, root-id des Ausstellers, root-id des Partners, scope, from, until, nonce]`, signiert wie ein Widerruf (8.8), im Profil `pq` also mit beiden Signaturen, mit eigener `external_aad`. `scope` wie in 8.12: `prefixes`, `groups` und hier als Pflicht `maxDays`. |
| DK3 | Weg | Der Partner gibt sie jedem Token mit. Der Inhaber legt beides vor, `$token` liefert sie als weiteres Feld. Der Knoten prüft sie einmal und merkt sie sich. |
| DK4 | Prüfung | Steht der Root des Tokens nicht in `roots`, zählt eine Vollmacht von einem Root, der dort **ohne** Bereich steht (DK13). Das Token gilt dann genau wie das eines Roots mit diesem Bereich: dieselben Regeln im Code (8.12), kein Fact im Token kann sie ändern. Steht der Partner selbst in `roots`, gilt nur dieser Eintrag. |
| DK5 | Was der Partner darf | Tokens für seine Leute ausstellen, nur für die genannten Methoden und Gruppen. Nie `admin.*`, nie alle Methoden (`""`). Was eine Gruppe darf, bestimmt weiter jeder Knoten in `access.datalog`. Eine Vollmacht weitergeben kann er nicht: Es gibt nur diese eine Stufe. |
| DK6 | Wie lange | Vollmacht: Standard 90 Tage, höchstens 365. Tokens des Partners: Standard höchstens 30 Tage (`maxDays`), nie länger als die Vollmacht. So entschieden vom Nutzer (2026-12-28). |
| DK7 | Widerruf | (1) Die ganze Vollmacht: Ihre Kennung (DK12) ist 64 Byte lang wie jede Revocation-ID. Der eigene Root widerruft sie in seiner gewöhnlichen Liste, und alle Tokens des Partners enden. (2) Der Partner widerruft eines seiner Tokens in seiner Liste; die Knoten fragen danach wie bei jedem Root, solange sie seine Vollmacht kennen. (3) Der eigene Root widerruft ein einzelnes Token des Partners, wenn er dessen ID kennt; das geht schon heute. |
| DK8 | Grenzen | Eine Liste des Partners erreicht einen Knoten nur über jemanden, der sie hat, meist über einen Knoten des Partners. Darum `maxDays` als Pflicht. Der Knoten kennt höchstens 64 Vollmachten zugleich. Wer die Vollmacht sieht, sieht auch den Bereich; Namen von Personen gehören nicht hinein. |
| DK9 | Ältere Knoten | Sie kennen den Root des Partners nicht und lehnen seine Tokens ab wie bisher. Es wird also nie mehr erlaubt als gedacht. |
| DK10 | Was bleibt | `roots` mit Bereich: für wenige Knoten der einfachere Weg. Einladungs-Roots und eigene Geräte ändern sich nicht. |
| DK11 | Verlängern | Vor dem Ende stellt der eigene Root eine neue Vollmacht aus, die alte gilt bis zu ihrem Ende weiter. Die Leute des Partners bekommen die neue mit ihrem nächsten Token. Der Befehl erinnert 30 Tage vor dem Ende daran, denn so lange können Tokens mit der alten noch unterwegs sein. |
| DK12 | Kennung der Vollmacht | **Anders als in DK7:** nicht ihre Ed25519-Signatur, sondern der SHA-512 der Payload (64 Byte, passt in jeden Widerruf). Grund: Im Profil `pq` könnte jemand mit einem Quantencomputer die Ed25519-Signatur neu erzeugen und die von ML-DSA-65 behalten. Beide wären gültig, die Kennung aber neu und der Widerruf umgangen. Beim Token deckt das Siegel die Signatur (8.11), hier gibt es keines. Die Payload trägt dazu 16 zufällige Byte, damit zwei gleiche Vollmachten verschiedene Kennungen haben. |
| DK13 | Wer sie ausstellt | Ein Root, dem der Knoten ohne Bereich vertraut; der eigene Schlüssel gehört dazu, denn er ist auch ein Root (8.1). Ob das noch so ist, prüft der Knoten bei jeder Entscheidung, nicht nur beim Aufnehmen. Aussteller und Partner haben dasselbe Profil, sonst käme ein `classic`-Partner in ein `pq`-Netz. |
| DK14 | Grenzen im Inhalt | `prefixes` nie `""`, nie `admin` oder mit `admin.` beginnend; mindestens ein Präfix oder eine Gruppe, je höchstens 32. `maxDays` 1 bis 30, fest geprüft, nicht nur Standard. `until` höchstens 365 Tage nach `from`. Höchstens 16 KiB. Das prüft jeder Knoten, nicht nur der Befehl: Auch ein unvorsichtig ausgestellter Zettel gibt nie mehr. |
| DK15 | Mehrere zugleich | Jede gültige Vollmacht zählt für sich, die Bereiche werden nicht gemischt: Ein Aufruf ist erlaubt, wenn eine davon ihn erlaubt. Höchstens 4 je Partner und 64 insgesamt; aufgenommen wird nur, was der eigene Root unterschrieben hat, ein Fremder kann den Platz also nicht füllen. |
| DK16 | Reihenfolge der Prüfung | Erst das Billige: Größe, Form, Aussteller bekannt, Zeit, Widerruf. Erst dann die Signaturen. Die Uhr des Ausstellers darf 5 min vorgehen (`from`), `until` gilt genau. |
| DK17 | Was der Befehl sich merkt | Neben dem Root eine Liste der ausgestellten Vollmachten wie die der Widerrufe. `partner revoke <root-id>` widerruft damit **alle** eines Partners, auch die verlängerte; sonst bliebe eine vergessene gültig. Seit 0.207 anders, siehe DK34. |
| DK18 | Liste des Partners | Seine Widerrufe treffen **nur seine eigenen Tokens**, nie die eines anderen Roots. Kommt mit Teil (b). |
| DK19 | ML-DSA-Schlüssel des Ausstellers | Im Profil `pq` kennt ein Knoten den Schlüssel eines Roots erst nach dessen erstem Token (8.11). Die Vollmacht bringt ihn deshalb mit; er muss zum Hash in der Root-ID passen. |
| DK20 | Weg zum Knoten (b) | Das Bündel eines Tokens (`$token`, `tokens/`, `held/`, `alt1…`) bekommt am Ende eine Liste: `[token, ? seal, ? root-pq-key, ? [1*4 [mandate, ? issuer-pq-key]]]`. Eine Liste statt Bytes, darum eindeutig auch ohne Siegel. Ein älterer Knoten lehnt das Bündel ab, also zählt das Token dort nicht (DK9). |
| DK21 | Wann ein Knoten sie aufnimmt | Nur zusammen mit einem gültigen Token dieses Partners, das der Vorlegende selbst besitzt, und nur wenn der Root des Tokens nicht in `roots` steht. Reihenfolge: Form, Aussteller, Zeit, Widerruf, Signatur des Tokens, dann die der Vollmacht. Gemerkt wird sie nur im Speicher: Nach einem Neustart kommt sie mit dem Bündel aus `tokens/` wieder und wird ganz geprüft. Zählt keine, ist das Ergebnis `mandate` (Audit-Log). |
| DK22 | Jede Frage neu | Aussteller, Zeit und Widerruf prüft der Knoten bei jeder Entscheidung (Aufruf, Gruppen, Zulassung, laufende Streams), nicht nur beim Aufnehmen. Gemerkte Antworten enden mit `until`. Wird der Aussteller entfernt oder bekommt er einen Bereich, zählt sie sofort nicht mehr. |
| DK23 | Wessen Widerruf zählt | Zu DK18, für alle Roots: Ein Widerruf trifft Tokens und Vollmachten des Roots, der ihn unterschrieben hat; der eines Roots ohne Bereich trifft alle. Der Authorizer merkt sich darum zu jeder Kennung, wer sie widerrufen hat. |
| DK24 | Liste des Partners holen | Mit der ersten Vollmacht nimmt der Speicher der Widerrufe den Root des Partners auf, liest seine Datei und fragt sofort nach. Zählt keine Vollmacht mehr, vergisst er ihn; die Datei bleibt (11.4). |
| DK25 | Was der Partner nie bekommt | Er steht nie in `roots`: Er zählt nicht für das Weitergeben des Netzschlüssels durch einen Admin (2.6), stellt keine Vollmacht aus und erscheint nicht in `trustGroupsFrom`, wenn dort eine Liste steht. |
| DK26 | Vollmacht verlängert (gefunden beim Bau) | Die Referenz eines Tokens geht nur über das Token, nicht über die Vollmacht. Ein Knoten mit der alten im Speicher hätte die neue darum nie geholt. Zählt für ein gespeichertes Token keine mehr, fragt er den Peer noch einmal. Ein Token ohne Vollmacht belegt keinen Platz und darf mit einer neuen wiederkommen. |
| DK27 | Eine fremde Liste füllt keinen Knoten | Der Partner bestimmt, wie viel in seiner Liste steht. Höchstens 10 000 Einträge je Partner, weitere bekommen `full` und kommen wieder, wenn Platz ist. |
| DK28 | Höchstdauer | Für `maxDays` zählt nur noch der Ablauf im Authority-Block, also was der Root unterschrieben hat, auch für Roots in `roots` (MD1). Ein Block des Inhabers könnte aus einem langen Token jeden Tag ein neues kurzes machen, und bei einer Vollmacht ist `maxDays` die einzige Grenze, falls der Widerruf des Partners einen Knoten nicht erreicht. Die zweite Auswertung entfällt. |
| DK29 | Was der Befehl ablehnt (c) | Nicht erst der Knoten, schon `token issue --mandate` lehnt ab, was nie zählen würde: ein Recht oder eine Gruppe außerhalb des Bereichs, einen Ablauf nach `maxDays`, eine Vollmacht für einen anderen Root oder eine, die nicht mehr gilt. Ohne `--expires` endet das Token, wann die Vollmacht es verlangt. Bei Präfixen, die Methoden des Knotens selbst umfassen (`node.`, etwa die Port-Weiterleitung), warnt `partner allow`. |
| DK30 | Liste neben dem Root (c) | `<root>.mandates`, eine CBOR-Folge der Vollmachten. Geht sie verloren, genügt zum Widerrufen seine Root-ID (DK34); anders als bei den Widerrufen (RE5) hängt keine Nummer daran. |
| DK31 | Offen | `allow`, `deny` und Einladungen kennen Vollmachten noch nicht: Ein Partner stellt seine Tokens mit `token issue` aus. Erst bauen, wenn es jemand braucht. |
| DK32 | App (d) | Keine neue Methode und nichts Neues zwischen Knoten: Die App stellt aus, liest und widerruft im eigenen Rust-Teil und nimmt dieselbe Liste `<root>.mandates` wie der Befehl; sie gehört zur Sicherung des Hauptschlüssels. Eine Vollmacht gilt bis zu einem Jahr für jeden, dem der Partner ein Token gibt. Darum fragt vor jeder ein Dialog des Systems, den die Oberfläche weder sieht noch beantwortet (wie RA3); er zeigt Bereich, Dauer und Root-ID, und unterschrieben wird genau das Gezeigte. |
| DK33 | Namen des Ausstellers (e) | Befund der eigenen Prüfung (2026-12-29, 0 schwer, 4 mittel, 7 leicht, 1 Hinweis): Ein Token mit Vollmacht nennt Methoden und Gruppen des **Ausstellers**. Bei den Knoten des Partners selbst ist dessen Root ein gewöhnlicher, dort galten dieselben Namen auch, vielleicht für etwas ganz anderes. Jetzt schreibt das Werkzeug den Aussteller ins Token (`check if mandate(hex:…)`), und es zählt nur unter dessen Vollmacht. An den Aussteller gebunden, nicht an die einzelne Vollmacht, damit es mit einer verlängerten weiter gilt. Ein alter Knoten kennt den Fact nicht und lehnt ab. SPEC 0.207, in Rust, Go und TypeScript. |
| DK34 | Dem Partner alles nehmen (e) | **Ersetzt den zweiten Teil von DK17:** nicht mehr jede Vollmacht einzeln, sondern der Partner als Ganzes, mit einem Eintrag über seine Root-ID. Vorher blieb gültig, was nicht in der Liste stand: von einer Kopie des Roots, aus einer verlorenen Liste, oder später unterschrieben. Für einen neuen Anfang braucht der Partner einen neuen Root; das ist gewollt. |
| DK35 | Eigene Zeit im Token (e) | Ein Aussteller konnte `time(…)` als Fact ins Token schreiben, dann war sein Ablauf-Check immer erfüllt. Bei `maxDays` prüft der Knoten das Ende jetzt selbst, mit seiner Uhr, auch für Roots mit Bereich in `roots`. |
| DK36 | Volle Liste eines Partners (e) | Die Grenze aus DK27 zählt auch gemerkte abgelaufene Einträge und steht vor der Prüfung der Signaturen, ebenso ein Eintrag, der schon byte-gleich da ist. |
| DK37 | Nur Geprüftes speichern (e) | Ein Bündel konnte ungeprüfte Teile mitbringen, die der Knoten speicherte und weitergab. Jetzt behält er nur die aufgenommenen Vollmachten und passende Schlüssel; Siegel und Schlüssel haben beim Lesen feste Größen. |
| DK38 | Arbeit vor der Zulassung (e) | Den Schlüssel eines Partners einmal je Token, nicht je Vollmacht. Nach 16 abgelehnten Tokens holt der Knoten von einem Peer, der nicht zugelassen ist, keine mehr (`$present`: 429). |
| DK39 | Vier Vollmachten (e) | Hat ein Partner schon vier, macht die mit dem frühesten Ende Platz. Vorher kam eine verlängerte nicht an. |
| DK40 | Hybrider Root im Profil `classic` (e) | Der Knoten behält den ML-DSA-Schlüssel, der mit dem Token kommt, wenn er zur Root-ID passt; ohne ihn kann er keinen Widerruf dieses Roots prüfen. `node check` warnt, solange er fehlt. |
| DK41 | Wen nach Widerrufen fragen (e) | Nur Peers, die der Knoten selbst angerufen hat oder die zugelassen wären, auch im offenen Modus. |
| DK42 | Go: Reihenfolge (e) | Speicher der Widerrufe und Authorizer werden unter beiden Sperren und in fester Reihenfolge abgeglichen. |
| DK43 | Befehl und Frage der App (e) | Eine Root-ID wird nie als Name einer Datei gelesen; sonst bekäme jemand anders die Vollmacht, der hier eine Datei dieses Namens ablegt. Die Frage des Systems nennt zuerst den Partner und die Dauer, dann den Hauptschlüssel, zuletzt den Bereich, mit einem eigenen Satz bei Methoden des Knotens (`node.`). Höchstens 12 Einträge, damit nichts aus dem Fenster fällt. Unterschrieben wird genau das Gezeigte. „Alles entziehen“ geht auch für einen Partner, der nicht in der Liste steht. |
| DK44 | Mehrere Vollmachten beim Ausstellen (e) | Eine davon muss das Recht **und** die Dauer erlauben. Vorher zählten sie zusammen, und das Token galt bei keinem Knoten. |

Ablauf: Der Partner schickt seine Root-ID. `alligator partner allow <root-id> --group org:partner --prefix shop. --days 90` schreibt die Vollmacht in eine Datei, die er bekommt. Er stellt
Tokens mit `token issue --mandate <datei>` aus. `alligator partner revoke <root-id|datei>` beendet alles.

**Warum keine Kette im Token:** Go kann sie nicht lesen, `holder` bräuchte neue Regeln, das Siegel (8.11) müsste jedes Glied decken, und Rechte aus fremden Blöcken sind die Art von Fehler, die ZB1
war. Die Vollmacht nutzt den Bereich, den Widerruf und das Siegel, die es schon gibt.

**Teile:** (a) Form, Vektoren und Prüfung in Rust, Go und TypeScript, **fertig** (2026-12-29, SPEC 8.13, 0.203: `js/src/mandate.ts`, `go/mandate.go`, `rust/src/mandate.rs`); (b) Vorlegen, Speichern und Widerruf im Knoten, **fertig** (2026-12-29, SPEC 0.204: `js/src/authorizer-partner.ts`, `go/authorizer_partner.go`, `rust/src/authorizer_partner.rs`, `vectors/partner.json`, `interop/partner.ts` über alle drei Sprachen); (c) Befehl und Anleitung, **fertig** (2026-12-29, SPEC 0.206: `cli/src/partner.rs`, `rust/src/mandate_log.rs`, Textform `alm1…` in allen drei Sprachen,
Anleitung „Einen Partner eigene Tokens ausstellen lassen“); (d) App, **fertig** (2026-12-29: `ui/src-tauri/src/partner.rs`, `ui/src/extensions/partners-panel.tsx`, Zugang → „Partner selbst Zugang geben lassen“, Hilfe in fünf Sprachen); (e) eine eigene Prüfung des Ganzen
vor der nächsten Alpha (entschieden vom Nutzer, 2026-12-29), **fertig** (2026-12-29, SPEC 0.207: Funde behoben, DK33 bis DK44).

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
| ENet | Für Spiele: zuverlässige und unzuverlässige Kanäle über eine Verbindung. Die Kanäle sind beim Aufbau fest, nicht einer je Aufruf wie bei QUIC. Eine C-Bibliothek, keine Verschlüsselung, nicht im Browser. |
| RakNet | Für Spiele, C++. Das Repository ist archiviert, die letzte Änderung ist von 2021 (nachgesehen 2026-12-25). |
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

### QU4 QUIC als zweiter Transport: Entscheidungen, Pakete, Versuch (entschieden: wird gebaut, 2026-12-25)

Auftrag des Nutzers: QUIC neben TCP und WebSocket, in zwei Teilen. **Teil 1** ist dieser Abschnitt und ein kleiner
Versuch mit Messwerten. **Teil 2** ist der Umbau; er beginnt erst, wenn GS in `master` ist und der Nutzer Teil 1
freigegeben hat. Die SPEC bleibt bis dahin unverändert. Alles hier ist Vorschlag, bis der Nutzer entscheidet; es baut auf
QU1 (b), QU3 und DQ7 auf.

**Kurz:** QUIC in Go und Rust, zuerst standardmäßig aus. TypeScript bleibt bei TCP und WebSocket, bis Node.js QUIC in
seinen offiziellen Programmen mitbringt. Der Aufbau wird dadurch nicht schneller (bis zur ersten Antwort 3 Umläufe, wie
mit TCP). Zu erwarten ist ein Gewinn an drei Stellen: Paketverlust bei mehreren Aufrufen zugleich, Hole Punching über
einen einzigen Port, und eine Verbindung, die einen Netzwechsel übersteht.

**Ergebnis des Versuchs:** Es geht, auch `pq` zwischen Go und Rust. Bei Paketverlust antwortet QUIC gleichmäßiger, ohne
Verlust überträgt es bei 20 ms Laufzeit deutlich weniger als TCP. Empfohlen war, Teil 2 jetzt nicht zu bauen (unten, „Empfehlung“). **Der Nutzer hat
entschieden: trotzdem bauen.** Was gilt und in welchen Schritten, steht unten bei „Teil 2“.

#### Entscheidungen

| Nr. | Frage | Vorschlag |
|---|---|---|
| QU4a | **Noise und TLS** | QU1 (b): Der erste Stream trägt den Handshake aus SPEC 4 samt HELLO, danach verschlüsselt nur TLS. An den Prologue kommen 32 Byte aus dem Exporter der TLS-Sitzung (RFC 8446 7.5, eigenes Label). Die Identität kommt allein aus Noise. Das Zertifikat ist ein Wegwerf-Zertifikat (ECDSA P-256, neu bei jedem Start, ohne Namen, mit festen Daten), niemand prüft es. 0-RTT bleibt aus, weil solche Daten wiederholt werden können. |
| QU4b | **Schlüsselbestätigung** (Befund) | Im Profil `pq` beweist erst die erste Nachricht *nach* dem Handshake, dass die Gegenseite ihren ML-KEM-Schlüssel hat (4.1). Ohne Noise in der Datenphase fiele dieser Beweis weg. Darum sendet jede Seite genau eine Noise-Transport-Nachricht (ein leeres `PAD`): der Responder gleich hinter HELLO_R, der Initiator als erste Nachricht (die gibt es seit 0.120 ohnehin, 5.2). Vorher sendet der Initiator keine Frames und bearbeitet der Responder keinen Stream, auch wenn einer früher ankommt. Kostet je Richtung eine kleine Nachricht und keinen Umlauf. Gilt in beiden Profilen gleich. |
| QU4c | **Profil `pq`** | Vertraulichkeit kommt dann aus TLS: nur `X25519MLKEM768`, sonst scheitert die Verbindung. Der **Exporter ist hier Pflicht**. Der Hash des Zertifikats (Ausweg in QU1) genügt nicht: Das Zertifikat ist klassisch signiert; wer das bricht, zeigt dasselbe Zertifikat und bliebe unbemerkt in der Mitte. |
| QU4d | **Doppelte Verschlüsselung als Ausweg** | Nur wenn (b) an einer Bibliothek scheitert: TLS als bloße Hülle wie bei `/tls/ws` (3.1), und Noise verschlüsselt weiter, mit eigenen Schlüsseln je Stream. Damit entfallen QU4b, Exporter und `X25519MLKEM768`, und es bleiben mehrere Streams möglich (anders als in QU1 (c)). Preis: jedes Byte zweimal, 18 Byte je Nachricht. **Gemessen:** 2 bis 15 % weniger Durchsatz, bei den Antwortzeiten über 20 ms kein Unterschied. Darum jetzt der **Vorschlag statt QU4a**: weniger neue Kryptografie, die jemand prüfen muss, und es ginge auch ohne Exporter in Node.js. |
| QU4e | **Streams** | Ein QUIC-Stream je Aufruf (kind 0 bis 3), geöffnet vom Aufrufer. Der erste Stream bleibt als **Steuer-Stream** offen: Handshake, Bestätigung, `$goaway` und alle `NOTIFY`. Frames, IDs und Längenpräfix bleiben wie bei TCP, damit Codec, Zustandsautomat (Anhang E) und Vektoren für alle Transporte gelten. Ein Stream trägt nur Frames einer ID, sonst ist es ein Verbindungsfehler. |
| QU4f | **Reihenfolge** | Innerhalb eines Aufrufs und unter `NOTIFY`s wie heute; zwischen Aufrufen gibt es keine mehr. Betroffen ist vor allem `$goaway`: Es könnte einen `CALL` überholen, der davor begann (6.6). Über QUIC nennt es darum zusätzlich, wie viele Streams die Seite geöffnet hat; die Gegenseite wartet auf so viele, bevor sie die Verbindung für fertig hält. Und wer mit `$present` ein Token nachreicht, wartet auf die Antwort, bevor er damit aufruft (8.7). |
| QU4g | **Credits** | Bleiben: Sie zählen, was die Anwendung wirklich abgeholt hat, und gelten auch über TCP und Relay. Dazu kommen die Fenster von QUIC: je Verbindung 8 MB (das Byte-Budget aus 9.2), je Stream 4 MB (zuerst 1 MB; das bremst einen einzelnen Stream bei 20 ms Laufzeit auf gut 400 Mbit/s). Ein voller Stream hält dann nur sich selbst auf, nicht mehr die ganze Verbindung (Hinweis in 6.5). Gleichzeitige Streams der Gegenseite: Grenze aus 6.5 und etwas Spielraum, damit `ERROR 429` ankommt. |
| QU4h | **UDP-Port** | Derselbe wie die DHT, wenn die Nummern gleich sind (bei `"port": null` sind sie es), sonst zwei Sockets. **Befund:** So wie in DQ7 geht die Unterscheidung nicht. Ein DHT-Paket beginnt mit einer zufälligen Nonce (2.1), und kurze QUIC-Pakete haben das oberste Bit nicht gesetzt, nur das zweite. Lösung: Der Sender setzt die obersten zwei Bits der DHT-Nonce auf 0; 94 zufällige Bits reichen. `quic-go` gibt genau solche Pakete getrennt heraus, für `quinn` sortiert eine kleine Hülle um den Socket. Wer noch ohne diese Regel sendet, verliert an einem geteilten Port drei von vier Paketen. Die Mainline-DHT hat ohnehin einen eigenen Port (2.5). |
| QU4i | **Hole Punching** | Derselbe Ablauf wie 12.4 mit Kandidaten `/udp/<port>/quic-v1`. Einfacher als bei TCP: Lauschen und Wählen teilen sich einen Socket, `node.nat.observed` nennt also gleich die richtige öffentliche Adresse samt Port. Eine Probe-Verbindung oder `SO_REUSEADDR` braucht es nicht. Alte Knoten antworten auf solche Kandidaten mit `400`; sie gehen darum nur an Knoten, die im HELLO ein neues Bit setzen (`features` Bit 4: „kann QUIC“; unbekannte Bits werden schon heute ignoriert). Zuerst UDP, dann TCP. `node.nat.dialback` prüft auch QUIC-Adressen, Port-Mapping gibt auch den UDP-Port frei. |
| QU4j | **Netzwechsel** | Wechselt der wählende Knoten das Netz, läuft die Verbindung weiter (Connection Migration), auch wenn nur der Router den Port ändert. Wechselt der angewählte Knoten, geht das nach RFC 9000 nicht; dann gilt 12.1 wie heute. Der Neuaufbau nach einem Netzwechsel (12.1) entfällt für Verbindungen, die binnen 5 s auf dem neuen Weg antworten. |
| QU4k | **TCP und QUIC gehen beide** | Der Wettlauf aus 12.1 bleibt, der erste vollständige Handshake gewinnt. Bei gleicher IP beginnt QUIC, TCP folgt 250 ms später. Scheitert QUIC und gelingt TCP, beginnt bei diesem Peer 30 min lang TCP, bis zum nächsten Netzwechsel. Eine offene TCP-Verbindung wird nicht gegen QUIC getauscht, und 5.2 bleibt unverändert: Beide gelten als direkt. |
| QU4l | **UDP gesperrt** | Kein Fehler, der Knoten nimmt TCP oder WebSocket; es kostet einmal 250 ms. Ein Knoten mit QUIC SOLL auch TCP anbieten; tut er es nicht, warnt er beim Start. `admin.status` und die App zeigen, worüber eine Verbindung läuft. |
| QU4m | **Browser** | Rohes QUIC können sie nicht, nur WebTransport über HTTP/3. Neu gegenüber QU1: `exportKeyingMaterial` steht jetzt in den aktuellen Fassungen von Chrome (159), Firefox (seit 155) und Safari (27.3), QU4a und QU4c wären also auch dort möglich. Nicht in Teil 2, sondern ein eigener Schritt danach: Es braucht je Sprache ein weiteres Paket, und das Zertifikat darf nur 14 Tage gelten, sein Hash muss also immer frisch in der Adresse stehen. Bis dahin WebSocket. |
| QU4n | **Schalter** | Lauschen: ein Eintrag in `listen`, z. B. `/ip4/0.0.0.0/udp/4100/quic-v1`. Ohne ihn öffnet der Knoten keinen Port, QUIC ist also **standardmäßig aus**. Wählen: `"quic": true` oder `false` in `connect`, Standard `true`, wirkt nur bei Peers, die eine QUIC-Adresse nennen. Ein neuer Service in Rust oder Go bekommt den Eintrag von `alligator new` gleich mit (VQ, Archiv). |
| QU4o | **TypeScript** | Kennt Adressen, Schalter und Namen, wählt aber kein QUIC. Ein Eintrag mit `quic-v1` in `listen` ist dort ein Fehler beim Start mit klarem Text. QUIC-Adressen überspringt es und nimmt die nächste. Nachziehen, sobald `node:quic` in den offiziellen Programmen steckt und einen Exporter hat. |
| QU4p | **Metadaten** (5.3) | Stufe 1: dieselben `PAD`-Regeln auf jedem Stream. Stufe 2 (fester Takt) bleibt bei TCP und WebSocket, weil QUIC eigene Pakete dazwischen sendet (Bestätigungen, Wiederholungen); ein solcher Knoten lauscht und wählt nicht über QUIC. Ein Beobachter erkennt QUIC und den Protokollnamen (ALPN). Ein Fremder bekommt vom Knoten TLS-Antworten, aber wie heute weder Peer-ID noch einen Hinweis auf den `appKey`. |
| QU4q | **Grenzen** (9.2) | Absender lassen sich bei UDP fälschen. Ab einer Zahl halb offener Verbindungen verlangt der Knoten darum erst den Rückweg (`Retry`, RFC 9000 8.1); die Grenzen je IP zählen erst danach. Lebenszeichen des Transports alle 20 s, weil Router UDP früher vergessen als TCP (dort 30 s, 5). |
| QU4r | **Adressen und alte Knoten** | `/udp/<port>/quic-v1` wird in Records, Tickets, Einladungen und `announce` gültig und wählbar, auch vor `/alg-relay/…`. **Befund** (DB21, im Code nachgesehen): Knoten von heute verwerfen einen Record mit `udp` ganz, fänden einen Knoten mit QUIC also gar nicht mehr. |

**Zwei Dinge lohnen sich schon vor `2.0.0-alpha.2`**, weil sie jetzt wenige Zeilen kosten und später Knoten voneinander
trennen würden. Beide liegen in Dateien, an denen GS arbeitet, und kommen dort mit (QU4.1):

1. In fremden Records, Tickets und Einladungen ist `/udp/<port>/quic-v1` erlaubt und wird übersprungen (QU4r).
2. Die obersten zwei Bits jeder DHT-Nonce sind 0 (QU4h). Empfänger nehmen weiter jede Nonce an.

#### Pakete (nachgesehen am 2026-12-25)

Quellen: crates.io, proxy.golang.org, npm, OSV, Quelltexte und Dokumentation der Projekte, MDN für Browser. „Meldungen“
sind Sicherheitsmeldungen bei OSV, jede einmal gezählt.

| Sprache | Paket | Stand | Lizenz | Größe | Reife und Bewertung |
|---|---|---|---|---|---|
| Rust | **`quinn` 0.11.12** (mit `quinn-proto` 0.11.19) | 2026-09, `quinn-proto` 2026-09-30 | MIT oder Apache-2.0 | 85 KB, 259 KB und 46 KB (`quinn-udp`) gepackt; dazu etwa 5 kleine Kisten, der Rest ist schon im Lockfile | **Vorschlag.** Weit verbreitet, reines Rust auf `tokio`, ab Rust 1.85. Exporter, Datagramme, Migration und eigene Sockets sind da. `quinn-proto` hat 12 Meldungen, davon 10 aus 2026, alle behoben, meist Absturz oder Speicher. Man muss also zügig nachziehen. |
| Rust | `noq` 1.7.0 | 2026-12 | MIT oder Apache-2.0 | 115 KB, dazu eigene Teile | Abspaltung von `quinn` aus dem Projekt iroh, mit Multipath und eigenem Hole Punching nach Entwürfen der IETF. Etwa jeden Monat eine neue Fassung. Keine Meldungen unter eigenem Namen. Zweite Wahl, falls uns `quinn` beim Hole Punching nicht reicht. |
| Rust | `quiche` 0.30.2 | 2026-12 | BSD-2-Clause | 502 KB und BoringSSL | Braucht BoringSSL (C++), das erschwert das Bauen unter Windows und Alpine. |
| Rust | `s2n-quic` 1.94.0 | 2026-12 | Apache-2.0 | 64 KB, Kern 595 KB | Verlangt Rust 1.95, wir versprachen 1.89. Seit QU4.3 in der Bibliothek, statt `quinn`. |
| Go | **`github.com/quic-go/quic-go` 0.67.0** | 2026-12-20 | MIT | 1,1 MB gepackt samt HTTP/3; dazu `golang.org/x/net` | **Vorschlag.** Reines Go, ab Go 1.26 (wir: 1.27), nutzt `crypto/tls`. Exporter, `X25519MLKEM768`, Datagramme, Migration und fremde Pakete am selben Port sind da. 8 Meldungen seit 2023, die beiden letzten nur in HTTP/3, das wir nicht einbinden. Noch 0.x: Die Schnittstelle ändert sich. |
| Node.js | `node:quic` (eingebaut) | 24.24.0 und 26.15.1, beide 2026-12 | MIT | 0 | **Noch nicht benutzbar.** „Early development“. Der Schalter zum Starten ist da, das Modul wird aber nur mit einer eigenen Option beim Bauen von Node.js aufgenommen, auch im Hauptzweig (aus `configure.py`; mit 24.19.0 ausprobiert: Modul fehlt auch mit dem Schalter). Einen Exporter nennt die Dokumentation nicht, `pq` ginge also nicht (QU4c). |
| Node.js | `@matrixai/quic` 2.0.9, `@infisical/quic` 1.0.8, `@currentspace/http3` 1.0.1, `@fails-components/webtransport` 1.6.14 | 2025-08 bis 2026-12 | Apache-2.0, MIT, BSD-3-Clause | 0,4 bis 3,1 MB, dazu Programme je System | Alle bringen fertige fremde Programme mit; das ist in QU.1 schon abgelehnt. |
| Node.js | `quinn-proto` selbst als WASM gebaut, Pakete über `node:dgram` | – | wie `quinn` | nicht gemessen | Denkbar, weil `quinn-proto` ohne Netz und Uhr auskommt und wir mit Biscuit schon WASM ausliefern. Eigener Bau und eigene Pflege; erst erwägen, wenn `node:quic` lange ausbleibt. |

- **`pq` in Rust ohne weiteres Paket:** `rustls` hat `X25519MLKEM768` nur mit dem Anbieter `aws-lc-rs` (C und Assembler),
  nicht mit unserem `ring`. Man kann die Gruppe aber selbst einhängen (`SupportedKxGroup`), aus `ml-kem` und X25519, die
  beide schon da sind. Im Versuch spielt das mit `quic-go` in beide Richtungen zusammen (etwa 80 Zeilen).
- **Zertifikat in Rust:** `rustls` erzeugt keines. Statt eines Pakets (`rcgen`) genügt eine feste kleine DER-Vorlage, die
  `ring` signiert (im Versuch etwa 40 Zeilen, `crypto/tls` nimmt es an). Go kann es mit `crypto/x509`.
- **Aufgenommen** sind seit QU4.3 `quic-go` und `s2n-quic` (Entscheidung des Nutzers, 2026-12-26). `quinn` und `quiche`
  gibt es nur im Versuch, UDX seit dem 2026-12-27 auch dort nicht mehr.

#### Versuch

Zwei Programme in `interop/quic-spike/` (Go und Rust), mit eigenem `go.mod` und außerhalb des Cargo-Workspace wie
`interop/mainline-peer`. Am Kern ändert sich nichts. TypeScript ist nicht dabei (QU4o).

| Teil | Was er zeigt |
|---|---|
| Verbinden | Go und Rust in allen vier Kombinationen, `classic` und `pq`, mit QU4a bis QU4c. Gegenprobe: Ein Angreifer in der Mitte mit eigenem Zertifikat fällt auf, ebenso eine Gegenseite, die nur `X25519` anbietet |
| Aufbau | Bytes und Dauer bis zur ersten Antwort, gegen TCP mit demselben Handshake, bei 0, 20 und 100 ms Laufzeit |
| Aufrufe | Antwortzeit (Median und p99) einzeln und bei 64 zugleich, bei 0, 1 und 5 % Verlust |
| Daten | Durchsatz mit einem und mit 8 Streams bei 0, 1 und 5 % Verlust; dazu QU4d (doppelt verschlüsselt) |
| Schnell (QU.1) | Verzögerung von Datagrammen gegen Stream und TCP bei 0, 1 und 5 % Verlust |
| Netz | geteilter Port mit DHT-Paketen; Wechsel des eigenen Ports bei offener Verbindung |
| Größe | wie viel größer die Programme werden |

Laufzeit und Verlust entstehen mit `tc netem` in einem eigenen Container ohne Netz nach außen. Läuft daneben anderes auf
dem Rechner, steht das bei den Werten.

Vor dem Messen festgelegt: Empfohlen wird Teil 2 nur, wenn QUIC bei 1 % Verlust und mehreren Aufrufen zugleich deutlich
vor TCP liegt und ohne Verlust nicht deutlich dahinter.

Starten: `node interop/quic-spike/run.ts [check|loss|speed]`.

#### Was geht (alles in Go und Rust, auch untereinander)

- **Verbinden:** alle vier Kombinationen, `classic` und `pq`, über TCP, QUIC (QU4a bis QU4c) und QUIC mit Noise in jedem
  Stream (QU4d). Am Kern war nichts zu ändern: Der Wert aus dem Exporter hängt im Versuch hinten am `appKey`.
- **Angreifer in der Mitte** mit eigenem Zertifikat: Der Handshake scheitert. Gegenprobe: Nimmt man die Bindung an TLS
  heraus, bleibt derselbe Angreifer unbemerkt. Die Prüfung misst also das Richtige.
- **Nur `X25519` in `pq`:** wird abgelehnt.
- **Geteilter Port (QU4h):** Mit zufälliger Nonce kommen 40 bis 55 von 200 DHT-Paketen an, mit den obersten zwei Bits auf 0
  alle 200, während daneben Aufrufe laufen.
- **Neuer lokaler Port bei offener Verbindung (QU4j):** Kein Aufruf geht verloren, der längste dauert 22 bis 46 ms statt 21.
  Nicht geprüft: eine andere IP-Adresse und ein echter Netzwechsel.
- **Hole Punching (QU4i):** nicht geprüft.

#### Messwerte

Client und Server in einem Container ohne Netz, dazwischen ein Router mit 1500-Byte-Paketen. Profil `pq`, je drei Läufe,
Median. **Auf dem Rechner liefen dabei andere Bauten.** Darum lief fast alles zweimal (nur einmal: 200 Aufrufe je Sekunde
und das Fenster von 4 MB). Die Mediane bei 20 ms stimmen gut überein, die p99 bei Verlust schwanken stark, der Durchsatz
ohne Verlust bis zum Doppelten: Er ist nur als Größenordnung zu lesen.

**Aufbau** bis zur ersten Antwort. Beide brauchen drei Umläufe; QUIC kostet mehr Bytes (bei `quinn` vermutlich, weil es
gleich zu Beginn nach der größten Paketgröße sucht):

| | TCP Go | QUIC Go | TCP Rust | QUIC Rust |
|---|---|---|---|---|
| Bytes `classic` | 924 | 4 987 | 924 | 16 670 |
| Bytes `pq` | 5 630 | 14 049 | 5 630 | 23 826 |
| Dauer `pq` bei 0 / 20 / 100 ms Laufzeit | 3 / 63 / 304 ms | 4 / 65 / 306 ms | 1 / 64 / 303 ms | 3 / 66 / 305 ms |

**Bei 20 ms Laufzeit (hin und zurück) und Verlust in jeder Richtung.** Zeiten in ms, Daten in Mbit/s. „Items“ sind 100
kleine Nachrichten je Sekunde vom Server, gemessen ist der einfache Weg (10 ms):

| Verlust | Messung | TCP Go | QUIC Go | TCP Rust | QUIC Rust |
|---|---|---|---|---|---|
| 0 % | ein Aufruf nach dem anderen, Median / p99 | 20 / 21 | 21 / 22 | 20 / 21 | 20 / 21 |
| | 200 Aufrufe je Sekunde, Median / p95 / p99 | 20 / 21 / 21 | 21 / 21 / 22 | 20 / 20 / 21 | 20 / 21 / 21 |
| | immer 64 zugleich, Median / p99 | 20 / 39 | 21 / 37 | 20 / 34 | 21 / 52 |
| | Daten, 1 Stream / 8 Streams | 826 / 836 | 327 / 634 | 789 / 819 | 251 / 420 |
| | Daten, 1 Stream mit Fenster 4 MB | – | 618 | – | 408 |
| 1 % | ein Aufruf nach dem anderen, Median / p99 | 20 / 246 | 21 / **69** | 20 / 246 | 20 / **88** |
| | 200 Aufrufe je Sekunde, Median / p95 / p99 | 20 / 41 / 51 | 21 / **21** / 46 | 20 / 40 / 51 | 20 / **27** / 47 |
| | immer 64 zugleich, Median / p99 | 101 / 198 | **59** / 164 | 90 / 216 | 81 / 226 |
| | Items, p99; als Datagramme | 50 | 40; **11** | 39 | 31; **11** |
| | Daten, 1 Stream / 8 Streams | 8 / 7 | 9 / 10 | 7 / 8 | 8 / 7 |
| 5 % | ein Aufruf nach dem anderen, Median / p99 | 20 / 342 | 21 / **83** | 20 / 474 | 20 / **155** |
| | 200 Aufrufe je Sekunde, Median / p95 / p99 | 40 / 199 / 297 | **21 / 46 / 56** | 41 / 105 / 150 | **21 / 61 / 89** |
| | immer 64 zugleich, Median / p99 | 243 / 515 | 153 / 444 | 250 / 457 | 182 / 576 |
| | Items, p99; als Datagramme | 71 | 61; **11** | 247 | 61; **11** |
| | Daten, 1 Stream / 8 Streams | 2 / 2 | 4 / 4 | 2 / 2 | 3 / 3 |

Datagramme kommen gleichmäßig an, dafür fehlen so viele, wie das Netz verliert (bei 5 % 26 und 29 von 600). „200 Aufrufe je
Sekunde“ stand nicht im Plan und kam nach dem ersten Durchgang dazu: „64 zugleich“ füllt bei Verlust die Leitung und zeigt
darum vor allem den Durchsatz.

**Ohne Laufzeit und Verlust** (begrenzt durch den Prozessor; je zwei Durchgänge). „lo“ ist dieselbe Maschine mit großen
Paketen. Mit 1500 Byte teilt im Versuch der Kernel die Daten von TCP auf, was sonst oft die Netzwerkkarte tut:

| | TCP Go | QUIC Go | QUIC Go, QU4d | TCP Rust | QUIC Rust | QUIC Rust, QU4d |
|---|---|---|---|---|---|---|
| ein Aufruf, lo (ms) | 0,08 | 0,17–0,19 | 0,17–0,20 | 0,05 | 0,08 | 0,10–0,12 |
| Aufrufe je Sekunde, 64 zugleich, lo (Tausend) | 36–39 | 42–45 | 41–42 | 66–68 | 25–31 | 26–28 |
| Daten, 1 Stream, lo (Gbit/s) | 5,3–6,0 | 3,2–3,5 | 2,9–3,0 | 7,6–7,7 | 3,2–3,5 | 3,1–3,4 |
| Daten, 1 Stream, 1500 Byte (Gbit/s) | 2,8–2,9 | 3,2–3,4 | 2,9–3,0 | 3,3 | 1,5–2,5 | 1,2–2,6 |

TLS nimmt hier AES-GCM mit Hilfe des Prozessors, Noise ChaCha20-Poly1305.

**Größe der Programme** (Linux, ohne Debug-Daten): Versuch in Go 6,8 → 10,5 MB, in Rust 1,4 → 4,4 MB. Beides enthält auch
TLS, das ein Knoten für `wss` schon hat. Der Beispielknoten in Go wächst darum nur von 12,6 auf 13,9 MB; in Rust ist das
nicht gemessen.

**Befund für einen Umbau:** Wer die Antwort auf einem Stream sendet, muss die Anfrage trotzdem bis zum Ende lesen. Sonst
zählt der Stream in `quic-go` weiter als offen, und nach so vielen Aufrufen wie erlaubten Streams (hier 256) hängt jeder neue.

#### Empfehlung

| Vorher festgelegt | Go | Rust |
|---|---|---|
| Bei 1 % Verlust und mehreren Aufrufen zugleich deutlich vor TCP | ja: Median 32 und 41 % kürzer (64 zugleich, zwei Durchgänge), p95 halbiert (200 je Sekunde) | teilweise: Median 10 % kürzer, p95 ein Drittel kürzer |
| Ohne Verlust nicht deutlich dahinter | Antwortzeiten ja, Durchsatz bei 20 ms **nein** | Antwortzeiten ja, Durchsatz **nein** |

**Teil 2 jetzt nicht bauen.** Die zweite Bedingung ist nicht erfüllt, die erste nur in Go ganz. Dem Gewinn bei schlechtem
Netz stehen gegenüber: ein Umbau von Aufrufen, Adressen, Verbindungssuche und Hole Punching, TypeScript ohne QUIC, zwei
große Pakete (`quinn-proto` mit 10 Sicherheitsmeldungen allein 2026) und mehr, was jemand von außen prüfen muss. Der Versuch
bleibt im Repository, damit man später nicht von vorn beginnt.

**Wieder aufnehmen**, sobald eines davon eintritt:

1. **Live-Daten oder Spiele** (QU3) werden gebraucht. Dort ist der Gewinn am größten: p99 11 ms statt 39 bis 50 bei 1 % Verlust.
2. Die Alpha zeigt, dass **Hole Punching über TCP** oft scheitert. Vorher den UDP-Weg im NAT-Netz aus `interop/docker-nat.ts` messen.
3. `node:quic` steckt in den offiziellen Programmen von Node.js.

**Wenn der Nutzer es trotzdem jetzt will:** nur Go und Rust, standardmäßig aus, mit QU4d statt QU4a bis QU4c und einem
Fenster von 4 MB je Stream.

**Unabhängig davon** lohnen sich die zwei kleinen Punkte vor `2.0.0-alpha.2` (oben). Der Versuch bestätigt den zweiten.

#### Teil 2: was gilt und die Schritte (Entscheidung des Nutzers, 2026-12-25)

QUIC kommt in Go und Rust, **standardmäßig aus**, und **Noise verschlüsselt in jedem Stream** (QU4d). `quic-go` und
`s2n-quic` kommen damit in die Bibliotheken; A.3 nennt sie seit QU4.3. **Beginn erst, wenn GS in
`master` ist:** Beide ändern Transport, Handshake, DHT und RPC. Seit 2026-12-26 ist das erfüllt. In Rust kommt nach dem
Versuch QU5 **`s2n-quic` statt `quinn`** in die Bibliothek, mit seinem BBR (Entscheidung des Nutzers, 2026-12-26). Sie verlangt damit
mindestens Rust 1.95 und einen C-Compiler für AWS-LC. In Go bleibt es bei `quic-go`, das mit
NewReno sendet (im Quelltext von 0.67 nachgesehen).

**Schlüssel je Stream**

- Der Handshake läuft auf dem ersten Stream wie über TCP (SPEC 4), der Prologue bleibt gleich. Am Ende hat jede Richtung
  einen Schlüssel `k`, in `pq` nach dem Einmischen von ML-KEM.
- Über QUIC verschlüsselt `k` selbst nie. Jeder Stream hat je Richtung einen eigenen Schlüssel: BLAKE2s mit `k` als
  Schlüssel über `"alligator/2 stream"` und die Stream-ID (8 Byte, big endian). Das gilt auch für den Steuer-Stream
  nach dem Handshake.
- Eine Nachricht ist aufgebaut wie über TCP: 2 Byte Länge, dann ChaCha20-Poly1305 mit einem Zähler ab 0 je Stream und
  Richtung. Padding Stufe 1 (5.3) wie heute.

**Was sich damit an den Entscheidungen oben ändert**

| Nr. | Neu |
|---|---|
| QU4a | gilt nicht: kein Exporter, keine Bindung an TLS. Das Wegwerf-Zertifikat bleibt, niemand prüft es. |
| QU4b | entfällt: Jede Nachricht auf jedem Stream beweist den Schlüssel, wie heute über TCP. |
| QU4c | TLS ist nur Hülle und nimmt in beiden Profilen `X25519`. Vertraulichkeit und `pq` kommen aus Noise. Der Aufbau in `pq` braucht damit weniger Bytes als im Versuch (dort 14 und 24 KB); wie viele, wird gemessen. |
| QU4m, QU4o | Browser und Node.js brauchen keinen Exporter mehr. Für TypeScript fehlt nur noch `node:quic` in den offiziellen Programmen. |
| QU3h | Datagramme bräuchten einen eigenen Schlüssel und einen mitgesendeten Zähler, weil sie verloren gehen dürfen. Das klärt QU3, nicht dieser Umbau. |

**Was ein Angreifer in der Mitte kann** (er beendet TLS und reicht weiter): Er sieht Zahl, Größe und Zeitpunkt der Streams
und kann sie verzögern oder zurückhalten. Lesen, ändern, erfinden oder vertauschen kann er nichts. Zwei Regeln fangen ab, was
bei TCP die Reihenfolge erledigt: Endet ein Stream vor dem `END` oder `ERROR` des Aufrufs, gilt der Aufruf als verloren
(`502`), nie als fertig. Und `$goaway` nennt die Zahl der geöffneten Streams (QU4f), damit ein zurückgehaltener auffällt.

**Schritte**

| Schritt | Inhalt | Prüfung |
|---|---|---|
| QU4.1 ✅ | Adressen `/udp/<port>/quic-v1` gültig und übersprungen (QU4r), oberste zwei Bits der DHT-Nonce 0 (QU4h), in TS, Go und Rust | Vektoren; Record mit QUIC- und TCP-Adresse in allen drei Sprachen; alte Nonces gehen weiter |
| QU4.2 ✅ | Schlüssel je Stream und Rahmen als reine Funktionen in Go und Rust | Vektoren in `spec/vectors/`; vertauschte Streams, veränderte, wiederholte und ausgelassene Nachrichten, abgeschnittene Streams |
| QU4.3 ✅ | Transport: Endpunkt, TLS, Handshake auf dem ersten Stream | Go gegen Rust, `classic` und `pq`; Müll am Port, halb offene Verbindungen, `Retry` (QU4q) |
| QU4.4 ✅ | Aufrufe: ein Stream je Aufruf, Steuer-Stream, `$goaway`, Fenster (QU4e bis QU4g) | alle RPC-Tests auch über QUIC; abgeschnittene und zurückgehaltene Streams; mehr Aufrufe als erlaubte Streams |
| QU4.5 ✅ | Knoten: `listen`, `connect.quic`, Wettlauf mit TCP, geteilter Port mit der DHT, Grenzen, `admin.status` (QU4h, QU4k, QU4l, QU4n, QU4q) | UDP gesperrt, nur QUIC, beide Wege; Knoten ohne QUIC merken nichts |
| QU4.6 ✅ | Hole Punching, `node.nat.dialback`, Port-Weiterleitung, Netzwechsel (QU4i, QU4j) | `interop/docker-nat.ts`: UDP gegen TCP je Art von NAT, Wechsel des Netzes bei offener Verbindung |
| QU4.7 ✅ | Befehl, App, Anleitungen, `interop/`, Lastmessung | wie im Versuch, dazu `load.ts`; Werte ohne andere Bauten auf dem Rechner |

QU4.1 hängt nicht am Rest. Der Nutzer hat am 2026-12-25 entschieden, dass GS es mitnimmt, damit es in `2.0.0-alpha.2` ist.
Dort geht es nur um Lesen und Überspringen; `listen` und `announce` mit `quic-v1` bleiben ein Fehler bis QU4.5. Zeigt QU4.6, dass UDP beim
Hole Punching nicht öfter gelingt als TCP, wird mit dem Nutzer neu entschieden, bevor QU4.7 beginnt.

**Erledigt QU4.2** (2026-12-25): `go/transport_stream.go` und `rust/src/transport_stream.rs`, noch von nichts benutzt. Die
Vektoren in `spec/vectors/transport-stream.json` kommen aus einem eigenen Modell in Python (`transport-stream.py`). Der Nutzer
wollte den Schritt sofort; GS war dabei noch nicht in `master`. Darum nur neue Dateien und zwei Zeilen in `rust/src/lib.rs`.
Der Text für die SPEC (5.5) und die Zeile in Anhang B kamen am 2026-12-26 nach, als GS in `master` war: **SPEC 0.158**. Knoten senden
dadurch nichts anderes. Für Stufe 2 der Metadaten ist dort noch nichts festgelegt, weil sie bisher keine Sprache umsetzt.

- **Befund QU4s, abgeschnittene Streams:** Die Funktionen zum Lesen einer Nachricht melden heute nicht genau, ob ein Stream an
  einer Grenze endet: Go nennt es auch dann ein sauberes Ende, wenn er direkt nach dem Längenfeld abbricht, Rust
  unterscheidet gar nicht. Über TCP schadet das nicht. Über QUIC kann jemand in der Mitte einen einzelnen Stream beenden, denn
  TLS beweist hier nichts. Die neuen Funktionen lesen darum selbst und unterscheiden „zu Ende“ und „abgeschnitten“. Auch ein Ende
  an einer Grenze beweist nichts; ob ein Aufruf fertig ist, sagen nur seine Frames (QU4.4).
- **Für jeden Transport mit mehreren Streams:** An QUIC hängt nichts, darum heißt es auch nicht so. Der Transport muss nur
  jedem Stream eine Zahl geben, die beide Seiten kennen und die in einer Verbindung nur einmal vorkommt. Bei QUIC ist das die
  Stream-ID; andere Transporte müssen sie selbst festlegen.
- Nach einem Fehler gibt die Richtung nichts mehr heraus, auch keine richtige Nachricht. Der Fehler beendet die ganze
  Verbindung (5.1), nicht nur den Stream.

**Erledigt QU4.3** (2026-12-26, SPEC 0.159, neuer Abschnitt 3.2): `go/quic.go` mit `quic-go` 0.67 und `rust/src/quic.rs` mit `s2n-quic`
1.94 und dessen BBR. Beide haben einen Endpunkt mit **einem** UDP-Port zum Lauschen, zum Wählen und für die Pakete der DHT, den Handshake
auf dem ersten Stream und Streams mit eigenen Schlüsseln (5.5). Noch benutzt es kein Knoten; alte und neue verstehen sich.

- **Geprüft:** Go gegen Rust in allen vier Kombinationen, `classic` und `pq` (`interop/quic.ts`, auch in `interop/run.ts`): der erste
  Stream, 64 Streams zugleich, ein Stream in Gegenrichtung, 20 MB hin und zurück; falscher `appKey` und falscher Peer; 4000 Pakete Müll,
  während andere sich verbinden; 40 halb offene Verbindungen, ab der 17. ein `Retry`, und ein Neuer kommt noch hinein. Dazu Tests in
  jeder Sprache (`go/quic_test.go`, `rust/tests/quic.rs`), unter Windows und Linux, in Go auch mit `-race`.
- **Der gemeinsame Port in Rust ist eigener Code** (`rust/src/quic_socket.rs`). `s2n-quic` öffnet zum Lauschen und zum Wählen je einen
  Port. Wir lesen darum selbst und verteilen: nach den obersten zwei Bits (DHT) und nach einer Marke in der ID der Verbindung (Lauscher
  oder Wähler). Das geht ohne den Schalter „unstable“, braucht aber zwei Pakete, die das Projekt als intern bezeichnet
  (`s2n-quic-core`, `s2n-quic-platform`). Alle drei stehen darum mit genauer Version da; bei jeder neuen Fassung läuft zuerst
  `rust/tests/quic.rs`.
- **C-Compiler:** AWS-LC ist in C und Assembler. Unter Windows (mit den C++ Build Tools) und Alpine (`rust:1-alpine`) baut es ohne CMake und
  ohne NASM. macOS ist nicht geprüft. Auch `ring`, das wir für `/tls/ws` schon haben, braucht einen C-Compiler.
- **Mindestversion ist die aktuelle, Rust 1.101** (Entscheidung des Nutzers, 2026-12-26). `s2n-quic` verlangt 1.95, vorher versprachen wir 1.89.
  Eine neue Fassung von Rust hebt die Zahl nicht von selbst.
- **Lizenz:** Den Paketen von `s2n-quic` fehlt die Datei mit der Lizenz (Apache-2.0). `ui/scripts/licenses.ts` legt den üblichen Text bei.

Befunde, die spätere Schritte brauchen:

- **QU4u, Preis des einen Ports:** Im Versuch auf 127.0.0.1 kostet er unter Windows etwa 10 % Durchsatz (679–710 statt 776–790 Mbit/s), unter
  Linux fast nichts (1117 statt 1144). Ein Aufruf dauert gleich lang, 0,10 bis 0,16 ms.
- **QU4v, Speicher vor dem Handshake:** `s2n-quic` kann das Fenster nicht klein beginnen lassen. Ist TLS fertig und Noise noch nicht, kann ein
  Fremder darum je Verbindung bis zu 4 MB unterbringen; Go beginnt mit 512 KB. Die Grenzen im Endpunkt (16 und 64) zählen nur, was noch in
  TLS steckt. Zu QU4.5: Die 64 gleichzeitigen Handshakes und die Zahl je IP-Adresse (9.2) gelten auch für diese Zeit, dann sind es
  höchstens 256 MB, von einer Adresse 64 MB; nachmessen.
- **QU4w, Neustart der Gegenseite:** Über TCP merkt man ihn sofort, über QUIC erst nach bis zu 60 s. Vorschlag für QU4.5: Der Knoten leitet
  aus seinem Seed einen Schlüssel für „Stateless Reset“ (RFC 9000 10.3) ab. Beide Pakete können das. Seit 0.210 hat jeder Port
  seinen eigenen (QU6b).
- **QU4x, `quic-go` und die DHT:** Es hält höchstens 32 fremde Pakete bereit und verwirft weitere. Die DHT muss sie zügig abholen (QU4.5).
- **QU4y, Ende eines Endpunkts in Rust:** `s2n-quic` bemerkt erst beim nächsten Paket, dass ihn niemand mehr benutzt, und hielte den Port sonst
  für immer. Wir wecken ihn beim Schließen.
- **QU4z, letzte Bytes:** In beiden Paketen verwirft das Ende einer Verbindung, was die Gegenseite noch nicht bestätigt hat. `close` wartet
  darum bis zu 1 s auf die Bestätigung.
- **QU4za, Prüfung unter Last:** `interop/quic.ts` war am 2026-12-26 zweimal rot, während der Rechner anderweitig belegt war. Einmal
  antwortete der Lauscher 18 statt 16 halb offenen: Nach 6 bis 10 s läuft ein Handshake ab, und wer noch wartet, bekommt den Platz; das ist so
  gewollt. Einmal war Rust gegen Rust mit Müll am Port nach 30 s nicht fertig; in über 100 Wiederholungen trat das nicht wieder auf, die
  Ursache ist also nicht bewiesen. Die Prüfung zählt jetzt je Zeitfenster von 4 s und bricht ab, wenn 10 s lang nichts zurückkommt.

**Erledigt QU4.4** (2026-12-26, SPEC 0.160, neuer Abschnitt 5.6): Aufrufe laufen in Go und Rust über QUIC, jeder auf einem eigenen Stream
(`go/lanes.go`, `rust/src/lanes.rs`). `ServeRPC` und alles darüber bleibt gleich: Es bekommt den ersten Stream und findet die anderen darin.
Dazu lauscht `ServeQUIC` / `serve_quic` mit denselben Grenzen wie `ServeListener` (9.2). `node.json` kennt es noch nicht; alte und neue
Knoten verstehen sich.

- **Geprüft:** Die Tests der Aufrufe laufen in beiden Sprachen über TCP und noch einmal über QUIC: 30 in Go, 34 in Rust. Nicht dabei sind die,
  die Frames von Hand schreiben; dafür gibt es eigene (`go/quic_calls_test.go`, `rust/tests/quic_calls.rs`): Frames am falschen Ort,
  abgeschnittene und zurückgesetzte Streams auf beiden Seiten, ein zurückgehaltener `CALL` nach `$goaway`, mehr Aufrufe als Streams (306 in
  Go, 274 in Rust), 64 Aufrufe auf einmal bei einer Grenze von 8, dieselbe ID zweimal zugleich, Abbruch mitten im Senden, eine Anwendung, die nicht liest. Beide Seiten
  beenden die Verbindung unter Last: kein Aufruf ging verloren. `interop/quic.ts` ruft in allen vier Kombinationen und beiden Profilen, mit
  dem ganzen Ablauf der Phase 2. Unter Windows und Linux, in Go auch mit `-race`.
- **QU4zb, ein Stream endet zu früh:** Der Plan sagte nur, dass der Aufruf dann verloren ist. Es muss auch die Verbindung enden: Der Aufrufer
  weiß nicht, ob die Gegenseite die ID noch für belegt hält, und die nächste Vergabe wäre dort ein Verbindungsfehler.
- **QU4zc, freie Streams kommen gesammelt zurück:** `s2n-quic` meldet beendete Streams erst, wenn es ein Zehntel der Grenze ist (25 von 256),
  `quic-go` sofort. Ließe ein Aufrufer nur einen Stream frei, bekäme `$ping` ihn einmal und dann nicht mehr, und die Verbindung gälte als
  verloren. Darum sind höchstens 224 eigene Aufrufe erlaubt. `s2n-quic` öffnet selbst ohne Einstellung nur 100.
- **QU4zd, ein einzelner zurückgehaltener Stream:** Hält jemand in der Mitte nur die Antwort eines Aufrufs zurück, merkt es `$ping` nicht, denn
  es läuft auf einem eigenen Stream. Über TCP stünde alles, und der Aufruf endete nach 60 s mit `502`. Über QUIC wartet er, bis die Anwendung
  abbricht. Schaden kann das nur Aufrufen ohne eigene Frist; ob es eine Frist im Protokoll braucht, ist offen.
- **QU4ze, späte Frames über TCP:** Reiht ein Thread ein `ITEM` ein, während ein anderer gerade die Antwort liest und dieselbe ID neu vergibt,
  landet es beim neuen Aufruf. Das gab es in Go und Rust schon vorher, es ist sehr selten und trifft TCP, WebSocket und den lokalen
  Transport. Über QUIC geht es nicht mehr, weil jeder Aufruf seinen Stream hat. Für die anderen noch nicht behoben.
- **QU4zf, Ende durch Fallenlassen:** Wer in Rust einen Stream von `s2n-quic` fallen lässt, beendet ihn **sauber**. Beim harten Schließen
  setzen wir ihn darum ausdrücklich zurück.
- **QU4zg, Bündelung:** 50 Aufrufe zugleich sind über QUIC 50 Nachrichten statt weniger. QUIC packt sie zwar in gemeinsame Pakete, aber jede
  braucht 18 Byte für Länge und Prüfsumme. Wie viel das ausmacht, zeigt die Messung in QU4.7.
- **QU4zh, die Grenze für offene Aufrufe in Rust:** Rust prüfte die Grenze (6.5) und die ID, gab das Schloss frei und trug den Aufruf erst nach
  der Prüfung der Rechte ein. Über TCP liest nur ein Task, da ging es gut. Über QUIC lesen viele zugleich: Es liefen mehr Aufrufe als
  erlaubt, und dieselbe ID kam auf zwei Streams durch. `interop/quic.ts` fand es (65 statt 64). Jetzt belegt ein Aufruf Platz und ID schon beim
  Prüfen. Go hielt das Schloss immer. In beiden beginnt nach dem Ende der Verbindung kein Handler mehr.
- **QU4zi, ein `ITEM` nach der Antwort:** Bricht der Aufrufer ab, während der Handler sendet, konnte dessen `ITEM` hinter dem `ERROR 499` in die
  Schlange kommen. Über TCP wird es ignoriert (6.2), über QUIC endete daran die ganze Verbindung. Das fiel erst im zweiten Durchlauf von
  `interop/run.ts` auf. Nach dem letzten Frame des Aufgerufenen geht jetzt nichts mehr hinaus, geprüft mit 2000 Abbrüchen je Lauf in beiden
  Sprachen.

**Nummern der Entwürfe:** QU4.5 und QU4.6 hießen zuerst 0.161 und 0.162, so stehen sie noch in ihren Commit-Texten. 0.161 bis 0.166 gehören
einer anderen Arbeit, die gleichzeitig lief. Darum heißen sie jetzt 0.167 und 0.168.

**Erledigt QU4.5** (2026-12-26, SPEC 0.167: 2, 2.3, 3.2, 11.4, 12.1, 12.3): Knoten in Go und Rust lauschen und wählen über QUIC (`go/quic_node.go`,
`go/quic_dial.go`, `rust/src/quic_node.rs`, `rust/src/quic_dial.rs`). TypeScript kennt Adressen und Schalter und überspringt sie. Standardmäßig
lauscht kein Knoten über QUIC (QU4n). Alte und neue Knoten verstehen sich; nur Knoten vor 0.157 verwerfen Records und Einladungen mit
einer solchen Adresse (QU4r).

- **Geprüft:** `interop/quic-nodes.ts` (auch in `interop/run.ts`) mit Knoten aus `node.json` in allen drei Sprachen: beide Wege, UDP gesperrt, nur
  QUIC, `"quic": false`, sechs Wege über ein Relay mit zwei Adressen. Ohne UDP steht die Verbindung nach 253 bis 270 ms über TCP. In
  `interop/dht.ts` teilen sich Knoten in Go und Rust den Port mit QUIC. Dazu Tests in jeder Sprache (`go/quic_node_test.go`,
  `rust/tests/quic_node.rs`, `js/src/quic-none.test.ts`), unter Windows und Linux, in Go auch mit `-race`.
- **QU4v nachgemessen, Speicher vor dem Handshake:** Ein verändertes `quic-go` ließ in jeder Verbindung ein Byte aus und füllte dahinter das
  Fenster. Von einer IP-Adresse aus belegte es in Rust 69 MB und in Go 14 MB, von vielen aus 236 MB und 76 MB. Mehr geht nicht: Die Grenzen
  aus 9.2 zählen auch diese Zeit mit, und nach 10 s ist der Platz wieder frei. Es bleibt dabei.
- **QU4w, Neustart:** Der Schlüssel für den Stateless Reset kommt in Go und Rust gleich aus dem Seed. In Rust lauschen und wählen zwei Teile von
  `s2n-quic` am selben Socket (QU4y). Ein Paket mit unbekannter ID bekommen beide, darum antwortet nur einer von ihnen.
- **QU4zj, Proxy:** Ein HTTP-Proxy nimmt nur TCP. Über QUIC sähe das Ziel die eigene Adresse, die der Proxy verbergen soll. Gilt für ein Ziel ein
  Proxy, wählt der Knoten es darum nicht über QUIC.
- **QU4zk, von welchem Port:** Ein Knoten kann nicht immer von dem Port wählen, an dem er lauscht: Wer nur an `127.0.0.1` gebunden ist, erreicht
  kein anderes Netz. Dann öffnet er je Familie einen eigenen. Das zählt für QU4.6: Hole Punching braucht den Port, den die Gegenseite sieht.
- **QU4zl, Port der DHT:** Bei `"port": null` nimmt sie zuerst die Nummer der QUIC-Adresse, nicht die von TCP. Nur so teilen sich beide den Port,
  wenn die Nummern verschieden sind.
- **QU4zm, zwei Adressen desselben Relays:** Wer ein Relay für TCP und für QUIC in `relay.use` einträgt, hatte bisher zwei Reservierungen, die sich
  gegenseitig ersetzten. Jetzt ist es eine, und beide Adressen laufen um die Wette. Das betraf auch zwei Adressen für TCP, etwa IPv4 und IPv6.
- **QU4zn, spätere Aufrufer:** Wartet jemand auf einen laufenden Aufbau, waren seine Hinweise bisher verloren, auch wenn nur sie zum Ziel führten.
  Jetzt kommen sie in den laufenden Wettlauf, höchstens die von 16 Aufrufern.
- **QU4zo, „behalten“ in der App:** Sie schrieb die Adresse einer Verbindung immer als TCP in die Einstellungen. Bei QUIC wäre das falsch
  gewesen, bei WebSocket war es das schon. Jetzt nennt sie den Transport; bei WebSocket schreibt sie keine Adresse, weil der Pfad fehlt.
  Dafür gibt es `transport` in `admin.peers`.
- **QU4zp, Warnung „nur QUIC“:** Sie kommt vom Befehl `alligator run`, für jede Engine gleich, nicht aus den Bibliotheken.
- **QU4zq, Schließen dauert in Go länger** (verbessert 2026-12-27): Ein Knoten mit offenen Verbindungen über QUIC brauchte zum Schließen immer
  1,5 s, über TCP 0,5 s. `quic-go` sagt nicht, ob die letzten Bytes angekommen sind, darum wartet es eine volle Sekunde (QU4z). Das fällt jetzt weg,
  wenn die Gegenseite schon fertig ist und vor dem eigenen `$goaway` eine Sekunde lang nichts hinausging: Dann hatte alles Frühere seine Sekunde schon,
  und auf das letzte `$goaway` wartet dort niemand mehr. Gemessen: ein Knoten mit einer ruhigen Verbindung 1,0 s vorher, 0,0 s jetzt. Ging kurz davor
  noch etwas hinaus, bleibt die Sekunde.
- **QU4zr, zwei Hänger ohne bewiesene Ursache:** Einmal war in `TestDHTDiscovery` nach 20 s nichts veröffentlicht, einmal kam die Startzeile von
  `alligator-node` in 6 s nicht. Beide Male liefen daneben große Bauten. Rund 1470 Läufe des Tests und 450 Starte brachten es nicht wieder. Eine
  mögliche Erklärung beim ersten: Geht beim Veröffentlichen die einzige Antwort verloren, versucht es der Knoten erst nach 1 min wieder. Der
  Test nennt beim nächsten Mal den Zustand der drei Knoten.

**Erledigt QU4.6** (2026-12-26, SPEC 0.168: 3.2, 4, 9.2, 12.1, 12.2, 12.4): Hole Punching über QUIC, dazu Prüfung der Erreichbarkeit,
Port-Weiterleitung und Netzwechsel (`go/quic_punch.go`, `go/quic_socket.go`, `rust/src/quic_punch.rs`). TypeScript bleibt bei TCP und antwortet auf
QUIC-Adressen mit `400`. Alte und neue Knoten verstehen sich: QUIC-Adressen gehen nur an Knoten mit dem neuen Bit im HELLO.

- **Haltepunkt, UDP gegen TCP je Art von Router** (`node interop/docker-nat.ts punch`, Router aus Linux mit `iptables`, 20 ms
  Verzögerung an jedem Knoten im öffentlichen Netz; Go zu Rust und Rust zu Go zusammengezählt):

  | Router | nur TCP | nur QUIC | beide an |
  |---|---|---|---|
  | behält den Port, verwirft Fremdes | 26 von 26 | 26 von 26 | 26 von 26, alle über QUIC |
  | behält den Port, weist Fremdes ab | **37 von 46** | 46 von 46 | 46 von 46, alle über QUIC |
  | ändert den Port, für alle Ziele gleich | **0 von 6** | 6 von 6 | 6 von 6, alle über QUIC |
  | ändert ihn nur bei A | **0 von 26** | 26 von 26 | 26 von 26, alle über QUIC |
  | ändert ihn nur bei B | **0 von 6** | 6 von 6 | 6 von 6, alle über QUIC |
  | je Ziel ein anderer Port (bei beiden, nur bei A, nur bei B) | 0 von 18 | 0 von 18 | 0 von 18, bleibt beim Relay |
  | IPv6 hinter einer Firewall | 6 von 6 | 6 von 6 | 6 von 6, alle über QUIC |
  | bei A kein UDP | 6 von 6 | – | 6 von 6, alle über TCP |

  Die direkte Verbindung steht je nach Fall nach 0,3 bis 1,1 s (Mediane; gemessen, während anderes auf dem Rechner lief).
  Die neun Fehlschläge über TCP beim Abweisen waren alle in der Richtung Rust zu Go; ohne Last daneben waren es 2 von 20.

  Über QUIC gelingt es also öfter, und wo beide gehen, gewinnt QUIC den Wettlauf. **Zur Einordnung:** Der Vorteil hinter Routern, die den Port ändern,
  liegt nicht an TCP selbst. Knoten in Go und Rust kennen bei TCP nur ihre öffentliche IP, nicht den Port, den der Router vergeben hat;
  über QUIC sagt ihn jede Verbindung vom Lausch-Port. TypeScript fragt bei TCP mit einer Probe-Verbindung danach (12.4). In Go und Rust ginge
  das auch, ist aber nicht gebaut und nicht geprüft. Hinter Routern, die je Ziel einen anderen Port vergeben, hilft keins von beiden. In echten Netzen
  fand eine große Messung von libp2p (4,4 Millionen Versuche, arXiv 2604.12484) für TCP und QUIC gleich viel Erfolg, rund 70 %. Mit echten Routern haben
  wir nicht gemessen.
- **Netzwechsel bei offener Verbindung:** Der wählende Knoten ist 3 s ohne Netz und hat danach eine andere Adresse. Über QUIC antwortet die
  Gegenseite 5 ms, nachdem das Netz wieder da ist, dieselbe Verbindung läuft weiter, auch die zum Relay samt Reservierung. Über TCP dauert es 55 s: Der
  Knoten liest seine Adressen nur alle 30 s und handelt erst, wenn der Wechsel beim nächsten Lesen noch gilt (12.1).
- **Der Router ändert den Port** (er vergisst die Zuordnung nach 1 s ohne Paket): Der nächste Aufruf kommt nach 2 bis 9 ms durch, bei einem
  lauschenden Knoten in Go achtmal nacheinander, in Rust viermal (QU4zt).
- **Geprüft:** alle 160 Szenarien von `interop/docker-nat.ts` (neu in `interop/nat-punch.ts`: zehn Arten von Routern, Netzwechsel, UPnP, Erreichbarkeit
  über QUIC), die Einladungen hinter NAT, `interop/run.ts`, alle Tests in Go, Rust und TypeScript, die von Go auch mit `-race`. Zwei Szenarien waren im
  ersten Lauf rot und sind es allein nicht mehr: „LAN mit mDNS“ verträgt nichts neben sich, und das neue mit UPnP wartete nicht auf den Test-Router.
- **Alter Test, der manchmal scheiterte** (behoben 2026-12-26): `TestDHTAsksStartContactsAgain` fiel unter Linux mit `-race` immer wieder durch, vor
  diesem Schritt genauso (45 von 200, danach 35 von 200): Eine späte Nachricht von A machte A wieder bekannt, nachdem der Test A vergessen ließ. Er
  vergisst A jetzt, bis es dabei bleibt, in allen drei Sprachen. Danach 100 von 100 grün, vorher am selben Tag 95.
- **Anders als in QU4i geplant:** Das Bit im HELLO ist Bit 6, denn Bit 4 gehört seit 0.156 `node.key.sync`. Und es wählt nur eine Seite: Würden beide
  wählen, entstünden zwei Verbindungen, und bei QUIC gibt es kein gleichzeitiges Öffnen wie bei TCP. Die andere öffnet nur ihren Router.
- **QU4zs, Wechsel zwischen öffentlich und privat:** `s2n-quic` lässt eine neue Adresse nur zu, wenn sie dieselbe Reichweite hat wie die alte
  (RFC 9000 21.5.6). Lauscht der Knoten in Rust, übersteht eine Verbindung also den Wechsel vom Mobilfunk ins WLAN neben dem Knoten nicht.
  Abschalten lässt sich das nicht, die Einstellung ist in der Bibliothek nicht öffentlich. Der Knoten verbindet sich dann neu, wie über TCP
  (Szenario „abgelehnt“). Gefunden, weil die Adressen der Testwelt (`203.0.113.x`, für Dokumentation reserviert) dort gar keine Reichweite haben; die
  Szenarien zum Wechsel benutzen darum `192.88.99.x`, ein Netz, das niemandem mehr gehört.
- **QU4zt, höchstens fünf Adressen:** Eine Verbindung zu einem Knoten in Rust kann in ihrem ganzen Leben fünf verschiedene Adressen haben
  (`MAX_ALLOWED_PATHS` in `s2n-quic`, alte werden nicht vergessen). Nach dem vierten Wechsel antwortet der Knoten auf eine weitere neue
  Adresse nicht mehr. Der Wählende merkt es nach 60 s und verbindet sich neu; so lange warten Aufrufe. Nach einem Netzwechsel am eigenen
  Rechner geht es schneller, weil er dann mit `$ping` fragt. Go hat keine solche Grenze.
- **QU4zu, nach Hole Punching:** Ist die Gegenseite selbst hinter einem Router, übersteht die Verbindung einen Wechsel der öffentlichen Adresse nicht:
  Ihr Router kennt nur die alte. Der Vorteil gilt für Verbindungen zu öffentlich erreichbaren Knoten und zum Relay.
- **QU4zv, kein Netz ist kein Ende:** `quic-go` beendet eine Verbindung, sobald ein Paket nicht hinausgeht, etwa in den Sekunden ohne Netz. Eine
  kleine Hülle um den Socket schluckt diese Fehler. `s2n-quic` verwirft in dem Fall nur das Paket. Dort musste sich etwas anderes ändern: Der
  wählende Teil merkte sich die eigene Adresse und hätte nach dem Wechsel weiter von der alten gesendet.
- **QU4zw, `public` nur über TCP:** Ist ein Knoten nur über QUIC erreichbar, bleibt er `private` und behält sein Relay. Browser, TypeScript und Netze
  ohne UDP kämen sonst nicht hin. Die QUIC-Adresse steht trotzdem im Record, wer QUIC kann, wählt sie direkt (Szenario „nur der UDP-Port
  freigegeben“).
- **QU4zx, Rückwahl von einem frischen Port:** Vom Lausch-Port aus käme sie auch durch einen Router, der Fremde abweist, weil dort oft schon
  eine Verbindung offen ist. Der Knoten hielte sich für erreichbar und wäre es nicht.
- **QU4zy, Größe des HELLO:** Mit Bit 6 ist es bei Knoten mit QUIC immer ein Byte länger, auch ab Metadaten-Stufe 1. Zu sehen ist daran, dass der
  Knoten QUIC kann.
- **QU4zz, UPnP in Rust fragte nur einmal** (alt, **behoben 2026-12-27**): Ging die Suche nach dem Router verloren, versuchte es ein Knoten in Rust erst nach
  5 min wieder. Go und TypeScript fragen dreimal, einmal je Sekunde. Aufgefallen, weil der Test-Router beim Start des Knotens noch nicht bereit war.
  `igd-next` schickt eine Suche nur einmal; darum laufen in Rust jetzt bis zu drei Suchen nebeneinander, jede eine Sekunde nach der vorigen, zusammen weiter in der Frist von
  5 s. Die erste, die einen Router findet, beendet die anderen. Kommt gleich ein Fehler, etwa weil noch kein Netz da ist, versucht es der Knoten auch dann noch zweimal. In allen
  drei Sprachen gibt es jetzt einen Test, in dem die ersten beiden Suchen verloren gehen; in Go und TypeScript fehlte er. SPEC 12.2 bleibt, wie es ist.

**Erledigt QU4.7** (2026-12-26, SPEC 0.169: 3.2): Befehl, App, Anleitung und Lastmessung. Damit ist QU4 fertig. Alte und neue Knoten verstehen sich.

- **Befehl:** `alligator node …` und `invite accept` wählen jetzt über QUIC, mit demselben Wettlauf wie ein Knoten; bisher konnten es nur Knoten. Ein
  gestoppter Knoten nimmt eine Einladung über QUIC an, außer mit `"connect": {"quic": false}` oder Metadaten-Stufe 2. `node peers` zeigt am
  Ende jeder Zeile, worüber die Verbindung läuft (`über=quic`).
- **App:** wählt wie der Befehl. Die Liste der Peers nennt den Transport neben der Adresse. Lauscht ein Knoten nur über QUIC, sagt die Karte zur
  Erreichbarkeit, wen das ausschließt. Ein selbst gestarteter Knoten zeigt auch seine QUIC-Adressen.
- **Anleitung** „QUIC neben TCP“ in allen fünf Sprachen der Webseite, als Textseite `docs/{de,en}/quic.md`; jeder Schritt mit dem Befehl
  durchgespielt.
- **Lastmessung** (2026-12-26, ohne andere Bauten auf dem Rechner, je drei Läufe von 4 s, der mittlere zählt). Beide Seiten in derselben Sprache.

  Ohne Verzögerung, beide Knoten auf demselben Rechner (`node interop/load.ts`, unter Linux `node interop/load-docker.ts load`), **TCP / QUIC**:

  | Messung | Go, Windows | Rust, Windows | Go, Linux | Rust, Linux |
  |---|---|---|---|---|
  | ein Aufruf nach dem anderen, je Sekunde | 16 035 / 6 249 | 12 295 / 6 767 | 9 536 / 3 848 | 10 011 / 4 727 |
  | 64 zugleich, je Sekunde | 145 043 / 39 904 | 118 693 / 47 474 | 96 380 / 30 958 | 129 405 / 30 486 |
  | 64 zugleich von je 4 Peers, je Sekunde | 235 343 / 65 121 | 326 423 / 95 848 | 150 550 / 54 179 | 327 877 / 82 699 |
  | ein Stream, MB/s | 347 / 106 | 585 / 135 | 549 / 313 | 678 / 456 |
  | neue Verbindung `pq`, Median in ms | 3,1 / 3,3 | 3,2 / 3,8 | 2,7 / 3,8 | 1,8 / 2,7 |
  | Speicher je offener Verbindung `pq`, KiB | 128 / 210 | 34 / 74 | 77 / 141 | 45 / 82 |

  Mit 20 ms hin und zurück und Verlust in jeder Richtung (`node interop/load-docker.ts net`, Linux), **TCP / QUIC**, Zeiten in ms als Median und p99:

  | Verlust | Messung | Go | Rust |
  |---|---|---|---|
  | 0 % | ein Aufruf nach dem anderen | 21, 22 / 21, 23 | 21, 22 / 21, 22 |
  | | 200 Aufrufe je Sekunde | 21, 21 / 21, 22 | 21, 21 / 21, 22 |
  | | 64 zugleich | 21, 23 / 20, 22 | 21, 23 / 20, 23 |
  | | ein Stream, Mbit/s | 341 / 305 | 344 / 287 |
  | | neue Verbindung `pq` | 108, 113 / 110, 115 | 105, 109 / 108, 113 |
  | 1 % | ein Aufruf nach dem anderen | 21, 246 / 21, 69 | 21, 248 / 21, 90 |
  | | 200 Aufrufe je Sekunde | 21, 52 / 21, 45 | 21, 50 / 21, 46 |
  | | 64 zugleich | 22, 61 / 22, 45 | 21, 62 / 20, 41 |
  | | ein Stream, Mbit/s | 6 / 9 | 7 / 117 |
  | | neue Verbindung `pq` | 107, 1152 / 110, 273 | 106, 1136 / 107, 1108 |
  | 5 % | ein Aufruf nach dem anderen | 21, 352 / 21, 70 | 21, 293 / 21, 184 |
  | | 200 Aufrufe je Sekunde | 31, 96 / 21, 50 | 31, 277 / 21, 49 |
  | | 64 zugleich | 41, 280 / 41, 96 | 22, 82 / 21, 46 |
  | | ein Stream, Mbit/s | 2 / 4 | 2 / 37 |
  | | neue Verbindung `pq` | 167, 1415 / 136, 583 | 137, 1175 / 132, 1108 |

  Bei neuen Verbindungen sind es nur etwa 38 je Lauf; das p99 ist dort die langsamste. Beim Stream macht den Unterschied zwischen Go und Rust
  die Steuerung: BBR in Rust, NewReno in Go. Mit den Werten aus QU5 sind diese nicht direkt vergleichbar, denn dort liefen andere Programme daneben.
- **Noch einmal gemessen mit SPEC 0.174** (2026-12-26, nach den Korrekturen der Prüfungen, sonst wie oben), **TCP / QUIC**:

  | Messung | Go, Windows | Rust, Windows | Go, Linux | Rust, Linux |
  |---|---|---|---|---|
  | ein Aufruf nach dem anderen, je Sekunde | 14 981 / 5 766 | 13 319 / 8 242 | 8 625 / 3 963 | 9 894 / 4 815 |
  | 64 zugleich, je Sekunde | 128 360 / 40 865 | 140 927 / 49 192 | 80 434 / 30 760 | 134 142 / 31 318 |
  | 64 zugleich von je 4 Peers, je Sekunde | 204 849 / 63 339 | 295 651 / 97 667 | 129 143 / 57 766 | 337 033 / 88 685 |
  | ein Stream, MB/s | 373 / 98 | 653 / 142 | 505 / 305 | 684 / 446 |
  | neue Verbindung `pq`, Median in ms | 4,0 / 3,7 | 3,2 / 3,4 | 3,2 / 4,2 | 2,0 / 2,7 |
  | Speicher je offener Verbindung `pq`, KiB | 118 / 189 | 34 / 74 | 71 / 132 | 50 / 82 |

  Mit Verzögerung und Verlust sind die Werte wie oben. Überlast und hundert Knoten (`interop/load-nodes.ts`) bestehen unter Windows und Linux.
  Go war über TCP langsamer geworden, behoben 2026-12-27 (TE im Archiv).
- **QU4zg beantwortet:** Bei 64 Aufrufen zugleich schafft ein Knoten ohne Verzögerung über TCP 2,5- bis 4,2-mal so viele Aufrufe wie über QUIC, bei einem nach
  dem anderen 1,8- bis 2,6-mal. Dazu tragen bei: ein Stream je Aufruf, zweimal
  Verschlüsseln und bei vielen zugleich das fehlende Bündeln. Die Anteile sind nicht getrennt gemessen. Sobald Laufzeit dazukommt, ist davon
  nichts mehr zu sehen (0 % Verlust oben).
- **Geprüft:** alle Tests in Rust, Go und TypeScript, `interop/run.ts`, die Abnahme der App in beiden Profilen (80 Schritte) und die der Einladungen,
  Webseite und Textseiten. Neu sind `cli/tests/node_quic.rs` (Knoten nur mit QUIC, Einladung ohne laufenden Knoten) und in der App ein Test, dass
  der Knoten ihr Ende sofort erfährt.
- **QU4zza, die App verabschiedet sich:** Endet sie, schloss bisher das Betriebssystem ihre Verbindungen. Über QUIC erfährt der Knoten davon
  nichts und zählte die App noch bis zu einer Minute mit. Jetzt schließt sie beim Beenden alle selbst und wartet höchstens 3 s.
- **QU4zzb, kleiner Puffer unter Linux:** Üblich sind dort 208 KiB Empfangspuffer für UDP, mehr bekommt ein Programm ohne Rechte des Systems nicht.
  `quic-go` schrieb das beim Start mit einem Link in die Ausgabe des Programms (QU4zzh), `s2n-quic` nichts. Seit 2026-12-27 schreiben die Bibliotheken
  beide nichts, und `alligator run` sagt es für jede Engine gleich, wie bei QU4zp: wie viel Platz der Port bekommt, dass der Knoten trotzdem
  läuft, und die Einstellung `net.core.rmem_max`. Der Befehl probiert es an einem eigenen Socket (`small_quic_buffer` in Rust), denn in einem
  Container ist die Einstellung nicht lesbar. Wer `QUIC_GO_DISABLE_RECEIVE_BUFFER_WARNING` selbst setzt, behält seinen Wert. Die Messungen laufen
  mit dem kleinen Puffer. Ob ein größerer den Durchsatz ändert, ist nicht gemessen: Der Wert gilt für den ganzen Rechner.
- **QU4zzc, die App hat keinen Schalter für `connect.quic`:** Er steht nur in node.json, wie die anderen in `connect`. Ebenso beachtet
  `alligator node … --as <node.json>` ihn nicht. Beides nur auf Wunsch.
- **QU4zzd, zwei alte Go-Tests vertrugen keine Last** (behoben 2026-12-26): `TestHolePunchGivesADirectConnection` stieß an die Grenze der Versuche je IP,
  bevor das Relay bereit war, und bei `TestPoolDialOnce` schloss die Gegenseite, bevor der Test die Verbindung holte. Danach liefen alle Tests der drei
  Sprachen unter Linux mit der Rechenzeit eines Prozessors für ein Fünftel oder Sechstel von ihnen; was dabei nur am Tempo hing, ist mit behoben.
- **QU4zze, zwei leere Kacheln** (alt, erledigt 2026-12-26): Auf Französisch, Italienisch und Spanisch fehlten der Webseite die Anleitungen `port-forwarding`
  und `network-key`. Es gibt sie jetzt in allen fünf Sprachen. Fehlt einer Sprache eine Anleitung, bricht der Build ab (`guideText`). Verweist eine
  Anleitung auf einen Abschnitt, den eine ältere Übersetzung der SPEC nicht hat, fällt nur dieser Verweis weg.
- **Vorlagen (2026-12-27):** `alligator new` trägt QUIC bei Rust und Go ein (VQ, Archiv).

**Mit der Durchsicht zusammengeführt** (2026-12-26, SPEC 0.174: 5.6, 6.5, 9.2, 12.2): Während QU4 entstand, bekamen TCP und WebSocket neue Regeln
(HS, IN, DS). Sie gelten jetzt auch über QUIC. Dieselben Fälle prüfen `go/quic_limits_test.go` und `rust/tests/quic_limits.rs`.

- **HS1, die Verbindung zählt erst mit der ersten Nachricht:** Der Initiator MUSS sie auf dem ersten Stream senden, bisher durfte es jeder sein. Sonst
  müsste der Responder auf alle Streams zugleich warten, und ein Aufruf liefe womöglich, bevor die Verbindung zählt. Wer gleich etwas
  aufruft, sendet dort davor einen leeren `PAD`: rund 20 Byte, keine Wartezeit. **Knoten der QUIC-Entwürfe 0.160 bis 0.169 und die ab 0.174 verstehen
  sich über QUIC darum nicht sicher**; keiner davon ist veröffentlicht oder in `master`. Über TCP und WebSocket ändert sich nichts.
- **HS2, der älteste Handshake macht Platz:** gilt auch für eine Verbindung über QUIC, sobald ihr QUIC-Handshake fertig ist.
- **IN2 bis IN4, was hinausgeht:** gezählt über alle Streams zusammen. Über 1 MiB wartet aber nur ein Aufruf, dessen eigener Stream noch etwas liegen
  hat, sonst hielte einer, den niemand liest, alle anderen an (QU4.4). Das ist je Aufruf höchstens eine Nachricht mehr. Verloren ist die Verbindung erst,
  wenn 30 s auf keinem Stream etwas vorangeht.
- **IN2 in der Bibliothek für Rust, behoben:** `s2n-quic` hält bis zu 4 MiB je Stream, bis der Peer sie bestätigt. Mit 12 Streams, die niemand las, nahm ein
  Knoten 59 MB an, mit den erlaubten 64 wären es rund 300 MB gewesen. Jetzt halten alle zusammen höchstens 16 MiB: Ist das erreicht, wartet ein
  Stream vor der nächsten Nachricht, bis seine bisherigen bestätigt sind. Bis zu drei volle Streams zugleich merken davon nichts. Bei `quic-go`
  begrenzt schon die Steuerung, was unbestätigt unterwegs ist (10 000 Pakete, rund 13 MB).
- **IN17, abgebrochene Aufrufe:** Über TCP geben sie ihren Platz sofort frei, weil der Aufgerufene den Abbruch vor dem nächsten `CALL` liest. Streams überholen
  einander, darum gibt hier erst die Antwort den Platz frei, oder 10 s.
- **DS, erreichbar von außen:** Ein Handshake über QUIC beweist nur eine Adresse für QUIC, einer über TCP oder WebSocket nur eine für TCP.
- **QU4zzf, das Fenster der ganzen Verbindung ist knapp:** Es ist 8 MB groß, das eines Streams 4 MB (9.2). Zwei Streams, die eine Anwendung mit eigenem
  QUIC-Stapel gar nicht liest, füllen es und halten dann alle anderen an. Das bleibt so: Die 8 MB sind der Speicher, den die Daten einer fremden Seite höchstens
  belegen (was ein Stream sonst kostet, steht in QU6a), und jede Grenze lässt sich mit genug ungelesenen Streams füllen. Unsere Knoten trifft es kaum: Ein Stream hat höchstens 16 Items ohne
  Credits, knapp 1 MB. Behoben ist der Anfang in Go (2026-12-27): Dort begannen beide Fenster mit 512 KB, also genügte ein Stream. Jetzt beginnt das der
  Verbindung mit dem Doppelten; in Rust sind es von Anfang an 8 MB.
- **QU4zzg, halb offene Verbindungen machen keinen Platz:** Solange der QUIC-Handshake läuft, sieht der Knoten die Verbindung nicht. Von denen gibt es höchstens
  64, ab 16 nur mit bewiesener Adresse (3.2). Sind sie voll, weist der Knoten neue ab, statt die älteste zu schließen. Das bleibt so (2026-12-27 noch
  einmal nachgesehen): `quic-go` und `s2n-quic` fragen den Knoten nur, ob eine neue herein darf; eine laufende beenden kann er bei beiden nicht. Nach 10 s
  sind solche Plätze wieder frei, und TCP ist nicht betroffen.
- **QU4zzi, Go nimmt auch QUIC Version 2 an:** Die SPEC nennt Version 1 (3.2), `quic-go` lässt von sich aus auch Version 2 (RFC 9369) herein. Unsere Knoten
  wählen immer Version 1. Version 2 hat nur andere Kennzahlen; Noise und die Rechte sind dieselben. Bleibt so (Entscheid des Nutzers 2026-12-27).
- **QU4zzj, `421` nach der einen Wiederholung (erledigt 2026-12-27, SPEC 0.179, 12.1):** Wählen zwei Knoten einander im selben Moment, über QUIC und TCP, entstehen kurz mehrere
  Verbindungen, und die überzähligen schließen. `nodeCall` wiederholte nach `421` genau einmal. Einmal auf GitHub sah der Aufrufer danach trotzdem `421`, vermutlich weil auch die zweite
  Verbindung gerade schloss. Jetzt wiederholt es mit Pausen, bis die Frist für den Aufbau vorbei ist, in allen drei Sprachen und im Befehl. Geprüft mit einem Knoten, der die ersten drei
  Verbindungen sofort wieder schließt, und einem, der alle schließt. **Befund dabei:** Wird schnell wiederholt, belegen die schließenden Verbindungen (bis 0,5 s) die 4 Plätze je Peer (9.2),
  und der Knoten wählt nicht mehr (`limit`). Darum beginnen die Pausen erst bei 0,25 s, und `limit` beendet das Wiederholen nicht. Der eigene zweite Versuch in `interop/dht-verify.ts` ist weg.

#### UDX noch einmal angesehen (Frage des Nutzers, 2026-12-25)

Nur nachgelesen, nicht gemessen. Seit der Tabelle in QU1 ist einiges dazugekommen:

| Sprache | Paket | Stand | Bewertung |
|---|---|---|---|
| Node.js | `udx-native` 1.22.3 (Apache-2.0) | 2026-12 | C-Bibliothek `libudx` als fertige Programme je System, 4,6 MB; das ist in QU.1 schon abgelehnt |
| Rust | `libudx` 1.8.3 (MIT oder Apache-2.0) | 2026-11, seit 2026-04 | reines Rust auf `tokio`, nach eigener Angabe verträglich mit der C-Fassung; BBR gegen Verlust |
| Rust | `udx` 0.3.2 (MIT oder Apache-2.0) | 2026-12 | zweite Übertragung, wenig benutzt |
| Go | `github.com/stephanfeb/go-udx` 0.3.0 (Apache-2.0) | 2026-10 | nennt nur Verträglichkeit mit `dart-udx`, nicht mit `libudx`; von 2 Modulen benutzt |

- **VM16, Rest: Wiederholen nach `502` (erledigt 2026-12-27, SPEC 0.181, 12.1):** `nodeCall` wiederholt einen Aufruf, dessen Verbindung abgebrochen ist, genau einmal und nur, wenn
  die Methode `"idempotent": true` hat. **Entscheidungen:** (1) Keine neue Option, es zählt die Beschreibung; aufgerufen wird `$describe` erst nach einem Abbruch, über die neue Verbindung, denn sie bei
  jeder Verbindung im Voraus zu holen, kostet immer etwas. Eine nicht gefahrlose Methode bekommt ihr `502` darum erst nach dem neuen Aufbau. (2) Ohne eine einzige Antwort auf der alten Verbindung
  wiederholt er nicht: Ein nicht zugelassener Aufrufer wartete sonst zweimal `admissionS`. (3) Der Befehl `node call` wiederholt nach `502` nicht, er nennt gleich die Gründe (11).
- **4f.8, Befund 11: Relay gegen das lokale Netz (erledigt 2026-12-27, SPEC 0.182, 12.1):** Kannte ein Knoten mit mDNS noch keine direkte Adresse, begann der Weg über das Relay sofort, und eine
  Antwort aus dem LAN wartete dann bis zu 250 ms hinter ihm. Jetzt wartet das Relay in diesem Fall 100 ms, und ein direkter Versuch wartet nie auf einen über ein Relay. **Preis:** Wer mDNS
  eingeschaltet hat und nicht im selben LAN ist, verbindet sich über ein Relay 100 ms später. In den 10 min nach einer Suche, die ohne Antwort zu Ende ging, entfällt das, denn dann fragt der Knoten nicht.
- **WSB21: HTTP-Anfragen über den Proxy (erledigt 2026-12-27, SPEC 0.183, 3.1):** Anfragen an pkarr-Relays und nach Updates der App gehen über denselben Proxy wie die Verbindungen. **Befunde:** (1) Nur
  Go las schon die Umgebung, weil `net/http` es von selbst tut, aber nicht `proxy` aus `node.json`: Auch mit `false` ging die Anfrage über den Proxy der Umgebung. (2) `fetch` in Node.js kennt keinen Proxy ohne
  ein weiteres Paket; TS fragt darum mit `node:http` und `node:https` (`js/src/http.ts`). (3) `GET` hatte in TS keine eigene Frist, jetzt 10 s wie `PUT`.
- **VM23: Manifeste je Knoten merken (erledigt 2026-12-27, SPEC 0.184, 7, 9.2, 12.1):** Der Zwischenspeicher gehört jetzt dem Knoten statt der einzelnen Verbindung. **Entscheidungen:** (1) Schlüssel bleiben Peer-ID
  und Hash, damit niemand mit einem fremden Hash etwas über andere Verbindungen erfährt. (2) Dazu eine Grenze in Bytes: Ein Manifest darf bis 8 MB groß sein, und ein Peer könnte bei jedem Verbinden ein anderes nennen.
  (3) Jede Verbindung behält ihr Manifest selbst, auch wenn es im Speicher verdrängt wird. (4) Das Wiederholen nach `502` (VM16) nahm die Antwort auf `$manifest` als Zeichen der Zulassung. Ist das Manifest bekannt,
  fehlt sie; dann entscheidet, wie lange die Verbindung offen war (unter 5 s oder über 60 s). Immer zu wiederholen ließe einen Aufrufer mit abgelaufenem Token zweimal auf die Frist zur Zulassung warten.
- **4f.9, Befund 5: Blockade am Relay (erledigt 2026-12-27, SPEC 0.185, 9.2):** Ein Versuch über ein Relay hält einen Platz unter `limits.dials` und wartet auf die Verbindung zum Relay. Wählte die Anwendung dieses Relay
  gerade selbst, wartete deren Versuch auf einen Platz, und beide endeten nach 15 s. Jetzt braucht eine Verbindung zum Relay keinen Platz mehr, sobald ein solcher Versuch auf sie wartet. **Befund dabei:** Dasselbe konnte nach einem
  Netzwechsel passieren, wenn der Manager ein dauerhaftes Relay erneuert und zugleich mehr als `dials` Peers über dieses Relay; auch das ist damit behoben.
- **Tests mit engen Zeiten (erledigt 2026-12-27, nur Tests in TypeScript):** Wartet ein Test auf etwas, endet er, sobald es da ist; die Frist dafür ist jetzt überall 30 s statt 3 bis 10 s und kostet nichts, wenn alles stimmt. Wo es um Aufwand
  geht (Schemas, Tokens, Längenfelder), zählt die Rechenzeit des Prozesses und nicht die Uhr. „Ohne die Pause von 1 s“ nach einem Netzwechsel prüft der Test an der Pause selbst. Geprüft mit der ganzen Suite neben 40 Prozessen, die
  nur rechnen, auf 20 Kernen.
- **Dafür:** Es verschlüsselt nicht selbst. Noise bliebe die einzige Schicht, wie bei TCP, ohne TLS und Zertifikat.
- **Dagegen:** Es ist kein Standard, der Browser kann es nicht, und keine Fassung für Go verspricht, die von Node.js und Rust
  zu verstehen. Die Pakete für Go und Rust sind jung und kaum verbreitet.
- **Stand nach dem Lesen:** verworfen. Der Nutzer wollte es danach doch ausprobieren (nächster Abschnitt).

#### UDX: Versuch (Auftrag des Nutzers, 2026-12-25)

Nur ein Versuch neben dem für QUIC, in `interop/quic-spike/`. Erlaubt waren dafür `libudx` 1.8.3 (Rust), `udx-native` 1.22.3
(Node.js) und `go-udx` 0.3.0 (Go) samt Abhängigkeiten, nicht in Bibliothek, Befehl oder App. Ausgang: **verworfen** (Entscheidung unten).

**Vor dem Messen festgelegt.** Empfohlen wird der Einbau nur, wenn alle vier Punkte zutreffen:

1. **Alle Sprachen:** Rust und Node.js verstehen sich in beide Richtungen, `classic` und `pq`, auch bei 5 % Verlust ohne
   Hänger. Für Go gibt es eine Fassung desselben Protokolls, oder eine eigene bleibt unter etwa 2000 Zeilen ohne Tests.
2. **Gewinn:** Bei 1 % Verlust und mehreren Aufrufen zugleich sind Median oder p95 mindestens ein Viertel kürzer als über
   TCP, in Rust und in Node.js. Ohne Verlust erreicht der Durchsatz bei 20 ms mindestens drei Viertel von TCP.
3. **Fremde Pakete:** Wer die Verbindung nicht mitliest, kann sie weder abbrechen noch den Speicher füllen. Wer mitliest,
   kann nicht mehr als bei TCP.
4. **Node.js:** läuft unter Windows, macOS und Linux, auch unter Alpine. Fehlt das Programm für ein System, nimmt der Knoten
   ohne Fehler TCP.

#### UDX: Ergebnis und Empfehlung (2026-12-25)

**Entscheidung des Nutzers (2026-12-25): UDX ist verworfen** und kommt in keine Sprache. Der zweite Transport ist QUIC (Schritte
oben). Das Programm dazu ist seit dem 2026-12-27 nicht mehr im Repository (Entscheidung des Nutzers): UDX kommt nicht mehr, und
seine Go-Fassung brachte veraltete Pakete mit bekannten Schwachstellen mit. Zuletzt steht es im Commit `e5ea0230`. Die Messwerte unten bleiben.

**Empfehlung: nicht einbauen.** Keine der vier Bedingungen ist ganz erfüllt:

| Vorher festgelegt | Ergebnis |
|---|---|
| 1. Alle Sprachen | **nein.** Rust und Node.js verstehen sich in beide Richtungen, auch bei 5 % Verlust. Einzelne Aufrufe warten dabei aber 1 bis 5 s, einmal 11 s. `go-udx` spricht ein anderes Protokoll, eine eigene Fassung läge weit über 2000 Zeilen |
| 2. Gewinn | **nur in Rust.** Bei 1 % Verlust und 64 Aufrufen zugleich ist der Median in beiden Sprachen 55 bis 80 % kürzer als über TCP. Der Durchsatz ohne Verlust reicht nur in Rust mit allem in einem Stream, in Node.js nicht |
| 3. Fremde Pakete | **nein.** Wer die Nummer eines Streams trifft, bricht ihn von jeder Adresse aus ab und füllt in Node.js den Speicher |
| 4. Node.js | **nein.** Für Alpine gibt es kein fertiges Programm |

**Der Gewinn kommt nicht von UDX, sondern von BBR**, der Art, das Tempo zu bestimmen. QUIC mit BBR erreicht bei Verlust
dasselbe, ohne die Wartezeiten (siehe Messwerte und QU4t).

**So war es gebaut** (`node interop/quic-spike/run.ts udx [check|loss|speed]`): Rust und Node.js über TCP, UDX und in Rust auch
QUIC, in demselben Container ohne Netz. Die Pakete sind vorher gelesen: `libudx` hat kein `build.rs` und verbietet `unsafe`,
keines der zwölf npm-Pakete startet beim Installieren etwas. Der Handshake läuft auf dem ersten Stream wie über TCP. Die
Schlüssel je Stream sind die Funktionen aus QU4.2, unverändert; in Node.js braucht es dafür etwa zehn Zeilen.

UDX kennt keine Verbindungen und kein „Annehmen“: Jeder Stream braucht auf beiden Seiten eine Nummer (32 Bit), die beide vor
dem ersten Paket kennen. Ein eigenes Paket neben UDX fragt darum nach der Nummer des ersten Streams. Gemessen sind zwei Bauarten:

- **ein Stream je Aufruf:** Die annehmende Seite hält 256 Streams mit fortlaufenden Nummern bereit. Für die Schlüssel zählt
  die laufende Nummer in der Verbindung, nicht die von UDX.
- **alles in einem Stream:** alle Aufrufe in einer Noise-Sitzung, genau wie über TCP.

**1. Verstehen sich die drei?**

| von → zu | Rust `libudx` | Node.js `udx-native` | Go `go-udx` |
|---|---|---|---|
| Rust | ja | ja | nein |
| Node.js | ja | ja | nein |
| Go | nein | nein | ja |

„Ja“ heißt zwischen Rust und Node.js: 1 MB hin und zurück, ohne Verlust und mit 5 %, dazu Aufrufe mit Noise in `classic` und
`pq`. Go ist nur mit rohen Bytes und ohne Verlust geprüft. `go-udx` ist ein
**anderes Protokoll mit demselben Namen**: eigener Paketkopf mit Verbindungs-IDs und Frames nach dem Vorbild von QUIC, gedacht
für `dart-udx`. Beide Seiten verwerfen die Pakete der anderen still. Anpassen lässt sich das nicht. Eine eigene Fassung für Go
wäre ein Nachbau ohne Spezifikation (maßgeblich ist der C-Quelltext): `libudx` hat in Rust etwa 4000 Zeilen ohne Tests, in C
etwa 3500. Weglassen ließe sich wenig (Weiterleiten, Fragen nach Netzwerkkarten); der größte Teil sind Wiederholung, Tempo und
Bestätigungen.

**2. Was der offene Kopf zeigt und zulässt**

Wer mitliest, sieht in jedem Paket die Nummer des Streams, Zähler, Bestätigungen, Fenster, Anfang und Ende. Mit einem Stream je
Aufruf sieht er also jeden einzelnen Aufruf mit Größe und Dauer; über TCP sind alle vermischt, über QUIC ist all das
verschlüsselt. Den Inhalt schützt Noise in jedem Fall.

Ein **Fremder, der nichts mitliest**, sendet gefälschte Pakete von einer anderen Adresse. Beide Fassungen prüfen den Absender
nicht (auch im Quelltext nachgesehen):

| Gefälschte Pakete | Rust | Node.js |
|---|---|---|
| Ende (`DESTROY`), richtige Nummer | Verbindung bricht ab | Verbindung bricht ab |
| Ende, falsche Nummern | läuft weiter | läuft weiter |
| 120 MB Daten weit voraus, richtige Nummer | läuft weiter, 20–24 MB mehr Speicher | läuft weiter, 100 MB mehr Speicher |

Im Versuch kannte der Fremde die Nummer. In Wirklichkeit muss er sie raten. Gerechnet, nicht gemessen: Mit einer Million Paketen
je Sekunde sind alle 32 Bit in 72 Minuten durch. Hält ein Knoten 256 Streams bereit, trifft er spätestens nach 17 s einen davon.
Das gilt für ganz zufällige Nummern. Der Versuch selbst wählt auf der annehmenden Seite nur 12 Bit zufällig, da reichen für den
ersten Stream 4096 Versuche; ein Einbau müsste das ändern.
Noise verhindert das nicht, denn der Kopf ist nicht geschützt. Bei TCP müsste er dazu Adresse und Port der Gegenseite
fälschen und den Zähler treffen. Wer mitliest, kann beides abbrechen, TCP und UDX.

**3. Messwerte**

Aufbau und Lesart wie beim QUIC-Versuch (`pq`, je drei Läufe, Median, 20 ms Laufzeit hin und zurück). Zwei Durchgänge, „a–b“
sind beide. **Daneben liefen andere Programme, im zweiten auch ein Rust-Bau.** „QUIC mit BBR“ kam erst im zweiten
dazu. Zeiten in ms, Daten in Mbit/s.

Rust:

| Verlust | Messung | TCP | QUIC | QUIC mit BBR | UDX, Stream je Aufruf | UDX, ein Stream |
|---|---|---|---|---|---|---|
| 0 % | immer 64 zugleich, Median / p99 | 20–21 / 41–43 | 20–21 / 44–56 | 20 / 25 | 20 / 22 | 20 / 41–43 |
| | 200 Aufrufe je Sekunde, Median / p95 / p99 | 21 / 32–42 / 48–62 | 22 / 34–38 / 53–71 | 22 / 44 / 73 | 22 / 35–40 / 51–52 | 22 / 38–41 / 57–68 |
| | Daten, 1 Stream / 8 Streams | 823–831 / 808–842 | 261–344 / 227–334 | 345 / 1274 | 591–875 / 144–1277 | 922–1199 / 1041–1201 |
| 1 % | immer 64 zugleich, Median / p99 | 90–99 / 222–229 | 82–83 / 228–241 | **21 / 68** | **21** / 1021–1022 | 41–42 / 103–117 |
| | 200 Aufrufe je Sekunde, Median / p95 / p99 | 23–24 / 59–64 / 85–115 | 23 / 51–72 / 94–124 | 23 / 58 / 107 | 23 / 43–51 / 1023–1028 | 23 / 59–61 / 76–111 |
| | ein Aufruf nach dem anderen, Median / p99 | 20 / 248–249 | 21 / 88–89 | 21 / 62 | 21 / 1021–1023 | 20 / 64 |
| | Daten, 1 Stream / 8 Streams | 6 / 5–7 | 7 / 6–7 | 116 / 458 | 126–142 / 195–450 | 168–205 / 165–221 |
| 5 % | immer 64 zugleich, Median / p99 | 272–293 / 492–741 | 192 / 580–582 | **21 / 66** | **21** / 1035 | 62–64 / 178–1053 |
| | 200 Aufrufe je Sekunde, Median / p95 / p99 | 47 / 110–129 / 144–151 | 30–32 / 96–150 / 144–243 | 23 / 72 / 104 | 22–24 / 1027–1028 / 1065–1088 | 31–32 / 84–91 / 118–190 |
| | Daten, 1 Stream / 8 Streams | 2 / 2 | 3 / 3 | 92 / 481 | 115–130 / 298–414 | 180–202 / 122–139 |

Node.js:

| Verlust | Messung | TCP | UDX, Stream je Aufruf | UDX, ein Stream |
|---|---|---|---|---|
| 0 % | immer 64 zugleich, Median / p99 | 21 / 42–53 | 21 / 31–32 | 21 / 45–47 |
| | Daten, 1 Stream / 8 Streams | 724–734 / 665–789 | 493–520 / 222–364 | 118–363 / 170–324 |
| 1 % | immer 64 zugleich, Median / p99 | 96–111 / 226–234 | 21–22 / 1021–1022 | 33–37 / 86–87 |
| | 200 Aufrufe je Sekunde, Median / p95 / p99 | 26 / 52–63 / 77–91 | 24–26 / 76–120 / 1025–1034 | 26–27 / 55–143 / 87–189 |
| | ein Aufruf nach dem anderen, Median / p99 | 21 / 250–254 | 21 / 1023 | 21 / 59–65 |
| | Daten, 1 Stream / 8 Streams | 7 / 5–9 | 102–117 / 142–250 | 86–98 / 87–158 |
| 5 % | immer 64 zugleich, Median / p99 | 272–273 / 537–539 | 21 / 1034–1112 | 63–68 / 153–185 |
| | 200 Aufrufe je Sekunde, Median / p95 / p99 | 46–48 / 93–155 / 126–220 | 26–27 / 1028 / 1090–1094 | 32–33 / 82–83 / 114–120 |
| | Daten, 1 Stream / 8 Streams | 2 / 2 | 122–127 / 194–355 | 75–76 / 54–103 |

- **Warum eine Sekunde:** Ein neuer Stream kennt die Laufzeit noch nicht und wartet 1 s, bis er ein verlorenes Paket noch
  einmal sendet; kürzer als 1 s wird diese Wartezeit auch später nie. So steht es in beiden Fassungen. Mit einem Stream je Aufruf trifft das jeden Aufruf neu. QUIC misst die Laufzeit
  einmal für die ganze Verbindung.
- **Datagramme** neben UDX (eigene Pakete, denn `libudx` in Rust hat keine): p99 bei 1 und 5 % Verlust 12 bis 22 ms, über TCP
  44 bis 302 ms.

Ohne Laufzeit und Verlust, auf derselben Maschine (begrenzt durch den Prozessor):

| | TCP Rust | QUIC Rust | UDX Rust, je Aufruf | UDX Rust, ein Stream | TCP Node.js | UDX Node.js, je Aufruf | UDX Node.js, ein Stream |
|---|---|---|---|---|---|---|---|
| ein Aufruf (ms) | 0,06–0,15 | 0,10–0,11 | 0,20–0,24 | 0,09–0,17 | 0,12–0,13 | 0,21–0,37 | 0,09–0,23 |
| Aufrufe je Sekunde, 64 zugleich (Tausend) | 34–64 | 18–22 | 2 | 51–130 | 33–55 | 11–13 | 42–61 |
| Daten, 1 Stream (Gbit/s) | 4,4–5,0 | 1,6–2,2 | 2,2–2,4 | 0,7–2,4 | 0,9–1,1 | 0,2–0,8 | 0,2–0,7 |
| Aufbau `pq` (Bytes) | 5 630 | 23 900 | 18 000 | 5 660 | 5 630 | 19 250 | 5 850–5 930 |
| Aufbau `pq` bei 20 ms Laufzeit (ms) | 65 | 65–67 | 68–71 | 66 | 86–88 | 93–96 | 83–86 |
| Speicher je offener Verbindung (KB) | 208–417 | 523–725 | 4 341 | 412–415 | 96–112 | 3 564–3 693 | 184–272 |

**Bringt UDX in Node.js etwas, solange `node:quic` fehlt?** Bei Verlust ja: Mit allem in einem Stream sind 64 Aufrufe zugleich
im Median zwei Drittel kürzer, Daten laufen mit 90 statt 7 Mbit/s. Ohne Verlust erreicht der Durchsatz aber nur 16 bis 50 % von TCP.

**4. Preis in Node.js**

- **Fertiger C-Code:** 4,6 MB für Windows (x64, arm64), macOS (x64, arm64), Linux mit glibc (x64, arm64) und Android. Gelaufen
  ist im Versuch nur Linux x64.
- **Alpine:** `require` scheitert mit `ADDON_NOT_FOUND`. Beim Installieren merkt man nichts, und es wird auch nichts selbst
  gebaut. Von Hand braucht es CMake 4 und drei Quelltexte von GitHub.
- **Kein passendes Programm:** derselbe Fehler, schon beim Laden. Ein Knoten dürfte das Paket also erst bei Bedarf laden, müsste
  den Fehler abfangen und TCP nehmen. Das geht, ist aber nicht gebaut.

**Was bleibt**

- **Befund QU4t, Tempo bei Verlust:** Der große Unterschied kommt von BBR. TCP und `quinn` nehmen hier CUBIC, `quic-go` NewReno; alle werden bei jedem
  verlorenen Paket langsamer. `quinn` hat BBR als Schalter, nennt es selbst experimentell; `quic-go` 0.67 hat keines. Auch TCP
  könnte es, wenn das Betriebssystem es anbietet (hier nicht, also nicht gemessen). Vorsicht beim Lesen: Im Versuch gehen Pakete zufällig
  verloren, das ist der günstigste Fall für BBR. Wie es sich auf einer vollen Leitung neben anderen verhält, ist nicht gemessen.
  Vorschlag damals: QU4.3 beginnt mit CUBIC. Entschieden ist seit QU5 `s2n-quic` mit BBR.
  **Nachgemessen in QU5:** Auf einer vollen Leitung verdrängt das BBR von `quinn` TCP fast ganz, das von `s2n-quic` nicht.
- **Schlüssel je Stream (QU4.2):** passen unverändert auch hier. Bestätigt ist damit, dass sie nicht an QUIC hängen.
- **Wieder ansehen** lohnt sich erst, wenn es `libudx` auch für Go gibt, es den Absender prüft und `udx-native` ein Programm
  für Alpine mitbringt.

### QU2 Eigener UDP-Kanal für Spiele und Live-Daten (Idee, 2026-12-24, Ausweg zu QU3)

Fragen des Nutzers: ob man Alligator für Spiele nehmen kann und ob es etwas Besseres als QUIC ohne TLS gibt; danach „UDP-Kanal für
Spiele als Idee im Plan notieren“. Seit dem Entscheid zu QU3 (im Archiv) ist er nur noch der Ausweg, falls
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
| **QUIC** (Phase 7) | **Umgesetzt** (QU3, SPEC 5.7). Streams für alles, was ankommen muss, Datagramme (RFC 9221) für den neuesten Wert, beides über einen UDP-Port. Mit QU1 (b) nur einmal verschlüsselt, und im Browser geht dasselbe mit WebTransport. |
| TCP und dieser Kanal | Kann zusammen auch beides und käme ohne QUIC aus. Zwei Wege durch das NAT statt einem. |
| Eigenes zuverlässiges Protokoll über UDP | Nicht: Wiederholen, Reihenfolge und vor allem die Anpassung an volle Leitungen müssten in drei Sprachen neu entstehen und geprüft werden. Genau das ist QUIC schon. |

Programme sehen davon nur zwei Arten: Aufrufe und Streams wie heute, dazu Datagramme an einem Aufruf. Was darunter
läuft, entscheidet die Verbindung.

**Erweiterung: auch kleine Aufrufe** (Frage des Nutzers 2026-12-25 nach einem minimalen eigenen Protokoll über UDP; **bleibt eine
Idee**, nicht gebaut und auch nicht im Versuch zu QUIC und UDX gemessen):

- Aufrufe, deren Frage und Antwort je in ein Paket passen (rund 1200 Byte), könnten über denselben Kanal gehen, mit eigener
  Wiederholung. Alles Größere und jeder zuverlässige Stream bleibt auf der normalen Verbindung.
- Gewinn nur bei Paketverlust, weil TCP lange wartet, bis es wiederholt; ohne Verlust braucht jeder Aufruf überall einmal hin und zurück.
- Es ginge auch in Node.js, ohne QUIC, ohne C-Code und ohne fremde Pakete.
- Eine wiederholte Frage darf einen Aufruf nicht zweimal ausführen: Der Empfänger merkt sich die Nummern und schickt die alte
  Antwort noch einmal.

**Oder ganz über UDP** (Wunsch des Nutzers 2026-12-25: „wie QUIC“, aber klein und über `dgram`): Noise direkt über UDP ohne TCP davor,
ein Stream je Aufruf, nur fehlende Pakete wiederholen, eine einfache bekannte Tempo-Regelung, sonst TCP. Das wäre das eigene
zuverlässige Protokoll, das die Tabelle oben ablehnt. Der Versuch mit UDX ist fertig und UDX verworfen; der große Gewinn bei
Paketverlust kam von **BBR**, der Art, das Tempo zu bestimmen (QU4t). **Entscheid des Nutzers 2026-12-25:** ein eigenes Protokoll mit BBR
als Versuch in TypeScript bauen und messen, in `interop/`, ohne fremde Pakete (Abschnitt QU5). Dazu die Regeln von **KCP** (früh und oft
wiederholen) als weitere Einstellung im selben Protokoll, und zum Vergleich das Paket `kcpjs` 1.0.13 (MIT, eine Übertragung von `kcp-go`
nach JavaScript; vom Nutzer nur für den Versuch erlaubt). **Verworfen am 2026-12-26** (Ergebnis in QU5): Das eigene Protokoll wird nicht
eingebaut, es bleibt bei QUIC, und `kcpjs` wird nicht mehr gemessen.

Kurz gemessen in Node.js 24.19 unter Windows, über `127.0.0.1`, ohne Verschlüsselung und ohne Verlust, ein Durchgang; andere Bauten
können daneben gelaufen sein:

| | TCP | `dgram` |
|---|---|---|
| ein Aufruf nach dem anderen, Median / p99 | 41 / 164 µs | 43 / 168 µs |
| 64 Aufrufe zugleich, je Sekunde | 74 500 | 63 100 |
| Daten (Pakete zu 1200 Byte, Fenster 128 / 512) | 3,7 Gbit/s | 0,67 / 0,76 Gbit/s |

UDP allein ist in Node.js also nicht schneller, bei großen Daten bremst das einzelne Senden jedes Pakets. Ein Gewinn ist nur bei
Paketverlust und beim Verbinden zu erwarten (wohl zwei Umläufe bis zur ersten Antwort statt drei); beides ist nicht gemessen.

**Vor einer Entscheidung klären:**

- Reichen Datagramme in QUIC (RFC 9221)? Die gibt es mit Phase 7 ohnehin, dann aber mit TLS und nicht in jeder Sprache
  gleich gut. Die Schnittstelle für Programme so bauen, dass beides darunter passt.
- Messen: Verzögerung bei 1 % und 5 % Verlust über TCP, über QUIC-Datagramme und über den Kanal, im Docker-Netz.
- Metadaten: Größe und Takt der Pakete verraten mehr als bei TCP (5.3); auffüllen kostet Bandbreite.
- Ein eigenes Format mit Verschlüsselung gehört in die externe Prüfung (PUB1).

### OF Offene Punkte ohne eigenen Abschnitt (2026-12-22)

| Nr. | Punkt | Vorschlag |
|---|---|---|
| OF1 | **Behoben 2026-12-22**: Wackelige Tests unter voller Last: `ui/src-tauri/tests/admin.rs` `connect_call_describe` (Start des Knotens) und TS `message.test.ts` „backpressure: the transport is paused while nobody reads“; einzeln grün. **App-Test:** Kein Lastproblem, sondern ein fester Name: Unter Windows lauscht ein Knoten ohne `local` auf `\\.\pipe\alligator-<peer-id>`, und der Test startet mit festem Seed (`22…`). Läuft dieselbe Testdatei zur selben Zeit noch einmal (anderer Worktree, andere Sitzung – also gerade bei voller Last), hält der erste Prozess den Namen und `run_node` scheitert sofort mit „Zugriff verweigert (os error 5)“ (`admin.rs:91`, wie gemeldet). Reproduziert mit einer fremd belegten Pipe und mit zwei gleichzeitigen Läufen (je Runde einer rot). **TS-Test:** Der Test wartete Zeit ab (50 ms, seit WS.8 bis 2 s in 20-ms-Schritten, danach fest 100 ms), die Pause kommt aber aus `setImmediate`. Ein Timer zählt ab seinem Anlegen; die 63 gepufferten Schreibvorgänge laufen erst danach als Microtasks (je 64 KB kopieren). Startet der Test in der Check-Phase – der vorige endet über das `setImmediate` des Test-Transports, gemessen in etwa jedem fünften Lauf –, kommen seine Zustellungen erst in der nächsten Runde nach deren Timer-Phase; dauert der Rest der Phase unter Last länger als die Frist, feuert der Timer zuerst: „paused“. Die gemeldeten Fehlschläge (2781 ms bei WS.8, 2327 ms in `master` um 09:28, beide vor dem Zusammenführen von WS.8) kamen aus der 50-ms-Fassung; diese scheitert mit Test und Last auf einem gemeinsamen Kern 12/12, die Fassung mit 2-s-Schleife 0/12. **Interop WebSocket direkt** (`interop/websocket.ts`, gemeldet auf `1e75ed4`: 3 von 9 Kombinationen rot, während andere Sitzungen bauten, einzeln grün): Der Server lief mit 300 ms Ping- und 300 ms Totzeit und schloss also nach 600 ms Stille. Ein Knoten auf einem ausgelasteten Rechner steht länger still. Ein Frame-Mitschnitt (Rust-Server, Go-Client, 40 rechnende Threads auf 20 Kernen; 6 von 32 Runden rot, ganze Läufe 1 von 5) zeigt Handshake-Nachricht 1 und 2 nach etwa 100 ms, dann Stille, den Ping nach 300 ms und das Ende nach 600 ms. Der erste GC-Zyklus des Go-Clients (`GODEBUG=gctrace=1`: 0,8–1,4 s Wanduhrzeit) fiel genau in den Handshake; der Client meldet danach `connected`, aber Echo scheitert („1/0“). Kein Produktfehler: Der Server erklärt die Verbindung zu Recht für tot, mit den Zeiten der SPEC (je 30 s) tritt das nicht auf. „6/5“ ist ein Ping, der sich mit dem Close des Clients kreuzt: Nach dem eigenen Close sendet keine der drei Implementierungen noch etwas, auch kein Pong, und die Bedingung „Pongs ≥ Pings“ ließ das nicht zu. | **App:** Die Knoten der Tests in `admin.rs` bekommen unter Windows eine Pipe je Testprozess (`local`, Name mit Prozess-ID); 20 Runden mit je zwei gleichzeitigen Läufen unter CPU-Last 40/40 grün. **TS:** Der Test wartet in Runden der Event-Loop (`setImmediate`, höchstens 100) statt in Millisekunden, für die Pause wie für die Daten; mit Last auf einem Kern 20/20, ganze Suite 283/283. Offen als Hinweis: Auch andere Tests mit festem Seed und Standard-Pipe (TS, Go, Rust, `cli/`) können sich zwischen gleichzeitig laufenden Worktrees stören; Tests sollten `local` abschalten oder einen eigenen Namen setzen. **Interop:** Ping- und Totzeit des Servers je 1,5 s (3 s Stille erlaubt), ruhiger Abschnitt 3,5 s: Die Verbindung übersteht ihn nur, wenn der Server die Pongs zählt (Gegenprobe: ein Proxy, der die Pongs verwirft, lässt den Test bei allen drei Servern scheitern). Verlangt werden Pongs des Clients, unbeantwortet bleiben darf höchstens der letzte Ping. Der direkte Teil dauert 9 × 2 s länger. Abwechselnd unter derselben Last (dazu Builds anderer Sitzungen, zuletzt 0,9 GB RAM frei): alt 3 von 24 Runden rot, neu 1 von 24 (Stillstand von 3,8 s). Getrennte Zeiten (Ping 300 ms, Totzeit 5 s) gehen nicht: Alle drei Implementierungen prüfen nach einem Ping erst nach der Totzeit wieder, der nächste Ping kommt also erst dann; das betrifft nur den Test-Hook, die SPEC kennt nur gleiche Zeiten. Offen als Hinweis: Unter extremer Last (ein Knoten 10 s ohne Antwort auf den Upgrade, Aufbau bis 33 s) scheitern auch die Relay-Fälle (`CLOSE_MAX_MS`) und die Dials selbst; dagegen hilft keine feste Frist. |
| OF2 | **Fehlermeldungen beim Verbinden** in der App (Toasts) zeigen Teile von Adressen bzw. IDs, auch wenn die IDs ausgeblendet sind. | **Erledigt 2026-12-28**: Mit „IDs verdecken“ stehen auch in den eingeblendeten Meldungen, in ihrer Liste unter der Glocke und in den Fehlern der Ansichten Punkte statt der IDs, auch in schon gezeigten. **Befund**: War ein Ticket das Ziel, stand es bei „nicht erreichbar“ ganz in der Meldung und im Protokoll der App, auch ohne diese Einstellung. Tickets, Einladungen und Tokens stehen in Meldungen jetzt nur noch als `alg1…`, `ali1…`, `alt1…`. IP-Adressen und Pfade bleiben lesbar: Ohne sie hilft die Meldung nicht. |
| OF3 | **Rechte in der App zu technisch**: Roots, Tokens, Bereiche und Gruppen stehen gleichrangig. | Hauptansicht „Geräte, Gruppen, Einladungen“ (ein Recht gehört immer einem Gerät, Peer-ID; die Wahl „Person oder Knoten“ ist seit 2026-12-22 auf Wunsch des Nutzers entfernt, „Person“ nur bei „Jemanden einladen“), je Gerät seine Gruppen (ändern mit GR1; Einzelrechte je Gerät sind verworfen, siehe dort); Roots, Tokens und Bereiche unter „Erweitert“. **Erledigt 2026-12-30** (nur die App, keine Änderung zwischen Knoten): In Zugang stehen vorne „Geräte“, „Einladungen“ und „Gruppen“, unten unter „Erweitert“ Hauptschlüssel, Netzschlüssel, „Berechtigung prüfen“ und Partner. Jedes Gerät steht einmal da, darunter jedes seiner Rechte mit Gruppen, Herkunft (welche Einladung, oder von dieser App unterschrieben), Ende und den Knöpfen „Gruppen ändern“, „Erneuern“, „Entziehen“. Einladungen: zuerst nur die offenen, die anderen auf Wunsch. **Festlegung: Die einfache Ansicht versteckt nichts, was Zugang gibt.** Rechte ohne Gruppe stehen als Text beim Gerät. Gibt ein Knoten keine Auskunft, steht „nicht vollständig“ über der Liste. Und wo jemand Zugang geben kann, den die App nicht sieht, sagt das eine Zeile: Partner mit einer Vollmacht, und Knoten, die einem Hauptschlüssel vertrauen, den die App nicht kennt. Ein Knoten in der Ferne nennt seine Hauptschlüssel nicht (`admin.roots.info` gibt `403`); auch das steht da. **Befunde**: (1) Dasselbe Gerät stand an bis zu drei Stellen. Wer ihm an einer das Recht entzog, sah nicht, dass es an einer anderen noch eines hat. Der Dialog nennt jetzt, wie viele bleiben, und „Auch aus dem Netz ausschließen“ ist nur beim letzten angekreuzt. (2) Bei einem eigenen Gerät half „Widerrufen“ bei der Einladung nichts, denn der Knoten vertraut seinem Root. Dort steht nur noch „Verloren melden“. (3) Ein verloren gemeldetes Gerät behält, was diese App ihm unterschrieben hat. Es bleibt darum vorne stehen, bis auch das entzogen ist. (4) Ist ein Knoten zweimal verbunden, zählt er jetzt einmal; bisher standen seine Einladungen doppelt da, und eine Gruppe wurde bei ihm zweimal zugleich gespeichert. |
| OF4 | **`appKey` wechseln** geht nur von Hand auf jedem Knoten. | Baut auf AK auf (`appKeyFile`: ein Wechsel ändert dann eine Datei). Ablauf planen: neuer `appKey` als zweiter Wert für eine Übergangszeit (beide im Prologue probieren), Verteilung an eigene Geräte und Eingeladene über bestehende Verbindungen, dann alten entfernen. **Erledigt 2026-12-25 mit GS.1 bis GS.4:** `alligator network renew`. |
| OF5 | **Von Hand ausgestellte Tokens werden nicht erneuert** (z. B. Vollzugriff für ein eigenes Gerät, `right_prefix("")`): Sie laufen nach höchstens 90 Tagen ab. Nur Einladungs-Tokens erneuern sich. | Eigene Geräte über Einladungen mit `device` verbinden (erneuern sich); für übrige Tokens in der App vor Ablauf warnen und „Erneuern“ anbieten. **Erledigt 2026-12-30** (nur die App, keine Änderung zwischen Knoten): „Erneuern“ steht in Zugang ab 7 Tagen vor dem Ende, so lange wie die Warnung in der Übersicht. Der Dialog kreuzt alles an, was das letzte Token erlaubt, auch Methoden und Gruppen, die gerade kein verbundener Knoten hat; unterschrieben wird nur, was dort steht, mit demselben Root und höchstens 90 Tage. Ein verbundener Knoten bekommt das neue Token gleich (`admin.tokens.put`), z. B. für seine Zone; ein Gerät braucht die neue Einladung. Hat der Inhaber schon ein späteres Token desselben Roots mit mindestens denselben Rechten, warnt nichts mehr, und in der Liste steht „durch eine neuere ersetzt“. **Befunde**: (1) Bis zum Ende des alten Tokens gelten zwei. Wer nur das neue entzog, ließ das alte bis zu 7 Tage gelten; „Entziehen“ widerruft darum auch, was das neue ersetzt hat. (2) Tokens mit einem Bereich (`right_prefix`) stellt die App nur als Partner mit einer Vollmacht aus; „Erneuern“ steht dort nicht, sondern der Hinweis, wo man mit der Vollmacht ein neues ausstellt. (3) Die Warnung in der Übersicht zeigte die Peer-ID ganz, auch mit „IDs verdecken“; jetzt den Namen, sonst kurz oder Punkte. (4) Bei Tokens nur mit Gruppen stand in der Übersicht „alle Rechte“; jetzt steht dort, was sie erlauben. |
| OF6 | **Verbindungen in der App**: Die Liste der Peers zeigt nicht, ob eine Verbindung direkt oder über ein Relay läuft (`via` in `admin.peers`, 4f.2), und bietet kein „dauerhaft halten“ (`keep`, 4f.5). | **Erledigt 2026-12-25**: Spalte „Weg“ (dieser Rechner; direkt, lokales Netz; direkt; über ein Relay) und Schalter „Dauerhaft“ bei jeder Verbindung außer der eigenen der App. Darunter stehen die gehaltenen Peers mit ihrem Zustand aus `admin.status` (`keep`), auch die gerade nicht erreichbaren, und lassen sich dort loslassen. Hat der Knoten den Peer selbst gewählt, trägt die App ihn als Ticket mit dieser Adresse ein, sonst nur mit der Peer-ID; dann muss der Knoten ihn finden, und der Hinweis am Schalter sagt das. Welches Relay es ist, zeigt die App nicht: `admin.peers` nennt es nicht. |
| OF7 | **WebSocket und Proxy nur in `node.json`**: `ws.origins`, `ws.trustedProxies`, `ws.tls` und `proxy` lassen sich in der App nicht einstellen. | **Erledigt 2026-12-25**: Abschnitt „Erreichbarkeit“ mit `listen`, `ws.origins`, `ws.trustedProxies`, `ws.tls` und `proxy`. `ws` und `proxy` (und `connect.keep`, OF6) sind mit Absicht nicht in `admin.config.set` (SPEC 11.4). Dabei bleibt es: Die App schreibt den Abschnitt auf dem Rechner des Knotens selbst in `node.json`, über das Netz zeigt sie ihn nur. Der Abschnitt wird ganz gespeichert oder gar nicht; geprüft wird wie beim Start, auch ob sich Zertifikat und Schlüssel laden lassen und zusammenpassen. Ein Befund steht am Feld mit seiner Zeile. Liegt das Zertifikat im Ordner des Knotens, steht der Pfad relativ darin. Ein Hinweis erscheint, wenn eine Angabe ohne Wirkung ist, weil keine Adresse auf `/ws` bzw. `/tls/ws` endet. `listen` war nicht geplant, gehört aber dazu: Ohne eine solche Adresse haben die Felder für WebSocket keine Wirkung, und `/tls/ws` ist ohne `ws.tls` ein Fehler; beides muss zusammen in die Datei. |
| OF8 | **Schnittstellen in Rust ohne Paket** (4f.7): Der Netzwechsel liest in Rust nur die Quelladressen, die das System für LAN (mDNS-Gruppe) und Internet über IPv4 und IPv6 wählt; TS und Go lesen alle Schnittstellen. Ein Wechsel auf einer Schnittstelle ohne Standardweg (zweite Netzkarte, Docker-Brücke) bleibt in Rust unbemerkt; mDNS-Antworten in Rust melden ebenso nur diese Adressen. | **Erledigt 2026-12-28 (0.199)**, `if-addrs` 0.16 mit dem Ja des Nutzers: Rust liest alle Schnittstellen, für den Netzwechsel, mDNS, den eigenen Record in der DHT und die Kandidaten beim Hole Punching. **Festlegungen:** Die Adressen, über die der Rechner ins Netz kommt, stehen weiter zuerst, denn die Listen sind kurz (16 bei mDNS, 8 beim Hole Punching), und ein Rechner mit Docker hat schnell mehr. IPv6 Link-local bleibt weg: Unter Linux bekommt jeder startende Container eine solche Adresse auf der Brücke, das wäre sonst jedes Mal ein Netzwechsel. **Unterschied:** Bei `0.0.0.0` nennt Rust nur IPv4, TS und Go nennen auch IPv6-Adressen, an denen der Knoten dann nicht lauscht; wer sucht, versucht sie vergeblich mit, sonst schadet es nicht. **Was ein Angreifer davon hat:** Wer den `appKey` kennt oder mit dem Knoten Hole Punching macht, sieht jetzt auch in Rust die Adressen der übrigen Karten (VPN, Docker) und neben der wechselnden IPv6-Adresse die feste. So war es in TS und Go schon immer; hinein kommt damit niemand. |
| OF9 | **Falsches 403 unter Last** (SPEC 9.2, A.5): Dauert die Prüfung der Rechte zweimal länger als `datalogTimeMs` (5 ms Wanduhr-Zeit), lehnt der Knoten mit `403` ab. Der Aufrufer sieht ein fehlendes Recht, wo der Rechner nur ausgelastet war, z. B. in `alligator dev`, während ein Service baut. In den Tests kam es 2026-12-23 einmal vor und ließ sich nicht wiederholen; 4f.8 sah es auch einmal und maß mit gedrosselter CPU 85 ms statt höchstens 1 ms (4f.8, Befund 15). | Statt `403` einen Code, der zum Wiederholen einlädt (`429` oder `503`), dazu ein eigener Grund im Audit-Log; das ändert SPEC 8.5 und alle drei Sprachen. Oder nur in `dev` eine größere Grenze eintragen. **Erledigt 2026-12-25 mit HL.1** (SPEC 0.150): `429` `busy`. |
| OF10 | **Gruppenschlüssel für große Netze** (2026-12-24): In einer verbreiteten App, z. B. einer für Teams, kommen und gehen ständig Leute; niemand wechselt den `appKey` dann jedes Mal von Hand (OF4). | **Entschieden**: eigene Phase nach der Alpha, siehe GS (Festlegungen 2026-12-25). |
| OF11 | **Netzschlüssel mit dem Hauptschlüssel erneuern: Der Knopf erschien nie** (2026-12-30, bei OF3 gefunden). Die App verglich die Root-IDs des Knotens als Hex mit ihren eigenen als Text. In einem Netz mit Hauptschlüssel fehlten darum „Erneuern“ und „Ausschließen“, und es blieb nur `alligator network renew`. | **Behoben 2026-12-30**: Beide sind jetzt Text. Die Abnahme erneuert den Schlüssel so in beiden Profilen und wartet, bis der Knoten den neuen nennt. |
| OF12 | **Dunkel als Standard** (Entscheidung des Nutzers, 2026-12-30): Die App sah beim ersten Start hell aus, die Bilder der Anleitungen sind dunkel. | **Erledigt 2026-12-30**: Sie startet dunkel, in demselben Design wie auf den Bildern, und auch das Fenster öffnet sich dunkel. Wer in den Einstellungen schon hell oder dunkel gewählt hat, behält das. |
| OF13 | **„Schnell“ fehlte in der App** (gefunden bei MV1): Die App hat seit 0.187 ein Zeichen für Methoden mit `"delivery": "fast"`, aber der Rust-Teil gab die Angabe nicht an die Oberfläche weiter. Das Zeichen und der Hinweis erschienen darum nie. | **Erledigt 2026-12-30** (0.212): `describe_methods` gibt `delivery` mit; Test in `rust/tests/admin_client.rs`. |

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
| LZ1 | **MPL-2.0 in der App** (cssparser, selectors, dtoa-short, cssparser-macros, option-ext): Copyleft je Datei. Verträglich mit der Weitergabe der App unter `MIT OR Apache-2.0` (MPL 3.3, „Larger Work“); wir ändern diese Dateien nicht. | Bei Binärweitergabe nennen, wo der Quelltext liegt (crates.io, Version), mit LZ2. **Erledigt 2026-12-25:** Die Datei nennt am Anfang jedes Paket unter MPL-2.0 mit dem Link auf genau diese Version bei crates.io, und dass wir es nicht geändert haben. Der Befehl `alligator` enthält keines. |
| LZ2 | **Lizenzhinweise der Abhängigkeiten fehlen bei Binärweitergabe**: MIT, BSD, ISC und Apache-2.0 verlangen Copyright und Lizenztext auch beim Installer der App, beim Befehl `alligator`, bei `alligator-node` und beim gebündelten JS der App. Bisher legt nur `npm run build:browser` eine `LICENSES.txt` bei. | Vor der ersten Veröffentlichung eine Datei mit den Lizenzen der Abhängigkeiten erzeugen (aus `cargo metadata`, Vite-Bundle bzw. `package-lock.json`, Go-Modulcache), Installern und Archiven beilegen und in der App von der Hilfe aus zeigen. **Erledigt 2026-12-25:** siehe unten. |
| LZ3 | **npm und crates.io packen nur den Paketordner**: `js/`, `rust/`, `cli/` haben keine eigenen Lizenzdateien (heute `js` privat, nichts veröffentlicht). | Vor einer Veröffentlichung `LICENSE-MIT` und `LICENSE-APACHE` hineinkopieren, wie in `go/`. **Erledigt 2026-12-22 (PUB1):** `LICENSE-MIT` und `LICENSE-APACHE` liegen auch in `js/`, `rust/`, `cli/`. |
| LZ4 | **Software in Paketen, die deren Lizenzdateien nicht nennen:** Monaco enthält eine eigene Kopie von DOMPurify und die Schrift Codicons (CC BY 4.0), `webview2-com-sys` den WebView2 Loader von Microsoft (BSD-3-Clause). Rusts Standardbibliothek steckt in jedem Programm, steht aber in keiner `Cargo.lock`. | **Erledigt 2026-12-25:** von Hand eingetragen (`ui/scripts/licenses/inside.ts`, `rustStd` in `cargo.ts`). Bei einer neuen Version von Monaco oder `webview2-com-sys` wieder nachsehen. Offen: Die Pakete in der Standardbibliothek selbst (z. B. `hashbrown`) sind nicht einzeln genannt; sie stehen in `COPYRIGHT-library.html` der Rust-Installation. |
| LZ5 | **DOMPurify in Monaco ist älter als gedacht:** `overrides` in `ui/package.json` verlangt 3.5.2. Das ändert nur das npm-Paket, und das ist nicht im Ergebnis. In der App läuft die Kopie aus Monaco, 3.4.17. `npm audit` sieht sie nicht. | Geprüft 2026-12-25: Für 3.4.17 sind zwei Lücken bekannt (GHSA-hrxw-jjj6-2g2j, GHSA-qm7q-q8h9-jg8q). Beide gibt es nur mit der Option `SAFE_FOR_TEMPLATES`, und die benutzt Monaco nicht. Die App ist also nicht betroffen. Offen: bei einem neuen Monaco wieder nachsehen; 0.58.0 ist zurzeit das neueste. |
| LZ6 | **AppImage:** Es packt auch Bibliotheken des Systems ein, auf dem es gebaut wird, z. B. WebKitGTK und GTK (LGPL). Unser Skript kennt nur Cargo und npm. deb und rpm sind nicht betroffen, sie verlangen diese Pakete nur. | **Entschieden 2026-12-25:** vorerst kein AppImage, nur deb und rpm. Vor dem ersten AppImage nachsehen, ob deren Lizenztexte darin liegen, und sagen, wo der Quelltext ist. |
| LZ7 | **Tauri packt unter Linux etwas dazu:** `libgsttauriasset.so` für Audio und Video, seit der Kommandozeile 2.13. Die App braucht es nicht, abschalten lässt es sich nicht. Unsere Liste kannte es nicht. | **Erledigt 2026-12-25:** mit seinen Rust-Paketen von Hand eingetragen (`inside.ts`, alle MIT). `npm run bundle` bricht jetzt ab, wenn im deb eine Datei liegt, die wir nicht kennen. Bei einer neuen `@tauri-apps/cli` wieder nachsehen. |
| LZ8 | **Der Windows-Installer selbst** ist NSIS (zlib-Lizenz). Der Teil, der `lzma` entpackt, steht aber unter der CPL-1.0, die nicht auf unserer Liste ist. | **Erledigt 2026-12-25:** Der Installer packt mit `zlib` und wird dafür etwas größer. NSIS und das Zusatzprogramm von Tauri darin stehen in der Liste. |

**LZ2 umgesetzt (2026-12-25).** An der SPEC und am Protokoll ändert sich nichts.

- **Skript:** `node ui/scripts/licenses.ts` schreibt zwei Dateien nach `ui/src-tauri/licenses/` (nicht in Git):
  - `alligator.txt` für den Befehl (unter Windows 194 Pakete, 415 KiB);
  - `app.txt` für den Installer (381 Pakete, 767 KiB). Darin steht auch der Befehl, weil er neben der App liegt.
- **Woher:** Crates aus `cargo metadata` für das Zielsystem, ohne die nur für Tests und Build-Skripte. Bei npm zählt, was wirklich im Ergebnis ist: Das Skript baut die Oberfläche einmal, ohne sie zu schreiben. Das sind nur 53 der 98 Pakete zur Laufzeit aus `package-lock.json`.
- **Texte:** Gleiche Texte stehen nur einmal da, mit allen Paketen davor. Pakete ohne Lizenzdatei stehen in einer eigenen Liste und bekommen den üblichen Text mit ihren Autoren.
- **Neue Lizenz:** Steht eine Lizenz nicht in der Liste `ALLOWED` (`ui/scripts/licenses/spdx.ts`), bricht das Skript ab. `ci.yml` prüft das mit `--check` im Job für Rust, auf allen drei Systemen, weil jedes eigene Crates hat.
- **Installer:** `npm run bundle` legt `THIRD-PARTY.txt`, `LICENSE-MIT` und `LICENSE-APACHE` in den Ordner `licenses` neben der App. Ein einfacher Build braucht die Dateien nicht.
- **Release:** Neben dem Befehl liegt `alligator-<System>.licenses.txt`.
- **App:** Unten in der Leiste der Hilfe öffnet „Lizenzen der verwendeten Software“ den Text. Ohne Installer steht dort, dass die Liste in der Entwicklungsversion fehlt.
- **Nicht dabei:** `alligator-node` (Go). Es gibt davon kein fertiges Programm zum Herunterladen.

### PUB1 Vorbereitung der Veröffentlichung (2026-12-22, SPEC 0.98)

Entscheid des Nutzers: ein Repository (Monorepo), daraus mehrere Pakete. Bis der Nutzer es sagt, gibt es keinen Push, kein Remote und keine Repository-Adresse in den Paketdateien.

**Erledigt**

| Teil | Name | Hinweis |
|---|---|---|
| Go-Modul | `alligator.is/go` (Paket weiter `alligator`) | Imports mit ausdrücklichem Namen `alligator "alligator.is/go"`; der Fuzz-Korpus liegt jetzt unter `GOCACHE/fuzz/alligator.is/go` |
| npm | `alligator` (vorher `@alligator/core`) | Die Node.js-Engine heißt `alligator/bin/node`. `"private": true` hielt das Paket bis zur Vorbereitung der Alpha zurück (PUB2, 2026-12-25). |
| crates.io | Bibliothek `alligator-is` mit `[lib] name = "alligator"`; Befehl `alligator-is-cli` (bis 0.98 `alligator-cli`; Entscheid des Nutzers 2026-12-22: beide Crates mit dem Präfix `alligator-is`, SPEC 0.99) | Abhängigkeiten mit `package = "alligator-is"`, `version` und `path`; Tests mit `cargo test -p alligator-is` |
| Lizenzdateien | auch in `js/`, `rust/`, `cli/` | LZ3 |
| crates.io vorbereitet (2026-12-23) | `repository`, `homepage`, `rust-version`, `readme`, `keywords`, `categories` in beiden Crates; je eine `README.md` für die Seite auf crates.io; `alligator-ui` mit `publish = false` | `rust-version = "1.89"`: so alt dürfen die Abhängigkeiten sein (ml-kem, aes, keccak), geprüft mit `cargo +1.89 check`; die Anleitungen sagten vorher 1.85. Die Tests von `alligator-is` lesen Vektoren aus `spec/` und bleiben deshalb aus dem Paket (`exclude`), ebenso das Beispiel `biscuit_spike`. `cargo publish --workspace --dry-run` baut beide Pakete ohne Fehler (324 KiB bzw. 90 KiB gepackt). Veröffentlichen kann nur der Nutzer: Token im crates.io-Konto, `cargo login`, dann `cargo publish -p alligator-is` und `cargo publish -p alligator-is-cli`; ab der zweiten Version CI1.3. |
| npm vorbereitet (2026-12-23) | `repository` (Git-URL mit `directory: "js"`, damit npm den Ordner im Monorepo verlinkt) und `homepage` in `js/package.json`; JavaScript aus `dist/`, `files` und `js/README.md` seit BA1 | `npm pkg fix` ändert nichts mehr, `npm publish` muss also nichts normalisieren |

**Offen**

- **Go über die eigene Domain: erledigt 2026-12-23.** Die Website hat `<meta name="go-import" content="alligator.is git https://github.com/alligator-is/alligator">` unter `/` und unter `/go/`. Das Modul liegt im Unterordner `go/`, seine Versionen sind Tags der Form `go/v0.1.0`. Geprüft mit `GOPRIVATE=alligator.is` (ohne Proxy und Prüfsummen-Datenbank): `go get alligator.is/go` holt ohne Tag eine Pseudo-Version, `go install alligator.is/go/cmd/alligator-node@master` geht auch, obwohl `/go/cmd/…` 404 liefert.
- **Versionen (Entscheid des Nutzers 2026-12-22: npm ab 2.0.0):**
  - Auf npm hat `alligator` schon Versionen 1.x des Vorgängers, zuletzt 1.2.2. v2 beginnt deshalb mit 2.0.0. Bis dahin steht in `js/` `2.0.0-alpha.0`.
  - Vorabversionen von 2.0.0 erscheinen seit 2026-12-27 unter `latest` (Entscheid des Nutzers, PUB18), vorher unter `next`. Spätere, etwa von 2.1.0, wieder unter `next`.
  - **Erledigt 2026-12-22 (Entscheid des Nutzers, schon vor 2.0.0):** Alle Versionen 1.x von `alligator` sind auf npm als veraltet markiert, über die Website von npm und deshalb mit deren Standardtext (einen eigenen Text setzt nur `npm deprecate`, und das verlangt Zwei-Faktor). Eine spätere 2.0.0 ist davon nicht betroffen.
  - Go kann nicht mitziehen: Ab v2 müsste der Pfad `alligator.is/go/v2` heißen. Das Go-Modul bleibt deshalb bei v0, später v1. Tags heißen `go/v0.x.y`.
  - Auch die Crates `alligator-is` und `alligator-is-cli` beginnen mit 2.0.0 (Entscheid des Nutzers 2026-12-22), bis dahin `2.0.0-alpha.0`, gleich wie npm.
  - Die App (`alligator-ui`) behält vorerst ihre eigene Nummer `0.1.0`.
  - Gemeinsame Tags `v2.x.y` gibt es für npm und die Crates. Go hat eigene Tags `go/v0.x.y`.
- **GitHub: erledigt 2026-12-22.** Der Vorgänger ist umbenannt und archiviert, der Repository-Name ist frei für v2.
- **Vor der ersten Veröffentlichung:**
  - LZ2 (Lizenzhinweise der Abhängigkeiten in Binärdateien, erledigt 2026-12-25);
  - BA1: Das npm-Paket muss JavaScript ausliefern, nicht `.ts` (erledigt 2026-12-23, SPEC 0.103);
  - Feld `repository` in den Paketdateien (erledigt 2026-12-23: beide Crates und `js/package.json`, jeweils mit `homepage`);
  - `"private": true` entfernen (erledigt 2026-12-25, PUB2);
  - npm-Konto und crates.io-Konto des Nutzers;
  - Zwei-Faktor-Anmeldung (App oder Sicherheitsschlüssel) im npm-Konto: Ohne sie lehnt npm Änderungen an Paketen ab, die sie verlangen (`403`), so am 2026-12-22 beim Markieren als veraltet.
  - **Externe Prüfung (Entscheid des Nutzers 2026-12-23):** Biscuit und Post-Quanten bleiben, werden aber vor der ersten Veröffentlichung extern geprüft, zusammen mit dem eigenen Noise-Code:
    - Biscuit: unsere Anbindung in allen drei Sprachen (Vorprüfung, Grenzen, Holder-Bindung, Widerruf, SPEC 8 und 9) und die benutzten Bibliotheken;
    - Post-Quanten: der hybride Handshake mit ML-KEM-768 (SPEC 4.1) und die Siegel der Roots mit ML-DSA-65;
    - Noise: die eigene Umsetzung in TypeScript, dazu der Zugriff auf die Split-Schlüssel in Rust (`snow`, `risky-raw-split`).
    - Vorschlag, noch nicht entschieden: auch die verdeckten Schlüssel der DHT (4d.0), weil das ebenfalls eigener Kryptocode ist.
    - Entschieden 2026-12-24 vom Nutzer: Eine Alpha darf vorher erscheinen (PUB2). Die Bedingung gilt ab der Beta. Für Prüfer gibt es die Seite `spec/REVIEW.md` (Englisch): was geschützt ist und was nicht, wo man zuerst liest, zehn Fragen.
    - **Was für die Beta genügt (Entscheid des Nutzers 2026-12-28):** Mindestens eine Person mit Fachwissen hat den Handshake angesehen (Noise mit dem Zusatz ML-KEM-768 und dem eigenen Code in
      TypeScript), und mindestens eine die Tokens (Biscuit und unsere Anbindung). Eine bezahlte Prüfung ist nicht nötig. Der Weg: einzelne, genaue Fragen an die Leute hinter Noise und
      Biscuit. Der neue Netzschlüssel (GS) und die verdeckten Schlüssel der DHT (4d.0) gehören nicht zur Bedingung; wer sie ansieht, hilft trotzdem.
    - **Zum Ausprobieren** suchen wir daneben Programmierer, ab der nächsten Alpha (nach DK): Sie finden Fehler, unklare Anleitungen und fehlende Funktionen, ersetzen aber das Fachwissen oben nicht.
    - **Noise IK bleibt, `Noise_XK` ist verworfen** (Entscheid des Nutzers 2026-12-26, vor der Prüfung). Der Anlass: Mit IK steht die Peer-ID des
      Anrufers in Nachricht 1, geschützt nur durch den festen X25519-Schlüssel des Angerufenen (L14). Wer den später bekommt oder X25519
      bricht, liest aus Aufzeichnungen, wer angerufen hat, nicht den Inhalt.
      - XK: Der Anrufer nennt sich erst in der dritten Nachricht, mit Forward Secrecy. Der Angerufene bleibt wie bei IK verborgen (anders als bei XX).
        In `classic` kann der erste Aufruf mit der dritten Nachricht mitgehen, kostet also keinen weiteren Umlauf. SHS aus 1.x schützt gleich gut,
        braucht aber 2 Umläufe und kennt keinen Schutz vor Quantencomputern.
      - **Befund für `pq`** (auf Papier angesehen 2026-12-26): Der Angerufene kann erst nach der dritten Nachricht an den ML-KEM-Schlüssel des
        Anrufers verschlüsseln (`kem-ct-i`), denn vorher kennt er ihn nicht. Damit bleibt nur: der erste Aufruf wartet **einen Umlauf länger**, oder er
        wird ausgeführt, obwohl der Anrufer bis dahin nur klassisch ausgewiesen ist. Heute mit IK gibt es beides nicht (4.1).
      - Gegen einen späteren Quantencomputer hilft XK allein auch nicht: Der Schlüssel des Anrufers in Nachricht 3 ist in Noise nur mit X25519
        geschützt. Die ganze Nachricht müsste noch einmal mit einem Schlüssel aus `ss-e` und `ss-r` verschlüsselt werden.
      - Preis: Der Angerufene kennt den Anrufer erst nach der dritten Nachricht und hält so lange halb offene Verbindungen von Unbekannten; der Teil
        mit ML-KEM (4.1) und HELLO_I müssten neu entworfen werden; alte und neue Knoten verstünden sich nicht.
      - Der Ausschlag: `pq` ist der Standard, und der Gewinn betrifft nur, wer angerufen hat. Die Prüfer bekommen den Handshake, wie er ist; die
        Grenze steht für sie schon in `REVIEW.md`.
      - `IKpsk2` (WireGuard) hilft hier nicht: Der gemeinsame Schlüssel käme erst mit Nachricht 2 dazu. In `pq` fließt der `appKey` über `h` ohnehin
        schon in die Schlüssel ein.
    - Offen: wer prüft, Kosten und Termin.
  - Abläufe für Prüfen und Veröffentlichen über GitHub Actions (CI1); mit Trusted Publishing braucht es für npm und crates.io kein Token auf dem Rechner.

### PUB2 Erste Vorabversion (geplant 2026-12-24, veröffentlicht 2026-12-25)

**Entscheid des Nutzers 2026-12-24:** Die Veröffentlichung wird vorbereitet, sobald AK auf GitHub ist. Zuerst erscheint eine Vorabversion. Die Website bleibt dabei, wie sie ist: `/` zeigt nur „In Bearbeitung“ und den Link zu GitHub, bis es ein Impressum gibt.

**Entscheid des Nutzers 2026-12-24:** Veröffentlicht werden nur `/` (wie bisher), `/go/` für `go get` und die Fehlerseite; alles andere bleibt offline, bis es ein Impressum gibt. GitHub Pages kennt kein Passwort, und eine unverlinkte Seite kann jeder öffnen, der die Adresse kennt. Umgesetzt: `npm run published` (`website/scripts/published.ts`) legt genau diese Seiten ohne Skripte nach `website/published/`, `pages.yml` veröffentlicht nur diesen Ordner und bricht ab, wenn eine der Seiten auf eine andere verweist. Die Vorschau gibt es nur noch auf dem eigenen Rechner (`npm run build`, `npm run serve`, `/preview/`). Der Quelltext der Website liegt weiter offen im Repository. Die READMEs (`js/`, `rust/`, `cli/`, `README.fr.md`, `README.it.md`, `README.es.md`) verwiesen auf Seiten der Vorschau (`/en/start/`, `/en/api/` …) und zeigen jetzt ins Repository; Links auf die Startseite `https://alligator.is` bleiben. Mit der Adresse geht die ganze Website von selbst online: `IMPRESSUM_STREET` nimmt die Zeile „c/o …, Straße Nr.“ auf, eingetragen nur als Repository-Variable. Die Links in den READMEs kommen dann von Hand zurück.

**Entscheid des Nutzers 2026-12-24:** Erst einmal gibt es keine eigene Website. Der Ordner `website/` bleibt im Repository, online bleiben nur die drei Seiten oben.

**Entscheid des Nutzers 2026-12-25:** Die Alpha erscheint, sobald die englische Spezifikation auf dem Stand des Originals ist (PUB9). Die Übersetzung kommt dafür mit in den Branch `alpha`.

**Anleitungen als Textseiten** (vom Nutzer angenommen 2026-12-24, vor der Alpha, nach AK, weil AK.4 die Anleitungen ändert): Der Einstieg und die 12 Anleitungen standen bis dahin nur im Code der Website und waren auf GitHub nicht als Text lesbar.

| Schritt | Inhalt | Prüfung |
|---|---|---|
| TX.1 ✅ | `website/scripts/docs.ts` schreibt `docs/en/` und `docs/de/` als Markdown: `start.md` und je Anleitung eine Datei, dazu ein Verzeichnis. Quellen sind dieselben wie für die Website (`website/lib/start.ts`, `lib/examples.ts`, `lib/i18n/`, `content/`), nichts wird doppelt gepflegt. Weitere Sprachen später, wenn jemand sie braucht. | Jeder Schritt, jede Datei und jede Ausgabe einer Anleitung steht auch in der Textseite; Links zeigen auf Dateien im Repository, keiner auf Seiten der Website |
| TX.2 ✅ | `docs/` kommt mit ins Repository. `--check` meldet, wenn eine Seite nicht mehr zu den Quellen passt; `ci.yml` ruft das auf. | Text in `lib/i18n/en.ts` geändert, ohne `docs/` neu zu erzeugen: `--check` ist rot |
| TX.3 ✅ | Die READMEs verweisen auf `docs/`: `README.md`, `js/`, `rust/`, `cli/` auf Englisch, `README.de.md` auf Deutsch. Die Zeile „Step-by-step tutorials will follow on the website“ fällt weg. | Auf GitHub angesehen, alle Links gehen |
| TX.4 ✅ | Lizenz: `docs/` steht wie die übrige Dokumentation unter CC BY 4.0, in `README.md` ergänzt. | – |

Erledigt TX.1 bis TX.4 (2026-12-25): `docs/en/` und `docs/de/` mit Einstieg, 12 Anleitungen und Verzeichnis, dazu `docs/README.md`, zusammen 29 Seiten. Sie stehen in `README.md`, `README.de.md`, den READMEs der Pakete und den drei kurzen READMEs. An der SPEC ändert sich nichts, der Entwurf bleibt 0.149.

| Nr. | Befund |
|---|---|
| TX5 | **Skizzen als Text:** Auf der Website sind sie HTML. In den Textseiten stehen sie in der Form der SPEC, mit Lebenslinien (`website/lib/sketch.ts`). Das Skript liest jede wieder ein und bricht ab, wenn etwas anderes herauskommt als auf der Website. Ausgenommen ist die Skizze zu Kubernetes: Am Load Balancer endet kein Pfeil, seine Linie lässt sich nicht zurücklesen. |
| TX6 | **Farben:** Zwei Texte sprachen von farbigen Wörtern und Terminals, die es in Markdown nicht gibt. Sie kommen jetzt ohne die Farbe aus, in allen fünf Sprachen. |
| TX7 | **Reiter:** Wo die Website TypeScript, Go und Rust in Reitern zeigt, stehen sie im Text nacheinander. |
| TX8 | **Verweise:** Auf Abschnitte der SPEC führt die englische Seite in die Übersetzung. Fehlt der Abschnitt dort, weil sie älter ist, führt sie zum Original. Statt der API-Referenz der Website stehen dort die READMEs der Pakete und der Ordner `go/`. |
| TX9 | **Ohne npm-Pakete:** Das Skript braucht nur Node. In der CI läuft `--check` deshalb im Job für TypeScript mit, auf allen drei Systemen. |

**Stufen** (vom Nutzer angenommen 2026-12-24):

| Stufe | Version (npm, Crates / Go) | Bedeutung |
|---|---|---|
| Alpha | `2.0.0-alpha.1` / `go/v0.1.0-alpha.1` | Zum Ausprobieren. Format und API dürfen sich noch ändern. In README, auf der Seite des Pakets und in der Anleitung steht: „Alligator ist noch in Entwicklung, Fehler sind möglich.“ |
| Beta | `2.0.0-beta.1` / `go/v0.1.0-beta.1` | Nach der externen Prüfung (PUB1; seit 2026-12-28 genügt je eine Person mit Fachwissen für Handshake und Tokens). Das Format auf der Leitung steht fest, es kommen nur noch Korrekturen. |
| Fertig | `2.0.0` / `go/v0.1.0` | Website mit Impressum. |

**Entscheid des Nutzers 2026-12-24:** Die Alpha darf vor der externen Prüfung erscheinen, Beta und 2.0.0 erst danach. Später am selben Tag: Der Hinweis auf die fehlende Prüfung entfällt; es heißt nur, dass Alligator noch in Entwicklung ist. Eine `SECURITY.md` gibt es doch, aber kurz: Sie nennt nur den Weg, eine Schwachstelle vertraulich über GitHub zu melden. Eine Prüfung wird aber auch nirgends behauptet, und Alligator heißt „verschlüsselt“, nicht „sicher“.

**Abschnitte der SPEC neu nummerieren** (NR1, vom Nutzer angenommen 2026-12-24, umgesetzt 2026-12-25 in SPEC 0.149): Der seit 0.119 leere Abschnitt 12 ist weg. Aus 13 (Verbindungsaufbau, NAT-Traversal, Lastverteilung) wurde 12, aus 14 (Datenschutz) 13. Nach der ersten Veröffentlichung verweisen schon andere auf die Nummern, deshalb jetzt.

Erledigt NR1: ein Skript für alle Verweise in SPEC, vier Übersetzungen, Code, Kommentaren, Texten der App, Website, `README.de.md`, `uebersicht.html` und diesem Plan; die geänderten Stellen außerhalb der SPEC durchgesehen. Alte Commit-Nachrichten nennen weiter die alten Nummern. Die Vektoren `audit`, `balance` und `config` sind neu erzeugt, geändert haben sich nur Namen und Beschreibungen der Fälle. Auf der Leitung ändert sich nur der Text einiger Beschreibungen in `$describe`, der eine Nummer nennt: Knoten mit 0.148 und 0.149 verstehen sich.

| Nr. | Befund |
|---|---|
| NR1 | **Test:** `js/src/spec-sections.test.ts` prüft, dass die Abschnitte der SPEC und ihrer Übersetzungen ohne Lücke nummeriert sind und dass es jeden genannten Abschnitt gibt: `SPEC 9.3`, `(6.5, 12.3)`, in der SPEC auch `Abschnitt 12`. Dieser Plan ist ausgenommen, er hat eigene Abschnitte und nennt alte. Eine Nummer ohne „SPEC“ und ohne Klammer sieht der Test nicht. |
| NR2 | **Verweis ins Leere:** SPEC 11 und `cli/src/node.rs` nannten 7.3 für die Protokoll-Methoden mit fester ID. Den Abschnitt gab es nie, richtig ist 7.1. |
| NR3 | **Übersetzungen:** Sie stehen weiter auf 0.111 und hatten den Entwurf der Workflows noch als Abschnitt 12. Er ist auch dort weg (mit `admin.flows.*`, Grenzen, CDDL und Bibliotheken), sonst wären die Nummern je Sprache verschieden. Der Stand in der ersten Zeile bleibt 0.111; `git diff` von dort nennt deshalb auch Änderungen, die schon übertragen sind. |
| NR4 | **Schlüssel der Übersetzungen auf der Website:** Der Schlüssel ist der Hash des englischen Kommentars. 172 Schlüssel je Sprache sind mit umgezogen, sonst stünden diese Kommentare auf Englisch da. |
| NR5 | **Schritte wie Abschnitte:** „mDNS (4.6)“ oder „Fuzzing (2.7)“ meinte einen Schritt dieses Plans. Dort steht jetzt „Schritt 4.6“. |

**Vorbereiten** (ohne etwas zu veröffentlichen):

1. ✅ MB, LF und VZ (unten) und NR1 (oben) sind erledigt, ebenso die Anleitungen als Textseiten (TX.1 bis TX.4, oben).
2. ✅ LZ2: Lizenzen der Abhängigkeiten erzeugen und beilegen.
3. ✅ `"private": true` in `js/` entfernt, Versionen `2.0.0-alpha.1`. Der Schalter `RELEASED` in `cli/src/new_files.rs` ist ganz weg, mit ihm der Weg über das Repository.
4. ✅ Hinweis zur Stufe in `js/`, `rust/`, `cli/`, `README.md` und den vier anderen Sprachen; `go/` hat jetzt eine eigene `README.md`, pkg.go.dev zeigt sie.
5. ✅ Befehle zum Installieren in READMEs, Vorlagen und Anleitungen: Seit `latest` auf npm die Alpha ist (PUB18), heißt es überall `npm install alligator@latest`, vorher `alligator@next`. Bei Cargo steht die Version dabei.
6. ✅ Probelauf: `npm publish --dry-run`, `npm run check:pack`, `cargo publish --workspace --dry-run`, `interop/new.ts --packed` mit den gepackten Paketen statt mit der Arbeitskopie.
7. ✅ Liste für den Nutzer, unten. Veröffentlichen tut nur der Nutzer; eine veröffentlichte Nummer lässt sich nicht noch einmal vergeben.

**Einmal vorher einrichten** (nur der Nutzer kann das):

| Wo | Was |
|---|---|
| npm (✅, mit Frist) | Die Zwei-Faktor-Anmeldung ist an (npm bietet nur noch Sicherheitsschlüssel an und lässt ohne sie nichts am Paket ändern). Im Paket `alligator` ist unter „Settings“ der „Trusted Publisher“ eingetragen, seit 2026-12-25 und nur zwei Tage gültig (PUB11): GitHub Actions, `alligator-is` / `alligator`, Datei `release.yml`, Umgebung `release`, „Allow npm publish“ an, „Allow npm dist-tag“ aus. |
| crates.io ✅ | Der Nutzer ist mit GitHub angemeldet, die E-Mail-Adresse ist bestätigt, und ein Token für die ersten Uploads (Recht „publish-new“) ist angelegt (2026-12-25). Es bleibt beim Nutzer. |
| GitHub ✅ | Die Umgebung `release` gibt es seit 2026-12-25, mit dem Nutzer als Prüfer: Ohne seine Freigabe geht nichts auf npm oder crates.io hinaus. „Private vulnerability reporting“ ist auch an. |

**Am Tag der Veröffentlichung**, in dieser Reihenfolge:

1. ✅ Den Branch `alpha` nach `master` pushen und die CI abwarten. Bis dahin bleibt er lokal (PUB3).
2. ✅ Die Crates, beim ersten Mal von Hand: `cargo login`, `cargo publish -p alligator-is`, danach `cargo publish -p alligator-is-cli`.
3. ✅ In beiden Crates auf crates.io „Trusted Publishing“ eintragen, dieselben Angaben wie bei npm (wirklich gespeichert erst seit 2026-12-27, PUB16). Das Token braucht es danach nicht mehr; der Nutzer behält es (2026-12-25).
4. ✅ Bei npm nachsehen, ob der „Trusted Publisher“ noch gilt; ist er abgelaufen, löschen und mit denselben Angaben neu anlegen (PUB11). Dann den Tag `v2.0.0-alpha.1` pushen und den Lauf in GitHub freigeben: npm erscheint unter `next`, die Crates überspringt er (PUB5).
5. ✅ Tag `go/v0.1.0-alpha.1` pushen.
6. ✅ Von einem leeren Ordner aus nachprüfen: `cargo install`, `npm install`, `go get` und die Anleitung „Erste Schritte“.

**Veröffentlicht 2026-12-25**, alles aus Commit a353fe0: `alligator-is` und `alligator-is-cli` 2.0.0-alpha.1 auf crates.io, `alligator` 2.0.0-alpha.1 auf npm unter `next` (mit Herkunftsnachweis), `alligator.is/go` v0.1.0-alpha.1. Nachgeprüft aus leeren Ordnern: installieren, und mit dem veröffentlichten Befehl je ein Service in TypeScript, Rust und Go, deren Tests grün sind. npm zeigt eine neue Version erst nach einigen Minuten, und wer sie vorher abfragt, bekommt noch bis zu fünf Minuten „nicht gefunden“.

| Nr. | Befund |
|---|---|
| PUB3 | **Reihenfolge:** Sobald die READMEs `cargo install …@2.0.0-alpha.1` sagen, muss es die Version geben. Die Vorbereitung liegt deshalb in einem eigenen Branch und kommt erst am Tag der Veröffentlichung auf GitHub. |
| PUB4 | **Genaue Version in neuen Services:** `alligator new` trägt bei einer Vorabversion genau diese ein (`=2.0.0-alpha.1`, bei npm ohne `^`). Sonst holte ein Service nach der nächsten Alpha von selbst eine Fassung, die die anderen Knoten vielleicht nicht verstehen. In Go nimmt `go mod tidy` die neueste. |
| PUB5 | **`release.yml` ließ sich nicht wiederholen:** Die erste Version einer Crate geht nur von Hand hinaus, der Lauf zum Tag wäre daran gescheitert. Er überspringt jetzt, was es schon gibt, bei npm ebenso. |
| PUB6 | **Testprogramme im Crate:** `src/bin/` (nur für `interop/`) lag mit im Paket, `cargo install alligator-is` hätte fünf Testprogramme installiert. Sie sind draußen. |
| PUB7 | **Eine vergessene Versionsnummer** schickt Leute zu einer Version, die es nicht gibt. `js/src/versions.test.ts` vergleicht alle Stellen: Pakete, `Cargo.lock`, READMEs, Website. |
| PUB8 | **App und fertige Programme** gehörten nicht zur ersten Alpha: Sie brauchen einen eigenen Tag (`app/v…`) und unter Windows eine Signatur, sonst warnt das System. **Entschieden 2026-12-25 vom Nutzer:** Die App erscheint auch als Alpha, mit fertigen Programmen auf GitHub. **Erledigt 2026-12-25:** `app/v0.1.0`, siehe „App als Alpha“ unten. |
| PUB9 | **Übersetzungen der Spezifikation veraltet:** Jede README verweist jetzt auf die Spezifikation in ihrer Sprache, die Übersetzungen standen aber auf 0.111. Die englische ist seit 2026-12-25 auf dem Stand des Originals (UE), Französisch, Italienisch und Spanisch folgen später; die Website sagt über ihnen, dass sie älter sind. |
| PUB10 | **npm empfiehlt „staged publishing“:** Der Ablauf legt eine Version nur bereit (`npm stage publish`), veröffentlicht wird sie erst mit der Zwei-Faktor-Anmeldung auf npm. Bei uns gibt der Nutzer den Ablauf schon in GitHub frei, deshalb bleibt es bei `npm publish`. Nachrüsten geht jederzeit: ein Haken bei npm und eine Zeile in `release.yml`. |
| PUB11 | **Ein neuer „Trusted Publisher“ läuft bei npm nach zwei Tagen ab,** wenn bis dahin nichts damit veröffentlicht wurde; erst die erste Veröffentlichung bindet ihn fest an das Repository. Der Eintrag vom 2026-12-25 gilt bis 2026-12-27, 08:14 UTC. Kommt die Alpha später, legt der Nutzer ihn am selben Tag neu an, das dauert eine Minute. **Erledigt 2026-12-25**, die Alpha ging darüber hinaus. |

#### Zweite Alpha (entschieden 2026-12-25, veröffentlicht 2026-12-27)

Bibliotheken, Befehl und App erscheinen zusammen, alle als Alpha, sobald GS fertig und gemessen ist. Jede Version bekommt eine neue
Nummer; veröffentlichte lassen sich bei npm und crates.io nicht noch einmal vergeben.

| Teil | Erste | Zweite | Tag |
|---|---|---|---|
| npm, crates.io | `2.0.0-alpha.1` | `2.0.0-alpha.2` | `v2.0.0-alpha.2` |
| Go | `v0.1.0-alpha.1` | `v0.1.0-alpha.2` | `go/v0.1.0-alpha.2` |
| App | `0.1.0` | `0.2.0` | `app/v0.2.0` |

- Die Nummern kommen wie beim ersten Mal in einen eigenen Branch und erst am Tag der Veröffentlichung auf GitHub (PUB3).
- Die App hat keinen Zusatz in der Nummer (SPEC 11.5). „Alpha“ steht im Titel des Release und seit 2026-12-25 in der App selbst, in
  den Einstellungen neben der Version (`system.version`); mit der ersten stabilen App kommt es dort wieder weg.
- **Vorbereitet 2026-12-26** im Branch `alpha-2`, nur lokal: alle Nummern, der Satz aus PW12 ist weg (die Anleitungen sagen „ab Version
  `2.0.0-alpha.2`“), und der Text zum Release (`.github/app-release.md`) nennt, was neu ist und was alte und neue Knoten miteinander können.
  `APP_NUMBER` in `website/lib/install.ts` ändert sich erst, wenn die App veröffentlicht ist.
- Zum Tag `v2.0.0-alpha.2` entsteht auch ein Entwurf mit den fertigen Programmen des Befehls (FP). `cargo binstall` steht schon in den
  READMEs, in „Erste Schritte“ und auf der Seite „Downloads“.
- Geprüft 2026-12-27, alles grün: Services in Rust, Go und TypeScript gegen die gepackten Pakete (`interop/new.ts --packed`), `check:pack`, und der
  Probelauf ohne Upload für npm und beide Crates.
- Kommt vor der Veröffentlichung noch etwas nach `master`, wird es in `alpha-2` übernommen, und die Prüfungen laufen noch einmal. Einen zweiten
  Probelauf der Crates mit derselben Nummer in einem leeren Bauordner starten (`CARGO_TARGET_DIR`) und vorher die Kopie von `alligator-is` in
  `~/.cargo/registry/src/-*/` entfernen: Cargo nimmt sonst den Stand des ersten. Auf GitHub ist beides immer leer.

#### Dritte Alpha (Auftrag des Nutzers, 2026-12-27)

| Teil | Zweite | Dritte | Tag |
|---|---|---|---|
| npm, crates.io | `2.0.0-alpha.2` | `2.0.0-alpha.3` | `v2.0.0-alpha.3` |
| Go | `v0.1.0-alpha.2` | `v0.1.0-alpha.3` | `go/v0.1.0-alpha.3` |
| App | `0.2.0` | `0.3.0` | `app/v0.3.0` |

- **Veröffentlicht 2026-12-28**, alles aus Commit 7a4f0cd3. Aus leeren Ordnern nachgeprüft: npm mit Signatur, Go über den Proxy, `cargo install`, die fertigen
  Programme mit Prüfsummen (Linux x86_64 unter Alpine und altem Debian, Windows). Nicht ausprobiert: das Programm für ARM64 außerhalb des Laufs, `cargo binstall`.
- **Dabei gefunden:** Die Linux-Programme ließen sich zuerst nicht bauen (FP7), und mehrere Tests waren für langsame Rechner zu knapp bemessen (CI29, CI30).
- **Warum bald:** In `v0.1.0-alpha.2` kann die Gegenseite einen Go-Knoten mit QUIC beenden (CI25).
- **Rust-Image (AV2):** Rust 1.101.0, Go 1.27.5 und Node.js 26 sind aktuell (2026-12-28), `rust:1-alpine` hat noch 1.100.1. Das Dockerfile eines neuen
  Rust-Services baut trotzdem: Es übergeht die Angabe `rust-version`. Geprüft mit dem gepackten Paket: Image 50 MB, der Knoten lauscht über TCP und QUIC.

#### Vierte Alpha (Auftrag des Nutzers, 2026-12-30)

| Teil | Dritte | Vierte | Tag |
|---|---|---|---|
| npm, crates.io | `2.0.0-alpha.3` | `2.0.0-alpha.4` | `v2.0.0-alpha.4` |
| Go | `v0.1.0-alpha.3` | `v0.1.0-alpha.4` | `go/v0.1.0-alpha.4` |
| App | `0.3.0` | `0.4.0` | `app/v0.4.0` |

- **Veröffentlicht 2026-12-30**, alles aus Commit 192baca5, SPEC 0.213. Aus leeren Ordnern nachgeprüft: npm mit Herkunftsnachweis, `cargo install`, Go über den Proxy, mit dem veröffentlichten
  Befehl je ein Service in Rust, TypeScript und Go, deren Tests grün sind, und die fertigen Programme mit Prüfsummen (Windows, Linux x86_64 unter Alpine). Nicht ausprobiert: das Programm für ARM64
  außerhalb des Laufs, `cargo binstall`. Auch `next` zeigt auf npm auf diese Version. Im Lauf zum Go-Tag war ein Test zu knapp (CI41).
- **Warum:** Seit der dritten sind viele Fehler bei Widerruf, Relay und QUIC behoben (RE, RL, QU6); wer Knoten betreibt, sollte alle aktualisieren.
- **Beim Testen gefunden und vorher behoben:** CI39 (Meldung „Gerät verloren“) und CI40 (Relay lehnte zu früh ab). Knoten der dritten Alpha und neue verstehen sich:
  Testprogramme von `v2.0.0-alpha.3` in TypeScript und Go gegen die neuen, in beiden Richtungen und beiden Profilen, Aufrufe und Streams;
  schnelle Daten nur mit alten Clients, dem alten Testdienst fehlt eine Methode, die der neue Client ruft. Gegen Knoten in Rust nur mit alten Clients.
- **Geprüft am 2026-12-30** mit den neuen Nummern: alle Tests in Rust, Go und TypeScript, der Vergleich der drei Sprachen, die Abnahme der App mit den neuen Paketen, das npm-Paket wie beim
  Benutzer, neue Services und Apps mit den gepackten Bibliotheken (`interop/new.ts --packed`, `new-app.ts`) und die Probeläufe von `npm publish` und `cargo publish`. Offen war danach der Lauf in der Nacht (CI40): Er prüft, was auf GitHub liegt.
- **Werkzeuge (AV2):** Rust 1.101.0, Go 1.27.5 und Node.js 26 sind aktuell (2026-12-30), und `rust:1-alpine` hat jetzt auch 1.101.0. Pakete: PK1.

#### Fünfte Alpha (Auftrag des Nutzers, 2026-12-30)

| Teil | Vierte | Fünfte | Tag |
|---|---|---|---|
| npm, crates.io | `2.0.0-alpha.4` | `2.0.0-alpha.5` | `v2.0.0-alpha.5` |
| Go | `v0.1.0-alpha.4` | `v0.1.0-alpha.5` | `go/v0.1.0-alpha.5` |
| App | `0.4.0` | bleibt | – |

- **Veröffentlicht 2026-12-30**, alles aus Commit 883f63b4, SPEC 0.214. Aus leeren Ordnern nachgeprüft: npm mit Herkunftsnachweis, `cargo install`, Go über den Proxy, mit dem veröffentlichten Befehl
  je ein Service in Rust, TypeScript und Go, deren Tests grün sind, und die fertigen Programme mit Prüfsummen (Windows, Linux x86_64 unter Alpine). Nicht ausprobiert: das Programm für ARM64
  außerhalb des Laufs, `cargo binstall`. `latest` und `next` zeigen auf npm auf diese Version.
- **Warum:** Schnelle Streams mit einer `queue` über 16 verlieren über TCP und Relays keine Items mehr, nur weil der Weg lang ist (FQ8 bis FQ11, SPEC 0.214). Sonst ist seit der vierten nur an Tests etwas geändert (CI41 bis CI43).
- **Mit alten Knoten:** Knoten der vierten Alpha und neue verstehen sich, ausprobiert in beiden Richtungen. Für die Wirkung muss nur der Empfänger neu sein.
- **Die App bleibt bei `0.4.0`:** An ihr und am Befehl ist nichts geändert. Ihre nächste Version nimmt die neue Bibliothek mit.
- **Geprüft am 2026-12-30** mit den neuen Nummern: alle Tests in Rust, Go und TypeScript (unter Überlast rote einzeln wiederholt), das npm-Paket wie beim Benutzer, neue Services mit den
  gepackten Bibliotheken (`interop/new.ts --packed`) und die Probeläufe von `npm publish` und `cargo publish`.
- **Werkzeuge (AV2):** wie bei der vierten, am selben Tag angesehen. Pakete: PK1, keines davon ist für diese Version nötig.

#### Sechste Alpha (Auftrag des Nutzers, 2027-01-02)

| Teil | Fünfte | Sechste | Tag |
|---|---|---|---|
| npm, crates.io | `2.0.0-alpha.5` | `2.0.0-alpha.6` | `v2.0.0-alpha.6` |
| Go | `v0.1.0-alpha.5` | `v0.1.0-alpha.6` | `go/v0.1.0-alpha.6` |
| App | `0.4.0` | bleibt | – |

- **Warum:** Schnelle Streams halten auf einer langsamen Leitung eine Grenze ein (`streamPace`) und sagen der Anwendung, was die Leitung schafft und ob sie zu langsam ist (`streamLine`), über TCP, Relays und QUIC (FQ12 bis FQ32,
  SPEC 0.215 bis 0.220). Nach dem Annehmen einer Einladung bleibt der erste Aufruf nicht mehr selten 10 s ohne Antwort (CI45, SPEC 0.221). In Rust ist der erste Kontakt über QUIC so schnell wie in Go (VA2).
- **Mit alten Knoten:** Knoten der fünften Alpha und neue verstehen sich, ausprobiert in beiden Richtungen und beiden Profilen mit TypeScript und Go: Aufrufe, Streams, schnelle Daten, dazu Einladungen mit Gegen-Token in TypeScript. Über
  QUIC gehen schnelle Streams mit einer `queue` über 16 erst dann über den Stream statt in Datagrammen, wenn beide neu sind.
- **Die App bleibt bei `0.4.0`:** An ihr und am Befehl selbst ist nichts geändert. Ihre nächste Version nimmt die neue Bibliothek mit, und damit auch die Korrektur aus CI45.
- **Nicht geprüft:** `streamPace` zwischen zwei Rechnern über ein echtes Mobilfunknetz; gemessen ist es mit nachgestellten Leitungen in Docker.
- **Geprüft am 2027-01-02** mit den neuen Nummern: alle Tests in Rust, Go (auch mit `-race` unter Linux) und TypeScript, der Vergleich der drei Sprachen, das npm-Paket wie beim Benutzer, neue Services mit den
  gepackten Bibliotheken, Einladungen über echte NATs in Docker (jede Sprache mit jeder, je dreimal) und die Probeläufe von `npm publish` und `cargo publish`. Einmal rot war nur ein zu knapper Test (CI46).
- **Werkzeuge (AV2):** Rust 1.101.0, Go 1.27.5 und Node.js 26 sind die aktuellen, angesehen am selben Tag. Pakete: PK1, keines davon ist für diese Version nötig.
- **Veröffentlicht 2027-01-02**, alles aus Commit 77e79da9, SPEC 0.221. Aus leeren Ordnern nachgeprüft: npm mit Herkunftsnachweis, `cargo install`, Go über den Proxy, mit dem veröffentlichten Befehl
  je ein Service in Rust, TypeScript und Go, deren Tests grün sind, und die fertigen Programme mit Prüfsummen (Windows, Linux x86_64 unter Alpine). Nicht ausprobiert: das Programm für ARM64
  außerhalb des Laufs, `cargo binstall`. `latest` und `next` zeigen auf npm auf diese Version.

#### App 0.5.0 (vorbereitet 2027-01-02)

| Teil | Bisher | Neu | Tag |
|---|---|---|---|
| App | `0.4.0` | `0.5.0` | `app/v0.5.0` |

- **Warum:** An der App selbst ist nichts geändert. Sie bekommt die Bibliothek der sechsten Alpha und damit die Korrektur für Einladungen (CI45), die Grenze für schnelle Streams (FQ8 bis FQ32) und den schnelleren ersten Kontakt
  über QUIC (VA2), dazu die Grenzen aus FQ33 (SPEC 0.222). In den Installern liegt der Befehl `alligator` mit der Nummer `2.0.0-alpha.6`, ebenfalls mit diesen Grenzen. npm, crates.io und Go bekommen keine neue Version.
- **Mit alten Knoten:** Alte und neue verstehen sich, wie bei der fünften und sechsten Alpha.
- **Pakete (PK1):** Keines ist dafür nötig. `tao` 0.38.1 und `wry` 0.58.3 bringen für macOS ein neues Paket mit (`objc2-core-video`), deshalb erst nach Rückfrage.
- **Geprüft am 2027-01-02** mit der neuen Nummer: alle Tests in Rust, Go und TypeScript, der Vergleich der drei Sprachen, die Abnahme der App in beiden Profilen (90 Schritte) und die der Einladungen (13 Schritte).
- **Ablauf:** Punkte 1, 4 und 5 der Liste unten. Bis zur Veröffentlichung nennen Website und `docs/` weiter `0.4.0`.

**Am Tag der Veröffentlichung**, in dieser Reihenfolge, für die nächste mit den neuen Nummern. Gepusht wird nur auf das Wort des Nutzers; freigeben
und die Entwürfe veröffentlichen kann nur der Nutzer selbst:

1. Den vorbereiteten Branch nach `master` pushen und die CI abwarten.
2. Tag `v2.…` pushen. **Nutzer:** den Lauf „Release“ in GitHub freigeben, für npm und für crates.io. Derselbe Lauf legt einen Entwurf mit den
   fertigen Programmen des Befehls an (FP). **Nutzer:** ausprobieren, veröffentlichen. **Nutzer:** `npm dist-tag add alligator@2.… next`,
   weil die Hinweise bei 0.x und 1.x und ältere Anleitungen `alligator@next` nennen (PUB18).
3. Tag `go/v0.…` pushen.
4. Tag `app/v0.…` pushen. Der Lauf legt einen Entwurf mit den Installern an. **Nutzer:** herunterladen, ausprobieren, veröffentlichen.
5. `APP_NUMBER`, `node website/scripts/docs.ts`, dazu README.de.md und `uebersicht.html`, dann pushen.
6. Aus leeren Ordnern nachprüfen: `cargo install`, die fertigen Programme, `npm install`, `go get` und die Anleitung „Erste Schritte“.

**Veröffentlicht 2026-12-27**, alles aus Commit 1046109: `alligator-is` und `alligator-is-cli` 2.0.0-alpha.2 auf crates.io, `alligator` 2.0.0-alpha.2 auf npm unter
`next`, `alligator.is/go` v0.1.0-alpha.2, der Befehl als fertiges Programm und die App 0.2.0 auf GitHub. Aus leeren Ordnern nachgeprüft: npm mit
Herkunftsnachweis, Go über den Proxy, `cargo install`, und das Programm für Linux aus dem Release unter Alpine und Debian mit Prüfsumme. `cargo binstall` selbst lief
nicht, nur die Adressen, die es bildet, sind geprüft.

| Nr. | Befund |
|---|---|
| PUB16 | **crates.io lehnte ab:** „Trusted Publishing“ stand hier als eingetragen, war bei beiden Crates aber nicht gespeichert. Bei der ersten Alpha fiel es nicht auf, weil der Lauf die von Hand veröffentlichten Crates übersprang. Am selben Tag eingetragen (`alligator-is/alligator`, `release.yml`, Umgebung `release`), dann nur diesen Teil wiederholt. npm war schon hinaus, das schadet nicht: Der Lauf überspringt, was es gibt. |
| PUB17 | **Drei Tags zugleich starten dreimal alle Prüfungen.** Bei zweien war ein knapper Test rot (CI22), die roten Teile ließen sich mit „Re-run failed jobs“ wiederholen, der Tag blieb. |
| PUB18 | **npm fand `alligator` nicht:** Die Suche von npm blendet jedes Paket aus, dessen Version unter `latest` als veraltet markiert ist, und das war 1.2.2. Auf der Seite des Pakets stand die alte Beschreibung. Am selben Tag zeigt `latest` auf 2.0.0-alpha.2 (Entscheid des Nutzers); wer `^1.2` im Projekt hat, bekommt weiter 1.x. Der Hinweis bei 0.x und 1.x hat jetzt einen eigenen Text und nennt die neue Version. **Ohne `@latest`** nimmt npm bei einem Node.js unter 26 trotzdem 1.2.2, weil es die Angabe `engines` beachtet; deshalb steht `@latest` in jeder Anleitung. |

#### App als Alpha (PUB8, veröffentlicht 2026-12-25)

**Nummer:** Die App behält ihre eigene, `0.1.0`. Der Tag heißt `app/v0.1.0`, auf GitHub steht sie als Vorabversion mit „(alpha)“
im Titel. Eine Nummer wie `0.1.0-alpha.1` ginge nicht: Die Updates der App kennen nur drei Zahlen (SPEC 11.5).

| Nr. | Punkt | Entscheidung |
|---|---|---|
| PUB12 | **Welche Systeme?** | Windows (Installer) und Linux (deb und rpm), jeweils mit dem Befehl `alligator`, dazu der Befehl als einzelne Datei. **macOS später:** Ohne Entwicklerkonto bei Apple (99 USD im Jahr) nennt das System eine heruntergeladene App „beschädigt“, und ausprobiert hat unsere dort noch niemand. |
| PUB13 | **Windows warnt** vor einem Installer ohne bezahlte Signatur (SmartScreen). | Für die Alpha ohne Signatur. Der Text zum Release sagt es, mit Prüfsummen. Ein Zertifikat kostet, der Nutzer entscheidet vor der Beta. |
| PUB14 | **Linux:** Was auf einem neuen System gebaut ist, startet auf einem älteren nicht (glibc). `ubuntu-latest` ist inzwischen 26.04. | Gebaut wird auf Ubuntu 22.04. Das geht dann auch unter Debian 12 und Neuerem. GitHub nimmt dieses System im April 2027 weg; dann in einem Container bauen. |
| PUB15 | **Updates der App:** Dafür fehlt der Release-Root, den nur der Nutzer anlegen kann (5.5). | Die Alpha sucht nicht nach neuen Versionen, der Text zum Release sagt es. Vor der Beta nachholen: `alligator release trust` und die zwei Variablen in GitHub. |

**Ablauf:** Der Tag `app/v0.1.0` startet zuerst alle Prüfungen, dann den Bau, und legt einen **Entwurf** an, den nur der Nutzer
sieht (`release.yml`, Text aus `.github/app-release.md`). Er probiert die Dateien aus und veröffentlicht selbst. Erst danach
sagen Website, README und `docs/`, dass es die App zum Herunterladen gibt. Bei der nächsten Version gehört dazu die Nummer in
`website/lib/install.ts` (`APP_NUMBER`), dann `node website/scripts/docs.ts`; die READMEs verweisen auf alle Releases.

**Veröffentlicht 2026-12-25** vom Nutzer, als Vorabversion, mit zehn Dateien; die Prüfsummen in `SHA256SUMS` stimmen mit denen von
GitHub überein. Der Ablauf lief beim ersten Mal durch, in 30 Minuten. OF6 und OF7 kamen erst danach und sind noch nicht dabei.

**Ausprobiert 2026-12-25:** deb und rpm, gebaut auf Ubuntu 22.04, in sauberen Containern installiert (Debian 12, Ubuntu 22.04,
Fedora 45): Befehl und App starten. Der Windows-Installer baut, eingerichtet wurde er noch nicht.

### CI1 GitHub Actions: prüfen und veröffentlichen (geplant 2026-12-22)

Auftrag: Prüfen und Veröffentlichen laufen über GitHub Actions (Vorschlag vom 2026-12-22 zu PUB1, „alles an einem Ort“: ein Tag, und alles Weitere läuft von selbst). Nur Planung; die Abläufe laufen erst nach dem ersten Push. Die Dateien lassen sich vorher lokal schreiben. Heute gibt es nur `.github/workflows/pages.yml` (Website).

**Registries (Entscheid 2026-12-22):** npm-Paket auf npmjs.com, Crates auf crates.io, Go ohne Registry (Tag im Repository, `alligator.is/go` über die eigene Domain), App-Installer und Updates als GitHub Release. Nicht GitHub Packages: Installieren bräuchte dort auch bei öffentlichen Paketen ein Token, der Name hieße `@alligator-is/alligator`, und Cargo gibt es dort nicht. Keine Registry „für alles“: Jedes Werkzeug fragt seine eigene öffentliche Registry, und eine Crate auf crates.io darf nur von Crates auf crates.io abhängen.

| Nr. | Ablauf | Wann | Inhalt |
|---|---|---|---|
| CI1.1 | `ci.yml` | jeder Push und Pull Request | Linux, Windows, macOS: Go (`gofmt -l .` leer, `go vet`, `go test ./...`), TS (`npm ci`, `check`, `test`), Rust (`cargo fmt --check`, `clippy --workspace --all-targets` ohne Warnung, `cargo test --workspace`), App (`check`, `test`). Nur unter Linux: `go test -race` (C5), Unix-Socket wirklich (LT8), `node interop/run.ts` (I7). Abhängigkeiten prüfen (S9): `npm audit`, `govulncheck`, `cargo audit` (seit 2026-12-23 in `audit.yml`, CI14). |
| CI1.2 | `nightly.yml` | täglich | Fuzzing 10 min pro Ziel und Sprache (F5), `cargo-fuzz` unter Linux mit nightly (F3); NAT-Umgebung aus 4b.6 (`interop/nat-net.ts`), Abnahme der Einladungen aus 4c.9, später die Abnahmen 4d.6, 4f.8; bekannte Lücken in Abhängigkeiten (CI14). Funde als Issue, die Eingabe in den Korpus. |
| CI1.3 | `release.yml` | Tag `v2.x.y` (npm, Crates), `go/v0.x.y` (Go) bzw. `app/v0.x.y` (App, behält ihre eigene Nummer, PUB1) | Zuerst die ganze Prüfung aus CI1.1. **npm:** Trusted Publishing (OIDC, `id-token: write`, npm ab 11.5) mit Herkunftsnachweis; Vorabversionen von 2.0.0 mit `--tag latest` (PUB18). **crates.io:** Trusted Publishing, zuerst `alligator-is`, dann `alligator-is-cli`; die erste Version jeder Crate von Hand mit Token (Trusted Publishing nur für bestehende Crates; Ankündigung von crates.io, Juli 2025). **Go:** nur der Tag; `proxy.golang.org` holt das Modul beim ersten Abruf, dafür muss die Seite `alligator.is/go` mit `go-import` stehen (PUB1). **App:** Installer für Windows (NSIS/MSI), macOS (dmg), Linux (deb, rpm, AppImage) und `alligator` als Archiv je System, mit Lizenzdatei (LZ2), SHA-256, Update-Manifest; GitHub Release als Entwurf. |
| CI1.4 | `pages.yml` | Push auf `master` | Website; läuft nur, wenn die Repository-Variable `WEBSITE_PUBLISH` `true` ist (2026-12-22, Wunsch des Nutzers: Repository veröffentlichen, Website erst auf Zuruf). Ohne Impressum ist die Website eine Vorschau: `/` zeigt „In Bearbeitung“, und seit 2026-12-24 geht außer `/go/` und der Fehlerseite nichts weiter online (`website/README.md`, Preview; PUB2). |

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
- **`release.yml`:** prüft je Teil, dass die Version zum Tag passt. npm mit `--provenance`, Vorabversionen von 2.0.0 unter `latest` (PUB18); was schon veröffentlicht ist, wird übersprungen (PUB5). Crates in der Reihenfolge `alligator-is`, `alligator-is-cli`. Go fragt nur `proxy.golang.org` an. App: NSIS, dmg, deb/rpm/AppImage und `alligator` je System, mit Lizenzdateien und `SHA256SUMS` als Entwurf eines Release; das Update-Manifest signiert der Nutzer lokal. Veröffentlichen auf npm und crates.io läuft in der Umgebung `release`, die der Nutzer in GitHub mit sich als Prüfer anlegt.
- **Noch nicht drin:** Codesignatur und Notarisierung.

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
- **CI20 Ergebnis eines Programms zu früh gelesen (2026-12-25):** `interop` war für 96d2759 rot, in `app-key.ts` fehlte bei
  einem von 39 Aufrufen die Ergebniszeile (Server TypeScript, Client Go). Die Bibliothek war in Ordnung: Das Skript wertete
  die Ausgabe bei `exit` aus, und Node.js meldet das manchmal, bevor die letzte Zeile gelesen ist. Nachgestellt unter Linux
  mit zwei Kernen: 51 von 7859 Aufrufen, jedes Mal war das Programm ohne Fehler zu Ende und die Zeile bei `close` da.
  Behoben in `app-key.ts`, `websocket.ts`, `balance.ts` und `ws-proxy-net.ts` (`close` statt `exit`). Das kann auch der Grund
  sein, warum der Teil für WebSocket unter Last manchmal rot war.
  **Offen:** Danach war `app-key.ts` hier noch einmal rot, ein Aufruf in einem von 210 Durchläufen (rund 8200 Aufrufe, unter
  Windows mit viel Last, jeder Aufruf ohne zweiten Versuch). Der Grund ist nicht bekannt, die Ausgabe war nicht aufgehoben,
  und es ließ sich nicht wiederholen. Ist der Teil noch einmal rot, steht der Grund in der Zeile mit `ERROR`.
  Am selben Tag endete `load.ts --quick` hier einmal mit `ETIMEDOUT` beim Verbinden auf `127.0.0.1`, danach fünfmal grün.
- **CI21 Der nächtliche Lauf war jede Nacht rot, jedes Mal nur die Prüfumgebung (2026-12-27):** (1) `packed`, seit QUIC: `go mod tidy` in einem neuen Service sucht auch
  Pakete, die nur die Tests von `quic-go` brauchen. Die Prüfung erlaubt nur den eigenen Zwischenspeicher, und `go mod download` holt sie nicht. Mit einem
  Zwischenspeicher wie auf GitHub nachgestellt; `go mod download all` behebt es. Wer Alligator installiert, ist nicht betroffen, dort fragt Go im Netz. (2) `nat`,
  „Netzwechsel“: Der Kernel dort entfernt mit der alten Adresse auch die neue (`promote_secondaries` ist aus), die Prüfung schaltet es jetzt selbst ein. (3) `nat`,
  UPnP: Dem Rechner fehlt das Modul `iptable_nat`, der Lauf lädt es jetzt vorher. Ob das dort genügt, zeigt erst der nächste Lauf.
- **CI22 Am Tag der zweiten Alpha drei Prüfungen rot, bei demselben Commit, der zweimal grün war (2026-12-27):** (1) `more_calls_than_streams` in Rust unter Windows, zweimal: Der
  Test verlangte auf jedes `$ping` eine Antwort in 1 s, nach dem Start von 224 Aufrufen in einem Programm ohne Optimierung. Hier mit drei Testdateien zugleich auf vier
  Kernen nachgestellt: mit 1 s ging in 10 von 18 Läufen etwas schief, mit 5 s war die Verbindung in 18 Läufen nie geschlossen; mit beiden neuen Grenzen (5 s, Warten bis 15 s) 34 von 34
  grün. Hat `$ping` wirklich keinen Stream, ist der Test weiter rot. (2) `interop/dht.ts`, einer von 132 Aufrufen zwischen zwölf Knoten endete mit `421`, siehe QU4zzj.
  (3) Beim Push danach `TestQUICAndDHTOnOnePort` in Go unter macOS: Der Test wartete, bis A den Knoten B in der DHT findet, rief ihn dann aber sofort von C aus auf, der gerade erst
  gestartet war und noch niemanden kannte. Unter Last nachgestellt: vorher 7 von 288 Läufen rot, mit dem Warten auch auf C 0 von 576. Rust hatte dieselbe Lücke im Test.
- **CI23 Nach dem Push von `2d43fab` zwei Prüfungen rot, beide ohne Bezug zur Änderung (2026-12-27):** (1) `eight_searches_at_once` in Rust unter Windows: Acht Suchen
  mussten binnen 280 ms laufen, weil der Server im Test nach 300 ms als stumm gilt. Jetzt sind es 1,5 s. (2) `interop/dht.ts`: Drei von zwölf Knoten kannten nach 20 s erst 9 oder 10 der
  elf anderen. Wer zu wenige kennt, sucht nach 5, 10 und 20 s noch einmal; die Prüfung wartet jetzt bis zu 60 s darauf.
  Vielleicht dieselbe Ursache: Windows hat nur 16 384 Ports, und jede Verbindung belegt einen noch minutenlang.
- **CI24 Nach dem Push von `27cde00` eine Prüfung rot, Rust unter macOS (2026-12-27):** Der neue Test zu PN21 startete seinen Knoten im üblichen Temp-Ordner. Der ist unter macOS so
  lang, dass der Pfad des Sockets 105 statt höchstens 103 Zeichen hat (CI16). Der Test nimmt jetzt den kurzen Ordner aus `cli/tests/common` und prüft die Länge auf jedem System.
  **Befund:** Der Knoten sagt beim Start, dass der Pfad zu lang ist; der Befehl, der ihn dann ruft, nennt nur `Handshake` und rät, Peer-ID, `appKey` und Profil zu prüfen.
  **Erledigt (2026-12-27, SPEC 0.180, 11.1):** Die drei Bibliotheken, der Befehl (deutsch und englisch) und die App (fünf Sprachen) nennen den Grund. Dabei gefunden: Lief der Knoten schon über einen
  kurzen Weg zu seinem Ordner (z. B. ein Link) und wurde er über einen zu langen noch einmal gestartet, löschte der zweite Start den Socket des ersten, denn der Versuch, sich zu verbinden, scheitert dort immer.
  Der laufende Knoten war danach lokal nicht mehr erreichbar. Jetzt wird die Länge zuerst geprüft. Unter Linux mit dem alten Code nachgestellt (Go: `the socket is gone`), mit dem neuen grün.
- **CI25 Nach dem Push von `a91bab3a` eine Prüfung rot, `load.ts --quick` in Go über QUIC, ein echter Fehler (2026-12-27):** Das Go-Programm brach mit `close of closed channel` ab.
  Endet der Hauptstream einer Verbindung über QUIC oder bricht der Stream eines Aufrufs ab, gilt sie als endend (`endSoon`). Kam danach noch ein `$goaway` der Gegenseite an,
  das schon unterwegs war, schloss Go denselben Kanal zum zweiten Mal, und das ganze Programm endete. Das kann eine Gegenstelle auch absichtlich auslösen; betroffen sind Knoten in Go
  mit QUIC ab `v0.1.0-alpha.2`. Jetzt zählt das erste dieser Ereignisse, in jeder Reihenfolge. Ein Test je Reihenfolge; mit dem alten Code bricht er ab wie auf GitHub. Rust stürzte dabei nicht
  ab, rief aber den Verbindungsmanager zweimal; auch das ist behoben. TypeScript hat kein QUIC.
- **CI26 Nach dem Push von `15d26cb` eine Prüfung rot, Rust unter Linux (2026-12-28):** `two_busy_nodes_do_not_stop_each_other` endete mit `502`. Der Test gab dem Schreiben nur 1 s;
  auf dem beschäftigten Rechner von GitHub nahm die Verbindung einmal länger nichts an. Nachgestellt unter Linux mit 0,4 Prozessoren: mit 1 s scheiterten 2 von 3 Läufen, mit 10 s und 20 s
  keiner von 10, es hängt also nichts. Der Test gibt jetzt in allen drei Sprachen 10 s; die Bibliotheken bleiben gleich.
- **CI27 Nach dem Push von `769694cb` eine Prüfung rot, `interop/run.ts`, Go mit Go in `pq` (2026-12-28):** Auf vier falsche Verbindungen folgt eine richtige, und die wurde abgewiesen. Seit
  „Fast data“ (0.187) sind es am selben Knoten elf Verbindungen hintereinander, erlaubt sind zehn in der Sekunde (9.2). Nach drei der falschen wartet der Knoten zufällig 0 bis 1 s (4);
  nur wenn alle drei Zeiten kurz sind, passen die elf in eine Sekunde. Nachgestellt mit elf schnellen: jedes Mal dieselbe Meldung, mit einer Pause davor nie. Die Prüfung wartet jetzt vor der
  richtigen Verbindung 1,1 s. Der Knoten verhält sich wie vorgesehen, an den Bibliotheken ändert sich nichts.
- **CI28 Nach dem Push von `8e4f1f33` eine Prüfung rot, `interop/new.ts`, „svc-rust started again for its new token“ (2026-12-28):** Der Service nahm sein neues Token wie vorgesehen im Lauf auf. Die Prüfung
  hatte einen Start falsch gezählt: Ein Rust-Service lauscht und antwortet, kurz bevor er „Listening on“ ausgibt. Kam diese Zeile des vorigen Starts spät, galt sie als die des nächsten, und der wirkliche
  Neustart danach als einer wegen des Tokens. Ein Start zählt jetzt erst, wenn `alligator dev` davor gemeldet hat, dass es baut.
  Beim Nachstellen gefunden, ein Fehler im Befehl: `node call` ohne Zulassung über QUIC wartete zweimal die Frist ab (zusammen 20 s) und sagte dann `421`, der Knoten schließe gerade. Der Knoten hatte die
  Verbindung geschlossen, die Frage nach dem Manifest endete mit `502`, und erst der Aufruf danach bekam `421` (5.6). Über TCP stand da immer schon `502` und „nicht zugelassen“. Jetzt meldet der Befehl das
  auch über QUIC, nach einer Frist (Test in `cli/tests/node_quic.rs`). Die Bibliotheken betrifft es nicht, dort endet der Aufruf schon mit dem Fehler des Manifests.
- **CI29 Bei den Tags der dritten Alpha drei Go-Tests je einmal rot (2026-12-28):** Derselbe Commit war kurz davor in allen 16 Prüfungen grün; die roten Teile wurden neu gestartet.
  `TestFirstMessageLooksAgain` (Windows): Go schloss die überzählige Verbindung eines Peers, bevor der Eintrag im Audit-Log stand, und der Test sah dazwischen nach. Jetzt kommt der Eintrag zuerst, wie an den
  anderen Stellen und wie in TypeScript und Rust. `TestSlowPeerAnswers` (Linux mit `-race`): Der Test ließ über `MaxWaiting` hinaus 65 Antworten zu, die der offenen Aufrufe. Auf einem langsamen Rechner sind
  dazu Antworten schon fertig, aber noch nicht eingereiht; gemessen bis zu 31 zugleich. Er lässt jetzt doppelt so viele zu. Beide je 60-mal mit wenig Rechenzeit gelaufen, ohne Fehler.
  Beim Neustart war dann `TestNodeCallEndsWith421AfterTheDeadline` (Windows) rot: Der Testknoten sagt `$goaway`, sobald er von einer Verbindung hört, und auf einem langsamen Rechner war der Aufruf schneller. Er
  antwortet darauf jetzt auch mit `421`. Der Nachbartest für `502` hatte unter Last denselben Fehler, zweimal. Danach 120 von 120 unter Last grün. An der Bibliothek ändert sich nur die Reihenfolge von Eintrag und Schließen.
- **CI30 Nach dem Push von `a74b4e0d` ein Test rot, `slow_servers`, Rust unter Windows (2026-12-28):** Die Suche in der DHT braucht darin auch ohne Last 3,0 s, erlaubt waren 3,5 s. Der Fehler, den der Test
  finden soll, kostet 6 s. Die Grenze liegt jetzt in allen drei Sprachen bei 5,5 s; mit dem alten Fehler schlägt der Test weiter an (6,0 s).
  Danach alle Go-Tests mit `-race` unter weit mehr Last als in der CI: drei weitere zu knapp. `TestBusyChecksAreLimited` zählt jetzt die geprüften Aufrufe (höchstens 8, mit dem
  alten Fehler 501), statt die Zeit zu messen, in TypeScript ebenso. `TestHoldsValidTokenIsLimited` fragt nach 12 statt 40 Methoden und gibt jeder Prüfung 200 statt 50 ms: Ab einem Fünftel davon zählt sie als teuer, und so lange brauchte unter Last schon eine normale. In `TestDHTVerifiedEnds` lief
  manchmal noch eine Prüfung, während die Uhr sprang; jetzt wartet der Test auf sie. Rust unter derselben Last: alle 811 grün.
- **CI31 Widerruf genau während der Prüfung in der DHT (2026-12-28, bei CI30 gefunden, behoben):** Mit `"verify"` nimmt ein Knoten nur auf, wer `node.dht.join` aufrufen darf. Kam der Widerruf zwischen der
  Prüfung dieses Rechts und der Aufnahme, blieb der andere trotzdem aufgenommen, bis sein Token endete, höchstens einen Tag. Go und Rust fragen beim Aufnehmen jetzt noch einmal; in TypeScript liegt nichts
  dazwischen. Methoden aufrufen konnte der andere damit nicht: Jeder Aufruf wird für sich geprüft. Am Protokoll ändert sich nichts.
- **CI32 Der Lauf in der Nacht rot, „Netzwechsel: A go“ (2026-12-28, behoben am 2026-12-29):** Nach einem Wechsel des Netzes gelang Hole Punching in den 240 s des Tests nicht, die Verbindung blieb beim
  Relay. Der Router von A kannte noch die alte Verbindung vom selben Port und schickte die neue deshalb falsch weiter. Wie lange er sie behält, hängt davon ab, ob das Ende der alten bei ihm ankommt:
  sonst bis zu 5 min nach dem letzten Paket, hier gemessen 132 s. Der zweite Versuch nach 3 min kam dann noch zu früh, und weil nur die ersten 3 min als „nach dem Wechsel“ galten, folgte der dritte
  erst nach 30 min. Jetzt sind es 6 min, der dritte Versuch kommt also nach etwa 6 min (NW3). SPEC 12.1, 0.193.
  Das reichte nicht: In der Nacht darauf scheiterte auch der dritte Versuch. Der Grund liegt nicht in Go (A), sondern bei B, das die alte Verbindung beendet. Es sagt `$goaway`, wartet und schließt; A
  gibt es unter der alten Adresse aber nicht mehr. Linux wiederholt dann rund 100 s lang, was nie bestätigt wurde. Mit Linux 6.6 (Docker Desktop) geht dabei auch das Ende (FIN) hinaus, und der Router
  von A vergisst die Verbindung nach rund 130 s. Mit 7.3 bleibt es hinter dem `$goaway` liegen: Der Router hält sie für offen, noch 5 min ab der letzten Wiederholung. GitHub läuft auf
  `ubuntu-26.04`, und die Zeiten im Log passen dazu. In einer kleinen VM mit 7.3 nachgestellt: Eintrag im Router weg nach 352 bis 401 s, dritter Versuch nach 385 bis 400 s, 3 von 5 Läufen rot wie auf GitHub.
  Jetzt endet eine Verbindung über TCP mit einem Reset, wenn die Gegenseite drei Wiederholungen nacheinander nicht bestätigt hat (Go `reset_linux.go`, Rust `reset.rs`; nur Linux sagt das). Das ist das harte
  Schließen aus 6.6, am Protokoll ändert sich nichts; wer nur langsam ist, bekommt weiter alles. Der Router vergisst die Verbindung damit nach 10 s, und der zweite Versuch nach gut 3 min gelingt:
  10 von 10 Läufen mit 6.6 und 7.3, in beiden Richtungen, alle nach rund 198 s.
  TypeScript braucht es nicht, es locht nie vom lauschenden Port aus. Der Test wartet wieder höchstens 240 s und prüft auch A Rust mit B Go; je ein Test in Go und Rust unter Linux. Ist B ein älterer Knoten,
  bleibt es bei 6 bis 7 min oder, wenn der dritte Versuch zu früh kommt, bei 30 min.
  Nach dem Push war der Netzwechsel auf GitHub grün (beide Richtungen, 198 s), die zwei neuen Tests aber rot: Ihr Paketfilter braucht dort Sonderrechte, lokal liefen sie als root. Sie nehmen jetzt
  `IP_MINTTL`, das jeder Benutzer setzen darf.
- **CI33 Derselbe Lauf, „keep sym: A rust hält B ts“ (2026-12-28, behoben):** A fand B 20 s lang nicht und wäre auch danach noch lange ohne Verbindung geblieben. Was zum
  Log passt: A fragte das Relay nach B, kaum dass B dort verbunden war. Da hatte B noch keine Reservierung, sein Record war also leer. Das Relay speicherte ihn und antwortete
  auf jede weitere Frage damit, bis er nach einer Stunde ablief. Dasselbe galt für jeden verbundenen Peer, dessen Adressen sich ändern. Jetzt fragt der Knoten einen verbundenen Peer
  neu, höchstens einmal in der Sekunde, und nimmt den gespeicherten Record nur, wenn keine Antwort kommt. Auf einem schnellen Rechner war die Reservierung immer vor der Frage
  da; die Tests stellen die Reihenfolge deshalb selbst her, in allen drei Sprachen. SPEC 7.1, 0.196.
- **CI34 Nach dem Push von `60999983` ein Test rot, `issued_token_is_accepted_and_attenuation_applies`, Rust unter Linux (2026-12-28):** Kein Fehler im Protokoll. Dauert eine Prüfung der Rechte 250 ms oder
  länger, prüft der Knoten für diesen Peer eine Sekunde lang nichts mehr und antwortet `429` (9.2, HL20). Der Rechner von GitHub stand bei der ersten Prüfung so lange still, die zweite galt damit als
  abgelehnt. Unter Last nachgestellt: 4 von 240 Läufen. Der Test setzt die Bremse jetzt vor jeder Frage zurück, wie `authorizer.rs` schon immer; ebenso die Tests mit mehreren Fragen in `token_rules`
  (Rust und Go). In TypeScript stellt keiner dieser Tests mehrere Fragen.
- **CI35 Der Lauf in der Nacht weiter rot, `limits classic: relay rust, host ts, guest go` (2026-12-29, behoben):** Mit CI32 kam der Lauf zum ersten Mal bis zu den Einladungen. Dort wies ein Relay in
  Rust einen Peer mit Recht mit `relay busy` ab, weil die Plätze für Gäste voll waren. Rust begann zu lesen, bevor es vermerkt hatte, dass die Tokens aus dem HELLO noch fehlen. Kam der erste
  Aufruf genau dann, stellte der Knoten ihn nicht zurück (8.7), und der Peer zählte als Gast. Einem echten Gast fehlte in derselben Lücke die Pause der Frist (8.10): Die Verbindung brach nach 10 s
  ab. Jetzt beginnt Rust erst danach zu lesen, wie Go und TypeScript schon immer. Zwei Tests in Rust halten den Start genau dort an (`start_access_tests.rs`) und scheitern mit
  der alten Reihenfolge; ein dritter prüft, dass eine beim Start geschlossene Verbindung ganz verschwindet. Lokal scheiterte vorher 1 von 24 Läufen, jetzt keiner von 96. Am Protokoll ändert sich nichts.
- **CI36 Drei Tests hingen am Tempo des Rechners (2026-12-29, behoben):** Nach dem Push von 0.210 waren zwei Teile rot, beide wegen des Tests. In TypeScript unter Linux: Seit RE9 zählt die Wartezeit bis
  zur nächsten Frage nach Widerrufen je Peer. Danach fragt die Verbindung, die zuerst nachsieht; der Test mit zwei Verbindungen wartete nur auf die erste. In Rust unter macOS: Ein Test über WebSocket gab
  der Gegenseite 150 ms zum Antworten, jetzt 1 s. Beides ist in allen drei Sprachen gleich geändert. Im nächsten Lauf kam ein dritter dazu, in TypeScript unter Windows: Ein Peer,
  der jede Verbindung als doppelt ablehnt, soll nur einmal je Sekunde gewählt werden. Der Test zählte die Verbindungen in 2,5 s, und auf dem langsamen Rechner war es erst eine. Jetzt misst er die Zeit
  von der ersten bis zur dritten, mindestens 1,5 s.
- **CI37 Der Vergleich der Verwaltung zählte einen Aufruf des Knotens mit (2026-12-30, behoben):** `interop/admin.ts` vergleicht die Antworten der drei Sprachen Byte für Byte, auch `open-calls` in
  `admin.peers`. Nach dem Verbinden fragt ein Knoten die Gegenseite selbst nach Widerrufen; war diese Frage noch offen, standen dort 2 statt 1. Das kann in jeder Sprache vorkommen, zuerst traf es Rust.
  Die Zahl stimmte, nur der Test war zu genau: Er verlangt jetzt mindestens einen offenen Aufruf.
- **CI38 Die Prüfung des DHT hing vom Datum ab (2026-12-30, behoben):** Im selben Lauf fand in `interop/dht-verify.ts` niemand den Knoten ohne Token in Rust, 20 s lang, auf jedem Rechner gleich. Er war gestartet,
  als er erst einen Server kannte, und sein Eintrag lag nur dort. Welche Server einem Eintrag am nächsten sind, wechselt mit dem Tag (blinder Schlüssel, 2.4), und an diesem Tag war der eine der drittletzte von zwölf:
  Die Suche endet nach den nächsten acht. Das Protokoll sieht das vor, nach einer Minute geht der Eintrag an die nächsten Server. Der Test stellt die Uhr jetzt wie der erste Teil um diese Minute vor.
- **CI39 Die Meldung „Gerät verloren“ konnte für immer verloren gehen (2026-12-30, behoben, SPEC 0.213):** Beim Testen für die vierte Alpha scheiterte `TestInviteDevices` in Go etwa jedes vierte Mal: Ein Kontakt
  hörte nie, dass ein Gerät verloren ist, und vertraute ihm weiter. Hatte er zwei Verbindungen, eine neue und eine, die schon zu Ende ging, nahm der Knoten die erste in der Liste. Auf der endenden kommt `421`, und
  jedes `4xx` außer `429` galt als Absage: Der Knoten strich die Meldung, statt es wieder zu versuchen. Rust und TypeScript hatten denselben Fehler, er ist so alt wie `421` selbst (Schritt 4f.1). Er traf alle
  drei Meldungen aus `invites/devices` (`node.devices.revoke`, `node.devices.lost`, `node.invite.gone`). Von außen auslösen konnte ihn nur, wer selbst eine Verbindung zum Kontakt beendet, also der Kontakt oder ein eigenes Gerät;
  der Dieb eines Geräts hatte höchstens Glück. Jetzt nimmt der Knoten keine Verbindung, die zu Ende geht, und `421` lässt die Meldung warten. Je ein Test in allen drei Sprachen (`invite_sync`) scheitert mit dem alten Code;
  `TestInviteDevices` lief danach 36-mal ohne Fehler. Alle anderen Stellen, die eine Verbindung wählen, verlieren nichts: Sie versuchen es beim nächsten Mal wieder.
- **CI40 Der Lauf in der Nacht rot, `limits pq: relay go, host rust, guest ts` (2026-12-30, behoben, SPEC 0.213):** Vier Gäste hinter derselben Adresse dürfen zugleich über ein Relay verbunden sein; der vierte
  bekam trotzdem `relay busy`. Im Profil `pq` verbindet sich ein Gast beim ersten Mal zweimal hintereinander: Die erste Verbindung holt nur den statischen Schlüssel (4.1) und wird abgebrochen. Ihr Ende und der
  Aufruf für die zweite kommen zusammen an, und das Relay gab den Platz in einem eigenen Ablauf frei. War der langsamer, zählte der Gast für einen Moment doppelt. In Go traf es 70 von 993 schnellen Aufrufen, im Docker-Netz
  1 von 24 Läufen; in Rust ist der Ablauf derselbe. Auch Peers mit dem Recht traf es, wenn sie den letzten Platz brauchten. Jetzt wartet ein Relay in allen drei Sprachen bis zu 500 ms auf einen freien Platz, bevor es ablehnt.
  Das hilft auch, wenn der Abbruch erst nach dem Aufruf kommt. Ausnutzen lässt sich das Warten nicht: Es belegt keinen Platz, und jeder Versuch zählt wie bisher vorher (10 pro Minute bei Gästen). Je ein Test in allen drei Sprachen.
- **CI41 `TestQUICQuietConnectionEndsAtOnce` in Go selten rot (2026-12-30, behoben, nur der Test):** Aufgefallen im Lauf zum Tag `go/v0.1.0-alpha.4`, unter Last nachgestellt (12 von rund 3100).
  Schließt die Gegenseite zuerst, meldet quic-go das Ende der Streams etwa eine halbe Millisekunde vor dem Ende der Verbindung, und der Test fragte dazwischen. Jetzt wartet er bis zu einer
  halben Sekunde; der Fehler aus QU4zq, eine ganze Sekunde, fällt weiter auf (nachgeprüft). Danach 2905 Läufe ohne Fehler. Die veröffentlichte Fassung ist davon nicht betroffen.
- **CI42 `notifies_begin_in_order` in Rust selten rot (2026-12-30, behoben, nur der Test):** Aufgefallen nach dem Push von `13601c78`, mit dessen Änderung hat es nichts zu tun. Bis `$fast` da ist, gehen schnelle
  `NOTIFY`s über den Stream, danach in Datagrammen, und die ersten davon können die letzten auf dem Stream einmal überholen (NO3, 5.7 erlaubt es). Nachgestellt in 3 von 465 Läufen, jedes Mal genau dieser Wechsel.
  Der Test lässt ihn jetzt zu: nur bei schnellen Nachrichten über QUIC, nur in einem Schub, und was überholt wurde, muss untereinander geordnet sein. Mit absichtlich vertauschten Datagrammen schlägt er weiter an.
  Der Test in Go wartet schon immer auf `$fast`.
- **CI43 Die Tests zur Suche im lokalen Netz waren knapp bemessen (2026-12-30, behoben, nur die Tests):** `around midnight …` in `js/src/mdns.test.ts` scheiterte einmal unter starker Last: Die Antwort musste in
  200 ms da sein. So stand es in allen drei Sprachen, auch in `node_keys` (300 ms). Erwartet ein Test eine Antwort, endet die Suche jetzt mit ihr, und die Frist von 20 s greift nur, wenn wirklich keine kommt; soll
  keine kommen, bleiben es 300 ms. Der Fehler selbst ließ sich mit 24 Prozessen zugleich nicht noch einmal auslösen (302 Läufe der alten Fassung). Ebenso der Test für wiederholte
  Fragen: In Go und Rust mussten alle fünf Antworten in 300 ms da sein (in Go einmal rot, als nebenher viel gebaut wurde); jetzt zählen die 300 ms erst ab der fünften, wie in TypeScript schon.
- **CI44 `a_relay_with_two_addresses` in Rust selten rot (2027-01-02, behoben, nur die Tests):** Aufgefallen nach dem Push von `9f750e3f`, mit dessen Änderung hat es nichts zu tun. Erwartet war eine Verbindung über QUIC, es
  kam eine über TCP. TCP beginnt 250 ms nach QUIC (12.1, 12.4), und auf einem Rechner, der so lange für den Handshake braucht, darf es gewinnen. Mit 40 Programmen zugleich nachgestellt: 4 von 40 Läufen rot, und aus demselben
  Grund `punches_over_quic` in 5 von 40. Gewinnt TCP erst nach seinen 250 ms, versucht es der Test jetzt mit frischen Knoten noch einmal, höchstens fünfmal. Danach je 80 Läufe ohne Fehler. Beginnt TCP absichtlich zuerst, werden
  die Tests weiter rot. Die Tests in Go setzen dasselbe voraus, fielen dort aber auch mit 110 Programmen zugleich nie auf, weil Go viel schneller rechnet als der Testbau in Rust; sie bleiben, wie sie sind.
- **CI45 Ein Token, das beim Verbinden dazukommt, zählte auf der neuen Verbindung nicht (2027-01-02, behoben, SPEC 0.221):** Im nächtlichen Lauf vom 2027-01-01 war `redeem pq: host go, guest go, relay go` einmal rot: Nach dem
  Einlösen einer Einladung über ein Relay bekam der erste Aufruf über die direkte Verbindung 10 s keine Antwort, dann `502`. 64 Wiederholungen blieben grün. Nachgestellt mit kleinen Wartezeiten an zwei Stellen, dann jedes Mal:
  Der Gast beginnt das Hole Punching, bevor er das neue Token abgelegt hat, also fehlt es im HELLO der direkten Verbindung. Sobald sie steht, endet die über das Relay. Zählt der Gastgeber die neue erst danach, war es für ihn die
  letzte, und er vergisst die Tokens des Gastes (8.5). Auf der neuen kennt er keines, und nach der Frist trennt er (8.10). Vorgelegt wurde ein neues Token bisher nur nach `admin.tokens.put` und dem Erneuern.
  - **Jetzt** legt ein Knoten es auch nach dem Annehmen einer Einladung auf allen offenen Verbindungen vor, und auf jeder neuen, was nicht in ihrem HELLO stand (`presentLate`). Dafür merken sich Rust und TypeScript, was das HELLO nannte:
    Ihre Liste der eigenen Tokens entsteht erst nach dem Handshake und enthielt das neue schon. Ein Gegen-Token lässt die Gegenstelle auf allen Verbindungen zu, nicht nur auf der einen.
  - **Nebenbei gefunden:** `admin.tokens.put` mit Root-ID legte das Token gar nicht vor, entgegen 8.7.
  - **Sicherheit:** Es sieht niemand mehr als vorher: dieselbe Auswahl je Gegenstelle wie im HELLO (EL26), und Fremde bekommen nichts (GZ14). Meist fehlt nichts, dann geht auch nichts hinaus.
  - **Tests** in allen drei Sprachen, ohne die Änderung rot: ein Token, das während des Verbindens kommt; eine zweite Verbindung, während der Gastgeber noch bestätigt, in beiden Richtungen; `admin.tokens.put` mit Root-ID.
- **CI46 Der Test zu „zu langsam“ ohne `queue` war knapp bemessen (2027-01-02, behoben, nur die Tests):** `paced items all arrive over TCP …` in `js/src/fast-pace.test.ts` war in 2 von 6 Läufen rot, während nebenher gebaut wurde. Er
  sendet, bis „zu langsam“ gemeldet ist, und erwartet dann ein verworfenes Item. Auf einem beschäftigten Rechner wartet aber schon das erste lange genug dafür. Jetzt sendet er, bis beides da ist; danach 96 Läufe ohne Fehler, bis zu
  12 zugleich. Dieselbe Stelle in Go und Rust ist ebenso geändert.

### AV Aktuelle Versionen und Reihenfolge der Sprachen (Entscheidungen des Nutzers, 2026-12-26)

- **AV1, Versionen:** Rust, Go und Node.js bleiben immer auf der aktuellen stabilen Version, auch als Mindestversion und in den Workflows
  von GitHub. Stand heute: Rust 1.101, Go 1.27 (1.27.5), Node.js 26 (Langzeitpflege seit 2026-10-28, vorher verlangten wir 24.12). Die Tests
  für TypeScript laufen damit unter Windows. In den Workflows installiert Rust weiter `stable`, Go richtet sich nach `go.mod`.
- **AV2, Befund:** Das Image `rust:1-alpine` hinkt einer neuen Fassung von Rust einige Tage hinterher; am 2026-12-26 hatte es noch 1.100.1,
  vier Tage nach 1.101. Verlangt die Bibliothek das neuere, baut die Docker-Vorlage von `alligator new` so lange nicht. Darum vor jeder
  Veröffentlichung nachsehen; die veröffentlichte `2.0.0-alpha.1` verlangt noch 1.89 und ist nicht betroffen. Auch die Treiber der
  Docker-Prüfungen ließen sich so nicht bauen; dort übergeht der Bau jetzt die Mindestversion (`interop/docker-drivers.ts`). Seit 2026-12-28
  macht es das Dockerfile eines neuen Services ebenso.
- **AV3, Reihenfolge:** In den Anleitungen und auf der Webseite kommt zuerst Rust, dann Go, dann Node.js (TypeScript): Befehle, Reiter,
  Tabellen, Listen und Sätze, in allen fünf Sprachen. „Mehrere Services“ zeigt den neuen Service jetzt in Rust und danach in Go
  und TypeScript. „Streams“ und „Lastverteilung“ haben ihren Code weiter nur in TypeScript.

### FP Fertige Programme des Befehls für jedes Linux (veröffentlicht 2026-12-27)

**Anlass:** die Frage des Nutzers, ob es mit `cargo-binstall` und GitHub fertige Programme für Alpine und andere Linux-Systeme
geben kann. Seit QU4.3 braucht die Bibliothek in Rust zum Bauen einen C-Compiler (`aws-lc`). Für den Befehl `alligator` geht es,
für die Bibliothek nicht: Eine Crate kommt immer als Quelltext. An der SPEC ändert sich nichts. Es wirkt erst mit dem nächsten
Tag `v2.…`, und den setzt nur der Nutzer.

| Nr. | Punkt | Lösung |
|---|---|---|
| FP1 | **Statisch statt je System:** Die Datei aus dem Ablauf der App braucht die glibc von Ubuntu 22.04 oder neuer und läuft nicht unter Alpine. | Zwei Programme mit musl, fest eingebaut: `alligator-x86_64-unknown-linux-musl` und `alligator-aarch64-unknown-linux-musl`. Gebaut im Image `rust:1-alpine`, ARM64 auf einem eigenen Rechner von GitHub (`ubuntu-24.04-arm`), ohne Cross-Compiler. Das Image hinkt hinterher (AV2, heute 1.100.1), darum holt `rustup` darin zuerst das aktuelle Rust. |
| FP2 | **Der Tag:** `cargo binstall` kennt nur die Version der Crate (`2.0.0-alpha.2`) und bildet daraus die Adresse. Der Tag der App heißt anders (`app/v0.2.0`). | Die Tags bleiben, wie sie sind. Zu `v2.x.y`, dem Tag der Crates, legt `release.yml` jetzt auch ein Release auf GitHub an, mit dem Befehl für Windows und die zwei Linux, Lizenzen und `SHA256SUMS`. Verworfen: die Nummer der App fest in `cli/Cargo.toml`. Erscheint der Befehl einmal ohne die App, bekäme man still den alten. |
| FP3 | **`cargo binstall alligator-is-cli@<Version>`** | Eintrag `[package.metadata.binstall]` in `cli/Cargo.toml`. Gibt es für ein System keine Datei (macOS), übersetzt es wie `cargo install`. Programme, die andere gebaut haben (QuickInstall), sind ausgeschaltet. |
| FP4 | **Langsamer unter hoher Last.** Statisch steckte auch die Speicherverwaltung von musl darin. Gemessen am 2026-12-27 mit und ohne `mimalloc` (Tabelle unten): bei vielen Aufrufen von mehreren Seiten und bei Streams rund viermal langsamer. | **Eingebaut** (Entscheidung des Nutzers: vor der nächsten Alpha messen, nur einbauen, wenn es klar schneller ist). Aus Alpine das Paket `mimalloc2-dev` (2.5.2, MIT), fremder C-Code, aber kein neues Crate. `-C link-arg` stellt es hinter musl, dann sind `malloc` und die anderen doppelt; darum ist `.github/mimalloc-cc.sh` der Linker, nur für das Programm selbst. **Speicher:** Mit den großen Seiten von Linux (2 MiB) brauchte ein leerer Knoten 79 statt 14 MiB. Das Skript schaltet sie ab, dann sind es 25, gleich schnell. |
| FP5 | **Lizenzen:** Im statischen Programm steckt die C-Bibliothek musl (MIT); sie steht in keiner `Cargo.lock`. | Von Hand eingetragen (`staticParts` in `ui/scripts/licenses/inside.ts`), Version 1.2.5, wie Rust 1.101 sie mitbringt. Bei einem neuen Rust nachsehen. |
| FP6 | **Von einem anderen System aus übersetzen** (beim Probebau für ARM64 gefunden 2026-12-27): `s2n-quic-platform` baut vorab kleine Testprogramme, um zu sehen, ob es `sendmsg` gibt, und kennt dabei `RUSTFLAGS` nicht. Lassen sie sich nicht binden, bricht der Bau der Bibliothek mit „`UnixMessage` is not implemented“ ab. | Den Linker mit allen Optionen als eigenes Programm angeben (`CARGO_TARGET_<Ziel>_LINKER`), nicht über `link-arg` in `RUSTFLAGS`. Der Ablauf auf GitHub baut auf dem Zielsystem und ist nicht betroffen. |
| FP7 | **Bei 2.0.0-alpha.3 fehlten zuerst die Linux-Programme** (2026-12-28): npm und crates.io waren draußen, da brach ihr Bau ab. `.github/mimalloc-cc.sh` war ohne Ausführrecht eingecheckt; Docker unter Windows gibt jeder Datei dieses Recht, darum fiel es beim Probebau nicht auf. | Das Skript hat das Recht jetzt. Der Bau hat einen eigenen Ablauf (`command.yml`), den der Lauf „Release“ aufruft und den man für einen vorhandenen Tag auch allein starten kann: `gh workflow run command.yml -f tag=v2.0.0-alpha.3`. Er nimmt den Code des Tags, der Tag bleibt, wo er ist. Die CI prüft den Linker bei jedem Push mit einem winzigen Programm. |

**FP4, gemessen 2026-12-27** mit `node interop/load-docker.ts load --allocator static|static-mimalloc --only rust` (i7-12700H, beide Knoten auf einem
Rechner):

| Messung | ohne | mit `mimalloc` |
|---|---|---|
| 64 Aufrufe zugleich, TCP / QUIC | 88 000 / 22 500 je Sekunde | 148 000 / 26 000 |
| je 64 von vier Gegenstellen, TCP / QUIC | 99 000 / 35 600 | 370 000 / 67 000 |
| Stream in Stücken von 60 KiB, TCP / QUIC | 178 / 134 MB/s | 670 / 457 MB/s |
| ein Aufruf nach dem anderen, neue Verbindungen | – | kein Unterschied |
| Speicher ohne Verbindung / nach Last von vier Gegenstellen | 14 / 16 MiB | 25 / 63 MiB (ohne große Seiten) |

**Ausprobiert 2026-12-26**, auf dem eigenen Rechner:

- **x86_64:** gebaut mit denselben Befehlen wie im Ablauf (9 Minuten mit zwei Jobs, 25 MB). Unter Alpine 3.25, Debian 13 und
  Debian 11, ohne Compiler, ohne Netz und als einfacher Benutzer: Hilfe, Root, Knoten auf `127.0.0.1`, `node methods`, sauberes
  Ende auf SIGTERM.
- **ARM64:** hier nur als Probe mit clang von x86_64 aus und ohne Optimierung gebaut, auf GitHub entsteht es auf einem ARM-Rechner.
  Derselbe Versuch unter Alpine mit `qemu-aarch64`: alles in Ordnung. Auf einem echten ARM-Rechner lief es noch nicht.
- **`cargo-binstall` 1.27** mit dem Eintrag aus `cli/Cargo.toml` gegen einen eigenen Server, der im Container als `github.com`
  antwortete: Ein Linux mit glibc nimmt das statische Programm, Windows und ARM64 finden ihre Datei, macOS findet keine.
- **Noch einmal 2026-12-27** mit dem Stand der Alpha `2.0.0-alpha.2`, in dem auch der Befehl QUIC benutzt: x86_64 ist jetzt 32 MB groß. Unter Alpine 3,
  Debian 11 und Debian 13, ohne Netz und als einfacher Benutzer, läuft je ein Knoten über TCP und einer nur über QUIC, `node peers` erreicht
  beide, sauberes Ende. ARM64 wieder nur als Probe im Emulator, mit demselben Ergebnis.
- **Der Ablauf auf GitHub** lief am 2026-12-27 zum ersten Mal und gleich ohne Fehler, ARM64 auf einem echten ARM-Rechner gebaut und dort unter Alpine und
  Debian gestartet.

**Am Tag der Veröffentlichung:** Das Release zu `v2.…` ist zuerst ein Entwurf, den nur der Nutzer sieht. Bis er ihn veröffentlicht,
übersetzt `cargo binstall`. Website und `docs/` nennen den Weg von selbst, sobald `VERSION` in `website/lib/install.ts` neuer ist
als `2.0.0-alpha.1`; seit der Veröffentlichung am 2026-12-27 ist diese Bedingung weg. In die READMEs kam die Zeile von Hand.
