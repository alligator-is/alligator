<!-- Translation of spec/SPEC.md, draft 0.111, git blob bf37452c9f56bb1db8db00e8bddfd41b35706235. The German original applies. To see what changed in it since: git diff bf37452c9f56bb1db8db00e8bddfd41b35706235 HEAD:spec/SPEC.md -->
# Alligator v2 – Spécification du protocole (version préliminaire 0.111)

Objectif : un RPC pair à pair chiffré avec un **trafic minimal**, implémentable nativement en
Rust, Go et JS/TS sans FFI. Successeur d’Alligator 1.x (secret-handshake +
box-stream + muxrpc + msgpack).

Composants :

| Couche        | Choix                                                        |
|---------------|--------------------------------------------------------------|
| Identité      | Ed25519 + clé ML-KEM-768 statique (profil `pq`), identifiant de pair avec préfixe multicodec, forme textuelle base32 |
| Emplacement   | Multiaddr (binaire dans le protocole)                        |
| Diffusion     | enregistrements d’adresses signés (COSE_Sign1) avec numéro de séquence |
| Handshake     | Noise `IK` (`Noise_IK_25519_ChaChaPoly_BLAKE2s`) ; dans le profil par défaut `pq`, en plus ML-KEM-768 pour la confidentialité **et** l’authentification |
| Encodage      | CBOR (RFC 8949) avec un modèle de valeurs fixe (5.4), frames en séquence CBOR (RFC 8742) |
| Modèle d’appel | une seule primitive : arguments, flux d’entrée/de sortie facultatif, résultat ; plus `notify` |
| Droits        | tokens Biscuit (Datalog v3.0), vérifiés localement, mis en cache par hachage ; roots hybrides avec sceau ML-DSA-65 |
| Métadonnées   | niveaux de padding et trafic de couverture (section 5.3), identifiants masqués dans la découverte |
| Schéma        | CDDL (RFC 8610), voir Annexe C ; schémas des arguments des méthodes dans `$describe` (7.2) |
| Administration | API d’administration, format textuel des tokens, fichier de clé du root (section 11) |
| Connexions    | gestionnaire de connexions, joignabilité, relais, hole punching, répartition de charge (section 13) |
| Protection des données | réglages par défaut, durées de conservation, journaux pseudonymes, accès et effacement (section 14) |
| Workflows     | facultatif, encore ouvert : relier des fonctions en graphe et les proposer comme nouvelle méthode (section 12) |
| Sécurité      | modèle de menace, limites et protection post-quantique à la section 9 |

Les mots-clés DOIT, DEVRAIT et PEUT sont à interpréter comme MUST, SHOULD et MAY dans la RFC 2119.
La compatibilité avec les anciennes clés et adresses d’Alligator n’est **pas** un objectif.

---

## 1. Identité

- Chaque nœud possède une paire de clés Ed25519. Seule la graine de 32 octets est enregistrée
  (droits de fichier `0600`, ou dans le trousseau du système d’exploitation, ou chiffrée par une
  phrase secrète ; format du fichier de graine en 11.4).
- Dans le profil `pq`, chaque nœud possède en plus une **paire de clés ML-KEM-768 statique**
  (FIPS 203). Elle est dérivée de la même graine, il n’y a donc toujours qu’un seul secret :

  ```
  (d ‖ z)  = HKDF(seed, "alligator/2 mlkem", 64 octets)   ; HKDF comme à la section 4.1
  (ek, dk) = ML-KEM-768.KeyGen_internal(d, z)
  ```

  Plus précisément : le HKDF de la spécification Noise avec HMAC-BLAKE2s, chaining key = graine,
  entrée = les octets du label, deux sorties de 32 octets chacune (`d`, puis `z`).
  Vecteurs de test dans `vectors/identity.json`.

  ML-KEM résiste aux chiffrés choisis (IND-CCA2). La clé statique peut donc être réutilisée
  durablement.
- **Identifiant de pair** (binaire), selon le profil :

  | Profil | Structure | Longueur |
  |---|---|---|
  | `classic` | `0xED 0x01` (multicodec ed25519-pub) ‖ clé publique Ed25519 | 34 octets |
  | `pq` | `0x81 0x80 0xC0 0x01` (varint, multicodec `0x300001`) ‖ clé publique Ed25519 ‖ BLAKE2s-256(ML-KEM `ek`) | 68 octets |

  - Le code `0x300001` se situe dans la plage à usage privé de la table multicodec et
    s’applique durablement.
  - Le hachage lie la clé ML-KEM à l’identifiant de pair. Quiconque reçoit une clé statique
    DOIT la vérifier par rapport au hachage.
  - Les autres préfixes DOIVENT être rejetés tant qu’aucun autre procédé n’est spécifié. Le
    préfixe permet un changement ultérieur d’algorithme sans rupture du protocole.
- Un identifiant de pair DOIT être rejeté si la clé publique n’est pas encodée canoniquement
  (`y` ≥ p) ou représente un point de petit ordre. De telles clés donnent, lors du DH X25519,
  un résultat composé uniquement de zéros. Il DOIT aussi être rejeté si la clé a une
  composante de torsion (`[L]A ≠ O`, L étant l’ordre du groupe de base) ; cela vaut également
  pour les identifiants de root (8.11). Une clé `a·B` réellement générée n’en a jamais.
- **Signatures Ed25519** en dehors de Noise et de Biscuit (enregistrements d’adresses 2,
  révocations 8.8) : la vérification suit la RFC 8032 sans cofacteur, `[s]B = R + [k]A`. `s`
  DOIT être inférieur à L, R et A DOIVENT être encodés canoniquement. Une implémentation dont la
  bibliothèque ne vérifie qu’avec cofacteur (p. ex. noble en JS) DOIT en plus exiger que R
  n’ait pas de composante de torsion ; avec la règle sur les clés, toutes prennent alors la même
  décision. R = élément neutre est autorisé (`vectors/address-record.json`, `parse_valid`).
- Les identifiants de pair sont toujours comparés sur tous les octets, jamais via la clé X25519
  dérivée. L’application Edwards → Montgomery ne dépend que de `y`, c’est pourquoi `P` et `−P`
  donnent la même clé X25519. Quiconque détient la clé privée de `P` peut donc aussi se faire
  passer pour `−P`. C’est sans danger, car les deux identifiants ne peuvent appartenir qu’au
  même propriétaire et les tokens sont liés à l’identifiant de pair complet.
- **Forme textuelle** : multibase `b` + base32 (RFC 4648, en minuscules, sans padding),
  56 caractères (`classic`) ou 110 caractères (`pq`). Sans ambiguïté quelle que soit la
  casse. Seule la forme `classic` tient dans un label DNS (≤ 63 caractères). Le protocole n’en a
  pas besoin : pkarr utilise la clé Ed25519, mDNS un identifiant masqué (section 2).
  La forme textuelle n’a pas de somme de contrôle : une faute de frappe ne mène jamais à un autre
  nœud, seulement à une erreur. Environ 15 fautes sur 16 dans la partie Ed25519 sont repérées dès
  la lecture (règles ci-dessus), une faute dans la partie hachage lors de la connexion (4.1).
- Un nœud DEVRAIT utiliser une graine propre à chaque réseau (`appKey`). Sinon, il peut être
  reconnu d’un réseau à l’autre.
- La clé Noise statique est dérivée de la clé Ed25519
  (comme `crypto_sign_ed25519_*_to_curve25519` de libsodium) :
  - privée : `clamp(SHA-512(seed)[0..32])`
  - publique : Edwards → Montgomery (`u = (1+y)/(1−y)`)
  L’usage commun d’une même clé pour Ed25519 et X25519 est considéré comme sûr
  (Thormarker 2021) et il est répandu (libsodium, age).
- Les clés de nœud sont **remplaçables**. La confiance durable est attachée aux clés root des
  tokens Biscuit (section 8). Un changement de clé signifie : émettre un nouveau token et
  révoquer l’ancien.
- Les clés root DEVRAIENT être conservées hors ligne ou dans du matériel. Dans le profil `pq`,
  un root possède en plus une clé ML-DSA-65 (section 8.11). Les YubiKeys ne peuvent détenir que
  la partie Ed25519 ; la partie ML-DSA est conservée chiffrée hors ligne ou dans un HSM avec
  ML-DSA. Un root valable pour plusieurs nœuds NE DOIT PAS résider sur un nœud.
  Pour le cas d’urgence, voir la section 9.4.

### 1.1 Profils

| Profil | Handshake | Taille du handshake |
|---|---|---|
| `pq` (**par défaut**) | `Noise_IK_25519_ChaChaPoly_BLAKE2s` + trois échanges ML-KEM-768 dans les payloads HELLO (section 4.1) | 4720 octets (clé connue), au niveau de métadonnées 1 : 4994 octets |
| `classic` (option) | `Noise_IK_25519_ChaChaPoly_BLAKE2s` | 222 octets, au niveau de métadonnées 1 : 498 octets |

- Un réseau utilise exactement un profil. Le nom du profil figure dans le prologue (section 4),
  c’est pourquoi des nœuds de profils différents ne peuvent pas établir de connexion.
- `pq` protège contre les ordinateurs quantiques, et ce de manière hybride : un attaquant doit
  casser à la fois X25519 et ML-KEM.
  - **Confidentialité**, y compris contre le déchiffrement ultérieur d’un trafic enregistré
    (« harvest now, decrypt later »), avec forward secrecy.
  - **Authentification des deux pairs** au moyen de leurs clés ML-KEM statiques.
  - **Droits** : les roots signent les tokens en plus avec ML-DSA-65 (section 8.11).
- Le surcoût n’intervient qu’à l’établissement de la connexion. Les appels et l’inactivité
  coûtent autant dans les deux profils.
- `classic` n’est destiné qu’aux réseaux dont les liaisons sont très limitées et dont les
  contenus n’ont pas à rester confidentiels pendant des années.
- Dans le profil `classic`, tout est classique (Ed25519/X25519).
- Dans le profil `pq` également, le payload du 1er message (HELLO_I avec l’identifiant de pair de
  l’initiateur) n’est chiffré que de manière classique. Un futur ordinateur quantique pourrait
  donc attribuer des handshakes enregistrés à leurs initiateurs, mais pas déchiffrer le contenu
  de la connexion.

## 2. Adresses et découverte

- La connexion se fait par **identifiant de pair**. Les adresses sont des indications
  remplaçables sur l’endroit où un pair est actuellement joignable. Un pair peut avoir
  plusieurs adresses (IPv4, IPv6, LAN, relais).
- Les adresses sont des **multiaddrs** : sous forme binaire dans le protocole, sous forme de texte
  dans la configuration et les journaux.

  ```
  /ip4/203.0.113.7/tcp/4239
  /ip6/2001:db8::7/udp/4239/quic-v1
  /dns/relay.example.net/tcp/443/tls/ws
  ```

- **Sous-ensemble Multiaddr** (normatif) : en binaire, une multiaddr est une suite de parties
  composées de `varint(Code)` et d’une valeur ; une valeur sans longueur fixe est précédée de
  `varint(Länge)`. Un varint est un LEB128 non signé, encodé de façon minimale et long d’au plus
  9 octets. Une multiaddr comporte au moins une partie et au plus 512 octets. Les codes et noms
  inconnus DOIVENT être rejetés, de même que tout écart par rapport aux règles suivantes, sous
  forme binaire comme sous forme textuelle :

  | Nom | Code | Valeur binaire | Valeur dans le texte |
  |---|---|---|---|
  | `ip4` | `0x04` | 4 octets | décimal `a.b.c.d`, sans zéros en tête |
  | `tcp` | `0x06` | 2 octets, big endian | 0–65535, décimal, sans zéros en tête ni signe |
  | `ip6` | `0x29` | 16 octets | IPv6 sans zone (`%…`) |
  | `dns`, `dns4`, `dns6` | `0x35`, `0x36`, `0x37` | longueur + nom | nom DNS selon LDH : labels de 1–63 caractères composés de lettres, de chiffres et de `-`, pas au début ni à la fin d’un label ; au plus 253 caractères au total, pas de point final |
  | `unix` | `0x0190` | longueur + chemin (UTF-8, commence par `/`, au moins 2 octets, pas de NUL) | le reste du texte à partir de `/` ; uniquement comme dernière partie |
  | `alg-relay` | `0x300003` | longueur + identifiant de pair (valide selon la section 1) | forme textuelle de l’identifiant de pair |
  | `tls` | `0x01c0` | aucune valeur | aucune valeur ; uniquement juste avant `ws` (depuis 0.87) |
  | `ws` | `0x01dd` | aucune valeur | aucune valeur (3.1, depuis 0.87) |
  | `http-path` | `0x01e1` | longueur + chemin : 1–256 octets parmi `A–Z a–z 0–9 - . _ ~ /`, sans `/` au début ni à la fin, pas de `//`, pas de segments `.` et `..` | le même chemin, chaque `/` écrit `%2F` (`%2f` aussi accepté à la lecture, sinon pas de `%`) ; uniquement juste après `ws` (depuis 0.87) |

  - **Forme textuelle canonique** : texte → octets → texte donne toujours la même forme. `ip6`
    s’écrit selon la RFC 5952 : en minuscules, sans zéros en tête, la plus longue suite d’au
    moins deux groupes nuls (à égalité, la première) notée `::` ; IPv4-mapped sous la forme
    `::ffff:a.b.c.d`, sinon sans IPv4 intégrée (`::1.2.3.4` devient `::102:304`).
    Les majuscules, les zéros écrits en entier et l’IPv4 intégrée
    (sans zéros en tête) sont aussi acceptés à la lecture. On signe et on compare toujours la
    forme binaire.
    `/wss` est lu comme abréviation de `/tls/ws` et toujours écrit `/tls/ws` ;
    le code `wss` (`0x01de`) est inconnu en binaire (depuis 0.87).
  - **Ordre de `tls`, `ws`, `http-path`** (depuis 0.87) : `tls` uniquement juste avant `ws`,
    `http-path` uniquement juste après `ws`, `ws` uniquement juste après `tcp` ou `tls`, chacun
    au plus une fois. Les infractions sont invalides, sous forme binaire comme sous forme
    textuelle.
  - **Peuvent être contactées** les formes `<ip4|ip6|dns|dns4|dns6>/tcp/<port>`, `/unix/<pfad>`
    (transport local, 11.1), WebSocket `<ip4|ip6|dns|dns4|dns6>/tcp/<port>/ws` ou
    `…/tcp/<port>/tls/ws`, chacune avec en option `/http-path/<pfad>` (3.1, depuis 0.87), et
    les adresses de relais : chacune de ces formes TCP ou WebSocket suivie de
    `/alg-relay/<peer-id>` (13.3, depuis 0.74 ; via WebSocket depuis 0.87). `dns4` et `dns6`
    ne résolvent respectivement qu’en IPv4 ou IPv6. Les autres formes sont lisibles, mais sont
    ignorées lors de la prise de contact. Un navigateur ne contacte que les formes WebSocket (3.1).
  - **Plusieurs adresses** (Happy Eyeballs, comme dans la RFC 8305) : un initiateur essaie les
    adresses contactables dans leur ordre, les adresses de relais seulement après toutes les
    adresses directes.
    La tentative i commence 250 ms après la tentative
    i−1, ou immédiatement si toutes les tentatives en cours ont échoué. Le premier handshake
    complet avec HELLO l’emporte. Une adresse à laquelle un autre pair répond est un échec
    (Noise IK vérifie la clé statique). Les tentatives restantes DEVRAIENT être annulées ; une
    connexion qui aboutit néanmoins ensuite DOIT être fermée. Exception (depuis 0.108) : si un
    chemin via un relais l’emporte, les tentatives directes déjà lancées PEUVENT se poursuivre
    jusqu’à leur échéance de handshake. Si l’une d’elles réussit, elle est préférée selon 5.2 et
    la connexion via le relais est démantelée (13.1). Le gestionnaire de connexions classe au
    préalable les adresses de ses sources et laisse aux chemins directs plus d’avance sur ceux
    qui passent par un relais (13.1).
  - Les implémentations n’ont pas besoin d’une bibliothèque Multiaddr pour cela. Les codes
    proviennent de la table multicodec (`alg-relay` de la plage à usage privé) ; `unix`
    est compatible avec `go-multiaddr`. Les vecteurs se trouvent dans `vectors/multiaddr.json`.

- **Enregistrement d’adresses** : chaque pair publie ses adresses de façon signée.

  ```
  address-record = COSE_Sign1 (untagged) = [protected, {}, payload, signature]
  protected    = bstr .cbor {1: -8}                       ; alg: EdDSA
  payload      = bstr .cbor [peer-id, seq: uint, [* multiaddr-bytes], ttl: uint, ? static-ek]
  external_aad = "alligator/2 addr"                  ; n’est pas transmis
  signature    = Ed25519(clé de peer-id, Sig_structure)   ; RFC 9052 §4.4
  ```

  - Un destinataire DOIT vérifier la signature avec la clé issue de `peer-id` (règle des
    signatures Ed25519 en 1) et n’accepter un enregistrement que si `seq` est supérieur à celui
    de l’enregistrement stocké.
  - **Uniquement Ed25519, même dans le profil `pq`** : un enregistrement falsifié peut seulement
    diriger vers une fausse adresse (DoS). Le handshake y échoue, car il manque au faussaire la
    clé ML-KEM privée du pair (4.1). Une signature avec ML-DSA-65 demanderait, clé publique
    comprise, un peu plus de 5 Ko et ne tient pas dans une entrée pkarr (1000 octets). Voir 9.6.
  - **Forme stricte** (DOIT, sinon tout l’enregistrement est invalide) : sans tag 18 ; protected
    exactement `a1 01 27` ; unprotected vide ; signature de 64 octets ; enregistrement et
    payload encodés de façon déterministe (identiques à l’octet près après réencodage, un nombre
    sous forme de nombre à virgule flottante est invalide) ; payload de 4 ou 5 éléments ;
    `peer-id` valide selon 1 ; chaque adresse est une multiaddr valide selon le sous-ensemble
    ci-dessus ; `static-ek` uniquement dans le profil `pq`.
  - `seq` est l’heure Unix de création en millisecondes, au plus 2^53−1. Cela survit aux
    redémarrages sans compteur enregistré. Un nœud prend
    `seq = max(jetzt, letzte eigene seq + 1)`, afin qu’une horloge retardée ne rende pas ses
    enregistrements périmés. `ttl` est en secondes, de 1 à 604 800 (7 jours).
    L’enregistrement est valable jusqu’à `seq + ttl·1000` (ms) inclus ; passé ce délai, et si
    `seq` est situé à plus de 5 min (300 000 ms) dans le futur, il DOIT être rejeté.
  - Un enregistrement comporte au plus 16 adresses et, sans `static-ek`, fait au plus 1 Ko :
    sa longueur, diminuée de 1187 octets en présence de `static-ek` (le `static-ek` en tant que
    `bstr`), est d’au plus 1024. Les enregistrements plus grands DOIVENT être rejetés.
  - **Stockage** : par identifiant de pair, l’enregistrement valide ayant le `seq` le plus élevé.
    Résultats lors de l’ajout : `ok`, `known` (exactement cet enregistrement est stocké), `old`
    (`seq` pas supérieur ; à `seq` égal, le premier reste), `expired`, `future`, `invalid`.
    Les enregistrements expirés sont écartés à la lecture. Si le stockage est plein (DEVRAIT
    compter au plus 10 000 entrées), l’entrée qui expire le plus tôt est évincée, à égalité
    celle dont l’identifiant de pair est le plus petit.
  - Un enregistrement peut contenir toute multiaddr valide. Le filtrage a lieu à la publication
    (voir ci-dessous : adresses LAN uniquement via mDNS) et lorsqu’on contacte des adresses
    d’autrui.
  - Dans le profil `pq`, l’enregistrement PEUT contenir la clé ML-KEM statique (`static-ek`,
    1184 octets). La récupération de la clé au premier contact devient alors inutile
    (section 4.1). Le destinataire DOIT la vérifier par rapport au hachage contenu dans
    l’identifiant de pair.
  - Les enregistrements distribués via `$lookup` ou pkarr ne contiennent que des adresses de la
    portée `public` (tableau ci-dessous, y compris les adresses de relais). Les adresses LAN
    (RFC 1918, IPv6 ULA, link-local) ne sont annoncées que via mDNS. Ainsi, un enregistrement
    ne révèle rien sur les réseaux internes.
  - Le `external_aad` sépare ces signatures des autres signatures de la même clé
    (révocations, blocs Biscuit).
- **Portées d’adresses** (normatif, vecteurs `vectors/lookup.json`, 34 cas). C’est la première
  partie de la multiaddr qui est déterminante ; IPv4-mapped (`::ffff:a.b.c.d`) compte comme
  l’adresse IPv4 :

  | Portée | Adresses |
  |---|---|
  | `unspecified` | `0.0.0.0/8`, `::` |
  | `loopback` | `127.0.0.0/8`, `::1`, `localhost` et `*.localhost` (RFC 6761) |
  | `multicast` | à partir de `224.0.0.0` (multicast, `240.0.0.0/4`, broadcast), `ff00::/8` |
  | `lan` | `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `fc00::/7`, `fe80::/10`, `local` et `*.local` |
  | `local` | `unix` |
  | `public` | tout le reste, y compris `alg-relay`, `100.64.0.0/10` (CGNAT) et `fec0::/10` |

- **Enregistrement propre** : ses adresses figurent dans `announce` (11.4) ; sans `announce`, ce
  sont les adresses publiques de `listen`. Un nœud derrière un NAT ou sur `0.0.0.0` indique
  `announce`. `seq = max(jetzt, letzte eigene seq + 1)`, `ttl` DEVRAIT valoir 3600 s. Le nœud
  recrée l’enregistrement lorsque les adresses changent et lorsque ¾ de la `ttl` se sont
  écoulés, et le place aussi dans son propre stockage. `static-ek` n’y figure pas par défaut
  (1187 octets de plus par réponse ; la clé arrive au premier contact, 4.1).
- **Contacter des adresses d’autrui** : les adresses issues d’enregistrements qu’un nœud a reçus
  via `$lookup` ou pkarr DOIVENT être rejetées si elles relèvent des portées `loopback`,
  `unspecified`, `multicast` ou `local` (`unix` désigne toujours la machine locale).
  Sinon, un attaquant pourrait diriger des nœuds vers leurs propres services locaux.
  Les tentatives de connexion par IP de destination DEVRAIENT être limitées (section 9.2).
- **Ticket** (à partager, p. ex. pour le bootstrap, la configuration ou des codes QR) :
  `"alg1" ‖ base32(CBOR [peer-id, [0*16 multiaddr-bytes], ? static-ek])`.
  - base32 comme pour l’identifiant de pair (RFC 4648, sans padding, bits de remplissage à
    zéro) ; il est produit en minuscules, la casse est indifférente à la lecture. Les espaces
    avant et après le ticket sont ignorés, des espaces à l’intérieur le rendent invalide.
  - **Forme stricte** (DOIT, sinon le ticket est invalide) : CBOR déterministe
    (identique à l’octet près après réencodage), tableau de 2 ou 3 éléments, `peer-id` valide
    selon 1, au plus 16 adresses, chacune étant une multiaddr valide selon le sous-ensemble
    ci-dessus, `static-ek` uniquement dans le profil `pq` et correspondant à l’identifiant de
    pair. Sans `static-ek`, les octets CBOR ont une longueur d’au plus 1024 octets (avec
    `static-ek`, diminuée de 1187, comme pour l’enregistrement).
  - Taille (graine 1, une adresse IPv4 et une adresse DNS) : `classic` 115 caractères, `pq` 169,
    `pq` avec `static-ek` 2 068 ; l’identifiant de pair seul 65 ou 120.
  - **Code QR** : le ticket DEVRAIT être encodé en majuscules en mode alphanumérique
    (`ALG1`, A–Z, 2–7 ; 5,5 au lieu de 8 bits par caractère) et sans `static-ek`. La version 5
    ou 7 suffit alors (correction d’erreurs M) ; avec `static-ek`, il faudrait la version 31. Le
    destinataire récupère la clé au premier contact (5).
  - Si un pair peut être trouvé par découverte, l’identifiant de pair seul suffit.
- **Invitation** (depuis 0.81, PLANUNG 68, EL5–EL8, EL14) : un ticket sans `static-ek` plus un
  code à usage unique, une échéance et des drapeaux, à transmettre sous forme de code QR ou de
  lien :
  `"ali1" ‖ base32(CBOR [[peer-id, [0*16 multiaddr-bytes]], code, expires, flags, ? net])`.
  - base32, casse et espaces comme pour le ticket. Le préfixe `ali1`
    indique qu’elle contient un secret ; un lecteur de tickets rejette `ali1`, un lecteur
    d’invitations `alg1`.
  - **Forme stricte** (DOIT) : CBOR déterministe, tableau de 4 ou 5 éléments ; le premier est
    le ticket sous forme de tableau composé exactement de `peer-id` et d’au plus 16 adresses
    (selon les règles du ticket, sans `static-ek` : l’identifiant de pair lie déjà la clé, 4.1) ;
    `code` de 16 octets exactement ; `expires` (heure Unix en secondes) et `flags` des entiers
    jusqu’à 2^53 − 1 ; `net` (l’`appKey`) de 1 à 256 octets UTF-8 ; au plus 1024 octets de CBOR.
    Le profil découle de la longueur de l’identifiant de pair. Seul celui qui consomme
    l’invitation vérifie l’échéance.
  - `flags` : bit 0 `confirm`, bit 1 `mutual`, bit 2 `device` ; les bits inconnus sont
    ignorés et sont conservés au réencodage.
  - **Taille** : les outils et bibliothèques DOIVENT produire des invitations d’au plus
    300 caractères (QR version 10, correction d’erreurs M, mode alphanumérique). Les adresses
    sont ajoutées dans l’ordre des candidats tant que cela tient ; une adresse trop longue est
    sautée. Si l’invitation ne tient pas même sans adresses (p. ex. à cause de `net`), c’est une
    erreur, pas une troncature. Graine 1 : `classic` identifiant de pair seul 104 caractères,
    avec relais 182 ; `pq` identifiant de pair seul 158, avec IPv4 172, avec relais (relais dans
    le profil `pq`) 291.
  - **Lien** : une application place son propre préfixe devant (`meinchat://invite/ali1…`) ;
    la commande et l’application utilisent `alligator://invite/ali1…`. Dans une URL `http(s)`,
    l’invitation figure uniquement dans le fragment après `#`, jamais dans le chemin ni dans la
    requête (ceux-ci seraient envoyés au serveur). À la lecture : si le texte contient `://`,
    c’est la partie après `#` qui vaut, sinon la partie après le dernier `/` ; une URL `http(s)`
    sans `#` est invalide. Le texte seul fonctionne toujours.
  - **Code** : 16 octets issus du CSPRNG. L’invitant n’enregistre que
    `code-hash = BLAKE2s-256(key = code, "alligator/2 invite")` ; `id` = les 8 premiers octets
    de celui-ci en 16 caractères hexadécimaux (listes, journal d’audit).
  - **Nombre de comparaison** : `sas = uint32be(BLAKE2s-256(key = code, "alligator/2 invite sas"
    ‖ peer-id-A ‖ peer-id-B)[0..4]) mod 1 000 000` avec A l’invitant et B le consommateur de
    l’invitation, affiché en six chiffres répartis en deux groupes (`012 345`).
  - Vecteurs : `vectors/invite.json`.
- **Invitations chez l’invitant** (depuis 0.83, PLANUNG 68, EL2, EL4, EL5, EL13, EL18) :
  - Uniquement avec `invite` dans `node.json` (11.4). Le nœud possède alors un **root
    d’invitation** propre : graine dans `invites/root.seed` à côté de `node.json`
    (64 caractères hexadécimaux, `0600`, créée au premier démarrage avec `invite`, jamais
    écrasée), d’où est tiré le root comme en 8.1. Ce n’est pas la clé propre du nœud. Le nœud
    lui fait implicitement confiance, mais seulement en tant que root de portée
    `{"prefixes": [], "groups": invite.groups}`, c’est-à-dire uniquement sur ces groupes
    (8.12, depuis 0.96 ; auparavant 8.5 depuis 0.82) ; il ne figure ni dans `roots` ni dans
    `admin.roots.ls`, et le nœud accepte ses révocations comme celles de tout root (8.8).
    Les autres nœuds l’inscrivent avec `admin.invites.root` et `admin.roots.add`. Sans
    `invite`, le nœud ne charge pas le fichier, mais celui-ci reste en place.
  - **Création** (`admin.invites.create`, 11.1) : le nœud vérifie les entrées, tire le code,
    crée l’enregistrement et renvoie le texte ; ensuite, le code ne peut plus être récupéré.
    Adresses : avec une joignabilité `private` ou `unknown` (13.2), d’abord les relais ayant une
    réservation maintenue (13.3), puis les adresses de son propre enregistrement, puis les
    adresses d’écoute auxquelles il est lié, sauf `0.0.0.0` et `::` (depuis 0.107 ; sans cela,
    un nœud dans le LAN ou sur 127.0.0.1 sans `announce` n’en a aucune), sans doublons, autant
    qu’il en tient dans 300 caractères. `device` active aussi `mutual` ; avec `net` ou `device`,
    l’`appKey` y figure.
  - **Enregistrement** `invites/<id>` (`invite-record`, Annexe C) : `code-hash`, groupes,
    utilisations restantes, `expires`, `valid-s`, `flags`, `anywhere`, date de création,
    note et `net` (chacun `null` si vide) et les consommations ; **jamais le code**.
    CBOR déterministe, écrit au moyen d’un fichier temporaire puis d’un renommage. À la
    lecture, la forme stricte s’applique (identique à l’octet près après réencodage, types et
    longueurs comme dans l’Annexe C) et le nom DOIT être l’`id` du `code-hash` ; tout autre
    enregistrement est ignoré. Si l’invitation est expirée ou épuisée et qu’aucun token issu
    d’une consommation n’est plus valable, le nœud supprime l’enregistrement (au plus tard lors
    de `admin.invites.ls`).
  - **Token** d’une consommation (issu du root d’invitation) : bloc authority dans cet ordre
    `holder(hex:B);`, pour chaque groupe `group("g");`,
    `check if time($t), $t < jetzt + valid-s;` et, sans `anywhere`,
    `check if node(hex:A);` avec l’identifiant de pair de l’invitant. Après l’émission, la
    vérification préalable (8.2), dans le profil `pq` le sceau (8.11). Le nœud signe lui-même
    les révocations avec le root d’invitation (8.8, dans le profil `pq` les deux signatures).
  - **Consommation** (depuis 0.84, PLANUNG EL9–EL12, IE1–IE6) : B se connecte à A (comme en D4,
    dans le profil `pq` avec récupération de la clé statique au premier contact, 4.1) et appelle
    `$invite [code]` (7.1), même avant l’admission. A vérifie dans cet ordre :
    les arguments (`400`), les limitations de débit (9.2, `429`), la recherche du `code-hash`
    avec comparaison en temps constant, l’échéance, les utilisations, la confirmation. Tout refus
    est `ERROR 403` avec le texte `invite` ; seul le journal d’audit indique le motif (9.3).
    Pour une invitation avec `confirm`, A attend la confirmation (voir ci-dessous). Ensuite, A
    émet le token, décompte une utilisation, inscrit la consommation (identifiant de pair, date,
    nombre de comparaison, `until`, token) dans l’enregistrement et répond
    `[root-id, token-result]`. Deux consommations simultanées de la même invitation s’excluent
    mutuellement. Si le même identifiant de pair appelle à nouveau alors que sa consommation
    figure dans l’enregistrement et n’a pas expiré, il récupère son dernier token sans nouvelle
    utilisation, même après l’échéance ou la dernière utilisation (connexion interrompue). Le
    nouveau token est immédiatement considéré comme présenté (8.7) : A le place dans son
    stockage, et B est admis. Pendant l’exécution de `$invite`, l’échéance d’admission est
    suspendue (8.10). Le code ne figure jamais dans le HELLO.
  - **Acceptation** chez B (depuis 0.84, PLANUNG EL16, IE7–IE9 ; `acceptInvite` /
    `AcceptInvite` / `accept_invite`, `admin.invites.accept`) : lire le texte, comparer `net`
    avec sa propre `appKey`, contacter A, `$invite`, puis B vérifie lui-même le
    token : vérification préalable (8.2), signature Ed25519 avec la clé issue de l’identifiant de
    root, dans le profil `pq` `root-pq-key` par rapport au hachage de l’identifiant de root et le
    sceau, `holder` = son propre identifiant de pair.
    B le place dans `held/` avec le fichier d’accompagnement `held/<token-ref>.root` (11.4).
    L’authorizer de B n’apprend pas le root d’invitation : le token ne permet rien chez B.
    Le résultat indique le nombre de comparaison et si A a reçu un contre-token (depuis 0.85).
  - **Confirmation** (depuis 0.85, PLANUNG EL14, IC2–IC5) : avec le bit `confirm`, A attend,
    après avoir vérifié l’échéance, les utilisations et `back`, qu’un humain se prononce, au plus
    110 s (donc dans la limite de l’échéance suspendue, 8.10). La consommation en attente est
    présentée par `admin.invites.pending` et par le hook de la bibliothèque (`onInvite` /
    `OnInvite` / `on_invite`) avec la note, l’identifiant de pair de B, les groupes et le nombre
    de comparaison ; B affiche le même nombre. La première décision (hook ou
    `admin.invites.confirm`) l’emporte. Refus, absence de réponse ou fin de la connexion :
    `ERROR 403` `invite`, audit `declined <id>`, aucune utilisation consommée. Après le oui, A
    relit l’enregistrement et vérifie à nouveau l’échéance et les utilisations. Le même
    identifiant de pair, à nouveau, n’a pas besoin de confirmation.
  - **Contre-invitation** (depuis 0.85, PLANUNG EL15, IC1, IC6, IC7) : si l’invitation a le bit
    `mutual` et que B indique des `back-groups` (1 à 4 groupes parmi ses propres
    `invite.groups`), B émet avec son root d’invitation un token pour A (ces groupes,
    `node` = B, 90 jours), le place dans un enregistrement distinct dans `invites/` (bit
    `mutual`, aucune utilisation, code jamais affiché) et le joint sous la forme
    `back = [root-id, token-result]`. A le vérifie comme `admin.tokens.put` avec identifiant de
    root (holder = A ; erreurs `ERROR 400` `back rejected: <grund>`, sans utilisation) et le
    place après l’émission dans `held/` avec `.root`. Sans le bit, A ignore `back`, et B n’en
    envoie pas. Si la consommation échoue, B révoque immédiatement un contre-token nouvellement
    émis ; après un succès, B l’ajoute pour A à l’authorizer et au stockage, A est aussitôt admis
    sur la connexion et peut appeler les groupes chez B.
  - **Révocation** d’une consommation (depuis 0.84, `admin.invites.revoke`, PLANUNG EL18, IE10) :
    pour chaque token une entrée avec le root d’invitation (`seq` après le plus élevé connu,
    `until` de la consommation), immédiatement dans le stockage et l’authorizer, y compris pour
    les connexions ouvertes ; ensuite, la consommation est retirée de l’enregistrement.
  - **Renouvellement** (depuis 0.86, PLANUNG EL17, IR1–IR6) : `node.invite.renew [? token-ref]`
    (ID 66, kind 0) n’existe que sur un nœud doté de `invite` ; tout pair admis peut l’appeler
    sans droit propre (comme `node.nat.*`, 13.2). A cherche une consommation de l’appelant qui
    n’a pas encore expiré (avec `token-ref`, celle portant ce token, sinon celle arrivée à
    renouvellement qui se termine la première), et ne renouvelle que s’il reste au plus un tiers
    de `valid-s` : `(until − jetzt) · 3 ≤ valid-s`. Sinon `ERROR 403` `no
    redemption` (aussi pour les tokens d’autres roots, après révocation et effacement) ou `not
    due` ; autres arguments `ERROR 400` `[? token-ref]`. Le nouveau token a les mêmes groupes et
    checks, et pour échéance maintenant + `valid-s` ; la consommation conserve le token précédent
    et le nouveau (les plus anciens ont alors expiré) ainsi que le nouveau `until`, de sorte
    qu’une révocation les atteint tous les deux. Il est immédiatement considéré comme présenté
    (8.7), audit `invite` `renew <id>`, résultat `[root-id, token-result]`.
  - **Renouvellement chez B** (depuis 0.86, PLANUNG EL17, IR5, IR6) : lors de l’acceptation, B
    note dans `held/<token-ref>.from` (11.4) de qui et quand il a reçu le token. Toutes les
    10 minutes, B renouvelle chaque token de ce type dont la durée restante est au plus un tiers
    de celle qu’il avait, si une connexion vers le nœud invitant est actuellement ouverte (B ne
    prend pas l’initiative d’une connexion pour cela), au plus une fois par token et par heure. B vérifie le
    nouveau token comme lors de l’acceptation, l’enregistre avec `.root` et `.from` et supprime
    l’ancien. Manuellement : `renewInvites` / `RenewInvites` / `renew_invites`.
  - **Appareils propres** (depuis 0.94, PLANUNG EL23, IG1–IG4) : chaque appareil conserve son
    propre root d’invitation. Une invitation avec le bit `device` (active `mutual`, `net`
    et `anywhere`) exige `back` (sinon `ERROR 400` `device needs back`) ; B a lui-même besoin de
    `invite` et envoie toujours un contre-token avec tous ses propres `invite.groups`,
    sans `check if node`, 90 jours. Après le succès, chacun inscrit dans `roots` l’identifiant de
    root de l’autre avec ses propres `invite.groups` comme portée (comme `admin.roots.add`,
    11.1) et mémorise l’autre appareil dans `invites/devices` (11.4). `$invite` et
    `node.invite.renew` ajoutent `devices`, les identifiants de pair des autres appareils propres
    non perdus (seulement s’il y en a) ; B les écrit dans `held/<ref>.from`.
    Dès qu’il existe des appareils propres, `anywhere` est la valeur par défaut des nouvelles
    invitations.
  - **Renouvellement auprès d’un autre appareil** (depuis 0.94, PLANUNG EL24, IG5, IG11) : si
    l’appelant n’a aucune consommation chez L mais indique `token-ref`, L renouvelle un token
    présenté issu du root d’un appareil propre non perdu, s’il reste au plus un tiers de
    l’échéance la plus longue (90 jours), avec **son** root : les groupes du token, dans la
    mesure où ils figurent dans les `invite.groups` de L, `anywhere`, 90 jours, dans un
    enregistrement distinct. B interroge d’abord le nœud invitant, puis les autres appareils
    issus de `.from`, chacun via une connexion ouverte ; un autre appareil répond avec son
    identifiant de root.
  - **Révocation commune** (depuis 0.94, PLANUNG EL24, IG6, IG10) : après
    `admin.invites.revoke`, chaque appareil propre non perdu reçoit
    `node.devices.revoke [peer-id]` (ID 75) pour chaque pair révoqué qui n’est pas un appareil
    propre ; il révoque toutes les consommations de ce pair (résultat : le nombre
    d’entrées). Seuls les appareils propres non perdus peuvent l’appeler, sinon `ERROR 403`
    `not an own device`. Les notifications ne passent que par des connexions ouvertes (le nœud
    n’ouvre pas de connexion pour cela) : immédiatement, à chaque nouvelle connexion et toutes
    les 10 minutes, au plus 10 s chacune ; un succès ou un `4xx` autre que `429` y met fin,
    sinon elles restent dans `invites/devices`. Manuellement : `syncInvites` / `SyncInvites` /
    `sync_invites`.
  - **Appareil perdu** (depuis 0.94, PLANUNG EL25, IG7, IG8) : `admin.invites.lost [peer-id]`
    (ID 78) sur un autre appareil le marque comme perdu, retire son root de `roots` et de
    `held/` les tokens propres de ce root, révoque toutes les consommations de l’appareil et le
    signale aux autres appareils avec `node.devices.lost [peer-id]` (ID 76 ; chez eux, la même
    chose sans retransmettre le signalement) et à chacun de ses propres contacts avec
    `node.invite.gone [peer-id]` (ID 77). Un contact n’accepte le signalement que si un groupe
    `.from` (nœud invitant avec `devices`, sans `lost`) contient l’appelant et la cible, sinon
    `ERROR 403` `not a device of your inviting node` ; il révoque alors ses consommations de la
    cible (son contre-token) et l’inscrit dans `.from` comme `lost`.
    Ensuite, un appareil perdu ne peut plus rien signaler. Limite : un appareil ne connaît que
    ses propres contacts.
  - Vecteurs : `records` et `invalid_records` dans `vectors/invite.json`.
- **Clé de réseau** pour la découverte masquée : `k_net = BLAKE2s-256(key =
  "alligator/2 net", UTF-8(appKey))`. Elle ne protège que tant que l’`appKey` reste secrète.
- La **découverte** a quatre sources. Le gestionnaire de connexions les interroge en même temps
  (13.1) ; les numéros n’indiquent pas un ordre de priorité :
  1. le carnet d’adresses local (cache des enregistrements d’adresses),
  2. mDNS dans le LAN (seulement avec `mdns`, désactivé par défaut, 11.4 ; vecteurs `vectors/mdns.json`). À la place de l’identifiant de pair figure
     partout un **identifiant masqué**, qui change chaque jour :
     `bid = base32(BLAKE2s-128(key = k_net, "mdns" ‖ peer-id ‖ uint32be(Tag)))` avec
     `Tag = floor(Unix-Zeit / 86400)` (26 caractères, en minuscules). Les personnes extérieures
     sans `appKey` ne voient que des valeurs aléatoires.
     - **Question** : quiconque cherche `P` envoie depuis un port UDP quelconque à
       `224.0.0.251:5353` un message avec un ID aléatoire et trois questions portant sur
       `<bid>._alligator._tcp.local`, type SRV, classe IN avec bit QU : le `bid` d’aujourd’hui,
       d’hier et de demain (dans cet ordre). Sans réponse, il les répète après 1 s et abandonne
       après 3 s.
     - **Réponse** : un nœud ne répond qu’à une question portant sur son `bid` d’aujourd’hui
       (type SRV ou ANY, classe IN ; pas aux réponses, opcodes ≠ 0 ou `TC`), et ce en unicast
       vers l’IP et le port de l’expéditeur (comme « legacy unicast », RFC 6762 6.7) : même
       ID, flags `0x8400`, la question répétée, une entrée SRV avec le port TCP et la cible
       `<bid>.local`, ainsi qu’une entrée A/AAAA pour chacune de ses adresses, TTL 10 s, sans
       compression de noms. Il n’y a aucun nom TXT, PTR ou d’hôte, et aucune annonce non
       sollicitée : qui ne cherche pas déjà le nœud ne voit rien sur le LAN. Un nœud DEVRAIT
       envoyer au plus 20 réponses par seconde.
     - **Adresses** dans les réponses et à la lecture : sans adresses non spécifiées, multicast
       ni IPv6 link-local (non contactables sans zone) ; loopback seulement si la question ou la
       réponse est arrivée par loopback ; sans doublons, au plus 16. Avec `listen` sur `0.0.0.0`
       ou `::`, le nœud indique les adresses de ses interfaces.
     - **Lecture** : messages jusqu’à 9000 octets ; compression de noms uniquement avec des
       pointeurs vers l’avant dans le message ; toute erreur de format (tronqué, octets
       restants à la fin, A/AAAA/SRV de longueur incorrecte, types de label 0x40/0x80) fait
       rejeter le message entier. Est pertinente une réponse avec le même ID, QR, opcode 0,
       RCODE 0 et un SRV pour l’un des trois noms ; les adresses proviennent des A/AAAA de la
       cible SRV.
     - **Interroger avec parcimonie** (depuis 0.100) : un nœud n’interroge que s’il a besoin
       d’une connexion et n’en a aucune d’ouverte (13.1), jamais par avance et jamais au niveau
       de métadonnées 2. Si une recherche reste sans réponse, il ne pose plus de question sur ce
       pair pendant 10 min ; après un changement de réseau (13.1), il en pose de nouveau
       immédiatement.
     - Ensuite, le demandeur contacte les adresses avec l’identifiant de pair : Noise IK vérifie
       la clé, une réponse falsifiée ne coûte qu’une tentative. Il récupère au besoin
       l’enregistrement d’adresses par la connexion (`$lookup`).
  3. pkarr (facultatif, **désactivé par défaut**, 14.2 ; vecteurs `vectors/pkarr.json`) : sous
     pkarr, un pair est trouvé au moyen de la clé publique Ed25519 de son identifiant de pair,
     encodée en z-base32 (52 caractères, alphabet `ybndrfg8ejkmcpqxot1uwisza345h769`, bits de
     remplissage à zéro).
     - **Paquet** : un message DNS (ID 0, flags `0x8400`, sans compression de noms) avec une
       entrée TXT `_alligator.<z32>`, classe IN, TTL 3600 s. Son contenu est le ticket
       **chiffré** sans `static-ek`, avec les mêmes adresses que l’enregistrement propre du nœud
       (uniquement `public`, voir ci-dessus) :
       `base32(nonce ‖ ChaCha20-Poly1305(k, nonce, CBOR [peer-id, [* multiaddr]]))` avec
       `k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id)` et un nonce aléatoire de 12 octets,
       découpé en chaînes de caractères d’au plus 255 octets. Le paquet fait au plus
       1000 octets.
     - **Signature** comme dans BEP44 : Ed25519 du pair sur
       `"3:seqi" ‖ t ‖ "e1:v" ‖ länge ‖ ":" ‖ paket` (nombres en décimal), `t` = heure Unix en
       microsecondes.
     - **Uniquement des relais exploités soi-même** (décidé le 2026-12-21) : un relais fait
       partie du réseau propre, stocke lui-même les entrées et ne les transmet à aucun autre
       service. Pour la recherche mondiale, la DHT propre est prévue (phase 4d, A.2).
     - **Relais** (HTTP comme avec pkarr) : `PUT /<z32>` avec
       `signatur (64) ‖ uint64be(t) ‖ paket`, réponse 2xx (409 : plus ancien que connu) ;
       `GET /<z32>` renvoie la même charge utile ou 404. Les relais figurent dans `pkarr` (11.4).
       Un nœud publie au démarrage, puis à nouveau après ¾ de la TTL.
     - **Lecture** dans cet ordre, toute erreur fait rejeter l’entrée : taille
       (de 72 + 12 à 72 + 1000 octets), signature, date (au plus 5 min dans le futur), DNS
       selon les règles ci-dessus, TXT `_alligator.<z32>` (classe exactement IN, nom sans
       distinction de casse), déchiffrement, ticket (valide, même identifiant de pair, sans
       `static-ek`). Les adresses sont filtrées comme des adresses d’autrui (ci-dessus) ; le
       handshake Noise vérifie ensuite la clé, une ancienne entrée ne coûte qu’une tentative.
     - Seuls restent visibles le fait *que* cette clé publie et *quand* elle le fait, ainsi que,
       pour le relais, les adresses IP de celui qui publie et de celui qui cherche. Au niveau de
       métadonnées 2, pkarr est désactivé.
  4. méthode `$lookup` auprès de pairs connectés, les relais d’abord (7.1, 13.1).

## 3. Framing du transport

- **Flux d’octets** (TCP, socket Unix, named pipe, flux QUIC) : chaque message Noise
  est précédé d’une longueur sur 2 octets (uint16, big endian). Max. 65535 octets.
- **Transports par messages** (WebSocket, WebTransport avec framing de messages) :
  un message Noise par message de transport, sans préfixe de longueur.

### 3.1 WebSocket

Depuis 0.87 (PLANUNG, section « Transport WebSocket », WS1–WS21). WebSocket (RFC 6455) est
le transport pour les navigateurs et pour les réseaux qui ne laissent passer que HTTP(S). Le
handshake (4), HELLO, les frames, l’admission et les limites sont les mêmes que sur TCP ; les
nœuds écoutent et composent, les navigateurs ne font que composer.

- **TLS uniquement là où c’est nécessaire** : Noise protège à lui seul la confidentialité,
  l’intégrité et l’identité ; `/ws` n’a pas de TLS (le masquage n’est pas un chiffrement).
  `/tls/ws` enveloppe Noise dans TLS et sert aux cas suivants : navigateurs sur des pages
  `https://` (mixed content ; les cibles sur loopback fonctionnent aussi avec `/ws`), réseaux
  qui ne laissent passer que TLS sur le port 443, proxys inspectant TLS et camouflage (5.3).
  Noise reste présent là aussi, car TLS ne prouve qu’un nom DNS, pas le peer ID, et se termine
  souvent déjà au reverse proxy. Un nœud DEVRAIT proposer `/tls/ws` derrière un reverse proxy
  qui termine TLS et lui transmet `/ws`.
- **URL** : `ws://` ou `wss://`, hôte issu de `ip4`, `ip6` (entre crochets) ou `dns*`,
  port toujours écrit explicitement, chemin `/` suivi de `http-path` (2), sans `http-path` `/`.
- **Upgrade** (serveur) : exactement une requête par connexion TCP : `GET`, `HTTP/1.1`, `Host`,
  `Upgrade: websocket`, `Connection` avec `upgrade`, `Sec-WebSocket-Version: 13`,
  `Sec-WebSocket-Key` (16 octets en Base64), pas de corps ; en-tête d’au plus 8 Ko et
  64 lignes. Réponse `101` avec `Sec-WebSocket-Accept`. Sinon une réponse courte sans aucune
  indication d’Alligator, puis fermeture : mauvais chemin ou pas d’upgrade `404`, origine
  refusée `403`, sinon `400`. Après la réponse, le serveur DEVRAIT encore lire et jeter pendant
  au plus 1 s avant de fermer (sinon la fermeture avec des octets non lus devient un reset et la
  réponse est perdue ; depuis 0.89). Pas de keep-alive, pas de pipelining. Un listener avec
  `http-path` n’accepte que ce chemin, sans `http-path` n’importe lequel (les proxys
  réécrivent souvent les chemins).
- **Aucune extension, aucun sous-protocole** : le client ne propose ni
  `Sec-WebSocket-Extensions` ni `Sec-WebSocket-Protocol` ; le serveur n’en choisit aucun et
  ignore ceux qui sont proposés. La compression n’apporte rien sur du texte chiffré et
  modifierait les tailles (5.3).
- **Découpage** : un message Noise (y compris ceux du handshake) par message binaire
  (opcode 2), 1–65535 octets, sans préfixe de longueur ; envoyé dans une seule frame avec FIN.
  Sont aussi reçus les messages fragmentés (frames de continuation, avec des frames de contrôle
  intercalées) jusqu’à 65535 octets. Les frames du client sont masquées avec une clé aléatoire
  par frame, celles du serveur ne le sont pas. Erreurs de connexion (5.1) : message texte,
  message vide ou trop grand, bits réservés positionnés, opcode inconnu, frame non masquée vers
  le serveur, frame masquée vers le client.
- **Origine** : le serveur accepte toujours les requêtes sans `Origin` (clients natifs), les
  requêtes avec `Origin` uniquement s’il figure dans `ws.origins` (11.4 ; schéma, hôte et port
  exactement) ou si `"*"` y figure, sinon `403`. L’origine n’est pas une protection d’accès (il
  n’y a pas de cookies, Noise et les tokens décident) ; elle empêche des sites web étrangers de
  diriger les navigateurs de leurs visiteurs vers un nœud.
- **Temps et limites** : l’upgrade compte dans la durée du handshake à partir de l’acceptation
  TCP et dans les limites de 9.2. Un handshake échoué se termine comme sur TCP (4) : fermeture
  silencieuse après 0–1 s, sans frame Close.
- **Vivacité** (4, niveau 1) : keepalive TCP comme pour TCP, là où l’implémentation détient le
  socket, et ping WebSocket : après 30 s sans octets reçus, un côté envoie un ping vide ; si
  rien n’arrive pendant 30 s de plus, il ferme. Les pings reçoivent un pong en réponse (charge
  utile renvoyée, au plus 125 octets) ; plus de 10 pings par seconde constituent une erreur de
  connexion. Le ping traverse les reverse proxies et empêche leur délai d’inactivité d’expirer.
  Les navigateurs ne peuvent pas envoyer de ping ; ils répondent à ceux du nœud et s’appuient
  sur `$ping` (niveau 3) pour leurs propres appels. 0 octet dans le protocole.
- **Fermeture** (6.6) : fermer le sens d’émission = envoyer une frame Close avec le code 1000 ;
  ensuite uniquement recevoir, jusqu’à l’arrivée de la frame Close du côté distant (échéance
  comme en 6.6), puis fermer TCP. Une frame Close reçue reçoit une réponse Close. Fermeture
  brutale et erreurs : fermer TCP sans frame Close.
- **Contre-pression** (6.5) : comme avec TCP, les implémentations natives ne lisent que peu de
  messages en avance. Les navigateurs ne peuvent pas suspendre la lecture ; là, seuls les
  crédits limitent la quantité, et à l’émission le navigateur attend tant que `bufferedAmount`
  dépasse 256 Ko.
- **Derrière des proxys** : si la connexion TCP vient d’une adresse de `ws.trustedProxies`
  (11.4), la dernière entrée de `Forwarded: for=` ou `X-Forwarded-For` vaut comme IP du client
  (limites 9.2, journal d’audit 9.3, `admin.peers`) ; sinon les deux en-têtes sont ignorés.
  Le port du client est alors inconnu : `address` dans `admin.peers` n’est que l’IP (depuis
  0.91).
  De telles connexions ne comptent dans les limites de 9.2 qu’à partir de l’en-tête, toutes les
  autres à partir de l’acceptation TCP (depuis 0.89).
  `node.nat.observed` répond alors `null` (13.2).
- **TLS à la composition** : les clients natifs vérifient le certificat auprès du magasin de
  certificats du système (les CA d’entreprise valent donc aussi), nom issu de `dns*`, ALPN
  `http/1.1` ; la vérification ne peut pas être désactivée (sans vrai certificat, c’est `/ws`
  qui s’applique). **TLS à l’écoute** (PEUT, `ws.tls` en 11.4) : au moins TLS 1.2, ALPN
  uniquement `http/1.1` ; le certificat et la clé sont rechargés sans redémarrage après une
  modification des fichiers, vérifiée avant chaque handshake TLS ; une paire qui ne se laisse
  pas (encore) charger, par exemple parce qu’un seul des deux fichiers est écrit, laisse
  l’ancienne en vigueur (depuis 0.91). Une modification est un contenu modifié, et non une date
  de modification modifiée : les copies conservent la date de leur source, et la date avance par
  pas grossiers.
- **Proxy à la composition** (PEUT) : les clients natifs composent via un proxy HTTP avec
  `CONNECT host:port`, pour toutes les formes TCP et WebSocket ; `proxy` (11.4) dit quel proxy.
  Plus précisément (depuis 0.92) :
  - Avec `proxy: null`, `HTTPS_PROXY` s’applique à TCP et `/tls/ws`, `HTTP_PROXY` à `/ws`,
    chacun aussi en minuscules (les majuscules ont priorité). La valeur est
    `http://host[:port]` ou `host[:port]`, port 80 à défaut ; tout le reste (`https://`,
    utilisateur, chemin) vaut comme absence de proxy.
  - `NO_PROXY` (aussi en minuscules) : entrées séparées par des virgules ou des espaces ; `*`
    exclut tout, sinon une IP, un préfixe `a.b.c.d/n` ou `ip6/n`, ou un nom
    (`example.com` aussi avec ses sous-domaines, `.example.com` uniquement ceux-ci), chacun
    éventuellement avec `:port` ; la casse ne compte pas.
  - Le loopback (`localhost`, `*.localhost`, 127.0.0.0/8, `::1`) ne passe jamais par un proxy.
  - Le client envoie `CONNECT host:port HTTP/1.1` avec `Host` égal à la cible ; l’hôte est
    indiqué comme dans l’adresse, un nom n’est pas résolu par le client lui-même. Une réponse
    2xx ouvre le tunnel, dans lequel suivent TLS, l’upgrade et Noise comme en direct. Toute
    autre réponse, ou des octets après l’en-tête, sont une erreur qui nomme le statut, sans
    attendre davantage ; tout compte dans les 10 s du handshake.
  - Sans authentification auprès du proxy. Cela vaut pour les connexions du nœud (`node.dial`,
    relay) et du client d’administration de la commande et de l’application (là, seulement
    l’environnement), pas pour le hole punching ni le dial-back (13.2).
- **Navigateur** : ne compose que `/ws` et `/tls/ws` (aussi avec `alg-relay`), depuis une page
  `https://` `/ws` uniquement vers le loopback, et n’est qu’initiateur. Il ne détient que sa
  propre clé de pair et des tokens, jamais de fichier root, de clé root ni sa phrase secrète ;
  il obtient les tokens de l’extérieur (invitation, backend de l’application, à la main). Le
  seed ne se trouve par défaut qu’en mémoire (identité jetable) ; si une application a besoin
  d’une identité récurrente, il est stocké dans IndexedDB, chiffré avec une clé AES-GCM non
  exportable de WebCrypto.
  - Fermeture depuis le navigateur (depuis 0.93) : les scripts ne peuvent pas fermer TCP sans
    frame Close et ne peuvent envoyer que les codes 1000 et 3000–4999. En cas d’erreur (message
    texte, message vide ou trop grand), le navigateur ferme donc avec Close 1000 ou sans code ;
    le nœud traite toute frame Close comme la fin du côté distant.
  - Contre-pression à l’émission (depuis 0.93) : si `bufferedAmount` dépasse 256 Ko, le
    navigateur retient les messages suivants et les libère dès que le tampon s’est vidé ;
    sa propre fin suit les messages retenus. La quantité est limitée par les crédits (6.5).
  - Distribution (depuis 0.93) : la bibliothèque devient du `.js` par suppression des types
    (A.1) ; la page charge les paquets `@noble/*` via une import map.
- Non pris en charge : WebSocket sur HTTP/2 (RFC 8441) et HTTP/3 (RFC 9220).

## 4. Handshake (Noise IK)

```
Prologue : "alligator/2" ‖ 0x00 ‖ UTF-8(profile) ‖ 0x00 ‖ UTF-8(appKey)

  <- s                          (l'initiateur connaît le peer ID de la cible)
  ...
  -> e, es, s, ss   + HELLO_I   (1er message)
  <- e, ee, se      + HELLO_R   (2e message)
```

- L’`appKey` sépare les réseaux les uns des autres. Une `appKey` erronée ou un autre profil
  fait déjà échouer le premier message.
- Après 1 round trip, les deux côtés sont authentifiés, et il y a forward secrecy.
- Dans le profil `classic` :
  - `HELLO_I = [features, peer-id, manifest-hash, ? [* token-ref], ? pad]`
  - `HELLO_R = [features, manifest-hash, ? [* token-ref], ? pad]`
- Dans le profil `pq` s’ajoutent des données ML-KEM (section 4.1).
- `features` est un champ de bits (uint) pour les extensions au sein de v2. Les bits inconnus
  DOIVENT être ignorés. Une extension ne s’applique que si les deux côtés positionnent leur bit.
  **Exception : les bits 0–1** sont le niveau de métadonnées souhaité (0–2, section 5.3). La
  valeur 3 est invalide (le handshake échoue). Chaque côté applique au moins le maximum de son
  propre niveau et du niveau souhaité. `HELLO_R` porte le niveau **appliqué** ; si le répondeur
  annonce un niveau inférieur à celui que souhaite l’initiateur, c’est une erreur de connexion
  (5.1). Si un nœud ne prend pas en charge le niveau souhaité, le handshake échoue ; tant que le
  niveau 2 n’est pas mis en œuvre, un nœud NE DEVRAIT PAS le proposer. Les bits sont chiffrés
  et ne coûtent aucun octet supplémentaire. Aucun autre bit n’est défini. La version du
  protocole elle-même figure dans le Prologue : une autre version échoue dès le 1er message.
- **Taille fixe à partir du niveau de métadonnées 1** : la liste des `token-ref` est alors
  obligatoire, et `pad` (bstr) figure à la fin. Sa longueur est choisie de sorte que la charge
  utile encodée soit exactement aussi grande qu’avec 8 `token-ref` et un `pad` vide. Cela est
  atteignable exactement pour tout nombre de tokens (0–8). Le nombre de tokens n’est ainsi plus
  visible. `pad` se compose d’octets nuls ; le destinataire ignore son contenu et sa longueur
  exacte, mais exige à partir du niveau 1 la liste et `pad`. La liste et `pad` se distinguent
  par leur type (array ou bstr), c’est pourquoi au niveau 0 `pad` peut aussi figurer seul.
  Un HELLO n’est donc pas univoque : deux suites d’octets différentes peuvent porter le même
  contenu. C’est sans danger, car le HELLO est chiffré et n’est haché nulle part. Tous les
  champs avant `pad`, ainsi que `pad` lui-même en tant que bstr, DOIVENT être canoniques
  (5.4, W6).
- Le répondeur DOIT vérifier que `peer-id` est valide (section 1) et que
  `toMontgomery(key)` correspond à la clé Noise statique `rs` de l’initiateur.
  Sinon il interrompt la connexion. Par IK, l’initiateur est implicitement lié au
  peer ID attendu.
- Si une opération DH (`ee`, `es`, `se`, `ss`) ne donne que des zéros, la connexion DOIT être
  interrompue.
- **Échec uniforme** : si un handshake échoue chez le répondeur, quelle qu’en soit la raison
  (`appKey` erronée, mauvais profil, mauvais peer ID, clé invalide, limite atteinte), il DOIT
  fermer la connexion sans réponse, après un délai aléatoire compris entre 0 et 1 s. Ainsi,
  personne sans `appKey` ne peut tester quel peer ID se cache derrière une adresse, et les
  raisons ne sont pas distinguables.
- La charge utile du 1er message n’est chiffrée que pour la clé statique du répondeur
  (pas de forward secrecy pour elle) et peut être envoyée à plusieurs reprises
  (replay). Elle ne contient donc que des données publiques. Un replay ne sert à rien à un
  attaquant, car sans la clé privée il ne peut pas déchiffrer la réponse.
- À cause de ces replays, le répondeur ne sait qu’après le **premier message de transport
  valide de l’initiateur** que celui-ci est réellement live (Noise : propriété de destination 4
  pour le message 2, 5 seulement ensuite). Jusque-là, le répondeur NE DEVRAIT PAS envoyer de
  `CALL` ou de `NOTIFY` de sa propre initiative ; un appel de l’application DEVRAIT attendre
  jusque-là plutôt qu’échouer. Cela ne coûte pratiquement rien, car le répondeur ne récupère de
  toute façon les tokens qu’au premier `CALL` de l’initiateur.

Taille dans le profil `classic` sans tokens : message 1 = 32 + 48 + 55 + 16 = **151 octets**,
message 2 = 32 + 19 + 16 = **67 octets**, soit avec les préfixes de longueur **222 octets**.
Le premier `token-ref` coûte 18 octets supplémentaires (en-tête d’array + 17 octets), chaque
suivant 17 octets. À partir du niveau de métadonnées 1, chaque message est plus grand de
138 octets (en-tête d’array, place pour 8 `token-ref` et un `pad` vide : 1 + 136 + 1 octets) :
HELLO_I = 193 octets, HELLO_R = 157 octets, soit au total **498 octets**, indépendamment du
nombre de tokens. (Dans le profil `pq`, la liste est toujours présente ; là, ce sont 137 octets
par message, 4.1.)

Un **repli XX** (peer ID de la cible inconnu) est prévu pour une version ultérieure.

### 4.1 Profil `pq` : confidentialité et authentification hybrides avec ML-KEM-768

Dans le profil `pq` se déroule le même handshake Noise IK. En outre, les deux côtés effectuent
dans les charges utiles HELLO **trois** échanges de clés avec ML-KEM-768 (FIPS 203) : un
éphémère pour la forward secrecy et un vers la clé statique de chaque côté
(section 1) pour l’authentification.

```
HELLO_I = [features, peer-id, manifest-hash, [* token-ref],
           kem-ek,              ; clé éphémère de l'initiateur, 1184 octets
           kem-ct-r / null,     ; Encaps vers la clé statique du répondeur, 1088 octets
           static-ek-i / null,  ; clé statique de l'initiateur, 1184 octets, si nécessaire
           ? pad]               ; à partir du niveau de métadonnées 1 (section 4)
HELLO_R = [features, manifest-hash, [* token-ref],
           kem-ct,              ; réponse à kem-ek, 1088 octets
           kem-ct-i / null,     ; Encaps vers la clé statique de l'initiateur, 1088 octets
           static-ek-r / null,  ; clé statique du répondeur, seulement si nécessaire
           ? pad]
```

**Déroulement**

- L’initiateur génère pour **chaque connexion** une nouvelle paire de clés éphémères
  `(dk-e, kem-ek)`. S’il connaît la clé statique `ek-r` du répondeur, il calcule
  `(ss-r, kem-ct-r) = Encaps(ek-r)`.
- Le répondeur DOIT vérifier `kem-ek` (et le cas échéant `static-ek-i`) selon FIPS 203
  (contrôle de longueur et de module), ainsi que `static-ek-i` par rapport au hash contenu dans
  le peer ID de l’initiateur. Sinon il interrompt. Il calcule
  `(ss-e, kem-ct) = Encaps(kem-ek)`, `ss-r = Decaps(dk-r, kem-ct-r)` et, s’il connaît `ek-i`,
  `(ss-i, kem-ct-i) = Encaps(ek-i)`.
- L’initiateur calcule `ss-e = Decaps(dk-e, kem-ct)` et `ss-i = Decaps(dk-i,
  kem-ct-i)` et efface immédiatement `dk-e`.
- Ensuite, les clés de transport sont dérivées à nouveau :

  ```
  (k1, k2)   = clés des deux CipherStates issus de Noise Split()   ; k1: initiateur → répondeur
  h          = hash de handshake de Noise
  (k1', k2') = HKDF(h, "alligator/2 pq" ‖ k1 ‖ k2 ‖ ss-e ‖ ss-r ‖ ss-i, 2)
  ```

  `HKDF` est la fonction de la spécification Noise (section 4.3) avec BLAKE2s, `h`
  tient le rôle de la chaining key. Les deux CipherStates de transport sont réinitialisés avec
  `k1'` ou `k2'` respectivement et le nonce 0. `k1`, `k2` et tous les `ss` sont effacés.

**Mise en cache et récupération des clés statiques**

- Les clés statiques sont mises en cache par peer ID après avoir été vérifiées par rapport au
  hash contenu dans le peer ID (limite à la section 9.2). Elles proviennent de ce cache,
  d’enregistrements d’adresse ou de tickets (section 2).
- L’initiateur envoie `static-ek-i` s’il connaît `ek-r` et suppose que le répondeur ne connaît
  pas `ek-i` (p. ex. au premier contact), sinon `null`. S’il ne connaît pas `ek-r`, il DOIT
  envoyer `static-ek-i = null` : la connexion ne sert alors qu’à la récupération, et la clé ne
  serait utilisée que dans la suivante.
- L’initiateur DEVRAIT retenir dans le cache s’il sait que le répondeur connaît
  `ek-i` : connue après une connexion dans laquelle `kem-ct-i` était renseigné ; inconnue après
  `kem-ct-i = null`. Une erreur ne coûte qu’un rétablissement de la connexion.
- **L’initiateur ne connaît pas `ek-r`** (récupération) : il envoie `kem-ct-r = null`. Le
  répondeur répond avec `kem-ct` comme toujours, `kem-ct-i = null` et `static-ek-r`, puis
  ferme la connexion. L’initiateur vérifie la clé par rapport au peer ID et selon FIPS 203,
  l’enregistre et établit de nouveau la connexion. Si la clé ne correspond pas, le peer ID est faux
  (p. ex. mal saisi) : l’initiateur ne rétablit pas la connexion et DEVRAIT le signaler à
  l’application comme une erreur distincte, et non comme « injoignable ».
- **Le répondeur ne connaît pas `ek-i`** et ne l’a pas reçue : il répond avec
  `kem-ct-i = null` et `static-ek-r = null` et ferme la connexion. L’initiateur
  rétablit la connexion et envoie alors `static-ek-i`.
- `static-ek-r` ne peut figurer que si `kem-ct-r` était `null` ; sinon HELLO_R est une
  erreur de connexion (5.1).
- Sur une connexion dans laquelle un `kem-ct-r` ou un `kem-ct-i` était `null`, les frames
  NE DOIVENT PAS être envoyées. Elle ne sert qu’à la récupération de la clé. Lors de la
  récupération (`kem-ct-r = null`), l’initiateur DEVRAIT donc n’envoyer aucun `token-ref`
  (17 octets économisés par token). Le répondeur la ferme directement après HELLO_R ; le délai
  aléatoire de la section 4 ne vaut que pour les handshakes échoués.
- Par souhait de connexion, l’initiateur rétablit la connexion au plus **deux fois**
  (récupération de `ek-r`, puis `static-ek-i`). Si le répondeur exige ensuite encore un
  rétablissement, c’est une erreur de connexion (5.1).

**Sécurité**

- **Répondeur authentifié** : les clés de transport dépendent de `ss-r`, et seul connaît
  `ss-r` celui qui possède la clé statique privée du répondeur. Ce que l’initiateur envoie, seul
  le véritable répondeur peut le lire. Tout message que l’initiateur peut déchiffrer provient du
  véritable répondeur.
- **Initiateur authentifié** : de même via `ss-i`. Le répondeur le sait dès que le premier
  message de transport de l’initiateur est valide. C’est de toute façon seulement à ce
  moment-là qu’il peut réagir selon la section 4. Aucun round trip supplémentaire ne s’ajoute
  donc.
- **Hybride** : un attaquant doit casser X25519 (Noise) *et* ML-KEM-768 pour usurper un côté
  ou écouter. Un ordinateur quantique seul ne suffit pas, une faiblesse de ML-KEM seule non
  plus.
- **Forward secrecy** également contre les ordinateurs quantiques via `ss-e` : si une clé
  statique est connue plus tard, le trafic enregistré reste protégé.
- Toutes les données KEM se trouvent dans les charges utiles chiffrées et sont liées au
  handshake via `h`. Un replay du message 1 n’apporte rien, car seul le véritable initiateur
  connaît `dk-e` et `dk-i`.
- Les règles de la section 4 s’appliquent sans changement, y compris le blocage d’émission du
  répondeur.

**Taille** (sans tokens, niveau de métadonnées 0 ; le niveau 1 ajoute 137 octets par message)

| Cas | Message 1 | Message 2 | Total |
|---|---|---|---|
| Les deux clés statiques connues (cas normal) | 2465 | 2251 | **4720 octets** |
| Premier contact, `ek-r` issue d’un enregistrement/ticket, `static-ek-i` envoyée avec | 3651 | 2251 | **5906 octets** |
| Premier contact sans `ek-r` : récupération et rétablissement (2 RTT de plus) | | | **9632 octets** |

**Pourquoi ainsi** : Noise-HFS n’est pas disponible dans les bibliothèques répandues (Go
`flynn/noise`) ou seulement avec l’ancien Kyber (Rust `snow`). Cette solution fonctionne
avec toute bibliothèque Noise qui expose les clés Split et `h`. La part classique de
l’hybride vient déjà de Noise, c’est pourquoi un KEM hybride distinct tel que
X-Wing n’est pas nécessaire. L’authentification par KEM est nettement moins coûteuse que par
signatures (avec ML-DSA-44 des deux côtés, ce serait ~7,4 Ko, avec ML-DSA-65 ~9,2 Ko)
et n’exige pas de signatures PQ chez les pairs.

## 5. Phase de données

- Le texte en clair de chaque message de transport Noise est une **séquence CBOR** d’une
  ou plusieurs frames (max. 65519 octets de texte en clair).
- Une frame DOIT tenir entièrement dans un message Noise. Elle ne doit pas être répartie sur
  plusieurs messages (exception : niveau de métadonnées 2, section 5.3). Une valeur unique est
  ainsi limitée à un peu moins de 64 Ko. Les données plus volumineuses sont transférées en
  parties via un flux (kind 1 à 3).
- Les valeurs et leur encodage sont définis à la section 5.4. Un décodeur DOIT limiter la
  profondeur d’imbrication du CBOR (au moins 32 niveaux DOIVENT être pris en charge,
  les frames plus profondément imbriquées PEUVENT être traitées comme une erreur de
  connexion).
- Les transports à flux d’octets DEVRAIENT désactiver Nagle (`TCP_NODELAY`). Le regroupement
  dans le protocole en assure la fonction.
- Les implémentations DEVRAIENT regrouper les frames qui apparaissent avant que le runtime
  n’attende de nouveau des entrées (au même passage de la boucle d’événements, ou avant le
  prochain write). Tout un burst ne coûte alors qu’une seule fois 18 octets
  (2 octets de longueur + 16 octets de MAC). Cela vaut expressément aussi pour les items qu’un
  handler envoie les uns après les autres en n’attendant à chaque fois que l’envoi : tant qu’il
  y a des crédits et que rien n’arrive du réseau, ils partent ensemble. En JavaScript, un
  microtask ne suffit pas pour cela (entre deux `await` il n’y a que des microtasks) ; on vide
  la file p. ex. avec `setImmediate`.
- Il n’y a **aucun keepalive ni ping dans le protocole**. La vivacité résulte du
  transport (keepalive TCP/QUIC, idle timeout). L’inactivité produit 0 octet.
  Les connexions DEVRAIENT être fermées après un idle timeout et rétablies au
  besoin ; avant la fermeture, un `$goaway` (motif 1, 6.6) part une fois. Seules sont
  maintenues ouvertes les connexions aux relays avec une réservation (13.3) et aux pairs
  permanents (13.1).
- **Vivacité à trois niveaux** (depuis 0.70 ; PLANUNG 66) :
  1. Chaque transport DOIT détecter un pair mort en environ 60 s, à sa manière et sans octets
     dans le protocole : TCP avec keepalive des deux côtés (après 30 s de silence, 3 sondes à
     intervalles de 10 s ; là où le nombre de sondes ne peut pas être réglé, des intervalles
     plus courts, p. ex. sous Windows 10 sondes toutes les 3 s), QUIC avec son délai
     d’inactivité, WebSocket avec ping/pong (3.1) ; le transport local n’a besoin de rien.
  2. Échéances par appel chez l’appelé, indépendamment du transport (9.2) :
     - **Durée maximale** : les appels (kind 0) et les handlers NOTIFY se terminent après
       `limits.handlerTimeoutS` (par défaut 300 s, 0 = jamais). Le nœud annule le handler
       et envoie `ERROR 504` (pour NOTIFY rien ; seul le hook l’apprend). Les flux
       (kind 1–3) n’ont pas de durée totale, car ils peuvent durer longtemps
       (`node.load.watch`, un terminal sur duplex). `"timeoutS"` dans `$describe` (7.2)
       remplace la valeur par défaut, par méthode, pour chaque kind (0 = jamais).
     - **Émission bloquée** : si l’appelé, en envoyant un item, attend des crédits plus
       longtemps que le `timeoutS` de la méthode, l’appel se termine avec `ERROR 504`.
       Uniquement avec `timeoutS`, pas avec la valeur par défaut : un lecteur qui ne donne pas
       de crédits fait une pause (vidéo, téléchargement), et elle peut durer aussi longtemps
       que voulu.
  3. Signes de vie uniquement avec des appels ouverts : si un côté a des appels ouverts (les
     siens ou entrants) et n’a rien reçu depuis 30 s, il appelle `$ping` (ID 6), au plus un à
     la fois. Toute réponse compte, y compris `ERROR` (p. ex. `429`). S’il n’en vient aucune
     pendant 30 s, la connexion est considérée comme perdue : elle se ferme, tous les appels se
     terminent localement avec `502`. Le ping n’occupe aucune place parmi les appels propres
     ouverts (6.5), sinon des flux silencieux pourraient le retenir. `$ping` reçoit toujours
     une réponse, même avant l’admission (8.10) et sans vérification des droits ; après son
     propre `$goaway`, un côté y répond par `ERROR 421` (6.6), ce qui est aussi un signe de vie.
     Au repos, on reste à 0 octet. Cela couvre les relays (13.3 ; le keepalive n’y va que
     jusqu’au relay) et les programmes bloqués dont la machine répond encore aux keepalives. Un
     lecteur en pause mais vivant répond au ping ; la pause reste donc permise. Un
     `node.conn.hold` ouvert (13.1) ne compte pas ici : il ne déclenche pas de `$ping`, afin
     qu’une connexion maintenue reste à 0 octet au repos (depuis 0.102).

### 5.1 Erreurs de connexion

Certaines erreurs ne peuvent être rattachées à aucun appel. Dans ces cas, la connexion DOIT
être fermée **sans autre message** :

- erreur de MAC au déchiffrement d’un message Noise,
- préfixe de longueur ou message plus grand que permis,
- CBOR invalide, type de frame inconnu ou frame non conforme à l’annexe C,
- profondeur d’imbrication dépassée,
- `CALL` avec un ID encore actif chez le destinataire, ou avec la mauvaise parité
  (section 6.1).

`ERROR 400` ne vaut que pour les erreurs à l’intérieur d’un appel. Lorsqu’une connexion se
termine, tous les appels ouverts se terminent **localement** avec le code 502 (section 6.4). Ce
code n’est jamais envoyé.

### 5.2 Connexions en double

S’il existe plusieurs connexions entre deux pairs (p. ex. parce que les deux se sont composés en
même temps ou qu’un chemin direct réussit plus tard), l’une d’elles est **préférée**. Les
nouveaux appels ne passent plus que par elle, les autres sont démantelées. Les deux côtés la
déterminent sans se concerter, selon ces règles, dans l’ordre :

1. Une connexion directe l’emporte sur une connexion via un relay (13.3). Les deux côtés savent
   si leur connexion passe par un relay.
2. Sinon, la connexion dont l’initiateur a le peer ID le plus petit octet par octet l’emporte.
3. Si les deux ont le même initiateur (p. ex. un rétablissement après un changement de réseau),
   la plus récente l’emporte.

- Une connexion sur laquelle un côté a déjà dit `$goaway` (6.6) n’est jamais la connexion
  préférée.
- Les connexions via le transport local (11.1) sont hors de cette règle : elles ne sont pas
  démantelées et n’en évincent aucune autre. L’une d’elles n’est préférée que s’il n’y en a
  aucune par le réseau.
- **Démantèlement** (depuis 0.111) : le côté envoie `$goaway` (6.6), avec le motif 4 quand une
  connexion via un relay cède la place à une connexion directe, sinon avec le motif 2. Les
  appels en cours se terminent normalement. Quand les deux côtés ont dit `$goaway` et qu’aucun
  appel n’est plus ouvert, la connexion se ferme immédiatement ; si aucun `$goaway` ne vient du
  côté distant, seulement après 2 s sans appels ouverts et sans trafic.
- Le côté distant peut encore appeler via la connexion perdante avant d’avoir lu le `$goaway`.
  Cet appel reçoit `ERROR 421`, son handler ne s’est pas exécuté (6.4). Il peut être répété sur
  la connexion préférée ; `nodeCall` le fait de lui-même (13.1).
- **Remarque** : si un programme ouvre avec la même clé deux connexions vers le même nœud
  (p. ex. l’application et la commande avec la même identité), le nœud démantèle l’une d’elles.
  Les nouveaux appels sur celle-ci se terminent par `421` ; qui gère lui-même ses connexions
  appelle alors via l’autre.
- Si, par exception, les deux côtés considèrent des connexions différentes comme préférées
  (p. ex. deux connexions presque simultanées du même initiateur), chacun peut démanteler celle
  que l’autre préfère. Une nouvelle connexion est alors établie au prochain besoin,
  immédiatement pour les pairs permanents (13.1).
- La façon d’atteindre un pair est l’affaire du gestionnaire de connexions (13.1). Un pool sans
  gestionnaire reçoit pour cela une fonction de composition de l’application. Les demandes
  simultanées vers le même pair DEVRAIENT ne composer qu’une fois.

### 5.3 Protection des métadonnées

Même chiffrés, la taille et le moment des messages révèlent beaucoup : `echo("hi")` fait,
sans protection, toujours exactement 26 octets. Un réseau choisit donc un **niveau de
métadonnées**. Il est négocié dans le HELLO (section 4, `features` bits 0–1).

| Niveau | Nom | Protection | Coût |
|---|---|---|---|
| 0 | désactivé | aucune | aucun |
| 1 | **Padding** (**par défaut**) | les tailles sont arrondies, HELLO a une taille fixe | petits messages 26 → 82 octets ; à partir de ~100 octets au plus +11,6 %, le plus souvent 1–3 % ; handshake +276 octets (`classic`) ou +274 octets (`pq`) ; au repos toujours 0 octet |
| 2 | **Constant** | en plus, moments, volume et activité | trafic de couverture tant que la connexion est ouverte, p. ex. 10,2 Ko/s ≈ 900 Mo/jour par sens avec 1024 octets toutes les 100 ms |

**Frame de padding** : `PAD = [6, bytes]` (section 6.1). Le destinataire l’ignore
à tous les niveaux.

**Niveau 1** : chaque message de transport Noise est complété par une ou deux frames `PAD`
jusqu’à la taille cible `Z` (L = longueur des autres frames en clair) :

```
Padmé(n): E = floor(log2 n); S = floor(log2 E) + 1; m = 2^(E − S) − 1
          return (n + m) & ~m
Z = min(65519, max(64, Padmé(L + 3)))
```

Si `Z − L` est inférieur à 3 (seulement juste en dessous de la taille maximale), le padding est
omis. Padmé révèle par la longueur au plus O(log log L) bits (Nikitin et al., 2019). Deux
frames `PAD` sont permises, car certaines tailles, à cause des champs de longueur CBOR, ne
peuvent pas être atteintes exactement avec une seule (`Z − L` = 27 ou 260). L’émetteur DEVRAIT
utiliser une seule `PAD` si elle convient exactement, sinon d’abord une vide (3 octets) puis
une avec le reste ; le contenu est constitué d’octets nuls. Les destinataires acceptent toute
répartition et tout contenu. Les frames `PAD` se trouvent à la fin du message.

**Niveau 2** : chaque côté envoie, à cadence fixe `T`, exactement un message Noise avec
`S` octets de texte en clair, même sans données. Les frames attendent le tic suivant. À ce
niveau, le texte en clair a un format propre :

```
plaintext = uint16be(n) ‖ n octets de données de frames ‖ (S − 2 − n) octets nuls
```

Les données de frames de tous les messages d’un même sens forment ensemble **une** séquence
CBOR. Une frame peut ici s’étendre sur plusieurs messages ; le budget d’octets (9.2)
vaut aussi pour les frames encore incomplètes. Les frames `PAD` ne sont pas nécessaires.

- Valeurs par défaut : `S = 1024`, `T = 100 ms`. Un réseau PEUT fixer d’autres valeurs. Tous
  les nœuds d’un réseau DOIVENT utiliser les mêmes valeurs.
- **Strict** (par défaut) : au plus un message par tic ; le débit est limité à `S/T`.
  **Avec bursts** (configurable) : d’autres messages de taille `S` au cours du même
  tic sont permis. Le volume des gros transferts est alors visible.
- Les connexions aux pairs configurés restent ouvertes en permanence (pas d’idle timeout),
  afin que leur établissement et leur fermeture ne révèlent aucune activité.
- pkarr est désactivé (section 2).

**Camouflage** (indépendant du niveau) : via `/tls/ws` sur le port 443 (3.1), une
connexion ressemble à du HTTPS normal. Sinon, le protocole est reconnaissable aux tailles du
handshake. TLS s’ajoute ici à Noise ; ce double chiffrement n’existe que
là où TLS est nécessaire (3.1).

**Ce qui reste visible** : qui parle avec qui au niveau IP (seuls des relays ou un réseau
d’anonymisation comme Tor le masquent), l’adresse d’un répondeur et donc pratiquement son
identité, et au niveau 1 le premier contact (`static-ek-i` est alors dans le HELLO).

### 5.4 Valeurs et encodage

Toutes les données CBOR du protocole (frames, HELLO, manifeste, enregistrements, résultats)
utilisent le même **modèle de valeurs**. Il garantit que JS (seulement `number`) et Go/Rust
(entiers et nombres à virgule flottante distincts) encodent la même valeur de façon identique ;
sinon les hashes et les comptages d’octets ne concordent pas.

| Règle | Contenu |
|---|---|
| W1 Valeurs | `null`, `false`, `true`, entier, nombre à virgule flottante, octets, texte (UTF-8), array, map. Pas de tags, pas d’`undefined`, pas d’autres valeurs simples. |
| W2 Entiers | de −2^63 à 2^64 − 1, toujours sous la forme la plus courte. |
| W3 Virgule flottante | Les valeurs entières dans la plage des entiers sont encodées comme **entier** (1.0 → `01`). `-0` reste en virgule flottante. Sinon, la forme la plus courte (16, 32 ou 64 bits) qui conserve exactement la valeur ; NaN toujours `f97e00`. |
| W4 Longueurs | Uniquement des longueurs définies sous la forme la plus courte ; pas de longueurs indéfinies. |
| W5 Maps | Clés uniquement texte ou entier, uniques, triées octet par octet selon leur encodage (RFC 8949 §4.2.1). |
| W6 Décodeur | Rejette tout le reste, y compris un encodage non canonique (p. ex. en réencodant et en comparant). Toute erreur dans les frames est une erreur de connexion (5.1). Ce qu’un décodeur accepte, l’encodeur le réencode exactement en les mêmes octets ; la seule exception est le contenu de `pad` dans le HELLO (4). |
| W7 Profondeur | L’array de frames compte comme niveau 1. Les implémentations DEVRAIENT prendre en charge 40 niveaux (au moins 32 DOIVENT l’être). |
| W8 Champs des frames | `id`, `method`, `code` et `n` valent au plus 2^53 − 1, afin que JS les représente exactement comme `number`. Des valeurs plus grandes sont une erreur de connexion. |

Conséquence pour les schémas (7.2) : une valeur de type `float` peut arriver sous forme
d’entier.

## 6. Modèle d’appel : une seule primitive au lieu de quatre types

muxrpc connaît `async`, `source`, `sink` et `duplex` comme des types distincts sur le wire. Ici, il y
a **une structure unique : l’appel**. Il se compose

1. d’arguments,
2. en option d’un **flux d’entrée** (appelant → appelé),
3. en option d’un **flux de sortie** (appelé → appelant),
4. d’un **résultat final** ou d’une **erreur**.

La méthode détermine dans le manifeste les parties que possède un appel (`kind`, champ de bits).
Le format sur le wire est le même pour toutes les sortes :

| kind | Bits            | équivalent muxrpc | Signification                            |
|------|-----------------|-------------------|------------------------------------------|
| 0    | –               | async             | arguments → résultat                     |
| 1    | input           | sink              | arguments + flux d’entrée → résultat     |
| 2    | output          | source            | arguments → flux de sortie + résultat    |
| 3    | input\|output   | duplex            | les deux                                 |
| 4    | notify          | –                 | arguments, **aucune réponse, aucun ID**  |

Par rapport à muxrpc s’ajoutent :
- **un résultat final aussi pour les flux** (par exemple un envoi de fichier qui fournit à la fin
  une somme de contrôle, ou des messages de progression avec un résultat à la conclusion),
- **`notify`** pour les appels sans réponse (fire-and-forget), le message le moins coûteux,
- **un traitement distinct de l’annulation et de la fin** : `DONE` termine normalement, `ERROR`
  annule (dans les deux sens, y compris par l’appelant),
- **un contrôle de flux par appel** au moyen de crédits.

Dans les langages, cela est transposé de manière idiomatique : async iterators en JS, itérateurs
ou channels en Go, `Stream` en Rust. Une annulation par l’application se déclenche de façon tout
aussi idiomatique : `AbortSignal` en JS, `context` en Go, l’abandon (`drop`) en Rust.
En Rust, un handler annulé se termine par l’abandon de son Future ; le nettoyage n’y est possible
que via `Drop`.

**Forme des bibliothèques** (informatif, identique dans les trois langages) :

| | Appelant | Appelé (handler) |
|---|---|---|
| kind 0 | `call(conn, methode, args)` → résultat | `(call) → Ergebnis` |
| kind 4 | `notify(conn, methode, args)`, pas de réponse | `(call)`, résultat rejeté |
| kind 2 | `source(conn, methode, args)` → items et résultat | `(call, in, out) → Ergebnis`, `in` est vide |
| kind 1 | `sink(conn, methode, args, items)` → résultat | `(call, in, out) → Ergebnis`, `out` n’accepte rien |
| kind 3 | `duplex(conn, methode, args)` → envoi, fermeture, items, résultat | `(call, in, out) → Ergebnis` |

- Ce sont des fonctions libres sur la connexion, et non des méthodes d’un objet.
- `methode` est le nom ou l’ID. Grâce au nom, la bibliothèque vérifie le kind
  (6.2) et refuse un appel erroné localement avec 400, sans rien envoyer.
- `in` lit l’entrée jusqu’à son `DONE` ; `out` envoie des items et attend en l’absence de crédit
  (6.3). Le résultat du handler part sous forme de `DONE`, une erreur sous forme de `ERROR`.
- Une annulation de son propre fait (signal, `cancel`, fin d’une boucle, `drop`) envoie
  `ERROR 499`. La lecture et l’envoi vérifient l’annulation avant chaque étape ; les items en
  tampon ne parviennent plus ensuite à l’application. Le résultat d’un appel annulé est
  l’annulation.
- Les items d’un appel ne peuvent être lus qu’une seule fois. Un résultat que personne ne récupère
  ne produit aucun avertissement.
- Les erreurs qui ne vont pas vers le côté distant (handlers de NOTIFY, tout ce qui part sous
  forme de `ERROR 500`) sont signalées par un hook `onHandlerError(methode, fehler)` à des fins de
  journalisation. Un plantage du handler (exception, `panic`) part sous forme de `ERROR 500` sans
  texte et est transmis au hook.
- Le niveau inférieur (appel via l’ID, ouverture d’un flux, envoi ou lecture d’un item isolé)
  reste accessible pour les outils et les tests.

Par langage :

| | Appelant | Handler pour les flux | Annulation |
|---|---|---|---|
| TS | `call(conn, "add", [1, 2])`, `source(…)` est async iterable avec `.result`, `sink(…, iterable)`, `duplex(…)` avec `send`/`close` | `(call, input, output, signal)` | `AbortSignal`, `cancel()`, `break` |
| Go | `Call(ctx, conn, "add", 1, 2)` ; `Source`/`Duplex` renvoient un flux, lu avec `Items(ctx, s)` (`iter.Seq2`), résultat avec `StreamResult` ; `Sink(ctx, conn, m, args, iter.Seq)` | `(ctx, req, in, out)` | `ctx`, `break` |
| Rust | `call(&conn, "add", args)` ; `source`/`duplex` renvoient un flux, lu avec `stream_recv`, résultat avec `stream_result` ; `sink(…, IntoIterator)` ou `sink_open` pour les entrées produites au fur et à mesure | `(call, input, output)` avec `input_next` et `output_send` | `drop` |

- L’appel entrant s’appelle `Call` en TS et en Rust, et `Request` en Go, parce que la fonction
  `Call` y a besoin du nom. En Rust, l’entrée et la sortie du handler s’appellent `Input` et
  `Output`, parce que `send` et `recv` y sont pris par le transport.
- Les méthodes sont passées sous forme de nom ou d’ID (TS `string | number`, Go paramètre de type
  `string | int | uint64`, Rust une enum ou `impl Into`).

### 6.1 Frames

```
NOTIFY = [0, method, args]
CALL   = [1, id, method, args]
ITEM   = [2, id, value]
DONE   = [3, id, ? result]
ERROR  = [4, id, code, ? message]
CREDIT = [5, id, n]
PAD    = [6, bytes]          ; est ignoré (section 5.3)
```

- `method` est l’ID numérique de la méthode, tiré du manifeste de l’appelé.
  Les IDs < 24 coûtent 1 octet.
- `args` est toujours un tableau CBOR.
- L’`id` est attribué par l’appelant. **L’initiateur utilise des IDs impairs, le répondeur des IDs
  pairs** (y compris 0). Chaque côté rattache ainsi chaque frame sans ambiguïté.
- `id`, `method`, `code` et `n` valent au plus 2^53 − 1 (5.4) ; des valeurs plus grandes sont une
  erreur de connexion.
- L’appelant ne libère un ID qu’une fois qu’il a **reçu** de l’appelé `DONE` ou `ERROR` pour cet
  appel. Ce n’est qu’alors qu’il peut le réattribuer. Un `ERROR` émis par lui-même (annulation)
  ne libère pas l’ID. L’appelant DEVRAIT réutiliser de préférence les petits IDs libres, afin
  qu’ils coûtent 1 octet.

### 6.2 Déroulement d’un appel

- L’appelant envoie `CALL`.
  - Si la méthode n’a **pas** de bit input, la direction appelant → appelé est de ce fait
    fermée.
  - Avec le bit input, l’appelant envoie des `ITEM` et ferme à moitié sa direction avec `DONE`
    (sans résultat).
- Si le bit output est positionné, l’appelé envoie des `ITEM` et termine **l’appel entier** avec
  `DONE` (avec résultat) ou `ERROR`, même si l’entrée est encore ouverte. Les `ITEM` de
  l’appelant qui arrivent ensuite sont rejetés ; l’appelant n’en envoie plus d’autres.
- Le `DONE` de l’appelé DOIT porter un résultat, au besoin `null`. Un `DONE` de l’appelé sans
  résultat vaut pour l’appelant comme résultat `null`.
- `ERROR` venant de **n’importe quel côté** met fin à l’appel. Une annulation par l’appelant est
  un `ERROR` avec le code 499.
- Si l’appelé reçoit un `ERROR` de l’appelant pour un appel qu’il n’a pas encore terminé, il DOIT
  répondre par `ERROR 499`, quel que soit le code que porte l’`ERROR` de l’appelant (par exemple
  400 après une violation de crédit). Ainsi, l’appelant reçoit dans tous les cas exactement un
  `DONE` ou `ERROR` final et peut ensuite réattribuer l’ID en toute sécurité (section 6.1). Les
  frames de l’appelé qui arrivent avant cette réponse sont rejetés par l’appelant.
- Les frames portant des IDs inconnus ou terminés sont ignorés, à l’exception de `CALL`
  (section 5.1).
- Si un appel se termine alors que le récepteur détient encore des `ITEM` que l’application n’a
  pas récupérés, il DEVRAIT d’abord les remettre, puis signaler la fin ou l’erreur. Une erreur ne
  rejette donc aucun item déjà arrivé. Une annulation de son propre fait les rejette.
- Un `NOTIFY` adressé à une méthode de kind ≠ 4 est rejeté silencieusement. Un `CALL` adressé à
  une méthode de kind 4 reçoit pour réponse `ERROR 400`.
- Un `NOTIFY` n’a pas de réponse, pas même en cas d’adresse erronée, d’autorisation manquante ou
  d’erreur du handler. Le résultat et les erreurs du handler NE DOIVENT PAS être envoyés ; une
  bibliothèque DEVRAIT pouvoir les signaler localement (par exemple via un hook de
  journalisation). Si une application appelle une méthode par son nom, la bibliothèque DEVRAIT
  vérifier le kind à partir du manifeste et refuser localement un appel erroné, sans rien envoyer.
- Si la connexion se termine, les handlers en cours DEVRAIENT être annulés, y compris ceux des
  `NOTIFY`.
- Si un résultat ne tient pas dans un message (section 5) ou ne peut pas être encodé selon 5.4,
  l’appelé envoie `ERROR 500`. Les grandes quantités de données passent par des flux.
- L’automate d’états exact des deux côtés figure à l’annexe E.

Exemple `echo("hi")` : `CALL [1,5,8,["hi"]]` = 8 octets, `DONE [3,5,"hi"]` = 6 octets.

Déroulement d’une annulation :

```
Appelant                              Appelé
CALL  [1,5,9,[…]]        ──────────▶
                         ◀──────────  ITEM [2,5,…]
ERROR [4,5,499]          ──────────▶
                         ◀──────────  ITEM [2,5,…]   (était déjà en route, est rejeté)
                         ◀──────────  ERROR [4,5,499] (l’ID 5 est maintenant libre)
```

### 6.3 Contrôle de flux (crédits)

- Chaque direction de flux démarre avec **16 crédits**. Chaque `ITEM` consomme un crédit.
  L’appelant n’a donc de crédits qu’avec le bit input et l’appelé qu’avec le bit output ; dans la
  direction opposée, chaque côté compte combien d’items il doit encore accepter.
- Sans crédit, un émetteur ne peut envoyer aucun `ITEM`.
- Le récepteur accorde de nouveaux crédits avec `CREDIT [id, n]`. Il DEVRAIT le faire dès que
  l’application a traité la moitié de la fenêtre (soit 8 items), et uniquement tant que la
  direction est ouverte : après le `DONE` de l’entrée, l’appelé n’en accorde plus. Un `CREDIT`
  pour une direction fermée ou inexistante est ignoré.
- **Traité** signifie : remis à l’application (par exemple livré par l’itérateur).
  Accorder des crédits pour des items qui ne se trouvent que dans le tampon de la bibliothèque
  n’est pas permis ; sinon, un lecteur lent n’exercerait aucune contre-pression.
- Les crédits et les items autorisés saturent à 2^53 − 1. Ainsi, aucun compteur ne peut être amené
  à déborder par de nombreux frames `CREDIT`.
- Un récepteur qui reçoit plus d’items qu’autorisé DOIT annuler l’appel avec `ERROR 400`.

### 6.4 Codes d’erreur

| Code | Signification                             |
|------|-------------------------------------------|
| 400  | violation du protocole dans l’appel / arguments non valides |
| 403  | aucune autorisation                       |
| 404  | méthode inconnue                          |
| 421  | non accepté : l’appelé a déjà dit `$goaway` sur cette connexion (6.6). Le handler ne s’est pas exécuté ; l’appel peut être répété sur une autre connexion ou chez un autre fournisseur, même s’il n’est pas idempotent. Aussi localement pour les nouveaux appels propres après un `$goaway` (depuis 0.111) |
| 429  | trop d’appels ouverts (section 6.5)       |
| 499  | annulé par l’appelant                     |
| 500  | erreur dans le handler                    |
| 503  | cible injoignable (relay, section 13.3)   |
| 504  | durée maximale du handler dépassée ou trop longtemps sans crédits (4, 9.2) |
| 502  | connexion perdue – **local uniquement**, n’est jamais envoyé (section 5.1) |

Les codes 400–599 sont réservés au protocole. Les codes à partir de 1000 sont libres pour les
applications. Les codes 0–399, 502 et 600–999 NE DOIVENT PAS être envoyés. Un récepteur les
traite comme 500. `message` fait au plus 1024 octets ; un émetteur tronque les textes plus longs
à une limite de caractère.

### 6.5 Limites

- Un nœud DOIT limiter le nombre d’appels **entrants** ouverts simultanément par connexion.
  La valeur recommandée est 64. Un `CALL` au-delà de cette limite reçoit pour réponse
  `ERROR 429`, un `NOTIFY` au-delà de cette limite est rejeté silencieusement.
- Un appel compte comme ouvert à partir du `CALL` jusqu’à ce que l’appelé ait envoyé `DONE` ou
  `ERROR`. Un `NOTIFY` DOIT compter comme ouvert tant que son handler s’exécute ; sinon, un pair
  pourrait lancer avec des `NOTIFY` un nombre quelconque de handlers simultanés.
- Un **appelant** NE DEVRAIT PAS avoir plus de 64 appels propres ouverts par connexion ; les
  suivants DEVRAIENT attendre localement. Sinon, une rafale groupée (5) reçoit `ERROR 429` pour
  tout ce qui dépasse la limite du pair.
- Avec les crédits (section 6.3), la taille des frames (section 5) et le budget d’octets par
  connexion (section 9.2), la mémoire qu’un pair peut occuper chez l’autre côté est ainsi limitée.
  Les crédits seuls n’y suffisent pas : 64 appels × 16 items × un peu moins de 64 Ko pourraient
  atteindre 64 Mo. Le budget d’octets de 8 Mo est donc obligatoire (DOIT), et non une simple
  recommandation.
- Le budget d’octets PEUT estimer la taille d’un item (d’après la taille encodée, par exemple la
  longueur des octets et du texte plus quelques octets par valeur). Au-delà du budget, la
  connexion ne lit plus rien après le message en cours ; le dépassement est donc d’au plus un
  message (65519 octets). Les items d’un appel terminé ne comptent plus : ils appartiennent alors
  à l’application.
- Les tampons du transport pour les messages pas encore déchiffrés DEVRAIENT rester petits
  (quelques messages), afin que le budget limite réellement la mémoire.
- **Remarque pour les applications** : tant que le budget est plein, les `DONE`, `ERROR` et
  `CREDIT` des autres appels n’arrivent pas non plus, sur l’ensemble de la connexion. Qui attend
  le résultat d’un autre appel de la même connexion avant de récupérer des items se bloque
  soi-même. Il faut donc récupérer les items (ou annuler le flux) avant d’attendre d’autres
  appels. Un flux retient au plus 16 items (un peu moins de 1 Mo) ; seuls plus de 8 flux pleins
  et non récupérés atteignent le budget.

### 6.6 Fermeture

Les frames partent groupés via une file d’attente (5). Une fermeture brutale (`closeRpc`) rejette
ce qui s’y trouve encore ; un `NOTIFY` émis juste avant est ainsi perdu, car il n’a pas de réponse
que l’on pourrait attendre (constat L21). Chaque implémentation DOIT donc aussi pouvoir fermer en
douceur (`closeRpcGracefully` / `CloseRPCGracefully` /
`close_rpc_gracefully`, avec une échéance, par défaut 2 s) :

1. Ce qui se trouve dans la file d’attente part encore.
2. Ensuite, le côté ne ferme que sa direction d’envoi (TCP : FIN). Le côté distant lit la fin et
   ferme comme à toute fin de connexion ; ce n’est qu’alors que ce côté ferme lui aussi.
   Ainsi, rien de ce que le côté distant envoie encore n’est perdu, et aucun reset ne rejette des
   données en cours d’acheminement.
3. Si la fin n’arrive pas avant l’échéance, il ferme brutalement.

**`$goaway`** (depuis 0.111 ; ID 2^20, 7.1) : avant de fermer en douceur, un côté annonce qu’il
n’accepte plus d’appels sur cette connexion. Ainsi, aucun appel en cours d’acheminement n’est
perdu. C’est un `NOTIFY` avec un motif, au plus un par direction :

| Motif | Nom | Quand |
|---|---|---|
| 0 | fin | le nœud ou le programme met fin à la connexion |
| 1 | inactivité | idle timeout (5, 9.2) |
| 2 | en double | une autre connexion vers le même pair est préférée (5.2) |
| 3 | limite | une limite (9.2) est atteinte |
| 4 | directe | une connexion directe remplace celle via un relay (5.2, 13.1) |

- Le motif indique seulement dans quel délai il vaut la peine de se reconnecter (13.1). Un motif
  inconnu, absent ou erroné compte comme 0.
- **Après son propre `$goaway`**, un côté répond à tout nouveau `CALL` par `ERROR 421`, même à
  `$ping`, et ne démarre aucun handler. Il vérifie cela avant la limite d’appels ouverts (6.5) et
  avant l’admission (8.10). Il rejette les nouveaux `NOTIFY`. Les appels en cours dans les deux
  directions se terminent normalement.
- **Après le `$goaway` du côté distant**, un côté continue de servir les appels de ce dernier
  jusqu’à dire lui-même `$goaway`.
- Dans les deux cas, il ne commence rien de nouveau sur cette connexion : ses propres nouveaux
  appels se terminent localement par `421`, y compris ceux qui attendent encore une place libre
  (6.5). Seul son propre `$ping` (5) continue.
- **Fermeture** : quand plus rien n’est ouvert (appels dans les deux directions et handlers
  `NOTIFY` en cours) et que le `$goaway` du côté distant est arrivé, le côté ferme immédiatement
  en douceur comme ci-dessus. Si cette annonce manque parce que le côté distant ne connaît pas
  `$goaway`, le côté ferme après 2 s sans appels ouverts et sans trafic. Un côté distant sans
  `$goaway` rejette le `NOTIFY` (6.2).
- Un répondeur n’envoie son `$goaway`, comme chacun de ses frames, qu’après le premier message de
  transport de l’initiateur (4).
- `closeRpcGracefully` envoie d’abord `$goaway` avec le motif 0. Qui veut attendre la fin des
  appels en cours utilise `goawayRpc` (TS), `GoawayRPC` (Go) ou `goaway_rpc` (Rust) avec un motif
  et un temps d’attente maximal.
- **Arrêter un nœud** : `$goaway` avec le motif 0 sur toutes les connexions, au plus 2 s pour les
  appels en cours, puis fermer en douceur et, en dernier lieu, brutalement.
- La fermeture brutale (`closeRpc`) et les erreurs de connexion (5.1) n’envoient pas de
  `$goaway`.

Autres règles pour la fermeture en douceur :

- Un transport sans demi-fermeture (named pipe du transport local sous Windows,
  11.1) ferme entièrement après l’étape 1 ; ce qui a été écrit arrive tout de même (le nœud
  vide son pipe avant de déconnecter).
- Les appels ouverts se terminent localement avec `502`, comme à toute fin de connexion (6.2).
  Qui a besoin de leurs résultats les attend au préalable.
- Fermer en douceur signifie que les frames sont partis, et non que le handler a été exécuté. Qui
  doit le savoir utilise un appel (kind 0) au lieu de `NOTIFY`.
- Les outils (par exemple la commande `alligator`) DEVRAIENT fermer en douceur à la fin.

## 7. Manifeste

- Le manifeste décrit les méthodes qu’un nœud propose :
  `[* [name, id, kind]]`, **trié par `name`** (bytewise UTF-8), encodé de manière déterministe
  (5.4).
- Les noms et les IDs DOIVENT être uniques. Un nom n’est pas vide, est de l’UTF-8 valide et ne
  commence pas par `$` (7.1). Les noms DEVRAIENT se composer uniquement de lettres ASCII
  (`A–Z`, `a–z`), de chiffres (`0–9`) et des caractères `_ . : / -` et compter au plus 128
  octets ; seuls de tels noms peuvent être autorisés individuellement avec des tokens (8.3). Les
  IDs sont compris entre 8 et 2^53 − 1, à l’exception de la plage 2^20 à 2^21 − 1 (réservée au
  protocole, 7.1, depuis la 0.84). Le récepteur DOIT refuser un manifeste qui n’est pas trié
  strictement par nom ou qui enfreint ces règles. Remarque : en JS, `<` et `sort()` comparent des
  unités UTF-16 ; en dehors du BMP (par exemple les emoji), cela diffère de l’ordre des octets
  UTF-8.
- `manifest-hash = BLAKE2s-256(manifest-bytes)[0..16]`. Le manifeste vide est `80`
  avec le hash `fc8447d55641beee0c65d385e8d8539a`.
- Un nœud qui ne propose rien a le manifeste vide et envoie son hash dans HELLO. Il n’existe pas
  de valeur particulière pour « pas de manifeste » (comme 16 octets nuls) : si le pair charge
  alors `$manifest`, le résultat ne correspond pas au hash, et il DOIT fermer la connexion. Les
  bibliothèques DEVRAIENT placer par défaut dans HELLO le hash du manifeste vide et refuser un
  HELLO dont le hash a une longueur erronée avec un message clair, au lieu du seul « échec du
  handshake » („Handshake fehlgeschlagen“).
- Un appelant ne charge le manifeste du pair que s’il n’en connaît pas encore le hash, et
  seulement avant son premier appel propre. Il DOIT vérifier le hash et DEVRAIT mettre les
  manifestes en cache de façon durable, par hash. Si le résultat de `$manifest` ne correspond pas
  au hash du HELLO, il DOIT fermer la connexion.
- Les descriptions, les textes d’usage, etc. n’ont **pas** leur place dans le manifeste. Les
  outils (CLI) les obtiennent au besoin au moyen d’une méthode distincte.
- Les IDs de méthode sont attribués par l’appelé. Il DEVRAIT les garder stables (ajouter les
  nouvelles méthodes à la fin), afin que les caches restent longtemps valides. Les méthodes
  fréquemment utilisées DEVRAIENT recevoir des IDs < 24.

### 7.1 Méthodes de protocole réservées

Les noms avec `$` sont des méthodes de protocole à IDs fixes. Ils ne figurent pas dans le
manifeste. Les IDs **0–7 sont réservés aux méthodes de protocole**. Les méthodes d’application
commencent à l’ID 8. Il reste ainsi aux applications 16 IDs sur 1 octet (8–23). Depuis la 0.84
(PLANUNG EL22), les IDs **2^20 à 2^21 − 1** (1 048 576 à 2 097 151) appartiennent eux aussi au
protocole : un manifeste contenant un tel ID n’est pas valide (7), les bibliothèques le refusent
dès le démarrage d’un service, et un appel d’un tel ID sans méthode définie donne `ERROR
404`. 2^20 est l’ID de `$goaway` ; la prochaine méthode de protocole recevra 2^20 + 1.

| ID | Nom           | kind | Arguments                   | Résultat                         | Autorisation |
|----|---------------|------|-----------------------------|----------------------------------|--------------|
| 0  | `$manifest`   | 0    | `[]`                        | bstr : octets du manifeste       | toujours¹    |
| 1  | `$token`      | 0    | `[token-ref]`               | `[token-bytes, ? seal, ? root-pq-key]` (section 8.11) | toujours     |
| 2  | `$lookup`     | 0    | `[peer-id]`                 | `[* address-record]`             | comme les méthodes d’application (section 8) |
| 3  | `$revocations`| 2    | `[root-id, since: uint]` | Items : entrées avec `seq > since`, en ordre croissant ; résultat : `seq` la plus élevée, `null` pour un root inconnu (8.8) | toujours¹ (avec limite de débit) |
| 4  | `$describe`   | 0    | `[]`                        | map : nom → description (7.2)    | toujours¹    |
| 5  | `$present`    | 0    | `[[* token-ref]]`           | `null` (après la vérification)   | toujours     |
| 6  | `$ping`       | 0    | `[]`                        | `null` (4)                       | toujours     |
| 7  | `$invite`     | 0    | `[code: bstr .size 16, ? back: [root-id, token-result]]` (`back` depuis la 0.85) | `[root-id, token-result]` (2, depuis la 0.84) | toujours², uniquement par le réseau et uniquement avec `invite` (11.4) |
| 2^20 | `$goaway`   | 4    | `[grund: uint]` (6.6)       | – (pas de réponse)               | toujours (depuis la 0.111) |

¹ En mode fermé (section 8.10), seulement une fois le pair admis.
² Également avant l’admission, avec ses propres freins (9.2).

- Un appel d’un ID réservé sans méthode définie (ou pas encore implémentée) reçoit pour réponse
  `ERROR 404`. `$manifest` et `$describe` avec des arguments ≠ `[]` reçoivent pour réponse
  `ERROR 400`.
- `$token` avec autre chose qu’exactement une `bstr` de 16 octets, et `$present` avec autre chose
  qu’une liste de telles `bstr`, reçoivent pour réponse `ERROR 400`. Si, pour `$token`, le nœud ne
  connaît pas la référence comme étant celle d’un token à lui, il répond par `ERROR 404`.
- `$revocations` avec autre chose que `[bstr, uint]` reçoit pour réponse `ERROR 400`.
  Un nœud sans stockage pour les révocations répond par `ERROR 404`.
- `$lookup` avec autre chose qu’exactement un peer ID valide (1) reçoit pour réponse `ERROR 400`.
  Tout pair qui peut appeler le nœud obtient le **propre** record de celui-ci (en mode fermé,
  seulement après l’admission) ; les records de tiers ne sont obtenus qu’avec le droit `$lookup`
  (`right("$lookup")` ou un `right_prefix` correspondant, 8.3 ; sinon `ERROR 403` et une entrée
  `forbidden` dans le journal d’audit). Le nœud répond avec
  le record enregistré (2). S’il n’en a aucun et que le pair recherché est directement connecté à
  lui, il demande à ce pair son propre record, le reprend et le transmet (**un hop**, jamais plus
  loin). Seules entrent en ligne de compte les connexions sur lesquelles il peut déjà émettre (le
  répondeur seulement après le premier message de transport de l’initiateur, 4) ; sinon, la
  question attendrait jusqu’à l’échéance. Sans record, le résultat est `[]`. Le récepteur vérifie
  chaque record (2) et ne prend que celui du peer ID recherché.
- `$invite` (depuis la 0.84, 2, PLANUNG EL9–EL12) n’existe que sur un nœud avec `invite` et
  uniquement via TCP ou un relay ; sinon, ainsi que via le transport local, `ERROR 404`.
  Messages (identiques dans toutes les implémentations) : `400` `[code, ? back]`, `arguments too
  large` (CBOR de la liste d’arguments de plus de 32 octets, avec `back` de plus de 12 288
  octets ; vérifié avant les types), `code must be 16 bytes`, `back must be [root-id,
  token-result]` (depuis la 0.85 ; auparavant `back must be a token-result`),
  `back rejected: <grund>` ; tout refus `403` `invite` ; les freins `429`
  `too many invite attempts`. `back` est le token en retour (2, PLANUNG EL15, IC1) ; sans le bit
  `mutual`, A l’ignore. `token-result` comme pour `$token` (8.11).
- `$goaway` (depuis la 0.111, 6.6, PLANUNG VM11) est toujours traité par un nœud, même avant
  l’admission et sans vérification des droits. Un second sur la même connexion est ignoré. En tant
  que `CALL`, cet ID donne `ERROR 404`, comme tout ID sans méthode de ce type.
- `$describe` fournit les descriptions qui n’ont pas leur place dans le manifeste (section 7),
  par exemple pour une CLI ou l’admin. Un nœud PEUT fournir une map vide.
- **Préfixes du nœud** (0.64) : les noms qui commencent par `admin.` ou `node.` appartiennent au
  nœud lui-même : `admin.` pour l’administration (11.1), `node.` pour les fonctions du nœud
  qu’utilisent les pairs autorisés (`node.load.*`, 13.5 ; `node.nat.*` et
  `node.relay.*`, 13.2–13.4 ; `node.conn.hold`, 13.1, depuis la 0.102, ID 82 ;
  `node.invite.renew`, 2, depuis la 0.86, ID 66 ;
  `node.devices.revoke`, `node.devices.lost` et `node.invite.gone`, 2, depuis la 0.94,
  IDs 75–77). Les méthodes propres à une application NE DOIVENT PAS commencer ainsi ; les
  bibliothèques les refusent au démarrage du nœud. Tous les autres noms, par exemple `load`,
  `load.datei` ou `nodes.liste`, sont libres.
  Une **passerelle** (gateway) qui relaie les méthodes d’autres nœuds transmet leurs méthodes
  d’application sous le même nom ; les `admin.*` et `node.*` d’un autre nœud uniquement sous un
  préfixe distinct tel que `storage-1/node.load.get`, car sous le nom nu, c’est toujours la
  passerelle elle-même qui répond (par exemple avec sa propre charge). Si des méthodes
  d’application de même nom de deux nœuds regroupés font des choses différentes, elle les
  transmet également avec un préfixe ; si elles font la même chose, sous un seul nom et avec
  répartition (13.5).
  **Un nom n’est pas une preuve d’origine** (0.65) : tout nœud peut proposer une méthode
  `storage-1/node.load.get` ou `image.render`. L’identité de qui répond n’est établie que par le
  peer ID (Noise, 4) ; les nœuds auxquels un appelant fait confiance sont régis par les roots et
  les tokens (8, 8.10). Pour la répartition de charge, l’appelant ne choisit donc que parmi les
  fournisseurs qu’il admet : une liste fixe ou des groupes sous `must`, attestés par un token
  d’un de ses propres roots (13.5, 0.95).
- Avec `$present`, un pair fournit d’autres tokens pendant une connexion en cours
  (section 8.7). Les références s’appliquent en plus de celles du HELLO. Le nœud ne répond
  qu’une fois qu’il a récupéré et vérifié les tokens (résultat `null`). Si l’un d’eux est valable,
  le pair est alors déjà admis (8.10) ; les appels émis juste après la réponse ne sont plus mis
  en attente.

### 7.2 Descriptions et schémas d’arguments

`$describe` fournit pour chaque nom de méthode :

```
description = {? "desc": tstr, ? "usage": tstr,
                ? "args": schema,     ; toujours un tuple, car args est un tableau
                ? "item": schema,     ; items du flux de sortie (kind 2, 3)
                ? "input": schema,    ; items du flux d’entrée (kind 1, 3)
                ? "result": schema,
                ? "idempotent": bool, ; l’exécuter plusieurs fois ne nuit pas (13.1, 13.5)
                ? "needs": needs,   ; must, should, important (13.5)
                ? "timeoutS": 0..86400} ; durée maximale en s, 0 = jamais (4)
```

Un **schéma** est une petite description CBOR, et non un CDDL complet :

```
schema = {"t": typ, ? "opt": bool, ? "min": zahl, ? "max": zahl,
          ? "items": schema, ? "fields": {* tstr => schema}, ? "values": schema,
          ? "elems": [* schema], ? "enum": [* any], ? "desc": tstr,
          ? "media": medientyp / [+ medientyp]}
typ    = "str" / "bytes" / "int" / "uint" / "float" / "bool" / "null" / "any"
       / "array" / "map" / "struct" / "tuple" / "enum" / "peer-id" / "union"
medientyp = tstr   ; RFC 6838 en minuscules, le sous-type peut être "*" : "image/png", "image/*"
```

- `min`/`max` bornent la longueur pour `str`, `bytes`, `array` et `map`, et la valeur pour les
  nombres. Une valeur de type `float` peut arriver sous forme d’entier (5.4) ; la vérification
  DOIT aussi accepter des entiers pour `float`. `items` s’applique à `array`, `fields` à `struct`
  (map à clés de type chaîne fixes), `values` à `map`, `elems` à `tuple` et `union`. `opt` marque
  un champ ou un élément comme facultatif.
- **`union`** (0.62) : une valeur a l’une de plusieurs formes ; `elems` les énumère (par exemple
  une image sous forme d’octets ou une adresse sous forme de texte). Elle convient si elle
  convient à l’une des formes sans violation, sinon la raison est `type` à la position de l’union
  (aucun chemin à l’intérieur d’une forme). Ensuite s’applique l’`enum` de l’union elle-même ;
  `min`/`max` ne s’appliquent que dans les formes. Un outil fait d’abord choisir la forme.
- **`media`** (0.62, uniquement pour `bytes`) : formats qu’une méthode accepte ou fournit, sous
  forme de type de média ou d’une liste de tels types. C’est une indication pour les outils et les
  handlers : le nœud ne vérifie pas le contenu (vérifier le format est l’affaire du handler). Un
  outil DEVRAIT ne proposer que des fichiers adaptés et vérifier un fichier avant de l’envoyer,
  d’après ses premiers octets, sinon d’après le type de média du système ou d’après l’extension.
- **Vérification** (normatif, `vectors/schema.json`) : le résultat est la **première violation**,
  avec chemin et raison. À chaque position, le nœud vérifie d’abord le type, puis `enum`, puis
  `min`/`max`, puis les enfants : les tableaux et les tuples par index, les maps et les structs
  par leurs clés dans l’ordre de W5 (5.4, bytewise selon l’encodage CBOR), et pour les structs
  l’ensemble des clés de `fields` et de la valeur. Raisons : `type`, `enum`, `min`, `max`,
  `missing` (un champ ou élément obligatoire manque), `unknown` (champ ou élément en trop).
  - `str` : `min`/`max` comptent les octets UTF-8, et non les caractères.
  - `int`/`uint` n’acceptent que des entiers (`-0` est un nombre à virgule flottante, W3), `float`
    les deux. `min`/`max` comparent exactement entre entiers et nombres à virgule flottante ; NaN
    ne satisfait aucune borne.
  - `struct` est strict : les clés sont uniquement du texte, une clé hors de `fields` est
    `unknown`. `map` accepte les clés selon W5 (texte ou entier) ; il n’y a pas de schéma pour les
    clés. Qui veut ajouter des clés plus tard prend `map`.
  - `tuple` : `opt` uniquement à la fin ; un élément au-delà des `elems` est `unknown`.
  - `enum` compare l’encodage canonique et PEUT aussi figurer à côté d’un autre type.
  - Si `t` manque ou si le type est inconnu, aucune valeur ne convient (`type`).
- **Vérifier les schémas eux-mêmes** (DEVRAIT, `vectors/schema.json`, `wellformed` et
  `describes`) : une bibliothèque vérifie chaque description dès la création du service et ne crée
  pas celui-ci avec un schéma défectueux. Première erreur dans cet ordre : pas une map
  (`schema`) ; `t` manque, n’est pas un texte ou est inconnu (`t`, chemin `….t`) ; puis les clés
  selon W5 : inconnue ou non permise pour le type (`key` ; `items` uniquement avec `array`,
  `values` uniquement avec `map`, `fields` uniquement avec `struct`, `elems` uniquement avec
  `tuple`), valeur erronée (`value` : `opt` pas un bool, `min`/`max` pas un nombre, `desc` pas un
  texte, `enum` pas un tableau, `fields` pas une map à clés texte, `elems` pas un tableau), les
  enfants récursivement, dans un tuple un élément obligatoire après un élément facultatif (`opt` ;
  dans une union, cette règle ne s’applique pas) ; enfin `t = "enum"` sans `enum` et
  `t = "union"` avec un `elems` absent ou vide (`missing`). `media` uniquement avec `bytes`
  (sinon `key`), sous forme de type de média valide ou d’une liste non vide de tels types (sinon
  `value`). Dans la description, elle vérifie `args`, `item`, `input`
  et `result` ; `args` DOIT être un tuple. Message comme en 9.3, avec la clé comme racine,
  par exemple `args.elems[1]: opt`.
- Le nœud vérifie ce même schéma avant le handler (section 9.3). Des outils tels que l’admin en
  génèrent des formulaires et vérifient les connexions dans les workflows (section 12).

## 8. Autorisations : tokens Biscuit

Les droits sont présentés sous forme de **tokens Biscuit** (Biscuit v3, Datalog) et vérifiés par le
nœud appelé **localement et hors ligne**. Il n’existe plus de bases de données de groupes ou
d’identités répliquées.

### 8.1 Rôles

- **Root** : émet des tokens (p. ex. l’admin d’un réseau). Dans le profil `classic`, un
  root est une clé Ed25519 ; dans le profil `pq`, un **root hybride** composé d’une clé Ed25519 et
  d’une clé ML-DSA-65 (section 8.11). Chaque nœud configure une liste de
  roots de confiance. Sa propre clé en fait implicitement partie ; dans le profil `pq`,
  un nœud dérive aussi pour cela une clé ML-DSA-65 à partir de sa seed
  (`ξ = HKDF(seed, "alligator/2 mldsa", 32 Byte)`, FIPS 204 `KeyGen_internal(ξ)`).
  Un root de la liste PEUT avoir une **portée** (préfixes de méthodes et groupes, 8.12) ;
  sans portée, il peut accorder tous les droits. La clé propre n’a jamais de portée.
- **Holder** : le pair pour lequel un token est émis (son identifiant de pair).
- **Authorizer** : le nœud appelé. Il vérifie chaque `CALL` et `NOTIFY`.
- **Les droits n’existent que par des tokens.** Il n’y a pas de liste de pairs ayant un accès
  complet sans token (« Friends »). Qui veut tout autoriser à un pair, p. ex. à un appareil
  à soi, émet avec sa propre clé comme root un token avec `right_prefix("")`
  et une expiration. Ainsi l’expiration, la révocation et le sceau PQ s’y appliquent aussi.
- **Exception : accès local.** Les appels via le transport local (11.1) sont autorisés sans
  token. C’est une règle fixe du nœud, pas une liste configurable.

### 8.2 Profil

- Les signatures Biscuit DOIVENT être Ed25519. Biscuit ne connaît pas de signatures PQ ; la
  protection PQ est fournie par le sceau (section 8.11).
- Les tokens DOIVENT utiliser uniquement des éléments de langage de **Datalog v3.0** (version de
  bloc 3) : facts, rules, `check if`, strings, integers, bytes (`hex:`), valeurs de date,
  `.starts_with()` et `.contains()`. La compatibilité avec toutes les
  bibliothèques Biscuit reste ainsi la plus large possible. `check all` (à partir de v3.1),
  `reject if` (à partir de v3.3) et les blocs third-party (à partir de v3.2) sont prévus pour une
  version ultérieure.
  Les littéraux de bytes s’écrivent en minuscules (`hex:ed01…`).
- **Écrit ainsi, un token reste en v3.0** : sinon les parseurs de Rust et de JS choisissent
  des éléments de langage de v3.1 ou v3.3.

  | au lieu de | écrire |
  |---|---|
  | `$a == $b` (v3.3) | `$a === $b` |
  | `$a != $b`, `$a !== $b` (v3.1, v3.3) | `!($a === $b)` |
  | `["a", "b"]` (tableau, v3.3) | `{"a", "b"}` (ensemble) |
  | `A \|\| B` (v3.3) | `A or B` entre deux requêtes d’un check |
- Un authorizer DOIT rejeter les tokens qui contiennent un bloc d’une version autre que 3.
  Les bibliothèques pour Rust et JS savent lire des versions plus récentes, celle pour Go
  non. Sans cette règle, un même token serait tranché différemment selon le langage.
  Ce qui est vérifié, c’est le champ `version` de chaque bloc dans le Protobuf, par le nœud
  lui-même et non via le parseur Datalog : Rust et JS écrivent p. ex. un bloc avec `!=` en
  version 6.
  **La version seule ne suffit pas** : Rust et JS écrivent `["a", "b"]` sous forme de tableau
  (champ de terme 9, v3.3) dans un bloc de version 3. C’est pourquoi tous les champs sont
  vérifiés en plus (liste d’autorisation ci-dessous).
- **Vérification préalable** (avant la bibliothèque, identique dans toutes les implémentations) :
  un token est ignoré s’il dépasse 4 Ko, s’il a plus de 8 blocs, si un bloc n’est pas en
  version 3 ou si un champ Protobuf n’appartient pas à Datalog v3.0 (limites en 9.2).
  Ce n’est qu’ensuite que la bibliothèque Biscuit voit le token et vérifie les signatures.
  La liste d’autorisation correspond au schéma de `biscuit-go` v2.2.3. Les varints ont
  au plus 10 octets (les entiers négatifs ont besoin des 10) :

  | Message | champs autorisés (numéro, type) |
  |---|---|
  | Biscuit | 1 `rootKeyId` (Varint), 2 `authority` et 3 `blocks` (SignedBlock), 4 `proof` (Bytes) |
  | SignedBlock | 1 `block` (Block), 2 `nextKey` (PublicKey), 3 `signature` (Bytes) |
  | PublicKey | 1 `algorithm` (Varint, uniquement 0 = Ed25519), 2 `key` (Bytes) |
  | Block | 1 `symbols`, 2 `context` (Bytes), 3 `version` (Varint), 4 facts (Fact), 5 rules (Rule), 6 checks (Check) |
  | Fact | 1 prédicat (Predicate) |
  | Rule | 1 tête et 2 corps (Predicate), 3 expressions (Expression) |
  | Check | 1 requêtes (Rule) |
  | Predicate | 1 nom (Varint), 2 termes (Term) |
  | Term, **exactement un champ** | 1 variable, 2 integer, 3 string, 4 date, 6 bool (Varint), 5 bytes (Bytes), 7 ensemble (Set) |
  | Set | 1 éléments (Term sans le champ 7) ; non vide, tous avec le même numéro de champ |
  | Expression | 1 opérations (Op) |
  | Op, **exactement un champ** | 1 valeur (Term), 2 unaire, 3 binaire |
  | unaire, binaire | 1 genre (Varint) : unaire 0–2, binaire 0–16 |

  Un champ qui ne figure pas dans la liste, une valeur trop grande pour `algorithm` ou un
  genre, un ensemble vide ou un ensemble aux types mélangés : erreur `token-version`.
  Un champ avec un mauvais wire type, ou un terme ou une op sans exactement un champ :
  `token-format`. Raison : Protobuf ignore silencieusement les champs inconnus. `biscuit-go`
  lirait ainsi un tel `check all` (v3.1, champ `kind` dans le check) comme `check if` et
  passerait outre les signatures de tiers (champ 4 dans SignedBlock) ; il rejette les ensembles
  vides ou mélangés, biscuit-auth non.
- Qui émet ou restreint des tokens DOIT ensuite appliquer la même vérification au résultat,
  car tous les parseurs ne rejettent pas dès l’écriture les éléments de langage postérieurs à v3.0.
- Les tokens sont transmis en binaire (Protobuf), pas en base64.

### 8.3 Vocabulaire

**Facts dans le bloc authority** (émis par le root, eux seuls accordent des droits) :

| Fact                       | Signification                                          |
|----------------------------|--------------------------------------------------------|
| `holder(hex:…)`            | **Obligatoire.** identifiant de pair (34 ou 68 octets, section 1) auquel le token est lié |
| `right("echo")`            | autorise exactement cette méthode                      |
| `right_prefix("contacts.")` | autorise toutes les méthodes avec ce préfixe (`""` = toutes) |
| `group("admins")`          | appartenance à un groupe (droits : voir 8.4)           |

Expiration sous forme de check dans le bloc authority :
`check if time($t), $t < 2027-06-30T00:00:00Z;`

Les tokens DEVRAIENT être valables au plus 90 jours (section 8.8). Les nœuds DOIVENT avoir une
horloge synchronisée. Qui émet des tokens DEVRAIT laisser au début de la validité
une marge d’au moins 5 min. L’authorizer règle `time` sans correction sur sa
propre heure (pour la sécurisation de l’horloge, voir section 9.5).

**Facts que l’authorizer pose à chaque appel :**

| Fact                  | Contenu                                                      |
|-----------------------|--------------------------------------------------------------|
| `peer(hex:…)`         | identifiant de pair de l’appelant, authentifié par Noise              |
| `node(hex:…)`         | propre identifiant de pair                                            |
| `method("…")`         | nom de la méthode                                            |
| `kind(n)`             | kind de la méthode (0–4)                                     |
| `time(…)`             | heure actuelle en secondes entières, UTC (`2027-01-01T00:00:00Z`) |
| `arg(i, v)`           | i-ème argument (i < 16), s’il peut être représenté (ci-dessous) |
| `group_right(g, m)`, `group_prefix(g, p)` | droits de groupe locaux (voir 8.4)       |

**Représentation des arguments** : seuls les 16 premiers arguments deviennent des facts `arg`, et
uniquement ces valeurs (5.4) :

| Valeur | Fact | sinon pas de fact |
|---|---|---|
| `int` | integer | −2⁶³ (par précaution : tous les parseurs ne lisent pas le littéral de la même façon) et valeurs hors de 64 bits |
| `bool` | `true` / `false` | – |
| `bytes` | `hex:…` | – |
| `str` | `"…"` | plus de 1024 octets d’UTF-8, ou contenant `"`, `\`, U+0000–U+001F ou U+007F (les strings Datalog n’ont pas d’échappements, les parseurs diffèrent sur ce point) |
| `float`, `null`, tableau, map | – | toujours |

Un argument sans fact n’est pas une erreur ; un check qui en a besoin n’est alors pas
satisfait. Un nom de méthode qui ne respecte pas les règles sur les noms ci-dessous (y compris
le nom vide) ne produit aucun fact : l’appel n’est alors pas autorisé.

**Noms dans les tokens** : les strings de `right`, `right_prefix`, `group` et des
restrictions (8.6) se composent uniquement de lettres ASCII, de chiffres et de `_ . : / -` et
ont au plus 128 octets (`right_prefix("")` est autorisé). Seule exception : le nom
`$lookup` (7.1, depuis 0.100), qui peut figurer dans `right` et dans les restrictions ; un
appel de `$lookup` donne les facts avec `method("$lookup")`. « Lettre » signifie ici
expressément ASCII : les classes Unicode des langages diffèrent (avec
`is_alphabetic`, Rust compte d’autres caractères que `\p{L}` en JS et Go), et chaque runtime
embarque une version d’Unicode différente. Qui émet des tokens DOIT
rejeter les autres noms au lieu de les échapper ; ainsi aucun nom ne peut modifier le texte
Datalog. Les outils DEVRAIENT assembler eux-mêmes le texte Datalog et ne pas utiliser les
paramètres de substitution de la bibliothèque (`biscuit-wasm` 0.7.0 s’arrête avec un WASM panic
sur les bytes et les dates, A.5).

Les tokens NE DEVRAIENT PAS contenir de noms réels, d’adresses e-mail ou d’autres identifiants
directs de personnes (14.4). Les noms de groupes et de droits décrivent des rôles, pas des
personnes.

Les facts des blocs d’atténuation n’accordent **aucun** droit, car les policies de l’authorizer
ne font par défaut confiance qu’au bloc authority et à l’authorizer lui-même.
Les blocs d’atténuation ne peuvent que restreindre (avec `check if`).

### 8.4 Groupes

La correspondance « groupe → méthodes » se trouve **localement chez le nœud**. Le token atteste
seulement l’appartenance. Si les droits d’un groupe changent, aucun token n’a besoin d’être
réémis.

Les droits de groupe figurent dans un fichier `access.datalog` (11.4). Il ne contient que
des facts de ces deux sortes et des commentaires :

```
access    = *(empty / comment / fact)
fact      = ("group_right" / "group_prefix") "(" string "," string ")" ";"
string    = DQUOTE name DQUOTE           ; name comme en 8.3, sans échappements
comment   = "//" jusqu'à la fin de la ligne  ; blancs : espace, tabulation, CR, LF
```

- Pour `group_right`, et en tant que groupe, le nom n’est pas vide ; `group_prefix("g", "")`
  donne au groupe toutes les méthodes.
- Les rules, checks, policies et autres facts ne sont pas autorisés. Un nœud lit le
  fichier avec son propre petit parseur, non avec celui de la bibliothèque Biscuit,
  afin que toutes les implémentations le comprennent de la même façon, et transmet à
  l’authorizer un texte canonique (un fact par ligne, `group_right("g", "m");`).
- Au plus 10 000 facts. Une erreur indique la ligne ; le nœud ne démarre alors pas.
- **Un nom, un sens** (0.95) : un nom de groupe signifie la même chose dans tout le réseau :
  dans le token, l’appartenance (8.3) ; ici, les droits du groupe ; dans la demande d’un
  appel distribué, la sélection (13.5). Si un nœud a `group_right("zone:ch", …)`,
  chaque token avec `group("zone:ch")` y reçoit ces droits. Les groupes qui décrivent
  seulement où se trouve un nœud ou ce pour quoi il compte (zones) ne reçoivent donc ici
  aucun droit ; le mieux est de placer leur appartenance dans un token distinct et étroit
  (uniquement `holder`, `group`, expiration), séparé des tokens porteurs de droits. Une
  organisation en tant que groupe peut avoir en même temps des droits.
- Les tokens d’un root avec portée n’attestent que les groupes de sa portée, pour les
  droits définis ici (jamais pour `admin.*`) comme pour la preuve en 13.5 (8.12, depuis 0.96).

### 8.5 Policies de l’authorizer (normatif)

```
allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;
```

- `holder($p)` lie le token au pair. Sinon, un Biscuit est un bearer token :
  qui le copie pourrait l’utiliser. Comme Noise authentifie le pair, un
  token volé ne sert à rien sans la clé privée correspondante.
- Tous les `check if` du token (expiration, restrictions) DOIVENT être satisfaits.
- Si un pair a plusieurs tokens, chacun est vérifié individuellement. L’appel est autorisé
  dès que l’un d’eux mène à `allow`. Sans token, aucun appel n’est autorisé, sauf via le
  transport local (8.1).
- Pour les méthodes du protocole, la colonne « Autorisation » de la section 7.1 s’applique.
- Pour les tokens d’un root avec portée, l’authorizer vérifie d’abord la méthode dans le code,
  puis les évalue avec des policies propres (8.12).
- Un `CALL` non autorisé reçoit en réponse `ERROR 403`, un `NOTIFY` non autorisé est
  silencieusement rejeté.
- Les tokens sont liés au pair, non à une connexion : les tokens de toutes les
  connexions d’un pair valent ensemble (au plus 8, 9.2). Ils sont abandonnés quand
  la dernière connexion du pair est fermée (ils restent dans le cache de tokens de 8.7).
- Un authorizer PEUT mettre en cache la décision par (pair, méthode) pendant au plus 60 s.
  Un token expiré peut ainsi rester effectif jusqu’à 60 s de plus ;
  c’est accepté délibérément. Une révocation, en revanche, prend effet immédiatement.
- Ne sont pas mises en cache :
  - les décisions concernant un pair dont un bloc quelconque de ses tokens utilise le prédicat
    `arg`. Cela est vérifié statiquement une fois au chargement du token (symboles
    des blocs, champ 1 du bloc).
  - les refus pour lesquels une limite d’exécution (9.2) a été atteinte. La limite qui
    intervient la première dépend de la bibliothèque et de la charge (`biscuit-go` ne compte les
    facts qu’après une itération entière et atteint donc plutôt la limite de temps) ; sinon un
    hasard vaudrait pendant 60 s.
- Un nouveau token (HELLO, `$present`) vide le cache pour le pair, une nouvelle révocation
  vide tout le cache. Le cache a une borne supérieure fixe (10 000 entrées).
- L’évaluation DOIT être bornée (section 9.2 : blocs, facts, itérations, temps).
  Si l’évaluation d’un token atteint une limite, il n’accorde aucun droit pour cet
  appel.

**Roots avec portée** : 8.12.

### 8.6 Restriction par le holder (atténuation)

Un holder peut restreindre davantage son token hors ligne, p. ex. pour un processus qui
n’a besoin que d’un accès en lecture :

```
check if method($m), {"echo", "lb.addrs"}.contains($m)
      or method("contacts.put"), arg(0, $k), {hex:…, hex:…}.contains($k);
check if time($t), $t < 2026-12-21T00:00:00Z;
```

Plusieurs `check if` s’appliquent tous simultanément. Les alternatives s’écrivent avec `or` à
l’intérieur d’un même check. Dans l’exemple, `echo` et `lb.addrs` sont autorisés, ainsi que
`contacts.put` avec l’une des deux clés, et cela seulement jusqu’au 21.12.2026.
Les ensembles s’écrivent avec `{…}`, pas avec `[…]` (8.2).

Le token reste lié au même holder. Une **transmission à une autre
clé** n’est pas prévue : les nouveaux tokens sont émis par un root. La délégation à plusieurs
niveaux (holder A → pair B) via des blocs third-party signés par A est prévue pour une
version ultérieure.

### 8.7 Transmission et mise en cache

- `token-ref = BLAKE2s-256(token-bytes)[0..16]`
- Le HELLO ne contient que des `token-ref`, pas les tokens eux-mêmes. Un pair peut fournir
  d’autres tokens pendant la connexion avec `$present` (section 7.1).
- **Les deux côtés présentent** (0.95) : un nœud met les références de ses propres tokens
  (`held/`, 11.4) en tant qu’initiateur dans le HELLO_I et en tant que répondeur dans le
  HELLO_R, à nouveau pour chaque connexion ; un token ajouté avec `admin.tokens.put`, il le
  présente sur les connexions ouvertes avec `$present` (11.1), là où ce token fait partie de la
  sélection (point suivant). Ainsi l’initiateur peut lui aussi vérifier les tokens du répondeur,
  p. ex. les groupes d’un fournisseur lors de la répartition de charge (13.5).
- **Sélection par pair** (depuis 0.97, PLANUNG EL26) : un nœud ne nomme à un pair
  P que ceux de ses propres tokens qui peuvent être valables chez P : d’abord ceux d’une
  invitation dont le nœud invitant ou l’un des appareils propres de celui-ci est P
  (`held/<ref>.from`, 11.4, sans ceux signalés comme `lost`), puis ceux sans `.from` ; un token
  dont le `.from` ne nomme que d’autres nœuds, jamais. Au plus 8, soit le nombre de `token-ref`
  que contient le HELLO à partir du niveau de métadonnées 1 (4). La même sélection vaut pour
  HELLO_I, pour HELLO_R (dès que HELLO_I nomme l’identifiant de pair), pour `$token` et pour la
  présentation avec `$present` ; la connexion propre du nœud avec un relay reçoit la sélection
  pour le relay. Sinon, un nœud ayant plus de 8 tokens ne pourrait plus
  choisir, et chaque pair apprendrait les références de tous ses tokens.
- Tant que les tokens du HELLO ne sont pas chargés ou rejetés, le nœud met en attente les CALL
  (sauf `$token` et `$present`), dans les deux modes et au plus jusqu’à l’échéance
  d’admission (8.10). Sinon, le hasard décide si un appel que seul un
  tel token autorise reçoit `403`. Les NOTIFY ne sont pas mis en attente.
- Si l’authorizer ne connaît pas une référence, il appelle `$token(token-ref)` chez le pair.
  Il DOIT vérifier le hash et DEVRAIT stocker durablement le token (avec sceau) sous sa
  référence. Le hash ne porte que sur `token-bytes`.
- À partir de la deuxième connexion, les droits ne coûtent ainsi plus que 17 octets par token.
- Un authorizer DOIT vérifier les limites de taille avant de désérialiser un token, et ne
  vérifier les signatures qu’ensuite (vérification préalable en 8.2, limites en section 9.2).
- Lors de la présentation, l’authorizer vérifie dans cet ordre : vérification préalable (8.2),
  déjà présent (même `token-ref`), nombre de tokens du pair (9.2), signature d’un
  root de confiance, révocation (8.8), dans le profil `pq` le sceau (8.11), enfin
  si `holder` dans le bloc authority contient l’identifiant de pair du présentateur. Un token d’un
  autre pair ne compte pas (il n’occupe aucune place et ne fait pas admettre). Le nœud lit le
  holder dans le Protobuf sans évaluation : les facts `holder` avec exactement un
  terme `bytes` dans le bloc authority.
- Du HELLO et de `$present`, le nœud va chercher au plus `tokensPerPeer` références
  (9.2), volontiers en parallèle ; il ignore les références qui ne font pas 16 octets. Si
  un token isolé échoue (`ERROR 404`, mauvais hash, rejeté), seul celui-ci ne compte pas.
- Seuls sont stockés les tokens qui ont passé toutes les vérifications à la présentation. Le
  stockage n’est pas digne de confiance : un token issu du stockage est de nouveau entièrement
  vérifié à chaque présentation (root, révocation, sceau, holder). Format sur le
  disque en 11.4. Les caches de tokens et de manifestes ont une borne supérieure fixe et
  évincent les entrées les moins récemment utilisées (section 9.2).

### 8.8 Révocation

- Chaque bloc a un **ID de révocation** : sa signature (Ed25519, 64 octets).
- Un root publie les révocations sous forme d’une liste qui ne fait que croître. Chaque entrée
  est signée, avec `external_aad = "alligator/2 revoke"` (non transmis) :
  - Profil `classic` : `COSE_Sign1 { payload: [root-id, seq: uint, revocation-id, until:
    uint] }`, Ed25519.
  - Profil `pq` : `COSE_Sign` avec **deux** signatures sur la même payload, Ed25519
    et ML-DSA-65. Les deux DOIVENT être valides. Une entrée pèse environ 3,5 Ko et n’est
    transmise qu’une fois par nœud.
  - Header : le protected header de chaque signature ne contient que l’algorithme, `{1: -8}`
    (EdDSA) ou `{1: -49}` (ML-DSA-65) ; les unprotected headers et le protected header
    du `COSE_Sign` lui-même sont vides. La signature Ed25519 vient en premier. ML-DSA-65
    signe la `Sig_structure` de la RFC 9052 sans contexte propre. Remarque : −49 provient
    de draft-ietf-cose-dilithium et sera adapté si l’IANA attribue un autre
    numéro.
  Les nœuds récupèrent les nouvelles entrées de façon incrémentale via
  `$revocations(root-id, since)`.
- **Vérification** (DOIT, `vectors/revocation.json`) : la payload est exactement `[bstr, uint,
  bstr .size 64, uint]`, codée de façon déterministe (recodée à l’identique octet pour octet ;
  une `seq` en nombre à virgule flottante est invalide), `seq` et `until` au plus 2^53−1, et son
  `root-id` est le root configuré. La signature Ed25519 est vérifiée selon la règle
  de la section 1. L’unprotected header est une map vide, les
  protected headers sont exactement `a1 01 27` ou `a1 01 38 30`. Dans le profil `pq`, le
  protected header du `COSE_Sign` est un `bstr` vide, il y a exactement deux signatures dans
  l’ordre Ed25519, ML-DSA-65, et la clé ML-DSA correspond au hash contenu dans le
  root ID. Un nœud sans ML-DSA-65 DOIT traiter les entrées du profil `pq` comme
  invalides.
- **Résultats** lors de la prise en compte d’une entrée : `ok` (nouvelle, stockée,
  l’ID de révocation est transmis à l’authorizer), `known` (`seq` déjà présente), `expired`
  (`until` dépassé : non stockée, mais relève la plus haute `seq` connue), `root` (root
  non configuré), `invalid`.
- `until` est l’expiration la plus tardive du token révoqué (temps Unix en secondes). Ensuite,
  le token est de toute façon invalide, et chaque nœud DEVRAIT supprimer l’entrée (14.3). Ainsi
  la liste ne croît pas indéfiniment. Le root DOIT fixer `until` au moins à l’expiration du
  token, sinon celui-ci redeviendrait valide après la suppression. Pour un token sans
  expiration, il fixe `until = 0` ; de telles entrées ne sont jamais supprimées. Les outils
  DEVRAIENT tirer `until` de l’expiration du bloc authority (les restrictions ne peuvent que
  la raccourcir) et mettre `0` s’ils ne connaissent pas le token, mais seulement
  l’ID de révocation.
- `seq` DOIT commencer à 1 pour chaque root et augmenter d’exactement 1. Un nœud rejette une
  entrée dont il connaît déjà la `seq`. Il retient pour chaque root la `seq`
  **sans lacune** : la plus haute jusqu’à laquelle il connaît chaque `seq` ; les entrées expirées
  (`expired`) et celles supprimées après `until` comptent comme connues. Si la `seq` 7 arrive
  avant la 6 (p. ex. via `admin.revocations.put`), la `seq` sans lacune reste à 5 jusqu’à ce
  que la 6 soit là.
- Si un token contient un ID révoqué, il est invalide. Une révocation d’un bloc
  d’atténuation ultérieur ne touche que la copie restreinte.
- Si le stockage supprime une entrée après `until`, l’authorizer oublie aussi son
  ID de révocation (le token a de toute façon expiré). Ainsi l’ensemble des
  ID révoqués ne croît pas non plus indéfiniment.
- `$revocations` est toujours autorisé, sans droit dans un token, car les entrées sont
  publiques et signées. En mode fermé, le nœud ne répond à la requête
  qu’après l’admission (8.10). Un nœud PEUT limiter la requête par pair.
- Réponse : toutes les entrées stockées avec `seq > since`, en ordre croissant, sous forme
  d’items ; le résultat est la plus haute `seq` connue. Si le nœud ne connaît pas le root, il
  répond sans items avec `null` (pas 404, la méthode existe). Le demandeur voit ainsi
  qu’il doit interroger un autre pair.
- Pour chaque root configuré, un nœud DEVRAIT demander au moins toutes les 15 min les nouvelles
  entrées à un pair qui connaît aussi ce root, et les retransmettre aux pairs
  qui les demandent. L’intervalle vaut **par root, non par
  connexion** : si la dernière requête sur une connexion quelconque est plus récente, il ne
  redemande pas. La demande part de la `seq` sans lacune (`since`), de sorte que les entrées
  manquantes arrivent ensuite. Un résultat `null` ou une
  erreur ne comptent pas comme requête (une autre connexion peut demander aussitôt),
  `ERROR 404` si. Une requête accepte au plus 10 000 entrées (9.2).
- Un nœud peut retenir des révocations. La révocation est donc un complément,
  non un substitut à des durées de vie courtes : les tokens DEVRAIENT être valables au plus
  90 jours.

### 8.9 Exemple

Un root émet un token pour le pair A :

```
// bloc authority, signé par le root
holder(hex:ed017a3f…c901);
group("admins");
right("echo");
check if time($t), $t < 2027-06-30T00:00:00Z;
```

Le nœud N configure localement :

```
group_prefix("admins", "contacts.");
group_right("admins", "lb.addrs");
```

A appelle `contacts.put` chez N. N pose alors `peer(hex:ed017a3f…c901)`,
`method("contacts.put")` et `time(…)`. La 4e policy s’applique : A a `holder` et
`group("admins")`, et `"contacts.put"` commence par `"contacts."`. Le check d’expiration est
satisfait, l’appel est donc **autorisé**.

### 8.10 Mode fermé (par défaut)

En mode fermé, un nœud ne répond qu’aux pairs qu’il a **admis**.
Cela empêche que quiconque connaît l’`appKey` puisse espionner le manifeste et les
descriptions.

- Un pair est admis s’il est connecté via le transport local (immédiatement,
  sans token et sans échéance, 11.1), s’il est un appareil à soi non perdu ou
  un nœud invitant ou l’un de ses appareils d’après `held/<ref>.from` (depuis 0.94,
  2, PLANUNG IG9 ; sans droits, pour que leurs messages arrivent), ou
  s’il présente au moins un token qui
  est signé par un root de confiance, contient dans le bloc authority un `holder` avec
  son identifiant de pair et n’est pas révoqué (vérifié à la présentation, 8.7). L’authorizer continue
  de vérifier l’expiration et les restrictions à chaque appel. Cela vaut aussi pour les roots
  avec portée, même avec des listes vides (8.12) : l’admission est une question de signature.
- Au premier message de transport valide du pair, le nœud va chercher les tokens
  inconnus avec `$token`. Le blocage d’envoi du répondeur (section 4) s’applique alors. Si
  tous les tokens sont dans le cache, l’admission est décidée immédiatement et ne coûte rien.
- Jusqu’à l’admission, le nœud ne répond qu’à `$token`, `$present` et (avec `invite`, depuis
  0.84) `$invite`. Les autres appels, y compris `$revocations`, il les met en attente. Si le
  pair n’est pas admis après l’échéance (`admissionS` en 11.4, 10 s par défaut), le nœud ferme
  la connexion (mesurée chez le nœud à partir de la fin du handshake ; chez le pair s’ajoute le
  temps de transit). À l’expiration de l’échéance, il vérifie
  encore une fois, car un token peut entre-temps être arrivé par une autre
  connexion. L’échéance ne vaut que jusqu’à l’admission : pour un pair admis, elle ne fait
  plus rien, ensuite c’est chaque appel qui décide.
- **Utilisation d’une invitation** (depuis 0.84, PLANUNG EL12, IE6) : tant qu’un `$invite` du
  pair est en cours, l’échéance est suspendue, au plus 120 s à partir du début de l’appel ;
  ensuite elle reprend avec le temps restant. S’il y en a plusieurs en cours, elle est suspendue
  jusqu’à la fin du dernier. Si l’utilisation réussit, le nouveau token compte comme présenté,
  et le pair est admis avant que l’échéance ne reprenne.
- Si un token est révoqué (8.8), l’authorizer le retire immédiatement, pour toutes les
  connexions. La connexion reste ouverte et le pair admis ; chaque appel que
  seul ce token autorisait reçoit `ERROR 403`. Le pair peut présenter un
  nouveau token avec `$present`. Une nouvelle connexion avec ce seul token n’est plus
  admise.
- Un pair qui ne présente que des tokens révoqués ou des tokens de roots inconnus n’est jamais
  admis. Après l’échéance, le nœud ferme la connexion ; ses appels mis en attente
  se terminent chez le pair avec le code local 502 (connexion perdue, 6.4), et non avec `403`.
  Il n’apprend ainsi pas si le nœud connaît son token.
- **Connexions propres** (depuis 0.76) : si le nœud a établi lui-même la connexion
  (initiateur Noise, p. ex. vers son relay, un auxiliaire de joignabilité ou un
  service qu’il appelle), il ne la ferme pas après l’échéance. Le pair non
  admis reçoit `ERROR 403` pour les appels mis en attente et les appels ultérieurs, jusqu’à ce
  qu’il présente un token avec `$present` ; `$token`, `$present` et `$ping` continuent de
  fonctionner. Aucun droit ne s’ajoute
  de cette façon. Constaté dans 4b.6 : sinon, un nœud en mode fermé coupe après 10 s
  sa réservation auprès d’un relay qui n’a aucun token chez lui.
- Les appels mis en attente comptent dans les appels entrants ouverts (6.5, sinon
  `ERROR 429`) et dans la règle selon laquelle un ID ne doit pas être actif deux fois (5.1).
  Après l’admission, le nœud les traite dans l’ordre d’arrivée. Il rejette
  silencieusement un `NOTIFY` reçu avant l’admission, de même que tout `NOTIFY` que
  l’authorizer refuse (8.5).
- **C’est le pair qui est admis, pas la connexion** : les tokens valent par pair (8.5).
  Tant qu’une connexion avec ses tokens est ouverte, toute autre connexion
  du même pair est admise immédiatement, même sans références dans le HELLO. Avec la dernière
  connexion, ses tokens sont abandonnés.
- Le mode vaut dans les deux sens : l’initiateur peut lui aussi aller chercher les tokens du
  répondeur d’après HELLO_R et vérifier ses appels (p. ex. les rappels).
- Le **mode ouvert**, dans lequel quiconque possède l’`appKey` peut appeler `$manifest` et
  `$describe`, DOIT être activé expressément. L’authorizer vérifie les méthodes applicatives
  de la même façon dans les deux modes.

### 8.11 Roots hybrides et sceau PQ (profil `pq`)

Si le handshake protégeait contre les ordinateurs quantiques mais pas le root, un
attaquant calculerait simplement la clé Ed25519 du root et s’émettrait un token pour son
propre identifiant de pair. C’est pourquoi les roots du profil `pq` sont hybrides.

- **Root ID** (68 octets) = `0x82 0x80 0xC0 0x01` (varint, multicodec `0x300002`,
  usage privé) ‖ clé publique Ed25519 ‖
  BLAKE2s-256(clé publique ML-DSA-65). La liste des roots d’un nœud contient des root ID.
- **Sceau** : le root signe en plus chaque token avec ML-DSA-65 (FIPS 204, variante
  pure, avec contexte) :

  ```
  seal = ML-DSA-65.Sign(sk-pq, root-id ‖ revocation-id-0, ctx = "alligator/2 seal")
  ```

  `revocation-id-0` est la signature Ed25519 du bloc authority (section 8.8). Elle
  lie tout le contenu du bloc authority, y compris la clé suivante. Construire un autre
  bloc avec la même signature reviendrait à casser SHA-512 (réduit à 252 bits).
  Même un ordinateur quantique n’y parvient pas. Comme la signature est un champ
  fixe, le sceau ne dépend pas de la façon dont une bibliothèque sérialise le token.
- `$token` renvoie `[token-bytes, seal, root-pq-key]`. `root-pq-key` est la clé publique
  ML-DSA-65 du root (1952 octets) ; le destinataire la vérifie par rapport au hash contenu dans
  le root ID et la stocke.
- Un authorizer du profil `pq` DOIT exiger un sceau valide pour chaque token.
  S’il manque ou s’il est invalide, le token n’accorde aucun droit.
- Un root du profil `classic` ne peut pas émettre de sceau. Un nœud du profil
  `pq` DOIT donc le rejeter dès la mise en place (configuration 11.4,
  `admin.roots.add`) au lieu de le conserver en silence. Un root hybride vaut aussi dans le profil
  `classic` ; seule sa partie Ed25519 y compte.
- Coût : sceau de 3309 octets, une fois par token et par nœud, ensuite dans le cache. Dans le
  handshake et lors des appels : 0 octet.
- Les blocs d’atténuation n’ont pas besoin de sceau, car ils ne peuvent que restreindre. Une
  restriction ne modifie pas le bloc 0 ; le sceau reste donc valide et est transmis avec la
  copie restreinte.
- **Risque résiduel** : les blocs d’atténuation sont chaînés avec Ed25519. Qui possède une
  copie restreinte *et* dispose d’un ordinateur quantique pourrait supprimer les restrictions.
  Il lui faudrait cependant aussi la clé du holder, car le token est lié à l’identifiant de pair
  de celui-ci. Les copies restreintes ne devraient donc aller qu’à des processus auxquels
  le holder fait de toute façon confiance.
- Les enregistrements d’adresse restent en Ed25519 : un enregistrement falsifié ne peut que
  diriger vers une mauvaise adresse, où l’authentification PQ échoue (section 4.1). C’est un
  DoS, pas une intrusion.

### 8.12 Portée par root (depuis 0.96)

Un nœud PEUT donner à un root auquel il fait confiance une **portée** : quelles méthodes
ses tokens autorisent directement et quels groupes ils attestent. Ainsi, un
centre de données peut n’ouvrir que `compute.*` et attester ses serveurs comme `zone:ch`, un
partenaire uniquement des membres de `org:partner`. La portée est purement locale : tokens,
protocole et version du protocole restent tels quels, et des nœuds différents peuvent
restreindre différemment le même root. Depuis 0.96, les roots avec portée de 0.82 (le
root d’invitation et les roots des appareils propres, 2) sont ainsi aussi unifiés (PLANUNG ZB1).

- **Forme** (11.4) : une entrée dans `roots` est un root ID sous forme de texte (sans portée)
  ou `{"id": root-id, "scope": {"prefixes": [* name], "groups": [* name]}}`. Un objet
  sans `scope` (ou avec `null`) signifie sans portée. Dans la configuration validée
  (`admin.config.get`, réécriture), un root sans portée figure toujours sous forme de texte, un
  root avec portée toujours sous forme d’objet avec les deux listes.
- **Liste d’autorisation** : `prefixes` sont des préfixes de méthodes comme pour `right_prefix`
  (`""` = toutes les méthodes) ; ils ne limitent que les droits **directs** issus de `right` et
  `right_prefix`. `groups` sont des noms de groupes entiers : les tokens du root ne peuvent
  attester que ces appartenances, et les droits que `access.datalog` donne à ces groupes (8.4)
  valent pour toute méthode sauf `admin.*`. Si une liste manque ou est vide, rien n’est autorisé
  à cet égard : `{"prefixes": [], "groups": ["chat"]}` ne donne des droits que via le groupe
  `chat` (c’est ainsi que figurent le root d’invitation, avec lequel sont aussi émis les
  contre-tokens, et les roots des appareils propres, chacun avec les groupes de
  `invite.groups`), `{"groups": ["org:partner"]}` sans entrée pour
  `org:partner` dans `access.datalog` n’atteste que l’appartenance. Au plus 32
  entrées par liste ; les préfixes sont des noms selon 8.3, `""` autorisé (`node check` avertit
  alors), les groupes non vides.
- **Règles dans le code** : avant que l’authorizer n’évalue un token d’un root avec portée,
  il décide dans le code quelles règles valent pour la méthode : les règles directes si elle
  commence par un préfixe de la portée, pour `admin.*` uniquement par un préfixe qui commence
  lui-même par `admin.` (`""` n’y compte pas) ; celles via les groupes si elle ne commence pas
  par `admin.` et que la portée comporte des groupes. Si aucune ne vaut, le token est ignoré
  pour cet appel. Cela vaut pour toutes les méthodes, y compris `$lookup`, `node.*` et
  `node.load.*`. Aucun fact du token ne peut influencer cette décision.
- **Groupes dans la policy** : au lieu des policies de 8.5, c’est pour ces tokens une
  variante qui s’applique, dans laquelle chaque groupe de la portée figure comme constante,
  par groupe :

  ```
  allow if peer($p), holder($p), method($m), group("org:partner"), group_right("org:partner", $m);
  allow if peer($p), holder($p), method($m), group("org:partner"), group_prefix("org:partner", $x), $m.starts_with($x);
  ```

  auxquelles s’ajoutent, si les règles directes valent, les deux règles pour `right` et
  `right_prefix` de 8.5, et `deny if true;`. Si les règles de groupe ne valent pas, elles sont
  absentes. Pas au moyen de facts comme `allowed_group(…)` ou `scope_group(…)` : les facts du
  bloc authority agissent comme ceux de l’authorizer, un root restreint pourrait les écrire
  lui-même dans le token ; aucun token ne peut modifier une constante dans la policy.
  L’authorizer génère les trois variantes (directe, groupes, les deux) une fois par root et les
  conserve jusqu’à ce que la portée ou `access.datalog` change.
- **Protection contre la prise de contrôle** : les tokens d’un root avec portée n’autorisent
  **jamais** `admin.roots.*` et `admin.config.set` (11.1), même avec `adminRemote` et un préfixe
  correspondant ; sinon il pourrait lever lui-même ses limites via `admin.roots.scope`. Via les
  groupes, ils n’autorisent jamais `admin.*`, même si `access.datalog` y fait correspondre un
  groupe ; les autres `admin.*` seulement directement, avec un préfixe qui commence par
  `admin.`.
- **Admission, révocation** : inchangées (8.8, 8.10, 8.11) ; un token d’un root avec
  portée fait admettre le pair même s’il n’autorise aucune méthode. La clé propre
  ne figure pas dans `roots` et n’a jamais de portée.
- **Effet immédiat** : si une portée change (API d’administration ou redémarrage),
  l’authorizer vide le cache de décisions (8.5) et le cache des groupes (13.5) ;
  les tokens chargés restent chargés.
- **Preuve de groupes** (13.5) : de chaque token ne comptent que les groupes dans la portée
  de son root, après quoi `trustGroupsFrom` agit comme auparavant. Les roots de partenaires et
  d’organisations sont de préférence inscrits avec une portée plutôt qu’avec
  `trustGroupsFrom`.
- **Protection des données** : la portée reste chez le nœud. Elle n’entre dans aucun HELLO,
  aucun record ni aucune réponse aux pairs, seulement dans l’API d’administration ; elle nomme
  des préfixes et des noms de groupes, aucune personne.
- **Les nœuds plus anciens** lisent un objet avec `scope` dans `roots` comme une erreur (`type`
  avant 0.82, `unknown` de 0.82 à 0.95) et ne démarrent pas ; ils ne fonctionnent donc jamais
  sans la limite. Qui revient à une version antérieure retire d’abord les portées.

Exemple (nœud d’une clinique) :

```json
"roots": [
  "ed01…eigener",
  {"id": "ed01…rz", "scope": {"prefixes": ["compute."], "groups": ["zone:ch"]}},
  {"id": "ed01…partner", "scope": {"prefixes": [], "groups": ["org:partner"]}}
]
```

Un token du centre de données avec `right_prefix("")` n’autorise directement que `compute.*` ; un
token du partenaire avec `group("admins")` n’apporte rien, avec `group("zone:ch")` il
n’atteste aucune zone, avec `group("org:partner")` il reçoit les droits que `access.datalog`
donne à `org:partner`, sauf `admin.*` ; aucun des deux n’atteint `admin.roots.*` ni
`admin.config.set`.

## 9. Sécurité

### 9.1 Modèle de menace

La spécification doit protéger contre les attaquants suivants :

| Attaquant | Capacités | Protection |
|---|---|---|
| Écoute passive | lit tout le trafic, également en vue d’un déchiffrement ultérieur | Noise, forward secrecy, profil `pq` |
| Attaquant disposant d’un ordinateur quantique | casse X25519 et Ed25519, activement ou rétroactivement | profil `pq` : confidentialité et authentification hybrides (4.1), roots hybrides (8.11) |
| Observateur des métadonnées | voit les tailles, les instants, les entrées de découverte | niveaux de métadonnées (5.3), identifiants masqués (2), échec uniforme (4) |
| Pair disposant de droits d’administration via le réseau | veut prendre le contrôle d’un nœud | liste des roots et paramètres uniquement locaux par défaut (11.1) ; pas d’accès complet sans token (8.1) |
| Abus de `node.nat.dialback` | veut faire composer des machines tierces | uniquement l’IP de l’appelant, 4 tests par minute, la même adresse 1 fois (13.2) |
| Utilisateur d’un relay | veut consommer de la bande passante ou lire le trafic | droit nécessaire, limites ; chiffré de bout en bout à l’intérieur (13.3) |
| Appelant d’un workflow | veut atteindre via le flow plus que ce qui lui est permis à lui-même | token de flow uniquement avec les droits du flow, restreint aux nœuds cibles ; aucun appel `admin.`, `$` ou `flow.` depuis les flows (12.2, 12.3) |
| Attaquant actif sur le réseau | modifie, rejoue ou supprime des paquets | clés authentifiées, AEAD, blocage d’émission du répondeur (4) |
| Inconnu sans `appKey` | atteint les ports | le message 1 échoue ; limites (9.2) |
| Participant sans droits | mène des handshakes à terme, génère un nombre quelconque d’identifiants de pair | mode fermé (8.10), limites (9.2) |
| Pair autorisé | veut plus que ce que son token permet, ou épuiser les ressources | policies (8.5), crédits (6.3), limites (6.5, 9.2), vérification des arguments (9.3) |
| Voleur d’un token | possède les octets du token, mais pas la clé | liaison `holder` à l’identifiant de pair vérifié par Noise |
| Voleur d’une clé de nœud ou de root | se fait passer pour un nœud ou émet des tokens | révocation, courtes durées de validité, procédure d’urgence (9.4) |
| Participant malveillant à la découverte | fournit des records faux, anciens ou trop grands | signature, `seq`, limites, règles de composition (2) |
| Attaque de la chaîne d’approvisionnement | dépendance manipulée | exigences pour les implémentations (9.3) |

**Non-objectifs** (risques résiduels) :
- **Qui parle avec qui** : les niveaux de métadonnées (5.3) cachent le contenu, la taille et,
  au niveau 2, également l’activité, mais pas les adresses IP des interlocuteurs. Un
  relay (13.3) cache les adresses IP des uns aux autres, mais voit lui-même qui est
  connecté à qui. Seul un réseau d’anonymisation le cache complètement.
- **Copies de tokens restreintes face aux ordinateurs quantiques** : voir le risque résiduel
  en 8.11.
- **Temps d’exécution constant en JS** : JavaScript ne garantit pas un temps d’exécution
  constant.
- **Nœud compromis avec un token valide** : il reste actif jusqu’à la révocation ou
  l’expiration.
- **DoS volumétrique** : contre les pures attaques sur la bande passante, seule une
  protection au niveau du réseau aide.
- **Erreurs dans l’application** : l’autorisation décide *qui* peut appeler une méthode,
  pas ce que le handler fait avec les arguments.

### 9.2 Limites

Chaque nœud DOIT limiter les ressources suivantes. Les valeurs sont des recommandations
(DEVRAIT) et peuvent être configurées (noms et plages autorisées en 11.4).

| Limite | Recommandation | En cas de dépassement |
|---|---|---|
| Connexions au total (les siennes comprises, depuis 0.101) | 1024 | fermer immédiatement la nouvelle connexion ; le nœud n’en établit alors aucune lui-même (erreur `limit`) |
| Connexions par identifiant de pair (les siennes comprises, depuis 0.101) | 4 | fermer la nouvelle connexion ; le nœud n’en établit alors aucune lui-même (erreur `limit`) |
| Connexions par adresse IPv4 ou /64 IPv6 (IPv4 dans IPv6, `::ffff:a.b.c.d`, compte comme IPv4 ; les connexions via le transport local ne comptent pas, 11.1 ; derrière un proxy de `ws.trustedProxies`, c’est l’IP transmise qui compte, 3.1) | 16 | fermer la nouvelle connexion |
| handshakes en cours simultanément | 64 | fermer la nouvelle connexion |
| nouveaux handshakes par IP (sans le transport local, 11.1) | 10 par seconde | fermer la nouvelle connexion |
| Durée d’un handshake (via WebSocket à partir de l’acceptation TCP, upgrade compris, 3.1) | 10 s | fermer la connexion |
| Temps jusqu’à l’admission (8.10) | 10 s | fermer la connexion |
| Idle timeout | 5 min sans appels ouverts, les `NOTIFY` entrants dont le handler s’exécute étant inclus (6.5) ; un `node.conn.hold` ouvert (13.1) compte comme appel ouvert (pas au niveau de métadonnées 2 pour les pairs configurés) | `$goaway` avec le motif 1 (6.6), puis fermer |
| appels entrants ouverts par connexion | 64 | `ERROR 429` (6.5) |
| octets mis en tampon par connexion (DOIT, 6.5) | 8 Mo (items que l’application n’a pas encore récupérés ; la taille peut être estimée) | ne plus lire sur le socket jusqu’à ce que l’application ait traité des données (contre-pression via le transport ; pas d’interblocage, car la récupération vide le tampon ; remarque pour les applications en 6.5) |
| Tokens par pair | 8 | ignorer les suivants |
| Taille d’un token | 4 Ko | ignorer le token |
| Blocs par token | 8 | ignorer le token |
| Évaluation Datalog | 1000 facts issus des tokens, 100 itérations, 5 ms (toujours les fixer explicitement, les valeurs par défaut des bibliothèques diffèrent) | le token n’accorde aucun droit pour cet appel ; ne pas mettre en cache (8.5). Le temps est un temps d’horloge murale et ne suffit pas toujours sous charge : si l’évaluation s’arrête à cause du temps, le nœud DEVRAIT la répéter une fois avant de refuser |
| Cache des tokens | 10 000 entrées | évincer les moins récemment utilisées |
| Entrées par requête de `$revocations` (8.8) | 10 000 | interrompre la requête, continuer à l’intervalle suivant |
| Cache des manifestes | 1 000 entrées | évincer les moins récemment utilisées |
| Record d’adresses | 16 adresses, 1 Ko (sans `static-ek`) | rejeter le record |
| Cache des clés ML-KEM statiques | 10 000 entrées | évincer les moins récemment utilisées |
| Récupération de clés statiques (4.1) par IP (hors transport local) | 10 par minute | fermer la connexion sans réponse ; entrée `rejected` avec `keyFetch` (9.3) |
| Rétablissement pour les clés statiques (4.1) | 2 par souhait de connexion | erreur de connexion |
| tentatives de connexion simultanées du gestionnaire de connexions (13.1 ; aussi avec `"connect": false` ; une tentative via un relay compte pour une, contacter le relay pour cela n’occupe pas de place supplémentaire) | 8 | attendre, dans l’ordre de leur démarrage |
| `node.nat.dialback` par appelant | 4 par minute, la même adresse 1 fois | `ERROR 429` |
| `node.nat.dialback` simultanés dans le nœud | 4 | `ERROR 429` |
| `node.load.watch` par connexion | 1 | `ERROR 429` |
| `$invite` : tentatives échouées (`403`) par adresse IPv4, /64 IPv6 ou pair de relay (depuis 0.84) | 5 en 10 min (fenêtre fixe à partir du premier échec ; `400` et `429` ne comptent pas) | `ERROR 429` jusqu’à la fin de la fenêtre |
| `$invite` dans le nœud (depuis 0.84) | 4 à la fois, 60 tentatives par minute | `ERROR 429` |
| Arguments de `$invite` (depuis 0.84) | 32 octets, avec `back` 12 288 octets (CBOR de la liste) | `ERROR 400` |
| Relay : réservations | 128 | `ERROR 429` |
| Journal d’audit : entrées | 100 par seconde (fenêtre fixe à partir de la première entrée) | rejeter et compter ; entrée `dropped` (9.3) |
| Retard d’un flux en direct de l’API d’administration (11.1) | 1024 items | terminer le flux avec `ERROR 429` |
| Relay : connexions relayées | 256 | `ERROR 429` |
| Relay : débit par connexion | 1 Mo/s | ne plus lire (contre-pression) |
| Relay : durée d’une réservation | 1 h, puis renouveler | terminer l’appel avec `DONE` |
| Exécution d’un workflow | 100 étapes, 60 s, 16 sous-appels parallèles, 8 Mo, 10 000 unités de coût CEL | `ERROR 500` (12.4) |
| Workflows par hôte de flows | 1000 | refuser `admin.flows.put` avec `ERROR 429` |
| exécutions de workflows simultanées par hôte | 256 | `ERROR 429` |
| Tentatives de connexion du gestionnaire de connexions par IP cible (IPv6 par /64, chaque nom DNS à part ; indications de l’application comprises ; via un relay, c’est l’IP du relay qui compte, s’il doit d’abord être contacté pour cela) | 10 par minute | omettre la tentative |
| `node.conn.hold` ouverts (13.1) | 1 par connexion, 256 dans le nœud | `ERROR 429` |

À propos de l’évaluation Datalog : pour la limite de facts, les bibliothèques comptent tous
les facts de l’évaluation, y compris les facts locaux (8.4, jusqu’à 10 000) et ceux de
l’appel, mais ne les vérifient que lorsque de nouveaux facts sont produits. Un nœud passe
donc à la bibliothèque `datalogFacts + Zahl der lokalen Facts + 21` (5 facts de l’appel,
au plus 16 `arg`) ; sinon, avec un grand `access.datalog`, tout token contenant une règle
échoue. Une limite d’étapes, telle que biscuit-auth (Rust, JS) en possède en plus (1000 par
défaut), DOIT être désactivée (`max_steps` à la plus grande valeur) : `biscuit-go` ne la
connaît pas, et déjà 300 facts dans un token ou 2000 facts locaux la dépassent, car chaque
fact examiné compte. La limite de temps protège contre les tokens coûteux, pas contre une
machine saturée. Un nœud DEVRAIT n’analyser les policies et les facts locaux (8.4) qu’une
seule fois, et évaluer une fois l’authorizer au démarrage avec un token d’essai qui suit
le même chemin que les appels réels (policies, facts locaux, facts de l’appel, expiration,
préfixe). Sinon, la première vérification peut dépasser la limite de temps : en JS, sans
préchauffage, elle prend environ 20 ms à cause de la compilation du WASM, avec un token
d’essai trop simple encore 13 ms, avec le chemin réel moins de 1 ms et ensuite environ
0,1–0,2 ms.

Pourquoi le budget d’octets est nécessaire : les crédits ne limitent que le nombre d’items.
Sans budget, un pair pourrait dans le pire des cas occuper 64 appels × 16 items × 64 Ko =
64 Mo par connexion.

### 9.3 Exigences pour les implémentations

- **Vérifier les arguments** : les bibliothèques DEVRAIENT proposer pour chaque méthode un
  schéma des arguments (types, longueurs ; format à la section 7.2) et le vérifier avant le
  handler. En cas de violation, le nœud répond avec `ERROR 400`. Sans schéma, seule la
  taille d’un frame (5) limite les arguments.
  - **Ordre** : méthode inconnue `404`, mauvais kind `400` (6.2), non autorisé `403` (8.5),
    et seulement ensuite le schéma `400`. Ainsi, un pair sans le droit ne peut pas sonder
    les schémas à travers les erreurs. Un `NOTIFY` avec des arguments erronés est rejeté
    silencieusement.
  - **Message** (DEVRAIT) : `<pfad>: <grund>` avec le chemin à partir de `args`, les index
    et les clés entières entre crochets, les clés textuelles avec un point, p. ex.
    `args[0].limits.connections: type`. Toutes les implémentations signalent ainsi le même
    texte.
  - C’est `args` qui est vérifié. Le nœud DEVRAIT vérifier de même `input` (items du flux
    d’entrée), chaque item avant le handler : à la première violation, il termine l’appel
    avec `ERROR 400` et le message à partir de `input` (p. ex. `input.n: type`) et annule
    le handler ; l’item erroné ne l’atteint pas. `item` et `result` décrivent la sortie du
    nœud lui-même.
  - **Vérifier les sorties** (`vectors/output.json`) : le nœud appelé DEVRAIT vérifier le
    résultat et les items par rapport à `result` ou `item` avant l’envoi. Un item erroné
    n’atteint pas la ligne ; le handler reçoit l’erreur à l’envoi, tout envoi ultérieur
    échoue de même, et l’appel se termine par `ERROR 500` sans texte (comme un plantage,
    aucun détail de schéma à des inconnus), même si le handler intercepte l’erreur.
    Localement, le hook `onHandlerError` signale l’emplacement, p. ex.
    `result.total: type` ou `item: min` (chemin comme pour `args`, racine `result` ou
    `item`). Si le résultat manque, c’est `null` qui est vérifié. Désactivable dans la
    bibliothèque si la vérification est trop coûteuse.
    L’appelant PEUT vérifier lui-même avec l’option `validate` : la bibliothèque récupère
    `$describe` une fois par connexion et vérifie le résultat et chaque item lorsque
    l’application le récupère ; au premier item erroné, elle annule l’appel (`ERROR 499`)
    et signale localement `item: …`, également lors de la récupération ultérieure du
    résultat ; un résultat erroné est signalé comme `result: …`. Il n’a ainsi pas à faire
    aveuglément confiance à un nœud étranger.
  Une méthode PEUT fixer une limite plus petite pour la taille des items.
- **Journal d’audit** : un nœud DEVRAIT journaliser : les appels refusés (403) avec
  identifiant de pair et méthode, les erreurs de connexion (5.1), les tokens invalides, les
  connexions rejetées (9.2, 8.10). Le journal lui-même a une limite de débit (9.2). Les
  identifiants de pair y figurent sous pseudonyme ; les durées de conservation et la
  troncature des adresses IP sont à la section 14.3.
  - **Entrée** (DEVRAIT, `vectors/audit.json`) : CBOR `audit-entry` (Annexe C), soit
    `[zeit-ms, art, peer, ip, detail]`. `peer` est le pseudonyme (16 octets, 14.3) ou
    `null`, `ip` l’adresse dans la notation de 14.3 ou `null` (toujours `null` pour les
    connexions via le transport local, 11.1).
  - **Types** :

    | Type | Quand | `detail` | `peer` | `ip` |
    |---|---|---|---|---|
    | `forbidden` | `ERROR 403` sur une méthode applicative ; NOTIFY interdit après l’admission | nom de la méthode | oui | non |
    | `token` | `addToken` avec un autre résultat que `ok`/`duplicate` (8.7) ; le token reçu de `$token` ne correspond pas à la référence | résultat ou `hash` | oui | non |
    | `conn` | longueur 0 ou échec du déchiffrement | `transport` | oui | oui |
    | `conn` | CBOR ou frames invalides, règle de 5.1 enfreinte | `protocol` | oui | oui |
    | `rejected` | limite avant le handshake (9.2) | `total`, `handshakes`, `ip`, `rate` | non | oui |
    | `rejected` | limite par pair après le HELLO (9.2) | `peer` | oui | oui |
    | `rejected` | récupération de clés statiques par IP (9.2, depuis 0.101) | `keyFetch` | oui | oui |
    | `rejected` | échéance d’admission dépassée (8.10) | `admission` | oui | oui |
    | `invite` | utilisation d’une invitation avec `$invite` (2, depuis 0.83 ; écrit depuis 0.84) | motif `ok`, `unknown`, `expired`, `used`, `declined`, `rate`, pour une invitation connue ` <id>` ; jamais le code | oui | non |
    | `dropped` | première entrée après des entrées rejetées (limite de débit) | nombre sous forme de texte | non | non |

  - **Parcimonie** (14) : l’adresse IP ne figure que pour les événements de la connexion
    (`conn`, `rejected`). Les arguments ne vont jamais dans le journal. Une fin normale de
    connexion, les erreurs de socket et les handshakes échoués (sans identifiant de pair,
    le plus souvent des scanners ; bornés par 9.2) ne vont pas dans le journal. Un NOTIFY
    avant l’admission est rejeté sans entrée.
  - Les erreurs d’écriture du journal n’arrêtent pas le nœud.
  - **Lecture** (`admin.log`, 11.1) : avec un dossier, à partir des fichiers journaliers
    depuis le jour de `since`, sinon depuis la mémoire. Un fichier à la fin corrompue
    (interruption pendant l’écriture) est lu jusqu’à la première entrée illisible.
- **Chaîne d’approvisionnement** : le moins de dépendances possible, des lockfiles avec des
  versions figées, une vérification régulière des failles connues (p. ex. `npm audit`,
  `govulncheck`, `cargo audit`). Les implémentations cryptographiques propres (p. ex. Noise
  en JS) DOIVENT être vérifiées par rapport aux vecteurs de test (Annexe B) et à une
  seconde implémentation.
- **Textes d’erreur** : avec `ERROR 500`, aucun texte d’erreur interne NE DEVRAIT être
  envoyé (traces de pile, chemins, messages de bibliothèques). Un texte n’accompagne que
  les codes que le handler positionne délibérément.
- **Secrets** : les seeds, `dk` et les clés dérivées sont écrasés après usage, dans la
  mesure où le langage le permet.
- **Les journaux sont des métadonnées** : un journal contenant des identifiants de pair et
  des méthodes montre qui a fait quoi et quand. Les journaux DOIVENT être effacés après
  30 jours au plus (14.3) ; le contenu des arguments n’a pas sa place dans le journal.

### 9.4 Cas d’urgence : clés volées

- **Clé de nœud** : révoquer tous les tokens de ce holder, générer une nouvelle clé,
  émettre de nouveaux tokens.
- **Clé de root** : retirer le root de toutes les listes de roots (configuration de chaque
  nœud), créer un nouveau root, réémettre tous les tokens.
- Les réseaux DEVRAIENT utiliser des roots distincts par domaine de responsabilité, afin
  qu’une perte ne touche pas tout.
- **Données personnelles** : vérifier si des données personnelles sont concernées et, le
  cas échéant, respecter les obligations de notification (RGPD 72 h, LPD suisse dans les
  meilleurs délais ; section 14.5).

### 9.5 Heure

L’expiration des tokens et la validité des records d’adresses dépendent de l’horloge. Qui
peut dérégler l’horloge d’un nœud (p. ex. par un NTP falsifié) peut prolonger des tokens
expirés. Les nœuds DEVRAIENT donc utiliser une heure authentifiée (NTS au lieu de NTP).
Si l’horloge propre s’écarte de plus de 5 min des instants `seq` de records d’adresses
récents d’autres pairs, le nœud DEVRAIT le signaler dans le journal.

### 9.6 Ordinateurs quantiques

Un ordinateur quantique capable de casser la cryptographie casserait X25519 et Ed25519.
ChaCha20 et BLAKE2s à 256 bits restent sûrs. Dans le profil `pq`, chaque point où un tel
ordinateur pourrait causer des dommages est protégé de manière hybride :

| Quoi | Menace | Protection dans le profil `pq` |
|---|---|---|
| Confidentialité | le trafic enregistré aujourd’hui est déchiffré plus tard | ML-KEM-768 éphémère (4.1) |
| Authentification des pairs | un attaquant actif se fait passer pour un pair | clés ML-KEM-768 statiques (1, 4.1) |
| Clés de root, tokens | tokens quelconques falsifiables | sceau ML-DSA-65 (8.11) |
| Révocations | révocations falsifiables (invalidation de tokens tiers) | seconde signature avec ML-DSA-65 (8.8) |
| Records d’adresses et entrées pkarr | diriger vers de fausses adresses | reste Ed25519 : seulement un DoS, car l’authentification PQ échoue (8.11) |
| Blocs d’atténuation | suppression de restrictions (exploitable uniquement avec la clé du holder) | risque résiduel (8.11) |

Tout reste hybride : un attaquant doit casser à la fois le procédé classique et le procédé
post-quantique. Ainsi, même une faiblesse ultérieure de ML-KEM ou de ML-DSA seul ne nuit
pas.

Interchangeabilité : via le préfixe multicodec de l’identifiant de pair et de
l’identifiant de root, les bits `features` et l’en-tête d’algorithme dans COSE.

Selon la version préliminaire NIST IR 8547, les procédés tels qu’Ed25519 et X25519 doivent
être considérés comme obsolètes à partir de 2030 et ne plus être autorisés à partir
de 2035. Le profil `classic` n’est donc qu’une option de transition.

## 10. Comparaison avec Alligator 1.x

| Quoi                      | Alligator 1.x                                 | Alligator v2                                   |
|---------------------------|-----------------------------------------------|-------------------------------------------|
| Adresses                  | URL `shs+tcp://key@host:port`, une par entrée | identifiant de pair + liste multiaddr, records signés |
| Handshake                 | SHS (~320 B, 2 RTT) + manifeste entier        | Noise IK, 1 RTT ; 4,7 Ko (`pq`) ou 222 octets (`classic`) |
| Manifeste                 | à chaque connexion, avec `desc`/`usage`       | hash de 16 octets, récupéré seulement en cas d’absence du cache |
| Adressage des méthodes    | chemin sous forme de chaîne à chaque appel    | identifiant entier (1 octet)              |
| Modèle d’appel            | async/source/sink/duplex, pas de résultat de flux | une primitive + notify, résultat aussi avec les flux |
| Surcoût par message       | box stream 34 B par chunk                     | 18 B par paquet groupé                    |
| Contrôle de flux          | aucun                                         | crédits par appel                         |
| Droits                    | groupes/identités répliqués (synchro complète) | Biscuit, vérifié localement, mis en cache par hash |
| Inactivité                | ping applicatif toutes les 15 s par connexion | 0 octet                                   |
| Post-quantique            | non                                           | profil `pq` par défaut : confidentialité, authentification et roots hybrides |
| Métadonnées               | tailles et identifiants de pair visibles      | padding par défaut, trafic de couverture au choix, identifiants masqués |
| Administration            | application d’admin, identités et groupes par réplication | API d’administration uniforme, tokens signables hors ligne |
| Joignabilité              | ne fait pas partie d’Alligator 1.x            | établissement automatique, relay, hole punching, répartition de charge |
| Workflows                 | non                                           | relier des fonctions en graphe, les proposer comme nouvelle méthode |
| Protection contre la surcharge | aucune                                   | limites pour les connexions, appels, octets, tokens |

## 11. Administration

Un réseau s’administre avec la commande `alligator` (un programme en Rust, depuis 0.53 ;
ligne de commande et plus tard l’application de bureau, voir `PLANUNG.md` ; sorties en
allemand ou en anglais selon la langue du système, `--lang de|en`). La même commande
démarre aussi des nœuds : `alligator run [node.json] [--engine rust|node|go] [--program datei]
[--module datei.ts]…` avec l’API d’administration. `rust` (par défaut) exécute le nœud dans
le processus, `node` dans Node.js avec les fonctions et les flux des modules (chacun
exporte `methods` ; `--module` sélectionne `node` de lui-même), `go` avec le programme
`alligator-node` ou un programme propre qui utilise la bibliothèque. Chaque engine
s’annonce par une ligne JSON sur stdout (`peer`, `addresses`, `webSockets`, `local`,
`discovery`, `methods` ; `webSockets` depuis 0.90 : les URL des listeners WebSocket selon
3.1 ; depuis 0.110 `"newKey": true` si le nœud vient de créer son seed, 11.4).
`alligator run` transmet telles quelles toutes les autres lignes de l’engine, avant et
après la ligne de démarrage (depuis 0.106 ; auparavant, la sortie standard qui suivait la
ligne de démarrage était perdue). Sans ligne de démarrage au bout de 15 s, la commande dit
ce qu’elle attend et continue d’attendre. Le texte de démarrage indique la provenance des
méthodes propres (les modules ou le programme). Ctrl+C arrête proprement l’engine (elle le
reçoit elle-même) et la commande signale « nœud arrêté » ("node stopped") ; un second
Ctrl+C arrête immédiatement l’engine.
`alligator ui` démarre l’application de bureau (`alligator-ui` à côté de la commande,
Tauri, depuis 0.55) ; depuis 0.57, elle peut aussi signer (fichier de root, tokens,
révocations, tickets avec code QR) et, depuis 0.58, démarrer des nœuds comme
`alligator run` (les mêmes engines et la même ligne de démarrage), en créer de nouveaux
comme `alligator node init` et modifier `node.json`. Les nœuds démarrés par l’application
continuent de tourner quand la fenêtre est fermée (icône dans la zone de notification) et
s’arrêtent avec l’application. Depuis 0.59, elle existe sous forme d’installateur avec des
mises à jour signées (11.5). Un ticket issu de `node.json` sans adresses indiquées reprend
les adresses d’écoute, à l’exception de `0.0.0.0`, `::` et du port 0 (que seul le système
choisit au moment de l’écoute).
`root`, `token`, `ticket` et `release` (signer des mises à jour, 11.5) s’exécutent hors
ligne avec la clé de root, `node …` communique avec des nœuds en cours d’exécution.
Cette section fixe ce que toute implémentation de nœud DOIT offrir à cet effet, afin qu’un
administrateur puisse administrer de la même façon des nœuds en JS, Go et Rust.

`alligator new project|network|service <name>` (depuis 0.110) crée des projets : le code de
chaque service sous `services/<name>` (Rust, TypeScript ou Go), les réglages de chaque
réseau, séparés du code, sous `networks/<netz>/<service>` (`node.json` et `access.datalog`
selon 11.4, sans seed) et, par réseau, un `net.json` avec l’`appKey`, le profil, les roots et
l’adresse d’écoute. Le root de chaque réseau se trouve hors du projet, dans `.alligator`
dans le dossier de l’utilisateur (`ALLIGATOR_HOME`). Seule la commande lit `project.json` et
`net.json` ; à l’exécution, un nœud n’a besoin que de son dossier avec `node.json`.
`alligator dev [name]… [--network dev]` (depuis 0.110) construit et démarre les services
d’un projet avec l’outil de leur langage (reconnu à `Cargo.toml`, `package.json` ou
`go.mod`) et les réglages de ce réseau, affiche leur sortie précédée de leur nom, et
reconstruit et redémarre un service quand son code ou ses réglages changent. Si la
construction échoue, la version précédente continue de tourner.

La ligne de commande atteint un nœud en cours d’exécution via l’API d’administration
(`alligator node …`, informatif) :
- **Cible locale** : `node.json` suffit ; il en découle l’identifiant de pair, l’app key, le
  profil et l’adresse du transport local (11.1). Aucun token n’est nécessaire.
- **Cible via le réseau** : identifiant de pair, adresse, app key, profil et un token que le
  root a délivré à l’administrateur. L’administrateur est un pair avec sa propre identité
  (`admin.seed`, à ne jamais versionner, comme `node.seed`) ; il DEVRAIT utiliser la même
  identité aussi en local, afin que le journal d’audit le reconnaisse.
- La cible mémorisée (`admin.target.json`) ne contient que des chemins et des informations
  publiques, aucune clé.
- **Cible non indiquée** (depuis 0.104) : d’abord les options, puis la cible mémorisée, puis
  le `node.json` du dossier de travail ; `--node` accepte aussi un dossier (son
  `node.json`). Là où un identifiant de pair et une adresse sont exigés, un ticket suffit
  (2) : `--peer alg1…` (texte ou fichier, `--addr` n’étant alors qu’un complément) et
  `node connect <node.json|ordner|ticket|peer-id>` ; le profil découle de l’identifiant de
  pair. `token issue` accepte aussi un ticket à la place de l’identifiant de pair.
- **Messages clairs** (depuis 0.104) : si personne n’écoute à l’adresse (pas de pipe, pas de
  socket, TCP refusé), l’outil signale « aucun nœud en cours d’exécution » ("no node
  running") ou « personne ne répond » ("nothing answers") au lieu d’un handshake échoué
  (Rust : `TransportError::Unreachable`). Les codes 403, 404, 429, 499, 502, 503 et 504
  s’affichent avec une explication. Une adresse que Git Bash a transformée en chemin
  (`C:/Program Files/Git/ip4/…`) est refusée par la commande, qui renvoie à
  `MSYS_NO_PATHCONV=1`. `alligator --version` indique la version.
- **Sortie lisible** (depuis 0.104) : les heures sous forme de date (`since`, `end` dans
  `node peers`), des `addresses` vides sous forme de remarque disant que le nœud ne connaît
  aucune adresse publique, les octets que `$describe` décrit comme multiaddr (p. ex.
  `node.nat.observed`) sous forme de texte. `node methods --own` n’affiche que les méthodes
  sans `admin.` ni `node.`. `node call` appelle les méthodes de protocole `$manifest`,
  `$lookup`, `$describe` et `$ping` par leur ID fixe (7.3). Le tableau de `--candidates` a
  des colonnes alignées et des identifiants de pair abrégés (6 caractères … 6 caractères,
  comme dans l’application). Les descriptions des méthodes intégrées (`desc` dans
  `$describe`) ne citent aucun numéro de PLANUNG.
- **Appeler en tant que nœud** (depuis 0.107) : `--as <node.json|ordner>` prend, via le
  réseau (`--peer`), l’identité de ce nœud et ses tokens de `held/`, d’abord ceux destinés à
  la cible (comme le nœud lui-même, EL26), au lieu d’`admin.seed` et de `--token` ;
  l’`appKey` vient de son `node.json`. On appelle ainsi p. ex. en tant que nœud invité. En
  local, `--as` ne s’applique pas. `node config set invite.groups='["g"]'` active les
  invitations.
- **Annuler** (depuis 0.106) : Ctrl+C pendant `node call` (aussi avec `--balance`) annule
  l’appel avec CANCEL (ERROR 499, 6.1), ferme la connexion proprement et le signale ; un
  second Ctrl+C met immédiatement fin à la commande.
- Pour l’outil, un handshake échoué silencieusement (9.3) a le même aspect, que
  l’identifiant de pair ou l’app key soit erroné ou qu’une limite ait joué. Un outil
  DEVRAIT donc le répéter quelques fois avec une pause croissante (p. ex. 250, 500,
  1000 ms), puis énumérer toutes les causes possibles.
- Si le nœud ne ferme la connexion qu’après le handshake (non admis, 8.10 : pas de token
  valide avant l’échéance), l’outil voit `502` au premier appel. Il DEVRAIT le signaler
  comme « non admis » (« nicht zugelassen »), avec les causes : aucun token pour son propre
  identifiant de pair, token expiré ou révoqué, root inconnu du nœud, limite du nœud.
- L’identité propre a un identifiant de pair distinct par profil (même seed). Un outil
  DEVRAIT montrer les deux ; un token destiné à l’outil désigne l’identifiant dans le
  profil de son root.
- **`node call` selon le type** (0.68) : le type figure dans le manifeste (7.1). Un appel
  affiche le résultat, notify rien. Une source affiche ses items un par ligne (JSON, octets
  en `hex:…`) ; avec `--out datei`, les items d’octets vont dans le fichier, tout autre
  item est une erreur. Sink et duplex envoient `--in datei` en morceaux de 32 Kio sous
  forme d’octets, sinon un item par ligne de l’entrée standard (JSON, `hex:…` ou texte ;
  les lignes vides ne comptent pas, fin avec Ctrl+Z ou Ctrl+D) ; un duplex affiche les
  réponses pendant qu’il envoie. Après un flux, le résultat suit en dernière ligne, sauf
  s’il vaut `null` (toujours pour un sink). `--in` ne convient qu’à sink et duplex, `--out`
  qu’à source et duplex. Avec `--balance` (13.5), il en va de même ; un sink réparti prend
  son entrée à l’avance sous forme de liste, car il peut recommencer ailleurs. À la fin, la
  commande ferme ses connexions en douceur (6.6), si bien qu’un notify part aussi à coup
  sûr (depuis 0.69 ; auparavant, elle attendait pour cela une réponse de `$describe`).
- Si une méthode a un schéma d’arguments (`args` en tuple, 7.2), un outil graphique
  DEVRAIT en proposer un formulaire (un champ par élément selon le type, un `opt` final
  laissé vide = omis) et le JSON seulement sur demande. Les listes et les maps sous forme
  d’entrées à ajouter et à retirer, les champs optionnels d’un `struct` à activer, pour
  `union` d’abord la forme ; de même pour les items du flux d’entrée (`input`).
- Un outil affiche les éléments secrets masqués jusqu’à ce qu’on les révèle : tokens,
  tickets, phrases de passe, l’app key (aussi dans `node.json` dans l’éditeur). La copie
  donne la valeur entière. Les identifiants (pairs, roots, révocations) ne sont pas des
  secrets ; un outil DEVRAIT néanmoins pouvoir les masquer partout sur demande (regards
  par-dessus l’épaule).
- Fichiers : une valeur est limitée à un peu moins de 64 Ko (5). Un outil envoie donc un
  fichier aux méthodes de kind 1 ou 3 sous forme d’une suite d’items d’octets (morceaux
  jusqu’à 60 Ko) et écrit sur demande dans un fichier les items d’octets des kinds 2 ou 3
  mis bout à bout. Il PEUT lire depuis un fichier, ou enregistrer dans un fichier, des
  valeurs d’octets isolées (argument, résultat) jusqu’à 60 Ko. La lecture et l’écriture
  des fichiers sont faites par la partie qui a accès aux fichiers, pas par l’interface.
- Les arguments en ligne de commande sont en JSON, les octets en `hex:…` ; la réponse
  affiche les octets en `hex:…` et les identifiants de pair sous forme de texte. Elle
  affiche les erreurs avec le code et le message du nœud, p. ex.
  `400 args[0].seed: unknown` (9.3).

### 11.1 API d’administration

L’API d’administration se compose de méthodes applicatives ordinaires avec le préfixe
`admin.`. Elles figurent dans le manifeste, le nœud attribue leurs identifiants comme pour
toutes les méthodes applicatives, et l’authorizer les vérifie selon la section 8. Un
administrateur obtient l’accès p. ex. avec `right_prefix("admin.")`. Sauf autre choix, les
implémentations attribuent les identifiants 40 à 54 dans l’ordre du tableau
(`admin.status` 40 à `admin.config.set` 54, sans `admin.privacy.*`), ainsi que
`admin.privacy.export` 55 et `admin.privacy.delete` 56, `admin.roots.info` 83 et
`admin.roots.scope` 84 (0.96 ; 57–65 sont attribués à `node.load.*`, `node.nat.*` et
`node.relay.*`, 66–81 aux invitations et aux appareils propres, 82 à `node.conn.hold`,
90–92 à la DHT) ; une application PEUT en choisir d’autres. `$describe` fournit pour chaque
méthode d’administration `desc`, `args`, pour les flux `item`, et `result` (7.2) ; les
schémas se trouvent dans `vectors/schema.json` (`admin`) et sont les mêmes octets dans
toutes les implémentations.
`admin.config.set` prend un `struct` avec `mode` (`open`/`closed`), `listen`, `limits`
(map avec `uint`), `metadata` (`uint`, 0–2), `adminRemote`, `trustGroupsFrom` (liste
d’identifiants de root ou `null`, 0.95) et `invite` (map, depuis 0.107) ; toute autre clé
est `unknown`. `limits` et `invite` ne modifient que les clés indiquées, les autres
restent ; la vérification porte sur tout le `node.json` qui en résulte (11.4).

| Méthode | kind | Arguments | Résultat ou items |
|---|---|---|---|
| `admin.status` | 0 | `[]` | `admin-status` (Annexe C) |
| `admin.peers` | 2 | `[live: bool]` | Items : `peer-info` (Annexe C) ; résultat : nombre d’items |
| `admin.log` | 2 | `[since: uint, live: bool]` | Items : entrées du journal d’audit (9.3, `audit-entry`) à partir de `since` (temps en ms) ; résultat : nombre d’items |
| `admin.roots.ls` | 0 | `[]` | `[* root-id]` : les roots de `node.json`, sans le root propre (8.1), y compris ceux avec une portée (depuis 0.96 ; de 0.82 à 0.95, ceux-ci arrivaient sous forme d’objet) |
| `admin.roots.info` | 0 | `[]` | `[* root-info]` triés par identifiant sous forme textuelle, sans le root propre ; `scope` uniquement pour un root avec une portée (8.12, depuis 0.96) |
| `admin.roots.add` | 0 | `[root-id, ? root-pq-key / null, ? scope]` | `null`, même si le root est déjà présent ; `root-pq-key` dans le profil `pq` (11.4) ; si le root ne correspond pas au profil, `ERROR 400`. `scope` (depuis 0.96, à la place de `groups` de 0.82) ne vaut que pour un nouveau root, un root existant reste tel quel ; une portée erronée donne `ERROR 400` |
| `admin.roots.scope` | 0 | `[root-id, scope / null]` | `null` ; définit la portée (8.12), `null` la supprime ; `ERROR 404` si le root n’est pas dans `node.json`, `ERROR 400` avec les constats en cas de portée erronée (depuis 0.96) |
| `admin.roots.remove` | 0 | `[root-id]` | `null` ; un identifiant de root invalide donne `ERROR 400` (avant 404), `ERROR 404` s’il n’est pas dans `node.json` |
| `admin.groups.ls` | 0 | `[]` | `[* group]` triés par nom (`group` en Annexe C, 8.4) |
| `admin.groups.set` | 0 | `[name, [* methode], [* präfix]]` | `null` ; remplace entièrement le groupe ; sans méthodes ni préfixes, `ERROR 400` |
| `admin.groups.remove` | 0 | `[name]` | `null` ; `ERROR 404` si le groupe est inconnu |
| `admin.tokens.ls` | 0 | `[]` | `[* token-ref]` en ordre croissant : les tokens propres du nœud en tant que holder |
| `admin.tokens.put` | 0 | `[token-text, ? root-id]` (11.2) | `token-ref` ; un token refusé donne `ERROR 400` avec le motif (`token rejected: <grund>`) ; avec `root-id`, un token d’un root auquel le nœud ne fait pas confiance (depuis 0.84) |
| `admin.tokens.remove` | 0 | `[token-ref]` | `null` ; `ERROR 404` si inconnu ; efface aussi `held/<token-ref>.root` et `.from` (depuis 0.86) |
| `admin.revocations.put` | 0 | `[eintrag]` | `null` si nouvelle ou déjà connue ; sinon `ERROR 400` avec le motif (invalide, root inconnu, expirée) |
| `admin.privacy.export` / `.delete` | 0 | `[peer-id]` | `privacy-export` ou `privacy-delete` (Annexe C) ; accès ou effacement (14.4) ; un identifiant de pair invalide donne `ERROR 400` |
| `admin.invites.ls` | 0 | `[]` | `[* invite-info]` (Annexe C) triés par `id`, jamais le code ; sans `invite` `[]` (2, depuis 0.83) |
| `admin.invites.create` | 0 | `[invite-create]` (Annexe C) | `{"id", "text", "expires"}` ; erreurs `ERROR 400` avec chemin, p. ex. `args[0].groups[1]: scope` pour un groupe hors de `invite.groups` ; sans `invite` `ERROR 400` (2, depuis 0.83) |
| `admin.invites.remove` | 0 | `[id]` | `null` ; efface une invitation ouverte ; `id` ne comportant pas 16 caractères hexadécimaux minuscules `ERROR 400`, inconnu `ERROR 404`, avec des tokens encore valides d’une utilisation `ERROR 400` (alors révocation) |
| `admin.invites.revoke` | 0 | `[id, ? peer-id]` | `uint` : nombre d’entrées de révocation ; révoque les tokens de toutes les utilisations ou d’une seule et les retire de l’enregistrement (2, depuis 0.84) ; inconnue `ERROR 404` `unknown invitation`, pair sans utilisation `ERROR 404` `peer did not redeem this invitation`, identifiant de pair invalide `ERROR 400` |
| `admin.invites.pending` | 2 | `[live: bool]` | flux de `invite-pending` (Annexe C), les utilisations en attente (les plus anciennes d’abord) ; avec `live`, les nouvelles et les terminées suivent (avec `end`) ; résultat : le nombre (2, depuis 0.85) |
| `admin.invites.confirm` | 0 | `[id, peer-id, ok: bool]` | `null` ; confirme ou refuse une utilisation en attente ; aucune correspondante `ERROR 404` `no waiting redemption`, sinon `ERROR 400` avec chemin (2, depuis 0.85) |
| `admin.invites.accept` | 0 | `[invite-text, ? back-groups: [0*4 name]]` | `invites-accept-result` (Annexe C) : le nœud compose A avec sa propre identité et ses propres tokens et utilise l’invitation (2, depuis 0.84) ; avec `back-groups` et le bit `mutual`, avec un token en retour (depuis 0.85 ; groupes hors de `invite.groups` `ERROR 400` `back-groups[i]: scope`). Erreurs : `400` (texte invalide, `invitation for another network`), `503` `inviting node unreachable` ou `node cannot dial`, `500` `invalid answer to $invite` ou `token of the invitation rejected: <grund>` ; erreurs de A (`403`, `429`, `404`) inchangées ; `device` indique si B est devenu un appareil propre de A (depuis 0.94) |
| `admin.invites.root` | 0 | `[]` | `[root-id, ? root-pq-key]` du root d’invitation, à inscrire sur d’autres nœuds ; sans `invite` `ERROR 400` |
| `admin.invites.lost` | 0 | `[peer-id]` | `{"revoked": uint, "waiting": uint}` : déclare un appareil propre comme perdu (2, depuis 0.94) : root retiré, utilisations révoquées, autres appareils et contacts avertis ; `waiting` = messages pas encore remis. Pas un appareil propre `ERROR 404` `unknown device`, déjà perdu `ERROR 400` `device already lost` |
| `admin.invites.devices` | 0 | `[]` | `[* invite-device-info]` (Annexe C) : les appareils propres avec identifiant de root, perdu oui/non et nombre de messages en attente (2, depuis 0.94) |
| `admin.config.get` | 0 | `[]` | `node-config` (Annexe C) : les valeurs de `node.json` avec toutes les valeurs par défaut |
| `admin.config.set` | 0 | `[{* tstr => any}]` | `null` |
| `admin.flows.ls` / `.put` / `.remove` | 0 | `[]` / `[flow]` / `[name]` | workflows (section 12), uniquement sur les hôtes de flows |
| `admin.flows.runs` | 2 | `[name / null, live: bool]` | Items : exécutions avec durée, résultat ou erreur et étape ; uniquement sur les hôtes de flows |

- **Méthodes de lecture** : `admin.status` indique comme `version` la version du protocole
  `"alligator/2"` (pas celle de la bibliothèque), afin que toutes les implémentations
  répondent de la même façon. `admin.peers` fournit chaque connexion, y compris celle de
  l’appelant lui-même (`offene-aufrufe` au moins 1) ; `adresse` est `ip:port` avec l’IP
  sous la forme de 9.3, IPv6 entre crochets. `admin.status` indique sous `groups` (0.95)
  les groupes des tokens propres dans `held/`, triés, valides comme en 13.5 (preuve), mais
  par rapport aux roots **propres** ; ce n’est qu’une indication pour l’exploitant, car le
  fait qu’un appelant les reconnaisse dépend des roots de celui-ci. Sans authorizer, la clé
  est absente.
- **Réponses identiques** : à état égal, toutes les implémentations répondent avec les mêmes
  octets CBOR, y compris avec les mêmes codes et messages en cas d’erreur. Seuls diffèrent
  nécessairement : dans `admin.status` `peer-id` et `laufzeit-s`, dans `admin.peers` `seit`
  (et `peer-id`, `adresse` du côté distant), dans `admin.log` l’heure et le pseudonyme (un
  log-key propre à chaque nœud).
- **`live`** : après l’état courant suivent, pour `admin.peers`, les nouvelles connexions
  sous forme d’item et les connexions fermées sous forme d’item avec `ende`, pour
  `admin.log` chaque nouvelle entrée. Rien NE DOIT manquer entre l’état et les
  modifications. Le flux dure jusqu’à ce que l’appelant annule. S’il a plus de 1024 items
  de retard (9.2), il se termine avec `ERROR 429`.
- **Méthodes d’écriture** : les modifications prennent effet immédiatement dans l’authorizer
  (sauf `admin.config.set`) et sont écrites de manière atomique dans les fichiers de 11.4.
  Un nœud exécute au plus une modification à la fois, afin que deux administrateurs
  n’écrasent pas mutuellement leur `node.json`.
- **Roots** : `admin.roots.add` et `.remove` modifient `roots` dans `node.json` ; un root
  avec une portée y figure sous forme d’objet (11.4). Un root retiré retire immédiatement
  ses tokens de l’authorizer ; son fichier dans `revocations/` reste en place (11.4) et
  s’applique de nouveau s’il revient. `admin.roots.ls` et `.info` ne montrent pas le root
  propre (8.1), et `.remove` ne peut pas le retirer. `admin.roots.scope` écrit l’entrée
  sous forme de texte ou d’objet (8.12) et prend effet immédiatement ; `admin.roots.ls`
  subsiste pour les outils plus anciens et ne montre aucune portée.
- **Groupes** : `admin.groups.set` et `.remove` réécrivent `access.datalog` (11.4). S’il n’y
  a pas d’`access` dans `node.json`, le nœud crée `access.datalog` à côté de `node.json` et
  l’y inscrit.
- **Tokens propres** : `admin.tokens.*` gère les tokens que le nœud présente lui-même en
  tant que holder, pas ceux que des pairs lui présentent (`tokens/`). `admin.tokens.put`
  vérifie comme lors de la présentation par un pair (8.7, 8.11) : contrôle préalable, root
  connu, non révoqué, `holder` = identifiant de pair propre, dans le profil `pq` le sceau.
  Le nœud les enregistre dans `held/` (11.4), présente la sélection destinée au pair (8.7,
  depuis 0.97) dans chaque nouvelle connexion dans le HELLO ou HELLO_R, et transmet
  ensuite un nouveau token avec `$present` sur les connexions ouvertes dont la sélection le
  comprend (0.95). Avec `root-id` (depuis 0.84, PLANUNG EL16, IE9), au lieu de « root
  connu », il vérifie la signature avec la clé tirée de l’identifiant de root et, dans le
  profil `pq`, `root-pq-key` par rapport à son hash ainsi que le sceau ; dans le profil
  `pq`, l’identifiant de root doit lui aussi être `pq`. Motifs : `root`, `holder`, `seal`
  et ceux du contrôle préalable ; un identifiant de root invalide donne
  `not a valid root ID`. L’authorizer n’apprend pas le root à cette occasion.
- `admin.revocations.put` vérifie les signatures (8.8), enregistre l’entrée, intègre
  immédiatement la revocation ID dans l’authorizer et propage l’entrée via `$revocations`.
  C’est ainsi qu’une révocation signée hors ligne par un root parvient dans le réseau.
- **Paramètres** : `admin.config.set` ne modifie que `mode`, `listen`, `limits`, `metadata`,
  `adminRemote` et `trustGroupsFrom` (11.4) ; toute autre clé donne `ERROR 400`.
  `trustGroupsFrom` prend effet immédiatement et vide le cache des groupes (13.5).
  `seed`, `appKey` et `profile` font partie de l’identité, `roots` et `access` ont leurs
  propres méthodes. `limits` est fusionné avec les limites existantes. Le nouveau fichier
  est vérifié selon 11.4 ; en cas d’erreur, il reste inchangé, et la réponse est
  `ERROR 400` avec tous les constats. La modification ne prend effet qu’après un
  redémarrage ; `admin.config.get` montre déjà le nouveau fichier. `announce` et `local` ne
  sont montrés que par `admin.config.get` : une adresse erronée rendrait le nœud
  introuvable ou couperait l’accès local.
- **Accès local** : un nœud DOIT aussi proposer l’API d’administration via un transport
  local (socket Unix, ou named pipe sous Windows) auquel seul l’utilisateur du système
  d’exploitation du nœud peut accéder. Les appels via ce transport sont autorisés sans
  token (8.1). On peut ainsi configurer un nœud neuf, y compris la première liste de
  roots. La protection est la même que pour le fichier contenant le seed.
- **Transport local** (normatif) :
  - **Handshake** : sur le transport local se déroule le même handshake avec HELLO que sur
    le réseau (3, 4). Le client DEVRAIT vérifier l’identifiant de pair du nœud (Noise IK
    avec clé statique connue). Il remarque ainsi si un autre processus a occupé l’adresse
    en premier, et il n’existe pas de second chemin à travers la couche d’appel.
  - **Adresse** sous forme de multiaddr (2) : `/unix/<pfad>`. Sous Windows,
    `/unix/\\.\pipe\<name>` est la named pipe ; lors de la composition, le `/` initial est
    supprimé.
  - **Droits** : tout appel via le transport local est autorisé, comme sans contrôle
    d’accès (8.1), également en mode fermé (8.10, pas d’échéance) et pour `admin.roots.*`
    et `admin.config.set` (la protection contre la prise de contrôle ne s’applique que via
    le réseau). Les tokens propres (`held/`), les révocations et le journal d’audit
    s’appliquent comme d’habitude.
  - **Accès** (DOIT) : uniquement l’utilisateur du système d’exploitation du nœud. Sous
    Unix, un socket avec les permissions `0600`. Sous Windows, une named pipe avec une
    liste de contrôle d’accès réservée au SID de cet utilisateur
    (`D:P(A;;GA;;;<SID>)`) et sans clients via le réseau
    (`PIPE_REJECT_REMOTE_CLIENTS`) ; le client DEVRAIT l’ouvrir avec
    `SECURITY_IDENTIFICATION`. Si un environnement ne peut pas définir la liste de contrôle
    d’accès (Node.js), il PEUT prendre la liste par défaut, qui ne permet aux autres
    utilisateurs que la lecture : le nœud n’envoie qu’une fois que le client a écrit
    (Noise IK, l’initiateur commence).
  - **Double démarrage** : si l’adresse est déjà occupée, le démarrage du transport local
    DOIT échouer (Windows : première instance avec `FILE_FLAG_FIRST_PIPE_INSTANCE`). Un
    fichier de socket derrière lequel personne n’écoute est un reliquat et PEUT être
    supprimé.
  - **Adresse** (par défaut) : Windows `\\.\pipe\alligator-<peer-id als Text>`, sinon
    `node.sock` dans le dossier de `node.json` (11.4). Deux nœuds avec le même seed ne
    peuvent donc pas écouter localement en même temps sous Windows.
  - Les connexions locales n’ont pas d’adresse IP : `admin.peers` affiche comme `adresse`
    le texte `local`, le journal d’audit `ip: null` (9.3). Elles ne comptent pas pour les
    limites par IP (`connectionsPerIp`, `handshakeRate`, 9.2) : seul l’utilisateur du nœud
    atteint le transport local, et un outil ouvre une nouvelle connexion pour chaque
    commande. `connections` et `handshakes` continuent de s’appliquer.
- **Protection contre la prise de contrôle** : `admin.roots.*` et `admin.config.set`
  décident de qui peut obtenir des droits. Elles DOIVENT par défaut être accessibles
  uniquement via le transport local. Via le réseau seulement avec `adminRemote: true`
  (11.4), et alors uniquement avec un token qui désigne la méthode individuellement avec
  `right("…")`. `right_prefix`, `group_right` et `group_prefix` n’y suffisent pas.
  L’authorizer l’impose lui-même : pour ces méthodes, sans `adminRemote`, tout appel via le
  réseau est considéré comme refusé (`ERROR 403`) ; avec `adminRemote`, seule la première
  policy de 8.5 (`right($m)`) s’applique. La protection ne s’applique pas sur le transport
  local. Les tokens d’un root avec une portée n’atteignent jamais ces méthodes (8.12).

### 11.2 Format textuel des tokens

Pour qu’un token parvienne au holder par fichier, messagerie ou code QR :

```
token-text = "alt1" ‖ base32(CBOR [token-bytes, ? seal, ? root-pq-key])
```

base32 comme pour l’identifiant de pair (RFC 4648, minuscules, sans padding ; à la lecture,
la casse est indifférente). Le tableau est le même que celui que fournit `$token` (8.11).

- Profil `classic` : uniquement `token-bytes`, environ 520 caractères (avec une
  restriction, 780).
- Profil `pq` : avec sceau et clé du root, un peu moins de 9 000 caractères. `root-pq-key`
  PEUT manquer si le destinataire a déjà la clé (d’un token antérieur du même root ou de la
  mise en place du root) ; on a alors environ 5 800 caractères. Si la clé manque et que le
  destinataire ne la connaît pas, il la récupère avec `$token`.
- Pour un code QR, les deux sont trop grands. `token-bytes` suffit alors ; le destinataire
  obtient le sceau et la clé auprès de l’émetteur ou d’un pair avec `$token`.

### 11.3 Fichier de clé du root

Comme un nœud, un root a un seed de 32 octets. On en dérive la clé Ed25519 et, dans le
profil `pq`, la clé ML-DSA-65 (8.1). Le fichier est chiffré avec une phrase de passe :

```
root-file = {"v": 1,
              "kdf": ["argon2id", salt: bstr .size 16, m-kib: uint, t: uint, p: uint],
              "nonce": bstr .size 24,
              "ct": bstr}           ; XChaCha20-Poly1305(clé, nonce, CBOR geheim)
geheim     = [? seed: bstr .size 32, ? mldsa-xi: bstr .size 32]
```

- Valeurs par défaut pour Argon2id : 64 Mio, 3 passes, parallélisme 1 (dans Node avec
  noble, environ 0,5 s). Les phrases de passe DEVRAIENT avoir au moins 12 caractères.
- À la lecture, un outil DOIT rejeter des paramètres KDF trop grands avant de calculer : au
  plus 4 Gio (`m-kib` ≤ 4 194 304), `t` ≤ 16, `p` ≤ 8. Sinon, un fichier étranger pourrait
  exiger une quantité de mémoire quelconque.
- **Révocations du root** : l’outil conserve toutes les entrées signées (8.8) dans un
  fichier à côté du fichier de clé (`<datei>.revocations`, séquence CBOR), les vérifie à la
  lecture et en déduit le prochain `seq`. Si une sauvegarde plus ancienne est restaurée, il
  DOIT d’abord aller chercher les entrées sur le réseau (`$revocations`), afin que `seq` ne
  soit pas attribué deux fois. Le fichier est public, mais fait partie de la sauvegarde du
  root.
- Si la partie Ed25519 se trouve sur une YubiKey, `seed` manque, et le fichier ne contient
  que `mldsa-xi`. Les YubiKeys ne prennent pas en charge ML-DSA.
- Les roots DEVRAIENT signer sur une machine sans réseau. Les tokens, sceaux et révocations
  sont transportés sous forme de fichiers (11.2, 11.1 `admin.revocations.put`).
- Un outil avec interface (p. ex. `alligator ui`) PEUT garder en mémoire un root
  déverrouillé, mais DOIT l’oublier de nouveau après un temps sans utilisation
  (l’application : 15 minutes) et NE DOIT PAS enregistrer la phrase de passe. La clé reste
  dans le processus qui signe ; une interface web ne reçoit que des informations publiques
  (identifiant de root, profil, `root-pq-key`).

### 11.4 Configuration d’un nœud

Pour qu’`alligator` puisse configurer de la même façon des nœuds dans tous les langages,
toutes les implémentations lisent de la même façon le même fichier `node.json`. Vecteurs
de test : `vectors/config.json` (Annexe B). La bibliothèque Rust produit un JSON Schema
(draft-07) issu des mêmes règles (`node_config_schema`, pour les éditeurs) ; il est
informatif, la vérification selon cette section fait foi.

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

| Clé | Obligatoire | Défaut | Règle |
|---|---|---|---|
| `v` | oui | – | exactement 1 |
| `seed` | oui | – | chemin du fichier de seed |
| `appKey` | oui | – | 1 à 256 octets UTF-8 (4) |
| `profile` | non | `pq` | `pq` ou `classic` |
| `listen` | non | `[]` | texte multiaddr `/ip4/…`, `/ip6/…`, `/dns/…`, `/dns4/…` ou `/dns6/…`, suivi de `/tcp/<port>` ; depuis 0.87, ensuite en option `/ws` ou `/tls/ws` puis en option `/http-path/<pfad>` (3.1). Une entrée avec `/tls/ws` (aussi écrit `/wss`) exige `ws.tls` (sinon `conflict` sur cette entrée). `/ip4/0.0.0.0/…` n’écoute qu’en IPv4, `/ip6/::/…` qu’en IPv6 (depuis 0.79, PLANUNG J1) ; pour les deux familles, deux entrées, volontiers avec le même port |
| `announce` | non | `null` | adresses du record propre (2) : liste de textes multiaddr (sous-ensemble de 2), au plus 16, aucune en double ; `null` = les adresses publiques de `listen`. Dans `admin.config.get`, pas dans `.set` |
| `mdns` | non | désactivé | mDNS sur le LAN (2, depuis 0.100) : `true` = `{"answer": true, "ask": true}`, `false` ou absent = les deux désactivés, ou un objet avec `answer` (répondre aux requêtes portant sur l’identifiant masqué) et `ask` (demander soi-même quand une connexion est nécessaire ; après une recherche sans réponse, aucune autre pour le même pair pendant 10 min, mais de nouveau immédiatement après un changement de réseau, 13.1) ; parties absentes `false`. Erreurs `mdns` `type`, `mdns.<k>` `unknown`/`type` ; `ask` avec `metadata: 2` est une erreur `conflict` sur `mdns`. `admin.config.get` montre toujours l’objet ; pas dans `.set` |
| `connect` | non | activé | Gestionnaire de connexions (13.1, depuis 0.100) : `true` ou absent = `{"pkarr": true, "lookup": true, "punch": true, "keep": []}`, `false` = le gestionnaire ne cherche rien et ne contacte que les indications de l’application (depuis 0.102 ; temps d’attente et limites restent valables), ou un objet avec `pkarr` (consulter les relais sous `pkarr`, jamais au niveau de métadonnées 2), `lookup` (`$lookup` auprès d’au plus trois pairs connectés, les relais d’abord), `punch` (lancer de soi-même le hole punching, depuis 0.108 ; n’agit qu’avec `"nat": {"punch": true}`) et `keep` (pairs permanents, depuis 0.102 : au plus 16, chacun un peer-ID sous forme texte ou un ticket `alg1…`, aucun peer-ID en double, pas le sien) ; parties absentes comme avec `true`. Erreurs comme pour `nat` ; `keep` pas une liste ou une entrée pas du texte `type`, invalide `format`, en double `duplicate`, plus de 16 `range`, son propre peer-ID au démarrage. `admin.config.get` montre l’objet ou `false` ; pas dans `.set` |
| `pkarr` | non | `[]` | Au plus 8 URL de relays pkarr (`http://` ou `https://`, puis un hôte ; au plus 256 caractères, ASCII visible sans `?` ni `#`) ; vide = pkarr désactivé (2, 14.2). Avec `metadata: 2`, une erreur (`conflict`). Dans `admin.config.get`, pas dans `.set` |
| `roots` | non | `[]` | identifiants de root sous forme textuelle (8.11) ou objets `{"id", "scope"}` avec une portée (8.12, depuis 0.96 ; la forme `{"id", "groups"}` de 0.82 est une erreur `unknown`), aucun identifiant en double, même pas sous les deux formes ; dans le profil `pq`, aucun issu de `classic`. Erreurs avec chemin : `roots[i]` `type` ; `roots[i].id` `missing`/`format`/`profile`/`duplicate` ; `roots[i].scope` `type` ; clé inconnue `roots[i].x` ou `roots[i].scope.x` `unknown` ; `roots[i].scope.prefixes[j]` ou `…groups[j]` `format`/`duplicate`, plus de 32 `range` |
| `mode` | non | `closed` | `closed` ou `open` (8.10) |
| `metadata` | non | `1` | niveau de métadonnées 0–2 (5.3) ; bits 0–1 des features dans le HELLO |
| `access` | non | `null` | chemin d’`access.datalog` (8.4) ; `null` = aucun droit de groupe local |
| `limits` | non | 9.2 | objet avec les limites ci-dessous |
| `adminRemote` | non | `false` | `true` ou `false` : `admin.roots.*` et `admin.config.set` également via le réseau (11.1) |
| `trustGroupsFrom` | non | `null` | De quels roots le nœud croit les groupes (13.5, depuis 0.95) : `null` = de tous les roots auxquels il fait confiance ; sinon une liste d’identifiants de root sous forme textuelle (8.11), aucun en double, règles de profil comme pour `roots` ; vide = d’aucun. Erreur `trustGroupsFrom` `type` ou `trustGroupsFrom[i]` `format`/`duplicate`. Une entrée qui ne figure pas sous `roots` (et n’est pas non plus la clé propre) est autorisée, mais ne compte pour rien ; `node check` en avertit, ainsi qu’en présence de plusieurs roots sans `trustGroupsFrom`. Dans `admin.config.get` et `.set` |
| `local` | non | `null` | transport local (11.1) : `null` = adresse par défaut, chemin (relatif à `node.json` ; sous Windows commençant par `\\.\pipe\`) ou `false` = désactivé |
| `load` | non | `false` | `true` ou `false` : proposer `node.load.get` et `node.load.watch` (13.5, 14.2). Dans `admin.config.get`, pas dans `.set` |
| `nat` | non | `true` | Aide NAT et hole punching (13.2, 13.4) : `true` (tout), `false` (rien) ou individuellement `{"observe", "dialback", "punch"}` avec `true`/`false` pour chacun, entrées manquantes `true` (depuis 0.78, PLANUNG Y1–Y5). `observe` propose `node.nat.observed`, `dialback` `node.nat.dialback`, `punch` `node.nat.punch` et `node.nat.sync` et autorise le hole punching. Dans la configuration vérifiée, toujours sous forme d’objet. Dans `admin.config.get`, pas dans `.set` |
| `portMapping` | non | `false` | `true` ou `false` : demander au routeur par UPnP-IGD une redirection du port propre (13.2), uniquement pour les adresses IPv4 de `listen`. Dans `admin.config.get`, pas dans `.set` |
| `relay` | non | `{"serve": false, "use": []}` | objet ; `serve` : proposer `node.relay.*` aux pairs qui en ont le droit ; `use` : au plus 4 adresses de relay `…/tcp/<port>/alg-relay/<peer-id>`, aucune en double, auprès desquelles le nœud maintient une réservation (13.3 ; aussi via WebSocket, 2). Dans `admin.config.get`, pas dans `.set` |
| `ws` | non | `{"origins": [], "trustedProxies": [], "tls": null}` | objet (3.1, depuis 0.87) ; les entrées manquantes reçoivent la valeur par défaut. `origins` : au plus 64 origins `http://` ou `https://` avec hôte et port optionnel, sans chemin, aucune en double, ou exactement `["*"]` ; vide = aucun navigateur. `trustedProxies` : au plus 16 adresses IP ou préfixes (`a.b.c.d/n`, `ip6/n`), aucun en double. `tls` : `null` ou `{"cert": pfad, "key": pfad}` avec des fichiers PEM, les deux non vides. Précisions depuis 0.88 : hôte comme en 2 (nom DNS, IPv4 ou `[IPv6]`), port 1–65535 sans zéro initial, longueur de préfixe 0–32 ou 0–128 sans zéro initial ; les entrées restent telles qu’elles sont écrites, et « en double » signifie un texte identique (le nœud compare de même `Origin` en tant que texte, 3.1). Dans `admin.config.get`, pas dans `.set` |
| `proxy` | non | `null` | Proxy HTTP pour les connexions sortantes (3.1, depuis 0.87) : `null` = d’après les variables d’environnement `HTTPS_PROXY`/`HTTP_PROXY` avec `NO_PROXY`, `false` = aucun, ou `http://host:port` (ASCII visible, au plus 256 caractères ; hôte et port comme pour `ws.origins`, depuis 0.88 expressément sans utilisateur et sans chemin). Dans `admin.config.get`, pas dans `.set` |
| `hw` | non | `null` | équipement matériel pour `node.load.*` sous la forme `hw` de 13.5 (points : une puissance de deux fois 25) ; pas un objet : `type`, clé inconnue à l’intérieur : `unknown` avec un chemin comme `hw.cpu.smt`, toute autre erreur `format` sur `hw`. Dans `admin.config.get`, pas dans `.set` |
| `invite` | non | `null` | Invitations (2, depuis 0.83) : `null` = désactivé, sinon `{"groups": [1*16 name], "confirm": false}` : les groupes que les invitations peuvent attribuer (portée du root d’invitation), et si chaque utilisation doit être confirmée. Erreurs comme pour les roots avec une portée, avec les chemins `invite.groups` et `invite.groups[i]` ; `confirm` non booléen `type` ; autre clé `unknown` ; pas un objet `type` sur `invite`. Dans `admin.config.get`, pas dans `.set` |

| Limite | Défaut | Plage | | Limite | Défaut | Plage |
|---|---|---|---|---|---|---|
| `connections` | 1024 | 1–1 000 000 | | `bufferedBytes` | 8 388 608 | 65 536–2^30 |
| `connectionsPerPeer` | 4 | 1–1024 | | `tokensPerPeer` | 8 | 1–64 |
| `connectionsPerIp` | 16 | 1–65 536 | | `tokenSize` | 4096 | 256–65 536 |
| `handshakes` | 64 | 1–65 536 | | `tokenBlocks` | 8 | 1–64 |
| `handshakeRate` | 10 | 1–10 000 | | `datalogFacts` | 1000 | 1–100 000 |
| `idleTimeoutS` | 300 | 0–86 400 (0 = jamais) | | `datalogIterations` | 100 | 1–10 000 |
| `inboundCalls` | 64 | 1–4096 | | `datalogTimeMs` | 5 | 1–1000 |
| `admissionS` | 10 | 1–60 (échéance jusqu’à l’admission, 8.10) | | `handlerTimeoutS` | 300 | 0–86 400 (0 = jamais ; durée maximale, 4) |
| `dials` | 8 | 1–256 (tentatives de connexion simultanées, 13.1 ; depuis 0.101) | | `dialsPerIp` | 10 | 1–1000 (tentatives par minute et par IP cible ; depuis 0.101) |
| `keyFetchesPerIp` | 10 | 1–10 000 (récupérations de clés statiques par minute et par IP, 4.1 ; depuis 0.101) | | `holds` | 256 | 0–65 536 (`node.conn.hold` ouverts dans le nœud, 13.1 ; 0 = aucun ; depuis 0.102) |

- **Strict** : les clés inconnues, également dans `limits`, sont des erreurs ; les fautes de
  frappe se remarquent ainsi. Les valeurs manquantes reçoivent la valeur par défaut.
- **Nombres** : nombres entiers dans la plage. `1.0`, `1e3` et `6.4e1` sont considérés comme
  des nombres entiers, car JavaScript ne les distingue pas de `1`, `1000` et `64`.
- **Adresses** : IPv4 uniquement en notation pointée sans zéros initiaux, IPv6 selon la
  RFC 4291 sans zone (`%eth0` dépend de la machine), noms DNS composés de labels avec
  `A–Z a–z 0–9 -`. Port 0–65 535 sans zéros initiaux ; 0 signifie « choisi par le
  système ».
- **Chemins** (`seed`, `access`, `ws.tls.cert`, `ws.tls.key`) : relatifs au dossier de
  `node.json`.
- **Fichier de seed** : exactement 64 caractères hexadécimaux, espaces en fin autorisés. Les
  outils le créent avec les permissions `0600` et n’écrasent jamais un fichier existant.
  Sous Unix, un nœud DEVRAIT avertir au démarrage si d’autres utilisateurs ont le droit de
  le lire.
- **Clé au premier démarrage** (depuis 0.110) : si le fichier de seed manque au démarrage
  d’un nœud et que tout le reste est sans erreur, le nœud le crée avec un seed aléatoire
  (`0600`, jamais par-dessus un fichier existant ; si un second démarrage est plus rapide,
  c’est son seed qui vaut) et le signale à l’application (`newKey`), qui DEVRAIT
  l’afficher : c’est un nouvel identifiant de pair, et pour un nœud qui existait déjà, cela
  veut dire que son dossier manque. Si le fichier ne peut pas être créé, ou s’il existe mais
  n’est pas valide, cela reste une erreur. Les outils qui ne font que lire `node.json`
  (`node check`, tickets) n’en créent pas et signalent `seed` `missing`.
- **Erreurs** : un nœud vérifie tout avant le démarrage et signale toutes les erreurs en une
  fois, chacune avec un chemin (`limits.tokenSize`, `roots[2]`) et un code (`missing`,
  `type`, `range`, `format`, `unknown`, `duplicate`, `profile`, `conflict`), triées par
  chemin. En présence d’une erreur, il ne démarre pas.
- La clé propre fait implicitement partie des roots (8.1) et ne figure pas dans `roots`.
- **Roots avec une portée** (depuis 0.82) : `groups` comporte 1 à 16 noms de groupe (8.3,
  non vides), aucun en double. Erreurs : `id` ou `groups` absent, `missing` ; pas une
  chaîne ou pas une liste, `type` ; liste vide ou trop longue, `range` ; nom invalide,
  `format` ; nom en double, `duplicate` ; autre clé dans l’objet, `unknown` ; une entrée
  qui n’est ni une chaîne ni un objet, `type` sur `roots[i]`. `id` et `groups` sont
  vérifiés indépendamment : une entrée aux `groups` erronés compte aussi pour `duplicate`
  et `profile` (sur `roots[i]`). La configuration vérifiée contient l’identifiant de root en
  minuscules et `groups` inchangé.
- **Stockage des tokens** (DEVRAIT, 8.7) : les tokens présentés se trouvent dans le
  sous-dossier `tokens/` à côté de `node.json`, un fichier par token. Nom : `token-ref`
  sous forme de 32 caractères hexadécimaux minuscules. Contenu : le CBOR de la réponse de
  `$token` (`[token-bytes, ? seal, ? root-pq-key]`). L’écriture passe par un fichier
  temporaire et un renommage. À la lecture, le nœud DOIT vérifier le hash et effacer une
  entrée qui ne correspond pas. Limite supérieure comme pour le cache des tokens (9.2) ;
  l’éviction se fait selon la dernière utilisation, au démarrage selon la date de
  modification des fichiers.
- **Stockage des révocations** (DEVRAIT, 8.8) : les entrées se trouvent dans le sous-dossier
  `revocations/` à côté de `node.json`, un fichier par root. Nom : `root-id` sous forme de
  caractères hexadécimaux minuscules. Contenu : CBOR
  `[höchste seq, [* eintrag], lückenlose seq]`, entrées par `seq` croissant. Un fichier
  plus ancien à deux éléments est considéré comme sans lacune jusqu’à 0 (le nœud redemande
  tout une fois).
  L’écriture passe par un fichier temporaire et un renommage. Le fichier n’est pas digne de
  confiance : au démarrage, le nœud vérifie de nouveau chaque entrée (8.8) et efface les
  entrées expirées ; avant chaque requête, il efface de nouveau les entrées expirées.
- **Journal d’audit** (DEVRAIT, 9.3) : sous-dossier `audit/` à côté de `node.json`. Un
  fichier `JJJJ-MM-TT` par jour (UTC) avec les entrées sous forme de séquence CBOR
  (`audit-entry` les unes à la suite des autres), ajoutées à la fin. Les log-keys (14.3) se
  trouvent dans `audit/keys` sous forme de CBOR
  `[* [beginn-ms: uint, key: bstr .size 32]]`. Pour raccourcir un fichier, il est réécrit
  via un fichier temporaire et un renommage. Lors du nettoyage, le nœud lit chaque fichier
  journalier jusqu’à la première entrée corrompue et le réécrit sans le reste corrompu ; si
  rien n’est lisible, il l’efface.
- **Tokens propres** (DEVRAIT, 11.1) : les tokens que le nœud présente en tant que holder se
  trouvent dans le sous-dossier `held/` à côté de `node.json`, nom et contenu comme dans
  `tokens/`. Au démarrage, il les charge et vérifie le hash comme là-bas. Un token d’un
  root étranger (invitation, depuis 0.84) a en plus à côté de lui
  `held/<token-ref>.root` avec l’identifiant de root sous forme textuelle (11.2) et une fin
  de ligne ; ce fichier n’est pas un token. Un token issu d’une invitation a en outre
  `held/<token-ref>.from` avec `<peer-id> <unix-s>` et une fin de ligne : le nœud invitant
  sous forme textuelle et le moment où le token est arrivé (depuis 0.86, 2, PLANUNG IR5).
  Le nœud le renouvelle ensuite ; sans `.from` (p. ex. après `admin.tokens.put`), non.
  Depuis 0.94 suivent facultativement les lignes `devices <peer-id> …` (les autres
  appareils du nœud invitant) et `lost <peer-id> …` (ceux qu’ils ont déclarés perdus),
  séparés chacun par une espace (2, PLANUNG IG3, IG8).
- **Invitations** (depuis 0.83, 2) : sous-dossier `invites/` à côté de `node.json` avec
  `root.seed` (seed du root d’invitation) et un fichier `<id>` par invitation
  (`invite-record`, Annexe C), depuis 0.94 aussi `devices` (`invite-devices`, Annexe C :
  les appareils propres et les messages restant à remettre ; absent ou corrompu = aucun).
  Les autres noms qu’il contient ne sont pas des enregistrements. Au démarrage avec
  `invite`, le nœud charge le root d’invitation après son root propre et avant
  `revocations/`, afin que les révocations de ce root soient chargées.
- **Écriture par le nœud** (11.1) : `node.json` est écrit via un fichier temporaire et un
  renommage, indenté avec des tabulations ; l’ordre des clés et les espaces PEUVENT changer
  à cette occasion. `access.datalog` est entièrement réécrit, les commentaires et l’ordre
  des lignes ne sont pas conservés. Qui modifie à la main l’un de ces fichiers pendant que
  le nœud s’exécute DEVRAIT le redémarrer ensuite ; si le nœud écrit entre-temps, c’est le
  dernier à écrire qui l’emporte.
- **Démarrage** (DEVRAIT) : un nœud n’accepte des connexions qu’une fois son contrôle
  d’accès complet, dans cet ordre : authorizer avec les roots de `roots` et le root propre
  (8.1), droits de groupe locaux issus d’`access` ; puis charger `revocations/` pour tous
  ces roots (8.8) et intégrer les revocation IDs dans l’authorizer ; puis `tokens/` et
  `held/`.
  Les fichiers de `revocations/` relatifs à un root qui ne figure plus dans `roots`
  restent en place, mais ne sont pas chargés (au cas où le root reviendrait) ; ils sont
  effacés après `until` comme toutes les entrées.
- **Clés ML-DSA des roots** (profil `pq`) : `roots` ne contient que des identifiants de
  root. Un nœud reprend la clé publique ML-DSA-65 (`root-pq-key`, 8.11) du premier token
  valide du root ou d’`admin.roots.add` et l’enregistre comme `roots/<root-id hex>.pq` à
  côté de `node.json`. Jusque-là, il ne peut pas vérifier les révocations de ce root et les
  rejette avec `root`. `admin.roots.add` avec `root-pq-key` pour un root déjà connu auquel
  la clé manque encore DOIT reprendre la clé immédiatement et vérifier les entrées en
  attente, et pas seulement au prochain démarrage.
  Au démarrage, il lit les fichiers `.pq` avant de charger `revocations/`. S’il en manque
  un, les entrées enregistrées de ce root restent en place sans être vérifiées (le fichier
  n’est pas écrasé) et sont vérifiées dès que la clé est connue ; leurs revocation IDs sont
  alors immédiatement intégrées dans l’authorizer, avant même que le token qui a apporté la
  clé n’admette un pair.
- **Transport local** (11.1) : un nœud issu de `node.json` écoute en plus à l’adresse
  indiquée par `local`, sans indication à l’adresse par défaut (Windows
  `\\.\pipe\alligator-<peer-id>`, sinon `node.sock` à côté de `node.json`). Avec `false`,
  il n’écoute pas localement ; `alligator` ne se connecte alors que via le réseau.
  Un chemin vide donne `format`, un autre type `type`. `local` figure dans
  `admin.config.get`, mais pas dans `admin.config.set` (sinon une erreur pourrait couper
  l’accès local).
- `admin.config.get` fournit ces valeurs, `admin.config.set` vérifie selon les mêmes règles
  (11.1).

### 11.5 Mises à jour et démarrage de l’application

L’application de bureau (`alligator ui`) récupère elle-même les mises à jour ; elles sont
signées comme des révocations (8.8) par un **root de release**, un fichier de root
ordinaire (11.3). Ce DEVRAIT être un root à part, pas le root d’un réseau.

- **Manifeste** : `update-payload` (Annexe C) avec identifiant de root, version
  `MAJOR.MINOR.PATCH`, date (secondes Unix), texte et, pour chaque cible
  (`windows-x86_64`, `macos-aarch64`, `linux-x86_64`, …), l’adresse, le SHA-256 et la
  taille de l’installateur. Signé comme une révocation : `classic` `COSE_Sign1` avec
  Ed25519, `pq` `COSE_Sign` avec Ed25519 et ML-DSA-65 ;
  `external_aad = "alligator/2 update"`. Une révocation n’est donc pas une mise à jour, et
  inversement. Au plus 64 Ko, installateur au plus 256 Mo.
- **Ancre de confiance** : identifiant de root et, dans le profil `pq`, la clé ML-DSA du
  root de release (qui DOIT correspondre à l’identifiant de root). Intégrée à la
  compilation (`ALLIGATOR_UPDATE_URL`, `ALLIGATOR_UPDATE_ROOT`,
  `ALLIGATOR_UPDATE_ROOT_PQ_KEY`) ou configurée dans l’application à partir du fichier
  produit par `alligator release trust` (`update.json` dans le dossier de configuration de
  l’application ; elle a priorité sur celle intégrée).
- **L’application n’accepte une mise à jour que** si la signature correspond à l’ancre de
  confiance, si la version est strictement supérieure à la sienne (pas de retour en
  arrière) et si l’installateur téléchargé a exactement la taille et le SHA-256 du
  manifeste. Sinon, elle n’installe rien. Comme la signature protège le contenu, `http://`
  ou un chemin local (partage sur le LAN) suffit ; `https://` viendra avec TLS. Qui
  contrôle la connexion peut seulement retenir des mises à jour, pas les falsifier.
- **Installation** (Windows) : l’application arrête les nœuds démarrés, lance
  l’installateur NSIS avec `/P /UPDATE /R` (passif, en tant que mise à jour, redémarrer
  ensuite) et se ferme. Ailleurs, elle ouvre l’installateur pour l’utilisateur.
- **Signature** : `alligator release sign --version 1.2.3 --installer [ziel=]datei…
  [--base-url http://…/]`, vérification avec `release show`, ancre de confiance avec
  `release trust`.
- **Le démarrage à l’ouverture de session** peut être désactivé et l’est par défaut :
  Windows, valeur `Alligator` sous
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, macOS un LaunchAgent, Linux une
  entrée dans `~/.config/autostart`. Démarrée ainsi (`--autostart`), l’application ne
  montre que l’icône dans la zone de notification. Elle démarre à chaque lancement les
  nœuds marqués « Démarrer avec l’application » (« Mit der App starten » ; liste
  `autostart-nodes.json` dans le dossier de configuration).
- **Processus enfants** : les engines qu’`alligator run` ou l’application démarre comme
  processus distincts (`node`, `go`) se terminent avec eux, même après un plantage
  (Windows : job object avec `KILL_ON_JOB_CLOSE` ; Linux et macOS suivront).

## 12. Workflows (facultatif, pas encore décidé)

> **Statut :** Cette section est une version préliminaire. La pertinence d’un système de flux
> reste à déterminer. Les workflows s’appuient uniquement sur le protocole et ne changent rien au
> format sur le fil ; une implémentation d’Alligator v2 n’est pas OBLIGÉE de les proposer. Si un
> système de flux est construit, la présente section s’applique.

Un **workflow** (« flow ») combine des méthodes qui existent déjà dans le réseau en une nouvelle
méthode. Pour ses appelants, c’est une méthode ordinaire. Un nœud doté d’un moteur de flux,
l’**hôte de flux**, l’exécute en appelant lui-même les méthodes d’autres nœuds. Le protocole
sur le fil reste pour cela inchangé.

```
Appelant ──CALL flow.bestellung──▶ Hôte de flux ──CALL lager.reservieren──▶ Nœud A
                                       │        ──CALL preis.berechnen───▶ Nœud B
         ◀──────DONE (résultat)────────┘
```

### 12.1 Document de flux

```
flow = {"name": tstr,                    ; la méthode s'appelle alors flow.<name>
        "kind": 0..3,
        ? "desc": tstr,
        "args": schema, "result": schema, ; comme en 7.2
        ? "item": schema, ? "input": schema,
        "steps": {+ step-id => step},
        "result-expr": cel,               ; résultat du flux
        ? "layout": any}                  ; positions dans l'éditeur, ne fait pas partie du hash
step = {"call": [[+ peer-id], methode: tstr],
        "args": cel,                       ; doit donner un tableau
        ? "if": cel,                       ; n'exécuter l'étape que si vrai
        ? "each": cel,                     ; pour chaque élément d'une liste ou du flux d'entrée
        ? "out": bool,                     ; les résultats deviennent des items du flux de sortie
        ? "timeout-ms": uint, ? "retry": 0..5,
        ? "fallback": cel}                 ; valeur de remplacement si l'étape échoue
step-id = tstr                             ; lettres, chiffres, _
cel     = tstr                             ; expression en CEL
```

- Le flux est encodé de manière déterministe (5.4) ; `flow-hash =
  BLAKE2s-256(Bytes ohne "layout")[0..16]` est sa version.
- Les **expressions** sont écrites en **CEL** (Common Expression Language). CEL n’est pas
  Turing-complet, s’exécute de manière isolée et a une limite de coût. Sont disponibles :
  `args` (arguments du flux), `steps.<id>.result`, `steps.<id>.items` (items d’un
  flux de sortie, sous forme de liste), `item` (à l’intérieur de `each`), `input` (flux
  d’entrée, seulement dans `each`) et `caller` (peer-ID de l’appelant en octets).
- **Ordre** : Une étape dépend de toutes les étapes que ses expressions utilisent via
  `steps.<id>`. Les cycles sont une erreur. Les étapes indépendantes s’exécutent en parallèle.
- **Cible** : Les peer-ID dans `call` sont essayés dans l’ordre. Le suivant est essayé
  lorsque la connexion échoue ou que l’appel se termine par 404, 429, 500 ou
  502.
- Un flux de kind 2 a au plus une étape avec `"out": true`.

### 12.2 Déploiement

- L’admin envoie le flux à l’hôte de flux avec `admin.flows.put`. L’hôte DOIT le vérifier avant
  de l’enregistrer : schéma, cycles, expressions CEL compilables, limites (12.4).
- L’hôte le propose ensuite comme méthode `flow.<name>`. Elle reçoit un nouvel ID
  (ajouté à la fin, 7), le manifeste un nouveau hash, `$describe` les schémas du
  flux. Si un flux est remplacé, il conserve son ID.
- Un flux NE DOIT PAS appeler de méthodes `$`, de méthodes `admin.` ni de méthodes `flow.`.
  Cela empêche les boucles sur plusieurs hôtes et le détournement d’un flux
  à des fins d’administration. Les flux imbriqués sont prévus pour une version ultérieure.

### 12.3 Droits

- **Appeler le flux** nécessite un droit ordinaire auprès de l’hôte, p. ex.
  `right("flow.bestellung")`.
- **Le flux** appelle les méthodes avec l’identité de l’hôte. L’hôte a pour cela besoin
  d’un token avec exactement ces droits (**token de flux**). L’admin les déduit du
  flux lors du déploiement et fait émettre le token par le root, avec
  `right(...)` pour chaque méthode appelée et une restriction aux nœuds cibles :
  `check if node($n), {hex:…, hex:…}.contains($n);`.
- Celui qui peut appeler le flux déclenche ainsi les méthodes qui sont derrière, mais uniquement
  de la manière prévue par le flux (comme une procédure stockée). Les outils DOIVENT afficher,
  lors du déploiement, quels droits un flux transmet de cette façon.
- Poursuivre les appels au nom de l’appelant d’origine ne serait possible qu’avec des blocs
  tiers (Datalog v3.2). Ceux-ci ne sont pas autorisés en v2.0 (8.2). À la place, l’hôte
  DOIT consigner chaque exécution, avec l’appelant, dans le journal d’audit.

### 12.4 Exécution et limites

- Si une étape échoue et n’a pas de `fallback`, le flux se termine par `ERROR` : le code
  de l’étape pour un 4xx, sinon 500 ; le message indique le `step-id`.
- Si l’appelant annule (499), l’hôte DOIT annuler avec 499 tous les sous-appels
  en cours.
- Limites par exécution (recommandations, section 9.2) : 100 étapes, 60 s de durée,
  16 sous-appels simultanés, 8 Mo de données intermédiaires, 10 000 unités de coût par
  expression CEL. Si l’une d’elles est dépassée, l’exécution se termine par `ERROR 500`.
- Une exécution ne vit que le temps de l’appel. Les workflows de longue durée avec état
  enregistré, les déclencheurs planifiés et le code propre dans les étapes sont prévus pour
  des versions ultérieures.

## 13. Établissement de la connexion, traversée de NAT et répartition de charge

Ces briques s’appuient sur le protocole : appels, flux, tokens et enregistrements
d’adresses. Elles ne nécessitent aucun nouveau type de frame.

### 13.1 Gestionnaire de connexions

Chaque implémentation DEVRAIT proposer un gestionnaire de connexions. L’application indique
seulement un peer-ID ; le gestionnaire trouve les adresses, établit la connexion, la
maintient et la rétablit. Il fait partie du nœud en fonctionnement : toutes les connexions du
nœud, celles qu’il a établies comme celles qu’il a acceptées, se trouvent dans un pool par
peer-ID ; 5.2 dit laquelle est préférée.

| TS | Go | Rust | Rôle |
|---|---|---|---|
| `nodeConnect` | `NodeConnect` | `node_connect` | fournit la connexion préférée vers un peer-ID ou en établit une ; au choix avec des adresses comme indications et sa propre échéance |
| `nodeCall` | `NodeCall` | `node_call` | la même chose et, par cette connexion, un appel (kind 0) par nom |
| `nodeDial` | `NodeDial` | `node_dial` | ne contacte que les adresses indiquées, sans recherche, sans temps d’attente et sans les limites de tentatives ; la connexion entre dans le pool |
| `onPeer` | `OnPeer` | `on_peer` | option au démarrage du nœud : signale chaque changement d’état d’un pair |

- **Déroulement** de `nodeConnect` :
  1. S’il existe une connexion préférée ouverte (5.2), elle est immédiatement le résultat.
  2. Si un établissement vers ce pair est déjà en cours, tous attendent ce même établissement.
     Il y en a au plus un en cours par pair.
  3. Si le temps d’attente après un établissement échoué court encore et qu’il n’y a pas de
     nouvelles indications, l’erreur `backoff` arrive immédiatement (ci-dessous).
  4. Sinon, le gestionnaire interroge toutes les sources en même temps et commence à contacter
     dès que la première adresse est là. L’établissement entier a une échéance de 15 s.

  Il échoue s’il n’y a aucune adresse, si toutes les tentatives échouent, si l’échéance
  expire ou si une limite de connexions est atteinte (`limit`, 9.2).
- **Sources** (depuis 0.100). Toutes commencent immédiatement, sans s’attendre les unes les
  autres ; chaque adresse entre dans la course en cours dès qu’elle est là :
  1. les indications : adresses que l’application indique, ou celles d’un ticket sous
     `connect.keep`,
  2. le carnet d’adresses (2),
  3. mDNS, seulement avec `mdns.ask` (11.4), au plus 3 s ; avec parcimonie selon 2,
  4. pkarr auprès des relays de `pkarr`, seulement avec `connect.pkarr` et pas au niveau de
     métadonnées 2, au plus 5 s par relay,
  5. `$lookup` (7.1), seulement avec `connect.lookup`, auprès d’au plus 3 pairs connectés :
     d’abord les relays de `relay.use`, puis les connexions les plus anciennes, jamais via le
     transport local, au plus 5 s par pair. Un record trouvé entre dans le carnet d’adresses.

  Les adresses du carnet d’adresses, de pkarr et de `$lookup` sont filtrées comme des adresses
  d’autrui (2), les indications non.
- **Course** (depuis 0.100, « Happy Eyeballs » selon 2, avec des adresses ajoutées en cours de
  route) : Les adresses pas encore tentées attendent dans cinq classes ; la plus petite passe
  d’abord :

  | Classe | Adresses |
  |---|---|
  | 0 | les indications directes, dans leur ordre |
  | 1 | LAN : toutes les adresses non publiques, y compris le loopback et les chemins locaux |
  | 2 | les autres adresses directes |
  | 3 | via un relay vers lequel une connexion est déjà ouverte |
  | 4 | via d’autres relays |

  Dans les classes 1 à 4, IPv6 vient d’abord, puis IPv4 et IPv6 en alternance. La tentative i
  commence 250 ms après la tentative i−1, ou immédiatement si plus aucune n’est en cours. Une
  tentative via un relay commence au plus tôt 500 ms après la première tentative directe. Le
  premier handshake complet l’emporte.
- **Partager la connexion au relay** : Pour un chemin via un relay, le gestionnaire prend une
  connexion ouverte à ce relay, y compris celle de la réservation (13.3). S’il doit en ouvrir
  une exprès pour cela, il la ferme en douceur (`$goaway`, motif 0) dès que la dernière
  connexion interne qui y passe se termine.
- **Premier message** : Sur chaque connexion qu’il a lui-même composée, le nœud appelle
  `$manifest` juste après le handshake. Il en a de toute façon besoin pour les appels par nom,
  et un répondeur en mode fermé peut ensuite envoyer des frames et récupérer les tokens, au lieu
  de couper la connexion à l’échéance (4, 8.10).
- **États** d’un pair, tels que `onPeer` et `admin.status` (`keep`, annexe C) les nomment :

  | État | Signification |
  |---|---|
  | `idle` | aucune connexion, aucun établissement, aucun temps d’attente |
  | `connecting` | aucune connexion utilisable, un établissement est en cours |
  | `direct` | la connexion préférée est directe |
  | `relayed` | la connexion préférée passe par un relay |
  | `punching` | comme `relayed`, et le hole punching (13.4) est en cours |
  | `backoff` | le dernier établissement a échoué, le temps d’attente court |
  | `closing` | la dernière connexion est en cours de démantèlement (6.6), il n’y en a pas d’autre |
- **Reconnexion** : Le temps d’attente entre les tentatives vers le même pair croît
  exponentiellement (1 s, 2 s, 4 s … au plus 5 min) avec ±20 % d’aléa. Après un succès,
  il recommence à 1 s. Il commence après un établissement échoué, pas après la fin d’une
  connexion. Tant qu’il court, le gestionnaire ne contacte pas ce pair : quiconque en a
  besoin reçoit aussitôt l’erreur `backoff` avec le temps restant, sans trafic réseau. De
  nouvelles indications l’annulent (depuis 0.101) : une adresse de l’application absente de
  la dernière tentative, un record du pair avec un `seq` plus élevé ou un changement de réseau
  (depuis 0.109). Toute connexion avec ce pair met aussi fin au temps d’attente, quel que soit
  le côté qui l’a composée. Ne comptent pas comme établissement échoué une annulation par
  l’application, l’arrêt du nœud et `limit`.
- **Répéter des appels** : `nodeCall` répète exactement une fois et seulement après `421`
  (6.4), car le handler ne s’est alors certainement pas exécuté ; la répétition passe par une
  autre connexion. Les appels ouverts d’une connexion interrompue se terminent localement par
  `502` (5.1) et ne sont pas répétés : le gestionnaire ne sait pas si le handler s’est exécuté.
  C’est l’application qui en décide, p. ex. d’après `"idempotent": true` dans `$describe`
  (7.2).
- **Pairs permanents** (depuis 0.102) : Le gestionnaire établit au démarrage les pairs de
  `connect.keep` (11.4, peer-ID ou ticket dont les adresses sont des indications) et les
  maintient. Si la connexion se termine sans `$goaway` ou après l’inactivité (motif 1), il la
  rétablit après 1 s ±20 %, après un `$goaway` pour un autre motif immédiatement. Un `$goaway`
  dû à une limite (motif 3) compte comme un établissement échoué ; ensuite il la rétablit dès
  que le temps d’attente est écoulé. Personne n’a besoin de le demander. Les relais de
  `relay.use` sont maintenus par le nœud tant qu’il y détient une réservation (13.3) ; la
  connexion de la réservation vient du gestionnaire, et si elle disparaît (`$goaway`, par
  exemple comme connexion en double selon 5.2), il réserve aussitôt à nouveau via la
  connexion préférée. Toutes les autres connexions sont créées à la demande et se ferment
  après l’idle timeout (9.2).
- **Maintien sans octets** (depuis 0.102) : Pour que l’autre côté ne ferme pas une connexion
  maintenue après son idle timeout, celui qui la maintient appelle **`node.conn.hold`**
  (ID 82, kind 2, `[]`, aucun item, résultat `null`). L’appel reste ouvert jusqu’à ce qu’un
  côté y mette fin ou dise `$goaway` ; selon 9.2, un appel ouvert signifie que la connexion
  n’est pas inactive. Il ne déclenche pas de `$ping` (5) : au repos rien ne passe sur la
  connexion ; un pair mort est détecté par le keepalive du transport, un programme bloqué
  seulement par le prochain véritable appel. `node.conn.hold` ne nécessite aucun droit
  (comme `node.nat.*`), en mode fermé seulement après l’admission (8.10). Au plus un par
  connexion et `limits.holds` (256 par défaut) dans le nœud, sinon `ERROR 429` ; le
  gestionnaire maintient alors sans lui et rétablit la connexion après l’inactivité.
- **Direct plutôt que relay** (depuis 0.108) : Si un chemin via un relay l’emporte lors de
  l’établissement, les tentatives directes déjà lancées se poursuivent jusqu’à leur échéance de
  handshake ; si l’une d’elles réussit, elle est préférée, et la connexion via le relay se
  termine par `$goaway` (motif 4). Si la connexion préférée vers un pair passe par un relay, que
  le nœud en est l’initiateur et que le côté distant propose `node.nat.punch`, le gestionnaire
  lance de lui-même le hole punching (13.4), à condition que `"nat": {"punch": true}` et
  `"connect": {"punch": true}` soient en vigueur. Seul l’initiateur le déclenche, afin que les
  deux ne le fassent pas en même temps. Si le hole punching échoue (3 tentatives), le nœud attend
  30 min pour ce pair, puis deux fois plus longtemps après chaque nouvel échec, jusqu’à 24 h au
  plus, sans aléa. Avec un pair permanent qui reste connecté via le relay, le nœud réessaie de lui-même
  une fois ce temps écoulé, avec les autres à leur prochaine connexion via un relay. Un
  changement de réseau et un succès avec le pair remettent ce temps d’attente à sa valeur de
  départ. Derrière un NAT symétrique, un nœud n’essaie ainsi, après le premier jour, qu’environ
  une fois par jour et par pair.
- **Désactivation** (depuis 0.102) : Avec `"connect": false`, le gestionnaire ne cherche pas
  d’adresses : il prend une connexion existante ou ne contacte que les indications de
  l’application. Il n’y a alors pas de pairs permanents, et il ne déclenche pas de lui-même le
  hole punching. Temps d’attente, limites, `$goaway` et les réservations auprès des relays
  (13.3) restent valables.
- **Changement de réseau** (depuis 0.109) : Le nœud lit toutes les 30 s les adresses de ses
  interfaces, sans trafic réseau. Un changement, c’est un autre ensemble d’adresses (l’ordre ne
  compte pas) qui est encore valable à la lecture suivante, ou la perte de toutes les connexions
  directes par le réseau en l’espace de 5 s (au moins deux, sans `$goaway`). Le nœud fait
  alors ceci : un nouveau record propre avec un `seq` plus élevé, même si les adresses sont
  identiques ; revérifier immédiatement la joignabilité (13.2, jusque-là `unknown`) ; publier à
  nouveau via pkarr ; reprendre immédiatement les réservations en attente auprès des relays,
  avec le temps d’attente le plus court ; remettre tous les temps d’attente à leur valeur de
  départ (y compris ceux du hole punching et de la recherche mDNS) ; rétablir immédiatement les
  pairs permanents, même à côté d’une connexion ouverte. Les réponses mDNS indiquent de toute
  façon les adresses actuelles. Les connexions existantes restent tant qu’elles vivent ; le
  rétablissement les remplace selon 5.2. Ce qui est désactivé reste silencieux. Pour qu’un
  réseau instable ne déclenche pas une chaîne de rétablissements, le nœud agit au plus une fois
  par période de blocage : 60 s après un changement, doublée à chaque nouveau changement
  jusqu’à 30 min, et de nouveau 60 s après 30 min supplémentaires sans changement.
- Limites à la section 9.2 (tentatives simultanées, tentatives par IP cible).

### 13.2 Vérification de la joignabilité

Un nœud DEVRAIT savoir si les autres le joignent directement, et ne publier que des adresses
qui fonctionnent.

1. **Port mapping** : Le nœud PEUT demander au routeur une redirection de port par UPnP-IGD,
   NAT-PMP ou PCP. Depuis 0.76 (PLANUNG D7), seulement avec `"portMapping": true` (désactivé
   par défaut, parce qu’il modifie le routeur) et seulement par UPnP-IGD : port externe =
   propre port d’écoute, durée 1 h, renouvelé après 30 min, recherché à nouveau 5 min après
   une erreur, échéance de 5 s par requête. L’adresse externe est un candidat de la
   vérification (E2) et n’entre dans l’enregistrement qu’après les rappels. À l’arrêt, le nœud
   supprime les redirections (`stop_node` en Rust, `CloseNode` en Go, `close` en TS ;
   `alligator run` sur Ctrl+C). NAT-PMP et PCP plus tard : il manque pour cela en A.3 une
   bibliothèque Rust, et les bibliothèques standard ne fournissent pas l’adresse du routeur. Le
   port mapping ne vaut que pour IPv4 (depuis 0.79, PLANUNG J4) : pour IPv6, le nœud ne demande
   pas d’ouverture au routeur (pas de pinhole PCP, pas d’`AddPinhole` UPnP-IGD), parce qu’elle
   ouvre le port à tout Internet et que le hole punching derrière un pare-feu IPv6 réussit le
   plus souvent (13.4) ; quiconque a besoin qu’un nœud soit joignable en permanence ouvre le
   port à la main dans le routeur.
2. **`node.nat.observed`** (ID 59, kind 0, `[]` → `multiaddr / null`) : renvoie
   l’adresse d’où vient la connexion de l’appelant, telle que le nœud la voit :
   `/ip4/…/tcp/…` ou `/ip6/…/tcp/…` (IPv4 dans IPv6 en `ip4`) ; via le transport
   local, `null`. Via WebSocket, l’adresse de la connexion TCP ; derrière un proxy de
   `ws.trustedProxies`, `null` (port inconnu, 3.1). Avec des arguments, `400`.
3. **`node.nat.dialback`** (ID 60, kind 0, `[multiaddr]` → `bool`) : L’appelé
   compose l’adresse avec sa propre identité et tente un handshake vers le
   peer-ID de l’appelant (dans le profil pq avec récupération de la clé statique, 4.1),
   échéance 5 s. `true` s’il réussit ; il ferme ensuite immédiatement la sonde sans rien
   appeler.
   - Seuls `ip4` ou `ip6` avec `tcp` sont autorisés, sinon `ERROR 400` (pas de DNS : le nom
     pourrait pointer ailleurs).
   - L’appelé DOIT refuser (`ERROR 403`) si l’IP de l’adresse n’est pas l’IP d’où
     vient l’appel ; via le transport local, toujours. Sans cela, la méthode pourrait être
     détournée pour faire contacter des machines de tiers.
   - Au plus 4 tests par minute et par appelant, la même adresse au plus 1 fois, et
     au plus 4 en même temps dans le nœud (9.2), sinon `ERROR 429` (0.72 : un nœud avec IPv4
     et IPv6 ou plusieurs ports a besoin de plusieurs tests par assistant). Le décompte n’a lieu
     qu’après les vérifications ; `400` et `403` ne consomment rien.
4. Le nœud interroge au moins 3 pairs différents. La majorité décide :
   **public** (publier les adresses directes), **privé** (réserver un relay,
   publier l’adresse de relay) ou **inconnu** (les deux). Précisément (0.72, PLANUNG E1–E5) :
   - Les **assistants** sont les pairs connectés dont le manifeste contient `node.nat.dialback`,
     un par peer-ID. Le nœud vérifie dès qu’il y a 3 assistants pour la première fois, puis
     toutes les 30 min, après le résultat `unknown` déjà après 5 min, et après un changement de
     réseau (13.1) immédiatement. Sans connexions, il n’interroge personne (0 octet).
   - **Candidats** (au plus 8) : les adresses TCP publiques de son propre enregistrement et
     chaque IP publique issue de `node.nat.observed` avec chaque port TCP propre de la même
     famille sur lequel le nœud écoute (le port observé appartient à la connexion sortante
     et ne compte pas ; famille depuis 0.79, PLANUNG J6).
   - Le nœud demande `node.nat.observed` à tous les assistants (au plus 8). Pour chaque
     candidat, jusqu’à 3 assistants appellent en même temps `node.nat.dialback` (échéance 10 s),
     et seulement ceux qui le voient depuis l’IP du candidat ; les autres répondraient par
     `403`. Si moins de 2 assistants le voient depuis cette IP, le candidat n’est pas vérifié
     (depuis 0.79, PLANUNG J5 : un nœud avec IPv4 et IPv6 est connecté à certains assistants
     par une famille, à d’autres par l’autre). 2 fois `true` : joignable ; 2 fois
     `false` : non joignable ; sinon indéterminé. Les erreurs ne comptent pas. État : `public`
     si un candidat est joignable ; `private` si au moins un a été vérifié et que tous ceux
     vérifiés sont non joignables ; sinon `unknown`.
   - **Enregistrement** : sans `announce`, les adresses précédentes sans les non joignables,
     plus les candidats joignables (au plus 16). Avec `announce`, l’enregistrement reste
     tel que configuré. `admin.status` affiche `reach` et `addresses` (annexe C).

Les méthodes `node.nat.*` peuvent être appelées par tout pair admis (8.10), sans droit propre ;
de même `node.invite.renew` (2, depuis 0.86), `node.devices.*` et `node.invite.gone` (2, depuis
0.94 ; elles vérifient elles-mêmes l’appelant).
Un nœud les propose tant que `"nat"` dans `node.json` ne les désactive pas (11.4 : entièrement
avec `false` ou individuellement avec `observe`, `dialback`, `punch`) ; sinon elles manquent dans
le manifeste (`404`). Les interrupteurs règlent seulement ce que le nœud propose et fait
lui-même ; il peut toujours demander à d’autres sa propre adresse. Jusqu’à 0.70, elles
s’appelaient `nat.*` et `relay.*` ; mais depuis 0.64, seuls les noms avec `admin.` et
`node.` appartiennent au nœud (7.1), c’est pourquoi toutes les
méthodes de 13.2–13.4 portent le préfixe `node.` (PLANUNG N1).

### 13.3 Relay

Un nœud joignable publiquement PEUT servir de relay si `node.json` contient
`"relay": {"serve": true}` (11.4) ; sinon les trois méthodes sont absentes (`404`). ID par défaut
63, 64 et 65 (61 et 62 sont pour `node.nat.punch` et `node.nat.sync`).

| Méthode | kind | Arguments | Items ou résultat |
|---|---|---|---|
| `node.relay.reserve` | 2 | `[]` | Items : `[conn-id: uint, von: peer-id]` pour chaque demande de connexion ; l’appel reste ouvert tant que la réservation est valable |
| `node.relay.connect` | 3 | `[ziel: peer-id]` | Items dans les deux sens : `bstr` avec les octets de la connexion interne |
| `node.relay.accept` | 3 | `[conn-id]` | comme `node.relay.connect` |

```
A ──relay.connect(B)──▶ Relay ──Item [conn-id, A]──▶ B   (B garde relay.reserve ouvert)
                        Relay ◀──relay.accept(conn-id)── B
A ◀═══════ connexion Alligator v2 interne, chiffrée de bout en bout ═══════▶ B
```

- Le relay relie les deux appels duplex et transmet les items sans les modifier.
  Les items d’un appel duplex forment ensemble un **flux d’octets** au sens de la
  section 3. Il transporte une **connexion Alligator v2 interne complète** avec
  son propre handshake (A est l’initiateur), protection PQ et padding. Le relay ne voit que
  des octets chiffrés, leurs tailles et leurs instants, et qui est connecté à qui.
- **Réservation** : une par peer-ID ; une nouvelle remplace l’ancienne, qui se termine par `DONE`
  (résultat `null`), de même après 1 h (9.2). Le nœud la renouvelle. Le **premier item**
  `[0, Peer-ID des Inhabers]` confirme la réservation (depuis 0.74) ; le conn-id 0
  n’apparaît jamais autrement.
- Si la cible n’a pas de réservation ou n’accepte pas dans les 10 s,
  `node.relay.connect` se termine par `ERROR 503` ; vers soi-même, par `ERROR 400`.
- `node.relay.accept` n’accepte qu’une demande adressée à sa propre réservation, et une seule
  fois ; sinon `ERROR 404` (ne révèle pas si le numéro existe).
- **Transmission** : Les items DOIVENT être des `bstr`, sinon `ERROR 400`. Si un côté se termine
  (`DONE` de son entrée, annulation, erreur, connexion perdue), l’autre se termine aussi :
  normalement avec `DONE` et `null`, sinon avec `ERROR 503`.
- **Flux d’octets** : Les côtés découpent leurs octets en items d’au plus 16 Kio. Un
  **`bstr` vide termine une direction** (demi-fermeture comme FIN en TCP), afin que la fermeture
  en douceur (6.6) fonctionne aussi via le relay. Celui qui a envoyé sa fin et reçu celle
  du côté distant ferme son entrée avec `DONE`. Le relay transmet les items vides.
- **Connexion interne** : La cible l’accepte comme une connexion TCP (limites de 9.2,
  admission, droits, audit), mais sans adresse IP et sans la confiance du transport
  local : `node.nat.observed` répond `null`, `node.nat.dialback` `ERROR 403`.
  La vivacité (4) s’applique à l’intérieur comme à l’extérieur.
- `node.relay.*` nécessite un droit auprès du relay (p. ex. `right_prefix("node.relay.")`), parce
  qu’un relay coûte de la bande passante.
- Un nœud n’utilise que des relays de sa liste configurée (14.2). Un relay
  n’enregistre aucun journal de connexion, seulement des compteurs sans peer-ID (14.3).
- Un nœud derrière un NAT DEVRAIT envoyer des keepalives TCP sur la connexion vers le relay
  (recommandé toutes les 60–120 s), pour que l’association NAT n’expire pas. Cela coûte environ
  80–160 Ko par jour, uniquement pour cette connexion.
- **Adresse de relay** dans l’enregistrement d’adresses : `<Multiaddr des Relays>/alg-relay/<Peer-ID des
  Relays>`, avec le code de protocole multiaddr `0x300003` (usage privé). La cible est
  le peer-ID de l’enregistrement.
- Surcoût par paquet interne : environ 25 octets (en-tête d’item et frame externe).

**Utiliser des relays** (depuis 0.74, PLANUNG U1–U8) :
- `node.json` contient sous `"relay": {"use": [...]}` au plus 4 adresses de relay (11.4).
  Le nœud garde une réservation auprès de chacun tant qu’il n’est pas considéré comme **public**
  (13.2 : dans les états `private` et `unknown`) ; s’il devient public, il y met fin.
- La connexion pour cela vient du gestionnaire de connexions (13.1, depuis 0.102) : une
  connexion ouverte à ce relay ou une nouvelle (peer-ID tiré de l’adresse, propres tokens de
  `held/` avec `node.relay.reserve` et `node.relay.accept`). Si la réservation se termine après
  1 h, par remplacement ou parce que la connexion dit `$goaway`, il réserve aussitôt à nouveau,
  via la connexion alors préférée ; après des erreurs (y compris `403`), au bout de 10 s, puis
  deux fois plus longtemps jusqu’à 5 min, chaque fois avec ±20 % d’aléa.
- Il traite les connexions acceptées comme des connexions TCP entrantes ; `admin.peers` affiche
  `relay` comme adresse.
- **Enregistrement** : Sans `announce`, les adresses directes (13.2) sont suivies des adresses
  des relays dont la réservation est tenue, 16 au total au plus. Avec `announce`,
  l’enregistrement reste tel que configuré.
- **Composer** une adresse de relay : connexion au relay, `node.relay.connect` avec le
  peer-ID de la cible, et à l’intérieur la connexion interne. Plusieurs connexions internes se
  partagent la connexion au relay ; celle-ci n’est fermée que si elle a été ouverte exprès pour
  cela (13.1). Celui qui compose fournit ses propres tokens pour le relay.

### 13.4 Hole punching

Si les deux pairs sont derrière un NAT, ils se connectent d’abord via un relay. Par la
connexion interne, ils tentent ensuite une connexion directe ; le gestionnaire de connexions
lance cela de lui-même (13.1, depuis 0.108) :

1. A appelle `node.nat.punch` chez B (ID 61, kind 0, `[[* multiaddr]]` → `[* multiaddr]`) :
   A envoie ses candidats, B répond avec les siens. A mesure au passage le temps aller-retour
   `RTT`.
2. A envoie `node.nat.sync` en `NOTIFY` (ID 62, kind 4, `[]`). B compose immédiatement tous
   les candidats de A, A attend `RTT/2` puis compose tous ceux de B ; échéance 5 s.
3. Tous deux composent depuis le port sur lequel ils écoutent (TCP simultaneous open, avec
   `SO_REUSEADDR`, sous Unix aussi `SO_REUSEPORT` ; le socket d’écoute le reçoit également).
4. Sur chaque nouvelle connexion, A est l’initiateur Noise et B le répondeur, qu’elle soit
   née d’un simultaneous open, de la composition par A ou de l’écoute : si le socket
   d’écoute de A accepte pendant la tentative une connexion d’un candidat de B, elle revient
   à la tentative. B traite chaque nouvelle connexion comme une connexion TCP entrante
   (9.2). Le premier handshake complet l’emporte, A ferme les autres. Ensuite, les
   nouveaux appels passent en direct ; la connexion par relay se termine selon 5.2 par `$goaway`
   (motif 4) dès qu’elle est vide. Après 3 tentatives infructueuses, on en reste au relay.

Règles (depuis 0.75, PLANUNG P1–P9) :
- Les deux méthodes sont sans droit, comme les autres `node.nat.*` (13.2), mais uniquement sur
  une connexion sans adresse IP (relay) ; via TCP, `403`. Proposées par les nœuds avec `"nat"` et
  `punch` activés (par défaut) et au moins une adresse TCP d’écoute. Avec `"punch": false`, le
  nœud ne tente pas non plus lui-même de hole punching (erreur « pas prêt » („nicht bereit“)).
- **Candidats** : au plus 8 par côté, uniquement `ip4`/`ip6` avec `tcp` : ses propres adresses
  d’écoute (pour `0.0.0.0`/`::`, celles des interfaces) et chaque IP publique observée
  (13.2) avec chacun de ses ports. Sans multicast, adresses link-local, non spécifiées
  ni port 0 ; **le loopback seulement si le nœud lui-même n’écoute que sur le loopback**, afin que
  personne ne puisse faire contacter à un nœud ses services locaux. Une liste vide, plus de 8
  entrées ou d’autres formes donnent `400`.
- **Limites** : par appelant, au plus 3 `node.nat.punch` par minute, dans le nœud au plus 4
  tentatives en cours, sinon `429`. `node.nat.sync` n’est valable que dans les 10 s suivant le
  dernier `node.nat.punch` du même appelant sur la même connexion, sinon il est
  rejeté.
- **Déclenchement** (depuis 0.108) : Le gestionnaire de connexions le déclenche de lui-même
  (13.1). Une application peut aussi le faire elle-même, avec `nodeHolePunch` (TS), `HolePunch`
  (Go) ou `node_hole_punch` (Rust) pour une connexion via un relay. Elle définit alors
  `"connect": {"punch": false}`, afin que les deux n’essaient pas en même temps avec le même
  pair. `admin.peers` affiche la connexion directe comme `out`. Un nœud en
  fonctionnement établit la connexion via le relay avec sa propre identité et ses propres tokens
  (`node_dial`, `NodeDial`, `nodeDial`, depuis 0.76) ; `admin.peers` l’affiche aussi comme `out`.
- **B connaît son IP publique** (depuis 0.76, PLANUNG D5) : Si B n’a pas encore d’adresse
  observée, il interroge ses connexions avec `node.nat.observed` avant de répondre à
  `node.nat.punch` (échéance 2 s). Sinon, il manquerait à B derrière un NAT le candidat par
  lequel A l’atteint.
- `node.nat.sync` est un `NOTIFY` et, comme tous les `node.nat.*`, ne nécessite aucun droit ;
  cela vaut aussi pour `NOTIFY` (8.5). Constaté en 4b.6 : auparavant, B rejetait le `sync` en
  silence, parce que l’authorizer le refusait, et ne composait jamais.
- Si un nœud écoute sur `0.0.0.0`, il n’écoute qu’en IPv4 (en Go `tcp4` au lieu de `tcp` ;
  `tcp` y écoute sur les deux et annonce `[::]`, les candidats IPv4 manquent alors) ; sur
  `::`, seulement en IPv6 (depuis 0.79, `IPV6_V6ONLY`, aussi sans hole punching, 11.4).
- Sous Windows, `SO_REUSEADDR` sur le socket d’écoute permet à d’autres programmes
  locaux d’occuper le même port. Le nœud ne le positionne donc qu’avec `punch` ;
  le handshake Noise protège de toute façon les connexions.

**Mode composition seule** (depuis 0.77, PLANUNG X1–X7) : Si une implémentation ne peut pas
partager un port entre écoute et composition (TS : `node:net`, vérifié avec Node 24 sous
Windows : `EADDRINUSE` ; `reusePort` n’existe que pour l’écoute et pas sous Windows),
elle compose depuis un port libre propre X sans listener, un nouveau à chaque tentative :
- Avant `node.nat.punch` (en tant que A) ou avant d’y répondre (en tant que B), elle établit
  depuis X une connexion sonde vers un assistant : vers le relay de la connexion, sinon vers un
  pair qu’elle a elle-même composé en TCP (au plus 3, échéance 2 s). Elle y appelle
  `node.nat.observed` et ferme la sonde ; la réponse est l’adresse publique de X.
- Candidats : d’abord l’adresse publique de X, puis les IP publiques observées
  avec X (beaucoup de NAT conservent le port), les interfaces avec X, ensuite les adresses
  d’écoute comme ci-dessus ; mêmes règles que ci-dessus, au plus 8.
- Elle compose toutes les cibles en même temps depuis X et répète une composition refusée (RST)
  toutes les 200 ms jusqu’à l’échéance. Sous Windows, une seule connexion à la fois part d’un
  port ; elle y compose l’une après l’autre, les cibles publiques d’abord.
- Rôles, vainqueur et limites comme ci-dessus. Les connexions du côté distant vers ses propres
  ports d’écoute reviennent à la tentative pendant qu’elle dure ; ensuite A les ferme jusqu’à
  l’échéance, pour qu’aucun demi-handshake ne reste en suspens.
- Cela fonctionne avec un NAT indépendant du point de terminaison qui rejette en silence les SYN
  étrangers (la plupart des routeurs domestiques). Sur le loopback, le simultaneous open ne
  fonctionne pas (le noyau répond aussitôt par RST) ; la connexion s’y établit via les adresses
  d’écoute.

**IPv6** (depuis 0.79, PLANUNG J1–J8) : Un routeur sans NAT avec pare-feu à états
(n’entre que ce qui appartient à une connexion existante) se comporte lors du hole punching
comme un NAT indépendant du point de terminaison qui rejette en silence les SYN étrangers : les
SYN sortants des deux côtés ouvrent le chemin de retour, le simultaneous open réussit, l’adresse
et le port restent les mêmes. Le protocole reste inchangé.
- Les candidats pour `::` sont les adresses des interfaces (globales et ULA, sans
  link-local, loopback ni multicast ; Rust prend l’adresse source que le système choisit pour une
  destination globale) et chaque IPv6 publique observée avec chacun de ses propres ports IPv6.
  Seules les adresses publiques entrent dans l’enregistrement (13.2) ; ULA est `lan` (2).
- Adresses de confidentialité (RFC 8981) : Les connexions sortantes prennent l’adresse source
  que le système choisit, le plus souvent la temporaire ; les assistants voient la même, et c’est
  depuis elle que le nœud compose lors du hole punching (il ne lie que le port). Si elle change,
  13.1 « Changement de réseau » s’applique.
- Candidats mixtes : Chaque côté compose chaque candidat du côté distant depuis son adresse
  de la même famille (ou depuis X) ; s’il n’en a pas, il l’omet. La première connexion avec un
  handshake complet l’emporte, quelle que soit la famille. En mode composition seule, TS cherche
  X sur `::`, pour que le port soit libre dans les deux familles.
- Pas d’ouverture automatique du pare-feu (13.2). S’il rejette tout ce qui entre, on en reste
  au relay.

Avec des NAT symétriques (p. ex. de nombreux réseaux mobiles), le hole punching échoue le plus
souvent ; on en reste au relay. Les implémentations qui ne savent pas le faire utilisent
uniquement le relay et répondent à `node.nat.punch` par `404`. Avec le port mapping (13.2), un
nœud derrière un routeur adapté est directement joignable même sans hole punching.

### 13.5 Répartition de charge

Si plusieurs nœuds proposent la même méthode, l’application PEUT les appeler par son nom au
lieu d’un peer-ID. Un répartiteur du côté de l’appelant choisit le fournisseur ; il n’y a pas de
load balancer central.

- **Uniquement sur demande** (décidé le 2026-12-21) : Le cas normal est l’appel direct vers
  le peer-ID ou la connexion indiquée par l’application ; la répartition de charge n’y change
  jamais rien. Elle n’intervient que si l’appelant la demande expressément pour cet appel,
  et n’est prévue que pour les méthodes que plusieurs fournisseurs exécutent de manière
  équivalente (calculer, rendre, rechercher). Les méthodes qui doivent aller à un interlocuteur
  précis (p. ex. appeler une personne, envoyer un message à un appareil) s’appellent
  toujours directement.
- **Les deux sont possibles** : C’est l’appelant qui décide à chaque appel s’il est direct ou
  réparti, pas la méthode. La même méthode peut être appelée une fois directement sur un nœud
  précis et une fois de manière répartie.

- **Fournisseurs** : issus d’une liste configurée par service et des manifestes des
  pairs avec lesquels le nœud a été connecté (cache par hash, 7). Un fournisseur ne compte que
  si son manifeste a la méthode du type (kind) demandé. Comme un nom ne prouve rien
  (7.1), l’application PEUT limiter le choix à la liste configurée
  (`only`, 0.65).
- **Dans les bibliothèques** (0.65) : des fonctions propres à côté de l’appel direct, car celui-ci
  reçoit une connexion : `createBalancer`, `balancedCall`, `balancedNotify`,
  `balancedSource`, `balancedSink`, `balancedDuplex`, `balancerCandidates` et
  `closeBalancer` (Go `NewBalancer`, `BalancedCall` … ; Rust `create_balancer`,
  `balanced_call` …). Options par appel : `needs` (remplace individuellement `must`, `should` et
  `important` de `$describe`), `mode` (`cost` par défaut, `roundRobin`, `key` avec
  `key`) et `idempotent` (remplace la valeur de `$describe`). `needs` et `idempotent`
  viennent du `$describe` du premier fournisseur, dans l’ordre des peer-ID, qui les indique. Par
  connexion, le répartiteur interroge une fois `$describe` (dont la durée vaut RTT) et suit
  `node.load.watch`, s’il est proposé, avec un watch par connexion pour tous les répartiteurs ;
  pour un nouveau fournisseur, le premier appel attend au plus 1 s son premier
  rapport. Les propres appels ouverts sont les appels ouverts sur la connexion, sans le
  watch. Il ne mesure la durée jusqu’à `DONE` que pour kind 0. Aucun fournisseur adapté : `503`
  (avec des groupes exigés, le message les nomme). Autres options du répartiteur (0.95) :
  `must` (exigence par défaut pour chacun de ses appels) et `trustGroupsFrom` (voir Groupes et
  zones ci-dessous). `closeBalancer` (en douceur depuis 0.111) ne ferme que les connexions que le
  répartiteur a lui-même composées : `$goaway` avec le motif 0, au plus 2 s pour les appels en
  cours, puis en douceur (6.6) ; la fonction rend la main quand elles sont fermées. Les connexions
  de l’application ou du nœud restent ouvertes.
  Une annulation par l’appelant ne compte pour aucun fournisseur ; `502` compte comme
  erreur de connexion, `504` comme timeout. `providerState` (Go `ProviderState`, Rust
  `provider_state`) indique l’état d’un fournisseur dans le répartiteur (`ok`, `paused`,
  `probe`, `avoid`), p. ex. pour les outils (0.66). L’option `onChoose` (Go `OnChoose`,
  Rust `on_choose`) est appelée avec chaque fournisseur choisi avant la tentative ; en cas de
  succès, c’est le dernier nommé qui a répondu (0.67).
- **Commande** (0.66) : `alligator node call <methode> [arg…] --balance` répartit sur
  plusieurs nœuds : chaque `--node node.json` (local), chaque fichier `--target` issu de
  `node connect` et `--peer …` ; sans indication, la cible mémorisée. Options `--mode
  cost|roundRobin|key`, `--key`, `--needs json`, `--idempotent` et `--repeat n`.
  `--candidates` affiche, au lieu d’un appel, le classement (pair, niveau, `cost`, `f`,
  `open/max`, CPU, RAM et bande passante libres) et les fournisseurs omis avec la raison. Un
  nœud non joignable est signalé et omis ; si aucun n’est joignable,
  la commande se termine par une erreur. Les valeurs n’apparaissent que dans la sortie et ne sont
  enregistrées nulle part (14.2).
  **Groupes** (0.95) : `--group a,b` ajoute à `must.groups` une liste interne (virgule =
  l’un d’eux ; répété = et), p. ex. `--group org:klinik-nord,org:klinik-sued --group
  zone:de`. Les connexions reçoivent un autorisateur avec les roots de `--root
  <root-id|datei.id>` (répétable) et des `roots` de chaque fichier `--node` ; si tous ces
  fichiers définissent `trustGroupsFrom`, leur union s’applique, que l’on peut restreindre avec
  `--trust-groups-from <root-id|datei.id>` (répétable). Sans root et avec des groupes dans les
  besoins, la commande signale que les groupes ne sont pas vérifiables ; avec plus d’un root
  sans restriction, elle nomme les roots qui confirment des groupes. `--candidates` affiche la
  colonne `groups` (`?` non vérifiable, `–` aucun), `node status` les groupes issus de
  `admin.status`.
- **Application** (0.67) : Pour une méthode, l’application de bureau affiche sur demande les
  candidats sur tous les nœuds connectés, classés comme lors d’un appel réparti, avec les
  valeurs libres, l’équipement approximatif, `cost` et RTT ainsi que les nœuds omis avec la
  raison. Des commutateurs pour `important` et des besoins propres (JSON) remplacent les besoins
  de `$describe` uniquement pour cette vue et le prochain appel. « Appel réparti »
  („Verteilt aufrufen“) (kind 0, selon le temps d’attente ou à tour de rôle) nomme le nœud qui a
  répondu ; l’appel direct reste le cas normal.
  Chaque candidat et chaque carte de nœud avec `node.load.*` est coloré selon la charge :
  la part occupée est `1 − frei/Ausstattung` (CPU et GPU en %, RAM rapportée à `hw.ram`, bande
  passante à `hw.net.up`) et `open/max` ; vert sous 50 %, jaune sous 80 %, sinon rouge ; le
  goulot d’étranglement parmi `important` (et toujours `open`) décide. L’application interroge
  toutes les 5 s et ne garde que la dernière valeur, aucun historique (14.2).
  **Zones** (0.95) : Les connexions de l’application vérifient les groupes par rapport aux roots
  que l’application a elle-même créés ou déverrouillés (elle retient leurs ID), et non par rapport
  à `admin.roots.ls` du nœud connecté, car on ferait alors confiance au nœud que l’on
  veut vérifier. Chaque candidat affiche ses groupes, les zones (`zone:…`) séparément, et comme
  raison « groupe manquant » („Gruppe fehlt“) ou « non vérifiable » („nicht prüfbar“)
  (l’application ne connaît aucun root). Champs « Groupes (obligatoires) » („Gruppen (muss)“) et
  « Groupes (préférés) » („Gruppen (bevorzugt)“) (virgule = l’un d’eux, point-virgule = et) ;
  lors de la signature d’un token, un champ « Zones » („Zonen“) (ajoute `group("zone:…")`) ; la
  carte du nœud affiche les zones issues de `admin.status`.
- **Signaler la capacité libre et l’équipement** : Chaque fournisseur DEVRAIT signaler quelle
  capacité il a de libre, et PEUT signaler quel équipement il possède :

  | Méthode | kind | Résultat ou items |
  |---|---|---|
  | `node.load.get` (ID 57) | 0 | `load` avec `hw` |
  | `node.load.watch` (ID 58) | 2 | Items : `load`, dès qu’une valeur change sensiblement (ci-dessous), au plus toutes les 5 s ; `hw` seulement dans le premier item et lorsqu’il change |

  ```
  load = {? "cpu": 0..100,    ; CPU libre en % (tous cœurs, pas de 10 %) ; omettre sans mesure (0.63)
          ? "ram": uint,      ; mémoire vive libre en Mo (arrondie au 64 Mo inférieur) ; omettre sans mesure (0.64)
          ? "net": uint,      ; bande passante sortante libre en Ko/s (estimée) ; omettre sans hw.net (0.64)
          "open": uint,       ; appels en cours destinés à l'application, sur toutes les connexions (ci-dessous)
          "max": uint,        ; limite d'appels ouverts par connexion (6.5, limits.inboundCalls)
          ? "gpu": 0..100,    ; GPU libre en % (pas de 10 %), seulement avec GPU
          ? "vram": uint,     ; VRAM libre en Mo (arrondie à 256 Mo), seulement avec GPU
          ? "hw": hw}         ; équipement, voir ci-dessous

  hw = {? "cpu":  {"cores": uint, "score": uint},   ; points par cœur, 100 = référence
        ? "ram":  uint,                              ; total en Mo, arrondi à 1024 Mo
        ? "gpu":  [* {"vram": uint,                  ; Mo, arrondi à 1024 Mo
                      "score": uint,                ; 100 = référence
                      "api": [* tstr]}],             ; "cuda", "rocm", "metal", "vulkan", "webgpu"
        ? "net": {"up": uint, "down": uint}}         ; raccordement en Ko/s
  ```

  Les ID sont des valeurs par défaut comme pour `admin.*` ; l’appelant les prend dans le
  manifeste. Le préfixe `node.` appartient au nœud (7.1).
  **Mesure** (0.64) : La CPU libre est la part du temps d’inactivité de tous les cœurs depuis la
  dernière mesure (la base n’avance qu’au plus une fois par seconde), arrondie au 10 % inférieur ;
  la mémoire vive libre est la mémoire disponible du système (p. ex. `MemAvailable` sous Linux),
  arrondie au 64 Mo inférieur. Le fournisseur estime la bande passante libre à partir de la
  capacité de raccordement configurée `hw.net.up` moins ce qu’il a envoyé depuis la dernière
  mesure, pas en dessous de 0, arrondie au 10 % de `hw.net.up` inférieur. Ce qu’un nœud ne peut
  pas mesurer, il l’omet (`cpu`, `ram` ; `net` sans `hw.net` ; la référence ne mesure pas `gpu`
  ni `vram`). Les valeurs sont arrondies grossièrement parce que ce sont des métadonnées. `open`
  compte les appels entrants en cours destinés à l’application, sur toutes les connexions ; ne
  comptent pas les méthodes de protocole (`$…`), les méthodes du nœud (`admin.…`, `node.…`, dont la
  requête de charge elle-même, les `node.load.watch` ouverts et les holds), les NOTIFY et les
  appels sortants du nœud lui-même (depuis 0.105).
  **Sensiblement** pour `node.load.watch` : Le premier item arrive immédiatement et avec `hw` ;
  ensuite, le nœud vérifie chaque seconde et envoie si 5 s se sont écoulées depuis le dernier item
  et si `cpu` ou `gpu` a changé d’au moins 10 points de pourcentage, `ram`, `net` ou `vram` d’au
  moins 10 % de la dernière valeur envoyée, `open` d’au moins 10 % de `max` (au moins 1)
  ou `max` de quelque façon que ce soit, ou si une valeur s’ajoute ou disparaît.
  Les **points** sont des classes de performance et DOIVENT être des puissances de deux fois 25
  (25, 50, 100, 200, 400, …). Ils proviennent de la configuration du nœud ou d’un court
  test de performance au démarrage. Les noms de modèles et numéros de série ne sont jamais
  signalés. Un nœud PEUT omettre `hw` entièrement ou en partie ; les données manquantes valent
  100 points, sans GPU. `hw` est valable tant que la connexion existe ; un nouveau rapport le
  remplace entièrement. Les champs qu’un lecteur ne connaît pas (d’une version ultérieure), il
  les ignore. `node.load.*` ne peut être appelé que par un pair admis qui a chez le fournisseur
  le droit pour au moins une méthode d’application ; le fournisseur PEUT restreindre davantage.
  Précisément (0.64) : Le nœud ne vérifie pas `node.load.*` uniquement via
  `right("node.load.get")` ; l’appel est autorisé si le pair peut appeler lui-même la méthode ou au
  moins une méthode d’application du nœud (ID à partir de 8, ni `admin.*` ni `node.*`), vérifié
  avec des arguments vides ; sinon `403`. Au plus un `node.load.watch` par connexion (9.2).
  Coûts : `hw` environ 40–80 octets une fois par connexion ; au repos 0 octet, sinon un
  petit item au plus toutes les 5 s.
- **Protection des données des rapports de charge** (0.62) : La charge et l’équipement d’un
  appareil appartenant à une personne (p. ex. un téléphone portable) sont, par le peer-ID, des
  données à caractère personnel (14.1). C’est pourquoi un nœud ne signale `node.load.*` que
  s’il le propose expressément (clé `load` dans `node.json`, par défaut `false`, 11.4) ; sinon
  `node.load.get` et `node.load.watch` manquent dans le manifeste et répondent par `404` comme
  toute méthode absente. Les serveurs et nœuds de calcul qui doivent être appelés de manière
  répartie l’activent. L’appelant ne PEUT utiliser les valeurs que pour la sélection : en
  mémoire au plus aussi longtemps qu’elles sont valables (30 s), pas dans le journal d’audit, pas
  sur disque, sans les retransmettre. Les outils les affichent en direct et ne tiennent aucun
  historique.
- **Besoins d’une méthode** (facultatif dans `$describe`, 7.2) :

  ```
  needs = {? "must":    requirement,   ; limite stricte
            ? "should":  requirement,   ; limite souple
            ? "important": [* resource]} ; ce qui décide de la sélection ; par défaut ["cpu"]
  requirement = {? "cpu":  {? "cores": uint, ? "score": uint, ? "free": 0..100},
                 ? "ram":  uint,                                   ; libre en Mo
                 ? "gpu":  {? "vram": uint, ? "score": uint, ? "api": [* tstr], ? "free": 0..100},
                 ? "net": {? "up": uint, ? "down": uint},          ; libre en Ko/s
                 ? "groups": [+ name] / [+ [+ name]]}              ; groupes prouvés (0.95)
  resource = "cpu" / "gpu" / "ram" / "net"
  ```

  Les fournisseurs qui ne satisfont pas `must` ne sont jamais choisis. Ceux qui ne satisfont pas
  `should` ne passent que si aucun autre ne convient. Pour `"api"`, l’une des
  interfaces nommées suffit. Si une valeur est inconnue (aucun rapport ou plus vieux que 30 s),
  une exigence portant sur un équipement (`cores`, `score`, `vram`, `api`, `net.down` ;
  `net.down` est comparé au raccordement `hw.net.down`) est considérée comme non satisfaite, une
  exigence portant sur des valeurs libres (`free`, `ram`, `net.up`) comme satisfaite. Une
  exigence sur la GPU demande une preuve qu’il y en a une (`hw.gpu` non vide ou un `load.gpu`
  récent).
  **Extensions ultérieures** (0.63) : Les clés d’une exigence qu’un lecteur ne connaît
  pas sont considérées sous `must` comme non satisfaites (le fournisseur n’est pas choisi ; sûr,
  si la clé est une règle de protection des données) et sont sautées sous `should` ;
  les ressources inconnues dans `important` sont sautées, les clés inconnues au
  niveau supérieur ignorées. Un type incorrect pour une clé connue reste une
  erreur. On peut ainsi ajouter p. ex. des groupes comme besoin sans nouvelle version du
  protocole. L’application PEUT remplacer les besoins lors de l’appel (p. ex.
  `call("image.render", args, {important: ["gpu"]})`).
  La forme de 0.8, `{? "cpu": 0..100, ? "ram": MB, ? "net": KB/s}`, reste valable et
  signifie la même chose que `{"should": {"cpu": {"free": …}, "ram": …, "net": {"up": …}}}`.

  Exemples selon le type de pair :

  | Type de pair | Exemple de méthode | `needs` |
  |---|---|---|
  | Graphisme / IA | `image.render` | `{"must": {"gpu": {"vram": 8192, "api": ["cuda", "vulkan"]}}, "important": ["gpu"]}` |
  | Calcul | `video.encode` | `{"should": {"cpu": {"cores": 8}}, "important": ["cpu"]}` |
  | Mémoire / cache | `cache.find` | `{"must": {"ram": 16384}, "important": ["ram"]}` |
  | Réseau / fichiers | `file.upload` | `{"should": {"net": {"up": 10000}}, "important": ["net"]}` |
  | Tout à la fois | `simulation.start` | `{"must": {"gpu": {"vram": 4096}, "ram": 32768}, "important": ["gpu", "cpu", "ram"]}` |
  | Petit et rapide | `status` | pas de `needs` |

- **Groupes et zones** (0.95, PLANUNG 4e.6) : Un appel réparti PEUT n’aller qu’à des
  fournisseurs qui prouvent un groupe, p. ex. pour que des données personnelles ne soient traitées
  que dans `zone:ch` ou `zone:eu`.
  - **Zone = groupe** : Une zone est un groupe ordinaire (8.3, 8.4) ; `zone:` devant le
    nom n’est qu’une recommandation, pour que les personnes et l’application reconnaissent les
    zones. C’est le nom entier qui est vérifié, octet par octet, sans hiérarchie : `zone:eu`
    n’englobe ni `zone:de` ni `zone:ch` ; un nœud qui compte pour plusieurs zones reçoit chacune
    comme groupe distinct. Recommandé : lieu avec le code pays ISO 3166-1 en minuscules
    (`zone:ch`, `zone:de` ; subdivisions selon ISO 3166-2, `zone:de-by`), espace juridique
    (`zone:eu`, au besoin p. ex. `zone:eu-ok` pour « les données peuvent y aller selon le RGPD » ;
    ce qui en relève, le root le décide à l’émission), organisation avec `org:`
    (`org:klinik-nord`), autres rôles sans préfixe (`rechenfarm`). `:` sépare seulement le type
    et la valeur ; contrairement à `.` pour les méthodes, il ne forme pas de préfixes. Pas de noms
    de personnes (8.3).
  - **Forme** : `groups` sous `must` et `should`. Une liste de noms signifie « au moins
    l’un d’eux » (`["zone:ch", "zone:eu"]`) ; une liste de listes signifie « un dans chaque
    liste interne » (`[["org:klinik-nord", "org:klinik-sued"], ["zone:de"]]`). Au plus 8
    listes internes, chacune de 1 à 16 noms, 16 au total au plus, noms comme en 8.3 ; les noms en
    double dans une liste interne sont ignorés. Vide, liste interne vide, mélange, imbrication
    plus profonde, trop d’éléments, pas du texte ou un nom non valide : erreur `format` sur
    `needs.must.groups` ou `needs.should.groups`.
  - **Preuve** : Les groupes d’un fournisseur ne comptent **qu’à partir de tokens** qu’il
    présente en tant que holder (HELLO ou HELLO_R et `$present`, 8.7) et qui réussissent chez
    l’appelant toutes les vérifications à la présentation : signature d’un root auquel
    l’**appelant** fait confiance, révocation, dans le profil `pq` le sceau, `holder` = peer-ID du
    fournisseur authentifié par Noise. Seuls comptent les facts `group` avec exactement un terme
    `string` dans le bloc authority, lus sans évaluation depuis le Protobuf comme `holder` ; un nom
    qui enfreint 8.3 ne compte pas. Un token ne prouve ses groupes que si ses checks sont
    satisfaits maintenant : l’appelant l’évalue avec les facts `peer(Anbieter)`, `node(eigene
    ID)`, `time(jetzt)`, sans `method`, `kind`, `arg` et sans `access.datalog`, avec
    la policy `allow if peer($p), holder($p);` et les limites de 9.2. Un token expiré
    ou restreint à des méthodes ne prouve donc rien. Le résultat par fournisseur
    est l’union sur ses tokens, triée. Ne comptent jamais les indications du fournisseur
    (`$describe`, `hw`, `load`, `node.json`, enregistrement), les droits de groupe locaux et les
    tokens que l’appelant détient lui-même.
  - **Mise en cache** : L’appelant PEUT conserver les groupes par pair jusqu’à 60 s ; un
    nouveau token du pair vide son entrée, une nouvelle révocation les vide toutes, et avec la
    dernière connexion du pair l’entrée disparaît. Une évaluation qui atteint une limite
    d’exécution ne prouve rien et n’est pas enregistrée.
  - **Quels roots** : Par défaut, tous les roots auxquels l’authorizer de l’appelant
    fait confiance (8.1). `trustGroupsFrom` dans `node.json` (11.4) et comme option du répartiteur
    (Go `TrustGroupsFrom`, Rust `trust_groups_from`) les restreint ; l’option ne peut que
    restreindre davantage la liste de `node.json` (intersection). Vide signifie : aucun root ne
    confirme de groupes. Si l’appelant fait confiance à plusieurs roots sans restriction,
    les outils le signalent, car chacun d’eux peut attribuer des groupes ; les roots avec portée
    (8.12) ne comptent pas pour cela. D’un root avec portée, seuls comptent les groupes de sa
    portée.
  - **Les connexions ont besoin d’un authorizer** : Seule une connexion avec `access` récupère
    et vérifie les tokens du côté distant ; un client sans nœud passe à `connect`/`dial` un
    `access` avec les roots souhaités. Le répartiteur le prend dans la connexion et, pour une
    nouvelle connexion, attend que les tokens du HELLO du côté distant soient chargés
    ou aient échoué (`helloTokens`, Go `HelloTokens`, Rust `hello_tokens_loaded` ;
    au plus 1 s, comme pour le premier rapport de charge). Sans preuve (pas de token, pas
    d’`access`, non valide), `groups` n’est pas satisfait, sous `must` comme sous `should` ;
    contrairement aux valeurs libres, « inconnu = satisfait » ne s’applique jamais ici.
    `Candidate` a `groups` (absent = non vérifiable).
  - **Exigence par défaut de l’application** : L’option `must` du répartiteur (Go `Must`, Rust
    `must`) s’applique à chacun de ses appels en plus des besoins ; pour `groups`, les listes
    internes des deux s’appliquent ensemble. Ni `needs` par appel ni `$describe` ne les
    remplacent. Comme `needs` de `$describe` vient du fournisseur lui-même, les `groups` qui en
    proviennent ne valent que comme complément : **Une règle de protection des données DOIT être
    fixée par l’appelant**, comme exigence par défaut ou dans les `needs` de l’appel, p. ex.
    `createBalancer({ conns, must: { groups: ["zone:ch", "zone:eu"] } })`.
  - **Pas de repli** : Si aucun fournisseur ne satisfait `must.groups`, l’appel se termine par
    `503`, même après des pauses, des `429` ou des répétitions. Qui veut un repli écrit le
    groupe sous `should` : `{"must": {"groups": ["zone:eu-ok"]}, "should": {"groups":
    ["zone:ch"]}}` signifie « uniquement là où le RGPD le permet, de préférence en Suisse ».
  - **Versions plus anciennes** : Les appelants antérieurs à 0.95 ne choisissent aucun
    fournisseur pour `groups` sous `must` (clé inconnue) et l’ignorent sous `should`. Un
    fournisseur n’a besoin que d’un token dans `held/` ; avec plus de 8 tokens propres, il doit
    figurer parmi les 8 premiers (9.2).

- **Sélection (par défaut)** :
  1. **Filtrer** selon `must` (avec l’exigence par défaut du répartiteur) et selon l’état
     (en pause ou évité après `429`, voir Pannes). S’il ne reste aucun fournisseur,
     l’appel se termine localement par `503`. Dans le classement, les fournisseurs omis
     reçoivent la raison `groups` s’ils ne satisfont pas `must.groups` (vérifié avant `must`),
     sinon `must`. Les autres sont répartis en **niveaux** : 0 satisfait `should`, 1 ne satisfait
     pas `should`, 2 est à sa limite (`open ≥ max` d’après le rapport). La sélection se fait
     uniquement dans le meilleur niveau occupé.
  2. **Évaluer** avec le **temps d’attente prévu** :

     ```
     cost = RTT + d × (open + 1)                            ; plus petit est meilleur
     d    = 50 ms / min(8; max(0,05; f))                    ; durée estimée d'un appel
     f    = min sur r dans "important" de power(r)          ; le goulot d'étranglement décide
     power("cpu") = cpu/100 × cpu.score/100
     power("gpu") = gpu/100 × gpu.score/100                 ; meilleure GPU adaptée, sans : 0
     power("ram") = min(1; ram / needs.ram)                 ; sans besoins : ram / 8192
     power("net") = min(1; net / needs.net.up)              ; sans besoins : net / 10240
     ```

     Sans `"important"`, `["cpu"]` s’applique ; avec 100 points, c’est la formule de 0.8.
     Si `load` est inconnu, `power("ram") = power("net") = 0,5`. Le besoin en RAM
     ou `net.up` est le plus grand de ceux de `must` et `should`.
     L’appelant compte aussi `open` lui-même (ses propres appels ouverts chez le fournisseur) et
     prend la plus grande valeur entre son propre décompte et le rapport, car les valeurs
     signalées sont toujours un peu dépassées. Les rapports de plus de 30 s sont considérés comme
     inconnus (alors `cpu = 50`, `gpu = 50`, 100 points). Pour les flux avec beaucoup de données
     (kind 1–3), l’appelant préfère en outre le fournisseur avec lequel il a mesuré en dernier le
     débit le plus élevé.
  3. **Mesurer au lieu de croire** : L’appelant DEVRAIT tenir, par (fournisseur, méthode), la
     durée réelle jusqu’à `DONE` sous forme de moyenne glissante (la première valeur est le point
     de départ, ensuite `neu = alt + 0,2 × (Messung − alt)`). À partir de 5 mesures, elle
     remplace `d`. Un fournisseur qui signale trop de capacité est ainsi classé correctement
     après peu d’appels ; la limite supérieure de 8 pour `f` borne l’avantage jusque-là.
  4. **En tirer deux au hasard**, pondérés par `max(0,05; f)`, et prendre celui au plus petit
     `cost`. Le hasard empêche que tous les appelants submergent en même temps le même
     « meilleur » fournisseur. Précisément (pour que les implémentations puissent être vérifiées
     avec des vecteurs) : trier les fournisseurs du meilleur niveau par les octets du peer-ID ; le
     premier nombre aléatoire u₁ ∈ [0, 1) tire le premier, u₂ tire le second parmi les autres (le
     fournisseur pour lequel la somme courante des poids dépasse u × poids total) ; à
     `cost` égal, le premier gagne. S’il n’y en a qu’un, il est pris.

  La formule est une recommandation ; le choix n’a lieu que chez l’appelant et n’a pas besoin
  d’être identique dans toutes les implémentations. Les bibliothèques en TS, Go et Rust calculent
  de la même façon et sont vérifiées avec `vectors/balance.json` (sélection, lecture, pannes,
  répétition, moyenne).
- **Autres procédés** (au choix) : **à tour de rôle** sur le meilleur niveau, trié par peer-ID,
  pondéré selon la configuration, et **fixe selon la clé** (rendezvous hashing sur
  une valeur indiquée par l’application : on choisit le fournisseur ayant le plus grand
  BLAKE2s-256(clé en UTF-8 ‖ peer-ID) ; la même clé aboutit chez le même
  fournisseur, et si l’un disparaît, seules ses clés changent).
- **Pannes** : Après 3 erreurs consécutives (erreur de connexion, `500`, `502`, `503`,
  timeout), un fournisseur est mis en pause 30 s puis testé avec un seul
  appel ; si celui-ci échoue, à nouveau 30 s ; s’il réussit, le fournisseur compte de nouveau
  normalement. Pendant l’appel de test, il est toujours considéré comme en pause. Après `429`, il
  est évité pendant 5 s. `421` (6.4) ne dit rien du fournisseur, seulement de la connexion : il ne
  compte ni comme erreur ni comme succès (depuis 0.111). Si l’appel de test se termine sans rien
  dire du fournisseur (`421`, annulation par l’appelant, `notify` sans réponse), c’est l’appel
  suivant qui est l’appel de test. Toute autre issue remet à zéro le compteur d’erreurs.
- **Répéter chez un autre fournisseur** : si l’appel n’a certainement pas été exécuté
  (pas de connexion, `421`, `429`, `404`), sinon uniquement avec `"idempotent": true`.
  Au plus 2 répétitions dans l’échéance de l’appel. Un flux n’est répété que tant
  qu’aucun `ITEM` n’est encore arrivé. Précisément (0.65) : `source` attend le premier item
  ou la fin, afin qu’un refus immédiat puisse être exécuté ailleurs ;
  `sink` retient le premier item jusqu’à ce qu’il soit envoyé, et ne répète qu’avant cela ;
  `duplex` seulement si l’ouverture échoue.
- L’appelant a besoin d’un token valable chez tous les fournisseurs.
- **Vaut pour tous les types d’appels** (kind 0–4) :
  - **Méthodes sans flux** (kind 0) : Chaque appel est réparti à nouveau.
  - **Flux** (kind 1–3) : Le fournisseur est choisi au moment du `CALL`, et tout l’appel
    reste chez lui, car un flux en cours a un état chez le fournisseur. Les flux ouverts
    comptent comme appels ouverts lors de la sélection ; les nouveaux flux vont ainsi vers les
    fournisseurs les moins chargés. Si un flux est interrompu, il n’est répété que si aucun
    `ITEM` n’a encore circulé (sinon le fournisseur ne saurait pas où reprendre) et que les
    règles ci-dessus le permettent. Reprendre à un autre endroit est l’affaire de l’application,
    p. ex. avec une position en argument.
  - **`notify`** (kind 4) : est envoyé à un fournisseur choisi ; comme il n’y a pas de
    réponse, rien n’est répété.

## 14. Protection des données

Ce qui est « conforme » au RGPD ou à la loi suisse sur la protection des données (LPD, en allemand
DSG), ce n’est pas un protocole, mais l’**exploitation** d’un réseau : celui qui l’exploite est le
responsable du traitement et définit la finalité, la base juridique et l’information des personnes
concernées. Alligator v2 est construit de manière à y contribuer : protection des données dès la
conception et réglages par défaut respectueux de la vie privée (art. 25 RGPD, art. 7 LPD),
sécurité du traitement (art. 32 RGPD, art. 8 LPD), et outils pour l’accès, l’effacement et les
notifications. Cette section est une appréciation technique, pas un conseil juridique.

### 14.1 Données personnelles dans le protocole

| Données | Lien avec une personne | Où |
|---|---|---|
| Peer ID | pseudonyme ; donnée personnelle dès qu’un appareil est attribué à une personne | handshake, tokens, journaux, records |
| Adresses IP | données personnelles | connexions, records d’adresses, journaux, `node.nat.observed`, `admin.peers` |
| Tokens | peer ID avec groupes et droits | cache de tokens, `$token` |
| Journal d’audit | qui a appelé quelle méthode, et quand | chaque nœud (9.3) |
| Révocations | indirectement attribuables à un détenteur | tous les nœuds (8.8) |
| Records d’adresses | peer ID, adresses IP, instants | cache, `$lookup`, pkarr |
| Relais | qui est connecté avec qui, et quand | relais (13.3) |
| Rapports de charge | charge et équipement d’un appareil (classes grossières, pas de noms de modèles) | `node.load.*` (13.5) |
| Exécutions de workflows | appelant et instant | hôte de flux (12) |
| Contenu des appels | quelconque, l’affaire de l’application | toujours chiffré pendant le transport |

### 14.2 Réglages par défaut

Un nœud DOIT démarrer avec ces valeurs ; les écarts DOIVENT être configurés explicitement :

- mode fermé (8.10), niveau de métadonnées 1 (5.3), profil `pq` ;
- **pkarr désactivé** : pkarr publie dans une DHT mondiale (2) ;
- **mDNS désactivé** (depuis 0.100) : ni répondre ni demander tant que `mdns` ne l’active pas
  (11.4) ; dans le LAN, une requête révèle qui l’on cherche, une réponse que le nœud est là ;
- **relais uniquement à partir d’une liste configurée** (13.3), aucun relais découvert
  automatiquement ;
- rapports de charge désactivés ; une fois activés, uniquement vers des pairs autorisés (13.5) ;
- groupes des fournisseurs (13.5) seulement en direct : pas de journal, pas de disque, pas de
  retransmission, comme les rapports de charge. Un nom de groupe décrit un rôle ou un lieu, pas
  une personne, mais rattaché à un peer ID, c’est une métadonnée. Un nœud répond à `$token` avant
  l’admission (7.1) ; qui connaît l’`appKey` peut lire ses tokens, donc aussi la zone. Des tokens
  de zone dédiés et étroits (8.4) ne révèlent que la zone. Une passerelle qui retransmet doit
  elle-même respecter une zone ; un root ne lui donne le token de zone qu’à cette condition ;
- journaux pseudonymes (14.3) ;
- l’API d’administration (11.1) uniquement pour les tokens qui nomment ses méthodes ;
  `admin.peers` affiche les peer ID et les adresses IP, sans pseudonyme.

### 14.3 Durées de conservation et journaux pseudonymes

| Stocké | Durée |
|---|---|
| Journal d’audit | 30 jours ; adresses IP qu’il contient tronquées après 7 jours (IPv4 à /24, IPv6 à /48) |
| Exécutions de workflows | 30 jours |
| Cache de tokens | jusqu’à l’expiration du token |
| Records d’adresses | jusqu’à leur expiration (2) |
| Cache des clés ML-KEM statiques | 90 jours après la dernière connexion |
| Révocations | jusqu’au champ `until` de l’entrée (8.8) |
| Relais | pas de journaux de connexion, seulement des compteurs sans peer ID |
| Rapports de charge | ne sont pas stockés |
| Manifestes | sans limite (pas de données personnelles) |

- **Journaux pseudonymes** : les peer ID ne figurent pas en clair dans le journal, mais sous la
  forme `BLAKE2s-128(key = log-key, peer-id)` : BLAKE2s avec paramètre de clé (RFC 7693),
  16 octets de sortie, sur le peer ID binaire (`vectors/audit.json`). La `log-key` est une valeur
  aléatoire (32 octets) qui n’existe que sur le nœud et change tous les 30 jours ; une ancienne
  clé est effacée lorsque celle qui lui succède a plus de 30 jours (les journaux de sa période
  ont alors disparu). Qui cherche un peer ID donné (demande d’accès, enquête) calcule son
  empreinte avec les clés existantes.
- **Adresses IP** dans le journal : IPv4 avec des points, IPv6 selon la RFC 5952 (minuscules,
  sans zéros de tête, la plus longue suite d’au moins deux groupes nuls notée `::`), IPv4 dans
  IPv6 (`::ffff:a.b.c.d`) en IPv4, sans zone. Tronquées : `a.b.c.0/24`, ou les trois premiers
  groupes avec `::/48` (p. ex. `2001:db8:1::/48`).
- Les durées courent à partir de l’heure de l’entrée : tronquée lorsqu’elle a plus de 7 jours,
  effacée lorsqu’elle a plus de 30 jours. Un fichier journalier (11.4) est effacé lorsque sa
  journée entière a plus de 30 jours.
- Une implémentation DOIT faire respecter elle-même les durées (effacement au démarrage et au
  moins une fois par jour, même si rien de nouveau n’est écrit ; les bibliothèques vérifient
  toutes les heures si le dernier nettoyage remonte à 24 h). Un exploitant PEUT les raccourcir,
  les prolongations DOIVENT être configurées explicitement.

### 14.4 Accès et effacement

L’API d’administration (11.1) dispose pour cela de deux méthodes :

| Méthode | kind | Arguments | Résultat |
|---|---|---|---|
| `admin.privacy.export` | 0 | `[peer-id]` | `privacy-export` (annexe C) : tout ce que le nœud stocke sur ce peer ID |
| `admin.privacy.delete` | 0 | `[peer-id]` | `privacy-delete` (annexe C) : ce qui a été effacé et ce qui reste jusqu’à la fin de la durée |

- **Étendue** : les tokens ayant le peer ID comme `holder` (par token-ref croissant), les entrées
  du journal d’audit, les connexions ouvertes (`peer-info`) et la clé ML-KEM statique, dans la
  mesure où le nœud les possède ; depuis 0.84, les utilisations d’invitations (`invites/`, 2 :
  `id`, note, heure, expiration, nombre de comparaison) ; en outre, dès qu’ils existent, les
  records d’adresses, les exécutions de workflows et les réservations au relais. Tout nouveau
  magasin contenant des données personnelles DOIT être pris en compte par les deux méthodes.
- **Journal** : le nœud recherche les entrées au moyen du pseudonyme avec **chaque** log-key
  existante (14.3), donc aussi dans la période précédente. La réponse d’accès montre les entrées
  telles qu’elles sont stockées, avec le pseudonyme.
- **Effacement** : les tokens (magasin et authorizer) et la clé statique disparaissent
  immédiatement. Les utilisations d’invitations (depuis 0.84) sont d’abord révoquées par le nœud
  comme avec `admin.invites.revoke`, puis retirées des enregistrements ; les révocations sont
  comptées une seule fois sous `retained.revocations`. Restent jusqu’à la fin de leur durée (14.3)
  toutes les entrées du journal d’audit (chaque type sert à la sécurité, 9.3) et les
  révocations ; le résultat indique leur nombre, `log-bis` (entrée la plus récente plus 30 jours,
  en ms) et les révocations portant sur des blocs des tokens effacés. Les connexions ouvertes
  restent ouvertes, mais sans tokens.
- **Effacer n’est pas révoquer** : qui possède encore un token le présente de nouveau à la
  connexion suivante, et le nœud le stocke à nouveau. C’est une révocation (8.8) qui met fin à
  l’accès ; l’accès aux données et leur effacement ne concernent que les données stockées.
- La réponse d’accès est elle-même une donnée personnelle : elle ne passe que par l’API
  d’administration.
- `alligator privacy export <peer-id>` ou `delete` exécute cela sur tous les nœuds d’un réseau et
  rassemble les résultats.
- Les tokens NE DEVRAIENT PAS contenir de noms réels, d’adresses e-mail ni d’autres identifiants
  directs de personnes (8.3). Les noms ont leur place dans l’annuaire de l’administrateur, pas
  dans le réseau.

### 14.5 Registre, notifications, étranger

- **Registre des activités de traitement** : `alligator privacy report` établit à partir de la
  configuration des nœuds une vue d’ensemble : quelles données, sur quels nœuds, pendant combien
  de temps, transmises à qui (relais, pkarr). Elle sert de base au registre selon l’art. 30 RGPD
  ou l’art. 12 LPD.
- **Violations de données** : le traitement d’un incident (9.4) comprend la vérification que des
  données personnelles sont ou non concernées. Une notification à l’autorité de contrôle est due
  dans les 72 h selon le RGPD (art. 33), dans les meilleurs délais selon la LPD (art. 24).
  L’administrateur dresse pour cela, à partir des journaux, la liste des pairs et des périodes
  concernés.
- **Étranger** : les relais et les relais pkarr peuvent se trouver à l’étranger ; la DHT pkarr est
  mondiale. Un exploitant choisit donc ses relais en connaissance de cause (14.2) et le documente
  dans le registre.

---

## Annexe A : Plan de mise en œuvre

### A.1 Décisions ouvertes (propositions)

| Point | Proposition |
|---|---|
| Transport | **décidé (0.87) :** TCP et transport local, plus WebSocket (3.1 ; TLS uniquement là où c’est nécessaire) ; QUIC plus tard |
| Protection des données | **décidé (0.9) :** réglages par défaut, durées, journaux pseudonymes, accès et effacement (section 14) |
| Relais, traversée de NAT, répartition de charge | **décidé (0.8) :** briques propres à Alligator v2 (section 13) |
| Répartition de charge selon l’équipement | **décidé (0.10) :** CPU, GPU, mémoire vive et réseau avec `must`/`should`/`important` et durée mesurée (13.5) |
| Repli XX | plus tard |
| Profil `pq` | **décidé (0.4) :** profil par défaut, mis en œuvre comme phase 1b directement après `classic` (section 4.1) |
| Langages | **décidé (0.4) :** JS, Go et Rust dès le début, les trois dans chaque phase ; matrice d’interopérabilité 3 × 3 |
| Variante JS | **décidé (0.9) :** TypeScript sans étape de build pendant le développement (Node ≥ 24.12 exécute `.ts` directement, les tests et les exemples s’exécutent depuis `src/`) ; le paquet npm livre du JavaScript avec `.d.ts`, parce que Node.js ne retire pas les types sous `node_modules` (depuis 0.103 : `npm run build` avec `tsc` vers `dist/`, automatiquement lors de l’empaquetage) ; pour les navigateurs, les types sont retirés à la publication, sans bundler (depuis 0.93 : `npm run build:browser` avec `stripTypeScriptTypes` de `node:module` ; uniquement les fichiers atteints des paquets `@noble`, qu’une import map résout) |
| Authentification PQ, roots hybrides | **décidé (0.5) :** maintenant plutôt qu’en v3 (4.1, 8.11) |
| Niveau de métadonnées | **décidé (0.5) :** niveau 1 par défaut (5.3) |
| Administration | **décidé (0.6, 0.53) :** `alligator` en ligne de commande en Rust (auparavant TypeScript) ; interface en application de bureau avec Tauri et React, qui utilise directement la bibliothèque Rust ; API d’administration (11) |
| Workflows | **ouvert :** un système de flux a-t-il un sens ? ; version préliminaire à la section 12 |

### A.2 Phases

1. **Noise IK + HELLO + frames + manifeste** sur TCP, en JS, Go et Rust, avec les appels
   kind 0, `$manifest`, `$describe`, les erreurs de connexion (5.1) et les limites (6.5).
   Test d’interopérabilité : chaque langage comme client contre chacun comme serveur
   (9 combinaisons). Détails : `PLANUNG.md`, section 3.
   Le niveau de métadonnées 1 avec `PAD` (5.3) en fait partie.
   Ensuite, **phase 1b, profil `pq`** (section 4.1) avec authentification PQ, cache et
   récupération des clés statiques, avec des vecteurs.
2. **Flux et crédits** (kind 1–3), `notify`, annulation avec 499 et sa confirmation (6.2).
   Ensuite, **phase 2b** : niveau de métadonnées 2 (cadencement, trafic de couverture, frames
   à cheval sur plusieurs messages).
3. **Biscuit** : authorizer, `$token`, `$present`, cache de tokens, groupes, accès local,
   révocation avec `$revocations`, mode fermé (8.10), limites (9.2), journal d’audit (9.3),
   roots hybrides avec sceau PQ et révocations à deux signatures (8.11) ;
   révocations avec `until`, durées de conservation et journaux pseudonymes (14.3).
   En plus, les premières commandes d’`alligator` : créer un root, émettre, atténuer et
   révoquer des tokens (11.2, 11.3).
   Ensuite, **phase 3b** : API d’administration (11.1) avec transport local dans les trois
   implémentations, schémas dans `$describe` (7.2), commandes `alligator node …` ;
   accès et effacement (14.4), `alligator privacy …` (14.5).
   **Phase 3c (ouverte, seulement si les workflows sont décidés)** : moteur de flux en JS (12),
   `admin.flows.*`, déploiement en ligne de commande.
4. **Adresses** : forme texte du peer ID, Multiaddr, records d’adresses (avec `static-ek`),
   tickets, `$lookup`, mDNS avec identifiant masqué, entrées pkarr chiffrées ;
   gestionnaire de connexions (13.1) et répartition de charge (13.5).
   Auparavant, la **commande commune `alligator`** (✅ 0.52, en Rust ✅ 0.53) :
   `alligator run [node.json]` démarre un nœud en Rust, Node.js ou Go (`--engine`),
   `alligator root|token|ticket|node …` l’administre ;
   les commandes hors ligne avec la clé du root et les commandes vers des nœuds en cours
   d’exécution restent des sous-commandes distinctes. Ensuite la **vivacité à trois niveaux**
   (✅ 0.70)
   (4 : keepalive par transport, échéances par appel avec `ERROR 504`, `$ping` seulement avec
   des appels ouverts), et alors seulement le gestionnaire de connexions et la répartition de
   charge (✅ 0.63–0.67).
   Ensuite, **phase 4b, NAT** (PLANUNG 67 ; 4b.1 ✅ 0.71, 4b.2 ✅ 0.72, 4b.3 ✅ 0.73, 4b.4 ✅ 0.74, 4b.5 ✅ 0.75, 4b.6 ✅ 0.76 avec
   port mapping et environnement de test dans Docker, 4b.6b ✅ 0.77 hole punching en TS, 4b.6d ✅ 0.78 hole punching et aide NAT activables séparément, 4b.6c ✅ 0.79 IPv6 derrière le pare-feu d’un routeur, sans ouverture automatique, 4b.7 ✅ 0.80 mesure, phase 4b recettée) : port mapping, `node.nat.observed`, `node.nat.dialback`, relais,
   hole punching (13.2–13.4). Testé avec des espaces de noms réseau Linux et du NAT
   (indépendant du point de terminaison et symétrique).
   Ensuite, **phase 4c, invitations** (PLANUNG 68 ; 4c.1 ✅ 0.81 format, 4c.2 ✅ 0.82 portée des roots, 4c.3 ✅ 0.83 invitations chez l’invitant, 4c.4 ✅ 0.84 utilisation, 4c.5 ✅ 0.85 confirmation et contre-invitation, 4c.6 ✅ 0.86 renouvellement, 4c.6b ✅ 0.94 appareils personnels) : QR code d’invitation avec ticket sans `static-ek` et
   code à usage unique, utilisation via la connexion (`$invite`), token du
   root d’invitation avec uniquement les droits de l’invitation (PLANUNG 10.7).
   Ensuite, **phase 4d, DHT propre** pour son seul réseau (clés masquées,
   records chiffrés, UDP sans handshake, désactivée par défaut ; PLANUNG 20.3).
   Indépendamment de cela, **phase 4f, gestionnaire de connexions** (13.1, PLANUNG « Phase 4f » ;
   4f.1 ✅ `$goaway` et `421`, 4f.2 ✅ pool dans le nœud, 4f.3 ✅ 0.100 trouver des adresses,
   4f.4 ✅ 0.101 temps d’attente et limites, 4f.5 ✅ 0.102 pairs permanents, 4f.6 ✅ 0.108 direct
   plutôt que relay, 4f.7 ✅ 0.109 changement de réseau, 4f.8 recette dans Docker, 4f.9 ✅ 0.111
   intégration dans cette spécification).
5. **Application de bureau `alligator ui`** avec **Tauri** (Rust) et **React** : réseau,
   pairs et tokens, groupes, nœuds, appel de méthodes, démarrage de nœuds. L’application intègre
   directement la bibliothèque Rust (fichier du root, tokens, révocations, tickets, client
   d’administration, `run_node`) ; la vue web ne fait qu’appeler des commandes Tauri et ne
   détient jamais de clés. Elle se connecte comme tout nœud par TCP (plus tard QUIC), et n’a donc
   pas besoin de WebSocket.
   L’application tourne sur l’ordinateur de l’administrateur et administre les nœuds des serveurs
   via l’API d’administration (11.1), comme `alligator node … --peer` ; sur les serveurs ne tourne
   que `alligator run`, sans interface. Elle est livrée sous forme d’installateurs issus du
   bundler de Tauri (Windows MSI/NSIS, macOS `.app`/`.dmg`, Linux `.deb`/`.rpm`/AppImage) avec
   icône d’application, entrée dans le menu Démarrer ou sous Applications, raccourci sur le bureau
   sur demande, icône dans la zone de notification (état, démarrage/arrêt du nœud) et mises à
   jour signées.
   Éditeur de graphes (React Flow) seulement si les workflows sont décidés.
   En outre, le **transport WebSocket** pour les applications purement navigateur sans Tauri et les
   réseaux qui ne laissent passer que HTTP(S), aussi comme camouflage via TLS sur le port 443
   (spécifié en 0.87 : 2 et 3.1 ; étapes WS.1–WS.9 dans PLANUNG, section « Transport WebSocket »
   (WebSocket-Transport)). Plus tard, avec QUIC (phase 7), **WebTransport** (HTTP/3)
   comme second transport pour navigateur ; WebSocket reste là où WebTransport manque ou là où
   UDP est bloqué.
6. **Mesure** de son propre trafic (A.4), plus des tests de charge entre langages
   (budget d’octets avec de gros items, de nombreuses connexions).
7. Plus tard : repli XX, QUIC, WebTransport pour les navigateurs.

### A.3 Bibliothèques

Vérifié :

- JS `@noble/curves` 2.x : `ed25519.utils.toMontgomery(pub)` et
  `ed25519.utils.toMontgomerySecret(seed)` fournissent des clés X25519 concordantes.
- JS `@noble/hashes` (`blake2s`, `hmac`) et `@noble/ciphers` (`chacha20poly1305`)
  suffisent pour une implémentation Noise maison.

Utilisé (ce qui est marqué « plus tard » ou destiné aux workflows est seulement prévu) :

| Usage | Go | Rust | JS |
|---|---|---|---|
| Noise | `github.com/flynn/noise` **v1.1.0** (IK, BLAKE2s ; pas de HFS ; la branche principale marque `DH25519` comme obsolète) | `snow` (clés de split via `dangerously_get_raw_split()`) | implémentation maison avec noble |
| CBOR | **codec maison selon 5.4** (contre-vérification dans le test avec `github.com/fxamacker/cbor/v2`) | codec maison selon 5.4 | codec maison selon 5.4 |
| Ed25519 → X25519 | `filippo.io/edwards25519` **≥ v1.1.1** (`BytesMontgomery` ; versions antérieures : CVE-2026-26958) | `ed25519-dalek` 3.x (`to_montgomery`) | `@noble/curves` |
| BLAKE2s | `golang.org/x/crypto/blake2s` | `blake2` | `@noble/hashes` |
| Multiaddr | **sous-ensemble maison selon 2** (aucune bibliothèque, décidé le 2026-12-21) | sous-ensemble maison selon 2 | sous-ensemble maison selon 2 |
| mDNS | **implémentation maison selon 2** (aucune bibliothèque, décidé le 2026-12-21) | implémentation maison ; `socket2` pour `SO_REUSEADDR` (déjà dans le lockfile via `tokio`) | implémentation maison (`node:dgram`) |
| pkarr (optionnel) | **implémentation maison selon 2** (aucune bibliothèque, décidé le 2026-12-21 ; client de relais uniquement, pas de DHT propre), `net/http` | implémentation maison avec client HTTP/1.1 maison (`http://` uniquement, jusqu’à TLS en phase 5) ; `chacha20poly1305` (déjà dans le lockfile via `snow`) | implémentation maison, `fetch` ; en plus, un relais en mémoire (`servePkarrRelay`) pour les tests et les réseaux privés |
| Asynchrone | – | `tokio` | – |
| Biscuit | `github.com/eclipse-biscuit/biscuit-go/v2` v2.2.3 (Datalog v3.0 uniquement) | `biscuit-auth` 7.0.0 | `@biscuit-auth/biscuit-wasm` 0.7.0 (WASM) |
| ML-KEM (pq) | `crypto/mlkem` (bibliothèque standard à partir de Go 1.24 ; `mlkemtest` pour les vecteurs à partir de 1.26 ; `NewDecapsulationKey768(seed)` pour la dérivation à partir de `d ‖ z`) | `ml-kem` | `@noble/post-quantum` (`ml_kem768.keygen(seed)`) |
| ML-DSA-65 (roots) | `crypto/mldsa` (bibliothèque standard) | `ml-dsa` 0.1.3 (RustCrypto, sans les fonctionnalités par défaut, avec `alloc` ; `ExpandedSigningKey::from_seed(ξ)`, `sign_deterministic`, `verify_with_context`) | `@noble/post-quantum` (`ml_dsa65` ; contexte et signature déterministe vérifiés) |
| CEL (workflows) | `github.com/google/cel-go` | `cel-interpreter` | `cel-js` ou similaire (à choisir) |
| Argon2id, XChaCha20 (fichier du root) | `golang.org/x/crypto` | `argon2`, `chacha20poly1305` | `@noble/hashes`, `@noble/ciphers` |
| Port mapping (UPnP, NAT-PMP) | `github.com/huin/goupnp` (depuis 0.76), `github.com/jackpal/go-nat-pmp` (plus tard) | `igd-next` (depuis 0.76) | `@achingbrain/nat-port-mapper` (depuis 0.76) |
| Sockets pour le hole punching | `net.ListenConfig`/`net.Dialer` avec `Control` | `socket2` | `node:net` |
| WebSocket (3.1, depuis 0.87) | **sous-ensemble maison** sur `net/http` (`Hijack`), `crypto/sha1`, `encoding/base64` | **sous-ensemble maison** sur `tokio` ; `sha1` 0.11 (RustCrypto, famille de `sha2`), Base64 maison | **sous-ensemble maison** sur `node:http`/`node:net`, `node:crypto` ; dans le navigateur, le `WebSocket` intégré |
| TLS pour `/tls/ws` (3.1, depuis 0.87) | `crypto/tls`, magasin de certificats du système via `crypto/x509` | `rustls` 0.23 (sans les fonctionnalités par défaut, `ring`, `std`, `tls12`) avec `tokio-rustls` 0.26, `rustls-platform-verifier` 0.7, `rustls-pki-types` 1 (depuis 0.91, PLANUNG WS.7) ; `ring` vient via `rustls`. `rustls` marque le fournisseur `ring` comme obsolète depuis 0.23.48, parce qu’il n’a pas d’échange de clés post-quantique dans TLS ; le handshake Noise à l’intérieur en a un dans le profil `pq` | `node:tls` ; dans le navigateur, le navigateur |
| Fichier du root, QR code, phrase secrète (commande `alligator`) | – | `argon2`, `chacha20poly1305` ; QR code : implémentation maison (`qr.rs`) ; saisie masquée via la console du système, sans crate supplémentaire | – |
| Application de bureau (`alligator ui`, phase 5) | – | Tauri 2 (2.13, fonctionnalité `tray-icon` pour l’icône dans la zone de notification ; `@tauri-apps/api`, `@tauri-apps/cli` ; `tauri-plugin-dialog` 2.9 pour le choix de dossiers et de fichiers, appelé uniquement depuis la partie Rust) ; installateurs avec NSIS 3.13 via le bundler de Tauri (télécharge NSIS à la première construction) ; mises à jour, démarrage automatique et job object : implémentation maison sans crates supplémentaires | React avec composants fonctionnels et hooks, Vite comme étape de build pour l’interface uniquement |
| Composants de l’application de bureau | – | – | Fluent UI v9 (`@fluentui/react-components`, `@fluentui/react-icons`) |
| Éditeur (Datalog, `node.json`, arguments) | – | – | Monaco (`monaco-editor` 0.58.0), chargé seulement à l’ouverture, éditeur et JSON uniquement ; local dans l’installateur, sans réseau. `dompurify` fixé à 3.5.2 via `overrides` (la version 3.4.17 fournie a la faille GHSA-qm7q-q8h9-jg8q) |
| Éditeur de graphes (application de bureau) | – | – | React Flow (`@xyflow/react`), seulement si les workflows sont décidés |

### A.4 Méthode de mesure

- Un **proxy TCP compteur** (p. ex. en Node) entre client et serveur compte les
  octets par direction. Cela fonctionne de la même façon pour toutes les implémentations.
- Scénarios :
  1. établissement de la connexion jusqu’à « prêt », à froid (manifeste et tokens absents du
     cache) et à chaud (dans le cache),
  2. 100 appels `echo("hi")` séquentiels → octets par appel,
  3. 100 appels simultanés → effet du regroupement,
  4. 60 s d’inactivité.
- Une API de test d’environ 15 méthodes (avec `desc`, `usage`, etc.), pour que le manifeste et
  `$describe` aient une taille réaliste.
- Seul Alligator v2 lui-même est mesuré.
- L’ampleur du regroupement dépend de l’environnement d’exécution (JS vide la file d’attente après
  le passage de la boucle d’événements, Go et Rust avant le chiffrement). Le scénario 3
  est donc indiqué par langage. Mesuré en phase 1 : handshake 222 octets (niveau 1 : 498),
  `echo("hi")` à chaud 26/24 octets (niveau 1 : 82/82), identique dans les 9 combinaisons.
  Mesuré en phase 1b (profil `pq`) : premier contact avec récupération 9632 octets (niveau 1 :
  10180), ensuite 4720 octets (niveau 1 : 4994), premier contact avec `ek-r` connu
  5906 octets ; `echo("hi")` comme avec `classic`.
  Mesuré en phase 2 : 100 items `"hi"` dans un flux source coûtent, du serveur au client,
  **6 messages Noise, 709 octets** (différence avec 0 item, serveurs TS et Rust ; serveur Go
  6 à 11 messages selon la chronologie, jusqu’à 799 octets). C’est la base de la phase 6 ;
  le test d’interopérabilité autorise au plus 20 messages.
  Mesuré en phase 3 (spike) : un token selon 8.3 (peer ID de 34 octets, un droit, un
  préfixe, un groupe, une expiration) fait 319 à 321 octets, avec une atténuation 481 à
  485 octets (selon la bibliothèque). Dans le handshake, seule la référence de 16 octets en
  passe (8.7).
  Mesuré à l’étape 3.1 (`alligator`, TS) : forme texte (11.2) dans le profil `classic`
  521 caractères, dans le profil `pq` 8 948 caractères (sans la clé du root 5 820) ; révocation
  (8.8) 183 octets et 3 540 octets respectivement.

### A.5 Reste à vérifier

Réglé d’après la spécification et les sources (2026-12-20), à essayer encore dans le spike de la
phase 3 :
- Littéraux d’octets `hex:…` écrits en minuscules ; par défaut, les policies ne font confiance
  qu’au bloc d’autorité et à l’authorizer ; `or` dans les checks existe en v3.0, `!=` seulement à
  partir de la v3.1.
- `biscuit-go` ne sait faire que Datalog v3.0, `biscuit-wasm` 0.7.0 jusqu’à v3.3.

Vérifié dans le code (phase 1, 2026-12-20) :
- Noise : l’implémentation JS maison réussit le vecteur cacophony et produit les mêmes
  octets que `flynn/noise` et `snow` (`vectors/noise-ik.json`).
- `flynn/noise` v1.1.0 expose les clés de split (`CipherState.UnsafeKey`) et le
  hash du handshake (`ChannelBinding`) et abandonne sur un résultat DH entièrement
  nul. Clés éphémères fixes via `Config.Random`.
- `snow` 0.10.3 expose le hash du handshake et les clés de split (fonctionnalité
  `risky-raw-split`) et permet des clés éphémères fixes. **Il ne rejette pas un résultat DH
  entièrement nul** ; l’implémentation Rust utilise donc, via son propre
  resolver, un X25519 avec cette vérification.
- Encapsulation ML-KEM avec aléa fixe (phase 1b) : Go `crypto/mlkem/mlkemtest.Encapsulate768`,
  Rust `ml-kem` 0.3 `EncapsulationKey::encapsulate_deterministic` (sans la fonctionnalité `hazmat`,
  documentée seulement en mode caché), JS `ml_kem768.encapsulate(ek, m)`. Avec l’aléa du système,
  c’est exactement Encaps selon FIPS 203 (`m` aléatoire, puis Encaps_internal). Les trois vérifient
  ce faisant `ek` selon FIPS 203 (longueur et module).
- `snow` définit de nouvelles clés de transport avec `rekey_manually` ; les nonces restent
  alors inchangés, donc à 0 après le handshake, comme l’exige 4.1.

Vérifié dans le code (phase 2, 2026-12-20) :
- L’automate de l’annexe E s’exécute comme fonction pure dans les trois langages et porte
  chaque appel, y compris kind 0 ; les crédits et la contre-pression sont testés en Go, TS et Rust
  (l’émetteur s’arrête après 16 items, `CREDIT 8` après le 8e item consommé).
- `go test -race` nécessite cgo et ne fonctionne donc pas sous Windows sans compilateur C.
  Tant qu’il n’y a pas de CI sous Linux, des exécutions de tests répétées remplacent le
  détecteur de courses.
- Fuzzing (2.7) : Go fuzze avec guidage par la couverture avec `go test -fuzz` ; TS et Rust
  utilisent un petit mutateur maison à graine fixe, sans paquets supplémentaires.
  `cargo-fuzz` nécessite Rust nightly et libFuzzer et ne fonctionne sous Windows qu’à titre
  expérimental. Aucun bogue sur 7 cibles (CBOR, frames, HELLO, manifeste, peer ID,
  automate, depuis 0.88 Multiaddr en Go uniquement). Les trois langages tranchent de la même façon
  les 1010 entrées du corpus Go (`vectors/fuzz-corpus.json` ; si le corpus local manque pour une
  cible, `go run ./cmd/fuzzcorpus` conserve ses entrées précédentes).
- Pour une future CI sous Linux : détecteur de courses (Go), `cargo-fuzz` pour Rust, chaque nuit
  10 min par cible de fuzzing et par langage, puis régénérer `vectors/fuzz-corpus.json`
  (`go run ./cmd/fuzzcorpus`).
- Rust utilise `ed25519-dalek` 3 et `curve25519-dalek` 5 (`to_montgomery`,
  `is_small_order`). Les trois langages rejettent les clés non canoniques en les réencodant
  et en comparant, parce que les bibliothèques les acceptent au décodage.
- ML-KEM : les clés déterministes issues de `d ‖ z` sont identiques dans les trois langages
  (Go `NewDecapsulationKey768`, Rust `ml-kem` 0.3 `from_seed`, JS `ml_kem768.keygen`).
- Interopérabilité phase 2 (2.8) : `node interop/run.ts` vérifie dans les 18 combinaisons source
  et sink avec 10 000 items, duplex, `notify`, annulation et 100 flux annulés
  (aucun handler ne reste bloqué), le lecteur lent (l’émetteur s’arrête exactement à la
  fenêtre de crédit, rien n’est mis en tampon) et 65 appels simultanés ; contre chaque
  serveur, avec des frames brutes, la violation de crédit (`ERROR 400`), exactement un `ERROR 499`
  après l’annulation, le même identifiant ensuite sans frames mélangées, et les limites de
  connexions de 9.2 (10 handshakes/s et 16 connexions par IP). Durée d’environ
  2 min.
- `ERROR 429` ne peut être déclenché qu’avec un interrupteur de test : avec les valeurs par
  défaut, l’appelant attend localement à partir de son 65e appel (6.5). Les pairs de test fixent
  pour cela leur propre limite à 128.
- Le budget d’octets (6.5, 9.2) n’est vérifié que par les tests propres à chaque langage ; un
  test de charge entre langages avec de gros items relève de la phase 6.

Vérifié dans le code (phase 3, spike 3.0, 2026-12-20) :
- Les tokens de Go, Rust et JS sont tranchés de la même façon dans les trois langages dès que
  les blocs d’une version autre que 3 sont rejetés (8.2). Les ID de révocation
  concordent.
- `biscuit-wasm` se charge dans Node 24 sans option. Avec l’import normal, il y a un
  ExperimentalWarning ; qui instancie soi-même le WASM (`biscuit_bg.js` et
  `snippets/…/inline0.js` comme imports) n’en obtient aucun. Au démarrage, la
  bibliothèque écrit « biscuit-wasm loading » sur la console.
- Version de bloc : Rust la signale (`block_version`), pas JS, Go ne lit que la version 3.
  C’est pourquoi les trois la vérifient eux-mêmes dans le protobuf (8.2).
- Limites par défaut : Go 1000 facts, 100 itérations, 2 ms ; Rust et JS 1000 facts,
  100 itérations, 1 ms et en plus 1000 « steps », que Go ne connaît pas. Tous les
  facts sont comptés, mais vérifiés seulement lorsqu’il en apparaît de nouveaux ; 1200 facts
  locaux passent donc tant que le token n’a pas de règle (plus précisément à l’étape 3.3, 9.2).
  Rust et JS ont des limites à la lecture (`DeserializationLimits`), pas Go.
- Durée d’une vérification avec l’analyse des policies : Rust environ 110 µs, JS environ
  140 µs, Go environ 690 µs (l’analyseur de Go est lent).

Vérifié dans le code (phase 3, étape 3.1, 2026-12-20) :
- La même pré-vérification (8.2) dans les trois langages avec des vecteurs communs
  (`vectors/token-precheck.json`). Des tokens et une révocation (profil `classic`) issus
  d’`alligator-admin` sont lus et tranchés de la même façon en Go et en Rust
  (`vectors/tokens.json`, toutes les policies de 8.5).
- Les trois bibliothèques exposent la signature du bloc d’autorité (`revocation-id-0`, 8.11)
  comme premier revocation ID. ML-DSA-65 en JS (`@noble/post-quantum`) :
  la signature avec contexte et déterministe pour les vecteurs fonctionne.
- `biscuit-wasm` 0.7.0 : `addCodeWithParameters` s’interrompt avec un panic WASM sur les octets
  et les dates (8.3). Sans limites explicites, la première vérification du test échoue
  occasionnellement sur la limite de temps (9.2).

Vérifié dans le code (phase 3, étape 3.2, 2026-12-20) :
- `node.json` et `access.datalog` (11.4, 8.4) : TS, Go et Rust tranchent les 38 cas
  de `vectors/config.json` de la même façon, y compris les erreurs. Les pairs des trois langages
  démarrent à partir du même fichier avec le même peer ID et le vérifient avec `--check`.
- `\p{L}` (JS, Go) et `char::is_alphabetic` (Rust) ne sont pas équivalents ; d’où l’ASCII pour
  les noms (8.3).

Vérifié dans le code (phase 3, étape 3.3, 2026-12-20) :
- Authorizer (8.3–8.5, 8.7) dans les trois langages avec des vecteurs communs
  (`vectors/authorizer.json` : 8 déroulements avec 76 étapes, facts pour 6 appels) : matrice
  des policies, atténuation de 8.6 avec `arg`, token d’un autre pair ou d’un autre root,
  expiration, révocation, plusieurs tokens et leur nombre maximal, pré-vérification, tokens
  coûteux, grand `access.datalog`, limite de temps, cache. Les trois tranchent de la même façon.
- biscuit-auth (Rust 7, `biscuit-wasm` 0.7) écrit `[…]` comme tableau dans des blocs de
  version 3 ; `==`, `!=`, `!==` et `||` donnent la version 4 ou 6 (8.2).
- `biscuit-go` ne vérifie la limite de facts qu’après une itération entière : un token avec
  64 000 facts possibles y atteint la limite de temps, en Rust et en JS la
  limite de facts (8.5). Un premier appel en JS a dépassé sous charge (tests en parallèle) une
  limite de temps de 50 ms.
- ML-DSA-65 en Go avec la bibliothèque standard (`crypto/mldsa`, testé avec Go 1.27.5) :
  le sceau (8.11) et l’ID de root propre dérivé de la graine (8.1) sont identiques à l’octet près
  à ceux de JS (`@noble/post-quantum`).
- Coût d’une nouvelle décision (2 tokens, 2 facts locaux) : JS 0,15–0,2 ms, Go
  0,13 ms ; depuis le cache JS 3 µs, Go 0,24 µs.

Vérifié dans le code (phase 3, étape 3.4, 2026-12-20) :
- Transmission (7.1, 8.7, 8.10) dans les trois langages : tokens du HELLO pris dans le
  magasin ou avec `$token`, `$present`, détenteur à la présentation, magasin `tokens/`
  (11.4), mode fermé avec échéance, 403 par méthode d’application. Interopérabilité dans le profil
  `classic` : token de l’administrateur (JS), chaque langage comme client et comme serveur (9/9) :
  sans token, fermé ; avec token dans le HELLO, autorisé ou 403 ; fourni après coup avec
  `$present`.
- Sans la vérification du détenteur, un pair avec des tokens d’autrui aurait occupé des places
  et aurait été considéré comme admis (8.7, 8.10).
- En JS, un simple token d’essai ne suffisait pas : la première vraie vérification prenait encore
  13 ms et était rejetée à cause de la limite de temps (9.2).
- À partir de la deuxième connexion, le token vient du magasin ; l’admission n’a alors plus
  besoin d’appeler `$token`.

Vérifié dans le code (phase 3, étape 3.5, 2026-12-20) :
- Révocation (7.1, 8.8, 11.4) dans les trois langages : vérification stricte contre
  `vectors/revocation.json` (Rust seulement `classic`), magasin `revocations/`, réponses
  à `$revocations` et interrogation par root. Interopérabilité dans le profil `classic` : entrée
  chez le client, le serveur interroge toutes les 300 ms, ensuite `ERROR 403`, chaque langage comme
  client et comme serveur (9/9).
- Une entrée classic fait 183 octets (payload 109 ; avec `until = 0` 179), une entrée pq
  3540 octets (payload 143). Une interrogation sans nouveauté coûte un CALL et un DONE.
- Constaté : en Rust, l’échéance d’admission coupait aussi un pair déjà admis lorsque son unique
  token était révoqué avant l’expiration de l’échéance (connexion fermée au lieu d’un 403) ; en
  Go, le timer pouvait encore se déclencher juste après avoir été arrêté. Désormais,
  l’échéance ne vaut que jusqu’à l’admission (8.10).
- Interopérabilité : le serveur retient les révocations d’une connexion à l’autre ; chaque
  combinaison a donc besoin de son propre token.

Vérifié dans le code (phase 3, étape 3.6, 2026-12-20) :
- Journal d’audit (9.3, 11.4, 14.3) dans les trois langages avec les mêmes octets contre
  `vectors/audit.json` : pseudonymes, 23 adresses (écriture et troncature, aussi les
  zéros de tête, `::1.2.3.4`, les zones), 5 entrées et un déroulement de 16 étapes
  (limite de débit avec `dropped`, troncature après 7 et effacement après 30 jours). Go (`netip`)
  et Rust (`std::net`) analysent comme l’analyseur maison en TS.
- Entrées issues de connexions réelles : 403, NOTIFY interdit, token d’un root étranger,
  échéance d’admission, débit de handshakes, longueur 0 et frame cassée. Interopérabilité : chaque
  serveur écrit son journal sur le disque, TS lit les fichiers de TS, Go et Rust
  (3/3).
- Constaté en interopérabilité : « Phase 2 » a échoué une fois dans le profil `pq` (Go → Go) parce
  que les vérifications précédentes nécessitaient plus de 10 handshakes par seconde et par IP ; le
  serveur les a rejetés à juste titre selon 9.2. L’exécution attend désormais une fenêtre. Une
  entrée `rejected rate` aurait immédiatement montré la raison.

Recette de la phase 3 (PLANUNG 5.3, 2026-12-20, profil `classic`, `interop/run.ts`) :
- Exemple de 8.9 dans les 9 combinaisons : token avec `group("admins")`, `right("echo")`
  et expiration, au nœud `group_prefix("admins", "contacts.")` et
  `group_right("admins", "lb.addrs")` ; `contacts.put`, `lb.addrs` et `echo` autorisés,
  `callback` 403.
- Token avec `!=` (version de bloc 6) : chaque serveur le rejette avec `precheck:version`
  (8.2), ne donne pas de manifeste et ferme après l’échéance ; la même entrée dans le journal
  d’audit des trois langages. L’administrateur ne peut pas créer un tel token.
- Tests de sécurité (PLANUNG 8.6) via les vecteurs communs dans les trois langages :
  matrice des policies (`authorizer.json`, `tokens.json`), token d’un autre pair,
  expiré, atténué, révoqué (`revocation.json`), octets quelconques, trop grand, trop
  de blocs (`token-precheck.json`), règles coûteuses et limite de temps (S4), mode
  fermé (S2).
- Sans droits, avec l’échéance par défaut : pas de manifeste, fermé après 9997–10 022 ms
  (mesuré chez le pair à partir de la fin du handshake, plus la durée de propagation).
- Connexion à chaud avec un token : handshake de 240 au lieu de 222 octets (+18, comme calculé
  en 4 ; le critère n’a pas de marge), 4 messages dans chaque sens comme sans token, pas de
  `$token`.

Vérifié dans le code (phase 3b, étape 3b.0, 2026-12-20) :
- Nœuds issus de `node.json` (11.4) dans les trois langages (`nodeFromConfig`) : roots et
  root propre, mode, `access.datalog`, toutes les limites y compris `admissionS`, magasins
  `tokens/`, `revocations/`, `audit/` ; les révocations stockées s’appliquent après le
  redémarrage avant le premier appel. Interopérabilité : chaque serveur uniquement avec
  `--config`, exemple 8.9 dans 9/9 combinaisons, coupé sans token après 1 s (`admissionS: 1`),
  ensuite un token dans `tokens/` et un `audit/` valide.
- `idleTimeoutS = 0` signifie « jamais » ; les bibliothèques l’expriment différemment (TS 0,
  Go négatif, Rust `None`), `nodeFromConfig` le traduit.
- Fixes et absents de `node.json` : taille du magasin de tokens (10 000), débit du
  journal d’audit (100/s), intervalle d’interrogation des révocations (15 min).

Vérifié dans le code (phase 3b, étape 3b.1, 2026-12-21) :
- `admin.status`, `admin.peers` et `admin.log` dans les trois langages, avec `live`.
  `admin.log` lit les fichiers journaliers ; lecture et abonnement à `live` sans trou.
  Interopérabilité : chaque serveur avec `--config` propose les méthodes ; avec un token
  `right_prefix("admin.")`, les 9 combinaisons répondent de la même façon (état, connexion de
  l’appelant, 6 entrées dans le journal).

Vérifié dans le code (phase 3b, étape 3b.2, 2026-12-21) :
- API d’administration en écriture (11.1) dans les trois langages, ID 43–54 ; les modifications
  prennent effet immédiatement et figurent encore après le redémarrage dans `node.json`,
  `access.datalog` et `held/`. Protection contre la prise de contrôle dans l’authorizer
  (`adminRemote`, seulement `right($m)`). Interopérabilité avec `adminRemote: true` : avec
  `right_prefix("admin.")`, `admin.roots.ls` et `admin.config.set` donnent 403 ; avec un token qui
  les nomme avec `right("…")`, ils sont autorisés ; les 9 combinaisons et le redémarrage donnent
  les mêmes lignes.
- Go et Rust écrivent les clés de `node.json` par ordre alphabétique, TS conserve
  l’ordre (11.4 permet les deux).
- Sous charge (suite de tests complète, interopérabilité en parallèle), l’évaluation Datalog a
  dépassé à quelques reprises les 5 ms de temps d’horloge et a donné un faux 403 ; les tests fixent
  `datalogTimeMs` à 1000.

Vérifié dans le code (phase 3b, étape 3b.3, 2026-12-21) :
- Transport local (11.1) dans les trois langages avec le même handshake : named pipe
  Windows (Go via `golang.org/x/sys/windows`, Rust via `tokio::net::windows::named_pipe`
  sans paquet supplémentaire, TS via `node:net`), sinon socket Unix. Un nœud neuf sans
  roots : par le réseau, `admin.roots.add` et `admin.config.set` donnent 403 même avec un token
  du root propre, en local ils sont autorisés sans token ; le nouveau root s’applique
  immédiatement par le réseau. Un client qui attend un autre nœud échoue au handshake ; un
  second nœud sur la même adresse ne démarre pas. Interopérabilité : les 9 combinaisons
  ajoutent un root en local et le retirent, avec la même ligne.
- La pipe en Go est construite à la main (entrée/sortie avec chevauchement) ; une échéance
  redéfinie pendant une opération ne prend effet qu’à la suivante. Cela suffit, car les échéances
  ne sont fixées que pendant le handshake.
- En Rust, la connexion porte désormais un flux d’octets quelconque ; aucune différence
  mesurable.

Vérifié dans le code (phase 3b, étape 3b.4, 2026-12-21) :
- Validation contre les schémas (7.2) dans les trois langages avec les mêmes 60 vecteurs ; le
  nœud vérifie `args` après l’autorisation et envoie `ERROR 400` avec le chemin. Par le réseau,
  sans le droit, 403 même avec des arguments erronés ; en local 400. Descriptions des 15
  méthodes d’administration : 1940 octets, les mêmes octets dans tous les langages ; en
  interopérabilité, le hash de `$describe` est identique dans les 9 combinaisons.

Vérifié dans le code (phase 3b, étape 3b.5, 2026-12-21) :
- `alligator-admin node …` (TS) contre des nœuds neufs en JS, Go et Rust : root, identité
  de l’administrateur, token `right_prefix("admin.")` et nœuds uniquement avec la ligne de
  commande ; en local sans token, roots, groupes, configuration (avec violation du schéma), tokens
  et révocations ; par le réseau, la lecture est permise, `admin.roots.add` 403 (protection contre
  la prise de contrôle). Les sorties sont identiques dans les trois langages.
- Plus de 10 commandes locales par seconde faisaient échouer silencieusement le handshake, parce
  que les connexions locales comptaient ensemble comme une seule adresse ; d’où 9.2 et 11.1 dans
  la 0.35.

Vérifié dans le code (phase 3b, étape 3b.6, 2026-12-21) :
- `admin.privacy.export` et `.delete` (14.4) dans les trois langages : pair avec deux
  tokens et un appel interdit, demande d’accès, un token révoqué, effacement (2
  tokens, 1 révocation reste), ensuite 403 sur la même connexion ; effacement répétable.
  Revocation ID pris directement dans le protobuf, égaux à ceux des bibliothèques Biscuit.
- `alligator-admin node privacy export|delete` contre des nœuds en JS, Go et Rust avec
  des lignes identiques ; après l’effacement, l’administrateur présente de nouveau son token (ce
  n’est pas une révocation).

Vérifié dans le code (recette de la phase 3b, 2026-12-21, profil `classic`,
`admin/src/abnahme.test.ts`) :
- Root neuf et trois nœuds neufs (JS, Go, Rust) uniquement avec `alligator-admin` : émettre un
  token, `echo` autorisé, révocation envoyée à chaque nœud, ensuite `403`.
- Protection contre la prise de contrôle : par le réseau avec `right_prefix("admin.")`,
  `admin.roots.*` et `admin.config.set` donnent `403`, la lecture fonctionne.
- 19 appels des 17 méthodes `admin.*` sur le transport local avec les mêmes
  octets CBOR dans les trois langages (sans les champs de 11.1 « Réponses identiques »),
  y compris codes, messages et `$describe` ; chaque méthode avec des arguments invalides
  `400 args[0]: …`. Constaté : `admin.roots.remove` avec un ID de root invalide donnait 404 en JS
  au lieu de 400 (corrigé, 11.1).
- Interopérabilité complète dans les deux profils ensuite toujours au vert, inchangée (18/18).

Vérifié dans le code (phase 4b, étape 4b.6, 0.76, 2026-12-21), dans un environnement de test
Docker avec du vrai NAT (`node interop/docker-nat.ts` : un conteneur avec des espaces de noms
réseau, un réseau public avec le relais R en Go et les auxiliaires H1 en Rust et H2 en TS, deux
réseaux privés derrière `iptables` MASQUERADE, `miniupnpd` dans NAT2), plus en TS, Go et Rust un
test de plus chacun pour 8.10, et en Go et Rust une vérification de plus chacun pour
`node.nat.sync` :
- NAT indépendant du point de terminaison : A Go → B Rust et A Rust → B Go se connectent via R,
  puis directement (hole punching en 8 à 14 ms après le relais) ; `echo` passe en direct.
- NAT symétrique (`--random-fully`) : A Go → B Rust reste sur le relais après 3 tentatives,
  `echo` continue de passer par lui.
- A TS → B Go et A Go → B TS : via le relais ; TS ne fait pas de hole punching (`404`).
- Port mapping : B en Rust, Go et TS avec `"portMapping": true` derrière NAT2 obtient la
  redirection de `miniupnpd`, A appelle B directement à l’adresse publique, à l’arrêt la
  redirection a de nouveau disparu.
- Constaté et corrigé : B rejetait `node.nat.sync` (authorizer sur `NOTIFY`, 13.4) ; B derrière
  NAT ne connaissait pas son IP publique (13.4, D5) ; Go écoutait sur `0.0.0.0` avec les deux
  protocoles et perdait les candidats IPv4 (13.4) ; un nœud en mode fermé coupait après 10 s sa
  propre connexion au relais (8.10) ; `alligator run` ne supprimait pas la redirection sur
  Ctrl+C (13.2).

Vérifié dans le code (phase 4b, étape 4b.6b, 0.77, 2026-12-21), 3 tests de plus en TS et dans
l’environnement Docker de 4b.6 (11 scénarios au vert) :
- NAT indépendant du point de terminaison : A TS → B Go, A Go → B TS, A TS → B Rust et
  A TS → B TS se connectent via R, puis directement (hole punching en 39 à 93 ms après le relais,
  avec sonde) ; `echo` passe en direct. Go ↔ Rust inchangé, en direct.
- NAT symétrique : A TS → B Go reste sur le relais après 3 tentatives (15 s), `echo` continue
  de passer par lui.
- Loopback (Windows et Linux) : A et B en TS via un relais en TS, puis directement via les
  adresses d’écoute ; A est l’initiateur Noise, la connexion relayée se ferme en douceur.
  `node.nat.punch` sur TCP donne `403` ; règles pour les candidats et les cibles.
- Vérifié auparavant : le simultaneous open avec Node 24 fonctionne sous Linux si les SYN
  étrangers sont rejetés silencieusement ; pas en loopback ni sous Windows (RST immédiat ou
  `ECONNREFUSED`). Depuis le même port, plusieurs connexions simultanées sont possibles sous
  Linux, une seule sous Windows (`EADDRINUSE`) ; après la fermeture, le port est immédiatement
  réutilisable dans les deux cas.
- Constaté et corrigé : une connexion tardive de B vers le port d’écoute de A restait en suspens
  après la victoire jusqu’à l’échéance du handshake ; A ferme désormais ces connexions jusqu’à
  l’échéance (13.4).

Vérifié dans le code (phase 4b, étape 4b.6d, 0.78, 2026-12-21), en TS, Go et Rust un test de
plus chacun et 68 vecteurs de configuration (4 nouveaux) :
- `"nat": {"dialback": false, "punch": false}` : `node.nat.observed` fonctionne,
  `node.nat.dialback` et `node.nat.punch` donnent `404` ; le hole punching lui-même n’est pas
  prêt (TS).
- `"nat": false` retire désormais aussi `node.nat.punch`.
- Vecteurs : entrées isolées, entrée inconnue (`nat.<name>` `unknown`), type erroné
  (`nat.<name>` `type`), liste au lieu d’objet (`nat` `type`) ; la configuration vérifiée
  montre toujours `nat` comme un objet.
- Constaté (ouvert, 4b.7) : en Go, la connexion relayée ne se ferme après un hole punching réussi
  qu’à l’échéance de 5 s (fermeture en douceur selon 6.6), en TS immédiatement.
- Corrigé (2026-12-22) : Go ferme désormais la connexion relayée après un hole punching réussi
  immédiatement, comme TS et Rust, dès que plus rien n’est ouvert. Le retard allant jusqu’au
  plafond de 5 s venait du nœud relais (Go) : ses handlers attendaient, lors du nettoyage, une
  lecture qui ne se terminait qu’à la fermeture brutale. Le constat de 4b.6d est ainsi
  réglé.

Vérifié dans le code (phase 4b, étape 4b.6c, 0.79, 2026-12-21), en TS, Go et Rust un test de
plus chacun (auxiliaire par candidat) et des tests étendus pour les candidats ; environnement
Docker de 4b.6 avec IPv6 (PLANUNG J8), 21 scénarios au vert :
- IPv4 derrière un NAT symétrique, IPv6 derrière un pare-feu sans NAT (en entrée uniquement
  `ESTABLISHED,RELATED`) : A Go → B Rust, A Rust → B Go, A TS → B Go, A Go → B TS et
  A Rust → B TS se connectent via R (IPv4), puis directement en IPv6
  (`[2001:db8:2::10]:…`), hole punching en 9 à 242 ms ; `echo` passe en direct. Si le
  premier SYN de B arrive au pare-feu de A avant celui de A, celui-ci le rejette, et TCP
  le retransmet après 1 s : alors environ 1 s.
- Le pare-feu rejette tout ce qui entre en IPv6 : A Go → B Rust reste sur le relais après 3
  tentatives (15 s), `echo` continue de passer par lui.
- Joignabilité : B avec H1 et H2 en IPv6 et R en IPv4 annonce en Go, Rust et TS
  `private` (seul R voit le candidat IPv4, qui reste non vérifié, J5) ; avec le port 4100 ouvert
  à la main, B (Rust) annonce `public`, et A appelle B directement en IPv6 sans relais.
- Les 11 scénarios de 4b.6 et 4b.6b restent au vert ; R, H1 et H2 écoutent désormais sur
  les deux familles avec le même port.
- Constaté et corrigé : l’écoute sur `::` était dual-stack dans les trois langages (Go aussi
  sur `0.0.0.0` sans hole punching), une seconde entrée avec le même port échouait
  (J1) ; Rust ne connaissait pas d’adresse IPv6 propre pour `::` (J2) ; la joignabilité
  interrogeait les auxiliaires en IPv4 sur des candidats IPv6 (`403`) et restait `unknown` (J5) ;
  candidats avec des ports de l’autre famille (J6). Dans l’environnement de test, chaque
  `nattest init` déposait un token de plus dans `held/` ; après 9 exécutions dans le conteneur de
  débogage, il ne tenait plus dans les 8 places du HELLO et chaque handshake échouait ; `init`
  vide désormais `held/`.
- Constaté (ouvert, protocole) : un appelant qui n’envoie rien pendant 10 s après le handshake est
  déconnecté par un acceptant en mode fermé, même si son HELLO
  nomme des tokens valides : l’acceptant ne peut aller chercher `$token` qu’après le premier
  message de transport de l’appelant (B7) et coupe après l’échéance (8.10). Dans
  l’environnement de test, cela a touché B (Go) chez H2 (TS) au premier contact, environ une
  exécution sur deux, selon que la réservation au relais avait ou non déclenché par hasard un
  message auparavant. Les pilotes appellent désormais `$manifest` après `connect`, comme une
  application qui utilise la connexion. Proposition : l’appelant envoie un message vide (PAD)
  directement après le handshake si son HELLO nomme des token refs.

Vérifié dans le code (phase 4b, étape 4b.7, 0.80, 2026-12-22), recette de la phase 4b : mesure
dans l’environnement Docker de 4b.6 (PLANUNG AM1–AM6), les 21 scénarios au vert, mesuré après le
correctif Go pour la fermeture de la connexion relayée (R est en Go). Compté chez A, l’appelant,
dans l’espace de noms de A : octets sur le fil avec en-têtes IP et TCP, les deux directions
ensemble. A et B détiennent déjà leur réservation chez R ; profil `classic` ; une exécution par
scénario. « Jusqu’au relais » : appel via le relais et un `echo` ; « jusqu’au direct » : hole
punching et un `echo`, en direct ou (en cas d’échec) via le relais.

| Scénario | jusqu’au relais ms | via R | jusqu’au direct ms | via R | vers B | reste | direct |
|---|---|---|---|---|---|---|---|
| eim: A Go → B Rust | 33 | 4324 | 17 | 1688 | 2342 | 148 | oui |
| eim: A Rust → B Go | 145 | 4084 | 12 | 1554 | 2156 | 148 | oui |
| sym: A Go → B Rust | 17 | 3762 | 15013 | 3598 | 900 | 500 | non |
| eim: A TS → B Go | 30 | 3624 | 40 | 3164 | 2156 | 148 | oui |
| eim: A Go → B TS | 68 | 3592 | 55 | 1554 | 1970 | 296 | oui |
| eim: A TS → B Rust | 51 | 3946 | 51 | 3216 | 1970 | 148 | oui |
| eim: A TS → B TS | 65 | 3486 | 93 | 3164 | 1970 | 296 | oui |
| sym: A TS → B Go | 32 | 3454 | 15090 | 9234 | 900 | 1252 | non |
| ip6 fw: A Go → B Rust | 66 | 4566 | 36 | 1606 | 2536 | 292 | oui |
| ip6 fw: A Rust → B Go | 28 | 3876 | 10 | 1554 | 2536 | 292 | oui |
| ip6 fw: A TS → B Go | 38 | 3820 | 234 | 3232 | 2534 | 292 | oui |
| ip6 fw: A Go → B TS | 29 | 3592 | 69 | 1570 | 2616 | 440 | oui |
| ip6 fw: A Rust → B TS | 62 | 4028 | 57 | 1570 | 2616 | 440 | oui |
| ip6 rejette tout : A Go → B Rust | 34 | 3928 | 15017 | 3464 | 2100 | 916 | non |

- Jusqu’à la connexion via le relais : 17 à 145 ms et 3,5 à 4,6 Ko, le tout via R
  (`node.relay.connect`, handshake Noise avec B à travers le relais, un `echo`).
- Jusqu’à la connexion directe : hole punching en 10 à 93 ms, une fois 234 ms (A en TS en
  IPv6). Via R, 1,6 à 1,7 Ko (`node.nat.punch`, `node.nat.sync`, fermeture de la
  connexion relayée), avec A en TS 3,2 Ko, parce que TS demande d’abord à R, par une connexion de
  sonde, l’adresse de son port X (X1). Directement vers B, 2,0 à 2,6 Ko (handshake, `echo`,
  fermeture). Reste de 148 à 440 B vers d’autres adresses, probablement des tentatives vers
  d’autres candidats de B non joignables (non vérifié un par un).
- Au total, de l’appel à la connexion directe : 38 à 272 ms et 7,4 à 9,9 Ko.
- Si le hole punching échoue (NAT symétrique, le pare-feu IPv6 rejette tout) : après 3
  tentatives, 15,0 à 15,1 s ; via R 3,5 à 3,6 Ko, avec A en TS 9,2 Ko (une nouvelle sonde de X
  à chaque tentative) ; 0,9 à 2,1 Ko de SYN vers B qui n’arrivent pas ; reste 0,5 à 1,3 Ko.
- Les valeurs varient d’une exécution à l’autre de quelques dizaines de ms : un essai avant le
  correctif Go donnait 23 à 74 ms jusqu’au relais et des octets à environ 10 % près de ceux de
  ce tableau.

Vérifié dans le code (phase 4c, étape 4c.6b, 0.94, 2026-12-22), en TS, Go et Rust, chacun avec
ses propres tests (`invite-devices.test.ts`, `invite_devices_test.go`,
`rust/tests/invite_devices.rs`) et en croisé, par profil avec trois nœuds H, L et B :
- H invite L avec `device` : chacun a le root de l’autre avec la portée `visitors` dans
  `roots` et l’autre appareil dans `invites/devices` ; `admin.invites.devices` l’affiche.
- H invite B (`mutual`, 1 h) : `anywhere` est activé sans être indiqué, B reçoit `devices`
  avec L et l’écrit dans `.from` ; B appelle aussi L avec le token de H.
- C utilise l’invitation chez H et L ; la révocation sur L prend aussi effet immédiatement sur H.
  Messages de pairs qui ne sont pas des appareils personnels : `403` `not an own device`.
- H arrêté : B renouvelle chez L et reçoit un token du root de L avec `devices` = H, qui est
  valable chez L ; L a pour cela son propre enregistrement.
- Une révocation sur L pendant que H est arrêté attend (`waiting` 1) et part au contact
  suivant.
- « H perdu » sur L : `revoked` 1, `waiting` 0 (B averti immédiatement), `roots` vide,
  H marqué comme perdu ; B révoque son contre-token pour H et inscrit H dans `.from` comme
  `lost`. Une seconde fois, `400` `device already lost`, un non-appareil `404`
  `unknown device`. H, avec sa propre identité et ses propres tokens, ne peut plus déclarer L
  comme perdu ni signaler quoi que ce soit à B.
- Interopérabilité (`interop/devices.ts`) : trois vrais nœuds dans les rotations
  (H, L, B) = (ts, go, rust), (go, rust, ts), (rust, ts, go) dans les deux profils,
  48 vérifications.
- Constat (PLANUNG IG5) : L ne connaît pas le `valid-s` de H et calcule avec 90 jours. Constat
  (IG9) : en mode fermé, un contact n’admettrait pas l’autre appareil sans token ; les
  appareils personnels et les nœuds invitants sont donc admis (sans droits). Constat (IG13) :
  L ne connaît que ses propres contacts.

Vérifié dans le code (phase 4c, étape 4c.6, 0.86, 2026-12-22), en TS, Go et Rust, chacun avec
ses propres tests (`invite-renew.test.ts`, `invite_renew_test.go`, `rust/tests/invite_renew.rs`)
et en croisé :
- Dans les deux profils avec `valid-s` 1 h : à l’état frais, `node.invite.renew` donne `403`
  `not due`, aussi avec `token-ref` ; un argument erroné `400` `[? token-ref]` ; B ne renouvelle
  pas encore.
- Avec l’utilisation chez A dans le dernier tiers (15 minutes sur 60 restantes) et l’horloge de B
  avancée de 45 minutes, B renouvelle de lui-même par la connexion ouverte : l’ancien token a
  disparu de `held/` avec `.root` et `.from`, le nouveau a le groupe `visitors` et une durée
  d’un peu plus d’une heure, l’enregistrement chez A a deux tokens. Juste après, pas de seconde
  tentative. Sur une nouvelle connexion avec le nouveau token, echo fonctionne.
- Un token étranger (autre root, admis chez A) : `403` `no redemption`.
- `admin.invites.revoke` donne 2 entrées (ancien et nouveau token), ensuite `403` `no
  redemption`.
- Interopérabilité (`interop/invite.ts`), les 9 paires dans les deux profils, 180 vérifications :
  en plus, trop tôt `403` `not due` ; avec l’enregistrement de A dans le dernier tiers, un nouveau
  token du même ID de root, deux tokens dans l’enregistrement, echo avec le nouveau token.
- Constat (PLANUNG IR2) : B peut détenir plusieurs tokens de A ; d’où `[? token-ref]`.
  Constat (IR7) : `Code()` de biscuit-go omet le premier bloc ; Go lit l’échéance dans
  `String()`. Constat (IR9) : dans le profil `pq`, chaque nouveau client sans la clé
  statique a besoin de jusqu’à trois handshakes (4.1) ; le test d’interopérabilité dépassait
  ainsi 10 handshakes par seconde (9.2) et fixe `handshakeRate` à 100 chez A.

Vérifié dans le code (phase 4c, étape 4c.5, 0.85, 2026-12-22), en TS, Go et Rust, chacun avec
ses propres tests (`invite-confirm.test.ts`, `invite_confirm_test.go`,
`rust/tests/invite_redeem.rs`) et en croisé :
- Hook de la bibliothèque : il voit B avec le même nombre de comparaison que celui que B a dans
  le résultat (et que donne `inviteSas(code, A, B)`) ; après le oui, B appelle aussitôt le groupe.
  B de nouveau : pas de seconde question. Non donne à B `403` `invite`, l’utilisation reste.
- API d’administration avec un court temps d’attente (0,4 s et 1,5 s) : sans réponse, `403` et
  dans l’audit exactement `declined <id>` ; `admin.invites.pending` montre l’utilisation en
  attente avec le pair et le nombre, `.confirm` avec un peer ID étranger donne `404`
  `no waiting redemption`, avec un ID cassé `400`, avec le bon, il la laisse passer ; ensuite
  `pending` est vide.
- Contre-invitation dans les deux profils : B a un enregistrement avec le bit `mutual` et une
  utilisation pour A, A a le token dans `held/` avec `.root` et appelle avec lui echo chez B
  sur sa propre connexion (une autre méthode `403`) ; une nouvelle acceptation utilise le même
  enregistrement ; sans le bit `back: false` ; `back-groups` hors de `invite.groups` `400`
  `back-groups[0]: scope` ; si l’utilisation échoue (invitation épuisée), le nouveau
  contre-token est révoqué et son enregistrement supprimé.
- `back` chez A : mauvais détenteur `400` `back rejected: holder`, mauvais ID de root
  `back rejected: root`, mauvaise forme `back must be [root-id, token-result]`, le tout sans
  utilisation ; correct, `ok` et dans `held/`.
- `vectors/schema.json` : `admin.invites.pending`, `.confirm` et `.accept` avec `sas` et
  `back` (désormais 25 descriptions).
- Interopérabilité (`interop/invite.ts`), les 9 paires dans les deux profils, 162 vérifications :
  en plus, `back-groups` sans le bit ignoré, `confirm` avec `mutual` via `pending` et `confirm`
  avec le même nombre chez A et B, A appelle avec le contre-token `node.load.get` chez B
  (`admin.status` `403`), le refus donne à B `403` `invite`, `back` avec un mauvais détenteur
  `400`.
- Constat (PLANUNG IC1) : un token ne porte pas sa clé de root ; `back` a besoin de l’ID
  de root. Constat (IC8) : chaque acceptation laisse une connexion ouverte ; des acceptations
  répétées peuvent occuper les 4 connexions par pair (9.2). Constat (IC9) : un root avec portée
  n’accorde jamais `admin.*` (8.5), même pas avec le contre-token.

Vérifié dans le code (phase 4c, étape 4c.4, 0.84, 2026-12-22), en TS, Go et Rust, chacun avec ses
propres tests (`invite-redeem.test.ts`, `invite_redeem_test.go`,
`rust/tests/invite_redeem.rs`) et de manière croisée :
- Dans les deux profils : B accepte et appelle aussitôt, sur la connexion de l’utilisation de
  l’invitation, la méthode du groupe (admis sans `$present`), une autre renvoie `403` ; `held/`
  contient le token et `.root` avec l’identifiant du root ; l’enregistrement n’a plus
  d’utilisation restante et compte une utilisation effectuée. B de nouveau : le même token, pas de
  seconde utilisation. Dans le profil `pq`, le premier contact réussit sans `static-ek` dans
  l’invitation.
- C avec le code épuisé, un code aléatoire, un code expiré et un code supprimé : à chaque fois
  `403` `invite`. Après ces 5 tentatives échouées, même un code valide provenant de la même IP
  renvoie `429`. Des arguments erronés (15 octets, aucun, 40 octets) renvoient `400`.
- Quatre utilisations simultanées d’une invitation avec `uses: 1` : exactement une réussit, trois
  reçoivent `403`.
- Échéance suspendue : avec `admissionS` = 1 et une utilisation de l’invitation qui dure 1,5 s, la
  connexion reste ouverte et est ensuite admise. Les payloads HELLO des deux côtés ne contiennent
  pas le code. Le journal d’audit contient exactement `invite` avec `ok <id>`.
- `admin.privacy.export` montre l’utilisation ; `admin.invites.revoke` renvoie 1 entrée, la
  connexion ouverte reçoit ensuite `403`, l’enregistrement soldé est supprimé, une seconde
  révocation renvoie `404`. `admin.privacy.delete` d’un autre pair supprime son utilisation et
  signale `deleted.invites` = 1 et `retained.revocations` = 1.
- Sans `invite` et par le transport local, `$invite` renvoie `404`.
- `admin.tokens.put` avec identifiant de root dans le profil `pq` : sans identifiant de root
  `token rejected: root`, holder étranger `token rejected: holder`, identifiant de root
  corrompu `not a valid root ID` ; valide avec `.root`, que `.remove` supprime également.
- `vectors/manifest.json` : 6 valides (identifiants 2^20 − 1 et 2^21 au lieu de 2^20 jusqu’ici),
  21 non valides (nouveaux : 2^20 et 2^21 − 1), `invalid_encode` avec les identifiants 7 et 2^20 ;
  les trois les rejettent de la même façon. `vectors/schema.json` : `admin.tokens.put` avec
  `root-id`, `admin.invites.revoke` et `.accept` (désormais 23 descriptions).
- Interopérabilité (`interop/invite.ts`) : A comme pair dans chaque langage, B comme nœud en
  cours d’exécution dans chaque langage (TS, Go, `alligator run`), les 9 paires dans les deux
  profils, 90 vérifications : B accepte via `admin.invites.accept`, avec le seed de B et le token
  de `held/`, echo est autorisé et une autre méthode renvoie `403`, une nouvelle acceptation
  donne la même référence, un autre pair avec le code reçoit `403` `invite`.
- Constat : Rust laissait l’échéance de l’admission continuer à courir après l’utilisation de
  l’invitation, avant d’admettre B ; avec une échéance presque expirée, le nœud aurait pu fermer
  entre-temps. Désormais, comme en TS et en Go, on admet d’abord, puis on la laisse reprendre
  (8.10).
- Constat (PLANUNG IE13) : le cas de manifeste « grands identifiants » (große IDs), jusqu’ici
  valide, utilisait 2^20.

Vérifié dans le code (phase 4c, étape 4c.3, 0.83, 2026-12-22), en TS, Go et Rust contre les
mêmes vecteurs :
- `vectors/invite.json` contient `records` (2 enregistrements, dont un avec tous les champs et
  deux utilisations) et `invalid_records` (13 : mauvaise longueur, `code-hash` de 31 octets,
  aucun groupe ou 5 groupes, noms de groupe non valides, nombre négatif, mauvais types,
  utilisation avec 4 éléments ou identifiant de pair non valide, token avec 3 éléments, non
  déterministe).
- `vectors/config.json` compte 7 cas de plus (désormais 81) : `invite` avec et sans `confirm`,
  `null`, toutes les erreurs dans un seul objet, sans `groups`, 17 groupes, pas un objet.
- `vectors/schema.json` : descriptions de `admin.invites.ls`, `.create`, `.remove` et `.root`
  (désormais 21) ; `vectors/audit.json` : une entrée `invite`.
- Token du root d’invitation dans les deux profils : précontrôle, holder, groupes,
  expiration et `node`-check dans le texte du bloc d’autorité, sans `node` avec `anywhere`, sceau
  dans le profil `pq` ; holder non valide, aucun groupe, nom non valide et échéance trop longue
  sont refusés. Entrée de révocation du root d’invitation valide selon 8.8 (dans le profil
  `pq` avec les deux signatures).
- API d’administration dans les trois langages par le réseau : `admin.invites.root`, `root.seed`
  avec 64 caractères hexadécimaux, root d’invitation absent de `admin.roots.ls` ; dix entrées
  non valides de `.create` renvoient `400` ; l’invitation a un identifiant de pair, des flags,
  une adresse et un `id` correspondant, l’enregistrement contient le `code-hash`, mais pas le
  code ; `device` positionne `mutual` et `net` ; `.ls` sans code ; après le redémarrage, les
  mêmes invitations et le même root ; `.remove` avec `404` et `400` ; un token du root
  d’invitation autorise le groupe compris dans la portée, pas celui qui est en dehors, et rien
  avec un `node` étranger ; après `admin.revocations.put` avec sa révocation, `403`. Sans
  `invite` : `.create` et `.root` `400`, `.ls` vide, aucun dossier `invites/`.

Vérifié dans le code (phase 4c, étape 4c.2, 0.82, 2026-12-22), en TS, Go et Rust contre les
mêmes vecteurs :
- `vectors/authorizer.json` compte 2 séquences de plus (désormais 11 avec 102 étapes), avec une
  root de portée `["chat"]` et les mêmes tokens à un root sans portée : groupe dans la
  portée autorisé (`group_right` et `group_prefix`), groupe en dehors `403`, `right` et
  `right_prefix("")` d’un root avec portée n’autorisent rien, un groupe de la portée que
  `access.datalog` associe à `admin.status` reste `403`, de même `admin.roots.add` ;
  `check if node(…)` avec un identifiant de pair étranger `403`. Sans portée, les mêmes tokens
  autorisent tout sauf le `node` étranger.
- `vectors/config.json` compte 6 cas de plus (désormais 74) : roots avec portée, 16 groupes,
  17 groupes, toutes les erreurs dans un seul objet, doublon et `classic` dans le profil `pq` avec
  portée, `roots` n’est pas un tableau.
- `vectors/schema.json` : nouvelles descriptions de `admin.roots.ls` et `.add`.
- API d’administration dans les trois langages par le réseau : `admin.roots.add` avec `groups`
  (vide, en double, non valide `400`), sans `groups` la portée reste, `admin.roots.ls` avec
  objet, une nouvelle portée prend effet immédiatement, elle s’applique encore après le
  redémarrage, après `.remove` le token n’est plus valable. `alligator node roots add … --group g`
  et `ls` dans le test de la commande.

Vérifié dans le code (phase 4c, étape 4c.1, 0.81, 2026-12-22), en TS, Go et Rust contre
`vectors/invite.json` (issu de Go) : 8 invitations valides (les deux profils, identifiant de pair
seul, IPv4, relay, appareil personnel avec `net`, bits de flags inconnus) sont produites et lues à
l’octet près, avec `code-hash` et `id` ; 2 invitations lisibles mais trop longues (16 adresses,
`net` de 200 octets) sont refusées à la production ; 3 cas pour le choix des adresses ; 7 alias
(majuscules et minuscules, espaces à l’extérieur, liens avec `alligator://`, un schéma propre et
`https://…#`) ; 34 non valides (entre autres espaces à l’intérieur, `static-ek`, code de 15 et de
17 octets, non déterministe, ticket `alg1`, plus de 1 Ko, `net` vide et de 257 octets, échéance et
flags 2^53, lien `https` avec l’invitation dans le chemin ou dans la requête) ; 4 nombres de
comparaison. En Rust, chaque invitation produite, écrite en majuscules, tient dans un code QR de
version 10 (correction d’erreurs M) ; la plus longue (`pq` avec relay) compte 291 caractères.

Vérifié dans le code (phase 4b, étape 4b.5, 0.75, 2026-12-21), en Go et Rust 2 tests de plus
chacun, en TS une vérification :
- A et B ne se connaissent que par un relay ; après `HolePunch`/`node_hole_punch`, A dispose d’une
  connexion TCP directe vers B (identifiant de pair correct, `echo` fonctionne), qui survit à celle
  passant par le relay.
- `node.nat.punch` par TCP renvoie `403` ; candidats en loopback uniquement en cas d’écoute sur
  le loopback ; le multicast, le link-local et le port 0 sont écartés ; `dns`, une liste vide et
  9 entrées sont erronés. En TS, `node.nat.punch` renvoie `404`.
- Constaté : sous Windows, un socket ne peut partager le port d’un listener que si le listener a
  lui aussi `SO_REUSEADDR` (sinon `WSAEACCES`) ; c’est pourquoi le nœud le positionne aussi à cet
  endroit avec `"nat"`.

Vérifié dans le code (phase 4b, étape 4b.4, 0.74, 2026-12-21), en TS, Go et Rust 2 tests de plus
chacun :
- Un nœud avec `"relay": {"use": [...]}` et un token dans `held/` maintient une réservation ; un
  appelant ne compose que l’adresse relay (avec son propre token pour le relay) et appelle
  `echo` ; `admin.status` montre le relay comme réservé et son adresse dans le record ;
  `admin.peers` montre la connexion acceptée avec l’adresse `relay` et sa propre connexion vers le
  relay comme `out`.
- Décomposition des adresses relay ; non composables sans `tcp`.
- `relay.use` dans les vecteurs de `config.json` (valide, en double, mauvaise forme, trop
  nombreux, pas une liste). Constaté : en JS, `saveHeld` ne créait pas le dossier `held/` (Rust et
  Go le faisaient) ; harmonisé.

Vérifié dans le code (phase 4b, étape 4b.3, 0.73, 2026-12-21), en TS, Go et Rust 2 tests
chacun :
- Une cible sans adresse propre maintient une réservation auprès du relay ; un appelant établit,
  via `node.relay.connect`, une connexion interne avec son propre handshake et appelle `echo`
  avec 40 Ko (plusieurs items) ; la connexion interne n’a pas d’IP ; la fermeture en douceur
  passe par le relay.
- Sans réservation `503`, vers soi-même `400`, conn-id étranger `404`, sans le droit `403` ; une
  seconde réservation met fin normalement à la première ; sans `"serve": true` `404`.
- `relay` dans les vecteurs de `config.json` (activé, mauvais type, clé inconnue).

Vérifié dans le code (phase 4b, étape 4b.2, 0.72, 2026-12-21), en TS, Go et Rust 3 tests de plus
chacun :
- Trois assistants vérifient deux candidats : l’un (l’identité propre y est en écoute) est
  joignable, l’autre (port libre) non → `public` ; seulement un port libre → `private` ; la même
  adresse une nouvelle fois aussitôt → `429` chez tous, donc `unknown` ; seulement 2
  assistants → `unknown` sans vérification. Un même identifiant de pair compte pour un seul
  assistant (Go, TS).
- Le loopback n’est pas un candidat ; candidats et nouveau record après E2 et E4 avec des
  adresses fixes ; `admin.status` montre `reach` et `addresses`.

Vérifié dans le code (phase 4b, étape 4b.1, 0.71, 2026-12-21), en TS, Go et Rust 3 tests
chacun :
- Un pair admis sans droit sur aucune méthode d’application appelle `node.nat.observed` et
  obtient `/ip4/127.0.0.1/tcp/<Port>` ; avec un argument `400`.
- `node.nat.dialback` : sans argument et avec `/dns/…` `400`, avec une IP étrangère `403` ; vers
  un nœud ayant l’identité de l’appelant `true`, aussitôt après `429` ; un autre appelant vers la
  même adresse (une autre identité y est en écoute) `false`.
- `"nat": false` supprime les deux méthodes (`404`) ; IPv4 dans IPv6 devient `ip4`.
- `nat` dans les vecteurs de `config.json` (activé, désactivé, mauvais type).

Vérifié dans le code (vivacité, 0.70, 2026-12-21), en TS, Go et Rust 8 tests chacun :
- `$ping` répond `null`, avec des arguments `400`.
- Le pair disparaît alors qu’un appel est ouvert (proxy TCP qui avale tout sans fermer) :
  l’appel se termine après `pingAfter + pingTimeout` avec `502`, la connexion est fermée. Sans
  ping, le même appel reste bloqué (contre-épreuve en Rust).
- Pair vivant avec un appel inactif pendant 600 ms : les pings partent, reçoivent une réponse, la
  connexion reste. Connexion au repos : aucun message.
- Le handler reste bloqué : `504` après la durée maximale, handler annulé, place de nouveau
  libre ; le `timeoutS` de `$describe` prime sur la valeur par défaut.
- Le lecteur n’accorde pas de crédits : un flux sans `timeoutS` supporte une pause de 1,5 s avec
  une valeur par défaut courte ; avec `timeoutS: 1`, il se termine avec `504`.
- Keepalive activé (Rust le relit sur le socket) ; `limits.handlerTimeoutS` dans les vecteurs de
  `config.json`.

Vérifié dans le code (fermeture en douceur, 0.69, 2026-12-21) :
- En TS, Go et Rust : un `NOTIFY` envoyé juste avant la fermeture en douceur arrive, par TCP et
  par le transport local (named pipe) ; avec une fermeture brutale, le même test échoue. Par le
  pipe, la fermeture dure moins d’une seconde (pas jusqu’à l’échéance).
- `alligator node call` avec notify sans le détour par `$describe`.

Vérifié dans le code (flux dans `node call`, 0.68, 2026-12-21) :
- `alligator node call` contre deux nœuds en cours d’exécution (moteur Node avec un module de
  tous les types) : source sous forme de lignes et d’octets vers un fichier, sink depuis l’entrée
  standard et depuis un fichier par morceaux, duplex avec réponses et résultat, notify arrive ;
  mauvaises combinaisons de `--in`/`--out`, fichier manquant ; la même chose avec répartition au
  moyen de `--balance`.

Vérifié dans le code (portée par root, 0.96, 2026-12-22) :
- Configuration : `vectors/config.json` avec 85 cas (11 nouveaux pour `roots` avec portée : texte,
  objet sans `scope`, les deux listes, seulement `groups`, listes vides, `""` comme préfixe avec
  avertissement, identifiant en double dans les deux formes, clé inconnue, mauvais nom,
  33 préfixes, pas un objet), forme validée identique en TS, Go et Rust.
- Authorizer : vecteurs de `js/examples/authorizer-vectors.ts --scopes` : méthode dans la portée
  et en dehors, `right_prefix("")` seulement dans la portée, groupe dans la portée et en dehors,
  fact propre dans le token sans effet, listes vides admises mais `403`, `admin.roots.add`
  interdit malgré `right(…)`, `adminRemote` et préfixe, le retrait de la portée prend effet
  immédiatement ; mêmes résultats dans les trois langages.
- API d’administration en TS, Go et Rust par le réseau : ajouter un root avec portée,
  `admin.roots.info`, appel en dehors `403`, un root avec portée n’atteint pas
  `admin.roots.scope`, retirer la portée, `add` sur un root existant ne change rien, `404`,
  `400` (mauvais nom, clé inconnue), `node.json` écrit selon BR1 et effectif après redémarrage.
- Commande : `node roots ls/add/scope` et `node check` (avertissement pour `""`, l’indication ne
  compte que les roots sans portée) contre un vrai nœud (`cli/tests/cli.rs`). Application :
  partie Rust contre un vrai nœud (`roots.info`, `roots.scope`), tests d’interface pour la
  colonne, l’édition et l’indication ; l’application en cours d’exécution n’a pas été vérifiée à
  la main.
- Interopérabilité : serveurs en TS, Go et Rust avec un root partenaire avec portée comme
  seul root, exemple de 8.9 depuis chaque client : avec tous les préfixes et le groupe,
  autorisé, sans `echo`, `echo` échoue, sans le groupe, `contacts.put` échoue, de façon identique
  dans les neuf paires (`interop/run.ts`) ; appel réparti `zone:ch` dans les trois langages : une
  root étranger de portée `zone:us` n’atteste pas `zone:ch`, avec `zone:ch` il le fait
  (`interop/balance.ts`).
- Unifié avec les roots avec portée de 4c.2 (PLANUNG ZB1, 2026-12-22) :
  `vectors/config.json` avec 122 configurations (la forme `{"id", "groups"}` est une erreur),
  `vectors/authorizer.json` avec les séquences de `--groups`, `--scopes` et `--extend-scope` (un
  token avec `allowed_group($g) <- group($g)` n’atteint ni `status` ni `admin.status`) ; API
  d’administration « roots avec seulement des droits de groupe » en TS, Go et Rust
  (`{"prefixes": [], "groups": G}` : les droits de groupe s’appliquent, pas les droits directs ni
  `admin.*`, `admin.roots.add` sans portée la laisse en place) ; root d’invitation et appareils
  personnels avec cette portée (tests des appareils dans les trois langages,
  `interop/invite.ts`, `interop/devices.ts`).

Vérifié dans le code (phase 4e, étape 4e.6 groupes et zones, 0.95, 2026-12-22) :
- Sélection : `vectors/balance.json` avec 24 cas de sélection et 35 cas de lecture pour `groups`
  (forme simple et forme ET, valeur par défaut, motif `groups`), identiques en TS, Go et Rust.
- Preuve : `tokenGroups` et `peerGroups` avec cache, vecteurs de
  `js/examples/authorizer-vectors.ts --groups` (expiré, restreint, seulement dans le bloc
  d’atténuation, root étranger, `trustGroupsFrom`, révocation).
- Contre de vrais nœuds dans les trois langages : `must` `zone:ch` ne choisit que des
  fournisseurs disposant d’un token adéquat d’un root propre, même après `429` ou une pause ;
  valeur par défaut incontournable ; `$describe` sans token, root étranger ou auto-signé,
  connexion sans `access` → non choisi ; token effectif sur une connexion ouverte après
  `admin.tokens.put`, `admin.status.groups` ; vecteurs de configuration pour `trustGroupsFrom`.
- Commande : `--group`, `--root`, `--trust-groups-from`, colonne `groups`, indications
  (`cli/tests/cli.rs`) ; interopérabilité `interop/balance.ts` « Zones (4e.6) » : les appelants
  en TS, Go et Rust ne reçoivent de réponses que des fournisseurs `zone:ch`.
- Application : partie Rust contre deux vrais nœuds (candidats avec zones, un appel réparti avec
  `zone:ch` n’atteint que celui qui convient, sans root `503`), tests d’interface pour les
  champs et l’affichage. L’interface de l’application en cours d’exécution n’a pas été vérifiée à
  la main.
- Constats : un répondeur ne présentait pas ses tokens dans le HELLO_R (désormais 8.7) ; le
  premier appel réparti arrivait avant les tokens de l’autre côté (le répartiteur les attend
  désormais).

Vérifié dans le code (phase 4e, étape 4e.5 application, 0.67, 2026-12-21) :
- Partie Rust de l’application contre deux nœuds avec `"load": true` : classement avec charge et
  handle, un besoin qu’aucun ne satisfait (les deux `must`), JSON erroné, tour à tour avec le
  nœud qui répond, `503` sans fournisseur adéquat. `onChoose` dans les tests des trois
  bibliothèques.
- Interface : taux de charge, niveaux, goulot d’étranglement et besoin testés comme fonctions
  pures ; dans la vraie application, deux nœuds connectés, candidats avec barres, appel réparti,
  nœud écarté selon le besoin, taux de charge sur les cartes des nœuds.

Vérifié dans le code (phase 4e, étape 4e.4 commande et interopérabilité, 0.66, 2026-12-21) :
- `interop/balance.ts` (aussi à la fin de `interop/run.ts`) : un appelant en TS, en Go et en Rust
  répartit chacun 9 appels à tour de rôle entre des fournisseurs dans les trois langages (avec
  `node.load.watch`), un qui répond `429` et un sans adresse joignable. Les trois affichent la
  même ligne : 9 réponses de ts, go et rust, le fournisseur surchargé `avoid`, le fournisseur
  défaillant `paused`.
- `alligator node call --balance` contre deux nœuds en cours d’exécution (moteur Node avec
  module) : alternance à tour de rôle, avec `--mode key` toujours le même nœud, `--candidates`
  avec la charge (`open/64`), un `--mode` erroné avec un message, un nœud arrêté est signalé et
  écarté.

Vérifié dans le code (phase 4e, étape 4e.3 appels répartis, 0.65, 2026-12-21) :
- `balancedCall`, `balancedSource`, `balancedSink`, `balancedDuplex` et `balancedNotify` en TS,
  Go et Rust contre de vrais nœuds : à tour de rôle, chaque fournisseur est atteint ; la charge
  vient de `node.load.watch` (avec `hw`), un nœud sans `"load": true` reste sans charge ; un
  `must` impossible à satisfaire et une méthode inconnue renvoient `503` ; la même clé aboutit au
  même fournisseur. `429` se poursuit chez l’autre fournisseur, le premier est évité pendant 5 s ;
  `500` n’est pas répété sans `idempotent`, après 3 erreurs le fournisseur est mis en pause, avec
  `idempotent` l’appel se poursuit ailleurs. `only` avec une liste ne choisit que ceux-ci et
  n’établit la connexion qu’une fois. Un flux qui se termine par `429` avant le premier item se
  poursuit chez l’autre fournisseur.

Vérifié dans le code (phase 4e, étape 4e.2 rapports de charge, 0.64, 2026-12-21) :
- `node.load.get` et `node.load.watch` en TS, Go et Rust avec `alligator run` ou `runNode`,
  uniquement avec `"load": true` : `max` issu de `limits.inboundCalls`, `hw` issu de
  `node.json`, `net` par paliers de 10 % de `hw.net.up`, pas de valeurs GPU ; des droits pour
  `admin.*` seuls renvoient `403`, un droit propre pour `node.load.get` suffit pour cela, mais pas
  pour `node.load.watch` ; un second `node.load.watch` sur la même connexion `429` ; sans `load`
  `404`. La mesure de la bande passante avec une horloge fixée (700 Ko/s libres après 300 Ko en
  1 s pour 1000 Ko/s) et la règle « sensiblement » sont identiques dans les trois langages. CPU et
  RAM mesurés sous Windows et Linux, omis sinon. Les méthodes propres commençant par `admin.` ou
  `node.` sont refusées au démarrage.
- `node.json` avec `load` et `hw` : 8 nouveaux cas dans `vectors/config.json` ; `load` sans `ram`
  ni `net` dans `vectors/balance.json`.

Vérifié dans le code (phase 4e, étape 4e.1 sélection, 0.63, 2026-12-21) :
- Sélection sous forme de fonctions pures en TS, Go et Rust (`balance.ts`, `balance.go`,
  `balance.rs`), identique selon `vectors/balance.json` : 15 cas de sélection (filtrage selon
  `must`, niveaux, `cost`, tirage avec des nombres aléatoires fixés, choix fixe par clé, à tour
  de rôle, GPU sans équipement, rapport périmé, durée mesurée, clés de versions ultérieures),
  19 cas de lecture (`load` sans `cpu`, points qui ne sont pas une puissance de deux multipliée
  par 25, forme de 0.8, champs inconnus), 5 séquences de défaillances (pause, appel d’essai,
  `429`), 36 réponses sur la répétition et la moyenne glissante.

Vérifié dans le code (étape 5.7, addendum 0.62, 2026-12-21) :
- `union` et `media` identiques en TS, Go et Rust ; `vectors/schema.json` avec 6 nouveaux cas et
  10 nouveaux schémas (une forme convient, aucune forme ne convient, union dans un tuple, union
  avec `enum`, `media` sur `bytes`, sur `str`, mauvais type de média, liste vide, union sans
  formes).
- Application : formulaires construits récursivement à partir du schéma (entrées, champs
  facultatifs, forme d’une union, octets tirés de fichiers uniquement aux formats de `media`,
  vérification des premiers octets, aussi pour les fichiers en flux via `file_head` dans la partie
  Rust) ; données secrètes masquées, réglage « Masquer les identifiants » (IDs verdecken).
  Démonstration avec un nœud en TS et des méthodes d’exemple : profil avec champs facultatifs,
  ZIP refusé à une méthode pour images, 200 Ko téléversés en PNG par morceaux.
- Application : zone centrale par espace de travail (réseau : nœud choisi avec tuiles et
  historique en direct, en dessous la méthode choisie ; exploitation : `node.json` ; signature :
  émettre un token ; accès : statut), icônes dans la barre des espaces de travail ; vue
  d’ensemble avec une carte par nœud (connexions, appels ouverts d’après `admin.peers`, durée de
  fonctionnement, profil, courbe en direct), derniers événements d’après `admin.log`, tokens
  expirant bientôt, roots déverrouillés avec compte à rebours et la dernière ligne de sortie
  des nœuds démarrés.

Vérifié dans le code (phase 5, étape 5.7 interface, 0.61, 2026-12-21) :
- Application : vue d’ensemble comme page d’accueil (indicateurs, avertissements, nœuds avec
  courbe en direct, graphe du réseau), barre d’état, palette de commandes (Ctrl+K), historique des
  messages, assistant « Premier réseau » (Erstes Netz), formulaires d’après `$describe`, fichiers
  via des flux (11), panneau « Émis » (Ausgestellt) (chronologie, matrice des droits), icônes des
  pairs et surnoms, filtrage par type dans le journal.
- Partie Rust de l’application, test `files_over_streams` : 100 000 octets en type 1 en quatre
  morceaux (résultat 100 000), le même fichier en type 3 aller et retour vers un fichier
  (identique), des items au lieu d’un fichier, type 2 avec 5 500 octets vers un fichier, fichier
  d’entrée manquant signalé comme erreur sans appel ; enregistrement et chargement d’octets,
  au-delà de 60 Ko `fileTooBig`.
- Recette de l’application étendue : téléverser et télécharger un fichier via un nœud en TS, vue
  d’ensemble (un point par nœud, connexions, barre d’état) et le token révoqué dans la
  chronologie, pour chaque profil.

Vérifié dans le code (phase 5, étape 5.6 recette, 0.60, 2026-12-21) :
- Recette dans la vraie application (`npm run acceptance` dans `ui/` : l’application avec un port
  DevTools sur 127.0.0.1, clics et saisies comme le ferait un humain), pour chaque profil `pq` et
  `classic` dans un dossier neuf, 50 étapes, réussie : fichier de root créé ; trois nœuds (TS
  avec un module propre, Go, Rust) créés dans l’application, `"mdns": false` défini dans
  l’éditeur, démarrés et connectés localement ; roots lus et `limits.admissionS` modifié ;
  tickets créés ; un token pour l’application (`admin.` et `hello`) émis. Par le réseau sans
  token, après environ 10 s « non admis » (nicht zugelassen), avec token `admin.status` et `hello`
  autorisés, `admin.roots.ls` `403` (protection contre la prise de contrôle, 11.1). Token révoqué
  dans l’application, la révocation donnée localement à chaque nœud ; ensuite, sur les connexions
  ouvertes, chaque appel `403` (8.10). Appels par le réseau en environ 110 ms.
- Constats (PLANUNG 62) : identifiant de pair propre non visible (AP1), « 502 » au lieu de « non
  admis » (nicht zugelassen) (AP2, désormais 11), pas de confirmation après la connexion (AP3),
  403 affiché comme message d’erreur au lieu de l’être dans le panneau (AP4), des messages
  masquaient des boutons (AP5), chemin mémorisé d’un `node.json` supprimé (AP7) ; tous corrigés
  dans l’application, AP5 seulement atténué. En outre, sur demande, identifiants, phrases secrètes
  et tokens avec œil et copie (AP8).

Vérifié dans le code (phase 5, étape 5.5, 0.59, 2026-12-21) :
- Installateur : NSIS via le bundler Tauri (`npm run bundle` dans `ui/`), pour l’utilisateur
  courant sans droits d’administrateur, allemand et anglais, avec `alligator` à côté de
  l’application ; environ 7 Mo. Installé silencieusement (`/S`), application installée démarrée,
  désinstallée proprement (aucun dossier, aucune entrée sous « Apps », aucune valeur de démarrage
  automatique, aucun menu Démarrer ne subsiste).
- Mise à jour réellement exécutée de bout en bout : 0.1.1 signée avec un root de release dans
  le profil `pq` (`alligator release sign`, 3,7 Ko), adresse et ancre de confiance configurées
  dans la 0.1.0 installée, « Rechercher des mises à jour » (Nach Updates suchen) a trouvé 0.1.1
  avec texte et taille ; « Installer et redémarrer » (Installieren und neu starten) a téléchargé,
  vérifié la taille et le SHA-256, lancé l’installateur avec `/P /UPDATE /R` – ensuite la 0.1.1
  tournait avec les mêmes réglages et ne trouvait aucune version plus récente.
- Refusés au test : mauvais root, clé pq manquante ou erronée, un octet altéré, une révocation
  présentée comme mise à jour et une mise à jour comme révocation, version non supérieure, `1.2`
  et zéros en tête, cible manquante, mauvaise taille, mauvais hash à taille égale.
- Démarrage automatique : l’interrupteur ajoute et supprime la valeur sous
  `…\CurrentVersion\Run` ; lancée avec `--autostart`, la fenêtre reste masquée et le nœud avec
  « Démarrer avec l’application » (Mit der App starten) s’exécute.
- Job object : `alligator run` avec le moteur Node.js tué brutalement – le moteur se termine avec
  lui (auparavant il continuait de tourner ; le test échouait sans job object).
- Tests : Rust 188, clippy sans constat ; services de l’application 25 ; interopérabilité
  administration 63 vérifications et recette 3b 81.

Vérifié dans le code (phase 5, étape 5.4, 0.58, 2026-12-21) :
- Nœuds lancés depuis l’application : Rust dans le processus de l’application (`run_node`),
  Node.js et Go comme processus enfants sans fenêtre de console avec la même ligne de démarrage
  que `alligator run` (11) ; états en cours de démarrage, en cours d’exécution, arrêté, terminé
  (avec code de sortie) et erreur ; stdout et stderr du moteur comme sortie (au plus 1000 lignes
  par nœud). Nouvellement partagés dans la bibliothèque : `engine.rs` (lire la ligne de démarrage,
  trouver `@alligator/core`), `node_init_json` et `node_config_schema` ; `alligator run` et
  `alligator node init` les utilisent aussi.
- Vérifié dans l’application : nouveau nœud (`node.seed`, `node.json`, `access.datalog`) sur
  127.0.0.1 avec le port 0 ; `"mdns": "nein"` souligné dans l’éditeur (schéma) et signalé par la
  vérification, enregistrement refusé ; enregistré après correction ; démarré avec Rust, connecté
  par le transport local (17 méthodes), arrêté ; Node.js sans `@alligator/core` accessible refusé
  avec un message clair, démarré avec un programme indiqué. Fermer la fenêtre avec un nœud en
  cours d’exécution ne fait que la masquer ; le nœud a continué de tourner.
- Dans le test de la partie Rust, les trois moteurs contre de vrais nœuds, plus un processus
  enfant qui se termine avec le code 4, un moteur qui se termine avec le code 3 sans ligne de
  démarrage, et tous les codes d’erreur des entrées.
- Ouvert : sous Windows, les processus enfants ne sont pas rattachés à un job object ; si
  l’application plante, ils continuent de tourner (étape 5.5, réglé là).
- Tests : Rust 180, clippy sans constat ; services de l’application 25 ; interopérabilité
  administration 63 vérifications et recette 3b 81.

Vérifié dans le code (phase 5, étape 5.3, 0.57, 2026-12-21) :
- Signature dans l’application : créer et déverrouiller un fichier de root, émettre des tokens,
  les vérifier (Datalog dans l’éditeur, sceau ML-DSA), les restreindre et les révoquer, tickets à
  partir de `node.json` avec code QR en SVG. Le tout dans la partie Rust de l’application, avec
  les mêmes fonctions de bibliothèque que `alligator root|token|ticket` et les mêmes fichiers
  (`.root`, `.root.id`, `.root.revocations`, `revocation-<seq>.rev`) ; nouvellement partagés dans
  la bibliothèque : `revoke_logged`, `qr_svg`, `multiaddr_unspecified`.
- La phrase secrète est transmise une fois à la partie Rust et aussitôt effacée dans le
  formulaire ; un root déverrouillé se verrouille après 15 minutes sans utilisation et a
  disparu après un redémarrage de l’application. Argon2id et ML-DSA s’exécutent hors du thread de
  l’interface.
- Contre un vrai nœud : mauvaise phrase secrète refusée, token émis pour le nœud et remis à
  celui-ci (`node tokens ls` le montre), vérifié (sceau valide), révoqué, révocation remise au
  nœud (elle se trouve ensuite dans `revocations/`) ; ticket avec et sans la clé ML-KEM statique
  (QR version 6 et 31 respectivement, avec la mention « grand » (groß)).
- Monaco uniquement avec l’éditeur et JSON (une partie d’environ 3,5 Mo, chargée seulement à
  l’ouverture) ; Datalog avec sa propre coloration syntaxique ; arguments du panneau des méthodes
  également dans l’éditeur.
- Constat 1 : un root pq qu’un nœud ne connaissait que par son identifiant de root ne
  devenait vérifiable, après `admin.roots.add` avec `root-pq-key`, qu’après un redémarrage ;
  jusque-là, les révocations étaient refusées avec `root`. Corrigé en Rust, Go et TS (11.4), avec
  des tests.
- Constat 2 : `ticket create` reprenait `/ip4/127.0.0.1/tcp/0` de `listen` ; le port 0 est
  désormais considéré, comme `0.0.0.0`, comme inutilisable (11).
- L’application démarre désormais en mode clair ; le mode sombre reste activable, un choix
  enregistré s’applique.
- Tests : Rust 179, clippy sans constat ; Go et TS 165 au vert ; services de l’application 23 ;
  interopérabilité administration 63 vérifications et recette 3b 81.

Vérifié dans le code (phase 5, étape 5.2, 0.56, 2026-12-21) :
- Vues en direct de l’application : `admin.peers` et `admin.log` avec `live` sous forme de flux.
  La partie Rust lit chaque flux dans une tâche distincte et envoie les événements `{"item"}`,
  `{"end"}` ou `{"error"}` en texte JSON par un canal Tauri ; fermer la vue annule le flux
  (ERROR 499 au niveau du nœud), se déconnecter met fin à tous les flux de la connexion.
- Contre un vrai nœud : une seconde connexion de `alligator node peers --live` est apparue dans
  la vue Peers et a disparu à sa fin ; un token d’un root étranger présenté par le réseau est
  apparu immédiatement dans le journal (`token … root`, `rejected … admission`).
- Espace de travail « Accès » (Zugang) avec roots, groupes, tokens, révocations, configuration
  et protection des données. Les identifiants de root, tokens, fichiers de révocation et
  identifiants de pair sont lus par la partie Rust (commande `admin`), l’interface ne transmet que
  des textes et des chemins. Un root et un groupe définis via l’application sont aussitôt
  affichés par `alligator node roots|groups ls`.
- Dans le panneau des méthodes, les flux source (kind 2) peuvent être démarrés et arrêtés.
- Tests : application Rust 4 (flux en direct/fin/erreur/annulation, toutes les actions
  d’administration), services de l’application 20 sans navigateur.

Vérifié dans le code (phase 5, étape 5.1, 0.55, 2026-12-21) :
- Application de bureau `alligator-ui` (Tauri 2, React 19, Fluent UI v9) dans `ui/` : shell,
  services et extensions dans un même shell avec des docks ; thème vert, mode sombre par défaut,
  basculable en clair ; textes en allemand et en anglais.
- Contre un vrai nœud Rust par le transport local : connexion, `admin.status`, 17 méthodes
  issues de `$describe` avec type et schéma, appel avec des arguments JSON ; l’ordre des clés est
  conservé, car les commandes Tauri renvoient du texte JSON. Les clés et les seeds restent dans la
  partie Rust (identité propre `identity.seed` dans le dossier de données de l’application).
- Nouveau module de bibliothèque `admin_client` (cible, connexion avec nouvelle tentative,
  JSON ⇄ CBOR, `describe_methods`), utilisé par `alligator node …` et l’application ;
  `alligator ui`.
- Tests : Rust 175 (dont `admin_client` 3, application 3, commande 12 et 12), clippy sans
  constat ; Go et TS 165 au vert ; services de l’application 14 tests sans navigateur
  (`node --test`).
- Constat : Tauri ajoute un nonce à `style-src`, `'unsafe-inline'` ne s’applique alors plus et les
  styles de Fluent manquent ; d’où `dangerousDisableAssetCspModification: ["style-src"]`
  (les scripts restent avec un nonce ou `'self'`).

Vérifié dans le code (dossiers réorganisés, 0.54, 2026-12-21) :
- Sans `core/` : `spec/`, `js/`, `go/`, `rust/`, `cli/`, `interop/`, `examples/`, le tout avec
  `git mv` ; workspace Rust dans le dossier racine (bibliothèque et commande en crates distinctes).
- Après la réorganisation : Rust 168 (bibliothèque et `cli/`), clippy sans constat ; Go (gofmt,
  vet, tests) et TS 165 au vert ; interopérabilité complète au vert (18 combinaisons, recettes 3
  et 3b, `$lookup`, pkarr 24, mDNS 24, administration 63 vérifications).

Vérifié dans le code (`alligator` en Rust, 2026-12-21) :
- Le programme `alligator` est écrit en Rust (`rust/src/bin/alligator/`) et remplace la version
  TS ; les textes (allemands et anglais), les options et les formats de fichiers sont identiques.
  Contre-épreuves : TS déchiffre les fichiers de root issus de Rust et inversement (même
  identifiant de root), lit les tokens, sceaux et restrictions issus de Rust, vérifie les
  révocations issues de Rust et ajoute à leur liste ; les textes Datalog des droits et des
  restrictions sont identiques caractère pour caractère (`vectors/rootfile.json`). Le code QR est
  identique module pour module à celui de TS, y compris le masque et la sortie terminal
  (`vectors/qr.json`, 10 cas jusqu’à la version 40).
- `alligator run --engine rust|node|go` : Rust dans le processus (`run_node`), Node.js avec des
  modules TS via `@alligator/core/bin/node`, Go via `alligator-node` (`RunNode`) ; tous trois
  testés avec `node status`, `node methods`, `node call` (erreur de schéma → 400).
- Tests : Rust 168 (dont commande 11 et 12 tests unitaires), Go (avec `RunNode`), TS 165 ;
  entre langages `interop/admin.ts` : `alligator node …` contre des nœuds en TS, Go et Rust
  (63 vérifications, 14 lignes identiques) et recette 3b (81 vérifications, 37 lignes
  identiques) ; interopérabilité complète au vert.
- Constats : `parse_date_ms` acceptait des fuseaux comme `+1:00` (corrigé) ; les objets JSON de
  la sortie conservent leur ordre comme en TS (`node methods --schema`, `config get`) ; sans
  `"mdns": false`, une configuration `node init` démarre mDNS par multicast (valeur par défaut
  selon 11.4), les tests le désactivent donc.

Vérifié dans le code (commande `alligator`, 2026-12-21) :
- `alligator-admin` s’appelle désormais `alligator` (paquet et programme), avec la nouvelle
  commande `alligator run [node.json] [--module datei.ts]…` : nœud à partir de `node.json` via
  `runNode` (TS) avec API d’administration sur toutes les adresses `listen`, transport local, mDNS
  et pkarr tels que configurés, plus les méthodes des modules. Sortie : identifiant de pair,
  adresses, chemin local, découverte ; les erreurs dans les handlers vont vers stderr ; Ctrl+C ou
  SIGTERM ferme les connexions et les listeners.
- Testé dans le processus (module avec schéma, `node status|methods|call` contre le nœud,
  argument erroné → 400, module sans `methods` → erreur) et comme programme distinct.
- Constat : `runNode.close()` devait fermer lui-même les connexions ouvertes ; sinon
  `server.close()` les attend.

Vérifié dans le code (vérification des sorties, 2026-12-21) :
- Vecteurs communs `vectors/output.json` (13 cas : résultat erroné, champ dans le résultat,
  champ inconnu, `null` au lieu d’un nombre, `enum`, premier item et item ultérieur, chemin dans
  l’item, items corrects et résultat erroné, `sink`, sans schémas) dans les trois langages, chacun
  sur une vraie connexion : l’appelé vérifie (un appelant sans `validate` voit les items
  précédant l’erreur puis `ERROR 500` sans texte, le hook voit l’emplacement) et l’appelant
  vérifie (appelé sans vérification, même nombre d’items, message local).
- API : TS `checkOutput: false` dans la configuration, `{ validate: true }` pour `call`,
  `source`, `sink`, `duplex`, erreurs avec le code `schema` ; Go `RPCConfig.SkipOutputCheck`,
  `WithValidate(ctx)`, erreur `*SchemaError` ; Rust `RpcConfig.check_output`,
  `CallOptions { validate }` avec `call_with`, `source_with`, `sink_with`, `duplex_with`, erreur
  `CallError` avec le code exclusivement local `CODE_SCHEMA` (600, n’est jamais envoyé, 6.4).
- Les méthodes d’administration des trois langages respectent leurs propres schémas (tous les
  tests au vert avec la vérification activée). `alligator-admin node methods --schema` montre
  `args`, `input`, `item` et `result`.
- Constat : `$describe` est mis en cache par connexion, et non par hash du manifeste : le hash ne
  couvre que les noms et les types, pas les descriptions.
- Nouveau en TS, `runNode(path, { methods })` : un nœud à partir de `node.json` avec des méthodes
  propres, API d’administration, toutes les adresses `listen`, transport local, mDNS et pkarr
  (base de `alligator run`).
- Tous les tests au vert (Go, TS 165, Rust 134, administration 17, tous avec la vérification des
  sorties activée) ; interopérabilité complète toujours au vert.
- Constat : `alligator-admin node methods` cherchait `$describe` dans le manifeste, où les
  méthodes du protocole ne figurent pas (7.1) ; désormais par l’appel direct.

Vérifié dans le code (administration en allemand et en anglais, 2026-12-21) :
- `alligator-admin` produit tout ce qui est destiné aux humains au moyen d’un catalogue (environ
  90 messages, chacun en allemand et en anglais avec les mêmes paramètres de substitution, vérifié
  dans le test). La langue provient de `--lang`, `ALLIGATOR_LANG`, `LC_ALL`, `LC_MESSAGES`,
  `LANG`, `LANGUAGE` (sans `C` ni `POSIX`) et sinon de la langue du système ; `de…` signifie
  allemand, tout le reste anglais. Les erreurs portent une clé et ne sont traduites qu’à
  l’affichage.
- Plus d’arguments allemands : `token revoke --until` (auparavant `--bis`), type de cible
  `network` dans `admin.target.json`, champ `until` des révocations dans les trois langages et
  dans les vecteurs. L’outil d’administration refuse désormais les options inconnues (auparavant
  ignorées en silence).
- Nouveau, `node methods` : fonctions et flux du nœud avec type et description à partir de
  `$manifest` et `$describe` (7). Le nœud continue de décider, au moment de l’appel, si un appel
  est autorisé.

Vérifié dans le code (renommage et anglais, 2026-12-21) :
- Dossier `core/` au lieu de `wire/` ; module et paquet Go `alligator`, crate Rust `alligator`,
  paquet JS `@alligator/core` ; `alligator-admin` intègre `@alligator/core`.
- Toutes les chaînes du protocole `alligator/2 …` (prologue, `net`, `addr`, `revoke`, `seal`,
  `mldsa`, `mlkem`, `pq`) ; tous les vecteurs régénérés et identiques dans les trois langages.
- Clés de `admin.status`, `admin.peers`, `admin.privacy.*` et noms d’arguments dans `$describe`
  en anglais (annexe C) ; direction `in`/`out`, adresse locale `local`.
- Commentaires, identifiants, noms de tests, textes d’erreur et descriptions des vecteurs en
  anglais ; les sorties de `alligator-admin` restent pour l’instant en allemand (prochaine étape :
  allemand et anglais selon la langue du système).
- Tous les tests au vert (Go, TS 162, Rust 132, administration 13 avec recette sur les trois
  langages) ; interopérabilité complète avec des messages anglais (« all 18 combinations
  passed », « Phase 3 acceptance passed », `$lookup`, pkarr et mDNS 24 vérifications chacun) ;
  les textes d’erreur qui sont comparés (erreurs d’administration, `$describe`) sont identiques
  dans les trois langages.
- Constat : les tests attendaient les clés de `admin.status` et `privacy-export` dans l’ordre de
  tri des noms allemands ; avec les noms anglais, l’ordre change.

Vérifié dans le code (pkarr, 2026-12-21) :
- z-base32, nom, clé `k`, forme BEP44, charge utile et lecture dans les trois langages avec
  `vectors/pkarr.json` (4 charges utiles identiques à l’octet près, aussi en pq et TXT en deux
  parties ; 22 cas d’ouverture avec les sept erreurs).
- Interopérabilité avec un relay de test sur 127.0.0.1 (aucun relay public, pas de DHT) : chaque
  serveur publie, chaque client le trouve et appelle `echo` (18 combinaisons) ; par serveur, une
  fois sans `--dial-loopback` (loopback écarté) et avec un `appKey` erroné (`decrypt`).
- Relay : charge utile plus ancienne 409, signature étrangère 400, la même une nouvelle fois 204.
- Clé `pkarr` dans `node.json` avec le nouveau code `conflict` (`vectors/config.json` désormais
  46 cas).

Vérifié dans le code (mDNS, 2026-12-21) :
- Identifiant masqué, question, réponse et lecture dans les trois langages avec
  `vectors/mdns.json` (3 clés de réseau, 7 identifiants, 13 réponses, 8 résultats, y compris avec
  une réponse étrangère compressée, 13 messages non valides) ; réponses identiques à l’octet près.
- Interopérabilité sous Windows en unicast sur le loopback (pas de multicast, pas de demande du
  pare-feu) : 18 combinaisons, par serveur une fois avec un `appKey` erroné, sans réponse.
- Vrai multicast dans Kubernetes (`interop/k8s-mdns.ts`) : les trois pairs dans un pod sur
  `224.0.0.251:5353` (port partagé avec `SO_REUSEADDR`), chacun trouve chacun via l’IP du pod,
  les deux profils.
- Horloge du chercheur reculée d’un jour : trouvé grâce aux jours voisins.
- Clé `mdns` dans `node.json` (`vectors/config.json` désormais 40 cas).
- **Constat lors de l’interopérabilité** : le test des nœuds issus de `node.json` échouait dans le
  profil `pq` selon la position de la fenêtre d’une seconde : les clients arrivaient plus vite que
  ne l’autorise `handshakeRate` (10 par seconde et par IP, 9.2), audit `rejected:rate`. Le nœud se
  comportait correctement ; le test fixe désormais la limite à une valeur élevée.

Vérifié dans le code (`$lookup`, 2026-12-21) :
- Record propre, `$lookup` et plages d’adresses dans les trois langages avec
  `vectors/lookup.json` (34 adresses, 6 étapes du record propre avec horloge reculée et
  changement d’adresse, record identique à l’octet près). `announce` dans `node.json` (11.4,
  `vectors/config.json` désormais 39 cas).
- Interopérabilité « A trouve C via B » : C s’annonce auprès de B, A interroge B ; B récupère le
  record de C via la connexion de C (un saut). 18 combinaisons (les deux profils, toutes les
  paires B, C), A compose l’adresse et appelle `echo` ; sans `--dial-loopback`, l’adresse de
  loopback est écartée.
- **Constat** : au début, le saut restait bloqué jusqu’à l’échéance : B est répondeur sur la
  connexion de C et ne peut émettre qu’après que C a envoyé quelque chose (4). Désormais, B ne
  retient que les connexions sur lesquelles il peut émettre (7.1).
- Les pairs de test acceptent aussi des multiaddrs avec `--connect`, de même `alligator-admin`
  avec `--addr` (plusieurs séparées par des virgules, Happy Eyeballs).
- Les vraies adresses derrière un NAT viendront avec la phase 4b (Kubernetes).

Vérifié dans le code (configuration, audit, révocations, schémas, 2026-12-21) :
- `local` dans `node.json` (11.4) dans les trois langages et dans l’outil d’administration :
  chemin relatif à `node.json`, sous Windows uniquement des named pipes, `false` désactive
  (`vectors/config.json`, 34 cas).
- Journal d’audit : un minuteur (toutes les heures, ne maintient pas le processus en vie) fait le
  ménage lorsque le dernier nettoyage remonte à 24 h ; les fichiers journaliers à la fin
  corrompue sont tronqués, ceux entièrement illisibles supprimés (14.3, 11.4). Testé avec des
  minuteurs simulés (JS) et des fichiers corrompus dans les trois langages.
- Révocations : `seq` sans lacune par root, interrogées à partir de là ; vecteurs
  `revocation.json` avec des étapes `gapless`. Les entrées supprimées après `until`
  disparaissent aussi de l’authorizer (8.8).
- Schémas : vérification des schémas eux-mêmes (`wellformed`, 24 cas) et des descriptions
  (`describes`, 4 cas) dans `vectors/schema.json` ; les 15 descriptions de l’API
  d’administration sont toutes valides. Un service avec un schéma défectueux ne peut pas être
  créé ; les items sont vérifiés par rapport à `input`, la première violation renvoie
  `400 input…` (testé dans les trois langages).
- JS : `connectAddrs` interrompt désormais immédiatement les autres tentatives après le succès de
  l’une d’elles (auparavant elles couraient jusqu’à l’échéance du handshake) et accepte un
  `AbortSignal` ; de même `connectHello`.
- Interopérabilité complète au vert ensuite (toutes les combinaisons, les deux profils).

Vérifié dans le code (ML-DSA-65 en Rust, 2026-12-21) :
- Rust vérifie les sceaux (8.11) et les révocations dans le profil `pq` (`COSE_Sign` avec Ed25519
  et ML-DSA-65, en-tête `{1: -49}`) avec la crate `ml-dsa` 0.1.3 ; le root propre est hybride
  dans le profil `pq`. Le sceau déterministe issu du seed est identique octet pour octet à celui de
  JS (`sealToken(…, { deterministic: true })`). Toutes les séquences pq de `authorizer.json` et
  toutes les entrées pq de `revocation.json` sont désormais aussi valables en Rust.
- `authorizer.json` comporte une nouvelle séquence pq : clés d’un autre root (`seal`) et une
  copie restreinte avec le sceau de l’original (`ok`). Régénéré avec
  `node examples/authorizer-vectors.ts … --extend` (ajouts en fin uniquement).
- Le magasin de révocations reprend de l’authorizer la clé ML-DSA d’un root dès que celui-ci
  la connaît par un token valide (avant chaque interrogation, les trois langages). Auparavant, un
  nœud avec un root pq issu de `roots` (sans fichier `.pq`) ne pouvait accepter aucune
  révocation pq.
- Les pairs de test acceptent aussi la forme textuelle `alt1…` avec `--token`.
  L’interopérabilité vérifie désormais l’accès, la révocation, le journal d’audit et les recettes
  des phases 3 et 3b dans les deux profils (9 combinaisons chacun, toutes au vert).
- **Constaté** : si la clé ML-DSA d’un root pq manquait au démarrage, le magasin écartait les
  révocations pq enregistrées, mais conservait `maxSeq` issu du fichier. Le nœud ne les
  récupérait jamais, et les tokens révoqués redevenaient valables après le redémarrage.
  Désormais, le nœud lit `roots/<root-id>.pq` avant `revocations/`, les entrées non vérifiées
  attendent, et les clés apprises sont enregistrées (11.4). Sans clé, les trois répondent
  désormais `root` au lieu de `invalid`, comme l’exige 11.4.
- **Constaté** : dans le profil `pq`, une connexion à chaud avec token coûtait 34 octets de plus
  au lieu de 17 lors du premier contact : les `token-ref`s figuraient aussi dans le HELLO de la
  connexion de récupération, qui ne transporte aucune frame. Ils n’y figurent plus désormais
  (4.1, DEVRAIT).
- **Constaté** : lors de l’apprentissage de la clé, le nœud Rust prenait les verrous de
  l’authorizer et du magasin de révocations dans l’ordre inverse de celui de l’interrogation des
  révocations. Après le premier token dans le profil `pq`, il restait bloqué. Désormais partout
  d’abord le magasin, puis l’authorizer.
- `metadata` dans `node.json` (11.4) dans les trois langages : vérifié comme les limites (nombre
  entier 0–2, `vectors/config.json`), dans `admin.config.get` et `.set` et dans le schéma de
  `admin.config.set`. Un nœud issu du fichier propose le niveau dans le HELLO ; il refuse le
  niveau 2 au démarrage tant qu’il n’est pas mis en œuvre (phase 2b).

Vérifié dans le code (points ouverts, 2026-12-21) :
- Forme textuelle des tokens (11.2) : `tokens.json` contient `token_text` (4 textes valides, 8
  non valides : bits de remplissage non nuls, padding, préfixe d’un ticket, espaces à
  l’intérieur) ; Go compare désormais le réencodage, comme pour l’identifiant de pair et le
  ticket.
- `js/examples/revocation-vectors.ts` signe ML-DSA de manière déterministe
  (`signRevocation(…, { deterministic: true })`) ; `revocation.json` est reproductible (les
  entrées du profil `pq` ont changé une fois à cette occasion).
- Les CALLs attendent les tokens issus du HELLO (8.7), dans les trois implémentations ;
  auparavant, un appel sous charge recevait parfois `403`.
- Datalog : si l’évaluation se termine pour cause de temps, elle est répétée une fois (9.2), dans
  les trois implémentations (JS `run_limit`/`timeout`, Go `ErrWorldRunLimitTimeout`, Rust
  `RunLimit::Timeout`). Un test avec une échéance de 300 ms est réglé sur 1 s. La suite TS a
  ensuite été au vert 8 fois sur 8.

Vérifié dans le code (étape 4.4, 2026-12-21) :
- Tickets (2) dans les trois implémentations contre `vectors/ticket.json` (issu de Go) : 7 valides
  (classic et pq, avec et sans `static-ek`, 16 adresses, relay, adresse locale) produits à
  l’octet près, 3 alias (majuscules, casse mixte, espaces à l’extérieur), 27 non valides.
- `alligator-admin ticket create [node.json] [--addr …] [--static-ek] [--qr]` et
  `ticket show <ticket|datei> [--qr]` ; sans `--addr`, les adresses d’écoute sauf
  `0.0.0.0`/`::`. Encodeur QR sans bibliothèque (`admin/src/qr.ts`), vérifié par rapport à des
  valeurs de l’ISO/IEC 18004 et avec un décodeur indépendant dans le test.

Vérifié dans le code (règle Ed25519 de 1, 2026-12-21) :
- Les identifiants de pair et de root comportant une composante de torsion sont refusés dans les
  trois implémentations (`[L]A = O` ; Go via `[L−1]A + A`, Rust `is_torsion_free`, JS
  `isTorsionFree`). `vectors/identity.json` : B + T pour T d’ordre 2, 4 et 8.
- JS vérifie Ed25519 pour les records et les révocations avec `verifyEd25519`, qui calcule
  lui-même l’équation sans cofacteur, comme Go : `s < L`, `encode([s]B − [k]A)` identique à R à
  l’octet près (rectifié en 0.42 ; d’abord noble avec `zip215: false` et R sans composante de
  torsion, ce qui coûtait une seconde vérification onéreuse). JS mémorise les clés vérifiées
  (4096), car `isTorsionFree` coûte environ 2,3 ms dans noble. Nouveaux cas non valides qui ne
  sont valides qu’avec cofacteur : dans `address-record.json`, R avec composante de torsion et
  identifiant de pair avec composante de torsion, dans `revocation.json`, R avec composante de
  torsion.
- Le corpus de fuzzing issu de Go contenait un HELLO avec un point de courbe aléatoire comme clé
  (composante de torsion) ; il est désormais non valide dans les trois langages, l’attente dans
  `fuzz-corpus.json` a été régénérée (seule cette entrée modifiée).
- `js/examples/revocation-vectors.ts` ne produit pas les cas du profil `pq` de manière
  reproductible (ML-DSA signe de façon aléatoire) ; le nouveau cas a donc été inséré, les autres
  entrées sont restées inchangées.

Vérifié dans le code (étape 4.3, 2026-12-21) :
- Records d’adresses (2) dans les trois implémentations contre `vectors/address-record.json`
  (issu de Go) : 6 records valides produits à l’octet près (classic, pq avec et sans `static-ek`,
  16 adresses, adresse relay), 35 non valides, le cas limite R = élément neutre, 3 séquences pour
  le magasin (`seq` la plus élevée, futur et expiration, magasin plein).
- Ed25519 : Go `crypto/ed25519` et Rust `verify` (pas `verify_strict`) vérifient sans cofacteur ;
  JS (noble) uniquement avec cofacteur, et ici avec `zip215: false`.

Vérifié dans le code (étape 4.2, 2026-12-21) :
- Multiaddr selon 2 dans les trois implémentations sans bibliothèque, contre
  `vectors/multiaddr.json` (issu de Go) : 19 formes valides avec octets et cible de numérotation,
  9 alias, 36 textes non valides, 19 suites d’octets non valides. Go (`netip`) et Rust produisent
  d’eux-mêmes la forme IPv6 canonique, JS avec son propre formateur ; les trois identiques.
- Happy Eyeballs : si la première tentative reste bloquée, la deuxième l’emporte après 250 ms ;
  après un échec, la suivante commence immédiatement ; un mauvais pair à une adresse n’est pas un
  succès.
- `listen` dans `node.json` (11.4) passe par le même analyseur ; `vectors/config.json` inchangé
  et au vert.
- Sous Windows, un établissement de connexion refusé n’échoue en Rust (tokio) qu’après environ
  2 s, en Go et Node immédiatement ; avec plusieurs adresses, le décalage compense cela.

Vérifié dans le code (après la recette de la phase 3b, 2026-12-21) :
- Transport local sans limites par IP (9.2, 11.1) : pour les connexions locales, seules
  `connections` et `handshakes` s’appliquent dans les trois implémentations ; 20 connexions
  locales d’un coup (au-delà de `handshakeRate` et `connectionsPerIp`) passent.
- La ligne de commande utilise localement `admin.seed` si le fichier existe (11) : `admin.peers`
  montre localement le même identifiant de pair que par le réseau.

Vérifié dans le code (phase 4f, gestionnaire de connexions, 0.111, 2026-12-23) :
- `$goaway` et `421` dans les trois langages : un `CALL` qui croise le `$goaway` reçoit `421`, et
  le handler ne s’est pas exécuté ; les appels en cours se terminent normalement ; l’inactivité et
  la fermeture en douceur envoient le bon motif.
- Pool et établissement : des `nodeConnect` simultanés ne composent qu’une fois ; les deux côtés
  gardent la même connexion ; le direct l’emporte sur le relay ; deux chemins via le même relay se
  partagent une connexion.
- Temps d’attente, limites, pairs permanents, hole punching déclenché de lui-même et changement de
  réseau, avec une horloge et une liste d’interfaces simulées. Chaque tentative a besoin d’une
  place sous `limits.dials`, même avec `"connect": false` ; une tentative via un relay a besoin
  d’exactement une place, même quand `dials` vaut 1.
- Répartiteur : après un appel de test qui ne dit rien du fournisseur (`421`, annulation,
  `notify`), l’appel suivant est l’appel de test (`vectors/balance.json`, 7 déroulements pour les
  pannes).
- `admin.config.get` montre toutes les clés de 11.4 sauf `v`, `seed` et `appKey`.

Encore ouvert :
- Gestionnaire de connexions : recette entre les langages dans Docker (4f.8), y compris l’ordre des
  classes dans un vrai réseau.
- Toutes les bibliothèques comprennent `$goaway` avec le motif 3, mais aucune ne l’envoie encore :
  au-delà d’une limite, un nœud ferme encore la nouvelle connexion sans `$goaway` (9.2).
- Un `CALL` qu’un nœud met en attente jusqu’à l’admission (8.10) ne compte pas encore comme ouvert
  lors du démantèlement. Si la connexion se ferme juste à ce moment, il se termine chez l’appelant
  par `502` au lieu de `421`.
- Un répartiteur qui reçoit ses connexions du gestionnaire de connexions au lieu de composer
  lui-même (PLANUNG VM13).
- Lire une fois un code QR avec l’appareil photo d’un téléphone (pas de lecteur QR sur la machine
  de test).
- mDNS sur IPv6 (`ff02::fb`) : les réponses contiennent des AAAA, les questions ne sont posées
  que sur IPv4.
- mDNS en Rust : avec `listen` sur `0.0.0.0`, seulement l’adresse de la route par défaut (sans
  bibliothèque pour les interfaces) ; JS et Go les indiquent toutes.
- mDNS dans un vrai LAN avec plusieurs machines (jusqu’ici un seul pod ; il n’y a pas de
  multicast entre les pods dans Kubernetes).
- pkarr : un relay propre comme service (jusqu’ici seulement le relay de test en mémoire) ; en
  Rust, `https://` seulement avec TLS (phase 5).
- L’accès, l’effacement et les révocations sur tous les nœuds d’un réseau (`alligator
  privacy …`, 14.4 ; révocations vers des nœuds sans connexion entre eux) manquent encore ;
  jusqu’ici un nœud à la fois.
- Transport local sous Unix : Go vérifié seulement avec `GOOS=linux go vet`, Rust seulement écrit
  (aucune cible Linux installée) ; seul le named pipe a été exécuté. À faire tourner en CI sous
  Linux.
- Limite de débit pour `$revocations` (8.8, PEUT), avec les autres limites de débit.
- CEL : comparer les bibliothèques dans les trois langages (mêmes résultats, limite de coût,
  traitement des octets et des valeurs CBOR). Pour le moteur en JS d’abord.
- Éditeur de graphes : essayer Drawflow, Rete.js, LiteGraph.js sans étape de build.
- Hole punching : taux de réussite avec TCP hors de l’environnement de test (vrais routeurs,
  réseau mobile), aussi pour le mode de numérotation seule en TS (depuis 0.77).
- YubiKey : voir si des blocs Biscuit peuvent être signés avec une clé Ed25519 sur la
  YubiKey.

## Annexe B : Vecteurs de test (à créer)

- Peer-ID : seed → clé publique Ed25519 → Peer-ID binaire → forme textuelle, pour les deux
  profils ; dans le profil `pq` avec la paire de clés ML-KEM dérivée (`d ‖ z`, `ek`, hash).
- Ed25519 → X25519 (privée et publique).
- Handshake Noise IK complet avec des clés éphémères fixes, payloads HELLO compris.
- Frames : octets pour chaque exemple de frame.
- Octets du manifeste et `manifest-hash` pour un manifeste d’exemple, le manifeste vide
  (`80`, hash `fc8447d55641beee0c65d385e8d8539a`) et un manifeste dont l’ordre selon UTF-8
  diffère de l’ordre selon UTF-16 ; depuis 0.84, des ID en bordure de la plage du protocole
  (2^20 − 1 et 2^21 valides, 2^20 et 2^21 − 1 invalides, 7.1).
- Valeurs CBOR selon 5.4 (valides et invalides, y compris des encodages non canoniques).
- Enregistrement d’adresses (avec `external_aad`), entrée de révocation et ticket pour un pair
  d’exemple.
- Invitation (`vectors/invite.json`, créé) : valides, trop longues, sélection des adresses,
  alias avec liens, invalides, `code-hash`, `id` et nombre de comparaison (2, depuis 0.81) ;
  depuis 0.83, des enregistrements dans `invites/` (2 valides, 13 invalides).
- Automate d’états (`vectors/call-states.json`, créé) : 35 suites d’événements pour
  l’appelant et l’appelé en kind 0 à 3 avec les frames, la notification à l’application,
  l’état et les crédits après chaque étape. Les résultats attendus sont calculés par un modèle
  distinct (`vectors/call-states.py`), et non par l’une des trois implémentations.
- Profil `pq` (`vectors/noise-ik-pq.json`, créé) : handshake complet avec des clés
  éphémères fixes et un aléa ML-KEM fixe, avec les HELLO, `h`, `k1`, `k2`, `ss-e`, `ss-r`,
  `ss-i`, `k1'` et `k2'`, pour cinq cas : les deux clés connues, premier contact avec
  `static-ek-i`, récupération de `static-ek-r`, le répondeur ne connaît pas `ek-i`, les deux
  connues au niveau 1. Ordre de l’aléa ML-KEM : initiateur 64 octets KeyGen (`d ‖ z`), puis
  32 octets Encaps vers `ek-r` ; répondeur 32 octets Encaps vers `kem-ek`, puis 32 octets vers
  `ek-i`.
- Métadonnées : tailles cibles Padmé pour une liste de longueurs ; message avec `PAD` ; HELLO
  avec 0 et 8 `token-ref` de même taille ; texte en clair au niveau 2 ; ID mDNS masqué et
  entrée pkarr chiffrée pour un `appKey` d’exemple.
- Root-ID, sceau ML-DSA-65 et révocation avec deux signatures.
- Texte de token (`alt1…`), fichier de clé du root avec une phrase secrète fixe et un sel fixe.
- Biscuit (créé) : vérification préalable selon 8.2 avec la liste d’autorisation pour v3.0
  (`vectors/token-precheck.json`, 25 cas) ; tokens et révocation (profil `classic`) issus de
  `alligator` avec les décisions selon 8.5 (`vectors/tokens.json`).
- Authorizer (`vectors/authorizer.json`, créé) : déroulements composés de présentations,
  d’appels et de révocations avec le résultat attendu et la provenance du cache, les deux
  profils ; facts d’un appel sous forme de texte Datalog (8.3), également le token d’un autre
  pair (résultat `holder`, 8.7). Les limites fixent 1000 ms au lieu de 5 ms afin que les
  résultats ne dépendent pas de la charge ; seul le déroulement « limite de temps dépassée »
  fixe 0 ms.
- Révocation (`vectors/revocation.json`, créé) : 25 entrées dans les deux profils
  (3 valides, 22 invalides : `external_aad`, root étranger, header, encodage, longueur de
  l’ID, ordre et nombre des signatures, clé ML-DSA) et un déroulement de 15
  étapes pour le stockage (résultats selon 8.8, réponses à `since`, suppression
  après `until`).
- Configuration (`vectors/config.json`, créé) : 24 cas pour `node.json` avec le
  résultat complet ou toutes les erreurs (chemin, code), 14 textes pour `access.datalog`
  avec les facts et le texte canonique ou la ligne de l’erreur (11.4, 8.4). Depuis 0.82
  également des roots avec une portée, depuis 0.83 `invite`, depuis 0.100 `mdns` et `connect`
  (0.111 : 164 cas pour `node.json`).
- Schémas (`vectors/schema.json`, créé) : 60 cas (schéma en JSON, valeur en
  CBOR hexadécimal) avec la première violation (chemin, raison, message) et les descriptions des
  23 méthodes d’administration (7.2, 9.3, 11.1).
- Protection des données : entrée de révocation avec `until`.
- Journal d’audit (`vectors/audit.json`, créé) : `log-key`, pseudonymes de deux pairs, 23
  adresses (15 valides avec leur notation et leur troncature, 8 invalides), 6 entrées en CBOR
  et un déroulement de 16 étapes (débit 3 : rejet, `dropped`, troncature, suppression).
- Adresse de relay sous forme de multiaddr ; items de `node.relay.connect` comme flux d’octets
  avec handshake interne ; déroulement `node.nat.punch`/`node.nat.sync`.
- Répartition de charge : sélection par rendezvous hashing pour des clés et des listes de
  fournisseurs fixes (même choix dans les trois langages) ; filtre selon `must` et valeur `f`
  pour des exemples composés de `load`, `hw` et `needs`.
- Workflows : document de flow avec `flow-hash` ; ordre des étapes ; expressions CEL avec les
  résultats attendus dans les trois langages.
- Automate d’états (annexe E) : suites d’événements avec les états et frames attendus.

## Annexe C : CDDL

```cddl
peer-id        = peer-id-classic / peer-id-pq
peer-id-classic = bstr .size 34           ; 0xED 0x01 ‖ clé publique Ed25519
peer-id-pq     = bstr .size 68            ; 0x81 0x80 0xC0 0x01 ‖ Ed25519-PK ‖ BLAKE2s-256(ML-KEM-ek)
root-id        = peer-id-classic / bstr .size 68   ; pq: 0x82 0x80 0xC0 0x01 ‖ Ed25519-PK ‖ BLAKE2s-256(ML-DSA-pk)
kem-ek         = bstr .size 1184
kem-ct         = bstr .size 1088
hash16         = bstr .size 16
multiaddr      = bstr                     ; multiaddr binaire
token-ref      = hash16
manifest-hash  = hash16

features = uint                           ; bits 0–1 : niveau de métadonnées 0–2 (3 invalide), sinon 0
pad      = bstr

hello-i = hello-i-classic / hello-i-pq
hello-r = hello-r-classic / hello-r-pq
hello-i-classic = [features, peer-id-classic, manifest-hash, ? [* token-ref], ? pad]
hello-r-classic = [features, manifest-hash, ? [* token-ref], ? pad]
; la liste et pad se distinguent par leur type ; à partir du niveau 1, les deux sont obligatoires (4)
hello-i-pq      = [features, peer-id-pq, manifest-hash, [* token-ref],
                   kem-ek, kem-ct-r: kem-ct / null, static-ek-i: kem-ek / null, ? pad]
hello-r-pq      = [features, manifest-hash, [* token-ref],
                   kem-ct, kem-ct-i: kem-ct / null, static-ek-r: kem-ek / null, ? pad]
; pq: kem-ek 1184 octets, kem-ct 1088 octets ; une valeur absente est CBOR null, un bstr vide
; ou d'une autre longueur est invalide. Récupération (4.1) : kem-ct-r = null et static-ek-i = null
; dans HELLO_I ; kem-ct-i = null et static-ek-r renseigné dans HELLO_R.

frame  = notify / call / item / done / error / credit / pad-frame
notify = [0, method: u53, args: [* any]]
call   = [1, id: u53, method: u53, args: [* any]]
item   = [2, id: u53, value: any]
done   = [3, id: u53, ? result: any]
error  = [4, id: u53, code: u53, ? message: tstr .size (0..1024)]
credit = [5, id: u53, n: u53]
u53    = 0..9007199254740991                ; 2^53 − 1 (5.4)
pad-frame = [6, bstr]

manifest = [* [name: tstr, id: 8..9007199254740991, kind: 0..4]]   ; noms uniques, triés strictement, non vides, sans $ initial

cose-sign1 = [protected: bstr, unprotected: {}, payload: bstr, signature: bstr .size 64]

address-record-payload = [peer-id, seq: 0..9007199254740991, [0*16 multiaddr],
                          ttl: 1..604800, ? static-ek: kem-ek]   ; sans static-ek ≤ 1 KB, déterministe (2)
update-payload         = [root: root-id, version: tstr, date: uint, notes: tstr,
                          files: {+ tstr => [url: tstr, sha256: bstr .size 32, size: uint]}]
                          ; signé comme une révocation, external_aad "alligator/2 update" (11.5)
revocation-payload     = [root: root-id, seq: uint, revocation-id: bstr .size 64,
                          until: uint]                     ; 0 = pour toujours (8.8)
; encodé de façon déterministe, seq et until ≤ 2^53−1, header unprotected vide (8.8)
; pq: révocation en COSE_Sign avec deux signatures (Ed25519, ML-DSA-65)

ticket-payload = [peer-id, [0*16 multiaddr], ? static-ek: kem-ek]   ; texte : "alg1" ‖ base32(cbor), déterministe, sans static-ek ≤ 1 KB (2)
invite-payload = [[peer-id, [0*16 multiaddr]], code: bstr .size 16, expires: uint, flags: uint, ? net: tstr .size (1..256)]
                 ; texte : "ali1" ‖ base32(cbor), déterministe, ≤ 1 KB, généré ≤ 300 caractères ; expires, flags ≤ 2^53−1 (2)

token-result = [token: bstr, ? seal: bstr .size 3309, ? root-pq-key: bstr .size 1952]   ; $token
invite-args   = [code: bstr .size 16, ? back: [root-id, token-result]]   ; $invite (7.1), depuis 0.84 ; back depuis 0.85
invite-result = [root-id, token-result, ? devices: [+ peer-id]]   ; $invite ; devices depuis 0.94
invite-renew-args   = [? token-ref]                           ; node.invite.renew (2), depuis 0.86
invite-renew-result = [root-id, token-result, ? devices: [+ peer-id]]   ; devices depuis 0.94
device-args   = [peer-id]          ; node.devices.revoke (75) → uint, .lost (76) et node.invite.gone (77) → null, depuis 0.94

; journal d'audit (9.3, 14.3) ; fichiers dans audit/ sous forme de séquence CBOR (11.4)
audit-entry = [time-ms: uint, kind: "forbidden" / "token" / "conn" / "rejected" / "invite" / "dropped",
               peer: bstr .size 16 / null, ip: tstr / null, detail: tstr]

; API d'administration, partie en lecture (11.1)
admin-status = {"version": tstr, "profile": "pq" / "classic", "metadata-level": 0..2,
                "peer-id": bstr, "uptime-s": uint, "connections": uint,
                ? "reach": "public" / "private" / "unknown",   ; 13.2, depuis 0.72
                ? "addresses": [* tstr],       ; adresses de son propre record sous forme textuelle
                ? "relays": [* {"address": tstr, "reserved": bool}],  ; 13.3, seulement avec "use", depuis 0.74
                ? "groups": [* tstr],          ; groupes de ses propres tokens (11.1), depuis 0.95
                ? "keep": [* {"peer": tstr, "state": peer-state, ? "retryInS": uint}]}  ; 13.1, seulement avec connect.keep, depuis 0.102
                                               ; retryInS seulement à l'état "backoff"
peer-state   = "idle" / "connecting" / "direct" / "relayed" / "punching" / "backoff" / "closing"   ; 13.1
peer-info    = {"peer-id": bstr, "address": tstr, "since": uint, "direction": "in" / "out",
                "open-calls": uint, ? "end": uint,     ; temps en ms ; "end" seulement avec live
                "via": "direct" / "relay", "keep": bool}  ; 13.1, ici depuis 0.102 ; keep : pair permanent

; API d'administration, partie en écriture (11.1)
group       = [name: tstr, methods: [* tstr], prefixes: [* tstr]]
root-scope  = {"prefixes": [* tstr], "groups": [* tstr]}  ; 8.12, depuis 0.96 (0.82–0.95 : {"id", "groups"})
root-info   = {"id": root-id, ? "scope": root-scope}    ; admin.roots.info
node-config = {"profile": "pq" / "classic", "mode": "closed" / "open", "listen": [* tstr],
               "announce": [0*16 tstr] / null, "local": tstr / false / null,
               "roots": [* (tstr / {"id": tstr, "scope": root-scope})],  ; objet depuis 0.96
               "access": tstr / null, "limits": {* tstr => uint},
               "metadata": 0..2, "adminRemote": bool,
               ? "trustGroupsFrom": [* tstr] / null,      ; depuis 0.95
               "mdns": {"answer": bool, "ask": bool},     ; depuis 0.100
               "connect": {"pkarr": bool, "lookup": bool, "punch": bool, "keep": [0*16 tstr]} / false,
                                                          ; depuis 0.100, keep et false depuis 0.102
               "pkarr": [0*8 tstr], "load": bool, "hw": hw / null,
               "nat": {"observe": bool, "dialback": bool, "punch": bool},
               "portMapping": bool, "relay": {"serve": bool, "use": [0*4 tstr]},   ; ces trois-là ici depuis 0.111
               "ws": {"origins": [* tstr], "trustedProxies": [* tstr],
                      "tls": {"cert": tstr, "key": tstr} / null},
               "proxy": tstr / false / null,
               "invite": {"groups": [1*16 tstr], "confirm": bool} / null}     ; valeurs comme en 11.4
; invitations chez l'invitant (2, 11.1, 11.4), depuis 0.83
invite-record = [code-hash: bstr .size 32, groups: [1*4 tstr], uses: uint, expires: uint,
                 valid-s: uint, flags: uint, anywhere: bool, created: uint,
                 label: tstr / null, net: tstr / null, [* invite-redemption]]
                ; fichier invites/<id>, déterministe ; temps en secondes Unix
invite-redemption = [peer: peer-id, time: uint, sas: uint, until: uint,
                     [* [token-bytes: bstr, ? seal: bstr]]]   ; rempli à partir de l'utilisation
invite-create = {"groups": [1*4 tstr], ? "uses": 1..100, ? "expiresS": 60..2592000,
                 ? "validS": 3600..7776000, ? "confirm": bool, ? "mutual": bool,
                 ? "device": bool, ? "net": bool, ? "anywhere": bool,
                 ? "label": tstr .size (0..64)}
invite-info = {"id": tstr, "groups": [* tstr], "uses": uint, "expires": uint,
               "valid-s": uint, "flags": uint, "anywhere": bool, "label": tstr / null,
               "created": uint, "redeemed": [* {"peer": peer-id, "time": uint,
               "until": uint, "sas": tstr}]}
invites-accept-result = {"peer": peer-id, "root": root-id, "ref": bstr .size 16,   ; depuis 0.84
                         "sas": tstr, "back": bool, "device": bool}                  ; depuis 0.85, device depuis 0.94
; appareils propres (2, 11.4), depuis 0.94 : fichier invites/devices, déterministe
invite-devices = [[* [peer-id, root-id, lost: bool, [* [op: 0..1, peer-id]]]],   ; op 0 révocation, 1 perdu
                  [* [contact: peer-id, lost: peer-id]]]                          ; encore à transmettre
invite-device-info = {"peer": peer-id, "root": root-id, "lost": bool, "waiting": uint}
invites-lost-result = {"revoked": uint, "waiting": uint}
invite-pending = {"id": tstr, "peer": peer-id, "label": tstr / null, "groups": [* tstr],
                  "sas": tstr, "since": uint, ? "end": uint}   ; depuis 0.85 ; ms ; "end" seulement avec live

; accès et effacement (14.4)
privacy-export = {"peer-id": bstr, "tokens": [* token-bundle], "log": [* audit-entry],
                  "connections": [* peer-info], "keys": [* bstr],
                  "invites": [* {"id": tstr, "label": tstr / null, "time": uint,
                                 "until": uint, "sas": tstr}]}     ; "invites" depuis 0.84
token-bundle   = [token-bytes: bstr, ? seal: bstr, ? root-pq-key: bstr]   ; comme $token
privacy-delete = {"deleted": {"tokens": uint, "keys": uint, "invites": uint},   ; "invites" depuis 0.84
                  "retained": {"log": uint, "log-until": uint / null, "revocations": uint,
                               "connections": uint}}

; méthodes du protocole (section 7.1)
goaway-args    = [? reason: uint]          ; $goaway (6.6), NOTIFY à 2^20 ; 0 fin, 1 inactivité, 2 en double,
                                           ; 3 limite, 4 directe ; absent ou inconnu comme 0 ; depuis 0.111
describe-result = {* tstr => description}
description    = {? "desc" => tstr, ? "usage" => tstr, ? "args" => schema,
                   ? "item" => schema, ? "input" => schema, ? "result" => schema,
                   ? "idempotent" => bool,
                   ? "needs" => needs,
                   ? "timeoutS" => 0..86400}
needs       = {? "must" => requirement, ? "should" => requirement, ? "important" => [* resource]}
            / {? "cpu" => 0..100, ? "ram" => uint, ? "net" => uint}      ; forme de 0.8 = "should"
requirement = {? "cpu" => {? "cores" => uint, ? "score" => uint, ? "free" => 0..100},
               ? "ram" => uint,
               ? "gpu" => {? "vram" => uint, ? "score" => uint, ? "api" => [* tstr], ? "free" => 0..100},
               ? "net" => {? "up" => uint, ? "down" => uint},
               ? "groups" => [+ tstr] / [+ [+ tstr]]}       ; 13.5, depuis 0.95
resource   = "cpu" / "gpu" / "ram" / "net"
schema = {"t" => "str" / "bytes" / "int" / "uint" / "float" / "bool" / "null" / "any"
               / "array" / "map" / "struct" / "tuple" / "enum" / "peer-id",
          ? "opt" => bool, ? "min" => int / float, ? "max" => int / float,
          ? "items" => schema, ? "fields" => {* tstr => schema}, ? "values" => schema,
          ? "elems" => [* schema], ? "enum" => [* any], ? "desc" => tstr}

; administration (section 11)
token-text = tstr                         ; "alt1" ‖ base32(cbor token-result)
root-file = {"v" => 1, "kdf" => ["argon2id", bstr .size 16, uint, uint, uint],
              "nonce" => bstr .size 24, "ct" => bstr}

; connexions (section 13)
hold-args      = []                                 ; node.conn.hold (13.1), aucun item, résultat null
relay-request  = [conn-id: uint, from: peer-id]      ; item de relay.reserve
punch-args     = [[* multiaddr]]                    ; nat.punch, le résultat a la même structure
load           = {"cpu" => 0..100, "ram" => uint, "net" => uint, "open" => uint, "max" => uint,
                  ? "gpu" => 0..100, ? "vram" => uint, ? "hw" => hw}
hw             = {? "cpu" => {"cores" => uint, "score" => uint}, ? "ram" => uint,
                  ? "gpu" => [* {"vram" => uint, "score" => uint, "api" => [* tstr]}],
                  ? "net" => {"up" => uint, "down" => uint}}
; adresse de relay : <multiaddr du relay>/alg-relay/<peer-id du relay>, code 0x300003

; workflows (section 12, facultatif)
flow = {"name" => tstr, "kind" => 0..3, ? "desc" => tstr,
        "args" => schema, "result" => schema, ? "item" => schema, ? "input" => schema,
        "steps" => {+ tstr => step}, "result-expr" => tstr, ? "layout" => any}
step = {"call" => [[+ peer-id], tstr], "args" => tstr, ? "if" => tstr, ? "each" => tstr,
        ? "out" => bool, ? "timeout-ms" => uint, ? "retry" => 0..5, ? "fallback" => tstr}
present-args    = [[* token-ref]]
```

## Annexe D : Modifications

### 0.110 → 0.111 (gestionnaire de connexions dans la spécification, PLANUNG 4f.9)

Décrit ce que fait le code en TS, Go et Rust depuis les étapes 4f.1 à 4f.7 :

- **6.4, 6.6, 7.1, annexe C** : `$goaway` (ID 2^20, `NOTIFY` avec motif 0–4) et code d’erreur
  `421` : un côté annonce qu’il n’accepte plus d’appels ; les appels en cours se terminent
  normalement, les nouveaux reçoivent `421`. La fermeture en douceur et l’arrêt du nœud
  commencent par là.
- **5, 9.2** : L’idle timeout envoie `$goaway` avec le motif 1 ; un `node.conn.hold` ouvert
  compte comme appel ouvert. `ERROR 421` en réponse à `$ping` est aussi un signe de vie.
- **5.2** : Les connexions directes l’emportent sur celles via un relay, celles par le réseau sur
  les connexions locales ; le transport local est hors de la règle. Démantèlement avec
  `$goaway` : fermeture immédiate une fois qu’il a été dit des deux côtés, sinon après 2 s de
  silence. Auparavant, une connexion en cours de démantèlement devait continuer à servir les
  appels entrants ; après son propre `$goaway`, un côté y répond désormais par `421`.
- **2** : Les sources de la découverte ne forment plus un ordre ; interrogation parcimonieuse via
  mDNS.
- **13.1** : Fonctions des bibliothèques, déroulement, sources, course avec des classes, partage
  de la connexion au relay, premier message `$manifest`, états. `nodeCall` répète exactement une
  fois et seulement après `421` ; auparavant, le gestionnaire pouvait aussi répéter les appels
  idempotents.
- **9.2** : `dials` et `dialsPerIp` précisés : les deux s’appliquent aussi avec
  `"connect": false` (ce que `dials` ne faisait pas jusqu’ici dans le code) ; contacter un relay
  n’occupe pas de place à part.
- **13.3, 13.4** : La connexion de la réservation vient du gestionnaire ; c’est le gestionnaire
  qui déclenche le hole punching, une application peut toujours le faire elle-même. TS aussi ne
  propose désormais `node.nat.punch` qu’avec une adresse TCP d’écoute, comme 13.4 l’exige.
- **13.5** : `closeBalancer` ferme en douceur ; `421` est toujours répété ailleurs et ne compte
  pas comme erreur. Si l’appel de test se termine sans rien dire du fournisseur, c’est l’appel
  suivant qui est l’appel de test (dans le code, le fournisseur restait auparavant en pause pour
  toujours).
- **11.4, annexe C** : `admin.config.get` indique désormais aussi `nat`, `portMapping` et
  `relay`, comme 11.4 l’exigeait déjà ; `node-config` complet.
- **13.2** : Ancien nom des méthodes rectifié (`nat.*`, `relay.*`).
- **1, 8.11, 13.3, A.5** : Les codes `0x300001` à `0x300003` de la plage à usage privé
  s’appliquent durablement ; leur enregistrement n’est plus prévu.
- **2, 9.6** : Précisé que les enregistrements d’adresses et les entrées pkarr ne sont signés
  qu’avec Ed25519, même dans le profil `pq`, et pourquoi.
- **1, 4.1** : Pourquoi la forme textuelle du peer ID n’a pas de somme de contrôle ; si la clé
  récupérée ne correspond pas au peer ID, c’est une erreur distincte pour l’application.
- `vectors/config.json` compte désormais 164 cas (nouveau : bornes de `mdns`, de `connect` et des
  limites), `vectors/balance.json` 7 déroulements pour les pannes et 40 réponses pour la
  répétition (`421`).

### 0.109 → 0.110 (créer des projets, PLANUNG PN1)

- **11.4** : Si le fichier de seed manque, le nœud le crée lui-même au démarrage et signale
  `newKey` (`LoadedNode` et `RunningNode` en TS, Go et Rust, un test par langage). Auparavant,
  c’était une erreur.
- **11** : `newKey` dans la ligne de démarrage des engines ; `alligator new
  project|network|service` et `alligator dev`.

### 0.108 → 0.109 (changement de réseau, PLANUNG 4f.7)

- **13.1** : Changement de réseau : lire les interfaces toutes les 30 s sans trafic réseau ; un
  changement (autre ensemble, confirmé à la lecture suivante, ou toutes les connexions directes
  perdues en l’espace de 5 s) entraîne un nouveau record avec un `seq` plus élevé, une nouvelle
  vérification de la joignabilité, reprend immédiatement pkarr, les réservations et les pairs
  permanents, et remet tous les temps d’attente à leur valeur de départ. Période de blocage
  de 60 s à 30 min contre l’instabilité.
- **13.1** : Un changement de réseau annule le temps d’attente vers un pair. **13.2** : Après un
  changement de réseau, le nœud vérifie immédiatement sa joignabilité. **11.4** (`mdns.ask`) :
  Après un changement de réseau, mDNS recherche de nouveau immédiatement les pairs restés sans
  réponse.

### 0.107 → 0.108 (direct plutôt que relay, PLANUNG 4f.6)

- **2, 13.1** : Si un chemin via un relay l’emporte, les tentatives directes déjà lancées se
  poursuivent jusqu’à leur échéance de handshake ; un succès tardif est préféré, la connexion via
  le relay se termine par `$goaway` (motif 4).
- **13.1, 13.4** : Le gestionnaire lance de lui-même le hole punching quand la connexion préférée
  passe par un relay et que le nœud en est l’initiateur. Après un échec, pause de 30 min, doublée
  jusqu’à 24 h ; avec les pairs permanents, il réessaie ensuite de lui-même ; un changement de
  réseau et un succès remettent la pause à sa valeur de départ.
- **11.4** : `connect.punch` (par défaut `true` ; n’agit qu’avec `"nat": {"punch": true}`).
  `vectors/config.json` compte désormais 152 cas.

### 0.106 → 0.107 (invitations dans la commande, PLANUNG BA8)

- **2** : Les adresses d’une nouvelle invitation contiennent, après celles du record, les
  adresses d’écoute auxquelles le nœud est lié, sauf `0.0.0.0` et `::`, sans doublons ; un nœud
  sur 127.0.0.1 ou dans le LAN n’a plus besoin d’`announce` pour cela. Identique en TS, Go et Rust
  (`listenMultiaddrs` / `ListenMultiaddrs` / `listen_multiaddrs`, un test par langage).
- **11.1** : `admin.config.set` accepte `invite` (map) ; comme pour `limits`, seules les clés
  indiquées changent. Schéma dans `vectors/schema.json` et dans les trois langages.
- **11** : `node call … --peer … --as <node.json>` appelle avec l’identité et les tokens détenus
  de ce nœud.

### 0.105 → 0.106 (engines et annulation dans la commande, PLANUNG BA5, BA6, BA9)

- **11** : `alligator run` transmet toutes les lignes de l’engine sauf la ligne de démarrage, y
  compris `console.log` des modules ; sans ligne de démarrage au bout de 15 s, une remarque ;
  texte de démarrage selon la provenance (nœud intégré, modules, programme) ; Ctrl+C signale
  « nœud arrêté », un second Ctrl+C arrête immédiatement l’engine.
- **11** : Ctrl+C pendant `node call` envoie CANCEL (499) et termine proprement ; un second
  termine immédiatement.

### 0.104 → 0.105 (rapport de charge sans ses propres requêtes, PLANUNG BA7)

- **13.5** : `open` dans `node.load.get` et `node.load.watch` ne compte plus que les appels
  entrants en cours destinés à l’application. Auparavant comptaient aussi la requête elle-même,
  chaque `node.load.watch` ouvert et les holds, si bien qu’un nœud qui signale sa charge passait,
  en mode `cost`, derrière les nœuds sans rapport. Identique en TS, Go et Rust, avec un test par
  langage. La formule reste : sans rapport, `cpu = 50` s’applique toujours ; un nœud qui signale
  sa charge, avec au moins 50 % de CPU libre et sans appels ouverts, est ainsi à égalité ou
  devant.

### 0.103 → 0.104 (cibles, messages et sortie de la commande, PLANUNG BA2–BA4)

- **11** : Sans cible, `alligator node …` prend la cible mémorisée, sinon le `node.json` du
  dossier de travail ; `--node` accepte aussi un dossier. Un ticket remplace l’identifiant de
  pair et l’adresse (`--peer alg1…`, `node connect <ticket>`, `token issue <ticket>`), le profil
  découle de l’identifiant de pair. `alligator --version`.
- **11** : « Aucun nœud en cours d’exécution » au lieu d’une erreur de handshake quand personne
  n’écoute à l’adresse (Rust : nouvelle variante `TransportError::Unreachable` pour un pipe ou un
  socket absent et pour TCP refusé) ; explications pour les codes 403, 404, 429, 499, 502, 503,
  504 ; renvoi à `--file` quand le fichier du root manque ; les adresses transformées par Git Bash
  sont refusées avec une remarque.
- **11** : Heures et adresses lisibles, `node methods --own`, méthodes de protocole par leur nom
  dans `node call`, tableau aligné de `--candidates` avec des identifiants de pair abrégés.
- **7.2, annexe C** : Les descriptions de `node.conn.hold`, `node.invite.renew`,
  `node.devices.revoke`, `node.devices.lost` et `node.invite.gone` sans numéros de PLANUNG,
  identiques en TS, Go et Rust (un test par langage via `$describe`).

### 0.102 → 0.103 (paquet npm avec JavaScript, PLANUNG BA1)

- **A.1** : Le paquet npm `alligator` livre du JavaScript avec `.d.ts` depuis `dist/`
  (`npm run build` avec `tsc` ; `npm pack` et `npm publish` construisent d’eux-mêmes via
  `prepack`). `exports` renvoie à ces fichiers avec `alligator`, `alligator/browser` et
  `alligator/bin/node`, `files` ne prend qu’eux, le README et les licences. Raison : Node.js ne
  retire pas les types dans les fichiers sous `node_modules`
  (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`) ; installé depuis le registre, le paquet ne
  fonctionnait pas jusqu’ici. Le développement, les tests et les exemples restent sans étape de
  build.

### 0.101 → 0.102 (pairs permanents, PLANUNG 4f.5)

- **13.1** : Le gestionnaire établit au démarrage les pairs permanents de `connect.keep`, les
  maintient et les rétablit de lui-même après une perte (1 s ±20 %, après un `$goaway`
  immédiatement, après un échec ou un `$goaway` dû à une limite après le temps d’attente).
  Nouvelle méthode `node.conn.hold` (ID 82, kind 2, sans droit) : maintient la connexion
  ouverte sans octets, se termine par `$goaway`. `"connect": false` désactive la recherche.
  Les réservations auprès des relais prennent leur connexion dans le gestionnaire.
- **5** : Un `node.conn.hold` ouvert ne déclenche pas de `$ping`.
- **9.2, 11.4** : Nouvelle limite `limits.holds` (256, 0–65 536). `connect` a `keep`
  (au plus 16 peer-ID ou tickets, aucun peer-ID en double, pas le sien) ;
  `"connect": false` reste `false` dans la configuration vérifiée (auparavant l’objet avec
  les deux parties désactivées). `vectors/config.json` compte désormais 150 cas.
- **11.1, annexe C** : `admin.status` avec `keep` (pair, état, `retryInS`), seulement avec
  `connect.keep` ; `peer-info` avec `via` et `keep`.

### 0.100 → 0.101 (temps d’attente et limites du gestionnaire de connexions, PLANUNG 4f.4)

- **13.1** : Pendant le temps d’attente qui suit un établissement échoué, l’erreur `backoff`
  arrive aussitôt avec le temps restant, sans trafic réseau. De nouvelles indications
  l’annulent : une nouvelle adresse de l’application ou un record avec un `seq` plus élevé.
- **9.2, 11.4** : Nouvelles limites `limits.dials` (8, 1–256), `limits.dialsPerIp` (10,
  1–1000) et `limits.keyFetchesPerIp` (10, 1–10 000) ; `vectors/config.json` compte
  désormais 141 cas. Les connexions propres comptent pour `connections` et
  `connectionsPerPeer` ; quand l’une est atteinte, le nœud n’établit pas de connexion (erreur
  `limit`). La limite de récupération de clés statiques par IP (10 par minute) est désormais
  mise en œuvre (PLANUNG Q9).
- **9.3** : Entrée `rejected` avec `keyFetch` quand une récupération de clés statiques dépasse
  la limite par IP.

### 0.99 → 0.100 (trouver des adresses, PLANUNG 4f.3)

- **11.4, 14.2** : `mdns` est un objet `{"answer", "ask"}` (toujours aussi `true`/`false`) et
  **désactivé par défaut** (auparavant `true` ; décision de l’utilisateur sur VM22, en 14.2
  parmi les réglages par défaut). `ask` avec le niveau de métadonnées 2 est une erreur
  `conflict`. Nouvelle clé `connect` avec `pkarr` et `lookup` (les deux activés par défaut).
  `admin.config.get` montre les deux comme objet ; `vectors/config.json` compte désormais
  138 cas.
- **8.3, 7.1** : Contradiction corrigée : 7.1 exige le droit `$lookup` pour les records de
  tiers, mais 8.3 n’autorisait pas de `$` dans les noms, et les noms de méthode avec `$` ne
  donnaient aucun fact (8.5). Ainsi, personne n’obtenait jamais de records de tiers par le
  réseau. Désormais, `$lookup` est le seul nom avec `$` autorisé dans `right` et dans les
  restrictions.
- Lors de l’établissement des connexions : les connexions via le transport local (11.1) sont
  hors de la règle de 5.2. Le nœud n’en ferme aucune parce qu’une connexion réseau de la même
  identité s’ajoute, et préfère une connexion réseau tant qu’il y en a une (PLANUNG 4f.3,
  constat 4 de 4c.8). Le texte de 5.2 suit avec 4f.9.

### 0.98 → 0.99 (rechargement des certificats selon le contenu, PLANUNG ZBB6 ; nom de la crate de commande, PUB1)

- **3.1** : Le certificat et la clé d’un serveur WebSocket avec TLS sont considérés comme
  modifiés lorsque leur contenu a changé, et non leur date de modification. Les copies
  conservent la date de leur source (`cp -p`, `rsync -t`, copie sous Windows), et la date a des
  pas grossiers ; une nouvelle paire avec une date ancienne n’était auparavant jamais chargée.
  Les trois implémentations comparent avant chaque handshake le contenu des deux fichiers avec
  le dernier contenu lu ; une paire qui ne se charge pas n’est réessayée qu’après la
  modification suivante.
- Seulement un nom, pas de protocole : la crate de la commande s’appelle `alligator-is-cli`
  (auparavant `alligator-cli`), afin que les deux crates commencent par `alligator-is`. Le
  programme s’appelle toujours `alligator` ; on l’installe avec
  `cargo install alligator-is-cli`.

### 0.97 → 0.98 (noms des paquets pour la publication, PLANUNG PUB1)

- Seulement des noms, pas de protocole : le module Go s’appelle `alligator.is/go` (le paquet
  toujours `alligator`), le paquet npm `alligator` (auparavant `@alligator/core`, l’engine
  Node.js `alligator/bin/node`), la crate Rust `alligator-is` (dans le code toujours
  `alligator`, car `alligator` est déjà pris sur crates.io) ; la commande reste la crate
  `alligator-cli` avec le programme `alligator`. Les entrées antérieures citent les anciens
  noms.
- Versions : le paquet npm et les crates commencent à 2.0.0 (il existe déjà sur npm des
  versions 1.x du prédécesseur), d’ici là `2.0.0-alpha.0` ; le module Go reste en v0 (à partir
  de v2, le chemin aurait besoin de `/v2`).
- Fichiers de licence également dans `js/`, `rust/` et `cli/` (npm et crates.io n’empaquettent
  que le dossier du paquet).

### 0.96 → 0.97 (tokens par pair, PLANUNG EL26)

- **8.7** : Sélection de ses propres tokens par pair pour HELLO_I, HELLO_R, `$token` et
  `$present` : d’abord ceux qui lui sont liés (`held/<ref>.from`), puis les non liés, jamais
  ceux qui ne sont liés qu’à d’autres nœuds, au plus 8 ; vers le relay, la sélection pour le
  relay.
- **11.1** : `admin.tokens.put` ne présente un nouveau token que sur les connexions à la
  sélection desquelles il appartient.
- **A.5** : Vérification « tokens par pair ».

### 0.95 → 0.96 (portée par root, unifiée avec les roots avec portée de 4c.2)

- **8.12** (nouveau) : Portée par root composée de préfixes de méthodes et de groupes.
  `prefixes` ne limitent que les droits directs, les groupes de la portée accordent leurs
  droits issus de `access.datalog` pour toute méthode sauf `admin.*` ; décision dans le code,
  groupes comme constantes dans les policies, jamais de méthodes de prise de contrôle,
  `admin.*` uniquement avec un préfixe qui commence par `admin.` ; admission inchangée, effet
  immédiat, local uniquement (PLANUNG BR1–BR12, ZB1).
- **8.5** : Les roots avec portée de 0.82 (`{"id", "groups"}`, facts `allowed_group`)
  sont supprimés : un token pouvait apporter lui-même `allowed_group`. Le root d’invitation et
  les roots de ses propres appareils figurent désormais avec
  `{"prefixes": [], "groups": invite.groups}` (2, 8.12).
- **8.1, 8.4, 8.10** : Renvois à 8.12. **13.5** : Groupes uniquement dans la portée ; les roots
  avec portée ne comptent pas pour l’avertissement « plusieurs roots ».
- **11.1** : `admin.roots.info` (83) et `admin.roots.scope` (84) ; `admin.roots.add` avec une
  portée facultative pour un nouveau root au lieu de `groups` ; `admin.roots.ls` de nouveau
  uniquement les Root-ID ; protection contre la prise de contrôle pour les roots avec portée.
- **11.4** : `roots` avec des objets `{"id", "scope"}` et leurs erreurs ; la forme de 0.82
  est une erreur.
- **Annexe B, C** : `authorizer.json` (déroulements avec `scopes` et étape `scope`, le token
  avec `allowed_group` n’atteint rien), `config.json`, `schema.json` ; `root-scope`,
  `root-info`, `node-config.roots`.
- **A.5** : Vérification « portée par root ».

### 0.94 → 0.95 (groupes et zones, étape 4e.6)

- **13.5** : `groups` dans le besoin (forme simple et forme Et), preuve uniquement à partir des
  tokens d’un root de l’appelant, cache de 60 s, `trustGroupsFrom`, `must` par défaut du
  distributeur, pas de repli, raison `groups`, commande (`--group`, `--root`,
  `--trust-groups-from`) et application (zones).
- **7.1, 8.4** : Les groupes également comme preuve vis-à-vis de l’appelant ; un nom, une
  signification dans le réseau.
- **8.7** : Les deux côtés présentent leurs tokens, le répondeur dans HELLO_R.
- **11.1** : `admin.status.groups` ; `admin.config.set` avec `trustGroupsFrom` ; nouveau token
  après `admin.tokens.put` avec `$present` sur les connexions ouvertes.
- **11.4** : `trustGroupsFrom`. **14.2** : Groupes uniquement en live.
- **Annexe C** : `requirement.groups`, `admin-status.groups`, `node-config.trustGroupsFrom`.
- **A.5** : Vérification 4e.6.

### 0.93 → 0.94 (phase 4c, étape 4c.6b)

- **2** : Appareils propres : bit `device` avec échange des roots, `devices` dans les
  résultats, renouvellement auprès d’un autre appareil, révocation commune, « appareil perdu »
  (PLANUNG EL23–EL25, IG1–IG13).
- **7.1** : `node.devices.revoke`, `.lost` et `node.invite.gone` (ID 75–77) sous les préfixes
  du nœud. **8.10** : les appareils propres et les nœuds invitants sont admis.
  **13.2** : les trois sans droit propre.
- **11.1** : `admin.invites.lost` (78) et `.devices` (79) ; `.accept` avec `device`.
  **11.4** : `invites/devices`, lignes `devices` et `lost` dans `.from`.
- **Annexe B, C** : `schema.json` avec les deux nouvelles descriptions (27) ; `invite-result`
  et `invite-renew-result` avec `devices`, `device-args`, `invite-devices`,
  `invite-device-info`, `invites-lost-result`.
- **A.2, A.5** : 4c.6b mis en œuvre.

### 0.92 → 0.93 (bibliothèque navigateur, PLANUNG WS.8)

- **3.1** : En cas d’erreur, les navigateurs ferment avec Close 1000 ou sans code, car les
  scripts ne peuvent pas envoyer d’autres codes ni fermer brutalement TCP ; le nœud traite
  chaque frame Close comme une fin. Contre-pression à l’envoi précisée : les messages attendent
  tant que plus de 256 Ko se trouvent dans `bufferedAmount`, la fin propre les suit.
  Distribution avec une import map pour `@noble/*` (PLANUNG WSB23, WSB24).
- **A.1** : `npm run build:browser` produit les fichiers `.js`.

### 0.91 → 0.92 (proxy lors de la composition dans les trois langages, PLANUNG WS.7b)

- **3.1** : Règles pour le proxy HTTP lors de la composition : quelle variable d’environnement
  pour quelle forme, forme de la valeur, `NO_PROXY`, loopback toujours en direct, `CONNECT` et
  erreur en cas de refus, à quoi cela s’applique.

### 0.90 → 0.91 (TLS pour WebSocket dans les trois langages, proxy vérifié, PLANUNG WS.7)

- **3.1** : Derrière un proxy de confiance, `address` dans `admin.peers` n’est que l’IP du
  client, sans port. Le certificat d’écoute est contrôlé avant chaque handshake TLS pour
  détecter une modification ; une paire écrite de façon incomplète laisse l’ancienne en vigueur
  (PLANUNG WSB11, WSB17).
- **A.3** : Versions des crates Rust pour TLS et pour SHA-1 ; `rustls` avec le fournisseur
  `ring`, que `rustls` marque comme obsolète (PLANUNG WSB16).

### 0.89 → 0.90 (WebSocket vérifié entre les langages, PLANUNG WS.6)

- **11** : La ligne de démarrage des engines indique dans `webSockets` les URL des
  listeners WebSocket (`ws://host:port/pfad`), `alligator run` les affiche comme les
  adresses TCP (PLANUNG WSB12).

### 0.88 → 0.89 (WebSocket mis en œuvre en TS, PLANUNG WS.3)

- **3.1** : Derrière un proxy de `ws.trustedProxies`, une connexion ne compte dans les limites
  qu’à partir de l’en-tête (avant cela, l’IP du client est inconnue) ; après une requête
  refusée, le serveur DEVRAIT encore lire pendant au plus 1 s avant de fermer (PLANUNG WSB7,
  WSB8).

### 0.87 → 0.88 (WebSocket : adresses et configuration mises en œuvre, PLANUNG WS.2)

- **11.4** : `ws.origins`, `ws.trustedProxies` et `proxy` précisés : hôte comme en 2, port
  1–65535 et longueur de préfixe sans zéro initial, entrées comparées en tant que texte,
  `proxy` sans utilisateur ni chemin, `ws.tls.cert`/`.key` non vides ; `conflict` figure sur
  l’entrée `listen` avec `/tls/ws` ou `/wss` (PLANUNG WSB3).
- **A.5** : Les vecteurs sont là : `multiaddr.json` (nouveau champ `ws` : réseau et URL selon
  3.1), `config.json` (`listen` avec WebSocket, `ws`, `proxy`), `fuzz-corpus.json` (nouvelle
  cible `multiaddr`, cible de fuzzing Go `FuzzMultiaddr`) ; le point est réglé.

### 0.86 → 0.87 (transport WebSocket fixé, PLANUNG WS.0)

- **2** : Composants multiaddr `tls` (`0x01c0`), `ws` (`0x01dd`), `http-path` (`0x01e1`) avec
  des règles d’ordre ; `/wss` uniquement comme forme abrégée dans le texte, inconnu en
  binaire ; sont composables `…/tcp/<port>/ws` et `…/tcp/<port>/tls/ws` avec un `http-path`
  facultatif, également avant `alg-relay` (PLANUNG WS1–WS5).
- **3.1** (nouveau) : WebSocket : TLS uniquement là où c’est nécessaire ; URL, upgrade, aucune
  extension et aucun sous-protocole, découpage en frames, masquage, origin, durées, ping,
  fermeture, contre-pression, proxys, TLS à la composition et à l’écoute, proxy `CONNECT`,
  identité du navigateur sans clé root (PLANUNG WS6–WS21, F2–F10).
- **4, 5.3, 9.2, 13.2** : Ping selon 3.1 ; camouflage via `/tls/ws` avec une remarque sur le
  double chiffrement ; upgrade dans la durée du handshake ; IP derrière des proxys de
  confiance ; `node.nat.observed` derrière un proxy `null`.
- **11.4** : `listen` avec `/ws`, `/tls/ws`, `/http-path` ; nouvelles clés `ws` (`origins`,
  `trustedProxies`, `tls`) et `proxy`.
- **A.1, A.2, A.3, A.5** : Transport tranché ; sous-ensemble WebSocket propre dans les trois
  langages, Rust avec `sha1` et `rustls` et leurs accessoires (PLANUNG F1) ; vecteurs avec WS.2.

### 0.85 → 0.86 (phase 4c, étape 4c.6)

- **2** : Renouvellement avec `node.invite.renew` (ID 66) dans le dernier tiers de la durée de
  validité, les deux tokens lors de l’utilisation de l’invitation, renouvellement automatique
  chez B (PLANUNG EL17, IR1–IR6).
- **7.1** : `node.invite.renew` sous les préfixes du nœud. **13.2** : sans droit propre,
  comme `node.nat.*`.
- **11.1** : `admin.tokens.remove` supprime aussi `.from`. **11.4** : `held/<token-ref>.from`.
- **Annexe C** : `invite-renew-args`, `invite-renew-result`. Annexe B inchangée.
- **A.2, A.5** : 4c.6 mis en œuvre.

### 0.84 → 0.85 (phase 4c, étape 4c.5)

- **2** : Confirmation par un humain avec un nombre de comparaison des deux côtés et une
  contre-invitation avec `back` (PLANUNG EL14, EL15, IC1–IC7).
- **7.1** : `back` est `[root-id, token-result]` ; nouveaux messages (IC1, IC7).
- **11.1** : `admin.invites.pending` (71) et `.confirm` (72) ; `.accept` avec `back-groups`,
  résultat avec `sas` et `back` (EL21, IC3, IC5, IC6).
- **Annexe B, C** : `schema.json` étendu ; `invite-args`, `invites-accept-result`,
  `invite-pending`.
- **A.2, A.5** : 4c.5 mis en œuvre.

### 0.83 → 0.84 (phase 4c, étape 4c.4)

- **2** : Utilisation de l’invitation chez A, acceptation chez B avec sa propre vérification du
  token, révocation d’une utilisation (PLANUNG EL9–EL12, EL16, EL18, IE1–IE10).
- **7, 7.1** : `$invite` avec l’ID 7 ; les ID 2^20 à 2^21 − 1 appartiennent au protocole
  (EL22, IE13).
- **8.10** : `$invite` avant l’admission ; l’échéance est suspendue pendant l’utilisation de
  l’invitation (EL12, IE6).
- **9.2** : Freins pour `$invite` (EL11, IE2). **9.3** : L’audit `invite` est écrit.
- **11.1** : `admin.tokens.put` avec `root-id`, `admin.invites.revoke` (70) et `.accept`
  (73) (EL21, IE9–IE11). **11.4** : `held/<token-ref>.root`.
- **14.4** : Utilisations d’invitations dans l’accès et l’effacement (EL19, IE12).
- **Annexe B, C** : `manifest.json` et `schema.json` étendus ; `invite-args`,
  `invite-result`, `invites-accept-result`, `privacy-export` et `privacy-delete` avec
  `invites`.
- **A.2, A.5** : 4c.4 mis en œuvre.

### 0.82 → 0.83 (phase 4c, étape 4c.3)

- **2** : Invitations chez l’invitant : root d’invitation dans `invites/root.seed` avec la
  portée `invite.groups`, création, enregistrement sans le code, contenu du token, révocation
  par le root d’invitation (PLANUNG EL2, EL4, EL5, EL13, EL18, IA1–IA9).
- **9.3** : Type d’audit `invite`.
- **11.1** : `admin.invites.ls`, `.create`, `.remove`, `.root` (ID 67, 68, 69, 74).
- **11.4** : Clé `invite` ; dossier `invites/` ; le démarrage charge le root d’invitation avant
  `revocations/`.
- **Annexe B, C** : `invite.json` (`records`, `invalid_records`), `config.json`,
  `schema.json`, `audit.json` étendus ; `invite-record`, `invite-redemption`,
  `invite-create`, `invite-info`, `node-config` avec `invite`, `audit-entry` avec `invite`.
- **A.2, A.5** : 4c.3 mis en œuvre.

### 0.81 → 0.82 (phase 4c, étape 4c.2)

- **8.5** : Roots avec portée : pour leurs tokens, uniquement les policies de groupe avec
  `allowed_group`, pas de `right`/`right_prefix`, jamais `admin.*` (PLANUNG EL3, RB1–RB4).
- **11.1** : `admin.roots.add` avec un troisième argument `groups`, `root-pq-key` peut être
  `null` ; `admin.roots.ls` renvoie `root-scope` pour les roots avec portée.
- **11.4** : Les entrées de `roots` peuvent être des objets `{"id", "groups"}`, avec des
  chemins d’erreur.
- **Annexe B, C** : `authorizer.json`, `config.json`, `schema.json` étendus ; `root-scope`,
  `node-config` avec des objets dans `roots`.
- **A.2, A.5** : 4c.2 mis en œuvre.

### 0.80 → 0.81 (phase 4c, étape 4c.1)

- **2** : Invitation `ali1…` : format, forme stricte, au plus 300 caractères à la génération,
  sélection des adresses, lien, `code-hash`, `id` et nombre de comparaison (PLANUNG EL5–EL8,
  EL14, IV1–IV5).
- **Annexe B, C** : `vectors/invite.json`, `invite-payload`.
- **A.2, A.5** : 4c.1 mis en œuvre.

### 0.79 → 0.80 (phase 4b, étape 4b.7)

- **A.2, A.5** : 4b.7 mis en œuvre, phase 4b recettée : octets et temps jusqu’à la connexion
  via le relay et jusqu’à la connexion directe dans les 14 scénarios avec hole punching
  (PLANUNG AM1–AM6) ; pilote `nattest` avec `measure`, compteurs avec `iptables` dans l’espace
  de noms de A.

### 0.78 → 0.79 (phase 4b, étape 4b.6c)

- **11.4, 13.4** : `/ip6/::/…` écoute uniquement en IPv6, `/ip4/0.0.0.0/…` uniquement en IPv4,
  dans les trois langages et aussi sans hole punching ; les deux familles avec deux entrées
  (PLANUNG J1).
- **13.2** : Candidats uniquement avec des ports de la même famille (J6) ; pour chaque
  candidat, uniquement des assistants qui voient le nœud depuis son IP, au moins 2, sinon non
  vérifié ; `private` uniquement avec au moins un candidat vérifié (J5). Port mapping
  uniquement IPv4, pas d’ouverture automatique pour IPv6 (J4).
- **13.4** : IPv6 derrière un pare-feu de routeur sans NAT : candidats, adresses privacy,
  familles mélangées (J2, J3, J7).
- **A.2, A.5** : 4b.6c mis en œuvre ; environnement Docker avec IPv6. Constat ouvert sur B7 et
  8.10 : un initiateur de connexion qui reste muet après le handshake est déconnecté après
  10 s (A.5).

### 0.77 → 0.78 (phase 4b, étape 4b.6d)

- **11.4, 13.2, 13.4** : `nat` également individuellement : `{"observe", "dialback", "punch"}`,
  entrées absentes `true` ; `true`/`false` commutent tout (PLANUNG Y1–Y5). Sans `punch`, pas
  de hole punching ni de port partagé.
- **A.2, A.5** : 4b.6d mis en œuvre ; 4 nouveaux vecteurs de configuration.

### 0.76 → 0.77 (phase 4b, étape 4b.6b)

- **13.4** : Mode de composition pure pour les implémentations sans port partagé (TS) : port
  propre X sans listener, adresse publique via une sonde depuis X, candidats d’abord avec X,
  nouvelle tentative après RST, l’un après l’autre sous Windows (PLANUNG X1–X7) ;
  `nodeHolePunch`.
- **A.2, A.5** : 4b.6b mis en œuvre ; vérification dans Docker avec TS des deux côtés.

### 0.75 → 0.76 (phase 4b, étape 4b.6)

- **8.10** : Les propres connexions sortantes ne sont pas fermées après l’échéance ; le
  pair non admis reçoit `403`.
- **11.4** : `portMapping`.
- **13.2** : Port mapping via UPnP-IGD avec durée, renouvellement et suppression (PLANUNG D7).
- **13.4** : B demande son IP publique avant de répondre (D5) ; `node.nat.sync` sans droit
  aussi en tant que `NOTIFY` ; écoute sur `0.0.0.0` uniquement en IPv4 ; composition avec sa
  propre identité (`node_dial`, `NodeDial`, `nodeDial`) ; TS plus tard avec un mode de
  composition pure (4b.6b).
- **A.2, A.3, A.5** : 4b.6 mis en œuvre ; bibliothèques ; vérification dans Docker avec un
  vrai NAT.

### 0.74 → 0.75 (phase 4b, étape 4b.5)

- **13.4** : Hole punching précisé : ID, rôles, qui gagne, règles pour les candidats,
  limites, uniquement via un relay, déclenchement, Windows (PLANUNG P1–P9).
- **A.2, A.5** : 4b.5 mis en œuvre (Go, Rust ; TS sans) ; vérification.

### 0.73 → 0.74 (phase 4b, étape 4b.4)

- **2** : Les adresses de relay sont composables, après toutes les adresses directes.
- **13.3** : Confirmation comme premier item de `node.relay.reserve` ; « utiliser des relays » :
  quand réserver, renouveler, record, composition (PLANUNG U1–U8).
- **11.4** : `relay.use`.
- **Annexe C** : `admin-status` avec `relays`.
- **A.2, A.5** : 4b.4 mis en œuvre ; vérification.

### 0.72 → 0.73 (phase 4b, étape 4b.3)

- **13.3** : Relay précisé : activation avec `"relay": {"serve": true}`, ID 63–65,
  réservation par Peer-ID, codes d’erreur, retransmission, flux d’octets avec un item vide
  comme fin d’un sens, connexion interne sans IP (PLANUNG R1–R9).
- **11.4** : Clé `relay`.
- **A.2, A.5** : 4b.3 mis en œuvre ; vérification.

### 0.71 → 0.72 (phase 4b, étape 4b.2)

- **13.2** : Joignabilité précisée : assistants, candidats, majorité, état, record
  (PLANUNG E1–E4). Rappel : 4 par minute et par appelant, la même adresse 1 fois (E6).
- **9.1, 9.2** : Limite pour `node.nat.dialback` ajustée.
- **Annexe C** : `admin-status` avec `reach` et `addresses`.
- **A.2, A.5** : 4b.2 mis en œuvre ; le port mapping arrive avec l’environnement de test
  (4b.6, E7).

### 0.70 → 0.71 (phase 4b, étape 4b.1)

- **13.2–13.4** : Les méthodes s’appellent `node.nat.*` et `node.relay.*` (préfixe du nœud,
  7.1 ; PLANUNG N1). `node.nat.observed` (ID 59) et `node.nat.dialback` (ID 60) définis
  précisément : forme de l’adresse, `null` sur le transport local, uniquement `ip4`/`ip6` avec
  `tcp`, échéance de 5 s, vérifications avant le comptage.
- **9.2** : au plus 4 rappels simultanés.
- **11.4** : Clé `nat` (valeur par défaut `true`).
- **A.2, A.5** : 4b.1 mis en œuvre ; vérification.

### 0.69 → 0.70 (vivacité)

- **4** : Vivacité normative : keepalive des deux côtés, durée maximale pour les appels et
  NOTIFY, échéance pour un envoi bloqué uniquement avec `timeoutS` (pause autorisée), `$ping`
  lorsqu’il y a des appels ouverts et plus de place parmi ses propres appels, également avant
  l’admission.
- **6.4, 7.1** : `504` et `$ping` ne sont plus « prévus ».
- **7.2** : `timeoutS` dans `$describe`.
- **9.2, 11.4** : Limite `handlerTimeoutS`.
- **A.2, A.5** : Vivacité mise en œuvre ; vérification.

### 0.68 → 0.69 (fermeture en douceur)

- **6.6** nouveau : fermeture en douceur (vider la file d’attente, fermer le sens d’émission,
  attendre la fin du côté distant, échéance) ; un named pipe se ferme entièrement après avoir
  été vidé.
- **11** : `node call` ferme en douceur au lieu d’un `$describe` après un notify.
- **A.5** : Vérification.

### 0.67 → 0.68 (flux dans la commande)

- **11** : `alligator node call` selon le type : notify, source, sink et duplex avec `--in` et
  `--out`, également avec `--balance`.
- **A.5** : Vérification.

### 0.66 → 0.67 (application, étape 4e.5)

- **13.5** : `onChoose` ; candidats et charge dans l’application.
- **A.5** : Vérification 4e.5.

### 0.65 → 0.66 (commande et interop, étape 4e.4)

- **13.5** : `alligator node call --balance` et `--candidates` ; `providerState`.
- **A.5** : Vérification 4e.4 (interop entre trois langages, commande).

### 0.64 → 0.65 (appels distribués, étape 4e.3)

- **7.1** : Un nom n’est pas une preuve de provenance ; lors de la répartition de charge,
  uniquement des fournisseurs admis.
- **13.5** : Appels distribués dans les bibliothèques (fonctions, options, provenance de
  `needs` et `idempotent`, RTT, premier message, `only`) ; nouvelle tentative pour les flux
  précisée.
- **A.5** : Vérification 4e.3.

### 0.63 → 0.64 (rapports de charge, étape 4e.2)

- **7.1** : Les préfixes `admin.` et `node.` appartiennent au nœud ; les méthodes propres ne
  doivent pas commencer ainsi.
- **13.5** : Les rapports de charge s’appellent `node.load.get` et `node.load.watch`
  (auparavant `load.get` et `load.watch`), afin que `load` reste un nom libre pour les
  applications.
- **13.5** : ID 57 et 58 par défaut ; `ram` et `net` dans `load` facultatifs ; mesure,
  arrondi et moment où `node.load.watch` émet, précisés ; droits pour `node.load.*` précisés ;
  `open` sur l’ensemble des connexions, `max` = `limits.inboundCalls`.
- **11.4** : Clés `load` et `hw` ; les deux dans `admin.config.get`.
- **A.5** : Vérification 4e.2.

### 0.62 → 0.63 (répartition de charge, étape 4e.1)

- **13.5** : `cpu` dans `load` facultatif (à omettre sans mesure) ; `hw` vaut pour la
  connexion ; valeurs inconnues définies précisément (équipement, y compris `net.down`, non
  satisfait, valeurs libres satisfaites, RAM et réseau sans rapport 0,5) ; niveaux 0–2 avec un
  niveau propre pour les fournisseurs à leur limite ; tirage défini précisément ; moyenne
  glissante avec un poids de 0,2 ; à tour de rôle sur le meilleur niveau ; fixe selon la clé
  avec BLAKE2s-256 ; déroulement après des pannes et des `429` (5 s) ; clés de versions
  ultérieures (non satisfaites sous `must`, ignorées sous `should`). Nouveaux vecteurs
  `vectors/balance.json`.
- **A.5** : vérification 4e.1.

### 0.61 → 0.62 (schémas pour les formulaires, étape 5.7)

- **7.2** : type `union` (une forme parmi plusieurs, `elems`) et `media` pour `bytes`
  (formats sous forme de types de média ; indication pour les outils, le nœud ne vérifie pas
  le contenu). Bonne formation et vérification correspondantes ; `vectors/schema.json` étendu.
- **11** : formulaires avec entrées, champs facultatifs et formes, également pour `input` ;
  les secrets sont masqués, les ID affichés sur demande. L’application montre au centre ce qui
  appartient à l’espace de travail, et sur la vue d’ensemble des cartes par nœud avec des
  valeurs en direct.
- **13.5, 14.2** : rapports de charge (`load.*`) désactivés par défaut, uniquement à la
  demande expresse du nœud (clé `load`, prévue) ; l’appelant n’utilise les valeurs que pour la
  sélection et ne les enregistre pas.
- **A.5** : vérification.

### 0.60 → 0.61 (application de bureau, étape 5.7)

- **11** : les outils proposent des formulaires tirés du schéma des arguments ; les fichiers
  passent par des flux en morceaux d’au plus 60 Ko, et des valeurs bytes individuelles d’au
  plus 60 Ko peuvent aussi être lues depuis des fichiers ou écrites dans des fichiers.
- **A.5** : vérification 5.7.

### 0.59 → 0.60 (recette de la phase 5, étape 5.6)

- **11** : les outils signalent une connexion que le nœud ferme après le handshake comme
  « non admis » (nicht zugelassen), avec les causes ; ils affichent leur propre identifiant de pair dans
  les deux profils.
- **A.5** : recette dans l’application dans les deux profils.

### 0.58 → 0.59 (distribution, étape 5.5)

- **11.5** nouveau : mises à jour signées de l’application (manifeste signé comme une
  révocation, `external_aad = "alligator/2 update"`), lancement à l’ouverture de session,
  démarrage des nœuds avec l’application, les processus enfants se terminent avec
  `alligator run` et avec l’application.
- **11** : commande `alligator release sign|show|trust`.
- **Annexe C** : `update-payload`.
- **A.3** : NSIS via le bundler de Tauri ; mise à jour, démarrage automatique et objet job sans
  nouveaux paquets.
- **A.5** : étape 5.5 vérifiée.

### 0.57 → 0.58 (application de bureau, étape 5.4 : démarrer des nœuds)

- **11** : l’application démarre des nœuds comme `alligator run`, en crée de nouveaux et
  modifie `node.json` ; les nœuds démarrés continuent de tourner quand la fenêtre est fermée
  (icône dans la zone de notification).
- **11.4** : JSON Schema de `node.json` issu de la bibliothèque Rust, informatif.
- **A.3** : Tauri avec la fonctionnalité `tray-icon`.
- **A.5** : étape 5.4 vérifiée.

### 0.56 → 0.57 (application de bureau, étape 5.3 : signer)

- **11.4** : `admin.roots.add` avec `root-pq-key` pour un root connu sans clé l’adopte
  immédiatement (auparavant seulement après un redémarrage).
- **11** : les tickets tirés de `node.json` omettent les adresses d’écoute avec le port 0 ;
  l’application signe.
- **11.3** : règle pour les outils qui gardent en mémoire un root déverrouillé.
- **A.3** : Monaco 0.58.0 sans enveloppe React, `dompurify` 3.5.2 via `overrides`.
- **A.5** : étape 5.3 vérifiée.

### 0.55 → 0.56 (application de bureau, étape 5.2)

- Aucun changement du protocole. **A.5** : vues en direct et administration vérifiées dans
  l’application.

### 0.54 → 0.55 (application de bureau, étape 5.1 ; clés de répartition de charge en anglais)

- **13.5** : toutes les clés de la répartition de charge sont en anglais comme les autres
  attributs du protocole : `needs` avec `must`/`should`/`important`, `requirement` avec
  `cores`, `score`, `free`, `net` avec `up`/`down` ; formule avec `cost` et `power`. Rien ne
  change sur le fil, car il n’y avait pas encore de code pour cela.
- **11** : `alligator ui` démarre l’application de bureau.
- **A.5** : étape 5.1 vérifiée.

### 0.53 → 0.54 (dossiers réorganisés)

- Aucun changement du protocole. Le dépôt n’a plus de dossier `core/` : `spec/`
  (ce fichier, `PLANUNG.md`, `uebersicht.html`, `vectors/`), `js/`, `go/`, `rust/`,
  `cli/` (commande `alligator`), `interop/`, `examples/`. Les chemins comme `vectors/…` dans
  cette spécification sont relatifs à `spec/`.
- **A.5** : tous les tests et l’interop complet vérifiés après la réorganisation.

### 0.52 → 0.53 (commande `alligator` en Rust, application de bureau avec Tauri)

- **11, A.1, A.2** : `alligator` est un programme Rust et remplace la version TS ;
  `alligator run` avec `--engine rust|node|go` et `--program` ; chaque moteur s’annonce avec
  une ligne JSON.
- **A.2, A.3** : application de bureau sous forme d’application Tauri avec React (phase 5),
  éditeur de graphes React Flow ; WebSocket uniquement pour les applications purement
  navigateur, WebTransport plus tard avec QUIC.
- **A.3** : Rust `argon2` pour le fichier du root ; code QR et saisie masquée sans autre crate.
- **A.5** : version Rust vérifiée contre la version TS et les trois nœuds.

### 0.51 → 0.52 (commande `alligator`)

- **11, 14, A.2** : l’outil s’appelle `alligator` (auparavant `alligator-admin`) ; nouveau :
  `alligator run [node.json] [--module datei.ts]…` démarre un nœud.
- **A.2** : phrase sur l’ordre (commande, vivacité, gestionnaire de connexions) corrigée.
- **A.5** : `alligator run` vérifiée.

### 0.50 → 0.51 (vérifier les sorties, répartition de charge uniquement sur demande)

- **9.3** : vérification des sorties mise en œuvre : l’appelé DEVRAIT vérifier le résultat et
  les items contre `result`/`item` (violation → `ERROR 500` sans texte, emplacement transmis à
  `onHandlerError`) ; l’appelant PEUT vérifier avec `validate` (`$describe` par connexion,
  annulation avec 499). Nouveaux vecteurs `vectors/output.json`.
- **13.5** : répartition de charge uniquement sur demande ; l’appel direct à un identifiant de pair est
  le cas normal ; les deux sont possibles pour la même méthode, l’appelant décide à chaque
  appel. Nom CDDL `load` au lieu de `last`.
- **4, 6.4, 7.1, A.2** : vivacité prévue à trois niveaux (keepalive par transport,
  échéances par appel avec `ERROR 504`, `$ping` avec l’ID 6 uniquement quand des appels sont
  ouverts).
- **A.5** : vérification des sorties vérifiée dans les trois langages ; `runNode` en TS.

### 0.49 → 0.50 (admin en allemand et en anglais, commande `alligator` prévue)

- **11** : `alligator-admin` produit sa sortie en allemand ou en anglais (langue du système,
  `--lang`) ; `token revoke --until` ; `node methods` liste les fonctions et les flux.
- **8.8** : le champ des révocations s’appelle `until` dans le code aussi (octets inchangés).
- **A.2** : commande commune `alligator` (`run` et administration) et vérification des sorties
  contre `result`/`item` (9.3) prévues avant la phase 4b.
- **A.5** : catalogue admin vérifié.

### 0.48 → 0.49 (Alligator v2, attributs en anglais)

- **Nom** : « Alligator Wire v2 » s’appelle désormais **Alligator v2** ; dossier
  `alligator/core/`, module Go `alligator`, crate Rust `alligator`, paquet JS
  `@alligator/core`.
- **Chaînes du protocole** : `"alligator-wire/2 …"` devient `"alligator/2 …"` (Prologue 4,
  `net` 2, `addr` 2, `revoke` 8.8, `seal` 8.11, `mldsa` 8.11, `mlkem` 1, `pq` 4.1) ; l’adresse
  locale par défaut sous Windows est `\\.\pipe\alligator-<peer-id>`. Non compatible avec 0.48.
- **Annexe C** en anglais : `admin-status` (`profile`, `metadata-level`, `uptime-s`,
  `connections`), `peer-info` (`address`, `since`, `direction` avec `in`/`out`,
  `open-calls`, `end`), `group`, `privacy-export` (`connections`, `keys`), `privacy-delete`
  (`deleted`, `retained`, `log-until`, `revocations`), `token-bundle` (`seal`),
  `audit-entry` (`time-ms`, `kind`), révocation `until`, `description`, `needs` (`must`,
  `should`, `important`), `requirement` (`cores`, `score`, `free`, `net` avec `up`/`down`),
  `load` (`net`, `open`), `root-file`, `relay-request` (`from`) ; adresse locale `local`.
- **2** : pkarr uniquement avec des relais exploités par soi-même ; recherche mondiale via notre
  propre DHT (phase 4d).
- **A.2** : nouvelle **phase 4c, invitations** directement après la phase 4b ; notre propre DHT
  s’appelle désormais phase 4d.
- **A.5** : renommage et code en anglais vérifiés ; « Encore ouvert » ajusté.

### 0.47 → 0.48 (pkarr)

- **2** : pkarr défini précisément : z-base32, paquet DNS avec TXT `_alligator.<z32>`,
  découpage en chaînes de caractères de 255 octets, signature BEP44 avec le temps en µs, API
  de relais `PUT`/`GET /<z32>`, ordre des vérifications à la lecture.
- **11.4** : clé `pkarr` (liste des relais, par défaut vide = désactivé) et code d’erreur
  `conflict` (pkarr avec le niveau de métadonnées 2).
- **A.3** : pkarr implémenté par nous-mêmes au lieu d’utiliser des bibliothèques.
- **A.5** : constats à ce sujet ; restent ouverts un relais public et `https://` en Rust.
- **A.2** : phase 4c (DHT propre uniquement pour son propre réseau) fermement planifiée.

### 0.46 → 0.47 (mDNS)

- **2** : mDNS défini précisément : question pour `<bid>._alligator._tcp.local` (SRV, trois
  jours, QU), réponse en unicast avec SRV et A/AAAA pour `<bid>.local`, TTL 10 s ; plus
  d’enregistrement TXT avec l’identifiant masqué, pas d’annonces ; filtre d’adresses ; règles
  de lecture.
- **11.4** : clé `mdns` (par défaut `true`).
- **A.3** : mDNS implémenté par nous-mêmes au lieu d’utiliser des bibliothèques.
- **A.5** : constats à ce sujet ; restent ouverts IPv6 et un vrai LAN.

### 0.45 → 0.46 (`$lookup` et propre record)

- **2** : tableau des plages d’adresses (`0.0.0.0/8`, `localhost`, `*.local` aussi, CGNAT
  public) ; propre record issu de `announce` ou de `listen`, `ttl` 3600 s, renouvelé après ¾ ;
  lors de la numérotation d’adresses étrangères, `unix` est écarté également.
- **7.1** : `$lookup` : 400 pour des arguments erronés ; propre record pour chaque pair admis,
  les records étrangers avec le droit `$lookup` ; un seul saut, uniquement sur des connexions
  sur lesquelles le nœud a le droit d’émettre.
- **11.4** : clé `announce` (uniquement dans `admin.config.get`).
- **A.5** : constats à ce sujet ; multiaddrs dans les pairs de test et l’admin.

### 0.44 → 0.45 (configuration, audit, révocations, schémas)

- **7.2** : vérifier les schémas eux-mêmes (motifs `schema`, `t`, `key`, `value`, `opt`,
  `missing`) ; un service dont le schéma est défectueux n’est pas créé.
- **8.8** : `seq` commence à 1 et augmente d’exactement 1 ; requête à partir du `seq` sans
  lacune ; les ID supprimés après `until` quittent aussi l’authorizer.
- **9.3** : vérifier les items contre `input`, première violation `400 input…`, annuler le
  handler.
- **11.4** : clé `local` ; fichier de révocations avec une troisième position (`seq` sans
  lacune) ; les fichiers journaliers du journal d’audit sont raccourcis ou supprimés.
- **14.3** : nettoyage même sans nouvelles entrées (vérification horaire).
- **A.5** : constats à ce sujet ; JS annule les tentatives de connexion restantes.

### 0.43 → 0.44 (ML-DSA-65 en Rust, recettes dans le profil pq)

- **A.3** : ML-DSA-65 en Go `crypto/mldsa`, en Rust `ml-dsa` 0.1.3.
- **4.1** : lors de la récupération (`kem-ct-r = null`), l’initiateur NE DEVRAIT PAS envoyer
  de `token-ref`.
- **11.1** : `admin.config.set` accepte aussi `metadata`.
- **11.4** : lire les fichiers `.pq` avant `revocations/` ; sans clé, les entrées enregistrées
  restent non vérifiées et sont vérifiées dès que la clé arrive.
- **A.5** : Rust vérifie les sceaux et les révocations pq ; le magasin de révocations apprend
  la clé ML-DSA de l’authorizer ; accès, révocation et recettes 3 et 3b aussi dans le profil
  `pq`, à travers les trois langages.

### 0.42 → 0.43 (points ouverts, partie 1)

- **8.7** : les CALL attendent les tokens du HELLO (dans les deux modes, au plus jusqu’à
  l’échéance) ; les NOTIFY non.
- **A.5** : forme texte des tokens stricte en Go, vecteurs `token_text` ; vecteurs de
  révocation reproductibles ; répétition de l’évaluation Datalog après expiration du temps
  mise en œuvre.

### 0.41 → 0.42 (constats de l’étape 4.4)

- **2** : ticket de forme stricte (base32 comme l’identifiant de pair, espaces blancs uniquement à
  l’extérieur, CBOR déterministe, 0 à 16 adresses, `static-ek` uniquement en `pq`, 1 Ko sans
  `static-ek`), tailles mesurées au lieu de « environ 2 Ko », code QR en majuscules en mode
  alphanumérique et sans `static-ek` (DEVRAIT).
- **Annexe C** : `ticket-payload` avec 0 à 16 adresses.
- **A.5** : résultats de 4.4 ; vérification JS d’Ed25519 corrigée (équation sans cofacteur
  calculée par nous-mêmes, clés mémorisées) ; restent ouverts : texte de token en Go avec des
  bits de remplissage, test du code QR sur téléphone, tests TS instables.

### 0.40 → 0.41 (règle Ed25519 dans le code)

- **A.5** : vérification de torsion pour les identifiants de pair et les ID de root, `verifyEd25519` en
  JS (records, révocations), nouveaux vecteurs, corpus de fuzzing régénéré ; reste ouvert :
  rendre reproductible le générateur des vecteurs de révocation. Le texte normatif est
  inchangé.

### 0.39 → 0.40 (constats de l’étape 4.3)

- **1** : identifiant de pair et ID de root sans composante de torsion ; une règle pour les signatures
  Ed25519 en dehors de Noise et de Biscuit (RFC 8032 sans cofacteur, `s < L`, codage
  canonique, et en cas de vérification avec cofacteur, en plus R sans composante de torsion).
- **2** : record d’adresse : forme stricte, `seq` ≤ 2^53−1 et `max(jetzt, letzte + 1)`,
  `ttl` de 1 à 7 jours, validité en ms, taille avec `static-ek` exacte, magasin avec résultats
  et éviction, filtrage seulement à la publication et à la numérotation.
- **8.8** : révocations selon la règle Ed25519 de 1.
- **Annexe C** : limites pour `seq` et `ttl` dans le record.
- **A.5** : résultats de 4.3 ; restent ouverts : vérification de torsion, R en JS, révocations
  en JS.

### 0.38 → 0.39 (constats de l’étape 4.2)

- **2** : sous-ensemble de multiaddr normatif (codes, règles pour les valeurs, varint minimal,
  au plus 512 octets, forme texte canonique selon la RFC 5952, formes pouvant être numérotées,
  Happy Eyeballs avec un décalage de 250 ms et annulation des autres tentatives).
- **11.1** : adresse du transport local sous la forme `/unix/<pfad>`, named pipe sous Windows.
- **A.3** : multiaddr sans bibliothèque, sous-ensemble propre.
- **A.5** : résultats de 4.2 ; restent ouverts : annulation en JS, passage des pairs à
  multiaddr.

### 0.37 → 0.38 (points ouverts de 3b.5 mis en œuvre)

- **A.5** : les connexions locales sans limites par IP et `admin.seed` en local sont dans le
  code (auparavant « Encore ouvert »). Inchangé sur le plan normatif (9.2 et 11.1 depuis 0.35).

### 0.36 → 0.37 (constats de la recette de la phase 3b)

- **11.1** : `admin.roots.remove` avec un ID de root non valide `ERROR 400` avant 404 ;
  « réponses identiques » avec les champs qui diffèrent nécessairement d’un nœud à l’autre.
- **A.5** : résultats de la recette de la phase 3b ; restent ouverts : révocations, accès et
  effacement sur tous les nœuds, recette dans le profil `pq`.

### 0.35 → 0.36 (constats de l’étape 3b.6)

- **14.4** : étendue de l’accès et de l’effacement (dans la mesure où le nœud a les données ;
  les nouveaux magasins DOIVENT y être inclus), journal sur toutes les log-keys, l’ensemble du
  journal d’audit est conservé jusqu’à la fin de la durée de conservation, révocations pour les
  tokens supprimés, les connexions ouvertes subsistent ; « la suppression n’est pas une
  révocation ».
- **11.1** : ID 55 et 56 pour `admin.privacy.*` ; résultats selon l’annexe C.
- **Annexe C** : `privacy-export`, `privacy-delete`, `token-bundle`.
- **Annexe B** : descriptions désormais pour 17 méthodes admin.
- **A.5** : résultats de 3b.6 ; l’accès sur tous les nœuds reste ouvert.

### 0.34 → 0.35 (constats de l’étape 3b.5)

- **9.2, 11.1** : les connexions sur le transport local ne comptent pas pour les limites par IP
  (`connectionsPerIp`, `handshakeRate`) ; jusqu’ici elles comptaient ensemble comme une seule
  adresse, et de nombreuses commandes à la suite échouaient en silence.
- **11** : comment la ligne de commande atteint un nœud (informatif) : cible locale à partir de
  `node.json`, à travers le réseau avec sa propre identité et son token ; fichier cible sans
  clé ; répéter les handshakes échoués en silence (DEVRAIT) ; valeurs en JSON et `hex:…`.
- **A.5** : résultats de 3b.5 ; les limites par IP pour les connexions locales et l’identité de
  l’admin en local restent ouvertes.

### 0.33 → 0.34 (constats de l’étape 3b.4)

- **7.2** : vérification contre un schéma normative : première violation avec chemin et motif,
  ordre fixe (type, `enum`, `min`/`max`, enfants ; clés selon W5), motifs ; `str` en octets
  UTF-8 ; nombres exacts, NaN ; `struct` strict, `map` sans schéma de clés ; `opt` dans les
  tuples uniquement à la fin ; un type inconnu ne correspond jamais.
- **9.3** : ordre 404 → 400 (kind) → 403 → 400 (schéma) ; forme du message ; rejeter en silence
  un NOTIFY avec des arguments erronés ; « limites par défaut sans schéma » remplacé par la
  taille d’un frame ; `input` DEVRAIT être vérifié.
- **11.1** : `$describe` de l’API d’administration avec schémas (`vectors/schema.json`).
- **Annexe B** : `vectors/schema.json` créé.
- **A.5** : résultats de 3b.4 ; `input` et la vérification des schémas à la création restent
  ouverts.

### 0.32 → 0.33 (constats de l’étape 3b.3)

- **3** : named pipe comme flux d’octets.
- **8.10** : les pairs connectés en local sont admis immédiatement, sans token et sans échéance.
- **9.2** : les connexions locales comptent comme une seule adresse pour les limites par IP.
- **9.3** : dans le journal d’audit, `ip` vaut `null` pour les connexions locales.
- **11.1** : transport local normatif : le même handshake (le client vérifie l’identifiant de pair),
  tout est autorisé, la protection contre la prise de contrôle ne vaut que pour le réseau ;
  accès réservé à l’utilisateur (Unix `0600`, liste d’accès Windows avec le SID,
  `PIPE_REJECT_REMOTE_CLIENTS`, exception Node.js) ; un second démarrage échoue ; adresse par
  défaut ; `adresse` `lokal`.
- **11.4** : les nœuds issus de `node.json` écoutent aussi en local ; clé `local` prévue.
- **A.5** : résultats de 3b.3 ; le socket Unix et la clé `local` restent ouverts.

### 0.31 → 0.32 (constats de l’étape 3b.2)

- **8.10** : un pair n’ayant que des tokens non valides voit 502 après l’échéance, et non 403.
- **9.2** : répéter une fois une évaluation Datalog qui s’achève à cause du temps (DEVRAIT).
- **11.1** : forme et erreurs de toutes les méthodes d’écriture, ID 40–54 comme valeurs
  prescrites ; les modifications prennent effet immédiatement, un seul rédacteur à la fois ;
  signification de `admin.tokens.*` (tokens propres) ; clés autorisées de `admin.config.set`,
  prend effet après un redémarrage ; protection contre la prise de contrôle avec `adminRemote`
  dans l’authorizer. Les renvois au CDDL pointent vers l’annexe C.
- **11.4** : clé `adminRemote` (par défaut `false`), dossier `held/`, écriture de `node.json` et
  `access.datalog` par le nœud, `held/` au démarrage.
- **Annexe C** : `group` (auparavant `gruppe`), `node-config`.
- **A.5** : résultats de 3b.2 ; `roots/<root-id>.pq` partiellement, la répétition à la limite
  de temps et `metadata` dans `admin.config.*` restent ouverts.

### 0.30 → 0.31 (constats de l’étape 3b.1)

- **9.2** : limite pour le retard accumulé d’un flux en direct de l’API d’administration
  (1024 items).
- **9.3** : lecture du journal d’audit à partir des fichiers journaliers, fin défectueuse.
- **11.1** : forme de `admin.status` et `admin.peers` (CDDL `admin-status`, `peer-info`),
  résultat des flux, `version` = version du protocole, `live`.
- **11.4** : clé `metadata` dans `node.json` (par défaut 1).
- **14.1, 14.2** : `admin.peers` affiche des adresses IP ; l’API d’administration uniquement
  pour les tokens qui nomment ses méthodes.
- **Annexe A** : `admin-status`, `peer-info`.
- **A.5** : résultats de 3b.1 ; `admin.log` lit les fichiers (fait), `metadata` reste ouvert.

### 0.29 → 0.30 (constats de l’étape 3b.0)

- **8.10** : l’échéance jusqu’à l’admission est réglable (`admissionS`).
- **11.1** : `admin.roots.add` accepte aussi le `root-pq-key` dans le profil `pq`.
- **11.4** : limite `admissionS` (1–60 s, par défaut 10) ; ordre au démarrage (DEVRAIT) ;
  fichiers des roots retirés dans `revocations/` ; clés ML-DSA des roots dans
  `roots/<root-id>.pq`.
- **A.5** : résultats de l’étape 3b.0 ; l’accès à partir de `node.json` est fait, le stockage
  des clés ML-DSA reste ouvert.

### 0.28 → 0.29 (recette de la phase 3)

- **8.10** : chez le nœud, l’échéance jusqu’à l’admission est mesurée à partir de la fin du
  handshake.
- **A.5** : résultats de la recette de la phase 3 dans le profil `classic` (exemple 8.9, token
  avec `!=`, tests de sécurité, échéance, connexion chaude +18 octets) ; la recette dans le
  profil `pq` attend ML-DSA-65 en Rust, l’accès à partir de `node.json` la phase 3b.

### 0.27 → 0.28 (constats de l’étape 3.6)

- **9.2** : limitation de débit du journal d’audit (100 par seconde, compter le reste).
- **9.3** : format des entrées, types avec `detail`, pair et IP ; ce qui n’entre pas dans le
  journal.
- **11.1** : `since` de `admin.log` en millisecondes.
- **11.4** : dossier `audit/` avec fichiers journaliers et `keys`.
- **14.3** : BLAKE2s avec paramètre de clé ; changement et suppression de la `log-key` ;
  notation et troncature des adresses IP ; délais « plus anciens que ».
- **CDDL** : `audit-entry`.
- **A.5, annexe B** : résultats de l’étape 3.6 ; `vectors/audit.json` ; le minuteur quotidien
  et les fichiers journaliers défectueux restent ouverts.

### 0.26 → 0.27 (constats de l’étape 3.5)

- **7.1** : résultat de `$revocations` (`null` pour un root inconnu), en mode fermé seulement
  après l’admission ; codes d’erreur 400 et 404.
- **8.8** : vérification stricte des entrées (DOIT) ; résultats à l’ajout ; réponse à `since` ;
  requête par root et non par connexion ; limite supérieure par requête.
- **8.10** : `$revocations` est mis en attente jusqu’à l’admission ; l’échéance ne vaut que
  jusqu’à l’admission ; un token révoqué donne 403, la connexion reste ouverte.
- **9.2** : limite de 10 000 entrées par requête.
- **11.4** : format du magasin de révocations `revocations/`.
- **CDDL** : remarque sur le codage du payload.
- **A.5, annexe B** : résultats de l’étape 3.5 ; `vectors/revocation.json` ; les lacunes de
  `seq` restent ouvertes.

### 0.25 → 0.26 (constats de l’étape 3.4)

- **7.1** : codes d’erreur de `$token` et `$present` (400, 404) ; `$present` répond avec
  `null` après la vérification.
- **8.7** : à la présentation, la vérification du holder vient en dernier (le token d’un autre
  pair ne compte pas) ; au plus `tokensPerPeer` références ; le magasin n’est pas digne de
  confiance.
- **8.10** : nouvelle vérification à l’expiration de l’échéance ; les appels mis en attente
  comptent dans les limites et s’exécutent ensuite dans l’ordre ; `NOTIFY` avant l’admission
  rejeté ; c’est le pair qui est admis, pas la connexion ; le mode vaut dans les deux sens.
- **9.2** : le préchauffage emprunte le chemin des appels réels.
- **11.4** : format du magasin de tokens `tokens/`.
- **A.5, annexe B** : résultats de l’étape 3.4 ; cas `holder` dans l’authorizer.

### 0.24 → 0.25 (constats de l’étape 3.3)

- **8.2** : notation pour v3.0 (`===`, `!($a === $b)`, `{…}`, `or`) ; la vérification
  préalable contrôle tous les champs Protobuf contre une liste positive pour v3.0, parce que
  biscuit-auth écrit des tableaux dans des blocs de version 3 et que Protobuf ignore en
  silence les champs inconnus.
- **8.3** : temps en secondes entières ; correspondance entre les arguments et `arg` (au plus
  16, quelles valeurs, quelles chaînes) ; les noms de méthode hors des règles ne produisent
  aucun fact.
- **8.5** : les tokens valent par pair, pas par connexion ; cache par (pair, méthode) ; les
  refus dus à une limite d’exécution ne sont jamais enregistrés ; un nouveau token vide le
  cache du pair, une révocation vide tout le cache.
- **8.6, 12.3** : ensembles avec `{…}` au lieu de `[…]`.
- **8.7** : ordre des vérifications à la présentation d’un token.
- **9.2** : la limite de facts vaut pour les facts issus des tokens (on en passe davantage à la
  bibliothèque) ; la limite d’étapes de biscuit-auth DOIT être désactivée.
- **A.5, annexe B** : résultats de l’étape 3.3 ; ML-DSA-65 en Go ; nouveau fichier de vecteurs
  pour l’authorizer.

### 0.23 → 0.24 (constats de l’étape 3.2)

- **1** : renvoi au format du fichier de seed.
- **7, 8.3** : noms composés uniquement de lettres ASCII, de chiffres et de `_ . : / -`, parce
  que les classes Unicode des langages diffèrent.
- **8.4** : format de `access.datalog` (uniquement `group_right` et `group_prefix`, analyseur
  propre, texte canonique, au plus 10 000 facts).
- **8.11** : un nœud dans le profil `pq` refuse les roots de `classic` lors de la mise en
  place.
- **9.2** : renvoi aux noms et aux plages des limites.
- **11.4** (nouveau) : configuration d’un nœud (`node.json`) : clés, valeurs par défaut,
  plages, vérification stricte, nombres, adresses, fichier de seed, messages d’erreur.
- **A.5, annexe B** : résultats de l’étape 3.2 ; nouveaux fichiers de vecteurs pour Biscuit et
  la configuration.

### 0.22 → 0.23 (constats de l’étape 3.1)

- **7, 8.3** : caractères et longueur des noms (lettres, chiffres, `_ . : / -`, au plus
  128 octets) ; qui émet des tokens refuse les autres noms et compose lui-même le texte
  Datalog.
- **8.8** : en-têtes COSE pour les révocations définis (`{1: -8}`, `{1: -49}` pour ML-DSA-65,
  Ed25519 en premier) ; `seq` augmente strictement ; recommandation pour `until` dans les
  outils.
- **8.11** : le sceau reste valable après une restriction.
- **11.2** : `root-pq-key` peut manquer dans la forme texte si le destinataire la connaît ;
  tailles complétées.
- **11.3** : limites pour les paramètres KDF à la lecture ; phrase de passe d’au moins
  12 caractères ; fichier des révocations du root à côté du fichier de clé.
- **A.3–A.5** : mesures et résultats de l’étape 3.1 ; ML-DSA en Go et en Rust reste ouvert.

### 0.21 → 0.22 (constats de l’étape 3.0)

- **8.2** : la version de chaque bloc est vérifiée directement dans le Protobuf, seule la
  valeur 3 exactement est autorisée. Nouvelle vérification préalable avant la bibliothèque
  (taille, blocs, versions), identique dans toutes les implémentations ; qui émet des tokens
  vérifie le résultat de la même façon.
- **8.7** : renvoi à la vérification préalable.
- **9.2** : toujours fixer explicitement les limites de l’évaluation Datalog ; n’analyser les
  policies qu’une fois et préchauffer l’authorizer au démarrage.
- **A.3** : `biscuit-go` v2.2.3.
- **A.4, A.5** : tailles des tokens et résultats du spike ; trois points ouverts réglés.

### 0.20 → 0.21 (constats de l’étape 2.8)

- **5** : regrouper signifie : tout ce qui est produit avant que le runtime attende à nouveau
  des entrées, y compris les items qu’un handler envoie l’un après l’autre. En JavaScript, un
  microtask ne suffit pas pour cela. Motif : TS envoyait chaque item séparément (100 × `"hi"` =
  100 messages, 2401 octets au lieu de 6 et 709).
- **A.2, A.4** : mesure de la phase 2 pour les flux comme référence pour la phase 6 ; la phase 6
  reçoit des tests de charge entre langages.
- **A.5** : état de la vérification d’interopérabilité pour la phase 2 ; 429 uniquement avec un
  commutateur de test ; budget d’octets entre langages seulement en phase 6.

### 0.19 → 0.20 (constats de l’étape 2.7)

- **4, 5.4 (W6)** : un HELLO n’est pas univoque à cause de `pad` ; tous les champs avant `pad`
  doivent être canoniques. Sinon la règle est : ce qu’un décodeur accepte, l’encodeur le code
  en les mêmes octets.
- **A.5** : état du fuzzing et ce qu’une CI sous Linux devrait prendre en charge.

### 0.18 → 0.19 (constats de l’étape 2.6)

- **5.2** : avec le même initiateur, la connexion la plus récente est conservée. Une connexion
  en cours de démantèlement continue de servir les appels entrants et ne se ferme qu’après un
  court laps de temps sans trafic (2 s recommandées). Des vues différentes des deux côtés
  aboutissent malgré tout à une seule connexion. Pool par identifiant de pair avec une fonction de
  numérotation fournie par l’application, numéroter une seule fois.
- **6.5, 9.2** : le budget d’octets peut estimer la taille, il est dépassé d’au plus un
  message, les items d’appels terminés ne comptent plus ; garder les tampons de transport
  petits ; remarque pour les applications qu’un budget plein arrête toute la connexion.

### 0.17 → 0.18 (constats de l’étape 2.5r)

- **6** : ligne Rust dans le tableau par langage (`Input`/`Output` avec `input_next` et
  `output_send`, `sink_open`, annulation par `drop`).
- **7** : qui n’offre rien envoie le hash du manifeste vide ; il n’y a pas de hash nul. Les
  bibliothèques l’utilisent par défaut et signalent clairement un hash erroné.

### 0.16 → 0.17 (constats de l’étape 2.5)

- **6** : tableau par langage (appelant, forme du handler, annulation) ; Go nomme `Request`
  l’appel entrant ; le plantage d’un handler sort sous forme d’`ERROR 500` sans texte et est
  transmis au hook ; le niveau inférieur reste accessible.

### 0.15 → 0.16 (constats de l’étape 2.4)

- **6** : forme des bibliothèques (informatif) : fonctions libres `call`, `notify`,
  `source`, `sink`, `duplex` ; handlers uniformément `(call)` ou `(call, in, out)` ;
  adressage par nom ou par ID ; annulation vérifiée avant chaque étape de lecture et d’envoi ;
  hook `onHandlerError`.

### 0.14 → 0.15 (constats de l’étape 2.3)

- **6.5** : un `NOTIFY` compte comme appel entrant ouvert tant que son handler s’exécute
  (DOIT) ; au-delà de la limite, il continue d’être rejeté en silence.
- **6.2** : la fin de la connexion annule les handlers en cours, y compris ceux des `NOTIFY`.
  Le résultat et l’erreur d’un handler de NOTIFY ne sont jamais envoyés, mais DEVRAIENT
  pouvoir être signalés localement ; les appels par nom vérifient le kind localement.
- **9.2** : les handlers de NOTIFY en cours maintiennent la connexion ouverte (idle timeout).

### 0.13 → 0.14 (constats de l’étape 2.2)

- **6.3** : « traité » signifie remis à l’application ; les crédits pour des items seulement mis
  en tampon ne sont pas autorisés.
- **6.2** : les items arrivés avant la fin d’un appel DEVRAIENT encore être transmis à
  l’application, et ensuite seulement la fin ou l’erreur.
- **6.5, 9.2** : le budget d’octets de 8 Mo par connexion est obligatoire, parce que les crédits
  à eux seuls permettent jusqu’à 64 Mo.
- **6** : annulation idiomatique selon le langage (`AbortSignal`, `context`, `drop`).
- A.5 : état issu de la phase 2 (automate dans la connexion, détecteur de courses sous
  Windows).

### 0.12 → 0.13 (constats de l’étape 2.1)

- **Annexe E** : l’appelé a désormais aussi INPUT_CLOSED ; `ITEM` après cela → `ERROR 400`,
  un `DONE` sans le bit input ou un second `DONE` est ignoré. Événements ajoutés dans CLOSED
  et ABORTING (jeter le résultat après une annulation, pas de second `ERROR`, refuser
  localement l’envoi) ; `CREDIT` après 8 items traités comme ligne.
- **6.2** : l’appelé termine l’appel même si l’entrée est ouverte ; son `DONE` porte toujours un
  résultat (également `null`) ; tout `ERROR` de l’appelant, quel que soit le code, est
  acquitté par `ERROR 499`.
- **6.3** : qui a des crédits et qui compte les items ; nouveaux crédits uniquement pour les
  directions ouvertes ; les crédits et les items autorisés saturent à 2^53 − 1.
- Annexe B : `vectors/call-states.json` avec 35 cas.

### 0.11 → 0.12 (constats de la phase 1b)

- **Clés statiques** (4.1) : sans `ek-r`, l’initiateur n’envoie pas de `static-ek-i`
  (DOIT ; cela donne les 9632 octets pour le premier contact). Contenu de HELLO_R lors de la
  récupération défini (`kem-ct`, `kem-ct-i = null`, `static-ek-r`) ; `static-ek-r` uniquement
  après `kem-ct-r = null`. Indicateur dans le cache pour savoir si le répondeur connaît `ek-i`
  (DEVRAIT). Au plus deux rétablissements par demande de connexion (aussi 9.2). Le répondeur
  ferme immédiatement une connexion de récupération, sans le temps d’attente prévu pour les
  handshakes échoués.
- Annexe C : longueurs des champs ML-KEM, null au lieu d’un bstr vide, champs lors de la
  récupération.
- A.4 : mesures de la phase 1b. A.5 : encapsulation avec un aléa fixe dans les trois langages et
  `rekey_manually` dans `snow` clarifiés. Annexe B : `vectors/noise-ik-pq.json` avec cinq cas
  et l’ordre de l’aléa ML-KEM.

### 0.10 → 0.11 (constats de la phase 1)

- **Valeurs et codage** (nouveau 5.4) : modèle de valeurs W1–W8 : les nombres à virgule
  flottante de valeur entière sont codés comme des entiers, forme la plus courte, NaN
  `f97e00`, clés de map uniquement texte ou entier, le décodeur refuse un codage non
  canonique, profondeur 40, champs de frame au plus 2^53 − 1. `float` dans les schémas accepte
  les entiers (7.2). A.3 : codec propre au lieu de bibliothèques CBOR.
- **HELLO** (4) : taille dans le profil `classic` corrigée à partir du niveau 1 : +138 octets
  par message, **498 octets** au lieu de 496 (1.1, 5.3 : handshake +276 octets avec
  `classic`). Niveau de métadonnées 3 non valide ; `HELLO_R` porte le niveau appliqué, un
  niveau inférieur est une erreur de connexion ; un niveau non pris en charge fait échouer le
  handshake ; `pad` composé d’octets nuls ; liste et `pad` distinguables par leur type. Les
  appels du répondeur attendent l’autorisation d’émettre.
- **Manifeste** (7) : noms et ID uniques, strictement triés, noms non vides et sans `$`, ID de
  8 à 2^53 − 1 ; remarque sur le tri en JS ; manifeste vide avec hash ; un résultat
  `$manifest` erroné ferme la connexion. `$manifest`/`$describe` avec des arguments → 400
  (7.1).
- **Appels** (6) : ID du répondeur à partir de 0 ; 502 ne doit jamais être envoyé et est traité
  comme 500 par le destinataire ; `message` au plus 1024 octets ; résultat trop grand ou non
  codable → 500 ; les appelants gardent au plus 64 de leurs propres appels ouverts (6.5). Aucun
  texte d’erreur interne avec 500 (9.3). IPv4 dans IPv6 compte comme IPv4 (9.2).
- **Padding** (5.3) : choix fixe des frames `PAD` (un seul, sinon un vide plus le reste), les
  destinataires acceptent tout découpage.
- A.4 : mesures de la phase 1, regroupement par langage. Annexes B et C adaptées.

### 0.9 → 0.10

- **Répartition de charge selon l’équipement** (13.5) : les fournisseurs déclarent en plus leur
  équipement `hw` (cœurs CPU et classe de performance, mémoire vive, GPU avec VRAM, classe de
  performance et interfaces, liaison réseau), uniquement en classes grossières sans noms de
  modèles ; `load` reçoit `gpu` et `vram`.
- **Besoins d’une méthode** (7.2, 13.5) : `must` (limite stricte), `should` (limite souple),
  `important` (quelle ressource est décisive, éventuellement plusieurs) ; la forme de 0.8 reste
  valable et compte comme `should`.
  Exemples selon le type de pair.
- **Sélection** (13.5) : filtrer selon `must`, évaluer selon le goulot d’étranglement des
  ressources importantes, mesurer la durée réelle par fournisseur et par méthode (remplace
  l’estimation à partir de 5 mesures), limite supérieure pour la performance déclarée.
- Protection des données (14.1) : équipement comme métadonnée ; annexe C adaptée.

### 0.9, addendum 2026-12-20

- La mesure comparative avec Alligator 1.x est abandonnée (A.2 phase 6, A.4). Seul le trafic
  d’Alligator v2 est mesuré.

### 0.8 → 0.9

- **Protection des données** (nouveau 14) : données personnelles dans le protocole, réglages par
  défaut (pkarr désactivé, relais uniquement issus d’une liste), durées de conservation,
  journaux pseudonymes avec une clé changeante, troncature des adresses IP après 7 jours,
  accès et effacement via `admin.privacy.export/delete`, registre des activités de
  traitement, obligations de notification, transferts à l’étranger. Tient compte du RGPD et de
  la LPD suisse.
- Variante JS en TypeScript sans étape de build (annexe A.1).
- Entrées de révocation avec `until` (8.8), afin qu’elles puissent être supprimées.
- Pas de noms réels dans les tokens (8.3) ; les journaux DOIVENT être supprimés après 30 jours
  (9.3) ; obligations de notification en cas d’incident grave (9.4) ; liste de relais et aucun
  journal de connexion sur le relais (13.3).

### 0.7 → 0.8

- **Connexions** (nouveau 13) :
  - Gestionnaire de connexions : établissement automatique par identifiant de pair (Happy Eyeballs),
    rétablissement avec un temps d’attente croissant, pairs permanents, pas de répétition
    automatique sauf pour `idempotent`.
  - Joignabilité : mappage de ports, `nat.observed`, `nat.dialback`.
  - Relay avec `relay.reserve/connect/accept` ; à l’intérieur, une connexion Alligator v2
    complète. Code multiaddr `alg-relay`.
  - Hole punching sur TCP avec `nat.punch`/`nat.sync`.
  - Répartition de charge chez l’appelant pour les méthodes, les flux et `notify` : les
    fournisseurs déclarent le CPU, la mémoire vive et la bande passante disponibles
    (`load.get`, `load.watch`) ; l’appelant choisit selon le temps d’attente prévu, les besoins
    de la méthode et le débit mesuré.
- `"idempotent"` et `"needs"` dans `$describe` (7.2), code d’erreur `503` (6.4), menaces (9.1)
  et limites (9.2) ajoutés.

### 0.6 → 0.7

- **Friends supprimés** (8.1, 8.3, 8.5, 8.10, 11.1) : il n’existe plus de droits que par des
  tokens. Accès complet pour ses propres appareils au moyen d’un token avec sa propre clé
  comme root (expiration, révocation, sceau PQ). Sans token, seuls les appels sur le transport
  local sont autorisés. La policy `friend`, le fact `friend` et `admin.friends.*` sont
  supprimés.
- Les exemples (8.3, 8.6, 8.9) utilisent `contacts.` au lieu de `friends.` comme préfixe de
  méthode.
- **Relay, traversée de NAT et répartition de charge** (3, annexe A) deviennent des composants
  propres.

### 0.5 → 0.6

- **Schémas d’arguments** (nouveau 7.2) : `$describe` fournit pour chaque méthode des schémas
  des arguments, des items et du résultat dans un petit format CBOR.
- **Administration** (nouveau 11) : API d’administration avec le préfixe `admin.`, que chaque
  implémentation propose ; transport local permettant de configurer un nœud neuf ; liste des
  roots et réglages uniquement en local par défaut. Format texte pour les tokens (`alt1…`) et
  fichier de clé chiffré du root (Argon2id, XChaCha20-Poly1305).
- **Workflows** (nouveau 12, **facultatif et pas encore décidé**) : relier en un graphe des
  méthodes du réseau et les proposer comme nouvelle méthode `flow.<name>` sur un hôte de
  flux ; expressions en CEL ; token de flux avec exactement les droits nécessaires ; limites
  par exécution.
- Modèle de menace (9.1), limites (9.2), comparaison (10) et annexes A–C complétés.

### 0.4 → 0.5

- **Authentification PQ des pairs dès maintenant au lieu de la v3** (1, 4.1) : clé ML-KEM-768
  statique dérivée du seed, identifiant de pair de 68 octets avec le hash de la clé, trois échanges KEM
  dans le HELLO, cache et récupération des clés statiques. Handshake de 4720 octets au lieu de
  2502 octets.
- **Roots hybrides** (nouveau 8.11) : ID de root avec ML-DSA-65, sceau PQ sur la signature du
  bloc authority, `$token` fournit aussi le sceau et la clé ; révocations avec deux
  signatures (8.8). Le plan par étapes en 9.6 est supprimé ; on y lit désormais ce qui est
  protégé et comment.
- **Protection des métadonnées** (nouveau 5.3) : niveaux 0/1/2 avec le niveau 1 (padding
  Padmé) par défaut, frame `PAD` (6.1), HELLO de taille fixe, négociation via les bits 0–1 de
  `features`, trafic de couverture au niveau 2 avec son propre format de texte clair.
- **Découverte** (2) : identifiant mDNS masqué, entrée pkarr chiffrée, pas d’adresses LAN dans
  les records distribués, `static-ek` facultatif dans les records et les tickets, un seed par
  réseau recommandé.
- **Échec uniforme** du handshake (4), conservation des journaux (9.3), nouvelles limites
  (9.2), modèle de menace complété (9.1).

### 0.3 → 0.4

- **Le profil `pq` est le profil par défaut** (1.1, nouveau 4.1) : ML-KEM-768 dans les payloads
  des HELLO, clés de transport mélangées par HKDF à partir du split Noise, du hash du
  handshake et du secret ML-KEM. Remplace Noise HFS. `classic` reste disponible en option.
- **Nouvelle section 9, sécurité** : modèle de menace et non-objectifs (9.1), tableau des
  limites pour les connexions, les handshakes, les octets, les tokens, les caches et les
  records (9.2), exigences pour les implémentations avec vérification des arguments, journal
  d’audit et chaîne d’approvisionnement (9.3), cas d’urgence (9.4), heure (9.5), ordinateurs
  quantiques avec un plan par étapes pour les signatures (9.6). La comparaison est désormais
  la section 10.
- **Mode fermé par défaut** (nouveau 8.10) : seuls les pairs admis reçoivent `$manifest` et
  `$describe`, sinon déconnexion après 10 s.
- **Records d’adresse** (2) : `seq` comme temps en ms, expiration `seq/1000 + ttl`, au plus
  16 adresses et 1 Ko, `external_aad` ; les adresses étrangères telles que le loopback ne sont
  pas numérotées. Correspondance pkarr définie.
- **Révocation** (8.8) : `external_aad`, `$revocations` toujours autorisé, requête toutes les
  15 min, tokens de 90 jours au plus.
- **Authorizer** (8.5, 8.7) : règle pour le cache de décisions précisée, limites pour
  l’évaluation, seuls les tokens valides sont enregistrés.
- **Exemple d’atténuation** (8.6) corrigé : les trois checks s’excluaient mutuellement.
  Remarques sur `!=` et les littéraux d’octets (8.2).
- **Heure** (8.3, 9.5) et **Friends** (8.1) : exigences ajoutées.
- **Connexions en double** (nouveau 5.2), **appels mal adressés** (6.2),
  **codes d’erreur pour les applications** à partir de 1000 (6.4).
- **Annexe E** : automate d’états d’un appel.
- **Rust dès le début** (annexe A) : les trois langages à chaque phase. Nouveau aussi en 8.2 :
  les tokens avec des blocs de version supérieure à 3 sont refusés dans tous les langages.

### 0.2 → 0.3

- **ID d’appel** (6.1, 6.2) : un ID ne se libère que lorsque l’appelant a reçu `DONE` ou
  `ERROR` de l’appelé. L’appelé acquitte une annulation par `ERROR 499`. Cela empêche que des
  frames en retard d’un appel annulé n’arrivent dans l’appel suivant portant le même ID.
- **Erreurs de connexion** (nouveau 5.1) : les erreurs sans appel associé ferment la connexion
  sans autre message. Code local 502 pour les appels ouverts.
- **Taille des frames et profondeur d’imbrication** (5) : un frame tient dans un message Noise ;
  les décodeurs limitent la profondeur. `TCP_NODELAY` recommandé.
- **Vérification des clés** (1, 4) : les clés non canoniques et d’ordre faible sont refusées, un
  résultat DH entièrement nul conduit à l’abandon. Remarque sur `P`/`−P`.
- **Limite des appels ouverts** (nouveau 6.5) avec le nouveau code 429.
- **ID réservés** (7.1) : 0–7 au lieu de 0–3. Nouveaux : `$describe` (4) et `$present` (5).
  Les méthodes d’application commencent à 8, `echo` dans l’exemple a désormais l’ID 8.
- **Blocage d’émission du répondeur** (4) jusqu’au premier message de transport de
  l’initiateur.
- **HELLO** : le premier champ est désormais `features` (champ de bits, 0) au lieu du numéro de
  version. Taille inchangée. Coût du premier `token-ref` corrigé à 18 octets.

## Annexe E : automate d’états d’un appel

Normative. Les deux côtés tiennent un état par ID d’appel. À chaque état sont associés les
crédits d’envoi et le nombre d’items qui peuvent encore être reçus (6.3).
`vectors/call-states.json` vérifie les tableaux pas à pas (annexe B).

**Appelant**

| État | Événement | Action | Nouvel état |
|---|---|---|---|
| OPEN | envoie `ITEM` (uniquement avec le bit input, crédit > 0) | crédit − 1 | OPEN |
| OPEN | envoie `DONE` (uniquement avec le bit input) | entrée fermée | INPUT_CLOSED |
| OPEN, INPUT_CLOSED | reçoit `ITEM` avec le bit output | à l’application ; plus qu’autorisé → envoyer `ERROR 400` | inchangé ou ABORTING |
| OPEN, INPUT_CLOSED | reçoit `ITEM` sans le bit output | envoyer `ERROR 400` | ABORTING |
| OPEN, INPUT_CLOSED | reçoit `CREDIT n` | crédit + n (pour une direction inexistante : ignorer) | inchangé |
| OPEN, INPUT_CLOSED | reçoit `DONE`/`ERROR` | résultat ou erreur à l’application, **ID libre** ; même si l’entrée est encore ouverte | CLOSED |
| OPEN, INPUT_CLOSED | l’application annule | envoyer `ERROR 499` | ABORTING |
| ABORTING | reçoit `ITEM`/`CREDIT` | jeter | ABORTING |
| ABORTING | l’application annule de nouveau | rien | ABORTING |
| ABORTING | reçoit `DONE`/`ERROR` | **ID libre** | CLOSED |
| INPUT_CLOSED, ABORTING, CLOSED | l’application envoie `ITEM` ou `DONE` | refuser localement | inchangé |
| tous | la connexion se termine | 502 localement (pas après sa propre annulation) | CLOSED |

**Appelé**

| État | Événement | Action | Nouvel état |
|---|---|---|---|
| – | reçoit `CALL` | vérifier la limite (6.5), l’admission (8.10) et les droits (8.5), démarrer le handler ; refusé → envoyer `ERROR` | OPEN ou CLOSED |
| OPEN | reçoit `ITEM` avec le bit input | vérifier le crédit (trop → `ERROR 400`, annuler le handler), au handler | OPEN ou CLOSED |
| OPEN | reçoit `ITEM` sans le bit input | envoyer `ERROR 400`, annuler le handler | CLOSED |
| OPEN | reçoit `DONE` avec le bit input | entrée fermée, au handler | INPUT_CLOSED |
| OPEN | reçoit `DONE` sans le bit input | ignorer | OPEN |
| INPUT_CLOSED | reçoit `ITEM` | envoyer `ERROR 400`, annuler le handler | CLOSED |
| INPUT_CLOSED | reçoit `DONE` | ignorer | INPUT_CLOSED |
| OPEN, INPUT_CLOSED | reçoit `CREDIT n` | crédit + n (pour une direction inexistante : ignorer) | inchangé |
| OPEN, INPUT_CLOSED | reçoit `ERROR` (tout code) | annuler le handler, envoyer `ERROR 499` | CLOSED |
| OPEN, INPUT_CLOSED | le handler envoie `ITEM` (uniquement avec le bit output, crédit > 0) | crédit − 1 | inchangé |
| OPEN, INPUT_CLOSED | le handler se termine | envoyer `DONE` avec le résultat (également `null`) ou `ERROR 500` ou le code d’application | CLOSED |
| OPEN | l’application a traité 8 items | envoyer `CREDIT 8` | OPEN |
| CLOSED | frames pour l’ID autres que `CALL` | ignorer | CLOSED |
| CLOSED | le handler se termine ou envoie `ITEM` | jeter le résultat ou l’item | CLOSED |
| tous | la connexion se termine | annuler le handler | CLOSED |
