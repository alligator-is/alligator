<!-- Translation of spec/SPEC.md, draft 0.111, git blob bf37452c9f56bb1db8db00e8bddfd41b35706235. The German original applies. To see what changed in it since: git diff bf37452c9f56bb1db8db00e8bddfd41b35706235 HEAD:spec/SPEC.md -->
# Alligator v2 – Specifica del protocollo (bozza 0.111)

Obiettivo: RPC peer-to-peer sicuro con **traffico minimo**, implementabile nativamente in
Rust, Go e JS/TS senza FFI. Successore di Alligator 1.x (secret-handshake +
box-stream + muxrpc + msgpack).

Componenti:

| Livello       | Scelta                                                       |
|---------------|--------------------------------------------------------------|
| Identità      | Ed25519 + chiave ML-KEM-768 statica (profilo `pq`), peer ID con prefisso multicodec, forma testuale base32 |
| Posizione     | Multiaddr (binario nel protocollo)                           |
| Distribuzione | record di indirizzi firmati (COSE_Sign1) con numero di sequenza |
| Handshake     | Noise `IK` (`Noise_IK_25519_ChaChaPoly_BLAKE2s`); nel profilo predefinito `pq` in più ML-KEM-768 per la riservatezza **e** l'autenticazione |
| Codifica      | CBOR (RFC 8949) con un modello di valori fisso (5.4), frame come sequenza CBOR (RFC 8742) |
| Modello di chiamata | una sola primitiva: argomenti, flusso di ingresso/uscita opzionale, risultato; più `notify` |
| Diritti       | token Biscuit (Datalog v3.0), verificati localmente, in cache per hash; root ibride con sigillo ML-DSA-65 |
| Metadati      | livelli di padding e traffico di copertura (sezione 5.3), ID oscurati nella discovery |
| Schema        | CDDL (RFC 8610), vedi Appendice C; schemi degli argomenti dei metodi in `$describe` (7.2) |
| Amministrazione | API di amministrazione, formato testuale dei token, file della chiave della root (sezione 11) |
| Connessioni   | gestore delle connessioni, raggiungibilità, relay, hole punching, bilanciamento del carico (sezione 13) |
| Protezione dei dati | impostazioni predefinite, periodi di conservazione, log pseudonimi, accesso e cancellazione (sezione 14) |
| Workflow      | opzionale, ancora aperto: collegare funzioni in un grafo e offrirle come nuovo metodo (sezione 12) |
| Sicurezza     | modello di minaccia, limiti e protezione post-quantistica nella sezione 9 |

Le parole chiave DEVE, DOVREBBE e PUÒ vanno intese come MUST, SHOULD e MAY nella RFC 2119.
La compatibilità con le chiavi e gli indirizzi di Alligator precedenti **non** è un obiettivo.

---

## 1. Identità

- Ogni nodo ha una coppia di chiavi Ed25519. Viene memorizzato solo il seed di 32 byte
  (permessi del file `0600`, oppure nel portachiavi del sistema operativo o cifrato con una
  passphrase; formato del file del seed in 11.4).
- Nel profilo `pq` ogni nodo ha in più una **coppia di chiavi ML-KEM-768 statica**
  (FIPS 203). Viene derivata dallo stesso seed, quindi il segreto resta uno solo:

  ```
  (d ‖ z)  = HKDF(seed, "alligator/2 mlkem", 64 byte)   ; HKDF come nella sezione 4.1
  (ek, dk) = ML-KEM-768.KeyGen_internal(d, z)
  ```

  Più precisamente: l'HKDF della specifica Noise con HMAC-BLAKE2s, chaining key = seed,
  ingresso = i byte dell'etichetta, due uscite di 32 byte ciascuna (`d`, poi `z`).
  Vettori di test in `vectors/identity.json`.

  ML-KEM è sicuro contro testi cifrati scelti (IND-CCA2). La chiave statica può quindi
  essere riutilizzata in modo permanente.
- **Peer ID** (binario), a seconda del profilo:

  | Profilo | Struttura | Lunghezza |
  |---|---|---|
  | `classic` | `0xED 0x01` (multicodec ed25519-pub) ‖ chiave pubblica Ed25519 | 34 byte |
  | `pq` | `0x81 0x80 0xC0 0x01` (varint, multicodec `0x300001`) ‖ chiave pubblica Ed25519 ‖ BLAKE2s-256(ML-KEM `ek`) | 68 byte |

  - Il codice `0x300001` si trova nell'area private-use della tabella multicodec e
    vale in modo permanente.
  - L'hash lega la chiave ML-KEM al peer ID. Chi riceve una chiave statica DEVE
    verificarla rispetto all'hash.
  - Altri prefissi DEVONO essere rifiutati finché non è specificato un ulteriore
    schema. Il prefisso consente un successivo cambio di algoritmo senza
    rottura del protocollo.
- Un peer ID DEVE essere rifiutato se la chiave pubblica non è codificata canonicamente
  (`y` ≥ p) o rappresenta un punto di ordine piccolo. Con il DH X25519, chiavi di questo
  tipo danno un risultato composto di soli zeri. DEVE essere rifiutato anche se la
  chiave ha una componente di torsione (`[L]A ≠ O`, L l'ordine del gruppo di base); questo
  vale anche per le root ID (8.11). Una chiave `a·B` generata correttamente non ne ha mai una.
- **Firme Ed25519** al di fuori di Noise e Biscuit (record di indirizzi 2, revoche
  8.8): la verifica segue la RFC 8032 senza cofattore, `[s]B = R + [k]A`. `s` DEVE essere
  minore di L, R e A DEVONO essere codificati canonicamente. Un'implementazione la cui
  libreria verifica solo con cofattore (ad es. noble in JS) DEVE richiedere in aggiunta che R
  non abbia componenti di torsione; insieme alla regola per le chiavi, tutti decidono allora
  allo stesso modo. R = elemento neutro è ammesso (`vectors/address-record.json`, `parse_valid`).
- I peer ID vengono sempre confrontati su tutti i byte, mai tramite la chiave X25519
  derivata. La mappa Edwards → Montgomery dipende solo da `y`, quindi
  `P` e `−P` danno la stessa chiave X25519. Chi possiede la chiave privata di `P`
  può dunque presentarsi anche come `−P`. Ciò è innocuo, perché i due ID possono
  appartenere solo allo stesso proprietario e i token sono legati al peer ID completo.
- **Forma testuale**: multibase `b` + base32 (RFC 4648, in minuscolo, senza padding),
  56 caratteri (`classic`) o 110 caratteri (`pq`). Univoca indipendentemente da
  maiuscole e minuscole. Come etichetta DNS (≤ 63 caratteri) va bene solo la forma `classic`.
  Il protocollo non ne ha bisogno: pkarr usa la chiave Ed25519, mDNS un
  ID oscurato (sezione 2). La forma testuale non ha una somma di controllo: un errore di
  battitura non porta mai a un altro nodo, ma solo a un errore. Circa 15 errori su 16 nella parte
  Ed25519 si notano già in lettura (regole sopra), uno nella parte hash alla connessione (4.1).
- Un nodo DOVREBBE usare un proprio seed per ogni rete (`appKey`). Altrimenti può essere
  riconosciuto attraverso reti diverse.
- La chiave Noise statica è derivata dalla chiave Ed25519
  (come in libsodium `crypto_sign_ed25519_*_to_curve25519`):
  - privata: `clamp(SHA-512(seed)[0..32])`
  - pubblica: Edwards → Montgomery (`u = (1+y)/(1−y)`)
  L'uso comune di una chiave per Ed25519 e X25519 è considerato sicuro
  (Thormarker 2021) ed è diffuso (libsodium, age).
- Le chiavi dei nodi sono **sostituibili**. La fiducia durevole è legata alle
  chiavi root dei token Biscuit (sezione 8). Un cambio di chiave significa:
  emettere un nuovo token e revocare quello vecchio.
- Le chiavi root DOVREBBERO essere conservate offline o in hardware. Nel profilo `pq` una
  root ha in più una chiave ML-DSA-65 (sezione 8.11). Le YubiKey possono custodire solo la
  parte Ed25519; la parte ML-DSA è conservata cifrata offline o in un HSM con
  ML-DSA. Una root valida per più nodi NON DEVE risiedere su un nodo.
  Per il caso di emergenza vedi la sezione 9.4.

### 1.1 Profili

| Profilo | Handshake | Dimensione dell'handshake |
|---|---|---|
| `pq` (**predefinito**) | `Noise_IK_25519_ChaChaPoly_BLAKE2s` + tre scambi ML-KEM-768 nei payload HELLO (sezione 4.1) | 4720 byte (chiave nota), al livello di metadati 1: 4994 byte |
| `classic` (opzione) | `Noise_IK_25519_ChaChaPoly_BLAKE2s` | 222 byte, al livello di metadati 1: 498 byte |

- Una rete usa esattamente un profilo. Il nome del profilo è nel prologue (sezione 4),
  quindi nodi con profili diversi non possono instaurare una connessione.
- `pq` protegge dai computer quantistici, e lo fa in modo ibrido: un attaccante deve violare
  sia X25519 sia ML-KEM.
  - **Riservatezza**, anche contro la decifratura successiva di traffico registrato
    («harvest now, decrypt later»), con forward secrecy.
  - **Autenticazione di entrambi i peer** tramite le loro chiavi ML-KEM statiche.
  - **Diritti**: le root firmano i token in aggiunta con ML-DSA-65 (sezione 8.11).
- Il costo aggiuntivo si ha solo all'instaurazione della connessione. Le chiamate e i tempi
  di inattività costano lo stesso in entrambi i profili.
- `classic` è pensato solo per reti i cui collegamenti sono molto limitati e i cui contenuti
  non devono restare riservati per anni.
- Nel profilo `classic` tutto è classico (Ed25519/X25519).
- Anche nel profilo `pq` il payload del 1º messaggio (HELLO_I con il peer ID
  dell'iniziatore) è cifrato solo in modo classico. Un futuro computer quantistico potrebbe
  quindi attribuire gli handshake registrati ai rispettivi iniziatori, ma non decifrare il
  contenuto della connessione.

## 2. Indirizzi e discovery

- La connessione avviene per **peer ID**. Gli indirizzi sono indicazioni sostituibili su dove
  un peer è raggiungibile al momento. Un peer può avere più indirizzi (IPv4, IPv6, LAN, relay).
- Gli indirizzi sono **Multiaddr**: nel protocollo in forma binaria, in configurazione e log
  come testo.

  ```
  /ip4/203.0.113.7/tcp/4239
  /ip6/2001:db8::7/udp/4239/quic-v1
  /dns/relay.example.net/tcp/443/tls/ws
  ```

- **Sottoinsieme di Multiaddr** (normativo): in binario un Multiaddr è una sequenza di parti
  composte da `varint(Code)` e valore; un valore senza lunghezza fissa è preceduto da
  `varint(Länge)`. Un varint è un LEB128 senza segno, codificato in forma minima e lungo al
  massimo 9 byte. Un Multiaddr ha almeno una parte e al massimo 512 byte. Codici e nomi
  sconosciuti DEVONO essere rifiutati, così come ogni scostamento dalle regole seguenti,
  nella forma binaria come in quella testuale:

  | Nome | Codice | Valore binario | Valore nel testo |
  |---|---|---|---|
  | `ip4` | `0x04` | 4 byte | decimale `a.b.c.d`, senza zeri iniziali |
  | `tcp` | `0x06` | 2 byte, big endian | 0–65535, decimale, senza zeri iniziali né segno |
  | `ip6` | `0x29` | 16 byte | IPv6 senza zona (`%…`) |
  | `dns`, `dns4`, `dns6` | `0x35`, `0x36`, `0x37` | lunghezza + nome | nome DNS secondo LDH: etichette di 1–63 caratteri composte da lettere, cifre e `-`, non all'inizio né alla fine di un'etichetta; in totale al massimo 253 caratteri, senza punto finale |
  | `unix` | `0x0190` | lunghezza + percorso (UTF-8, inizia con `/`, almeno 2 byte, nessun NUL) | il resto del testo a partire da `/`; solo come ultima parte |
  | `alg-relay` | `0x300003` | lunghezza + peer ID (valido secondo la sezione 1) | forma testuale del peer ID |
  | `tls` | `0x01c0` | nessun valore | nessun valore; solo immediatamente prima di `ws` (da 0.87) |
  | `ws` | `0x01dd` | nessun valore | nessun valore (3.1, da 0.87) |
  | `http-path` | `0x01e1` | lunghezza + percorso: 1–256 byte tra `A–Z a–z 0–9 - . _ ~ /`, senza `/` all'inizio o alla fine, nessun `//`, nessun segmento `.` e `..` | lo stesso percorso, ogni `/` come `%2F` (in lettura anche `%2f`, altrimenti nessun `%`); solo immediatamente dopo `ws` (da 0.87) |

  - **Forma testuale canonica**: testo → byte → testo produce sempre la stessa forma. `ip6` è
    scritto secondo la RFC 5952: minuscolo, zeri iniziali eliminati, la sequenza più lunga di
    almeno due gruppi a zero (a parità la prima) come `::`; IPv4-mapped come
    `::ffff:a.b.c.d`, altrimenti senza IPv4 incorporato (`::1.2.3.4` diventa `::102:304`).
    In lettura sono accettati anche lettere maiuscole, zeri scritti per esteso e IPv4
    incorporato (senza zeri iniziali). Si firma e si confronta sempre la forma binaria.
    `/wss` è letto come abbreviazione di `/tls/ws` e sempre scritto come `/tls/ws`;
    il codice `wss` (`0x01de`) in binario è sconosciuto (da 0.87).
  - **Ordine di `tls`, `ws`, `http-path`** (da 0.87): `tls` solo immediatamente prima di `ws`,
    `http-path` solo immediatamente dopo `ws`, `ws` solo immediatamente dopo `tcp` o `tls`,
    ciascuno al massimo una volta. Le violazioni non sono valide, nella forma binaria come in
    quella testuale.
  - **Selezionabili** per la connessione sono `<ip4|ip6|dns|dns4|dns6>/tcp/<port>`,
    `/unix/<pfad>` (trasporto locale, 11.1), WebSocket
    `<ip4|ip6|dns|dns4|dns6>/tcp/<port>/ws` o `…/tcp/<port>/tls/ws`, ciascuno opzionalmente con
    `/http-path/<pfad>` (3.1, da 0.87), e gli indirizzi relay: ognuna di queste forme TCP o
    WebSocket seguita da `/alg-relay/<peer-id>` (13.3, da 0.74; tramite WebSocket da 0.87).
    `dns4` e `dns6` risolvono rispettivamente solo IPv4 o IPv6. Le altre forme sono leggibili,
    ma vengono saltate quando si tenta la connessione. Un browser usa solo le forme WebSocket
    (3.1).
  - **Più indirizzi** (Happy Eyeballs, come nella RFC 8305): un iniziatore prova gli
    indirizzi selezionabili nel loro ordine, gli indirizzi relay solo dopo tutti quelli diretti.
    Il tentativo i inizia 250 ms dopo il tentativo
    i−1, oppure subito se tutti i tentativi in corso sono falliti. Vince il
    primo handshake completo con HELLO. Un indirizzo a cui risponde un peer diverso
    è un fallimento (Noise IK verifica la chiave statica). I restanti
    tentativi DOVREBBERO essere interrotti; una connessione che si instaura comunque in
    seguito DEVE essere chiusa. Eccezione (dalla 0.108): se vince una via attraverso un
    relay, i tentativi diretti già avviati POSSONO proseguire fino alla loro scadenza
    dell'handshake. Se uno riesce, secondo 5.2 viene preferito e la connessione tramite il
    relay viene dismessa (13.1). Il gestore delle connessioni ordina in anticipo gli indirizzi
    provenienti dalle sue fonti e dà alle vie dirette un vantaggio maggiore su quelle tramite
    un relay (13.1).
  - Per questo le implementazioni non hanno bisogno di una libreria Multiaddr. I codici
    provengono dalla tabella multicodec (`alg-relay` dall'area per uso privato); `unix`
    è compatibile con `go-multiaddr`. I vettori sono in `vectors/multiaddr.json`.

- **Record di indirizzi**: ogni peer pubblica i propri indirizzi firmati.

  ```
  address-record = COSE_Sign1 (untagged) = [protected, {}, payload, signature]
  protected    = bstr .cbor {1: -8}                       ; alg: EdDSA
  payload      = bstr .cbor [peer-id, seq: uint, [* multiaddr-bytes], ttl: uint, ? static-ek]
  external_aad = "alligator/2 addr"                  ; non viene trasmesso
  signature    = Ed25519(chiave di peer-id, Sig_structure)   ; RFC 9052 §4.4
  ```

  - Un destinatario DEVE verificare la firma con la chiave ricavata da `peer-id` (regola per le
    firme Ed25519 in 1) e accettare un record solo se `seq` è maggiore di quello
    del record memorizzato.
  - **Solo Ed25519, anche nel profilo `pq`**: un record falsificato può soltanto dirottare verso
    un indirizzo falso (DoS). Lì l'handshake fallisce, perché al falsario manca la chiave ML-KEM
    privata del peer (4.1). Una firma con ML-DSA-65 richiederebbe, chiave pubblica compresa,
    poco più di 5 KB e non entra in una voce pkarr (1000 byte). Vedi 9.6.
  - **Forma stretta** (DEVE, altrimenti l'intero record non è valido): senza tag 18; protected
    esattamente `a1 01 27`; unprotected vuoto; firma di 64 byte; record e payload
    codificati deterministicamente (identici byte per byte se ricodificati, un numero in
    virgola mobile non è valido); payload con 4 o 5 elementi; `peer-id` valido secondo 1; ogni
    indirizzo un Multiaddr valido secondo il sottoinsieme sopra; `static-ek` solo nel
    profilo `pq`.
  - `seq` è il tempo Unix di creazione in millisecondi, al massimo 2^53−1. Questo
    sopravvive ai riavvii senza un contatore memorizzato. Un nodo prende
    `seq = max(jetzt, letzte eigene seq + 1)`, affinché un orologio messo indietro non renda
    obsoleti i suoi record. `ttl` è in secondi, da 1 a 604 800 (7 giorni). Il
    record è valido fino a `seq + ttl·1000` (ms) incluso; in seguito, e se `seq` è
    più di 5 min (300 000 ms) nel futuro, DEVE essere scartato.
  - Un record ha al massimo 16 indirizzi e, senza `static-ek`, è grande al massimo 1 KB:
    la sua lunghezza, con `static-ek` meno 1187 byte (lo `static-ek` come `bstr`), è
    al massimo 1024. I record più grandi DEVONO essere scartati.
  - **Archivio**: per ogni peer ID il record valido con il `seq` più alto. Esiti
    dell'inserimento: `ok`, `known` (è memorizzato esattamente questo record), `old` (`seq` non
    maggiore; a parità di `seq` resta il primo), `expired`, `future`, `invalid`.
    I record scaduti vengono eliminati alla lettura. Se l'archivio è pieno (DOVREBBE contenere
    al massimo 10 000 voci), esce la voce che scade per prima, a parità
    quella con il peer ID minore.
  - Un record può contenere qualsiasi Multiaddr valido. Il filtraggio avviene alla
    pubblicazione (vedi sotto: indirizzi LAN solo tramite mDNS) e quando ci si connette a
    indirizzi altrui.
  - Nel profilo `pq` il record PUÒ contenere la chiave ML-KEM statica (`static-ek`,
    1184 byte). In tal caso al primo contatto non serve richiedere la chiave
    (sezione 4.1). Il destinatario DEVE verificarla rispetto all'hash nel peer ID.
  - I record distribuiti tramite `$lookup` o pkarr contengono solo indirizzi
    dell'ambito `public` (tabella sotto, inclusi gli indirizzi relay). Gli indirizzi LAN
    (RFC 1918, IPv6 ULA, link-local) sono annunciati solo tramite mDNS. Così un record non
    rivela nulla sulle reti interne.
  - L'`external_aad` separa queste firme da altre firme della stessa
    chiave (revoche, blocchi Biscuit).
- **Ambiti degli indirizzi** (normativo, vettori `vectors/lookup.json`, 34 casi). È decisiva
  la prima parte del Multiaddr; IPv4-mapped (`::ffff:a.b.c.d`) conta come
  l'indirizzo IPv4:

  | Ambito | Indirizzi |
  |---|---|
  | `unspecified` | `0.0.0.0/8`, `::` |
  | `loopback` | `127.0.0.0/8`, `::1`, `localhost` e `*.localhost` (RFC 6761) |
  | `multicast` | da `224.0.0.0` in poi (multicast, `240.0.0.0/4`, broadcast), `ff00::/8` |
  | `lan` | `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `fc00::/7`, `fe80::/10`, `local` e `*.local` |
  | `local` | `unix` |
  | `public` | tutto il resto, anche `alg-relay`, `100.64.0.0/10` (CGNAT) e `fec0::/10` |

- **Record proprio**: i suoi indirizzi sono in `announce` (11.4); senza `announce` sono
  gli indirizzi pubblici di `listen`. Un nodo dietro NAT o su `0.0.0.0` specifica
  `announce`. `seq = max(jetzt, letzte eigene seq + 1)`, `ttl` DOVREBBE essere 3600 s. Il nodo
  ricrea il record quando gli indirizzi cambiano e quando sono trascorsi ¾ del `ttl`,
  e lo inserisce anche nel proprio archivio. `static-ek` per impostazione predefinita non vi è
  incluso (1187 byte in più per risposta; la chiave arriva al primo contatto, 4.1).
- **Connessione a indirizzi altrui**: gli indirizzi dei record che un nodo ha ricevuto tramite
  `$lookup` o pkarr DEVONO essere scartati se si trovano negli ambiti `loopback`,
  `unspecified`, `multicast` o `local` (`unix` punta sempre al proprio
  computer). Altrimenti un attaccante potrebbe indirizzare i nodi verso i loro stessi servizi
  locali. I tentativi di connessione per IP di destinazione DOVREBBERO essere limitati
  (sezione 9.2).
- **Ticket** (da condividere, ad es. per bootstrap, configurazione o codici QR):
  `"alg1" ‖ base32(CBOR [peer-id, [0*16 multiaddr-bytes], ? static-ek])`.
  - base32 come per il peer ID (RFC 4648, senza padding, bit di riempimento a zero); viene
    generato in minuscolo, in lettura maiuscole e minuscole sono indifferenti. Gli spazi
    bianchi prima e dopo il ticket sono ignorati, quelli al suo interno lo rendono non valido.
  - **Forma stretta** (DEVE, altrimenti il ticket non è valido): CBOR deterministico
    (identico byte per byte se ricodificato), array con 2 o 3 elementi, `peer-id` valido
    secondo 1, al massimo 16 indirizzi e ciascuno un Multiaddr valido secondo il
    sottoinsieme sopra, `static-ek` solo nel profilo `pq` e corrispondente al peer ID. Senza
    `static-ek` i byte CBOR sono lunghi al massimo 1024 byte (con `static-ek` meno 1187, come
    per il record).
  - Dimensione (seed 1, un indirizzo IPv4 e uno DNS): `classic` 118 caratteri, `pq` 172,
    `pq` con `static-ek` 2 072; il solo peer ID 65 o 119.
  - **Codice QR**: il ticket DOVREBBE essere codificato in maiuscole in modalità alfanumerica
    (`ALG1`, A–Z, 2–7; 5,5 invece di 8 bit per carattere) e senza `static-ek`. Allora basta
    la versione 5 o 7 (correzione d'errore M); con `static-ek` sarebbe la versione 31. La
    chiave viene richiesta dal destinatario al primo contatto (5).
  - Se un peer è reperibile tramite discovery, basta il solo peer ID.
- **Invito** (da 0.81, PLANUNG 68, EL5–EL8, EL14): un ticket senza `static-ek` più
  codice monouso, scadenza e flag, da trasmettere come codice QR o link:
  `"ali1" ‖ base32(CBOR [[peer-id, [0*16 multiaddr-bytes]], code, expires, flags, ? net])`.
  - base32, maiuscole/minuscole e spazi bianchi come per il ticket. Il prefisso `ali1`
    indica che contiene un segreto; un lettore di ticket rifiuta `ali1`, un
    lettore di inviti `alg1`.
  - **Forma stretta** (DEVE): CBOR deterministico, array con 4 o 5 elementi; il
    primo è il ticket come array formato esattamente da `peer-id` e al massimo 16 indirizzi
    (secondo le regole del ticket, senza `static-ek`: il peer ID lega già la chiave, 4.1);
    `code` esattamente 16 byte; `expires` (tempo Unix in secondi) e `flags` interi fino a
    2^53 − 1; `net` (l'`appKey`) da 1 a 256 byte UTF-8; al massimo 1024 byte di CBOR. Il
    profilo risulta dalla lunghezza del peer ID. La scadenza è verificata solo da chi
    riscatta l'invito.
  - `flags`: bit 0 `confirm`, bit 1 `mutual`, bit 2 `device`; i bit sconosciuti vengono
    ignorati e si conservano nella ricodifica.
  - **Dimensione**: strumenti e librerie DEVONO generare inviti di al massimo 300 caratteri
    (QR versione 10, correzione d'errore M, modalità alfanumerica). Gli indirizzi vengono
    inseriti nell'ordine dei candidati finché ci stanno; uno troppo lungo viene
    saltato. Se l'invito non ci sta nemmeno senza indirizzi (ad es. a causa di `net`),
    è un errore, non un troncamento. Seed 1: `classic` solo peer ID 104 caratteri, con
    relay 182; `pq` solo peer ID 158, con IPv4 172, con relay (relay nel profilo `pq`) 291.
  - **Link**: un'applicazione antepone un proprio prefisso (`meinchat://invite/ali1…`);
    comando e app usano `alligator://invite/ali1…`. In un URL `http(s)` l'invito
    si trova solo nel frammento dopo `#`, mai nel percorso o nella query (andrebbero
    al server). In lettura: se il testo contiene `://`, vale la parte dopo `#`, altrimenti
    quella dopo l'ultimo `/`; un URL `http(s)` senza `#` non è valido. Il testo nudo
    funziona sempre.
  - **Codice**: 16 byte dal CSPRNG. Chi invita memorizza solo
    `code-hash = BLAKE2s-256(key = code, "alligator/2 invite")`; `id` = i primi 8 byte
    di questo come 16 caratteri esadecimali (elenchi, audit log).
  - **Numero di confronto**: `sas = uint32be(BLAKE2s-256(key = code, "alligator/2 invite sas"
    ‖ peer-id-A ‖ peer-id-B)[0..4]) mod 1 000 000` con A chi invita e B chi
    riscatta, mostrato come sei cifre in due gruppi (`012 345`).
  - Vettori: `vectors/invite.json`.
- **Inviti presso chi invita** (da 0.83, PLANUNG 68, EL2, EL4, EL5, EL13, EL18):
  - Solo con `invite` in `node.json` (11.4). Allora il nodo ha una propria
    **root degli inviti**: seed in `invites/root.seed` accanto a `node.json` (64 caratteri
    esadecimali, `0600`, creato al primo avvio con `invite`, mai sovrascritto), da cui la root
    come in 8.1. Non è la chiave propria del nodo. Il nodo se ne fida implicitamente, ma
    solo come root con ambito `{"prefixes": [], "groups": invite.groups}`, cioè solo su
    questi gruppi (8.12, da 0.96; prima 8.5 dalla 0.82); non compare in `roots` né in
    `admin.roots.ls`, e il nodo ne accetta le revoche come quelle di ogni root (8.8).
    Gli altri nodi la registrano con `admin.invites.root` e `admin.roots.add`. Senza
    `invite` il nodo non carica il file, che però resta dov'è.
  - **Creazione** (`admin.invites.create`, 11.1): il nodo verifica gli input, estrae
    il codice, crea il record di dati e restituisce il testo; in seguito il codice non
    è più recuperabile. Indirizzi: con raggiungibilità `private` o `unknown` (13.2) prima i
    relay con una prenotazione attiva (13.3), poi gli indirizzi del proprio record, poi gli
    indirizzi di ascolto vincolati (bind) esclusi `0.0.0.0` e `::` (dalla 0.107; altrimenti un
    nodo nella LAN o su 127.0.0.1 senza `announce` non ne ha nessuno), senza duplicati, tanti
    quanti ne stanno in 300 caratteri. `device` imposta anche `mutual`; con `net` o `device`
    vi è incluso l'`appKey`.
  - **Record di dati** `invites/<id>` (`invite-record`, Appendice C): `code-hash`, gruppi,
    utilizzi rimanenti, `expires`, `valid-s`, `flags`, `anywhere`, momento della creazione,
    nota e `net` (ciascuno `null` se vuoto) e i riscatti; **mai il codice**.
    CBOR deterministico, scritto tramite un file temporaneo e una ridenominazione. In
    lettura vale la forma stretta (identico byte per byte se ricodificato, tipi e lunghezze
    come nell'Appendice C) e il nome DEVE essere l'`id` del `code-hash`; un record di dati
    diverso viene ignorato. Se l'invito è scaduto o esaurito e nessun token di un
    riscatto è ancora valido, il nodo cancella il record di dati (al più tardi in occasione di
    `admin.invites.ls`).
  - **Token** di un riscatto (dalla root degli inviti): blocco authority in questo
    ordine `holder(hex:B);`, per ogni gruppo `group("g");`,
    `check if time($t), $t < jetzt + valid-s;` e, senza `anywhere`,
    `check if node(hex:A);` con il peer ID di chi invita. Dopo l'emissione, la
    verifica preliminare (8.2), nel profilo `pq` il sigillo (8.11). Il nodo firma le revoche
    con la stessa root degli inviti (8.8, nel profilo `pq` entrambe le firme).
  - **Riscatto** (da 0.84, PLANUNG EL9–EL12, IE1–IE6): B si connette ad A (come in D4,
    nel profilo `pq` al primo contatto con richiesta della chiave statica, 4.1) e chiama
    `$invite [code]` (7.1), anche prima dell'ammissione. A verifica in quest'ordine:
    argomenti (`400`), freni (9.2, `429`), ricerca del `code-hash` e confronto in tempo
    costante, scadenza, utilizzi, conferma. Ogni rifiuto è `ERROR 403` con il
    testo `invite`; il motivo è indicato solo nell'audit log (9.3). Per un invito con
    `confirm`, A attende la conferma (vedi sotto). Poi A emette il token, scala un
    utilizzo, registra il riscatto (peer ID, momento, numero di confronto,
    `until`, token) nel record di dati e risponde `[root-id, token-result]`. Due
    riscatti simultanei dello stesso invito si escludono a vicenda. Se lo stesso
    peer ID chiama di nuovo mentre il suo riscatto è nel record di dati e non è scaduto,
    riceve il suo ultimo token senza un nuovo utilizzo, anche dopo la scadenza o l'ultimo
    utilizzo (connessione interrotta). Il nuovo token vale subito come presentato (8.7):
    A lo mette nel proprio archivio, e B è ammesso. Mentre `$invite` è in corso, la
    scadenza dell'ammissione è sospesa (8.10). Il codice non compare mai nell'HELLO.
  - **Accettazione** presso B (da 0.84, PLANUNG EL16, IE7–IE9; `acceptInvite` /
    `AcceptInvite` / `accept_invite`, `admin.invites.accept`): leggere il testo, confrontare
    `net` con il proprio `appKey`, connettersi ad A, `$invite`, poi B verifica da sé il token:
    verifica preliminare (8.2), firma Ed25519 con la chiave ricavata dalla root ID, nel
    profilo `pq` `root-pq-key` rispetto all'hash nella root ID e il sigillo, `holder` =
    proprio peer ID. B lo mette in `held/` con il file di accompagnamento
    `held/<token-ref>.root` (11.4). L'authorizer di B non apprende la root degli inviti: il
    token non consente nulla presso B. Il risultato indica il numero di confronto e se A ha
    ricevuto un contro-token (da 0.85).
  - **Conferma** (da 0.85, PLANUNG EL14, IC2–IC5): con il bit `confirm`, dopo la verifica di
    scadenza, utilizzi e `back`, A attende una persona, al massimo 110 s (cioè
    entro la scadenza sospesa, 8.10). Il riscatto in attesa è mostrato da
    `admin.invites.pending` e dall'hook della libreria (`onInvite` / `OnInvite` /
    `on_invite`) con nota, peer ID di B, gruppi e numero di confronto; B mostra lo stesso
    numero. Vale la prima decisione (hook o `admin.invites.confirm`). No, nessuna
    risposta o la fine della connessione: `ERROR 403` `invite`, audit `declined <id>`,
    nessun utilizzo consumato. Dopo il sì, A rilegge il record di dati e verifica ancora una
    volta scadenza e utilizzi. Lo stesso peer ID, di nuovo, non richiede conferma.
  - **Contro-invito** (da 0.85, PLANUNG EL15, IC1, IC6, IC7): se l'invito ha il bit
    `mutual` e B specifica `back-groups` (da 1 a 4 gruppi tra i propri
    `invite.groups`), B emette con la propria root degli inviti un token per A (questi
    gruppi, `node` = B, 90 giorni), lo mette in un record di dati a sé in `invites/` (bit
    `mutual`, nessun utilizzo, codice mai mostrato) e lo invia insieme come
    `back = [root-id, token-result]`. A lo verifica come `admin.tokens.put` con root ID
    (holder = A; errori `ERROR 400` `back rejected: <grund>`, senza utilizzo) e dopo
    l'emissione lo mette in `held/` con `.root`. Senza il bit, A ignora `back`, e B non ne
    invia. Se il riscatto fallisce, B revoca subito un contro-token appena emesso;
    in caso di successo B lo aggiunge per A nell'authorizer e nell'archivio, A è subito
    ammesso sulla connessione e può chiamare i gruppi presso B.
  - **Revoca** di un riscatto (da 0.84, `admin.invites.revoke`, PLANUNG EL18, IE10):
    per ogni token una voce con la root degli inviti (`seq` successivo al più alto noto,
    `until` del riscatto), subito nell'archivio e nell'authorizer, anche per le connessioni
    aperte; in seguito il riscatto viene rimosso dal record di dati.
  - **Rinnovo** (da 0.86, PLANUNG EL17, IR1–IR6): `node.invite.renew [? token-ref]`
    (ID 66, kind 0) esiste solo su un nodo con `invite`; ogni peer ammesso può
    chiamarlo senza un diritto proprio (come `node.nat.*`, 13.2). A cerca un riscatto del
    chiamante non ancora scaduto (con `token-ref` quello con questo token, altrimenti
    quello dovuto che termina per primo), e rinnova solo se resta al massimo un terzo di
    `valid-s`: `(until − jetzt) · 3 ≤ valid-s`. Altrimenti `ERROR 403` `no
    redemption` (anche per token di altre root, dopo revoca e cancellazione) o `not
    due`; altri argomenti `ERROR 400` `[? token-ref]`. Il nuovo token ha gli stessi
    gruppi e check e la scadenza adesso + `valid-s`; il riscatto conserva il token
    precedente e quello nuovo (quelli più vecchi a quel punto sono scaduti) e il nuovo
    `until`, così che una revoca colpisca entrambi. Vale subito come presentato (8.7), audit
    `invite` `renew <id>`, risultato `[root-id, token-result]`.
  - **Rinnovo presso B** (da 0.86, PLANUNG EL17, IR5, IR6): al momento dell'accettazione B
    annota in `held/<token-ref>.from` (11.4) da chi e quando ha ricevuto il token. Ogni
    10 minuti B rinnova ogni token di questo tipo il cui tempo residuo è al massimo un terzo
    di quello che aveva, se in quel momento è aperta una connessione con il nodo che ha
    invitato (B non ne instaura una apposta), al massimo una volta per token e ora. B verifica
    il nuovo token come all'accettazione, lo salva con `.root` e `.from` e rimuove quello
    vecchio. A mano: `renewInvites` / `RenewInvites` / `renew_invites`.
  - **Dispositivi propri** (da 0.94, PLANUNG EL23, IG1–IG4): ogni dispositivo mantiene la
    propria root degli inviti. Un invito con il bit `device` (imposta `mutual`, `net`
    e `anywhere`) richiede `back` (altrimenti `ERROR 400` `device needs back`); B stesso ha
    bisogno di `invite` e invia sempre un contro-token con tutti i propri `invite.groups`,
    senza `check if node`, 90 giorni. Dopo il successo ciascuno inserisce in `roots` la
    root ID dell'altro con il proprio `invite.groups` come ambito (come `admin.roots.add`,
    11.1) e memorizza l'altro dispositivo in `invites/devices` (11.4). `$invite` e
    `node.invite.renew` aggiungono `devices`, i peer ID degli altri dispositivi propri non
    persi (solo se ce ne sono); B li scrive in `held/<ref>.from`.
    Non appena esistono dispositivi propri, `anywhere` è il valore predefinito dei nuovi inviti.
  - **Rinnovo presso un altro dispositivo** (da 0.94, PLANUNG EL24, IG5, IG11): se il
    chiamante non ha un riscatto presso L, ma indica `token-ref`, L rinnova un token
    presentato proveniente dalla root di un dispositivo proprio non perso, se resta al massimo
    un terzo della scadenza più lunga (90 giorni), con la **sua** root: i gruppi del token,
    nella misura in cui sono negli `invite.groups` di L, `anywhere`, 90 giorni, in un record
    di dati a sé. B interroga prima il nodo che ha invitato, poi gli altri dispositivi da
    `.from`, ciascuno attraverso una connessione aperta; un altro dispositivo risponde con la
    propria root ID.
  - **Revoca congiunta** (da 0.94, PLANUNG EL24, IG6, IG10): dopo
    `admin.invites.revoke` ogni dispositivo proprio non perso riceve
    `node.devices.revoke [peer-id]` (ID 75) per ogni peer revocato che non è un dispositivo
    proprio; esso revoca tutti i riscatti di quel peer (risultato il numero delle
    voci). Solo i dispositivi propri non persi possono chiamarlo, altrimenti `ERROR 403`
    `not an own device`. Le notifiche passano solo su connessioni aperte (il nodo non ne
    instaura apposta): subito, a ogni nuova connessione e ogni 10 minuti, al massimo
    10 s ciascuna; il successo o un `4xx` diverso da `429` le conclude, altrimenti restano in
    `invites/devices`. A mano: `syncInvites` / `SyncInvites` / `sync_invites`.
  - **Dispositivo perso** (da 0.94, PLANUNG EL25, IG7, IG8): `admin.invites.lost [peer-id]`
    (ID 78) su un altro dispositivo lo contrassegna come perso, toglie la sua root da
    `roots` e da `held/` i token propri di quella root, revoca tutti i riscatti del
    dispositivo e lo comunica agli altri dispositivi con `node.devices.lost [peer-id]`
    (ID 76; lì avviene lo stesso, senza ulteriore inoltro) e a ogni contatto proprio con
    `node.invite.gone [peer-id]` (ID 77). Un contatto accetta la notifica solo se un
    gruppo `.from` (nodo che ha invitato con `devices`, senza `lost`) contiene il chiamante e
    la destinazione, altrimenti `ERROR 403` `not a device of your inviting node`; poi revoca
    i propri riscatti della destinazione (il suo contro-token) e la registra in `.from` come
    `lost`. Un dispositivo perso in seguito non può più notificare nulla. Limite: un
    dispositivo conosce solo i propri contatti.
  - Vettori: `records` e `invalid_records` in `vectors/invite.json`.
- **Chiave di rete** per la discovery oscurata: `k_net = BLAKE2s-256(key =
  "alligator/2 net", UTF-8(appKey))`. Protegge solo finché l'`appKey` è segreto.
- La **discovery** ha quattro fonti. Il gestore delle connessioni le interroga
  contemporaneamente (13.1); i numeri non sono un ordine di precedenza:
  1. la rubrica locale degli indirizzi (cache dei record di indirizzi),
  2. mDNS nella LAN (solo con `mdns`, disattivato per impostazione predefinita, 11.4; vettori `vectors/mdns.json`). Al posto del peer ID compare ovunque un
     **ID oscurato** che cambia ogni giorno:
     `bid = base32(BLAKE2s-128(key = k_net, "mdns" ‖ peer-id ‖ uint32be(Tag)))` con
     `Tag = floor(Unix-Zeit / 86400)` (26 caratteri, minuscoli). Gli estranei senza `appKey`
     vedono solo valori casuali.
     - **Domanda**: chi cerca `P` invia da una porta UDP qualsiasi a
       `224.0.0.251:5353` un messaggio con ID casuale e tre domande per
       `<bid>._alligator._tcp.local`, tipo SRV, classe IN con bit QU: `bid` di oggi,
       di ieri e di domani (in quest'ordine). Senza risposta le ripete dopo 1 s
       e rinuncia dopo 3 s.
     - **Risposta**: un nodo risponde solo a una domanda sul suo `bid` di oggi
       (tipo SRV o ANY, classe IN; non a risposte, opcode ≠ 0 o `TC`), e precisamente
       in unicast all'IP e alla porta del mittente (come «legacy unicast», RFC 6762 6.7):
       stesso ID, flag `0x8400`, la domanda ripetuta, un record SRV con la porta TCP e il
       target `<bid>.local` nonché un record A/AAAA ciascuno per esso, TTL 10 s, senza
       compressione dei nomi. Non ci sono nomi TXT, PTR o di host né annunci
       non richiesti: chi non sta già cercando il nodo non vede nulla nella
       LAN. Un nodo DOVREBBE inviare al massimo 20 risposte al secondo.
     - **Indirizzi** nelle risposte e in lettura: senza quelli non specificati, multicast e
       IPv6 link-local (non selezionabili senza zona); loopback solo se la domanda o la
       risposta è arrivata via loopback; senza duplicati, al massimo 16. Con `listen` su
       `0.0.0.0` o `::` il nodo indica gli indirizzi delle proprie interfacce.
     - **Lettura**: messaggi fino a 9000 byte; compressione dei nomi solo con puntatori in
       avanti nel messaggio; ogni errore di forma (troncato, resto alla fine, A/AAAA/SRV
       con lunghezza errata, tipi di etichetta 0x40/0x80) fa scartare l'intero messaggio. È
       pertinente una risposta con lo stesso ID, QR, opcode 0, RCODE 0 e un SRV per uno
       dei tre nomi; gli indirizzi provengono da A/AAAA per il target SRV.
     - **Chiedere con parsimonia** (dalla 0.100): un nodo chiede solo se ha bisogno di una
       connessione e non ne ha nessuna aperta (13.1), mai in anticipo e mai al livello di
       metadati 2. Se una ricerca resta senza risposta, per 10 min non chiede più di quel
       peer; dopo un cambio di rete (13.1) chiede di nuovo subito.
     - Dopodiché chi cerca si connette agli indirizzi con il peer ID: Noise IK verifica la
       chiave, una risposta falsificata costa solo un tentativo. Il record di indirizzi
       lo richiede, se necessario, attraverso la connessione (`$lookup`).
  3. pkarr (opzionale, **disattivato per impostazione predefinita**, 14.2; vettori
     `vectors/pkarr.json`): in pkarr un peer si trova tramite la chiave pubblica Ed25519,
     codificata in z-base32, ricavata dal suo peer ID
     (52 caratteri, alfabeto `ybndrfg8ejkmcpqxot1uwisza345h769`, bit di riempimento a zero).
     - **Pacchetto**: un messaggio DNS (ID 0, flag `0x8400`, senza compressione dei nomi) con
       un record TXT `_alligator.<z32>`, classe IN, TTL 3600 s. Il suo contenuto è il
       ticket **cifrato** senza `static-ek`, con gli stessi indirizzi del proprio
       record (solo `public`, vedi sopra):
       `base32(nonce ‖ ChaCha20-Poly1305(k, nonce, CBOR [peer-id, [* multiaddr]]))` con
       `k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id)` e un nonce casuale di 12 byte,
       suddiviso in stringhe di caratteri di al massimo 255 byte. Il pacchetto ha al massimo
       1000 byte.
     - **Firma** come in BEP44: Ed25519 del peer su
       `"3:seqi" ‖ t ‖ "e1:v" ‖ länge ‖ ":" ‖ paket` (numeri decimali), `t` = tempo Unix in
       microsecondi.
     - **Solo relay gestiti in proprio** (deciso il 2026-12-21): un relay fa parte della
       propria rete, memorizza le voci esso stesso e non le trasmette ad alcun altro
       servizio. Per la ricerca su scala mondiale è prevista la DHT propria (fase 4d, A.2).
     - **Relay** (HTTP come in pkarr): `PUT /<z32>` con
       `signatur (64) ‖ uint64be(t) ‖ paket`, risposta 2xx (409: più vecchio di quello noto);
       `GET /<z32>` restituisce lo stesso payload o 404. I relay sono elencati in `pkarr`
       (11.4). Un nodo pubblica all'avvio e di nuovo dopo ¾ del TTL.
     - **Lettura** in quest'ordine, ogni errore fa scartare la voce: dimensione
       (da 72 + 12 a 72 + 1000 byte), firma, tempo (al massimo 5 min nel futuro), DNS
       secondo le regole di cui sopra, TXT `_alligator.<z32>` (classe esattamente IN, nome
       senza distinzione tra maiuscole e minuscole), decifratura, ticket (valido, stesso peer
       ID, senza `static-ek`). Gli indirizzi vengono filtrati come quelli altrui (sopra);
       l'handshake Noise verifica poi la chiave, una voce vecchia costa solo un tentativo.
     - Resta visibile solo *che* e *quando* questa chiave pubblica e, per
       il relay, gli indirizzi IP di chi pubblica e di chi cerca. Al livello di metadati 2
       pkarr è disattivato.
  4. metodo `$lookup` presso peer connessi, prima i relay (7.1, 13.1).

## 3. Framing di trasporto

- **Byte stream** (TCP, socket Unix, named pipe, stream QUIC): ogni messaggio Noise è
  preceduto da una lunghezza di 2 byte (uint16, big endian). Max. 65535 byte.
- **Trasporti a messaggi** (WebSocket, WebTransport con framing a messaggi):
  un messaggio Noise per ogni messaggio di trasporto, senza prefisso di lunghezza.

### 3.1 WebSocket

Dalla 0.87 (PLANUNG, sezione «Trasporto WebSocket», WS1–WS21). WebSocket (RFC 6455) è
il trasporto per i browser e per le reti che lasciano passare soltanto HTTP(S). Handshake (4),
HELLO, frame, ammissione e limiti sono gli stessi di TCP; i nodi sono in ascolto e
chiamano, i browser chiamano soltanto.

- **TLS solo dove serve**: Noise protegge da solo riservatezza, integrità e identità;
  `/ws` non ha TLS (il mascheramento non è cifratura). `/tls/ws` avvolge TLS attorno
  a Noise ed è destinato a questi casi: browser su pagine `https://` (contenuto misto; le
  destinazioni su loopback funzionano anche con `/ws`), reti che lasciano passare soltanto TLS
  sulla porta 443, proxy che ispezionano TLS e camuffamento (5.3). Noise resta anche lì, perché
  TLS dimostra soltanto un nome DNS, non il peer ID, e spesso termina già al reverse proxy. Un
  nodo DOVREBBE offrire `/tls/ws` dietro un reverse proxy che termina TLS e gli inoltra
  `/ws`.
- **URL**: `ws://` o `wss://`, host da `ip4`, `ip6` (tra parentesi quadre) o `dns*`,
  porta sempre scritta per esteso, percorso `/` seguito da `http-path` (2), senza `http-path` `/`.
- **Upgrade** (server): esattamente una richiesta per connessione TCP: `GET`, `HTTP/1.1`, `Host`,
  `Upgrade: websocket`, `Connection` con `upgrade`, `Sec-WebSocket-Version: 13`,
  `Sec-WebSocket-Key` (16 byte in Base64), nessun body; intestazione di al massimo 8 KB e 64
  righe. Risposta `101` con `Sec-WebSocket-Accept`. Altrimenti una breve risposta senza alcun
  indizio su Alligator, poi chiusura: percorso errato o nessun upgrade `404`, Origin rifiutato
  `403`, altrimenti `400`. Dopo la risposta il server DOVREBBE ancora leggere e scartare per al
  massimo 1 s prima di chiudere (altrimenti la chiusura con byte non letti diventa un reset
  e la risposta va persa; dalla 0.89). Nessun keep-alive, nessun pipelining. Un listener con
  `http-path` accetta soltanto quel percorso, senza `http-path` qualsiasi percorso (i proxy
  spesso riscrivono i percorsi).
- **Nessuna estensione, nessun sottoprotocollo**: il client non offre né
  `Sec-WebSocket-Extensions` né `Sec-WebSocket-Protocol`; il server non ne sceglie alcuno e
  ignora quelli offerti. La compressione non porta nulla sul testo cifrato e cambierebbe le
  dimensioni (5.3).
- **Incorniciatura**: un messaggio Noise (anche dell'handshake) per ogni messaggio binario
  (opcode 2), 1–65535 byte, senza prefisso di lunghezza; inviato in un solo frame con FIN. Si
  ricevono anche messaggi frammentati (frame di continuazione, con frame di controllo
  intercalati) fino a 65535 byte. I frame del client sono mascherati con una chiave casuale
  per ogni frame, quelli del server no. Errori di connessione (5.1): messaggio di testo,
  messaggio vuoto o troppo grande, bit riservati impostati, opcode sconosciuto, frame non
  mascherato verso il server, frame mascherato verso il client.
- **Origin**: il server accetta sempre le richieste senza `Origin` (client nativi), quelle
  con `Origin` soltanto se è presente in `ws.origins` (11.4; schema, host e porta esatti) o se
  lì c'è `"*"`, altrimenti `403`. L'origin non è una protezione dell'accesso (non ci sono
  cookie; decidono Noise e i token); impedisce ai siti web estranei di indirizzare i browser
  dei loro visitatori verso un nodo.
- **Tempi e limiti**: l'upgrade conta nella durata dell'handshake a partire
  dall'accettazione TCP e nei limiti di 9.2. Un handshake fallito termina come su TCP
  (4): chiusura silenziosa dopo 0–1 s, senza close frame.
- **Vitalità** (4, livello 1): TCP keepalive come con TCP, dove l'implementazione detiene il
  socket, e ping WebSocket: dopo 30 s senza byte ricevuti un lato invia un ping
  vuoto; se entro altri 30 s non arriva nulla, chiude. Ai ping si risponde con un pong
  (payload restituito, al massimo 125 byte); più di 10 ping al secondo sono
  un errore di connessione. Il ping attraversa i reverse proxy e impedisce che scada la loro
  scadenza di inattività. I browser non possono inviare ping; rispondono a quelli del
  nodo e per le proprie chiamate si affidano a `$ping` (livello 3). 0 byte nel
  protocollo.
- **Chiusura** (6.6): chiudere la direzione di invio = inviare un close frame con codice 1000;
  dopo si riceve soltanto, finché non arriva il close frame dell'altro lato (scadenza come in
  6.6), poi si chiude TCP. A un close frame ricevuto si risponde con close. Chiusura brusca
  ed errori: chiudere TCP senza close frame.
- **Contropressione** (6.5): come con TCP, le implementazioni native leggono in anticipo solo
  pochi messaggi. I browser non possono sospendere la lettura; lì soltanto i credits limitano
  la quantità, e nell'invio il browser attende finché `bufferedAmount` supera i 256 KB.
- **Dietro i proxy**: se la connessione TCP proviene da un indirizzo in `ws.trustedProxies`
  (11.4), vale come IP del client l'ultima voce di `Forwarded: for=` o `X-Forwarded-For`
  (limiti 9.2, log di audit 9.3, `admin.peers`); altrimenti entrambe le intestazioni vengono
  ignorate. La porta del client è allora sconosciuta: `address` in `admin.peers` è soltanto
  l'IP (dalla 0.91).
  Tali connessioni contano nei limiti di 9.2 solo a partire dall'intestazione della richiesta,
  tutte le altre dall'accettazione TCP (dalla 0.89).
  `node.nat.observed` risponde allora `null` (13.2).
- **TLS nel chiamare**: i client nativi verificano il certificato rispetto
  all'archivio dei certificati del sistema (valgono quindi anche le CA aziendali), nome da
  `dns*`, ALPN `http/1.1`; la verifica non si può disattivare (senza un vero certificato vale
  `/ws`). **TLS nell'ascoltare** (PUÒ, `ws.tls` in 11.4): almeno TLS 1.2, ALPN solo
  `http/1.1`; certificato e chiave vengono ricaricati senza riavvio dopo una modifica dei
  file, controllata prima di ogni handshake TLS; una coppia che non si lascia (ancora)
  caricare, per esempio perché è stato scritto solo uno dei due file, lascia in vigore quella
  vecchia (dalla 0.91). Una modifica è un contenuto cambiato, non un'ora di modifica cambiata:
  le copie conservano l'ora della loro sorgente, e l'ora ha una granularità grossolana.
- **Proxy nel chiamare** (PUÒ): i client nativi chiamano attraverso un proxy HTTP con
  `CONNECT host:port`, per tutte le forme TCP e WebSocket; quale proxy, lo dice `proxy`
  (11.4). Più precisamente (dalla 0.92):
  - Con `proxy: null` vale `HTTPS_PROXY` per TCP e `/tls/ws`, `HTTP_PROXY` per `/ws`,
    ciascuna anche in minuscolo (la maiuscola ha la precedenza). Il valore è
    `http://host[:port]` o `host[:port]`, senza porta 80; tutto il resto (`https://`, utente,
    percorso) vale come nessun proxy.
  - `NO_PROXY` (anche in minuscolo): voci separate da virgole o spazi; `*` esclude
    tutto, altrimenti un IP, un prefisso `a.b.c.d/n` o `ip6/n`, oppure un nome
    (`example.com` anche con i suoi sottonomi, `.example.com` soltanto questi), ciascuno
    facoltativamente con `:port`; maiuscole e minuscole non contano.
  - Il loopback (`localhost`, `*.localhost`, 127.0.0.0/8, `::1`) non passa mai da un proxy.
  - Il client invia `CONNECT host:port HTTP/1.1` con `Host` uguale alla destinazione; l'host
    è scritto come nell'indirizzo, un nome non viene risolto dal client stesso. Una risposta
    2xx apre il tunnel, al cui interno seguono TLS, upgrade e Noise come in una connessione
    diretta. Qualsiasi altra risposta, o byte dopo l'intestazione, sono un errore che riporta
    lo stato, senza ulteriore attesa; tutto conta nei 10 s dell'handshake.
  - Nessuna autenticazione presso il proxy. Vale per le connessioni del nodo (`node.dial`,
    relay) e del client di amministrazione del comando e dell'app (lì soltanto l'ambiente),
    non per l'hole punching e la richiamata (13.2).
- **Browser**: chiama soltanto `/ws` e `/tls/ws` (anche con `alg-relay`), da una pagina
  `https://` `/ws` soltanto verso il loopback, ed è solo initiator. Detiene soltanto la propria
  chiave di peer e i token, mai un file root, una chiave root o la relativa
  passphrase; i token li riceve dall'esterno (invito, backend dell'app, a mano). Il seed
  per impostazione predefinita risiede solo in memoria (identità usa e getta); se un'app ha
  bisogno di un'identità ricorrente, risiede in IndexedDB, cifrato con una chiave AES-GCM di
  WebCrypto non esportabile.
  - Chiusura dal browser (dalla 0.93): gli script non possono chiudere TCP senza close frame
    e possono inviare soltanto i codici 1000 e 3000–4999. In caso di errori (messaggio di
    testo, messaggio vuoto o troppo grande) il browser chiude perciò con close 1000 o senza
    codice; il nodo tratta ogni close frame come la fine dell'altro lato.
  - Contropressione nell'invio (dalla 0.93): se `bufferedAmount` supera i 256 KB, il
    browser trattiene gli ulteriori messaggi e li rilascia non appena il buffer si è svuotato;
    la propria fine segue i messaggi trattenuti. La quantità è limitata dai
    credits (6.5).
  - Distribuzione (dalla 0.93): la libreria diventa `.js` rimuovendo i tipi (A.1);
    la pagina carica i pacchetti `@noble/*` tramite una import map.
- Non supportato: WebSocket su HTTP/2 (RFC 8441) e HTTP/3 (RFC 9220).

## 4. Handshake (Noise IK)

```
Prologue : "alligator/2" ‖ 0x00 ‖ UTF-8(profile) ‖ 0x00 ‖ UTF-8(appKey)

  <- s                          (l'initiator conosce il peer ID della destinazione)
  ...
  -> e, es, s, ss   + HELLO_I   (1° messaggio)
  <- e, ee, se      + HELLO_R   (2° messaggio)
```

- L'`appKey` separa le reti l'una dall'altra. Un `appKey` errato o un profilo diverso
  fanno fallire già il primo messaggio.
- Dopo 1 round trip entrambi i lati sono autenticati, e c'è forward secrecy.
- Nel profilo `classic`:
  - `HELLO_I = [features, peer-id, manifest-hash, ? [* token-ref], ? pad]`
  - `HELLO_R = [features, manifest-hash, ? [* token-ref], ? pad]`
- Nel profilo `pq` si aggiungono dati ML-KEM (sezione 4.1).
- `features` è un campo di bit (uint) per estensioni all'interno della v2. I bit sconosciuti
  DEVONO essere ignorati. Un'estensione vale solo se entrambi i lati impostano il suo bit.
  **Eccezione: i bit 0–1** sono il livello di metadati richiesto (0–2, sezione 5.3). Il
  valore 3 non è valido (l'handshake fallisce). Ogni lato applica almeno il massimo
  tra il proprio livello e quello richiesto. `HELLO_R` porta il livello **applicato**;
  se il responder comunica un livello inferiore a quello richiesto dall'initiator, è un
  errore di connessione (5.1). Se un nodo non supporta il livello richiesto, l'handshake
  fallisce; finché il livello 2 non è implementato, un nodo NON DOVREBBE offrirlo. I bit
  sono cifrati e non costano alcun byte aggiuntivo. Altri bit non sono
  definiti. La versione del protocollo sta invece nel Prologue: una versione diversa
  fallisce già al 1° messaggio.
- **Dimensione fissa a partire dal livello di metadati 1**: la lista dei `token-ref` è allora
  obbligatoria, e alla fine c'è `pad` (bstr). La sua lunghezza è scelta in modo che il payload
  codificato sia grande esattamente quanto con 8 `token-ref` e `pad` vuoto. Questo è
  raggiungibile esattamente per ogni numero di token (0–8). Il numero dei token non è quindi
  più visibile. `pad` è composto da byte nulli; il destinatario ignora il suo contenuto e la
  sua lunghezza esatta, ma dal livello 1 in poi richiede lista e `pad`. Lista e `pad` si
  distinguono dal tipo (rispettivamente array e bstr), perciò al livello 0 anche `pad` può
  stare da solo. Un HELLO non è quindi univoco: due sequenze di byte diverse possono avere lo
  stesso contenuto. Ciò è innocuo, perché l'HELLO è cifrato e non viene sottoposto a hash da
  nessuna parte. Tutti i campi prima di `pad`, e `pad` stesso come bstr, DEVONO essere
  canonici (5.4, W6).
- Il responder DEVE verificare che `peer-id` sia valido (sezione 1) e che
  `toMontgomery(key)` corrisponda alla chiave statica Noise `rs` dell'initiator.
  Altrimenti interrompe la connessione. Tramite IK l'initiator è implicitamente vincolato al
  peer ID atteso.
- Se un'operazione DH (`ee`, `es`, `se`, `ss`) produce tutti zeri, la connessione DEVE
  essere interrotta.
- **Fallimento uniforme**: se un handshake fallisce presso il responder, per qualsiasi
  motivo (`appKey` errato, profilo errato, peer ID errato, chiave non valida,
  limite raggiunto), questo DEVE chiudere la connessione senza risposta, dopo un'attesa
  casuale tra 0 e 1 s. In questo modo nessuno senza `appKey` può verificare quale peer ID
  si nasconda dietro un indirizzo, e i motivi non sono distinguibili.
- Il payload del 1° messaggio è cifrato soltanto verso la chiave statica del responder
  (per esso non c'è forward secrecy) e può essere inviato ripetutamente
  (replay). Contiene perciò solo dati pubblici. Un replay non giova a un attaccante,
  perché senza la chiave privata non può decifrare la risposta.
- A causa di questi replay il responder sa solo dopo il **primo messaggio di trasporto
  valido dell'initiator** che questo è effettivamente attivo (Noise:
  proprietà di destinazione 4 per il messaggio 2, 5 solo in seguito). Fino ad allora il
  responder NON DOVREBBE inviare propri `CALL` o `NOTIFY`; una chiamata dell'applicazione
  DOVREBBE fino ad allora attendere anziché fallire. Questo non costa praticamente nulla,
  perché il responder recupera comunque i token solo al primo `CALL` dell'initiator.

Dimensione nel profilo `classic` senza token: messaggio 1 = 32 + 48 + 55 + 16 = **151 byte**,
messaggio 2 = 32 + 19 + 16 = **67 byte**, insieme ai prefissi di lunghezza **222 byte**.
Il primo `token-ref` costa 18 byte in più (intestazione dell'array + 17 byte), ogni ulteriore
17 byte. Dal livello di metadati 1 ogni messaggio è più grande di 138 byte (testa dell'array,
spazio per 8 `token-ref` e `pad` vuoto: 1 + 136 + 1 byte): HELLO_I = 193 byte, HELLO_R =
157 byte, insieme **498 byte**, indipendentemente dal numero dei token. (Nel profilo `pq` la
lista è sempre presente; lì sono 137 byte per messaggio, 4.1.)

Un **fallback XX** (peer ID della destinazione sconosciuto) è previsto per una versione
successiva.

### 4.1 Profilo `pq`: riservatezza e autenticazione ibride con ML-KEM-768

Nel profilo `pq` si svolge lo stesso handshake Noise IK. In aggiunta, entrambi i lati eseguono
nei payload HELLO **tre** scambi di chiavi con ML-KEM-768 (FIPS 203): uno
effimero per la forward secrecy e uno verso la chiave statica di ciascun lato
(sezione 1) per l'autenticazione.

```
HELLO_I = [features, peer-id, manifest-hash, [* token-ref],
           kem-ek,              ; chiave effimera dell'initiator, 1184 byte
           kem-ct-r / null,     ; encaps verso la chiave statica del responder, 1088 byte
           static-ek-i / null,  ; chiave statica dell'initiator, 1184 byte, solo se necessario
           ? pad]               ; dal livello di metadati 1 (sezione 4)
HELLO_R = [features, manifest-hash, [* token-ref],
           kem-ct,              ; risposta a kem-ek, 1088 byte
           kem-ct-i / null,     ; encaps verso la chiave statica dell'initiator, 1088 byte
           static-ek-r / null,  ; chiave statica del responder, solo se necessario
           ? pad]
```

**Svolgimento**

- L'initiator genera per **ogni connessione** una nuova coppia di chiavi effimera
  `(dk-e, kem-ek)`. Se conosce la chiave statica `ek-r` del responder, calcola
  `(ss-r, kem-ct-r) = Encaps(ek-r)`.
- Il responder DEVE verificare `kem-ek` (e, se presente, `static-ek-i`) secondo FIPS 203
  (controllo di lunghezza e di modulo) e `static-ek-i` rispetto all'hash nel peer ID
  dell'initiator. Altrimenti interrompe. Calcola `(ss-e, kem-ct) = Encaps(kem-ek)`,
  `ss-r = Decaps(dk-r, kem-ct-r)` e, se conosce `ek-i`, `(ss-i, kem-ct-i) = Encaps(ek-i)`.
- L'initiator calcola `ss-e = Decaps(dk-e, kem-ct)` e `ss-i = Decaps(dk-i,
  kem-ct-i)` e cancella subito `dk-e`.
- Dopo di ciò le chiavi di trasporto vengono derivate di nuovo:

  ```
  (k1, k2)   = chiavi dei due CipherState da Noise Split()   ; k1: initiator → responder
  h          = hash di handshake di Noise
  (k1', k2') = HKDF(h, "alligator/2 pq" ‖ k1 ‖ k2 ‖ ss-e ‖ ss-r ‖ ss-i, 2)
  ```

  `HKDF` è la funzione della specifica Noise (sezione 4.3) con BLAKE2s, `h`
  assume il ruolo della chaining key. Entrambi i CipherState di trasporto vengono
  reinizializzati rispettivamente con `k1'` e `k2'` e nonce 0. `k1`, `k2` e tutti gli `ss`
  vengono cancellati.

**Memorizzare in cache e recuperare le chiavi statiche**

- Le chiavi statiche sono memorizzate in cache per peer ID dopo essere state verificate
  rispetto all'hash nel peer ID (limite nella sezione 9.2). Provengono da questa cache, da
  record di indirizzo o da ticket (sezione 2).
- L'initiator invia `static-ek-i` se conosce `ek-r` e presume che il
  responder non conosca `ek-i` (per es. al primo contatto), altrimenti `null`. Se non
  conosce `ek-r`, DEVE inviare `static-ek-i = null`: la connessione serve allora solo al
  recupero, e la chiave verrebbe usata soltanto nella successiva.
- L'initiator DOVREBBE annotare nella cache se il responder conosce `ek-i`:
  noto dopo una connessione in cui `kem-ct-i` era impostato; sconosciuto dopo
  `kem-ct-i = null`. Un errore costa soltanto una nuova instaurazione.
- **L'initiator non conosce `ek-r`** (recupero): invia `kem-ct-r = null`. Il
  responder risponde con `kem-ct` come sempre, `kem-ct-i = null` e `static-ek-r`, e
  poi chiude la connessione. L'initiator verifica la chiave rispetto al peer ID
  e secondo FIPS 203, la salva e instaura di nuovo la connessione. Se la chiave non corrisponde,
  il peer ID è sbagliato (p. es. digitato male): l'initiator non instaura di nuovo la connessione
  e DOVREBBE segnalarlo all'applicazione come errore a sé, non come «non raggiungibile».
- **Il responder non conosce `ek-i`** e non l'ha ricevuta: risponde con
  `kem-ct-i = null` e `static-ek-r = null` e chiude la connessione. L'initiator
  instaura di nuovo la connessione e invia in quell'occasione `static-ek-i`.
- `static-ek-r` può essere presente soltanto se `kem-ct-r` era `null`; altrimenti HELLO_R è un
  errore di connessione (5.1).
- Su una connessione in cui un `kem-ct-r` o un `kem-ct-i` era `null` NON DEVONO essere
  inviati frame. Serve soltanto al recupero della chiave. Durante il recupero
  (`kem-ct-r = null`) l'initiator DOVREBBE perciò non inviare alcun `token-ref` (17 byte
  risparmiati per token). Il responder la chiude
  subito dopo HELLO_R; l'attesa casuale della sezione 4 vale solo per gli
  handshake falliti.
- Per ogni richiesta di connessione l'initiator instaura di nuovo al massimo **due volte**
  (recupero di `ek-r`, poi `static-ek-i`). Se dopo ciò il responder richiede ancora una nuova
  instaurazione, è un errore di connessione (5.1).

**Sicurezza**

- **Responder autenticato**: le chiavi di trasporto dipendono da `ss-r`, e `ss-r`
  lo conosce solo chi ha la chiave statica privata del responder. Ciò che l'initiator
  invia può essere letto solo dal vero responder. Ogni messaggio che l'initiator può
  decifrare proviene dal vero responder.
- **Initiator autenticato**: allo stesso modo tramite `ss-i`. Il responder lo sa non appena il
  primo messaggio di trasporto dell'initiator è valido. Secondo la sezione 4 può comunque
  reagire solo da quel momento. Non si aggiunge quindi alcun round trip.
- **Ibrido**: un attaccante deve violare X25519 (Noise) *e* ML-KEM-768 per impersonare un
  lato o per intercettare. Un computer quantistico da solo non basta, e nemmeno una debolezza
  nel solo ML-KEM.
- **Forward secrecy** anche contro i computer quantistici tramite `ss-e`: se in seguito una
  chiave statica diventa nota, il traffico registrato resta protetto.
- Tutti i dati KEM si trovano nei payload cifrati e sono legati all'handshake tramite
  `h`. Un replay del messaggio 1 non ottiene nulla, perché `dk-e` e `dk-i`
  li conosce solo il vero initiator.
- Le regole della sezione 4 valgono invariate, compreso il blocco di invio del responder.

**Dimensioni** (senza token, livello di metadati 0; il livello 1 aggiunge 137 byte per messaggio)

| Caso | Messaggio 1 | Messaggio 2 | totale |
|---|---|---|---|
| Entrambe le chiavi statiche note (caso normale) | 2465 | 2251 | **4720 byte** |
| Primo contatto, `ek-r` da record/ticket, `static-ek-i` inviata insieme | 3651 | 2251 | **5906 byte** |
| Primo contatto senza `ek-r`: recupero e nuova instaurazione (2 RTT in più) | | | **9632 byte** |

**Perché così**: Noise-HFS non è disponibile nelle librerie diffuse (Go
`flynn/noise`) oppure solo con il vecchio Kyber (Rust `snow`). Questa soluzione funziona
con qualsiasi libreria Noise che esponga le chiavi di Split e `h`. La parte classica
dell'ibrido proviene già da Noise, perciò non serve un KEM ibrido dedicato come
X-Wing. L'autenticazione tramite KEM è nettamente più economica di quella tramite
firme (con ML-DSA-44 su entrambi i lati sarebbero ~7,4 KB, con ML-DSA-65 ~9,2 KB)
e non richiede firme PQ per i peer.

## 5. Fase dati

- Il testo in chiaro di ogni messaggio di trasporto Noise è una **sequenza CBOR** di uno
  o più frame (max. 65519 byte di testo in chiaro).
- Un frame DEVE stare per intero in un messaggio Noise. Non può essere distribuito su più
  messaggi (eccezione: livello di metadati 2, sezione 5.3). Un singolo valore è quindi
  limitato a poco meno di 64 KB. Dati più grandi vengono trasferiti a parti tramite un
  flusso (kind da 1 a 3).
- I valori e la loro codifica sono stabiliti nella sezione 5.4. Un decoder DEVE limitare la
  profondità di annidamento del CBOR (DEVONO essere supportati almeno 32 livelli,
  i frame annidati più in profondità POSSONO essere trattati come errore di connessione).
- I trasporti byte stream DOVREBBERO disattivare Nagle (`TCP_NODELAY`). Il raggruppamento nel
  protocollo ne assume il compito.
- Le implementazioni DOVREBBERO raggruppare i frame che nascono prima che il runtime torni ad
  attendere input (nello stesso passaggio del ciclo degli eventi, o prima della write
  successiva). Un intero burst costa allora una sola volta 18 byte
  (2 byte di lunghezza + 16 byte di MAC). Ciò vale espressamente anche per gli item che un
  handler invia uno dopo l'altro, attendendo ogni volta soltanto l'invio: finché ci sono
  credits e nulla arriva dalla rete, escono insieme. In JavaScript un microtask non basta
  a questo scopo (tra due `await` ci sono solo microtask); la coda si svuota
  per es. con `setImmediate`.
- **Non c'è alcun keepalive o ping nel protocollo**. La vitalità deriva dal
  trasporto (keepalive TCP/QUIC, idle timeout). L'inattività produce 0 byte.
  Le connessioni DOVREBBERO essere chiuse dopo un idle timeout e instaurate di nuovo
  quando serve; prima di chiuderle viene inviato una volta `$goaway` (motivo 1, 6.6). Vengono mantenute
  aperte solo le connessioni verso relay con una prenotazione (13.3) e verso peer permanenti
  (13.1).
- **Vitalità su tre livelli** (dalla 0.70; PLANUNG 66):
  1. Ogni trasporto DEVE riconoscere un lato remoto morto entro circa 60 s, a
     modo proprio e senza byte nel protocollo: TCP con keepalive su entrambi i lati (dopo
     30 s di silenzio, 3 sonde a intervalli di 10 s; dove non si può impostare il numero
     delle sonde, intervalli più brevi, per es. sotto Windows 10 sonde ogni 3 s), QUIC con la
     sua scadenza di inattività, WebSocket con ping/pong (3.1); il trasporto locale non ha
     bisogno di nulla.
  2. Scadenze per chiamata presso il chiamato, indipendenti dal trasporto (9.2):
     - **Durata massima**: le chiamate (kind 0) e gli handler NOTIFY terminano dopo
       `limits.handlerTimeoutS` (predefinito 300 s, 0 = mai). Il nodo annulla l'handler
       e invia `ERROR 504` (per NOTIFY nulla; lo apprende solo l'hook). I flussi
       (kind 1–3) non hanno una durata totale, perché possono durare a lungo
       (`node.load.watch`, un terminale su duplex). `"timeoutS"` in `$describe` (7.2)
       sostituisce il valore predefinito per metodo per ogni kind (0 = mai).
     - **Invio bloccato**: se il chiamato, inviando un item, attende i credits più a lungo del
       `timeoutS` del metodo, la chiamata termina con `ERROR 504`. Solo con
       `timeoutS`, non con il valore predefinito: un lettore che non concede credits sta
       facendo una pausa (video, download), e questa può durare quanto si vuole.
  3. Segni di vita solo con chiamate aperte: se un lato ha chiamate aperte (proprie o
     in arrivo) e non ha ricevuto nulla per 30 s, chiama `$ping` (ID 6), al massimo
     uno alla volta. Ogni risposta conta, anche `ERROR` (per es. `429`). Se per 30 s non ne
     arriva nessuna, la connessione è considerata persa: si chiude, tutte le chiamate
     terminano localmente con `502`. Il ping non occupa un posto tra le proprie chiamate
     aperte (6.5), altrimenti flussi silenziosi potrebbero bloccarlo. A `$ping` si risponde
     sempre, anche prima dell'ammissione (8.10) e senza verifica dei diritti; dopo il proprio
     `$goaway` con `ERROR 421` (6.6), e anche questo è un segno di vita. In inattività
     restano 0 byte. Questo copre i relay (13.3; il keepalive lì arriva solo fino al relay) e
     i programmi bloccati il cui computer risponde ancora ai keepalive. Un lettore in pausa,
     ma vivo, risponde al ping; la pausa resta quindi consentita. Un `node.conn.hold` aperto
     (13.1) qui non conta: non provoca alcun `$ping`, affinché una connessione mantenuta resti
     a 0 byte quando è inattiva (dalla 0.102).

### 5.1 Errori di connessione

Alcuni errori non si possono attribuire ad alcuna chiamata. In questi casi la connessione DEVE
essere chiusa **senza alcun ulteriore messaggio**:

- errore di MAC nel decifrare un messaggio Noise,
- prefisso di lunghezza o messaggio più grande del consentito,
- CBOR non valido, tipo di frame sconosciuto o un frame non conforme all'appendice C,
- profondità di annidamento superata,
- `CALL` con un ID ancora attivo presso il destinatario, o con parità errata
  (sezione 6.1).

`ERROR 400` vale solo per errori all'interno di una chiamata. Quando una connessione termina,
tutte le chiamate aperte terminano **localmente** con codice 502 (sezione 6.4). Questo codice
non viene mai inviato.

### 5.2 Connessioni doppie

Se tra due peer esistono più connessioni (per es. perché entrambi si sono contattati a vicenda
contemporaneamente, o perché una via diretta riesce più tardi), una di esse viene
**preferita**. Da quel momento le nuove chiamate passano solo su questa, le altre vengono
dismesse.
Entrambi i lati la determinano senza accordarsi, nell'ordine:

1. Una connessione diretta ha la precedenza su una tramite un relay (13.3). Entrambi i lati
   sanno se la loro connessione passa per un relay.
2. Altrimenti ha la precedenza la connessione il cui initiator ha il peer ID minore nel
   confronto byte per byte.
3. Se entrambe hanno lo stesso initiator (per es. una nuova instaurazione dopo un cambio di
   rete), ha la precedenza la più recente.

- Una connessione sulla quale un lato ha già detto `$goaway` (6.6) non è mai quella
  preferita.
- Le connessioni sul trasporto locale (11.1) stanno al di fuori di questa regola: non vengono
  dismesse e non ne soppiantano altre. Una di esse viene preferita solo se non ce n'è nessuna
  attraverso la rete.
- **Dismissione** (dalla 0.111): il lato invia `$goaway` (6.6), con motivo 4 se una
  connessione tramite un relay cede il posto a una diretta, altrimenti con motivo 2. Le
  chiamate in corso terminano normalmente. Quando entrambi i lati hanno detto `$goaway` e
  nessuna chiamata è più aperta, la connessione si chiude subito; se dal lato remoto non
  arriva alcun `$goaway`, solo dopo 2 s senza chiamate aperte e senza traffico.
- Il lato remoto può ancora chiamare sulla connessione soccombente prima di aver letto il
  `$goaway`. Questa chiamata riceve `ERROR 421`, il suo handler non è stato eseguito (6.4).
  Può essere ripetuta sulla connessione preferita; `nodeCall` lo fa da sé (13.1).
- **Nota**: se un programma apre con la stessa chiave due connessioni verso lo stesso nodo
  (per es. l'app e il comando con la stessa identità), il nodo ne dismette una. Le nuove
  chiamate su di essa terminano con `421`; chi gestisce da sé le connessioni chiama allora
  attraverso l'altra.
- Se in via eccezionale i due lati considerano preferite connessioni diverse (per es. due
  quasi contemporanee dello stesso initiator), ciascuno può dismettere l'altra. In tal caso
  ne nasce una nuova la prossima volta che serve, per i peer permanenti subito (13.1).
- Come si raggiunge un peer lo regola il gestore delle connessioni (13.1). Un pool senza di
  esso riceve a tale scopo dall'applicazione una funzione di contatto, che instaura la
  connessione. Richieste contemporanee verso lo stesso peer DOVREBBERO instaurarla una volta
  sola.

### 5.3 Protezione dei metadati

Anche se cifrati, dimensione e istante dei messaggi rivelano molto: `echo("hi")` è,
senza protezione, sempre grande esattamente 26 byte. Una rete sceglie perciò un **livello di
metadati**. Viene negoziato nell'HELLO (sezione 4, `features` bit 0–1).

| Livello | Nome | Protezione | Costo |
|---|---|---|---|
| 0 | disattivato | nessuna | nessuno |
| 1 | **Padding** (**predefinito**) | le dimensioni vengono arrotondate, HELLO ha dimensione fissa | messaggi piccoli 26 → 82 byte; da ~100 byte al massimo +11,6 %, per lo più 1–3 %; handshake +276 byte (`classic`) o +274 byte (`pq`); inattività sempre 0 byte |
| 2 | **Costante** | in aggiunta istanti, volume e attività | traffico di copertura finché la connessione è aperta, per es. 10,2 KB/s ≈ 900 MB/giorno per direzione con 1024 byte ogni 100 ms |

**Frame di padding**: `PAD = [6, bytes]` (sezione 6.1). Il destinatario lo ignora
in ogni livello.

**Livello 1**: ogni messaggio di trasporto Noise viene riempito con uno o due frame `PAD`
fino alla dimensione obiettivo `Z` (L = lunghezza in chiaro degli altri frame):

```
Padmé(n): E = floor(log2 n); S = floor(log2 E) + 1; m = 2^(E − S) − 1
          return (n + m) & ~m
Z = min(65519, max(64, Padmé(L + 3)))
```

Se `Z − L` è minore di 3 (solo poco sotto la dimensione massima), il padding si omette.
Padmé rivela tramite la lunghezza al massimo O(log log L) bit (Nikitin et al., 2019). Due
frame `PAD` sono consentiti perché, a causa dei campi di lunghezza CBOR, alcune dimensioni
non si possono ottenere esattamente con uno solo (`Z − L` = 27 o 260). Il mittente DOVREBBE
usare un solo `PAD` se calza esattamente, altrimenti prima uno vuoto (3 byte) e
poi uno con il resto; il contenuto sono byte nulli. I destinatari accettano qualsiasi
suddivisione e qualsiasi contenuto. I frame `PAD` stanno alla fine del messaggio.

**Livello 2**: ogni lato invia a cadenza fissa `T` esattamente un messaggio Noise con `S` byte
di testo in chiaro, anche senza dati. I frame attendono la cadenza successiva. Il testo in
chiaro in questo livello ha un formato proprio:

```
plaintext = uint16be(n) ‖ n byte di dati dei frame ‖ (S − 2 − n) byte nulli
```

I dati dei frame di tutti i messaggi di una direzione formano insieme **una** sequenza CBOR.
Qui un frame può estendersi su più messaggi; il budget di byte (9.2)
vale anche per i frame non ancora completi. I frame `PAD` non sono necessari.

- Valori predefiniti: `S = 1024`, `T = 100 ms`. Una rete PUÒ stabilire altri valori. Tutti i
  nodi di una rete DEVONO usare gli stessi valori.
- **Rigoroso** (predefinito): al massimo un messaggio per cadenza; il throughput è limitato a
  `S/T`. **Con burst** (configurabile): sono consentiti ulteriori messaggi di dimensione `S`
  nella stessa cadenza. Il volume dei trasferimenti grandi è allora visibile.
- Le connessioni verso i peer configurati restano aperte in permanenza (nessun idle timeout),
  affinché l'apertura e la chiusura non rivelino attività.
- pkarr è disattivato (sezione 2).

**Camuffamento** (indipendente dal livello): tramite `/tls/ws` sulla porta 443 (3.1) una
connessione ha l'aspetto di un normale HTTPS. Altrimenti il protocollo è riconoscibile dalle
dimensioni dell'handshake. TLS in questo caso si aggiunge a Noise; questa doppia cifratura
esiste solo dove TLS è necessario (3.1).

**Cosa resta visibile**: chi parla con chi a livello IP (lo nascondono solo relay o una
rete di anonimizzazione come Tor), l'indirizzo di un responder e quindi praticamente la sua
identità, e nel livello 1 il primo contatto (in tal caso `static-ek-i` è nell'HELLO).

### 5.4 Valori e codifica

Tutti i dati CBOR del protocollo (frame, HELLO, manifest, record, risultati) usano
lo stesso **modello dei valori**. Esso garantisce che JS (solo `number`) e Go/Rust (interi e
numeri in virgola mobile separati) codifichino allo stesso modo lo stesso valore; altrimenti
gli hash e i conteggi dei byte non coincidono.

| Regola | Contenuto |
|---|---|
| W1 Valori | `null`, `false`, `true`, intero, numero in virgola mobile, byte, testo (UTF-8), array, map. Nessun tag, nessun `undefined`, nessun altro valore semplice. |
| W2 Interi | Da −2^63 a 2^64 − 1, sempre nella forma più corta. |
| W3 Virgola mobile | I valori interi compresi nell'intervallo degli interi sono codificati come **intero** (1.0 → `01`). `-0` resta in virgola mobile. Altrimenti la forma più corta (16, 32 o 64 bit) che conserva esattamente il valore; NaN sempre `f97e00`. |
| W4 Lunghezze | Solo lunghezze definite nella forma più corta; nessuna lunghezza indefinita. |
| W5 Map | Chiavi solo testo o intero, univoche, ordinate byte per byte secondo la loro codifica (RFC 8949 §4.2.1). |
| W6 Decoder | Rifiuta tutto il resto, anche la codifica non canonica (per es. ricodificando e confrontando). Ogni errore nei frame è un errore di connessione (5.1). Ciò che un decoder accetta, l'encoder lo ricodifica esattamente negli stessi byte; l'unica eccezione è il contenuto di `pad` nell'HELLO (4). |
| W7 Profondità | L'array di un frame conta come livello 1. Le implementazioni DOVREBBERO supportare 40 livelli (almeno 32 DEVONO esserlo). |
| W8 Campi dei frame | `id`, `method`, `code` e `n` sono al massimo 2^53 − 1, affinché JS li rappresenti esattamente come `number`. Valori maggiori sono un errore di connessione. |

Conseguenza per gli schemi (7.2): un valore di tipo `float` può arrivare come intero.

## 6. Modello di chiamata: una sola primitiva invece di quattro tipi

muxrpc ha `async`, `source`, `sink` e `duplex` come tipi wire separati. Qui esiste
**un'unica struttura: la chiamata**. È composta da

1. argomenti,
2. opzionalmente un **flusso di ingresso** (chiamante → chiamato),
3. opzionalmente un **flusso di uscita** (chiamato → chiamante),
4. un **risultato finale** o un **errore**.

Quali parti abbia una chiamata lo stabilisce il metodo nel manifest (`kind`, campo di bit).
Il formato wire è lo stesso per tutti i tipi:

| kind | Bits            | equivale in muxrpc | Significato                             |
|------|-----------------|-------------------|------------------------------------------|
| 0    | –               | async             | argomenti → risultato                    |
| 1    | input           | sink              | argomenti + flusso di ingresso → risultato |
| 2    | output          | source            | argomenti → flusso di uscita + risultato |
| 3    | input\|output   | duplex            | entrambi                                 |
| 4    | notify          | –                 | argomenti, **nessuna risposta, nessun ID** |

Rispetto a muxrpc si aggiungono:
- **un risultato finale anche per i flussi** (ad es. un upload che alla fine restituisce una
  somma di controllo, oppure messaggi di avanzamento con il risultato in chiusura),
- **`notify`** per le chiamate senza risposta (fire-and-forget), il messaggio più economico,
- **trattamento separato di annullamento e fine**: `DONE` termina regolarmente, `ERROR`
  annulla (in entrambe le direzioni, anche da parte del chiamante),
- **controllo di flusso per chiamata** con crediti.

Nei linguaggi tutto ciò è mappato in modo idiomatico: async iterators in JS, iteratori
o channel in Go, `Stream` in Rust. Un annullamento da parte dell'applicazione si attiva in modo
altrettanto idiomatico: `AbortSignal` in JS, `context` in Go, lo scarto (`drop`) in Rust.
In Rust un handler annullato termina con lo scarto del suo Future; lì la pulizia è possibile
soltanto tramite `Drop`.

**Forma delle librerie** (informativa, identica in tutti e tre i linguaggi):

| | Chiamante | Chiamato (handler) |
|---|---|---|
| kind 0 | `call(conn, methode, args)` → risultato | `(call) → Ergebnis` |
| kind 4 | `notify(conn, methode, args)`, nessuna risposta | `(call)`, risultato scartato |
| kind 2 | `source(conn, methode, args)` → item più risultato | `(call, in, out) → Ergebnis`, `in` è vuoto |
| kind 1 | `sink(conn, methode, args, items)` → risultato | `(call, in, out) → Ergebnis`, `out` non accetta nulla |
| kind 3 | `duplex(conn, methode, args)` → invio, chiusura, item, risultato | `(call, in, out) → Ergebnis` |

- Sono funzioni libere sulla connessione, non metodi di un oggetto.
- `methode` è il nome o l'ID. Tramite il nome la libreria controlla il kind
  (6.2) e rifiuta localmente con 400 una chiamata errata, senza inviare.
- `in` legge l'ingresso fino al suo `DONE`; `out` invia item e, se non ha credito, attende
  (6.3). Il risultato dell'handler esce come `DONE`, un errore come `ERROR`.
- Un proprio annullamento (segnale, `cancel`, fine di un ciclo, `drop`) invia `ERROR 499`.
  Lettura e invio controllano l'annullamento prima di ogni passo; gli item nel buffer dopo
  di esso non arrivano più all'applicazione. Il risultato di una chiamata annullata è
  l'annullamento.
- Gli item di una chiamata si possono leggere una sola volta. Un risultato che nessuno ritira
  non genera alcun avviso.
- Gli errori che non vanno al lato remoto (handler di NOTIFY, tutto ciò che esce come
  `ERROR 500`) vengono segnalati da un hook `onHandlerError(methode, fehler)` per la
  registrazione nei log. Un crash dell'handler (eccezione, `panic`) esce come `ERROR 500`
  senza testo e va all'hook.
- Il livello inferiore (chiamata tramite l'ID, apertura di un flusso, invio o lettura di un
  singolo item) resta accessibile per strumenti e test.

Per linguaggio:

| | Chiamante | Handler per i flussi | Annullamento |
|---|---|---|---|
| TS | `call(conn, "add", [1, 2])`, `source(…)` è async iterable con `.result`, `sink(…, iterable)`, `duplex(…)` con `send`/`close` | `(call, input, output, signal)` | `AbortSignal`, `cancel()`, `break` |
| Go | `Call(ctx, conn, "add", 1, 2)`; `Source`/`Duplex` restituiscono un flusso, letto con `Items(ctx, s)` (`iter.Seq2`), risultato con `StreamResult`; `Sink(ctx, conn, m, args, iter.Seq)` | `(ctx, req, in, out)` | `ctx`, `break` |
| Rust | `call(&conn, "add", args)`; `source`/`duplex` restituiscono un flusso, letto con `stream_recv`, risultato con `stream_result`; `sink(…, IntoIterator)` oppure `sink_open` per ingressi che vengono prodotti un po' alla volta | `(call, input, output)` con `input_next` e `output_send` | `drop` |

- La chiamata in arrivo si chiama `Call` in TS e Rust, `Request` in Go, perché lì il nome
  `Call` serve alla funzione. In Rust l'ingresso e l'uscita dell'handler si chiamano
  `Input` e `Output`, perché lì `send` e `recv` sono occupati dal trasporto.
- I metodi si passano come nome o ID (TS `string | number`, Go parametro di tipo
  `string | int | uint64`, Rust un enum o `impl Into`).

### 6.1 Frames

```
NOTIFY = [0, method, args]
CALL   = [1, id, method, args]
ITEM   = [2, id, value]
DONE   = [3, id, ? result]
ERROR  = [4, id, code, ? message]
CREDIT = [5, id, n]
PAD    = [6, bytes]          ; viene ignorato (sezione 5.3)
```

- `method` è l'ID numerico del metodo preso dal manifest del chiamato.
  Gli ID < 24 costano 1 byte.
- `args` è sempre un array CBOR.
- L'`id` è assegnato dal chiamante. **L'iniziatore usa ID dispari, il responder ID pari**
  (anche 0). In questo modo ciascun lato attribuisce ogni frame in modo univoco.
- `id`, `method`, `code` e `n` valgono al massimo 2^53 − 1 (5.4); valori maggiori sono un
  errore di connessione.
- Il chiamante libera un ID soltanto quando ha **ricevuto** dal chiamato `DONE` o `ERROR`
  per quella chiamata. Solo allora può assegnarlo di nuovo. Un proprio `ERROR`
  (annullamento) non libera l'ID. Il chiamante DOVREBBE riutilizzare di preferenza gli ID
  piccoli liberi, affinché costino 1 byte.

### 6.2 Svolgimento di una chiamata

- Il chiamante invia `CALL`.
  - Se il metodo **non** ha il bit input, la direzione chiamante → chiamato è con ciò
    chiusa.
  - Con il bit input il chiamante invia `ITEM` e chiude a metà la sua direzione con `DONE`
    (senza risultato).
- Se il bit output è impostato, il chiamato invia `ITEM` e termina **l'intera chiamata** con
  `DONE` (con risultato) o `ERROR`, anche se l'ingresso è ancora aperto. Gli `ITEM` del
  chiamante che arrivano dopo vengono scartati; il chiamante non ne invia altri.
- Il `DONE` del chiamato DEVE portare un risultato, al limite `null`. Un `DONE` del
  chiamato senza risultato vale per il chiamante come risultato `null`.
- `ERROR` da **uno qualsiasi dei due lati** termina la chiamata. Un annullamento da parte
  del chiamante è `ERROR` con codice 499.
- Se il chiamato riceve un `ERROR` del chiamante per una chiamata che non ha ancora
  terminato, DEVE rispondere con `ERROR 499`, qualunque sia il codice portato dall'`ERROR`
  del chiamante (ad es. 400 dopo una violazione dei crediti). In questo modo il chiamante
  riceve in ogni caso esattamente un `DONE` o `ERROR` conclusivo e può poi riassegnare l'ID
  in sicurezza (sezione 6.1). I frame del chiamato che arrivano prima di questa risposta
  vengono scartati dal chiamante.
- I frame verso ID sconosciuti o terminati vengono ignorati, con l'eccezione di `CALL`
  (sezione 5.1).
- Se una chiamata termina mentre presso il ricevente ci sono ancora `ITEM` che
  l'applicazione non ha ritirato, esso DOVREBBE prima consegnarli e poi segnalare la fine o
  l'errore. Un errore quindi non scarta gli item già arrivati. Un proprio annullamento li
  scarta.
- Un `NOTIFY` a un metodo con kind ≠ 4 viene scartato silenziosamente. A un `CALL` a un
  metodo con kind 4 si risponde con `ERROR 400`.
- Un `NOTIFY` non ha risposta, neppure in caso di indirizzo errato, permesso mancante o un
  errore dell'handler. Il risultato e gli errori dell'handler NON DEVONO essere inviati; una
  libreria DOVREBBE poterli segnalare localmente (ad es. tramite un hook per la
  registrazione nei log). Se un'applicazione chiama un metodo tramite il suo nome, la
  libreria DOVREBBE controllare il kind dal manifest e rifiutare localmente una chiamata
  errata, senza inviare.
- Se la connessione termina, gli handler in esecuzione DOVREBBERO essere annullati, anche
  quelli dei `NOTIFY`.
- Se un risultato non entra in un messaggio (sezione 5) o non si può codificare secondo
  5.4, il chiamato invia `ERROR 500`. I dati di grandi dimensioni passano attraverso i
  flussi.
- La macchina a stati esatta di entrambi i lati si trova nell'appendice E.

Esempio `echo("hi")`: `CALL [1,5,8,["hi"]]` = 8 byte, `DONE [3,5,"hi"]` = 6 byte.

Svolgimento di un annullamento:

```
Chiamante                             Chiamato
CALL  [1,5,9,[…]]        ──────────▶
                         ◀──────────  ITEM [2,5,…]
ERROR [4,5,499]          ──────────▶
                         ◀──────────  ITEM [2,5,…]   (era già in viaggio, viene scartato)
                         ◀──────────  ERROR [4,5,499] (ora l'ID 5 è libero)
```

### 6.3 Controllo di flusso (crediti)

- Ogni direzione di un flusso parte con **16 crediti**. Ogni `ITEM` consuma un credito.
  Quindi il chiamante ha crediti solo con il bit input e il chiamato solo con il
  bit output; nella direzione opposta ciascun lato conta quanti item deve ancora
  accettare.
- Senza credito un mittente non deve inviare alcun `ITEM`.
- Il ricevente concede nuovi crediti con `CREDIT [id, n]`. DOVREBBE farlo non appena
  l'applicazione ha elaborato metà della finestra (cioè 8 item), e solo finché
  la direzione è aperta: dopo il `DONE` dell'ingresso il chiamato non ne concede
  più. Un `CREDIT` per una direzione chiusa o inesistente viene
  ignorato.
- **Elaborato** significa: consegnato all'applicazione (ad es. restituito dall'iteratore).
  Non è consentito concedere crediti per item che si trovano solo nel buffer della
  libreria; altrimenti un lettore lento non eserciterebbe alcuna contropressione.
- I crediti e gli item consentiti saturano a 2^53 − 1. In questo modo nessun contatore può
  essere mandato in overflow con molti frame `CREDIT`.
- Un ricevente che ottiene più item del consentito DEVE annullare la chiamata con
  `ERROR 400`.

### 6.4 Codici di errore

| Code | Significato                               |
|------|-------------------------------------------|
| 400  | violazione del protocollo nella chiamata / argomenti non validi |
| 403  | nessun permesso                           |
| 404  | metodo sconosciuto                        |
| 421  | non accettata: il chiamato ha già detto `$goaway` su questa connessione (6.6). L'handler non è stato eseguito; la chiamata può essere ripetuta su un'altra connessione o presso un altro fornitore, anche se non è idempotente. Anche localmente per le nuove chiamate proprie dopo un `$goaway` (dalla 0.111) |
| 429  | troppe chiamate aperte (sezione 6.5)      |
| 499  | annullata dal chiamante                   |
| 500  | errore nell'handler                       |
| 503  | destinazione non raggiungibile (relay, sezione 13.3) |
| 504  | durata massima dell'handler superata o troppo a lungo senza crediti (4, 9.2) |
| 502  | connessione persa – **solo locale**, non viene mai inviato (sezione 5.1) |

I codici 400–599 sono riservati al protocollo. I codici da 1000 in su sono liberi per le
applicazioni. I codici 0–399, 502 e 600–999 NON DEVONO essere inviati. Un ricevente li
tratta come 500. `message` è lungo al massimo 1024 byte; un mittente tronca i testi più
lunghi al confine di un carattere.

### 6.5 Limiti

- Un nodo DEVE limitare il numero di chiamate **in arrivo** aperte contemporaneamente per
  connessione. Il valore raccomandato è 64. A un `CALL` oltre questo limite si risponde con
  `ERROR 429`, un `NOTIFY` oltre questo limite viene scartato silenziosamente.
- Una chiamata conta come aperta dal `CALL` finché il chiamato non ha inviato `DONE` o
  `ERROR`. Un `NOTIFY` DEVE contare come aperto finché il suo handler è in esecuzione;
  altrimenti un peer potrebbe avviare con dei `NOTIFY` un numero arbitrario di handler
  contemporaneamente.
- Un **chiamante** NON DOVREBBE avere più di 64 proprie chiamate aperte per connessione; le
  ulteriori DOVREBBERO attendere localmente. Altrimenti un burst raggruppato (5) riceve
  `ERROR 429` per tutto ciò che supera il limite della controparte.
- Insieme ai crediti (sezione 6.3), alla dimensione dei frame (sezione 5) e al budget di
  byte per connessione (sezione 9.2), questo limita la memoria che un peer può occupare
  presso la controparte. I soli crediti non bastano: 64 chiamate × 16 item × poco meno di
  64 KB sarebbero fino a 64 MB. Il budget di byte di 8 MB è quindi obbligatorio (DEVE), non
  una semplice raccomandazione.
- Il budget di byte PUÒ stimare la dimensione di un item (in base alla dimensione
  codificata, ad es. lunghezza di byte e testo più pochi byte per valore). Oltre il budget
  la connessione non legge altro dopo il messaggio corrente; il budget viene quindi superato
  al massimo di un messaggio (65519 byte). Gli item di una chiamata terminata non contano
  più: a quel punto appartengono all'applicazione.
- I buffer del trasporto per i messaggi non ancora decifrati DOVREBBERO restare piccoli
  (pochi messaggi), affinché il budget limiti davvero la memoria.
- **Avvertenza per le applicazioni**: finché il budget è pieno, sull'intera connessione non
  arrivano nemmeno `DONE`, `ERROR` e `CREDIT` di altre chiamate. Chi attende il risultato
  di un'altra chiamata sulla stessa connessione prima di ritirare gli item blocca sé
  stesso. Occorre quindi ritirare gli item (o annullare il flusso) prima di attendere altre
  chiamate. Un flusso trattiene al massimo 16 item (poco meno di 1 MB); il budget lo
  raggiungono solo più di 8 flussi pieni e non ritirati.

### 6.6 Chiusura

I frame escono raggruppati attraverso una coda (5). Una chiusura brusca (`closeRpc`) scarta
ciò che vi si trova ancora; un `NOTIFY` inviato poco prima va così perso, perché non ha una
risposta che si possa attendere (riscontro L21). Ogni implementazione DEVE quindi saper
chiudere anche in modo ordinato (`closeRpcGracefully` / `CloseRPCGracefully` /
`close_rpc_gracefully`, con una scadenza, valore predefinito 2 s):

1. Ciò che si trova nella coda esce ancora.
2. Poi il lato chiude soltanto la propria direzione di invio (TCP: FIN). Il lato remoto
   legge la fine e chiude come a ogni fine di connessione; solo allora chiude anche questo
   lato. Così non va perso nulla di ciò che il lato remoto sta ancora inviando, e nessun
   reset scarta dati in viaggio.
3. Se la fine non arriva entro la scadenza, chiude bruscamente.

**`$goaway`** (dalla 0.111; ID 2^20, 7.1): prima della chiusura ordinata un lato annuncia che
su questa connessione non accetta più chiamate. Così non va persa nessuna chiamata che sia
in viaggio proprio in quel momento. È un `NOTIFY` con un motivo, al massimo uno per
direzione:

| Motivo | Nome | Quando |
|---|---|---|
| 0 | fine | il nodo o il programma termina la connessione |
| 1 | inattività | idle timeout (5, 9.2) |
| 2 | doppia | viene preferita un'altra connessione verso lo stesso peer (5.2) |
| 3 | limite | è raggiunto un limite (9.2) |
| 4 | diretta | una connessione diretta sostituisce quella tramite un relay (5.2, 13.1) |

- Il motivo dice soltanto quanto presto conviene riconnettersi (13.1). Un motivo sconosciuto,
  mancante o errato conta come 0.
- **Dopo il proprio `$goaway`** un lato risponde a ogni nuovo `CALL` con `ERROR 421`, anche a
  `$ping`, e non avvia alcun handler. Lo verifica prima del limite per le chiamate aperte
  (6.5) e prima dell'ammissione (8.10). I nuovi `NOTIFY` li scarta. Le chiamate in corso in
  entrambe le direzioni arrivano normalmente alla fine.
- **Dopo il `$goaway` del lato remoto** un lato continua a servirne le chiamate, finché non
  dice esso stesso `$goaway`.
- In entrambi i casi non inizia nulla di nuovo su questa connessione: le nuove chiamate
  proprie terminano localmente con `421`, anche quelle che attendono ancora un posto libero
  (6.5). Solo il proprio `$ping` (5) continua.
- **Chiusura**: se non c'è più nulla di aperto (chiamate in entrambe le direzioni e handler
  `NOTIFY` in esecuzione) e il `$goaway` del lato remoto è arrivato, il lato chiude subito in
  modo ordinato come sopra. Se manca, perché il lato remoto non conosce `$goaway`, chiude dopo
  2 s senza chiamate aperte e senza traffico. Un lato remoto senza `$goaway` scarta il
  `NOTIFY` (6.2).
- Un responder invia il suo `$goaway`, come ogni proprio frame, solo dopo il primo messaggio
  di trasporto dell'iniziatore (4).
- `closeRpcGracefully` invia prima `$goaway` con motivo 0. Chi vuole attendere le chiamate in
  corso usa `goawayRpc` (TS), `GoawayRPC` (Go) o `goaway_rpc` (Rust) con il motivo e il tempo
  di attesa massimo.
- **Terminare un nodo**: `$goaway` con motivo 0 su tutte le connessioni, al massimo 2 s per le
  chiamate in corso, poi chiudere in modo ordinato e infine bruscamente.
- La chiusura brusca (`closeRpc`) e gli errori di connessione (5.1) non inviano alcun
  `$goaway`.

Per la chiusura ordinata vale inoltre:

- Un trasporto senza chiusura a metà (named pipe del trasporto locale su Windows,
  11.1) chiude del tutto dopo il passo 1; ciò che è stato scritto arriva comunque (il nodo
  svuota la sua pipe prima di disconnettere).
- Le chiamate aperte terminano localmente con `502`, come a ogni fine di connessione (6.2).
  Chi ha bisogno dei loro risultati li attende prima.
- Chiudere in modo ordinato significa: i frame sono usciti, non che l'handler sia stato
  eseguito. Chi deve saperlo usa una chiamata (kind 0) invece di `NOTIFY`.
- Gli strumenti (ad es. il comando `alligator`) DOVREBBERO chiudere in modo ordinato alla
  fine.

## 7. Manifest

- Il manifest descrive i metodi che un nodo offre:
  `[* [name, id, kind]]`, **ordinato per `name`** (bytewise UTF-8), codificato in modo
  deterministico (5.4).
- Nomi e ID DEVONO essere univoci. Un nome non è vuoto, è UTF-8 valido e non inizia con
  `$` (7.1). I nomi DOVREBBERO essere composti soltanto da lettere ASCII (`A–Z`, `a–z`),
  cifre (`0–9`) e i caratteri `_ . : / -` ed essere lunghi al massimo 128 byte; solo nomi
  di questo tipo si possono autorizzare singolarmente con i token (8.3). Gli ID sono
  compresi tra 8 e 2^53 − 1, esclusi quelli da 2^20 a 2^21 − 1 (riservati al protocollo,
  7.1, dalla 0.84). Il ricevente DEVE rifiutare un manifest che non sia ordinato
  strettamente per nome o che violi queste regole. Nota: in JS `<` e `sort()` confrontano
  unità UTF-16; al di fuori della BMP (ad es. emoji) il risultato differisce dall'ordine
  per byte UTF-8.
- `manifest-hash = BLAKE2s-256(manifest-bytes)[0..16]`. Il manifest vuoto è `80`
  con l'hash `fc8447d55641beee0c65d385e8d8539a`.
- Un nodo che non offre nulla ha il manifest vuoto e ne invia l'hash nello HELLO. Non
  esiste un valore speciale per «nessun manifest» (come 16 byte nulli): se la controparte
  carica poi `$manifest`, il risultato non corrisponde all'hash, ed essa DEVE chiudere la
  connessione. Le librerie DOVREBBERO impostare come predefinito nello HELLO l'hash del
  manifest vuoto e rifiutare uno HELLO con un hash di lunghezza errata con un messaggio
  chiaro, anziché soltanto «handshake fallito» («Handshake fehlgeschlagen»).
- Un chiamante carica il manifest della controparte solo se non ne conosce ancora l'hash, e
  solo prima della propria prima chiamata. DEVE verificare l'hash e DOVREBBE conservare i
  manifest in una cache persistente indicizzata per hash. Se il risultato di `$manifest`
  non corrisponde all'hash dello HELLO, DEVE chiudere la connessione.
- Descrizioni, testi di usage ecc. **non** fanno parte del manifest. Gli strumenti (CLI) li
  recuperano all'occorrenza tramite un metodo apposito.
- Gli ID dei metodi sono assegnati dal chiamato. Esso DOVREBBE mantenerli stabili
  (aggiungendo i nuovi metodi in coda), affinché le cache restino valide a lungo. I metodi
  usati di frequente DOVREBBERO ricevere ID < 24.

### 7.1 Metodi di protocollo riservati

I nomi con `$` sono metodi di protocollo con ID fissi. Non compaiono nel manifest.
Gli ID **0–7 sono riservati ai metodi di protocollo**. I metodi applicativi iniziano
dall'ID 8. Restano così 16 ID da 1 byte (8–23) per le applicazioni. Dalla 0.84 (PLANUNG
EL22) appartengono al protocollo anche gli ID **da 2^20 a 2^21 − 1** (da 1 048 576 a
2 097 151): un manifest con un tale ID non è valido (7), le librerie li rifiutano già
all'avvio di un servizio, e una chiamata a un tale ID senza un metodo definito dà `ERROR
404`. 2^20 appartiene a `$goaway`; il prossimo metodo di protocollo riceverà 2^20 + 1.

| ID | Name          | kind | Argomenti                   | Risultato                        | Permesso     |
|----|---------------|------|-----------------------------|----------------------------------|--------------|
| 0  | `$manifest`   | 0    | `[]`                        | bstr: byte del manifest          | sempre¹      |
| 1  | `$token`      | 0    | `[token-ref]`               | `[token-bytes, ? seal, ? root-pq-key]` (sezione 8.11) | sempre       |
| 2  | `$lookup`     | 0    | `[peer-id]`                 | `[* address-record]`             | come i metodi applicativi (sezione 8) |
| 3  | `$revocations`| 2    | `[root-id, since: uint]` | Item: voci con `seq > since`, in ordine crescente; risultato: la `seq` più alta, `null` per un root sconosciuto (8.8) | sempre¹ (con rate limit) |
| 4  | `$describe`   | 0    | `[]`                        | map: nome → descrizione (7.2)    | sempre¹      |
| 5  | `$present`    | 0    | `[[* token-ref]]`           | `null` (dopo la verifica)        | sempre       |
| 6  | `$ping`       | 0    | `[]`                        | `null` (4)                       | sempre       |
| 7  | `$invite`     | 0    | `[code: bstr .size 16, ? back: [root-id, token-result]]` (`back` dalla 0.85) | `[root-id, token-result]` (2, dalla 0.84) | sempre², solo attraverso la rete e solo con `invite` (11.4) |
| 2^20 | `$goaway`   | 4    | `[grund: uint]` (6.6)       | – (nessuna risposta)             | sempre (dalla 0.111) |

¹ In modalità chiusa (sezione 8.10) solo una volta che il peer è ammesso.
² Anche prima dell'ammissione, con limitazioni proprie (9.2).

- A una chiamata di un ID riservato senza un metodo definito (o non ancora implementato)
  si risponde con `ERROR 404`. A `$manifest` e `$describe` con argomenti ≠ `[]` si
  risponde con `ERROR 400`.
- A `$token` con qualcosa di diverso da esattamente una `bstr` di 16 byte e a `$present`
  con qualcosa di diverso da una lista di tali `bstr` si risponde con `ERROR 400`. Se il
  nodo non conosce il riferimento in `$token` come un proprio token, risponde con
  `ERROR 404`.
- A `$revocations` con qualcosa di diverso da `[bstr, uint]` si risponde con `ERROR 400`.
  Un nodo senza un archivio per le revoche risponde con `ERROR 404`.
- A `$lookup` con qualcosa di diverso da esattamente un peer ID valido (1) si risponde con
  `ERROR 400`. Il **proprio** record lo ottiene ogni peer che può chiamare il nodo
  (in modalità chiusa solo dopo l'ammissione); i record altrui solo con il diritto
  `$lookup` (`right("$lookup")` o un `right_prefix` corrispondente, 8.3; altrimenti `ERROR 403`
  e una voce `forbidden` nel log di audit). Il
  nodo risponde con il record memorizzato (2). Se non ne ha e il peer cercato è
  direttamente connesso con lui, chiede a quest'ultimo il suo proprio record, lo acquisisce
  e lo inoltra (**un solo hop**, mai oltre). A tal fine si considerano soltanto le
  connessioni sulle quali può già inviare (il responder solo dopo il primo
  messaggio di trasporto dell'iniziatore, 4); altrimenti la domanda attenderebbe fino alla
  scadenza. Senza record il risultato è `[]`. Il ricevente verifica ogni record (2) e
  prende soltanto quello relativo al peer ID cercato.
- `$invite` (dalla 0.84, 2, PLANUNG EL9–EL12) esiste solo su un nodo con `invite`
  e solo su TCP o un relay; altrimenti, e sul trasporto locale, `ERROR 404`.
  Messaggi (identici in tutte le implementazioni): `400` `[code, ? back]`, `arguments too
  large` (CBOR della lista degli argomenti oltre 32 byte, con `back` oltre 12 288 byte;
  controllato prima dei tipi), `code must be 16 bytes`, `back must be [root-id,
  token-result]` (dalla 0.85; prima `back must be a token-result`),
  `back rejected: <grund>`; ogni rifiuto `403` `invite`; le limitazioni `429`
  `too many invite attempts`. `back` è il contro-token (2, PLANUNG EL15, IC1); senza il bit
  `mutual`, A lo ignora. `token-result` come per `$token` (8.11).
- Un nodo elabora `$goaway` (dalla 0.111, 6.6, PLANUNG VM11) sempre, anche prima
  dell'ammissione e senza verifica dei diritti. Ne ignora un secondo sulla stessa connessione.
  Come `CALL` l'ID dà `ERROR 404`, come ogni ID senza un metodo di questo tipo.
- `$describe` fornisce le descrizioni che non fanno parte del manifest (sezione 7),
  ad es. per una CLI o per l'admin. Un nodo PUÒ fornire una map vuota.
- **Prefissi del nodo** (0.64): i nomi che iniziano con `admin.` o `node.`
  appartengono al nodo stesso: `admin.` per l'amministrazione (11.1), `node.` per funzioni
  del nodo che i peer autorizzati utilizzano (`node.load.*`, 13.5; `node.nat.*` e
  `node.relay.*`, 13.2–13.4; `node.conn.hold`, 13.1, dalla 0.102, ID 82;
  `node.invite.renew`, 2, dalla 0.86, ID 66;
  `node.devices.revoke`, `node.devices.lost` e `node.invite.gone`, 2, dalla 0.94,
  ID 75–77). I metodi propri di un'applicazione NON DEVONO iniziare così; le librerie li
  rifiutano all'avvio del nodo. Tutti gli altri nomi, ad es. `load`, `load.datei` o
  `nodes.liste`, sono liberi.
  Un **gateway** che inoltra metodi di altri nodi ne ripropone i metodi applicativi con lo
  stesso nome; `admin.*` e `node.*` di un altro nodo solo con un prefisso proprio, come
  `lager-1/node.load.get`, perché al nome nudo risponde sempre il gateway stesso (ad es.
  con il proprio carico). Se metodi applicativi omonimi di due nodi raggruppati fanno cose
  diverse, li ripropone anch'essi con un prefisso; se fanno la stessa cosa, sotto un unico
  nome e distribuiti (13.5).
  **Un nome non è una prova di provenienza** (0.65): qualsiasi nodo può offrire un metodo
  `lager-1/node.load.get` o `bild.rendern`. Chi risponde è accertato soltanto tramite il
  peer ID (Noise, 4); di quale nodo un chiamante si fidi lo regolano root e token
  (8, 8.10). Nel bilanciamento del carico il chiamante sceglie perciò solo tra i fornitori
  che ammette: una lista fissa oppure gruppi sotto `must` attestati da un token di un
  proprio root (13.5, 0.95).
- Con `$present` un peer presenta ulteriori token durante una connessione in corso
  (sezione 8.7). I riferimenti valgono in aggiunta a quelli dello HELLO. Il nodo risponde
  solo dopo aver recuperato e verificato i token (risultato `null`). Se uno è valido, da
  quel momento il peer è già ammesso (8.10); le chiamate subito dopo la risposta non
  vengono più trattenute.

### 7.2 Descrizioni e schemi degli argomenti

`$describe` fornisce per ogni nome di metodo:

```
description = {? "desc": tstr, ? "usage": tstr,
                ? "args": schema,     ; sempre una tupla, perché args è un array
                ? "item": schema,     ; item del flusso di uscita (kind 2, 3)
                ? "input": schema,    ; item del flusso di ingresso (kind 1, 3)
                ? "result": schema,
                ? "idempotent": bool, ; eseguirlo più volte non fa danni (13.1, 13.5)
                ? "needs": needs,   ; must, should, important (13.5)
                ? "timeoutS": 0..86400} ; durata massima in s, 0 = mai (4)
```

Uno **schema** è una piccola descrizione CBOR, non una CDDL completa:

```
schema = {"t": typ, ? "opt": bool, ? "min": zahl, ? "max": zahl,
          ? "items": schema, ? "fields": {* tstr => schema}, ? "values": schema,
          ? "elems": [* schema], ? "enum": [* any], ? "desc": tstr,
          ? "media": medientyp / [+ medientyp]}
typ    = "str" / "bytes" / "int" / "uint" / "float" / "bool" / "null" / "any"
       / "array" / "map" / "struct" / "tuple" / "enum" / "peer-id" / "union"
medientyp = tstr   ; RFC 6838 in minuscole, il sottotipo può essere "*": "image/png", "image/*"
```

- `min`/`max` limitano la lunghezza per `str`, `bytes`, `array` e `map`, il valore per i
  numeri. Un valore di tipo `float` può arrivare come intero (5.4); il controllo DEVE per
  `float` accettare anche gli interi. `items` vale per `array`, `fields` per `struct` (map
  con chiavi stringa fisse), `values` per `map`, `elems` per `tuple` e `union`. `opt`
  contrassegna un campo o un elemento come opzionale.
- **`union`** (0.62): un valore ha una di più forme; `elems` le elenca (ad es. un'immagine
  come byte oppure un indirizzo come testo). È conforme se è conforme a una delle forme
  senza violazioni, altrimenti il motivo è `type` nella posizione della union (nessun
  percorso dentro una forma). Dopo vale l'`enum` della union stessa; `min`/`max` valgono
  solo nelle forme. Uno strumento fa prima scegliere la forma.
- **`media`** (0.62, solo per `bytes`): formati che un metodo accetta o fornisce, come
  tipo di media o lista di tipi di media. È un'indicazione per strumenti e handler: il nodo
  non controlla il contenuto (controllare il formato spetta all'handler). Uno strumento
  DOVREBBE proporre soltanto file adatti e controllare un file prima dell'invio, in base ai
  suoi primi byte, altrimenti in base al tipo di media del sistema o all'estensione.
- **Validazione** (normativa, `vectors/schema.json`): il risultato è la **prima
  violazione** con percorso e motivo. In ogni posizione il nodo controlla prima il tipo,
  poi `enum`, poi `min`/`max`, poi i figli: array e tuple per indice, map e struct secondo
  le loro chiavi nell'ordine di W5 (5.4, bytewise sulla codifica CBOR), per le struct le
  chiavi di `fields` e quelle del valore insieme. Motivi: `type`, `enum`, `min`, `max`,
  `missing` (manca un campo o elemento obbligatorio), `unknown` (campo o elemento di
  troppo).
  - `str`: `min`/`max` contano i byte UTF-8, non i caratteri.
  - `int`/`uint` accettano solo interi (`-0` è in virgola mobile, W3), `float` entrambi.
    `min`/`max` confrontano in modo esatto tra intero e virgola mobile; NaN non soddisfa
    alcun limite.
  - `struct` è rigorosa: le chiavi sono solo testo, una chiave fuori da `fields` è
    `unknown`. `map` accetta chiavi secondo W5 (testo o intero); per le chiavi non esiste
    uno schema. Chi in seguito vuole aggiungere chiavi usa `map`.
  - `tuple`: `opt` solo alla fine; un elemento oltre gli `elems` è `unknown`.
  - `enum` confronta la codifica canonica e PUÒ stare anche accanto a un altro tipo.
  - Se `t` manca o il tipo è sconosciuto, nessun valore è conforme (`type`).
- **Controllare gli schemi stessi** (DOVREBBE, `vectors/schema.json`, `wellformed` e
  `describes`): una libreria controlla ogni descrizione già alla creazione del servizio e
  non lo crea con uno schema difettoso. Primo errore in quest'ordine: non è una map
  (`schema`); `t` manca, non è un testo o è sconosciuto (`t`, percorso `….t`); poi le
  chiavi secondo W5: sconosciuta o non consentita per il tipo (`key`; `items` solo con
  `array`, `values` solo con `map`, `fields` solo con `struct`, `elems` solo con `tuple`),
  valore errato (`value`: `opt` non è un bool, `min`/`max` non è un numero, `desc` non è un
  testo, `enum` non è un array, `fields` non è una map con chiavi testuali, `elems` non è
  un array), i figli ricorsivamente, in una tupla un elemento obbligatorio dopo uno
  opzionale (`opt`; in una union questa regola non vale); infine `t = "enum"` senza `enum`
  e `t = "union"` senza, o con vuoto, `elems` (`missing`). `media` solo con `bytes`
  (altrimenti `key`), come tipo di media valido o lista non vuota di tali tipi (altrimenti
  `value`). Nella descrizione controlla `args`, `item`, `input`
  e `result`; `args` DEVE essere una tupla. Messaggio come in 9.3 con la chiave come
  radice, ad es. `args.elems[1]: opt`.
- Lo stesso schema viene controllato dal nodo prima dell'handler (sezione 9.3). Strumenti
  come l'admin ne generano moduli e controllano i collegamenti nei workflow (sezione 12).

## 8. Permessi: token Biscuit

I diritti vengono presentati come **token Biscuit** (Biscuit v3, Datalog) e verificati dal nodo
chiamato **localmente e offline**. Non esistono più database replicati di gruppi o di
identità.

### 8.1 Ruoli

- **Root**: emette token (ad es. l'amministratore di una rete). Nel profilo `classic` un root
  è una chiave Ed25519, nel profilo `pq` è un **root ibrido** composto da una chiave Ed25519
  e da una chiave ML-DSA-65 (sezione 8.11). Ogni nodo configura un elenco di
  root fidati. La propria chiave ne fa parte implicitamente; nel profilo `pq`
  un nodo deriva a tale scopo anche una chiave ML-DSA-65 dal proprio seed
  (`ξ = HKDF(seed, "alligator/2 mldsa", 32 Byte)`, FIPS 204 `KeyGen_internal(ξ)`).
  Un root dell'elenco PUÒ avere un **ambito** (prefissi di metodo e gruppi, 8.12);
  senza ambito può assegnare tutti i diritti. La propria chiave non ha mai un ambito.
- **Holder**: il peer per cui è emesso un token (il suo ID del peer).
- **Authorizer**: il nodo chiamato. Verifica ogni `CALL` e `NOTIFY`.
- **I diritti esistono solo tramite token.** Non esiste un elenco di peer con accesso completo
  senza token («Friends»). Chi vuole consentire tutto a un peer, ad es. a un proprio
  dispositivo, emette con la propria chiave come root un token con `right_prefix("")`
  e una scadenza. Così valgono anche per esso la scadenza, la revoca e il sigillo PQ.
- **Eccezione: accesso locale.** Le chiamate tramite il trasporto locale (11.1) sono consentite
  senza token. È una regola fissa del nodo, non un elenco configurabile.

### 8.2 Profilo

- Le firme Biscuit DEVONO essere Ed25519. Biscuit non conosce firme PQ; la
  protezione PQ è fornita dal sigillo (sezione 8.11).
- I token DEVONO usare soltanto costrutti del linguaggio di **Datalog v3.0** (versione di
  blocco 3): facts, rules, `check if`, stringhe, interi, bytes (`hex:`), valori di data,
  `.starts_with()` e `.contains()`. In questo modo la compatibilità con tutte le
  librerie Biscuit è la più ampia possibile. `check all` (da v3.1), `reject if` (da v3.3) e
  i blocchi di terze parti (da v3.2) sono previsti per una versione successiva.
  I letterali di byte si scrivono in minuscolo (`hex:ed01…`).
- **Scritto così, un token resta in v3.0**: altrimenti i parser di Rust e JS scelgono
  costrutti del linguaggio di v3.1 o v3.3.

  | invece di | così |
  |---|---|
  | `$a == $b` (v3.3) | `$a === $b` |
  | `$a != $b`, `$a !== $b` (v3.1, v3.3) | `!($a === $b)` |
  | `["a", "b"]` (array, v3.3) | `{"a", "b"}` (insieme) |
  | `A \|\| B` (v3.3) | `A or B` tra due query di un check |
- Un Authorizer DEVE rifiutare i token che contengono un blocco con una versione diversa da 3.
  Le librerie per Rust e JS possono leggere versioni più recenti, quella per Go
  no. Senza questa regola lo stesso token verrebbe deciso in modo diverso a seconda del
  linguaggio. Si verifica il campo `version` di ogni blocco nel Protobuf, direttamente e non
  tramite il parser Datalog: Rust e JS scrivono ad es. un blocco con `!=` come versione 6.
  **La sola versione non basta**: Rust e JS scrivono `["a", "b"]` come array
  (campo del term 9, v3.3) in un blocco con versione 3. Per questo si verificano in aggiunta
  tutti i campi (allowlist qui sotto).
- **Controllo preliminare** (prima della libreria, uguale in tutte le implementazioni): un token
  viene ignorato se è più grande di 4 KB, ha più di 8 blocchi, un blocco non ha la
  versione 3 oppure un campo Protobuf non appartiene a Datalog v3.0 (limiti in 9.2).
  Solo dopo la libreria Biscuit vede il token e verifica le firme.
  L'allowlist corrisponde allo schema di `biscuit-go` v2.2.3. I varint hanno
  al massimo 10 byte (gli interi negativi li richiedono tutti e 10):

  | Messaggio | campi consentiti (numero, tipo) |
  |---|---|
  | Biscuit | 1 `rootKeyId` (Varint), 2 `authority` e 3 `blocks` (SignedBlock), 4 `proof` (Bytes) |
  | SignedBlock | 1 `block` (Block), 2 `nextKey` (PublicKey), 3 `signature` (Bytes) |
  | PublicKey | 1 `algorithm` (Varint, solo 0 = Ed25519), 2 `key` (Bytes) |
  | Block | 1 `symbols`, 2 `context` (Bytes), 3 `version` (Varint), 4 facts (Fact), 5 rules (Rule), 6 checks (Check) |
  | Fact | 1 predicato (Predicate) |
  | Rule | 1 testa e 2 corpo (Predicate), 3 espressioni (Expression) |
  | Check | 1 query (Rule) |
  | Predicate | 1 nome (Varint), 2 termini (Term) |
  | Term, **esattamente un campo** | 1 variabile, 2 intero, 3 stringa, 4 data, 6 bool (Varint), 5 bytes (Bytes), 7 insieme (Set) |
  | Set | 1 elementi (Term senza campo 7); non vuoto, tutti con lo stesso numero di campo |
  | Expression | 1 operazioni (Op) |
  | Op, **esattamente un campo** | 1 valore (Term), 2 unaria, 3 binaria |
  | unaria, binaria | 1 tipo (Varint): unaria 0–2, binaria 0–16 |

  Un campo che non compare nell'elenco, un valore troppo grande per `algorithm` o per un
  tipo, un insieme vuoto o un insieme con tipi misti: errore `token-version`.
  Un campo con wire type errato, oppure un term o una op senza esattamente un campo:
  `token-format`. Motivo: Protobuf salta silenziosamente i campi sconosciuti. `biscuit-go`
  leggerebbe così un `check all` (v3.1, campo `kind` nel check) come `check if` e
  ignorerebbe le firme di terze parti (campo 4 in SignedBlock); rifiuta gli insiemi vuoti
  o misti, biscuit-auth no.
- Chi emette o restringe token DEVE poi applicare al risultato la stessa verifica,
  perché non tutti i parser rifiutano già in scrittura i costrutti successivi a v3.0.
- I token vengono trasmessi in binario (Protobuf), non in base64.

### 8.3 Vocabolario

**Facts nel blocco authority** (emessi dal root, solo questi concedono diritti):

| Fact                       | Significato                                            |
|----------------------------|--------------------------------------------------------|
| `holder(hex:…)`            | **Obbligatorio.** ID del peer (34 o 68 byte, sezione 1) a cui è vincolato il token |
| `right("echo")`            | consente esattamente questo metodo                     |
| `right_prefix("kontakte.")` | consente tutti i metodi con questo prefisso (`""` = tutti) |
| `group("admins")`          | appartenenza a un gruppo (per i diritti vedi 8.4)      |

Scadenza come check nel blocco authority:
`check if time($t), $t < 2027-06-30T00:00:00Z;`

I token DOVREBBERO essere validi al massimo 90 giorni (sezione 8.8). I nodi DEVONO avere un
orologio sincronizzato. Chi emette token DOVREBBE lasciare un margine di almeno 5 min
all'inizio della validità. L'Authorizer imposta `time` senza correzioni sul
proprio orario (per la protezione dell'orologio vedi la sezione 9.5).

**Facts che l'Authorizer imposta per ogni chiamata:**

| Fact                  | Contenuto                                                    |
|-----------------------|--------------------------------------------------------------|
| `peer(hex:…)`         | ID del peer del chiamante, autenticato tramite Noise         |
| `node(hex:…)`         | proprio ID del peer                                          |
| `method("…")`         | nome del metodo                                              |
| `kind(n)`             | kind del metodo (0–4)                                        |
| `time(…)`             | ora corrente in secondi interi, UTC (`2027-01-01T00:00:00Z`) |
| `arg(i, v)`           | i-esimo argomento (i < 16), se può essere mappato (sotto)    |
| `group_right(g, m)`, `group_prefix(g, p)` | diritti di gruppo locali (vedi 8.4)      |

**Mappatura degli argomenti**: solo i primi 16 argomenti diventano facts `arg`, e solo
questi valori (5.4):

| Valore | Fact | altrimenti nessun fact |
|---|---|---|
| `int` | intero | −2⁶³ (a titolo precauzionale: non tutti i parser leggono il letterale allo stesso modo) e valori fuori dai 64 bit |
| `bool` | `true` / `false` | – |
| `bytes` | `hex:…` | – |
| `str` | `"…"` | più di 1024 byte UTF-8, oppure con `"`, `\`, U+0000–U+001F o U+007F (le stringhe Datalog non hanno escape, i parser differiscono su questo) |
| `float`, `null`, array, map | – | sempre |

Un argomento senza fact non è un errore; un check che ne ha bisogno allora non è
soddisfatto. Un nome di metodo che non rispetta le regole per i nomi riportate sotto (anche
quello vuoto) non produce alcun fact: la chiamata allora non è consentita.

**Nomi nei token**: le stringhe in `right`, `right_prefix`, `group` e nelle
restrizioni (8.6) sono composte solo da lettere ASCII, cifre e `_ . : / -` e
sono lunghe al massimo 128 byte (`right_prefix("")` è consentito). Unica eccezione è il nome
`$lookup` (7.1, dalla 0.100): può comparire in `right` e nelle restrizioni, e una chiamata di
`$lookup` produce i fact con `method("$lookup")`. «Lettera» significa qui
espressamente ASCII: le classi Unicode dei linguaggi differiscono (Rust, con
`is_alphabetic`, include caratteri diversi da `\p{L}` in JS e Go), e ogni runtime porta con sé
una versione di Unicode diversa. Chi emette token DEVE
rifiutare gli altri nomi invece di applicarvi l'escape; così nessun nome può alterare il testo
Datalog. Gli strumenti DOVREBBERO comporre da sé il testo Datalog e non usare i
segnaposto della libreria (`biscuit-wasm` 0.7.0 si interrompe con un panic WASM su bytes
e data, A.5).

I token NON DOVREBBERO contenere nomi reali, indirizzi e-mail o altri identificatori diretti di
persone (14.4). I nomi di gruppi e di diritti descrivono ruoli, non persone.

I facts dei blocchi di attenuazione **non** concedono diritti, perché le policy dell'Authorizer
per impostazione predefinita si fidano solo del blocco authority e dell'Authorizer stesso.
I blocchi di attenuazione possono solo restringere (con `check if`).

### 8.4 Gruppi

L'associazione «gruppo → metodi» risiede **localmente nel nodo**. Il token attesta soltanto
l'appartenenza. Se i diritti di un gruppo cambiano, non occorre emettere nuovamente
alcun token.

I diritti di gruppo si trovano in un file `access.datalog` (11.4). Esso contiene soltanto
facts di questi due tipi e commenti:

```
access    = *(empty / comment / fact)
fact      = ("group_right" / "group_prefix") "(" string "," string ")" ";"
string    = DQUOTE name DQUOTE           ; name come in 8.3, senza escape
comment   = "//" fino a fine riga        ; spazi bianchi: spazio, tab, CR, LF
```

- Per `group_right`, e come gruppo, il nome non è vuoto; `group_prefix("g", "")`
  assegna al gruppo tutti i metodi.
- Rules, checks, policy e altri facts non sono consentiti. Un nodo legge il
  file con un proprio piccolo parser, non con il parser della libreria Biscuit,
  affinché tutte le implementazioni lo intendano allo stesso modo, e passa all'Authorizer un
  testo canonico (un fact per riga, `group_right("g", "m");`).
- Al massimo 10 000 facts. Un errore indica la riga; il nodo in tal caso non si avvia.
- **Un nome, un significato** (0.95): un nome di gruppo significa la stessa cosa in tutta la rete:
  nel token l'appartenenza (8.3), qui i diritti del gruppo, nel fabbisogno di una
  chiamata distribuita la selezione (13.5). Se un nodo ha `group_right("zone:ch", …)`,
  ogni token con `group("zone:ch")` ottiene lì questi diritti. I gruppi che descrivono
  soltanto dove si trova un nodo o per che cosa conta (zone) non ricevono perciò qui
  alcun diritto; la loro appartenenza sta preferibilmente in un token proprio e ristretto
  (solo `holder`, `group`, scadenza), separato dai token con diritti. Una
  organizzazione come gruppo può al tempo stesso avere diritti.
- I token di un root con ambito attestano solo i gruppi del suo ambito, sia per i
  diritti qui (mai per `admin.*`) sia per la prova in 13.5 (8.12, dalla 0.96).

### 8.5 Policy dell'Authorizer (normative)

```
allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;
```

- `holder($p)` vincola il token al peer. Altrimenti un Biscuit è un bearer token:
  chi lo copia potrebbe usarlo. Poiché Noise autentica il peer, un
  token rubato senza la chiave privata corrispondente non serve a nulla.
- Tutti i `check if` nel token (scadenza, restrizioni) DEVONO essere soddisfatti.
- Se un peer ha più token, ciascuno viene verificato singolarmente. La chiamata è consentita
  non appena uno porta ad `allow`. Senza token nessuna chiamata è consentita, salvo tramite il
  trasporto locale (8.1).
- Per i metodi del protocollo vale la colonna «Permesso» della sezione 7.1.
- Per i token di un root con ambito l'Authorizer verifica prima il metodo nel codice e
  poi li valuta con policy proprie (8.12).
- A un `CALL` non consentito si risponde con `ERROR 403`, un `NOTIFY` non consentito
  viene scartato silenziosamente.
- I token sono vincolati al peer, non a una connessione: i token di tutte le
  connessioni di un peer valgono insieme (al massimo 8, 9.2). Decadono quando
  viene chiusa l'ultima connessione del peer (nella cache dei token di 8.7 restano).
- Un Authorizer PUÒ conservare in cache la decisione per (peer, metodo) fino a 60 s.
  Un token scaduto può così restare efficace fino a 60 s in più;
  ciò è accettato consapevolmente. Una revoca ha invece effetto immediato.
- Non vengono conservate in cache:
  - Le decisioni per un peer per il quale un qualsiasi blocco dei suoi token usa il predicato
    `arg`. Questo viene verificato staticamente una volta al caricamento del token (simboli
    dei blocchi, campo 1 nel blocco).
  - I rifiuti in cui è stato raggiunto un limite di esecuzione (9.2). Quale limite scatti per
    primo dipende dalla libreria e dal carico (`biscuit-go` conta i facts solo dopo
    un'intera iterazione e perciò tende a incorrere nel limite di tempo); altrimenti
    un esito casuale varrebbe per 60 s.
- Un nuovo token (HELLO, `$present`) svuota la cache per il peer, una nuova revoca
  l'intera cache. La cache ha un limite massimo fisso (10 000 voci).
- La valutazione DEVE essere limitata (sezione 9.2: blocchi, facts, iterazioni, tempo).
  Se la valutazione di un token raggiunge un limite, per questa chiamata il token non
  concede alcun diritto.

**Root con ambito**: 8.12.

### 8.6 Restrizione da parte dell'holder (attenuazione)

Un holder può restringere ulteriormente il proprio token offline, ad es. per un processo che
necessita solo di accesso in lettura:

```
check if method($m), {"echo", "lb.addrs"}.contains($m)
      or method("kontakte.put"), arg(0, $k), {hex:…, hex:…}.contains($k);
check if time($t), $t < 2026-12-21T00:00:00Z;
```

Più `check if` valgono tutti contemporaneamente. Le alternative si scrivono con `or` all'interno
di un check. Nell'esempio sono consentiti `echo` e `lb.addrs`, inoltre
`kontakte.put` con una delle due chiavi, e questo solo fino al 21.12.2026.
Gli insiemi si scrivono con `{…}`, non con `[…]` (8.2).

Il token resta vincolato allo stesso holder. Un **inoltro a un'altra
chiave** non è previsto: i nuovi token li emette un root. Una delega a più
livelli (holder A → peer B) tramite blocchi di terze parti firmati da A è pianificata per una
versione successiva.

### 8.7 Trasmissione e caching

- `token-ref = BLAKE2s-256(token-bytes)[0..16]`
- L'HELLO contiene soltanto dei `token-ref`, non i token stessi. Un peer può fornire
  ulteriori token durante la connessione con `$present` (sezione 7.1).
- **Entrambe le parti presentano** (0.95): un nodo inserisce i riferimenti dei propri token
  (`held/`, 11.4) come iniziatore in HELLO_I e come responder in HELLO_R, di nuovo per ogni
  connessione; un token aggiunto con `admin.tokens.put` lo presenta sulle connessioni aperte
  con `$present` (11.1), dove rientra nella selezione (punto successivo). Così anche l'iniziatore
  può verificare i token del responder, ad es. i gruppi di un fornitore nel bilanciamento del
  carico (13.5).
- **Selezione per peer remoto** (dalla 0.97, PLANUNG EL26): un nodo comunica a un peer remoto
  P soltanto i propri token che possono valere presso P: prima quelli di un invito il cui
  nodo invitante, o uno dei dispositivi di quest'ultimo, è P (`held/<ref>.from`, 11.4,
  esclusi quelli segnalati come `lost`), poi quelli senza `.from`; uno il cui `.from` nomina
  solo altri nodi, mai. Al massimo 8: tanti sono i `token-ref` che l'HELLO contiene a partire
  dal livello di metadati 1 (4). La stessa selezione vale per HELLO_I, per HELLO_R (non appena
  HELLO_I indica l'ID del peer), per `$token` e per la presentazione con `$present`; alla
  propria connessione con un relay si applica la selezione per il relay. Altrimenti un nodo con
  più di 8 token non potrebbe più scegliere, e ogni peer remoto verrebbe a conoscere i
  riferimenti di tutti i suoi token.
- Finché i token dell'HELLO non sono stati caricati o rifiutati, il nodo trattiene i CALL
  (eccetto `$token` e `$present`), in entrambe le modalità e al più tardi fino alla scadenza
  dell'ammissione (8.10). Altrimenti sarebbe il caso a decidere se una chiamata, consentita solo
  da un tale token, riceve `403`. I NOTIFY non vengono trattenuti.
- Se l'Authorizer non conosce un riferimento, chiama `$token(token-ref)` sul peer.
  DEVE verificare l'hash e DOVREBBE memorizzare in modo permanente il token (con il sigillo)
  sotto il suo riferimento. L'hash copre solo `token-bytes`.
- Dalla seconda connessione in poi i diritti costano così solo 17 byte per token.
- Un Authorizer DEVE verificare i limiti di dimensione prima di deserializzare un token, e
  verificare le firme solo dopo (controllo preliminare in 8.2, limiti nella sezione 9.2).
- Alla presentazione l'Authorizer verifica in questo ordine: controllo preliminare (8.2), già
  presente (stesso `token-ref`), numero dei token del peer (9.2), firma di un
  root fidato, revoca (8.8), nel profilo `pq` il sigillo (8.11), infine
  se `holder` nel blocco authority contiene l'ID del peer di chi presenta. Un token di un
  altro peer non conta (non occupa alcun posto e non fa ammettere). Il nodo legge
  l'holder dal Protobuf senza valutazione: facts `holder` con esattamente un
  term `bytes` nel blocco authority.
- Dall'HELLO e da `$present` il nodo recupera al massimo `tokensPerPeer` riferimenti
  (9.2), volentieri in parallelo; ignora i riferimenti che non sono lunghi 16 byte. Se
  un singolo token fallisce (`ERROR 404`, hash errato, rifiutato), non conta solo quello.
- Vengono memorizzati solo i token che hanno superato tutte le verifiche alla presentazione.
  L'archivio non è fidato: un token preso dall'archivio viene verificato di nuovo per intero a
  ogni presentazione (root, revoca, sigillo, holder). Formato su
  disco in 11.4. Le cache dei token e dei manifest hanno un limite massimo fisso ed
  eliminano le voci usate meno di recente (sezione 9.2).

### 8.8 Revoca

- Ogni blocco ha un **ID di revoca**: la sua firma (Ed25519, 64 byte).
- Un root pubblica le revoche come elenco che può solo crescere. Ogni voce è firmata,
  con `external_aad = "alligator/2 revoke"` (non viene trasmesso):
  - Profilo `classic`: `COSE_Sign1 { payload: [root-id, seq: uint, revocation-id, until:
    uint] }`, Ed25519.
  - Profilo `pq`: `COSE_Sign` con **due** firme sulla stessa payload, Ed25519
    e ML-DSA-65. Entrambe DEVONO essere valide. Una voce è grande circa 3,5 KB e viene
    trasmessa una sola volta per nodo.
  - Header: il protected header di ogni firma contiene solo l'algoritmo, `{1: -8}`
    (EdDSA) o `{1: -49}` (ML-DSA-65); gli unprotected header e il protected header
    del `COSE_Sign` stesso sono vuoti. La firma Ed25519 viene per prima. ML-DSA-65
    firma la `Sig_structure` della RFC 9052 senza un contesto proprio. Nota: −49 proviene
    da draft-ietf-cose-dilithium e verrà adattato se la IANA assegnerà un numero
    diverso.
  I nodi recuperano le nuove voci in modo incrementale tramite `$revocations(root-id, since)`.
- **Verifica** (DEVE, `vectors/revocation.json`): la payload è esattamente `[bstr, uint,
  bstr .size 64, uint]`, codificata in modo deterministico (ricodificata, è identica byte per
  byte; una `seq` come numero in virgola mobile non è valida), `seq` e `until` sono al massimo
  2^53−1, e il suo `root-id` è il root configurato. La firma Ed25519 viene verificata secondo
  la regola in 1. L'unprotected header è una map vuota, i
  protected header sono esattamente `a1 01 27` o `a1 01 38 30`. Nel profilo `pq` il
  protected header del `COSE_Sign` è una `bstr` vuota, ci sono esattamente due firme
  nell'ordine Ed25519, ML-DSA-65, e la chiave ML-DSA corrisponde all'hash
  nell'ID del root. Un nodo senza ML-DSA-65 DEVE trattare come non valide le voci nel
  profilo `pq`.
- **Risultati** dell'acquisizione di una voce: `ok` (nuova, memorizzata, l'ID di
  revoca passa nell'Authorizer), `known` (`seq` già presente), `expired`
  (`until` superato: non memorizzata, ma fa avanzare la più alta `seq` nota), `root` (root
  non configurato), `invalid`.
- `until` è la scadenza più tarda del token revocato (tempo Unix in secondi). Dopo di essa
  il token è comunque non valido, e ogni nodo DOVREBBE eliminare la voce (14.3). Così
  l'elenco non cresce per sempre. Il root DEVE impostare `until` almeno alla scadenza del
  token, altrimenti dopo l'eliminazione tornerebbe valido. Per un token senza
  scadenza imposta `until = 0`; tali voci non vengono mai eliminate. Gli strumenti DOVREBBERO
  ricavare `until` dalla scadenza nel blocco authority (le restrizioni possono solo
  accorciarla) e impostare `0` se non conoscono il token, ma soltanto
  l'ID di revoca.
- `seq` DEVE partire da 1 per ogni root e aumentare esattamente di 1. Un nodo scarta una
  voce di cui conosce già la `seq`. Per ogni root tiene a mente la `seq` **senza
  lacune**: la più alta fino alla quale conosce ogni `seq`; le voci scadute (`expired`) e
  quelle eliminate dopo `until` contano come note. Se `seq` 7 arriva prima della 6 (ad es.
  tramite `admin.revocations.put`), la `seq` senza lacune resta a 5 finché non c'è la 6.
- Se un token contiene un ID revocato, non è valido. La revoca di un blocco di
  attenuazione successivo colpisce solo la copia ristretta.
- Se l'archivio elimina una voce dopo `until`, anche l'Authorizer ne dimentica
  l'ID di revoca (il token è comunque scaduto). Così neanche l'insieme degli
  ID revocati cresce per sempre.
- `$revocations` è sempre consentito, senza alcun diritto nel token, perché le voci sono
  pubbliche e firmate. In modalità chiusa il nodo risponde alla richiesta
  solo dopo l'ammissione (8.10). Un nodo PUÒ limitare le richieste per peer.
- Risposta: tutte le voci memorizzate con `seq > since`, in ordine crescente, come item;
  il risultato è la più alta `seq` nota. Se il nodo non conosce il root, risponde
  senza item con `null` (non 404, il metodo esiste). Da ciò il richiedente capisce
  che deve interrogare un altro peer.
- Per ogni root configurato un nodo DOVREBBE richiedere nuove voci almeno ogni 15 min
  a un peer che conosce anch'esso questo root, e inoltrarle ai peer
  che le richiedono. L'intervallo vale **per root, non per
  connessione**: se l'ultima richiesta su una qualsiasi connessione è più recente, non
  richiede di nuovo. La richiesta parte dalla `seq` senza lacune (`since`), così le voci
  mancanti vengono recuperate. Un risultato `null` o un
  errore non contano come richiesta (un'altra connessione può richiedere subito),
  `ERROR 404` sì. Una richiesta accetta al massimo 10 000 voci (9.2).
- Un nodo può trattenere delle revoche. La revoca è perciò un complemento,
  non un sostituto delle durate brevi: i token DOVREBBERO essere validi al massimo 90 giorni.

### 8.9 Esempio

Un root emette un token per il peer A:

```
// blocco authority, firmato dal root
holder(hex:ed017a3f…c901);
group("admins");
right("echo");
check if time($t), $t < 2027-06-30T00:00:00Z;
```

Il nodo N configura localmente:

```
group_prefix("admins", "kontakte.");
group_right("admins", "lb.addrs");
```

A chiama `kontakte.put` su N. N imposta quindi `peer(hex:ed017a3f…c901)`,
`method("kontakte.put")` e `time(…)`. Si applica la 4ª policy: A ha `holder` e
`group("admins")`, e `"kontakte.put"` inizia con `"kontakte."`. Il check di scadenza è
soddisfatto, quindi la chiamata è **consentita**.

### 8.10 Modalità chiusa (predefinita)

In modalità chiusa un nodo risponde solo ai peer che ha **ammesso**.
Ciò impedisce che chiunque conosca l'`appKey` possa spiare il manifest e le
descrizioni.

- Un peer è ammesso se è connesso tramite il trasporto locale (subito,
  senza token e senza scadenza, 11.1), se è un proprio dispositivo non perduto oppure
  un nodo invitante o uno dei suoi dispositivi da `held/<ref>.from` (dalla 0.94,
  2, PLANUNG IG9; senza diritti, affinché i loro messaggi arrivino) oppure
  se presenta almeno un token che
  è firmato da un root fidato, contiene nel blocco authority `holder` con
  il suo ID del peer e non è revocato (verificato alla presentazione, 8.7). La scadenza e le
  restrizioni continuano a essere verificate dall'Authorizer a ogni chiamata. Ciò vale anche
  per i root con ambito, persino con elenchi vuoti (8.12): l'ammissione è una questione di
  firma.
- Con il primo messaggio di trasporto valido del peer il nodo recupera i token
  sconosciuti con `$token`. Qui vale il blocco di invio del responder (sezione 4). Se
  tutti i token sono in cache, l'ammissione è decisa subito e non costa nulla.
- Fino all'ammissione il nodo risponde solo a `$token`, `$present` e (con `invite`, dalla
  0.84) `$invite`. Le altre chiamate, anche `$revocations`, le trattiene. Se il peer non è
  ammesso dopo la scadenza (`admissionS` in 11.4, predefinito 10 s), il nodo chiude la
  connessione (misurata presso il nodo a partire dalla fine
  dell'handshake; presso il peer si aggiunge il tempo di transito). Allo scadere della
  scadenza verifica
  ancora una volta, perché nel frattempo un token può essere arrivato tramite un'altra
  connessione. La scadenza vale solo fino all'ammissione: per un peer ammesso non ha
  più alcun effetto, dopodiché decide ogni singola chiamata.
- **Riscatto** (dalla 0.84, PLANUNG EL12, IE6): finché è in corso un `$invite` del peer, la
  scadenza è sospesa, al massimo 120 s dall'inizio della chiamata; poi continua a decorrere
  con il tempo residuo. Se ce ne sono più di uno in corso, è sospesa fino alla fine
  dell'ultimo. Se il riscatto ha successo,
  il nuovo token si considera presentato, e il peer è ammesso prima che la scadenza riprenda.
- Se un token viene revocato (8.8), l'Authorizer lo rimuove immediatamente, per tutte le
  connessioni. La connessione resta aperta e il peer ammesso; ogni chiamata che
  solo questo token consentiva riceve `ERROR 403`. Il peer può presentare un
  nuovo token con `$present`. Una nuova connessione con solo questo token non viene più
  ammessa.
- Un peer che presenta solo token revocati o token di root sconosciuti non viene mai
  ammesso. Dopo la scadenza il nodo chiude la connessione; le sue chiamate
  trattenute terminano presso il peer con il codice locale 502 (connessione persa, 6.4), non
  con `403`. Così non viene a sapere se il nodo conosce il suo token.
- **Connessioni proprie** (dalla 0.76): se il nodo ha instaurato la connessione da sé
  (iniziatore Noise, ad es. verso il proprio relay, un assistente di raggiungibilità o un
  servizio che chiama), non la chiude dopo la scadenza. Il peer non
  ammesso riceve `ERROR 403` per le chiamate trattenute e per quelle successive finché non
  presenta un token con `$present`; `$token`, `$present` e `$ping` continuano a funzionare.
  Con ciò non si aggiunge
  alcun diritto. Trovato in 4b.6: altrimenti un nodo in modalità chiusa interrompe dopo 10 s
  la sua prenotazione presso un relay che non ha alcun token presso di lui.
- Le chiamate trattenute contano ai fini delle chiamate in entrata aperte (6.5, altrimenti
  `ERROR 429`) e della regola secondo cui un ID non deve essere attivo due volte (5.1).
  Dopo l'ammissione il nodo le elabora nell'ordine di arrivo. Un
  `NOTIFY` prima dell'ammissione lo scarta silenziosamente, così come ogni `NOTIFY` che
  l'Authorizer rifiuta (8.5).
- **Ammesso è il peer, non la connessione**: i token valgono per peer (8.5).
  Finché è aperta una connessione con i suoi token, ogni ulteriore connessione
  dello stesso peer è ammessa subito, anche senza riferimenti nell'HELLO. Con l'ultima
  connessione decadono i suoi token.
- La modalità vale in entrambe le direzioni: anche l'iniziatore può recuperare i token del
  responder da HELLO_R e verificarne le chiamate (ad es. le callback).
- La **modalità aperta**, in cui chiunque abbia l'`appKey` può chiamare `$manifest` e
  `$describe`, DEVE essere attivata esplicitamente. I metodi applicativi vengono verificati
  dall'Authorizer allo stesso modo in entrambe le modalità.

### 8.11 Root ibridi e sigillo PQ (profilo `pq`)

Se l'handshake proteggesse dai computer quantistici ma il root no, un
attaccante calcolerebbe semplicemente la chiave root Ed25519 e si emetterebbe un token per il
proprio ID del peer. Per questo nel profilo `pq` i root sono ibridi.

- **ID del root** (68 byte) = `0x82 0x80 0xC0 0x01` (varint, multicodec `0x300002`,
  private use) ‖ chiave pubblica Ed25519 ‖
  BLAKE2s-256(chiave pubblica ML-DSA-65). L'elenco dei root di un nodo contiene ID di root.
- **Sigillo**: il root firma inoltre ogni token con ML-DSA-65 (FIPS 204, variante
  pura, con contesto):

  ```
  seal = ML-DSA-65.Sign(sk-pq, root-id ‖ revocation-id-0, ctx = "alligator/2 seal")
  ```

  `revocation-id-0` è la firma Ed25519 del blocco authority (sezione 8.8). Essa
  vincola l'intero contenuto del blocco authority, compresa la chiave successiva. Costruire un
  altro blocco con la stessa firma significherebbe violare SHA-512 (ridotto a 252 bit).
  Non ci riesce nemmeno un computer quantistico. Poiché la firma è un campo
  fisso, il sigillo non dipende da come una libreria serializza il token.
- `$token` restituisce `[token-bytes, seal, root-pq-key]`. `root-pq-key` è la chiave pubblica
  ML-DSA-65 del root (1952 byte); il destinatario la verifica rispetto all'hash
  nell'ID del root e la memorizza.
- Un Authorizer nel profilo `pq` DEVE richiedere un sigillo valido per ogni token.
  Se manca o non è valido, il token non concede alcun diritto.
- Un root del profilo `classic` non può emettere sigilli. Un nodo nel profilo
  `pq` DEVE perciò rifiutarlo già in fase di configurazione (configurazione 11.4,
  `admin.roots.add`), invece di mantenerlo silenziosamente. Un root ibrido vale anche nel
  profilo `classic`; lì conta solo la sua parte Ed25519.
- Costi: sigillo 3309 byte, una volta per token e nodo, poi in cache. Nell'handshake e
  nelle chiamate: 0 byte.
- I blocchi di attenuazione non richiedono sigillo, perché possono solo restringere. Una
  restrizione non modifica il blocco 0; il sigillo resta quindi valido e viene inoltrato con la
  copia ristretta.
- **Rischio residuo**: i blocchi di attenuazione sono concatenati con Ed25519. Chi possiede una
  copia ristretta *e* dispone di un computer quantistico potrebbe rimuovere le restrizioni.
  Gli servirebbe però anche la chiave dell'holder, perché il token è vincolato al suo
  ID del peer. Le copie ristrette devono perciò andare solo a processi di cui
  l'holder si fida comunque.
- I record di indirizzo restano su Ed25519: un record falsificato può solo indirizzare verso un
  indirizzo sbagliato, dove l'autenticazione PQ fallisce (sezione 4.1). Questo è DoS,
  non un'intrusione.

### 8.12 Ambito per root (dalla 0.96)

Un nodo PUÒ assegnare a un root di cui si fida un **ambito**: quali metodi
i token di quel root consentono direttamente e quali gruppi attestano. Così un
centro di calcolo può autorizzare soltanto `rechnen.*` e attestare i propri server come
`zone:ch`, un partner soltanto membri di `org:partner`. L'ambito è puramente locale: token,
protocollo e versione del protocollo restano come sono, e nodi diversi possono limitare lo
stesso root in modi diversi. Dalla 0.96 sono così unificati anche i root con ambito della 0.82
(il root degli inviti e i root dei propri dispositivi, 2) (PLANUNG ZB1).

- **Forma** (11.4): una voce in `roots` è un ID di root in forma testuale (senza ambito)
  oppure `{"id": root-id, "scope": {"prefixes": [* name], "groups": [* name]}}`. Un oggetto
  senza `scope` (o con `null`) significa senza ambito. Nella configurazione verificata
  (`admin.config.get`, riscrittura) un root senza ambito compare sempre come testo, uno
  con ambito sempre come oggetto con entrambi gli elenchi.
- **Allowlist**: `prefixes` sono prefissi di metodo come per `right_prefix` (`""` = tutti
  i metodi); limitano solo i diritti **diretti** derivanti da `right` e `right_prefix`.
  `groups` sono nomi di gruppo interi: solo queste appartenenze possono essere attestate dai
  token del root, e i diritti che `access.datalog` assegna a questi gruppi (8.4) valgono per
  ogni metodo eccetto `admin.*`. Se un elenco manca o è vuoto, sotto questo aspetto
  nulla è consentito: `{"prefixes": [], "groups": ["chat"]}` concede diritti solo tramite il
  gruppo `chat` (così sono registrati il root degli inviti, con cui vengono emessi anche i
  contro-token, e
  i root dei propri dispositivi, ciascuno con i gruppi di `invite.groups`),
  `{"groups": ["org:partner"]}` senza una voce per
  `org:partner` in `access.datalog` attesta soltanto l'appartenenza. Al massimo 32
  voci per elenco; i prefissi sono nomi secondo 8.3, `""` consentito (`node check` in tal caso
  avverte), i gruppi non vuoti.
- **Regole nel codice**: prima di valutare un token di un root con ambito, l'Authorizer
  decide nel codice quali regole valgono per il metodo: quelle dirette, se il metodo inizia con
  un prefisso dell'ambito, per `admin.*` solo con un prefisso che a sua volta inizia con
  `admin.` (`""` lì non conta); quelle tramite gruppi, se il metodo non inizia con `admin.`
  e l'ambito ha gruppi. Se non ne vale nessuna, il token viene saltato per questa
  chiamata. Ciò vale per tutti i metodi, anche `$lookup`, `node.*` e `node.load.*`.
  Nessun fact nel token può influenzare questa decisione.
- **Gruppi nella policy**: al posto delle policy di 8.5, per tali token vale una
  variante in cui ogni gruppo dell'ambito compare come costante, per ciascun gruppo:

  ```
  allow if peer($p), holder($p), method($m), group("org:partner"), group_right("org:partner", $m);
  allow if peer($p), holder($p), method($m), group("org:partner"), group_prefix("org:partner", $x), $m.starts_with($x);
  ```

  in aggiunta, se valgono le regole dirette, le due regole per `right` e `right_prefix`
  di 8.5, e `deny if true;`. Se le regole di gruppo non valgono, mancano. Non tramite
  facts come `allowed_group(…)` o `scope_group(…)`: i facts nel blocco authority agiscono come
  quelli dell'Authorizer, un root limitato potrebbe scriverli lui stesso nel token; una
  costante nella policy non può essere modificata da alcun token. L'Authorizer genera le tre
  varianti (diretta, gruppi, entrambe) una volta per root e le conserva finché non cambia
  l'ambito o `access.datalog`.
- **Protezione dalla presa di controllo**: i token di un root con ambito **non** consentono
  **mai** `admin.roots.*` e `admin.config.set` (11.1), nemmeno con `adminRemote` e un prefisso
  adatto; altrimenti il root potrebbe togliersi i propri limiti tramite `admin.roots.scope`.
  Tramite gruppi non consentono
  mai `admin.*`, anche se `access.datalog` vi associa un gruppo; gli altri `admin.*`
  solo direttamente con un prefisso che inizia con `admin.`.
- **Ammissione, revoca**: invariate (8.8, 8.10, 8.11); un token di un root con
  ambito fa ammettere il peer anche se non consente alcun metodo. La propria chiave
  non figura in `roots` e non ha mai un ambito.
- **Efficacia immediata**: se un ambito cambia (API di amministrazione o riavvio),
  l'Authorizer svuota la cache delle decisioni (8.5) e la cache dei gruppi (13.5);
  i token caricati restano caricati.
- **Prova dei gruppi** (13.5): di ogni token contano solo i gruppi nell'ambito
  del suo root, dopodiché `trustGroupsFrom` agisce come finora. I root di partner e di
  organizzazioni è preferibile registrarli con un ambito anziché con
  `trustGroupsFrom`.
- **Protezione dei dati**: l'ambito resta presso il nodo. Non entra in alcun HELLO, alcun
  record e alcuna risposta ai peer, solo nell'API di amministrazione; nomina prefissi e nomi
  di gruppo, non persone.
- I **nodi più vecchi** leggono un oggetto con `scope` in `roots` come errore (`type` prima
  della 0.82, `unknown` da 0.82 a 0.95) e non si avviano; quindi non funzionano mai senza il
  limite. Chi torna a una versione precedente rimuove prima gli ambiti.

Esempio (nodo di una clinica):

```json
"roots": [
  "ed01…eigener",
  {"id": "ed01…rz", "scope": {"prefixes": ["rechnen."], "groups": ["zone:ch"]}},
  {"id": "ed01…partner", "scope": {"prefixes": [], "groups": ["org:partner"]}}
]
```

Un token del centro di calcolo con `right_prefix("")` consente direttamente solo `rechnen.*`; un
token del partner con `group("admins")` non ottiene nulla, con `group("zone:ch")`
non attesta alcuna zona, con `group("org:partner")` riceve i diritti che `access.datalog`
assegna a `org:partner`, eccetto `admin.*`; nessuno dei due raggiunge `admin.roots.*` o
`admin.config.set`.

## 9. Sicurezza

### 9.1 Modello di minaccia

La specifica deve proteggere dai seguenti attaccanti:

| Attaccante | Capacità | Protezione |
|---|---|---|
| Intercettatore passivo | legge tutto il traffico, anche per decifrarlo in seguito | Noise, forward secrecy, profilo `pq` |
| Attaccante con un computer quantistico | rompe X25519 ed Ed25519, attivamente o retroattivamente | profilo `pq`: riservatezza e autenticazione ibride (4.1), root ibridi (8.11) |
| Osservatore di metadati | vede dimensioni, istanti, voci di discovery | livelli di metadati (5.3), ID oscurati (2), fallimento uniforme (4) |
| Peer con diritti di amministratore attraverso la rete | vuole prendere il controllo di un nodo | elenco dei root e impostazioni per impostazione predefinita solo in locale (11.1); nessun accesso completo senza token (8.1) |
| Abuso di `node.nat.dialback` | vuole far contattare computer altrui | solo l'IP del chiamante, 4 test al minuto, lo stesso indirizzo 1 volta (13.2) |
| Utente di un relay | vuole consumare banda o leggere il traffico | diritto necessario, limiti; all'interno cifratura end-to-end (13.3) |
| Chiamante di un workflow | vuole raggiungere attraverso il flow più di quanto gli sia consentito direttamente | token del flow solo con i diritti del flow, limitato ai nodi di destinazione; nessuna chiamata `admin.`, `$` o `flow.` dai flow (12.2, 12.3) |
| Attaccante attivo nella rete | modifica, ripete o scarta pacchetti | chiavi autenticate, AEAD, blocco d'invio del responder (4) |
| Estraneo senza `appKey` | raggiunge le porte | il messaggio 1 fallisce; limiti (9.2) |
| Partecipante senza diritti | completa handshake, genera un numero arbitrario di peer ID | modalità chiusa (8.10), limiti (9.2) |
| Peer autorizzato | vuole più di quanto consenta il suo token, o esaurire risorse | policy (8.5), crediti (6.3), limiti (6.5, 9.2), controllo degli argomenti (9.3) |
| Ladro di un token | ha i byte del token, ma non la chiave | vincolo `holder` al peer ID verificato tramite Noise |
| Ladro di una chiave di nodo o di root | si spaccia per il nodo o emette token | revoca, durate brevi, procedura di emergenza (9.4) |
| Partecipante malevolo alla discovery | fornisce record falsi, vecchi o troppo grandi | firma, `seq`, limiti, regole di dial (2) |
| Attacco alla catena di fornitura | dipendenza manipolata | requisiti per le implementazioni (9.3) |

**Non obiettivi** (rischi residui):
- **Chi parla con chi**: i livelli di metadati (5.3) nascondono contenuto, dimensione e, al
  livello 2, anche l'attività, ma non gli indirizzi IP degli interlocutori. Un relay (13.3)
  nasconde gli indirizzi IP dell'uno all'altro, ma vede esso stesso chi è connesso con chi.
  Lo nasconde completamente soltanto una rete di anonimizzazione.
- **Copie di token ristrette contro i computer quantistici**: vedi il rischio residuo in 8.11.
- **Tempo costante in JS**: JavaScript non garantisce un tempo di esecuzione costante.
- **Nodo compromesso con un token valido**: resta efficace fino alla revoca o alla scadenza.
- **DoS volumetrico**: contro i puri attacchi alla banda aiuta solo la protezione a livello di rete.
- **Errori nell'applicazione**: l'autorizzazione decide *chi* può chiamare un metodo, non
  che cosa fa l'handler con gli argomenti.

### 9.2 Limiti

Ogni nodo DEVE limitare le seguenti risorse. I valori sono raccomandazioni (DOVREBBE)
e possono essere configurati (nomi e intervalli ammessi in 11.4).

| Limite | Raccomandazione | In caso di superamento |
|---|---|---|
| Connessioni complessive (comprese le proprie, dalla 0.101) | 1024 | chiudere subito la nuova connessione; il nodo allora non ne apre nessuna propria (errore `limit`) |
| Connessioni per peer ID (comprese le proprie, dalla 0.101) | 4 | chiudere la nuova connessione; il nodo allora non ne apre nessuna propria (errore `limit`) |
| Connessioni per indirizzo IPv4 o per /64 IPv6 (IPv4 in IPv6, `::ffff:a.b.c.d`, conta come IPv4; le connessioni sul trasporto locale non contano, 11.1; dietro un proxy di `ws.trustedProxies` conta l'IP inoltrato, 3.1) | 16 | chiudere la nuova connessione |
| handshake in corso contemporaneamente | 64 | chiudere la nuova connessione |
| nuovi handshake per IP (escluso il trasporto locale, 11.1) | 10 al secondo | chiudere la nuova connessione |
| Durata di un handshake (su WebSocket dall'accettazione TCP, upgrade compreso, 3.1) | 10 s | chiudere la connessione |
| Tempo fino all'ammissione (8.10) | 10 s | chiudere la connessione |
| Timeout di inattività | 5 min senza chiamate aperte, incluse le `NOTIFY` in ingresso con handler in esecuzione (6.5); un `node.conn.hold` aperto (13.1) conta come chiamata aperta (non al livello di metadati 2 per i peer configurati) | `$goaway` con motivo 1 (6.6), poi chiudere |
| chiamate in ingresso aperte per connessione | 64 | `ERROR 429` (6.5) |
| byte in buffer per connessione (DEVE, 6.5) | 8 MB (item che l'applicazione non ha ancora prelevato; la dimensione può essere stimata) | non leggere più dal socket finché l'applicazione non ha elaborato dati (backpressure tramite il trasporto; nessun deadlock, perché il prelievo svuota il buffer; nota per le applicazioni in 6.5) |
| Token per peer | 8 | ignorare gli ulteriori |
| Dimensione di un token | 4 KB | ignorare il token |
| Blocchi per token | 8 | ignorare il token |
| Valutazione Datalog | 1000 fatti dai token, 100 iterazioni, 5 ms (da impostare sempre esplicitamente, i valori predefiniti delle librerie differiscono) | il token non concede alcun diritto per questa chiamata; non memorizzare in cache (8.5). Il tempo è tempo di orologio e sotto carico non sempre basta: se la valutazione termina a causa del tempo, il nodo DOVREBBE ripeterla una volta prima di rifiutare |
| Cache dei token | 10 000 voci | rimuovere quelle usate meno di recente |
| Voci per interrogazione di `$revocations` (8.8) | 10 000 | interrompere l'interrogazione, proseguire all'intervallo successivo |
| Cache dei manifest | 1 000 voci | rimuovere quelle usate meno di recente |
| Record di indirizzi | 16 indirizzi, 1 KB (senza `static-ek`) | scartare il record |
| Cache delle chiavi ML-KEM statiche | 10 000 voci | rimuovere quelle usate meno di recente |
| Recupero di chiavi statiche (4.1) per IP (escluso il trasporto locale) | 10 al minuto | chiudere la connessione senza risposta; voce `rejected` con `keyFetch` (9.3) |
| Ricostruzione per chiavi statiche (4.1) | 2 per richiesta di connessione | errore di connessione |
| tentativi di connessione contemporanei del gestore delle connessioni (13.1; anche con `"connect": false`; un tentativo tramite un relay conta come uno solo, contattare il relay a tal fine non occupa un altro posto) | 8 | attendere, nell'ordine in cui sono partiti |
| `node.nat.dialback` per chiamante | 4 al minuto, lo stesso indirizzo 1 volta | `ERROR 429` |
| `node.nat.dialback` contemporanei nel nodo | 4 | `ERROR 429` |
| `node.load.watch` per connessione | 1 | `ERROR 429` |
| `$invite`: tentativi falliti (`403`) per indirizzo IPv4, /64 IPv6 o peer del relay (dalla 0.84) | 5 in 10 min (finestra fissa dal primo tentativo fallito; `400` e `429` non contano) | `ERROR 429` fino alla fine della finestra |
| `$invite` nel nodo (dalla 0.84) | 4 contemporaneamente, 60 tentativi al minuto | `ERROR 429` |
| Argomenti di `$invite` (dalla 0.84) | 32 byte, con `back` 12 288 byte (CBOR della lista) | `ERROR 400` |
| Relay: prenotazioni | 128 | `ERROR 429` |
| Log di audit: voci | 100 al secondo (finestra fissa dalla prima voce) | scartare e contare; voce `dropped` (9.3) |
| Arretrato di un flusso live dell'API di amministrazione (11.1) | 1024 item | terminare il flusso con `ERROR 429` |
| Relay: connessioni inoltrate | 256 | `ERROR 429` |
| Relay: velocità dei dati per connessione | 1 MB/s | non leggere più (backpressure) |
| Relay: durata di una prenotazione | 1 h, poi rinnovare | terminare la chiamata con `DONE` |
| Esecuzione di un workflow | 100 passi, 60 s, 16 sottochiamate parallele, 8 MB, 10 000 unità di costo CEL | `ERROR 500` (12.4) |
| Workflow per flow host | 1000 | rifiutare `admin.flows.put` con `ERROR 429` |
| esecuzioni di workflow contemporanee per host | 256 | `ERROR 429` |
| Tentativi di connessione del gestore delle connessioni per IP di destinazione (IPv6 per /64, un nome DNS a sé; compresi i suggerimenti dell'applicazione; tramite un relay conta l'IP del relay, se a tal fine il gestore deve prima contattarlo) | 10 al minuto | saltare il tentativo |
| `node.conn.hold` aperti (13.1) | 1 per connessione, 256 nel nodo | `ERROR 429` |

Sulla valutazione Datalog: per il limite dei fatti le librerie contano tutti i fatti della
valutazione, anche quelli locali (8.4, fino a 10 000) e quelli della chiamata, ma li
controllano solo quando nascono nuovi fatti. Un nodo passa perciò alla libreria
`datalogFacts + Zahl der lokalen Facts + 21` (5 fatti della chiamata, al massimo 16 `arg`);
altrimenti, con una `access.datalog` grande, ogni token con una regola fallisce. Un limite
di passi, come quello che biscuit-auth (Rust, JS) ha in aggiunta (predefinito 1000), DEVE
essere disattivato (`max_steps` al valore massimo): `biscuit-go` non lo conosce, e già 300
fatti in un token o 2000 fatti locali lo superano, perché conta ogni fatto esaminato. Il
limite di tempo protegge dai token costosi, non da una macchina sovraccarica. Un nodo
DOVREBBE analizzare le policy e i fatti locali (8.4) una sola volta e valutare
l'authorizer una volta all'avvio con un token di prova che segue lo stesso percorso delle
chiamate reali (policy, fatti locali, fatti della chiamata, scadenza, prefisso).
Altrimenti il primo controllo può sforare il limite di tempo: in JS, senza riscaldamento,
dura circa 20 ms a causa della compilazione del WASM, con un token di prova troppo
semplice ancora 13 ms, con il percorso reale meno di 1 ms e in seguito circa 0,1–0,2 ms.

Perché serve il budget di byte: i crediti limitano solo il numero di item. Senza budget un
peer potrebbe nel caso peggiore occupare 64 chiamate × 16 item × 64 KB = 64 MB per
connessione.

### 9.3 Requisiti per le implementazioni

- **Controllare gli argomenti**: le librerie DOVREBBERO offrire per ogni metodo uno schema
  per gli argomenti (tipi, lunghezze; formato nella sezione 7.2) e controllarlo prima
  dell'handler. In caso di violazione il nodo risponde con `ERROR 400`. Senza schema, gli
  argomenti sono limitati solo dalla dimensione di un frame (5).
  - **Ordine**: metodo sconosciuto `404`, kind errato `400` (6.2), non consentito `403`
    (8.5), solo dopo lo schema `400`. Così un peer senza il diritto non può sondare gli
    schemi attraverso gli errori. Una `NOTIFY` con argomenti errati viene scartata
    silenziosamente.
  - **Messaggio** (DOVREBBE): `<pfad>: <grund>` con il percorso a partire da `args`, indici
    e chiavi intere tra parentesi quadre, chiavi testuali con il punto, ad es.
    `args[0].limits.connections: type`. Così tutte le implementazioni segnalano lo stesso
    testo.
  - Viene controllato `args`. Il nodo DOVREBBE controllare allo stesso modo `input` (item
    del flusso di ingresso), ogni item prima dell'handler: alla prima violazione termina la
    chiamata con `ERROR 400` e il messaggio a partire da `input` (ad es. `input.n: type`) e
    annulla l'handler; l'item errato non lo raggiunge. `item` e `result` descrivono
    l'output del nodo stesso.
  - **Controllare gli output** (`vectors/output.json`): il nodo chiamato DOVREBBE
    controllare il risultato e gli item prima dell'invio rispetto a `result` o `item`. Un
    item errato non arriva sulla linea; l'handler riceve l'errore al momento dell'invio,
    ogni invio successivo fallisce allo stesso modo, e la chiamata termina con `ERROR 500`
    senza testo (come un crash, nessun dettaglio dello schema agli estranei), anche se
    l'handler intercetta l'errore. In locale l'hook `onHandlerError` segnala il punto, ad
    es. `result.total: type` o `item: min` (percorso come per `args`, radice `result` o
    `item`). Se il risultato manca, viene controllato `null`. Il controllo è
    disattivabile nella libreria se è troppo costoso.
    Il chiamante PUÒ controllare da sé con l'opzione `validate`: la libreria recupera
    `$describe` una volta per connessione e controlla il risultato e ogni item quando
    l'applicazione lo preleva; al primo item errato annulla la chiamata (`ERROR 499`) e
    segnala in locale `item: …`, anche al successivo prelievo del risultato; un risultato
    errato lo segnala come `result: …`. Così non è costretto a fidarsi ciecamente di un
    nodo estraneo.
  Un metodo PUÒ stabilire un limite più basso per la dimensione degli item.
- **Log di audit**: un nodo DOVREBBE registrare: le chiamate rifiutate (403) con peer ID e
  metodo, gli errori di connessione (5.1), i token non validi, le connessioni respinte
  (9.2, 8.10). Il log stesso ha un rate limit (9.2). I peer ID vi compaiono in forma
  pseudonima; i periodi di conservazione e il troncamento degli indirizzi IP sono nella
  sezione 14.3.
  - **Voce** (DOVREBBE, `vectors/audit.json`): CBOR `audit-entry` (Appendice C), cioè
    `[zeit-ms, art, peer, ip, detail]`. `peer` è lo pseudonimo (16 byte, 14.3) oppure
    `null`, `ip` l'indirizzo nella notazione di 14.3 oppure `null` (sempre `null` per le
    connessioni sul trasporto locale, 11.1).
  - **Tipi**:

    | Tipo | Quando | `detail` | `peer` | `ip` |
    |---|---|---|---|---|
    | `forbidden` | `ERROR 403` su un metodo dell'applicazione; NOTIFY vietata dopo l'ammissione | nome del metodo | sì | no |
    | `token` | `addToken` con un esito diverso da `ok`/`duplicate` (8.7); il token di `$token` non corrisponde al riferimento | esito o `hash` | sì | no |
    | `conn` | lunghezza 0 o decifratura fallita | `transport` | sì | sì |
    | `conn` | CBOR o frame non validi, regola di 5.1 violata | `protocol` | sì | sì |
    | `rejected` | limite prima dell'handshake (9.2) | `total`, `handshakes`, `ip`, `rate` | no | sì |
    | `rejected` | limite per peer dopo l'HELLO (9.2) | `peer` | sì | sì |
    | `rejected` | recupero di chiavi statiche per IP (9.2, dalla 0.101) | `keyFetch` | sì | sì |
    | `rejected` | scadenza dell'ammissione superata (8.10) | `admission` | sì | sì |
    | `invite` | riscatto di un invito con `$invite` (2, dalla 0.83; scritto dalla 0.84) | motivo `ok`, `unknown`, `expired`, `used`, `declined`, `rate`, per un invito noto ` <id>`; mai il codice | sì | no |
    | `dropped` | prima voce dopo quelle scartate (rate limit) | numero come testo | no | no |

  - **Parsimonia** (14): l'indirizzo IP compare solo negli eventi della connessione
    (`conn`, `rejected`). Gli argomenti non finiscono mai nel log. Una normale fine della
    connessione, gli errori del socket e gli handshake falliti (senza peer ID, per lo più
    scanner; limitati da 9.2) non finiscono nel log. Una NOTIFY prima dell'ammissione
    viene scartata senza voce.
  - Gli errori di scrittura del log non fermano il nodo.
  - **Lettura** (`admin.log`, 11.1): con una cartella, dai file giornalieri a partire dal
    giorno di `since`, altrimenti dalla memoria. Un file con la fine danneggiata
    (interruzione durante la scrittura) viene letto fino alla prima voce che non si riesce
    a leggere.
- **Catena di fornitura**: il minor numero possibile di dipendenze, lockfile con versioni
  fisse, controllo regolare delle vulnerabilità note (ad es. `npm audit`, `govulncheck`,
  `cargo audit`). Le
  implementazioni crittografiche proprie (ad es. Noise in JS) DEVONO essere verificate con
  i vettori di test (Appendice B) e rispetto a una seconda implementazione.
- **Testi di errore**: con `ERROR 500` NON DOVREBBE essere inviato alcun testo di errore
  interno (stack trace, percorsi, messaggi di librerie). Il testo spetta solo ai codici
  che l'handler imposta deliberatamente.
- **Segreti**: i seed, `dk` e le chiavi derivate vengono sovrascritti dopo l'uso, per
  quanto il linguaggio lo consenta.
- **I log sono metadati**: un log con peer ID e metodi mostra chi ha fatto cosa e quando.
  I log DEVONO essere cancellati al più tardi dopo 30 giorni (14.3); i contenuti degli
  argomenti non vanno nel log.

### 9.4 Emergenza: chiavi rubate

- **Chiave di nodo**: revocare tutti i token di questo holder, generare una nuova chiave,
  emettere nuovi token.
- **Chiave di root**: rimuovere il root da tutti gli elenchi dei root (configurazione di
  ogni nodo), creare un nuovo root, riemettere tutti i token.
- Le reti DOVREBBERO usare root separati per ogni ambito di responsabilità, affinché una
  perdita non riguardi tutto.
- **Dati personali**: verificare se sono coinvolti dati personali e, in tal caso,
  rispettare gli obblighi di notifica (GDPR 72 h, LPD svizzera il più rapidamente
  possibile; sezione 14.5).

### 9.5 Ora

La scadenza dei token e la validità dei record di indirizzi dipendono dall'orologio. Chi
può manomettere l'orologio di un nodo (ad es. tramite NTP falsificato) può prolungare
token scaduti. I nodi DOVREBBERO perciò usare un'ora autenticata (NTS invece di NTP). Se
il proprio orologio si discosta di oltre 5 min dai tempi `seq` di record di indirizzi
recenti di altri peer, il nodo DOVREBBE segnalarlo nel log.

### 9.6 Computer quantistici

Un computer quantistico capace di rompere la crittografia romperebbe X25519 ed Ed25519.
ChaCha20 e BLAKE2s con 256 bit restano sicuri. Nel profilo `pq` ogni punto in cui un tale
computer potrebbe fare danni è protetto in modo ibrido:

| Cosa | Minaccia | Protezione nel profilo `pq` |
|---|---|---|
| Riservatezza | il traffico registrato oggi viene decifrato in futuro | ML-KEM-768 effimero (4.1) |
| Autenticazione dei peer | un attaccante attivo si spaccia per un peer | chiavi ML-KEM-768 statiche (1, 4.1) |
| Chiavi di root, token | token arbitrari falsificabili | sigillo ML-DSA-65 (8.11) |
| Revoche | revoche falsificabili (invalidare token altrui) | seconda firma con ML-DSA-65 (8.8) |
| Record di indirizzi e voci pkarr | dirottare verso indirizzi falsi | resta Ed25519: solo DoS, perché l'autenticazione PQ fallisce (8.11) |
| Blocchi di attenuazione | rimuovere restrizioni (utilizzabile solo con la chiave dell'holder) | rischio residuo (8.11) |

Tutto resta ibrido: un attaccante deve rompere sia lo schema classico sia quello
post-quantistico. Così nemmeno una futura debolezza nel solo ML-KEM o nel solo ML-DSA
causa danni.

Sostituibilità: tramite il prefisso multicodec di peer ID e root ID, i bit di `features` e
l'header dell'algoritmo in COSE.

Secondo la bozza NIST IR 8547, schemi come Ed25519 e X25519 dovranno essere considerati
deprecati dal 2030 e non più ammessi dal 2035. Il profilo `classic` è perciò solo
un'opzione di transizione.

## 10. Confronto con Alligator 1.x

| Cosa                      | Alligator 1.x                                 | Alligator v2                                   |
|---------------------------|-----------------------------------------------|-------------------------------------------|
| Indirizzi                 | URL `shs+tcp://key@host:port`, uno per voce   | peer ID + lista di multiaddr, record firmati |
| Handshake                 | SHS (~320 B, 2 RTT) + intero manifest         | Noise IK, 1 RTT; 4,7 KB (`pq`) o 222 B (`classic`) |
| Manifest                  | a ogni connessione, con `desc`/`usage`        | hash di 16 byte, recupero solo in caso di cache miss |
| Indirizzamento dei metodi | percorso stringa per ogni chiamata            | ID intero (1 byte)                        |
| Modello di chiamata       | async/source/sink/duplex, nessun risultato per i flussi | una primitiva + notify, risultato anche con i flussi |
| Overhead per messaggio    | box stream 34 B per chunk                     | 18 B per pacchetto raggruppato            |
| Controllo di flusso       | nessuno                                       | crediti per chiamata                      |
| Diritti                   | gruppi/identità replicati (sincronizzazione completa) | Biscuit, verificato in locale, in cache per hash |
| Inattività                | ping dell'applicazione ogni 15 s per connessione | 0 byte                                 |
| Post-quantistico          | no                                            | profilo `pq` predefinito: riservatezza, autenticazione e root ibridi |
| Metadati                  | dimensioni e peer ID visibili                 | padding predefinito, traffico di copertura selezionabile, ID oscurati |
| Amministrazione           | app di amministrazione, identità e gruppi tramite replica | API di amministrazione uniforme, token firmabili offline |
| Raggiungibilità           | non fa parte di Alligator 1.x                 | instaurazione automatica, relay, hole punching, bilanciamento del carico |
| Workflow                  | no                                            | collegare funzioni in un grafo, offrirle come nuovo metodo |
| Protezione dal sovraccarico | nessuna                                     | limiti per connessioni, chiamate, byte, token |

## 11. Amministrazione

Una rete si amministra con il comando `alligator` (un programma in Rust, dalla 0.53; riga
di comando e in seguito app desktop, vedi `PLANUNG.md`; output in tedesco o in inglese
secondo la lingua di sistema, `--lang de|en`). Lo stesso comando avvia anche i nodi:
`alligator run [node.json] [--engine rust|node|go] [--program datei]
[--module datei.ts]…` con API di amministrazione. `rust` (predefinito) esegue il nodo nel
processo, `node` in Node.js con le funzioni e i flussi dei moduli (ciascuno esporta
`methods`; `--module` sceglie `node` da sé), `go` con il programma `alligator-node` o con un
programma proprio che usa la libreria. Ogni engine si annuncia con una riga JSON su stdout
(`peer`, `addresses`, `webSockets`, `local`, `discovery`, `methods`; `webSockets` dalla
0.90: gli URL dei listener WebSocket secondo 3.1; dalla 0.110 `"newKey": true`, se il nodo ha
appena creato il proprio seed, 11.4).
Tutte le altre righe dell'engine, prima e dopo la riga di avvio, `alligator run` le trasmette
invariate (dalla 0.106; prima lo standard output successivo alla riga di avvio andava perso).
Se dopo 15 s manca ancora la riga di avvio, il comando dice che cosa sta aspettando e continua
ad aspettare. Il testo di avvio indica la provenienza dei metodi propri (moduli o il
programma). Ctrl+C termina l'engine in modo pulito (lo riceve esso stesso) e il comando
segnala «nodo terminato» ("node stopped"); un secondo Ctrl+C lo termina subito.
`alligator ui` avvia l'app desktop (`alligator-ui` accanto al comando, Tauri, dalla 0.55);
dalla 0.57 può anche firmare (file del root, token, revoche, ticket con codice QR) e dalla
0.58 avviare nodi come `alligator run` (gli stessi engine e la stessa riga di avvio),
crearne di nuovi come `alligator node init` e modificare `node.json`. I nodi avviati
dall'app continuano a funzionare quando la finestra è chiusa (icona nell'area di notifica)
e terminano con l'app. Dalla 0.59 è disponibile come installer con aggiornamenti firmati
(11.5). Un ticket da `node.json` senza indirizzi indicati prende gli indirizzi di ascolto
esclusi `0.0.0.0`, `::` e la porta 0 (che solo il sistema sceglie al momento dell'ascolto).
`root`, `token`, `ticket` e `release` (firma degli aggiornamenti, 11.5) funzionano offline
con la chiave di root, `node …` parla con nodi in esecuzione. Questa sezione stabilisce che
cosa ogni implementazione di nodo DEVE offrire a tal fine, affinché un amministratore possa
amministrare allo stesso modo nodi in JS, Go e Rust.

`alligator new project|network|service <name>` (dalla 0.110) crea progetti: il codice di ogni
servizio sotto `services/<name>` (Rust, TypeScript o Go), separate da esso le impostazioni per
ogni rete sotto `networks/<netz>/<service>` (`node.json` e `access.datalog` secondo 11.4,
senza seed) e per ogni rete un `net.json` con `appKey`, profilo, root e l'indirizzo di ascolto.
Il root di ogni rete si trova al di fuori del progetto, in `.alligator` nella cartella
dell'utente (`ALLIGATOR_HOME`). `project.json` e `net.json` li legge solo il comando; a un nodo
in esecuzione serve soltanto la propria cartella con `node.json`.
`alligator dev [name]… [--network dev]` (dalla 0.110) compila e avvia i servizi di un progetto
con lo strumento del loro linguaggio (riconosciuto da `Cargo.toml`, `package.json` o `go.mod`)
e con le impostazioni di questa rete, mostra il loro output preceduto dal nome e ricompila e
riavvia un servizio quando cambiano il suo codice o le sue impostazioni. Se la compilazione non
riesce, resta in esecuzione la versione precedente.

La riga di comando raggiunge un nodo in esecuzione tramite l'API di amministrazione
(`alligator node …`, informativo):
- **Destinazione locale**: basta `node.json`; da esso derivano peer ID, app key, profilo e
  indirizzo del trasporto locale (11.1). Non serve un token.
- **Destinazione attraverso la rete**: peer ID, indirizzo, app key, profilo e un token che
  il root ha emesso per l'amministratore. L'amministratore è un peer con identità propria
  (`admin.seed`, da non inserire mai nel repository, come `node.seed`); DOVREBBE usare la
  stessa identità anche in locale, affinché il log di audit lo riconosca.
- La destinazione memorizzata (`admin.target.json`) contiene solo percorsi e informazioni
  pubbliche, nessuna chiave.
- **Destinazione non indicata** (dalla 0.104): prima le opzioni, poi la destinazione
  memorizzata, poi il `node.json` nella cartella di lavoro; `--node` accetta anche una cartella
  (il suo `node.json`). Dove sono richiesti peer ID e indirizzo basta un ticket (2):
  `--peer alg1…` (testo o file, `--addr` allora solo in aggiunta) e
  `node connect <node.json|ordner|ticket|peer-id>`; il profilo si ricava dal peer ID. Anche
  `token issue` accetta un ticket al posto del peer ID.
- **Messaggi chiari** (dalla 0.104): se all'indirizzo nessuno è in ascolto (nessuna pipe,
  nessun socket, TCP rifiutato), lo strumento segnala «nessun nodo in esecuzione» ("no node
  running") o «nessuno risponde» ("nothing answers") anziché un handshake fallito (Rust:
  `TransportError::Unreachable`). I codici 403, 404, 429, 499, 502, 503 e 504 compaiono con una
  spiegazione. Un indirizzo che Git Bash ha trasformato in un percorso
  (`C:/Program Files/Git/ip4/…`) viene rifiutato dal comando con un rimando a
  `MSYS_NO_PATHCONV=1`. `alligator --version` indica la versione.
- **Output leggibile** (dalla 0.104): i tempi come data (`since`, `end` in `node peers`),
  `addresses` vuoto come avviso che il nodo non conosce alcun indirizzo pubblico, i byte che
  `$describe` descrive come multiaddr (ad es. `node.nat.observed`) come testo.
  `node methods --own` mostra solo i metodi senza `admin.` e `node.`. `node call` chiama i
  metodi di protocollo `$manifest`, `$lookup`, `$describe` e `$ping` tramite il loro ID fisso
  (7.3). La tabella di `--candidates` ha colonne allineate e peer ID abbreviati (6 caratteri …
  6 caratteri, come l'app). Le descrizioni dei metodi integrati (`desc` in `$describe`) non
  riportano numeri di PLANUNG.
- **Chiamare come un nodo** (dalla 0.107): attraverso la rete (`--peer`),
  `--as <node.json|ordner>` usa l'identità di quel nodo e i suoi token da `held/`, prima quelli
  per la destinazione (come il nodo stesso, EL26), al posto di `admin.seed` e `--token`;
  l'`appKey` viene dal suo `node.json`. Così si chiama ad es. come nodo invitato. In locale
  `--as` non vale. `node config set invite.groups='["g"]'` attiva gli inviti.
- **Annullare** (dalla 0.106): Ctrl+C durante `node call` (anche con `--balance`) annulla la
  chiamata con CANCEL (ERROR 499, 6.1), chiude la connessione in modo ordinato e lo segnala; un
  secondo Ctrl+C termina subito il comando.
- Un handshake fallito silenziosamente (9.3) appare identico allo strumento sia che il
  peer ID o l'app key siano errati sia che sia intervenuto un limite. Uno strumento
  DOVREBBE perciò ripeterlo poche volte con pause crescenti (ad es. 250, 500, 1000 ms) e
  poi indicare tutte le possibili cause.
- Se il nodo chiude la connessione solo dopo l'handshake (non ammesso, 8.10: nessun token
  valido entro la scadenza), lo strumento vede `502` alla prima chiamata. DOVREBBE
  segnalarlo come «non ammesso» („nicht zugelassen“), con le cause: nessun token per il
  proprio peer ID, token scaduto o revocato, root sconosciuto al nodo, limite del nodo.
- La propria identità ha per ogni profilo un peer ID distinto (stesso seed). Uno strumento
  DOVREBBE mostrarli entrambi; un token per lo strumento indica l'ID nel profilo del suo
  root.
- **`node call` per tipo** (0.68): il tipo è indicato nel manifest (7.1). Una chiamata
  mostra il risultato, notify niente. Una source mostra i suoi item uno per riga (JSON,
  byte come `hex:…`); con `--out datei` gli item di byte vanno nel file, un item diverso è
  un errore. Sink e duplex inviano `--in datei` in blocchi di 32 KiB come byte, altrimenti
  un item per ogni riga dello standard input (JSON, `hex:…` o testo; le righe vuote non
  contano, fine con Ctrl+Z o Ctrl+D); un duplex mostra le risposte mentre invia. Dopo un
  flusso segue il risultato come ultima riga, a meno che sia `null` (sempre per un sink).
  `--in` vale solo per sink e duplex, `--out` solo per source e duplex. Con `--balance`
  (13.5) vale lo stesso; un sink distribuito riceve il suo input in anticipo come lista,
  perché può ricominciare altrove. Alla fine il comando chiude le sue connessioni in modo
  ordinato (6.6), così anche una notify viene inviata con certezza (dalla 0.69; prima
  attendeva a tal fine una risposta di `$describe`).
- Se un metodo ha uno schema degli argomenti (`args` come tupla, 7.2), uno strumento
  grafico DOVREBBE offrire un modulo ricavato da esso (un campo per elemento secondo il
  tipo, `opt` in coda lasciato vuoto = omesso) e JSON solo su richiesta. Liste e mappe come
  voci da aggiungere e rimuovere, i campi opzionali di una `struct` da attivare, per
  `union` prima la forma; lo stesso per gli item del flusso di ingresso (`input`).
- Uno strumento mostra i segreti mascherati finché non vengono scoperti: token, ticket,
  passphrase, l'app key (anche in `node.json` nell'editor). La copia restituisce il valore
  completo. Gli ID (peer, root, revoche) non sono segreti; uno strumento DOVREBBE comunque
  poterli mascherare ovunque su richiesta (sguardi da sopra la spalla).
- File: un valore è limitato a poco meno di 64 KB (5). Uno strumento invia perciò un file
  a metodi di tipo 1 o 3 come sequenza di item di byte (blocchi fino a 60 KB) e, su
  richiesta, scrive in un file, concatenati, gli item di byte del tipo 2 o 3.
  PUÒ leggere da un file, o salvare in un file, singoli valori di byte (argomento,
  risultato) fino a 60 KB. I file sono letti e scritti dalla parte che ha accesso ai file,
  non dall'interfaccia.
- Gli argomenti sulla riga di comando sono JSON, i byte `hex:…`; la risposta mostra i byte
  come `hex:…` e i peer ID come testo. Gli errori sono mostrati con il codice e il
  messaggio del nodo, ad es. `400 args[0].seed: unknown` (9.3).

### 11.1 API di amministrazione

L'API di amministrazione è composta da normali metodi dell'applicazione con il prefisso
`admin.`. Figurano nel manifest, il nodo assegna loro gli ID come per tutti i metodi
dell'applicazione, e l'authorizer li controlla secondo la sezione 8. Un amministratore
ottiene l'accesso ad es. con `right_prefix("admin.")`. In assenza di altra scelta, le
implementazioni assegnano gli ID da 40 a 54 nell'ordine della tabella (da `admin.status` 40
a `admin.config.set` 54, senza `admin.privacy.*`), più `admin.privacy.export` 55 e
`admin.privacy.delete` 56, `admin.roots.info` 83 e `admin.roots.scope` 84 (0.96; 57–65 sono
assegnati a `node.load.*`, `node.nat.*` e `node.relay.*`, 66–81 a inviti e dispositivi
propri, 82 a `node.conn.hold`, 90–92 alla DHT); un'applicazione PUÒ sceglierne altri.
`$describe` fornisce per ogni metodo di amministrazione `desc`, `args`, per i flussi
`item`, e `result` (7.2); gli schemi si trovano in `vectors/schema.json` (`admin`) e sono
gli stessi byte in tutte le implementazioni.
`admin.config.set` accetta una `struct` con `mode` (`open`/`closed`), `listen`, `limits`
(mappa con `uint`), `metadata` (`uint`, 0–2), `adminRemote`, `trustGroupsFrom` (lista di
root ID o `null`, 0.95) e `invite` (mappa, dalla 0.107); ogni altra chiave è `unknown`.
`limits` e `invite` modificano solo le chiavi indicate, le altre restano; viene controllato
l'intero `node.json` che ne risulta (11.4).

| Metodo | kind | Argomenti | Risultato o item |
|---|---|---|---|
| `admin.status` | 0 | `[]` | `admin-status` (Appendice C) |
| `admin.peers` | 2 | `[live: bool]` | Item: `peer-info` (Appendice C); risultato: numero degli item |
| `admin.log` | 2 | `[since: uint, live: bool]` | Item: voci del log di audit (9.3, `audit-entry`) a partire da `since` (tempo in ms); risultato: numero degli item |
| `admin.roots.ls` | 0 | `[]` | `[* root-id]`: i root di `node.json`, senza il proprio (8.1), compresi quelli con ambito (dalla 0.96; dalla 0.82 alla 0.95 questi arrivavano come oggetto) |
| `admin.roots.info` | 0 | `[]` | `[* root-info]` ordinati per ID in forma testuale, senza il proprio; `scope` solo per un root con ambito (8.12, dalla 0.96) |
| `admin.roots.add` | 0 | `[root-id, ? root-pq-key / null, ? scope]` | `null`, anche se il root è già presente; `root-pq-key` nel profilo `pq` (11.4); se il root non corrisponde al profilo, `ERROR 400`. `scope` (dalla 0.96, al posto di `groups` della 0.82) vale solo per un root nuovo, uno esistente resta com'è; un ambito errato `ERROR 400` |
| `admin.roots.scope` | 0 | `[root-id, scope / null]` | `null`; imposta l'ambito (8.12), `null` lo rimuove; `ERROR 404` se il root non è in `node.json`, `ERROR 400` per un ambito errato, con i riscontri (dalla 0.96) |
| `admin.roots.remove` | 0 | `[root-id]` | `null`; un root ID non valido dà `ERROR 400` (prima di 404), `ERROR 404` se non è in `node.json` |
| `admin.groups.ls` | 0 | `[]` | `[* group]` ordinati per nome (`group` in Appendice C, 8.4) |
| `admin.groups.set` | 0 | `[name, [* methode], [* präfix]]` | `null`; sostituisce interamente il gruppo; senza metodi e prefissi `ERROR 400` |
| `admin.groups.remove` | 0 | `[name]` | `null`; `ERROR 404` se il gruppo è sconosciuto |
| `admin.tokens.ls` | 0 | `[]` | `[* token-ref]` in ordine crescente: i token propri del nodo in quanto holder |
| `admin.tokens.put` | 0 | `[token-text, ? root-id]` (11.2) | `token-ref`; un token rifiutato dà `ERROR 400` con il motivo (`token rejected: <grund>`); con `root-id`, un token di un root di cui il nodo non si fida (dalla 0.84) |
| `admin.tokens.remove` | 0 | `[token-ref]` | `null`; `ERROR 404` se sconosciuto; cancella anche `held/<token-ref>.root` e `.from` (dalla 0.86) |
| `admin.revocations.put` | 0 | `[eintrag]` | `null` se nuova o già nota; altrimenti `ERROR 400` con il motivo (non valida, root sconosciuto, scaduta) |
| `admin.privacy.export` / `.delete` | 0 | `[peer-id]` | `privacy-export` o `privacy-delete` (Appendice C); accesso o cancellazione (14.4); un peer ID non valido dà `ERROR 400` |
| `admin.invites.ls` | 0 | `[]` | `[* invite-info]` (Appendice C) ordinati per `id`, mai il codice; senza `invite` `[]` (2, dalla 0.83) |
| `admin.invites.create` | 0 | `[invite-create]` (Appendice C) | `{"id", "text", "expires"}`; errori `ERROR 400` con percorso, ad es. `args[0].groups[1]: scope` per un gruppo al di fuori di `invite.groups`; senza `invite` `ERROR 400` (2, dalla 0.83) |
| `admin.invites.remove` | 0 | `[id]` | `null`; cancella un invito aperto; `id` che non sia di 16 caratteri esadecimali minuscoli `ERROR 400`, sconosciuto `ERROR 404`, con token ancora validi di un riscatto `ERROR 400` (in tal caso revoca) |
| `admin.invites.revoke` | 0 | `[id, ? peer-id]` | `uint`: numero delle voci di revoca; revoca i token di tutti i riscatti o di uno e li rimuove dal record di dati (2, dalla 0.84); sconosciuto `ERROR 404` `unknown invitation`, peer senza riscatto `ERROR 404` `peer did not redeem this invitation`, peer ID non valido `ERROR 400` |
| `admin.invites.pending` | 2 | `[live: bool]` | flusso di `invite-pending` (Appendice C), i riscatti in attesa (prima i più vecchi); con `live` seguono quelli nuovi e quelli terminati (con `end`); il risultato è il numero (2, dalla 0.85) |
| `admin.invites.confirm` | 0 | `[id, peer-id, ok: bool]` | `null`; conferma o rifiuta un riscatto in attesa; nessuno corrispondente `ERROR 404` `no waiting redemption`, altrimenti `ERROR 400` con percorso (2, dalla 0.85) |
| `admin.invites.accept` | 0 | `[invite-text, ? back-groups: [0*4 name]]` | `invites-accept-result` (Appendice C): il nodo contatta A con la propria identità e i propri token e riscatta (2, dalla 0.84); con `back-groups` e il bit `mutual`, con un contro-token (dalla 0.85; gruppi al di fuori di `invite.groups` `ERROR 400` `back-groups[i]: scope`). Errori: `400` (testo non valido, `invitation for another network`), `503` `inviting node unreachable` o `node cannot dial`, `500` `invalid answer to $invite` o `token of the invitation rejected: <grund>`; errori di A (`403`, `429`, `404`) invariati; `device` indica se B è diventato un dispositivo proprio di A (dalla 0.94) |
| `admin.invites.root` | 0 | `[]` | `[root-id, ? root-pq-key]` del root degli inviti, da inserire in altri nodi; senza `invite` `ERROR 400` |
| `admin.invites.lost` | 0 | `[peer-id]` | `{"revoked": uint, "waiting": uint}`: segnala un dispositivo proprio come perso (2, dalla 0.94): root rimosso, riscatti revocati, gli altri dispositivi e i contatti avvisati; `waiting` = messaggi non ancora recapitati. Non è un dispositivo proprio `ERROR 404` `unknown device`, già perso `ERROR 400` `device already lost` |
| `admin.invites.devices` | 0 | `[]` | `[* invite-device-info]` (Appendice C): i dispositivi propri con root ID, perso sì/no e numero dei messaggi in attesa (2, dalla 0.94) |
| `admin.config.get` | 0 | `[]` | `node-config` (Appendice C): i valori di `node.json` con tutti i valori predefiniti |
| `admin.config.set` | 0 | `[{* tstr => any}]` | `null` |
| `admin.flows.ls` / `.put` / `.remove` | 0 | `[]` / `[flow]` / `[name]` | workflow (sezione 12), solo sui flow host |
| `admin.flows.runs` | 2 | `[name / null, live: bool]` | Item: esecuzioni con durata, risultato o errore e passo; solo sui flow host |

- **Metodi di lettura**: `admin.status` riporta come `version` la versione del protocollo
  `"alligator/2"` (non quella della libreria), affinché tutte le implementazioni rispondano
  allo stesso modo. `admin.peers` fornisce ogni connessione, anche quella del chiamante
  stesso (`offene-aufrufe` almeno 1); `adresse` è `ip:port` con l'IP nella forma di 9.3,
  IPv6 tra parentesi quadre. `admin.status` indica in `groups` (0.95) i gruppi dei propri
  token in `held/`, ordinati, validi come in 13.5 (prova), ma rispetto ai root **propri**;
  è solo un'indicazione per il gestore, perché se un chiamante li riconosce dipende dai
  suoi root. Senza authorizer la chiave manca.
- **Risposte identiche**: a parità di stato tutte le implementazioni rispondono con gli
  stessi byte CBOR, anche con gli stessi codici e messaggi in caso di errore. Le uniche
  differenze necessarie sono: in `admin.status` `peer-id` e `laufzeit-s`, in `admin.peers`
  `seit` (e `peer-id`, `adresse` del lato remoto), in `admin.log` l'ora e lo pseudonimo
  (un log-key proprio per ogni nodo).
- **`live`**: dopo lo stato corrente seguono, per `admin.peers`, le nuove connessioni come
  item e quelle chiuse come item con `ende`, per `admin.log` ogni nuova voce. Tra lo stato
  e le modifiche NON DEVE mancare nulla. Il flusso continua finché il chiamante non
  annulla. Se resta indietro di oltre 1024 item (9.2), termina con `ERROR 429`.
- **Metodi di scrittura**: le modifiche hanno effetto immediato nell'authorizer (eccetto
  `admin.config.set`) e vengono scritte atomicamente nei file di 11.4. Un nodo esegue al
  massimo una modifica alla volta, affinché due amministratori non si sovrascrivano a
  vicenda `node.json`.
- **Root**: `admin.roots.add` e `.remove` modificano `roots` in `node.json`; un root con
  ambito vi figura come oggetto (11.4). Un
  root rimosso toglie immediatamente i suoi token dall'authorizer; il suo file in
  `revocations/` rimane (11.4) e torna a valere se il root ritorna. Il root proprio (8.1)
  non è mostrato da `admin.roots.ls` e `.info`, e `.remove` non può rimuoverlo.
  `admin.roots.scope` scrive la voce come testo o come oggetto (8.12) e ha effetto
  immediato; `admin.roots.ls` resta per gli strumenti più vecchi e non mostra gli ambiti.
- **Gruppi**: `admin.groups.set` e `.remove` riscrivono `access.datalog` (11.4). Se in
  `node.json` non c'è `access`, il nodo crea `access.datalog` accanto a `node.json` e lo
  inserisce.
- **Token propri**: `admin.tokens.*` gestisce i token che il nodo stesso presenta in quanto
  holder, non quelli che i peer gli presentano (`tokens/`). `admin.tokens.put` li controlla
  come quando li presenta un peer (8.7, 8.11): controllo preliminare, root noto, non
  revocato, `holder` = proprio peer ID, nel profilo `pq` il sigillo. Il nodo li salva in
  `held/` (11.4), presenta in ogni nuova connessione nell'HELLO o HELLO_R la selezione per
  il lato remoto (8.7, dalla 0.97) e invia con `$present` un nuovo token sulle connessioni
  aperte della cui selezione fa parte (0.95). Con `root-id` (dalla 0.84,
  PLANUNG EL16, IE9), invece di «root noto» verifica la firma con la chiave ricavata dal
  root ID e, nel profilo `pq`, `root-pq-key` rispetto al suo hash e il sigillo; nel profilo
  `pq` anche il root ID deve essere `pq`. Motivi: `root`, `holder`, `seal` e quelli del
  controllo preliminare; un root ID non valido dà `not a valid root ID`. In questo
  l'authorizer non apprende il root.
- `admin.revocations.put` verifica le firme (8.8), salva la voce, inserisce subito il
  revocation ID nell'authorizer e inoltra la voce tramite `$revocations`. Così una revoca
  firmata offline da un root arriva nella rete.
- **Impostazioni**: `admin.config.set` modifica solo `mode`, `listen`, `limits`,
  `metadata`, `adminRemote` e `trustGroupsFrom` (11.4); ogni altra chiave dà `ERROR 400`.
  `trustGroupsFrom` ha effetto immediato e svuota la cache dei gruppi (13.5).
  `seed`, `appKey` e `profile` fanno parte dell'identità, `roots` e `access` hanno metodi
  propri. `limits` viene unito ai limiti precedenti. Il nuovo file è controllato secondo
  11.4; in presenza di un errore rimane invariato e la risposta è `ERROR 400` con tutti i
  riscontri. La modifica ha effetto solo dopo un riavvio; `admin.config.get` mostra già il
  nuovo file. `announce` e `local` sono mostrati solo da `admin.config.get`: un indirizzo
  errato renderebbe il nodo introvabile o taglierebbe l'accesso locale.
- **Accesso locale**: un nodo DEVE offrire l'API di amministrazione anche tramite un
  trasporto locale (Unix socket, o named pipe su Windows) a cui può accedere soltanto
  l'utente del sistema operativo del nodo. Le chiamate su questo trasporto sono consentite
  senza token (8.1). In questo modo si può configurare un nodo nuovo, compreso il primo
  elenco dei root. La protezione è la stessa del file con il seed.
- **Trasporto locale** (normativo):
  - **Handshake**: sul trasporto locale si svolge lo stesso handshake con HELLO che in
    rete (3, 4). Il client DOVREBBE verificare il peer ID del nodo (Noise IK con chiave
    statica nota). Così si accorge se un altro processo ha occupato per primo l'indirizzo,
    e non esiste una seconda via attraverso il livello delle chiamate.
  - **Indirizzo** come multiaddr (2): `/unix/<pfad>`. Su Windows
    `/unix/\\.\pipe\<name>` è la named pipe; nel dial si omette la `/` iniziale.
  - **Diritti**: ogni chiamata sul trasporto locale è consentita, come senza controllo
    degli accessi (8.1), anche in modalità chiusa (8.10, nessuna scadenza) e per
    `admin.roots.*` e `admin.config.set` (la protezione dalla presa di controllo vale solo
    attraverso la rete). I token propri (`held/`), le revoche e il log di audit valgono
    come di consueto.
  - **Accesso** (DEVE): soltanto l'utente del sistema operativo del nodo. Su Unix un
    socket con i permessi `0600`. Su Windows una named pipe con una lista di controllo
    degli accessi solo per il SID di questo utente (`D:P(A;;GA;;;<SID>)`) e senza client
    attraverso la rete (`PIPE_REJECT_REMOTE_CLIENTS`); il client DOVREBBE aprirla con
    `SECURITY_IDENTIFICATION`. Se un ambiente non può impostare la lista di controllo degli
    accessi (Node.js), PUÒ usare la lista predefinita, che consente agli altri utenti solo
    la lettura: il nodo invia soltanto dopo che il client ha scritto (Noise IK, inizia
    l'initiator).
  - **Doppio avvio**: se l'indirizzo è già occupato, l'avvio del trasporto locale DEVE
    fallire (Windows: prima istanza con `FILE_FLAG_FIRST_PIPE_INSTANCE`). Un file di socket
    dietro il quale nessuno è in ascolto è un residuo e PUÒ essere rimosso.
  - **Indirizzo** (predefinito): Windows `\\.\pipe\alligator-<peer-id als Text>`,
    altrimenti `node.sock` nella cartella di `node.json` (11.4). Due nodi con lo stesso
    seed non possono perciò ascoltare contemporaneamente in locale su Windows.
  - Le connessioni locali non hanno un indirizzo IP: `admin.peers` mostra come `adresse`
    il testo `local`, il log di audit `ip: null` (9.3). Non contano per i limiti per IP
    (`connectionsPerIp`, `handshakeRate`, 9.2): il trasporto locale è raggiungibile solo
    dall'utente del nodo, e uno strumento apre una nuova connessione per ogni comando.
    `connections` e `handshakes` continuano a valere.
- **Protezione dalla presa di controllo**: `admin.roots.*` e `admin.config.set`
  decidono chi può in assoluto ottenere diritti. Per impostazione predefinita DEVONO essere
  raggiungibili soltanto tramite il trasporto locale. Attraverso la rete solo con
  `adminRemote: true` (11.4), e in tal caso solo con un token che nomini singolarmente il
  metodo con `right("…")`. `right_prefix`, `group_right` e `group_prefix` non bastano a tal
  fine. L'authorizer lo impone da sé: per questi metodi, senza `adminRemote` ogni chiamata
  attraverso la rete è considerata rifiutata (`ERROR 403`), con `adminRemote` vale solo la
  prima policy di 8.5 (`right($m)`). Sul trasporto locale la protezione non si applica. I
  token di un root con ambito non raggiungono mai questi metodi (8.12).

### 11.2 Formato testuale dei token

Affinché un token possa arrivare all'holder tramite file, chat o codice QR:

```
token-text = "alt1" ‖ base32(CBOR [token-bytes, ? seal, ? root-pq-key])
```

base32 come per il peer ID (RFC 4648, minuscolo, senza padding; in lettura maiuscole e
minuscole sono indifferenti). L'array è lo stesso fornito da `$token` (8.11).

- Profilo `classic`: solo `token-bytes`, circa 520 caratteri (con una restrizione 780).
- Profilo `pq`: con sigillo e chiave di root poco meno di 9 000 caratteri. `root-pq-key`
  PUÒ mancare se il destinatario ha già la chiave (da un token precedente dello stesso root
  o dalla configurazione del root); in tal caso sono circa 5 800 caratteri. Se la chiave
  manca e il destinatario non la conosce, la recupera con `$token`.
- Per un codice QR entrambi sono troppo grandi. A tal fine basta `token-bytes`; il
  destinatario si procura sigillo e chiave dall'emittente o da un peer con `$token`.

### 11.3 File della chiave del root

Un root ha, come un nodo, un seed di 32 byte. Da esso si derivano la chiave Ed25519 e, nel
profilo `pq`, la chiave ML-DSA-65 (8.1). Il file è cifrato con una passphrase:

```
root-file = {"v": 1,
              "kdf": ["argon2id", salt: bstr .size 16, m-kib: uint, t: uint, p: uint],
              "nonce": bstr .size 24,
              "ct": bstr}           ; XChaCha20-Poly1305(key, nonce, CBOR geheim)
geheim     = [? seed: bstr .size 32, ? mldsa-xi: bstr .size 32]
```

- Valori predefiniti per Argon2id: 64 MiB, 3 passate, parallelismo 1 (in Node con noble
  circa 0,5 s). Le passphrase DOVREBBERO avere almeno 12 caratteri.
- In lettura uno strumento DEVE rifiutare parametri KDF troppo grandi prima di calcolare:
  al massimo 4 GiB (`m-kib` ≤ 4 194 304), `t` ≤ 16, `p` ≤ 8. Altrimenti un file altrui
  potrebbe richiedere una quantità arbitraria di memoria.
- **Revoche del root**: lo strumento conserva tutte le voci firmate (8.8) in un file
  accanto al file della chiave (`<datei>.revocations`, sequenza CBOR), le controlla in
  lettura e ne ricava il `seq` successivo. Se viene ripristinato un backup più vecchio,
  DEVE prima recuperare le voci dalla rete (`$revocations`), affinché `seq` non venga
  assegnato due volte. Il file è pubblico, ma fa parte del backup del root.
- Se la parte Ed25519 si trova su una YubiKey, `seed` manca e il file contiene solo
  `mldsa-xi`. Le YubiKey non supportano ML-DSA.
- I root DOVREBBERO firmare su un computer senza rete. Token, sigilli e revoche vengono
  trasportati come file (11.2, 11.1 `admin.revocations.put`).
- Uno strumento con interfaccia (ad es. `alligator ui`) PUÒ tenere in memoria un root
  sbloccato, ma DEVE dimenticarlo dopo un periodo di inutilizzo (l'app: 15 minuti) e NON
  DEVE salvare la passphrase. La chiave resta nel processo che firma; un'interfaccia web
  riceve solo informazioni pubbliche (root ID, profilo, `root-pq-key`).

### 11.4 Configurazione di un nodo

Affinché `alligator` possa configurare allo stesso modo nodi in tutti i linguaggi, tutte le
implementazioni leggono allo stesso modo il medesimo file `node.json`. Vettori di test:
`vectors/config.json` (Appendice B). La libreria Rust produce dalle stesse regole un JSON
Schema (draft-07) (`node_config_schema`, per gli editor); è informativo, resta determinante
il controllo secondo questa sezione.

```json
{
  "v": 1,
  "seed": "node.seed",
  "appKey": "mein-netz",
  "profile": "pq",
  "listen": ["/ip4/0.0.0.0/tcp/4100"],
  "roots": ["bqkam…"],
  "mode": "closed",
  "access": "access.datalog",
  "limits": {"tokensPerPeer": 8, "datalogTimeMs": 5}
}
```

| Chiave | Obbligatoria | Predefinito | Regola |
|---|---|---|---|
| `v` | sì | – | esattamente 1 |
| `seed` | sì | – | percorso del file del seed |
| `appKey` | sì | – | da 1 a 256 byte UTF-8 (4) |
| `profile` | no | `pq` | `pq` o `classic` |
| `listen` | no | `[]` | testo multiaddr `/ip4/…`, `/ip6/…`, `/dns/…`, `/dns4/…` o `/dns6/…`, seguito da `/tcp/<port>`; dalla 0.87 poi facoltativamente `/ws` o `/tls/ws` e quindi facoltativamente `/http-path/<pfad>` (3.1). Una voce con `/tls/ws` (scritta anche come `/wss`) richiede `ws.tls` (altrimenti `conflict` su questa voce). `/ip4/0.0.0.0/…` ascolta solo su IPv4, `/ip6/::/…` solo su IPv6 (dalla 0.79, PLANUNG J1); per entrambe le famiglie due voci, volentieri con la stessa porta |
| `announce` | no | `null` | indirizzi del proprio record (2): lista di testi multiaddr (sottoinsieme di 2), al massimo 16, nessuno doppio; `null` = quelli pubblici di `listen`. In `admin.config.get`, non in `.set` |
| `mdns` | no | disattivato | mDNS nella LAN (2, dalla 0.100): `true` = `{"answer": true, "ask": true}`, `false` o assente = entrambi disattivati, oppure un oggetto con `answer` (rispondere alle richieste dell'ID oscurato) e `ask` (chiedere da sé quando serve una connessione; dopo una ricerca senza risposta, nessun'altra per lo stesso peer per 10 min, dopo un cambio di rete, 13.1, di nuovo subito); parti mancanti `false`. Errori `mdns` `type`, `mdns.<k>` `unknown`/`type`; `ask` con `metadata: 2` è un errore `conflict` su `mdns`. `admin.config.get` mostra sempre l'oggetto; non in `.set` |
| `connect` | no | attivato | Gestore delle connessioni (13.1, dalla 0.100): `true` o assente = `{"pkarr": true, "lookup": true, "punch": true, "keep": []}`, `false` = il gestore non cerca nulla e contatta solo i suggerimenti dell'applicazione (dalla 0.102; tempi di attesa e limiti restano validi), oppure un oggetto con `pkarr` (consultare i relay sotto `pkarr`, mai al livello di metadati 2), `lookup` (`$lookup` presso al massimo tre peer connessi, prima i relay), `punch` (hole punching avviato da sé, dalla 0.108; ha effetto solo con `"nat": {"punch": true}`) e `keep` (peer permanenti, dalla 0.102: al massimo 16, ciascuno un peer ID in forma testuale o un ticket `alg1…`, nessun peer ID doppio, non il proprio); parti mancanti come con `true`. Errori come per `nat`; `keep` non è una lista o una voce non è testo `type`, non valido `format`, doppio `duplicate`, più di 16 `range`, il proprio peer ID all'avvio. `admin.config.get` mostra l'oggetto o `false`; non in `.set` |
| `pkarr` | no | `[]` | Al massimo 8 URL di relay pkarr (`http://` o `https://`, poi un host; al massimo 256 caratteri, ASCII visibile senza `?` e `#`); vuoto = pkarr disattivato (2, 14.2). Con `metadata: 2` è un errore (`conflict`). In `admin.config.get`, non in `.set` |
| `roots` | no | `[]` | root ID in forma testuale (8.11) o oggetti `{"id", "scope"}` con ambito (8.12, dalla 0.96; la forma `{"id", "groups"}` della 0.82 è un errore `unknown`), nessun ID doppio, neppure nelle due forme; nel profilo `pq` nessuno di `classic`. Errori con percorso: `roots[i]` `type`; `roots[i].id` `missing`/`format`/`profile`/`duplicate`; `roots[i].scope` `type`; chiave sconosciuta `roots[i].x` o `roots[i].scope.x` `unknown`; `roots[i].scope.prefixes[j]` o `…groups[j]` `format`/`duplicate`, più di 32 `range` |
| `mode` | no | `closed` | `closed` o `open` (8.10) |
| `metadata` | no | `1` | livello di metadati 0–2 (5.3); bit 0–1 delle features nell'HELLO |
| `access` | no | `null` | percorso di `access.datalog` (8.4); `null` = nessun diritto di gruppo locale |
| `limits` | no | 9.2 | oggetto con i limiti riportati sotto |
| `adminRemote` | no | `false` | `true` o `false`: `admin.roots.*` e `admin.config.set` anche attraverso la rete (11.1) |
| `trustGroupsFrom` | no | `null` | Da quali root il nodo accetta per buoni i gruppi (13.5, dalla 0.95): `null` = da tutti i root di cui si fida; altrimenti una lista di root ID in forma testuale (8.11), nessuno doppio, regole di profilo come per `roots`; vuota = da nessuno. Errore `trustGroupsFrom` `type` o `trustGroupsFrom[i]` `format`/`duplicate`. Una voce che non figura in `roots` (nemmeno la chiave propria) è ammessa, ma non conta nulla; `node check` avverte di ciò e, in caso di più root, dell'assenza di `trustGroupsFrom`. In `admin.config.get` e `.set` |
| `local` | no | `null` | trasporto locale (11.1): `null` = indirizzo predefinito, percorso (relativo a `node.json`; su Windows con `\\.\pipe\` all'inizio) o `false` = disattivato |
| `load` | no | `false` | `true` o `false`: offrire `node.load.get` e `node.load.watch` (13.5, 14.2). In `admin.config.get`, non in `.set` |
| `nat` | no | `true` | Assistenza NAT e hole punching (13.2, 13.4): `true` (tutto), `false` (nulla) o singolarmente `{"observe", "dialback", "punch"}` ciascuno con `true`/`false`, voci mancanti `true` (dalla 0.78, PLANUNG Y1–Y5). `observe` offre `node.nat.observed`, `dialback` `node.nat.dialback`, `punch` `node.nat.punch` e `node.nat.sync` e consente l'hole punching. Nella configurazione controllata sempre come oggetto. In `admin.config.get`, non in `.set` |
| `portMapping` | no | `false` | `true` o `false`: chiedere al router tramite UPnP-IGD l'inoltro della propria porta (13.2), solo per gli indirizzi IPv4 di `listen`. In `admin.config.get`, non in `.set` |
| `relay` | no | `{"serve": false, "use": []}` | oggetto; `serve`: offrire `node.relay.*` ai peer che ne hanno il diritto; `use`: al massimo 4 indirizzi di relay `…/tcp/<port>/alg-relay/<peer-id>`, nessuno doppio, presso i quali il nodo mantiene una prenotazione (13.3; anche su WebSocket, 2). In `admin.config.get`, non in `.set` |
| `ws` | no | `{"origins": [], "trustedProxies": [], "tls": null}` | oggetto (3.1, dalla 0.87); le voci mancanti ricevono il valore predefinito. `origins`: al massimo 64 origin `http://` o `https://` con host e porta facoltativa, senza percorso, nessuna doppia, oppure esattamente `["*"]`; vuoto = nessun browser. `trustedProxies`: al massimo 16 indirizzi IP o prefissi (`a.b.c.d/n`, `ip6/n`), nessuno doppio. `tls`: `null` o `{"cert": pfad, "key": pfad}` con file PEM, entrambi non vuoti. Dalla 0.88 con maggiore precisione: host come in 2 (nome DNS, IPv4 o `[IPv6]`), porta 1–65535 senza zero iniziale, lunghezza del prefisso 0–32 o 0–128 senza zero iniziale; le voci restano come sono scritte, e «doppio» significa stesso testo (il nodo confronta anche `Origin` come testo, 3.1). In `admin.config.get`, non in `.set` |
| `proxy` | no | `null` | proxy HTTP per le connessioni in uscita (3.1, dalla 0.87): `null` = dalle variabili d'ambiente `HTTPS_PROXY`/`HTTP_PROXY` con `NO_PROXY`, `false` = nessuno, oppure `http://host:port` (ASCII visibile, al massimo 256 caratteri; host e porta come per `ws.origins`, dalla 0.88 espressamente senza utente e senza percorso). In `admin.config.get`, non in `.set` |
| `hw` | no | `null` | dotazione per `node.load.*` nella forma `hw` di 13.5 (punti potenza di due per 25); non è un oggetto: `type`, chiave sconosciuta al suo interno: `unknown` con percorso come `hw.cpu.smt`, ogni altro errore `format` su `hw`. In `admin.config.get`, non in `.set` |
| `invite` | no | `null` | inviti (2, dalla 0.83): `null` = disattivati, altrimenti `{"groups": [1*16 name], "confirm": false}`: i gruppi che gli inviti possono assegnare (ambito del root degli inviti) e se ogni riscatto deve essere confermato. Errori come per i root con ambito, con i percorsi `invite.groups` e `invite.groups[i]`; `confirm` non booleano `type`; altra chiave `unknown`; non è un oggetto `type` su `invite`. In `admin.config.get`, non in `.set` |

| Limite | Predefinito | Intervallo | | Limite | Predefinito | Intervallo |
|---|---|---|---|---|---|---|
| `connections` | 1024 | 1–1 000 000 | | `bufferedBytes` | 8 388 608 | 65 536–2^30 |
| `connectionsPerPeer` | 4 | 1–1024 | | `tokensPerPeer` | 8 | 1–64 |
| `connectionsPerIp` | 16 | 1–65 536 | | `tokenSize` | 4096 | 256–65 536 |
| `handshakes` | 64 | 1–65 536 | | `tokenBlocks` | 8 | 1–64 |
| `handshakeRate` | 10 | 1–10 000 | | `datalogFacts` | 1000 | 1–100 000 |
| `idleTimeoutS` | 300 | 0–86 400 (0 = mai) | | `datalogIterations` | 100 | 1–10 000 |
| `inboundCalls` | 64 | 1–4096 | | `datalogTimeMs` | 5 | 1–1000 |
| `admissionS` | 10 | 1–60 (scadenza fino all'ammissione, 8.10) | | `handlerTimeoutS` | 300 | 0–86 400 (0 = mai; durata massima, 4) |
| `dials` | 8 | 1–256 (tentativi di connessione contemporanei, 13.1; dalla 0.101) | | `dialsPerIp` | 10 | 1–1000 (tentativi al minuto per IP di destinazione; dalla 0.101) |
| `keyFetchesPerIp` | 10 | 1–10 000 (recuperi di chiavi statiche al minuto per IP, 4.1; dalla 0.101) | | `holds` | 256 | 0–65 536 (`node.conn.hold` aperti nel nodo, 13.1; 0 = nessuno; dalla 0.102) |

- **Rigoroso**: le chiavi sconosciute, anche in `limits`, sono errori; così emergono gli
  errori di battitura. I valori mancanti ricevono il valore predefinito.
- **Numeri**: numeri interi nell'intervallo. `1.0`, `1e3` e `6.4e1` valgono come numeri
  interi, perché JavaScript non li distingue da `1`, `1000` e `64`.
- **Indirizzi**: IPv4 solo in notazione puntata senza zeri iniziali, IPv6 secondo RFC 4291
  senza zona (`%eth0` dipende dal computer), nomi DNS formati da label con
  `A–Z a–z 0–9 -`. Porta 0–65 535 senza zeri iniziali; 0 significa «scelta dal sistema».
- **Percorsi** (`seed`, `access`, `ws.tls.cert`, `ws.tls.key`): sono relativi alla cartella di `node.json`.
- **File del seed**: esattamente 64 caratteri esadecimali, spazi bianchi finali ammessi.
  Gli strumenti lo creano con i permessi `0600` e non ne sovrascrivono mai uno esistente.
  Su Unix un nodo DOVREBBE avvertire all'avvio se altri utenti possono leggerlo.
- **Chiave al primo avvio** (dalla 0.110): se all'avvio di un nodo manca il file del seed e
  tutto il resto è privo di errori, il nodo crea il file con un seed casuale (`0600`, mai sopra
  uno esistente; se un secondo avvio è più veloce, vale il seed di quello) e lo comunica
  all'applicazione (`newKey`), che DOVREBBE mostrarlo: è un nuovo peer ID e, se il nodo esisteva
  già, manca la sua cartella. Se non è possibile crearlo, oppure se è presente ma non valido,
  resta un errore. Gli strumenti che si limitano a leggere `node.json` (`node check`, ticket) non
  ne creano alcuno e segnalano `seed` `missing`.
- **Errori**: un nodo controlla tutto prima dell'avvio e segnala tutti gli errori in una
  volta, ciascuno con percorso (`limits.tokenSize`, `roots[2]`) e codice (`missing`,
  `type`, `range`, `format`, `unknown`, `duplicate`, `profile`, `conflict`), ordinati per
  percorso. In presenza di un errore non si avvia.
- La chiave propria fa implicitamente parte dei root (8.1) e non figura in `roots`.
- **Root con ambito** (dalla 0.82): `groups` ha da 1 a 16 nomi di gruppo (8.3, non vuoto),
  nessuno doppio. Errori: manca `id` o `groups`, `missing`; non è una stringa o non è una
  lista, `type`; lista vuota o troppo lunga, `range`; nome non valido, `format`; nome
  doppio, `duplicate`; altra chiave nell'oggetto, `unknown`; una voce che non è né stringa
  né oggetto, `type` su `roots[i]`. `id` e `groups` vengono controllati indipendentemente:
  anche una voce con `groups` errati conta per `duplicate` e `profile` (su `roots[i]`). La
  configurazione controllata contiene il root ID in lettere minuscole e `groups`
  invariato.
- **Archivio dei token** (DOVREBBE, 8.7): i token presentati si trovano nella sottocartella
  `tokens/` accanto a `node.json`, un file per token. Nome: `token-ref` come 32 caratteri
  esadecimali minuscoli. Contenuto: il CBOR della risposta di `$token`
  (`[token-bytes, ? seal, ? root-pq-key]`). La scrittura avviene tramite un file temporaneo
  e una ridenominazione. In lettura il nodo DEVE verificare l'hash e cancellare una voce
  che non corrisponde. Limite massimo come per la cache dei token (9.2); la rimozione
  avviene in base all'ultimo utilizzo, all'avvio in base all'ora di modifica dei file.
- **Archivio delle revoche** (DOVREBBE, 8.8): le voci si trovano nella sottocartella
  `revocations/` accanto a `node.json`, un file per root. Nome: `root-id` in caratteri
  esadecimali minuscoli. Contenuto: CBOR `[höchste seq, [* eintrag], lückenlose seq]`, voci
  in ordine crescente di `seq`. Un file più vecchio con due elementi vale come privo di
  lacune fino a 0 (il nodo richiede di nuovo tutto una volta).
  La scrittura avviene tramite un file temporaneo e una ridenominazione. Il file non è
  considerato attendibile: all'avvio il nodo controlla di nuovo ogni voce (8.8) e cancella
  quelle scadute; prima di ogni interrogazione cancella di nuovo quelle scadute.
- **Log di audit** (DOVREBBE, 9.3): sottocartella `audit/` accanto a `node.json`. Per ogni
  giorno (UTC) un file `JJJJ-MM-TT` con le voci come sequenza CBOR (`audit-entry` una di
  seguito all'altra), in accodamento. Le log-key (14.3) si trovano in `audit/keys` come
  CBOR `[* [beginn-ms: uint, key: bstr .size 32]]`. Per accorciarlo, un file viene
  riscritto tramite un file temporaneo e una ridenominazione. Durante la pulizia il nodo
  legge ogni file giornaliero fino alla prima voce danneggiata e lo riscrive senza il resto
  danneggiato; se nulla è leggibile, lo cancella.
- **Token propri** (DOVREBBE, 11.1): i token che il nodo presenta in quanto holder si
  trovano nella sottocartella `held/` accanto a `node.json`, nome e contenuto come in
  `tokens/`. All'avvio li carica e ne verifica l'hash come lì. Un token di un root estraneo
  (invito, dalla 0.84) ha accanto `held/<token-ref>.root` con il root ID in forma testuale
  (11.2) e un fine riga; questo file non è un token. Un token proveniente da un invito ha
  inoltre `held/<token-ref>.from` con `<peer-id> <unix-s>` e un fine riga: il nodo che ha
  invitato in forma testuale e quando è arrivato il token (dalla 0.86, 2, PLANUNG IR5).
  Il nodo allora lo rinnova; senza `.from` (ad es. dopo `admin.tokens.put`) no. Dalla 0.94
  seguono facoltativamente le righe `devices <peer-id> …` (gli altri dispositivi del nodo
  che ha invitato) e `lost <peer-id> …` (quelli che essi hanno segnalato come persi),
  ciascuno separato da uno spazio (2, PLANUNG IG3, IG8).
- **Inviti** (dalla 0.83, 2): sottocartella `invites/` accanto a `node.json` con
  `root.seed` (seed del root degli inviti) e un file `<id>` per ogni invito
  (`invite-record`, Appendice C), dalla 0.94 anche `devices` (`invite-devices`,
  Appendice C: i dispositivi propri e i messaggi ancora da recapitare; mancante o
  danneggiato = nessuno). Gli altri nomi al suo interno non sono record di dati. All'avvio
  con `invite` il nodo carica il root degli inviti dopo il root proprio e prima di
  `revocations/`, affinché vengano caricate le sue revoche.
- **Scrittura da parte del nodo** (11.1): `node.json` viene scritto tramite un file
  temporaneo e una ridenominazione, indentato con tabulazioni; l'ordine delle chiavi e gli
  spazi bianchi POSSONO cambiare nel processo. `access.datalog` viene riscritto
  interamente, i commenti e l'ordine delle righe non vengono conservati. Chi modifica a
  mano uno dei file mentre il nodo è in esecuzione DOVREBBE poi riavviarlo; se nel
  frattempo il nodo scrive, vince l'ultimo che scrive.
- **Avvio** (DOVREBBE): un nodo accetta connessioni solo quando il suo controllo degli
  accessi è completo, in quest'ordine: authorizer con i root di `roots` e il root proprio
  (8.1), diritti di gruppo locali da `access`; poi caricare `revocations/` per tutti questi
  root (8.8) e inserire i revocation ID nell'authorizer; poi `tokens/` e
  `held/`.
  I file in `revocations/` relativi a un root che non figura più in `roots` rimangono, ma
  non vengono caricati (nel caso il root ritorni); vengono cancellati dopo `until` come
  tutte le voci.
- **Chiavi ML-DSA dei root** (profilo `pq`): `roots` contiene solo root ID. Un nodo
  acquisisce la chiave pubblica ML-DSA-65 (`root-pq-key`, 8.11) dal primo token valido del
  root o da `admin.roots.add` e la salva come `roots/<root-id hex>.pq` accanto a
  `node.json`. Fino ad allora non può verificare le revoche di questo root e le rifiuta con
  `root`. `admin.roots.add` con `root-pq-key` per un root già noto a cui manca ancora la
  chiave DEVE acquisire subito la chiave e controllare le voci in attesa, non solo al
  successivo avvio.
  All'avvio legge i file `.pq` prima di caricare `revocations/`. Se uno manca, le voci
  salvate di questo root restano non controllate (il file non viene sovrascritto) e vengono
  controllate non appena la chiave è nota; i loro revocation ID passano allora subito
  nell'authorizer, ancor prima che il token che ha portato la chiave ammetta un peer.
- **Trasporto locale** (11.1): un nodo da `node.json` ascolta inoltre sull'indirizzo di
  `local`, in mancanza di indicazione sull'indirizzo predefinito (Windows
  `\\.\pipe\alligator-<peer-id>`, altrimenti `node.sock` accanto a `node.json`). Con
  `false` non ascolta in locale; `alligator` si connette allora solo attraverso la rete.
  Un percorso vuoto è `format`, un altro tipo `type`. `local` figura in
  `admin.config.get`, ma non in `admin.config.set` (altrimenti un errore potrebbe tagliare
  l'accesso locale).
- `admin.config.get` fornisce questi valori, `admin.config.set` controlla secondo le stesse
  regole (11.1).

### 11.5 Aggiornamenti e avvio dell'app

L'app desktop (`alligator ui`) recupera da sé gli aggiornamenti; essi sono firmati come le
revoche (8.8) da un **release root**, un normale file di root (11.3). DOVREBBE essere un
root a sé, non il root di una rete.

- **Manifest**: `update-payload` (Appendice C) con root ID, versione `MAJOR.MINOR.PATCH`,
  data (secondi Unix), testo e, per ogni destinazione (`windows-x86_64`, `macos-aarch64`,
  `linux-x86_64`, …), indirizzo, SHA-256 e dimensione dell'installer. Firmato come una
  revoca: `classic` `COSE_Sign1` con Ed25519, `pq` `COSE_Sign` con Ed25519 e ML-DSA-65;
  `external_aad = "alligator/2 update"`. Una revoca non è perciò un aggiornamento e
  viceversa. Al massimo 64 KB, installer al massimo 256 MB.
- **Ancora di fiducia**: root ID e, nel profilo `pq`, la chiave ML-DSA del release root
  (che DEVE corrispondere al root ID). Incorporata in fase di build (`ALLIGATOR_UPDATE_URL`,
  `ALLIGATOR_UPDATE_ROOT`, `ALLIGATOR_UPDATE_ROOT_PQ_KEY`) o impostata nell'app dal file di
  `alligator release trust` (`update.json` nella cartella di configurazione dell'app;
  prevale su quella incorporata).
- **L'app accetta un aggiornamento solo** se la firma corrisponde all'ancora di fiducia, la
  versione è strettamente maggiore della propria (nessun downgrade) e l'installer scaricato
  ha esattamente la dimensione e lo SHA-256 del manifest. Altrimenti non installa nulla.
  Poiché la firma garantisce il contenuto, bastano `http://` o un percorso locale
  (condivisione nella LAN); `https://` arriva con TLS. Chi controlla la connessione può
  soltanto trattenere gli aggiornamenti, non falsificarli.
- **Installazione** (Windows): l'app arresta i nodi avviati, avvia l'installer NSIS con
  `/P /UPDATE /R` (passivo, come aggiornamento, poi riavviare) e si chiude. Altrove apre
  l'installer per l'utente.
- **Firma**: `alligator release sign --version 1.2.3 --installer [ziel=]datei…
  [--base-url http://…/]`, verifica con `release show`, ancora di fiducia con
  `release trust`.
- L'**avvio all'accesso** è disattivabile e per impostazione predefinita disattivato:
  Windows il valore `Alligator` sotto
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, macOS un LaunchAgent, Linux una
  voce in `~/.config/autostart`. Avviata in questo modo (`--autostart`), l'app mostra solo
  l'icona nell'area di notifica. I nodi con «Avvia con l'app» („Mit der App starten“; lista
  `autostart-nodes.json` nella cartella di configurazione) vengono avviati a ogni avvio.
- **Processi figli**: gli engine che `alligator run` o l'app avviano come processi separati
  (`node`, `go`) terminano con essi, anche dopo un crash (Windows: job object con
  `KILL_ON_JOB_CLOSE`; Linux e macOS seguiranno).

## 12. Workflow (facoltativi, non ancora decisi)

> **Stato:** questa sezione è una bozza. Se un sistema di flow abbia senso è ancora una
> questione aperta. I workflow si appoggiano soltanto sul protocollo e non cambiano nulla nel
> formato wire; un'implementazione di Alligator v2 non DEVE necessariamente offrirli. Se viene
> realizzato un sistema di flow, vale questa sezione.

Un **workflow** («flow») collega metodi che esistono già nella rete in un nuovo metodo. Per i
suoi chiamanti è un metodo ordinario. Un nodo con un motore di flow, il **flow host**, lo
esegue chiamando esso stesso i metodi di altri nodi. Per questo il protocollo wire rimane
invariato.

```
Chiamante ──CALL flow.bestellung──▶ Flow host ──CALL lager.reservieren──▶ Nodo A
                                        │     ──CALL preis.berechnen───▶ Nodo B
          ◀──────DONE (risultato)───────┘
```

### 12.1 Documento del flow

```
flow = {"name": tstr,                    ; il metodo si chiama poi flow.<name>
        "kind": 0..3,
        ? "desc": tstr,
        "args": schema, "result": schema, ; come in 7.2
        ? "item": schema, ? "input": schema,
        "steps": {+ step-id => step},
        "result-expr": cel,               ; risultato del flow
        ? "layout": any}                  ; posizioni nell'editor, non fa parte dell'hash
step = {"call": [[+ peer-id], methode: tstr],
        "args": cel,                       ; deve produrre un array
        ? "if": cel,                       ; eseguire il passo solo se vero
        ? "each": cel,                     ; per ogni elemento di una lista o del flusso di ingresso
        ? "out": bool,                     ; i risultati diventano item del flusso di uscita
        ? "timeout-ms": uint, ? "retry": 0..5,
        ? "fallback": cel}                 ; valore sostitutivo se il passo fallisce
step-id = tstr                             ; lettere, cifre, _
cel     = tstr                             ; espressione in CEL
```

- Il flow è codificato in modo deterministico (5.4); `flow-hash =
  BLAKE2s-256(Bytes ohne "layout")[0..16]` è la sua versione.
- Le **espressioni** sono scritte in **CEL** (Common Expression Language). CEL non è
  Turing-completo, viene eseguito in isolamento e ha un limite di costo. Sono disponibili:
  `args` (argomenti del flow), `steps.<id>.result`, `steps.<id>.items` (item di un flusso
  di uscita, come lista), `item` (all'interno di `each`), `input` (flusso di ingresso, solo
  in `each`) e `caller` (peer ID del chiamante come byte).
- **Ordine**: un passo dipende da tutti i passi che le sue espressioni usano tramite
  `steps.<id>`. I cicli sono un errore. I passi indipendenti vengono eseguiti in parallelo.
- **Destinazione**: i peer ID in `call` vengono provati nell'ordine. Si passa al successivo
  se la connessione fallisce o la chiamata termina con 404, 429, 500 o 502.
- Un flow con kind 2 ha al massimo un passo con `"out": true`.

### 12.2 Messa a disposizione

- L'amministratore invia il flow al flow host con `admin.flows.put`. L'host DEVE verificarlo
  prima di salvarlo: schema, cicli, compilabilità delle espressioni CEL, limiti (12.4).
- L'host lo offre poi come metodo `flow.<name>`. Il metodo riceve un nuovo ID (aggiunto in
  coda, 7), il manifest un nuovo hash, `$describe` gli schemi del flow. Se un flow viene
  sostituito, conserva il suo ID.
- Un flow NON DEVE chiamare metodi `$`, metodi `admin.` né metodi `flow.`. Questo impedisce
  cicli attraverso più host e l'abuso di un flow per l'amministrazione. I flow annidati sono
  previsti per una versione successiva.

### 12.3 Diritti

- **Chiamare il flow** richiede un diritto ordinario presso l'host, ad es.
  `right("flow.bestellung")`.
- **Il flow** chiama i metodi con l'identità dell'host. Per questo l'host ha bisogno di un
  token con esattamente questi diritti (**flow token**). L'amministratore li ricava dal flow
  al momento della messa a disposizione e fa emettere il token dal root, con `right(...)` per
  ogni metodo chiamato e una restrizione ai nodi di destinazione:
  `check if node($n), {hex:…, hex:…}.contains($n);`.
- Chi può chiamare il flow attiva così i metodi che stanno dietro, ma solo nel modo
  stabilito dal flow (come una stored procedure). Gli strumenti DEVONO mostrare, al momento
  della messa a disposizione, quali diritti un flow trasmette in questo modo.
- Proseguire le chiamate a nome del chiamante originario sarebbe possibile solo con blocchi
  di terze parti (Datalog v3.2). Questi non sono consentiti nella v2.0 (8.2). L'host DEVE
  invece registrare ogni esecuzione, insieme al chiamante, nel log di audit.

### 12.4 Esecuzione e limiti

- Se un passo fallisce e non ha un `fallback`, il flow termina con `ERROR`: codice del passo
  in caso di 4xx, altrimenti 500; il messaggio indica lo `step-id`.
- Se il chiamante annulla (499), l'host DEVE annullare con 499 tutte le sotto-chiamate in
  corso.
- Limiti per esecuzione (raccomandazioni, sezione 9.2): 100 passi, 60 s di durata,
  16 sotto-chiamate contemporanee, 8 MB di dati intermedi, 10 000 unità di costo per ogni
  espressione CEL. Se uno di essi viene superato, l'esecuzione termina con `ERROR 500`.
- Un'esecuzione vive solo quanto la chiamata. Workflow di lunga durata con stato salvato,
  attivazioni pianificate a orario e codice proprio nei passi sono previsti per versioni
  successive.

## 13. Instaurazione della connessione, NAT traversal e bilanciamento del carico

Questi elementi si appoggiano sul protocollo: chiamate, flussi, token e record di indirizzo.
Non richiedono nuovi tipi di frame.

### 13.1 Gestore delle connessioni

Ogni implementazione DOVREBBE offrire un gestore delle connessioni. L'applicazione indica
soltanto un peer ID; il gestore trova gli indirizzi, instaura la connessione, la mantiene e la
ristabilisce. Fa parte del nodo in esecuzione: tutte le connessioni del nodo, proprie e
accettate, si trovano in un pool per ogni peer ID; quale di esse sia preferita lo dice 5.2.

| TS | Go | Rust | Che cosa fa |
|---|---|---|---|
| `nodeConnect` | `NodeConnect` | `node_connect` | fornisce la connessione preferita verso un peer ID o ne instaura una; a scelta con indirizzi come suggerimenti e con una scadenza propria |
| `nodeCall` | `NodeCall` | `node_call` | lo stesso e, su di essa, una chiamata (kind 0) per nome |
| `nodeDial` | `NodeDial` | `node_dial` | contatta solo gli indirizzi indicati, senza ricerca, senza tempo di attesa e senza i limiti per i tentativi; la connessione entra nel pool |
| `onPeer` | `OnPeer` | `on_peer` | opzione all'avvio del nodo: segnala ogni cambio di stato di un peer |

- **Svolgimento** di `nodeConnect`:
  1. Se esiste una connessione preferita aperta (5.2), è subito il risultato.
  2. Se verso questo peer è già in corso un'instaurazione, tutti attendono la stessa. Per ogni
     peer ne è in corso al massimo una.
  3. Se è ancora in corso il tempo di attesa dopo un'instaurazione fallita e non ci
     sono nuovi suggerimenti, arriva subito l'errore `backoff` (sotto).
  4. Altrimenti il gestore interroga tutte le fonti contemporaneamente e inizia i tentativi non
     appena c'è il primo indirizzo. L'intera instaurazione ha una scadenza di 15 s.

  Fallisce se non c'è alcun indirizzo, se tutti i tentativi falliscono, se passa la scadenza o
  se è raggiunto un limite per le connessioni (`limit`, 9.2).
- **Fonti** (dalla 0.100). Tutte iniziano subito e non si aspettano a vicenda; ogni indirizzo
  entra nella gara in corso non appena è disponibile:
  1. suggerimenti: gli indirizzi indicati dall'applicazione, o quelli di un ticket sotto
     `connect.keep`,
  2. la rubrica degli indirizzi (2),
  3. mDNS, solo con `mdns.ask` (11.4), al massimo 3 s; con parsimonia secondo 2,
  4. pkarr presso i relay di `pkarr`, solo con `connect.pkarr` e non al livello di metadati 2,
     al massimo 5 s per relay,
  5. `$lookup` (7.1), solo con `connect.lookup`, presso al massimo 3 peer connessi: prima i
     relay di `relay.use`, poi le connessioni più vecchie, mai sul trasporto locale, al massimo
     5 s per peer. Un record trovato entra nella rubrica degli indirizzi.

  Gli indirizzi della rubrica, di pkarr e di `$lookup` vengono filtrati come quelli altrui (2),
  i suggerimenti no.
- **Gara** (dalla 0.100, «Happy Eyeballs» secondo 2 con indirizzi aggiunti a gara in corso): gli
  indirizzi non ancora avviati attendono in cinque classi; la minore viene per prima:

  | Classe | Indirizzi |
  |---|---|
  | 0 | suggerimenti diretti, nel loro ordine |
  | 1 | LAN: tutti quelli non pubblici, anche loopback e percorsi locali |
  | 2 | gli altri diretti |
  | 3 | tramite un relay verso il quale è già aperta una connessione |
  | 4 | tramite altri relay |

  Nelle classi da 1 a 4 viene per primo IPv6, poi si alternano IPv4 e IPv6. Il tentativo i
  inizia 250 ms dopo il tentativo i−1, oppure subito se nessuno è più in corso. Un tentativo
  tramite un relay inizia al più presto 500 ms dopo il primo diretto. Vince il primo handshake
  completo.
- **Condividere la connessione al relay**: per una via attraverso un relay il gestore usa una
  connessione aperta verso questo relay, anche quella della prenotazione (13.3). Se deve aprirne
  una apposta, la chiude in modo ordinato (`$goaway`, motivo 0) non appena termina l'ultima
  connessione interna che vi passa.
- **Primo messaggio**: su ogni connessione avviata da sé, il nodo chiama `$manifest` subito dopo
  l'handshake. Ne ha comunque bisogno per le chiamate per nome, e un responder in modalità
  chiusa può da quel momento inviare frame e recuperare i token, anziché interrompere la
  connessione allo scadere del termine (4, 8.10).
- **Stati** di un peer, come li indicano `onPeer` e `admin.status` (`keep`, Appendice C):

  | Stato | Significato |
  |---|---|
  | `idle` | nessuna connessione, nessuna instaurazione, nessun tempo di attesa |
  | `connecting` | nessuna connessione utilizzabile, è in corso un'instaurazione |
  | `direct` | la connessione preferita è diretta |
  | `relayed` | la connessione preferita passa per un relay |
  | `punching` | come `relayed`, ed è in corso l'hole punching (13.4) |
  | `backoff` | l'ultima instaurazione è fallita, è in corso il tempo di attesa |
  | `closing` | l'ultima connessione rimasta viene dismessa (6.6), non ce n'è un'altra |
- **Riconnessione**: il tempo di attesa tra i tentativi verso lo stesso peer cresce in modo
  esponenziale (1 s, 2 s, 4 s … al massimo 5 min) con ±20 % di casualità. Dopo un successo
  ricomincia da 1 s. Inizia dopo un'instaurazione fallita, non dopo la fine di una
  connessione. Finché è in corso, il gestore non contatta questo peer: chi ne ha bisogno
  riceve subito l'errore `backoff` con il tempo residuo, senza traffico di rete. Nuovi
  suggerimenti lo annullano (dalla 0.101): un indirizzo dell'applicazione che non c'era
  nell'ultimo tentativo, un record del peer con `seq` più alto o un cambio di rete (dalla
  0.109). Al tempo di attesa pone fine anche ogni connessione con questo peer, qualunque lato
  l'abbia avviata. Non contano come instaurazione fallita un annullamento da parte
  dell'applicazione, l'arresto del nodo e `limit`.
- **Ripetere le chiamate**: `nodeCall` ripete esattamente una volta e solo dopo `421` (6.4),
  perché in tal caso l'handler sicuramente non è stato eseguito; la ripetizione passa per
  un'altra connessione. Le chiamate aperte di una connessione interrotta terminano localmente
  con `502` (5.1) e non vengono ripetute: il gestore non sa se l'handler sia stato eseguito. Lo
  decide l'applicazione, ad es. in base a `"idempotent": true` in `$describe` (7.2).
- **Peer permanenti** (dalla 0.102): il gestore instaura all'avvio i peer di `connect.keep`
  (11.4, peer ID o ticket i cui indirizzi sono suggerimenti) e li mantiene. Se la connessione
  termina senza `$goaway` o dopo l'inattività (motivo 1), la ristabilisce dopo 1 s ±20 %,
  dopo un `$goaway` per un altro motivo subito. Un `$goaway` dovuto a un limite (motivo 3)
  conta come un'instaurazione fallita; dopo di essa il gestore la ristabilisce non
  appena è trascorso il tempo di attesa. Nessuno deve chiederlo. I relay di `relay.use` sono
  mantenuti dal nodo finché vi detiene una prenotazione (13.3); la connessione della
  prenotazione viene dal gestore, e se viene meno (`$goaway`, ad es. come connessione doppia
  secondo 5.2), il nodo prenota subito di nuovo tramite quella preferita. Tutte le altre
  connessioni nascono su richiesta e si chiudono dopo il timeout di inattività (9.2).
- **Mantenere senza byte** (dalla 0.102): affinché l'altra parte non chiuda una connessione
  mantenuta dopo il suo timeout di inattività, chi la mantiene chiama **`node.conn.hold`**
  (ID 82, kind 2, `[]`, nessun item, risultato `null`). La chiamata resta aperta finché una
  parte non la termina o dice `$goaway`; secondo 9.2 una chiamata aperta significa che la
  connessione non è inattiva. Non provoca alcun `$ping` (5): a riposo non passa nulla sulla
  connessione; un peer morto viene rilevato dal keepalive del trasporto, un programma bloccato
  solo dalla successiva chiamata vera. `node.conn.hold` non richiede alcun diritto (come
  `node.nat.*`), in modalità chiusa solo dopo l'ammissione (8.10). Al massimo uno per
  connessione e `limits.holds` (predefinito 256) nel nodo, altrimenti `ERROR 429`; allora il
  gestore mantiene senza di esso e ristabilisce la connessione dopo l'inattività.
- **Via diretta invece del relay** (dalla 0.108): se durante l'instaurazione vince una via
  attraverso un relay, i tentativi diretti già avviati proseguono fino alla loro scadenza
  dell'handshake; se uno riesce, viene preferito, e la connessione tramite il relay termina con
  `$goaway` (motivo 4). Se la connessione preferita verso un peer passa per un relay, se il nodo
  ne è l'iniziatore e se il lato remoto offre `node.nat.punch`, il gestore avvia da sé l'hole
  punching (13.4), purché valgano `"nat": {"punch": true}` e `"connect": {"punch": true}`. Lo
  avvia solo l'iniziatore, affinché non lo facciano entrambi contemporaneamente. Se fallisce (3
  tentativi), il nodo attende per questo peer 30 min, dopo ogni ulteriore insuccesso il doppio,
  fino al massimo a 24 h, senza casualità. Un peer permanente che resta connesso tramite il
  relay ci riprova da sé una volta trascorsa l'attesa, gli altri alla loro successiva
  connessione tramite un relay. Un cambio di rete e un successo con il peer azzerano il tempo di
  attesa. Dietro un NAT simmetrico un nodo ci prova così, dopo il primo giorno, circa una volta
  al giorno per peer.
- **Disattivare** (dalla 0.102): con `"connect": false` il gestore non cerca indirizzi: usa
  una connessione esistente o contatta solo i suggerimenti dell'applicazione. In tal caso non ci
  sono peer permanenti, e il gestore non avvia da sé l'hole punching. Tempi di attesa, limiti,
  `$goaway` e le prenotazioni presso i relay (13.3) restano validi.
- **Cambio di rete** (dalla 0.109): ogni 30 s il nodo legge gli indirizzi delle proprie
  interfacce, senza traffico di rete. Un cambio è un insieme diverso di indirizzi (l'ordine non
  conta) che vale ancora alla lettura successiva, oppure la perdita di tutte le connessioni
  dirette attraverso la rete entro 5 s (almeno due, senza `$goaway`). Allora: un nuovo record
  proprio con `seq` più alto, anche a indirizzi invariati; verificare subito di nuovo la
  raggiungibilità (13.2, fino ad allora `unknown`); ripubblicare pkarr; le prenotazioni in
  attesa presso i relay subito, con il tempo di attesa più breve; azzerare tutti i tempi di
  attesa (anche quelli dell'hole punching e della ricerca mDNS); instaurare subito di nuovo i
  peer permanenti, anche accanto a una connessione aperta. Le risposte mDNS indicano comunque gli
  indirizzi attuali. Le connessioni esistenti restano finché sono vive; la nuova instaurazione le
  sostituisce secondo 5.2. Ciò che è disattivato resta in silenzio. Affinché una rete instabile
  non provochi una catena di nuove instaurazioni, il nodo agisce al massimo una volta per periodo
  di blocco: 60 s dopo un cambio, raddoppiati a ogni cambio ulteriore fino a 30 min, dopo altri
  30 min senza cambi di nuovo 60 s.
- Limiti nella sezione 9.2 (tentativi contemporanei, tentativi per IP di destinazione).

### 13.2 Verifica della raggiungibilità

Un nodo DOVREBBE sapere se gli altri possono raggiungerlo direttamente, e pubblicare
soltanto indirizzi che funzionano.

1. **Port mapping**: il nodo PUÒ chiedere al router l'apertura di una porta tramite
   UPnP-IGD, NAT-PMP o PCP. Dalla 0.76 (PLANUNG D7) solo con `"portMapping": true`
   (disattivato per impostazione predefinita, perché modifica il router) e solo tramite
   UPnP-IGD: porta esterna = propria porta di ascolto, durata 1 h, rinnovata dopo 30 min,
   dopo un errore cercata di nuovo dopo 5 min, scadenza di 5 s per richiesta. L'indirizzo
   esterno è un candidato della verifica (E2) ed entra nel record solo dopo le richiamate.
   All'arresto il nodo elimina gli inoltri (`stop_node` in Rust, `CloseNode` in Go, `close`
   in TS; `alligator run` con Ctrl+C). NAT-PMP e PCP in seguito: in A.3 manca a tal fine una
   libreria Rust, e le librerie standard non forniscono l'indirizzo del router. Il port
   mapping vale solo per IPv4 (dalla 0.79, PLANUNG J4): per IPv6 il nodo non chiede al
   router alcuna apertura (nessun pinhole PCP, nessun `AddPinhole` UPnP-IGD), perché essa
   apre la porta all'intera Internet e l'hole punching dietro un firewall IPv6 di norma
   riesce (13.4); chi ha bisogno che un nodo sia permanentemente raggiungibile apre la porta
   a mano nel router.
2. **`node.nat.observed`** (ID 59, kind 0, `[]` → `multiaddr / null`): restituisce
   l'indirizzo da cui proviene la connessione del chiamante, così come lo vede il nodo:
   `/ip4/…/tcp/…` o `/ip6/…/tcp/…` (IPv4 in IPv6 come `ip4`); sul trasporto locale `null`.
   Su WebSocket l'indirizzo della connessione TCP, dietro un proxy di `ws.trustedProxies`
   `null` (porta sconosciuta, 3.1). Con argomenti `400`.
3. **`node.nat.dialback`** (ID 60, kind 0, `[multiaddr]` → `bool`): il chiamato compone
   l'indirizzo con la propria identità e tenta un handshake verso il peer ID del chiamante
   (nel profilo pq con recupero della chiave statica, 4.1), scadenza 5 s. `true` se riesce;
   dopodiché chiude subito la prova, senza chiamare nulla.
   - Sono consentiti solo `ip4` o `ip6` con `tcp`, altrimenti `ERROR 400` (niente DNS: il
     nome potrebbe puntare altrove).
   - Il chiamato DEVE rifiutare (`ERROR 403`) se l'IP dell'indirizzo non è l'IP da cui
     proviene la chiamata; sul trasporto locale sempre. Altrimenti si potrebbe abusare del
     metodo per far contattare computer altrui.
   - Al massimo 4 test al minuto per chiamante, lo stesso indirizzo al massimo 1 volta, e
     al massimo 4 contemporaneamente nel nodo (9.2), altrimenti `ERROR 429` (0.72: un nodo
     con IPv4 e IPv6 o più porte ha bisogno di più test per ogni helper). Il conteggio
     avviene solo dopo i controlli; `400` e `403` non consumano nulla.
4. Il nodo interroga almeno 3 peer diversi. Decide la maggioranza:
   **pubblico** (pubblicare gli indirizzi diretti), **privato** (prenotare un relay,
   pubblicare l'indirizzo del relay) o **sconosciuto** (entrambi). Nel dettaglio (0.72,
   PLANUNG E1–E5):
   - Gli **helper** sono peer connessi il cui manifest contiene `node.nat.dialback`, uno
     per peer ID. Il nodo esegue la verifica non appena ci sono per la prima volta 3 helper,
     poi ogni 30 min, e dopo il risultato `unknown` già dopo 5 min, dopo un cambio di rete
     (13.1) subito. Senza connessioni non interroga nessuno (0 byte).
   - **Candidati** (al massimo 8): gli indirizzi TCP pubblici del proprio record e ogni IP
     pubblico ottenuto da `node.nat.observed` con ogni propria porta TCP della stessa
     famiglia su cui il nodo è in ascolto (la porta osservata appartiene alla connessione in
     uscita e non conta; famiglia dalla 0.79, PLANUNG J6).
   - Il nodo interroga tutti gli helper (al massimo 8) con `node.nat.observed`. Per ogni
     candidato fino a 3 helper chiamano contemporaneamente `node.nat.dialback` (scadenza
     10 s), e soltanto quelli che lo vedono dall'IP del candidato; gli altri risponderebbero
     con `403`. Se meno di 2 helper lo vedono da questo IP, il candidato non viene
     verificato (dalla 0.79, PLANUNG J5: un nodo con IPv4 e IPv6 è connesso ad alcuni
     helper tramite una famiglia, ad altri tramite l'altra). 2 volte `true`: raggiungibile;
     2 volte `false`: non raggiungibile; altrimenti indeterminato. Gli errori non contano.
     Stato: `public` se un candidato è raggiungibile; `private` se ne è stato verificato
     almeno uno e tutti quelli verificati non sono raggiungibili; altrimenti `unknown`.
   - **Record**: senza `announce`, gli indirizzi precedenti senza quelli non raggiungibili,
     più i candidati raggiungibili (al massimo 16). Con `announce` il record rimane come
     configurato. `admin.status` mostra `reach` e `addresses` (Appendice C).

I metodi `node.nat.*` possono essere chiamati da ogni peer ammesso (8.10), senza un diritto
proprio; allo stesso modo `node.invite.renew` (2, dalla 0.86), `node.devices.*` e
`node.invite.gone` (2, dalla 0.94; verificano essi stessi il chiamante).
Un nodo li offre finché `"nat"` in `node.json` non li disattiva (11.4: del tutto con
`false` o singolarmente con `observe`, `dialback`, `punch`); altrimenti mancano nel manifest
(`404`). Gli interruttori regolano soltanto ciò che il nodo offre e fa esso stesso;
chiedere ad altri il proprio indirizzo gli è sempre consentito. Fino alla 0.70 si chiamavano
`nat.*` e `relay.*`; dalla 0.64 però appartengono al nodo solo i nomi con `admin.`
e `node.` (7.1), perciò tutti i metodi di 13.2–13.4 portano il prefisso `node.`
(PLANUNG N1).

### 13.3 Relay

Un nodo raggiungibile pubblicamente PUÒ fungere da relay se in `node.json` c'è
`"relay": {"serve": true}` (11.4); altrimenti i tre metodi mancano (`404`). ID predefiniti
63, 64 e 65 (61 e 62 sono per `node.nat.punch` e `node.nat.sync`).

| Metodo | kind | Argomenti | Item o risultato |
|---|---|---|---|
| `node.relay.reserve` | 2 | `[]` | Item: `[conn-id: uint, von: peer-id]` per ogni richiesta di connessione; la chiamata resta aperta finché vale la prenotazione |
| `node.relay.connect` | 3 | `[ziel: peer-id]` | Item in entrambe le direzioni: `bstr` con i byte della connessione interna |
| `node.relay.accept` | 3 | `[conn-id]` | come `node.relay.connect` |

```
A ──relay.connect(B)──▶ Relay ──Item [conn-id, A]──▶ B   (B tiene aperta relay.reserve)
                        Relay ◀──relay.accept(conn-id)── B
A ◀═══════ connessione Alligator v2 interna, cifrata end-to-end ═══════▶ B
```

- Il relay collega le due chiamate duplex e inoltra gli item invariati. Gli item di una
  chiamata duplex formano insieme un **flusso di byte** ai sensi della sezione 3. Su di esso
  corre una **connessione Alligator v2 interna completa** con un proprio handshake (A è
  l'iniziatore), protezione PQ e padding. Il relay vede soltanto byte cifrati, le loro
  dimensioni e i loro istanti, e chi è connesso con chi.
- **Prenotazione**: una per peer ID; una nuova sostituisce la vecchia, che termina con
  `DONE` (risultato `null`), così come dopo 1 h (9.2). Il nodo la rinnova. Il **primo item**
  `[0, Peer-ID des Inhabers]` conferma la prenotazione (dalla 0.74); il conn-id 0 non
  compare mai in altri casi.
- Se la destinazione non ha una prenotazione o non accetta entro 10 s,
  `node.relay.connect` termina con `ERROR 503`; verso se stessi con `ERROR 400`.
- `node.relay.accept` accetta solo una richiesta rivolta alla propria prenotazione, e una
  sola volta; altrimenti `ERROR 404` (non rivela se il numero esista).
- **Inoltro**: gli item DEVONO essere `bstr`, altrimenti `ERROR 400`. Se un lato termina
  (`DONE` del suo ingresso, annullamento, errore, connessione persa), termina anche l'altro:
  normalmente con `DONE` e `null`, altrimenti con `ERROR 503`.
- **Flusso di byte**: i lati suddividono i propri byte in item di al massimo 16 KiB. Un
  **`bstr` vuoto termina una direzione** (half-close come il FIN in TCP), affinché la
  chiusura ordinata (6.6) funzioni anche attraverso il relay. Chi ha inviato la propria fine
  e ricevuto quella dell'altro lato chiude il proprio ingresso con `DONE`. Il relay inoltra
  gli item vuoti.
- **Connessione interna**: la destinazione la accetta come una su TCP (limiti di 9.2,
  ammissione, diritti, audit), ma senza indirizzo IP e senza la fiducia del trasporto
  locale: `node.nat.observed` risponde `null`, `node.nat.dialback` `ERROR 403`.
  La vitalità (4) vale all'interno come all'esterno.
- `node.relay.*` richiede un diritto presso il relay (ad es.
  `right_prefix("node.relay.")`), perché un relay costa banda.
- Un nodo usa soltanto relay della propria lista configurata (14.2). Un relay non salva log
  delle connessioni, solo contatori senza peer ID (14.3).
- Un nodo dietro NAT DOVREBBE inviare keepalive TCP sulla connessione verso il relay
  (consigliato ogni 60–120 s), affinché l'associazione NAT non scada. Questo costa circa
  80–160 KB al giorno, solo per questa connessione.
- **Indirizzo del relay** nel record di indirizzo: `<Multiaddr des Relays>/alg-relay/<Peer-ID des
  Relays>`, con il codice di protocollo Multiaddr `0x300003` (uso privato). La
  destinazione è il peer ID del record.
- Overhead per pacchetto interno: circa 25 byte (intestazione dell'item e involucro
  esterno).

**Usare i relay** (dalla 0.74, PLANUNG U1–U8):
- In `node.json`, sotto `"relay": {"use": [...]}`, ci sono al massimo 4 indirizzi di relay
  (11.4). Il nodo mantiene presso ciascuno una prenotazione finché non è considerato
  **pubblico** (13.2: negli stati `private` e `unknown`); se diventa pubblico, le termina.
- La connessione necessaria viene dal gestore delle connessioni (13.1, dalla 0.102): una già
  aperta verso questo relay o una nuova (peer ID dall'indirizzo, token propri da `held/` con
  `node.relay.reserve` e `node.relay.accept`). Se la prenotazione termina dopo 1 h, per
  sostituzione o perché la connessione dice `$goaway`, prenota subito di nuovo, tramite quella
  che a quel punto è preferita; dopo errori (anche `403`) dopo 10 s, poi con un'attesa doppia
  ogni volta fino a 5 min, sempre con ±20 % di casualità.
- Tratta le connessioni accettate come quelle in entrata su TCP; `admin.peers` mostra come
  indirizzo `relay`.
- **Record**: senza `announce`, dopo gli indirizzi diretti (13.2) stanno gli indirizzi dei
  relay con una prenotazione mantenuta, in totale al massimo 16. Con `announce` il record
  rimane come configurato.
- **Comporre** tramite un indirizzo di relay: connessione al relay, `node.relay.connect` con
  il peer ID della destinazione, al suo interno la connessione interna. Più connessioni interne
  condividono la connessione al relay; questa viene chiusa solo se è stata aperta apposta
  (13.1). Per il relay chi compone fornisce i propri token.

### 13.4 Hole punching

Se entrambi i peer sono dietro NAT, si connettono dapprima tramite un relay. Sulla
connessione interna tentano poi una connessione diretta; lo avvia da sé il gestore delle
connessioni (13.1, dalla 0.108):

1. A chiama presso B `node.nat.punch` (ID 61, kind 0, `[[* multiaddr]]` → `[* multiaddr]`):
   A invia i propri candidati, B risponde con i suoi. Nel frattempo A misura il tempo di
   andata e ritorno `RTT`.
2. A invia `node.nat.sync` come `NOTIFY` (ID 62, kind 4, `[]`). B compone subito tutti i
   candidati di A, A attende `RTT/2` e poi compone tutti quelli di B; scadenza 5 s.
3. Entrambi compongono dalla porta su cui sono in ascolto (TCP simultaneous open, con
   `SO_REUSEADDR`, su Unix anche `SO_REUSEPORT`; lo riceve anche il socket in ascolto).
4. Su ogni nuova connessione A è l'iniziatore Noise e B il responder, indipendentemente dal
   fatto che sia nata da simultaneous open, dalla composizione di A o dall'ascolto: se
   durante il tentativo il socket in ascolto di A accetta una connessione da un candidato di
   B, questa va al tentativo. B tratta ogni nuova connessione come una in entrata su TCP
   (9.2). Vince il primo handshake completo, A chiude le altre. Dopodiché le nuove chiamate
   vanno direttamente; la connessione tramite relay termina secondo 5.2 con `$goaway`
   (motivo 4) non appena è vuota. Dopo 3 tentativi falliti si resta sul relay.

Regole (dalla 0.75, PLANUNG P1–P9):
- Entrambi i metodi senza diritto, come gli altri `node.nat.*` (13.2), ma solo su una
  connessione senza indirizzo IP (relay); su TCP `403`. Offerti da nodi con `"nat"` e
  `punch` attivi (impostazione predefinita) e almeno un indirizzo TCP di ascolto. Con
  `"punch": false` il nodo non tenta l'hole punching nemmeno di propria iniziativa (errore
  «non pronto» („nicht bereit“)).
- **Candidati**: al massimo 8 per lato, solo `ip4`/`ip6` con `tcp`: i propri indirizzi di
  ascolto (con `0.0.0.0`/`::` quelli delle interfacce) e ogni IP pubblico osservato (13.2)
  con ogni propria porta. Senza multicast, link-local, indirizzi non specificati e porta 0;
  **loopback solo se il nodo stesso è in ascolto soltanto su loopback**, affinché nessuno
  possa far contattare a un nodo i suoi servizi locali. Una lista vuota, più di 8 voci o
  altre forme danno `400`.
- **Limiti**: per chiamante al massimo 3 `node.nat.punch` al minuto, nel nodo al massimo 4
  tentativi in corso, altrimenti `429`. `node.nat.sync` vale solo entro 10 s dall'ultimo
  `node.nat.punch` dello stesso chiamante sulla stessa connessione, altrimenti viene
  scartato.
- **Attivazione** (dalla 0.108): il gestore delle connessioni lo avvia da sé (13.1).
  Un'applicazione può anche farlo essa stessa, con `nodeHolePunch` (TS), `HolePunch` (Go) o
  `node_hole_punch` (Rust) per una connessione tramite un relay. In tal caso imposta
  `"connect": {"punch": false}`, affinché non ci provino entrambi contemporaneamente con lo
  stesso peer. La connessione diretta è mostrata da `admin.peers` come `out`. La connessione
  tramite il relay la instaura un nodo in esecuzione con la propria identità e i propri token
  (`node_dial`, `NodeDial`, `nodeDial`, dalla 0.76); anche questa è mostrata da `admin.peers`
  come `out`.
- **B conosce il proprio IP pubblico** (dalla 0.76, PLANUNG D5): se B non ha ancora un
  indirizzo osservato, prima di rispondere a `node.nat.punch` interroga le proprie
  connessioni con `node.nat.observed` (scadenza 2 s). Altrimenti a B dietro NAT mancherebbe
  il candidato tramite cui A lo raggiunge.
- `node.nat.sync` è un `NOTIFY` e, come tutti i `node.nat.*`, non richiede alcun diritto;
  ciò vale anche per `NOTIFY` (8.5). Trovato in 4b.6: prima B scartava silenziosamente il
  `sync`, perché l'authorizer lo rifiutava, e non componeva mai.
- Se un nodo è in ascolto su `0.0.0.0`, ascolta solo su IPv4 (in Go `tcp4` invece di `tcp`;
  `tcp` lì ascolta su entrambi e riporta `[::]`, e allora mancano i candidati IPv4); su
  `::` solo su IPv6 (dalla 0.79, `IPV6_V6ONLY`, anche senza hole punching, 11.4).
- Su Windows `SO_REUSEADDR` sul socket in ascolto consente ad altri programmi locali di
  occupare la stessa porta. Perciò il nodo lo imposta solo con `punch` attivo; l'handshake
  Noise protegge comunque le connessioni.

**Modalità di sola composizione** (dalla 0.77, PLANUNG X1–X7): se un'implementazione non può
condividere una porta tra ascolto e composizione (TS: `node:net`, verificato con Node 24 su
Windows: `EADDRINUSE`; `reusePort` esiste solo per l'ascolto e non su Windows), compone da
una propria porta libera X senza listener, una nuova per ogni tentativo:
- Prima di `node.nat.punch` (come A) o prima di rispondervi (come B), instaura da X una
  connessione di prova verso un helper: verso il relay della connessione, altrimenti verso
  un peer che ha contattato essa stessa su TCP (al massimo 3, scadenza 2 s). Lì chiama
  `node.nat.observed` e chiude la prova; la risposta è l'indirizzo pubblico di X.
- Candidati: prima l'indirizzo pubblico di X, poi gli IP pubblici osservati con X (molti
  NAT mantengono la porta), le interfacce con X, quindi gli indirizzi di ascolto come sopra;
  regole come sopra, al massimo 8.
- Compone tutte le destinazioni contemporaneamente da X e ripete una composizione rifiutata
  (RST) ogni 200 ms fino alla scadenza. Su Windows da una porta parte una sola connessione
  alla volta; lì compone una dopo l'altra, prima le destinazioni pubbliche.
- Ruoli, vincitore e limiti come sopra. Le connessioni del lato remoto verso le proprie
  porte di ascolto vanno al tentativo mentre è in corso; dopo, A le chiude fino alla
  scadenza, affinché non rimanga in sospeso un handshake a metà.
- Funziona con un NAT indipendente dall'endpoint che scarta silenziosamente i SYN estranei
  (la maggior parte dei router domestici). Su loopback il simultaneous open non funziona (il
  kernel risponde subito con RST); lì la connessione nasce tramite gli indirizzi di ascolto.

**IPv6** (dalla 0.79, PLANUNG J1–J8): un router senza NAT con firewall stateful (entra solo
ciò che appartiene a una connessione esistente) si comporta nell'hole punching come un NAT
indipendente dall'endpoint che scarta silenziosamente i SYN estranei: i SYN in uscita di
entrambi i lati aprono la via di ritorno, il simultaneous open riesce, indirizzo e porta
restano gli stessi. Il protocollo rimane invariato.
- I candidati per `::` sono gli indirizzi delle interfacce (globali e ULA, senza link-local,
  loopback e multicast; Rust prende l'indirizzo sorgente che il sistema sceglie per una
  destinazione globale) e ogni IPv6 pubblico osservato con ogni propria porta IPv6.
  Nel record (13.2) entrano solo quelli pubblici; ULA è `lan` (2).
- Indirizzi di privacy (RFC 8981): le connessioni in uscita usano l'indirizzo sorgente
  scelto dal sistema, di solito quello temporaneo; gli helper vedono lo stesso, e da esso il
  nodo compone nell'hole punching (vincola solo la porta). Se cambia, vale 13.1 «Cambio di
  rete».
- Candidati misti: ogni lato compone ogni candidato del lato remoto dal proprio indirizzo
  della stessa famiglia (o da X); se non ne ha, lo salta. Vince la prima connessione con
  handshake completo, di qualunque famiglia. Nella modalità di sola composizione TS cerca X
  su `::`, affinché la porta sia libera in entrambe le famiglie.
- Nessuna apertura automatica del firewall (13.2). Se scarta tutto ciò che è in entrata, si
  resta sul relay.

Con NAT simmetrici (ad es. molte reti mobili) l'hole punching di solito non riesce; si resta
sul relay. Le implementazioni che non sono in grado di farlo usano solo il relay e
rispondono a `node.nat.punch` con `404`. Con il port mapping (13.2), un nodo dietro un
router adatto è raggiungibile direttamente anche senza hole punching.

### 13.5 Bilanciamento del carico

Se più nodi offrono lo stesso metodo, l'applicazione PUÒ chiamarli per nome anziché presso
un peer ID. Il fornitore lo sceglie un bilanciatore presso il chiamante; non esiste un load
balancer centrale.

- **Solo su richiesta** (deciso il 2026-12-21): il caso normale è la chiamata diretta al
  peer ID o alla connessione che l'applicazione indica; su questo il bilanciamento del
  carico non cambia mai nulla. Interviene solo se il chiamante lo richiede espressamente per
  questa chiamata, ed è pensato soltanto per metodi che più fornitori svolgono in modo
  equivalente (calcolo, rendering, ricerca). I metodi che devono andare a una controparte
  determinata (ad es. chiamare una persona, un messaggio a un dispositivo) si chiamano
  sempre direttamente.
- **Entrambi sono possibili**: se la chiamata sia diretta o bilanciata lo decide il
  chiamante a ogni chiamata, non il metodo. Lo stesso metodo può essere chiamato una volta
  direttamente presso un nodo determinato e un'altra in modo bilanciato.

- **Fornitori**: da una lista configurata per ogni servizio e dai manifest dei peer con cui
  il nodo è stato connesso (cache per hash, 7). Un fornitore conta solo se il suo manifest
  ha il metodo del tipo (kind) richiesto. Poiché un nome non dimostra nulla (7.1),
  l'applicazione PUÒ limitare la scelta alla lista configurata (`only`, 0.65).
- **Nelle librerie** (0.65): funzioni proprie accanto alla chiamata diretta, perché questa
  riceve una connessione: `createBalancer`, `balancedCall`, `balancedNotify`,
  `balancedSource`, `balancedSink`, `balancedDuplex`, `balancerCandidates` e
  `closeBalancer` (Go `NewBalancer`, `BalancedCall` …; Rust `create_balancer`,
  `balanced_call` …). Opzioni per chiamata: `needs` (sostituisce singolarmente `must`,
  `should` e `important` di `$describe`), `mode` (`cost` predefinito, `roundRobin`, `key`
  con `key`) e `idempotent` (sostituisce il valore di `$describe`). `needs` e `idempotent`
  provengono dal `$describe` del primo fornitore, in ordine di peer ID, che li indica. Per
  ogni connessione il bilanciatore chiede `$describe` una volta (la cui durata vale come
  RTT) e segue `node.load.watch`, se offerto, con un watch per connessione per tutti i
  bilanciatori; per un nuovo fornitore alla prima chiamata si attende al massimo 1 s il suo
  primo rapporto. Le chiamate aperte proprie sono le chiamate aperte sulla connessione senza
  il watch. La durata fino a `DONE` la misura solo per kind 0. Nessun fornitore adatto:
  `503` (con gruppi richiesti il messaggio li nomina). Altre opzioni del bilanciatore
  (0.95): `must` (requisito di base per ogni sua chiamata) e `trustGroupsFrom` (vedi Gruppi
  e zone più avanti). `closeBalancer` (dalla 0.111 in modo ordinato) chiude solo le connessioni
  che il bilanciatore stesso ha avviato: `$goaway` con motivo 0, al massimo 2 s per le chiamate
  in corso, poi in modo ordinato (6.6); ritorna quando sono chiuse. Le connessioni
  dell'applicazione o del nodo restano aperte.
  Un annullamento da parte del chiamante non conta per nessun fornitore; `502` vale come
  errore di connessione, `504` come timeout. `providerState` (Go `ProviderState`, Rust
  `provider_state`) indica lo stato di un fornitore nel bilanciatore (`ok`, `paused`,
  `probe`, `avoid`), ad es. per gli strumenti (0.66). L'opzione `onChoose` (Go `OnChoose`,
  Rust `on_choose`) viene chiamata con ogni fornitore scelto prima del tentativo; in caso di
  successo ha risposto l'ultimo nominato (0.67).
- **Comando** (0.66): `alligator node call <methode> [arg…] --balance` bilancia tra più
  nodi: ogni `--node node.json` (locale), ogni file `--target` di `node connect` e
  `--peer …`; se non viene indicato nulla, la destinazione memorizzata. Opzioni `--mode
  cost|roundRobin|key`, `--key`, `--needs json`, `--idempotent` e `--repeat n`.
  `--candidates` mostra, invece di una chiamata, la classifica (peer, fascia, `cost`, `f`,
  `open/max`, CPU, RAM e banda libere) e i fornitori esclusi con il motivo. Un nodo non
  raggiungibile viene segnalato ed escluso; se nessuno è raggiungibile, il comando termina
  con un errore. I valori compaiono solo nell'output e non vengono salvati da nessuna parte
  (14.2).
  **Gruppi** (0.95): `--group a,b` aggiunge a `must.groups` una lista interna (virgola =
  uno di essi; ripetuta = e), ad es. `--group org:klinik-nord,org:klinik-sued --group
  zone:de`. Le connessioni ricevono un authorizer con i root da `--root
  <root-id|datei.id>` (ripetibile) e dai `roots` di ogni file `--node`; se tutti questi
  file impostano `trustGroupsFrom`, vale la loro unione, restringibile con
  `--trust-groups-from <root-id|datei.id>` (ripetibile). Senza root e con gruppi nel
  fabbisogno il comando segnala che i gruppi non sono verificabili; con più di un root senza
  restrizione nomina i root che confermano gruppi. `--candidates` mostra la colonna
  `groups` (`?` non verificabile, `–` nessuno), `node status` i gruppi da `admin.status`.
- **App** (0.67): per un metodo l'app mostra su richiesta i candidati tra tutti i nodi
  connessi, ordinati come nella chiamata bilanciata, con valori liberi, dotazione hardware
  approssimativa, `cost` e RTT, nonché i nodi esclusi con il motivo. Gli interruttori per
  `important` e un fabbisogno proprio (JSON) sostituiscono il fabbisogno di `$describe` solo
  per questa vista e per la chiamata successiva. «Chiama in modo bilanciato» („Verteilt
  aufrufen“) (kind 0, per tempo di attesa o a rotazione) nomina il nodo che ha risposto;
  chiamare direttamente resta il caso normale.
  Ogni candidato e ogni scheda di nodo con `node.load.*` è colorato in base al carico:
  l'occupazione è `1 − frei/Ausstattung` (CPU e GPU in %, RAM rispetto a `hw.ram`, banda
  rispetto a `hw.net.up`) e `open/max`; sotto il 50 % verde, sotto l'80 % giallo, altrimenti
  rosso; decide il collo di bottiglia tra gli `important` (e sempre `open`). L'app
  interroga ogni 5 s e conserva solo l'ultimo valore, nessuna cronologia (14.2).
  **Zone** (0.95): le connessioni dell'app verificano i gruppi rispetto ai root che l'app
  stessa ha creato o sbloccato (ne memorizza gli ID), non rispetto ad `admin.roots.ls` del
  nodo connesso, perché allora ci si fiderebbe proprio del nodo che si vuole verificare.
  Ogni candidato mostra i suoi gruppi, le zone (`zone:…`) separatamente, e come motivo
  «gruppo mancante» („Gruppe fehlt“) o «non verificabile» („nicht prüfbar“) (l'app non
  conosce alcun root). Campi «Gruppi (obbligatori)» („Gruppen (muss)“) e «Gruppi
  (preferiti)» („Gruppen (bevorzugt)“) (virgola = uno di essi, punto e virgola = e);
  nella firma di un token, un campo «Zone» („Zonen“) (imposta `group("zone:…")`); la scheda
  del nodo mostra le zone da `admin.status`.
- **Segnalare capacità libera e dotazione hardware**: ogni fornitore DOVREBBE segnalare
  quanta capacità ha libera, e PUÒ segnalare quale hardware possiede:

  | Metodo | kind | Risultato o item |
  |---|---|---|
  | `node.load.get` (ID 57) | 0 | `load` con `hw` |
  | `node.load.watch` (ID 58) | 2 | Item: `load`, non appena un valore cambia sensibilmente (sotto), al massimo ogni 5 s; `hw` solo nel primo item e quando cambia |

  ```
  load = {? "cpu": 0..100,    ; CPU libera in % (su tutti i core, a passi del 10 %); senza misura omettere (0.63)
          ? "ram": uint,      ; memoria libera in MB (arrotondata per difetto a 64 MB); senza misura omettere (0.64)
          ? "net": uint,      ; banda libera in uscita in KB/s (stimata); senza hw.net omettere (0.64)
          "open": uint,       ; chiamate dell'applicazione in corso su tutte le connessioni (sotto)
          "max": uint,        ; limite di chiamate aperte per connessione (6.5, limits.inboundCalls)
          ? "gpu": 0..100,    ; GPU libera in % (a passi del 10 %), solo con GPU
          ? "vram": uint,     ; VRAM libera in MB (arrotondata a 256 MB), solo con GPU
          ? "hw": hw}         ; dotazione hardware, vedi sotto

  hw = {? "cpu":  {"cores": uint, "score": uint},   ; punti per core, 100 = riferimento
        ? "ram":  uint,                              ; totale in MB, arrotondato a 1024 MB
        ? "gpu":  [* {"vram": uint,                  ; MB, arrotondati a 1024 MB
                      "score": uint,                ; 100 = riferimento
                      "api": [* tstr]}],             ; "cuda", "rocm", "metal", "vulkan", "webgpu"
        ? "net": {"up": uint, "down": uint}}         ; collegamento in KB/s
  ```

  Gli ID sono un valore predefinito come per `admin.*`; il chiamante li prende dal manifest.
  Il prefisso `node.` appartiene al nodo (7.1).
  **Misurazione** (0.64): la CPU libera è la quota di tempo di inattività di tutti i core
  dall'ultima misurazione (la base avanza al massimo una volta al secondo), arrotondata per
  difetto al 10 %; la memoria libera è quella disponibile del sistema (ad es.
  `MemAvailable` su Linux), arrotondata per difetto a 64 MB. La banda libera il fornitore la
  stima dalla capacità di collegamento configurata `hw.net.up` meno ciò che ha inviato
  dall'ultima misurazione, non sotto 0, arrotondata per difetto al 10 % di `hw.net.up`. Ciò
  che un nodo non può misurare lo omette (`cpu`, `ram`; `net` senza `hw.net`; `gpu` e `vram`
  il riferimento non li misura). I valori vengono arrotondati grossolanamente perché sono
  metadati. `open` conta le chiamate in arrivo dell'applicazione in corso su tutte le
  connessioni; non contano i metodi di protocollo (`$…`), i metodi del nodo (`admin.…`,
  `node.…`, tra cui la stessa interrogazione del carico, i `node.load.watch` aperti e gli hold),
  i NOTIFY e le proprie chiamate in uscita (dalla 0.105).
  **Sensibilmente** per `node.load.watch`: il primo item arriva subito e con `hw`; poi il
  nodo verifica ogni secondo e invia se dall'ultimo item sono trascorsi 5 s e `cpu` o `gpu`
  sono cambiati di almeno 10 punti percentuali, `ram`, `net` o `vram` di almeno il 10 % del
  valore inviato per ultimo, `open` di almeno il 10 % di `max` (almeno 1) o `max` in
  qualsiasi misura, oppure se un valore si aggiunge o viene meno.
  I **punti** sono classi di prestazioni e DEVONO essere potenze di due per 25 (25, 50, 100,
  200, 400, …). Provengono dalla configurazione del nodo o da un breve benchmark all'avvio.
  Nomi di modello e numeri di serie non vengono mai segnalati. Un nodo PUÒ omettere `hw` del
  tutto o in parte; le indicazioni mancanti valgono come 100 punti, senza GPU. `hw` vale
  finché esiste la connessione; una nuova segnalazione lo sostituisce interamente.
  I campi che un lettore non conosce (di una versione successiva) li ignora. `node.load.*`
  può essere chiamato soltanto da un peer ammesso che presso il fornitore ha il diritto per
  almeno un metodo applicativo; il fornitore PUÒ limitare ulteriormente.
  Nel dettaglio (0.64): il nodo non verifica `node.load.*` soltanto tramite
  `right("node.load.get")`; la chiamata è consentita se il peer può chiamare il metodo
  stesso o almeno un metodo applicativo del nodo (ID da 8 in su, non `admin.*`, non
  `node.*`), verificato con argomenti vuoti; altrimenti `403`. Al massimo un
  `node.load.watch` per connessione (9.2).
  Costo: `hw` circa 40–80 byte una volta per connessione; a riposo 0 byte, altrimenti un
  piccolo item al massimo ogni 5 s.
- **Protezione dei dati nei rapporti di carico** (0.62): il carico e la dotazione hardware
  di un dispositivo che appartiene a una persona (ad es. un telefono) sono, tramite il peer
  ID, dati personali (14.1). Perciò un nodo segnala `node.load.*` solo se lo offre
  espressamente (chiave `load` in `node.json`, predefinito `false`, 11.4); altrimenti
  `node.load.get` e `node.load.watch` mancano nel manifest e rispondono con `404` come ogni
  metodo mancante. I server e i nodi di calcolo che devono essere chiamati in modo bilanciato
  lo attivano. Il chiamante PUÒ usare i valori soltanto per la scelta: in memoria al massimo
  finché sono validi (30 s), non nel log di audit, non su disco, senza trasmetterli ad
  altri. Gli strumenti li mostrano in tempo reale e non tengono alcuna cronologia.
- **Fabbisogno di un metodo** (facoltativo in `$describe`, 7.2):

  ```
  needs = {? "must":    requirement,   ; limite rigido
            ? "should":  requirement,   ; limite flessibile
            ? "important": [* resource]} ; ciò che decide la scelta; predefinito ["cpu"]
  requirement = {? "cpu":  {? "cores": uint, ? "score": uint, ? "free": 0..100},
                 ? "ram":  uint,                                   ; liberi in MB
                 ? "gpu":  {? "vram": uint, ? "score": uint, ? "api": [* tstr], ? "free": 0..100},
                 ? "net": {? "up": uint, ? "down": uint},          ; liberi in KB/s
                 ? "groups": [+ name] / [+ [+ name]]}              ; gruppi comprovati (0.95)
  resource = "cpu" / "gpu" / "ram" / "net"
  ```

  I fornitori che non soddisfano `must` non vengono mai scelti. I fornitori che non
  soddisfano `should` vengono considerati solo se nessun altro è adatto. Per `"api"` basta
  una delle interfacce indicate. Se un valore è sconosciuto (nessuna segnalazione o più
  vecchia di 30 s), un requisito su una dotazione hardware (`cores`, `score`, `vram`, `api`,
  `net.down`; `net.down` viene confrontato con il collegamento `hw.net.down`) vale come non
  soddisfatto, uno su valori liberi (`free`, `ram`, `net.up`) come soddisfatto. Un requisito
  sulla GPU esige una prova che ce ne sia una (`hw.gpu` non vuoto o un `load.gpu` recente).
  **Estensioni successive** (0.63): le chiavi in un requisito che un lettore non conosce
  valgono sotto `must` come non soddisfatte (il fornitore non viene scelto; scelta sicura se
  la chiave è una regola di protezione dei dati) e sotto `should` vengono saltate; le
  risorse sconosciute in `important` vengono saltate, le chiavi sconosciute al livello
  superiore ignorate. Un tipo errato per una chiave nota resta un errore. In questo modo si
  possono aggiungere, ad es., i gruppi come fabbisogno senza una nuova versione del
  protocollo. L'applicazione PUÒ sovrascrivere il fabbisogno al momento della chiamata (ad
  es. `call("bild.rendern", args, {important: ["gpu"]})`).
  La forma della 0.8, `{? "cpu": 0..100, ? "ram": MB, ? "net": KB/s}`, resta valida e
  significa lo stesso di `{"should": {"cpu": {"free": …}, "ram": …, "net": {"up": …}}}`.

  Esempi per tipo di peer:

  | Tipo di peer | Metodo di esempio | `needs` |
  |---|---|---|
  | Grafica / IA | `bild.rendern` | `{"must": {"gpu": {"vram": 8192, "api": ["cuda", "vulkan"]}}, "important": ["gpu"]}` |
  | Calcolo | `video.kodieren` | `{"should": {"cpu": {"cores": 8}}, "important": ["cpu"]}` |
  | Memoria / cache | `cache.suchen` | `{"must": {"ram": 16384}, "important": ["ram"]}` |
  | Rete / file | `datei.hochladen` | `{"should": {"net": {"up": 10000}}, "important": ["net"]}` |
  | Tutto insieme | `simulation.starten` | `{"must": {"gpu": {"vram": 4096}, "ram": 32768}, "important": ["gpu", "cpu", "ram"]}` |
  | Piccolo e veloce | `status` | nessun `needs` |

- **Gruppi e zone** (0.95, PLANUNG 4e.6): una chiamata bilanciata PUÒ andare solo a
  fornitori che dimostrano l'appartenenza a un gruppo, ad es. affinché i dati personali
  vengano trattati solo in `zone:ch` o `zone:eu`.
  - **Zona = gruppo**: una zona è un gruppo ordinario (8.3, 8.4); `zone:` davanti al nome è
    solo una raccomandazione, affinché le persone e l'app riconoscano le zone. Si verifica
    l'intero nome, byte per byte, senza gerarchia: `zone:eu` non comprende né `zone:de` né
    `zone:ch`; un nodo che conta per più zone riceve ciascuna come gruppo a sé. Consigliati:
    luogo con codice paese ISO 3166-1 in minuscolo (`zone:ch`, `zone:de`; suddivisioni
    secondo ISO 3166-2, `zone:de-by`), spazio giuridico (`zone:eu`, secondo necessità ad es.
    `zone:eu-ok` per «i dati possono andare lì secondo il GDPR»; che cosa vi rientri lo
    decide il root al momento dell'emissione), organizzazione con `org:`
    (`org:klinik-nord`), altri ruoli senza prefisso (`rechenfarm`). `:` separa soltanto
    tipo e valore; a differenza di `.` nei metodi, non forma prefissi. Nessun nome di
    persona (8.3).
  - **Forma**: `groups` sotto `must` e `should`. Una lista di nomi significa «almeno uno di
    essi» (`["zone:ch", "zone:eu"]`); una lista di liste significa «uno da ogni lista
    interna» (`[["org:klinik-nord", "org:klinik-sued"], ["zone:de"]]`). Al massimo 8 liste
    interne, ciascuna di 1–16 nomi, in totale al massimo 16, nomi come in 8.3; i nomi
    duplicati in una lista interna vengono ignorati. Vuoto, lista interna vuota, misto,
    annidato più in profondità, troppi, non testo o un nome non valido: errore `format` su
    `needs.must.groups` o `needs.should.groups`.
  - **Prova**: i gruppi di un fornitore contano **solo dai token** che presenta come holder
    (HELLO o HELLO_R e `$present`, 8.7) e che presso il chiamante superano tutte le verifiche
    alla presentazione: firma di un root di cui il **chiamante** si fida, revoca, nel
    profilo `pq` il sigillo, `holder` = peer ID del fornitore autenticato tramite Noise.
    Contano solo i fact `group` con esattamente un termine `string` nel blocco authority,
    letti senza valutazione dal Protobuf come `holder`; un nome che viola 8.3 non conta. Un
    token prova i suoi gruppi solo se i suoi check sono soddisfatti adesso: il chiamante lo
    valuta con i fact `peer(Anbieter)`, `node(eigene
    ID)`, `time(jetzt)`, senza `method`, `kind`, `arg` e senza `access.datalog`, con la
    policy `allow if peer($p), holder($p);` e i limiti di 9.2. Un token scaduto o limitato a
    determinati metodi quindi non prova nulla. Il risultato per fornitore è l'unione sui
    suoi token, ordinata. Non contano mai le indicazioni del fornitore (`$describe`, `hw`,
    `load`, `node.json`, record), i diritti di gruppo locali e i token che il chiamante
    stesso detiene.
  - **Cache**: il chiamante PUÒ conservare i gruppi per peer fino a 60 s; un nuovo token del
    peer svuota la sua voce, una nuova revoca le svuota tutte, con l'ultima connessione del
    peer la voce viene meno. Una valutazione che raggiunge un limite di esecuzione non prova
    nulla e non viene salvata.
  - **Quali root**: per impostazione predefinita tutti i root di cui si fida l'authorizer
    del chiamante (8.1). `trustGroupsFrom` in `node.json` (11.4) e come opzione del
    bilanciatore (Go `TrustGroupsFrom`, Rust `trust_groups_from`) li restringe; l'opzione
    può soltanto restringere ulteriormente la lista di `node.json` (intersezione). Vuoto
    significa: nessun root conferma gruppi. Se il chiamante si fida di più root senza
    restrizione, gli strumenti lo segnalano, perché ciascuno di essi può assegnare gruppi; i
    root con ambito (8.12) non contano a questo fine. Di un root con ambito contano solo i
    gruppi del suo ambito.
  - **Le connessioni richiedono un authorizer**: solo una connessione con `access` recupera
    e verifica i token del lato remoto; un client senza nodo passa a `connect`/`dial` un
    `access` con i root desiderati. Il bilanciatore lo prende dalla connessione e, per una
    nuova connessione, attende finché i token del HELLO del lato remoto sono caricati o
    falliti (`helloTokens`, Go `HelloTokens`, Rust `hello_tokens_loaded`; al massimo 1 s
    come per il primo rapporto di carico). Senza prova (nessun token, nessun `access`, non
    valido) `groups` non è soddisfatto, sotto `must` come sotto `should`; a differenza dei
    valori liberi, qui non vale mai «sconosciuto = soddisfatto». `Candidate` ha `groups`
    (assente = non verificabile).
  - **Requisito di base dell'applicazione**: l'opzione `must` del bilanciatore (Go `Must`,
    Rust `must`) vale per ogni sua chiamata in aggiunta al fabbisogno; per `groups` valgono
    insieme le liste interne di entrambi. Né il `needs` per chiamata né `$describe` la
    sostituiscono. Poiché il `needs` di `$describe` proviene dal fornitore stesso, i
    `groups` che vengono da lì valgono solo come integrazione: **una regola di protezione
    dei dati DEVE impostarla il chiamante**, come requisito di base o nel `needs` della
    chiamata, ad es. `createBalancer({ conns, must: { groups: ["zone:ch",
    "zone:eu"] } })`.
  - **Nessun ripiego**: se nessun fornitore soddisfa `must.groups`, la chiamata termina con
    `503`, anche dopo pause, `429` o ripetizioni. Chi vuole un ripiego scrive il gruppo
    sotto `should`: `{"must": {"groups": ["zone:eu-ok"]}, "should": {"groups":
    ["zone:ch"]}}` significa «solo dove il GDPR lo consente, preferibilmente in Svizzera».
  - **Versioni precedenti**: i chiamanti precedenti alla 0.95 con `groups` sotto `must` non
    scelgono alcun fornitore (chiave sconosciuta), sotto `should` lo ignorano. A un
    fornitore basta un token in `held/`; con più di 8 token propri deve essere tra i primi 8
    (9.2).

- **Scelta (predefinita)**:
  1. **Filtrare** secondo `must` (con il requisito di base del bilanciatore) e secondo lo
     stato (in pausa o evitato dopo `429`, vedi Guasti). Se non rimane alcun fornitore, la
     chiamata termina localmente con `503`. Nella classifica i fornitori esclusi ricevono il
     motivo `groups` se non raggiungono `must.groups` (verificato prima di `must`),
     altrimenti `must`. Gli altri finiscono in **fasce**: 0 soddisfa `should`, 1 non
     soddisfa `should`, 2 è al proprio limite (`open ≥ max` secondo la segnalazione). Si
     sceglie solo dalla migliore fascia occupata.
  2. **Valutare** con il **tempo di attesa previsto**:

     ```
     cost = RTT + d × (open + 1)                            ; minore è meglio
     d    = 50 ms / min(8; max(0,05; f))                    ; durata stimata di una chiamata
     f    = min su r in "important" di power(r)             ; decide il collo di bottiglia
     power("cpu") = cpu/100 × cpu.score/100
     power("gpu") = gpu/100 × gpu.score/100                 ; miglior GPU adatta, senza: 0
     power("ram") = min(1; ram / needs.ram)                 ; senza fabbisogno: ram / 8192
     power("net") = min(1; net / needs.net.up)              ; senza fabbisogno: net / 10240
     ```

     Senza `"important"` vale `["cpu"]`; con 100 punti è la formula della 0.8.
     Se `load` è sconosciuto, vale `power("ram") = power("net") = 0,5`. Il fabbisogno di RAM
     o di `net.up` è il maggiore tra `must` e `should`.
     Il chiamante conta `open` anche per conto proprio (le proprie chiamate aperte presso il
     fornitore) e prende il valore maggiore tra il proprio conteggio e la segnalazione,
     perché i valori segnalati sono sempre un po' superati. Le segnalazioni più vecchie di
     30 s valgono come sconosciute (allora `cpu = 50`, `gpu = 50`, 100 punti). Per i flussi
     con molti dati (kind 1–3) il chiamante preferisce inoltre il fornitore con cui ha
     misurato per ultimo la velocità di trasferimento più alta.
  3. **Misurare invece di credere**: il chiamante DOVREBBE tenere, per ogni (fornitore,
     metodo), la durata effettiva fino a `DONE` come media mobile (il primo valore è quello
     iniziale, poi `neu = alt + 0,2 × (Messung − alt)`). Da 5 misurazioni in poi essa
     sostituisce `d`. Un fornitore che segnala troppa capacità viene così classificato
     correttamente dopo poche chiamate; il limite superiore 8 per `f` limita fino ad allora
     il vantaggio.
  4. **Estrarne due a caso**, ponderati secondo `max(0,05; f)`, e prendere quello con il
     `cost` minore. La casualità impedisce che tutti i chiamanti travolgano
     contemporaneamente lo stesso fornitore «migliore». Nel dettaglio (affinché le
     implementazioni si possano verificare con vettori): ordinare i fornitori della fascia
     migliore secondo i byte del peer ID; il primo numero casuale u₁ ∈ [0, 1) estrae il
     primo, u₂ estrae il secondo tra i rimanenti (il fornitore in corrispondenza del quale
     la somma progressiva dei pesi supera u × peso totale); a parità di `cost` vince il
     primo. Se ce n'è uno solo, viene preso quello.

  La formula è una raccomandazione; la scelta avviene solo presso il chiamante e non deve
  essere uguale in tutte le implementazioni. Le librerie in TS, Go e Rust calcolano allo
  stesso modo e vengono verificate con `vectors/balance.json` (scelta, lettura, guasti,
  ripetizione, media).
- **Altri procedimenti** (selezionabili): **a rotazione** sulla fascia migliore, ordinata
  per peer ID, ponderata secondo la configurazione, e **fisso in base a una chiave**
  (rendezvous hashing su un valore indicato dall'applicazione: viene scelto il fornitore con
  il più grande BLAKE2s-256(chiave come UTF-8 ‖ peer ID); la stessa chiave finisce presso lo
  stesso fornitore, e se uno viene meno si spostano solo le sue chiavi).
- **Guasti**: dopo 3 errori consecutivi (errore di connessione, `500`, `502`, `503`,
  timeout) un fornitore viene messo in pausa per 30 s e poi provato con una singola
  chiamata; se questa fallisce, altri 30 s, se riesce, il fornitore torna a contare
  normalmente. Durante la chiamata di prova è ancora considerato in pausa. Dopo `429` viene
  evitato per 5 s. `421` (6.4) non dice nulla sul fornitore, solo sulla connessione: non conta né
  come errore né come successo (dalla 0.111). Se la chiamata di prova termina senza dire nulla
  sul fornitore (`421`, annullamento da parte del chiamante, `notify` senza risposta), la
  chiamata successiva è la chiamata di prova. Ogni altro esito azzera il conteggio degli errori.
- **Ripetere presso un altro fornitore**: se la chiamata sicuramente non è stata eseguita
  (nessuna connessione, `421`, `429`, `404`), altrimenti solo con `"idempotent": true`.
  Al massimo 2 ripetizioni entro la scadenza della chiamata. Un flusso viene ripetuto solo
  finché non è ancora arrivato alcun `ITEM`. Nel dettaglio (0.65): `source` attende il primo
  item o la fine, affinché un rifiuto immediato possa essere eseguito altrove; `sink`
  trattiene il primo item finché non è stato inviato, e ripete solo prima di allora;
  `duplex` solo se l'apertura fallisce.
- Il chiamante ha bisogno di un token valido presso tutti i fornitori.
- **Vale per tutti i tipi di chiamata** (kind 0–4):
  - **Metodi senza flusso** (kind 0): ogni chiamata viene distribuita di nuovo.
  - **Flussi** (kind 1–3): il fornitore viene scelto al `CALL`, e l'intera chiamata resta
    presso di lui, perché un flusso in corso ha uno stato presso il fornitore. I flussi
    aperti contano nella scelta come chiamate aperte; così i nuovi flussi finiscono presso i
    fornitori meno carichi. Se un flusso si interrompe, viene ripetuto solo se non è ancora
    passato alcun `ITEM` (altrimenti il fornitore non saprebbe da dove continuare) e le
    regole di cui sopra lo consentono. Riprendere da un altro punto spetta all'applicazione,
    ad es. con una posizione come argomento.
  - **`notify`** (kind 4): viene inviato a un fornitore scelto; poiché non c'è risposta,
    nulla viene ripetuto.

## 14. Protezione dei dati

«Conforme» al GDPR o alla legge svizzera sulla protezione dei dati (LPD) non è un protocollo,
bensì l'**esercizio** di una rete: chi la gestisce è il titolare del trattamento e disciplina
finalità, base giuridica e informazione degli interessati. Alligator v2 è costruito in modo da
essere d'aiuto in questo: protezione dei dati fin dalla progettazione e impostazioni
predefinite rispettose della privacy (art. 25 GDPR, art. 7 LPD), sicurezza del trattamento
(art. 32 GDPR, art. 8 LPD) e strumenti per l'accesso, la cancellazione e le notifiche. Questa
sezione è un inquadramento tecnico, non una consulenza legale.

### 14.1 Dati personali nel protocollo

| Dati | Riferimento a persone | Dove |
|---|---|---|
| Peer ID | pseudonimo; dato personale non appena un dispositivo è assegnato a una persona | handshake, token, log, record |
| Indirizzi IP | dati personali | connessioni, record di indirizzo, log, `node.nat.observed`, `admin.peers` |
| Token | peer ID con gruppi e diritti | cache dei token, `$token` |
| Log di audit | chi ha chiamato quale metodo e quando | ogni nodo (9.3) |
| Revoche | indirettamente riconducibili a un holder | tutti i nodi (8.8) |
| Record di indirizzo | peer ID, indirizzi IP, istanti | cache, `$lookup`, pkarr |
| Relay | chi è connesso con chi e quando | relay (13.3) |
| Rapporti di carico | utilizzo e dotazione di un dispositivo (classi grossolane, nessun nome di modello) | `node.load.*` (13.5) |
| Esecuzioni di workflow | chiamante e istante | flow host (12) |
| Contenuti delle chiamate | qualsiasi, di competenza dell'applicazione | in transito sempre cifrati |

### 14.2 Impostazioni predefinite

Un nodo DEVE avviarsi con questi valori; le deviazioni DEVONO essere configurate
esplicitamente:

- modalità chiusa (8.10), livello di metadati 1 (5.3), profilo `pq`;
- **pkarr disattivato**: pkarr pubblica in una DHT mondiale (2);
- **mDNS disattivato** (dalla 0.100): né rispondere né chiedere finché `mdns` non lo attiva
  (11.4); nella LAN una domanda rivela chi si sta cercando, una risposta che il nodo c'è;
- **relay solo da un elenco configurato** (13.3), nessun relay trovato automaticamente;
- rapporti di carico disattivati; se attivati, solo verso peer autorizzati (13.5);
- i gruppi dei fornitori (13.5) solo dal vivo: nessun log, nessuna scrittura su disco, non
  vanno inoltrati, come i rapporti di carico. Un nome di gruppo descrive un ruolo o un luogo,
  non una persona, ma associato a un peer ID è un metadato. A `$token` un nodo risponde prima
  dell'ammissione (7.1); chi conosce l'`appKey` può leggere i suoi token, quindi anche la zona.
  Token di zona propri e ristretti (8.4) rivelano solo la zona. Un gateway che inoltra deve
  rispettare esso stesso una zona; un root gli dà il token di zona soltanto in tal caso;
- log pseudonimi (14.3);
- l'API di amministrazione (11.1) solo per token che ne nominano i metodi; `admin.peers`
  mostra peer ID e indirizzi IP, non pseudonimizzati.

### 14.3 Periodi di conservazione e log pseudonimi

| Dato memorizzato | Periodo |
|---|---|
| Log di audit | 30 giorni; indirizzi IP in esso troncati dopo 7 giorni (IPv4 a /24, IPv6 a /48) |
| Esecuzioni di workflow | 30 giorni |
| Cache dei token | fino alla scadenza del token |
| Record di indirizzo | fino alla loro scadenza (2) |
| Cache delle chiavi ML-KEM statiche | 90 giorni dopo l'ultima connessione |
| Revoche | fino al campo `until` della voce (8.8) |
| Relay | nessun log delle connessioni, solo contatori senza peer ID |
| Rapporti di carico | non vengono memorizzati |
| Manifest | senza scadenza (nessun dato personale) |

- **Log pseudonimi**: i peer ID non compaiono in chiaro nel log, ma come
  `BLAKE2s-128(key = log-key, peer-id)`: BLAKE2s con parametro chiave (RFC 7693),
  16 byte di output, sul peer ID binario (`vectors/audit.json`). La `log-key` è un
  valore casuale (32 byte) che risiede solo sul nodo e cambia ogni 30 giorni; una
  chiave vecchia viene cancellata quando quella che le è succeduta ha più di 30 giorni
  (a quel punto i log del suo periodo non ci sono più). Chi cerca un determinato peer ID
  (accesso, indagine) ne calcola l'hash con le chiavi esistenti.
- **Indirizzi IP** nel log: IPv4 con i punti, IPv6 secondo la RFC 5952 (minuscolo, senza
  zeri iniziali, la sequenza più lunga di almeno due gruppi a zero come `::`), IPv4 in IPv6
  (`::ffff:a.b.c.d`) come IPv4, senza zona. Troncati: `a.b.c.0/24` oppure i primi tre
  gruppi con `::/48` (ad es. `2001:db8:1::/48`).
- I periodi decorrono dall'ora della voce: troncata quando è più vecchia di 7 giorni,
  cancellata quando è più vecchia di 30 giorni. Un file giornaliero (11.4) viene cancellato
  quando la sua intera giornata è più vecchia di 30 giorni.
- Un'implementazione DEVE far rispettare essa stessa i periodi (cancellazione all'avvio e
  almeno una volta al giorno, anche se non viene scritto nulla di nuovo; le librerie
  controllano ogni ora se l'ultima pulizia risale a 24 h prima). Un gestore PUÒ abbreviarli,
  le estensioni DEVONO essere configurate esplicitamente.

### 14.4 Accesso e cancellazione

L'API di amministrazione (11.1) ha a questo scopo due metodi:

| Metodo | kind | Argomenti | Risultato |
|---|---|---|---|
| `admin.privacy.export` | 0 | `[peer-id]` | `privacy-export` (Appendice C): tutto ciò che il nodo memorizza su questo peer ID |
| `admin.privacy.delete` | 0 | `[peer-id]` | `privacy-delete` (Appendice C): che cosa è stato cancellato e che cosa resta fino alla fine del periodo |

- **Ambito**: token con il peer ID come `holder` (in ordine crescente di token-ref), voci
  del log di audit, connessioni aperte (`peer-info`) e la chiave ML-KEM statica, per quanto
  il nodo ne disponga; dalla 0.84 i riscatti di inviti (`invites/`, 2: `id`, nota, ora,
  scadenza, numero di confronto); inoltre, non appena esisteranno, record di indirizzo,
  esecuzioni di workflow e prenotazioni presso il relay. Ogni nuovo archivio con dati
  personali DEVE essere incluso in entrambi i metodi.
- **Log**: il nodo cerca le voci tramite lo pseudonimo con **ogni** log-key esistente
  (14.3), quindi anche nel periodo precedente. L'accesso mostra le voci così come sono
  memorizzate, con lo pseudonimo.
- **Cancellazione**: i token (archivio e authorizer) e la chiave statica vengono rimossi
  subito. I riscatti di inviti (dalla 0.84) il nodo prima li revoca come
  `admin.invites.revoke` e poi li rimuove dai record di dati; le revoche sono contate una
  sola volta sotto `retained.revocations`. Restano fino alla fine del loro periodo (14.3)
  tutte le voci del log di audit (ogni tipo serve alla sicurezza, 9.3) e le revoche; il
  risultato ne indica il numero, `log-bis` (voce più recente più 30 giorni, in ms) e le
  revoche relative a blocchi dei token cancellati. Le connessioni aperte restano aperte, ma
  senza token.
- **Cancellare non è revocare**: chi ha ancora un token lo ripresenta alla connessione
  successiva, e il nodo lo memorizza di nuovo. L'accesso termina con una revoca (8.8);
  accesso e cancellazione riguardano soltanto i dati memorizzati.
- Il risultato dell'accesso è esso stesso un dato personale: viene trasmesso solo tramite
  l'API di amministrazione.
- `alligator privacy export <peer-id>` o `delete` esegue l'operazione su tutti i nodi
  di una rete e riassume i risultati.
- I token NON DOVREBBERO contenere nomi reali, indirizzi e-mail o altri identificativi
  diretti di persone (8.3). I nomi vanno nell'elenco dell'amministratore, non nella rete.

### 14.5 Registro dei trattamenti, notifiche, estero

- **Registro delle attività di trattamento**: `alligator privacy report` genera dalla
  configurazione dei nodi un riepilogo: quali dati, su quali nodi, per quanto tempo,
  verso chi (relay, pkarr). Serve da base per il registro secondo l'art. 30 GDPR o
  l'art. 12 LPD.
- **Violazioni dei dati personali**: in caso di incidente (9.4) occorre anche verificare se
  siano coinvolti dati personali. Secondo il GDPR la notifica all'autorità di controllo va
  effettuata entro 72 h (art. 33), secondo la LPD il più presto possibile (art. 24). A tal
  fine l'amministratore elenca dai log i peer e i periodi interessati.
- **Estero**: relay e relay pkarr possono trovarsi all'estero; la DHT di pkarr è
  mondiale. Un gestore sceglie perciò i relay consapevolmente (14.2) e lo documenta nel
  registro.

---

## Appendice A: Piano di attuazione

### A.1 Decisioni aperte (proposte)

| Punto | Proposta |
|---|---|
| Trasporto | **deciso (0.87):** TCP e trasporto locale, più WebSocket (3.1; TLS solo dove necessario); QUIC più avanti |
| Protezione dei dati | **deciso (0.9):** impostazioni predefinite, periodi di conservazione, log pseudonimi, accesso e cancellazione (sezione 14) |
| Relay, NAT traversal, bilanciamento del carico | **deciso (0.8):** componenti propri di Alligator v2 (sezione 13) |
| Bilanciamento del carico in base alla dotazione | **deciso (0.10):** CPU, GPU, memoria e rete con `must`/`should`/`important` e durata misurata (13.5) |
| Fallback XX | più avanti |
| Profilo `pq` | **deciso (0.4):** profilo predefinito, realizzato come fase 1b subito dopo `classic` (sezione 4.1) |
| Linguaggi | **deciso (0.4):** JS, Go e Rust fin dall'inizio, tutti e tre in ogni fase; matrice di interoperabilità 3 × 3 |
| Variante JS | **deciso (0.9):** TypeScript senza passo di build durante lo sviluppo (Node ≥ 24.12 esegue direttamente `.ts`, test ed esempi girano da `src/`); il pacchetto npm fornisce JavaScript con `.d.ts`, perché sotto `node_modules` Node.js non rimuove i tipi (dalla 0.103: `npm run build` con `tsc` verso `dist/`, da sé quando si crea il pacchetto); per i browser i tipi vengono rimossi alla pubblicazione, senza bundler (dalla 0.93: `npm run build:browser` con `stripTypeScriptTypes` da `node:module`; solo i file raggiunti dei pacchetti `@noble`, che una import map risolve) |
| Autenticazione PQ, root ibridi | **deciso (0.5):** ora invece che nella v3 (4.1, 8.11) |
| Livello di metadati | **deciso (0.5):** livello 1 come predefinito (5.3) |
| Amministrazione | **deciso (0.6, 0.53):** `alligator` come riga di comando in Rust (prima TypeScript); interfaccia come app desktop con Tauri e React, che usa direttamente la libreria Rust; API di amministrazione (11) |
| Workflow | **aperto:** se un sistema di flussi abbia senso; bozza nella sezione 12 |

### A.2 Fasi

1. **Noise IK + HELLO + frame + manifest** su TCP, in JS, Go e Rust, con chiamate
   kind 0, `$manifest`, `$describe`, errori di connessione (5.1) e limiti (6.5).
   Test di interoperabilità: ogni linguaggio come client contro ogni linguaggio come server
   (9 combinazioni). Dettagli: `PLANUNG.md`, sezione 3.
   Ne fa parte il livello di metadati 1 con `PAD` (5.3).
   Poi **fase 1b, profilo `pq`** (sezione 4.1) con autenticazione PQ, cache e
   recupero delle chiavi statiche, con vettori.
2. **Flussi e crediti** (kind 1–3), `notify`, annullamento con 499 e relativa conferma (6.2).
   Poi **fase 2b**: livello di metadati 2 (cadenza, traffico di copertura, frame oltre i
   confini dei messaggi).
3. **Biscuit**: authorizer, `$token`, `$present`, cache dei token, gruppi, accesso locale,
   revoca con `$revocations`, modalità chiusa (8.10), limiti (9.2), log di audit (9.3),
   root ibridi con sigillo PQ e revoche con due firme (8.11);
   revoche con `until`, periodi di conservazione e log pseudonimi (14.3).
   Inoltre i primi comandi di `alligator`: creare un root, emettere, limitare e revocare
   token (11.2, 11.3).
   Poi **fase 3b**: API di amministrazione (11.1) con trasporto locale in tutte e tre le
   implementazioni, schemi in `$describe` (7.2), comandi `alligator node …`;
   accesso e cancellazione (14.4), `alligator privacy …` (14.5).
   **Fase 3c (aperta, solo se si decidono i workflow)**: motore di flussi in JS (12),
   `admin.flows.*`, distribuzione da riga di comando.
4. **Indirizzi**: forma testuale del peer ID, Multiaddr, record di indirizzo (con
   `static-ek`), ticket, `$lookup`, mDNS con ID oscurato, voci pkarr cifrate;
   gestore delle connessioni (13.1) e bilanciamento del carico (13.5).
   Prima di ciò il **comando comune `alligator`** (✅ 0.52, in Rust ✅ 0.53):
   `alligator run [node.json]` avvia un nodo in Rust, Node.js o Go (`--engine`),
   `alligator root|token|ticket|node …` lo amministra;
   i comandi offline con la chiave del root e i comandi verso nodi in esecuzione restano
   sottocomandi separati. Poi la **vitalità a tre livelli** (✅ 0.70)
   (4: keepalive per trasporto, scadenze per chiamata con `ERROR 504`, `$ping` solo con
   chiamate aperte), e solo allora gestore delle connessioni e bilanciamento del carico
   (✅ 0.63–0.67).
   Poi **fase 4b, NAT** (PLANUNG 67; 4b.1 ✅ 0.71, 4b.2 ✅ 0.72, 4b.3 ✅ 0.73, 4b.4 ✅ 0.74, 4b.5 ✅ 0.75, 4b.6 ✅ 0.76 con
   port mapping e ambiente di test in Docker, 4b.6b ✅ 0.77 hole punching in TS, 4b.6d ✅ 0.78 hole punching e aiuto NAT attivabili singolarmente, 4b.6c ✅ 0.79 IPv6 dietro il firewall del router, senza apertura automatica, 4b.7 ✅ 0.80 misurazione, fase 4b collaudata): port mapping, `node.nat.observed`, `node.nat.dialback`, relay,
   hole punching (13.2–13.4). Testato con network namespace di Linux e NAT
   (indipendente dall'endpoint e simmetrico).
   Poi **fase 4c, inviti** (PLANUNG 68; 4c.1 ✅ 0.81 formato, 4c.2 ✅ 0.82 ambito dei root, 4c.3 ✅ 0.83 inviti presso chi invita, 4c.4 ✅ 0.84 riscatto, 4c.5 ✅ 0.85 conferma e controinvito, 4c.6 ✅ 0.86 rinnovo, 4c.6b ✅ 0.94 dispositivi propri): codice QR di invito con ticket senza `static-ek` e
   codice monouso, riscatto tramite la connessione (`$invite`), token dal
   root degli inviti solo con i diritti dell'invito (PLANUNG 10.7).
   Poi **fase 4d, DHT propria** solo per la propria rete (chiavi oscurate,
   record cifrati, UDP senza handshake, disattivata per impostazione predefinita;
   PLANUNG 20.3).
   Indipendentemente da ciò **fase 4f, gestore delle connessioni** (13.1, PLANUNG «fase 4f»;
   4f.1 ✅ `$goaway` e `421`, 4f.2 ✅ pool nel nodo, 4f.3 ✅ 0.100 trovare indirizzi, 4f.4 ✅ 0.101
   tempo di attesa e limiti, 4f.5 ✅ 0.102 peer permanenti, 4f.6 ✅ 0.108 via diretta invece del
   relay, 4f.7 ✅ 0.109 cambio di rete, 4f.8 collaudo in Docker, 4f.9 ✅ 0.111 inserimento in
   questa specifica).
5. **Interfaccia `alligator ui`** come app desktop con **Tauri** (Rust) e **React**: rete,
   peer e token, gruppi, nodi, chiamata di metodi, avvio di nodi. L'app incorpora
   direttamente la libreria Rust (file del root, token, revoche, ticket, client di
   amministrazione, `run_node`); la vista web chiama soltanto comandi Tauri e non detiene mai
   chiavi. Si connette come ogni nodo via TCP (più avanti QUIC), quindi non ha bisogno di
   WebSocket. L'app gira sul computer dell'amministratore e amministra i nodi sui server
   tramite l'API di amministrazione (11.1), come `alligator node … --peer`; sui server gira
   solo `alligator run` senza interfaccia. Distribuita come installer prodotto dal bundler di
   Tauri (Windows MSI/NSIS, macOS `.app`/`.dmg`, Linux `.deb`/`.rpm`/AppImage) con icona
   dell'app, voce nel menu Start o sotto Applicazioni, a richiesta icona sul desktop, icona
   nell'area di notifica (stato, avvio/arresto del nodo) e aggiornamenti firmati.
   Editor a grafo (React Flow) solo se si decidono i workflow.
   Inoltre il **trasporto WebSocket** per app puramente browser senza Tauri e per reti che
   lasciano passare solo HTTP(S), anche come mascheramento tramite TLS sulla porta 443
   (stabilito nella 0.87: 2 e 3.1; passi WS.1–WS.9 in PLANUNG, sezione «Trasporto WebSocket»
   (WebSocket-Transport)). Più avanti, insieme a QUIC (fase 7), **WebTransport** (HTTP/3)
   come secondo trasporto per browser; WebSocket resta dove WebTransport manca o UDP è
   bloccato.
6. **Misurazione** del proprio traffico (A.4), più test di carico tra linguaggi diversi
   (budget di byte con item grandi, molte connessioni).
7. Più avanti: fallback XX, QUIC, WebTransport per browser.

### A.3 Librerie

Verificato:

- JS `@noble/curves` 2.x: `ed25519.utils.toMontgomery(pub)` e
  `ed25519.utils.toMontgomerySecret(seed)` forniscono chiavi X25519 corrispondenti tra loro.
- JS `@noble/hashes` (`blake2s`, `hmac`) e `@noble/ciphers` (`chacha20poly1305`)
  bastano per un'implementazione propria di Noise.

Usato (con «più avanti» e per i workflow: solo previsto):

| Scopo | Go | Rust | JS |
|---|---|---|---|
| Noise | `github.com/flynn/noise` **v1.1.0** (IK, BLAKE2s; niente HFS; il ramo principale marca `DH25519` come deprecato) | `snow` (chiavi di split tramite `dangerously_get_raw_split()`) | implementazione propria con noble |
| CBOR | **codec proprio secondo 5.4** (controprova nel test con `github.com/fxamacker/cbor/v2`) | codec proprio secondo 5.4 | codec proprio secondo 5.4 |
| Ed25519 → X25519 | `filippo.io/edwards25519` **≥ v1.1.1** (`BytesMontgomery`; versioni più vecchie: CVE-2026-26958) | `ed25519-dalek` 3.x (`to_montgomery`) | `@noble/curves` |
| BLAKE2s | `golang.org/x/crypto/blake2s` | `blake2` | `@noble/hashes` |
| Multiaddr | **sottoinsieme proprio secondo 2** (nessuna libreria, deciso il 2026-12-21) | sottoinsieme proprio secondo 2 | sottoinsieme proprio secondo 2 |
| mDNS | **realizzazione propria secondo 2** (nessuna libreria, deciso il 2026-12-21) | realizzazione propria; `socket2` per `SO_REUSEADDR` (già nel lockfile tramite `tokio`) | realizzazione propria (`node:dgram`) |
| pkarr (opzionale) | **realizzazione propria secondo 2** (nessuna libreria, deciso il 2026-12-21; solo client relay, nessuna DHT propria), `net/http` | realizzazione propria con client HTTP/1.1 proprio (solo `http://`, fino a TLS nella fase 5); `chacha20poly1305` (già nel lockfile tramite `snow`) | realizzazione propria, `fetch`; in più un relay in memoria (`servePkarrRelay`) per test e reti proprie |
| Async | – | `tokio` | – |
| Biscuit | `github.com/eclipse-biscuit/biscuit-go/v2` v2.2.3 (solo Datalog v3.0) | `biscuit-auth` 7.0.0 | `@biscuit-auth/biscuit-wasm` 0.7.0 (WASM) |
| ML-KEM (pq) | `crypto/mlkem` (libreria standard da Go 1.24; `mlkemtest` per i vettori da 1.26; `NewDecapsulationKey768(seed)` per la derivazione da `d ‖ z`) | `ml-kem` | `@noble/post-quantum` (`ml_kem768.keygen(seed)`) |
| ML-DSA-65 (root) | `crypto/mldsa` (libreria standard) | `ml-dsa` 0.1.3 (RustCrypto, senza feature standard, con `alloc`; `ExpandedSigningKey::from_seed(ξ)`, `sign_deterministic`, `verify_with_context`) | `@noble/post-quantum` (`ml_dsa65`; contesto e firma deterministica verificati) |
| CEL (workflow) | `github.com/google/cel-go` | `cel-interpreter` | `cel-js` o simile (da scegliere) |
| Argon2id, XChaCha20 (file del root) | `golang.org/x/crypto` | `argon2`, `chacha20poly1305` | `@noble/hashes`, `@noble/ciphers` |
| Port mapping (UPnP, NAT-PMP) | `github.com/huin/goupnp` (dalla 0.76), `github.com/jackpal/go-nat-pmp` (più avanti) | `igd-next` (dalla 0.76) | `@achingbrain/nat-port-mapper` (dalla 0.76) |
| Socket per hole punching | `net.ListenConfig`/`net.Dialer` con `Control` | `socket2` | `node:net` |
| WebSocket (3.1, dalla 0.87) | **sottoinsieme proprio** su `net/http` (`Hijack`), `crypto/sha1`, `encoding/base64` | **sottoinsieme proprio** su `tokio`; `sha1` 0.11 (RustCrypto, famiglia di `sha2`), Base64 proprio | **sottoinsieme proprio** su `node:http`/`node:net`, `node:crypto`; nel browser il `WebSocket` integrato |
| TLS per `/tls/ws` (3.1, dalla 0.87) | `crypto/tls`, archivio dei certificati di sistema tramite `crypto/x509` | `rustls` 0.23 (senza feature standard, `ring`, `std`, `tls12`) con `tokio-rustls` 0.26, `rustls-platform-verifier` 0.7, `rustls-pki-types` 1 (dalla 0.91, PLANUNG WS.7); `ring` arriva tramite `rustls`. `rustls` marca il provider `ring` come deprecato dalla 0.23.48, perché in TLS non ha uno scambio di chiavi post-quantistico; l'handshake Noise al suo interno lo ha nel profilo `pq` | `node:tls`; nel browser il browser |
| File del root, codice QR, passphrase (comando `alligator`) | – | `argon2`, `chacha20poly1305`; codice QR realizzazione propria (`qr.rs`); immissione nascosta tramite la console di sistema, senza ulteriori crate | – |
| Interfaccia desktop (`alligator ui`, fase 5) | – | Tauri 2 (2.13, feature `tray-icon` per l'icona nell'area di notifica; `@tauri-apps/api`, `@tauri-apps/cli`; `tauri-plugin-dialog` 2.9 per la scelta di cartelle e file, chiamato solo dalla parte Rust); installer con NSIS 3.13 tramite il bundler di Tauri (scarica NSIS alla prima build); aggiornamenti, avvio automatico e job object con realizzazione propria senza ulteriori crate | React con componenti funzionali e hook, Vite come passo di build solo per l'interfaccia |
| Controlli dell'interfaccia | – | – | Fluent UI v9 (`@fluentui/react-components`, `@fluentui/react-icons`) |
| Editor (Datalog, `node.json`, argomenti) | – | – | Monaco (`monaco-editor` 0.58.0), caricato solo all'apertura, solo editor e JSON; locale nell'installer, senza rete. `dompurify` fissato a 3.5.2 tramite `overrides` (la 3.4.17 inclusa ha GHSA-qm7q-q8h9-jg8q) |
| Editor a grafo (interfaccia) | – | – | React Flow (`@xyflow/react`), solo se si decidono i workflow |

### A.4 Metodo di misurazione

- Un **proxy TCP che conta** (ad es. in Node) tra client e server conta i
  byte per direzione. Funziona allo stesso modo per tutte le implementazioni.
- Scenari:
  1. instaurazione della connessione fino a «pronto», a freddo (manifest e token non in
     cache) e a caldo (in cache),
  2. 100 chiamate `echo("hi")` sequenziali → byte per chiamata,
  3. 100 chiamate contemporanee → effetto dell'aggregazione,
  4. 60 s di inattività.
- Un'API di test con circa 15 metodi (con `desc`, `usage` ecc.), affinché manifest e
  `$describe` abbiano dimensioni realistiche.
- Si misura solo Alligator v2 stesso.
- Quanto si aggrega dipende dal runtime (JS svuota la coda dopo il passaggio
  dell'event loop, Go e Rust prima della cifratura). Lo scenario 3 è perciò indicato
  per linguaggio. Misurato nella fase 1: handshake 222 byte (livello 1: 498),
  `echo("hi")` a caldo 26/24 byte (livello 1: 82/82), uguale in tutte le 9 combinazioni.
  Misurato nella fase 1b (profilo `pq`): primo contatto con recupero 9632 byte (livello 1:
  10180), in seguito 4720 byte (livello 1: 4994), primo contatto con `ek-r` noto
  5906 byte; `echo("hi")` come con `classic`.
  Misurato nella fase 2: 100 item `"hi"` in un flusso source costano server → client
  **6 messaggi Noise, 709 byte** (differenza rispetto a 0 item, server TS e Rust; server Go
  a seconda della temporizzazione 6–11 messaggi, fino a 799 byte). Questa è la base per la
  fase 6; il test di interoperabilità consente al massimo 20 messaggi.
  Misurato nella fase 3 (spike): un token secondo 8.3 (peer ID di 34 byte, un diritto, un
  prefisso, un gruppo, scadenza) ha 319–321 byte, con una limitazione 481–485 byte
  (a seconda della libreria). Di questo, nell'handshake va solo il riferimento di 16 byte (8.7).
  Misurato nel passo 3.1 (`alligator`, TS): forma testuale (11.2) nel profilo `classic`
  521 caratteri, nel profilo `pq` 8 948 caratteri (senza chiave del root 5 820); revoca
  (8.8) 183 byte e rispettivamente 3 540 byte.

### A.5 Ancora da verificare

Chiarito secondo specifica e fonti (2026-12-20), ancora da provare nello spike della fase 3:
- Letterali di byte `hex:…` scritti in minuscolo; per impostazione predefinita le policy si
  fidano solo del blocco authority e dell'authorizer; `or` nei check esiste in v3.0, `!=`
  solo da v3.1.
- `biscuit-go` supporta solo Datalog v3.0, `biscuit-wasm` 0.7.0 fino a v3.3.

Verificato nel codice (fase 1, 2026-12-20):
- Noise: l'implementazione JS propria supera il vettore cacophony e produce gli stessi
  byte di `flynn/noise` e `snow` (`vectors/noise-ik.json`).
- `flynn/noise` v1.1.0 espone le chiavi di split (`CipherState.UnsafeKey`) e l'hash
  dell'handshake (`ChannelBinding`) e si interrompe su un risultato DH di soli zeri. Chiavi
  effimere fisse tramite `Config.Random`.
- `snow` 0.10.3 espone l'hash dell'handshake e le chiavi di split (feature
  `risky-raw-split`) e consente chiavi effimere fisse. **Non rifiuta un risultato DH di
  soli zeri**; l'implementazione Rust inserisce perciò, tramite un resolver proprio,
  un X25519 con questo controllo.
- Incapsulamenti ML-KEM con casualità fissa (fase 1b): Go `crypto/mlkem/mlkemtest.Encapsulate768`,
  Rust `ml-kem` 0.3 `EncapsulationKey::encapsulate_deterministic` (senza la feature `hazmat`
  documentato solo come nascosto), JS `ml_kem768.encapsulate(ek, m)`. Con la casualità di
  sistema questo è esattamente Encaps secondo FIPS 203 (`m` casuale, poi Encaps_internal).
  Tutti e tre verificano `ek` in tale operazione secondo FIPS 203 (lunghezza e modulo).
- `snow` imposta nuove chiavi di trasporto con `rekey_manually`; i nonce restano invariati,
  quindi 0 dopo l'handshake, come richiede 4.1.

Verificato nel codice (fase 2, 2026-12-20):
- La macchina dell'Appendice E gira come funzione pura in tutti e tre i linguaggi e regge
  ogni chiamata, anche kind 0; crediti e contropressione sono testati in Go, TS e Rust
  (il mittente si ferma dopo 16 item, `CREDIT 8` dopo l'8° item ritirato).
- `go test -race` richiede cgo e perciò non gira sotto Windows senza un compilatore C.
  Finché non ci sarà una CI sotto Linux, esecuzioni ripetute dei test sostituiscono il race
  detector.
- Fuzzing (2.7): Go fa fuzzing guidato dalla copertura con `go test -fuzz`; TS e Rust usano
  un piccolo mutatore proprio con seme fisso, senza pacchetti aggiuntivi.
  `cargo-fuzz` richiede Rust nightly e libFuzzer e sotto Windows funziona solo in modo
  sperimentale. Nessun errore in 7 bersagli (CBOR, frame, HELLO, manifest, peer ID,
  macchina a stati, dalla 0.88 Multiaddr solo in Go). Tutti e tre i linguaggi decidono allo
  stesso modo i 1010 input del corpus Go (`vectors/fuzz-corpus.json`; se per un bersaglio
  manca il corpus locale, `go run ./cmd/fuzzcorpus` ne conserva le voci precedenti).
- Per una futura CI sotto Linux: race detector (Go), `cargo-fuzz` per Rust, di notte
  10 min per bersaglio di fuzzing e linguaggio, poi rigenerare `vectors/fuzz-corpus.json`
  (`go run ./cmd/fuzzcorpus`).
- Rust usa `ed25519-dalek` 3 e `curve25519-dalek` 5 (`to_montgomery`,
  `is_small_order`). Le chiavi non canoniche vengono rifiutate da tutti e tre i linguaggi
  ricodificandole e confrontandole, perché le librerie le accettano in decodifica.
- ML-KEM: chiavi deterministiche da `d ‖ z` uguali in tutti e tre i linguaggi
  (Go `NewDecapsulationKey768`, Rust `ml-kem` 0.3 `from_seed`, JS `ml_kem768.keygen`).
- Interoperabilità fase 2 (2.8): `node interop/run.ts` verifica in tutte le 18 combinazioni
  source e sink con 10 000 item, duplex, `notify`, annullamento e 100 flussi annullati
  (nessun handler resta bloccato), il lettore lento (il mittente si ferma esattamente alla
  finestra di credito, nulla viene bufferizzato) e 65 chiamate contemporanee; contro ogni
  server, con frame grezzi, la violazione dei crediti (`ERROR 400`), esattamente un
  `ERROR 499` dopo l'annullamento, poi lo stesso ID senza frame mescolati, e i limiti per le
  connessioni di 9.2 (10 handshake/s e 16 connessioni per IP). Durata circa
  2 min.
- `ERROR 429` si può provocare solo con un interruttore di test: con i valori predefiniti
  il chiamante, dalla propria 65ª chiamata, attende localmente (6.5). I peer di test
  impostano a tal fine il proprio limite a 128.
- Il budget di byte (6.5, 9.2) è verificato solo dai test di ciascun linguaggio per sé; una
  prova di carico tra linguaggi diversi con item grandi appartiene alla fase 6.

Verificato nel codice (fase 3, spike 3.0, 2026-12-20):
- I token di Go, Rust e JS vengono decisi allo stesso modo in tutti e tre i linguaggi non
  appena si rifiutano i blocchi con una versione diversa da 3 (8.2). Gli ID di revoca
  coincidono.
- `biscuit-wasm` si carica in Node 24 senza flag. Con il normale import compare un
  ExperimentalWarning; chi istanzia da sé il WASM (`biscuit_bg.js` e
  `snippets/…/inline0.js` come import) non ne riceve. All'avvio la
  libreria scrive «biscuit-wasm loading» sulla console.
- Versione dei blocchi: Rust la riporta (`block_version`), JS no, Go legge solo la versione 3.
  Perciò tutti e tre la controllano da sé nel protobuf (8.2).
- Limiti predefiniti: Go 1000 fact, 100 iterazioni, 2 ms; Rust e JS 1000 fact,
  100 iterazioni, 1 ms e in aggiunta 1000 «steps», che Go non conosce. Vengono contati
  tutti i fact, ma il controllo avviene solo quando ne nascono di nuovi; 1200 fact locali
  quindi passano, finché il token non ha regole (più precisamente nel passo 3.3, 9.2). Rust
  e JS hanno limiti in lettura (`DeserializationLimits`), Go no.
- Durata di un controllo compreso il parsing delle policy: Rust circa 110 µs, JS circa
  140 µs, Go circa 690 µs (il parser di Go è lento).

Verificato nel codice (fase 3, passo 3.1, 2026-12-20):
- Lo stesso controllo preliminare (8.2) in tutti e tre i linguaggi con vettori comuni
  (`vectors/token-precheck.json`). Token e una revoca (profilo `classic`) provenienti da
  `alligator-admin` vengono letti e decisi allo stesso modo in Go e Rust
  (`vectors/tokens.json`, tutte le policy di 8.5).
- La firma del blocco authority (`revocation-id-0`, 8.11) è esposta da tutte e tre le
  librerie come primo ID di revoca. ML-DSA-65 in JS (`@noble/post-quantum`):
  la firma con contesto e deterministica per i vettori funziona.
- `biscuit-wasm` 0.7.0: `addCodeWithParameters` si interrompe con un panic WASM su byte e
  date (8.3). Senza limiti espliciti il primo controllo nel test fallisce
  occasionalmente per il limite di tempo (9.2).

Verificato nel codice (fase 3, passo 3.2, 2026-12-20):
- `node.json` e `access.datalog` (11.4, 8.4): TS, Go e Rust decidono allo stesso modo tutti
  i 38 casi di `vectors/config.json`, errori compresi. I peer in tutti e tre i linguaggi si
  avviano dallo stesso file con lo stesso peer ID e lo verificano con `--check`.
- `\p{L}` (JS, Go) e `char::is_alphabetic` (Rust) non sono uguali; perciò ASCII per i
  nomi (8.3).

Verificato nel codice (fase 3, passo 3.3, 2026-12-20):
- Authorizer (8.3–8.5, 8.7) in tutti e tre i linguaggi con vettori comuni
  (`vectors/authorizer.json`: 8 sequenze con 76 passi, fact per 6 chiamate): matrice
  delle policy, limitazione da 8.6 con `arg`, token di un altro peer o root,
  scadenza, revoca, più token e il loro numero massimo, controllo preliminare, token
  costosi, `access.datalog` grande, limite di tempo, cache. Tutti e tre decidono allo stesso
  modo.
- biscuit-auth (Rust 7, `biscuit-wasm` 0.7) scrive `[…]` come array in blocchi di
  versione 3; `==`, `!=`, `!==` e `||` danno versione 4 o 6 (8.2).
- `biscuit-go` controlla il limite dei fact solo dopo un'intera iterazione: un token con
  64 000 fact possibili lì raggiunge il limite di tempo, in Rust e JS il
  limite dei fact (8.5). Una prima chiamata in JS ha sforato sotto carico (test paralleli) un
  limite di tempo di 50 ms.
- ML-DSA-65 in Go dalla libreria standard (`crypto/mldsa`, testato con Go 1.27.5):
  sigillo (8.11) e ID del proprio root dal seed (8.1) sono identici byte per byte a JS
  (`@noble/post-quantum`).
- Costo di una nuova decisione (2 token, 2 fact locali): JS 0,15–0,2 ms, Go
  0,13 ms; dalla cache JS 3 µs, Go 0,24 µs.

Verificato nel codice (fase 3, passo 3.4, 2026-12-20):
- Trasmissione (7.1, 8.7, 8.10) in tutti e tre i linguaggi: token dall'HELLO presi
  dall'archivio o con `$token`, `$present`, holder alla presentazione, archivio `tokens/`
  (11.4), modalità chiusa con scadenza, 403 per ogni metodo applicativo. Interoperabilità nel
  profilo `classic`: token dall'amministratore (JS), ogni linguaggio come client e come
  server (9/9): senza token chiuso, con token nell'HELLO consentito oppure 403, fornito
  successivamente con `$present`.
- Senza il controllo dell'holder, un peer con token altrui avrebbe occupato posti e sarebbe
  stato considerato ammesso (8.7, 8.10).
- In JS un semplice token di prova non bastava: il primo controllo vero richiedeva ancora
  13 ms ed è stato rifiutato per il limite di tempo (9.2).
- Dalla seconda connessione il token proviene dall'archivio; l'ammissione non richiede
  allora alcuna chiamata di `$token`.

Verificato nel codice (fase 3, passo 3.5, 2026-12-20):
- Revoca (7.1, 8.8, 11.4) in tutti e tre i linguaggi: controllo rigoroso contro
  `vectors/revocation.json` (Rust solo `classic`), archivio `revocations/`, risposte
  a `$revocations` e interrogazione per root. Interoperabilità nel profilo `classic`: voce
  presso il client, il server interroga ogni 300 ms, poi `ERROR 403`, ogni linguaggio come
  client e come server (9/9).
- Una voce classic ha 183 byte (payload 109; con `until = 0` 179), una voce pq
  3540 byte (payload 143). Un'interrogazione senza novità costa un CALL e un DONE.
- Trovato: in Rust la scadenza dell'ammissione disconnetteva anche un peer già ammesso,
  se il suo unico token veniva revocato prima che la scadenza trascorresse (connessione
  chiusa invece di 403); in Go il timer poteva ancora scattare poco dopo l'arresto. Ora la
  scadenza vale solo fino all'ammissione (8.10).
- Interoperabilità: il server ricorda le revoche tra una connessione e l'altra; ogni
  combinazione richiede perciò un proprio token.

Verificato nel codice (fase 3, passo 3.6, 2026-12-20):
- Log di audit (9.3, 11.4, 14.3) in tutti e tre i linguaggi con gli stessi byte rispetto a
  `vectors/audit.json`: pseudonimi, 23 indirizzi (notazione e troncamento, anche
  zeri iniziali, `::1.2.3.4`, zone), 5 voci e una sequenza di 16 passi
  (limite di frequenza con `dropped`, troncamento dopo 7 e cancellazione dopo 30 giorni). Go
  (`netip`) e Rust (`std::net`) fanno il parsing come il parser proprio in TS.
- Voci da connessioni reali: 403, NOTIFY vietato, token di un root estraneo,
  scadenza dell'ammissione, frequenza di handshake, lunghezza 0 e frame corrotto.
  Interoperabilità: ogni server scrive il proprio log su disco, TS legge i file di TS, Go e
  Rust (3/3).
- Trovato nell'interoperabilità: «Fase 2» è fallita una volta nel profilo `pq` (Go → Go),
  perché i controlli precedenti richiedevano più di 10 handshake al secondo per IP; il server
  ha giustamente rifiutato secondo 9.2. L'esecuzione ora attende una finestra. Una voce
  `rejected rate` avrebbe mostrato subito il motivo.

Collaudo della fase 3 (PLANUNG 5.3, 2026-12-20, profilo `classic`, `interop/run.ts`):
- Esempio di 8.9 in tutte le 9 combinazioni: token con `group("admins")`, `right("echo")`
  e scadenza, presso il nodo `group_prefix("admins", "kontakte.")` e
  `group_right("admins", "lb.addrs")`; `kontakte.put`, `lb.addrs` ed `echo` consentiti,
  `callback` 403.
- Token con `!=` (versione di blocco 6): ogni server lo rifiuta con `precheck:version`
  (8.2), non dà alcun manifest e chiude dopo la scadenza; nel log di audit di tutti e tre i
  linguaggi la stessa voce. L'amministratore non può creare un token del genere.
- Test di sicurezza (PLANUNG 8.6) tramite i vettori comuni in tutti e tre i linguaggi:
  matrice delle policy (`authorizer.json`, `tokens.json`), token di un altro peer,
  scaduto, limitato, revocato (`revocation.json`), byte spazzatura, troppo grande, troppi
  blocchi (`token-precheck.json`), regole costose e limite di tempo (S4), modalità
  chiusa (S2).
- Senza diritti con la scadenza predefinita: nessun manifest, chiuso dopo 9997–10 022 ms
  (misurato presso il peer dalla fine dell'handshake, più il tempo di percorrenza).
- Connessione a caldo con un token: handshake 240 invece di 222 byte (+18, come calcolato
  in 4; il criterio non ha riserva), 4 messaggi ciascuno come senza token, nessun
  `$token`.

Verificato nel codice (fase 3b, passo 3b.0, 2026-12-20):
- Nodi da `node.json` (11.4) in tutti e tre i linguaggi (`nodeFromConfig`): root e
  root proprio, modalità, `access.datalog`, tutti i limiti compreso `admissionS`, archivi
  `tokens/`, `revocations/`, `audit/`; le revoche memorizzate valgono dopo il riavvio
  prima della prima chiamata. Interoperabilità: ogni server solo con `--config`, esempio 8.9
  in 9/9 combinazioni, senza token disconnesso dopo 1 s (`admissionS: 1`), poi un token in
  `tokens/` e un `audit/` valido.
- `idleTimeoutS = 0` significa «mai»; le librerie lo esprimono in modi diversi (TS 0,
  Go negativo, Rust `None`), `nodeFromConfig` lo traduce.
- Fissi e non in `node.json`: dimensione dell'archivio dei token (10 000), frequenza del
  log di audit (100/s), intervallo di interrogazione delle revoche (15 min).

Verificato nel codice (fase 3b, passo 3b.1, 2026-12-21):
- `admin.status`, `admin.peers` e `admin.log` in tutti e tre i linguaggi, con `live`.
  `admin.log` legge i file giornalieri; lettura e iscrizione per `live` senza lacune.
  Interoperabilità: ogni server con `--config` offre i metodi; con un token
  `right_prefix("admin.")` tutte le 9 combinazioni rispondono allo stesso modo (stato,
  connessione del chiamante, 6 voci nel log).

Verificato nel codice (fase 3b, passo 3b.2, 2026-12-21):
- API di amministrazione in scrittura (11.1) in tutti e tre i linguaggi, ID 43–54; le
  modifiche hanno effetto immediato e dopo il riavvio si trovano ancora in `node.json`,
  `access.datalog` e `held/`. Protezione dalla presa di controllo nell'authorizer
  (`adminRemote`, solo `right($m)`). Interoperabilità con `adminRemote: true`: con
  `right_prefix("admin.")`, `admin.roots.ls` e `admin.config.set` sono 403, con un token che
  li nomina con `right("…")` consentiti; tutte le 9 combinazioni e il riavvio danno le stesse
  righe.
- Go e Rust scrivono le chiavi di `node.json` in ordine alfabetico, TS mantiene
  l'ordine (11.4 consente entrambi).
- Sotto carico (suite di test completa, interoperabilità in parallelo) la valutazione
  Datalog ha superato alcune volte i 5 ms di tempo reale e ha dato un falso 403; i test
  impostano `datalogTimeMs` a 1000.

Verificato nel codice (fase 3b, passo 3b.3, 2026-12-21):
- Trasporto locale (11.1) in tutti e tre i linguaggi con lo stesso handshake: named pipe di
  Windows (Go tramite `golang.org/x/sys/windows`, Rust tramite
  `tokio::net::windows::named_pipe` senza pacchetti aggiuntivi, TS tramite `node:net`),
  altrimenti socket Unix. Un nodo nuovo senza root: attraverso la rete `admin.roots.add` e
  `admin.config.set` sono 403 anche con un token del proprio root, in locale consentiti senza
  token; il nuovo root vale subito attraverso la rete. Un client che si aspetta un altro nodo
  fallisce nell'handshake; un secondo nodo sullo stesso indirizzo non si avvia.
  Interoperabilità: tutte le 9 combinazioni aggiungono in locale un root e lo rimuovono, con
  la stessa riga.
- La pipe in Go è realizzata in proprio (ingresso/uscita sovrapposti); una scadenza
  reimpostata durante un'operazione ha effetto solo sulla successiva. È sufficiente, perché
  le scadenze vengono impostate solo nell'handshake.
- In Rust la connessione ora trasporta un flusso di byte qualsiasi; nessuna differenza
  misurabile.

Verificato nel codice (fase 3b, passo 3b.4, 2026-12-21):
- Controllo rispetto agli schemi (7.2) in tutti e tre i linguaggi con gli stessi 60 vettori;
  il nodo controlla `args` dopo l'autorizzazione e invia `ERROR 400` con percorso. Attraverso
  la rete senza diritto 403 anche con argomenti errati, in locale 400. Descrizioni dei 15
  metodi di amministrazione: 1940 byte, gli stessi byte in tutti i linguaggi;
  nell'interoperabilità l'hash di `$describe` è uguale in tutte le 9 combinazioni.

Verificato nel codice (fase 3b, passo 3b.5, 2026-12-21):
- `alligator-admin node …` (TS) contro nodi nuovi in JS, Go e Rust: root, identità
  dell'amministratore, token `right_prefix("admin.")` e nodi solo con la riga di comando; in
  locale senza token root, gruppi, configurazione (con violazione dello schema), token e
  revoche; attraverso la rete lettura consentita, `admin.roots.add` 403 (protezione dalla
  presa di controllo). Gli output sono uguali in tutti e tre i linguaggi.
- Più di 10 comandi locali al secondo facevano fallire silenziosamente l'handshake, perché
  le connessioni locali contavano insieme come un solo indirizzo; di qui 9.2 e 11.1 nella
  0.35.

Verificato nel codice (fase 3b, passo 3b.6, 2026-12-21):
- `admin.privacy.export` e `.delete` (14.4) in tutti e tre i linguaggi: peer con due
  token e una chiamata vietata, accesso, un token revocato, cancellazione (2
  token, resta 1 revoca), poi 403 sulla stessa connessione; cancellazione ripetibile.
  ID di revoca presi direttamente dal protobuf, uguali a quelli delle librerie Biscuit.
- `alligator-admin node privacy export|delete` contro nodi in JS, Go e Rust con
  righe uguali; dopo la cancellazione l'amministratore ripresenta il proprio token (non è
  una revoca).

Verificato nel codice (collaudo della fase 3b, 2026-12-21, profilo `classic`,
`admin/src/abnahme.test.ts`):
- Root nuovo e tre nodi nuovi (JS, Go, Rust) solo con `alligator-admin`: emettere un
  token, `echo` consentito, revoca verso ogni nodo, poi `403`.
- Protezione dalla presa di controllo: attraverso la rete con `right_prefix("admin.")`,
  `admin.roots.*` e `admin.config.set` sono `403`, la lettura funziona.
- 19 chiamate di tutti i 17 metodi `admin.*` tramite il trasporto locale con gli stessi
  byte CBOR in tutti e tre i linguaggi (senza i campi di 11.1 «Risposte identiche»),
  compresi codici, messaggi e `$describe`; ogni metodo con argomenti non validi
  `400 args[0]: …`. Trovato: `admin.roots.remove` con ID di root non valido dava in JS 404
  invece di 400 (corretto, 11.1).
- Interoperabilità completa in entrambi i profili in seguito ancora verde, invariata (18/18).

Verificato nel codice (fase 4b, passo 4b.6, 0.76, 2026-12-21), in un ambiente di test Docker
con NAT reale (`node interop/docker-nat.ts`: un container con network namespace,
rete pubblica con il relay R in Go e gli helper H1 in Rust e H2 in TS, due reti
private dietro `iptables` MASQUERADE, `miniupnpd` in NAT2), più un test in più ciascuno in
TS, Go e Rust per 8.10 e un controllo in più ciascuno in Go e Rust per `node.nat.sync`:
- NAT indipendente dall'endpoint: A Go → B Rust e A Rust → B Go si connettono tramite R e
  poi direttamente (hole punching in 8–14 ms dopo il relay); `echo` passa direttamente.
- NAT simmetrico (`--random-fully`): A Go → B Rust dopo 3 tentativi resta sul relay,
  `echo` continua a passare da lì.
- A TS → B Go e A Go → B TS: tramite il relay; TS non fa hole punching (`404`).
- Port mapping: B in Rust, Go e TS con `"portMapping": true` dietro NAT2 ottiene
  l'inoltro da `miniupnpd`, A chiama B direttamente tramite l'indirizzo pubblico, alla
  chiusura l'inoltro viene rimosso.
- Trovato e corretto: B scartava `node.nat.sync` (authorizer su `NOTIFY`, 13.4); B dietro
  NAT non conosceva il proprio IP pubblico (13.4, D5); Go ascoltava su `0.0.0.0` con
  entrambi i protocolli e perdeva i candidati IPv4 (13.4); un nodo in modalità chiusa
  chiudeva dopo 10 s la propria connessione al relay (8.10); `alligator run` con
  Ctrl+C non cancellava l'inoltro (13.2).

Verificato nel codice (fase 4b, passo 4b.6b, 0.77, 2026-12-21), in TS 3 test in più e
nell'ambiente Docker di 4b.6 (11 scenari verdi):
- NAT indipendente dall'endpoint: A TS → B Go, A Go → B TS, A TS → B Rust e A TS → B TS
  si connettono tramite R e poi direttamente (hole punching in 39–93 ms dopo il relay,
  con probe); `echo` passa direttamente. Go ↔ Rust invariato, diretto.
- NAT simmetrico: A TS → B Go dopo 3 tentativi resta sul relay (15 s), `echo` continua
  a passare da lì.
- Loopback (Windows e Linux): A e B in TS tramite un relay in TS, poi direttamente tramite
  gli indirizzi di ascolto; A è l'iniziatore Noise, la connessione relay si chiude in modo
  ordinato. `node.nat.punch` su TCP dà `403`; regole per candidati e destinazioni.
- Verificato prima: il simultaneous open con Node 24 sotto Linux funziona se i SYN estranei
  vengono scartati silenziosamente; su loopback e sotto Windows no (subito RST o
  `ECONNREFUSED`). Dalla stessa porta sotto Linux funzionano più connessioni
  contemporaneamente, sotto Windows solo una (`EADDRINUSE`); dopo la chiusura la porta è
  in entrambi subito riutilizzabile.
- Trovato e corretto: una connessione tardiva di B alla porta di ascolto di A, dopo la
  vittoria, restava appesa fino alla scadenza dell'handshake; ora A chiude tali connessioni
  fino alla scadenza (13.4).

Verificato nel codice (fase 4b, passo 4b.6d, 0.78, 2026-12-21), in TS, Go e Rust un
test in più ciascuno e 68 vettori di configurazione (4 nuovi):
- `"nat": {"dialback": false, "punch": false}`: `node.nat.observed` funziona,
  `node.nat.dialback` e `node.nat.punch` danno `404`; l'hole punching stesso non è pronto
  (TS).
- `"nat": false` ora rimuove anche `node.nat.punch`.
- Vettori: voci singole, voce sconosciuta (`nat.<name>` `unknown`), tipo errato
  (`nat.<name>` `type`), lista invece di oggetto (`nat` `type`); la configurazione
  controllata mostra `nat` sempre come oggetto.
- Trovato (aperto, 4b.7): in Go la connessione relay, dopo un hole punching riuscito, si
  chiude solo dopo la scadenza di 5 s (chiusura ordinata secondo 6.6), in TS subito.
- Corretto (2026-12-22): Go ora chiude subito la connessione inoltrata dopo un hole
  punching riuscito, come TS e Rust, non appena non c'è più nulla di aperto. Il ritardo fino
  al tetto di 5 s proveniva dal nodo relay (Go): durante il riordino i suoi handler
  attendevano una lettura che terminava solo con la chiusura forzata. Il riscontro di 4b.6d
  è così risolto.

Verificato nel codice (fase 4b, passo 4b.6c, 0.79, 2026-12-21), in TS, Go e Rust un
test in più ciascuno (helper per candidato) e test estesi per i candidati; ambiente Docker di
4b.6 con IPv6 (PLANUNG J8), 21 scenari verdi:
- IPv4 dietro NAT simmetrico, IPv6 dietro un firewall senza NAT (in ingresso solo
  `ESTABLISHED,RELATED`): A Go → B Rust, A Rust → B Go, A TS → B Go, A Go → B TS e
  A Rust → B TS si connettono tramite R (IPv4) e poi direttamente via IPv6
  (`[2001:db8:2::10]:…`), hole punching in 9–242 ms; `echo` passa direttamente. Se il
  primo SYN di B arriva al firewall di A prima di quello di A, il firewall lo scarta e TCP
  lo ritrasmette dopo 1 s: in tal caso circa 1 s.
- Il firewall scarta tutto il traffico in ingresso via IPv6: A Go → B Rust dopo 3 tentativi
  resta sul relay (15 s), `echo` continua a passare da lì.
- Raggiungibilità: B con H1 e H2 via IPv6 e R via IPv4 segnala in Go, Rust e TS
  `private` (il candidato IPv4 vede solo R e resta non verificato, J5); con la porta 4100
  aperta a mano, B (Rust) segnala `public`, e A chiama B direttamente via IPv6 senza relay.
- Gli 11 scenari di 4b.6 e 4b.6b restano verdi; R, H1 e H2 ora ascoltano su
  entrambe le famiglie con la stessa porta.
- Trovato e corretto: l'ascolto su `::` era dual-stack in tutti e tre i linguaggi (Go anche
  su `0.0.0.0` senza hole punching), una seconda voce con la stessa porta falliva
  (J1); Rust per `::` non conosceva alcun indirizzo IPv6 proprio (J2); la raggiungibilità
  interrogava gli helper sui candidati IPv6 via IPv4 (`403`) e restava `unknown` (J5);
  candidati con porte dell'altra famiglia (J6). Nell'ambiente di test ogni `nattest init`
  depositava un ulteriore token in `held/`; dopo 9 esecuzioni nel container di debug non
  stava più negli 8 posti dell'HELLO e ogni handshake falliva; ora `init` svuota `held/`.
- Trovato (aperto, protocollo): chi chiama e, dopo l'handshake, non invia nulla per 10 s
  viene disconnesso da un accettante in modalità chiusa, anche se il suo HELLO
  nomina token validi: l'accettante può recuperare `$token` solo dopo il primo
  messaggio di trasporto del chiamante (B7) e disconnette dopo la scadenza (8.10).
  Nell'ambiente di test ciò ha colpito B (Go) presso H2 (TS) al primo contatto, circa una
  esecuzione su due, a seconda che la prenotazione sul relay provocasse per caso prima un
  messaggio. I driver ora chiamano `$manifest` dopo `connect`, come un'applicazione che usa
  la connessione. Proposta: chi chiama invia subito dopo l'handshake un messaggio vuoto
  (PAD), se il suo HELLO nomina token ref.

Verificato nel codice (fase 4b, passo 4b.7, 0.80, 2026-12-22), collaudo della fase 4b:
misurazione nell'ambiente Docker di 4b.6 (PLANUNG AM1–AM6), tutti i 21 scenari verdi,
misurato dopo la correzione in Go per la chiusura della connessione relay (R è Go). Conteggio
presso A, il chiamante, nel namespace di A: byte sul cavo con intestazioni IP e TCP, le due
direzioni insieme. A e B hanno già la loro prenotazione presso R; profilo `classic`; una
esecuzione per scenario. «Al relay»: chiamata tramite il relay e un `echo`; «al diretto»:
hole punching e un `echo`, diretto oppure (se fallisce) tramite il relay.

| Scenario | al relay ms | via R | al diretto ms | via R | verso B | resto | diretto |
|---|---|---|---|---|---|---|---|
| eim: A Go → B Rust | 33 | 4324 | 17 | 1688 | 2342 | 148 | sì |
| eim: A Rust → B Go | 145 | 4084 | 12 | 1554 | 2156 | 148 | sì |
| sym: A Go → B Rust | 17 | 3762 | 15013 | 3598 | 900 | 500 | no |
| eim: A TS → B Go | 30 | 3624 | 40 | 3164 | 2156 | 148 | sì |
| eim: A Go → B TS | 68 | 3592 | 55 | 1554 | 1970 | 296 | sì |
| eim: A TS → B Rust | 51 | 3946 | 51 | 3216 | 1970 | 148 | sì |
| eim: A TS → B TS | 65 | 3486 | 93 | 3164 | 1970 | 296 | sì |
| sym: A TS → B Go | 32 | 3454 | 15090 | 9234 | 900 | 1252 | no |
| ip6 fw: A Go → B Rust | 66 | 4566 | 36 | 1606 | 2536 | 292 | sì |
| ip6 fw: A Rust → B Go | 28 | 3876 | 10 | 1554 | 2536 | 292 | sì |
| ip6 fw: A TS → B Go | 38 | 3820 | 234 | 3232 | 2534 | 292 | sì |
| ip6 fw: A Go → B TS | 29 | 3592 | 69 | 1570 | 2616 | 440 | sì |
| ip6 fw: A Rust → B TS | 62 | 4028 | 57 | 1570 | 2616 | 440 | sì |
| ip6 scarta tutto: A Go → B Rust | 34 | 3928 | 15017 | 3464 | 2100 | 916 | no |

- Fino alla connessione tramite il relay: 17–145 ms e 3,5–4,6 kB, tutto via R
  (`node.relay.connect`, handshake Noise con B attraverso il relay, un `echo`).
- Fino alla connessione diretta: hole punching in 10–93 ms, una volta 234 ms (A in TS via
  IPv6). Via R 1,6–1,7 kB (`node.nat.punch`, `node.nat.sync`, chiusura della
  connessione relay), con A in TS 3,2 kB, perché TS chiede prima a R, tramite una
  connessione di probe, l'indirizzo della sua porta X (X1). Direttamente verso B 2,0–2,6 kB
  (handshake, `echo`, chiusura). Resto 148–440 B verso altri indirizzi, presumibilmente
  tentativi verso ulteriori candidati di B non raggiungibili (non verificati singolarmente).
- Nel complesso, dalla chiamata alla connessione diretta: 38–272 ms e 7,4–9,9 kB.
- Se l'hole punching fallisce (NAT simmetrico, firewall IPv6 che scarta tutto): dopo 3
  tentativi 15,0–15,1 s; via R 3,5–3,6 kB, con A in TS 9,2 kB (un nuovo probe di X per
  ogni tentativo); 0,9–2,1 kB di SYN verso B che non arrivano; resto 0,5–1,3 kB.
- I valori variano tra le esecuzioni di qualche decina di ms: un'esecuzione di prova prima
  della correzione in Go ha dato 23–74 ms fino al relay e byte entro circa il 10 % di questa
  tabella.

Verificato nel codice (fase 4c, passo 4c.6b, 0.94, 2026-12-22), in TS, Go e Rust ciascuno
con test propri (`invite-devices.test.ts`, `invite_devices_test.go`,
`rust/tests/invite_devices.rs`) e in modo incrociato, per profilo con tre nodi H, L e B:
- H invita L con `device`: entrambi hanno il root dell'altro con ambito `gaeste` in
  `roots` e l'altro dispositivo in `invites/devices`; `admin.invites.devices` lo mostra.
- H invita B (`mutual`, 1 h): `anywhere` è impostato senza indicazione, B riceve `devices`
  con L e lo scrive in `.from`; B con il token di H chiama anche presso L.
- C riscatta presso H e L; la revoca su L ha effetto immediato anche su H. Segnalazioni da
  peer che non sono dispositivi propri: `403` `not an own device`.
- H fermo: B rinnova presso L e ottiene un token dal root di L con `devices` = H, che
  vale presso L; L ha per questo un record di dati proprio.
- Una revoca su L, mentre H è fermo, attende (`waiting` 1) e parte al contatto
  successivo.
- «H perso» su L: `revoked` 1, `waiting` 0 (B avvisato subito), `roots` vuoto,
  H contrassegnato come perso; B revoca il suo controtoken per H e registra H in `.from`
  come `lost`. Una seconda volta `400` `device already lost`, un non dispositivo `404`
  `unknown device`. H con la propria identità e i propri token non può più segnalare L come
  perso né segnalare più nulla a B.
- Interoperabilità (`interop/devices.ts`): tre nodi reali nelle rotazioni (H, L, B) = (ts,
  go, rust), (go, rust, ts), (rust, ts, go) in entrambi i profili, 48 verifiche.
- Riscontro (PLANUNG IG5): L non conosce il `valid-s` di H e calcola con 90 giorni.
  Riscontro (IG9): in modalità chiusa un contatto non ammetterebbe l'altro dispositivo senza
  token; i dispositivi propri e i nodi invitanti sono perciò ammessi (senza diritti).
  Riscontro (IG13): L conosce solo i propri contatti.

Verificato nel codice (fase 4c, passo 4c.6, 0.86, 2026-12-22), in TS, Go e Rust ciascuno
con test propri (`invite-renew.test.ts`, `invite_renew_test.go`, `rust/tests/invite_renew.rs`)
e in modo incrociato:
- In entrambi i profili con `valid-s` 1 h: appena emesso, `node.invite.renew` dà `403`
  `not due`, anche con `token-ref`; un argomento errato `400` `[? token-ref]`; B non rinnova
  ancora.
- Con il riscatto di A nell'ultimo terzo (restano 15 di 60 minuti) e l'orologio di B avanti
  di 45 minuti, B rinnova da sé tramite la connessione aperta: il vecchio token, insieme a
  `.root` e `.from`, è sparito da `held/`, quello nuovo ha il gruppo `gaeste` e una scadenza
  di un'ora abbondante, il record di dati presso A ha due token. Subito dopo nessun secondo
  tentativo. Tramite una nuova connessione con il nuovo token echo funziona.
- Un token estraneo (altro root, ammesso presso A): `403` `no redemption`.
- `admin.invites.revoke` restituisce 2 voci (token vecchio e nuovo), poi `403` `no
  redemption`.
- Interoperabilità (`interop/invite.ts`), tutte le 9 coppie in entrambi i profili, 180
  verifiche: in aggiunta troppo presto `403` `not due`; con il record di dati di A
  nell'ultimo terzo un nuovo token dello stesso root ID, due token nel record di dati, echo
  con il nuovo token.
- Riscontro (PLANUNG IR2): B può detenere più token di A; perciò `[? token-ref]`.
  Riscontro (IR7): `Code()` di biscuit-go omette il primo blocco; Go legge la scadenza da
  `String()`. Riscontro (IR9): nel profilo `pq` ogni nuovo client senza la chiave statica
  ha bisogno di fino a tre handshake (4.1); il test di interoperabilità superava così i
  10 handshake al secondo (9.2) e imposta presso A `handshakeRate` 100.

Verificato nel codice (fase 4c, passo 4c.5, 0.85, 2026-12-22), in TS, Go e Rust ciascuno
con test propri (`invite-confirm.test.ts`, `invite_confirm_test.go`,
`rust/tests/invite_redeem.rs`) e in modo incrociato:
- Hook della libreria: vede B con lo stesso numero di confronto che B ha nel risultato
  (e che dà `inviteSas(code, A, B)`); dopo il sì, B chiama subito il gruppo. B di nuovo:
  nessuna seconda domanda. Il no dà a B `403` `invite`, l'utilizzo resta.
- API di amministrazione con breve tempo di attesa (0,4 s e rispettivamente 1,5 s): senza
  risposta `403` e nell'audit esattamente `declined <id>`; `admin.invites.pending` mostra il
  riscatto in attesa con peer e numero, `.confirm` con un peer ID estraneo dà `404`
  `no waiting redemption`, con un ID corrotto `400`, con quello corretto lo lascia passare;
  dopo, `pending` è vuoto.
- Controinvito in entrambi i profili: B ha un record di dati con il bit `mutual` e un
  riscatto per A, A ha il token in `held/` con `.root` e con esso chiama, tramite una
  connessione propria, echo presso B (un altro metodo `403`); una nuova accettazione usa lo
  stesso record di dati; senza il bit `back: false`; `back-groups` al di fuori di
  `invite.groups` `400` `back-groups[0]: scope`; se il riscatto fallisce (invito esaurito),
  il nuovo controtoken è revocato e il suo record di dati rimosso.
- `back` presso A: holder errato `400` `back rejected: holder`, root ID errato
  `back rejected: root`, forma errata `back must be [root-id, token-result]`, tutti senza
  utilizzo; corretto `ok` e in `held/`.
- `vectors/schema.json`: `admin.invites.pending`, `.confirm` e `.accept` con `sas` e
  `back` (ora 25 descrizioni).
- Interoperabilità (`interop/invite.ts`), tutte le 9 coppie in entrambi i profili, 162
  verifiche: in aggiunta `back-groups` senza il bit ignorato, `confirm` con `mutual` tramite
  `pending` e `confirm` con lo stesso numero presso A e B, A con il controtoken chiama
  `node.load.get` presso B (`admin.status` `403`), il rifiuto dà a B `403` `invite`, `back`
  con holder errato `400`.
- Riscontro (PLANUNG IC1): un token non porta con sé la propria chiave del root; `back` ha
  bisogno del root ID. Riscontro (IC8): ogni accettazione lascia aperta una connessione; più
  accettazioni possono occupare le 4 connessioni per peer (9.2). Riscontro (IC9): un root con
  ambito non concede mai `admin.*` (8.5), nemmeno con il controtoken.

Verificato nel codice (Fase 4c, passo 4c.4, 0.84, 2026-12-22), in TS, Go e Rust, ciascuno con
test propri (`invite-redeem.test.ts`, `invite_redeem_test.go`,
`rust/tests/invite_redeem.rs`) e in modo incrociato:
- In entrambi i profili: B accetta e, sulla connessione del riscatto, chiama subito il metodo del
  gruppo (ammesso senza `$present`), un altro metodo dà `403`; `held/`
  ha il token e `.root` con l'ID del root; il record di dati non ha più utilizzi e ha un
  riscatto. B di nuovo: lo stesso token, nessun secondo riscatto. Nel profilo `pq` il
  primo contatto riesce senza `static-ek` nell'invito.
- C con il codice esaurito, con uno casuale, con uno scaduto e con uno cancellato:
  ogni volta `403` `invite`. Dopo questi 5 tentativi falliti anche un codice valido
  dallo stesso IP dà `429`. Argomenti errati (15 byte, nessuno, 40 byte) danno `400`.
- Quattro riscatti simultanei di un invito con `uses: 1`: ne riesce esattamente uno, tre
  ricevono `403`.
- Scadenza sospesa: con `admissionS` = 1 e un riscatto che dura 1,5 s, la connessione
  resta aperta ed è poi ammessa. I payload HELLO di entrambi i lati non contengono
  il codice. L'audit log ha esattamente `invite` con `ok <id>`.
- `admin.privacy.export` mostra il riscatto; `admin.invites.revoke` dà 1 voce, la
  connessione aperta riceve poi `403`, il record di dati concluso è cancellato, una seconda
  revoca dà `404`. `admin.privacy.delete` di un altro peer rimuove il suo
  riscatto e segnala `deleted.invites` = 1 e `retained.revocations` = 1.
- Senza `invite` e sul trasporto locale `$invite` dà `404`.
- `admin.tokens.put` con l'ID del root nel profilo `pq`: senza ID del root `token rejected: root`,
  holder estraneo `token rejected: holder`, ID del root danneggiato `not a valid root ID`;
  valido con `.root`, che `.remove` cancella insieme.
- `vectors/manifest.json`: 6 validi (ID 2^20 − 1 e 2^21 invece del precedente 2^20), 21
  non validi (nuovi 2^20 e 2^21 − 1), `invalid_encode` con gli ID 7 e 2^20; tutti e tre
  li rifiutano allo stesso modo. `vectors/schema.json`: `admin.tokens.put` con `root-id`,
  `admin.invites.revoke` e `.accept` (ora 23 descrizioni).
- Interop (`interop/invite.ts`): A come peer in ogni linguaggio, B come nodo in esecuzione in
  ogni linguaggio (TS, Go, `alligator run`), tutte le 9 coppie in entrambi i profili, 90
  verifiche: B accetta tramite `admin.invites.accept`, con il seed di B e il token di `held/`
  echo è consentito e un altro metodo dà `403`, una nuova accettazione dà lo stesso
  riferimento, un altro peer con il codice riceve `403` `invite`.
- Riscontro: Rust lasciava scorrere la scadenza dell'ammissione dopo il riscatto, prima di
  ammettere B; con una scadenza quasi esaurita il nodo avrebbe potuto chiudere nel frattempo.
  Ora, come in TS e Go, prima si ammette, poi si lascia scorrere (8.10).
- Riscontro (PLANUNG IE13): il caso del manifest «ID grandi», finora valido, usava 2^20.

Verificato nel codice (Fase 4c, passo 4c.3, 0.83, 2026-12-22), in TS, Go e Rust contro
gli stessi vettori:
- `vectors/invite.json` ha `records` (2 record di dati, uno con tutti i campi e due
  riscatti) e `invalid_records` (13: lunghezza errata, `code-hash` di 31 byte, nessun
  gruppo o 5 gruppi, nomi di gruppo non validi, numero negativo, tipi errati, riscatto con 4
  elementi o con ID di peer non valido, token con 3 elementi, non deterministico).
- `vectors/config.json` ha 7 casi in più (ora 81): `invite` con e senza `confirm`,
  `null`, tutti gli errori in un solo oggetto, senza `groups`, 17 gruppi, non un oggetto.
- `vectors/schema.json`: descrizioni di `admin.invites.ls`, `.create`, `.remove` e
  `.root` (ora 21); `vectors/audit.json`: una voce `invite`.
- Token del root degli inviti in entrambi i profili: verifica preliminare, holder, gruppi,
  scadenza e controllo `node` nel testo del blocco authority, senza `node` con `anywhere`,
  sigillo nel profilo `pq`; holder non valido, nessun gruppo, nome non valido e scadenza
  troppo lunga sono rifiutati. Voce di revoca del root degli inviti valida secondo 8.8 (nel
  profilo `pq` con entrambe le firme).
- API di amministrazione in tutti e tre i linguaggi attraverso la rete: `admin.invites.root`,
  `root.seed` con 64 caratteri esadecimali, root degli inviti non presente in `admin.roots.ls`;
  dieci ingressi non validi di `.create` danno `400`; l'invito ha ID di peer, flag, un
  indirizzo e un `id` corrispondente, il record di dati contiene il `code-hash`, ma non il
  codice; `device` imposta `mutual` e `net`; `.ls` senza codice; dopo il riavvio gli stessi
  inviti e lo stesso root; `.remove` con `404` e `400`; un token del root degli inviti consente
  il gruppo nell'ambito, non quello al di fuori, e con un `node` estraneo nulla; dopo
  `admin.revocations.put` con la sua revoca `403`. Senza `invite`: `.create` e
  `.root` `400`, `.ls` vuoto, nessuna cartella `invites/`.

Verificato nel codice (Fase 4c, passo 4c.2, 0.82, 2026-12-22), in TS, Go e Rust contro
gli stessi vettori:
- `vectors/authorizer.json` ha 2 sequenze in più (ora 11 con 102 passi), con un
  root con ambito `["chat"]` e gli stessi token presso un root senza ambito: gruppo
  nell'ambito consentito (`group_right` e `group_prefix`), gruppo al di fuori `403`, `right` e
  `right_prefix("")` di un root con ambito non consentono nulla, un gruppo dell'ambito
  che `access.datalog` mappa su `admin.status` resta `403`, così come
  `admin.roots.add`; `check if node(…)` con ID di peer estraneo `403`. Senza ambito gli
  stessi token consentono tutto tranne il `node` estraneo.
- `vectors/config.json` ha 6 casi in più (ora 74): root con ambito, 16 gruppi, 17
  gruppi, tutti gli errori in un solo oggetto, doppio e `classic` nel profilo `pq` con
  ambito, `roots` che non è un array.
- `vectors/schema.json`: nuove descrizioni di `admin.roots.ls` e `.add`.
- API di amministrazione in tutti e tre i linguaggi attraverso la rete: `admin.roots.add` con
  `groups` (vuoto, doppio, non valido `400`), senza `groups` l'ambito resta, `admin.roots.ls`
  con oggetto, un nuovo ambito ha effetto immediato, dopo il riavvio continua a valere, dopo
  `.remove` il token non vale più. `alligator node roots add … --group g` e `ls`
  nel test del comando.

Verificato nel codice (Fase 4c, passo 4c.1, 0.81, 2026-12-22), in TS, Go e Rust contro
`vectors/invite.json` (da Go): 8 inviti validi (entrambi i profili, solo ID di peer, IPv4,
relay, proprio dispositivo con `net`, bit di flag sconosciuti) sono generati e
letti identici al byte, con `code-hash` e `id`; 2 leggibili ma troppo lunghi (16 indirizzi,
`net` di 200 byte) sono rifiutati in generazione; 3 casi di scelta degli indirizzi; 7 alias
(maiuscole e minuscole, spazi esterni, link con `alligator://`, con schema proprio e
`https://…#`); 34 non validi (tra l'altro spazi interni, `static-ek`, codice di 15 e 17 byte,
non deterministico, ticket `alg1`, più grande di 1 KB, `net` vuoto e di 257 byte, scadenza e
flag 2^53, link `https` con l'invito nel percorso o nella query); 4 numeri di confronto.
In Rust ogni invito generato, scritto in maiuscolo, sta in un codice QR di versione 10
(correzione d'errore M); il più lungo (`pq` con relay) ha 291 caratteri.

Verificato nel codice (Fase 4b, passo 4b.5, 0.75, 2026-12-21), in Go e Rust 2 test in più
ciascuno, in TS una verifica:
- A e B si conoscono solo tramite un relay; dopo `HolePunch`/`node_hole_punch` A ha una
  connessione TCP diretta con B (ID di peer corretto, `echo` funziona), che sopravvive a quella
  tramite il relay.
- `node.nat.punch` su TCP dà `403`; candidati con loopback solo se si ascolta su
  loopback; multicast, link-local e porta 0 vengono scartati; `dns`, lista vuota e 9 voci
  sono errati. In TS `node.nat.punch` dà `404`.
- Trovato: sotto Windows un socket può condividere la porta di un listener solo se anche
  il listener ha `SO_REUSEADDR` (altrimenti `WSAEACCES`); perciò il nodo, con
  `"nat"`, lo imposta anche lì.

Verificato nel codice (Fase 4b, passo 4b.4, 0.74, 2026-12-21), in TS, Go e Rust 2 test in più
ciascuno:
- Un nodo con `"relay": {"use": [...]}` e un token in `held/` mantiene una
  prenotazione; un chiamante contatta solo l'indirizzo del relay (con un proprio token per il
  relay) e chiama `echo`; `admin.status` mostra il relay come prenotato e il suo indirizzo
  nel record; `admin.peers` mostra la connessione accettata con indirizzo `relay` e la
  propria verso il relay come `out`.
- Scomposizione degli indirizzi relay; senza `tcp` non contattabili.
- `relay.use` nei vettori di `config.json` (valido, doppio, forma errata, troppi,
  non una lista). Trovato: in JS `saveHeld` non creava la cartella `held/` (Rust e Go
  già sì); allineato.

Verificato nel codice (Fase 4b, passo 4b.3, 0.73, 2026-12-21), in TS, Go e Rust 2 test ciascuno:
- Una destinazione senza indirizzo proprio mantiene una prenotazione presso il relay; un
  chiamante instaura tramite `node.relay.connect` una connessione interna con un proprio
  handshake e chiama `echo` con 40 KB (più item); la connessione interna non ha IP; la chiusura
  ordinata passa attraverso il relay.
- Senza prenotazione `503`, verso sé stesso `400`, conn-id estraneo `404`, senza diritto `403`;
  una seconda prenotazione termina normalmente la prima; senza `"serve": true` `404`.
- `relay` nei vettori di `config.json` (attivo, tipo errato, chiave sconosciuta).

Verificato nel codice (Fase 4b, passo 4b.2, 0.72, 2026-12-21), in TS, Go e Rust 3 test in più
ciascuno:
- Tre aiutanti verificano due candidati: l'uno (lì è in ascolto la propria identità) è
  raggiungibile, l'altro (porta libera) no → `public`; solo una porta libera →
  `private`; lo stesso indirizzo di nuovo subito dopo → `429` presso tutti, quindi `unknown`;
  solo 2 aiutanti → `unknown` senza verifica. Lo stesso ID di peer conta come un solo aiutante
  (Go, TS).
- Il loopback non è un candidato; candidati e nuovo record secondo E2 ed E4 con indirizzi
  fissi; `admin.status` mostra `reach` e `addresses`.

Verificato nel codice (Fase 4b, passo 4b.1, 0.71, 2026-12-21), in TS, Go e Rust 3 test ciascuno:
- Un peer ammesso senza diritto per alcun metodo applicativo chiama `node.nat.observed`
  e riceve `/ip4/127.0.0.1/tcp/<Port>`; con argomento `400`.
- `node.nat.dialback`: senza argomento e con `/dns/…` `400`, con IP estraneo `403`;
  verso un nodo con l'identità del chiamante `true`, subito dopo `429`; un
  altro chiamante verso lo stesso indirizzo (lì è in ascolto un'altra identità) `false`.
- `"nat": false` rimuove entrambi i metodi (`404`); IPv4 in IPv6 diventa `ip4`.
- `nat` nei vettori di `config.json` (attivo, disattivo, tipo errato).

Verificato nel codice (vitalità, 0.70, 2026-12-21), in TS, Go e Rust 8 test ciascuno:
- `$ping` risponde `null`, con argomenti `400`.
- Il peer scompare a chiamata aperta (proxy TCP che inghiotte tutto senza
  chiudere): la chiamata termina dopo `pingAfter + pingTimeout` con `502`, la connessione
  è chiusa. Senza ping la stessa chiamata resta bloccata (controprova in Rust).
- Peer vivo con una chiamata che resta ferma per 600 ms: i ping partono, ricevono
  risposta, la connessione resta. Connessione inattiva: nessun messaggio.
- L'handler si blocca: `504` dopo la durata massima, handler annullato, posto di nuovo libero;
  `timeoutS` da `$describe` prevale sul valore predefinito.
- Il lettore non concede credit: un flusso senza `timeoutS` sopravvive a 1,5 s di pausa con un
  valore predefinito breve; con `timeoutS: 1` termina con `504`.
- Keepalive attivato (Rust lo rilegge dal socket); `limits.handlerTimeoutS` nei
  vettori di `config.json`.

Verificato nel codice (chiusura ordinata, 0.69, 2026-12-21):
- In TS, Go e Rust: un `NOTIFY` subito prima della chiusura ordinata arriva, su TCP e
  sul trasporto locale (named pipe); con la chiusura brusca lo stesso test fallisce.
  Sul pipe la chiusura dura meno di un secondo (non fino alla scadenza).
- `alligator node call` con notify senza il passaggio per `$describe`.

Verificato nel codice (flussi in `node call`, 0.68, 2026-12-21):
- `alligator node call` contro due nodi in esecuzione (engine Node con modulo di tutti i tipi):
  source come righe e byte in un file, sink dallo standard input e da un
  file a blocchi, duplex con risposte e risultato, notify arriva; combinazioni
  errate di `--in`/`--out`, file mancante; lo stesso distribuito con `--balance`.

Verificato nel codice (ambito per root, 0.96, 2026-12-22):
- Configurazione: `vectors/config.json` con 85 casi (11 nuovi per `roots` con ambito: testo,
  oggetto senza `scope`, entrambe le liste, solo `groups`, liste vuote, `""` come prefisso con
  avvertimento, ID doppio in entrambe le forme, chiave sconosciuta, nome errato, 33 prefissi,
  non un oggetto), forma verificata identica in TS, Go e Rust.
- Authorizer: vettori da `js/examples/authorizer-vectors.ts --scopes`: metodo dentro e
  fuori dall'ambito, `right_prefix("")` solo nell'ambito, gruppo dentro e fuori,
  un fact proprio nel token senza effetto, liste vuote ammesse, ma `403`,
  `admin.roots.add` vietato nonostante `right(…)`, `adminRemote` e prefisso, la rimozione
  dell'ambito ha effetto immediato; stessi risultati in tutti e tre i linguaggi.
- API di amministrazione in TS, Go e Rust attraverso la rete: aggiunta di un root con ambito,
  `admin.roots.info`, chiamata al di fuori `403`, un root con ambito non raggiunge
  `admin.roots.scope`, rimozione dell'ambito, `add` su un root esistente non cambia nulla,
  `404`, `400` (nome errato, chiave sconosciuta), `node.json` scritto secondo BR1 ed efficace
  dopo il riavvio.
- Comando: `node roots ls/add/scope` e `node check` (avvertimento per `""`, l'avviso conta solo
  i root senza ambito) contro un nodo vero (`cli/tests/cli.rs`). App: parte Rust contro
  un nodo vero (`roots.info`, `roots.scope`), test UI per colonna, modifica e
  avviso; l'app in esecuzione non è stata verificata a mano.
- Interop: server in TS, Go e Rust con un root partner con ambito come unico root,
  esempio di 8.9 da ogni client: con tutti i prefissi e il gruppo consentito, senza
  `echo` fallisce `echo`, senza il gruppo fallisce `kontakte.put`, identico in tutte le nove
  coppie (`interop/run.ts`); chiamata distribuita `zone:ch` in tutti e tre i linguaggi: un
  root estraneo con ambito `zone:us` non conferma alcun `zone:ch`, con `zone:ch` sì
  (`interop/balance.ts`).
- Unificato con i root con ambito di 4c.2 (PLANUNG ZB1, 2026-12-22):
  `vectors/config.json` con 122 configurazioni (la forma `{"id", "groups"}` è un
  errore), `vectors/authorizer.json` con le sequenze di `--groups`, `--scopes` e
  `--extend-scope` (un token con `allowed_group($g) <- group($g)` non raggiunge né `status`
  né `admin.status`); API di amministrazione «root con soli diritti di gruppo» in TS, Go e
  Rust (`{"prefixes": [], "groups": G}`: i diritti di gruppo valgono, i diritti diretti e
  `admin.*` no, `admin.roots.add` senza ambito lo lascia in essere); root degli inviti e
  dispositivi propri con questo ambito (test dei dispositivi in tutti e tre i linguaggi,
  `interop/invite.ts`, `interop/devices.ts`).

Verificato nel codice (Fase 4e, passo 4e.6 gruppi e zone, 0.95, 2026-12-22):
- Selezione: `vectors/balance.json` con 24 casi di selezione e 35 di lettura per `groups`
  (forma semplice e forma AND, valore predefinito, motivo `groups`), identici in TS, Go e Rust.
- Prova: `tokenGroups` e `peerGroups` con cache, vettori da
  `js/examples/authorizer-vectors.ts --groups` (scaduto, ristretto, solo nel
  blocco di attenuation, root estraneo, `trustGroupsFrom`, revoca).
- Contro nodi veri in tutti e tre i linguaggi: `must` `zone:ch` sceglie solo fornitori con un
  token adeguato di un proprio root, neppure dopo `429` o una pausa; il valore predefinito non
  è aggirabile; `$describe` senza token, root estraneo o autofirmato, connessione senza
  `access` → non scelti; token efficace su una connessione aperta dopo `admin.tokens.put`,
  `admin.status.groups`; vettori di configurazione per `trustGroupsFrom`.
- Comando: `--group`, `--root`, `--trust-groups-from`, colonna `groups`, avvisi
  (`cli/tests/cli.rs`); interop `interop/balance.ts` «Zones (4e.6)»: i chiamanti in TS, Go e
  Rust ricevono risposte solo dai fornitori `zone:ch`.
- App: parte Rust contro due nodi veri (candidati con zone, una chiamata distribuita con
  `zone:ch` raggiunge solo quello adeguato, senza root `503`), test UI per campi e
  visualizzazione. L'interfaccia nell'app in esecuzione non è stata verificata a mano.
- Riscontri: un responder non presentava i propri token in HELLO_R (ora 8.7); la prima
  chiamata distribuita arrivava prima dei token del lato remoto (il distributore ora li
  attende).

Verificato nel codice (Fase 4e, passo 4e.5 app, 0.67, 2026-12-21):
- Parte Rust dell'app contro due nodi con `"load": true`: graduatoria con carico e handle,
  un fabbisogno che nessuno soddisfa (entrambi `must`), JSON errato, a rotazione con il
  nodo che risponde, `503` senza un fornitore adeguato. `onChoose` nei test delle tre
  librerie.
- Interfaccia: utilizzo, livelli, collo di bottiglia e fabbisogno testati come funzioni pure;
  nell'app reale due nodi connessi, candidati con barre, chiamata distribuita, nodo
  escluso in base al fabbisogno, utilizzo sulle schede dei nodi.

Verificato nel codice (Fase 4e, passo 4e.4 comando e interop, 0.66, 2026-12-21):
- `interop/balance.ts` (anche alla fine di `interop/run.ts`): un chiamante ciascuno in TS, Go e
  Rust distribuisce 9 chiamate a rotazione su fornitori in tutti e tre i linguaggi (con
  `node.load.watch`), uno che risponde con `429` e uno senza indirizzo raggiungibile.
  Tutti e tre emettono la stessa riga: 9 risposte di ts, go e rust, il fornitore
  sovraccarico `avoid`, quello guasto `paused`.
- `alligator node call --balance` contro due nodi in esecuzione (engine Node con modulo):
  a rotazione in alternanza, con `--mode key` sempre lo stesso nodo, `--candidates` con carico
  (`open/64`), `--mode` errato con messaggio, un nodo fermato viene segnalato ed
  escluso.

Verificato nel codice (Fase 4e, passo 4e.3 chiamate distribuite, 0.65, 2026-12-21):
- `balancedCall`, `balancedSource`, `balancedSink`, `balancedDuplex` e `balancedNotify`
  in TS, Go e Rust contro nodi veri: a rotazione si raggiunge ogni fornitore; il carico
  arriva da `node.load.watch` (con `hw`), un nodo senza `"load": true` resta senza carico; un
  `must` impossibile da soddisfare e un metodo sconosciuto danno `503`; la stessa chiave finisce
  presso lo stesso fornitore. `429` prosegue presso l'altro fornitore, il primo viene evitato
  per 5 s; `500` non viene ripetuto senza `idempotent`, dopo 3 errori il
  fornitore va in pausa, con `idempotent` si prosegue altrove. `only` con una lista sceglie solo
  questi e instaura la connessione una sola volta. Un flusso che termina con `429` prima del
  primo item prosegue presso l'altro fornitore.

Verificato nel codice (Fase 4e, passo 4e.2 rapporti di carico, 0.64, 2026-12-21):
- `node.load.get` e `node.load.watch` in TS, Go e Rust con `alligator run` o `runNode`, solo
  con `"load": true`: `max` da `limits.inboundCalls`, `hw` da `node.json`, `net` a
  passi del 10 % di `hw.net.up`, nessun valore GPU; i soli diritti per `admin.*` danno
  `403`, un diritto proprio per `node.load.get` basta per esso, ma non per `node.load.watch`;
  un secondo `node.load.watch` sulla stessa connessione `429`; senza `load` `404`. Misura della
  banda con orologio fissato (700 KB/s liberi dopo 300 KB in 1 s a 1000 KB/s) e la
  regola «sensibilmente» identica in tutti e tre i linguaggi. CPU e RAM misurate sotto Windows
  e Linux, altrimenti omesse. I metodi propri che iniziano con `admin.` o `node.` sono
  rifiutati all'avvio.
- `node.json` con `load` e `hw`: 8 nuovi casi in `vectors/config.json`; `load` senza
  `ram` e `net` in `vectors/balance.json`.

Verificato nel codice (Fase 4e, passo 4e.1 selezione, 0.63, 2026-12-21):
- Selezione come funzioni pure in TS, Go e Rust (`balance.ts`, `balance.go`,
  `balance.rs`), identiche secondo `vectors/balance.json`: 15 casi di selezione (filtro secondo
  `must`, livelli, `cost`, estrazione con numeri casuali fissi, fissa per chiave, a rotazione,
  GPU senza dotazione, rapporto obsoleto, durata misurata, chiavi di versioni
  successive), 19 casi di lettura (`load` senza `cpu`, punti che non sono una potenza di due per
  25, forma della 0.8, campi sconosciuti), 5 sequenze per i guasti (pausa, chiamata di prova,
  `429`), 36 risposte sulla ripetizione e la media mobile.

Verificato nel codice (passo 5.7, addendum 0.62, 2026-12-21):
- `union` e `media` identici in TS, Go e Rust; `vectors/schema.json` con 6 nuovi
  casi e 10 nuovi schemi (una forma corrisponde, nessuna forma corrisponde, union in una tupla,
  union con `enum`, `media` su `bytes`, su `str`, tipo di media errato, lista vuota, union
  senza forme).
- App: moduli costruiti ricorsivamente dallo schema (voci, campi opzionali, forma di una union,
  byte da file solo nei formati di `media`, verifica sui primi byte, anche
  per i file come flusso tramite `file_head` nella parte Rust); segreti mascherati,
  impostazione «Nascondi ID» (IDs verdecken). Dimostrato con un nodo in TS con metodi di
  esempio: profilo con campi opzionali, ZIP verso un metodo per immagini respinto, 200 KB
  caricati come PNG a blocchi.
- App: area centrale per ogni area di lavoro (rete: nodo scelto con riquadri e andamento in
  tempo reale, sotto il metodo scelto; esercizio: `node.json`; firma: emissione di un token;
  accesso: stato), simboli nella barra delle aree di lavoro; panoramica con una scheda per
  nodo (connessioni, chiamate aperte da `admin.peers`, tempo di esecuzione, profilo, curva in
  tempo reale), ultimi eventi da `admin.log`, token in scadenza a breve, root sbloccati con
  conto alla rovescia e l'ultima riga di output dei nodi avviati.

Verificato nel codice (Fase 5, passo 5.7 interfaccia, 0.61, 2026-12-21):
- App: panoramica come pagina iniziale (indicatori, avvertimenti, nodi con curva in tempo reale,
  grafo della rete), barra di stato, tavolozza dei comandi (Ctrl+K), cronologia dei messaggi,
  procedura guidata «Prima rete» (Erstes Netz), moduli da `$describe`, file tramite flussi (11),
  pannello «Emessi» (Ausgestellt) (linea temporale, matrice dei diritti), simboli dei peer e
  soprannomi, filtro per tipo nel log.
- Parte Rust dell'app, test `files_over_streams`: 100 000 byte come tipo 1 in quattro blocchi
  (risultato 100 000), lo stesso file come tipo 3 andata e ritorno in un file (identico), item
  invece di un file, tipo 2 con 5 500 byte in un file, file di ingresso mancante come errore
  senza chiamata; salvataggio e caricamento di byte, oltre 60 KB `fileTooBig`.
- Collaudo dell'app esteso: caricamento e scaricamento di un file tramite un nodo in TS,
  panoramica (un punto per nodo, connessioni, barra di stato) e il token revocato nella
  linea temporale, per ciascun profilo.

Verificato nel codice (Fase 5, passo 5.6 collaudo, 0.60, 2026-12-21):
- Collaudo nell'app reale (`npm run acceptance` in `ui/`: l'app con porta DevTools su
  127.0.0.1, clic e immissioni come una persona), per ciascun profilo `pq` e `classic` in una
  cartella nuova, 50 passi, superato: file del root creato; tre nodi (TS con un modulo
  proprio, Go, Rust) creati nell'app, `"mdns": false` impostato nell'editor, avviati e
  connessi localmente; root letti e `limits.admissionS` modificato; ticket creati; emesso un
  token per l'app (`admin.` e `hello`). Attraverso la rete, senza token, dopo circa
  10 s «non ammesso» (nicht zugelassen), con token `admin.status` e `hello` consentiti,
  `admin.roots.ls` `403` (protezione dalla presa di controllo, 11.1). Token revocato nell'app,
  la revoca consegnata localmente a ogni nodo; dopo di che, sulle connessioni aperte, ogni
  chiamata `403` (8.10). Chiamate attraverso la rete circa 110 ms.
- Riscontri (PLANUNG 62): proprio ID di peer non visibile (AP1), «502» invece di «non
  ammesso» (nicht zugelassen) (AP2, ora 11), nessuna conferma dopo la connessione (AP3), 403
  come messaggio di errore invece che nel pannello (AP4), i messaggi coprivano i pulsanti
  (AP5), percorso memorizzato di un `node.json` cancellato (AP7); tutti risolti nell'app, AP5
  solo attenuato. Inoltre, su richiesta, ID, passphrase e token con occhio e copia (AP8).

Verificato nel codice (Fase 5, passo 5.5, 0.59, 2026-12-21):
- Installer: NSIS tramite il bundler di Tauri (`npm run bundle` in `ui/`), per l'utente
  corrente senza diritti di amministratore, tedesco e inglese, con `alligator` accanto all'app;
  circa 7 MB. Installato in modo silenzioso (`/S`), l'app installata avviata, disinstallata in
  modo pulito (non restano cartella, voce sotto «App», valore di avvio automatico né menu
  Start).
- Aggiornamento eseguito davvero: 0.1.1 firmata con un root di release nel profilo `pq`
  (`alligator release sign`, 3,7 KB), nella 0.1.0 installata impostati indirizzo e
  ancora di fiducia, «Cerca aggiornamenti» (Nach Updates suchen) ha trovato 0.1.1 con testo e
  dimensione; «Installa e riavvia» (Installieren und neu starten) ha scaricato, verificato
  dimensione e SHA-256, avviato l'installer con `/P /UPDATE /R` – dopodiché girava la 0.1.1 con
  le stesse impostazioni e non trovava una versione più recente.
- Respinti nel test: root errato, chiave pq mancante o errata, un byte
  alterato, una revoca come aggiornamento e un aggiornamento come revoca, versione non maggiore,
  `1.2` e zeri iniziali, destinazione mancante, dimensione errata, hash errato a parità di
  dimensione.
- Avvio automatico: l'interruttore imposta e rimuove il valore sotto `…\CurrentVersion\Run`;
  avviata con `--autostart`, la finestra resta nascosta e il nodo con «Avvia con l'app» (Mit der
  App starten) è in esecuzione.
- Job object: `alligator run` con l'engine Node.js terminato bruscamente – l'engine termina
  insieme (prima continuava a girare; il test falliva senza job object).
- Test: Rust 188, clippy senza riscontri; servizi dell'app 25; interop admin 63 verifiche e
  collaudo 3b 81.

Verificato nel codice (Fase 5, passo 5.4, 0.58, 2026-12-21):
- Nodi dall'app: Rust nel processo dell'app (`run_node`), Node.js e Go come
  processi figli senza finestra di console con la stessa riga di avvio di `alligator run` (11);
  stati in avvio, in esecuzione, fermato, terminato (con exit code) ed errore; stdout e stderr
  dell'engine come output (al massimo 1000 righe per nodo). Nuovi elementi condivisi nella
  libreria: `engine.rs` (lettura della riga di avvio, ricerca di `@alligator/core`),
  `node_init_json` e `node_config_schema`; anche `alligator run` e `alligator node init` li usano.
- Verificato nell'app: nuovo nodo (`node.seed`, `node.json`, `access.datalog`) su
  127.0.0.1 con porta 0; `"mdns": "nein"` sottolineato nell'editor (schema) e segnalato dalla
  verifica, salvataggio respinto; salvato dopo la correzione; avviato con Rust,
  connesso sul trasporto locale (17 metodi), fermato; Node.js senza un
  `@alligator/core` raggiungibile respinto con un messaggio chiaro, avviato con il programma
  indicato. La chiusura della finestra con un nodo in esecuzione la nasconde soltanto; il nodo
  ha continuato a girare.
- Nel test della parte Rust tutti e tre gli engine contro nodi veri, oltre a un processo figlio
  che termina con codice 4, un engine che termina senza riga di avvio con codice 3 e tutti i
  codici di errore degli ingressi.
- Aperto: sotto Windows i processi figli non sono legati a un job object; se l'app va in crash,
  continuano a girare (passo 5.5, lì risolto).
- Test: Rust 180, clippy senza riscontri; servizi dell'app 25; interop admin 63 verifiche e collaudo 3b 81.

Verificato nel codice (Fase 5, passo 5.3, 0.57, 2026-12-21):
- Firma nell'app: creazione e sblocco del file del root, emissione, verifica
  (Datalog nell'editor, sigillo ML-DSA), restrizione e revoca di token, ticket da `node.json`
  con codice QR come SVG. Tutto nella parte Rust dell'app con le stesse funzioni di libreria di
  `alligator root|token|ticket` e gli stessi file (`.root`, `.root.id`,
  `.root.revocations`, `revocation-<seq>.rev`); nuovi elementi condivisi nella libreria:
  `revoke_logged`, `qr_svg`, `multiaddr_unspecified`.
- La passphrase va una sola volta alla parte Rust e nel modulo viene subito svuotata; un
  root sbloccato si blocca dopo 15 minuti senza utilizzo e dopo un riavvio dell'app non c'è
  più. Argon2id e ML-DSA girano fuori dal thread dell'interfaccia.
- Contro un nodo vero: passphrase errata respinta, token emesso per il nodo
  e consegnato a esso (`node tokens ls` lo mostra), verificato (sigillo valido),
  revocato, revoca consegnata al nodo (si trova poi in `revocations/`); ticket con
  e senza la chiave ML-KEM statica (QR versione 6 e rispettivamente 31 con l'avviso «grande»
  (groß)).
- Monaco solo con editor e JSON (un chunk di circa 3,5 MB, caricato solo all'apertura);
  Datalog con evidenziazione della sintassi propria; anche gli argomenti nel pannello dei metodi
  nell'editor.
- Riscontro 1: un root pq che un nodo conosceva solo tramite ID del root diventava verificabile
  con `admin.roots.add` con `root-pq-key` solo dopo un riavvio; fino ad allora le revoche
  venivano respinte con `root`. Corretto in Rust, Go e TS (11.4), con test.
- Riscontro 2: `ticket create` riprendeva `/ip4/127.0.0.1/tcp/0` da `listen`; la porta 0 vale
  ora, come `0.0.0.0`, come inutilizzabile (11).
- L'app ora si avvia in modalità chiara; quella scura resta selezionabile, una scelta salvata
  vale.
- Test: Rust 179, clippy senza riscontri; Go e TS 165 verdi; servizi dell'app 23; interop admin
  63 verifiche e collaudo 3b 81.

Verificato nel codice (Fase 5, passo 5.2, 0.56, 2026-12-21):
- Viste in tempo reale dell'app: `admin.peers` e `admin.log` con `live` come flussi. La parte
  Rust legge ogni flusso in un task proprio e invia gli eventi `{"item"}`,
  `{"end"}` o `{"error"}` come testo JSON su un canale Tauri; la chiusura della vista
  annulla il flusso (ERROR 499 al nodo), la disconnessione termina tutti i flussi della
  connessione.
- Contro un nodo vero: una seconda connessione di `alligator node peers --live`
  è comparsa nella vista Peers ed è scomparsa al suo termine; un token di un root estraneo
  attraverso la rete è comparso subito nel log (`token … root`, `rejected … admission`).
- Area di lavoro «Accesso» (Zugang) con root, gruppi, token, revoche, configurazione e
  protezione dei dati. ID dei root, token, file di revoca e ID dei peer li legge la parte Rust
  (comando `admin`), l'interfaccia inoltra solo testi e percorsi. Root e gruppo impostati
  tramite l'app vengono mostrati subito da `alligator node roots|groups ls`.
- Nel pannello dei metodi si possono avviare e fermare i flussi source (kind 2).
- Test: app Rust 4 (flussi live/fine/errore/annullamento, tutte le azioni di amministrazione),
  servizi dell'app 20 senza browser.

Verificato nel codice (Fase 5, passo 5.1, 0.55, 2026-12-21):
- App desktop `alligator-ui` (Tauri 2, React 19, Fluent UI v9) in `ui/`: shell, servizi ed
  estensioni in una shell con dock; tema verde,
  modalità scura predefinita, commutabile in chiara; testi in tedesco e inglese.
- Contro un nodo Rust vero sul trasporto locale: connessione, `admin.status`,
  17 metodi da `$describe` con tipo e schema, chiamata con argomenti JSON;
  l'ordine delle chiavi si conserva perché i comandi Tauri restituiscono testo JSON. Chiavi
  e seed restano nella parte Rust (identità propria `identity.seed` nella cartella dati
  dell'app).
- Nuovo modulo di libreria `admin_client` (destinazione, connessione con ripetizione,
  JSON ⇄ CBOR, `describe_methods`), usato da `alligator node …` e dall'app; `alligator ui`.
- Test: Rust 175 (di cui `admin_client` 3, app 3, comando 12 e 12), clippy senza riscontri;
  Go e TS 165 verdi; servizi dell'app 14 test senza browser (`node --test`).
- Riscontro: Tauri aggiunge un nonce a `style-src`, allora `'unsafe-inline'` non vale più e
  mancano gli stili di Fluent; perciò `dangerousDisableAssetCspModification: ["style-src"]`
  (gli script restano con nonce o `'self'`).

Verificato nel codice (cartelle riorganizzate, 0.54, 2026-12-21):
- Senza `core/`: `spec/`, `js/`, `go/`, `rust/`, `cli/`, `interop/`, `examples/`, tutto con
  `git mv`; workspace Rust nella cartella radice (libreria e comando come crate propri).
- Dopo la ristrutturazione: Rust 168 (libreria e `cli/`), clippy senza riscontri; Go (gofmt,
  vet, test) e TS 165 verdi; interop completo verde (18 combinazioni, collaudi 3 e 3b,
  `$lookup`, pkarr 24, mDNS 24, admin 63 verifiche).

Verificato nel codice (`alligator` in Rust, 2026-12-21):
- Il programma `alligator` è in Rust (`rust/src/bin/alligator/`) e sostituisce la
  versione TS; testi (tedesco e inglese), opzioni e formati dei file sono identici.
  Controprove: TS decifra i file del root di Rust e viceversa (stesso ID del root),
  legge token, sigilli e restrizioni di Rust, verifica le revoche di Rust e aggiunge
  alla loro lista; i testi Datalog di diritti e restrizioni sono identici carattere per
  carattere (`vectors/rootfile.json`). Il codice QR è identico modulo per modulo a quello di
  TS, anche maschera e output del terminale (`vectors/qr.json`, 10 casi fino alla versione 40).
- `alligator run --engine rust|node|go`: Rust nel processo (`run_node`), Node.js con
  moduli TS tramite `@alligator/core/bin/node`, Go tramite `alligator-node` (`RunNode`);
  tutti e tre testati con `node status`, `node methods`, `node call` (errore di schema → 400).
- Test: Rust 168 (di cui comando 11 e 12 test unitari), Go (con `RunNode`), TS 165;
  tra linguaggi `interop/admin.ts`: `alligator node …` contro nodi in TS, Go e
  Rust (63 verifiche, 14 righe identiche) e collaudo 3b (81 verifiche, 37 righe identiche);
  interop completo verde.
- Riscontri: `parse_date_ms` accettava fusi come `+1:00` (corretto); gli oggetti JSON
  nell'output mantengono il loro ordine come in TS (`node methods --schema`, `config get`);
  senza `"mdns": false` una configurazione di `node init` avvia mDNS in multicast
  (impostazione predefinita secondo 11.4), perciò i test lo disattivano.

Verificato nel codice (comando `alligator`, 2026-12-21):
- `alligator-admin` si chiama ora `alligator` (pacchetto e programma), con il nuovo comando
  `alligator run [node.json] [--module datei.ts]…`: nodo da `node.json` tramite `runNode`
  (TS) con API di amministrazione su tutti gli indirizzi `listen`, trasporto locale, mDNS e
  pkarr come configurati, più i metodi dei moduli. Output: ID di peer, indirizzi, percorso
  locale, ricerca; gli errori negli handler vanno su stderr; Ctrl+C o SIGTERM chiude
  connessioni e listener.
- Testato nel processo (modulo con schema, `node status|methods|call` contro il nodo,
  argomento errato → 400, modulo senza `methods` → errore) e come programma a sé.
- Riscontro: `runNode.close()` doveva chiudere da sé le connessioni aperte; altrimenti
  `server.close()` le attende.

Verificato nel codice (verifica degli output, 2026-12-21):
- Vettori comuni `vectors/output.json` (13 casi: risultato errato, campo nel risultato,
  campo sconosciuto, `null` invece di un numero, `enum`, primo item e item successivo, percorso
  nell'item, item corretti e risultato errato, `sink`, senza schemi) in tutti e tre i
  linguaggi, ciascuno su una connessione vera: verifica il chiamato (il chiamante senza
  `validate` vede gli item prima dell'errore e poi `ERROR 500` senza testo, l'hook il punto) e
  verifica il chiamante (chiamato senza verifica, stesso numero di item, messaggio locale).
- API: TS `checkOutput: false` nella configurazione, `{ validate: true }` in `call`,
  `source`, `sink`, `duplex`, errori con codice `schema`; Go `RPCConfig.SkipOutputCheck`,
  `WithValidate(ctx)`, errore `*SchemaError`; Rust `RpcConfig.check_output`,
  `CallOptions { validate }` con `call_with`, `source_with`, `sink_with`, `duplex_with`,
  errore `CallError` con il codice solo locale `CODE_SCHEMA` (600, non viene mai inviato, 6.4).
- I metodi di amministrazione di tutti e tre i linguaggi rispettano i propri schemi (tutti i
  test con verifica attivata verdi). `alligator-admin node methods --schema` mostra `args`,
  `input`, `item` e `result`.
- Riscontro: `$describe` viene memorizzato in cache per connessione, non per hash del manifest:
  l'hash copre solo nomi e tipi, non le descrizioni.
- In TS nuovo `runNode(path, { methods })`: un nodo da `node.json` con metodi propri,
  API di amministrazione, tutti gli indirizzi `listen`, trasporto locale, mDNS e pkarr (base per
  `alligator run`).
- Tutti i test verdi (Go, TS 165, Rust 134, admin 17, tutti con la verifica degli output
  attivata); interop completo invariato e verde.
- Riscontro: `alligator-admin node methods` cercava `$describe` nel manifest, dove
  i metodi di protocollo non compaiono (7.1); ora tramite la chiamata diretta.

Verificato nel codice (admin in tedesco e inglese, 2026-12-21):
- `alligator-admin` emette tutto ciò che è destinato alle persone tramite un catalogo (circa
  90 messaggi, ciascuno in tedesco e inglese con gli stessi segnaposto, verificato nel test).
  La lingua deriva da `--lang`, `ALLIGATOR_LANG`, `LC_ALL`, `LC_MESSAGES`, `LANG`, `LANGUAGE`
  (senza `C` e `POSIX`) e altrimenti dalla lingua di sistema; `de…` significa tedesco, tutto il
  resto inglese. Gli errori portano una chiave e vengono tradotti solo in fase di output.
- Niente più argomenti in tedesco: `token revoke --until` (prima `--bis`), tipo di destinazione
  `network` in `admin.target.json`, campo `until` delle revoche in tutti e tre i linguaggi e
  nei vettori. L'admin ora rifiuta le opzioni sconosciute (prima ignorate in silenzio).
- Nuovo `node methods`: funzioni e flussi del nodo con tipo e descrizione da
  `$manifest` e `$describe` (7). Se una chiamata sia consentita lo decide ancora il
  nodo al momento della chiamata.

Verificato nel codice (ridenominazione e inglese, 2026-12-21):
- Cartella `core/` invece di `wire/`; modulo e pacchetto Go `alligator`, crate Rust
  `alligator`, pacchetto JS `@alligator/core`; `alligator-admin` include `@alligator/core`.
- Tutte le stringhe di protocollo `alligator/2 …` (prologue, `net`, `addr`, `revoke`, `seal`,
  `mldsa`, `mlkem`, `pq`); tutti i vettori rigenerati e identici in tutti e tre i linguaggi.
- Chiavi di `admin.status`, `admin.peers`, `admin.privacy.*` e nomi degli argomenti in
  `$describe` in inglese (Appendice C); direzione `in`/`out`, indirizzo locale `local`.
- Commenti, identificatori, nomi dei test, testi di errore e descrizioni dei vettori in inglese;
  gli output di `alligator-admin` restano per ora in tedesco (passo successivo: tedesco e
  inglese secondo la lingua di sistema).
- Tutti i test verdi (Go, TS 162, Rust 132, admin 13 con collaudo su tutti e tre i linguaggi);
  interop completo con messaggi in inglese («all 18 combinations passed», «Phase 3
  acceptance passed», `$lookup`, pkarr e mDNS 24 verifiche ciascuno); i testi di errore che
  vengono confrontati (errori admin, `$describe`) sono identici in tutti e tre i linguaggi.
- Riscontro: i test si aspettavano le chiavi di `admin.status` e `privacy-export`
  nell'ordinamento dei nomi tedeschi; con quelli inglesi l'ordine cambia.

Verificato nel codice (pkarr, 2026-12-21):
- z-base32, nome, chiave `k`, forma BEP44, payload e lettura in tutti e tre i linguaggi
  con `vectors/pkarr.json` (4 payload identici al byte, anche pq e TXT in due parti;
  22 casi di apertura con tutti e sette gli errori).
- Interop con un relay di test su 127.0.0.1 (nessun relay pubblico, nessuna DHT):
  ogni server pubblica, ogni client lo trova e chiama `echo`
  (18 combinazioni); per ogni server una volta senza `--dial-loopback` (loopback scartato) e
  con `appKey` errata (`decrypt`).
- Relay: payload più vecchio 409, firma estranea 400, lo stesso ancora una volta 204.
- Chiave `pkarr` in `node.json` con il nuovo codice `conflict` (`vectors/config.json`
  ora 46 casi).

Verificato nel codice (mDNS, 2026-12-21):
- ID oscurato, domanda, risposta e lettura in tutti e tre i linguaggi con `vectors/mdns.json`
  (3 chiavi di rete, 7 ID, 13 risposte, 8 risultati anche con risposta estranea e
  compressa, 13 messaggi non validi); risposte identiche al byte.
- Interop sotto Windows in unicast su loopback (nessun multicast, nessuna
  richiesta del firewall): 18 combinazioni, per ogni server una volta con `appKey` errata senza
  risposta.
- Vero multicast in Kubernetes (`interop/k8s-mdns.ts`): tutti e tre i peer in un pod
  su `224.0.0.251:5353` (porta condivisa con `SO_REUSEADDR`), ciascuno trova ciascuno tramite
  l'IP del pod, entrambi i profili.
- Orologio di chi cerca indietro di un giorno: trovato tramite i giorni adiacenti.
- Chiave `mdns` in `node.json` (`vectors/config.json` ora 40 casi).
- **Riscontro nell'interop**: il test dei nodi da `node.json` falliva nel profilo `pq` a
  seconda della posizione della finestra di un secondo: i client arrivavano più velocemente di
  quanto consenta `handshakeRate` (10 per secondo e IP, 9.2), audit `rejected:rate`. Il nodo si
  comportava correttamente; il test ora imposta il limite in alto.

Verificato nel codice (`$lookup`, 2026-12-21):
- Record proprio, `$lookup` e intervalli di indirizzi in tutti e tre i linguaggi con
  `vectors/lookup.json` (34 indirizzi, 6 passi del record proprio con orologio spostato
  indietro e cambio di indirizzo, record identico al byte). `announce` in `node.json` (11.4,
  `vectors/config.json` ora 39 casi).
- Interop «A trova C tramite B»: C si annuncia presso B, A chiede a B; B prende il record di C
  attraverso la connessione di C (un hop). 18 combinazioni (entrambi i profili, tutte le coppie
  B, C), A sceglie l'indirizzo e chiama `echo`; senza `--dial-loopback` l'indirizzo
  di loopback viene scartato.
- **Riscontro**: all'inizio l'hop restava bloccato fino alla scadenza: B è responder nella
  connessione di C e può inviare solo dopo che C ha inviato qualcosa (4). Ora B usa solo
  connessioni sulle quali può inviare (7.1).
- I peer di test accettano con `--connect`, e `alligator-admin` con `--addr`, anche multiaddr
  (più d'uno separati da virgola, Happy Eyeballs).
- Gli indirizzi reali dietro NAT arrivano con la Fase 4b (Kubernetes).

Verificato nel codice (configurazione, audit, revoche, schemi, 2026-12-21):
- `local` in `node.json` (11.4) in tutti e tre i linguaggi e nell'admin: percorso relativo a
  `node.json`, sotto Windows solo named pipe, `false` disattiva
  (`vectors/config.json`, 34 casi).
- Audit log: un timer (orario, non tiene in vita il processo) fa pulizia quando l'ultima
  pulizia risale a 24 h prima; i file giornalieri con una coda danneggiata vengono troncati,
  quelli del tutto illeggibili cancellati (14.3, 11.4). Testato con timer mock (JS) e file
  danneggiati in tutti e tre i linguaggi.
- Revoche: `seq` senza lacune per root, interrogate a partire da lì; vettori
  `revocation.json` con passi `gapless`. Le voci cancellate dopo `until` scompaiono anche
  dall'authorizer (8.8).
- Schemi: verifica degli schemi stessi (`wellformed`, 24 casi) e delle descrizioni
  (`describes`, 4 casi) in `vectors/schema.json`; tutte le 15 descrizioni dell'API di
  amministrazione sono valide. Un servizio con uno schema difettoso non si può creare; gli item
  sono verificati rispetto a `input`, la prima violazione dà `400 input…` (testato in tutti e
  tre i linguaggi).
- JS: `connectAddrs` dopo la vittoria annulla subito i tentativi rimanenti (prima
  proseguivano fino alla scadenza dell'handshake) e accetta un `AbortSignal`; così pure
  `connectHello`.
- Interop completo poi verde (tutte le combinazioni, entrambi i profili).

Verificato nel codice (ML-DSA-65 in Rust, 2026-12-21):
- Rust verifica sigilli (8.11) e revoche nel profilo `pq` (`COSE_Sign` con Ed25519 e
  ML-DSA-65, header `{1: -49}`) con il crate `ml-dsa` 0.1.3; il root proprio nel
  profilo `pq` è ibrido. Il sigillo deterministico dal seed è identico byte per byte a
  quello di JS (`sealToken(…, { deterministic: true })`). Tutte le sequenze pq di
  `authorizer.json` e tutte le voci pq di `revocation.json` valgono ora anche in Rust.
- `authorizer.json` ha una nuova sequenza pq: chiavi di un altro root (`seal`)
  e una copia ristretta con il sigillo dell'originale (`ok`). Rigenerato con
  `node examples/authorizer-vectors.ts … --extend` (solo aggiunte in coda).
- L'archivio delle revoche riprende la chiave ML-DSA di un root dall'authorizer,
  non appena questo la conosce da un token valido (prima di ogni interrogazione, tutti e tre
  i linguaggi). Prima un nodo con root pq da `roots` (senza file `.pq`) non poteva accettare
  alcuna revoca pq.
- I peer di test accettano con `--token` anche la forma testuale `alt1…`. L'interop verifica
  ora accesso, revoca, audit log e i collaudi delle Fasi 3 e 3b in entrambi i
  profili (9 combinazioni ciascuno, tutte verdi).
- **Trovato**: se all'avvio mancava la chiave ML-DSA di un root pq, l'archivio scartava
  le revoche pq memorizzate, ma conservava `maxSeq` dal file. Il nodo non le recuperava più,
  e i token revocati tornavano validi dopo il riavvio.
  Ora il nodo legge `roots/<root-id>.pq` prima di `revocations/`, le voci non verificate
  attendono, e le chiavi apprese vengono salvate (11.4). Senza chiave tutti e tre rispondono
  ora `root` invece di `invalid`, come richiede 11.4.
- **Trovato**: nel profilo `pq` una connessione a caldo con token costava al primo
  contatto 34 byte in più invece di 17: i `token-ref` stavano anche nell'HELLO della
  connessione di recupero, che non trasporta frame. Ora lì mancano (4.1, DOVREBBE).
- **Trovato**: il nodo Rust, nell'apprendere la chiave, acquisiva i lock di
  authorizer e archivio delle revoche in ordine inverso rispetto all'interrogazione delle
  revoche. Dopo il primo token nel profilo `pq` restava bloccato. Ora ovunque prima
  l'archivio, poi l'authorizer.
- `metadata` in `node.json` (11.4) in tutti e tre i linguaggi: verificato come i limiti
  (numero intero 0–2, `vectors/config.json`), in `admin.config.get` e `.set` e nello schema
  di `admin.config.set`. Un nodo da file offre il livello nell'HELLO; il livello 2
  lo rifiuta all'avvio finché non è implementato (Fase 2b).

Verificato nel codice (punti aperti, 2026-12-21):
- Forma testuale dei token (11.2): `tokens.json` ha `token_text` (4 testi validi, 8 non validi:
  bit di riempimento diversi da zero, padding, prefisso di un ticket, spazi interni); Go
  confronta ora la ricodifica, come per ID di peer e ticket.
- `js/examples/revocation-vectors.ts` firma ML-DSA in modo deterministico
  (`signRevocation(…, { deterministic: true })`); `revocation.json` è riproducibile
  (le voci nel profilo `pq` sono per questo cambiate una volta).
- I CALL attendono i token dell'HELLO (8.7), in tutte e tre le implementazioni;
  prima una chiamata sotto carico riceveva talvolta `403`.
- Datalog: se la valutazione termina per motivi di tempo, viene ripetuta una volta (9.2), in
  tutte e tre le implementazioni (JS `run_limit`/`timeout`, Go
  `ErrWorldRunLimitTimeout`, Rust `RunLimit::Timeout`). Un test con scadenza di 300 ms è
  impostato a 1 s. La suite TS è poi risultata verde 8 volte su 8.

Verificato nel codice (passo 4.4, 2026-12-21):
- Ticket (2) in tutte e tre le implementazioni contro `vectors/ticket.json` (da Go):
  7 validi (classic e pq, con e senza `static-ek`, 16 indirizzi, relay, indirizzo
  locale) generati identici al byte, 3 alias (maiuscole, misto, spazi esterni),
  27 non validi.
- `alligator-admin ticket create [node.json] [--addr …] [--static-ek] [--qr]` e
  `ticket show <ticket|datei> [--qr]`; senza `--addr` gli indirizzi listen eccetto
  `0.0.0.0`/`::`. Encoder QR senza libreria (`admin/src/qr.ts`), verificato rispetto a valori
  di ISO/IEC 18004 e con un decoder indipendente nel test.

Verificato nel codice (regola Ed25519 di 1, 2026-12-21):
- ID di peer e ID dei root con componente di torsione sono rifiutati in tutte e tre le
  implementazioni (`[L]A = O`; Go tramite `[L−1]A + A`, Rust `is_torsion_free`, JS
  `isTorsionFree`). `vectors/identity.json`: B + T per T di ordine 2, 4 e 8.
- JS verifica Ed25519 per record e revoche con `verifyEd25519`, che calcola da sé l'equazione
  senza cofattore come Go: `s < L`, `encode([s]B − [k]A)` identico al byte a R
  (rettificato nella 0.42; in un primo momento noble con `zip215: false` e R senza componente
  di torsione, il che costava una seconda verifica onerosa). JS memorizza le chiavi verificate
  (4096), perché `isTorsionFree` costa in noble circa 2,3 ms. Nuovi casi non validi che sono
  validi solo con cofattore: in `address-record.json` R con componente di torsione e ID di peer
  con componente di torsione, in `revocation.json` R con componente di torsione.
- Il corpus di fuzzing di Go conteneva un HELLO con un punto casuale della curva come
  chiave (componente di torsione); ora non è valido in tutti e tre i linguaggi,
  l'esito atteso in `fuzz-corpus.json` è stato rigenerato (modificata solo questa voce).
- `js/examples/revocation-vectors.ts` non genera in modo riproducibile i casi nel profilo `pq`
  (ML-DSA firma in modo randomizzato); il nuovo caso è stato perciò inserito, le altre voci
  sono rimaste invariate.

Verificato nel codice (passo 4.3, 2026-12-21):
- Record di indirizzo (2) in tutte e tre le implementazioni contro
  `vectors/address-record.json` (da Go): 6 record validi generati identici al byte
  (classic, pq con e senza `static-ek`, 16 indirizzi, indirizzo relay), 35 non validi,
  il caso limite R = elemento neutro, 3 sequenze per l'archivio (`seq` massimo,
  futuro e scadenza, archivio pieno).
- Ed25519: Go `crypto/ed25519` e Rust `verify` (non `verify_strict`) verificano senza
  cofattore; JS (noble) solo con cofattore e qui con `zip215: false`.

Verificato nel codice (passo 4.2, 2026-12-21):
- Multiaddr secondo 2 in tutte e tre le implementazioni senza libreria, contro
  `vectors/multiaddr.json` (da Go): 19 forme valide con byte e destinazione di chiamata,
  9 alias, 36 testi non validi, 19 sequenze di byte non valide. Go (`netip`) e Rust emettono da
  sé la forma canonica IPv6, JS con un proprio formattatore; tutti e tre identici.
- Happy Eyeballs: se il primo tentativo resta bloccato, vince il secondo dopo 250 ms; dopo un
  fallimento il successivo parte subito; un peer errato a un indirizzo non è un
  successo.
- `listen` in `node.json` (11.4) passa per lo stesso parser; `vectors/config.json`
  invariato e verde.
- Sotto Windows un'instaurazione di connessione rifiutata fallisce in Rust (tokio) solo dopo
  circa 2 s, in Go e Node subito; con più indirizzi lo sfalsamento la assorbe.

Verificato nel codice (dopo il collaudo della Fase 3b, 2026-12-21):
- Trasporto locale senza limiti per IP (9.2, 11.1): per le connessioni locali valgono in
  tutte e tre le implementazioni soltanto `connections` e `handshakes`; 20 connessioni
  locali in una volta (oltre `handshakeRate` e `connectionsPerIp`) passano.
- La riga di comando usa localmente `admin.seed`, se il file esiste (11): `admin.peers`
  mostra localmente lo stesso ID di peer che attraverso la rete.

Verificato nel codice (fase 4f, gestore delle connessioni, 0.111, 2026-12-23):
- `$goaway` e `421` in tutti e tre i linguaggi: un `CALL` che si incrocia con il `$goaway`
  riceve `421`, e l'handler non è stato eseguito; le chiamate in corso terminano normalmente;
  l'inattività e la chiusura ordinata inviano il motivo giusto.
- Pool e instaurazione: più `nodeConnect` contemporanei avviano una sola connessione; entrambi i
  lati mantengono la stessa connessione; quella diretta ha la precedenza su quella tramite
  relay; due vie attraverso lo stesso relay condividono una connessione.
- Tempi di attesa, limiti, peer permanenti, hole punching avviato da sé e cambio di rete con un
  orologio e un elenco delle interfacce simulati. Ogni tentativo ha bisogno di un posto sotto
  `limits.dials` anche con `"connect": false`; un tentativo tramite un relay ne richiede
  esattamente uno, anche se `dials` è 1.
- Bilanciatore: dopo una chiamata di prova che non dice nulla sul fornitore (`421`,
  annullamento, `notify`) la chiamata successiva è la chiamata di prova
  (`vectors/balance.json`, 7 sequenze per i guasti).
- `admin.config.get` mostra tutte le chiavi di 11.4 tranne `v`, `seed` e `appKey`.

Ancora aperto:
- Gestore delle connessioni: collaudo tra i linguaggi in Docker (4f.8), anche per l'ordine delle
  classi in una rete reale.
- `$goaway` con motivo 3 lo capiscono tutte le librerie, ma nessuna lo invia ancora: oltre un
  limite un nodo chiude la nuova connessione ancora senza `$goaway` (9.2).
- Un `CALL` che un nodo trattiene fino all'ammissione (8.10) non conta ancora come aperto durante
  la dismissione. Se la connessione si chiude proprio in quel momento, presso il chiamante esso
  termina con `502` anziché con `421`.
- Un bilanciatore che riceve le connessioni dal gestore delle connessioni, anziché avviarle da sé
  (PLANUNG VM13).
- Leggere una volta il codice QR con la fotocamera di un cellulare (nessun lettore QR sul
  computer di test).
- mDNS su IPv6 (`ff02::fb`): le risposte contengono AAAA, si interroga solo via IPv4.
- mDNS in Rust: con `listen` su `0.0.0.0` solo l'indirizzo della rotta predefinita (senza
  libreria per le interfacce); JS e Go li elencano tutti.
- mDNS in una vera LAN con più computer (finora un pod; tra pod in
  Kubernetes non c'è multicast).
- pkarr: un relay proprio come servizio (finora solo il relay di test in memoria); in Rust
  `https://` solo con TLS (Fase 5).
- Accesso, cancellazione e revoche su tutti i nodi di una rete (`alligator
  privacy …`, 14.4; revoche a nodi senza connessione tra loro) mancano ancora;
  finora un nodo alla volta.
- Trasporto locale sotto Unix: Go verificato solo con `GOOS=linux go vet`, Rust solo
  scritto (nessun target Linux installato); è stata eseguita solo la named pipe. Da far girare
  in CI sotto Linux.
- Rate limit per `$revocations` (8.8, PUÒ) insieme agli altri rate limit.
- CEL: confrontare le librerie in tutti e tre i linguaggi (stessi risultati, limite di costo,
  trattamento di byte e valori CBOR). Per l'engine prima in JS.
- Editor di grafi: provare Drawflow, Rete.js, LiteGraph.js senza passo di build.
- Hole punching: percentuale di successo con TCP fuori dall'ambiente di test (router veri,
  rete mobile), anche per la modalità di sola chiamata in TS (dalla 0.77).
- YubiKey: se i blocchi Biscuit si possano firmare con una chiave Ed25519 sulla
  YubiKey.

## Appendice B: Vettori di test (da creare)

- Peer ID: seed → chiave pubblica Ed25519 → peer ID binario → forma testuale, per entrambi i
  profili; nel profilo `pq` con la coppia di chiavi ML-KEM derivata (`d ‖ z`, `ek`, hash).
- Ed25519 → X25519 (privata e pubblica).
- Handshake Noise IK completo con chiavi effimere fisse, inclusi i payload HELLO.
- Frame: byte per ogni esempio di frame.
- Byte del manifest e `manifest-hash` per un manifest di esempio, per il manifest vuoto
  (`80`, hash `fc8447d55641beee0c65d385e8d8539a`) e per uno il cui ordine secondo
  UTF-8 differisce da quello secondo UTF-16; dalla 0.84 ID al limite dell'intervallo del protocollo
  (2^20 − 1 e 2^21 validi, 2^20 e 2^21 − 1 non validi, 7.1).
- Valori CBOR secondo 5.4 (validi e non validi, anche codifiche non canoniche).
- Record di indirizzo (con `external_aad`), voce di revoca e ticket per un peer di esempio.
- Invito (`vectors/invite.json`, creato): validi, troppo lungo, selezione degli indirizzi,
  alias con link, non validi, `code-hash`, `id` e numero di confronto (2, dalla 0.81);
  dalla 0.83 record di dati in `invites/` (2 validi, 13 non validi).
- Macchina a stati (`vectors/call-states.json`, creato): 35 sequenze di eventi per
  chiamante e chiamato in kind da 0 a 3 con frame, notifica all'applicazione,
  stato e credits dopo ogni passo. I risultati attesi sono calcolati da un modello proprio
  (`vectors/call-states.py`), non da una delle tre implementazioni.
- Profilo `pq` (`vectors/noise-ik-pq.json`, creato): handshake completo con chiavi
  effimere fisse e casualità ML-KEM fissa, con gli HELLO, `h`, `k1`, `k2`, `ss-e`, `ss-r`,
  `ss-i`, `k1'` e `k2'`, per cinque casi: entrambe le chiavi note, primo contatto con
  `static-ek-i`, recupero di `static-ek-r`, il responder non conosce `ek-i`, entrambe note al
  livello 1. Ordine della casualità ML-KEM: iniziatore 64 byte KeyGen (`d ‖ z`), poi
  32 byte Encaps verso `ek-r`; responder 32 byte Encaps verso `kem-ek`, poi 32 byte verso
  `ek-i`.
- Metadati: dimensioni di destinazione Padmé per un elenco di lunghezze; messaggio con `PAD`;
  HELLO con 0 e 8 `token-ref` della stessa dimensione; testo in chiaro al livello 2; ID mDNS
  oscurato e voce pkarr cifrata per un `appKey` di esempio.
- Root ID, sigillo ML-DSA-65 e revoca con due firme.
- Testo del token (`alt1…`), file della chiave del root con passphrase fissa e salt fisso.
- Biscuit (creato): controllo preliminare secondo 8.2 con la lista di elementi ammessi per v3.0
  (`vectors/token-precheck.json`, 25 casi); token e revoca (profilo `classic`) da
  `alligator` con decisioni secondo 8.5 (`vectors/tokens.json`).
- Authorizer (`vectors/authorizer.json`, creato): sequenze di presentazioni, chiamate e
  revoche con risultato atteso e provenienza dalla cache, entrambi i profili; i facts
  di una chiamata come testo Datalog (8.3), anche il token di un altro peer (risultato
  `holder`, 8.7). I limiti impostano 1000 ms invece di 5 ms, affinché
  i risultati non dipendano dal carico; soltanto la sequenza «limite di tempo superato»
  imposta 0 ms.
- Revoca (`vectors/revocation.json`, creato): 25 voci in entrambi i profili
  (3 valide, 22 non valide: `external_aad`, root estraneo, header, codifica, lunghezza
  dell'ID, ordine e numero delle firme, chiave ML-DSA) e una sequenza di 15
  passi per l'archivio (risultati secondo 8.8, risposte a `since`, cancellazione
  dopo `until`).
- Configurazione (`vectors/config.json`, creato): 24 casi per `node.json` con
  risultato completo oppure tutti gli errori (percorso, codice), 14 testi per `access.datalog`
  con facts e testo canonico oppure riga dell'errore (11.4, 8.4). Dalla 0.82 anche root
  con ambito, dalla 0.83 `invite`, dalla 0.100 `mdns` e `connect` (0.111: 164 casi per
  `node.json`).
- Schemi (`vectors/schema.json`, creato): 60 casi (schema come JSON, valore come
  CBOR esadecimale) con la prima violazione (percorso, motivo, messaggio) e le descrizioni dei
  23 metodi di amministrazione (7.2, 9.3, 11.1).
- Protezione dei dati: voce di revoca con `until`.
- Log di audit (`vectors/audit.json`, creato): `log-key`, pseudonimi di due peer, 23
  indirizzi (15 validi con notazione e troncamento, 8 non validi), 6 voci come CBOR
  e una sequenza di 16 passi (rate 3: scarto, `dropped`, troncamento, cancellazione).
- Indirizzo relay come Multiaddr; item di `node.relay.connect` come flusso di byte con
  handshake interno; sequenza `node.nat.punch`/`node.nat.sync`.
- Bilanciamento del carico: selezione con rendezvous hashing per chiavi fisse ed elenchi di
  fornitori (stessa scelta in tutti e tre i linguaggi); filtro secondo `must` e valore `f` per
  esempi composti da `load`, `hw` e `needs`.
- Workflow: documento flow con `flow-hash`; ordine dei passi; espressioni CEL con
  risultati attesi in tutti e tre i linguaggi.
- Macchina a stati (Appendice E): sequenze di eventi con stati e frame attesi.

## Appendice C: CDDL

```cddl
peer-id        = peer-id-classic / peer-id-pq
peer-id-classic = bstr .size 34           ; 0xED 0x01 ‖ chiave pubblica Ed25519
peer-id-pq     = bstr .size 68            ; 0x81 0x80 0xC0 0x01 ‖ Ed25519-PK ‖ BLAKE2s-256(ML-KEM-ek)
root-id        = peer-id-classic / bstr .size 68   ; pq: 0x82 0x80 0xC0 0x01 ‖ Ed25519-PK ‖ BLAKE2s-256(ML-DSA-pk)
kem-ek         = bstr .size 1184
kem-ct         = bstr .size 1088
hash16         = bstr .size 16
multiaddr      = bstr                     ; Multiaddr binario
token-ref      = hash16
manifest-hash  = hash16

features = uint                           ; bit 0–1: livello dei metadati 0–2 (3 non valido), altrimenti 0
pad      = bstr

hello-i = hello-i-classic / hello-i-pq
hello-r = hello-r-classic / hello-r-pq
hello-i-classic = [features, peer-id-classic, manifest-hash, ? [* token-ref], ? pad]
hello-r-classic = [features, manifest-hash, ? [* token-ref], ? pad]
; lista e pad si distinguono dal tipo; dal livello dei metadati 1 sono entrambi obbligatori (4)
hello-i-pq      = [features, peer-id-pq, manifest-hash, [* token-ref],
                   kem-ek, kem-ct-r: kem-ct / null, static-ek-i: kem-ek / null, ? pad]
hello-r-pq      = [features, manifest-hash, [* token-ref],
                   kem-ct, kem-ct-i: kem-ct / null, static-ek-r: kem-ek / null, ? pad]
; pq: kem-ek 1184 byte, kem-ct 1088 byte; un valore mancante è CBOR null, un bstr vuoto
; o di lunghezza diversa non è valido. Recupero (4.1): kem-ct-r = null e static-ek-i = null
; in HELLO_I; kem-ct-i = null e static-ek-r impostato in HELLO_R.

frame  = notify / call / item / done / error / credit / pad-frame
notify = [0, method: u53, args: [* any]]
call   = [1, id: u53, method: u53, args: [* any]]
item   = [2, id: u53, value: any]
done   = [3, id: u53, ? result: any]
error  = [4, id: u53, code: u53, ? message: tstr .size (0..1024)]
credit = [5, id: u53, n: u53]
u53    = 0..9007199254740991                ; 2^53 − 1 (5.4)
pad-frame = [6, bstr]

manifest = [* [name: tstr, id: 8..9007199254740991, kind: 0..4]]   ; nomi univoci, in ordine stretto, non vuoti, senza $ iniziale

cose-sign1 = [protected: bstr, unprotected: {}, payload: bstr, signature: bstr .size 64]

address-record-payload = [peer-id, seq: 0..9007199254740991, [0*16 multiaddr],
                          ttl: 1..604800, ? static-ek: kem-ek]   ; senza static-ek ≤ 1 KB, deterministico (2)
update-payload         = [root: root-id, version: tstr, date: uint, notes: tstr,
                          files: {+ tstr => [url: tstr, sha256: bstr .size 32, size: uint]}]
                          ; firmato come una revoca, external_aad "alligator/2 update" (11.5)
revocation-payload     = [root: root-id, seq: uint, revocation-id: bstr .size 64,
                          until: uint]                     ; 0 = per sempre (8.8)
; codificato in modo deterministico, seq e until ≤ 2^53−1, header unprotected vuoto (8.8)
; pq: revoca come COSE_Sign con due firme (Ed25519, ML-DSA-65)

ticket-payload = [peer-id, [0*16 multiaddr], ? static-ek: kem-ek]   ; testo: "alg1" ‖ base32(cbor), deterministico, senza static-ek ≤ 1 KB (2)
invite-payload = [[peer-id, [0*16 multiaddr]], code: bstr .size 16, expires: uint, flags: uint, ? net: tstr .size (1..256)]
                 ; testo: "ali1" ‖ base32(cbor), deterministico, ≤ 1 KB, generato ≤ 300 caratteri; expires, flags ≤ 2^53−1 (2)

token-result = [token: bstr, ? seal: bstr .size 3309, ? root-pq-key: bstr .size 1952]   ; $token
invite-args   = [code: bstr .size 16, ? back: [root-id, token-result]]   ; $invite (7.1), dalla 0.84; back dalla 0.85
invite-result = [root-id, token-result, ? devices: [+ peer-id]]   ; $invite; devices dalla 0.94
invite-renew-args   = [? token-ref]                           ; node.invite.renew (2), dalla 0.86
invite-renew-result = [root-id, token-result, ? devices: [+ peer-id]]   ; devices dalla 0.94
device-args   = [peer-id]          ; node.devices.revoke (75) → uint, .lost (76) e node.invite.gone (77) → null, dalla 0.94

; log di audit (9.3, 14.3); file in audit/ come sequenza CBOR (11.4)
audit-entry = [time-ms: uint, kind: "forbidden" / "token" / "conn" / "rejected" / "invite" / "dropped",
               peer: bstr .size 16 / null, ip: tstr / null, detail: tstr]

; API di amministrazione, parte in lettura (11.1)
admin-status = {"version": tstr, "profile": "pq" / "classic", "metadata-level": 0..2,
                "peer-id": bstr, "uptime-s": uint, "connections": uint,
                ? "reach": "public" / "private" / "unknown",   ; 13.2, dalla 0.72
                ? "addresses": [* tstr],       ; indirizzi del proprio record in forma testuale
                ? "relays": [* {"address": tstr, "reserved": bool}],  ; 13.3, solo con "use", dalla 0.74
                ? "groups": [* tstr],          ; gruppi dei propri token (11.1), dalla 0.95
                ? "keep": [* {"peer": tstr, "state": peer-state, ? "retryInS": uint}]}  ; 13.1, solo con connect.keep, dalla 0.102
                                               ; retryInS solo nello stato "backoff"
peer-state   = "idle" / "connecting" / "direct" / "relayed" / "punching" / "backoff" / "closing"   ; 13.1
peer-info    = {"peer-id": bstr, "address": tstr, "since": uint, "direction": "in" / "out",
                "open-calls": uint, ? "end": uint,     ; tempi in ms; "end" solo con live
                "via": "direct" / "relay", "keep": bool}  ; 13.1, qui dalla 0.102; keep: peer permanente

; API di amministrazione, parte in scrittura (11.1)
group       = [name: tstr, methods: [* tstr], prefixes: [* tstr]]
root-scope  = {"prefixes": [* tstr], "groups": [* tstr]}  ; 8.12, dalla 0.96 (0.82–0.95: {"id", "groups"})
root-info   = {"id": root-id, ? "scope": root-scope}    ; admin.roots.info
node-config = {"profile": "pq" / "classic", "mode": "closed" / "open", "listen": [* tstr],
               "announce": [0*16 tstr] / null, "local": tstr / false / null,
               "roots": [* (tstr / {"id": tstr, "scope": root-scope})],  ; oggetto dalla 0.96
               "access": tstr / null, "limits": {* tstr => uint},
               "metadata": 0..2, "adminRemote": bool,
               ? "trustGroupsFrom": [* tstr] / null,      ; dalla 0.95
               "mdns": {"answer": bool, "ask": bool},     ; dalla 0.100
               "connect": {"pkarr": bool, "lookup": bool, "punch": bool, "keep": [0*16 tstr]} / false,
                                                          ; dalla 0.100, keep e false dalla 0.102
               "pkarr": [0*8 tstr], "load": bool, "hw": hw / null,
               "nat": {"observe": bool, "dialback": bool, "punch": bool},
               "portMapping": bool, "relay": {"serve": bool, "use": [0*4 tstr]},   ; questi tre qui dalla 0.111
               "ws": {"origins": [* tstr], "trustedProxies": [* tstr],
                      "tls": {"cert": tstr, "key": tstr} / null},
               "proxy": tstr / false / null,
               "invite": {"groups": [1*16 tstr], "confirm": bool} / null}     ; valori come in 11.4
; inviti presso l'invitante (2, 11.1, 11.4), dalla 0.83
invite-record = [code-hash: bstr .size 32, groups: [1*4 tstr], uses: uint, expires: uint,
                 valid-s: uint, flags: uint, anywhere: bool, created: uint,
                 label: tstr / null, net: tstr / null, [* invite-redemption]]
                ; file invites/<id>, deterministico; tempi in secondi Unix
invite-redemption = [peer: peer-id, time: uint, sas: uint, until: uint,
                     [* [token-bytes: bstr, ? seal: bstr]]]   ; riempito a partire dal riscatto
invite-create = {"groups": [1*4 tstr], ? "uses": 1..100, ? "expiresS": 60..2592000,
                 ? "validS": 3600..7776000, ? "confirm": bool, ? "mutual": bool,
                 ? "device": bool, ? "net": bool, ? "anywhere": bool,
                 ? "label": tstr .size (0..64)}
invite-info = {"id": tstr, "groups": [* tstr], "uses": uint, "expires": uint,
               "valid-s": uint, "flags": uint, "anywhere": bool, "label": tstr / null,
               "created": uint, "redeemed": [* {"peer": peer-id, "time": uint,
               "until": uint, "sas": tstr}]}
invites-accept-result = {"peer": peer-id, "root": root-id, "ref": bstr .size 16,   ; dalla 0.84
                         "sas": tstr, "back": bool, "device": bool}                  ; dalla 0.85, device dalla 0.94
; dispositivi propri (2, 11.4), dalla 0.94: file invites/devices, deterministico
invite-devices = [[* [peer-id, root-id, lost: bool, [* [op: 0..1, peer-id]]]],   ; op 0 revoca, 1 smarrito
                  [* [contact: peer-id, lost: peer-id]]]                          ; ancora da recapitare
invite-device-info = {"peer": peer-id, "root": root-id, "lost": bool, "waiting": uint}
invites-lost-result = {"revoked": uint, "waiting": uint}
invite-pending = {"id": tstr, "peer": peer-id, "label": tstr / null, "groups": [* tstr],
                  "sas": tstr, "since": uint, ? "end": uint}   ; dalla 0.85; ms; "end" solo con live

; accesso e cancellazione (14.4)
privacy-export = {"peer-id": bstr, "tokens": [* token-bundle], "log": [* audit-entry],
                  "connections": [* peer-info], "keys": [* bstr],
                  "invites": [* {"id": tstr, "label": tstr / null, "time": uint,
                                 "until": uint, "sas": tstr}]}     ; "invites" dalla 0.84
token-bundle   = [token-bytes: bstr, ? seal: bstr, ? root-pq-key: bstr]   ; come $token
privacy-delete = {"deleted": {"tokens": uint, "keys": uint, "invites": uint},   ; "invites" dalla 0.84
                  "retained": {"log": uint, "log-until": uint / null, "revocations": uint,
                               "connections": uint}}

; metodi del protocollo (sezione 7.1)
goaway-args    = [? reason: uint]          ; $goaway (6.6), NOTIFY a 2^20; 0 fine, 1 inattività, 2 doppia,
                                           ; 3 limite, 4 diretta; mancante o sconosciuto come 0; dalla 0.111
describe-result = {* tstr => description}
description    = {? "desc" => tstr, ? "usage" => tstr, ? "args" => schema,
                   ? "item" => schema, ? "input" => schema, ? "result" => schema,
                   ? "idempotent" => bool,
                   ? "needs" => needs,
                   ? "timeoutS" => 0..86400}
needs       = {? "must" => requirement, ? "should" => requirement, ? "important" => [* resource]}
            / {? "cpu" => 0..100, ? "ram" => uint, ? "net" => uint}      ; forma dalla 0.8 = "should"
requirement = {? "cpu" => {? "cores" => uint, ? "score" => uint, ? "free" => 0..100},
               ? "ram" => uint,
               ? "gpu" => {? "vram" => uint, ? "score" => uint, ? "api" => [* tstr], ? "free" => 0..100},
               ? "net" => {? "up" => uint, ? "down" => uint},
               ? "groups" => [+ tstr] / [+ [+ tstr]]}       ; 13.5, dalla 0.95
resource   = "cpu" / "gpu" / "ram" / "net"
schema = {"t" => "str" / "bytes" / "int" / "uint" / "float" / "bool" / "null" / "any"
               / "array" / "map" / "struct" / "tuple" / "enum" / "peer-id",
          ? "opt" => bool, ? "min" => int / float, ? "max" => int / float,
          ? "items" => schema, ? "fields" => {* tstr => schema}, ? "values" => schema,
          ? "elems" => [* schema], ? "enum" => [* any], ? "desc" => tstr}

; amministrazione (sezione 11)
token-text = tstr                         ; "alt1" ‖ base32(cbor token-result)
root-file = {"v" => 1, "kdf" => ["argon2id", bstr .size 16, uint, uint, uint],
              "nonce" => bstr .size 24, "ct" => bstr}

; connessioni (sezione 13)
hold-args      = []                                 ; node.conn.hold (13.1), nessun item, risultato null
relay-request  = [conn-id: uint, from: peer-id]      ; item di relay.reserve
punch-args     = [[* multiaddr]]                    ; nat.punch, il risultato ha la stessa struttura
load           = {"cpu" => 0..100, "ram" => uint, "net" => uint, "open" => uint, "max" => uint,
                  ? "gpu" => 0..100, ? "vram" => uint, ? "hw" => hw}
hw             = {? "cpu" => {"cores" => uint, "score" => uint}, ? "ram" => uint,
                  ? "gpu" => [* {"vram" => uint, "score" => uint, "api" => [* tstr]}],
                  ? "net" => {"up" => uint, "down" => uint}}
; indirizzo relay: <multiaddr del relay>/alg-relay/<peer-id del relay>, codice 0x300003

; workflow (sezione 12, facoltativo)
flow = {"name" => tstr, "kind" => 0..3, ? "desc" => tstr,
        "args" => schema, "result" => schema, ? "item" => schema, ? "input" => schema,
        "steps" => {+ tstr => step}, "result-expr" => tstr, ? "layout" => any}
step = {"call" => [[+ peer-id], tstr], "args" => tstr, ? "if" => tstr, ? "each" => tstr,
        ? "out" => bool, ? "timeout-ms" => uint, ? "retry" => 0..5, ? "fallback" => tstr}
present-args    = [[* token-ref]]
```

## Appendice D: Modifiche

### 0.110 → 0.111 (gestore delle connessioni nella specifica, PLANUNG 4f.9)

Descrive ciò che il codice in TS, Go e Rust fa dai passi da 4f.1 a 4f.7:

- **6.4, 6.6, 7.1, Appendice C**: `$goaway` (ID 2^20, `NOTIFY` con motivo 0–4) e codice di
  errore `421`: Un lato annuncia che non accetta più chiamate; quelle in corso terminano
  normalmente, quelle nuove ricevono `421`. La chiusura ordinata e l'arresto del nodo iniziano
  così.
- **5, 9.2**: L'idle timeout invia `$goaway` con motivo 1; un `node.conn.hold` aperto conta come
  chiamata aperta. Anche `ERROR 421` in risposta a `$ping` è un segno di vita.
- **5.2**: Le connessioni dirette hanno la precedenza su quelle tramite un relay, quelle
  attraverso la rete su quelle locali; il trasporto locale sta al di fuori della regola.
  Dismissione con `$goaway`: dopo quello di entrambi i lati chiusura immediata, altrimenti dopo
  2 s di quiete. Prima una connessione in dismissione doveva continuare a servire le chiamate in
  arrivo; dopo il proprio `$goaway` esse ricevono ora `421`.
- **2**: Le fonti della discovery non sono più in un ordine; chiedere con parsimonia tramite
  mDNS.
- **13.1**: Funzioni delle librerie, svolgimento, fonti, gara con classi, condivisione della
  connessione al relay, primo messaggio `$manifest`, stati. `nodeCall` ripete esattamente una
  volta e solo dopo `421`; prima il gestore poteva ripetere anche le chiamate idempotenti.
- **9.2**: `dials` e `dialsPerIp` più precisi: Entrambi valgono anche con `"connect": false`
  (per `dials` finora nel codice non era così); contattare un relay non occupa un posto proprio.
- **13.3, 13.4**: La connessione della prenotazione viene dal gestore; l'hole punching lo avvia
  il gestore, un'applicazione può ancora farlo essa stessa. Anche TS offre ora `node.nat.punch`
  solo con un indirizzo TCP di ascolto, come richiede 13.4.
- **13.5**: `closeBalancer` chiude in modo ordinato; `421` viene sempre ripetuto altrove e non
  conta come errore. Se la chiamata di prova termina senza dire nulla sul fornitore, la chiamata
  successiva è la chiamata di prova (nel codice prima il fornitore restava in pausa per sempre).
- **11.4, Appendice C**: `admin.config.get` indica ora anche `nat`, `portMapping` e `relay`, come
  11.4 già richiedeva; `node-config` completo.
- **13.2**: Corretto il nome precedente dei metodi (`nat.*`, `relay.*`).
- **1, 8.11, 13.3, A.5**: I codici da `0x300001` a `0x300003` dell'area private-use valgono in
  modo permanente; una registrazione non è più prevista.
- **2, 9.6**: Chiarito che i record di indirizzo e le voci pkarr sono firmati solo con Ed25519,
  anche nel profilo `pq`, e perché.
- **1, 4.1**: Perché la forma testuale del peer ID non ha una somma di controllo; se la chiave
  recuperata non corrisponde al peer ID, è un errore a sé per l'applicazione.
- `vectors/config.json` ora 164 casi (nuovi: estremi di `mdns`, di `connect` e dei limiti),
  `vectors/balance.json` 7 sequenze per i guasti e 40 risposte per la ripetizione (`421`).

### 0.109 → 0.110 (creare progetti, PLANUNG PN1)

- **11.4**: Se manca il file del seed, il nodo lo crea esso stesso all'avvio e segnala `newKey`
  (`LoadedNode` e `RunningNode` in TS, Go e Rust, un test per linguaggio). Prima era un errore.
- **11**: `newKey` nella riga di avvio degli engine; `alligator new project|network|service` e
  `alligator dev`.

### 0.108 → 0.109 (cambio di rete, PLANUNG 4f.7)

- **13.1**: Cambio di rete: Leggere le interfacce ogni 30 s senza traffico di rete; un cambio
  (insieme diverso, confermato alla lettura successiva, oppure tutte le connessioni dirette perse
  entro 5 s) porta un nuovo record con `seq` più alto, una nuova verifica della raggiungibilità,
  subito di nuovo pkarr, prenotazioni e peer permanenti, e azzera tutti i tempi di attesa.
  Periodo di blocco contro l'instabilità da 60 s a 30 min.
- **13.1**: Un cambio di rete annulla il tempo di attesa verso un peer. **13.2**: Dopo un cambio
  di rete il nodo verifica subito la propria raggiungibilità. **11.4** (`mdns.ask`): Dopo un
  cambio di rete mDNS cerca di nuovo subito i peer senza risposta.

### 0.107 → 0.108 (via diretta invece del relay, PLANUNG 4f.6)

- **2, 13.1**: Se vince una via attraverso un relay, i tentativi diretti già avviati proseguono
  fino alla loro scadenza dell'handshake; un successo tardivo viene preferito, la connessione
  tramite il relay termina con `$goaway` (motivo 4).
- **13.1, 13.4**: Il gestore avvia da sé l'hole punching quando la connessione preferita passa per
  un relay e il nodo ne è l'iniziatore. Dopo un insuccesso 30 min di pausa, raddoppiati fino a
  24 h; i peer permanenti ci riprovano poi da sé; un cambio di rete e un successo azzerano
  l'attesa.
- **11.4**: `connect.punch` (predefinito `true`; ha effetto solo con `"nat": {"punch": true}`).
  `vectors/config.json` ora ha 152 casi.

### 0.106 → 0.107 (inviti nel comando, PLANUNG BA8)

- **2**: Gli indirizzi di un nuovo invito contengono, dopo quelli del record, gli indirizzi di
  ascolto vincolati (bind) esclusi `0.0.0.0` e `::`, senza duplicati; un nodo su 127.0.0.1 o
  nella LAN non ha più bisogno a tal fine di `announce`. Uguale in TS, Go e Rust
  (`listenMultiaddrs` / `ListenMultiaddrs` / `listen_multiaddrs`, un test per linguaggio).
- **11.1**: `admin.config.set` accetta `invite` (mappa); come per `limits` cambiano solo le chiavi
  indicate. Schema in `vectors/schema.json` e in tutti e tre i linguaggi.
- **11**: `node call … --peer … --as <node.json>` chiama con l'identità e i token conservati di
  quel nodo.

### 0.105 → 0.106 (engine e annullamento nel comando, PLANUNG BA5, BA6, BA9)

- **11**: `alligator run` trasmette tutte le righe dell'engine tranne la riga di avvio, anche
  `console.log` dai moduli; senza riga di avvio dopo 15 s un avviso; testo di avvio secondo la
  provenienza (nodo integrato, moduli, programma); Ctrl+C segnala «nodo terminato», un secondo
  Ctrl+C termina subito l'engine.
- **11**: Ctrl+C durante `node call` invia CANCEL (499) e termina in modo ordinato; un secondo
  termina subito.

### 0.104 → 0.105 (rapporto di carico senza le proprie interrogazioni, PLANUNG BA7)

- **13.5**: `open` in `node.load.get` e `node.load.watch` conta ormai solo le chiamate in arrivo
  dell'applicazione in corso. Prima contavano anche l'interrogazione stessa, ogni
  `node.load.watch` aperto e gli hold, cosicché un nodo che segnala, in modalità `cost`, finiva
  dietro ai nodi senza segnalazione. Uguale in TS, Go e Rust, con un test per linguaggio. La
  formula resta: Senza segnalazione vale ancora `cpu = 50`; un nodo che segnala, con almeno il
  50 % di CPU libera e senza chiamate aperte, è così alla pari o davanti.

### 0.103 → 0.104 (destinazioni, messaggi e output del comando, PLANUNG BA2–BA4)

- **11**: Senza destinazione `alligator node …` usa quella memorizzata, altrimenti il `node.json`
  nella cartella di lavoro; `--node` anche come cartella. Un ticket sostituisce peer ID e
  indirizzo (`--peer alg1…`, `node connect <ticket>`, `token issue <ticket>`), il profilo si
  ricava dal peer ID. `alligator --version`.
- **11**: «Nessun nodo in esecuzione» invece di un errore di handshake, quando all'indirizzo
  nessuno è in ascolto (Rust: nuova variante `TransportError::Unreachable` per pipe o socket
  mancante e TCP rifiutato); spiegazioni dei codici 403, 404, 429, 499, 502, 503, 504; rimando a
  `--file` se manca il file del root; gli indirizzi trasformati da Git Bash vengono rifiutati con
  un rimando.
- **11**: Tempi e indirizzi leggibili, `node methods --own`, metodi di protocollo per nome in
  `node call`, tabella allineata di `--candidates` con peer ID abbreviati.
- **7.2, Appendice C**: Le descrizioni di `node.conn.hold`, `node.invite.renew`,
  `node.devices.revoke`, `node.devices.lost` e `node.invite.gone` senza numeri di PLANUNG, uguali
  in TS, Go e Rust (un test per linguaggio tramite `$describe`).

### 0.102 → 0.103 (pacchetto npm con JavaScript, PLANUNG BA1)

- **A.1**: Il pacchetto npm `alligator` fornisce JavaScript con `.d.ts` da `dist/`
  (`npm run build` con `tsc`; `npm pack` e `npm publish` compilano da sé tramite `prepack`).
  `exports` rimanda con `alligator`, `alligator/browser` e `alligator/bin/node` a questi file,
  `files` prende solo questi, il README e le licenze. Motivo: Node.js non rimuove i tipi nei file
  sotto `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`); installato dal registry,
  il pacchetto finora non funzionava. Sviluppo, test ed esempi restano senza passo di build.

### 0.101 → 0.102 (peer permanenti, PLANUNG 4f.5)

- **13.1**: Il gestore instaura all'avvio i peer permanenti di `connect.keep`, li mantiene e
  li ristabilisce da sé dopo una perdita (1 s ±20 %, dopo un `$goaway` subito, dopo un
  fallimento o un `$goaway` dovuto a un limite dopo il tempo di attesa). Nuovo metodo
  `node.conn.hold` (ID 82, kind 2, senza diritto): mantiene aperta la connessione senza
  byte, termina con `$goaway`. `"connect": false` disattiva la ricerca. Le prenotazioni
  presso i relay prendono la loro connessione dal gestore.
- **5**: Un `node.conn.hold` aperto non provoca alcun `$ping`.
- **9.2, 11.4**: Nuovo limite `limits.holds` (256, 0–65 536). `connect` ha `keep`
  (al massimo 16 peer ID o ticket, nessun peer ID doppio, non il proprio);
  `"connect": false` resta `false` nella configurazione verificata (prima l'oggetto con
  entrambe le parti disattivate). `vectors/config.json` ora ha 150 casi.
- **11.1, Appendice C**: `admin.status` con `keep` (peer, stato, `retryInS`), solo con
  `connect.keep`; `peer-info` con `via` e `keep`.

### 0.100 → 0.101 (tempo di attesa e limiti del gestore delle connessioni, PLANUNG 4f.4)

- **13.1**: Durante il tempo di attesa dopo un tentativo di connessione fallito arriva subito
  l'errore `backoff` con il tempo residuo, senza traffico di rete. Nuovi suggerimenti lo
  annullano: un nuovo indirizzo dell'applicazione o un record con `seq` più alto.
- **9.2, 11.4**: Nuovi limiti `limits.dials` (8, 1–256), `limits.dialsPerIp` (10,
  1–1000) e `limits.keyFetchesPerIp` (10, 1–10 000); `vectors/config.json` ora ha 141
  casi. Le connessioni proprie contano per `connections` e `connectionsPerPeer`; quando uno
  dei due è raggiunto, il nodo non apre connessioni (errore `limit`). Il limite al recupero di
  chiavi statiche per IP (10 al minuto) è ora implementato (PLANUNG Q9).
- **9.3**: Voce `rejected` con `keyFetch` quando un recupero di chiavi statiche supera il
  limite per IP.

### 0.99 → 0.100 (trovare indirizzi, PLANUNG 4f.3)

- **11.4, 14.2**: `mdns` è un oggetto `{"answer", "ask"}` (sempre anche `true`/`false`) ed è
  **disattivato per impostazione predefinita** (prima `true`; decisione dell'utente su VM22,
  in 14.2 tra le impostazioni predefinite). `ask` con il livello di metadati 2 è un errore
  `conflict`. Nuova chiave `connect` con `pkarr` e `lookup` (entrambi attivi per
  impostazione predefinita). `admin.config.get` li mostra entrambi come oggetto;
  `vectors/config.json` ora ha 138 casi.
- **8.3, 7.1**: Contraddizione risolta: 7.1 richiede il diritto `$lookup` per i record
  altrui, ma 8.3 non ammetteva `$` nei nomi, e i nomi di metodo con `$` non producevano alcun
  fact (8.5). Così nessuno otteneva mai record altrui attraverso la rete. Ora `$lookup` è
  l'unico nome con `$` ammesso in `right` e nelle restrizioni.
- Nella scelta delle connessioni: le connessioni sul trasporto locale (11.1) restano fuori
  dalla regola di 5.2. Il nodo non ne chiude nessuna perché si aggiunge una connessione di
  rete della stessa identità, e preferisce una connessione di rete finché ce n'è una
  (PLANUNG 4f.3, riscontro 4 da 4c.8). Il testo in 5.2 segue con 4f.9.

### 0.98 → 0.99 (ricaricamento dei certificati in base al contenuto, PLANUNG ZBB6; nome della crate del comando, PUB1)

- **3.1**: Il certificato e la chiave di un server WebSocket con TLS sono considerati modificati
  quando è cambiato il loro contenuto, non la loro data di modifica. Le copie mantengono la data
  della sorgente (`cp -p`, `rsync -t`, la copia sotto Windows), e la data procede a scatti
  grossolani; una nuova coppia con una data vecchia prima non veniva mai caricata. Tutte e tre le
  implementazioni confrontano, prima di ogni handshake, il contenuto di entrambi i file con
  quello letto per ultimo; una coppia che non si carica viene ritentata soltanto dopo la
  modifica successiva.
- Solo un nome, nessun protocollo: la crate del comando si chiama `alligator-is-cli` (prima
  `alligator-cli`), affinché entrambe le crate inizino con `alligator-is`. Il programma si chiama
  ancora `alligator`; si installa con `cargo install alligator-is-cli`.

### 0.97 → 0.98 (nomi dei pacchetti per la pubblicazione, PLANUNG PUB1)

- Solo nomi, nessun protocollo: il modulo Go si chiama `alligator.is/go` (il pacchetto ancora
  `alligator`), il pacchetto npm `alligator` (prima `@alligator/core`, l'engine Node.js
  `alligator/bin/node`), la crate Rust `alligator-is` (nel codice ancora `alligator`, perché
  `alligator` è già occupato su crates.io); il comando resta la crate `alligator-cli`
  con il programma `alligator`. Le voci precedenti riportano i vecchi nomi.
- Versioni: il pacchetto npm e le crate iniziano con 2.0.0 (su npm esistono già versioni 1.x
  del predecessore), fino ad allora `2.0.0-alpha.0`; il modulo Go resta alla v0 (dalla v2 il
  percorso richiederebbe `/v2`).
- File di licenza anche in `js/`, `rust/` e `cli/` (npm e crates.io impacchettano soltanto la
  cartella del pacchetto).

### 0.96 → 0.97 (token per lato remoto, PLANUNG EL26)

- **8.7**: Selezione dei propri token per lato remoto per HELLO_I, HELLO_R, `$token` e
  `$present`: prima quelli legati a esso (`held/<ref>.from`), poi quelli non legati, mai
  quelli solo di altri nodi, al massimo 8; verso il relay la selezione per il relay.
- **11.1**: `admin.tokens.put` presenta un nuovo token soltanto sulle connessioni della cui
  selezione fa parte.
- **A.5**: Verifica «token per lato remoto».

### 0.95 → 0.96 (ambito per root, unificato con i root con ambito della 4c.2)

- **8.12** (nuovo): Ambito per root composto da prefissi di metodo e gruppi. `prefixes` limita
  soltanto i diritti diretti, i gruppi dell'ambito concedono i loro diritti da
  `access.datalog` per ogni metodo eccetto `admin.*`; decisione nel codice, gruppi come
  costanti nelle policy, mai metodi di presa di controllo, `admin.*` soltanto con un prefisso che
  inizia con `admin.`; ammissione invariata, efficace immediatamente, solo locale (PLANUNG
  BR1–BR12, ZB1).
- **8.5**: I root con ambito della 0.82 (`{"id", "groups"}`, facts `allowed_group`)
  sono eliminati: un token poteva portare con sé `allowed_group` da solo. Il root di invito e
  i root dei dispositivi propri ora hanno `{"prefixes": [], "groups": invite.groups}`
  (2, 8.12).
- **8.1, 8.4, 8.10**: Rimandi a 8.12. **13.5**: Gruppi soltanto nell'ambito; i root con
  ambito non contano per l'avviso «più root».
- **11.1**: `admin.roots.info` (83) e `admin.roots.scope` (84); `admin.roots.add` con
  ambito facoltativo per un nuovo root invece di `groups`; `admin.roots.ls` di nuovo solo
  root ID; protezione dalla presa di controllo per i root con ambito.
- **11.4**: `roots` con oggetti `{"id", "scope"}` e i relativi errori; la forma della 0.82
  è un errore.
- **Appendice B, C**: `authorizer.json` (sequenze con `scopes` e passo `scope`, il token
  con `allowed_group` non raggiunge nulla), `config.json`, `schema.json`; `root-scope`,
  `root-info`, `node-config.roots`.
- **A.5**: Verifica «ambito per root».

### 0.94 → 0.95 (gruppi e zone, passo 4e.6)

- **13.5**: `groups` nel fabbisogno (forma semplice e forma AND), prova soltanto da token di un
  root del chiamante, cache di 60 s, `trustGroupsFrom`, `must` predefinito del
  distributore, nessun ripiego, motivo `groups`, comando (`--group`, `--root`,
  `--trust-groups-from`) e app (zone).
- **7.1, 8.4**: I gruppi anche come prova nei confronti del chiamante; un nome, un solo
  significato nella rete.
- **8.7**: Entrambi i lati presentano i propri token, il responder in HELLO_R.
- **11.1**: `admin.status.groups`; `admin.config.set` con `trustGroupsFrom`; nuovo token
  dopo `admin.tokens.put` con `$present` sulle connessioni aperte.
- **11.4**: `trustGroupsFrom`. **14.2**: I gruppi soltanto live.
- **Appendice C**: `requirement.groups`, `admin-status.groups`, `node-config.trustGroupsFrom`.
- **A.5**: Verifica 4e.6.

### 0.93 → 0.94 (fase 4c, passo 4c.6b)

- **2**: Dispositivi propri: bit `device` con scambio dei root, `devices` nei
  risultati, rinnovo presso un altro dispositivo, revoca comune, «dispositivo smarrito»
  (PLANUNG EL23–EL25, IG1–IG13).
- **7.1**: `node.devices.revoke`, `.lost` e `node.invite.gone` (ID 75–77) tra i
  prefissi del nodo. **8.10**: i dispositivi propri e i nodi invitanti sono ammessi.
  **13.2**: i tre senza un diritto proprio.
- **11.1**: `admin.invites.lost` (78) e `.devices` (79); `.accept` con `device`.
  **11.4**: `invites/devices`, righe `devices` e `lost` in `.from`.
- **Appendice B, C**: `schema.json` con le due nuove descrizioni (27); `invite-result`
  e `invite-renew-result` con `devices`, `device-args`, `invite-devices`,
  `invite-device-info`, `invites-lost-result`.
- **A.2, A.5**: 4c.6b implementato.

### 0.92 → 0.93 (libreria per browser, PLANUNG WS.8)

- **3.1**: In caso di errori i browser chiudono con Close 1000 oppure senza codice, perché gli
  script non possono inviare altri codici e non possono chiudere bruscamente TCP; il nodo
  considera ogni frame Close come la fine. Backpressure in invio precisata: i messaggi attendono
  finché in `bufferedAmount` ci sono più di 256 KB, la propria fine li segue. Distribuzione con
  import map per `@noble/*` (PLANUNG WSB23, WSB24).
- **A.1**: `npm run build:browser` genera i file `.js`.

### 0.91 → 0.92 (proxy per il dial in tutti e tre i linguaggi, PLANUNG WS.7b)

- **3.1**: Regole per il proxy HTTP nel dial: quale variabile d'ambiente per quale
  forma, forma del valore, `NO_PROXY`, loopback sempre diretto, `CONNECT` ed errore in caso di
  rifiuto, per che cosa vale.

### 0.90 → 0.91 (TLS per WebSocket in tutti e tre i linguaggi, proxy verificato, PLANUNG WS.7)

- **3.1**: Dietro un proxy fidato, `address` in `admin.peers` è soltanto l'IP del
  client, senza porta. Il certificato per l'ascolto viene controllato per rilevare modifiche
  prima di ogni handshake TLS; una coppia scritta in modo incompleto lascia in vigore quella
  vecchia (PLANUNG WSB11, WSB17).
- **A.3**: Versioni delle crate Rust per TLS e per SHA-1; `rustls` con il provider `ring`,
  che `rustls` segnala come deprecato (PLANUNG WSB16).

### 0.89 → 0.90 (WebSocket verificato tra i linguaggi, PLANUNG WS.6)

- **11**: La riga di avvio degli engine indica in `webSockets` gli URL dei
  listener WebSocket (`ws://host:port/pfad`), `alligator run` li mostra come gli
  indirizzi TCP (PLANUNG WSB12).

### 0.88 → 0.89 (WebSocket implementato in TS, PLANUNG WS.3)

- **3.1**: Dietro un proxy di `ws.trustedProxies`, una connessione conta per i limiti soltanto
  dall'header in poi (prima l'IP del client è sconosciuto); dopo una richiesta rifiutata
  il server DOVREBBE continuare a leggere fino a 1 s prima di chiudere (PLANUNG WSB7, WSB8).

### 0.87 → 0.88 (WebSocket: indirizzi e configurazione implementati, PLANUNG WS.2)

- **11.4**: `ws.origins`, `ws.trustedProxies` e `proxy` precisati: host come in 2, porta
  1–65535 e lunghezza del prefisso senza zero iniziale, voci confrontate come testo, `proxy`
  senza utente né percorso, `ws.tls.cert`/`.key` non vuoti; `conflict` è riportato sulla voce
  `listen` con `/tls/ws` o `/wss` (PLANUNG WSB3).
- **A.5**: I vettori ci sono: `multiaddr.json` (nuovo campo `ws`: rete e URL secondo 3.1),
  `config.json` (`listen` con WebSocket, `ws`, `proxy`), `fuzz-corpus.json` (nuovo target
  `multiaddr`, target di fuzzing Go `FuzzMultiaddr`); il punto è chiuso.

### 0.86 → 0.87 (trasporto WebSocket definito, PLANUNG WS.0)

- **2**: Parti Multiaddr `tls` (`0x01c0`), `ws` (`0x01dd`), `http-path` (`0x01e1`) con
  regole di ordine; `/wss` soltanto come forma abbreviata nel testo, sconosciuto in binario;
  utilizzabili per il dial sono `…/tcp/<port>/ws` e `…/tcp/<port>/tls/ws` con `http-path`
  facoltativo, anche prima di `alg-relay` (PLANUNG WS1–WS5).
- **3.1** (nuovo): WebSocket: TLS soltanto dove necessario; URL, upgrade, nessuna estensione e
  nessun sottoprotocollo, incapsulamento in frame, mascheramento, Origin, tempi, ping, chiusura,
  backpressure, proxy, TLS nel dial e in ascolto, proxy `CONNECT`, identità del browser senza
  chiave root (PLANUNG WS6–WS21, F2–F10).
- **4, 5.3, 9.2, 13.2**: Ping secondo 3.1; mimetizzazione tramite `/tls/ws` con avvertenza sulla
  doppia cifratura; upgrade compreso nella durata dell'handshake; IP dietro
  proxy fidati; `node.nat.observed` dietro un proxy `null`.
- **11.4**: `listen` con `/ws`, `/tls/ws`, `/http-path`; nuove chiavi `ws` (`origins`,
  `trustedProxies`, `tls`) e `proxy`.
- **A.1, A.2, A.3, A.5**: Trasporto deciso; sottoinsieme WebSocket proprio in tutti e tre i
  linguaggi, Rust con `sha1` e `rustls` con i relativi accessori (PLANUNG F1); vettori con WS.2.

### 0.85 → 0.86 (fase 4c, passo 4c.6)

- **2**: Rinnovo con `node.invite.renew` (ID 66) nell'ultimo terzo del periodo di validità,
  entrambi i token nel riscatto, rinnovo automatico presso B (PLANUNG EL17, IR1–IR6).
- **7.1**: `node.invite.renew` tra i prefissi del nodo. **13.2**: senza un diritto proprio
  come `node.nat.*`.
- **11.1**: `admin.tokens.remove` cancella anche `.from`. **11.4**: `held/<token-ref>.from`.
- **Appendice C**: `invite-renew-args`, `invite-renew-result`. Appendice B invariata.
- **A.2, A.5**: 4c.6 implementato.

### 0.84 → 0.85 (fase 4c, passo 4c.5)

- **2**: Conferma da parte di una persona con numero di confronto su entrambi i lati e
  controinvito con `back` (PLANUNG EL14, EL15, IC1–IC7).
- **7.1**: `back` è `[root-id, token-result]`; nuovi messaggi (IC1, IC7).
- **11.1**: `admin.invites.pending` (71) e `.confirm` (72); `.accept` con `back-groups`,
  risultato con `sas` e `back` (EL21, IC3, IC5, IC6).
- **Appendice B, C**: `schema.json` esteso; `invite-args`, `invites-accept-result`,
  `invite-pending`.
- **A.2, A.5**: 4c.5 implementato.

### 0.83 → 0.84 (fase 4c, passo 4c.4)

- **2**: Riscatto presso A, accettazione presso B con verifica propria del token, revoca di un
  riscatto (PLANUNG EL9–EL12, EL16, EL18, IE1–IE10).
- **7, 7.1**: `$invite` con ID 7; gli ID da 2^20 a 2^21 − 1 appartengono al protocollo
  (EL22, IE13).
- **8.10**: `$invite` prima dell'ammissione; la scadenza è sospesa durante il riscatto
  (EL12, IE6).
- **9.2**: Limitazioni di frequenza per `$invite` (EL11, IE2). **9.3**: L'audit `invite` viene
  scritto.
- **11.1**: `admin.tokens.put` con `root-id`, `admin.invites.revoke` (70) e `.accept`
  (73) (EL21, IE9–IE11). **11.4**: `held/<token-ref>.root`.
- **14.4**: I riscatti in accesso e cancellazione (EL19, IE12).
- **Appendice B, C**: `manifest.json` e `schema.json` estesi; `invite-args`,
  `invite-result`, `invites-accept-result`, `privacy-export` e `privacy-delete` con
  `invites`.
- **A.2, A.5**: 4c.4 implementato.

### 0.82 → 0.83 (fase 4c, passo 4c.3)

- **2**: Inviti presso l'invitante: root di invito in `invites/root.seed` con ambito
  `invite.groups`, creazione, record di dati senza il codice, contenuto del token, revoca da
  parte del root di invito (PLANUNG EL2, EL4, EL5, EL13, EL18, IA1–IA9).
- **9.3**: Tipo di audit `invite`.
- **11.1**: `admin.invites.ls`, `.create`, `.remove`, `.root` (ID 67, 68, 69, 74).
- **11.4**: Chiave `invite`; cartella `invites/`; l'avvio carica il root di invito prima di
  `revocations/`.
- **Appendice B, C**: `invite.json` (`records`, `invalid_records`), `config.json`,
  `schema.json`, `audit.json` estesi; `invite-record`, `invite-redemption`,
  `invite-create`, `invite-info`, `node-config` con `invite`, `audit-entry` con `invite`.
- **A.2, A.5**: 4c.3 implementato.

### 0.81 → 0.82 (fase 4c, passo 4c.2)

- **8.5**: Root con ambito: per i loro token soltanto le policy di gruppo con
  `allowed_group`, nessun `right`/`right_prefix`, mai `admin.*` (PLANUNG EL3, RB1–RB4).
- **11.1**: `admin.roots.add` con un terzo argomento `groups`, `root-pq-key` può essere
  `null`; `admin.roots.ls` restituisce `root-scope` per i root con ambito.
- **11.4**: Le voci in `roots` possono essere oggetti `{"id", "groups"}`, con percorsi di errore.
- **Appendice B, C**: `authorizer.json`, `config.json`, `schema.json` estesi; `root-scope`,
  `node-config` con oggetti in `roots`.
- **A.2, A.5**: 4c.2 implementato.

### 0.80 → 0.81 (fase 4c, passo 4c.1)

- **2**: Invito `ali1…`: formato, forma rigorosa, al massimo 300 caratteri alla generazione,
  selezione degli indirizzi, link, `code-hash`, `id` e numero di confronto (PLANUNG EL5–EL8,
  EL14, IV1–IV5).
- **Appendice B, C**: `vectors/invite.json`, `invite-payload`.
- **A.2, A.5**: 4c.1 implementato.

### 0.79 → 0.80 (fase 4b, passo 4b.7)

- **A.2, A.5**: 4b.7 implementato, fase 4b collaudata: byte e tempo fino alla connessione tramite
  il relay e fino a quella diretta in tutti i 14 scenari con hole punching (PLANUNG AM1–AM6);
  driver `nattest` con `measure`, contatori con `iptables` nel namespace di A.

### 0.78 → 0.79 (fase 4b, passo 4b.6c)

- **11.4, 13.4**: `/ip6/::/…` ascolta soltanto su IPv6, `/ip4/0.0.0.0/…` soltanto su IPv4, in
  tutti e tre i linguaggi e anche senza hole punching; entrambe le famiglie con due voci
  (PLANUNG J1).
- **13.2**: Candidati soltanto con porte della stessa famiglia (J6); per ogni candidato soltanto
  helper che vedono il nodo dal suo IP, almeno 2, altrimenti non verificato; `private` soltanto
  con almeno un candidato verificato (J5). Port mapping solo IPv4, nessuna apertura automatica
  per IPv6 (J4).
- **13.4**: IPv6 dietro il firewall di un router senza NAT: candidati, indirizzi di privacy,
  famiglie miste (J2, J3, J7).
- **A.2, A.5**: 4b.6c implementato; ambiente Docker con IPv6. Riscontro aperto su B7 e 8.10:
  un nodo che effettua il dial e tace dopo l'handshake viene disconnesso dopo 10 s (A.5).

### 0.77 → 0.78 (fase 4b, passo 4b.6d)

- **11.4, 13.2, 13.4**: `nat` anche singolarmente: `{"observe", "dialback", "punch"}`, le voci
  mancanti valgono `true`; `true`/`false` commutano tutto (PLANUNG Y1–Y5). Senza `punch` niente
  hole punching e nessuna porta condivisa.
- **A.2, A.5**: 4b.6d implementato; 4 nuovi vettori di configurazione.

### 0.76 → 0.77 (fase 4b, passo 4b.6b)

- **13.4**: Modalità di solo dial per implementazioni senza porta condivisa (TS): porta propria
  X senza listener, indirizzo pubblico tramite una sonda da X, candidati prima con X,
  ripetizione dopo RST, sotto Windows uno dopo l'altro (PLANUNG X1–X7); `nodeHolePunch`.
- **A.2, A.5**: 4b.6b implementato; verifica in Docker con TS su entrambi i lati.

### 0.75 → 0.76 (fase 4b, passo 4b.6)

- **8.10**: Le proprie connessioni in uscita non vengono chiuse dopo la scadenza; il
  peer non ammesso riceve `403`.
- **11.4**: `portMapping`.
- **13.2**: Port mapping tramite UPnP-IGD con durata, rinnovo e cancellazione (PLANUNG D7).
- **13.4**: B richiede il proprio IP pubblico prima della risposta (D5); `node.nat.sync` senza
  diritto anche come `NOTIFY`; ascolto su `0.0.0.0` soltanto su IPv4; dial con identità propria
  (`node_dial`, `NodeDial`, `nodeDial`); TS più tardi con modalità di solo dial (4b.6b).
- **A.2, A.3, A.5**: 4b.6 implementato; librerie; verifica in Docker con NAT reale.

### 0.74 → 0.75 (fase 4b, passo 4b.5)

- **13.4**: Hole punching precisato: ID, ruoli, chi vince, regole per i candidati,
  limiti, soltanto tramite un relay, attivazione, Windows (PLANUNG P1–P9).
- **A.2, A.5**: 4b.5 implementato (Go, Rust; TS senza); verifica.

### 0.73 → 0.74 (fase 4b, passo 4b.4)

- **2**: Gli indirizzi relay sono utilizzabili per il dial, dopo tutti quelli diretti.
- **13.3**: Conferma come primo item di `node.relay.reserve`; «uso dei relay»:
  quando prenotare, rinnovare, record, dial (PLANUNG U1–U8).
- **11.4**: `relay.use`.
- **Appendice C**: `admin-status` con `relays`.
- **A.2, A.5**: 4b.4 implementato; verifica.

### 0.72 → 0.73 (fase 4b, passo 4b.3)

- **13.3**: Relay specificato con precisione: attivazione con `"relay": {"serve": true}`,
  ID 63–65, prenotazione per peer ID, codici di errore, inoltro, flusso di byte con item vuoto
  come fine di una direzione, connessione interna senza IP (PLANUNG R1–R9).
- **11.4**: Chiave `relay`.
- **A.2, A.5**: 4b.3 implementato; verifica.

### 0.71 → 0.72 (fase 4b, passo 4b.2)

- **13.2**: Raggiungibilità specificata con precisione: helper, candidati, maggioranza, stato,
  record (PLANUNG E1–E4). Richiamata: 4 al minuto per chiamante, lo stesso indirizzo 1 volta (E6).
- **9.1, 9.2**: Limite per `node.nat.dialback` adeguato.
- **Appendice C**: `admin-status` con `reach` e `addresses`.
- **A.2, A.5**: 4b.2 implementato; il port mapping arriva con l'ambiente di test (4b.6, E7).

### 0.70 → 0.71 (fase 4b, passo 4b.1)

- **13.2–13.4**: I metodi si chiamano `node.nat.*` e `node.relay.*` (prefisso del nodo,
  7.1; PLANUNG N1). `node.nat.observed` (ID 59) e `node.nat.dialback` (ID 60) definiti con
  precisione: forma dell'indirizzo, `null` sul trasporto locale, soltanto `ip4`/`ip6` con
  `tcp`, scadenza 5 s, controlli prima del conteggio.
- **9.2**: al massimo 4 richiamate contemporaneamente.
- **11.4**: Chiave `nat` (predefinito `true`).
- **A.2, A.5**: 4b.1 implementato; verifica.

### 0.69 → 0.70 (vitalità)

- **4**: Vitalità normativa: keepalive su entrambi i lati, durata massima per chiamate e
  NOTIFY, scadenza per l'invio bloccato soltanto con `timeoutS` (pausa consentita), `$ping` in
  presenza di chiamate aperte senza posto tra le proprie chiamate, anche prima dell'ammissione.
- **6.4, 7.1**: `504` e `$ping` non più «previsti».
- **7.2**: `timeoutS` in `$describe`.
- **9.2, 11.4**: Limite `handlerTimeoutS`.
- **A.2, A.5**: Vitalità implementata; verifica.

### 0.68 → 0.69 (chiusura ordinata)

- **6.6** nuovo: chiusura ordinata (svuotare la coda, chiudere la direzione di invio, attendere
  la fine del lato remoto, scadenza); la named pipe, dopo lo svuotamento, si chiude del tutto.
- **11**: `node call` chiude in modo ordinato invece di `$describe` dopo un notify.
- **A.5**: Verifica.

### 0.67 → 0.68 (flussi nel comando)

- **11**: `alligator node call` per tipo: notify, source, sink e duplex con `--in` e
  `--out`, anche con `--balance`.
- **A.5**: Verifica.

### 0.66 → 0.67 (app, passo 4e.5)

- **13.5**: `onChoose`; candidati e carico nell'app.
- **A.5**: Verifica 4e.5.

### 0.65 → 0.66 (comando e interop, passo 4e.4)

- **13.5**: `alligator node call --balance` e `--candidates`; `providerState`.
- **A.5**: Verifica 4e.4 (interop fra tre linguaggi, comando).

### 0.64 → 0.65 (chiamate distribuite, passo 4e.3)

- **7.1**: Un nome non è una prova di provenienza; nel bilanciamento del carico soltanto
  fornitori ammessi.
- **13.5**: Chiamate distribuite nelle librerie (funzioni, opzioni, provenienza di
  `needs` e `idempotent`, RTT, primo messaggio, `only`); ripetizione per i flussi precisata.
- **A.5**: Verifica 4e.3.

### 0.63 → 0.64 (rapporti di carico, passo 4e.2)

- **7.1**: I prefissi `admin.` e `node.` appartengono al nodo; i metodi propri non devono
  iniziare così.
- **13.5**: I rapporti di carico si chiamano `node.load.get` e `node.load.watch` (prima
  `load.get` e `load.watch`), affinché `load` resti un nome libero per le applicazioni.
- **13.5**: ID 57 e 58 come predefiniti; `ram` e `net` in `load` facoltativi; misurazione,
  arrotondamento e quando `node.load.watch` invia, precisati; diritti per `node.load.*`
  precisati; `open` su tutte le connessioni, `max` = `limits.inboundCalls`.
- **11.4**: Chiavi `load` e `hw`; entrambe in `admin.config.get`.
- **A.5**: Verifica 4e.2.

### 0.62 → 0.63 (bilanciamento del carico, passo 4e.1)

- **13.5**: `cpu` in `load` facoltativo (senza misurazione si omette); `hw` vale per la
  connessione; valori sconosciuti definiti con precisione (dotazione, `net.down` compreso,
  non soddisfatta, valori liberi soddisfatti, RAM e rete senza rapporto 0,5); livelli 0–2 con
  un livello apposito per i fornitori al loro limite; estrazione definita con precisione; media
  mobile con peso 0,2; a rotazione sul livello migliore; assegnazione fissa per chiave con
  BLAKE2s-256; procedura dopo i guasti e `429` (5 s); chiavi di versioni successive (sotto
  `must` non soddisfatte, sotto `should` saltate). Nuovi vettori `vectors/balance.json`.
- **A.5**: verifica 4e.1.

### 0.61 → 0.62 (schemi per i moduli, passo 5.7)

- **7.2**: tipo `union` (una fra più forme, `elems`) e `media` per `bytes`
  (formati come tipi di media; indicazione per gli strumenti, il nodo non verifica il
  contenuto). Relative regole di buona formazione e verifica; `vectors/schema.json` esteso.
- **11**: moduli con voci, campi facoltativi e forme, anche per `input`;
  i segreti mascherati, gli ID su richiesta. L'app mostra al centro ciò che appartiene
  all'area di lavoro e, nella panoramica, schede per ogni nodo con valori in tempo reale.
- **13.5, 14.2**: rapporti di carico (`load.*`) disattivati per impostazione predefinita, solo
  su esplicita richiesta del nodo (chiave `load`, prevista); il chiamante usa i valori soltanto
  per la selezione e non li memorizza.
- **A.5**: verifica.

### 0.60 → 0.61 (app desktop, passo 5.7)

- **11**: gli strumenti offrono moduli ricavati dallo schema degli argomenti; i file passano
  attraverso flussi in blocchi fino a 60 KB, i singoli valori bytes fino a 60 KB anche da o
  in file.
- **A.5**: verifica 5.7.

### 0.59 → 0.60 (collaudo della fase 5, passo 5.6)

- **11**: gli strumenti segnalano come «non ammesso» („nicht zugelassen“), con le cause, una
  connessione che il nodo chiude dopo l'handshake; mostrano il proprio peer ID in entrambi
  i profili.
- **A.5**: collaudo nell'app in entrambi i profili.

### 0.58 → 0.59 (distribuzione, passo 5.5)

- **11.5** nuovo: aggiornamenti firmati dell'app (manifest firmato come una revoca,
  `external_aad = "alligator/2 update"`), avvio all'accesso, avvio dei nodi insieme
  all'app, i processi figli terminano con `alligator run` e con l'app.
- **11**: comando `alligator release sign|show|trust`.
- **Appendice C**: `update-payload`.
- **A.3**: NSIS tramite il bundler di Tauri; updater, avvio automatico e job object senza nuovi
  pacchetti.
- **A.5**: passo 5.5 verificato.

### 0.57 → 0.58 (app desktop, passo 5.4: avvio di nodi)

- **11**: l'app avvia i nodi come `alligator run`, ne crea di nuovi e modifica `node.json`;
  i nodi avviati continuano a funzionare a finestra chiusa (icona nell'area di notifica).
- **11.4**: JSON Schema di `node.json` dalla libreria Rust, informativo.
- **A.3**: Tauri con la feature `tray-icon`.
- **A.5**: passo 5.4 verificato.

### 0.56 → 0.57 (app desktop, passo 5.3: firma)

- **11.4**: `admin.roots.add` con `root-pq-key` per un root noto senza chiave
  lo adotta immediatamente (prima solo dopo un riavvio).
- **11**: i ticket da `node.json` omettono gli indirizzi di ascolto con porta 0; l'app firma.
- **11.3**: regola per gli strumenti che tengono in memoria un root sbloccato.
- **A.3**: Monaco 0.58.0 senza involucro React, `dompurify` 3.5.2 tramite `overrides`.
- **A.5**: passo 5.3 verificato.

### 0.55 → 0.56 (app desktop, passo 5.2)

- Nessuna modifica al protocollo. **A.5**: viste in tempo reale e amministrazione verificate
  nell'app.

### 0.54 → 0.55 (app desktop, passo 5.1; chiavi del bilanciamento del carico in inglese)

- **13.5**: tutte le chiavi del bilanciamento del carico sono in inglese come gli altri
  attributi del protocollo: `needs` con `must`/`should`/`important`, `requirement` con `cores`,
  `score`, `free`, `net` con `up`/`down`; formula con `cost` e `power`. Sul filo non cambia
  nulla, perché per questo non esisteva ancora codice.
- **11**: `alligator ui` avvia l'app desktop.
- **A.5**: passo 5.1 verificato.

### 0.53 → 0.54 (cartelle riorganizzate)

- Nessuna modifica al protocollo. Il repository non ha più una cartella `core/`: `spec/`
  (questo file, `PLANUNG.md`, `uebersicht.html`, `vectors/`), `js/`, `go/`, `rust/`,
  `cli/` (comando `alligator`), `interop/`, `examples/`. I percorsi come `vectors/…` in questa
  specifica sono relativi a `spec/`.
- **A.5**: dopo la ristrutturazione verificati tutti i test e l'interop completo.

### 0.52 → 0.53 (comando `alligator` in Rust, app desktop con Tauri)

- **11, A.1, A.2**: `alligator` è un programma Rust e sostituisce la versione TS;
  `alligator run` con `--engine rust|node|go` e `--program`; ogni engine si annuncia
  con una riga JSON.
- **A.2, A.3**: app desktop come app Tauri con React (fase 5), editor di grafi React Flow;
  WebSocket solo per le app puramente da browser, WebTransport più avanti con QUIC.
- **A.3**: `argon2` di Rust per il file del root; codice QR e inserimento nascosto senza
  ulteriori crate.
- **A.5**: versione Rust verificata contro la versione TS e tutti e tre i nodi.

### 0.51 → 0.52 (comando `alligator`)

- **11, 14, A.2**: lo strumento si chiama `alligator` (prima `alligator-admin`); nuovo:
  `alligator run [node.json] [--module datei.ts]…` avvia un nodo.
- **A.2**: corretta la frase sull'ordine (comando, vitalità, gestore delle connessioni).
- **A.5**: `alligator run` verificato.

### 0.50 → 0.51 (verifica degli output, bilanciamento del carico solo su richiesta)

- **9.3**: realizzata la verifica degli output: il chiamato DOVREBBE verificare risultato e
  item rispetto a `result`/`item` (violazione → `ERROR 500` senza testo, la posizione a
  `onHandlerError`); il chiamante PUÒ verificare con `validate` (`$describe` per connessione,
  annullamento con 499). Nuovi vettori `vectors/output.json`.
- **13.5**: bilanciamento del carico solo su richiesta; la chiamata diretta a un peer ID è il
  caso normale; entrambe funzionano per lo stesso metodo, decide il chiamante per ogni
  chiamata. Nome CDDL `load` invece di `last`.
- **4, 6.4, 7.1, A.2**: vitalità prevista su tre livelli (keepalive per ogni trasporto,
  scadenze per chiamata con `ERROR 504`, `$ping` con ID 6 solo con chiamate aperte).
- **A.5**: verifica degli output controllata in tutti e tre i linguaggi; `runNode` in TS.

### 0.49 → 0.50 (admin in tedesco e inglese, previsto il comando `alligator`)

- **11**: `alligator-admin` produce l'output in tedesco o in inglese (lingua di sistema,
  `--lang`); `token revoke --until`; `node methods` elenca funzioni e flussi.
- **8.8**: il campo delle revoche si chiama `until` anche nel codice (byte invariati).
- **A.2**: previsti prima della fase 4b il comando comune `alligator` (`run` e
  amministrazione) e la verifica degli output rispetto a `result`/`item` (9.3).
- **A.5**: catalogo admin verificato.

### 0.48 → 0.49 (Alligator v2, attributi in inglese)

- **Nome**: «Alligator Wire v2» si chiama ora **Alligator v2**; cartella `alligator/core/`,
  modulo Go `alligator`, crate Rust `alligator`, pacchetto JS `@alligator/core`.
- **Stringhe di protocollo**: `"alligator-wire/2 …"` diventa `"alligator/2 …"` (Prologue 4,
  `net` 2, `addr` 2, `revoke` 8.8, `seal` 8.11, `mldsa` 8.11, `mlkem` 1, `pq` 4.1); l'indirizzo
  locale predefinito sotto Windows è `\\.\pipe\alligator-<peer-id>`. Non compatibile con 0.48.
- **Appendice C** in inglese: `admin-status` (`profile`, `metadata-level`, `uptime-s`,
  `connections`), `peer-info` (`address`, `since`, `direction` con `in`/`out`,
  `open-calls`, `end`), `group`, `privacy-export` (`connections`, `keys`), `privacy-delete`
  (`deleted`, `retained`, `log-until`, `revocations`), `token-bundle` (`seal`),
  `audit-entry` (`time-ms`, `kind`), revoca `until`, `description`, `needs` (`must`,
  `should`, `important`), `requirement` (`cores`, `score`, `free`, `net` con `up`/`down`),
  `load` (`net`, `open`), `root-file`, `relay-request` (`from`); indirizzo locale `local`.
- **2**: pkarr solo con relay gestiti in proprio; ricerca a livello mondiale tramite la nostra
  DHT (fase 4d).
- **A.2**: nuova **fase 4c, inviti** subito dopo la fase 4b; la nostra DHT diventa ora
  la fase 4d.
- **A.5**: verificati il cambio di nome e il codice in inglese; adeguato «Ancora aperto».

### 0.47 → 0.48 (pkarr)

- **2**: pkarr definito con precisione: z-base32, pacchetto DNS con TXT `_alligator.<z32>`,
  suddivisione in stringhe di caratteri di 255 byte, firma BEP44 con il tempo in µs, API
  relay `PUT`/`GET /<z32>`, ordine delle verifiche in lettura.
- **11.4**: chiave `pkarr` (elenco dei relay, predefinito vuoto = disattivato) e codice di
  errore `conflict` (pkarr con livello di metadati 2).
- **A.3**: pkarr implementato in proprio invece che con librerie.
- **A.5**: relativi riscontri; restano aperti un relay pubblico e `https://` in Rust.
- **A.2**: fase 4c (DHT propria solo per la propria rete) inserita stabilmente nel piano.

### 0.46 → 0.47 (mDNS)

- **2**: mDNS definito con precisione: interrogazione per `<bid>._alligator._tcp.local` (SRV,
  tre giorni, QU), risposta in unicast con SRV e A/AAAA per `<bid>.local`, TTL 10 s; non più
  alcun record TXT con l'ID oscurato, nessun annuncio; filtro degli indirizzi; regole
  per la lettura.
- **11.4**: chiave `mdns` (predefinito `true`).
- **A.3**: mDNS implementato in proprio invece che con librerie.
- **A.5**: relativi riscontri; restano aperti IPv6 e una vera LAN.

### 0.45 → 0.46 (`$lookup` e record proprio)

- **2**: tabella degli intervalli di indirizzi (anche `0.0.0.0/8`, `localhost`, `*.local`, CGNAT
  pubblico); record proprio da `announce` o `listen`, `ttl` 3600 s, rinnovato dopo ¾;
  quando si contattano indirizzi altrui viene scartato anche `unix`.
- **7.1**: `$lookup`: 400 per argomenti errati; record proprio per ogni peer ammesso,
  record altrui con il diritto `$lookup`; un solo hop e solo su connessioni sulle quali il
  nodo può inviare.
- **11.4**: chiave `announce` (solo in `admin.config.get`).
- **A.5**: relativi riscontri; multiaddr nei peer di test e in admin.

### 0.44 → 0.45 (configurazione, audit, revoche, schemi)

- **7.2**: verifica degli schemi stessi (motivi `schema`, `t`, `key`, `value`, `opt`,
  `missing`); un servizio con uno schema difettoso non viene creato.
- **8.8**: `seq` inizia da 1 e aumenta esattamente di 1; interrogazione a partire dalla `seq`
  senza lacune; gli ID cancellati dopo `until` escono anche dall'authorizer.
- **9.3**: verifica degli item rispetto a `input`, alla prima violazione `400 input…`,
  annullare l'handler.
- **11.4**: chiave `local`; file delle revoche con una terza posizione (`seq` senza lacune);
  i file giornalieri dell'audit log vengono troncati o cancellati.
- **14.3**: pulizia anche senza nuove voci (controllo orario).
- **A.5**: relativi riscontri; JS annulla i restanti tentativi di connessione.

### 0.43 → 0.44 (ML-DSA-65 in Rust, collaudi nel profilo pq)

- **A.3**: ML-DSA-65 in Go `crypto/mldsa`, in Rust `ml-dsa` 0.1.3.
- **4.1**: durante il recupero (`kem-ct-r = null`) l'iniziatore NON DOVREBBE inviare alcun
  `token-ref`.
- **11.1**: `admin.config.set` accetta anche `metadata`.
- **11.4**: leggere i file `.pq` prima di `revocations/`; senza chiave le voci memorizzate
  restano non verificate e vengono verificate non appena arriva la chiave.
- **A.5**: Rust verifica i sigilli e le revoche pq; l'archivio delle revoche apprende la
  chiave ML-DSA dall'authorizer; accesso, revoca e collaudi 3 e 3b anche nel profilo
  `pq` su tutti e tre i linguaggi.

### 0.42 → 0.43 (punti aperti, parte 1)

- **8.7**: le CALL attendono i token dello HELLO (entrambe le modalità, al massimo fino alla
  scadenza); le NOTIFY no.
- **A.5**: forma testuale dei token in Go rigorosa, vettori `token_text`; vettori di revoca
  riproducibili; realizzata la ripetizione della valutazione Datalog dopo un superamento
  del tempo.

### 0.41 → 0.42 (riscontri dal passo 4.4)

- **2**: ticket con forma rigorosa (base32 come il peer ID, spazi bianchi solo all'esterno,
  CBOR deterministico, da 0 a 16 indirizzi, `static-ek` solo `pq`, 1 KB senza
  `static-ek`), dimensioni misurate invece di «circa 2 KB», codice QR in lettere maiuscole
  in modalità alfanumerica e senza `static-ek` (DOVREBBE).
- **Appendice C**: `ticket-payload` con da 0 a 16 indirizzi.
- **A.5**: risultati di 4.4; corretta la verifica di Ed25519 in JS (equazione senza cofattore
  calcolata in proprio, chiavi tenute in memoria); restano aperti: testo dei token Go con bit
  di riempimento, test del codice QR su cellulare, test TS instabili.

### 0.40 → 0.41 (regola Ed25519 nel codice)

- **A.5**: verifica della torsione per peer ID e root ID, `verifyEd25519` in JS (record,
  revoche), nuovi vettori, corpus di fuzzing rigenerato; resta aperto: rendere riproducibile il
  generatore dei vettori di revoca. Il testo normativo è invariato.

### 0.39 → 0.40 (riscontri dal passo 4.3)

- **1**: peer ID e root ID senza componente di torsione; una sola regola per le firme Ed25519
  al di fuori di Noise e Biscuit (RFC 8032 senza cofattore, `s < L`, codifica canonica,
  nella verifica con cofattore in aggiunta R senza componente di torsione).
- **2**: record di indirizzo: forma rigorosa, `seq` ≤ 2^53−1 e `max(jetzt, letzte + 1)`,
  `ttl` da 1 a 7 giorni, validità in ms, dimensione con `static-ek` esatta, archivio con
  risultati ed espulsione, filtro solo al momento della pubblicazione e del contatto.
- **8.8**: revoche secondo la regola Ed25519 di 1.
- **Appendice C**: limiti per `seq` e `ttl` nel record.
- **A.5**: risultati di 4.3; restano aperti: verifica della torsione, R in JS, revoche JS.

### 0.38 → 0.39 (riscontri dal passo 4.2)

- **2**: sottoinsieme multiaddr normativo (codici, regole per i valori, varint minimo,
  al massimo 512 byte, forma testuale canonica secondo la RFC 5952, forme contattabili,
  Happy Eyeballs con sfasamento di 250 ms e annullamento dei restanti tentativi).
- **11.1**: indirizzo del trasporto locale come `/unix/<pfad>`, named pipe sotto Windows.
- **A.3**: multiaddr senza libreria, sottoinsieme proprio.
- **A.5**: risultati di 4.2; restano aperti: annullamento in JS, passaggio dei peer a multiaddr.

### 0.37 → 0.38 (realizzati i punti aperti di 3b.5)

- **A.5**: le connessioni locali senza limiti per IP e `admin.seed` in locale sono nel codice
  (prima «Ancora aperto»). Sul piano normativo invariato (9.2 e 11.1 dalla 0.35).

### 0.36 → 0.37 (riscontri dal collaudo della fase 3b)

- **11.1**: `admin.roots.remove` con root ID non valido `ERROR 400` prima del 404; «Risposte
  identiche» con i campi che necessariamente differiscono fra i nodi.
- **A.5**: risultati del collaudo della fase 3b; restano aperti: revoche, accesso e
  cancellazione su tutti i nodi, collaudo nel profilo `pq`.

### 0.35 → 0.36 (riscontri dal passo 3b.6)

- **14.4**: portata di accesso e cancellazione (per quanto il nodo possieda i dati; i nuovi
  archivi DEVONO esservi inclusi), log su tutte le log-key, l'intero audit log rimane fino alla
  fine del periodo, revoche per i token cancellati, le connessioni aperte restano;
  «La cancellazione non è una revoca».
- **11.1**: ID 55 e 56 per `admin.privacy.*`; risultati secondo l'Appendice C.
- **Appendice C**: `privacy-export`, `privacy-delete`, `token-bundle`.
- **Appendice B**: descrizioni ora per 17 metodi admin.
- **A.5**: risultati di 3b.6; resta aperto l'accesso su tutti i nodi.

### 0.34 → 0.35 (riscontri dal passo 3b.5)

- **9.2, 11.1**: le connessioni sul trasporto locale non contano per i limiti per IP
  (`connectionsPerIp`, `handshakeRate`); finora contavano insieme come un unico indirizzo,
  e molti comandi in successione fallivano in silenzio.
- **11**: come la riga di comando raggiunge un nodo (informativo): destinazione in locale da
  `node.json`, sulla rete con identità e token propri; file di destinazione senza chiave;
  ripetere gli handshake falliti in silenzio (DOVREBBE); valori come JSON e
  `hex:…`.
- **A.5**: risultati di 3b.5; restano aperti i limiti per IP per le connessioni locali e
  l'identità dell'admin in locale.

### 0.33 → 0.34 (riscontri dal passo 3b.4)

- **7.2**: verifica rispetto a uno schema normativa: prima violazione con percorso e motivo,
  ordine fisso (tipo, `enum`, `min`/`max`, figli; chiavi secondo W5), motivi; `str` in
  byte UTF-8; numeri esatti, NaN; `struct` rigoroso, `map` senza schema per le chiavi; `opt`
  nelle tuple solo alla fine; un tipo sconosciuto non corrisponde mai.
- **9.3**: ordine 404 → 400 (kind) → 403 → 400 (schema); forma del messaggio; scartare in
  silenzio una NOTIFY con argomenti errati; «limiti predefiniti senza schema» sostituito dalla
  dimensione di un frame; `input` DOVREBBE essere verificato.
- **11.1**: `$describe` dell'API di amministrazione con schemi (`vectors/schema.json`).
- **Appendice B**: creato `vectors/schema.json`.
- **A.5**: risultati di 3b.4; restano aperti `input` e la verifica degli schemi alla creazione.

### 0.32 → 0.33 (riscontri dal passo 3b.3)

- **3**: named pipe come flusso di byte.
- **8.10**: i peer collegati in locale sono ammessi subito, senza token e senza scadenza.
- **9.2**: le connessioni locali contano come un unico indirizzo per i limiti per IP.
- **9.3**: nell'audit log `ip` è `null` per le connessioni locali.
- **11.1**: trasporto locale normativo: lo stesso handshake (il client verifica il peer ID),
  tutto consentito, la protezione dalla presa di controllo vale solo sulla rete; accesso solo
  per l'utente (Unix `0600`, Windows elenco di accesso con il SID,
  `PIPE_REJECT_REMOTE_CLIENTS`, eccezione Node.js); un doppio avvio fallisce; indirizzo
  predefinito; `adresse` `lokal`.
- **11.4**: i nodi da `node.json` sono in ascolto anche in locale; chiave `local` prevista.
- **A.5**: risultati di 3b.3; restano aperti il socket Unix e la chiave `local`.

### 0.31 → 0.32 (riscontri dal passo 3b.2)

- **8.10**: un peer con soli token non validi dopo la scadenza vede 502, non 403.
- **9.2**: ripetere una volta una valutazione Datalog che termina per motivi di tempo
  (DOVREBBE).
- **11.1**: forma ed errori di tutti i metodi di scrittura, ID 40–54 come prescrizione;
  le modifiche hanno effetto immediato, uno scrittore alla volta; significato di
  `admin.tokens.*` (token propri); chiavi consentite di `admin.config.set`, ha effetto dopo il
  riavvio; protezione dalla presa di controllo con `adminRemote` nell'authorizer. I rimandi
  alla CDDL puntano all'Appendice C.
- **11.4**: chiave `adminRemote` (predefinito `false`), cartella `held/`, scrittura di
  `node.json` e `access.datalog` da parte del nodo, `held/` all'avvio.
- **Appendice C**: `group` (prima `gruppe`), `node-config`.
- **A.5**: risultati di 3b.2; `roots/<root-id>.pq` in parte, restano aperti la ripetizione al
  limite di tempo e `metadata` in `admin.config.*`.

### 0.30 → 0.31 (riscontri dal passo 3b.1)

- **9.2**: limite per l'arretrato di un flusso in tempo reale dell'API di amministrazione
  (1024 item).
- **9.3**: lettura dell'audit log dai file giornalieri, fine danneggiata.
- **11.1**: forma di `admin.status` e `admin.peers` (CDDL `admin-status`,
  `peer-info`), risultato dei flussi, `version` = versione del protocollo, `live`.
- **11.4**: chiave `metadata` in `node.json` (predefinito 1).
- **14.1, 14.2**: `admin.peers` mostra indirizzi IP; l'API di amministrazione solo per i token
  che ne nominano i metodi.
- **Appendice A**: `admin-status`, `peer-info`.
- **A.5**: risultati di 3b.1; `admin.log` legge i file (fatto), `metadata` aperto.

### 0.29 → 0.30 (riscontri dal passo 3b.0)

- **8.10**: la scadenza fino all'ammissione è configurabile (`admissionS`).
- **11.1**: `admin.roots.add` nel profilo `pq` accetta anche la `root-pq-key`.
- **11.4**: limite `admissionS` (1–60 s, predefinito 10); ordine all'avvio (DOVREBBE);
  file dei root rimossi in `revocations/`; chiavi ML-DSA dei root in
  `roots/<root-id>.pq`.
- **A.5**: risultati del passo 3b.0; l'accesso da `node.json` è fatto, resta aperta
  l'archiviazione delle chiavi ML-DSA.

### 0.28 → 0.29 (collaudo della fase 3)

- **8.10**: la scadenza fino all'ammissione viene misurata sul nodo a partire dalla fine
  dell'handshake.
- **A.5**: risultati del collaudo della fase 3 nel profilo `classic` (esempio 8.9, token
  con `!=`, test di sicurezza, scadenza, connessione calda +18 byte); il collaudo nel profilo
  `pq` attende ML-DSA-65 in Rust, l'accesso da `node.json` la fase 3b.

### 0.27 → 0.28 (riscontri dal passo 3.6)

- **9.2**: rate limit dell'audit log (100 al secondo, il resto viene contato).
- **9.3**: formato delle voci, tipi con `detail`, peer e IP; che cosa non entra nel log.
- **11.1**: `since` di `admin.log` in millisecondi.
- **11.4**: cartella `audit/` con file giornalieri e `keys`.
- **14.3**: BLAKE2s con parametro chiave; rotazione e cancellazione della `log-key`;
  notazione e troncamento degli indirizzi IP; periodi «più vecchi di».
- **CDDL**: `audit-entry`.
- **A.5, Appendice B**: risultati del passo 3.6; `vectors/audit.json`; restano aperti il timer
  giornaliero e i file giornalieri danneggiati.

### 0.26 → 0.27 (riscontri dal passo 3.5)

- **7.1**: risultato di `$revocations` (`null` per un root sconosciuto), in modalità chiusa
  solo dopo l'ammissione; codici di errore 400 e 404.
- **8.8**: verifica rigorosa delle voci (DEVE); risultati all'inserimento; risposta a
  `since`; interrogazione per root, non per connessione; limite massimo per interrogazione.
- **8.10**: `$revocations` viene trattenuto fino all'ammissione; la scadenza vale solo
  fino all'ammissione; un token revocato dà 403, la connessione resta aperta.
- **9.2**: limite di 10 000 voci per interrogazione.
- **11.4**: formato dell'archivio delle revoche `revocations/`.
- **CDDL**: nota sulla codifica del payload.
- **A.5, Appendice B**: risultati del passo 3.5; `vectors/revocation.json`; le lacune in
  `seq` restano aperte.

### 0.25 → 0.26 (riscontri dal passo 3.4)

- **7.1**: codici di errore di `$token` e `$present` (400, 404); `$present` risponde
  con `null` dopo la verifica.
- **8.7**: nella presentazione la verifica dell'holder viene per ultima (il token di un altro
  peer non conta); al massimo `tokensPerPeer` riferimenti; l'archivio non è
  affidabile.
- **8.10**: nuova verifica allo scadere del termine; le chiamate trattenute contano per i
  limiti e vengono poi eseguite in ordine; `NOTIFY` prima dell'ammissione scartata;
  è ammesso il peer, non la connessione; la modalità vale in entrambe le direzioni.
- **9.2**: il riscaldamento percorre il cammino delle chiamate vere.
- **11.4**: formato dell'archivio dei token `tokens/`.
- **A.5, Appendice B**: risultati del passo 3.4; caso `holder` nell'authorizer.

### 0.24 → 0.25 (riscontri dal passo 3.3)

- **8.2**: notazione per v3.0 (`===`, `!($a === $b)`, `{…}`, `or`); la verifica preliminare
  controlla tutti i campi Protobuf rispetto a una lista di ammessi per v3.0, perché
  biscuit-auth scrive array in blocchi con versione 3 e Protobuf salta in silenzio i campi
  sconosciuti.
- **8.3**: tempo in secondi interi; mappatura degli argomenti su `arg` (al massimo 16,
  quali valori, quali stringhe); i nomi di metodo fuori dalle regole non producono fact.
- **8.5**: i token valgono per peer, non per connessione; cache per (peer, metodo);
  i rifiuti dovuti a un limite di esecuzione non vengono mai memorizzati; un nuovo token
  svuota la cache del peer, una revoca l'intera cache.
- **8.6, 12.3**: insiemi con `{…}` invece di `[…]`.
- **8.7**: ordine delle verifiche alla presentazione di un token.
- **9.2**: il limite dei fact vale per i fact provenienti dai token (alla libreria ne viene
  passato uno più alto); il limite di passi di biscuit-auth DEVE essere disattivato.
- **A.5, Appendice B**: risultati del passo 3.3; ML-DSA-65 in Go; nuovo file di vettori per
  l'authorizer.

### 0.23 → 0.24 (riscontri dal passo 3.2)

- **1**: rimando al formato del file del seed.
- **7, 8.3**: nomi composti solo da lettere ASCII, cifre e `_ . : / -`, perché le
  classi Unicode dei linguaggi differiscono.
- **8.4**: formato di `access.datalog` (solo `group_right` e `group_prefix`, parser
  proprio, testo canonico, al massimo 10 000 fact).
- **8.11**: un nodo nel profilo `pq` rifiuta in fase di configurazione i root di `classic`.
- **9.2**: rimando ai nomi e agli intervalli dei limiti.
- **11.4** (nuovo): configurazione di un nodo (`node.json`): chiavi, valori predefiniti,
  intervalli, verifica rigorosa, numeri, indirizzi, file del seed, messaggi di errore.
- **A.5, Appendice B**: risultati del passo 3.2; nuovi file di vettori per Biscuit e
  configurazione.

### 0.22 → 0.23 (riscontri dal passo 3.1)

- **7, 8.3**: caratteri e lunghezza dei nomi (lettere, cifre, `_ . : / -`, al massimo
  128 byte); chi emette token rifiuta altri nomi e compone da sé il testo Datalog.
- **8.8**: definiti gli header COSE per le revoche (`{1: -8}`, `{1: -49}` per ML-DSA-65,
  prima Ed25519); `seq` è strettamente crescente; raccomandazione per `until` negli strumenti.
- **8.11**: il sigillo resta valido dopo un'attenuazione.
- **11.2**: `root-pq-key` può mancare nella forma testuale se il destinatario la conosce;
  aggiunte le dimensioni.
- **11.3**: limiti per i parametri KDF in lettura; passphrase di almeno 12 caratteri;
  file con le revoche del root accanto al file della chiave.
- **A.3–A.5**: valori misurati e risultati del passo 3.1; ML-DSA in Go e Rust resta
  aperto.

### 0.21 → 0.22 (riscontri dal passo 3.0)

- **8.2**: la versione di ogni blocco viene verificata direttamente nel Protobuf, è ammessa
  esattamente la 3. Nuova verifica preliminare prima della libreria (dimensione, blocchi,
  versioni), identica in tutte le implementazioni; chi emette token verifica allo stesso modo
  il risultato.
- **8.7**: rimando alla verifica preliminare.
- **9.2**: impostare sempre esplicitamente i limiti della valutazione Datalog; analizzare le
  policy una sola volta e riscaldare l'authorizer all'avvio.
- **A.3**: `biscuit-go` v2.2.3.
- **A.4, A.5**: dimensioni dei token e risultati dello spike; risolti tre punti
  aperti.

### 0.20 → 0.21 (riscontri dal passo 2.8)

- **5**: raggruppare significa: tutto ciò che si produce prima che il runtime torni in attesa
  di input, compresi gli item che un handler invia uno dopo l'altro. In JavaScript un
  microtask non basta per questo. Motivo: TS inviava ogni item singolarmente (100 × `"hi"` =
  100 messaggi, 2401 byte invece di 6 e 709).
- **A.2, A.4**: valore misurato nella fase 2 per i flussi come base per la fase 6; la fase 6
  riceve test di carico fra linguaggi diversi.
- **A.5**: stato della verifica di interop per la fase 2; 429 solo con un interruttore di test;
  budget di byte fra linguaggi diversi solo nella fase 6.

### 0.19 → 0.20 (riscontri dal passo 2.7)

- **4, 5.4 (W6)**: a causa di `pad` un HELLO non è univoco; tutti i campi prima di `pad`
  devono essere canonici. Per il resto vale: ciò che un decoder accetta, l'encoder lo codifica
  negli stessi byte.
- **A.5**: stato del fuzzing e che cosa dovrebbe assumersi una CI sotto Linux.

### 0.18 → 0.19 (riscontri dal passo 2.6)

- **5.2**: a parità di iniziatore resta la connessione più recente. Una connessione in fase di
  smantellamento continua a servire le chiamate in arrivo e si chiude solo dopo un breve
  periodo senza traffico (consigliati 2 s). Anche se le due parti vedono le cose
  diversamente, si finisce comunque con una sola connessione. Pool per peer ID con funzione
  di contatto dell'applicazione, contatto una sola volta.
- **6.5, 9.2**: il budget di byte può stimare la dimensione, viene superato al massimo di un
  messaggio, gli item di chiamate terminate non contano più; tenere piccoli i buffer di
  trasporto; nota per le applicazioni: un budget pieno ferma l'intera connessione.

### 0.17 → 0.18 (riscontri dal passo 2.5r)

- **6**: riga Rust nella tabella per linguaggio (`Input`/`Output` con `input_next` e
  `output_send`, `sink_open`, annullamento tramite `drop`).
- **7**: chi non offre nulla invia l'hash del manifest vuoto; non esiste un hash nullo.
  Le librerie lo impostano come predefinito e segnalano chiaramente un hash errato.

### 0.16 → 0.17 (riscontri dal passo 2.5)

- **6**: tabella per linguaggio (chiamante, forma dell'handler, annullamento); Go chiama
  `Request` la chiamata in ingresso; il crash di un handler esce come `ERROR 500` senza testo
  e va all'hook; il livello inferiore resta accessibile.

### 0.15 → 0.16 (riscontri dal passo 2.4)

- **6**: forma delle librerie (informativo): funzioni libere `call`, `notify`,
  `source`, `sink`, `duplex`; handler uniformemente `(call)` o `(call, in, out)`;
  indirizzamento per nome o ID; annullamento verificato prima di ogni passo di lettura e di
  invio; hook `onHandlerError`.

### 0.14 → 0.15 (riscontri dal passo 2.3)

- **6.5**: una `NOTIFY` conta come chiamata in ingresso aperta finché il suo handler è in
  esecuzione (DEVE); oltre il limite viene ancora scartata in silenzio.
- **6.2**: la fine della connessione annulla gli handler in esecuzione, anche quelli delle
  `NOTIFY`. Risultato ed errore di un handler NOTIFY non vengono mai inviati, ma DOVREBBERO
  essere segnalabili in locale; le chiamate per nome verificano il kind in locale.
- **9.2**: gli handler NOTIFY in esecuzione tengono aperta la connessione (idle timeout).

### 0.13 → 0.14 (riscontri dal passo 2.2)

- **6.3**: «elaborato» significa consegnato all'applicazione; non sono ammessi crediti per
  item soltanto bufferizzati.
- **6.2**: gli item arrivati prima della fine di una chiamata DOVREBBERO ancora andare
  all'applicazione, e solo dopo la fine o l'errore.
- **6.5, 9.2**: il budget di byte di 8 MB per connessione è obbligatorio, perché i soli
  crediti consentono fino a 64 MB.
- **6**: annullamento idiomatico per linguaggio (`AbortSignal`, `context`, `drop`).
- A.5: stato dalla fase 2 (macchina a stati nella connessione, race detector sotto Windows).

### 0.12 → 0.13 (riscontri dal passo 2.1)

- **Appendice E**: ora anche il chiamato ha INPUT_CLOSED; `ITEM` successivo → `ERROR 400`,
  un `DONE` senza il bit di input o un secondo `DONE` vengono ignorati. Aggiunti eventi in
  CLOSED e ABORTING (scartare il risultato dopo l'annullamento, nessun secondo `ERROR`,
  rifiutare in locale l'invio); `CREDIT` dopo 8 item elaborati come riga.
- **6.2**: il chiamato termina la chiamata anche con ingresso aperto; il suo `DONE`
  porta sempre un risultato (anche `null`); ogni `ERROR` del chiamante, qualunque sia il
  codice, viene confermato con `ERROR 499`.
- **6.3**: chi ha crediti e chi conta gli item; nuovi crediti solo per le direzioni aperte;
  crediti e item consentiti saturano a 2^53 − 1.
- Appendice B: `vectors/call-states.json` con 35 casi.

### 0.11 → 0.12 (riscontri dalla fase 1b)

- **Chiavi statiche** (4.1): senza `ek-r` l'iniziatore non invia alcuna `static-ek-i`
  (DEVE; risultano i 9632 byte per il primo contatto). Definito il contenuto di HELLO_R nel
  recupero (`kem-ct`, `kem-ct-i = null`, `static-ek-r`); `static-ek-r` solo dopo
  `kem-ct-r = null`. Indicatore nella cache se il responder conosce `ek-i` (DOVREBBE). Al
  massimo due nuove instaurazioni per richiesta di connessione (anche 9.2). Il responder
  chiude subito una connessione di recupero, senza l'attesa prevista per gli handshake
  falliti.
- Appendice C: lunghezze dei campi ML-KEM, null invece di un bstr vuoto, campi nel recupero.
- A.4: valori misurati nella fase 1b. A.5: chiariti l'incapsulamento con casualità fissa in
  tutti e tre i linguaggi e `rekey_manually` in `snow`. Appendice B:
  `vectors/noise-ik-pq.json` con cinque casi e l'ordine della casualità ML-KEM.

### 0.10 → 0.11 (riscontri dalla fase 1)

- **Valori e codifica** (nuovo 5.4): modello dei valori W1–W8: i numeri in virgola mobile con
  valore intero vengono codificati come interi, forma più breve, NaN `f97e00`, chiavi delle
  mappe solo testo o intero, il decoder rifiuta le codifiche non canoniche, profondità 40,
  campi dei frame al massimo 2^53 − 1. `float` negli schemi accetta interi (7.2). A.3: codec
  proprio invece di librerie CBOR.
- **HELLO** (4): corretta la dimensione nel profilo `classic` dal livello 1: +138 byte per
  messaggio, **498 byte** invece di 496 (1.1, 5.3: handshake +276 byte con `classic`).
  Livello di metadati 3 non valido; `HELLO_R` riporta il livello applicato, uno inferiore è un
  errore di connessione; un livello non supportato fa fallire l'handshake; `pad` di
  byte zero; elenco e `pad` distinguibili dal tipo. Le chiamate del responder attendono il
  via libera all'invio.
- **Manifest** (7): nomi e ID univoci, ordinati in modo stretto, nomi non vuoti e senza
  `$`, ID da 8 a 2^53 − 1; nota sull'ordinamento in JS; manifest vuoto con hash;
  un risultato `$manifest` errato chiude la connessione. `$manifest`/`$describe` con
  argomenti → 400 (7.1).
- **Chiamate** (6): ID del responder a partire da 0; 502 non deve mai essere inviato e per il
  ricevente vale come 500; `message` al massimo 1024 byte; risultato troppo grande o non
  codificabile → 500; i chiamanti tengono aperte al massimo 64 chiamate proprie (6.5). Nessun
  testo di errore interno con 500 (9.3). IPv4 in IPv6 conta come IPv4 (9.2).
- **Padding** (5.3): scelta fissa dei frame `PAD` (uno, altrimenti uno vuoto più il resto),
  i riceventi accettano qualsiasi suddivisione.
- A.4: valori misurati nella fase 1, raggruppamento per linguaggio. Adeguate le appendici
  B e C.

### 0.9 → 0.10

- **Bilanciamento del carico in base alla dotazione** (13.5): i fornitori comunicano in
  aggiunta la loro dotazione `hw` (core CPU e classe di prestazioni, memoria di lavoro, GPU
  con VRAM, classe di prestazioni e interfacce, collegamento di rete), solo in classi
  grossolane senza nomi di modello; `load` riceve `gpu` e `vram`.
- **Fabbisogno di un metodo** (7.2, 13.5): `must` (limite rigido), `should` (limite morbido),
  `important` (quale risorsa è decisiva, anche più di una); la forma della 0.8 resta valida
  e vale come `should`.
  Esempi a seconda del tipo di peer.
- **Selezione** (13.5): filtrare secondo `must`, valutare secondo il collo di bottiglia delle
  risorse importanti, misurare la durata effettiva per fornitore e metodo (a partire da
  5 misurazioni sostituisce la stima), limite massimo per le prestazioni dichiarate.
- Protezione dei dati (14.1): dotazione come metadato; adeguata l'Appendice C.

### 0.9, aggiunta del 2026-12-20

- La misura di confronto con Alligator 1.x viene meno (A.2 fase 6, A.4). Viene misurato
  solo il traffico di Alligator v2.

### 0.8 → 0.9

- **Protezione dei dati** (nuova 14): dati personali nel protocollo, impostazioni predefinite
  (pkarr disattivato, relay solo da un elenco), periodi di conservazione, log pseudonimi con
  chiave a rotazione, troncamento degli indirizzi IP dopo 7 giorni, accesso e cancellazione
  tramite `admin.privacy.export/delete`, registro dei trattamenti, obblighi di notifica,
  trasferimento all'estero. Tiene conto del GDPR e della LPD svizzera.
- Variante JS in TypeScript senza fase di build (Appendice A.1).
- Voci di revoca con `until` (8.8), affinché possano essere cancellate.
- Nessun nome reale nei token (8.3); i log DEVONO essere cancellati dopo 30 giorni (9.3);
  obblighi di notifica in caso di emergenza (9.4); elenco dei relay e nessun log delle
  connessioni sul relay (13.3).

### 0.7 → 0.8

- **Connessioni** (nuova 13):
  - Gestore delle connessioni: instaurazione automatica in base al peer ID (Happy Eyeballs),
    ripristino con attesa crescente, peer permanenti, nessuna ripetizione automatica tranne
    per `idempotent`.
  - Raggiungibilità: port mapping, `nat.observed`, `nat.dialback`.
  - Relay con `relay.reserve/connect/accept`; all'interno una connessione Alligator v2
    completa. Codice Multiaddr `alg-relay`.
  - Hole punching su TCP con `nat.punch`/`nat.sync`.
  - Bilanciamento del carico presso il chiamante per metodi, flussi e `notify`: i fornitori
    comunicano CPU libera, memoria di lavoro e banda (`load.get`, `load.watch`); il chiamante
    sceglie in base al tempo di attesa previsto, al fabbisogno del metodo e al throughput
    misurato.
- Aggiunti `"idempotent"` e `"needs"` in `$describe` (7.2), il codice di errore `503` (6.4), le
  minacce (9.1) e i limiti (9.2).

### 0.6 → 0.7

- **Rimossi i Friends** (8.1, 8.3, 8.5, 8.10, 11.1): i diritti esistono ormai solo tramite
  token. Accesso completo per i propri dispositivi tramite un token con la propria chiave come
  root (scadenza, revoca, sigillo PQ). Senza token sono consentite solo le chiamate sul
  trasporto locale. La policy `friend`, il fact `friend` e `admin.friends.*` vengono meno.
- Gli esempi (8.3, 8.6, 8.9) usano `kontakte.` invece di `friends.` come prefisso dei metodi.
- **Relay, NAT traversal e bilanciamento del carico** (3, Appendice A) diventano componenti
  propri.

### 0.5 → 0.6

- **Schemi degli argomenti** (nuovo 7.2): `$describe` fornisce per ogni metodo schemi per
  argomenti, item e risultato in un piccolo formato CBOR.
- **Amministrazione** (nuova 11): API di amministrazione con prefisso `admin.` che ogni
  implementazione offre; trasporto locale tramite il quale si può configurare un nodo nuovo;
  elenco dei root e impostazioni, per impostazione predefinita, solo in locale. Formato
  testuale per i token (`alt1…`) e file cifrato della chiave del root (Argon2id,
  XChaCha20-Poly1305).
- **Workflow** (nuova 12, **facoltativa e non ancora decisa**): collegare in un grafo metodi
  della rete e offrirli come nuovo metodo `flow.<name>` su un flow host; espressioni in CEL;
  token di flusso con esattamente i diritti necessari; limiti per esecuzione.
- Integrati modello di minaccia (9.1), limiti (9.2), confronto (10) e appendici A–C.

### 0.4 → 0.5

- **Autenticazione PQ dei peer ora anziché in v3** (1, 4.1): chiave statica ML-KEM-768
  derivata dal seed, peer ID di 68 byte con hash della chiave, tre scambi KEM nello HELLO,
  cache e recupero delle chiavi statiche. Handshake di 4720 byte invece di 2502 byte.
- **Root ibridi** (nuovo 8.11): root ID con ML-DSA-65, sigillo PQ sulla firma del blocco
  authority, `$token` fornisce insieme sigillo e chiave; revoche con due firme (8.8). Il piano
  a tappe in 9.6 viene meno; al suo posto si indica ora che cosa è protetto e come.
- **Protezione dei metadati** (nuovo 5.3): livelli 0/1/2 con il livello 1 (padding Padmé)
  come predefinito, frame `PAD` (6.1), HELLO di dimensione fissa, negoziazione tramite i
  bit 0–1 di `features`, traffico di copertura nel livello 2 con un proprio formato del testo
  in chiaro.
- **Discovery** (2): ID mDNS oscurato, voce pkarr cifrata, nessun indirizzo LAN nei record
  distribuiti, facoltativamente `static-ek` in record e ticket, consigliato un seed per rete.
- **Fallimento uniforme** dell'handshake (4), conservazione dei log (9.3), nuovi limiti
  (9.2), modello di minaccia integrato (9.1).

### 0.3 → 0.4

- **Il profilo `pq` è quello predefinito** (1.1, nuovo 4.1): ML-KEM-768 nei payload HELLO,
  chiavi di trasporto ottenute via HKDF mescolando lo Split di Noise, l'hash dell'handshake
  e il segreto ML-KEM. Sostituisce Noise HFS. `classic` resta come opzione.
- **Nuova sezione 9, sicurezza**: modello di minaccia e non obiettivi (9.1), tabella dei
  limiti per connessioni, handshake, byte, token, cache e record (9.2), prescrizioni per le
  implementazioni con verifica degli argomenti, audit log e catena di fornitura (9.3), caso di
  emergenza (9.4), ora (9.5), computer quantistici con piano a tappe per le firme (9.6). Il
  confronto è ora la sezione 10.
- **Modalità chiusa come predefinita** (nuovo 8.10): solo i peer ammessi ricevono
  `$manifest` e `$describe`, altrimenti disconnessione dopo 10 s.
- **Record di indirizzo** (2): `seq` come tempo in ms, scadenza `seq/1000 + ttl`, al massimo
  16 indirizzi e 1 KB, `external_aad`; indirizzi altrui come il loopback non vengono
  contattati. Definita la mappatura pkarr.
- **Revoca** (8.8): `external_aad`, `$revocations` sempre consentito, interrogazione ogni
  15 min, token di al massimo 90 giorni.
- **Authorizer** (8.5, 8.7): precisata la regola per la cache delle decisioni, limiti per la
  valutazione, vengono memorizzati solo token validi.
- **Esempio di attenuazione** (8.6) corretto: i tre check si escludevano a vicenda. Note su
  `!=` e sui letterali di byte (8.2).
- **Ora** (8.3, 9.5) e **Friends** (8.1): aggiunti requisiti.
- **Connessioni doppie** (nuovo 5.2), **chiamate indirizzate in modo errato** (6.2),
  **codici di errore per le applicazioni** a partire da 1000 (6.4).
- **Appendice E**: macchina a stati di una chiamata.
- **Rust fin dall'inizio** (Appendice A): tutti e tre i linguaggi in ogni fase. Novità anche
  in 8.2: i token con blocchi di versione superiore a 3 vengono rifiutati in tutti i linguaggi.

### 0.2 → 0.3

- **ID di chiamata** (6.1, 6.2): un ID diventa libero solo quando il chiamante ha ricevuto
  `DONE` o `ERROR` dal chiamato. Il chiamato conferma un annullamento con
  `ERROR 499`. Questo impedisce che frame in ritardo di una chiamata annullata finiscano
  nella chiamata successiva con lo stesso ID.
- **Errori di connessione** (nuovo 5.1): gli errori senza una chiamata associata chiudono la
  connessione senza ulteriori messaggi. Codice locale 502 per le chiamate aperte.
- **Dimensione dei frame e profondità di annidamento** (5): un frame sta in un messaggio
  Noise; i decoder limitano la profondità. `TCP_NODELAY` consigliato.
- **Verifica delle chiavi** (1, 4): le chiavi non canoniche e di ordine piccolo vengono
  rifiutate, un risultato DH di tutti zeri porta all'interruzione. Nota su `P`/`−P`.
- **Limite per le chiamate aperte** (nuovo 6.5) con il nuovo codice 429.
- **ID riservati** (7.1): 0–7 invece di 0–3. Nuovi: `$describe` (4) e `$present` (5).
  I metodi delle applicazioni iniziano da 8, `echo` nell'esempio ha ora ID 8.
- **Blocco di invio del responder** (4) fino al primo messaggio di trasporto dell'iniziatore.
- **HELLO**: il primo campo è ora `features` (campo di bit, 0) invece del numero di versione.
  Dimensione invariata. Costo del primo `token-ref` corretto in 18 byte.

## Appendice E: macchina a stati di una chiamata

Normativa. Entrambe le parti mantengono uno stato per ogni ID di chiamata. A ogni stato
appartengono i crediti per l'invio e il numero di item che possono ancora essere ricevuti (6.3).
`vectors/call-states.json` verifica le tabelle passo per passo (Appendice B).

**Chiamante**

| Stato | Evento | Azione | nuovo stato |
|---|---|---|---|
| OPEN | invia `ITEM` (solo con bit di input, credito > 0) | credito − 1 | OPEN |
| OPEN | invia `DONE` (solo con bit di input) | ingresso chiuso | INPUT_CLOSED |
| OPEN, INPUT_CLOSED | riceve `ITEM` con bit di output | all'applicazione; più del consentito → inviare `ERROR 400` | invariato o ABORTING |
| OPEN, INPUT_CLOSED | riceve `ITEM` senza bit di output | inviare `ERROR 400` | ABORTING |
| OPEN, INPUT_CLOSED | riceve `CREDIT n` | credito + n (per una direzione inesistente: ignorare) | invariato |
| OPEN, INPUT_CLOSED | riceve `DONE`/`ERROR` | risultato o errore all'applicazione, **ID libero**; anche con ingresso ancora aperto | CLOSED |
| OPEN, INPUT_CLOSED | l'applicazione annulla | inviare `ERROR 499` | ABORTING |
| ABORTING | riceve `ITEM`/`CREDIT` | scartare | ABORTING |
| ABORTING | l'applicazione annulla di nuovo | niente | ABORTING |
| ABORTING | riceve `DONE`/`ERROR` | **ID libero** | CLOSED |
| INPUT_CLOSED, ABORTING, CLOSED | l'applicazione invia `ITEM` o `DONE` | rifiutare in locale | invariato |
| qualsiasi | la connessione termina | 502 in locale (non dopo un proprio annullamento) | CLOSED |

**Chiamato**

| Stato | Evento | Azione | nuovo stato |
|---|---|---|---|
| – | riceve `CALL` | verificare limite (6.5), ammissione (8.10) e diritti (8.5), avviare l'handler; rifiutata → inviare `ERROR` | OPEN o CLOSED |
| OPEN | riceve `ITEM` con bit di input | verificare il credito (troppi → `ERROR 400`, annullare l'handler), all'handler | OPEN o CLOSED |
| OPEN | riceve `ITEM` senza bit di input | inviare `ERROR 400`, annullare l'handler | CLOSED |
| OPEN | riceve `DONE` con bit di input | ingresso chiuso, all'handler | INPUT_CLOSED |
| OPEN | riceve `DONE` senza bit di input | ignorare | OPEN |
| INPUT_CLOSED | riceve `ITEM` | inviare `ERROR 400`, annullare l'handler | CLOSED |
| INPUT_CLOSED | riceve `DONE` | ignorare | INPUT_CLOSED |
| OPEN, INPUT_CLOSED | riceve `CREDIT n` | credito + n (per una direzione inesistente: ignorare) | invariato |
| OPEN, INPUT_CLOSED | riceve `ERROR` (qualsiasi codice) | annullare l'handler, inviare `ERROR 499` | CLOSED |
| OPEN, INPUT_CLOSED | l'handler invia `ITEM` (solo con bit di output, credito > 0) | credito − 1 | invariato |
| OPEN, INPUT_CLOSED | l'handler termina | inviare `DONE` con risultato (anche `null`) oppure `ERROR 500` o codice applicativo | CLOSED |
| OPEN | l'applicazione ha elaborato 8 item | inviare `CREDIT 8` | OPEN |
| CLOSED | frame relativi all'ID diversi da `CALL` | ignorare | CLOSED |
| CLOSED | l'handler termina o invia `ITEM` | scartare il risultato o l'item | CLOSED |
| qualsiasi | la connessione termina | annullare l'handler | CLOSED |
